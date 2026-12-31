import crypto from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { resolveAllowedCorsOrigins } from '../config/env.ts';
import { getFirebaseApp } from '../config/firebase.ts';
import type { VerifiedFirebaseUser } from './userOnboardingRoutes.ts';
import {
  DEFAULT_MAX_QUOTE_CANDIDATES_PER_KEY,
  FirestoreQuoteTaxonomyCandidatesStore,
  getQuoteTaxonomyCandidates,
  MAX_QUOTE_CANDIDATES_PER_KEY,
  MAX_QUOTE_ITEMS_PER_REQUEST,
  type QuoteTaxonomyCandidatesStore,
} from '../services/quoteTaxonomyCandidatesService.ts';

import {
  getRetailNetworkMetadata,
  isRetailNetworkEnabled,
  RETAIL_NETWORK_REGISTRY,
} from '../config/retailNetworks.ts';
import {
  buildVtexOneClickCartUrl,
  OBA_DEFAULT_SALES_CHANNEL,
  OBA_DEFAULT_SELLER_ID,
} from '../services/obaHortifrutiConnectorService.ts';
import type { RecompraUtmContext } from '../utils/recompraUtm.ts';

const SAFE_REQUESTED_KEY_REGEX = /^[^\p{Cc}<>{}$]{1,120}$/u;
const SAFE_CEP_REGEX = /^\d{5}-?\d{3}$/;
const SAFE_EAN_REGEX = /^\d{8,14}$/;
const SAFE_SKU_OR_SELLER_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_SALES_CHANNEL_REGEX = /^\d{1,4}$/;

export interface QuoteRoutesDeps {
  verifyFirebaseIdToken?: (idToken: string) => Promise<VerifiedFirebaseUser | null>;
  apiToken?: string;
  envSource?: NodeJS.ProcessEnv;
  store?: QuoteTaxonomyCandidatesStore;
  allowedOrigins?: ReadonlyArray<string>;
}

const QuoteCandidateItemSchema = z.object({
  product_type_key: z
    .string()
    .trim()
    .min(1, 'product_type_key não pode ser vazio.')
    .max(120, 'product_type_key excedeu o limite de 120 caracteres.')
    .regex(SAFE_REQUESTED_KEY_REGEX, 'product_type_key contém caracteres inválidos.'),
  anchor_ean: z
    .union([
      z.string().trim().regex(SAFE_EAN_REGEX, 'anchor_ean deve conter entre 8 e 14 dígitos.'),
      z.literal(''),
      z.null(),
    ])
    .optional()
    .transform((v) => (typeof v === 'string' && v.length > 0 ? v : null)),
  historical_eans: z
    .array(
      z
        .string()
        .trim()
        .regex(SAFE_EAN_REGEX, 'historical_eans deve conter apenas EANs de 8 a 14 dígitos.'),
    )
    .max(50, 'Informe no máximo 50 historical_eans por item.')
    .optional()
    .default([]),
});

export const QuoteTaxonomyCandidatesBodySchema = z.object({
  cep: z
    .string()
    .trim()
    .regex(SAFE_CEP_REGEX, 'CEP inválido. Informe 8 dígitos no formato 00000000 ou 00000-000.'),
  items: z
    .array(QuoteCandidateItemSchema)
    .min(1, 'Informe pelo menos 1 item para cotação.')
    .max(
      MAX_QUOTE_ITEMS_PER_REQUEST,
      `Informe no máximo ${MAX_QUOTE_ITEMS_PER_REQUEST} itens por lote.`,
    ),
  max_candidates_per_key: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_QUOTE_CANDIDATES_PER_KEY)
    .optional()
    .default(DEFAULT_MAX_QUOTE_CANDIDATES_PER_KEY),
});

const OneClickCartItemBodySchema = z
  .object({
    item_id: z.string().trim().regex(SAFE_SKU_OR_SELLER_REGEX, 'item_id inválido.').optional(),
    itemId: z.string().trim().regex(SAFE_SKU_OR_SELLER_REGEX, 'itemId inválido.').optional(),
    qty: z.coerce.number().positive().max(999).optional(),
    desired_kg: z.coerce.number().positive().max(50).optional(),
    desiredKg: z.coerce.number().positive().max(50).optional(),
    unit_multiplier: z.coerce.number().positive().max(100).optional().nullable(),
    unitMultiplier: z.coerce.number().positive().max(100).optional().nullable(),
    seller_id: z.string().trim().regex(SAFE_SKU_OR_SELLER_REGEX, 'seller_id inválido.').optional(),
    sellerId: z.string().trim().regex(SAFE_SKU_OR_SELLER_REGEX, 'sellerId inválido.').optional(),
  })
  .refine((item) => Boolean(item.item_id || item.itemId), {
    message: 'Informe item_id (SKU VTEX) para cada item do carrinho.',
  });

