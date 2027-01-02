import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  getActiveNetworks,
  getRetailNetworkMetadata,
  OBA_HORTIFRUTI_NETWORK_METADATA,
} from '../config/retailNetworks.ts';
import { normalizeBrand } from '../engines/catalogSanitization.ts';
import type {
  ActiveTaxonomyWhitelistNode,
  CurationAiBatchSuggestFn,
} from '../engines/curationAiSuggester.ts';
import { stripDiacritics, validateGs1Gtin } from '../engines/ingestion.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  recordExternalApiCall,
  type ExternalApiProviderId,
} from './apiTelemetryService.ts';
import { resolveRetailerImageUrl } from './catalogCommercialEnricher.ts';
import {
  FirestoreMarketPriceCacheStore,
  upsertStoreOffers,
  type MarketPriceCacheStore,
  type StoreOfferInput,
} from './marketPriceCacheService.ts';
import {
  buildObaVtexSegmentCookie,
  classifyObaEan,
} from './obaHortifrutiConnectorService.ts';
import {
  getRetailerProxyRuntimeConfig,
  resilientRetailFetch,
  type ResilientFetchLike,
  type ResilientHttpProviderId,
  type RetailerProxyRuntimeSummary,
} from './retailHttpClient.ts';
import {
  assertAllowedRetailerEndpointUrl,
  DEFAULT_NETWORK_SLUGS,
  GLOBAL_PRODUCTS_CATALOG_COLLECTION,
  type KnownNetworkSlug,
  type StoreCategoryTreeStore,
} from './storeCategoryTreeService.ts';
import {
  buildStoreCategoryTaxonomyMatcher,
  FirestoreStoreSkuIndexStore,
  InMemoryStoreSkuIndexStore,
  normalizeStoreSkuIndexRecord,
  resolveMappedProductTypeKeyFromTaxonomy,
  type StoreSkuIndexNetworkSlug,
  type StoreSkuIndexRecord,
  type StoreSkuIndexStore,
  type TaxonomyCategoryMappingNode,
} from './storeEanIndexService.ts';
import { PRODUCT_TAXONOMY_COLLECTION } from './taxonomyCommercialEnricher.ts';
import {
  loadFirestoreStoreSkuLayer1And2Resolver,
  type StoreSkuLayer1And2Resolver,
} from './storeSkuTaxonomyBackfillService.ts';

export const PARETO_WARMUP_CONFIG_COLLECTION = 'config';
export const PARETO_WARMUP_CONFIG_DOC_ID = 'pareto_warmup_status';
export const DEFAULT_PARETO_TARGET_PER_NETWORK = 350;
export const MIN_PARETO_TARGET_PER_NETWORK = 50;
export const MAX_PARETO_TARGET_PER_NETWORK = 500;
export const DEFAULT_PARETO_MAX_SLICES_PER_BATCH = 4;
export const MAX_PARETO_SLICES_PER_BATCH = 16;
export const DEFAULT_PARETO_PAGE_SIZE = 50;
export const MAX_PARETO_PAGES_PER_DEPARTMENT = 3;
export const PARETO_FETCH_TIMEOUT_MS = 10_000;

export interface ParetoNetworkSpec {
  readonly slug: string;
  readonly label: string;
  readonly platform: 'vtex' | 'gpa' | 'shopify';
}

export const PARETO_NETWORKS: ReadonlyArray<{
  slug: KnownNetworkSlug;
  label: string;
  platform: 'vtex' | 'gpa' | 'shopify';
}> = [
  { slug: 'mambo', label: 'Mambo', platform: 'vtex' },
  { slug: 'paodeacucar', label: 'Pão de Açúcar', platform: 'gpa' },
  { slug: 'stmarche', label: 'St. Marche', platform: 'shopify' },
  { slug: 'naturaldaterra', label: 'Natural da Terra', platform: 'vtex' },
] as const;

const PARETO_CANONICAL_ORDER = new Map<string, number>(
  PARETO_NETWORKS.map((net, idx) => [net.slug, idx]),
);

/**
 * Retorna dinamicamente as redes ativas para o Pré-Aquecimento Pareto a partir do
 * `RETAIL_NETWORK_REGISTRY` (`getActiveNetworks`), mantendo a ordem canônica das redes base
 * e incluindo automaticamente redes opcionais ativas (ex.: Oba Hortifruti ou futuro Carrefour).
 */
export function getActiveParetoNetworks(options?: {
  envSource?: NodeJS.ProcessEnv;
  selectedNetworks?: ReadonlyArray<string>;
}): ParetoNetworkSpec[] {
  const active = getActiveNetworks({
    envSource: options?.envSource,
    selectedNetworks: options?.selectedNetworks,
  });
  return [...active]
    .sort((a, b) => {
      const idxA = PARETO_CANONICAL_ORDER.get(a.slug) ?? Number.MAX_SAFE_INTEGER;
      const idxB = PARETO_CANONICAL_ORDER.get(b.slug) ?? Number.MAX_SAFE_INTEGER;
      if (idxA !== idxB) return idxA - idxB;
      return a.name.localeCompare(b.name, 'pt-BR');
    })
    .map((net) => ({
      slug: net.slug,
      label: net.name,
      platform: net.platform,
    }));
}

export interface ParetoDepartmentSpec {
  readonly slug: string;
  readonly label: string;
  readonly searchQuery: string;
  readonly gpaCategorySlug: string;
  readonly gpaFallbackSearchTerm?: string;
  readonly gpaFallbackCategorySlug?: string;
  readonly gpaFallbackPageOffset?: number;
  readonly shopifyCollectionHandles: ReadonlyArray<string>;
}

/**
 * 8 departamentos conceituais de alto giro (Curva ABC / Pareto de cesta doméstica).
 * 100% conceitual: sem hardcoding de marcas, nomes de produtos ou GTINs.
 */
export const PARETO_DEPARTMENTS: ReadonlyArray<ParetoDepartmentSpec> = [
  {
    slug: 'mercearia',
    label: 'Mercearia',
    searchQuery: 'mercearia',
    gpaCategorySlug: 'alimentos',
    shopifyCollectionHandles: ['mercearia'],
  },
  {
    slug: 'laticinios_frios',
    label: 'Laticínios & Frios',
    searchQuery: 'laticinios frios',
    gpaCategorySlug: 'laticinios-e-frios',
    gpaFallbackSearchTerm: 'laticinios',
    gpaFallbackCategorySlug: 'alimentos',
    gpaFallbackPageOffset: 2,
    shopifyCollectionHandles: ['frios-e-laticinios', 'laticinios'],
  },
  {
    slug: 'bebidas',
    label: 'Bebidas',
    searchQuery: 'bebidas',
    gpaCategorySlug: 'bebidas',
    shopifyCollectionHandles: ['bebidas'],
  },
  {
    slug: 'hortifruti',
    label: 'Hortifrúti',
    searchQuery: 'hortifruti',
    gpaCategorySlug: 'hortifruti',
    gpaFallbackSearchTerm: 'hortifruti',
    gpaFallbackCategorySlug: 'alimentos',
    gpaFallbackPageOffset: 4,
    shopifyCollectionHandles: ['hortifruti'],
  },
  {
    slug: 'acougue_aves',
    label: 'Açougue / Aves',
    searchQuery: 'acougue aves',
    gpaCategorySlug: 'carnes-aves-e-peixes',
    gpaFallbackSearchTerm: 'carnes',
    gpaFallbackCategorySlug: 'alimentos',
    gpaFallbackPageOffset: 6,
    shopifyCollectionHandles: ['acougue', 'carnes-e-aves'],
  },
  {
    slug: 'padaria',
    label: 'Padaria',
    searchQuery: 'padaria',
    gpaCategorySlug: 'padaria',
    gpaFallbackSearchTerm: 'padaria',
    gpaFallbackCategorySlug: 'alimentos',
    gpaFallbackPageOffset: 8,
    shopifyCollectionHandles: ['padaria'],
  },
  {
    slug: 'limpeza',
    label: 'Limpeza',
    searchQuery: 'limpeza',
    gpaCategorySlug: 'limpeza',
    shopifyCollectionHandles: ['limpeza'],
  },
  {
    slug: 'higiene',
    label: 'Higiene',
    searchQuery: 'higiene',
    gpaCategorySlug: 'perfumaria-e-beleza',
    gpaFallbackCategorySlug: 'perfumaria',
    shopifyCollectionHandles: ['higiene-e-beleza', 'higiene'],
  },
] as const;

export type ParetoWarmupRunStatus = 'idle' | 'running' | 'paused_quota' | 'completed';

export interface ParetoWarmupCursor {
  network_index: number;
  department_index: number;
  page: number;
}

export interface ParetoNetworkCursor {
  department_index: number;
  page: number;
}

export interface ParetoSliceRequest {
  url: string;
  method: 'GET' | 'POST';
  body?: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
  /** Quando `true`, agrega resultados de múltiplas requisições do mesmo departamento (ex.: Oba `C:/4/` + `C:/13/`) em vez de parar na primeira */
  mergeIntoSlice?: boolean;
}

export interface ParetoNetworkProgress {
  rede_slug: string;
  rede_nome: string;
  skus_collected: number;
  target: number;
  new_eans_added: number;
  store_sku_indexed?: number;
  offers_cached: number;
  classified_by_ai: number;
  skipped_no_gtin_pending_store_sku_index?: number;
  departments_completed: string[];
  last_department_slug: string | null;
  last_error: string | null;
  last_run_at: string | null;
}

export interface ParetoWarmupStatusDoc {
  id: string;
  status: ParetoWarmupRunStatus;
  target_per_network: number;
  active_networks?: Array<{
    slug: string;
    label: string;
    platform: 'vtex' | 'gpa' | 'shopify';
  }>;
  cursor: ParetoWarmupCursor;
  round_robin_index?: number;
  network_cursors?: Record<string, ParetoNetworkCursor>;
  networks: Record<string, ParetoNetworkProgress>;
  seen_sku_keys_by_network: Record<string, string[]>;
  proxy_calls_today: number;
  proxy_daily_cap: number;
  proxy_calls_date: string;
  proxy_mode: 'fallback_only' | 'off';
  proxy_configured: boolean;
  total_skus_collected: number;
  total_target: number;
  total_new_eans_added: number;
  total_store_sku_indexed?: number;
  total_offers_cached: number;
  total_classified_by_ai: number;
  total_skipped_no_gtin_pending_store_sku_index?: number;
  last_job_id: string | null;
  last_run_at: string | null;
  last_paused_reason: string | null;
  cycle_started_at: string | null;
  cycle_completed_at: string | null;
  updated_at: string;
}

