import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  CANONICAL_NEW_37_TAXONOMY_NODES,
  inferDefaultBasalDaysForNode,
  isContaminatedCatalogTaxonomy,
  isValidCanonicalProductTypeKey,
} from '../engines/canonicalTaxonomy.ts';
import {
  buildSubcategoriesByMacroMap,
  isExactOfficialCategoriaMacro,
  OFFICIAL_STORAGE_LOCATIONS,
} from '../engines/taxonomy.ts';
import {
  buildActiveTaxonomyWhitelistPromptSection,
  buildCurationSystemInstruction,
  validateGeminiSuggestionStrict,
  type ActiveTaxonomyWhitelistNode,
  type CurationSuggestInput,
} from '../engines/curationAiSuggester.ts';
import { classifyItemWithMotor2ACascade } from '../engines/motor2aCascade.ts';
import {
  classifyItemToOfficialTaxonomy,
  createOfficialTaxonomyClassificationContext,
} from './orphanCatalogAbsorptionService.ts';
import {
  seedCanonicalTaxonomyAndBasalCycles,
  type ProductTaxonomyNodeDoc,
  type ProductTaxonomyStore,
} from './taxonomyCommercialEnricher.ts';
import { createAdminTaxonomyCommercialRouter } from '../functions/taxonomyCommercialRoutes.ts';
import type { StoreCategoryTreeDoc, StoreCategoryTreeStore } from './storeCategoryTreeService.ts';
import {
  executeIngestPurchase,
  InMemoryIngestPurchaseStore,
} from '../functions/ingestPurchase.ts';

class InMemoryProductTaxonomyStore implements ProductTaxonomyStore {
  readonly nodes = new Map<string, Record<string, unknown>>();
  readonly catalogDocs: Array<Record<string, unknown> & { id: string }> = [];

  constructor(seed?: Array<Record<string, unknown> & { id: string }>) {
    for (const doc of seed ?? []) {
      this.nodes.set(doc.id, structuredClone(doc));
    }
  }

  async listTaxonomyNodes(): Promise<ProductTaxonomyNodeDoc[]> {
    return Array.from(this.nodes.entries()).map(([id, data]) => ({
      id,
      ...(structuredClone(data) as Omit<ProductTaxonomyNodeDoc, 'id'>),
    }));
  }

  async getTaxonomyNode(id: string): Promise<ProductTaxonomyNodeDoc | null> {
    const found = this.nodes.get(id);
    if (!found) return null;
    return {
      id,
      ...(structuredClone(found) as Omit<ProductTaxonomyNodeDoc, 'id'>),
    };
  }

  async saveTaxonomyNode(id: string, data: Record<string, unknown>): Promise<void> {
    const existing = this.nodes.get(id) ?? {};
    this.nodes.set(id, {
      ...existing,
      ...structuredClone(data),
      id,
    });
  }

  async listCatalogSummary(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return structuredClone(this.catalogDocs);
  }
}

class EmptyTreeStore implements StoreCategoryTreeStore {
  async listTrees(): Promise<StoreCategoryTreeDoc[]> {
    return [];
  }
  async getTree(): Promise<StoreCategoryTreeDoc | null> {
    return null;
  }
  async saveTree(): Promise<void> {
    // no-op
  }
}

async function withServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('CANONICAL_NEW_37_TAXONOMY_NODES possui exatamente 37 nós válidos, únicos e sem falsa contaminação', () => {
  assert.equal(CANONICAL_NEW_37_TAXONOMY_NODES.length, 37);

  const seenKeys = new Set<string>();
  const validLocations = new Set<string>(OFFICIAL_STORAGE_LOCATIONS);

  for (const node of CANONICAL_NEW_37_TAXONOMY_NODES) {
    assert.ok(
      isValidCanonicalProductTypeKey(node.product_type_key),
      `Chave inválida: ${node.product_type_key}`,
    );
    assert.ok(!seenKeys.has(node.product_type_key), `Chave duplicada: ${node.product_type_key}`);
    seenKeys.add(node.product_type_key);

    assert.ok(
      isExactOfficialCategoriaMacro(node.categoria_macro),
      `Macro inválida: ${node.categoria_macro}`,
    );
    assert.ok(
      validLocations.has(node.onde_guardamos_efetivo),
      `Local inválido: ${node.onde_guardamos_efetivo}`,
    );
    assert.ok(
      Number.isInteger(node.default_basal_days) &&
        node.default_basal_days >= 1 &&
        node.default_basal_days <= 365,
      `Ciclo basal inválido para ${node.product_type_key}: ${node.default_basal_days}`,
    );

    const contamination = isContaminatedCatalogTaxonomy({
      categoria_macro: node.categoria_macro,
      subcategoria: node.subcategoria,
      produto_generico: node.produto_generico,
      product_type_key: node.product_type_key,
      onde_guardamos_efetivo: node.onde_guardamos_efetivo,
    });
    assert.equal(
      contamination.contaminated,
      false,
      `Nó oficial ${node.product_type_key} não pode ser marcado como contaminado (${contamination.reasons.join(', ')})`,
    );
  }
});

