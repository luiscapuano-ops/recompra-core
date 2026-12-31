import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  classifyFirestoreFailure,
  createGovernanceConsoleRouter,
  resolveDocCreatedAt,
  resolveDocUpdatedAt,
  serializeFirestoreValue,
  type ExtraCollectionDescriptor,
  type ExtraCollectionDocsPage,
  type ExtraCollectionDocsQuery,
  type GovernanceConsoleStore,
  type UsersAndListsMetrics,
} from './governanceConsole.ts';
import {
  DEFAULT_TABLE_SORT,
  inferDynamicColumnType,
  sortTableRows,
  toggleTableSort,
} from '../utils/tableSort.ts';
import { parseJsonResponseSafe } from '../utils/safeApiFetch.ts';
import { createCleanHealthHandler } from './health.ts';

async function withServer(
  router: express.Router,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function createMockStore(): GovernanceConsoleStore {
  const collections: Record<string, Array<Record<string, unknown> & { id: string }>> = {
    global_products_catalog: [
      {
        id: '7891000100103',
        gtin: '7891000100103',
        descricao: 'Leite Integral 1L',
        categoria_macro: 'Laticínios e Ovos',
        subcategoria: 'Leites',
        produto_generico: 'Leite Integral',
        product_type_key: 'leite_integral',
        product_type_label: 'Leite Integral',
        onde_guardamos_efetivo: 'Geladeira',
        created_at: '2026-01-10T08:00:00.000Z',
        updated_at: '2026-02-01T14:30:00.000Z',
      },
    ],
    supermarket_depara: [
      {
        id: 'mambo__leiteintegral',
        supermercado: 'Mambo',
        descricao_cupom: 'LEITE INT 1L',
        catalog_id: '7891000100103',
        produto_generico: 'Leite Integral',
        product_type_key: 'leite_integral',
        categoria_macro: 'Laticínios e Ovos',
        subcategoria: 'Leites',
        onde_guardamos_efetivo: 'Geladeira',
        created_at: '2026-01-11T10:00:00.000Z',
        updated_at: '2026-02-02T11:00:00.000Z',
      },
    ],
    store_sku_index: [
      {
        id: 'mambo__1001',
        network: 'mambo',
        store_sku_id: '1001',
        store_product_name: 'Leite Integral 1L',
        mapped_product_type_key: 'leite_integral',
        price: 6.49,
        regular_price: 6.49,
        in_stock: true,
        created_at: '2026-01-20T09:00:00.000Z',
        updated_at: '2026-02-03T12:00:00.000Z',
      },
    ],
    admin_users: [
      {
        id: 'luiscapuano_gmail_com',
        email: 'LuisCapuano@gmail.com',
        display_name: 'Luis',
        role: 'super_admin',
        active: true,
        updated_at: '2026-02-01T10:00:00.000Z',
      },
      {
        id: 'viewer_recompra_app',
        email: 'viewer@recompra.app',
        display_name: 'Auditor',
        role: 'viewer',
        active: true,
        updated_at: '2026-02-01T10:00:00.000Z',
      },
    ],
    'users/u1/itens_expandidos': [
      {
        id: 'exp_1',
        produto_generico: 'Leite Integral',
        product_type_key: 'leite_integral',
        categoria_macro: 'Laticínios e Ovos',
        onde_guardamos_efetivo: 'Geladeira',
        quantidade_efetiva: 2,
        unidade_efetiva: 'UN',
        created_at: '2026-01-12T08:00:00.000Z',
        updated_at: '2026-02-01T10:00:00.000Z',
      },
    ],
    'users/u1/compras': [
      {
        id: 'compra_1',
        estabelecimento: 'Mambo',
        data_emissao: '2026-01-15T18:00:00.000Z',
        valor_total: 120.5,
        itens: [{ descricaoOriginal: 'LEITE INT 1L' }],
        created_at: '2026-01-15T18:05:00.000Z',
        updated_at: '2026-01-15T18:10:00.000Z',
      },
    ],
    'users/u1/preferencias_itens': [
      {
        id: 'leite_integral',
        product_type_key: 'leite_integral',
        display_name: 'Leite da Casa',
        manual_override: true,
        created_at: '2026-01-16T09:00:00.000Z',
        updated_at: '2026-01-18T09:00:00.000Z',
      },
    ],
  };

  return {
    async discoverActiveUserIds(): Promise<string[]> {
      return ['u1'];
    },
    async listCollection(collectionPath: string) {
      return collections[collectionPath] ?? [];
    },
    async getDoc() {
      return null;
    },
    async setDoc(_collectionPath, docId, data) {
      return { ...data, id: docId };
    },
    async deleteDoc() {
      return;
    },
    async getUsersAndListsMetrics(): Promise<UsersAndListsMetrics> {
      return {
        registeredUsersTotal: 7,
        closedListsTotal: 4,
        activeListsTotal: 2,
      };
    },
    async listExtraCollections(): Promise<ExtraCollectionDescriptor[]> {
      return [
        {
          id: 'root:users',
          label: 'users',
          scope: 'root',
          collectionName: 'users',
          count: 7,
        },
        {
          id: 'user_subcollection:shopping_list',
          label: 'shopping_list',
          scope: 'user_subcollection',
          collectionName: 'shopping_list',
          count: 6,
        },
      ];
    },
    async listExtraCollectionDocs(
      params: ExtraCollectionDocsQuery,
    ): Promise<ExtraCollectionDocsPage> {
      if (params.collectionName === 'users' && params.scope === 'root') {
        return {
          docs: [
            {
              id: 'u1',
              email: 'casa@recompra.app',
              displayName: 'Família Silva',
              household_profile: {
                onboardingVersion: 'v6',
                completedAt: '2026-11-20T14:30:00.000Z',
                answers: {
                  adultMen: 1,
                  adultWomen: 1,
                  children: 2,
                  babies: 1,
                  dogs: 1,
                  cats: 0,
                  shoppingFrequency: 'A cada 15 dias',
                  kitchenUsage: 'Cozinho quase todo dia',
                  dietRule1: 'Sem lactose',
                  dietRule2: 'Integral',
                  brandPricePreference: 'Marcas favoritas',
                  beer: 0,
                },
                basalCartItems: [
                  { product_type_key: 'leites__leite_zero_lactose', adjustedCycleDays: 7, dose: 4 },
                  { product_type_key: 'fraldas__fralda_descartavel', adjustedCycleDays: 14, dose: 2 },
                ],
                elasticQuotas: { Geladeira: 10, Banheiro: 5 },
              },
              created_at: '2026-01-01T10:00:00.000Z',
              updated_at: '2026-11-20T14:30:00.000Z',
            },
          ],
          hasMore: false,
          nextCursor: null,
        };
      }
      if (params.collectionName === 'shopping_list') {
        return {
          docs: [
            {
              id: 'sess_20260201',
              uid: params.uid ?? 'u1',
              status: 'closed',
              items: [{ nome: 'Leite', preco: 6.49 }],
              created_at: '2026-02-01T10:00:00.000Z',
              updated_at: '2026-02-01T10:45:00.000Z',
            },
          ],
          hasMore: false,
          nextCursor: null,
        };
      }
      return { docs: [], hasMore: false, nextCursor: null };
    },
  };
}

test('sortTableRows ordena datas por timestamp ISO real (nunca por string DD/MM/AA) e mantém vazios ao final', () => {
  const rows = [
    { id: 'vazio', updated_at: null },
    { id: 'jan_25', updated_at: '2026-01-25T10:00:00.000Z' }, // "25/01/26"
    { id: 'fev_02', updated_at: '2026-02-02T09:00:00.000Z' }, // "02/02/26" (viria antes em string!)
    { id: 'dash', updated_at: '—' },
    { id: 'jan_05', updated_at: '2026-01-05T15:00:00.000Z' },
  ];

  const desc = sortTableRows(rows, DEFAULT_TABLE_SORT, 'date');
  assert.deepEqual(
    desc.map((r) => r.id),
    ['fev_02', 'jan_25', 'jan_05', 'vazio', 'dash'],
  );

  const asc = sortTableRows(rows, { key: 'updated_at', direction: 'asc' }, 'date');
  assert.deepEqual(
    asc.map((r) => r.id),
    ['jan_05', 'jan_25', 'fev_02', 'vazio', 'dash'],
  );
});

test('sortTableRows ordena números, texto pt-BR e booleanos corretamente com vazios no final', () => {
  const numRows = [
    { id: 'a', preco: 100 },
    { id: 'b', preco: null },
    { id: 'c', preco: 9.5 },
    { id: 'd', preco: 25.2 },
  ];
  assert.deepEqual(
    sortTableRows(numRows, { key: 'preco', direction: 'asc' }, 'number').map((r) => r.id),
    ['c', 'd', 'a', 'b'],
  );

  const textRows = [
    { id: '1', nome: 'Água' },
    { id: '2', nome: '' },
    { id: '3', nome: 'Banana' },
    { id: '4', nome: 'abacate' },
  ];
  assert.deepEqual(
    sortTableRows(textRows, { key: 'nome', direction: 'asc' }, 'text').map((r) => r.id),
    ['4', '1', '3', '2'],
  );

  const toggled = toggleTableSort(DEFAULT_TABLE_SORT, 'updated_at');
  assert.deepEqual(toggled, { key: 'updated_at', direction: 'asc' });
  assert.deepEqual(toggleTableSort(toggled, 'preco'), { key: 'preco', direction: 'asc' });

  assert.equal(inferDynamicColumnType('created_at', []), 'date');
  assert.equal(
    inferDynamicColumnType('valor', [{ valor: 10 }, { valor: 25.5 }]),
    'number',
  );
  assert.equal(
    inferDynamicColumnType('ativo', [{ ativo: true }, { ativo: false }]),
    'boolean',
  );
});

test('resolveDocCreatedAt / resolveDocUpdatedAt / serializeFirestoreValue respeitam fallback e removem chaves perigosas', () => {
  const fakeTimestamp = { toDate: () => new Date('2026-02-10T12:00:00.000Z') };
  const serialized = serializeFirestoreValue({
    nested: { when: fakeTimestamp },
    ['__proto__']: { polluted: true },
  }) as Record<string, unknown>;

  assert.equal((serialized.nested as Record<string, unknown>).when, '2026-02-10T12:00:00.000Z');
  assert.equal(Object.prototype.hasOwnProperty.call(serialized, '__proto__'), false);

  assert.equal(
    resolveDocCreatedAt({}, '2026-01-01T00:00:00.000Z'),
    '2026-01-01T00:00:00.000Z',
  );
  assert.equal(
    resolveDocUpdatedAt({ cached_at: '2026-02-01T00:00:00.000Z' }, null, ['cached_at']),
    '2026-02-01T00:00:00.000Z',
  );
});

test('GET /api/admin/governance/overview retorna KPI Usuários / Listas Fechadas e created_at/updated_at em todas as tabelas', async () => {
  const router = createGovernanceConsoleRouter({
    store: createMockStore(),
    apiToken: 'test-secret-token',
  });

  await withServer(router, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/admin/governance/overview`, {
      headers: { Authorization: 'Bearer test-secret-token' },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      kpis: Record<string, unknown>;
      datasets: Record<string, Array<Record<string, unknown>>>;
    };

    assert.equal(body.ok, true);
    assert.equal(body.kpis.registered_users_total, 7);
    assert.equal(body.kpis.closed_lists_total, 4);
    assert.equal(body.kpis.active_lists_total, 2);
    assert.equal('radar_economizar_count' in body.kpis, false);

    for (const key of [
      'catalog_master',
      'supermarket_depara',
      'itens_expandidos',
      'compras_lidas',
      'preferencias_usuario',
      'economizar_cache',
    ]) {
      const rows = body.datasets[key];
      assert.ok(Array.isArray(rows) && rows.length > 0, `dataset ${key} deve ter linhas`);
      assert.ok('created_at' in rows[0]!, `dataset ${key} deve conter created_at`);
      assert.ok('updated_at' in rows[0]!, `dataset ${key} deve conter updated_at`);
    }
  });
});

test('Endpoints de coleções extras exigem Bearer + RBAC super_admin e validam collectionName contra traversal', async () => {
  const router = createGovernanceConsoleRouter({
    store: createMockStore(),
    apiToken: 'test-secret-token',
  });

  await withServer(router, async (baseUrl) => {
    // Sem Bearer -> 401
    const unauth = await fetch(`${baseUrl}/api/admin/firestore/extra-collections`);
    assert.equal(unauth.status, 401);

    // Com Bearer mas email viewer (não super_admin) -> 403
    const forbidden = await fetch(`${baseUrl}/api/admin/firestore/extra-collections`, {
      headers: {
        Authorization: 'Bearer test-secret-token',
        'x-admin-email': 'viewer@recompra.app',
      },
    });
    assert.equal(forbidden.status, 403);

    // Com Bearer + super_admin -> 200
    const allowed = await fetch(`${baseUrl}/api/admin/firestore/extra-collections`, {
      headers: {
        Authorization: 'Bearer test-secret-token',
        'x-admin-email': 'LuisCapuano@gmail.com',
      },
    });
    assert.equal(allowed.status, 200);
    const listBody = (await allowed.json()) as {
      ok: boolean;
      collections: ExtraCollectionDescriptor[];
    };
    assert.equal(listBody.ok, true);
    assert.equal(listBody.collections.length, 2);
    assert.equal(listBody.collections[1]?.collectionName, 'shopping_list');

    // Traversal em collectionName -> 400
    const badPath = await fetch(
      `${baseUrl}/api/admin/firestore/extra-collection-docs?collectionName=../users&scope=root`,
      {
        headers: {
          Authorization: 'Bearer test-secret-token',
          'x-admin-email': 'LuisCapuano@gmail.com',
        },
      },
    );
    assert.equal(badPath.status, 400);

    // Consulta válida paginada -> 200 com created_at e updated_at
    const docsRes = await fetch(
      `${baseUrl}/api/admin/firestore/extra-collection-docs?collectionName=shopping_list&scope=user_subcollection&limit=50`,
      {
        headers: {
          Authorization: 'Bearer test-secret-token',
          'x-admin-email': 'LuisCapuano@gmail.com',
        },
      },
    );
    assert.equal(docsRes.status, 200);
    const docsBody = (await docsRes.json()) as {
      ok: boolean;
      docs: Array<Record<string, unknown>>;
    };
    assert.equal(docsBody.ok, true);
    assert.equal(docsBody.docs[0]?.id, 'sess_20260201');
    assert.equal(docsBody.docs[0]?.created_at, '2026-02-01T10:00:00.000Z');
    assert.equal(docsBody.docs[0]?.updated_at, '2026-02-01T10:45:00.000Z');
  });
});

test('GET /api/admin/governance/overview e extra-collections falham rápido com HTTP 429/408 (sem interceptação 503/504 do proxy) quando Firestore retorna RESOURCE_EXHAUSTED ou timeout', async () => {
  const quotaError = Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'), {
    code: 8,
  });

  const classifiedQuota = classifyFirestoreFailure(quotaError);
  assert.equal(classifiedQuota.status, 429);
  assert.equal(classifiedQuota.code, 'FIRESTORE_QUOTA_EXCEEDED');
  assert.match(classifiedQuota.detail, /RESOURCE_EXHAUSTED/);

  const classifiedTimeout = classifyFirestoreFailure(
    new Error('Tempo limite (8s) excedido ao consultar global_products_catalog no Firestore.'),
  );
  assert.equal(classifiedTimeout.status, 408);
  assert.equal(classifiedTimeout.code, 'FIRESTORE_TIMEOUT');

  let metricsCalled = false;
  const failingStore: GovernanceConsoleStore = {
    async discoverActiveUserIds() {
      throw quotaError;
    },
    async listCollection() {
      throw quotaError;
    },
    async getDoc() {
      throw quotaError;
    },
    async setDoc(_c, id, data) {
      return { ...data, id };
    },
    async deleteDoc() {
      return;
    },
    async getUsersAndListsMetrics() {
      metricsCalled = true;
      return { registeredUsersTotal: 0, closedListsTotal: 0, activeListsTotal: 0 };
    },
    async listExtraCollections() {
      throw quotaError;
    },
  };

  const router = createGovernanceConsoleRouter({
    store: failingStore,
    apiToken: 'test-secret-token',
  });

  await withServer(router, async (baseUrl) => {
    const overviewRes = await fetch(`${baseUrl}/api/admin/governance/overview`, {
      headers: { Authorization: 'Bearer test-secret-token' },
    });
    assert.equal(overviewRes.status, 429);
    const overviewBody = (await overviewRes.json()) as {
      ok: boolean;
      error?: { code?: string; message?: string };
    };
    assert.equal(overviewBody.ok, false);
    assert.equal(overviewBody.error?.code, 'FIRESTORE_QUOTA_EXCEEDED');
    assert.match(overviewBody.error?.message ?? '', /RESOURCE_EXHAUSTED/);
    assert.equal(metricsCalled, false, 'não deve varrer métricas de usuários quando raiz já falhou');

    const extraRes = await fetch(`${baseUrl}/api/admin/firestore/extra-collections`, {
      headers: {
        Authorization: 'Bearer test-secret-token',
        'x-admin-email': 'LuisCapuano@gmail.com',
      },
    });
    assert.equal(extraRes.status, 429);
    const extraBody = (await extraRes.json()) as {
      ok: boolean;
      error?: { code?: string; message?: string };
    };
    assert.equal(extraBody.ok, false);
    assert.equal(extraBody.error?.code, 'FIRESTORE_QUOTA_EXCEEDED');
    assert.match(extraBody.error?.message ?? '', /RESOURCE_EXHAUSTED/);
  });
});

test('GET /api/health?soft=1 retorna HTTP 200 JSON com status degraded sem acionar fallback 503 do proxy', async () => {
  const app = express();
  app.get(
    '/api/health',
    createCleanHealthHandler({
      checkFirestore: async () => ({
        ok: false,
        project_id: 'zinc-shard-226315',
        database_id: 'ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318',
        latency_ms: 12,
        message: '8 RESOURCE_EXHAUSTED: Quota exceeded.',
      }),
      getGeminiStatus: () => ({
        configured: true,
        env_var: 'GEMINI_API_KEY',
        mode: 'gemini_api',
        mode_label: 'Gemini API',
        model: 'gemini-3.5-flash-lite',
        key_suffix: '****1234',
        status_label: 'Configurado',
      }),
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Endereço inválido');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const softRes = await fetch(`${baseUrl}/api/health?soft=1`);
    assert.equal(softRes.status, 200);
    const softBody = (await softRes.json()) as {
      ok: boolean;
      status: string;
      firestore: { ok: boolean; message: string };
    };
    assert.equal(softBody.ok, false);
    assert.equal(softBody.status, 'degraded');
    assert.match(softBody.firestore.message, /RESOURCE_EXHAUSTED/);

    const strictRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(strictRes.status, 503);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('parseJsonResponseSafe valida Content-Type JSON, bloqueia <!doctype html> sem SyntaxError e preserva payload JSON 503', async () => {
  const htmlResponse = new Response('<!doctype html><html><body>SPA</body></html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
  const htmlParsed = await parseJsonResponseSafe<{ ok: boolean }>(
    htmlResponse,
    '/api/admin/governance/overview',
  );
  assert.equal(htmlParsed.ok, false);
  assert.equal(htmlParsed.isHtmlFallback, true);
  assert.match(htmlParsed.errorMessage, /HTML em vez de JSON/);

  const notFoundJson = new Response(
    JSON.stringify({ ok: false, error: 'API route not found', path: '/api/inexistente' }),
    {
      status: 404,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    },
  );
  const notFoundParsed = await parseJsonResponseSafe<Record<string, unknown>>(
    notFoundJson,
    '/api/inexistente',
  );
  assert.equal(notFoundParsed.ok, false);
  assert.equal(notFoundParsed.isHtmlFallback, false);
  assert.match(notFoundParsed.errorMessage, /Erro HTTP 404: API route not found/);

  const degradedHealth = new Response(
    JSON.stringify({
      ok: false,
      status: 'degraded',
      firestore: { ok: false, message: '8 RESOURCE_EXHAUSTED: Quota exceeded.' },
    }),
    {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    },
  );
  const healthParsed = await parseJsonResponseSafe<{
    ok: boolean;
    firestore: { ok: boolean; message: string };
  }>(degradedHealth, '/api/health');
  assert.equal(healthParsed.ok, false);
  assert.equal(healthParsed.isHtmlFallback, false);
  assert.equal(healthParsed.data?.firestore.ok, false);
  assert.match(healthParsed.data?.firestore.message ?? '', /RESOURCE_EXHAUSTED/);
});

test('Aba 8. users (GET /api/admin/firestore/extra-collection-docs?collectionName=users&scope=root) enriquece resumo do Diagnóstico Basal v6', async () => {
  const token = 'test-super-admin-token-basal-v6';
  const router = createGovernanceConsoleRouter({
    apiToken: token,
    store: createMockStore(),
  });

  await withServer(router, async (baseUrl) => {
    const res = await fetch(
      `${baseUrl}/api/admin/firestore/extra-collection-docs?collectionName=users&scope=root&limit=50`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'x-admin-email': 'LuisCapuano@gmail.com',
        },
      },
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      docs: Array<{
        id: string;
        household_profile_v6_summary?: {
          onboarding_version: string;
          composition: {
            adultMen: number;
            adultWomen: number;
            children: number;
            babies: number;
            dogs: number;
            cats: number;
            label: string;
          };
          shopping_frequency: string;
          kitchen_usage: string;
          dietary_rules: string[];
          brand_price_preference: string;
          basal_cart_count: number;
          zero_blocked_dimensions: string[];
        };
      }>;
    };

    assert.equal(body.ok, true);
    assert.equal(body.docs.length, 1);
    const summary = body.docs[0]?.household_profile_v6_summary;
    assert.ok(summary, 'Usuário com household_profile v6 deve retornar household_profile_v6_summary');
    assert.equal(summary.onboarding_version, 'v6');
    assert.equal(summary.composition.adultMen, 1);
    assert.equal(summary.composition.adultWomen, 1);
    assert.equal(summary.composition.children, 2);
    assert.equal(summary.composition.babies, 1);
    assert.equal(summary.composition.dogs, 1);
    assert.equal(summary.composition.cats, 0);
    assert.equal(summary.shopping_frequency, 'A cada 15 dias');
    assert.equal(summary.kitchen_usage, 'Cozinho quase todo dia');
    assert.deepEqual(summary.dietary_rules, ['Sem lactose', 'Integral']);
    assert.equal(summary.brand_price_preference, 'Marcas favoritas');
    assert.equal(summary.basal_cart_count, 2);
    assert.deepEqual(summary.zero_blocked_dimensions, ['Gatos', 'Cerveja']);
  });
});

test('GET /api/admin/governance/overview calcula bloco analytics completo (funil XML vs QR, classificação IA/Manual/Pendente, pesáveis N/A, cobertura 4 redes e fila pipeline_jobs)', async () => {
  const analyticsCollections: Record<string, Array<Record<string, unknown> & { id: string }>> = {
    global_products_catalog: [
      {
        // 1. Industrializado pronto (IA + EAN SEFAZ + Foto)
        id: '7891000100103',
        gtin: '7891000100103',
        gtin_source: 'sefaz',
        image_url: 'https://cdn.example.com/leite.jpg',
        descricao: 'Leite Integral 1L',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite Integral',
        product_type_key: 'leites__leite_integral',
        product_type_label: 'Leite Integral',
        onde_guardamos_efetivo: 'Geladeira',
        price_basis: 'PER_VOLUME',
        manual_override: false,
      },
      {
        // 2. Industrializado com Curadoria Manual + EAN Loja (sem foto)
        id: '7891000200209',
        gtin: '7891000200209',
        gtin_source: 'store_lookup',
        descricao: 'Limpador Multiuso 500ml',
        categoria_macro: 'Limpeza e lavanderia',
        subcategoria: 'Multiuso',
        produto_generico: 'Limpador Multiuso',
        product_type_key: 'multiuso__limpador_multiuso',
        product_type_label: 'Limpador Multiuso',
        onde_guardamos_efetivo: 'Área de serviço',
        price_basis: 'PER_VOLUME',
        manual_override: true,
      },
      {
        // 3. Industrializado sem EAN e pendente de revisão
        id: 'sku_pendente_1',
        descricao: 'ITEM SEM EAN CUPOM',
        categoria_macro: 'Outros',
        subcategoria: '',
        produto_generico: '',
        product_type_key: '',
        onde_guardamos_efetivo: '',
        price_basis: 'PER_PACK',
        manual_override: false,
        needs_curation: true,
      },
      {
        // 4. Pesável PER_WEIGHT com taxonomia válida (EAN N/A)
        id: 'sku_pesavel_banana',
        descricao: 'Banana Prata',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        produto_generico: 'Banana',
        product_type_key: 'frutas__banana',
        product_type_label: 'Banana',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
        price_basis: 'PER_WEIGHT',
        ean_lookup_status: 'not_applicable',
        manual_override: false,
      },
    ],
    product_taxonomy: [
      {
        id: 'leites__leite_integral',
        product_type_key: 'leites__leite_integral',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite Integral',
        onde_guardamos_efetivo: 'Geladeira',
        active: true,
        default_basal_days: 7,
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
        mapped_store_categories: {
          mambo: ['Laticínios > Leites'],
          pao_de_acucar: ['Frios e Laticínios > Leite'],
          st_marche: ['Laticínios > Leites'],
          natural_da_terra: ['Laticínios > Leites'],
        },
      },
      {
        id: 'frutas__banana',
        product_type_key: 'frutas__banana',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        produto_generico: 'Banana',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
        active: true,
        default_basal_days: 5,
        dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
        mapped_store_categories: {
          mambo: ['Hortifruti > Frutas'],
          natural_da_terra: ['Frutas Frescas'],
        },
      },
      {
        id: 'legado_inativo',
        product_type_key: 'legado__inativo',
        categoria_macro: 'Despensa e mercearia',
        onde_guardamos_efetivo: 'Despensa/Armário',
        active: false,
      },
    ],
    pipeline_jobs: [
      {
        id: 'job_pending_1',
        uid: 'u1',
        status: 'pending',
        trigger: 'ingest_purchase',
        updated_at: '2026-12-09T10:00:00.000Z',
      },
      {
        id: 'job_done_1',
        uid: 'u1',
        status: 'completed',
        trigger: 'curation_update',
        completed_at: '2026-12-09T09:30:00.000Z',
        updated_at: '2026-12-09T09:30:00.000Z',
      },
      {
        id: 'job_failed_1',
        uid: 'u2',
        status: 'failed',
        trigger: 'ingest_purchase',
        updated_at: '2026-12-09T09:00:00.000Z',
      },
    ],
    users: [
      {
        id: 'u1',
        household_profile: {
          onboardingVersion: 'v6',
          answers: { adultMen: 1, adultWomen: 1, children: 0, babies: 0, dogs: 0, cats: 0 },
        },
      },
    ],
    admin_users: [
      {
        id: 'luiscapuano_gmail_com',
        email: 'LuisCapuano@gmail.com',
        role: 'super_admin',
        active: true,
      },
    ],
    'users/u1/compras': [
      {
        id: 'nf_xml_1',
        estabelecimento: 'Mambo',
        core_ingestion_source: 'gmail_xml',
        itens: [{ descricaoOriginal: 'LEITE INTEGRAL' }],
      },
      {
        id: 'nf_qr_1',
        estabelecimento: 'Pão de Açúcar',
        core_ingestion_source: 'mobile_qrcode_nfce',
        itens: [{ descricaoOriginal: 'BANANA PRATA' }],
      },
    ],
    'users/u1/itens_expandidos': [
      {
        id: 'nf_xml_1__0',
        categoria_macro: 'Frios e laticínios',
        onde_guardamos_efetivo: 'Geladeira',
        product_type_key: 'leites__leite_integral',
      },
      {
        id: 'nf_qr_1__0',
        categoria_macro: 'Hortifrúti',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
        product_type_key: 'frutas__banana',
      },
    ],
    'users/u1/metricas_previsoes': [
      { id: 'leites__leite_integral', product_type_key: 'leites__leite_integral' },
      { id: 'frutas__banana', product_type_key: 'frutas__banana' },
    ],
    'users/u1/preferencias_itens': [],
    market_price_cache: [],
    supermarket_depara: [],
    audit_shopping_sessions: [],
  };

  const analyticsStore: GovernanceConsoleStore = {
    async discoverActiveUserIds() {
      return ['u1'];
    },
    async listCollection(path: string) {
      return analyticsCollections[path] ?? [];
    },
    async getDoc(col: string, id: string) {
      if (col === 'config' && id === 'pipeline_automation') {
        return {
          id: 'pipeline_automation',
          daily_auto_enabled: true,
          daily_run_hour_brt: 4,
          last_daily_run_date: '2026-12-09',
          last_daily_run_at: '2026-12-09T07:00:00.000Z',
          last_nfe_realtime_at: '2026-12-09T10:15:00.000Z',
        };
      }
      return null;
    },
    async setDoc(_c, id, data) {
      return { ...data, id };
    },
    async deleteDoc() {
      return;
    },
    async getUsersAndListsMetrics() {
      return { registeredUsersTotal: 3, closedListsTotal: 2, activeListsTotal: 1 };
    },
  };

  const router = createGovernanceConsoleRouter({
    store: analyticsStore,
    apiToken: 'analytics-token',
  });

  await withServer(router, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/admin/governance/overview`, {
      headers: { Authorization: 'Bearer analytics-token' },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      analytics: {
        funnel: {
          active_users: number;
          registered_users: number;
          basal_v6_users: number;
          receipts_total: number;
          receipts_xml: number;
          receipts_qr: number;
          expanded_items_total: number;
          unique_skus_total: number;
          ready_skus_total: number;
          ready_including_weighables_total: number;
          eligible_packaged_skus_total: number;
          predictions_total: number;
        };
        classification_breakdown: {
          ai_classified: number;
          manual_override: number;
          pending_review: number;
          total: number;
        };
        commercial_breakdown: {
          ean_and_photo: number;
          ean_only: number;
          missing_ean_industrial: number;
          weighable_na: number;
          ean_source_sefaz: number;
          ean_source_store_lookup: number;
        };
        taxonomy_125: {
          total_active_nodes: number;
          nodes_with_dimensional: number;
          nodes_with_basal_days: number;
          nodes_mapped_any_network: number;
          nodes_mapped_all_4_networks: number;
          by_macro: Array<{ categoria_macro: string; active_nodes: number; sku_count: number; imported_items_count: number }>;
          by_network: Array<{ id: string; mapped_nodes: number; mapped_percent: number }>;
        };
        operations_pulse: {
          zero_touch_queue: {
            total_jobs: number;
            pending: number;
            completed: number;
            failed: number;
            last_completed_at: string | null;
          };
          daily_pipeline: {
            daily_auto_enabled: boolean;
            daily_run_hour_brt: number;
            last_daily_run_at: string | null;
          };
        };
      };
    };

    assert.equal(body.ok, true);
    assert.equal(body.analytics.funnel.active_users, 1);
    assert.equal(body.analytics.funnel.registered_users, 3);
    assert.equal(body.analytics.funnel.basal_v6_users, 1);
    assert.equal(body.analytics.funnel.receipts_total, 2);
    assert.equal(body.analytics.funnel.receipts_xml, 1);
    assert.equal(body.analytics.funnel.receipts_qr, 1);
    assert.equal(body.analytics.funnel.expanded_items_total, 2);
    assert.equal(body.analytics.funnel.unique_skus_total, 4);
    assert.equal(body.analytics.funnel.eligible_packaged_skus_total, 3);
    assert.equal(body.analytics.funnel.ready_skus_total, 1);
    assert.equal(body.analytics.funnel.ready_including_weighables_total, 2);
    assert.equal(body.analytics.funnel.predictions_total, 2);

    // Partição 100% da classificação
    assert.equal(body.analytics.classification_breakdown.ai_classified, 2);
    assert.equal(body.analytics.classification_breakdown.manual_override, 1);
    assert.equal(body.analytics.classification_breakdown.pending_review, 1);
    assert.equal(body.analytics.classification_breakdown.total, 4);

    // Cobertura comercial separando pesáveis (PER_WEIGHT)
    assert.equal(body.analytics.commercial_breakdown.ean_and_photo, 1);
    assert.equal(body.analytics.commercial_breakdown.ean_only, 1);
    assert.equal(body.analytics.commercial_breakdown.missing_ean_industrial, 1);
    assert.equal(body.analytics.commercial_breakdown.weighable_na, 1);
    assert.equal(body.analytics.commercial_breakdown.ean_source_sefaz, 1);
    assert.equal(body.analytics.commercial_breakdown.ean_source_store_lookup, 1);

    // Taxonomia ativa (ignora inativos) e cobertura nas 4 redes
    assert.equal(body.analytics.taxonomy_125.total_active_nodes, 2);
    assert.equal(body.analytics.taxonomy_125.nodes_with_dimensional, 2);
    assert.equal(body.analytics.taxonomy_125.nodes_with_basal_days, 2);
    assert.equal(body.analytics.taxonomy_125.nodes_mapped_any_network, 2);
    assert.equal(body.analytics.taxonomy_125.nodes_mapped_all_4_networks, 1);

    const mamboNet = body.analytics.taxonomy_125.by_network.find((n) => n.id === 'mambo');
    const pdaNet = body.analytics.taxonomy_125.by_network.find((n) => n.id === 'pao_de_acucar');
    assert.equal(mamboNet?.mapped_nodes, 2);
    assert.equal(mamboNet?.mapped_percent, 100);
    assert.equal(pdaNet?.mapped_nodes, 1);
    assert.equal(pdaNet?.mapped_percent, 50);

    const friosMacro = body.analytics.taxonomy_125.by_macro.find(
      (m) => m.categoria_macro === 'Frios e laticínios',
    );
    assert.equal(friosMacro?.active_nodes, 1);
    assert.equal(friosMacro?.sku_count, 1);
    assert.equal(friosMacro?.imported_items_count, 1);

    // Pulso Zero-Touch e Rotina 04:00 BRT
    assert.equal(body.analytics.operations_pulse.zero_touch_queue.total_jobs, 3);
    assert.equal(body.analytics.operations_pulse.zero_touch_queue.pending, 1);
    assert.equal(body.analytics.operations_pulse.zero_touch_queue.completed, 1);
    assert.equal(body.analytics.operations_pulse.zero_touch_queue.failed, 1);
    assert.equal(
      body.analytics.operations_pulse.zero_touch_queue.last_completed_at,
      '2026-12-09T09:30:00.000Z',
    );
    assert.equal(body.analytics.operations_pulse.daily_pipeline.daily_auto_enabled, true);
    assert.equal(body.analytics.operations_pulse.daily_pipeline.daily_run_hour_brt, 4);
    assert.equal(
      body.analytics.operations_pulse.daily_pipeline.last_daily_run_at,
      '2026-12-09T07:00:00.000Z',
    );
  });
});

