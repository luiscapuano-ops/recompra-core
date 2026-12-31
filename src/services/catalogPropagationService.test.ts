import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  chunkBatchWrites,
  extractUserUidFromSubcollectionDocPath,
  extractValidCatalogTaxonomy,
  FirestoreCatalogPropagationStore,
  InMemoryCatalogPropagationStore,
  MAX_FIRESTORE_BATCH_OPERATIONS,
  propagateCatalogChangesToUsers,
  type CatalogPropagationStore,
} from './catalogPropagationService.ts';
import { propagateCatalogChangesAfterMotor2A } from '../engines/motor2aCascade.ts';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import {
  executeIngestPurchase,
  InMemoryIngestPurchaseStore,
} from '../functions/ingestPurchase.ts';
import { createCoreHttpRouter } from '../functions/index.ts';
import {
  createCleanHealthHandler,
  createCleanHealthOptionsHandler,
} from '../functions/health.ts';
import {
  buildSupermarketDeparaDocId,
  normalizarSupermercado,
} from '../engines/ingestion.ts';
import {
  executeRecalculateUser,
  InMemoryRecalculateUserStore,
} from '../functions/recalculateUser.ts';
import {
  CURATION_GEMINI_MODEL,
  type CurationAiBatchSuggestFn,
  type CurationAiSuggestFn,
} from '../engines/curationAiSuggester.ts';

function createInMemoryAdminAdapter(initialDocs: Record<string, Array<Record<string, unknown> & { id: string }>>): {
  adapter: AdminOperationsAdapter;
  collections: Map<string, Map<string, Record<string, unknown> & { id: string }>>;
} {
  const collections = new Map<string, Map<string, Record<string, unknown> & { id: string }>>();
  for (const [col, docs] of Object.entries(initialDocs)) {
    const map = new Map<string, Record<string, unknown> & { id: string }>();
    for (const d of docs) {
      map.set(d.id, structuredClone(d));
    }
    collections.set(col, map);
  }

  const getMap = (col: string) => {
    let m = collections.get(col);
    if (!m) {
      m = new Map();
      collections.set(col, m);
    }
    return m;
  };

  const adapter: AdminOperationsAdapter = {
    async listCollectionDocs(collectionPath, limit) {
      const m = getMap(collectionPath);
      return Array.from(m.values())
        .slice(0, limit)
        .map((d) => structuredClone(d));
    },
    async getCollectionDoc(collectionPath, docId) {
      const found = getMap(collectionPath).get(docId);
      return found ? structuredClone(found) : null;
    },
    async mergeDocumentInTransaction(collectionPath, docId, updater) {
      const m = getMap(collectionPath);
      const existing = m.get(docId) ?? null;
      const patch = updater(existing ? structuredClone(existing) : null);
      const merged: Record<string, unknown> & { id: string } = {
        ...(existing ? structuredClone(existing) : {}),
        ...structuredClone(patch),
        id: docId,
      };
      m.set(docId, merged);
      return structuredClone(merged);
    },
  };

  return { adapter, collections };
}

