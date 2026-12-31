import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import {
  createAdminMarketingInsightsRouter,
  InMemoryMarketingInsightsStore,
  MARKETING_INTEREST_CATEGORIES,
  normalizeSelectedInterestToCanonicalId,
  type MarketingOverviewPayload,
} from './marketingInsightsRoutes.ts';
import {
  createAdminPredictionAccuracyRouter,
  InMemoryPredictionAccuracyStore,
  type PredictionAccuracyOverviewPayload,
} from './predictionAccuracyRoutes.ts';
import { createAdminUserFlagsRouter } from './adminUserFlagsRoutes.ts';
import {
  EXTERNAL_API_PROVIDERS,
  pingExternalApiProvider,
} from '../services/apiTelemetryService.ts';
import { resetResilientHttpRuntimeState } from '../services/retailHttpClient.ts';

async function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test('MKT & Pushes: ranking 12 categorias, segmentação, cache 45s, RBAC super_admin e rascunhos draft-only', async () => {
  assert.equal(MARKETING_INTEREST_CATEGORIES.length, 12);
  assert.equal(normalizeSelectedInterestToCanonicalId('Vinhos'), 'vinhos_e_espumantes');
  assert.equal(normalizeSelectedInterestToCanonicalId('cafes_especiais'), 'cafes_especiais');
  assert.equal(normalizeSelectedInterestToCanonicalId('Orgânicos'), 'organicos_e_naturais');

  const store = new InMemoryMarketingInsightsStore();
  store.bundles = [
    {
      uid: 'u_ana',
      userDoc: {
        displayName: 'Ana Silva',
        email: 'ana@example.com',
        legalConsent: { accepted: true, acceptedAt: '2026-11-01T10:00:00.000Z' },
        selectedInterests: ['Vinhos', 'cafes_especiais', 'Orgânicos', 'Culinária Japonesa'],
        selectedInterestsUpdatedAt: '2026-12-08T12:00:00.000Z',
      },
      householdProfileDoc: {
        onboardingVersion: 'v6',
        adultMen: 1,
        adultWomen: 1,
        dogs: 1,
        cats: 0,
        children: 0,
        babies: 0,
        dietaryRules: ['Sem lactose'],
      },
      receiptsCount: 5,
      metricsDocs: [
        { origem: 'real_history', urgency_status: 'buy_now' },
        { origem: 'real_history', urgency_status: 'soon' },
        { origem: 'basal_v6', urgency_status: 'not_needed' },
      ],
    },
    {
      uid: 'u_bruno',
      userDoc: {
        displayName: 'Bruno Costa',
        email: 'bruno@example.com',
        legalConsent: { accepted: true },
        selectedInterests: ['vinhos_e_espumantes', 'churrasco'],
      },
      householdProfileDoc: {
        onboardingVersion: 'v6',
        adultMen: 1,
        adultWomen: 1,
        children: 2,
        babies: 1,
        dogs: 0,
        cats: 0,
      },
      receiptsCount: 2,
      metricsDocs: [{ origem: 'basal_v6', urgency_status: 'soon' }],
    },
    {
      uid: 'u_carla',
      userDoc: {
        displayName: 'Carla Dias',
        email: 'carla@example.com',
        legalConsent: { accepted: false },
      },
      householdProfileDoc: null,
      receiptsCount: 0,
      metricsDocs: [],
    },
  ];

  const apiToken = 'test-mkt-token-2026';
  let currentTimeMs = 1_765_500_000_000;
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminMarketingInsightsRouter({
      store,
      apiToken,
      cacheTtlMs: 45_000,
      nowFn: () => new Date(currentTimeMs),
      listAdminUsers: async () => [
        { email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true },
        { email: 'analyst@recompra.app', role: 'viewer', active: true },
      ],
    }),
  );

  const server = await startTestServer(app);
  try {
    // 401 sem Bearer
    const unauth = await fetch(`${server.baseUrl}/api/admin/marketing/overview`);
    assert.equal(unauth.status, 401);

    // 403 para viewer
    const forbidden = await fetch(`${server.baseUrl}/api/admin/marketing/overview`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'analyst@recompra.app',
      },
    });
    assert.equal(forbidden.status, 403);

    // 200 para super_admin
    const res1 = await fetch(`${server.baseUrl}/api/admin/marketing/overview`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'LuisCapuano@gmail.com',
      },
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as MarketingOverviewPayload;
    assert.equal(body1.ok, true);
    assert.equal(body1.cached, false);
    assert.equal(store.readCount, 1);
    assert.equal(body1.summary.total_users, 3);
    assert.equal(body1.summary.users_with_interests, 2);
    assert.equal(body1.summary.top_interest_id, 'vinhos_e_espumantes');
    assert.equal(body1.summary.top_interest_count, 2);
    assert.equal(body1.interest_ranking.length, 12);
    assert.equal(body1.extra_observed_interests.length, 1);
    assert.equal(body1.extra_observed_interests[0]?.label, 'Culinária Japonesa');
    assert.deepEqual(body1.summary.stage_counts, {
      zero_receipts: 1,
      one_to_three: 1,
      four_plus: 1,
    });
    assert.deepEqual(body1.summary.household_flags, {
      with_pets: 1,
      with_children: 1,
      with_restrictions: 1,
    });

    // Segunda chamada dentro de 45s usa cache em memória sem nova leitura
    currentTimeMs += 20_000;
    const res2 = await fetch(`${server.baseUrl}/api/admin/marketing/overview`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'LuisCapuano@gmail.com',
      },
    });
    const body2 = (await res2.json()) as MarketingOverviewPayload;
    assert.equal(body2.cached, true);
    assert.equal(store.readCount, 1);

    // POST validação rejeita título curto
    const badDraft = await fetch(`${server.baseUrl}/api/admin/marketing/campaigns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'LuisCapuano@gmail.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Oi', message: 'Curta' }),
    });
    assert.equal(badDraft.status, 400);

    // POST válido cria rascunho draft-only com alcance calculado no servidor
    const createdRes = await fetch(`${server.baseUrl}/api/admin/marketing/campaigns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'LuisCapuano@gmail.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Seleção especial de vinhos',
        message: 'Confira rótulos recomendados para quem ama vinhos e espumantes.',
        filters: {
          interest: 'vinhos_e_espumantes',
          stage: 'all',
          has_pets: true,
        },
      }),
    });
    assert.equal(createdRes.status, 201);
    const createdBody = (await createdRes.json()) as {
      ok: boolean;
      campaign: {
        id: string;
        status: string;
        delivery_mode: string;
        estimated_reach: number;
        target_uids_sample: string[];
      };
    };
    assert.equal(createdBody.ok, true);
    assert.equal(createdBody.campaign.status, 'draft');
    assert.equal(createdBody.campaign.delivery_mode, 'draft_only_no_external_dispatch');
    assert.equal(createdBody.campaign.estimated_reach, 1);
    assert.deepEqual(createdBody.campaign.target_uids_sample, ['u_ana']);

    // DELETE com ID inválido -> 400
    const badDel = await fetch(`${server.baseUrl}/api/admin/marketing/campaigns/..bad!id`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'LuisCapuano@gmail.com',
      },
    });
    assert.equal(badDel.status, 400);

    // DELETE válido remove rascunho
    const delOk = await fetch(
      `${server.baseUrl}/api/admin/marketing/campaigns/${createdBody.campaign.id}`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'X-Admin-Email': 'LuisCapuano@gmail.com',
        },
      },
    );
    assert.equal(delOk.status, 200);
  } finally {
    await server.close();
  }
});

