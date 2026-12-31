import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  OBSOLETE_TAXONOMY_NODE_MERGE_MAP,
  resolveObsoleteTaxonomyMergeTarget,
} from '../engines/canonicalTaxonomy.ts';
import { normalizeBrand } from '../engines/catalogSanitization.ts';
import { resolveCatalogDisplayName } from '../engines/curationAiSuggester.ts';
import { stripDiacritics } from '../engines/ingestion.ts';
import {
  inferPhysicalTaxonomySpecForNode,
  type BrandSensitivity,
  type ConsumptionBaseUnit,
  type CulinaryFormClass,
} from '../engines/taxonomyPhysicalConsumption.ts';
import {
  BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY,
  evaluateSupermarketScopeGate,
  isLowConfidenceFallbackSource,
  isMultiProductBundle,
} from '../engines/catalogQualityGates.ts';
import {
  getActiveRetailerSlugs,
  normalizeRetailerSlug,
  type SupportedRetailerSlug,
  type TaxonomyResolutionStatus,
} from './discoveryGraphService.ts';
import type { SimilarityRelationType } from './productSimilarityGraphService.ts';
import {
  parseStoreSkuIndexDoc,
  STORE_SKU_INDEX_COLLECTION,
  type StoreSkuIndexRecord,
} from './storeEanIndexService.ts';
import {
  computePriceQuartilesFromSamples,
  extractCatalogSkuPackSpec,
  GLOBAL_CATALOG_COLLECTION,
  isUnitPricePhysicallyPlausibleForNode,
  normalizeTaxonomyNodeDoc,
  PRODUCT_TAXONOMY_COLLECTION,
  type PriceBasis,
  type ProductTaxonomyNodeDoc,
} from './taxonomyCommercialEnricher.ts';

export const DEFAULT_MAX_QUOTE_CANDIDATES_PER_KEY = 12;
export const MAX_QUOTE_CANDIDATES_PER_KEY = 50;
export const MAX_QUOTE_ITEMS_PER_REQUEST = 80;
export const QUOTE_SNAPSHOT_CACHE_TTL_MS = 60 * 1000;
export const QUOTE_TAXONOMY_CACHE_TTL_MS = 15 * 60 * 1000;
const FIRESTORE_IN_QUERY_CHUNK_SIZE = 30;
const MAX_SCOPED_CACHE_ENTRIES = 600;

export type QuoteCandidateRelationType =
  | 'anchor_match'
  | 'historical_match'
  | 'exact_equivalent'
  | 'size_variant'
  | 'taxonomy_peer';

export interface QuoteCandidateRequestItem {
  product_type_key: string;
  anchor_ean?: string | null;
  historical_eans?: ReadonlyArray<string>;
}

export interface QuoteTaxonomyCandidatesRequest {
  cep: string;
  items: ReadonlyArray<QuoteCandidateRequestItem>;
  max_candidates_per_key?: number;
}

export interface QuoteCanonicalPackSpec {
  base_unit: ConsumptionBaseUnit;
  typical_net_quantity_base: number;
  expected_price_basis: PriceBasis;
  reference_price_median: number | null;
  p25_price: number | null;
  p75_price: number | null;
  brand_sensitivity: BrandSensitivity;
  culinary_form_class: CulinaryFormClass;
}

export interface QuoteStoreDeparaEntry {
  store: SupportedRetailerSlug;
  store_sku: string | null;
  receipt_alias: string | null;
  store_category_path: string | null;
  matched_by: 'ean' | 'catalog_id';
}

export interface QuoteStoreOfferEntry {
  store: SupportedRetailerSlug;
  available: boolean;
  effective_price: number;
  regular_price: number | null;
  promo_price: number | null;
  loyalty_price: number | null;
  discount_percent: number | null;
  unit: string | null;
  sku: string | null;
  source_url: string | null;
  image_url: string | null;
  updated_at: string | null;
  measurement_unit?: string | null;
  unit_multiplier?: number | null;
  is_internal_weighable_ean?: boolean;
  raw_ean?: string | null;
}

export interface QuoteTaxonomyCandidateSku {
  product_id: string;
  ean: string | null;
  clean_display_name: string;
  brand: string | null;
  product_type_key: string;
  net_quantity_base: number | null;
  net_quantity_unit: ConsumptionBaseUnit;
  pack_units: number;
  graph_centrality: number;
  store_presence_count: number;
  relation_type: QuoteCandidateRelationType;
  similarity_score: number;
  depara_by_store: Partial<Record<SupportedRetailerSlug, QuoteStoreDeparaEntry>>;
  store_offers: Partial<Record<SupportedRetailerSlug, QuoteStoreOfferEntry>>;
  measurement_unit?: string | null;
  unit_multiplier?: number | null;
  is_internal_weighable_ean?: boolean;
  raw_ean?: string | null;
}

export interface QuoteTaxonomyKeyResult {
  requested_key: string;
  resolved_product_type_key: string | null;
  resolution_status: TaxonomyResolutionStatus;
  canonical_pack_spec: QuoteCanonicalPackSpec | null;
  candidates: QuoteTaxonomyCandidateSku[];
}

export interface QuoteTaxonomyCandidatesResponse {
  ok: true;
  cep: string;
  total_requested_items: number;
  results_by_key: Record<string, QuoteTaxonomyKeyResult>;
}

export interface QuoteSimilarityEdgeRecord {
  id: string;
  source_product_id: string;
  target_product_id: string;
  product_type_key: string | null;
  relation_type: SimilarityRelationType;
  similarity_score: number;
}

export interface QuoteDeparaRecord {
  id: string;
  store: SupportedRetailerSlug;
  catalog_id: string | null;
  ean: string | null;
  store_sku: string | null;
  receipt_alias: string | null;
  store_category_path: string | null;
  product_type_key: string | null;
}

export interface QuoteMarketOfferRecord {
  id: string;
  store: SupportedRetailerSlug;
  product_id: string | null;
  ean: string | null;
  product_type_key: string | null;
  available: boolean;
  effective_price: number;
  regular_price: number | null;
  promo_price?: number | null;
  loyalty_price?: number | null;
  discount_percent: number | null;
  unit: string | null;
  sku: string | null;
  source_url: string | null;
  image_url: string | null;
  updated_at: string | null;
  measurement_unit?: string | null;
  unit_multiplier?: number | null;
  is_internal_weighable_ean?: boolean;
  raw_ean?: string | null;
}

export interface QuoteStoreEanIndexRecord {
  ean: string;
  network: 'mambo' | 'naturaldaterra' | 'paodeacucar';
  store_sku_id: string;
  product_id: string;
  store_product_name: string;
  updated_at: string | null;
}

export interface QuoteCandidatesDataSnapshot {
  taxonomyNodes: ProductTaxonomyNodeDoc[];
  catalogDocs: Array<Record<string, unknown> & { id: string }>;
  similarityEdges: QuoteSimilarityEdgeRecord[];
  deparaRecords: QuoteDeparaRecord[];
  marketOffers: QuoteMarketOfferRecord[];
  storeEanIndexRecords?: QuoteStoreEanIndexRecord[];
  storeSkuIndexRecords?: StoreSkuIndexRecord[];
}

export interface QuoteCandidatesScopedQuery {
  canonicalKeys: ReadonlyArray<string>;
  queryKeys: ReadonlyArray<string>;
  eans: ReadonlyArray<string>;
}

export interface QuoteTaxonomyCandidatesStore {
  loadSnapshot(): Promise<QuoteCandidatesDataSnapshot>;
  loadTaxonomyNodes?(): Promise<ProductTaxonomyNodeDoc[]>;
  loadScopedData?(
    query: QuoteCandidatesScopedQuery,
  ): Promise<Omit<QuoteCandidatesDataSnapshot, 'taxonomyNodes'>>;
}

const NESTED_MARKET_CACHE_FIELDS: ReadonlyArray<{
  field: 'mambo' | 'paoDeAcucar' | 'stMarche' | 'naturalDaTerra';
  store: SupportedRetailerSlug;
}> = [
  { field: 'mambo', store: 'mambo' },
  { field: 'paoDeAcucar', store: 'paodeacucar' },
  { field: 'stMarche', store: 'stmarche' },
  { field: 'naturalDaTerra', store: 'naturaldaterra' },
];

function readStr(obj: Record<string, unknown> | undefined | null, keys: ReadonlyArray<string>): string {
  if (!obj) return '';
  for (const k of keys) {
    const val = obj[k];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function sanitizeEan(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const digits = String(raw).trim().replace(/\D+/g, '');
  if (digits.length < 8 || digits.length > 14) return null;
  return digits;
}

function sanitizePositivePrice(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw * 100) / 100;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number.parseFloat(raw.trim().replace(',', '.'));
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed * 100) / 100;
    }
  }
  return null;
}

function sanitizeDiscountPercent(
  rawDiscount: unknown,
  effectivePrice: number,
  regularPrice: number | null,
): number | null {
  if (typeof rawDiscount === 'number' && Number.isFinite(rawDiscount) && rawDiscount >= 0) {
    return Math.round(rawDiscount * 100) / 100;
  }
  if (regularPrice !== null && regularPrice > effectivePrice && regularPrice > 0) {
    return Math.round(((regularPrice - effectivePrice) / regularPrice) * 10000) / 100;
  }
  return null;
}

