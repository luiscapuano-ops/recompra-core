import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import {
  CURATION_GEMINI_MODEL,
  type CurationAiBatchSuggestFn,
} from '../engines/curationAiSuggester.ts';
import type { MarketPriceCacheStore, PersistedStoreOfferDoc } from './marketPriceCacheService.ts';
import {
  buildDefaultParetoWarmupStatus,
  buildParetoSliceRequests,
  InMemoryParetoCatalogRepository,
  InMemoryParetoWarmupStatusStore,
  PARETO_DEPARTMENTS,
  PARETO_NETWORKS,
  runParetoWarmupBatch,
  type ParetoTaxonomyWhitelistNode,
} from './paretoCatalogWarmupService.ts';
import { InMemoryStoreSkuIndexStore } from './storeEanIndexService.ts';
import {
  drainZeroTouchQueue,
  InMemoryZeroTouchQueueStore,
  PARETO_WARMUP_JOB_ID,
  PARETO_WARMUP_QUEUE_UID,
} from './zeroTouchQueueService.ts';
import { createAdminParetoWarmupRouter } from '../functions/paretoWarmupRoutes.ts';
import type { ResilientFetchLike, RetailerProxyRuntimeSummary } from './retailHttpClient.ts';

class InMemoryMarketPriceCacheStore implements MarketPriceCacheStore {
  readonly offers = new Map<string, PersistedStoreOfferDoc>();

  async getOffer(docId: string): Promise<Record<string, unknown> | null> {
    const doc = this.offers.get(docId);
    return doc ? (structuredClone(doc) as unknown as Record<string, unknown>) : null;
  }

  async listOffers(limit = 500): Promise<Array<Record<string, unknown> & { id: string }>> {
    return Array.from(this.offers.values())
      .slice(0, limit)
      .map((doc) => ({ ...(structuredClone(doc) as unknown as Record<string, unknown>), id: doc.id }));
  }

  async saveOffer(docId: string, doc: PersistedStoreOfferDoc): Promise<void> {
    this.offers.set(docId, structuredClone(doc));
  }
}

function createJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const TEST_TAXONOMY_NODES: ParetoTaxonomyWhitelistNode[] = [
  {
    product_type_key: 'bebidas_proteicas__bebida_proteica',
    categoria_macro: 'Bebidas',
    subcategoria: 'Bebidas Proteicas',
    produto_generico: 'Bebida Proteica',
    product_type_label: 'Bebida Proteica',
    onde_guardamos_efetivo: 'Geladeira',
    active: true,
    mapped_store_categories: {
      mambo: ['Bebidas > Funcionais'],
      paodeacucar: ['Bebidas > Proteicos'],
    },
  },
  {
    product_type_key: 'bebidas_prontas__isotonico',
    categoria_macro: 'Bebidas',
    subcategoria: 'Bebidas Prontas',
    produto_generico: 'Isotônico',
    product_type_label: 'Isotônico',
    onde_guardamos_efetivo: 'Geladeira',
    active: true,
  },
  {
    product_type_key: 'graos_e_cereais__arroz',
    categoria_macro: 'Mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Arroz',
    product_type_label: 'Arroz',
    onde_guardamos_efetivo: 'Despensa',
    active: true,
    mapped_store_categories: {
      mambo: ['Mercearia > Outros', 'Mercearia'],
      stmarche: ['Mercearia'],
    },
  },
  {
    product_type_key: 'laticinios__leite_integral',
    categoria_macro: 'Laticínios e Frios',
    subcategoria: 'Laticínios',
    produto_generico: 'Leite Integral',
    product_type_label: 'Leite Integral',
    onde_guardamos_efetivo: 'Geladeira',
    active: true,
  },
  {
    product_type_key: 'frutas__abacate',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Abacate',
    product_type_label: 'Abacate',
    onde_guardamos_efetivo: 'Fruteira',
    active: true,
    mapped_store_categories: {
      mambo: ['Hortifruti'],
      stmarche: ['Hortifruti'],
    },
  },
];

// EAN-13 sintéticos com dígito verificador GS1 válido (sem nomes/marcas hardcoded)
const VALID_EAN_A = '7890000000017';
const VALID_EAN_B = '7890000000024';
const VALID_EAN_C = '7890000000031';

