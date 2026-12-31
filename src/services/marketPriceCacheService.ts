import type { Firestore } from 'firebase-admin/firestore';
import { z } from 'zod';
import { getDb } from '../config/firebase.ts';
import {
  buildMarketCacheKey,
  MARKET_CACHE_TTL_MS,
  type StoreOfferPriceBasis,
} from '../engines/marketCache.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  detectRetailerSlugFromText,
  FirestoreStoreCategoryTreeStore,
  getRegisteredStoreCategoryProviders,
  incorporateStoreCategoryPathIntoTree,
  normalizeStoreCategoryPathString,
  type StoreCategoryProvider,
  type StoreCategoryTreeStore,
} from './storeCategoryTreeService.ts';

export const STORE_OFFER_PRICE_BASIS_VALUES = [
  'PER_PACK',
  'PER_WEIGHT',
  'PER_VOLUME',
] as const satisfies ReadonlyArray<StoreOfferPriceBasis>;

const RETAILER_DISPLAY_NAME_BY_SLUG: Record<string, string> = {
  mambo: 'Mambo',
  paodeacucar: 'Pão de Açúcar',
  stmarche: 'St. Marche',
  naturaldaterra: 'Natural da Terra',
  oba: 'Oba Hortifruti',
};

export const StoreOfferInputSchema = z
  .object({
    id: z.string().trim().min(1).max(160).optional(),
    rede: z.string().trim().min(1).max(80).optional(),
    market: z.string().trim().min(1).max(80).optional(),
    rede_slug: z.string().trim().regex(/^[a-z0-9_-]{2,40}$/).optional(),
    product_type_key: z.string().trim().min(1).max(160).optional(),
    descricao: z.string().trim().min(1).max(260).optional(),
    product_name: z.string().trim().min(1).max(260).optional(),
    gtin: z.string().trim().max(32).optional(),
    sku: z.string().trim().max(64).optional(),
    effective_price: z.coerce.number().finite().positive().max(100_000).optional(),
    preco_oferta: z.coerce.number().finite().positive().max(100_000).optional(),
    price: z.coerce.number().finite().positive().max(100_000).optional(),
    preco: z.coerce.number().finite().positive().max(100_000).optional(),
    regular_price: z.coerce.number().finite().positive().max(100_000).optional(),
    preco_regular: z.coerce.number().finite().positive().max(100_000).optional(),
    list_price: z.coerce.number().finite().positive().max(100_000).optional(),
    listPrice: z.coerce.number().finite().positive().max(100_000).optional(),
    price_basis: z.enum(STORE_OFFER_PRICE_BASIS_VALUES).optional(),
    net_quantity_base: z.coerce.number().finite().positive().max(1_000).optional(),
    store_category_path: z.string().trim().max(260).optional(),
    unidade: z.string().trim().max(24).optional(),
    unit: z.string().trim().max(24).optional(),
    is_loyalty_price: z.boolean().optional(),
    promo_label: z.string().trim().max(120).optional(),
    source_url: z
      .string()
      .trim()
      .url()
      .max(500)
      .refine((u) => u.startsWith('https://'), {
        message: 'source_url deve utilizar HTTPS.',
      })
      .optional(),
    image_url: z
      .string()
      .trim()
      .url()
      .max(600)
      .refine((u) => u.startsWith('https://'), {
        message: 'image_url deve utilizar HTTPS.',
      })
      .optional(),
    available: z.boolean().optional(),
  })
  .refine(
    (data) =>
      Boolean(data.rede || data.market || data.rede_slug),
    {
      message: 'Informe a rede (`rede`, `market` ou `rede_slug`).',
      path: ['rede'],
    },
  )
  .refine(
    (data) =>
      data.effective_price !== undefined ||
      data.preco_oferta !== undefined ||
      data.price !== undefined ||
      data.preco !== undefined,
    {
      message: 'Informe o preço vigente (`effective_price` ou `preco_oferta`).',
      path: ['effective_price'],
    },
  );

export type StoreOfferInput = z.infer<typeof StoreOfferInputSchema>;

export const StoreOfferUpsertBodySchema = z.union([
  z.object({
    offers: z.array(StoreOfferInputSchema).min(1).max(100),
  }),
  StoreOfferInputSchema,
]);

