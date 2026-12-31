import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  checkAndRunScheduledDailyPipeline,
  getBrtDateAndHour,
  getPipelineStageDefinitions,
  getPipelineStatus,
  InMemoryPipelineOrchestratorStore,
  isStableDeterministicCatalogSku,
  reprocessCatalogPreservingCuration,
  runFullPipeline,
  runPipelineStage,
  sanitizeMasterCatalog,
  type CatalogMaintenanceStore,
  type MasterPipelineOrchestratorDeps,
  type PipelineRunRecord,
} from './masterPipelineOrchestrator.ts';
import { OBA_HORTIFRUTI_FEATURE_FLAG_ENV } from '../config/retailNetworks.ts';
import type { StoreCategoryTreeDoc } from './storeCategoryTreeService.ts';
import type { CatalogDeduplicationStore } from './catalogDeduplicationService.ts';
import type { ShoppingSessionsFeedbackStore } from './shoppingSessionsFeedbackService.ts';
import { InMemoryZeroTouchQueueStore } from './zeroTouchQueueService.ts';
import {
  runSemanticFallbackForCatalogSkus,
  type SemanticFallbackStore,
} from './catalogSemanticFallbackService.ts';
import {
  createAdminPipelineRouter,
  createCronPipelineRouter,
} from '../functions/pipelineRoutes.ts';
import {
  InMemoryStoreSkuIndexStore,
  NIGHTLY_CATALOG_ROTATION_ORDER,
  SP_DEFAULT_CATALOG_HUBS,
  STORE_SKU_INDEXED_NETWORKS,
  type StoreEanIndexCheckpointDoc,
  type StoreEanIndexStore,
  type StoreSkuIndexNetworkSlug,
} from './storeEanIndexService.ts';
import {
  executeIngestPurchase,
  InMemoryIngestPurchaseStore,
} from '../functions/ingestPurchase.ts';
import {
  absorbOrphanHistoricalItemsToCatalog,
  InMemoryOrphanCatalogAbsorptionStore,
} from './orphanCatalogAbsorptionService.ts';
import { createAdminOperationsRouter } from '../functions/adminOperations.ts';
import { InMemoryCatalogPropagationStore } from './catalogPropagationService.ts';
import { isDiscardableCheckoutBagItem } from '../engines/ingestion.ts';
import {
  extractHiddenFormFields,
  fetchAndParseSefazFiscalDetails,
  InMemorySefazReprocessStore,
  reprocessSefazFiscalDetails,
  validateSefazUrl,
  type SefazFetchLike,
} from './sefazFiscalDetailsService.ts';
import {
  extractSefazSpDetailedProductsHeadless,
  extractSefazSpDetailedProductsHttp,
} from './sefazParser.ts';

function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((res, rej) =>
            server.close((err) => (err ? rej(err) : res())),
          ),
      });
    });
  });
}

function createMockStageExecutors(executionOrder: number[]): NonNullable<
  MasterPipelineOrchestratorDeps['stageExecutors']
> {
  return {
    1: async () => {
      executionOrder.push(1);
      return {
        synced_at: '2026-12-05T10:00:00.000Z',
        total_networks: 4,
        succeeded: 4,
        cached_fallback: 0,
        browser_fallback_needed: 0,
        failed: 0,
        results: [
          {
            rede_slug: 'mambo',
            rede_nome: 'Mambo',
            platform: 'vtex',
            status: 'ok',
            sync_source: 'server_api',
            api_paths_count: 120,
            internal_history_paths_count: 0,
            total_paths: 120,
            total_departments: 12,
            source_url: 'https://www.mambo.com.br',
            updated_at: '2026-12-05T10:00:00.000Z',
            error_message: null,
            preserved_cache: false,
            needs_browser_fallback: false,
            browser_fallback_endpoints: [],
          },
          {
            rede_slug: 'paodeacucar',
            rede_nome: 'Pão de Açúcar',
            platform: 'gpa_api',
            status: 'ok',
            sync_source: 'server_api',
            api_paths_count: 240,
            internal_history_paths_count: 0,
            total_paths: 240,
            total_departments: 14,
            source_url: 'https://www.paodeacucar.com',
            updated_at: '2026-12-05T10:00:00.000Z',
            error_message: null,
            preserved_cache: false,
            needs_browser_fallback: false,
            browser_fallback_endpoints: [],
          },
        ],
      };
    },
    2: async () => {
      executionOrder.push(2);
      return {
        ok: true,
        dryRun: false,
        totalScanned: 200,
        duplicateGroupsCount: 5,
        mergedCount: 6,
        updatedDeparaRefs: 4,
        updatedShoppingListRefs: 2,
        groups: [],
      };
    },
    3: async ({ force }) => {
      executionOrder.push(3);
      return {
        processedInBatch: 12,
        totalTarget: 12,
        nextOffset: 12,
        done: true,
        model: 'gemini-3.5-flash-lite',
        force,
        stats: {
          enriched: 10,
          mappedDepartments: 28,
          skippedIdempotent: 1,
          preservedManual: 1,
          failed: 0,
        },
        queueSummary: {
          totalNodes: 80,
          alreadyEnriched: 67,
          preservedManual: 1,
        },
        sampleErrors: [],
      };
    },
    4: async ({ limit }) => {
      executionOrder.push(4);
      return {
        ok: true,
        total_scanned: 194,
        total_eligible: 30,
        total_processed: Math.min(limit, 30),
        eans_recovered: 9,
        enriched_commercial: 11,
        open_food_facts_enriched: 7,
        store_catalog_enriched: 4,
        weighable_skipped: 3,
        manual_preserved: 2,
        already_complete_skipped: 0,
        no_match_count: 0,
        remaining_eligible: 0,
        outcomes: [],
      };
    },
    5: async () => {
      executionOrder.push(5);
      return {
        audit: {
          ok: true,
          mode: 'audit_existing',
          total_audited: 18,
          kept_count: 16,
          cleared_count: 2,
          manual_skipped: 1,
          cleared_items: [],
        },
        sessions: {
          ok: true,
          dry_run: false,
          uid_filter: null,
          sessions_scanned: 10,
          closed_sessions_processed: 4,
          skipped_legacy_sessions: 1,
          confirmed_items_scanned: 25,
          substitutes_scanned: 3,
          depara_upserted: 7,
          depara_unchanged: 18,
          skipped_orphans: 0,
          skipped_non_partner: 0,
          skipped_quality_gate: 0,
          taxonomy_paths_incorporated: 2,
          taxonomy_paths_already_present: 5,
          taxonomy_manual_preserved: 1,
          tree_paths_incorporated: 2,
          duration_ms: 42,
        },
      };
    },
  };
}

test('runFullPipeline executes Stages 1 -> 2 -> 3 -> 4 -> 5 in strict dependency order and persists pipeline_runs + settings', async () => {
  const executionOrder: number[] = [];
  const pipelineStore = new InMemoryPipelineOrchestratorStore();
  let tick = Date.parse('2026-12-05T10:00:00.000Z');
  const nowFn = () => {
    tick += 100;
    return new Date(tick);
  };

  const run = await runFullPipeline(
    { trigger: 'manual_full' },
    {
      pipelineStore,
      stageExecutors: createMockStageExecutors(executionOrder),
      nowFn,
    },
  );

  assert.deepEqual(executionOrder, [1, 2, 3, 4, 5], 'Pipeline must run strictly in order 1 -> 2 -> 3 -> 4 -> 5');
  assert.equal(run.trigger, 'manual_full');
  assert.equal(run.mode, 'full');
  assert.equal(run.status, 'ok');
  assert.equal(run.stages.length, 5);
  assert.equal(run.stages[1]?.summary.merged_count, 6);
  assert.equal(run.stages[2]?.summary.enriched, 10);
  assert.equal(run.stages[3]?.summary.eans_recovered, 9);
  assert.equal(run.stages[4]?.summary.false_positives_cleared, 2);
  assert.equal(run.stages[4]?.summary.depara_upserted, 7);

  const savedRuns = await pipelineStore.listRecentPipelineRuns(10);
  assert.equal(savedRuns.length, 1);
  assert.equal(savedRuns[0]?.id, run.id);

  const settings = await pipelineStore.getAutomationSettings();
  assert.ok(settings.last_full_run_at);
  assert.ok(settings.stage_last_run_at['1']);
  assert.ok(settings.stage_last_run_at['2']);
  assert.ok(settings.stage_last_run_at['3']);
  assert.ok(settings.stage_last_run_at['4']);
  assert.ok(settings.stage_last_run_at['5']);

  // Single stage execution runs only Stage 2
  executionOrder.length = 0;
  const stage2Run = await runPipelineStage(
    2,
    { trigger: 'manual_stage' },
    {
      pipelineStore,
      stageExecutors: createMockStageExecutors(executionOrder),
      nowFn,
    },
  );
  assert.deepEqual(executionOrder, [2]);
  assert.equal(stage2Run.mode, 'stage');
  assert.equal(stage2Run.target_stage, 2);
  assert.equal(stage2Run.trigger, 'manual_stage');
});

test('checkAndRunScheduledDailyPipeline enforces BRT schedule window, daily_auto_enabled toggle, and strict 1x/day idempotency', async () => {
  const executionOrder: number[] = [];
  const pipelineStore = new InMemoryPipelineOrchestratorStore({
    settings: {
      daily_auto_enabled: true,
      daily_run_hour_brt: 4,
      last_daily_run_date: null,
    },
  });

  // 03:30 BRT (= 06:30 UTC) -> before 04:00 BRT -> skips
  const beforeWindow = await checkAndRunScheduledDailyPipeline(
    { force: false, ignoreScheduleWindow: false },
    {
      pipelineStore,
      stageExecutors: createMockStageExecutors(executionOrder),
      nowFn: () => new Date('2026-12-05T06:30:00.000Z'),
    },
  );
  assert.equal(beforeWindow.executed, false);
  assert.equal(beforeWindow.skipped, true);
  assert.equal(beforeWindow.reason, 'before_scheduled_hour_brt');
  assert.equal(executionOrder.length, 0);

  // 04:15 BRT (= 07:15 UTC) -> executes once
  const brtCheck = getBrtDateAndHour(new Date('2026-12-05T07:15:00.000Z'));
  assert.equal(brtCheck.dateStr, '2026-12-05');
  assert.equal(brtCheck.hour, 4);

  const firstDaily = await checkAndRunScheduledDailyPipeline(
    { force: false, ignoreScheduleWindow: false },
    {
      pipelineStore,
      stageExecutors: createMockStageExecutors(executionOrder),
      nowFn: () => new Date('2026-12-05T07:15:00.000Z'),
    },
  );
  assert.equal(firstDaily.executed, true);
  assert.equal(firstDaily.skipped, false);
  assert.deepEqual(executionOrder, [1, 2, 3, 4, 5]);
  assert.equal(firstDaily.run?.trigger, 'daily_cron');

  // 04:30 BRT same day -> strictly idempotent, does NOT run twice
  executionOrder.length = 0;
  const secondSameDay = await checkAndRunScheduledDailyPipeline(
    { force: false, ignoreScheduleWindow: false },
    {
      pipelineStore,
      stageExecutors: createMockStageExecutors(executionOrder),
      nowFn: () => new Date('2026-12-05T07:30:00.000Z'),
    },
  );
  assert.equal(secondSameDay.executed, false);
  assert.equal(secondSameDay.skipped, true);
  assert.equal(secondSameDay.reason, 'already_ran_today_brt');
  assert.equal(executionOrder.length, 0);

  // Next day 04:05 BRT with daily_auto_enabled === false -> skipped
  await pipelineStore.saveAutomationSettings({ daily_auto_enabled: false });
  const pausedNextDay = await checkAndRunScheduledDailyPipeline(
    { force: false, ignoreScheduleWindow: false },
    {
      pipelineStore,
      stageExecutors: createMockStageExecutors(executionOrder),
      nowFn: () => new Date('2026-12-06T07:05:00.000Z'),
    },
  );
  assert.equal(pausedNextDay.executed, false);
  assert.equal(pausedNextDay.reason, 'daily_auto_disabled');

  // Re-enable -> next day runs cleanly
  await pipelineStore.saveAutomationSettings({ daily_auto_enabled: true });
  const activeNextDay = await checkAndRunScheduledDailyPipeline(
    { force: false, ignoreScheduleWindow: false },
    {
      pipelineStore,
      stageExecutors: createMockStageExecutors(executionOrder),
      nowFn: () => new Date('2026-12-06T07:10:00.000Z'),
    },
  );
  assert.equal(activeNextDay.executed, true);
  assert.deepEqual(executionOrder, [1, 2, 3, 4, 5]);
});