function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function normalizeSearchToken(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function normalizeCepDigits(rawCep: string): string {
  return rawCep.replace(/\D+/g, '');
}

function parseDeparaDocs(
  rawDocs: ReadonlyArray<{ id: string; data: Record<string, unknown> }>,
): QuoteDeparaRecord[] {
  const out: QuoteDeparaRecord[] = [];
  for (const { id, data } of rawDocs) {
    const store =
      normalizeRetailerSlug(data.rede_slug) ??
      normalizeRetailerSlug(data.rede) ??
      normalizeRetailerSlug(data.supermercado);
    if (!store) continue;

    const catalogId = readStr(data, ['catalog_id', 'product_id']) || null;
    const ean = sanitizeEan(data.ean ?? data.gtin);
    if (!catalogId && !ean) continue;

    let storeSku = readStr(data, ['codigo_interno_loja', 'sku', 'store_sku']) || null;
    if (!storeSku) {
      const storeAlias = readStr(data, ['store_alias']);
      const colonIdx = storeAlias.indexOf(':');
      if (colonIdx > 0 && colonIdx < storeAlias.length - 1) {
        storeSku = storeAlias.slice(colonIdx + 1).trim() || null;
      }
    }

    const receiptAlias =
      readStr(data, ['descricao_cupom', 'descricao', 'receipt_alias']) || null;
    const storeCategoryPath = readStr(data, ['store_category_path']) || null;
    const productTypeKey = readStr(data, ['product_type_key']).toLowerCase() || null;

    out.push({
      id,
      store,
      catalog_id: catalogId,
      ean,
      store_sku: storeSku,
      receipt_alias: receiptAlias,
      store_category_path: storeCategoryPath,
      product_type_key: productTypeKey,
    });
  }
  return out;
}

function parseMarketPriceCacheDocs(
  rawDocs: ReadonlyArray<{ id: string; data: Record<string, unknown> }>,
): QuoteMarketOfferRecord[] {
  const out: QuoteMarketOfferRecord[] = [];

  for (const { id, data } of rawDocs) {
    const docEan = sanitizeEan(data.gtin ?? data.ean) ?? sanitizeEan(id);
    const docProductId = readStr(data, ['product_id', 'catalog_id']) || null;
    const docProductTypeKey = readStr(data, ['product_type_key']).toLowerCase() || null;

    // 1. Formato plano (1 documento por oferta de loja)
    const flatStore =
      normalizeRetailerSlug(data.rede_slug) ??
      normalizeRetailerSlug(data.rede) ??
      normalizeRetailerSlug(data.store);
    const flatEffectivePrice =
      sanitizePositivePrice(data.effective_price) ??
      sanitizePositivePrice(data.preco) ??
      sanitizePositivePrice(data.price);

    if (flatStore && flatEffectivePrice !== null) {
      const regularPrice =
        sanitizePositivePrice(data.regular_price) ??
        sanitizePositivePrice(data.preco_original);
      const promoPrice =
        sanitizePositivePrice(data.promo_price) ??
        (regularPrice !== null && regularPrice > flatEffectivePrice ? flatEffectivePrice : null);
      const rawLoyalty = sanitizePositivePrice(data.loyalty_price);
      const loyaltyPrice =
        rawLoyalty !== null && rawLoyalty < flatEffectivePrice ? rawLoyalty : null;
      const available = data.available !== false && data.disponivel !== false;
      out.push({
        id,
        store: flatStore,
        product_id: docProductId,
        ean: docEan,
        product_type_key: docProductTypeKey,
        available,
        effective_price: flatEffectivePrice,
        regular_price: regularPrice,
        promo_price: promoPrice,
        loyalty_price: loyaltyPrice,
        discount_percent: sanitizeDiscountPercent(
          data.discount_percent,
          flatEffectivePrice,
          regularPrice,
        ),
        unit: readStr(data, ['unit', 'unidade']) || null,
        sku: readStr(data, ['sku', 'store_sku', 'codigo_interno_loja']) || null,
        source_url: sanitizeHttpUrl(data.source_url ?? data.url),
        image_url: sanitizeHttpUrl(data.image_url ?? data.imagem_url),
        updated_at: readStr(data, ['updated_at', 'coletado_em', 'fetched_at']) || null,
      });
    }

    // 2. Formato aninhado por rede (`.mambo`, `.paoDeAcucar`, `.stMarche`, `.naturalDaTerra`)
    for (const { field, store } of NESTED_MARKET_CACHE_FIELDS) {
      const nestedRaw = data[field];
      if (!nestedRaw || typeof nestedRaw !== 'object' || Array.isArray(nestedRaw)) continue;
      const rec = nestedRaw as Record<string, unknown>;
      const effectivePrice =
        sanitizePositivePrice(rec.effective_price) ??
        sanitizePositivePrice(rec.preco) ??
        sanitizePositivePrice(rec.price);
      if (effectivePrice === null) continue;

      const regularPrice =
        sanitizePositivePrice(rec.regular_price) ??
        sanitizePositivePrice(rec.preco_original) ??
        sanitizePositivePrice(rec.precoDe);
      const promoPrice =
        sanitizePositivePrice(rec.promo_price) ??
        (regularPrice !== null && regularPrice > effectivePrice ? effectivePrice : null);
      const rawLoyalty = sanitizePositivePrice(rec.loyalty_price);
      const loyaltyPrice =
        rawLoyalty !== null && rawLoyalty < effectivePrice ? rawLoyalty : null;
      const available = rec.available !== false && rec.disponivel !== false;

      out.push({
        id: `${id}__${store}`,
        store,
        product_id: readStr(rec, ['product_id', 'catalog_id']) || docProductId,
        ean: sanitizeEan(rec.gtin ?? rec.ean) ?? docEan,
        product_type_key:
          readStr(rec, ['product_type_key']).toLowerCase() || docProductTypeKey,
        available,
        effective_price: effectivePrice,
        regular_price: regularPrice,
        promo_price: promoPrice,
        loyalty_price: loyaltyPrice,
        discount_percent: sanitizeDiscountPercent(
          rec.discount_percent,
          effectivePrice,
          regularPrice,
        ),
        unit: readStr(rec, ['unit', 'unidade']) || null,
        sku: readStr(rec, ['sku', 'store_sku', 'id_produto']) || null,
        source_url: sanitizeHttpUrl(rec.source_url ?? rec.url ?? rec.link),
        image_url: sanitizeHttpUrl(rec.image_url ?? rec.imagem_url ?? rec.imagem),
        updated_at:
          readStr(rec, ['updated_at', 'coletado_em', 'fetched_at']) ||
          readStr(data, ['updated_at']) ||
          null,
      });
    }
  }

  return out;
}

function parseSimilarityEdges(
  rawDocs: ReadonlyArray<{ id: string; data: Record<string, unknown> }>,
): QuoteSimilarityEdgeRecord[] {
  const out: QuoteSimilarityEdgeRecord[] = [];
  for (const { id, data } of rawDocs) {
    const sourceId = readStr(data, ['source_product_id']);
    const targetId = readStr(data, ['target_product_id']);
    if (!sourceId || !targetId || sourceId === targetId) continue;

    const rawRel = readStr(data, ['relation_type']);
    const relationType: SimilarityRelationType =
      rawRel === 'exact_equivalent' ||
      rawRel === 'size_variant' ||
      rawRel === 'attribute_fallback'
        ? rawRel
        : 'attribute_fallback';

    const scoreRaw =
      typeof data.similarity_score === 'number' && Number.isFinite(data.similarity_score)
        ? data.similarity_score
        : 0.75;

    out.push({
      id,
      source_product_id: sourceId,
      target_product_id: targetId,
      product_type_key: readStr(data, ['product_type_key']).toLowerCase() || null,
      relation_type: relationType,
      similarity_score: Math.max(0.01, Math.min(1, Math.round(scoreRaw * 10000) / 10000)),
    });
  }
  return out;
}

function parseStoreEanIndexDocs(
  rawDocs: ReadonlyArray<{ id: string; data: Record<string, unknown> }>,
): QuoteStoreEanIndexRecord[] {
  const out: QuoteStoreEanIndexRecord[] = [];
  for (const { data } of rawDocs) {
    const netRaw = readStr(data, ['network']).toLowerCase();
    if (netRaw !== 'mambo' && netRaw !== 'naturaldaterra' && netRaw !== 'paodeacucar') {
      continue;
    }
    const ean = sanitizeEan(data.ean);
    const storeSkuId = readStr(data, ['store_sku_id']);
    const productId = readStr(data, ['product_id']);
    const storeProductName = readStr(data, ['store_product_name']);
    if (!ean || !storeSkuId || !productId || !storeProductName) continue;

    out.push({
      ean,
      network: netRaw,
      store_sku_id: storeSkuId,
      product_id: productId,
      store_product_name: storeProductName,
      updated_at: readStr(data, ['updated_at']) || null,
    });
  }
  return out;
}

function normalizeEanLookupKey(ean: string): string {
  return ean.replace(/\D+/g, '').replace(/^0+/, '');
}

const OBSOLETE_KEYS_BY_CANONICAL_TARGET: ReadonlyMap<string, ReadonlyArray<string>> = (() => {
  const map = new Map<string, string[]>();
  for (const [obsoleteKey, target] of Object.entries(OBSOLETE_TAXONOMY_NODE_MERGE_MAP)) {
    const canonical = target.product_type_key.trim().toLowerCase();
    const list = map.get(canonical) ?? [];
    list.push(obsoleteKey.trim().toLowerCase());
    map.set(canonical, list);
  }
  return map;
})();

function chunkArray<T>(items: ReadonlyArray<T>, size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function expandQueryKeysWithObsoleteAliases(canonicalKeys: ReadonlyArray<string>): string[] {
  const expanded = new Set<string>();
  for (const key of canonicalKeys) {
    const lower = key.trim().toLowerCase();
    if (!lower) continue;
    expanded.add(lower);
    for (const obs of OBSOLETE_KEYS_BY_CANONICAL_TARGET.get(lower) ?? []) {
      expanded.add(obs);
    }
  }
  return Array.from(expanded);
}

let cachedFirestoreSnapshot: {
  expiresAtMs: number;
  snapshot: QuoteCandidatesDataSnapshot;
} | null = null;

let cachedFirestoreTaxonomyNodes: {
  expiresAtMs: number;
  nodes: ProductTaxonomyNodeDoc[];
} | null = null;

const cachedScopedCatalogByKey = new Map<
  string,
  { expiresAtMs: number; docs: Array<Record<string, unknown> & { id: string }> }
>();
const cachedScopedSkusByKey = new Map<
  string,
  { expiresAtMs: number; records: StoreSkuIndexRecord[] }
>();
const cachedScopedSkusByGtin = new Map<
  string,
  { expiresAtMs: number; records: StoreSkuIndexRecord[] }
>();

function setBoundedCacheEntry<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.size >= MAX_SCOPED_CACHE_ENTRIES && !map.has(key)) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

export function invalidateQuoteCandidatesCache(): void {
  cachedFirestoreSnapshot = null;
  cachedFirestoreTaxonomyNodes = null;
  cachedScopedCatalogByKey.clear();
  cachedScopedSkusByKey.clear();
  cachedScopedSkusByGtin.clear();
}

export class FirestoreQuoteTaxonomyCandidatesStore implements QuoteTaxonomyCandidatesStore {
  private readonly db: Firestore;
  private readonly cacheTtlMs: number;
  private readonly taxonomyCacheTtlMs: number;

  constructor(options?: { db?: Firestore; cacheTtlMs?: number; taxonomyCacheTtlMs?: number }) {
    this.db = options?.db ?? getDb();
    this.cacheTtlMs = options?.cacheTtlMs ?? QUOTE_SNAPSHOT_CACHE_TTL_MS;
    this.taxonomyCacheTtlMs = options?.taxonomyCacheTtlMs ?? QUOTE_TAXONOMY_CACHE_TTL_MS;
  }

  async loadTaxonomyNodes(): Promise<ProductTaxonomyNodeDoc[]> {
    const now = Date.now();
    if (cachedFirestoreTaxonomyNodes && cachedFirestoreTaxonomyNodes.expiresAtMs > now) {
      return cachedFirestoreTaxonomyNodes.nodes;
    }

    const taxSnap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).get();
    const taxonomyNodes = taxSnap.docs.map((doc) =>
      normalizeTaxonomyNodeDoc(
        doc.id,
        (doc.data() as Record<string, unknown> | undefined) ?? {},
      ),
    );

    if (this.taxonomyCacheTtlMs > 0) {
      cachedFirestoreTaxonomyNodes = {
        expiresAtMs: now + this.taxonomyCacheTtlMs,
        nodes: taxonomyNodes,
      };
    }

    return taxonomyNodes;
  }

  async loadScopedData(
    query: QuoteCandidatesScopedQuery,
  ): Promise<Omit<QuoteCandidatesDataSnapshot, 'taxonomyNodes'>> {
    const now = Date.now();
    const uniqueQueryKeys = Array.from(
      new Set(query.queryKeys.map((k) => k.trim().toLowerCase()).filter(Boolean)),
    );
    const uniqueRequestEans = Array.from(
      new Set(query.eans.map((e) => sanitizeEan(e)).filter((e): e is string => Boolean(e))),
    );

    const catalogById = new Map<string, Record<string, unknown> & { id: string }>();
    const skuByDocId = new Map<string, StoreSkuIndexRecord>();

    const missingCatalogKeys: string[] = [];
    const missingSkuKeys: string[] = [];

    for (const key of uniqueQueryKeys) {
      const catEntry = cachedScopedCatalogByKey.get(key);
      if (catEntry && catEntry.expiresAtMs > now) {
        for (const doc of catEntry.docs) catalogById.set(doc.id, doc);
      } else {
        missingCatalogKeys.push(key);
      }

      const skuEntry = cachedScopedSkusByKey.get(key);
      if (skuEntry && skuEntry.expiresAtMs > now) {
        for (const rec of skuEntry.records) skuByDocId.set(`${rec.network}__${rec.store_sku_id}`, rec);
      } else {
        missingSkuKeys.push(key);
      }
    }

    const fetchedCatalogByKey = new Map<string, Array<Record<string, unknown> & { id: string }>>();
    for (const k of missingCatalogKeys) fetchedCatalogByKey.set(k, []);
    const fetchedSkusByKey = new Map<string, StoreSkuIndexRecord[]>();
    for (const k of missingSkuKeys) fetchedSkusByKey.set(k, []);

    const keyQueries: Promise<void>[] = [];

    for (const chunk of chunkArray(missingCatalogKeys, FIRESTORE_IN_QUERY_CHUNK_SIZE)) {
      keyQueries.push(
        this.db
          .collection(GLOBAL_CATALOG_COLLECTION)
          .where('product_type_key', 'in', chunk)
          .get()
          .then((snap) => {
            for (const doc of snap.docs) {
              const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
              const normalized = { id: doc.id, ...data };
              catalogById.set(doc.id, normalized);
              const rawKey = extractCatalogProductTypeKey(normalized);
              const bucket = fetchedCatalogByKey.get(rawKey);
              if (bucket) bucket.push(normalized);
            }
          })
          .catch(() => undefined),
      );
    }

    for (const chunk of chunkArray(missingSkuKeys, FIRESTORE_IN_QUERY_CHUNK_SIZE)) {
      keyQueries.push(
        this.db
          .collection(STORE_SKU_INDEX_COLLECTION)
          .where('mapped_product_type_key', 'in', chunk)
          .get()
          .then((snap) => {
            for (const doc of snap.docs) {
              const parsed = parseStoreSkuIndexDoc(
                (doc.data() as Record<string, unknown> | undefined) ?? {},
                doc.id,
              );
              if (!parsed) continue;
              skuByDocId.set(`${parsed.network}__${parsed.store_sku_id}`, parsed);
              const rawKey = (parsed.mapped_product_type_key ?? '').trim().toLowerCase();
              const bucket = fetchedSkusByKey.get(rawKey);
              if (bucket) bucket.push(parsed);
            }
          })
          .catch(() => undefined),
      );
    }

    for (const chunk of chunkArray(uniqueRequestEans, FIRESTORE_IN_QUERY_CHUNK_SIZE)) {
      keyQueries.push(
        this.db
          .collection(GLOBAL_CATALOG_COLLECTION)
          .where('ean', 'in', chunk)
          .get()
          .then((snap) => {
            for (const doc of snap.docs) {
              const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
              catalogById.set(doc.id, { id: doc.id, ...data });
            }
          })
          .catch(() => undefined),
      );
    }

    await Promise.all(keyQueries);

    if (this.cacheTtlMs > 0) {
      const expiresAtMs = now + this.cacheTtlMs;
      for (const [key, docs] of fetchedCatalogByKey.entries()) {
        setBoundedCacheEntry(cachedScopedCatalogByKey, key, { expiresAtMs, docs });
      }
      for (const [key, records] of fetchedSkusByKey.entries()) {
        setBoundedCacheEntry(cachedScopedSkusByKey, key, { expiresAtMs, records });
      }
    }

    // Busca ofertas no `store_sku_index` pelos EANs dos itens solicitados + SKUs do catálogo retornados
    const allLookupEans = new Set<string>(uniqueRequestEans);
    for (const doc of catalogById.values()) {
      const ean =
        sanitizeEan(doc.ean ?? doc.gtin) ?? (/^\d{8,14}$/.test(doc.id) ? doc.id : null);
      if (ean) allLookupEans.add(ean);
    }

    const missingGtins: string[] = [];
    for (const ean of allLookupEans) {
      const gtinEntry = cachedScopedSkusByGtin.get(ean);
      if (gtinEntry && gtinEntry.expiresAtMs > now) {
        for (const rec of gtinEntry.records) skuByDocId.set(`${rec.network}__${rec.store_sku_id}`, rec);
      } else {
        missingGtins.push(ean);
      }
    }

    if (missingGtins.length > 0) {
      const fetchedSkusByGtin = new Map<string, StoreSkuIndexRecord[]>();
      for (const g of missingGtins) fetchedSkusByGtin.set(g, []);

      await Promise.all(
        chunkArray(missingGtins, FIRESTORE_IN_QUERY_CHUNK_SIZE).map((chunk) =>
          this.db
            .collection(STORE_SKU_INDEX_COLLECTION)
            .where('gtin', 'in', chunk)
            .get()
            .then((snap) => {
              for (const doc of snap.docs) {
                const parsed = parseStoreSkuIndexDoc(
                  (doc.data() as Record<string, unknown> | undefined) ?? {},
                  doc.id,
                );
                if (!parsed) continue;
                skuByDocId.set(`${parsed.network}__${parsed.store_sku_id}`, parsed);
                if (parsed.gtin) {
                  const bucket = fetchedSkusByGtin.get(parsed.gtin);
                  if (bucket) bucket.push(parsed);
                }
              }
            })
            .catch(() => undefined),
        ),
      );

      if (this.cacheTtlMs > 0) {
        const expiresAtMs = now + this.cacheTtlMs;
        for (const [gtin, records] of fetchedSkusByGtin.entries()) {
          setBoundedCacheEntry(cachedScopedSkusByGtin, gtin, { expiresAtMs, records });
        }
      }
    }

    return {
      catalogDocs: Array.from(catalogById.values()),
      similarityEdges: [],
      deparaRecords: [],
      marketOffers: [],
      storeEanIndexRecords: [],
      storeSkuIndexRecords: Array.from(skuByDocId.values()),
    };
  }

  async loadSnapshot(): Promise<QuoteCandidatesDataSnapshot> {
    const now = Date.now();
    if (cachedFirestoreSnapshot && cachedFirestoreSnapshot.expiresAtMs > now) {
      return cachedFirestoreSnapshot.snapshot;
    }

    const [taxonomyNodes, catalogSnap, skuIndexSnap] = await Promise.all([
      this.loadTaxonomyNodes(),
      this.db.collection(GLOBAL_CATALOG_COLLECTION).get(),
      this.db
        .collection(STORE_SKU_INDEX_COLLECTION)
        .where('in_stock', '==', true)
        .limit(5000)
        .get()
        .catch(() => null),
    ]);

    const catalogDocs: Array<Record<string, unknown> & { id: string }> = catalogSnap.docs.map(
      (doc) => ({
        id: doc.id,
        ...((doc.data() as Record<string, unknown> | undefined) ?? {}),
      }),
    );

    // Coleção `product_similarity_edges` aposentada (Fase A)
    const similarityEdges: QuoteCandidatesDataSnapshot['similarityEdges'] = [];

    const storeSkuIndexRecords: StoreSkuIndexRecord[] = [];
    if (skuIndexSnap) {
      for (const doc of skuIndexSnap.docs) {
        const parsed = parseStoreSkuIndexDoc(
          (doc.data() as Record<string, unknown> | undefined) ?? {},
          doc.id,
        );
        if (parsed) storeSkuIndexRecords.push(parsed);
      }
    }

    const snapshot: QuoteCandidatesDataSnapshot = {
      taxonomyNodes,
      catalogDocs,
      similarityEdges,
      deparaRecords: [],
      marketOffers: [],
      storeEanIndexRecords: [],
      storeSkuIndexRecords,
    };

    if (this.cacheTtlMs > 0) {
      cachedFirestoreSnapshot = {
        expiresAtMs: now + this.cacheTtlMs,
        snapshot,
      };
    }

    return snapshot;
  }
}

