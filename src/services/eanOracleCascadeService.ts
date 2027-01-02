import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { areDescriptionsFamilyCompatible } from '../engines/canonicalTaxonomy.ts';
import {
  evaluateSupermarketScopeGate,
  isMultiProductBundle,
} from '../engines/catalogQualityGates.ts';
import {
  detectMisclassifiedPerWeightSku,
  isSkuWeighableOrBulk,
  normalizeBrand,
} from '../engines/catalogSanitization.ts';
import {
  resolveConceptualPriceBasis,
  stripDiacritics,
  validateGs1Gtin,
} from '../engines/ingestion.ts';
import { expandFiscalReceiptText } from '../engines/skuPlausibility.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import { serializeCanonicalGlobalCatalogPatch } from '../engines/globalCatalogSchema.ts';
import { normalizeRetailSearchQueryAscii } from './catalogCommercialEnricher.ts';
import { buildCleanBrowserHeaders } from './retailHttpClient.ts';
import {
  assertAllowedRetailerEndpointUrl,
  GLOBAL_PRODUCTS_CATALOG_COLLECTION,
  type FetchLike,
} from './storeCategoryTreeService.ts';
import {
  PRODUCT_TAXONOMY_COLLECTION,
  type ProductTaxonomyNodeDoc,
} from './taxonomyCommercialEnricher.ts';

/**
 * Redes auxiliares exclusivas de bastidores para recuperação determinística de EAN.
 * NUNCA entram em `store_offers`, `market_price_cache`, `supermarket_depara` ou `store_ean_index`.
 */
export const EAN_ORACLE_CASCADE_ORDER = [
  'angeloni',
  'supermuffato',
  'gigaatacado',
] as const;

export type EanOracleProviderId = (typeof EAN_ORACLE_CASCADE_ORDER)[number];

export interface EanOracleProviderSpec {
  id: EanOracleProviderId;
  label: string;
  searchBaseUrl: string;
  origin: string;
  referer: string;
}

export const EAN_ORACLE_PROVIDERS: ReadonlyArray<EanOracleProviderSpec> = [
  {
    id: 'angeloni',
    label: 'Angeloni (VTEX)',
    searchBaseUrl: 'https://www.angeloni.com.br/super/api/catalog_system/pub/products/search',
    origin: 'https://www.angeloni.com.br',
    referer: 'https://www.angeloni.com.br/super/',
  },
  {
    id: 'supermuffato',
    label: 'Super Muffato (VTEX)',
    searchBaseUrl: 'https://www.supermuffato.com.br/api/catalog_system/pub/products/search',
    origin: 'https://www.supermuffato.com.br',
    referer: 'https://www.supermuffato.com.br/',
  },
  {
    id: 'gigaatacado',
    label: 'Giga Atacado (VTEX)',
    searchBaseUrl: 'https://www.gigaatacado.com.br/api/catalog_system/pub/products/search',
    origin: 'https://www.gigaatacado.com.br',
    referer: 'https://www.gigaatacado.com.br/',
  },
];

/**
 * Allowlist SSRF isolada para os 3 hosts auxiliares do Oráculo de EAN.
 * Mantida fora de `ALLOWED_RETAILER_HOSTS` para impedir vazamento nas rotas de cotação SP.
 */
export const ALLOWED_EAN_ORACLE_HOSTS: ReadonlySet<string> = new Set<string>([
  'www.angeloni.com.br',
  'angeloni.com.br',
  'www.supermuffato.com.br',
  'supermuffato.com.br',
  'www.gigaatacado.com.br',
  'gigaatacado.com.br',
]);

export const EAN_ORACLE_MEASURE_TOLERANCE_RATIO = 0.05; // ±5% máximo
export const DEFAULT_EAN_ORACLE_TIMEOUT_MS = 8_000;
export const DEFAULT_EAN_ORACLE_BATCH_LIMIT = 40;
export const MAX_EAN_ORACLE_BATCH_LIMIT = 200;
export const DEFAULT_EAN_ORACLE_CONCURRENCY = 2;
export const MAX_EAN_ORACLE_CONCURRENCY = 4;
export const EAN_ORACLE_STATUS_COLLECTION = 'config';
export const EAN_ORACLE_STATUS_DOC_ID = 'ean_oracle_cascade_status';

export type OracleBaseMeasureUnit = 'g' | 'ml' | 'un';

export interface OracleNormalizedMeasure {
  /** Valor total normalizado na unidade base (`g`, `ml` ou `un`) */
  valueBase: number;
  baseUnit: OracleBaseMeasureUnit;
  /** Quantidade de unidades no multipack (1 quando unitário) */
  packUnits: number;
  /** Medida individual por unidade quando multipack, ou igual a `valueBase` */
  unitValueBase: number;
  rawLabel: string;
}

export interface OracleCriticalModifiers {
  zero: boolean;
  diet: boolean;
  light: boolean;
  sem_lactose: boolean;
  desnatado: boolean;
  semidesnatado: boolean;
  integral: boolean;
  descafeinado: boolean;
  sem_acucar: boolean;
  sem_gluten: boolean;
  sem_alcool: boolean;
}

export type CriticalModifierKey = keyof OracleCriticalModifiers;

export interface EanOracleVtexCandidate {
  provider: EanOracleProviderId;
  ean: string;
  productId: string | null;
  skuId: string | null;
  productName: string;
  skuName: string | null;
  brand: string | null;
  categories: string[];
  measurementUnit: string | null;
  unitMultiplier: number | null;
}

export type EanOracleGateRejectionCode =
  | 'already_has_valid_ean'
  | 'manual_override_locked'
  | 'out_of_scope_or_bundle'
  | 'weighable_or_hortifruti_blocked'
  | 'missing_identifiable_brand'
  | 'missing_identifiable_measure'
  | 'candidate_weighable_or_invalid_ean'
  | 'brand_mismatch'
  | 'measure_out_of_tolerance'
  | 'critical_modifier_asymmetry'
  | 'semantic_product_mismatch'
  | 'duplicate_ean_collision';

export interface OracleEligibilityCheckResult {
  eligible: boolean;
  rejectionCode: EanOracleGateRejectionCode | null;
  reason: string | null;
  resolvedBrand: string | null;
  brandIsFallback: boolean;
  brandDistinctiveTokens: string[];
  descriptionAllTokens: string[];
  descriptionAsciiCompact: string;
  resolvedMeasure: OracleNormalizedMeasure | null;
  displayDescription: string;
  expandedDescription: string;
}

export interface EanOracleSkippedBreakdown {
  skipped_per_weight: number;
  skipped_hortifruti: number;
  skipped_no_measure: number;
  skipped_no_brand: number;
  skipped_out_of_scope: number;
}

export interface OracleCandidateGateEvaluation {
  accepted: boolean;
  rejectionCode: EanOracleGateRejectionCode | null;
  reason: string | null;
  measureDiffRatio: number | null;
  asymmetricModifiers: CriticalModifierKey[];
}

export interface EanOracleProviderTelemetry {
  requests: number;
  http_403_429: number;
  timeouts: number;
  http_other_errors: number;
  candidates_returned: number;
}

export type EanOracleProviderTelemetryMap = Record<
  EanOracleProviderId,
  EanOracleProviderTelemetry
>;

export interface EanOracleSingleLookupResult {
  catalogId: string;
  status:
    | 'enriched'
    | 'collision_flagged_to_curation'
    | 'skipped_ineligible'
    | 'unmatched'
    | 'error';
  ean: string | null;
  provider: EanOracleProviderId | null;
  matchedProductName: string | null;
  matchedBrand: string | null;
  collidedWithCatalogId: string | null;
  rejectionCode: EanOracleGateRejectionCode | null;
  reason: string | null;
  providersQueried: EanOracleProviderId[];
  queriesExecuted: string[];
  providerTelemetry?: EanOracleProviderTelemetryMap;
  rejectionCounts?: Partial<Record<EanOracleGateRejectionCode, number>>;
}

export interface EanOracleBatchSummary {
  ok: true;
  started_at: string;
  finished_at: string;
  scanned_catalog_docs: number;
  missing_ean_candidates: number;
  eligible_missing_ean: number;
  processed_in_batch: number;
  skipped_ineligible: number;
  skipped_breakdown: EanOracleSkippedBreakdown;
  enriched_count: number;
  enriched_by_provider: Record<EanOracleProviderId, number>;
  collisions_flagged_to_curation: number;
  unmatched_count: number;
  error_count: number;
  provider_telemetry: EanOracleProviderTelemetryMap;
  rejection_counts: Partial<Record<EanOracleGateRejectionCode, number>>;
  next_offset: number;
  remaining_missing_ean: number;
  outcomes: EanOracleSingleLookupResult[];
}

export interface EanOracleStore {
  listCatalogDocs(limit?: number): Promise<Array<Record<string, unknown> & { id: string }>>;
  getCatalogDoc(docId: string): Promise<(Record<string, unknown> & { id: string }) | null>;
  findExistingCatalogOwnerByEan(
    ean: string,
    excludeDocId?: string,
  ): Promise<string | null>;
  patchCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void>;
  listTaxonomyDocs(limit?: number): Promise<ProductTaxonomyNodeDoc[]>;
  saveBatchStatus?(status: Record<string, unknown>): Promise<void>;
  getBatchStatus?(): Promise<Record<string, unknown> | null>;
}

export interface EanOracleCascadeDeps {
  store?: EanOracleStore;
  fetchFn?: FetchLike;
  nowFn?: () => Date;
  concurrency?: number;
  jitterMs?: number;
  timeoutMs?: number;
}

const HORTIFRUTI_TOKENS = new Set<string>([
  'hortifruti',
  'frutas',
  'fruta',
  'legumes',
  'legume',
  'verduras',
  'verdura',
  'folhosos',
  'folhoso',
  'hortalicas',
  'raizes e tuberculos',
  'temperos frescos',
  'ervas frescas',
]);

const GENERIC_NON_BRAND_WORDS = new Set<string>([
  'sem marca',
  'generico',
  'granel',
  'a granel',
  'diversos',
  'outros',
  'hortifruti',
  'padaria',
  'acougue',
  'peixaria',
  'rotisserie',
  'frios',
  'fatiado',
  'fatiados',
  'bandeja',
  'kg',
  'un',
  'produto',
  'marca propria',
  'desconhecida',
  'nao informada',
  'n/a',
  'null',
  'none',
]);

const BRAND_CORPORATE_STOPWORDS = new Set<string>([
  'ltda',
  'sa',
  's/a',
  's.a',
  's.a.',
  'industria',
  'ind',
  'comercio',
  'com',
  'alimentos',
  'bebidas',
  'laticinios',
  'brasil',
  'br',
  'do',
  'da',
  'de',
  'dos',
  'das',
  'e',
  'cia',
  'grupo',
]);

const PRODUCT_TOKEN_STOPWORDS = new Set<string>([
  'de',
  'da',
  'do',
  'das',
  'dos',
  'com',
  'sem',
  'para',
  'por',
  'em',
  'no',
  'na',
  'e',
  'o',
  'a',
  'os',
  'as',
  'un',
  'und',
  'unid',
  'unidade',
  'unidades',
  'pct',
  'pacote',
  'cx',
  'caixa',
  'emb',
  'embalagem',
  'pote',
  'garrafa',
  'gf',
  'lata',
  'frasco',
  'sache',
  'refil',
  'tp',
  'tetra',
  'pak',
  'pet',
  'vidro',
  'plastico',
  'ml',
  'l',
  'lt',
  'litro',
  'litros',
  'g',
  'gr',
  'gramas',
  'kg',
  'quilo',
  'quilos',
]);

