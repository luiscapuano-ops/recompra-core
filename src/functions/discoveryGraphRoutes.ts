import crypto from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { resolveAllowedCorsOrigins } from '../config/env.ts';
import { getFirebaseApp } from '../config/firebase.ts';
import type { VerifiedFirebaseUser } from './userOnboardingRoutes.ts';
import {
  FirestoreDiscoveryGraphStore,
  getActiveRetailerSlugs,
  getInterestRecommendationsForStore,
  getOccasionCandidatesByTaxonomy,
  listActiveDiscoveryTaxonomyNodes,
  DEFAULT_INTEREST_GLOBAL_LIMIT,
  DEFAULT_INTEREST_LIMIT_PER_INTEREST,
  MAX_INTEREST_GLOBAL_LIMIT,
  MAX_INTEREST_LIMIT_PER_INTEREST,
  MAX_INTERESTS_PER_REQUEST,
  MAX_OCCASION_LIMIT_PER_NODE,
  MAX_OCCASION_SKUS_PER_NETWORK,
  MAX_OCCASION_TAXONOMY_KEYS,
  normalizeRetailerSlug,
  type ActiveStockTaxonomySummary,
  type DiscoveryGraphStore,
  type DiscoveryTaxonomyNode,
  type HouseholdDiscoveryRestrictions,
  type SupportedRetailerSlug,
} from '../services/discoveryGraphService.ts';
import {
  generateHydratedOccasionPlan,
  OccasionPlanUpstreamError,
  type OccasionModelRunner,
} from '../services/discoveryOccasionPlanService.ts';
import type { PromptRegistryStore } from '../services/promptRegistryService.ts';

const SAFE_REQUESTED_KEY_REGEX = /^[^\p{Cc}]{1,120}$/u;
const SAFE_PRODUCT_ID_REGEX = /^[a-zA-Z0-9._:@-]{1,160}$/;
const SAFE_EAN_REGEX = /^\d{8,14}$/;
const SAFE_INTEREST_REGEX = /^[^\p{Cc}<>{}$]{2,100}$/u;
const SAFE_UID_REGEX = /^[a-zA-Z0-9._:@-]{3,128}$/;

export interface DiscoveryGraphRoutesDeps {
  verifyFirebaseIdToken?: (idToken: string) => Promise<VerifiedFirebaseUser | null>;
  apiToken?: string;
  envSource?: NodeJS.ProcessEnv;
  store?: DiscoveryGraphStore;
  promptStore?: PromptRegistryStore;
  listTaxonomyNodes?: () => Promise<DiscoveryTaxonomyNode[]>;
  listActiveStockSummary?: () => Promise<ActiveStockTaxonomySummary>;
  occasionModelRunner?: OccasionModelRunner;
  allowedOrigins?: ReadonlyArray<string>;
}

const HouseholdRestrictionsBodySchema = z
  .object({
    strict_vegan: z.boolean().optional(),
    strict_vegetarian: z.boolean().optional(),
    strict_lactose_allergy: z.boolean().optional(),
    strict_celiac_gluten: z.boolean().optional(),
    strict_diabetic: z.boolean().optional(),
    no_alcohol: z.boolean().optional(),
    no_pets: z.boolean().optional(),
    no_babies: z.boolean().optional(),
  })
  .strict();

const OccasionPlanHouseholdRestrictionsSchema = z.object({
  strict_vegan: z.boolean().optional(),
  strict_vegetarian: z.boolean().optional(),
  strict_lactose_allergy: z.boolean().optional(),
  strict_celiac_gluten: z.boolean().optional(),
  strict_diabetic: z.boolean().optional(),
  no_alcohol: z.boolean().optional(),
  no_pets: z.boolean().optional(),
  no_babies: z.boolean().optional(),
});