export interface ParetoCollectedSku {
  rede_slug: string;
  department_slug: string;
  name: string;
  brand: string | null;
  gtin: string | null;
  raw_ean?: string | null;
  is_internal_weighable_ean?: boolean;
  sku: string | null;
  product_id?: string | null;
  measurement_unit?: string | null;
  unit_multiplier?: number | null;
  effective_price: number | null;
  regular_price: number | null;
  available: boolean;
  source_url: string | null;
  image_url: string | null;
  store_category_path: string | null;
}

export interface ParetoCatalogDocRecord {
  id: string;
  data: Record<string, unknown>;
}

export type ParetoTaxonomyWhitelistNode = ActiveTaxonomyWhitelistNode &
  Pick<TaxonomyCategoryMappingNode, 'mapped_store_categories'>;

export interface ParetoCatalogRepository {
  findById(docId: string): Promise<ParetoCatalogDocRecord | null>;
  findByGtin(gtin: string): Promise<ParetoCatalogDocRecord | null>;
  upsertDoc(docId: string, patch: Record<string, unknown>): Promise<void>;
  listActiveTaxonomyNodes(): Promise<ParetoTaxonomyWhitelistNode[]>;
}

export interface ParetoWarmupStatusStore {
  getStatus(): Promise<ParetoWarmupStatusDoc | null>;
  saveStatus(doc: ParetoWarmupStatusDoc): Promise<void>;
}

export interface RunParetoWarmupBatchOptions {
  targetPerNetwork?: number;
  maxSlices?: number;
  networks?: ReadonlyArray<string>;
  reset?: boolean;
  jobId?: string | null;
  pageSize?: number;
  classifyWithAi?: boolean;
}

export interface ParetoSliceExecutionReport {
  rede_slug: string;
  department_slug: string;
  page: number;
  fetched_count: number;
  unique_added: number;
  new_eans_added: number;
  store_sku_indexed?: number;
  offers_cached: number;
  classified_by_ai: number;
  skipped_no_gtin_pending_store_sku_index: number;
  used_proxy: boolean;
  stopped_for_quota: boolean;
  error: string | null;
}

export interface RunParetoWarmupBatchResult {
  ok: true;
  status: ParetoWarmupRunStatus;
  slices_executed: number;
  skus_collected_in_batch: number;
  new_eans_added_in_batch: number;
  store_sku_indexed_in_batch?: number;
  offers_cached_in_batch: number;
  classified_by_ai_in_batch: number;
  skipped_no_gtin_pending_store_sku_index: number;
  stopped_reason: 'completed' | 'batch_slice_limit' | 'proxy_daily_cap_reached' | 'all_targets_met';
  has_more: boolean;
  proxy_calls_today: number;
  proxy_daily_cap: number;
  slices: ParetoSliceExecutionReport[];
  checkpoint: ParetoWarmupStatusDoc;
}

export interface ParetoWarmupDeps {
  statusStore?: ParetoWarmupStatusStore;
  catalogRepo?: ParetoCatalogRepository;
  skuIndexStore?: StoreSkuIndexStore;
  layer1And2Resolver?: StoreSkuLayer1And2Resolver | null;
  marketCacheStore?: MarketPriceCacheStore;
  treeStore?: StoreCategoryTreeStore;
  fetchFn?: ResilientFetchLike;
  aiBatchClassifier?: CurationAiBatchSuggestFn;
  getProxyRuntimeConfig?: () => RetailerProxyRuntimeSummary;
  envSource?: NodeJS.ProcessEnv;
  nowFn?: () => Date;
}

function getBrtDateKey(date: Date): string {
  const brtMs = date.getTime() - 3 * 60 * 60 * 1000;
  return new Date(brtMs).toISOString().slice(0, 10);
}

function clampTargetPerNetwork(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_PARETO_TARGET_PER_NETWORK;
  }
  return Math.max(
    MIN_PARETO_TARGET_PER_NETWORK,
    Math.min(MAX_PARETO_TARGET_PER_NETWORK, Math.trunc(raw)),
  );
}

function clampMaxSlices(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_PARETO_MAX_SLICES_PER_BATCH;
  }
  return Math.max(1, Math.min(MAX_PARETO_SLICES_PER_BATCH, Math.trunc(raw)));
}

function sanitizeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolveRetailerProductUrl(redeSlug: string, rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const meta = getRetailNetworkMetadata(redeSlug);
  const baseUrl = meta?.baseUrl ?? null;
  if (trimmed.startsWith('https://')) return sanitizeHttpsUrl(trimmed);
  if (trimmed.startsWith('//')) return sanitizeHttpsUrl(`https:${trimmed}`);
  if (!baseUrl) return null;
  if (trimmed.startsWith('/')) return sanitizeHttpsUrl(`${baseUrl}${trimmed}`);
  if (/^[a-z0-9._/-]+$/i.test(trimmed)) {
    return sanitizeHttpsUrl(`${baseUrl}/${trimmed.replace(/^\/+/, '')}`);
  }
  return null;
}

function readStr(obj: Record<string, unknown> | null | undefined, keys: ReadonlyArray<string>): string {
  if (!obj) return '';
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function readPositiveNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value * 100) / 100;
  }
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(',', '.');
    const parsed = Number.parseFloat(cleaned);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed * 100) / 100;
    }
  }
  return null;
}

