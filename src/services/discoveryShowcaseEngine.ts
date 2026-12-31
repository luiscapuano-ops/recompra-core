/**
 * Motor determinístico reutilizável de vitrine de descobertas (Onda 2):
 * 3 camadas puras e conceituais compartilhadas pelo Carrossel de Sugestões ("Meus Interesses")
 * e pela hidratação das Ocasiões (`mobile_discovery_occasion`):
 *
 * 1. Filtros de Higiene (pré-ranking): estoque, preço > 0, foto válida, exclusão de carrinho
 *    (`gtin` ou `store_sku_id`), trava sazonal por calendário (Natal nov–dez; Páscoa mar–abr)
 *    e teto de sanidade de preço (`price > 300`, exceto vinhos, espumantes e destilados).
 * 2. Ranking Determinístico: oferta real (`promo_price` 10%–50% abaixo de `regular_price`)
 *    + popularidade Curva A (menor `category_rank` + presença multi-rede por `gtin` como desempate)
 *    + frescor (`last_seen_at` nas últimas 48h).
 * 3. Trava de Diversidade: máx. 2 SKUs por `mapped_product_type_key`, máx. 1 SKU por marca
 *    dentro do mesmo `mapped_product_type_key` e intercalação round-robin entre interesses.
 */

import { isMultiProductBundle } from '../engines/catalogQualityGates.ts';
import { canonicalizeHomeStorageLocation } from '../engines/taxonomy.ts';
import type {
  DiscoveryAffinityTag,
  DiscoveryCatalogItem,
  DiscoveryContainsTag,
  DiscoveryImageTheme,
  DiscoveryInterestId,
  DiscoveryStorageLocation,
} from './discoveryCatalogService.ts';
import type {
  MarketCacheOfferRecord,
  NormalizedQuantity,
  SimilarityCatalogProduct,
} from './productSimilarityGraphService.ts';

export const DISCOVERY_MAX_SANITY_PRICE_BRL = 300;
export const DISCOVERY_REAL_PROMO_MIN_DISCOUNT_RATIO = 0.10;
export const DISCOVERY_REAL_PROMO_MAX_DISCOUNT_RATIO = 0.50;
export const DISCOVERY_FRESHNESS_WINDOW_MS = 48 * 60 * 60 * 1000;
export const DISCOVERY_SHOWCASE_MIN_CARDS = 8;
export const DISCOVERY_SHOWCASE_MAX_CARDS = 12;
export const DISCOVERY_MAX_SKUS_PER_PRODUCT_TYPE = 2;
export const DISCOVERY_MAX_SKUS_PER_BRAND_PER_PRODUCT_TYPE = 1;

export type DiscoveryHygieneRejectReason =
  | 'out_of_stock'
  | 'invalid_price'
  | 'invalid_image'
  | 'excluded_in_cart'
  | 'out_of_season'
  | 'price_above_cap';

export interface DiscoveryHygieneCandidate {
  in_stock: boolean;
  price: number | null;
  regular_price?: number | null;
  promo_price?: number | null;
  loyalty_price?: number | null;
  image_url: string | null | undefined;
  gtin?: string | null;
  ean?: string | null;
  store_sku_id?: string | null;
  product_id?: string | null;
  id?: string | null;
  network?: string | null;
  store_product_name: string;
  mapped_product_type_key: string;
}

export interface DiscoveryHygieneOptions {
  nowDate?: Date;
  excludeGtins?: ReadonlySet<string> | ReadonlyArray<string>;
  excludeSkuIds?: ReadonlySet<string> | ReadonlyArray<string>;
  maxPriceBrl?: number;
}

export interface DiscoveryHygieneEvaluation {
  ok: boolean;
  reason?: DiscoveryHygieneRejectReason;
  cleanImageUrl: string | null;
  effectivePrice: number | null;
}

export interface DiscoveryRankingCandidate {
  price: number;
  regular_price?: number | null;
  promo_price?: number | null;
  category_rank?: number | null;
  gtin?: string | null;
  last_seen_at?: string | Date | { toDate?: () => Date } | null;
  updated_at?: string | Date | { toDate?: () => Date } | null;
}

export interface DiscoveryRankingBreakdown {
  is_real_promo: boolean;
  real_promo_discount_ratio: number;
  real_promo_score: number;
  category_rank: number | null;
  category_rank_score: number;
  gtin_network_count: number;
  multi_network_bonus: number;
  is_fresh_48h: boolean;
  freshness_bonus: number;
  last_seen_ms: number;
  total_score: number;
}

export interface ShowcaseDiversityBucket<T> {
  interestId: string;
  candidates: ReadonlyArray<T>;
}

export interface SelectDiverseShowcaseOptions<T> {
  interestBuckets: ReadonlyArray<ShowcaseDiversityBucket<T>>;
  getProductTypeKey: (item: T) => string;
  getBrandKey: (item: T) => string | null | undefined;
  getDedupKey?: (item: T) => string | null | undefined;
  maxCards?: number;
  maxPerInterest?: number;
  maxPerProductTypeKey?: number;
  maxPerBrandPerProductTypeKey?: number;
}

export interface SelectDiverseShowcaseResult<T> {
  cards: T[];
  byInterest: Map<string, T[]>;
}

