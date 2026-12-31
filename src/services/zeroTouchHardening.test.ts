import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  enqueueStaleUsersRecalcSafetyNet,
  InMemoryPipelineOrchestratorStore,
  resolveOrchestratorZeroTouchQueueStore,
  runFullPipeline,
  type MasterPipelineOrchestratorDeps,
} from './masterPipelineOrchestrator.ts';
import {
  buildNfceRetryJobId,
  buildZeroTouchJobId,
  DEFAULT_NFCE_RETRY_MAX_ATTEMPTS,
  drainZeroTouchQueue,
  InMemoryZeroTouchQueueStore,
  NFCE_RETRY_BACKOFF_SCHEDULE_MS,
} from './zeroTouchQueueService.ts';
import { createCoreHttpRouter } from '../functions/http.ts';
import {
  createUserNfceQrRouter,
  type NfceQrProcessResponse,
} from '../functions/userNfceQrRoutes.ts';
import { InMemoryIngestPurchaseStore } from '../functions/ingestPurchase.ts';
import type { RecalculateUserSummary } from '../functions/recalculateUser.ts';

async function withTestServer(
  mountPath: string,
  router: express.Router,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use(mountPath, router);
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

function createStubRecalcSummary(uid: string, metricsCount = 5): RecalculateUserSummary {
  return {
    ok: true,
    uid,
    purchases_scanned: 3,
    expanded_items_rebuilt: metricsCount,
    expanded_items_removed: 0,
    product_groups_recalculated: metricsCount,
    stale_metrics_removed: 0,
    user_preferences_preserved: 1,
    basal_metrics_initialized: 0,
    house_trip_horizon_days: 7,
    batches_committed: 1,
    duration_ms: 8,
  };
}

function createNoopStageExecutors(
  affectedUids: string[] = [],
): NonNullable<MasterPipelineOrchestratorDeps['stageExecutors']> {
  return {
    1: async () => ({
      synced_at: '2026-12-13T07:00:00.000Z',
      total_networks: 4,
      succeeded: 4,
      cached_fallback: 0,
      browser_fallback_needed: 0,
      failed: 0,
      results: [],
    }),
    2: async () => ({
      ok: true,
      dryRun: false,
      totalScanned: 10,
      duplicateGroupsCount: affectedUids.length > 0 ? 1 : 0,
      mergedCount: affectedUids.length > 0 ? 1 : 0,
      updatedDeparaRefs: 0,
      updatedShoppingListRefs: 0,
      affectedUids,
      winnerIds: affectedUids.length > 0 ? ['7891000100103'] : [],
      groups: [],
    }),
    3: async ({ force }) => ({
      processedInBatch: 0,
      totalTarget: 0,
      nextOffset: 0,
      done: true,
      model: 'gemini-3.5-flash-lite',
      force,
      stats: {
        enriched: 0,
        mappedDepartments: 0,
        skippedIdempotent: 0,
        preservedManual: 0,
        failed: 0,
      },
      queueSummary: { totalNodes: 130, alreadyEnriched: 130, preservedManual: 0 },
      sampleErrors: [],
    }),
    4: async () => ({
      ok: true,
      total_scanned: 0,
      total_eligible: 0,
      total_processed: 0,
      eans_recovered: 0,
      enriched_commercial: 0,
      open_food_facts_enriched: 0,
      store_catalog_enriched: 0,
      weighable_skipped: 0,
      manual_preserved: 0,
      already_complete_skipped: 0,
      no_match_count: 0,
      remaining_eligible: 0,
      outcomes: [],
    }),
    5: async () => ({
      audit: {
        ok: true,
        mode: 'audit_existing',
        total_audited: 0,
        kept_count: 0,
        cleared_count: 0,
        manual_skipped: 0,
        cleared_items: [],
      },
      sessions: {
        ok: true,
        dry_run: false,
        uid_filter: null,
        sessions_scanned: 0,
        closed_sessions_processed: 0,
        skipped_legacy_sessions: 0,
        confirmed_items_scanned: 0,
        substitutes_scanned: 0,
        depara_upserted: 0,
        depara_unchanged: 0,
        skipped_orphans: 0,
        skipped_non_partner: 0,
        skipped_quality_gate: 0,
        taxonomy_paths_incorporated: 0,
        taxonomy_paths_already_present: 0,
        taxonomy_manual_preserved: 0,
        tree_paths_incorporated: 0,
        duration_ms: 1,
      },
    }),
  };
}

test('Safety Net + masterPipelineOrchestrator: lança erro claro se zeroTouchQueueStore for inválida, persiste jobs reais e executa dreno final completo', async () => {
  // 1) Store nula/inválida falha explicitamente em vez de falhar silenciosamente
  assert.throws(
    () =>
      resolveOrchestratorZeroTouchQueueStore({
        zeroTouchQueueStore: null as unknown as InMemoryZeroTouchQueueStore,
      }),
    /zeroTouchQueueStore inválida/i,
  );

  // 2) Safety Net persiste efetivamente usuários defasados, virada de dia BRT e soneca vencida,
  //    ignorando apenas quem já recalculou hoje BRT (sem novos inputs/sonecas) e usuários sem dados ativos
  const queueStore = new InMemoryZeroTouchQueueStore();
  const baseNow = new Date('2026-12-13T15:05:00.000Z'); // 12:05 BRT em 2026-12-13
  const safetyRes = await enqueueStaleUsersRecalcSafetyNet({
    zeroTouchQueueStore: queueStore,
    nowFn: () => baseNow,
    safetyNetUserReader: async () => [
      {
        uid: 'uid_stale_feedback',
        profileUpdatedAt: '2026-12-10T10:00:00.000Z',
        latestFeedbackAt: '2026-12-13T14:00:00.000Z',
        latestPreferenceAt: null,
        latestMetricRecalculatedAt: '2026-12-13T07:05:00.000Z',
      },
      {
        uid: 'uid_fresh_ok',
        profileUpdatedAt: '2026-12-10T10:00:00.000Z',
        latestFeedbackAt: '2026-12-12T08:00:00.000Z',
        latestPreferenceAt: null,
        latestMetricRecalculatedAt: '2026-12-13T07:05:00.000Z', // já recalculado hoje BRT (04:05 BRT)
      },
      {
        uid: 'uid_never_recalculated',
        profileUpdatedAt: '2026-12-13T05:00:00.000Z',
        latestFeedbackAt: null,
        latestPreferenceAt: null,
        latestMetricRecalculatedAt: null,
      },
      {
        uid: 'uid_calendar_rollover',
        profileUpdatedAt: '2026-12-10T10:00:00.000Z',
        latestFeedbackAt: null,
        latestPreferenceAt: null,
        latestMetricRecalculatedAt: '2026-12-12T21:08:00.000Z', // ontem BRT -> deve recalcular hoje
      },
      {
        uid: 'uid_snooze_expired',
        profileUpdatedAt: '2026-12-10T10:00:00.000Z',
        latestFeedbackAt: null,
        latestPreferenceAt: null,
        latestMetricRecalculatedAt: '2026-12-13T07:05:00.000Z',
        earliestDueSnoozeAt: '2026-12-13T13:00:00.000Z', // venceu depois do recálculo da madrugada
      },
      {
        uid: 'uid_inactive_empty',
        profileUpdatedAt: 0,
        latestFeedbackAt: 0,
        latestPreferenceAt: 0,
        latestMetricRecalculatedAt: 0,
        hasActiveData: false,
      },
    ],
  });

  assert.equal(safetyRes.scanned_users, 6);
  assert.deepEqual(safetyRes.enqueued_uids, [
    'uid_stale_feedback',
    'uid_never_recalculated',
    'uid_calendar_rollover',
    'uid_snooze_expired',
  ]);
  assert.equal(safetyRes.reasons_by_uid?.uid_stale_feedback, 'input_changed');
  assert.equal(safetyRes.reasons_by_uid?.uid_never_recalculated, 'never_recalculated');
  assert.equal(safetyRes.reasons_by_uid?.uid_calendar_rollover, 'daily_calendar_rollover');
  assert.equal(safetyRes.reasons_by_uid?.uid_snooze_expired, 'snooze_expired');
  assert.equal(safetyRes.failed_enqueue_count, 0);

  const persistedJobs = await queueStore.listJobs(50);
  assert.equal(persistedJobs.length, 4);
  assert.ok(persistedJobs.every((j) => j.status === 'pending' && j.needs_recalculate === true));

  // 3) runFullPipeline persiste Safety Net + Stage 2 affectedUids e drena efetivamente ao final
  const fullQueueStore = new InMemoryZeroTouchQueueStore();
  const pipelineStore = new InMemoryPipelineOrchestratorStore();
  const recalculatedUids: string[] = [];

  const run = await runFullPipeline(
    { trigger: 'daily_cron', dailyDateBrt: '2026-12-13' },
    {
      pipelineStore,
      zeroTouchQueueStore: fullQueueStore,
      nowFn: () => baseNow,
      stageExecutors: createNoopStageExecutors(['uid_dedup_affected']),
      safetyNetUserReader: async () => [
        {
          uid: 'uid_stale_daily',
          profileUpdatedAt: '2026-12-13T04:00:00.000Z',
          latestFeedbackAt: null,
          latestPreferenceAt: null,
          latestMetricRecalculatedAt: '2026-12-12T04:00:00.000Z',
        },
      ],
      zeroTouchRunnerDeps: {
        propagateToUsers: async (params) => ({
          executed: true,
          skipped_dry_run: false,
          mode: 'targeted',
          catalog_ids_requested: params.catalogIds.length,
          catalog_docs_loaded: params.catalogIds.length,
          valid_catalog_docs: params.catalogIds.length,
          users_scanned: 1,
          users_synced: 1,
          expanded_items_scanned: 1,
          expanded_items_updated: 1,
          user_overrides_preserved: 0,
          cycles_recalculated: 1,
          batches_committed: 1,
          operations_committed: 1,
          affected_product_type_keys: [],
          users: [],
          warnings: [],
          duration_ms: 1,
        }),
        recalculateUser: async ({ uid }) => {
          recalculatedUids.push(uid);
          return createStubRecalcSummary(uid, 4);
        },
      },
    },
  );

  assert.equal(run.summary.safety_net_users_scanned, 1);
  assert.equal(run.summary.safety_net_users_enqueued, 1);
  assert.equal(run.summary.queue_jobs_claimed, 2);
  assert.equal(run.summary.queue_jobs_drained, 2);
  assert.equal(run.summary.queue_jobs_failed, 0);
  assert.deepEqual([...recalculatedUids].sort(), ['uid_dedup_affected', 'uid_stale_daily']);

  const jobsAfterDrain = await fullQueueStore.listJobs(50);
  assert.ok(jobsAfterDrain.every((j) => j.status === 'completed'));
});

test('POST /api/core/user-signal drena imediatamente antes de encerrar a requisição, suporta item_recategorized e coalesce rajadas rápidas sem travar a UX', async () => {
  const queueStore = new InMemoryZeroTouchQueueStore();
  let recalcCalls = 0;
  let releaseFirstRecalc: (() => void) | null = null;

  const router = createCoreHttpRouter({
    getZeroTouchQueueStore: () => queueStore,
    verifyFirebaseIdToken: async (token) =>
      token === 'jwt-mobile-u1' ? { uid: 'uid_mobile_1' } : null,
    upsertUserItemPreference: async () => {},
    zeroTouchRunnerDeps: {
      recalculateUser: async ({ uid }) => {
        recalcCalls += 1;
        if (recalcCalls === 2) {
          // Simula recálculo em andamento para testar coalescing de rajada rápida
          await new Promise<void>((resolve) => {
            releaseFirstRecalc = resolve;
            setTimeout(resolve, 60);
          });
        }
        return createStubRecalcSummary(uid, 7);
      },
    },
  });

  await withTestServer('/api/core', router, async (baseUrl) => {
    // 1) Clique individual em agora_nao => recalculado imediatamente antes da resposta HTTP
    const res1 = await fetch(`${baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer jwt-mobile-u1',
      },
      body: JSON.stringify({
        uid: 'uid_mobile_1',
        event: 'feedback_recorded',
        feedback_action: 'agora_nao',
        product_type_key: 'laticinios__leite_integral',
      }),
    });
    assert.equal(res1.status, 202);
    const body1 = (await res1.json()) as {
      ok: boolean;
      data: {
        status: string;
        recalculated_immediately: boolean;
        drain_status: string;
        metrics_written: number;
      };
    };
    assert.equal(body1.ok, true);
    assert.equal(body1.data.recalculated_immediately, true);
    assert.equal(body1.data.drain_status, 'completed');
    assert.equal(body1.data.status, 'completed');
    assert.equal(body1.data.metrics_written, 7);
    assert.equal(recalcCalls, 1);

    // 2) Dois cliques simultâneos rápidos (nao_tenho_interesse + item_recategorized) => coalescem in-flight
    const reqA = fetch(`${baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer jwt-mobile-u1',
      },
      body: JSON.stringify({
        uid: 'uid_mobile_1',
        event: 'feedback_recorded',
        feedback_action: 'nao_tenho_interesse',
        product_type_key: 'bebidas__refrigerante',
      }),
    });

    // Aguarda reqA entrar no recálculo em andamento antes de disparar reqB
    await new Promise((r) => setTimeout(r, 15));

    const reqB = fetch(`${baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer jwt-mobile-u1',
      },
      body: JSON.stringify({
        uid: 'uid_mobile_1',
        event: 'item_recategorized',
        product_type_key: 'laticinios__queijo_mussarela',
        preference: { onde_guardamos_efetivo: 'Geladeira' },
      }),
    });

    const [resA, resB] = await Promise.all([reqA, reqB]);
    if (releaseFirstRecalc) (releaseFirstRecalc as () => void)();

    assert.equal(resA.status, 202);
    assert.equal(resB.status, 202);
    const bodyA = (await resA.json()) as { data: { drain_status: string; recalculated_immediately: boolean } };
    const bodyB = (await resB.json()) as { data: { drain_status: string; recalculated_immediately: boolean } };

    assert.equal(bodyA.data.recalculated_immediately, true);
    assert.equal(bodyB.data.recalculated_immediately, true);
    assert.equal(bodyB.data.drain_status, 'coalesced');
    // Job final fica `completed` na fila (nada preso em pending sob scale-to-zero)
    const job = queueStore.getJob(buildZeroTouchJobId('uid_mobile_1'));
    assert.equal(job?.status, 'completed');
  });
});

test('Retry automático com backoff exponencial (5m -> 15m -> 60m, máx 3 tentativas) para NFC-e em pending_retry sem interferir nos cliques do usuário', async () => {
  const VALID_SP_KEY = '35260412345678000195650010000123451000123456';
  const VALID_SP_URL = `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${VALID_SP_KEY}|2|1|1|ABCDEF1234567890&vNF=84.50`;
  const t0 = new Date('2026-12-13T10:00:00.000Z');

  const ingestStore = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      uid_retry: {
        compra_pending_1: {
          id: 'compra_pending_1',
          estabelecimento: 'Cupom Fiscal (processando...)',
          valorTotal: 0,
          itens: [],
        },
      },
    },
  });
  const queueStore = new InMemoryZeroTouchQueueStore();

  const router = createUserNfceQrRouter({
    getIngestStore: () => ingestStore,
    zeroTouchQueueStore: queueStore,
    nowFn: () => t0,
    verifyFirebaseIdToken: async () => ({ uid: 'uid_retry' }),
    ingestOptions: {
      enableAiFallback: false,
      extractSefazHeadless: async () => ({
        ok: false,
        fallbackUsed: true,
        unavailableBrowser: false,
        failureCategory: 'timeout',
        httpStatus: 503,
        reason: 'Cupom ainda não propagado na SEFAZ-SP.',
        accessKey: VALID_SP_KEY,
        portal: 'sefaz_sp',
        sourceMode: null,
        navigatedToTabs: false,
        emitterCnpj: null,
        emitterName: null,
        items: [],
        allItems: [],
        discardedBagsCount: 0,
        blockedRequestsCount: 0,
        stepsTrace: ['timeout'],
      }),
      fetchInfosimples: async (key44) => ({
        ok: false,
        skippedReason: null,
        code: 601,
        codeMessage: 'Nota ainda não disponível.',
        httpStatus: 503,
        accessKey: key44,
        emitter: null,
        receipt: null,
        items: [],
        allItems: [],
        discardedBagsCount: 0,
        error: 'Nota ainda não disponível.',
      }),
    },
  });

  await withTestServer('/api/users', router, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-retry',
      },
      body: JSON.stringify({
        purchaseId: 'compra_pending_1',
        accessKey: VALID_SP_KEY,
        urlNFCe: VALID_SP_URL,
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as NfceQrProcessResponse;
    assert.equal(body.status, 'queued');
    assert.equal(body.retry_max_attempts, DEFAULT_NFCE_RETRY_MAX_ATTEMPTS);
    assert.equal(
      body.next_retry_at,
      new Date(t0.getTime() + NFCE_RETRY_BACKOFF_SCHEDULE_MS[0]).toISOString(),
    );
  });

  const retryJobId = buildNfceRetryJobId('uid_retry', 'compra_pending_1');
  const initialJob = queueStore.getJob(retryJobId);
  assert.ok(initialJob);
  assert.equal(initialJob.job_type, 'nfce_retry');
  assert.equal(initialJob.nfce_retry?.attempt, 1);
  assert.equal(initialJob.nfce_retry?.max_attempts, 3);
  assert.equal(initialJob.scheduled_after, '2026-12-13T10:05:00.000Z');

  // Dreno imediato de um feedback do usuário (`uid`, `force: true`) NÃO queima o backoff da NFC-e!
  const earlyUserDrain = await drainZeroTouchQueue(
    { limit: 5, force: true, uid: 'uid_retry' },
    {
      queueStore,
      nowFn: () => new Date('2026-12-13T10:01:00.000Z'),
      recalculateUser: async ({ uid }) => createStubRecalcSummary(uid),
    },
  );
  assert.equal(
    earlyUserDrain.jobs.filter((j) => j.job_type === 'nfce_retry').length,
    0,
    'Dreno de feedback por uid não pode queimar o backoff exponencial do retry NFC-e',
  );

  // Dreno global antes de +5m também respeita o backoff (mesmo com force: true, sem forceNfceRetry)
  const earlyGlobalDrain = await drainZeroTouchQueue(
    { limit: 10, force: true },
    { queueStore, nowFn: () => new Date('2026-12-13T10:04:00.000Z') },
  );
  assert.equal(earlyGlobalDrain.claimed_count, 0);

  const retryMetadataPatches: Array<Record<string, unknown>> = [];
  let retryCalls = 0;

  // Tentativa 1 (+5 min = 10:05): ainda 0 itens -> reagenda para +15 min (10:20)
  const attempt1Drain = await drainZeroTouchQueue(
    { limit: 10, force: false },
    {
      queueStore,
      nowFn: () => new Date('2026-12-13T10:05:00.000Z'),
      updatePurchaseRetryMetadata: async (_uid, _pid, patch) => {
        retryMetadataPatches.push(patch);
      },
      retryPendingNfcePurchase: async ({ attempt }) => {
        retryCalls += 1;
        assert.equal(attempt, 1);
        return { outcome: 'retry_needed', items_count: 0, reason: 'Ainda indisponível na SEFAZ.' };
      },
    },
  );
  assert.equal(attempt1Drain.rescheduled_count, 1);
  const afterAttempt1 = queueStore.getJob(retryJobId);
  assert.equal(afterAttempt1?.status, 'pending');
  assert.equal(afterAttempt1?.nfce_retry?.attempt, 2);
  assert.equal(afterAttempt1?.scheduled_after, '2026-12-13T10:20:00.000Z'); // +15 min

  // Tentativa 2 (+15 min = 10:20): ainda 0 itens -> reagenda para +60 min (11:20)
  const attempt2Drain = await drainZeroTouchQueue(
    { limit: 10, force: false },
    {
      queueStore,
      nowFn: () => new Date('2026-12-13T10:20:00.000Z'),
      updatePurchaseRetryMetadata: async (_uid, _pid, patch) => {
        retryMetadataPatches.push(patch);
      },
      retryPendingNfcePurchase: async ({ attempt }) => {
        retryCalls += 1;
        assert.equal(attempt, 2);
        return { outcome: 'retry_needed', items_count: 0, reason: 'Ainda sem itens.' };
      },
    },
  );
  assert.equal(attempt2Drain.rescheduled_count, 1);
  const afterAttempt2 = queueStore.getJob(retryJobId);
  assert.equal(afterAttempt2?.status, 'pending');
  assert.equal(afterAttempt2?.nfce_retry?.attempt, 3);
  assert.equal(afterAttempt2?.scheduled_after, '2026-12-13T11:20:00.000Z'); // +60 min

  // Tentativa 3 (+60 min = 11:20): SEFAZ propagou e devolveu 6 itens -> conclui e recalcula
  const attempt3Drain = await drainZeroTouchQueue(
    { limit: 10, force: false },
    {
      queueStore,
      nowFn: () => new Date('2026-12-13T11:20:00.000Z'),
      updatePurchaseRetryMetadata: async (_uid, _pid, patch) => {
        retryMetadataPatches.push(patch);
      },
      retryPendingNfcePurchase: async ({ attempt }) => {
        retryCalls += 1;
        assert.equal(attempt, 3);
        return {
          outcome: 'recovered',
          items_count: 6,
          recalculate_executed: true,
          recalculate_expanded_written: 6,
          recalculate_metrics_written: 6,
        };
      },
    },
  );
  assert.equal(attempt3Drain.completed_count, 1);
  assert.equal(retryCalls, 3);
  assert.equal(retryMetadataPatches.length, 2);
  const finalJob = queueStore.getJob(retryJobId);
  assert.equal(finalJob?.status, 'completed');
  assert.equal(finalJob?.last_result_summary?.nfce_retry_outcome, 'recovered');
  assert.equal(finalJob?.last_result_summary?.nfce_retry_items_count, 6);

  // Cenário de exaustão (limite máximo atingido): marca `retry_exhausted` e falha job sem loop infinito
  const exhaustedStore = new InMemoryZeroTouchQueueStore();
  await exhaustedStore.enqueueNfceRetryJob(
    {
      uid: 'uid_ex',
      purchaseId: 'compra_ex_1',
      accessKey: VALID_SP_KEY,
      attempt: 3,
      maxAttempts: 3,
    },
    { now: t0 },
  );
  let exhaustedPatch: Record<string, unknown> | null = null;
  const exhaustedDrain = await drainZeroTouchQueue(
    { limit: 10, force: false },
    {
      queueStore: exhaustedStore,
      nowFn: () => new Date('2026-12-13T11:05:00.000Z'),
      updatePurchaseRetryMetadata: async (_uid, _pid, patch) => {
        exhaustedPatch = patch;
      },
      retryPendingNfcePurchase: async () => ({
        outcome: 'retry_needed',
        items_count: 0,
        reason: 'SEFAZ sem retorno após 3 tentativas.',
      }),
    },
  );
  assert.equal(exhaustedDrain.failed_count, 1);
  assert.equal(exhaustedPatch?.['core_ingestion_status'], 'retry_exhausted');
  const exhaustedJob = exhaustedStore.getJob(buildNfceRetryJobId('uid_ex', 'compra_ex_1'));
  assert.equal(exhaustedJob?.status, 'failed');
});
