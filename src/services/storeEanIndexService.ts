import type { DocumentReference, Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  buildStoreSkuIndexDocId as buildRegionalStoreSkuIndexDocId,
  getActiveNetworks,
  getRegisteredNetworkSlugs,
  getRetailNetworkMetadata,
  normalizeOptionalRetailNetworkSlug,
  normalizeStoreRegionKey,
  OBA_HORTIFRUTI_NETWORK_METADATA,
  RETAIL_NETWORK_REGISTRY,
  type RetailNetworkPlatform,
} from '../config/retailNetworks.ts';
import {
  isValidCanonicalProductTypeKey,
  OBSOLETE_TAXONOMY_KEYS,
} from '../engines/canonicalTaxonomy.ts';
import {
  extractDeterministicOriginCountry,
  normalizeOriginCountry,
  normalizePriceTier,
  normalizeQualityScore,
  normalizeQualityScoreSource,
  type ProductPriceTier,
} from '../engines/globalCatalogSchema.ts';
import { stripDiacritics, validateGs1Gtin } from '../engines/ingestion.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import { extractValidIndustrializedGtin } from './eanOracleCascadeService.ts';
import { invalidateDiscoveryGraphCaches } from './discoveryGraphService.ts';
import { invalidateQuoteCandidatesCache } from './quoteTaxonomyCandidatesService.ts';
import {
  BATCH_HUMAN_MAX_JITTER_MS,
  BATCH_HUMAN_MIN_JITTER_MS,
  buildCleanBrowserHeaders,
  formatNetworkErrorDetails,
  isWafBackoffHttpStatus,
  sanitizeUrlForDiagnostics,
  waitHumanJitter,
} from './retailHttpClient.ts';
import {
  assertAllowedRetailerEndpointUrl,
  type FetchLike,
  type KnownNetworkSlug,
} from './storeCategoryTreeService.ts';
import { PRODUCT_TAXONOMY_COLLECTION } from './taxonomyCommercialEnricher.ts';
import { TAXONOMY_285_DEACTIVATED_KEY_SET } from './taxonomyMigration285Service.ts';

export const STORE_SKU_INDEX_COLLECTION = 'store_sku_index';
export const STORE_EAN_INDEX_STATUS_COLLECTION = 'config';
export const STORE_EAN_INDEX_STATUS_DOC_ID = 'store_ean_index_status';

/**
 * Redes legadas indexadas por EAN em `store_ean_index`.
 * Mantida para compatibilidade temporária de leitura onde o Mobile ainda faz lookup legado.
 */
export const STORE_EAN_INDEXED_NETWORKS = [
  'mambo',
  'naturaldaterra',
  'paodeacucar',
] as const;

export type StoreEanIndexedNetworkSlug = (typeof STORE_EAN_INDEXED_NETWORKS)[number];

/**
 * As 4 redes oficiais ativas por padrão no índice unificado `store_sku_index`
 * com chave determinística `${network}__${store_sku_id}`.
 */
export const STORE_SKU_INDEXED_NETWORKS = [
  'mambo',
  'naturaldaterra',
  'paodeacucar',
  'stmarche',
] as const;

/**
 * Conjunto completo de redes suportadas pelo schema `store_sku_index`
 * (inclui `oba` atrás da flag `ENABLE_OBA_HORTIFRUTI`).
 */
export const ALL_STORE_SKU_INDEX_NETWORKS = [
  'mambo',
  'naturaldaterra',
  'paodeacucar',
  'stmarche',
  'oba',
] as const;

export type StoreSkuIndexNetworkSlug = string;

/** Limite rígido da janela de busca por query na API pública VTEX (`_to <= 2499`, máx. 2.500 itens) */
export const VTEX_MAX_SEARCH_WINDOW_ITEMS = 2500;
export const VTEX_DEFAULT_PAGE_SIZE = 50;
export const GPA_DEFAULT_PAGE_SIZE = 100;
export const DEFAULT_GPA_DEPARTMENT_PAGES = 20;
export const DEFAULT_BATCH_MIN_JITTER_MS = BATCH_HUMAN_MIN_JITTER_MS;
export const DEFAULT_BATCH_MAX_JITTER_MS = BATCH_HUMAN_MAX_JITTER_MS;
export const SHOPIFY_PRODUCTS_MAX_LIMIT = 250;
export const FIRESTORE_WRITE_BATCH_CHUNK = 400;
export const NIGHTLY_SLICE_MAX_PAGES = 18;
export const NIGHTLY_SLICE_MAX_PAGES_VTEX = 36;
export const MAX_NIGHTLY_FAILED_ATTEMPTS_PER_NETWORK = 3;
/** TTL de frescor para higienização de estoque (48h alinhado ao ciclo de atualização) */
export const STALE_STOCK_TTL_HOURS = 48;
/** Intervalo mínimo entre rodadas incrementais de higienização de estoque por rede (mesmo sem ciclo completo) */
export const STALE_STOCK_HYGIENE_INTERVAL_HOURS = 12;

export interface SpCatalogHubConfig {
  network: StoreSkuIndexNetworkSlug;
  cep: string;
  storeId?: number;
  sellerId?: string;
  salesChannel?: string;
  regionId?: string;
  hubName?: string;
  hubId?: string;
}

/**
 * Hubs padrão de São Paulo capital usados na varredura noturna fatiada de catálogo,
 * preço e estoque (`store_sku_index`).
 */
export const SP_DEFAULT_CATALOG_HUBS: Readonly<
  Record<StoreSkuIndexNetworkSlug, SpCatalogHubConfig>
> = {
  paodeacucar: {
    network: 'paodeacucar',
    cep: '04101-000',
    storeId: 461,
  },
  mambo: {
    network: 'mambo',
    cep: '04538-133',
    sellerId: 'mambodelivery204',
  },
  naturaldaterra: {
    network: 'naturaldaterra',
    cep: '04538-133',
    sellerId: 'hortifrutibruruguaihf',
  },
  stmarche: {
    network: 'stmarche',
    cep: '04538-133',
    hubName: 'Pavão',
    hubId: '66677604431',
  },
  oba: {
    network: 'oba',
    cep: OBA_HORTIFRUTI_NETWORK_METADATA.spRegion.cep,
    sellerId: OBA_HORTIFRUTI_NETWORK_METADATA.spRegion.defaultSellerId ?? '1',
    salesChannel: OBA_HORTIFRUTI_NETWORK_METADATA.spRegion.salesChannel ?? '1',
    regionId: OBA_HORTIFRUTI_NETWORK_METADATA.spRegion.spRegionId,
    hubName: 'Loja Itaim Bibi 2',
  },
};

export const NIGHTLY_CATALOG_ROTATION_ORDER: ReadonlyArray<StoreSkuIndexNetworkSlug> = [
  'paodeacucar',
  'mambo',
  'naturaldaterra',
  'stmarche',
];

export function resolveSpCatalogHubConfig(network: string): SpCatalogHubConfig {
  const canonical = normalizeOptionalRetailNetworkSlug(network) ?? network.trim().toLowerCase();
  const staticHub = SP_DEFAULT_CATALOG_HUBS[canonical];
  if (staticHub) return staticHub;
  const meta = getRetailNetworkMetadata(canonical);
  if (meta) {
    return {
      network: meta.slug,
      cep: meta.spRegion.cep,
      ...(meta.spRegion.storeId !== undefined ? { storeId: meta.spRegion.storeId } : {}),
      ...(meta.spRegion.spBranchSellerId || meta.spRegion.defaultSellerId
        ? { sellerId: meta.spRegion.spBranchSellerId ?? meta.spRegion.defaultSellerId }
        : {}),
      ...(meta.spRegion.salesChannel ? { salesChannel: meta.spRegion.salesChannel } : {}),
      ...(meta.spRegion.spRegionId ? { regionId: meta.spRegion.spRegionId } : {}),
      ...(meta.spRegion.hubName ? { hubName: meta.spRegion.hubName } : {}),
      ...(meta.spRegion.hubId ? { hubId: meta.spRegion.hubId } : {}),
    };
  }
  return { network: canonical, cep: '04538-133' };
}

export function resolveStoreNetworkPlatform(network: string): RetailNetworkPlatform | null {
  return getRetailNetworkMetadata(network)?.platform ?? null;
}

export function getActiveStoreSkuIndexNetworks(
  envSource?: NodeJS.ProcessEnv,
): StoreSkuIndexNetworkSlug[] {
  const activeSlugs = getActiveNetworks({ envSource }).map((net) => net.slug);
  const canonicalOrder = new Map<string, number>(
    STORE_SKU_INDEXED_NETWORKS.map((slug, idx) => [slug, idx]),
  );
  return [...activeSlugs].sort((a, b) => {
    const idxA = canonicalOrder.get(a) ?? Number.MAX_SAFE_INTEGER;
    const idxB = canonicalOrder.get(b) ?? Number.MAX_SAFE_INTEGER;
    if (idxA !== idxB) return idxA - idxB;
    return a.localeCompare(b);
  });
}

export function getActiveNightlyCatalogRotationOrder(
  envSource?: NodeJS.ProcessEnv,
): StoreSkuIndexNetworkSlug[] {
  const activeSlugs = getActiveNetworks({ envSource }).map((net) => net.slug);
  const preferredOrder = new Map<string, number>(
    NIGHTLY_CATALOG_ROTATION_ORDER.map((slug, idx) => [slug, idx]),
  );
  return [...activeSlugs].sort((a, b) => {
    const idxA = preferredOrder.get(a) ?? Number.MAX_SAFE_INTEGER;
    const idxB = preferredOrder.get(b) ?? Number.MAX_SAFE_INTEGER;
    if (idxA !== idxB) return idxA - idxB;
    return a.localeCompare(b);
  });
}

export const GPA_SUPERMARKET_DEPARTMENTS: ReadonlyArray<string> = [
  'alimentos',
  'bebidas',
  'limpeza',
  'descartaveis',
  'perfumaria',
  'bebe-e-crianca',
  'petshop',
  'bazar',
];

/**
 * Documento legado gravado em `store_ean_index` (`${network}__${ean}`), mantido apenas para
 * compatibilidade temporária de leitura.
 */
export interface StoreEanIndexRecord {
  ean: string;
  network: StoreEanIndexedNetworkSlug;
  store_sku_id: string;
  product_id: string;
  store_product_name: string;
  updated_at: string;
}

/**
 * Documento canônico unificado gravado em `store_sku_index` (`${network}__${store_sku_id}`),
 * cobrindo as 4 redes (`mambo`, `naturaldaterra`, `paodeacucar`, `stmarche`), zero IA.
 */
export interface StoreSkuIndexRecord {
  network: StoreSkuIndexNetworkSlug;
  store_sku_id: string;
  /** Chave regional/hub opcional (ex.: CEP/hub) para preparo multi-região sem quebrar `${network}__${store_sku_id}` */
  region_key?: string | null;
  product_id: string | null;
  gtin: string | null;
  /** EAN bruto recebido do conector (ex.: código interno de balança de 7 dígitos no Oba) */
  raw_ean?: string | null;
  /** Indica SKU pesável com código interno de balança (sem GTIN comercial GS1) */
  is_internal_weighable_ean?: boolean;
  store_product_name: string;
  store_category_path: string | null;
  measurement_unit: string | null;
  unit_multiplier: number | null;
  /** Menor preço aberto ao público sem clube (`promo_price ?? regular_price`) */
  price: number | null;
  /** Preço cheio / "de" (`>= price`) */
  regular_price?: number | null;
  /** Preço promocional aberto ao público estritamente `< regular_price`, ou `null` */
  promo_price?: number | null;
  /** Preço público de clube/fidelidade (ex.: Cliente Mais) estritamente `< price`, ou `null` */
  loyalty_price?: number | null;
  in_stock: boolean;
  image_url: string | null;
  product_url: string | null;
  brand?: string | null;
  mapped_product_type_key: string | null;
  mapping_source?: 'catalog_gtin' | 'category_tree' | 'taxonomy_deterministic' | null;
  manual_override?: boolean;
  price_tier?: ProductPriceTier | null;
  quality_score?: number | null;
  quality_score_source?: string | null;
  origin_country?: string | null;
  category_rank?: number | null;
  updated_at: string;
  last_seen_at?: string;
  stale_marked_at?: string | null;
}

export const STORE_SKU_SKIP_WRITE_TTL_MS = 12 * 60 * 60 * 1000;
const STALE_STOCK_HYGIENE_MAX_DOCS_PER_RUN = 2_000;
const NIGHTLY_CLOSURE_BACKFILL_MAX_DOCS = 2_000;
const MANUAL_OVERRIDE_CACHE_TTL_MS = 10 * 60 * 1000;
const NETWORK_GTIN_MAP_CACHE_TTL_MS = 30 * 60 * 1000;

export interface StoreSkuUpsertBatchStats {
  total: number;
  created: number;
  updated: number;
  skipped?: number;
}

export interface StaleStockHygieneResult {
  network: StoreSkuIndexNetworkSlug;
  stale_before_iso: string;
  scanned: number;
  marked_out_of_stock: number;
  already_out_of_stock: number;
}

export interface TaxonomyCategoryMappingNode {
  product_type_key: string;
  active?: boolean;
  mapped_store_categories?: Partial<Record<string, ReadonlyArray<string>>> | null;
}

export interface StoreCategoryTaxonomyMatcher {
  readonly exactByNetPath: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly entriesByNetwork: ReadonlyMap<
    StoreSkuIndexNetworkSlug,
    ReadonlyArray<{ normalizedPath: string; productTypeKey: string }>
  >;
}

export interface StoreSkuUpsertOptions {
  activeTaxonomyKeys?: ReadonlySet<string> | null;
  /**
   * Conjunto pré-carregado de docIds com `manual_override === true` na rede.
   * Quando informado, evita `db.getAll` prévio em lotes que não intersectam nenhum override manual.
   */
  manualOverrideDocIds?: ReadonlySet<string> | null;
  /**
   * Quando true (sem `manualOverrideDocIds` intersectando o lote), omite `db.getAll` prévio
   * e grava com `{ merge: true }` preservando mapeamentos existentes quando o payload chega sem PTK.
   */
  skipPreReadWithoutManualOverride?: boolean;
}

/**
 * Determina se um SKU existente em `store_sku_index` pode ter seu `mapped_product_type_key`
 * atualizado durante o sync:
 * - Nunca sobrescreve quando `manual_override === true`;
 * - Permite preencher quando estava vazio;
 * - Permite atualizar quando a chave anterior está obsoleta/desativada ou ausente do conjunto
 *   ativo de `product_taxonomy`.
 */
export function shouldReplaceExistingMappedTaxonomyKey(params: {
  existingKey: string | null | undefined;
  manualOverride: boolean;
  incomingKey: string | null | undefined;
  activeTaxonomyKeys?: ReadonlySet<string> | null;
}): boolean {
  if (params.manualOverride) return false;
  const incoming = typeof params.incomingKey === 'string' ? params.incomingKey.trim().toLowerCase() : '';
  if (!incoming) return false;

  const existing = typeof params.existingKey === 'string' ? params.existingKey.trim().toLowerCase() : '';
  if (!existing) return true;
  if (existing === incoming) return false;

  if (OBSOLETE_TAXONOMY_KEYS.has(existing) || TAXONOMY_285_DEACTIVATED_KEY_SET.has(existing)) {
    return true;
  }
  if (
    params.activeTaxonomyKeys &&
    params.activeTaxonomyKeys.size > 0 &&
    !params.activeTaxonomyKeys.has(existing)
  ) {
    return true;
  }
  return false;
}

function normalizeComparableNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value * 10_000) / 10_000;
}

function normalizeComparableString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeComparableLowerString(value: unknown): string | null {
  const s = normalizeComparableString(value);
  return s ? s.toLowerCase() : null;
}

/**
 * Decide se a gravação de um SKU existente em `store_sku_index` deve ser pulada (no-op)
 * na coleta diária para economizar gravações no Firestore:
 * - Pula apenas quando TODOS os campos comerciais relevantes permanecem idênticos
 *   (`price`, `regular_price`, `promo_price`, `loyalty_price`, `in_stock`, `store_product_name`,
 *   `image_url`, `category_rank`, `gtin`, `mapped_product_type_key`)
 *   E o `last_seen_at` atual do documento tem menos de 12h (alinhado ao corte de frescor de 36h).
 */
export function shouldSkipRedundantStoreSkuWrite(params: {
  existingData: Record<string, unknown> | null | undefined;
  incomingRecord: Record<string, unknown>;
  /** Chave taxonômica efetiva que seria gravada (já respeitando `manual_override` / preservação) */
  effectiveMappedProductTypeKey?: string | null;
  nowMs?: number;
  refreshTtlMs?: number;
}): boolean {
  const existing = params.existingData;
  if (!existing) return false;

  const refreshTtlMs = params.refreshTtlMs ?? STORE_SKU_SKIP_WRITE_TTL_MS;
  const incomingNowRaw = readStr(params.incomingRecord, ['last_seen_at', 'updated_at']);
  const incomingNowMs = incomingNowRaw ? Date.parse(incomingNowRaw) : Number.NaN;
  const nowMs =
    typeof params.nowMs === 'number' && Number.isFinite(params.nowMs)
      ? params.nowMs
      : Number.isFinite(incomingNowMs)
        ? incomingNowMs
        : Date.now();

  const existingLastSeenRaw = readStr(existing, [
    'last_seen_at',
    'lastSeenAt',
    'updated_at',
    'updatedAt',
  ]);
  const existingLastSeenMs = existingLastSeenRaw ? Date.parse(existingLastSeenRaw) : Number.NaN;
  if (!Number.isFinite(existingLastSeenMs) || nowMs - existingLastSeenMs >= refreshTtlMs) {
    return false;
  }

  const incoming = params.incomingRecord;

  if (normalizeComparableNumber(existing.price) !== normalizeComparableNumber(incoming.price)) {
    return false;
  }
  if (
    normalizeComparableNumber(existing.regular_price) !==
    normalizeComparableNumber(incoming.regular_price)
  ) {
    return false;
  }
  if (
    normalizeComparableNumber(existing.promo_price) !==
    normalizeComparableNumber(incoming.promo_price)
  ) {
    return false;
  }
  if (
    normalizeComparableNumber(existing.loyalty_price) !==
    normalizeComparableNumber(incoming.loyalty_price)
  ) {
    return false;
  }
  if (Boolean(existing.in_stock) !== Boolean(incoming.in_stock)) {
    return false;
  }
  if (
    normalizeComparableString(existing.store_product_name) !==
    normalizeComparableString(incoming.store_product_name)
  ) {
    return false;
  }
  if (
    normalizeComparableString(existing.image_url) !==
    normalizeComparableString(incoming.image_url)
  ) {
    return false;
  }
  if (
    incoming.category_rank !== undefined &&
    normalizeComparableNumber(existing.category_rank) !==
      normalizeComparableNumber(incoming.category_rank)
  ) {
    return false;
  }
  if (normalizeComparableString(existing.gtin) !== normalizeComparableString(incoming.gtin)) {
    return false;
  }

  const existingMappedKey = normalizeComparableLowerString(existing.mapped_product_type_key);
  const effectiveMappedKey =
    params.effectiveMappedProductTypeKey !== undefined
      ? normalizeComparableLowerString(params.effectiveMappedProductTypeKey)
      : normalizeComparableLowerString(incoming.mapped_product_type_key);
  if (existingMappedKey !== effectiveMappedKey) {
    return false;
  }

  return true;
}

export interface StoreSkuIndexStore {
  upsertSkuRecordsBatch(records: ReadonlyArray<StoreSkuIndexRecord>): Promise<number>;
  upsertSkuRecordsBatchWithStats?(
    records: ReadonlyArray<StoreSkuIndexRecord>,
    options?: StoreSkuUpsertOptions,
  ): Promise<StoreSkuUpsertBatchStats>;
  markStaleSkusOutOfStock?(params: {
    network: StoreSkuIndexNetworkSlug;
    staleBeforeIso: string;
    nowIso: string;
  }): Promise<StaleStockHygieneResult>;
  getByNetworkAndSku(
    network: StoreSkuIndexNetworkSlug,
    storeSkuId: string,
  ): Promise<StoreSkuIndexRecord | null>;
  lookupByGtin(gtin: string): Promise<StoreSkuIndexRecord[]>;
  listByTaxonomyKey(productTypeKey: string, limit?: number): Promise<StoreSkuIndexRecord[]>;
  listAllSkuEntries(limit?: number): Promise<StoreSkuIndexRecord[]>;
}

export interface IndexedMarketOfferUpsert {
  docId: string;
  rede_slug: StoreSkuIndexNetworkSlug;
  market: StoreSkuIndexNetworkSlug;
  descricao: string;
  product_name: string;
  gtin?: string;
  ean?: string;
  sku: string;
  product_id?: string;
  brand?: string;
  effective_price: number;
  preco: number;
  price: number;
  regular_price: number;
  promo_price?: number | null;
  loyalty_price?: number | null;
  available: boolean;
  image_url?: string;
  source_url?: string;
  store_category_path?: string;
  source: 'store_ean_index_sync' | 'stmarche_products_batch';
  cachedAt: number;
  cached_at: string;
  updated_at: string;
}

export interface VtexSubcategoryLeaf {
  idPath: string; // Ex.: "10/24/108" -> fq=C:/10/24/108/
  labelPath: string; // Ex.: "Mercearia > Azeites e Óleos > Azeite de Oliva"
}

export type NetworkIndexSyncStatus = 'ok' | 'paused_waf_backoff';

export interface NetworkIndexSyncMetrics {
  network: StoreSkuIndexNetworkSlug;
  mode: 'vtex_subcategory_ean_index' | 'gpa_department_ean_index' | 'shopify_batch_price_refresh';
  status?: NetworkIndexSyncStatus;
  waf_backoff_http_status?: number | null;
  categories_or_pages_scanned: number;
  pages_scanned?: number;
  products_scanned: number;
  ean_records_upserted: number;
  sku_records_upserted?: number;
  sku_records_created?: number;
  sku_records_updated?: number;
  sku_records_skipped?: number;
  price_offers_upserted: number;
  next_cursor: number;
  total_leaves?: number;
  cursor_reset_reason?: string | null;
  completed_cycle: boolean;
  warnings?: string[];
  last_cause_code?: string | null;
  last_http_status?: number | null;
  errors: string[];
}

export interface StoreEanIndexSyncSummary {
  ok: true;
  started_at: string;
  finished_at: string;
  networks_executed: StoreSkuIndexNetworkSlug[];
  total_ean_records_upserted: number;
  total_sku_records_upserted?: number;
  total_sku_records_created?: number;
  total_sku_records_updated?: number;
  total_sku_records_skipped?: number;
  total_price_offers_upserted: number;
  results_by_network: Partial<Record<StoreSkuIndexNetworkSlug, NetworkIndexSyncMetrics>>;
}

export interface NetworkCheckpointStatusEntry {
  status: NetworkIndexSyncStatus;
  http_status: number | null;
  updated_at: string;
}

export type NetworkPipelineRunStatus = 'OK' | 'PARCIAL' | 'ERRO';

export interface NetworkPipelineRunHistoryEntry {
  attempted_at: string;
  finished_at: string;
  duration_ms: number;
  status: NetworkPipelineRunStatus;
  cause_code: string | null;
  http_status: number | null;
  skus_created: number;
  skus_updated: number;
  skus_skipped?: number;
  pages_scanned: number;
  warnings_count: number;
  summary_message: string | null;
}

export interface NightlyNetworkClosureSummary {
  completed_at: string;
  backfill_scanned: number;
  backfill_filled: number;
  backfill_unresolved: number;
  stale_scanned: number;
  stale_marked_out_of_stock: number;
}

export interface NightlyCatalogRotationState {
  cycle_date_brt: string;
  last_network_processed: StoreSkuIndexNetworkSlug | null;
  next_rotation_index: number;
  completed_networks_today: StoreSkuIndexNetworkSlug[];
  waf_paused_networks_today: StoreSkuIndexNetworkSlug[];
  failed_attempts_by_network_today?: Partial<Record<StoreSkuIndexNetworkSlug, number>>;
  failed_networks_today?: StoreSkuIndexNetworkSlug[];
  last_closure_by_network?: Partial<Record<StoreSkuIndexNetworkSlug, NightlyNetworkClosureSummary>>;
  last_stale_hygiene_at_by_network?: Partial<Record<StoreSkuIndexNetworkSlug, string>>;
  backfill_cursor_by_network?: Partial<Record<StoreSkuIndexNetworkSlug, string | null>>;
}

export interface StoreEanIndexCheckpointDoc {
  updated_at: string;
  cursors_by_network: Partial<Record<StoreSkuIndexNetworkSlug, number>>;
  total_leaves_by_network?: Partial<Record<StoreSkuIndexNetworkSlug, number>>;
  vtex_leaf_strategy_by_network?: Partial<Record<StoreSkuIndexNetworkSlug, string>>;
  status_by_network?: Partial<Record<StoreSkuIndexNetworkSlug, NetworkCheckpointStatusEntry>>;
  last_run_by_network?: Partial<Record<StoreSkuIndexNetworkSlug, NetworkPipelineRunHistoryEntry>>;
  recent_runs_by_network?: Partial<Record<StoreSkuIndexNetworkSlug, NetworkPipelineRunHistoryEntry[]>>;
  nightly_rotation?: NightlyCatalogRotationState;
  last_summary?: StoreEanIndexSyncSummary;
}

export interface StoreEanIndexStore {
  upsertIndexRecordsBatch(records: ReadonlyArray<StoreEanIndexRecord>): Promise<number>;
  upsertSkuIndexRecordsBatch?(records: ReadonlyArray<StoreSkuIndexRecord>): Promise<number>;
  upsertSkuIndexRecordsBatchWithStats?(
    records: ReadonlyArray<StoreSkuIndexRecord>,
    options?: StoreSkuUpsertOptions,
  ): Promise<StoreSkuUpsertBatchStats>;
  markStaleSkusOutOfStock?(params: {
    network: StoreSkuIndexNetworkSlug;
    staleBeforeIso: string;
    nowIso: string;
  }): Promise<StaleStockHygieneResult>;
  upsertMarketOffersBatch(offers: ReadonlyArray<IndexedMarketOfferUpsert>): Promise<number>;
  lookupByEan(
    ean: string,
  ): Promise<Partial<Record<StoreEanIndexedNetworkSlug, StoreEanIndexRecord>>>;
  lookupBatchByEans(
    eans: ReadonlyArray<string>,
  ): Promise<Map<string, Partial<Record<StoreEanIndexedNetworkSlug, StoreEanIndexRecord>>>>;
  listAllEntries(limit?: number): Promise<StoreEanIndexRecord[]>;
  listTaxonomyNodesForMapping?(): Promise<TaxonomyCategoryMappingNode[]>;
  listStMarcheDeparaSkus(): Promise<
    Map<string, { catalog_id: string | null; product_type_key: string | null }>
  >;
  loadManualOverrideDocIdsForNetwork?(network: StoreSkuIndexNetworkSlug): Promise<Set<string>>;
  loadExistingGtinMapForNetwork?(network: StoreSkuIndexNetworkSlug): Promise<Map<string, string>>;
  loadExistingGtinsBySkuIds?(
    network: StoreSkuIndexNetworkSlug,
    skuIds: ReadonlyArray<string>,
  ): Promise<Map<string, string>>;
  getCheckpoint(): Promise<StoreEanIndexCheckpointDoc | null>;
  saveCheckpoint(checkpoint: StoreEanIndexCheckpointDoc): Promise<void>;
}

export interface StoreEanIndexSyncOptions {
  networks?: ReadonlyArray<StoreSkuIndexNetworkSlug>;
  /** Máximo de subcategorias VTEX varridas nesta execução por rede (padrão: 12) */
  maxSubcategoriesPerNetwork?: number;
  /** Máximo de páginas por subcategoria VTEX (padrão: 50 = teto de 2.500 itens com pageSize=50) */
  maxPagesPerSubcategory?: number;
  /** Teto global opcional de páginas HTTP VTEX por bloco (usado no fatiamento noturno de 15 min) */
  maxVtexTotalPages?: number;
  /** Tamanho da página VTEX (`1..50`, padrão: 50) */
  vtexPageSize?: number;
  /** Máximo de páginas departamentais GPA por execução (padrão: 20) */
  maxGpaDepartmentPages?: number;
  /** Máximo de consultas de detalhe GPA Next.js por execução para extrair EAN quando ausente na listagem (padrão: 60) */
  maxGpaDetailLookups?: number;
  /** Máximo de páginas Shopify `/products.json?limit=250` do St. Marche por execução (padrão: 10 = até 2.500 SKUs) */
  maxStMarchePages?: number;
  /** Termos opcionais para complementar `stmarche` via Shopify `/search/suggest.json` */
  stMarcheSuggestQueries?: ReadonlyArray<string>;
  /** Reinicia cursores de paginação para 0 antes de executar */
  resetCursors?: boolean;
}

