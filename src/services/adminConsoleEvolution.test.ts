import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  buildIntegrationsHealthReport,
  flushApiTelemetryNow,
  InMemoryApiTelemetryStore,
  pingExternalApiProvider,
  recordExternalApiCall,
  sanitizeTelemetryErrorMessage,
  setApiTelemetryStoreForTests,
} from './apiTelemetryService.ts';
import { createAdminIntegrationsHealthRouter } from '../functions/integrationsHealthRoutes.ts';
import { createCoreHttpRouter } from '../functions/http.ts';
import { InMemoryZeroTouchQueueStore } from './zeroTouchQueueService.ts';
import {
  createAdminUserAppMirrorRouter,
  InMemoryUserAppMirrorStore,
} from '../functions/userAppMirrorRoutes.ts';
import {
  isBasalNodeBlockedByZeroRating,
  parseHouseholdBasalProfile,
} from './householdBasalProfileService.ts';
import {
  buildMobileCommercialRulesPayload,
  loadHydratedTaxonomyCommercialNodes,
  suggestTaxonomyNodeMetadata,
  type ProductTaxonomyNodeDoc,
  type ProductTaxonomyStore,
} from './taxonomyCommercialEnricher.ts';
import { createAdminTaxonomyCommercialRouter } from '../functions/taxonomyCommercialRoutes.ts';

class SimpleInMemoryTaxonomyStore implements ProductTaxonomyStore {
  readonly docs = new Map<string, ProductTaxonomyNodeDoc>();

  async listTaxonomyNodes(): Promise<ProductTaxonomyNodeDoc[]> {
    return Array.from(this.docs.values());
  }

  async getTaxonomyNode(docId: string): Promise<ProductTaxonomyNodeDoc | null> {
    return this.docs.get(docId) ?? null;
  }

  async saveTaxonomyNode(docId: string, data: Record<string, unknown>): Promise<void> {
    const prev = this.docs.get(docId);
    const merged = {
      ...(prev ?? {}),
      ...data,
      id: docId,
    } as ProductTaxonomyNodeDoc;
    this.docs.set(docId, merged);
  }

  async listCatalogSummary(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return [];
  }
}