interface ResolvedTaxonomyLookup {
  requested_key: string;
  resolved_product_type_key: string | null;
  resolution_status: TaxonomyResolutionStatus;
  node: ProductTaxonomyNodeDoc | null;
}

function resolveTaxonomyNodeDeterministically(
  requestedKey: string,
  activeNodes: ReadonlyArray<ProductTaxonomyNodeDoc>,
  activeByExactKey: ReadonlyMap<string, ProductTaxonomyNodeDoc>,
  activeByUniqueSuffix: ReadonlyMap<string, ProductTaxonomyNodeDoc | null>,
  activeByNormalizedLabel: ReadonlyMap<string, ProductTaxonomyNodeDoc | null>,
): ResolvedTaxonomyLookup {
  const trimmed = requestedKey.trim();
  const lower = trimmed.toLowerCase();

  // 1) Match exato em `product_type_key`
  const exact = activeByExactKey.get(lower);
  if (exact) {
    return {
      requested_key: trimmed,
      resolved_product_type_key: exact.product_type_key,
      resolution_status: 'exact',
      node: exact,
    };
  }

  // 2) Mapa canônico de chaves obsoletas fundidas
  const mergedTarget = resolveObsoleteTaxonomyMergeTarget(lower);
  if (mergedTarget) {
    const mergedNode = activeByExactKey.get(mergedTarget.product_type_key.toLowerCase());
    if (mergedNode) {
      return {
        requested_key: trimmed,
        resolved_product_type_key: mergedNode.product_type_key,
        resolution_status: 'resolved_alias',
        node: mergedNode,
      };
    }
  }

  // 3) Match único pelo sufixo pós-`__`
  const doubleIdx = lower.indexOf('__');
  const candidateSuffix = normalizeSearchToken(
    doubleIdx >= 0 ? lower.slice(doubleIdx + 2) : lower,
  );
  if (candidateSuffix) {
    const uniqueSuffixMatch = activeByUniqueSuffix.get(candidateSuffix);
    if (uniqueSuffixMatch) {
      return {
        requested_key: trimmed,
        resolved_product_type_key: uniqueSuffixMatch.product_type_key,
        resolution_status: 'resolved_alias',
        node: uniqueSuffixMatch,
      };
    }
  }

  // 4) Match normalizado por rótulo / produto_generico / search_aliases
  const normalizedToken = normalizeSearchToken(trimmed);
  if (normalizedToken) {
    const byLabel = activeByNormalizedLabel.get(normalizedToken);
    if (byLabel) {
      return {
        requested_key: trimmed,
        resolved_product_type_key: byLabel.product_type_key,
        resolution_status: 'resolved_alias',
        node: byLabel,
      };
    }

    // Fallback leve: verifica chave normalizada com `__` colapsado
    for (const node of activeNodes) {
      if (normalizeSearchToken(node.product_type_key) === normalizedToken) {
        return {
          requested_key: trimmed,
          resolved_product_type_key: node.product_type_key,
          resolution_status: 'resolved_alias',
          node,
        };
      }
    }
  }

  return {
    requested_key: trimmed,
    resolved_product_type_key: null,
    resolution_status: 'unresolved',
    node: null,
  };
}