test('Pareto Warmup: trava rígida RETAILER_PROXY_DAILY_MAX_CALLS pausa sem ultrapassar cota e preserva checkpoint', async () => {
  const statusStore = new InMemoryParetoWarmupStatusStore();
  const catalogRepo = new InMemoryParetoCatalogRepository({
    taxonomyNodes: TEST_TAXONOMY_NODES,
  });
  const marketCacheStore = new InMemoryMarketPriceCacheStore();

  let httpCalls = 0;
  const fetchFn: ResilientFetchLike = async () => {
    httpCalls += 1;
    return createJsonResponse([]);
  };

  const proxyConfigAtCap: RetailerProxyRuntimeSummary = {
    configured: true,
    mode: 'fallback_only',
    daily_cap: 5,
    daily_calls_today: 5,
    daily_date: '2026-12-14',
    host_label: 'proxy.example.net',
  };

  const res = await runParetoWarmupBatch(
    {
      targetPerNetwork: 100,
      maxSlices: 4,
    },
    {
      statusStore,
      catalogRepo,
      marketCacheStore,
      fetchFn,
      getProxyRuntimeConfig: () => proxyConfigAtCap,
      nowFn: () => new Date('2026-12-14T15:00:00.000Z'),
    },
  );

  assert.equal(res.status, 'paused_quota');
  assert.equal(res.stopped_reason, 'proxy_daily_cap_reached');
  assert.equal(res.has_more, true);
  assert.equal(res.slices_executed, 0);
  assert.equal(httpCalls, 0, 'Não deve fazer nenhuma chamada externa quando a cota diária do proxy já foi atingida');
  assert.equal(res.proxy_calls_today, 5);
  assert.equal(res.proxy_daily_cap, 5);

  const persisted = await statusStore.getStatus();
  assert.ok(persisted);
  assert.equal(persisted.status, 'paused_quota');
  assert.deepEqual(persisted.cursor, { network_index: 0, department_index: 0, page: 1 });
  assert.match(persisted.last_paused_reason ?? '', /RETAILER_PROXY_DAILY_MAX_CALLS/);
});

test('Pareto Warmup Fase 2: alimenta store_sku_index sem alterar global_products_catalog (manual_override e gpc intactos) e sem chamar Gemini', async () => {
  const statusStore = new InMemoryParetoWarmupStatusStore();
  const catalogRepo = new InMemoryParetoCatalogRepository({
    initialDocs: {
      [VALID_EAN_A]: {
        id: VALID_EAN_A,
        gtin: VALID_EAN_A,
        ean: VALID_EAN_A,
        descricao: 'Item Curado Manualmente',
        categoria_macro: 'Mercearia',
        subcategoria: 'Grãos e Cereais',
        produto_generico: 'Arroz',
        product_type_key: 'graos_e_cereais__arroz',
        product_type_label: 'Arroz',
        onde_guardamos_efetivo: 'Despensa',
        gpc: 'GPC_OFICIAL_ISOLADO_100001',
        manual_override: true,
        needs_review: false,
      },
    },
    taxonomyNodes: TEST_TAXONOMY_NODES,
  });
  const skuIndexStore = new InMemoryStoreSkuIndexStore();
  const marketCacheStore = new InMemoryMarketPriceCacheStore();

  let aiBatchCalledForIds: string[] = [];
  const aiBatchClassifier: CurationAiBatchSuggestFn = async (inputs) => {
    aiBatchCalledForIds = inputs.map((i) => i.id);
    return {
      resultsById: new Map(),
      model: CURATION_GEMINI_MODEL,
    };
  };

  const fetchFn: ResilientFetchLike = async () =>
    createJsonResponse([
      {
        productId: 'PROD-101',
        productName: 'Produto Comercial Conflitante 1kg',
        brand: 'FABRICANTE EXEMPLO',
        link: 'https://www.mambo.com.br/produto-teste/p',
        categories: ['/Mercearia/Outros/'],
        items: [
          {
            itemId: 'SKU-101',
            ean: VALID_EAN_A,
            measurementUnit: 'un',
            unitMultiplier: 1,
            images: [{ imageUrl: 'https://www.mambo.com.br/img/sku101.jpg' }],
            sellers: [
              {
                sellerDefault: true,
                commertialOffer: {
                  Price: 24.9,
                  ListPrice: 29.9,
                  IsAvailable: true,
                  AvailableQuantity: 15,
                },
              },
            ],
          },
        ],
      },
    ]);

  const res = await runParetoWarmupBatch(
    {
      targetPerNetwork: 100,
      maxSlices: 1,
      networks: ['mambo'],
    },
    {
      statusStore,
      catalogRepo,
      skuIndexStore,
      marketCacheStore,
      fetchFn,
      aiBatchClassifier,
      getProxyRuntimeConfig: () => ({
        configured: false,
        mode: 'off',
        daily_cap: 120,
        daily_calls_today: 0,
        daily_date: '2026-12-14',
        host_label: null,
      }),
      nowFn: () => new Date('2026-12-14T15:10:00.000Z'),
    },
  );

  assert.equal(res.skus_collected_in_batch, 1);
  assert.equal(res.store_sku_indexed_in_batch, 1);
  assert.equal(res.classified_by_ai_in_batch, 0);
  assert.equal(res.offers_cached_in_batch, 1);
  assert.deepEqual(
    aiBatchCalledForIds,
    [],
    'Pareto Warmup Fase 2 jamais deve chamar Gemini em lote',
  );

  // `global_products_catalog` permanece 100% intacto (zero escritas do warmup)
  const savedCatalog = await catalogRepo.findById(VALID_EAN_A);
  assert.ok(savedCatalog);
  assert.equal(savedCatalog.data.manual_override, true);
  assert.equal(savedCatalog.data.product_type_key, 'graos_e_cereais__arroz');
  assert.equal(savedCatalog.data.gpc, 'GPC_OFICIAL_ISOLADO_100001', 'Campo gpc deve permanecer isolado');
  assert.equal(savedCatalog.data.image_url, undefined, 'Warmup não deve mutar global_products_catalog');

  // Registro gravado em `store_sku_index` com doc ID `${network}__${store_sku_id}` e mapeamento determinístico
  const indexedSku = await skuIndexStore.getByNetworkAndSku('mambo', 'SKU-101');
  assert.ok(indexedSku);
  assert.equal(indexedSku.product_id, 'PROD-101');
  assert.equal(indexedSku.gtin, VALID_EAN_A);
  assert.equal(indexedSku.store_category_path, 'Mercearia > Outros');
  assert.equal(indexedSku.mapped_product_type_key, 'graos_e_cereais__arroz');
  assert.equal(indexedSku.price, 24.9);
  assert.equal(indexedSku.in_stock, true);

  const cachedOffer = marketCacheStore.offers.get(`mambo__${VALID_EAN_A}`);
  assert.ok(cachedOffer);
  assert.equal(cachedOffer.effective_price, 24.9);
  assert.equal(cachedOffer.regular_price, 29.9);
  assert.equal(cachedOffer.available, true);
  assert.equal(cachedOffer.source_url, 'https://www.mambo.com.br/produto-teste/p');
  assert.equal(cachedOffer.image_url, 'https://www.mambo.com.br/img/sku101.jpg');
  assert.equal(cachedOffer.product_type_key, 'graos_e_cereais__arroz');
});