export const OneClickCartBodySchema = z.object({
  store: z
    .string()
    .trim()
    .min(1, 'Informe a rede desejada em store.')
    .max(64, 'store excedeu o limite de 64 caracteres.')
    .default('oba'),
  items: z
    .array(OneClickCartItemBodySchema)
    .min(1, 'Informe pelo menos 1 item para montar o carrinho 1 clique.')
    .max(100, 'Informe no máximo 100 itens por carrinho 1 clique.'),
  sales_channel: z
    .string()
    .trim()
    .regex(SAFE_SALES_CHANNEL_REGEX, 'sales_channel deve conter 1 a 4 dígitos.')
    .optional(),
  default_seller_id: z
    .string()
    .trim()
    .regex(SAFE_SKU_OR_SELLER_REGEX, 'default_seller_id inválido.')
    .optional(),
  include_cart_hash: z.boolean().optional().default(true),
  utm_context: z
    .enum(['checkout', 'product', 'store_search', 'home'])
    .optional()
    .default('checkout'),
  include_optional_networks: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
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
  if (configured.length > 0 && configured.includes(origin)) {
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

async function authenticateQuoteRequest(
  req: Request,
  deps?: QuoteRoutesDeps,
): Promise<AuthResolution | AuthFailure> {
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
    return { ok: true, mode: 'api_token', uid: null };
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

  return { ok: true, mode: 'firebase', uid: verifiedUser.uid };
}

/**
 * Router autenticado do Novo Motor de Cotação (Fase 1):
 * - `POST /api/quote/taxonomy-candidates`
 */
export function createQuoteRouter(deps?: QuoteRoutesDeps): Router {
  const router = express.Router();
  const resolveStore = (): QuoteTaxonomyCandidatesStore =>
    deps?.store ?? new FirestoreQuoteTaxonomyCandidatesStore();

  router.options('/taxonomy-candidates', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);
    res.status(204).end();
  });

  router.post('/taxonomy-candidates', async (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);

    const auth = await authenticateQuoteRequest(req, deps);
    if (!auth.ok) {
      res.status(auth.status).json({
        ok: false,
        error: { code: auth.code, message: auth.message },
      });
      return;
    }

    const parsed = QuoteTaxonomyCandidatesBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_QUOTE_CANDIDATES_PAYLOAD',
          message: parsed.error.issues[0]?.message ?? 'Payload inválido para cotação por taxonomia.',
          issues: parsed.error.issues.map((iss) => ({
            path: iss.path.join('.'),
            message: iss.message,
          })),
        },
      });
      return;
    }

    try {
      const response = await getQuoteTaxonomyCandidates(parsed.data, {
        store: resolveStore(),
      });
      res.status(200).json(response);
    } catch {
      res.status(500).json({
        ok: false,
        error: {
          code: 'QUOTE_CANDIDATES_INTERNAL_ERROR',
          message: 'Falha interna ao resolver candidatos de cotação por taxonomia.',
        },
      });
    }
  });

  router.options('/one-click-cart', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);
    res.status(204).end();
  });

  router.post('/one-click-cart', async (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);

    const auth = await authenticateQuoteRequest(req, deps);
    if (!auth.ok) {
      res.status(auth.status).json({
        ok: false,
        error: { code: auth.code, message: auth.message },
      });
      return;
    }

    const parsed = OneClickCartBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_ONE_CLICK_CART_PAYLOAD',
          message:
            parsed.error.issues[0]?.message ?? 'Payload inválido para carrinho 1 clique.',
          issues: parsed.error.issues.map((iss) => ({
            path: iss.path.join('.'),
            message: iss.message,
          })),
        },
      });
      return;
    }

    const network = getRetailNetworkMetadata(parsed.data.store);
    const supportedVtexOneClickSlugs = RETAIL_NETWORK_REGISTRY.filter(
      (net) =>
        net.platform === 'vtex' &&
        net.checkoutMode === 'one_click' &&
        Boolean(net.checkoutCartBaseUrl),
    ).map((net) => net.slug);

    if (
      !network ||
      network.platform !== 'vtex' ||
      network.checkoutMode !== 'one_click' ||
      !network.checkoutCartBaseUrl
    ) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'UNSUPPORTED_ONE_CLICK_NETWORK',
          message: `Rede "${parsed.data.store}" não suporta carrinho 1 clique VTEX. Redes suportadas: ${supportedVtexOneClickSlugs.join(', ')}.`,
        },
      });
      return;
    }

    const networkAllowed = isRetailNetworkEnabled(network, {
      envSource: deps?.envSource,
      selectedNetworks: parsed.data.include_optional_networks,
    });
    if (!networkAllowed) {
      const flagLabel = network.featureFlagEnvVar
        ? `${network.featureFlagEnvVar}=false`
        : 'feature flag desativada';
      res.status(403).json({
        ok: false,
        error: {
          code: 'NETWORK_FLAG_DISABLED',
          message: `${network.name} está atrás da flag ${flagLabel}. Ative a flag ou envie include_optional_networks: ["${network.slug}"] para testes controlados.`,
        },
      });
      return;
    }

    try {
      const salesChannel =
        parsed.data.sales_channel ?? network.spRegion.salesChannel ?? OBA_DEFAULT_SALES_CHANNEL;
      const defaultSellerId =
        parsed.data.default_seller_id ?? network.spRegion.defaultSellerId ?? OBA_DEFAULT_SELLER_ID;
      const normalizedItems = parsed.data.items.map((item) => ({
        itemId: (item.item_id ?? item.itemId)!,
        qty: item.qty,
        desiredKg: item.desired_kg ?? item.desiredKg,
        unitMultiplier: item.unit_multiplier ?? item.unitMultiplier ?? null,
        sellerId: item.seller_id ?? item.sellerId,
      }));

      const cartUrl = buildVtexOneClickCartUrl(network, {
        items: normalizedItems,
        salesChannel,
        defaultSellerId,
        includeCartHash: parsed.data.include_cart_hash,
        utmContext: parsed.data.utm_context as RecompraUtmContext,
      });

      res.status(200).json({
        ok: true,
        store: network.slug,
        network_name: network.name,
        checkout_mode: network.checkoutMode,
        min_order_value: network.minOrderValue,
        sales_channel: salesChannel,
        items_count: normalizedItems.length,
        cart_url: cartUrl,
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'ONE_CLICK_CART_BUILD_ERROR',
          message:
            err instanceof Error
              ? err.message
              : `Falha ao montar URL de carrinho 1 clique (${network.name}).`,
        },
      });
    }
  });

  return router;
}
