import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { normalizarSupermercado, slugifySupermercadoRede } from '../engines/ingestion.ts';
import { isValidCanonicalProductTypeKey } from '../engines/taxonomy.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import { normalizeStoreOfferForRead } from './marketPriceCacheService.ts';
import { resolveOfficialPartnerNetwork } from './shoppingSessionsFeedbackService.ts';
import {
  FirestoreProductTaxonomyStore,
  type ProductTaxonomyNodeDoc,
  type ProductTaxonomyStore,
} from './taxonomyCommercialEnricher.ts';

export type PriceBenchmarkBaseUnit = 'R$/kg' | 'R$/L' | 'R$/un';
export type PriceBenchmarkBasis = 'PER_WEIGHT' | 'PER_VOLUME' | 'PER_PACK';

export interface NetworkPriceBenchmarkEntry {
  rede: string;
  rede_slug: string;
  mediana: number;
  min: number;
  max: number;
  receipt_samples: number;
  cache_samples: number;
  fresh_cache_samples: number;
  latest_cache_effective_price: number | null;
  latest_cache_regular_price: number | null;
}

export interface ProductPriceBenchmark {
  product_type_key: string;
  produto_generico: string;
  product_type_label: string;
  categoria_macro: string;
  subcategoria: string;
  base_unit: PriceBenchmarkBaseUnit;
  price_basis: PriceBenchmarkBasis;
  mediana_historica: number;
  historical_median: number;
  receipt_median: number | null;
  cache_median: number | null;
  faixa_minima: number;
  faixa_maxima: number;
  min_price: number;
  max_price: number;
  rede_mais_barata: string | null;
  cheapest_network: string | null;
  rede_mais_barata_slug: string | null;
  cheapest_network_slug: string | null;
  rede_mais_barata_mediana: number | null;
  receipt_samples: number;
  cache_samples: number;
  fresh_cache_samples: number;
  total_samples: number;
  by_network: NetworkPriceBenchmarkEntry[];
  last_observed_at: string | null;
}

export interface PriceBenchmarksResponse {
  ok: true;
  generated_at: string;
  summary: {
    total_product_types: number;
    total_receipt_samples: number;
    total_cache_samples: number;
    fresh_cache_samples: number;
    networks_covered: string[];
  };
  benchmarks: ProductPriceBenchmark[];
}

export interface CheckoutAccuracySessionRow {
  id: string;
  uid: string | null;
  rede: string;
  status: string;
  closed_at: string | null;
  valor_final_cesta: number | null;
  valor_final_cesta_regular: number | null;
  economia_oferta_brl: number | null;
  economia_oferta_percent: number | null;
  valor_real_checkout: number | null;
  desvio_checkout_brl: number | null;
  desvio_checkout_percent: number | null;
}

export interface CheckoutAccuracyAuditSummary {
  total_sessions: number;
  sessions_with_quote: number;
  sessions_with_regular_comparison: number;
  sessions_with_real_checkout: number;
  total_quoted_cesta: number;
  total_regular_cesta: number;
  estimated_promo_savings_total: number;
  estimated_promo_savings_percent: number | null;
  avg_checkout_delta_brl: number | null;
  avg_checkout_delta_percent: number | null;
  avg_abs_error_percent: number | null;
  accuracy_score_percent: number | null;
  recent_sessions: CheckoutAccuracySessionRow[];
}

export interface PriceBenchmarksDataStore {
  listUserPurchases(options?: {
    uid?: string;
    limitUsers?: number;
    limitPurchasesPerUser?: number;
  }): Promise<Array<Record<string, unknown> & { id: string; uid?: string }>>;
  listMarketPriceCache(
    limit?: number,
    options?: {
      productTypeKeys?: ReadonlyArray<string>;
      network?: string;
    },
  ): Promise<Array<Record<string, unknown> & { id: string }>>;
  listGlobalCatalog(limit?: number): Promise<Array<Record<string, unknown> & { id: string }>>;
}

export interface ComputePriceBenchmarksParams {
  productTypeKeys?: ReadonlyArray<string>;
  macro?: string;
  network?: string;
  uid?: string;
  includeStaleCache?: boolean;
  limit?: number;
  nowMs?: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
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

function readPositiveNum(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): number | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val.replace(',', '.').trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return null;
}

function toIsoOrNull(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 1_000_000_000_000) {
    return new Date(value).toISOString();
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    if (typeof rec.toDate === 'function') {
      try {
        return (rec.toDate as () => Date)().toISOString();
      } catch {
        return null;
      }
    }
    if (typeof rec._seconds === 'number') return new Date(rec._seconds * 1000).toISOString();
    if (typeof rec.seconds === 'number') return new Date(rec.seconds * 1000).toISOString();
  }
  return null;
}

export function computeMedian(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return round2((sorted[mid - 1]! + sorted[mid]!) / 2);
  }
  return round2(sorted[mid]!);
}

/**
 * Extrai peso (kg) ou volume (L) de embalagem a partir de texto (ex.: "500g", "1,5L", "6x350ml").
 */
