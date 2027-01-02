import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  extractVtexSubcategoryLeaves,
  InMemoryStoreSkuIndexStore,
  normalizeStoreSkuIndexRecord,
  OBA_VTEX_LEAF_OPTIONS,
  OBA_VTEX_LEAF_STRATEGY,
  parseStoreSkuIndexDoc,
  parseVtexProductsPageForIndex,
  syncSpStoreEanIndexAndBatchPrices,
  type StoreEanIndexCheckpointDoc,
  type StoreEanIndexRecord,
  type StoreEanIndexStore,
} from './storeEanIndexService.ts';
import {
  buildParetoSliceRequests,
  InMemoryParetoCatalogRepository,
  InMemoryParetoWarmupStatusStore,
  PARETO_DEPARTMENTS,
  runParetoWarmupBatch,
  type ParetoWarmupStatusDoc,
} from './paretoCatalogWarmupService.ts';
import {
  formatAdminDiagnosticFilename,
  renderAdminDiagnosticMarkdown,
  scrubDiagnosticText,
  type AdminDiagnosticsDataSource,
  type AdminDiagnosticsSnapshotData,
} from './adminDiagnosticsExportService.ts';
import { createAdminDiagnosticsRouter } from '../functions/adminDiagnosticsRoutes.ts';
import type { FetchLike } from './storeCategoryTreeService.ts';
import type { ResilientFetchLike } from './retailHttpClient.ts';

function createMockFetchResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'ERROR',
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null,
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => body,
  };
}

