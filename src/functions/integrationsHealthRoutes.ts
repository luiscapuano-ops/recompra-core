import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import { getDb } from '../config/firebase.ts';
import {
  buildIntegrationsHealthReport,
  EXTERNAL_API_PROVIDERS,
  pingExternalApiProvider,
  type ApiTelemetryStore,
  type ExternalApiProviderId,
} from '../services/apiTelemetryService.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';
const VALID_PROVIDER_IDS = new Set<string>(EXTERNAL_API_PROVIDERS.map((p) => p.id));

export interface IntegrationsHealthRoutesDeps {
  telemetryStore?: ApiTelemetryStore;
  apiToken?: string;
  envSource?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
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

/**
 * Rotas administrativas (Bearer + RBAC `super_admin`) de saúde e uso das integrações externas:
 * - `GET  /api/admin/integrations/health` (cache 30s; `?force=1` força atualização)
 * - `POST /api/admin/integrations/ping/:provider` (teste ativo sob demanda)
 */
export function createAdminIntegrationsHealthRouter(
  deps?: IntegrationsHealthRoutesDeps,
): Router {
  const router = express.Router();
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;

  const requireAdminBearer = (req: Request, res: Response, next: NextFunction): void => {
    if (hasVerifiedSuperAdminSession(req)) {
      next();
      return;
    }
    const expected = getConfiguredApiToken(deps?.apiToken);
    if (!expected) {
      next();
      return;
    }
    const provided = extractBearerToken(req);
    if (!provided || !timingSafeMatches(provided, expected)) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Token Bearer (RECOMPRA_API_TOKEN) ausente ou inválido.',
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
    try {
      const adminUsers = await listAdminUsers();
      const requestedEmail = req.header('x-admin-email')?.trim().toLowerCase() ?? '';
      if (requestedEmail) {
        const matched = adminUsers.find(
          (u) => u.email.toLowerCase() === requestedEmail && u.active,
        );
        if (!matched || matched.role !== 'super_admin') {
          res.status(403).json({
            ok: false,
            error: {
              code: 'FORBIDDEN',
              message: 'Acesso restrito a administradores com perfil super_admin.',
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
              code: 'FORBIDDEN',
              message: 'Nenhum perfil super_admin ativo encontrado na política RBAC.',
            },
          });
          return;
        }
      }
      next();
    } catch {
      res.status(503).json({
        ok: false,
        error: {
          code: 'RBAC_UNAVAILABLE',
          message: 'Não foi possível validar o perfil RBAC no Firestore.',
        },
      });
    }
  };

  router.get(
    '/integrations/health',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const report = await buildIntegrationsHealthReport({
          force,
          store: deps?.telemetryStore,
          envSource: deps?.envSource,
        });
        res.status(200).json(report);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'INTEGRATIONS_HEALTH_FAILED',
            message:
              err instanceof Error
                ? err.message
                : 'Não foi possível consolidar o status das APIs externas.',
          },
        });
      }
    },
  );

  router.post(
    '/integrations/ping/:provider',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const rawProvider = String(req.params.provider ?? '').trim().toLowerCase();
      if (!VALID_PROVIDER_IDS.has(rawProvider)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_PROVIDER',
            message: `Provedor desconhecido: "${rawProvider}".`,
          },
        });
        return;
      }

      try {
        const ping = await pingExternalApiProvider(rawProvider as ExternalApiProviderId, {
          envSource: deps?.envSource,
          fetchFn: deps?.fetchFn,
        });
        res.status(200).json({ ok: true, ping });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'PROVIDER_PING_FAILED',
            message:
              err instanceof Error
                ? err.message
                : 'Não foi possível testar conectividade com o provedor.',
          },
        });
      }
    },
  );

  return router;
}