test('executeIngestPurchase triggers non-blocking sequential realtime NF-e chain and logs pipeline_runs with trigger nfe_realtime', async () => {
  const pipelineStore = new InMemoryPipelineOrchestratorStore();
  const sequence: string[] = [];

  let resolveRealtimeDone!: (run: PipelineRunRecord) => void;
  const realtimeDonePromise = new Promise<PipelineRunRecord>((resolve) => {
    resolveRealtimeDone = resolve;
  });

  const store = new InMemoryIngestPurchaseStore({
    globalCatalog: {
      '7898912345678': {
        id: '7898912345678',
        gtin: '7898912345678',
        gtin_source: 'sefaz',
        descricao: 'GRANOLA PREMIUM G.SQUARE TRAD 200G',
        compact_description_key: 'GRANOLAPREMIUMGSQUARETRAD200G',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Cereais e Granolas',
        produto_generico: 'Granola',
        product_type_key: 'cereais_e_granolas__granola',
        product_type_label: 'Granola',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
    },
    purchasesByUser: {
      u_rt: {
        compra_rt_1: {
          id: 'compra_rt_1',
          chave_acesso: '35261247508411000156650010000011111000012345',
          estabelecimento: 'Pão de Açúcar',
          cnpj_emissor: '47.508.411/0001-56',
          data_emissao: '2026-12-05T12:00:00.000Z',
          itens: [
            {
              descricaoOriginal: 'GRANOLAPREMIUMG.SQUARETRAD200G',
              unidade: 'UN',
              quantidade: 1,
              valorUnitario: 22.9,
            },
          ],
        },
      },
    },
  });

  const res = await executeIngestPurchase(
    { uid: 'u_rt', compraId: 'compra_rt_1', source: 'nfce' },
    store,
    {
      enableAiFallback: false,
      pipelineStore,
      autoEnrichCanonicalNodes: async () => {
        await new Promise((r) => setTimeout(r, 10));
        sequence.push('canonical_auto_enrich');
        return { enriched_count: 1 };
      },
      enrichReceiptCatalogCommercial: async ({ issuerNetwork }) => {
        sequence.push(`commercial_enrich:${issuerNetwork}`);
        return {
          total_processed: 1,
          eans_recovered: 1,
          enriched_commercial: 1,
        };
      },
      onRealtimePipelineComplete: (run) => {
        sequence.push(`logged:${run.trigger}`);
        resolveRealtimeDone(run);
      },
    },
  );

  // HTTP ingestion returns immediately without waiting for async chain
  assert.equal(res.status, 200);

  const realtimeRun = await realtimeDonePromise;
  assert.deepEqual(sequence, [
    'canonical_auto_enrich',
    'commercial_enrich:paodeacucar',
    'logged:nfe_realtime',
  ]);
  assert.equal(realtimeRun.trigger, 'nfe_realtime');
  assert.equal(realtimeRun.status, 'ok');
  assert.equal(realtimeRun.summary.eans_recovered, 1);
  assert.equal(realtimeRun.summary.commercial_enriched, 1);

  const settings = await pipelineStore.getAutomationSettings();
  assert.ok(settings.last_nfe_realtime_at);
  assert.equal(settings.last_nfe_realtime_summary?.issuer_network, 'paodeacucar');
});

test('HTTP routes GET /api/admin/pipeline/status, POST /api/admin/pipeline/run, and POST /api/cron/daily-pipeline enforce auth/RBAC/X-Cron-Secret and idempotency', async () => {
  const executionOrder: number[] = [];
  const pipelineStore = new InMemoryPipelineOrchestratorStore({
    settings: {
      daily_auto_enabled: true,
      daily_run_hour_brt: 4,
      last_daily_run_date: null,
    },
  });

  const sharedDeps = {
    apiToken: 'pipeline-admin-token',
    cronSecret: 'super-secret-cloud-scheduler-key',
    pipelineStore,
    stageExecutors: createMockStageExecutors(executionOrder),
    treeStore: {
      async listTrees() {
        return [];
      },
      async getTree() {
        return null;
      },
      async saveTree() {},
    },
    taxonomyStore: {
      async listTaxonomyNodes() {
        return [];
      },
      async getTaxonomyNode() {
        return null;
      },
      async saveTaxonomyNode() {},
      async listCatalogSummary() {
        return [];
      },
    },
    deduplicationStore: {
      async listCatalogDocs() {
        return [];
      },
      async listDeparaReferenceDocs() {
        return [];
      },
      async listShoppingListReferenceDocs() {
        return [];
      },
      async applyDeduplicationMutations() {},
    },
    catalogCommercialStore: {
      async listCatalogDocs() {
        return [];
      },
      async getCatalogDoc() {
        return null;
      },
      async patchCatalogDoc() {},
      async listTaxonomyDocs() {
        return [];
      },
      async listMarketPriceCacheDocs() {
        return [];
      },
      async listDeparaDocs() {
        return [];
      },
    },
    listAdminUsers: async () => [
      { email: 'admin@recompra.app', role: 'super_admin', active: true },
      { email: 'viewer@recompra.app', role: 'viewer', active: true },
    ],
    nowFn: () => new Date('2026-12-05T07:30:00.000Z'),
  };

  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminPipelineRouter(sharedDeps));
  app.use('/api/cron', createCronPipelineRouter(sharedDeps));

  const server = await startTestServer(app);
  try {
    // 1. Admin status rejects missing Bearer (401) and viewer RBAC (403)
    const unauthStatus = await fetch(`${server.baseUrl}/api/admin/pipeline/status`);
    assert.equal(unauthStatus.status, 401);

    const viewerStatus = await fetch(`${server.baseUrl}/api/admin/pipeline/status`, {
      headers: {
        Authorization: 'Bearer pipeline-admin-token',
        'x-admin-email': 'viewer@recompra.app',
      },
    });
    assert.equal(viewerStatus.status, 403);

    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer pipeline-admin-token',
      'x-admin-email': 'admin@recompra.app',
    };

    // 2. Admin status returns 5 stages and realtime/daily config
    const statusRes = await fetch(`${server.baseUrl}/api/admin/pipeline/status`, {
      headers: adminHeaders,
    });
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      ok: boolean;
      stages: Array<{ stage: number }>;
      realtime_nfe: { active: boolean };
      settings: { daily_run_hour_brt: number };
    };
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.stages.length, 5);
    assert.equal(statusBody.realtime_nfe.active, true);
    assert.equal(statusBody.settings.daily_run_hour_brt, 4);

    // 3. Update daily automation settings via POST /api/admin/pipeline/run
    const updateRes = await fetch(`${server.baseUrl}/api/admin/pipeline/run`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        action: 'update_settings',
        daily_auto_enabled: true,
        daily_run_hour_brt: 5,
      }),
    });
    assert.equal(updateRes.status, 200);
    const updateBody = (await updateRes.json()) as {
      ok: boolean;
      settings: { daily_run_hour_brt: number };
    };
    assert.equal(updateBody.settings.daily_run_hour_brt, 5);

    // 4. Trigger isolated Stage 2 via POST /api/admin/pipeline/run
    const stageRes = await fetch(`${server.baseUrl}/api/admin/pipeline/run`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ mode: 'stage', stage: 2 }),
    });
    assert.equal(stageRes.status, 200);
    assert.deepEqual(executionOrder, [2]);

    // 5. POST /api/cron/daily-pipeline rejects missing/wrong X-Cron-Secret (401)
    const badCron = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Secret': 'wrong-secret',
      },
      body: JSON.stringify({}),
    });
    assert.equal(badCron.status, 401);

    // 6. POST /api/cron/daily-pipeline accepts valid X-Cron-Secret (Cloud Scheduler) & runs 1..5
    executionOrder.length = 0;
    const cronRes1 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Secret': 'super-secret-cloud-scheduler-key',
      },
      body: JSON.stringify({}),
    });
    assert.equal(cronRes1.status, 200);
    const cronBody1 = (await cronRes1.json()) as {
      ok: boolean;
      executed: boolean;
      run?: { trigger: string };
    };
    assert.equal(cronBody1.executed, true);
    assert.equal(cronBody1.run?.trigger, 'daily_cron');
    assert.deepEqual(executionOrder, [1, 2, 3, 4, 5]);

    // 7. Second Cloud Scheduler call on same BRT day is idempotent (skipped)
    executionOrder.length = 0;
    const cronRes2 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Secret': 'super-secret-cloud-scheduler-key',
      },
      body: JSON.stringify({}),
    });
    assert.equal(cronRes2.status, 200);
    const cronBody2 = (await cronRes2.json()) as {
      executed: boolean;
      skipped: boolean;
      reason: string;
    };
    assert.equal(cronBody2.executed, false);
    assert.equal(cronBody2.skipped, true);
    assert.equal(cronBody2.reason, 'already_ran_today_brt');
    assert.equal(executionOrder.length, 0);

    // 8. POST /api/cron/daily-pipeline accepts Bearer super_admin with force: true
    const forceCron = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ force: true }),
    });
    assert.equal(forceCron.status, 200);
    const forceBody = (await forceCron.json()) as { executed: boolean };
    assert.equal(forceBody.executed, true);
    assert.deepEqual(executionOrder, [1, 2, 3, 4, 5]);
  } finally {
    await server.close();
  }
});

test('absorbOrphanHistoricalItemsToCatalog absorbs uncataloged purchase items across sources, classifies via gemini-3.5-flash-lite into official taxonomy, skips synthetic discovery cards, and is strictly idempotent', async () => {
  const store = new InMemoryOrphanCatalogAbsorptionStore({
    catalogDocs: [
      {
        id: '7891000100103',
        gtin: '7891000100103',
        descricao_original: 'LEITE INTEGRAL PIRACANJUBA 1L',
        compact_description_key: 'LEITEINTEGRALPIRACANJUBA1L',
        manual_override: true,
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite Integral',
        product_type_key: 'leites__leite_integral',
      },
    ],
    taxonomyNodes: [
      {
        product_type_key: 'limpeza_lavanderia__agua_sanitaria',
        product_type_label: 'Água Sanitária',
        categoria_macro: 'Limpeza e lavanderia',
        subcategoria: 'Lavanderia',
        produto_generico: 'Água Sanitária',
        onde_guardamos_efetivo: 'Área de serviço',
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
      },
      {
        product_type_key: 'queijos__queijo_parmesao',
        product_type_label: 'Queijo Parmesão',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Queijos',
        produto_generico: 'Queijo Parmesão',
        onde_guardamos_efetivo: 'Geladeira',
        dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
      },
      {
        product_type_key: 'hortifruti__cebola',
        product_type_label: 'Cebola',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Legumes e Tubérculos',
        produto_generico: 'Cebola',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
        dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
      },
    ],
    historicalItems: [
      // Já existe no catálogo (manual_override) -> deve ser ignorado sem sobrescrever
      {
        source: 'recompra_admin_itens',
        sourceDocId: 'adm_existing',
        raw: {
          descricao_original: 'LEITE INTEGRAL PIRACANJUBA 1L',
          gtin: '7891000100103',
        },
      },
      // Órfão em recompra_admin_itens + user_compras (mesmo item com código interno não-GTIN) -> cria apenas 1 doc
      {
        source: 'recompra_admin_itens',
        sourceDocId: 'adm_orphan_1',
        raw: {
          descricao_original: 'QA AGUA SANITARIA 5L',
          codigo_original: '1225245',
          tipo_codigo: 'CODIGO_INTERNO',
          embalagem_valor: 5,
          embalagem_unidade: 'L',
          estabelecimento: 'Pão de Açúcar',
        },
      },
      {
        source: 'user_compras',
        sourceDocId: 'c1__0',
        uid: 'u1',
        raw: {
          descricaoOriginal: 'QA AGUA SANITARIA 5L',
          codigoProduto: '147500106', // código interno 9 dígitos -> nunca deve virar GTIN
          unidade: 'UN',
          mercado: 'Pão de Açúcar',
        },
      },
      // Órfão com EAN-13 válido e já classificado na taxonomia oficial
      {
        source: 'user_itens_expandidos',
        sourceDocId: 'exp_1',
        uid: 'u1',
        raw: {
          descricao_original: 'QJ PARM F VIG 200G',
          ean: '7896625210664',
          product_type_key: 'queijos__queijo_parmesao',
          mercado: 'Mambo',
        },
      },
      // Órfão pesável em user_compras_itens
      {
        source: 'user_compras_itens',
        sourceDocId: 'c2/i1',
        uid: 'u1',
        raw: {
          descricao_original: 'CEBOLA GRANEL KG',
          unidade_medida: 'KG',
        },
      },
      // Cartão sintético de descoberta em user_products -> NÃO deve poluir o catálogo master
      {
        source: 'user_products',
        sourceDocId: 'prod_occ_occ_praia_cerveja_lata_123',
        uid: 'u1',
        raw: {
          barcode: 'occ::occ_praia_cerveja_lata',
          name: 'Cerveja Puro Malte Corona / Stella Pack 6x350ml',
          origem_cadastro: 'sugestao_descoberta',
          status_compra: 'nunca_comprado',
          historico_nfce_confirmado: false,
          total_compras_ocorrencias: 0,
        },
      },
    ],
  });

  const aiCalls: string[] = [];
  const firstRun = await absorbOrphanHistoricalItemsToCatalog(
    { dryRun: false },
    {
      store,
      aiClassifier: async (input) => {
        aiCalls.push(input.descricao ?? '');
        if ((input.descricao ?? '').includes('AGUA SANITARIA')) {
          return {
            categoria_macro: 'Limpeza e lavanderia',
            subcategoria: 'Lavanderia',
            produto_generico: 'Água Sanitária',
            product_type_key: 'limpeza_lavanderia__agua_sanitaria',
            product_type_label: 'Água Sanitária',
            onde_guardamos_efetivo: 'Área de serviço',
            model: 'gemini-3.5-flash-lite',
            source: 'gemini',
          };
        }
        return {
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Legumes e Tubérculos',
          produto_generico: 'Cebola',
          product_type_key: 'hortifruti__cebola',
          product_type_label: 'Cebola',
          onde_guardamos_efetivo: 'Bancada/Fruteira',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      },
      nowFn: () => new Date('2026-12-07T12:00:00.000Z'),
    },
  );

  assert.equal(firstRun.ok, true);
  assert.equal(firstRun.orphansDetected, 3);
  assert.equal(firstRun.absorbedCount, 3);
  assert.equal(firstRun.classifiedByAiCount, 2);
  assert.equal(firstRun.classifiedFromExistingTaxonomyCount, 1);
  assert.equal(firstRun.skippedAlreadyInCatalog, 1);
  assert.equal(firstRun.skippedSyntheticOrInvalid, 1);
  assert.equal(aiCalls.length, 2);

  // Verifica registro absorvido sem GTIN (rejeitou código interno 147500106)
  const aguaDoc = store.catalogDocs.get('SKU_QAAGUASANITARIA5L');
  assert.ok(aguaDoc, 'Deve criar doc canônico por compact_description_key');
  assert.equal(aguaDoc.gtin, null);
  assert.equal(aguaDoc.doc_key_type, 'generic');
  assert.equal(aguaDoc.product_type_key, 'limpeza_lavanderia__agua_sanitaria');
  assert.equal(aguaDoc.storage_location, 'Área de serviço');
  assert.equal(aguaDoc.net_quantity, '5L');
  assert.equal(aguaDoc.measurement_unit, 'l');

  // Verifica registro absorvido com EAN-13 válido
  const queijoDoc = store.catalogDocs.get('7896625210664');
  assert.ok(queijoDoc, 'Deve criar doc canônico usando GTIN válido como docId');
  assert.equal(queijoDoc.gtin, '7896625210664');
  assert.equal(queijoDoc.doc_key_type, 'gtin');
  assert.equal(queijoDoc.product_type_key, 'queijos__queijo_parmesao');
  assert.equal(queijoDoc.net_quantity, '200g');

  // Verifica registro manual_override intacto
  assert.equal(store.catalogDocs.get('7891000100103')?.manual_override, true);

  // Segunda execução deve ser estritamente idempotente (0 novos órfãos)
  const secondRun = await absorbOrphanHistoricalItemsToCatalog(
    { dryRun: false, useAiClassification: false },
    { store },
  );
  assert.equal(secondRun.orphansDetected, 0);
  assert.equal(secondRun.absorbedCount, 0);
});

test('Stage 2 runs orphan historical absorption strictly BEFORE deduplicateGlobalCatalogSkus and POST /api/admin/catalog/sync-users absorbs orphans automatically on full sync', async () => {
  const order: string[] = [];
  const pipelineStore = new InMemoryPipelineOrchestratorStore();

  const stage2Run = await runPipelineStage(
    2,
    { trigger: 'manual_stage' },
    {
      pipelineStore,
      orphanAbsorptionExecutor: async () => {
        order.push('absorb_orphans');
        return {
          ok: true,
          dryRun: false,
          scannedSources: {
            recompra_admin_itens: 5,
            products: 0,
            user_products: 0,
            user_compras: 5,
            user_compras_itens: 0,
            user_itens_expandidos: 5,
          },
          totalHistoricalItemsScanned: 15,
          skippedSyntheticOrInvalid: 0,
          skippedAlreadyInCatalog: 12,
          orphansDetected: 3,
          absorbedCount: 3,
          classifiedByAiCount: 2,
          classifiedFromExistingTaxonomyCount: 1,
          classifiedByFallbackCount: 0,
          failedCount: 0,
          createdCatalogIds: ['SKU_ITEM1', 'SKU_ITEM2', '7896625210664'],
          items: [],
        };
      },
      stageExecutors: {
        2: async () => {
          order.push('deduplicate_skus');
          return {
            ok: true,
            dryRun: false,
            totalScanned: 118,
            duplicateGroupsCount: 1,
            mergedCount: 1,
            updatedDeparaRefs: 0,
            updatedShoppingListRefs: 0,
            groups: [],
          };
        },
      },
    },
  );

  assert.deepEqual(order, ['absorb_orphans', 'deduplicate_skus']);
  assert.equal(stage2Run.status, 'ok');
  assert.equal(stage2Run.stages[0]?.summary.orphans_absorbed, 3);
  assert.equal(stage2Run.stages[0]?.summary.orphans_classified_ai, 2);
  assert.equal(stage2Run.stages[0]?.summary.merged_count, 1);

  // Testa POST /api/admin/catalog/sync-users absorvendo órfãos automaticamente na sincronização completa
  const syncOrder: string[] = [];
  const propStore = new InMemoryCatalogPropagationStore({ catalog: [], users: [] });
  const adminRouter = createAdminOperationsRouter({
    apiToken: 'sync-token',
    propagationStore: propStore,
    orphanAbsorptionExecutor: async () => {
      syncOrder.push('sync_absorb_orphans');
      return {
        ok: true,
        dryRun: false,
        scannedSources: {
          recompra_admin_itens: 2,
          products: 0,
          user_products: 0,
          user_compras: 0,
          user_compras_itens: 0,
          user_itens_expandidos: 0,
        },
        totalHistoricalItemsScanned: 2,
        skippedSyntheticOrInvalid: 0,
        skippedAlreadyInCatalog: 1,
        orphansDetected: 1,
        absorbedCount: 1,
        classifiedByAiCount: 1,
        classifiedFromExistingTaxonomyCount: 0,
        classifiedByFallbackCount: 0,
        failedCount: 0,
        createdCatalogIds: ['SKU_NOVOITEM'],
        items: [],
      };
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  const server = await startTestServer(app);
  try {
    // dry_run: true NÃO deve rodar absorção
    const dryRes = await fetch(`${server.baseUrl}/api/admin/catalog/sync-users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sync-token',
      },
      body: JSON.stringify({ dry_run: true }),
    });
    assert.equal(dryRes.status, 200);
    assert.equal(syncOrder.length, 0);

    // Full sync (dry_run: false) DEVE rodar absorção automaticamente
    const fullRes = await fetch(`${server.baseUrl}/api/admin/catalog/sync-users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sync-token',
      },
      body: JSON.stringify({ dry_run: false }),
    });
    assert.equal(fullRes.status, 200);
    const fullBody = (await fullRes.json()) as {
      ok: boolean;
      orphan_absorption: { absorbedCount: number } | null;
      propagation: { executed: boolean };
    };
    assert.equal(fullBody.ok, true);
    assert.deepEqual(syncOrder, ['sync_absorb_orphans']);
    assert.equal(fullBody.orphan_absorption?.absorbedCount, 1);
    assert.equal(fullBody.propagation.executed, true);
  } finally {
    await server.close();
  }
});

test('validateSefazUrl enforces official HTTPS SEFAZ/SVRS domains and blocks unsafe targets', () => {
  assert.ok(
    validateSefazUrl(
      'https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=3526',
    ),
  );
  assert.ok(
    validateSefazUrl('https://dfe-portal.svrs.rs.gov.br/Dfe/QrCodeNFce?p=4326'),
  );
  assert.equal(
    validateSefazUrl('http://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica'),
    null,
  );
  assert.equal(validateSefazUrl('https://127.0.0.1/sefaz'), null);
  assert.equal(validateSefazUrl('https://localhost/sefaz'), null);
  assert.equal(validateSefazUrl('https://evil.example.com/nfce'), null);
});

test('fetchAndParseSefazFiscalDetails navigates DANFE resumido -> Visualizar em Abas -> Produtos / Servicos, extracts full fiscal fields + net price, and discards checkout bags while keeping trash bags', async () => {
  const accessKey = '35260547508411000156650010001234561123456789';
  const danfeHtml = `
    <html>
      <body>
        <form id="form1" method="post" action="./ConsultaQRCode.aspx?p=${accessKey}|2|1|1|ABC">
          <input type="hidden" name="__VIEWSTATE" value="VS_TOKEN_123" />
          <input type="hidden" name="__EVENTVALIDATION" value="EV_TOKEN_456" />
          <div class="txtTopo">COMPANHIA BRASILEIRA DE DISTRIBUICAO</div>
          <input type="submit" name="btnVisualizarAbas" value="Visualizar em Abas" />
          <table id="tabResult">
            <tr><td><span class="txtTit">LEITE INTEGRAL PIRACANJUBA 1L</span></td></tr>
          </table>
        </form>
      </body>
    </html>
  `;

  const tabbedHtml = `
    <html>
      <body>
        <div id="Emitente">
          <label>Razão Social</label><span>COMPANHIA BRASILEIRA DE DISTRIBUICAO</span>
          <label>CNPJ</label><span>47.508.411/0001-56</span>
        </div>
        <div id="Prod">
          <table class="toggle box">
            <tr>
              <td class="fixo-prod-serv-numero">1</td>
              <td class="fixo-prod-serv-descricao">LEITE INTEGRAL PIRACANJUBA 1L</td>
              <td class="fixo-prod-serv-qtd">2,0000</td>
              <td class="fixo-prod-serv-uc">UN</td>
              <td class="fixo-prod-serv-vb">12,00</td>
            </tr>
          </table>
          <table class="toggable box">
            <tr>
              <td><label>Código do Produto</label><span>147500106</span></td>
              <td><label>Código NCM</label><span>04012010</span></td>
              <td><label>Código CEST</label><span>1701600</span></td>
              <td><label>CFOP</label><span>5405</span></td>
              <td><label>Código EAN Comercial</label><span>7898215151784</span></td>
              <td><label>Código EAN Tributável</label><span>7898215151784</span></td>
              <td><label>Valor Unitário de Comercialização</label><span>6,0000</span></td>
              <td><label>Valor do Desconto</label><span>1,50</span></td>
            </tr>
          </table>

          <table class="toggle box">
            <tr>
              <td class="fixo-prod-serv-numero">2</td>
              <td class="fixo-prod-serv-descricao">PEITO DE FRANGO BANDEJA KG</td>
              <td class="fixo-prod-serv-qtd">0,850</td>
              <td class="fixo-prod-serv-uc">KG</td>
              <td class="fixo-prod-serv-vb">25,50</td>
            </tr>
          </table>
          <table class="toggable box">
            <tr>
              <td><label>Código do Produto</label><span>200991</span></td>
              <td><label>Código NCM</label><span>02071400</span></td>
              <td><label>CFOP</label><span>5102</span></td>
              <td><label>Código EAN Comercial</label><span>2009910008501</span></td>
              <td><label>Código EAN Tributável</label><span>SEM GTIN</span></td>
              <td><label>Valor Unitário de Comercialização</label><span>30,0000</span></td>
              <td><label>Valor do Desconto</label><span>0,00</span></td>
            </tr>
          </table>

          <table class="toggle box">
            <tr>
              <td class="fixo-prod-serv-numero">3</td>
              <td class="fixo-prod-serv-descricao">SACOLA PLASTICA BIODEGRADAVEL</td>
              <td class="fixo-prod-serv-qtd">2,0000</td>
              <td class="fixo-prod-serv-uc">UN</td>
              <td class="fixo-prod-serv-vb">0,30</td>
            </tr>
          </table>
          <table class="toggable box">
            <tr>
              <td><label>Código do Produto</label><span>999001</span></td>
              <td><label>Código NCM</label><span>39232190</span></td>
              <td><label>Código EAN Comercial</label><span>SEM GTIN</span></td>
              <td><label>Valor Unitário de Comercialização</label><span>0,1500</span></td>
              <td><label>Valor do Desconto</label><span>0,00</span></td>
            </tr>
          </table>

          <table class="toggle box">
            <tr>
              <td class="fixo-prod-serv-numero">4</td>
              <td class="fixo-prod-serv-descricao">SACO DE LIXO 50L ROLO 30UN</td>
              <td class="fixo-prod-serv-qtd">1,0000</td>
              <td class="fixo-prod-serv-uc">UN</td>
              <td class="fixo-prod-serv-vb">14,90</td>
            </tr>
          </table>
          <table class="toggable box">
            <tr>
              <td><label>Código do Produto</label><span>55123</span></td>
              <td><label>Código NCM</label><span>39232190</span></td>
              <td><label>Código EAN Comercial</label><span>7891000100103</span></td>
              <td><label>Valor Unitário de Comercialização</label><span>14,9000</span></td>
              <td><label>Valor do Desconto</label><span>0,00</span></td>
            </tr>
          </table>
        </div>
      </body>
    </html>
  `;

  const requests: Array<{ method: string; cookie: string | null; body: string | null }> = [];
  const mockFetch: SefazFetchLike = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const headersMap = new Headers(init?.headers);
    const bodyText = typeof init?.body === 'string' ? init.body : null;
    requests.push({
      method,
      cookie: headersMap.get('cookie'),
      body: bodyText,
    });

    if (method === 'GET') {
      return {
        ok: true,
        status: 200,
        url: String(input),
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'set-cookie' ? 'ASP.NET_SessionId=sess123; path=/' : null,
          getSetCookie: () => ['ASP.NET_SessionId=sess123; path=/'],
        },
        text: async () => danfeHtml,
      };
    }

    assert.ok(bodyText?.includes('btnVisualizarAbas='), 'POST deve enviar submit Visualizar em Abas');
    assert.ok(bodyText?.includes('__VIEWSTATE=VS_TOKEN_123'), 'POST deve preservar __VIEWSTATE');
    assert.equal(headersMap.get('cookie'), 'ASP.NET_SessionId=sess123');
    return {
      ok: true,
      status: 200,
      url: String(input),
      headers: {
        get: () => null,
        getSetCookie: () => [],
      },
      text: async () => tabbedHtml,
    };
  };

  const parsed = await fetchAndParseSefazFiscalDetails(
    {
      accessKey,
      qrUrl: `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${accessKey}|2|1|1|ABC`,
    },
    { fetchFn: mockFetch },
  );

  assert.equal(requests.length, 2);
  assert.equal(parsed.portal, 'sefaz_sp');
  assert.equal(parsed.sourceMode, 'tabbed_html');
  assert.equal(parsed.navigatedToTabs, true);
  assert.equal(parsed.emitterCnpj, '47508411000156');
  assert.equal(parsed.discardedBagsCount, 1);
  assert.equal(parsed.items.length, 3);

  const leite = parsed.items[0]!;
  assert.equal(leite.gtin, '7898215151784');
  assert.equal(leite.ncm, '04012010');
  assert.equal(leite.cest, '1701600');
  assert.equal(leite.cfop, '5405');
  assert.equal(leite.cProd, '147500106');
  assert.equal(leite.qCom, 2);
  assert.equal(leite.vProd, 12);
  assert.equal(leite.vDesc, 1.5);
  assert.equal(leite.vNet, 10.5);
  assert.equal(leite.vUnNet, 5.25);

  const frango = parsed.items[1]!;
  assert.equal(frango.gtin, null, 'Código de balança iniciado em 2 deve ser ignorado');
  assert.equal(frango.ncm, '02071400');

  const sacoLixo = parsed.items[2]!;
  assert.equal(sacoLixo.xProd, 'SACO DE LIXO 50L ROLO 30UN');
  assert.equal(sacoLixo.gtin, '7891000100103');
  assert.equal(sacoLixo.discardedAsCheckoutBag, false);
});

