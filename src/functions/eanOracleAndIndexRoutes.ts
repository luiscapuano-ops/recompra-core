import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import { z } from 'zod';
import { getDb } from '../config/firebase.ts';
import { validateGs1Gtin } from '../engines/ingestion.ts';
import {
  DEFAULT_EAN_ORACLE_BATCH_LIMIT,
  DEFAULT_EAN_ORACLE_CONCURRENCY,
  EAN_ORACLE_CASCADE_ORDER,
  EAN_ORACLE_MEASURE_TOLERANCE_RATIO,
  EAN_ORACLE_PROVIDERS,
  FirestoreEanOracleStore,
  MAX_EAN_ORACLE_BATCH_LIMIT,
  MAX_EAN_ORACLE_CONCURRENCY,
  runEanOracleCascadeBatch,
  type EanOracleCascadeDeps,
} from '../services/eanOracleCascadeService.ts';
import {
  getRegisteredNetworkSlugs,
  isObaHortifrutiEnabled,
  isRetailNetworkEnabled,
  OBA_HORTIFRUTI_FEATURE_FLAG_ENV,
  OBA_HORTIFRUTI_NETWORK_METADATA,
  RETAIL_NETWORK_REGISTRY,
} from '../config/retailNetworks.ts';
import {
  consolidateObaCatalogToStoreSkuIndex,
  OBA_DEFAULT_SALES_CHANNEL,
  OBA_DEFAULT_SP_CEP,
  validateObaSpSalesChannelAndRegion,
  type ObaFetchLike,
} from '../services/obaHortifrutiConnectorService.ts';
import {
  syncAllStoreCategoryTrees,
} from '../services/storeCategoryTreeService.ts';
import {
  ALL_STORE_SKU_INDEX_NETWORKS,
  FirestoreStoreEanIndexStore,
  getActiveStoreSkuIndexNetworks,
  STORE_EAN_INDEXED_NETWORKS,
  STORE_SKU_INDEX_COLLECTION,
  syncSpStoreEanIndexAndBatchPrices,
  VTEX_MAX_SEARCH_WINDOW_ITEMS,
  type StoreEanIndexServiceDeps,
  type StoreSkuIndexNetworkSlug,
} from '../services/storeEanIndexService.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';
const SAFE_CATALOG_ID_REGEX = /^[A-Za-z0-9._:-]{1,140}$/;

export interface ObaIndexedCounters {
  total_skus: number;
  skus_with_commercial_ean: number;
  weighable_internal_ean_skus: number;
  mapped_taxonomy_skus: number;
  in_stock_skus: number;
  last_updated_at: string | null;
}

export interface AdminManagedNetworkStatus {
  slug: string;
  name: string;
  platform: 'vtex' | 'gpa' | 'shopify';
  checkout_mode: string;
  checkout_mode_label: string;
  min_order_value: number | null;
  feature_flag_env: string | null;
  enabled: boolean;
  active_in_default_podium: boolean;
  supports_dry_run: boolean;
  sp_region: {
    cep: string;
    sales_channel: string | null;
    store_id: number | null;
    hub_name: string | null;
    sp_branch_seller_id: string | null;
  };
  indexed_counts: ObaIndexedCounters;
  last_run: unknown | null;
  checkpoint_status: unknown | null;
}

export interface AdminEanOracleAndIndexRoutesDeps {
  apiToken?: string;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  eanOracleDeps?: EanOracleCascadeDeps;
  storeEanIndexDeps?: StoreEanIndexServiceDeps;
  getObaIndexedCounts?: () => Promise<ObaIndexedCounters>;
  getNetworkIndexedCounts?: () => Promise<Record<string, ObaIndexedCounters>>;
  syncObaCategoryTree?: () => Promise<{ ok: boolean; paths_count: number; error?: string }>;
  obaFetchFn?: ObaFetchLike;
  envSource?: NodeJS.ProcessEnv;
}

