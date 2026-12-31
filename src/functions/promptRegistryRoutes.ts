import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import { getAuth } from 'firebase-admin/auth';
import { getDb, getFirebaseApp } from '../config/firebase.ts';
import {
  isValidPromptRegistryKey,
  listActivePublicPrompts,
  listPromptRegistryRecords,
  resetPromptToCodeDefault,
  rollbackPromptToVersion,
  RollbackPromptVersionSchema,
  savePromptOverride,
  UpdatePromptOverrideSchema,
  type PromptAppTarget,
  type PromptRegistryKey,
  type PromptRegistryStore,
} from '../services/promptRegistryService.ts';
import {
  buildCompactTaxonomyWhitelistText,
  getActiveRetailerSlugs,
  listActiveDiscoveryTaxonomyNodes,
  listActiveStockTaxonomySummary,
  normalizeRetailerSlug,
  resolveDiscoveryNodeCulinaryFormClass,
  TAXONOMY_DISCOVERY_CACHE_TTL_MS,
  type ActiveStockTaxonomySummary,
  type DiscoveryTaxonomyNode,
  type SupportedRetailerSlug,
} from '../services/discoveryGraphService.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';

export interface PromptRegistryRoutesDeps {
  store?: PromptRegistryStore;
  apiToken?: string;
  envSource?: NodeJS.ProcessEnv;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  verifyFirebaseIdToken?: (idToken: string) => Promise<{ uid: string; email?: string } | null>;
  listTaxonomyNodes?: () => Promise<{
    ok: true;
    total: number;
    cached: boolean;
    nodes: DiscoveryTaxonomyNode[];
  }>;
  listActiveStockSummary?: () => Promise<ActiveStockTaxonomySummary>;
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
    return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
  }
}

/**
 * Rotas administrativas (Bearer + RBAC `super_admin`) de Gestão de Prompts & IA:
 * - `GET  /api/admin/prompts` (cache em memória 30s; `?force=1` força releitura)
 * - `PUT  /api/admin/prompts/:promptKey` (salva nova versão validada + histórico)
 * - `POST /api/admin/prompts/:promptKey/reset` (restaura padrão original do código em 1 clique)
 * - `POST /api/admin/prompts/:promptKey/rollback` (restaura uma versão anterior do histórico em 1 clique)
 */
export function createAdminPromptRegistryRouter(deps?: PromptRegistryRoutesDeps): Router {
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
    '/prompts',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const report = await listPromptRegistryRecords({
          force,
          store: deps?.store,
        });
        res.status(200).json(report);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'PROMPT_REGISTRY_LIST_FAILED',
            message:
              err instanceof Error ? err.message : 'Não foi possível listar o registro de prompts.',
          },
        });
      }
    },
  );

  router.put(
    '/prompts/:promptKey',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const rawKey = String(req.params.promptKey ?? '').trim();
      if (!isValidPromptRegistryKey(rawKey)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_PROMPT_KEY',
            message: `Chave de prompt desconhecida: "${rawKey}".`,
          },
        });
        return;
      }

      const parsed = UpdatePromptOverrideSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Dados inválidos para salvar o prompt.',
          },
        });
        return;
      }

      try {
        const updated = await savePromptOverride({
          promptKey: rawKey,
          system_instruction: parsed.data.system_instruction,
          user_template: parsed.data.user_template,
          title: parsed.data.title,
          description: parsed.data.description,
          note: parsed.data.note,
          updatedBy: resolveActorEmail(req),
          store: deps?.store,
        });
        res.status(200).json({ ok: true, prompt: updated });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'PROMPT_SAVE_FAILED',
            message: err instanceof Error ? err.message : 'Erro ao salvar nova versão do prompt.',
          },
        });
      }
    },
  );

  router.post(
    '/prompts/:promptKey/reset',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const rawKey = String(req.params.promptKey ?? '').trim();
      if (!isValidPromptRegistryKey(rawKey)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_PROMPT_KEY',
            message: `Chave de prompt desconhecida: "${rawKey}".`,
          },
        });
        return;
      }

      try {
        const restored = await resetPromptToCodeDefault({
          promptKey: rawKey,
          updatedBy: resolveActorEmail(req),
          store: deps?.store,
        });
        res.status(200).json({ ok: true, prompt: restored });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'PROMPT_RESET_FAILED',
            message:
              err instanceof Error ? err.message : 'Erro ao restaurar o prompt padrão do código.',
          },
        });
      }
    },
  );

  router.post(
    '/prompts/:promptKey/rollback',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const rawKey = String(req.params.promptKey ?? '').trim();
      if (!isValidPromptRegistryKey(rawKey)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_PROMPT_KEY',
            message: `Chave de prompt desconhecida: "${rawKey}".`,
          },
        });
        return;
      }

      const parsed = RollbackPromptVersionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Informe uma versão válida para rollback.',
          },
        });
        return;
      }

      try {
        const rolledBack = await rollbackPromptToVersion({
          promptKey: rawKey,
          targetVersion: parsed.data.version,
          note: parsed.data.note,
          updatedBy: resolveActorEmail(req),
          store: deps?.store,
        });
        res.status(200).json({ ok: true, prompt: rolledBack });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Erro ao restaurar versão do histórico.';
        const status = msg.includes('não encontrada no histórico') ? 404 : 500;
        res.status(status).json({
          ok: false,
          error: {
            code: status === 404 ? 'VERSION_NOT_FOUND' : 'PROMPT_ROLLBACK_FAILED',
            message: msg,
          },
        });
      }
    },
  );

  return router;
}