test('Previsão & Acurácia: distribuições Motor 3.0, feedbacks, decaimento, anomalias, backtest walk-forward e cache 45s', async () => {
  const store = new InMemoryPredictionAccuracyStore();
  store.bundles = [
    {
      uid: 'u_teste_motor',
      displayName: 'Usuário Motor 3.0',
      comprasDocs: [
        { id: 'c1', data_emissao: '2026-09-01T12:00:00.000Z' },
        { id: 'c2', data_emissao: '2026-09-15T12:00:00.000Z' },
        { id: 'c3', data_emissao: '2026-09-30T12:00:00.000Z' },
        { id: 'c4', data_emissao: '2026-10-14T12:00:00.000Z' },
      ],
      expandedItemsDocs: [
        // Leite comprado a cada ~14-15 dias (4 compras -> 2 passos walk-forward com erro ~1 dia!)
        { id: 'i1', compra_id: 'c1', product_type_key: 'leites__leite_integral', produto_generico: 'Leite Integral', data_compra: '2026-09-01T12:00:00.000Z' },
        { id: 'i2', compra_id: 'c2', product_type_key: 'leites__leite_integral', produto_generico: 'Leite Integral', data_compra: '2026-09-15T12:00:00.000Z' },
        { id: 'i3', compra_id: 'c3', product_type_key: 'leites__leite_integral', produto_generico: 'Leite Integral', data_compra: '2026-09-30T12:00:00.000Z' },
        { id: 'i4', compra_id: 'c4', product_type_key: 'leites__leite_integral', produto_generico: 'Leite Integral', data_compra: '2026-10-14T12:00:00.000Z' },
      ],
      metricsDocs: [
        {
          id: 'leites__leite_integral',
          product_type_key: 'leites__leite_integral',
          produto_generico: 'Leite Integral',
          origem: 'real_history',
          urgency_status: 'buy_now',
          cycle_calculation_mode: 'burn_rate_90d',
          ciclo_medio_dias: 14,
          days_until_next_purchase: -1,
          last_unit_price: 5.99,
          purchase_count: 4,
          active_feedback_type: 'quero_comprar',
        },
        {
          id: 'hortifruti__tomate',
          product_type_key: 'hortifruti__tomate',
          produto_generico: 'Tomate',
          origem: 'real_history',
          urgency_status: 'soon',
          cycle_calculation_mode: 'calibrated',
          feedback_calibrated_cycle: true,
          active_feedback_type: 'acabou_antes',
          ciclo_medio_dias: 2, // anomalia: < 3d
          days_until_next_purchase: 1,
          last_unit_price: null, // anomalia: preço nulo em histórico real
          has_mixed_units: true, // anomalia: unidades mistas
          purchase_count: 3,
        },
        {
          id: 'despensa__azeite',
          product_type_key: 'despensa__azeite',
          produto_generico: 'Azeite de Oliva',
          origem: 'real_history',
          urgency_status: 'inactive',
          cycle_calculation_mode: 'seasonal_13m',
          ciclo_medio_dias: 210, // anomalia: > 180d
          days_until_next_purchase: -45,
          last_unit_price: 39.9,
          decayed_from_buy_now: true,
          decay_reason: 'overdue_expired',
          purchase_count: 2,
        },
        {
          id: 'limpeza__detergente',
          product_type_key: 'limpeza__detergente',
          produto_generico: 'Detergente',
          origem: 'basal_v6',
          urgency_status: 'not_needed',
          ciclo_medio_dias: 21,
          days_until_next_purchase: 12,
          last_unit_price: null, // basal_v6 sem preço NÃO é anomalia de histórico real
          purchase_count: 0,
        },
      ],
    },
  ];

  const apiToken = 'test-pred-token-2026';
  let currentTimeMs = 1_765_600_000_000;
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminPredictionAccuracyRouter({
      store,
      apiToken,
      cacheTtlMs: 45_000,
      nowFn: () => new Date(currentTimeMs),
      listAdminUsers: async () => [
        { email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true },
        { email: 'viewer@recompra.app', role: 'viewer', active: true },
      ],
    }),
  );

  const server = await startTestServer(app);
  try {
    // 401 sem Bearer & 403 para viewer
    assert.equal((await fetch(`${server.baseUrl}/api/admin/predictions/accuracy-overview`)).status, 401);
    assert.equal(
      (
        await fetch(`${server.baseUrl}/api/admin/predictions/accuracy-overview`, {
          headers: { Authorization: `Bearer ${apiToken}`, 'X-Admin-Email': 'viewer@recompra.app' },
        })
      ).status,
      403,
    );

    const res = await fetch(`${server.baseUrl}/api/admin/predictions/accuracy-overview`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'LuisCapuano@gmail.com',
      },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as PredictionAccuracyOverviewPayload;
    assert.equal(body.ok, true);
    assert.equal(body.cached, false);
    assert.equal(body.summary.total_metrics, 4);
    assert.equal(body.summary.real_history_count, 3);
    assert.equal(body.summary.basal_v6_count, 1);
    assert.equal(body.summary.feedback_reflected_count, 2);
    assert.equal(body.summary.feedback_calibrated_count, 1);
    assert.equal(body.summary.decayed_from_buy_now_count, 1);
    assert.equal(body.summary.decay_rate_pct, 50); // 1 decayed / (1 buy_now + 1 decayed)
    assert.equal(body.summary.anomalies_items_count, 2); // tomate + azeite

    const anomalyMap = new Map(body.distributions.by_anomaly_code.map((a) => [a.key, a.count]));
    assert.equal(anomalyMap.get('cycle_too_short'), 1);
    assert.equal(anomalyMap.get('cycle_too_long'), 1);
    assert.equal(anomalyMap.get('null_price_real_history'), 1);
    assert.equal(anomalyMap.get('mixed_units'), 1);

    // Walk-forward backtest sobre Leite Integral (intervalos reais: 14, 15, 14)
    assert.equal(body.backtest.evaluated_repurchases, 2);
    assert.equal(body.backtest.evaluated_items, 1);
    assert.ok(body.backtest.mae_days !== null && body.backtest.mae_days <= 1.5);
    assert.equal(body.backtest.window_hit_rate_pct, 100);

    // Cache 45s ativo na segunda chamada
    currentTimeMs += 15_000;
    const resCached = await fetch(`${server.baseUrl}/api/admin/predictions/accuracy-overview`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'LuisCapuano@gmail.com',
      },
    });
    const bodyCached = (await resCached.json()) as PredictionAccuracyOverviewPayload;
    assert.equal(bodyCached.cached, true);
    assert.equal(store.readCount, 1);
  } finally {
    await server.close();
  }
});

