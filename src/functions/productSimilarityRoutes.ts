import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { resolveAllowedCorsOrigins } from '../config/env.ts';
import { getDb, getFirebaseApp } from '../config/firebase.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';
import type { VerifiedFirebaseUser } from './userOnboardingRoutes.ts';
import {
  DEFAULT_MAX_EDGES_PER_SOURCE,
  DEFAULT_SIMILAR_PRODUCTS_LIMIT,
  FirestoreProductSimilarityGraphStore,
  getSimilarProductsForMobile,
  MAX_SIMILAR_PRODUCTS_LIMIT,
  rebuildProductSimilarityGraph,
  type ProductSimilarityGraphStore,
} from '../services/productSimilarityGraphService.ts';
import {
  FirestoreDiscoveryGraphStore,
  getOccasionCandidatesByTaxonomy,
  MAX_OCCASION_LIMIT_PER_NODE,
  MAX_OCCASION_TAXONOMY_KEYS,
  type DiscoveryGraphStore,
} from '../services/discoveryGraphService.ts';
import {
  FirestoreZeroTouchQueueStore,
  type ZeroTouchQueueStore,
} from '../services/zeroTouchQueueService.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';
const SAFE_PRODUCT_ID_REGEX = /^[a-zA-Z0-9._:@-]{1,160}$/;
const SAFE_EAN_REGEX = /^\d{8,14}$/;
const SAFE_TAXONOMY_KEY_REGEX = /^[a-z0-9_]+__[a-z0-9_]+$/;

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

const SimilarProductsQuerySchema = z
  .object({
    product_id: z
      .string()
      .trim()
      .regex(SAFE_PRODUCT_ID_REGEX, 'product_id contém caracteres inválidos.')
      .optional(),
    ean: z
      .string()
      .trim()
      .regex(SAFE_EAN_REGEX, 'ean deve conter entre 8 e 14 dígitos numéricos.')
      .optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_SIMILAR_PRODUCTS_LIMIT)
      .optional()
      .default(DEFAULT_SIMILAR_PRODUCTS_LIMIT),
  })
  .refine((val) => Boolean(val.product_id || val.ean), {
    message: 'Informe product_id ou ean na query string.',
    path: ['product_id'],
  });

const RebuildSimilarityGraphBodySchema = z.object({
  dry_run: z.boolean().optional(),
  product_type_key: z
    .string()
    .trim()
    .toLowerCase()
    .regex(SAFE_TAXONOMY_KEY_REGEX, 'product_type_key inválida.')
    .optional(),
  max_edges_per_source: z.coerce.number().int().min(1).max(20).optional(),
  enqueue: z.boolean().optional(),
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
  const resolveStore = (): ProductSimilarityGraphStore =>
    deps?.store ?? new FirestoreProductSimilarityGraphStore();

  router.options('/similar', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'GET, OPTIONS', deps?.allowedOrigins);
    res.status(204).end();
  });

  router.get('/similar', async (req: Request, res: Response) => {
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

    const parsed = SimilarProductsQuerySchema.safeParse({
      product_id: typeof req.query.product_id === 'string' ? req.query.product_id : undefined,
      ean: typeof req.query.ean === 'string' ? req.query.ean : undefined,
      limit: req.query.limit !== undefined ? req.query.limit : undefined,
    });
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Parâmetros inválidos para /api/products/similar.',
        },
      });
      return;
    }

    try {
      const result = await getSimilarProductsForMobile(
        {
          productId: parsed.data.product_id ?? null,
          ean: parsed.data.ean ?? null,
          limit: parsed.data.limit,
        },
        { store: resolveStore() },
      );

      if (!result) {
        res.status(404).json({
          ok: false,
          error: {
            code: 'PRODUCT_NOT_FOUND',
            message: 'Produto de origem não encontrado no catálogo global.',
          },
        });
        return;
      }

      res.status(200).json({
        ok: true,
        ...result,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'SIMILAR_PRODUCTS_ERROR',
          message:
            err instanceof Error && err.message.trim().length > 0
              ? err.message.trim()
              : 'Erro ao consultar produtos similares.',
        },
      });
    }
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
  const resolveStore = (): ProductSimilarityGraphStore =>
    deps?.store ?? new FirestoreProductSimilarityGraphStore();
  const resolveQueueStore = (): ZeroTouchQueueStore =>
    deps?.zeroTouchQueueStore ?? new FirestoreZeroTouchQueueStore();

  router.post(
    '/similarity-graph/rebuild',
    requireSuperAdmin,
    async (req: Request, res: Response) => {
      const parsed = RebuildSimilarityGraphBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Payload inválido para POST /api/admin/similarity-graph/rebuild.',
          },
        });
        return;
      }

      const now = deps?.nowFn ? deps.nowFn() : new Date();
      const actorEmail = (req.header('x-admin-email') ?? '').trim().toLowerCase() || null;

      try {
        if (parsed.data.enqueue === true) {
          const queueStore = resolveQueueStore();
          if (!queueStore.enqueueSimilarityGraphRebuildJob) {
            res.status(501).json({
              ok: false,
              error: {
                code: 'QUEUE_UNSUPPORTED',
                message: 'A fila pipeline_jobs não suporta jobs similarity_graph_rebuild.',
              },
            });
            return;
          }
          const job = await queueStore.enqueueSimilarityGraphRebuildJob(
            {
              productTypeKey: parsed.data.product_type_key ?? null,
              maxEdgesPerSource: parsed.data.max_edges_per_source ?? DEFAULT_MAX_EDGES_PER_SOURCE,
              requestedBy: actorEmail,
            },
            { now },
          );
          res.status(202).json({
            ok: true,
            enqueued: true,
            job_id: job.id,
            job_type: job.job_type,
            status: job.status,
          });
          return;
        }

        const result = await rebuildProductSimilarityGraph(
          {
            dryRun: parsed.data.dry_run === true,
            productTypeKey: parsed.data.product_type_key ?? null,
            maxEdgesPerSource: parsed.data.max_edges_per_source ?? DEFAULT_MAX_EDGES_PER_SOURCE,
            nowIso: now.toISOString(),
          },
          { store: resolveStore() },
        );

        res.status(200).json(result);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'SIMILARITY_GRAPH_REBUILD_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao reconstruir product_similarity_edges.',
          },
        });
      }
    },
  );

  return router;
}