async function startTestServer(router: express.Router): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', router);
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe('Catalog Propagation Service (src/services/catalogPropagationService.ts)', () => {
  it('bloqueia rigorosamente qualquer leitura ou escrita em modo simulação (dryRun: true)', async () => {
    let calls = 0;
    const spyStore: CatalogPropagationStore = {
      async listCatalogDocs() {
        calls += 1;
        return [];
      },
      async listUserIds() {
        calls += 1;
        return [];
      },
      async listUserExpandedItems() {
        calls += 1;
        return [];
      },
      async listUserPreferences() {
        calls += 1;
        return [];
      },
      async commitBatchWrites() {
        calls += 1;
        return { batchesCommitted: 0, operationsCommitted: 0 };
      },
    };

    const direct = await propagateCatalogChangesToUsers({
      catalogIds: ['7891000100103'],
      dryRun: true,
      store: spyStore,
    });
    assert.equal(direct.executed, false);
    assert.equal(direct.skipped_dry_run, true);
    assert.equal(direct.operations_committed, 0);
    assert.equal(calls, 0);

    const viaMotor2a = await propagateCatalogChangesAfterMotor2A({
      updatedCatalogIds: ['7891000100103'],
      dryRun: true,
      store: spyStore,
    });
    assert.equal(viaMotor2a.executed, false);
    assert.equal(viaMotor2a.skipped_dry_run, true);
    assert.equal(calls, 0);
  });

  it('rejeita registros contaminados com breadcrumb de mercado (>) e isola gpc', () => {
    const contaminated = extractValidCatalogTaxonomy({
      id: '7890000000001',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Biscoitos',
      produto_generico: 'Mambo > Mercearia > Biscoito',
      product_type_key: 'biscoitos__biscoito',
      product_type_label: 'Mambo > Mercearia > Biscoito',
      comodo: 'Despensa',
    });
    assert.equal(contaminated, null);

    const valid = extractValidCatalogTaxonomy({
      id: '7891000100103',
      ean: '7891000100103',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Biscoitos',
      produto_generico: 'Biscoito de Arroz',
      product_type_key: 'biscoitos__biscoito_de_arroz',
      product_type_label: 'Biscoito de Arroz',
      comodo: 'Despensa',
      gpc: { code: '10000161', description: 'Mambo > GPC Raw' },
    });
    assert.ok(valid);
    assert.equal(valid.product_type_key, 'biscoitos__biscoito_de_arroz');
    assert.equal(valid.onde_guardamos_efetivo, 'Despensa');
  });

  it('aplica merge campo a campo preservando preferencias_itens do usuário, user_override e isolando gpc', async () => {
    const store = new InMemoryCatalogPropagationStore({
      catalog: [
        {
          id: '7891000100103',
          ean: '7891000100103',
          descricao: 'BISC ARROZ INTEGRAL CAMIL 150G',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Biscoitos',
          produto_generico: 'Biscoito de Arroz',
          product_type_key: 'biscoitos__biscoito_de_arroz',
          product_type_label: 'Biscoito de Arroz',
          comodo: 'Despensa',
          manual_override: true,
          gpc: 'GPC_SHOULD_STAY_ISOLATED',
        },
      ],
      expandedItemsByUser: {
        user_alpha: [
          {
            id: 'item_1',
            catalog_id: '7891000100103',
            ean: '7891000100103',
            descricao_raw: 'BISC ARROZ INTEGRAL CAMIL 150G',
            data_compra: '2026-11-10',
            quantidade_efetiva: 1,
            unidade_efetiva: 'UN',
            categoria_macro: 'Outros',
            subcategoria: 'Grãos',
            produto_generico: 'Arroz',
            product_type_key: 'graos__arroz',
            product_type_label: 'Arroz',
            onde_guardamos_efetivo: 'Armário da cozinha',
            gpc: 'USER_ITEM_GPC_ORIGINAL',
          },
          {
            id: 'item_2_full_user_override',
            catalog_id: '7891000100103',
            ean: '7891000100103',
            descricao_raw: 'BISC ARROZ INTEGRAL CAMIL 150G',
            data_compra: '2026-11-12',
            quantidade_efetiva: 2,
            unidade_efetiva: 'UN',
            user_override: true,
            categoria_macro: 'Congelados',
            subcategoria: 'Pratos Prontos',
            produto_generico: 'Snack Caseiro',
            product_type_key: 'pratos_prontos__snack_caseiro',
            product_type_label: 'Snack Caseiro',
            onde_guardamos_efetivo: 'Freezer',
          },
        ],
      },
      preferencesByUser: {
        user_alpha: [
          {
            id: 'pref_biscoito_arroz',
            catalog_id: '7891000100103',
            product_type_key: 'graos__arroz',
            manual_override: true,
            onde_guardamos_efetivo: 'Armário da cozinha',
            descricao_generica_customizada: 'Biscoito Fit da Ana',
          },
        ],
      },
    });

    const summary = await propagateCatalogChangesToUsers({
      catalogIds: ['7891000100103'],
      referenceDate: '2026-11-20',
      store,
    });

    assert.equal(summary.executed, true);
    assert.equal(summary.skipped_dry_run, false);
    assert.equal(summary.users_synced, 1);
    assert.equal(summary.expanded_items_updated, 1);
    assert.equal(summary.user_overrides_preserved, 2);

    const updatedItem1 = store.expandedItemsByUser.get('user_alpha')?.get('item_1');
    assert.ok(updatedItem1);
    // Campos canônicos não sobrescritos pelo usuário vieram do catálogo global
    assert.equal(updatedItem1.categoria_macro, 'Despensa e mercearia');
    assert.equal(updatedItem1.subcategoria, 'Biscoitos');
    assert.equal(updatedItem1.produto_generico, 'Biscoito de Arroz');
    assert.equal(updatedItem1.product_type_key, 'biscoitos__biscoito_de_arroz');
    // Preferências explícitas do usuário venceram campo a campo
    assert.equal(updatedItem1.onde_guardamos_efetivo, 'Armário da cozinha');
    assert.equal(updatedItem1.comodo, 'Armário da cozinha');
    assert.equal(updatedItem1.product_type_label, 'Biscoito Fit da Ana');
    assert.equal(updatedItem1.descricao_generica, 'Biscoito Fit da Ana');
    // Campo gpc permanece intacto e isolado
    assert.equal(updatedItem1.gpc, 'USER_ITEM_GPC_ORIGINAL');

    // Item com user_override: true integral manteve todos os seus campos personalizados
    const preservedItem2 = store.expandedItemsByUser
      .get('user_alpha')
      ?.get('item_2_full_user_override');
    assert.ok(preservedItem2);
    assert.equal(preservedItem2.categoria_macro, 'Congelados');
    assert.equal(preservedItem2.product_type_key, 'pratos_prontos__snack_caseiro');
    assert.equal(preservedItem2.onde_guardamos_efetivo, 'Freezer');
  });

  it('recalcula automaticamente agrupamento e ciclos de reposição (Motor 3.0) para chave antiga e nova', async () => {
    const store = new InMemoryCatalogPropagationStore({
      catalog: [
        {
          id: '7891000200202',
          ean: '7891000200202',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Biscoitos',
          produto_generico: 'Biscoito de Arroz',
          product_type_key: 'biscoitos__biscoito_de_arroz',
          product_type_label: 'Biscoito de Arroz',
          comodo: 'Despensa',
          manual_override: true,
        },
      ],
      expandedItemsByUser: {
        user_cycle: [
          {
            id: 'exp_1',
            catalog_id: '7891000200202',
            ean: '7891000200202',
            compra_id: 'c1',
            data_compra: '2026-10-01',
            quantidade_efetiva: 1,
            unidade_efetiva: 'UN',
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Grãos',
            produto_generico: 'Arroz',
            product_type_key: 'graos__arroz',
            product_type_label: 'Arroz',
            onde_guardamos_efetivo: 'Despensa',
          },
          {
            id: 'exp_2',
            catalog_id: '7891000200202',
            ean: '7891000200202',
            compra_id: 'c2',
            data_compra: '2026-10-21',
            quantidade_efetiva: 1,
            unidade_efetiva: 'UN',
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Grãos',
            produto_generico: 'Arroz',
            product_type_key: 'graos__arroz',
            product_type_label: 'Arroz',
            onde_guardamos_efetivo: 'Despensa',
          },
          {
            id: 'exp_3_already_biscoito',
            catalog_id: '7891000999888',
            ean: '7891000999888',
            compra_id: 'c3',
            data_compra: '2026-11-10',
            quantidade_efetiva: 1,
            unidade_efetiva: 'UN',
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Biscoitos',
            produto_generico: 'Biscoito de Arroz',
            product_type_key: 'biscoitos__biscoito_de_arroz',
            product_type_label: 'Biscoito de Arroz',
            onde_guardamos_efetivo: 'Despensa',
          },
        ],
      },
      preferencesByUser: {
        user_cycle: [
          {
            id: 'graos__arroz',
            product_type_key: 'graos__arroz',
            total_purchases: 2,
            average_cycle_days: 20,
            active: true,
          },
        ],
      },
    });

    const summary = await propagateCatalogChangesToUsers({
      catalogIds: ['7891000200202'],
      referenceDate: '2026-11-15',
      store,
    });

    assert.equal(summary.executed, true);
    assert.equal(summary.expanded_items_updated, 2);
    assert.equal(summary.cycles_recalculated, 2);
    assert.ok(summary.affected_product_type_keys.includes('graos__arroz'));
    assert.ok(summary.affected_product_type_keys.includes('biscoitos__biscoito_de_arroz'));

    const newGroupPref = store.preferencesByUser
      .get('user_cycle')
      ?.get('biscoitos__biscoito_de_arroz');
    assert.ok(newGroupPref);
    assert.equal(newGroupPref.total_purchases, 3);
    assert.equal(newGroupPref.average_cycle_days, 22);
    assert.equal(newGroupPref.predicted_next_date, '2026-12-02');
    assert.equal(newGroupPref.last_purchase_date, '2026-11-10');

    const oldGroupPref = store.preferencesByUser.get('user_cycle')?.get('graos__arroz');
    assert.ok(oldGroupPref);
    assert.equal(oldGroupPref.total_purchases, 0);
    assert.equal(oldGroupPref.active, false);
  });

  it('pagina WriteBatches respeitando estritamente o limite de 500 operações por lote do Firestore', async () => {
    const bigItems = Array.from({ length: 1120 }, (_, i) => ({
      id: `item_${i + 1}`,
      catalog_id: '7891000999999',
      ean: '7891000999999',
      compra_id: `compra_${i + 1}`,
      data_compra: '2026-11-01',
      quantidade_efetiva: 1,
      unidade_efetiva: 'UN',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Molhos e Condimentos',
      produto_generico: 'Molho',
      product_type_key: 'molhos_e_condimentos__ketchup',
      product_type_label: 'Molho',
      onde_guardamos_efetivo: 'Despensa',
    }));

    const store = new InMemoryCatalogPropagationStore({
      catalog: [
        {
          id: '7891000999999',
          ean: '7891000999999',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Molhos e Condimentos',
          produto_generico: 'Ketchup',
          product_type_key: 'molhos_e_condimentos__ketchup',
          product_type_label: 'Ketchup',
          comodo: 'Geladeira',
        },
      ],
      expandedItemsByUser: {
        heavy_user: bigItems,
      },
    });

    // Passamos 999 propositalmente para validar o clamp obrigatório em <= 500
    const summary = await propagateCatalogChangesToUsers({
      catalogIds: ['7891000999999'],
      maxBatchSize: 999,
      store,
    });

    assert.equal(summary.executed, true);
    assert.equal(summary.expanded_items_updated, 1120);
    assert.equal(summary.operations_committed, 1120);
    assert.equal(summary.batches_committed, 3);
    assert.deepEqual(store.committedBatchSizes, [500, 500, 120]);
    for (const batchSize of store.committedBatchSizes) {
      assert.ok(batchSize <= MAX_FIRESTORE_BATCH_OPERATIONS);
    }

    // Validação direta do utilitário chunkBatchWrites
    const chunks = chunkBatchWrites(
      Array.from({ length: 1001 }, (_, idx) => ({
        collectionPath: 'users/u1/itens_expandidos',
        docId: `d_${idx}`,
        data: { comodo: 'Despensa' },
        merge: true as const,
      })),
      750,
    );
    assert.equal(chunks.length, 3);
    assert.equal(chunks[0]?.length, 500);
    assert.equal(chunks[1]?.length, 500);
    assert.equal(chunks[2]?.length, 1);
  });

  it('dispara propagação automática via rotas admin (PATCH curadoria, POST auto-classify) e sincronização sob demanda (POST sync-users)', async () => {
    const token = 'test-propagation-bearer-secret';
    const { adapter, collections } = createInMemoryAdminAdapter({
      users: [{ id: 'uid_maria', email: 'maria@example.com' }],
      global_products_catalog: [
        {
          id: '7891000555555',
          ean: '7891000555555',
          descricao: 'KETCHUP HEINZ TRADICIONAL 397G',
          categoria_macro: 'Outros',
          subcategoria: '',
          produto_generico: '',
          product_type_key: 'outros.generico',
          product_type_label: 'Mambo > Mercearia > Ketchup',
          comodo: 'Outro',
          manual_override: false,
        },
        {
          id: '7891000666666',
          ean: '7891000666666',
          descricao: 'KIWI VERDE IMPORTADO KG',
          categoria_macro: 'Outros',
          subcategoria: '',
          produto_generico: '',
          product_type_key: 'outros.kiwi',
          product_type_label: 'Mambo > Hortifruti > Kiwi',
          comodo: 'Outro',
          manual_override: false,
        },
      ],
      'users/uid_maria/itens_expandidos': [
        {
          id: 'exp_ketchup_1',
          catalog_id: '7891000555555',
          ean: '7891000555555',
          compra_id: 'c_k1',
          data_compra: '2026-10-05',
          quantidade_efetiva: 1,
          unidade_efetiva: 'UN',
          categoria_macro: 'Outros',
          subcategoria: '',
          produto_generico: 'Molho',
          product_type_key: 'outros.generico',
          product_type_label: 'Mambo > Mercearia > Ketchup',
          onde_guardamos_efetivo: 'Despensa',
        },
        {
          id: 'exp_kiwi_1',
          catalog_id: '7891000666666',
          ean: '7891000666666',
          compra_id: 'c_w1',
          data_compra: '2026-10-12',
          quantidade_efetiva: 0.5,
          unidade_efetiva: 'KG',
          categoria_macro: 'Outros',
          subcategoria: '',
          produto_generico: 'Fruta',
          product_type_key: 'outros.kiwi',
          product_type_label: 'Mambo > Hortifruti > Kiwi',
          onde_guardamos_efetivo: 'Despensa',
        },
      ],
      'users/uid_maria/preferencias_itens': [],
    });

    const mockAiSuggester: CurationAiSuggestFn = async (input) => {
      const desc = (input.descricao ?? input.nome ?? '').toUpperCase();
      if (desc.includes('KIWI')) {
        return {
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Frutas',
          produto_generico: 'Kiwi',
          product_type_key: 'frutas__kiwi',
          product_type_label: 'Kiwi',
          onde_guardamos_efetivo: 'Geladeira',
          source: 'gemini',
          model: 'gemini-3.5-flash-lite',
          justificativa: 'Mock AI kiwi',
        };
      }
      return {
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Molhos e Condimentos',
        produto_generico: 'Ketchup',
        product_type_key: 'molhos_e_condimentos__ketchup',
        product_type_label: 'Ketchup',
        onde_guardamos_efetivo: 'Geladeira',
        source: 'gemini',
        model: 'gemini-3.5-flash-lite',
        justificativa: 'Mock AI ketchup',
      };
    };

    const router = createAdminOperationsRouter({
      adapter,
      apiToken: token,
      curationAiSuggester: mockAiSuggester,
    });
    const srv = await startTestServer(router);

    try {
      // 1. Sem Bearer token -> 401 em /api/admin/catalog/sync-users
      const unauthRes = await fetch(`${srv.baseUrl}/api/admin/catalog/sync-users`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dry_run: false }),
      });
      assert.equal(unauthRes.status, 401);

      // 2. PATCH /api/admin/curation/item salva curadoria manual e propaga APENAS o item editado
      const patchRes = await fetch(`${srv.baseUrl}/api/admin/curation/item`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          collection_path: 'global_products_catalog',
          doc_id: '7891000555555',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Molhos e Condimentos',
          produto_generico: 'Ketchup',
          product_type_key: 'molhos_e_condimentos__ketchup',
          product_type_label: 'Ketchup',
          comodo: 'Geladeira',
        }),
      });
      assert.equal(patchRes.status, 200);
      const patchJson = (await patchRes.json()) as {
        ok: boolean;
        propagation?: {
          executed: boolean;
          mode: string;
          users_synced: number;
          expanded_items_updated: number;
          cycles_recalculated: number;
        };
      };
      assert.equal(patchJson.ok, true);
      assert.equal(patchJson.propagation?.executed, true);
      assert.equal(patchJson.propagation?.mode, 'targeted');
      assert.equal(patchJson.propagation?.users_synced, 1);
      assert.equal(patchJson.propagation?.expanded_items_updated, 1);
      assert.equal(patchJson.propagation?.cycles_recalculated, 1);
      assert.ok(
        collections
          .get('users/uid_maria/preferencias_itens')
          ?.get('molhos_e_condimentos__ketchup'),
      );

      // Verifica que ketchup foi propagado, mas kiwi ainda não foi tocado
      const ketchupItem = collections
        .get('users/uid_maria/itens_expandidos')
        ?.get('exp_ketchup_1');
      assert.equal(ketchupItem?.product_type_key, 'molhos_e_condimentos__ketchup');
      assert.equal(ketchupItem?.onde_guardamos_efetivo, 'Geladeira');

      const kiwiBefore = collections.get('users/uid_maria/itens_expandidos')?.get('exp_kiwi_1');
      assert.equal(kiwiBefore?.product_type_key, 'outros.kiwi');

      // 3. POST /api/admin/curation/auto-classify com dry_run: true NUNCA dispara propagação
      const dryRunRes = await fetch(`${srv.baseUrl}/api/admin/curation/auto-classify`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          source: 'global_products_catalog',
          scope: 'pending',
          dry_run: true,
        }),
      });
      assert.equal(dryRunRes.status, 200);
      const dryRunJson = (await dryRunRes.json()) as {
        ok: boolean;
        summary: {
          propagation?: {
            executed: boolean;
            skipped_dry_run: boolean;
            operations_committed: number;
          };
        };
      };
      assert.equal(dryRunJson.summary.propagation?.executed, false);
      assert.equal(dryRunJson.summary.propagation?.skipped_dry_run, true);
      assert.equal(dryRunJson.summary.propagation?.operations_committed, 0);
      assert.equal(
        collections.get('users/uid_maria/itens_expandidos')?.get('exp_kiwi_1')?.product_type_key,
        'outros.kiwi',
      );

      // 4. POST /api/admin/curation/auto-classify com dry_run: false classifica kiwi e auto-propaga
      const liveAutoRes = await fetch(`${srv.baseUrl}/api/admin/curation/auto-classify`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          source: 'global_products_catalog',
          scope: 'pending',
          dry_run: false,
        }),
      });
      assert.equal(liveAutoRes.status, 200);
      const liveAutoJson = (await liveAutoRes.json()) as {
        ok: boolean;
        summary: {
          skipped_manual_override: number;
          propagation?: {
            executed: boolean;
            expanded_items_updated: number;
            users_synced: number;
          };
        };
      };
      assert.equal(liveAutoJson.summary.skipped_manual_override, 1);
      assert.equal(liveAutoJson.summary.propagation?.executed, true);
      assert.equal(liveAutoJson.summary.propagation?.users_synced, 1);
      assert.equal(liveAutoJson.summary.propagation?.expanded_items_updated, 1);
      assert.equal(
        collections.get('users/uid_maria/itens_expandidos')?.get('exp_kiwi_1')?.product_type_key,
        'frutas__kiwi',
      );

      // 5. POST /api/admin/catalog/sync-users sob demanda sincroniza todo o catálogo
      const syncRes = await fetch(`${srv.baseUrl}/api/admin/catalog/sync-users`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ dry_run: false }),
      });
      assert.equal(syncRes.status, 200);
      const syncJson = (await syncRes.json()) as {
        ok: boolean;
        propagation: {
          executed: boolean;
          mode: string;
          valid_catalog_docs: number;
          users_scanned: number;
        };
      };
      assert.equal(syncJson.ok, true);
      assert.equal(syncJson.propagation.executed, true);
      assert.equal(syncJson.propagation.mode, 'full');
      assert.equal(syncJson.propagation.valid_catalog_docs, 2);
      assert.equal(syncJson.propagation.users_scanned, 1);
    } finally {
      await srv.close();
    }
  });

  it('dispara propagação automática quando executeIngestPurchase cria ou atualiza global_products_catalog', async () => {
    const ingestStore = new InMemoryIngestPurchaseStore({
      purchasesByUser: {
        uid_ingestor: {
          compra_01: {
            id: 'compra_01',
            data_compra: '2026-11-18',
            mercado: 'Mambo',
            itens: [
              {
                descricao: 'PERA WILLIAMS IMPORTADA KG',
                ean: '7891000777770',
                quantidade: 0.8,
                unidade: 'KG',
                valor_unitario: 14.9,
                valor_total: 11.92,
              },
            ],
          },
        },
      },
    });

    const propagationStore = new InMemoryCatalogPropagationStore({
      catalog: [
        {
          id: '7891000777770',
          ean: '7891000777770',
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Frutas',
          produto_generico: 'Pera',
          product_type_key: 'frutas__pera',
          product_type_label: 'Pera',
          comodo: 'Geladeira',
        },
      ],
      expandedItemsByUser: {
        uid_other_household: [
          {
            id: 'other_pera_1',
            catalog_id: '7891000777770',
            ean: '7891000777770',
            compra_id: 'c_other',
            data_compra: '2026-11-01',
            quantidade_efetiva: 1,
            unidade_efetiva: 'KG',
            categoria_macro: 'Outros',
            subcategoria: '',
            produto_generico: 'Fruta',
            product_type_key: 'outros.fruta',
            product_type_label: 'Fruta',
            onde_guardamos_efetivo: 'Despensa',
          },
        ],
      },
    });

    const mockAi: CurationAiSuggestFn = async () => ({
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      produto_generico: 'Pera',
      product_type_key: 'frutas__pera',
      product_type_label: 'Pera',
      onde_guardamos_efetivo: 'Geladeira',
      source: 'gemini',
      model: 'gemini-3.5-flash-lite',
      justificativa: 'Pera Williams',
    });

    const result = await executeIngestPurchase(
      { uid: 'uid_ingestor', compraId: 'compra_01', source: 'nfce' },
      ingestStore,
      {
        curationAiSuggester: mockAi,
        propagationStore,
      },
    );

    assert.equal(result.status, 200);
    if (result.status !== 200) return;
    assert.equal(result.body.ok, true);
    assert.ok(result.body.propagation);
    assert.equal(result.body.propagation.executed, true);
    assert.equal(result.body.propagation.users_synced, 1);
    assert.equal(result.body.propagation.expanded_items_updated, 1);

    const updatedOther = propagationStore.expandedItemsByUser
      .get('uid_other_household')
      ?.get('other_pera_1');
    assert.equal(updatedOther?.product_type_key, 'frutas__pera');
    assert.equal(updatedOther?.categoria_macro, 'Hortifrúti');
    assert.equal(updatedOther?.onde_guardamos_efetivo, 'Geladeira');
  });

  it('descobre usuários ativos via collectionGroup(itens_expandidos) e collectionGroup(compras) mesmo sem documento raiz users/{uid}', async () => {
    assert.equal(
      extractUserUidFromSubcollectionDocPath('users/uid_alpha/itens_expandidos/item_1'),
      'uid_alpha',
    );
    assert.equal(
      extractUserUidFromSubcollectionDocPath('users/uid_beta/compras/compra_99'),
      'uid_beta',
    );
    assert.equal(extractUserUidFromSubcollectionDocPath('global_products_catalog/doc1'), null);

    // Mock Firestore sem nenhum documento raiz em `users` (listDocuments retorna vazio),
    // mas com documentos existentes nas subcoleções `itens_expandidos` e `compras`
    const fakeFirestore = {
      collectionGroup(groupName: string) {
        return {
          select() {
            return {
              async get() {
                if (groupName === 'itens_expandidos') {
                  return {
                    docs: [
                      { ref: { path: 'users/uid_phantom_1/itens_expandidos/i1' } },
                      { ref: { path: 'users/uid_phantom_1/itens_expandidos/i2' } },
                      { ref: { path: 'users/uid_phantom_2/itens_expandidos/i3' } },
                    ],
                  };
                }
                if (groupName === 'compras') {
                  return {
                    docs: [
                      { ref: { path: 'users/uid_phantom_2/compras/c1' } },
                      { ref: { path: 'users/uid_phantom_3/compras/c2' } },
                    ],
                  };
                }
                return { docs: [] };
              },
            };
          },
        };
      },
      collection() {
        return {
          async listDocuments() {
            return [];
          },
        };
      },
    };

    const store = new FirestoreCatalogPropagationStore(fakeFirestore as never);
    const uids = await store.listUserIds({ limit: 100 });
    assert.deepEqual(uids.sort(), ['uid_phantom_1', 'uid_phantom_2', 'uid_phantom_3']);
  });

  it('expõe GET /api/health e OPTIONS /api/health com CORS completo validando apenas Firestore e Gemini', async () => {
    const app = express();
    app.options('/api/health', createCleanHealthOptionsHandler());
    app.get(
      '/api/health',
      createCleanHealthHandler({
        checkFirestore: async () => ({
          ok: true,
          project_id: 'zinc-shard-226315',
          database_id: 'ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318',
          latency_ms: 14,
          message: 'Conectado',
        }),
        getGeminiStatus: () => ({
          configured: true,
          env_var: 'GEMINI_API_KEY',
          mode: 'gemini_api',
          mode_label: 'Gemini API',
          model: CURATION_GEMINI_MODEL,
          key_suffix: 'vQ_A',
          status_label: 'GEMINI_API_KEY ativa · final ...vQ_A',
        }),
      }),
    );

    const appDegraded = express();
    appDegraded.get(
      '/api/health',
      createCleanHealthHandler({
        checkFirestore: async () => ({
          ok: true,
          project_id: 'zinc-shard-226315',
          database_id: 'ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318',
          latency_ms: 12,
          message: 'Conectado',
        }),
        getGeminiStatus: () => ({
          configured: false,
          env_var: null,
          mode: 'unconfigured',
          mode_label: 'Não configurado',
          model: CURATION_GEMINI_MODEL,
          key_suffix: null,
          status_label: 'GEMINI_API_KEY não configurada',
        }),
      }),
    );

    const srv = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const srvDegraded = await new Promise<ReturnType<typeof appDegraded.listen>>((resolve) => {
      const instance = appDegraded.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = srv.address() as AddressInfo;
      const { port: degradedPort } = srvDegraded.address() as AddressInfo;

      const optRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://app.recompra.example' },
      });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get('access-control-allow-origin'), 'https://app.recompra.example');
      assert.match(optRes.headers.get('access-control-allow-methods') ?? '', /GET/);
      assert.match(optRes.headers.get('access-control-allow-methods') ?? '', /OPTIONS/);

      const getRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Origin: 'https://app.recompra.example' },
      });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('access-control-allow-origin'), 'https://app.recompra.example');
      const body = (await getRes.json()) as {
        ok: boolean;
        status: string;
        firestore: { ok: boolean };
        gemini: { ok: boolean; model: string };
      };
      assert.equal(body.ok, true);
      assert.equal(body.status, 'ok');
      assert.equal(body.firestore.ok, true);
      assert.equal(body.gemini.ok, true);
      assert.equal(body.gemini.model, CURATION_GEMINI_MODEL);

      const degradedRes = await fetch(`http://127.0.0.1:${degradedPort}/api/health`);
      assert.equal(degradedRes.status, 503);
      const degradedBody = (await degradedRes.json()) as { ok: boolean; status: string };
      assert.equal(degradedBody.ok, false);
      assert.equal(degradedBody.status, 'degraded');
    } finally {
      await new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())));
      await new Promise<void>((resolve, reject) =>
        srvDegraded.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it('POST /api/core/ingest-purchase classifica itens isoladamente (1 por chamada com Promise.allSettled) usando o classificador unificado Gemini 2.5 Flash', async () => {
    const receivedBatchSizes: number[] = [];
    const mockBatchAi: CurationAiBatchSuggestFn = async (inputs) => {
      receivedBatchSizes.push(inputs.length);
      const map = new Map();
      for (const inp of inputs) {
        map.set(inp.id, {
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Frutas',
          produto_generico: 'Banana',
          product_type_key: 'frutas__banana',
          product_type_label: 'Banana',
          onde_guardamos_efetivo: 'Fruteira',
          model: CURATION_GEMINI_MODEL,
          source: 'gemini',
        });
      }
      return { resultsById: map, model: CURATION_GEMINI_MODEL };
    };

    const items = Array.from({ length: 10 }, (_, idx) => ({
      descricaoOriginal: `BANANA PRATA LOTE ${idx + 1} KG`,
      quantidade: 1,
      valorUnitario: 6.5,
      unidade: 'KG',
    }));

    const ingestStore = new InMemoryIngestPurchaseStore({
      purchasesByUser: {
        uid_core_batch: {
          compra_qr_10: {
            id: 'compra_qr_10',
            data_emissao: '2026-12-01T10:00:00.000Z',
            estabelecimento: 'Hortifruti Local',
            itens: items,
          },
        },
      },
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/core',
      createCoreHttpRouter({
        getIngestPurchaseStore: () => ingestStore,
        apiToken: 'core-batch-token',
        curationAiBatchSuggester: mockBatchAi,
      }),
    );

    const srv = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = srv.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/api/core/ingest-purchase`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer core-batch-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          uid: 'uid_core_batch',
          compraId: 'compra_qr_10',
          source: 'nfce',
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        classifiedItemsCount: number;
        pendingCurationCount: number;
      };
      assert.equal(body.ok, true);
      assert.equal(body.classifiedItemsCount, 10);
      assert.equal(body.pendingCurationCount, 0);
      // Nunca agrupa múltiplos itens em um array JSON: 10 chamadas isoladas (1 item por chamada)
      assert.deepEqual(
        receivedBatchSizes,
        Array.from({ length: 10 }, () => 1),
      );
      // Valida também a normalização obrigatória de local ("Fruteira" -> "Bancada/Fruteira")
      const savedPurchase = await ingestStore.getUserPurchase('uid_core_batch', 'compra_qr_10');
      const firstSavedItem = (savedPurchase?.itens as Array<Record<string, unknown>>)?.[0];
      assert.equal(firstSavedItem?.onde_guardamos_efetivo, 'Bancada/Fruteira');
    } finally {
      await new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('normalizarSupermercado e buildSupermarketDeparaDocId padronizam redes e eliminam duplicatas (LAR GENG vs LAR/GENG)', () => {
    assert.equal(normalizarSupermercado('M5-BROOKLIN'), 'Mambo');
    assert.equal(normalizarSupermercado('SUPERMERCADOS MAMBO LTDA'), 'Mambo');
    assert.equal(normalizarSupermercado('Mambo Morumbi'), 'Mambo');
    assert.equal(normalizarSupermercado('PAO DE ACUCAR MINUTO'), 'Pão de Açúcar');
    assert.equal(normalizarSupermercado('CBD - COMP BRAS DIST'), 'Pão de Açúcar');
    assert.equal(normalizarSupermercado('COMPANHIA BRASILEIRA DE DISTRIBUICAO'), 'Pão de Açúcar');
    assert.equal(normalizarSupermercado('ST MARCHE ITAIM'), 'St. Marche');
    assert.equal(normalizarSupermercado('ST. MARCHE'), 'St. Marche');
    assert.equal(normalizarSupermercado('NATURAL DA TERRA MOEMA'), 'Natural da Terra');
    assert.equal(normalizarSupermercado('HORTIFRUTI S/A'), 'Natural da Terra');

    const idA = buildSupermarketDeparaDocId('M5-BROOKLIN', 'SUCO LAR GENG 300ML');
    const idB = buildSupermarketDeparaDocId('SUPERMERCADOS MAMBO LTDA', 'SUCO LAR/GENG 300ML');
    assert.equal(idA, 'mambo__sucolargeng300ml');
    assert.equal(idB, idA);
  });

  it('executeIngestPurchase normaliza rede na compra e grava supermarket_depara com catalog_id e 5 níveis canônicos', async () => {
    const ingestStore = new InMemoryIngestPurchaseStore({
      globalCatalog: {
        '7891000100103': {
          id: '7891000100103',
          ean: '7891000100103',
          gtin: '7891000100103',
          descricao: 'Suco Laranja com Gengibre 300ml',
          categoria_macro: 'Bebidas',
          subcategoria: 'Sucos',
          produto_generico: 'Suco de Laranja',
          product_type_key: 'sucos__suco_de_laranja',
          product_type_label: 'Suco de Laranja',
          onde_guardamos_efetivo: 'Geladeira',
          comodo: 'Geladeira',
          manual_override: true,
        },
      },
      purchasesByUser: {
        uid_depara: {
          compra_m5: {
            id: 'compra_m5',
            estabelecimento: 'M5-BROOKLIN',
            data_compra: '2026-12-01',
            itens: [
              {
                descricao: 'SUCO LAR/GENG 300ML',
                gtin: '7891000100103',
                quantidade: 1,
                unidade: 'UN',
                valor_unitario: 12.9,
                valor_total: 12.9,
              },
            ],
          },
        },
      },
    });

    const result = await executeIngestPurchase(
      { uid: 'uid_depara', compraId: 'compra_m5', source: 'nfce' },
      ingestStore,
      { enableAiFallback: false },
    );

    assert.equal(result.status, 200);
    const savedPurchase = await ingestStore.getUserPurchase('uid_depara', 'compra_m5');
    assert.equal(savedPurchase?.estabelecimento, 'Mambo');
    assert.equal(savedPurchase?.mercado, 'Mambo');
    assert.equal(savedPurchase?.estabelecimento_original, 'M5-BROOKLIN');

    const deparaDoc = ingestStore.supermarketDepara.get('mambo__sucolargeng300ml');
    assert.ok(deparaDoc);
    assert.equal(deparaDoc?.supermercado, 'Mambo');
    assert.equal(deparaDoc?.catalog_id, '7891000100103');
    assert.equal(deparaDoc?.categoria_macro, 'Bebidas');
    assert.equal(deparaDoc?.subcategoria, 'Sucos');
    assert.equal(deparaDoc?.produto_generico, 'Suco de Laranja');
    assert.equal(deparaDoc?.product_type_key, 'sucos__suco_de_laranja');
    assert.equal(deparaDoc?.onde_guardamos_efetivo, 'Geladeira');
  });

  it('propagateCatalogChangesToUsers normaliza redes, sincroniza 5 níveis por catalog_id/gtin/aliases e remove órfãos/duplicatas em supermarket_depara', async () => {
    const store = new InMemoryCatalogPropagationStore({
      catalog: [
        {
          id: '7891000100103',
          gtin: '7891000100103',
          ean: '7891000100103',
          descricao: 'Suco Laranja Gengibre 300ml',
          aliases: ['sucolargeng300ml', 'sucolargeng'],
          categoria_macro: 'Bebidas',
          subcategoria: 'Sucos',
          produto_generico: 'Suco de Laranja',
          product_type_key: 'sucos__suco_de_laranja',
          product_type_label: 'Suco de Laranja',
          onde_guardamos_efetivo: 'Geladeira',
          gpc: 'SUPERMERCADO > BEBIDAS > SUCOS',
        },
        {
          id: 'sku_banana_nanica',
          descricao: 'Banana Nanica Orgânica',
          aliases: ['bananananicaorg'],
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Frutas',
          produto_generico: 'Banana',
          product_type_key: 'frutas__banana',
          product_type_label: 'Banana',
          onde_guardamos_efetivo: 'Bancada/Fruteira',
        },
      ],
      supermarketDepara: [
        {
          id: 'legacy_m5_lar_geng',
          supermercado: 'M5-BROOKLIN',
          descricao_cupom: 'SUCO LAR GENG 300ML',
          gtin: '7891000100103',
        },
        {
          id: 'legacy_mambo_lar_barra_geng',
          supermercado: 'SUPERMERCADOS MAMBO LTDA',
          descricao_cupom: 'SUCO LAR/GENG 300ML',
        },
        {
          id: 'orphan_mambo_same_gtin_no_link',
          supermercado: 'MAMBO MORUMBI',
          descricao_cupom: 'SUCO LARANJA NATURAL 300ML',
          gtin: '7891000100103',
        },
        {
          id: 'legacy_hortifruti_banana',
          supermercado: 'HORTIFRUTI LTDA',
          descricao_cupom: 'BANANA NANICA ORG',
        },
      ],
    });

    const summary = await propagateCatalogChangesToUsers({
      store,
      referenceDate: '2026-12-02T12:00:00.000Z',
    });

    assert.equal(summary.executed, true);
    assert.equal(summary.depara_scanned, 4);
    assert.ok((summary.depara_updated ?? 0) >= 2);
    assert.ok((summary.depara_orphans_removed ?? 0) >= 2);

    // Duplicatas LAR GENG e LAR/GENG colapsaram em mambo__sucolargeng300ml com 5 níveis e sem gpc
    assert.equal(store.supermarketDepara.has('legacy_m5_lar_geng'), false);
    assert.equal(store.supermarketDepara.has('legacy_mambo_lar_barra_geng'), false);

    const unifiedSuco = store.supermarketDepara.get('mambo__sucolargeng300ml');
    assert.ok(unifiedSuco);
    assert.equal(unifiedSuco?.supermercado, 'Mambo');
    assert.equal(unifiedSuco?.catalog_id, '7891000100103');
    assert.equal(unifiedSuco?.categoria_macro, 'Bebidas');
    assert.equal(unifiedSuco?.subcategoria, 'Sucos');
    assert.equal(unifiedSuco?.produto_generico, 'Suco de Laranja');
    assert.equal(unifiedSuco?.product_type_key, 'sucos__suco_de_laranja');
    assert.equal(unifiedSuco?.onde_guardamos_efetivo, 'Geladeira');
    assert.equal(unifiedSuco?.gpc, undefined);

    // Banana do Hortifruti normalizada para Natural da Terra e vinculada por alias
    assert.equal(store.supermarketDepara.has('legacy_hortifruti_banana'), false);
    const banana = store.supermarketDepara.get('natural_da_terra__bananananicaorg');
    assert.ok(banana);
    assert.equal(banana?.supermercado, 'Natural da Terra');
    assert.equal(banana?.catalog_id, 'sku_banana_nanica');
    assert.equal(banana?.categoria_macro, 'Hortifrúti');
    assert.equal(banana?.onde_guardamos_efetivo, 'Bancada/Fruteira');
  });

  it('executeRecalculateUser executa limpeza retroativa de supermarket_depara e normaliza supermercado em compras', async () => {
    const store = new InMemoryRecalculateUserStore({
      globalCatalog: [
        {
          id: '7891000200209',
          gtin: '7891000200209',
          ean: '7891000200209',
          descricao: 'Iogurte Grego Tradicional',
          aliases: ['ioggregotrad'],
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Iogurtes',
          produto_generico: 'Iogurte Grego',
          product_type_key: 'iogurtes__iogurte_grego',
          product_type_label: 'Iogurte Grego',
          onde_guardamos_efetivo: 'Geladeira',
        },
      ],
      purchasesByUser: {
        uid_retro: [
          {
            id: 'c_cbd_1',
            estabelecimento: 'CBD - PAO DE ACUCAR',
            data_emissao: '2026-11-20T10:00:00.000Z',
            itens: [
              {
                descricao: 'IOG GREGO TRAD',
                gtin: '7891000200209',
                quantidade: 2,
                valor_unitario: 6.5,
              },
            ],
          },
        ],
      },
      supermarketDepara: [
        {
          id: 'old_cbd_iog_1',
          supermercado: 'CBD',
          descricao_cupom: 'IOG GREGO TRAD',
          gtin: '7891000200209',
        },
        {
          id: 'old_pda_iog_2',
          supermercado: 'PAO DE ACUCAR',
          descricao_cupom: 'IOG/GREGO TRAD',
        },
      ],
    });

    const summary = await executeRecalculateUser(
      { uid: 'uid_retro', reference_date: '2026-12-02T12:00:00.000Z' },
      store,
    );

    assert.equal(summary.ok, true);
    assert.equal(summary.depara_updated, 1);
    assert.equal(summary.depara_orphans_removed, 2);

    const normalizedPurchase = store.purchasesByUser.get('uid_retro')?.get('c_cbd_1');
    assert.equal(normalizedPurchase?.estabelecimento, 'Pão de Açúcar');

    assert.equal(store.supermarketDepara.size, 1);
    const depara = store.supermarketDepara.get('pao_de_acucar__ioggregotrad');
    assert.ok(depara);
    assert.equal(depara?.supermercado, 'Pão de Açúcar');
    assert.equal(depara?.catalog_id, '7891000200209');
    assert.equal(depara?.categoria_macro, 'Frios e laticínios');
    assert.equal(depara?.subcategoria, 'Iogurtes');
    assert.equal(depara?.produto_generico, 'Iogurte Grego');
    assert.equal(depara?.product_type_key, 'iogurtes__iogurte_grego');
    assert.equal(depara?.onde_guardamos_efetivo, 'Geladeira');
  });
});