test('seedCanonicalTaxonomyAndBasalCycles preserva nós pré-existentes e campos manuais, insere os 37 novos e preenche default_basal_days com idempotência total', async () => {
  const store = new InMemoryProductTaxonomyStore([
    {
      id: 'frutas__banana_nanica',
      product_type_key: 'frutas__banana_nanica',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      produto_generico: 'Banana Nanica',
      product_type_label: 'Banana Nanica',
      onde_guardamos_efetivo: 'Bancada/Fruteira',
      mapped_store_categories: { mambo: ['Hortifrúti > Frutas'] },
      search_aliases: ['banana nanica', 'banana caturra'],
      dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
      manual_override: true,
      manual_commercial_override: true,
    },
    {
      id: 'queijos__queijo_mussarela',
      product_type_key: 'queijos__queijo_mussarela',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Queijos',
      produto_generico: 'Queijo Mussarela',
      product_type_label: 'Queijo Mussarela',
      onde_guardamos_efetivo: 'Geladeira',
      default_basal_days: 10, // já definido manualmente — NÃO pode ser sobrescrito
      search_aliases: ['mussarela fatiada'],
    },
    {
      id: 'limpeza_geral__detergente',
      product_type_key: 'limpeza_geral__detergente',
      categoria_macro: 'Limpeza e lavanderia',
      subcategoria: 'Limpeza Geral',
      produto_generico: 'Detergente',
      product_type_label: 'Detergente',
      onde_guardamos_efetivo: 'Área de serviço',
      mapped_store_categories: { paodeacucar: ['Limpeza > Cozinha'] },
    },
    // Um dos 37 já existente com override manual: deve ser preservado integralmente
    {
      id: 'graos_e_cereais__arroz_branco',
      product_type_key: 'graos_e_cereais__arroz_branco',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Grãos e Cereais',
      produto_generico: 'Arroz Branco',
      product_type_label: 'Arroz Branco',
      onde_guardamos_efetivo: 'Despensa/Armário',
      default_basal_days: 25,
      mapped_store_categories: { mambo: ['Mercearia > Arroz'] },
      search_aliases: ['arroz tipo 1'],
      manual_override: true,
    },
  ]);

  const firstRun = await seedCanonicalTaxonomyAndBasalCycles({
    taxonomyStore: store,
    dryRun: false,
    nowIso: '2026-12-09T12:00:00.000Z',
  });

  assert.equal(firstRun.ok, true);
  assert.equal(firstRun.total_existing_before, 4);
  assert.equal(firstRun.inserted_nodes_count, 36); // 37 - 1 já existente
  assert.equal(firstRun.already_present_seed_count, 1);
  assert.equal(firstRun.basal_days_backfilled_count, 2); // banana_nanica + detergente
  assert.equal(firstRun.basal_days_already_defined_count, 2); // queijo_mussarela + arroz_branco
  assert.equal(firstRun.total_nodes_after, 40);

  // Verifica preservação integral dos campos nos nós pré-existentes
  const banana = await store.getTaxonomyNode('frutas__banana_nanica');
  assert.equal(banana?.default_basal_days, 6);
  assert.deepEqual(banana?.mapped_store_categories, { mambo: ['Hortifrúti > Frutas'] });
  assert.deepEqual(banana?.search_aliases, ['banana nanica', 'banana caturra']);
  assert.deepEqual(banana?.dimensional_profile, { price_basis: 'PER_WEIGHT', unit: 'kg' });
  assert.equal(banana?.manual_commercial_override, true);

  const mussarela = await store.getTaxonomyNode('queijos__queijo_mussarela');
  assert.equal(mussarela?.default_basal_days, 10);

  const detergente = await store.getTaxonomyNode('limpeza_geral__detergente');
  assert.ok(
    typeof detergente?.default_basal_days === 'number' &&
      detergente.default_basal_days >= 21 &&
      detergente.default_basal_days <= 30,
  );
  assert.deepEqual(detergente?.mapped_store_categories, { paodeacucar: ['Limpeza > Cozinha'] });

  const arroz = await store.getTaxonomyNode('graos_e_cereais__arroz_branco');
  assert.equal(arroz?.default_basal_days, 25);
  assert.deepEqual(arroz?.mapped_store_categories, { mambo: ['Mercearia > Arroz'] });
  assert.deepEqual(arroz?.search_aliases, ['arroz tipo 1']);

  const racaCaes = await store.getTaxonomyNode('alimentos_pet__racao_caes');
  assert.equal(racaCaes?.categoria_macro, 'Pet');
  assert.equal(racaCaes?.subcategoria, 'Alimentos Pet');
  assert.equal(racaCaes?.produto_generico, 'Ração para Cães');
  assert.equal(racaCaes?.onde_guardamos_efetivo, 'Área de serviço');
  assert.equal(racaCaes?.default_basal_days, 21);
  assert.equal(racaCaes?.active, true);

  // 2ª execução deve ser 100% idempotente
  const secondRun = await seedCanonicalTaxonomyAndBasalCycles({
    taxonomyStore: store,
    dryRun: false,
    nowIso: '2026-12-09T12:05:00.000Z',
  });
  assert.equal(secondRun.inserted_nodes_count, 0);
  assert.equal(secondRun.basal_days_backfilled_count, 0);
  assert.equal(secondRun.already_present_seed_count, 37);
  assert.equal(secondRun.total_nodes_after, 40);
});

