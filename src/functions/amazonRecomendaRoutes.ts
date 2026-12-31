import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { getDb, getFirebaseApp } from '../config/firebase.ts';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import {
  AmazonRecomendaValidationError,
  AMAZON_RECOMENDA_SHARED_CACHE_TTL_MS,
  computeAmazonRecomendaEtag,
  FirestoreAmazonRecomendaStore,
  getAmazonRecomendaDeck,
  getCachedEnrichedAmazonRecomendaDeck,
  invalidateAmazonRecomendaCache,
  syncAmazonRecomendaDeck,
  type AmazonRecomendaStore,
} from '../services/amazonRecomendaService.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';
import type { VerifiedFirebaseUser } from './userOnboardingRoutes.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';
const SAFE_CATEGORY_ID_PARAM_REGEX = /^[a-zA-Z0-9._-]{1,120}$/;
const SAFE_TAXONOMY_KEY_QUERY_REGEX = /^[a-z0-9_]+(?:__[a-z0-9_]+)?$/;

export interface AmazonRecomendaRoutesDeps {
  apiToken?: string;
  envSource?: NodeJS.ProcessEnv;
  store?: AmazonRecomendaStore;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  verifyFirebaseIdToken?: (idToken: string) => Promise<VerifiedFirebaseUser | null>;
  allowedOrigins?: ReadonlyArray<string>;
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
  envSource?: NodeJS.ProcessEnv,
): void {
  const origin = req.header('origin');
  if (!origin) return;
  const env = envSource ?? process.env;
  const rawAllowed = env.RECOMPRA_ALLOWED_ORIGINS || env.CORS_ALLOWED_ORIGINS || '';
  const configured =
    allowedOrigins && allowedOrigins.length > 0
      ? allowedOrigins
      : rawAllowed
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
  if (configured.length > 0 && configured.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, If-None-Match');
  res.setHeader('Access-Control-Expose-Headers', 'ETag');
}

function matchesIfNoneMatch(ifNoneMatchHeader: string | undefined, currentEtag: string): boolean {
  if (!ifNoneMatchHeader || !currentEtag) return false;
  const normalizeTag = (tag: string): string => tag.trim().replace(/^W\//i, '');
  const expected = normalizeTag(currentEtag);
  return ifNoneMatchHeader
    .split(',')
    .map((part) => normalizeTag(part))
    .some((candidate) => candidate === '*' || candidate === expected);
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
    return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
  }
}

function createAdminBearerRbacMiddleware(
  deps: AmazonRecomendaRoutesDeps | undefined,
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
              message: 'Operação restrita ao perfil super_admin.',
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

async function authenticateMobileOrApiRequest(
  req: Request,
  deps?: AmazonRecomendaRoutesDeps,
): Promise<{ ok: true } | { ok: false; status: 401; code: string; message: string }> {
  const token = extractBearerToken(req);
  if (!token) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Autenticação obrigatória via Authorization: Bearer <token>.',
    };
  }

  const expectedApiToken = getConfiguredApiToken(deps?.apiToken, deps?.envSource);
  if (expectedApiToken && timingSafeMatches(token, expectedApiToken)) {
    return { ok: true };
  }

  const verifyToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;
  const verifiedUser = await verifyToken(token);
  if (!verifiedUser?.uid) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_FIREBASE_TOKEN',
      message: 'Token de autenticação inválido ou expirado.',
    };
  }

  return { ok: true };
}

/**
 * Rotas administrativas do baralho "Recompra Recomenda" (Amazon Brasil):
 * - `POST /api/admin/amazon-recomenda/sync`   (upsert idempotente em lote + compliance Amazon)
 * - `GET  /api/admin/amazon-recomenda/status` (status operacional + todas as categorias/opções)
 */