const OccasionPlanBodySchema = z.object({
  occasion_query: z
    .string()
    .trim()
    .min(2, 'Informe a ocasião desejada (mínimo 2 caracteres).')
    .max(1000, 'occasion_query excedeu o limite de 1000 caracteres.'),
  household_context: z
    .string()
    .trim()
    .max(10_000, 'household_context excedeu o limite de 10.000 caracteres.')
    .nullish()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  pantry_context: z
    .string()
    .trim()
    .max(10_000, 'pantry_context excedeu o limite de 10.000 caracteres.')
    .nullish()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  household_restrictions: OccasionPlanHouseholdRestrictionsSchema.nullish().transform(
    (v) => v ?? undefined,
  ),
  user_id: z
    .string()
    .trim()
    .nullish()
    .transform((v) => (v && v.length > 0 ? v : undefined))
    .pipe(z.string().regex(SAFE_UID_REGEX, 'user_id inválido.').optional()),
  preferred_eans: z
    .array(z.unknown())
    .nullish()
    .transform((arr) => {
      if (!arr) return undefined;
      const cleaned: string[] = [];
      const seen = new Set<string>();
      for (const item of arr) {
        if (typeof item !== 'string' && typeof item !== 'number') continue;
        const digits = String(item).replace(/\D/g, '').trim();
        if (!SAFE_EAN_REGEX.test(digits) || seen.has(digits)) continue;
        seen.add(digits);
        cleaned.push(digits);
        if (cleaned.length >= 100) break;
      }
      return cleaned;
    }),
  max_skus_per_network: z.preprocess(
    (val) => (val === null || val === undefined || val === '' ? undefined : val),
    z.coerce.number().int().min(1).max(MAX_OCCASION_SKUS_PER_NETWORK).optional(),
  ),
  networks: z.array(z.string().trim().min(2).max(40)).max(20).nullish(),
  stores: z.array(z.string().trim().min(2).max(40)).max(20).nullish(),
  store: z.string().trim().min(2).max(40).nullish(),
  store_slug: z.string().trim().min(2).max(40).nullish(),
  exclude_eans: z
    .array(z.string().trim().regex(SAFE_EAN_REGEX, 'exclude_ean deve ter entre 8 e 14 dígitos.'))
    .max(300)
    .optional(),
  exclude_gtins: z
    .array(z.string().trim().regex(SAFE_EAN_REGEX, 'exclude_gtin deve ter entre 8 e 14 dígitos.'))
    .max(300)
    .optional(),
  exclude_sku_ids: z
    .array(z.string().trim().regex(SAFE_PRODUCT_ID_REGEX, 'exclude_sku_id inválido.'))
    .max(300)
    .optional(),
  exclude_store_sku_ids: z
    .array(z.string().trim().regex(SAFE_PRODUCT_ID_REGEX, 'exclude_store_sku_id inválido.'))
    .max(300)
    .optional(),
  exclude_product_ids: z
    .array(z.string().trim().regex(SAFE_PRODUCT_ID_REGEX, 'exclude_product_id inválido.'))
    .max(300)
    .optional(),
}).transform((data) => {
  const activeRetailers = getActiveRetailerSlugs();
  const rawNets = [
    ...(data.networks ?? []),
    ...(data.stores ?? []),
    ...(data.store ? [data.store] : []),
    ...(data.store_slug ? [data.store_slug] : []),
  ];
  const resolvedNetworks = Array.from(
    new Set(
      rawNets
        .map((r) => normalizeRetailerSlug(r))
        .filter((n): n is SupportedRetailerSlug => Boolean(n && activeRetailers.includes(n))),
    ),
  );
  const excludeGtins = Array.from(
    new Set([...(data.exclude_eans ?? []), ...(data.exclude_gtins ?? [])]),
  );
  const excludeSkuIds = Array.from(
    new Set([
      ...(data.exclude_sku_ids ?? []),
      ...(data.exclude_store_sku_ids ?? []),
      ...(data.exclude_product_ids ?? []),
    ]),
  );
  return {
    ...data,
    resolved_networks: resolvedNetworks.length > 0 ? resolvedNetworks : undefined,
    resolved_exclude_gtins: excludeGtins.length > 0 ? excludeGtins : undefined,
    resolved_exclude_sku_ids: excludeSkuIds.length > 0 ? excludeSkuIds : undefined,
  };
});