test('isDiscardableCheckoutBagItem and executeIngestPurchase discard plastic/biodegradable/reusable bags without polluting catalog or consumption history, while preserving trash bags', async () => {
  assert.equal(
    isDiscardableCheckoutBagItem({ descricao: 'SACOLA PLASTICA', ncm: '39232190' }),
    true,
  );
  assert.equal(
    isDiscardableCheckoutBagItem({ descricao: 'SACOLA BIODEGRADAVEL VERDE' }),
    true,
  );
  assert.equal(
    isDiscardableCheckoutBagItem({ descricao: 'SACOLA RETORNÁVEL MERCADO' }),
    true,
  );
  assert.equal(
    isDiscardableCheckoutBagItem({ descricao: 'SACO DE LIXO 50L ROLO', ncm: '39232190' }),
    false,
  );

  const ingestStore = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      u_bag_test: {
        '35260547508411000156650010009998881123456780': {
          id: '35260547508411000156650010009998881123456780',
          chave_acesso: '35260547508411000156650010009998881123456780',
          cnpj_emissor: '47508411000156',
          estabelecimento: 'Pão de Açúcar',
          data_emissao: '2026-12-07T14:00:00.000Z',
          itens: [
            {
              codigo: '999001',
              descricaoOriginal: 'SACOLA PLASTICA',
              ncm: '39232190',
              quantidade: 3,
              unidade: 'UN',
              valorTotal: 0.45,
            },
            {
              codigo: '999002',
              descricaoOriginal: 'SACOLA BIODEGRADAVEL',
              quantidade: 2,
              unidade: 'UN',
              valorTotal: 0.4,
            },
            {
              ean: '7891000100103',
              codigo: '55123',
              descricaoOriginal: 'SACO DE LIXO 50L ROLO 30UN',
              ncm: '39232190',
              quantidade: 1,
              unidade: 'UN',
              valorTotal: 14.9,
            },
          ],
        },
      },
    },
  });
  const result = await executeIngestPurchase(
    {
      uid: 'u_bag_test',
      compraId: '35260547508411000156650010009998881123456780',
      source: 'nfce',
    },
    ingestStore,
    { enableAiFallback: false },
  );

  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.classifiedItemsCount, 1);
  assert.equal(ingestStore.globalCatalog.size, 1);
  assert.ok(ingestStore.globalCatalog.has('7891000100103'));
  const repo = ingestStore.recompraReposByUser.get('u_bag_test');
  const normalized = repo ? Array.from(repo.normalizedItems.values()) : [];
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0]?.ingestion.descricao_original, 'SACO DE LIXO 50L ROLO 30UN');
});

test('POST /api/admin/reprocess-sefaz-details is removed from admin pipeline router (returns 404)', async () => {
  const router = createAdminPipelineRouter({
    apiToken: 'super-admin-token',
    listAdminUsers: async () => [
      { email: 'admin@recompra.app', role: 'super_admin', active: true },
    ],
  });

  const app = express();
  app.use(express.json());
  app.use('/api/admin', router);
  const server = await startTestServer(app);
  try {
    const res = await fetch(`${server.baseUrl}/api/admin/reprocess-sefaz-details`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super-admin-token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: JSON.stringify({ limit: 10 }),
    });
    assert.equal(res.status, 404);
  } finally {
    await server.close();
  }
});