const GENERIC_GROCERY_DESCRIPTOR_TOKENS = new Set<string>([
  'tradicional',
  'original',
  'classico',
  'classica',
  'especial',
  'selecao',
  'premium',
  'gourmet',
  'artesanal',
  'extra',
  'virgem',
  'extravirgem',
  'puro',
  'pura',
  'natural',
  'fresco',
  'fresca',
  'integral',
  'desnatado',
  'desnatada',
  'semidesnatado',
  'semidesnatada',
  'zero',
  'diet',
  'light',
  'lacfree',
  'lactose',
  'gluten',
  'acucar',
  'adicao',
  'descafeinado',
  'descafeinada',
  'decaf',
  'forte',
  'extrafino',
  'suave',
  'intenso',
  'torrado',
  'torrada',
  'moido',
  'moida',
  'soluvel',
  'instantaneo',
  'instantanea',
  'liquido',
  'liquida',
  'cremoso',
  'cremosa',
  'creme',
  'po',
  'grao',
  'graos',
  'branco',
  'branca',
  'preto',
  'preta',
  'vermelho',
  'vermelha',
  'amarelo',
  'amarela',
  'verde',
  'roxo',
  'rosa',
  'dourado',
  'claro',
  'clara',
  'escuro',
  'escura',
  'tipo',
  'sabor',
  'aroma',
  'morango',
  'chocolate',
  'baunilha',
  'limao',
  'laranja',
  'uva',
  'maca',
  'pessego',
  'maracuja',
  'abacaxi',
  'coco',
  'framboesa',
  'mel',
  'aveia',
  'salgado',
  'salgada',
  'doce',
  'picante',
  'defumado',
  'defumada',
  'assado',
  'assada',
  'cozido',
  'cozida',
  'ralado',
  'ralada',
  'fatiado',
  'fatiada',
  'picado',
  'picada',
  'inteiro',
  'inteira',
  'metades',
  'file',
  'resfriado',
  'resfriada',
  'congelado',
  'congelada',
  'pasteurizado',
  'pasteurizada',
  'esterilizado',
  'uht',
  'longa',
  'vida',
  'organico',
  'organica',
  'vegano',
  'vegana',
  'vegetal',
  'mineral',
  'gas',
  'comum',
  'neutro',
  'neutra',
  'infantil',
  'adulto',
  'grande',
  'pequeno',
  'pequena',
  'medio',
  'media',
  'longo',
  'curto',
  'fino',
  'fina',
  'grosso',
  'grossa',
  'vacuo',
  'almofada',
  'parboilizado',
  'polido',
  'agulhinha',
  'carioca',
  'prata',
  'nanica',
  'tahiti',
  'dupla',
  'tripla',
  'simples',
  'macia',
  'floral',
  'lavanda',
  'leve',
  'pague',
  'gratis',
  'oferta',
  'economico',
  'familiar',
  'mini',
  'mega',
  'super',
  'hiper',
  'ultra',
  'max',
  'plus',
  'caseiro',
  'caseira',
  'italiano',
  'italiana',
  'frances',
  'francesa',
  'portugues',
  'portuguesa',
  'mineiro',
  'mineira',
  'gaucho',
  'gaucha',
  'bandeja',
  'bisnaga',
  'spray',
  'aerosol',
  'tablete',
  'barra',
  'rolos',
  'folha',
  'folhas',
  'cafe',
  'arroz',
  'feijao',
  'leite',
  'azeite',
  'oliva',
  'oleo',
  'sal',
  'farinha',
  'macarrao',
  'massa',
  'molho',
  'extrato',
  'polpa',
  'queijo',
  'requeijao',
  'manteiga',
  'margarina',
  'iogurte',
  'bebida',
  'lactea',
  'suco',
  'nectar',
  'agua',
  'refrigerante',
  'cerveja',
  'vinho',
  'biscoito',
  'bolacha',
  'pao',
  'torrada',
  'sabao',
  'detergente',
  'amaciante',
  'desinfetante',
  'alvejante',
  'sanitaria',
  'shampoo',
  'condicionador',
  'sabonete',
  'dental',
  'papel',
  'higienico',
  'toalha',
  'guardanapo',
  'esponja',
  'saco',
  'lixo',
  'ovo',
  'ovos',
  'frango',
  'carne',
  'peixe',
  'presunto',
  'linguica',
  'salsicha',
  'mortadela',
  'achocolatado',
  'cereal',
  'granola',
  'geleia',
  'vinagre',
  'maionese',
  'ketchup',
  'mostarda',
  'atum',
  'sardinha',
  'milho',
  'ervilha',
  'palmito',
  'azeitona',
  'cha',
  'mate',
  'energetico',
  'isotonico',
  'sorvete',
  'bala',
  'pipoca',
  'salgadinho',
  'batata',
  'tomate',
  'cebola',
  'alho',
  'trigo',
  'soja',
  'girassol',
  'canola',
  'puro',
  'malte',
  'pilsen',
  'lager',
  'ipa',
  'weiss',
  'seco',
  'tinto',
  'cabernet',
  'merlot',
  'chardonnay',
  'sauvignon',
  'malbec',
  'syrah',
  'carmenere',
  'pinot',
  'noir',
  'alcool',
  'unidade',
  'unidades',
]);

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

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizeEanCollisionKey(rawEan: string): string {
  return rawEan.replace(/\D+/g, '').replace(/^0+/, '');
}

/**
 * Extrai GTIN/EAN GS1 válido de 8..14 dígitos rejeitando códigos internos de balança (`2...` pesáveis).
 */
export function extractValidIndustrializedGtin(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const digits = String(raw).trim().replace(/\D+/g, '');
  if (digits.length < 8 || digits.length > 14) return null;
  // Códigos in-store de peso variável iniciados por 20..29 com 13 dígitos não são GTINs industriais globais
  if (digits.length === 13 && /^2[0-9]/.test(digits)) {
    return null;
  }
  return validateGs1Gtin(digits).gtin_valido;
}