test('inferDefaultBasalDaysForNode atribui ciclos compatíveis por categoria (7d perecíveis, 14d laticínios, 21-30d limpeza/higiene/despensa)', () => {
  assert.equal(
    inferDefaultBasalDaysForNode({
      product_type_key: 'frutas__morango',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      onde_guardamos_efetivo: 'Geladeira',
    }),
    6,
  );
  assert.equal(
    inferDefaultBasalDaysForNode({
      product_type_key: 'laticinios__requeijao_cremoso',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Laticínios',
      onde_guardamos_efetivo: 'Geladeira',
    }),
    14,
  );
  const cleaningDays = inferDefaultBasalDaysForNode({
    product_type_key: 'limpeza__desinfetante',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Limpeza Geral',
    onde_guardamos_efetivo: 'Área de serviço',
  });
  assert.ok(cleaningDays >= 21 && cleaningDays <= 30);
});

test('Whitelist estrita de product_taxonomy bloqueia chaves inventadas e nós inativos na IA, Motor 2A, absorção de órfãos e ingestPurchase', async () => {
  const activeWhitelist: ActiveTaxonomyWhitelistNode[] = [
    {
      product_type_key: 'graos_e_cereais__arroz_branco',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Grãos e Cereais',
      produto_generico: 'Arroz Branco',
      onde_guardamos_efetivo: 'Despensa/Armário',
      default_basal_days: 21,
      active: true,
    },
    {
      product_type_key: 'higiene_pet__areia_sanitaria_gatos',
      categoria_macro: 'Pet',
      subcategoria: 'Higiene Pet',
      produto_generico: 'Areia Sanitária para Gatos',
      onde_guardamos_efetivo: 'Área de serviço',
      default_basal_days: 14,
      active: true,
    },
    {
      product_type_key: 'frutas__carambola_desativada',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      produto_generico: 'Carambola',
      onde_guardamos_efetivo: 'Bancada/Fruteira',
      active: false,
    },
  ];

  // Prompt de whitelist só inclui nós ativos e instrui proibição estrita
  const sysPrompt = buildCurationSystemInstruction();
  assert.match(sysPrompt, /WHITELIST CANÔNICA ESTRITA/i);
  const whitelistSection = buildActiveTaxonomyWhitelistPromptSection(activeWhitelist);
  assert.match(whitelistSection, /graos_e_cereais__arroz_branco/);
  assert.match(whitelistSection, /higiene_pet__areia_sanitaria_gatos/);
  assert.doesNotMatch(whitelistSection, /frutas__carambola_desativada/);

  const baseInput: CurationSuggestInput = {
    id: 'sku-test-1',
    descricao: 'ARROZ TIPO 1 CAMIL 5KG',
    subcategoriesByMacro: buildSubcategoriesByMacroMap(),
    activeTaxonomyNodes: activeWhitelist,
    enforceActiveWhitelist: true,
  };

  // 1. Chave ativa -> aceita e ancorada no nó oficial
  const validStrict = validateGeminiSuggestionStrict(
    {
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Grãos e Cereais',
      produto_generico: 'Arroz Branco',
      product_type_key: 'graos_e_cereais__arroz_branco',
      product_type_label: 'Arroz Branco',
      onde_guardamos_efetivo: 'Despensa/Armário',
      clean_display_name: 'Arroz Branco Camil 5kg',
    },
    baseInput,
  );
  assert.ok(validStrict);
  assert.equal(validStrict.product_type_key, 'graos_e_cereais__arroz_branco');
  assert.equal(validStrict.clean_display_name, 'Arroz Branco Camil 5kg');

  // 2. Chave inventada fora da whitelist -> rejeitada estritamente (retorna null)
  const inventedStrict = validateGeminiSuggestionStrict(
    {
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Grãos e Cereais',
      produto_generico: 'Arroz Jasmin Especial',
      product_type_key: 'graos_e_cereais__arroz_jasmin_especial',
      product_type_label: 'Arroz Jasmin Especial',
      onde_guardamos_efetivo: 'Despensa/Armário',
    },
    baseInput,
  );
  assert.equal(inventedStrict, null);

  // 3. Nó inativo -> rejeitado estritamente (retorna null)
  const inactiveStrict = validateGeminiSuggestionStrict(
    {
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      produto_generico: 'Carambola',
      product_type_key: 'frutas__carambola_desativada',
      product_type_label: 'Carambola',
      onde_guardamos_efetivo: 'Bancada/Fruteira',
    },
    baseInput,
  );
  assert.equal(inactiveStrict, null);

  // 4. Motor 2A Cascade encaminha chave inventada para curadoria humana (sem criar chave nova)
  const cascadeRejected = await classifyItemWithMotor2ACascade(
    { id: 'sku-invented', descricao: 'PRODUTO INVENTADO X' },
    {
      activeTaxonomyNodes: activeWhitelist,
      enforceActiveWhitelist: true,
      aiSuggester: async () => ({
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos e Cereais',
        produto_generico: 'Produto Inventado',
        product_type_key: 'graos_e_cereais__produto_inventado',
        product_type_label: 'Produto Inventado',
        onde_guardamos_efetivo: 'Despensa/Armário',
        model: 'gemini-3.5-flash-lite',
        source: 'gemini',
      }),
    },
  );
  assert.equal(cascadeRejected.resolved, false);
  assert.equal(cascadeRejected.needs_curation, true);
  assert.equal(cascadeRejected.layer, 'layer3_human_curation');
  assert.equal(cascadeRejected.product_type_key, '');

  // 5. Absorção de órfãos ignora nós inativos e bloqueia chaves inventadas pela IA
  const orphanCtx = createOfficialTaxonomyClassificationContext(
    activeWhitelist.map((n) => ({
      product_type_key: n.product_type_key,
      product_type_label: n.produto_generico,
      categoria_macro: n.categoria_macro,
      subcategoria: n.subcategoria,
      produto_generico: n.produto_generico,
      onde_guardamos_efetivo: n.onde_guardamos_efetivo,
      active: n.active,
    })),
    {
      useAiClassification: true,
      aiClassifier: async (inp) => {
        assert.ok(inp.activeTaxonomyNodes && inp.activeTaxonomyNodes.length === 2);
        return {
          categoria_macro: 'Pet',
          subcategoria: 'Higiene Pet',
          produto_generico: 'Areia Sanitária para Gatos',
          product_type_key: 'higiene_pet__areia_sanitaria_gatos',
          product_type_label: 'Areia Sanitária para Gatos',
          onde_guardamos_efetivo: 'Área de serviço',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      },
    },
  );
  assert.equal(orphanCtx.taxonomyList.length, 2); // inativo excluído
  const orphanRes = await classifyItemToOfficialTaxonomy(
    {
      gtin: null,
      compactKey: 'AREIAGATOSPIPICAT4KG',
      descricaoOriginal: 'AREIA GATOS PIPICAT 4KG',
    },
    orphanCtx,
  );
  assert.equal(orphanRes.product_type_key, 'higiene_pet__areia_sanitaria_gatos');
  assert.equal(orphanRes.isOfficialNodeMatch, true);

  // 6. ingestPurchase passa whitelist ativa de product_taxonomy e impede criação automática de chave fora da tabela
  const ingestStore = new InMemoryIngestPurchaseStore({
    productTaxonomy: {
      graos_e_cereais__arroz_branco: {
        product_type_key: 'graos_e_cereais__arroz_branco',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos e Cereais',
        produto_generico: 'Arroz Branco',
        onde_guardamos_efetivo: 'Despensa/Armário',
        active: true,
      },
    },
    purchasesByUser: {
      user_whitelist_1: {
        compra_1: {
          supermercado: 'Mambo',
          dataCompra: '2026-12-09',
          itens: [
            {
              descricaoOriginal: 'PRODUTO NOVO SEM NO OFICIAL 500G',
              quantidade: 1,
              unidade: 'UN',
              valorUnitario: 12.9,
              valorTotal: 12.9,
            },
          ],
        },
      },
    },
  });

  const ingestRes = await executeIngestPurchase(
    { uid: 'user_whitelist_1', compraId: 'compra_1', source: 'nfce' },
    ingestStore,
    {
      curationAiSuggester: async (inp) => {
        assert.ok(inp.activeTaxonomyNodes && inp.activeTaxonomyNodes.length === 1);
        assert.equal(inp.enforceActiveWhitelist, true);
        return {
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Grãos e Cereais',
          produto_generico: 'Chave Inventada',
          product_type_key: 'graos_e_cereais__chave_inventada',
          product_type_label: 'Chave Inventada',
          onde_guardamos_efetivo: 'Despensa/Armário',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      },
    },
  );
  assert.equal(ingestRes.status, 200);
  assert.equal(ingestRes.body.ok, true);
  assert.equal(ingestRes.body.pendingCurationCount, 1);
  const savedCatalogDocs = Array.from(ingestStore.globalCatalog.values());
  assert.equal(savedCatalogDocs.length, 1);
  assert.equal(savedCatalogDocs[0]?.product_type_key, '');
  assert.equal(savedCatalogDocs[0]?.needs_curation, true);
});

test('Rotas /api/admin/taxonomy/* exigem Bearer + super_admin e suportam seed idempotente, criação/reativação manual e edição de default_basal_days', async () => {
  const taxonomyStore = new InMemoryProductTaxonomyStore([
    {
      id: 'frutas__pera',
      product_type_key: 'frutas__pera',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      produto_generico: 'Pera',
      product_type_label: 'Pera',
      onde_guardamos_efetivo: 'Geladeira',
      mapped_store_categories: { mambo: ['Hortifrúti > Frutas'] },
      active: false,
    },
  ]);

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminTaxonomyCommercialRouter({
      taxonomyStore,
      treeStore: new EmptyTreeStore(),
      apiToken: 'secret-token-xyz',
      listAdminUsers: async () => [
        { email: 'admin@recompra.app', role: 'super_admin', active: true },
        { email: 'viewer@recompra.app', role: 'viewer', active: true },
      ],
    }),
  );

  await withServer(app, async (baseUrl) => {
    // 1. Sem Bearer -> 401
    const unauth = await fetch(`${baseUrl}/api/admin/taxonomy/seed-canonical-nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauth.status, 401);

    // 2. Com Bearer mas role viewer -> 403
    const forbidden = await fetch(`${baseUrl}/api/admin/taxonomy/nodes`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-token-xyz',
        'x-admin-email': 'viewer@recompra.app',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos e Cereais',
        produto_generico: 'Quinoa',
        onde_guardamos_efetivo: 'Despensa/Armário',
        default_basal_days: 30,
      }),
    });
    assert.equal(forbidden.status, 403);

    const adminHeaders = {
      Authorization: 'Bearer secret-token-xyz',
      'x-admin-email': 'admin@recompra.app',
      'Content-Type': 'application/json',
    };

    // 3. POST /taxonomy/seed-canonical-nodes -> insere 37 novos e preenche ciclo basal da Pera
    const seedResp = await fetch(`${baseUrl}/api/admin/taxonomy/seed-canonical-nodes`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(seedResp.status, 200);
    const seedJson = (await seedResp.json()) as {
      ok: boolean;
      inserted_nodes_count: number;
      basal_days_backfilled_count: number;
      total_nodes_after: number;
    };
    assert.equal(seedJson.ok, true);
    assert.equal(seedJson.inserted_nodes_count, 37);
    assert.equal(seedJson.basal_days_backfilled_count, 1);
    assert.equal(seedJson.total_nodes_after, 38);

    // 4. POST /taxonomy/nodes -> cria novo nó manual ativo com default_basal_days
    const createResp = await fetch(`${baseUrl}/api/admin/taxonomy/nodes`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos e Cereais',
        produto_generico: 'Quinoa',
        onde_guardamos_efetivo: 'Despensa/Armário',
        default_basal_days: 30,
        active: true,
      }),
    });
    assert.equal(createResp.status, 201);
    const createJson = (await createResp.json()) as {
      ok: boolean;
      action: string;
      node: { product_type_key: string; default_basal_days: number; active: boolean };
    };
    assert.equal(createJson.action, 'created');
    assert.equal(createJson.node.product_type_key, 'graos_e_cereais__quinoa');
    assert.equal(createJson.node.default_basal_days, 30);
    assert.equal(createJson.node.active, true);

    // 5. POST /taxonomy/nodes duplicado ativo -> 409
    const dupResp = await fetch(`${baseUrl}/api/admin/taxonomy/nodes`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos e Cereais',
        produto_generico: 'Quinoa',
        onde_guardamos_efetivo: 'Despensa/Armário',
        default_basal_days: 30,
      }),
    });
    assert.equal(dupResp.status, 409);

    // 6. POST /taxonomy/nodes em nó inativo -> reativa preservando mapped_store_categories
    const reactivateResp = await fetch(`${baseUrl}/api/admin/taxonomy/nodes`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        produto_generico: 'Pera',
        product_type_key: 'frutas__pera',
        onde_guardamos_efetivo: 'Geladeira',
        default_basal_days: 9,
        reactivate_if_exists: true,
      }),
    });
    assert.equal(reactivateResp.status, 200);
    const reactivateJson = (await reactivateResp.json()) as {
      ok: boolean;
      action: string;
      node: { active: boolean; default_basal_days: number; mapped_store_categories?: Record<string, string[]> };
    };
    assert.equal(reactivateJson.action, 'reactivated');
    assert.equal(reactivateJson.node.active, true);
    assert.equal(reactivateJson.node.default_basal_days, 9);
    assert.deepEqual(reactivateJson.node.mapped_store_categories, {
      mambo: ['Hortifrúti > Frutas'],
    });

    // 7. PUT /taxonomy/nodes/:id -> edita default_basal_days e desativa nó
    const putResp = await fetch(`${baseUrl}/api/admin/taxonomy/nodes/graos_e_cereais__quinoa`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        default_basal_days: 45,
        active: false,
      }),
    });
    assert.equal(putResp.status, 200);
    const putJson = (await putResp.json()) as {
      ok: boolean;
      node: {
        default_basal_days: number;
        active: boolean;
        manual_commercial_fields?: { default_basal_days?: boolean };
      };
    };
    assert.equal(putJson.node.default_basal_days, 45);
    assert.equal(putJson.node.active, false);
    assert.equal(putJson.node.manual_commercial_fields?.default_basal_days, true);

    // 8. GET /taxonomy/commercial-state -> retorna stats atualizados (ativos/inativos/ciclos)
    const stateResp = await fetch(`${baseUrl}/api/admin/taxonomy/commercial-state`, {
      headers: adminHeaders,
    });
    assert.equal(stateResp.status, 200);
    const stateJson = (await stateResp.json()) as {
      ok: boolean;
      stats: {
        total_nodes: number;
        active_nodes: number;
        inactive_nodes: number;
        missing_basal_days_nodes: number;
        missing_seed_nodes_count: number;
      };
    };
    assert.equal(stateJson.stats.total_nodes, 39);
    assert.equal(stateJson.stats.active_nodes, 38);
    assert.equal(stateJson.stats.inactive_nodes, 1);
    assert.equal(stateJson.stats.missing_basal_days_nodes, 0);
    assert.equal(stateJson.stats.missing_seed_nodes_count, 0);
  });
});
