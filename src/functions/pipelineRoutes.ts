import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { getDb } from '../config/firebase.ts';
import {
  hasVerifiedSuperAdminSession,
  validateSuperAdminRbacFailClosed,
  verifyAdminBearerOrSession,
} from '../services/adminSessionAuthService.ts';
import {
  checkAndRunScheduledDailyPipeline,
  getPipelineStatus,
  InMemoryPipelineOrchestratorStore,
  reprocessCatalogPreservingCuration,
  RESET_CONFIRMATION_PHRASE,
  resetCatalogAndSimulations,
  runFullPipeline,
  runPipelineStage,
  sanitizeMasterCatalog,
  updatePipelineAutomationSettings,
  type MasterPipelineOrchestratorDeps,
  type PipelineStageNumber,
} from '../services/masterPipelineOrchestrator.ts';
import {
  getActiveStoreSkuIndexNetworks,
  runNightlyCatalogRefreshSlice,
  type NightlyCatalogRefreshSliceDeps,
  type NightlyCatalogRefreshSliceResult,
  type StoreSkuIndexNetworkSlug,
} from '../services/storeEanIndexService.ts';
import {
  drainZeroTouchQueue,
  FirestoreZeroTouchQueueStore,
  type ZeroTouchRunnerDeps,
} from '../services/zeroTouchQueueService.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';

const PipelineRunBodySchema = z
  .object({
    action: z.enum(['run', 'update_settings']).optional(),
    mode: z.enum(['full', 'stage']).optional(),
    stage: z.coerce.number().int().min(1).max(5).optional(),
    forceTaxonomy: z.boolean().optional(),
    eanBatchLimit: z.coerce.number().int().min(1).max(100).optional(),
    daily_auto_enabled: z.boolean().optional(),
    daily_run_hour_brt: z.coerce.number().int().min(0).max(23).optional(),
  })
  .strict();

const PipelineSettingsBodySchema = z
  .object({
    daily_auto_enabled: z.boolean().optional(),
    daily_run_hour_brt: z.coerce.number().int().min(0).max(23).optional(),
  })
  .strict()
  .refine(
    (val) =>
      typeof val.daily_auto_enabled === 'boolean' ||
      typeof val.daily_run_hour_brt === 'number',
    'Informe ao menos daily_auto_enabled ou daily_run_hour_brt.',
  );

const DailyCronBodySchema = z
  .object({
    force: z.boolean().optional().default(false),
    network: z.unknown().optional(),
    max_pages: z.coerce.number().int().min(1).max(20).optional(),
  })
  .strict();

const ReprocessPreservingCurationBodySchema = z
  .object({
    eanBatchLimit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

const ResetCatalogAndSimulationsBodySchema = z
  .object({
    confirmation: z.literal(RESET_CONFIRMATION_PHRASE, {
      error: `Informe exatamente "${RESET_CONFIRMATION_PHRASE}" para confirmar o reset.`,
    }),
  })
  .strict();

const SanitizeCatalogBodySchema = z
  .object({
    dryRun: z.boolean().optional(),
    useAi: z.boolean().optional(),
    batchLimit: z.coerce.number().int().min(1).max(200).optional(),
    enrichUnlockedGtins: z.boolean().optional(),
  })
  .strict();

const DrainZeroTouchQueueBodySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).optional().default(10),
    force: z.boolean().optional().default(false),
    uid: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9._:@-]+$/, 'UID inválido.')
      .optional(),
  })
  .strict();

export interface PipelineRoutesDeps extends MasterPipelineOrchestratorDeps {
  apiToken?: string;
  cronSecret?: string;
  internalPipelineToken?: string;
  envSource?: NodeJS.ProcessEnv;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  zeroTouchRunnerDeps?: ZeroTouchRunnerDeps;
  nightlyCatalogSliceDeps?: NightlyCatalogRefreshSliceDeps;
  runNightlyCatalogSlice?: typeof runNightlyCatalogRefreshSlice;
}

