import test from 'node:test';
import assert from 'node:assert/strict';
import type { Firestore } from 'firebase-admin/firestore';
import {
  FirestoreStoreSkuIndexStore,
  InMemoryStoreSkuIndexStore,
  STORE_SKU_SKIP_WRITE_TTL_MS,
  shouldSkipRedundantStoreSkuWrite,
  type StoreSkuIndexRecord,
} from './storeEanIndexService.ts';
import {
  FirestoreStoreSkuTaxonomyBackfillStore,
  InMemoryStoreSkuTaxonomyBackfillStore,
  runStoreSkuTaxonomyBackfill,
} from './storeSkuTaxonomyBackfillService.ts';
import {
  ACTIVE_STOCK_SUMMARY_DOC_COLLECTION,
  ACTIVE_STOCK_SUMMARY_DOC_ID,
  invalidateDiscoveryGraphCaches,
  listActiveStockTaxonomySummary,
} from './discoveryGraphService.ts';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  STORE_SKU_PRICE_QUARTILES_SUMMARY_COLLECTION,
  STORE_SKU_PRICE_QUARTILES_SUMMARY_DOC_ID,
  invalidateCommercialRulesCache,
  loadFirestoreStoreSkuPriceQuartilesByTaxonomyKey,
  migrateTaxonomyPhysicalAndQuoteMetadata,
} from './taxonomyCommercialEnricher.ts';
import {
  createAdminEanOracleAndIndexRouter,
  queryIndexedCountsForNetworkFromFirestore,
} from '../functions/eanOracleAndIndexRoutes.ts';
import { renderAdminDiagnosticMarkdown } from './adminDiagnosticsExportService.ts';
import { FirestorePriceBenchmarksStore } from './priceBenchmarksService.ts';
import { FirestoreCatalogCommercialEnricherStore } from './catalogCommercialEnricher.ts';
import {
  FirestoreInternalStorePathsReader,
  getRegisteredStoreCategoryProviders,
} from './storeCategoryTreeService.ts';
import { FirestoreCatalogDeduplicationStore } from './catalogDeduplicationService.ts';
import {
  FirestoreRecalculateUserStore,
  clearRecalculateSharedReadCache,
} from '../functions/recalculateUser.ts';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import { InMemoryTaxonomyCascadePropagationStore } from './taxonomyCascadePropagationService.ts';
import { InMemoryZeroTouchQueueStore } from './zeroTouchQueueService.ts';
import { createCoreHttpRouter } from '../functions/http.ts';
import { createMarketPriceCacheRouter } from '../functions/marketPriceCacheRoutes.ts';
import { createIntelligenceRouter } from '../functions/intelligenceRoutes.ts';
import type { ProductTaxonomyStore } from './taxonomyCommercialEnricher.ts';