async function startTestApp(routerPath: string, router: express.Router): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = express();
  app.use(express.json());
  app.use(routerPath, router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

// ============================================================================
// ONDA 1 — Telemetria Agregada de APIs Externas, RBAC e Ping Seguro
// ============================================================================

test('Onda 1: sanitiza segredos e PII em erros de telemetria e agrega métricas no store', async () => {
  const sanitized = sanitizeTelemetryErrorMessage(
    'Falha Authorization: Bearer secret_token_12345 token=abc999 email usuario@exemplo.com AIzaSyAbCdEfGhIjKlMnOpQr',
  );
  assert.ok(!sanitized.includes('secret_token_12345'));
  assert.ok(!sanitized.includes('abc999'));
  assert.ok(!sanitized.includes('usuario@exemplo.com'));
  assert.ok(!sanitized.includes('AIzaSyAbCdEfGhIjKlMnOpQr'));
  assert.ok(sanitized.includes('[REDACTED]'));

  const store = new InMemoryApiTelemetryStore();
  setApiTelemetryStoreForTests(store);
  try {
    const now = new Date();
    recordExternalApiCall({
      provider: 'infosimples',
      operation: 'fetch_sefaz_sp_nfce',
      ok: true,
      httpStatus: 200,
      latencyMs: 620,
      billableUnits: 1,
      at: now,
    });
    recordExternalApiCall({
      provider: 'infosimples',
      operation: 'fetch_sefaz_sp_nfce',
      ok: false,
      httpStatus: 503,
      latencyMs: 1100,
      billableUnits: 0,
      errorCode: 'HTTP_503',
      errorMessage: 'Serviço indisponível com token=segredo_nao_vazar',
      at: now,
    });
    recordExternalApiCall({
      provider: 'gemini_ai',
      operation: 'semantic_verify',
      ok: true,
      httpStatus: 200,
      latencyMs: 310,
      billableUnits: 1,
      at: now,
    });

    const flushedCount = await flushApiTelemetryNow(store);
    assert.equal(flushedCount, 2);

    const report1 = await buildIntegrationsHealthReport({
      force: true,
      store,
      envSource: {
        INFOSIMPLES_TOKEN: 'configured-token',
        GEMINI_API_KEY: 'configured-gemini',
      },
    });
    assert.equal(report1.ok, true);
    assert.equal(report1.cached, false);
    assert.equal(report1.providers.length, 10);
    assert.equal(report1.summary.infosimples_month_credits_used, 1);
    assert.equal(report1.summary.gemini_today_calls, 1);
    assert.equal(report1.summary.calls_today_total, 3);
    assert.equal(report1.summary.errors_today_total, 1);

    const infosimplesCard = report1.providers.find((p) => p.id === 'infosimples');
    assert.ok(infosimplesCard);
    assert.equal(infosimplesCard.today.calls_total, 2);
    assert.equal(infosimplesCard.today.calls_ok, 1);
    assert.equal(infosimplesCard.today.billable_calls, 1);
    assert.ok(
      infosimplesCard.recent_errors[0]?.message &&
        !infosimplesCard.recent_errors[0].message.includes('segredo_nao_vazar'),
    );

    const report2 = await buildIntegrationsHealthReport({
      force: false,
      store,
      envSource: { INFOSIMPLES_TOKEN: 'configured-token' },
    });
    assert.equal(report2.cached, true);
  } finally {
    setApiTelemetryStoreForTests(null);
  }
});

test('Onda 1: ping da Infosimples valida configuração e conectividade sem disparar consulta paga', async () => {
  let calledFetch = false;
  let calledMethod = '';
  const fakeFetch: typeof fetch = async (_url, init) => {
    calledFetch = true;
    calledMethod = String(init?.method ?? 'GET');
    return new Response(null, { status: 405 });
  };

  const unconfigured = await pingExternalApiProvider('infosimples', {
    envSource: {},
    fetchFn: fakeFetch,
  });
  assert.equal(unconfigured.status, 'not_configured');
  assert.equal(calledFetch, false);

  const configured = await pingExternalApiProvider('infosimples', {
    envSource: { INFOSIMPLES_TOKEN: 'token-presente' },
    fetchFn: fakeFetch,
  });
  assert.equal(calledFetch, true);
  assert.notEqual(calledMethod, 'POST');
  assert.equal(configured.ok, true);
  assert.equal(configured.status, 'online');
});

test('Onda 1: rotas /api/admin/integrations/health e /ping/:provider exigem Bearer + super_admin', async () => {
  const store = new InMemoryApiTelemetryStore();
  const router = createAdminIntegrationsHealthRouter({
    telemetryStore: store,
    apiToken: 'admin-secret-token',
    envSource: { INFOSIMPLES_TOKEN: 'ok' },
    listAdminUsers: async () => [
      { email: 'super@recompra.local', role: 'super_admin', active: true },
      { email: 'viewer@recompra.local', role: 'viewer', active: true },
    ],
    fetchFn: async () => new Response(null, { status: 200 }),
  });

  const { baseUrl, close } = await startTestApp('/api/admin', router);
  try {
    const res401 = await fetch(`${baseUrl}/api/admin/integrations/health`);
    assert.equal(res401.status, 401);

    const res403 = await fetch(`${baseUrl}/api/admin/integrations/health`, {
      headers: {
        Authorization: 'Bearer admin-secret-token',
        'X-Admin-Email': 'viewer@recompra.local',
      },
    });
    assert.equal(res403.status, 403);

    const res200 = await fetch(`${baseUrl}/api/admin/integrations/health?force=1`, {
      headers: {
        Authorization: 'Bearer admin-secret-token',
        'X-Admin-Email': 'super@recompra.local',
      },
    });
    assert.equal(res200.status, 200);
    const body = (await res200.json()) as { ok: boolean; providers: unknown[] };
    assert.equal(body.ok, true);
    assert.equal(body.providers.length, 10);

    const resBad = await fetch(`${baseUrl}/api/admin/integrations/ping/inexistente`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-secret-token',
        'X-Admin-Email': 'super@recompra.local',
      },
    });
    assert.equal(resBad.status, 400);

    const resPing = await fetch(`${baseUrl}/api/admin/integrations/ping/open_food_facts`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-secret-token',
        'X-Admin-Email': 'super@recompra.local',
      },
    });
    assert.equal(resPing.status, 200);
    const pingBody = (await resPing.json()) as { ok: boolean; ping: { ok: boolean; provider: string } };
    assert.equal(pingBody.ok, true);
    assert.equal(pingBody.ping.provider, 'open_food_facts');
  } finally {
    await close();
  }
});

// ============================================================================
// ONDA 1 (Parte B) — Sinalização Mobile -> Core (POST /api/core/user-signal)
// ============================================================================