function normalizeAsciiLower(text: string): string {
  return stripDiacritics(text)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeBrandKey(rawBrand: string | null | undefined): {
  display: string;
  canonicalKey: string;
  tokens: string[];
} | null {
  if (!rawBrand || typeof rawBrand !== 'string') return null;
  const cleaned = (normalizeBrand(rawBrand) ?? rawBrand).trim();
  if (!cleaned) return null;

  const ascii = normalizeAsciiLower(cleaned)
    .replace(/['"`´]/g, '')
    .replace(/[^a-z0-9\s&-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!ascii || ascii.length < 2 || GENERIC_NON_BRAND_WORDS.has(ascii)) {
    return null;
  }

  const rawTokens = ascii
    .split(/[\s-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const filteredTokens = rawTokens.filter((t) => !BRAND_CORPORATE_STOPWORDS.has(t));
  const effectiveTokens = filteredTokens.length > 0 ? filteredTokens : rawTokens;
  const canonicalKey = effectiveTokens.join('');

  if (!canonicalKey || canonicalKey.length < 2 || /^\d+$/.test(canonicalKey)) {
    return null;
  }

  return {
    display: cleaned,
    canonicalKey,
    tokens: effectiveTokens,
  };
}

function toBaseMeasure(
  rawNumber: number,
  rawUnit: string,
): { valueBase: number; baseUnit: OracleBaseMeasureUnit } | null {
  if (!Number.isFinite(rawNumber) || rawNumber <= 0) return null;
  const u = rawUnit.toLowerCase();

  if (u === 'kg' || u === 'quilo' || u === 'quilos') {
    return { valueBase: Math.round(rawNumber * 1000 * 100) / 100, baseUnit: 'g' };
  }
  if (u === 'g' || u === 'gr' || u === 'grs' || u === 'grama' || u === 'gramas') {
    return { valueBase: Math.round(rawNumber * 100) / 100, baseUnit: 'g' };
  }
  if (u === 'mg') {
    return { valueBase: Math.round((rawNumber / 1000) * 10000) / 10000, baseUnit: 'g' };
  }
  if (u === 'l' || u === 'lt' || u === 'lts' || u === 'litro' || u === 'litros') {
    return { valueBase: Math.round(rawNumber * 1000 * 100) / 100, baseUnit: 'ml' };
  }
  if (u === 'ml' || u === 'mls') {
    return { valueBase: Math.round(rawNumber * 100) / 100, baseUnit: 'ml' };
  }
  if (
    u === 'un' ||
    u === 'und' ||
    u === 'unid' ||
    u === 'unidades' ||
    u === 'rolo' ||
    u === 'rolos' ||
    u === 'rl' ||
    u === 'rls' ||
    u === 'caps' ||
    u === 'capsula' ||
    u === 'capsulas' ||
    u === 'sache' ||
    u === 'saches' ||
    u === 'sachet' ||
    u === 'sachets' ||
    u === 'fls' ||
    u === 'folhas' ||
    u === 'ovos' ||
    u === 'comp' ||
    u === 'comprimidos' ||
    u === 'tablete' ||
    u === 'tabletes' ||
    u === 'dose' ||
    u === 'doses'
  ) {
    return { valueBase: Math.round(rawNumber * 100) / 100, baseUnit: 'un' };
  }

  return null;
}

const GENERIC_SINGLE_COUNT_UNITS = new Set<string>(['un', 'und', 'unid', 'unidade', 'unidades']);

/**
 * Fallback estruturado de medida para candidatos VTEX cujo título (`productName + skuName`)
 * omite peso/volume/contagem, usando `measurementUnit` + `unitMultiplier` estruturados.
 * Ignora `kg` (pesável bloqueado na Trava a) e o padrão genérico VTEX `un` com multiplicador 1.
 */
export function extractMeasureFromVtexCandidateMetadata(
  measurementUnit: string | null | undefined,
  unitMultiplier: number | null | undefined,
): OracleNormalizedMeasure | null {
  const rawUnit = typeof measurementUnit === 'string' ? measurementUnit.trim().toLowerCase() : '';
  if (!rawUnit || rawUnit === 'kg' || rawUnit === 'quilo' || rawUnit === 'quilos') {
    return null;
  }
  if (typeof unitMultiplier !== 'number' || !Number.isFinite(unitMultiplier) || unitMultiplier <= 0) {
    return null;
  }
  if (GENERIC_SINGLE_COUNT_UNITS.has(rawUnit) && unitMultiplier <= 1) {
    return null;
  }
  const base = toBaseMeasure(unitMultiplier, rawUnit);
  if (!base || base.valueBase <= 0) return null;
  const formattedMultiplier = Number.isInteger(unitMultiplier)
    ? String(unitMultiplier)
    : String(Math.round(unitMultiplier * 1000) / 1000);
  return {
    valueBase: base.valueBase,
    baseUnit: base.baseUnit,
    packUnits: 1,
    unitValueBase: base.valueBase,
    rawLabel: `${formattedMultiplier}${rawUnit}`,
  };
}

/**
 * Extrai o peso/volume/contagem líquida de embalagem industrializada normalizada em `g`, `ml` ou `un`.
 * Suporta formatos compostos (`6x350ml`, `12 x 200 g`, `500g`, `1,5L`, `c/ 16 un`, inclusive colados em texto NFC-e).
 */
export function extractOracleNormalizedMeasure(
  texts: ReadonlyArray<string | null | undefined>,
): OracleNormalizedMeasure | null {
  for (const rawText of texts) {
    if (!rawText || typeof rawText !== 'string') continue;
    const ascii = normalizeAsciiLower(rawText);
    if (!ascii) continue;

    // 1) Multipack explícito: "6x350ml", "12 x 200 g", "pack 6 x 310ml"
    const multiMatch = ascii.match(
      /\b(\d{1,3})\s*x\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gr|grs|gramas?|mg|l|lt|lts|litros?|ml|mls)\b/i,
    );
    if (multiMatch) {
      const packUnits = Number.parseInt(multiMatch[1]!, 10);
      const unitRaw = Number.parseFloat(multiMatch[2]!.replace(',', '.'));
      const base = toBaseMeasure(unitRaw, multiMatch[3]!);
      if (base && packUnits >= 1 && packUnits <= 200) {
        return {
          valueBase: Math.round(packUnits * base.valueBase * 100) / 100,
          baseUnit: base.baseUnit,
          packUnits,
          unitValueBase: base.valueBase,
          rawLabel: multiMatch[0].trim(),
        };
      }
    }

    // 2) Peso ou volume líquido direto: "500g", "1,5l", "250 ml", "1kg" (e fallback colado "PILAO500G")
    const spacedMassVolMatches = Array.from(
      ascii.matchAll(
        /(?:^|[\s(/-])(\d+(?:[.,]\d+)?)\s*(kg|quilos?|g|gr|grs|gramas?|mg|l|lt|lts|litros?|ml|mls)\b/gi,
      ),
    );
    const gluedMassVolMatches =
      spacedMassVolMatches.length > 0
        ? spacedMassVolMatches
        : Array.from(
            ascii.matchAll(
              /(?<=[a-z])(\d+(?:[.,]\d+)?)\s*(kg|quilos?|g|gr|grs|gramas?|mg|l|lt|lts|litros?|ml|mls)\b/gi,
            ),
          );

    if (gluedMassVolMatches.length > 0) {
      for (let i = gluedMassVolMatches.length - 1; i >= 0; i -= 1) {
        const m = gluedMassVolMatches[i]!;
        const num = Number.parseFloat(m[1]!.replace(',', '.'));
        const base = toBaseMeasure(num, m[2]!);
        if (base && base.valueBase > 0) {
          const packCountMatch = ascii.match(
            /\b(?:pack|fardo|cx|caixa)\s*(?:c\/|com)?\s*(\d{2,3}|\d)\s*(?:un|und|unid|latas|garrafas)?\b/i,
          );
          const packUnits = packCountMatch
            ? Math.max(1, Number.parseInt(packCountMatch[1]!, 10))
            : 1;
          return {
            valueBase:
              packUnits > 1
                ? Math.round(base.valueBase * packUnits * 100) / 100
                : base.valueBase,
            baseUnit: base.baseUnit,
            packUnits,
            unitValueBase: base.valueBase,
            rawLabel: `${m[1]}${m[2]}`.trim(),
          };
        }
      }
    }

    // 3) Contagem de embalagem fechada por unidades: "c/ 16", "12 un", "16 rolos", "30 ovos", "10 capsulas"
    const countMatch =
      ascii.match(
        /\b(?:c\/|com)\s*(\d{1,4})\s*(un|und|unid|unidades|rolos?|rl|rls|caps|capsulas?|saches?|sachets?|fls|folhas|ovos|comp|comprimidos|tabletes?|doses?)?\b/i,
      ) ??
      ascii.match(
        /\b(\d{1,4})\s*(un|und|unid|unidades|rolos?|rl|rls|caps|capsulas?|saches?|sachets?|fls|folhas|ovos|comp|comprimidos|tabletes?|doses?)\b/i,
      );
    if (countMatch) {
      const countVal = Number.parseInt(countMatch[1]!, 10);
      if (Number.isFinite(countVal) && countVal >= 1 && countVal <= 5000) {
        return {
          valueBase: countVal,
          baseUnit: 'un',
          packUnits: 1,
          unitValueBase: countVal,
          rawLabel: countMatch[0].trim(),
        };
      }
    }
  }

  return null;
}

/**
 * Extrai o vetor booleano simétrico de todos os modificadores críticos nutricionais/funcionais.
 */
export function extractOracleCriticalModifiers(rawText: string): OracleCriticalModifiers {
  const ascii = ` ${normalizeAsciiLower(rawText).replace(/[,.;:!?()[\]]+/g, ' ')} `;

  const semLactose =
    /\b(?:sem|s\/|zero|0)\s*lactose\b/.test(ascii) ||
    /\b(?:lacfree|lac\s+free|nolac|no\s+lac)\b/.test(ascii);

  const semGluten =
    /\b(?:sem|s\/|zero|0)\s*gluten\b/.test(ascii) ||
    /\bgluten\s*free\b/.test(ascii);

  const semAlcool =
    /\b(?:sem|s\/|zero|0)\s*alcool\b/.test(ascii) ||
    /\b0[.,]0\s*%\b/.test(ascii) ||
    /\balcohol\s*free\b/.test(ascii);

  // Remove ocorrências compostas onde "zero" qualifica exclusivamente lactose, glúten ou álcool
  const asciiWithoutCompoundZero = ascii
    .replace(/\bzero\s+lactose\b/g, ' ')
    .replace(/\bzero\s+gluten\b/g, ' ')
    .replace(/\bzero\s+alcool\b/g, ' ');

  const zero = /\bzero\b/.test(asciiWithoutCompoundZero);
  const diet = /\bdiet\b/.test(ascii);
  const light = /\blight\b/.test(ascii);

  const semidesnatado = /\bsemi[\s-]*desnatad[oa]s?\b/.test(ascii);
  const asciiWithoutSemi = ascii.replace(/\bsemi[\s-]*desnatad[oa]s?\b/g, ' ');
  const desnatado = /\bdesnatad[oa]s?\b/.test(asciiWithoutSemi);

  const integral = /\bintegra(?:l|is)\b/.test(ascii);
  const descafeinado = /\b(?:descafeinad[oa]s?|decaf)\b/.test(ascii);

  const semAcucar =
    /\b(?:sem|s\/)\s*(?:adicao\s+de\s+)?acucar(?:es)?\b/.test(ascii) ||
    /\bsugar\s*free\b/.test(ascii) ||
    /\bno\s*sugar\b/.test(ascii);

  return {
    zero,
    diet,
    light,
    sem_lactose: semLactose,
    desnatado,
    semidesnatado,
    integral,
    descafeinado,
    sem_acucar: semAcucar,
    sem_gluten: semGluten,
    sem_alcool: semAlcool,
  };
}

/**
 * TRAVA (c) — Simetria estrita de modificadores críticos entre o SKU do catálogo e o candidato do Oráculo.
 */
export function evaluateOracleCriticalModifierSymmetry(
  targetText: string,
  candidateText: string,
): { symmetric: boolean; asymmetricModifiers: CriticalModifierKey[] } {
  const targetMods = extractOracleCriticalModifiers(targetText);
  const candidateMods = extractOracleCriticalModifiers(candidateText);

  const keys = Object.keys(targetMods) as CriticalModifierKey[];
  const asymmetricModifiers: CriticalModifierKey[] = [];

  for (const key of keys) {
    if (targetMods[key] !== candidateMods[key]) {
      asymmetricModifiers.push(key);
    }
  }

  return {
    symmetric: asymmetricModifiers.length === 0,
    asymmetricModifiers,
  };
}

function isHortifrutiContext(params: {
  categoriaMacro: string;
  subcategoria: string;
  productTypeKey: string;
  categories?: ReadonlyArray<string>;
}): boolean {
  const macroNorm = normalizeAsciiLower(params.categoriaMacro);
  const subNorm = normalizeAsciiLower(params.subcategoria);
  const ptkNorm = normalizeAsciiLower(params.productTypeKey);

  if (
    HORTIFRUTI_TOKENS.has(macroNorm) ||
    HORTIFRUTI_TOKENS.has(subNorm) ||
    macroNorm.includes('hortifruti') ||
    subNorm.includes('hortifruti') ||
    ptkNorm.startsWith('hortifruti__') ||
    ptkNorm.startsWith('frutas__') ||
    ptkNorm.startsWith('legumes__') ||
    ptkNorm.startsWith('verduras__') ||
    ptkNorm.startsWith('folhosos__')
  ) {
    return true;
  }

  if (params.categories) {
    for (const cat of params.categories) {
      const catNorm = normalizeAsciiLower(cat);
      if (
        catNorm.includes('hortifruti') ||
        /\b(?:frutas\s+frescas|legumes\s+frescos|verduras\s+frescas)\b/.test(catNorm)
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Extrai a marca estruturada (`brand`/`marca`/`fabricante`) ou, quando vazia, faz fallback
 * identificando tokens distintivos de marca/fabricante na `description`/`canonical_name`
 * normalizada em ASCII (excluindo stopwords, medidas, taxonomia e adjetivos genéricos).
 */
export function extractOracleBrandOrDistinctiveFallback(params: {
  doc: Record<string, unknown>;
  taxonomyNode?: ProductTaxonomyNodeDoc | null;
  candidateTexts: ReadonlyArray<string | null | undefined>;
}): {
  brandDisplay: string;
  isFallback: boolean;
  distinctiveTokens: string[];
  allDescriptionTokens: string[];
  descriptionAsciiCompact: string;
} | null {
  const rawBrandField = readStr(params.doc, ['brand', 'marca', 'fabricante']);
  const structuredBrand = normalizeBrandKey(rawBrandField);
  if (structuredBrand) {
    return {
      brandDisplay: structuredBrand.display,
      isFallback: false,
      distinctiveTokens: structuredBrand.tokens,
      allDescriptionTokens: structuredBrand.tokens,
      descriptionAsciiCompact: structuredBrand.canonicalKey,
    };
  }

  const combinedAscii = normalizeAsciiLower(
    params.candidateTexts.filter((t): t is string => Boolean(t && t.trim())).join(' '),
  );
  if (!combinedAscii) return null;

  const withoutMeasures = combinedAscii
    .replace(
      /\b\d{1,3}\s*x\s*\d+(?:[.,]\d+)?\s*(?:kg|g|gr|grs|gramas?|mg|l|lt|lts|litros?|ml|mls)\b/gi,
      ' ',
    )
    .replace(
      /\b\d+(?:[.,]\d+)?\s*(?:kg|quilos?|g|gr|grs|gramas?|mg|l|lt|lts|litros?|ml|mls|un|und|unid|unidades|rolos?|rl|rls|caps|capsulas?|saches?|sachets?|fls|folhas|ovos|comp|comprimidos)\b/gi,
      ' ',
    )
    .replace(/['"`´]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!withoutMeasures) return null;

  const rawTokens = withoutMeasures
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const allDescriptionTokens: string[] = [];
  const seenAll = new Set<string>();
  for (const tok of rawTokens) {
    if (PRODUCT_TOKEN_STOPWORDS.has(tok) || BRAND_CORPORATE_STOPWORDS.has(tok)) continue;
    if (/^\d+$/.test(tok)) continue;
    if (tok.length < 2) continue;
    if (!seenAll.has(tok)) {
      seenAll.add(tok);
      allDescriptionTokens.push(tok);
    }
  }

  if (allDescriptionTokens.length === 0) return null;

  // Coleta vocabulário genérico da taxonomia do próprio SKU para não confundir produto/categoria com marca
  const taxonomyWords = new Set<string>();
  const taxStrings = [
    readStr(params.doc, ['categoria_macro']),
    readStr(params.doc, ['subcategoria']),
    readStr(params.doc, ['product_type_key']).replace(/_/g, ' '),
    params.taxonomyNode?.categoria_macro ?? '',
    params.taxonomyNode?.subcategoria ?? '',
    params.taxonomyNode?.product_type_key?.replace(/_/g, ' ') ?? '',
    params.taxonomyNode?.produto_generico ?? '',
    params.taxonomyNode?.product_type_label ?? '',
  ];
  for (const s of taxStrings) {
    const clean = normalizeAsciiLower(s).replace(/[^a-z0-9\s]+/g, ' ');
    for (const w of clean.split(/\s+/)) {
      if (w.length >= 2) taxonomyWords.add(w);
    }
  }

  const distinctiveTokens: string[] = [];
  for (const tok of allDescriptionTokens) {
    if (GENERIC_NON_BRAND_WORDS.has(tok)) continue;
    if (GENERIC_GROCERY_DESCRIPTOR_TOKENS.has(tok)) continue;
    if (taxonomyWords.has(tok)) continue;
    // Exige >= 3 caracteres (ou código alfanumérico curto com dígito, ex.: "3m")
    if (tok.length < 3 && !/[a-z]\d|\d[a-z]/.test(tok)) continue;
    distinctiveTokens.push(tok);
  }

  if (distinctiveTokens.length === 0) {
    return null;
  }

  return {
    brandDisplay: distinctiveTokens.join(' '),
    isFallback: true,
    distinctiveTokens,
    allDescriptionTokens,
    descriptionAsciiCompact: rawTokens.join(''),
  };
}

/**
 * TRAVA (a) — Elegibilidade de SKU industrializado:
 * Bloqueia itens `PER_WEIGHT`, `Hortifrúti`, fora de escopo, combos/kits ou SKUs sem marca
 * identificável ou sem peso/volume/contagem de embalagem identificável.
 */
export function evaluateOracleIndustrializedEligibility(
  doc: Record<string, unknown> & { id: string },
  taxonomyNode?: ProductTaxonomyNodeDoc | null,
): OracleEligibilityCheckResult {
  const displayDescription =
    readStr(doc, [
      'clean_display_name',
      'canonical_name',
      'commercial_name',
      'description',
      'descricao_normalizada',
      'descricao',
      'nome',
      'descricao_original',
    ]) || doc.id;
  const rawFiscal =
    readStr(doc, [
      'descricao_original',
      'description',
      'descricao',
      'descricao_normalizada',
      'canonical_name',
      'nome',
    ]) || displayDescription;
  const expandedDescription = expandFiscalReceiptText(rawFiscal);

  const emptyMeta = {
    brandIsFallback: false,
    brandDistinctiveTokens: [] as string[],
    descriptionAllTokens: [] as string[],
    descriptionAsciiCompact: '',
  };

  if (doc.manual_override === true && extractValidIndustrializedGtin(doc.ean ?? doc.gtin)) {
    return {
      eligible: false,
      rejectionCode: 'manual_override_locked',
      reason: 'SKU protegido por manual_override com EAN já definido.',
      resolvedBrand: null,
      ...emptyMeta,
      resolvedMeasure: null,
      displayDescription,
      expandedDescription,
    };
  }

  const existingEan = extractValidIndustrializedGtin(doc.ean ?? doc.gtin);
  if (existingEan) {
    return {
      eligible: false,
      rejectionCode: 'already_has_valid_ean',
      reason: `SKU já possui EAN GS1 válido (${existingEan}).`,
      resolvedBrand: null,
      ...emptyMeta,
      resolvedMeasure: null,
      displayDescription,
      expandedDescription,
    };
  }

  const categoriaMacro =
    readStr(doc, ['categoria_macro']) || taxonomyNode?.categoria_macro || '';
  const subcategoria =
    readStr(doc, ['subcategoria']) || taxonomyNode?.subcategoria || '';
  const productTypeKey =
    readStr(doc, ['product_type_key']) || taxonomyNode?.product_type_key || '';

  if (
    doc.excluded_from_supermarket === true ||
    readStr(doc, ['catalog_status']) === 'out_of_scope' ||
    doc.is_bundle === true ||
    isMultiProductBundle(doc) ||
    !evaluateSupermarketScopeGate({
      ncm: readStr(doc, ['ncm', 'ncm_code']) || null,
      description: rawFiscal,
      commercialName: readStr(doc, ['commercial_name', 'canonical_name', 'description']) || null,
      categoriaMacro: categoriaMacro || null,
      subcategoria: subcategoria || null,
      productTypeKey: productTypeKey || null,
    }).in_scope
  ) {
    return {
      eligible: false,
      rejectionCode: 'out_of_scope_or_bundle',
      reason: 'SKU fora do escopo de supermercado ou classificado como kit/bundle.',
      resolvedBrand: null,
      ...emptyMeta,
      resolvedMeasure: null,
      displayDescription,
      expandedDescription,
    };
  }

  // Bloqueio explícito de Hortifrúti
  if (isHortifrutiContext({ categoriaMacro, subcategoria, productTypeKey })) {
    return {
      eligible: false,
      rejectionCode: 'weighable_or_hortifruti_blocked',
      reason: 'Trava (a): itens de Hortifrúti são bloqueados no Oráculo de EAN.',
      resolvedBrand: null,
      ...emptyMeta,
      resolvedMeasure: null,
      displayDescription,
      expandedDescription,
    };
  }

  // Bloqueio explícito de PER_WEIGHT / pesáveis de balança
  const explicitPriceBasis = readStr(doc, ['price_basis']).toUpperCase();
  const misclassified = detectMisclassifiedPerWeightSku(
    doc,
    taxonomyNode
      ? {
          product_type_key: taxonomyNode.product_type_key,
          dimensional_profile: taxonomyNode.dimensional_profile,
        }
      : null,
  );
  const conceptualBasis = resolveConceptualPriceBasis({
    rawUnit:
      readStr(doc, ['unidade_efetiva', 'unidade_comercial', 'unidade_fiscal', 'unidade']) ||
      null,
    gtin: readStr(doc, ['ean', 'gtin', 'id']) || null,
    isWeighableBarcode: doc.is_weighable_barcode === true,
    texts: [
      displayDescription,
      readStr(doc, ['canonical_name', 'description']),
      expandedDescription,
      readStr(doc, ['tamanho']),
    ],
    taxonomyDimensionalProfile: taxonomyNode?.dimensional_profile ?? null,
  });

  const isPerWeight =
    doc.is_weighable_barcode === true ||
    (explicitPriceBasis === 'PER_WEIGHT' && !misclassified.misclassified) ||
    (conceptualBasis.price_basis === 'PER_WEIGHT' && !misclassified.misclassified) ||
    (!misclassified.misclassified && isSkuWeighableOrBulk(doc, taxonomyNode));

  if (isPerWeight) {
    return {
      eligible: false,
      rejectionCode: 'weighable_or_hortifruti_blocked',
      reason: 'Trava (a): itens pesáveis (PER_WEIGHT / granel / balança) são bloqueados no Oráculo de EAN.',
      resolvedBrand: null,
      ...emptyMeta,
      resolvedMeasure: null,
      displayDescription,
      expandedDescription,
    };
  }

  // Exigência obrigatória de peso/volume/contagem de embalagem identificável (campos estruturados + fallback texto)
  const explicitNetBase =
    typeof doc.net_quantity_base === 'number' &&
    Number.isFinite(doc.net_quantity_base) &&
    doc.net_quantity_base > 0
      ? doc.net_quantity_base
      : null;
  const explicitNetUnit = readStr(doc, ['net_quantity_unit']).toLowerCase();

  const aliasTexts = Array.isArray(doc.aliases)
    ? doc.aliases.filter((a): a is string => typeof a === 'string').slice(0, 3)
    : [];

  let resolvedMeasure = extractOracleNormalizedMeasure([
    readStr(doc, ['tamanho', 'size', 'net_weight', 'weight', 'volume']),
    displayDescription,
    readStr(doc, ['canonical_name']),
    readStr(doc, ['commercial_name']),
    readStr(doc, ['description']),
    expandedDescription,
    rawFiscal,
    ...aliasTexts,
  ]);

  if (!resolvedMeasure && explicitNetBase !== null) {
    if (explicitNetUnit === 'kg') {
      resolvedMeasure = {
        valueBase: Math.round(explicitNetBase * 1000 * 100) / 100,
        baseUnit: 'g',
        packUnits: 1,
        unitValueBase: Math.round(explicitNetBase * 1000 * 100) / 100,
        rawLabel: `${explicitNetBase}kg`,
      };
    } else if (explicitNetUnit === 'g') {
      resolvedMeasure = {
        valueBase: explicitNetBase,
        baseUnit: 'g',
        packUnits: 1,
        unitValueBase: explicitNetBase,
        rawLabel: `${explicitNetBase}g`,
      };
    } else if (explicitNetUnit === 'l') {
      resolvedMeasure = {
        valueBase: Math.round(explicitNetBase * 1000 * 100) / 100,
        baseUnit: 'ml',
        packUnits: 1,
        unitValueBase: Math.round(explicitNetBase * 1000 * 100) / 100,
        rawLabel: `${explicitNetBase}l`,
      };
    } else if (explicitNetUnit === 'ml') {
      resolvedMeasure = {
        valueBase: explicitNetBase,
        baseUnit: 'ml',
        packUnits: 1,
        unitValueBase: explicitNetBase,
        rawLabel: `${explicitNetBase}ml`,
      };
    } else if (explicitNetUnit === 'un') {
      resolvedMeasure = {
        valueBase: explicitNetBase,
        baseUnit: 'un',
        packUnits: 1,
        unitValueBase: explicitNetBase,
        rawLabel: `${explicitNetBase}un`,
      };
    }
  }

  if (!resolvedMeasure) {
    return {
      eligible: false,
      rejectionCode: 'missing_identifiable_measure',
      reason: 'Trava (a): SKU sem peso, volume ou contagem de embalagem identificável.',
      resolvedBrand: readStr(doc, ['brand', 'marca']) || null,
      ...emptyMeta,
      resolvedMeasure: null,
      displayDescription,
      expandedDescription,
    };
  }

  // Exigência de marca identificável (campo estruturado ou fallback de tokens distintivos na descrição/canonical_name)
  const brandResolution = extractOracleBrandOrDistinctiveFallback({
    doc,
    taxonomyNode,
    candidateTexts: [
      displayDescription,
      readStr(doc, ['canonical_name']),
      readStr(doc, ['description']),
      expandedDescription,
      rawFiscal,
    ],
  });

  if (!brandResolution) {
    return {
      eligible: false,
      rejectionCode: 'missing_identifiable_brand',
      reason: 'Trava (a): SKU sem marca comercial ou tokens distintivos identificáveis.',
      resolvedBrand: null,
      ...emptyMeta,
      resolvedMeasure: null,
      displayDescription,
      expandedDescription,
    };
  }

  return {
    eligible: true,
    rejectionCode: null,
    reason: null,
    resolvedBrand: brandResolution.brandDisplay,
    brandIsFallback: brandResolution.isFallback,
    brandDistinctiveTokens: brandResolution.distinctiveTokens,
    descriptionAllTokens: brandResolution.allDescriptionTokens,
    descriptionAsciiCompact: brandResolution.descriptionAsciiCompact,
    resolvedMeasure,
    displayDescription,
    expandedDescription,
  };
}

/**
 * TRAVA (b) — Compatibilidade de Marca + Medida líquida dentro de ±5% na unidade base (`g`, `ml`, `un`).
 */
export function evaluateOracleBrandAndMeasureMatch(params: {
  targetBrand: string;
  targetMeasure: OracleNormalizedMeasure;
  candidateBrand: string | null;
  candidateTitle: string;
  candidateMeasure?: OracleNormalizedMeasure | null;
  toleranceRatio?: number;
  targetBrandIsFallback?: boolean;
  targetFallbackDistinctiveTokens?: ReadonlyArray<string>;
  targetFallbackAllTokens?: ReadonlyArray<string>;
  targetDescriptionAsciiCompact?: string;
}): {
  compatible: boolean;
  rejectionCode: 'brand_mismatch' | 'measure_out_of_tolerance' | 'missing_identifiable_measure' | null;
  reason: string | null;
  measureDiffRatio: number | null;
} {
  const tolerance = params.toleranceRatio ?? EAN_ORACLE_MEASURE_TOLERANCE_RATIO;
  const targetBrandInfo = normalizeBrandKey(params.targetBrand);
  const candBrandInfo = normalizeBrandKey(params.candidateBrand);

  if (!targetBrandInfo || !candBrandInfo) {
    return {
      compatible: false,
      rejectionCode: 'brand_mismatch',
      reason: 'Trava (b): candidato do Oráculo sem marca identificável.',
      measureDiffRatio: null,
    };
  }

  let brandCompatible = false;

  if (params.targetBrandIsFallback) {
    const allTokensSet = new Set(
      params.targetFallbackAllTokens && params.targetFallbackAllTokens.length > 0
        ? params.targetFallbackAllTokens
        : targetBrandInfo.tokens,
    );
    const distinctiveSet = new Set(
      params.targetFallbackDistinctiveTokens && params.targetFallbackDistinctiveTokens.length > 0
        ? params.targetFallbackDistinctiveTokens
        : targetBrandInfo.tokens,
    );

    const hasLengthyToken = candBrandInfo.tokens.some(
      (t) => t.length >= 3 || /[a-z]\d|\d[a-z]/.test(t),
    );
    const allCandTokensInDesc =
      hasLengthyToken && candBrandInfo.tokens.every((t) => allTokensSet.has(t));
    const hitsDistinctive = candBrandInfo.tokens.some((t) => distinctiveSet.has(t));

    const compactContainsJoinedBrand =
      Boolean(params.targetDescriptionAsciiCompact) &&
      candBrandInfo.canonicalKey.length >= 4 &&
      params.targetDescriptionAsciiCompact!.includes(candBrandInfo.canonicalKey) &&
      Array.from(distinctiveSet).some(
        (dt) =>
          candBrandInfo.canonicalKey.includes(dt) || dt.includes(candBrandInfo.canonicalKey),
      );

    brandCompatible = (allCandTokensInDesc && hitsDistinctive) || compactContainsJoinedBrand;
  } else {
    const exactCanonical = targetBrandInfo.canonicalKey === candBrandInfo.canonicalKey;
    const hasDistinctiveToken =
      targetBrandInfo.tokens.some((t) => t.length >= 3) &&
      candBrandInfo.tokens.some((t) => t.length >= 3);
    const prefixSubBrandMatch =
      hasDistinctiveToken &&
      (targetBrandInfo.tokens.every((t) => candBrandInfo.tokens.includes(t)) ||
        candBrandInfo.tokens.every((t) => targetBrandInfo.tokens.includes(t)));

    brandCompatible = exactCanonical || prefixSubBrandMatch;
  }

  if (!brandCompatible) {
    return {
      compatible: false,
      rejectionCode: 'brand_mismatch',
      reason: `Trava (b): marca divergente ("${targetBrandInfo.display}" vs "${candBrandInfo.display}").`,
      measureDiffRatio: null,
    };
  }

  const candMeasure =
    params.candidateMeasure ?? extractOracleNormalizedMeasure([params.candidateTitle]);
  if (!candMeasure) {
    return {
      compatible: false,
      rejectionCode: 'missing_identifiable_measure',
      reason: `Trava (b): candidato "${params.candidateTitle}" não possui medida líquida identificável.`,
      measureDiffRatio: null,
    };
  }

  if (candMeasure.baseUnit !== params.targetMeasure.baseUnit) {
    return {
      compatible: false,
      rejectionCode: 'measure_out_of_tolerance',
      reason: `Trava (b): unidade base incompatível (${params.targetMeasure.baseUnit} vs ${candMeasure.baseUnit}).`,
      measureDiffRatio: 1,
    };
  }

  // Impede confundir embalagem unitária (ex.: 1x1200g) com fardo multipack (ex.: 6x200g)
  if (candMeasure.packUnits !== params.targetMeasure.packUnits) {
    return {
      compatible: false,
      rejectionCode: 'measure_out_of_tolerance',
      reason: `Trava (b): estrutura de multipack divergente (${params.targetMeasure.packUnits} un vs ${candMeasure.packUnits} un).`,
      measureDiffRatio: 1,
    };
  }

  const diffRatio =
    Math.abs(candMeasure.valueBase - params.targetMeasure.valueBase) /
    params.targetMeasure.valueBase;
  // Arredonda para 6 casas decimais evitando imprecisão IEEE-754 exatamente no limiar de 0.05
  const roundedDiff = Math.round(diffRatio * 1_000_000) / 1_000_000;

  if (roundedDiff > tolerance) {
    return {
      compatible: false,
      rejectionCode: 'measure_out_of_tolerance',
      reason: `Trava (b): divergência de medida ${(roundedDiff * 100).toFixed(2)}% excede tolerância máxima de ±${(tolerance * 100).toFixed(0)}% (${params.targetMeasure.valueBase}${params.targetMeasure.baseUnit} vs ${candMeasure.valueBase}${candMeasure.baseUnit}).`,
      measureDiffRatio: roundedDiff,
    };
  }

  return {
    compatible: true,
    rejectionCode: null,
    reason: null,
    measureDiffRatio: roundedDiff,
  };
}

function extractCoreProductTokens(text: string, brand: string | null): string[] {
  const brandTokens = new Set<string>(normalizeBrandKey(brand)?.tokens ?? []);
  const ascii = normalizeAsciiLower(text)
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:kg|g|gr|mg|l|lt|ml|un|und|unid|rolos?|fls|ovos|caps|saches?)\b/g, ' ')
    .replace(/[^a-z0-9\s]+/g, ' ');

  return ascii
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(
      (t) =>
        t.length >= 3 &&
        !/^\d+$/.test(t) &&
        !PRODUCT_TOKEN_STOPWORDS.has(t) &&
        !brandTokens.has(t),
    );
}

/**
 * Avalia um candidato VTEX contra todas as travas de Master Data do Oráculo:
 * (a) Candidato industrializado não-pesável e fora de Hortifrúti com EAN GS1 válido;
 * (b) Marca compatível + medida líquida dentro de ±5%;
 * (c) Simetria de modificadores críticos (zero, diet, light, sem lactose/lacfree, desnatado,
 *     semidesnatado, integral, descafeinado, sem açúcar, sem glúten, sem álcool);
 * + Coerência semântica de família/núcleo do produto (evita colisão entre sabores/categorias distintas da mesma marca e gramatura).
 */
export function evaluateOracleCandidateMasterDataGates(params: {
  targetDisplayDescription: string;
  targetExpandedDescription: string;
  targetBrand: string;
  targetMeasure: OracleNormalizedMeasure;
  targetGenericProduct?: string | null;
  targetBrandIsFallback?: boolean;
  targetFallbackDistinctiveTokens?: ReadonlyArray<string>;
  targetFallbackAllTokens?: ReadonlyArray<string>;
  targetDescriptionAsciiCompact?: string;
  candidate: EanOracleVtexCandidate;
}): OracleCandidateGateEvaluation {
  const { candidate } = params;
  const validEan = extractValidIndustrializedGtin(candidate.ean);
  if (!validEan) {
    return {
      accepted: false,
      rejectionCode: 'candidate_weighable_or_invalid_ean',
      reason: 'Trava (a): candidato sem EAN GS1 industrial válido.',
      measureDiffRatio: null,
      asymmetricModifiers: [],
    };
  }

  const candFullTitle = [candidate.productName, candidate.skuName]
    .filter((s): s is string => Boolean(s && s.trim()))
    .join(' ');

  const candUnitLower = (candidate.measurementUnit ?? '').trim().toLowerCase();
  if (
    candUnitLower === 'kg' ||
    isHortifrutiContext({
      categoriaMacro: '',
      subcategoria: '',
      productTypeKey: '',
      categories: candidate.categories,
    }) ||
    /\b(?:a\s+granel|kg\s+bandeja|por\s+kg|pesavel)\b/i.test(normalizeAsciiLower(candFullTitle))
  ) {
    return {
      accepted: false,
      rejectionCode: 'candidate_weighable_or_invalid_ean',
      reason: 'Trava (a): candidato pesável ou de Hortifrúti descartado.',
      measureDiffRatio: null,
      asymmetricModifiers: [],
    };
  }

  // Trava (b): Marca + Medida (±5%), com fallback estruturado (measurementUnit + unitMultiplier) quando o título omite a medida
  const candidateMeasure =
    extractOracleNormalizedMeasure([candFullTitle]) ??
    extractMeasureFromVtexCandidateMetadata(candidate.measurementUnit, candidate.unitMultiplier);
  const brandMeasureCheck = evaluateOracleBrandAndMeasureMatch({
    targetBrand: params.targetBrand,
    targetMeasure: params.targetMeasure,
    candidateBrand: candidate.brand,
    candidateTitle: candFullTitle,
    candidateMeasure,
    targetBrandIsFallback: params.targetBrandIsFallback,
    targetFallbackDistinctiveTokens: params.targetFallbackDistinctiveTokens,
    targetFallbackAllTokens: params.targetFallbackAllTokens,
    targetDescriptionAsciiCompact: params.targetDescriptionAsciiCompact,
  });
  if (!brandMeasureCheck.compatible) {
    return {
      accepted: false,
      rejectionCode: brandMeasureCheck.rejectionCode,
      reason: brandMeasureCheck.reason,
      measureDiffRatio: brandMeasureCheck.measureDiffRatio,
      asymmetricModifiers: [],
    };
  }

  // Trava (c): Simetria de modificadores críticos
  const targetCombinedText = `${params.targetDisplayDescription} ${params.targetExpandedDescription}`;
  const candCombinedText = `${candFullTitle} ${candidate.brand ?? ''}`;
  const symmetryCheck = evaluateOracleCriticalModifierSymmetry(
    targetCombinedText,
    candCombinedText,
  );
  if (!symmetryCheck.symmetric) {
    return {
      accepted: false,
      rejectionCode: 'critical_modifier_asymmetry',
      reason: `Trava (c): assimetria nos modificadores críticos [${symmetryCheck.asymmetricModifiers.join(', ')}].`,
      measureDiffRatio: brandMeasureCheck.measureDiffRatio,
      asymmetricModifiers: symmetryCheck.asymmetricModifiers,
    };
  }

  // Coerência semântica de família e substantivo núcleo do produto (evita match cruzado entre produtos distintos da mesma marca e mesmo peso)
  const familyCheck = areDescriptionsFamilyCompatible(
    params.targetExpandedDescription || params.targetDisplayDescription,
    candFullTitle,
  );
  if (!familyCheck.compatible) {
    return {
      accepted: false,
      rejectionCode: 'semantic_product_mismatch',
      reason: familyCheck.reason ?? 'Família funcional incompatível entre SKU e candidato do Oráculo.',
      measureDiffRatio: brandMeasureCheck.measureDiffRatio,
      asymmetricModifiers: [],
    };
  }

  const targetCoreTokens = extractCoreProductTokens(
    `${params.targetDisplayDescription} ${params.targetGenericProduct ?? ''}`,
    params.targetBrand,
  );
  const candCoreTokens = new Set<string>(
    extractCoreProductTokens(candFullTitle, candidate.brand),
  );

  if (targetCoreTokens.length > 0 && candCoreTokens.size > 0) {
    const sharedCore = targetCoreTokens.filter(
      (tok) =>
        candCoreTokens.has(tok) ||
        Array.from(candCoreTokens).some(
          (cTok) =>
            cTok.length >= 4 &&
            tok.length >= 4 &&
            (cTok.startsWith(tok.slice(0, 4)) || tok.startsWith(cTok.slice(0, 4))),
        ),
    );
    if (sharedCore.length === 0) {
      return {
        accepted: false,
        rejectionCode: 'semantic_product_mismatch',
        reason: `Núcleo semântico sem interseção com candidato "${candidate.productName}".`,
        measureDiffRatio: brandMeasureCheck.measureDiffRatio,
        asymmetricModifiers: [],
      };
    }
  }

  return {
    accepted: true,
    rejectionCode: null,
    reason: null,
    measureDiffRatio: brandMeasureCheck.measureDiffRatio,
    asymmetricModifiers: [],
  };
}

/**
 * Monta até 2 queries ASCII limpas (sem acentos e com `encodeURIComponent` seguro na URL)
 * combinando nome limpo, marca e medida da embalagem.
 */
export function buildEanOracleAsciiQueries(params: {
  displayDescription: string;
  expandedDescription: string;
  brand: string;
  measure: OracleNormalizedMeasure;
}): string[] {
  const queries: string[] = [];
  const pushAscii = (raw: string) => {
    const ascii = normalizeRetailSearchQueryAscii(raw);
    if (ascii.length < 3) return;
    if (queries.some((q) => q.toLowerCase() === ascii.toLowerCase())) return;
    queries.push(ascii);
  };

  const brandAscii = normalizeRetailSearchQueryAscii(params.brand);
  const brandTokens = brandAscii
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const measureAscii = normalizeRetailSearchQueryAscii(params.measure.rawLabel);
  const displayAscii = normalizeRetailSearchQueryAscii(params.displayDescription);

  const displayLowerTokens = new Set(
    displayAscii
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0),
  );
  const hasBrandInDisplay =
    brandTokens.length > 0
      ? brandTokens.every((bt) => displayLowerTokens.has(bt))
      : brandAscii.length > 0 && displayAscii.toLowerCase().includes(brandAscii.toLowerCase());
  const hasMeasureInDisplay =
    measureAscii.length > 0 &&
    displayAscii.toLowerCase().replace(/\s+/g, '').includes(measureAscii.toLowerCase().replace(/\s+/g, ''));

  const primaryParts = [
    displayAscii,
    !hasBrandInDisplay ? brandAscii : '',
    !hasMeasureInDisplay ? measureAscii : '',
  ].filter(Boolean);
  pushAscii(primaryParts.join(' '));

  // 2ª query enxuta de fallback (`marca + 2–3 tokens principais + medida`, sem ruído de embalagem/fiscal)
  const coreSourceText =
    params.expandedDescription && params.expandedDescription.trim().length > 0
      ? params.expandedDescription
      : params.displayDescription;
  const rawCoreTokens = extractCoreProductTokens(coreSourceText, params.brand);
  const uniqueCoreTokens: string[] = [];
  for (const tok of rawCoreTokens) {
    if (!uniqueCoreTokens.includes(tok)) {
      uniqueCoreTokens.push(tok);
    }
    if (uniqueCoreTokens.length >= 3) break;
  }
  const leanParts = [brandAscii, ...uniqueCoreTokens, measureAscii].filter(Boolean);
  if (leanParts.length >= 2) {
    pushAscii(leanParts.join(' '));
  }

  const expandedAscii = normalizeRetailSearchQueryAscii(params.expandedDescription);
  if (queries.length < 2 && expandedAscii && expandedAscii.toLowerCase() !== displayAscii.toLowerCase()) {
    const expandedLowerTokens = new Set(
      expandedAscii
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length > 0),
    );
    const hasBrandInExpanded =
      brandTokens.length > 0
        ? brandTokens.every((bt) => expandedLowerTokens.has(bt))
        : expandedAscii.toLowerCase().includes(brandAscii.toLowerCase());
    const secondaryParts = [
      expandedAscii,
      !hasBrandInExpanded ? brandAscii : '',
      !expandedAscii
        .toLowerCase()
        .replace(/\s+/g, '')
        .includes(measureAscii.toLowerCase().replace(/\s+/g, ''))
        ? measureAscii
        : '',
    ].filter(Boolean);
    pushAscii(secondaryParts.join(' '));
  }

  return queries.slice(0, 2);
}

/**
 * Monta a URL HTTPS validada contra SSRF para um provedor do Oráculo VTEX com query 100% ASCII.
 */
export function buildEanOracleSearchUrl(
  providerSpec: EanOracleProviderSpec,
  rawQuery: string,
): { url: string; asciiQuery: string } | null {
  const asciiQuery = normalizeRetailSearchQueryAscii(rawQuery);
  if (asciiQuery.length < 3) return null;
  const encoded = encodeURIComponent(asciiQuery);
  const candidateUrl = `${providerSpec.searchBaseUrl}?ft=${encoded}&_from=0&_to=7`;
  const safeUrl = assertAllowedRetailerEndpointUrl(candidateUrl, ALLOWED_EAN_ORACLE_HOSTS);
  return { url: safeUrl, asciiQuery };
}

/**
 * Extrai todos os candidatos SKU/EAN de um payload VTEX `/api/catalog_system/pub/products/search`.
 */
export function parseVtexOracleSearchPayload(
  provider: EanOracleProviderId,
  payload: unknown,
): EanOracleVtexCandidate[] {
  if (!Array.isArray(payload)) return [];
  const out: EanOracleVtexCandidate[] = [];

  for (const entry of payload) {
    if (!entry || typeof entry !== 'object') continue;
    const prod = entry as Record<string, unknown>;
    const productName = readStr(prod, ['productName', 'productTitle', 'name']);
    if (!productName) continue;

    const brand = readStr(prod, ['brand']) || null;
    const productId = readStr(prod, ['productId']) || null;
    const categories = Array.isArray(prod.categories)
      ? prod.categories.filter((c): c is string => typeof c === 'string')
      : [];

    const items = Array.isArray(prod.items)
      ? prod.items.filter(
          (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object',
        )
      : [];

    for (const sku of items) {
      let rawEan = readStr(sku, ['ean']);
      if (!rawEan && Array.isArray(sku.referenceId)) {
        for (const ref of sku.referenceId) {
          if (ref && typeof ref === 'object') {
            const refVal = readStr(ref as Record<string, unknown>, ['Value']);
            if (extractValidIndustrializedGtin(refVal)) {
              rawEan = refVal;
              break;
            }
          }
        }
      }
      const validEan = extractValidIndustrializedGtin(rawEan);
      if (!validEan) continue;

      const skuId = readStr(sku, ['itemId']) || null;
      const skuName = readStr(sku, ['nameComplete', 'name']) || null;
      const measurementUnit = readStr(sku, ['measurementUnit']) || null;
      const unitMultiplier =
        typeof sku.unitMultiplier === 'number' && Number.isFinite(sku.unitMultiplier)
          ? sku.unitMultiplier
          : null;

      out.push({
        provider,
        ean: validEan,
        productId,
        skuId,
        productName,
        skuName,
        brand,
        categories,
        measurementUnit,
        unitMultiplier,
      });
    }
  }

  return out;
}

function createEmptyProviderTelemetryMap(): EanOracleProviderTelemetryMap {
  return {
    angeloni: {
      requests: 0,
      http_403_429: 0,
      timeouts: 0,
      http_other_errors: 0,
      candidates_returned: 0,
    },
    supermuffato: {
      requests: 0,
      http_403_429: 0,
      timeouts: 0,
      http_other_errors: 0,
      candidates_returned: 0,
    },
    gigaatacado: {
      requests: 0,
      http_403_429: 0,
      timeouts: 0,
      http_other_errors: 0,
      candidates_returned: 0,
    },
  };
}

interface SingleOracleProviderQueryResult {
  candidates: EanOracleVtexCandidate[];
  httpStatus: number | null;
  outcome: 'ok' | 'http_403_429' | 'timeout' | 'http_other_error';
}

async function querySingleOracleProvider(params: {
  providerSpec: EanOracleProviderSpec;
  asciiQuery: string;
  fetchFn: FetchLike;
  timeoutMs: number;
}): Promise<SingleOracleProviderQueryResult> {
  const built = buildEanOracleSearchUrl(params.providerSpec, params.asciiQuery);
  if (!built) {
    return { candidates: [], httpStatus: null, outcome: 'ok' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);
  try {
    const headers = buildCleanBrowserHeaders({
      acceptKind: 'json',
      origin: params.providerSpec.origin,
      referer: params.providerSpec.referer,
    });
    const response = await params.fetchFn(built.url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (response.status === 403 || response.status === 429) {
      return { candidates: [], httpStatus: response.status, outcome: 'http_403_429' };
    }
    // VTEX retorna HTTP 200 ou HTTP 206 (Partial Content) em buscas paginadas
    if (!response.ok && response.status !== 206) {
      return { candidates: [], httpStatus: response.status, outcome: 'http_other_error' };
    }
    const text = await response.text();
    if (!text) {
      return { candidates: [], httpStatus: response.status, outcome: 'ok' };
    }
    const parsed = JSON.parse(text) as unknown;
    return {
      candidates: parseVtexOracleSearchPayload(params.providerSpec.id, parsed),
      httpStatus: response.status,
      outcome: 'ok',
    };
  } catch (err) {
    const isTimeout =
      controller.signal.aborted ||
      (err instanceof Error && (err.name === 'AbortError' || /abort|timeout/i.test(err.message)));
    return {
      candidates: [],
      httpStatus: null,
      outcome: isTimeout ? 'timeout' : 'http_other_error',
    };
  } finally {
    clearTimeout(timer);
  }
}

export class FirestoreEanOracleStore implements EanOracleStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listCatalogDocs(limit = 2000): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db
      .collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION)
      .limit(limit)
      .get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }));
  }

  async getCatalogDoc(docId: string): Promise<(Record<string, unknown> & { id: string }) | null> {
    const safeId = sanitizeFirestoreDocId(docId);
    const snap = await this.db.collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION).doc(safeId).get();
    return snap.exists ? { id: snap.id, ...(snap.data() as Record<string, unknown>) } : null;
  }

  async findExistingCatalogOwnerByEan(
    ean: string,
    excludeDocId?: string,
  ): Promise<string | null> {
    const clean = extractValidIndustrializedGtin(ean);
    if (!clean) return null;

    const col = this.db.collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION);
    const [directSnap, byEanSnap, byGtinSnap] = await Promise.all([
      col.doc(sanitizeFirestoreDocId(clean)).get().catch(() => null),
      col.where('ean', '==', clean).limit(3).get().catch(() => null),
      col.where('gtin', '==', clean).limit(3).get().catch(() => null),
    ]);

    if (directSnap?.exists && directSnap.id !== excludeDocId) {
      return directSnap.id;
    }
    for (const d of byEanSnap?.docs ?? []) {
      if (d.id !== excludeDocId) return d.id;
    }
    for (const d of byGtinSnap?.docs ?? []) {
      if (d.id !== excludeDocId) return d.id;
    }
    return null;
  }

  async patchCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    const safeId = sanitizeFirestoreDocId(docId);
    const canonicalPatch = serializeCanonicalGlobalCatalogPatch(patch, {
      docId: safeId,
      preserveManualOverride: true,
    });
    await this.db
      .collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION)
      .doc(safeId)
      .set(canonicalPatch, { merge: true });
  }

  async listTaxonomyDocs(limit = 800): Promise<ProductTaxonomyNodeDoc[]> {
    try {
      const snap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).limit(limit).get();
      return snap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Record<string, unknown>),
      })) as unknown as ProductTaxonomyNodeDoc[];
    } catch {
      return [];
    }
  }

  async saveBatchStatus(status: Record<string, unknown>): Promise<void> {
    await this.db
      .collection(EAN_ORACLE_STATUS_COLLECTION)
      .doc(EAN_ORACLE_STATUS_DOC_ID)
      .set(status, { merge: true });
  }

  async getBatchStatus(): Promise<Record<string, unknown> | null> {
    const snap = await this.db
      .collection(EAN_ORACLE_STATUS_COLLECTION)
      .doc(EAN_ORACLE_STATUS_DOC_ID)
      .get()
      .catch(() => null);
    return snap?.exists ? ((snap.data() as Record<string, unknown>) ?? null) : null;
  }
}