export interface StoreSkuLayer1And2ResolverLike {
  resolveLayers1And2(params: {
    network: StoreSkuIndexNetworkSlug;
    gtin?: unknown;
    store_category_path?: unknown;
  }): {
    mapped_product_type_key: string;
    mapping_source: 'catalog_gtin' | 'category_tree';
  } | null;
  resolveAll3Layers?(params: {
    network: StoreSkuIndexNetworkSlug;
    gtin?: unknown;
    store_product_name?: unknown;
    brand?: unknown;
    measurement_unit?: unknown;
    unit_multiplier?: unknown;
    store_category_path?: unknown;
  }): {
    mapped_product_type_key: string;
    mapping_source: 'catalog_gtin' | 'category_tree' | 'taxonomy_deterministic';
    confidence?: number;
  } | null;
}

export interface StoreEanIndexServiceDeps {
  store?: StoreEanIndexStore;
  skuStore?: StoreSkuIndexStore;
  taxonomyNodes?: ReadonlyArray<TaxonomyCategoryMappingNode>;
  layer1And2Resolver?: StoreSkuLayer1And2ResolverLike | null;
  fetchFn?: FetchLike;
  nowFn?: () => Date;
  timeoutMs?: number;
  /** Mantido apenas para compatibilidade de assinatura; coletores em lote operam estritamente com concorrência 1 por rede. */
  gpaDetailConcurrency?: number;
  /** Limites de jitter humano (ms) entre requisições consecutivas da mesma rede (padrão: 1200..2800ms em produção, 0ms em testes com fetchFn mockado). */
  batchMinJitterMs?: number;
  batchMaxJitterMs?: number;
  /** Sobrescritas opcionais de random/sleep para testes determinísticos de jitter. */
  jitterRandomFn?: () => number;
  jitterSleepFn?: (ms: number) => Promise<void>;
}

interface VtexNetworkEndpointConfig {
  baseUrl: string;
  origin: string;
  referer: string;
  salesChannel?: string;
}

const VTEX_NETWORK_CONFIG: Record<string, VtexNetworkEndpointConfig> = {
  mambo: {
    baseUrl: 'https://www.mambo.com.br',
    origin: 'https://www.mambo.com.br',
    referer: 'https://www.mambo.com.br/',
  },
  naturaldaterra: {
    baseUrl: 'https://www.naturaldaterra.com.br',
    origin: 'https://www.naturaldaterra.com.br',
    referer: 'https://www.naturaldaterra.com.br/',
  },
  oba: {
    baseUrl: OBA_HORTIFRUTI_NETWORK_METADATA.baseUrl,
    origin: OBA_HORTIFRUTI_NETWORK_METADATA.baseUrl,
    referer: `${OBA_HORTIFRUTI_NETWORK_METADATA.baseUrl}/`,
    salesChannel: OBA_HORTIFRUTI_NETWORK_METADATA.spRegion.salesChannel ?? '1',
  },
};

export function resolveVtexNetworkConfig(network: string): VtexNetworkEndpointConfig {
  const canonical = normalizeOptionalRetailNetworkSlug(network) ?? network.trim().toLowerCase();
  const meta = getRetailNetworkMetadata(canonical);
  if (meta && meta.platform === 'vtex') {
    const baseUrl = meta.baseUrl.replace(/\/+$/, '');
    return {
      baseUrl,
      origin: baseUrl,
      referer: `${baseUrl}/`,
      ...(meta.spRegion.salesChannel ? { salesChannel: meta.spRegion.salesChannel } : {}),
    };
  }
  if (VTEX_NETWORK_CONFIG[canonical]) {
    return VTEX_NETWORK_CONFIG[canonical]!;
  }
  throw new Error(`Rede VTEX não configurada em retailNetworks.ts: ${network}`);
}

function readStr(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): string {
  if (!obj) return '';
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function readPositivePrice(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 100) / 100 : null;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[^\d.,-]/g, '').replace(',', '.').trim();
    if (!cleaned) return null;
    const parsed = Number.parseFloat(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) / 100 : null;
  }
  return null;
}

export interface ResolvedThreeTierPrices {
  /** Menor preço aberto ao público sem clube (`promo_price ?? regular_price`) */
  price: number | null;
  /** Preço cheio / "de" (`>= price`) */
  regular_price: number | null;
  /** Preço promocional aberto ao público estritamente `< regular_price`, senão `null` */
  promo_price: number | null;
  /** Preço público de clube/fidelidade estritamente `< price`, senão `null` */
  loyalty_price: number | null;
}

/**
 * Detecta distorção severa de escala entre preço promocional/vigente e preço regular
 * (ex.: erro de preço unitário/centavos na VTEX derrubando item de ~R$ 130 para R$ 0,99).
 * Regra 100% geral e determinística (zero hardcoding por marca, SKU ou rede):
 * - Desconto extremo acima de 75% (`candidatePrice < regularPrice * 0.25`), OU
 * - Preço promocional/unitário irreal (< R$ 1,00) quando o preço regular é >= R$ 15,00.
 */
export function isPromoScaleOutlier(
  candidatePrice: number | null | undefined,
  regularPrice: number | null | undefined,
): boolean {
  if (
    typeof candidatePrice !== 'number' ||
    !Number.isFinite(candidatePrice) ||
    candidatePrice <= 0 ||
    typeof regularPrice !== 'number' ||
    !Number.isFinite(regularPrice) ||
    regularPrice <= 0
  ) {
    return false;
  }
  if (candidatePrice >= regularPrice) return false;
  return candidatePrice < regularPrice * 0.25 || (candidatePrice < 1 && regularPrice >= 15);
}

/**
 * Normaliza deterministicamente as 3 camadas de preço de um SKU:
 * - `regular_price`: preço cheio / "de"
 * - `promo_price`: preço promocional aberto estritamente menor que `regular_price` (descartado se outlier de escala)
 * - `price`: menor preço aberto sem clube (`promo_price ?? regular_price`)
 * - `loyalty_price`: preço público de clube/fidelidade estritamente menor que `price` (descartado se outlier de escala)
 */
export function resolveThreeTierPrices(input: {
  price?: unknown;
  regularPrice?: unknown;
  promoPrice?: unknown;
  loyaltyPrice?: unknown;
}): ResolvedThreeTierPrices {
  const rawPrice = readPositivePrice(input.price);
  const rawRegular = readPositivePrice(input.regularPrice);
  const rawPromo = readPositivePrice(input.promoPrice);
  const rawLoyalty = readPositivePrice(input.loyaltyPrice);

  const openCandidates = [rawPrice, rawPromo].filter((v): v is number => v !== null);
  let regularPrice: number | null = rawRegular;
  const openPrice: number | null =
    openCandidates.length > 0 ? Math.min(...openCandidates) : rawRegular;

  if (regularPrice === null && openPrice !== null) {
    regularPrice = openPrice;
  }
  if (regularPrice !== null && openPrice !== null && regularPrice < openPrice) {
    regularPrice = Math.max(regularPrice, rawPrice ?? openPrice, rawPromo ?? openPrice);
  }
  if (rawPrice !== null && regularPrice !== null && rawPrice > regularPrice) {
    regularPrice = rawPrice;
  }

  if (openPrice === null || regularPrice === null) {
    return {
      price: null,
      regular_price: null,
      promo_price: null,
      loyalty_price: null,
    };
  }

  const rawPromoCandidate = openPrice < regularPrice ? openPrice : null;
  const promoPrice =
    rawPromoCandidate !== null && !isPromoScaleOutlier(rawPromoCandidate, regularPrice)
      ? rawPromoCandidate
      : null;
  const price = promoPrice ?? regularPrice;
  const loyaltyPrice =
    rawLoyalty !== null && rawLoyalty < price && !isPromoScaleOutlier(rawLoyalty, regularPrice)
      ? rawLoyalty
      : null;

  return {
    price,
    regular_price: regularPrice,
    promo_price: promoPrice,
    loyalty_price: loyaltyPrice,
  };
}

const LOYALTY_LABEL_PATTERN =
  /cliente\s*mais|clube|fidelidade|customer\s*plus|stix|mambo\s*clube|natural\s*clube|meu\s*clube|loyalty/i;
const MULTI_UNIT_PROMO_PATTERN =
  /\bleve\s*\d+\s*pague|\bna\s*\d+[aªº]?\s*(?:unid|und|peca|peça)|\ba\s*partir\s*de\s*\d+|\bcompre\s*\d+|\b\d+\s*(?:unid|und)\s*por\b/i;

function isMultiUnitPromoObject(obj: Record<string, unknown>, labelText: string): boolean {
  if (MULTI_UNIT_PROMO_PATTERN.test(labelText)) return true;
  const minQtyFields = [
    obj.minQuantity,
    obj.minimumQuantity,
    obj.minQty,
    obj.quantity,
    obj.qtdMinima,
    obj.quantidadeMinima,
  ];
  for (const val of minQtyFields) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 1) return true;
    if (typeof val === 'string' && Number.parseFloat(val) > 1) return true;
  }
  return false;
}

function readDiscountPercentOrNull(raw: unknown): number | null {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string'
        ? Number.parseFloat(raw.replace(/[^\d.,-]/g, '').replace(',', '.'))
        : Number.NaN;
  if (!Number.isFinite(num) || num <= 0 || num >= 90) return null;
  return num;
}

/**
 * Extrai deterministicamente as 3 camadas de preço de um item público do Pão de Açúcar (GPA),
 * separando preço cheio (`regular_price`), oferta aberta (`promo_price`) e preço público
 * de clube/fidelidade Cliente Mais (`loyalty_price`), mantendo `price` = menor preço aberto sem clube.
 */
export function extractGpaThreeTierPrices(
  rec: Record<string, unknown>,
): ResolvedThreeTierPrices {
  const sellInfos = Array.isArray(rec.sellInfos)
    ? rec.sellInfos.filter(
        (s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object',
      )
    : [];
  const sell0 = sellInfos[0] ?? null;

  const explicitRegularCandidates = [
    readPositivePrice(rec.priceFrom),
    readPositivePrice(rec.listPrice),
    readPositivePrice(rec.priceWithoutDiscount),
    readPositivePrice(rec.regularPrice),
    readPositivePrice(rec.originalPrice),
    readPositivePrice(sell0?.priceFrom),
    readPositivePrice(sell0?.listPrice),
    readPositivePrice(sell0?.priceWithoutDiscount),
    readPositivePrice(sell0?.regularPrice),
  ].filter((v): v is number => v !== null);

  const rawPrimaryPrice =
    readPositivePrice(rec.price) ??
    readPositivePrice(rec.currentPrice) ??
    readPositivePrice(sell0?.currentPrice) ??
    readPositivePrice(sell0?.sellPrice);

  const explicitOpenPromoCandidates = [
    readPositivePrice(rec.salesPrice),
    readPositivePrice(rec.promotionalPrice),
    readPositivePrice(rec.priceWithDiscount),
    readPositivePrice(rec.discountPrice),
    readPositivePrice(sell0?.salesPrice),
    readPositivePrice(sell0?.promotionalPrice),
    readPositivePrice(sell0?.priceWithDiscount),
  ].filter((v): v is number => v !== null);

  const customerPlusObj =
    rec.customerPlus && typeof rec.customerPlus === 'object' && !Array.isArray(rec.customerPlus)
      ? (rec.customerPlus as Record<string, unknown>)
      : null;
  const sell0CustomerPlusObj =
    sell0?.customerPlus &&
    typeof sell0.customerPlus === 'object' &&
    !Array.isArray(sell0.customerPlus)
      ? (sell0.customerPlus as Record<string, unknown>)
      : null;
  const priceFromToObj =
    rec.priceFromTo && typeof rec.priceFromTo === 'object' && !Array.isArray(rec.priceFromTo)
      ? (rec.priceFromTo as Record<string, unknown>)
      : null;

  const loyaltyCandidates: number[] = [
    readPositivePrice(rec.customerPlusPrice),
    readPositivePrice(rec.priceCustomerPlus),
    readPositivePrice(rec.priceCustomerPlusDiscount),
    readPositivePrice(rec.clubPrice),
    readPositivePrice(rec.clubePrice),
    readPositivePrice(rec.priceClube),
    readPositivePrice(rec.clubeDescontoPrice),
    readPositivePrice(rec.clubDiscountPrice),
    readPositivePrice(rec.loyaltyPrice),
    readPositivePrice(rec.stixPrice),
    readPositivePrice(customerPlusObj?.price),
    readPositivePrice(customerPlusObj?.sellPrice),
    readPositivePrice(customerPlusObj?.discountPrice),
    readPositivePrice(customerPlusObj?.promotionalPrice),
    readPositivePrice(customerPlusObj?.priceWithDiscount),
    readPositivePrice(sell0CustomerPlusObj?.price),
    readPositivePrice(sell0CustomerPlusObj?.sellPrice),
    readPositivePrice(sell0CustomerPlusObj?.discountPrice),
    readPositivePrice(priceFromToObj?.loyaltyPrice),
    readPositivePrice(priceFromToObj?.customerPlusPrice),
    readPositivePrice(sell0?.customerPlusPrice),
    readPositivePrice(sell0?.priceCustomerPlus),
    readPositivePrice(sell0?.clubPrice),
    readPositivePrice(sell0?.clubePrice),
    readPositivePrice(sell0?.loyaltyPrice),
  ].filter((v): v is number => v !== null);

  const regularBase =
    explicitRegularCandidates.length > 0
      ? Math.max(...explicitRegularCandidates, rawPrimaryPrice ?? 0)
      : rawPrimaryPrice;

  if (regularBase !== null) {
    const directLoyaltyPct = readDiscountPercentOrNull(
      rec.customerPlusDiscountPercent ??
        rec.clubDiscountPercent ??
        customerPlusObj?.discountPercent ??
        sell0CustomerPlusObj?.discountPercent,
    );
    if (directLoyaltyPct !== null) {
      loyaltyCandidates.push(Math.round(regularBase * (1 - directLoyaltyPct / 100) * 100) / 100);
    }
  }

  const nestedPromoSources: Record<string, unknown>[] = [];
  const pushNested = (val: unknown) => {
    if (Array.isArray(val)) {
      for (const entry of val) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          nestedPromoSources.push(entry as Record<string, unknown>);
        }
      }
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      nestedPromoSources.push(val as Record<string, unknown>);
    }
  };
  pushNested(rec.promotion);
  pushNested(rec.promotions);
  pushNested(rec.seals);
  pushNested(rec.discounts);
  pushNested(sell0?.promotion);
  pushNested(sell0?.promotions);
  pushNested(sell0?.seals);

  let hasExclusiveLoyaltySignal =
    rec.isCustomerPlus === true ||
    rec.onlyCustomerPlus === true ||
    sell0?.isCustomerPlus === true ||
    sell0?.onlyCustomerPlus === true;
  let hasOpenPromoSignal = false;

  for (const promoObj of nestedPromoSources) {
    const labelText = [
      readStr(promoObj, ['name', 'title', 'label', 'description', 'type', 'tag', 'badge', 'kind']),
      readStr(promoObj, ['mechanics', 'rule']),
    ]
      .filter(Boolean)
      .join(' ');
    if (isMultiUnitPromoObject(promoObj, labelText)) continue;

    const isLoyaltyPromo =
      promoObj.isCustomerPlus === true ||
      promoObj.customerPlus === true ||
      promoObj.onlyCustomerPlus === true ||
      promoObj.isLoyalty === true ||
      promoObj.club === true ||
      LOYALTY_LABEL_PATTERN.test(labelText);

    const promoPriceVal =
      readPositivePrice(promoObj.customerPlusPrice) ??
      readPositivePrice(promoObj.clubPrice) ??
      readPositivePrice(promoObj.promotionalPrice) ??
      readPositivePrice(promoObj.salesPrice) ??
      readPositivePrice(promoObj.discountPrice) ??
      readPositivePrice(promoObj.priceWithDiscount) ??
      readPositivePrice(promoObj.finalPrice) ??
      readPositivePrice(promoObj.price);

    let derivedPrice = promoPriceVal;
    if (derivedPrice === null && regularBase !== null) {
      const pct = readDiscountPercentOrNull(
        promoObj.discountPercent ?? promoObj.percent ?? promoObj.percentage,
      );
      if (pct !== null) {
        derivedPrice = Math.round(regularBase * (1 - pct / 100) * 100) / 100;
      }
    }

    if (isLoyaltyPromo) {
      hasExclusiveLoyaltySignal = true;
      if (derivedPrice !== null) {
        loyaltyCandidates.push(derivedPrice);
      }
    } else if (derivedPrice !== null) {
      hasOpenPromoSignal = true;
      explicitOpenPromoCandidates.push(derivedPrice);
    }
  }

  const bestLoyalty = loyaltyCandidates.length > 0 ? Math.min(...loyaltyCandidates) : null;
  const distinctOpenPromos = explicitOpenPromoCandidates.filter(
    (p) => bestLoyalty === null || p !== bestLoyalty,
  );
  const bestOpenPromo =
    distinctOpenPromos.length > 0 ? Math.min(...distinctOpenPromos) : null;

  // Caso GPA em que `rec.price` veio colapsado ao preço Cliente Mais (com `priceFrom > rec.price`)
  // e não existe oferta aberta distinta: restaura `price` como preço aberto (`regularBase`) e isola `loyalty_price`.
  const primaryIsCollapsedLoyalty =
    rawPrimaryPrice !== null &&
    regularBase !== null &&
    rawPrimaryPrice < regularBase &&
    hasExclusiveLoyaltySignal &&
    !hasOpenPromoSignal &&
    bestOpenPromo === null &&
    (bestLoyalty === null || Math.abs(bestLoyalty - rawPrimaryPrice) < 0.005);

  if (primaryIsCollapsedLoyalty) {
    return resolveThreeTierPrices({
      price: regularBase,
      regularPrice: regularBase,
      promoPrice: null,
      loyaltyPrice: bestLoyalty ?? rawPrimaryPrice,
    });
  }

  return resolveThreeTierPrices({
    price: rawPrimaryPrice ?? regularBase,
    regularPrice: regularBase,
    promoPrice: bestOpenPromo,
    loyaltyPrice: bestLoyalty,
  });
}

/**
 * Extrai deterministicamente as 3 camadas de preço de um `commertialOffer` VTEX (Mambo / Natural da Terra),
 * separando `ListPrice`/`PriceWithoutDiscount` (`regular_price`), `Price` (`promo_price` quando menor)
 * e eventual desconto público de clube/fidelidade em `Teasers` / `PromotionTeasers` (`loyalty_price`).
 */
export function extractVtexThreeTierPrices(
  commOffer: Record<string, unknown> | null,
): ResolvedThreeTierPrices {
  if (!commOffer) {
    return { price: null, regular_price: null, promo_price: null, loyalty_price: null };
  }

  const rawOpenPrice = readPositivePrice(
    commOffer.Price ?? commOffer.spotPrice ?? commOffer.SpotPrice,
  );
  const regularPrice =
    readPositivePrice(commOffer.ListPrice ?? commOffer.PriceWithoutDiscount) ?? rawOpenPrice;
  // Trava de sanidade contra `promo_outlier_escala` na VTEX: se `Price` estiver grotescamente
  // descolado do `ListPrice`/`PriceWithoutDiscount` (ex.: R$ 0,99 vs R$ 129,90), descarta o preço
  // promocional corrompido e mantém o `regular_price` consistente como base aberta e de teasers.
  const openPrice =
    rawOpenPrice !== null &&
    regularPrice !== null &&
    isPromoScaleOutlier(rawOpenPrice, regularPrice)
      ? regularPrice
      : rawOpenPrice;

  const loyaltyCandidates: number[] = [];
  const rawTeasers: unknown[] = [
    ...(Array.isArray(commOffer.Teasers) ? commOffer.Teasers : []),
    ...(Array.isArray(commOffer.PromotionTeasers) ? commOffer.PromotionTeasers : []),
  ];

  for (const rawTeaser of rawTeasers) {
    if (!rawTeaser || typeof rawTeaser !== 'object' || Array.isArray(rawTeaser)) continue;
    const teaser = rawTeaser as Record<string, unknown>;
    const name = readStr(teaser, ['Name', 'name', '<Name>k__BackingField']);
    if (!name || !LOYALTY_LABEL_PATTERN.test(name)) continue;

    const conditions =
      (teaser.Conditions ??
        teaser.conditions ??
        teaser['<Conditions>k__BackingField']) as Record<string, unknown> | undefined;
    const minQty =
      typeof conditions?.MinimumQuantity === 'number'
        ? conditions.MinimumQuantity
        : typeof conditions?.minimumQuantity === 'number'
          ? conditions.minimumQuantity
          : 1;
    if (minQty > 1 || MULTI_UNIT_PROMO_PATTERN.test(name)) continue;

    const effects =
      (teaser.Effects ??
        teaser.effects ??
        teaser['<Effects>k__BackingField']) as Record<string, unknown> | undefined;
    const effectParams = Array.isArray(effects?.Parameters)
      ? effects.Parameters
      : Array.isArray(effects?.parameters)
        ? effects.parameters
        : [];

    for (const rawParam of effectParams) {
      if (!rawParam || typeof rawParam !== 'object') continue;
      const pObj = rawParam as Record<string, unknown>;
      const pName = readStr(pObj, ['Name', 'name']).toLowerCase();
      const pVal = pObj.Value ?? pObj.value;
      if (pName.includes('percent') && openPrice !== null) {
        const pct = readDiscountPercentOrNull(pVal);
        if (pct !== null) {
          loyaltyCandidates.push(Math.round(openPrice * (1 - pct / 100) * 100) / 100);
        }
      } else if (pName.includes('nominal') && openPrice !== null) {
        const off = readPositivePrice(pVal);
        if (off !== null && off < openPrice) {
          loyaltyCandidates.push(Math.round((openPrice - off) * 100) / 100);
        }
      } else if (pName.includes('price')) {
        const direct = readPositivePrice(pVal);
        if (direct !== null) loyaltyCandidates.push(direct);
      }
    }
  }

  const loyaltyPrice = loyaltyCandidates.length > 0 ? Math.min(...loyaltyCandidates) : null;

  return resolveThreeTierPrices({
    price: openPrice,
    regularPrice,
    promoPrice: openPrice !== null && regularPrice !== null && openPrice < regularPrice ? openPrice : null,
    loyaltyPrice,
  });
}

