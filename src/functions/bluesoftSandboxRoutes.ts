import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import { z } from 'zod';
import { getDb } from '../config/firebase.ts';
import type { BluesoftFetchLike } from '../engines/bluesoftEnrichment.ts';
import {
  BLUESOFT_SANDBOX_COLLECTION,
  BLUESOFT_SANDBOX_DAILY_QUOTA_LIMIT,
  BLUESOFT_SANDBOX_DEFAULT_MAX_RESULTS_PER_TEXT,
  countTodayBluesoftSandboxApiCalls,
  FirestoreBluesoftSandboxStore,
  listBluesoftSandboxCatalogCandidates,
  runBluesoftSandboxExtraction,
  type BluesoftSandboxStore,
} from '../services/bluesoftSandboxService.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';

const ExtractItemSchema = z.object({
  catalogId: z.string().trim().min(1).max(160).optional(),
  gtin: z.string().trim().max(32).optional(),
  description: z.string().trim().min(1, 'Descrição obrigatória.').max(200),
  mode: z.enum(['GTIN', 'TEXT_SEARCH']),
});

const ExtractBodySchema = z.object({
  provider: z.enum(['BLUESOFT_COSMOS', 'OPEN_FOOD_FACTS']).optional().default('BLUESOFT_COSMOS'),
  items: z
    .array(ExtractItemSchema)
    .min(1, 'Selecione pelo menos 1 produto para consultar.')
    .max(25, 'Máximo de 25 itens por lote.'),
  cosmosToken: z.string().trim().max(300).optional(),
  maxResultsPerText: z.coerce
    .number()
    .int()
    .min(1)
    .max(10)
    .optional()
    .default(BLUESOFT_SANDBOX_DEFAULT_MAX_RESULTS_PER_TEXT),
});

export interface SandboxAdminUserRecord {
  email: string;
  role: string;
  active: boolean;
}

export interface BluesoftSandboxRoutesDeps {
  store?: BluesoftSandboxStore;
  fetchFn?: BluesoftFetchLike;
  delayMs?: number;
  timeoutMs?: number;
  nowFn?: () => Date;
  apiToken?: string;
  envSource?: NodeJS.ProcessEnv;
  listAdminUsers?: () => Promise<SandboxAdminUserRecord[]>;
}

