import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEanOracleAsciiQueries,
  evaluateOracleCandidateMasterDataGates,
  extractMeasureFromVtexCandidateMetadata,
  extractOracleNormalizedMeasure,
  runEanOracleCascadeBatch,
  type EanOracleStore,
} from './eanOracleCascadeService.ts';
import {
  InMemoryStoreSkuIndexStore,
  NIGHTLY_SLICE_MAX_PAGES,
  NIGHTLY_SLICE_MAX_PAGES_VTEX,
  runNightlyCatalogRefreshSlice,
  STORE_SKU_SKIP_WRITE_TTL_MS,
  VTEX_DEFAULT_LEAF_STRATEGY,
  type StoreEanIndexCheckpointDoc,
  type StoreEanIndexStore,
} from './storeEanIndexService.ts';
import type { FetchLike } from './storeCategoryTreeService.ts';

function createJsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? 'OK' : 'ERROR',
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null,
    },
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  } as unknown as Response;
}

function createMemoryCheckpointStore(
  initialCheckpoint: StoreEanIndexCheckpointDoc | null = null,
): StoreEanIndexStore & { checkpoint: StoreEanIndexCheckpointDoc | null } {
  let checkpoint = initialCheckpoint;
  return {
    get checkpoint() {
      return checkpoint;
    },
    async upsertIndexRecordsBatch(records) {
      return records.length;
    },
    async lookupByEan() {
      return {};
    },
    async lookupBatchByEans() {
      return new Map();
    },
    async listAllEntries() {
      return [];
    },
    async upsertMarketOffersBatch(offers) {
      return offers.length;
    },
    async listStMarcheDeparaSkus() {
      return new Map();
    },
    async getCheckpoint() {
      return checkpoint;
    },
    async saveCheckpoint(next) {
      checkpoint = next;
    },
  };
}

function createMemoryOracleStore(
  docs: Array<Record<string, unknown> & { id: string }>,
): EanOracleStore & {
  docsById: Map<string, Record<string, unknown> & { id: string }>;
  savedBatchStatus: Record<string, unknown> | null;
} {
  const docsById = new Map(docs.map((d) => [d.id, { ...d }]));
  let savedBatchStatus: Record<string, unknown> | null = null;
  return {
    docsById,
    get savedBatchStatus() {
      return savedBatchStatus;
    },
    async listCatalogDocs() {
      return Array.from(docsById.values());
    },
    async getCatalogDoc(docId) {
      return docsById.get(docId) ?? null;
    },
    async findExistingCatalogOwnerByEan() {
      return null;
    },
    async patchCatalogDoc(docId, patch) {
      const prev = docsById.get(docId) ?? { id: docId };
      docsById.set(docId, { ...prev, ...patch, id: docId });
    },
    async listTaxonomyDocs() {
      return [];
    },
    async saveBatchStatus(status) {
      savedBatchStatus = status;
    },
    async getBatchStatus() {
      return savedBatchStatus;
    },
  };
}