function sanitizeHttpsUrl(raw: unknown, baseOrigin?: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (candidate.startsWith('//')) {
    candidate = `https:${candidate}`;
  } else if (candidate.startsWith('/') && baseOrigin) {
    candidate = `${baseOrigin.replace(/\/+$/, '')}${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function buildStoreEanIndexDocId(
  network: StoreEanIndexedNetworkSlug,
  ean: string,
): string {
  return sanitizeFirestoreDocId(`${network}__${ean}`);
}

export function isStoreEanIndexedNetwork(slug: unknown): slug is StoreEanIndexedNetworkSlug {
  return slug === 'mambo' || slug === 'naturaldaterra' || slug === 'paodeacucar';
}

export function isStoreSkuIndexNetwork(slug: unknown): slug is StoreSkuIndexNetworkSlug {
  if (typeof slug !== 'string') return false;
  const trimmed = slug.trim().toLowerCase();
  if (!trimmed) return false;
  return RETAIL_NETWORK_REGISTRY.some((net) => net.slug === trimmed);
}

/**
 * Gera a chave determinística canônica para `store_sku_index`:
 * - Padrão atual (sem `regionKey`): `${network}__${store_sku_id}`
 * - Multi-hub/CEP (com `regionKey`): `${network}__${regionKey}__${store_sku_id}`
 */
export function buildStoreSkuIndexDocId(
  network: StoreSkuIndexNetworkSlug,
  storeSkuId: string,
  regionKey?: string | null,
): string {
  return sanitizeFirestoreDocId(buildRegionalStoreSkuIndexDocId(network, storeSkuId, regionKey));
}

function readPositiveNumberOrNull(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 10000) / 10000 : null;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[^\d.,-]/g, '').replace(',', '.').trim();
    if (!cleaned) return null;
    const parsed = Number.parseFloat(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 10000) / 10000 : null;
  }
  return null;
}

function sanitizeMeasurementUnit(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripDiacritics(raw).trim().toLowerCase();
  if (!cleaned || cleaned.length > 24) return null;
  return cleaned;
}

/**
 * Normaliza uma trilha de categoria de supermercado para comparação determinística
 * contra `product_taxonomy.mapped_store_categories`.
 */
export function normalizeCategoryPathForMatch(rawPath: string | null | undefined): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return '';
  const stripped = stripDiacritics(rawPath)
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/\s*>\s*/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const segments = stripped
    .split('/')
    .map((seg) => seg.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  while (
    segments.length > 1 &&
    /^(?:mambo|pao de acucar|st\.?\s*marche|natural da terra|oba(?: hortifruti)?|supermercado)$/i.test(
      segments[0]!,
    )
  ) {
    segments.shift();
  }
  return segments.join(' > ');
}

/**
 * Constrói índice em memória para mapear deterministicamente `store_category_path`
 * nas redes suportadas para `product_taxonomy.product_type_key` usando `mapped_store_categories`.
 */
export function buildStoreCategoryTaxonomyMatcher(
  nodes: ReadonlyArray<TaxonomyCategoryMappingNode>,
): StoreCategoryTaxonomyMatcher {
  const exactSets = new Map<string, Set<string>>();
  const entriesByNetwork = new Map<
    StoreSkuIndexNetworkSlug,
    Array<{ normalizedPath: string; productTypeKey: string }>
  >();

  const registeredSlugs = getRegisteredNetworkSlugs();
  for (const net of registeredSlugs) {
    entriesByNetwork.set(net, []);
  }

  for (const node of nodes) {
    if (node.active === false) continue;
    const key = typeof node.product_type_key === 'string' ? node.product_type_key.trim().toLowerCase() : '';
    if (!key || !isValidCanonicalProductTypeKey(key)) continue;
    const mapped = node.mapped_store_categories;
    if (!mapped || typeof mapped !== 'object') continue;

    for (const [rawNet, rawPaths] of Object.entries(mapped)) {
      const net = normalizeOptionalRetailNetworkSlug(rawNet) ?? rawNet.trim().toLowerCase();
      if (!net || !Array.isArray(rawPaths)) continue;
      let netEntries = entriesByNetwork.get(net);
      if (!netEntries) {
        netEntries = [];
        entriesByNetwork.set(net, netEntries);
      }
      for (const rawPath of rawPaths) {
        const normPath = normalizeCategoryPathForMatch(rawPath);
        if (!normPath) continue;
        const exactKey = `${net}::${normPath}`;
        const set = exactSets.get(exactKey) ?? new Set<string>();
        set.add(key);
        exactSets.set(exactKey, set);
        netEntries.push({ normalizedPath: normPath, productTypeKey: key });
      }
    }
  }

  const exactByNetPath = new Map<string, ReadonlyArray<string>>();
  for (const [k, set] of exactSets.entries()) {
    exactByNetPath.set(k, Array.from(set).sort());
  }

  return {
    exactByNetPath,
    entriesByNetwork,
  };
}

/**
 * Deriva deterministicamente `mapped_product_type_key` a partir de `store_category_path`
 * cruzando com `product_taxonomy.mapped_store_categories` (zero IA, zero hardcoding).
 * Retorna `null` quando não há correspondência inequívoca.
 */
export function resolveMappedProductTypeKeyFromTaxonomy(
  network: StoreSkuIndexNetworkSlug,
  storeCategoryPath: string | null | undefined,
  matcher: StoreCategoryTaxonomyMatcher | null | undefined,
): string | null {
  if (!matcher) return null;
  const normPath = normalizeCategoryPathForMatch(storeCategoryPath);
  if (!normPath) return null;

  // 1) Match exato de caminho normalizado na rede — REGRA ESTRITA 1:1
  const exactMatches = matcher.exactByNetPath.get(`${network}::${normPath}`);
  if (exactMatches && exactMatches.length === 1) {
    return exactMatches[0]!;
  }
  if (exactMatches && exactMatches.length >= 2) {
    // Corredor compartilhado (>= 2 nós ativos): nunca atribuir diretamente na Camada 2
    return null;
  }

  // 2) Match de sufixo hierárquico estrito somente quando o caminho mapeado `mp` tem >= 2 segmentos
  // e é sufixo exato de `normPath` (nunca permite que corredor-pai amplo herde folha filha nem vice-versa).
  const netEntries = matcher.entriesByNetwork.get(network) ?? [];
  let bestLen = 0;
  const bestKeys = new Set<string>();

  for (const entry of netEntries) {
    const mp = entry.normalizedPath;
    const mpSegments = mp.split(' > ').filter(Boolean);
    const isSafeMultiSegmentSuffix = mpSegments.length >= 2 && normPath.endsWith(` > ${mp}`);
    if (!isSafeMultiSegmentSuffix) continue;

    const specificity = mp.length;
    if (specificity > bestLen) {
      bestLen = specificity;
      bestKeys.clear();
      bestKeys.add(entry.productTypeKey);
    } else if (specificity === bestLen) {
      bestKeys.add(entry.productTypeKey);
    }
  }

  return bestKeys.size === 1 ? Array.from(bestKeys)[0]! : null;
}

/**
 * Valida e normaliza um registro canônico de `store_sku_index`.
 * `gtin` só é preenchido se passar estritamente em `validateGs1Gtin` (bloqueando 2* e 00000*).
 */
export function normalizeStoreSkuIndexRecord(
  input: {
    network: unknown;
    store_sku_id: unknown;
    region_key?: unknown;
    product_id?: unknown;
    gtin?: unknown;
    raw_ean?: unknown;
    is_internal_weighable_ean?: unknown;
    store_product_name: unknown;
    store_category_path?: unknown;
    measurement_unit?: unknown;
    unit_multiplier?: unknown;
    price?: unknown;
    regular_price?: unknown;
    promo_price?: unknown;
    loyalty_price?: unknown;
    in_stock?: unknown;
    image_url?: unknown;
    product_url?: unknown;
    brand?: unknown;
    mapped_product_type_key?: unknown;
    mapping_source?: unknown;
    manual_override?: unknown;
    price_tier?: unknown;
    quality_score?: unknown;
    quality_score_source?: unknown;
    origin_country?: unknown;
    category_rank?: unknown;
    updated_at?: unknown;
    last_seen_at?: unknown;
    stale_marked_at?: unknown;
  },
  options?: {
    taxonomyMatcher?: StoreCategoryTaxonomyMatcher | null;
    nowIso?: string;
    baseOrigin?: string;
  },
): StoreSkuIndexRecord | null {
  const netRaw = typeof input.network === 'string' ? input.network.trim().toLowerCase() : '';
  if (!isStoreSkuIndexNetwork(netRaw)) return null;

  const storeSkuId =
    typeof input.store_sku_id === 'string'
      ? input.store_sku_id.trim()
      : typeof input.store_sku_id === 'number' && Number.isFinite(input.store_sku_id)
        ? String(Math.trunc(input.store_sku_id))
        : '';
  const storeProductName =
    typeof input.store_product_name === 'string' ? input.store_product_name.trim() : '';
  if (!storeSkuId || !storeProductName) return null;

  const productId =
    typeof input.product_id === 'string' && input.product_id.trim().length > 0
      ? input.product_id.trim()
      : typeof input.product_id === 'number' && Number.isFinite(input.product_id)
        ? String(Math.trunc(input.product_id))
        : null;

  const isInternalWeighableEan =
    typeof input.is_internal_weighable_ean === 'boolean'
      ? input.is_internal_weighable_ean
      : undefined;

  let rawEan: string | null | undefined = undefined;
  if (input.raw_ean !== undefined) {
    if (input.raw_ean === null) {
      rawEan = null;
    } else if (typeof input.raw_ean === 'string') {
      const digits = input.raw_ean.replace(/\D/g, '').trim().slice(0, 32);
      rawEan = digits.length > 0 ? digits : null;
    } else if (typeof input.raw_ean === 'number' && Number.isFinite(input.raw_ean)) {
      const digits = String(Math.trunc(input.raw_ean)).replace(/\D/g, '').slice(0, 32);
      rawEan = digits.length > 0 ? digits : null;
    } else {
      rawEan = null;
    }
  }

  const gtin =
    isInternalWeighableEan === true
      ? null
      : input.gtin !== undefined && input.gtin !== null && input.gtin !== ''
        ? validateGs1Gtin(input.gtin as string | number).gtin_valido
        : null;

  const storeCategoryPath =
    typeof input.store_category_path === 'string' && input.store_category_path.trim().length > 0
      ? input.store_category_path.trim().slice(0, 260)
      : null;

  const explicitPtk =
    typeof input.mapped_product_type_key === 'string' &&
    isValidCanonicalProductTypeKey(input.mapped_product_type_key.trim().toLowerCase())
      ? input.mapped_product_type_key.trim().toLowerCase()
      : null;
  const mappedProductTypeKey =
    explicitPtk ??
    resolveMappedProductTypeKeyFromTaxonomy(netRaw, storeCategoryPath, options?.taxonomyMatcher);

  const tiered = resolveThreeTierPrices({
    price: input.price,
    regularPrice: input.regular_price,
    promoPrice: input.promo_price,
    loyaltyPrice: input.loyalty_price,
  });
  const inStock =
    typeof input.in_stock === 'boolean' ? input.in_stock : tiered.price !== null;

  const updatedAt =
    typeof input.updated_at === 'string' && input.updated_at.trim().length > 0
      ? input.updated_at.trim()
      : options?.nowIso ?? new Date().toISOString();
  const lastSeenAt =
    typeof input.last_seen_at === 'string' && input.last_seen_at.trim().length > 0
      ? input.last_seen_at.trim()
      : updatedAt;
  const staleMarkedAt =
    typeof input.stale_marked_at === 'string' && input.stale_marked_at.trim().length > 0
      ? input.stale_marked_at.trim()
      : input.stale_marked_at === null
        ? null
        : undefined;

  const rawMappingSource =
    typeof input.mapping_source === 'string' ? input.mapping_source.trim() : '';
  const mappingSource: StoreSkuIndexRecord['mapping_source'] =
    rawMappingSource === 'catalog_gtin' ||
    rawMappingSource === 'category_tree' ||
    rawMappingSource === 'taxonomy_deterministic'
      ? rawMappingSource
      : undefined;

  const brand =
    typeof input.brand === 'string' && input.brand.trim().length > 0
      ? input.brand.trim().slice(0, 120)
      : undefined;
  const priceTier =
    input.price_tier !== undefined ? normalizePriceTier(input.price_tier) : null;
  const qualityScore =
    input.quality_score !== undefined ? normalizeQualityScore(input.quality_score) : null;
  const qualityScoreSource =
    input.quality_score_source !== undefined
      ? normalizeQualityScoreSource(input.quality_score_source)
      : null;
  const originCountry =
    normalizeOriginCountry(input.origin_country) ??
    extractDeterministicOriginCountry(storeProductName, mappedProductTypeKey);

  const regionKey =
    typeof input.region_key === 'string' ? normalizeStoreRegionKey(input.region_key) : null;

  return {
    network: netRaw,
    store_sku_id: storeSkuId.slice(0, 120),
    ...(regionKey ? { region_key: regionKey } : {}),
    product_id: productId ? productId.slice(0, 120) : null,
    gtin,
    ...(rawEan !== undefined ? { raw_ean: rawEan } : {}),
    ...(isInternalWeighableEan !== undefined
      ? { is_internal_weighable_ean: isInternalWeighableEan }
      : {}),
    store_product_name: storeProductName.slice(0, 260),
    store_category_path: storeCategoryPath,
    measurement_unit: sanitizeMeasurementUnit(input.measurement_unit),
    unit_multiplier: readPositiveNumberOrNull(input.unit_multiplier),
    price: tiered.price,
    regular_price: tiered.regular_price,
    promo_price: tiered.promo_price,
    loyalty_price: tiered.loyalty_price,
    in_stock: inStock,
    image_url: sanitizeHttpsUrl(input.image_url, options?.baseOrigin),
    product_url: sanitizeHttpsUrl(input.product_url, options?.baseOrigin),
    ...(brand ? { brand } : {}),
    mapped_product_type_key: mappedProductTypeKey,
    ...(mappingSource ? { mapping_source: mappingSource } : {}),
    ...(input.manual_override === true ? { manual_override: true } : {}),
    price_tier: priceTier,
    quality_score: qualityScore,
    quality_score_source: qualityScoreSource,
    origin_country: originCountry,
    ...(typeof input.category_rank === 'number' && Number.isFinite(input.category_rank)
      ? { category_rank: Math.trunc(input.category_rank) }
      : input.category_rank === null
        ? { category_rank: null }
        : {}),
    updated_at: updatedAt,
    last_seen_at: lastSeenAt,
    ...(staleMarkedAt !== undefined ? { stale_marked_at: staleMarkedAt } : {}),
  };
}

export function parseStoreSkuIndexDoc(
  data: Record<string, unknown>,
  docId?: string,
): StoreSkuIndexRecord | null {
  let networkRaw = readStr(data, ['network']).toLowerCase();
  let skuRaw = readStr(data, ['store_sku_id', 'sku']);
  if ((!networkRaw || !skuRaw) && docId && docId.includes('__')) {
    const idx = docId.indexOf('__');
    if (!networkRaw) networkRaw = docId.slice(0, idx).toLowerCase();
    if (!skuRaw) skuRaw = docId.slice(idx + 2);
  }
  const updatedAt = readStr(data, ['updated_at', 'updatedAt']) || new Date(0).toISOString();
  const lastSeenAt = readStr(data, ['last_seen_at', 'lastSeenAt']) || updatedAt;
  return normalizeStoreSkuIndexRecord({
    network: networkRaw,
    store_sku_id: skuRaw,
    product_id: data.product_id ?? null,
    gtin: data.gtin ?? data.ean ?? null,
    ...(data.raw_ean !== undefined ? { raw_ean: data.raw_ean } : {}),
    ...(typeof data.is_internal_weighable_ean === 'boolean'
      ? { is_internal_weighable_ean: data.is_internal_weighable_ean }
      : {}),
    store_product_name: readStr(data, ['store_product_name', 'product_name', 'descricao']),
    store_category_path: data.store_category_path ?? null,
    measurement_unit: data.measurement_unit ?? null,
    unit_multiplier: data.unit_multiplier ?? null,
    price: data.price ?? data.effective_price ?? null,
    regular_price: data.regular_price ?? data.list_price ?? data.price ?? data.effective_price ?? null,
    promo_price: data.promo_price ?? null,
    loyalty_price: data.loyalty_price ?? null,
    in_stock: typeof data.in_stock === 'boolean' ? data.in_stock : data.available,
    image_url: data.image_url ?? null,
    product_url: data.product_url ?? data.source_url ?? null,
    brand: data.brand ?? data.marca ?? undefined,
    mapped_product_type_key: data.mapped_product_type_key ?? data.product_type_key ?? null,
    mapping_source: data.mapping_source ?? undefined,
    manual_override: data.manual_override === true ? true : undefined,
    price_tier: data.price_tier ?? null,
    quality_score: data.quality_score ?? null,
    quality_score_source: data.quality_score_source ?? null,
    origin_country: data.origin_country ?? null,
    ...(data.category_rank !== undefined ? { category_rank: data.category_rank } : {}),
    updated_at: updatedAt,
    last_seen_at: lastSeenAt,
    stale_marked_at:
      typeof data.stale_marked_at === 'string'
        ? data.stale_marked_at
        : data.stale_marked_at === null
          ? null
          : undefined,
  });
}

export const VTEX_DEFAULT_DEPARTMENT_ORDER_BY = 'OrderByTopSaleDESC';

/**
 * Mescla dois valores de `category_rank` mantendo sempre o menor ranking positivo válido (`Math.min`),
 * garantindo que um SKU presente em múltiplos departamentos preserve sua melhor posição de gôndola.
 */
export function mergeMinCategoryRank(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  const validA = typeof a === 'number' && Number.isFinite(a) && a >= 1 ? Math.floor(a) : null;
  const validB = typeof b === 'number' && Number.isFinite(b) && b >= 1 ? Math.floor(b) : null;
  if (validA !== null && validB !== null) return Math.min(validA, validB);
  return validA ?? validB ?? null;
}

/**
 * Monta URL de listagem por departamento VTEX aplicando `O=OrderByTopSaleDESC`
 * quando nenhuma ordenação (`O=...`) foi definida explicitamente.
 */
export function buildVtexDepartmentSearchUrl(params: {
  baseUrl: string;
  leafIdPath: string;
  salesChannel?: string | null;
  from: number;
  to: number;
  orderBy?: string | null;
}): string {
  const scQuery = params.salesChannel ? `&sc=${encodeURIComponent(params.salesChannel)}` : '';
  const rawOrder = typeof params.orderBy === 'string' ? params.orderBy.trim() : '';
  const orderBy = rawOrder || VTEX_DEFAULT_DEPARTMENT_ORDER_BY;
  const baseQuery = `${params.baseUrl}/api/catalog_system/pub/products/search?fq=C:/${params.leafIdPath}/${scQuery}&_from=${params.from}&_to=${params.to}`;
  if (/(?:^|[?&])O=/.test(baseQuery)) {
    return baseQuery;
  }
  return `${baseQuery}&O=${encodeURIComponent(orderBy)}`;
}

function applyBestCategoryRankInRun(
  records: StoreSkuIndexRecord[],
  bestRankByDocId: Map<string, number>,
): StoreSkuIndexRecord[] {
  return records.map((rec) => {
    const docId = buildStoreSkuIndexDocId(rec.network, rec.store_sku_id, rec.region_key);
    const mergedRank = mergeMinCategoryRank(bestRankByDocId.get(docId), rec.category_rank);
    if (mergedRank !== null) {
      bestRankByDocId.set(docId, mergedRank);
      if (mergedRank !== rec.category_rank) {
        return { ...rec, category_rank: mergedRank };
      }
    }
    return rec;
  });
}

export interface ExtractVtexSubcategoryLeavesOptions {
  /** Profundidade máxima padrão na árvore VTEX (padrão: `2` — evita folhas L1 gigantes e folhas L3 minúsculas) */
  maxDepth?: number;
  /** Override opcional de profundidade por departamento raiz */
  depthByRootDepartmentId?: Readonly<Record<string, number>>;
}

export const VTEX_DEFAULT_LEAF_STRATEGY = 'dept_l2_v1';
export const VTEX_DEFAULT_LEAF_OPTIONS: ExtractVtexSubcategoryLeavesOptions = {
  maxDepth: 2,
};

export const OBA_VTEX_MERCEARIA_DEPT_ID = '11';
export const OBA_VTEX_LEAF_STRATEGY = VTEX_DEFAULT_LEAF_STRATEGY;
export const OBA_VTEX_LEAF_OPTIONS: ExtractVtexSubcategoryLeavesOptions = VTEX_DEFAULT_LEAF_OPTIONS;

/**
 * Extrai recursivamente as subcategorias/departamentos da árvore VTEX (`/api/catalog_system/pub/category/tree/3`)
 * produzindo caminhos numéricos `deptId[/catId[/subId]]` para paginação `fq=C:/.../` abaixo do teto de 2.500 itens.
 */
export function extractVtexSubcategoryLeaves(
  treePayload: unknown,
  options?: ExtractVtexSubcategoryLeavesOptions,
): VtexSubcategoryLeaf[] {
  if (!Array.isArray(treePayload)) return [];
  const defaultMaxDepth =
    typeof options?.maxDepth === 'number' && Number.isFinite(options.maxDepth)
      ? Math.max(1, Math.min(3, Math.trunc(options.maxDepth)))
      : 2;
  const depthOverrides = options?.depthByRootDepartmentId;
  const leaves: VtexSubcategoryLeaf[] = [];
  const seenPaths = new Set<string>();

  const walk = (
    node: unknown,
    idAncestors: string[],
    nameAncestors: string[],
    rootDeptId: string | null,
  ) => {
    if (!node || typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    const rawId = rec.id;
    const idStr =
      typeof rawId === 'number' && Number.isFinite(rawId)
        ? String(Math.trunc(rawId))
        : typeof rawId === 'string' && /^\d+$/.test(rawId.trim())
          ? rawId.trim()
          : '';
    if (!idStr) return;

    const effectiveRootId = rootDeptId ?? idStr;
    const overrideDepth = depthOverrides?.[effectiveRootId];
    const effectiveMaxDepth =
      typeof overrideDepth === 'number' && Number.isFinite(overrideDepth)
        ? Math.max(1, Math.min(3, Math.trunc(overrideDepth)))
        : defaultMaxDepth;

    const name = readStr(rec, ['name', 'Title']) || idStr;
    const nextIds = [...idAncestors, idStr];
    const nextNames = [...nameAncestors, name];

    const children = Array.isArray(rec.children)
      ? rec.children.filter((c) => Boolean(c) && typeof c === 'object')
      : [];

    if (children.length === 0 || nextIds.length >= effectiveMaxDepth) {
      const idPath = nextIds.join('/');
      if (!seenPaths.has(idPath)) {
        seenPaths.add(idPath);
        leaves.push({
          idPath,
          labelPath: nextNames.join(' > '),
        });
      }
      return;
    }

    for (const child of children) {
      walk(child, nextIds, nextNames, effectiveRootId);
    }
  };

  for (const root of treePayload) {
    walk(root, [], [], null);
  }

  return leaves;
}

/**
 * Calcula a janela `_from` e `_to` de uma página VTEX garantindo estritamente `_to < 2500`
 * (respeitando o limite arquitetural de 2.500 produtos por query do VTEX Search).
 * Retorna `null` quando a página solicitada ultrapassa a janela máxima de 2.500 itens.
 */
export function computeVtexSafePageWindow(
  pageIndex: number,
  pageSize = VTEX_DEFAULT_PAGE_SIZE,
): { from: number; to: number } | null {
  if (!Number.isFinite(pageIndex) || pageIndex < 0) return null;
  const safeSize = Math.max(1, Math.min(50, Math.floor(pageSize)));
  const from = Math.floor(pageIndex) * safeSize;
  if (from >= VTEX_MAX_SEARCH_WINDOW_ITEMS) {
    return null;
  }
  const to = Math.min(from + safeSize - 1, VTEX_MAX_SEARCH_WINDOW_ITEMS - 1);
  if (to < from) return null;
  return { from, to };
}

/**
 * Extrai registros unificados de `store_sku_index`, registros legados de `store_ean_index`
 * e ofertas de `market_price_cache` a partir de uma página de produtos VTEX (`mambo`, `naturaldaterra` ou `oba`).
 */
export function parseVtexProductsPageForIndex(params: {
  network: StoreSkuIndexNetworkSlug;
  payload: unknown;
  nowIso: string;
  fallbackCategoryLabel?: string;
  taxonomyMatcher?: StoreCategoryTaxonomyMatcher | null;
  preferredSellerId?: string;
  rankOffset?: number;
}): {
  productsScanned: number;
  indexRecords: StoreEanIndexRecord[];
  skuRecords: StoreSkuIndexRecord[];
  offers: IndexedMarketOfferUpsert[];
} {
  if (!Array.isArray(params.payload)) {
    return { productsScanned: 0, indexRecords: [], skuRecords: [], offers: [] };
  }

  const baseOrigin = resolveVtexNetworkConfig(params.network).baseUrl;
  const nowMs = Date.parse(params.nowIso) || Date.now();
  const baseRankOffset =
    typeof params.rankOffset === 'number' && Number.isFinite(params.rankOffset) && params.rankOffset >= 0
      ? Math.floor(params.rankOffset)
      : 0;
  const indexByEan = new Map<string, StoreEanIndexRecord>();
  const skuByDocId = new Map<string, StoreSkuIndexRecord>();
  const offers: IndexedMarketOfferUpsert[] = [];
  let productsScanned = 0;

  for (let rawIdx = 0; rawIdx < params.payload.length; rawIdx += 1) {
    const rawProd = params.payload[rawIdx];
    if (!rawProd || typeof rawProd !== 'object') continue;
    const prod = rawProd as Record<string, unknown>;
    const productName = readStr(prod, ['productName', 'productTitle', 'name']);
    const productId =
      readStr(prod, ['productId']) ||
      (typeof prod.productId === 'number' ? String(prod.productId) : '');
    if (!productName || !productId) continue;
    productsScanned += 1;
    const categoryRank = baseRankOffset + rawIdx + 1;

    const brand = readStr(prod, ['brand']) || undefined;
    const categoryPath =
      Array.isArray(prod.categories) && typeof prod.categories[0] === 'string'
        ? prod.categories[0].replace(/^\/+|\/+$/g, '').replace(/\//g, ' > ')
        : params.fallbackCategoryLabel;
    const sourceUrl =
      sanitizeHttpsUrl(prod.link, baseOrigin) ??
      (readStr(prod, ['linkText'])
        ? sanitizeHttpsUrl(`${baseOrigin}/${readStr(prod, ['linkText'])}/p`)
        : null);

    const items = Array.isArray(prod.items)
      ? prod.items.filter(
          (it): it is Record<string, unknown> => Boolean(it) && typeof it === 'object',
        )
      : [];

    for (const sku of items) {
      const storeSkuId =
        readStr(sku, ['itemId']) ||
        (typeof sku.itemId === 'number' ? String(sku.itemId) : '') ||
        productId;
      const storeProductName = readStr(sku, ['nameComplete', 'name']) || productName;

      let rawEan = readStr(sku, ['ean']);
      if (!rawEan && Array.isArray(sku.referenceId)) {
        for (const ref of sku.referenceId) {
          if (ref && typeof ref === 'object') {
            const val = readStr(ref as Record<string, unknown>, ['Value']);
            if (extractValidIndustrializedGtin(val)) {
              rawEan = val;
              break;
            }
          }
        }
      }
      const rawEanDigits = rawEan.replace(/\D/g, '').trim();
      const unitNorm =
        typeof sku.measurementUnit === 'string' ? sku.measurementUnit.trim().toLowerCase() : '';
      const rawUnitMultiplier = readPositiveNumberOrNull(sku.unitMultiplier);
      const isObaWeighableInternalEan =
        params.network === 'oba' &&
        (unitNorm === 'kg' ||
          unitNorm === 'g' ||
          (rawUnitMultiplier !== null && rawUnitMultiplier < 1)) &&
        (!rawEanDigits || rawEanDigits.length < 8 || rawEanDigits.startsWith('2'));

      const validEan = isObaWeighableInternalEan ? null : extractValidIndustrializedGtin(rawEan);
      const strictGs1Gtin =
        isObaWeighableInternalEan || !rawEan ? null : validateGs1Gtin(rawEan).gtin_valido;

      if (validEan && isStoreEanIndexedNetwork(params.network) && !indexByEan.has(validEan)) {
        indexByEan.set(validEan, {
          ean: validEan,
          network: params.network,
          store_sku_id: storeSkuId,
          product_id: productId,
          store_product_name: storeProductName.slice(0, 260),
          updated_at: params.nowIso,
        });
      }

      // Extrai preço vigente e mídia priorizando o seller do hub SP quando disponível
      const sellers = Array.isArray(sku.sellers)
        ? sku.sellers.filter(
            (s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object',
          )
        : [];
      const preferredSeller = params.preferredSellerId
        ? sellers.find(
            (s) =>
              readStr(s, ['sellerId']).toLowerCase() === params.preferredSellerId!.toLowerCase(),
          ) ?? null
        : null;
      const defaultSeller =
        preferredSeller ?? sellers.find((s) => s.sellerDefault === true) ?? sellers[0] ?? null;
      const commOffer =
        defaultSeller &&
        defaultSeller.commertialOffer &&
        typeof defaultSeller.commertialOffer === 'object'
          ? (defaultSeller.commertialOffer as Record<string, unknown>)
          : null;
      const tieredPrices = extractVtexThreeTierPrices(commOffer);
      const effectivePrice = tieredPrices.price;
      const regularPriceForSku = tieredPrices.regular_price;
      const availQty =
        typeof commOffer?.AvailableQuantity === 'number' ? commOffer.AvailableQuantity : null;
      const available =
        typeof commOffer?.IsAvailable === 'boolean'
          ? commOffer.IsAvailable
          : availQty !== null
            ? availQty > 0
            : effectivePrice !== null;
      const firstImg =
        Array.isArray(sku.images) && sku.images[0] && typeof sku.images[0] === 'object'
          ? sanitizeHttpsUrl((sku.images[0] as Record<string, unknown>).imageUrl, baseOrigin)
          : null;

      const skuRec = normalizeStoreSkuIndexRecord(
        {
          network: params.network,
          store_sku_id: storeSkuId,
          product_id: productId,
          gtin: strictGs1Gtin,
          ...(params.network === 'oba'
            ? {
                raw_ean: rawEanDigits || null,
                is_internal_weighable_ean: isObaWeighableInternalEan,
              }
            : {}),
          store_product_name: storeProductName,
          store_category_path: categoryPath ?? null,
          measurement_unit: sku.measurementUnit ?? null,
          unit_multiplier: sku.unitMultiplier ?? null,
          price: effectivePrice,
          regular_price: regularPriceForSku,
          promo_price: tieredPrices.promo_price,
          loyalty_price: tieredPrices.loyalty_price,
          in_stock: available,
          image_url: firstImg,
          product_url: sourceUrl,
          category_rank: categoryRank,
          updated_at: params.nowIso,
          last_seen_at: params.nowIso,
          stale_marked_at: null,
        },
        {
          taxonomyMatcher: params.taxonomyMatcher,
          nowIso: params.nowIso,
          baseOrigin,
        },
      );
      if (skuRec) {
        const skuDocId = buildStoreSkuIndexDocId(skuRec.network, skuRec.store_sku_id);
        const existingSku = skuByDocId.get(skuDocId);
        if (!existingSku) {
          skuByDocId.set(skuDocId, skuRec);
        } else {
          const bestRank = mergeMinCategoryRank(existingSku.category_rank, skuRec.category_rank);
          if (bestRank !== existingSku.category_rank) {
            skuByDocId.set(skuDocId, { ...existingSku, category_rank: bestRank });
          }
        }
      }

      if (effectivePrice !== null) {
        const regularPrice = regularPriceForSku ?? effectivePrice;
        const keyBasis = validEan ?? storeSkuId;
        const docId = sanitizeFirestoreDocId(`${params.network}__${keyBasis}`);

        offers.push({
          docId,
          rede_slug: params.network,
          market: params.network,
          descricao: storeProductName.slice(0, 260),
          product_name: storeProductName.slice(0, 260),
          ...(validEan ? { gtin: validEan, ean: validEan } : {}),
          sku: storeSkuId,
          product_id: productId,
          ...(brand ? { brand } : {}),
          effective_price: effectivePrice,
          preco: effectivePrice,
          price: effectivePrice,
          regular_price: regularPrice,
          promo_price: tieredPrices.promo_price,
          loyalty_price: tieredPrices.loyalty_price,
          available,
          ...(firstImg ? { image_url: firstImg } : {}),
          ...(sourceUrl ? { source_url: sourceUrl } : {}),
          ...(categoryPath ? { store_category_path: categoryPath } : {}),
          source: 'store_ean_index_sync',
          cachedAt: nowMs,
          cached_at: params.nowIso,
          updated_at: params.nowIso,
        });
      }
    }
  }

  return {
    productsScanned,
    indexRecords: Array.from(indexByEan.values()),
    skuRecords: Array.from(skuByDocId.values()),
    offers,
  };
}

/**
 * Extrai o `buildId` e/ou `pageProps.product.ean` de uma resposta HTML ou JSON `_next/data` do Pão de Açúcar.
 */
export function extractGpaNextProductDetail(rawBody: string): {
  buildId: string | null;
  ean: string | null;
  sku: string | null;
  productId: string | null;
  name: string | null;
  price: number | null;
  regularPrice: number | null;
  promoPrice: number | null;
  loyaltyPrice: number | null;
  available: boolean | null;
} {
  if (!rawBody) {
    return {
      buildId: null,
      ean: null,
      sku: null,
      productId: null,
      name: null,
      price: null,
      regularPrice: null,
      promoPrice: null,
      loyaltyPrice: null,
      available: null,
    };
  }

  let jsonObj: Record<string, unknown> | null = null;
  let buildId: string | null = null;

  const trimmed = rawBody.trim();
  if (trimmed.startsWith('{')) {
    try {
      jsonObj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      jsonObj = null;
    }
  } else {
    const match = rawBody.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    if (match && match[1]) {
      try {
        const parsed = JSON.parse(match[1]) as Record<string, unknown>;
        buildId = readStr(parsed, ['buildId']) || null;
        const props = parsed.props as Record<string, unknown> | undefined;
        jsonObj = props ?? parsed;
      } catch {
        jsonObj = null;
      }
    }
  }

  if (!jsonObj) {
    return {
      buildId,
      ean: null,
      sku: null,
      productId: null,
      name: null,
      price: null,
      regularPrice: null,
      promoPrice: null,
      loyaltyPrice: null,
      available: null,
    };
  }

  const pageProps =
    (jsonObj.pageProps as Record<string, unknown> | undefined) ??
    ((jsonObj.props as Record<string, unknown> | undefined)?.pageProps as
      | Record<string, unknown>
      | undefined) ??
    jsonObj;

  const prod =
    pageProps && typeof pageProps.product === 'object' && pageProps.product !== null
      ? (pageProps.product as Record<string, unknown>)
      : null;

  if (!prod) {
    return {
      buildId,
      ean: null,
      sku: null,
      productId: null,
      name: null,
      price: null,
      regularPrice: null,
      promoPrice: null,
      loyaltyPrice: null,
      available: null,
    };
  }

  const ean = extractValidIndustrializedGtin(prod.ean ?? prod.gtin ?? prod.barcode);
  const sku =
    readStr(prod, ['sku']) ||
    (typeof prod.sku === 'number' ? String(prod.sku) : null);
  const productId =
    readStr(prod, ['id']) ||
    (typeof prod.id === 'number' ? String(prod.id) : null);
  const name = readStr(prod, ['name', 'title']) || null;

  const sellInfos = Array.isArray(prod.sellInfos)
    ? prod.sellInfos.filter(
        (s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object',
      )
    : [];
  const sell0 = sellInfos[0] ?? null;
  const tiered = extractGpaThreeTierPrices(prod);
  const available =
    typeof sell0?.stock === 'boolean'
      ? sell0.stock
      : typeof sell0?.stock === 'number'
        ? sell0.stock > 0
        : typeof prod.stock === 'boolean'
          ? prod.stock
          : null;

  return {
    buildId,
    ean,
    sku,
    productId,
    name,
    price: tiered.price,
    regularPrice: tiered.regular_price,
    promoPrice: tiered.promo_price,
    loyaltyPrice: tiered.loyalty_price,
    available,
  };
}

/**
 * Converte uma URL de detalhe do Pão de Açúcar (`https://www.paodeacucar.com/produto/463527/slug`)
 * para a rota JSON enxuta `/_next/data/<buildId>/produto/463527/slug.json`.
 */
export function buildGpaNextDataProductUrl(
  urlDetails: string,
  buildId: string,
): string | null {
  try {
    const parsed = new URL(urlDetails, 'https://www.paodeacucar.com');
    const safePath = parsed.pathname.replace(/\/+$/, '');
    if (!safePath.startsWith('/produto/')) return null;
    const safeBuildId = encodeURIComponent(buildId.trim());
    const target = `https://www.paodeacucar.com/_next/data/${safeBuildId}${safePath}.json`;
    return assertAllowedRetailerEndpointUrl(target);
  } catch {
    return null;
  }
}

function sanitizeShopifyRetailerBrand(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const norm = trimmed
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!norm || norm === 'st marche' || norm === 'marche' || norm === 'default' || norm === 'outros') {
    return null;
  }
  return trimmed;
}

const SHOPIFY_NUTRITIONAL_GRAMS_FOLLOWING_PATTERN =
  /^[\s\-/]*(?:de\s+)?(?:proteinas?|protein|prot\b|colagenos?|collagen|fibras?|acucar(?:es)?|carboidratos?|carb(?:s)?|bcaa|creatina|cafeina|sodio|gorduras?)\b/i;

const SHOPIFY_FUNCTIONAL_PRECEDING_PATTERN =
  /\b(?:whey|colageno|collagen|proteina|protein)\s*$/i;

export function extractCommercialMeasureFromTitleForShopify(title: string): {
  measurement_unit: string | null;
  unit_multiplier: number | null;
} {
  if (!title || !title.trim()) {
    return { measurement_unit: null, unit_multiplier: null };
  }

  // Normaliza acentos antes de aplicar fronteiras ASCII estritas (`(?![a-z])`),
  // evitando falsos positivos como "14 Grãos" -> "14 graos" casando "gr" antes de "ã".
  const folded = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  // 1) Volume: exige fronteira estrita após a unidade e prioriza a última medida válida de embalagem
  const volMatches = Array.from(
    folded.matchAll(/(?<![a-z0-9])(\d+(?:[.,]\d+)?)\s*(ml|l|lt|litros?)(?![a-z])/gi),
  );
  let lastValidVol: { measurement_unit: string; unit_multiplier: number } | null = null;
  for (const m of volMatches) {
    const val = Number.parseFloat(m[1]!.replace(',', '.'));
    if (!Number.isFinite(val) || val <= 0) continue;
    const unitRaw = m[2]!.toLowerCase();
    lastValidVol = {
      measurement_unit: unitRaw === 'ml' ? 'ml' : 'l',
      unit_multiplier: val,
    };
  }
  if (lastValidVol) {
    return lastValidVol;
  }

  // 2) Massa: exige fronteira estrita após a unidade, descarta gramas nutricionais/funcionais
  // e prioriza a última medida válida de embalagem.
  const massMatches = Array.from(
    folded.matchAll(/(?<![a-z0-9])(\d+(?:[.,]\d+)?)\s*(kg|g|gr|gramas?)(?![a-z])/gi),
  );
  const validMassCandidates: Array<{
    measurement_unit: string;
    unit_multiplier: number;
    isFunctionalPreceded: boolean;
  }> = [];

  for (const m of massMatches) {
    const val = Number.parseFloat(m[1]!.replace(',', '.'));
    if (!Number.isFinite(val) || val <= 0) continue;
    const unitRaw = m[2]!.toLowerCase();
    const unit = unitRaw === 'kg' ? 'kg' : 'g';
    const matchIndex = m.index ?? 0;
    const beforeMatch = folded.slice(Math.max(0, matchIndex - 24), matchIndex);
    const afterMatch = folded.slice(matchIndex + m[0].length);

    if (unit === 'g' && SHOPIFY_NUTRITIONAL_GRAMS_FOLLOWING_PATTERN.test(afterMatch)) {
      continue;
    }

    const isFunctionalPreceded =
      unit === 'g' && SHOPIFY_FUNCTIONAL_PRECEDING_PATTERN.test(beforeMatch);

    validMassCandidates.push({
      measurement_unit: unit,
      unit_multiplier: val,
      isFunctionalPreceded,
    });
  }

  if (validMassCandidates.length === 0) {
    return { measurement_unit: null, unit_multiplier: null };
  }

  const nonFunctionalCandidates = validMassCandidates.filter((c) => !c.isFunctionalPreceded);
  const pool = nonFunctionalCandidates.length > 0 ? nonFunctionalCandidates : validMassCandidates;
  const chosen = pool[pool.length - 1]!;
  return {
    measurement_unit: chosen.measurement_unit,
    unit_multiplier: chosen.unit_multiplier,
  };
}

function normalizeShopifyCategoryRankKey(productType: string | undefined | null): string {
  if (!productType) return '__sem_categoria__';
  const cleaned = productType
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || '__sem_categoria__';
}

/**
 * Extrai registros unificados de `store_sku_index` (`stmarche__${store_sku_id}`, com `gtin: null`
 * quando `variants[0].barcode` vem vazio) e ofertas de atualização em lote do St. Marche
 * via Shopify `/products.json?limit=250&page=...` — sem loop de EAN e sem chamadas de IA.
 * O `category_rank` reinicia em `1` por categoria/coleção (`product_type`) preservando a ordem nativa.
 */
export function parseStMarcheProductsBatchPage(params: {
  payload: unknown;
  nowIso: string;
  deparaBySku?: ReadonlyMap<string, { catalog_id: string | null; product_type_key: string | null }>;
  taxonomyMatcher?: StoreCategoryTaxonomyMatcher | null;
  rankOffset?: number;
  rankCounterByCategory?: Map<string, number>;
}): {
  productsScanned: number;
  skuRecords: StoreSkuIndexRecord[];
  offers: IndexedMarketOfferUpsert[];
} {
  if (!params.payload || typeof params.payload !== 'object' || Array.isArray(params.payload)) {
    return { productsScanned: 0, skuRecords: [], offers: [] };
  }
  const rawProducts = (params.payload as Record<string, unknown>).products;
  if (!Array.isArray(rawProducts)) {
    return { productsScanned: 0, skuRecords: [], offers: [] };
  }

  const nowMs = Date.parse(params.nowIso) || Date.now();
  const baseRankOffset =
    typeof params.rankOffset === 'number' && Number.isFinite(params.rankOffset) && params.rankOffset >= 0
      ? Math.floor(params.rankOffset)
      : 0;
  const categoryCounters = params.rankCounterByCategory ?? new Map<string, number>();
  const skuByDocId = new Map<string, StoreSkuIndexRecord>();
  const offers: IndexedMarketOfferUpsert[] = [];
  let productsScanned = 0;

  for (let rawIdx = 0; rawIdx < rawProducts.length; rawIdx += 1) {
    const rawProd = rawProducts[rawIdx];
    if (!rawProd || typeof rawProd !== 'object') continue;
    const prod = rawProd as Record<string, unknown>;
    const title = readStr(prod, ['title', 'name']);
    if (!title) continue;
    productsScanned += 1;

    const handle = readStr(prod, ['handle']);
    const productId =
      typeof prod.id === 'number' && Number.isFinite(prod.id)
        ? String(prod.id)
        : readStr(prod, ['id']);
    const brand = readStr(prod, ['vendor', 'brand']) || undefined;
    const productType = readStr(prod, ['product_type', 'type']) || undefined;

    let categoryRank: number;
    if (!params.rankCounterByCategory && baseRankOffset > 0 && !productType) {
      categoryRank = baseRankOffset + rawIdx + 1;
    } else {
      const catKey = normalizeShopifyCategoryRankKey(productType);
      const nextRank = (categoryCounters.get(catKey) ?? 0) + 1;
      categoryCounters.set(catKey, nextRank);
      categoryRank = nextRank;
    }
    const images = Array.isArray(prod.images) ? prod.images : [];
    const firstImgObj =
      images.length > 0 && images[0] && typeof images[0] === 'object'
        ? (images[0] as Record<string, unknown>)
        : null;
    const imageUrl = sanitizeHttpsUrl(
      firstImgObj?.src ?? prod.image,
      'https://www.marche.com.br',
    );
    const sourceUrl = handle
      ? sanitizeHttpsUrl(`https://www.marche.com.br/products/${encodeURIComponent(handle)}`)
      : null;

    const variants = Array.isArray(prod.variants)
      ? prod.variants.filter(
          (v): v is Record<string, unknown> => Boolean(v) && typeof v === 'object',
        )
      : [];

    for (const variant of variants) {
      const variantPrice = readPositivePrice(variant.price);
      const compareAtPrice = readPositivePrice(variant.compare_at_price);
      const tiered = resolveThreeTierPrices({
        price: variantPrice,
        regularPrice: compareAtPrice,
        promoPrice:
          variantPrice !== null && compareAtPrice !== null && variantPrice < compareAtPrice
            ? variantPrice
            : null,
        loyaltyPrice: null,
      });
      const effectivePrice = tiered.price;
      const regularPrice = tiered.regular_price;
      const available =
        typeof variant.available === 'boolean'
          ? variant.available
          : typeof variant.inventory_quantity === 'number' &&
              Number.isFinite(variant.inventory_quantity)
            ? variant.inventory_quantity > 0
            : effectivePrice !== null;
      const variantId =
        typeof variant.id === 'number' && Number.isFinite(variant.id)
          ? String(variant.id)
          : readStr(variant, ['id']);
      const internalSku =
        readStr(variant, ['sku']) || variantId || productId || handle;
      if (!internalSku) continue;

      const deparaMatch =
        params.deparaBySku?.get(internalSku) ??
        (variantId ? params.deparaBySku?.get(variantId) : undefined) ??
        (productId ? params.deparaBySku?.get(productId) : undefined);

      const validGtin = validateGs1Gtin(
        (variant.barcode ?? prod.barcode ?? prod.ean ?? '') as string | number,
      ).gtin_valido;

      // No Shopify, `variant.weight` / `variant.grams` representam peso bruto logístico (frete)
      // inclusive em líquidos (vinhos, azeites, detergentes, bebidas). Extrair unidade comercial do título
      // evita envenenar o gate físico da Camada 3 com `measurement_unit: 'kg'/'g'`.
      const titleMeasure = extractCommercialMeasureFromTitleForShopify(title);
      const cleanShopifyBrand = sanitizeShopifyRetailerBrand(brand);

      const skuRec = normalizeStoreSkuIndexRecord(
        {
          network: 'stmarche',
          store_sku_id: internalSku,
          product_id: productId || null,
          gtin: validGtin,
          store_product_name: title,
          brand: cleanShopifyBrand,
          store_category_path: productType ?? null,
          measurement_unit: titleMeasure.measurement_unit,
          unit_multiplier: titleMeasure.unit_multiplier,
          price: effectivePrice,
          regular_price: regularPrice,
          promo_price: tiered.promo_price,
          loyalty_price: null,
          in_stock: available,
          image_url: imageUrl,
          product_url: sourceUrl,
          mapped_product_type_key: deparaMatch?.product_type_key ?? null,
          category_rank: categoryRank,
          updated_at: params.nowIso,
          last_seen_at: params.nowIso,
          stale_marked_at: null,
        },
        {
          taxonomyMatcher: params.taxonomyMatcher,
          nowIso: params.nowIso,
          baseOrigin: 'https://www.marche.com.br',
        },
      );
      if (skuRec) {
        const skuDocId = buildStoreSkuIndexDocId('stmarche', skuRec.store_sku_id);
        const existingSku = skuByDocId.get(skuDocId);
        if (!existingSku || (!existingSku.in_stock && skuRec.in_stock)) {
          const bestRank = mergeMinCategoryRank(existingSku?.category_rank, skuRec.category_rank);
          skuByDocId.set(skuDocId, { ...skuRec, category_rank: bestRank });
        } else {
          const bestRank = mergeMinCategoryRank(existingSku.category_rank, skuRec.category_rank);
          if (bestRank !== existingSku.category_rank) {
            skuByDocId.set(skuDocId, { ...existingSku, category_rank: bestRank });
          }
        }
      }

      if (effectivePrice === null) continue;

      const docId = sanitizeFirestoreDocId(`stmarche__${internalSku}`);
      offers.push({
        docId,
        rede_slug: 'stmarche',
        market: 'stmarche',
        descricao: title.slice(0, 260),
        product_name: title.slice(0, 260),
        sku: internalSku,
        ...(deparaMatch?.catalog_id ? { product_id: deparaMatch.catalog_id } : productId ? { product_id: productId } : {}),
        ...(brand ? { brand } : {}),
        effective_price: effectivePrice,
        preco: effectivePrice,
        price: effectivePrice,
        regular_price: regularPrice ?? effectivePrice,
        promo_price: tiered.promo_price,
        loyalty_price: null,
        available,
        ...(imageUrl ? { image_url: imageUrl } : {}),
        ...(sourceUrl ? { source_url: sourceUrl } : {}),
        ...(productType ? { store_category_path: productType } : {}),
        source: 'stmarche_products_batch',
        cachedAt: nowMs,
        cached_at: params.nowIso,
        updated_at: params.nowIso,
      });
    }
  }

  return { productsScanned, skuRecords: Array.from(skuByDocId.values()), offers };
}

/**
 * Extrai registros unificados de `store_sku_index` (`stmarche__${store_sku_id}`, com `gtin: null`
 * quando o barcode vem ausente) a partir do Shopify Predictive Search (`/search/suggest.json`).
 */
export function parseStMarcheSuggestPayloadForSkuIndex(params: {
  payload: unknown;
  nowIso: string;
  taxonomyMatcher?: StoreCategoryTaxonomyMatcher | null;
}): {
  productsScanned: number;
  skuRecords: StoreSkuIndexRecord[];
  offers: IndexedMarketOfferUpsert[];
} {
  if (!params.payload || typeof params.payload !== 'object' || Array.isArray(params.payload)) {
    return { productsScanned: 0, skuRecords: [], offers: [] };
  }
  const obj = params.payload as Record<string, unknown>;
  const rawProducts = (
    (obj.resources as Record<string, unknown> | undefined)?.results as
      | Record<string, unknown>
      | undefined
  )?.products;
  if (!Array.isArray(rawProducts)) {
    return { productsScanned: 0, skuRecords: [], offers: [] };
  }

  const nowMs = Date.parse(params.nowIso) || Date.now();
  const skuByDocId = new Map<string, StoreSkuIndexRecord>();
  const offers: IndexedMarketOfferUpsert[] = [];
  let productsScanned = 0;

  for (const rawItem of rawProducts) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const rec = rawItem as Record<string, unknown>;
    const title = readStr(rec, ['title', 'name']);
    if (!title) continue;
    productsScanned += 1;

    const firstVar =
      Array.isArray(rec.variants) && rec.variants[0] && typeof rec.variants[0] === 'object'
        ? (rec.variants[0] as Record<string, unknown>)
        : null;
    const productId =
      typeof rec.id === 'number' && Number.isFinite(rec.id)
        ? String(rec.id)
        : readStr(rec, ['id']) || null;
    const handle = readStr(rec, ['handle']);
    const internalSku =
      readStr(firstVar, ['sku']) ||
      (typeof firstVar?.id === 'number' ? String(firstVar.id) : readStr(firstVar, ['id'])) ||
      readStr(rec, ['sku', 'handle']) ||
      productId;
    if (!internalSku) continue;

    const rawPrice =
      readPositivePrice(firstVar?.price) ??
      readPositivePrice(rec.price) ??
      readPositivePrice(rec.price_min);
    const rawCompareAt =
      readPositivePrice(firstVar?.compare_at_price) ??
      readPositivePrice(rec.compare_at_price_max);
    const tiered = resolveThreeTierPrices({
      price: rawPrice,
      regularPrice: rawCompareAt,
      promoPrice:
        rawPrice !== null && rawCompareAt !== null && rawPrice < rawCompareAt ? rawPrice : null,
      loyaltyPrice: null,
    });
    const effectivePrice = tiered.price;
    const regularPrice = tiered.regular_price;
    const available =
      typeof firstVar?.available === 'boolean'
        ? firstVar.available
        : typeof rec.available === 'boolean'
          ? rec.available
          : effectivePrice !== null;
    const imageUrl = sanitizeHttpsUrl(
      rec.image ??
        (rec.featured_image && typeof rec.featured_image === 'object'
          ? (rec.featured_image as Record<string, unknown>).url
          : null),
      'https://www.marche.com.br',
    );
    const productUrl =
      sanitizeHttpsUrl(rec.url, 'https://www.marche.com.br') ??
      (handle
        ? sanitizeHttpsUrl(`https://www.marche.com.br/products/${encodeURIComponent(handle)}`)
        : null);
    const productType = readStr(rec, ['type', 'product_type']) || null;
    const brand = readStr(rec, ['vendor', 'brand']) || undefined;
    const validGtin = validateGs1Gtin(
      (firstVar?.barcode ?? rec.barcode ?? rec.ean ?? '') as string | number,
    ).gtin_valido;
    const titleMeasure = extractCommercialMeasureFromTitleForShopify(title);
    const cleanShopifyBrand = sanitizeShopifyRetailerBrand(brand);

    const skuRec = normalizeStoreSkuIndexRecord(
      {
        network: 'stmarche',
        store_sku_id: internalSku,
        product_id: productId,
        gtin: validGtin,
        store_product_name: title,
        brand: cleanShopifyBrand,
        store_category_path: productType,
        measurement_unit: titleMeasure.measurement_unit,
        unit_multiplier: titleMeasure.unit_multiplier,
        price: effectivePrice,
        regular_price: regularPrice,
        promo_price: tiered.promo_price,
        loyalty_price: null,
        in_stock: available,
        image_url: imageUrl,
        product_url: productUrl,
        updated_at: params.nowIso,
        last_seen_at: params.nowIso,
        stale_marked_at: null,
      },
      {
        taxonomyMatcher: params.taxonomyMatcher,
        nowIso: params.nowIso,
        baseOrigin: 'https://www.marche.com.br',
      },
    );
    if (skuRec) {
      const skuDocId = buildStoreSkuIndexDocId('stmarche', skuRec.store_sku_id);
      const existingSku = skuByDocId.get(skuDocId);
      if (!existingSku || (!existingSku.in_stock && skuRec.in_stock)) {
        skuByDocId.set(skuDocId, skuRec);
      }
    }

    if (effectivePrice !== null) {
      offers.push({
        docId: sanitizeFirestoreDocId(`stmarche__${internalSku}`),
        rede_slug: 'stmarche',
        market: 'stmarche',
        descricao: title.slice(0, 260),
        product_name: title.slice(0, 260),
        sku: internalSku,
        ...(productId ? { product_id: productId } : {}),
        ...(brand ? { brand } : {}),
        effective_price: effectivePrice,
        preco: effectivePrice,
        price: effectivePrice,
        regular_price: regularPrice ?? effectivePrice,
        promo_price: tiered.promo_price,
        loyalty_price: null,
        available,
        ...(imageUrl ? { image_url: imageUrl } : {}),
        ...(productUrl ? { source_url: productUrl } : {}),
        ...(productType ? { store_category_path: productType } : {}),
        source: 'stmarche_products_batch',
        cachedAt: nowMs,
        cached_at: params.nowIso,
        updated_at: params.nowIso,
      });
    }
  }

  return { productsScanned, skuRecords: Array.from(skuByDocId.values()), offers };
}