function getConfiguredApiToken(override?: string): string | null {
  const raw = override !== undefined ? override : (process.env.RECOMPRA_API_TOKEN ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getConfiguredCronSecret(override?: string): string | null {
  const raw = override !== undefined ? override : (process.env.CRON_SECRET ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getConfiguredInternalPipelineToken(override?: string): string | null {
  const raw =
    override !== undefined
      ? override
      : (process.env.PIPELINE_INTERNAL_TOKEN ?? process.env.CRON_SECRET ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function timingSafeMatches(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function extractBearerToken(req: Request): string | null {
  const auth = req.header('authorization')?.trim() ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : null;
}

async function defaultListAdminUsers(): Promise<AdminUserRbacRecord[]> {
  const db = getDb();
  const snap = await db.collection('admin_users').limit(200).get();
  if (snap.docs.length === 0) {
    return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
  }
  return snap.docs.map((doc) => {
    const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
    const email =
      typeof data.email === 'string' && data.email.trim().length > 0
        ? data.email.trim()
        : doc.id;
    const role = typeof data.role === 'string' ? data.role.trim() : 'viewer';
    return { email, role, active: data.active !== false };
  });
}

/**
 * Rotas administrativas (Bearer + RBAC `super_admin`, fail-closed) do Orquestrador Hierárquico (Etapas 1..5):
 * - `GET  /api/admin/pipeline/status`
 * - `POST /api/admin/pipeline/run` (execução completa, etapa isolada 1..5 ou ajuste de automação)
 * - `PUT  /api/admin/pipeline/settings`
 */
export function createAdminPipelineRouter(deps?: PipelineRoutesDeps): Router {
  const router = express.Router();
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;

  const requireAdminBearer = (req: Request, res: Response, next: NextFunction): void => {
    if (
      !verifyAdminBearerOrSession(req, {
        apiToken: deps?.apiToken,
        envSource: deps?.envSource,
      })
    ) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Token Bearer (RECOMPRA_API_TOKEN) ou sessão administrativa ausente/inválida.',
        },
      });
      return;
    }
    next();
  };

  const requireSuperAdminRbac = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    const check = await validateSuperAdminRbacFailClosed(req, listAdminUsers, {
      envSource: deps?.envSource,
    });
    if (!check.ok) {
      res.status(check.status).json({
        ok: false,
        error: {
          code: check.code,
          message: check.message,
        },
      });
      return;
    }
    next();
  };

  router.get(
    '/pipeline/status',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (_req: Request, res: Response) => {
      try {
        const status = await getPipelineStatus(deps);
        res.status(200).json(status);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'PIPELINE_STATUS_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao consultar status do pipeline orquestrado.',
          },
        });
      }
    },
  );

  router.put(
    '/pipeline/settings',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = PipelineSettingsBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Parâmetros de automação inválidos.',
          },
        });
        return;
      }

      try {
        const settings = await updatePipelineAutomationSettings(parsed.data, deps);
        res.status(200).json({ ok: true, settings });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'PIPELINE_SETTINGS_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao atualizar configuração da rotina diária.',
          },
        });
      }
    },
  );

  router.post(
    '/pipeline/run',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = PipelineRunBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Payload inválido para /api/admin/pipeline/run.',
          },
        });
        return;
      }

      const body = parsed.data;
      const wantsSettingsOnly =
        body.action === 'update_settings' ||
        (body.mode === undefined &&
          body.stage === undefined &&
          (typeof body.daily_auto_enabled === 'boolean' ||
            typeof body.daily_run_hour_brt === 'number'));

      try {
        if (wantsSettingsOnly) {
          const settings = await updatePipelineAutomationSettings(
            {
              daily_auto_enabled: body.daily_auto_enabled,
              daily_run_hour_brt: body.daily_run_hour_brt,
            },
            deps,
          );
          res.status(200).json({ ok: true, action: 'update_settings', settings });
          return;
        }

        if (body.mode === 'stage' || typeof body.stage === 'number') {
          if (typeof body.stage !== 'number') {
            res.status(400).json({
              ok: false,
              error: {
                code: 'VALIDATION_ERROR',
                message: 'Informe stage (1 a 5) para execução de etapa isolada.',
              },
            });
            return;
          }
          const run = await runPipelineStage(
            body.stage as PipelineStageNumber,
            {
              trigger: 'manual_stage',
              forceTaxonomy: body.forceTaxonomy,
              eanBatchLimit: body.eanBatchLimit,
            },
            deps,
          );
          res.status(200).json({ ok: true, run });
          return;
        }

        const run = await runFullPipeline(
          {
            trigger: 'manual_full',
            forceTaxonomy: body.forceTaxonomy,
            eanBatchLimit: body.eanBatchLimit,
          },
          deps,
        );
        res.status(200).json({ ok: true, run });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'PIPELINE_RUN_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao executar pipeline orquestrado.',
          },
        });
      }
    },
  );

  router.post(
    '/pipeline/reprocess-preserving-curation',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = ReprocessPreservingCurationBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Parâmetros inválidos para reprocessamento preservando curadoria.',
          },
        });
        return;
      }

      try {
        const result = await reprocessCatalogPreservingCuration(
          { eanBatchLimit: parsed.data.eanBatchLimit },
          deps,
        );
        res.status(200).json(result);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'REPROCESS_PRESERVING_CURATION_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao reprocessar catálogo preservando curadoria.',
          },
        });
      }
    },
  );

  router.post(
    '/pipeline/reset-catalog-and-simulations',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = ResetCatalogAndSimulationsBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'CONFIRMATION_REQUIRED',
            message:
              parsed.error.issues[0]?.message ??
              `Confirmação explícita obrigatória (${RESET_CONFIRMATION_PHRASE}).`,
          },
        });
        return;
      }

      try {
        const result = await resetCatalogAndSimulations(
          { confirmation: parsed.data.confirmation },
          deps,
        );
        res.status(200).json(result);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'RESET_CATALOG_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao resetar base de catálogo e simulações.',
          },
        });
      }
    },
  );

  router.post(
    '/pipeline/sanitize-catalog',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = SanitizeCatalogBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Parâmetros inválidos para saneamento do Catálogo Master.',
          },
        });
        return;
      }

      try {
        const result = await sanitizeMasterCatalog(
          {
            dryRun: parsed.data.dryRun,
            useAi: parsed.data.useAi,
            batchLimit: parsed.data.batchLimit,
            enrichUnlockedGtins: parsed.data.enrichUnlockedGtins ?? !parsed.data.dryRun,
          },
          deps,
        );
        res.status(200).json(result);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'SANITIZE_CATALOG_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao sanear o Catálogo Master.',
          },
        });
      }
    },
  );

  router.get(
    '/pipeline/zero-touch-queue',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (_req: Request, res: Response) => {
      try {
        const queueStore =
          deps?.zeroTouchRunnerDeps?.queueStore ??
          deps?.zeroTouchQueueStore ??
          new FirestoreZeroTouchQueueStore();
        const jobs = await queueStore.listJobs(50);
        res.status(200).json({ ok: true, count: jobs.length, jobs });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'ZERO_TOUCH_QUEUE_LIST_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao consultar fila Zero-Touch.',
          },
        });
      }
    },
  );

  return router;
}