function slugifyCompact(text: string): string {
  const normalized = stripDiacritics(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized.slice(0, 64) || 'sku';
}

export function buildDefaultParetoWarmupStatus(options?: {
  targetPerNetwork?: number;
  proxyConfig?: RetailerProxyRuntimeSummary;
  now?: Date;
  activeNetworks?: ReadonlyArray<ParetoNetworkSpec>;
  envSource?: NodeJS.ProcessEnv;
}): ParetoWarmupStatusDoc {
  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();
  const target = clampTargetPerNetwork(options?.targetPerNetwork);
  const proxyConfig = options?.proxyConfig ?? getRetailerProxyRuntimeConfig(options?.envSource);
  const dateKey = proxyConfig.daily_date || getBrtDateKey(now);
  const activeNetworks =
    options?.activeNetworks && options.activeNetworks.length > 0
      ? [...options.activeNetworks]
      : getActiveParetoNetworks({ envSource: options?.envSource });

  const networks: Record<string, ParetoNetworkProgress> = {};
  const seenKeys: Record<string, string[]> = {};
  const networkCursors: Record<string, ParetoNetworkCursor> = {};

  for (const net of activeNetworks) {
    networks[net.slug] = {
      rede_slug: net.slug,
      rede_nome: net.label,
      skus_collected: 0,
      target,
      new_eans_added: 0,
      store_sku_indexed: 0,
      offers_cached: 0,
      classified_by_ai: 0,
      skipped_no_gtin_pending_store_sku_index: 0,
      departments_completed: [],
      last_department_slug: null,
      last_error: null,
      last_run_at: null,
    };
    seenKeys[net.slug] = [];
    networkCursors[net.slug] = {
      department_index: 0,
      page: 1,
    };
  }

  return {
    id: PARETO_WARMUP_CONFIG_DOC_ID,
    status: 'idle',
    target_per_network: target,
    active_networks: activeNetworks.map((n) => ({
      slug: n.slug,
      label: n.label,
      platform: n.platform,
    })),
    cursor: {
      network_index: 0,
      department_index: 0,
      page: 1,
    },
    round_robin_index: 0,
    network_cursors: networkCursors,
    networks,
    seen_sku_keys_by_network: seenKeys,
    proxy_calls_today: proxyConfig.daily_calls_today,
    proxy_daily_cap: proxyConfig.daily_cap,
    proxy_calls_date: dateKey,
    proxy_mode: proxyConfig.mode,
    proxy_configured: proxyConfig.configured,
    total_skus_collected: 0,
    total_target: target * activeNetworks.length,
    total_new_eans_added: 0,
    total_store_sku_indexed: 0,
    total_offers_cached: 0,
    total_classified_by_ai: 0,
    total_skipped_no_gtin_pending_store_sku_index: 0,
    last_job_id: null,
    last_run_at: null,
    last_paused_reason: null,
    cycle_started_at: null,
    cycle_completed_at: null,
    updated_at: nowIso,
  };
}

function normalizeLoadedStatus(
  existing: ParetoWarmupStatusDoc | null,
  targetPerNetwork: number,
  proxyConfig: RetailerProxyRuntimeSummary,
  now: Date,
  activeNetworks: ReadonlyArray<ParetoNetworkSpec>,
): ParetoWarmupStatusDoc {
  const base = buildDefaultParetoWarmupStatus({
    targetPerNetwork,
    proxyConfig,
    now,
    activeNetworks,
  });
  if (!existing) return base;

  const todayDate = proxyConfig.daily_date || getBrtDateKey(now);
  const sameDay = existing.proxy_calls_date === todayDate;
  const persistedCallsToday = sameDay ? Math.max(0, Math.trunc(existing.proxy_calls_today || 0)) : 0;
  const effectiveProxyCallsToday = Math.max(persistedCallsToday, proxyConfig.daily_calls_today);

  const mergedNetworks: Record<string, ParetoNetworkProgress> = {};
  const mergedSeen: Record<string, string[]> = {};
  const mergedNetworkCursors: Record<string, ParetoNetworkCursor> = {};

  for (let netIdx = 0; netIdx < activeNetworks.length; netIdx += 1) {
    const net = activeNetworks[netIdx];
    if (!net) continue;
    const prev = existing.networks?.[net.slug];
    const prevCollected = Math.max(0, Math.trunc(prev?.skus_collected ?? 0));
    const prevErr = typeof prev?.last_error === 'string' ? prev.last_error : null;
    const prevCompletedDepts = Array.isArray(prev?.departments_completed)
      ? [...new Set(prev.departments_completed.filter((d): d is string => typeof d === 'string'))]
      : [];

    // Migração limpa: se a rede ficou com 0 SKUs por HTTP 404 legado antes da correção do endpoint,
    // reinicia o cursor dessa rede em departamento 0 para coletar os 8 departamentos no novo conector.
    const shouldResetLegacy404Cursor =
      !existing.network_cursors?.[net.slug] &&
      prevCollected === 0 &&
      prevErr !== null &&
      prevErr.includes('404');

    // Migração limpa Oba (ft= -> fq=C:/<deptId>/): se o Oba concluiu departamentos com 0 SKUs
    // coletados (busca textual `ft=` retornando HTTP 200 []), reinicia o cursor do Oba para o
    // departamento 0 (página 1) e limpa `departments_completed` para reexecutar esses departamentos.
    const shouldResetObaZeroSkusCursor =
      net.slug === 'oba' &&
      prevCollected === 0 &&
      (prevCompletedDepts.length > 0 ||
        (existing.network_cursors?.[net.slug]?.department_index ?? 0) > 0);

    const shouldResetNetworkCursor = shouldResetLegacy404Cursor || shouldResetObaZeroSkusCursor;

    mergedNetworks[net.slug] = {
      rede_slug: net.slug,
      rede_nome: net.label,
      skus_collected: prevCollected,
      target: targetPerNetwork,
      new_eans_added: Math.max(0, Math.trunc(prev?.new_eans_added ?? 0)),
      store_sku_indexed: Math.max(0, Math.trunc(prev?.store_sku_indexed ?? 0)),
      offers_cached: Math.max(0, Math.trunc(prev?.offers_cached ?? 0)),
      classified_by_ai: Math.max(0, Math.trunc(prev?.classified_by_ai ?? 0)),
      skipped_no_gtin_pending_store_sku_index: Math.max(
        0,
        Math.trunc(prev?.skipped_no_gtin_pending_store_sku_index ?? 0),
      ),
      departments_completed: shouldResetNetworkCursor ? [] : prevCompletedDepts,
      last_department_slug: shouldResetNetworkCursor
        ? null
        : typeof prev?.last_department_slug === 'string'
          ? prev.last_department_slug
          : null,
      last_error: shouldResetNetworkCursor ? null : prevErr,
      last_run_at: typeof prev?.last_run_at === 'string' ? prev.last_run_at : null,
    };

    const prevSeen = existing.seen_sku_keys_by_network?.[net.slug];
    mergedSeen[net.slug] = Array.isArray(prevSeen)
      ? [...new Set(prevSeen.filter((k): k is string => typeof k === 'string' && k.length > 0))].slice(
          0,
          MAX_PARETO_TARGET_PER_NETWORK * 2,
        )
      : [];

    const existingNetCursor = existing.network_cursors?.[net.slug];
    if (shouldResetNetworkCursor) {
      mergedNetworkCursors[net.slug] = { department_index: 0, page: 1 };
    } else if (existingNetCursor) {
      mergedNetworkCursors[net.slug] = {
        department_index: Math.max(
          0,
          Math.min(PARETO_DEPARTMENTS.length, Math.trunc(existingNetCursor.department_index ?? 0)),
        ),
        page: Math.max(
          1,
          Math.min(MAX_PARETO_PAGES_PER_DEPARTMENT, Math.trunc(existingNetCursor.page ?? 1)),
        ),
      };
    } else if (prevCollected >= targetPerNetwork) {
      mergedNetworkCursors[net.slug] = { department_index: PARETO_DEPARTMENTS.length, page: 1 };
    } else if (existing.cursor && existing.cursor.network_index === netIdx) {
      mergedNetworkCursors[net.slug] = {
        department_index: Math.max(
          0,
          Math.min(PARETO_DEPARTMENTS.length, Math.trunc(existing.cursor.department_index ?? 0)),
        ),
        page: Math.max(
          1,
          Math.min(MAX_PARETO_PAGES_PER_DEPARTMENT, Math.trunc(existing.cursor.page ?? 1)),
        ),
      };
    } else {
      mergedNetworkCursors[net.slug] = {
        department_index: Math.min(PARETO_DEPARTMENTS.length, prevCompletedDepts.length),
        page: 1,
      };
    }
  }

  const netCount = Math.max(1, activeNetworks.length);
  const cursor: ParetoWarmupCursor = {
    network_index: Math.max(
      0,
      Math.min(activeNetworks.length, Math.trunc(existing.cursor?.network_index ?? 0)),
    ),
    department_index: Math.max(
      0,
      Math.min(PARETO_DEPARTMENTS.length - 1, Math.trunc(existing.cursor?.department_index ?? 0)),
    ),
    page: Math.max(1, Math.min(MAX_PARETO_PAGES_PER_DEPARTMENT, Math.trunc(existing.cursor?.page ?? 1))),
  };

  const roundRobinIndex =
    typeof existing.round_robin_index === 'number' && Number.isFinite(existing.round_robin_index)
      ? ((Math.trunc(existing.round_robin_index) % netCount) + netCount) % netCount
      : Math.min(netCount - 1, Math.max(0, cursor.network_index));

  return recomputeTotals(
    {
      ...base,
      ...existing,
      target_per_network: targetPerNetwork,
      active_networks: activeNetworks.map((n) => ({
        slug: n.slug,
        label: n.label,
        platform: n.platform,
      })),
      cursor,
      round_robin_index: roundRobinIndex,
      network_cursors: mergedNetworkCursors,
      networks: mergedNetworks,
      seen_sku_keys_by_network: mergedSeen,
      proxy_calls_today: effectiveProxyCallsToday,
      proxy_daily_cap: proxyConfig.daily_cap,
      proxy_calls_date: todayDate,
      proxy_mode: proxyConfig.mode,
      proxy_configured: proxyConfig.configured,
      updated_at: now.toISOString(),
    },
    activeNetworks,
  );
}

function recomputeTotals(
  doc: ParetoWarmupStatusDoc,
  activeNetworks: ReadonlyArray<ParetoNetworkSpec>,
): ParetoWarmupStatusDoc {
  let totalCollected = 0;
  let totalTarget = 0;
  let totalNewEans = 0;
  let totalStoreSkuIndexed = 0;
  let totalOffersCached = 0;
  let totalClassified = 0;
  let totalSkippedNoGtin = 0;

  for (const net of activeNetworks) {
    const item = doc.networks[net.slug];
    if (!item) continue;
    totalCollected += item.skus_collected;
    totalTarget += item.target;
    totalNewEans += item.new_eans_added;
    totalStoreSkuIndexed += item.store_sku_indexed ?? 0;
    totalOffersCached += item.offers_cached;
    totalClassified += item.classified_by_ai;
    totalSkippedNoGtin += item.skipped_no_gtin_pending_store_sku_index ?? 0;
  }

  return {
    ...doc,
    total_skus_collected: totalCollected,
    total_target: totalTarget,
    total_new_eans_added: totalNewEans,
    total_store_sku_indexed: totalStoreSkuIndexed,
    total_offers_cached: totalOffersCached,
    total_classified_by_ai: totalClassified,
    total_skipped_no_gtin_pending_store_sku_index: totalSkippedNoGtin,
  };
}

/**
 * Monta requisições oficiais (100% allowlist SSRF) ordenadas por Mais Vendidos / relevância
 * para um slice `rede + departamento + página`, incluindo suporte a POST JSON no GPA (Pão de Açúcar)
 * e VTEX com `sc` / `vtex_segment` regional (ex.: Oba Hortifruti SP ou futuras redes VTEX).
 */
export function buildParetoSliceRequests(params: {
  redeSlug: string;
  department: ParetoDepartmentSpec;
  page: number;
  pageSize: number;
}): ParetoSliceRequest[] {
  const safePage = Math.max(1, Math.trunc(params.page));
  const safeSize = Math.max(10, Math.min(50, Math.trunc(params.pageSize)));
  const asciiQuery = params.department.searchQuery
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9\s.,-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const encodedQuery = encodeURIComponent(asciiQuery);

  if (params.redeSlug === 'mambo') {
    const from = (safePage - 1) * safeSize;
    const to = from + safeSize - 1;
    return [
      {
        method: 'GET',
        url: `https://www.mambo.com.br/api/catalog_system/pub/products/search?ft=${encodedQuery}&O=OrderByTopSaleDESC&_from=${from}&_to=${to}`,
      },
    ];
  }

  if (params.redeSlug === 'naturaldaterra') {
    const from = (safePage - 1) * safeSize;
    const to = from + safeSize - 1;
    return [
      {
        method: 'GET',
        url: `https://www.naturaldaterra.com.br/api/catalog_system/pub/products/search?ft=${encodedQuery}&O=OrderByTopSaleDESC&_from=${from}&_to=${to}`,
      },
    ];
  }

  if (params.redeSlug === 'oba') {
    const from = (safePage - 1) * safeSize;
    const to = from + safeSize - 1;
    const sc = OBA_HORTIFRUTI_NETWORK_METADATA.spRegion.salesChannel ?? '1';
    const segmentCookie = buildObaVtexSegmentCookie({
      salesChannel: sc,
      regionId: OBA_HORTIFRUTI_NETWORK_METADATA.spRegion.spRegionId ?? null,
    });
    const OBA_PARETO_DEPT_IDS: Readonly<Record<string, ReadonlyArray<string>>> = {
      mercearia: ['11'],
      laticinios_frios: ['4', '13'],
      bebidas: ['7'],
      hortifruti: ['2'],
      acougue_aves: ['10'],
      padaria: ['5'],
      limpeza: ['685'],
      higiene: ['685'],
      higiene_limpeza: ['685'],
    };
    const deptIds = OBA_PARETO_DEPT_IDS[params.department.slug] ?? [];
    if (deptIds.length > 0) {
      return deptIds.map((deptId) => ({
        method: 'GET' as const,
        url: `${OBA_HORTIFRUTI_NETWORK_METADATA.catalogSearchBaseUrl}?fq=C:/${deptId}/&sc=${encodeURIComponent(sc)}&O=OrderByTopSaleDESC&_from=${from}&_to=${to}`,
        extraHeaders: {
          Cookie: `vtex_segment=${segmentCookie}`,
        },
        ...(deptIds.length > 1 ? { mergeIntoSlice: true } : {}),
      }));
    }
    return [
      {
        method: 'GET',
        url: `${OBA_HORTIFRUTI_NETWORK_METADATA.catalogSearchBaseUrl}?ft=${encodedQuery}&sc=${encodeURIComponent(sc)}&O=OrderByTopSaleDESC&_from=${from}&_to=${to}`,
        extraHeaders: {
          Cookie: `vtex_segment=${segmentCookie}`,
        },
      },
    ];
  }

  const registeredMeta = getRetailNetworkMetadata(params.redeSlug);
  if (registeredMeta && registeredMeta.platform === 'vtex') {
    const from = (safePage - 1) * safeSize;
    const to = from + safeSize - 1;
    const scParam = registeredMeta.spRegion.salesChannel
      ? `&sc=${encodeURIComponent(registeredMeta.spRegion.salesChannel)}`
      : '';
    return [
      {
        method: 'GET',
        url: `${registeredMeta.catalogSearchBaseUrl}?ft=${encodedQuery}${scParam}&O=OrderByTopSaleDESC&_from=${from}&_to=${to}`,
      },
    ];
  }

  if (params.redeSlug === 'paodeacucar') {
    const requests: ParetoSliceRequest[] = [
      {
        method: 'POST',
        url: 'https://api.vendas.gpa.digital/pa/search/category-page',
        body: {
          multiCategory: params.department.gpaCategorySlug,
          page: safePage,
          resultsPerPage: safeSize,
          storeId: 461,
          sortBy: 'relevance',
          department: 'ecom',
          customerPlus: true,
          partner: 'linx',
        },
        extraHeaders: { 'Content-Type': 'application/json' },
      },
    ];

    if (params.department.gpaFallbackSearchTerm) {
      const asciiGpaTerm = params.department.gpaFallbackSearchTerm
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9\s.,-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      requests.push({
        method: 'POST',
        url: 'https://api.vendas.gpa.digital/pa/search/search',
        body: {
          terms: asciiGpaTerm,
          page: safePage,
          resultsPerPage: safeSize,
          storeId: 461,
          sortBy: 'relevance',
          department: 'ecom',
          customerPlus: true,
          partner: 'linx',
        },
        extraHeaders: { 'Content-Type': 'application/json' },
      });
    }

    if (params.department.gpaFallbackCategorySlug) {
      const offsetPage = safePage + (params.department.gpaFallbackPageOffset ?? 0);
      requests.push({
        method: 'POST',
        url: 'https://api.vendas.gpa.digital/pa/search/category-page',
        body: {
          multiCategory: params.department.gpaFallbackCategorySlug,
          page: offsetPage,
          resultsPerPage: safeSize,
          storeId: 461,
          sortBy: 'relevance',
          department: 'ecom',
          customerPlus: true,
          partner: 'linx',
        },
        extraHeaders: { 'Content-Type': 'application/json' },
      });
    }

    return requests;
  }

  // St. Marche (Shopify): coleções ordenadas por best-selling + fallback /search/suggest.json em www.marche.com.br
  const requests: ParetoSliceRequest[] = [];
  for (const handle of params.department.shopifyCollectionHandles) {
    requests.push({
      method: 'GET',
      url: `https://www.marche.com.br/collections/${encodeURIComponent(handle)}/products.json?limit=${safeSize}&page=${safePage}&sort_by=best-selling`,
    });
  }
  requests.push({
    method: 'GET',
    url: `https://www.marche.com.br/search/suggest.json?q=${encodedQuery}&resources%5Btype%5D=product&resources%5Blimit%5D=10`,
  });
  return requests;
}

/**
 * Alias retrocompatível que retorna apenas as URLs oficiais do slice.
 */
export function buildParetoSliceUrls(params: {
  redeSlug: string;
  department: ParetoDepartmentSpec;
  page: number;
  pageSize: number;
}): string[] {
  return buildParetoSliceRequests(params).map((req) => req.url);
}

/**
 * Faz o parse de payloads oficiais VTEX, GPA e Shopify extraindo preço vigente,
 * preço regular, disponibilidade, EAN/GTIN validado, marca, URL HTTPS e imagem HTTPS limpa.
 */
export function parseParetoRetailerPayload(params: {
  redeSlug: string;
  departmentSlug: string;
  body: unknown;
}): ParetoCollectedSku[] {
  const { redeSlug, departmentSlug, body } = params;
  if (!body) return [];

  // 1. VTEX (Mambo / Natural da Terra) — Array de produtos
  if (Array.isArray(body)) {
    const items: ParetoCollectedSku[] = [];
    for (const rawItem of body) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const rec = rawItem as Record<string, unknown>;
      const name = readStr(rec, ['productName', 'productTitle', 'name']);
      if (!name) continue;

      const skuList = Array.isArray(rec.items)
        ? rec.items.filter(
            (entry): entry is Record<string, unknown> =>
              Boolean(entry) && typeof entry === 'object',
          )
        : [];
      const firstSku = skuList[0] ?? null;

      const sellers =
        firstSku && Array.isArray(firstSku.sellers)
          ? firstSku.sellers.filter(
              (s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object',
            )
          : [];
      const defaultSeller =
        sellers.find((s) => s.sellerDefault === true) ?? sellers[0] ?? null;
      const commOffer =
        defaultSeller &&
        defaultSeller.commertialOffer &&
        typeof defaultSeller.commertialOffer === 'object'
          ? (defaultSeller.commertialOffer as Record<string, unknown>)
          : null;

      const effectivePrice =
        readPositiveNumber(commOffer?.Price) ??
        readPositiveNumber(commOffer?.SpotPrice) ??
        readPositiveNumber(rec.price);
      const regularPrice =
        readPositiveNumber(commOffer?.ListPrice) ??
        readPositiveNumber(commOffer?.PriceWithoutDiscount) ??
        effectivePrice;

      const availableQty =
        typeof commOffer?.AvailableQuantity === 'number' ? commOffer.AvailableQuantity : null;
      const isAvailable =
        typeof commOffer?.IsAvailable === 'boolean'
          ? commOffer.IsAvailable
          : availableQty !== null
            ? availableQty > 0
            : effectivePrice !== null;

      const firstImg =
        firstSku &&
        Array.isArray(firstSku.images) &&
        firstSku.images[0] &&
        typeof firstSku.images[0] === 'object'
          ? (firstSku.images[0] as Record<string, unknown>)
          : null;

      const rawCat =
        Array.isArray(rec.categories) && typeof rec.categories[0] === 'string'
          ? rec.categories[0].replace(/^\/+|\/+$/g, '').replace(/\//g, ' > ')
          : null;

      const measurementUnit = readStr(firstSku, ['measurementUnit']) || null;
      const unitMultiplier = readPositiveNumber(firstSku?.unitMultiplier);
      const rawEan = firstSku?.ean ?? rec.ean;
      const obaEanInfo =
        redeSlug === 'oba'
          ? classifyObaEan({
              rawEan: typeof rawEan === 'string' || typeof rawEan === 'number' ? String(rawEan) : null,
              measurementUnit,
              unitMultiplier,
            })
          : null;
      const gtin = obaEanInfo ? obaEanInfo.commercialGtin : validateGs1Gtin(rawEan).gtin_valido;
      const rawBrand = readStr(rec, ['brand']);

      const rawProductId =
        readStr(rec, ['productId']) ||
        (typeof rec.productId === 'number' && Number.isFinite(rec.productId)
          ? String(rec.productId)
          : null);

      items.push({
        rede_slug: redeSlug,
        department_slug: departmentSlug,
        name,
        brand: rawBrand ? normalizeBrand(rawBrand) : null,
        gtin,
        ...(obaEanInfo
          ? {
              raw_ean: obaEanInfo.rawEan,
              is_internal_weighable_ean: obaEanInfo.isInternalWeighableEan,
            }
          : {}),
        sku:
          readStr(firstSku, ['itemId', 'referenceId']) ||
          readStr(rec, ['productReference', 'productId']) ||
          null,
        product_id: rawProductId,
        measurement_unit: measurementUnit,
        unit_multiplier: unitMultiplier,
        effective_price: effectivePrice,
        regular_price: regularPrice,
        available: isAvailable,
        source_url: resolveRetailerProductUrl(redeSlug, rec.link ?? rec.linkText),
        image_url: resolveRetailerImageUrl(redeSlug, firstImg?.imageUrl ?? rec.imageUrl),
        store_category_path: rawCat,
      });
    }
    return items;
  }

  if (typeof body !== 'object') return [];
  const obj = body as Record<string, unknown>;

  // 2. GPA (Pão de Açúcar) — `{ products: [...] }` ou `{ content: { products: [...] } }`
  const gpaProducts = Array.isArray(obj.products)
    ? obj.products
    : Array.isArray((obj.content as Record<string, unknown> | undefined)?.products)
      ? ((obj.content as Record<string, unknown>).products as unknown[])
      : null;

  if (gpaProducts && redeSlug === 'paodeacucar') {
    const items: ParetoCollectedSku[] = [];
    for (const rawItem of gpaProducts) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const rec = rawItem as Record<string, unknown>;
      const name = readStr(rec, ['name', 'title', 'description']);
      if (!name) continue;

      const effectivePrice =
        readPositiveNumber(rec.price) ??
        readPositiveNumber(rec.currentPrice) ??
        readPositiveNumber(rec.salePrice) ??
        readPositiveNumber((rec.prices as Record<string, unknown> | undefined)?.price);
      const regularPrice =
        readPositiveNumber(rec.priceFrom) ??
        readPositiveNumber(rec.listPrice) ??
        readPositiveNumber((rec.prices as Record<string, unknown> | undefined)?.listPrice) ??
        effectivePrice;

      const available =
        typeof rec.available === 'boolean'
          ? rec.available
          : typeof rec.stock === 'boolean'
            ? rec.stock
            : typeof rec.stock === 'number'
              ? rec.stock > 0
              : effectivePrice !== null;

      const rawCat = Array.isArray(rec.categories)
        ? rec.categories
            .map((c) =>
              typeof c === 'string'
                ? c
                : c && typeof c === 'object'
                  ? readStr(c as Record<string, unknown>, ['name'])
                  : '',
            )
            .filter(Boolean)
            .join(' > ')
        : readStr(rec, ['category', 'department']);

      const gpaProductImages = Array.isArray(rec.productImages) ? rec.productImages : [];
      const gpaImages = Array.isArray(rec.images) ? rec.images : [];
      const firstGpaProductImg =
        gpaProductImages.length > 0 && typeof gpaProductImages[0] === 'string'
          ? gpaProductImages[0]
          : null;
      const firstGpaImg =
        gpaImages.length > 0
          ? typeof gpaImages[0] === 'string'
            ? gpaImages[0]
            : gpaImages[0] && typeof gpaImages[0] === 'object'
              ? ((gpaImages[0] as Record<string, unknown>).url ??
                (gpaImages[0] as Record<string, unknown>).imageUrl)
              : null
          : null;

      const rawBrand = readStr(rec, ['brand']);
      const rawSku =
        readStr(rec, ['sku', 'id']) ||
        (typeof rec.sku === 'number' && Number.isFinite(rec.sku)
          ? String(rec.sku)
          : typeof rec.id === 'number' && Number.isFinite(rec.id)
            ? String(rec.id)
            : null);
      const rawProductId =
        readStr(rec, ['id']) ||
        (typeof rec.id === 'number' && Number.isFinite(rec.id) ? String(rec.id) : null);
      items.push({
        rede_slug: redeSlug,
        department_slug: departmentSlug,
        name,
        brand: rawBrand ? normalizeBrand(rawBrand) : null,
        gtin: validateGs1Gtin(rec.ean ?? rec.gtin ?? rec.barcode).gtin_valido,
        sku: rawSku,
        product_id: rawProductId,
        measurement_unit: readStr(rec, ['unit', 'unitMeasure']) || null,
        unit_multiplier: readPositiveNumber(rec.unitMultiplier),
        effective_price: effectivePrice,
        regular_price: regularPrice,
        available,
        source_url: resolveRetailerProductUrl(redeSlug, rec.urlDetails ?? rec.url ?? rec.link),
        image_url: resolveRetailerImageUrl(
          redeSlug,
          firstGpaProductImg ?? rec.thumbnail ?? rec.image ?? rec.imageUrl ?? firstGpaImg,
        ),
        store_category_path: rawCat || null,
      });
    }
    return items;
  }

  // 3. Shopify (St. Marche) — `/collections/.../products.json` (`{ products: [...] }`)
  //    ou predictive search (`{ resources: { results: { products: [...] } } }`)
  const shopifyCollectionProducts = Array.isArray(obj.products) ? obj.products : null;
  const shopifySuggestProducts = Array.isArray(
    (
      (obj.resources as Record<string, unknown> | undefined)?.results as
        | Record<string, unknown>
        | undefined
    )?.products,
  )
    ? (
        (
          (obj.resources as Record<string, unknown>).results as Record<string, unknown>
        ).products as unknown[]
      )
    : null;
  const shopifyList = shopifyCollectionProducts ?? shopifySuggestProducts;

  if (shopifyList) {
    const items: ParetoCollectedSku[] = [];
    for (const rawItem of shopifyList) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const rec = rawItem as Record<string, unknown>;
      const name = readStr(rec, ['title', 'name']);
      if (!name) continue;

      const variants = Array.isArray(rec.variants)
        ? rec.variants.filter(
            (v): v is Record<string, unknown> => Boolean(v) && typeof v === 'object',
          )
        : [];
      const firstVar = variants[0] ?? null;

      const effectivePrice =
        readPositiveNumber(firstVar?.price) ?? readPositiveNumber(rec.price);
      const regularPrice =
        readPositiveNumber(firstVar?.compare_at_price) ??
        readPositiveNumber(rec.compare_at_price) ??
        effectivePrice;
      const available =
        typeof firstVar?.available === 'boolean'
          ? firstVar.available
          : typeof rec.available === 'boolean'
            ? rec.available
            : effectivePrice !== null;

      const shopifyImages = Array.isArray(rec.images) ? rec.images : [];
      const firstShopifyImg =
        shopifyImages[0] && typeof shopifyImages[0] === 'object'
          ? (shopifyImages[0] as Record<string, unknown>).src
          : typeof shopifyImages[0] === 'string'
            ? shopifyImages[0]
            : null;

      const rawBrand = readStr(rec, ['vendor', 'brand']);
      const handle = readStr(rec, ['handle']);
      const productUrl =
        resolveRetailerProductUrl(redeSlug, rec.url) ??
        (handle ? resolveRetailerProductUrl(redeSlug, `/products/${handle}`) : null);

      const rawProductId =
        readStr(rec, ['id']) ||
        (typeof rec.id === 'number' && Number.isFinite(rec.id) ? String(rec.id) : null);
      const rawVarId =
        typeof firstVar?.id === 'number' && Number.isFinite(firstVar.id)
          ? String(firstVar.id)
          : readStr(firstVar, ['id']);
      const shopifyMultiplier =
        readPositiveNumber(firstVar?.weight) ??
        (typeof firstVar?.grams === 'number' && firstVar.grams > 0
          ? Math.round((firstVar.grams / 1000) * 1000) / 1000
          : null);

      items.push({
        rede_slug: redeSlug,
        department_slug: departmentSlug,
        name,
        brand: rawBrand ? normalizeBrand(rawBrand) : null,
        gtin: validateGs1Gtin(firstVar?.barcode ?? rec.barcode ?? rec.ean).gtin_valido,
        sku:
          readStr(firstVar, ['sku']) ||
          rawVarId ||
          readStr(rec, ['sku', 'handle']) ||
          rawProductId ||
          null,
        product_id: rawProductId,
        measurement_unit: readStr(firstVar, ['weight_unit']) || null,
        unit_multiplier: shopifyMultiplier,
        effective_price: effectivePrice,
        regular_price: regularPrice,
        available,
        source_url: productUrl,
        image_url: resolveRetailerImageUrl(
          redeSlug,
          firstShopifyImg ??
            rec.image ??
            (rec.featured_image && typeof rec.featured_image === 'object'
              ? (rec.featured_image as Record<string, unknown>).url
              : null),
        ),
        store_category_path: readStr(rec, ['product_type', 'type']) || null,
      });
    }
    return items;
  }

  return [];
}

