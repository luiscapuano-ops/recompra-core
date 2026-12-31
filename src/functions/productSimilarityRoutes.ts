import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { resolveAllowedCorsOrigins } from '../config/env.ts';
import { getDb, getFirebaseApp } from '../config/firebase.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';
import type { VerifiedFirebaseUser } from './userOnboardingRoutes.ts';
import type { ProductSimilarityGraphStore } from '../services/productSimilarityGraphService.ts';
import {
  FirestoreDiscoveryGraphStore,
  getOccasionCandidatesByTaxonomy,
  MAX_OCCASION_LIMIT_PER_NODE,
  MAX_OCCASION_TAXONOMY_KEYS,
  type DiscoveryGraphStore,
} from '../services/discoveryGraphService.ts';
import type { ZeroTouchQueueStore } from '../services/zeroTouchQueueService.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';

export interface UserProductSimilarityRoutesDeps {
  verifyFirebaseIdToken?: (idToken: string) => Promise<VerifiedFirebaseUser | null>;
  store?: ProductSimilarityGraphStore;
  discoveryStore?: DiscoveryGraphStore;
  allowedOrigins?: ReadonlyArray<string>;
}

export interface AdminSimilarityGraphRoutesDeps {
  apiToken?: string;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  store?: ProductSimilarityGraphStore;
  zeroTouchQueueStore?: ZeroTouchQueueStore;
  envSource?: NodeJS.ProcessEnv;
  nowFn?: () => Date;
}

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

function applyAuthenticatedCorsHeaders(
  req: Request,
  res: Response,
  methods: string,
  allowedOrigins?: ReadonlyArray<string>,
): void {
  const origin = req.header('origin');
  if (!origin) return;
  const configured =
    allowedOrigins && allowedOrigins.length > 0
      ? allowedOrigins
      : resolveAllowedCorsOrigins();
  if (configured.length === 0 || configured.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
}

async function defaultVerifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseUser | null> {
  try {
    const decoded = await getAuth(getFirebaseApp()).verifyIdToken(idToken);
    if (!decoded?.uid) return null;
    return {
      uid: decoded.uid,
      email: typeof decoded.email === 'string' ? decoded.email : undefined,
      name: typeof decoded.name === 'string' ? decoded.name : undefined,
    };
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
        typeof data.email === 'string' && data.email.trim().length > 0 ? data.email.trim() : doc.id;
      const role = typeof data.role === 'string' ? data.role.trim() : 'viewer';
      return { email, role, active: data.active !== false };
    });
  } catch {
    return [];
  }
}

function createSuperAdminMiddleware(deps?: AdminSimilarityGraphRoutesDeps) {
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;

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

    const actorEmail = (req.header('x-admin-email') ?? '').trim().toLowerCase();
    if (!actorEmail) {
      res.status(403).json({
        ok: false,
        error: {
          code: 'FORBIDDEN_ROLE',
          message: 'Cabeçalho X-Admin-Email obrigatório para operação restrita a super_admin.',
        },
      });
      return;
    }

    const admins = await listAdminUsers();
    const matched = admins.find((a) => a.email.trim().toLowerCase() === actorEmail);
    if (!matched || matched.active === false) {
      res.status(403).json({
        ok: false,
        error: {
          code: 'FORBIDDEN_ROLE',
          message: 'Usuário administrativo inativo ou não cadastrado.',
        },
      });
      return;
    }

    const normalizedRole = matched.role.trim().toLowerCase();
    if (normalizedRole !== 'super_admin') {
      res.status(403).json({
        ok: false,
        error: {
          code: 'FORBIDDEN_ROLE',
          message: `Operação restrita ao papel super_admin (papel atual: ${matched.role}).`,
        },
      });
      return;
    }

    next();
  };
}

/**
 * Router Mobile autenticado via Firebase ID Token (`Authorization: Bearer <firebase_id_token>`):
 * - `GET /api/products/similar?product_id=...&ean=...&limit=6`
 */