test('Stage 2 absorbOrphanHistoricalItemsToCatalog absorbs Mobile items and reclassifies existing unclassified docs via gemini-3.5-flash-lite into official taxonomy without ever leaving Não classificado', async () => {
  const store = new InMemoryOrphanCatalogAbsorptionStore({
    catalogDocs: [
      // Já existe no catálogo mas estava "Não classificado" (sem manual_override) -> deve ser reclassificado pela IA
      {
        id: 'SKU_PINHOBRILSILVPLUS',
        descricao_original: 'PINHO BRIL SILV PLUS',
        compact_description_key: 'PINHOBRILSILVPLUS',
        categoria_macro: 'Não classificado',
        subcategoria: '',
        produto_generico: '',
        product_type_key: 'nao_classificado',
        needs_curation: true,
        manual_override: false,
      },
      // Manual override deve ficar intacto
      {
        id: 'SKU_MANUAL_LOCKED',
        descricao_original: 'ITEM MANUAL TRAVADO',
        compact_description_key: 'ITEMMANUALTRAVADO',
        categoria_macro: 'Não classificado',
        product_type_key: '',
        manual_override: true,
      },
    ],
    taxonomyNodes: [
      {
        product_type_key: 'cafes__cafe_em_capsula',
        product_type_label: 'Café em Cápsula',
        categoria_macro: 'Padaria e café da manhã',
        subcategoria: 'Cafés e Chás',
        produto_generico: 'Café em Cápsula',
        onde_guardamos_efetivo: 'Despensa/Armário',
        dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
      },
      {
        product_type_key: 'limpeza_superficies__desinfetante',
        product_type_label: 'Desinfetante',
        categoria_macro: 'Limpeza e lavanderia',
        subcategoria: 'Limpeza Pesada',
        produto_generico: 'Desinfetante',
        onde_guardamos_efetivo: 'Área de serviço',
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
      },
      {
        product_type_key: 'limpeza_superficies__limpador_multiuso',
        product_type_label: 'Limpador Multiuso',
        categoria_macro: 'Limpeza e lavanderia',
        subcategoria: 'Limpeza Pesada',
        produto_generico: 'Limpador Multiuso',
        onde_guardamos_efetivo: 'Área de serviço',
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
      },
    ],
    historicalItems: [
      {
        source: 'user_compras',
        sourceDocId: 'mob_1__0',
        uid: 'u_mob',
        raw: { descricaoOriginal: 'STARBUCKS NSP COLOMB', unidade: 'UN' },
      },
      {
        source: 'user_compras',
        sourceDocId: 'mob_1__1',
        uid: 'u_mob',
        raw: { descricaoOriginal: 'LIM PS VEJ LIM 950ML', unidade: 'UN' },
      },
    ],
  });

  const result = await absorbOrphanHistoricalItemsToCatalog(
    { dryRun: false, useAiClassification: true, reclassifyUnclassifiedExisting: true },
    {
      store,
      aiClassifier: async (input) => {
        const desc = (input.descricao ?? '').toUpperCase();
        if (desc.includes('STARBUCKS')) {
          return {
            categoria_macro: 'Padaria e café da manhã',
            subcategoria: 'Cafés e Chás',
            produto_generico: 'Café em Cápsula',
            product_type_key: 'cafes__cafe_em_capsula',
            product_type_label: 'Café em Cápsula',
            onde_guardamos_efetivo: 'Despensa/Armário',
            model: 'gemini-3.5-flash-lite',
            source: 'gemini',
          };
        }
        if (desc.includes('PINHO')) {
          return {
            categoria_macro: 'Limpeza e lavanderia',
            subcategoria: 'Limpeza Pesada',
            produto_generico: 'Desinfetante',
            // Mesmo com slug ligeiramente diferente, deve encaixar no nó oficial via score léxico
            product_type_key: 'limpeza__desinfetante_pinho',
            product_type_label: 'Desinfetante',
            onde_guardamos_efetivo: 'Área de serviço',
            model: 'gemini-3.5-flash-lite',
            source: 'gemini',
          };
        }
        return {
          categoria_macro: 'Limpeza e lavanderia',
          subcategoria: 'Limpeza Pesada',
          produto_generico: 'Limpador Multiuso',
          product_type_key: 'limpeza_superficies__limpador_multiuso',
          product_type_label: 'Limpador Multiuso',
          onde_guardamos_efetivo: 'Área de serviço',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      },
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.absorbedCount, 2);
  assert.equal(result.reclassifiedExistingCount, 1);

  const starbucks = store.catalogDocs.get('SKU_STARBUCKSNSPCOLOMB');
  assert.equal(starbucks?.product_type_key, 'cafes__cafe_em_capsula');
  assert.equal(starbucks?.needs_curation, false);

  const veja = store.catalogDocs.get('SKU_LIMPSVEJLIM950ML');
  assert.equal(veja?.product_type_key, 'limpeza_superficies__limpador_multiuso');
  assert.equal(veja?.net_quantity, '950ml');
  assert.equal(veja?.needs_curation, false);

  const pinho = store.catalogDocs.get('SKU_PINHOBRILSILVPLUS');
  assert.equal(pinho?.product_type_key, 'limpeza_superficies__desinfetante');
  assert.equal(pinho?.category_macro, 'Limpeza e lavanderia');
  assert.equal(pinho?.needs_curation, false);

  const locked = store.catalogDocs.get('SKU_MANUAL_LOCKED');
  assert.equal(locked?.manual_override, true);
  assert.equal(locked?.product_type_key, '', 'manual_override=true jamais pode ser reclassificado');
});

test('SEFAZ-SP: preserva Set-Cookie em redirect 302, envia __VIEWSTATE/__VIEWSTATEGENERATOR/__EVENTVALIDATION no POST "Visualizar em Abas" e bloqueia redirect SSRF', async () => {
  const accessKey = '35261147508411030730651230003808101162734274';
  const qrUrl = `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${accessKey}|2|1|1|ABCDEF123456`;

  const capturedCalls: Array<{
    url: string;
    method: string;
    cookie: string | null;
    origin: string | null;
    referer: string | null;
    body: string | null;
  }> = [];

  const mockFetch: SefazFetchLike = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headersObj = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === 'string' ? init.body : null;
    capturedCalls.push({
      url,
      method,
      cookie: headersObj.Cookie ?? null,
      origin: headersObj.Origin ?? null,
      referer: headersObj.Referer ?? null,
      body,
    });

    // Hop 1: 302 redirect com dois cookies combinados em um único header contendo data Expires com vírgula
    if (capturedCalls.length === 1) {
      return {
        ok: false,
        status: 302,
        url,
        headers: {
          get: (name: string) => {
            const lower = name.toLowerCase();
            if (lower === 'location') {
              return '/NFCeConsultaPublica/Paginas/ConsultaPublica.aspx?sid=1';
            }
            if (lower === 'set-cookie') {
              return 'ASP.NET_SessionId=sess_sp_999; Expires=Mon, 08 Dec 2026 12:00:00 GMT; Path=/; HttpOnly, BIGipServerNFCe=pool_42; Path=/';
            }
            return null;
          },
        },
        text: async () => '',
      };
    }

    // Hop 2: DANFE resumido com inputs hidden (incluindo atributo sem aspas) + botão "Visualizar em Abas"
    if (capturedCalls.length === 2) {
      return {
        ok: true,
        status: 200,
        url,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'set-cookie' ? 'CSRF_SP=tok_abc; Path=/' : null,
        },
        text: async () => `
          <html><body>
            <form action="ConsultaPublica.aspx?sid=1" method="post">
              <input type=hidden name="__VIEWSTATE" value="VS_TOKEN_001==" />
              <input type="hidden" name="__VIEWSTATEGENERATOR" value="GEN_SP_77" />
              <input type='hidden' name='__EVENTVALIDATION' value='EV_VALID_999' />
              <button type="submit" name="btnVisualizarAbas">Visualizar em Abas</button>
            </form>
            <table>
              <tr id="Item + 1"><span class="txtTit">AZEITE EV GALLO 500ML</span></tr>
            </table>
          </body></html>
        `,
      };
    }

    // Hop 3: POST "Visualizar em Abas" -> retorna HTML da aba "Produtos / Serviços"
    return {
      ok: true,
      status: 200,
      url,
      headers: { get: () => null },
      text: async () => `
        <html><body>
          <div id="Emitente"><td>CNPJ</td><span>47.508.411/0307-30</span><td>Razão Social</td><span>PAO DE ACUCAR</span></div>
          <div id="Prod">
            <table class="toggle box">
              <tr>
                <td class="fixo-prod-serv-numero"><span>1</span></td>
                <td class="fixo-prod-serv-descricao"><span>AZEITE EV GALLO 500ML</span></td>
                <td class="fixo-prod-serv-qtd"><span>1,0000</span></td>
                <td class="fixo-prod-serv-uc"><span>UN</span></td>
                <td class="fixo-prod-serv-vb"><span>49,90</span></td>
              </tr>
            </table>
            <table class="toggable box">
              <tr>
                <td><label>Código do Produto</label><span>102030</span></td>
                <td><label>Código NCM</label><span>15091000</span></td>
                <td><label>Código EAN Comercial</label><span>5601020304052</span></td>
                <td><label>Valor do Desconto</label><span>5,00</span></td>
                <td><label>Valor Unitário de Comercialização</label><span>49,90</span></td>
              </tr>
            </table>
          </div>
        </body></html>
      `,
    };
  };

  // Verifica extração robusta de hidden fields mesmo com aspas simples ou sem aspas
  const hidden = extractHiddenFormFields(
    `<input type=hidden name="__VIEWSTATE" value="VS1" /><input id="__EVENTVALIDATION" type='hidden' value='EV1' />`,
  );
  assert.equal(hidden.get('__VIEWSTATE'), 'VS1');
  assert.equal(hidden.get('__EVENTVALIDATION'), 'EV1');

  const parsed = await fetchAndParseSefazFiscalDetails(
    { accessKey, qrUrl },
    { fetchFn: mockFetch, timeoutMs: 5000 },
  );

  assert.equal(capturedCalls.length, 3);
  // Hop 2 recebeu ambos os cookies capturados no 302
  assert.ok(capturedCalls[1]?.cookie?.includes('ASP.NET_SessionId=sess_sp_999'));
  assert.ok(capturedCalls[1]?.cookie?.includes('BIGipServerNFCe=pool_42'));
  // Hop 3 (POST "Visualizar em Abas") preservou todos os cookies + Origin + Referer + ViewState completo
  assert.equal(capturedCalls[2]?.method, 'POST');
  assert.ok(capturedCalls[2]?.cookie?.includes('ASP.NET_SessionId=sess_sp_999'));
  assert.ok(capturedCalls[2]?.cookie?.includes('CSRF_SP=tok_abc'));
  assert.equal(capturedCalls[2]?.origin, 'https://www.nfce.fazenda.sp.gov.br');
  assert.ok(capturedCalls[2]?.referer?.includes('ConsultaPublica.aspx'));
  const postParams = new URLSearchParams(capturedCalls[2]?.body ?? '');
  assert.equal(postParams.get('__VIEWSTATE'), 'VS_TOKEN_001==');
  assert.equal(postParams.get('__VIEWSTATEGENERATOR'), 'GEN_SP_77');
  assert.equal(postParams.get('__EVENTVALIDATION'), 'EV_VALID_999');
  assert.equal(postParams.get('btnVisualizarAbas'), 'Visualizar em Abas');

  assert.equal(parsed.sourceMode, 'tabbed_html');
  assert.equal(parsed.navigatedToTabs, true);
  assert.equal(parsed.cookiesCapturedCount, 3);
  assert.ok(parsed.viewStateFieldsSent?.includes('__VIEWSTATE'));
  assert.ok(parsed.viewStateFieldsSent?.includes('__VIEWSTATEGENERATOR'));
  assert.ok(parsed.viewStateFieldsSent?.includes('__EVENTVALIDATION'));
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0]?.gtin, '5601020304052');
  assert.equal(parsed.items[0]?.ncm, '15091000');
  assert.equal(parsed.items[0]?.cProd, '102030');
  assert.equal(parsed.items[0]?.vDesc, 5);
  assert.equal(parsed.items[0]?.vNet, 44.9);

  // Validação SSRF: redirect 302 para host externo fora da allowlist SEFAZ deve ser bloqueado
  const ssrfRedirectFetch: SefazFetchLike = async () => ({
    ok: false,
    status: 302,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'location' ? 'https://evil.example.com/steal' : null,
    },
    text: async () => '',
  });
  await assert.rejects(
    () => fetchAndParseSefazFiscalDetails({ accessKey, qrUrl }, { fetchFn: ssrfRedirectFetch }),
    /allowlist oficial SEFAZ\/SVRS bloqueado/i,
  );
});

test('reprocessSefazFiscalDetails: registra log claro de URLs válidas, subcoleções descobertas e itens detalhados lidos', async () => {
  const accessKey = '35261147508411030730651230003808101162734274';
  const qrUrl = `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${accessKey}|2|1|1|HASH999`;

  const store = new InMemorySefazReprocessStore({
    receipts: [
      {
        accessKey,
        qrUrl,
        cnpj: '47508411030730',
        estabelecimento: 'Pão de Açúcar',
        sources: ['users_cupons_nfce'],
        userPurchaseRefs: [
          {
            uid: 'u_pda',
            collectionName: 'cupons_nfce',
            compraDocId: accessKey,
          },
        ],
      },
    ],
    catalogDocs: [],
    taxonomyNodes: [
      {
        product_type_key: 'oleos_azeites__azeite_de_oliva',
        product_type_label: 'Azeite de Oliva',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Óleos e Azeites',
        produto_generico: 'Azeite de Oliva',
        onde_guardamos_efetivo: 'Despensa/Armário',
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'ml' },
      },
    ],
    userPurchases: {
      [`u_pda/cupons_nfce/${accessKey}`]: {
        chave_acesso: accessKey,
        urlNfe: qrUrl,
        itens: [{ descricao: 'AZEITE EV GALLO 500ML', valorTotal: 49.9 }],
      },
    },
  });

  const mockFetch: SefazFetchLike = async () => ({
    ok: true,
    status: 200,
    url: qrUrl,
    headers: { get: () => 'ASP.NET_SessionId=pda_sess; Path=/' },
    text: async () => `
      <div id="Prod">
        <table class="toggle box">
          <tr>
            <td class="fixo-prod-serv-numero"><span>1</span></td>
            <td class="fixo-prod-serv-descricao"><span>AZEITE EV GALLO 500ML</span></td>
            <td class="fixo-prod-serv-qtd"><span>1,0000</span></td>
            <td class="fixo-prod-serv-uc"><span>UN</span></td>
            <td class="fixo-prod-serv-vb"><span>49,90</span></td>
          </tr>
        </table>
        <table class="toggable box">
          <tr>
            <td><label>Código do Produto</label><span>102030</span></td>
            <td><label>Código NCM</label><span>15091000</span></td>
            <td><label>Código EAN Comercial</label><span>5601020304052</span></td>
            <td><label>Valor do Desconto</label><span>4,90</span></td>
          </tr>
        </table>
      </div>
    `,
  });

  const result = await reprocessSefazFiscalDetails(
    { limit: 10, dryRun: false },
    {
      store,
      fetchFn: mockFetch,
      aiClassifier: async () => ({
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Óleos e Azeites',
        produto_generico: 'Azeite de Oliva',
        product_type_key: 'oleos_azeites__azeite_de_oliva',
        product_type_label: 'Azeite de Oliva',
        onde_guardamos_efetivo: 'Despensa/Armário',
        model: 'gemini-3.5-flash-lite',
        source: 'gemini',
      }),
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.receipts_found, 1);
  assert.equal(result.receipts_with_valid_url, 1);
  assert.equal(result.receipts_navigated_to_tabs, 1);
  assert.equal(result.detailed_items_read, 1);
  assert.deepEqual(result.discovered_user_subcollections, ['cupons_nfce']);
  assert.ok(result.execution_log.length >= 4);
  assert.ok(result.execution_log.some((l) => l.includes('URL direta do QR Code SEFAZ')));
  assert.ok(result.execution_log.some((l) => l.includes('cupons_nfce')));
  assert.equal(result.catalog_docs_created, 1);
  assert.equal(result.user_purchases_updated, 1);

  const syncedPurchase = store.userPurchases.get(`u_pda/cupons_nfce/${accessKey}`);
  const syncedItem = (syncedPurchase?.itens as Array<Record<string, unknown>>)?.[0];
  assert.equal(syncedItem?.gtin, '5601020304052');
  assert.equal(syncedItem?.gtin_source, 'sefaz');
  assert.equal(syncedItem?.ncm, '15091000');
  assert.equal(syncedItem?.preco_liquido, 45);
});

