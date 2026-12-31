import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import { getAuth } from 'firebase-admin/auth';
import { getDb, getFirebaseApp } from '../config/firebase.ts';
import {
  DISCOVERY_PUBLIC_CACHE_TTL_MS,
  getDiscoveryCatalogStatus,
  getPublicDiscoveryCatalog,
  isValidDiscoveryInterestId,
  refreshAllDiscoveryCatalogs,
  RefreshDiscoveryCatalogBodySchema,
  refreshDiscoveryCatalogForInterest,
  type DiscoveryCatalogStore,
  type DiscoveryInterestId,
  type DiscoveryPoolGeneratorFn,
} from '../services/discoveryCatalogService.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';

export interface DiscoveryCatalogRoutesDeps {
  store?: DiscoveryCatalogStore;
  generator?: DiscoveryPoolGeneratorFn;
  apiToken?: string;
  cacheTtlMs?: number;
  nowFn?: () => Date;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  verifyFirebaseIdToken?: (idToken: string) => Promise<{ uid: string; email?: string } | null>;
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

async function defaultVerifyFirebaseIdToken(
  idToken: string,
): Promise<{ uid: string; email?: string } | null> {
  try {
    const decoded = await getAuth(getFirebaseApp()).verifyIdToken(idToken);
    return { uid: decoded.uid, email: decoded.email };
  } catch {
    return null;
  }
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
    return [];
  }
}

/**
 * Endpoint público/autenticado leve para o Recompra Mobile:
 * - `GET /api/discovery-catalog` (opcional `?interests=vinhos_espumantes,queijos_frios`)
 *
 * Recursos:
 * - Cache em memória de 15 minutos;
 * - Filtra dinamicamente itens patrocinados expirados (`valid_until <= now`);
 * - Se um cabeçalho `Authorization: Bearer ...` for enviado, valida contra `RECOMPRA_API_TOKEN`
 *   ou Firebase ID Token; se inválido, responde `401`.
 */
export function createPublicDiscoveryCatalogRouter(deps?: DiscoveryCatalogRoutesDeps): Router {
  const router = express.Router();
  const verifyFirebaseIdToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;
  const nowFn = deps?.nowFn ?? (() => new Date());
  const cacheTtlMs = deps?.cacheTtlMs ?? DISCOVERY_PUBLIC_CACHE_TTL_MS;

  router.get('/discovery-catalog', async (req: Request, res: Response) => {
    const providedBearer = extractBearerToken(req);
    if (providedBearer) {
      const configuredApiToken = getConfiguredApiToken(deps?.apiToken);
      const matchesApiToken =
        configuredApiToken !== null && timingSafeMatches(providedBearer, configuredApiToken);
      if (!matchesApiToken) {
        const decoded = await verifyFirebaseIdToken(providedBearer);
        if (!decoded?.uid) {
          res.status(401).json({
            ok: false,
            error: {
              code: 'UNAUTHORIZED',
              message: 'Token Bearer inválido ou expirado.',
            },
          });
          return;
        }
      }
    }

    const rawInterests = typeof req.query.interests === 'string' ? req.query.interests.trim() : '';
    let interestsFilter: DiscoveryInterestId[] | undefined;
    if (rawInterests.length > 0) {
      const tokens = rawInterests
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      if (tokens.length > 20) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Informe no máximo 20 categorias em ?interests=.',
          },
        });
        return;
      }
      const invalidId = tokens.find((t) => !isValidDiscoveryInterestId(t));
      if (invalidId) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_INTEREST_ID',
            message: `Categoria de interesse desconhecida: "${invalidId}".`,
          },
        });
        return;
      }
      interestsFilter = Array.from(new Set(tokens)) as DiscoveryInterestId[];
    }

    try {
      const includeLegacyOrganic = req.query.include_legacy_organic === 'true';
      const payload = await getPublicDiscoveryCatalog({
        interests: interestsFilter,
        store: deps?.store,
        now: nowFn(),
        cacheTtlMs,
        includeLegacyOrganic,
      });
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('Deprecation', 'true');
      res.status(200).json(payload);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'DISCOVERY_CATALOG_READ_FAILED',
          message:
            err instanceof Error
              ? err.message
              : 'Não foi possível carregar o catálogo semanal de descobertas.',
        },
      });
    }
  });

  return router;
}

