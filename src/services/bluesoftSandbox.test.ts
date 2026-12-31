import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  BLUESOFT_SANDBOX_COLLECTION,
  classifySandboxCatalogEan,
  countTodayBluesoftSandboxApiCalls,
  listBluesoftSandboxCatalogCandidates,
  runBluesoftSandboxExtraction,
  type BluesoftSandboxRecord,
  type BluesoftSandboxStore,
} from './bluesoftSandboxService.ts';
import { createBluesoftSandboxRouter } from '../functions/bluesoftSandboxRoutes.ts';

class InMemoryBluesoftSandboxStore implements BluesoftSandboxStore {
  public readonly catalogDocs: Array<Record<string, unknown> & { id: string }>;
  public sandboxItems: BluesoftSandboxRecord[] = [];
  public catalogReadCalls = 0;

  constructor(catalogDocs: Array<Record<string, unknown> & { id: string }> = []) {
    this.catalogDocs = catalogDocs.map((d) => ({ ...d }));
  }

  async listCatalogDocsReadOnly(
    limit = 2000,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    this.catalogReadCalls += 1;
    return this.catalogDocs.slice(0, limit).map((d) => structuredClone(d));
  }

  async listSandboxItems(limit = 500): Promise<BluesoftSandboxRecord[]> {
    return [...this.sandboxItems]
      .sort((a, b) => b.fetched_at.localeCompare(a.fetched_at))
      .slice(0, limit);
  }

  async saveSandboxRecord(record: BluesoftSandboxRecord): Promise<void> {
    const idx = this.sandboxItems.findIndex((r) => r.id === record.id);
    if (idx >= 0) {
      this.sandboxItems[idx] = structuredClone(record);
    } else {
      this.sandboxItems.push(structuredClone(record));
    }
  }

  async deleteAllSandboxItems(): Promise<number> {
    const count = this.sandboxItems.length;
    this.sandboxItems = [];
    return count;
  }
}

async function withEphemeralServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

test('classifySandboxCatalogEan separa GTIN válido, código de balança (prefixo 2) e SEM GTIN', () => {
  const valid13 = classifySandboxCatalogEan(['7891000100103']);
  assert.equal(valid13.has_ean, true);
  assert.equal(valid13.gtin, '7891000100103');
  assert.equal(valid13.ean_kind, 'valid_gtin');

  const valid8 = classifySandboxCatalogEan(['78912345']);
  assert.equal(valid8.has_ean, true);
  assert.equal(valid8.gtin, '78912345');

  const scaleCode = classifySandboxCatalogEan(['2012345005409']);
  assert.equal(scaleCode.has_ean, false);
  assert.equal(scaleCode.gtin, null);
  assert.equal(scaleCode.ean_kind, 'scale_code');
  assert.equal(scaleCode.raw_gtin, '2012345005409');

  const semGtin = classifySandboxCatalogEan(['SEM GTIN', '', null]);
  assert.equal(semGtin.has_ean, false);
  assert.equal(semGtin.gtin, null);
  assert.equal(semGtin.ean_kind, 'none');

  const zeros = classifySandboxCatalogEan(['0000000000000']);
  assert.equal(zeros.has_ean, false);
  assert.equal(zeros.ean_kind, 'none');
});