test('Pareto Warmup Fase 2: indexa o mesmo EAN em redes distintas no store_sku_index via mapped_store_categories sem sujar global_products_catalog e sem IA', async () => {
  const statusStore = new InMemoryParetoWarmupStatusStore();
  const catalogRepo = new InMemoryParetoCatalogRepository({
    taxonomyNodes: TEST_TAXONOMY_NODES,
  });
  const skuIndexStore = new InMemoryStoreSkuIndexStore();
  const marketCacheStore = new InMemoryMarketPriceCacheStore();

  let aiCalls = 0;
  const aiBatchClassifier: CurationAiBatchSuggestFn = async () => {
    aiCalls += 1;
    return {
      resultsById: new Map(),
      model: CURATION_GEMINI_MODEL,
    };
  };

  const fetchFn: ResilientFetchLike = async (url) => {
    const urlStr = String(url);
    if (urlStr.includes('mambo.com.br')) {
      return createJsonResponse([
        {
          productId: 'MB-P99',
          productName: 'Bebida Láctea Proteica Whey 15g Proteína Chocolate 250ml',
          brand: 'LINHA FIT',
          link: '/bebida-proteica-250ml/p',
          categories: ['/Bebidas/Funcionais/'],
          items: [
            {
              itemId: 'MAMBO-99',
              ean: VALID_EAN_B,
              measurementUnit: 'un',
              unitMultiplier: 1,
              images: [{ imageUrl: 'https://www.mambo.com.br/img/proteica.jpg' }],
              sellers: [
                {
                  sellerDefault: true,
                  commertialOffer: { Price: 8.49, ListPrice: 9.99, IsAvailable: true },
                },
              ],
            },
          ],
        },
      ]);
    }
    if (urlStr.includes('api.vendas.gpa.digital')) {
      return createJsonResponse({
        products: [
          {
            id: 'GPA-77',
            sku: 'GPA-77',
            name: 'Bebida Láctea Proteica Whey 15g Proteína Chocolate 250ml',
            brand: 'LINHA FIT',
            ean: VALID_EAN_B,
            price: 7.99,
            priceFrom: 9.49,
            available: true,
            url: '/produto/gpa-77',
            thumbnail: '/img/uploads/proteica-gpa.jpg',
            categories: [{ name: 'Bebidas' }, { name: 'Proteicos' }],
          },
        ],
      });
    }
    return createJsonResponse([]);
  };

  const runMambo = await runParetoWarmupBatch(
    {
      targetPerNetwork: 50,
      maxSlices: 1,
      networks: ['mambo'],
    },
    {
      statusStore,
      catalogRepo,
      skuIndexStore,
      marketCacheStore,
      fetchFn,
      aiBatchClassifier,
      getProxyRuntimeConfig: () => ({
        configured: false,
        mode: 'off',
        daily_cap: 120,
        daily_calls_today: 0,
        daily_date: '2026-12-14',
        host_label: null,
      }),
    },
  );

  assert.equal(runMambo.store_sku_indexed_in_batch, 1);
  assert.equal(runMambo.classified_by_ai_in_batch, 0);
  assert.equal(catalogRepo.docs.size, 0, 'Warmup não cria docs em global_products_catalog');

  const mamboSkuDoc = await skuIndexStore.getByNetworkAndSku('mambo', 'MAMBO-99');
  assert.ok(mamboSkuDoc);
  assert.equal(mamboSkuDoc.gtin, VALID_EAN_B);
  assert.equal(mamboSkuDoc.mapped_product_type_key, 'bebidas_proteicas__bebida_proteica');
  assert.equal(mamboSkuDoc.store_category_path, 'Bebidas > Funcionais');

  const runGpa = await runParetoWarmupBatch(
    {
      targetPerNetwork: 50,
      maxSlices: 1,
      networks: ['paodeacucar'],
    },
    {
      statusStore,
      catalogRepo,
      skuIndexStore,
      marketCacheStore,
      fetchFn,
      aiBatchClassifier,
      getProxyRuntimeConfig: () => ({
        configured: false,
        mode: 'off',
        daily_cap: 120,
        daily_calls_today: 0,
        daily_date: '2026-12-14',
        host_label: null,
      }),
    },
  );

  assert.equal(runGpa.skus_collected_in_batch, 1);
  assert.equal(runGpa.store_sku_indexed_in_batch, 1);
  assert.equal(aiCalls, 0);
  assert.equal(catalogRepo.docs.size, 0, 'Catálogo global permanece sem escrita do warmup');
  assert.equal(skuIndexStore.docs.size, 2, 'store_sku_index armazena 1 documento por (network, store_sku_id)');
  const byGtin = await skuIndexStore.lookupByGtin(VALID_EAN_B);
  assert.equal(byGtin.length, 2);

  assert.equal(marketCacheStore.offers.size, 2, 'market_price_cache mantém 1 oferta por rede');
  assert.equal(marketCacheStore.offers.get(`mambo__${VALID_EAN_B}`)?.effective_price, 8.49);
  assert.equal(marketCacheStore.offers.get(`paodeacucar__${VALID_EAN_B}`)?.effective_price, 7.99);
  assert.equal(
    marketCacheStore.offers.get(`paodeacucar__${VALID_EAN_B}`)?.image_url,
    'https://static.paodeacucar.com/img/uploads/proteica-gpa.jpg',
  );
});