test('Ping Pão de Açúcar, St. Marche e Natural da Terra: usam endpoints de produção válidos sem UA de bot e retornam HTTP 200 online', async () => {
  resetResilientHttpRuntimeState();

  const pdaMeta = EXTERNAL_API_PROVIDERS.find((p) => p.id === 'paodeacucar');
  assert.ok(pdaMeta, 'Provedor paodeacucar deve existir em EXTERNAL_API_PROVIDERS');
  assert.equal(pdaMeta.ping_endpoint, 'https://api.vendas.gpa.digital/pa/search/search');

  const stMarcheMeta = EXTERNAL_API_PROVIDERS.find((p) => p.id === 'stmarche');
  assert.ok(stMarcheMeta, 'Provedor stmarche deve existir em EXTERNAL_API_PROVIDERS');
  assert.equal(
    stMarcheMeta.ping_endpoint,
    'https://www.marche.com.br/search/suggest.json?q=leite&resources%5Btype%5D=product&resources%5Blimit%5D=1',
  );

  const ndtMeta = EXTERNAL_API_PROVIDERS.find((p) => p.id === 'naturaldaterra');
  assert.ok(ndtMeta, 'Provedor naturaldaterra deve existir em EXTERNAL_API_PROVIDERS');
  assert.equal(
    ndtMeta.ping_endpoint,
    'https://www.naturaldaterra.com.br/api/catalog_system/pub/category/tree/1',
  );

  let seenUrl = '';
  let seenMethod = '';
  let seenBody = '';
  let seenUserAgent = '';
  let seenReferer = '';
  let seenOrigin = '';

  const pingPda = await pingExternalApiProvider('paodeacucar', {
    fetchFn: async (input, init) => {
      seenUrl = typeof input === 'string' ? input : input.toString();
      seenMethod = (init?.method ?? 'GET').toUpperCase();
      seenBody = typeof init?.body === 'string' ? init.body : '';
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenUserAgent = hdrs['User-Agent'] ?? hdrs['user-agent'] ?? '';
      seenReferer = hdrs.Referer ?? hdrs.referer ?? '';
      seenOrigin = hdrs.Origin ?? hdrs.origin ?? '';
      return new Response(
        JSON.stringify({ totalProducts: 1, products: [{ id: 1, name: 'Leite Integral', price: 6.49 }] }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    },
  });

  assert.equal(pingPda.ok, true);
  assert.equal(pingPda.status, 'online');
  assert.equal(pingPda.http_status, 200);
  assert.equal(seenUrl, 'https://api.vendas.gpa.digital/pa/search/search');
  assert.equal(seenMethod, 'POST');
  assert.equal(JSON.parse(seenBody).storeId, 461);
  assert.ok(seenUserAgent.includes('Mozilla/5.0'), 'Deve enviar perfil limpo de navegador');
  assert.ok(!/bot|healthcheck|recompra-core/i.test(seenUserAgent), 'Nunca deve enviar UA de bot');
  assert.equal(seenReferer, 'https://www.paodeacucar.com/');
  assert.equal(seenOrigin, 'https://www.paodeacucar.com');

  const pingStm = await pingExternalApiProvider('stmarche', {
    fetchFn: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      assert.ok(url.startsWith('https://www.marche.com.br/search/suggest.json'));
      return new Response(
        JSON.stringify({ resources: { results: { products: [{ title: 'Leite', price: '7.99' }] } } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(pingStm.ok, true);
  assert.equal(pingStm.status, 'online');

  const pingNdt = await pingExternalApiProvider('naturaldaterra', {
    fetchFn: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(url, 'https://www.naturaldaterra.com.br/api/catalog_system/pub/category/tree/1');
      assert.equal(hdrs.Referer ?? hdrs.referer, 'https://www.naturaldaterra.com.br/');
      return new Response(JSON.stringify([{ id: 1, name: 'Hortifruti' }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(pingNdt.ok, true);
  assert.equal(pingNdt.status, 'online');
});

test('PATCH /api/admin/users/:uid/flags (fail-closed super_admin) e isolamento de contas is_test na acurácia (?include_test, ?uid, ?exclude_uids)', async () => {
  const apiToken = 'test-flags-token-2026';
  const savedFlags = new Map<string, boolean>();
  const store = new InMemoryPredictionAccuracyStore();
  store.bundles = [
    {
      uid: 'u_real_1',
      displayName: 'Cliente Real 1',
      isTest: false,
      comprasDocs: [{ id: 'c1', data_emissao: '2026-10-01T12:00:00.000Z' }],
      expandedItemsDocs: [],
      metricsDocs: [
        {
          id: 'leites__leite_integral',
          product_type_key: 'leites__leite_integral',
          origem: 'real_history',
          urgency_status: 'buy_now',
          ciclo_medio_dias: 14,
          days_until_next_purchase: 0,
          last_unit_price: 6,
          purchase_count: 2,
        },
      ],
    },
    {
      uid: 'u_real_2',
      displayName: 'Cliente Real 2',
      isTest: false,
      comprasDocs: [],
      expandedItemsDocs: [],
      metricsDocs: [
        {
          id: 'limpeza__detergente',
          product_type_key: 'limpeza__detergente',
          origem: 'basal_v6',
          urgency_status: 'not_needed',
          ciclo_medio_dias: 30,
          days_until_next_purchase: 15,
          purchase_count: 0,
        },
      ],
    },
    {
      uid: 'u_qa_sandbox',
      displayName: 'Conta QA Interna',
      isTest: true,
      comprasDocs: [],
      expandedItemsDocs: [],
      metricsDocs: [
        {
          id: 'ovos__ovo_branco',
          product_type_key: 'ovos__ovo_branco',
          origem: 'real_history',
          urgency_status: 'soon',
          ciclo_medio_dias: 2, // anomalia proposital apenas na conta de teste
          days_until_next_purchase: 1,
          last_unit_price: null,
          purchase_count: 2,
        },
      ],
    },
  ];

  const app = express();
  app.use(express.json());
  const listAdminUsers = async () => [
    { email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true },
    { email: 'viewer@recompra.app', role: 'viewer', active: true },
  ];
  app.use(
    '/api/admin',
    createAdminUserFlagsRouter({
      apiToken,
      listAdminUsers,
      store: {
        async updateUserFlags({ uid, isTest, nowIso }) {
          savedFlags.set(uid, isTest);
          return { uid, is_test: isTest, updated_at: nowIso };
        },
      },
    }),
  );
  app.use(
    '/api/admin',
    createAdminPredictionAccuracyRouter({
      store,
      apiToken,
      cacheTtlMs: 45_000,
      listAdminUsers,
    }),
  );

  const server = await startTestServer(app);
  try {
    // 1. Fail-closed em PATCH /api/admin/users/:uid/flags
    assert.equal(
      (
        await fetch(`${server.baseUrl}/api/admin/users/u_qa_sandbox/flags`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_test: true }),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${server.baseUrl}/api/admin/users/u_qa_sandbox/flags`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${apiToken}`,
            'X-Admin-Email': 'viewer@recompra.app',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ is_test: true }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${server.baseUrl}/api/admin/users/u_qa_sandbox/flags`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${apiToken}`,
            'X-Admin-Email': 'LuisCapuano@gmail.com',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ is_test: 'sim' }),
        })
      ).status,
      400,
    );

    const patchOk = await fetch(`${server.baseUrl}/api/admin/users/u_qa_sandbox/flags`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'LuisCapuano@gmail.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ is_test: true }),
    });
    assert.equal(patchOk.status, 200);
    const patchBody = (await patchOk.json()) as { ok: boolean; uid: string; is_test: boolean };
    assert.equal(patchBody.ok, true);
    assert.equal(patchBody.uid, 'u_qa_sandbox');
    assert.equal(patchBody.is_test, true);
    assert.equal(savedFlags.get('u_qa_sandbox'), true);

    const adminHeaders = {
      Authorization: `Bearer ${apiToken}`,
      'X-Admin-Email': 'LuisCapuano@gmail.com',
    };

    // 2. Acurácia padrão (include_test=0) oculta conta is_test sem contaminar anomalias
    const defaultRes = await fetch(`${server.baseUrl}/api/admin/predictions/accuracy-overview`, {
      headers: adminHeaders,
    });
    assert.equal(defaultRes.status, 200);
    const defaultBody = (await defaultRes.json()) as PredictionAccuracyOverviewPayload;
    assert.equal(defaultBody.summary.include_test_accounts, false);
    assert.equal(defaultBody.summary.excluded_test_users_count, 1);
    assert.equal(defaultBody.summary.active_users_count, 2);
    assert.equal(defaultBody.summary.total_metrics, 2);
    assert.equal(defaultBody.summary.anomalies_items_count, 0);
    assert.deepEqual(
      defaultBody.users.map((u) => u.uid).sort(),
      ['u_real_1', 'u_real_2'],
    );

    // 3. ?include_test=1 inclui conta de teste (chave de cache independente)
    const withTestRes = await fetch(
      `${server.baseUrl}/api/admin/predictions/accuracy-overview?include_test=1`,
      { headers: adminHeaders },
    );
    const withTestBody = (await withTestRes.json()) as PredictionAccuracyOverviewPayload;
    assert.equal(withTestBody.summary.include_test_accounts, true);
    assert.equal(withTestBody.summary.excluded_test_users_count, 0);
    assert.equal(withTestBody.summary.active_users_count, 3);
    assert.equal(withTestBody.summary.total_metrics, 3);
    assert.equal(withTestBody.summary.anomalies_items_count, 1);
    assert.equal(withTestBody.users.find((u) => u.uid === 'u_qa_sandbox')?.is_test, true);

    // 4. ?uid= filtra um único usuário e ?exclude_uids= exclui usuários selecionados
    const singleUidRes = await fetch(
      `${server.baseUrl}/api/admin/predictions/accuracy-overview?uid=u_real_1`,
      { headers: adminHeaders },
    );
    const singleUidBody = (await singleUidRes.json()) as PredictionAccuracyOverviewPayload;
    assert.equal(singleUidBody.summary.active_users_count, 1);
    assert.equal(singleUidBody.users[0]?.uid, 'u_real_1');

    const excludeRes = await fetch(
      `${server.baseUrl}/api/admin/predictions/accuracy-overview?exclude_uids=u_real_2`,
      { headers: adminHeaders },
    );
    const excludeBody = (await excludeRes.json()) as PredictionAccuracyOverviewPayload;
    assert.equal(excludeBody.summary.active_users_count, 1);
    assert.equal(excludeBody.users[0]?.uid, 'u_real_1');
  } finally {
    await server.close();
  }
});


