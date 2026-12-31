import crypto from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { resolveAllowedCorsOrigins } from '../config/env.ts';
import { getFirebaseApp } from '../config/firebase.ts';
import type { VerifiedFirebaseUser } from './userOnboardingRoutes.ts';
import {
  FirestoreDiscoveryGraphStore,
  type DiscoveryGraphStore,
  type DiscoveryTaxonomyNode,
} from '../services/discoveryGraphService.ts';
import {
  DEFAULT_PARSE_TEXT_LIST_MAX_ITEMS,
  MAX_PARSE_TEXT_LIST_MAX_ITEMS,
  MAX_PARSE_TEXT_LIST_RAW_CHARS,
  parseTextList,
  type ParseTextListModelRunner,
} from '../services/parseTextListService.ts';
import type { PromptRegistryStore } from '../services/promptRegistryService.ts';

export interface ParseTextListRoutesDeps {
  verifyFirebaseIdToken?: (idToken: string) => Promise<VerifiedFirebaseUser | null>;
  apiToken?: string;
  envSource?: NodeJS.ProcessEnv;
  store?: DiscoveryGraphStore;
  promptStore?: PromptRegistryStore;
  listTaxonomyNodes?: () => Promise<DiscoveryTaxonomyNode[]>;
  modelRunner?: ParseTextListModelRunner;
  timeoutMs?: number;
  allowedOrigins?: ReadonlyArray<string>;
}

export const ParseTextListBodySchema = z.object({
  rawText: z
    .string({ error: 'Informe rawText como texto não vazio.' })
    .trim()
    .min(1, 'Informe o texto da lista em rawText.')
    .max(
      MAX_PARSE_TEXT_LIST_RAW_CHARS,
      `rawText excedeu o limite máximo de ${MAX_PARSE_TEXT_LIST_RAW_CHARS} caracteres.`,
    ),
  maxItems: z.preprocess(
    (val) => (val === null || val === undefined || val === '' ? undefined : val),
    z.coerce
      .number()
      .int('maxItems deve ser um número inteiro.')
      .min(1, 'maxItems deve ser no mínimo 1.')
      .max(
        MAX_PARSE_TEXT_LIST_MAX_ITEMS,
        `maxItems deve ser no máximo ${MAX_PARSE_TEXT_LIST_MAX_ITEMS}.`,
      )
      .optional()
      .default(DEFAULT_PARSE_TEXT_LIST_MAX_ITEMS),
  ),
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

async function authenticateParseTextListRequest(
  req: Request,
  deps?: ParseTextListRoutesDeps,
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
 * Router autenticado de interpretação de listas em texto livre:
 * - `POST /api/parse-text-list`
 */
export function createParseTextListRouter(deps?: ParseTextListRoutesDeps): Router {
  const router = express.Router();
  const resolveStore = (): DiscoveryGraphStore =>
    deps?.store ?? new FirestoreDiscoveryGraphStore();

  router.options('/', (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);
    res.status(204).end();
  });

  router.post('/', async (req: Request, res: Response) => {
    applyAuthenticatedCorsHeaders(req, res, 'POST, OPTIONS', deps?.allowedOrigins);
    const auth = await authenticateParseTextListRequest(req, deps);
    if (!auth.ok) {
      res.status(auth.status).json({
        ok: false,
        error: { code: auth.code, message: auth.message },
      });
      return;
    }

    const parsed = ParseTextListBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            firstIssue?.message ?? 'Payload inválido para POST /api/parse-text-list.',
        },
      });
      return;
    }

    try {
      const result = await parseTextList(
        {
          rawText: parsed.data.rawText,
          maxItems: parsed.data.maxItems,
        },
        {
          store: resolveStore(),
          promptStore: deps?.promptStore,
          listTaxonomyNodes: deps?.listTaxonomyNodes,
          modelRunner: deps?.modelRunner,
          envSource: deps?.envSource,
          timeoutMs: deps?.timeoutMs,
        },
      );
      res.status(200).json(result);
    } catch (err) {
      console.error('[parseTextListRoutes] POST /api/parse-text-list erro interno:', {
        message: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
      });
      res.status(500).json({
        ok: false,
        error: {
          code: 'PARSE_TEXT_LIST_ERROR',
          message: 'Erro ao interpretar a lista de compras enviada.',
        },
      });
    }
  });

  return router;
}