test('Frente 1.1 & 1.2: runNightlyCatalogRefreshSlice aplica 36 páginas em VTEX e mantém 18 páginas em GPA/Shopify', async () => {
  assert.equal(STORE_SKU_SKIP_WRITE_TTL_MS, 12 * 60 * 60 * 1000);
  assert.equal(NIGHTLY_SLICE_MAX_PAGES, 18);
  assert.equal(NIGHTLY_SLICE_MAX_PAGES_VTEX, 36);

  // 1) Rede VTEX (mambo) com 40 folhas L2 -> fatia padrão percorre 36 páginas
  const vtexTree = [
    {
      id: 1,
      name: 'Mercearia',
      children: Array.from({ length: 40 }, (_, i) => ({
        id: 100 + i,
        name: `Subcategoria ${i + 1}`,
        children: [{ id: 1000 + i, name: `Folha L3 ${i + 1}`, children: [] }],
      })),
    },
  ];

  const vtexRequestedLeaves: string[] = [];
  const vtexFetch: FetchLike = async (rawUrl) => {
    const url = new URL(String(rawUrl));
    if (url.pathname.endsWith('/category/tree/3')) {
      return createJsonResponse(vtexTree);
    }
    const fq = url.searchParams.get('fq') ?? '';
    vtexRequestedLeaves.push(fq);
    const idx = vtexRequestedLeaves.length;
    return createJsonResponse([
      {
        productId: `MB-${idx}`,
        productName: `Produto Teste ${idx} 500g`,
        brand: 'MarcaTeste',
        categories: ['/Mercearia/Subcategoria/'],
        items: [
          {
            itemId: `MB-SKU-${idx}`,
            ean: `7891000100${String(idx).padStart(3, '0')}`,
            sellers: [
              {
                sellerDefault: true,
                commertialOffer: { Price: 12.9, ListPrice: 14.9, IsAvailable: true },
              },
            ],
          },
        ],
      },
    ]);
  };

  const vtexStore = createMemoryCheckpointStore();
  const vtexSkuStore = new InMemoryStoreSkuIndexStore();
  const vtexResult = await runNightlyCatalogRefreshSlice(
    { network: 'mambo' },
    {
      store: vtexStore,
      skuStore: vtexSkuStore,
      fetchFn: vtexFetch,
      batchMinJitterMs: 0,
      batchMaxJitterMs: 0,
    },
  );

  assert.equal(vtexResult.network, 'mambo');
  assert.equal(vtexResult.pages_scanned, NIGHTLY_SLICE_MAX_PAGES_VTEX);
  assert.equal(vtexRequestedLeaves.length, 36);
  assert.equal(vtexRequestedLeaves[0], 'C:/1/100/');
  assert.equal(vtexStore.checkpoint?.vtex_leaf_strategy_by_network?.mambo, VTEX_DEFAULT_LEAF_STRATEGY);

  // 2) Rede Shopify (stmarche) -> fatia padrão mantém orçamento de 18 páginas
  let shopifyCalls = 0;
  const shopifyFetch: FetchLike = async () => {
    shopifyCalls += 1;
    return createJsonResponse({
      products: Array.from({ length: 250 }, (_, i) => ({
        id: shopifyCalls * 1000 + i,
        title: `Produto StMarche ${shopifyCalls}-${i} 500g`,
        handle: `prod-${shopifyCalls}-${i}`,
        vendor: 'Marca',
        product_type: 'Mercearia',
        variants: [
          {
            id: shopifyCalls * 10000 + i,
            sku: `STM-${shopifyCalls}-${i}`,
            barcode: '',
            price: '19.90',
            available: true,
          },
        ],
      })),
    });
  };

  const shopifyStore = createMemoryCheckpointStore();
  const shopifySkuStore = new InMemoryStoreSkuIndexStore();
  const shopifyResult = await runNightlyCatalogRefreshSlice(
    { network: 'stmarche' },
    {
      store: shopifyStore,
      skuStore: shopifySkuStore,
      fetchFn: shopifyFetch,
      batchMinJitterMs: 0,
      batchMaxJitterMs: 0,
    },
  );

  assert.equal(shopifyResult.network, 'stmarche');
  assert.equal(shopifyResult.pages_scanned, NIGHTLY_SLICE_MAX_PAGES);
  assert.equal(shopifyCalls, 18);
});

test('Frente 3.3: buildEanOracleAsciiQueries gera 2ª query enxuta e Trava (b) aceita fallback measurementUnit+unitMultiplier', () => {
  const targetMeasure = extractOracleNormalizedMeasure(['500g']);
  assert.ok(targetMeasure);

  const queries = buildEanOracleAsciiQueries({
    displayDescription: 'Café Torrado e Moído Tradicional Embalagem Pacote Pilão 500g',
    expandedDescription: 'Café Torrado e Moído Tradicional Embalagem Pacote Pilão 500g',
    brand: 'Pilão',
    measure: targetMeasure,
  });

  assert.equal(queries.length, 2);
  assert.ok(queries[0]!.toLowerCase().includes('cafe torrado'));
  // 2ª query enxuta remove ruído de embalagem (`embalagem`, `pacote`) mantendo marca + 2-3 tokens + medida
  assert.equal(queries[1]!.toLowerCase().includes('embalagem'), false);
  assert.equal(queries[1]!.toLowerCase().includes('pacote'), false);
  assert.ok(queries[1]!.toLowerCase().includes('pilao'));
  assert.ok(queries[1]!.toLowerCase().includes('500g'));

  // Fallback estruturado de medida (measurementUnit + unitMultiplier) quando título VTEX omite a gramatura
  const derived500g = extractMeasureFromVtexCandidateMetadata('g', 500);
  assert.equal(derived500g?.valueBase, 500);
  assert.equal(derived500g?.baseUnit, 'g');
  // Ignora padrão genérico VTEX `un` com multiplicador 1 e `kg` pesável
  assert.equal(extractMeasureFromVtexCandidateMetadata('un', 1), null);
  assert.equal(extractMeasureFromVtexCandidateMetadata('kg', 0.5), null);

  const gateWithStructuredMeasure = evaluateOracleCandidateMasterDataGates({
    targetDisplayDescription: 'Café Torrado e Moído Tradicional Pilão 500g',
    targetExpandedDescription: 'Café Torrado e Moído Tradicional Pilão 500g',
    targetBrand: 'Pilão',
    targetMeasure,
    candidate: {
      provider: 'angeloni',
      ean: '7896089011357',
      productId: '101',
      skuId: '1011',
      productName: 'Café Torrado e Moído Tradicional Pilão', // título omite 500g
      skuName: 'Tradicional',
      brand: 'Pilão',
      categories: ['/Mercearia/Cafés/'],
      measurementUnit: 'g',
      unitMultiplier: 500,
    },
  });
  assert.equal(gateWithStructuredMeasure.accepted, true);
  assert.equal(gateWithStructuredMeasure.rejectionCode, null);
});

