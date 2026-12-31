import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { resolveAllowedCorsOrigins } from '../config/env.ts';
import { getDb, getFirebaseApp } from '../config/firebase.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  validateSuperAdminRbacFailClosed,
  verifyAdminBearerOrSession,
} from '../services/adminSessionAuthService.ts';
import {
  FirestoreInternalStorePathsReader,
  FirestoreStoreCategoryTreeStore,
  getBrowserFallbackEndpoints,
  getBrowserFallbackPaginatedGroups,
  getRegisteredStoreCategoryProviders,
  importStoreCategoryTreeFromBrowser,
  syncAllStoreCategoryTrees,
  type FetchLike,
  type InternalStorePathsReader,
  type StoreCategoryProvider,
  type StoreCategoryTreeStore,
} from '../services/storeCategoryTreeService.ts';
import {
  buildCanonicalProductTypeKey,
  CANONICAL_NEW_37_TAXONOMY_NODES,
  containsRetailerBreadcrumb,
  inferDefaultBasalDaysForNode,
  isValidCanonicalProductTypeKey,
  sanitizeCanonicalGenericName,
  sanitizeDefaultBasalDays,
} from '../engines/canonicalTaxonomy.ts';
import {
  canonicalizeHomeStorageLocation,
  isLegacyTaxonomyValue,
  normalizeCategoriaMacro,
} from '../engines/taxonomy.ts';
import { CURATION_GEMINI_MODEL } from '../engines/curationAiSuggester.ts';
import {
  buildManualCreatedTaxonomyNodePayload,
  buildMobileCommercialRulesPayload,
  buildTaxonomyCriteriaMarkdown,
  computeNodeEnrichmentNeeds,
  createEmptyMappedStoreCategories,
  CreateTaxonomyNodeSchema,
  FirestoreProductTaxonomyStore,
  getCommercialRulesCacheVersion,
  invalidateCommercialRulesCache,
  loadFirestoreStoreSkuPriceQuartilesByTaxonomyKey,
  loadHydratedTaxonomyCommercialNodes,
  ManualTaxonomyNodeUpdateSchema,
  migrateTaxonomyPhysicalAndQuoteMetadata,
  runTaxonomyCommercialEnrichmentBatch,
  sanitizeBasalNodeConfig,
  sanitizeDimensionalProfile,
  sanitizeMappedStoreCategories,
  sanitizeSearchAliases,
  seedCanonicalTaxonomyAndBasalCycles,
  suggestTaxonomyNodeMetadata,
  SuggestTaxonomyNodeMetadataSchema,
  triggerAsyncCanonicalNodesEnrichment,
  type CanonicalNodeSeed,
  type CommercialEnrichmentAiFn,
  type HydratedTaxonomyCommercialNode,
  type ManualCommercialFields,
  type ProductTaxonomyStore,
  type SuggestedTaxonomyNodeMetadata,
  type TaxonomyPriceQuartiles,
} from '../services/taxonomyCommercialEnricher.ts';
import {
  inferPhysicalTaxonomySpecForNode,
  sanitizeBrandSensitivity,
  sanitizeConsumptionBaseUnit,
  sanitizeCulinaryFormClass,
  sanitizePerCapitaDailyConsumption,
} from '../engines/taxonomyPhysicalConsumption.ts';
import {
  FirestoreShoppingSessionsFeedbackStore,
  syncClosedShoppingSessionsFeedback,
  type ShoppingSessionsFeedbackStore,
} from '../services/shoppingSessionsFeedbackService.ts';
import {
  cleanConsumerBrandName,
  countEligibleMissingEanCatalogItems,
  enrichCatalogMissingEanBatch,
  FirestoreCatalogCommercialEnricherStore,
  resetOrAuditCommercialEnrichment,
  type CatalogCommercialEnricherDeps,
  type CatalogCommercialEnricherStore,
} from '../services/catalogCommercialEnricher.ts';
import {
  FirestoreCatalogPropagationStore,
  propagateCatalogChangesToUsers,
  type CatalogPropagationStore,
  type CatalogPropagationSummary,
} from '../services/catalogPropagationService.ts';
import {
  deduplicateGlobalCatalogSkus,
  type CatalogDeduplicationStore,
} from '../services/catalogDeduplicationService.ts';
import {
  DEFAULT_BASAL_DAY_ZERO_PHASE_CONFIG,
  getBasalDayZeroPhaseConfig,
  parseHouseholdBasalProfile,
  planBasalV6MetricsForUser,
  sanitizeBasalDayZeroPhaseConfig,
  setBasalDayZeroPhaseConfig,
  type BasalDayZeroPhaseConfig,
  type BasalNodeRuleConfig,
} from '../services/householdBasalProfileService.ts';
import {
  generateCanonicalBasalV6ForProfile,
  type ActiveTaxonomyBasalNode,
} from '../services/unifiedBasalV6GeneratorService.ts';

const BASAL_DAY_ZERO_CONFIG_DOC_ID = 'basal_day_zero_phase';
const SAFE_NODE_ID_PATTERN = /^[a-zA-Z0-9._:@-]{1,160}$/;
const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';

const SyncStoreTreesBodySchema = z.object({
  networks: z
    .array(z.string().trim().regex(/^[a-z0-9_-]{2,40}$/))
    .max(20)
    .optional(),
});

const ImportStoreTreeBodySchema = z.object({
  rede_slug: z.string().trim().regex(/^[a-z0-9_-]{2,40}$/),
  source_url: z.string().trim().url().max(500).optional(),
  paths: z.array(z.string().trim().min(1).max(260)).max(5000).optional(),
  raw_payload: z.unknown().optional(),
});

const EnrichAiBodySchema = z.object({
  limit: z.coerce.number().int().min(1).max(30).default(10),
  offset: z.coerce.number().int().min(0).default(0),
  onlyMissing: z.boolean().optional().default(true),
  force: z.boolean().optional().default(false),
  targetIds: z.array(z.string().trim().min(1).max(160)).max(50).optional(),
  concurrency: z.coerce.number().int().min(1).max(5).optional().default(3),
});

const MobileCommercialRulesQuerySchema = z.object({
  network: z
    .string()
    .trim()
    .regex(/^[a-z0-9_-]{2,40}$/)
    .optional(),
  macro: z.string().trim().min(1).max(120).optional(),
});

const SyncSessionsFeedbackBodySchema = z.object({
  uid: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9._:@-]+$/, 'uid deve conter apenas caracteres seguros.')
    .optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional().default(500),
  dry_run: z.boolean().optional().default(false),
});

const EnrichMissingEanBodySchema = z.object({
  force: z.boolean().optional().default(false),
  limit: z.coerce.number().int().min(1).max(100).optional().default(25),
  offset: z.coerce.number().int().min(0).optional().default(0),
  onlyWithValidGtin: z.boolean().optional().default(false),
  onlyMissingCommercial: z.boolean().optional(),
  only_missing_commercial: z.boolean().optional(),
  retailOnly: z.boolean().optional().default(false),
});

const ResetCommercialEnrichmentBodySchema = z
  .object({
    skuId: z.string().trim().regex(SAFE_NODE_ID_PATTERN, 'skuId inválido.').optional(),
    mode: z.enum(['clear', 'clear_and_revalidate', 'audit_existing']),
  })
  .refine((d) => d.mode === 'audit_existing' || Boolean(d.skuId), {
    message: 'skuId é obrigatório para os modos clear e clear_and_revalidate.',
    path: ['skuId'],
  });

const DeduplicateSkusBodySchema = z.object({
  dryRun: z.boolean().optional().default(true),
});

const SeedCanonicalNodesBodySchema = z.object({
  dryRun: z.boolean().optional().default(false),
});

const CANONICAL_CATALOG_UNIT_BY_LOWER: Readonly<Record<string, 'un' | 'kg' | 'L' | 'ml' | 'g'>> = {
  un: 'un',
  kg: 'kg',
  l: 'L',
  ml: 'ml',
  g: 'g',
};