function relationPriority(rel: QuoteCandidateRelationType): number {
  switch (rel) {
    case 'anchor_match':
      return 0;
    case 'historical_match':
      return 1;
    case 'exact_equivalent':
      return 2;
    case 'size_variant':
      return 3;
    case 'taxonomy_peer':
      return 4;
  }
}

function extractCatalogProductTypeKey(doc: Record<string, unknown>): string {
  const direct = readStr(doc, ['product_type_key']);
  if (direct) return direct.toLowerCase();
  if (doc.taxonomy && typeof doc.taxonomy === 'object') {
    const nested = readStr(doc.taxonomy as Record<string, unknown>, ['product_type_key']);
    if (nested) return nested.toLowerCase();
  }
  return '';
}

function extractCleanCatalogDisplayName(doc: Record<string, unknown> & { id: string }): string {
  const explicit = readStr(doc, [
    'clean_display_name',
    'commercial_name',
    'descricao_limpa',
    'nome_comercial',
  ]);
  if (explicit) return explicit;
  const resolved = resolveCatalogDisplayName({
    clean_display_name: typeof doc.clean_display_name === 'string' ? doc.clean_display_name : null,
    commercial_name: typeof doc.commercial_name === 'string' ? doc.commercial_name : null,
    nome: typeof doc.nome === 'string' ? doc.nome : null,
    descricao: typeof doc.descricao === 'string' ? doc.descricao : null,
    descricao_original:
      typeof doc.descricao_original === 'string' ? doc.descricao_original : null,
    marca: typeof doc.marca === 'string' ? doc.marca : null,
    produto_generico:
      typeof doc.produto_generico === 'string' ? doc.produto_generico : null,
    tamanho: typeof doc.tamanho === 'string' ? doc.tamanho : null,
  });
  return resolved || readStr(doc, ['nome', 'descricao', 'descricao_original']) || doc.id;
}

function extractCatalogObservedStores(doc: Record<string, unknown>): Set<SupportedRetailerSlug> {
  const stores = new Set<SupportedRetailerSlug>();
  const rawArrays = [doc.observed_stores, doc.redes_observadas, doc.store_aliases];
  for (const arr of rawArrays) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (typeof item !== 'string') continue;
      const prefix = item.includes(':') ? item.split(':')[0]! : item;
      const slug = normalizeRetailerSlug(prefix);
      if (slug) stores.add(slug);
    }
  }
  if (doc.store_prices && typeof doc.store_prices === 'object') {
    for (const key of Object.keys(doc.store_prices as Record<string, unknown>)) {
      const slug = normalizeRetailerSlug(key);
      if (slug) stores.add(slug);
    }
  }
  return stores;
}

function shouldReplaceOffer(
  existing: QuoteStoreOfferEntry | undefined,
  incoming: QuoteMarketOfferRecord,
): boolean {
  if (!existing) return true;
  if (!existing.available && incoming.available) return true;
  if (existing.available && !incoming.available) return false;
  if (existing.updated_at && incoming.updated_at && incoming.updated_at !== existing.updated_at) {
    return incoming.updated_at > existing.updated_at;
  }
  return incoming.effective_price < existing.effective_price;
}

function buildMarketOfferFromStoreSkuRecord(
  rec: StoreSkuIndexRecord,
): QuoteMarketOfferRecord | null {
  if (rec.price === null || !(rec.price > 0)) return null;
  const effectivePrice = Math.round(rec.price * 100) / 100;
  const regularPrice =
    typeof rec.regular_price === 'number' &&
    Number.isFinite(rec.regular_price) &&
    rec.regular_price >= effectivePrice
      ? Math.round(rec.regular_price * 100) / 100
      : effectivePrice;
  const promoPrice =
    typeof rec.promo_price === 'number' &&
    Number.isFinite(rec.promo_price) &&
    rec.promo_price > 0 &&
    rec.promo_price < regularPrice
      ? Math.round(rec.promo_price * 100) / 100
      : regularPrice > effectivePrice
        ? effectivePrice
        : null;
  const loyaltyPrice =
    typeof rec.loyalty_price === 'number' &&
    Number.isFinite(rec.loyalty_price) &&
    rec.loyalty_price > 0 &&
    rec.loyalty_price < effectivePrice
      ? Math.round(rec.loyalty_price * 100) / 100
      : null;

  return {
    id: `${rec.network}__${rec.store_sku_id}`,
    store: rec.network,
    product_id: rec.product_id,
    ean: rec.gtin,
    product_type_key: rec.mapped_product_type_key,
    available: rec.in_stock,
    effective_price: effectivePrice,
    regular_price: regularPrice,
    promo_price: promoPrice,
    loyalty_price: loyaltyPrice,
    discount_percent: sanitizeDiscountPercent(null, effectivePrice, regularPrice),
    unit: rec.measurement_unit,
    sku: rec.store_sku_id,
    source_url: rec.product_url,
    image_url: rec.image_url,
    updated_at: rec.updated_at,
    measurement_unit: rec.measurement_unit ?? null,
    unit_multiplier: rec.unit_multiplier ?? null,
    is_internal_weighable_ean: rec.is_internal_weighable_ean === true,
    raw_ean: rec.raw_ean ?? null,
  };
}

const VTEX_WEIGHABLE_NETWORK_SLUGS = new Set<SupportedRetailerSlug>([
  'oba',
  'mambo',
  'naturaldaterra',
]);

function inferStoreSkuPackSpec(
  rec: StoreSkuIndexRecord,
  fallbackBaseUnit: ConsumptionBaseUnit,
): { net_quantity_base: number | null; net_quantity_unit: ConsumptionBaseUnit; pack_units: number } {
  const fromName = extractCatalogSkuPackSpec(
    {
      id: `${rec.network}__${rec.store_sku_id}`,
      descricao: rec.store_product_name,
      commercial_name: rec.store_product_name,
    },
    fallbackBaseUnit,
  );
  if (fromName.net_quantity_base !== null) {
    return fromName;
  }

  if (rec.unit_multiplier !== null && rec.unit_multiplier > 0 && rec.measurement_unit) {
    const unit = rec.measurement_unit.trim().toLowerCase();
    // St. Marche (Shopify) pode carregar peso de frete legado em measurement_unit/unit_multiplier
    if (rec.network === 'stmarche' && (unit === 'kg' || unit === 'g' || unit === 'gr')) {
      return fromName;
    }
    if (unit === 'kg') {
      // Em pesáveis VTEX (`measurement_unit: 'kg'` com `unit_multiplier < 1`, ex.: 0.13 ou 0.1),
      // `effective_price` é o preço por 1 kg (enquanto `unit_multiplier` segue preservado para o carrinho).
      if (
        rec.unit_multiplier < 1 &&
        (VTEX_WEIGHABLE_NETWORK_SLUGS.has(rec.network) || rec.is_internal_weighable_ean === true)
      ) {
        return {
          net_quantity_base: 1,
          net_quantity_unit: 'kg',
          pack_units: 1,
        };
      }
      return {
        net_quantity_base: Math.round(rec.unit_multiplier * 10000) / 10000,
        net_quantity_unit: 'kg',
        pack_units: 1,
      };
    }
    if (unit === 'g' || unit === 'gr') {
      return {
        net_quantity_base: Math.round((rec.unit_multiplier / 1000) * 10000) / 10000,
        net_quantity_unit: 'kg',
        pack_units: 1,
      };
    }
    if (unit === 'l' || unit === 'lt') {
      return {
        net_quantity_base: Math.round(rec.unit_multiplier * 10000) / 10000,
        net_quantity_unit: 'l',
        pack_units: 1,
      };
    }
    if (unit === 'ml') {
      return {
        net_quantity_base: Math.round((rec.unit_multiplier / 1000) * 10000) / 10000,
        net_quantity_unit: 'l',
        pack_units: 1,
      };
    }
    if (unit === 'un' || unit === 'und') {
      return {
        net_quantity_base: Math.round(rec.unit_multiplier * 10000) / 10000,
        net_quantity_unit: 'un',
        pack_units: 1,
      };
    }
  }

  return fromName;
}

/**
 * Seleção estratificada de candidatos de cotação garantindo cota mínima por rede ativa
 * presente no nó antes de preencher os slots restantes até `maxCandidates`.
 * Preserva a ordem determinística de ranqueamento e a prioridade absoluta de `anchor_match`
 * e `historical_match`.
 */
export function selectStratifiedQuoteCandidates(
  sortedCandidates: ReadonlyArray<QuoteTaxonomyCandidateSku>,
  activeRetailerSlugs: ReadonlyArray<SupportedRetailerSlug>,
  maxCandidates: number,
): QuoteTaxonomyCandidateSku[] {
  if (sortedCandidates.length <= maxCandidates) {
    return [...sortedCandidates];
  }

  const hasAvailableOfferInNetwork = (
    cand: QuoteTaxonomyCandidateSku,
    slug: SupportedRetailerSlug,
  ): boolean => {
    const offer = cand.store_offers[slug];
    return Boolean(offer && offer.available && offer.effective_price > 0);
  };

  const selectedIndices = new Set<number>();
  const coveredByNetwork = new Map<SupportedRetailerSlug, number>();

  const markSelected = (idx: number): void => {
    selectedIndices.add(idx);
    const cand = sortedCandidates[idx]!;
    for (const slug of activeRetailerSlugs) {
      if (hasAvailableOfferInNetwork(cand, slug)) {
        coveredByNetwork.set(slug, (coveredByNetwork.get(slug) ?? 0) + 1);
      }
    }
  };

  // 1) Preserva sempre anchor_match e historical_match primeiro
  for (let i = 0; i < sortedCandidates.length && selectedIndices.size < maxCandidates; i += 1) {
    const rel = sortedCandidates[i]!.relation_type;
    if (rel === 'anchor_match' || rel === 'historical_match') {
      markSelected(i);
    }
  }

  // 2) Identifica quais redes ativas têm ao menos 1 oferta disponível no nó
  const presentNetworks = activeRetailerSlugs.filter((slug) =>
    sortedCandidates.some((cand) => hasAvailableOfferInNetwork(cand, slug)),
  );

  // 3) Garante cota mínima por rede ativa (1..3 slots por rede, respeitando maxCandidates)
  if (presentNetworks.length > 0 && selectedIndices.size < maxCandidates) {
    const minQuotaPerNetwork = Math.max(
      1,
      Math.min(3, Math.floor(maxCandidates / presentNetworks.length)),
    );

    for (
      let targetQuota = 1;
      targetQuota <= minQuotaPerNetwork && selectedIndices.size < maxCandidates;
      targetQuota += 1
    ) {
      for (const slug of presentNetworks) {
        if (selectedIndices.size >= maxCandidates) break;
        if ((coveredByNetwork.get(slug) ?? 0) >= targetQuota) continue;

        for (let i = 0; i < sortedCandidates.length; i += 1) {
          if (selectedIndices.has(i)) continue;
          if (hasAvailableOfferInNetwork(sortedCandidates[i]!, slug)) {
            markSelected(i);
            break;
          }
        }
      }
    }
  }

  // 4) Preenche os slots restantes seguindo estritamente o ranking determinístico
  for (let i = 0; i < sortedCandidates.length && selectedIndices.size < maxCandidates; i += 1) {
    if (!selectedIndices.has(i)) {
      markSelected(i);
    }
  }

  return Array.from(selectedIndices)
    .sort((a, b) => a - b)
    .map((idx) => sortedCandidates[idx]!);
}