test('sefazParser (postback HTTP puro sem Chromium): captura cookies + __VIEWSTATE/__EVENTVALIDATION, navega "Visualizar em Abas" -> "Produtos / Serviços", extrai cEAN/NCM/cProd/vDesc, descarta sacolas e bloqueia SSRF', async () => {
  const accessKey = '35261147508411030730651230003808101162734274';
  const qrUrl = `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${accessKey}|2|1|1|HTTP123`;
  const postUrl =
    'https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaPublica.aspx';

  assert.equal(extractSefazSpDetailedProductsHeadless, extractSefazSpDetailedProductsHttp);
  assert.equal(validateSefazUrl('http://169.254.169.254/latest/meta-data/'), null);
  assert.equal(validateSefazUrl('https://evil.example.com/nfce'), null);
  assert.ok(validateSefazUrl(qrUrl));

  // Fluxo HTTP puro em 3 hops: GET (redirect + Set-Cookie + DANFE simples) -> POST "Visualizar em Abas" -> POST "__EVENTTARGET" "Produtos / Serviços"
  const capturedRequests: Array<{
    url: string;
    method: string;
    cookie: string | null;
    acceptLanguage: string | null;
    body: string | null;
  }> = [];

  const mockFetch: SefazFetchLike = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === 'string' ? init.body : null;
    capturedRequests.push({
      url,
      method,
      cookie: headers.Cookie ?? null,
      acceptLanguage: headers['Accept-Language'] ?? null,
      body,
    });

    // Hop 1: GET inicial -> 302 com Set-Cookie para ConsultaPublica.aspx
    if (method === 'GET' && url.includes('ConsultaQRCode.aspx')) {
      const h = new Headers({
        location: postUrl,
        'set-cookie': 'ASP.NET_SessionId=sess_sp_001; path=/; HttpOnly',
      });
      return {
        status: 302,
        ok: false,
        url,
        headers: h,
        text: async () => '',
      };
    }

    // Hop 1b: GET ConsultaPublica.aspx -> DANFE simples + ViewState + botão "Visualizar em Abas"
    if (method === 'GET' && url.includes('ConsultaPublica.aspx')) {
      const h = new Headers({
        'set-cookie': 'BIGipServerNFCe=node42; path=/',
      });
      return {
        status: 200,
        ok: true,
        url: postUrl,
        headers: h,
        text: async () => `
          <html><body>
            <form method="post" action="ConsultaPublica.aspx">
              <input type="hidden" name="__VIEWSTATE" value="VS_STEP1_TOKEN" />
              <input type="hidden" name="__VIEWSTATEGENERATOR" value="GEN_SP_01" />
              <input type="hidden" name="__EVENTVALIDATION" value="EV_STEP1_TOKEN" />
              <input type="submit" name="btnVisualizarAbas" value="Visualizar em Abas" />
            </form>
            <table>
              <tr id="Item + 1">
                <td><span class="txtTit">AZEITE EV GALLO 500ML</span><span class="RCod">(Código: 102030)</span><span class="Rqtd">Qtde.:1</span><span class="RUN">UN: UN</span><span class="RvlUnit">Vl. Unit.: 49,90</span></td>
                <td><span class="valor">49,90</span></td>
              </tr>
            </table>
          </body></html>
        `,
      };
    }

    // Hop 2: POST "Visualizar em Abas" -> página com abas e __doPostBack para "Produtos / Serviços"
    if (method === 'POST' && body?.includes('btnVisualizarAbas=')) {
      return {
        status: 200,
        ok: true,
        url: postUrl,
        headers: new Headers(),
        text: async () => `
          <html><body>
            <form method="post" action="ConsultaPublica.aspx">
              <input type="hidden" name="__VIEWSTATE" value="VS_STEP2_ABAS" />
              <input type="hidden" name="__VIEWSTATEGENERATOR" value="GEN_SP_01" />
              <input type="hidden" name="__EVENTVALIDATION" value="EV_STEP2_ABAS" />
              <a id="lnkProdutos" href="javascript:__doPostBack('ctl00$ContentPlaceHolder1$btnAbaProdutos','')">Produtos / Serviços</a>
            </form>
          </body></html>
        `,
      };
    }

    // Hop 3: POST aba "Produtos / Serviços" -> HTML detalhado com cEAN, NCM, cProd, vDesc e sacola
    if (method === 'POST' && body?.includes('__EVENTTARGET=ctl00%24ContentPlaceHolder1%24btnAbaProdutos')) {
      return {
        status: 200,
        ok: true,
        url: postUrl,
        headers: new Headers(),
        text: async () => `
          <html><body>
            <div id="Emitente"><td>CNPJ</td><span>47.508.411/0307-30</span><td>Razão Social</td><span>PAO DE ACUCAR</span></div>
            <div id="Prod">
              <table class="toggle box">
                <tr>
                  <td class="fixo-prod-serv-numero"><span>1</span></td>
                  <td class="fixo-prod-serv-descricao"><span>AZEITE EV GALLO 500ML</span></td>
                  <td class="fixo-prod-serv-qtd"><span>1,0000</span></td>
                  <td class="fixo-prod-serv-uc"><span>UN</span></td>
                  <td class="fixo-prod-serv-vb"><span>49,90</span></td>
                </tr>
              </table>
              <table class="toggable box">
                <tr>
                  <td><label>Código do Produto</label><span>102030</span></td>
                  <td><label>Código NCM</label><span>15091000</span></td>
                  <td><label>Código EAN Comercial</label><span>5601020304052</span></td>
                  <td><label>Valor do Desconto</label><span>4,90</span></td>
                </tr>
              </table>
              <table class="toggle box">
                <tr>
                  <td class="fixo-prod-serv-numero"><span>2</span></td>
                  <td class="fixo-prod-serv-descricao"><span>SACOLA PLASTICA BIO</span></td>
                  <td class="fixo-prod-serv-qtd"><span>1,0000</span></td>
                  <td class="fixo-prod-serv-uc"><span>UN</span></td>
                  <td class="fixo-prod-serv-vb"><span>0,25</span></td>
                </tr>
              </table>
              <table class="toggable box">
                <tr>
                  <td><label>Código do Produto</label><span>999000</span></td>
                  <td><label>Código NCM</label><span>39232190</span></td>
                  <td><label>Código EAN Comercial</label><span>SEM GTIN</span></td>
                  <td><label>Valor do Desconto</label><span>0,00</span></td>
                </tr>
              </table>
            </div>
          </body></html>
        `,
      };
    }

    throw new Error(`Requisição inesperada no mock SEFAZ: ${method} ${url}`);
  };

  const extracted = await extractSefazSpDetailedProductsHttp(
    { accessKey, qrUrl },
    { fetchFn: mockFetch },
  );

  assert.equal(extracted.ok, true);
  assert.equal(extracted.fallbackUsed, false);
  assert.equal(extracted.unavailableBrowser, false);
  assert.equal(extracted.navigatedToTabs, true);
  assert.equal(extracted.sourceMode, 'tabbed_html');
  assert.equal(extracted.items.length, 1);
  assert.equal(extracted.discardedBagsCount, 1);
  assert.equal(extracted.items[0]?.gtin, '5601020304052');
  assert.equal(extracted.items[0]?.ncm, '15091000');
  assert.equal(extracted.items[0]?.cProd, '102030');
  assert.equal(extracted.items[0]?.vDesc, 4.9);
  assert.equal(extracted.items[0]?.vNet, 45);
  assert.equal(extracted.cookiesCapturedCount, 2);
  assert.ok(extracted.viewStateFieldsSent?.includes('__VIEWSTATE'));
  assert.ok(extracted.viewStateFieldsSent?.includes('__EVENTVALIDATION'));
  assert.ok(extracted.viewStateFieldsSent?.includes('__EVENTTARGET'));

  // Verifica envio de cookies e headers pt-BR nos POSTs subsequentes
  assert.equal(capturedRequests.length, 4);
  assert.ok(capturedRequests[2]?.cookie?.includes('ASP.NET_SessionId=sess_sp_001'));
  assert.ok(capturedRequests[2]?.cookie?.includes('BIGipServerNFCe=node42'));
  assert.ok(capturedRequests[2]?.acceptLanguage?.includes('pt-BR'));
  assert.ok(capturedRequests[3]?.body?.includes('__VIEWSTATE=VS_STEP2_ABAS'));

  // Bloqueio SSRF de URL externa fora da SEFAZ/SVRS
  const warnings: string[] = [];
  const nonSefazResult = await extractSefazSpDetailedProductsHttp(
    { qrUrl: 'https://evil.example.com/nfce' },
    {
      fetchFn: mockFetch,
      logger: { warn: (msg: string) => warnings.push(String(msg)), info: () => undefined },
    },
  );
  assert.equal(nonSefazResult.ok, false);
  assert.equal(nonSefazResult.fallbackUsed, true);
  assert.equal(nonSefazResult.unavailableBrowser, false);
  assert.equal(nonSefazResult.failureCategory, 'disallowed_url');
  assert.match(nonSefazResult.reason ?? '', /oficiais da SEFAZ\/SVRS/i);
  assert.equal(warnings.length, 1);
});

test('executeIngestPurchase integra extração headless SEFAZ-SP com enriquecimento de GTIN/NCM/vDesc e fallback gracioso sem falhar a requisição', async () => {
  const accessKey = '35261147508411030730651230003808101162734274';
  const qrUrl = `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${accessKey}|2|1|1|INGEST123`;

  // Caso A: Headless bem-sucedido preenche GTIN oficial SEFAZ, NCM, cProd e desconto líquido no catálogo e compra
  const storeOk = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      u_hl_ok: {
        compra_sp_1: {
          chave_acesso: accessKey,
          urlNfe: qrUrl,
          estabelecimento: 'Pão de Açúcar',
          cnpj_emissor: '47508411030730',
          itens: [
            { descricaoOriginal: 'AZEITE EV GALLO 500ML', quantidade: 1, unidade: 'UN', valorTotal: 49.9 },
            {
              descricaoOriginal: 'ITEM MANUAL TRAVADO',
              quantidade: 1,
              unidade: 'UN',
              valorTotal: 10,
              manual_override: true,
            },
          ],
        },
      },
    },
  });

  const resOk = await executeIngestPurchase(
    { uid: 'u_hl_ok', compraId: 'compra_sp_1', source: 'nfce', chave_acesso: accessKey },
    storeOk,
    {
      enableAiFallback: false,
      extractSefazHeadless: async () => ({
        ok: true,
        fallbackUsed: false,
        unavailableBrowser: false,
        reason: null,
        accessKey,
        portal: 'sefaz_sp',
        sourceMode: 'tabbed_html',
        navigatedToTabs: true,
        emitterCnpj: '47508411030730',
        emitterName: 'PAO DE ACUCAR',
        allItems: [],
        items: [
          {
            itemIndex: 1,
            cProd: '102030',
            xProd: 'AZEITE EV GALLO 500ML',
            cEAN: '5601020304052',
            cEANTrib: '5601020304052',
            gtin: '5601020304052',
            ncm: '15091000',
            cest: null,
            cfop: '5405',
            qCom: 1,
            uCom: 'UN',
            vUnCom: 49.9,
            vProd: 49.9,
            vDesc: 4.9,
            vNet: 45,
            vUnNet: 45,
            discardedAsCheckoutBag: false,
          },
        ],
        discardedBagsCount: 0,
        blockedRequestsCount: 2,
        stepsTrace: ['chromium_launched', 'click_visualizar_abas'],
      }),
    },
  );

  assert.equal(resOk.status, 200);
  if (resOk.status === 200) {
    assert.equal(resOk.body.sefazHeadless?.succeeded, true);
    assert.equal(resOk.body.sefazHeadless?.itemsEnriched, 1);
  }
  const catalogDoc = await storeOk.getCatalogProduct('5601020304052');
  assert.ok(catalogDoc, 'Catálogo deve ser indexado pelo GTIN oficial obtido via headless SEFAZ-SP');
  assert.equal(catalogDoc?.gtin, '5601020304052');
  assert.equal(catalogDoc?.doc_key_type, 'gtin');
  assert.equal(typeof catalogDoc?.updated_at, 'string');
  assert.equal('updatedAt' in (catalogDoc ?? {}), false);
  const savedPurchase = await storeOk.getUserPurchase('u_hl_ok', 'compra_sp_1');
  const savedItem = (savedPurchase?.itens as Array<Record<string, unknown>> | undefined)?.[0];
  assert.equal(savedItem?.ncm, '15091000');
  assert.equal(savedItem?.cProd, '102030');
  assert.equal(savedItem?.vDesc, 4.9);
  assert.equal(savedItem?.preco_liquido, 45);

  // Caso B: Chromium indisponível -> fallback gracioso segue a ingestão normalmente com HTTP 200
  const storeFallback = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      u_hl_fb: {
        compra_sp_2: {
          chave_acesso: accessKey,
          urlNfe: qrUrl,
          estabelecimento: 'Pão de Açúcar',
          itens: [
            { descricaoOriginal: 'LEITE INTEGRAL PIRACANJUBA 1L', quantidade: 2, unidade: 'UN', valorTotal: 11.98 },
          ],
        },
      },
    },
  });

  const resFallback = await executeIngestPurchase(
    { uid: 'u_hl_fb', compraId: 'compra_sp_2', source: 'nfce', chave_acesso: accessKey },
    storeFallback,
    {
      enableAiFallback: false,
      extractSefazHeadless: async () => ({
        ok: false,
        fallbackUsed: true,
        unavailableBrowser: true,
        reason: 'Fallback gracioso: Chromium headless indisponível.',
        accessKey,
        portal: 'sefaz_sp',
        sourceMode: null,
        navigatedToTabs: false,
        emitterCnpj: null,
        emitterName: null,
        items: [],
        allItems: [],
        discardedBagsCount: 0,
        blockedRequestsCount: 0,
        stepsTrace: [],
      }),
    },
  );

  assert.equal(resFallback.status, 200);
  if (resFallback.status === 200) {
    assert.equal(resFallback.body.ok, true);
    assert.equal(resFallback.body.sefazHeadless?.attempted, true);
    assert.equal(resFallback.body.sefazHeadless?.fallbackUsed, true);
  }
});

test('Fase 3 — Etapas 2, 3, 4 e 5 desativam reclassificação em lote por IA, mantêm Etapa 1 + store_sku_index + safety-net de recálculo ativos', async () => {
  const pipelineStore = new InMemoryPipelineOrchestratorStore();
  const orphanStore = new InMemoryOrphanCatalogAbsorptionStore({
    taxonomyNodes: [
      {
        product_type_key: 'mercearia__arroz_branco',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos',
        produto_generico: 'Arroz Branco',
        product_type_label: 'Arroz Branco',
        onde_guardamos_efetivo: 'Despensa',
        active: true,
      },
    ],
    historicalItems: [
      {
        source: 'user_compras',
        sourceDocId: 'users/u_f3_pipe/compras/c1',
        uid: 'u_f3_pipe',
        raw: {
          descricaoOriginal: 'ARROZ BRANCO TIPO 1 5KG',
          ean: '7896006711117',
          unidade: 'UN',
          precoUnitario: 29.9,
        },
      },
    ],
  });
  const dedupStore: CatalogDeduplicationStore = {
    async listCatalogDocs() {
      return [];
    },
    async listDeparaReferenceDocs() {
      return [];
    },
    async listShoppingListReferenceDocs() {
      return [];
    },
    async applyDeduplicationMutations() {
      return;
    },
  };
  const sessionsStore: ShoppingSessionsFeedbackStore = {
    async listAuditShoppingSessions() {
      return [];
    },
    async listGlobalCatalog() {
      return [];
    },
    async listSupermarketDepara() {
      return [];
    },
    async upsertSupermarketDepara() {
      return;
    },
  };
  const offlineTaxonomyStore = {
    async listTaxonomyNodes() {
      return [];
    },
    async listCatalogDocs() {
      return [];
    },
    async getTaxonomyNode() {
      return null;
    },
    async upsertTaxonomyNode() {
      return;
    },
  } as unknown as NonNullable<MasterPipelineOrchestratorDeps['taxonomyStore']>;
  const offlineTreeStore = {
    async getTree() {
      return null;
    },
    async listAllTrees() {
      return [];
    },
    async saveTree() {
      return;
    },
  } as unknown as NonNullable<MasterPipelineOrchestratorDeps['treeStore']>;
  const queueStore = new InMemoryZeroTouchQueueStore();

  let orphanAiCalls = 0;
  let taxonomyAiCalls = 0;
  let stage1Calls = 0;
  let storeSkuSyncCalls = 0;
  let safetyNetCalls = 0;

  const run = await runFullPipeline(
    { trigger: 'manual_full', forceTaxonomy: false },
    {
      pipelineStore,
      orphanAbsorptionStore: orphanStore,
      orphanAiClassifier: async () => {
        orphanAiCalls += 1;
        return {
          product_type_key: 'mercearia__arroz_branco',
          product_type_label: 'Arroz Branco',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Grãos',
          produto_generico: 'Arroz Branco',
          onde_guardamos_efetivo: 'Despensa',
          confidence: 0.9,
          reason: 'mock',
          model: 'mock',
        };
      },
      deduplicationStore: dedupStore,
      taxonomyStore: offlineTaxonomyStore,
      treeStore: offlineTreeStore,
      aiEnrichFn: async () => {
        taxonomyAiCalls += 1;
        return {
          commercial_synonyms: [],
          mapped_store_categories: {},
          confidence: 0.9,
          reason: 'mock',
        };
      },
      storeSkuIndexSyncExecutor: async () => {
        storeSkuSyncCalls += 1;
        return {
          ok: true,
          started_at: '2026-05-01T04:00:00.000Z',
          finished_at: '2026-05-01T04:00:05.000Z',
          networks_executed: ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche'],
          total_ean_records_upserted: 120,
          total_sku_records_upserted: 185,
          total_price_offers_upserted: 185,
          results_by_network: {},
        };
      },
      sessionsFeedbackStore: sessionsStore,
      zeroTouchQueueStore: queueStore,
      checkStaleUsersSafetyNet: async () => {
        safetyNetCalls += 1;
        return { scanned_users: 4, enqueued_uids: ['u_stale_1'] };
      },
      stageExecutors: {
        1: async () => {
          stage1Calls += 1;
          return {
            ok: true,
            synced_at: '2026-05-01T04:00:00.000Z',
            total_networks: 4,
            succeeded: 4,
            cached_fallback: 0,
            failed: 0,
            browser_fallback_needed: 0,
            results: [],
          };
        },
      },
    },
  );

  assert.equal(run.status, 'ok');
  assert.equal(stage1Calls, 1, 'Etapa 1 (sync_store_trees) deve continuar ativa');
  assert.equal(orphanAiCalls, 0, 'Etapa 2 não deve chamar IA em lote para órfãos');
  assert.equal(taxonomyAiCalls, 0, 'Etapa 3 não deve chamar IA em lote para taxonomia fechada');
  assert.equal(storeSkuSyncCalls, 1, 'Etapa 4 deve manter store_sku_index nas 4 redes');
  assert.equal(safetyNetCalls, 1, 'Safety-net de recálculo de usuários deve permanecer ativo');

  const stage3 = run.stages.find((s) => s.stage === 3);
  const stage4 = run.stages.find((s) => s.stage === 4);
  const stage5 = run.stages.find((s) => s.stage === 5);

  assert.equal(stage3?.status, 'ok');
  assert.equal(stage3?.summary.batch_ai_disabled, true);
  assert.equal(stage3?.summary.enriched, 0);

  assert.equal(stage4?.status, 'ok');
  assert.equal(stage4?.summary.store_sku_index_maintained, true);
  assert.equal(stage4?.summary.sku_records_upserted, 185);

  assert.equal(stage5?.status, 'ok');
  assert.equal(stage5?.summary.destructive_batch_audit_disabled, true);
});