/**
 * Executa o Oráculo de EAN em cascata estrita (Angeloni → Super Muffato → Giga Atacado)
 * para um único documento de `global_products_catalog`, aplicando as 4 Travas de Master Data
 * e persistindo o EAN (ou flag para a Mesa de Curadoria em caso de colisão).
 */
export async function enrichSingleCatalogSkuViaEanOracle(params: {
  doc: Record<string, unknown> & { id: string };
  taxonomyNode?: ProductTaxonomyNodeDoc | null;
  eanOwnersByCollisionKey: Map<string, string>;
  deps?: EanOracleCascadeDeps;
  precomputedEligibility?: OracleEligibilityCheckResult;
}): Promise<EanOracleSingleLookupResult> {
  const store = params.deps?.store ?? new FirestoreEanOracleStore();
  const fetchFn = params.deps?.fetchFn ?? globalThis.fetch;
  const nowFn = params.deps?.nowFn ?? (() => new Date());
  const timeoutMs = params.deps?.timeoutMs ?? DEFAULT_EAN_ORACLE_TIMEOUT_MS;
  const jitterMs =
    params.deps?.jitterMs !== undefined
      ? Math.max(0, Math.min(1000, Math.floor(params.deps.jitterMs)))
      : params.deps?.fetchFn
        ? 0
        : 120;

  const { doc, taxonomyNode } = params;

  // Trava (a): Elegibilidade estrita de SKU industrializado
  const eligibility =
    params.precomputedEligibility ?? evaluateOracleIndustrializedEligibility(doc, taxonomyNode);
  if (!eligibility.eligible || !eligibility.resolvedBrand || !eligibility.resolvedMeasure) {
    return {
      catalogId: doc.id,
      status: 'skipped_ineligible',
      ean: null,
      provider: null,
      matchedProductName: null,
      matchedBrand: null,
      collidedWithCatalogId: null,
      rejectionCode: eligibility.rejectionCode,
      reason: eligibility.reason,
      providersQueried: [],
      queriesExecuted: [],
    };
  }

  const asciiQueries = buildEanOracleAsciiQueries({
    displayDescription: eligibility.displayDescription,
    expandedDescription: eligibility.expandedDescription,
    brand: eligibility.resolvedBrand,
    measure: eligibility.resolvedMeasure,
  });

  if (asciiQueries.length === 0) {
    return {
      catalogId: doc.id,
      status: 'skipped_ineligible',
      ean: null,
      provider: null,
      matchedProductName: null,
      matchedBrand: null,
      collidedWithCatalogId: null,
      rejectionCode: 'missing_identifiable_brand',
      reason: 'Query ASCII vazia após normalização.',
      providersQueried: [],
      queriesExecuted: [],
    };
  }

  const providersQueried: EanOracleProviderId[] = [];
  const queriesExecuted: string[] = [];
  const providerTelemetry = createEmptyProviderTelemetryMap();
  const rejectionCounts: Partial<Record<EanOracleGateRejectionCode, number>> = {};
  let lastRejectionCode: EanOracleGateRejectionCode | null = null;
  let lastReason: string | null = null;
  let hadAnySuccessfulProviderResponse = false;
  let hadAnyProviderTransportFailure = false;

  // Cascata estrita: 1) Angeloni → 2) Super Muffato → 3) Giga Atacado
  for (const providerSpec of EAN_ORACLE_PROVIDERS) {
    providersQueried.push(providerSpec.id);
    const provStats = providerTelemetry[providerSpec.id];
    let providerPrimaryReturnedCandidates = false;
    let providerHitBlockingFailure = false;

    for (let qIdx = 0; qIdx < asciiQueries.length; qIdx += 1) {
      // 2ª query enxuta roda apenas como fallback quando a query completa retornar 0 candidatos
      // (e sem insistir em provedor que já bloqueou com 403/429 ou timeout).
      if (qIdx > 0 && (providerPrimaryReturnedCandidates || providerHitBlockingFailure)) {
        break;
      }

      const asciiQuery = asciiQueries[qIdx]!;
      if (jitterMs > 0) {
        await sleepMs(Math.floor(Math.random() * jitterMs));
      }
      if (!queriesExecuted.includes(asciiQuery)) {
        queriesExecuted.push(asciiQuery);
      }

      provStats.requests += 1;
      const queryResult = await querySingleOracleProvider({
        providerSpec,
        asciiQuery,
        fetchFn,
        timeoutMs,
      });

      if (queryResult.outcome === 'http_403_429') {
        provStats.http_403_429 += 1;
        hadAnyProviderTransportFailure = true;
        providerHitBlockingFailure = true;
        continue;
      }
      if (queryResult.outcome === 'timeout') {
        provStats.timeouts += 1;
        hadAnyProviderTransportFailure = true;
        providerHitBlockingFailure = true;
        continue;
      }
      if (queryResult.outcome === 'http_other_error') {
        provStats.http_other_errors += 1;
        hadAnyProviderTransportFailure = true;
        continue;
      }

      hadAnySuccessfulProviderResponse = true;
      const candidates = queryResult.candidates;
      provStats.candidates_returned += candidates.length;
      if (qIdx === 0 && candidates.length > 0) {
        providerPrimaryReturnedCandidates = true;
      }

      for (const cand of candidates) {
        const evalResult = evaluateOracleCandidateMasterDataGates({
          targetDisplayDescription: eligibility.displayDescription,
          targetExpandedDescription: eligibility.expandedDescription,
          targetBrand: eligibility.resolvedBrand,
          targetMeasure: eligibility.resolvedMeasure,
          targetGenericProduct: taxonomyNode?.produto_generico ?? null,
          targetBrandIsFallback: eligibility.brandIsFallback,
          targetFallbackDistinctiveTokens: eligibility.brandDistinctiveTokens,
          targetFallbackAllTokens: eligibility.descriptionAllTokens,
          targetDescriptionAsciiCompact: eligibility.descriptionAsciiCompact,
          candidate: cand,
        });

        if (!evalResult.accepted) {
          lastRejectionCode = evalResult.rejectionCode;
          lastReason = evalResult.reason;
          if (evalResult.rejectionCode) {
            rejectionCounts[evalResult.rejectionCode] =
              (rejectionCounts[evalResult.rejectionCode] ?? 0) + 1;
          }
          continue;
        }

        // Trava (d): Antiduplicidade global em `global_products_catalog`
        const collisionKey = normalizeEanCollisionKey(cand.ean);
        let existingOwnerId = collisionKey
          ? (params.eanOwnersByCollisionKey.get(collisionKey) ?? null)
          : null;

        if (!existingOwnerId || existingOwnerId === doc.id) {
          const dbOwner = await store.findExistingCatalogOwnerByEan(cand.ean, doc.id);
          if (dbOwner && dbOwner !== doc.id) {
            existingOwnerId = dbOwner;
            if (collisionKey) {
              params.eanOwnersByCollisionKey.set(collisionKey, dbOwner);
            }
          }
        }

        const nowIso = nowFn().toISOString();

        if (existingOwnerId && existingOwnerId !== doc.id) {
          // Colisão detectada: NUNCA grava o EAN duplicado; sinaliza para a Mesa de Curadoria
          rejectionCounts.duplicate_ean_collision =
            (rejectionCounts.duplicate_ean_collision ?? 0) + 1;
          const curationReason = `Trava (d) Oráculo de EAN (${providerSpec.id}): EAN ${cand.ean} já pertence ao SKU ${existingOwnerId} em global_products_catalog.`;
          await store.patchCatalogDoc(
            doc.id,
            serializeCanonicalGlobalCatalogPatch(
              {
                needs_curation: true,
                updated_at: nowIso,
              },
              { existing: doc, docId: doc.id, nowIso, preserveManualOverride: true },
            ),
          );

          return {
            catalogId: doc.id,
            status: 'collision_flagged_to_curation',
            ean: null,
            provider: providerSpec.id,
            matchedProductName: cand.productName,
            matchedBrand: cand.brand,
            collidedWithCatalogId: existingOwnerId,
            rejectionCode: 'duplicate_ean_collision',
            reason: curationReason,
            providersQueried,
            queriesExecuted,
            providerTelemetry,
            rejectionCounts,
          };
        }

        // Reserva imediatamente no mapa em memória para evitar corrida entre workers concorrentes do lote
        if (collisionKey) {
          params.eanOwnersByCollisionKey.set(collisionKey, doc.id);
        }

        // Grava estritamente os metadados de EAN no `global_products_catalog` (bastidores, sem tocar em `store_offers`)
        await store.patchCatalogDoc(
          doc.id,
          serializeCanonicalGlobalCatalogPatch(
            {
              gtin: cand.ean,
              doc_key_type: 'gtin',
              ...(cand.brand ?? eligibility.resolvedBrand
                ? { brand: cand.brand ?? eligibility.resolvedBrand }
                : {}),
              source: 'ean_oracle_cascade',
              updated_at: nowIso,
            },
            { existing: doc, docId: doc.id, nowIso, preserveManualOverride: true },
          ),
        );

        return {
          catalogId: doc.id,
          status: 'enriched',
          ean: cand.ean,
          provider: providerSpec.id,
          matchedProductName: cand.productName,
          matchedBrand: cand.brand ?? eligibility.resolvedBrand,
          collidedWithCatalogId: null,
          rejectionCode: null,
          reason: null,
          providersQueried,
          queriesExecuted,
          providerTelemetry,
          rejectionCounts,
        };
      }
    }
  }

  // Não mascarar falhas de HTTP/timeout em todos os provedores como simples `unmatched`
  if (!hadAnySuccessfulProviderResponse && hadAnyProviderTransportFailure) {
    return {
      catalogId: doc.id,
      status: 'error',
      ean: null,
      provider: null,
      matchedProductName: null,
      matchedBrand: null,
      collidedWithCatalogId: null,
      rejectionCode: null,
      reason: 'Todos os provedores do Oráculo de EAN falharam por HTTP/timeout.',
      providersQueried,
      queriesExecuted,
      providerTelemetry,
      rejectionCounts,
    };
  }

  return {
    catalogId: doc.id,
    status: 'unmatched',
    ean: null,
    provider: null,
    matchedProductName: null,
    matchedBrand: null,
    collidedWithCatalogId: null,
    rejectionCode: lastRejectionCode,
    reason: lastReason ?? 'Nenhum candidato aprovado nas 4 Travas de Master Data nas 3 redes auxiliares.',
    providersQueried,
    queriesExecuted,
    providerTelemetry,
    rejectionCounts,
  };
}