test('Onda 1: POST /api/core/user-signal valida Firebase JWT uid === body.uid e coalesce jobs com debounce', async () => {
  const queueStore = new InMemoryZeroTouchQueueStore();
  const router = createCoreHttpRouter({
    apiToken: 'core-admin-token',
    getZeroTouchQueueStore: () => queueStore,
    verifyFirebaseIdToken: async (token) => {
      if (token === 'jwt-user-alpha') return { uid: 'user_alpha' };
      return null;
    },
  });

  const { baseUrl, close } = await startTestApp('/api/core', router);
  try {
    const r401 = await fetch(`${baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: 'user_alpha', event: 'feedback_recorded' }),
    });
    assert.equal(r401.status, 401);

    const r403 = await fetch(`${baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer jwt-user-alpha',
      },
      body: JSON.stringify({ uid: 'user_beta', event: 'feedback_recorded' }),
    });
    assert.equal(r403.status, 403);

    const r1 = await fetch(`${baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer jwt-user-alpha',
      },
      body: JSON.stringify({
        uid: 'user_alpha',
        event: 'feedback_recorded',
        debounce_ms: 30_000,
      }),
    });
    assert.equal(r1.status, 202);
    const body1 = (await r1.json()) as {
      ok: boolean;
      data: { job_id: string; needs_session_feedback: boolean; batch_signal_count: number };
    };
    assert.equal(body1.ok, true);
    assert.equal(body1.data.needs_session_feedback, false);

    const r2 = await fetch(`${baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer jwt-user-alpha',
      },
      body: JSON.stringify({
        uid: 'user_alpha',
        event: 'shopping_session_closed',
        debounce_ms: 30_000,
      }),
    });
    assert.equal(r2.status, 202);
    const body2 = (await r2.json()) as {
      ok: boolean;
      data: { job_id: string; needs_session_feedback: boolean; batch_signal_count: number };
    };
    assert.equal(body2.data.job_id, body1.data.job_id);
    assert.equal(body2.data.needs_session_feedback, true);
    assert.equal(body2.data.batch_signal_count, 2);
  } finally {
    await close();
  }
});

// ============================================================================
// ONDA 2 — Usuários & Simulador do App (Espelho Somente Leitura + Cache 45s)
// ============================================================================