export function createAdminAmazonRecomendaRouter(deps?: AmazonRecomendaRoutesDeps): Router {
  const router = express.Router();
  const requireAdminRead = createAdminBearerRbacMiddleware(deps, false);
  const requireSuperAdminWrite = createAdminBearerRbacMiddleware(deps, true);
  const resolveStore = (): AmazonRecomendaStore =>
    deps?.store ?? new FirestoreAmazonRecomendaStore();
  const nowFn = deps?.nowFn ?? (() => new Date());

  router.post(
    '/amazon-recomenda/sync',
    requireSuperAdminWrite,
    async (req: Request, res: Response) => {
      try {
        const result = await syncAmazonRecomendaDeck(req.body, {
          store: resolveStore(),
          nowIso: nowFn().toISOString(),
        });
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof AmazonRecomendaValidationError) {
          res.status(400).json({
            ok: false,
            error: {
              code: err.code,
              message: err.message,
              issues: err.issues,
            },
          });
          return;
        }
        console.error('[amazonRecomendaRoutes] POST /api/admin/amazon-recomenda/sync erro:', {
          message: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
        });
        res.status(500).json({
          ok: false,
          error: {
            code: 'AMAZON_RECOMENDA_SYNC_ERROR',
            message: 'Falha interna ao sincronizar o baralho Recompra Recomenda.',
          },
        });
      }
    },
  );

  router.get(
    '/amazon-recomenda/status',
    requireAdminRead,
    async (_req: Request, res: Response) => {
      try {
        const deck = await getAmazonRecomendaDeck(
          { includeInactive: true },
          { store: resolveStore() },
        );
        const etag = computeAmazonRecomendaEtag(deck);
        res.setHeader('ETag', etag);
        res.status(200).json({ ...deck, etag });
      } catch (err) {
        console.error('[amazonRecomendaRoutes] GET /api/admin/amazon-recomenda/status erro:', {
          message: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
        });
        res.status(500).json({
          ok: false,
          error: {
            code: 'AMAZON_RECOMENDA_STATUS_ERROR',
            message: 'Falha ao consultar o status do Recompra Recomenda.',
          },
        });
      }
    },
  );

  router.post(
    '/amazon-recomenda/refresh-cache',
    requireSuperAdminWrite,
    async (_req: Request, res: Response) => {
      try {
        const store = resolveStore();
        invalidateAmazonRecomendaCache(deps?.store);
        const refreshed = await getCachedEnrichedAmazonRecomendaDeck({
          store,
          bypassCache: true,
          nowMs: nowFn().getTime(),
        });
        res.setHeader('ETag', refreshed.etag);
        res.status(200).json({
          ok: true,
          refreshed_at: nowFn().toISOString(),
          etag: refreshed.etag,
          categories_count: refreshed.deck.categories.length,
          active_options_count: refreshed.deck.categories.reduce(
            (sum, cat) => sum + cat.options.filter((opt) => opt.is_active).length,
            0,
          ),
        });
      } catch (err) {
        console.error('[amazonRecomendaRoutes] POST /api/admin/amazon-recomenda/refresh-cache erro:', {
          message: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
        });
        res.status(500).json({
          ok: false,
          error: {
            code: 'AMAZON_RECOMENDA_CACHE_REFRESH_ERROR',
            message: 'Falha ao atualizar o cache do baralho Recompra Recomenda.',
          },
        });
      }
    },
  );

  return router;
}

/**
 * Router Mobile/Core autenticado do baralho "Recompra Recomenda" (Amazon Brasil):
 * - `GET /api/amazon-recomenda` (?categoria_id=...&product_type_key=...)
 * - `GET /api/amazon-recomenda/:categoria_id`
 */
