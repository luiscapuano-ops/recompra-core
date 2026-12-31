import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { isValidCanonicalProductTypeKey } from '../engines/canonicalTaxonomy.ts';
import { normalizeBrand } from '../engines/catalogSanitization.ts';
import { resolveCatalogDisplayName } from '../engines/curationAiSuggester.ts';
import { stripDiacritics } from '../engines/ingestion.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  evaluateSupermarketScopeGate,
  isMultiProductBundle,
} from '../engines/catalogQualityGates.ts';

export const DEFAULT_MAX_EDGES_PER_SOURCE = 10;
export const DEFAULT_SIMILAR_PRODUCTS_LIMIT = 6;
export const MAX_SIMILAR_PRODUCTS_LIMIT = 20;

export const EXACT_SIZE_RATIO_MIN = 0.75;
export const EXACT_SIZE_RATIO_MAX = 1.35;

export type NormalizedQuantityUnit = 'g' | 'ml' | 'un';

export interface NormalizedQuantity {
  value: number;
  unit: NormalizedQuantityUnit;
}

export const DIETARY_ATTRIBUTES = [
  'zero_lactose',
  'zero_acucar',
  'light',
  'integral',
  'desnatado',
  'semidesnatado',
  'sem_gluten',
  'organico',
  'descafeinado',
] as const;

export type DietaryAttribute = (typeof DIETARY_ATTRIBUTES)[number];

export type SimilarityRelationType =
  | 'exact_equivalent'
  | 'size_variant'
  | 'attribute_fallback';

export interface SimilarityEdgeFeedback {
  accepted: number;
  rejected: number;
}

export interface ProductSimilarityEdgeDoc {
  id: string;
  source_product_id: string;
  target_product_id: string;
  product_type_key: string;
  relation_type: SimilarityRelationType;
  similarity_score: number;
  base_similarity_score: number;
  size_ratio: number | null;
  reason_label: string;
  source_attributes: DietaryAttribute[];
  target_attributes: DietaryAttribute[];
  feedback: SimilarityEdgeFeedback;
  updated_at: string;
}

export interface SimilarityCatalogProduct {
  id: string;
  ean?: string | null;
  gtin?: string | null;
  sku?: string | null;
  nome?: string | null;
  descricao?: string | null;
  descricao_original?: string | null;
  clean_display_name?: string | null;
  commercial_name?: string | null;
  marca?: string | null;
  tamanho?: string | null;
  imagem_url?: string | null;
  image_url?: string | null;
  product_type_key?: string | null;
  categoria_macro?: string | null;
  subcategoria?: string | null;
  produto_generico?: string | null;
  onde_guardamos_efetivo?: string | null;
  catalog_status?: string | null;
  excluded_from_supermarket?: boolean | null;
  is_bundle?: boolean | null;
  ncm?: string | null;
  unidade_efetiva?: string | null;
  price_basis?: string | null;
}

export interface MarketCacheOfferRecord {
  id: string;
  rede: string;
  rede_slug: string;
  gtin: string | null;
  sku: string | null;
  product_id: string | null;
  product_type_key: string | null;
  effective_price: number;
  regular_price: number | null;
  discount_percent: number;
  available: boolean;
  unit: string | null;
  source_url: string | null;
  image_url: string | null;
  updated_at: string | null;
}

export interface EnrichedMarketOffer {
  rede: string;
  rede_slug: string;
  effective_price: number;
  regular_price: number | null;
  discount_percent: number;
  unit_price: number | null;
  unit_price_label: 'R$/kg' | 'R$/L' | 'R$/un' | null;
  source_url: string | null;
  updated_at: string | null;
}

export interface SimilarProductResponseItem {
  target_product_id: string;
  ean: string | null;
  clean_display_name: string;
  marca: string | null;
  image_url: string | null;
  product_type_key: string;
  normalized_quantity: NormalizedQuantity | null;
  dietary_attributes: DietaryAttribute[];
  size_ratio: number | null;
  relation_type: SimilarityRelationType;
  similarity_score: number;
  reason_label: string;
  feedback: SimilarityEdgeFeedback;
  best_offer: EnrichedMarketOffer | null;
  offers: EnrichedMarketOffer[];
}

export interface GetSimilarProductsResult {
  source_product: {
    id: string;
    ean: string | null;
    clean_display_name: string;
    marca: string | null;
    image_url: string | null;
    product_type_key: string;
    normalized_quantity: NormalizedQuantity | null;
    dietary_attributes: DietaryAttribute[];
  };
  limit: number;
  total_returned: number;
  items: SimilarProductResponseItem[];
}

export interface RebuildSimilarityGraphOptions {
  dryRun?: boolean;
  maxEdgesPerSource?: number;
  productTypeKey?: string | null;
  nowIso?: string;
}

export interface RebuildSimilarityGraphResult {
  ok: true;
  dry_run: boolean;
  total_catalog_scanned: number;
  eligible_products: number;
  skipped_not_ready: number;
  skipped_invalid_key: number;
  skipped_composite_kit: number;
  taxonomy_nodes_with_edges: number;
  source_products_with_edges: number;
  edges_created_or_updated: number;
  edges_deleted_stale: number;
  feedback_preserved_count: number;
  relation_breakdown: {
    exact_equivalent: number;
    size_variant: number;
    attribute_fallback: number;
  };
  executed_at: string;
}

export interface RecordSimilarityFeedbackResult {
  ok: true;
  edge_id: string;
  source_product_id: string;
  target_product_id: string;
  action: 'accepted' | 'rejected';
  found_existing_edge: boolean;
  feedback: SimilarityEdgeFeedback;
  similarity_score: number | null;
  updated_at: string;
}

export interface ProductSimilarityGraphStore {
  listCatalogProducts(): Promise<SimilarityCatalogProduct[]>;
  getCatalogProductById(productId: string): Promise<SimilarityCatalogProduct | null>;
  findCatalogProductByEan(ean: string): Promise<SimilarityCatalogProduct | null>;
  getCatalogProductsByIds(productIds: ReadonlyArray<string>): Promise<Map<string, SimilarityCatalogProduct>>;
  listActiveTaxonomyKeys(): Promise<Set<string>>;
  listAllEdges(filterProductTypeKey?: string | null): Promise<ProductSimilarityEdgeDoc[]>;
  listEdgesForSource(sourceProductId: string, limit?: number): Promise<ProductSimilarityEdgeDoc[]>;
  getEdge(edgeId: string): Promise<ProductSimilarityEdgeDoc | null>;
  upsertEdgesBatch(edges: ReadonlyArray<ProductSimilarityEdgeDoc>): Promise<void>;
  deleteEdgesBatch(edgeIds: ReadonlyArray<string>): Promise<void>;
  updateEdgeFeedback(
    edgeId: string,
    patch: { feedback: SimilarityEdgeFeedback; similarity_score: number; updated_at: string },
  ): Promise<void>;
  listMarketOffersForProducts(params: {
    gtins: ReadonlyArray<string>;
    skus: ReadonlyArray<string>;
    productTypeKey?: string | null;
  }): Promise<MarketCacheOfferRecord[]>;
}

// =============================================================================
// 1. EXTRAÇÃO DETERMINÍSTICA DE PORTE, ATRIBUTOS DIETÉTICOS E FILTRO DE KITS
// =============================================================================