test('Pareto Warmup: retomada contínua via checkpoint persistido (cursores sequenciais entre execuções)', async () => {
  const statusStore = new InMemoryParetoWarmupStatusStore();
  const catalogRepo = new InMemoryParetoCatalogRepository({
    taxonomyNodes: TEST_TAXONOMY_NODES,
  });
  const marketCacheStore = new InMemoryMarketPriceCacheStore();

  const visitedQueries: string[] = [];
  let seq = 1;
  const fetchFn: ResilientFetchLike = async (url) => {
    const parsedUrl = new URL(String(url));
    const q = parsedUrl.searchParams.get('ft') ?? parsedUrl.pathname;
    visitedQueries.push(q);
    const id = seq++;
    return createJsonResponse([
      {
        productName: `Produto Departamento ${q} #${id}`,
        brand: 'GENERICA',
        link: `/produto-${id}/p`,
        categories: [`/${q}/`],
        items: [
          {
            itemId: `ITEM-${id}`,
            ean: id === 1 ? VALID_EAN_C : undefined,
            images: [{ imageUrl: `https://www.mambo.com.br/img/${id}.jpg` }],
            sellers: [
              {
                sellerDefault: true,
                commertialOffer: { Price: 12.5, ListPrice: 14.0, IsAvailable: true },
              },
            ],
          },
        ],
      },
    ]);
  };

  const commonDeps = {
    statusStore,
    catalogRepo,
    marketCacheStore,
    fetchFn,
    getProxyRuntimeConfig: () => ({
      configured: false,
      mode: 'off' as const,
      daily_cap: 120,
      daily_calls_today: 0,
      daily_date: '2026-12-14',
      host_label: null,
    }),
  };

  // Lote 1: executa apenas 1 departamento (mercearia)
  const batch1 = await runParetoWarmupBatch(
    { targetPerNetwork: 50, maxSlices: 1, networks: ['mambo'], classifyWithAi: false },
    commonDeps,
  );
  assert.equal(batch1.slices_executed, 1);
  assert.equal(batch1.slices[0]?.department_slug, PARETO_DEPARTMENTS[0]?.slug);
  assert.equal(batch1.checkpoint.cursor.department_index, 1);
  assert.equal(batch1.has_more, true);

  // Lote 2: retoma automaticamente do departamento índice 1 (laticinios_frios) sem repetir mercearia
  const batch2 = await runParetoWarmupBatch(
    { targetPerNetwork: 50, maxSlices: 2, networks: ['mambo'], classifyWithAi: false },
    commonDeps,
  );
  assert.equal(batch2.slices_executed, 2);
  assert.equal(batch2.slices[0]?.department_slug, PARETO_DEPARTMENTS[1]?.slug);
  assert.equal(batch2.slices[1]?.department_slug, PARETO_DEPARTMENTS[2]?.slug);
  assert.equal(batch2.checkpoint.cursor.department_index, 3);
  assert.equal(batch2.checkpoint.networks.mambo?.skus_collected, 3);
  assert.equal(visitedQueries.length, 3);
  assert.equal(PARETO_NETWORKS.length, 4);
  assert.equal(PARETO_DEPARTMENTS.length, 8);
});