export function createPublicAmazonRecomendaRouter(deps?: AmazonRecomendaRoutesDeps): Router {
  const router = express.Router();
  const resolveStore = (): AmazonRecomendaStore =>
    deps?.store ?? new FirestoreAmazonRecomendaStore();

  router.options('/', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'GET, OPTIONS', deps?.allowedOrigins, deps?.envSource);
    res.status(204).end();
  });

  router.options('/:categoria_id', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'GET, OPTIONS', deps?.allowedOrigins, deps?.envSource);
    res.status(204).end();
  });

  router.get('/', async (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'GET, OPTIONS', deps?.allowedOrigins, deps?.envSource);
    const auth = await authenticateMobileOrApiRequest(req, deps);
    if (!auth.ok) {
      res.status(auth.status).json({
        ok: false,
        error: { code: auth.code, message: auth.message },
      });
      return;
    }

    const rawCatId =
      typeof req.query.categoria_id === 'string'
        ? req.query.categoria_id.trim()
        : typeof req.query.category === 'string'
          ? req.query.category.trim()
          : '';
    if (rawCatId && !SAFE_CATEGORY_ID_PARAM_REGEX.test(rawCatId)) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_CATEGORY_ID',
          message: 'Parâmetro categoria_id inválido.',
        },
      });
      return;
    }

    const rawPtk =
      typeof req.query.product_type_key === 'string'
        ? req.query.product_type_key.trim().toLowerCase()
        : '';
    if (rawPtk && !SAFE_TAXONOMY_KEY_QUERY_REGEX.test(rawPtk)) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_PRODUCT_TYPE_KEY',
          message: 'Parâmetro product_type_key inválido.',
        },
      });
      return;
    }

    try {
      const refreshParam =
        typeof req.query.refresh === 'string' ? req.query.refresh.trim().toLowerCase() : '';
      const bypassCache = refreshParam === '1' || refreshParam === 'true';
      const { deck: fullDeck, etag } = await getCachedEnrichedAmazonRecomendaDeck({
        store: deps?.store,
        bypassCache,
        nowMs: (deps?.nowFn ?? (() => new Date()))().getTime(),
      });

      const filteredCategories = fullDeck.categories.filter((cat) => {
        if (rawCatId && cat.categoria_id.toLowerCase() !== rawCatId.toLowerCase()) return false;
        if (rawPtk && cat.recompra_product_type_key !== rawPtk) return false;
        return true;
      });

      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', bypassCache ? 'no-store' : 'private, max-age=300');
      if (!bypassCache && matchesIfNoneMatch(req.header('if-none-match'), etag)) {
        res.status(304).end();
        return;
      }

      res.status(200).json({
        ok: true,
        status: fullDeck.status,
        categories: filteredCategories,
      });
    } catch (err) {
      console.error('[amazonRecomendaRoutes] GET /api/amazon-recomenda erro:', {
        message: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
      });
      res.status(500).json({
        ok: false,
        error: {
          code: 'AMAZON_RECOMENDA_READ_ERROR',
          message: 'Não foi possível carregar o baralho Recompra Recomenda.',
        },
      });
    }
  });

  router.get('/:categoria_id', async (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'GET, OPTIONS', deps?.allowedOrigins, deps?.envSource);
    const auth = await authenticateMobileOrApiRequest(req, deps);
    if (!auth.ok) {
      res.status(auth.status).json({
        ok: false,
        error: { code: auth.code, message: auth.message },
      });
      return;
    }

    const rawCatId = typeof req.params.categoria_id === 'string' ? req.params.categoria_id.trim() : '';
    if (!SAFE_CATEGORY_ID_PARAM_REGEX.test(rawCatId)) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_CATEGORY_ID',
          message: 'categoria_id inválido.',
        },
      });
      return;
    }

    try {
      const refreshParam =
        typeof req.query.refresh === 'string' ? req.query.refresh.trim().toLowerCase() : '';
      const bypassCache = refreshParam === '1' || refreshParam === 'true';
      const { deck: fullDeck, etag } = await getCachedEnrichedAmazonRecomendaDeck({
        store: deps?.store,
        bypassCache,
        nowMs: (deps?.nowFn ?? (() => new Date()))().getTime(),
      });
      const category =
        fullDeck.categories.find(
          (cat) => cat.categoria_id.toLowerCase() === rawCatId.toLowerCase(),
        ) ?? null;
      if (!category) {
        res.status(404).json({
          ok: false,
          error: {
            code: 'CATEGORY_NOT_FOUND',
            message: `Categoria "${rawCatId}" não encontrada no baralho Recompra Recomenda.`,
          },
        });
        return;
      }
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', bypassCache ? 'no-store' : 'private, max-age=300');
      if (!bypassCache && matchesIfNoneMatch(req.header('if-none-match'), etag)) {
        res.status(304).end();
        return;
      }
      res.status(200).json({
        ok: true,
        status: fullDeck.status,
        category,
      });
    } catch (err) {
      console.error('[amazonRecomendaRoutes] GET /api/amazon-recomenda/:categoria_id erro:', {
        message: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
      });
      res.status(500).json({
        ok: false,
        error: {
          code: 'AMAZON_RECOMENDA_READ_ERROR',
          message: 'Não foi possível carregar a categoria solicitada do Recompra Recomenda.',
        },
      });
    }
  });

  return router;
}