function buildSkuDedupKey(item: ParetoCollectedSku): string {
  if (item.gtin) return `ean:${item.gtin}`;
  if (item.sku) return `sku:${item.rede_slug}:${item.sku.toLowerCase()}`;
  return `name:${item.rede_slug}:${slugifyCompact(item.name)}`;
}

function buildMarketCacheOfferDocId(item: ParetoCollectedSku): string {
  const keyPart = item.gtin ?? (item.sku ? `sku_${item.sku}` : slugifyCompact(item.name));
  return sanitizeFirestoreDocId(`${item.rede_slug}__${keyPart}`);
}

/**
 * Store Firestore para `config/pareto_warmup_status`.
 */
export class FirestoreParetoWarmupStatusStore implements ParetoWarmupStatusStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async getStatus(): Promise<ParetoWarmupStatusDoc | null> {
    const snap = await this.db
      .collection(PARETO_WARMUP_CONFIG_COLLECTION)
      .doc(PARETO_WARMUP_CONFIG_DOC_ID)
      .get();
    if (!snap.exists) return null;
    return (snap.data() as ParetoWarmupStatusDoc) ?? null;
  }

  async saveStatus(doc: ParetoWarmupStatusDoc): Promise<void> {
    await this.db
      .collection(PARETO_WARMUP_CONFIG_COLLECTION)
      .doc(PARETO_WARMUP_CONFIG_DOC_ID)
      .set(doc, { merge: false });
  }
}