function normalizeUpperAscii(raw: string): string {
  return stripDiacritics(raw)
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function parseLocaleDecimal(raw: string): number {
  const cleaned = raw.replace(',', '.').trim();
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 ? num : NaN;
}

function roundQuantity(val: number): number {
  return Math.round(val * 100) / 100;
}

function roundScore(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

function roundRatio(val: number): number {
  return Math.round(val * 1000) / 1000;
}

function roundCurrency(val: number): number {
  return Math.round(val * 100) / 100;
}

function parseQuantityFromSingleText(text: string): NormalizedQuantity | null {
  const upper = normalizeUpperAscii(text);
  if (!upper) return null;

  // 1) Multipacks explícitos: "6X350ML", "12 X 200G", "4X1L", "2X500GR", "PACK 6X350ML"
  const multipackMatch = upper.match(
    /(?:^|[\s(/-])(\d{1,2})\s*[X*]\s*(\d+(?:[.,]\d+)?)\s*(KG|KILOS?|QUILOS?|GR|GRAMAS?|G|ML|LITROS?|LTS?|LT|L|UNIDADES?|UNID\.?|UND\.?|UN\.?|ROLOS?|CAPSULAS?|SACHES?|OVOS?)\b/,
  );
  if (multipackMatch) {
    const count = Number(multipackMatch[1]);
    const each = parseLocaleDecimal(multipackMatch[2] ?? '');
    const unitToken = multipackMatch[3] ?? '';
    if (Number.isFinite(count) && count > 0 && Number.isFinite(each)) {
      const converted = convertMeasureToken(count * each, unitToken);
      if (converted) return converted;
    }
  }

  // 2) Medidas de massa/volume com prioridade (evita pegar "5 unidades" antes de "100g")
  const weightOrVolumeMatch = upper.match(
    /(?:^|[\s(/-])(\d+(?:[.,]\d+)?)\s*(KG|KILOS?|QUILOS?|GR|GRAMAS?|G|ML|LITROS?|LTS?|LT|L)(?=$|[\s)/,.;+-])/,
  );
  if (weightOrVolumeMatch) {
    const num = parseLocaleDecimal(weightOrVolumeMatch[1] ?? '');
    const unitToken = weightOrVolumeMatch[2] ?? '';
    if (Number.isFinite(num)) {
      const converted = convertMeasureToken(num, unitToken);
      if (converted) return converted;
    }
  }

  // 3) Medidas em unidades (ex.: "C/ 12 UN", "12 ROLOS", "30 OVOS", "10 CAPSULAS", "6 UNIDADES")
  const unitMatch = upper.match(
    /(?:^|[\s(/-])(?:C\/\s*|COM\s+)?(\d{1,4})\s*(UNIDADES?|UNID\.?|UND\.?|UN\.?|ROLOS?|CAPSULAS?|SACHES?|OVOS?|FOLHAS?|PACOTES?|TABLETES?)(?=$|[\s)/,.;+-])/,
  );
  if (unitMatch) {
    const count = Number(unitMatch[1]);
    if (Number.isFinite(count) && count > 0) {
      return { value: roundQuantity(count), unit: 'un' };
    }
  }

  return null;
}

function convertMeasureToken(value: number, rawUnit: string): NormalizedQuantity | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const u = rawUnit.replace(/\.$/, '').toUpperCase();
  if (u === 'KG' || u === 'KILO' || u === 'KILOS' || u === 'QUILO' || u === 'QUILOS') {
    return { value: roundQuantity(value * 1000), unit: 'g' };
  }
  if (u === 'G' || u === 'GR' || u === 'GRAMA' || u === 'GRAMAS') {
    return { value: roundQuantity(value), unit: 'g' };
  }
  if (u === 'L' || u === 'LT' || u === 'LTS' || u === 'LITRO' || u === 'LITROS') {
    return { value: roundQuantity(value * 1000), unit: 'ml' };
  }
  if (u === 'ML') {
    return { value: roundQuantity(value), unit: 'ml' };
  }
  if (
    u === 'UN' ||
    u === 'UND' ||
    u === 'UNID' ||
    u === 'UNIDADE' ||
    u === 'UNIDADES' ||
    u === 'ROLO' ||
    u === 'ROLOS' ||
    u === 'CAPSULA' ||
    u === 'CAPSULAS' ||
    u === 'SACHE' ||
    u === 'SACHES' ||
    u === 'OVO' ||
    u === 'OVOS'
  ) {
    return { value: roundQuantity(value), unit: 'un' };
  }
  return null;
}

/**
 * Extrai deterministicamente o porte normalizado (`g`, `ml` ou `un`) convertendo
 * `kg -> g` e `L -> ml` para permitir comparação justa em R$/kg ou R$/L.
 */
export function extractNormalizedQuantity(input: {
  tamanho?: string | null;
  clean_display_name?: string | null;
  commercial_name?: string | null;
  nome?: string | null;
  descricao?: string | null;
  descricao_original?: string | null;
  unidade_efetiva?: string | null;
  price_basis?: string | null;
}): NormalizedQuantity | null {
  const candidates = [
    input.tamanho,
    input.clean_display_name,
    input.commercial_name,
    input.nome,
    input.descricao,
    input.descricao_original,
  ];

  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim().length === 0) continue;
    const parsed = parseQuantityFromSingleText(candidate);
    if (parsed) return parsed;
  }

  // Itens pesáveis por quilo sem gramatura fixa na embalagem -> referência canônica 1000g (1kg)
  const unitEff = (input.unidade_efetiva ?? '').trim().toUpperCase();
  const basis = (input.price_basis ?? '').trim().toUpperCase();
  if (basis === 'PER_WEIGHT' || unitEff === 'KG') {
    return { value: 1000, unit: 'g' };
  }

  return null;
}

/**
 * Extrai deterministicamente atributos dietéticos normalizados a partir de descrição/nome/tamanho
 * (100% conceitual — zero hardcoding de marcas ou GTINs).
 */