const CatalogItemFullEditBodySchema = z.object({
  doc_id: z.string().trim().min(1, 'doc_id é obrigatório.').max(128).regex(SAFE_NODE_ID_PATTERN, 'doc_id inválido.'),
  clean_display_name: z.string().trim().min(1, 'clean_display_name é obrigatório.').max(220),
  commercial_name: z.string().trim().max(220).optional().default(''),
  descricao: z.string().trim().min(1, 'descricao é obrigatório.').max(260),
  brand: z.string().trim().max(120).optional().default(''),
  tamanho: z.string().trim().max(80).optional().default(''),
  price_basis: z.enum(['PER_UNIT', 'PER_WEIGHT', 'PER_VOLUME', 'PER_PACK']),
  unidade_efetiva: z
    .string()
    .trim()
    .transform((v) => CANONICAL_CATALOG_UNIT_BY_LOWER[v.toLowerCase()] ?? v)
    .pipe(z.enum(['un', 'kg', 'L', 'ml', 'g'])),
  categoria_macro: z.string().trim().min(1, 'categoria_macro é obrigatório.').max(120),
  subcategoria: z.string().trim().min(1, 'subcategoria é obrigatório.').max(120),
  produto_generico: z.string().trim().min(1, 'produto_generico é obrigatório.').max(120),
  product_type_label: z.string().trim().min(1, 'product_type_label é obrigatório.').max(120),
  product_type_key: z
    .string()
    .trim()
    .min(1, 'product_type_key é obrigatório.')
    .max(140)
    .regex(/^[a-z0-9._-]+$/i, 'product_type_key inválido.'),
  onde_guardamos_efetivo: z.string().trim().min(1, 'onde_guardamos_efetivo é obrigatório.').max(120),
});

export interface AdminUserRbacRecord {
  email: string;
  role: string;
  active: boolean;
}