function makeSkuRecord(overrides: Partial<StoreSkuIndexRecord> = {}): StoreSkuIndexRecord {
  return {
    network: 'mambo',
    store_sku_id: 'sku-100',
    product_id: 'prod-100',
    gtin: '7891000100103',
    store_product_name: 'Azeite Extra Virgem 500ml',
    store_category_path: 'Mercearia > Azeites',
    measurement_unit: 'ml',
    unit_multiplier: 500,
    price: 39.9,
    regular_price: 44.9,
    promo_price: 39.9,
    loyalty_price: null,
    in_stock: true,
    image_url: 'https://cdn.example.com/azeite.jpg',
    product_url: 'https://www.mambo.com.br/azeite',
    mapped_product_type_key: 'azeites_e_oleos__azeite_de_oliva',
    mapping_source: 'taxonomy_deterministic',
    category_rank: 12,
    updated_at: '2026-12-30T00:00:00.000Z',
    last_seen_at: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

test('Frente 2: shouldSkipRedundantStoreSkuWrite pula quando inalterado e < 12h, e grava quando campo muda ou >= 12h', () => {
  assert.equal(STORE_SKU_SKIP_WRITE_TTL_MS, 12 * 60 * 60 * 1000);
  const baseTimeMs = Date.parse('2026-12-30T00:00:00.000Z');
  const existing = makeSkuRecord({
    updated_at: '2026-12-30T00:00:00.000Z',
    last_seen_at: '2026-12-30T00:00:00.000Z',
  }) as unknown as Record<string, unknown>;

  // 1) Inalterado + 6h depois (< 12h) -> SKIP
  const sixHoursLater = new Date(baseTimeMs + 6 * 3_600_000).toISOString();
  assert.equal(
    shouldSkipRedundantStoreSkuWrite({
      existingData: existing,
      incomingRecord: makeSkuRecord({
        updated_at: sixHoursLater,
        last_seen_at: sixHoursLater,
      }) as unknown as Record<string, unknown>,
    }),
    true,
  );

  // 2) Inalterado + 12h e 1min depois (>= 12h) -> GRAVA para renovar com folga dentro do TTL de 36h
  const over12hLater = new Date(baseTimeMs + STORE_SKU_SKIP_WRITE_TTL_MS + 60_000).toISOString();
  assert.equal(
    shouldSkipRedundantStoreSkuWrite({
      existingData: existing,
      incomingRecord: makeSkuRecord({
        updated_at: over12hLater,
        last_seen_at: over12hLater,
      }) as unknown as Record<string, unknown>,
    }),
    false,
  );

  // 3) Mudança de preço, estoque, nome, imagem, category_rank, gtin ou mapped_product_type_key -> GRAVA
  const mutations: Array<Partial<StoreSkuIndexRecord>> = [
    { price: 37.9, promo_price: 37.9 },
    { regular_price: 49.9 },
    { promo_price: null, price: 44.9 },
    { in_stock: false },
    { store_product_name: 'Azeite Extra Virgem 500ml Nova Safra' },
    { image_url: 'https://cdn.example.com/azeite-v2.jpg' },
    { category_rank: 5 },
    { gtin: '7891000100110' },
    { mapped_product_type_key: 'azeites_e_oleos__azeite_composto' },
  ];

  for (const patch of mutations) {
    assert.equal(
      shouldSkipRedundantStoreSkuWrite({
        existingData: existing,
        incomingRecord: makeSkuRecord({
          ...patch,
          updated_at: sixHoursLater,
          last_seen_at: sixHoursLater,
        }) as unknown as Record<string, unknown>,
      }),
      false,
      `Deveria gravar ao alterar ${Object.keys(patch).join(', ')}`,
    );
  }
});

test('Frente 2: InMemoryStoreSkuIndexStore e FirestoreStoreSkuIndexStore contabilizam skipped sem commitar batch em no-op', async () => {
  const initialIso = '2026-12-30T00:00:00.000Z';
  const laterWithin24hIso = '2026-12-30T08:00:00.000Z';
  const laterOver24hIso = '2026-12-31T02:00:00.000Z';

  // InMemory
  const mem = new InMemoryStoreSkuIndexStore();
  const first = await mem.upsertSkuRecordsBatchWithStats([
    makeSkuRecord({ updated_at: initialIso, last_seen_at: initialIso }),
  ]);
  assert.equal(first.created, 1);
  assert.equal(first.updated, 0);
  assert.equal(first.skipped, 0);

  const second = await mem.upsertSkuRecordsBatchWithStats([
    makeSkuRecord({ updated_at: laterWithin24hIso, last_seen_at: laterWithin24hIso }),
  ]);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.skipped, 1);
  assert.equal(second.total, 0);

  const third = await mem.upsertSkuRecordsBatchWithStats([
    makeSkuRecord({ updated_at: laterOver24hIso, last_seen_at: laterOver24hIso }),
  ]);
  assert.equal(third.created, 0);
  assert.equal(third.updated, 1);
  assert.equal(third.skipped, 0);
  assert.equal(third.total, 1);

  // Firestore mock: confirma que batch.commit() não é chamado quando todos os docs são pulados
  let batchCommits = 0;
  let batchSets = 0;
  const nowIso = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const storedDoc = makeSkuRecord({ updated_at: nowIso, last_seen_at: nowIso });
  const mockDb = {
    collection: () => ({
      doc: (id: string) => ({ id }),
    }),
    getAll: async (...refs: Array<{ id: string }>) =>
      refs.map((r) => ({
        id: r.id,
        exists: r.id === 'mambo__sku-100',
        data: () => (r.id === 'mambo__sku-100' ? { ...storedDoc } : undefined),
      })),
    batch: () => ({
      set: () => {
        batchSets += 1;
      },
      commit: async () => {
        batchCommits += 1;
      },
    }),
  } as unknown as Firestore;

  const fsStore = new FirestoreStoreSkuIndexStore(mockDb);
  const currentIso = new Date().toISOString();
  const noopRes = await fsStore.upsertSkuRecordsBatchWithStats([
    makeSkuRecord({ updated_at: currentIso, last_seen_at: currentIso }),
  ]);
  assert.equal(noopRes.skipped, 1);
  assert.equal(noopRes.updated, 0);
  assert.equal(batchSets, 0);
  assert.equal(batchCommits, 0);

  // Com preço alterado -> 1 write e 1 commit
  const writeRes = await fsStore.upsertSkuRecordsBatchWithStats([
    makeSkuRecord({ price: 35.5, promo_price: 35.5, updated_at: currentIso, last_seen_at: currentIso }),
  ]);
  assert.equal(writeRes.updated, 1);
  assert.equal(writeRes.skipped, 0);
  assert.equal(batchSets, 1);
  assert.equal(batchCommits, 1);
});

test('Frente 2: adminDiagnosticsExportService exibe contagem de pulados separada de atualizados no .md', () => {
  const md = renderAdminDiagnosticMarkdown(
    {
      paretoStatus: null,
      eanOracleStatus: null,
      pipelineAutomationStatus: null,
      amazonRecomendaStatus: null,
      categoryTrees: {},
      collectionReadWarnings: [],
      networkSkuCounters: [
        {
          slug: 'mambo',
          name: 'Mambo',
          platform: 'vtex',
          enabled: true,
          feature_flag_env: null,
          total_skus: 800,
          skus_with_ean: 700,
          mapped_taxonomy_skus: 760,
          in_stock_skus: 750,
          weighable_internal_ean_skus: 0,
          fresh_skus: 780,
          expired_skus: 20,
          last_updated_at: '2026-12-30T10:01:00.000Z',
        },
      ],
      storeEanIndexStatus: {
        last_run_by_network: {
          mambo: {
            attempted_at: '2026-12-30T10:00:00.000Z',
            finished_at: '2026-12-30T10:01:00.000Z',
            duration_ms: 60_000,
            status: 'OK',
            skus_created: 5,
            skus_updated: 45,
            skus_skipped: 750,
            pages_scanned: 10,
            warnings_count: 0,
            summary_message: '10 pág. varridas, 50 gravados, 750 pulados',
          },
        },
        last_summary: {
          results_by_network: {
            mambo: {
              products_scanned: 800,
              sku_records_created: 5,
              sku_records_updated: 45,
              sku_records_skipped: 750,
            },
          },
        },
      },
    },
    new Date('2026-12-30T12:00:00.000Z'),
  );

  assert.match(md, /Pulados/i);
  assert.match(md, /750 pulados/);
  assert.match(md, /5\+ \/ 45~/);
});

test('Frente 1 (Padrão 1): backfill paginado com onlyUnmapped + maxDocs + cursor evita re-varrer coleção inteira', async () => {
  const store = new InMemoryStoreSkuTaxonomyBackfillStore({
    taxonomyDocs: [
      {
        id: 'azeites_e_oleos__azeite_de_oliva',
        product_type_key: 'azeites_e_oleos__azeite_de_oliva',
        active: true,
        produto_generico: 'Azeite de Oliva',
        categoria_macro: 'Mercearia',
        keywords: ['azeite de oliva', 'azeite extra virgem'],
      },
    ],
    storeSkuDocs: {
      'mambo__001': {
        network: 'mambo',
        store_sku_id: '001',
        store_product_name: 'Azeite Já Mapeado 500ml',
        mapped_product_type_key: 'azeites_e_oleos__azeite_de_oliva',
      },
      'mambo__002': {
        network: 'mambo',
        store_sku_id: '002',
        store_product_name: 'Azeite de Oliva Extra Virgem 500ml',
        mapped_product_type_key: null,
      },
      'mambo__003': {
        network: 'mambo',
        store_sku_id: '003',
        store_product_name: 'Azeite de Oliva Clássico 500ml',
        mapped_product_type_key: null,
      },
      'mambo__004': {
        network: 'mambo',
        store_sku_id: '004',
        store_product_name: 'Azeite de Oliva Português 500ml',
        mapped_product_type_key: null,
      },
    },
  });

  // Página 1: onlyUnmapped=true, maxDocs=2 -> ignora mambo__001 (já mapeado) e lê apenas 002 e 003
  const page1 = await runStoreSkuTaxonomyBackfill(
    {
      dryRun: true,
      networks: ['mambo'],
      onlyUnmapped: true,
      maxDocs: 2,
    },
    { store },
  );
  assert.equal(page1.total_scanned, 2);
  assert.equal(page1.already_mapped, 0);
  assert.equal(page1.has_more, true);
  assert.equal(page1.next_cursor_doc_id, 'mambo__003');

  // Página 2: retoma do cursor 'mambo__003' -> lê apenas mambo__004 e encerra sem recomeçar do início
  const page2 = await runStoreSkuTaxonomyBackfill(
    {
      dryRun: true,
      networks: ['mambo'],
      onlyUnmapped: true,
      startAfterDocId: page1.next_cursor_doc_id,
      maxDocs: 2,
    },
    { store },
  );
  assert.equal(page2.total_scanned, 1);
  assert.equal(page2.has_more, false);
  assert.equal(page2.next_cursor_doc_id, null);

  // Valida que FirestoreStoreSkuTaxonomyBackfillStore usa where(network) + where(mapped_product_type_key == null) + select + limit
  const whereClauses: Array<[string, string, unknown]> = [];
  let selectedFields: string[] = [];
  let appliedLimit: number | null = null;
  const queryObj = {
    where(field: string, op: string, val: unknown) {
      whereClauses.push([field, op, val]);
      return queryObj;
    },
    select(...fields: string[]) {
      selectedFields = fields;
      return queryObj;
    },
    orderBy() {
      return queryObj;
    },
    limit(n: number) {
      appliedLimit = n;
      return queryObj;
    },
    startAfter() {
      return queryObj;
    },
    async get() {
      return {
        empty: false,
        size: 1,
        docs: [
          {
            id: 'mambo__002',
            data: () => ({
              network: 'mambo',
              store_sku_id: '002',
              store_product_name: 'Azeite 500ml',
              mapped_product_type_key: null,
            }),
          },
        ],
      };
    },
  };
  const fsBackfill = new FirestoreStoreSkuTaxonomyBackfillStore({
    collection: () => queryObj,
  } as unknown as Firestore);
  const docs = await fsBackfill.listStoreSkuDocs({
    networks: ['mambo'],
    onlyUnmapped: true,
    maxDocs: 50,
  });
  assert.equal(docs.length, 1);
  assert.deepEqual(whereClauses, [
    ['network', '==', 'mambo'],
    ['mapped_product_type_key', '==', null],
  ]);
  assert.ok(selectedFields.includes('store_product_name'));
  assert.equal(appliedLimit, 50);
});

test('Frente 1 (Padrão 2): markStaleSkusOutOfStock usa query seletiva, GPA usa db.getAll por SKU ID e Oba usa .count().get()', async () => {
  // 1) markStaleSkusOutOfStock com filtro seletivo `(network, in_stock, updated_at < staleBeforeIso)`
  const staleWheres: Array<[string, string, unknown]> = [];
  let staleLimit = 0;
  let staleSelect: string[] = [];
  const staleQuery = {
    where(f: string, op: string, v: unknown) {
      staleWheres.push([f, op, v]);
      return staleQuery;
    },
    select(...fields: string[]) {
      staleSelect = fields;
      return staleQuery;
    },
    limit(n: number) {
      staleLimit = n;
      return staleQuery;
    },
    async get() {
      return {
        docs: [
          {
            id: 'mambo__old-1',
            ref: { id: 'mambo__old-1' },
            data: () => ({
              in_stock: true,
              last_seen_at: '2026-12-20T00:00:00.000Z',
              updated_at: '2026-12-20T00:00:00.000Z',
            }),
          },
        ],
      };
    },
  };
  let markedRefs = 0;
  const staleDb = {
    collection: () => staleQuery,
    batch: () => ({
      set: () => {
        markedRefs += 1;
      },
      commit: async () => undefined,
    }),
  } as unknown as Firestore;

  const skuStore = new FirestoreStoreSkuIndexStore(staleDb);
  const staleRes = await skuStore.markStaleSkusOutOfStock({
    network: 'mambo',
    staleBeforeIso: '2026-12-27T00:00:00.000Z',
    nowIso: '2026-12-30T00:00:00.000Z',
  });
  assert.equal(staleRes.marked_out_of_stock, 1);
  assert.equal(markedRefs, 1);
  assert.deepEqual(staleWheres, [
    ['network', '==', 'mambo'],
    ['in_stock', '==', true],
    ['updated_at', '<', '2026-12-27T00:00:00.000Z'],
  ]);
  assert.deepEqual(staleSelect, ['in_stock', 'last_seen_at', 'updated_at']);
  assert.ok(staleLimit > 0 && staleLimit <= 2000);

  // 2) loadExistingGtinsBySkuIds usa db.getAll apenas nos IDs da página (0 collection scans)
  let getAllIds: string[] = [];
  let collectionScanCalls = 0;
  const gtinDb = {
    collection: () => ({
      doc: (id: string) => ({ id }),
      where: () => {
        collectionScanCalls += 1;
        throw new Error('Não deve fazer scan de coleção');
      },
    }),
    getAll: async (...refs: Array<{ id: string }>) => {
      getAllIds = refs.map((r) => r.id);
      return refs.map((r) => ({
        id: r.id,
        exists: r.id === 'paodeacucar__111',
        data: () => ({ store_sku_id: '111', gtin: '7891000111111' }),
      }));
    },
  } as unknown as Firestore;

  const gtinStore = new FirestoreStoreSkuIndexStore(gtinDb);
  const gtinMap = await gtinStore.loadExistingGtinsBySkuIds('paodeacucar', ['111', '222']);
  assert.equal(collectionScanCalls, 0);
  assert.deepEqual(getAllIds, ['paodeacucar__111', 'paodeacucar__222']);
  assert.equal(gtinMap.get('111'), '7891000111111');
  assert.equal(gtinMap.has('222'), false);

  // 3) queryIndexedCountsForNetworkFromFirestore('oba') usa .count().get() e nunca baixa a coleção do Oba
  let obaCountCalls = 0;
  let obaFullGetCalls = 0;
  const makeObaQuery = (filters: Array<[string, string, unknown]> = []) => {
    const q = {
      where: (f: string, op: string, v: unknown) => makeObaQuery([...filters, [f, op, v]]),
      orderBy: () => ({
        select: () => ({
          limit: (n: number) => ({
            get: async () => {
              assert.equal(n, 1);
              return {
                docs: [{ data: () => ({ updated_at: '2026-12-30T10:00:00.000Z' }) }],
              };
            },
          }),
        }),
      }),
      select: () => ({
        get: async () => {
          obaFullGetCalls += 1;
          return { docs: [] };
        },
      }),
      count: () => ({
        get: async () => {
          obaCountCalls += 1;
          return { data: () => ({ count: 42 }) };
        },
      }),
    };
    return q;
  };
  const obaDb = {
    collection: () => makeObaQuery(),
  } as unknown as Firestore;

  const obaCounts = await queryIndexedCountsForNetworkFromFirestore('oba', obaDb);
  assert.equal(obaCountCalls, 5);
  assert.equal(obaFullGetCalls, 0);
  assert.equal(obaCounts.total_skus, 42);
  assert.equal(obaCounts.last_updated_at, '2026-12-30T10:00:00.000Z');
});

test('Frente 1 (Padrão 3): listActiveStockTaxonomySummary e loadFirestoreStoreSkuPriceQuartilesByTaxonomyKey usam resumo persistido (1 leitura vs 58k)', async () => {
  invalidateDiscoveryGraphCaches();
  invalidateCommercialRulesCache();

  const nowMs = Date.now();
  let storeSkuScanCalls = 0;

  const summaryMockDb = {
    collection: (name: string) => {
      if (name === ACTIVE_STOCK_SUMMARY_DOC_COLLECTION || name === STORE_SKU_PRICE_QUARTILES_SUMMARY_COLLECTION) {
        return {
          doc: (docId: string) => ({
            get: async () => {
              if (docId === ACTIVE_STOCK_SUMMARY_DOC_ID) {
                return {
                  exists: true,
                  data: () => ({
                    updated_at_ms: nowMs - 5 * 60 * 1000,
                    total_active_skus: 1234,
                    by_key: {
                      azeites_e_oleos__azeite_de_oliva: {
                        sku_count: 18,
                        by_network: { mambo: 10, stmarche: 8 },
                      },
                    },
                  }),
                };
              }
              if (docId === STORE_SKU_PRICE_QUARTILES_SUMMARY_DOC_ID) {
                return {
                  exists: true,
                  data: () => ({
                    updated_at_ms: nowMs - 10 * 60 * 1000,
                    by_taxonomy_key: {
                      azeites_e_oleos__azeite_de_oliva: {
                        p25_price: 29.9,
                        reference_price_median: 39.9,
                        p75_price: 49.9,
                      },
                    },
                  }),
                };
              }
              return { exists: false, data: () => undefined };
            },
          }),
        };
      }
      return {
        where: () => {
          storeSkuScanCalls += 1;
          throw new Error('Não deve varrer store_sku_index quando o doc de resumo está fresco');
        },
      };
    },
  } as unknown as Firestore;

  const stockSummary = await listActiveStockTaxonomySummary({ db: summaryMockDb, nowMs });
  assert.equal(stockSummary.total_active_skus, 1234);
  assert.equal(stockSummary.total_active_keys, 1);
  assert.equal(
    stockSummary.by_key.get('azeites_e_oleos__azeite_de_oliva')?.sku_count,
    18,
  );

  const quartiles = await loadFirestoreStoreSkuPriceQuartilesByTaxonomyKey([], {
    db: summaryMockDb,
  });
  assert.equal(quartiles.get('azeites_e_oleos__azeite_de_oliva')?.reference_price_median, 39.9);
  assert.equal(storeSkuScanCalls, 0);
});

test('Onda 3: migrateTaxonomyPhysicalAndQuoteMetadata lê config/store_sku_price_quartiles_summary sem varrer store_sku_index', async () => {
  let storeSkuQueried = false;
  const mockDb = {
    collection: (name: string) => {
      if (name === 'product_taxonomy') {
        return {
          get: async () => ({
            docs: [
              {
                id: 'azeites_e_oleos__azeite_de_oliva',
                ref: { id: 'azeites_e_oleos__azeite_de_oliva' },
                data: () => ({
                  product_type_key: 'azeites_e_oleos__azeite_de_oliva',
                  produto_generico: 'Azeite de Oliva',
                  categoria_macro: 'Mercearia',
                  subcategoria: 'Óleos e Azeites',
                  active: true,
                }),
              },
            ],
          }),
        };
      }
      if (name === 'global_products_catalog') {
        return {
          get: async () => ({ docs: [] }),
        };
      }
      if (name === STORE_SKU_PRICE_QUARTILES_SUMMARY_COLLECTION) {
        return {
          doc: (id: string) => ({
            get: async () => ({
              exists: id === STORE_SKU_PRICE_QUARTILES_SUMMARY_DOC_ID,
              data: () => ({
                by_taxonomy_key: {
                  azeites_e_oleos__azeite_de_oliva: {
                    p25_price: 29.9,
                    reference_price_median: 39.9,
                    p75_price: 49.9,
                  },
                },
              }),
            }),
          }),
        };
      }
      if (name === 'store_sku_index') {
        storeSkuQueried = true;
        throw new Error('Não deve varrer store_sku_index quando o resumo de quartis existe');
      }
      return { get: async () => ({ docs: [] }) };
    },
    batch: () => ({
      set: () => undefined,
      commit: async () => undefined,
    }),
  } as unknown as Firestore;

  const res = await migrateTaxonomyPhysicalAndQuoteMetadata({ db: mockDb, dryRun: true });
  assert.equal(storeSkuQueried, false);
  assert.equal(res.nodes_with_reference_price, 1);
  assert.equal(res.sample_updated_nodes[0]?.reference_price_median, 39.9);
});

test('Onda 3: priceBenchmarks, catalogCommercialEnricher, storeCategoryTree e catalogDeduplication usam índices compostos, .select() e short-circuit', async () => {
  // 1) FirestorePriceBenchmarksStore: filtro por productTypeKeys + select em compras
  const priceWheres: Array<[string, string, unknown]> = [];
  let priceSelect: string[] = [];
  let priceLimit: number | null = null;
  let comprasSelect: string[] = [];

  const priceDb = {
    collection: (name: string) => {
      if (name === 'store_sku_index') {
        const q = {
          where(f: string, op: string, v: unknown) {
            priceWheres.push([f, op, v]);
            return q;
          },
          select(...fields: string[]) {
            priceSelect = fields;
            return q;
          },
          limit(n: number) {
            priceLimit = n;
            return q;
          },
          async get() {
            return {
              docs: [
                {
                  id: 'stmarche__1',
                  data: () => ({
                    network: 'stmarche',
                    store_product_name: 'Café Torrado 500g',
                    mapped_product_type_key: 'cafes__cafe_moido',
                    price: 22.9,
                    in_stock: true,
                  }),
                },
              ],
            };
          },
        };
        return q;
      }
      return {
        select(...fields: string[]) {
          if (name.endsWith('/compras')) comprasSelect = fields;
          return {
            limit: () => ({
              get: async () => ({ docs: [] }),
            }),
          };
        },
      };
    },
  } as unknown as Firestore;

  const pbStore = new FirestorePriceBenchmarksStore(priceDb);
  const marketDocs = await pbStore.listMarketPriceCache(200, {
    productTypeKeys: ['cafes__cafe_moido'],
  });
  assert.equal(marketDocs.length, 1);
  assert.deepEqual(priceWheres, [
    ['mapped_product_type_key', 'in', ['cafes__cafe_moido']],
    ['in_stock', '==', true],
  ]);
  assert.ok(priceSelect.includes('mapped_product_type_key'));
  assert.equal(priceLimit, 200);

  await pbStore.listUserPurchases({ uid: 'u1' });
  assert.ok(comprasSelect.includes('itens'));
  assert.ok(comprasSelect.includes('supermercado'));

  // 2) FirestoreCatalogCommercialEnricherStore.lookupStoreEanIndexByEans: .select() + todas redes ativas (ex: stmarche)
  let enricherSelect: string[] = [];
  const enricherDb = {
    collection: () => ({
      where: () => ({
        select: (...fields: string[]) => {
          enricherSelect = fields;
          return {
            get: async () => ({
              docs: [
                {
                  id: 'stmarche__55',
                  data: () => ({
                    network: 'stmarche',
                    gtin: '7891000100103',
                    store_sku_id: '55',
                    product_id: 'P55',
                    store_product_name: 'Leite Integral 1L',
                    updated_at: '2026-12-30T00:00:00.000Z',
                  }),
                },
              ],
            }),
          };
        },
      }),
    }),
  } as unknown as Firestore;
  const enricherStore = new FirestoreCatalogCommercialEnricherStore(enricherDb);
  const hits = await enricherStore.lookupStoreEanIndexByEans(['7891000100103']);
  assert.deepEqual(enricherSelect, [
    'network',
    'gtin',
    'ean',
    'store_sku_id',
    'product_id',
    'store_product_name',
    'updated_at',
  ]);
  assert.equal(hits.get('7891000100103')?.stmarche?.store_sku_id, '55');

  // 3) FirestoreInternalStorePathsReader: não consulta store_sku_index; usa store_category_trees + global_products_catalog
  let treeReaderTouchedStoreSku = false;
  const treeDb = {
    collection: (name: string) => {
      if (name === 'store_sku_index') {
        treeReaderTouchedStoreSku = true;
        throw new Error('Não deve ler store_sku_index sem filtro');
      }
      if (name === 'store_category_trees') {
        return {
          select: () => ({
            limit: () => ({
              get: async () => ({
                docs: [
                  {
                    id: 'mambo',
                    data: () => ({
                      rede_slug: 'mambo',
                      paths: ['Mercearia > Azeites'],
                    }),
                  },
                ],
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          limit: () => ({
            get: async () => ({ docs: [] }),
          }),
        }),
      };
    },
  } as unknown as Firestore;
  const treeReader = new FirestoreInternalStorePathsReader(treeDb);
  const internalPaths = await treeReader.readInternalPathsByNetwork(
    getRegisteredStoreCategoryProviders(),
  );
  assert.equal(treeReaderTouchedStoreSku, false);
  assert.ok(internalPaths.mambo?.some((p) => p.includes('Azeites')));

  // 4) FirestoreCatalogDeduplicationStore: short-circuit sem absorvidos + .select() em itens_expandidos
  let dedupGroupCalled = 0;
  let dedupSelect: string[] = [];
  const dedupDb = {
    collectionGroup: () => ({
      select: (...fields: string[]) => {
        dedupSelect = fields;
        return {
          get: async () => {
            dedupGroupCalled += 1;
            return { docs: [] };
          },
        };
      },
    }),
  } as unknown as Firestore;
  const dedupStore = new FirestoreCatalogDeduplicationStore(dedupDb);
  const emptyShortCircuit = await dedupStore.listUserExpandedItemReferenceDocs(undefined, []);
  assert.deepEqual(emptyShortCircuit, []);
  assert.equal(dedupGroupCalled, 0);

  await dedupStore.listUserExpandedItemReferenceDocs(undefined, ['absorbed_1']);
  assert.equal(dedupGroupCalled, 1);
  assert.ok(dedupSelect.includes('catalog_id'));
  assert.ok(dedupSelect.includes('global_product_id'));
});

test('Onda 3: FirestoreRecalculateUserStore aplica cache TTL em memória para global_products_catalog e product_taxonomy', async () => {
  let nowMs = 1_000_000;
  let catalogReads = 0;
  let taxonomyReads = 0;
  const mockDb = {
    collection: (name: string) => ({
      get: async () => {
        if (name === 'global_products_catalog') {
          catalogReads += 1;
          return { docs: [{ id: 'c1', data: () => ({ descricao: 'Café' }) }] };
        }
        if (name === 'product_taxonomy') {
          taxonomyReads += 1;
          return { docs: [{ id: 'cafes__cafe_moido', data: () => ({ active: true }) }] };
        }
        return { docs: [] };
      },
    }),
  } as unknown as Firestore;

  clearRecalculateSharedReadCache(mockDb);
  const storeA = new FirestoreRecalculateUserStore(mockDb, {
    sharedReadCacheTtlMs: 90_000,
    nowFn: () => nowMs,
  });
  const storeB = new FirestoreRecalculateUserStore(mockDb, {
    sharedReadCacheTtlMs: 90_000,
    nowFn: () => nowMs,
  });

  await storeA.listGlobalCatalog();
  await storeB.listGlobalCatalog();
  await storeA.listProductTaxonomy();
  await storeB.listProductTaxonomy();
  assert.equal(catalogReads, 1);
  assert.equal(taxonomyReads, 1);

  // Após expirar TTL (> 90s), recarrega normalmente
  nowMs += 91_000;
  await storeB.listGlobalCatalog();
  await storeB.listProductTaxonomy();
  assert.equal(catalogReads, 2);
  assert.equal(taxonomyReads, 2);
});

test('Onda 3 (Anti-504): POST /store-ean-index/sync exige 1 rede por chamada e POST /propagate-taxonomy-to-users enfileira recálculo', async () => {
  // 1) POST /api/admin/store-ean-index/sync rejeita omissão ou múltiplas redes com 400 SINGLE_NETWORK_REQUIRED
  const syncApp = express();
  syncApp.use(express.json());
  syncApp.use(
    '/api/admin',
    createAdminEanOracleAndIndexRouter({
      apiToken: 'onda3-sync-token',
      listAdminUsers: async () => [{ email: 'admin@recompra.app', role: 'super_admin', active: true }],
    }),
  );
  const syncServer = await new Promise<import('node:http').Server>((resolve) => {
    const s = syncApp.listen(0, () => resolve(s));
  });
  try {
    const { port } = syncServer.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}/api/admin/store-ean-index/sync`;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer onda3-sync-token',
      'x-admin-email': 'admin@recompra.app',
    };

    const omittedRes = await fetch(base, { method: 'POST', headers, body: JSON.stringify({}) });
    assert.equal(omittedRes.status, 400);
    const omittedBody = (await omittedRes.json()) as { error?: { code?: string } };
    assert.equal(omittedBody.error?.code, 'SINGLE_NETWORK_REQUIRED');

    const multiRes = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({ networks: ['mambo', 'stmarche'] }),
    });
    assert.equal(multiRes.status, 400);
    const multiBody = (await multiRes.json()) as { error?: { code?: string } };
    assert.equal(multiBody.error?.code, 'SINGLE_NETWORK_REQUIRED');
  } finally {
    await new Promise<void>((resolve) => syncServer.close(() => resolve()));
  }

  // 2) POST /api/admin/propagate-taxonomy-to-users enfileira recálculo no zeroTouchQueueStore (modo 'queued')
  const cascadeStore = new InMemoryTaxonomyCascadePropagationStore({
    taxonomyDocs: [
      {
        id: 'carnes_bovinas__picanha',
        product_type_key: 'carnes_bovinas__picanha',
        active: true,
        produto_generico: 'Picanha Bovina',
        categoria_macro: 'Carnes',
        subcategoria: 'Bovinos',
        keywords: ['picanha'],
      },
      {
        id: 'carnes_bovinas__cortes_churrasco',
        product_type_key: 'carnes_bovinas__cortes_churrasco',
        active: false,
        replaced_by_keys: ['carnes_bovinas__picanha'],
      },
    ],
    catalogDocs: {},
    users: {
      uid_queued_1: {
        subcollections: {
          itens_expandidos: {
            e1: {
              clean_display_name: 'Picanha Bovina 1kg',
              product_type_key: 'carnes_bovinas__cortes_churrasco',
            },
          },
        },
      },
    },
  });
  const queueStore = new InMemoryZeroTouchQueueStore();
  const adminApp = express();
  adminApp.use(express.json());
  adminApp.use(
    '/api/admin',
    createAdminOperationsRouter({
      apiToken: 'onda3-admin-token',
      adapter: {} as AdminOperationsAdapter,
      taxonomyCascadePropagationStore: cascadeStore,
      zeroTouchQueueStore: queueStore,
    }),
  );
  const adminServer = await new Promise<import('node:http').Server>((resolve) => {
    const s = adminApp.listen(0, () => resolve(s));
  });
  try {
    const { port } = adminServer.address() as AddressInfo;
    const res = await fetch(
      `http://127.0.0.1:${port}/api/admin/propagate-taxonomy-to-users`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer onda3-admin-token',
        },
        body: JSON.stringify({ dryRun: false, skipCatalogAudit: true }),
      },
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      recalculate_mode: string;
      enqueued_recalc_job_ids: string[];
    };
    assert.equal(body.ok, true);
    assert.equal(body.recalculate_mode, 'queued');
    assert.equal(body.enqueued_recalc_job_ids.length, 1);
  } finally {
    await new Promise<void>((resolve) => adminServer.close(() => resolve()));
  }
});

test('Onda 3B: rotas aposentadas retornam 410 Gone e /api/intelligence/price-benchmarks exige uid no Firebase JWT sem exigir product_type_key', async () => {
  let receivedMarketCacheKeys: ReadonlyArray<string> | undefined;

  const app = express();
  app.use(express.json());
  app.use('/api/core', createCoreHttpRouter());
  app.use(
    '/api/market-cache',
    createMarketPriceCacheRouter({
      verifyFirebaseIdToken: async (tok) => (tok === 'uid-1-tok' ? { uid: 'uid_1' } : null),
    }),
  );
  const mockTaxonomyStore: ProductTaxonomyStore = {
    listTaxonomyNodes: async () => [],
    getTaxonomyNode: async () => null,
    saveTaxonomyNode: async () => undefined,
    listCatalogSummary: async () => [],
  };

  app.use(
    '/api/intelligence',
    createIntelligenceRouter({
      taxonomyStore: mockTaxonomyStore,
      verifyFirebaseIdToken: async (tok) =>
        tok === 'uid-1-tok' ? { uid: 'uid_1', email: 'u1@recompra.app' } : null,
      store: {
        async listUserPurchases(opts) {
          return opts?.uid === 'uid_1'
            ? [
                {
                  id: 'c_1',
                  uid: 'uid_1',
                  supermercado: 'Mambo',
                  data_emissao: '2026-12-20T10:00:00.000Z',
                  itens: [
                    {
                      descricao_original: 'CAFE PILAO 500G',
                      product_type_key: 'cafes__cafe_moido',
                      valorUnitario: 20,
                      unidade_efetiva: 'UN',
                    },
                  ],
                },
              ]
            : [];
        },
        async listMarketPriceCache(_limit, opts) {
          receivedMarketCacheKeys = opts?.productTypeKeys;
          return [];
        },
        async listGlobalCatalog() {
          return [];
        },
      },
    }),
  );

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    for (const path of ['/api/core/ingest-preview', '/api/core/reprocess', '/api/core/urgency-evaluate']) {
      const res = await fetch(`${baseUrl}${path}`, { method: 'POST' });
      assert.equal(res.status, 410, `${path} deve retornar 410`);
    }

    const mcGet = await fetch(`${baseUrl}/api/market-cache/offers`, {
      headers: { Authorization: 'Bearer uid-1-tok' },
    });
    assert.equal(mcGet.status, 410);
    const mcPost = await fetch(`${baseUrl}/api/market-cache/offers`, {
      method: 'POST',
      headers: { Authorization: 'Bearer uid-1-tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ offers: [] }),
    });
    assert.equal(mcPost.status, 410);

    // Firebase JWT sem ?uid=... -> 400
    const missingUid = await fetch(`${baseUrl}/api/intelligence/price-benchmarks`, {
      headers: { Authorization: 'Bearer uid-1-tok' },
    });
    assert.equal(missingUid.status, 400);

    // Firebase JWT com ?uid=uid_1 e SEM product_type_key -> 200 e lookup escopado pelas chaves do usuário
    const uidOnly = await fetch(`${baseUrl}/api/intelligence/price-benchmarks?uid=uid_1`, {
      headers: { Authorization: 'Bearer uid-1-tok' },
    });
    assert.equal(uidOnly.status, 200);
    const uidBody = (await uidOnly.json()) as { ok: boolean; benchmarks: Array<{ product_type_key: string }> };
    assert.equal(uidBody.ok, true);
    assert.equal(uidBody.benchmarks.length, 1);
    assert.equal(uidBody.benchmarks[0]?.product_type_key, 'cafes__cafe_moido');
    assert.deepEqual(receivedMarketCacheKeys, ['cafes__cafe_moido']);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