export function extractDietaryAttributes(input: {
  clean_display_name?: string | null;
  commercial_name?: string | null;
  nome?: string | null;
  descricao?: string | null;
  descricao_original?: string | null;
  tamanho?: string | null;
}): DietaryAttribute[] {
  const combined = [
    input.clean_display_name,
    input.commercial_name,
    input.nome,
    input.descricao,
    input.descricao_original,
    input.tamanho,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ');

  const upper = normalizeUpperAscii(combined);
  if (!upper) return [];

  const found = new Set<DietaryAttribute>();

  // zero_lactose
  if (
    /\b(?:ZERO\s+LACTOSE|SEM\s+LACTOSE|S\/\s*LACTOSE|0%?\s*LACTOSE|LACTOSE\s+FREE|LAC\s*FREE|BAIXO\s+TEOR\s+DE\s+LACTOSE|NOLAC|ZERO\s+LAC)\b/.test(
      upper,
    )
  ) {
    found.add('zero_lactose');
  }

  // zero_acucar
  if (
    /\b(?:ZERO\s+ACUCAR(?:ES)?|SEM\s+ACUCAR(?:ES)?|S\/\s*ACUCAR(?:ES)?|0%?\s*ACUCAR(?:ES)?|SEM\s+ADICAO\s+DE\s+ACUCAR(?:ES)?|ZERO\s+ADICAO\s+DE\s+ACUCAR(?:ES)?|SUGAR\s+FREE|DIET)\b/.test(
      upper,
    )
  ) {
    found.add('zero_acucar');
  }

  // light
  if (
    /\b(?:LIGHT|REDUZID[OA]\s+EM\s+(?:CALORIAS|GORDURAS|SODIO)|MENOS\s+CALORIAS|MENOS\s+GORDURA)\b/.test(
      upper,
    )
  ) {
    found.add('light');
  }

  // semidesnatado / desnatado / integral (mutuamente exclusivos em laticínios)
  if (/\bSEMI[\s-]*DESNATAD[OA]\b/.test(upper)) {
    found.add('semidesnatado');
  } else if (/\bDESNATAD[OA]\b/.test(upper)) {
    found.add('desnatado');
  } else if (/\bINTEGRAL\b/.test(upper) && !/\b(?:SEM|NAO)\s+INTEGRAL\b/.test(upper)) {
    found.add('integral');
  }

  // sem_gluten
  if (
    /\b(?:SEM\s+GLUTEN|ZERO\s+GLUTEN|S\/\s*GLUTEN|GLUTEN\s+FREE|NAO\s+CONTEM\s+GLUTEN)\b/.test(
      upper,
    )
  ) {
    found.add('sem_gluten');
  }

  // organico
  if (/\bORGANIC[OA]S?\b/.test(upper)) {
    found.add('organico');
  }

  // descafeinado
  if (/\b(?:DESCAFEINAD[OA]|DECAF)\b/.test(upper)) {
    found.add('descafeinado');
  }

  return DIETARY_ATTRIBUTES.filter((attr) => found.has(attr));
}

/**
 * Identifica conceitualmente kits compostos / cestas / combos com múltiplos itens distintos
 * que não devem entrar no grafo de substituições unitárias.
 */
export function isCompositeKitProduct(input: {
  is_bundle?: boolean | null;
  clean_display_name?: string | null;
  commercial_name?: string | null;
  nome?: string | null;
  descricao?: string | null;
  descricao_original?: string | null;
}): boolean {
  if (input.is_bundle === true || isMultiProductBundle(input)) {
    return true;
  }

  const combined = [
    input.clean_display_name,
    input.commercial_name,
    input.nome,
    input.descricao,
    input.descricao_original,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ');

  const upper = normalizeUpperAscii(combined).replace(/\bKIT\s*-?\s*KAT\b/g, 'KITKATBRAND');
  if (!upper) return false;

  if (
    /\b(?:CAIXA\s+MISTA|SORTID[OA]\s+C\/\s*\d+\s+ITENS|COM\s+BRINDE|GANHE\s+UM|ACOMPANHA\s+(?:COPO|TACA|CANECA|BRINDE))\b/.test(
      upper,
    )
  ) {
    return true;
  }

  return false;
}

export function buildSimilarityEdgeDocId(sourceProductId: string, targetProductId: string): string {
  return sanitizeFirestoreDocId(`${sourceProductId}__${targetProductId}`);
}

// =============================================================================
// 2. CÁLCULO DE RELAÇÃO, SCORE E AJUSTE SUAVE POR FEEDBACK
// =============================================================================

const ATTRIBUTE_FRIENDLY_LABELS: Readonly<Record<DietaryAttribute, string>> = {
  zero_lactose: 'Zero Lactose',
  zero_acucar: 'Zero Açúcar',
  light: 'Light',
  integral: 'Integral',
  desnatado: 'Desnatado',
  semidesnatado: 'Semidesnatado',
  sem_gluten: 'Sem Glúten',
  organico: 'Orgânico',
  descafeinado: 'Descafeinado',
};

function formatAttributesSummary(attrs: ReadonlyArray<DietaryAttribute>): string {
  if (attrs.length === 0) return 'Tradicional';
  return attrs.map((a) => ATTRIBUTE_FRIENDLY_LABELS[a]).join(', ');
}

function formatQuantityCompact(q: NormalizedQuantity | null): string {
  if (!q) return '';
  if (q.unit === 'g' && q.value >= 1000 && q.value % 1000 === 0) {
    return `${q.value / 1000}kg`;
  }
  if (q.unit === 'ml' && q.value >= 1000 && q.value % 1000 === 0) {
    return `${q.value / 1000}L`;
  }
  return `${q.value}${q.unit}`;
}

export function computeUnitPrice(
  effectivePrice: number,
  quantity: NormalizedQuantity | null,
): { unit_price: number; unit_price_label: 'R$/kg' | 'R$/L' | 'R$/un' } | null {
  if (!Number.isFinite(effectivePrice) || effectivePrice <= 0) return null;
  if (!quantity || !Number.isFinite(quantity.value) || quantity.value <= 0) return null;

  if (quantity.unit === 'g') {
    return {
      unit_price: roundCurrency((effectivePrice / quantity.value) * 1000),
      unit_price_label: 'R$/kg',
    };
  }
  if (quantity.unit === 'ml') {
    return {
      unit_price: roundCurrency((effectivePrice / quantity.value) * 1000),
      unit_price_label: 'R$/L',
    };
  }
  return {
    unit_price: roundCurrency(effectivePrice / quantity.value),
    unit_price_label: 'R$/un',
  };
}

/**
 * Aplica ajuste suave e limitado pelo feedback acumulado (`accepted` / `rejected`)
 * preservando a hierarquia de segurança entre `exact_equivalent`, `size_variant` e `attribute_fallback`.
 */
export function applyFeedbackToSimilarityScore(
  baseScore: number,
  relationType: SimilarityRelationType,
  feedback: SimilarityEdgeFeedback,
): number {
  const accepted = Math.max(0, Math.floor(feedback.accepted || 0));
  const rejected = Math.max(0, Math.floor(feedback.rejected || 0));
  const total = accepted + rejected;
  const delta = total > 0 ? ((accepted - rejected) / (total + 5)) * 0.12 : 0;

  const minScore = 0.05;
  // Garante que attribute_fallback nunca ultrapasse o piso de exact_equivalent (0.75)
  const maxScore = relationType === 'attribute_fallback' ? 0.72 : 0.99;
  const clamped = Math.max(minScore, Math.min(maxScore, baseScore + delta));
  return roundScore(clamped);
}

interface PreparedSimilarityProduct {
  id: string;
  product_type_key: string;
  normalized_brand: string | null;
  normalized_quantity: NormalizedQuantity | null;
  dietary_attributes: DietaryAttribute[];
  attribute_signature: string;
}

export function evaluateSimilarityPair(
  source: PreparedSimilarityProduct,
  target: PreparedSimilarityProduct,
  existingFeedback?: SimilarityEdgeFeedback,
): {
  relation_type: SimilarityRelationType;
  base_similarity_score: number;
  similarity_score: number;
  size_ratio: number | null;
  reason_label: string;
  feedback: SimilarityEdgeFeedback;
} {
  const feedback: SimilarityEdgeFeedback = {
    accepted: Math.max(0, Math.floor(existingFeedback?.accepted ?? 0)),
    rejected: Math.max(0, Math.floor(existingFeedback?.rejected ?? 0)),
  };

  let sizeRatio: number | null = null;
  if (
    source.normalized_quantity &&
    target.normalized_quantity &&
    source.normalized_quantity.unit === target.normalized_quantity.unit &&
    source.normalized_quantity.value > 0
  ) {
    sizeRatio = roundRatio(target.normalized_quantity.value / source.normalized_quantity.value);
  }

  const attributesCompatible = source.attribute_signature === target.attribute_signature;
  const sameBrand =
    Boolean(source.normalized_brand) &&
    Boolean(target.normalized_brand) &&
    source.normalized_brand === target.normalized_brand;

  let relationType: SimilarityRelationType;
  let baseScore: number;
  let reasonLabel: string;

  if (!attributesCompatible) {
    relationType = 'attribute_fallback';
    // Calcula quantos atributos diferem para graduar score sempre abaixo de 0.68
    const sourceSet = new Set(source.dietary_attributes);
    const targetSet = new Set(target.dietary_attributes);
    let diffCount = 0;
    for (const a of sourceSet) {
      if (!targetSet.has(a)) diffCount += 1;
    }
    for (const a of targetSet) {
      if (!sourceSet.has(a)) diffCount += 1;
    }

    baseScore = 0.62 - Math.min(0.16, (diffCount - 1) * 0.06);
    if (sizeRatio !== null) {
      const ratioDeviation = Math.abs(Math.log(Math.max(0.05, sizeRatio)));
      baseScore -= Math.min(0.12, ratioDeviation * 0.08);
    } else if (source.normalized_quantity || target.normalized_quantity) {
      baseScore -= 0.04;
    }
    if (sameBrand) {
      baseScore += 0.03;
    }
    baseScore = roundScore(Math.max(0.32, Math.min(0.66, baseScore)));

    const srcSummary = formatAttributesSummary(source.dietary_attributes);
    const tgtSummary = formatAttributesSummary(target.dietary_attributes);
    reasonLabel = `Atenção: diferença de atributo (${srcSummary} → ${tgtSummary})`;
  } else if (
    sameBrand &&
    sizeRatio !== null &&
    Math.abs(sizeRatio - 1) >= 0.08
  ) {
    // Mesma marca + atributos idênticos + embalagem de outro tamanho (ex.: 200g ↔ 250g ou 1L ↔ 2L)
    relationType = 'size_variant';
    const ratioDeviation = Math.abs(Math.log(Math.max(0.05, sizeRatio)));
    baseScore = roundScore(Math.max(0.76, Math.min(0.91, 0.91 - ratioDeviation * 0.12)));
    const srcQty = formatQuantityCompact(source.normalized_quantity);
    const tgtQty = formatQuantityCompact(target.normalized_quantity);
    reasonLabel =
      srcQty && tgtQty
        ? `Mesma marca em outra embalagem (${tgtQty} vs ${srcQty})`
        : 'Mesma marca em embalagem de outro tamanho';
  } else if (
    sizeRatio !== null &&
    sizeRatio >= EXACT_SIZE_RATIO_MIN &&
    sizeRatio <= EXACT_SIZE_RATIO_MAX
  ) {
    // Mesmo nó canônico + atributos dietéticos compatíveis + porte próximo (0.75..1.35)
    relationType = 'exact_equivalent';
    const distanceFromOne = Math.abs(1 - sizeRatio);
    baseScore = 0.96 - distanceFromOne * 0.24 + (sameBrand ? 0.01 : 0);
    baseScore = roundScore(Math.max(0.85, Math.min(0.98, baseScore)));
    const attrTag =
      source.dietary_attributes.length > 0
        ? `${formatAttributesSummary(source.dietary_attributes)}, `
        : '';
    reasonLabel =
      distanceFromOne <= 0.05
        ? `Equivalente direto (${attrTag}mesmo tamanho)`
        : `Equivalente direto (${attrTag}porte compatível)`;
  } else if (sizeRatio !== null) {
    // Atributos idênticos, mas porte fora da faixa [0.75, 1.35] -> variante de tamanho
    relationType = 'size_variant';
    const ratioDeviation = Math.abs(Math.log(Math.max(0.05, sizeRatio)));
    baseScore = roundScore(Math.max(0.71, Math.min(0.84, 0.85 - ratioDeviation * 0.1)));
    const srcQty = formatQuantityCompact(source.normalized_quantity);
    const tgtQty = formatQuantityCompact(target.normalized_quantity);
    reasonLabel =
      srcQty && tgtQty
        ? `Variante de tamanho (${tgtQty} vs ${srcQty})`
        : 'Variante de tamanho compatível';
  } else {
    // Atributos compatíveis, porém sem par de medidas na mesma unidade
    relationType = 'exact_equivalent';
    baseScore = roundScore(sameBrand ? 0.84 : 0.81);
    const attrTag =
      source.dietary_attributes.length > 0
        ? ` (${formatAttributesSummary(source.dietary_attributes)})`
        : '';
    reasonLabel = `Equivalente direto no mesmo produto${attrTag}`;
  }

  const finalScore = applyFeedbackToSimilarityScore(baseScore, relationType, feedback);

  return {
    relation_type: relationType,
    base_similarity_score: baseScore,
    similarity_score: finalScore,
    size_ratio: sizeRatio,
    reason_label: reasonLabel,
    feedback,
  };
}

function relationSortRank(relation: SimilarityRelationType): number {
  if (relation === 'exact_equivalent') return 0;
  if (relation === 'size_variant') return 1;
  return 2;
}

// =============================================================================
// 3. STORE FIRESTORE + IN-MEMORY
// =============================================================================

function parseMarketOfferDoc(
  docId: string,
  data: Record<string, unknown>,
): MarketCacheOfferRecord | null {
  const available = data.available !== false;
  const rawEffective =
    typeof data.effective_price === 'number'
      ? data.effective_price
      : typeof data.preco_oferta === 'number' && data.preco_oferta > 0
        ? data.preco_oferta
        : typeof data.price === 'number'
          ? data.price
          : typeof data.preco === 'number'
            ? data.preco
            : NaN;

  if (!Number.isFinite(rawEffective) || rawEffective <= 0) return null;

  const rawRegular =
    typeof data.regular_price === 'number' && data.regular_price > 0
      ? data.regular_price
      : typeof data.preco_regular === 'number' && data.preco_regular > 0
        ? data.preco_regular
        : null;

  const rawDiscount =
    typeof data.discount_percent === 'number' && Number.isFinite(data.discount_percent)
      ? data.discount_percent
      : typeof data.desconto_percent === 'number' && Number.isFinite(data.desconto_percent)
        ? data.desconto_percent
        : rawRegular && rawRegular > rawEffective
          ? Math.round(((rawRegular - rawEffective) / rawRegular) * 100)
          : 0;

  const rede =
    typeof data.rede === 'string' && data.rede.trim().length > 0
      ? data.rede.trim()
      : typeof data.market === 'string' && data.market.trim().length > 0
        ? data.market.trim()
        : typeof data.rede_slug === 'string'
          ? data.rede_slug.trim()
          : 'Mercado';
  const redeSlug =
    typeof data.rede_slug === 'string' && data.rede_slug.trim().length > 0
      ? data.rede_slug.trim().toLowerCase()
      : docId.includes('__')
        ? docId.split('__')[0]!.toLowerCase()
        : rede.toLowerCase();

  const gtin =
    typeof data.gtin === 'string' && data.gtin.trim().length > 0
      ? data.gtin.trim()
      : typeof data.ean === 'string' && data.ean.trim().length > 0
        ? data.ean.trim()
        : null;
  const sku = typeof data.sku === 'string' && data.sku.trim().length > 0 ? data.sku.trim() : null;
  const productId =
    typeof data.product_id === 'string' && data.product_id.trim().length > 0
      ? data.product_id.trim()
      : null;

  return {
    id: docId,
    rede,
    rede_slug: redeSlug,
    gtin,
    sku,
    product_id: productId,
    product_type_key:
      typeof data.product_type_key === 'string' ? data.product_type_key.trim().toLowerCase() : null,
    effective_price: roundCurrency(rawEffective),
    regular_price: rawRegular ? roundCurrency(rawRegular) : null,
    discount_percent: Math.max(0, Math.round(rawDiscount)),
    available,
    unit:
      typeof data.unit === 'string'
        ? data.unit
        : typeof data.unidade === 'string'
          ? data.unidade
          : null,
    source_url: typeof data.source_url === 'string' ? data.source_url : null,
    image_url: typeof data.image_url === 'string' ? data.image_url : null,
    updated_at:
      typeof data.updated_at === 'string'
        ? data.updated_at
        : typeof data.cached_at === 'string'
          ? data.cached_at
          : null,
  };
}

function mapFirestoreCatalogDoc(
  docId: string,
  data: Record<string, unknown>,
): SimilarityCatalogProduct {
  return {
    id: docId,
    ean: typeof data.ean === 'string' ? data.ean : typeof data.gtin === 'string' ? data.gtin : null,
    gtin: typeof data.gtin === 'string' ? data.gtin : typeof data.ean === 'string' ? data.ean : null,
    sku: typeof data.sku === 'string' ? data.sku : null,
    nome: typeof data.nome === 'string' ? data.nome : null,
    descricao: typeof data.descricao === 'string' ? data.descricao : null,
    descricao_original:
      typeof data.descricao_original === 'string' ? data.descricao_original : null,
    clean_display_name:
      typeof data.clean_display_name === 'string' ? data.clean_display_name : null,
    commercial_name: typeof data.commercial_name === 'string' ? data.commercial_name : null,
    marca: typeof data.marca === 'string' ? data.marca : null,
    tamanho: typeof data.tamanho === 'string' ? data.tamanho : null,
    imagem_url: typeof data.imagem_url === 'string' ? data.imagem_url : null,
    image_url: typeof data.image_url === 'string' ? data.image_url : null,
    product_type_key: typeof data.product_type_key === 'string' ? data.product_type_key : null,
    categoria_macro: typeof data.categoria_macro === 'string' ? data.categoria_macro : null,
    subcategoria: typeof data.subcategoria === 'string' ? data.subcategoria : null,
    produto_generico: typeof data.produto_generico === 'string' ? data.produto_generico : null,
    catalog_status: typeof data.catalog_status === 'string' ? data.catalog_status : null,
    unidade_efetiva: typeof data.unidade_efetiva === 'string' ? data.unidade_efetiva : null,
    price_basis: typeof data.price_basis === 'string' ? data.price_basis : null,
  };
}

function mapFirestoreEdgeDoc(
  docId: string,
  data: Record<string, unknown>,
): ProductSimilarityEdgeDoc {
  const rawFeedback = (data.feedback as Record<string, unknown> | undefined) ?? {};
  const accepted =
    typeof rawFeedback.accepted === 'number' && Number.isFinite(rawFeedback.accepted)
      ? Math.max(0, Math.floor(rawFeedback.accepted))
      : 0;
  const rejected =
    typeof rawFeedback.rejected === 'number' && Number.isFinite(rawFeedback.rejected)
      ? Math.max(0, Math.floor(rawFeedback.rejected))
      : 0;
  const relationRaw = String(data.relation_type ?? 'exact_equivalent');
  const relationType: SimilarityRelationType =
    relationRaw === 'size_variant' || relationRaw === 'attribute_fallback'
      ? relationRaw
      : 'exact_equivalent';
  const score =
    typeof data.similarity_score === 'number' && Number.isFinite(data.similarity_score)
      ? data.similarity_score
      : 0.5;
  const baseScore =
    typeof data.base_similarity_score === 'number' && Number.isFinite(data.base_similarity_score)
      ? data.base_similarity_score
      : score;

  return {
    id: docId,
    source_product_id: String(data.source_product_id ?? ''),
    target_product_id: String(data.target_product_id ?? ''),
    product_type_key: String(data.product_type_key ?? '').trim().toLowerCase(),
    relation_type: relationType,
    similarity_score: score,
    base_similarity_score: baseScore,
    size_ratio:
      typeof data.size_ratio === 'number' && Number.isFinite(data.size_ratio)
        ? data.size_ratio
        : null,
    reason_label: typeof data.reason_label === 'string' ? data.reason_label : '',
    source_attributes: Array.isArray(data.source_attributes)
      ? (data.source_attributes.filter((a): a is DietaryAttribute =>
          (DIETARY_ATTRIBUTES as ReadonlyArray<string>).includes(String(a)),
        ) as DietaryAttribute[])
      : [],
    target_attributes: Array.isArray(data.target_attributes)
      ? (data.target_attributes.filter((a): a is DietaryAttribute =>
          (DIETARY_ATTRIBUTES as ReadonlyArray<string>).includes(String(a)),
        ) as DietaryAttribute[])
      : [],
    feedback: { accepted, rejected },
    updated_at: typeof data.updated_at === 'string' ? data.updated_at : new Date().toISOString(),
  };
}

export class FirestoreProductSimilarityGraphStore implements ProductSimilarityGraphStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listCatalogProducts(): Promise<SimilarityCatalogProduct[]> {
    const snap = await this.db.collection('global_products_catalog').get();
    return snap.docs.map((doc) =>
      mapFirestoreCatalogDoc(doc.id, (doc.data() as Record<string, unknown>) ?? {}),
    );
  }

  async getCatalogProductById(productId: string): Promise<SimilarityCatalogProduct | null> {
    const snap = await this.db.collection('global_products_catalog').doc(productId).get();
    if (!snap.exists) return null;
    return mapFirestoreCatalogDoc(snap.id, (snap.data() as Record<string, unknown>) ?? {});
  }

  async findCatalogProductByEan(ean: string): Promise<SimilarityCatalogProduct | null> {
    const normalized = ean.replace(/\D/g, '').trim();
    if (!normalized) return null;

    // 1) Lookup direto pelo doc ID (muitos produtos industrializados usam o EAN como ID)
    const direct = await this.getCatalogProductById(normalized);
    if (direct) return direct;

    // 2) Lookup por campo `ean` ou `gtin`
    const byEan = await this.db
      .collection('global_products_catalog')
      .where('ean', '==', normalized)
      .limit(1)
      .get();
    if (!byEan.empty) {
      const doc = byEan.docs[0]!;
      return mapFirestoreCatalogDoc(doc.id, (doc.data() as Record<string, unknown>) ?? {});
    }

    const byGtin = await this.db
      .collection('global_products_catalog')
      .where('gtin', '==', normalized)
      .limit(1)
      .get();
    if (!byGtin.empty) {
      const doc = byGtin.docs[0]!;
      return mapFirestoreCatalogDoc(doc.id, (doc.data() as Record<string, unknown>) ?? {});
    }

    return null;
  }

  async getCatalogProductsByIds(
    productIds: ReadonlyArray<string>,
  ): Promise<Map<string, SimilarityCatalogProduct>> {
    const map = new Map<string, SimilarityCatalogProduct>();
    const unique = Array.from(new Set(productIds.filter(Boolean)));
    if (unique.length === 0) return map;

    const refs = unique.map((id) => this.db.collection('global_products_catalog').doc(id));
    // Firestore getAll aceita lotes seguros de até 100 refs
    for (let i = 0; i < refs.length; i += 100) {
      const chunk = refs.slice(i, i + 100);
      const snaps = await this.db.getAll(...chunk);
      for (const snap of snaps) {
        if (!snap.exists) continue;
        map.set(snap.id, mapFirestoreCatalogDoc(snap.id, (snap.data() as Record<string, unknown>) ?? {}));
      }
    }
    return map;
  }

  async listActiveTaxonomyKeys(): Promise<Set<string>> {
    const snap = await this.db.collection('product_taxonomy').get();
    const keys = new Set<string>();
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown>) ?? {};
      if (data.active === false) continue;
      const key = String(data.product_type_key || doc.id).trim().toLowerCase();
      if (key && isValidCanonicalProductTypeKey(key)) {
        keys.add(key);
      }
    }
    return keys;
  }

  async listAllEdges(_filterProductTypeKey?: string | null): Promise<ProductSimilarityEdgeDoc[]> {
    // Coleção `product_similarity_edges` aposentada e removida no Firestore (Fase A)
    return [];
  }

  async listEdgesForSource(
    _sourceProductId: string,
    _limit = MAX_SIMILAR_PRODUCTS_LIMIT,
  ): Promise<ProductSimilarityEdgeDoc[]> {
    // Coleção `product_similarity_edges` aposentada e removida no Firestore (Fase A)
    return [];
  }

  async getEdge(_edgeId: string): Promise<ProductSimilarityEdgeDoc | null> {
    return null;
  }

  async upsertEdgesBatch(_edges: ReadonlyArray<ProductSimilarityEdgeDoc>): Promise<void> {
    // No-op: coleção `product_similarity_edges` aposentada (Fase A)
  }

  async deleteEdgesBatch(_edgeIds: ReadonlyArray<string>): Promise<void> {
    // No-op: coleção `product_similarity_edges` aposentada (Fase A)
  }

  async updateEdgeFeedback(
    _edgeId: string,
    _patch: { feedback: SimilarityEdgeFeedback; similarity_score: number; updated_at: string },
  ): Promise<void> {
    // No-op: coleção `product_similarity_edges` aposentada (Fase A)
  }

  async listMarketOffersForProducts(_params: {
    gtins: ReadonlyArray<string>;
    skus: ReadonlyArray<string>;
    productTypeKey?: string | null;
  }): Promise<MarketCacheOfferRecord[]> {
    // Coleção `market_price_cache` aposentada e removida no Firestore (Fase A)
    return [];
  }
}