const RunEanOracleBatchBodySchema = z.object({
  catalog_ids: z
    .array(z.string().trim().regex(SAFE_CATALOG_ID_REGEX, 'catalog_id inválido.'))
    .min(1)
    .max(MAX_EAN_ORACLE_BATCH_LIMIT)
    .optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_EAN_ORACLE_BATCH_LIMIT)
    .optional()
    .default(DEFAULT_EAN_ORACLE_BATCH_LIMIT),
  offset: z.coerce.number().int().min(0).max(50_000).optional().default(0),
  concurrency: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_EAN_ORACLE_CONCURRENCY)
    .optional()
    .default(DEFAULT_EAN_ORACLE_CONCURRENCY),
  scan_limit: z.coerce.number().int().min(200).max(5000).optional().default(2500),
});

const REGISTERED_INDEX_SLUGS = getRegisteredNetworkSlugs();

const SyncStoreEanIndexBodySchema = z.object({
  network: z.enum(REGISTERED_INDEX_SLUGS as [string, ...string[]]).optional(),
  networks: z
    .array(
      z.enum(
        REGISTERED_INDEX_SLUGS as [string, ...string[]],
      ),
    )
    .min(1)
    .max(Math.max(10, REGISTERED_INDEX_SLUGS.length))
    .optional(),
  dry_run: z.boolean().optional().default(false),
  allow_isolated_test: z.boolean().optional().default(false),
  sync_category_tree: z.boolean().optional().default(true),
  max_subcategories_per_network: z.coerce.number().int().min(1).max(250).optional(),
  max_pages_per_subcategory: z.coerce.number().int().min(1).max(50).optional(),
  vtex_page_size: z.coerce.number().int().min(1).max(50).optional(),
  max_gpa_department_pages: z.coerce.number().int().min(1).max(50).optional(),
  max_gpa_detail_lookups: z.coerce.number().int().min(0).max(400).optional(),
  max_stmarche_pages: z.coerce.number().int().min(1).max(40).optional(),
  reset_cursors: z.boolean().optional(),
});

const ObaIsolatedSyncBodySchema = z.object({
  dry_run: z.boolean().optional().default(true),
  max_subcategories: z.coerce.number().int().min(1).max(100).optional().default(8),
  max_pages_per_subcategory: z.coerce.number().int().min(1).max(20).optional().default(4),
  page_size: z.coerce.number().int().min(1).max(50).optional().default(50),
  reset_cursor: z.boolean().optional().default(false),
  sync_category_tree: z.boolean().optional().default(true),
});

function createEmptyObaIndexedCounters(): ObaIndexedCounters {
  return {
    total_skus: 0,
    skus_with_commercial_ean: 0,
    weighable_internal_ean_skus: 0,
    mapped_taxonomy_skus: 0,
    in_stock_skus: 0,
    last_updated_at: null,
  };
}

const NETWORK_INDEXED_COUNTS_CACHE_TTL_MS = 10 * 60 * 1000;
const networkIndexedCountsCache = new Map<
  string,
  { expiresAtMs: number; value: ObaIndexedCounters }
>();
const inFlightNetworkCountsPromises = new Map<string, Promise<ObaIndexedCounters>>();

export function invalidateStoreIndexNetworkCountsCache(): void {
  networkIndexedCountsCache.clear();
  inFlightNetworkCountsPromises.clear();
}

export async function queryIndexedCountsForNetworkFromFirestore(
  slug: string,
  dbOverride?: FirebaseFirestore.Firestore,
): Promise<ObaIndexedCounters> {
  try {
    const col = (dbOverride ?? getDb()).collection(STORE_SKU_INDEX_COLLECTION);
    const [totalAgg, inStockAgg, eanAgg, mappedAgg, weighableAgg, latestSnap] = await Promise.all([
      col.where('network', '==', slug).count().get().catch(() => null),
      col.where('network', '==', slug).where('in_stock', '==', true).count().get().catch(() => null),
      col.where('network', '==', slug).where('gtin', '>', '').count().get().catch(() => null),
      col
        .where('network', '==', slug)
        .where('mapped_product_type_key', '>', '')
        .count()
        .get()
        .catch(() => null),
      col
        .where('network', '==', slug)
        .where('is_internal_weighable_ean', '==', true)
        .count()
        .get()
        .catch(() => null),
      col.where('network', '==', slug).orderBy('updated_at', 'desc').select('updated_at').limit(1).get().catch(() => null),
    ]);

    const latestDoc = latestSnap?.docs?.[0]?.data() as Record<string, unknown> | undefined;
    const lastUpdatedAt =
      typeof latestDoc?.updated_at === 'string' && latestDoc.updated_at.trim().length > 0
        ? latestDoc.updated_at.trim()
        : null;

    return {
      total_skus: totalAgg?.data()?.count ?? 0,
      skus_with_commercial_ean: eanAgg?.data()?.count ?? 0,
      weighable_internal_ean_skus: weighableAgg?.data()?.count ?? 0,
      mapped_taxonomy_skus: mappedAgg?.data()?.count ?? 0,
      in_stock_skus: inStockAgg?.data()?.count ?? 0,
      last_updated_at: lastUpdatedAt,
    };
  } catch {
    return createEmptyObaIndexedCounters();
  }
}