export function extractPackMeasurementBase(
  rawText: string,
): { dimension: 'weight' | 'volume'; qtyBase: number } | null {
  if (!rawText || typeof rawText !== 'string') return null;

  // Multipack (ex.: "6x350ml", "2 x 500g")
  const multiMatch = rawText.match(
    /\b(\d{1,2})\s*[xX]\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gr|ml|l|lt)\b/i,
  );
  if (multiMatch) {
    const mult = Number.parseInt(multiMatch[1]!, 10);
    const val = Number.parseFloat(multiMatch[2]!.replace(',', '.'));
    const unit = multiMatch[3]!.toLowerCase();
    if (Number.isFinite(mult) && mult > 0 && Number.isFinite(val) && val > 0) {
      const total = mult * val;
      if (unit === 'kg') return { dimension: 'weight', qtyBase: total };
      if (unit === 'g' || unit === 'gr') return { dimension: 'weight', qtyBase: total / 1000 };
      if (unit === 'l' || unit === 'lt') return { dimension: 'volume', qtyBase: total };
      if (unit === 'ml') return { dimension: 'volume', qtyBase: total / 1000 };
    }
  }

  // Embalagem simples (ex.: "500g", "1kg", "1,5L", "350ml")
  const singleMatch = rawText.match(/\b(\d+(?:[.,]\d+)?)\s*(kg|g|gr|ml|l|lt)\b/i);
  if (singleMatch) {
    const val = Number.parseFloat(singleMatch[1]!.replace(',', '.'));
    const unit = singleMatch[2]!.toLowerCase();
    if (Number.isFinite(val) && val > 0) {
      if (unit === 'kg') return { dimension: 'weight', qtyBase: val };
      if (unit === 'g' || unit === 'gr') return { dimension: 'weight', qtyBase: val / 1000 };
      if (unit === 'l' || unit === 'lt') return { dimension: 'volume', qtyBase: val };
      if (unit === 'ml') return { dimension: 'volume', qtyBase: val / 1000 };
    }
  }

  return null;
}

function basisToBaseUnit(basis: PriceBenchmarkBasis): PriceBenchmarkBaseUnit {
  if (basis === 'PER_WEIGHT') return 'R$/kg';
  if (basis === 'PER_VOLUME') return 'R$/L';
  return 'R$/un';
}

function inferTargetBasisForNode(
  taxNode: ProductTaxonomyNodeDoc | undefined,
  sampleUnits: ReadonlyArray<{ priceBasis?: string; unit?: string; description?: string }>,
): PriceBenchmarkBasis {
  const profileBasis = taxNode?.dimensional_profile?.price_basis;
  if (profileBasis === 'PER_WEIGHT' || profileBasis === 'PER_VOLUME' || profileBasis === 'PER_PACK') {
    return profileBasis;
  }

  let weightVotes = 0;
  let volumeVotes = 0;
  let packVotes = 0;

  for (const s of sampleUnits) {
    const pb = (s.priceBasis ?? '').toUpperCase();
    if (pb === 'PER_WEIGHT') {
      weightVotes += 2;
      continue;
    }
    if (pb === 'PER_VOLUME') {
      volumeVotes += 2;
      continue;
    }
    if (pb === 'PER_PACK') {
      packVotes += 2;
      continue;
    }
    const u = (s.unit ?? '').trim().toUpperCase();
    if (u === 'KG' || u === 'G' || u === 'GR') {
      weightVotes += 1;
    } else if (u === 'L' || u === 'LT' || u === 'ML') {
      volumeVotes += 1;
    } else {
      packVotes += 1;
    }
  }

  if (weightVotes > volumeVotes && weightVotes >= packVotes && weightVotes > 0) {
    return 'PER_WEIGHT';
  }
  if (volumeVotes > weightVotes && volumeVotes >= packVotes && volumeVotes > 0) {
    return 'PER_VOLUME';
  }
  return 'PER_PACK';
}

function normalizePriceToBasis(params: {
  rawPrice: number;
  targetBasis: PriceBenchmarkBasis;
  itemUnit?: string;
  itemPriceBasis?: string;
  netQuantityBase?: number | null;
  description?: string;
  typicalUnitWeightKg?: number;
}): number | null {
  const {
    rawPrice,
    targetBasis,
    itemUnit,
    itemPriceBasis,
    netQuantityBase,
    description,
    typicalUnitWeightKg,
  } = params;

  if (!Number.isFinite(rawPrice) || rawPrice <= 0 || rawPrice > 50_000) {
    return null;
  }

  const upperUnit = (itemUnit ?? '').trim().toUpperCase();
  const upperBasis = (itemPriceBasis ?? '').trim().toUpperCase();
  const parsedPack = description ? extractPackMeasurementBase(description) : null;

  if (targetBasis === 'PER_WEIGHT') {
    if (netQuantityBase && netQuantityBase > 0 && netQuantityBase <= 50 && netQuantityBase !== 1) {
      return round2(rawPrice / netQuantityBase);
    }
    if (upperUnit === 'KG' || (upperBasis === 'PER_WEIGHT' && (!netQuantityBase || netQuantityBase === 1))) {
      return round2(rawPrice);
    }
    if (upperUnit === 'G' || upperUnit === 'GR') {
      return round2(rawPrice * 1000);
    }
    if (parsedPack && parsedPack.dimension === 'weight' && parsedPack.qtyBase > 0) {
      return round2(rawPrice / parsedPack.qtyBase);
    }
    if (typicalUnitWeightKg && typicalUnitWeightKg > 0 && typicalUnitWeightKg <= 50) {
      return round2(rawPrice / typicalUnitWeightKg);
    }
    return round2(rawPrice);
  }

  if (targetBasis === 'PER_VOLUME') {
    if (netQuantityBase && netQuantityBase > 0 && netQuantityBase <= 50 && netQuantityBase !== 1) {
      return round2(rawPrice / netQuantityBase);
    }
    if (upperUnit === 'L' || upperUnit === 'LT' || (upperBasis === 'PER_VOLUME' && (!netQuantityBase || netQuantityBase === 1))) {
      return round2(rawPrice);
    }
    if (upperUnit === 'ML') {
      return round2(rawPrice * 1000);
    }
    if (parsedPack && parsedPack.dimension === 'volume' && parsedPack.qtyBase > 0) {
      return round2(rawPrice / parsedPack.qtyBase);
    }
    return round2(rawPrice);
  }

  // PER_PACK (R$/un)
  return round2(rawPrice);
}