function buildQuoteStoreOfferEntry(
  offerRec: QuoteMarketOfferRecord,
  fallbackSku: string | null,
): QuoteStoreOfferEntry {
  const entry: QuoteStoreOfferEntry = {
    store: offerRec.store,
    available: offerRec.available,
    effective_price: offerRec.effective_price,
    regular_price: offerRec.regular_price,
    promo_price:
      offerRec.promo_price ??
      (offerRec.regular_price !== null && offerRec.regular_price > offerRec.effective_price
        ? offerRec.effective_price
        : null),
    loyalty_price: offerRec.loyalty_price ?? null,
    discount_percent: offerRec.discount_percent,
    unit: offerRec.unit,
    sku: offerRec.sku ?? fallbackSku,
    source_url: offerRec.source_url,
    image_url: offerRec.image_url,
    updated_at: offerRec.updated_at,
  };
  if (offerRec.measurement_unit !== undefined) {
    entry.measurement_unit = offerRec.measurement_unit;
  }
  if (offerRec.unit_multiplier !== undefined) {
    entry.unit_multiplier = offerRec.unit_multiplier;
  }
  if (offerRec.is_internal_weighable_ean !== undefined) {
    entry.is_internal_weighable_ean = offerRec.is_internal_weighable_ean;
  }
  if (offerRec.raw_ean !== undefined) {
    entry.raw_ean = offerRec.raw_ean;
  }
  return entry;
}

/**
 * Resolve em lote candidatos de cotação por `product_type_key`, hidratando:
 * - `canonical_pack_spec` do nó na `product_taxonomy` (base_unit, typical_net_quantity_base,
 *   expected_price_basis, reference_price_median, p25_price, p75_price, brand_sensitivity, culinary_form_class);
 * - Top SKUs daquele `product_type_key` no `global_products_catalog` + `store_sku_index` via consultas
 *   indexadas por `mapped_product_type_key` e `gtin` (sem full scan da coleção), com seleção estratificada
 *   por rede ativa, marca preservada e metadados retrocompatíveis de pesáveis.
 */