const INVALID_SHOWCASE_IMAGE_PATTERNS = [
  /placeholder/i,
  /no[-_]?image/i,
  /sem[-_]?imagem/i,
  /default[-_]?product/i,
  /unavailable/i,
  /\/logo(?:[._-]|$)/i,
  /\.svg(?:[?#]|$)/i,
  /1x1\.(?:gif|png|jpg)/i,
];

const CHRISTMAS_SEASONAL_REGEX =
  /\b(?:panett?one|chocott?one|mini\s+panett?one|mini\s+chocott?one|kit\s+natalin[oa]|kits\s+natalin[oa]s|cesta\s+(?:de\s+)?natal|cesta\s+natalin[oa]|kit\s+(?:de\s+)?natal|arvore\s+de\s+natal|enfeite\s+natalin[oa])\b/;

const CHRISTMAS_PTK_REGEX = /(?:panett?one|chocott?one|natalin)/;

const EASTER_SEASONAL_REGEX =
  /\b(?:ovo\s+(?:de\s+)?pascoa|ovos\s+(?:de\s+)?pascoa|mini\s+ovo\s+(?:de\s+)?pascoa|colomba\s+pascal)\b/;

const EASTER_PTK_REGEX = /(?:ovo_de_pascoa|ovos_de_pascoa|colomba_pascal|pascoa)/;

const HIGH_TICKET_ALCOHOL_PTK_PREFIXES = [
  'vinhos__',
  'espumantes__',
  'destilados__',
  'vinhos_e_espumantes__',
];

const HIGH_TICKET_ALCOHOL_PTK_KEYWORDS =
  /(?:vinho|espumante|champagne|champanhe|prosecco|cava|whisky|whiskey|bourbon|scotch|gin|vodka|vodca|rum|tequila|mezcal|cachaca|conhaque|cognac|brandy|licor|aguardente|vermute|vermouth|destilado|sake|saque|grappa|pisco)/;

const HIGH_TICKET_ALCOHOL_TITLE_REGEX =
  /\b(?:vinho|vinhos|espumante|espumantes|champagne|champanhe|prosecco|cava|lambrusco|frisante|whisky|whiskey|bourbon|scotch|single\s+malt|gin|vodka|vodca|tequila|mezcal|rum|cachaca|conhaque|cognac|brandy|licor|vermute|vermouth|destilado|destilados|grappa|sake|saque|absinto|pisco)\b/;

const NON_BEVERAGE_CULINARY_REGEX = /\b(?:vinagre|molho|tempero|caldo|geleia|essencia|aroma)\b/;

function normalizeTextForRuleMatch(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeShowcaseBrandKey(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  return normalizeTextForRuleMatch(raw);
}

export function sanitizeShowcaseImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!parsed.hostname) return null;
  for (const pattern of INVALID_SHOWCASE_IMAGE_PATTERNS) {
    if (pattern.test(trimmed)) return null;
  }
  return parsed.toString();
}

export function parseDiscoveryTimestampMs(
  raw: string | Date | { toDate?: () => Date } | null | undefined,
): number {
  if (!raw) return 0;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof raw === 'object' && typeof raw.toDate === 'function') {
    try {
      const ms = raw.toDate().getTime();
      return Number.isFinite(ms) ? ms : 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

function readPositiveFiniteNumber(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null;
}

function resolveCandidateEffectivePrice(candidate: {
  price: number | null;
  regular_price?: number | null;
  promo_price?: number | null;
  loyalty_price?: number | null;
}): number | null {
  const positives = [
    readPositiveFiniteNumber(candidate.price),
    readPositiveFiniteNumber(candidate.promo_price),
    readPositiveFiniteNumber(candidate.loyalty_price),
    readPositiveFiniteNumber(candidate.regular_price),
  ].filter((v): v is number => v !== null);
  if (positives.length === 0) return null;
  return Math.min(...positives);
}

function toNormalizedGtinSet(
  input: ReadonlySet<string> | ReadonlyArray<string> | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!input) return out;
  for (const raw of input) {
    const digits = String(raw ?? '').replace(/\D/g, '').trim();
    if (digits.length >= 8) out.add(digits);
  }
  return out;
}

function toNormalizedSkuIdSet(
  input: ReadonlySet<string> | ReadonlyArray<string> | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!input) return out;
  for (const raw of input) {
    const clean = String(raw ?? '').trim();
    if (clean) out.add(clean);
  }
  return out;
}

/**
 * Trava sazonal por calendário:
 * - Panettone / chocottone / kit natalino: permitido apenas em novembro (11) e dezembro (12);
 * - Ovo de Páscoa / colomba pascal: permitido apenas em março (3) e abril (4).
 */
export function isProductAllowedBySeason(
  productName: string,
  productTypeKey: string,
  nowDate: Date = new Date(),
): boolean {
  const month = nowDate.getUTCMonth() + 1;
  const normTitle = normalizeTextForRuleMatch(productName);
  const normPtk = (productTypeKey ?? '').trim().toLowerCase();

  if (CHRISTMAS_SEASONAL_REGEX.test(normTitle) || CHRISTMAS_PTK_REGEX.test(normPtk)) {
    return month === 11 || month === 12;
  }

  if (EASTER_SEASONAL_REGEX.test(normTitle) || EASTER_PTK_REGEX.test(normPtk)) {
    return month === 3 || month === 4;
  }

  return true;
}

/**
 * Exceção geral ao teto de sanidade de preço (`price > R$ 300`):
 * apenas vinhos, espumantes e destilados.
 */
export function isExemptFromPriceSanityCap(
  productName: string,
  productTypeKey: string,
): boolean {
  const normPtk = (productTypeKey ?? '').trim().toLowerCase();
  if (HIGH_TICKET_ALCOHOL_PTK_PREFIXES.some((prefix) => normPtk.startsWith(prefix))) {
    return true;
  }
  if (
    (normPtk.startsWith('bebidas_alcoolicas__') || normPtk.startsWith('adega__')) &&
    HIGH_TICKET_ALCOHOL_PTK_KEYWORDS.test(normPtk)
  ) {
    return true;
  }

  const normTitle = normalizeTextForRuleMatch(productName);
  if (NON_BEVERAGE_CULINARY_REGEX.test(normTitle)) {
    return false;
  }
  return HIGH_TICKET_ALCOHOL_TITLE_REGEX.test(normTitle);
}

/**
 * Camada 1 — Avaliação de Higiene pré-ranking (estoque, preço, imagem, carrinho,
 * trava sazonal e teto de sanidade de preço).
 */
export function evaluateDiscoveryHygiene(
  candidate: DiscoveryHygieneCandidate,
  options?: DiscoveryHygieneOptions,
): DiscoveryHygieneEvaluation {
  if (candidate.in_stock !== true) {
    return { ok: false, reason: 'out_of_stock', cleanImageUrl: null, effectivePrice: null };
  }

  const effectivePrice = resolveCandidateEffectivePrice(candidate);
  if (effectivePrice === null || effectivePrice <= 0) {
    return { ok: false, reason: 'invalid_price', cleanImageUrl: null, effectivePrice: null };
  }

  const cleanImageUrl = sanitizeShowcaseImageUrl(candidate.image_url);
  if (!cleanImageUrl) {
    return { ok: false, reason: 'invalid_image', cleanImageUrl: null, effectivePrice };
  }

  const excludeGtins = toNormalizedGtinSet(options?.excludeGtins);
  const excludeSkuIds = toNormalizedSkuIdSet(options?.excludeSkuIds);

  const gtinDigits = String(candidate.gtin ?? candidate.ean ?? '').replace(/\D/g, '').trim();
  if (gtinDigits.length >= 8 && excludeGtins.has(gtinDigits)) {
    return { ok: false, reason: 'excluded_in_cart', cleanImageUrl, effectivePrice };
  }

  const candidateIdTokens = [
    candidate.store_sku_id,
    candidate.product_id,
    candidate.id,
    candidate.network && candidate.store_sku_id
      ? `${candidate.network}__${candidate.store_sku_id}`
      : null,
  ];
  for (const token of candidateIdTokens) {
    if (token && excludeSkuIds.has(token.trim())) {
      return { ok: false, reason: 'excluded_in_cart', cleanImageUrl, effectivePrice };
    }
  }

  const nowDate = options?.nowDate ?? new Date();
  if (!isProductAllowedBySeason(candidate.store_product_name, candidate.mapped_product_type_key, nowDate)) {
    return { ok: false, reason: 'out_of_season', cleanImageUrl, effectivePrice };
  }

  const maxPriceBrl =
    typeof options?.maxPriceBrl === 'number' && Number.isFinite(options.maxPriceBrl) && options.maxPriceBrl > 0
      ? options.maxPriceBrl
      : DISCOVERY_MAX_SANITY_PRICE_BRL;

  if (
    effectivePrice > maxPriceBrl &&
    !isExemptFromPriceSanityCap(candidate.store_product_name, candidate.mapped_product_type_key)
  ) {
    return { ok: false, reason: 'price_above_cap', cleanImageUrl, effectivePrice };
  }

  return {
    ok: true,
    cleanImageUrl,
    effectivePrice,
  };
}

export function passesDiscoveryHygiene(
  candidate: DiscoveryHygieneCandidate,
  options?: DiscoveryHygieneOptions,
): boolean {
  return evaluateDiscoveryHygiene(candidate, options).ok;
}

export function filterDiscoveryCandidatesByHygiene<T extends DiscoveryHygieneCandidate>(
  candidates: ReadonlyArray<T>,
  options?: DiscoveryHygieneOptions,
): T[] {
  const excludeGtins = toNormalizedGtinSet(options?.excludeGtins);
  const excludeSkuIds = toNormalizedSkuIdSet(options?.excludeSkuIds);
  const resolvedOptions: DiscoveryHygieneOptions = {
    ...options,
    excludeGtins,
    excludeSkuIds,
  };
  return candidates.filter((cand) => evaluateDiscoveryHygiene(cand, resolvedOptions).ok);
}

/**
 * Mapeia quantas redes distintas possuem estoque de cada GTIN dentro do conjunto carregado
 * (sem consultas adicionais ao Firestore), usado como sinal de desempate Curva A.
 */
export function buildGtinNetworkPresenceMap(
  records: ReadonlyArray<{ gtin?: string | null; network?: string | null }>,
): Map<string, number> {
  const networksByGtin = new Map<string, Set<string>>();
  for (const rec of records) {
    const gtin = String(rec.gtin ?? '').replace(/\D/g, '').trim();
    const network = String(rec.network ?? '').trim().toLowerCase();
    if (gtin.length < 8 || !network) continue;
    let set = networksByGtin.get(gtin);
    if (!set) {
      set = new Set<string>();
      networksByGtin.set(gtin, set);
    }
    set.add(network);
  }
  const counts = new Map<string, number>();
  for (const [gtin, nets] of networksByGtin.entries()) {
    counts.set(gtin, nets.size);
  }
  return counts;
}

/**
 * Camada 2 — Ranking Determinístico:
 * 1) Oferta real: `promo_price` entre 10% e 50% abaixo de `regular_price`;
 * 2) Popularidade Curva A: menor `category_rank` + presença multi-rede do `gtin` como desempate;
 * 3) Frescor: `last_seen_at` (fallback `updated_at`) dentro das últimas 48h.
 */
export function scoreDiscoveryCandidate(
  candidate: DiscoveryRankingCandidate,
  options?: {
    nowMs?: number;
    gtinNetworkCountByGtin?: ReadonlyMap<string, number>;
    gtinNetworkCount?: number;
  },
): DiscoveryRankingBreakdown {
  const nowMs = options?.nowMs ?? Date.now();

  const regularPrice = readPositiveFiniteNumber(candidate.regular_price);
  const promoPrice = readPositiveFiniteNumber(candidate.promo_price);
  let isRealPromo = false;
  let realPromoDiscountRatio = 0;
  let realPromoScore = 0;

  if (promoPrice !== null && regularPrice !== null && regularPrice > promoPrice) {
    const ratio = (regularPrice - promoPrice) / regularPrice;
    if (
      ratio >= DISCOVERY_REAL_PROMO_MIN_DISCOUNT_RATIO &&
      ratio <= DISCOVERY_REAL_PROMO_MAX_DISCOUNT_RATIO
    ) {
      isRealPromo = true;
      realPromoDiscountRatio = Number(ratio.toFixed(4));
      const normalizedSpan =
        (ratio - DISCOVERY_REAL_PROMO_MIN_DISCOUNT_RATIO) /
        (DISCOVERY_REAL_PROMO_MAX_DISCOUNT_RATIO - DISCOVERY_REAL_PROMO_MIN_DISCOUNT_RATIO);
      realPromoScore = Number((0.20 + normalizedSpan * 0.20).toFixed(6));
    }
  }

  const categoryRank =
    typeof candidate.category_rank === 'number' &&
    Number.isFinite(candidate.category_rank) &&
    candidate.category_rank >= 1
      ? Math.floor(candidate.category_rank)
      : null;

  const categoryRankScore =
    categoryRank !== null
      ? Number((0.30 / Math.log2(categoryRank + 1)).toFixed(6))
      : 0;

  const gtinDigits = String(candidate.gtin ?? '').replace(/\D/g, '').trim();
  const resolvedGtinNetworkCount =
    typeof options?.gtinNetworkCount === 'number' && Number.isFinite(options.gtinNetworkCount)
      ? Math.max(0, Math.floor(options.gtinNetworkCount))
      : gtinDigits.length >= 8
        ? (options?.gtinNetworkCountByGtin?.get(gtinDigits) ?? 0)
        : 0;

  const multiNetworkBonus =
    resolvedGtinNetworkCount >= 2
      ? Number(Math.min(0.08, (resolvedGtinNetworkCount - 1) * 0.025).toFixed(6))
      : 0;

  const lastSeenMs =
    parseDiscoveryTimestampMs(candidate.last_seen_at) ||
    parseDiscoveryTimestampMs(candidate.updated_at);
  const ageMs = lastSeenMs > 0 ? nowMs - lastSeenMs : Number.POSITIVE_INFINITY;
  const isFresh48h =
    lastSeenMs > 0 && ageMs <= DISCOVERY_FRESHNESS_WINDOW_MS && ageMs >= -86_400_000;
  const freshnessBonus = isFresh48h ? 0.10 : 0;

  const totalScore = Number(
    (realPromoScore + categoryRankScore + multiNetworkBonus + freshnessBonus).toFixed(6),
  );

  return {
    is_real_promo: isRealPromo,
    real_promo_discount_ratio: realPromoDiscountRatio,
    real_promo_score: realPromoScore,
    category_rank: categoryRank,
    category_rank_score: categoryRankScore,
    gtin_network_count: resolvedGtinNetworkCount,
    multi_network_bonus: multiNetworkBonus,
    is_fresh_48h: isFresh48h,
    freshness_bonus: freshnessBonus,
    last_seen_ms: lastSeenMs,
    total_score: totalScore,
  };
}

export function compareDiscoveryRankingBreakdowns(
  a: DiscoveryRankingBreakdown,
  b: DiscoveryRankingBreakdown,
): number {
  if (b.total_score !== a.total_score) {
    return b.total_score - a.total_score;
  }
  const aMultiNetwork = a.gtin_network_count >= 2 ? a.gtin_network_count : 0;
  const bMultiNetwork = b.gtin_network_count >= 2 ? b.gtin_network_count : 0;
  if (bMultiNetwork !== aMultiNetwork) {
    return bMultiNetwork - aMultiNetwork;
  }
  const aRank = a.category_rank ?? Number.POSITIVE_INFINITY;
  const bRank = b.category_rank ?? Number.POSITIVE_INFINITY;
  if (aRank !== bRank) {
    return aRank - bRank;
  }
  if (b.last_seen_ms !== a.last_seen_ms) {
    return b.last_seen_ms - a.last_seen_ms;
  }
  return 0;
}

/**
 * Camada 3 — Trava de Diversidade + Round-Robin entre interesses:
 * - Máx. 2 SKUs por `mapped_product_type_key` (padrão);
 * - Máx. 1 SKU por marca dentro do mesmo `mapped_product_type_key` (padrão);
 * - Round-robin entre os interesses selecionados (e alternância de `mapped_product_type_key`
 *   dentro de cada interesse), entregando vitrine diversa (ex.: 8–12 cards finais).
 */
export function selectDiverseShowcaseCards<T>(
  options: SelectDiverseShowcaseOptions<T>,
): SelectDiverseShowcaseResult<T> {
  const maxCards =
    typeof options.maxCards === 'number' && Number.isFinite(options.maxCards) && options.maxCards >= 0
      ? Math.floor(options.maxCards)
      : DISCOVERY_SHOWCASE_MAX_CARDS;
  const maxPerInterest =
    typeof options.maxPerInterest === 'number' &&
    Number.isFinite(options.maxPerInterest) &&
    options.maxPerInterest >= 0
      ? Math.floor(options.maxPerInterest)
      : maxCards;
  const maxPerPtk =
    typeof options.maxPerProductTypeKey === 'number' &&
    Number.isFinite(options.maxPerProductTypeKey) &&
    options.maxPerProductTypeKey >= 1
      ? Math.floor(options.maxPerProductTypeKey)
      : DISCOVERY_MAX_SKUS_PER_PRODUCT_TYPE;
  const maxPerBrandPerPtk =
    typeof options.maxPerBrandPerProductTypeKey === 'number' &&
    Number.isFinite(options.maxPerBrandPerProductTypeKey) &&
    options.maxPerBrandPerProductTypeKey >= 1
      ? Math.floor(options.maxPerBrandPerProductTypeKey)
      : DISCOVERY_MAX_SKUS_PER_BRAND_PER_PRODUCT_TYPE;

  const cards: T[] = [];
  const byInterest = new Map<string, T[]>();
  for (const bucket of options.interestBuckets) {
    byInterest.set(bucket.interestId, []);
  }
  if (maxCards === 0 || maxPerInterest === 0 || options.interestBuckets.length === 0) {
    return { cards, byInterest };
  }

  // Agrupa candidatos de cada interesse em sub-filas por `mapped_product_type_key`
  // preservando a ordem já ranqueada, para intercalar PTKs dentro do interesse também.
  interface BucketQueueState {
    interestId: string;
    ptkOrder: string[];
    queuesByPtk: Map<string, T[]>;
    nextPtkIdx: number;
  }

  const bucketStates: BucketQueueState[] = options.interestBuckets.map((bucket) => {
    const ptkOrder: string[] = [];
    const queuesByPtk = new Map<string, T[]>();
    for (const item of bucket.candidates) {
      const ptk = options.getProductTypeKey(item).trim().toLowerCase();
      if (!ptk) continue;
      const existing = queuesByPtk.get(ptk);
      if (existing) {
        existing.push(item);
      } else {
        ptkOrder.push(ptk);
        queuesByPtk.set(ptk, [item]);
      }
    }
    return {
      interestId: bucket.interestId,
      ptkOrder,
      queuesByPtk,
      nextPtkIdx: 0,
    };
  });

  const ptkCounts = new Map<string, number>();
  const brandByPtkCounts = new Map<string, number>();
  const seenDedupKeys = new Set<string>();

  const tryPickFromBucket = (state: BucketQueueState): T | null => {
    const selectedForInterest = byInterest.get(state.interestId)!;
    if (selectedForInterest.length >= maxPerInterest) return null;
    const totalPtks = state.ptkOrder.length;
    if (totalPtks === 0) return null;

    for (let attempt = 0; attempt < totalPtks; attempt += 1) {
      const ptkIdx = (state.nextPtkIdx + attempt) % totalPtks;
      const ptk = state.ptkOrder[ptkIdx]!;
      const queue = state.queuesByPtk.get(ptk);
      if (!queue || queue.length === 0) continue;

      const curPtkCount = ptkCounts.get(ptk) ?? 0;
      if (curPtkCount >= maxPerPtk) {
        queue.length = 0;
        continue;
      }

      while (queue.length > 0) {
        const candidate = queue.shift()!;
        const dedupKey = options.getDedupKey?.(candidate)?.trim() ?? '';
        if (dedupKey && seenDedupKeys.has(dedupKey)) {
          continue;
        }

        const brandKey = normalizeShowcaseBrandKey(options.getBrandKey(candidate));
        const brandPtkComposite = brandKey ? `${ptk}::${brandKey}` : '';
        if (
          brandPtkComposite &&
          (brandByPtkCounts.get(brandPtkComposite) ?? 0) >= maxPerBrandPerPtk
        ) {
          continue;
        }

        if (dedupKey) seenDedupKeys.add(dedupKey);
        ptkCounts.set(ptk, curPtkCount + 1);
        if (brandPtkComposite) {
          brandByPtkCounts.set(
            brandPtkComposite,
            (brandByPtkCounts.get(brandPtkComposite) ?? 0) + 1,
          );
        }
        state.nextPtkIdx = (ptkIdx + 1) % totalPtks;
        selectedForInterest.push(candidate);
        return candidate;
      }
    }

    return null;
  };

  while (cards.length < maxCards) {
    let progressed = false;
    for (const state of bucketStates) {
      if (cards.length >= maxCards) break;
      const picked = tryPickFromBucket(state);
      if (picked !== null) {
        cards.push(picked);
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  return { cards, byInterest };
}

// ============================================================================
// Curadoria de vitrine real do discovery_catalog (compatibilidade com discoveryCatalogService)
// ============================================================================

export const DISCOVERY_SHOWCASE_MODEL_ID = 'real_catalog_showcase_v1';
export const DISCOVERY_SHOWCASE_MIN_PER_CATEGORY = 12;
export const DISCOVERY_SHOWCASE_MAX_PER_CATEGORY = 18;
export const DISCOVERY_SHOWCASE_DEFAULT_TARGET_PER_CATEGORY = 15;

export interface SeasonalDiscoveryContext {
  season_key: string;
  season_label: string;
  editorial_tagline: string;
  month_brt: number;
}

export function resolveSeasonalDiscoveryContext(now: Date = new Date()): SeasonalDiscoveryContext {
  const brtMs = now.getTime() - 3 * 60 * 60 * 1000;
  const monthBrt = new Date(brtMs).getUTCMonth() + 1;

  if (monthBrt === 11 || monthBrt === 12) {
    return {
      season_key: 'festas_fim_de_ano',
      season_label: 'Festas & Verão',
      editorial_tagline: 'Curadoria para celebrar, montar a mesa e aproveitar os dias quentes.',
      month_brt: monthBrt,
    };
  }
  if (monthBrt === 1 || monthBrt === 2) {
    return {
      season_key: 'verao_carnaval',
      season_label: 'Verão & Carnaval',
      editorial_tagline: 'Leveza, bebidas geladas e praticidade para o calor.',
      month_brt: monthBrt,
    };
  }
  if (monthBrt === 3 || monthBrt === 4) {
    return {
      season_key: 'pascoa_outono',
      season_label: 'Páscoa & Outono',
      editorial_tagline: 'Sabores reconfortantes, chocolates e harmonizações de outono.',
      month_brt: monthBrt,
    };
  }
  if (monthBrt === 6 || monthBrt === 7 || monthBrt === 8) {
    return {
      season_key: 'inverno_aconchego',
      season_label: 'Inverno & Aconchego',
      editorial_tagline: 'Vinhos encorpados, queijos, cafés e receitas quentes.',
      month_brt: monthBrt,
    };
  }
  if (monthBrt === 5) {
    return {
      season_key: 'outono_mesa_posta',
      season_label: 'Outono à Mesa',
      editorial_tagline: 'Ingredientes especiais para cozinhar e receber bem.',
      month_brt: monthBrt,
    };
  }
  return {
    season_key: 'primavera_frescor',
    season_label: 'Primavera & Frescor',
    editorial_tagline: 'Seleção leve e fresca para renovar a despensa.',
    month_brt: monthBrt,
  };
}

function formatCompactDecimal(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  if (Number.isInteger(rounded)) return String(rounded);
  return String(rounded).replace('.', ',');
}

export function formatPackagingLabel(
  quantity: Pick<NormalizedQuantity, 'value' | 'unit'> | { value: number; unit: string } | null | undefined,
): string | null {
  if (!quantity || typeof quantity.value !== 'number' || !Number.isFinite(quantity.value) || quantity.value <= 0) {
    return null;
  }
  const unit = String(quantity.unit ?? '').trim().toLowerCase();
  if (unit === 'ml') {
    if (quantity.value >= 1000) {
      return `${formatCompactDecimal(quantity.value / 1000)}L`;
    }
    return `${formatCompactDecimal(quantity.value)}ml`;
  }
  if (unit === 'l') {
    return `${formatCompactDecimal(quantity.value)}L`;
  }
  if (unit === 'g') {
    if (quantity.value >= 1000) {
      return `${formatCompactDecimal(quantity.value / 1000)}kg`;
    }
    return `${formatCompactDecimal(quantity.value)}g`;
  }
  if (unit === 'kg') {
    return `${formatCompactDecimal(quantity.value)}kg`;
  }
  if (unit === 'un') {
    return `${Math.round(quantity.value)}un`;
  }
  return null;
}

function parsePackagingQuantity(rawText: string | null | undefined): NormalizedQuantity | null {
  if (!rawText) return null;
  const match = rawText.match(/\b(\d+(?:[.,]\d+)?)\s*(ml|l|litros?|g|gr|gramas?|kg|quilos?)\b/i);
  if (!match) return null;
  const num = Number(match[1]!.replace(',', '.'));
  if (!Number.isFinite(num) || num <= 0) return null;
  const rawUnit = match[2]!.toLowerCase();
  if (rawUnit === 'ml') return { value: num, unit: 'ml' };
  if (rawUnit === 'l' || rawUnit.startsWith('litro')) return { value: num * 1000, unit: 'ml' };
  if (rawUnit === 'g' || rawUnit === 'gr' || rawUnit.startsWith('grama')) return { value: num, unit: 'g' };
  if (rawUnit === 'kg' || rawUnit.startsWith('quilo')) return { value: num * 1000, unit: 'g' };
  return null;
}

function sanitizeStrictHttpsShowcaseImage(raw: unknown): string | null {
  const sanitized = sanitizeShowcaseImageUrl(raw);
  if (!sanitized || !sanitized.startsWith('https://')) return null;
  return sanitized;
}

const INTEREST_SHOWCASE_MATCHERS: Record<
  DiscoveryInterestId,
  {
    ptkPatterns: RegExp[];
    defaultImageTheme: DiscoveryImageTheme;
    defaultStorage: DiscoveryStorageLocation;
  }
> = {
  vinhos_espumantes: {
    ptkPatterns: [/^vinhos?(_e_espumantes)?__/, /^espumantes?__/, /vinho|espumante|champagne|prosecco/],
    defaultImageTheme: 'vinho_tinto',
    defaultStorage: 'Despensa/Armário',
  },
  cervejas_especiais: {
    ptkPatterns: [/^cervejas?__/, /cerveja|chopp/],
    defaultImageTheme: 'cerveja_artesanal',
    defaultStorage: 'Geladeira',
  },
  cafes_especiais: {
    ptkPatterns: [/^cafes?(_e_chas)?__/, /cafe|cappuccino|espresso/],
    defaultImageTheme: 'cafe_especial',
    defaultStorage: 'Despensa/Armário',
  },
  churrasco_cortes: {
    ptkPatterns: [/^carnes?(_bovinas|_suinas)?__/, /^aves__/, /^linguicas?__/, /^churrasco__/, /picanha|alcatra|costela|linguica|carvao|farofa/],
    defaultImageTheme: 'corte_churrasco',
    defaultStorage: 'Geladeira',
  },
  queijos_frios: {
    ptkPatterns: [/^queijos?(_e_frios)?__/, /^frios(_e_embutidos)?__/, /^embutidos?__/, /queijo|presunto|salame|copa|mortadela|geleia/],
    defaultImageTheme: 'queijo_tabua',
    defaultStorage: 'Geladeira',
  },
  chocolates_doces: {
    ptkPatterns: [/^chocolates?(_e_doces)?__/, /^doces?__/, /^biscoitos?__/, /^sobremesas?__/, /chocolate|bombom|trufa|biscoito|sorvete/],
    defaultImageTheme: 'chocolate_doce',
    defaultStorage: 'Despensa/Armário',
  },
  fitness_proteinas: {
    ptkPatterns: [/^fitness__/, /^suplementos?__/, /^iogurtes?__/, /^ovos?__/, /whey|proteina|barra_de_proteina|pasta_de_amendoim|aveia/],
    defaultImageTheme: 'proteina_fitness',
    defaultStorage: 'Geladeira',
  },
  saudavel_organicos: {
    ptkPatterns: [/^organicos?__/, /^frutas?__/, /^legumes?__/, /^verduras?/, /^bebidas?_vegetais?__/, /^azeites?__/, /organico|integral|sementes|granola/],
    defaultImageTheme: 'organico_hortifruti',
    defaultStorage: 'Despensa/Armário',
  },
  lanches_praticidade: {
    ptkPatterns: [/^congelados?__/, /^pratos?_prontos?__/, /^snacks?__/, /^salgadinhos?__/, /^paes?__/, /pao_de_queijo|lasanha|wrap|pizza|salgadinho/],
    defaultImageTheme: 'lanche_snack',
    defaultStorage: 'Freezer',
  },
  bebes_fraldas: {
    ptkPatterns: [/^cuidados?_bebe__/, /^bebes?__/, /^fraldas?__/, /^infantil__/, /fralda|lenco_umedecido|papinha|formula_infantil/],
    defaultImageTheme: 'bebes_cuidados',
    defaultStorage: 'Banheiro',
  },
  beleza_cuidados: {
    ptkPatterns: [/^higiene(_e_beleza|_pessoal)?__/, /^beleza__/, /^cabelos?__/, /shampoo|condicionador|sabonete|desodorante|hidratante|creme_dental/],
    defaultImageTheme: 'beleza_cuidados',
    defaultStorage: 'Banheiro',
  },
  casa_limpeza: {
    ptkPatterns: [/^limpeza__/, /^lavanderia__/, /^papeis?_sanitarios?__/, /^descartaveis?__/, /detergente|amaciante|desinfetante|sabao|papel_higienico/],
    defaultImageTheme: 'casa_limpeza',
    defaultStorage: 'Área de serviço',
  },
};

function matchesInterestTaxonomyKey(interestId: DiscoveryInterestId, productTypeKey: string): boolean {
  const matcher = INTEREST_SHOWCASE_MATCHERS[interestId];
  const norm = productTypeKey.trim().toLowerCase();
  return matcher.ptkPatterns.some((pattern) => pattern.test(norm));
}

function inferImageThemeForProduct(
  interestId: DiscoveryInterestId,
  productTypeKey: string,
): DiscoveryImageTheme {
  const ptk = productTypeKey.toLowerCase();
  if (ptk.includes('espumante') || ptk.includes('champagne')) return 'espumante';
  if (ptk.includes('vinho_branco') || ptk.includes('vinho_rose')) return 'vinho_branco_rose';
  if (ptk.includes('vinho')) return 'vinho_tinto';
  if (ptk.includes('frios') || ptk.includes('embutido') || ptk.includes('salame') || ptk.includes('presunto')) {
    return 'frios_charcutaria';
  }
  return INTEREST_SHOWCASE_MATCHERS[interestId].defaultImageTheme;
}

function resolveCatalogProductDisplayName(product: SimilarityCatalogProduct): string {
  return (
    product.clean_display_name?.trim() ||
    product.commercial_name?.trim() ||
    product.nome?.trim() ||
    product.descricao?.trim() ||
    product.descricao_original?.trim() ||
    ''
  );
}

function computeUnitPriceFromPackaging(
  price: number | null,
  qty: NormalizedQuantity | null,
): { unit_price: number | null; unit_price_label: 'R$/kg' | 'R$/L' | 'R$/un' | null } {
  if (price === null || price <= 0) {
    return { unit_price: null, unit_price_label: null };
  }
  if (qty && qty.unit === 'ml' && qty.value > 0) {
    return {
      unit_price: Math.round((price / (qty.value / 1000)) * 100) / 100,
      unit_price_label: 'R$/L',
    };
  }
  if (qty && qty.unit === 'g' && qty.value > 0) {
    return {
      unit_price: Math.round((price / (qty.value / 1000)) * 100) / 100,
      unit_price_label: 'R$/kg',
    };
  }
  return {
    unit_price: Math.round(price * 100) / 100,
    unit_price_label: 'R$/un',
  };
}

export interface CurateRealDiscoveryShowcaseParams {
  interestId: DiscoveryInterestId;
  weekKey: string;
  now?: Date;
  catalogProducts: ReadonlyArray<SimilarityCatalogProduct>;
  activeTaxonomyKeys: ReadonlySet<string>;
  marketOffers?: ReadonlyArray<MarketCacheOfferRecord>;
  previousProductIds?: ReadonlySet<string>;
  excludeGlobalProductIds?: ReadonlySet<string>;
  targetCount?: number;
}

export interface CurateRealDiscoveryShowcaseResult {
  items: DiscoveryCatalogItem[];
  selected_product_ids: string[];
  seasonal: SeasonalDiscoveryContext;
}

export function curateRealDiscoveryShowcaseForCategory(
  params: CurateRealDiscoveryShowcaseParams,
): CurateRealDiscoveryShowcaseResult {
  const now = params.now ?? new Date();
  const seasonal = resolveSeasonalDiscoveryContext(now);
  const targetCount = Math.max(
    1,
    Math.min(
      DISCOVERY_SHOWCASE_MAX_PER_CATEGORY,
      Math.floor(params.targetCount ?? DISCOVERY_SHOWCASE_DEFAULT_TARGET_PER_CATEGORY),
    ),
  );

  // Indexa melhor oferta ativa por product_id e por GTIN/EAN
  const bestOfferByProductId = new Map<string, MarketCacheOfferRecord>();
  const bestOfferByGtin = new Map<string, MarketCacheOfferRecord>();
  for (const offer of params.marketOffers ?? []) {
    if (!offer || offer.available === false) continue;
    if (typeof offer.effective_price !== 'number' || !Number.isFinite(offer.effective_price) || offer.effective_price <= 0) {
      continue;
    }
    if (offer.product_id) {
      const prev = bestOfferByProductId.get(offer.product_id);
      if (!prev || offer.effective_price < prev.effective_price) {
        bestOfferByProductId.set(offer.product_id, offer);
      }
    }
    const gtinDigits = String(offer.gtin ?? '').replace(/\D/g, '').trim();
    if (gtinDigits.length >= 8) {
      const prev = bestOfferByGtin.get(gtinDigits);
      if (!prev || offer.effective_price < prev.effective_price) {
        bestOfferByGtin.set(gtinDigits, offer);
      }
    }
  }

  interface EligibleShowcaseCandidate {
    product: SimilarityCatalogProduct;
    displayName: string;
    brand: string | null;
    brandKey: string;
    ptk: string;
    imageUrl: string;
    packagingQty: NormalizedQuantity | null;
    packagingLabel: string | null;
    offer: MarketCacheOfferRecord | null;
    referencePrice: number | null;
    wasInPreviousWeek: boolean;
  }

  const eligible: EligibleShowcaseCandidate[] = [];
  const seenProductIds = new Set<string>();

  for (const product of params.catalogProducts) {
    if (!product || !product.id) continue;
    if (seenProductIds.has(product.id)) continue;
    if (params.excludeGlobalProductIds?.has(product.id)) continue;
    if ((product.catalog_status ?? '').trim().toLowerCase() !== 'ready') continue;
    if (product.excluded_from_supermarket === true || product.is_bundle === true) continue;

    const ptk = (product.product_type_key ?? '').trim().toLowerCase();
    if (!ptk || !params.activeTaxonomyKeys.has(ptk)) continue;
    if (!matchesInterestTaxonomyKey(params.interestId, ptk)) continue;

    const displayName = resolveCatalogProductDisplayName(product);
    if (!displayName) continue;
    if (
      isMultiProductBundle(displayName) ||
      /\bkit\s+(?:\d+|presente|degustacao|selecao|com\s+\d+)\b/i.test(normalizeTextForRuleMatch(displayName))
    ) {
      continue;
    }

    const imageUrl =
      sanitizeStrictHttpsShowcaseImage(product.image_url) ??
      sanitizeStrictHttpsShowcaseImage(product.imagem_url);
    if (!imageUrl) continue;

    const gtinDigits = String(product.ean ?? product.gtin ?? '').replace(/\D/g, '').trim();
    const offer =
      bestOfferByProductId.get(product.id) ??
      (gtinDigits.length >= 8 ? bestOfferByGtin.get(gtinDigits) : undefined) ??
      null;

    const packagingQty =
      parsePackagingQuantity(product.tamanho) ?? parsePackagingQuantity(displayName);
    const packagingLabel = formatPackagingLabel(packagingQty);
    const brand = product.marca?.trim() || null;

    seenProductIds.add(product.id);
    eligible.push({
      product,
      displayName,
      brand,
      brandKey: normalizeShowcaseBrandKey(brand),
      ptk,
      imageUrl,
      packagingQty,
      packagingLabel,
      offer,
      referencePrice: offer ? offer.effective_price : null,
      wasInPreviousWeek: params.previousProductIds?.has(product.id) ?? false,
    });
  }

  if (eligible.length === 0) {
    return {
      items: [],
      selected_product_ids: [],
      seasonal,
    };
  }

  // Separa candidatos inéditos da semana anterior vs repetidos para rotação semanal real
  const freshPool = eligible.filter((c) => !c.wasInPreviousWeek);
  const repeatPool = eligible.filter((c) => c.wasInPreviousWeek);

  const buildTieredOrder = (pool: EligibleShowcaseCandidate[]): EligibleShowcaseCandidate[] => {
    const withPrice = pool
      .filter((c) => c.referencePrice !== null)
      .sort((a, b) => (a.referencePrice ?? 0) - (b.referencePrice ?? 0));
    const withoutPrice = pool.filter((c) => c.referencePrice === null);

    if (withPrice.length < 3) {
      return [...withPrice, ...withoutPrice];
    }

    const third = Math.ceil(withPrice.length / 3);
    const eco = withPrice.slice(0, third);
    const mid = withPrice.slice(third, third * 2);
    const prem = withPrice.slice(third * 2).reverse();

    const sortTier = (tier: EligibleShowcaseCandidate[]) =>
      tier.sort((a, b) => {
        const discDiff = (b.offer?.discount_percent ?? 0) - (a.offer?.discount_percent ?? 0);
        if (discDiff !== 0) return discDiff;
        return a.product.id.localeCompare(b.product.id);
      });

    sortTier(eco);
    sortTier(mid);
    sortTier(prem);

    const interleaved: EligibleShowcaseCandidate[] = [];
    const tiers = [eco, prem, mid];
    let idx = 0;
    while (tiers.some((t) => idx < t.length)) {
      for (const t of tiers) {
        if (idx < t.length) interleaved.push(t[idx]!);
      }
      idx += 1;
    }
    return [...interleaved, ...withoutPrice];
  };

  const orderedCandidates = [...buildTieredOrder(freshPool), ...buildTieredOrder(repeatPool)];

  // Trava <= 2 itens por marca
  const MAX_PER_BRAND = 2;
  const brandCounts = new Map<string, number>();
  const picked: EligibleShowcaseCandidate[] = [];

  for (const cand of orderedCandidates) {
    if (picked.length >= targetCount) break;
    if (cand.brandKey) {
      const count = brandCounts.get(cand.brandKey) ?? 0;
      if (count >= MAX_PER_BRAND) continue;
      brandCounts.set(cand.brandKey, count + 1);
    }
    picked.push(cand);
  }

  const matcher = INTEREST_SHOWCASE_MATCHERS[params.interestId];
  const items: DiscoveryCatalogItem[] = picked.map((cand) => {
    const unitInfo = computeUnitPriceFromPackaging(cand.referencePrice, cand.packagingQty);
    const discountPct = cand.offer?.discount_percent ?? 0;
    const editorialBadge =
      discountPct >= 10
        ? `Oferta ${Math.round(discountPct)}% OFF`
        : cand.offer
          ? seasonal.season_label
          : 'Seleção Recompra';
    const storageLocation = (canonicalizeHomeStorageLocation(cand.product.onde_guardamos_efetivo) ??
      matcher.defaultStorage) as DiscoveryStorageLocation;
    const containsTags: DiscoveryContainsTag[] =
      params.interestId === 'vinhos_espumantes' || params.interestId === 'cervejas_especiais'
        ? ['alcool']
        : [];
    const affinityTags: DiscoveryAffinityTag[] =
      cand.referencePrice !== null && cand.referencePrice < 60 ? ['economico'] : ['gourmet'];

    return {
      item_id: `${params.interestId}__${cand.product.id}`,
      product_id: cand.product.id,
      category_key: params.interestId,
      title: cand.displayName,
      display_name: cand.displayName,
      brand: cand.brand,
      ean: cand.product.ean ?? cand.product.gtin ?? null,
      search_query: cand.displayName,
      product_type_key: cand.ptk,
      slot_role: cand.ptk.split('__')[1]?.replace(/_/g, ' ') || params.interestId,
      reason: `Seleção real em destaque para ${seasonal.season_label}.`,
      note: null,
      default_qty: 1,
      unit: 'UN',
      storage_location: storageLocation,
      contains_tags: containsTags,
      affinity_tags: affinityTags,
      image_theme: inferImageThemeForProduct(params.interestId, cand.ptk),
      preview_image_url: cand.imageUrl,
      packaging_label: cand.packagingLabel,
      reference_price: cand.referencePrice,
      regular_price: cand.offer?.regular_price ?? cand.referencePrice,
      discount_percent: cand.offer ? discountPct : null,
      unit_price: unitInfo.unit_price,
      unit_price_label: unitInfo.unit_price_label,
      reference_store: cand.offer?.rede ?? null,
      reference_store_slug: cand.offer?.rede_slug ?? null,
      has_active_offer: cand.offer !== null,
      editorial_badge: editorialBadge,
      seasonal_hook: seasonal.season_key,
      is_sponsored: false,
      sponsor_brand: null,
      sponsor_sku_gtin: null,
      sponsor_image_url: null,
      boost_weight: 0,
      campaign_id: null,
      valid_until: null,
    };
  });

  return {
    items,
    selected_product_ids: picked.map((p) => p.product.id),
    seasonal,
  };
}