interface RawObservation {
  productTypeKey: string;
  source: 'receipt' | 'cache';
  rede: string;
  redeSlug: string;
  rawPrice: number;
  regularPrice: number | null;
  isFreshCache: boolean;
  unit: string;
  priceBasis: string;
  netQuantityBase: number | null;
  description: string;
  observedAt: string | null;
  produtoGenerico?: string;
  categoriaMacro?: string;
  subcategoria?: string;
}

export class FirestorePriceBenchmarksStore implements PriceBenchmarksDataStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listUserPurchases(options?: {
    uid?: string;
    limitUsers?: number;
    limitPurchasesPerUser?: number;
  }): Promise<Array<Record<string, unknown> & { id: string; uid?: string }>> {
    const uidFilter = options?.uid?.trim();
    const limitPerUser = Math.max(1, Math.min(400, options?.limitPurchasesPerUser ?? 150));

    const purchaseFields = [
      'supermercado',
      'rede',
      'estabelecimento',
      'mercado',
      'nome_estabelecimento',
      'store_name',
      'data_emissao',
      'data_compra',
      'dataEmissao',
      'created_at',
      'updated_at',
      'itens',
      'items',
    ] as const;

    if (uidFilter) {
      const safeUid = sanitizeFirestoreDocId(uidFilter);
      try {
        const snap = await this.db
          .collection(`users/${safeUid}/compras`)
          .select(...purchaseFields)
          .limit(limitPerUser)
          .get();
        return snap.docs.map((doc) => ({
          id: doc.id,
          uid: safeUid,
          ...((doc.data() as Record<string, unknown> | undefined) ?? {}),
        }));
      } catch {
        return [];
      }
    }

    const limitUsers = Math.max(1, Math.min(80, options?.limitUsers ?? 40));
    const userIds = new Set<string>();
    try {
      const usersSnap = await this.db.collection('users').select().limit(limitUsers).get();
      for (const doc of usersSnap.docs) userIds.add(doc.id);
    } catch {
      // ignora se coleção users não tiver documentos diretos
    }

    try {
      const groupSnap = await this.db
        .collectionGroup('compras')
        .select(...purchaseFields)
        .limit(limitUsers * limitPerUser)
        .get();
      if (groupSnap.docs.length > 0) {
        return groupSnap.docs.map((doc) => {
          const parentUid = doc.ref.parent.parent?.id;
          return {
            id: doc.id,
            ...(parentUid ? { uid: parentUid } : {}),
            ...((doc.data() as Record<string, unknown> | undefined) ?? {}),
          };
        });
      }
    } catch {
      // fallback por usuário abaixo
    }

    const all: Array<Record<string, unknown> & { id: string; uid?: string }> = [];
    for (const uid of userIds) {
      try {
        const snap = await this.db
          .collection(`users/${sanitizeFirestoreDocId(uid)}/compras`)
          .select(...purchaseFields)
          .limit(limitPerUser)
          .get();
        for (const doc of snap.docs) {
          all.push({
            id: doc.id,
            uid,
            ...((doc.data() as Record<string, unknown> | undefined) ?? {}),
          });
        }
      } catch {
        // segue próximo usuário
      }
    }
    return all;
  }

  async listMarketPriceCache(
    limit = 1500,
    options?: {
      productTypeKeys?: ReadonlyArray<string>;
      network?: string;
    },
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    const skuSelectFields = [
      'network',
      'store_product_name',
      'mapped_product_type_key',
      'price',
      'regular_price',
      'promo_price',
      'in_stock',
      'product_url',
      'measurement_unit',
      'unit_multiplier',
      'gtin',
      'updated_at',
    ] as const;

    const mapDoc = (
      doc: { id: string; data: () => unknown },
    ): Record<string, unknown> & { id: string } => {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      return {
        id: doc.id,
        ...data,
        rede_slug: data.network,
        market: data.network,
        product_name: data.store_product_name,
        descricao: data.store_product_name,
        product_type_key: data.mapped_product_type_key,
        effective_price: data.price,
        price: data.price,
        available: data.in_stock,
        source_url: data.product_url,
      };
    };

    const safeLimit = Math.max(1, Math.min(3000, Math.floor(limit)));
    const normalizedNetwork = options?.network
      ? normalizeMarketForBenchmark(options.network).redeSlug
      : '';
    const uniqueKeys = Array.from(
      new Set(
        (options?.productTypeKeys ?? [])
          .map((k) => k.trim().toLowerCase())
          .filter(Boolean),
      ),
    );

    try {
      // Quando `productTypeKeys` está presente, usa o índice composto `mapped_product_type_key + in_stock`
      // (ou `mapped_product_type_key + network + in_stock`) com `.select(...)` e `.limit(...)`
      if (uniqueKeys.length > 0) {
        const CHUNK_SIZE = 30;
        const collected: Array<Record<string, unknown> & { id: string }> = [];
        for (let i = 0; i < uniqueKeys.length && collected.length < safeLimit; i += CHUNK_SIZE) {
          const chunk = uniqueKeys.slice(i, i + CHUNK_SIZE);
          const remaining = safeLimit - collected.length;
          let q = this.db
            .collection('store_sku_index')
            .where('mapped_product_type_key', 'in', chunk)
            .where('in_stock', '==', true);
          if (normalizedNetwork) {
            q = q.where('network', '==', normalizedNetwork);
          }
          const snap = await q.select(...skuSelectFields).limit(remaining).get();
          for (const doc of snap.docs) {
            collected.push(mapDoc(doc));
          }
        }
        return collected;
      }

      // Redirecionado de `market_price_cache` (aposentada) para `store_sku_index` (Fase A)
      let query = this.db
        .collection('store_sku_index')
        .where('in_stock', '==', true);
      if (normalizedNetwork) {
        query = query.where('network', '==', normalizedNetwork);
      }
      const snap = await query
        .select(...skuSelectFields)
        .limit(safeLimit)
        .get();
      return snap.docs.map((doc) => mapDoc(doc));
    } catch {
      return [];
    }
  }

  async listGlobalCatalog(
    limit = 2000,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    try {
      const snap = await this.db.collection('global_products_catalog').limit(limit).get();
      return snap.docs.map((doc) => ({
        id: doc.id,
        ...((doc.data() as Record<string, unknown> | undefined) ?? {}),
      }));
    } catch {
      return [];
    }
  }
}