export async function getQuoteTaxonomyCandidates(
  request: QuoteTaxonomyCandidatesRequest,
  options?: { store?: QuoteTaxonomyCandidatesStore },
): Promise<QuoteTaxonomyCandidatesResponse> {
  const store = options?.store ?? new FirestoreQuoteTaxonomyCandidatesStore();

  const normalizedCep = normalizeCepDigits(request.cep);
  const maxCandidates = Math.max(
    1,
    Math.min(
      MAX_QUOTE_CANDIDATES_PER_KEY,
      Math.round(request.max_candidates_per_key ?? DEFAULT_MAX_QUOTE_CANDIDATES_PER_KEY),
    ),
  );

  // Carrega taxonomia primeiro quando o store suporta consultas indexadas (`loadTaxonomyNodes` + `loadScopedData`)
  const useScopedQueries =
    typeof store.loadTaxonomyNodes === 'function' && typeof store.loadScopedData === 'function';

  let fullSnapshot: QuoteCandidatesDataSnapshot | null = null;
  const taxonomyNodes = useScopedQueries
    ? await store.loadTaxonomyNodes!()
    : (fullSnapshot = await store.loadSnapshot()).taxonomyNodes;

  // 1) Índices determinísticos de `product_taxonomy` ativa e cotável (exclui nós auxiliares como bazar)
  const activeNodes = taxonomyNodes.filter(
    (n) =>
      n.active !== false &&
      n.quotable !== false &&
      n.product_type_key.trim().toLowerCase() !== BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY,
  );
  const activeByExactKey = new Map<string, ProductTaxonomyNodeDoc>();
  const suffixCounts = new Map<string, ProductTaxonomyNodeDoc[]>();
  const labelCounts = new Map<string, ProductTaxonomyNodeDoc[]>();

  for (const node of activeNodes) {
    const exactKey = node.product_type_key.trim().toLowerCase();
    if (!exactKey) continue;
    activeByExactKey.set(exactKey, node);

    const idx = exactKey.indexOf('__');
    if (idx >= 0) {
      const suffix = normalizeSearchToken(exactKey.slice(idx + 2));
      if (suffix) {
        const list = suffixCounts.get(suffix) ?? [];
        list.push(node);
        suffixCounts.set(suffix, list);
      }
    }

    const labelCandidates = new Set<string>();
    for (const rawLabel of [
      node.product_type_label,
      node.produto_generico,
      ...(node.search_aliases ?? []),
    ]) {
      if (typeof rawLabel === 'string' && rawLabel.trim().length > 0) {
        const tok = normalizeSearchToken(rawLabel);
        if (tok) labelCandidates.add(tok);
      }
    }
    for (const tok of labelCandidates) {
      const list = labelCounts.get(tok) ?? [];
      list.push(node);
      labelCounts.set(tok, list);
    }
  }

  const activeByUniqueSuffix = new Map<string, ProductTaxonomyNodeDoc | null>();
  for (const [suffix, list] of suffixCounts.entries()) {
    activeByUniqueSuffix.set(suffix, list.length === 1 ? list[0]! : null);
  }

  const activeByNormalizedLabel = new Map<string, ProductTaxonomyNodeDoc | null>();
  for (const [tok, list] of labelCounts.entries()) {
    activeByNormalizedLabel.set(tok, list.length === 1 ? list[0]! : null);
  }

  // Pré-resolve os itens solicitados para carregar apenas os nós/EANs necessários via consulta indexada
  const preResolvedItems = request.items.map((item) => {
    const requestedKey = item.product_type_key.trim();
    const resolved = resolveTaxonomyNodeDeterministically(
      requestedKey,
      activeNodes,
      activeByExactKey,
      activeByUniqueSuffix,
      activeByNormalizedLabel,
    );
    return { item, requestedKey, resolved };
  });

  const snapshot: QuoteCandidatesDataSnapshot = fullSnapshot
    ? fullSnapshot
    : await (async () => {
        const canonicalKeys = Array.from(
          new Set(
            preResolvedItems
              .map((entry) => entry.resolved.resolved_product_type_key?.trim().toLowerCase() ?? '')
              .filter(
                (key) => Boolean(key) && key !== BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY,
              ),
          ),
        );
        const requestEans = new Set<string>();
        for (const { item } of preResolvedItems) {
          const anchor = sanitizeEan(item.anchor_ean);
          if (anchor) requestEans.add(anchor);
          for (const rawHist of item.historical_eans ?? []) {
            const clean = sanitizeEan(rawHist);
            if (clean) requestEans.add(clean);
          }
        }

        if (canonicalKeys.length === 0 && requestEans.size === 0) {
          return {
            taxonomyNodes,
            catalogDocs: [],
            similarityEdges: [],
            deparaRecords: [],
            marketOffers: [],
            storeEanIndexRecords: [],
            storeSkuIndexRecords: [],
          };
        }

        const queryKeys = expandQueryKeysWithObsoleteAliases(canonicalKeys);
        const scoped = await store.loadScopedData!({
          canonicalKeys,
          queryKeys,
          eans: Array.from(requestEans),
        });
        return { taxonomyNodes, ...scoped };
      })();

  // 2) Índices de `global_products_catalog` por ID, EAN e `product_type_key`
  const catalogById = new Map<string, Record<string, unknown> & { id: string }>();
  const catalogByEan = new Map<string, Array<Record<string, unknown> & { id: string }>>();
  const catalogByTaxonomyKey = new Map<
    string,
    Array<Record<string, unknown> & { id: string }>
  >();

  for (const rawDoc of snapshot.catalogDocs) {
    if (rawDoc.archived === true || rawDoc.deleted === true) continue;
    if (
      rawDoc.excluded_from_supermarket === true ||
      rawDoc.catalog_status === 'out_of_scope' ||
      rawDoc.catalog_status === 'pending' ||
      rawDoc.needs_review === true ||
      rawDoc.needs_curation === true
    ) {
      continue;
    }
    if (
      rawDoc.manual_override !== true &&
      isLowConfidenceFallbackSource(rawDoc.taxonomy_source, rawDoc.classification_layer)
    ) {
      continue;
    }
    if (rawDoc.is_bundle === true || isMultiProductBundle(rawDoc)) {
      continue;
    }
    const rawPtk = extractCatalogProductTypeKey(rawDoc);
    const scopeCheck = evaluateSupermarketScopeGate({
      ncm: typeof rawDoc.ncm === 'string' ? rawDoc.ncm : null,
      description:
        typeof (rawDoc.descricao_original ?? rawDoc.descricao ?? rawDoc.clean_display_name) ===
        'string'
          ? String(rawDoc.descricao_original ?? rawDoc.descricao ?? rawDoc.clean_display_name)
          : null,
      commercialName: typeof rawDoc.commercial_name === 'string' ? rawDoc.commercial_name : null,
      categoriaMacro: typeof rawDoc.categoria_macro === 'string' ? rawDoc.categoria_macro : null,
      subcategoria: typeof rawDoc.subcategoria === 'string' ? rawDoc.subcategoria : null,
      productTypeKey: rawPtk,
    });
    if (!scopeCheck.in_scope) {
      continue;
    }

    catalogById.set(rawDoc.id, rawDoc);

    const ean =
      sanitizeEan(rawDoc.ean ?? rawDoc.gtin) ??
      (/^\d{8,14}$/.test(rawDoc.id) ? rawDoc.id : null);
    if (ean) {
      const byEan = catalogByEan.get(ean) ?? [];
      byEan.push(rawDoc);
      catalogByEan.set(ean, byEan);
    }

    if (rawPtk) {
      const merged =
        resolveObsoleteTaxonomyMergeTarget(rawPtk)?.product_type_key.toLowerCase() ?? rawPtk;
      const list = catalogByTaxonomyKey.get(merged) ?? [];
      list.push(rawDoc);
      catalogByTaxonomyKey.set(merged, list);
    }
  }

  // 3) Grafo `product_similarity_edges`: vizinhança bidirecional + centralidade ponderada
  // (considera estritamente arestas cujas duas pontas passaram pelos portões unitários e de escopo)
  const adjacencyByProductId = new Map<
    string,
    Array<{ neighbor_id: string; relation_type: SimilarityRelationType; similarity_score: number }>
  >();
  const weightedDegreeByProductId = new Map<string, number>();
  const maxDegreeByTaxonomyKey = new Map<string, number>();

  for (const edge of snapshot.similarityEdges) {
    if (!catalogById.has(edge.source_product_id) || !catalogById.has(edge.target_product_id)) {
      continue;
    }
    const outList = adjacencyByProductId.get(edge.source_product_id) ?? [];
    outList.push({
      neighbor_id: edge.target_product_id,
      relation_type: edge.relation_type,
      similarity_score: edge.similarity_score,
    });
    adjacencyByProductId.set(edge.source_product_id, outList);

    const inList = adjacencyByProductId.get(edge.target_product_id) ?? [];
    inList.push({
      neighbor_id: edge.source_product_id,
      relation_type: edge.relation_type,
      similarity_score: edge.similarity_score,
    });
    adjacencyByProductId.set(edge.target_product_id, inList);

    const weight =
      edge.relation_type === 'exact_equivalent'
        ? edge.similarity_score * 1.2
        : edge.relation_type === 'size_variant'
          ? edge.similarity_score * 1.0
          : edge.similarity_score * 0.6;

    for (const pid of [edge.source_product_id, edge.target_product_id]) {
      const next = (weightedDegreeByProductId.get(pid) ?? 0) + weight;
      weightedDegreeByProductId.set(pid, next);
      const skuDoc = catalogById.get(pid);
      const ptk =
        edge.product_type_key ||
        (skuDoc ? extractCatalogProductTypeKey(skuDoc) : '');
      if (ptk) {
        const prevMax = maxDegreeByTaxonomyKey.get(ptk) ?? 0;
        if (next > prevMax) maxDegreeByTaxonomyKey.set(ptk, next);
      }
    }
  }

  // 4) Índice determinístico único: `store_sku_index` unificado (redes ativas — Oba atrás da flag)
  const activeRetailerSlugs = getActiveRetailerSlugs();
  const activeRetailerSet = new Set<SupportedRetailerSlug>(activeRetailerSlugs);
  const storeSkuByGtin = new Map<
    string,
    Partial<Record<SupportedRetailerSlug, StoreSkuIndexRecord>>
  >();
  const storeSkuByStoreAndSku = new Map<string, StoreSkuIndexRecord>();
  const storeSkuByTaxonomyKey = new Map<string, StoreSkuIndexRecord[]>();

  for (const skuRec of snapshot.storeSkuIndexRecords ?? []) {
    if (!activeRetailerSet.has(skuRec.network)) continue;
    storeSkuByStoreAndSku.set(`${skuRec.network}__${skuRec.store_sku_id}`, skuRec);

    if (skuRec.gtin) {
      const exactEntry = storeSkuByGtin.get(skuRec.gtin) ?? {};
      const existingRec = exactEntry[skuRec.network];
      if (!existingRec || skuRec.updated_at >= existingRec.updated_at) {
        exactEntry[skuRec.network] = skuRec;
        storeSkuByGtin.set(skuRec.gtin, exactEntry);
      }

      const normKey = normalizeEanLookupKey(skuRec.gtin);
      if (normKey && normKey !== skuRec.gtin) {
        const normEntry = storeSkuByGtin.get(normKey) ?? {};
        const existingNorm = normEntry[skuRec.network];
        if (!existingNorm || skuRec.updated_at >= existingNorm.updated_at) {
          normEntry[skuRec.network] = skuRec;
          storeSkuByGtin.set(normKey, normEntry);
        }
      }
    }

    if (skuRec.mapped_product_type_key) {
      const rawKey = skuRec.mapped_product_type_key.trim().toLowerCase();
      if (rawKey) {
        const merged =
          resolveObsoleteTaxonomyMergeTarget(rawKey)?.product_type_key.toLowerCase() ?? rawKey;
        const list = storeSkuByTaxonomyKey.get(merged) ?? [];
        list.push(skuRec);
        storeSkuByTaxonomyKey.set(merged, list);
      }
    }
  }

  // 5) Processa cada item solicitado de forma isolada (sem rejeitar o lote por chave desconhecida)
  const resultsByKey: Record<string, QuoteTaxonomyKeyResult> = {};

  for (const { item, requestedKey, resolved } of preResolvedItems) {

    if (!resolved.node || !resolved.resolved_product_type_key) {
      resultsByKey[requestedKey] = {
        requested_key: requestedKey,
        resolved_product_type_key: null,
        resolution_status: 'unresolved',
        canonical_pack_spec: null,
        candidates: [],
      };
      continue;
    }

    const taxonomyNode = resolved.node;
    const canonicalKey = resolved.resolved_product_type_key;
    const canonicalKeyLower = canonicalKey.toLowerCase();
    if (
      taxonomyNode.quotable === false ||
      canonicalKeyLower === BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY
    ) {
      resultsByKey[requestedKey] = {
        requested_key: requestedKey,
        resolved_product_type_key: null,
        resolution_status: 'unresolved',
        canonical_pack_spec: null,
        candidates: [],
      };
      continue;
    }

    const physicalSpec = inferPhysicalTaxonomySpecForNode({
      product_type_key: taxonomyNode.product_type_key,
      produto_generico: taxonomyNode.produto_generico,
      product_type_label: taxonomyNode.product_type_label,
      categoria_macro: taxonomyNode.categoria_macro,
      subcategoria: taxonomyNode.subcategoria,
      onde_guardamos_efetivo: taxonomyNode.onde_guardamos_efetivo,
      per_capita_daily_consumption: taxonomyNode.per_capita_daily_consumption,
      consumption_base_unit: taxonomyNode.consumption_base_unit,
      brand_sensitivity: taxonomyNode.brand_sensitivity,
      culinary_form_class: taxonomyNode.culinary_form_class,
      dimensional_profile: taxonomyNode.dimensional_profile,
      basal_config: taxonomyNode.basal_config ?? null,
    });

    const anchorEan = sanitizeEan(item.anchor_ean);
    const historicalEanSet = new Set<string>();
    for (const rawHist of item.historical_eans ?? []) {
      const cleanHist = sanitizeEan(rawHist);
      if (cleanHist && cleanHist !== anchorEan) {
        historicalEanSet.add(cleanHist);
      }
    }

    // Identifica SKUs semente a partir de `anchor_ean` e `historical_eans`
    const candidateRelationById = new Map<
      string,
      { relation_type: QuoteCandidateRelationType; similarity_score: number }
    >();
    const candidateDocsById = new Map<string, Record<string, unknown> & { id: string }>();
    const seedIds: string[] = [];

    const registerCandidate = (
      skuDoc: Record<string, unknown> & { id: string },
      relationType: QuoteCandidateRelationType,
      similarityScore: number,
    ) => {
      candidateDocsById.set(skuDoc.id, skuDoc);
      const prev = candidateRelationById.get(skuDoc.id);
      if (
        !prev ||
        relationPriority(relationType) < relationPriority(prev.relation_type) ||
        (relationPriority(relationType) === relationPriority(prev.relation_type) &&
          similarityScore > prev.similarity_score)
      ) {
        candidateRelationById.set(skuDoc.id, {
          relation_type: relationType,
          similarity_score: Math.round(similarityScore * 10000) / 10000,
        });
      }
    };

    if (anchorEan) {
      for (const seedDoc of catalogByEan.get(anchorEan) ?? []) {
        const seedPtk = extractCatalogProductTypeKey(seedDoc);
        const mergedSeedPtk =
          (seedPtk
            ? resolveObsoleteTaxonomyMergeTarget(seedPtk)?.product_type_key.toLowerCase()
            : null) ?? seedPtk;
        if (!mergedSeedPtk || mergedSeedPtk === canonicalKeyLower) {
          registerCandidate(seedDoc, 'anchor_match', 1.0);
          seedIds.push(seedDoc.id);
        }
      }
    }

    for (const histEan of historicalEanSet) {
      for (const seedDoc of catalogByEan.get(histEan) ?? []) {
        const seedPtk = extractCatalogProductTypeKey(seedDoc);
        const mergedSeedPtk =
          (seedPtk
            ? resolveObsoleteTaxonomyMergeTarget(seedPtk)?.product_type_key.toLowerCase()
            : null) ?? seedPtk;
        if (!mergedSeedPtk || mergedSeedPtk === canonicalKeyLower) {
          registerCandidate(seedDoc, 'historical_match', 0.98);
          seedIds.push(seedDoc.id);
        }
      }
    }

    // Expande vizinhos `exact_equivalent` e `size_variant` do grafo `product_similarity_edges`
    for (const seedId of seedIds) {
      for (const neighbor of adjacencyByProductId.get(seedId) ?? []) {
        if (
          neighbor.relation_type !== 'exact_equivalent' &&
          neighbor.relation_type !== 'size_variant'
        ) {
          continue;
        }
        const neighborDoc = catalogById.get(neighbor.neighbor_id);
        if (!neighborDoc) continue;
        const neighborPtk = extractCatalogProductTypeKey(neighborDoc);
        const mergedNeighborPtk =
          (neighborPtk
            ? resolveObsoleteTaxonomyMergeTarget(neighborPtk)?.product_type_key.toLowerCase()
            : null) ?? neighborPtk;
        if (mergedNeighborPtk && mergedNeighborPtk !== canonicalKeyLower) {
          continue;
        }
        registerCandidate(
          neighborDoc,
          neighbor.relation_type,
          neighbor.similarity_score,
        );
      }
    }

    // Inclui os SKUs diretos do `product_type_key` em `global_products_catalog`
    for (const peerDoc of catalogByTaxonomyKey.get(canonicalKeyLower) ?? []) {
      const pack = extractCatalogSkuPackSpec(peerDoc, physicalSpec.base_unit);
      let peerSimilarity = 0.78;
      if (
        pack.net_quantity_base !== null &&
        pack.net_quantity_unit === physicalSpec.base_unit &&
        physicalSpec.typical_net_quantity_base > 0
      ) {
        const ratio = pack.net_quantity_base / physicalSpec.typical_net_quantity_base;
        const closeness = Math.max(0, 1 - Math.min(1, Math.abs(Math.log(Math.max(0.05, ratio)))));
        peerSimilarity = Math.round((0.72 + 0.16 * closeness) * 10000) / 10000;
      }
      registerCandidate(peerDoc, 'taxonomy_peer', peerSimilarity);
    }

    // Hidrata candidatos com `depara_by_store`, `store_offers`, `graph_centrality` e `store_presence_count`
    const maxWeightedDegree = maxDegreeByTaxonomyKey.get(canonicalKeyLower) ?? 0;
    const dynamicPriceSamples: number[] = [];
    const hydratedCandidates: QuoteTaxonomyCandidateSku[] = [];
    const coveredEans = new Set<string>();
    const coveredStoreSkus = new Set<string>();

    for (const [productId, skuDoc] of candidateDocsById.entries()) {
      const relInfo = candidateRelationById.get(productId) ?? {
        relation_type: 'taxonomy_peer',
        similarity_score: 0.75,
      };
      const ean =
        sanitizeEan(skuDoc.ean ?? skuDoc.gtin) ??
        (/^\d{8,14}$/.test(productId) ? productId : null);
      const packSpec = extractCatalogSkuPackSpec(skuDoc, physicalSpec.base_unit);

      // `depara_by_store`: fonte única determinística `store_sku_index` (4 redes incluindo St. Marche)
      const deparaByStore: Partial<Record<SupportedRetailerSlug, QuoteStoreDeparaEntry>> = {};
      const skuIndexMatches = ean
        ? (storeSkuByGtin.get(ean) ??
          storeSkuByGtin.get(normalizeEanLookupKey(ean)) ??
          null)
        : null;

      if (skuIndexMatches) {
        for (const net of activeRetailerSlugs) {
          const skuHit = skuIndexMatches[net];
          if (skuHit) {
            deparaByStore[net] = {
              store: net,
              store_sku: skuHit.store_sku_id,
              receipt_alias: skuHit.store_product_name,
              store_category_path: skuHit.store_category_path,
              matched_by: 'ean',
            };
          }
        }
      }

      // `store_offers`: vincula ofertas exclusivamente do `store_sku_index` unificado
      const storeOffers: Partial<Record<SupportedRetailerSlug, QuoteStoreOfferEntry>> = {};
      const candidateOfferRecords: QuoteMarketOfferRecord[] = [];

      if (skuIndexMatches) {
        for (const net of activeRetailerSlugs) {
          const skuHit = skuIndexMatches[net];
          if (!skuHit) continue;
          const synthOffer = buildMarketOfferFromStoreSkuRecord(skuHit);
          if (synthOffer) candidateOfferRecords.push(synthOffer);
        }
      }

      for (const slug of activeRetailerSlugs) {
        const dpEntry = deparaByStore[slug];
        if (dpEntry?.store_sku) {
          const storeSkuKey = `${slug}__${dpEntry.store_sku}`;
          coveredStoreSkus.add(storeSkuKey);
          const directSkuRec = storeSkuByStoreAndSku.get(storeSkuKey);
          if (directSkuRec) {
            const synthOffer = buildMarketOfferFromStoreSkuRecord(directSkuRec);
            if (synthOffer) candidateOfferRecords.push(synthOffer);
          }
        }
      }

      if (ean) {
        coveredEans.add(ean);
        const normEan = normalizeEanLookupKey(ean);
        if (normEan) coveredEans.add(normEan);
      }

      for (const offerRec of candidateOfferRecords) {
        if (shouldReplaceOffer(storeOffers[offerRec.store], offerRec)) {
          storeOffers[offerRec.store] = buildQuoteStoreOfferEntry(
            offerRec,
            deparaByStore[offerRec.store]?.store_sku ?? null,
          );
        }
      }

      // Coleta amostra de preço normalizada dentro de [0.5x .. 2.0x] do tamanho físico típico
      // caso o nó ainda não tenha `reference_price_median` persistido
      for (const slug of activeRetailerSlugs) {
        const offer = storeOffers[slug];
        if (!offer || !offer.available || offer.effective_price <= 0) continue;
        if (
          packSpec.net_quantity_base !== null &&
          packSpec.net_quantity_unit === physicalSpec.base_unit &&
          physicalSpec.typical_net_quantity_base > 0
        ) {
          const pricePerBaseUnit = offer.effective_price / packSpec.net_quantity_base;
          if (
            !isUnitPricePhysicallyPlausibleForNode({
              productTypeKey: canonicalKey,
              baseUnit: physicalSpec.base_unit,
              typicalNetQuantityBase: physicalSpec.typical_net_quantity_base,
              pricePerBaseUnit,
            })
          ) {
            continue;
          }
          const sizeRatio = packSpec.net_quantity_base / physicalSpec.typical_net_quantity_base;
          if (sizeRatio < 0.5 || sizeRatio > 2.0) continue;
          const scale = physicalSpec.typical_net_quantity_base / packSpec.net_quantity_base;
          dynamicPriceSamples.push(Math.round(offer.effective_price * scale * 100) / 100);
        }
      }

      // `store_presence_count` (redes ativas distintas)
      const presenceStores = extractCatalogObservedStores(skuDoc);
      for (const slug of activeRetailerSlugs) {
        if (deparaByStore[slug] || storeOffers[slug]?.available) {
          presenceStores.add(slug);
        }
      }

      // `graph_centrality` (0..1)
      const explicitCentrality =
        typeof skuDoc.graph_centrality === 'number' &&
        Number.isFinite(skuDoc.graph_centrality) &&
        skuDoc.graph_centrality >= 0
          ? Math.min(1, Math.round(skuDoc.graph_centrality * 10000) / 10000)
          : null;
      const rawWeightedDegree = weightedDegreeByProductId.get(productId) ?? 0;
      const computedCentrality =
        maxWeightedDegree > 0
          ? Math.min(1, Math.round((rawWeightedDegree / maxWeightedDegree) * 10000) / 10000)
          : 0;

      const rawBrand = readStr(skuDoc, ['marca', 'brand']);
      const normalizedBrand = rawBrand ? normalizeBrand(rawBrand) || rawBrand : null;
      const firstOfferWithMeta = activeRetailerSlugs
        .map((slug) => storeOffers[slug])
        .find(
          (offer) =>
            offer &&
            (offer.measurement_unit != null ||
              offer.unit_multiplier != null ||
              offer.is_internal_weighable_ean === true ||
              offer.raw_ean != null),
        );

      const gpcCandidate: QuoteTaxonomyCandidateSku = {
        product_id: productId,
        ean,
        clean_display_name: extractCleanCatalogDisplayName(skuDoc),
        brand: normalizedBrand,
        product_type_key: canonicalKey,
        net_quantity_base: packSpec.net_quantity_base,
        net_quantity_unit: packSpec.net_quantity_unit,
        pack_units: packSpec.pack_units,
        graph_centrality: explicitCentrality ?? computedCentrality,
        store_presence_count: presenceStores.size,
        relation_type: relInfo.relation_type,
        similarity_score: relInfo.similarity_score,
        depara_by_store: deparaByStore,
        store_offers: storeOffers,
      };
      if (firstOfferWithMeta) {
        if (firstOfferWithMeta.measurement_unit !== undefined) {
          gpcCandidate.measurement_unit = firstOfferWithMeta.measurement_unit;
        }
        if (firstOfferWithMeta.unit_multiplier !== undefined) {
          gpcCandidate.unit_multiplier = firstOfferWithMeta.unit_multiplier;
        }
        if (firstOfferWithMeta.is_internal_weighable_ean !== undefined) {
          gpcCandidate.is_internal_weighable_ean = firstOfferWithMeta.is_internal_weighable_ean;
        }
        if (firstOfferWithMeta.raw_ean !== undefined) {
          gpcCandidate.raw_ean = firstOfferWithMeta.raw_ean;
        }
      }

      hydratedCandidates.push(gpcCandidate);
    }

    // Candidatos nativos diretamente de `store_sku_index` (cobrindo St. Marche com `gtin: null`
    // e SKUs das 4 redes mapeados deterministicamente via `mapped_product_type_key`)
    const nativeSkuGroups = new Map<string, StoreSkuIndexRecord[]>();
    for (const skuRec of storeSkuByTaxonomyKey.get(canonicalKeyLower) ?? []) {
      const storeSkuKey = `${skuRec.network}__${skuRec.store_sku_id}`;
      if (coveredStoreSkus.has(storeSkuKey)) continue;
      if (
        skuRec.gtin &&
        (coveredEans.has(skuRec.gtin) || coveredEans.has(normalizeEanLookupKey(skuRec.gtin)))
      ) {
        continue;
      }

      if (
        isMultiProductBundle({
          descricao: skuRec.store_product_name,
          commercial_name: skuRec.store_product_name,
        })
      ) {
        continue;
      }
      const scopeCheck = evaluateSupermarketScopeGate({
        description: skuRec.store_product_name,
        storeCategoryPath: skuRec.store_category_path,
        productTypeKey: canonicalKeyLower,
      });
      if (!scopeCheck.in_scope) continue;

      const groupKey = skuRec.gtin ? `ean:${skuRec.gtin}` : `sku:${storeSkuKey}`;
      const list = nativeSkuGroups.get(groupKey) ?? [];
      list.push(skuRec);
      nativeSkuGroups.set(groupKey, list);
    }

    for (const groupRecords of nativeSkuGroups.values()) {
      if (groupRecords.length === 0) continue;

      // Ordena registros do grupo de forma determinística (em estoque + preço válido primeiro)
      const sortedGroup = [...groupRecords].sort((a, b) => {
        const aReady = a.in_stock && a.price !== null && a.price > 0 ? 1 : 0;
        const bReady = b.in_stock && b.price !== null && b.price > 0 ? 1 : 0;
        if (bReady !== aReady) return bReady - aReady;
        if (b.updated_at !== a.updated_at) return b.updated_at.localeCompare(a.updated_at);
        return `${a.network}__${a.store_sku_id}`.localeCompare(`${b.network}__${b.store_sku_id}`);
      });

      const primary = sortedGroup[0]!;
      const candidateEan = primary.gtin;
      const productId = candidateEan ?? `${primary.network}__${primary.store_sku_id}`;
      const packSpec = inferStoreSkuPackSpec(primary, physicalSpec.base_unit);

      const deparaByStore: Partial<Record<SupportedRetailerSlug, QuoteStoreDeparaEntry>> = {};
      const storeOffers: Partial<Record<SupportedRetailerSlug, QuoteStoreOfferEntry>> = {};
      const candidateOfferRecords: QuoteMarketOfferRecord[] = [];
      const presenceStores = new Set<SupportedRetailerSlug>();

      for (const rec of sortedGroup) {
        presenceStores.add(rec.network);
        if (!deparaByStore[rec.network]) {
          deparaByStore[rec.network] = {
            store: rec.network,
            store_sku: rec.store_sku_id,
            receipt_alias: rec.store_product_name,
            store_category_path: rec.store_category_path,
            matched_by: rec.gtin ? 'ean' : 'catalog_id',
          };
        }
        const synthOffer = buildMarketOfferFromStoreSkuRecord(rec);
        if (synthOffer) candidateOfferRecords.push(synthOffer);
      }

      for (const offerRec of candidateOfferRecords) {
        if (shouldReplaceOffer(storeOffers[offerRec.store], offerRec)) {
          storeOffers[offerRec.store] = buildQuoteStoreOfferEntry(
            offerRec,
            deparaByStore[offerRec.store]?.store_sku ?? null,
          );
        }
      }

      for (const slug of activeRetailerSlugs) {
        const offer = storeOffers[slug];
        if (!offer || !offer.available || offer.effective_price <= 0) continue;
        presenceStores.add(slug);
        if (
          packSpec.net_quantity_base !== null &&
          packSpec.net_quantity_unit === physicalSpec.base_unit &&
          physicalSpec.typical_net_quantity_base > 0
        ) {
          const pricePerBaseUnit = offer.effective_price / packSpec.net_quantity_base;
          if (
            !isUnitPricePhysicallyPlausibleForNode({
              productTypeKey: canonicalKey,
              baseUnit: physicalSpec.base_unit,
              typicalNetQuantityBase: physicalSpec.typical_net_quantity_base,
              pricePerBaseUnit,
            })
          ) {
            continue;
          }
          const sizeRatio = packSpec.net_quantity_base / physicalSpec.typical_net_quantity_base;
          if (sizeRatio < 0.5 || sizeRatio > 2.0) continue;
          const scale = physicalSpec.typical_net_quantity_base / packSpec.net_quantity_base;
          dynamicPriceSamples.push(Math.round(offer.effective_price * scale * 100) / 100);
        }
      }

      let relationType: QuoteCandidateRelationType = 'taxonomy_peer';
      let similarityScore = 0.78;
      if (candidateEan && anchorEan && candidateEan === anchorEan) {
        relationType = 'anchor_match';
        similarityScore = 1.0;
      } else if (candidateEan && historicalEanSet.has(candidateEan)) {
        relationType = 'historical_match';
        similarityScore = 0.98;
      } else if (
        packSpec.net_quantity_base !== null &&
        packSpec.net_quantity_unit === physicalSpec.base_unit &&
        physicalSpec.typical_net_quantity_base > 0
      ) {
        const ratio = packSpec.net_quantity_base / physicalSpec.typical_net_quantity_base;
        const closeness = Math.max(0, 1 - Math.min(1, Math.abs(Math.log(Math.max(0.05, ratio)))));
        similarityScore = Math.round((0.72 + 0.16 * closeness) * 10000) / 10000;
      }

      const rawNativeBrand =
        sortedGroup.find((rec) => typeof rec.brand === 'string' && rec.brand.trim().length > 0)
          ?.brand?.trim() ?? '';
      const normalizedNativeBrand = rawNativeBrand
        ? normalizeBrand(rawNativeBrand) || rawNativeBrand
        : null;

      const nativeCandidate: QuoteTaxonomyCandidateSku = {
        product_id: productId,
        ean: candidateEan,
        clean_display_name: primary.store_product_name,
        brand: normalizedNativeBrand,
        product_type_key: canonicalKey,
        net_quantity_base: packSpec.net_quantity_base,
        net_quantity_unit: packSpec.net_quantity_unit,
        pack_units: packSpec.pack_units,
        graph_centrality: 0,
        store_presence_count: presenceStores.size,
        relation_type: relationType,
        similarity_score: similarityScore,
        depara_by_store: deparaByStore,
        store_offers: storeOffers,
        measurement_unit: primary.measurement_unit ?? null,
        unit_multiplier: primary.unit_multiplier ?? null,
        is_internal_weighable_ean: primary.is_internal_weighable_ean === true,
        raw_ean: primary.raw_ean ?? null,
      };

      hydratedCandidates.push(nativeCandidate);
    }

    // Sanidade determinística de packSize / preço por unidade base:
    // remove ofertas com preço unitário fisicamente impossível ou outlier extremo (<0.25x ou >4.0x da mediana do nó)
    const typicalQtyForSanity =
      physicalSpec.typical_net_quantity_base > 0 ? physicalSpec.typical_net_quantity_base : 1;

    const computeOfferUnitPriceMetrics = (
      cand: QuoteTaxonomyCandidateSku,
      offer: QuoteStoreOfferEntry,
    ): { pricePerBaseUnit: number; normalizedTypicalPrice: number } | null => {
      if (!offer.available || offer.effective_price <= 0) return null;
      if (
        cand.net_quantity_base !== null &&
        cand.net_quantity_base > 0 &&
        cand.net_quantity_unit === physicalSpec.base_unit
      ) {
        const pricePerBaseUnit = offer.effective_price / cand.net_quantity_base;
        return {
          pricePerBaseUnit,
          normalizedTypicalPrice: pricePerBaseUnit * typicalQtyForSanity,
        };
      }
      if (cand.net_quantity_base === null) {
        const pricePerBaseUnit = offer.effective_price / typicalQtyForSanity;
        return {
          pricePerBaseUnit,
          normalizedTypicalPrice: offer.effective_price,
        };
      }
      return null;
    };

    const plausiblePeerTypicalPrices: number[] = [];
    for (const cand of hydratedCandidates) {
      for (const slug of activeRetailerSlugs) {
        const offer = cand.store_offers[slug];
        if (!offer) continue;
        const metrics = computeOfferUnitPriceMetrics(cand, offer);
        if (!metrics) continue;
        if (
          isUnitPricePhysicallyPlausibleForNode({
            productTypeKey: canonicalKey,
            baseUnit: physicalSpec.base_unit,
            typicalNetQuantityBase: typicalQtyForSanity,
            pricePerBaseUnit: metrics.pricePerBaseUnit,
          })
        ) {
          plausiblePeerTypicalPrices.push(metrics.normalizedTypicalPrice);
        }
      }
    }

    const peerMedianTypicalPrice =
      plausiblePeerTypicalPrices.length >= 3
        ? computePriceQuartilesFromSamples(plausiblePeerTypicalPrices).reference_price_median
        : null;
    const anchorMedianTypicalPrice =
      taxonomyNode.reference_price_median != null && taxonomyNode.reference_price_median > 0
        ? taxonomyNode.reference_price_median
        : peerMedianTypicalPrice;

    const sanitizedCandidates: QuoteTaxonomyCandidateSku[] = [];
    for (const cand of hydratedCandidates) {
      let hadAvailableOfferInitially = false;
      let droppedAnyOffer = false;

      for (const slug of activeRetailerSlugs) {
        const offer = cand.store_offers[slug];
        if (!offer || !offer.available || offer.effective_price <= 0) continue;
        hadAvailableOfferInitially = true;
        const metrics = computeOfferUnitPriceMetrics(cand, offer);
        if (!metrics) continue;

        const passesPhysical = isUnitPricePhysicallyPlausibleForNode({
          productTypeKey: canonicalKey,
          baseUnit: physicalSpec.base_unit,
          typicalNetQuantityBase: typicalQtyForSanity,
          pricePerBaseUnit: metrics.pricePerBaseUnit,
        });
        const passesMedianRatio =
          anchorMedianTypicalPrice === null ||
          (metrics.normalizedTypicalPrice / anchorMedianTypicalPrice >= 0.25 &&
            metrics.normalizedTypicalPrice / anchorMedianTypicalPrice <= 4.0);

        if (!passesPhysical || !passesMedianRatio) {
          delete cand.store_offers[slug];
          droppedAnyOffer = true;
        }
      }

      if (droppedAnyOffer) {
        const remainingStores = new Set<SupportedRetailerSlug>();
        for (const slug of activeRetailerSlugs) {
          if (cand.store_offers[slug]?.available || cand.depara_by_store[slug]) {
            remainingStores.add(slug);
          }
        }
        cand.store_presence_count = remainingStores.size;
      }

      let remainingAvailableOffers = 0;
      for (const slug of activeRetailerSlugs) {
        const offer = cand.store_offers[slug];
        if (offer && offer.available && offer.effective_price > 0) {
          remainingAvailableOffers += 1;
        }
      }

      // Se um candidato peer/equivalente tinha ofertas e TODAS foram descartadas como outlier de packSize/preço,
      // remove o candidato da cotação (preserva âncora/histórico e fixtures de catálogo sem ofertas).
      if (
        hadAvailableOfferInitially &&
        remainingAvailableOffers === 0 &&
        cand.relation_type !== 'anchor_match' &&
        cand.relation_type !== 'historical_match'
      ) {
        continue;
      }

      sanitizedCandidates.push(cand);
    }

    // Ordenação determinística dos candidatos
    const countAvailableOffers = (cand: QuoteTaxonomyCandidateSku): number => {
      let count = 0;
      for (const slug of activeRetailerSlugs) {
        const offer = cand.store_offers[slug];
        if (offer && offer.available && offer.effective_price > 0) count += 1;
      }
      return count;
    };

    sanitizedCandidates.sort((a, b) => {
      const relDiff = relationPriority(a.relation_type) - relationPriority(b.relation_type);
      if (relDiff !== 0) return relDiff;

      const offerDiff = countAvailableOffers(b) - countAvailableOffers(a);
      if (offerDiff !== 0) return offerDiff;

      if (b.store_presence_count !== a.store_presence_count) {
        return b.store_presence_count - a.store_presence_count;
      }

      if (b.similarity_score !== a.similarity_score) {
        return b.similarity_score - a.similarity_score;
      }

      if (b.graph_centrality !== a.graph_centrality) {
        return b.graph_centrality - a.graph_centrality;
      }

      return a.product_id.localeCompare(b.product_id);
    });

    const fallbackQuartiles =
      taxonomyNode.reference_price_median == null && dynamicPriceSamples.length > 0
        ? computePriceQuartilesFromSamples(dynamicPriceSamples)
        : null;

    const canonicalPackSpec: QuoteCanonicalPackSpec = {
      base_unit: physicalSpec.base_unit,
      typical_net_quantity_base: physicalSpec.typical_net_quantity_base,
      expected_price_basis:
        taxonomyNode.dimensional_profile?.price_basis ?? physicalSpec.expected_price_basis,
      reference_price_median:
        taxonomyNode.reference_price_median ??
        fallbackQuartiles?.reference_price_median ??
        null,
      p25_price: taxonomyNode.p25_price ?? fallbackQuartiles?.p25_price ?? null,
      p75_price: taxonomyNode.p75_price ?? fallbackQuartiles?.p75_price ?? null,
      brand_sensitivity: physicalSpec.brand_sensitivity,
      culinary_form_class: physicalSpec.culinary_form_class,
    };

    const outputSlotKey =
      resultsByKey[canonicalKey] === undefined && requestedKey === canonicalKey
        ? canonicalKey
        : requestedKey;

    resultsByKey[outputSlotKey] = {
      requested_key: requestedKey,
      resolved_product_type_key: canonicalKey,
      resolution_status: resolved.resolution_status,
      canonical_pack_spec: canonicalPackSpec,
      candidates: selectStratifiedQuoteCandidates(
        sanitizedCandidates,
        activeRetailerSlugs,
        maxCandidates,
      ),
    };
  }

  return {
    ok: true,
    cep: normalizedCep,
    total_requested_items: request.items.length,
    results_by_key: resultsByKey,
  };
}