test('Pareto Warmup: pipeline_jobs (pareto_catalog_warmup) + RBAC super_admin em /api/admin/pareto-warmup/*', async () => {
  const queueStore = new InMemoryZeroTouchQueueStore();
  const statusStore = new InMemoryParetoWarmupStatusStore();
  const catalogRepo = new InMemoryParetoCatalogRepository({
    taxonomyNodes: TEST_TAXONOMY_NODES,
  });
  const marketCacheStore = new InMemoryMarketPriceCacheStore();

  const fetchFn: ResilientFetchLike = async () =>
    createJsonResponse([
      {
        productName: 'Arroz Integral Tipo 1 1kg',
        brand: 'SELECAO',
        link: '/arroz-integral-1kg/p',
        categories: ['/Mercearia/Graos/'],
        items: [
          {
            itemId: 'ARR-1',
            ean: VALID_EAN_A,
            images: [{ imageUrl: 'https://www.mambo.com.br/img/arroz.jpg' }],
            sellers: [
              {
                sellerDefault: true,
                commertialOffer: { Price: 9.9, ListPrice: 11.5, IsAvailable: true },
              },
            ],
          },
        ],
      },
    ]);

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminParetoWarmupRouter({
      apiToken: 'secret-admin-token',
      zeroTouchQueueStore: queueStore,
      listAdminUsers: async () => [
        { email: 'admin@recompra.app', role: 'super_admin', active: true },
        { email: 'curador@recompra.app', role: 'curador', active: true },
      ],
      paretoWarmupDeps: {
        statusStore,
        catalogRepo,
        marketCacheStore,
        fetchFn,
        getProxyRuntimeConfig: () => ({
          configured: false,
          mode: 'off',
          daily_cap: 120,
          daily_calls_today: 0,
          daily_date: '2026-12-14',
          host_label: null,
        }),
      },
    }),
  );

  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1) Sem token => 401
    const unauthRes = await fetch(`${baseUrl}/api/admin/pareto-warmup/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauthRes.status, 401);

    // 2) Curador (não super_admin) => 403 FORBIDDEN_RBAC
    const curadorRes = await fetch(`${baseUrl}/api/admin/pareto-warmup/run`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-admin-token',
        'x-admin-email': 'curador@recompra.app',
      },
      body: JSON.stringify({ max_slices: 1 }),
    });
    assert.equal(curadorRes.status, 403);

    // 3) super_admin com drain_inline: true => 200 e job executado na pipeline_jobs
    const superRes = await fetch(`${baseUrl}/api/admin/pareto-warmup/run`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-admin-token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: JSON.stringify({
        target_per_network: 100,
        max_slices: 1,
        networks: ['mambo'],
        drain_inline: true,
      }),
    });
    assert.equal(superRes.status, 200);
    const superBody = (await superRes.json()) as {
      ok: boolean;
      job_id: string;
      status: { total_skus_collected: number; total_new_eans_added: number };
      drain: { completed_count: number };
    };
    assert.equal(superBody.ok, true);
    assert.equal(superBody.job_id, PARETO_WARMUP_JOB_ID);
    assert.equal(superBody.drain.completed_count, 1);
    assert.equal(superBody.status.total_skus_collected, 1);
    assert.equal(superBody.status.total_new_eans_added, 1);

    // 4) GET status retorna checkpoint atualizado e job concluído
    const statusRes = await fetch(`${baseUrl}/api/admin/pareto-warmup/status`, {
      headers: {
        authorization: 'Bearer secret-admin-token',
        'x-admin-email': 'curador@recompra.app',
      },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      ok: boolean;
      job: { id: string; status: string; uid: string } | null;
      status: { networks: { mambo: { skus_collected: number } } };
    };
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.job?.id, PARETO_WARMUP_JOB_ID);
    assert.equal(statusBody.job?.uid, PARETO_WARMUP_QUEUE_UID);
    assert.equal(statusBody.job?.status, 'completed');
    assert.equal(statusBody.status.networks.mambo.skus_collected, 1);

    // 5) Enfileiramento direto + drainZeroTouchQueue direto
    const enqueued = await queueStore.enqueueParetoWarmupJob({
      targetPerNetwork: 100,
      maxSlices: 1,
      networks: ['mambo'],
    });
    assert.equal(enqueued.job_type, 'pareto_catalog_warmup');
    const drained = await drainZeroTouchQueue(
      { limit: 1, uid: PARETO_WARMUP_QUEUE_UID, force: true },
      {
        queueStore,
        paretoWarmupDeps: {
          statusStore,
          catalogRepo,
          marketCacheStore,
          fetchFn,
          getProxyRuntimeConfig: () => ({
            configured: false,
            mode: 'off',
            daily_cap: 120,
            daily_calls_today: 0,
            daily_date: '2026-12-14',
            host_label: null,
          }),
        },
      },
    );
    assert.equal(drained.completed_count, 1);
    assert.equal(drained.jobs[0]?.job_type, 'pareto_catalog_warmup');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Pareto Warmup: Pão de Açúcar envia POST /pa/search/category-page com 8 slugs GPA e extrai productImages[0], urlDetails, stock e sku sem proxy', async () => {
  // Verifica mapeamento exato dos 8 departamentos solicitados para os slugs GPA
  const expectedSlugs = [
    'alimentos',
    'laticinios-e-frios',
    'bebidas',
    'hortifruti',
    'carnes-aves-e-peixes',
    'padaria',
    'limpeza',
    'perfumaria-e-beleza',
  ];
  assert.deepEqual(
    PARETO_DEPARTMENTS.map((d) => d.gpaCategorySlug),
    expectedSlugs,
  );

  const firstReq = buildParetoSliceRequests({
    redeSlug: 'paodeacucar',
    department: PARETO_DEPARTMENTS[0]!,
    page: 1,
    pageSize: 50,
  })[0];
  assert.ok(firstReq);
  assert.equal(firstReq.method, 'POST');
  assert.equal(firstReq.url, 'https://api.vendas.gpa.digital/pa/search/category-page');
  assert.deepEqual(firstReq.body, {
    multiCategory: 'alimentos',
    page: 1,
    resultsPerPage: 50,
    storeId: 461,
    sortBy: 'relevance',
    department: 'ecom',
    customerPlus: true,
    partner: 'linx',
  });

  const statusStore = new InMemoryParetoWarmupStatusStore();
  const catalogRepo = new InMemoryParetoCatalogRepository({
    taxonomyNodes: TEST_TAXONOMY_NODES,
  });
  const marketCacheStore = new InMemoryMarketPriceCacheStore();

  const capturedRequests: Array<{ url: string; method: string; contentType: string | null; body: unknown }> = [];
  const fetchFn: ResilientFetchLike = async (url, init) => {
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    const ctKey = Object.keys(rawHeaders).find((k) => k.toLowerCase() === 'content-type');
    const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    capturedRequests.push({
      url: String(url),
      method: init?.method ?? 'GET',
      contentType: ctKey ? (rawHeaders[ctKey] ?? null) : null,
      body: parsedBody,
    });

    return createJsonResponse({
      page: 1,
      totalPages: 10,
      totalProducts: 9228,
      products: [
        {
          id: 19,
          name: 'Produto Exemplo Mercearia 1kg',
          brand: 'MARCA EXEMPLO',
          price: 14.29,
          priceFrom: 16.9,
          stock: true,
          sku: '0339087',
          ean: VALID_EAN_A,
          urlDetails: 'https://www.paodeacucar.com/produto/19/produto-exemplo',
          productImages: ['/img/uploads/1/389/33029389.jpg'],
        },
      ],
    });
  };

  const res = await runParetoWarmupBatch(
    {
      targetPerNetwork: 100,
      maxSlices: 1,
      networks: ['paodeacucar'],
      classifyWithAi: false,
    },
    {
      statusStore,
      catalogRepo,
      marketCacheStore,
      fetchFn,
      getProxyRuntimeConfig: () => ({
        configured: false,
        mode: 'off',
        daily_cap: 300,
        daily_calls_today: 0,
        daily_date: '2026-12-14',
        host_label: null,
      }),
    },
  );

  assert.equal(capturedRequests.length, 1);
  assert.equal(capturedRequests[0]?.method, 'POST');
  assert.equal(capturedRequests[0]?.url, 'https://api.vendas.gpa.digital/pa/search/category-page');
  assert.equal(capturedRequests[0]?.contentType, 'application/json');
  assert.equal((capturedRequests[0]?.body as Record<string, unknown>)?.multiCategory, 'alimentos');
  assert.equal((capturedRequests[0]?.body as Record<string, unknown>)?.resultsPerPage, 50);

  assert.equal(res.skus_collected_in_batch, 1);
  assert.equal(res.proxy_calls_today, 0);
  assert.equal(res.slices[0]?.used_proxy, false);

  const cached = marketCacheStore.offers.get(`paodeacucar__${VALID_EAN_A}`);
  assert.ok(cached);
  assert.equal(cached.effective_price, 14.29);
  assert.equal(cached.regular_price, 16.9);
  assert.equal(cached.available, true);
  assert.equal(cached.sku, '0339087');
  assert.equal(cached.source_url, 'https://www.paodeacucar.com/produto/19/produto-exemplo');
  assert.equal(cached.image_url, 'https://static.paodeacucar.com/img/uploads/1/389/33029389.jpg');
});

test('Pareto Warmup: avanço intercalado (round-robin) entre redes pendentes preenche Pão de Açúcar, St. Marche e Natural da Terra em paralelo sem proxy', async () => {
  // Simula exatamente o estado pós-Mambo concluído (350/350) + Pão de Açúcar legado com 404
  const initialCheckpoint = buildDefaultParetoWarmupStatus({
    targetPerNetwork: 350,
    now: new Date('2026-12-14T10:54:36.970Z'),
  });
  initialCheckpoint.networks.mambo!.skus_collected = 350;
  initialCheckpoint.networks.paodeacucar!.skus_collected = 0;
  initialCheckpoint.networks.paodeacucar!.departments_completed = [
    'mercearia',
    'laticinios_frios',
    'bebidas',
    'hortifruti',
  ];
  initialCheckpoint.networks.paodeacucar!.last_error = 'HTTP 404 em api.vendas.gpa.digital';
  initialCheckpoint.cursor = { network_index: 1, department_index: 4, page: 1 };
  delete initialCheckpoint.network_cursors;
  delete initialCheckpoint.round_robin_index;

  const statusStore = new InMemoryParetoWarmupStatusStore(initialCheckpoint);
  const catalogRepo = new InMemoryParetoCatalogRepository({
    taxonomyNodes: TEST_TAXONOMY_NODES,
  });
  const marketCacheStore = new InMemoryMarketPriceCacheStore();

  let seq = 1;
  const fetchFn: ResilientFetchLike = async (url, init) => {
    const urlStr = String(url);
    const id = seq++;

    if (urlStr.includes('api.vendas.gpa.digital')) {
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      // Simula 404 para laticinios-e-frios e 200 para o fallback /search/search
      if (body.multiCategory === 'laticinios-e-frios') {
        return createJsonResponse({ error: 'Not Found' }, 404);
      }
      return createJsonResponse({
        products: [
          {
            id: 100 + id,
            name: `SKU GPA ${String(body.multiCategory ?? body.terms ?? 'dept')} #${id}`,
            brand: 'MARCA GPA',
            price: 11.9,
            stock: true,
            sku: `GPA-${id}`,
            urlDetails: `https://www.paodeacucar.com/produto/${100 + id}`,
            productImages: [`/img/uploads/gpa-${id}.jpg`],
          },
        ],
      });
    }

    if (urlStr.includes('marche.com.br')) {
      return createJsonResponse({
        products: [
          {
            id: 200 + id,
            title: `SKU St Marche #${id}`,
            vendor: 'MARCA MARCHE',
            handle: `sku-marche-${id}`,
            product_type: 'Mercearia',
            images: [{ src: `https://cdn.shopify.com/stmarche-${id}.jpg` }],
            variants: [{ id: 1, sku: `STM-${id}`, price: '19.90', available: true }],
          },
        ],
      });
    }

    if (urlStr.includes('naturaldaterra.com.br')) {
      return createJsonResponse(
        [
          {
            productName: `SKU Natural da Terra #${id}`,
            brand: 'MARCA NDT',
            link: `/produto-ndt-${id}/p`,
            categories: ['/Hortifruti/'],
            items: [
              {
                itemId: `NDT-${id}`,
                images: [{ imageUrl: `https://www.naturaldaterra.com.br/img/ndt-${id}.jpg` }],
                sellers: [
                  {
                    sellerDefault: true,
                    commertialOffer: { Price: 15.5, ListPrice: 17.0, IsAvailable: true },
                  },
                ],
              },
            ],
          },
        ],
        206,
      );
    }

    return createJsonResponse([]);
  };

  const res = await runParetoWarmupBatch(
    {
      targetPerNetwork: 350,
      maxSlices: 4,
      classifyWithAi: false,
    },
    {
      statusStore,
      catalogRepo,
      marketCacheStore,
      fetchFn,
      getProxyRuntimeConfig: () => ({
        configured: false,
        mode: 'off',
        daily_cap: 300,
        daily_calls_today: 0,
        daily_date: '2026-12-14',
        host_label: null,
      }),
    },
  );

  assert.equal(res.slices_executed, 4);
  assert.deepEqual(
    res.slices.map((s) => s.rede_slug),
    ['paodeacucar', 'stmarche', 'naturaldaterra', 'paodeacucar'],
    'Os 4 slices devem intercalar (round-robin) entre as 3 redes pendentes pulando o Mambo já concluído',
  );
  // Confirma que Pão de Açúcar reiniciou do dept 0 (mercearia) após migrar do 404 legado e avançou para dept 1 (laticinios_frios)
  assert.equal(res.slices[0]?.department_slug, 'mercearia');
  assert.equal(res.slices[1]?.department_slug, 'mercearia');
  assert.equal(res.slices[2]?.department_slug, 'mercearia');
  assert.equal(res.slices[3]?.department_slug, 'laticinios_frios');

  assert.equal(res.checkpoint.networks.mambo?.skus_collected, 350);
  assert.equal(res.checkpoint.networks.paodeacucar?.skus_collected, 2);
  assert.equal(res.checkpoint.networks.stmarche?.skus_collected, 1);
  assert.equal(res.checkpoint.networks.naturaldaterra?.skus_collected, 1);
  assert.equal(res.proxy_calls_today, 0);
  assert.ok(res.slices.every((s) => s.used_proxy === false));
});