export interface TaxonomyCommercialRoutesDeps {
  taxonomyStore?: ProductTaxonomyStore;
  treeStore?: StoreCategoryTreeStore;
  sessionsFeedbackStore?: ShoppingSessionsFeedbackStore;
  catalogCommercialStore?: CatalogCommercialEnricherStore;
  catalogCommercialDeps?: CatalogCommercialEnricherDeps;
  catalogDeduplicationStore?: CatalogDeduplicationStore;
  propagationStore?: CatalogPropagationStore;
  internalPathsReader?: InternalStorePathsReader;
  providers?: ReadonlyArray<StoreCategoryProvider>;
  fetchFn?: FetchLike;
  delayBetweenNetworksMs?: number;
  delayBetweenEndpointsMs?: number;
  aiEnrichFn?: CommercialEnrichmentAiFn;
  triggerAsyncEnrichFn?: (seeds: ReadonlyArray<CanonicalNodeSeed>) => Promise<unknown> | void;
  apiToken?: string;
  envSource?: NodeJS.ProcessEnv;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  verifyFirebaseIdToken?: (token: string) => Promise<{ uid: string; email?: string } | null>;
  loadPriceQuartilesByTaxonomyKey?: (
    nodes: ReadonlyArray<HydratedTaxonomyCommercialNode>,
  ) => Promise<ReadonlyMap<string, TaxonomyPriceQuartiles>>;
  commercialRulesCacheTtlMs?: number;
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

async function defaultListAdminUsers(): Promise<AdminUserRbacRecord[]> {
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
 * Rotas administrativas (Bearer + RBAC `super_admin`, fail-closed) para sincronização das árvores
 * das redes (`store_category_trees`), enriquecimento via IA (`gemini-3.5-flash-lite`)
 * e curadoria manual de regras comerciais em `product_taxonomy`.
 */
export function createAdminTaxonomyCommercialRouter(
  deps?: TaxonomyCommercialRoutesDeps,
): Router {
  const router = express.Router();
  const taxonomyStore = deps?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const treeStore = deps?.treeStore ?? new FirestoreStoreCategoryTreeStore();
  const resolveCatalogCommercialStore = (): CatalogCommercialEnricherStore =>
    deps?.catalogCommercialStore ??
    deps?.catalogCommercialDeps?.store ??
    new FirestoreCatalogCommercialEnricherStore();
  const internalPathsReader =
    deps?.internalPathsReader ??
    (deps?.treeStore ? undefined : new FirestoreInternalStorePathsReader());
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;

  const requireAdminBearer = (req: Request, res: Response, next: NextFunction): void => {
    if (
      !verifyAdminBearerOrSession(req, {
        apiToken: deps?.apiToken,
        envSource: deps?.envSource,
      })
    ) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Token Bearer (RECOMPRA_API_TOKEN) ou sessão administrativa ausente/inválida.',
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
    const check = await validateSuperAdminRbacFailClosed(req, listAdminUsers, {
      envSource: deps?.envSource,
    });
    if (!check.ok) {
      res.status(check.status).json({
        ok: false,
        error: {
          code: check.code,
          message: check.message,
        },
      });
      return;
    }
    next();
  };

  // GET /api/admin/taxonomy/commercial-state
  router.get(
    '/taxonomy/commercial-state',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (_req: Request, res: Response) => {
      try {
        const providers = deps?.providers ?? getRegisteredStoreCategoryProviders();
        const shouldQueryCatalogCount = Boolean(
          deps?.catalogCommercialStore ||
            deps?.catalogCommercialDeps?.store ||
            !deps?.taxonomyStore,
        );
        const [storeTrees, nodes, catalogDocsForCount] = await Promise.all([
          treeStore.listTrees().catch(() => []),
          loadHydratedTaxonomyCommercialNodes({ taxonomyStore, providers }),
          shouldQueryCatalogCount
            ? resolveCatalogCommercialStore()
                .listCatalogDocs(1000)
                .catch(() => [])
            : Promise.resolve([]),
        ]);

        const treesBySlug = new Map(storeTrees.map((t) => [t.rede_slug, t]));
        const networkSlugs = providers.map((p) => p.slug);
        const normalizedTrees = providers.map((provider) => {
          const existing = treesBySlug.get(provider.slug);
          const browserFallbackEndpoints = getBrowserFallbackEndpoints(provider);
          const browserFallbackPaginatedGroups = getBrowserFallbackPaginatedGroups(provider);
          if (existing) {
            return {
              ...existing,
              browser_fallback_endpoints: browserFallbackEndpoints,
              ...(browserFallbackPaginatedGroups.length > 0
                ? { browser_fallback_paginated_groups: browserFallbackPaginatedGroups }
                : {}),
            };
          }
          return {
            id: provider.slug,
            rede_slug: provider.slug,
            rede_nome: provider.name,
            platform: provider.platform,
            source_url: provider.endpoints[0] ?? '',
            status: 'not_synced' as const,
            sync_source: 'none' as const,
            api_paths_count: 0,
            internal_history_paths_count: 0,
            total_paths: 0,
            total_departments: 0,
            paths: [],
            tree: [],
            error_message: null,
            last_sync_attempt_at: null,
            created_at: null,
            updated_at: null,
            browser_fallback_endpoints: browserFallbackEndpoints,
            ...(browserFallbackPaginatedGroups.length > 0
              ? { browser_fallback_paginated_groups: browserFallbackPaginatedGroups }
              : {}),
          };
        });

        const enrichedCount = nodes.filter(
          (n) => Boolean(n.dimensional_profile) || Boolean(n.commercial_enriched_at),
        ).length;
        const mappedNodesCount = nodes.filter((n) =>
          Object.values(n.mapped_store_categories ?? {}).some((arr) => arr.length > 0),
        ).length;
        const totalMappedPaths = nodes.reduce(
          (acc, n) =>
            acc +
            Object.values(n.mapped_store_categories ?? {}).reduce((s, arr) => s + arr.length, 0),
          0,
        );
        const pendingMappingCount = nodes.filter(
          (n) => computeNodeEnrichmentNeeds(n, treesBySlug, networkSlugs, true).needMapping,
        ).length;
        const pendingAnyCount = nodes.filter(
          (n) => computeNodeEnrichmentNeeds(n, treesBySlug, networkSlugs, true).hasAnyWork,
        ).length;
        const manualCount = nodes.filter((n) => n.manual_commercial_override === true).length;
        const activeNodesCount = nodes.filter((n) => n.active !== false).length;
        const inactiveNodesCount = nodes.length - activeNodesCount;
        const missingBasalDaysCount = nodes.filter(
          (n) => n.has_persisted_basal_days !== true,
        ).length;
        const existingKeysSet = new Set(nodes.map((n) => n.product_type_key.toLowerCase()));
        const missingSeedNodesCount = CANONICAL_NEW_37_TAXONOMY_NODES.filter(
          (seedNode) => !existingKeysSet.has(seedNode.product_type_key.toLowerCase()),
        ).length;
        const syncedNetworks = normalizedTrees.filter((t) => t.total_paths > 0).length;
        const missingEanCounts = countEligibleMissingEanCatalogItems(catalogDocsForCount, nodes);

        res.json({
          ok: true,
          networks: providers.map((p) => ({
            slug: p.slug,
            name: p.name,
            platform: p.platform,
          })),
          store_trees: normalizedTrees,
          nodes,
          stats: {
            total_nodes: nodes.length,
            active_nodes: activeNodesCount,
            inactive_nodes: inactiveNodesCount,
            missing_basal_days_nodes: missingBasalDaysCount,
            missing_seed_nodes_count: missingSeedNodesCount,
            enriched_nodes: enrichedCount,
            mapped_nodes: mappedNodesCount,
            pending_mapping_nodes: pendingMappingCount,
            total_mapped_paths: totalMappedPaths,
            pending_nodes: pendingAnyCount,
            manual_override_nodes: manualCount,
            synced_networks: syncedNetworks,
            total_networks: providers.length,
            missing_ean_eligible_count: missingEanCounts.missing_ean_eligible,
            missing_ean_only_count: missingEanCounts.missing_ean_eligible,
          },
        });
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'FIRESTORE_UNAVAILABLE',
            message: 'Não foi possível carregar o estado comercial da Taxonomia Mestre.',
          },
        });
      }
    },
  );

  // GET /api/admin/taxonomy/criteria-markdown
  router.get(
    '/taxonomy/criteria-markdown',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (_req: Request, res: Response) => {
      try {
        const providers = deps?.providers ?? getRegisteredStoreCategoryProviders();
        const [storeTrees, allNodes] = await Promise.all([
          treeStore.listTrees().catch(() => []),
          loadHydratedTaxonomyCommercialNodes({ taxonomyStore, providers }),
        ]);
        const activeNodes = allNodes.filter((node) => node.active !== false);

        const exportedAt = new Date().toISOString();
        const markdown = buildTaxonomyCriteriaMarkdown({
          nodes: activeNodes,
          storeTrees,
          providers,
          exportedAt,
          model: CURATION_GEMINI_MODEL,
        });

        res.json({
          ok: true,
          filename: 'recompra-criterios-taxonomia-ia.md',
          model: CURATION_GEMINI_MODEL,
          exported_at: exportedAt,
          total_nodes: activeNodes.length,
          markdown,
        });
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'CRITERIA_EXPORT_FAILED',
            message: 'Não foi possível gerar o documento Markdown de critérios e prompts da IA.',
          },
        });
      }
    },
  );

  // POST /api/admin/taxonomy/sync-store-trees
  router.post(
    '/taxonomy/sync-store-trees',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = SyncStoreTreesBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Parâmetros inválidos para sincronização.',
          },
        });
        return;
      }

      try {
        const result = await syncAllStoreCategoryTrees({
          store: treeStore,
          internalPathsReader,
          providers: deps?.providers,
          networkSlugs: parsed.data.networks,
          fetchFn: deps?.fetchFn,
          delayBetweenNetworksMs: deps?.delayBetweenNetworksMs,
          delayBetweenEndpointsMs: deps?.delayBetweenEndpointsMs,
        });
        res.json({ ok: true, ...result });
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'SYNC_FAILED',
            message: 'Não foi possível sincronizar as árvores de categorias das redes.',
          },
        });
      }
    },
  );

  // POST /api/admin/store-trees/import
  router.post(
    '/store-trees/import',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = ImportStoreTreeBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Parâmetros inválidos para importação da árvore de categorias.',
          },
        });
        return;
      }

      const hasPaths = Array.isArray(parsed.data.paths) && parsed.data.paths.length > 0;
      const hasRawPayload = parsed.data.raw_payload !== undefined;
      if (!hasPaths && !hasRawPayload) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Informe ao menos `paths` ou `raw_payload` para importar a árvore.',
          },
        });
        return;
      }

      try {
        const result = await importStoreCategoryTreeFromBrowser(
          {
            redeSlug: parsed.data.rede_slug,
            paths: parsed.data.paths,
            rawPayload: parsed.data.raw_payload,
            sourceUrl: parsed.data.source_url,
          },
          {
            store: treeStore,
            internalPathsReader,
            providers: deps?.providers,
          },
        );
        res.json({ ok: true, result });
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'Não foi possível importar a árvore de categorias da rede.';
        const isClientValidationErr =
          msg.includes('não registrada') ||
          msg.includes('não autorizado') ||
          msg.includes('Protocolo não permitido') ||
          msg.includes('Nenhum caminho departamental');
        res.status(isClientValidationErr ? 400 : 503).json({
          ok: false,
          error: {
            code: isClientValidationErr ? 'INVALID_STORE_TREE_IMPORT' : 'IMPORT_FAILED',
            message: msg,
          },
        });
      }
    },
  );

  // POST /api/admin/taxonomy/enrich-ai
  router.post(
    '/taxonomy/enrich-ai',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = EnrichAiBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Parâmetros inválidos para enriquecimento.',
          },
        });
        return;
      }

      try {
        const result = await runTaxonomyCommercialEnrichmentBatch(parsed.data, {
          taxonomyStore,
          treeStore,
          providers: deps?.providers,
          aiEnrichFn: deps?.aiEnrichFn,
          envSource: deps?.envSource,
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        res.status(503).json({
          ok: false,
          error: {
            code: 'ENRICHMENT_FAILED',
            message:
              err instanceof Error
                ? err.message
                : 'Não foi possível executar o enriquecimento da Taxonomia Mestre via IA.',
          },
        });
      }
    },
  );

  // PUT /api/admin/taxonomy/nodes/:id
  router.put(
    '/taxonomy/nodes/:id',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const rawId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
      if (!SAFE_NODE_ID_PATTERN.test(rawId)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_NODE_ID',
            message: 'Identificador de nó taxonômico inválido.',
          },
        });
        return;
      }

      const parsed = ManualTaxonomyNodeUpdateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Dados comerciais inválidos.',
          },
        });
        return;
      }

      try {
        const docId = sanitizeFirestoreDocId(rawId);
        const existing = await taxonomyStore.getTaxonomyNode(docId).catch(() => null);
        const providers = deps?.providers ?? getRegisteredStoreCategoryProviders();
        const networkSlugs = providers.map((p) => p.slug);
        const nowIso = new Date().toISOString();

        const manualFields: ManualCommercialFields = {
          ...(existing?.manual_commercial_fields ?? {}),
        };

        const produtoGenerico =
          parsed.data.produto_generico ?? existing?.produto_generico ?? docId;
        const productTypeKey =
          parsed.data.product_type_key ?? existing?.product_type_key ?? docId;

        const payload: Record<string, unknown> = {
          product_type_key: productTypeKey,
          produto_generico: produtoGenerico,
          product_type_label: produtoGenerico,
          categoria_macro: parsed.data.categoria_macro ?? existing?.categoria_macro ?? '',
          subcategoria: parsed.data.subcategoria ?? existing?.subcategoria ?? '',
          onde_guardamos_efetivo:
            parsed.data.onde_guardamos_efetivo ?? existing?.onde_guardamos_efetivo ?? '',
          active:
            typeof parsed.data.active === 'boolean'
              ? parsed.data.active
              : existing?.active !== false,
          manual_commercial_override: true,
          created_at: existing?.created_at ?? nowIso,
          updated_at: nowIso,
        };

        if (parsed.data.default_basal_days !== undefined) {
          const validDays = sanitizeDefaultBasalDays(parsed.data.default_basal_days);
          if (validDays === undefined) {
            res.status(400).json({
              ok: false,
              error: {
                code: 'VALIDATION_ERROR',
                message: 'default_basal_days deve ser um número inteiro entre 1 e 365 dias.',
              },
            });
            return;
          }
          payload.default_basal_days = validDays;
          manualFields.default_basal_days = true;
        } else if (existing?.default_basal_days !== undefined) {
          payload.default_basal_days = existing.default_basal_days;
        }

        if (parsed.data.per_capita_daily_consumption !== undefined) {
          const validPerCapita = sanitizePerCapitaDailyConsumption(
            parsed.data.per_capita_daily_consumption,
          );
          if (validPerCapita !== undefined) {
            payload.per_capita_daily_consumption = validPerCapita;
            manualFields.per_capita_daily_consumption = true;
          }
        } else if (existing?.per_capita_daily_consumption !== undefined) {
          payload.per_capita_daily_consumption = existing.per_capita_daily_consumption;
        }

        if (parsed.data.consumption_base_unit !== undefined) {
          const validUnit = sanitizeConsumptionBaseUnit(parsed.data.consumption_base_unit);
          if (validUnit) {
            payload.consumption_base_unit = validUnit;
          }
        } else if (existing?.consumption_base_unit !== undefined) {
          payload.consumption_base_unit = existing.consumption_base_unit;
        }

        if (parsed.data.brand_sensitivity !== undefined) {
          const validSens = sanitizeBrandSensitivity(parsed.data.brand_sensitivity);
          if (validSens) {
            payload.brand_sensitivity = validSens;
            manualFields.brand_sensitivity = true;
          }
        } else if (existing?.brand_sensitivity !== undefined) {
          payload.brand_sensitivity = existing.brand_sensitivity;
        }

        if (parsed.data.culinary_form_class !== undefined) {
          const validForm = sanitizeCulinaryFormClass(parsed.data.culinary_form_class);
          if (validForm) {
            payload.culinary_form_class = validForm;
            manualFields.culinary_form_class = true;
          }
        } else if (existing?.culinary_form_class !== undefined) {
          payload.culinary_form_class = existing.culinary_form_class;
        }

        if (parsed.data.mapped_store_categories !== undefined) {
          payload.mapped_store_categories =
            sanitizeMappedStoreCategories(parsed.data.mapped_store_categories, networkSlugs) ??
            createEmptyMappedStoreCategories(networkSlugs);
          manualFields.mapped_store_categories = true;
        }
        if (parsed.data.search_aliases !== undefined) {
          payload.search_aliases =
            sanitizeSearchAliases(parsed.data.search_aliases, produtoGenerico, {
              productTypeKey,
            }) ?? [];
          manualFields.search_aliases = true;
        }
        if (parsed.data.dimensional_profile !== undefined) {
          payload.dimensional_profile = parsed.data.dimensional_profile
            ? sanitizeDimensionalProfile(parsed.data.dimensional_profile, {
                product_type_key: productTypeKey,
                produto_generico: produtoGenerico,
                subcategoria: String(payload.subcategoria ?? ''),
                categoria_macro: String(payload.categoria_macro ?? ''),
              }) ?? null
            : null;
          manualFields.dimensional_profile = true;
        } else if (existing?.dimensional_profile !== undefined) {
          payload.dimensional_profile = existing.dimensional_profile;
        }
        if (parsed.data.basal_config !== undefined) {
          payload.basal_config = parsed.data.basal_config
            ? sanitizeBasalNodeConfig(parsed.data.basal_config) ?? null
            : null;
          manualFields.basal_config = true;
        } else if (existing?.basal_config !== undefined) {
          payload.basal_config = existing.basal_config;
        }
        if (parsed.data.functional_family !== undefined) {
          payload.functional_family = parsed.data.functional_family ?? null;
          manualFields.functional_family = true;
        } else if (existing?.functional_family !== undefined) {
          payload.functional_family = existing.functional_family;
        }

        // Quando `per_capita_daily_consumption` ou `typical_net_quantity_base` for editado sem override explícito de `default_basal_days`,
        // sincroniza `default_basal_days` automaticamente pela referência física de 2 adultos
        const physicalSync = inferPhysicalTaxonomySpecForNode({
          product_type_key: productTypeKey,
          produto_generico: produtoGenerico,
          categoria_macro: String(payload.categoria_macro ?? ''),
          subcategoria: String(payload.subcategoria ?? ''),
          onde_guardamos_efetivo: String(payload.onde_guardamos_efetivo ?? ''),
          per_capita_daily_consumption:
            typeof payload.per_capita_daily_consumption === 'number'
              ? payload.per_capita_daily_consumption
              : null,
          consumption_base_unit:
            typeof payload.consumption_base_unit === 'string'
              ? payload.consumption_base_unit
              : null,
          dimensional_profile:
            payload.dimensional_profile && typeof payload.dimensional_profile === 'object'
              ? (payload.dimensional_profile as Record<string, unknown>)
              : null,
          basal_config:
            payload.basal_config && typeof payload.basal_config === 'object'
              ? (payload.basal_config as Record<string, unknown>)
              : null,
        });
        if (
          parsed.data.per_capita_daily_consumption !== undefined &&
          (parsed.data.default_basal_days === undefined ||
            parsed.data.default_basal_days === existing?.default_basal_days)
        ) {
          payload.default_basal_days = physicalSync.default_basal_days_2p;
        }
        if (payload.per_capita_daily_consumption === undefined) {
          payload.per_capita_daily_consumption = physicalSync.per_capita_daily_consumption;
        }
        if (payload.consumption_base_unit === undefined) {
          payload.consumption_base_unit = physicalSync.consumption_base_unit;
        }
        if (payload.brand_sensitivity === undefined) {
          payload.brand_sensitivity = physicalSync.brand_sensitivity;
        }
        if (payload.culinary_form_class === undefined) {
          payload.culinary_form_class = physicalSync.culinary_form_class;
        }

        payload.manual_commercial_fields = manualFields;
        await taxonomyStore.saveTaxonomyNode(docId, payload);
        invalidateCommercialRulesCache();

        res.json({
          ok: true,
          node: {
            id: docId,
            ...payload,
          },
        });
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'FIRESTORE_UNAVAILABLE',
            message: 'Não foi possível salvar as regras comerciais na Taxonomia Mestre.',
          },
        });
      }
    },
  );

  // POST /api/admin/taxonomy/seed-canonical-nodes
  router.post(
    '/taxonomy/seed-canonical-nodes',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = SeedCanonicalNodesBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Parâmetros inválidos para sincronização dos 37 nós canônicos.',
          },
        });
        return;
      }

      try {
        const result = await seedCanonicalTaxonomyAndBasalCycles({
          taxonomyStore,
          dryRun: parsed.data.dryRun,
        });
        res.json(result);
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'TAXONOMY_SEED_FAILED',
            message:
              'Não foi possível executar o seed idempotente dos 37 nós e ciclos basais em product_taxonomy.',
          },
        });
      }
    },
  );

  // POST /api/admin/taxonomy/migrate-physical-quote
  router.post(
    '/taxonomy/migrate-physical-quote',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const dryRun = Boolean((req.body as Record<string, unknown> | undefined)?.dryRun === true);
      try {
        const result = await migrateTaxonomyPhysicalAndQuoteMetadata({ dryRun });
        res.json(result);
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'TAXONOMY_PHYSICAL_MIGRATION_FAILED',
            message:
              'Não foi possível migrar os metadados físicos per capita e de cotação em product_taxonomy.',
          },
        });
      }
    },
  );

  // POST /api/admin/taxonomy/nodes/suggest
  router.post(
    '/taxonomy/nodes/suggest',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = SuggestTaxonomyNodeMetadataSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Informe categoria_macro, subcategoria e produto_generico para sugestão.',
          },
        });
        return;
      }

      try {
        const suggestion: SuggestedTaxonomyNodeMetadata = await suggestTaxonomyNodeMetadata(
          parsed.data,
        );
        res.status(200).json({
          ok: true,
          suggestion,
        });
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'TAXONOMY_SUGGEST_FAILED',
            message: 'Não foi possível gerar a sugestão de metadados do nó canônico.',
          },
        });
      }
    },
  );

  // POST /api/admin/taxonomy/nodes
  router.post(
    '/taxonomy/nodes',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = CreateTaxonomyNodeSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Dados inválidos para criação do nó canônico.',
          },
        });
        return;
      }

      try {
        const nowIso = new Date().toISOString();
        const built = buildManualCreatedTaxonomyNodePayload(parsed.data, nowIso);
        const docId = sanitizeFirestoreDocId(built.productTypeKey);
        const existing = await taxonomyStore.getTaxonomyNode(docId).catch(() => null);

        const seedForAutoEnrich: CanonicalNodeSeed = {
          product_type_key: built.productTypeKey,
          produto_generico: String(built.payload.produto_generico ?? ''),
          product_type_label: String(built.payload.product_type_label ?? ''),
          categoria_macro: String(built.payload.categoria_macro ?? ''),
          subcategoria: String(built.payload.subcategoria ?? ''),
          onde_guardamos_efetivo: String(built.payload.onde_guardamos_efetivo ?? 'Despensa/Armário'),
        };

        const shouldAutoEnrich = parsed.data.auto_enrich_networks !== false;
        const triggerNetworkEnrichNonBlocking = () => {
          if (!shouldAutoEnrich) return false;
          if (deps?.triggerAsyncEnrichFn) {
            void Promise.resolve(deps.triggerAsyncEnrichFn([seedForAutoEnrich])).catch(() => {});
            return true;
          }
          const maybePromise = triggerAsyncCanonicalNodesEnrichment([seedForAutoEnrich], {
            taxonomyStore,
            treeStore,
            providers: deps?.providers,
            aiEnrichFn: deps?.aiEnrichFn,
          });
          if (maybePromise) {
            void maybePromise.catch(() => {});
          }
          return true;
        };

        if (existing) {
          if (existing.active !== false) {
            res.status(409).json({
              ok: false,
              error: {
                code: 'NODE_ALREADY_EXISTS',
                message: `O nó canônico "${built.productTypeKey}" já existe e está ativo em product_taxonomy.`,
              },
            });
            return;
          }

          if (parsed.data.reactivate_if_exists === false) {
            res.status(409).json({
              ok: false,
              error: {
                code: 'NODE_INACTIVE_EXISTS',
                message: `O nó "${built.productTypeKey}" já existe (inativo). Ative reactivate_if_exists para reativá-lo.`,
              },
            });
            return;
          }

          const manualFields: ManualCommercialFields = {
            ...(existing.manual_commercial_fields ?? {}),
          };
          const resolvedBasalDays =
            sanitizeDefaultBasalDays(parsed.data.default_basal_days) ??
            sanitizeDefaultBasalDays(existing.default_basal_days) ??
            inferDefaultBasalDaysForNode({
              product_type_key: built.productTypeKey,
              categoria_macro:
                existing.categoria_macro || String(built.payload.categoria_macro ?? ''),
              subcategoria: existing.subcategoria || String(built.payload.subcategoria ?? ''),
              produto_generico:
                existing.produto_generico || String(built.payload.produto_generico ?? ''),
              onde_guardamos_efetivo:
                existing.onde_guardamos_efetivo ||
                String(built.payload.onde_guardamos_efetivo ?? ''),
            });
          if (parsed.data.default_basal_days !== undefined) {
            manualFields.default_basal_days = true;
          }
          const sanitizedBasalConfig = sanitizeBasalNodeConfig(parsed.data.basal_config);
          if (sanitizedBasalConfig) {
            manualFields.basal_config = true;
          }

          const reactivatePayload: Record<string, unknown> = {
            active: parsed.data.active !== false,
            default_basal_days: resolvedBasalDays,
            ...(sanitizedBasalConfig ? { basal_config: sanitizedBasalConfig } : {}),
            manual_commercial_fields: manualFields,
            updated_at: nowIso,
          };

          await taxonomyStore.saveTaxonomyNode(docId, reactivatePayload);
          invalidateCommercialRulesCache();
          const autoEnrichTriggered = triggerNetworkEnrichNonBlocking();

          res.json({
            ok: true,
            action: 'reactivated',
            auto_enrich_triggered: autoEnrichTriggered,
            node: {
              ...existing,
              ...reactivatePayload,
              id: docId,
            },
          });
          return;
        }

        await taxonomyStore.saveTaxonomyNode(docId, built.payload);
        invalidateCommercialRulesCache();
        const autoEnrichTriggered = triggerNetworkEnrichNonBlocking();

        res.status(201).json({
          ok: true,
          action: 'created',
          auto_enrich_triggered: autoEnrichTriggered,
          node: {
            id: docId,
            ...built.payload,
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('product_type_key inválida')) {
          res.status(400).json({
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: msg,
            },
          });
          return;
        }
        res.status(503).json({
          ok: false,
          error: {
            code: 'FIRESTORE_UNAVAILABLE',
            message: 'Não foi possível criar o nó canônico em product_taxonomy.',
          },
        });
      }
    },
  );

  // POST /api/admin/feedback/sync-sessions
  router.post(
    '/feedback/sync-sessions',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = SyncSessionsFeedbackBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Parâmetros inválidos para sincronização de sessões fechadas.',
          },
        });
        return;
      }

      try {
        const sessionsFeedbackStore =
          deps?.sessionsFeedbackStore ?? new FirestoreShoppingSessionsFeedbackStore();
        const summary = await syncClosedShoppingSessionsFeedback(
          {
            uid: parsed.data.uid,
            limit: parsed.data.limit,
            dryRun: parsed.data.dry_run,
          },
          {
            store: sessionsFeedbackStore,
            taxonomyStore,
            treeStore,
            providers: deps?.providers,
          },
        );
        res.json(summary);
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'FEEDBACK_SYNC_FAILED',
            message:
              'Não foi possível sincronizar as sessões fechadas de audit_shopping_sessions.',
          },
        });
      }
    },
  );

  // GET /api/admin/catalog/missing-ean-summary
  router.get(
    '/catalog/missing-ean-summary',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (_req: Request, res: Response) => {
      try {
        const providers = deps?.providers ?? getRegisteredStoreCategoryProviders();
        const catalogStore = resolveCatalogCommercialStore();
        const [catalogDocs, nodes] = await Promise.all([
          catalogStore.listCatalogDocs(1000),
          loadHydratedTaxonomyCommercialNodes({ taxonomyStore, providers }),
        ]);
        const counts = countEligibleMissingEanCatalogItems(catalogDocs, nodes);
        res.json({
          ok: true,
          ...counts,
          total_catalog: catalogDocs.length,
        });
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'CATALOG_MISSING_EAN_SUMMARY_FAILED',
            message: 'Não foi possível calcular o total de itens sem EAN no Catálogo Master.',
          },
        });
      }
    },
  );

  // POST /api/admin/catalog/enrich-missing-ean
  router.post(
    '/catalog/enrich-missing-ean',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = EnrichMissingEanBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Parâmetros inválidos para enriquecimento de itens sem EAN.',
          },
        });
        return;
      }

      try {
        const catalogStore = resolveCatalogCommercialStore();
        const summary = await enrichCatalogMissingEanBatch(
          {
            force: parsed.data.force,
            limit: parsed.data.limit,
            offset: parsed.data.offset,
            onlyWithValidGtin: parsed.data.onlyWithValidGtin,
            onlyMissingCommercial:
              parsed.data.onlyMissingCommercial === true ||
              parsed.data.only_missing_commercial === true,
            retailOnly: parsed.data.retailOnly,
          },
          {
            ...deps?.catalogCommercialDeps,
            store: catalogStore,
          },
        );
        res.json(summary);
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'CATALOG_ENRICH_MISSING_EAN_FAILED',
            message:
              'Não foi possível executar o lote de recuperação de EAN e enriquecimento comercial.',
          },
        });
      }
    },
  );

  // POST /api/admin/catalog/reset-commercial-enrichment
  router.post(
    '/catalog/reset-commercial-enrichment',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = ResetCommercialEnrichmentBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Parâmetros inválidos para limpeza ou auditoria comercial do catálogo.',
          },
        });
        return;
      }

      try {
        const catalogStore = resolveCatalogCommercialStore();
        const result = await resetOrAuditCommercialEnrichment(
          {
            skuId: parsed.data.skuId,
            mode: parsed.data.mode,
          },
          {
            ...deps?.catalogCommercialDeps,
            store: catalogStore,
          },
        );
        res.json(result);
      } catch (err) {
        const code = err instanceof Error ? err.message : '';
        if (code === 'SKU_NOT_FOUND') {
          res.status(404).json({
            ok: false,
            error: {
              code: 'SKU_NOT_FOUND',
              message: 'SKU não encontrado em global_products_catalog.',
            },
          });
          return;
        }
        if (code === 'SKU_ID_REQUIRED') {
          res.status(400).json({
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: 'skuId é obrigatório para este modo.',
            },
          });
          return;
        }
        res.status(503).json({
          ok: false,
          error: {
            code: 'CATALOG_RESET_ENRICHMENT_FAILED',
            message:
              'Não foi possível executar a limpeza ou auditoria de enriquecimento comercial.',
          },
        });
      }
    },
  );

  // POST /api/admin/catalog/deduplicate-skus
  router.post(
    '/catalog/deduplicate-skus',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = DeduplicateSkusBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Parâmetros inválidos para deduplicação de SKUs.',
          },
        });
        return;
      }

      try {
        const result = await deduplicateGlobalCatalogSkus(
          { dryRun: parsed.data.dryRun },
          { store: deps?.catalogDeduplicationStore },
        );
        res.json(result);
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'CATALOG_DEDUPLICATION_FAILED',
            message: 'Não foi possível executar a unificação de SKUs duplicados no Catálogo Master.',
          },
        });
      }
    },
  );

  // PATCH /api/admin/catalog/item — Edição completa (comercial + dimensional + 5 níveis) para super_admin
  router.patch(
    '/catalog/item',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = CatalogItemFullEditBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Dados inválidos para edição completa do item no Catálogo Master.',
            details: parsed.error.issues.map((i) => ({
              path: i.path.join('.') || 'body',
              message: i.message,
            })),
          },
        });
        return;
      }

      const data = parsed.data;
      const categoria_macro = normalizeCategoriaMacro(data.categoria_macro);
      if (!categoria_macro) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_CATEGORIA_MACRO',
            message:
              'Categoria Macro inválida. Selecione uma das 11 categorias oficiais (sem "Outros").',
          },
        });
        return;
      }

      const subcategoria = data.subcategoria.replace(/\s*\(legado\)\s*$/i, '').trim();
      if (!subcategoria || isLegacyTaxonomyValue(subcategoria, { treatOutrosAsLegacy: true })) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_SUBCATEGORIA',
            message: 'Informe uma subcategoria oficial válida.',
          },
        });
        return;
      }

      const produto_generico = sanitizeCanonicalGenericName(data.produto_generico);
      if (!produto_generico) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_PRODUTO_GENERICO',
            message: 'Informe um produto_generico canônico limpo e sem nomes de lojas.',
          },
        });
        return;
      }

      const normalizedKeyInput = data.product_type_key.trim().toLowerCase();
      if (
        normalizedKeyInput.startsWith('curadoria.') ||
        normalizedKeyInput.startsWith('curadoria__') ||
        normalizedKeyInput.startsWith('outros.') ||
        normalizedKeyInput.startsWith('outros__') ||
        containsRetailerBreadcrumb(normalizedKeyInput)
      ) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_PRODUCT_TYPE_KEY',
            message: 'product_type_key não pode conter "curadoria.", "outros." nem nome de rede.',
          },
        });
        return;
      }

      const product_type_key = isValidCanonicalProductTypeKey(normalizedKeyInput)
        ? normalizedKeyInput
        : buildCanonicalProductTypeKey(subcategoria, produto_generico);
      if (!isValidCanonicalProductTypeKey(product_type_key)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_PRODUCT_TYPE_KEY',
            message: 'product_type_key deve seguir o formato subcategoria_slug__produto_generico_slug.',
          },
        });
        return;
      }

      const rawLocationTrimmed = data.onde_guardamos_efetivo.trim();
      const lowerLoc = rawLocationTrimmed.toLowerCase();
      if (!rawLocationTrimmed || lowerLoc === 'outro' || lowerLoc === 'outros') {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_COMODO',
            message: 'Selecione um cômodo físico válido.',
          },
        });
        return;
      }

      const onde_guardamos_efetivo = canonicalizeHomeStorageLocation(rawLocationTrimmed, {
        categoria_macro,
        descricao: produto_generico,
      });
      if (!onde_guardamos_efetivo) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_COMODO',
            message: 'Cômodo físico inválido.',
          },
        });
        return;
      }

      const cleanedLabel = sanitizeCanonicalGenericName(data.product_type_label);
      const product_type_label =
        cleanedLabel &&
        !containsRetailerBreadcrumb(cleanedLabel) &&
        !isLegacyTaxonomyValue(cleanedLabel, { treatOutrosAsLegacy: true })
          ? cleanedLabel
          : produto_generico;

      try {
        const catalogStore = resolveCatalogCommercialStore();
        const existingDoc = await catalogStore.getCatalogDoc(data.doc_id);
        if (!existingDoc) {
          res.status(404).json({
            ok: false,
            error: {
              code: 'SKU_NOT_FOUND',
              message: 'SKU não encontrado em global_products_catalog.',
            },
          });
          return;
        }

        const nowIso = new Date().toISOString();
        const clean_display_name = data.clean_display_name.trim();
        const commercial_name = data.commercial_name.trim() || clean_display_name;
        const descricao = data.descricao.trim();
        const brandCleaned = data.brand.trim()
          ? cleanConsumerBrandName(data.brand.trim()) ?? data.brand.trim()
          : null;
        const tamanhoVal = data.tamanho.trim() || null;

        const existingTaxonomy =
          existingDoc.taxonomy && typeof existingDoc.taxonomy === 'object'
            ? (existingDoc.taxonomy as Record<string, unknown>)
            : null;
        const existingManualData =
          existingDoc.manual_override_data && typeof existingDoc.manual_override_data === 'object'
            ? (existingDoc.manual_override_data as Record<string, unknown>)
            : {};

        const patch: Record<string, unknown> = {
          clean_display_name,
          display_name: clean_display_name,
          commercial_name,
          descricao,
          brand: brandCleaned,
          marca: brandCleaned,
          tamanho: tamanhoVal,
          price_basis: data.price_basis,
          unidade_efetiva: data.unidade_efetiva,
          categoria_macro,
          subcategoria,
          produto_generico,
          product_type_key,
          product_type_label,
          onde_guardamos_efetivo,
          comodo: onde_guardamos_efetivo,
          manual_override: true,
          manual_commercial_override: true,
          needs_review: false,
          needs_curation: false,
          catalog_status: 'ready',
          review_reason: null,
          curation_reason: null,
          contradiction_reasons: null,
          curated_at: nowIso,
          updated_at: nowIso,
          manual_override_data: {
            ...existingManualData,
            manual_override: true,
            manual_commercial_override: true,
            clean_display_name,
            commercial_name,
            descricao,
            brand: brandCleaned,
            tamanho: tamanhoVal,
            price_basis: data.price_basis,
            unidade_efetiva: data.unidade_efetiva,
            categoria_macro,
            subcategoria,
            produto_generico,
            product_type_key,
            product_type_label,
            onde_guardamos_efetivo,
            locked_at: nowIso,
          },
        };

        if (existingTaxonomy) {
          patch.taxonomy = {
            ...existingTaxonomy,
            categoria_macro,
            subcategoria,
            produto_generico,
            product_type_key,
            product_type_label,
            onde_guardamos_efetivo,
            manual_override: true,
          };
          patch.taxonomy_source = 'manual_override';
        }

        await catalogStore.patchCatalogDoc(data.doc_id, patch);

        let propagation: CatalogPropagationSummary | undefined;
        const propStore =
          deps?.propagationStore ??
          (!deps?.catalogCommercialStore && !deps?.catalogCommercialDeps?.store
            ? new FirestoreCatalogPropagationStore()
            : null);
        if (propStore) {
          try {
            propagation = await propagateCatalogChangesToUsers({
              catalogIds: [data.doc_id],
              dryRun: false,
              store: propStore,
              referenceDate: nowIso,
            });
          } catch {
            // Não bloqueia a gravação soberana em global_products_catalog
          }
        }

        const updatedDoc =
          (await catalogStore.getCatalogDoc(data.doc_id)) ??
          ({ ...existingDoc, ...patch, id: data.doc_id } as Record<string, unknown> & { id: string });

        res.json({
          ok: true,
          item: updatedDoc,
          ...(propagation ? { propagation } : {}),
        });
      } catch {
        res.status(503).json({
          ok: false,
          error: {
            code: 'CATALOG_ITEM_UPDATE_FAILED',
            message: 'Não foi possível salvar as alterações completas do item no Catálogo Master.',
          },
        });
      }
    },
  );

  // Calibração Basal Dia Zero (Steady-State Pantry Phase)
  router.get('/taxonomy/basal-day-zero-config', requireAdminBearer, async (_req: Request, res: Response) => {
    try {
      let config: BasalDayZeroPhaseConfig = getBasalDayZeroPhaseConfig();
      try {
        const snap = await getDb().collection('config').doc(BASAL_DAY_ZERO_CONFIG_DOC_ID).get();
        if (snap.exists) {
          config = setBasalDayZeroPhaseConfig(snap.data() as Partial<BasalDayZeroPhaseConfig>);
        }
      } catch {
        // Fallback seguro para configuração em memória quando Firestore estiver indisponível
      }
      res.json({
        ok: true,
        config,
        defaults: DEFAULT_BASAL_DAY_ZERO_PHASE_CONFIG,
      });
    } catch {
      res.status(500).json({
        ok: false,
        error: {
          code: 'BASAL_DAY_ZERO_CONFIG_READ_ERROR',
          message: 'Não foi possível carregar a calibração Basal Dia Zero.',
        },
      });
    }
  });

  router.put(
    '/taxonomy/basal-day-zero-config',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const sanitized = sanitizeBasalDayZeroPhaseConfig({
        buy_now_ratio: typeof body.buy_now_ratio === 'number' ? body.buy_now_ratio : Number(body.buy_now_ratio),
        buy_soon_ratio: typeof body.buy_soon_ratio === 'number' ? body.buy_soon_ratio : Number(body.buy_soon_ratio),
        short_cycle_threshold_days:
          typeof body.short_cycle_threshold_days === 'number'
            ? body.short_cycle_threshold_days
            : Number(body.short_cycle_threshold_days),
      });

      const applied = setBasalDayZeroPhaseConfig(sanitized);
      try {
        await getDb()
          .collection('config')
          .doc(BASAL_DAY_ZERO_CONFIG_DOC_ID)
          .set(
            {
              ...applied,
              not_needed_ratio: Number(
                Math.max(0, 1 - applied.buy_now_ratio - applied.buy_soon_ratio).toFixed(4),
              ),
              updated_at: new Date().toISOString(),
            },
            { merge: true },
          );
      } catch {
        // Mantém aplicação em memória mesmo em ambiente sem escrita no Firestore
      }

      res.json({
        ok: true,
        config: applied,
      });
    },
  );

  router.post('/taxonomy/basal-simulate', requireAdminBearer, async (req: Request, res: Response) => {
    try {
      const raw = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const uid =
        typeof raw.uid === 'string' && raw.uid.trim().length > 0
          ? raw.uid.trim().slice(0, 96)
          : 'sim_household_default';
      const num = (v: unknown, def: number, min: number, max: number): number => {
        const n = typeof v === 'number' ? v : Number(v);
        if (!Number.isFinite(n)) return def;
        return Math.min(max, Math.max(min, Math.round(n)));
      };

      const now = new Date();
      const nowIso = now.toISOString();
      const rawProfileInput: Record<string, unknown> = {
        onboardingVersion: 'v6',
        completedAt: nowIso,
        adults: num(raw.adults, 2, 1, 12),
        children: num(raw.children, 0, 0, 10),
        babies: num(raw.babies, 0, 0, 6),
        dogs: num(raw.dogs, 0, 0, 10),
        cats: num(raw.cats, 0, 0, 10),
        adultWomen: num(raw.adult_women, 1, 0, 10),
        shoppingFrequency: 'Semanal',
        breakfast: num(raw.breakfast, 2, 0, 3),
        homeOffice: num(raw.homeOffice, 2, 0, 3),
        fitness: num(raw.fitness, 2, 0, 3),
        sweets: num(raw.sweets, 1, 0, 3),
        coffee: num(raw.coffee, 2, 0, 3),
        water: num(raw.water, 2, 0, 3),
        soda: num(raw.soda, 1, 0, 3),
        juice: num(raw.juice, 1, 0, 3),
        beer: num(raw.beer, 1, 0, 3),
        wine: num(raw.wine, 1, 0, 3),
      };

      const dayZeroConfig = raw.day_zero_config
        ? sanitizeBasalDayZeroPhaseConfig(raw.day_zero_config as Partial<BasalDayZeroPhaseConfig>)
        : getBasalDayZeroPhaseConfig();

      const allNodes = await taxonomyStore.listTaxonomyNodes(1000).catch(() => []);
      const activeNodes = allNodes.filter((n) => n.active !== false);
      const taxonomyBasalDaysByKey = new Map<string, number>();
      const basalConfigByKey = new Map<string, BasalNodeRuleConfig>();
      const activeTaxonomyBasalNodes: ActiveTaxonomyBasalNode[] = [];

      for (const node of activeNodes) {
        const key = node.product_type_key;
        if (typeof node.default_basal_days === 'number' && node.default_basal_days > 0) {
          taxonomyBasalDaysByKey.set(key, node.default_basal_days);
        }
        if (node.basal_config) {
          basalConfigByKey.set(key, node.basal_config as BasalNodeRuleConfig);
        }
        activeTaxonomyBasalNodes.push({
          product_type_key: key,
          produto_generico: node.produto_generico,
          product_type_label: node.product_type_label,
          categoria_macro: node.categoria_macro,
          subcategoria: node.subcategoria,
          onde_guardamos_efetivo: node.onde_guardamos_efetivo,
          default_basal_days:
            typeof node.default_basal_days === 'number' && node.default_basal_days > 0
              ? node.default_basal_days
              : 14,
          active: node.active !== false,
          basal_config: (node.basal_config as BasalNodeRuleConfig | null | undefined) ?? null,
        });
      }

      const parsedProfile = parseHouseholdBasalProfile(rawProfileInput);
      if (!parsedProfile) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_SIMULATION_PROFILE',
            message: 'Não foi possível interpretar o perfil domiciliar para simulação.',
          },
        });
        return;
      }

      const generated = generateCanonicalBasalV6ForProfile({
        profile: parsedProfile,
        ...(activeTaxonomyBasalNodes.length > 0 ? { activeTaxonomyNodes: activeTaxonomyBasalNodes } : {}),
      });

      const hydratedProfile =
        parseHouseholdBasalProfile({
          ...rawProfileInput,
          basal_cart_items: generated.basal_cart_items,
        }) ?? parsedProfile;

      const plan = planBasalV6MetricsForUser({
        uid,
        profile: hydratedProfile,
        realGroupsByKey: new Map(),
        prefByKey: new Map(),
        taxonomyBasalDaysByKey,
        basalConfigByKey,
        dayZeroPhaseConfig: dayZeroConfig,
        referenceMs: now.getTime(),
        nowIso,
      });

      const byStatus = { buy_now: 0, buy_soon: 0, not_needed: 0 };
      const items = plan.basalMetrics.map((m) => {
        const p = m.payload;
        const rawStatus = String(p.mobile_urgency_status ?? p.urgency_status ?? 'not_needed');
        const status: 'buy_now' | 'buy_soon' | 'not_needed' =
          rawStatus === 'buy_now'
            ? 'buy_now'
            : rawStatus === 'buy_soon' || rawStatus === 'soon'
              ? 'buy_soon'
              : 'not_needed';
        if (status === 'buy_now') byStatus.buy_now += 1;
        else if (status === 'buy_soon') byStatus.buy_soon += 1;
        else byStatus.not_needed += 1;
        return {
          product_type_key: m.product_type_key,
          produto_generico: String(p.produto_generico ?? p.product_type_label ?? m.product_type_key),
          categoria_macro: String(p.categoria_macro ?? ''),
          status,
          cycle_days: Number(p.estimated_cycle_days ?? p.basal_cycle_days ?? 14),
          days_until_depletion: Number(p.days_until_next_purchase ?? 0),
          suggested_quantity: Number(p.habitual_quantity ?? p.basal_dose ?? 1),
          unit: String(p.basal_unit ?? 'UN'),
          recurrence_source: String(p.recurrence_source ?? 'basal_day_zero_phase'),
        };
      });

      res.json({
        ok: true,
        uid,
        config: dayZeroConfig,
        active_taxonomy_nodes_count: activeNodes.length,
        total_items: items.length,
        breakdown: byStatus,
        items,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'BASAL_SIMULATION_ERROR',
          message:
            err instanceof Error ? err.message : 'Falha ao simular distribuição Basal Dia Zero.',
        },
      });
    }
  });

  return router;
}