export interface NormalizedStoreOfferRow {
  id: string;
  rede: string;
  rede_slug: string;
  product_type_key: string;
  descricao: string;
  preco: number | null;
  effective_price: number | null;
  preco_oferta: number | null;
  regular_price: number | null;
  preco_regular: number | null;
  promo_price?: number | null;
  loyalty_price?: number | null;
  desconto_percent: number | null;
  discount_percent: number | null;
  price_basis: StoreOfferPriceBasis | '';
  net_quantity_base: number | null;
  base_peso: string;
  store_category_path: string;
  unidade: string;
  status_cache: 'Fresco (<12h)' | 'Expirado (>12h)';
  is_fresh: boolean;
  created_at: string | null;
  updated_at: string | null;
}

export interface PersistedStoreOfferDoc {
  id: string;
  rede: string;
  market: string;
  rede_slug: string;
  product_type_key: string;
  descricao: string;
  product_name: string;
  gtin?: string;
  sku?: string;
  effective_price: number;
  preco_oferta: number;
  price: number;
  preco: number;
  regular_price: number;
  preco_regular: number;
  discount_percent: number;
  desconto_percent: number;
  price_basis?: StoreOfferPriceBasis;
  net_quantity_base?: number;
  store_category_path?: string;
  unidade: string;
  unit: string;
  is_loyalty_price?: boolean;
  promo_label?: string;
  source_url?: string;
  image_url?: string;
  available?: boolean;
  cachedAt: number;
  cached_at: string;
  created_at: string;
  updated_at: string;
}