export function createUserProductSimilarityRouter(deps?: UserProductSimilarityRoutesDeps): Router {
  const router = express.Router();
  const verifyToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;

  router.options('/similar', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'GET, OPTIONS', deps?.allowedOrigins);
    res.status(204).end();
  });

  router.get('/similar', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'GET, OPTIONS', deps?.allowedOrigins);
    res.status(410).json({
      ok: false,
      error: {
        code: 'GONE',
        message: 'Rota aposentada: utilize GET /api/products/by-taxonomy para candidatos por categoria.',
      },
    });
  });

  router.options('/by-taxonomy', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'GET, OPTIONS', deps?.allowedOrigins);
    res.status(204).end();
  });

  router.get('/by-taxonomy', async (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'GET, OPTIONS', deps?.allowedOrigins);

    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Autenticação obrigatória via Authorization: Bearer <firebase_id_token>.',
        },
      });
      return;
    }

    const verifiedUser = await verifyToken(token);
    if (!verifiedUser?.uid) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'INVALID_FIREBASE_TOKEN',
          message: 'Firebase ID Token inválido ou expirado.',
        },
      });
      return;
    }

    const singleKey =
      typeof req.query.product_type_key === 'string' ? req.query.product_type_key.trim() : '';
    const multiKeys =
      typeof req.query.product_type_keys === 'string' ? req.query.product_type_keys.trim() : '';
    const rawKeys = [
      ...(singleKey ? [singleKey] : []),
      ...(multiKeys ? multiKeys.split(',') : []),
    ]
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);

    if (rawKeys.length === 0 || rawKeys.length > MAX_OCCASION_TAXONOMY_KEYS) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Informe entre 1 e ${MAX_OCCASION_TAXONOMY_KEYS} chaves em product_type_key ou product_type_keys.`,
        },
      });
      return;
    }

    const invalidKey = rawKeys.find((k) => k.length > 120 || /[\x00-\x1f\x7f]/.test(k));
    if (invalidKey) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `product_type_key inválida: "${invalidKey}".`,
        },
      });
      return;
    }

    const rawLimit = req.query.limit_per_node ?? req.query.limit;
    const limitParsed =
      rawLimit !== undefined
        ? z.coerce.number().int().min(1).max(MAX_OCCASION_LIMIT_PER_NODE).safeParse(rawLimit)
        : ({ success: true, data: undefined } as const);
    if (!limitParsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Parâmetro limit_per_node inválido.',
        },
      });
      return;
    }

    const includeStoreOffers = req.query.include_store_offers !== 'false';

    try {
      const discoveryStore = deps?.discoveryStore ?? new FirestoreDiscoveryGraphStore();
      const result = await getOccasionCandidatesByTaxonomy(
        {
          productTypeKeys: rawKeys,
          uid: verifiedUser.uid,
          limitPerNode: limitParsed.data,
          includeStoreOffers,
        },
        { store: discoveryStore },
      );
      res.status(200).json(result);
    } catch {
      res.status(500).json({
        ok: false,
        error: {
          code: 'PRODUCTS_BY_TAXONOMY_ERROR',
          message: 'Erro ao consultar candidatos do grafo por nó de taxonomia.',
        },
      });
    }
  });

  return router;
}

/**
 * Router administrativo (`super_admin` obrigatório) para reconstrução idempotente
 * do grafo de similaridade (`POST /api/admin/similarity-graph/rebuild`).
 */
export function createAdminSimilarityGraphRouter(deps?: AdminSimilarityGraphRoutesDeps): Router {
  const router = express.Router();
  const requireSuperAdmin = createSuperAdminMiddleware(deps);

  router.post(
    '/similarity-graph/rebuild',
    requireSuperAdmin,
    (_req: Request, res: Response) => {
      res.status(410).json({
        ok: false,
        error: {
          code: 'GONE',
          message: 'Rota aposentada: reconstrução de product_similarity_edges foi desativada.',
        },
      });
    },
  );

  return router;
}
