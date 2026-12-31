import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  buildStoreAlias,
  buildWeighableCompactSignature,
  isWeighableInternalBarcode,
} from '../engines/ingestion.ts';
import {
  deduplicateGlobalCatalogSkus,
  resolveCatalogCompactDescriptionKey,
  type CatalogDeduplicationStore,
  type CatalogReferenceDoc,
} from './catalogDeduplicationService.ts';
import {
  extractValidCatalogTaxonomy,
  InMemoryCatalogPropagationStore,
  mergeExpandedItemWithPrecedence,
  propagateCatalogChangesToUsers,
} from './catalogPropagationService.ts';
import {
  buildUnifiedExpandedItemDocId,
  runReprocessPipeline,
} from '../jobs/reprocessPipeline.ts';
import { InMemoryRecompraRepository } from '../jobs/firestoreRepo.ts';
import {
  executeRecalculateUser,
  InMemoryRecalculateUserStore,
} from '../functions/recalculateUser.ts';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import { createInternalPipelineRouter } from '../functions/pipelineRoutes.ts';
import {
  buildZeroTouchJobId,
  drainZeroTouchQueue,
  InMemoryZeroTouchQueueStore,
  skuNeedsPendingCommercialEnrichment,
} from './zeroTouchQueueService.ts';

function buildInMemoryDeduplicationStore(seed: {
  catalog: Array<Record<string, unknown> & { id: string }>;
  depara?: CatalogReferenceDoc[];
  shoppingList?: CatalogReferenceDoc[];
  userExpanded?: CatalogReferenceDoc[];
}) {
  const catalogMap = new Map<string, Record<string, unknown> & { id: string }>(
    seed.catalog.map((d) => [d.id, structuredClone(d)]),
  );
  const deparaMap = new Map<string, CatalogReferenceDoc>(
    (seed.depara ?? []).map((d) => [d.docPath, structuredClone(d)]),
  );
  const shoppingMap = new Map<string, CatalogReferenceDoc>(
    (seed.shoppingList ?? []).map((d) => [d.docPath, structuredClone(d)]),
  );
  const expandedMap = new Map<string, CatalogReferenceDoc>(
    (seed.userExpanded ?? []).map((d) => [d.docPath, structuredClone(d)]),
  );

  const store: CatalogDeduplicationStore = {
    async listCatalogDocs() {
      return Array.from(catalogMap.values()).map((d) => structuredClone(d));
    },
    async listDeparaReferenceDocs() {
      return Array.from(deparaMap.values()).map((d) => structuredClone(d));
    },
    async listShoppingListReferenceDocs() {
      return Array.from(shoppingMap.values()).map((d) => structuredClone(d));
    },
    async listUserExpandedItemReferenceDocs(targetUids?: ReadonlyArray<string>) {
      const uidSet = targetUids && targetUids.length > 0 ? new Set(targetUids) : null;
      return Array.from(expandedMap.values())
        .filter((d) => {
          if (!uidSet) return true;
          const m = /^users\/([^/]+)\/itens_expandidos\//.exec(d.docPath);
          return m?.[1] ? uidSet.has(m[1]) : false;
        })
        .map((d) => structuredClone(d));
    },
    async applyDeduplicationMutations(mutations) {
      for (const w of mutations.winnerUpdates) {
        const prev = catalogMap.get(w.docId) ?? { id: w.docId };
        catalogMap.set(w.docId, { ...prev, ...w.patch, id: w.docId });
      }
      for (const r of mutations.referenceUpdates) {
        if (deparaMap.has(r.docPath)) {
          const prev = deparaMap.get(r.docPath)!;
          deparaMap.set(r.docPath, { ...prev, data: { ...prev.data, ...r.patch } });
        } else if (shoppingMap.has(r.docPath)) {
          const prev = shoppingMap.get(r.docPath)!;
          shoppingMap.set(r.docPath, { ...prev, data: { ...prev.data, ...r.patch } });
        } else if (expandedMap.has(r.docPath)) {
          const prev = expandedMap.get(r.docPath)!;
          expandedMap.set(r.docPath, { ...prev, data: { ...prev.data, ...r.patch } });
        }
      }
      for (const delId of mutations.deleteCatalogDocIds) {
        catalogMap.delete(delId);
      }
    },
  };

  return { store, catalogMap, deparaMap, shoppingMap, expandedMap };
}