export class InMemoryProductSimilarityGraphStore implements ProductSimilarityGraphStore {
  public readonly catalog = new Map<string, SimilarityCatalogProduct>();
  public readonly activeTaxonomyKeys = new Set<string>();
  public readonly edges = new Map<string, ProductSimilarityEdgeDoc>();
  public readonly offers: MarketCacheOfferRecord[] = [];

  constructor(initial?: {
    catalog?: ReadonlyArray<SimilarityCatalogProduct>;
    activeTaxonomyKeys?: ReadonlyArray<string>;
    edges?: ReadonlyArray<ProductSimilarityEdgeDoc>;
    offers?: ReadonlyArray<MarketCacheOfferRecord>;
  }) {
    for (const item of initial?.catalog ?? []) {
      this.catalog.set(item.id, structuredClone(item));
    }
    for (const key of initial?.activeTaxonomyKeys ?? []) {
      this.activeTaxonomyKeys.add(key.trim().toLowerCase());
    }
    for (const edge of initial?.edges ?? []) {
      this.edges.set(edge.id, structuredClone(edge));
    }
    for (const offer of initial?.offers ?? []) {
      this.offers.push(structuredClone(offer));
    }
  }

  async listCatalogProducts(): Promise<SimilarityCatalogProduct[]> {
    return Array.from(this.catalog.values()).map((c) => structuredClone(c));
  }