/**
 * Rota de rotina automática diária (`POST /api/cron/daily-pipeline`):
 * Aceita autenticação via header `X-Cron-Secret` (validado contra `process.env.CRON_SECRET`
 * para disparo do Google Cloud Scheduler) OU `Authorization: Bearer` com RBAC `super_admin`.
 */
export function createCronPipelineRouter(deps?: PipelineRoutesDeps): Router {
  const router = express.Router();
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;

  router.post('/daily-pipeline', async (req: Request, res: Response) => {
    const providedCronSecret = req.header('x-cron-secret')?.trim() ?? '';
    const configuredCronSecret = getConfiguredCronSecret(deps?.cronSecret);
    const providedBearer = extractBearerToken(req);
    const configuredApiToken = getConfiguredApiToken(deps?.apiToken);

    let authorized = false;

    // 1) Autenticação via X-Cron-Secret (Google Cloud Scheduler)
    if (providedCronSecret.length > 0 && configuredCronSecret !== null) {
      if (timingSafeMatches(providedCronSecret, configuredCronSecret)) {
        authorized = true;
      }
    }

    // 2) Sessão web RBAC super_admin (cookie HttpOnly assinado no backend)
    if (!authorized && hasVerifiedSuperAdminSession(req)) {
      const rbac = await validateSuperAdminRbacFailClosed(req, listAdminUsers, {
        envSource: deps?.envSource,
      });
      if (!rbac.ok) {
        res.status(rbac.status).json({
          ok: false,
          error: {
            code: rbac.code,
            message: rbac.message,
          },
        });
        return;
      }
      authorized = true;
    }

    // 3) Fallback: Authorization: Bearer (fail-closed) + RBAC super_admin
    if (!authorized && providedBearer !== null) {
      const bearerValid =
        configuredApiToken !== null && timingSafeMatches(providedBearer, configuredApiToken);
      if (bearerValid) {
        const rbac = await validateSuperAdminRbacFailClosed(req, listAdminUsers, {
          envSource: deps?.envSource,
        });
        if (!rbac.ok) {
          res.status(rbac.status).json({
            ok: false,
            error: {
              code: rbac.code,
              message: rbac.message,
            },
          });
          return;
        }
        authorized = true;
      }
    }

    if (!authorized) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message:
            'Autenticação obrigatória via sessão RBAC super_admin, header X-Cron-Secret válido ou Authorization: Bearer.',
        },
      });
      return;
    }

    const rawQueryNetwork = Array.isArray(req.query.network)
      ? req.query.network[0]
      : req.query.network;
    const rawBodyNetwork =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>).network
        : undefined;
    const rawNetwork =
      rawQueryNetwork !== undefined && rawQueryNetwork !== null
        ? rawQueryNetwork
        : rawBodyNetwork;

    let overrideNetwork: StoreSkuIndexNetworkSlug | undefined;
    if (rawNetwork !== undefined && rawNetwork !== null) {
      const allowedNetworks = getActiveStoreSkuIndexNetworks(deps?.envSource);
      const normalizedNetwork =
        typeof rawNetwork === 'string'
          ? rawNetwork.trim().toLowerCase()
          : String(rawNetwork).trim().toLowerCase();
      if (!(allowedNetworks as ReadonlyArray<string>).includes(normalizedNetwork)) {
        res.status(400).json({
          ok: false,
          error: 'invalid_network',
          allowed: allowedNetworks,
        });
        return;
      }
      overrideNetwork = normalizedNetwork as StoreSkuIndexNetworkSlug;
    }

    const parsed = DailyCronBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Payload inválido para /api/cron/daily-pipeline.',
        },
      });
      return;
    }

    try {
      const shouldRunCatalogSlice =
        Boolean(deps?.runNightlyCatalogSlice) ||
        Boolean(deps?.nightlyCatalogSliceDeps) ||
        !(deps?.pipelineStore instanceof InMemoryPipelineOrchestratorStore);

      const legacyResult = await checkAndRunScheduledDailyPipeline(
        {
          force: parsed.data.force,
          ignoreScheduleWindow: true,
          trigger: 'daily_cron',
          skipStage4FullNetworkSync: shouldRunCatalogSlice,
          ...(overrideNetwork ? { targetNetwork: overrideNetwork } : {}),
        },
        deps,
      );

      let catalogSlice: NightlyCatalogRefreshSliceResult | null = null;
      if (shouldRunCatalogSlice) {
        const sliceRunner = deps?.runNightlyCatalogSlice ?? runNightlyCatalogRefreshSlice;
        const sliceDeps: NightlyCatalogRefreshSliceDeps = {
          ...(deps?.nightlyCatalogSliceDeps ?? {}),
          ...(deps?.storeEanIndexStore && !deps?.nightlyCatalogSliceDeps?.store
            ? { store: deps.storeEanIndexStore }
            : {}),
          ...(deps?.storeSkuIndexStore && !deps?.nightlyCatalogSliceDeps?.skuStore
            ? { skuStore: deps.storeSkuIndexStore }
            : {}),
          ...(deps?.fetchFn && !deps?.nightlyCatalogSliceDeps?.fetchFn
            ? { fetchFn: deps.fetchFn }
            : {}),
          ...(deps?.nowFn && !deps?.nightlyCatalogSliceDeps?.nowFn
            ? { nowFn: deps.nowFn }
            : {}),
        };
        catalogSlice = await sliceRunner(
          {
            network: overrideNetwork,
            maxPages: parsed.data.max_pages,
            force: parsed.data.force,
          },
          sliceDeps,
        );
      }

      res.status(200).json({
        ...legacyResult,
        legacy_daily_tasks_executed: legacyResult.executed,
        lastDailyTasksDate: legacyResult.lastDailyTasksDate,
        network_processed: catalogSlice?.network ?? null,
        hub: catalogSlice?.hub ?? null,
        pages_scanned: catalogSlice?.pages_scanned ?? 0,
        skus_created: catalogSlice?.skus_created ?? 0,
        skus_updated: catalogSlice?.skus_updated ?? 0,
        cursor_saved: catalogSlice?.cursor_saved ?? null,
        completed_cycle: catalogSlice?.completed_cycle ?? false,
        paused_waf_backoff: catalogSlice?.paused_waf_backoff ?? false,
        waf_backoff_http_status: catalogSlice?.waf_backoff_http_status ?? null,
        retry_scheduled: catalogSlice?.retry_scheduled ?? false,
        failed_attempts_today: catalogSlice?.failed_attempts_today ?? 0,
        network_closure: catalogSlice?.closure ?? null,
        catalog_slice: catalogSlice,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'DAILY_CRON_FAILED',
          message:
            err instanceof Error && err.message.trim().length > 0
              ? err.message.trim()
              : 'Falha ao executar rotina diária do pipeline.',
        },
      });
    }
  });

  router.post('/drain-queue', createDrainQueueHandler(deps));

  return router;
}

