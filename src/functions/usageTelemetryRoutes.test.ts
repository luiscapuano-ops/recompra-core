import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  buildUsageTelemetrySummary,
  createInMemoryUsageTelemetryStore,
  formatBrtTimeHms,
  groupUsageBatchesIntoSessions,
  isUsageBatchExpired,
  type RawUsageBatchDocument,
} from '../services/usageTelemetryService.ts';
import {
  createAdminUsageTelemetryRouter,
  type UsageTelemetrySummaryResponse,
  type UserUsageSessionsResponse,
} from './usageTelemetryRoutes.ts';

async function withServer(
  router: express.Router,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const FIXED_NOW_MS = Date.parse('2026-04-15T15:00:00.000Z');

const SAMPLE_BATCH_DOCS: RawUsageBatchDocument[] = [
  // Batch B chegou depois mas pertence à mesma sessão sess_alpha (eventos fora de ordem + 1 duplicado)
  {
    id: 'batch_alpha_2',
    data: {
      uid: 'uid_ana',
      session_id: 'sess_alpha',
      device_type: 'mobile',
      created_at: '2026-04-15T13:05:00.000Z',
      events: [
        {
          event_id: 'ev_4',
          event: 'send_cart',
          timestamp: '2026-04-15T13:04:30.000Z',
          screen: 'quote',
          metadata: { store: 'pao_de_acucar', items_count: 12, total_value: 248.9 },
        },
        {
          event_id: 'ev_3',
          event: 'similar_search',
          timestamp: '2026-04-15T13:02:10.000Z',
          screen: 'quote',
          metadata: { store: 'mambo', product_name: 'Azeite Extra Virgem', results_count: 4 },
        },
        // Re-flush duplicado de ev_2 (mesmo event_id) deve ser deduplicado
        {
          event_id: 'ev_2',
          event: 'one_click_list',
          timestamp: '2026-04-15T13:00:45.000Z',
          screen: 'buy',
          metadata: { items_count: 12 },
        },
      ],
    },
  },
  // Batch A da mesma sessão sess_alpha
  {
    id: 'batch_alpha_1',
    data: {
      uid: 'uid_ana',
      session_id: 'sess_alpha',
      device_type: 'ios',
      created_at: '2026-04-15T13:01:30.000Z',
      events: [
        {
          event_id: 'ev_1',
          event: 'screen_view',
          timestamp: '2026-04-15T13:00:00.000Z',
          screen: 'buy',
        },
        {
          event_id: 'ev_2',
          event: 'one_click_list',
          timestamp: '2026-04-15T13:00:45.000Z',
          screen: 'buy',
          metadata: { items_count: 12 },
        },
        {
          event_id: 'ev_2b',
          event: 'quote_started',
          timestamp: '2026-04-15T13:01:20.000Z',
          screen: 'quote',
          metadata: { items_count: 12 },
        },
      ],
    },
  },
  // Segunda sessão da mesma usuária com recategorização e atrito (desktop)
  {
    id: 'batch_beta_1',
    data: {
      uid: 'uid_ana',
      session_id: 'sess_beta',
      device_type: 'desktop',
      created_at: '2026-04-15T14:20:00.000Z',
      events: [
        {
          event: 'recategorize_item',
          timestamp: '2026-04-15T14:15:00.000Z',
          screen: 'pantry',
          metadata: { product_name: 'Queijo Minas', new_room: 'Geladeira' },
        },
        {
          event: 'similar_search',
          timestamp: '2026-04-15T14:16:15.000Z',
          screen: 'quote',
          metadata: { store: 'mambo', results_count: 0 },
        },
      ],
    },
  },
  // Sessão antiga fora da janela de 30 dias (deve ser ignorada)
  {
    id: 'batch_old',
    data: {
      uid: 'uid_ana',
      session_id: 'sess_old',
      device_type: 'mobile',
      events: [
        {
          event: 'screen_view',
          timestamp: '2026-01-01T10:00:00.000Z',
          screen: 'home',
        },
      ],
    },
  },
  // Outro usuário para validar isolamento de filtro por uid e soma agregada
  {
    id: 'batch_bruno',
    data: {
      uid: 'uid_bruno',
      session_id: 'sess_bruno_1',
      device_type: 'mobile',
      events: [
        {
          event: 'quote_completed',
          timestamp: '2026-04-15T12:00:00.000Z',
          screen: 'quote',
          metadata: { store: 'carrefour', items_count: 8 },
        },
        {
          event: 'similar_search',
          timestamp: '2026-04-15T12:00:30.000Z',
          screen: 'quote',
          metadata: { store: 'carrefour', product_name: 'Café Torrado', results_count: 3 },
        },
      ],
    },
  },
];

test('agrupa múltiplos usage_batches da mesma session_id em ordem cronológica crescente, deduplica e formata BRT', () => {
  const sessions = groupUsageBatchesIntoSessions(SAMPLE_BATCH_DOCS, {
    uidFilter: 'uid_ana',
    windowDays: 30,
    nowMs: FIXED_NOW_MS,
  });

  // sess_old está fora dos 30 dias -> restam sess_beta (mais recente) e sess_alpha
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0]!.session_id, 'sess_beta');
  assert.equal(sessions[1]!.session_id, 'sess_alpha');

  const alpha = sessions[1]!;
  assert.equal(alpha.device_type, 'mobile');
  assert.equal(alpha.batches_count, 2);
  // 5 eventos únicos (ev_2 duplicado removido)
  assert.equal(alpha.total_events, 5);
  assert.equal(alpha.duration_sec, 270); // 13:00:00 -> 13:04:30
  assert.deepEqual(alpha.screens_visited, ['Comprar', 'Cotação']);
  assert.equal(alpha.has_friction, false);
  assert.equal(alpha.similar_searches_count, 1);
  assert.equal(alpha.quotes_count, 1);

  // Ordem estritamente crescente + deltas corretos + horário BRT (-03:00)
  assert.deepEqual(
    alpha.events.map((e) => e.event_name),
    ['screen_view', 'one_click_list', 'quote_started', 'similar_search', 'send_cart'],
  );
  assert.deepEqual(
    alpha.events.map((e) => e.delta_prev_sec),
    [null, 45, 35, 50, 140],
  );
  assert.equal(alpha.events[0]!.time_brt, '10:00:00');
  assert.equal(formatBrtTimeHms(Date.parse('2026-04-15T13:04:30.000Z')), '10:04:30');
  assert.equal(alpha.events[0]!.human_label, 'Abriu aba Comprar');
  assert.equal(alpha.events[1]!.human_label, 'Montou lista em 1 clique (12 itens)');
  assert.match(alpha.events[3]!.human_label, /Buscou similar no Mambo/);
  assert.match(alpha.events[4]!.human_label, /Enviou carrinho no Pão de Açúcar/);

  // sess_beta tem recategorização + busca sem resultado (atrito)
  const beta = sessions[0]!;
  assert.equal(beta.device_type, 'desktop');
  assert.equal(beta.recategorizations_count, 1);
  assert.equal(beta.similar_searches_count, 1);
  assert.equal(beta.has_friction, true);
  assert.equal(beta.friction_events_count, 1);
  assert.equal(beta.events[0]!.category, 'taxonomy');
  assert.equal(beta.events[1]!.category, 'friction');
});