  async getCatalogProductById(productId: string): Promise<SimilarityCatalogProduct | null> {
    const found = this.catalog.get(productId);
    return found ? structuredClone(found) : null;
  }

  async findCatalogProductByEan(ean: string): Promise<SimilarityCatalogProduct | null> {
    const normalized = ean.replace(/\D/g, '').trim();
    if (!normalized) return null;
    const direct = this.catalog.get(normalized);
    if (direct) return structuredClone(direct);
    for (const item of this.catalog.values()) {
      const itemEan = (item.ean ?? item.gtin ?? '').replace(/\D/g, '').trim();
      if (itemEan === normalized) return structuredClone(item);
    }
    return null;
  }

  async getCatalogProductsByIds(
    productIds: ReadonlyArray<string>,
  ): Promise<Map<string, SimilarityCatalogProduct>> {
    const map = new Map<string, SimilarityCatalogProduct>();
    for (const id of productIds) {
      const found = this.catalog.get(id);
      if (found) map.set(id, structuredClone(found));
    }
    return map;
  }

  async listActiveTaxonomyKeys(): Promise<Set<string>> {
    return new Set(this.activeTaxonomyKeys);
  }

  async listAllEdges(filterProductTypeKey?: string | null): Promise<ProductSimilarityEdgeDoc[]> {
    const filterKey = filterProductTypeKey?.trim().toLowerCase();
    return Array.from(this.edges.values())
      .filter((e) => (!filterKey ? true : e.product_type_key === filterKey))
      .map((e) => structuredClone(e));
  }