/**
 * Endpoint autenticado de leitura para o Recompra (Mobile):
 * `GET /api/taxonomy/commercial-rules`
 *
 * Aceita `Authorization: Bearer <RECOMPRA_API_TOKEN>` OU `Authorization: Bearer <Firebase ID Token>`.
 */
export function createMobileTaxonomyCommercialRouter(
  deps?: TaxonomyCommercialRoutesDeps,
): Router {
  const router = express.Router();
  const taxonomyStore = deps?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const treeStore = deps?.treeStore ?? new FirestoreStoreCategoryTreeStore();
  const verifyFirebaseIdToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;

  const requireMobileAuth = async (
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
          message: 'Cabeçalho Authorization: Bearer obrigatório para acessar as regras comerciais.',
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

  const MOBILE_COMMERCIAL_RULES_CACHE_TTL_MS =
    deps?.commercialRulesCacheTtlMs ?? 5 * 60 * 1000;
  const MAX_MOBILE_RULES_CACHE_KEYS = 48;
  const mobileRulesCache = new Map<
    string,
    {
      expiresAtMs: number;
      etag: string;
      payload: ReturnType<typeof buildMobileCommercialRulesPayload>;
    }
  >();

  const matchesIfNoneMatch = (ifNoneMatchHeader: string | undefined, etag: string): boolean => {
    if (!ifNoneMatchHeader) return false;
    const normalizeTag = (raw: string): string => raw.trim().replace(/^W\//i, '');
    const target = normalizeTag(etag);
    return ifNoneMatchHeader
      .split(',')
      .map((part) => normalizeTag(part))
      .some((candidate) => candidate === '*' || candidate === target);
  };

  const applyMobileCors = (req: Request, res: Response): void => {
    const origin = req.header('origin');
    if (!origin) return;
    const configured = resolveAllowedCorsOrigins();
    if (configured.length > 0 && configured.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, If-None-Match');
  };

  router.options('/commercial-rules', (req: Request, res: Response) => {
    applyMobileCors(req, res);
    res.status(204).end();
  });

  router.get('/commercial-rules', requireMobileAuth, async (req: Request, res: Response) => {
    applyMobileCors(req, res);
    const parsedQuery = MobileCommercialRulesQuerySchema.safeParse({
      network:
        typeof req.query.network === 'string' && req.query.network.trim().length > 0
          ? req.query.network.trim().toLowerCase()
          : undefined,
      macro:
        typeof req.query.macro === 'string' && req.query.macro.trim().length > 0
          ? req.query.macro.trim()
          : undefined,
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

    try {
      const cacheVersion = getCommercialRulesCacheVersion();
      const cacheKey = `v${cacheVersion}::n=${parsedQuery.data.network ?? '*'}::m=${(parsedQuery.data.macro ?? '*').toLowerCase()}`;
      const now = Date.now();
      let cached = mobileRulesCache.get(cacheKey);

      if (!cached || cached.expiresAtMs <= now) {
        const providers = deps?.providers ?? getRegisteredStoreCategoryProviders();
        const [storeTrees, allNodes] = await Promise.all([
          treeStore.listTrees().catch(() => []),
          loadHydratedTaxonomyCommercialNodes({
            taxonomyStore,
            providers,
            includeCatalogSummary: false,
            throwOnTaxonomyReadError: true,
          }),
        ]);

        const activeNodes = allNodes.filter((n) => n.active !== false);
        const filteredNodes = parsedQuery.data.macro
          ? activeNodes.filter(
              (n) =>
                n.categoria_macro.toLowerCase() === parsedQuery.data.macro!.toLowerCase(),
            )
          : activeNodes;

        const filteredProviders = parsedQuery.data.network
          ? providers.filter((p) => p.slug === parsedQuery.data.network)
          : providers;

        const needsPriceQuartiles = filteredNodes.some(
          (node) =>
            node.reference_price_median == null ||
            node.p25_price == null ||
            node.p75_price == null,
        );

        let priceQuartilesByTaxonomyKey: ReadonlyMap<string, TaxonomyPriceQuartiles> | undefined;
        if (needsPriceQuartiles) {
          if (deps?.loadPriceQuartilesByTaxonomyKey) {
            priceQuartilesByTaxonomyKey = await deps
              .loadPriceQuartilesByTaxonomyKey(filteredNodes)
              .catch(() => new Map<string, TaxonomyPriceQuartiles>());
          } else if (!deps?.taxonomyStore) {
            priceQuartilesByTaxonomyKey = await loadFirestoreStoreSkuPriceQuartilesByTaxonomyKey(
              activeNodes,
            ).catch(() => new Map<string, TaxonomyPriceQuartiles>());
          }
        }

        const payload = buildMobileCommercialRulesPayload({
          nodes: filteredNodes,
          storeTrees,
          providers: filteredProviders.length > 0 ? filteredProviders : providers,
          priceQuartilesByTaxonomyKey,
        });

        const etagSeed = JSON.stringify({
          cacheVersion,
          networks: payload.networks,
          taxonomy: payload.taxonomy,
          rulesByKey: payload.rulesByKey,
          department_map_by_network: payload.department_map_by_network,
          aisle_map_by_network: payload.aisle_map_by_network,
        });
        const etag = `"${crypto.createHash('sha256').update(etagSeed, 'utf8').digest('hex').slice(0, 24)}"`;

        cached = {
          expiresAtMs: now + MOBILE_COMMERCIAL_RULES_CACHE_TTL_MS,
          etag,
          payload,
        };

        if (MOBILE_COMMERCIAL_RULES_CACHE_TTL_MS > 0) {
          if (mobileRulesCache.size >= MAX_MOBILE_RULES_CACHE_KEYS && !mobileRulesCache.has(cacheKey)) {
            const oldestKey = mobileRulesCache.keys().next().value;
            if (oldestKey !== undefined) mobileRulesCache.delete(oldestKey);
          }
          mobileRulesCache.set(cacheKey, cached);
        }
      }

      res.setHeader('ETag', cached.etag);
      res.setHeader('Cache-Control', 'private, max-age=300, must-revalidate');
      res.setHeader('Vary', 'Authorization, Origin');

      if (matchesIfNoneMatch(req.header('if-none-match'), cached.etag)) {
        res.status(304).end();
        return;
      }

      res.json(cached.payload);
    } catch {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: 'Não foi possível consultar as regras comerciais da taxonomia.',
        },
      });
    }
  });

  return router;
}