async function fetchTextSafe(params: {
  network?: StoreSkuIndexNetworkSlug;
  url: string;
  method?: 'GET' | 'POST';
  body?: Record<string, unknown>;
  origin?: string;
  referer?: string;
  acceptKind?: 'json' | 'html';
  extraHeaders?: Record<string, string>;
  fetchFn: FetchLike;
  timeoutMs: number;
}): Promise<{
  ok: boolean;
  status: number;
  text: string;
  causeCode?: string | null;
  errorMessage?: string | null;
}> {
  const safeUrl = assertAllowedRetailerEndpointUrl(params.url);
  const safeDiagUrl = sanitizeUrlForDiagnostics(safeUrl) ?? 'unknown';
  const netLabel = params.network ?? 'unknown';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);
  try {
    const mergedExtraHeaders: Record<string, string> = {
      ...(params.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      ...(params.extraHeaders ?? {}),
    };
    const headers = buildCleanBrowserHeaders({
      acceptKind: params.acceptKind ?? 'json',
      origin: params.origin,
      referer: params.referer,
      ...(Object.keys(mergedExtraHeaders).length > 0 ? { extraHeaders: mergedExtraHeaders } : {}),
    });
    const res = await params.fetchFn(safeUrl, {
      method: params.method ?? 'GET',
      headers,
      ...(params.body ? { body: JSON.stringify(params.body) } : {}),
      signal: controller.signal,
    });
    const text = await res.text();
    const ok = res.ok || res.status === 206;
    if (!ok && res.status >= 500) {
      console.error(
        `[store-sku-index] network=${netLabel} url=${safeDiagUrl} http_status=${res.status} cause_code=HTTP_${res.status}`,
      );
    }
    return {
      ok,
      status: res.status,
      text,
      causeCode: ok ? null : `HTTP_${res.status}`,
      errorMessage: ok ? null : `HTTP ${res.status}`,
    };
  } catch (err) {
    const details = formatNetworkErrorDetails(err);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const causeCode = details.cause_code ?? (isAbort ? 'TIMEOUT' : 'NETWORK_ERROR');
    console.error(
      `[store-sku-index] network=${netLabel} url=${safeDiagUrl} http_status=null cause_code=${causeCode} cause_errno=${details.cause_errno ?? 'null'} cause_syscall=${details.cause_syscall ?? 'null'} cause_message=${JSON.stringify(details.cause_message)} message=${JSON.stringify(details.message)}`,
    );
    return {
      ok: false,
      status: 0,
      text: '',
      causeCode,
      errorMessage: details.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

type BatchPacedFetch = (params: {
  url: string;
  method?: 'GET' | 'POST';
  body?: Record<string, unknown>;
  origin?: string;
  referer?: string;
  acceptKind?: 'json' | 'html';
  extraHeaders?: Record<string, string>;
}) => Promise<{
  ok: boolean;
  status: number;
  text: string;
  causeCode?: string | null;
  errorMessage?: string | null;
}>;

/**
 * Serializa todas as requisições de uma mesma rede (concorrência estrita 1)
 * e aplica jitter humano aleatório (1200 ms a 2800 ms) entre requisições consecutivas.
 */
function createSequentialNetworkFetcher(params: {
  network?: StoreSkuIndexNetworkSlug;
  fetchFn: FetchLike;
  timeoutMs: number;
  minJitterMs: number;
  maxJitterMs: number;
  jitterRandomFn?: () => number;
  jitterSleepFn?: (ms: number) => Promise<void>;
}): BatchPacedFetch {
  let requestCount = 0;
  let chain: Promise<void> = Promise.resolve();

  return async (req) => {
    let release!: () => void;
    const prev = chain;
    chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      if (requestCount > 0 && params.maxJitterMs > 0) {
        await waitHumanJitter({
          minMs: params.minJitterMs,
          maxMs: params.maxJitterMs,
          randomFn: params.jitterRandomFn,
          sleepFn: params.jitterSleepFn,
        });
      }
      requestCount += 1;
      return await fetchTextSafe({
        ...req,
        network: params.network,
        fetchFn: params.fetchFn,
        timeoutMs: params.timeoutMs,
      });
    } finally {
      release();
    }
  };
}

export class FirestoreStoreSkuIndexStore implements StoreSkuIndexStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async upsertSkuRecordsBatch(records: ReadonlyArray<StoreSkuIndexRecord>): Promise<number> {
    const stats = await this.upsertSkuRecordsBatchWithStats(records);
    return stats.total;
  }

  private readonly manualOverrideCache = new Map<
    StoreSkuIndexNetworkSlug,
    { expiresAtMs: number; ids: Set<string> }
  >();
  private readonly gtinMapCache = new Map<
    StoreSkuIndexNetworkSlug,
    { expiresAtMs: number; map: Map<string, string> }
  >();

  async loadManualOverrideDocIdsForNetwork(network: StoreSkuIndexNetworkSlug): Promise<Set<string>> {
    const nowMs = Date.now();
    const cached = this.manualOverrideCache.get(network);
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.ids;
    }
    const snap = await this.db
      .collection(STORE_SKU_INDEX_COLLECTION)
      .where('network', '==', network)
      .where('manual_override', '==', true)
      .select()
      .get();
    const ids = new Set(snap.docs.map((doc) => doc.id));
    this.manualOverrideCache.set(network, {
      expiresAtMs: nowMs + MANUAL_OVERRIDE_CACHE_TTL_MS,
      ids,
    });
    return ids;
  }

  async loadExistingGtinsBySkuIds(
    network: StoreSkuIndexNetworkSlug,
    skuIds: ReadonlyArray<string>,
  ): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const uniqueIds = Array.from(
      new Set(skuIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (uniqueIds.length === 0) return map;

    for (let i = 0; i < uniqueIds.length; i += FIRESTORE_WRITE_BATCH_CHUNK) {
      const slice = uniqueIds.slice(i, i + FIRESTORE_WRITE_BATCH_CHUNK);
      const refs = slice.map((skuId) =>
        this.db.collection(STORE_SKU_INDEX_COLLECTION).doc(buildStoreSkuIndexDocId(network, skuId)),
      );
      const snaps = await this.db.getAll(...refs).catch(() => null);
      if (!snaps) continue;
      for (let idx = 0; idx < snaps.length; idx += 1) {
        const snap = snaps[idx];
        if (!snap?.exists) continue;
        const data = (snap.data() as Record<string, unknown> | undefined) ?? {};
        const gtin = typeof data.gtin === 'string' ? data.gtin.trim() : '';
        const skuId =
          typeof data.store_sku_id === 'string' && data.store_sku_id.trim()
            ? data.store_sku_id.trim()
            : slice[idx]!;
        if (skuId && gtin) {
          map.set(skuId, gtin);
        }
      }
    }
    return map;
  }

  async loadExistingGtinMapForNetwork(network: StoreSkuIndexNetworkSlug): Promise<Map<string, string>> {
    const nowMs = Date.now();
    const cached = this.gtinMapCache.get(network);
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.map;
    }
    const snap = await this.db
      .collection(STORE_SKU_INDEX_COLLECTION)
      .where('network', '==', network)
      .where('gtin', '>', '')
      .select('store_sku_id', 'gtin')
      .get();
    const map = new Map<string, string>();
    for (const doc of snap.docs) {
      const data = doc.data() as Record<string, unknown> | undefined;
      const skuId = typeof data?.store_sku_id === 'string' ? data.store_sku_id.trim() : '';
      const gtin = typeof data?.gtin === 'string' ? data.gtin.trim() : '';
      if (skuId && gtin) {
        map.set(skuId, gtin);
      }
    }
    this.gtinMapCache.set(network, {
      expiresAtMs: nowMs + NETWORK_GTIN_MAP_CACHE_TTL_MS,
      map,
    });
    return map;
  }

  async upsertSkuRecordsBatchWithStats(
    records: ReadonlyArray<StoreSkuIndexRecord>,
    options?: StoreSkuUpsertOptions,
  ): Promise<StoreSkuUpsertBatchStats> {
    if (records.length === 0) return { total: 0, created: 0, updated: 0, skipped: 0 };

    const dedup = new Map<string, StoreSkuIndexRecord>();
    for (const rec of records) {
      const normalized = normalizeStoreSkuIndexRecord(rec);
      if (!normalized) continue;
      const docId = buildStoreSkuIndexDocId(
        normalized.network,
        normalized.store_sku_id,
        normalized.region_key,
      );
      const prev = dedup.get(docId);
      if (prev) {
        const bestRank = mergeMinCategoryRank(prev.category_rank, normalized.category_rank);
        dedup.set(docId, {
          ...normalized,
          ...(bestRank !== null ? { category_rank: bestRank } : {}),
        });
      } else {
        dedup.set(docId, normalized);
      }
    }

    const entries = Array.from(dedup.entries());
    let created = 0;
    let updated = 0;
    let skipped = 0;
    const nowMs = Date.now();

    for (let i = 0; i < entries.length; i += FIRESTORE_WRITE_BATCH_CHUNK) {
      const slice = entries.slice(i, i + FIRESTORE_WRITE_BATCH_CHUNK);
      const refs = slice.map(([docId]) =>
        this.db.collection(STORE_SKU_INDEX_COLLECTION).doc(docId),
      );

      // Leitura em lote via `db.getAll` permite pular 100% das escritas redundantes
      // (campos comerciais inalterados + `last_seen_at` < 24h) e preservar `manual_override`.
      const existingSnaps = await this.db.getAll(...refs).catch(() => null);
      const batch = this.db.batch();
      let batchOps = 0;

      for (let idx = 0; idx < slice.length; idx += 1) {
        const [, payload] = slice[idx]!;
        const ref = refs[idx]!;
        const snapExists = existingSnaps?.[idx]?.exists === true;
        const existingData = snapExists
          ? ((existingSnaps![idx]!.data() as Record<string, unknown> | undefined) ?? null)
          : null;

        const hasManualOverride = existingData?.manual_override === true;
        const existingKey =
          typeof existingData?.mapped_product_type_key === 'string' &&
          existingData.mapped_product_type_key.trim().length > 0
            ? existingData.mapped_product_type_key.trim()
            : null;
        const canReplaceKey =
          !snapExists ||
          shouldReplaceExistingMappedTaxonomyKey({
            existingKey,
            manualOverride: hasManualOverride,
            incomingKey: payload.mapped_product_type_key,
            activeTaxonomyKeys: options?.activeTaxonomyKeys,
          });
        const preserveExistingKey = !canReplaceKey && (hasManualOverride || existingKey !== null);
        const effectiveMappedKey = preserveExistingKey
          ? existingKey
          : payload.mapped_product_type_key;

        const existingValidRank =
          typeof existingData?.category_rank === 'number' &&
          Number.isFinite(existingData.category_rank) &&
          existingData.category_rank >= 1
            ? Math.floor(existingData.category_rank)
            : null;
        const effectivePayload =
          payload.category_rank === null && existingValidRank !== null
            ? { ...payload, category_rank: existingValidRank }
            : payload;

        if (
          snapExists &&
          shouldSkipRedundantStoreSkuWrite({
            existingData,
            incomingRecord: effectivePayload as unknown as Record<string, unknown>,
            effectiveMappedProductTypeKey: effectiveMappedKey,
            nowMs,
          })
        ) {
          skipped += 1;
          continue;
        }

        if (snapExists) {
          updated += 1;
        } else {
          created += 1;
        }

        if (preserveExistingKey) {
          const {
            mapped_product_type_key: _omitPtk,
            mapping_source: _omitSource,
            ...safeUpdate
          } = effectivePayload;
          batch.set(ref, safeUpdate, { merge: true });
        } else {
          batch.set(ref, effectivePayload, { merge: true });
        }
        batchOps += 1;
      }

      if (batchOps > 0) {
        await batch.commit();
      }
    }

    return { total: created + updated, created, updated, skipped };
  }

  async markStaleSkusOutOfStock(params: {
    network: StoreSkuIndexNetworkSlug;
    staleBeforeIso: string;
    nowIso: string;
  }): Promise<StaleStockHygieneResult> {
    const staleBeforeMs = Date.parse(params.staleBeforeIso);
    const col = this.db.collection(STORE_SKU_INDEX_COLLECTION);

    // Consulta seletiva por índice composto (evita baixar 13k–14,5k docs inteiros da rede):
    // 1) Tenta `(network, in_stock == true, updated_at < staleBeforeIso)`
    // 2) Fallback para índice composto existente `(network, updated_at < staleBeforeIso)`
    let snap: FirebaseFirestore.QuerySnapshot;
    try {
      snap = await col
        .where('network', '==', params.network)
        .where('in_stock', '==', true)
        .where('updated_at', '<', params.staleBeforeIso)
        .select('in_stock', 'last_seen_at', 'updated_at')
        .limit(STALE_STOCK_HYGIENE_MAX_DOCS_PER_RUN)
        .get();
    } catch {
      snap = await col
        .where('network', '==', params.network)
        .where('updated_at', '<', params.staleBeforeIso)
        .select('in_stock', 'last_seen_at', 'updated_at')
        .limit(STALE_STOCK_HYGIENE_MAX_DOCS_PER_RUN)
        .get();
    }

    let scanned = 0;
    let alreadyOutOfStock = 0;
    const staleRefs: DocumentReference[] = [];

    for (const doc of snap.docs) {
      scanned += 1;
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      if (data.in_stock === false) {
        alreadyOutOfStock += 1;
        continue;
      }
      const lastSeenRaw = readStr(data, ['last_seen_at', 'lastSeenAt', 'updated_at', 'updatedAt']);
      const lastSeenMs = lastSeenRaw ? Date.parse(lastSeenRaw) : 0;
      if (!Number.isFinite(lastSeenMs) || lastSeenMs < staleBeforeMs) {
        staleRefs.push(doc.ref);
      }
    }

    for (let i = 0; i < staleRefs.length; i += FIRESTORE_WRITE_BATCH_CHUNK) {
      const chunk = staleRefs.slice(i, i + FIRESTORE_WRITE_BATCH_CHUNK);
      const batch = this.db.batch();
      for (const ref of chunk) {
        batch.set(
          ref,
          {
            in_stock: false,
            stale_marked_at: params.nowIso,
          },
          { merge: true },
        );
      }
      await batch.commit();
    }

    if (staleRefs.length > 0) {
      invalidateQuoteCandidatesCache();
      invalidateDiscoveryGraphCaches();
    }

    return {
      network: params.network,
      stale_before_iso: params.staleBeforeIso,
      scanned,
      marked_out_of_stock: staleRefs.length,
      already_out_of_stock: alreadyOutOfStock,
    };
  }

  async getByNetworkAndSku(
    network: StoreSkuIndexNetworkSlug,
    storeSkuId: string,
  ): Promise<StoreSkuIndexRecord | null> {
    if (!isStoreSkuIndexNetwork(network) || !storeSkuId.trim()) return null;
    const docId = buildStoreSkuIndexDocId(network, storeSkuId);
    const snap = await this.db
      .collection(STORE_SKU_INDEX_COLLECTION)
      .doc(docId)
      .get()
      .catch(() => null);
    if (!snap?.exists) return null;
    return parseStoreSkuIndexDoc((snap.data() as Record<string, unknown>) ?? {}, snap.id);
  }

  async lookupByGtin(gtin: string): Promise<StoreSkuIndexRecord[]> {
    const cleanGtin = validateGs1Gtin(gtin).gtin_valido;
    if (!cleanGtin) return [];
    const snap = await this.db
      .collection(STORE_SKU_INDEX_COLLECTION)
      .where('gtin', '==', cleanGtin)
      .limit(20)
      .get()
      .catch(() => null);
    if (!snap) return [];
    const out: StoreSkuIndexRecord[] = [];
    for (const doc of snap.docs) {
      const parsed = parseStoreSkuIndexDoc((doc.data() as Record<string, unknown>) ?? {}, doc.id);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  async listByTaxonomyKey(productTypeKey: string, limit = 500): Promise<StoreSkuIndexRecord[]> {
    const cleanKey = productTypeKey.trim().toLowerCase();
    if (!cleanKey) return [];
    const snap = await this.db
      .collection(STORE_SKU_INDEX_COLLECTION)
      .where('mapped_product_type_key', '==', cleanKey)
      .limit(limit)
      .get()
      .catch(() => null);
    if (!snap) return [];
    const out: StoreSkuIndexRecord[] = [];
    for (const doc of snap.docs) {
      const parsed = parseStoreSkuIndexDoc((doc.data() as Record<string, unknown>) ?? {}, doc.id);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  async listAllSkuEntries(limit = 5_000): Promise<StoreSkuIndexRecord[]> {
    const snap = await this.db
      .collection(STORE_SKU_INDEX_COLLECTION)
      .where('gtin', '>', '')
      .select(
        'network',
        'store_sku_id',
        'product_id',
        'gtin',
        'store_product_name',
        'in_stock',
        'price',
        'updated_at',
      )
      .limit(limit)
      .get()
      .catch(() => null);
    if (!snap) return [];
    const out: StoreSkuIndexRecord[] = [];
    for (const doc of snap.docs) {
      const parsed = parseStoreSkuIndexDoc((doc.data() as Record<string, unknown>) ?? {}, doc.id);
      if (parsed) out.push(parsed);
    }
    return out;
  }
}

export class InMemoryStoreSkuIndexStore implements StoreSkuIndexStore {
  readonly docs = new Map<string, StoreSkuIndexRecord>();

  constructor(initialRecords?: ReadonlyArray<StoreSkuIndexRecord>) {
    for (const rec of initialRecords ?? []) {
      const normalized = normalizeStoreSkuIndexRecord(rec);
      if (normalized) {
        this.docs.set(
          buildStoreSkuIndexDocId(normalized.network, normalized.store_sku_id),
          normalized,
        );
      }
    }
  }

  async upsertSkuRecordsBatch(records: ReadonlyArray<StoreSkuIndexRecord>): Promise<number> {
    const stats = await this.upsertSkuRecordsBatchWithStats(records);
    return stats.total;
  }

  async upsertSkuRecordsBatchWithStats(
    records: ReadonlyArray<StoreSkuIndexRecord>,
    options?: StoreSkuUpsertOptions,
  ): Promise<StoreSkuUpsertBatchStats> {
    let created = 0;
    let updated = 0;
    let skipped = 0;
    const dedup = new Map<string, StoreSkuIndexRecord>();
    for (const rec of records) {
      const normalized = normalizeStoreSkuIndexRecord(rec);
      if (!normalized) continue;
      const docId = buildStoreSkuIndexDocId(normalized.network, normalized.store_sku_id);
      const prev = dedup.get(docId);
      if (prev) {
        const bestRank = mergeMinCategoryRank(prev.category_rank, normalized.category_rank);
        dedup.set(docId, {
          ...normalized,
          ...(bestRank !== null ? { category_rank: bestRank } : {}),
        });
      } else {
        dedup.set(docId, normalized);
      }
    }
    for (const [docId, normalized] of dedup.entries()) {
      const existing = this.docs.get(docId);
      const existingKey =
        typeof existing?.mapped_product_type_key === 'string' &&
        existing.mapped_product_type_key.trim().length > 0
          ? existing.mapped_product_type_key.trim()
          : null;
      const hasManualOverride =
        Boolean(existing && (existing as unknown as Record<string, unknown>).manual_override === true);
      const canReplaceKey =
        !existing ||
        shouldReplaceExistingMappedTaxonomyKey({
          existingKey,
          manualOverride: hasManualOverride,
          incomingKey: normalized.mapped_product_type_key,
          activeTaxonomyKeys: options?.activeTaxonomyKeys,
        });
      const preserveExistingKey = !canReplaceKey && (hasManualOverride || existingKey !== null);
      const effectiveMappedKey = preserveExistingKey
        ? existingKey
        : normalized.mapped_product_type_key;

      if (existing) {
        const existingValidRank =
          typeof existing.category_rank === 'number' &&
          Number.isFinite(existing.category_rank) &&
          existing.category_rank >= 1
            ? Math.floor(existing.category_rank)
            : null;
        const effectiveIncoming =
          normalized.category_rank === null && existingValidRank !== null
            ? { ...normalized, category_rank: existingValidRank }
            : normalized;
        if (
          shouldSkipRedundantStoreSkuWrite({
            existingData: existing as unknown as Record<string, unknown>,
            incomingRecord: effectiveIncoming as unknown as Record<string, unknown>,
            effectiveMappedProductTypeKey: effectiveMappedKey,
          })
        ) {
          skipped += 1;
          continue;
        }
        updated += 1;
        this.docs.set(docId, {
          ...existing,
          ...effectiveIncoming,
          ...(preserveExistingKey
            ? {
                mapped_product_type_key: existing.mapped_product_type_key,
                ...(existing.mapping_source ? { mapping_source: existing.mapping_source } : {}),
              }
            : {}),
        });
      } else {
        created += 1;
        this.docs.set(docId, { ...normalized });
      }
    }
    return { total: created + updated, created, updated, skipped };
  }

  async markStaleSkusOutOfStock(params: {
    network: StoreSkuIndexNetworkSlug;
    staleBeforeIso: string;
    nowIso: string;
  }): Promise<StaleStockHygieneResult> {
    const staleBeforeMs = Date.parse(params.staleBeforeIso);
    let scanned = 0;
    let alreadyOutOfStock = 0;
    let markedOutOfStock = 0;

    for (const [docId, rec] of this.docs.entries()) {
      if (rec.network !== params.network) continue;
      scanned += 1;
      if (rec.in_stock === false) {
        alreadyOutOfStock += 1;
        continue;
      }
      const lastSeenRaw = rec.last_seen_at ?? rec.updated_at;
      const lastSeenMs = lastSeenRaw ? Date.parse(lastSeenRaw) : 0;
      if (!Number.isFinite(lastSeenMs) || lastSeenMs < staleBeforeMs) {
        this.docs.set(docId, {
          ...rec,
          in_stock: false,
          stale_marked_at: params.nowIso,
        });
        markedOutOfStock += 1;
      }
    }

    return {
      network: params.network,
      stale_before_iso: params.staleBeforeIso,
      scanned,
      marked_out_of_stock: markedOutOfStock,
      already_out_of_stock: alreadyOutOfStock,
    };
  }

  async getByNetworkAndSku(
    network: StoreSkuIndexNetworkSlug,
    storeSkuId: string,
  ): Promise<StoreSkuIndexRecord | null> {
    const found = this.docs.get(buildStoreSkuIndexDocId(network, storeSkuId));
    return found ? { ...found } : null;
  }

  async lookupByGtin(gtin: string): Promise<StoreSkuIndexRecord[]> {
    const cleanGtin = validateGs1Gtin(gtin).gtin_valido;
    if (!cleanGtin) return [];
    const out: StoreSkuIndexRecord[] = [];
    for (const rec of this.docs.values()) {
      if (rec.gtin === cleanGtin) out.push({ ...rec });
    }
    return out;
  }

  async listByTaxonomyKey(productTypeKey: string, limit = 500): Promise<StoreSkuIndexRecord[]> {
    const cleanKey = productTypeKey.trim().toLowerCase();
    const out: StoreSkuIndexRecord[] = [];
    for (const rec of this.docs.values()) {
      if (rec.mapped_product_type_key === cleanKey) {
        out.push({ ...rec });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  async listAllSkuEntries(limit = 20_000): Promise<StoreSkuIndexRecord[]> {
    return Array.from(this.docs.values())
      .slice(0, limit)
      .map((rec) => ({ ...rec }));
  }
}

export class FirestoreStoreEanIndexStore implements StoreEanIndexStore {
  private readonly db: Firestore;
  private readonly skuStore: FirestoreStoreSkuIndexStore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
    this.skuStore = new FirestoreStoreSkuIndexStore(this.db);
  }

  async upsertSkuIndexRecordsBatch(records: ReadonlyArray<StoreSkuIndexRecord>): Promise<number> {
    return this.skuStore.upsertSkuRecordsBatch(records);
  }

  async upsertSkuIndexRecordsBatchWithStats(
    records: ReadonlyArray<StoreSkuIndexRecord>,
    options?: StoreSkuUpsertOptions,
  ): Promise<StoreSkuUpsertBatchStats> {
    return this.skuStore.upsertSkuRecordsBatchWithStats(records, options);
  }

  async markStaleSkusOutOfStock(params: {
    network: StoreSkuIndexNetworkSlug;
    staleBeforeIso: string;
    nowIso: string;
  }): Promise<StaleStockHygieneResult> {
    return this.skuStore.markStaleSkusOutOfStock(params);
  }

  async loadManualOverrideDocIdsForNetwork(network: StoreSkuIndexNetworkSlug): Promise<Set<string>> {
    return this.skuStore.loadManualOverrideDocIdsForNetwork(network);
  }

  async loadExistingGtinMapForNetwork(network: StoreSkuIndexNetworkSlug): Promise<Map<string, string>> {
    return this.skuStore.loadExistingGtinMapForNetwork(network);
  }

  async loadExistingGtinsBySkuIds(
    network: StoreSkuIndexNetworkSlug,
    skuIds: ReadonlyArray<string>,
  ): Promise<Map<string, string>> {
    return this.skuStore.loadExistingGtinsBySkuIds(network, skuIds);
  }

  async upsertIndexRecordsBatch(records: ReadonlyArray<StoreEanIndexRecord>): Promise<number> {
    // Todas as novas gravações de catálogo de loja vão para `store_sku_index` (`${network}__${store_sku_id}`).
    const skuRecords: StoreSkuIndexRecord[] = [];
    for (const rec of records) {
      const normalized = normalizeStoreSkuIndexRecord({
        network: rec.network,
        store_sku_id: rec.store_sku_id,
        product_id: rec.product_id,
        gtin: rec.ean,
        store_product_name: rec.store_product_name,
        updated_at: rec.updated_at,
      });
      if (normalized) skuRecords.push(normalized);
    }
    return this.skuStore.upsertSkuRecordsBatch(skuRecords);
  }

  async upsertMarketOffersBatch(
    offers: ReadonlyArray<IndexedMarketOfferUpsert>,
  ): Promise<number> {
    if (offers.length === 0) return 0;
    // Fase 5B: escrita legada em `market_price_cache` desativada; ofertas vivem em `store_sku_index`.
    void offers;
    return 0;
  }

  async lookupByEan(
    ean: string,
  ): Promise<Partial<Record<StoreEanIndexedNetworkSlug, StoreEanIndexRecord>>> {
    const cleanEan = validateGs1Gtin(ean).gtin_valido;
    if (!cleanEan) return {};
    const map = await this.lookupBatchByEans([cleanEan]);
    return map.get(cleanEan) ?? {};
  }

  async lookupBatchByEans(
    eans: ReadonlyArray<string>,
  ): Promise<Map<string, Partial<Record<StoreEanIndexedNetworkSlug, StoreEanIndexRecord>>>> {
    const result = new Map<
      string,
      Partial<Record<StoreEanIndexedNetworkSlug, StoreEanIndexRecord>>
    >();
    const cleanEans = Array.from(
      new Set(
        eans
          .map((raw) => validateGs1Gtin(raw).gtin_valido)
          .filter((v): v is string => Boolean(v)),
      ),
    );
    if (cleanEans.length === 0) return result;

    // 1) Consulta primária em `store_sku_index` por `gtin` (chunks de 30 para Firestore `in`)
    const IN_CHUNK = 30;
    for (let i = 0; i < cleanEans.length; i += IN_CHUNK) {
      const chunk = cleanEans.slice(i, i + IN_CHUNK);
      const snap = await this.db
        .collection(STORE_SKU_INDEX_COLLECTION)
        .where('gtin', 'in', chunk)
        .get()
        .catch(() => null);
      if (!snap) continue;
      for (const doc of snap.docs) {
        const parsed = parseStoreSkuIndexDoc((doc.data() as Record<string, unknown>) ?? {}, doc.id);
        if (!parsed || !parsed.gtin || !isStoreEanIndexedNetwork(parsed.network)) continue;
        const byNet = result.get(parsed.gtin) ?? {};
        if (!byNet[parsed.network]) {
          byNet[parsed.network] = {
            ean: parsed.gtin,
            network: parsed.network,
            store_sku_id: parsed.store_sku_id,
            product_id: parsed.product_id ?? parsed.store_sku_id,
            store_product_name: parsed.store_product_name,
            updated_at: parsed.updated_at,
          };
          result.set(parsed.gtin, byNet);
        }
      }
    }

    // Fase 5B: fallback legado em `store_ean_index` removido; `store_sku_index` é a fonte única.
    return result;
  }

  async listAllEntries(limit = 15_000): Promise<StoreEanIndexRecord[]> {
    const out: StoreEanIndexRecord[] = [];
    const seen = new Set<string>();

    const skuEntries = await this.skuStore.listAllSkuEntries(limit);
    for (const sku of skuEntries) {
      if (!sku.gtin || !isStoreEanIndexedNetwork(sku.network)) continue;
      const key = `${sku.network}__${sku.gtin}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        ean: sku.gtin,
        network: sku.network,
        store_sku_id: sku.store_sku_id,
        product_id: sku.product_id ?? sku.store_sku_id,
        store_product_name: sku.store_product_name,
        updated_at: sku.updated_at,
      });
    }

    // Fase 5B: leitura legada em `store_ean_index` removida; `store_sku_index` é a fonte única.
    return out;
  }

  async listTaxonomyNodesForMapping(): Promise<TaxonomyCategoryMappingNode[]> {
    const snap = await this.db
      .collection(PRODUCT_TAXONOMY_COLLECTION)
      .limit(1_500)
      .get()
      .catch(() => null);
    if (!snap) return [];
    const nodes: TaxonomyCategoryMappingNode[] = [];
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown>) ?? {};
      if (data.active === false) continue;
      const key = readStr(data, ['product_type_key']).toLowerCase() || doc.id.toLowerCase();
      if (!key) continue;
      nodes.push({
        product_type_key: key,
        active: true,
        mapped_store_categories:
          data.mapped_store_categories && typeof data.mapped_store_categories === 'object'
            ? (data.mapped_store_categories as Partial<Record<string, ReadonlyArray<string>>>)
            : null,
      });
    }
    return nodes;
  }

  async listStMarcheDeparaSkus(): Promise<
    Map<string, { catalog_id: string | null; product_type_key: string | null }>
  > {
    // Fase 5B: leitura legada em `supermarket_depara` removida; St. Marche usa exclusivamente `store_sku_index`.
    return new Map();
  }

  async getCheckpoint(): Promise<StoreEanIndexCheckpointDoc | null> {
    const snap = await this.db
      .collection(STORE_EAN_INDEX_STATUS_COLLECTION)
      .doc(STORE_EAN_INDEX_STATUS_DOC_ID)
      .get()
      .catch(() => null);
    if (!snap?.exists) return null;
    const data = (snap.data() as Record<string, unknown>) ?? {};
    return {
      updated_at: readStr(data, ['updated_at']) || new Date(0).toISOString(),
      cursors_by_network:
        data.cursors_by_network && typeof data.cursors_by_network === 'object'
          ? (data.cursors_by_network as Partial<Record<StoreSkuIndexNetworkSlug, number>>)
          : {},
      status_by_network:
        data.status_by_network && typeof data.status_by_network === 'object'
          ? (data.status_by_network as Partial<
              Record<StoreSkuIndexNetworkSlug, NetworkCheckpointStatusEntry>
            >)
          : undefined,
      nightly_rotation:
        data.nightly_rotation && typeof data.nightly_rotation === 'object'
          ? (data.nightly_rotation as NightlyCatalogRotationState)
          : undefined,
      last_summary:
        data.last_summary && typeof data.last_summary === 'object'
          ? (data.last_summary as StoreEanIndexSyncSummary)
          : undefined,
    };
  }

  async saveCheckpoint(checkpoint: StoreEanIndexCheckpointDoc): Promise<void> {
    await this.db
      .collection(STORE_EAN_INDEX_STATUS_COLLECTION)
      .doc(STORE_EAN_INDEX_STATUS_DOC_ID)
      .set(checkpoint, { merge: true });
  }
}

export function parseStoreEanIndexDoc(
  data: Record<string, unknown>,
): StoreEanIndexRecord | null {
  const networkRaw = readStr(data, ['network']).toLowerCase();
  if (!isStoreEanIndexedNetwork(networkRaw)) return null;
  const ean = validateGs1Gtin(data.ean).gtin_valido;
  if (!ean) return null;
  const storeSkuId = readStr(data, ['store_sku_id']);
  const productId = readStr(data, ['product_id']);
  const storeProductName = readStr(data, ['store_product_name']);
  if (!storeSkuId || !productId || !storeProductName) return null;

  return {
    ean,
    network: networkRaw,
    store_sku_id: storeSkuId,
    product_id: productId,
    store_product_name: storeProductName,
    updated_at: readStr(data, ['updated_at']) || new Date(0).toISOString(),
  };
}

type StoreSkuBatchWriter = (
  records: ReadonlyArray<StoreSkuIndexRecord>,
) => Promise<StoreSkuUpsertBatchStats>;

function countSkuRecordsWithValidGtin(records: ReadonlyArray<StoreSkuIndexRecord>): number {
  const uniqueGtins = new Set<string>();
  for (const rec of records) {
    if (rec.gtin) uniqueGtins.add(rec.gtin);
  }
  return uniqueGtins.size;
}

function countSkuRecordsWithPositivePrice(records: ReadonlyArray<StoreSkuIndexRecord>): number {
  const seen = new Set<string>();
  for (const rec of records) {
    if (rec.price !== null && rec.price > 0) {
      seen.add(buildStoreSkuIndexDocId(rec.network, rec.store_sku_id));
    }
  }
  return seen.size;
}

async function syncVtexSubcategoryEanIndex(params: {
  network: StoreSkuIndexNetworkSlug;
  startCursor: number;
  previousLeafStrategy?: string | null;
  maxSubcategories: number;
  maxPagesPerSubcategory: number;
  maxTotalPages?: number;
  pageSize: number;
  nowIso: string;
  store: StoreEanIndexStore;
  skuWriter: StoreSkuBatchWriter | null;
  taxonomyMatcher: StoreCategoryTaxonomyMatcher | null;
  pacedFetch: BatchPacedFetch;
}): Promise<NetworkIndexSyncMetrics> {
  const cfg = resolveVtexNetworkConfig(params.network);
  const hubCfg = resolveSpCatalogHubConfig(params.network);
  const preferredSellerId = hubCfg.sellerId;
  const salesChannel = cfg.salesChannel ?? hubCfg.salesChannel;
  const vtexSegmentHeaders: Record<string, string> | undefined =
    hubCfg.regionId
      ? {
          Cookie: `vtex_segment=${Buffer.from(
            JSON.stringify({
              campaigns: null,
              channel: salesChannel ?? '1',
              priceTables: null,
              regionId: hubCfg.regionId,
              utm_campaign: null,
              utm_source: null,
              utmi_campaign: null,
              currencyCode: 'BRL',
              currencySymbol: 'R$',
              countryCode: 'BRA',
              cultureInfo: 'pt-BR',
              channelPrivacy: 'public',
            }),
            'utf8',
          ).toString('base64')}`,
        }
      : undefined;
  const obaSegmentHeaders = vtexSegmentHeaders;
  const errors: string[] = [];

  const treeRes = await params.pacedFetch({
    url: `${cfg.baseUrl}/api/catalog_system/pub/category/tree/3`,
    origin: cfg.origin,
    referer: cfg.referer,
  });

  if (isWafBackoffHttpStatus(treeRes.status)) {
    return {
      network: params.network,
      mode: 'vtex_subcategory_ean_index',
      status: 'paused_waf_backoff',
      waf_backoff_http_status: treeRes.status,
      categories_or_pages_scanned: 0,
      pages_scanned: 0,
      products_scanned: 0,
      ean_records_upserted: 0,
      sku_records_upserted: 0,
      sku_records_created: 0,
      sku_records_updated: 0,
      price_offers_upserted: 0,
      next_cursor: params.startCursor,
      completed_cycle: false,
      errors: [
        `WAF backoff imediato em ${params.network} category/tree/3 (HTTP ${treeRes.status}, 0 retries).`,
      ],
    };
  }

  if (!treeRes.ok || !treeRes.text) {
    return {
      network: params.network,
      mode: 'vtex_subcategory_ean_index',
      status: 'ok',
      waf_backoff_http_status: null,
      categories_or_pages_scanned: 0,
      pages_scanned: 0,
      products_scanned: 0,
      ean_records_upserted: 0,
      sku_records_upserted: 0,
      sku_records_created: 0,
      sku_records_updated: 0,
      price_offers_upserted: 0,
      next_cursor: params.startCursor,
      completed_cycle: false,
      errors: [`Falha ao buscar category/tree/3 de ${params.network} (HTTP ${treeRes.status}).`],
    };
  }

  let treePayload: unknown = null;
  try {
    treePayload = JSON.parse(treeRes.text);
  } catch {
    return {
      network: params.network,
      mode: 'vtex_subcategory_ean_index',
      status: 'ok',
      waf_backoff_http_status: null,
      categories_or_pages_scanned: 0,
      pages_scanned: 0,
      products_scanned: 0,
      ean_records_upserted: 0,
      sku_records_upserted: 0,
      sku_records_created: 0,
      sku_records_updated: 0,
      price_offers_upserted: 0,
      next_cursor: params.startCursor,
      completed_cycle: false,
      errors: [`JSON inválido em category/tree/3 de ${params.network}.`],
    };
  }

  const activeLeafStrategy =
    params.network === 'oba' ? OBA_VTEX_LEAF_STRATEGY : VTEX_DEFAULT_LEAF_STRATEGY;
  const activeLeafOptions =
    params.network === 'oba' ? OBA_VTEX_LEAF_OPTIONS : VTEX_DEFAULT_LEAF_OPTIONS;
  const leaves = extractVtexSubcategoryLeaves(treePayload, activeLeafOptions);
  if (leaves.length === 0) {
    return {
      network: params.network,
      mode: 'vtex_subcategory_ean_index',
      status: 'ok',
      waf_backoff_http_status: null,
      categories_or_pages_scanned: 0,
      pages_scanned: 0,
      products_scanned: 0,
      ean_records_upserted: 0,
      sku_records_upserted: 0,
      sku_records_created: 0,
      sku_records_updated: 0,
      price_offers_upserted: 0,
      next_cursor: 0,
      total_leaves: 0,
      completed_cycle: true,
      errors: [],
    };
  }

  let cursorResetReason: string | null = null;
  const shouldResetStrategyCursor =
    params.previousLeafStrategy !== activeLeafStrategy && params.startCursor > 0;
  let normalizedStart = Math.max(0, params.startCursor);
  if (shouldResetStrategyCursor) {
    normalizedStart = 0;
    cursorResetReason = `Cursor de ${params.network} reiniciado de ${params.startCursor} para 0 na migração de paginação (${activeLeafStrategy}, ${leaves.length} nós).`;
  } else if (normalizedStart >= leaves.length) {
    normalizedStart = 0;
    cursorResetReason = `Cursor (${params.startCursor}) >= total de folhas (${leaves.length}); reiniciado para 0.`;
  }
  const endExclusive = Math.min(leaves.length, normalizedStart + params.maxSubcategories);
  const selectedLeaves = leaves.slice(normalizedStart, endExclusive);
  const maxTotalPages =
    typeof params.maxTotalPages === 'number' && params.maxTotalPages > 0
      ? Math.floor(params.maxTotalPages)
      : null;

  let categoriesScanned = 0;
  let httpPagesScanned = 0;
  let productsScanned = 0;
  let eanRecordsUpserted = 0;
  let skuRecordsUpserted = 0;
  let skuRecordsCreated = 0;
  let skuRecordsUpdated = 0;
  let skuRecordsSkipped = 0;
  let priceOffersUpserted = 0;
  let pausedWafStatus: number | null = null;
  let pausedCursor = normalizedStart;
  let nextCursorAfterRun = normalizedStart;
  let stoppedByPageBudget = false;
  const bestRankBySkuDocId = new Map<string, number>();

  for (let leafOffset = 0; leafOffset < selectedLeaves.length; leafOffset += 1) {
    if (maxTotalPages !== null && httpPagesScanned >= maxTotalPages) {
      stoppedByPageBudget = true;
      nextCursorAfterRun = normalizedStart + leafOffset;
      break;
    }

    const leaf = selectedLeaves[leafOffset]!;
    categoriesScanned += 1;
    const leafIndexRecords: StoreEanIndexRecord[] = [];
    const leafSkuRecords: StoreSkuIndexRecord[] = [];
    const leafOffers: IndexedMarketOfferUpsert[] = [];
    let leafFinishedCleanly = true;

    for (let pageIdx = 0; pageIdx < params.maxPagesPerSubcategory; pageIdx += 1) {
      if (maxTotalPages !== null && httpPagesScanned >= maxTotalPages) {
        stoppedByPageBudget = true;
        leafFinishedCleanly = false;
        break;
      }

      const window = computeVtexSafePageWindow(pageIdx, params.pageSize);
      if (!window) {
        // Atingiu o teto arquitetural de 2.500 itens por subcategoria no VTEX
        break;
      }

      const searchUrl = buildVtexDepartmentSearchUrl({
        baseUrl: cfg.baseUrl,
        leafIdPath: leaf.idPath,
        salesChannel,
        from: window.from,
        to: window.to,
      });
      const pageRes = await params.pacedFetch({
        url: searchUrl,
        origin: cfg.origin,
        referer: cfg.referer,
        ...(obaSegmentHeaders ? { extraHeaders: obaSegmentHeaders } : {}),
      });
      httpPagesScanned += 1;

      if (isWafBackoffHttpStatus(pageRes.status)) {
        pausedWafStatus = pageRes.status;
        pausedCursor = normalizedStart + leafOffset;
        leafFinishedCleanly = false;
        errors.push(
          `WAF backoff imediato em ${params.network} fq=C:/${leaf.idPath}/ (${window.from}..${window.to}) retornou HTTP ${pageRes.status} (0 retries).`,
        );
        break;
      }

      if (!pageRes.ok || !pageRes.text) {
        if (pageRes.status === 0) {
          errors.push(
            `Erro de rede/timeout em ${params.network} fq=C:/${leaf.idPath}/ (${window.from}..${window.to})`,
          );
        } else if (pageRes.status >= 400) {
          errors.push(`HTTP ${pageRes.status} em ${params.network} fq=C:/${leaf.idPath}/ (${window.from}..${window.to})`);
        }
        break;
      }

      let pagePayload: unknown = null;
      try {
        pagePayload = JSON.parse(pageRes.text);
      } catch {
        break;
      }
      if (!Array.isArray(pagePayload) || pagePayload.length === 0) {
        break;
      }

      const parsed = parseVtexProductsPageForIndex({
        network: params.network,
        payload: pagePayload,
        nowIso: params.nowIso,
        fallbackCategoryLabel: leaf.labelPath,
        taxonomyMatcher: params.taxonomyMatcher,
        preferredSellerId,
        rankOffset: window.from,
      });
      productsScanned += parsed.productsScanned;
      leafIndexRecords.push(...parsed.indexRecords);
      leafSkuRecords.push(...applyBestCategoryRankInRun(parsed.skuRecords, bestRankBySkuDocId));
      leafOffers.push(...parsed.offers);

      const expectedWindowLen = window.to - window.from + 1;
      if (pagePayload.length < expectedWindowLen) {
        break;
      }
    }

    let leafSkuPricesPersisted = 0;
    if (params.skuWriter) {
      if (leafSkuRecords.length > 0) {
        const batchStats = await params.skuWriter(leafSkuRecords);
        skuRecordsUpserted += batchStats.total;
        skuRecordsCreated += batchStats.created;
        skuRecordsUpdated += batchStats.updated;
        skuRecordsSkipped += batchStats.skipped ?? 0;
        eanRecordsUpserted += countSkuRecordsWithValidGtin(leafSkuRecords);
        if (batchStats.total > 0) {
          leafSkuPricesPersisted = countSkuRecordsWithPositivePrice(leafSkuRecords);
        }
      }
    } else if (leafIndexRecords.length > 0) {
      eanRecordsUpserted += await params.store.upsertIndexRecordsBatch(leafIndexRecords);
    }

    const legacyLeafOffers =
      leafOffers.length > 0 ? await params.store.upsertMarketOffersBatch(leafOffers) : 0;
    priceOffersUpserted += Math.max(legacyLeafOffers, leafSkuPricesPersisted);

    if (pausedWafStatus !== null) {
      break;
    }

    if (leafFinishedCleanly) {
      nextCursorAfterRun = normalizedStart + leafOffset + 1;
    } else if (stoppedByPageBudget) {
      // Evita loop infinito caso uma única folha gigante consuma todo o orçamento de páginas do bloco
      nextCursorAfterRun =
        leafOffset === 0 ? normalizedStart + 1 : normalizedStart + leafOffset;
      break;
    }
  }

  const completedCycle =
    pausedWafStatus === null && nextCursorAfterRun >= leaves.length;
  const nextCursor =
    pausedWafStatus !== null
      ? pausedCursor
      : completedCycle
        ? 0
        : nextCursorAfterRun;

  return {
    network: params.network,
    mode: 'vtex_subcategory_ean_index',
    status: pausedWafStatus !== null ? 'paused_waf_backoff' : 'ok',
    waf_backoff_http_status: pausedWafStatus,
    categories_or_pages_scanned: categoriesScanned,
    pages_scanned: httpPagesScanned,
    products_scanned: productsScanned,
    ean_records_upserted: eanRecordsUpserted,
    sku_records_upserted: skuRecordsUpserted,
    sku_records_created: skuRecordsCreated,
    sku_records_updated: skuRecordsUpdated,
    sku_records_skipped: skuRecordsSkipped,
    price_offers_upserted: priceOffersUpserted,
    next_cursor: nextCursor,
    total_leaves: leaves.length,
    ...(cursorResetReason ? { cursor_reset_reason: cursorResetReason } : {}),
    completed_cycle: completedCycle,
    errors: errors.slice(0, 15),
  };
}

async function discoverGpaNextBuildId(
  pacedFetch: BatchPacedFetch,
): Promise<{ buildId: string | null; wafBackoffStatus: number | null }> {
  const homeRes = await pacedFetch({
    url: 'https://www.paodeacucar.com/',
    acceptKind: 'html',
    origin: 'https://www.paodeacucar.com',
    referer: 'https://www.paodeacucar.com/',
  });
  if (isWafBackoffHttpStatus(homeRes.status)) {
    return { buildId: null, wafBackoffStatus: homeRes.status };
  }
  if (!homeRes.ok || !homeRes.text) {
    return { buildId: null, wafBackoffStatus: null };
  }
  return {
    buildId: extractGpaNextProductDetail(homeRes.text).buildId,
    wafBackoffStatus: null,
  };
}

const GPA_CONNECTION_RETRY_BACKOFFS_MS: ReadonlyArray<number> = [500, 1_500];

async function sleepRetryMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function syncGpaDepartmentEanIndex(params: {
  network?: StoreSkuIndexNetworkSlug;
  startCursor: number;
  maxDepartmentPages: number;
  maxDetailLookups: number;
  existingGtinBySku?: ReadonlyMap<string, string>;
  nowIso: string;
  store: StoreEanIndexStore;
  skuWriter: StoreSkuBatchWriter | null;
  taxonomyMatcher: StoreCategoryTaxonomyMatcher | null;
  pacedFetch: BatchPacedFetch;
  retrySleepFn?: (ms: number) => Promise<void>;
}): Promise<NetworkIndexSyncMetrics> {
  const gpaNetwork = params.network ?? 'paodeacucar';
  const gpaHub = resolveSpCatalogHubConfig(gpaNetwork);
  const errors: string[] = [];
  const warnings: string[] = [];
  const nowMs = Date.parse(params.nowIso) || Date.now();
  const retrySleep = params.retrySleepFn ?? sleepRetryMs;

  // Codifica o cursor composto: deptIdx * 1000 + (page - 1)
  let deptIdx = Math.floor(Math.max(0, params.startCursor) / 1000);
  let pageOneBased = (Math.max(0, params.startCursor) % 1000) + 1;
  if (deptIdx >= GPA_SUPERMARKET_DEPARTMENTS.length) {
    deptIdx = 0;
    pageOneBased = 1;
  }

  let cachedBuildId: string | null = null;
  let buildIdProbed = false;
  let detailLookupsUsed = 0;
  let pagesScanned = 0;
  let productsScanned = 0;
  let eanRecordsUpserted = 0;
  let skuRecordsUpserted = 0;
  let skuRecordsCreated = 0;
  let skuRecordsUpdated = 0;
  let skuRecordsSkipped = 0;
  let priceOffersUpserted = 0;
  let completedCycle = false;
  let pausedWafStatus: number | null = null;
  let lastCauseCode: string | null = null;
  let lastHttpStatus: number | null = null;
  let knownTotalPagesForCurrentDept: number | null = null;
  let knownTotalPagesDeptIdx = deptIdx;
  const bestRankBySkuDocId = new Map<string, number>();

  const advanceToNextDepartment = (): boolean => {
    deptIdx += 1;
    pageOneBased = 1;
    knownTotalPagesForCurrentDept = null;
    knownTotalPagesDeptIdx = deptIdx;
    if (deptIdx >= GPA_SUPERMARKET_DEPARTMENTS.length) {
      deptIdx = 0;
      completedCycle = true;
      return true;
    }
    return false;
  };

  while (pagesScanned < params.maxDepartmentPages) {
    if (deptIdx >= GPA_SUPERMARKET_DEPARTMENTS.length) {
      deptIdx = 0;
      pageOneBased = 1;
      completedCycle = true;
      break;
    }

    if (knownTotalPagesDeptIdx !== deptIdx) {
      knownTotalPagesForCurrentDept = null;
      knownTotalPagesDeptIdx = deptIdx;
    }

    // Respeita o total de páginas retornado na resposta anterior da categoria
    if (knownTotalPagesForCurrentDept !== null && pageOneBased > knownTotalPagesForCurrentDept) {
      if (advanceToNextDepartment()) break;
      continue;
    }

    const departmentSlug = GPA_SUPERMARKET_DEPARTMENTS[deptIdx]!;
    const maxAttempts = 1 + GPA_CONNECTION_RETRY_BACKOFFS_MS.length;
    let attempt = 1;
    let pageRes = await params.pacedFetch({
      url: 'https://api.vendas.gpa.digital/pa/search/category-page',
      method: 'POST',
      origin: 'https://www.paodeacucar.com',
      referer: 'https://www.paodeacucar.com/',
      extraHeaders: { Connection: 'close' },
      body: {
        partner: 'linx',
        page: pageOneBased,
        resultsPerPage: GPA_DEFAULT_PAGE_SIZE,
        multiCategory: departmentSlug,
        sortBy: 'relevance',
        department: 'ecom',
        storeId: gpaHub.storeId ?? 461,
        customerPlus: true,
      },
    });

    while (pageRes.status === 0 && attempt < maxAttempts) {
      const retryBackoffMs = GPA_CONNECTION_RETRY_BACKOFFS_MS[attempt - 1] ?? 500;
      const causeLabel = pageRes.causeCode ?? 'NETWORK_ERROR';
      lastCauseCode = causeLabel;
      console.warn(
        `[store-sku-index] network=${gpaNetwork} category=${departmentSlug} page=${pageOneBased} pageSize=${GPA_DEFAULT_PAGE_SIZE} attempt=${attempt}/${maxAttempts} cause_code=${causeLabel} action=retry_with_connection_close backoff_ms=${retryBackoffMs}`,
      );
      await retrySleep(retryBackoffMs);
      attempt += 1;
      pageRes = await params.pacedFetch({
        url: 'https://api.vendas.gpa.digital/pa/search/category-page',
        method: 'POST',
        origin: 'https://www.paodeacucar.com',
        referer: 'https://www.paodeacucar.com/',
        extraHeaders: { Connection: 'close' },
        body: {
          partner: 'linx',
          page: pageOneBased,
          resultsPerPage: GPA_DEFAULT_PAGE_SIZE,
          multiCategory: departmentSlug,
          sortBy: 'relevance',
          department: 'ecom',
          storeId: gpaHub.storeId ?? 461,
          customerPlus: true,
        },
      });
    }

    pagesScanned += 1;

    if (isWafBackoffHttpStatus(pageRes.status)) {
      pausedWafStatus = pageRes.status;
      lastHttpStatus = pageRes.status;
      lastCauseCode = pageRes.status === 429 ? 'RATE_LIMIT_429' : 'WAF_403';
      errors.push(
        `WAF backoff imediato em GPA category-page "${departmentSlug}" p.${pageOneBased} retornou HTTP ${pageRes.status} (0 retries).`,
      );
      break;
    }

    if (!pageRes.ok || !pageRes.text) {
      if (pageRes.status === 0) {
        const causeLabel = pageRes.causeCode ?? 'NETWORK_ERROR';
        lastCauseCode = causeLabel;
        lastHttpStatus = null;
        console.warn(
          `[store-sku-index] network=paodeacucar category=${departmentSlug} page=${pageOneBased} pageSize=${GPA_DEFAULT_PAGE_SIZE} attempt=${attempt}/${maxAttempts} cause_code=${causeLabel} action=skip_category_advance_cursor`,
        );
        warnings.push(
          `GPA categoria "${departmentSlug}" p.${pageOneBased} (pageSize=${GPA_DEFAULT_PAGE_SIZE}) encerrada após ${attempt} tentativas (${causeLabel}); cursor avançado para a próxima categoria.`,
        );
        if (advanceToNextDepartment()) break;
        continue;
      }
      if (pageRes.status >= 400 && pageRes.status !== 404) {
        lastHttpStatus = pageRes.status;
        lastCauseCode = `HTTP_${pageRes.status}`;
        warnings.push(
          `GPA category-page "${departmentSlug}" p.${pageOneBased} (pageSize=${GPA_DEFAULT_PAGE_SIZE}) retornou HTTP ${pageRes.status}; categoria encerrada e cursor avançado.`,
        );
      }
      if (advanceToNextDepartment()) break;
      continue;
    }

    let bodyObj: Record<string, unknown> | null = null;
    try {
      bodyObj = JSON.parse(pageRes.text) as Record<string, unknown>;
    } catch {
      bodyObj = null;
    }

    const nestedContent =
      bodyObj?.content && typeof bodyObj.content === 'object' && !Array.isArray(bodyObj.content)
        ? (bodyObj.content as Record<string, unknown>)
        : null;
    const products = Array.isArray(bodyObj?.products)
      ? bodyObj!.products
      : Array.isArray(nestedContent?.products)
        ? (nestedContent!.products as unknown[])
        : [];
    const responseTotalPages =
      typeof bodyObj?.totalPages === 'number' && Number.isFinite(bodyObj.totalPages)
        ? Math.max(1, Math.floor(bodyObj.totalPages))
        : null;
    if (responseTotalPages !== null) {
      knownTotalPagesForCurrentDept =
        knownTotalPagesForCurrentDept === null
          ? responseTotalPages
          : Math.min(knownTotalPagesForCurrentDept, responseTotalPages);
      knownTotalPagesDeptIdx = deptIdx;
    }
    const effectiveTotalPages = knownTotalPagesForCurrentDept ?? responseTotalPages ?? 1;

    if (products.length === 0) {
      if (advanceToNextDepartment()) break;
      continue;
    }

    const pageIndexRecords: StoreEanIndexRecord[] = [];
    const pageSkuRecords: StoreSkuIndexRecord[] = [];
    const pageOffers: IndexedMarketOfferUpsert[] = [];
    const pageRankOffset = (pageOneBased - 1) * GPA_DEFAULT_PAGE_SIZE;
    const pendingDetailItems: Array<{
      productId: string;
      storeSkuId: string;
      name: string;
      brand?: string;
      categoryPath: string;
      measurementUnit: unknown;
      unitMultiplier: unknown;
      urlDetails: string;
      effectivePrice: number | null;
      regularPrice: number | null;
      promoPrice: number | null;
      loyaltyPrice: number | null;
      available: boolean;
      imageUrl: string | null;
      categoryRank: number;
    }> = [];

    // Busca seletiva por `db.getAll` apenas para os SKU IDs desta página (evita varrer 14,5k docs da rede GPA)
    let pageExistingGtinBySku: ReadonlyMap<string, string> | undefined = params.existingGtinBySku;
    if (
      !pageExistingGtinBySku &&
      params.maxDetailLookups > 0 &&
      detailLookupsUsed < params.maxDetailLookups &&
      params.store.loadExistingGtinsBySkuIds
    ) {
      const pageCandidateSkuIds: string[] = [];
      for (const rawItem of products) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const rec = rawItem as Record<string, unknown>;
        const directEan = extractValidIndustrializedGtin(rec.ean ?? rec.gtin ?? rec.barcode);
        if (directEan) continue;
        const pid =
          typeof rec.id === 'number' && Number.isFinite(rec.id)
            ? String(rec.id)
            : readStr(rec, ['id']);
        const sid =
          readStr(rec, ['sku']) ||
          (typeof rec.sku === 'number' && Number.isFinite(rec.sku) ? String(rec.sku) : '') ||
          pid;
        if (sid) pageCandidateSkuIds.push(sid);
      }
      if (pageCandidateSkuIds.length > 0) {
        pageExistingGtinBySku = await params.store
          .loadExistingGtinsBySkuIds(gpaNetwork, pageCandidateSkuIds)
          .catch(() => undefined);
      }
    }

    for (let rawIdx = 0; rawIdx < products.length; rawIdx += 1) {
      const rawItem = products[rawIdx];
      if (!rawItem || typeof rawItem !== 'object') continue;
      const rec = rawItem as Record<string, unknown>;
      const name = readStr(rec, ['name', 'title', 'description']);
      const productId =
        typeof rec.id === 'number' && Number.isFinite(rec.id)
          ? String(rec.id)
          : readStr(rec, ['id']);
      const storeSkuId =
        readStr(rec, ['sku']) ||
        (typeof rec.sku === 'number' && Number.isFinite(rec.sku) ? String(rec.sku) : '') ||
        productId;

      if (!name || !productId || !storeSkuId) continue;
      productsScanned += 1;
      const categoryRank = pageRankOffset + rawIdx + 1;

      const brand = readStr(rec, ['brand']) || undefined;
      const tieredPrices = extractGpaThreeTierPrices(rec);
      const effectivePrice = tieredPrices.price;
      const regularPrice = tieredPrices.regular_price;
      const promoPrice = tieredPrices.promo_price;
      const loyaltyPrice = tieredPrices.loyalty_price;
      const available =
        typeof rec.stock === 'boolean'
          ? rec.stock
          : typeof rec.stock === 'number'
            ? rec.stock > 0
            : effectivePrice !== null;
      const imgs = Array.isArray(rec.productImages) ? rec.productImages : [];
      const imageUrl =
        imgs.length > 0 && typeof imgs[0] === 'string'
          ? sanitizeHttpsUrl(imgs[0], 'https://static.paodeacucar.com')
          : null;
      const urlDetails =
        sanitizeHttpsUrl(rec.urlDetails, 'https://www.paodeacucar.com') ?? '';
      const categoryPath =
        (Array.isArray(rec.categories)
          ? rec.categories
              .map((c) =>
                typeof c === 'string'
                  ? c.trim()
                  : c && typeof c === 'object'
                    ? readStr(c as Record<string, unknown>, ['name'])
                    : '',
              )
              .filter(Boolean)
              .join(' > ')
          : readStr(rec, ['category', 'department'])) || departmentSlug;
      const measurementUnit = rec.unit ?? rec.unitMeasure ?? null;
      const unitMultiplier = rec.unitMultiplier ?? null;

      const directEan = extractValidIndustrializedGtin(rec.ean ?? rec.gtin ?? rec.barcode);
      if (directEan) {
        pageIndexRecords.push({
          ean: directEan,
          network: 'paodeacucar',
          store_sku_id: storeSkuId,
          product_id: productId,
          store_product_name: name.slice(0, 260),
          updated_at: params.nowIso,
        });
        const skuRec = normalizeStoreSkuIndexRecord(
          {
            network: 'paodeacucar',
            store_sku_id: storeSkuId,
            product_id: productId,
            gtin: directEan,
            store_product_name: name,
            store_category_path: categoryPath,
            measurement_unit: measurementUnit,
            unit_multiplier: unitMultiplier,
            price: effectivePrice,
            regular_price: regularPrice,
            promo_price: promoPrice,
            loyalty_price: loyaltyPrice,
            in_stock: available,
            image_url: imageUrl,
            product_url: urlDetails || null,
            category_rank: categoryRank,
            updated_at: params.nowIso,
            last_seen_at: params.nowIso,
            stale_marked_at: null,
          },
          {
            taxonomyMatcher: params.taxonomyMatcher,
            nowIso: params.nowIso,
            baseOrigin: 'https://www.paodeacucar.com',
          },
        );
        if (skuRec) pageSkuRecords.push(skuRec);

        if (effectivePrice !== null) {
          const docId = sanitizeFirestoreDocId(`paodeacucar__${directEan}`);
          pageOffers.push({
            docId,
            rede_slug: 'paodeacucar',
            market: 'paodeacucar',
            descricao: name.slice(0, 260),
            product_name: name.slice(0, 260),
            gtin: directEan,
            ean: directEan,
            sku: storeSkuId,
            product_id: productId,
            ...(brand ? { brand } : {}),
            effective_price: effectivePrice,
            preco: effectivePrice,
            price: effectivePrice,
            regular_price: regularPrice ?? effectivePrice,
            promo_price: promoPrice,
            loyalty_price: loyaltyPrice,
            available,
            ...(imageUrl ? { image_url: imageUrl } : {}),
            ...(urlDetails ? { source_url: urlDetails } : {}),
            store_category_path: categoryPath,
            source: 'store_ean_index_sync',
            cachedAt: nowMs,
            cached_at: params.nowIso,
            updated_at: params.nowIso,
          });
        }
        continue;
      }

      const knownPersistedGtin = pageExistingGtinBySku?.get(storeSkuId) ?? null;
      const hasUnresolvedLoyaltyHint =
        loyaltyPrice === null &&
        (rec.isCustomerPlus === true ||
          rec.onlyCustomerPlus === true ||
          Boolean(rec.customerPlus) ||
          (Array.isArray(rec.seals) && rec.seals.length > 0));

      // Enriquecimento incremental: reaproveita GTIN já persistido sem gastar chamada de detalhe,
      // reservando o orçamento `maxDetailLookups` para SKUs sem GTIN ou com sinal Cliente Mais sem loyalty_price.
      if (
        rec.variableWeight !== true &&
        urlDetails &&
        detailLookupsUsed < params.maxDetailLookups &&
        (!knownPersistedGtin || hasUnresolvedLoyaltyHint)
      ) {
        detailLookupsUsed += 1;
        pendingDetailItems.push({
          productId,
          storeSkuId,
          name,
          brand,
          categoryPath,
          measurementUnit,
          unitMultiplier,
          urlDetails,
          effectivePrice,
          regularPrice,
          promoPrice,
          loyaltyPrice,
          available,
          imageUrl,
          categoryRank,
        });
      } else {
        const skuRec = normalizeStoreSkuIndexRecord(
          {
            network: gpaNetwork,
            store_sku_id: storeSkuId,
            product_id: productId,
            gtin: knownPersistedGtin,
            store_product_name: name,
            store_category_path: categoryPath,
            measurement_unit: measurementUnit,
            unit_multiplier: unitMultiplier,
            price: effectivePrice,
            regular_price: regularPrice,
            promo_price: promoPrice,
            loyalty_price: loyaltyPrice,
            in_stock: available,
            image_url: imageUrl,
            product_url: urlDetails || null,
            category_rank: categoryRank,
            updated_at: params.nowIso,
            last_seen_at: params.nowIso,
            stale_marked_at: null,
          },
          {
            taxonomyMatcher: params.taxonomyMatcher,
            nowIso: params.nowIso,
            baseOrigin: 'https://www.paodeacucar.com',
          },
        );
        if (skuRec) pageSkuRecords.push(skuRec);

        if (effectivePrice !== null) {
          const docId = sanitizeFirestoreDocId(`paodeacucar__${storeSkuId}`);
          pageOffers.push({
            docId,
            rede_slug: 'paodeacucar',
            market: 'paodeacucar',
            descricao: name.slice(0, 260),
            product_name: name.slice(0, 260),
            sku: storeSkuId,
            product_id: productId,
            ...(brand ? { brand } : {}),
            effective_price: effectivePrice,
            preco: effectivePrice,
            price: effectivePrice,
            regular_price: regularPrice ?? effectivePrice,
            promo_price: promoPrice,
            loyalty_price: loyaltyPrice,
            available,
            ...(imageUrl ? { image_url: imageUrl } : {}),
            ...(urlDetails ? { source_url: urlDetails } : {}),
            store_category_path: categoryPath,
            source: 'store_ean_index_sync',
            cachedAt: nowMs,
            cached_at: params.nowIso,
            updated_at: params.nowIso,
          });
        }
      }
    }

    if (pendingDetailItems.length > 0) {
      if (!buildIdProbed) {
        buildIdProbed = true;
        const probe = await discoverGpaNextBuildId(params.pacedFetch);
        if (probe.wafBackoffStatus !== null) {
          pausedWafStatus = probe.wafBackoffStatus;
          errors.push(
            `WAF backoff imediato em GPA buildId probe retornou HTTP ${probe.wafBackoffStatus} (0 retries).`,
          );
        } else {
          cachedBuildId = probe.buildId;
        }
      }

      // Concorrência estrita 1 por rede + jitter humano entre requisições consecutivas
      if (pausedWafStatus === null) {
        for (const item of pendingDetailItems) {
          let resolvedEan: string | null = null;
          let detailPrices: {
            price: number | null;
            regularPrice: number | null;
            promoPrice: number | null;
            loyaltyPrice: number | null;
          } | null = null;
          if (cachedBuildId) {
            const nextJsonUrl = buildGpaNextDataProductUrl(item.urlDetails, cachedBuildId);
            if (nextJsonUrl) {
              const jsonRes = await params.pacedFetch({
                url: nextJsonUrl,
                acceptKind: 'json',
                origin: 'https://www.paodeacucar.com',
                referer: item.urlDetails,
              });
              if (isWafBackoffHttpStatus(jsonRes.status)) {
                pausedWafStatus = jsonRes.status;
                errors.push(
                  `WAF backoff imediato em GPA _next/data (${item.storeSkuId}) retornou HTTP ${jsonRes.status} (0 retries).`,
                );
                break;
              }
              if (jsonRes.ok && jsonRes.text) {
                const detail = extractGpaNextProductDetail(jsonRes.text);
                resolvedEan = detail.ean;
                detailPrices = {
                  price: detail.price,
                  regularPrice: detail.regularPrice,
                  promoPrice: detail.promoPrice,
                  loyaltyPrice: detail.loyaltyPrice,
                };
              } else if (jsonRes.status === 404) {
                // buildId rotacionou -> faz fallback direto para o HTML da página de produto
                cachedBuildId = null;
              }
            }
          }

          if (!resolvedEan) {
            const htmlRes = await params.pacedFetch({
              url: item.urlDetails,
              acceptKind: 'html',
              origin: 'https://www.paodeacucar.com',
              referer: 'https://www.paodeacucar.com/',
            });
            if (isWafBackoffHttpStatus(htmlRes.status)) {
              pausedWafStatus = htmlRes.status;
              errors.push(
                `WAF backoff imediato em GPA detalhe HTML (${item.storeSkuId}) retornou HTTP ${htmlRes.status} (0 retries).`,
              );
              break;
            }
            if (htmlRes.ok && htmlRes.text) {
              const detail = extractGpaNextProductDetail(htmlRes.text);
              if (detail.buildId && !cachedBuildId) {
                cachedBuildId = detail.buildId;
              }
              resolvedEan = detail.ean;
              detailPrices = {
                price: detail.price,
                regularPrice: detail.regularPrice,
                promoPrice: detail.promoPrice,
                loyaltyPrice: detail.loyaltyPrice,
              };
            }
          }

          const mergedTiered = resolveThreeTierPrices({
            price: item.effectivePrice ?? detailPrices?.price,
            regularPrice: item.regularPrice ?? detailPrices?.regularPrice,
            promoPrice: item.promoPrice ?? detailPrices?.promoPrice,
            loyaltyPrice: item.loyaltyPrice ?? detailPrices?.loyaltyPrice,
          });

          if (resolvedEan) {
            pageIndexRecords.push({
              ean: resolvedEan,
              network: 'paodeacucar',
              store_sku_id: item.storeSkuId,
              product_id: item.productId,
              store_product_name: item.name.slice(0, 260),
              updated_at: params.nowIso,
            });
          }

          const skuRec = normalizeStoreSkuIndexRecord(
            {
              network: 'paodeacucar',
              store_sku_id: item.storeSkuId,
              product_id: item.productId,
              gtin: resolvedEan,
              store_product_name: item.name,
              store_category_path: item.categoryPath,
              measurement_unit: item.measurementUnit,
              unit_multiplier: item.unitMultiplier,
              price: mergedTiered.price,
              regular_price: mergedTiered.regular_price,
              promo_price: mergedTiered.promo_price,
              loyalty_price: mergedTiered.loyalty_price,
              in_stock: item.available,
              image_url: item.imageUrl,
              product_url: item.urlDetails || null,
              category_rank: item.categoryRank,
              updated_at: params.nowIso,
              last_seen_at: params.nowIso,
              stale_marked_at: null,
            },
            {
              taxonomyMatcher: params.taxonomyMatcher,
              nowIso: params.nowIso,
              baseOrigin: 'https://www.paodeacucar.com',
            },
          );
          if (skuRec) pageSkuRecords.push(skuRec);

          if (mergedTiered.price !== null) {
            const keyBasis = resolvedEan ?? item.storeSkuId;
            const docId = sanitizeFirestoreDocId(`paodeacucar__${keyBasis}`);
            pageOffers.push({
              docId,
              rede_slug: 'paodeacucar',
              market: 'paodeacucar',
              descricao: item.name.slice(0, 260),
              product_name: item.name.slice(0, 260),
              ...(resolvedEan ? { gtin: resolvedEan, ean: resolvedEan } : {}),
              sku: item.storeSkuId,
              product_id: item.productId,
              ...(item.brand ? { brand: item.brand } : {}),
              effective_price: mergedTiered.price,
              preco: mergedTiered.price,
              price: mergedTiered.price,
              regular_price: mergedTiered.regular_price ?? mergedTiered.price,
              promo_price: mergedTiered.promo_price,
              loyalty_price: mergedTiered.loyalty_price,
              available: item.available,
              ...(item.imageUrl ? { image_url: item.imageUrl } : {}),
              source_url: item.urlDetails,
              store_category_path: item.categoryPath,
              source: 'store_ean_index_sync',
              cachedAt: nowMs,
              cached_at: params.nowIso,
              updated_at: params.nowIso,
            });
          }
        }
      }
    }

    let pageSkuPricesPersisted = 0;
    if (params.skuWriter) {
      if (pageSkuRecords.length > 0) {
        const rankedPageSkuRecords = applyBestCategoryRankInRun(
          pageSkuRecords,
          bestRankBySkuDocId,
        );
        const batchStats = await params.skuWriter(rankedPageSkuRecords);
        skuRecordsUpserted += batchStats.total;
        skuRecordsCreated += batchStats.created;
        skuRecordsUpdated += batchStats.updated;
        skuRecordsSkipped += batchStats.skipped ?? 0;
        eanRecordsUpserted += countSkuRecordsWithValidGtin(rankedPageSkuRecords);
        if (batchStats.total > 0) {
          pageSkuPricesPersisted = countSkuRecordsWithPositivePrice(rankedPageSkuRecords);
        }
      }
    } else if (pageIndexRecords.length > 0) {
      eanRecordsUpserted += await params.store.upsertIndexRecordsBatch(pageIndexRecords);
    }

    const legacyPageOffers =
      pageOffers.length > 0 ? await params.store.upsertMarketOffersBatch(pageOffers) : 0;
    priceOffersUpserted += Math.max(legacyPageOffers, pageSkuPricesPersisted);

    if (pausedWafStatus !== null) {
      break;
    }

    if (pageOneBased < effectiveTotalPages && pageOneBased < 999) {
      pageOneBased += 1;
    } else {
      if (advanceToNextDepartment()) {
        break;
      }
    }
  }

  const nextCursor =
    pausedWafStatus !== null
      ? deptIdx * 1000 + (pageOneBased - 1)
      : completedCycle
        ? 0
        : deptIdx * 1000 + (pageOneBased - 1);

  return {
    network: 'paodeacucar',
    mode: 'gpa_department_ean_index',
    status: pausedWafStatus !== null ? 'paused_waf_backoff' : 'ok',
    waf_backoff_http_status: pausedWafStatus,
    categories_or_pages_scanned: pagesScanned,
    pages_scanned: pagesScanned,
    products_scanned: productsScanned,
    ean_records_upserted: eanRecordsUpserted,
    sku_records_upserted: skuRecordsUpserted,
    sku_records_created: skuRecordsCreated,
    sku_records_updated: skuRecordsUpdated,
    sku_records_skipped: skuRecordsSkipped,
    price_offers_upserted: priceOffersUpserted,
    next_cursor: nextCursor,
    completed_cycle: pausedWafStatus !== null ? false : completedCycle,
    warnings: warnings.slice(0, 15),
    last_cause_code: lastCauseCode,
    last_http_status: lastHttpStatus,
    errors: errors.slice(0, 15),
  };
}

/**
 * Atualização rápida de catálogo e preços em lote do St. Marche via `/products.json?limit=250&page=...`
 * (e consultas opcionais `/search/suggest.json`), gravando normalmente em `store_sku_index`
 * com doc ID `stmarche__${store_sku_id}` e `gtin: null` quando `barcode` vem vazio — sem loop de EAN e sem IA.
 */
async function syncStMarcheBatchPrices(params: {
  startPageCursor: number;
  maxPages: number;
  suggestQueries?: ReadonlyArray<string>;
  nowIso: string;
  store: StoreEanIndexStore;
  skuWriter: StoreSkuBatchWriter | null;
  taxonomyMatcher: StoreCategoryTaxonomyMatcher | null;
  pacedFetch: BatchPacedFetch;
}): Promise<NetworkIndexSyncMetrics> {
  const errors: string[] = [];
  const deparaBySku = await params.store.listStMarcheDeparaSkus();

  let currentPage = Math.max(1, params.startPageCursor || 1);
  let pagesScanned = 0;
  let productsScanned = 0;
  let eanRecordsUpserted = 0;
  let skuRecordsUpserted = 0;
  let skuRecordsCreated = 0;
  let skuRecordsUpdated = 0;
  let skuRecordsSkipped = 0;
  let priceOffersUpserted = 0;
  let completedCycle = false;
  let pausedWafStatus: number | null = null;
  const bestRankBySkuDocId = new Map<string, number>();
  const rankCounterByCategory = new Map<string, number>();

  for (let step = 0; step < params.maxPages; step += 1) {
    const url = `https://www.marche.com.br/products.json?limit=${SHOPIFY_PRODUCTS_MAX_LIMIT}&page=${currentPage}`;
    const res = await params.pacedFetch({
      url,
      origin: 'https://www.marche.com.br',
      referer: 'https://www.marche.com.br/',
    });

    pagesScanned += 1;

    if (isWafBackoffHttpStatus(res.status)) {
      pausedWafStatus = res.status;
      errors.push(
        `WAF backoff imediato em St. Marche /products.json page=${currentPage} retornou HTTP ${res.status} (0 retries).`,
      );
      break;
    }

    if (!res.ok || !res.text) {
      errors.push(`St. Marche /products.json page=${currentPage} retornou HTTP ${res.status}`);
      break;
    }

    let payload: unknown = null;
    try {
      payload = JSON.parse(res.text);
    } catch {
      errors.push(`JSON inválido em St. Marche /products.json page=${currentPage}`);
      break;
    }

    const parsed = parseStMarcheProductsBatchPage({
      payload,
      nowIso: params.nowIso,
      deparaBySku,
      taxonomyMatcher: params.taxonomyMatcher,
      rankCounterByCategory,
    });

    if (parsed.productsScanned === 0) {
      completedCycle = true;
      currentPage = 1;
      break;
    }

    const rankedSkuRecords = applyBestCategoryRankInRun(parsed.skuRecords, bestRankBySkuDocId);
    productsScanned += parsed.productsScanned;
    let pageSkuPricesPersisted = 0;
    if (params.skuWriter && rankedSkuRecords.length > 0) {
      const batchStats = await params.skuWriter(rankedSkuRecords);
      skuRecordsUpserted += batchStats.total;
      skuRecordsCreated += batchStats.created;
      skuRecordsUpdated += batchStats.updated;
      skuRecordsSkipped += batchStats.skipped ?? 0;
      eanRecordsUpserted += countSkuRecordsWithValidGtin(rankedSkuRecords);
      if (batchStats.total > 0) {
        pageSkuPricesPersisted = countSkuRecordsWithPositivePrice(rankedSkuRecords);
      }
    }
    const legacyPageOffers =
      parsed.offers.length > 0 ? await params.store.upsertMarketOffersBatch(parsed.offers) : 0;
    priceOffersUpserted += Math.max(legacyPageOffers, pageSkuPricesPersisted);

    if (parsed.productsScanned < SHOPIFY_PRODUCTS_MAX_LIMIT) {
      completedCycle = true;
      currentPage = 1;
      break;
    }

    currentPage += 1;
  }

  // Suporte opcional a Shopify Predictive Search (`/search/suggest.json`) para cobertura incremental do St. Marche
  if (pausedWafStatus === null) {
    for (const rawQuery of params.suggestQueries ?? []) {
      const cleanQuery = rawQuery
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9\s.,-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleanQuery) continue;

      const suggestUrl = `https://www.marche.com.br/search/suggest.json?q=${encodeURIComponent(cleanQuery)}&resources%5Btype%5D=product&resources%5Blimit%5D=10`;
      const suggestRes = await params.pacedFetch({
        url: suggestUrl,
        origin: 'https://www.marche.com.br',
        referer: 'https://www.marche.com.br/',
      });
      if (isWafBackoffHttpStatus(suggestRes.status)) {
        pausedWafStatus = suggestRes.status;
        errors.push(
          `WAF backoff imediato em St. Marche /search/suggest.json q="${cleanQuery}" retornou HTTP ${suggestRes.status} (0 retries).`,
        );
        break;
      }
      if (!suggestRes.ok || !suggestRes.text) continue;

      let suggestPayload: unknown = null;
      try {
        suggestPayload = JSON.parse(suggestRes.text);
      } catch {
        continue;
      }

      const parsedSuggest = parseStMarcheSuggestPayloadForSkuIndex({
        payload: suggestPayload,
        nowIso: params.nowIso,
        taxonomyMatcher: params.taxonomyMatcher,
      });
      productsScanned += parsedSuggest.productsScanned;
      let suggestSkuPricesPersisted = 0;
      if (params.skuWriter && parsedSuggest.skuRecords.length > 0) {
        const batchStats = await params.skuWriter(parsedSuggest.skuRecords);
        skuRecordsUpserted += batchStats.total;
        skuRecordsCreated += batchStats.created;
        skuRecordsUpdated += batchStats.updated;
        skuRecordsSkipped += batchStats.skipped ?? 0;
        eanRecordsUpserted += countSkuRecordsWithValidGtin(parsedSuggest.skuRecords);
        if (batchStats.total > 0) {
          suggestSkuPricesPersisted = countSkuRecordsWithPositivePrice(parsedSuggest.skuRecords);
        }
      }
      const legacySuggestOffers =
        parsedSuggest.offers.length > 0
          ? await params.store.upsertMarketOffersBatch(parsedSuggest.offers)
          : 0;
      priceOffersUpserted += Math.max(legacySuggestOffers, suggestSkuPricesPersisted);
    }
  }

  return {
    network: 'stmarche',
    mode: 'shopify_batch_price_refresh',
    status: pausedWafStatus !== null ? 'paused_waf_backoff' : 'ok',
    waf_backoff_http_status: pausedWafStatus,
    categories_or_pages_scanned: pagesScanned,
    pages_scanned: pagesScanned,
    products_scanned: productsScanned,
    ean_records_upserted: eanRecordsUpserted,
    sku_records_upserted: skuRecordsUpserted,
    sku_records_created: skuRecordsCreated,
    sku_records_updated: skuRecordsUpdated,
    sku_records_skipped: skuRecordsSkipped,
    price_offers_upserted: priceOffersUpserted,
    next_cursor: pausedWafStatus !== null ? currentPage : completedCycle ? 1 : currentPage,
    completed_cycle: pausedWafStatus !== null ? false : completedCycle,
    errors: errors.slice(0, 15),
  };
}

/**
 * Executa a indexação determinística unificada `store_sku_index` das 4 redes de cotação de SP
 * (Mambo, Natural da Terra, Pão de Açúcar e St. Marche via `/products.json` + `/search/suggest.json`),
 * 100% livre de chamadas de IA e preservando leitura retrocompatível de `store_ean_index`.
 */
export async function syncSpStoreEanIndexAndBatchPrices(
  options?: StoreEanIndexSyncOptions,
  deps?: StoreEanIndexServiceDeps,
): Promise<StoreEanIndexSyncSummary> {
  const store = deps?.store ?? new FirestoreStoreEanIndexStore();
  const taxonomyNodes =
    deps?.taxonomyNodes ??
    (store.listTaxonomyNodesForMapping
      ? await store.listTaxonomyNodesForMapping().catch(() => [])
      : []);
  const activeTaxonomyKeys = new Set<string>(
    taxonomyNodes
      .filter((n) => n.active !== false)
      .map((n) => n.product_type_key.trim().toLowerCase())
      .filter(Boolean),
  );
  const upsertOptions: StoreSkuUpsertOptions | undefined =
    activeTaxonomyKeys.size > 0 ? { activeTaxonomyKeys } : undefined;
  const taxonomyMatcher =
    taxonomyNodes.length > 0 ? buildStoreCategoryTaxonomyMatcher(taxonomyNodes) : null;

  const baseSkuWriter: StoreSkuBatchWriter | null = deps?.skuStore
    ? async (records) => {
        if (deps.skuStore!.upsertSkuRecordsBatchWithStats) {
          return deps.skuStore!.upsertSkuRecordsBatchWithStats(records, upsertOptions);
        }
        const total = await deps.skuStore!.upsertSkuRecordsBatch(records);
        return { total, created: total, updated: 0 };
      }
    : store.upsertSkuIndexRecordsBatchWithStats
      ? (records) => store.upsertSkuIndexRecordsBatchWithStats!(records, upsertOptions)
      : store.upsertSkuIndexRecordsBatch
        ? async (records) => {
            const total = await store.upsertSkuIndexRecordsBatch!(records);
            return { total, created: total, updated: 0 };
          }
        : null;

  // Camadas 1 (GTIN do catálogo) e 2 (store_category_trees + product_taxonomy) aplicadas
  // automaticamente em todo SKU novo ou atualizado no job recorrente de `store_sku_index`.
  let layer1And2Resolver: StoreSkuLayer1And2ResolverLike | null =
    deps?.layer1And2Resolver ?? null;
  if (!layer1And2Resolver && !deps?.store && !deps?.skuStore) {
    try {
      const { loadFirestoreStoreSkuLayer1And2Resolver } = await import(
        './storeSkuTaxonomyBackfillService.ts'
      );
      layer1And2Resolver = await loadFirestoreStoreSkuLayer1And2Resolver();
    } catch {
      layer1And2Resolver = null;
    }
  }

  const skuWriter: StoreSkuBatchWriter | null = baseSkuWriter
    ? (records) => {
        if (!layer1And2Resolver || records.length === 0) {
          return baseSkuWriter(records);
        }
        const enriched = records.map((rec) => {
          const resolved =
            typeof layer1And2Resolver!.resolveAll3Layers === 'function'
              ? layer1And2Resolver!.resolveAll3Layers({
                  network: rec.network,
                  gtin: rec.gtin,
                  store_product_name: rec.store_product_name,
                  brand: rec.brand,
                  measurement_unit: rec.measurement_unit,
                  unit_multiplier: rec.unit_multiplier,
                  store_category_path: rec.store_category_path,
                })
              : layer1And2Resolver!.resolveLayers1And2({
                  network: rec.network,
                  gtin: rec.gtin,
                  store_category_path: rec.store_category_path,
                });
          if (!resolved) return rec;
          // Prioridade: Camada 1 (catalog_gtin) prevalece; Camadas 2 (1:1) e 3 preenchem ausentes
          // ou substituem chaves anteriores obsoletas/inativas (quando sem override manual).
          const canReplaceStaleKey = shouldReplaceExistingMappedTaxonomyKey({
            existingKey: rec.mapped_product_type_key,
            manualOverride: false,
            incomingKey: resolved.mapped_product_type_key,
            activeTaxonomyKeys: activeTaxonomyKeys.size > 0 ? activeTaxonomyKeys : undefined,
          });
          if (
            resolved.mapping_source === 'catalog_gtin' ||
            !rec.mapped_product_type_key ||
            canReplaceStaleKey
          ) {
            const originCountry =
              rec.origin_country ??
              extractDeterministicOriginCountry(
                rec.store_product_name,
                resolved.mapped_product_type_key,
              );
            return {
              ...rec,
              mapped_product_type_key: resolved.mapped_product_type_key,
              mapping_source: resolved.mapping_source,
              origin_country: originCountry,
            };
          }
          return rec;
        });
        return baseSkuWriter(enriched);
      }
    : null;

  const fetchFn = deps?.fetchFn ?? globalThis.fetch;
  const nowFn = deps?.nowFn ?? (() => new Date());
  const timeoutMs = deps?.timeoutMs ?? 10_000;

  // Jitter humano padrão (1200 ms a 2800 ms) em produção; 0 ms em testes com fetchFn mockado salvo override explícito
  const hasExplicitJitter =
    deps?.batchMinJitterMs !== undefined || deps?.batchMaxJitterMs !== undefined;
  const batchMinJitterMs = hasExplicitJitter
    ? Math.max(0, Math.floor(deps?.batchMinJitterMs ?? DEFAULT_BATCH_MIN_JITTER_MS))
    : deps?.fetchFn
      ? 0
      : DEFAULT_BATCH_MIN_JITTER_MS;
  const batchMaxJitterMs = hasExplicitJitter
    ? Math.max(batchMinJitterMs, Math.floor(deps?.batchMaxJitterMs ?? DEFAULT_BATCH_MAX_JITTER_MS))
    : deps?.fetchFn
      ? 0
      : DEFAULT_BATCH_MAX_JITTER_MS;

  const startedAt = nowFn().toISOString();
  const targetNetworks: StoreSkuIndexNetworkSlug[] =
    options?.networks && options.networks.length > 0
      ? Array.from(new Set(options.networks))
      : getActiveStoreSkuIndexNetworks();

  const maxSubcategoriesPerNetwork = Math.max(
    1,
    Math.min(250, Math.floor(options?.maxSubcategoriesPerNetwork ?? 12)),
  );
  const maxPagesPerSubcategory = Math.max(
    1,
    Math.min(50, Math.floor(options?.maxPagesPerSubcategory ?? 50)),
  );
  const maxVtexTotalPages =
    typeof options?.maxVtexTotalPages === 'number' && options.maxVtexTotalPages > 0
      ? Math.max(1, Math.min(200, Math.floor(options.maxVtexTotalPages)))
      : undefined;
  const vtexPageSize = Math.max(
    1,
    Math.min(50, Math.floor(options?.vtexPageSize ?? VTEX_DEFAULT_PAGE_SIZE)),
  );
  const maxGpaDepartmentPages = Math.max(
    1,
    Math.min(50, Math.floor(options?.maxGpaDepartmentPages ?? DEFAULT_GPA_DEPARTMENT_PAGES)),
  );
  const maxGpaDetailLookups = Math.max(
    0,
    Math.min(400, Math.floor(options?.maxGpaDetailLookups ?? 60)),
  );
  const maxStMarchePages = Math.max(
    1,
    Math.min(40, Math.floor(options?.maxStMarchePages ?? 10)),
  );

  const prevCheckpoint = options?.resetCursors ? null : await store.getCheckpoint();
  const cursors: Partial<Record<StoreSkuIndexNetworkSlug, number>> = {
    ...(prevCheckpoint?.cursors_by_network ?? {}),
  };
  const totalLeavesByNetwork: Partial<Record<StoreSkuIndexNetworkSlug, number>> = {
    ...(prevCheckpoint?.total_leaves_by_network ?? {}),
  };
  const vtexLeafStrategyByNetwork: Partial<Record<StoreSkuIndexNetworkSlug, string>> = {
    ...(prevCheckpoint?.vtex_leaf_strategy_by_network ?? {}),
  };
  const statusByNetwork: Partial<Record<StoreSkuIndexNetworkSlug, NetworkCheckpointStatusEntry>> = {
    ...(prevCheckpoint?.status_by_network ?? {}),
  };

  const resultsByNetwork: Partial<Record<StoreSkuIndexNetworkSlug, NetworkIndexSyncMetrics>> = {};
  let totalEanRecordsUpserted = 0;
  let totalSkuRecordsUpserted = 0;
  let totalSkuRecordsCreated = 0;
  let totalSkuRecordsUpdated = 0;
  let totalSkuRecordsSkipped = 0;
  let totalPriceOffersUpserted = 0;

  for (const net of targetNetworks) {
    const nowIso = nowFn().toISOString();
    const pacedFetch = createSequentialNetworkFetcher({
      network: net,
      fetchFn,
      timeoutMs,
      minJitterMs: batchMinJitterMs,
      maxJitterMs: batchMaxJitterMs,
      jitterRandomFn: deps?.jitterRandomFn,
      jitterSleepFn: deps?.jitterSleepFn,
    });

    // Pré-carrega somente docIds com `manual_override === true` da rede (0 leituras quando não há overrides)
    // para evitar `db.getAll` em lotes limpos durante o sync em Firestore.
    const networkManualOverrideIds =
      !deps?.skuStore && store.loadManualOverrideDocIdsForNetwork
        ? await store.loadManualOverrideDocIdsForNetwork(net).catch(() => null)
        : null;
    const networkSkuWriter: StoreSkuBatchWriter | null =
      skuWriter && networkManualOverrideIds !== null
        ? (records) => {
            const perNetUpsertOptions: StoreSkuUpsertOptions = {
              ...(upsertOptions ?? {}),
              manualOverrideDocIds: networkManualOverrideIds,
              skipPreReadWithoutManualOverride: true,
            };
            if (!layer1And2Resolver || records.length === 0) {
              return store.upsertSkuIndexRecordsBatchWithStats!(records, perNetUpsertOptions);
            }
            const enriched = records.map((rec) => {
              const resolved =
                typeof layer1And2Resolver!.resolveAll3Layers === 'function'
                  ? layer1And2Resolver!.resolveAll3Layers({
                      network: rec.network,
                      gtin: rec.gtin,
                      store_product_name: rec.store_product_name,
                      brand: rec.brand,
                      measurement_unit: rec.measurement_unit,
                      unit_multiplier: rec.unit_multiplier,
                      store_category_path: rec.store_category_path,
                    })
                  : layer1And2Resolver!.resolveLayers1And2({
                      network: rec.network,
                      gtin: rec.gtin,
                      store_category_path: rec.store_category_path,
                    });
              if (!resolved) return rec;
              const canReplaceStaleKey = shouldReplaceExistingMappedTaxonomyKey({
                existingKey: rec.mapped_product_type_key,
                manualOverride: false,
                incomingKey: resolved.mapped_product_type_key,
                activeTaxonomyKeys: activeTaxonomyKeys.size > 0 ? activeTaxonomyKeys : undefined,
              });
              if (
                resolved.mapping_source === 'catalog_gtin' ||
                !rec.mapped_product_type_key ||
                canReplaceStaleKey
              ) {
                const originCountry =
                  rec.origin_country ??
                  extractDeterministicOriginCountry(
                    rec.store_product_name,
                    resolved.mapped_product_type_key,
                  );
                return {
                  ...rec,
                  mapped_product_type_key: resolved.mapped_product_type_key,
                  mapping_source: resolved.mapping_source,
                  origin_country: originCountry,
                };
              }
              return rec;
            });
            return store.upsertSkuIndexRecordsBatchWithStats!(enriched, perNetUpsertOptions);
          }
        : skuWriter;

    const platform = resolveStoreNetworkPlatform(net);
    let metrics: NetworkIndexSyncMetrics;

    if (platform === 'vtex') {
      metrics = await syncVtexSubcategoryEanIndex({
        network: net,
        startCursor: cursors[net] ?? 0,
        previousLeafStrategy: vtexLeafStrategyByNetwork[net] ?? null,
        maxSubcategories: maxSubcategoriesPerNetwork,
        maxPagesPerSubcategory,
        maxTotalPages: maxVtexTotalPages,
        pageSize: vtexPageSize,
        nowIso,
        store,
        skuWriter: networkSkuWriter,
        taxonomyMatcher,
        pacedFetch,
      });
    } else if (platform === 'gpa') {
      // Usa lookup direcionado por página (`loadExistingGtinsBySkuIds` via `db.getAll`) em vez de baixar
      // toda a coleção da rede GPA (~14,5k docs/tick). Só recorre ao mapa completo se a store legada não suportar lookup por IDs.
      const existingGtinBySku =
        maxGpaDetailLookups > 0 &&
        !store.loadExistingGtinsBySkuIds &&
        store.loadExistingGtinMapForNetwork
          ? await store.loadExistingGtinMapForNetwork(net).catch(() => undefined)
          : undefined;
      metrics = await syncGpaDepartmentEanIndex({
        network: net,
        startCursor: cursors[net] ?? 0,
        maxDepartmentPages: maxGpaDepartmentPages,
        maxDetailLookups: maxGpaDetailLookups,
        existingGtinBySku,
        nowIso,
        store,
        skuWriter: networkSkuWriter,
        taxonomyMatcher,
        pacedFetch,
        retrySleepFn: deps?.jitterSleepFn,
      });
    } else if (platform === 'shopify') {
      metrics = await syncStMarcheBatchPrices({
        startPageCursor: cursors[net] ?? 1,
        maxPages: maxStMarchePages,
        suggestQueries: options?.stMarcheSuggestQueries,
        nowIso,
        store,
        skuWriter: networkSkuWriter,
        taxonomyMatcher,
        pacedFetch,
      });
    } else {
      throw new Error(`Plataforma não suportada para rede "${net}" em retailNetworks.ts`);
    }

    resultsByNetwork[net] = metrics;
    cursors[net] = metrics.next_cursor;
    if (typeof metrics.total_leaves === 'number' && metrics.total_leaves > 0) {
      totalLeavesByNetwork[net] = metrics.total_leaves;
    }
    if (platform === 'vtex') {
      vtexLeafStrategyByNetwork[net] =
        net === 'oba' ? OBA_VTEX_LEAF_STRATEGY : VTEX_DEFAULT_LEAF_STRATEGY;
    }
    totalEanRecordsUpserted += metrics.ean_records_upserted;
    totalSkuRecordsUpserted += metrics.sku_records_upserted ?? 0;
    totalSkuRecordsCreated += metrics.sku_records_created ?? 0;
    totalSkuRecordsUpdated += metrics.sku_records_updated ?? 0;
    totalSkuRecordsSkipped += metrics.sku_records_skipped ?? 0;
    totalPriceOffersUpserted += metrics.price_offers_upserted;

    const netFinishedAt = nowFn().toISOString();
    const netStatus: NetworkIndexSyncStatus = metrics.status ?? 'ok';
    statusByNetwork[net] = {
      status: netStatus,
      http_status: metrics.waf_backoff_http_status ?? null,
      updated_at: netFinishedAt,
    };

    if (netStatus === 'paused_waf_backoff') {
      await store
        .saveCheckpoint({
          updated_at: netFinishedAt,
          cursors_by_network: { ...cursors },
          ...(Object.keys(totalLeavesByNetwork).length > 0
            ? { total_leaves_by_network: { ...totalLeavesByNetwork } }
            : {}),
          ...(Object.keys(vtexLeafStrategyByNetwork).length > 0
            ? { vtex_leaf_strategy_by_network: { ...vtexLeafStrategyByNetwork } }
            : {}),
          status_by_network: { ...statusByNetwork },
          ...(prevCheckpoint?.last_run_by_network
            ? { last_run_by_network: prevCheckpoint.last_run_by_network }
            : {}),
          ...(prevCheckpoint?.recent_runs_by_network
            ? { recent_runs_by_network: prevCheckpoint.recent_runs_by_network }
            : {}),
          ...(prevCheckpoint?.nightly_rotation
            ? { nightly_rotation: prevCheckpoint.nightly_rotation }
            : {}),
        })
        .catch(() => undefined);

      console.warn(
        `[store-sku-index] network=${net} status=paused_waf_backoff http_status=${metrics.waf_backoff_http_status ?? 'unknown'} cursor=${metrics.next_cursor} retries=0 checkpoint=${STORE_EAN_INDEX_STATUS_COLLECTION}/${STORE_EAN_INDEX_STATUS_DOC_ID}`,
      );
    }
  }

  const finishedAt = nowFn().toISOString();
  const summary: StoreEanIndexSyncSummary = {
    ok: true,
    started_at: startedAt,
    finished_at: finishedAt,
    networks_executed: targetNetworks,
    total_ean_records_upserted: totalEanRecordsUpserted,
    total_sku_records_upserted: totalSkuRecordsUpserted,
    total_sku_records_created: totalSkuRecordsCreated,
    total_sku_records_updated: totalSkuRecordsUpdated,
    total_sku_records_skipped: totalSkuRecordsSkipped,
    total_price_offers_upserted: totalPriceOffersUpserted,
    results_by_network: resultsByNetwork,
  };

  await store
    .saveCheckpoint({
      updated_at: finishedAt,
      cursors_by_network: cursors,
      ...(Object.keys(totalLeavesByNetwork).length > 0
        ? { total_leaves_by_network: totalLeavesByNetwork }
        : {}),
      ...(Object.keys(vtexLeafStrategyByNetwork).length > 0
        ? { vtex_leaf_strategy_by_network: vtexLeafStrategyByNetwork }
        : {}),
      status_by_network: statusByNetwork,
      ...(prevCheckpoint?.last_run_by_network
        ? { last_run_by_network: prevCheckpoint.last_run_by_network }
        : {}),
      ...(prevCheckpoint?.recent_runs_by_network
        ? { recent_runs_by_network: prevCheckpoint.recent_runs_by_network }
        : {}),
      ...(prevCheckpoint?.nightly_rotation
        ? { nightly_rotation: prevCheckpoint.nightly_rotation }
        : {}),
      last_summary: summary,
    })
    .catch(() => undefined);

  const anyCycleCompleted = Object.values(resultsByNetwork).some(
    (m) => m?.completed_cycle === true,
  );
  if (totalSkuRecordsCreated > 0 || totalSkuRecordsUpdated > 0 || totalPriceOffersUpserted > 0) {
    invalidateQuoteCandidatesCache();
    // Evita derrubar o cache de 30 min do `discoveryGraphService` (~58k docs) a cada fatia parcial de 15 min;
    // invalida apenas quando um ciclo completo fecha (ou na higiene stale com docs alterados).
    if (anyCycleCompleted) {
      invalidateDiscoveryGraphCaches();
    }
  }

  console.info(
    `[store-sku-index] networks=${targetNetworks.join(',')} skus_written=${totalSkuRecordsUpserted} created=${totalSkuRecordsCreated} updated=${totalSkuRecordsUpdated} skipped=${totalSkuRecordsSkipped} eans_indexed=${totalEanRecordsUpserted} price_offers_upserted=${totalPriceOffersUpserted}`,
  );

  return summary;
}

function getBrtDateString(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

export interface NightlyCatalogRefreshSliceOptions {
  /** Override opcional para focar em uma rede específica */
  network?: StoreSkuIndexNetworkSlug;
  /** Máximo de páginas por bloco curto (padrão: 18 para GPA/Shopify, 36 para VTEX) */
  maxPages?: number;
  /** Força execução de 1 bloco mesmo se todas as redes já concluíram hoje */
  force?: boolean;
}

export interface NightlyCatalogRefreshSliceDeps extends StoreEanIndexServiceDeps {
  /** Hook opcional para testes do backfill determinístico de 3 camadas sem IA */
  runBackfillFn?: (params: {
    network: StoreSkuIndexNetworkSlug;
    nowIso: string;
  }) => Promise<{
    scanned_skus: number;
    updated_skus: number;
    unresolved_skus: number;
  }>;
  /** Hook opcional para testes da higienização de estoque stale (> 72h) */
  markStaleOutOfStockFn?: (params: {
    network: StoreSkuIndexNetworkSlug;
    staleBeforeIso: string;
    nowIso: string;
  }) => Promise<StaleStockHygieneResult>;
}

export interface NightlyCatalogRefreshSliceResult {
  ok: true;
  executed: boolean;
  skipped: boolean;
  reason?: string;
  date_brt: string;
  network: StoreSkuIndexNetworkSlug | null;
  hub: SpCatalogHubConfig | null;
  pages_scanned: number;
  skus_created: number;
  skus_updated: number;
  skus_skipped?: number;
  cursor_saved: number | null;
  completed_cycle: boolean;
  paused_waf_backoff: boolean;
  waf_backoff_http_status: number | null;
  retry_scheduled?: boolean;
  failed_attempts_today?: number;
  closure: NightlyNetworkClosureSummary | null;
  rotation_state: NightlyCatalogRotationState;
  last_run_record?: NetworkPipelineRunHistoryEntry | null;
  warnings?: string[];
  errors: string[];
}

function normalizeFailedAttemptsMap(
  raw: unknown,
): Partial<Record<StoreSkuIndexNetworkSlug, number>> {
  const result: Partial<Record<StoreSkuIndexNetworkSlug, number>> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isStoreSkuIndexNetwork(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      result[k] = Math.trunc(v);
    }
  }
  return result;
}

function normalizeNightlyRotationState(
  raw: NightlyCatalogRotationState | undefined,
  todayBrt: string,
  rotationOrder: ReadonlyArray<StoreSkuIndexNetworkSlug> = NIGHTLY_CATALOG_ROTATION_ORDER,
): NightlyCatalogRotationState {
  if (raw && raw.cycle_date_brt === todayBrt) {
    return {
      cycle_date_brt: todayBrt,
      last_network_processed: isStoreSkuIndexNetwork(raw.last_network_processed)
        ? raw.last_network_processed
        : null,
      next_rotation_index:
        typeof raw.next_rotation_index === 'number' && Number.isFinite(raw.next_rotation_index)
          ? ((Math.trunc(raw.next_rotation_index) % rotationOrder.length) +
              rotationOrder.length) %
            rotationOrder.length
          : 0,
      completed_networks_today: Array.isArray(raw.completed_networks_today)
        ? Array.from(new Set(raw.completed_networks_today.filter(isStoreSkuIndexNetwork)))
        : [],
      waf_paused_networks_today: Array.isArray(raw.waf_paused_networks_today)
        ? Array.from(new Set(raw.waf_paused_networks_today.filter(isStoreSkuIndexNetwork)))
        : [],
      failed_attempts_by_network_today: normalizeFailedAttemptsMap(
        raw.failed_attempts_by_network_today,
      ),
      failed_networks_today: Array.isArray(raw.failed_networks_today)
        ? Array.from(new Set(raw.failed_networks_today.filter(isStoreSkuIndexNetwork)))
        : [],
      last_closure_by_network: { ...(raw.last_closure_by_network ?? {}) },
      last_stale_hygiene_at_by_network: { ...(raw.last_stale_hygiene_at_by_network ?? {}) },
      backfill_cursor_by_network: { ...(raw.backfill_cursor_by_network ?? {}) },
    };
  }

  return {
    cycle_date_brt: todayBrt,
    last_network_processed: null,
    next_rotation_index: 0,
    completed_networks_today: [],
    waf_paused_networks_today: [],
    failed_attempts_by_network_today: {},
    failed_networks_today: [],
    last_closure_by_network: { ...(raw?.last_closure_by_network ?? {}) },
    last_stale_hygiene_at_by_network: { ...(raw?.last_stale_hygiene_at_by_network ?? {}) },
    backfill_cursor_by_network: { ...(raw?.backfill_cursor_by_network ?? {}) },
  };
}

/**
 * Executa 1 bloco curto fatiado da rotina noturna de atualização contínua de catálogo,
 * preço e estoque (`store_sku_index`) nas 4 redes padrão de São Paulo capital
 * (`paodeacucar` -> `mambo` -> `naturaldaterra` -> `stmarche`), reutilizando:
 * - Concorrência estrita 1 por rede + jitter humano (1200..2800 ms)
 * - Circuit breaker imediato (0 retries) em HTTP 403/429 (`paused_waf_backoff`)
 * - Upsert obrigatório de preço, regular_price, in_stock e updated_at/last_seen_at preservando `mapped_product_type_key`
 * - Guarda de conclusão e retry na rotação (até 3 falhas/dia por rede) impedindo falso fechamento em falhas transitórias
 * - Fechamento automático sem IA ao final do ciclo completo da rede: backfill determinístico 3 camadas + stale check > 72h.
 */
export async function runNightlyCatalogRefreshSlice(
  options?: NightlyCatalogRefreshSliceOptions,
  deps?: NightlyCatalogRefreshSliceDeps,
): Promise<NightlyCatalogRefreshSliceResult> {
  const store = deps?.store ?? new FirestoreStoreEanIndexStore();
  const nowFn = deps?.nowFn ?? (() => new Date());
  const now = nowFn();
  const nowIso = now.toISOString();
  const todayBrt = getBrtDateString(now);

  const activeRotationOrder = getActiveNightlyCatalogRotationOrder();
  const prevCheckpoint = await store.getCheckpoint();
  const rotation = normalizeNightlyRotationState(
    prevCheckpoint?.nightly_rotation,
    todayBrt,
    activeRotationOrder,
  );

  let selectedNetwork: StoreSkuIndexNetworkSlug | null = null;
  if (options?.network && isStoreSkuIndexNetwork(options.network)) {
    selectedNetwork = options.network;
  } else {
    const doneSet = new Set<StoreSkuIndexNetworkSlug>([
      ...rotation.completed_networks_today,
      ...rotation.waf_paused_networks_today,
      ...(rotation.failed_networks_today ?? []),
    ]);
    for (let offset = 0; offset < activeRotationOrder.length; offset += 1) {
      const idx = (rotation.next_rotation_index + offset) % activeRotationOrder.length;
      const candidate = activeRotationOrder[idx]!;
      if (!doneSet.has(candidate)) {
        selectedNetwork = candidate;
        break;
      }
    }
    if (!selectedNetwork && options?.force === true) {
      selectedNetwork =
        activeRotationOrder[rotation.next_rotation_index % activeRotationOrder.length]!;
    }
  }

  if (!selectedNetwork) {
    return {
      ok: true,
      executed: false,
      skipped: true,
      reason: 'all_networks_completed_or_paused_today',
      date_brt: todayBrt,
      network: null,
      hub: null,
      pages_scanned: 0,
      skus_created: 0,
      skus_updated: 0,
      skus_skipped: 0,
      cursor_saved: null,
      completed_cycle: false,
      paused_waf_backoff: false,
      waf_backoff_http_status: null,
      retry_scheduled: false,
      failed_attempts_today: 0,
      closure: null,
      rotation_state: rotation,
      errors: [],
    };
  }

  const prevCursor = prevCheckpoint?.cursors_by_network?.[selectedNetwork] ?? 0;
  const hub = resolveSpCatalogHubConfig(selectedNetwork);
  const selectedPlatform = resolveStoreNetworkPlatform(selectedNetwork);
  const defaultSliceMaxPages =
    selectedPlatform === 'vtex' ? NIGHTLY_SLICE_MAX_PAGES_VTEX : NIGHTLY_SLICE_MAX_PAGES;
  const maxPagesCap = Math.max(20, defaultSliceMaxPages);
  const maxPages = Math.max(
    1,
    Math.min(maxPagesCap, Math.floor(options?.maxPages ?? defaultSliceMaxPages)),
  );
  const syncOptions: StoreEanIndexSyncOptions = {
    networks: [selectedNetwork],
    ...(selectedPlatform === 'gpa'
      ? {
          maxGpaDepartmentPages: maxPages,
          maxGpaDetailLookups: 0,
        }
      : selectedPlatform === 'shopify'
        ? {
            maxStMarchePages: maxPages,
          }
        : {
            maxSubcategoriesPerNetwork: maxPages,
            maxPagesPerSubcategory: maxPages,
            maxVtexTotalPages: maxPages,
          }),
  };

  const sliceStartedAtMs = nowFn().getTime();
  const sliceAttemptedAtIso = new Date(sliceStartedAtMs).toISOString();
  let syncSummary: StoreEanIndexSyncSummary | null = null;
  let caughtSliceException = false;
  const errors: string[] = [];
  const warnings: string[] = [];

  try {
    syncSummary = await syncSpStoreEanIndexAndBatchPrices(syncOptions, {
      ...deps,
      store,
      nowFn,
    });
  } catch (err) {
    caughtSliceException = true;
    errors.push(
      `Exceção na fatia de indexação (${selectedNetwork}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  const metrics = syncSummary?.results_by_network[selectedNetwork];
  if (metrics?.warnings && metrics.warnings.length > 0) {
    warnings.push(...metrics.warnings);
  }
  if (metrics?.errors && metrics.errors.length > 0) {
    errors.push(...metrics.errors);
  }

  const pausedWafBackoff = metrics?.status === 'paused_waf_backoff';
  const wafHttpStatus = metrics?.waf_backoff_http_status ?? null;
  const pagesScanned =
    metrics?.pages_scanned ?? metrics?.categories_or_pages_scanned ?? 0;
  const skusCreated = metrics?.sku_records_created ?? 0;
  const skusUpdated = metrics?.sku_records_updated ?? 0;
  const skusSkipped = metrics?.sku_records_skipped ?? 0;

  // Guarda geral de conclusão: nunca concluir ciclo nem avançar cursor se houve erro fatal ou 0 trabalho útil
  const hasSliceErrors = caughtSliceException || errors.length > 0;
  const hadZeroUsefulWork =
    pagesScanned === 0 && skusCreated === 0 && skusUpdated === 0 && skusSkipped === 0;
  const sliceFailed = !pausedWafBackoff && (hasSliceErrors || hadZeroUsefulWork);
  const completedCycle = Boolean(!pausedWafBackoff && !sliceFailed && metrics?.completed_cycle);
  const cursorSaved = sliceFailed ? prevCursor : (metrics?.next_cursor ?? prevCursor);

  const selectedIdx = activeRotationOrder.indexOf(selectedNetwork);
  const nextRotationIndex =
    selectedIdx >= 0
      ? (selectedIdx + 1) % activeRotationOrder.length
      : (rotation.next_rotation_index + 1) % activeRotationOrder.length;

  const nextCompleted = new Set(rotation.completed_networks_today);
  const nextWafPaused = new Set(rotation.waf_paused_networks_today);
  const nextFailedAttempts: Partial<Record<StoreSkuIndexNetworkSlug, number>> = {
    ...(rotation.failed_attempts_by_network_today ?? {}),
  };
  const nextFailedNetworks = new Set(rotation.failed_networks_today ?? []);

  if (options?.force === true) {
    nextCompleted.delete(selectedNetwork);
    nextWafPaused.delete(selectedNetwork);
  }

  let retryScheduled = false;
  let failedAttemptsToday = nextFailedAttempts[selectedNetwork] ?? 0;
  let closure: NightlyNetworkClosureSummary | null = null;
  const nextLastStaleHygieneByNetwork: Partial<Record<StoreSkuIndexNetworkSlug, string>> = {
    ...(rotation.last_stale_hygiene_at_by_network ?? {}),
  };
  const nextBackfillCursorByNetwork: Partial<Record<StoreSkuIndexNetworkSlug, string | null>> = {
    ...(rotation.backfill_cursor_by_network ?? {}),
  };

  if (pausedWafBackoff) {
    nextWafPaused.add(selectedNetwork);
  } else if (sliceFailed) {
    failedAttemptsToday = (nextFailedAttempts[selectedNetwork] ?? 0) + 1;
    nextFailedAttempts[selectedNetwork] = failedAttemptsToday;
    if (failedAttemptsToday >= MAX_NIGHTLY_FAILED_ATTEMPTS_PER_NETWORK) {
      nextFailedNetworks.add(selectedNetwork);
      retryScheduled = false;
    } else {
      nextFailedNetworks.delete(selectedNetwork);
      retryScheduled = true;
    }
  } else {
    // Fatia executou com sucesso (progresso parcial ou fechamento de ciclo) -> limpa falhas anteriores
    delete nextFailedAttempts[selectedNetwork];
    nextFailedNetworks.delete(selectedNetwork);
    nextWafPaused.delete(selectedNetwork);
    failedAttemptsToday = 0;
    retryScheduled = false;

    const hygieneNowIso = nowFn().toISOString();
    const hygieneNowMs = Date.parse(hygieneNowIso) || Date.now();
    const lastHygieneIso = nextLastStaleHygieneByNetwork[selectedNetwork] ?? null;
    const lastHygieneMs = lastHygieneIso ? Date.parse(lastHygieneIso) : 0;
    const staleHygieneDueWithoutCycle =
      !completedCycle &&
      (!Number.isFinite(lastHygieneMs) ||
        lastHygieneMs <= 0 ||
        hygieneNowMs - lastHygieneMs >= STALE_STOCK_HYGIENE_INTERVAL_HOURS * 3_600_000);

    const resolveMarkStaleFn = () =>
      deps?.markStaleOutOfStockFn ??
      (deps?.skuStore?.markStaleSkusOutOfStock
        ? (p: {
            network: StoreSkuIndexNetworkSlug;
            staleBeforeIso: string;
            nowIso: string;
          }) => deps.skuStore!.markStaleSkusOutOfStock!(p)
        : store.markStaleSkusOutOfStock
          ? (p: {
              network: StoreSkuIndexNetworkSlug;
              staleBeforeIso: string;
              nowIso: string;
            }) => store.markStaleSkusOutOfStock!(p)
          : null);

    if (completedCycle) {
      nextCompleted.add(selectedNetwork);

      const closureNowIso = hygieneNowIso;
      let backfillScanned = 0;
      let backfillFilled = 0;
      let backfillUnresolved = 0;

      try {
        const backfillRes = deps?.runBackfillFn
          ? await deps.runBackfillFn({ network: selectedNetwork, nowIso: closureNowIso })
          : await (async () => {
              const { runStoreSkuTaxonomyBackfill } = await import(
                './storeSkuTaxonomyBackfillService.ts'
              );
              const prevBackfillCursor = nextBackfillCursorByNetwork[selectedNetwork] ?? null;
              const res = await runStoreSkuTaxonomyBackfill({
                dryRun: false,
                networks: [selectedNetwork],
                onlyUnmapped: true,
                startAfterDocId: prevBackfillCursor,
                maxDocs: NIGHTLY_CLOSURE_BACKFILL_MAX_DOCS,
                nowIso: closureNowIso,
              });
              nextBackfillCursorByNetwork[selectedNetwork] = res.has_more
                ? (res.next_cursor_doc_id ?? null)
                : null;
              return {
                scanned_skus: res.total_scanned,
                updated_skus: res.filled_total,
                unresolved_skus: res.still_unmapped,
              };
            })();
        backfillScanned = backfillRes.scanned_skus;
        backfillFilled = backfillRes.updated_skus;
        backfillUnresolved = backfillRes.unresolved_skus;
      } catch (err) {
        errors.push(
          `Falha no backfill determinístico de fechamento (${selectedNetwork}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      let staleScanned = 0;
      let staleMarkedOutOfStock = 0;
      const staleBeforeIso = new Date(
        (Date.parse(closureNowIso) || Date.now()) - STALE_STOCK_TTL_HOURS * 3_600_000,
      ).toISOString();

      try {
        const markStaleFn = resolveMarkStaleFn();
        if (markStaleFn) {
          const staleRes = await markStaleFn({
            network: selectedNetwork,
            staleBeforeIso,
            nowIso: closureNowIso,
          });
          staleScanned = staleRes.scanned;
          staleMarkedOutOfStock = staleRes.marked_out_of_stock;
          nextLastStaleHygieneByNetwork[selectedNetwork] = closureNowIso;
        }
      } catch (err) {
        errors.push(
          `Falha na higienização de estoque >${STALE_STOCK_TTL_HOURS}h (${selectedNetwork}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      closure = {
        completed_at: closureNowIso,
        backfill_scanned: backfillScanned,
        backfill_filled: backfillFilled,
        backfill_unresolved: backfillUnresolved,
        stale_scanned: staleScanned,
        stale_marked_out_of_stock: staleMarkedOutOfStock,
      };
    } else if (staleHygieneDueWithoutCycle) {
      // Higiene periódica desacoplada de `completed_cycle === true`:
      // evita SKUs esgotados presos em `in_stock: true` quando o ciclo completo demora ou sofre pausa parcial.
      const staleBeforeIso = new Date(
        hygieneNowMs - STALE_STOCK_TTL_HOURS * 3_600_000,
      ).toISOString();
      try {
        const markStaleFn = resolveMarkStaleFn();
        if (markStaleFn) {
          await markStaleFn({
            network: selectedNetwork,
            staleBeforeIso,
            nowIso: hygieneNowIso,
          });
          nextLastStaleHygieneByNetwork[selectedNetwork] = hygieneNowIso;
        }
      } catch (err) {
        warnings.push(
          `Aviso na higienização periódica de estoque (${selectedNetwork}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  const nextRotation: NightlyCatalogRotationState = {
    cycle_date_brt: todayBrt,
    last_network_processed: selectedNetwork,
    next_rotation_index: nextRotationIndex,
    completed_networks_today: Array.from(nextCompleted),
    waf_paused_networks_today: Array.from(nextWafPaused),
    failed_attempts_by_network_today: nextFailedAttempts,
    failed_networks_today: Array.from(nextFailedNetworks),
    last_closure_by_network: {
      ...(rotation.last_closure_by_network ?? {}),
      ...(closure ? { [selectedNetwork]: closure } : {}),
    },
    last_stale_hygiene_at_by_network: nextLastStaleHygieneByNetwork,
    backfill_cursor_by_network: nextBackfillCursorByNetwork,
  };

  const latestCheckpoint = await store.getCheckpoint();
  const finalFinishedAtMs = nowFn().getTime();
  const finalUpdatedAt = new Date(finalFinishedAtMs).toISOString();
  const runDurationMs = Math.max(0, finalFinishedAtMs - sliceStartedAtMs);
  const runStatus: NetworkPipelineRunStatus =
    pausedWafBackoff || sliceFailed || caughtSliceException
      ? 'ERRO'
      : warnings.length > 0 || errors.length > 0
        ? 'PARCIAL'
        : 'OK';
  const runHttpStatus = wafHttpStatus ?? metrics?.last_http_status ?? null;
  const runCauseCode = pausedWafBackoff
    ? wafHttpStatus === 429
      ? 'RATE_LIMIT_429'
      : 'WAF_403'
    : metrics?.last_cause_code ??
      (caughtSliceException
        ? 'SLICE_EXCEPTION'
        : sliceFailed
          ? hadZeroUsefulWork
            ? 'ZERO_USEFUL_WORK'
            : 'SLICE_ERROR'
          : null);
  const skippedSuffix = skusSkipped > 0 ? `, ${skusSkipped} pulados` : '';
  const runSummaryMessage =
    errors[0] ??
    warnings[0] ??
    (completedCycle
      ? `Ciclo concluído (${pagesScanned} pág., ${skusCreated + skusUpdated} gravados${skippedSuffix})`
      : `${pagesScanned} pág. varridas, ${skusCreated + skusUpdated} gravados${skippedSuffix}`);

  const runRecord: NetworkPipelineRunHistoryEntry = {
    attempted_at: sliceAttemptedAtIso,
    finished_at: finalUpdatedAt,
    duration_ms: runDurationMs,
    status: runStatus,
    cause_code: runCauseCode,
    http_status: runHttpStatus,
    skus_created: skusCreated,
    skus_updated: skusUpdated,
    skus_skipped: skusSkipped,
    pages_scanned: pagesScanned,
    warnings_count: warnings.length,
    summary_message: runSummaryMessage,
  };

  const prevLastRunByNetwork = {
    ...(latestCheckpoint?.last_run_by_network ?? prevCheckpoint?.last_run_by_network ?? {}),
  };
  const prevRecentRunsByNetwork = {
    ...(latestCheckpoint?.recent_runs_by_network ?? prevCheckpoint?.recent_runs_by_network ?? {}),
  };
  const prevNetHistory = Array.isArray(prevRecentRunsByNetwork[selectedNetwork])
    ? prevRecentRunsByNetwork[selectedNetwork]!
    : [];
  const nextNetHistory = [runRecord, ...prevNetHistory].slice(0, 5);

  const mergedTotalLeavesByNetwork = {
    ...(prevCheckpoint?.total_leaves_by_network ?? {}),
    ...(latestCheckpoint?.total_leaves_by_network ?? {}),
    ...(typeof metrics?.total_leaves === 'number' && metrics.total_leaves > 0
      ? { [selectedNetwork]: metrics.total_leaves }
      : {}),
  };
  const mergedLeafStrategyByNetwork = {
    ...(prevCheckpoint?.vtex_leaf_strategy_by_network ?? {}),
    ...(latestCheckpoint?.vtex_leaf_strategy_by_network ?? {}),
    ...(selectedPlatform === 'vtex'
      ? {
          [selectedNetwork]:
            selectedNetwork === 'oba' ? OBA_VTEX_LEAF_STRATEGY : VTEX_DEFAULT_LEAF_STRATEGY,
        }
      : {}),
  };

  await store
    .saveCheckpoint({
      updated_at: finalUpdatedAt,
      cursors_by_network: {
        ...(latestCheckpoint?.cursors_by_network ?? prevCheckpoint?.cursors_by_network ?? {}),
        [selectedNetwork]: cursorSaved,
      },
      ...(Object.keys(mergedTotalLeavesByNetwork).length > 0
        ? { total_leaves_by_network: mergedTotalLeavesByNetwork }
        : {}),
      ...(Object.keys(mergedLeafStrategyByNetwork).length > 0
        ? { vtex_leaf_strategy_by_network: mergedLeafStrategyByNetwork }
        : {}),
      status_by_network: {
        ...(latestCheckpoint?.status_by_network ?? prevCheckpoint?.status_by_network ?? {}),
        [selectedNetwork]: {
          status: pausedWafBackoff ? 'paused_waf_backoff' : 'ok',
          http_status: wafHttpStatus,
          updated_at: finalUpdatedAt,
        },
      },
      last_run_by_network: {
        ...prevLastRunByNetwork,
        [selectedNetwork]: runRecord,
      },
      recent_runs_by_network: {
        ...prevRecentRunsByNetwork,
        [selectedNetwork]: nextNetHistory,
      },
      nightly_rotation: nextRotation,
      ...(latestCheckpoint?.last_summary ?? syncSummary
        ? { last_summary: latestCheckpoint?.last_summary ?? syncSummary ?? undefined }
        : {}),
    })
    .catch(() => undefined);

  return {
    ok: true,
    executed: true,
    skipped: false,
    date_brt: todayBrt,
    network: selectedNetwork,
    hub,
    pages_scanned: pagesScanned,
    skus_created: skusCreated,
    skus_updated: skusUpdated,
    skus_skipped: skusSkipped,
    cursor_saved: cursorSaved,
    completed_cycle: completedCycle,
    paused_waf_backoff: pausedWafBackoff,
    waf_backoff_http_status: wafHttpStatus,
    retry_scheduled: retryScheduled,
    failed_attempts_today: failedAttemptsToday,
    closure,
    rotation_state: nextRotation,
    last_run_record: runRecord,
    warnings: warnings.slice(0, 15),
    errors: errors.slice(0, 15),
  };
}