  async listEdgesForSource(
    sourceProductId: string,
    limit = MAX_SIMILAR_PRODUCTS_LIMIT,
  ): Promise<ProductSimilarityEdgeDoc[]> {
    return Array.from(this.edges.values())
      .filter((e) => e.source_product_id === sourceProductId)
      .sort((a, b) => {
        if (b.similarity_score !== a.similarity_score) {
          return b.similarity_score - a.similarity_score;
        }
        const relCmp = relationSortRank(a.relation_type) - relationSortRank(b.relation_type);
        if (relCmp !== 0) return relCmp;
        return a.target_product_id.localeCompare(b.target_product_id);
      })
      .slice(0, Math.max(1, Math.min(MAX_SIMILAR_PRODUCTS_LIMIT, limit)))
      .map((e) => structuredClone(e));
  }

  async getEdge(edgeId: string): Promise<ProductSimilarityEdgeDoc | null> {
    const found = this.edges.get(edgeId);
    return found ? structuredClone(found) : null;
  }

  async upsertEdgesBatch(edges: ReadonlyArray<ProductSimilarityEdgeDoc>): Promise<void> {
    for (const edge of edges) {
      this.edges.set(edge.id, structuredClone(edge));
    }
  }

  async deleteEdgesBatch(edgeIds: ReadonlyArray<string>): Promise<void> {
    for (const id of edgeIds) {
      this.edges.delete(id);
    }
  }

  async updateEdgeFeedback(
    edgeId: string,
    patch: { feedback: SimilarityEdgeFeedback; similarity_score: number; updated_at: string },
  ): Promise<void> {
    const prev = this.edges.get(edgeId);
    if (!prev) return;
    this.edges.set(edgeId, {
      ...prev,
      feedback: structuredClone(patch.feedback),
      similarity_score: patch.similarity_score,
      updated_at: patch.updated_at,
    });
  }

  async listMarketOffersForProducts(params: {
    gtins: ReadonlyArray<string>;
    skus: ReadonlyArray<string>;
    productTypeKey?: string | null;
  }): Promise<MarketCacheOfferRecord[]> {
    const gtinSet = new Set(params.gtins.map((g) => g.replace(/\D/g, '').trim()).filter(Boolean));
    const skuSet = new Set(params.skus.map((s) => s.trim()).filter(Boolean));
    const ptk = params.productTypeKey?.trim().toLowerCase() ?? null;
    return this.offers
      .filter((o) => {
        if (!o.available) return false;
        if (o.gtin && gtinSet.has(o.gtin.replace(/\D/g, '').trim())) return true;
        if (o.sku && skuSet.has(o.sku.trim())) return true;
        if (ptk && o.product_type_key === ptk) return true;
        return false;
      })
      .map((o) => structuredClone(o));
  }
}

// =============================================================================
// 4. RECONSTRUÇÃO IDEMPOTENTE DO GRAFO (product_similarity_edges)
// =============================================================================

/**
 * Constrói/atualiza de forma 100% idempotente a coleção `product_similarity_edges`:
 * - Estritamente isolado por `product_type_key` (jamais cruza nós canônicos diferentes).
 * - Ignora itens sem `product_type_key` válida, com `catalog_status !== "ready"` ou kits compostos.
 * - Mantém no máximo Top `maxEdgesPerSource` (padrão 10) melhores substitutos por `source_product_id`.
 * - Preserva contadores de `feedback: { accepted, rejected }` existentes em reconstruções futuras.
 * - Jamais modifica `global_products_catalog`, `manual_override` ou `gpc`.
 */