const OccasionCandidatesBodySchema = z.object({
  product_type_keys: z
    .array(
      z
        .string()
        .trim()
        .min(1, 'Chave de produto não pode ser vazia.')
        .max(120, 'Chave de produto excedeu o limite de 120 caracteres.')
        .regex(SAFE_REQUESTED_KEY_REGEX, 'Chave de produto contém caracteres inválidos.'),
    )
    .min(1, 'Informe pelo menos um product_type_key.')
    .max(
      MAX_OCCASION_TAXONOMY_KEYS,
      `Informe no máximo ${MAX_OCCASION_TAXONOMY_KEYS} product_type_keys por chamada.`,
    ),
  preferred_product_ids: z
    .array(z.string().trim().regex(SAFE_PRODUCT_ID_REGEX, 'preferred_product_id inválido.'))
    .max(100)
    .optional(),
  preferred_eans: z
    .array(z.string().trim().regex(SAFE_EAN_REGEX, 'preferred_ean deve ter entre 8 e 14 dígitos.'))
    .max(100)
    .optional(),
  household_restrictions: HouseholdRestrictionsBodySchema.optional(),
  limit_per_node: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_OCCASION_LIMIT_PER_NODE)
    .optional(),
  include_store_offers: z.boolean().optional().default(true),
  user_id: z.string().trim().regex(SAFE_UID_REGEX, 'user_id inválido.').optional(),
});

const InterestRecommendationsBodySchema = z
  .object({
    user_id: z.string().trim().regex(SAFE_UID_REGEX, 'user_id inválido.').optional(),
    interests: z
      .array(z.string().trim().regex(SAFE_INTEREST_REGEX, 'Interesse contém caracteres inválidos.'))
      .min(1, 'Informe pelo menos um interesse.')
      .max(MAX_INTERESTS_PER_REQUEST, `Informe no máximo ${MAX_INTERESTS_PER_REQUEST} interesses.`),
    store: z.string().trim().min(2).max(40).optional(),
    store_slug: z.string().trim().min(2).max(40).optional(),
    network: z.string().trim().min(2).max(40).optional(),
    exclude_product_ids: z
      .array(z.string().trim().regex(SAFE_PRODUCT_ID_REGEX, 'exclude_product_id inválido.'))
      .max(300)
      .optional()
      .default([]),
    exclude_sku_ids: z
      .array(z.string().trim().regex(SAFE_PRODUCT_ID_REGEX, 'exclude_sku_id inválido.'))
      .max(300)
      .optional()
      .default([]),
    exclude_store_sku_ids: z
      .array(z.string().trim().regex(SAFE_PRODUCT_ID_REGEX, 'exclude_store_sku_id inválido.'))
      .max(300)
      .optional()
      .default([]),
    exclude_eans: z
      .array(z.string().trim().regex(SAFE_EAN_REGEX, 'exclude_ean deve ter entre 8 e 14 dígitos.'))
      .max(300)
      .optional()
      .default([]),
    exclude_gtins: z
      .array(z.string().trim().regex(SAFE_EAN_REGEX, 'exclude_gtin deve ter entre 8 e 14 dígitos.'))
      .max(300)
      .optional()
      .default([]),
    household_restrictions: HouseholdRestrictionsBodySchema.optional(),
    limit_per_interest: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_INTEREST_LIMIT_PER_INTEREST)
      .optional()
      .default(DEFAULT_INTEREST_LIMIT_PER_INTEREST),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_INTEREST_GLOBAL_LIMIT)
      .optional()
      .default(DEFAULT_INTEREST_GLOBAL_LIMIT),
  })
  .transform((data, ctx) => {
    const rawStore = data.store ?? data.store_slug ?? data.network ?? '';
    if (!rawStore) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['store'],
        message: 'Informe a rede escolhida em store ou store_slug (mambo, paodeacucar, stmarche ou naturaldaterra).',
      });
      return z.NEVER;
    }
    const activeRetailers = getActiveRetailerSlugs();
    const normalized = normalizeRetailerSlug(rawStore);
    if (!normalized || !activeRetailers.includes(normalized)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['store'],
        message: `Rede não suportada: "${rawStore}". Use uma das redes ativas: ${activeRetailers.join(', ')}.`,
      });
      return z.NEVER;
    }
    return {
      ...data,
      resolved_store: normalized as SupportedRetailerSlug,
    };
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