function recordSkippedReason(
  breakdown: EanOracleSkippedBreakdown,
  doc: Record<string, unknown>,
  taxonomyNode: ProductTaxonomyNodeDoc | null,
  rejectionCode: EanOracleGateRejectionCode | null,
): void {
  if (rejectionCode === 'weighable_or_hortifruti_blocked') {
    const categoriaMacro = readStr(doc, ['categoria_macro']) || taxonomyNode?.categoria_macro || '';
    const subcategoria = readStr(doc, ['subcategoria']) || taxonomyNode?.subcategoria || '';
    const productTypeKey =
      readStr(doc, ['product_type_key']) || taxonomyNode?.product_type_key || '';
    if (isHortifrutiContext({ categoriaMacro, subcategoria, productTypeKey })) {
      breakdown.skipped_hortifruti += 1;
    } else {
      breakdown.skipped_per_weight += 1;
    }
    return;
  }
  if (rejectionCode === 'missing_identifiable_measure') {
    breakdown.skipped_no_measure += 1;
    return;
  }
  if (rejectionCode === 'missing_identifiable_brand') {
    breakdown.skipped_no_brand += 1;
    return;
  }
  breakdown.skipped_out_of_scope += 1;
}

/**
 * Job administrativo em lote com concorrência controlada para enriquecer SKUs industrializados
 * sem EAN em `global_products_catalog` usando o Oráculo de EAN em cascata (Angeloni → Super Muffato → Giga).
 *
 * Regra de lote: itens `skipped` (pesáveis, Hortifrúti, sem medida ou sem marca identificável)
 * são filtrados ANTES de aplicar `batchLimit` (`limit`), de modo que o limite do lote contabilize
 * exclusivamente SKUs efetivamente consultados no Oráculo.
 */