/**
 * Rotas administrativas (Bearer + RBAC `super_admin`) do Catálogo Semanal de Descobertas:
 * - `GET  /api/admin/discovery-catalog/status` (resumo completo das 12 categorias + docs p/ inspeção)
 * - `POST /api/admin/discovery-catalog/refresh` (regenera 1 categoria ou todas as 12 sob demanda)
 */
export function createAdminDiscoveryCatalogRouter(deps?: DiscoveryCatalogRoutesDeps): Router {
  const router = express.Router();
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;
  const nowFn = deps?.nowFn ?? (() => new Date());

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

  const resolveActorEmail = (req: Request): string => {
    const fromHeader = req.header('x-admin-email')?.trim();
    return fromHeader && fromHeader.length > 0 ? fromHeader : DEFAULT_PRIMARY_ADMIN_EMAIL;
  };

  router.get(
    '/discovery-catalog/status',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (_req: Request, res: Response) => {
      try {
        const report = await getDiscoveryCatalogStatus({
          store: deps?.store,
          now: nowFn(),
        });
        res.status(200).json(report);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'DISCOVERY_CATALOG_STATUS_FAILED',
            message:
              err instanceof Error
                ? err.message
                : 'Não foi possível consultar o status do catálogo de descobertas.',
          },
        });
      }
    },
  );

  router.post(
    '/discovery-catalog/refresh',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = RefreshDiscoveryCatalogBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Parâmetros inválidos para atualização.',
          },
        });
        return;
      }

      const requestedId = parsed.data.interest_id;
      if (requestedId && !isValidDiscoveryInterestId(requestedId)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_INTEREST_ID',
            message: `Categoria de interesse desconhecida: "${requestedId}".`,
          },
        });
        return;
      }

      const actorEmail = resolveActorEmail(req);

      try {
        if (requestedId && isValidDiscoveryInterestId(requestedId)) {
          const single = await refreshDiscoveryCatalogForInterest({
            interestId: requestedId,
            generatedBy: 'admin_manual',
            updatedBy: actorEmail,
            store: deps?.store,
            generator: deps?.generator,
            targetPerCategory: parsed.data.target_per_category,
            now: nowFn(),
          });
          res.status(200).json({
            ok: true,
            mode: 'single',
            refreshed_count: 1,
            failed_count: 0,
            week_key: single.doc.week_key,
            season_key: single.doc.season_key,
            season_label: single.doc.season_label,
            preserved_sponsored_count: single.preserved_sponsored_count,
            dropped_expired_sponsored_count: single.dropped_expired_sponsored_count,
            doc: single.doc,
          });
          return;
        }

        const batch = await refreshAllDiscoveryCatalogs({
          generatedBy: 'admin_manual',
          updatedBy: actorEmail,
          store: deps?.store,
          generator: deps?.generator,
          targetPerCategory: parsed.data.target_per_category,
          force: parsed.data.force === true,
          now: nowFn(),
        });
        if (batch.paused === true) {
          res.status(409).json({
            ok: false,
            paused: true,
            mode: 'all',
            error: {
              code: 'DISCOVERY_CATALOG_PAUSED',
              message:
                'A atualização em lote de discovery_catalog está em pausa controlada (Retail Media preservado). Envie { "force": true } para executar sob demanda.',
            },
          });
          return;
        }
        res.status(batch.ok ? 200 : 207).json({
          ...batch,
          mode: 'all',
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'DISCOVERY_CATALOG_REFRESH_FAILED',
            message:
              err instanceof Error
                ? err.message
                : 'Não foi possível regenerar o catálogo semanal de descobertas.',
          },
        });
      }
    },
  );

  return router;
}