test('Frente 3.2 & 3.3: Oráculo registra telemetria por provedor (403/429, timeout, candidatos, rejeições), não mascara falha total como unmatched e usa 2ª query enxuta apenas com 0 candidatos', async () => {
  const store = createMemoryOracleStore([
    {
      id: 'sku_fallback_lean',
      clean_display_name: 'Café Torrado e Moído Tradicional Embalagem Pacote Pilão 500g',
      brand: 'Pilão',
      price_basis: 'PER_PACK',
      unidade_efetiva: 'UN',
      categoria_macro: 'Mercearia',
    },
    {
      id: 'sku_all_providers_fail',
      clean_display_name: 'Leite Condensado Moça Integral Lata Nestlé 395g',
      brand: 'Nestlé',
      price_basis: 'PER_PACK',
      unidade_efetiva: 'UN',
      categoria_macro: 'Mercearia',
    },
  ]);

  const seenQueriesForPilao: string[] = [];
  const mockFetch: FetchLike = async (rawUrl) => {
    const url = new URL(String(rawUrl));
    const ft = (url.searchParams.get('ft') ?? '').toLowerCase();

    if (ft.includes('pilao')) {
      seenQueriesForPilao.push(`${url.hostname}:${ft}`);
      if (url.hostname === 'www.angeloni.com.br') {
        // Query completa (com "embalagem") retorna 0 candidatos -> dispara 2ª query enxuta
        if (ft.includes('embalagem')) {
          return createJsonResponse([], 200);
        }
        // 2ª query enxuta retorna 1 candidato rejeitado por marca divergente + 1 candidato válido usando fallback measurementUnit=g, unitMultiplier=500
        return createJsonResponse(
          [
            {
              productId: '200',
              productName: 'Café Torrado e Moído Tradicional Melitta 500g',
              brand: 'Melitta',
              categories: ['/Mercearia/Cafés/'],
              items: [{ itemId: '2001', ean: '7891021001946', measurementUnit: 'un', unitMultiplier: 1 }],
            },
            {
              productId: '201',
              productName: 'Café Torrado e Moído Tradicional Pilão',
              brand: 'Pilão',
              categories: ['/Mercearia/Cafés/'],
              items: [{ itemId: '2011', ean: '7896089011357', measurementUnit: 'g', unitMultiplier: 500 }],
            },
          ],
          206,
        );
      }
      return createJsonResponse([], 200);
    }

    // Para sku_all_providers_fail: Angeloni 403, Muffato timeout (AbortError), Giga 500
    if (url.hostname === 'www.angeloni.com.br') {
      return createJsonResponse({ error: 'forbidden' }, 403);
    }
    if (url.hostname === 'www.supermuffato.com.br') {
      const abortErr = new Error('The operation was aborted due to timeout');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    return createJsonResponse({ error: 'server error' }, 500);
  };

  const summary = await runEanOracleCascadeBatch(
    { limit: 10, concurrency: 1 },
    { store, fetchFn: mockFetch, jitterMs: 0 },
  );

  // sku_fallback_lean enriquecido via 2ª query enxuta + fallback estruturado de medida
  assert.equal(summary.enriched_count, 1);
  assert.equal(summary.enriched_by_provider.angeloni, 1);
  assert.equal(seenQueriesForPilao.length, 2);

  // sku_all_providers_fail contabilizado em error_count (NÃO mascarado como unmatched)
  assert.equal(summary.unmatched_count, 0);
  assert.equal(summary.error_count, 1);

  // Telemetria por provedor e contagem de rejeições populadas e persistidas em config/ean_oracle_cascade_status
  assert.equal(summary.provider_telemetry.angeloni.http_403_429, 1);
  assert.equal(summary.provider_telemetry.angeloni.candidates_returned, 2);
  assert.equal(summary.provider_telemetry.supermuffato.timeouts, 1);
  assert.ok(summary.provider_telemetry.gigaatacado.http_other_errors >= 1);
  assert.equal(summary.rejection_counts.brand_mismatch, 1);

  assert.ok(store.savedBatchStatus);
  assert.ok(typeof store.savedBatchStatus.last_run_started_at === 'string');
  assert.ok(typeof store.savedBatchStatus.last_run_finished_at === 'string');
  assert.deepEqual(store.savedBatchStatus.provider_telemetry, summary.provider_telemetry);
  assert.deepEqual(store.savedBatchStatus.rejection_counts, summary.rejection_counts);
});