export async function runEanOracleCascadeBatch(
  options?: {
    catalogIds?: ReadonlyArray<string>;
    limit?: number;
    offset?: number;
    concurrency?: number;
    scanLimit?: number;
  },
  deps?: EanOracleCascadeDeps,
): Promise<EanOracleBatchSummary> {
  const store = deps?.store ?? new FirestoreEanOracleStore();
  const nowFn = deps?.nowFn ?? (() => new Date());
  const startedAt = nowFn().toISOString();

  const limit = Math.max(
    1,
    Math.min(MAX_EAN_ORACLE_BATCH_LIMIT, Math.floor(options?.limit ?? DEFAULT_EAN_ORACLE_BATCH_LIMIT)),
  );
  const offset = Math.max(0, Math.floor(options?.offset ?? 0));
  const concurrency = Math.max(
    1,
    Math.min(
      MAX_EAN_ORACLE_CONCURRENCY,
      Math.floor(options?.concurrency ?? deps?.concurrency ?? DEFAULT_EAN_ORACLE_CONCURRENCY),
    ),
  );
  const scanLimit = Math.max(200, Math.min(5000, Math.floor(options?.scanLimit ?? 2500)));

  const [allCatalogDocs, taxonomyDocs] = await Promise.all([
    store.listCatalogDocs(scanLimit),
    store.listTaxonomyDocs(800),
  ]);

  const taxonomyByKey = new Map<string, ProductTaxonomyNodeDoc>();
  for (const node of taxonomyDocs) {
    if (node.product_type_key) {
      taxonomyByKey.set(node.product_type_key.trim().toLowerCase(), node);
    }
  }

  // Mapa completo de posse atual de EANs no catálogo para antiduplicidade O(1)
  const eanOwnersByCollisionKey = new Map<string, string>();
  for (const cDoc of allCatalogDocs) {
    const existing = extractValidIndustrializedGtin(cDoc.ean ?? cDoc.gtin);
    if (!existing) continue;
    const key = normalizeEanCollisionKey(existing);
    if (key && !eanOwnersByCollisionKey.has(key)) {
      eanOwnersByCollisionKey.set(key, cDoc.id);
    }
  }

  let candidatePool: Array<Record<string, unknown> & { id: string }>;
  if (options?.catalogIds && options.catalogIds.length > 0) {
    const byId = new Map(allCatalogDocs.map((d) => [d.id, d]));
    const resolved: Array<Record<string, unknown> & { id: string }> = [];
    for (const rawId of options.catalogIds) {
      const existing = byId.get(rawId) ?? (await store.getCatalogDoc(rawId));
      if (existing) resolved.push(existing);
    }
    candidatePool = resolved;
  } else {
    candidatePool = allCatalogDocs.filter(
      (doc) => !extractValidIndustrializedGtin(doc.ean ?? doc.gtin),
    );
  }

  candidatePool.sort((a, b) => a.id.localeCompare(b.id));

  const skippedBreakdown: EanOracleSkippedBreakdown = {
    skipped_per_weight: 0,
    skipped_hortifruti: 0,
    skipped_no_measure: 0,
    skipped_no_brand: 0,
    skipped_out_of_scope: 0,
  };
  let skippedIneligible = 0;

  const eligiblePool: Array<{
    doc: Record<string, unknown> & { id: string };
    taxonomyNode: ProductTaxonomyNodeDoc | null;
    eligibility: OracleEligibilityCheckResult;
  }> = [];

  for (const doc of candidatePool) {
    const ptk = readStr(doc, ['product_type_key']).toLowerCase();
    const taxonomyNode = ptk ? (taxonomyByKey.get(ptk) ?? null) : null;
    const eligibility = evaluateOracleIndustrializedEligibility(doc, taxonomyNode);

    if (!eligibility.eligible || !eligibility.resolvedBrand || !eligibility.resolvedMeasure) {
      skippedIneligible += 1;
      recordSkippedReason(skippedBreakdown, doc, taxonomyNode, eligibility.rejectionCode);
      continue;
    }

    const asciiQueries = buildEanOracleAsciiQueries({
      displayDescription: eligibility.displayDescription,
      expandedDescription: eligibility.expandedDescription,
      brand: eligibility.resolvedBrand,
      measure: eligibility.resolvedMeasure,
    });
    if (asciiQueries.length === 0) {
      skippedIneligible += 1;
      recordSkippedReason(skippedBreakdown, doc, taxonomyNode, 'missing_identifiable_brand');
      continue;
    }

    eligiblePool.push({ doc, taxonomyNode, eligibility });
  }

  const batchSlice = eligiblePool.slice(offset, offset + limit);
  const nextOffset = offset + batchSlice.length;
  const remainingMissingEan = Math.max(0, eligiblePool.length - nextOffset);

  const outcomes: Array<EanOracleSingleLookupResult | undefined> = new Array(batchSlice.length);
  let cursor = 0;

  const runWorker = async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= batchSlice.length) return;
      const item = batchSlice[idx]!;

      try {
        outcomes[idx] = await enrichSingleCatalogSkuViaEanOracle({
          doc: item.doc,
          taxonomyNode: item.taxonomyNode,
          eanOwnersByCollisionKey,
          deps: { ...deps, store },
          precomputedEligibility: item.eligibility,
        });
      } catch (err) {
        outcomes[idx] = {
          catalogId: item.doc.id,
          status: 'error',
          ean: null,
          provider: null,
          matchedProductName: null,
          matchedBrand: null,
          collidedWithCatalogId: null,
          rejectionCode: null,
          reason: err instanceof Error ? err.message : 'Erro inesperado no Oráculo de EAN.',
          providersQueried: [],
          queriesExecuted: [],
        };
      }
    }
  };

  if (batchSlice.length > 0) {
    const workerCount = Math.min(concurrency, batchSlice.length);
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  const finalOutcomes = outcomes.filter((o): o is EanOracleSingleLookupResult => Boolean(o));

  const enrichedByProvider: Record<EanOracleProviderId, number> = {
    angeloni: 0,
    supermuffato: 0,
    gigaatacado: 0,
  };
  const batchProviderTelemetry = createEmptyProviderTelemetryMap();
  const batchRejectionCounts: Partial<Record<EanOracleGateRejectionCode, number>> = {};
  let enrichedCount = 0;
  let collisionsFlagged = 0;
  let unmatchedCount = 0;
  let errorCount = 0;

  for (const out of finalOutcomes) {
    if (out.providerTelemetry) {
      for (const providerId of EAN_ORACLE_CASCADE_ORDER) {
        const src = out.providerTelemetry[providerId];
        const dst = batchProviderTelemetry[providerId];
        dst.requests += src.requests;
        dst.http_403_429 += src.http_403_429;
        dst.timeouts += src.timeouts;
        dst.http_other_errors += src.http_other_errors;
        dst.candidates_returned += src.candidates_returned;
      }
    }
    if (out.rejectionCounts) {
      for (const [rawCode, count] of Object.entries(out.rejectionCounts)) {
        if (typeof count === 'number' && count > 0) {
          const code = rawCode as EanOracleGateRejectionCode;
          batchRejectionCounts[code] = (batchRejectionCounts[code] ?? 0) + count;
        }
      }
    }

    if (out.status === 'enriched') {
      enrichedCount += 1;
      if (out.provider) {
        enrichedByProvider[out.provider] += 1;
      }
    } else if (out.status === 'collision_flagged_to_curation') {
      collisionsFlagged += 1;
    } else if (out.status === 'skipped_ineligible') {
      skippedIneligible += 1;
      skippedBreakdown.skipped_out_of_scope += 1;
    } else if (out.status === 'unmatched') {
      unmatchedCount += 1;
    } else {
      errorCount += 1;
    }
  }

  const processedInBatch =
    enrichedCount + collisionsFlagged + unmatchedCount + errorCount;

  const finishedAt = nowFn().toISOString();
  const summary: EanOracleBatchSummary = {
    ok: true,
    started_at: startedAt,
    finished_at: finishedAt,
    scanned_catalog_docs: allCatalogDocs.length,
    missing_ean_candidates: candidatePool.length,
    eligible_missing_ean: eligiblePool.length,
    processed_in_batch: processedInBatch,
    skipped_ineligible: skippedIneligible,
    skipped_breakdown: skippedBreakdown,
    enriched_count: enrichedCount,
    enriched_by_provider: enrichedByProvider,
    collisions_flagged_to_curation: collisionsFlagged,
    unmatched_count: unmatchedCount,
    error_count: errorCount,
    provider_telemetry: batchProviderTelemetry,
    rejection_counts: batchRejectionCounts,
    next_offset: nextOffset,
    remaining_missing_ean: remainingMissingEan,
    outcomes: finalOutcomes,
  };

  console.info(
    `[ean-oracle-cascade] scanned=${summary.scanned_catalog_docs} missing_ean=${summary.missing_ean_candidates} eligible=${summary.eligible_missing_ean} processed=${summary.processed_in_batch} enriched=${summary.enriched_count} (angeloni=${enrichedByProvider.angeloni}, muffato=${enrichedByProvider.supermuffato}, giga=${enrichedByProvider.gigaatacado}) collisions_curation=${summary.collisions_flagged_to_curation} skipped=${summary.skipped_ineligible} (skipped_per_weight=${skippedBreakdown.skipped_per_weight}, skipped_hortifruti=${skippedBreakdown.skipped_hortifruti}, skipped_no_measure=${skippedBreakdown.skipped_no_measure}, skipped_no_brand=${skippedBreakdown.skipped_no_brand}, skipped_out_of_scope=${skippedBreakdown.skipped_out_of_scope}) unmatched=${summary.unmatched_count} errors=${summary.error_count}`,
  );

  if (store.saveBatchStatus) {
    await store
      .saveBatchStatus({
        last_run_started_at: startedAt,
        last_run_finished_at: finishedAt,
        scanned_catalog_docs: summary.scanned_catalog_docs,
        missing_ean_candidates: summary.missing_ean_candidates,
        eligible_missing_ean: summary.eligible_missing_ean,
        processed_in_batch: summary.processed_in_batch,
        skipped_ineligible: summary.skipped_ineligible,
        skipped_breakdown: summary.skipped_breakdown,
        enriched_count: summary.enriched_count,
        enriched_by_provider: summary.enriched_by_provider,
        collisions_flagged_to_curation: summary.collisions_flagged_to_curation,
        unmatched_count: summary.unmatched_count,
        error_count: summary.error_count,
        provider_telemetry: summary.provider_telemetry,
        rejection_counts: summary.rejection_counts,
        next_offset: summary.next_offset,
        remaining_missing_ean: summary.remaining_missing_ean,
      })
      .catch(() => undefined);
  }

  return summary;
}
