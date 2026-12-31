import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { getFirebaseApp } from '../config/firebase.ts';
import {
  computePriceBenchmarks,
  FirestorePriceBenchmarksStore,
  type PriceBenchmarksDataStore,
} from '../services/priceBenchmarksService.ts';
import {
  FirestoreProductTaxonomyStore,
  type ProductTaxonomyStore,
} from '../services/taxonomyCommercialEnricher.ts';

const PriceBenchmarksQuerySchema = z.object({
  product_type_key: z
    .string()
    .trim()
    .max(2000)
    .optional(),
  macro: z.string().trim().min(1).max(120).optional(),
  network: z
    .string()
    .trim()
    .regex(/^[a-z0-9_-]{2,40}$/, 'network deve ser um slug válido.')
    .optional(),
  uid: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9._:@-]+$/, 'uid inválido.')
    .optional(),
  include_stale_cache: z
    .enum(['true', 'false', '1', '0'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).optional().default(200),
});

export interface IntelligenceRoutesDeps {
  store?: PriceBenchmarksDataStore;
  taxonomyStore?: ProductTaxonomyStore;
  apiToken?: string;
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

/**
 * Router autenticado de Inteligência Comercial (`/api/intelligence/*`):
 * - `GET /api/intelligence/price-benchmarks`: consolida histórico real pago em notas fiscais
 *   + cotações válidas do Cache 4 Redes (`StoreOffer`) com mediana histórica, faixa min/max
 *   e rede mais barata por `product_type_key` na unidade base (`R$/kg`, `R$/L` ou `R$/un`).
 */
export function createIntelligenceRouter(deps?: IntelligenceRoutesDeps): Router {
  const router = express.Router();
  const store = deps?.store ?? new FirestorePriceBenchmarksStore();
  const taxonomyStore = deps?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const verifyFirebaseIdToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;

  const requireBearerAuth = async (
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
          message: 'Cabeçalho Authorization: Bearer obrigatório para acessar inteligência de preços.',
        },
      });
      return;
    }

    if (configuredApiToken && timingSafeMatches(provided, configuredApiToken)) {
      res.locals.authKind = 'api_token';
      next();
      return;
    }

    const decoded = await verifyFirebaseIdToken(provided);
    if (decoded && decoded.uid) {
      res.locals.authKind = 'firebase_jwt';
      res.locals.authUid = decoded.uid;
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

  router.get('/price-benchmarks', requireBearerAuth, async (req: Request, res: Response) => {
    const parsedQuery = PriceBenchmarksQuerySchema.safeParse({
      product_type_key:
        typeof req.query.product_type_key === 'string' && req.query.product_type_key.trim().length > 0
          ? req.query.product_type_key.trim()
          : undefined,
      macro:
        typeof req.query.macro === 'string' && req.query.macro.trim().length > 0
          ? req.query.macro.trim()
          : undefined,
      network:
        typeof req.query.network === 'string' && req.query.network.trim().length > 0
          ? req.query.network.trim().toLowerCase()
          : undefined,
      uid:
        typeof req.query.uid === 'string' && req.query.uid.trim().length > 0
          ? req.query.uid.trim()
          : undefined,
      include_stale_cache:
        typeof req.query.include_stale_cache === 'string'
          ? req.query.include_stale_cache.trim().toLowerCase()
          : undefined,
      limit: req.query.limit,
    });

    if (!parsedQuery.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsedQuery.error.issues[0]?.message ?? 'Parâmetros de filtro inválidos.',
        },
      });
      return;
    }

    // Em chamadas autenticadas via Firebase JWT, `uid` é obrigatório (sem exigir `product_type_key`)
    if (res.locals.authKind === 'firebase_jwt' && !parsedQuery.data.uid) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'O parâmetro uid é obrigatório para consultas autenticadas de benchmarks.',
        },
      });
      return;
    }

    // Se autenticado via Firebase JWT de usuário final e solicitou filtro por `uid`, garante isolamento de propriedade
    if (
      res.locals.authKind === 'firebase_jwt' &&
      parsedQuery.data.uid &&
      parsedQuery.data.uid !== res.locals.authUid
    ) {
      res.status(403).json({
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Não é permitido consultar histórico individual de outro usuário.',
        },
      });
      return;
    }

    const productTypeKeys = parsedQuery.data.product_type_key
      ? parsedQuery.data.product_type_key
          .split(',')
          .map((k) => k.trim().toLowerCase())
          .filter(Boolean)
          .slice(0, 50)
      : undefined;

    const includeStaleCache =
      parsedQuery.data.include_stale_cache === 'false' ||
      parsedQuery.data.include_stale_cache === '0'
        ? false
        : true;

    const effectiveUid =
      parsedQuery.data.uid ??
      (res.locals.authKind === 'firebase_jwt' &&
      typeof res.locals.authUid === 'string' &&
      res.locals.authUid.trim()
        ? res.locals.authUid.trim()
        : undefined);

    try {
      const payload = await computePriceBenchmarks(
        {
          productTypeKeys,
          macro: parsedQuery.data.macro,
          network: parsedQuery.data.network,
          uid: effectiveUid,
          includeStaleCache,
          limit: parsedQuery.data.limit,
        },
        { store, taxonomyStore },
      );

      res.json(payload);
    } catch {
      res.status(503).json({
        ok: false,
        error: {
          code: 'PRICE_BENCHMARKS_UNAVAILABLE',
          message: 'Não foi possível consolidar os benchmarks históricos de preços.',
        },
      });
    }
  });

  return router;
}