/**
 * Store em memória para testes unitários determinísticos.
 */
export class InMemoryParetoWarmupStatusStore implements ParetoWarmupStatusStore {
  private doc: ParetoWarmupStatusDoc | null;

  constructor(initial?: ParetoWarmupStatusDoc | null) {
    this.doc = initial ? structuredClone(initial) : null;
  }

  async getStatus(): Promise<ParetoWarmupStatusDoc | null> {
    return this.doc ? structuredClone(this.doc) : null;
  }

  async saveStatus(doc: ParetoWarmupStatusDoc): Promise<void> {
    this.doc = structuredClone(doc);
  }
}

/**
 * Repositório Firestore para upsert idempotente em `global_products_catalog`
 * e leitura da whitelist ativa em `product_taxonomy`.
 */
export class FirestoreParetoCatalogRepository implements ParetoCatalogRepository {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async findById(docId: string): Promise<ParetoCatalogDocRecord | null> {
    const snap = await this.db.collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION).doc(docId).get();
    if (!snap.exists) return null;
    return {
      id: snap.id,
      data: (snap.data() as Record<string, unknown> | undefined) ?? {},
    };
  }

  async findByGtin(gtin: string): Promise<ParetoCatalogDocRecord | null> {
    const direct = await this.findById(sanitizeFirestoreDocId(gtin));
    if (direct) return direct;

    const byGtin = await this.db
      .collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION)
      .where('gtin', '==', gtin)
      .limit(1)
      .get();
    const firstByGtin = byGtin.docs[0];
    if (firstByGtin) {
      return {
        id: firstByGtin.id,
        data: (firstByGtin.data() as Record<string, unknown> | undefined) ?? {},
      };
    }

    const byEan = await this.db
      .collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION)
      .where('ean', '==', gtin)
      .limit(1)
      .get();
    const firstByEan = byEan.docs[0];
    if (firstByEan) {
      return {
        id: firstByEan.id,
        data: (firstByEan.data() as Record<string, unknown> | undefined) ?? {},
      };
    }

    return null;
  }

  async upsertDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    await this.db
      .collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION)
      .doc(docId)
      .set(patch, { merge: true });
  }

  async listActiveTaxonomyNodes(): Promise<ParetoTaxonomyWhitelistNode[]> {
    const snap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).limit(1_500).get();
    const nodes: ParetoTaxonomyWhitelistNode[] = [];
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      if (data.active === false) continue;
      const ptk = typeof data.product_type_key === 'string' ? data.product_type_key.trim() : doc.id;
      const macro = typeof data.categoria_macro === 'string' ? data.categoria_macro.trim() : '';
      const sub = typeof data.subcategoria === 'string' ? data.subcategoria.trim() : '';
      const gen = typeof data.produto_generico === 'string' ? data.produto_generico.trim() : '';
      const loc =
        typeof data.onde_guardamos_efetivo === 'string' ? data.onde_guardamos_efetivo.trim() : '';
      if (!ptk || !macro || !sub || !gen) continue;
      nodes.push({
        product_type_key: ptk,
        categoria_macro: macro,
        subcategoria: sub,
        produto_generico: gen,
        product_type_label:
          typeof data.product_type_label === 'string' ? data.product_type_label.trim() : undefined,
        onde_guardamos_efetivo: loc || 'Despensa',
        default_basal_days:
          typeof data.default_basal_days === 'number' ? data.default_basal_days : undefined,
        active: true,
        mapped_store_categories:
          data.mapped_store_categories && typeof data.mapped_store_categories === 'object'
            ? (data.mapped_store_categories as Partial<Record<string, ReadonlyArray<string>>>)
            : null,
      });
    }
    return nodes;
  }
}