function createDrainQueueHandler(deps?: PipelineRoutesDeps) {
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;

  return async (req: Request, res: Response): Promise<void> => {
    const providedInternalToken =
      req.header('x-internal-pipeline-token')?.trim() ??
      req.header('x-cron-secret')?.trim() ??
      '';
    const configuredInternalToken = getConfiguredInternalPipelineToken(
      deps?.internalPipelineToken ?? deps?.cronSecret,
    );
    const providedBearer = extractBearerToken(req);
    const configuredApiToken = getConfiguredApiToken(deps?.apiToken);

    let authorized = false;

    if (providedInternalToken.length > 0 && configuredInternalToken !== null) {
      if (timingSafeMatches(providedInternalToken, configuredInternalToken)) {
        authorized = true;
      }
    }

    if (!authorized && providedBearer !== null) {
      const bearerValid =
        configuredApiToken !== null && timingSafeMatches(providedBearer, configuredApiToken);
      if (bearerValid) {
        const rbac = await validateSuperAdminRbacFailClosed(req, listAdminUsers, {
          envSource: deps?.envSource,
        });
        if (!rbac.ok) {
          res.status(rbac.status).json({
            ok: false,
            error: {
              code: rbac.code,
              message: rbac.message,
            },
          });
          return;
        }
        authorized = true;
      }
    }

    if (!authorized) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message:
            'Autenticação obrigatória via X-Internal-Pipeline-Token / X-Cron-Secret válido ou Authorization: Bearer (super_admin).',
        },
      });
      return;
    }

    const parsed = DrainZeroTouchQueueBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ??
            'Payload inválido para drenagem da fila Zero-Touch.',
        },
      });
      return;
    }

    try {
      const runnerDeps: ZeroTouchRunnerDeps = {
        ...(deps?.zeroTouchRunnerDeps ?? {}),
        ...(deps?.zeroTouchQueueStore ? { queueStore: deps.zeroTouchQueueStore } : {}),
        ...(deps?.nowFn ? { nowFn: deps.nowFn } : {}),
      };
      const result = await drainZeroTouchQueue(
        {
          limit: parsed.data.limit,
          force: parsed.data.force,
          uid: parsed.data.uid,
        },
        runnerDeps,
      );
      res.status(200).json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'DRAIN_QUEUE_FAILED',
          message:
            err instanceof Error && err.message.trim().length > 0
              ? err.message.trim()
              : 'Falha ao drenar fila Zero-Touch.',
        },
      });
    }
  };
}

/**
 * Rota interna dedicada para drenagem confiável da fila Zero-Touch no Cloud Run
 * (`POST /api/internal/pipeline/drain-queue` — acionada por Cloud Tasks / Cloud Scheduler).
 */
export function createInternalPipelineRouter(deps?: PipelineRoutesDeps): Router {
  const router = express.Router();
  router.post('/drain-queue', createDrainQueueHandler(deps));
  return router;
}
