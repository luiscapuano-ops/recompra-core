import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import { getDb } from '../config/firebase.ts';
import {
  buildUsageTelemetrySummary,
  createFirestoreUsageTelemetryStore,
  DEFAULT_USAGE_BATCH_READ_LIMIT,
  DEFAULT_USAGE_WINDOW_DAYS,
  groupUsageBatchesIntoSessions,
  MAX_USAGE_WINDOW_DAYS,
  type UsageSessionJourney,
  type UsageTelemetryStore,
  type UsageTelemetrySummary,
} from '../services/usageTelemetryService.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';
export const DEFAULT_USAGE_TELEMETRY_CACHE_TTL_MS = 45_000;

export interface UsageTelemetryRoutesDeps {
  store?: UsageTelemetryStore;
  apiToken?: string;
  cacheTtlMs?: number;
  nowFn?: () => Date;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
}

export interface UsageTelemetrySummaryResponse {
  ok: true;
  cached: boolean;
  summary: UsageTelemetrySummary;
}

export interface UserUsageSessionsResponse {
  ok: true;
  cached: boolean;
  uid: string;
  window_days: number;
  summary: UsageTelemetrySummary;
  sessions: UsageSessionJourney[];
}

function getConfiguredApiToken(override?: string): string | null {
  const raw = override !== undefined ? override : (process.env.RECOMPRA_API_TOKEN ?? '');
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
  try {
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
  } catch {
    return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
  }
}

function parseWindowDays(raw: unknown): number {
  const num = typeof raw === 'string' ? Number.parseInt(raw.trim(), 10) : Number.NaN;
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_USAGE_WINDOW_DAYS;
  return Math.max(1, Math.min(MAX_USAGE_WINDOW_DAYS, num));
}

function isValidUidParam(uid: string): boolean {
  return uid.length >= 1 && uid.length <= 128 && !uid.includes('/') && !uid.includes('..');
}

export function createAdminUsageTelemetryRouter(deps?: UsageTelemetryRoutesDeps): Router {
  const router = express.Router();
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;
  const nowFn = deps?.nowFn ?? (() => new Date());
  const cacheTtlMs = deps?.cacheTtlMs ?? DEFAULT_USAGE_TELEMETRY_CACHE_TTL_MS;
  const getStore = (): UsageTelemetryStore => deps?.store ?? createFirestoreUsageTelemetryStore();

  const summaryCache = new Map<string, { expiresAt: number; payload: UsageTelemetrySummary }>();
  const userSessionsCache = new Map<
    string,
    {
      expiresAt: number;
      summary: UsageTelemetrySummary;
      sessions: UsageSessionJourney[];
    }
  >();

  const requireSuperAdmin = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    if (hasVerifiedSuperAdminSession(req)) {
      next();
      return;
    }
    const configured = getConfiguredApiToken(deps?.apiToken);
    if (!configured) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'API_TOKEN_NOT_CONFIGURED',
          message: 'RECOMPRA_API_TOKEN não configurado no ambiente.',
        },
      });
      return;
    }

    const provided = extractBearerToken(req);
    if (!provided || !timingSafeMatches(provided, configured)) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Bearer token ausente ou inválido.',
        },
      });
      return;
    }

    const requestedEmail = (req.header('x-admin-email')?.trim() || DEFAULT_PRIMARY_ADMIN_EMAIL).toLowerCase();
    const admins = await listAdminUsers();
    const match = admins.find(
      (entry) => entry.email.trim().toLowerCase() === requestedEmail && entry.active !== false,
    );
    if (!match || match.role !== 'super_admin') {
      res.status(403).json({
        ok: false,
        error: {
          code: 'FORBIDDEN_SUPER_ADMIN_REQUIRED',
          message: 'Acesso restrito a perfis super_admin ativos.',
        },
      });
      return;
    }

    next();
  };

  router.use('/usage-telemetry', requireSuperAdmin);

  router.get('/usage-telemetry/summary', async (req: Request, res: Response) => {
    try {
      const days = parseWindowDays(req.query.days);
      const force = req.query.force === '1' || req.query.force === 'true';
      const nowMs = nowFn().getTime();
      const cacheKey = `summary:${days}`;

      if (!force) {
        const cached = summaryCache.get(cacheKey);
        if (cached && cached.expiresAt > nowMs) {
          const response: UsageTelemetrySummaryResponse = {
            ok: true,
            cached: true,
            summary: cached.payload,
          };
          res.json(response);
          return;
        }
      }

      const { docs, limitReached } = await getStore().listRecentBatches({
        days,
        maxDocs: DEFAULT_USAGE_BATCH_READ_LIMIT,
      });

      const sessions = groupUsageBatchesIntoSessions(docs, {
        windowDays: days,
        nowMs,
      });

      const summary = buildUsageTelemetrySummary(sessions, {
        windowDays: days,
        totalBatches: docs.length,
        sampleLimitReached: limitReached,
        nowMs,
      });

      summaryCache.set(cacheKey, {
        expiresAt: nowMs + cacheTtlMs,
        payload: summary,
      });

      const response: UsageTelemetrySummaryResponse = {
        ok: true,
        cached: false,
        summary,
      };
      res.json(response);
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'USAGE_TELEMETRY_SUMMARY_ERROR',
          message:
            error instanceof Error
              ? error.message
              : 'Falha ao consolidar resumo de telemetria em lote.',
        },
      });
    }
  });

  router.get('/usage-telemetry/users/:uid/sessions', async (req: Request, res: Response) => {
    try {
      const uid = typeof req.params.uid === 'string' ? req.params.uid.trim() : '';
      if (!isValidUidParam(uid)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_UID',
            message: 'Parâmetro uid inválido.',
          },
        });
        return;
      }

      const days = parseWindowDays(req.query.days);
      const force = req.query.force === '1' || req.query.force === 'true';
      const nowMs = nowFn().getTime();
      const cacheKey = `user:${uid}:${days}`;

      if (!force) {
        const cached = userSessionsCache.get(cacheKey);
        if (cached && cached.expiresAt > nowMs) {
          const response: UserUsageSessionsResponse = {
            ok: true,
            cached: true,
            uid,
            window_days: days,
            summary: cached.summary,
            sessions: cached.sessions,
          };
          res.json(response);
          return;
        }
      }

      const { docs, limitReached } = await getStore().listRecentBatches({
        days,
        uid,
        maxDocs: DEFAULT_USAGE_BATCH_READ_LIMIT,
      });

      const sessions = groupUsageBatchesIntoSessions(docs, {
        uidFilter: uid,
        windowDays: days,
        nowMs,
      });

      const summary = buildUsageTelemetrySummary(sessions, {
        windowDays: days,
        totalBatches: docs.length,
        sampleLimitReached: limitReached,
        nowMs,
      });

      userSessionsCache.set(cacheKey, {
        expiresAt: nowMs + cacheTtlMs,
        summary,
        sessions,
      });

      const response: UserUsageSessionsResponse = {
        ok: true,
        cached: false,
        uid,
        window_days: days,
        summary,
        sessions,
      };
      res.json(response);
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'USAGE_TELEMETRY_USER_SESSIONS_ERROR',
          message:
            error instanceof Error
              ? error.message
              : 'Falha ao carregar jornada de sessões do usuário.',
        },
      });
    }
  });

  return router;
}
