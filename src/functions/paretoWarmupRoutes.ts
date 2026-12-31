import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import { z } from 'zod';
import { getDb } from '../config/firebase.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';
import {
  DEFAULT_PARETO_MAX_SLICES_PER_BATCH,
  DEFAULT_PARETO_TARGET_PER_NETWORK,
  getParetoWarmupStatus,
  MAX_PARETO_SLICES_PER_BATCH,
  MAX_PARETO_TARGET_PER_NETWORK,
  MIN_PARETO_TARGET_PER_NETWORK,
  type ParetoWarmupDeps,
} from '../services/paretoCatalogWarmupService.ts';
import { getRegisteredNetworkSlugs } from '../config/retailNetworks.ts';
import {
  drainZeroTouchQueue,
  FirestoreZeroTouchQueueStore,
  PARETO_WARMUP_JOB_ID,
  PARETO_WARMUP_QUEUE_UID,
  type ZeroTouchJobRecord,
  type ZeroTouchQueueStore,
} from '../services/zeroTouchQueueService.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';

export interface AdminParetoWarmupRoutesDeps {
  apiToken?: string;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  zeroTouchQueueStore?: ZeroTouchQueueStore;
  paretoWarmupDeps?: ParetoWarmupDeps;
  envSource?: NodeJS.ProcessEnv;
  nowFn?: () => Date;
}

const REGISTERED_PARETO_SLUGS = getRegisteredNetworkSlugs();

const RunParetoWarmupBodySchema = z.object({
  target_per_network: z
    .coerce.number()
    .int()
    .min(MIN_PARETO_TARGET_PER_NETWORK)
    .max(MAX_PARETO_TARGET_PER_NETWORK)
    .optional(),
  max_slices: z.coerce.number().int().min(1).max(MAX_PARETO_SLICES_PER_BATCH).optional(),
  networks: z
    .array(z.enum(REGISTERED_PARETO_SLUGS as [string, ...string[]]))
    .min(1)
    .max(Math.max(10, REGISTERED_PARETO_SLUGS.length))
    .optional(),
  reset: z.boolean().optional(),
  drain_inline: z.boolean().optional(),
});

function extractBearerToken(req: Request): string | null {
  const auth = req.header('authorization')?.trim() ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : null;
}

function timingSafeMatches(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function getConfiguredApiToken(override?: string, envSource?: NodeJS.ProcessEnv): string | null {
  const raw =
    override !== undefined ? override : ((envSource ?? process.env).RECOMPRA_API_TOKEN ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function defaultListAdminUsers(): Promise<AdminUserRbacRecord[]> {
  try {
    const db = getDb();
    const snap = await db.collection('admin_users').limit(200).get();
    if (snap.docs.length === 0) {
      return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
    }
    return snap.docs.map((doc) => {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      const email =
        typeof data.email === 'string' && data.email.trim().length > 0 ? data.email.trim() : doc.id;
      const role = typeof data.role === 'string' ? data.role.trim() : 'viewer';
      return { email, role, active: data.active !== false };
    });
  } catch {
    return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
  }
}

function createAdminBearerMiddleware(
  deps: AdminParetoWarmupRoutesDeps | undefined,
  requireSuperAdmin: boolean,
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (hasVerifiedSuperAdminSession(req)) {
      next();
      return;
    }
    const expectedToken = getConfiguredApiToken(deps?.apiToken, deps?.envSource);
    if (!expectedToken) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'ADMIN_API_DISABLED',
          message: 'RECOMPRA_API_TOKEN não configurado no servidor.',
        },
      });
      return;
    }

    const providedToken = extractBearerToken(req);
    if (!providedToken || !timingSafeMatches(providedToken, expectedToken)) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Autenticação obrigatória via Authorization: Bearer.',
        },
      });
      return;
    }

    if (requireSuperAdmin) {
      const actorEmail = (req.header('x-admin-email') ?? '').trim().toLowerCase();
      const adminUsers = await (deps?.listAdminUsers
        ? deps.listAdminUsers()
        : defaultListAdminUsers());

      if (actorEmail) {
        const matched = adminUsers.find(
          (u) => u.email.trim().toLowerCase() === actorEmail && u.active,
        );
        if (!matched || matched.role !== 'super_admin') {
          res.status(403).json({
            ok: false,
            error: {
              code: 'FORBIDDEN_RBAC',
              message: 'Disparo do Pré-Aquecimento Pareto é restrito ao perfil super_admin.',
            },
          });
          return;
        }
      } else {
        const hasSuperAdmin = adminUsers.some((u) => u.role === 'super_admin' && u.active);
        if (!hasSuperAdmin) {
          res.status(403).json({
            ok: false,
            error: {
              code: 'FORBIDDEN_RBAC',
              message: 'Nenhum perfil super_admin ativo encontrado na política RBAC.',
            },
          });
          return;
        }
      }
    }

    next();
  };
}

async function findParetoJob(queueStore: ZeroTouchQueueStore): Promise<ZeroTouchJobRecord | null> {
  const jobs = await queueStore.listJobs(50);
  return jobs.find((j) => j.id === PARETO_WARMUP_JOB_ID) ?? null;
}

