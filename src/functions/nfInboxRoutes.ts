import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import {
  validateSuperAdminRbacFailClosed,
  verifyAdminBearerOrSession,
} from '../services/adminSessionAuthService.ts';
import { z } from 'zod';
import { getDb } from '../config/firebase.ts';
import {
  getNfInboxStatus,
  pollNfInbox,
  type PollNfInboxDeps,
} from '../services/nfInboxEmailService.ts';
import { recordExternalApiCall } from '../services/apiTelemetryService.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';

const PollNfInboxBodySchema = z
  .object({
    max_messages: z.coerce.number().int().min(1).max(50).optional(),
    drain_zero_touch: z.boolean().optional(),
  })
  .strict();

export interface NfInboxRoutesDeps extends PollNfInboxDeps {
  apiToken?: string;
  cronSecret?: string;
  internalPipelineToken?: string;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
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

function getConfiguredInternalToken(override?: string): string | null {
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
 * Rotas administrativas (Bearer + RBAC `super_admin`, fail-closed) da Caixa Fiscal (`nf.recompra@gmail.com`):
 * - `GET  /api/admin/nf-inbox/status`
 * - `POST /api/admin/nf-inbox/poll`
 */
export function createAdminNfInboxRouter(deps?: NfInboxRoutesDeps): Router {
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
        error: { code: check.code, message: check.message },
      });
      return;
    }
    next();
  };

  router.get(
    '/nf-inbox/status',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      try {
        const rawLimit = Number(req.query.limit ?? 25);
        const recentLimit =
          Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(100, Math.trunc(rawLimit)) : 25;
        const status = await getNfInboxStatus({
          envSource: deps?.envSource,
          store: deps?.store,
          recentLimit,
        });
        res.status(200).json(status);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'NF_INBOX_STATUS_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao consultar status da caixa fiscal.',
          },
        });
      }
    },
  );

  router.post(
    '/nf-inbox/poll',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = PollNfInboxBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ?? 'Parâmetros inválidos para /api/admin/nf-inbox/poll.',
          },
        });
        return;
      }

      const startedAt = Date.now();
      const result = await pollNfInbox(
        {
          trigger: 'manual',
          maxMessages: parsed.data.max_messages,
          drainZeroTouch: parsed.data.drain_zero_touch,
        },
        deps,
      );
      recordExternalApiCall({
        provider: 'gmail_nf_inbox',
        operation: 'poll_nf_inbox_manual',
        ok: result.ok,
        httpStatus: result.ok ? 200 : 502,
        latencyMs: Date.now() - startedAt,
        errorMessage: result.ok ? null : (result.error ?? 'Falha ao consultar caixa Gmail.'),
      });
      res.status(result.ok ? 200 : 502).json(result);
    },
  );

  return router;
}

function createScheduledPollHandler(
  trigger: 'cron' | 'internal',
  deps?: NfInboxRoutesDeps,
) {
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;

  return async (req: Request, res: Response): Promise<void> => {
    const providedToken =
      req.header('x-internal-pipeline-token')?.trim() ??
      req.header('x-cron-secret')?.trim() ??
      '';
    const configuredSecret =
      trigger === 'cron'
        ? (getConfiguredCronSecret(deps?.cronSecret) ??
            getConfiguredInternalToken(deps?.internalPipelineToken))
        : (getConfiguredInternalToken(deps?.internalPipelineToken ?? deps?.cronSecret));
    const providedBearer = extractBearerToken(req);
    const configuredApiToken = getConfiguredApiToken(deps?.apiToken);

    let authorized = false;

    if (providedToken.length > 0 && configuredSecret !== null) {
      if (timingSafeMatches(providedToken, configuredSecret)) {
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
            error: { code: rbac.code, message: rbac.message },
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
            'Autenticação obrigatória via X-Cron-Secret / X-Internal-Pipeline-Token válido ou Authorization: Bearer (super_admin).',
        },
      });
      return;
    }

    const parsed = PollNfInboxBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Payload inválido para verificação da caixa fiscal.',
        },
      });
      return;
    }

    const startedAt = Date.now();
    const result = await pollNfInbox(
      {
        trigger,
        maxMessages: parsed.data.max_messages,
        drainZeroTouch: parsed.data.drain_zero_touch,
      },
      deps,
    );
    recordExternalApiCall({
      provider: 'gmail_nf_inbox',
      operation: `poll_nf_inbox_${trigger}`,
      ok: result.ok,
      httpStatus: result.ok ? 200 : 502,
      latencyMs: Date.now() - startedAt,
      errorMessage: result.ok ? null : (result.error ?? 'Falha ao consultar caixa Gmail.'),
    });
    res.status(result.ok ? 200 : 502).json(result);
  };
}

/**
 * Rota Cloud Scheduler (`POST /api/cron/poll-nf-inbox`).
 */
export function createCronNfInboxRouter(deps?: NfInboxRoutesDeps): Router {
  const router = express.Router();
  router.post('/poll-nf-inbox', createScheduledPollHandler('cron', deps));
  return router;
}

/**
 * Rota interna Cloud Run (`POST /api/internal/pipeline/poll-nf-inbox`).
 */
export function createInternalNfInboxRouter(deps?: NfInboxRoutesDeps): Router {
  const router = express.Router();
  router.post('/poll-nf-inbox', createScheduledPollHandler('internal', deps));
  return router;
}