export const PUBLIC_AMAZON_RECOMENDA_CACHE_TTL_MS = AMAZON_RECOMENDA_SHARED_CACHE_TTL_MS;

export interface PublicAmazonRecomendaCategoryItem {
  id: string;
  slug: string;
  name: string;
  categoria_id: string;
  categoria_nome: string;
  product_type_key: string;
  recompra_product_type_key: string;
  count: number;
  items_count: number;
}

export interface PublicAmazonRecomendaItem {
  asin: string;
  title: string;
  name: string;
  nome_curado: string;
  brand: string;
  marca: string;
  category: string;
  category_id: string;
  category_name: string;
  product_type_key: string;
  rank: number;
  ordem_baralho: number;
  benefit: string | null;
  highlight: string | null;
  badge_perfil: string;
  image_url: string | null;
  imageUrl: string | null;
  recompra_image_url: string;
  affiliate_url: string;
  affiliateUrl: string;
  tamanho_embalagem: string;
  qtd_minima: number;
  mais_por_menos: boolean;
  delivery_tier: string;
  prazo_dias_sp: number;
  nota: number | null;
  qtd_avaliacoes: number;
  recompra_gtin: string;
}

export interface PublicAmazonRecomendaResponse {
  ok: true;
  associate_tag: string;
  source: string;
  cep_referencia: string;
  generated_at: string;
  synced_at: string;
  categories_count: number;
  items_count: number;
  cached: boolean;
  categories: PublicAmazonRecomendaCategoryItem[];
  items: PublicAmazonRecomendaItem[];
}

export interface PublicUnauthenticatedAmazonRecomendaDeps {
  store?: AmazonRecomendaStore;
  cacheTtlMs?: number;
  nowFn?: () => Date;
}

function applyPublicReadOnlyCorsHeaders(res: Response): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, If-None-Match');
  res.setHeader('Access-Control-Expose-Headers', 'ETag');
  res.setHeader('Access-Control-Max-Age', '86400');
}

export function buildPublicAmazonRecomendaPayload(
  deck: Awaited<ReturnType<typeof getAmazonRecomendaDeck>>,
  cached: boolean,
): PublicAmazonRecomendaResponse | null {
  const categories: PublicAmazonRecomendaCategoryItem[] = [];
  const items: PublicAmazonRecomendaItem[] = [];

  for (const cat of deck.categories) {
    const activeOptions = cat.options.filter((opt) => opt.is_active);
    if (activeOptions.length === 0) continue;

    categories.push({
      id: cat.categoria_id,
      slug: cat.categoria_id,
      name: cat.categoria_nome,
      categoria_id: cat.categoria_id,
      categoria_nome: cat.categoria_nome,
      product_type_key: cat.recompra_product_type_key,
      recompra_product_type_key: cat.recompra_product_type_key,
      count: activeOptions.length,
      items_count: activeOptions.length,
    });

    for (const opt of activeOptions) {
      const imageUrl = opt.recompra_image_url ? opt.recompra_image_url : null;
      const highlight = opt.badge_perfil ? opt.badge_perfil : null;
      items.push({
        asin: opt.asin,
        title: opt.nome_curado,
        name: opt.nome_curado,
        nome_curado: opt.nome_curado,
        brand: opt.marca,
        marca: opt.marca,
        category: cat.categoria_id,
        category_id: cat.categoria_id,
        category_name: cat.categoria_nome,
        product_type_key: cat.recompra_product_type_key,
        rank: opt.ordem_baralho,
        ordem_baralho: opt.ordem_baralho,
        benefit: highlight,
        highlight,
        badge_perfil: opt.badge_perfil,
        image_url: imageUrl,
        imageUrl,
        recompra_image_url: opt.recompra_image_url,
        affiliate_url: opt.affiliate_url,
        affiliateUrl: opt.affiliate_url,
        tamanho_embalagem: opt.tamanho_embalagem,
        qtd_minima: opt.qtd_minima,
        mais_por_menos: opt.mais_por_menos,
        delivery_tier: opt.delivery_tier,
        prazo_dias_sp: opt.prazo_dias_sp,
        nota: opt.nota,
        qtd_avaliacoes: opt.qtd_avaliacoes,
        recompra_gtin: opt.recompra_gtin,
      });
    }
  }

  if (categories.length === 0 || items.length === 0) {
    return null;
  }

  const associateTag =
    deck.status?.associate_tag ||
    deck.categories.find((c) => c.associate_tag)?.associate_tag ||
    'recompra-20';

  return {
    ok: true,
    associate_tag: associateTag,
    source: deck.status?.source || '',
    cep_referencia:
      deck.status?.cep_referencia ||
      deck.categories.find((c) => c.cep_referencia)?.cep_referencia ||
      '',
    generated_at:
      deck.status?.generated_at ||
      deck.categories.find((c) => c.last_generated_at)?.last_generated_at ||
      '',
    synced_at:
      deck.status?.synced_at ||
      deck.categories.find((c) => c.updated_at)?.updated_at ||
      '',
    categories_count: categories.length,
    items_count: items.length,
    cached,
    categories,
    items,
  };
}

