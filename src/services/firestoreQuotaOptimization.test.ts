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
import {
  STORE_SKU_PRICE_QUARTILES_SUMMARY_COLLECTION,
  STORE_SKU_PRICE_QUARTILES_SUMMARY_DOC_ID,
  invalidateCommercialRulesCache,
  loadFirestoreStoreSkuPriceQuartilesByTaxonomyKey,
} from './taxonomyCommercialEnricher.ts';
import { queryIndexedCountsForNetworkFromFirestore } from '../functions/eanOracleAndIndexRoutes.ts';
import { renderAdminDiagnosticMarkdown } from './adminDiagnosticsExportService.ts';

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

test('Frente 2: shouldSkipRedundantStoreSkuWrite pula quando inalterado e < 24h, e grava quando campo muda ou >= 24h', () => {
  const baseTimeMs = Date.parse('2026-12-30T00:00:00.000Z');
  const existing = makeSkuRecord({
    updated_at: '2026-12-30T00:00:00.000Z',
    last_seen_at: '2026-12-30T00:00:00.000Z',
  }) as unknown as Record<string, unknown>;

  // 1) Inalterado + 12h depois (< 24h) -> SKIP
  const twelveHoursLater = new Date(baseTimeMs + 12 * 3_600_000).toISOString();
  assert.equal(
    shouldSkipRedundantStoreSkuWrite({
      existingData: existing,
      incomingRecord: makeSkuRecord({
        updated_at: twelveHoursLater,
        last_seen_at: twelveHoursLater,
      }) as unknown as Record<string, unknown>,
    }),
    true,
  );

  // 2) Inalterado + 24h e 1min depois (>= 24h) -> GRAVA para renovar dentro do TTL de 36h
  const over24hLater = new Date(baseTimeMs + STORE_SKU_SKIP_WRITE_TTL_MS + 60_000).toISOString();
  assert.equal(
    shouldSkipRedundantStoreSkuWrite({
      existingData: existing,
      incomingRecord: makeSkuRecord({
        updated_at: over24hLater,
        last_seen_at: over24hLater,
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
          updated_at: twelveHoursLater,
          last_seen_at: twelveHoursLater,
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