interface AuthResolution {
  ok: true;
  mode: 'firebase' | 'api_token';
  uid: string | null;
}

interface AuthFailure {
  ok: false;
  status: 401;
  code: 'UNAUTHORIZED' | 'INVALID_FIREBASE_TOKEN';
  message: string;
}

async function authenticateDiscoveryRequest(
  req: Request,
  deps?: DiscoveryGraphRoutesDeps,
): Promise<AuthResolution | AuthFailure> {
  const token = extractBearerToken(req);
  if (!token) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Autenticação obrigatória via Authorization: Bearer <firebase_id_token>.',
    };
  }

  const expectedApiToken = getConfiguredApiToken(deps?.apiToken, deps?.envSource);
  if (expectedApiToken && timingSafeMatches(token, expectedApiToken)) {
    return { ok: true, mode: 'api_token', uid: null };
  }

  const verifyToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;
  const verifiedUser = await verifyToken(token);
  if (!verifiedUser?.uid) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_FIREBASE_TOKEN',
      message: 'Firebase ID Token inválido ou expirado.',
    };
  }

  return { ok: true, mode: 'firebase', uid: verifiedUser.uid };
}

/**
 * Router autenticado unificado de Descobertas em cima da `product_taxonomy` e
 * de `store_sku_index`:
 * - `GET  /api/discovery/taxonomy-nodes`
 * - `POST /api/discovery/occasion-plan`
 * - `POST /api/discovery/occasion-candidates`
 * - `POST /api/discovery/interest-recommendations`
 */