export async function rebuildProductSimilarityGraph(
  options?: RebuildSimilarityGraphOptions,
  deps?: { store?: ProductSimilarityGraphStore },
): Promise<RebuildSimilarityGraphResult> {
  const dryRun = options?.dryRun === true;
  const maxEdgesPerSource = Math.max(
    1,
    Math.min(20, Math.floor(options?.maxEdgesPerSource ?? DEFAULT_MAX_EDGES_PER_SOURCE)),
  );
  const filterKey = options?.productTypeKey?.trim().toLowerCase() || null;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  // Onda 3B: `product_similarity_edges` aposentada — evita varredura (~1.222 leituras) no Firestore em produção.
  if (!deps?.store) {
    return {
      ok: true,
      dry_run: true,
      total_catalog_scanned: 0,
      eligible_products: 0,
      skipped_not_ready: 0,
      skipped_invalid_key: 0,
      skipped_composite_kit: 0,
      taxonomy_nodes_with_edges: 0,
      source_products_with_edges: 0,
      edges_created_or_updated: 0,
      edges_deleted_stale: 0,
      feedback_preserved_count: 0,
      relation_breakdown: {
        exact_equivalent: 0,
        size_variant: 0,
        attribute_fallback: 0,
      },
      executed_at: nowIso,
    };
  }

  const store = deps.store;
  const [catalogProducts, activeTaxonomyKeys, existingEdges] = await Promise.all([
    store.listCatalogProducts(),
    store.listActiveTaxonomyKeys(),
    store.listAllEdges(filterKey),
  ]);

  const existingFeedbackByEdgeId = new Map<string, SimilarityEdgeFeedback>();
  const existingEdgeIds = new Set<string>();
  for (const edge of existingEdges) {
    existingEdgeIds.add(edge.id);
    if ((edge.feedback?.accepted ?? 0) > 0 || (edge.feedback?.rejected ?? 0) > 0) {
      existingFeedbackByEdgeId.set(edge.id, {
        accepted: edge.feedback.accepted,
        rejected: edge.feedback.rejected,
      });
    }
  }

  let skippedNotReady = 0;
  let skippedInvalidKey = 0;
  let skippedCompositeKit = 0;
  let eligibleProducts = 0;

  const groupedByKey = new Map<string, PreparedSimilarityProduct[]>();

  for (const doc of catalogProducts) {
    if (
      doc.catalog_status !== 'ready' ||
      doc.excluded_from_supermarket === true ||
      !evaluateSupermarketScopeGate({
        ncm: doc.ncm ?? null,
        description: doc.descricao_original ?? doc.descricao ?? doc.clean_display_name ?? null,
        commercialName: doc.commercial_name ?? null,
        categoriaMacro: doc.categoria_macro ?? null,
        subcategoria: doc.subcategoria ?? null,
        productTypeKey: doc.product_type_key ?? null,
      }).in_scope
    ) {
      skippedNotReady += 1;
      continue;
    }
    const key = (doc.product_type_key ?? '').trim().toLowerCase();
    if (
      !key ||
      !isValidCanonicalProductTypeKey(key) ||
      (activeTaxonomyKeys.size > 0 && !activeTaxonomyKeys.has(key))
    ) {
      skippedInvalidKey += 1;
      continue;
    }
    if (filterKey && key !== filterKey) {
      continue;
    }
    if (isCompositeKitProduct(doc)) {
      skippedCompositeKit += 1;
      continue;
    }

    const quantity = extractNormalizedQuantity(doc);
    const dietaryAttrs = extractDietaryAttributes(doc);
    const normalizedBrandRaw = normalizeBrand(doc.marca);
    const normalizedBrand = normalizedBrandRaw ? normalizeUpperAscii(normalizedBrandRaw) : null;

    const prepared: PreparedSimilarityProduct = {
      id: doc.id,
      product_type_key: key,
      normalized_brand: normalizedBrand,
      normalized_quantity: quantity,
      dietary_attributes: dietaryAttrs,
      attribute_signature: dietaryAttrs.join('|'),
    };

    eligibleProducts += 1;
    const bucket = groupedByKey.get(key);
    if (bucket) {
      bucket.push(prepared);
    } else {
      groupedByKey.set(key, [prepared]);
    }
  }

  const nextEdges: ProductSimilarityEdgeDoc[] = [];
  const nextEdgeIds = new Set<string>();
  let taxonomyNodesWithEdges = 0;
  let sourceProductsWithEdges = 0;
  let feedbackPreservedCount = 0;
  const relationBreakdown = {
    exact_equivalent: 0,
    size_variant: 0,
    attribute_fallback: 0,
  };

  for (const [productTypeKey, group] of groupedByKey.entries()) {
    if (group.length < 2) continue;
    taxonomyNodesWithEdges += 1;

    for (const source of group) {
      const candidates: ProductSimilarityEdgeDoc[] = [];

      for (const target of group) {
        if (target.id === source.id) continue;
        const edgeId = buildSimilarityEdgeDocId(source.id, target.id);
        const preservedFeedback = existingFeedbackByEdgeId.get(edgeId);
        const evaluated = evaluateSimilarityPair(source, target, preservedFeedback);

        candidates.push({
          id: edgeId,
          source_product_id: source.id,
          target_product_id: target.id,
          product_type_key: productTypeKey,
          relation_type: evaluated.relation_type,
          similarity_score: evaluated.similarity_score,
          base_similarity_score: evaluated.base_similarity_score,
          size_ratio: evaluated.size_ratio,
          reason_label: evaluated.reason_label,
          source_attributes: source.dietary_attributes,
          target_attributes: target.dietary_attributes,
          feedback: evaluated.feedback,
          updated_at: nowIso,
        });
      }

      candidates.sort((a, b) => {
        if (b.similarity_score !== a.similarity_score) {
          return b.similarity_score - a.similarity_score;
        }
        const relCmp = relationSortRank(a.relation_type) - relationSortRank(b.relation_type);
        if (relCmp !== 0) return relCmp;
        const aDist = Math.abs(1 - (a.size_ratio ?? 1));
        const bDist = Math.abs(1 - (b.size_ratio ?? 1));
        if (aDist !== bDist) return aDist - bDist;
        return a.target_product_id.localeCompare(b.target_product_id);
      });

      const topEdges = candidates.slice(0, maxEdgesPerSource);
      if (topEdges.length > 0) {
        sourceProductsWithEdges += 1;
      }
      for (const edge of topEdges) {
        if (edge.feedback.accepted > 0 || edge.feedback.rejected > 0) {
          feedbackPreservedCount += 1;
        }
        relationBreakdown[edge.relation_type] += 1;
        nextEdges.push(edge);
        nextEdgeIds.add(edge.id);
      }
    }
  }

  const staleEdgeIds = Array.from(existingEdgeIds).filter((id) => !nextEdgeIds.has(id));

  if (!dryRun) {
    await store.upsertEdgesBatch(nextEdges);
    if (staleEdgeIds.length > 0) {
      await store.deleteEdgesBatch(staleEdgeIds);
    }
  }

  return {
    ok: true,
    dry_run: dryRun,
    total_catalog_scanned: catalogProducts.length,
    eligible_products: eligibleProducts,
    skipped_not_ready: skippedNotReady,
    skipped_invalid_key: skippedInvalidKey,
    skipped_composite_kit: skippedCompositeKit,
    taxonomy_nodes_with_edges: taxonomyNodesWithEdges,
    source_products_with_edges: sourceProductsWithEdges,
    edges_created_or_updated: nextEdges.length,
    edges_deleted_stale: staleEdgeIds.length,
    feedback_preserved_count: feedbackPreservedCount,
    relation_breakdown: relationBreakdown,
    executed_at: nowIso,
  };
}

// =============================================================================
// 5. CONSULTA ENRIQUECIDA PARA O MOBILE (GET /api/products/similar)
// =============================================================================

function resolveProductEan(doc: SimilarityCatalogProduct): string | null {
  const raw = (doc.ean ?? doc.gtin ?? '').replace(/\D/g, '').trim();
  if (raw.length >= 8 && raw.length <= 14) return raw;
  const idDigits = doc.id.replace(/\D/g, '');
  if (idDigits === doc.id && idDigits.length >= 8 && idDigits.length <= 14) {
    return idDigits;
  }
  return null;
}

function resolveProductSku(doc: SimilarityCatalogProduct): string | null {
  if (typeof doc.sku === 'string' && doc.sku.trim().length > 0) return doc.sku.trim();
  const paretoMatch = doc.id.match(/^pareto_[a-z]+_(.+)$/i);
  if (paretoMatch && paretoMatch[1]) return paretoMatch[1];
  return null;
}

function resolveProductImage(doc: SimilarityCatalogProduct): string | null {
  const raw = (doc.image_url ?? doc.imagem_url ?? '').trim();
  return raw.length > 0 ? raw : null;
}