function getConfiguredApiToken(override?: string, envSource?: NodeJS.ProcessEnv): string | null {
  const raw = override !== undefined ? override : ((envSource ?? process.env).RECOMPRA_API_TOKEN ?? '');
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

async function defaultListAdminUsers(): Promise<SandboxAdminUserRecord[]> {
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
 * Rotas 100% isoladas do Sandbox Bluesoft (`/api/admin/bluesoft-sandbox/*`),
 * protegidas por Bearer (`RECOMPRA_API_TOKEN`) + RBAC (`super_admin`).
 *
 * Isolamento absoluto:
 * - Lê `global_products_catalog` exclusivamente em modo somente-leitura.
 * - Escreve e limpa documentos EXCLUSIVAMENTE na coleção `bluesoft_cosmos_sandbox`.
 * - Nunca toca em `product_taxonomy` nem em `store_category_trees`.
 */
export function createBluesoftSandboxRouter(deps?: BluesoftSandboxRoutesDeps): Router {
  const router = express.Router();
  const envSource = deps?.envSource ?? process.env;
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;

  const getStore = (): BluesoftSandboxStore => deps?.store ?? new FirestoreBluesoftSandboxStore();

  const requireAdminBearer = (req: Request, res: Response, next: NextFunction): void => {
    if (hasVerifiedSuperAdminSession(req)) {
      next();
      return;
    }
    const expected = getConfiguredApiToken(deps?.apiToken, envSource);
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
      res.status(500).json({
        ok: false,
        error: {
          code: 'RBAC_CHECK_FAILED',
          message: 'Não foi possível validar o perfil RBAC super_admin.',
        },
      });
    }
  };

  /**
   * GET /api/admin/bluesoft-sandbox/catalog-candidates
   * Lê `global_products_catalog` em modo somente-leitura e cruza em memória com
   * `bluesoft_cosmos_sandbox` para marcar `already_tested`.
   */
  router.get(
    '/bluesoft-sandbox/catalog-candidates',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (_req: Request, res: Response) => {
      try {
        const result = await listBluesoftSandboxCatalogCandidates({
          store: getStore(),
          now: deps?.nowFn ? deps.nowFn() : new Date(),
          envSource,
        });
        res.status(200).json({
          ok: true,
          collection: BLUESOFT_SANDBOX_COLLECTION,
          ...result,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'SANDBOX_CANDIDATES_ERROR',
            message:
              err instanceof Error
                ? err.message
                : 'Erro ao listar candidatos do catálogo para o Sandbox Bluesoft.',
          },
        });
      }
    },
  );

  /**
   * POST /api/admin/bluesoft-sandbox/extract
   * Consulta a API Bluesoft Cosmos (GTIN ou TEXT_SEARCH) e grava os retornos
   * exclusivamente em `bluesoft_cosmos_sandbox`.
   */
  router.post(
    '/bluesoft-sandbox/extract',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = ExtractBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_REQUEST_BODY',
            message: 'Parâmetros inválidos para consulta no Sandbox Bluesoft.',
            issues: parsed.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          },
        });
        return;
      }

      const provider = parsed.data.provider;
      const providedToken = parsed.data.cosmosToken?.trim() ?? '';
      const serverToken = (envSource.BLUESOFT_COSMOS_TOKEN ?? '').trim();
      if (provider === 'BLUESOFT_COSMOS' && !providedToken && !serverToken) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'MISSING_COSMOS_TOKEN',
            message:
              'Token X-Cosmos-Token não informado. Cole o token no campo do Sandbox ou configure BLUESOFT_COSMOS_TOKEN no servidor.',
          },
        });
        return;
      }

      try {
        const summary = await runBluesoftSandboxExtraction(
          {
            provider,
            items: parsed.data.items,
            cosmosToken: providedToken || undefined,
            maxResultsPerText: parsed.data.maxResultsPerText,
          },
          {
            store: getStore(),
            fetchFn: deps?.fetchFn,
            delayMs: deps?.delayMs,
            timeoutMs: deps?.timeoutMs,
            nowFn: deps?.nowFn,
            envSource,
          },
        );
        res.status(200).json({
          collection: BLUESOFT_SANDBOX_COLLECTION,
          ...summary,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'SANDBOX_EXTRACT_ERROR',
            message:
              err instanceof Error
                ? err.message
                : 'Erro ao executar consultas na API Bluesoft Cosmos.',
          },
        });
      }
    },
  );

  /**
   * GET /api/admin/bluesoft-sandbox/items
   * Lista os registros salvos exclusivamente em `bluesoft_cosmos_sandbox` ordenados por `fetched_at` desc.
   */
  router.get(
    '/bluesoft-sandbox/items',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (_req: Request, res: Response) => {
      try {
        const items = await getStore().listSandboxItems(500);
        const now = deps?.nowFn ? deps.nowFn() : new Date();
        const todayApiCallsCount = countTodayBluesoftSandboxApiCalls(items, now);
        res.status(200).json({
          ok: true,
          collection: BLUESOFT_SANDBOX_COLLECTION,
          total: items.length,
          today_api_calls_count: todayApiCallsCount,
          daily_quota_limit: BLUESOFT_SANDBOX_DAILY_QUOTA_LIMIT,
          has_server_token: Boolean((envSource.BLUESOFT_COSMOS_TOKEN ?? '').trim().length > 0),
          items,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'SANDBOX_ITEMS_ERROR',
            message:
              err instanceof Error
                ? err.message
                : 'Erro ao listar resultados do Sandbox Bluesoft.',
          },
        });
      }
    },
  );

  /**
   * DELETE /api/admin/bluesoft-sandbox/items
   * Apaga EXCLUSIVAMENTE os documentos de `bluesoft_cosmos_sandbox`.
   */
  router.delete(
    '/bluesoft-sandbox/items',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (_req: Request, res: Response) => {
      try {
        const deletedCount = await getStore().deleteAllSandboxItems();
        res.status(200).json({
          ok: true,
          collection: BLUESOFT_SANDBOX_COLLECTION,
          deleted_count: deletedCount,
          today_api_calls_count: 0,
          daily_quota_limit: BLUESOFT_SANDBOX_DAILY_QUOTA_LIMIT,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'SANDBOX_CLEAR_ERROR',
            message:
              err instanceof Error
                ? err.message
                : 'Erro ao limpar a coleção bluesoft_cosmos_sandbox.',
          },
        });
      }
    },
  );

  return router;
}