/**
 * Repositório em memória para testes unitários de whitelist taxonômica e isolamento do catálogo.
 */
export class InMemoryParetoCatalogRepository implements ParetoCatalogRepository {
  readonly docs = new Map<string, Record<string, unknown>>();
  readonly taxonomyNodes: ParetoTaxonomyWhitelistNode[];

  constructor(options?: {
    initialDocs?: Record<string, Record<string, unknown>>;
    taxonomyNodes?: ReadonlyArray<ParetoTaxonomyWhitelistNode>;
  }) {
    if (options?.initialDocs) {
      for (const [id, data] of Object.entries(options.initialDocs)) {
        this.docs.set(id, structuredClone(data));
      }
    }
    this.taxonomyNodes = [...(options?.taxonomyNodes ?? [])];
  }

  async findById(docId: string): Promise<ParetoCatalogDocRecord | null> {
    const data = this.docs.get(docId);
    return data ? { id: docId, data: structuredClone(data) } : null;
  }

  async findByGtin(gtin: string): Promise<ParetoCatalogDocRecord | null> {
    const direct = this.docs.get(sanitizeFirestoreDocId(gtin));
    if (direct) {
      return { id: sanitizeFirestoreDocId(gtin), data: structuredClone(direct) };
    }
    for (const [id, data] of this.docs.entries()) {
      if (data.gtin === gtin || data.ean === gtin) {
        return { id, data: structuredClone(data) };
      }
    }
    return null;
  }

  async upsertDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    const existing = this.docs.get(docId) ?? {};
    this.docs.set(docId, {
      ...structuredClone(existing),
      ...structuredClone(patch),
    });
  }

  async listActiveTaxonomyNodes(): Promise<ParetoTaxonomyWhitelistNode[]> {
    return this.taxonomyNodes.map((n) => ({ ...n }));
  }
}

/**
 * Lê o status consolidado do Pré-Aquecimento Pareto mesclando o checkpoint persistido
 * em `config/pareto_warmup_status` com o estado ao vivo do proxy (`RETAILER_PROXY_*`).
 */
export async function getParetoWarmupStatus(
  deps?: Pick<ParetoWarmupDeps, 'statusStore' | 'getProxyRuntimeConfig' | 'envSource' | 'nowFn'>,
): Promise<ParetoWarmupStatusDoc> {
  const statusStore = deps?.statusStore ?? new FirestoreParetoWarmupStatusStore();
  const nowFn = deps?.nowFn ?? (() => new Date());
  const now = nowFn();
  const proxyConfig = deps?.getProxyRuntimeConfig
    ? deps.getProxyRuntimeConfig()
    : getRetailerProxyRuntimeConfig(deps?.envSource);
  const activeNetworks = getActiveParetoNetworks({ envSource: deps?.envSource });

  const existing = await statusStore.getStatus();
  const target = clampTargetPerNetwork(existing?.target_per_network);
  return normalizeLoadedStatus(existing, target, proxyConfig, now, activeNetworks);
}

function getOrInitNetworkCursor(
  statusDoc: ParetoWarmupStatusDoc,
  slug: string,
): ParetoNetworkCursor {
  if (!statusDoc.network_cursors) {
    statusDoc.network_cursors = {};
  }
  const existing = statusDoc.network_cursors[slug];
  if (existing) return existing;
  const created: ParetoNetworkCursor = { department_index: 0, page: 1 };
  statusDoc.network_cursors[slug] = created;
  return created;
}

function isNetworkPending(
  statusDoc: ParetoWarmupStatusDoc,
  slug: string,
  allowedNetworks: ReadonlySet<string>,
): boolean {
  if (!allowedNetworks.has(slug)) return false;
  const progress = statusDoc.networks[slug];
  if (!progress) return false;
  if (progress.skus_collected >= progress.target) return false;
  const netCursor = getOrInitNetworkCursor(statusDoc, slug);
  return netCursor.department_index < PARETO_DEPARTMENTS.length;
}

/**
 * Seleciona a próxima rede pendente em modo round-robin (intercalando redes pendentes
 * a cada slice para preencher as redes ativas em paralelo).
 */
function pickNextRoundRobinNetworkIndex(params: {
  statusDoc: ParetoWarmupStatusDoc;
  startIndex: number;
  allowedNetworks: ReadonlySet<string>;
  activeNetworks: ReadonlyArray<ParetoNetworkSpec>;
}): number | null {
  const total = params.activeNetworks.length;
  if (total === 0) return null;
  const normalizedStart = ((Math.trunc(params.startIndex) % total) + total) % total;
  for (let offset = 0; offset < total; offset += 1) {
    const candidateIdx = (normalizedStart + offset) % total;
    const net = params.activeNetworks[candidateIdx];
    if (!net) continue;
    if (isNetworkPending(params.statusDoc, net.slug, params.allowedNetworks)) {
      return candidateIdx;
    }
  }
  return null;
}

/**
 * Avança o cursor interno de uma única rede após executar um slice e sincroniza
 * o cursor consolidado (`checkpoint.cursor` + `round_robin_index`) para a próxima rede pendente.
 */
function advanceNetworkCursorAndRoundRobin(params: {
  netIndex: number;
  slug: string;
  statusDoc: ParetoWarmupStatusDoc;
  allowedNetworks: ReadonlySet<string>;
  activeNetworks: ReadonlyArray<ParetoNetworkSpec>;
  advanceDepartment: boolean;
}): { completedAll: boolean } {
  const progress = params.statusDoc.networks[params.slug];
  const netCursor = getOrInitNetworkCursor(params.statusDoc, params.slug);

  if (progress && progress.skus_collected >= progress.target) {
    netCursor.department_index = PARETO_DEPARTMENTS.length;
    netCursor.page = 1;
  } else if (params.advanceDepartment || netCursor.page >= MAX_PARETO_PAGES_PER_DEPARTMENT) {
    netCursor.department_index = Math.min(
      PARETO_DEPARTMENTS.length,
      netCursor.department_index + 1,
    );
    netCursor.page = 1;
  } else {
    netCursor.page += 1;
  }

  const nextStart = (params.netIndex + 1) % Math.max(1, params.activeNetworks.length);
  const nextNetIndex = pickNextRoundRobinNetworkIndex({
    statusDoc: params.statusDoc,
    startIndex: nextStart,
    allowedNetworks: params.allowedNetworks,
    activeNetworks: params.activeNetworks,
  });

  if (nextNetIndex === null) {
    params.statusDoc.round_robin_index = 0;
    params.statusDoc.cursor = {
      network_index: params.activeNetworks.length,
      department_index: 0,
      page: 1,
    };
    return { completedAll: true };
  }

  const nextNet = params.activeNetworks[nextNetIndex];
  const nextCursor = nextNet
    ? getOrInitNetworkCursor(params.statusDoc, nextNet.slug)
    : { department_index: 0, page: 1 };

  params.statusDoc.round_robin_index = nextNetIndex;
  params.statusDoc.cursor = {
    network_index: nextNetIndex,
    department_index: Math.min(PARETO_DEPARTMENTS.length - 1, nextCursor.department_index),
    page: nextCursor.page,
  };
  return { completedAll: false };
}

/**
 * Executa um lote fatiado, round-robin e idempotente de Pré-Aquecimento Pareto (Top SKUs mais
 * vendidos das redes ativas registradas no `RETAIL_NETWORK_REGISTRY`).
 */