test('Fase 3 — reprocessCatalogPreservingCuration e sanitizeMasterCatalog preservam SKUs estáveis (manual_override e determinísticos de loja) sem IA por padrão', async () => {
  const docsMap = new Map<string, Record<string, unknown>>([
    [
      'sku_manual',
      {
        descricao: 'AZEITE EXTRA VIRGEM 500ML',
        product_type_key: 'mercearia__azeite',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Azeites',
        produto_generico: 'Azeite',
        manual_override: true,
        needs_curation: false,
      },
    ],
    [
      'sku_store_det',
      {
        descricao: 'LEITE INT NINHO 1L',
        clean_display_name: 'Leite Integral Ninho 1L',
        product_type_key: 'laticinios__leite_uht',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite UHT',
        taxonomy_source: 'store_sku_index_deterministic',
        classification_layer: 'layer0_store_deterministic',
        manual_override: false,
        needs_curation: false,
      },
    ],
    [
      'sku_ai_unlocked',
      {
        descricao: 'ITEM LEGADO IA',
        product_type_key: 'mercearia__outros',
        taxonomy_source: 'gemini_batch',
        manual_override: false,
        needs_curation: false,
      },
    ],
  ]);

  assert.equal(isStableDeterministicCatalogSku(docsMap.get('sku_manual')!), true);
  assert.equal(isStableDeterministicCatalogSku(docsMap.get('sku_store_det')!), true);
  assert.equal(isStableDeterministicCatalogSku(docsMap.get('sku_ai_unlocked')!), false);

  const maintenanceStore: CatalogMaintenanceStore = {
    async listCatalogDocs() {
      return Array.from(docsMap.entries()).map(([id, data]) => ({ id, ...data }));
    },
    async batchPatchCatalogDocs(updates) {
      for (const u of updates) {
        const cur = docsMap.get(u.id) ?? {};
        docsMap.set(u.id, { ...cur, ...u.patch });
      }
      return updates.length;
    },
    async purgeCollection() {
      return 0;
    },
  };

  let aiSanitizeCalls = 0;
  const sanitizeRes = await sanitizeMasterCatalog(
    { dryRun: false },
    {
      maintenanceStore,
      catalogCommercialStore: {
        listTaxonomyDocs: async () => [],
      } as unknown as NonNullable<MasterPipelineOrchestratorDeps['catalogCommercialStore']>,
      aiSanitizeNamesAndBrandsFn: async () => {
        aiSanitizeCalls += 1;
        return new Map();
      },
    },
  );
  assert.equal(sanitizeRes.ok, true);
  assert.equal(aiSanitizeCalls, 0, 'sanitizeMasterCatalog não deve acionar IA por padrão');
  assert.equal(docsMap.get('sku_store_det')?.needs_curation, false);

  const emptySessionsStore: ShoppingSessionsFeedbackStore = {
    async listAuditShoppingSessions() {
      return [];
    },
    async listGlobalCatalog() {
      return [];
    },
    async listSupermarketDepara() {
      return [];
    },
    async upsertSupermarketDepara() {
      return;
    },
  };
  const offlineTaxonomyStore = {
    async listTaxonomyNodes() {
      return [];
    },
    async listCatalogDocs() {
      return [];
    },
    async getTaxonomyNode() {
      return null;
    },
    async upsertTaxonomyNode() {
      return;
    },
  } as unknown as NonNullable<MasterPipelineOrchestratorDeps['taxonomyStore']>;
  const offlineTreeStore = {
    async getTree() {
      return null;
    },
    async listAllTrees() {
      return [];
    },
    async saveTree() {
      return;
    },
  } as unknown as NonNullable<MasterPipelineOrchestratorDeps['treeStore']>;

  const pipelineStore = new InMemoryPipelineOrchestratorStore();
  const reprocessRes = await reprocessCatalogPreservingCuration(
    { eanBatchLimit: 10 },
    {
      pipelineStore,
      maintenanceStore,
      taxonomyStore: offlineTaxonomyStore,
      treeStore: offlineTreeStore,
      stageExecutors: {
        1: async () => ({
          ok: true,
          synced_at: '2026-05-01T04:00:00.000Z',
          total_networks: 4,
          succeeded: 4,
          cached_fallback: 0,
          failed: 0,
          browser_fallback_needed: 0,
          results: [],
        }),
        2: async () => ({
          ok: true,
          dryRun: false,
          totalScanned: 3,
          duplicateGroupsCount: 0,
          mergedCount: 0,
          updatedDeparaRefs: 0,
          updatedShoppingListRefs: 0,
          groups: [],
        }),
      },
      storeSkuIndexSyncExecutor: async () => ({
        ok: true,
        started_at: '2026-05-01T04:00:00.000Z',
        finished_at: '2026-05-01T04:00:01.000Z',
        networks_executed: ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche'],
        total_ean_records_upserted: 0,
        total_sku_records_upserted: 0,
        total_price_offers_upserted: 0,
        results_by_network: {},
      }),
      sessionsFeedbackStore: emptySessionsStore,
      checkStaleUsersSafetyNet: async () => ({ scanned_users: 0, enqueued_uids: [] }),
    },
  );

  assert.equal(reprocessRes.ok, true);
  assert.equal(reprocessRes.cleanup.manual_taxonomy_preserved, 2);
  assert.equal(reprocessRes.cleanup.taxonomy_cleared, 1);
  assert.equal(docsMap.get('sku_manual')?.product_type_key, 'mercearia__azeite');
  assert.equal(docsMap.get('sku_store_det')?.product_type_key, 'laticinios__leite_uht');
  assert.equal(docsMap.get('sku_ai_unlocked')?.product_type_key, '');
});

test('Fase C — manual_override === true é 100% soberano em sanitizeMasterCatalog (mesmo com useAi: true) e em runSemanticFallbackForCatalogSkus, e out_of_scope zera chamadas Gemini', async () => {
  const docsMap = new Map<string, Record<string, unknown>>([
    [
      'sku_manual_locked',
      {
        descricao: 'QUEIJO BRIE FRANCES 125G',
        clean_display_name: '', // mesmo sem clean_display_name, manual_override nunca dispara IA
        product_type_key: 'queijos__queijo_brie',
        category_macro: 'Frios e laticínios',
        subcategory: 'Queijos',
        storage_location: 'Geladeira',
        manual_override: true,
        needs_curation: false,
      },
    ],
    [
      'sku_non_supermarket',
      {
        descricao: 'FITA DE CETIM 15MM VERMELHA',
        product_type_key: '',
        manual_override: false,
        needs_curation: true,
      },
    ],
  ]);

  const maintenanceStore: CatalogMaintenanceStore = {
    async listCatalogDocs() {
      return Array.from(docsMap.entries()).map(([id, data]) => ({ id, ...data }));
    },
    async batchPatchCatalogDocs(updates) {
      for (const u of updates) {
        const cur = docsMap.get(u.id) ?? {};
        docsMap.set(u.id, { ...cur, ...u.patch });
      }
      return updates.length;
    },
    async purgeCollection() {
      return 0;
    },
  };

  const sentToAiIds: string[] = [];
  const sanitizeRes = await sanitizeMasterCatalog(
    { dryRun: false, useAi: true },
    {
      maintenanceStore,
      catalogCommercialStore: {
        listTaxonomyDocs: async () => [],
      } as unknown as NonNullable<MasterPipelineOrchestratorDeps['catalogCommercialStore']>,
      aiSanitizeNamesAndBrandsFn: async (batch) => {
        for (const item of batch) sentToAiIds.push(item.id);
        return new Map(
          batch.map((item) => [
            item.id,
            { id: item.id, clean_display_name: 'Sobrescrito Indevido', brand: 'Marca X' },
          ]),
        );
      },
    },
  );

  assert.equal(sanitizeRes.ok, true);
  assert.equal(sanitizeRes.manual_preserved, 1);
  assert.equal(
    sentToAiIds.includes('sku_manual_locked'),
    false,
    'manual_override === true jamais deve entrar em aiInputs do sanitizeMasterCatalog',
  );
  assert.equal(docsMap.get('sku_manual_locked')?.clean_display_name, '');
  assert.equal(docsMap.get('sku_manual_locked')?.product_type_key, 'queijos__queijo_brie');

  // Testa runSemanticFallbackForCatalogSkus: 0 chamadas Gemini para manual_override e out_of_scope
  const fallbackStore: SemanticFallbackStore = {
    async getCatalogDocs(ids) {
      return ids
        .filter((id) => docsMap.has(id))
        .map((id) => ({ id, ...(docsMap.get(id) ?? {}) }));
    },
    async listAllCatalogDocs() {
      return Array.from(docsMap.entries()).map(([id, data]) => ({ id, ...data }));
    },
    async listActiveTaxonomyDocs() {
      return [
        {
          id: 'queijos__queijo_brie',
          product_type_key: 'queijos__queijo_brie',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Queijos',
          produto_generico: 'Queijo Brie',
          onde_guardamos_efetivo: 'Geladeira',
          active: true,
        },
      ];
    },
    async mergeCatalogDoc(docId, patch) {
      const cur = docsMap.get(docId) ?? {};
      docsMap.set(docId, { ...cur, ...patch });
    },
    async deleteTaxonomyDoc() {
      return;
    },
  };

  let suggestCalls = 0;
  let cleanNameCalls = 0;
  const fallbackRes = await runSemanticFallbackForCatalogSkus(
    { catalogIds: ['sku_manual_locked', 'sku_non_supermarket'] },
    {
      store: fallbackStore,
      suggestCurationFn: async () => {
        suggestCalls += 1;
        throw new Error('Não deveria acionar suggestCurationFn');
      },
      generateCleanNameFn: async () => {
        cleanNameCalls += 1;
        throw new Error('Não deveria acionar generateCleanNameFn');
      },
    },
  );

  assert.equal(fallbackRes.manual_preserved, 1);
  assert.equal(suggestCalls, 0, '0 chamadas Gemini para manual_override e out_of_scope');
  assert.equal(cleanNameCalls, 0, '0 chamadas de nome limpo para manual_override e out_of_scope');
  assert.equal(docsMap.get('sku_non_supermarket')?.catalog_status, 'out_of_scope');
  assert.equal(docsMap.get('sku_non_supermarket')?.needs_curation, false);
});