describe('Zero-Touch Pipeline — 1) Coalescência/debounce de lote por uid e encadeamento ponta a ponta', () => {
  it('coalesce múltiplos cupons de um lote do mesmo uid em 1 único job e executa enrich → dedup direcionada → propagação comercial → executeRecalculateUser na ordem exata', async () => {
    const queueStore = new InMemoryZeroTouchQueueStore();
    const t0 = new Date('2026-12-09T12:00:00.000Z');
    const t1 = new Date('2026-12-09T12:00:03.000Z');
    const t2 = new Date('2026-12-09T12:00:06.000Z');

    // Simula lote de 3 notas chegando em sequência rápida para o mesmo usuário
    await queueStore.enqueueOrCoalesceJob(
      {
        uid: 'uid_lote_01',
        triggerSource: 'ingest_purchase',
        dirtyCatalogIds: ['sku_item_alpha'],
        issuerNetwork: 'externa',
        cProdByCatalogId: { sku_item_alpha: 'CP001' },
        debounceMs: 10_000,
      },
      { now: t0 },
    );
    await queueStore.enqueueOrCoalesceJob(
      {
        uid: 'uid_lote_01',
        triggerSource: 'ingest_purchase',
        dirtyCatalogIds: ['sku_item_beta'],
        issuerNetwork: 'externa',
        cProdByCatalogId: { sku_item_beta: 'CP002' },
        debounceMs: 10_000,
      },
      { now: t1 },
    );
    const coalesced = await queueStore.enqueueOrCoalesceJob(
      {
        uid: 'uid_lote_01',
        triggerSource: 'ingest_purchase',
        dirtyCatalogIds: ['sku_item_alpha', 'sku_item_gamma'],
        issuerNetwork: 'externa',
        cProdByCatalogId: { sku_item_gamma: 'CP003' },
        debounceMs: 10_000,
      },
      { now: t2 },
    );

    assert.equal(coalesced.id, buildZeroTouchJobId('uid_lote_01'));
    assert.equal(coalesced.batch_receipt_count, 3);
    assert.deepEqual(
      [...coalesced.dirty_catalog_ids].sort(),
      ['sku_item_alpha', 'sku_item_beta', 'sku_item_gamma'],
    );
    assert.equal(coalesced.scheduled_after, '2026-12-09T12:00:16.000Z');

    // Antes do fim da janela de debounce (t2 + 5s), drain NÃO reivindica o job
    const earlyDrain = await drainZeroTouchQueue(
      { limit: 10, force: false },
      { queueStore, nowFn: () => new Date('2026-12-09T12:00:11.000Z') },
    );
    assert.equal(earlyDrain.claimed_count, 0);

    // Após o fim da janela de debounce (t2 + 12s), executa a cadeia completa UMA ÚNICA VEZ
    const executionOrder: string[] = [];
    let propagatedCatalogIds: string[] = [];
    let recalculatedUid = '';

    const matureDrain = await drainZeroTouchQueue(
      { limit: 10, force: false },
      {
        queueStore,
        nowFn: () => new Date('2026-12-09T12:00:18.000Z'),
        enrichCommercialBatch: async (params) => {
          executionOrder.push('enrich');
          assert.equal(params.catalogIds.length, 3);
          return {
            ok: true,
            total_scanned: 3,
            total_eligible: 3,
            total_processed: 3,
            eans_recovered: 1,
            enriched_commercial: 2,
            open_food_facts_enriched: 1,
            store_catalog_enriched: 1,
            weighable_skipped: 0,
            manual_preserved: 0,
            already_complete_skipped: 0,
            no_match_count: 1,
            remaining_eligible: 0,
            outcomes: [],
          };
        },
        deduplicateTargeted: async (params) => {
          executionOrder.push('dedup');
          assert.deepEqual(params.targetUids, ['uid_lote_01']);
          return {
            ok: true,
            dryRun: false,
            totalScanned: 10,
            duplicateGroupsCount: 1,
            mergedCount: 1,
            updatedDeparaRefs: 1,
            updatedShoppingListRefs: 0,
            updatedUserExpandedRefs: 1,
            affectedUids: ['uid_lote_01'],
            winnerIds: ['9990000000018'],
            absorbedToWinner: { sku_item_alpha: '9990000000018' },
            groups: [],
          };
        },
        propagateToUsers: async (params) => {
          executionOrder.push('propagate');
          propagatedCatalogIds = [...params.catalogIds];
          assert.deepEqual(params.uids, ['uid_lote_01']);
          return {
            executed: true,
            skipped_dry_run: false,
            mode: 'targeted',
            catalog_ids_requested: params.catalogIds.length,
            catalog_docs_loaded: params.catalogIds.length,
            valid_catalog_docs: params.catalogIds.length,
            users_scanned: 1,
            users_synced: 1,
            expanded_items_scanned: 3,
            expanded_items_updated: 3,
            user_overrides_preserved: 0,
            cycles_recalculated: 3,
            batches_committed: 1,
            operations_committed: 3,
            affected_product_type_keys: ['mercearia__item_teste'],
            users: [],
            warnings: [],
            duration_ms: 5,
          };
        },
        recalculateUser: async (params) => {
          executionOrder.push('recalculate');
          recalculatedUid = params.uid;
          return {
            ok: true,
            uid: params.uid,
            purchases_scanned: 3,
            expanded_items_rebuilt: 3,
            expanded_items_removed: 0,
            product_groups_recalculated: 3,
            stale_metrics_removed: 0,
            user_preferences_preserved: 0,
            batches_committed: 1,
            duration_ms: 12,
          };
        },
      },
    );

    assert.equal(matureDrain.claimed_count, 1);
    assert.equal(matureDrain.completed_count, 1);
    assert.deepEqual(executionOrder, ['enrich', 'dedup', 'propagate', 'recalculate']);
    assert.ok(
      propagatedCatalogIds.includes('9990000000018'),
      'Propagação deve receber o ID vencedor pós-deduplicação no lugar do SKU absorvido',
    );
    assert.equal(recalculatedUid, 'uid_lote_01');
    assert.equal(queueStore.getJob(coalesced.id)?.status, 'completed');
  });

  it('protege POST /api/internal/pipeline/drain-queue contra chamadas sem token e drena quando autenticado', async () => {
    const queueStore = new InMemoryZeroTouchQueueStore();
    await queueStore.enqueueOrCoalesceJob(
      {
        uid: 'uid_http_drain',
        triggerSource: 'ingest_purchase',
        dirtyCatalogIds: ['sku_http_01'],
        debounceMs: 0,
        needsCommercialEnrich: false,
        needsDeduplication: false,
        needsPropagation: false,
        needsRecalculate: true,
      },
      { now: new Date('2026-12-09T12:00:00.000Z') },
    );

    let recalcCalled = 0;
    const app = express();
    app.use(express.json());
    app.use(
      '/api/internal/pipeline',
      createInternalPipelineRouter({
        internalPipelineToken: 'secret-internal-token-test',
        zeroTouchQueueStore: queueStore,
        nowFn: () => new Date('2026-12-09T12:00:05.000Z'),
        zeroTouchRunnerDeps: {
          recalculateUser: async ({ uid }) => {
            recalcCalled += 1;
            return {
              ok: true,
              uid,
              purchases_scanned: 1,
              expanded_items_rebuilt: 1,
              expanded_items_removed: 0,
              product_groups_recalculated: 1,
              stale_metrics_removed: 0,
              user_preferences_preserved: 0,
              batches_committed: 1,
              duration_ms: 4,
            };
          },
        },
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const unauthRes = await fetch(`${baseUrl}/api/internal/pipeline/drain-queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 5 }),
      });
      assert.equal(unauthRes.status, 401);
      assert.equal(recalcCalled, 0);

      const authRes = await fetch(`${baseUrl}/api/internal/pipeline/drain-queue`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Pipeline-Token': 'secret-internal-token-test',
        },
        body: JSON.stringify({ limit: 5, force: true }),
      });
      assert.equal(authRes.status, 200);
      const body = (await authRes.json()) as { ok: boolean; completed_count: number };
      assert.equal(body.ok, true);
      assert.equal(body.completed_count, 1);
      assert.equal(recalcCalled, 1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Zero-Touch Pipeline — 2) Propagação completa de metadados comerciais + ID unificado de itens_expandidos', () => {
  it('propaga clean_display_name, commercial_name, brand/marca, image_url/foto_url, gtin/ean recuperado e price_basis para users/{uid}/itens_expandidos mesmo quando a taxonomia não mudou', async () => {
    const catalogDoc = {
      id: 'sku_comercial_01',
      gtin: '7890000000017',
      ean: '7890000000017',
      gtin_source: 'store_lookup',
      descricao: 'ITEM TESTE EMBALADO 250G',
      clean_display_name: 'Item Teste Embalado 250g',
      commercial_name: 'Item Teste Embalado Marca Exemplo 250g',
      brand: 'Marca Exemplo',
      image_url: 'https://cdn.example.com/item-teste.jpg',
      price_basis: 'PER_PACK',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Mercearia Geral',
      produto_generico: 'Item Teste Embalado',
      product_type_key: 'mercearia__item_teste_embalado',
      product_type_label: 'Item Teste Embalado',
      onde_guardamos_efetivo: 'Despensa/Armário',
    };

    const snapshot = extractValidCatalogTaxonomy(catalogDoc);
    assert.ok(snapshot);
    assert.equal(snapshot.brand, 'Marca Exemplo');
    assert.equal(snapshot.image_url, 'https://cdn.example.com/item-teste.jpg');
    assert.equal(snapshot.gtin_source, 'store_lookup');

    const existingExpanded = {
      id: buildUnifiedExpandedItemDocId('compra_abc', 0),
      catalog_id: 'sku_comercial_01',
      descricao_original: 'ITEM TESTE EMBALADO 250G',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Mercearia Geral',
      produto_generico: 'Item Teste Embalado',
      product_type_key: 'mercearia__item_teste_embalado',
      product_type_label: 'Item Teste Embalado',
      onde_guardamos_efetivo: 'Despensa/Armário',
      clean_display_name: 'Item Teste Embalado 250g',
      gpc: 'Segmento GPC Isolado',
    };

    const merged = mergeExpandedItemWithPrecedence({
      item: existingExpanded,
      catalog: snapshot,
      matchingPreferences: [],
      nowIso: '2026-12-09T12:30:00.000Z',
    });

    assert.equal(merged.changed, true);
    assert.equal(merged.patch.commercial_name, 'Item Teste Embalado Marca Exemplo 250g');
    assert.equal(merged.patch.brand, 'Marca Exemplo');
    assert.equal(merged.patch.marca, 'Marca Exemplo');
    assert.equal(merged.patch.image_url, 'https://cdn.example.com/item-teste.jpg');
    assert.equal(merged.patch.foto_url, 'https://cdn.example.com/item-teste.jpg');
    assert.equal(merged.patch.gtin, '7890000000017');
    assert.equal(merged.patch.ean, '7890000000017');
    assert.equal(merged.patch.gtin_source, 'store_lookup');
    assert.equal(merged.patch.price_basis, 'PER_PACK');
    assert.equal(merged.mergedDoc.gpc, 'Segmento GPC Isolado');
  });

  it('mantém formato de ID unificado (compraId__idx) entre runReprocessPipeline e executeRecalculateUser e projeta metadados comerciais completos no recálculo', async () => {
    const unifiedId = buildUnifiedExpandedItemDocId('compra_unificada_1', 0);
    assert.equal(unifiedId, 'compra_unificada_1__0');

    // 1) Verifica ID gerado pelo runReprocessPipeline
    const repo = new InMemoryRecompraRepository({
      purchases: [
        {
          id: 'compra_unificada_1',
          data_emissao: '2026-12-01T10:00:00.000Z',
          itens: [
            {
              descricao_raw: 'ITEM TESTE EMBALADO 250G',
              quantidade: 1,
              unidade_raw: 'UN',
              valor_unitario: 12.5,
            },
          ],
        },
      ],
    });
    const reprocessRes = await runReprocessPipeline(
      { dry_run: false, reference_date: '2026-12-09T12:00:00.000Z' },
      { repo },
    );
    assert.equal(reprocessRes.processed_items[0]?.id, unifiedId);

    // 2) Verifica que executeRecalculateUser gera o MESMO ID e projeta todos os metadados comerciais do catálogo
    const recalcStore = new InMemoryRecalculateUserStore({
      purchasesByUser: {
        uid_unified: [
          {
            id: 'compra_unificada_1',
            data_emissao: '2026-12-01T10:00:00.000Z',
            mercado: 'Rede Exemplo',
            itens: [
              {
                descricao_raw: 'ITEM TESTE EMBALADO 250G',
                catalog_id: 'sku_comercial_01',
                quantidade: 1,
                unidade: 'UN',
                valor_unitario: 12.5,
                gpc: 'GPC Original Isolado',
              },
            ],
          },
        ],
      },
      globalCatalog: [
        {
          id: 'sku_comercial_01',
          gtin: '7890000000017',
          ean: '7890000000017',
          gtin_source: 'store_lookup',
          descricao: 'ITEM TESTE EMBALADO 250G',
          clean_display_name: 'Item Teste Embalado 250g',
          commercial_name: 'Item Teste Embalado Marca Exemplo 250g',
          brand: 'Marca Exemplo',
          image_url: 'https://cdn.example.com/item-teste.jpg',
          price_basis: 'PER_PACK',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Mercearia Geral',
          produto_generico: 'Item Teste Embalado',
          product_type_key: 'mercearia__item_teste_embalado',
          product_type_label: 'Item Teste Embalado',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
    });

    const recalcSummary = await executeRecalculateUser(
      { uid: 'uid_unified', reference_date: '2026-12-09T12:00:00.000Z' },
      recalcStore,
    );

    assert.equal(recalcSummary.expanded_items_rebuilt, 1);
    const writtenDoc = recalcStore.expandedByUser.get('uid_unified')?.get(unifiedId);
    assert.ok(writtenDoc, 'executeRecalculateUser deve gravar com o mesmo ID unificado');
    assert.equal(writtenDoc.ean, '7890000000017');
    assert.equal(writtenDoc.gtin, '7890000000017');
    assert.equal(writtenDoc.gtin_source, 'store_lookup');
    assert.equal(writtenDoc.clean_display_name, 'Item Teste Embalado 250g');
    assert.equal(writtenDoc.commercial_name, 'Item Teste Embalado Marca Exemplo 250g');
    assert.equal(writtenDoc.brand, 'Marca Exemplo');
    assert.equal(writtenDoc.marca, 'Marca Exemplo');
    assert.equal(writtenDoc.image_url, 'https://cdn.example.com/item-teste.jpg');
    assert.equal(writtenDoc.foto_url, 'https://cdn.example.com/item-teste.jpg');
    assert.equal(writtenDoc.price_basis, 'PER_PACK');
    assert.equal(writtenDoc.gpc, 'GPC Original Isolado');
  });
});

describe('Zero-Touch Pipeline — 3) Deduplicação conceitual de pesáveis (PER_WEIGHT) com PLU numérico e etiquetas 2*', () => {
  it('remove sufixos numéricos PLU e marcador KG na assinatura de pesáveis e ignora etiquetas 2* em buildStoreAlias', () => {
    assert.equal(isWeighableInternalBarcode('2012300014507'), true);
    assert.equal(isWeighableInternalBarcode('2012300019803'), true);
    assert.equal(isWeighableInternalBarcode('7890000000017'), false);

    // Códigos de balança iniciados em 2 nunca devem gerar store_alias flutuante
    assert.equal(buildStoreAlias('12.345.678/0001-99', '2012300014507'), null);
    assert.equal(buildStoreAlias('12.345.678/0001-99', '2012300019803'), null);
    // Código interno fixo (não balança 2*) continua gerando store_alias normalmente
    assert.equal(buildStoreAlias('12.345.678/0001-99', 'PLU981'), '12345678000199_PLU981');

    // Pesáveis com diferentes códigos PLU numéricos / marcador KG colapsam para a mesma assinatura
    const sig1 = buildWeighableCompactSignature('ITEM FRESCO KG 00412');
    const sig2 = buildWeighableCompactSignature('ITEM FRESCO COD 00419');
    const sig3 = buildWeighableCompactSignature('ITEM FRESCO QUILO');
    assert.equal(sig1, 'itemfresco');
    assert.equal(sig2, sig1);
    assert.equal(sig3, sig1);
  });

  it('funde documentos pesáveis duplicados com sufixos numéricos PLU distintos, limpa store_aliases 2* e remapeia catalog_id em users/{uid}/itens_expandidos', async () => {
    const docA = {
      id: 'sku_pesavel_plu_00412',
      descricao: 'ITEM FRESCO KG 00412',
      compact_description_key: 'ITEMFRESCOKG00412',
      price_basis: 'PER_WEIGHT',
      unidade_efetiva: 'KG',
      codigo_interno_loja: '2012300014507',
      store_aliases: ['12345678000199_2012300014507'],
      clean_display_name: 'Item Fresco',
      categoria_macro: 'Hortifruti e ovos',
      subcategoria: 'Frutas e Verduras',
      produto_generico: 'Item Fresco',
      product_type_key: 'hortifruti__item_fresco',
      onde_guardamos_efetivo: 'Geladeira',
      manual_override: true,
    };
    const docB = {
      id: 'sku_pesavel_plu_00419',
      descricao: 'ITEM FRESCO KG 00419',
      compact_description_key: 'ITEMFRESCOKG00419',
      price_basis: 'PER_WEIGHT',
      unidade_efetiva: 'KG',
      codigo_interno_loja: '2012300019803',
      store_aliases: ['12345678000199_2012300019803'],
      categoria_macro: 'Hortifruti e ovos',
      subcategoria: 'Frutas e Verduras',
      produto_generico: 'Item Fresco',
      product_type_key: 'hortifruti__item_fresco',
      onde_guardamos_efetivo: 'Geladeira',
    };

    assert.equal(resolveCatalogCompactDescriptionKey(docA), resolveCatalogCompactDescriptionKey(docB));

    const mem = buildInMemoryDeduplicationStore({
      catalog: [docA, docB],
      userExpanded: [
        {
          docPath: 'users/uid_pesavel/itens_expandidos/compra_99__0',
          id: 'compra_99__0',
          data: {
            uid: 'uid_pesavel',
            catalog_id: 'sku_pesavel_plu_00419',
            descricao_original: 'ITEM FRESCO KG 00419',
          },
        },
      ],
    });

    const result = await deduplicateGlobalCatalogSkus(
      { dryRun: false, targetCatalogIds: ['sku_pesavel_plu_00419'] },
      { store: mem.store, nowFn: () => new Date('2026-12-09T13:00:00.000Z') },
    );

    assert.equal(result.duplicateGroupsCount, 1);
    assert.equal(result.mergedCount, 1);
    assert.equal(result.groups[0]?.winnerId, 'sku_pesavel_plu_00412');
    assert.equal(result.updatedUserExpandedRefs, 1);
    assert.deepEqual(result.affectedUids, ['uid_pesavel']);

    const winnerAfter = mem.catalogMap.get('sku_pesavel_plu_00412');
    assert.ok(winnerAfter);
    assert.deepEqual(winnerAfter.store_aliases, []);
    assert.equal(mem.catalogMap.has('sku_pesavel_plu_00419'), false);

    const expandedAfter = mem.expandedMap.get('users/uid_pesavel/itens_expandidos/compra_99__0');
    assert.equal(expandedAfter?.data.catalog_id, 'sku_pesavel_plu_00412');
  });
});

describe('Zero-Touch Pipeline — 4) Mesa de Curadoria (PATCH /api/admin/curation/item) com enriquecimento pendente e recálculo apenas dos uids afetados', () => {
  it('enfileira enriquecimento comercial pendente + recálculo SOMENTE para os uids afetados, preservando manual_override: true e isolando gpc', async () => {
    const catalogDocs = new Map<string, Record<string, unknown> & { id: string }>([
      [
        'sku_curadoria_01',
        {
          id: 'sku_curadoria_01',
          descricao: 'PRODUTO EMBALADO CURADO 500G',
          clean_display_name: 'Produto Embalado Curado 500g',
          price_basis: 'PER_PACK',
          unidade_efetiva: 'UN',
          gpc: 'GPC-SEGMENTO-ISOLADO-123',
          needs_curation: true,
        },
      ],
    ]);

    const adapter: AdminOperationsAdapter = {
      async listCollectionDocs(collectionPath: string) {
        if (collectionPath === 'global_products_catalog') {
          return Array.from(catalogDocs.values());
        }
        return [];
      },
      async getCollectionDoc(collectionPath: string, docId: string) {
        if (collectionPath === 'global_products_catalog') {
          return catalogDocs.get(docId) ?? null;
        }
        return null;
      },
      async mergeDocumentInTransaction(collectionPath: string, docId: string, updater) {
        const existing = catalogDocs.get(docId) ?? null;
        const patch = updater(existing);
        const next = { ...(existing ?? {}), ...patch, id: docId };
        if (collectionPath === 'global_products_catalog') {
          catalogDocs.set(docId, next);
        }
        return next;
      },
    };

    // uid_afetado possui o SKU; uid_nao_afetado possui outro SKU totalmente diferente
    const propStore = new InMemoryCatalogPropagationStore({
      catalog: [catalogDocs.get('sku_curadoria_01')!],
      expandedItemsByUser: {
        uid_afetado: [
          {
            id: 'compra_1__0',
            catalog_id: 'sku_curadoria_01',
            descricao_original: 'PRODUTO EMBALADO CURADO 500G',
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Pendente',
            produto_generico: 'Pendente',
            product_type_key: 'pendente',
            onde_guardamos_efetivo: 'Outro',
            data_compra: '2026-12-01T10:00:00.000Z',
          },
        ],
        uid_nao_afetado: [
          {
            id: 'compra_2__0',
            catalog_id: 'sku_totalmente_outro',
            descricao_original: 'OUTRO PRODUTO QUALQUER 1L',
            categoria_macro: 'Bebidas',
            subcategoria: 'Sucos',
            produto_generico: 'Outro Produto',
            product_type_key: 'bebidas__outro_produto',
            onde_guardamos_efetivo: 'Geladeira',
            data_compra: '2026-12-02T10:00:00.000Z',
          },
        ],
      },
    });

    const queueStore = new InMemoryZeroTouchQueueStore();

    // Mantém propStore sincronizado após a transação de curadoria gravar no adapter
    const originalMerge = adapter.mergeDocumentInTransaction.bind(adapter);
    adapter.mergeDocumentInTransaction = async (colPath, docId, updater) => {
      const updated = await originalMerge(colPath, docId, updater);
      if (colPath === 'global_products_catalog') {
        propStore.catalog.set(docId, structuredClone(updated));
      }
      return updated;
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter,
        apiToken: 'admin-token-test',
        propagationStore: propStore,
        zeroTouchQueueStore: queueStore,
        autoEnrichCanonicalNodes: () => undefined,
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const res = await fetch(`${baseUrl}/api/admin/curation/item`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer admin-token-test',
        },
        body: JSON.stringify({
          collection_path: 'global_products_catalog',
          doc_id: 'sku_curadoria_01',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Farinhas e Grãos',
          produto_generico: 'Produto Embalado Curado',
          product_type_key: 'mercearia__produto_embalado_curado',
          product_type_label: 'Produto Embalado Curado',
          comodo: 'Despensa/Armário',
        }),
      });

      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        manual_override: boolean;
        zero_touch?: {
          enqueued_job_ids: string[];
          needs_commercial_enrich: boolean;
          affected_uids_count: number;
        };
      };

      assert.equal(body.ok, true);
      assert.equal(body.manual_override, true);
      assert.ok(body.zero_touch);
      assert.equal(body.zero_touch.needs_commercial_enrich, true);
      assert.equal(body.zero_touch.affected_uids_count, 1);
      assert.deepEqual(body.zero_touch.enqueued_job_ids, [buildZeroTouchJobId('uid_afetado')]);

      // Garante que apenas uid_afetado entrou na fila e uid_nao_afetado não foi tocado
      const jobs = await queueStore.listJobs(20);
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]?.uid, 'uid_afetado');
      assert.equal(jobs[0]?.needs_commercial_enrich, true);
      assert.equal(jobs[0]?.needs_recalculate, true);
      assert.deepEqual(jobs[0]?.dirty_catalog_ids, ['sku_curadoria_01']);

      // Verifica preservação de manual_override: true e isolamento estrito de gpc
      const savedCatalog = catalogDocs.get('sku_curadoria_01');
      assert.equal(savedCatalog?.manual_override, true);
      assert.equal(savedCatalog?.gpc, 'GPC-SEGMENTO-ISOLADO-123');
      assert.notEqual(savedCatalog?.produto_generico, 'GPC-SEGMENTO-ISOLADO-123');
      assert.notEqual(savedCatalog?.product_type_key, 'GPC-SEGMENTO-ISOLADO-123');

      // Verifica também que itens pesáveis (PER_WEIGHT) aprovados na curadoria NÃO pedem enriquecimento comercial
      assert.equal(
        skuNeedsPendingCommercialEnrichment({
          id: 'sku_pesavel_curado',
          price_basis: 'PER_WEIGHT',
          unidade_efetiva: 'KG',
        }),
        false,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Zero-Touch Pipeline — propagação direcionada de metadados comerciais ponta a ponta', () => {
  it('propaga alterações comerciais do catálogo apenas para o uid solicitado sem tocar outros usuários', async () => {
    const propStore = new InMemoryCatalogPropagationStore({
      catalog: [
        {
          id: 'sku_prop_01',
          gtin: '7890000000024',
          gtin_source: 'store_lookup',
          clean_display_name: 'Item Propagado 300g',
          commercial_name: 'Item Propagado Marca Nova 300g',
          brand: 'Marca Nova',
          image_url: 'https://cdn.example.com/item-propagado.jpg',
          price_basis: 'PER_PACK',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Mercearia Geral',
          produto_generico: 'Item Propagado',
          product_type_key: 'mercearia__item_propagado',
          product_type_label: 'Item Propagado',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
      expandedItemsByUser: {
        uid_alvo: [
          {
            id: 'compra_alvo__0',
            catalog_id: 'sku_prop_01',
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Mercearia Geral',
            produto_generico: 'Item Propagado',
            product_type_key: 'mercearia__item_propagado',
            product_type_label: 'Item Propagado',
            onde_guardamos_efetivo: 'Despensa/Armário',
            clean_display_name: 'Item Propagado 300g',
            data_compra: '2026-12-05T10:00:00.000Z',
          },
        ],
        uid_outro: [
          {
            id: 'compra_outro__0',
            catalog_id: 'sku_prop_01',
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Mercearia Geral',
            produto_generico: 'Item Propagado',
            product_type_key: 'mercearia__item_propagado',
            product_type_label: 'Item Propagado',
            onde_guardamos_efetivo: 'Despensa/Armário',
            clean_display_name: 'Item Propagado 300g',
            data_compra: '2026-12-05T10:00:00.000Z',
          },
        ],
      },
    });

    const summary = await propagateCatalogChangesToUsers({
      catalogIds: ['sku_prop_01'],
      uids: ['uid_alvo'],
      dryRun: false,
      store: propStore,
      referenceDate: '2026-12-09T14:00:00.000Z',
    });

    assert.equal(summary.users_scanned, 1);
    assert.equal(summary.users_synced, 1);
    const updatedTarget = propStore.expandedItemsByUser.get('uid_alvo')?.get('compra_alvo__0');
    const untouchedOther = propStore.expandedItemsByUser.get('uid_outro')?.get('compra_outro__0');
    assert.equal(updatedTarget?.image_url, 'https://cdn.example.com/item-propagado.jpg');
    assert.equal(updatedTarget?.brand, 'Marca Nova');
    assert.equal(updatedTarget?.ean, '7890000000024');
    assert.equal(untouchedOther?.image_url, undefined);
  });
});