/**
 * Rotas administrativas do Pré-Aquecimento Pareto (4 redes oficiais):
 * - GET  /api/admin/pareto-warmup/status (leitura do checkpoint + cota diária do proxy + job)
 * - POST /api/admin/pareto-warmup/run    (restrito a super_admin; enfileira em pipeline_jobs e drena lote seguro sem travar o HTTP)
 */
export function createAdminParetoWarmupRouter(deps?: AdminParetoWarmupRoutesDeps): Router {
  const router = express.Router();
  const getQueueStore = (): ZeroTouchQueueStore =>
    deps?.zeroTouchQueueStore ?? new FirestoreZeroTouchQueueStore();

  router.get(
    '/pareto-warmup/status',
    createAdminBearerMiddleware(deps, false),
    async (_req: Request, res: Response) => {
      try {
        const queueStore = getQueueStore();
        const [status, job] = await Promise.all([
          getParetoWarmupStatus({
            statusStore: deps?.paretoWarmupDeps?.statusStore,
            getProxyRuntimeConfig: deps?.paretoWarmupDeps?.getProxyRuntimeConfig,
            envSource: deps?.envSource ?? deps?.paretoWarmupDeps?.envSource,
            nowFn: deps?.nowFn ?? deps?.paretoWarmupDeps?.nowFn,
          }),
          findParetoJob(queueStore).catch(() => null),
        ]);

        res.json({
          ok: true,
          status,
          job,
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Erro ao consultar status do Pré-Aquecimento Pareto.';
        res.status(500).json({
          ok: false,
          error: {
            code: 'PARETO_STATUS_ERROR',
            message,
          },
        });
      }
    },
  );

  router.post(
    '/pareto-warmup/run',
    createAdminBearerMiddleware(deps, true),
    async (req: Request, res: Response) => {
      const parsed = RunParetoWarmupBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_PARETO_PAYLOAD',
            message: 'Parâmetros inválidos para o lote de Pré-Aquecimento Pareto.',
            details: parsed.error.issues,
          },
        });
        return;
      }

      try {
        const queueStore = getQueueStore();
        const nowFn = deps?.nowFn ?? deps?.paretoWarmupDeps?.nowFn ?? (() => new Date());
        const actorEmail = (req.header('x-admin-email') ?? '').trim() || null;

        if (!queueStore.enqueueParetoWarmupJob) {
          res.status(500).json({
            ok: false,
            error: {
              code: 'PARETO_QUEUE_UNSUPPORTED',
              message: 'A fila pipeline_jobs não suporta jobs pareto_catalog_warmup.',
            },
          });
          return;
        }

        const job = await queueStore.enqueueParetoWarmupJob(
          {
            targetPerNetwork:
              parsed.data.target_per_network ?? DEFAULT_PARETO_TARGET_PER_NETWORK,
            maxSlices: parsed.data.max_slices ?? DEFAULT_PARETO_MAX_SLICES_PER_BATCH,
            networks: parsed.data.networks,
            reset: parsed.data.reset === true,
            requestedBy: actorEmail,
          },
          { now: nowFn() },
        );

        const drainRunner = () =>
          drainZeroTouchQueue(
            {
              limit: 1,
              uid: PARETO_WARMUP_QUEUE_UID,
              force: true,
            },
            {
              queueStore,
              nowFn,
              paretoWarmupDeps: deps?.paretoWarmupDeps,
            },
          );

        if (parsed.data.drain_inline === true) {
          const drainResult = await drainRunner();
          const [status, latestJob] = await Promise.all([
            getParetoWarmupStatus({
              statusStore: deps?.paretoWarmupDeps?.statusStore,
              getProxyRuntimeConfig: deps?.paretoWarmupDeps?.getProxyRuntimeConfig,
              envSource: deps?.envSource ?? deps?.paretoWarmupDeps?.envSource,
              nowFn,
            }),
            findParetoJob(queueStore).catch(() => job),
          ]);
          res.status(200).json({
            ok: true,
            queued: true,
            drained_inline: true,
            job_id: job.id,
            job: latestJob ?? job,
            drain: drainResult,
            status,
          });
          return;
        }

        // Dispara dreno seguro de 1 lote sem bloquear a requisição HTTP (Cloud Run / Console)
        void drainRunner().catch((err) => {
          console.error('[pareto-warmup-route] Falha no dreno assíncrono do lote Pareto:', err);
        });

        const status = await getParetoWarmupStatus({
          statusStore: deps?.paretoWarmupDeps?.statusStore,
          getProxyRuntimeConfig: deps?.paretoWarmupDeps?.getProxyRuntimeConfig,
          envSource: deps?.envSource ?? deps?.paretoWarmupDeps?.envSource,
          nowFn,
        });

        res.status(202).json({
          ok: true,
          queued: true,
          drained_inline: false,
          job_id: job.id,
          job,
          status,
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Erro ao enfileirar lote de Pré-Aquecimento Pareto.';
        res.status(500).json({
          ok: false,
          error: {
            code: 'PARETO_ENQUEUE_ERROR',
            message,
          },
        });
      }
    },
  );

  return router;
}