test('Onda 2: GET /api/admin/users/:uid/app-mirror é estritamente somente leitura, respeita RBAC e cache 45s', async () => {
  const store = new InMemoryUserAppMirrorStore({
    directory: [
      {
        uid: 'uid_demo_01',
        display_name: 'Morador Exemplo',
        email: 'morador@exemplo.local',
        legal_consent_accepted: true,
        updated_at: '2026-04-10T10:00:00.000Z',
      },
    ],
    snapshots: {
      uid_demo_01: {
        userDoc: {
          id: 'uid_demo_01',
          displayName: 'Morador Exemplo',
          email: 'morador@exemplo.local',
          legalConsentAccepted: true,
        },
        householdProfileDoc: {
          schema_version: 'v6',
          adults: 2,
          children: 1,
          babies: 0,
          dogs: 0,
          cats: 0,
          shoppingFrequency: 'Semanal',
          kitchenUsage: 'Cozinho quase todo dia',
          breakfast: 3,
          coffee: 2,
          beer: 0,
          wine: 0,
        },
        metricsDocs: [
          {
            id: 'cat_item_urgente',
            product_type_key: 'cat_item_urgente',
            display_name: 'Item Teste Urgente',
            categoria_macro: 'Frios e laticínios',
            subcategoria: 'Subcategoria A',
            onde_guardamos_efetivo: 'Geladeira',
            urgency_status: 'buy_now',
            days_until_next: -1,
            cycle_days: 7,
            total_purchases: 4,
            prediction_origin: 'real_history',
          },
          {
            id: 'cat_item_ok',
            product_type_key: 'cat_item_ok',
            display_name: 'Item Teste Em Dia',
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Subcategoria B',
            onde_guardamos_efetivo: 'Despensa/Armário',
            urgency_status: 'not_needed',
            days_until_next: 12,
            cycle_days: 20,
            total_purchases: 0,
            prediction_origin: 'basal_v6',
          },
        ],
        comprasDocs: [
          {
            id: 'compra_01',
            origem: 'xml',
            emitente_nome: 'Estabelecimento Exemplo',
            valor_total: 145.9,
            data_emissao: '2026-04-08T15:00:00.000Z',
            total_itens: 8,
          },
        ],
        feedbackDocs: [
          {
            id: 'fb_01',
            product_type_key: 'cat_item_urgente',
            action: 'quero_comprar',
            updated_at: '2026-04-09T12:00:00.000Z',
          },
        ],
        itemPreferenceDocs: [
          {
            id: 'pref_01',
            product_type_key: 'cat_item_ok',
            customCycleDays: 21,
            excludedFromHouse: false,
          },
        ],
        shoppingSessionDocs: [],
      },
    },
  });

  const router = createAdminUserAppMirrorRouter({
    store,
    apiToken: 'mirror-secret',
    listAdminUsers: async () => [
      { email: 'admin@recompra.local', role: 'super_admin', active: true },
      { email: 'auditor@recompra.local', role: 'viewer', active: true },
    ],
  });

  const { baseUrl, close } = await startTestApp('/api/admin', router);
  try {
    const r403 = await fetch(`${baseUrl}/api/admin/users/uid_demo_01/app-mirror`, {
      headers: {
        Authorization: 'Bearer mirror-secret',
        'X-Admin-Email': 'auditor@recompra.local',
      },
    });
    assert.equal(r403.status, 403);

    const rWrite = await fetch(`${baseUrl}/api/admin/users/uid_demo_01/app-mirror`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer mirror-secret',
        'X-Admin-Email': 'admin@recompra.local',
      },
    });
    assert.equal(rWrite.status, 404);

    const r1 = await fetch(`${baseUrl}/api/admin/users/uid_demo_01/app-mirror`, {
      headers: {
        Authorization: 'Bearer mirror-secret',
        'X-Admin-Email': 'admin@recompra.local',
      },
    });
    assert.equal(r1.status, 200);
    const data1 = (await r1.json()) as {
      ok: boolean;
      read_only: boolean;
      cached: boolean;
      counts: {
        buy_now: number;
        not_needed: number;
        metrics_real_history: number;
        metrics_basal_v6: number;
      };
      rooms_summary: Array<{ room: string; total: number }>;
      household_profile: { summary: { ruler_ratings?: Record<string, number | null> } | null };
    };
    assert.equal(data1.ok, true);
    assert.equal(data1.read_only, true);
    assert.equal(data1.cached, false);
    assert.equal(store.readCount, 1);
    assert.equal(data1.counts.buy_now, 1);
    assert.equal(data1.counts.not_needed, 1);
    assert.equal(data1.counts.metrics_real_history, 1);
    assert.equal(data1.counts.metrics_basal_v6, 1);
    assert.ok(data1.rooms_summary.length >= 2);
    assert.equal(data1.household_profile.summary?.ruler_ratings?.beer, 0);

    const r2 = await fetch(`${baseUrl}/api/admin/users/uid_demo_01/app-mirror`, {
      headers: {
        Authorization: 'Bearer mirror-secret',
        'X-Admin-Email': 'admin@recompra.local',
      },
    });
    assert.equal(r2.status, 200);
    const data2 = (await r2.json()) as { cached: boolean };
    assert.equal(data2.cached, true);
    assert.equal(store.readCount, 1);

    const r3 = await fetch(`${baseUrl}/api/admin/users/uid_demo_01/app-mirror?force=1`, {
      headers: {
        Authorization: 'Bearer mirror-secret',
        'X-Admin-Email': 'admin@recompra.local',
      },
    });
    assert.equal(r3.status, 200);
    const data3 = (await r3.json()) as { cached: boolean };
    assert.equal(data3.cached, false);
    assert.equal(store.readCount, 2);
  } finally {
    await close();
  }
});

// ============================================================================
// ONDA 3 — Fluxo Guiado de Novo Produto Basal v6 na Taxonomia Mestre
// ============================================================================