/**
 * Endpoint leve de leitura para consumo do Recompra Mobile (e clientes autorizados):
 * - `GET /api/prompts/active` (filtros opcionais `?app=mobile|core` e `?keys=k1,k2`)
 *
 * Nunca expõe metadados administrativos (`updated_by`, `version_history`).
 * Se um cabeçalho `Authorization: Bearer ...` for enviado, valida contra `RECOMPRA_API_TOKEN`
 * ou Firebase ID Token; caso ausente, opera em modo read-only leve com cache de 30s.
 */
export function createPublicActivePromptsRouter(deps?: PromptRegistryRoutesDeps): Router {
  const router = express.Router();
  const verifyFirebaseIdToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;

  router.get('/active', async (req: Request, res: Response) => {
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

    const rawApp = typeof req.query.app === 'string' ? req.query.app.trim().toLowerCase() : '';
    let appFilter: PromptAppTarget | undefined;
    if (rawApp === 'core' || rawApp === 'mobile') {
      appFilter = rawApp;
    } else if (rawApp.length > 0) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Parâmetro app deve ser "core" ou "mobile".',
        },
      });
      return;
    }

    const rawKeys = typeof req.query.keys === 'string' ? req.query.keys.trim() : '';
    let keysFilter: PromptRegistryKey[] | undefined;
    if (rawKeys.length > 0) {
      const splitKeys = rawKeys
        .split(',')
        .map((k) => k.trim())
        .filter((k) => k.length > 0);
      const invalidKey = splitKeys.find((k) => !isValidPromptRegistryKey(k));
      if (invalidKey) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_PROMPT_KEY',
            message: `Chave de prompt desconhecida no filtro: "${invalidKey}".`,
          },
        });
        return;
      }
      keysFilter = splitKeys as PromptRegistryKey[];
    }

    const includeTaxonomy =
      req.query.include_taxonomy === 'true' || req.query.include_taxonomy === '1';

    const rawInStockOnly =
      typeof req.query.in_stock_only === 'string'
        ? req.query.in_stock_only.trim().toLowerCase()
        : '';
    const inStockOnly = !(rawInStockOnly === 'false' || rawInStockOnly === '0');

    const rawNetworkParam =
      typeof req.query.network === 'string' && req.query.network.trim().length > 0
        ? req.query.network.trim()
        : typeof req.query.store === 'string' && req.query.store.trim().length > 0
          ? req.query.store.trim()
          : '';
    let networkFilter: SupportedRetailerSlug | null = null;
    if (rawNetworkParam.length > 0) {
      const activeRetailers = getActiveRetailerSlugs(deps?.envSource);
      const normalized = normalizeRetailerSlug(rawNetworkParam);
      if (!normalized || !activeRetailers.includes(normalized)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `Rede inválida: "${rawNetworkParam}". Use uma das redes suportadas: ${activeRetailers.join(', ')}.`,
          },
        });
        return;
      }
      networkFilter = normalized;
    }

    try {
      const resolveTaxonomyNodes =
        deps?.listTaxonomyNodes ?? (() => listActiveDiscoveryTaxonomyNodes());
      const resolveStockSummary =
        deps?.listActiveStockSummary ??
        (deps?.listTaxonomyNodes ? null : () => listActiveStockTaxonomySummary());
      const shouldResolveStock =
        includeTaxonomy && (inStockOnly || networkFilter !== null) && resolveStockSummary !== null;

      const [payload, taxonomyResult, stockSummary] = await Promise.all([
        listActivePublicPrompts({
          app: appFilter,
          keys: keysFilter,
          store: deps?.store,
        }),
        includeTaxonomy ? resolveTaxonomyNodes() : Promise.resolve(null),
        shouldResolveStock
          ? resolveStockSummary!().catch(() => null)
          : Promise.resolve<ActiveStockTaxonomySummary | null>(null),
      ]);

      let responseBody: Record<string, unknown> = payload;
      if (taxonomyResult) {
        const stockFilterApplied =
          stockSummary !== null &&
          stockSummary.by_key.size > 0 &&
          (inStockOnly || networkFilter !== null);

        const filteredNodes = stockFilterApplied
          ? taxonomyResult.nodes.filter((node) => {
              const stats = stockSummary.by_key.get(node.product_type_key.toLowerCase());
              if (!stats) return false;
              if (networkFilter) {
                return (stats.by_network[networkFilter] ?? 0) > 0;
              }
              return stats.sku_count > 0;
            })
          : taxonomyResult.nodes;

        responseBody = {
          ...payload,
          taxonomy: {
            total: filteredNodes.length,
            total_catalog_nodes: taxonomyResult.total,
            excluded_out_of_stock_count: Math.max(0, taxonomyResult.total - filteredNodes.length),
            in_stock_only: inStockOnly,
            network: networkFilter,
            stock_filter_applied: stockFilterApplied,
            cached: taxonomyResult.cached && (!stockSummary || stockSummary.cached),
            cache_ttl_seconds: Math.round(TAXONOMY_DISCOVERY_CACHE_TTL_MS / 1000),
            nodes: filteredNodes.map((n) => {
              const stats = stockSummary?.by_key.get(n.product_type_key.toLowerCase());
              const skuCount = stats
                ? networkFilter
                  ? (stats.by_network[networkFilter] ?? 0)
                  : stats.sku_count
                : undefined;
              const label = n.product_type_label ?? n.display_name;
              const culinaryFormClass = resolveDiscoveryNodeCulinaryFormClass(n);
              return {
                product_type_key: n.product_type_key,
                display_name: n.display_name,
                product_type_label: label,
                culinary_form_class: culinaryFormClass,
                category: n.category,
                ...(stats
                  ? {
                      sku_count: skuCount,
                      available_networks: stats.available_networks,
                    }
                  : {}),
              };
            }),
            whitelist_format: 'product_type_key|product_type_label|culinary_form_class',
            whitelist_text: buildCompactTaxonomyWhitelistText(filteredNodes),
          },
        };
      }

      res.setHeader('Cache-Control', 'public, max-age=30');
      res.status(200).json(responseBody);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'ACTIVE_PROMPTS_FAILED',
          message:
            err instanceof Error ? err.message : 'Não foi possível consultar os prompts ativos.',
        },
      });
    }
  });

  return router;
}