test('POST /api/cron/daily-pipeline runs 15-min sliced nocturnal SP hub rotation, mandatory price/stock upsert preserving mapped_product_type_key, zero-AI closure (backfill + >72h stale check), 0-retry WAF backoff, and 1x/day legacy lock', async () => {
  // 1) Verifica hubs padrão de SP capital e ordem de rodízio
  assert.deepEqual(NIGHTLY_CATALOG_ROTATION_ORDER, [
    'paodeacucar',
    'mambo',
    'naturaldaterra',
    'stmarche',
  ]);
  assert.deepEqual(SP_DEFAULT_CATALOG_HUBS.paodeacucar, {
    network: 'paodeacucar',
    cep: '04101-000',
    storeId: 461,
  });
  assert.deepEqual(SP_DEFAULT_CATALOG_HUBS.mambo, {
    network: 'mambo',
    cep: '04538-133',
    sellerId: 'mambodelivery204',
  });
  assert.deepEqual(SP_DEFAULT_CATALOG_HUBS.naturaldaterra, {
    network: 'naturaldaterra',
    cep: '04538-133',
    sellerId: 'hortifrutibruruguaihf',
  });
  assert.deepEqual(SP_DEFAULT_CATALOG_HUBS.stmarche, {
    network: 'stmarche',
    cep: '04538-133',
    hubName: 'Pavão',
    hubId: '66677604431',
  });

  const nowIso = '2026-12-05T05:00:00.000Z'; // 02:00 BRT
  const staleIso = '2026-12-01T04:00:00.000Z'; // > 72h antes
  const recentIso = '2026-12-04T12:00:00.000Z'; // < 72h antes

  const skuStore = new InMemoryStoreSkuIndexStore([
    // SKU pré-existente no GPA já classificado: deve ter preço/estoque atualizados SEM perder mapped_product_type_key
    {
      network: 'paodeacucar',
      store_sku_id: 'gpa_existing_1',
      product_id: '1001',
      gtin: '7891000100103',
      store_product_name: 'Arroz Tio João 5kg',
      store_category_path: 'Alimentos > Grãos',
      measurement_unit: 'kg',
      unit_multiplier: 5,
      price: 29.9,
      regular_price: 32.9,
      in_stock: false,
      image_url: null,
      product_url: null,
      mapped_product_type_key: 'graos__arroz_branco',
      mapping_source: 'catalog_gtin',
      updated_at: staleIso,
      last_seen_at: staleIso,
    },
    // SKU antigo (>72h) no Mambo que NÃO aparece na coleta: deve virar in_stock: false no fechamento
    {
      network: 'mambo',
      store_sku_id: 'mambo_stale_old',
      product_id: 'm_old',
      gtin: null,
      store_product_name: 'Produto Descontinuado Mambo',
      store_category_path: 'Mercearia',
      measurement_unit: 'un',
      unit_multiplier: 1,
      price: 15.0,
      regular_price: 15.0,
      in_stock: true,
      image_url: null,
      product_url: null,
      mapped_product_type_key: null,
      updated_at: staleIso,
      last_seen_at: staleIso,
    },
    // SKU recente (<72h) no Mambo que não veio nesta página, mas ainda está dentro de 72h: permanece in_stock: true
    {
      network: 'mambo',
      store_sku_id: 'mambo_recent_keep',
      product_id: 'm_recent',
      gtin: null,
      store_product_name: 'Produto Recente Mambo',
      store_category_path: 'Mercearia',
      measurement_unit: 'un',
      unit_multiplier: 1,
      price: 12.0,
      regular_price: 12.0,
      in_stock: true,
      image_url: null,
      product_url: null,
      mapped_product_type_key: null,
      updated_at: recentIso,
      last_seen_at: recentIso,
    },
  ]);

  let savedCheckpoint: StoreEanIndexCheckpointDoc | null = null;
  const eanStore: StoreEanIndexStore = {
    async upsertIndexRecordsBatch() {
      return 0;
    },
    async upsertSkuIndexRecordsBatch(records) {
      return skuStore.upsertSkuRecordsBatch(records);
    },
    async upsertSkuIndexRecordsBatchWithStats(records) {
      return skuStore.upsertSkuRecordsBatchWithStats(records);
    },
    async markStaleSkusOutOfStock(params) {
      return skuStore.markStaleSkusOutOfStock(params);
    },
    async upsertMarketOffersBatch() {
      return 0;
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
    async listTaxonomyNodesForMapping() {
      return [];
    },
    async listStMarcheDeparaSkus() {
      return new Map();
    },
    async getCheckpoint() {
      return savedCheckpoint ? structuredClone(savedCheckpoint) : null;
    },
    async saveCheckpoint(cp) {
      savedCheckpoint = structuredClone(cp);
    },
  };

  let gpaCalls = 0;
  let naturalCalls = 0;
  const mockFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.includes('api.vendas.gpa.digital/pa/search/category-page')) {
      gpaCalls += 1;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      assert.equal(body.storeId, 461, 'GPA deve usar storeId 461 do SP_DEFAULT_CATALOG_HUBS');
      if (body.page === 1) {
        return new Response(
          JSON.stringify({
            totalPages: 3,
            products: [
              {
                id: 1001,
                sku: 'gpa_existing_1',
                name: 'Arroz Tio João 5kg',
                price: 25.49,
                priceFrom: 31.9,
                stock: true,
                categories: ['Alimentos', 'Grãos'],
              },
              {
                id: 1002,
                sku: 'gpa_new_2',
                name: 'Feijão Carioca Camil 1kg',
                price: 8.99,
                priceFrom: 10.49,
                stock: true,
                categories: ['Alimentos', 'Grãos'],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          totalPages: 3,
          products: [
            {
              id: 1003,
              sku: 'gpa_new_3',
              name: 'Macarrão Barilla 500g',
              price: 7.5,
              priceFrom: 8.5,
              stock: true,
              categories: ['Alimentos', 'Massas'],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('www.mambo.com.br/api/catalog_system/pub/category/tree/3')) {
      return new Response(
        JSON.stringify([{ id: 10, name: 'Mercearia', children: [] }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('www.mambo.com.br/api/catalog_system/pub/products/search')) {
      return new Response(
        JSON.stringify([
          {
            productId: 'm1',
            productName: 'Azeite Gallo Extra Virgem 500ml',
            categories: ['/Mercearia/Azeites/'],
            items: [
              {
                itemId: 'mambo_sku_1',
                nameComplete: 'Azeite Gallo Extra Virgem 500ml',
                sellers: [
                  {
                    sellerId: '1',
                    sellerDefault: true,
                    commertialOffer: { Price: 49.9, ListPrice: 54.9, AvailableQuantity: 5 },
                  },
                  {
                    sellerId: 'mambodelivery204',
                    sellerDefault: false,
                    commertialOffer: { Price: 42.9, ListPrice: 48.9, AvailableQuantity: 10 },
                  },
                ],
              },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('www.naturaldaterra.com.br')) {
      naturalCalls += 1;
      return new Response('Too Many Requests', { status: 429 });
    }

    if (url.includes('www.marche.com.br/products.json')) {
      return new Response(
        JSON.stringify({
          products: [
            {
              id: 901,
              title: 'Pão Francês St. Marche',
              handle: 'pao-frances',
              product_type: 'Padaria',
              variants: [
                {
                  id: 9011,
                  sku: 'stm_sku_1',
                  price: '14.90',
                  compare_at_price: '16.90',
                  available: true,
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response('Not found', { status: 404 });
  };

  const backfillCalls: StoreSkuIndexNetworkSlug[] = [];
  const legacyExecutionOrder: number[] = [];
  const pipelineStore = new InMemoryPipelineOrchestratorStore({
    settings: {
      daily_auto_enabled: true,
      daily_run_hour_brt: 1,
      last_daily_run_date: null,
    },
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/cron',
    createCronPipelineRouter({
      cronSecret: 'nightly-slice-secret',
      pipelineStore,
      stageExecutors: createMockStageExecutors(legacyExecutionOrder),
      nowFn: () => new Date(nowIso),
      nightlyCatalogSliceDeps: {
        store: eanStore,
        skuStore,
        fetchFn: mockFetch as typeof fetch,
        nowFn: () => new Date(nowIso),
        runBackfillFn: async ({ network }) => {
          backfillCalls.push(network);
          return { scanned_skus: 1, updated_skus: 1, unresolved_skus: 0 };
        },
      },
    }),
  );

  const server = await startTestServer(app);
  try {
    const cronHeaders = {
      'Content-Type': 'application/json',
      'X-Cron-Secret': 'nightly-slice-secret',
    };

    // Disparo 1: roda tarefas legadas 1x/dia + bloco curto de paodeacucar (max_pages=1)
    const res1 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 1 }),
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as Record<string, unknown>;
    assert.equal(body1.legacy_daily_tasks_executed, true);
    assert.equal(body1.lastDailyTasksDate, '2026-12-05');
    assert.equal(body1.network_processed, 'paodeacucar');
    assert.equal(body1.pages_scanned, 1);
    assert.equal(body1.skus_created, 1);
    assert.equal(body1.skus_updated, 1);
    assert.equal(body1.cursor_saved, 1);
    assert.equal(body1.paused_waf_backoff, false);
    assert.equal(body1.network_closure, null);
    assert.equal(legacyExecutionOrder.length, 5);
    assert.equal(gpaCalls, 1);

    // Confirma que SKU existente no GPA teve preço/promo/estoque/last_seen_at atualizados e mapped_product_type_key preservado
    const updatedGpaSku = await skuStore.getByNetworkAndSku('paodeacucar', 'gpa_existing_1');
    assert.ok(updatedGpaSku);
    assert.equal(updatedGpaSku.price, 25.49);
    assert.equal(updatedGpaSku.regular_price, 31.9);
    assert.equal(updatedGpaSku.in_stock, true);
    assert.equal(updatedGpaSku.updated_at, nowIso);
    assert.equal(updatedGpaSku.last_seen_at, nowIso);
    assert.equal(updatedGpaSku.mapped_product_type_key, 'graos__arroz_branco');
    assert.equal(updatedGpaSku.mapping_source, 'catalog_gtin');

    // Disparo 2 (15 min depois, mesmo dia BRT): pula tarefas legadas (trava 1x/dia) + rotaciona para mambo e fecha ciclo
    legacyExecutionOrder.length = 0;
    const res2 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 5 }),
    });
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as Record<string, unknown>;
    assert.equal(body2.legacy_daily_tasks_executed, false);
    assert.equal(body2.lastDailyTasksDate, '2026-12-05');
    assert.equal(legacyExecutionOrder.length, 0, 'Tarefas legadas não devem repetir no mesmo dia BRT');
    assert.equal(body2.network_processed, 'mambo');
    assert.equal(body2.completed_cycle, true);
    assert.equal(body2.skus_created, 1);
    assert.equal(body2.skus_updated, 0);
    assert.deepEqual(backfillCalls, ['mambo']);
    const mamboClosure = body2.network_closure as Record<string, unknown>;
    assert.ok(mamboClosure);
    assert.equal(mamboClosure.backfill_filled, 1);
    assert.equal(mamboClosure.stale_marked_out_of_stock, 1);

    // Confirma preferência pelo seller mambodelivery204 e higienização stale (>72h)
    const mamboSku = await skuStore.getByNetworkAndSku('mambo', 'mambo_sku_1');
    assert.equal(mamboSku?.price, 42.9, 'Deve priorizar o seller mambodelivery204 do hub SP');
    assert.equal(mamboSku?.regular_price, 48.9);
    const staleMambo = await skuStore.getByNetworkAndSku('mambo', 'mambo_stale_old');
    assert.equal(staleMambo?.in_stock, false, 'SKU sem atualização há >72h deve virar in_stock: false');
    const recentMambo = await skuStore.getByNetworkAndSku('mambo', 'mambo_recent_keep');
    assert.equal(recentMambo?.in_stock, true, 'SKU atualizado há <72h deve permanecer in_stock: true');

    // Disparo 3: rotaciona para naturaldaterra -> HTTP 429 -> 0 retries e paused_waf_backoff
    const res3 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 5 }),
    });
    assert.equal(res3.status, 200);
    const body3 = (await res3.json()) as Record<string, unknown>;
    assert.equal(body3.legacy_daily_tasks_executed, false);
    assert.equal(body3.network_processed, 'naturaldaterra');
    assert.equal(body3.paused_waf_backoff, true);
    assert.equal(body3.waf_backoff_http_status, 429);
    assert.equal(body3.network_closure, null);
    assert.equal(naturalCalls, 1, 'Circuit breaker deve encerrar com 0 retries');

    // Disparo 4: rotaciona para stmarche e fecha ciclo
    const res4 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 5 }),
    });
    assert.equal(res4.status, 200);
    const body4 = (await res4.json()) as Record<string, unknown>;
    assert.equal(body4.network_processed, 'stmarche');
    assert.equal(body4.completed_cycle, true);
    assert.deepEqual(backfillCalls, ['mambo', 'stmarche']);

    // Disparo 5: mambo/stmarche concluídos e naturaldaterra em backoff -> volta para paodeacucar no cursor 1
    const res5 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 1 }),
    });
    assert.equal(res5.status, 200);
    const body5 = (await res5.json()) as Record<string, unknown>;
    assert.equal(body5.network_processed, 'paodeacucar');
    assert.equal(body5.cursor_saved, 2);
    assert.equal(gpaCalls, 2);
  } finally {
    await server.close();
  }
});

test('POST /api/cron/daily-pipeline: override opcional de network (ausente mantém rotação padrão, paodeacucar via query/body força rede, invalida retorna 400)', async () => {
  const nowIso = '2026-12-06T04:15:00.000Z';
  const pipelineStore = new InMemoryPipelineOrchestratorStore({
    settings: {
      daily_auto_enabled: true,
      daily_run_hour_brt: 1,
      last_daily_run_date: '2026-12-06',
      lastDailyTasksDate: '2026-12-06',
    },
  });

  const receivedSliceCalls: Array<{
    network: StoreSkuIndexNetworkSlug | undefined;
    maxPages: number | undefined;
    force: boolean | undefined;
  }> = [];

  const app = express();
  app.use(express.json());
  app.use(
    '/api/cron',
    createCronPipelineRouter({
      cronSecret: 'override-test-secret',
      pipelineStore,
      nowFn: () => new Date(nowIso),
      runNightlyCatalogSlice: async (options) => {
        receivedSliceCalls.push({
          network: options?.network,
          maxPages: options?.maxPages,
          force: options?.force,
        });
        const resolvedNetwork: StoreSkuIndexNetworkSlug = options?.network ?? 'mambo';
        return {
          ok: true,
          executed: true,
          skipped: false,
          date_brt: '2026-12-06',
          network: resolvedNetwork,
          hub: SP_DEFAULT_CATALOG_HUBS[resolvedNetwork] ?? null,
          pages_scanned: 1,
          skus_created: 0,
          skus_updated: 2,
          cursor_saved: 1,
          completed_cycle: false,
          paused_waf_backoff: false,
          waf_backoff_http_status: null,
          closure: null,
          rotation_state: {
            cycle_date_brt: '2026-12-06',
            last_network_processed: resolvedNetwork,
            next_rotation_index: 1,
            completed_networks_today: [],
            waf_paused_networks_today: [],
            last_closure_by_network: {},
          },
          errors: [],
        };
      },
    }),
  );

  const server = await startTestServer(app);
  try {
    const cronHeaders = {
      'Content-Type': 'application/json',
      'X-Cron-Secret': 'override-test-secret',
    };

    // 1) network ausente -> mantém seleção padrão por slot/rotação (network === undefined)
    const defaultRes = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(defaultRes.status, 200);
    const defaultBody = (await defaultRes.json()) as Record<string, unknown>;
    assert.equal(defaultBody.ok, true);
    assert.equal(defaultBody.network_processed, 'mambo');
    assert.equal(receivedSliceCalls.length, 1);
    assert.equal(receivedSliceCalls[0]?.network, undefined);

    // 2) network=paodeacucar via query string (com case/espaços) -> override válido
    const queryOverrideRes = await fetch(
      `${server.baseUrl}/api/cron/daily-pipeline?network=%20PaoDeAcucar%20`,
      {
        method: 'POST',
        headers: cronHeaders,
        body: JSON.stringify({ max_pages: 2 }),
      },
    );
    assert.equal(queryOverrideRes.status, 200);
    const queryOverrideBody = (await queryOverrideRes.json()) as Record<string, unknown>;
    assert.equal(queryOverrideBody.ok, true);
    assert.equal(queryOverrideBody.network_processed, 'paodeacucar');
    assert.equal(receivedSliceCalls.length, 2);
    assert.equal(receivedSliceCalls[1]?.network, 'paodeacucar');
    assert.equal(receivedSliceCalls[1]?.maxPages, 2);

    // 3) network=paodeacucar via body JSON -> override válido
    const bodyOverrideRes = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ network: 'PAODEACUCAR' }),
    });
    assert.equal(bodyOverrideRes.status, 200);
    const bodyOverrideJson = (await bodyOverrideRes.json()) as Record<string, unknown>;
    assert.equal(bodyOverrideJson.network_processed, 'paodeacucar');
    assert.equal(receivedSliceCalls.length, 3);
    assert.equal(receivedSliceCalls[2]?.network, 'paodeacucar');

    // 4) network=invalida via query -> HTTP 400 { ok: false, error: 'invalid_network', allowed: [...] }
    const invalidQueryRes = await fetch(
      `${server.baseUrl}/api/cron/daily-pipeline?network=invalida`,
      {
        method: 'POST',
        headers: cronHeaders,
        body: JSON.stringify({}),
      },
    );
    assert.equal(invalidQueryRes.status, 400);
    const invalidQueryJson = (await invalidQueryRes.json()) as Record<string, unknown>;
    assert.deepEqual(invalidQueryJson, {
      ok: false,
      error: 'invalid_network',
      allowed: [...STORE_SKU_INDEXED_NETWORKS],
    });
    assert.equal(receivedSliceCalls.length, 3, 'Rede inválida não deve acionar o pipeline');

    // 5) network=invalida via body -> HTTP 400 { ok: false, error: 'invalid_network', allowed: [...] }
    const invalidBodyRes = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ network: 'invalida' }),
    });
    assert.equal(invalidBodyRes.status, 400);
    const invalidBodyJson = (await invalidBodyRes.json()) as Record<string, unknown>;
    assert.deepEqual(invalidBodyJson, {
      ok: false,
      error: 'invalid_network',
      allowed: [...STORE_SKU_INDEXED_NETWORKS],
    });
    assert.equal(receivedSliceCalls.length, 3, 'Rede inválida no body não deve acionar o pipeline');
  } finally {
    await server.close();
  }
});