test('Onda 3: suggestTaxonomyNodeMetadata + POST /nodes persiste basal_config e dispara auto_enrich_networks', async () => {
  const suggestion = await suggestTaxonomyNodeMetadata(
    {
      categoria_macro: 'Congelados e pratos prontos',
      subcategoria: 'Pratos Prontos',
      produto_generico: 'Item Congelado Teste',
    },
    { aiSuggestFn: async () => null },
  );
  assert.ok(suggestion.product_type_key.length > 0);
  assert.ok(suggestion.default_basal_days >= 1);
  assert.equal(suggestion.basal_config.enabled, true);
  assert.equal(suggestion.source, 'deterministic_fallback');

  const taxonomyStore = new SimpleInMemoryTaxonomyStore();
  let enrichedKeys: string[] = [];

  const router = createAdminTaxonomyCommercialRouter({
    taxonomyStore,
    apiToken: 'tax-secret',
    listAdminUsers: async () => [
      { email: 'admin@recompra.local', role: 'super_admin', active: true },
    ],
    triggerAsyncEnrichFn: async (seeds) => {
      enrichedKeys = seeds.map((s) => s.product_type_key);
    },
  });

  const { baseUrl, close } = await startTestApp('/api/admin', router);
  try {
    const suggestRes = await fetch(`${baseUrl}/api/admin/taxonomy/nodes/suggest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tax-secret',
        'X-Admin-Email': 'admin@recompra.local',
      },
      body: JSON.stringify({
        categoria_macro: 'Higiene e beleza',
        subcategoria: 'Cuidados Pessoais',
        produto_generico: 'Item Higiene Teste',
      }),
    });
    assert.equal(suggestRes.status, 200);
    const suggestBody = (await suggestRes.json()) as {
      ok: boolean;
      suggestion: { product_type_key: string; basal_config: { enabled: boolean } };
    };
    assert.equal(suggestBody.ok, true);
    assert.ok(suggestBody.suggestion.product_type_key.length > 0);

    const createRes = await fetch(`${baseUrl}/api/admin/taxonomy/nodes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tax-secret',
        'X-Admin-Email': 'admin@recompra.local',
      },
      body: JSON.stringify({
        product_type_key: 'cuidados_pessoais__item_higiene_teste',
        categoria_macro: 'Higiene e beleza',
        subcategoria: 'Cuidados Pessoais',
        produto_generico: 'Item Higiene Teste',
        product_type_label: 'Item Higiene Teste',
        onde_guardamos_efetivo: 'Banheiro',
        default_basal_days: 28,
        basal_config: {
          enabled: true,
          ruler_dimension: 'fitness',
          min_rating: 2,
          default_dose: 1,
          default_unit: 'UN',
        },
        search_aliases: ['item higiene', 'cuidados diarios'],
        auto_enrich_networks: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const createBody = (await createRes.json()) as {
      ok: boolean;
      auto_enrich_triggered: boolean;
      node: {
        id: string;
        manual_override: boolean;
        basal_config: { enabled: boolean; ruler_dimension: string; min_rating: number } | null;
      };
    };
    assert.equal(createBody.ok, true);
    assert.equal(createBody.auto_enrich_triggered, true);
    assert.equal(createBody.node.manual_override, true);
    assert.equal(createBody.node.basal_config?.enabled, true);
    assert.equal(createBody.node.basal_config?.ruler_dimension, 'fitness');
    assert.equal(createBody.node.basal_config?.min_rating, 2);

    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(enrichedKeys, ['cuidados_pessoais__item_higiene_teste']);

    const hydratedNodes = await loadHydratedTaxonomyCommercialNodes({ taxonomyStore });
    const mobilePayload = buildMobileCommercialRulesPayload({
      nodes: hydratedNodes,
      storeTrees: [],
    });
    const exportedNode = mobilePayload.taxonomy.find(
      (i) => i.product_type_key === 'cuidados_pessoais__item_higiene_teste',
    );
    assert.ok(exportedNode);
    assert.equal(exportedNode.basal_config?.enabled, true);
    assert.equal(exportedNode.basal_config?.min_rating, 2);
  } finally {
    await close();
  }
});

test('Onda 3: isBasalNodeBlockedByZeroRating honra basal_config.enabled e ruler_dimension/min_rating', () => {
  const profile = parseHouseholdBasalProfile({
    schema_version: 'v6',
    adults: 2,
    children: 0,
    babies: 0,
    dogs: 0,
    cats: 0,
    fitness: 1,
    beer: 0,
    breakfast: 3,
  });
  assert.ok(profile);

  const baseItem = {
    product_type_key: 'cat__sub__item_generico',
    produto_generico: 'Item Genérico',
    subcategoria: 'Subcategoria Genérica',
    explicitly_blocked: false,
    ruler_rating: null,
  };

  const disabledCheck = isBasalNodeBlockedByZeroRating(baseItem, profile, {
    enabled: false,
    ruler_dimension: 'none',
    min_rating: 1,
  });
  assert.equal(disabledCheck.blocked, true);
  assert.equal(disabledCheck.reason, 'basal_config_disabled');

  const lowRatingCheck = isBasalNodeBlockedByZeroRating(baseItem, profile, {
    enabled: true,
    ruler_dimension: 'fitness',
    min_rating: 2,
  });
  assert.equal(lowRatingCheck.blocked, true);

  const allowedCheck = isBasalNodeBlockedByZeroRating(baseItem, profile, {
    enabled: true,
    ruler_dimension: 'breakfast',
    min_rating: 2,
  });
  assert.equal(allowedCheck.blocked, false);

  const zeroCatsCheck = isBasalNodeBlockedByZeroRating(baseItem, profile, {
    enabled: true,
    ruler_dimension: 'cats',
    min_rating: 1,
  });
  assert.equal(zeroCatsCheck.blocked, true);
  assert.equal(zeroCatsCheck.reason, 'composicao_0_gatos');
});