function matchOffersForCatalogProduct(
  product: SimilarityCatalogProduct,
  allOffers: ReadonlyArray<MarketCacheOfferRecord>,
  quantity: NormalizedQuantity | null,
): EnrichedMarketOffer[] {
  const ean = resolveProductEan(product);
  const sku = resolveProductSku(product);

  const byNetwork = new Map<string, EnrichedMarketOffer>();
  for (const offer of allOffers) {
    if (!offer.available) continue;
    const offerGtin = offer.gtin?.replace(/\D/g, '').trim() || null;
    const matchesByGtin = Boolean(ean && offerGtin && ean === offerGtin);
    const matchesByProductId = Boolean(offer.product_id && offer.product_id === product.id);
    const matchesBySku = Boolean(sku && offer.sku && sku === offer.sku.trim());
    const matchesByDocIdSuffix = Boolean(
      sku && offer.id.endsWith(`__sku_${sku}`) && product.id.includes(offer.rede_slug),
    );
    if (!matchesByGtin && !matchesByProductId && !matchesBySku && !matchesByDocIdSuffix) {
      continue;
    }

    const unitCalc = computeUnitPrice(offer.effective_price, quantity);
    const enriched: EnrichedMarketOffer = {
      rede: offer.rede,
      rede_slug: offer.rede_slug,
      effective_price: offer.effective_price,
      regular_price: offer.regular_price,
      discount_percent: offer.discount_percent,
      unit_price: unitCalc?.unit_price ?? null,
      unit_price_label: unitCalc?.unit_price_label ?? null,
      source_url: offer.source_url,
      updated_at: offer.updated_at,
    };

    const existing = byNetwork.get(offer.rede_slug);
    if (!existing || enriched.effective_price < existing.effective_price) {
      byNetwork.set(offer.rede_slug, enriched);
    }
  }

  return Array.from(byNetwork.values()).sort((a, b) => a.effective_price - b.effective_price);
}

/**
 * Consulta `product_similarity_edges` para um `product_id` ou `ean` e retorna os substitutos
 * ordenados por `similarity_score desc`, enriquecidos com metadados limpos e ofertas ativas
 * em `market_price_cache` (incluindo preço unitário R$/kg ou R$/L).
 */
export async function getSimilarProductsForMobile(
  params: {
    productId?: string | null;
    ean?: string | null;
    limit?: number;
  },
  deps?: { store?: ProductSimilarityGraphStore },
): Promise<GetSimilarProductsResult | null> {
  const store = deps?.store ?? new FirestoreProductSimilarityGraphStore();
  const limit = Math.max(
    1,
    Math.min(MAX_SIMILAR_PRODUCTS_LIMIT, Math.floor(params.limit ?? DEFAULT_SIMILAR_PRODUCTS_LIMIT)),
  );

  let sourceDoc: SimilarityCatalogProduct | null = null;
  if (params.productId && params.productId.trim().length > 0) {
    sourceDoc = await store.getCatalogProductById(params.productId.trim());
  }
  if (!sourceDoc && params.ean && params.ean.trim().length > 0) {
    sourceDoc = await store.findCatalogProductByEan(params.ean.trim());
  }
  if (!sourceDoc) {
    return null;
  }

  const edges = await store.listEdgesForSource(sourceDoc.id, limit);
  const targetIds = edges.map((e) => e.target_product_id);
  const targetsById = await store.getCatalogProductsByIds(targetIds);

  const gtins: string[] = [];
  const skus: string[] = [];
  for (const target of targetsById.values()) {
    const ean = resolveProductEan(target);
    if (ean) gtins.push(ean);
    const sku = resolveProductSku(target);
    if (sku) skus.push(sku);
  }

  const sourceKey = (sourceDoc.product_type_key ?? '').trim().toLowerCase();
  const rawOffers =
    targetsById.size > 0
      ? await store.listMarketOffersForProducts({
          gtins,
          skus,
          productTypeKey: sourceKey || null,
        })
      : [];

  const items: SimilarProductResponseItem[] = [];
  for (const edge of edges) {
    const targetDoc = targetsById.get(edge.target_product_id);
    if (!targetDoc) continue;
    if (
      targetDoc.catalog_status === 'out_of_scope' ||
      targetDoc.catalog_status === 'pending' ||
      targetDoc.excluded_from_supermarket === true ||
      isCompositeKitProduct(targetDoc)
    ) {
      continue;
    }
    // Segurança extra: nunca retornar substituto fora do mesmo product_type_key
    const targetKey = (targetDoc.product_type_key ?? '').trim().toLowerCase();
    if (sourceKey && targetKey && targetKey !== sourceKey) continue;

    const targetQty = extractNormalizedQuantity(targetDoc);
    const targetAttrs = extractDietaryAttributes(targetDoc);
    const offers = matchOffersForCatalogProduct(targetDoc, rawOffers, targetQty);
    const fallbackOfferImg = rawOffers.find(
      (o) => o.image_url && ((o.gtin && o.gtin === resolveProductEan(targetDoc)) || o.product_id === targetDoc.id),
    )?.image_url;

    items.push({
      target_product_id: targetDoc.id,
      ean: resolveProductEan(targetDoc),
      clean_display_name:
        resolveCatalogDisplayName(targetDoc as unknown as Record<string, unknown>) ||
        targetDoc.nome ||
        targetDoc.descricao ||
        targetDoc.id,
      marca: normalizeBrand(targetDoc.marca),
      image_url: resolveProductImage(targetDoc) ?? fallbackOfferImg ?? null,
      product_type_key: targetKey || edge.product_type_key,
      normalized_quantity: targetQty,
      dietary_attributes: targetAttrs,
      size_ratio: edge.size_ratio,
      relation_type: edge.relation_type,
      similarity_score: edge.similarity_score,
      reason_label: edge.reason_label,
      feedback: edge.feedback,
      best_offer: offers[0] ?? null,
      offers,
    });
  }

  return {
    source_product: {
      id: sourceDoc.id,
      ean: resolveProductEan(sourceDoc),
      clean_display_name:
        resolveCatalogDisplayName(sourceDoc as unknown as Record<string, unknown>) ||
        sourceDoc.nome ||
        sourceDoc.descricao ||
        sourceDoc.id,
      marca: normalizeBrand(sourceDoc.marca),
      image_url: resolveProductImage(sourceDoc),
      product_type_key: sourceKey,
      normalized_quantity: extractNormalizedQuantity(sourceDoc),
      dietary_attributes: extractDietaryAttributes(sourceDoc),
    },
    limit,
    total_returned: items.length,
    items,
  };
}

// =============================================================================
// 6. TELEMETRIA DE APRENDIZADO (similar_accepted / similar_rejected)
// =============================================================================

/**
 * Incrementa `feedback.accepted` ou `feedback.rejected` na aresta correspondente em
 * `product_similarity_edges` e recalcula suavemente `similarity_score`, sem jamais
 * modificar ou sobrescrever `global_products_catalog`.
 */
export async function recordSimilarityEdgeFeedback(
  params: {
    sourceProductId: string;
    targetProductId: string;
    action: 'accepted' | 'rejected';
    nowIso?: string;
  },
  deps?: { store?: ProductSimilarityGraphStore },
): Promise<RecordSimilarityFeedbackResult> {
  const store = deps?.store ?? new FirestoreProductSimilarityGraphStore();
  const sourceId = params.sourceProductId.trim();
  const targetId = params.targetProductId.trim();
  const edgeId = buildSimilarityEdgeDocId(sourceId, targetId);
  const nowIso = params.nowIso ?? new Date().toISOString();

  const existing = await store.getEdge(edgeId);
  if (!existing) {
    return {
      ok: true,
      edge_id: edgeId,
      source_product_id: sourceId,
      target_product_id: targetId,
      action: params.action,
      found_existing_edge: false,
      feedback: {
        accepted: params.action === 'accepted' ? 1 : 0,
        rejected: params.action === 'rejected' ? 1 : 0,
      },
      similarity_score: null,
      updated_at: nowIso,
    };
  }

  const nextFeedback: SimilarityEdgeFeedback = {
    accepted: existing.feedback.accepted + (params.action === 'accepted' ? 1 : 0),
    rejected: existing.feedback.rejected + (params.action === 'rejected' ? 1 : 0),
  };

  const nextScore = applyFeedbackToSimilarityScore(
    existing.base_similarity_score,
    existing.relation_type,
    nextFeedback,
  );

  await store.updateEdgeFeedback(edgeId, {
    feedback: nextFeedback,
    similarity_score: nextScore,
    updated_at: nowIso,
  });

  return {
    ok: true,
    edge_id: edgeId,
    source_product_id: sourceId,
    target_product_id: targetId,
    action: params.action,
    found_existing_edge: true,
    feedback: nextFeedback,
    similarity_score: nextScore,
    updated_at: nowIso,
  };
}