test('Pareto Warmup Fase 2: grava TODOS os SKUs (com ou sem EAN, incluindo St. Marche com gtin: null) em store_sku_index sem sujar global_products_catalog e sem chamar Gemini', async () => {
  const statusStore = new InMemoryParetoWarmupStatusStore();
  const catalogRepo = new InMemoryParetoCatalogRepository({
    taxonomyNodes: TEST_TAXONOMY_NODES,
  });
  const skuIndexStore = new InMemoryStoreSkuIndexStore();
  const marketCacheStore = new InMemoryMarketPriceCacheStore();

  const fetchFn: ResilientFetchLike = async (url) => {
    const urlStr = String(url);
    if (urlStr.includes('mambo.com.br')) {
      return createJsonResponse([
        {
          productId: 'MB-ABACATE',
          productName: 'Abacate Mambo Sem Ean KG',
          brand: 'MAMBO',
          link: '/abacate-sem-ean/p',
          categories: ['/Hortifruti/'],
          items: [
            {
              itemId: '998877',
              ean: '0000000012345', // pseudo-EAN zero-padded -> rejeitado por validateGs1Gtin => gtin: null
              measurementUnit: 'kg',
              unitMultiplier: 1,
              images: [{ imageUrl: 'https://mambo.vteximg.com.br/abacate.jpg' }],
              sellers: [
                {
                  sellerDefault: true,
                  commertialOffer: { Price: 9.9, ListPrice: 12.9, IsAvailable: true },
                },
              ],
            },
          ],
        },
        {
          productId: 'MB-ARROZ',
          productName: 'Arroz Tipo 1 5kg',
          brand: 'FABRICANTE ARROZ',
          link: '/arroz-5kg/p',
          categories: ['/Mercearia/'],
          items: [
            {
              itemId: '112233',
              ean: VALID_EAN_A,
              measurementUnit: 'un',
              unitMultiplier: 1,
              images: [{ imageUrl: 'https://mambo.vteximg.com.br/arroz.jpg' }],
              sellers: [
                {
                  sellerDefault: true,
                  commertialOffer: { Price: 32.9, ListPrice: 35.9, IsAvailable: true },
                },
              ],
            },
          ],
        },
      ]);
    }
    if (urlStr.includes('marche.com.br')) {
      return createJsonResponse({
        products: [
          {
            id: 778899,
            title: 'Arroz Tipo 1 5kg St Marche',
            vendor: 'MARCA MARCHE',
            handle: 'arroz-tipo-1-5kg',
            product_type: 'Mercearia',
            images: [{ src: 'https://cdn.shopify.com/arroz-stm.jpg' }],
            variants: [
              {
                id: 7788991,
                sku: 'STM-ARROZ-5KG',
                barcode: '',
                price: '34.90',
                available: true,
                weight: 5,
                weight_unit: 'kg',
              },
            ],
          },
        ],
      });
    }
    return createJsonResponse([]);
  };

  let aiCalls = 0;
  const res = await runParetoWarmupBatch(
    {
      targetPerNetwork: 100,
      maxSlices: 2,
      networks: ['mambo', 'stmarche'],
      classifyWithAi: true,
    },
    {
      statusStore,
      catalogRepo,
      skuIndexStore,
      marketCacheStore,
      fetchFn,
      aiBatchClassifier: async () => {
        aiCalls += 1;
        return {
          resultsById: new Map(),
          model: CURATION_GEMINI_MODEL,
        };
      },
    },
  );

  // Zero documentos criados em global_products_catalog (nem pareto_*, nem EAN) e zero chamadas Gemini
  assert.equal(catalogRepo.docs.size, 0);
  assert.equal(aiCalls, 0);
  assert.equal(res.classified_by_ai_in_batch, 0);
  assert.equal(res.store_sku_indexed_in_batch, 3);
  assert.equal(res.skipped_no_gtin_pending_store_sku_index, 0);

  // Mambo sem EAN válido (pseudo-EAN 00000* rejeitado) gravado normalmente em store_sku_index com gtin: null
  const mamboAbacate = await skuIndexStore.getByNetworkAndSku('mambo', '998877');
  assert.ok(mamboAbacate);
  assert.equal(mamboAbacate.gtin, null);
  assert.equal(mamboAbacate.product_id, 'MB-ABACATE');
  assert.equal(mamboAbacate.mapped_product_type_key, 'frutas__abacate');
  assert.equal(mamboAbacate.measurement_unit, 'kg');
  assert.equal(mamboAbacate.price, 9.9);

  // Mambo com EAN válido gravado em store_sku_index com gtin preenchido
  const mamboArroz = await skuIndexStore.getByNetworkAndSku('mambo', '112233');
  assert.ok(mamboArroz);
  assert.equal(mamboArroz.gtin, VALID_EAN_A);
  assert.equal(mamboArroz.mapped_product_type_key, 'graos_e_cereais__arroz');

  // St. Marche (Shopify) gravado com doc ID stmarche__STM-ARROZ-5KG e gtin: null
  const stMarcheArroz = await skuIndexStore.getByNetworkAndSku('stmarche', 'STM-ARROZ-5KG');
  assert.ok(stMarcheArroz);
  assert.equal(stMarcheArroz.gtin, null);
  assert.equal(stMarcheArroz.mapped_product_type_key, 'graos_e_cereais__arroz');
  assert.equal(stMarcheArroz.price, 34.9);
  assert.equal(stMarcheArroz.in_stock, true);
  assert.equal(skuIndexStore.docs.has('stmarche__STM-ARROZ-5KG'), true);
});