test('calcula métricas agregadas dos pilares (média de busca de similar por cotação, recategorizações e atrito)', () => {
  const allSessions = groupUsageBatchesIntoSessions(SAMPLE_BATCH_DOCS, {
    windowDays: 30,
    nowMs: FIXED_NOW_MS,
  });

  const summary = buildUsageTelemetrySummary(allSessions, {
    windowDays: 30,
    totalBatches: SAMPLE_BATCH_DOCS.length,
    sampleLimitReached: false,
    nowMs: FIXED_NOW_MS,
  });

  // 3 sessões válidas (sess_alpha, sess_beta, sess_bruno_1) de 2 usuários únicos
  assert.equal(summary.total_sessions, 3);
  assert.equal(summary.unique_users, 2);
  assert.equal(summary.total_events, 9);
  // 2 cotações (alpha + bruno) e 3 buscas de similar (alpha + beta + bruno) => 1.5 por cotação
  assert.equal(summary.total_quotes, 2);
  assert.equal(summary.total_similar_searches, 3);
  assert.equal(summary.avg_similar_search_per_quote, 1.5);
  assert.equal(summary.total_recategorizations, 1);
  assert.equal(summary.sessions_with_friction, 1);
});

test('rotas /api/admin/usage-telemetry exigem Bearer + super_admin e retornam summary e sessões por usuário', async () => {
  const store = createInMemoryUsageTelemetryStore(SAMPLE_BATCH_DOCS);
  const router = createAdminUsageTelemetryRouter({
    store,
    apiToken: 'super-secret-token',
    nowFn: () => new Date(FIXED_NOW_MS),
    listAdminUsers: async () => [
      { email: 'admin@recompra.app', role: 'super_admin', active: true },
      { email: 'viewer@recompra.app', role: 'viewer', active: true },
    ],
  });

  await withServer(router, async (baseUrl) => {
    // 1. Sem Bearer => 401
    const unauth = await fetch(`${baseUrl}/api/admin/usage-telemetry/summary`);
    assert.equal(unauth.status, 401);

    // 2. Bearer válido + viewer => 403
    const forbidden = await fetch(`${baseUrl}/api/admin/usage-telemetry/summary`, {
      headers: {
        Authorization: 'Bearer super-secret-token',
        'X-Admin-Email': 'viewer@recompra.app',
      },
    });
    assert.equal(forbidden.status, 403);

    // 3. Bearer válido + super_admin => 200 summary
    const summaryRes = await fetch(`${baseUrl}/api/admin/usage-telemetry/summary?days=30`, {
      headers: {
        Authorization: 'Bearer super-secret-token',
        'X-Admin-Email': 'admin@recompra.app',
      },
    });
    assert.equal(summaryRes.status, 200);
    const summaryBody = (await summaryRes.json()) as UsageTelemetrySummaryResponse;
    assert.equal(summaryBody.ok, true);
    assert.equal(summaryBody.cached, false);
    assert.equal(summaryBody.summary.total_sessions, 3);
    assert.equal(summaryBody.summary.avg_similar_search_per_quote, 1.5);

    // 4. Segunda chamada usa cache em memória
    const cachedSummaryRes = await fetch(`${baseUrl}/api/admin/usage-telemetry/summary?days=30`, {
      headers: {
        Authorization: 'Bearer super-secret-token',
        'X-Admin-Email': 'admin@recompra.app',
      },
    });
    const cachedSummaryBody = (await cachedSummaryRes.json()) as UsageTelemetrySummaryResponse;
    assert.equal(cachedSummaryBody.cached, true);

    // 5. Sessões filtradas por usuário uid_ana
    const userRes = await fetch(
      `${baseUrl}/api/admin/usage-telemetry/users/uid_ana/sessions?days=30`,
      {
        headers: {
          Authorization: 'Bearer super-secret-token',
          'X-Admin-Email': 'admin@recompra.app',
        },
      },
    );
    assert.equal(userRes.status, 200);
    const userBody = (await userRes.json()) as UserUsageSessionsResponse;
    assert.equal(userBody.ok, true);
    assert.equal(userBody.uid, 'uid_ana');
    assert.equal(userBody.sessions.length, 2);
    assert.equal(userBody.sessions[1]!.session_id, 'sess_alpha');
    assert.equal(userBody.sessions[1]!.events.length, 5);
  });
});

test('isUsageBatchExpired reconhece flushedAt, startedAt e endedAt (camelCase) além de snake_case', () => {
  const nowMs = Date.parse('2026-06-15T12:00:00.000Z');
  const expiredIso = '2026-05-01T00:00:00.000Z';
  const freshIso = '2026-06-10T00:00:00.000Z';

  assert.equal(isUsageBatchExpired({ flushedAt: expiredIso }, nowMs), true);
  assert.equal(isUsageBatchExpired({ flushedAt: freshIso }, nowMs), false);
  assert.equal(isUsageBatchExpired({ endedAt: expiredIso }, nowMs), true);
  assert.equal(isUsageBatchExpired({ endedAt: freshIso }, nowMs), false);
  assert.equal(isUsageBatchExpired({ startedAt: expiredIso }, nowMs), true);
  assert.equal(isUsageBatchExpired({ startedAt: freshIso }, nowMs), false);
});
