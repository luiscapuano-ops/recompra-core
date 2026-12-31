import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { getDb, getFirebaseApp } from '../config/firebase.ts';
import {
  FirestoreMarketPriceCacheStore,
  normalizeStoreOfferForRead,
  StoreOfferUpsertBodySchema,
  upsertStoreOffers,
  type MarketPriceCacheStore,
} from '../services/marketPriceCacheService.ts';
import {
  FirestoreStoreCategoryTreeStore,
  type StoreCategoryProvider,
  type StoreCategoryTreeStore,
} from '../services/storeCategoryTreeService.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';

const ListStoreOffersQuerySchema = z.object({
  network: z
    .string()
    .trim()
    .regex(/^[a-z0-9_-]{2,40}$/)
    .optional(),
  product_type_key: z.string().trim().min(1).max(160).optional(),
  freshOnly: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export interface MarketPriceCacheRoutesDeps {
  cacheStore?: MarketPriceCacheStore;
  treeStore?: StoreCategoryTreeStore;
  providers?: ReadonlyArray<StoreCategoryProvider>;
  apiToken?: string;
  listAdminUsers?: () => Promise<Array<{ email: string; role: string; active: boolean }>>;
  verifyFirebaseIdToken?: (token: string) => Promise<{ uid: string; email?: string } | null>;
}

function getConfiguredApiToken(override?: string): string | null {
  const raw = override !== undefined ? override : (process.env.RECOMPRA_API_TOKEN ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function timingSafeMatches(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function extractBearerToken(req: Request): string | null {
  const auth = req.header('authorization')?.trim() ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : null;
}

async function defaultVerifyFirebaseIdToken(
  token: string,
): Promise<{ uid: string; email?: string } | null> {
  try {
    const decoded = await getAuth(getFirebaseApp()).verifyIdToken(token);
    return { uid: decoded.uid, email: decoded.email };
  } catch {
    return null;
  }
}

async function defaultListAdminUsers(): Promise<
  Array<{ email: string; role: string; active: boolean }>
> {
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

function attachOfferHandlers(
  router: Router,
  authMiddlewares: ReadonlyArray<(req: Request, res: Response, next: NextFunction) => void | Promise<void>>,
  deps?: MarketPriceCacheRoutesDeps,
): void {
  const cacheStore = deps?.cacheStore ?? new FirestoreMarketPriceCacheStore();
  const treeStore = deps?.treeStore ?? new FirestoreStoreCategoryTreeStore();

  // GET /offers
  router.get('/offers', ...authMiddlewares, async (req: Request, res: Response) => {
    const parsedQuery = ListStoreOffersQuerySchema.safeParse({
      network:
        typeof req.query.network === 'string' && req.query.network.trim().length > 0
          ? req.query.network.trim().toLowerCase()
          : undefined,
      product_type_key:
        typeof req.query.product_type_key === 'string' && req.query.product_type_key.trim().length > 0
          ? req.query.product_type_key.trim()
          : undefined,
      freshOnly: typeof req.query.freshOnly === 'string' ? req.query.freshOnly : undefined,
      limit: req.query.limit,
    });

    if (!parsedQuery.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsedQuery.error.issues[0]?.message ?? 'Parâmetros de consulta inválidos.',
        },
      });
      return;
    }

    try {
      const rawDocs = await cacheStore.listOffers(500);
      let offers = rawDocs.map((doc) =>
        normalizeStoreOfferForRead(doc.id, doc, { providers: deps?.providers }),
      );

      if (parsedQuery.data.network) {
        offers = offers.filter((o) => o.rede_slug === parsedQuery.data.network);
      }
      if (parsedQuery.data.product_type_key) {
        const keyLower = parsedQuery.data.product_type_key.toLowerCase();
        offers = offers.filter((o) => o.product_type_key.toLowerCase() === keyLower);
      }
      if (parsedQuery.data.freshOnly) {
        offers = offers.filter((o) => o.is_fresh);
      }

      offers = offers.slice(0, parsedQuery.data.limit);
      res.json({
        ok: true,
        total: offers.length,
        offers,
      });
    } catch {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: 'Não foi possível consultar o Cache 4 Redes.',
        },
      });
    }
  });

  // POST /offers — grava StoreOffer(s) em `market_price_cache` + retroalimenta `store_category_trees`
  router.post('/offers', ...authMiddlewares, async (req: Request, res: Response) => {
    const parsed = StoreOfferUpsertBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ?? 'Payload StoreOffer inválido para o Cache 4 Redes.',
        },
      });
      return;
    }

    const inputs = 'offers' in parsed.data ? parsed.data.offers : [parsed.data];

    try {
      const result = await upsertStoreOffers(inputs, {
        cacheStore,
        treeStore,
        providers: deps?.providers,
      });
      res.json({ ok: true, ...result });
    } catch {
      res.status(503).json({
        ok: false,
        error: {
          code: 'CACHE_WRITE_FAILED',
          message: 'Não foi possível persistir as ofertas no Cache 4 Redes.',
        },
      });
    }
  });
}

/**
 * Rotas autenticadas (Bearer API Token ou Firebase ID Token) para o Recompra Mobile/Core
 * ler e gravar ofertas padronizadas `StoreOffer` no `Cache 4 Redes` (`market_price_cache`).
 */
export function createMarketPriceCacheRouter(deps?: MarketPriceCacheRoutesDeps): Router {
  const router = express.Router();
  const verifyFirebaseIdToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;

  const requireClientAuth = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    const provided = extractBearerToken(req);
    const configuredApiToken = getConfiguredApiToken(deps?.apiToken);

    if (!provided) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Cabeçalho Authorization: Bearer obrigatório para acessar o Cache 4 Redes.',
        },
      });
      return;
    }

    if (configuredApiToken && timingSafeMatches(provided, configuredApiToken)) {
      next();
      return;
    }

    const decoded = await verifyFirebaseIdToken(provided);
    if (decoded && decoded.uid) {
      next();
      return;
    }

    res.status(401).json({
      ok: false,
      error: {
        code: 'UNAUTHORIZED',
        message: 'Token Bearer inválido ou expirado.',
      },
    });
  };

  const sendGone = (_req: Request, res: Response): void => {
    res.status(410).json({
      ok: false,
      error: {
        code: 'GONE',
        message: 'Rota aposentada: /api/market-cache/offers foi substituída pelo fluxo unificado de cotação.',
      },
    });
  };

  router.get('/offers', requireClientAuth, sendGone);
  router.post('/offers', requireClientAuth, sendGone);
  router.all('/offers', sendGone);
  return router;
}

/**
 * Rotas administrativas (Bearer + RBAC `super_admin`) para o Cache 4 Redes.
 */
export function createAdminMarketPriceCacheRouter(deps?: MarketPriceCacheRoutesDeps): Router {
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
      } else if (!adminUsers.some((u) => u.role === 'super_admin' && u.active)) {
        res.status(403).json({
          ok: false,
          error: {
            code: 'FORBIDDEN',
            message: 'Nenhum perfil super_admin ativo encontrado na política RBAC.',
          },
        });
        return;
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

  attachOfferHandlers(router, [requireAdminBearer, requireSuperAdminRbac], deps);
  return router;
}