export async function runParetoWarmupBatch(
  options?: RunParetoWarmupBatchOptions,
  deps?: ParetoWarmupDeps,
): Promise<RunParetoWarmupBatchResult> {
  const statusStore = deps?.statusStore ?? new FirestoreParetoWarmupStatusStore();
  const catalogRepo = deps?.catalogRepo ?? new FirestoreParetoCatalogRepository();
  const skuIndexStore: StoreSkuIndexStore =
    deps?.skuIndexStore ??
    (deps?.catalogRepo ? new InMemoryStoreSkuIndexStore() : new FirestoreStoreSkuIndexStore());
  const marketCacheStore = deps?.marketCacheStore ?? new FirestoreMarketPriceCacheStore();
  const nowFn = deps?.nowFn ?? (() => new Date());
  const now = nowFn();
  const nowIso = now.toISOString();

  const readProxyConfig = (): RetailerProxyRuntimeSummary =>
    deps?.getProxyRuntimeConfig
      ? deps.getProxyRuntimeConfig()
      : getRetailerProxyRuntimeConfig(deps?.envSource);

  const initialProxyConfig = readProxyConfig();
  const existing = options?.reset === true ? null : await statusStore.getStatus();
  const targetPerNetwork = clampTargetPerNetwork(
    options?.targetPerNetwork ?? existing?.target_per_network,
  );
  const maxSlices = clampMaxSlices(options?.maxSlices);
  const pageSize = Math.max(
    10,
    Math.min(50, Math.trunc(options?.pageSize ?? DEFAULT_PARETO_PAGE_SIZE)),
  );
  const activeNetworks = getActiveParetoNetworks({
    envSource: deps?.envSource,
    selectedNetworks: options?.networks,
  });
  const activeNetworkSlugs = new Set(activeNetworks.map((n) => n.slug));
  const allowedNetworks = new Set<string>(
    options?.networks && options.networks.length > 0
      ? options.networks.filter((slug) => activeNetworkSlugs.has(slug))
      : activeNetworks.map((n) => n.slug),
  );

  let checkpoint = normalizeLoadedStatus(
    existing,
    targetPerNetwork,
    initialProxyConfig,
    now,
    activeNetworks,
  );

  // Se o ciclo anterior já estava concluído e não veio `reset: true`, reinicia automaticamente para novo ciclo limpo
  const initialNextNetIdx = pickNextRoundRobinNetworkIndex({
    statusDoc: checkpoint,
    startIndex: checkpoint.round_robin_index ?? checkpoint.cursor.network_index,
    allowedNetworks,
    activeNetworks,
  });

  if (checkpoint.status === 'completed' || (existing?.status === 'completed' && initialNextNetIdx === null)) {
    checkpoint = buildDefaultParetoWarmupStatus({
      targetPerNetwork,
      proxyConfig: initialProxyConfig,
      now,
      activeNetworks,
    });
    // Preserva contador diário do proxy no novo ciclo
    checkpoint.proxy_calls_today = Math.max(
      initialProxyConfig.daily_calls_today,
      existing && existing.proxy_calls_date === checkpoint.proxy_calls_date
        ? existing.proxy_calls_today
        : 0,
    );
  }

  const firstPendingNetIdx = pickNextRoundRobinNetworkIndex({
    statusDoc: checkpoint,
    startIndex: checkpoint.round_robin_index ?? checkpoint.cursor.network_index,
    allowedNetworks,
    activeNetworks,
  });

  checkpoint.status = 'running';
  checkpoint.cycle_started_at = checkpoint.cycle_started_at ?? nowIso;
  checkpoint.last_job_id = options?.jobId ?? checkpoint.last_job_id;
  checkpoint.last_paused_reason = null;
  checkpoint.updated_at = nowIso;

  const isQuotaExhausted = (): boolean => {
    const liveProxy = readProxyConfig();
    checkpoint.proxy_daily_cap = liveProxy.daily_cap;
    checkpoint.proxy_mode = liveProxy.mode;
    checkpoint.proxy_configured = liveProxy.configured;
    checkpoint.proxy_calls_today = Math.max(
      checkpoint.proxy_calls_today,
      liveProxy.daily_calls_today,
    );
    if (liveProxy.daily_cap <= 0) return true;
    return checkpoint.proxy_calls_today >= liveProxy.daily_cap;
  };

  if (firstPendingNetIdx === null) {
    checkpoint.status = 'completed';
    checkpoint.cycle_completed_at = nowIso;
    checkpoint.last_run_at = nowIso;
    checkpoint.cursor = {
      network_index: activeNetworks.length,
      department_index: 0,
      page: 1,
    };
    checkpoint = recomputeTotals(checkpoint, activeNetworks);
    await statusStore.saveStatus(checkpoint);
    return {
      ok: true,
      status: 'completed',
      slices_executed: 0,
      skus_collected_in_batch: 0,
      new_eans_added_in_batch: 0,
      store_sku_indexed_in_batch: 0,
      offers_cached_in_batch: 0,
      classified_by_ai_in_batch: 0,
      skipped_no_gtin_pending_store_sku_index: 0,
      stopped_reason: 'all_targets_met',
      has_more: false,
      proxy_calls_today: checkpoint.proxy_calls_today,
      proxy_daily_cap: checkpoint.proxy_daily_cap,
      slices: [],
      checkpoint,
    };
  }

  // Sincroniza cursor inicial na primeira rede pendente do round-robin
  const firstPendingNet = activeNetworks[firstPendingNetIdx];
  if (firstPendingNet) {
    const firstNetCursor = getOrInitNetworkCursor(checkpoint, firstPendingNet.slug);
    checkpoint.round_robin_index = firstPendingNetIdx;
    checkpoint.cursor = {
      network_index: firstPendingNetIdx,
      department_index: Math.min(PARETO_DEPARTMENTS.length - 1, firstNetCursor.department_index),
      page: firstNetCursor.page,
    };
  }

  // Checagem preventiva da trava rígida RETAILER_PROXY_DAILY_MAX_CALLS ANTES de qualquer chamada externa
  if (isQuotaExhausted()) {
    checkpoint.status = 'paused_quota';
    checkpoint.last_paused_reason = `Limite diário RETAILER_PROXY_DAILY_MAX_CALLS atingido (${checkpoint.proxy_calls_today}/${checkpoint.proxy_daily_cap}).`;
    checkpoint.last_run_at = nowIso;
    checkpoint.updated_at = nowIso;
    checkpoint = recomputeTotals(checkpoint, activeNetworks);
    await statusStore.saveStatus(checkpoint);
    return {
      ok: true,
      status: 'paused_quota',
      slices_executed: 0,
      skus_collected_in_batch: 0,
      new_eans_added_in_batch: 0,
      store_sku_indexed_in_batch: 0,
      offers_cached_in_batch: 0,
      classified_by_ai_in_batch: 0,
      skipped_no_gtin_pending_store_sku_index: 0,
      stopped_reason: 'proxy_daily_cap_reached',
      has_more: true,
      proxy_calls_today: checkpoint.proxy_calls_today,
      proxy_daily_cap: checkpoint.proxy_daily_cap,
      slices: [],
      checkpoint,
    };
  }

  // Carrega taxonomia ativa 1 vez por lote para mapeamento determinístico de `store_category_path`
  // via `product_taxonomy.mapped_store_categories` (zero chamadas de IA em lote)
  const activeTaxonomyNodes = await catalogRepo.listActiveTaxonomyNodes();
  const taxonomyMatcher = buildStoreCategoryTaxonomyMatcher(activeTaxonomyNodes);
  const layer1And2Resolver: StoreSkuLayer1And2Resolver | null =
    deps?.layer1And2Resolver !== undefined
      ? deps.layer1And2Resolver
      : !deps?.catalogRepo
        ? await loadFirestoreStoreSkuLayer1And2Resolver().catch(() => null)
        : null;

  const sliceReports: ParetoSliceExecutionReport[] = [];
  let batchSkusCollected = 0;
  let batchNewEansAdded = 0;
  let batchStoreSkuIndexed = 0;
  let batchOffersCached = 0;
  const batchClassifiedByAi = 0;
  const batchSkippedNoGtin = 0;
  let stoppedReason: RunParetoWarmupBatchResult['stopped_reason'] = 'batch_slice_limit';

  for (let sliceIdx = 0; sliceIdx < maxSlices; sliceIdx += 1) {
    if (isQuotaExhausted()) {
      stoppedReason = 'proxy_daily_cap_reached';
      break;
    }

    const activeNetIdx = pickNextRoundRobinNetworkIndex({
      statusDoc: checkpoint,
      startIndex: checkpoint.round_robin_index ?? checkpoint.cursor.network_index,
      allowedNetworks,
      activeNetworks,
    });
    if (activeNetIdx === null) {
      stoppedReason = 'completed';
      break;
    }

    const netMeta = activeNetworks[activeNetIdx];
    if (!netMeta) {
      stoppedReason = 'completed';
      break;
    }

    const netCursor = getOrInitNetworkCursor(checkpoint, netMeta.slug);
    const department = PARETO_DEPARTMENTS[netCursor.department_index];
    if (!department) {
      const advanced = advanceNetworkCursorAndRoundRobin({
        netIndex: activeNetIdx,
        slug: netMeta.slug,
        statusDoc: checkpoint,
        allowedNetworks,
        activeNetworks,
        advanceDepartment: true,
      });
      if (advanced.completedAll) {
        stoppedReason = 'completed';
        break;
      }
      continue;
    }

    const page = netCursor.page;
    const netProgress: ParetoNetworkProgress =
      checkpoint.networks[netMeta.slug] ??
      (checkpoint.networks[netMeta.slug] = {
        rede_slug: netMeta.slug,
        rede_nome: netMeta.label,
        skus_collected: 0,
        target: checkpoint.target_per_network,
        new_eans_added: 0,
        store_sku_indexed: 0,
        offers_cached: 0,
        classified_by_ai: 0,
        skipped_no_gtin_pending_store_sku_index: 0,
        departments_completed: [],
        last_department_slug: null,
        last_error: null,
        last_run_at: null,
      });
    const remainingTargetForNet = Math.max(0, netProgress.target - netProgress.skus_collected);

    if (remainingTargetForNet <= 0) {
      const advanced = advanceNetworkCursorAndRoundRobin({
        netIndex: activeNetIdx,
        slug: netMeta.slug,
        statusDoc: checkpoint,
        allowedNetworks,
        activeNetworks,
        advanceDepartment: true,
      });
      if (advanced.completedAll) {
        stoppedReason = 'completed';
        break;
      }
      continue;
    }

    const requests = buildParetoSliceRequests({
      redeSlug: netMeta.slug,
      department,
      page,
      pageSize,
    });

    let fetchedSkus: ParetoCollectedSku[] = [];
    let sliceUsedProxy = false;
    let sliceError: string | null = null;
    let sliceStoppedForQuota = false;

    for (const reqSpec of requests) {
      if (isQuotaExhausted()) {
        sliceStoppedForQuota = true;
        break;
      }

      const fetchRes = await resilientRetailFetch({
        provider: netMeta.slug as ResilientHttpProviderId,
        url: reqSpec.url,
        method: reqSpec.method,
        ...(reqSpec.body !== undefined ? { body: reqSpec.body } : {}),
        ...(reqSpec.extraHeaders ? { extraHeaders: reqSpec.extraHeaders } : {}),
        acceptKind: 'json',
        timeoutMs: PARETO_FETCH_TIMEOUT_MS,
        validateUrl: assertAllowedRetailerEndpointUrl,
        circuitBreakerEnabled: !deps?.fetchFn,
        fetchFn: deps?.fetchFn,
        envSource: deps?.envSource,
      });

      if (fetchRes.usedProxy) {
        sliceUsedProxy = true;
        checkpoint.proxy_calls_today = Math.max(
          checkpoint.proxy_calls_today + 1,
          readProxyConfig().daily_calls_today,
        );
      }

      recordExternalApiCall({
        provider: netMeta.slug as ExternalApiProviderId,
        operation: `pareto_warmup_${department.slug}`,
        ok: fetchRes.ok,
        httpStatus: fetchRes.status,
        latencyMs: fetchRes.latencyMs,
        errorCode: fetchRes.errorCode,
        errorMessage: fetchRes.errorMessage,
        wafBlockKind: fetchRes.wafBlockKind,
        circuitBreakerSkipped: fetchRes.circuitBreakerSkipped,
        usedProxy: fetchRes.usedProxy,
      });

      if (!fetchRes.ok) {
        sliceError = fetchRes.errorMessage ?? `HTTP ${fetchRes.status ?? 'erro'}`;
        if (isQuotaExhausted()) {
          sliceStoppedForQuota = true;
          break;
        }
        continue;
      }

      let body: unknown = null;
      try {
        body = fetchRes.text ? JSON.parse(fetchRes.text) : null;
      } catch {
        body = null;
      }

      const parsed = parseParetoRetailerPayload({
        redeSlug: netMeta.slug,
        departmentSlug: department.slug,
        body,
      });

      if (parsed.length > 0) {
        if (reqSpec.mergeIntoSlice) {
          fetchedSkus.push(...parsed);
          sliceError = null;
        } else {
          fetchedSkus = parsed;
          sliceError = null;
          break;
        }
      }
    }

    if (sliceStoppedForQuota && fetchedSkus.length === 0) {
      sliceReports.push({
        rede_slug: netMeta.slug,
        department_slug: department.slug,
        page,
        fetched_count: 0,
        unique_added: 0,
        new_eans_added: 0,
        store_sku_indexed: 0,
        offers_cached: 0,
        classified_by_ai: 0,
        skipped_no_gtin_pending_store_sku_index: 0,
        used_proxy: sliceUsedProxy,
        stopped_for_quota: true,
        error: sliceError,
      });
      stoppedReason = 'proxy_daily_cap_reached';
      break;
    }

    const seenSet = new Set<string>(checkpoint.seen_sku_keys_by_network[netMeta.slug] ?? []);
    const selectedSkus: Array<{ sku: ParetoCollectedSku; categoryRank: number }> = [];
    const paretoPageRankOffset = (Math.max(1, page) - 1) * Math.max(1, pageSize);
    const stMarcheCatRankCounter = new Map<string, number>();

    for (let rawIdx = 0; rawIdx < fetchedSkus.length; rawIdx += 1) {
      const sku = fetchedSkus[rawIdx]!;
      let categoryRank: number;
      if (sku.rede_slug === 'stmarche') {
        const catKey = (sku.store_category_path ?? '__sem_categoria__')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .replace(/\s+/g, ' ')
          .trim() || '__sem_categoria__';
        categoryRank = (stMarcheCatRankCounter.get(catKey) ?? 0) + 1;
        stMarcheCatRankCounter.set(catKey, categoryRank);
      } else {
        categoryRank = paretoPageRankOffset + rawIdx + 1;
      }
      if (selectedSkus.length >= remainingTargetForNet) break;
      const dedupKey = buildSkuDedupKey(sku);
      if (seenSet.has(dedupKey)) continue;
      seenSet.add(dedupKey);
      selectedSkus.push({ sku, categoryRank });
    }

    const sliceNowIso = nowFn().toISOString();
    let sliceNewEans = 0;
    let sliceStoreSkuIndexed = 0;
    const sliceClassified = 0;
    const sliceSkippedNoGtin = 0;
    const resolvedPtkBySkuKey = new Map<string, string>();
    const skuIndexRecordsToUpsert: StoreSkuIndexRecord[] = [];

    // 1) Upsert determinístico e unificado em `store_sku_index` (`${network}__${store_sku_id}`)
    //    para TODOS os SKUs coletados (com ou sem EAN, nas 4 redes incluindo St. Marche),
    //    SEM gravar em `global_products_catalog` e SEM chamar Gemini em lote.
    for (const { sku, categoryRank } of selectedSkus) {
      const storeSkuId =
        sku.sku?.trim() ||
        sku.product_id?.trim() ||
        sku.gtin ||
        slugifyCompact(sku.name);
      const skuNetworkSlug = sku.rede_slug as StoreSkuIndexNetworkSlug;
      const l123Resolution =
        typeof layer1And2Resolver?.resolveAll3Layers === 'function'
          ? layer1And2Resolver.resolveAll3Layers({
              network: skuNetworkSlug,
              gtin: sku.gtin,
              store_product_name: sku.name,
              brand: sku.brand ?? null,
              measurement_unit: sku.measurement_unit ?? null,
              unit_multiplier: sku.unit_multiplier ?? null,
              store_category_path: sku.store_category_path,
            })
          : layer1And2Resolver?.resolveLayers1And2({
              network: skuNetworkSlug,
              gtin: sku.gtin,
              store_category_path: sku.store_category_path,
            });
      const fallbackTaxonomyKey = l123Resolution
        ? null
        : resolveMappedProductTypeKeyFromTaxonomy(
            skuNetworkSlug,
            sku.store_category_path,
            taxonomyMatcher,
          );
      const mappedProductTypeKey =
        l123Resolution?.mapped_product_type_key ?? fallbackTaxonomyKey ?? null;
      const mappingSource =
        l123Resolution?.mapping_source ?? (fallbackTaxonomyKey ? 'category_tree' : undefined);

      const normalizedRecord = normalizeStoreSkuIndexRecord(
        {
          network: sku.rede_slug,
          store_sku_id: storeSkuId,
          product_id: sku.product_id ?? null,
          gtin: sku.gtin,
          ...(sku.raw_ean !== undefined ? { raw_ean: sku.raw_ean } : {}),
          ...(typeof sku.is_internal_weighable_ean === 'boolean'
            ? { is_internal_weighable_ean: sku.is_internal_weighable_ean }
            : {}),
          store_product_name: sku.name,
          brand: sku.brand ?? null,
          store_category_path: sku.store_category_path,
          measurement_unit: sku.measurement_unit ?? null,
          unit_multiplier: sku.unit_multiplier ?? null,
          price: sku.effective_price,
          regular_price: sku.regular_price,
          in_stock: sku.available,
          image_url: sku.image_url,
          product_url: sku.source_url,
          category_rank: categoryRank,
          mapped_product_type_key: mappedProductTypeKey,
          ...(mappingSource ? { mapping_source: mappingSource } : {}),
          updated_at: sliceNowIso,
        },
        {
          taxonomyMatcher,
          nowIso: sliceNowIso,
        },
      );

      if (!normalizedRecord) continue;
      skuIndexRecordsToUpsert.push(normalizedRecord);
      if (normalizedRecord.gtin) {
        sliceNewEans += 1;
      }
      if (normalizedRecord.mapped_product_type_key) {
        resolvedPtkBySkuKey.set(buildSkuDedupKey(sku), normalizedRecord.mapped_product_type_key);
      }
    }

    if (skuIndexRecordsToUpsert.length > 0) {
      sliceStoreSkuIndexed = await skuIndexStore.upsertSkuRecordsBatch(skuIndexRecordsToUpsert);
    }

    // Fase 5B: escrita legada em `market_price_cache` removida; `store_sku_index` é a fonte única das 4 redes.
    const sliceOffersCached = 0;

    // Atualiza estatísticas da rede no checkpoint
    netProgress.skus_collected += selectedSkus.length;
    netProgress.new_eans_added += sliceNewEans;
    netProgress.store_sku_indexed = (netProgress.store_sku_indexed ?? 0) + sliceStoreSkuIndexed;
    netProgress.offers_cached += sliceOffersCached;
    netProgress.classified_by_ai += sliceClassified;
    netProgress.skipped_no_gtin_pending_store_sku_index =
      (netProgress.skipped_no_gtin_pending_store_sku_index ?? 0) + sliceSkippedNoGtin;
    netProgress.last_department_slug = department.slug;
    netProgress.last_error = sliceError;
    netProgress.last_run_at = sliceNowIso;

    const shouldAdvanceDepartment =
      fetchedSkus.length < Math.max(5, Math.floor(pageSize * 0.5)) ||
      selectedSkus.length === 0 ||
      page >= MAX_PARETO_PAGES_PER_DEPARTMENT;

    if (shouldAdvanceDepartment && !netProgress.departments_completed.includes(department.slug)) {
      netProgress.departments_completed.push(department.slug);
    }

    checkpoint.seen_sku_keys_by_network[netMeta.slug] = Array.from(seenSet).slice(
      0,
      MAX_PARETO_TARGET_PER_NETWORK * 2,
    );

    const advanced = advanceNetworkCursorAndRoundRobin({
      netIndex: activeNetIdx,
      slug: netMeta.slug,
      statusDoc: checkpoint,
      allowedNetworks,
      activeNetworks,
      advanceDepartment: shouldAdvanceDepartment,
    });

    batchSkusCollected += selectedSkus.length;
    batchNewEansAdded += sliceNewEans;
    batchStoreSkuIndexed += sliceStoreSkuIndexed;
    batchOffersCached += sliceOffersCached;

    const quotaReachedAfterSlice = isQuotaExhausted();
    sliceReports.push({
      rede_slug: netMeta.slug,
      department_slug: department.slug,
      page,
      fetched_count: fetchedSkus.length,
      unique_added: selectedSkus.length,
      new_eans_added: sliceNewEans,
      store_sku_indexed: sliceStoreSkuIndexed,
      offers_cached: sliceOffersCached,
      classified_by_ai: sliceClassified,
      skipped_no_gtin_pending_store_sku_index: sliceSkippedNoGtin,
      used_proxy: sliceUsedProxy,
      stopped_for_quota: quotaReachedAfterSlice,
      error: sliceError,
    });

    if (advanced.completedAll) {
      stoppedReason = 'completed';
      break;
    }
    if (quotaReachedAfterSlice) {
      stoppedReason = 'proxy_daily_cap_reached';
      break;
    }
  }

  const finishedIso = nowFn().toISOString();
  const hasMore =
    stoppedReason !== 'completed' &&
    pickNextRoundRobinNetworkIndex({
      statusDoc: checkpoint,
      startIndex: checkpoint.round_robin_index ?? 0,
      allowedNetworks,
      activeNetworks,
    }) !== null;

  if (!hasMore) {
    checkpoint.status = 'completed';
    checkpoint.cycle_completed_at = finishedIso;
    checkpoint.last_paused_reason = null;
  } else if (stoppedReason === 'proxy_daily_cap_reached') {
    checkpoint.status = 'paused_quota';
    checkpoint.last_paused_reason = `Limite diário RETAILER_PROXY_DAILY_MAX_CALLS atingido (${checkpoint.proxy_calls_today}/${checkpoint.proxy_daily_cap}). Retomada automática a partir do checkpoint.`;
  } else {
    checkpoint.status = 'idle';
    checkpoint.last_paused_reason = null;
  }

  checkpoint.last_run_at = finishedIso;
  checkpoint.updated_at = finishedIso;
  checkpoint = recomputeTotals(checkpoint, activeNetworks);

  await statusStore.saveStatus(checkpoint);

  return {
    ok: true,
    status: checkpoint.status,
    slices_executed: sliceReports.length,
    skus_collected_in_batch: batchSkusCollected,
    new_eans_added_in_batch: batchNewEansAdded,
    store_sku_indexed_in_batch: batchStoreSkuIndexed,
    offers_cached_in_batch: batchOffersCached,
    classified_by_ai_in_batch: batchClassifiedByAi,
    skipped_no_gtin_pending_store_sku_index: batchSkippedNoGtin,
    stopped_reason: stoppedReason,
    has_more: hasMore,
    proxy_calls_today: checkpoint.proxy_calls_today,
    proxy_daily_cap: checkpoint.proxy_daily_cap,
    slices: sliceReports,
    checkpoint,
  };
}