test('GET /api/admin/governance/overview aplica TTL de 36h, usa freshByNetwork exato do servidor e expõe regular/promo/loyalty na tabela de cache', async () => {
  const now = Date.now();
  const twentyHoursAgoIso = new Date(now - 20 * 3600 * 1000).toISOString();
  const fortyHoursAgoIso = new Date(now - 40 * 3600 * 1000).toISOString();
  const oneHourAgoIso = new Date(now - 1 * 3600 * 1000).toISOString();

  const baseStore = createMockStore();
  let receivedCutoffIso: string | undefined;
  const customStore: GovernanceConsoleStore = {
    ...baseStore,
    async listCollection(collectionPath, limit) {
      if (collectionPath === 'store_sku_index') {
        return [
          {
            id: 'paodeacucar__101',
            network: 'paodeacucar',
            store_sku_id: '101',
            store_product_name: 'Azeite 500ml',
            price: 44.9,
            regular_price: 54.9,
            promo_price: 44.9,
            loyalty_price: 39.9,
            in_stock: true,
            updated_at: twentyHoursAgoIso,
            last_seen_at: twentyHoursAgoIso,
          },
          {
            id: 'paodeacucar__102',
            network: 'paodeacucar',
            store_sku_id: '102',
            store_product_name: 'Arroz 5kg',
            price: 29.9,
            regular_price: 29.9,
            in_stock: true,
            updated_at: fortyHoursAgoIso,
            last_seen_at: fortyHoursAgoIso,
          },
        ];
      }
      return baseStore.listCollection(collectionPath, limit);
    },
    async getStoreSkuIndexStats(freshCutoffIso?: string) {
      receivedCutoffIso = freshCutoffIso;
      return {
        total: 14273,
        byNetwork: {
          'Pão de Açúcar': 14273,
          Mambo: 6433,
          'St. Marche': 6247,
          'Natural da Terra': 4880,
        },
        freshByNetwork: {
          'Pão de Açúcar': 14273,
          Mambo: 6000,
          'St. Marche': 5800,
          'Natural da Terra': 4500,
        },
        lastUpdatedByNetwork: {
          'Pão de Açúcar': oneHourAgoIso,
          Mambo: oneHourAgoIso,
          'St. Marche': oneHourAgoIso,
          'Natural da Terra': oneHourAgoIso,
        },
      };
    },
  };

  const router = createGovernanceConsoleRouter({
    store: customStore,
    apiToken: 'test-secret-token',
  });

  await withServer(router, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/admin/governance/overview`, {
      headers: { Authorization: 'Bearer test-secret-token' },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      networks: Array<{
        id: string;
        cached_items: number;
        fresh_items: number;
        stale_items: number;
        last_updated_at: string | null;
        status: string;
      }>;
      datasets: { economizar_cache: Array<Record<string, unknown>> };
    };

    assert.equal(body.ok, true);
    assert.ok(receivedCutoffIso, 'deve repassar cutoff de 36h para getStoreSkuIndexStats');
    const cutoffDeltaHours = (Date.now() - Date.parse(receivedCutoffIso!)) / (3600 * 1000);
    assert.ok(cutoffDeltaHours > 35.5 && cutoffDeltaHours < 36.5);

    const pdaNet = body.networks.find((n) => n.id === 'pao_de_acucar');
    assert.equal(pdaNet?.cached_items, 14273);
    assert.equal(pdaNet?.fresh_items, 14273);
    assert.equal(pdaNet?.stale_items, 0);
    assert.equal(pdaNet?.last_updated_at, oneHourAgoIso);
    assert.equal(pdaNet?.status, 'saudavel');

    const mamboNet = body.networks.find((n) => n.id === 'mambo');
    assert.equal(mamboNet?.cached_items, 6433);
    assert.equal(mamboNet?.fresh_items, 6000);
    assert.equal(mamboNet?.stale_items, 433);

    const rowFresh = body.datasets.economizar_cache.find((r) => r.id === 'paodeacucar__101');
    const rowStale = body.datasets.economizar_cache.find((r) => r.id === 'paodeacucar__102');
    assert.equal(rowFresh?.status_cache, 'Fresco');
    assert.equal(rowFresh?.regular_price, 54.9);
    assert.equal(rowFresh?.promo_price, 44.9);
    assert.equal(rowFresh?.loyalty_price, 39.9);
    assert.equal(rowFresh?.desconto_percent, 18.2);
    assert.equal(rowStale?.status_cache, 'Expirado');
  });
});