function createFakeStoreEanIndexStore(
  initialCheckpoint: StoreEanIndexCheckpointDoc | null = null,
): StoreEanIndexStore & { checkpoint: StoreEanIndexCheckpointDoc | null } {
  let checkpoint = initialCheckpoint;
  const eanRecords: StoreEanIndexRecord[] = [];
  return {
    get checkpoint() {
      return checkpoint;
    },
    set checkpoint(val: StoreEanIndexCheckpointDoc | null) {
      checkpoint = val;
    },
    async upsertIndexRecordsBatch(records) {
      eanRecords.push(...records);
      return records.length;
    },
    async upsertMarketOffersBatch(offers) {
      return offers.length;
    },
    async lookupByEan() {
      return {};
    },
    async lookupBatchByEans() {
      return new Map();
    },
    async listAllEntries() {
      return eanRecords;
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

test('Ajuste 1: extractVtexSubcategoryLeaves usa maxDepth=2 padrão (evitando L1 gigante e L3 minúscula) e aceita maxDepth=3 explícito', () => {
  const sampleTree = [
    {
      id: 2,
      name: 'Hortifruti',
      children: [
        {
          id: 20,
          name: 'Frutas',
          children: [
            { id: 201, name: 'Banana', children: [] },
            { id: 202, name: 'Maçã', children: [] },
          ],
        },
        { id: 21, name: 'Legumes', children: [] },
      ],
    },
    {
      id: 11,
      name: 'Mercearia',
      children: [
        {
          id: 110,
          name: 'Arroz e Grãos',
          children: [
            { id: 1101, name: 'Arroz Branco', children: [] },
            { id: 1102, name: 'Arroz Integral', children: [] },
          ],
        },
        { id: 111, name: 'Massas', children: [] },
      ],
    },
    {
      id: 7,
      name: 'Bebidas',
      children: [{ id: 70, name: 'Águas', children: [] }],
    },
  ];

  // Padrão geral VTEX (Oba, Mambo, Natural da Terra): maxDepth=2
  const defaultLeaves = extractVtexSubcategoryLeaves(sampleTree);
  assert.deepEqual(
    defaultLeaves.map((l) => l.idPath),
    ['2/20', '2/21', '11/110', '11/111', '7/70'],
  );
  assert.equal(defaultLeaves[0]?.labelPath, 'Hortifruti > Frutas');
  assert.equal(defaultLeaves[2]?.labelPath, 'Mercearia > Arroz e Grãos');

  // Estratégia Oba alinhada em maxDepth=2 (expande departamentos L1 volumosos sem descer para L3)
  const obaLeaves = extractVtexSubcategoryLeaves(sampleTree, OBA_VTEX_LEAF_OPTIONS);
  assert.deepEqual(
    obaLeaves.map((l) => l.idPath),
    ['2/20', '2/21', '11/110', '11/111', '7/70'],
  );

  // Override explícito maxDepth=3 continua funcional quando solicitado
  const deepLeaves = extractVtexSubcategoryLeaves(sampleTree, { maxDepth: 3 });
  assert.deepEqual(
    deepLeaves.map((l) => l.idPath),
    ['2/20/201', '2/20/202', '2/21', '11/110/1101', '11/110/1102', '11/111', '7/70'],
  );
});

test('Ajuste 1 + 3: syncSpStoreEanIndexAndBatchPrices no Oba reseta cursor obsoleto, pagina em L1/L2 e persiste is_internal_weighable_ean e raw_ean', async () => {
  const sampleTree = [
    {
      id: 2,
      name: 'Hortifruti',
      children: [{ id: 20, name: 'Frutas', children: [{ id: 201, name: 'Banana', children: [] }] }],
    },
    {
      id: 11,
      name: 'Mercearia',
      children: [{ id: 110, name: 'Azeites', children: [{ id: 1101, name: 'Azeite Extra Virgem', children: [] }] }],
    },
  ];

  const requestedUrls: string[] = [];
  const mockFetch: FetchLike = async (rawUrl) => {
    const url = String(rawUrl);
    requestedUrls.push(url);
    if (url.includes('/category/tree/')) {
      return createMockFetchResponse(sampleTree);
    }
    if (url.includes('fq=C:/2/')) {
      return createMockFetchResponse([
        {
          productId: '5597',
          productName: 'Banana Prata Kg',
          brand: 'Oba',
          link: 'https://www.obahortifruti.com.br/banana-prata-kg/p',
          categories: ['/Hortifruti/Frutas/'],
          items: [
            {
              itemId: '5597',
              name: 'Banana Prata 100g',
              ean: '2005597',
              measurementUnit: 'kg',
              unitMultiplier: 0.1,
              images: [{ imageUrl: 'https://obahortifruti.vtexassets.com/banana.jpg' }],
              sellers: [
                {
                  sellerId: '1',
                  commertialOffer: {
                    Price: 1.29,
                    ListPrice: 1.29,
                    AvailableQuantity: 40,
                    IsAvailable: true,
                  },
                },
              ],
            },
          ],
        },
      ]);
    }
    if (url.includes('fq=C:/11/110/')) {
      return createMockFetchResponse([
        {
          productId: '8801',
          productName: 'Azeite Extra Virgem Gallo 500ml',
          brand: 'Gallo',
          link: 'https://www.obahortifruti.com.br/azeite-gallo-500ml/p',
          categories: ['/Mercearia/Azeites/'],
          items: [
            {
              itemId: '8801',
              name: 'Azeite Gallo 500ml',
              ean: '5601216120152',
              measurementUnit: 'un',
              unitMultiplier: 1,
              images: [{ imageUrl: 'https://obahortifruti.vtexassets.com/azeite.jpg' }],
              sellers: [
                {
                  sellerId: '1',
                  commertialOffer: {
                    Price: 44.9,
                    ListPrice: 49.9,
                    AvailableQuantity: 12,
                    IsAvailable: true,
                  },
                },
              ],
            },
          ],
        },
      ]);
    }
    return createMockFetchResponse([]);
  };

  // Cursor legado (134 da árvore antiga de 361 folhas, sem estratégia nova)
  const store = createFakeStoreEanIndexStore({
    updated_at: '2026-12-28T00:00:00.000Z',
    cursors_by_network: { oba: 134, mambo: 42 },
  });
  const skuStore = new InMemoryStoreSkuIndexStore();

  const summary = await syncSpStoreEanIndexAndBatchPrices(
    {
      networks: ['oba'],
      maxSubcategoriesPerNetwork: 10,
      maxPagesPerSubcategory: 2,
      vtexPageSize: 50,
    },
    {
      store,
      skuStore,
      fetchFn: mockFetch,
      batchMinJitterMs: 0,
      batchMaxJitterMs: 0,
    },
  );

  const obaMetrics = summary.results_by_network.oba;
  assert.ok(obaMetrics, 'deve retornar métricas do Oba');
  assert.equal(obaMetrics.total_leaves, 2);
  assert.ok(obaMetrics.cursor_reset_reason?.includes(OBA_VTEX_LEAF_STRATEGY));
  assert.ok(requestedUrls.some((u) => u.includes('fq=C:/2/20/')), 'deve consultar Hortifruti nível 2');
  assert.ok(requestedUrls.some((u) => u.includes('fq=C:/11/110/')), 'deve consultar Mercearia nível 2');
  assert.equal(
    requestedUrls.some((u) => u.includes('fq=C:/2/20/201/')),
    false,
    'não deve descer para folha nível 3 no Oba',
  );

  // Checkpoint preserva cursor do Mambo intacto e salva estratégia do Oba
  assert.equal(store.checkpoint?.cursors_by_network.mambo, 42);
  assert.equal(store.checkpoint?.vtex_leaf_strategy_by_network?.oba, OBA_VTEX_LEAF_STRATEGY);
  assert.equal(store.checkpoint?.total_leaves_by_network?.oba, 2);

  // Pesável com EAN interno: gtin=null, is_internal_weighable_ean=true, raw_ean='2005597'
  const banana = await skuStore.getByNetworkAndSku('oba', '5597');
  assert.ok(banana, 'banana pesável deve ser persistida em store_sku_index');
  assert.equal(banana.gtin, null);
  assert.equal(banana.is_internal_weighable_ean, true);
  assert.equal(banana.raw_ean, '2005597');

  // Produto comercial com GTIN válido: gtin preenchido, is_internal_weighable_ean=false
  const azeite = await skuStore.getByNetworkAndSku('oba', '8801');
  assert.ok(azeite, 'azeite comercial deve ser persistido em store_sku_index');
  assert.equal(azeite.gtin, '5601216120152');
  assert.equal(azeite.is_internal_weighable_ean, false);
  assert.equal(azeite.raw_ean, '5601216120152');
});

test('Ajuste 3: normalizeStoreSkuIndexRecord e parseStoreSkuIndexDoc preservam is_internal_weighable_ean e raw_ean sem afetar outras redes', () => {
  const obaWeighable = normalizeStoreSkuIndexRecord({
    network: 'oba',
    store_sku_id: '5597',
    gtin: '7891234567895', // mesmo se viesse preenchido, flag interna força gtin: null
    raw_ean: '2005597',
    is_internal_weighable_ean: true,
    store_product_name: 'Banana Prata Kg',
    price: 12.9,
    in_stock: true,
    image_url: null,
    product_url: null,
    mapped_product_type_key: 'hortifruti__banana',
    updated_at: '2026-12-29T10:00:00.000Z',
  });
  assert.ok(obaWeighable, 'obaWeighable deve ser normalizado com sucesso');
  assert.equal(obaWeighable.gtin, null);
  assert.equal(obaWeighable.is_internal_weighable_ean, true);
  assert.equal(obaWeighable.raw_ean, '2005597');

  const reparsed = parseStoreSkuIndexDoc(obaWeighable as unknown as Record<string, unknown>);
  assert.ok(reparsed);
  assert.equal(reparsed.gtin, null);
  assert.equal(reparsed.is_internal_weighable_ean, true);
  assert.equal(reparsed.raw_ean, '2005597');

  // Outras redes continuam sem campos extras quando não fornecidos
  const mamboParsed = parseVtexProductsPageForIndex({
    network: 'mambo',
    payload: [
      {
        productId: '99',
        productName: 'Arroz Tio João 5kg',
        brand: 'Tio João',
        items: [
          {
            itemId: '99',
            name: 'Arroz 5kg',
            ean: '7893500024996',
            sellers: [
              { sellerId: '1', commertialOffer: { Price: 32.5, ListPrice: 32.5, AvailableQuantity: 10, IsAvailable: true } },
            ],
          },
        ],
      },
    ],
    nowIso: '2026-12-29T10:00:00.000Z',
  });
  assert.equal(mamboParsed.skuRecords.length, 1);
  assert.equal(mamboParsed.skuRecords[0]?.is_internal_weighable_ean, undefined);
  assert.equal(mamboParsed.skuRecords[0]?.raw_ean, undefined);
});

test('Ajuste 2: buildParetoSliceRequests do Oba usa fq=C:/<deptId>/ com sc=1, vtex_segment e OrderByTopSaleDESC', () => {
  const bySlug = new Map(PARETO_DEPARTMENTS.map((d) => [d.slug, d]));
  const expectedMap: Record<string, string[]> = {
    mercearia: ['fq=C:/11/'],
    laticinios_frios: ['fq=C:/4/', 'fq=C:/13/'],
    bebidas: ['fq=C:/7/'],
    hortifruti: ['fq=C:/2/'],
    acougue_aves: ['fq=C:/10/'],
    padaria: ['fq=C:/5/'],
    limpeza: ['fq=C:/685/'],
    higiene: ['fq=C:/685/'],
  };

  for (const [slug, expectedFqs] of Object.entries(expectedMap)) {
    const dept = bySlug.get(slug);
    assert.ok(dept, `departamento ${slug} deve existir`);
    const reqs = buildParetoSliceRequests({
      redeSlug: 'oba',
      department: dept,
      page: 1,
      pageSize: 50,
    });
    assert.equal(reqs.length, expectedFqs.length, `quantidade de requests para ${slug}`);
    for (let i = 0; i < expectedFqs.length; i += 1) {
      const req = reqs[i]!;
      assert.ok(req.url.includes(expectedFqs[i]!), `${slug} deve incluir ${expectedFqs[i]}`);
      assert.equal(req.url.includes('ft='), false, `${slug} não deve usar ft= no Oba`);
      assert.ok(req.url.includes('sc=1'), `${slug} deve incluir sc=1`);
      assert.ok(req.url.includes('O=OrderByTopSaleDESC'), `${slug} deve ordenar por TopSaleDESC`);
      assert.ok(
        req.extraHeaders?.Cookie?.includes('vtex_segment='),
        `${slug} deve enviar Cookie vtex_segment`,
      );
    }
    if (slug === 'laticinios_frios') {
      assert.equal(reqs[0]?.mergeIntoSlice, true);
      assert.equal(reqs[1]?.mergeIntoSlice, true);
    }
  }

  // Confirma que Mambo segue inalterado
  const mamboReqs = buildParetoSliceRequests({
    redeSlug: 'mambo',
    department: bySlug.get('mercearia')!,
    page: 1,
    pageSize: 50,
  });
  assert.ok(mamboReqs[0]?.url.includes('www.mambo.com.br'));
  assert.ok(mamboReqs[0]?.url.includes('ft=mercearia'));
});

test('Ajuste 2: runParetoWarmupBatch reexecuta checkpoint zerado do Oba e agrega Laticínios (C:/4/ + C:/13/)', async () => {
  const staleZeroStatus: ParetoWarmupStatusDoc = {
    id: 'pareto_warmup_status',
    status: 'idle',
    target_per_network: 350,
    cursor: { network_index: 0, department_index: 0, page: 1 },
    round_robin_index: 0,
    network_cursors: {
      oba: { department_index: 8, page: 1 },
    },
    networks: {
      oba: {
        rede_slug: 'oba',
        rede_nome: 'Oba Hortifruti',
        skus_collected: 0,
        target: 350,
        new_eans_added: 0,
        store_sku_indexed: 0,
        offers_cached: 0,
        classified_by_ai: 0,
        departments_completed: ['mercearia', 'laticinios_frios', 'bebidas'],
        last_department_slug: 'bebidas',
        last_error: 'HTTP 200 vazio via ft=',
        last_run_at: '2026-12-28T10:00:00.000Z',
      },
    },
    seen_sku_keys_by_network: {},
    proxy_calls_today: 0,
    proxy_daily_cap: 50,
    proxy_calls_date: '2026-12-29',
    proxy_mode: 'off',
    proxy_configured: false,
    total_skus_collected: 0,
    total_target: 350,
    total_new_eans_added: 0,
    total_store_sku_indexed: 0,
    total_offers_cached: 0,
    total_classified_by_ai: 0,
    last_job_id: null,
    last_run_at: null,
    last_paused_reason: null,
    cycle_started_at: null,
    cycle_completed_at: null,
    updated_at: '2026-12-28T10:00:00.000Z',
  };

  const statusStore = new InMemoryParetoWarmupStatusStore(staleZeroStatus);
  const catalogRepo = new InMemoryParetoCatalogRepository();
  const skuStore = new InMemoryStoreSkuIndexStore();

  const calledUrls: string[] = [];
  const mockFetch: ResilientFetchLike = async (rawUrl) => {
    const url = typeof rawUrl === 'string' ? rawUrl : rawUrl instanceof URL ? rawUrl.toString() : rawUrl.url;
    calledUrls.push(url);
    if (url.includes('fq=C:/11/')) {
      return createMockFetchResponse([
        {
          productId: '1001',
          productName: 'Azeite Gallo 500ml',
          brand: 'Gallo',
          link: 'https://www.obahortifruti.com.br/azeite-gallo/p',
          categories: ['/Mercearia/Azeites/'],
          items: [
            {
              itemId: '1001',
              name: 'Azeite Gallo 500ml',
              ean: '5601012011505',
              sellers: [
                { sellerId: '1', commertialOffer: { Price: 45.9, ListPrice: 49.9, AvailableQuantity: 5, IsAvailable: true } },
              ],
            },
          ],
        },
      ]);
    }
    if (url.includes('fq=C:/4/')) {
      return createMockFetchResponse([
        {
          productId: '4001',
          productName: 'Queijo Minas Frescal 300g',
          brand: 'Oba',
          link: 'https://www.obahortifruti.com.br/queijo-minas/p',
          categories: ['/Frios e Laticinios/Queijos/'],
          items: [
            {
              itemId: '4001',
              name: 'Queijo Minas 300g',
              ean: '2004001',
              measurementUnit: 'kg',
              unitMultiplier: 0.3,
              sellers: [
                { sellerId: '1', commertialOffer: { Price: 16.9, ListPrice: 16.9, AvailableQuantity: 8, IsAvailable: true } },
              ],
            },
          ],
        },
      ]);
    }
    if (url.includes('fq=C:/13/')) {
      return createMockFetchResponse([
        {
          productId: '13001',
          productName: 'Leite Integral Paulista 1L',
          brand: 'Paulista',
          link: 'https://www.obahortifruti.com.br/leite-paulista/p',
          categories: ['/Laticinios/Leites/'],
          items: [
            {
              itemId: '13001',
              name: 'Leite Integral 1L',
              ean: '7891025101505',
              sellers: [
                { sellerId: '1', commertialOffer: { Price: 6.49, ListPrice: 6.99, AvailableQuantity: 25, IsAvailable: true } },
              ],
            },
          ],
        },
      ]);
    }
    return createMockFetchResponse([]);
  };

  const result = await runParetoWarmupBatch(
    {
      maxSlices: 2,
      networks: ['oba'],
      pageSize: 50,
    },
    {
      statusStore,
      catalogRepo,
      skuIndexStore: skuStore,
      fetchFn: mockFetch,
      envSource: { ENABLE_OBA_HORTIFRUTI: 'true' },
    },
  );

  assert.equal(result.ok, true);
  assert.ok(calledUrls.some((u) => u.includes('fq=C:/11/')), 'slice 1 deve recomeçar em Mercearia (C:/11/)');
  assert.ok(calledUrls.some((u) => u.includes('fq=C:/4/')), 'slice 2 deve consultar C:/4/');
  assert.ok(calledUrls.some((u) => u.includes('fq=C:/13/')), 'slice 2 deve consultar também C:/13/ e mesclar');
  assert.equal(result.checkpoint.networks.oba?.skus_collected, 3);
  const queijo = await skuStore.getByNetworkAndSku('oba', '4001');
  assert.equal(queijo?.is_internal_weighable_ean, true);
  assert.equal(queijo?.gtin, null);
  assert.equal(queijo?.raw_ean, '2004001');
});

test('Ajuste 4: renderAdminDiagnosticMarkdown, scrubDiagnosticText e rota HTTP autenticada GET /api/admin/diagnostics/export-md', async () => {
  const scrubbed = scrubDiagnosticText(
    'Falha auth Authorization: Bearer super-secret-token-12345 cookie=abc12345 ?api_key=xyz987\nlinha2 | pipe',
  );
  assert.equal(scrubbed.includes('super-secret-token-12345'), false);
  assert.equal(scrubbed.includes('abc12345'), false);
  assert.equal(scrubbed.includes('xyz987'), false);
  assert.equal(scrubbed.includes('|'), false);
  assert.ok(scrubbed.includes('[REDACTED]'));

  const fixedNow = new Date('2026-12-29T13:45:00.000Z'); // 10:45 BRT
  assert.equal(
    formatAdminDiagnosticFilename(fixedNow),
    'recompra-core-diagnostico-2026-12-29-1045.md',
  );

  const sampleSnapshot: AdminDiagnosticsSnapshotData = {
    paretoStatus: {
      status: 'running',
      target_per_network: 350,
      total_skus_collected: 980,
      total_target: 1750,
      total_new_eans_added: 210,
      total_store_sku_indexed: 950,
      total_offers_cached: 910,
      proxy_calls_today: 4,
      proxy_daily_cap: 50,
      last_run_at: '2026-12-29T10:30:00.000Z',
      network_cursors: { oba: { department_index: 2, page: 1 } },
      networks: {
        oba: {
          skus_collected: 120,
          target: 350,
          new_eans_added: 30,
          store_sku_indexed: 120,
          offers_cached: 100,
          departments_completed: ['mercearia', 'laticinios_frios'],
          last_run_at: '2026-12-29T10:30:00.000Z',
          last_error: null,
        },
      },
    },
    eanOracleStatus: {
      started_at: '2026-12-29T07:00:00.000Z',
      finished_at: '2026-12-29T07:02:15.000Z',
      scanned_catalog_docs: 420,
      missing_ean_candidates: 85,
      eligible_missing_ean: 40,
      processed_in_batch: 40,
      enriched_count: 19,
      remaining_missing_ean: 21,
      skipped_ineligible: 45,
      skipped_breakdown: {
        skipped_per_weight: 12,
        skipped_hortifruti: 18,
        skipped_no_measure: 7,
        skipped_no_brand: 5,
        skipped_out_of_scope: 3,
      },
      enriched_by_provider: {
        angeloni: 10,
        supermuffato: 6,
        gigaatacado: 3,
      },
      collisions_flagged_to_curation: 2,
      unmatched_count: 19,
      error_count: 0,
    },
    storeEanIndexStatus: {
      updated_at: '2026-12-29T10:38:00.000Z',
      cursors_by_network: { oba: 7, mambo: 120 },
      total_leaves_by_network: { oba: 43, mambo: 410 },
      vtex_leaf_strategy_by_network: { oba: OBA_VTEX_LEAF_STRATEGY },
      last_run_by_network: {
        oba: {
          attempted_at: '2026-12-29T10:37:00.000Z',
          finished_at: '2026-12-29T10:37:42.200Z',
          duration_ms: 42200,
          status: 'OK',
          cause_code: null,
          http_status: 200,
          skus_created: 150,
          skus_updated: 450,
          pages_scanned: 18,
          warnings_count: 1,
          summary_message: 'Coleta L1/L2 concluída com Bearer secret-leak-check',
        },
      },
      last_summary: {
        results_by_network: {
          oba: {
            products_scanned: 600,
            warnings: ['Aviso teste token=leaked_value'],
            errors: [],
          },
        },
      },
    },
    pipelineAutomationStatus: {
      daily_auto_enabled: true,
      daily_run_hour_brt: 4,
      last_daily_run_date: '2026-12-29',
      last_daily_run_at: '2026-12-29T07:05:00.000Z',
      last_full_run_at: '2026-12-29T07:10:00.000Z',
      last_nfe_realtime_at: '2026-12-29T09:15:00.000Z',
    },
    amazonRecomendaStatus: {
      schema_version: '1.0',
      source: 'recompra_recomenda_py',
      associate_tag: 'recompra-20',
      cep_referencia: '04538-133',
      generated_at: '2026-12-29T08:00:00.000Z',
      synced_at: '2026-12-29T08:05:00.000Z',
      categories_count: 14,
      options_count: 42,
      active_options_count: 38,
    },
    networkSkuCounters: [
      {
        slug: 'mambo',
        name: 'Mambo',
        platform: 'vtex',
        enabled: true,
        feature_flag_env: null,
        total_skus: 8200,
        skus_with_ean: 7900,
        mapped_taxonomy_skus: 6400,
        in_stock_skus: 7100,
        weighable_internal_ean_skus: 0,
        fresh_skus: 8000,
        expired_skus: 200,
        last_updated_at: '2026-12-29T09:00:00.000Z',
      },
      {
        slug: 'oba',
        name: 'Oba Hortifruti',
        platform: 'vtex',
        enabled: true,
        feature_flag_env: 'ENABLE_OBA_HORTIFRUTI',
        total_skus: 1450,
        skus_with_ean: 780,
        mapped_taxonomy_skus: 990,
        in_stock_skus: 1020,
        weighable_internal_ean_skus: 165,
        fresh_skus: 1450,
        expired_skus: 0,
        last_updated_at: '2026-12-29T10:37:42.200Z',
      },
    ],
    categoryTrees: {
      mambo: {
        slug: 'mambo',
        status: 'ok',
        total_paths: 410,
        total_departments: 18,
        updated_at: '2026-12-29T07:01:00.000Z',
        error_message: null,
      },
      oba: {
        slug: 'oba',
        status: 'ok',
        total_paths: 361,
        total_departments: 16,
        updated_at: '2026-12-29T07:01:30.000Z',
        error_message: null,
      },
    },
    collectionReadWarnings: [],
  };

  const md = renderAdminDiagnosticMarkdown(sampleSnapshot, fixedNow);
  assert.ok(md.includes('## 1. Pré-Aquecimento Pareto'));
  assert.ok(md.includes('## 2. Oráculo de EAN'));
  assert.ok(md.includes('Angeloni = 10'));
  assert.ok(md.includes('Super Muffato = 6'));
  assert.ok(md.includes('Giga Atacado = 3'));
  assert.ok(md.includes('Colisões → Curadoria:** 2'));
  assert.ok(md.includes('## 3. Índice `store_sku_index`'));
  assert.ok(md.includes(`7/43 (\`${OBA_VTEX_LEAF_STRATEGY}\`)`));
  assert.ok(md.includes('165'));
  assert.ok(md.includes('## 4. Últimas Coletas, Mecânicas Diárias e Erros Recentes'));
  assert.ok(md.includes('## 5. Recompra Recomenda — Amazon Brasil'));
  assert.ok(md.includes('38 opções ativas'));
  assert.equal(md.includes('secret-leak-check'), false);
  assert.equal(md.includes('leaked_value'), false);

  // Teste HTTP real da rota autenticada
  const fakeDataSource: AdminDiagnosticsDataSource = {
    loadSnapshot: async () => sampleSnapshot,
  };
  const app = express();
  app.use(
    '/api/admin',
    createAdminDiagnosticsRouter({
      apiToken: 'test-admin-secret-999',
      dataSource: fakeDataSource,
      nowFn: () => fixedNow,
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // Sem token -> 401
    const unauthRes = await fetch(`${baseUrl}/api/admin/diagnostics/export-md`);
    assert.equal(unauthRes.status, 401);

    // Token errado -> 401
    const wrongRes = await fetch(`${baseUrl}/api/admin/diagnostics/export-md`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongRes.status, 401);

    // Token válido -> 200 text/markdown com Content-Disposition correto
    const okRes = await fetch(`${baseUrl}/api/admin/diagnostics/export-md`, {
      headers: { Authorization: 'Bearer test-admin-secret-999' },
    });
    assert.equal(okRes.status, 200);
    assert.ok(okRes.headers.get('content-type')?.includes('text/markdown'));
    assert.equal(
      okRes.headers.get('content-disposition'),
      'attachment; filename="recompra-core-diagnostico-2026-12-29-1045.md"',
    );
    const body = await okRes.text();
    assert.ok(body.includes('# Diagnóstico Operacional — Recompra Core'));
    assert.equal(body.includes('test-admin-secret-999'), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Frente 3.1: renderAdminDiagnosticMarkdown lê last_run_started_at/last_run_finished_at e exibe telemetria por provedor e rejeições do Oráculo de EAN', () => {
  const fixedNow = new Date('2027-01-02T14:37:00.000Z');
  const snapshot: AdminDiagnosticsSnapshotData = {
    paretoStatus: null,
    eanOracleStatus: {
      last_run_started_at: '2027-01-02T10:00:00.000Z',
      last_run_finished_at: '2027-01-02T10:03:20.000Z',
      scanned_catalog_docs: 300,
      missing_ean_candidates: 90,
      eligible_missing_ean: 40,
      processed_in_batch: 40,
      enriched_count: 5,
      remaining_missing_ean: 0,
      skipped_ineligible: 50,
      enriched_by_provider: { angeloni: 2, supermuffato: 2, gigaatacado: 1 },
      collisions_flagged_to_curation: 1,
      unmatched_count: 30,
      error_count: 4,
      provider_telemetry: {
        angeloni: { requests: 40, http_403_429: 12, timeouts: 0, http_other_errors: 0, candidates_returned: 18 },
        supermuffato: { requests: 38, http_403_429: 0, timeouts: 3, http_other_errors: 1, candidates_returned: 22 },
        gigaatacado: { requests: 36, http_403_429: 0, timeouts: 0, http_other_errors: 0, candidates_returned: 11 },
      },
      rejection_counts: {
        missing_identifiable_measure: 14,
        brand_mismatch: 9,
      },
    },
    storeEanIndexStatus: null,
    pipelineAutomationStatus: null,
    amazonRecomendaStatus: null,
    networkSkuCounters: [],
    categoryTrees: {},
    collectionReadWarnings: [],
  };

  const md = renderAdminDiagnosticMarkdown(snapshot, fixedNow);
  assert.ok(md.includes('início 02/01/2027 07:00:00 BRT'));
  assert.ok(md.includes('término 02/01/2027 07:03:20 BRT'));
  assert.ok(md.includes('Telemetria por provedor:'));
  assert.ok(md.includes('Angeloni (cand: 18, 403/429: 12, timeout: 0, outros erros: 0)'));
  assert.ok(md.includes('Super Muffato (cand: 22, 403/429: 0, timeout: 3, outros erros: 1)'));
  assert.ok(md.includes('`missing_identifiable_measure`: 14'));
  assert.ok(md.includes('`brand_mismatch`: 9'));
});