test('runBluesoftSandboxExtraction usa endpoints oficiais cosmos.bluesoft.com.br/api/*.json, prioriza token da UI e mantém isolamento total', async () => {
  const originalCatalog = [
    {
      id: 'cat_leite',
      gtin: '7891000100103',
      descricao: 'Leite Condensado Moça 395g',
      categoria_macro: 'Mercearia',
      subcategoria: 'Doces e Sobremesas',
    },
    {
      id: 'cat_banana',
      gtin: '2012345005409',
      descricao: 'Banana Nanica KG',
      categoria_macro: 'Hortifruti',
      subcategoria: 'Frutas',
    },
  ];
  const store = new InMemoryBluesoftSandboxStore(originalCatalog);
  const recordedRequests: Array<{ url: string; headers: Record<string, string> }> = [];

  const mockFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    recordedRequests.push({ url, headers: { ...hdrs } });

    if (url === 'https://cosmos.bluesoft.com.br/api/gtins/7891000100103.json') {
      return new Response(
        JSON.stringify({
          gtin: 7891000100103,
          description: 'LEITE CONDENSADO MOCA LATA 395G',
          brand: { name: 'NESTLE' },
          gpc: { code: '10000025', description: 'Leite Condensado' },
          ncm: { code: '04029900', description: 'Outros leites concentrados' },
          net_weight: 395,
          gross_weight: 430,
          gtins: [{ commercial_unit: { type_packaging: 'LATA', quantity_packaging: 1 } }],
          avg_price: 7.49,
          min_price: 6.29,
          max_price: 8.99,
          thumbnail: 'https://cdn-cosmos.bluesoft.com.br/products/7891000100103',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.startsWith('https://cosmos.bluesoft.com.br/api/products.json?query=')) {
      return new Response(
        JSON.stringify({
          total_count: 14,
          products: [
            {
              gtin: 7890000000001,
              description: 'BANANA NANICA EXTRA',
              brand: { name: 'HORTI' },
              ncm: { code: '08039000', description: 'Bananas frescas' },
              avg_price: 6.9,
              thumbnail: 'http://insecure.example.com/blocked.jpg',
            },
            {
              gtin: 7890000000002,
              description: 'BANANA NANICA ORGANICA',
              brand: { name: 'ORGANICO' },
              avg_price: 9.5,
              thumbnail: 'https://cdn-cosmos.bluesoft.com.br/products/banana2.jpg',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
  };

  const fixedNow = new Date('2026-05-10T15:00:00.000Z');
  const summary = await runBluesoftSandboxExtraction(
    {
      provider: 'BLUESOFT_COSMOS',
      items: [
        {
          catalogId: 'cat_leite',
          gtin: '7891000100103',
          description: 'Leite Condensado Moça 395g',
          mode: 'GTIN',
        },
        {
          catalogId: 'cat_banana',
          description: 'Banana Nanica KG',
          mode: 'TEXT_SEARCH',
        },
      ],
      cosmosToken: '  ui-priority-cosmos-token  ',
      maxResultsPerText: 3,
    },
    {
      store,
      fetchFn: mockFetch,
      delayMs: 0,
      nowFn: () => fixedNow,
      envSource: { BLUESOFT_COSMOS_TOKEN: 'server-fallback-token-should-not-win' },
    },
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.provider, 'BLUESOFT_COSMOS');
  assert.equal(summary.api_calls_executed, 2);
  assert.equal(summary.quota_calls_consumed, 2);
  assert.equal(summary.saved_records_count, 3);
  assert.equal(summary.today_api_calls_count, 2);
  assert.equal(countTodayBluesoftSandboxApiCalls(store.sandboxItems, fixedNow), 2);

  // Verifica URLs oficiais com .json, prioridade do token da UI e headers obrigatórios
  assert.equal(recordedRequests.length, 2);
  assert.equal(
    recordedRequests[0]!.url,
    'https://cosmos.bluesoft.com.br/api/gtins/7891000100103.json',
  );
  assert.equal(recordedRequests[0]!.headers['X-Cosmos-Token'], 'ui-priority-cosmos-token');
  assert.equal(recordedRequests[0]!.headers['User-Agent'], 'Cosmos-API-Request');
  assert.equal(recordedRequests[0]!.headers['Content-Type'], 'application/json');
  assert.equal(recordedRequests[0]!.headers.Accept, 'application/json');

  assert.equal(
    recordedRequests[1]!.url,
    'https://cosmos.bluesoft.com.br/api/products.json?query=Banana%20Nanica%20KG&per_page=3',
  );

  // Verifica schema normalizado e sanitização de thumbnail
  const gtinRec = store.sandboxItems.find((r) => r.lookup_mode === 'GTIN');
  assert.ok(gtinRec);
  assert.equal(gtinRec.provider, 'BLUESOFT_COSMOS');
  assert.equal(gtinRec.consumes_quota, true);
  assert.equal(gtinRec.source_catalog_id, 'cat_leite');
  assert.equal(gtinRec.brand_name, 'NESTLE');
  assert.equal(gtinRec.gpc_code, '10000025');
  assert.equal(gtinRec.ncm_code, '04029900');
  assert.equal(gtinRec.commercial_unit, 'LATA (1)');
  assert.equal(gtinRec.net_weight, 395);
  assert.equal(gtinRec.gross_weight, 430);
  assert.equal(gtinRec.avg_price, 7.49);
  assert.equal(gtinRec.thumbnail, 'https://cdn-cosmos.bluesoft.com.br/products/7891000100103');

  const textRecs = store.sandboxItems.filter((r) => r.lookup_mode === 'TEXT_SEARCH');
  assert.equal(textRecs.length, 2);
  assert.equal(textRecs[0]!.total_matches, 14);
  assert.equal(textRecs[0]!.thumbnail, null);
  assert.equal(textRecs[1]!.thumbnail, 'https://cdn-cosmos.bluesoft.com.br/products/banana2.jpg');

  // Verifica que global_products_catalog não foi mutado
  assert.deepEqual(store.catalogDocs, originalCatalog);
  const candidatesRes = await listBluesoftSandboxCatalogCandidates({
    store,
    now: fixedNow,
    envSource: {},
  });
  assert.equal(candidatesRes.counts.already_tested, 2);
  assert.equal(candidatesRes.today_api_calls_count, 2);
});

test('erros 401/403/415 capturam corpo bruto e diagnóstico completo sem incrementar contador diário; 429 captura headers de rate-limit', async () => {
  const fixedNow = new Date('2026-05-10T15:00:00.000Z');

  // 1) HTTP 401 não consome franquia diária
  const store401 = new InMemoryBluesoftSandboxStore();
  let calls401 = 0;
  const summary401 = await runBluesoftSandboxExtraction(
    {
      provider: 'BLUESOFT_COSMOS',
      items: [
        { gtin: '7891910000197', description: 'Açúcar União', mode: 'GTIN' },
        { gtin: '7891000100103', description: 'Item 2 não deve executar', mode: 'GTIN' },
      ],
      cosmosToken: 'invalid-token',
    },
    {
      store: store401,
      delayMs: 0,
      nowFn: () => fixedNow,
      fetchFn: async () => {
        calls401 += 1;
        return new Response(JSON.stringify({ message: 'Token inválido ou não ativado' }), {
          status: 401,
          statusText: 'Unauthorized',
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  );

  assert.equal(calls401, 1);
  assert.equal(summary401.ok, false);
  assert.equal(summary401.quota_calls_consumed, 0);
  assert.equal(summary401.today_api_calls_count, 0);
  assert.match(summary401.stopped_reason ?? '', /Token inválido ou não ativado/);
  assert.equal(store401.sandboxItems[0]!.consumes_quota, false);
  assert.ok(store401.sandboxItems[0]!.raw_payload._http_diagnostics);

  // 2) HTTP 415 também não consome franquia diária
  const store415 = new InMemoryBluesoftSandboxStore();
  const summary415 = await runBluesoftSandboxExtraction(
    {
      provider: 'BLUESOFT_COSMOS',
      items: [{ gtin: '7891910000197', description: 'Açúcar União', mode: 'GTIN' }],
      cosmosToken: 'valid-token',
    },
    {
      store: store415,
      delayMs: 0,
      nowFn: () => fixedNow,
      fetchFn: async () =>
        new Response('Unsupported Media Type', {
          status: 415,
          statusText: 'Unsupported Media Type',
        }),
    },
  );
  assert.equal(summary415.quota_calls_consumed, 0);
  assert.equal(summary415.today_api_calls_count, 0);

  // 3) HTTP 429 captura Retry-After e X-RateLimit-Remaining e interrompe o lote
  const store429 = new InMemoryBluesoftSandboxStore();
  let calls429 = 0;
  const summary429 = await runBluesoftSandboxExtraction(
    {
      provider: 'BLUESOFT_COSMOS',
      items: [
        { gtin: '7891910000197', description: 'Item 1', mode: 'GTIN' },
        { gtin: '7891000100103', description: 'Item 2', mode: 'GTIN' },
      ],
      cosmosToken: 'valid-token',
    },
    {
      store: store429,
      delayMs: 0,
      nowFn: () => fixedNow,
      fetchFn: async () => {
        calls429 += 1;
        return new Response(JSON.stringify({ message: 'Daily limit reached for IP' }), {
          status: 429,
          statusText: 'Too Many Requests',
          headers: {
            'Retry-After': '3600',
            'X-RateLimit-Remaining': '0',
          },
        });
      },
    },
  );

  assert.equal(calls429, 1);
  assert.equal(summary429.ok, false);
  assert.match(summary429.stopped_reason ?? '', /Retry-After: 3600/);
  assert.match(summary429.stopped_reason ?? '', /X-RateLimit-Remaining: 0/);
  assert.match(summary429.stopped_reason ?? '', /Daily limit reached for IP/);
  const diag429 = summary429.outcomes[0]!.http_diagnostics;
  assert.ok(diag429);
  assert.equal(diag429.retry_after, '3600');
  assert.equal(diag429.rate_limit_remaining, '0');
});

test('fonte gratuita paralela OPEN_FOOD_FACTS consulta GTIN e TEXT_SEARCH sem token e sem consumir cota Bluesoft', async () => {
  const store = new InMemoryBluesoftSandboxStore();
  const recordedRequests: Array<{ url: string; headers: Record<string, string> }> = [];
  const fixedNow = new Date('2026-05-10T15:00:00.000Z');

  const mockFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    recordedRequests.push({ url, headers: { ...hdrs } });

    if (url === 'https://world.openfoodfacts.org/api/v2/product/7891910000197.json') {
      return new Response(
        JSON.stringify({
          status: 1,
          code: '7891910000197',
          product: {
            code: '7891910000197',
            product_name: 'Açúcar Refinado União',
            brands: 'União',
            quantity: '1 kg',
            categories: 'Açúcares, Açúcar refinado',
            image_front_small_url: 'https://images.openfoodfacts.org/images/uniao.jpg',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.startsWith('https://br.openfoodfacts.org/cgi/search.pl?')) {
      return new Response(
        JSON.stringify({
          count: 12,
          products: [
            {
              code: '7891000053508',
              product_name: 'Achocolatado Nescau',
              brands: 'Nestlé',
              quantity: '400 g',
              categories: 'Bebidas, Achocolatados',
              image_front_small_url: 'https://images.openfoodfacts.org/images/nescau.jpg',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ status: 0 }), { status: 404 });
  };

  const summary = await runBluesoftSandboxExtraction(
    {
      provider: 'OPEN_FOOD_FACTS',
      items: [
        { gtin: '7891910000197', description: 'Açúcar Refinado União 1kg', mode: 'GTIN' },
        { description: 'Achocolatado Nescau', mode: 'TEXT_SEARCH' },
      ],
      maxResultsPerText: 3,
    },
    {
      store,
      fetchFn: mockFetch,
      delayMs: 0,
      nowFn: () => fixedNow,
      envSource: {}, // Sem nenhum token configurado!
    },
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.provider, 'OPEN_FOOD_FACTS');
  assert.equal(summary.api_calls_executed, 2);
  assert.equal(summary.quota_calls_consumed, 0);
  assert.equal(summary.today_api_calls_count, 0);
  assert.equal(summary.saved_records_count, 2);

  assert.equal(
    recordedRequests[0]!.url,
    'https://world.openfoodfacts.org/api/v2/product/7891910000197.json',
  );
  assert.equal(recordedRequests[0]!.headers['User-Agent'], 'RecompraCore/1.0');
  assert.equal(recordedRequests[0]!.headers['X-Cosmos-Token'], undefined);

  assert.equal(
    recordedRequests[1]!.url,
    'https://br.openfoodfacts.org/cgi/search.pl?search_terms=Achocolatado%20Nescau&search_simple=1&action=process&json=1&page_size=3',
  );

  const gtinRec = store.sandboxItems.find((r) => r.lookup_mode === 'GTIN');
  assert.ok(gtinRec);
  assert.equal(gtinRec.provider, 'OPEN_FOOD_FACTS');
  assert.equal(gtinRec.consumes_quota, false);
  assert.equal(gtinRec.description, 'Açúcar Refinado União');
  assert.equal(gtinRec.brand_name, 'União');
  assert.equal(gtinRec.net_weight, '1 kg');
  assert.equal(gtinRec.categories, 'Açúcares, Açúcar refinado');
  assert.equal(gtinRec.thumbnail, 'https://images.openfoodfacts.org/images/uniao.jpg');
});

test('createBluesoftSandboxRouter exige Bearer + RBAC super_admin, aceita OPEN_FOOD_FACTS sem token e isola todas as 4 rotas', async () => {
  const originalCatalog = [
    {
      id: 'sku_cafe',
      gtin: '7896005800010',
      descricao: 'Café Torrado 500g',
      categoria_macro: 'Bebidas',
      subcategoria: 'Cafés e Chás',
    },
  ];
  const store = new InMemoryBluesoftSandboxStore(originalCatalog);

  const mockFetch = async (input: string | URL): Promise<Response> => {
    const url = String(input);
    if (url.includes('openfoodfacts.org')) {
      return new Response(
        JSON.stringify({
          status: 1,
          code: '7891910000197',
          product: {
            code: '7891910000197',
            product_name: 'Açúcar Refinado União',
            brands: 'União',
            quantity: '1 kg',
            categories: 'Açúcares',
            image_front_small_url: 'https://images.openfoodfacts.org/uniao.jpg',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(
      JSON.stringify({
        gtin: 7896005800010,
        description: 'CAFE PILAO TRADICIONAL 500G',
        brand: { name: 'PILAO' },
        ncm: { code: '09012100', description: 'Café torrado' },
        avg_price: 21.9,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createBluesoftSandboxRouter({
      store,
      fetchFn: mockFetch,
      delayMs: 0,
      apiToken: 'test-admin-bearer-secret',
      envSource: {},
      listAdminUsers: async () => [
        { email: 'super@recompra.test', role: 'super_admin', active: true },
        { email: 'viewer@recompra.test', role: 'viewer', active: true },
      ],
    }),
  );

  await withEphemeralServer(app, async (baseUrl) => {
    // 1. Sem Bearer -> 401
    const unauth = await fetch(`${baseUrl}/api/admin/bluesoft-sandbox/catalog-candidates`);
    assert.equal(unauth.status, 401);

    // 2. Com Bearer válido mas perfil viewer -> 403
    const forbidden = await fetch(`${baseUrl}/api/admin/bluesoft-sandbox/catalog-candidates`, {
      headers: {
        Authorization: 'Bearer test-admin-bearer-secret',
        'x-admin-email': 'viewer@recompra.test',
      },
    });
    assert.equal(forbidden.status, 403);

    const adminHeaders = {
      Authorization: 'Bearer test-admin-bearer-secret',
      'x-admin-email': 'super@recompra.test',
      'Content-Type': 'application/json',
    };

    // 3. GET catalog-candidates -> 200
    const candRes = await fetch(`${baseUrl}/api/admin/bluesoft-sandbox/catalog-candidates`, {
      headers: adminHeaders,
    });
    assert.equal(candRes.status, 200);
    const candJson = (await candRes.json()) as {
      ok: boolean;
      collection: string;
      candidates: Array<{ id: string; has_ean: boolean }>;
    };
    assert.equal(candJson.ok, true);
    assert.equal(candJson.collection, BLUESOFT_SANDBOX_COLLECTION);

    // 4. POST extract Bluesoft sem token -> 400
    const missingTokenRes = await fetch(`${baseUrl}/api/admin/bluesoft-sandbox/extract`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        provider: 'BLUESOFT_COSMOS',
        items: [{ catalogId: 'sku_cafe', gtin: '7896005800010', description: 'Café', mode: 'GTIN' }],
      }),
    });
    assert.equal(missingTokenRes.status, 400);

    // 5. POST extract OPEN_FOOD_FACTS sem token -> 200 e 0 crédito Bluesoft
    const offRes = await fetch(`${baseUrl}/api/admin/bluesoft-sandbox/extract`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        provider: 'OPEN_FOOD_FACTS',
        items: [{ gtin: '7891910000197', description: 'Açúcar União', mode: 'GTIN' }],
      }),
    });
    assert.equal(offRes.status, 200);
    const offJson = (await offRes.json()) as {
      ok: boolean;
      today_api_calls_count: number;
      saved_records_count: number;
    };
    assert.equal(offJson.ok, true);
    assert.equal(offJson.saved_records_count, 1);
    assert.equal(offJson.today_api_calls_count, 0);

    // 6. POST extract Bluesoft com token -> 200 e nunca ecoa o token
    const extractRes = await fetch(`${baseUrl}/api/admin/bluesoft-sandbox/extract`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        provider: 'BLUESOFT_COSMOS',
        cosmosToken: 'cosmos-ultra-secret-xyz',
        items: [{ catalogId: 'sku_cafe', gtin: '7896005800010', description: 'Café', mode: 'GTIN' }],
      }),
    });
    assert.equal(extractRes.status, 200);
    const extractRawText = await extractRes.text();
    assert.equal(extractRawText.includes('cosmos-ultra-secret-xyz'), false);
    const extractJson = JSON.parse(extractRawText) as {
      ok: boolean;
      today_api_calls_count: number;
    };
    assert.equal(extractJson.ok, true);
    assert.equal(extractJson.today_api_calls_count, 1);

    // 7. GET items -> 2 registros (1 OFF + 1 Bluesoft)
    const itemsRes = await fetch(`${baseUrl}/api/admin/bluesoft-sandbox/items`, {
      headers: adminHeaders,
    });
    assert.equal(itemsRes.status, 200);
    const itemsJson = (await itemsRes.json()) as {
      ok: boolean;
      total: number;
      today_api_calls_count: number;
    };
    assert.equal(itemsJson.ok, true);
    assert.equal(itemsJson.total, 2);
    assert.equal(itemsJson.today_api_calls_count, 1);

    // 8. DELETE items -> limpa apenas bluesoft_cosmos_sandbox e preserva global_products_catalog
    const delRes = await fetch(`${baseUrl}/api/admin/bluesoft-sandbox/items`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean; deleted_count: number };
    assert.equal(delJson.ok, true);
    assert.equal(delJson.deleted_count, 2);
    assert.equal(store.sandboxItems.length, 0);
    assert.deepEqual(store.catalogDocs, originalCatalog);
  });
});