function normalizeMarketForBenchmark(rawMarket: string): { rede: string; redeSlug: string } {
  const partner = resolveOfficialPartnerNetwork(rawMarket);
  if (partner) {
    return { rede: partner.redeNome, redeSlug: partner.taxonomyNetworkSlug };
  }
  const normalized = normalizarSupermercado(rawMarket) || rawMarket.trim() || 'Mercado';
  const slug = slugifySupermercadoRede(normalized).replace(/_/g, '') || 'mercado';
  return { rede: normalized, redeSlug: slug };
}

/**
 * Consolida preços históricos reais de notas fiscais (`compras`) + cotações válidas do
 * `Cache 4 Redes` (`StoreOffer`), normalizando por `product_type_key` e unidade base
 * (`R$/kg`, `R$/L` ou `R$/un`).
 */
export async function computePriceBenchmarks(
  params: ComputePriceBenchmarksParams = {},
  deps?: {
    store?: PriceBenchmarksDataStore;
    taxonomyStore?: ProductTaxonomyStore;
  },
): Promise<PriceBenchmarksResponse> {
  const store = deps?.store ?? new FirestorePriceBenchmarksStore();
  const taxonomyStore = deps?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const nowMs = params.nowMs ?? Date.now();
  const includeStaleCache = params.includeStaleCache !== false;
  const maxBenchmarks = Math.max(1, Math.min(500, params.limit ?? 200));

  const [purchases, catalogDocs, taxonomyNodes] = await Promise.all([
    store.listUserPurchases({ uid: params.uid }).catch(() => []),
    store.listGlobalCatalog(2000).catch(() => []),
    taxonomyStore.listTaxonomyNodes(1500).catch(() => []),
  ]);

  const taxonomyByKey = new Map<string, ProductTaxonomyNodeDoc>();
  for (const node of taxonomyNodes) {
    const key = (node.product_type_key || node.id).trim().toLowerCase();
    if (key) taxonomyByKey.set(key, node);
  }

  const catalogPtkById = new Map<string, { ptk: string; macro: string; sub: string; generic: string }>();
  for (const doc of catalogDocs) {
    const ptk = readStr(doc, ['product_type_key']).toLowerCase();
    if (!ptk || !isValidCanonicalProductTypeKey(ptk)) continue;
    const entry = {
      ptk,
      macro: readStr(doc, ['categoria_macro']),
      sub: readStr(doc, ['subcategoria']),
      generic: readStr(doc, ['produto_generico', 'product_type_label']),
    };
    catalogPtkById.set(doc.id, entry);
    const gtin = readStr(doc, ['gtin', 'ean']);
    if (gtin && !catalogPtkById.has(gtin)) {
      catalogPtkById.set(gtin, entry);
    }
  }

  const explicitProductTypeKeys =
    params.productTypeKeys && params.productTypeKeys.length > 0
      ? params.productTypeKeys
      : undefined;

  let effectiveCacheKeys: ReadonlyArray<string> | undefined = explicitProductTypeKeys;
  if (!effectiveCacheKeys && params.uid) {
    const derivedKeys = new Set<string>();
    for (const purchase of purchases) {
      const rawItems = Array.isArray(purchase.itens)
        ? purchase.itens
        : Array.isArray(purchase.items)
          ? purchase.items
          : [];
      for (const rawItem of rawItems) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
        const item = rawItem as Record<string, unknown>;
        let ptk = readStr(item, ['product_type_key', 'productTypeKey']).toLowerCase();
        if (!ptk || !isValidCanonicalProductTypeKey(ptk)) {
          const catId = readStr(item, ['catalog_id', 'catalog_doc_id', 'gtin_valido', 'gtin', 'ean']);
          ptk = (catId ? catalogPtkById.get(catId)?.ptk : undefined) ?? '';
        }
        if (ptk && isValidCanonicalProductTypeKey(ptk)) {
          derivedKeys.add(ptk);
        }
      }
    }
    effectiveCacheKeys = Array.from(derivedKeys);
  }

  const cacheDocs =
    params.uid && effectiveCacheKeys && effectiveCacheKeys.length === 0
      ? []
      : await store
          .listMarketPriceCache(1500, {
            productTypeKeys: effectiveCacheKeys,
            network: params.network,
          })
          .catch(() => []);

  const rawByKey = new Map<string, RawObservation[]>();
  const pushObservation = (obs: RawObservation) => {
    const list = rawByKey.get(obs.productTypeKey);
    if (list) list.push(obs);
    else rawByKey.set(obs.productTypeKey, [obs]);
  };

  // 1. Preços reais pagos nas notas fiscais ingeridas (`compras`)
  for (const purchase of purchases) {
    const marketRaw = readStr(purchase, [
      'supermercado',
      'rede',
      'estabelecimento',
      'mercado',
      'nome_estabelecimento',
      'store_name',
    ]);
    if (!marketRaw) continue;
    const { rede, redeSlug } = normalizeMarketForBenchmark(marketRaw);
    const purchaseDate =
      toIsoOrNull(purchase.data_emissao) ??
      toIsoOrNull(purchase.data_compra) ??
      toIsoOrNull(purchase.dataEmissao) ??
      toIsoOrNull(purchase.created_at) ??
      toIsoOrNull(purchase.updated_at);

    const rawItems = Array.isArray(purchase.itens)
      ? purchase.itens
      : Array.isArray(purchase.items)
        ? purchase.items
        : [];

    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;

      let ptk = readStr(item, ['product_type_key', 'productTypeKey']).toLowerCase();
      let catalogMeta: { ptk: string; macro: string; sub: string; generic: string } | undefined;
      if (!ptk || !isValidCanonicalProductTypeKey(ptk)) {
        const catId = readStr(item, ['catalog_id', 'catalog_doc_id', 'gtin_valido', 'gtin', 'ean']);
        catalogMeta = catId ? catalogPtkById.get(catId) : undefined;
        ptk = catalogMeta?.ptk ?? '';
      }
      if (!ptk || !isValidCanonicalProductTypeKey(ptk)) continue;

      const qty = readPositiveNum(item, ['quantidade', 'qtd', 'quantity']) ?? 1;
      let unitPrice = readPositiveNum(item, [
        'valorUnitario',
        'valor_unitario',
        'preco_unitario',
        'unit_price',
        'preco',
        'price',
      ]);
      if (unitPrice === null) {
        const total = readPositiveNum(item, ['valorTotal', 'valor_total', 'total', 'subtotal']);
        if (total !== null && qty > 0) {
          unitPrice = total / qty;
        }
      }
      if (unitPrice === null) continue;

      const unit = readStr(item, ['unidade_efetiva', 'unidade', 'unit', 'unidadeComercial']) || 'UN';
      const description =
        readStr(item, ['descricao_original', 'descricaoOriginal', 'descricao', 'nome']) || '';
      const netQtyBase = readPositiveNum(item, ['net_quantity_base', 'peso_liquido_kg']);

      pushObservation({
        productTypeKey: ptk,
        source: 'receipt',
        rede,
        redeSlug,
        rawPrice: unitPrice,
        regularPrice: null,
        isFreshCache: false,
        unit,
        priceBasis: '',
        netQuantityBase: netQtyBase,
        description,
        observedAt: purchaseDate,
        produtoGenerico:
          readStr(item, ['produto_generico', 'product_type_label']) || catalogMeta?.generic,
        categoriaMacro: readStr(item, ['categoria_macro']) || catalogMeta?.macro,
        subcategoria: readStr(item, ['subcategoria']) || catalogMeta?.sub,
      });
    }
  }

  // 2. Cotações válidas do `Cache 4 Redes` (`StoreOffer`)
  for (const doc of cacheDocs) {
    const normalized = normalizeStoreOfferForRead(doc.id, doc, { nowMs });
    if (!includeStaleCache && !normalized.is_fresh) continue;
    if (normalized.effective_price === null || normalized.effective_price <= 0) continue;

    const ptk = normalized.product_type_key.trim().toLowerCase();
    if (!ptk || !isValidCanonicalProductTypeKey(ptk)) continue;

    const { rede, redeSlug } = normalizeMarketForBenchmark(normalized.rede_slug || normalized.rede);

    pushObservation({
      productTypeKey: ptk,
      source: 'cache',
      rede,
      redeSlug,
      rawPrice: normalized.effective_price,
      regularPrice: normalized.regular_price,
      isFreshCache: normalized.is_fresh,
      unit: normalized.unidade || 'UN',
      priceBasis: normalized.price_basis || '',
      netQuantityBase: normalized.net_quantity_base,
      description: normalized.descricao,
      observedAt: normalized.updated_at ?? normalized.created_at,
    });
  }

  const keyFilterSet =
    params.productTypeKeys && params.productTypeKeys.length > 0
      ? new Set(params.productTypeKeys.map((k) => k.trim().toLowerCase()).filter(Boolean))
      : null;
  const macroFilter = params.macro?.trim().toLowerCase() || null;
  const networkFilter = params.network?.trim().toLowerCase().replace(/[^a-z0-9]/g, '') || null;

  const benchmarks: ProductPriceBenchmark[] = [];
  const allCoveredNetworks = new Set<string>();
  let totalReceiptSamples = 0;
  let totalCacheSamples = 0;
  let totalFreshCacheSamples = 0;

  for (const [ptk, observations] of rawByKey.entries()) {
    if (keyFilterSet && !keyFilterSet.has(ptk)) continue;

    const taxNode = taxonomyByKey.get(ptk);
    const firstWithMeta = observations.find((o) => o.produtoGenerico || o.categoriaMacro);
    const produtoGenerico =
      taxNode?.produto_generico || firstWithMeta?.produtoGenerico || ptk;
    const productTypeLabel =
      taxNode?.product_type_label || produtoGenerico;
    const categoriaMacro =
      taxNode?.categoria_macro || firstWithMeta?.categoriaMacro || '';
    const subcategoria =
      taxNode?.subcategoria || firstWithMeta?.subcategoria || '';

    if (macroFilter && categoriaMacro.toLowerCase() !== macroFilter) {
      continue;
    }

    const filteredObs = networkFilter
      ? observations.filter((o) => o.redeSlug === networkFilter)
      : observations;
    if (filteredObs.length === 0) continue;

    const targetBasis = inferTargetBasisForNode(
      taxNode,
      filteredObs.map((o) => ({
        priceBasis: o.priceBasis,
        unit: o.unit,
        description: o.description,
      })),
    );
    const baseUnit = basisToBaseUnit(targetBasis);
    const typicalWeight = taxNode?.dimensional_profile?.typical_unit_weight_kg;

    const allNormalized: number[] = [];
    const receiptNormalized: number[] = [];
    const cacheNormalized: number[] = [];
    let freshCacheCount = 0;
    let lastObservedAt: string | null = null;

    const byNetMap = new Map<
      string,
      {
        rede: string;
        redeSlug: string;
        allPrices: number[];
        receiptPrices: number[];
        cachePrices: number[];
        freshCacheSamples: number;
        latestCacheAt: number;
        latestCacheEffective: number | null;
        latestCacheRegular: number | null;
      }
    >();

    for (const obs of filteredObs) {
      const normPrice = normalizePriceToBasis({
        rawPrice: obs.rawPrice,
        targetBasis,
        itemUnit: obs.unit,
        itemPriceBasis: obs.priceBasis,
        netQuantityBase: obs.netQuantityBase,
        description: obs.description,
        typicalUnitWeightKg: typicalWeight,
      });
      if (normPrice === null) continue;

      allNormalized.push(normPrice);
      if (obs.source === 'receipt') {
        receiptNormalized.push(normPrice);
      } else {
        cacheNormalized.push(normPrice);
        if (obs.isFreshCache) freshCacheCount += 1;
      }

      if (
        obs.observedAt &&
        (!lastObservedAt || Date.parse(obs.observedAt) > Date.parse(lastObservedAt))
      ) {
        lastObservedAt = obs.observedAt;
      }

      allCoveredNetworks.add(obs.rede);
      let netBucket = byNetMap.get(obs.redeSlug);
      if (!netBucket) {
        netBucket = {
          rede: obs.rede,
          redeSlug: obs.redeSlug,
          allPrices: [],
          receiptPrices: [],
          cachePrices: [],
          freshCacheSamples: 0,
          latestCacheAt: -1,
          latestCacheEffective: null,
          latestCacheRegular: null,
        };
        byNetMap.set(obs.redeSlug, netBucket);
      }
      netBucket.allPrices.push(normPrice);
      if (obs.source === 'receipt') {
        netBucket.receiptPrices.push(normPrice);
      } else {
        netBucket.cachePrices.push(normPrice);
        if (obs.isFreshCache) netBucket.freshCacheSamples += 1;
        const obsMs = obs.observedAt ? Date.parse(obs.observedAt) : 0;
        if (obsMs >= netBucket.latestCacheAt) {
          netBucket.latestCacheAt = obsMs;
          netBucket.latestCacheEffective = round2(obs.rawPrice);
          netBucket.latestCacheRegular =
            obs.regularPrice !== null ? round2(obs.regularPrice) : null;
        }
      }
    }

    if (allNormalized.length === 0) continue;

    const receiptMedian = receiptNormalized.length > 0 ? computeMedian(receiptNormalized) : null;
    const cacheMedian = cacheNormalized.length > 0 ? computeMedian(cacheNormalized) : null;
    const historicalMedian = receiptMedian ?? computeMedian(allNormalized);
    const minPrice = round2(Math.min(...allNormalized));
    const maxPrice = round2(Math.max(...allNormalized));

    const byNetwork: NetworkPriceBenchmarkEntry[] = Array.from(byNetMap.values())
      .map((bucket) => {
        const netMedian =
          bucket.receiptPrices.length > 0
            ? computeMedian(bucket.receiptPrices)
            : computeMedian(bucket.allPrices);
        return {
          rede: bucket.rede,
          rede_slug: bucket.redeSlug,
          mediana: netMedian,
          min: round2(Math.min(...bucket.allPrices)),
          max: round2(Math.max(...bucket.allPrices)),
          receipt_samples: bucket.receiptPrices.length,
          cache_samples: bucket.cachePrices.length,
          fresh_cache_samples: bucket.freshCacheSamples,
          latest_cache_effective_price: bucket.latestCacheEffective,
          latest_cache_regular_price: bucket.latestCacheRegular,
        };
      })
      .sort((a, b) => {
        if (a.mediana !== b.mediana) return a.mediana - b.mediana;
        if (a.receipt_samples !== b.receipt_samples) return b.receipt_samples - a.receipt_samples;
        return a.rede.localeCompare(b.rede, 'pt-BR');
      });

    // Rede historicamente mais barata: prioriza redes com histórico real de notas quando disponíveis
    const networksWithReceipts = byNetwork.filter((n) => n.receipt_samples > 0);
    const cheapestEntry =
      (networksWithReceipts.length > 0 ? networksWithReceipts[0] : byNetwork[0]) ?? null;

    totalReceiptSamples += receiptNormalized.length;
    totalCacheSamples += cacheNormalized.length;
    totalFreshCacheSamples += freshCacheCount;

    benchmarks.push({
      product_type_key: ptk,
      produto_generico: produtoGenerico,
      product_type_label: productTypeLabel,
      categoria_macro: categoriaMacro,
      subcategoria,
      base_unit: baseUnit,
      price_basis: targetBasis,
      mediana_historica: historicalMedian,
      historical_median: historicalMedian,
      receipt_median: receiptMedian,
      cache_median: cacheMedian,
      faixa_minima: minPrice,
      faixa_maxima: maxPrice,
      min_price: minPrice,
      max_price: maxPrice,
      rede_mais_barata: cheapestEntry?.rede ?? null,
      cheapest_network: cheapestEntry?.rede ?? null,
      rede_mais_barata_slug: cheapestEntry?.rede_slug ?? null,
      cheapest_network_slug: cheapestEntry?.rede_slug ?? null,
      rede_mais_barata_mediana: cheapestEntry?.mediana ?? null,
      receipt_samples: receiptNormalized.length,
      cache_samples: cacheNormalized.length,
      fresh_cache_samples: freshCacheCount,
      total_samples: allNormalized.length,
      by_network: byNetwork,
      last_observed_at: lastObservedAt,
    });
  }

  benchmarks.sort((a, b) => {
    if (b.total_samples !== a.total_samples) return b.total_samples - a.total_samples;
    return a.produto_generico.localeCompare(b.produto_generico, 'pt-BR');
  });

  const sliced = benchmarks.slice(0, maxBenchmarks);

  return {
    ok: true,
    generated_at: new Date(nowMs).toISOString(),
    summary: {
      total_product_types: sliced.length,
      total_receipt_samples: totalReceiptSamples,
      total_cache_samples: totalCacheSamples,
      fresh_cache_samples: totalFreshCacheSamples,
      networks_covered: Array.from(allCoveredNetworks).sort((a, b) => a.localeCompare(b, 'pt-BR')),
    },
    benchmarks: sliced,
  };
}