async function defaultGetIndexedCountsForNetwork(slug: string): Promise<ObaIndexedCounters> {
  const nowMs = Date.now();
  const cached = networkIndexedCountsCache.get(slug);
  if (cached && nowMs < cached.expiresAtMs) {
    return cached.value;
  }

  const inFlight = inFlightNetworkCountsPromises.get(slug);
  if (inFlight) {
    return inFlight;
  }

  const fetchPromise = queryIndexedCountsForNetworkFromFirestore(slug);
  inFlightNetworkCountsPromises.set(slug, fetchPromise);
  try {
    const result = await fetchPromise;
    networkIndexedCountsCache.set(slug, {
      expiresAtMs: Date.now() + NETWORK_INDEXED_COUNTS_CACHE_TTL_MS,
      value: result,
    });
    return result;
  } finally {
    if (inFlightNetworkCountsPromises.get(slug) === fetchPromise) {
      inFlightNetworkCountsPromises.delete(slug);
    }
  }
}

async function defaultGetObaIndexedCounts(): Promise<ObaIndexedCounters> {
  return defaultGetIndexedCountsForNetwork('oba');
}

async function defaultGetAllNetworkIndexedCounts(): Promise<Record<string, ObaIndexedCounters>> {
  const entries = await Promise.all(
    RETAIL_NETWORK_REGISTRY.map(async (net) => [
      net.slug,
      await defaultGetIndexedCountsForNetwork(net.slug),
    ] as const),
  );
  return Object.fromEntries(entries);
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
  deps: AdminEanOracleAndIndexRoutesDeps | undefined,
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

/**
 * Rotas administrativas RBAC para:
 * 1) Oráculo de EAN em Cascata (bastidores: Angeloni → Super Muffato → Giga Atacado, 4 Travas de Master Data)
 *    - GET  /api/admin/catalog/ean-oracle/status
 *    - POST /api/admin/catalog/ean-oracle/run-batch
 * 2) Índice Determinístico `store_ean_index` das redes de cotação de SP + Batch Price Refresh St. Marche
 *    - GET  /api/admin/store-ean-index/status
 *    - POST /api/admin/store-ean-index/sync
 *    - GET  /api/admin/store-ean-index/lookup/:ean
 */
export function createAdminEanOracleAndIndexRouter(
  deps?: AdminEanOracleAndIndexRoutesDeps,
): Router {
  const router = express.Router();

  const resolveOracleStore = () =>
    deps?.eanOracleDeps?.store ?? new FirestoreEanOracleStore();
  const resolveIndexStore = () =>
    deps?.storeEanIndexDeps?.store ?? new FirestoreStoreEanIndexStore();

  router.get(
    '/catalog/ean-oracle/status',
    createAdminBearerRbacMiddleware(deps, false),
    async (_req: Request, res: Response) => {
      try {
        const oracleStore = resolveOracleStore();
        const lastStatus = oracleStore.getBatchStatus
          ? await oracleStore.getBatchStatus()
          : null;

        res.status(200).json({
          ok: true,
          cascade_order: EAN_ORACLE_CASCADE_ORDER,
          providers: EAN_ORACLE_PROVIDERS.map((p) => ({
            id: p.id,
            label: p.label,
            role: 'backstage_ean_oracle_only',
          })),
          master_data_gates: {
            weighable_and_hortifruti_blocked: true,
            measure_tolerance_percent: EAN_ORACLE_MEASURE_TOLERANCE_RATIO * 100,
            critical_modifier_symmetry_enforced: true,
            anti_duplicity_curation_flagging: true,
          },
          last_batch_status: lastStatus,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'EAN_ORACLE_STATUS_ERROR',
            message: err instanceof Error ? err.message : 'Erro ao consultar status do Oráculo de EAN.',
          },
        });
      }
    },
  );

  router.post(
    '/catalog/ean-oracle/run-batch',
    createAdminBearerRbacMiddleware(deps, true),
    async (req: Request, res: Response) => {
      const parsed = RunEanOracleBatchBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_EAN_ORACLE_PAYLOAD',
            message: parsed.error.issues[0]?.message ?? 'Parâmetros inválidos para o lote do Oráculo de EAN.',
            details: parsed.error.issues,
          },
        });
        return;
      }

      try {
        const summary = await runEanOracleCascadeBatch(
          {
            catalogIds: parsed.data.catalog_ids,
            limit: parsed.data.limit,
            offset: parsed.data.offset,
            concurrency: parsed.data.concurrency,
            scanLimit: parsed.data.scan_limit,
          },
          deps?.eanOracleDeps,
        );

        res.status(200).json(summary);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'EAN_ORACLE_BATCH_ERROR',
            message: err instanceof Error ? err.message : 'Falha ao executar lote do Oráculo de EAN.',
          },
        });
      }
    },
  );

  async function executeObaIsolatedOrDryRun(params: {
    dryRun: boolean;
    maxSubcategories: number;
    maxPagesPerSubcategory: number;
    pageSize: number;
    resetCursor: boolean;
    syncCategoryTree: boolean;
  }): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
    const obaFlagEnabled = isObaHortifrutiEnabled({ envSource: deps?.envSource });
    const fetchFn = deps?.obaFetchFn;

    if (params.dryRun) {
      const dryResult = await consolidateObaCatalogToStoreSkuIndex({
        dryRun: true,
        forceEnable: true,
        cep: OBA_DEFAULT_SP_CEP,
        salesChannel: OBA_DEFAULT_SALES_CHANNEL,
        maxPagesPerQuery: Math.min(params.maxPagesPerSubcategory, 3),
        pageSize: params.pageSize,
        fetchFn,
        envSource: deps?.envSource,
      });

      return {
        httpStatus: dryResult.ok ? 200 : 502,
        body: {
          ok: dryResult.ok,
          mode: 'dry_run',
          dry_run: true,
          network: 'oba',
          feature_flag_env: OBA_HORTIFRUTI_FEATURE_FLAG_ENV,
          flag_enabled: obaFlagEnabled,
          sales_channel: OBA_DEFAULT_SALES_CHANNEL,
          cep: OBA_DEFAULT_SP_CEP,
          blocked_reason: dryResult.blocked_reason,
          sp_validation: dryResult.sp_validation,
          pages_fetched: dryResult.pages_fetched,
          products_scanned: dryResult.products_scanned,
          skus_mapped: dryResult.skus_mapped,
          weighable_internal_ean_skus: dryResult.weighable_internal_ean_skus,
          taxonomy_anchored_skus: dryResult.taxonomy_anchored_skus,
          written_docs: 0,
          sample_skus: dryResult.records.slice(0, 6).map((r) => ({
            store_sku_id: r.store_sku_id,
            store_product_name: r.store_product_name,
            brand: r.brand,
            gtin: r.gtin,
            is_internal_weighable_ean: r.is_internal_weighable_ean,
            measurement_unit: r.measurement_unit,
            unit_multiplier: r.unit_multiplier,
            price: r.price,
            in_stock: r.in_stock,
            store_category_path: r.store_category_path,
          })),
        },
      };
    }

    // Sincronização isolada real do Oba (sc=1, CEP 04538-133) — nunca aciona as demais redes
    const spValidation = await validateObaSpSalesChannelAndRegion({
      cep: OBA_DEFAULT_SP_CEP,
      salesChannel: OBA_DEFAULT_SALES_CHANNEL,
      fetchFn,
    });
    if (!spValidation.ok) {
      return {
        httpStatus: 502,
        body: {
          ok: false,
          mode: 'isolated_live_sync',
          dry_run: false,
          network: 'oba',
          feature_flag_env: OBA_HORTIFRUTI_FEATURE_FLAG_ENV,
          flag_enabled: obaFlagEnabled,
          sales_channel: OBA_DEFAULT_SALES_CHANNEL,
          cep: OBA_DEFAULT_SP_CEP,
          blocked_reason: spValidation.reason ?? 'Validação SP (sc=1) do Oba Hortifruti falhou.',
          sp_validation: spValidation,
          written_docs: 0,
        },
      };
    }

    let categoryTreeSync: { ok: boolean; paths_count: number; error?: string } | null = null;
    if (params.syncCategoryTree) {
      if (deps?.syncObaCategoryTree) {
        categoryTreeSync = await deps.syncObaCategoryTree();
      } else {
        const treeRes = await syncAllStoreCategoryTrees({
          networkSlugs: ['oba'],
        });
        const obaTree = treeRes.results.find((r) => r.rede_slug === 'oba');
        categoryTreeSync = {
          ok: obaTree?.status === 'ok' || obaTree?.status === 'partial_cached',
          paths_count: obaTree?.total_paths ?? 0,
          ...(obaTree?.error_message ? { error: obaTree.error_message } : {}),
        };
      }
    }

    const summary = await syncSpStoreEanIndexAndBatchPrices(
      {
        networks: ['oba'],
        maxSubcategoriesPerNetwork: params.maxSubcategories,
        maxPagesPerSubcategory: params.maxPagesPerSubcategory,
        vtexPageSize: params.pageSize,
        resetCursors: params.resetCursor,
      },
      deps?.storeEanIndexDeps,
    );

    const indexedCounts = deps?.getObaIndexedCounts
      ? await deps.getObaIndexedCounts()
      : deps?.storeEanIndexDeps?.store
        ? createEmptyObaIndexedCounters()
        : await defaultGetObaIndexedCounts();

    return {
      httpStatus: 200,
      body: {
        ok: summary.ok,
        mode: 'isolated_live_sync',
        dry_run: false,
        network: 'oba',
        feature_flag_env: OBA_HORTIFRUTI_FEATURE_FLAG_ENV,
        flag_enabled: obaFlagEnabled,
        sales_channel: OBA_DEFAULT_SALES_CHANNEL,
        cep: OBA_DEFAULT_SP_CEP,
        sp_validation: spValidation,
        category_tree_sync: categoryTreeSync,
        oba_metrics: summary.results_by_network.oba ?? null,
        written_docs: summary.total_sku_records_upserted,
        indexed_counts: indexedCounts,
        sync_summary: summary,
      },
    };
  }

  router.get(
    '/store-ean-index/status',
    createAdminBearerRbacMiddleware(deps, false),
    async (_req: Request, res: Response) => {
      try {
        const indexStore = resolveIndexStore();
        const [checkpoint, allNetworkCounts, explicitObaCounts] = await Promise.all([
          indexStore.getCheckpoint(),
          deps?.getNetworkIndexedCounts
            ? deps.getNetworkIndexedCounts()
            : deps?.storeEanIndexDeps?.store
              ? Promise.resolve<Record<string, ObaIndexedCounters>>({})
              : defaultGetAllNetworkIndexedCounts(),
          deps?.getObaIndexedCounts ? deps.getObaIndexedCounts() : Promise.resolve(null),
        ]);

        const obaIndexedCounts =
          explicitObaCounts ?? allNetworkCounts.oba ?? createEmptyObaIndexedCounters();
        const obaFlagEnabled = isObaHortifrutiEnabled({ envSource: deps?.envSource });

        const networks: AdminManagedNetworkStatus[] = RETAIL_NETWORK_REGISTRY.map((net) => {
          const enabled = isRetailNetworkEnabled(net, { envSource: deps?.envSource });
          const counts =
            net.slug === 'oba'
              ? obaIndexedCounts
              : allNetworkCounts[net.slug] ?? createEmptyObaIndexedCounters();
          const lastRunByNet = checkpoint?.last_run_by_network as
            | Record<string, unknown>
            | undefined;
          const statusByNet = checkpoint?.status_by_network as
            | Record<string, unknown>
            | undefined;
          return {
            slug: net.slug,
            name: net.name,
            platform: net.platform,
            checkout_mode: net.checkoutMode,
            checkout_mode_label: net.checkoutModeLabel,
            min_order_value: net.minOrderValue,
            feature_flag_env: net.featureFlagEnvVar,
            enabled,
            active_in_default_podium: net.activeInDefaultPodium,
            supports_dry_run: net.slug === 'oba',
            sp_region: {
              cep: net.spRegion.cep,
              sales_channel: net.spRegion.salesChannel ?? null,
              store_id: net.spRegion.storeId ?? null,
              hub_name: net.spRegion.hubName ?? null,
              sp_branch_seller_id: net.spRegion.spBranchSellerId ?? null,
            },
            indexed_counts: counts,
            last_run: lastRunByNet?.[net.slug] ?? null,
            checkpoint_status: statusByNet?.[net.slug] ?? null,
          };
        });

        res.status(200).json({
          ok: true,
          indexed_sp_networks: STORE_EAN_INDEXED_NETWORKS,
          active_sku_index_networks: getActiveStoreSkuIndexNetworks(deps?.envSource),
          networks,
          stmarche_mode: 'depara_by_store_internal_sku_and_products_json_batch_250',
          vtex_max_window_per_query: VTEX_MAX_SEARCH_WINDOW_ITEMS,
          ai_calls_during_indexing: 0,
          checkpoint,
          oba_hortifruti: {
            slug: 'oba',
            name: OBA_HORTIFRUTI_NETWORK_METADATA.name,
            feature_flag_env: OBA_HORTIFRUTI_FEATURE_FLAG_ENV,
            enabled: obaFlagEnabled,
            active_in_default_podium: OBA_HORTIFRUTI_NETWORK_METADATA.activeInDefaultPodium,
            checkout_mode: OBA_HORTIFRUTI_NETWORK_METADATA.checkoutMode,
            min_order_value: OBA_HORTIFRUTI_NETWORK_METADATA.minOrderValue,
            sales_channel: OBA_DEFAULT_SALES_CHANNEL,
            cep: OBA_DEFAULT_SP_CEP,
            sp_branch_seller_id: OBA_HORTIFRUTI_NETWORK_METADATA.spRegion.spBranchSellerId ?? null,
            indexed_counts: obaIndexedCounts,
            last_run: checkpoint?.last_run_by_network?.oba ?? null,
            checkpoint_status: checkpoint?.status_by_network?.oba ?? null,
          },
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'STORE_EAN_INDEX_STATUS_ERROR',
            message: err instanceof Error ? err.message : 'Erro ao consultar status do store_ean_index.',
          },
        });
      }
    },
  );

  router.post(
    '/store-ean-index/sync',
    createAdminBearerRbacMiddleware(deps, true),
    async (req: Request, res: Response) => {
      const parsed = SyncStoreEanIndexBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_STORE_EAN_INDEX_PAYLOAD',
            message: parsed.error.issues[0]?.message ?? 'Parâmetros inválidos para sincronização do store_ean_index.',
            details: parsed.error.issues,
          },
        });
        return;
      }

      const obaFlagEnabled = isObaHortifrutiEnabled({ envSource: deps?.envSource });
      const rawRequestedNetworks =
        parsed.data.networks ?? (parsed.data.network ? [parsed.data.network] : undefined);
      const requestedNetworks = Array.isArray(rawRequestedNetworks)
        ? Array.from(new Set(rawRequestedNetworks))
        : [];

      // Proteção Anti-504: chamadas HTTP síncronas aceitam estritamente 1 rede por requisição.
      // Sincronizações multi-rede completas permanecem no cron/pipeline assíncrono.
      if (requestedNetworks.length !== 1) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'SINGLE_NETWORK_REQUIRED',
            message:
              'A sincronização síncrona HTTP aceita estritamente 1 rede por chamada (informe networks: ["<slug>"] ou network: "<slug>"). Para sincronizar múltiplas redes, itere 1 rede por requisição ou use o cron assíncrono.',
          },
        });
        return;
      }

      const singleNetworkSlug = requestedNetworks[0] as StoreSkuIndexNetworkSlug;
      const isSingleObaRequest = singleNetworkSlug === 'oba';

      if (
        isSingleObaRequest &&
        !obaFlagEnabled &&
        !parsed.data.dry_run &&
        !parsed.data.allow_isolated_test
      ) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'OBA_FLAG_DISABLED',
            message:
              'Oba Hortifruti está atrás da flag ENABLE_OBA_HORTIFRUTI=false. Para testar de forma isolada, informe dry_run: true ou allow_isolated_test: true.',
          },
        });
        return;
      }

      try {
        if (isSingleObaRequest && (parsed.data.dry_run || parsed.data.allow_isolated_test)) {
          const outcome = await executeObaIsolatedOrDryRun({
            dryRun: parsed.data.dry_run,
            maxSubcategories: parsed.data.max_subcategories_per_network ?? 8,
            maxPagesPerSubcategory: parsed.data.max_pages_per_subcategory ?? 4,
            pageSize: parsed.data.vtex_page_size ?? 50,
            resetCursor: parsed.data.reset_cursors === true,
            syncCategoryTree: parsed.data.sync_category_tree !== false,
          });
          res.status(outcome.httpStatus).json(outcome.body);
          return;
        }

        const targetNetworks: StoreSkuIndexNetworkSlug[] = [singleNetworkSlug];
        const summary = await syncSpStoreEanIndexAndBatchPrices(
          {
            networks: targetNetworks,
            maxSubcategoriesPerNetwork: parsed.data.max_subcategories_per_network,
            maxPagesPerSubcategory: parsed.data.max_pages_per_subcategory,
            vtexPageSize: parsed.data.vtex_page_size,
            maxGpaDepartmentPages: parsed.data.max_gpa_department_pages,
            maxGpaDetailLookups: parsed.data.max_gpa_detail_lookups,
            maxStMarchePages: parsed.data.max_stmarche_pages,
            resetCursors: parsed.data.reset_cursors,
          },
          deps?.storeEanIndexDeps,
        );

        res.status(200).json(summary);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'STORE_EAN_INDEX_SYNC_ERROR',
            message: err instanceof Error ? err.message : 'Falha ao sincronizar store_ean_index.',
          },
        });
      }
    },
  );

  router.post(
    '/store-ean-index/oba/sync',
    createAdminBearerRbacMiddleware(deps, true),
    async (req: Request, res: Response) => {
      const parsed = ObaIsolatedSyncBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_OBA_SYNC_PAYLOAD',
            message:
              parsed.error.issues[0]?.message ??
              'Parâmetros inválidos para sincronização isolada do Oba Hortifruti.',
            details: parsed.error.issues,
          },
        });
        return;
      }

      try {
        const outcome = await executeObaIsolatedOrDryRun({
          dryRun: parsed.data.dry_run,
          maxSubcategories: parsed.data.max_subcategories,
          maxPagesPerSubcategory: parsed.data.max_pages_per_subcategory,
          pageSize: parsed.data.page_size,
          resetCursor: parsed.data.reset_cursor,
          syncCategoryTree: parsed.data.sync_category_tree,
        });
        res.status(outcome.httpStatus).json(outcome.body);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'OBA_ISOLATED_SYNC_ERROR',
            message:
              err instanceof Error
                ? err.message
                : 'Falha ao executar sincronização isolada do Oba Hortifruti.',
          },
        });
      }
    },
  );

  router.get(
    '/store-ean-index/lookup/:ean',
    createAdminBearerRbacMiddleware(deps, false),
    async (req: Request, res: Response) => {
      const rawEan = typeof req.params.ean === 'string' ? req.params.ean.trim() : '';
      const validEan = validateGs1Gtin(rawEan).gtin_valido;
      if (!validEan) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_EAN',
            message: 'Informe um GTIN/EAN GS1 válido de 8 a 14 dígitos.',
          },
        });
        return;
      }

      try {
        const indexStore = resolveIndexStore();
        const matches = await indexStore.lookupByEan(validEan);
        res.status(200).json({
          ok: true,
          ean: validEan,
          matched_count: Object.keys(matches).length,
          matches_by_network: matches,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'STORE_EAN_INDEX_LOOKUP_ERROR',
            message: err instanceof Error ? err.message : 'Erro ao consultar EAN em store_ean_index.',
          },
        });
      }
    },
  );

  return router;
}