test('POST /api/cron/daily-pipeline: impede falso fechamento de ciclo em erro/0 trabalho útil, preserva cursor, faz retry na rotação (até 3 falhas/dia) e limpa falha no sucesso via override', async () => {
  const nowIso = '2026-12-07T04:15:00.000Z';
  const pipelineStore = new InMemoryPipelineOrchestratorStore({
    settings: {
      daily_auto_enabled: true,
      daily_run_hour_brt: 1,
      last_daily_run_date: '2026-12-07',
      lastDailyTasksDate: '2026-12-07',
    },
  });

  // Simula documento legado no Firestore sem os novos campos `failed_attempts_by_network_today` / `failed_networks_today`
  let checkpoint: StoreEanIndexCheckpointDoc | null = {
    updated_at: '2026-12-07T04:00:00.000Z',
    cursors_by_network: {
      paodeacucar: 4, // cursor prévio que DEVE permanecer preservado quando a fatia falhar
      mambo: 0,
      naturaldaterra: 0,
      stmarche: 0,
    },
    nightly_rotation: {
      cycle_date_brt: '2026-12-07',
      last_network_processed: null,
      next_rotation_index: 0, // começa em paodeacucar
      completed_networks_today: ['naturaldaterra', 'stmarche'],
      waf_paused_networks_today: [],
    },
  };

  const eanStore: StoreEanIndexStore = {
    async upsertIndexRecordsBatch(records) {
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
      return [];
    },
    async listStMarcheDeparaSkus() {
      return new Map();
    },
    async getCheckpoint() {
      return checkpoint ? structuredClone(checkpoint) : null;
    },
    async saveCheckpoint(doc) {
      checkpoint = structuredClone(doc);
    },
  };

  const skuStore = new InMemoryStoreSkuIndexStore();
  const closureCalls: StoreSkuIndexNetworkSlug[] = [];

  let gpaShouldFail = true;
  let mamboEmptyTree = true;

  const mockFetch = async (input: string | URL | Request) => {
    const url = String(input);

    // Pão de Açúcar (GPA): quando gpaShouldFail=true, dispara erro de rede (fetch failed)
    if (url.includes('api.vendas.gpa.digital')) {
      if (gpaShouldFail) {
        throw new TypeError('fetch failed', {
          cause: { code: 'ECONNRESET', errno: -104, syscall: 'read', message: 'read ECONNRESET' },
        });
      }
      // Quando recupera, retorna 1 produto na página 1 e fecha ciclo
      const payload = JSON.stringify({
        totalPages: 1,
        products: [
          {
            id: 9001,
            sku: 'gpa_recovered_1',
            name: 'Café Torrado 500g',
            ean: '7891000100103',
            currentPrice: 19.9,
            stock: true,
          },
        ],
      });
      return new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } });
    }

    // Mambo (VTEX): quando mamboEmptyTree=true, retorna árvore vazia (0 páginas, 0 SKUs)
    if (url.includes('mambo.com.br/api/catalog_system/pub/category/tree/3')) {
      const payload = mamboEmptyTree
        ? '[]'
        : JSON.stringify([{ id: 10, name: 'Mercearia', children: [] }]);
      return new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (url.includes('mambo.com.br/api/catalog_system/pub/products/search')) {
      const payload = JSON.stringify([
        {
          productId: 'mb_1',
          productName: 'Arroz Tipo 1 1kg',
          items: [
            {
              itemId: 'mb_sku_ok_1',
              ean: '7891000100103',
              sellers: [
                {
                  sellerId: 'mambodelivery204',
                  commertialOffer: { Price: 12.5, ListPrice: 14.0, IsAvailable: true },
                },
              ],
            },
          ],
        },
      ]);
      return new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } });
    }

    return new Response('{}', { status: 404 });
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/cron',
    createCronPipelineRouter({
      cronSecret: 'retry-guard-secret',
      pipelineStore,
      nowFn: () => new Date(nowIso),
      nightlyCatalogSliceDeps: {
        store: eanStore,
        skuStore,
        fetchFn: mockFetch as typeof fetch,
        nowFn: () => new Date(nowIso),
        batchMinJitterMs: 0,
        batchMaxJitterMs: 0,
        runBackfillFn: async ({ network }) => {
          closureCalls.push(network);
          return { scanned_skus: 1, updated_skus: 1, unresolved_skus: 0 };
        },
      },
    }),
  );

  const server = await startTestServer(app);
  try {
    const cronHeaders = {
      'Content-Type': 'application/json',
      'X-Cron-Secret': 'retry-guard-secret',
    };

    // 1) paodeacucar falha com fetch failed -> NÃO conclui ciclo, NÃO roda closure, preserva cursor=4, avança rotação e agenda retry (1/3)
    const r1 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 1 }),
    });
    assert.equal(r1.status, 200);
    const b1 = (await r1.json()) as Record<string, unknown>;
    assert.equal(b1.network_processed, 'paodeacucar');
    assert.equal(b1.completed_cycle, false);
    assert.equal(b1.network_closure, null);
    assert.equal(b1.cursor_saved, 4, 'Cursor anterior da rede deve ser preservado intacto em caso de falha');
    assert.equal(b1.retry_scheduled, true);
    assert.equal(b1.failed_attempts_today, 1);
    assert.deepEqual(closureCalls, []);
    assert.equal(checkpoint?.nightly_rotation?.next_rotation_index, 1, 'Deve avançar rotação para mambo');
    assert.ok(!checkpoint?.nightly_rotation?.completed_networks_today.includes('paodeacucar'));
    assert.equal(checkpoint?.nightly_rotation?.failed_attempts_by_network_today?.paodeacucar, 1);
    assert.deepEqual(checkpoint?.nightly_rotation?.failed_networks_today, []);

    // 2) Próximo slot vai para mambo -> árvore vazia (0 páginas, 0 SKUs) -> NÃO fecha ciclo, NÃO roda closure, conta falha (1/3)
    const r2 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 2 }),
    });
    assert.equal(r2.status, 200);
    const b2 = (await r2.json()) as Record<string, unknown>;
    assert.equal(b2.network_processed, 'mambo');
    assert.equal(b2.pages_scanned, 0);
    assert.equal(b2.completed_cycle, false);
    assert.equal(b2.network_closure, null);
    assert.equal(b2.retry_scheduled, true);
    assert.equal(b2.failed_attempts_today, 1);
    assert.ok(!checkpoint?.nightly_rotation?.completed_networks_today.includes('mambo'));

    // 3) Rotação volta para paodeacucar (2ª falha -> retry_scheduled=true, failed_attempts_today=2)
    const r3 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 1 }),
    });
    const b3 = (await r3.json()) as Record<string, unknown>;
    assert.equal(b3.network_processed, 'paodeacucar');
    assert.equal(b3.completed_cycle, false);
    assert.equal(b3.cursor_saved, 4);
    assert.equal(b3.retry_scheduled, true);
    assert.equal(b3.failed_attempts_today, 2);
    assert.deepEqual(checkpoint?.nightly_rotation?.failed_networks_today, []);

    // 4) Mambo agora responde normalmente -> limpa falha anterior de mambo, conclui ciclo e roda closure!
    mamboEmptyTree = false;
    const r4 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 5 }),
    });
    const b4 = (await r4.json()) as Record<string, unknown>;
    assert.equal(b4.network_processed, 'mambo');
    assert.equal(b4.completed_cycle, true);
    assert.equal(b4.retry_scheduled, false);
    assert.equal(b4.failed_attempts_today, 0);
    assert.ok(b4.network_closure !== null);
    assert.deepEqual(closureCalls, ['mambo']);
    assert.ok(checkpoint?.nightly_rotation?.completed_networks_today.includes('mambo'));
    assert.equal(checkpoint?.nightly_rotation?.failed_attempts_by_network_today?.mambo, undefined);

    // 5) paodeacucar sofre a 3ª falha no mesmo dia -> entra em failed_networks_today (sem entrar em completed_networks_today e sem closure)
    const r5 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 1 }),
    });
    const b5 = (await r5.json()) as Record<string, unknown>;
    assert.equal(b5.network_processed, 'paodeacucar');
    assert.equal(b5.completed_cycle, false);
    assert.equal(b5.network_closure, null);
    assert.equal(b5.cursor_saved, 4);
    assert.equal(b5.retry_scheduled, false);
    assert.equal(b5.failed_attempts_today, 3);
    assert.ok(!checkpoint?.nightly_rotation?.completed_networks_today.includes('paodeacucar'));
    assert.deepEqual(checkpoint?.nightly_rotation?.failed_networks_today, ['paodeacucar']);

    // 6) Novo slot automático sem override -> pula paodeacucar (em failed_networks_today) sem loop infinito
    const r6 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 1 }),
    });
    const b6 = (await r6.json()) as Record<string, unknown>;
    assert.equal(b6.network_processed, null);
    assert.equal((b6.catalog_slice as Record<string, unknown>)?.skipped, true);

    // 7) Chamada manual com override ?network=paodeacucar após recuperação -> roda mesmo estando em failed_networks_today, limpa falha e conclui!
    gpaShouldFail = false;
    // Ajusta cursor composto (deptIdx * 1000) para último departamento GPA (índice 7) para fechar ciclo nesta chamada
    checkpoint!.cursors_by_network.paodeacucar = 7000;
    const r7 = await fetch(`${server.baseUrl}/api/cron/daily-pipeline?network=paodeacucar`, {
      method: 'POST',
      headers: cronHeaders,
      body: JSON.stringify({ max_pages: 2 }),
    });
    assert.equal(r7.status, 200);
    const b7 = (await r7.json()) as Record<string, unknown>;
    assert.equal(b7.network_processed, 'paodeacucar');
    assert.equal(b7.completed_cycle, true);
    assert.equal(b7.retry_scheduled, false);
    assert.equal(b7.failed_attempts_today, 0);
    assert.ok(b7.network_closure !== null);
    assert.deepEqual(closureCalls, ['mambo', 'paodeacucar']);
    assert.ok(checkpoint?.nightly_rotation?.completed_networks_today.includes('paodeacucar'));
    assert.deepEqual(checkpoint?.nightly_rotation?.failed_networks_today, []);
    assert.equal(checkpoint?.nightly_rotation?.failed_attempts_by_network_today?.paodeacucar, undefined);
  } finally {
    await server.close();
  }
});

test('Esteira Hierárquica Etapas 1 e 4 usam registro dinâmico de redes ativas (Oba quando ENABLE_OBA_HORTIFRUTI=true) sem alterar Etapas 2, 3 e 5', async () => {
  const defsOff = getPipelineStageDefinitions({});
  const defsOn = getPipelineStageDefinitions({ [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' });

  // Etapas 1 e 4 refletem dinamicamente 4 redes (flag OFF) vs 5 redes incluindo Oba Hortifruti (flag ON)
  assert.ok(defsOff[0]?.shortDescription.includes('4 redes parceiras ativas'));
  assert.ok(!defsOff[0]?.shortDescription.includes('Oba Hortifruti'));
  assert.ok(defsOff[3]?.shortDescription.includes('4 redes ativas'));
  assert.ok(!defsOff[3]?.shortDescription.includes('Oba Hortifruti'));

  assert.ok(defsOn[0]?.shortDescription.includes('5 redes parceiras ativas'));
  assert.ok(defsOn[0]?.shortDescription.includes('Oba Hortifruti'));
  assert.ok(defsOn[3]?.shortDescription.includes('5 redes ativas'));
  assert.ok(defsOn[3]?.shortDescription.includes('Oba Hortifruti'));

  // Etapas 2, 3 e 5 permanecem idênticas
  assert.deepEqual(defsOff[1], defsOn[1]);
  assert.deepEqual(defsOff[2], defsOn[2]);
  assert.deepEqual(defsOff[4], defsOn[4]);

  const nowIso = '2026-12-28T12:00:00.000Z';
  const savedTrees = new Map<string, StoreCategoryTreeDoc>();
  for (const slug of ['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra']) {
    savedTrees.set(slug, {
      id: slug,
      rede_slug: slug,
      rede_nome: slug,
      platform: slug === 'stmarche' ? 'shopify' : slug === 'paodeacucar' ? 'gpa_api' : 'vtex',
      source_url: `https://example.com/${slug}`,
      status: 'ok',
      total_paths: 10,
      total_departments: 2,
      paths: ['Mercearia', 'Mercearia > Grãos'],
      tree: [],
      error_message: null,
      last_sync_attempt_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }

  const treeStore: NonNullable<MasterPipelineOrchestratorDeps['treeStore']> = {
    async listTrees() {
      return Array.from(savedTrees.values());
    },
    async getTree(redeSlug: string) {
      return savedTrees.get(redeSlug) ?? null;
    },
    async saveTree(doc: StoreCategoryTreeDoc) {
      savedTrees.set(doc.rede_slug, doc);
    },
  };

  const emptyOfflineDeps: MasterPipelineOrchestratorDeps = {
    pipelineStore: new InMemoryPipelineOrchestratorStore(),
    treeStore,
    nowFn: () => new Date(nowIso),
    taxonomyStore: {
      listTaxonomyNodes: async () => [],
      listCatalogDocs: async () => [],
      getTaxonomyNode: async () => null,
      upsertTaxonomyNode: async () => undefined,
    } as unknown as NonNullable<MasterPipelineOrchestratorDeps['taxonomyStore']>,
    deduplicationStore: {
      listCatalogDocs: async () => [],
    } as unknown as NonNullable<MasterPipelineOrchestratorDeps['deduplicationStore']>,
    catalogCommercialStore: {
      listCatalogDocs: async () => [],
      listTaxonomyDocs: async () => [],
    } as unknown as NonNullable<MasterPipelineOrchestratorDeps['catalogCommercialStore']>,
  };

  // Flag OFF: as 4 redes já estão ok -> 0 pendências na Etapa 1
  const statusOff = await getPipelineStatus({ ...emptyOfflineDeps, envSource: {} });
  assert.equal(statusOff.active_networks?.length, 4);
  assert.equal(statusOff.stages.find((s) => s.stage === 1)?.pending_count, 0);

  // Flag ON: Oba entra dinamicamente e ainda não tem árvore salva -> 1 pendência na Etapa 1
  const statusOn = await getPipelineStatus({
    ...emptyOfflineDeps,
    envSource: { [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' },
  });
  assert.equal(statusOn.active_networks?.length, 5);
  assert.ok(statusOn.active_networks?.some((n) => n.slug === 'oba' && n.name === 'Oba Hortifruti'));
  assert.equal(statusOn.stages.find((s) => s.stage === 1)?.pending_count, 1);

  // Execução da Etapa 1 com flag ON inclui Oba automaticamente e reporta networks_total = 5
  const requestedUrls: string[] = [];
  const mockTreeFetch = async (input: string | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes('marche.com.br')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ collections: [{ handle: 'hortifruti', title: 'Hortifruti' }] }),
        text: async () =>
          JSON.stringify({ collections: [{ handle: 'hortifruti', title: 'Hortifruti' }] }),
      };
    }
    if (url.includes('gpa.digital')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ id: 1, name: 'Alimentos', subCategories: [{ id: 2, name: 'Grãos' }] }],
        }),
        text: async () =>
          JSON.stringify({
            content: [{ id: 1, name: 'Alimentos', subCategories: [{ id: 2, name: 'Grãos' }] }],
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => [{ id: 1, name: 'Hortifruti', children: [{ id: 2, name: 'Frutas' }] }],
      text: async () =>
        JSON.stringify([{ id: 1, name: 'Hortifruti', children: [{ id: 2, name: 'Frutas' }] }]),
    };
  };

  const stage1Run = await runPipelineStage(
    1,
    { trigger: 'manual_stage' },
    {
      ...emptyOfflineDeps,
      envSource: { [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' },
      fetchFn: mockTreeFetch as unknown as NonNullable<MasterPipelineOrchestratorDeps['fetchFn']>,
    },
  );
  assert.equal(stage1Run.status, 'ok');
  assert.equal(stage1Run.stages[0]?.summary.networks_total, 5);
  assert.equal(stage1Run.stages[0]?.summary.synced_ok, 5);
  assert.ok(savedTrees.has('oba'), 'Etapa 1 deve sincronizar store_category_trees/oba quando flag ativa');
  assert.ok(requestedUrls.some((u) => u.includes('obahortifruti.com.br')));

  // Execução da Etapa 4 com flag ON reporta networks_total = 5 dinamicamente
  const stage4Run = await runPipelineStage(
    4,
    { trigger: 'manual_stage' },
    {
      ...emptyOfflineDeps,
      envSource: { [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' },
      storeSkuIndexSyncExecutor: async () => ({
        ok: true,
        started_at: nowIso,
        finished_at: nowIso,
        networks_executed: ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche', 'oba'],
        total_ean_records_upserted: 10,
        total_sku_records_upserted: 55,
        total_price_offers_upserted: 55,
        results_by_network: {},
      }),
    },
  );
  assert.equal(stage4Run.status, 'ok');
  assert.equal(stage4Run.stages[0]?.summary.networks_total, 5);
  assert.equal(stage4Run.stages[0]?.summary.networks_executed, 5);
  assert.equal(stage4Run.stages[0]?.summary.sku_records_upserted, 55);
});