export function createDiscoveryGraphRouter(deps?: DiscoveryGraphRoutesDeps): Router {
  const router = express.Router();
  const resolveStore = (): DiscoveryGraphStore =>
    deps?.store ?? new FirestoreDiscoveryGraphStore();

  router.options('/taxonomy-nodes', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'GET, OPTIONS', deps?.allowedOrigins);
    res.status(204).end();
  });

  router.options('/occasion-plan', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);
    res.status(204).end();
  });

  router.options('/occasion-candidates', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);
    res.status(204).end();
  });

  router.options('/interest-recommendations', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);
    res.status(204).end();
  });

  // 1) Lista enxuta dos nós ativos da `product_taxonomy` (âncora para Ocasiões no Mobile)
  router.get('/taxonomy-nodes', async (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'GET, OPTIONS', deps?.allowedOrigins);
    const auth = await authenticateDiscoveryRequest(req, deps);
    if (!auth.ok) {
      res.status(auth.status).json({
        ok: false,
        error: { code: auth.code, message: auth.message },
      });
      return;
    }

    try {
      const result = await listActiveDiscoveryTaxonomyNodes({
        store: deps?.store,
      });
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.status(200).json(result);
    } catch {
      res.status(500).json({
        ok: false,
        error: {
          code: 'TAXONOMY_NODES_ERROR',
          message: 'Não foi possível carregar os nós ativos da product_taxonomy.',
        },
      });
    }
  });

  // 1B) Orquestrador completo de Ocasiões (Gemini 3.5 Flash-Lite + hidratação determinística `store_sku_index`)
  router.post('/occasion-plan', async (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);
    const auth = await authenticateDiscoveryRequest(req, deps);
    if (!auth.ok) {
      res.status(auth.status).json({
        ok: false,
        error: { code: auth.code, message: auth.message },
      });
      return;
    }

    const parsed = OccasionPlanBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      console.warn('[discoveryGraphRoutes] POST /occasion-plan 400 VALIDATION_ERROR:', {
        path: firstIssue?.path?.join('.') || 'body',
        code: firstIssue?.code ?? 'invalid',
        message: firstIssue?.message ?? 'Payload inválido.',
      });
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            firstIssue?.message ?? 'Payload inválido para POST /api/discovery/occasion-plan.',
        },
      });
      return;
    }

    if (
      auth.mode === 'firebase' &&
      parsed.data.user_id &&
      parsed.data.user_id !== auth.uid
    ) {
      res.status(403).json({
        ok: false,
        error: {
          code: 'FORBIDDEN_USER_MISMATCH',
          message: 'O user_id informado não corresponde ao usuário autenticado.',
        },
      });
      return;
    }

    const effectiveUid = auth.mode === 'firebase' ? auth.uid : (parsed.data.user_id ?? null);

    try {
      const result = await generateHydratedOccasionPlan(
        {
          occasionQuery: parsed.data.occasion_query,
          householdContext: parsed.data.household_context,
          pantryContext: parsed.data.pantry_context,
          householdRestrictions: parsed.data.household_restrictions,
          uid: effectiveUid,
          preferredEans: parsed.data.preferred_eans,
          networks: parsed.data.resolved_networks,
          excludeGtins: parsed.data.resolved_exclude_gtins,
          excludeSkuIds: parsed.data.resolved_exclude_sku_ids,
          maxSkusPerNetwork: parsed.data.max_skus_per_network,
        },
        {
          store: resolveStore(),
          promptStore: deps?.promptStore,
          listTaxonomyNodes: deps?.listTaxonomyNodes,
          listActiveStockSummary: deps?.listActiveStockSummary,
          modelRunner: deps?.occasionModelRunner,
        },
      );
      if (result.slots.length === 0) {
        console.warn('[discoveryGraphRoutes] POST /occasion-plan retornou 0 slots:', {
          model: result.model,
          prompt_version: result.prompt_version,
          stats: result.stats,
        });
      }
      res.status(200).json(result);
    } catch (err) {
      if (err instanceof OccasionPlanUpstreamError) {
        console.error('[discoveryGraphRoutes] POST /occasion-plan erro upstream:', {
          status: err.statusCode,
          code: err.code,
          message: err.message.slice(0, 240),
        });
        res.status(err.statusCode).json({
          ok: false,
          error: {
            code: err.code,
            message: err.message,
          },
        });
        return;
      }
      console.error('[discoveryGraphRoutes] POST /occasion-plan erro interno:', {
        message: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
      });
      res.status(500).json({
        ok: false,
        error: {
          code: 'OCCASION_PLAN_ERROR',
          message: 'Erro ao gerar plano hidratado para a ocasião informada.',
        },
      });
    }
  });

  // 2) Candidatos hidratados por nó de taxonomia (Ocasiões — Pré-Cotação / Retrocompatibilidade Mobile)
  router.post('/occasion-candidates', async (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);
    const auth = await authenticateDiscoveryRequest(req, deps);
    if (!auth.ok) {
      res.status(auth.status).json({
        ok: false,
        error: { code: auth.code, message: auth.message },
      });
      return;
    }

    const parsed = OccasionCandidatesBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ??
            'Payload inválido para POST /api/discovery/occasion-candidates.',
        },
      });
      return;
    }

    // Proteção contra acesso cruzado de histórico: com Firebase Token, uid é sempre o do token
    if (
      auth.mode === 'firebase' &&
      parsed.data.user_id &&
      parsed.data.user_id !== auth.uid
    ) {
      res.status(403).json({
        ok: false,
        error: {
          code: 'FORBIDDEN_USER_MISMATCH',
          message: 'O user_id informado não corresponde ao usuário autenticado.',
        },
      });
      return;
    }

    const effectiveUid = auth.mode === 'firebase' ? auth.uid : (parsed.data.user_id ?? null);
    const explicitRestrictions: HouseholdDiscoveryRestrictions | undefined = parsed.data
      .household_restrictions
      ? {
          strict_vegan: Boolean(parsed.data.household_restrictions.strict_vegan),
          strict_vegetarian: Boolean(
            parsed.data.household_restrictions.strict_vegetarian ||
              parsed.data.household_restrictions.strict_vegan,
          ),
          strict_lactose_allergy: Boolean(
            parsed.data.household_restrictions.strict_lactose_allergy,
          ),
          strict_celiac_gluten: Boolean(parsed.data.household_restrictions.strict_celiac_gluten),
          strict_diabetic: Boolean(parsed.data.household_restrictions.strict_diabetic),
          no_alcohol: Boolean(parsed.data.household_restrictions.no_alcohol),
          no_pets: Boolean(parsed.data.household_restrictions.no_pets),
          no_babies: Boolean(parsed.data.household_restrictions.no_babies),
        }
      : undefined;

    try {
      const result = await getOccasionCandidatesByTaxonomy(
        {
          productTypeKeys: parsed.data.product_type_keys,
          uid: effectiveUid,
          preferredProductIds: parsed.data.preferred_product_ids,
          preferredEans: parsed.data.preferred_eans,
          householdRestrictions: explicitRestrictions,
          limitPerNode: parsed.data.limit_per_node,
          includeStoreOffers: parsed.data.include_store_offers,
        },
        { store: resolveStore() },
      );
      res.status(200).json(result);
    } catch {
      res.status(500).json({
        ok: false,
        error: {
          code: 'OCCASION_CANDIDATES_ERROR',
          message: 'Erro ao consultar candidatos hidratados para os nós informados.',
        },
      });
    }
  });

  // 3) Recomendações de "Meus Interesses" filtradas pela loja escolhida (Pós-Seleção de Loja)
  router.post('/interest-recommendations', async (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);
    const auth = await authenticateDiscoveryRequest(req, deps);
    if (!auth.ok) {
      res.status(auth.status).json({
        ok: false,
        error: { code: auth.code, message: auth.message },
      });
      return;
    }

    const parsed = InterestRecommendationsBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ??
            'Payload inválido para POST /api/discovery/interest-recommendations.',
        },
      });
      return;
    }

    if (
      auth.mode === 'firebase' &&
      parsed.data.user_id &&
      parsed.data.user_id !== auth.uid
    ) {
      res.status(403).json({
        ok: false,
        error: {
          code: 'FORBIDDEN_USER_MISMATCH',
          message: 'O user_id informado não corresponde ao usuário autenticado.',
        },
      });
      return;
    }

    const effectiveUid = auth.mode === 'firebase' ? auth.uid : (parsed.data.user_id ?? null);

    try {
      const result = await getInterestRecommendationsForStore(
        {
          uid: effectiveUid,
          interests: parsed.data.interests,
          store: parsed.data.resolved_store,
          excludeProductIds: parsed.data.exclude_product_ids,
          excludeSkuIds: [
            ...parsed.data.exclude_sku_ids,
            ...parsed.data.exclude_store_sku_ids,
          ],
          excludeEans: [...parsed.data.exclude_eans, ...parsed.data.exclude_gtins],
          householdRestrictions: parsed.data.household_restrictions,
          limitPerInterest: parsed.data.limit_per_interest,
          globalLimit: parsed.data.limit,
        },
        { store: resolveStore() },
      );
      res.status(200).json(result);
    } catch {
      res.status(500).json({
        ok: false,
        error: {
          code: 'INTEREST_RECOMMENDATIONS_ERROR',
          message: 'Erro ao gerar recomendações de interesses para a loja selecionada.',
        },
      });
    }
  });

  return router;
}