/**
 * Router público (sem autenticação) da curadoria "Recompra Recomenda — Amazon"
 * para consumo na tela pré-login do Recompra Mobile:
 * - `GET /api/recomenda/amazon`
 * - `GET /api/amazon/recommendations`
 * - `GET /api/recomenda/deck`
 *
 * Recursos:
 * - Leitura direta do Firestore (`amazon_recomenda_categories` + `config/amazon_recomenda_status`);
 * - Cache compartilhado e invalidável com `POST /api/admin/amazon-recomenda/sync`;
 * - Cabeçalho `ETag` (SHA-256 de `synced_at + active_options_count`) e suporte a `If-None-Match -> 304`;
 * - Sem dados mockados/estáticos (retorna 404/503 se vazio ou indisponível);
 * - Zero exposição de preços raspados ou imagens de domínios bloqueados da Amazon.
 */
export function createPublicUnauthenticatedAmazonRecomendaRouter(
  deps?: PublicUnauthenticatedAmazonRecomendaDeps,
): Router {
  const router = express.Router();
  const cacheTtlMs = Math.max(
    0,
    Math.floor(deps?.cacheTtlMs ?? PUBLIC_AMAZON_RECOMENDA_CACHE_TTL_MS),
  );
  const nowFn = deps?.nowFn ?? (() => new Date());

  router.options('/', (_req: Request, res: Response) => {
    applyPublicReadOnlyCorsHeaders(res);
    res.status(204).end();
  });

  router.get('/', async (req: Request, res: Response) => {
    applyPublicReadOnlyCorsHeaders(res);

    const refreshParam =
      typeof req.query.refresh === 'string' ? req.query.refresh.trim().toLowerCase() : '';
    const bypassCache = refreshParam === '1' || refreshParam === 'true';

    try {
      const { deck, cached, etag } = await getCachedEnrichedAmazonRecomendaDeck({
        store: deps?.store,
        bypassCache,
        cacheTtlMs,
        nowMs: nowFn().getTime(),
      });

      const payload = buildPublicAmazonRecomendaPayload(deck, cached);
      if (!payload) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(404).json({
          ok: false,
          error: 'Curadoria Amazon não encontrada',
          categories: [],
          items: [],
        });
        return;
      }

      res.setHeader('ETag', etag);
      res.setHeader(
        'Cache-Control',
        bypassCache ? 'no-store' : 'public, max-age=300',
      );

      if (!bypassCache && matchesIfNoneMatch(req.header('if-none-match'), etag)) {
        res.status(304).end();
        return;
      }

      res.status(200).json(payload);
    } catch (err) {
      console.error('[amazonRecomendaRoutes] GET /api/recomenda/amazon erro:', {
        message: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(503).json({
        ok: false,
        error: 'Curadoria Amazon não encontrada',
        categories: [],
        items: [],
      });
    }
  });

  return router;
}