export interface MarketPriceCacheStore {
  getOffer(docId: string): Promise<Record<string, unknown> | null>;
  listOffers(limit?: number): Promise<Array<Record<string, unknown> & { id: string }>>;
  saveOffer(docId: string, doc: PersistedStoreOfferDoc): Promise<void>;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function readNumFromSources(
  sources: ReadonlyArray<Record<string, unknown>>,
  keys: ReadonlyArray<string>,
): number | null {
  for (const src of sources) {
    for (const key of keys) {
      const val = src[key];
      if (typeof val === 'number' && Number.isFinite(val)) return val;
      if (typeof val === 'string' && val.trim().length > 0) {
        const parsed = Number(val.replace(',', '.'));
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  }
  return null;
}

function readStrFromSources(
  sources: ReadonlyArray<Record<string, unknown>>,
  keys: ReadonlyArray<string>,
): string {
  for (const src of sources) {
    for (const key of keys) {
      const val = src[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return '';
}

function toIsoOrNull(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 1_000_000_000_000) {
    return new Date(value).toISOString();
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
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

export function normalizePriceBasis(raw: unknown): StoreOfferPriceBasis | '' {
  if (typeof raw !== 'string') return '';
  const upper = raw.trim().toUpperCase();
  if (upper === 'PER_PACK' || upper === 'PER_WEIGHT' || upper === 'PER_VOLUME') {
    return upper;
  }
  return '';
}

export function calculateStoreOfferDiscountPercent(
  effectivePrice: number | null,
  regularPrice: number | null,
): number | null {
  if (effectivePrice === null || !Number.isFinite(effectivePrice) || effectivePrice <= 0) {
    return null;
  }
  if (
    regularPrice === null ||
    !Number.isFinite(regularPrice) ||
    regularPrice <= effectivePrice
  ) {
    return 0;
  }
  return round1(((regularPrice - effectivePrice) / regularPrice) * 100);
}

export function formatBasePesoLabel(params: {
  priceBasis: StoreOfferPriceBasis | '';
  netQuantityBase: number | null;
  fallbackUnit?: string;
}): string {
  const { priceBasis, netQuantityBase, fallbackUnit } = params;
  const unitSuffix =
    priceBasis === 'PER_VOLUME'
      ? 'L'
      : priceBasis === 'PER_WEIGHT'
        ? 'kg'
        : fallbackUnit && /^(l|lt|ml)$/i.test(fallbackUnit.trim())
          ? 'L'
          : 'kg';

  const qtyText =
    netQuantityBase !== null && Number.isFinite(netQuantityBase) && netQuantityBase > 0
      ? `${netQuantityBase.toLocaleString('pt-BR', { maximumFractionDigits: 3 })} ${unitSuffix}`
      : '';

  if (priceBasis && qtyText) {
    return `${priceBasis} · ${qtyText}`;
  }
  if (priceBasis) {
    return priceBasis;
  }
  if (qtyText) {
    return qtyText;
  }
  return fallbackUnit?.trim() || '—';
}

export function resolveRetailerDisplayName(
  rawMarket: string,
  providers: ReadonlyArray<StoreCategoryProvider> = getRegisteredStoreCategoryProviders(),
): { redeSlug: string; redeNome: string } {
  const detectedSlug = detectRetailerSlugFromText(rawMarket, providers);
  if (detectedSlug) {
    const provider = providers.find((p) => p.slug === detectedSlug);
    return {
      redeSlug: detectedSlug,
      redeNome:
        provider?.name ?? RETAILER_DISPLAY_NAME_BY_SLUG[detectedSlug] ?? rawMarket.trim(),
    };
  }
  const cleanName = rawMarket.trim();
  const fallbackSlug = cleanName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return {
    redeSlug: fallbackSlug || 'rede',
    redeNome: cleanName || 'Rede',
  };
}

/**
 * Normaliza qualquer documento de `market_price_cache` (novo contrato StoreOffer ou legado)
 * garantindo 100% de retrocompatibilidade:
 * - `regular_price` assume `effective_price` quando ausente ou menor que `effective_price`.
 * - `desconto_percent` é calculado automaticamente sobre `regular_price` vs `effective_price`.
 */
export function normalizeStoreOfferForRead(
  docId: string,
  raw: Record<string, unknown>,
  options?: {
    nowMs?: number;
    ttlMs?: number;
    providers?: ReadonlyArray<StoreCategoryProvider>;
    createdAtOverride?: string | null;
    updatedAtOverride?: string | null;
  },
): NormalizedStoreOfferRow {
  const nestedData =
    raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
      ? (raw.data as Record<string, unknown>)
      : null;
  const sources = nestedData ? [raw, nestedData] : [raw];
  const providers = options?.providers ?? getRegisteredStoreCategoryProviders();

  const rawMarket =
    readStrFromSources(sources, ['rede', 'market', 'mercado', 'store', 'supermercado', 'network', 'rede_slug']) ||
    docId;
  const { redeSlug, redeNome } = resolveRetailerDisplayName(rawMarket, providers);
  const provider = providers.find((p) => p.slug === redeSlug);

  const effectiveRaw = readNumFromSources(sources, [
    'effective_price',
    'preco_oferta',
    'price',
    'preco',
    'preco_unitario',
    'unit_price',
    'best_price',
  ]);
  const effectivePrice =
    effectiveRaw !== null && effectiveRaw > 0 ? round2(effectiveRaw) : effectiveRaw;

  const regularRaw = readNumFromSources(sources, [
    'regular_price',
    'preco_regular',
    'list_price',
    'listPrice',
    'original_price',
  ]);
  const regularPrice =
    effectivePrice === null
      ? regularRaw !== null
        ? round2(regularRaw)
        : null
      : regularRaw !== null && regularRaw >= effectivePrice
        ? round2(regularRaw)
        : effectivePrice;

  const discountPercent = calculateStoreOfferDiscountPercent(effectivePrice, regularPrice);
  const priceBasis = normalizePriceBasis(
    readStrFromSources(sources, ['price_basis', 'priceBasis']),
  );
  const netQtyRaw = readNumFromSources(sources, ['net_quantity_base', 'netQuantityBase']);
  const netQuantityBase =
    netQtyRaw !== null && netQtyRaw > 0 ? round3(netQtyRaw) : null;

  const rawCategoryPath = readStrFromSources(sources, [
    'store_category_path',
    'category_path',
    'category_breadcrumb',
    'breadcrumb',
  ]);
  const storeCategoryPath = rawCategoryPath
    ? normalizeStoreCategoryPathString(rawCategoryPath, provider)
    : '';

  const unidade =
    readStrFromSources(sources, ['unidade', 'unit', 'unidade_efetiva']) ||
    (priceBasis === 'PER_WEIGHT' ? 'kg' : priceBasis === 'PER_VOLUME' ? 'L' : priceBasis === 'PER_PACK' ? 'un' : '');

  const createdAt =
    options?.createdAtOverride ??
    toIsoOrNull(raw.created_at ?? raw.createdAt ?? nestedData?.created_at);
  const updatedAt =
    options?.updatedAtOverride ??
    toIsoOrNull(
      raw.updated_at ??
        raw.updatedAt ??
        raw.cached_at ??
        raw.cachedAt ??
        raw.fetched_at ??
        raw.timestamp ??
        nestedData?.fetched_at,
    );

  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? MARKET_CACHE_TTL_MS;
  const updatedMs = updatedAt ? Date.parse(updatedAt) : NaN;
  const isFresh = Number.isFinite(updatedMs) ? nowMs - updatedMs <= ttlMs : false;

  const rawPromo = readNumFromSources(sources, ['promo_price']);
  const promoPrice =
    rawPromo !== null &&
    rawPromo > 0 &&
    regularPrice !== null &&
    rawPromo < regularPrice
      ? round2(rawPromo)
      : effectivePrice !== null &&
          regularPrice !== null &&
          regularPrice > effectivePrice
        ? effectivePrice
        : null;
  const rawLoyalty = readNumFromSources(sources, ['loyalty_price']);
  const loyaltyPrice =
    rawLoyalty !== null &&
    rawLoyalty > 0 &&
    effectivePrice !== null &&
    rawLoyalty < effectivePrice
      ? round2(rawLoyalty)
      : null;

  return {
    id: docId,
    rede: redeNome,
    rede_slug: redeSlug,
    product_type_key: readStrFromSources(sources, ['product_type_key', 'query_key', 'key']),
    descricao:
      readStrFromSources(sources, ['descricao', 'product_name', 'title', 'query', 'nome']) ||
      docId,
    preco: effectivePrice,
    effective_price: effectivePrice,
    preco_oferta: effectivePrice,
    regular_price: regularPrice,
    preco_regular: regularPrice,
    promo_price: promoPrice,
    loyalty_price: loyaltyPrice,
    desconto_percent: discountPercent,
    discount_percent: discountPercent,
    price_basis: priceBasis,
    net_quantity_base: netQuantityBase,
    base_peso: formatBasePesoLabel({
      priceBasis,
      netQuantityBase,
      fallbackUnit: unidade,
    }),
    store_category_path: storeCategoryPath,
    unidade,
    status_cache: isFresh ? 'Fresco (<12h)' : 'Expirado (>12h)',
    is_fresh: isFresh,
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

/**
 * Monta um documento padronizado `StoreOffer` para persistência em `market_price_cache`,
 * mantendo aliases retrocompatíveis (`price`, `preco`, `preco_oferta`, `preco_regular`).
 */
export function buildStoreOfferDocument(
  input: StoreOfferInput,
  options?: {
    existingCreatedAt?: string | null;
    nowIso?: string;
    providers?: ReadonlyArray<StoreCategoryProvider>;
  },
): PersistedStoreOfferDoc {
  const providers = options?.providers ?? getRegisteredStoreCategoryProviders();
  const rawMarket = input.rede_slug ?? input.rede ?? input.market ?? 'rede';
  const { redeSlug, redeNome } = resolveRetailerDisplayName(rawMarket, providers);
  const provider = providers.find((p) => p.slug === redeSlug);

  const effectivePrice = round2(
    input.effective_price ?? input.preco_oferta ?? input.price ?? input.preco ?? 0,
  );
  const candidateRegular =
    input.regular_price ?? input.preco_regular ?? input.list_price ?? input.listPrice;
  const regularPrice =
    candidateRegular !== undefined && candidateRegular >= effectivePrice
      ? round2(candidateRegular)
      : effectivePrice;
  const discountPercent =
    calculateStoreOfferDiscountPercent(effectivePrice, regularPrice) ?? 0;

  const productTypeKey = (input.product_type_key ?? '').trim();
  const descricao = (input.descricao ?? input.product_name ?? productTypeKey).trim() || redeNome;
  const priceBasis = input.price_basis;
  const netQuantityBase =
    input.net_quantity_base !== undefined ? round3(input.net_quantity_base) : undefined;

  const storeCategoryPath = input.store_category_path
    ? normalizeStoreCategoryPathString(input.store_category_path, provider)
    : undefined;

  const unidade =
    (input.unidade ?? input.unit ?? '').trim() ||
    (priceBasis === 'PER_WEIGHT'
      ? 'kg'
      : priceBasis === 'PER_VOLUME'
        ? 'L'
        : priceBasis === 'PER_PACK'
          ? 'un'
          : 'un');

  const rawDocId =
    input.id ??
    (productTypeKey
      ? buildMarketCacheKey(redeSlug, productTypeKey)
      : buildMarketCacheKey(redeSlug, input.gtin ?? input.sku ?? descricao));
  const id = sanitizeFirestoreDocId(rawDocId);

  const nowIso = options?.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);

  return {
    id,
    rede: redeNome,
    market: redeNome,
    rede_slug: redeSlug,
    product_type_key: productTypeKey,
    descricao,
    product_name: descricao,
    ...(input.gtin ? { gtin: input.gtin } : {}),
    ...(input.sku ? { sku: input.sku } : {}),
    effective_price: effectivePrice,
    preco_oferta: effectivePrice,
    price: effectivePrice,
    preco: effectivePrice,
    regular_price: regularPrice,
    preco_regular: regularPrice,
    discount_percent: discountPercent,
    desconto_percent: discountPercent,
    ...(priceBasis ? { price_basis: priceBasis } : {}),
    ...(netQuantityBase !== undefined ? { net_quantity_base: netQuantityBase } : {}),
    ...(storeCategoryPath ? { store_category_path: storeCategoryPath } : {}),
    unidade,
    unit: unidade,
    ...(input.is_loyalty_price !== undefined ? { is_loyalty_price: input.is_loyalty_price } : {}),
    ...(input.promo_label ? { promo_label: input.promo_label } : {}),
    ...(input.source_url ? { source_url: input.source_url } : {}),
    ...(input.image_url ? { image_url: input.image_url } : {}),
    ...(input.available !== undefined ? { available: input.available } : {}),
    cachedAt: Number.isFinite(nowMs) ? nowMs : Date.now(),
    cached_at: nowIso,
    created_at: options?.existingCreatedAt ?? nowIso,
    updated_at: nowIso,
  };
}

export class FirestoreMarketPriceCacheStore implements MarketPriceCacheStore {
  constructor(_db?: Firestore) {
    // Coleção `market_price_cache` aposentada e removida no Firestore (Fase A)
  }

  async getOffer(_docId: string): Promise<Record<string, unknown> | null> {
    return null;
  }

  async listOffers(_limit = 500): Promise<Array<Record<string, unknown> & { id: string }>> {
    return [];
  }

  async saveOffer(_docId: string, _doc: PersistedStoreOfferDoc): Promise<void> {
    // No-op: coleção `market_price_cache` aposentada (substituída por `store_sku_index`)
  }
}

export interface UpsertStoreOffersResult {
  saved_count: number;
  incorporated_tree_paths: number;
  offers: NormalizedStoreOfferRow[];
}

/**
 * Grava ofertas padronizadas `StoreOffer` em `market_price_cache` e retroalimenta
 * automaticamente `store_category_trees/{rede_slug}` sempre que `store_category_path`
 * vier preenchido e ainda não existir na árvore daquela rede.
 */
export async function upsertStoreOffers(
  inputs: ReadonlyArray<StoreOfferInput>,
  deps?: {
    cacheStore?: MarketPriceCacheStore;
    treeStore?: StoreCategoryTreeStore;
    providers?: ReadonlyArray<StoreCategoryProvider>;
    nowIso?: string;
  },
): Promise<UpsertStoreOffersResult> {
  const cacheStore = deps?.cacheStore ?? new FirestoreMarketPriceCacheStore();
  const treeStore = deps?.treeStore ?? new FirestoreStoreCategoryTreeStore();
  const providers = deps?.providers ?? getRegisteredStoreCategoryProviders();
  const nowIso = deps?.nowIso ?? new Date().toISOString();

  const savedOffers: NormalizedStoreOfferRow[] = [];
  let incorporatedTreePaths = 0;

  for (const input of inputs) {
    const tentative = buildStoreOfferDocument(input, { nowIso, providers });
    const existing = await cacheStore.getOffer(tentative.id).catch(() => null);
    const existingCreatedAt = existing ? toIsoOrNull(existing.created_at ?? existing.createdAt) : null;
    const doc = existingCreatedAt
      ? { ...tentative, created_at: existingCreatedAt }
      : tentative;

    await cacheStore.saveOffer(doc.id, doc);

    // Retroalimentação automática: incorpora `store_category_path` em `store_category_trees/{rede_slug}`
    if (doc.store_category_path) {
      const feedback = await incorporateStoreCategoryPathIntoTree(
        {
          redeOrMarket: doc.rede_slug,
          storeCategoryPath: doc.store_category_path,
        },
        { store: treeStore, providers },
      ).catch(() => ({ incorporated: false, redeSlug: null, canonicalPath: null }));

      if (feedback.incorporated) {
        incorporatedTreePaths += 1;
      }
    }

    savedOffers.push(
      normalizeStoreOfferForRead(doc.id, doc as unknown as Record<string, unknown>, {
        providers,
        createdAtOverride: doc.created_at,
        updatedAtOverride: doc.updated_at,
      }),
    );
  }

  return {
    saved_count: savedOffers.length,
    incorporated_tree_paths: incorporatedTreePaths,
    offers: savedOffers,
  };
}