/**
 * Consolida a Auditoria Cotação vs. Checkout Real a partir de `audit_shopping_sessions`,
 * comparando `valorFinalCesta` vs. `valorFinalCestaRegular` e o valor real pago no checkout
 * quando informado pelo usuário.
 */
export function summarizeCheckoutAccuracyAudit(
  sessions: ReadonlyArray<Record<string, unknown> & { id: string }>,
): CheckoutAccuracyAuditSummary {
  let sessionsWithQuote = 0;
  let sessionsWithRegularComparison = 0;
  let sessionsWithRealCheckout = 0;

  let totalQuotedCesta = 0;
  let totalRegularCesta = 0;
  let estimatedPromoSavingsTotal = 0;

  const promoSavingsPcts: number[] = [];
  const checkoutDeltasBrl: number[] = [];
  const checkoutDeltasPct: number[] = [];
  const checkoutAbsErrorPcts: number[] = [];

  const rows: Array<CheckoutAccuracySessionRow & { sortMs: number }> = [];

  for (const doc of sessions) {
    const valorFinalCesta = readPositiveNum(doc, [
      'valorFinalCesta',
      'valor_final_cesta',
      'quoted_total',
      'total_cotado',
      'total_oferta',
    ]);
    const valorFinalCestaRegular = readPositiveNum(doc, [
      'valorFinalCestaRegular',
      'valor_final_cesta_regular',
      'quoted_regular_total',
      'total_regular',
    ]);
    const valorRealCheckout = readPositiveNum(doc, [
      'valorRealCheckout',
      'valor_real_checkout',
      'valorCheckoutReal',
      'valor_checkout_real',
      'valorRealPago',
      'valor_real_pago',
      'checkout_total',
      'actual_checkout_total',
      'actual_total',
      'valor_pago_checkout',
      'valorPago',
      'total_pago',
    ]);

    const rawMarket = readStr(doc, [
      'rede',
      'supermercado',
      'mercado',
      'selected_market',
      'selectedMarket',
      'winning_market',
      'winningMarket',
      'best_market',
      'store_name',
    ]);
    const partner = resolveOfficialPartnerNetwork(rawMarket);
    const rede = partner?.redeNome ?? (normalizarSupermercado(rawMarket) || rawMarket || '—');
    const status = readStr(doc, ['status', 'estado', 'state']) || 'registrada';
    const uid = readStr(doc, ['uid', 'user_id', 'userId']) || null;
    const closedAt =
      toIsoOrNull(doc.closed_at) ??
      toIsoOrNull(doc.closedAt) ??
      toIsoOrNull(doc.fechada_em) ??
      toIsoOrNull(doc.finished_at) ??
      toIsoOrNull(doc.updated_at) ??
      toIsoOrNull(doc.created_at);

    let economiaOfertaBrl: number | null = null;
    let economiaOfertaPct: number | null = null;
    let desvioCheckoutBrl: number | null = null;
    let desvioCheckoutPct: number | null = null;

    if (valorFinalCesta !== null) {
      sessionsWithQuote += 1;
      totalQuotedCesta += valorFinalCesta;
    }

    if (valorFinalCesta !== null && valorFinalCestaRegular !== null) {
      sessionsWithRegularComparison += 1;
      totalRegularCesta += valorFinalCestaRegular;
      const savings = Math.max(0, valorFinalCestaRegular - valorFinalCesta);
      economiaOfertaBrl = round2(savings);
      economiaOfertaPct =
        valorFinalCestaRegular > 0 ? round1((savings / valorFinalCestaRegular) * 100) : 0;
      estimatedPromoSavingsTotal += savings;
      promoSavingsPcts.push(economiaOfertaPct);
    }

    if (valorFinalCesta !== null && valorRealCheckout !== null) {
      sessionsWithRealCheckout += 1;
      const deltaBrl = valorRealCheckout - valorFinalCesta;
      const deltaPct = (deltaBrl / valorFinalCesta) * 100;
      desvioCheckoutBrl = round2(deltaBrl);
      desvioCheckoutPct = round1(deltaPct);
      checkoutDeltasBrl.push(deltaBrl);
      checkoutDeltasPct.push(deltaPct);
      checkoutAbsErrorPcts.push(Math.abs(deltaPct));
    }

    const sortMs = closedAt ? Date.parse(closedAt) : 0;
    rows.push({
      id: doc.id,
      uid,
      rede,
      status,
      closed_at: closedAt,
      valor_final_cesta: valorFinalCesta !== null ? round2(valorFinalCesta) : null,
      valor_final_cesta_regular:
        valorFinalCestaRegular !== null ? round2(valorFinalCestaRegular) : null,
      economia_oferta_brl: economiaOfertaBrl,
      economia_oferta_percent: economiaOfertaPct,
      valor_real_checkout: valorRealCheckout !== null ? round2(valorRealCheckout) : null,
      desvio_checkout_brl: desvioCheckoutBrl,
      desvio_checkout_percent: desvioCheckoutPct,
      sortMs: Number.isFinite(sortMs) ? sortMs : 0,
    });
  }

  rows.sort((a, b) => b.sortMs - a.sortMs);

  const avg = (arr: number[]): number | null =>
    arr.length > 0 ? arr.reduce((acc, v) => acc + v, 0) / arr.length : null;

  const avgSavingsPct = avg(promoSavingsPcts);
  const avgDeltaBrl = avg(checkoutDeltasBrl);
  const avgDeltaPct = avg(checkoutDeltasPct);
  const avgAbsErrPct = avg(checkoutAbsErrorPcts);

  return {
    total_sessions: sessions.length,
    sessions_with_quote: sessionsWithQuote,
    sessions_with_regular_comparison: sessionsWithRegularComparison,
    sessions_with_real_checkout: sessionsWithRealCheckout,
    total_quoted_cesta: round2(totalQuotedCesta),
    total_regular_cesta: round2(totalRegularCesta),
    estimated_promo_savings_total: round2(estimatedPromoSavingsTotal),
    estimated_promo_savings_percent: avgSavingsPct !== null ? round1(avgSavingsPct) : null,
    avg_checkout_delta_brl: avgDeltaBrl !== null ? round2(avgDeltaBrl) : null,
    avg_checkout_delta_percent: avgDeltaPct !== null ? round1(avgDeltaPct) : null,
    avg_abs_error_percent: avgAbsErrPct !== null ? round1(avgAbsErrPct) : null,
    accuracy_score_percent:
      avgAbsErrPct !== null ? round1(Math.max(0, 100 - avgAbsErrPct)) : null,
    recent_sessions: rows.slice(0, 15).map(({ sortMs: _ignored, ...rest }) => rest),
  };
}
