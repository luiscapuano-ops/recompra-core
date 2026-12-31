import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { Firestore } from 'firebase-admin/firestore';
import { z } from 'zod';
import { getDb } from '../config/firebase.ts';
import {
  buildCurationSystemInstruction,
  buildGeminiClientOptions,
  callGeminiWithRetry,
  CURATION_GEMINI_MODEL,
  executeWithConfiguredGeminiClient,
  formatGeminiSdkErrorReason,
  isVertexAuthOrEndpointError,
} from '../engines/curationAiSuggester.ts';
import {
  buildCanonicalProductTypeKey,
  CANONICAL_BASAL_V6_SPECIAL_TAXONOMY_NODES,
  CANONICAL_NEW_37_TAXONOMY_NODES,
  CANONICAL_POF_CHILDREN_TAXONOMY_NODES,
  inferDefaultBasalDaysForNode,
  isExactOfficialCategoriaMacro,
  normalizeCanonicalStorageLocation,
  OBSOLETE_TAXONOMY_KEYS,
  OBSOLETE_TAXONOMY_NODE_MERGE_MAP,
  resolveObsoleteTaxonomyMergeTarget,
  sanitizeDefaultBasalDays,
} from '../engines/canonicalTaxonomy.ts';
import {
  classifyItemToMasterTaxonomy,
  findOfficialSpecializedNode,
  isValidCanonicalProductTypeKey,
  LEGACY_GENERIC_SPECIALIZED_KEYS,
  OFFICIAL_CATEGORIA_MACRO_LIST,
  OFFICIAL_SPECIALIZED_TAXONOMY_NODES,
  sanitizeCanonicalGenericName,
} from '../engines/taxonomy.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  CANONICAL_FUNCTIONAL_FAMILY_MAP,
  sanitizeFunctionalFamily,
} from '../engines/functionalFamilies.ts';
import {
  evaluateSupermarketScopeGate,
  isLowConfidenceFallbackSource,
  isMultiProductBundle,
} from '../engines/catalogQualityGates.ts';
import {
  DEFAULT_NETWORK_SLUGS,
  extractRetailerPathFromGpc,
  FirestoreStoreCategoryTreeStore,
  getRegisteredNetworkSlugs,
  getRegisteredStoreCategoryProviders,
  normalizeStoreCategoryPathString,
  type StoreCategoryProvider,
  type StoreCategoryTreeDoc,
  type StoreCategoryTreeStore,
} from './storeCategoryTreeService.ts';
import {
  renderPromptTemplate,
  resolveActivePrompt,
} from './promptRegistryService.ts';
import {
  BRAND_SENSITIVITY_VALUES,
  CONSUMPTION_BASE_UNITS,
  CULINARY_FORM_CLASSES,
  inferPhysicalTaxonomySpecForNode,
  sanitizeBrandSensitivity,
  sanitizeConsumptionBaseUnit,
  sanitizeCulinaryFormClass,
  sanitizePerCapitaDailyConsumption,
  sanitizeTypicalNetQuantityBase,
  type BrandSensitivity,
  type ConsumptionBaseUnit,
  type CulinaryFormClass,
} from '../engines/taxonomyPhysicalConsumption.ts';

export const PRODUCT_TAXONOMY_COLLECTION = 'product_taxonomy';
export const GLOBAL_CATALOG_COLLECTION = 'global_products_catalog';

export const PRICE_BASIS_VALUES = ['PER_PACK', 'PER_WEIGHT', 'PER_VOLUME'] as const;
export type PriceBasis = (typeof PRICE_BASIS_VALUES)[number];

export const DIMENSIONAL_UNIT_VALUES = ['un', 'kg', 'L'] as const;
export type DimensionalUnit = (typeof DIMENSIONAL_UNIT_VALUES)[number];

export interface DimensionalProfile {
  price_basis: PriceBasis;
  unit: DimensionalUnit;
  typical_unit_weight_kg?: number;
  typical_net_quantity_base?: number;
  base_unit?: ConsumptionBaseUnit;
}

export type MappedStoreCategories = Record<string, string[]>;

export const BASAL_RULER_DIMENSIONS = [
  'none',
  'breakfast',
  'homeOffice',
  'fitness',
  'sweets',
  'coffee',
  'water',
  'soda',
  'juice',
  'beer',
  'wine',
  'cats',
  'dogs',
  'babies',
  'children',
  'adult_women',
] as const;

export type BasalRulerDimension = (typeof BASAL_RULER_DIMENSIONS)[number];

export interface BasalNodeConfig {
  enabled: boolean;
  ruler_dimension: BasalRulerDimension;
  min_rating: number;
  default_dose: number;
  default_unit: 'UN' | 'KG' | 'L';
}

export interface ManualCommercialFields {
  mapped_store_categories?: boolean;
  search_aliases?: boolean;
  dimensional_profile?: boolean;
  default_basal_days?: boolean;
  per_capita_daily_consumption?: boolean;
  brand_sensitivity?: boolean;
  culinary_form_class?: boolean;
  basal_config?: boolean;
  functional_family?: boolean;
}

export interface ProductTaxonomyNodeDoc {
  id: string;
  product_type_key: string;
  produto_generico: string;
  product_type_label: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: string;
  default_basal_days?: number;
  per_capita_daily_consumption?: number;
  consumption_base_unit?: ConsumptionBaseUnit;
  brand_sensitivity?: BrandSensitivity;
  culinary_form_class?: CulinaryFormClass;
  reference_price_median?: number | null;
  p25_price?: number | null;
  p75_price?: number | null;
  basal_config?: BasalNodeConfig | null;
  functional_family?: string | null;
  active?: boolean;
  quotable?: boolean;
  non_recurring?: boolean;
  mapped_store_categories?: MappedStoreCategories;
  mapped_tree_versions?: Record<string, string>;
  search_aliases?: string[];
  negative_keywords?: string[];
  excluded_terms?: string[];
  dimensional_profile?: DimensionalProfile;
  manual_override?: boolean;
  manual_commercial_override?: boolean;
  manual_commercial_fields?: ManualCommercialFields;
  commercial_enriched_at?: string | null;
  commercial_enrichment_model?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface HydratedTaxonomyCommercialNode extends ProductTaxonomyNodeDoc {
  sku_count: number;
  observed_gpc_paths: MappedStoreCategories;
  persisted_in_product_taxonomy: boolean;
  has_persisted_basal_days?: boolean;
}

export interface CommercialEnrichmentRequestedFields {
  mapDepartments: boolean;
  generateAliases: boolean;
  generateDimensional: boolean;
}

export interface CommercialEnrichmentSuggestion {
  mapped_store_categories?: MappedStoreCategories;
  search_aliases?: string[];
  negative_keywords?: string[];
  dimensional_profile?: DimensionalProfile;
}

export type CommercialEnrichmentAiFn = (params: {
  node: HydratedTaxonomyCommercialNode;
  candidatePathsByNetwork: Record<string, string[]>;
  networkSlugs: ReadonlyArray<string>;
  requestedFields?: CommercialEnrichmentRequestedFields;
}) => Promise<CommercialEnrichmentSuggestion>;

export interface ProductTaxonomyStore {
  listTaxonomyNodes(limit?: number): Promise<ProductTaxonomyNodeDoc[]>;
  getTaxonomyNode(docId: string): Promise<ProductTaxonomyNodeDoc | null>;
  saveTaxonomyNode(docId: string, data: Record<string, unknown>): Promise<void>;
  listCatalogSummary(limit?: number): Promise<Array<Record<string, unknown> & { id: string }>>;
}

export interface EnrichTaxonomyBatchParams {
  limit?: number;
  offset?: number;
  onlyMissing?: boolean;
  /** Quando true, força o remapeamento e reenriquecimento de todos os nós não bloqueados manualmente. */
  force?: boolean;
  targetIds?: ReadonlyArray<string>;
  concurrency?: number;
}

export interface EnrichTaxonomyBatchResult {
  processedInBatch: number;
  totalTarget: number;
  nextOffset: number;
  done: boolean;
  model: string;
  force: boolean;
  stats: {
    enriched: number;
    mappedDepartments: number;
    skippedIdempotent: number;
    preservedManual: number;
    failed: number;
  };
  queueSummary: {
    totalNodes: number;
    alreadyEnriched: number;
    preservedManual: number;
  };
  sampleErrors: string[];
}

export const DimensionalProfileSchema = z.object({
  price_basis: z.enum(PRICE_BASIS_VALUES),
  unit: z.enum(DIMENSIONAL_UNIT_VALUES),
  typical_unit_weight_kg: z
    .number()
    .finite()
    .min(0.005, 'Peso típico mínimo é 0.005 kg.')
    .max(100, 'Peso típico máximo é 100 kg.')
    .optional(),
  typical_net_quantity_base: z
    .number()
    .finite()
    .min(0.001, 'Quantidade líquida típica mínima é 0.001.')
    .max(500, 'Quantidade líquida típica máxima é 500.')
    .optional(),
  base_unit: z.enum(CONSUMPTION_BASE_UNITS).optional(),
});

export const BasalNodeConfigSchema = z.object({
  enabled: z.boolean().default(true),
  ruler_dimension: z.enum(BASAL_RULER_DIMENSIONS).default('none'),
  min_rating: z.coerce.number().int().min(0).max(3).default(1),
  default_dose: z.coerce.number().finite().min(0.1).max(50).default(1),
  default_unit: z.enum(['UN', 'KG', 'L']).default('UN'),
});

export const ManualTaxonomyNodeUpdateSchema = z.object({
  product_type_key: z.string().trim().min(1).max(160).optional(),
  produto_generico: z.string().trim().min(1).max(120).optional(),
  categoria_macro: z.string().trim().max(120).optional(),
  subcategoria: z.string().trim().max(120).optional(),
  onde_guardamos_efetivo: z.string().trim().max(120).optional(),
  default_basal_days: z.coerce
    .number()
    .int('Ciclo basal padrão deve ser um número inteiro de dias.')
    .min(1, 'Ciclo basal padrão mínimo é 1 dia.')
    .max(365, 'Ciclo basal padrão máximo é 365 dias.')
    .optional(),
  per_capita_daily_consumption: z.coerce
    .number()
    .finite('per_capita_daily_consumption deve ser numérico.')
    .min(0.0001, 'Consumo per capita diário mínimo é 0.0001.')
    .max(100, 'Consumo per capita diário máximo é 100.')
    .optional(),
  consumption_base_unit: z.enum(CONSUMPTION_BASE_UNITS).optional(),
  brand_sensitivity: z.enum(BRAND_SENSITIVITY_VALUES).optional(),
  culinary_form_class: z.enum(CULINARY_FORM_CLASSES).optional(),
  basal_config: BasalNodeConfigSchema.nullable().optional(),
  functional_family: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9_]{2,64}$/, 'functional_family deve ser um identificador snake_case válido.')
    .nullable()
    .optional(),
  active: z.boolean().optional(),
  mapped_store_categories: z
    .record(
      z.string().trim().regex(/^[a-z0-9_-]{2,40}$/),
      z.array(z.string().trim().min(1).max(240)).max(25),
    )
    .optional(),
  search_aliases: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  negative_keywords: z.array(z.string().trim().min(1).max(120)).max(40).optional(),
  excluded_terms: z.array(z.string().trim().min(1).max(120)).max(40).optional(),
  dimensional_profile: DimensionalProfileSchema.nullable().optional(),
});

export const CreateTaxonomyNodeSchema = z.object({
  product_type_key: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^[a-z0-9_]+__[a-z0-9_]+$/,
      'product_type_key deve seguir o formato canônico subcategoria_slug__produto_generico_slug.',
    )
    .max(160)
    .optional(),
  categoria_macro: z
    .string()
    .trim()
    .refine((v) => isExactOfficialCategoriaMacro(v), {
      message: 'categoria_macro deve ser exatamente uma das 11 categorias macro oficiais.',
    }),
  subcategoria: z.string().trim().min(2, 'subcategoria é obrigatória.').max(120),
  produto_generico: z.string().trim().min(2, 'produto_generico é obrigatório.').max(120),
  onde_guardamos_efetivo: z.string().trim().min(2, 'onde_guardamos_efetivo é obrigatório.').max(120),
  default_basal_days: z.coerce
    .number()
    .int('Ciclo basal padrão deve ser um inteiro de dias.')
    .min(1, 'Ciclo basal padrão mínimo é 1 dia.')
    .max(365, 'Ciclo basal padrão máximo é 365 dias.')
    .optional(),
  per_capita_daily_consumption: z.coerce
    .number()
    .finite('per_capita_daily_consumption deve ser numérico.')
    .min(0.0001, 'Consumo per capita diário mínimo é 0.0001.')
    .max(100, 'Consumo per capita diário máximo é 100.')
    .optional(),
  consumption_base_unit: z.enum(CONSUMPTION_BASE_UNITS).optional(),
  brand_sensitivity: z.enum(BRAND_SENSITIVITY_VALUES).optional(),
  culinary_form_class: z.enum(CULINARY_FORM_CLASSES).optional(),
  basal_config: BasalNodeConfigSchema.nullable().optional(),
  functional_family: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9_]{2,64}$/, 'functional_family deve ser um identificador snake_case válido.')
    .nullable()
    .optional(),
  dimensional_profile: DimensionalProfileSchema.nullable().optional(),
  search_aliases: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  auto_enrich_networks: z.boolean().optional().default(true),
  active: z.boolean().optional().default(true),
  reactivate_if_exists: z.boolean().optional().default(false),
});

export const SuggestTaxonomyNodeMetadataSchema = z.object({
  categoria_macro: z
    .string()
    .trim()
    .refine((v) => isExactOfficialCategoriaMacro(v), {
      message: 'categoria_macro deve ser exatamente uma das 11 categorias macro oficiais.',
    }),
  subcategoria: z.string().trim().min(2, 'subcategoria é obrigatória.').max(120),
  produto_generico: z.string().trim().min(2, 'produto_generico é obrigatório.').max(120),
});

const STOP_WORDS = new Set([
  'de',
  'da',
  'do',
  'das',
  'dos',
  'e',
  'em',
  'para',
  'com',
  'sem',
  'por',
  'no',
  'na',
  'nos',
  'nas',
  'a',
  'o',
  'as',
  'os',
]);

function normalizeForCompare(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeSearchTerms(raw: string): string[] {
  return normalizeForCompare(raw)
    .replace(/>/g, ' ')
    .split(' ')
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

function readStr(doc: Record<string, unknown>, keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const val = doc[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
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
  }
  return null;
}

export function createEmptyMappedStoreCategories(
  networkSlugs: ReadonlyArray<string> = getRegisteredNetworkSlugs(),
): MappedStoreCategories {
  const out: MappedStoreCategories = {};
  for (const slug of DEFAULT_NETWORK_SLUGS) {
    out[slug] = [];
  }
  for (const slug of networkSlugs) {
    if (!out[slug]) out[slug] = [];
  }
  return out;
}

export function sanitizeMappedStoreCategories(
  raw: unknown,
  networkSlugs: ReadonlyArray<string> = getRegisteredNetworkSlugs(),
): MappedStoreCategories | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const result = createEmptyMappedStoreCategories(networkSlugs);
  let hasAnyKey = false;

  for (const [slug, paths] of Object.entries(raw as Record<string, unknown>)) {
    const cleanSlug = slug.trim().toLowerCase();
    if (!/^[a-z0-9_-]{2,40}$/.test(cleanSlug)) continue;
    hasAnyKey = true;
    if (!Array.isArray(paths)) continue;
    const seen = new Set<string>();
    const cleanList: string[] = [];
    for (const entry of paths) {
      if (typeof entry !== 'string') continue;
      const trimmed = entry.replace(/\s+/g, ' ').trim();
      if (!trimmed) continue;
      const key = normalizeForCompare(trimmed);
      if (seen.has(key)) continue;
      seen.add(key);
      cleanList.push(trimmed);
      if (cleanList.length >= 12) break;
    }
    result[cleanSlug] = cleanList;
  }

  return hasAnyKey ? result : undefined;
}

export interface TaxonomyPriceQuartiles {
  reference_price_median: number | null;
  p25_price: number | null;
  p75_price: number | null;
}

export interface StoreSkuPriceSampleInput {
  mapped_product_type_key: string | null;
  price: number | null;
  in_stock?: boolean;
  network?: string | null;
  store_product_name?: string | null;
  measurement_unit?: string | null;
  unit_multiplier?: number | null;
  is_internal_weighable_ean?: boolean;
}

const STORE_SKU_PRICE_QUARTILES_CACHE_TTL_MS = 30 * 60 * 1000;
const STORE_SKU_PRICE_QUARTILES_SUMMARY_TTL_MS = 60 * 60 * 1000;
export const STORE_SKU_PRICE_QUARTILES_SUMMARY_COLLECTION = 'config';
export const STORE_SKU_PRICE_QUARTILES_SUMMARY_DOC_ID = 'store_sku_price_quartiles_summary';
const STORE_SKU_INDEX_COLLECTION_NAME = 'store_sku_index';

let cachedStoreSkuPriceQuartiles: {
  cacheVersion: number;
  expiresAtMs: number;
  byTaxonomyKey: Map<string, TaxonomyPriceQuartiles>;
} | null = null;

let inFlightStoreSkuPriceQuartilesPromise: Promise<Map<string, TaxonomyPriceQuartiles>> | null =
  null;

let commercialRulesCacheVersion = 1;

export function getCommercialRulesCacheVersion(): number {
  return commercialRulesCacheVersion;
}

export function invalidateCommercialRulesCache(): number {
  commercialRulesCacheVersion += 1;
  cachedStoreSkuPriceQuartiles = null;
  inFlightStoreSkuPriceQuartilesPromise = null;
  return commercialRulesCacheVersion;
}

/**
 * Perfis dimensionais canônicos corrigidos pela higienização da Taxonomia Mestre:
 * molhos pastosos/cremosos vendidos em gramas e frutas congeladas devem usar
 * `PER_PACK` em `kg` com peso típico realista (jamais `PER_VOLUME` em `L`).
 */
export const DIMENSIONAL_HYGIENE_OVERRIDES: Readonly<Record<string, DimensionalProfile>> = {
  molhos_e_temperos__ketchup: {
    price_basis: 'PER_PACK',
    unit: 'kg',
    typical_unit_weight_kg: 0.4,
  },
  molhos_e_temperos__mostarda: {
    price_basis: 'PER_PACK',
    unit: 'kg',
    typical_unit_weight_kg: 0.2,
  },
  molhos_e_temperos__molho_pesto: {
    price_basis: 'PER_PACK',
    unit: 'kg',
    typical_unit_weight_kg: 0.19,
  },
  frutas_e_polpas_congeladas__mirtilo_congelado: {
    price_basis: 'PER_PACK',
    unit: 'kg',
    typical_unit_weight_kg: 0.3,
  },
  frutas_e_polpas_congeladas__morango_congelado: {
    price_basis: 'PER_PACK',
    unit: 'kg',
    typical_unit_weight_kg: 0.5,
  },
  lava_loucas__detergente_para_maquina_de_lavar_loucas: {
    price_basis: 'PER_PACK',
    unit: 'kg',
    typical_unit_weight_kg: 0.45,
  },
};

/**
 * Termos ruidosos, abreviações fiscais truncadas, erros de digitação, palavras inventadas
 * ou nomes de marcas que jamais devem constar em `search_aliases`.
 */
const NOISY_SEARCH_ALIAS_TOKENS: ReadonlySet<string> = new Set([
  'vege',
  'mela',
  'mitky',
  'mitky proteico',
  'ketup',
  'veja',
]);

/**
 * Sinônimos excessivamente genéricos proibidos em nós específicos por invadirem outros nós
 * canônicos (ex.: "queijo fatiado" em Queijo Mussarela colide com Queijo Prato/Minas).
 */
const OVERLY_GENERIC_ALIASES_BY_NODE_KEY: Readonly<Record<string, ReadonlySet<string>>> = {
  queijos__queijo_mussarela: new Set(['queijo fatiado', 'queijo']),
  queijos__queijo_prato: new Set(['queijo fatiado', 'queijo']),
  queijos__queijo_minas: new Set(['queijo fatiado', 'queijo']),
  queijos__queijo_parmesao: new Set(['queijo fatiado', 'queijo']),
};

/**
 * Fallback limpo de aliases quando a remoção de termos ruidosos deixar um nó higienizado
 * com menos de 2 termos.
 */
const HYGIENE_FALLBACK_ALIASES_BY_NODE_KEY: Readonly<Record<string, ReadonlyArray<string>>> = {
  limpadores_multiuso__limpador_multiuso: [
    'multiuso',
    'limpador geral',
    'limpa tudo',
    'limpador multiuso liquido',
  ],
  molhos_e_temperos__ketchup: [
    'catchup',
    'molho de tomate temperado',
    'ketchup tradicional',
  ],
  queijos__queijo_mussarela: [
    'mussarela',
    'queijo mozarela',
    'mussarela fatiada',
  ],
  bebidas_proteicas__bebida_proteica: [
    'shake proteico',
    'whey ready to drink',
    'bebida lactea com proteina',
    'suplemento liquido',
  ],
};

export interface DimensionalValidationContext {
  product_type_key?: string;
  produto_generico?: string;
  subcategoria?: string;
  categoria_macro?: string;
}

/**
 * Retorna true quando o nó representa um molho pastoso/cremoso vendido em gramas,
 * fruta congelada ou item sólido/pastoso que JAMAIS pode receber `PER_VOLUME` (`L`).
 */
export function isNonLiquidVolumeDisallowedNode(
  context?: DimensionalValidationContext,
): boolean {
  if (!context) return false;
  const key = (context.product_type_key ?? '').trim().toLowerCase();
  if (key && DIMENSIONAL_HYGIENE_OVERRIDES[key]) {
    return true;
  }

  const combined = normalizeForCompare(
    [
      context.product_type_key?.replace(/__/g, ' ').replace(/_/g, ' '),
      context.produto_generico,
      context.subcategoria,
      context.categoria_macro,
    ]
      .filter(Boolean)
      .join(' '),
  );
  if (!combined) return false;

  // Detergente em pó / tablete / cápsula / pod para máquina de lavar louças jamais usa PER_VOLUME (L)
  if (
    /\b(?:maquina|em\s+po|powder|tablete(?:s)?|capsula(?:S)?|pod(?:s)?|pastilha(?:s)?|automatica)\b/i.test(
      combined,
    ) &&
    /\b(?:detergente|lava\s*loucas?)\b/.test(combined)
  ) {
    return true;
  }

  // Líquidos explícitos permanecem permitidos para PER_VOLUME (L)
  if (
    /\b(?:suco|agua|leite|bebida|refrigerante|cerveja|vinho|espumante|azeite|oleo|vinagre|shoyu|molho ingles|molho de pimenta liquido|detergente|amaciante|desinfetante|agua sanitaria|sabao liquido|limpador multiuso|shampoo|condicionador|sabonete liquido|cha pronto|kombucha|isotonico|energetico)\b/.test(
      combined,
    ) &&
    !/\b(?:ketchup|catchup|mostarda|maionese|pesto|mirtilo|morango|fruta congelada|polpa congelada|extrato de tomate|tempero|condimento)\b/.test(
      combined,
    )
  ) {
    return false;
  }

  // Molhos pastosos/cremosos vendidos em gramas
  if (
    /\b(?:ketchup|catchup|mostarda|maionese|pesto|extrato de tomate|pasta de amendoim|creme de avela|geleia|requeijao|cream cheese|creme de ricota|manteiga|margarina|homus|hummus|pate|antepasto|tempero|condimento)\b/.test(
      combined,
    )
  ) {
    return true;
  }

  // Frutas congeladas e alimentos sólidos vendidos em gramas/kg
  if (
    /\b(?:mirtilo congelado|morango congelado|frutas? e polpas? congeladas?|fruta congelada|frutas congeladas)\b/.test(
      combined,
    )
  ) {
    return true;
  }

  return false;
}

export function sanitizeSearchAliases(
  raw: unknown,
  canonicalName?: string,
  options?: {
    productTypeKey?: string;
    maxItems?: number;
    forbiddenAliases?: ReadonlySet<string>;
  },
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const canonicalNorm = canonicalName ? normalizeForCompare(canonicalName) : '';
  const keyLower = options?.productTypeKey?.trim().toLowerCase() ?? '';
  const nodeOverlyGeneric = keyLower ? OVERLY_GENERIC_ALIASES_BY_NODE_KEY[keyLower] : undefined;
  const maxItems = Math.max(1, Math.min(12, options?.maxItems ?? 12));
  const seen = new Set<string>();
  const clean: string[] = [];

  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.replace(/\s+/g, ' ').trim();
    if (trimmed.length < 2 || trimmed.length > 80) continue;
    const norm = normalizeForCompare(trimmed);
    if (!norm || norm === canonicalNorm || seen.has(norm)) continue;
    // Bloqueia abreviações truncadas/ruído fiscal/typos conhecidos e marcas vazadas
    if (NOISY_SEARCH_ALIAS_TOKENS.has(norm)) continue;
    const tokens = norm.split(' ').filter(Boolean);
    if (tokens.length === 0 || tokens.some((tok) => NOISY_SEARCH_ALIAS_TOKENS.has(tok))) continue;
    if (!/[a-z]{2,}/.test(norm)) continue;
    // Bloqueia sinônimos excessivamente genéricos que colidem com outros nós
    if (nodeOverlyGeneric?.has(norm)) continue;
    if (options?.forbiddenAliases?.has(norm)) continue;

    seen.add(norm);
    clean.push(trimmed);
    if (clean.length >= maxItems) break;
  }
  return clean;
}

export function sanitizeDimensionalProfile(
  raw: unknown,
  context?: DimensionalValidationContext,
): DimensionalProfile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const rawBasisCandidate =
    typeof rec.price_basis === 'string'
      ? rec.price_basis
      : typeof rec.pricing_basis === 'string'
        ? rec.pricing_basis
        : '';
  const rawUnitCandidate =
    typeof rec.unit === 'string'
      ? rec.unit
      : typeof rec.canonical_unit === 'string'
        ? rec.canonical_unit
        : '';
  const rawBasis = rawBasisCandidate.trim().toUpperCase();
  const rawUnit = rawUnitCandidate.trim();

  let priceBasis: PriceBasis | null =
    rawBasis === 'PER_PACK' || rawBasis === 'PER_WEIGHT' || rawBasis === 'PER_VOLUME'
      ? rawBasis
      : null;

  let normalizedUnit: DimensionalUnit | null =
    rawUnit.toLowerCase() === 'un'
      ? 'un'
      : rawUnit.toLowerCase() === 'kg'
        ? 'kg'
        : rawUnit.toLowerCase() === 'l' || rawUnit.toLowerCase() === 'lt'
          ? 'L'
          : null;

  if (!priceBasis || !normalizedUnit) return undefined;

  const rawWeight = rec.typical_unit_weight_kg;
  let typicalWeight: number | undefined;
  if (typeof rawWeight === 'number' && Number.isFinite(rawWeight) && rawWeight >= 0.005 && rawWeight <= 100) {
    typicalWeight = Math.round(rawWeight * 1000) / 1000;
  }

  const rawNetQty = sanitizeTypicalNetQuantityBase(rec.typical_net_quantity_base);
  let baseUnit = sanitizeConsumptionBaseUnit(rec.base_unit);

  // Validação estrita de coerência dimensional:
  // `PER_VOLUME` (`L`) é permitido EXCLUSIVAMENTE para líquidos medidos em ml/L.
  // Molhos pastosos/cremosos (ketchup, mostarda, maionese, pesto) e frutas congeladas
  // vendidos em gramas são convertidos automaticamente para `PER_PACK` (`kg`).
  if (priceBasis === 'PER_VOLUME' && isNonLiquidVolumeDisallowedNode(context)) {
    const keyLower = context?.product_type_key?.trim().toLowerCase() ?? '';
    const override = keyLower ? DIMENSIONAL_HYGIENE_OVERRIDES[keyLower] : undefined;
    priceBasis = 'PER_PACK';
    normalizedUnit = 'kg';
    baseUnit = 'kg';
    if (typicalWeight === undefined && override?.typical_unit_weight_kg !== undefined) {
      typicalWeight = override.typical_unit_weight_kg;
    }
  } else if (priceBasis === 'PER_VOLUME' && normalizedUnit !== 'L') {
    normalizedUnit = 'L';
    baseUnit = 'l';
  }

  const resolvedBaseUnit: ConsumptionBaseUnit =
    baseUnit ?? (normalizedUnit === 'L' ? 'l' : normalizedUnit === 'kg' ? 'kg' : 'un');
  const resolvedNetQty =
    rawNetQty ?? (resolvedBaseUnit === 'kg' && typicalWeight !== undefined ? typicalWeight : undefined);

  return {
    price_basis: priceBasis,
    unit: normalizedUnit,
    ...(typicalWeight !== undefined ? { typical_unit_weight_kg: typicalWeight } : {}),
    ...(resolvedNetQty !== undefined ? { typical_net_quantity_base: resolvedNetQty } : {}),
    base_unit: resolvedBaseUnit,
  };
}

function sanitizePositivePrice(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw < 50000) {
    return Math.round(raw * 100) / 100;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw.replace(',', '.').trim());
    if (Number.isFinite(parsed) && parsed > 0 && parsed < 50000) {
      return Math.round(parsed * 100) / 100;
    }
  }
  return null;
}

function sanitizeTermList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || cleaned.length > 120 || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 40) break;
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeTaxonomyNodeDoc(
  id: string,
  raw: Record<string, unknown>,
  meta?: { createTime?: { toDate: () => Date }; updateTime?: { toDate: () => Date } },
): ProductTaxonomyNodeDoc {
  const productTypeKey =
    readStr(raw, ['product_type_key', 'canonical_key', 'key']) || id;
  const produtoGenerico =
    readStr(raw, ['produto_generico', 'product_type_label', 'nome', 'label']) ||
    productTypeKey.split('__').pop()?.replace(/_/g, ' ') ||
    id;

  const categoriaMacro = readStr(raw, ['categoria_macro', 'macro']);
  const subcategoria = readStr(raw, ['subcategoria', 'subcategory']);
  const mapped = sanitizeMappedStoreCategories(raw.mapped_store_categories);
  const aliases = sanitizeSearchAliases(raw.search_aliases, produtoGenerico, {
    productTypeKey,
  });
  const negativeKeywords = sanitizeTermList(raw.negative_keywords);
  const excludedTerms = sanitizeTermList(raw.excluded_terms);
  const dimensional = sanitizeDimensionalProfile(raw.dimensional_profile, {
    product_type_key: productTypeKey,
    produto_generico: produtoGenerico,
    subcategoria,
    categoria_macro: categoriaMacro,
  });

  const manualFieldsRaw =
    raw.manual_commercial_fields && typeof raw.manual_commercial_fields === 'object'
      ? (raw.manual_commercial_fields as Record<string, unknown>)
      : undefined;

  const manualFields: ManualCommercialFields | undefined = manualFieldsRaw
    ? {
        ...(manualFieldsRaw.mapped_store_categories === true
          ? { mapped_store_categories: true }
          : {}),
        ...(manualFieldsRaw.search_aliases === true ? { search_aliases: true } : {}),
        ...(manualFieldsRaw.dimensional_profile === true ? { dimensional_profile: true } : {}),
        ...(manualFieldsRaw.default_basal_days === true ? { default_basal_days: true } : {}),
        ...(manualFieldsRaw.per_capita_daily_consumption === true
          ? { per_capita_daily_consumption: true }
          : {}),
        ...(manualFieldsRaw.brand_sensitivity === true ? { brand_sensitivity: true } : {}),
        ...(manualFieldsRaw.culinary_form_class === true ? { culinary_form_class: true } : {}),
        ...(manualFieldsRaw.basal_config === true ? { basal_config: true } : {}),
        ...(manualFieldsRaw.functional_family === true ? { functional_family: true } : {}),
      }
    : undefined;

  const defaultBasalDays = sanitizeDefaultBasalDays(raw.default_basal_days);
  const perCapitaDaily = sanitizePerCapitaDailyConsumption(raw.per_capita_daily_consumption);
  const consumptionBaseUnit = sanitizeConsumptionBaseUnit(raw.consumption_base_unit);
  const brandSensitivity = sanitizeBrandSensitivity(raw.brand_sensitivity);
  const culinaryFormClass = sanitizeCulinaryFormClass(raw.culinary_form_class);
  const referencePriceMedian = sanitizePositivePrice(raw.reference_price_median);
  const p25Price = sanitizePositivePrice(raw.p25_price);
  const p75Price = sanitizePositivePrice(raw.p75_price);
  const basalConfig = sanitizeBasalNodeConfig(raw.basal_config);
  const functionalFamily =
    raw.functional_family === null
      ? null
      : sanitizeFunctionalFamily(raw.functional_family) ?? undefined;
  const active = raw.active !== false;

  const mappedVersionsRaw =
    raw.mapped_tree_versions &&
    typeof raw.mapped_tree_versions === 'object' &&
    !Array.isArray(raw.mapped_tree_versions)
      ? (raw.mapped_tree_versions as Record<string, unknown>)
      : undefined;
  let mappedTreeVersions: Record<string, string> | undefined;
  if (mappedVersionsRaw) {
    const cleanVersions: Record<string, string> = {};
    for (const [k, v] of Object.entries(mappedVersionsRaw)) {
      if (typeof v === 'string' && v.trim().length > 0 && /^[a-z0-9_-]{2,40}$/.test(k)) {
        cleanVersions[k] = v.trim();
      }
    }
    if (Object.keys(cleanVersions).length > 0) {
      mappedTreeVersions = cleanVersions;
    }
  }

  return {
    id,
    product_type_key: productTypeKey,
    produto_generico: produtoGenerico,
    product_type_label: readStr(raw, ['product_type_label']) || produtoGenerico,
    categoria_macro: readStr(raw, ['categoria_macro']),
    subcategoria: readStr(raw, ['subcategoria']),
    onde_guardamos_efetivo: readStr(raw, ['onde_guardamos_efetivo', 'comodo', 'onde_guardamos']),
    ...(defaultBasalDays !== undefined ? { default_basal_days: defaultBasalDays } : {}),
    ...(perCapitaDaily !== undefined
      ? { per_capita_daily_consumption: perCapitaDaily }
      : {}),
    ...(consumptionBaseUnit !== undefined
      ? { consumption_base_unit: consumptionBaseUnit }
      : {}),
    ...(brandSensitivity !== undefined ? { brand_sensitivity: brandSensitivity } : {}),
    ...(culinaryFormClass !== undefined ? { culinary_form_class: culinaryFormClass } : {}),
    ...(raw.reference_price_median !== undefined
      ? { reference_price_median: referencePriceMedian }
      : {}),
    ...(raw.p25_price !== undefined ? { p25_price: p25Price } : {}),
    ...(raw.p75_price !== undefined ? { p75_price: p75Price } : {}),
    ...(basalConfig !== undefined ? { basal_config: basalConfig } : {}),
    ...(functionalFamily !== undefined ? { functional_family: functionalFamily } : {}),
    active,
    ...(raw.quotable === false ? { quotable: false } : raw.quotable === true ? { quotable: true } : {}),
    ...(raw.non_recurring === true ? { non_recurring: true } : {}),
    ...(mapped ? { mapped_store_categories: mapped } : {}),
    ...(mappedTreeVersions ? { mapped_tree_versions: mappedTreeVersions } : {}),
    ...(aliases !== undefined ? { search_aliases: aliases } : {}),
    ...(negativeKeywords !== undefined ? { negative_keywords: negativeKeywords } : {}),
    ...(excludedTerms !== undefined ? { excluded_terms: excludedTerms } : {}),
    ...(dimensional ? { dimensional_profile: dimensional } : {}),
    manual_override: raw.manual_override === true,
    manual_commercial_override: raw.manual_commercial_override === true || raw.manual_override === true,
    ...(manualFields ? { manual_commercial_fields: manualFields } : {}),
    commercial_enriched_at: toIsoOrNull(raw.commercial_enriched_at),
    commercial_enrichment_model: readStr(raw, ['commercial_enrichment_model']) || null,
    created_at:
      toIsoOrNull(raw.created_at ?? raw.createdAt) ??
      (meta?.createTime ? toIsoOrNull(meta.createTime) : null),
    updated_at:
      toIsoOrNull(raw.updated_at ?? raw.updatedAt) ??
      (meta?.updateTime ? toIsoOrNull(meta.updateTime) : null),
  };
}

export class FirestoreProductTaxonomyStore implements ProductTaxonomyStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listTaxonomyNodes(limit = 1000): Promise<ProductTaxonomyNodeDoc[]> {
    const snap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).limit(limit).get();
    return snap.docs.map((doc) =>
      normalizeTaxonomyNodeDoc(
        doc.id,
        (doc.data() as Record<string, unknown> | undefined) ?? {},
        { createTime: doc.createTime, updateTime: doc.updateTime },
      ),
    );
  }

  async getTaxonomyNode(docId: string): Promise<ProductTaxonomyNodeDoc | null> {
    const snap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).doc(docId).get();
    if (!snap.exists) return null;
    return normalizeTaxonomyNodeDoc(
      snap.id,
      (snap.data() as Record<string, unknown> | undefined) ?? {},
      { createTime: snap.createTime, updateTime: snap.updateTime },
    );
  }

  async saveTaxonomyNode(docId: string, data: Record<string, unknown>): Promise<void> {
    await this.db
      .collection(PRODUCT_TAXONOMY_COLLECTION)
      .doc(docId)
      .set(data, { merge: true });
  }

  async listCatalogSummary(limit = 1000): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db.collection(GLOBAL_CATALOG_COLLECTION).limit(limit).get();
    return snap.docs.map((doc) => ({
      id: doc.id,
      ...((doc.data() as Record<string, unknown> | undefined) ?? {}),
    }));
  }
}

/**
 * Hidrata a lista consolidada de nós da Taxonomia Mestre (`product_taxonomy`) combinando:
 * 1) Documentos persistidos em `product_taxonomy`;
 * 2) Nós canônicos (`product_type_key`) observados em `global_products_catalog`, incluindo
 *    contagem de SKUs e caminhos varejistas já observados em `GPC (Isolado)`.
 */
export async function loadHydratedTaxonomyCommercialNodes(options?: {
  taxonomyStore?: ProductTaxonomyStore;
  providers?: ReadonlyArray<StoreCategoryProvider>;
  includeOfficialSpecializedSeeds?: boolean;
  includeCatalogSummary?: boolean;
  throwOnTaxonomyReadError?: boolean;
}): Promise<HydratedTaxonomyCommercialNode[]> {
  const taxonomyStore = options?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const providers = options?.providers ?? getRegisteredStoreCategoryProviders();
  const networkSlugs = providers.map((p) => p.slug);
  const includeCatalogSummary = options?.includeCatalogSummary !== false;

  const [persistedNodes, catalogDocs] = await Promise.all([
    options?.throwOnTaxonomyReadError
      ? taxonomyStore.listTaxonomyNodes(1000)
      : taxonomyStore.listTaxonomyNodes(1000).catch(() => []),
    includeCatalogSummary
      ? taxonomyStore.listCatalogSummary(1000).catch(() => [])
      : Promise.resolve([]),
  ]);

  const byKey = new Map<string, HydratedTaxonomyCommercialNode>();

  for (const node of persistedNodes) {
    const key = node.product_type_key || node.id;
    const specialized = findOfficialSpecializedNode({ product_type_key: key });
    const persistedBasal = sanitizeDefaultBasalDays(node.default_basal_days);
    const physicalSpec = inferPhysicalTaxonomySpecForNode(node);
    const hydratedDim: DimensionalProfile = node.dimensional_profile
      ? {
          ...node.dimensional_profile,
          typical_net_quantity_base:
            node.dimensional_profile.typical_net_quantity_base ??
            physicalSpec.typical_net_quantity_base,
          base_unit: node.dimensional_profile.base_unit ?? physicalSpec.base_unit,
        }
      : {
          price_basis: physicalSpec.expected_price_basis,
          unit: physicalSpec.dimensional_unit,
          ...(physicalSpec.typical_unit_weight_kg !== undefined
            ? { typical_unit_weight_kg: physicalSpec.typical_unit_weight_kg }
            : {}),
          typical_net_quantity_base: physicalSpec.typical_net_quantity_base,
          base_unit: physicalSpec.base_unit,
        };
    byKey.set(key, {
      ...node,
      ...(specialized && !node.manual_override
        ? {
            produto_generico: specialized.produto_generico,
            product_type_label: specialized.produto_generico,
            categoria_macro: node.categoria_macro || specialized.categoria_macro,
            subcategoria: node.subcategoria || specialized.subcategoria,
            onde_guardamos_efetivo:
              node.onde_guardamos_efetivo || specialized.onde_guardamos_efetivo,
          }
        : {}),
      default_basal_days: persistedBasal ?? physicalSpec.default_basal_days_2p,
      per_capita_daily_consumption:
        node.per_capita_daily_consumption ?? physicalSpec.per_capita_daily_consumption,
      consumption_base_unit: node.consumption_base_unit ?? physicalSpec.consumption_base_unit,
      brand_sensitivity: node.brand_sensitivity ?? physicalSpec.brand_sensitivity,
      culinary_form_class: node.culinary_form_class ?? physicalSpec.culinary_form_class,
      reference_price_median: node.reference_price_median ?? null,
      p25_price: node.p25_price ?? null,
      p75_price: node.p75_price ?? null,
      dimensional_profile: hydratedDim,
      has_persisted_basal_days: persistedBasal !== undefined,
      active: node.active !== false,
      mapped_store_categories: node.mapped_store_categories
        ? { ...createEmptyMappedStoreCategories(networkSlugs), ...node.mapped_store_categories }
        : undefined,
      sku_count: 0,
      observed_gpc_paths: createEmptyMappedStoreCategories(networkSlugs),
      persisted_in_product_taxonomy: true,
    });
  }

  if (options?.includeOfficialSpecializedSeeds) {
    for (const spec of OFFICIAL_SPECIALIZED_TAXONOMY_NODES) {
      if (!byKey.has(spec.product_type_key)) {
        byKey.set(spec.product_type_key, {
          id: sanitizeFirestoreDocId(spec.product_type_key),
          product_type_key: spec.product_type_key,
          produto_generico: spec.produto_generico,
          product_type_label: spec.produto_generico,
          categoria_macro: spec.categoria_macro,
          subcategoria: spec.subcategoria,
          onde_guardamos_efetivo: spec.onde_guardamos_efetivo,
          manual_commercial_override: false,
          commercial_enriched_at: null,
          commercial_enrichment_model: null,
          created_at: null,
          updated_at: null,
          sku_count: 0,
          observed_gpc_paths: createEmptyMappedStoreCategories(networkSlugs),
          persisted_in_product_taxonomy: false,
        });
      }
    }
  }

  for (const doc of catalogDocs) {
    if (
      doc.excluded_from_supermarket === true ||
      doc.is_bundle === true ||
      doc.catalog_status === 'out_of_scope' ||
      doc.catalog_status === 'bundle_blocked' ||
      doc.catalog_status === 'species_mismatch'
    ) {
      continue;
    }
    const nestedTax =
      doc.taxonomy && typeof doc.taxonomy === 'object'
        ? (doc.taxonomy as Record<string, unknown>)
        : {};
    const productTypeKey =
      readStr(doc, ['product_type_key']) || readStr(nestedTax, ['product_type_key']);
    if (!productTypeKey || !isValidCanonicalProductTypeKey(productTypeKey)) continue;

    const categoriaMacro =
      readStr(doc, ['categoria_macro']) || readStr(nestedTax, ['categoria_macro']);
    const subcategoria =
      readStr(doc, ['subcategoria']) || readStr(nestedTax, ['subcategoria']);
    const produtoGenericoRaw =
      readStr(doc, ['produto_generico', 'product_type_label']) ||
      readStr(nestedTax, ['produto_generico', 'product_type_label']);
    const produtoGenerico =
      sanitizeCanonicalGenericName(produtoGenericoRaw) ?? produtoGenericoRaw;
    const ondeGuardamos =
      readStr(doc, ['onde_guardamos_efetivo', 'comodo', 'onde_guardamos']) ||
      readStr(nestedTax, ['onde_guardamos_efetivo']);

    let entry = byKey.get(productTypeKey);
    if (!entry) {
      entry = {
        id: sanitizeFirestoreDocId(productTypeKey),
        product_type_key: productTypeKey,
        produto_generico: produtoGenerico || productTypeKey,
        product_type_label: produtoGenerico || productTypeKey,
        categoria_macro: categoriaMacro,
        subcategoria,
        onde_guardamos_efetivo: ondeGuardamos,
        manual_commercial_override: false,
        commercial_enriched_at: null,
        commercial_enrichment_model: null,
        created_at: toIsoOrNull(doc.created_at),
        updated_at: toIsoOrNull(doc.updated_at),
        sku_count: 0,
        observed_gpc_paths: createEmptyMappedStoreCategories(networkSlugs),
        persisted_in_product_taxonomy: false,
      };
      byKey.set(productTypeKey, entry);
    } else {
      if (!entry.categoria_macro && categoriaMacro) entry.categoria_macro = categoriaMacro;
      if (!entry.subcategoria && subcategoria) entry.subcategoria = subcategoria;
      if (!entry.onde_guardamos_efetivo && ondeGuardamos) {
        entry.onde_guardamos_efetivo = ondeGuardamos;
      }
      if (!entry.produto_generico && produtoGenerico) {
        entry.produto_generico = produtoGenerico;
        entry.product_type_label = produtoGenerico;
      }
    }

    entry.sku_count += 1;

    // Extrai trilha varejista do campo GPC (Isolado) como evidência de mapeamento por rede
    const rawGpc = [readStr(doc, ['gpc_code', 'gpc']), readStr(doc, ['gpc_description', 'gpc_label'])]
      .filter(Boolean)
      .join(' - ');
    if (rawGpc) {
      const extracted = extractRetailerPathFromGpc(rawGpc, providers);
      if (extracted) {
        const list = entry.observed_gpc_paths[extracted.redeSlug] ?? [];
        const normNew = normalizeForCompare(extracted.cleanPath);
        if (!list.some((p) => normalizeForCompare(p) === normNew)) {
          entry.observed_gpc_paths[extracted.redeSlug] = [...list, extracted.cleanPath].slice(0, 8);
        }
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => {
    const macroCmp = (a.categoria_macro || 'zzz').localeCompare(b.categoria_macro || 'zzz', 'pt-BR');
    if (macroCmp !== 0) return macroCmp;
    const subCmp = (a.subcategoria || 'zzz').localeCompare(b.subcategoria || 'zzz', 'pt-BR');
    if (subCmp !== 0) return subCmp;
    return a.produto_generico.localeCompare(b.produto_generico, 'pt-BR');
  });
}

/**
 * Seleciona os caminhos candidatos mais relevantes de cada árvore de rede
 * (`store_category_trees`) + pistas observadas em `GPC (Isolado)` para envio ao modelo.
 */
export function selectCandidateStorePathsForNode(
  node: HydratedTaxonomyCommercialNode,
  storeTreesBySlug: ReadonlyMap<string, StoreCategoryTreeDoc>,
  networkSlugs: ReadonlyArray<string>,
  maxPathsPerNetwork = 22,
): Record<string, string[]> {
  const queryTokens = new Set<string>([
    ...tokenizeSearchTerms(node.categoria_macro),
    ...tokenizeSearchTerms(node.subcategoria),
    ...tokenizeSearchTerms(node.produto_generico),
  ]);
  const genericTokens = new Set<string>(tokenizeSearchTerms(node.produto_generico));
  const subTokens = new Set<string>(tokenizeSearchTerms(node.subcategoria));

  const out: Record<string, string[]> = {};

  for (const slug of networkSlugs) {
    const observedGpc = node.observed_gpc_paths[slug] ?? [];
    const treeDoc = storeTreesBySlug.get(slug);
    const treePaths = treeDoc?.paths ?? [];

    const scored = treePaths
      .map((path) => {
        const pathTokens = tokenizeSearchTerms(path);
        let score = 0;
        for (const pt of pathTokens) {
          if (genericTokens.has(pt)) score += 6;
          else if (subTokens.has(pt)) score += 4;
          else if (queryTokens.has(pt)) score += 2;
          else {
            for (const qt of queryTokens) {
              if (qt.length >= 4 && (pt.startsWith(qt) || qt.startsWith(pt))) {
                score += 2;
                break;
              }
            }
          }
        }
        return { path, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.path.length - b.path.length);

    const selected = new Map<string, string>();
    for (const gpcPath of observedGpc) {
      selected.set(normalizeForCompare(gpcPath), gpcPath);
    }
    for (const item of scored) {
      const key = normalizeForCompare(item.path);
      if (!selected.has(key)) {
        selected.set(key, item.path);
      }
      if (selected.size >= maxPathsPerNetwork) break;
    }

    // Se nenhuma trilha deu match lexical, inclui os departamentos raiz (nível 1) para contexto
    if (selected.size === 0 && treeDoc && treeDoc.tree.length > 0) {
      for (const rootDept of treeDoc.tree.slice(0, maxPathsPerNetwork)) {
        selected.set(normalizeForCompare(rootDept.path), rootDept.path);
      }
    }

    out[slug] = Array.from(selected.values());
  }

  return out;
}

export function buildCommercialEnrichmentResponseSchema(
  networkSlugs: ReadonlyArray<string>,
  requestedFields: CommercialEnrichmentRequestedFields = {
    mapDepartments: false,
    generateAliases: true,
    generateDimensional: true,
  },
) {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  if (requestedFields.mapDepartments && networkSlugs.length > 0) {
    const mappedProps: Record<string, unknown> = {};
    for (const slug of networkSlugs) {
      mappedProps[slug] = {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: `Caminhos departamentais da rede ${slug} que correspondem ao nó canônico.`,
      };
    }
    properties.mapped_store_categories = {
      type: Type.OBJECT,
      properties: mappedProps,
      required: [...networkSlugs],
    };
    required.push('mapped_store_categories');
  }

  if (requestedFields.generateAliases) {
    properties.search_aliases = {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Termos comerciais equivalentes de gôndola/busca em supermercados brasileiros quando diferentes do nome canônico (máximo 6 termos; lista vazia se não houver sinônimos úteis).',
    };
    required.push('search_aliases');

    properties.negative_keywords = {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Termos negativos anti-contaminação (3 a 12 termos curtos) que indicam outro tipo de produto e devem bloquear falsos positivos na classificação automática deste nó.',
    };
    required.push('negative_keywords');
  }

  if (requestedFields.generateDimensional) {
    properties.dimensional_profile = {
      type: Type.OBJECT,
      properties: {
        price_basis: {
          type: Type.STRING,
          description: 'PER_PACK, PER_WEIGHT ou PER_VOLUME.',
        },
        unit: {
          type: Type.STRING,
          description: 'un, kg ou L.',
        },
        typical_unit_weight_kg: {
          type: Type.NUMBER,
          description:
            'Opcional: peso médio em kg de 1 embalagem/unidade típica quando vendido por unidade em embalagem fechada (ex.: 0.5 para 500g). Omita se vendido a granel ou sem peso típico claro.',
        },
      },
      required: ['price_basis', 'unit'],
    };
    required.push('dimensional_profile');
  }

  return {
    type: Type.OBJECT,
    properties,
    required,
  };
}

function parseJsonObjectSafe(rawText: string): Record<string, unknown> | null {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const sliced = JSON.parse(cleaned.slice(start, end + 1));
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
          return sliced as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

const commercialClients = new Map<string, GoogleGenAI>();

function getCommercialGeminiClient(
  envSource: NodeJS.ProcessEnv = process.env,
  options?: { forceStandardApi?: boolean },
): { client: GoogleGenAI; usesVertexExpress: boolean } | null {
  const initOpts = buildGeminiClientOptions(envSource, options);
  if (!initOpts) return null;
  const usesVertexExpress = initOpts.vertexai === true;
  const key = `${usesVertexExpress ? 'vertex' : 'standard'}:${initOpts.apiKey}`;
  let client = commercialClients.get(key);
  if (!client) {
    client = new GoogleGenAI(
      usesVertexExpress ? initOpts : { ...initOpts, vertexai: false },
    );
    commercialClients.set(key, client);
  }
  return { client, usesVertexExpress };
}

export function buildCommercialEnrichmentSystemInstruction(
  requestedFields: CommercialEnrichmentRequestedFields = {
    mapDepartments: false,
    generateAliases: true,
    generateDimensional: true,
  },
): string {
  const ruleLines: string[] = [
    'Você é o arquiteto de inteligência comercial de varejo alimentar brasileiro do Recompra Core.',
    'Retorne APENAS JSON válido seguindo exatamente o schema solicitado.',
    'REGRAS ESTRITAS:',
  ];

  if (requestedFields.mapDepartments) {
    ruleLines.push(
      '1. mapped_store_categories: para cada rede informada, escolha de 0 a 3 caminhos EXATOS dentre os caminhos candidatos listados para aquela rede que melhor abrigam este produto. Se a lista de candidatos da rede estiver vazia ou nenhum caminho se aplicar, retorne []. Nunca invente caminhos inexistentes.',
    );
  }
  if (requestedFields.generateAliases) {
    ruleLines.push(
      '2. search_aliases (QUALIDADE ESTRITA): gere de 2 a 5 termos reais de busca em português correto usados em corredores e e-commerces de supermercados brasileiros, distintos do nome canônico (ex.: "Sabão Líquido" -> ["lava roupas liquido", "detergente para roupas"]).',
      '   - É TERMINANTEMENTE PROIBIDO gerar abreviações truncadas de cupom fiscal, erros de digitação ou palavras inventadas/inexistentes (ex.: NUNCA gere "vege", "mela", "mitky", "ketup").',
      '   - NUNCA inclua nomes de marcas comerciais nos sinônimos (ex.: nunca "Veja", "Heinz", "Nestlé").',
      '   - NUNCA use sinônimos excessivamente genéricos que invadam outro nó canônico (ex.: NUNCA coloque "queijo fatiado" em "Queijo Mussarela", pois colide com Queijo Prato/Minas; NUNCA coloque "ice" solto em bebida mista) e jamais repita um mesmo alias entre nós distintos.',
      '   - negative_keywords (ANTI-CONTAMINAÇÃO OBRIGATÓRIA): gere de 3 a 12 termos negativos curtos em português que frequentemente causam falsos positivos em títulos de supermercado para este nó (ex.: para `frutas__morango` ou `frutas__*`: ["iogurte", "whey", "colageno", "proteina", "shake", "suco", "cha", "biscoito", "wafer", "chocolate", "bala", "goma"]; para `legumes__batata` ou `legumes__cebola`: ["chips", "palha", "frita", "salgadinho", "aperitivo", "sopa", "creme", "caldo", "tempero", "molho", "massa"]; para `pescados_e_frutos_do_mar__salmao`: ["bacalhau", "lula", "polvo", "vieira", "atum", "mexilhao", "ostra", "merluza", "tilapia", "robalo", "pescada", "truta"]; para `aguas__agua_mineral`: ["sanitaria", "oxigenada", "micelar", "coco", "tonica"]). Nunca inclua o próprio nome canônico nem sinônimos válidos do nó em `negative_keywords`.',
    );
  }
  if (requestedFields.generateDimensional) {
    ruleLines.push(
      '3. dimensional_profile (COERÊNCIA DIMENSIONAL ESTRITA): defina o padrão físico de comparação de preço do item:',
      '   - `price_basis: "PER_VOLUME"` (`unit: "L"`) é permitido EXCLUSIVAMENTE para líquidos medidos em `ml` ou `L` (bebidas, leite, azeite, vinagre, detergente/amaciante líquidos).',
      '   - NUNCA atribua `PER_VOLUME` a molhos cremosos/pastosos vendidos em gramas (ketchup, mostarda, maionese, molho pesto, extrato de tomate, pastas) nem a frutas congeladas vendidas em pacotes de gramas (mirtilo congelado, morango congelado). Esses itens DEVEM usar `price_basis: "PER_PACK"`, `unit: "kg"` com `typical_unit_weight_kg` realista (ex.: Ketchup 0.4, Mostarda 0.2, Molho Pesto 0.19, Mirtilo Congelado 0.3, Morango Congelado 0.5).',
      '   - `price_basis: "PER_WEIGHT"` (`unit: "kg"`): carnes, frios fatiados, queijos a peso, frutas/legumes frescos a granel, grãos e farinhas a peso.',
      '   - `price_basis: "PER_PACK"` (`unit: "un"` ou `"kg"`): itens vendidos por pacote/unidade contável (papel higiênico, esponja, ovos, pão de forma -> `"un"`; molhos pastosos, frutas congeladas e embalagens fechadas pesadas em gramas -> `"kg"`).',
      '   - `typical_unit_weight_kg` (opcional): informe o peso médio real da embalagem/unidade em kg (ex.: 0.4 para ketchup 400g, 0.2 para mostarda 200g, 0.19 para molho pesto 190g, 0.3 para mirtilo congelado 300g).',
    );
  }

  ruleLines.push(
    '4. DESAMBIGUAÇÃO COMERCIAL DE CARNES, AVES, VINHOS, CERVEJAS E DESTILADOS (REGRAS ESTRITAS):',
    '   - Cortes bovinos nobres (`carnes_bovinas__file_mignon`, `carnes_bovinas__picanha`, `carnes_bovinas__ancho_chorizo`, `carnes_bovinas__fraldinha_maminha`, `carnes_bovinas__costela_bovina`, `carnes_bovinas__alcatra_contrafile`) NUNCA devem receber sinônimos ou corredores de carne moída (`carne_moida`) nem de carne de panela (`patinho_panela`), e vice-versa. Respeite o segmento exato: Filé Mignon -> filé mignon/medalhão; Picanha -> picanha; Ancho/Chorizo -> bife ancho/chorizo/prime rib/ribeye/t-bone/tomahawk; Fraldinha/Maminha -> fraldinha/maminha; Costela -> costela bovina/assado de tira/cupim/brisket/short rib; Bifes -> alcatra/contrafilé/coxão mole (sem maminha); Panela -> patinho/acém/músculo/lagarto; Moída -> carne moída.',
    '   - Aves: separe rigorosamente `aves__peito_file_frango` (peito/filé/sassami) de `aves__coxa_sobrecoxa_frango` (coxa/sobrecoxa/drumet/asa).',
    '   - Vinhos (5 nós): separe `vinhos_e_espumantes__vinho_tinto` (tinto/cabernet/malbec/merlot), `vinhos_e_espumantes__vinho_branco_rose` (EXCLUSIVAMENTE branco: sauvignon blanc/chardonnay/pinot grigio/vinho verde — nunca rosé), `vinhos_e_espumantes__vinho_rose` (rosé/rosado/blush), `vinhos_e_espumantes__espumante` (espumante/prosecco/brut/champagne/cava/frisante) e `vinhos_e_espumantes__vinho_outros_licorosos` (porto/jerez/madeira/licoroso/colheita tardia).',
    '   - Cervejas (10 nós): separe rigorosamente `cervejas__cerveja_sem_alcool`, `cervejas__cerveja_leve_low_carb_sem_gluten`, `cervejas__cerveja_pilsen`, `cervejas__cerveja_lager_puro_malte`, `cervejas__cerveja_artesanal_ipa` (NUNCA colocar "cerveja puromalte"), `cervejas__cerveja_trigo_weiss_witbier`, `cervejas__cerveja_escura_stout_malzbier`, `cervejas__cerveja_pale_amber_red_vienna`, `cervejas__cerveja_belga_abadia_blond` e `cervejas__cerveja_outras_especiais`.',
    '   - Destilados (7 nós): separe `destilados_e_drinks__gin`, `destilados_e_drinks__vodka`, `destilados_e_drinks__whisky`, `destilados_e_drinks__cachaca`, `destilados_e_drinks__licor_aperitivo`, `destilados_e_drinks__bebida_mista_pronta` (proibido alias `"ice"` isolado) e `destilados_e_drinks__destilado` (rum/tequila/saquê/conhaque).',
    '   - NUNCA misture pratos prontos ou congelados (como Guioza, Marmita, Lasanha, Nuggets, Empanados) nos corredores ou sinônimos de carnes in natura (`Carnes, aves e pescados`).',
    '5. ABSTRAÇÃO CANÔNICA: todos os nós da Taxonomia Mestre representam exclusivamente substantivos genéricos universais de supermercado — nunca marcas, nomes de pessoas ou rótulos específicos de cupom fiscal.',
  );

  return ruleLines.join('\n');
}

/**
 * Executa a chamada individual ao `gemini-3.5-flash-lite` (com `ThinkingLevel.MINIMAL`
 * e `responseMimeType: "application/json"`) para mapear caminhos departamentais das redes,
 * sinônimos de gôndola e perfil dimensional de um nó da Taxonomia Mestre.
 */
export async function suggestCommercialEnrichmentWithGemini(
  params: {
    node: HydratedTaxonomyCommercialNode;
    candidatePathsByNetwork: Record<string, string[]>;
    networkSlugs: ReadonlyArray<string>;
    requestedFields?: CommercialEnrichmentRequestedFields;
  },
  options?: {
    envSource?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  },
): Promise<CommercialEnrichmentSuggestion> {
  const clientEntry = getCommercialGeminiClient(options?.envSource);
  if (!clientEntry) {
    throw new Error('GEMINI_API_KEY não configurada no servidor.');
  }

  const requestedFields: CommercialEnrichmentRequestedFields = params.requestedFields ?? {
    mapDepartments: false,
    generateAliases: true,
    generateDimensional: true,
  };

  const activePrompt = await resolveActivePrompt('core_taxonomy_commercial_enrich');
  const systemInstruction = activePrompt.is_override
    ? activePrompt.system_instruction
    : buildCommercialEnrichmentSystemInstruction(requestedFields);

  let candidatePathsSection = '';
  if (requestedFields.mapDepartments) {
    const candidatesBlock = params.networkSlugs
      .map((slug) => {
        const list = params.candidatePathsByNetwork[slug] ?? [];
        return list.length > 0 ? `- ${slug}: ${JSON.stringify(list)}` : `- ${slug}: []`;
      })
      .join('\n');
    candidatePathsSection = [
      '',
      'CAMINHOS DEPARTAMENTAIS CANDIDATOS POR REDE (ESCOLHA EXATAMENTE DESTAS LISTAS):',
      candidatesBlock,
    ].join('\n');
  }

  const userPrompt = renderPromptTemplate(activePrompt.user_template, {
    product_type_key: params.node.product_type_key,
    produto_generico: params.node.produto_generico,
    categoria_macro: params.node.categoria_macro || '(não informada)',
    subcategoria: params.node.subcategoria || '(não informada)',
    onde_guardamos_efetivo: params.node.onde_guardamos_efetivo || '(não informado)',
    candidate_paths_section: candidatePathsSection,
  });
  const responseSchema = buildCommercialEnrichmentResponseSchema(
    params.networkSlugs,
    requestedFields,
  );
  const timeoutMs = options?.timeoutMs ?? 18_000;

  const invoke = async (ai: GoogleGenAI) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await callGeminiWithRetry(() =>
        Promise.race([
          ai.models.generateContent({
            model: CURATION_GEMINI_MODEL,
            contents: userPrompt,
            config: {
              systemInstruction,
              responseMimeType: 'application/json',
              responseSchema,
              thinkingConfig: {
                thinkingLevel: ThinkingLevel.MINIMAL,
              },
            },
          }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('GEMINI_REQUEST_TIMEOUT')), timeoutMs);
          }),
        ]),
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  let response;
  try {
    response = await invoke(clientEntry.client);
  } catch (primaryErr) {
    if (clientEntry.usesVertexExpress && isVertexAuthOrEndpointError(primaryErr)) {
      const fallback = getCommercialGeminiClient(options?.envSource, {
        forceStandardApi: true,
      });
      if (fallback) {
        response = await invoke(fallback.client);
      } else {
        throw new Error(formatGeminiSdkErrorReason(primaryErr));
      }
    } else {
      throw new Error(formatGeminiSdkErrorReason(primaryErr));
    }
  }

  const parsed = parseJsonObjectSafe((response.text ?? '').trim());
  if (!parsed) {
    throw new Error('Resposta da IA veio vazia ou fora do formato JSON esperado.');
  }

  const result: CommercialEnrichmentSuggestion = {};

  if (requestedFields.mapDepartments) {
    // Ancora caminhos retornados estritamente aos candidatos reais daquela rede
    const rawMapped =
      parsed.mapped_store_categories && typeof parsed.mapped_store_categories === 'object'
        ? (parsed.mapped_store_categories as Record<string, unknown>)
        : {};
    const groundedMapped = createEmptyMappedStoreCategories(params.networkSlugs);

    for (const slug of params.networkSlugs) {
      const allowedList = params.candidatePathsByNetwork[slug] ?? [];
      const allowedLookup = new Map<string, string>(
        allowedList.map((p) => [normalizeForCompare(p), p]),
      );
      const aiEntries = Array.isArray(rawMapped[slug]) ? (rawMapped[slug] as unknown[]) : [];
      const verified: string[] = [];
      const seen = new Set<string>();

      for (const item of aiEntries) {
        if (typeof item !== 'string') continue;
        const norm = normalizeForCompare(item);
        const exactCanonical = allowedLookup.get(norm);
        if (exactCanonical && !seen.has(norm)) {
          seen.add(norm);
          verified.push(exactCanonical);
        }
        if (verified.length >= 5) break;
      }

      // Garante inclusão das trilhas reais já observadas em GPC (Isolado) caso a rede não tenha retornado árvore
      const observedGpc = params.node.observed_gpc_paths[slug] ?? [];
      if (verified.length === 0 && observedGpc.length > 0) {
        for (const gpcPath of observedGpc.slice(0, 3)) {
          const norm = normalizeForCompare(gpcPath);
          if (!seen.has(norm)) {
            seen.add(norm);
            verified.push(gpcPath);
          }
        }
      }

      groundedMapped[slug] = verified;
    }

    result.mapped_store_categories = groundedMapped;
  }

  if (requestedFields.generateAliases) {
    result.search_aliases =
      sanitizeSearchAliases(parsed.search_aliases, params.node.produto_generico, {
        productTypeKey: params.node.product_type_key,
        maxItems: 5,
      }) ?? [];
    const rawNegatives = sanitizeTermList(parsed.negative_keywords);
    if (rawNegatives !== undefined) {
      const selfNorm = normalizeForCompare(params.node.produto_generico);
      const aliasNorms = new Set(result.search_aliases.map((a) => normalizeForCompare(a)));
      result.negative_keywords = rawNegatives
        .filter((term) => {
          const norm = normalizeForCompare(term);
          return norm.length >= 2 && norm !== selfNorm && !aliasNorms.has(norm);
        })
        .slice(0, 20);
    }
  }

  if (requestedFields.generateDimensional) {
    result.dimensional_profile = sanitizeDimensionalProfile(parsed.dimensional_profile, {
      product_type_key: params.node.product_type_key,
      produto_generico: params.node.produto_generico,
      subcategoria: params.node.subcategoria,
      categoria_macro: params.node.categoria_macro,
    }) ?? {
      price_basis: 'PER_PACK',
      unit: 'un',
    };
  }

  return result;
}

function isFieldManuallyLocked(
  node: ProductTaxonomyNodeDoc,
  field: keyof ManualCommercialFields,
): boolean {
  if (node.manual_override === true) {
    return true;
  }
  if (node.manual_commercial_fields && typeof node.manual_commercial_fields[field] === 'boolean') {
    return node.manual_commercial_fields[field] === true;
  }
  return node.manual_commercial_override === true;
}

export function buildStoreTreeVersionSignature(
  tree: StoreCategoryTreeDoc | undefined,
): string | null {
  if (!tree || tree.paths.length === 0) return null;
  return `${tree.updated_at || 'synced'}|${tree.paths.length}`;
}

export interface NodeEnrichmentNeeds {
  lockMapped: boolean;
  lockAliases: boolean;
  lockDim: boolean;
  needMapping: boolean;
  needAliases: boolean;
  needDimensional: boolean;
  targetMappingNetworks: string[];
  hasAnyWork: boolean;
}

/**
 * Avalia de forma independente o que ainda precisa ser processado para um nó canônico:
 * - `search_aliases` e `dimensional_profile` são preservados 100% quando já preenchidos.
 * - `mapped_store_categories` é desacoplado dessa trava: sempre que uma rede possui caminhos
 *   em `store_category_trees` ainda não cruzados (ou atualizados após nova sincronização)
 *   e o nó não tem bloqueio manual, o mapeamento departamental é habilitado sem sobrescrever
 *   aliases ou perfil dimensional já existentes.
 */
export function computeNodeEnrichmentNeeds(
  node: HydratedTaxonomyCommercialNode,
  storeTreesBySlug: ReadonlyMap<string, StoreCategoryTreeDoc>,
  networkSlugs: ReadonlyArray<string>,
  onlyMissing = true,
  force = false,
): NodeEnrichmentNeeds {
  const lockMapped = isFieldManuallyLocked(node, 'mapped_store_categories');
  const lockAliases = isFieldManuallyLocked(node, 'search_aliases');
  const lockDim = isFieldManuallyLocked(node, 'dimensional_profile');

  const hasExistingAliases =
    Array.isArray(node.search_aliases) &&
    (node.search_aliases.length > 0 || Boolean(node.commercial_enriched_at));
  const hasExistingDim = Boolean(node.dimensional_profile);

  // No modo padrão, preserva 100% de `search_aliases` e `dimensional_profile` já preenchidos.
  // Com `force: true`, reprocessa todos os campos não protegidos por edição manual.
  const needAliases = !lockAliases && (force || !hasExistingAliases);
  const needDimensional = !lockDim && (force || !hasExistingDim);

  const targetMappingNetworks: string[] = [];
  if (!lockMapped) {
    for (const slug of networkSlugs) {
      const treeSig = buildStoreTreeVersionSignature(storeTreesBySlug.get(slug));
      const hasObservedGpc = (node.observed_gpc_paths[slug]?.length ?? 0) > 0;
      const existingMappedForNet = node.mapped_store_categories?.[slug] ?? [];
      const prevSig = node.mapped_tree_versions?.[slug] ?? null;

      if (treeSig !== null) {
        if (force || !onlyMissing || prevSig !== treeSig) {
          targetMappingNetworks.push(slug);
        }
      } else if (
        hasObservedGpc &&
        (force || ((existingMappedForNet.length === 0 || !onlyMissing) && prevSig !== 'gpc'))
      ) {
        targetMappingNetworks.push(slug);
      }
    }
  }

  const needMapping = !lockMapped && targetMappingNetworks.length > 0;
  return {
    lockMapped,
    lockAliases,
    lockDim,
    needMapping,
    needAliases,
    needDimensional,
    targetMappingNetworks,
    hasAnyWork: needMapping || needAliases || needDimensional,
  };
}

/**
 * Rotina idempotente e paginada de mapeamento departamental + enriquecimento estrutural
 * da `Taxonomia Mestre` (`product_taxonomy`) usando `gemini-3.5-flash-lite`
 * (`ThinkingLevel.MINIMAL`, `responseMimeType: "application/json"`), separando o cruzamento
 * departamental (`mapped_store_categories`) da trava de idempotência de `search_aliases`
 * e `dimensional_profile`, e preservando 100% dos campos já preenchidos ou editados manualmente.
 * Quando `force: true`, reprocessa todos os nós canônicos contra as `store_category_trees`
 * atuais, mantendo sempre a proteção de `manual_override` / `manual_commercial_override`.
 */
export async function runTaxonomyCommercialEnrichmentBatch(
  params: EnrichTaxonomyBatchParams = {},
  deps?: {
    taxonomyStore?: ProductTaxonomyStore;
    treeStore?: StoreCategoryTreeStore;
    providers?: ReadonlyArray<StoreCategoryProvider>;
    aiEnrichFn?: CommercialEnrichmentAiFn;
    envSource?: NodeJS.ProcessEnv;
  },
): Promise<EnrichTaxonomyBatchResult> {
  const taxonomyStore = deps?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const treeStore = deps?.treeStore ?? new FirestoreStoreCategoryTreeStore();
  const providers = deps?.providers ?? getRegisteredStoreCategoryProviders();
  const networkSlugs = providers.map((p) => p.slug);
  const aiEnrichFn: CommercialEnrichmentAiFn =
    deps?.aiEnrichFn ??
    ((input) => suggestCommercialEnrichmentWithGemini(input, { envSource: deps?.envSource }));

  const limit = Math.max(1, Math.min(30, Math.floor(params.limit ?? 10)));
  const offset = Math.max(0, Math.floor(params.offset ?? 0));
  const force = params.force === true;
  const onlyMissing = force ? false : params.onlyMissing !== false;
  const concurrency = Math.max(1, Math.min(5, Math.floor(params.concurrency ?? 3)));

  const [allNodes, storeTrees] = await Promise.all([
    loadHydratedTaxonomyCommercialNodes({ taxonomyStore, providers }),
    treeStore.listTrees().catch(() => []),
  ]);

  const storeTreesBySlug = new Map<string, StoreCategoryTreeDoc>(
    storeTrees.map((t) => [t.rede_slug, t]),
  );

  const targetIdSet =
    params.targetIds && params.targetIds.length > 0
      ? new Set(params.targetIds.map((id) => id.trim()))
      : null;

  const scopedNodes = allNodes.filter((node) => {
    if (targetIdSet && !targetIdSet.has(node.id) && !targetIdSet.has(node.product_type_key)) {
      return false;
    }
    return true;
  });

  let preSkippedAlreadyEnriched = 0;
  let prePreservedManual = 0;
  const eligibleNodes: HydratedTaxonomyCommercialNode[] = [];

  for (const node of scopedNodes) {
    if (!onlyMissing) {
      eligibleNodes.push(node);
      continue;
    }
    const needs = computeNodeEnrichmentNeeds(node, storeTreesBySlug, networkSlugs, true, false);
    if (needs.hasAnyWork) {
      eligibleNodes.push(node);
    } else if (needs.lockMapped && needs.lockAliases && needs.lockDim) {
      prePreservedManual += 1;
    } else {
      preSkippedAlreadyEnriched += 1;
    }
  }

  const totalTarget = eligibleNodes.length;
  const batchNodes = eligibleNodes.slice(offset, offset + limit);

  let enriched = 0;
  let mappedDepartments = 0;
  let skippedIdempotent = 0;
  let preservedManual = 0;
  let failed = 0;
  const sampleErrors: string[] = [];

  for (let i = 0; i < batchNodes.length; i += concurrency) {
    const chunk = batchNodes.slice(i, i + concurrency);
    const settled = await Promise.allSettled(
      chunk.map(async (node) => {
        const needs = computeNodeEnrichmentNeeds(
          node,
          storeTreesBySlug,
          networkSlugs,
          onlyMissing,
          force,
        );

        if (needs.lockMapped && needs.lockAliases && needs.lockDim) {
          preservedManual += 1;
          return;
        }

        if (!needs.hasAnyWork) {
          skippedIdempotent += 1;
          return;
        }

        const networksForAi = needs.needMapping ? needs.targetMappingNetworks : [];
        const candidatePathsByNetwork = needs.needMapping
          ? selectCandidateStorePathsForNode(node, storeTreesBySlug, networksForAi)
          : {};

        const requestedFields: CommercialEnrichmentRequestedFields = {
          mapDepartments: needs.needMapping,
          generateAliases: needs.needAliases,
          generateDimensional: needs.needDimensional,
        };

        const suggestion = await aiEnrichFn({
          node,
          candidatePathsByNetwork,
          networkSlugs: networksForAi.length > 0 ? networksForAi : networkSlugs,
          requestedFields,
        });

        const nowIso = new Date().toISOString();
        const updatePayload: Record<string, unknown> = {
          product_type_key: node.product_type_key,
          produto_generico: node.produto_generico,
          product_type_label: node.product_type_label || node.produto_generico,
          categoria_macro: node.categoria_macro,
          subcategoria: node.subcategoria,
          onde_guardamos_efetivo: node.onde_guardamos_efetivo,
          commercial_enriched_at: nowIso,
          commercial_enrichment_model: CURATION_GEMINI_MODEL,
          created_at: node.created_at ?? nowIso,
          updated_at: nowIso,
        };

        if (needs.needMapping && !needs.lockMapped) {
          const mergedMapped: MappedStoreCategories = {
            ...createEmptyMappedStoreCategories(networkSlugs),
            ...(node.mapped_store_categories ?? {}),
          };
          const nextVersions: Record<string, string> = {
            ...(node.mapped_tree_versions ?? {}),
          };

          for (const slug of needs.targetMappingNetworks) {
            if (suggestion.mapped_store_categories && Array.isArray(suggestion.mapped_store_categories[slug])) {
              mergedMapped[slug] = suggestion.mapped_store_categories[slug]!;
            }
            const sig = buildStoreTreeVersionSignature(storeTreesBySlug.get(slug));
            if (sig) {
              nextVersions[slug] = sig;
            } else if ((node.observed_gpc_paths[slug]?.length ?? 0) > 0) {
              nextVersions[slug] = 'gpc';
            }
          }

          updatePayload.mapped_store_categories = mergedMapped;
          updatePayload.mapped_tree_versions = nextVersions;
          mappedDepartments += 1;
        }

        // Preserva 100% de `search_aliases` já existentes — só grava quando estava ausente (ou force: true)
        if (needs.needAliases && !needs.lockAliases && suggestion.search_aliases !== undefined) {
          updatePayload.search_aliases =
            sanitizeSearchAliases(suggestion.search_aliases, node.produto_generico, {
              productTypeKey: node.product_type_key,
              maxItems: 5,
            }) ?? [];
        }

        if (
          needs.needAliases &&
          !needs.lockAliases &&
          Array.isArray(suggestion.negative_keywords)
        ) {
          const sanitizedNeg = sanitizeTermList(suggestion.negative_keywords) ?? [];
          const existingNeg = Array.isArray(node.negative_keywords) ? node.negative_keywords : [];
          if (existingNeg.length === 0 || force) {
            updatePayload.negative_keywords = sanitizedNeg.slice(0, 40);
          }
        }

        // Preserva 100% de `dimensional_profile` já existente — só grava quando estava ausente (ou force: true)
        if (
          needs.needDimensional &&
          !needs.lockDim &&
          suggestion.dimensional_profile !== undefined
        ) {
          const sanitizedDim = sanitizeDimensionalProfile(suggestion.dimensional_profile, {
            product_type_key: node.product_type_key,
            produto_generico: node.produto_generico,
            subcategoria: node.subcategoria,
            categoria_macro: node.categoria_macro,
          });
          if (sanitizedDim) {
            updatePayload.dimensional_profile = sanitizedDim;
          }
        }

        if (needs.lockMapped || needs.lockAliases || needs.lockDim) {
          preservedManual += 1;
        }

        await taxonomyStore.saveTaxonomyNode(node.id, updatePayload);
        invalidateCommercialRulesCache();
        enriched += 1;
      }),
    );

    for (let idx = 0; idx < settled.length; idx += 1) {
      const outcome = settled[idx]!;
      if (outcome.status === 'rejected') {
        failed += 1;
        const targetNode = chunk[idx];
        const msg =
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason ?? 'Erro desconhecido');
        if (sampleErrors.length < 5) {
          sampleErrors.push(`${targetNode?.product_type_key ?? 'item'}: ${msg}`);
        }
      }
    }
  }

  // Quando `onlyMissing: true`, os nós gravados com sucesso saem da fila `eligibleNodes`;
  // avançar `offset` apenas pelos não-concluídos evita pular lotes inteiros na paginação.
  const remainingAfterBatch = onlyMissing ? Math.max(0, totalTarget - enriched) : totalTarget;
  const nextOffset = onlyMissing
    ? offset + Math.max(0, batchNodes.length - enriched)
    : offset + batchNodes.length;
  const done = batchNodes.length === 0 || nextOffset >= remainingAfterBatch;

  return {
    processedInBatch: batchNodes.length,
    totalTarget,
    nextOffset,
    done,
    model: CURATION_GEMINI_MODEL,
    force,
    stats: {
      enriched,
      mappedDepartments,
      skippedIdempotent,
      preservedManual,
      failed,
    },
    queueSummary: {
      totalNodes: scopedNodes.length,
      alreadyEnriched: preSkippedAlreadyEnriched,
      preservedManual: prePreservedManual,
    },
    sampleErrors,
  };
}

export interface MobileCommercialRuleDimensionalProfile extends DimensionalProfile {
  typical_net_quantity_base: number;
  base_unit: ConsumptionBaseUnit;
  expected_price_basis: PriceBasis;
}

export interface MobileNetworkAisleMap {
  by_product_type_key: Record<string, string[]>;
  by_group_key: Record<string, string[]>;
  by_macro: Record<string, string[]>;
}

export interface MobileCommercialRuleEntry {
  product_type_key: string;
  group_key: string | null;
  canonical_name: string;
  produto_generico: string;
  product_type_label: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: string;
  search_aliases: string[];
  negative_keywords: string[];
  excluded_terms: string[];
  mapped_store_categories: MappedStoreCategories;
  dimensional_profile: MobileCommercialRuleDimensionalProfile;
  brand_sensitivity: BrandSensitivity;
  culinary_form_class: CulinaryFormClass;
  reference_price_median: number | null;
  p25_price: number | null;
  p75_price: number | null;
  per_capita_daily_consumption: number;
  consumption_base_unit: ConsumptionBaseUnit;
  default_basal_days: number;
}

function normalizeAsciiComparisonText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function resolveNodeNegativeKeywordsAndExcludedTerms(params: {
  product_type_key: string;
  produto_generico: string;
  categoria_macro: string;
  subcategoria: string;
  culinary_form_class: CulinaryFormClass;
  persisted_negative_keywords?: ReadonlyArray<string>;
  persisted_excluded_terms?: ReadonlyArray<string>;
}): { negative_keywords: string[]; excluded_terms: string[] } {
  const keyNorm = normalizeAsciiComparisonText(params.product_type_key);
  const labelNorm = normalizeAsciiComparisonText(params.produto_generico);
  const macroNorm = normalizeAsciiComparisonText(params.categoria_macro);
  const subNorm = normalizeAsciiComparisonText(params.subcategoria);
  const selfSignature = ` ${keyNorm} ${labelNorm} `;

  const candidates = new Set<string>(['kit', 'cesta', 'combo']);

  const nonFoodMacros = ['limpeza', 'higiene', 'beleza', 'pet', 'bebe', 'descartave', 'utilidade'];
  const isNonFoodMacro = nonFoodMacros.some((token) => macroNorm.includes(token));

  if (!isNonFoodMacro) {
    candidates.add('racao');
    candidates.add('uso veterinario');
    candidates.add('corporal');
    candidates.add('capilar');
  }

  if (
    params.product_type_key.startsWith('oleos_e_azeites__') ||
    subNorm.includes('oleos e azeites')
  ) {
    for (const term of [
      'corporal',
      'capilar',
      'cabelo',
      'massagem',
      'bronzeador',
      'essencial',
      'motor',
      'peroba',
    ]) {
      candidates.add(term);
    }
    if (params.product_type_key.includes('azeite_de_oliva')) {
      candidates.add('oleo composto');
      candidates.add('azeite de dende');
    }
  }

  if (
    params.culinary_form_class === 'fresh_in_natura' &&
    (params.product_type_key.startsWith('frutas__') ||
      params.product_type_key.startsWith('frutas_citricas__') ||
      params.product_type_key.startsWith('legumes__') ||
      params.product_type_key.startsWith('verduras__') ||
      params.product_type_key.startsWith('verduras_e_folhosas__') ||
      params.product_type_key.startsWith('folhosos_e_verduras__') ||
      macroNorm.includes('hortifruti'))
  ) {
    for (const term of [
      'suco',
      'nectar',
      'geleia',
      'bala',
      'biscoito',
      'sorvete',
      'iogurte',
      'chips',
      'palha',
      'desidratad',
      'essencia',
      'molho',
      'pesto',
      'antepasto',
      'caponata',
      'guacamole',
      'tapenade',
      'bruschetta',
      'pate',
      'conserva',
      'compota',
      'calda',
      'passata',
      'extrato',
      'polpa',
      'ketchup',
      'sopa',
      'caldo',
      'pure',
      'creme',
      'congelado',
      'congelada',
      'torta',
      'bolo',
      'pao',
      'farinha',
      'vinagre',
      'azeite',
      'salgadinho',
      'snack',
      'chocolate',
      'whey',
      'proteina',
      'suplemento',
      'tempero',
      'kombucha',
      'marmita',
      'lasanha',
      'nhoque',
      'macarrao',
      'em po',
      'sabor',
    ]) {
      candidates.add(term);
    }
  }

  if (params.product_type_key.startsWith('graos_e_cereais__arroz')) {
    for (const term of [
      'biscoito de arroz',
      'farinha de arroz',
      'bebida de arroz',
      'vinagre de arroz',
      'papel de arroz',
    ]) {
      candidates.add(term);
    }
  }

  if (
    (params.culinary_form_class === 'fresh_in_natura' ||
      params.culinary_form_class === 'solid_cut_sliced') &&
    (macroNorm.includes('carnes') ||
      macroNorm.includes('aves') ||
      macroNorm.includes('peixes') ||
      params.product_type_key.startsWith('carnes_') ||
      params.product_type_key.startsWith('aves__') ||
      params.product_type_key.startsWith('peixes_'))
  ) {
    for (const term of ['petisco', 'sache gato', 'sache cao', 'caldo em cubos', 'macarrao instantaneo']) {
      candidates.add(term);
    }
  }

  if (params.product_type_key.startsWith('ovos__')) {
    for (const term of ['pascoa', 'chocolate', 'maionese']) {
      candidates.add(term);
    }
  }

  if (params.product_type_key.includes('agua_mineral') || params.product_type_key.startsWith('aguas__')) {
    if (params.product_type_key.includes('sem_gas')) {
      for (const term of ['com gas', 'gaseificada', 'saborizada', 'tonica', 'agua de coco']) {
        candidates.add(term);
      }
    } else if (params.product_type_key.includes('com_gas')) {
      for (const term of ['sem gas', 'tonica', 'agua de coco']) {
        candidates.add(term);
      }
    }
  }

  if (params.product_type_key.startsWith('chas_prontos__')) {
    for (const term of ['caixa com saches', 'capsula', 'erva seca']) {
      candidates.add(term);
    }
  } else if (params.product_type_key.startsWith('chas_e_infusoes__')) {
    for (const term of ['garrafa pet', 'lata 350ml', 'pronto para beber']) {
      candidates.add(term);
    }
  }

  if (
    params.product_type_key.startsWith('cafes__') ||
    params.product_type_key.startsWith('cafes_e_chas__cafe')
  ) {
    if (params.product_type_key.includes('capsula')) {
      for (const term of ['soluvel', 'instantaneo', 'filtro de papel', 'em po', 'torrado e moido']) {
        candidates.add(term);
      }
    } else if (params.product_type_key.includes('soluvel')) {
      for (const term of [
        'capsula',
        'em graos',
        'torrado e moido',
        'filtro de papel',
        'cappuccino',
        'capuccino',
      ]) {
        candidates.add(term);
      }
    } else {
      for (const term of [
        'capsula',
        'soluvel',
        'instantaneo',
        'instantanea',
        'liofilizado',
        'liofilizada',
        'granulado',
        'granulada',
        'cappuccino',
        'capuccino',
      ]) {
        candidates.add(term);
      }
    }
  }

  if (params.product_type_key === 'conservas_vegetais__azeitona') {
    for (const term of [
      'tapenade',
      'antepasto',
      'bruschetta',
      'pesto',
      'pasta de azeitona',
      'pate de azeitona',
      'creme de azeitona',
      'caponata',
      'pate',
    ]) {
      candidates.add(term);
    }
  }

  if (params.product_type_key.startsWith('alimentos_pet__')) {
    for (const term of [
      'chocolate',
      'choc',
      'cacau',
      'bombom',
      'trufa',
      'lingua de gato',
      'patrulha canina',
    ]) {
      candidates.add(term);
    }
  }

  if (
    params.product_type_key.startsWith('leites__leite_integral') ||
    params.product_type_key.startsWith('laticinios__leite_integral')
  ) {
    for (const term of ['desnatado', 'semidesnatado', 'condensado', 'em po', 'leite de coco']) {
      candidates.add(term);
    }
  } else if (
    params.product_type_key.includes('leite_desnatado') &&
    !params.product_type_key.includes('semi')
  ) {
    for (const term of ['integral', 'semidesnatado', 'condensado', 'em po']) {
      candidates.add(term);
    }
  } else if (params.product_type_key.includes('leite_semidesnatado')) {
    for (const term of ['integral', 'condensado', 'em po']) {
      candidates.add(term);
    }
  }

  const filterNonSelf = (terms: Iterable<string>): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of terms) {
      const cleaned = raw.trim().toLowerCase();
      if (!cleaned) continue;
      const ascii = normalizeAsciiComparisonText(cleaned);
      if (!ascii || seen.has(ascii)) continue;
      if (selfSignature.includes(` ${ascii} `)) continue;
      seen.add(ascii);
      out.push(cleaned);
    }
    return out;
  };

  const derived = filterNonSelf(candidates);
  const negativeKeywords =
    params.persisted_negative_keywords && params.persisted_negative_keywords.length > 0
      ? filterNonSelf([...params.persisted_negative_keywords, ...derived])
      : derived;
  const excludedTerms =
    params.persisted_excluded_terms && params.persisted_excluded_terms.length > 0
      ? filterNonSelf([...params.persisted_excluded_terms, ...negativeKeywords])
      : [...negativeKeywords];

  return {
    negative_keywords: negativeKeywords,
    excluded_terms: excludedTerms,
  };
}

const FRESH_PRODUCE_PLAUSIBILITY_PREFIXES = [
  'frutas__',
  'frutas_citricas__',
  'legumes__',
  'verduras__',
  'verduras_e_folhosas__',
  'folhosos_e_verduras__',
];

const DRY_STAPLE_PLAUSIBILITY_PREFIXES = [
  'graos_e_cereais__',
  'farinhas__',
  'acucares_e_adocantes__',
  'massas__',
];

/**
 * Valida se o preço normalizado por unidade base (`R$/kg`, `R$/L` ou `R$/un`)
 * é fisicamente plausível para a família do nó, bloqueando distorções causadas
 * por erro de extração de `packSize` ou multiplicador fracionário de balança.
 */
export function isUnitPricePhysicallyPlausibleForNode(params: {
  productTypeKey: string;
  baseUnit: ConsumptionBaseUnit;
  typicalNetQuantityBase: number;
  pricePerBaseUnit: number;
}): boolean {
  const { baseUnit, typicalNetQuantityBase, pricePerBaseUnit } = params;
  if (!Number.isFinite(pricePerBaseUnit) || pricePerBaseUnit <= 0) {
    return false;
  }

  const key = params.productTypeKey.trim().toLowerCase();

  if (baseUnit === 'kg') {
    if (FRESH_PRODUCE_PLAUSIBILITY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      const maxPricePerKg = typicalNetQuantityBase >= 0.1 ? 250.0 : 600.0;
      return pricePerBaseUnit >= 1.0 && pricePerBaseUnit <= maxPricePerKg;
    }
    if (DRY_STAPLE_PLAUSIBILITY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      return pricePerBaseUnit >= 1.0 && pricePerBaseUnit <= 180.0;
    }
    if (typicalNetQuantityBase >= 0.1) {
      return pricePerBaseUnit >= 0.5 && pricePerBaseUnit <= 2000.0;
    }
    return pricePerBaseUnit >= 0.5 && pricePerBaseUnit <= 8000.0;
  }

  if (baseUnit === 'l') {
    if (typicalNetQuantityBase >= 0.1) {
      return pricePerBaseUnit >= 0.5 && pricePerBaseUnit <= 2000.0;
    }
    return pricePerBaseUnit >= 0.5 && pricePerBaseUnit <= 8000.0;
  }

  return pricePerBaseUnit >= 0.05 && pricePerBaseUnit <= 2500.0;
}

function inferStoreSkuSamplePackSpec(
  sample: StoreSkuPriceSampleInput,
  fallbackBaseUnit: ConsumptionBaseUnit,
): { net_quantity_base: number | null; net_quantity_unit: ConsumptionBaseUnit } {
  if (sample.store_product_name && sample.store_product_name.trim().length > 0) {
    const parsed = extractCatalogSkuPackSpec(
      {
        id: 'sku_sample',
        descricao: sample.store_product_name,
        commercial_name: sample.store_product_name,
      },
      fallbackBaseUnit,
    );
    if (parsed.net_quantity_base !== null) {
      return {
        net_quantity_base: parsed.net_quantity_base,
        net_quantity_unit: parsed.net_quantity_unit,
      };
    }
  }

  if (
    typeof sample.unit_multiplier === 'number' &&
    Number.isFinite(sample.unit_multiplier) &&
    sample.unit_multiplier > 0 &&
    typeof sample.measurement_unit === 'string' &&
    sample.measurement_unit.trim().length > 0
  ) {
    const unit = sample.measurement_unit.trim().toLowerCase();
    const network = (sample.network ?? '').trim().toLowerCase();
    // St. Marche (Shopify) pode carregar peso de frete legado em measurement_unit/unit_multiplier
    if (network === 'stmarche' && (unit === 'kg' || unit === 'g' || unit === 'gr')) {
      return { net_quantity_base: null, net_quantity_unit: fallbackBaseUnit };
    }
    if (unit === 'kg') {
      // Em pesáveis VTEX (`measurement_unit: 'kg'` com `unit_multiplier < 1`, ex.: 0.13 ou 0.1),
      // `price` representa o preço por 1 kg (e `unit_multiplier` é apenas o incremento do carrinho).
      if (sample.unit_multiplier < 1) {
        return { net_quantity_base: 1, net_quantity_unit: 'kg' };
      }
      return { net_quantity_base: sample.unit_multiplier, net_quantity_unit: 'kg' };
    }
    if (unit === 'g' || unit === 'gr') {
      return { net_quantity_base: sample.unit_multiplier / 1000, net_quantity_unit: 'kg' };
    }
    if (unit === 'l' || unit === 'lt') {
      return { net_quantity_base: sample.unit_multiplier, net_quantity_unit: 'l' };
    }
    if (unit === 'ml') {
      return { net_quantity_base: sample.unit_multiplier / 1000, net_quantity_unit: 'l' };
    }
    if (unit === 'un' || unit === 'und') {
      return { net_quantity_base: sample.unit_multiplier, net_quantity_unit: 'un' };
    }
  }

  return { net_quantity_base: null, net_quantity_unit: fallbackBaseUnit };
}

/**
 * Calcula estatísticas de preço (`p25_price`, `reference_price_median`, `p75_price`)
 * por `product_type_key` a partir de registros em estoque do `store_sku_index`,
 * normalizando embalagens na faixa `[0.5x .. 2.0x]` do tamanho físico típico do nó.
 */
export function computeStoreSkuPriceQuartilesByTaxonomyKey(
  skuSamples: ReadonlyArray<StoreSkuPriceSampleInput>,
  nodes: ReadonlyArray<
    Pick<
      HydratedTaxonomyCommercialNode,
      | 'product_type_key'
      | 'produto_generico'
      | 'product_type_label'
      | 'categoria_macro'
      | 'subcategoria'
      | 'onde_guardamos_efetivo'
      | 'per_capita_daily_consumption'
      | 'consumption_base_unit'
      | 'brand_sensitivity'
      | 'culinary_form_class'
      | 'dimensional_profile'
      | 'basal_config'
    >
  >,
): Map<string, TaxonomyPriceQuartiles> {
  const physicalByKey = new Map<
    string,
    { base_unit: ConsumptionBaseUnit; typical_net_quantity_base: number }
  >();
  for (const node of nodes) {
    const key = node.product_type_key.trim().toLowerCase();
    if (!key) continue;
    const spec = inferPhysicalTaxonomySpecForNode(node);
    physicalByKey.set(key, {
      base_unit: node.dimensional_profile?.base_unit ?? spec.base_unit,
      typical_net_quantity_base:
        node.dimensional_profile?.typical_net_quantity_base ?? spec.typical_net_quantity_base,
    });
  }

  const normalizedSamplesByKey = new Map<string, number[]>();
  const wideNormalizedSamplesByKey = new Map<string, number[]>();
  const rawSamplesByKey = new Map<string, number[]>();

  for (const sample of skuSamples) {
    if (sample.in_stock === false) continue;
    if (typeof sample.price !== 'number' || !Number.isFinite(sample.price) || sample.price <= 0) {
      continue;
    }
    const rawKey = (sample.mapped_product_type_key ?? '').trim().toLowerCase();
    if (!rawKey) continue;
    const canonicalKey =
      resolveObsoleteTaxonomyMergeTarget(rawKey)?.product_type_key.toLowerCase() ?? rawKey;
    const physical = physicalByKey.get(canonicalKey);
    if (!physical) continue;

    const pack = inferStoreSkuSamplePackSpec(sample, physical.base_unit);
    if (
      pack.net_quantity_base !== null &&
      pack.net_quantity_unit === physical.base_unit &&
      physical.typical_net_quantity_base > 0
    ) {
      const pricePerBaseUnit = sample.price / pack.net_quantity_base;
      if (
        !isUnitPricePhysicallyPlausibleForNode({
          productTypeKey: canonicalKey,
          baseUnit: physical.base_unit,
          typicalNetQuantityBase: physical.typical_net_quantity_base,
          pricePerBaseUnit,
        })
      ) {
        continue;
      }
      const sizeRatio = pack.net_quantity_base / physical.typical_net_quantity_base;
      const scale = physical.typical_net_quantity_base / pack.net_quantity_base;
      const normalizedPrice = Math.round(sample.price * scale * 100) / 100;
      if (sizeRatio >= 0.5 && sizeRatio <= 2.0) {
        const list = normalizedSamplesByKey.get(canonicalKey) ?? [];
        list.push(normalizedPrice);
        normalizedSamplesByKey.set(canonicalKey, list);
      } else if (sizeRatio >= 0.1 && sizeRatio <= 10.0) {
        const list = wideNormalizedSamplesByKey.get(canonicalKey) ?? [];
        list.push(normalizedPrice);
        wideNormalizedSamplesByKey.set(canonicalKey, list);
      }
    } else if (pack.net_quantity_base === null) {
      const impliedPricePerBaseUnit =
        physical.typical_net_quantity_base > 0
          ? sample.price / physical.typical_net_quantity_base
          : sample.price;
      if (
        !isUnitPricePhysicallyPlausibleForNode({
          productTypeKey: canonicalKey,
          baseUnit: physical.base_unit,
          typicalNetQuantityBase: physical.typical_net_quantity_base,
          pricePerBaseUnit: impliedPricePerBaseUnit,
        })
      ) {
        continue;
      }
      const list = rawSamplesByKey.get(canonicalKey) ?? [];
      list.push(Math.round(sample.price * 100) / 100);
      rawSamplesByKey.set(canonicalKey, list);
    } else {
      const list = rawSamplesByKey.get(canonicalKey) ?? [];
      list.push(Math.round(sample.price * 100) / 100);
      rawSamplesByKey.set(canonicalKey, list);
    }
  }

  const out = new Map<string, TaxonomyPriceQuartiles>();
  for (const key of physicalByKey.keys()) {
    const samples =
      normalizedSamplesByKey.get(key) ??
      wideNormalizedSamplesByKey.get(key) ??
      rawSamplesByKey.get(key) ??
      [];
    if (samples.length === 0) continue;
    out.set(key, computePriceQuartilesFromSamples(samples));
  }
  return out;
}

/**
 * Carrega estatísticas de preço (`p25`, mediana, `p75`) diretamente do `store_sku_index`
 * com projeção mínima de campos e cache em memória (15 min / invalidado com a versão da taxonomia).
 */
export async function loadFirestoreStoreSkuPriceQuartilesByTaxonomyKey(
  nodes: ReadonlyArray<HydratedTaxonomyCommercialNode>,
  options?: { db?: Firestore; cacheTtlMs?: number; bypassSummaryDoc?: boolean },
): Promise<Map<string, TaxonomyPriceQuartiles>> {
  const now = Date.now();
  const currentVersion = getCommercialRulesCacheVersion();
  const ttlMs = options?.cacheTtlMs ?? STORE_SKU_PRICE_QUARTILES_CACHE_TTL_MS;
  const useSharedCache = !options?.db && ttlMs > 0;

  if (
    useSharedCache &&
    cachedStoreSkuPriceQuartiles &&
    cachedStoreSkuPriceQuartiles.cacheVersion === currentVersion &&
    cachedStoreSkuPriceQuartiles.expiresAtMs > now
  ) {
    return cachedStoreSkuPriceQuartiles.byTaxonomyKey;
  }

  if (useSharedCache && inFlightStoreSkuPriceQuartilesPromise) {
    return inFlightStoreSkuPriceQuartilesPromise;
  }

  const db = options?.db ?? getDb();
  const computeOrRestore = async (): Promise<Map<string, TaxonomyPriceQuartiles>> => {
    // 1) Tenta ler resumo pré-computado em `config/store_sku_price_quartiles_summary` (1 leitura em vez de ~58k)
    if (!options?.bypassSummaryDoc) {
      try {
        const summarySnap = await db
          .collection(STORE_SKU_PRICE_QUARTILES_SUMMARY_COLLECTION)
          .doc(STORE_SKU_PRICE_QUARTILES_SUMMARY_DOC_ID)
          .get();
        if (summarySnap?.exists) {
          const summaryData = (summarySnap.data() as Record<string, unknown> | undefined) ?? {};
          const updatedAtMs =
            typeof summaryData.updated_at_ms === 'number' && Number.isFinite(summaryData.updated_at_ms)
              ? summaryData.updated_at_ms
              : typeof summaryData.updated_at === 'string'
                ? Date.parse(summaryData.updated_at)
                : 0;
          const rawMap =
            summaryData.by_taxonomy_key &&
            typeof summaryData.by_taxonomy_key === 'object' &&
            !Array.isArray(summaryData.by_taxonomy_key)
              ? (summaryData.by_taxonomy_key as Record<string, unknown>)
              : null;
          if (
            rawMap &&
            Number.isFinite(updatedAtMs) &&
            now - updatedAtMs < STORE_SKU_PRICE_QUARTILES_SUMMARY_TTL_MS
          ) {
            const restored = new Map<string, TaxonomyPriceQuartiles>();
            for (const [k, rawVal] of Object.entries(rawMap)) {
              if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
              const rec = rawVal as Record<string, unknown>;
              const p25 = typeof rec.p25_price === 'number' ? rec.p25_price : null;
              const median =
                typeof rec.reference_price_median === 'number'
                  ? rec.reference_price_median
                  : null;
              const p75 = typeof rec.p75_price === 'number' ? rec.p75_price : null;
              if (p25 === null && median === null && p75 === null) continue;
              restored.set(k, {
                p25_price: p25,
                reference_price_median: median,
                p75_price: p75,
              });
            }
            if (restored.size > 0) {
              return restored;
            }
          }
        }
      } catch {
        // Fallback transparente para cálculo direto de `store_sku_index`
      }
    }

    const snap = await db
      .collection(STORE_SKU_INDEX_COLLECTION_NAME)
      .where('in_stock', '==', true)
      .select(
        'mapped_product_type_key',
        'network',
        'price',
        'store_product_name',
        'measurement_unit',
        'unit_multiplier',
      )
      .get();

    const samples: StoreSkuPriceSampleInput[] = [];
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      const mappedKey =
        typeof data.mapped_product_type_key === 'string' && data.mapped_product_type_key.trim()
          ? data.mapped_product_type_key.trim().toLowerCase()
          : null;
      if (!mappedKey) continue;
      const price =
        typeof data.price === 'number' && Number.isFinite(data.price) && data.price > 0
          ? data.price
          : null;
      if (price === null) continue;
      samples.push({
        mapped_product_type_key: mappedKey,
        network: typeof data.network === 'string' ? data.network : null,
        price,
        in_stock: true,
        store_product_name:
          typeof data.store_product_name === 'string' ? data.store_product_name : null,
        measurement_unit:
          typeof data.measurement_unit === 'string' ? data.measurement_unit : null,
        unit_multiplier:
          typeof data.unit_multiplier === 'number' && Number.isFinite(data.unit_multiplier)
            ? data.unit_multiplier
            : null,
      });
    }

    const computed = computeStoreSkuPriceQuartilesByTaxonomyKey(samples, nodes);

    // Persiste resumo compacto em `config/store_sku_price_quartiles_summary` (best-effort)
    if (computed.size > 0) {
      try {
        const serialized: Record<string, TaxonomyPriceQuartiles> = {};
        for (const [k, v] of computed.entries()) {
          serialized[k] = v;
        }
        const summaryRef = db
          .collection(STORE_SKU_PRICE_QUARTILES_SUMMARY_COLLECTION)
          .doc(STORE_SKU_PRICE_QUARTILES_SUMMARY_DOC_ID);
        if (typeof summaryRef?.set === 'function') {
          void summaryRef
            .set(
              {
                updated_at: new Date(now).toISOString(),
                updated_at_ms: now,
                total_keys: computed.size,
                by_taxonomy_key: serialized,
              },
              { merge: false },
            )
            .catch(() => undefined);
        }
      } catch {
        // Ignora silenciosamente em bancos mockados de teste
      }
    }

    return computed;
  };

  const fetchPromise = computeOrRestore();
  if (useSharedCache) {
    inFlightStoreSkuPriceQuartilesPromise = fetchPromise;
  }

  try {
    const computed = await fetchPromise;
    if (useSharedCache) {
      cachedStoreSkuPriceQuartiles = {
        cacheVersion: currentVersion,
        expiresAtMs: Date.now() + ttlMs,
        byTaxonomyKey: computed,
      };
    }
    return computed;
  } finally {
    if (useSharedCache && inFlightStoreSkuPriceQuartilesPromise === fetchPromise) {
      inFlightStoreSkuPriceQuartilesPromise = null;
    }
  }
}

/**
 * Monta o payload estruturado de regras comerciais para consumo direto pelo Recompra (Mobile)
 * em `GET /api/taxonomy/commercial-rules`.
 */
export function buildMobileCommercialRulesPayload(params: {
  nodes: ReadonlyArray<HydratedTaxonomyCommercialNode>;
  storeTrees: ReadonlyArray<StoreCategoryTreeDoc>;
  providers?: ReadonlyArray<StoreCategoryProvider>;
  priceQuartilesByTaxonomyKey?:
    | ReadonlyMap<string, TaxonomyPriceQuartiles>
    | Readonly<Record<string, TaxonomyPriceQuartiles>>;
}) {
  const providers = params.providers ?? getRegisteredStoreCategoryProviders();
  const networkSlugs = providers.map((p) => p.slug);
  const treesBySlug = new Map(params.storeTrees.map((t) => [t.rede_slug, t]));
  const lookupQuartiles = (ptk: string): TaxonomyPriceQuartiles | null => {
    const mapOrObj = params.priceQuartilesByTaxonomyKey;
    if (!mapOrObj) return null;
    const lower = ptk.trim().toLowerCase();
    if (mapOrObj instanceof Map) {
      return mapOrObj.get(lower) ?? mapOrObj.get(ptk) ?? null;
    }
    const rec = mapOrObj as Readonly<Record<string, TaxonomyPriceQuartiles>>;
    return rec[lower] ?? rec[ptk] ?? null;
  };

  const networks: Record<
    string,
    {
      name: string;
      platform: string;
      status: string;
      total_paths: number;
      updated_at: string | null;
    }
  > = {};

  const departmentMapByNetwork: Record<string, Record<string, string[]>> = {};
  const aisleMapByNetwork: Record<string, MobileNetworkAisleMap> = {};

  const dedupeSeenByNet = new Map<string, Map<string, Set<string>>>();
  const pushUniqueAislePath = (
    slug: string,
    bucket: keyof MobileNetworkAisleMap,
    key: string | null | undefined,
    rawPath: string | null | undefined,
  ) => {
    if (!key || !rawPath) return;
    const cleanKey = key.trim();
    const cleanPath = rawPath.trim();
    if (!cleanKey || !cleanPath) return;
    if (!aisleMapByNetwork[slug]) {
      aisleMapByNetwork[slug] = {
        by_product_type_key: {},
        by_group_key: {},
        by_macro: {},
      };
    }
    const mapKey = `${slug}::${bucket}`;
    let bucketSeen = dedupeSeenByNet.get(mapKey);
    if (!bucketSeen) {
      bucketSeen = new Map<string, Set<string>>();
      dedupeSeenByNet.set(mapKey, bucketSeen);
    }
    let seenPaths = bucketSeen.get(cleanKey);
    if (!seenPaths) {
      seenPaths = new Set<string>();
      bucketSeen.set(cleanKey, seenPaths);
    }
    const normPath = normalizeAsciiComparisonText(cleanPath.replace(/[\\|/»]+/g, ' > '));
    if (!normPath || seenPaths.has(normPath)) return;
    seenPaths.add(normPath);

    const targetRecord = aisleMapByNetwork[slug]![bucket];
    const list = targetRecord[cleanKey] ?? [];
    list.push(cleanPath);
    targetRecord[cleanKey] = list;
  };

  for (const provider of providers) {
    const tree = treesBySlug.get(provider.slug);
    networks[provider.slug] = {
      name: provider.name,
      platform: provider.platform,
      status: tree?.status ?? 'not_synced',
      total_paths: tree?.total_paths ?? 0,
      updated_at: tree?.updated_at ?? null,
    };
    departmentMapByNetwork[provider.slug] = {};
    aisleMapByNetwork[provider.slug] = {
      by_product_type_key: {},
      by_group_key: {},
      by_macro: {},
    };
  }

  const activeNodes = params.nodes.filter((node) => node.active !== false);
  const activeKeySet = new Set(activeNodes.map((n) => n.product_type_key.trim().toLowerCase()));
  const activeMacroSet = new Set(activeNodes.map((n) => n.categoria_macro.trim().toLowerCase()));
  const activeGroupSet = new Set<string>();
  const rulesByKey: Record<string, MobileCommercialRuleEntry> = {};

  const extractGroupKey = (ptk: string): string | null => {
    const sep = ptk.indexOf('__');
    if (sep <= 0) return null;
    const prefix = ptk.slice(0, sep).trim().toLowerCase();
    return prefix.length >= 2 ? prefix : null;
  };

  const taxonomy = activeNodes.map((node) => {
    const groupKey = extractGroupKey(node.product_type_key);
    if (groupKey) activeGroupSet.add(groupKey);
    const mapped = {
      ...createEmptyMappedStoreCategories(networkSlugs),
      ...(node.mapped_store_categories ?? {}),
    };

    for (const [slug, paths] of Object.entries(mapped)) {
      if (!departmentMapByNetwork[slug]) {
        departmentMapByNetwork[slug] = {};
      }
      for (const path of paths) {
        const list = departmentMapByNetwork[slug]![path] ?? [];
        if (!list.includes(node.product_type_key)) {
          list.push(node.product_type_key);
          departmentMapByNetwork[slug]![path] = list;
        }
        pushUniqueAislePath(slug, 'by_product_type_key', node.product_type_key, path);
        if (groupKey) {
          pushUniqueAislePath(slug, 'by_group_key', groupKey, path);
        }
        if (node.categoria_macro) {
          pushUniqueAislePath(slug, 'by_macro', node.categoria_macro, path);
        }
      }
    }

    const physicalSpec = inferPhysicalTaxonomySpecForNode(node);
    const resolvedTypicalNetQty =
      node.dimensional_profile?.typical_net_quantity_base ?? physicalSpec.typical_net_quantity_base;
    const resolvedBaseUnit = node.dimensional_profile?.base_unit ?? physicalSpec.base_unit;
    const mergedDimensional: DimensionalProfile = node.dimensional_profile
      ? {
          ...node.dimensional_profile,
          typical_net_quantity_base: resolvedTypicalNetQty,
          base_unit: resolvedBaseUnit,
        }
      : {
          price_basis: physicalSpec.expected_price_basis,
          unit: physicalSpec.dimensional_unit,
          ...(physicalSpec.typical_unit_weight_kg !== undefined
            ? { typical_unit_weight_kg: physicalSpec.typical_unit_weight_kg }
            : {}),
          typical_net_quantity_base: resolvedTypicalNetQty,
          base_unit: resolvedBaseUnit,
        };

    const resolvedBrandSensitivity = node.brand_sensitivity ?? physicalSpec.brand_sensitivity;
    const resolvedCulinaryFormClass = node.culinary_form_class ?? physicalSpec.culinary_form_class;
    const fallbackQuartiles = lookupQuartiles(node.product_type_key);
    const resolvedReferencePriceMedian =
      node.reference_price_median ?? fallbackQuartiles?.reference_price_median ?? null;
    const resolvedP25Price = node.p25_price ?? fallbackQuartiles?.p25_price ?? null;
    const resolvedP75Price = node.p75_price ?? fallbackQuartiles?.p75_price ?? null;
    const resolvedPerCapitaDaily =
      node.per_capita_daily_consumption ?? physicalSpec.per_capita_daily_consumption;
    const resolvedConsumptionBaseUnit =
      node.consumption_base_unit ?? physicalSpec.consumption_base_unit;
    const resolvedDefaultBasalDays =
      sanitizeDefaultBasalDays(node.default_basal_days) ?? physicalSpec.default_basal_days_2p;
    const resolvedSearchAliases = node.search_aliases ?? [];
    const canonicalName =
      node.produto_generico || node.product_type_label || node.product_type_key;
    const { negative_keywords, excluded_terms } = resolveNodeNegativeKeywordsAndExcludedTerms({
      product_type_key: node.product_type_key,
      produto_generico: canonicalName,
      categoria_macro: node.categoria_macro,
      subcategoria: node.subcategoria,
      culinary_form_class: resolvedCulinaryFormClass,
      persisted_negative_keywords: node.negative_keywords,
      persisted_excluded_terms: node.excluded_terms,
    });

    rulesByKey[node.product_type_key] = {
      product_type_key: node.product_type_key,
      group_key: groupKey,
      canonical_name: canonicalName,
      produto_generico: node.produto_generico,
      product_type_label: node.product_type_label || node.produto_generico,
      categoria_macro: node.categoria_macro,
      subcategoria: node.subcategoria,
      onde_guardamos_efetivo: node.onde_guardamos_efetivo,
      search_aliases: resolvedSearchAliases,
      negative_keywords,
      excluded_terms,
      mapped_store_categories: mapped,
      dimensional_profile: {
        ...mergedDimensional,
        typical_net_quantity_base: resolvedTypicalNetQty,
        base_unit: resolvedBaseUnit,
        expected_price_basis: mergedDimensional.price_basis,
      },
      brand_sensitivity: resolvedBrandSensitivity,
      culinary_form_class: resolvedCulinaryFormClass,
      reference_price_median: resolvedReferencePriceMedian,
      p25_price: resolvedP25Price,
      p75_price: resolvedP75Price,
      per_capita_daily_consumption: resolvedPerCapitaDaily,
      consumption_base_unit: resolvedConsumptionBaseUnit,
      default_basal_days: resolvedDefaultBasalDays,
    };

    return {
      id: node.id,
      product_type_key: node.product_type_key,
      produto_generico: node.produto_generico,
      product_type_label: node.product_type_label || node.produto_generico,
      categoria_macro: node.categoria_macro,
      subcategoria: node.subcategoria,
      onde_guardamos_efetivo: node.onde_guardamos_efetivo,
      default_basal_days: resolvedDefaultBasalDays,
      per_capita_daily_consumption: resolvedPerCapitaDaily,
      consumption_base_unit: resolvedConsumptionBaseUnit,
      brand_sensitivity: resolvedBrandSensitivity,
      culinary_form_class: resolvedCulinaryFormClass,
      reference_price_median: resolvedReferencePriceMedian,
      p25_price: resolvedP25Price,
      p75_price: resolvedP75Price,
      basal_config: node.basal_config ?? null,
      active: node.active !== false,
      mapped_store_categories: mapped,
      search_aliases: resolvedSearchAliases,
      dimensional_profile: mergedDimensional,
      manual_commercial_override: node.manual_commercial_override === true,
      updated_at: node.updated_at ?? null,
    };
  });

  // Incorpora `aisle_mappings` (Folha + Corredor/Grupo) de `store_category_trees` no mapa de corredores do Mobile
  for (const provider of providers) {
    const tree = treesBySlug.get(provider.slug);
    const aisleMappings = tree?.aisle_mappings;
    if (!aisleMappings || typeof aisleMappings !== 'object') continue;
    for (const entry of Object.values(aisleMappings)) {
      if (!entry || typeof entry !== 'object') continue;
      const rawPath = typeof entry.raw_path === 'string' ? entry.raw_path.trim() : '';
      if (!rawPath) continue;

      if (entry.level === 'leaf' && entry.mapped_product_type_key) {
        const ptk = entry.mapped_product_type_key.trim().toLowerCase();
        if (activeKeySet.has(ptk)) {
          pushUniqueAislePath(provider.slug, 'by_product_type_key', ptk, rawPath);
          const deptList = departmentMapByNetwork[provider.slug]![rawPath] ?? [];
          if (!deptList.includes(ptk)) {
            deptList.push(ptk);
            departmentMapByNetwork[provider.slug]![rawPath] = deptList;
          }
        }
      }

      const entryGroupKey =
        (typeof entry.mapped_group_key === 'string' && entry.mapped_group_key.trim().toLowerCase()) ||
        (entry.mapped_product_type_key ? extractGroupKey(entry.mapped_product_type_key) : null);
      if (entryGroupKey && (activeGroupSet.size === 0 || activeGroupSet.has(entryGroupKey))) {
        pushUniqueAislePath(provider.slug, 'by_group_key', entryGroupKey, rawPath);
      }

      if (
        typeof entry.mapped_categoria_macro === 'string' &&
        entry.mapped_categoria_macro.trim().length > 0 &&
        (activeMacroSet.size === 0 ||
          activeMacroSet.has(entry.mapped_categoria_macro.trim().toLowerCase()))
      ) {
        pushUniqueAislePath(provider.slug, 'by_macro', entry.mapped_categoria_macro.trim(), rawPath);
      }
    }
  }

  return {
    ok: true,
    generated_at: new Date().toISOString(),
    total_nodes: taxonomy.length,
    rulesByKey,
    networks,
    taxonomy,
    department_map_by_network: departmentMapByNetwork,
    aisle_map_by_network: aisleMapByNetwork,
  };
}

export interface CanonicalNodeSeed {
  product_type_key: string;
  produto_generico: string;
  product_type_label?: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: string;
  gpc?: string | null;
}

export interface AutoEnrichCanonicalNodesResult {
  queued: number;
  enriched: number;
  skippedAlreadyEnriched: number;
  skippedManualOverride: number;
  skippedInFlight: number;
  failed: number;
  errors: string[];
}

export interface AutoEnrichCanonicalNodesDeps {
  taxonomyStore?: ProductTaxonomyStore;
  treeStore?: StoreCategoryTreeStore;
  providers?: ReadonlyArray<StoreCategoryProvider>;
  aiEnrichFn?: CommercialEnrichmentAiFn;
  envSource?: NodeJS.ProcessEnv;
  concurrency?: number;
}

const inFlightAutoEnrichKeys = new Set<string>();

function hasAnyMappedStorePaths(mapped: MappedStoreCategories | undefined): boolean {
  if (!mapped) return false;
  return Object.values(mapped).some((paths) => Array.isArray(paths) && paths.length > 0);
}

/**
 * Auto-enriquecimento comercial imediato para nós canônicos recém-criados ou vinculados
 * pela Ingestão de NF (`gemini_layer1`) ou pela Mesa de Curadoria:
 * - Verifica em `product_taxonomy` se o nó ainda não possui `dimensional_profile`,
 *   `search_aliases` ou `mapped_store_categories`.
 * - Nunca reprocessa nem sobrescreve nós já enriquecidos ou marcados com `manual_override` /
 *   `manual_commercial_override`.
 * - Executa `gemini-3.5-flash-lite` (`ThinkingLevel.MINIMAL`, `responseMimeType: "application/json"`)
 *   cruzando os caminhos já salvos em `store_category_trees`.
 */
export async function ensureCanonicalNodesCommercialEnrichment(
  seeds: ReadonlyArray<CanonicalNodeSeed>,
  deps?: AutoEnrichCanonicalNodesDeps,
): Promise<AutoEnrichCanonicalNodesResult> {
  const dedupedSeeds = new Map<string, CanonicalNodeSeed>();
  for (const seed of seeds) {
    const cleanKey = seed.product_type_key.trim().toLowerCase();
    if (!cleanKey || !isValidCanonicalProductTypeKey(cleanKey)) continue;
    if (!dedupedSeeds.has(cleanKey)) {
      dedupedSeeds.set(cleanKey, {
        ...seed,
        product_type_key: cleanKey,
        produto_generico:
          sanitizeCanonicalGenericName(seed.produto_generico) ?? seed.produto_generico.trim(),
      });
    }
  }

  const result: AutoEnrichCanonicalNodesResult = {
    queued: dedupedSeeds.size,
    enriched: 0,
    skippedAlreadyEnriched: 0,
    skippedManualOverride: 0,
    skippedInFlight: 0,
    failed: 0,
    errors: [],
  };

  if (dedupedSeeds.size === 0) {
    return result;
  }

  const taxonomyStore = deps?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const treeStore = deps?.treeStore ?? new FirestoreStoreCategoryTreeStore();
  const providers = deps?.providers ?? getRegisteredStoreCategoryProviders();
  const networkSlugs = providers.map((p) => p.slug);
  const aiEnrichFn: CommercialEnrichmentAiFn =
    deps?.aiEnrichFn ??
    ((input) => suggestCommercialEnrichmentWithGemini(input, { envSource: deps?.envSource }));
  const concurrency = Math.max(1, Math.min(4, Math.floor(deps?.concurrency ?? 3)));

  let cachedTreesBySlug: Map<string, StoreCategoryTreeDoc> | null = null;
  const loadTreesOnce = async (): Promise<Map<string, StoreCategoryTreeDoc>> => {
    if (!cachedTreesBySlug) {
      const trees = await treeStore.listTrees().catch(() => []);
      cachedTreesBySlug = new Map(trees.map((t) => [t.rede_slug, t]));
    }
    return cachedTreesBySlug;
  };

  const entries = Array.from(dedupedSeeds.values());

  for (let i = 0; i < entries.length; i += concurrency) {
    const chunk = entries.slice(i, i + concurrency);
    await Promise.allSettled(
      chunk.map(async (seed) => {
        const docId = sanitizeFirestoreDocId(seed.product_type_key);
        if (inFlightAutoEnrichKeys.has(docId)) {
          result.skippedInFlight += 1;
          return;
        }
        inFlightAutoEnrichKeys.add(docId);

        try {
          const existing = await taxonomyStore.getTaxonomyNode(docId).catch(() => null);

          // Proteção absoluta: nós com `manual_override` ou `manual_commercial_override` jamais são reprocessados
          if (
            existing &&
            (existing.manual_override === true ||
              (existing.manual_commercial_override === true &&
                isFieldManuallyLocked(existing, 'mapped_store_categories') &&
                isFieldManuallyLocked(existing, 'search_aliases') &&
                isFieldManuallyLocked(existing, 'dimensional_profile')))
          ) {
            result.skippedManualOverride += 1;
            return;
          }

          const lockMapped = existing ? isFieldManuallyLocked(existing, 'mapped_store_categories') : false;
          const lockAliases = existing ? isFieldManuallyLocked(existing, 'search_aliases') : false;
          const lockDim = existing ? isFieldManuallyLocked(existing, 'dimensional_profile') : false;

          const hasDimensional = Boolean(existing?.dimensional_profile);
          const hasAliases = Array.isArray(existing?.search_aliases);
          const hasMappedPaths = hasAnyMappedStorePaths(existing?.mapped_store_categories);
          const alreadyEnrichedOnce =
            Boolean(existing?.commercial_enriched_at) &&
            hasDimensional &&
            hasAliases &&
            (hasMappedPaths ||
              Boolean(
                existing?.mapped_tree_versions &&
                  Object.keys(existing.mapped_tree_versions).length > 0,
              ));

          if (alreadyEnrichedOnce) {
            result.skippedAlreadyEnriched += 1;
            return;
          }

          const needDimensional = !lockDim && !hasDimensional;
          const needAliases = !lockAliases && !hasAliases;

          const treesBySlug = await loadTreesOnce();
          const observedGpc = createEmptyMappedStoreCategories(networkSlugs);
          if (seed.gpc) {
            const extracted = extractRetailerPathFromGpc(seed.gpc, providers);
            if (extracted) {
              observedGpc[extracted.redeSlug] = [extracted.cleanPath];
            }
          }

          const targetMappingNetworks: string[] = [];
          if (!lockMapped && !hasMappedPaths) {
            for (const slug of networkSlugs) {
              const treeSig = buildStoreTreeVersionSignature(treesBySlug.get(slug));
              const prevSig = existing?.mapped_tree_versions?.[slug] ?? null;
              if (treeSig !== null && prevSig !== treeSig) {
                targetMappingNetworks.push(slug);
              } else if ((observedGpc[slug]?.length ?? 0) > 0 && prevSig !== 'gpc') {
                targetMappingNetworks.push(slug);
              }
            }
          }
          const needMapping = !lockMapped && targetMappingNetworks.length > 0;

          if (!needDimensional && !needAliases && !needMapping) {
            result.skippedAlreadyEnriched += 1;
            return;
          }

          const nowIso = new Date().toISOString();
          const hydratedNode: HydratedTaxonomyCommercialNode = {
            id: docId,
            product_type_key: seed.product_type_key,
            produto_generico: existing?.produto_generico || seed.produto_generico,
            product_type_label:
              existing?.product_type_label || seed.product_type_label || seed.produto_generico,
            categoria_macro: existing?.categoria_macro || seed.categoria_macro,
            subcategoria: existing?.subcategoria || seed.subcategoria,
            onde_guardamos_efetivo:
              existing?.onde_guardamos_efetivo || seed.onde_guardamos_efetivo,
            mapped_store_categories: existing?.mapped_store_categories,
            mapped_tree_versions: existing?.mapped_tree_versions,
            search_aliases: existing?.search_aliases,
            dimensional_profile: existing?.dimensional_profile,
            manual_override: existing?.manual_override ?? false,
            manual_commercial_override: existing?.manual_commercial_override ?? false,
            manual_commercial_fields: existing?.manual_commercial_fields,
            commercial_enriched_at: existing?.commercial_enriched_at ?? null,
            commercial_enrichment_model: existing?.commercial_enrichment_model ?? null,
            created_at: existing?.created_at ?? nowIso,
            updated_at: nowIso,
            sku_count: 1,
            observed_gpc_paths: observedGpc,
            persisted_in_product_taxonomy: Boolean(existing),
          };

          const candidatePathsByNetwork = needMapping
            ? selectCandidateStorePathsForNode(hydratedNode, treesBySlug, targetMappingNetworks)
            : {};

          const suggestion = await aiEnrichFn({
            node: hydratedNode,
            candidatePathsByNetwork,
            networkSlugs: needMapping ? targetMappingNetworks : networkSlugs,
            requestedFields: {
              mapDepartments: needMapping,
              generateAliases: needAliases,
              generateDimensional: needDimensional,
            },
          });

          const updatePayload: Record<string, unknown> = {
            product_type_key: hydratedNode.product_type_key,
            produto_generico: hydratedNode.produto_generico,
            product_type_label: hydratedNode.product_type_label,
            categoria_macro: hydratedNode.categoria_macro,
            subcategoria: hydratedNode.subcategoria,
            onde_guardamos_efetivo: hydratedNode.onde_guardamos_efetivo,
            commercial_enriched_at: nowIso,
            commercial_enrichment_model: CURATION_GEMINI_MODEL,
            created_at: existing?.created_at ?? nowIso,
            updated_at: nowIso,
          };

          if (needMapping && !lockMapped) {
            const mergedMapped: MappedStoreCategories = {
              ...createEmptyMappedStoreCategories(networkSlugs),
              ...(existing?.mapped_store_categories ?? {}),
            };
            const nextVersions: Record<string, string> = {
              ...(existing?.mapped_tree_versions ?? {}),
            };
            for (const slug of targetMappingNetworks) {
              if (
                suggestion.mapped_store_categories &&
                Array.isArray(suggestion.mapped_store_categories[slug])
              ) {
                mergedMapped[slug] = suggestion.mapped_store_categories[slug]!;
              }
              const sig = buildStoreTreeVersionSignature(treesBySlug.get(slug));
              if (sig) {
                nextVersions[slug] = sig;
              } else if ((observedGpc[slug]?.length ?? 0) > 0) {
                nextVersions[slug] = 'gpc';
              }
            }
            updatePayload.mapped_store_categories = mergedMapped;
            updatePayload.mapped_tree_versions = nextVersions;
          } else if (!existing?.mapped_store_categories) {
            updatePayload.mapped_store_categories = createEmptyMappedStoreCategories(networkSlugs);
          }

          if (needAliases && !lockAliases && suggestion.search_aliases !== undefined) {
            updatePayload.search_aliases = suggestion.search_aliases;
          }

          if (
            needAliases &&
            !lockAliases &&
            Array.isArray(suggestion.negative_keywords) &&
            (!Array.isArray(existing?.negative_keywords) || existing.negative_keywords.length === 0)
          ) {
            updatePayload.negative_keywords = (
              sanitizeTermList(suggestion.negative_keywords) ?? []
            ).slice(0, 40);
          }

          if (needDimensional && !lockDim && suggestion.dimensional_profile !== undefined) {
            updatePayload.dimensional_profile = suggestion.dimensional_profile;
          }

          await taxonomyStore.saveTaxonomyNode(docId, updatePayload);
          result.enriched += 1;
        } catch (err) {
          result.failed += 1;
          const msg = err instanceof Error ? err.message : String(err ?? 'Erro desconhecido');
          if (result.errors.length < 5) {
            result.errors.push(`${seed.product_type_key}: ${msg}`);
          }
        } finally {
          inFlightAutoEnrichKeys.delete(docId);
        }
      }),
    );
  }

  return result;
}

/**
 * Dispara o auto-enriquecimento de nós canônicos de forma assíncrona e não-bloqueante
 * (fire-and-forget seguro, sem jamais lançar rejeições não tratadas nem atrasar o cupom).
 */
export function triggerAsyncCanonicalNodesEnrichment(
  seeds: ReadonlyArray<CanonicalNodeSeed>,
  deps?: AutoEnrichCanonicalNodesDeps,
): Promise<AutoEnrichCanonicalNodesResult> | null {
  if (seeds.length === 0) return null;
  if (!deps?.aiEnrichFn) {
    const clientOpts = buildGeminiClientOptions(deps?.envSource ?? process.env);
    if (!clientOpts) return null;
  }

  const job = Promise.resolve()
    .then(() => ensureCanonicalNodesCommercialEnrichment(seeds, deps))
    .catch(
      (err): AutoEnrichCanonicalNodesResult => ({
        queued: seeds.length,
        enriched: 0,
        skippedAlreadyEnriched: 0,
        skippedManualOverride: 0,
        skippedInFlight: 0,
        failed: seeds.length,
        errors: [err instanceof Error ? err.message : String(err ?? 'Erro assíncrono')],
      }),
    );

  return job;
}

/**
 * Incorpora uma trilha departamental real (`store_category_path`) no `mapped_store_categories`
 * de um nó em `product_taxonomy` (usado pela retroalimentação de sessões fechadas).
 * Respeita estritamente `manual_override` / `manual_commercial_override` e evita duplicatas.
 */
export async function incorporateMappedStoreCategoryIntoTaxonomyNode(
  params: {
    productTypeKey: string;
    networkSlug: string;
    storeCategoryPath: string;
    nodeMetadata?: Partial<CanonicalNodeSeed>;
  },
  deps?: {
    taxonomyStore?: ProductTaxonomyStore;
    providers?: ReadonlyArray<StoreCategoryProvider>;
    nowIso?: string;
  },
): Promise<{
  incorporated: boolean;
  reason:
    | 'incorporated'
    | 'already_present'
    | 'manual_override'
    | 'invalid_input'
    | 'node_not_found';
  canonicalPath: string | null;
}> {
  const cleanKey = params.productTypeKey.trim().toLowerCase();
  const cleanNetwork = params.networkSlug.trim().toLowerCase();
  if (!isValidCanonicalProductTypeKey(cleanKey) || !/^[a-z0-9_-]{2,40}$/.test(cleanNetwork)) {
    return { incorporated: false, reason: 'invalid_input', canonicalPath: null };
  }

  const providers = deps?.providers ?? getRegisteredStoreCategoryProviders();
  const provider = providers.find((p) => p.slug === cleanNetwork);
  const canonicalPath = normalizeStoreCategoryPathString(params.storeCategoryPath, provider);
  if (!canonicalPath) {
    return { incorporated: false, reason: 'invalid_input', canonicalPath: null };
  }

  const taxonomyStore = deps?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const docId = sanitizeFirestoreDocId(cleanKey);
  const existing = await taxonomyStore.getTaxonomyNode(docId).catch(() => null);

  if (!existing) {
    console.warn(
      `[product_taxonomy][whitelist_guard] Ignorando incorporação de mapped_store_categories para nó inexistente (criação bloqueada): ${cleanKey} (rede=${cleanNetwork})`,
    );
    return { incorporated: false, reason: 'node_not_found', canonicalPath };
  }

  if (existing && isFieldManuallyLocked(existing, 'mapped_store_categories')) {
    return { incorporated: false, reason: 'manual_override', canonicalPath };
  }

  const networkSlugs = providers.map((p) => p.slug);
  const mergedMapped: MappedStoreCategories = {
    ...createEmptyMappedStoreCategories(networkSlugs),
    ...(existing?.mapped_store_categories ?? {}),
  };
  const currentList = mergedMapped[cleanNetwork] ?? [];
  const targetNorm = normalizeForCompare(canonicalPath);
  if (currentList.some((p) => normalizeForCompare(p) === targetNorm)) {
    return { incorporated: false, reason: 'already_present', canonicalPath };
  }

  mergedMapped[cleanNetwork] = [...currentList, canonicalPath].slice(0, 12);
  const nowIso = deps?.nowIso ?? new Date().toISOString();

  const payload: Record<string, unknown> = {
    product_type_key: cleanKey,
    produto_generico:
      existing?.produto_generico ||
      params.nodeMetadata?.produto_generico ||
      cleanKey.split('__').pop()?.replace(/_/g, ' ') ||
      cleanKey,
    product_type_label:
      existing?.product_type_label ||
      params.nodeMetadata?.product_type_label ||
      params.nodeMetadata?.produto_generico ||
      cleanKey,
    categoria_macro: existing?.categoria_macro || params.nodeMetadata?.categoria_macro || '',
    subcategoria: existing?.subcategoria || params.nodeMetadata?.subcategoria || '',
    onde_guardamos_efetivo:
      existing?.onde_guardamos_efetivo || params.nodeMetadata?.onde_guardamos_efetivo || '',
    mapped_store_categories: mergedMapped,
    created_at: existing?.created_at ?? nowIso,
    updated_at: nowIso,
  };

  await taxonomyStore.saveTaxonomyNode(docId, payload);
  return { incorporated: true, reason: 'incorporated', canonicalPath };
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatDimensionalForMarkdown(profile?: DimensionalProfile): string {
  if (!profile) return '—';
  const weight =
    typeof profile.typical_unit_weight_kg === 'number'
      ? ` (~${profile.typical_unit_weight_kg} kg/un)`
      : '';
  return `\`${profile.price_basis}\` (${profile.unit})${weight}`;
}

/**
 * Gera o documento Markdown completo (`recompra-criterios-taxonomia-ia.md`) contendo:
 * 1. Timestamp de exportação e modelo de IA ativo (`gemini-3.5-flash-lite`);
 * 2. Texto integral dos prompts de classificação de SKUs e de enriquecimento estrutural multi-rede;
 * 3. Regras comerciais e de desambiguação aplicadas (`dimensional_profile`, `search_aliases`,
 *    `mapped_store_categories` e travas de `manual_override`);
 * 4. Tabela completa dos nós canônicos ativos agrupados pelas 11 categorias macro oficiais.
 */
export function buildTaxonomyCriteriaMarkdown(params: {
  nodes: ReadonlyArray<HydratedTaxonomyCommercialNode>;
  storeTrees?: ReadonlyArray<StoreCategoryTreeDoc>;
  providers?: ReadonlyArray<StoreCategoryProvider>;
  exportedAt?: string;
  model?: string;
}): string {
  const exportedAt = params.exportedAt ?? new Date().toISOString();
  const model = params.model ?? CURATION_GEMINI_MODEL;
  const providers = params.providers ?? getRegisteredStoreCategoryProviders();
  const treesBySlug = new Map((params.storeTrees ?? []).map((t) => [t.rede_slug, t]));
  const activeNodes = params.nodes.filter((node) => node.active !== false);

  const skuClassifierPrompt = buildCurationSystemInstruction();
  const commercialEnricherPrompt = buildCommercialEnrichmentSystemInstruction({
    mapDepartments: true,
    generateAliases: true,
    generateDimensional: true,
  });

  const lines: string[] = [
    '# Recompra Core — Critérios da Taxonomia Mestre & Prompts de IA',
    '',
    '## 1. Metadados da Exportação',
    '',
    `- **Exportado em (UTC):** \`${exportedAt}\``,
    `- **Modelo de IA ativo:** \`${model}\` (\`ThinkingLevel.MINIMAL\`, \`responseMimeType: "application/json"\`)`,
    `- **Contrato de chave canônica:** \`subcategoria_slug__produto_generico_slug\` (11 categorias macro oficiais; campo \`gpc\` mantido isolado)`,
    `- **Total de nós canônicos ativos:** ${activeNodes.length}`,
    `- **Redes varejistas monitoradas (${providers.length}):** ${providers
      .map((p) => {
        const tree = treesBySlug.get(p.slug);
        return `${p.name} (\`${p.slug}\`: ${tree?.total_paths ?? 0} caminhos)`;
      })
      .join(' · ')}`,
    '',
    '---',
    '',
    '## 2. Prompts Ativos de IA (`gemini-3.5-flash-lite`)',
    '',
    '### 2.1 Prompt de Classificação de SKUs (Ingestão NFC-e & Mesa de Curadoria)',
    '',
    '```text',
    skuClassifierPrompt,
    '```',
    '',
    '### 2.2 Prompt de Enriquecimento Estrutural Multi-Rede (`product_taxonomy` × `store_category_trees`)',
    '',
    '```text',
    commercialEnricherPrompt,
    '```',
    '',
    '---',
    '',
    '## 3. Regras Comerciais, Desambiguação e Travas de Governança',
    '',
    '### 3.1 Estrutura Comercial de Cada Nó Canônico (`product_taxonomy`)',
    '',
    '- **`dimensional_profile`**: define a base física de comparação de preço entre redes (`PER_WEIGHT` em `kg`, `PER_VOLUME` em `L` **exclusivamente para líquidos medidos em ml/L**, ou `PER_PACK` em `un`/`kg`), com `typical_unit_weight_kg` opcional. Molhos pastosos/cremosos vendidos em gramas (ketchup, mostarda, maionese, molho pesto) e frutas congeladas (mirtilo/morango congelado) usam obrigatoriamente `PER_PACK (kg)` — jamais `PER_VOLUME`.',
    '- **`search_aliases` e `negative_keywords`**: termos conceituais e genéricos em português correto (proibidas marcas comerciais, abreviações fiscais truncadas e sinônimos genéricos que colidam entre nós distintos).',
    '- **`mapped_store_categories`**: mapeamento multi-rede ancorado em caminhos reais de `store_category_trees` (Mambo, Pão de Açúcar, St. Marche, Natural da Terra); na classificação de `store_sku_index`, a Camada 2 restringe a família do corredor e a Camada 3 valida o título do SKU.',
    '- **Travas de proteção manual (`manual_override` / `manual_commercial_override` / `manual_commercial_fields`)**: qualquer SKU com `manual_override: true` em `global_products_catalog` ou nó/campo bloqueado manualmente em `product_taxonomy` é **100% preservado** por rotinas de migração, enriquecimento em lote e propagação.',
    '- **Isolamento de `gpc`**: o campo `gpc` permanece estritamente isolado como pista semântica de entrada, jamais sobrescrevendo `categoria_macro`, `subcategoria`, `produto_generico` ou `product_type_key`.',
    '',
    '### 3.2 Guardrails Negativos e Blindagem Determinística (Zero Marcas)',
    '',
    '- **Cabeça sintática (head noun):** o substantivo principal do título prevalece sobre modificadores de sabor, uso ou preparo.',
    '- **Isolamento de espécie proteica:** cortes bovinos, suínos, aves e pescados permanecem estritamente isolados entre si, e pratos prontos/congelados nunca entram em cortes in natura.',
    '- **Precedência composta e forma físico-comercial:** termos compostos mais específicos vencem termos genéricos curtos; em Pet, alimentos úmidos/sachês/petiscos ficam separados de ração seca.',
    '- **Isolamento de nós auxiliares não cotáveis (`quotable: false`):** itens duráveis de bazar (`utilidades_domesticas__bazar_nao_recorrente`) permanecem fora da competição de cotação dos nós canônicos ativos.',
    '- **Proibição de chaves legadas/lixo:** nunca gerar `Outros`, `Curadoria Pendente`, nós desativados (`active: false`) ou chaves contendo nomes próprios/marcas comerciais.',
    '',
    '---',
    '',
    `## 4. Catálogo Completo de Nós Canônicos Ativos (${activeNodes.length} nós em 11 Categorias Macro)`,
    '',
  ];

  const nodesByMacro = new Map<string, HydratedTaxonomyCommercialNode[]>();
  for (const macro of OFFICIAL_CATEGORIA_MACRO_LIST) {
    nodesByMacro.set(macro, []);
  }
  const extraMacroNodes: HydratedTaxonomyCommercialNode[] = [];

  for (const node of activeNodes) {
    const bucket = nodesByMacro.get(node.categoria_macro);
    if (bucket) {
      bucket.push(node);
    } else {
      extraMacroNodes.push(node);
    }
  }

  const renderMacroTable = (macroTitle: string, macroNodes: HydratedTaxonomyCommercialNode[]) => {
    lines.push(`### ${macroTitle} (${macroNodes.length} nós)`);
    lines.push('');
    if (macroNodes.length === 0) {
      lines.push('_Nenhum nó canônico registrado nesta categoria macro até o momento._');
      lines.push('');
      return;
    }

    const sorted = [...macroNodes].sort(
      (a, b) =>
        a.subcategoria.localeCompare(b.subcategoria, 'pt-BR') ||
        a.produto_generico.localeCompare(b.produto_generico, 'pt-BR'),
    );

    lines.push(
      '| Subcategoria | `product_type_key` | Produto Genérico | Perfil Dimensional | `search_aliases` | `mapped_store_categories` | Manual |',
    );
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');

    for (const node of sorted) {
      const aliasesText =
        node.search_aliases && node.search_aliases.length > 0
          ? node.search_aliases.map((a) => `\`${escapeMarkdownCell(a)}\``).join(', ')
          : '—';

      const mappedParts: string[] = [];
      for (const provider of providers) {
        const paths = node.mapped_store_categories?.[provider.slug] ?? [];
        if (paths.length > 0) {
          mappedParts.push(
            `**${escapeMarkdownCell(provider.name)}:** ${paths.map((p) => escapeMarkdownCell(p)).join('; ')}`,
          );
        }
      }
      const mappedText = mappedParts.length > 0 ? mappedParts.join(' <br> ') : '—';
      const manualBadge =
        node.manual_override || node.manual_commercial_override ? 'Sim' : 'Não';

      lines.push(
        `| ${escapeMarkdownCell(node.subcategoria || '—')} | \`${escapeMarkdownCell(node.product_type_key)}\` | ${escapeMarkdownCell(node.produto_generico)} | ${formatDimensionalForMarkdown(node.dimensional_profile)} | ${aliasesText} | ${mappedText} | ${manualBadge} |`,
      );
    }

    lines.push('');
  };

  for (const macro of OFFICIAL_CATEGORIA_MACRO_LIST) {
    renderMacroTable(macro, nodesByMacro.get(macro) ?? []);
  }

  if (extraMacroNodes.length > 0) {
    renderMacroTable('Sem Categoria Macro Oficial Definida', extraMacroNodes);
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export interface LegacySpecializedMigrationStore {
  listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>>;
  updateCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void>;
  listTaxonomyDocs(): Promise<ProductTaxonomyNodeDoc[]>;
  saveTaxonomyDoc(docId: string, data: Record<string, unknown>): Promise<void>;
  deleteTaxonomyDoc(docId: string): Promise<void>;
}

export class FirestoreLegacySpecializedMigrationStore implements LegacySpecializedMigrationStore {
  private readonly db: Firestore;
  private readonly taxonomyStore: FirestoreProductTaxonomyStore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
    this.taxonomyStore = new FirestoreProductTaxonomyStore(this.db);
  }

  async listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return this.taxonomyStore.listCatalogSummary(2000);
  }

  async updateCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    await this.db.collection(GLOBAL_CATALOG_COLLECTION).doc(docId).set(patch, { merge: true });
  }

  async listTaxonomyDocs(): Promise<ProductTaxonomyNodeDoc[]> {
    const snap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).limit(1000).get();
    return snap.docs.map((doc) => {
      const raw = doc.data() as Record<string, unknown>;
      const normalized = normalizeTaxonomyNodeDoc(doc.id, raw, {
        createTime: doc.createTime,
        updateTime: doc.updateTime,
      });
      // Preserva exatamente os valores crus persistidos em Firestore para que migrações de higiene
      // detectem e gravem correções reais (sem mascarar por sanitização em memória).
      const rawAliases = Array.isArray(raw.search_aliases)
        ? raw.search_aliases.filter((v): v is string => typeof v === 'string')
        : normalized.search_aliases;
      const rawDim =
        raw.dimensional_profile && typeof raw.dimensional_profile === 'object'
          ? sanitizeDimensionalProfile(raw.dimensional_profile)
          : normalized.dimensional_profile;
      return {
        ...normalized,
        ...(rawAliases !== undefined ? { search_aliases: rawAliases } : {}),
        ...(rawDim !== undefined ? { dimensional_profile: rawDim } : {}),
      };
    });
  }

  async saveTaxonomyDoc(docId: string, data: Record<string, unknown>): Promise<void> {
    await this.taxonomyStore.saveTaxonomyNode(docId, data);
  }

  async deleteTaxonomyDoc(docId: string): Promise<void> {
    await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).doc(docId).delete();
  }
}

export interface LegacySpecializedMigrationResult {
  seededSpecializedNodes: string[];
  migratedSkus: Array<{
    id: string;
    descricao: string;
    from_key: string;
    to_key: string;
    produto_generico: string;
  }>;
  skippedManualOverrideSkus: Array<{
    id: string;
    descricao: string;
    product_type_key: string;
  }>;
  removedOrphanLegacyNodes: string[];
  keptLegacyNodes: string[];
}

/**
 * Executa a migração estrutural da Taxonomia Mestre para os 13 nós especializados de
 * Carnes Bovinas, Aves, Vinhos e Cervejas:
 * 1. Garante o seed dos 13 nós oficiais em `product_taxonomy` (sem sobrescrever edições manuais);
 * 2. Migra SKUs de `global_products_catalog` que apontavam para nós legados genéricos
 *    (`carnes_bovinas__carne_bovina`, `aves__frango`, `vinhos_e_espumantes__vinho`,
 *    `cervejas__cerveja`, etc.) para os nós específicos, preservando 100% os itens com
 *    `manual_override: true` e mantendo o campo `gpc` isolado;
 * 3. Remove de `product_taxonomy` apenas os nós legados genéricos que ficarem órfãos
 *    (0 SKUs vinculados e sem trava manual).
 */
export async function migrateLegacySpecializedTaxonomyCatalog(options?: {
  store?: LegacySpecializedMigrationStore;
  dryRun?: boolean;
  nowIso?: string;
}): Promise<LegacySpecializedMigrationResult> {
  const store = options?.store ?? new FirestoreLegacySpecializedMigrationStore();
  const dryRun = options?.dryRun === true;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const [catalogDocs, existingTaxonomyDocs] = await Promise.all([
    store.listCatalogDocs(),
    store.listTaxonomyDocs(),
  ]);

  const existingByKey = new Map<string, ProductTaxonomyNodeDoc>(
    existingTaxonomyDocs.map((doc) => [doc.product_type_key || doc.id, doc]),
  );

  const seededSpecializedNodes: string[] = [];
  for (const spec of OFFICIAL_SPECIALIZED_TAXONOMY_NODES) {
    const existing = existingByKey.get(spec.product_type_key);
    if (existing?.manual_override === true) {
      continue;
    }
    const needsSeedOrLabelSync =
      !existing ||
      existing.produto_generico !== spec.produto_generico ||
      existing.product_type_label !== spec.produto_generico ||
      existing.categoria_macro !== spec.categoria_macro ||
      existing.subcategoria !== spec.subcategoria;

    if (needsSeedOrLabelSync) {
      const docId = sanitizeFirestoreDocId(spec.product_type_key);
      if (!dryRun) {
        await store.saveTaxonomyDoc(docId, {
          product_type_key: spec.product_type_key,
          produto_generico: spec.produto_generico,
          product_type_label: spec.produto_generico,
          categoria_macro: spec.categoria_macro,
          subcategoria: spec.subcategoria,
          onde_guardamos_efetivo:
            existing?.onde_guardamos_efetivo || spec.onde_guardamos_efetivo,
          created_at: existing?.created_at ?? nowIso,
          updated_at: nowIso,
        });
      }
      seededSpecializedNodes.push(spec.product_type_key);
    }
  }

  const migratedSkus: LegacySpecializedMigrationResult['migratedSkus'] = [];
  const skippedManualOverrideSkus: LegacySpecializedMigrationResult['skippedManualOverrideSkus'] = [];
  const remainingKeyCounts = new Map<string, number>();

  for (const doc of catalogDocs) {
    const nestedTax =
      doc.taxonomy && typeof doc.taxonomy === 'object'
        ? (doc.taxonomy as Record<string, unknown>)
        : {};
    const currentKey = (
      readStr(doc, ['product_type_key']) || readStr(nestedTax, ['product_type_key'])
    ).toLowerCase();
    const currentGeneric =
      readStr(doc, ['produto_generico', 'product_type_label']) ||
      readStr(nestedTax, ['produto_generico', 'product_type_label']);
    const descricao = readStr(doc, ['descricao', 'descricao_original', 'nome']) || doc.id;
    const isManualOverride =
      doc.manual_override === true ||
      doc.manual_override_taxonomy === true ||
      nestedTax.manual_override === true;

    const isLegacyGenericKey = LEGACY_GENERIC_SPECIALIZED_KEYS.has(currentKey);
    const isLegacyGroundBeefLabel =
      currentKey === 'carnes_bovinas__carne_moida' &&
      currentGeneric !== 'Carne Moída Bovina';

    if (!isLegacyGenericKey && !isLegacyGroundBeefLabel) {
      if (currentKey) {
        remainingKeyCounts.set(currentKey, (remainingKeyCounts.get(currentKey) ?? 0) + 1);
      }
      continue;
    }

    if (isManualOverride) {
      skippedManualOverrideSkus.push({
        id: doc.id,
        descricao,
        product_type_key: currentKey,
      });
      remainingKeyCounts.set(currentKey, (remainingKeyCounts.get(currentKey) ?? 0) + 1);
      continue;
    }

    const classified = classifyItemToMasterTaxonomy({
      id: doc.id,
      nome: readStr(doc, ['nome']),
      descricao,
      ean: readStr(doc, ['ean', 'gtin']) || undefined,
      marca: readStr(doc, ['marca']) || undefined,
      ncm: readStr(doc, ['ncm']) || undefined,
      gpc: readStr(doc, ['gpc', 'gpc_description', 'gpc_label']) || undefined,
    });

    let targetMacro = classified.categoria_macro;
    let targetSub = classified.subcategoria;
    let targetGeneric = classified.produto_generico;
    let targetKey = classified.product_type_key;
    let targetLocation = classified.onde_guardamos_efetivo;

    // Fallback determinístico quando o item legado já estava confirmado como vinho/cerveja/ave/carne
    // mas a descrição do cupom é abreviada sem palavra-chave explícita (ex.: "VH CONQUEST 750ML").
    if (!targetKey || LEGACY_GENERIC_SPECIALIZED_KEYS.has(targetKey)) {
      if (currentKey === 'vinhos_e_espumantes__vinho') {
        const spec = findOfficialSpecializedNode({
          product_type_key: 'vinhos_e_espumantes__vinho_tinto',
        })!;
        targetMacro = spec.categoria_macro;
        targetSub = spec.subcategoria;
        targetGeneric = spec.produto_generico;
        targetKey = spec.product_type_key;
        targetLocation = spec.onde_guardamos_efetivo;
      } else if (currentKey === 'cervejas__cerveja') {
        const spec = findOfficialSpecializedNode({
          product_type_key: 'cervejas__cerveja_lager_puro_malte',
        })!;
        targetMacro = spec.categoria_macro;
        targetSub = spec.subcategoria;
        targetGeneric = spec.produto_generico;
        targetKey = spec.product_type_key;
        targetLocation = spec.onde_guardamos_efetivo;
      } else if (currentKey === 'aves__frango' || currentKey === 'aves__ave') {
        const spec = findOfficialSpecializedNode({
          product_type_key: 'aves__peito_file_frango',
        })!;
        targetMacro = spec.categoria_macro;
        targetSub = spec.subcategoria;
        targetGeneric = spec.produto_generico;
        targetKey = spec.product_type_key;
        targetLocation = spec.onde_guardamos_efetivo;
      } else if (
        currentKey === 'carnes_bovinas__carne_bovina' ||
        currentKey === 'carnes_bovinas__carne'
      ) {
        const spec = findOfficialSpecializedNode({
          product_type_key: 'carnes_bovinas__patinho_panela',
        })!;
        targetMacro = spec.categoria_macro;
        targetSub = spec.subcategoria;
        targetGeneric = spec.produto_generico;
        targetKey = spec.product_type_key;
        targetLocation = spec.onde_guardamos_efetivo;
      }
    }

    if (!targetKey || !targetMacro || !targetSub || !targetGeneric) {
      remainingKeyCounts.set(currentKey, (remainingKeyCounts.get(currentKey) ?? 0) + 1);
      continue;
    }

    // Atualiza estritamente os campos taxonômicos sem tocar em `gpc` nem `manual_override`
    const existingLocation =
      readStr(doc, ['onde_guardamos_efetivo', 'comodo', 'onde_guardamos']) ||
      readStr(nestedTax, ['onde_guardamos_efetivo']);
    const resolvedLocation = targetLocation || existingLocation || 'Despensa/Armário';

    if (!dryRun) {
      await store.updateCatalogDoc(doc.id, {
        categoria_macro: targetMacro,
        subcategoria: targetSub,
        produto_generico: targetGeneric,
        product_type_key: targetKey,
        product_type_label: targetGeneric,
        onde_guardamos_efetivo: resolvedLocation,
        updated_at: nowIso,
      });
    }

    migratedSkus.push({
      id: doc.id,
      descricao,
      from_key: currentKey,
      to_key: targetKey,
      produto_generico: targetGeneric,
    });
    remainingKeyCounts.set(targetKey, (remainingKeyCounts.get(targetKey) ?? 0) + 1);
  }

  const removedOrphanLegacyNodes: string[] = [];
  const keptLegacyNodes: string[] = [];

  for (const legacyKey of LEGACY_GENERIC_SPECIALIZED_KEYS) {
    const existing = existingByKey.get(legacyKey);
    if (!existing) continue;
    const refs = remainingKeyCounts.get(legacyKey) ?? 0;
    const locked = existing.manual_override === true || existing.manual_commercial_override === true;
    if (refs === 0 && !locked) {
      if (!dryRun) {
        await store.deleteTaxonomyDoc(existing.id);
      }
      removedOrphanLegacyNodes.push(legacyKey);
    } else {
      keptLegacyNodes.push(legacyKey);
    }
  }

  return {
    seededSpecializedNodes,
    migratedSkus,
    skippedManualOverrideSkus,
    removedOrphanLegacyNodes,
    keptLegacyNodes,
  };
}

export interface TaxonomyHygieneMigrationResult {
  mergedNodes: Array<{ from_key: string; to_key: string; created_target: boolean }>;
  updatedSkus: Array<{ id: string; from_key: string; to_key: string; produto_generico: string }>;
  deletedObsoleteNodes: string[];
  fixedDimensionalProfiles: Array<{
    product_type_key: string;
    from: DimensionalProfile | undefined;
    to: DimensionalProfile;
  }>;
  cleanedAliasNodes: Array<{
    product_type_key: string;
    removed: string[];
    kept: string[];
  }>;
  cacheVersion: number;
  totalChanges: number;
}

function areDimensionalProfilesEqual(
  a?: DimensionalProfile,
  b?: DimensionalProfile,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.price_basis === b.price_basis &&
    a.unit === b.unit &&
    a.typical_unit_weight_kg === b.typical_unit_weight_kg &&
    a.typical_net_quantity_base === b.typical_net_quantity_base &&
    a.base_unit === b.base_unit
  );
}

function areStringArraysEqual(a?: ReadonlyArray<string>, b?: ReadonlyArray<string>): boolean {
  const arrA = a ?? [];
  const arrB = b ?? [];
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i += 1) {
    if (arrA[i] !== arrB[i]) return false;
  }
  return true;
}

/**
 * Executa a higienização cirúrgica e 100% idempotente da Taxonomia Mestre (`product_taxonomy`)
 * e dos SKUs vinculados no Catálogo Master (`global_products_catalog`), mantendo o campo `gpc`
 * estritamente isolado e o contrato `subcategoria_slug__produto_generico_slug` nas 11 categorias:
 *
 * 1. Funde e remove os 4 nós obsoletos/duplicados/específicos demais:
 *    - `vinhos_e_espumantes__vinho` -> `vinhos_e_espumantes__vinho_tinto`
 *    - `frutas__banana` -> `frutas__banana_nanica`
 *    - `frutas_citricas__limao` -> `frutas_citricas__limao_taiti`
 *    - `molhos_e_temperos__fe_em_po_do_ben` -> `molhos_e_temperos__tempero_condimento`
 * 2. Corrige `dimensional_profile` de molhos pastosos e frutas congeladas (Ketchup, Mostarda,
 *    Molho Pesto, Mirtilo Congelado, Morango Congelado) e qualquer nó não líquido com `PER_VOLUME`.
 * 3. Remove aliases ruidosos/truncados/marcas/genéricos e elimina colisões exatas entre nós distintos.
 * 4. Invalida o cache de `GET /api/taxonomy/commercial-rules`.
 */
export async function runTaxonomyHygieneMigration(options?: {
  store?: LegacySpecializedMigrationStore;
  dryRun?: boolean;
  nowIso?: string;
}): Promise<TaxonomyHygieneMigrationResult> {
  const store = options?.store ?? new FirestoreLegacySpecializedMigrationStore();
  const dryRun = options?.dryRun === true;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const [catalogDocs, existingTaxonomyDocs] = await Promise.all([
    store.listCatalogDocs(),
    store.listTaxonomyDocs(),
  ]);

  const taxonomyByKey = new Map<string, ProductTaxonomyNodeDoc>();
  for (const doc of existingTaxonomyDocs) {
    const key = (doc.product_type_key || doc.id).trim().toLowerCase();
    taxonomyByKey.set(key, doc);
  }

  const mergedNodes: TaxonomyHygieneMigrationResult['mergedNodes'] = [];
  const updatedSkus: TaxonomyHygieneMigrationResult['updatedSkus'] = [];
  const deletedObsoleteNodes: string[] = [];
  const fixedDimensionalProfiles: TaxonomyHygieneMigrationResult['fixedDimensionalProfiles'] = [];
  const cleanedAliasNodes: TaxonomyHygieneMigrationResult['cleanedAliasNodes'] = [];

  // 1. Fusão de nós obsoletos -> alvos canônicos + atualização de todos os SKUs vinculados
  for (const [fromKey, target] of Object.entries(OBSOLETE_TAXONOMY_NODE_MERGE_MAP)) {
    const obsoleteDoc = taxonomyByKey.get(fromKey);
    const existingTargetDoc = taxonomyByKey.get(target.product_type_key);

    // Garante existência do nó canônico de destino (ex.: `molhos_e_temperos__tempero_condimento`)
    // herdando caminhos mapeados úteis do nó obsoleto quando ausentes no destino
    if (!existingTargetDoc && obsoleteDoc) {
      const targetDocId = sanitizeFirestoreDocId(target.product_type_key);
      const inheritedMapped = obsoleteDoc.mapped_store_categories
        ? sanitizeMappedStoreCategories(obsoleteDoc.mapped_store_categories)
        : undefined;
      const newTargetPayload: Record<string, unknown> = {
        product_type_key: target.product_type_key,
        produto_generico: target.produto_generico,
        product_type_label: target.product_type_label,
        categoria_macro: target.categoria_macro,
        subcategoria: target.subcategoria,
        onde_guardamos_efetivo: target.onde_guardamos_efetivo,
        ...(inheritedMapped ? { mapped_store_categories: inheritedMapped } : {}),
        ...(obsoleteDoc.mapped_tree_versions
          ? { mapped_tree_versions: obsoleteDoc.mapped_tree_versions }
          : {}),
        ...(target.default_search_aliases
          ? { search_aliases: [...target.default_search_aliases] }
          : {}),
        ...(target.default_dimensional_profile
          ? { dimensional_profile: { ...target.default_dimensional_profile } }
          : {}),
        created_at: nowIso,
        updated_at: nowIso,
      };
      if (!dryRun) {
        await store.saveTaxonomyDoc(targetDocId, newTargetPayload);
      }
      taxonomyByKey.set(target.product_type_key, {
        id: targetDocId,
        product_type_key: target.product_type_key,
        produto_generico: target.produto_generico,
        product_type_label: target.product_type_label,
        categoria_macro: target.categoria_macro,
        subcategoria: target.subcategoria,
        onde_guardamos_efetivo: target.onde_guardamos_efetivo,
        mapped_store_categories: inheritedMapped,
        search_aliases: target.default_search_aliases
          ? [...target.default_search_aliases]
          : undefined,
        dimensional_profile: target.default_dimensional_profile
          ? { ...target.default_dimensional_profile }
          : undefined,
        created_at: nowIso,
        updated_at: nowIso,
      });
      mergedNodes.push({ from_key: fromKey, to_key: target.product_type_key, created_target: true });
    } else if (existingTargetDoc && obsoleteDoc) {
      // Se o destino já existe, mescla eventuais caminhos departamentais que só existiam no obsoleto
      const mergedMapped = {
        ...createEmptyMappedStoreCategories(),
        ...(existingTargetDoc.mapped_store_categories ?? {}),
      };
      let addedMappedPath = false;
      if (obsoleteDoc.mapped_store_categories && !existingTargetDoc.manual_override) {
        for (const [slug, paths] of Object.entries(obsoleteDoc.mapped_store_categories)) {
          const current = mergedMapped[slug] ?? [];
          if (current.length === 0 && Array.isArray(paths) && paths.length > 0) {
            mergedMapped[slug] = paths.slice(0, 5);
            addedMappedPath = true;
          }
        }
      }
      if (addedMappedPath) {
        if (!dryRun) {
          await store.saveTaxonomyDoc(existingTargetDoc.id, {
            mapped_store_categories: mergedMapped,
            updated_at: nowIso,
          });
        }
        existingTargetDoc.mapped_store_categories = mergedMapped;
      }
      mergedNodes.push({
        from_key: fromKey,
        to_key: target.product_type_key,
        created_target: false,
      });
    }

    // Atualiza TODOS os SKUs vinculados em `global_products_catalog` preservando `gpc` e `manual_override`
    for (const sku of catalogDocs) {
      const nestedTax =
        sku.taxonomy && typeof sku.taxonomy === 'object'
          ? (sku.taxonomy as Record<string, unknown>)
          : {};
      const currentKey = (
        readStr(sku, ['product_type_key']) || readStr(nestedTax, ['product_type_key'])
      ).toLowerCase();
      if (currentKey !== fromKey) continue;

      const patch: Record<string, unknown> = {
        categoria_macro: target.categoria_macro,
        subcategoria: target.subcategoria,
        produto_generico: target.produto_generico,
        product_type_key: target.product_type_key,
        product_type_label: target.product_type_label,
        onde_guardamos_efetivo: target.onde_guardamos_efetivo,
        updated_at: nowIso,
      };
      if (sku.taxonomy && typeof sku.taxonomy === 'object') {
        patch.taxonomy = {
          ...nestedTax,
          categoria_macro: target.categoria_macro,
          subcategoria: target.subcategoria,
          produto_generico: target.produto_generico,
          product_type_key: target.product_type_key,
          product_type_label: target.product_type_label,
          onde_guardamos_efetivo: target.onde_guardamos_efetivo,
        };
      }
      if (!dryRun) {
        await store.updateCatalogDoc(sku.id, patch);
      }
      updatedSkus.push({
        id: sku.id,
        from_key: fromKey,
        to_key: target.product_type_key,
        produto_generico: target.produto_generico,
      });
    }

    // Remove o nó obsoleto de `product_taxonomy` para eliminar qualquer duplicidade
    if (obsoleteDoc) {
      if (!dryRun) {
        await store.deleteTaxonomyDoc(obsoleteDoc.id);
      }
      taxonomyByKey.delete(fromKey);
      deletedObsoleteNodes.push(fromKey);
    }
  }

  // 2. Correção de `dimensional_profile` em molhos pastosos, frutas congeladas e não-líquidos com PER_VOLUME
  for (const [key, doc] of taxonomyByKey.entries()) {
    const explicitOverride = DIMENSIONAL_HYGIENE_OVERRIDES[key];
    let desiredDim: DimensionalProfile | undefined;

    if (explicitOverride) {
      desiredDim = { ...explicitOverride };
    } else if (
      doc.dimensional_profile &&
      doc.dimensional_profile.price_basis === 'PER_VOLUME' &&
      isNonLiquidVolumeDisallowedNode({
        product_type_key: key,
        produto_generico: doc.produto_generico,
        subcategoria: doc.subcategoria,
        categoria_macro: doc.categoria_macro,
      })
    ) {
      desiredDim = sanitizeDimensionalProfile(doc.dimensional_profile, {
        product_type_key: key,
        produto_generico: doc.produto_generico,
        subcategoria: doc.subcategoria,
        categoria_macro: doc.categoria_macro,
      });
    }

    if (desiredDim && !areDimensionalProfilesEqual(doc.dimensional_profile, desiredDim)) {
      if (!dryRun) {
        await store.saveTaxonomyDoc(doc.id, {
          dimensional_profile: desiredDim,
          updated_at: nowIso,
        });
      }
      fixedDimensionalProfiles.push({
        product_type_key: key,
        from: doc.dimensional_profile,
        to: desiredDim,
      });
      doc.dimensional_profile = desiredDim;
    }
  }

  // 3. Higienização de `search_aliases` (remove ruído/typos/marcas/genéricos e deduplica entre nós)
  const claimedAliases = new Set<string>();
  const sortedNodes = Array.from(taxonomyByKey.entries()).sort(([a], [b]) => a.localeCompare(b));

  for (const [key, doc] of sortedNodes) {
    const currentAliases = Array.isArray(doc.search_aliases) ? doc.search_aliases : [];
    if (currentAliases.length === 0) continue;

    let sanitized =
      sanitizeSearchAliases(currentAliases, doc.produto_generico, {
        productTypeKey: key,
        maxItems: 12,
        forbiddenAliases: claimedAliases,
      }) ?? [];

    // Se a limpeza reduziu abaixo de 2 termos em um nó com fallback oficial, recompõe com termos limpos
    if (sanitized.length < 2 && HYGIENE_FALLBACK_ALIASES_BY_NODE_KEY[key]) {
      sanitized =
        sanitizeSearchAliases(
          [...sanitized, ...HYGIENE_FALLBACK_ALIASES_BY_NODE_KEY[key]!],
          doc.produto_generico,
          {
            productTypeKey: key,
            maxItems: 5,
            forbiddenAliases: claimedAliases,
          },
        ) ?? sanitized;
    }

    for (const alias of sanitized) {
      claimedAliases.add(normalizeForCompare(alias));
    }

    if (!areStringArraysEqual(currentAliases, sanitized)) {
      const keptSet = new Set(sanitized.map((s) => normalizeForCompare(s)));
      const removed = currentAliases.filter((a) => !keptSet.has(normalizeForCompare(a)));
      if (!dryRun) {
        await store.saveTaxonomyDoc(doc.id, {
          search_aliases: sanitized,
          updated_at: nowIso,
        });
      }
      cleanedAliasNodes.push({
        product_type_key: key,
        removed,
        kept: sanitized,
      });
      doc.search_aliases = sanitized;
    }
  }

  const totalChanges =
    mergedNodes.length +
    updatedSkus.length +
    deletedObsoleteNodes.length +
    fixedDimensionalProfiles.length +
    cleanedAliasNodes.length;

  const cacheVersion =
    !dryRun && totalChanges > 0
      ? invalidateCommercialRulesCache()
      : getCommercialRulesCacheVersion();

  return {
    mergedNodes,
    updatedSkus,
    deletedObsoleteNodes,
    fixedDimensionalProfiles,
    cleanedAliasNodes,
    cacheVersion,
    totalChanges,
  };
}

export interface SeedCanonicalTaxonomyAndBasalResult {
  ok: true;
  dry_run: boolean;
  total_existing_before: number;
  seed_catalog_size: number;
  inserted_nodes_count: number;
  inserted_keys: string[];
  already_present_seed_count: number;
  basal_days_backfilled_count: number;
  basal_days_backfilled_items: Array<{ product_type_key: string; default_basal_days: number }>;
  basal_days_already_defined_count: number;
  total_nodes_after: number;
  cache_version: number;
  executed_at: string;
}

/**
 * Rotina 100% idempotente de consolidação da whitelist canônica em `product_taxonomy`:
 * 1. Preserva integralmente os nós pré-existentes (nunca sobrescreve `mapped_store_categories`,
 *    `search_aliases`, `dimensional_profile`, `manual_override`, `manual_commercial_override`
 *    nem `default_basal_days` já definidos).
 * 2. Insere cada um dos 37 novos nós canônicos oficiais caso a chave `product_type_key`
 *    ainda não exista na coleção, com os 5 níveis canônicos + `default_basal_days` + `active: true`.
 * 3. Para todos os nós pré-existentes que ainda não possuam `default_basal_days`, preenche
 *    um ciclo basal padrão compatível com a categoria via merge parcial (sem tocar em nenhum
 *    outro campo do documento).
 */
export async function seedCanonicalTaxonomyAndBasalCycles(options?: {
  taxonomyStore?: ProductTaxonomyStore;
  dryRun?: boolean;
  nowIso?: string;
}): Promise<SeedCanonicalTaxonomyAndBasalResult> {
  const taxonomyStore = options?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const dryRun = options?.dryRun === true;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const existingNodes = await taxonomyStore.listTaxonomyNodes(1000);
  const existingByKey = new Map<string, ProductTaxonomyNodeDoc>();
  for (const node of existingNodes) {
    const key = (node.product_type_key || node.id).trim().toLowerCase();
    if (key) {
      existingByKey.set(key, node);
    }
  }

  const insertedKeys: string[] = [];
  let alreadyPresentSeedCount = 0;

  // 1. Inserção idempotente dos 37 novos nós (apenas quando ainda não existem)
  for (const seed of CANONICAL_NEW_37_TAXONOMY_NODES) {
    const keyLower = seed.product_type_key.trim().toLowerCase();
    if (existingByKey.has(keyLower)) {
      alreadyPresentSeedCount += 1;
      continue;
    }

    const docId = sanitizeFirestoreDocId(keyLower);
    const newNodePayload: Record<string, unknown> = {
      product_type_key: keyLower,
      categoria_macro: seed.categoria_macro,
      subcategoria: seed.subcategoria,
      produto_generico: seed.produto_generico,
      product_type_label: seed.product_type_label,
      onde_guardamos_efetivo: seed.onde_guardamos_efetivo,
      default_basal_days: seed.default_basal_days,
      active: true,
      manual_override: false,
      manual_commercial_override: false,
      created_at: nowIso,
      updated_at: nowIso,
    };

    if (!dryRun) {
      await taxonomyStore.saveTaxonomyNode(docId, newNodePayload);
    }
    insertedKeys.push(keyLower);
  }

  // 2. Preenchimento de `default_basal_days` nos nós pré-existentes sem valor definido
  const basalBackfilledItems: Array<{ product_type_key: string; default_basal_days: number }> = [];
  let basalAlreadyDefinedCount = 0;

  for (const node of existingNodes) {
    const keyLower = (node.product_type_key || node.id).trim().toLowerCase();
    const currentBasal = sanitizeDefaultBasalDays(node.default_basal_days);
    if (currentBasal !== undefined) {
      basalAlreadyDefinedCount += 1;
      continue;
    }

    const inferredDays = inferDefaultBasalDaysForNode(node);
    const docId = sanitizeFirestoreDocId(node.id || keyLower);
    if (!dryRun) {
      // Merge estritamente parcial: grava apenas `default_basal_days` (+ `active: true` se ausente),
      // preservando integralmente `mapped_store_categories`, `search_aliases`, `dimensional_profile` e travas manuais.
      await taxonomyStore.saveTaxonomyNode(docId, {
        default_basal_days: inferredDays,
        ...(node.active === undefined ? { active: true } : {}),
        updated_at: nowIso,
      });
    }
    basalBackfilledItems.push({
      product_type_key: keyLower,
      default_basal_days: inferredDays,
    });
  }

  const totalMutations = insertedKeys.length + basalBackfilledItems.length;
  const cacheVersion =
    !dryRun && totalMutations > 0
      ? invalidateCommercialRulesCache()
      : getCommercialRulesCacheVersion();

  return {
    ok: true,
    dry_run: dryRun,
    total_existing_before: existingNodes.length,
    seed_catalog_size: CANONICAL_NEW_37_TAXONOMY_NODES.length,
    inserted_nodes_count: insertedKeys.length,
    inserted_keys: insertedKeys,
    already_present_seed_count: alreadyPresentSeedCount,
    basal_days_backfilled_count: basalBackfilledItems.length,
    basal_days_backfilled_items: basalBackfilledItems,
    basal_days_already_defined_count: basalAlreadyDefinedCount,
    total_nodes_after: existingNodes.length + insertedKeys.length,
    cache_version: cacheVersion,
    executed_at: nowIso,
  };
}

/**
 * Insere de forma idempotente na `product_taxonomy` ativa os 2 nós de alta recorrência
 * infantil calibrados pela POF IBGE (`paes__bisnaguinha` e `laticinios__leite_fermentado`),
 * preservando integralmente nós existentes e `manual_override: true`.
 */
export async function seedPofChildrenTaxonomyNodes(options?: {
  taxonomyStore?: ProductTaxonomyStore;
  dryRun?: boolean;
  nowIso?: string;
}): Promise<{
  ok: true;
  dry_run: boolean;
  inserted_keys: string[];
  already_present_keys: string[];
  cache_version: number;
  executed_at: string;
}> {
  const taxonomyStore = options?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const dryRun = options?.dryRun === true;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const existingNodes = await taxonomyStore.listTaxonomyNodes(1000);
  const existingKeys = new Set<string>(
    existingNodes
      .map((n) => (n.product_type_key || n.id).trim().toLowerCase())
      .filter(Boolean),
  );

  const insertedKeys: string[] = [];
  const alreadyPresentKeys: string[] = [];

  for (const seed of CANONICAL_POF_CHILDREN_TAXONOMY_NODES) {
    const keyLower = seed.product_type_key.trim().toLowerCase();
    if (existingKeys.has(keyLower)) {
      alreadyPresentKeys.push(keyLower);
      continue;
    }

    const docId = sanitizeFirestoreDocId(keyLower);
    const payload: Record<string, unknown> = {
      product_type_key: keyLower,
      categoria_macro: seed.categoria_macro,
      subcategoria: seed.subcategoria,
      produto_generico: seed.produto_generico,
      product_type_label: seed.product_type_label,
      onde_guardamos_efetivo: seed.onde_guardamos_efetivo,
      default_basal_days: seed.default_basal_days,
      active: true,
      manual_override: false,
      manual_commercial_override: false,
      basal_config: {
        enabled: true,
        ruler_dimension: 'breakfast',
        min_rating: 1,
        default_dose: 1,
        default_unit: 'UN',
      },
      created_at: nowIso,
      updated_at: nowIso,
    };

    if (!dryRun) {
      await taxonomyStore.saveTaxonomyNode(docId, payload);
    }
    insertedKeys.push(keyLower);
  }

  const cacheVersion =
    !dryRun && insertedKeys.length > 0
      ? invalidateCommercialRulesCache()
      : getCommercialRulesCacheVersion();

  return {
    ok: true,
    dry_run: dryRun,
    inserted_keys: insertedKeys,
    already_present_keys: alreadyPresentKeys,
    cache_version: cacheVersion,
    executed_at: nowIso,
  };
}

/**
 * Insere de forma idempotente na `product_taxonomy` ativa os 4 nós especiais do Motor Basal V6
 * (`paes__pao_de_forma_sem_gluten`, `massas__macarrao_sem_gluten`,
 * `cuidados_bebe__fralda_descartavel` e `cuidados_bebe__lenco_umedecido`),
 * preservando integralmente nós existentes e `manual_override: true`.
 */
export async function seedBasalV6SpecialTaxonomyNodes(options?: {
  taxonomyStore?: ProductTaxonomyStore;
  dryRun?: boolean;
  nowIso?: string;
}): Promise<{
  ok: true;
  dry_run: boolean;
  inserted_keys: string[];
  already_present_keys: string[];
  cache_version: number;
  executed_at: string;
}> {
  const taxonomyStore = options?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const dryRun = options?.dryRun === true;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const existingNodes = await taxonomyStore.listTaxonomyNodes(1000);
  const existingKeys = new Set<string>(
    existingNodes
      .map((n) => (n.product_type_key || n.id).trim().toLowerCase())
      .filter(Boolean),
  );

  const insertedKeys: string[] = [];
  const alreadyPresentKeys: string[] = [];

  for (const seed of CANONICAL_BASAL_V6_SPECIAL_TAXONOMY_NODES) {
    const keyLower = seed.product_type_key.trim().toLowerCase();
    if (existingKeys.has(keyLower)) {
      alreadyPresentKeys.push(keyLower);
      continue;
    }

    const docId = sanitizeFirestoreDocId(keyLower);
    const payload: Record<string, unknown> = {
      product_type_key: keyLower,
      categoria_macro: seed.categoria_macro,
      subcategoria: seed.subcategoria,
      produto_generico: seed.produto_generico,
      product_type_label: seed.product_type_label,
      onde_guardamos_efetivo: seed.onde_guardamos_efetivo,
      default_basal_days: seed.default_basal_days,
      active: true,
      manual_override: false,
      manual_commercial_override: false,
      basal_config: {
        enabled: true,
        min_rating: 0,
        default_dose: 1,
        default_unit: 'UN',
      },
      created_at: nowIso,
      updated_at: nowIso,
    };

    if (!dryRun) {
      await taxonomyStore.saveTaxonomyNode(docId, payload);
    }
    insertedKeys.push(keyLower);
  }

  const cacheVersion =
    !dryRun && insertedKeys.length > 0
      ? invalidateCommercialRulesCache()
      : getCommercialRulesCacheVersion();

  return {
    ok: true,
    dry_run: dryRun,
    inserted_keys: insertedKeys,
    already_present_keys: alreadyPresentKeys,
    cache_version: cacheVersion,
    executed_at: nowIso,
  };
}

/**
 * Nós legados de cupom/kit sem cômodo/ciclo e duplicidades semânticas ativas a desativar
 * de forma 100% idempotente na `product_taxonomy` (respeitando `manual_override: true`).
 */
export const BASAL_V6_LEGACY_KEYS_TO_DEACTIVATE: ReadonlyArray<{
  key: string;
  reason: string;
  consolidatedInto?: string;
}> = [
  {
    key: 'mercearia_geral__couscous_tipiak_500g',
    reason: 'legacy_branded_receipt_key_with_weight',
  },
  {
    key: 'mercearia_geral__marshmallow_baunilha_torcao_fini_80g',
    reason: 'legacy_branded_receipt_key_duplicate',
    consolidatedInto: 'chocolates_e_doces__marshmallow_baunilha_torcao',
  },
  {
    key: 'mercearia_geral__cesta_hortifruti_pequena_11_itens',
    reason: 'legacy_composite_kit_receipt_key',
  },
  {
    key: 'mercearia_geral__cereja_embalada',
    reason: 'legacy_receipt_key_without_room_or_cycle',
  },
  {
    key: 'queijos__queijo_cottage',
    reason: 'duplicate_canonical_node_consolidated',
    consolidatedInto: 'queijos__queijo_cottage_burrata',
  },
  {
    key: 'biscoitos_e_snacks__mix_de_castanhas',
    reason: 'duplicate_canonical_node_consolidated',
    consolidatedInto: 'biscoitos_e_snacks__amendoim_e_castanhas',
  },
];

/**
 * Regras canônicas de `basal_config` para nós de nicho na `product_taxonomy`.
 * 100% estrutural/conceitual por família taxonômica (sem marcas ou GTINs).
 */
export const BASAL_V6_NICHE_BASAL_CONFIG_MAP: Readonly<Record<string, BasalNodeConfig>> = {
  // Infantil escolar (estritamente separado de bebês)
  paes__bisnaguinha: { enabled: true, ruler_dimension: 'children', min_rating: 1, default_dose: 1, default_unit: 'UN' },
  laticinios__leite_fermentado: { enabled: true, ruler_dimension: 'children', min_rating: 1, default_dose: 1, default_unit: 'UN' },
  achocolatados__achocolatado_pronto: { enabled: true, ruler_dimension: 'children', min_rating: 1, default_dose: 1, default_unit: 'UN' },
  achocolatados__achocolatado_em_po: { enabled: true, ruler_dimension: 'children', min_rating: 1, default_dose: 1, default_unit: 'UN' },
  biscoitos_e_snacks__biscoito_recheado: { enabled: true, ruler_dimension: 'children', min_rating: 1, default_dose: 1, default_unit: 'UN' },
  sucos__suco_pronto: { enabled: true, ruler_dimension: 'children', min_rating: 1, default_dose: 2, default_unit: 'UN' },

  // Bebês
  cuidados_bebe__fralda_descartavel: { enabled: true, ruler_dimension: 'babies', min_rating: 1, default_dose: 1, default_unit: 'UN' },
  cuidados_bebe__lenco_umedecido: { enabled: true, ruler_dimension: 'babies', min_rating: 1, default_dose: 1, default_unit: 'UN' },

  // Pets (espécies separadas)
  alimentos_pet__racao_caes: { enabled: true, ruler_dimension: 'dogs', min_rating: 1, default_dose: 1, default_unit: 'UN' },
  higiene_pet__tapete_higienico: { enabled: true, ruler_dimension: 'dogs', min_rating: 1, default_dose: 1, default_unit: 'UN' },
  alimentos_pet__racao_gatos: { enabled: true, ruler_dimension: 'cats', min_rating: 1, default_dose: 1, default_unit: 'UN' },
  higiene_pet__areia_sanitaria: { enabled: true, ruler_dimension: 'cats', min_rating: 1, default_dose: 1, default_unit: 'UN' },

  // Higiene feminina
  higiene_cuidados__absorvente_feminino: { enabled: true, ruler_dimension: 'adult_women', min_rating: 1, default_dose: 1, default_unit: 'UN' },

  // Bebidas nichadas sem régua própria no Onboarding V6 (Descobertas / histórico NF)
  cervejas__cerveja_sem_alcool: { enabled: false, ruler_dimension: 'none', min_rating: 0, default_dose: 1, default_unit: 'UN' },
  destilados_e_drinks__destilado: { enabled: false, ruler_dimension: 'none', min_rating: 0, default_dose: 1, default_unit: 'UN' },
  destilados_e_drinks__bebida_mista_pronta: { enabled: false, ruler_dimension: 'none', min_rating: 0, default_dose: 1, default_unit: 'UN' },
  energeticos__energetico: { enabled: false, ruler_dimension: 'none', min_rating: 0, default_dose: 1, default_unit: 'UN' },

  // Réguas opt-in (bebidas, fitness, doces)
  cervejas__cerveja_lager_puro_malte: { enabled: true, ruler_dimension: 'beer', min_rating: 1, default_dose: 6, default_unit: 'UN' },
  cervejas__cerveja_artesanal_ipa: { enabled: true, ruler_dimension: 'beer', min_rating: 3, default_dose: 2, default_unit: 'UN' },
  vinhos_e_espumantes__vinho_tinto: { enabled: true, ruler_dimension: 'wine', min_rating: 1, default_dose: 1, default_unit: 'UN' },
  vinhos_e_espumantes__vinho_branco_rose: { enabled: true, ruler_dimension: 'wine', min_rating: 3, default_dose: 1, default_unit: 'UN' },
  vinhos_e_espumantes__espumante: { enabled: true, ruler_dimension: 'wine', min_rating: 3, default_dose: 1, default_unit: 'UN' },
  refrigerantes__refrigerante: { enabled: true, ruler_dimension: 'soda', min_rating: 1, default_dose: 2, default_unit: 'UN' },
  bebidas_proteicas__bebida_proteica: { enabled: true, ruler_dimension: 'fitness', min_rating: 1, default_dose: 2, default_unit: 'UN' },
  isotonicos__isotonico: { enabled: true, ruler_dimension: 'fitness', min_rating: 3, default_dose: 2, default_unit: 'UN' },
  chocolates_e_doces__chocolate: { enabled: true, ruler_dimension: 'sweets', min_rating: 1, default_dose: 1, default_unit: 'UN' },
  sorvetes_e_sobremesas__sorvete: { enabled: true, ruler_dimension: 'sweets', min_rating: 2, default_dose: 1, default_unit: 'UN' },
  sobremesas_em_po__gelatina: { enabled: true, ruler_dimension: 'sweets', min_rating: 2, default_dose: 2, default_unit: 'UN' },
  chocolates_e_doces__marshmallow_baunilha_torcao: { enabled: true, ruler_dimension: 'sweets', min_rating: 3, default_dose: 1, default_unit: 'UN' },

  // Dietas médicas / plant-based (ativadas estritamente pela trava dietética)
  paes__pao_de_forma_sem_gluten: { enabled: true, ruler_dimension: 'none', min_rating: 0, default_dose: 1, default_unit: 'UN' },
  massas__macarrao_sem_gluten: { enabled: true, ruler_dimension: 'none', min_rating: 0, default_dose: 1, default_unit: 'UN' },
  plant_based__proteina_vegetal_congelada: { enabled: true, ruler_dimension: 'none', min_rating: 0, default_dose: 1, default_unit: 'UN' },
  bebidas_vegetais__bebida_vegetal: { enabled: true, ruler_dimension: 'none', min_rating: 0, default_dose: 2, default_unit: 'UN' },
  frios_embutidos_e_pates__homus: { enabled: true, ruler_dimension: 'none', min_rating: 0, default_dose: 1, default_unit: 'UN' },
  acucares_e_adocantes__adocante: { enabled: true, ruler_dimension: 'none', min_rating: 0, default_dose: 1, default_unit: 'UN' },
};

/**
 * Higienização cirúrgica e 100% idempotente da `product_taxonomy` para o Motor Basal V6:
 * 1) Desativa os 4 nós legados de cupom/kit sem cômodo e consolida as 2 duplicidades semânticas;
 * 2) Preenche `basal_config` nos nós de nicho (infantil, bebês, pets, higiene feminina, álcool/estimulantes,
 *    réguas opt-in e dietas restritivas);
 * 3) Preserva integralmente `manual_override: true`, `manual_commercial_fields.basal_config === true`
 *    e jamais altera o campo `gpc`.
 */
export async function sanitizeBasalV6TaxonomyNodes(options?: {
  taxonomyStore?: ProductTaxonomyStore;
  dryRun?: boolean;
  nowIso?: string;
}): Promise<{
  ok: true;
  dry_run: boolean;
  deactivated_keys: string[];
  already_inactive_keys: string[];
  updated_basal_config_keys: string[];
  already_aligned_basal_config_keys: string[];
  preserved_manual_keys: string[];
  cache_version: number;
  executed_at: string;
}> {
  const taxonomyStore = options?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const dryRun = options?.dryRun === true;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const existingNodes = await taxonomyStore.listTaxonomyNodes(1000);
  const nodeByKey = new Map<string, ProductTaxonomyNodeDoc>();
  for (const node of existingNodes) {
    const k = (node.product_type_key || node.id).trim().toLowerCase();
    if (k) nodeByKey.set(k, node);
  }

  const deactivatedKeys: string[] = [];
  const alreadyInactiveKeys: string[] = [];
  const updatedBasalConfigKeys: string[] = [];
  const alreadyAlignedBasalConfigKeys: string[] = [];
  const preservedManualKeys: string[] = [];

  // 1) Desativação idempotente de legados/duplicidades
  for (const spec of BASAL_V6_LEGACY_KEYS_TO_DEACTIVATE) {
    const node = nodeByKey.get(spec.key);
    if (!node) continue;
    if (node.manual_override === true) {
      preservedManualKeys.push(spec.key);
      continue;
    }
    if (node.active === false) {
      alreadyInactiveKeys.push(spec.key);
      continue;
    }
    if (!dryRun) {
      await taxonomyStore.saveTaxonomyNode(node.id, {
        active: false,
        deactivated_reason: spec.reason,
        ...(spec.consolidatedInto ? { consolidated_into: spec.consolidatedInto } : {}),
        updated_at: nowIso,
      });
    }
    deactivatedKeys.push(spec.key);
  }

  // 2) Alinhamento idempotente de `basal_config` nos nós de nicho ativos
  for (const [key, desired] of Object.entries(BASAL_V6_NICHE_BASAL_CONFIG_MAP)) {
    const node = nodeByKey.get(key);
    if (!node || node.active === false) continue;

    if (
      node.manual_override === true ||
      node.manual_commercial_override === true ||
      node.manual_commercial_fields?.basal_config === true
    ) {
      preservedManualKeys.push(key);
      continue;
    }

    const current = node.basal_config;
    const isAlreadyAligned =
      current !== null &&
      current !== undefined &&
      current.enabled === desired.enabled &&
      current.ruler_dimension === desired.ruler_dimension &&
      current.min_rating === desired.min_rating &&
      current.default_dose === desired.default_dose &&
      current.default_unit === desired.default_unit;

    if (isAlreadyAligned) {
      alreadyAlignedBasalConfigKeys.push(key);
      continue;
    }

    if (!dryRun) {
      await taxonomyStore.saveTaxonomyNode(node.id, {
        basal_config: desired,
        updated_at: nowIso,
      });
    }
    updatedBasalConfigKeys.push(key);
  }

  const changed = deactivatedKeys.length + updatedBasalConfigKeys.length > 0;
  const cacheVersion =
    !dryRun && changed ? invalidateCommercialRulesCache() : getCommercialRulesCacheVersion();

  return {
    ok: true,
    dry_run: dryRun,
    deactivated_keys: deactivatedKeys,
    already_inactive_keys: alreadyInactiveKeys,
    updated_basal_config_keys: updatedBasalConfigKeys,
    already_aligned_basal_config_keys: alreadyAlignedBasalConfigKeys,
    preserved_manual_keys: preservedManualKeys,
    cache_version: cacheVersion,
    executed_at: nowIso,
  };
}

export interface SeedFunctionalFamiliesResult {
  ok: true;
  dry_run: boolean;
  updated_keys: string[];
  already_aligned_keys: string[];
  preserved_manual_keys: string[];
  missing_taxonomy_keys: string[];
  executed_at: string;
}

/**
 * Popula de forma idempotente o campo conceitual `functional_family` na `product_taxonomy` ativa.
 * - Preserva integralmente `manual_override: true`, `manual_commercial_fields.functional_family === true`
 *   e jamais toca no campo `gpc`.
 */
export async function seedFunctionalFamiliesOnTaxonomy(
  options?: { dryRun?: boolean; nowFn?: () => Date },
  deps?: { taxonomyStore?: ProductTaxonomyStore },
): Promise<SeedFunctionalFamiliesResult> {
  const dryRun = options?.dryRun === true;
  const nowIso = (options?.nowFn ?? (() => new Date()))().toISOString();
  const taxonomyStore = deps?.taxonomyStore ?? new FirestoreProductTaxonomyStore();

  const existingNodes = await taxonomyStore.listTaxonomyNodes();
  const nodeByKey = new Map<string, ProductTaxonomyNodeDoc>();
  for (const node of existingNodes) {
    const key = (node.product_type_key || node.id || '').trim().toLowerCase();
    if (key) nodeByKey.set(key, node);
  }

  const updatedKeys: string[] = [];
  const alreadyAlignedKeys: string[] = [];
  const preservedManualKeys: string[] = [];
  const missingTaxonomyKeys: string[] = [];

  for (const [key, desiredFamily] of CANONICAL_FUNCTIONAL_FAMILY_MAP.entries()) {
    const node = nodeByKey.get(key);
    if (!node || node.active === false) {
      missingTaxonomyKeys.push(key);
      continue;
    }

    if (
      node.manual_override === true ||
      node.manual_commercial_fields?.functional_family === true
    ) {
      preservedManualKeys.push(key);
      continue;
    }

    if (node.functional_family === desiredFamily) {
      alreadyAlignedKeys.push(key);
      continue;
    }

    if (!dryRun) {
      await taxonomyStore.saveTaxonomyNode(node.id, {
        functional_family: desiredFamily,
        updated_at: nowIso,
      });
    }
    updatedKeys.push(key);
  }

  if (!dryRun && updatedKeys.length > 0) {
    invalidateCommercialRulesCache();
  }

  return {
    ok: true,
    dry_run: dryRun,
    updated_keys: updatedKeys,
    already_aligned_keys: alreadyAlignedKeys,
    preserved_manual_keys: preservedManualKeys,
    missing_taxonomy_keys: missingTaxonomyKeys,
    executed_at: nowIso,
  };
}

export function sanitizeBasalNodeConfig(raw: unknown): BasalNodeConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const parsed = BasalNodeConfigSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  return {
    enabled: parsed.data.enabled,
    ruler_dimension: parsed.data.ruler_dimension,
    min_rating: parsed.data.min_rating,
    default_dose: Number(parsed.data.default_dose.toFixed(2)),
    default_unit: parsed.data.default_unit,
  };
}

/**
 * Normaliza e constrói o payload de criação manual de um novo nó canônico em `product_taxonomy`.
 */
export function buildManualCreatedTaxonomyNodePayload(
  input: z.infer<typeof CreateTaxonomyNodeSchema>,
  nowIso = new Date().toISOString(),
): { docId: string; productTypeKey: string; payload: Record<string, unknown> } {
  const canonicalStorage = normalizeCanonicalStorageLocation(input.onde_guardamos_efetivo, {
    categoria_macro: input.categoria_macro,
    descricao: input.produto_generico,
  });
  const derivedKey =
    input.product_type_key?.trim().toLowerCase() ||
    buildCanonicalProductTypeKey(input.subcategoria, input.produto_generico);
  const docId = sanitizeFirestoreDocId(derivedKey);
  const physicalSpec = inferPhysicalTaxonomySpecForNode({
    product_type_key: derivedKey,
    categoria_macro: input.categoria_macro,
    subcategoria: input.subcategoria.trim(),
    produto_generico: input.produto_generico.trim(),
    onde_guardamos_efetivo: canonicalStorage,
    per_capita_daily_consumption: input.per_capita_daily_consumption ?? null,
    consumption_base_unit: input.consumption_base_unit ?? null,
    brand_sensitivity: input.brand_sensitivity ?? null,
    culinary_form_class: input.culinary_form_class ?? null,
    dimensional_profile: input.dimensional_profile ?? null,
    basal_config: input.basal_config ?? null,
  });

  const basalDays =
    sanitizeDefaultBasalDays(input.default_basal_days) ?? physicalSpec.default_basal_days_2p;

  const sanitizedDimensional = input.dimensional_profile
    ? sanitizeDimensionalProfile(
        {
          ...input.dimensional_profile,
          typical_net_quantity_base:
            input.dimensional_profile.typical_net_quantity_base ??
            physicalSpec.typical_net_quantity_base,
          base_unit: input.dimensional_profile.base_unit ?? physicalSpec.base_unit,
        },
        {
          product_type_key: derivedKey,
          produto_generico: input.produto_generico.trim(),
          subcategoria: input.subcategoria.trim(),
          categoria_macro: input.categoria_macro,
        },
      )
    : {
        price_basis: physicalSpec.expected_price_basis,
        unit: physicalSpec.dimensional_unit,
        ...(physicalSpec.typical_unit_weight_kg !== undefined
          ? { typical_unit_weight_kg: physicalSpec.typical_unit_weight_kg }
          : {}),
        typical_net_quantity_base: physicalSpec.typical_net_quantity_base,
        base_unit: physicalSpec.base_unit,
      };

  const sanitizedAliases =
    Array.isArray(input.search_aliases) && input.search_aliases.length > 0
      ? sanitizeSearchAliases(input.search_aliases, input.produto_generico.trim(), {
          productTypeKey: derivedKey,
        })
      : undefined;

  const sanitizedBasalConfig = sanitizeBasalNodeConfig(input.basal_config);

  const manualFields: ManualCommercialFields = {
    ...(input.default_basal_days !== undefined ? { default_basal_days: true } : {}),
    ...(input.per_capita_daily_consumption !== undefined
      ? { per_capita_daily_consumption: true }
      : {}),
    ...(input.brand_sensitivity !== undefined ? { brand_sensitivity: true } : {}),
    ...(input.culinary_form_class !== undefined ? { culinary_form_class: true } : {}),
    ...(input.dimensional_profile ? { dimensional_profile: true } : {}),
    ...(sanitizedAliases ? { search_aliases: true } : {}),
    ...(sanitizedBasalConfig ? { basal_config: true } : {}),
  };

  return {
    docId,
    productTypeKey: derivedKey,
    payload: {
      product_type_key: derivedKey,
      categoria_macro: input.categoria_macro,
      subcategoria: input.subcategoria.trim(),
      produto_generico: input.produto_generico.trim(),
      product_type_label: input.produto_generico.trim(),
      onde_guardamos_efetivo: canonicalStorage === 'Outro' ? 'Despensa/Armário' : canonicalStorage,
      default_basal_days: basalDays,
      per_capita_daily_consumption: physicalSpec.per_capita_daily_consumption,
      consumption_base_unit: physicalSpec.consumption_base_unit,
      brand_sensitivity: physicalSpec.brand_sensitivity,
      culinary_form_class: physicalSpec.culinary_form_class,
      ...(sanitizedBasalConfig ? { basal_config: sanitizedBasalConfig } : {}),
      ...(sanitizedDimensional ? { dimensional_profile: sanitizedDimensional } : {}),
      ...(sanitizedAliases ? { search_aliases: sanitizedAliases } : {}),
      active: input.active !== false,
      manual_override: true,
      manual_commercial_override: true,
      manual_commercial_fields: manualFields,
      created_at: nowIso,
      updated_at: nowIso,
    },
  };
}

export interface SuggestedTaxonomyNodeMetadata {
  product_type_key: string;
  onde_guardamos_efetivo: string;
  default_basal_days: number;
  dimensional_profile: DimensionalProfile;
  search_aliases: string[];
  basal_config: BasalNodeConfig;
  source: 'gemini' | 'deterministic_fallback';
  model: string | null;
}

function normalizeAccentless(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function inferDeterministicBasalRulerDimension(
  macro: string,
  subcategoria: string,
  produtoGenerico: string,
): BasalRulerDimension {
  const hay = normalizeAccentless(`${macro} ${subcategoria} ${produtoGenerico}`);
  if (/\bgato[s]?\b|\bfelino|\bareia sanitaria/.test(hay)) return 'cats';
  if (/\bcachorro|\bcao\b|\bcaes\b|\bcanino|\btapete higienico/.test(hay)) return 'dogs';
  if (/\bbebe|\bfralda|\bformula infantil|\bpapinha/.test(hay)) return 'babies';
  if (/\bcerveja|\bchopp/.test(hay)) return 'beer';
  if (/\bvinho|\bespumante|\bprosecco/.test(hay)) return 'wine';
  if (/\brefrigerante|\bsoda\b/.test(hay)) return 'soda';
  if (/\bsuco|\bnectar/.test(hay)) return 'juice';
  if (/\bagua mineral|\bagua com gas|\bagua sem gas/.test(hay)) return 'water';
  if (/\bcafe\b|\bcapsula/.test(hay)) return 'coffee';
  if (/\bdoce|\bchocolate|\bsobremesa|\bsorvete|\bbombom/.test(hay)) return 'sweets';
  if (/\bwhey|\bproteina|\bcreatina|\bsuplemento|\bisotonico/.test(hay)) return 'fitness';
  if (/\bpadaria|\bcafe da manha|\bmatinal|\bgranola|\bcereal|\bgeleia/.test(hay)) return 'breakfast';
  return 'none';
}

function inferDeterministicDimensionalProfile(
  macro: string,
  subcategoria: string,
  produtoGenerico: string,
): DimensionalProfile {
  const hay = normalizeAccentless(`${macro} ${subcategoria} ${produtoGenerico}`);
  if (macro === 'Hortifrúti' || macro === 'Carnes, aves e pescados') {
    return { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.5 };
  }
  if (macro === 'Bebidas' || /\bleite\b|\bazeite\b|\boleo\b|\bsuco\b|\bagua\b/.test(hay)) {
    return { price_basis: 'PER_VOLUME', unit: 'L' };
  }
  return { price_basis: 'PER_PACK', unit: 'un' };
}

/**
 * Sugere metadados conceituais completos para um novo nó canônico Basal v6 usando
 * `gemini-3.5-flash-lite` com fallback determinístico 100% conceitual.
 */
export async function suggestTaxonomyNodeMetadata(
  input: z.infer<typeof SuggestTaxonomyNodeMetadataSchema>,
  deps?: {
    aiSuggestFn?: (
      input: z.infer<typeof SuggestTaxonomyNodeMetadataSchema>,
    ) => Promise<Partial<SuggestedTaxonomyNodeMetadata> | null>;
  },
): Promise<SuggestedTaxonomyNodeMetadata> {
  const derivedKey = buildCanonicalProductTypeKey(input.subcategoria, input.produto_generico);
  const fallbackStorageRaw = normalizeCanonicalStorageLocation('', {
    categoria_macro: input.categoria_macro,
    descricao: `${input.subcategoria} ${input.produto_generico}`,
  });
  const fallbackStorage =
    fallbackStorageRaw === 'Outro' ? 'Despensa/Armário' : fallbackStorageRaw;
  const fallbackDays = inferDefaultBasalDaysForNode({
    product_type_key: derivedKey,
    categoria_macro: input.categoria_macro,
    subcategoria: input.subcategoria,
    produto_generico: input.produto_generico,
    onde_guardamos_efetivo: fallbackStorage,
  });
  const fallbackDim = inferDeterministicDimensionalProfile(
    input.categoria_macro,
    input.subcategoria,
    input.produto_generico,
  );
  const fallbackDimension = inferDeterministicBasalRulerDimension(
    input.categoria_macro,
    input.subcategoria,
    input.produto_generico,
  );
  const fallbackBasalConfig: BasalNodeConfig = {
    enabled: true,
    ruler_dimension: fallbackDimension,
    min_rating: fallbackDimension === 'none' ? 0 : 1,
    default_dose: 1,
    default_unit: fallbackDim.unit === 'kg' ? 'KG' : fallbackDim.unit === 'L' ? 'L' : 'UN',
  };
  const fallbackAliases = [input.produto_generico.trim().toLowerCase()];

  try {
    let aiPartial: Partial<SuggestedTaxonomyNodeMetadata> | null = null;

    if (deps?.aiSuggestFn) {
      aiPartial = await deps.aiSuggestFn(input);
    } else {
      const clientOptions = buildGeminiClientOptions();
      if (clientOptions) {
        const prompt = [
          'Você é o arquiteto de taxonomia conceitual do Recompra Core.',
          'Sugira metadados genéricos (NUNCA cite marcas comerciais) para um novo nó canônico de supermercado.',
          `Categoria macro: ${input.categoria_macro}`,
          `Subcategoria: ${input.subcategoria}`,
          `Produto genérico: ${input.produto_generico}`,
          'Retorne JSON estrito com: onde_guardamos_efetivo (Geladeira | Freezer | Despensa/Armário | Bancada/Fruteira | Área de serviço | Banheiro),',
          'default_basal_days (inteiro 3..180), price_basis (PER_PACK | PER_WEIGHT | PER_VOLUME), unit (un | kg | L),',
          'search_aliases (3 a 6 sinônimos genéricos de busca em supermercados brasileiros sem marcas),',
          'basal_enabled (boolean), ruler_dimension (none | breakfast | homeOffice | fitness | sweets | coffee | water | soda | juice | beer | wine | cats | dogs | babies),',
          'min_rating (0..3), default_dose (0.5..10), default_unit (UN | KG | L).',
        ].join('\n');

        const executed = await executeWithConfiguredGeminiClient((ai) =>
          ai.models.generateContent({
            model: CURATION_GEMINI_MODEL,
            contents: prompt,
            config: {
              temperature: 0.1,
              thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  onde_guardamos_efetivo: { type: Type.STRING },
                  default_basal_days: { type: Type.INTEGER },
                  price_basis: { type: Type.STRING },
                  unit: { type: Type.STRING },
                  search_aliases: { type: Type.ARRAY, items: { type: Type.STRING } },
                  basal_enabled: { type: Type.BOOLEAN },
                  ruler_dimension: { type: Type.STRING },
                  min_rating: { type: Type.INTEGER },
                  default_dose: { type: Type.NUMBER },
                  default_unit: { type: Type.STRING },
                },
                required: ['onde_guardamos_efetivo', 'default_basal_days', 'price_basis', 'unit'],
              },
            },
          }),
        );

        const rawJson = executed.configured
          ? (JSON.parse((executed.value.text ?? '{}').trim()) as Record<string, unknown>)
          : {};
      const dimParsed = DimensionalProfileSchema.safeParse({
        price_basis: rawJson.price_basis,
        unit: rawJson.unit,
      });
      const basalParsed = BasalNodeConfigSchema.safeParse({
        enabled: typeof rawJson.basal_enabled === 'boolean' ? rawJson.basal_enabled : true,
        ruler_dimension: rawJson.ruler_dimension ?? fallbackDimension,
        min_rating: rawJson.min_rating ?? (fallbackDimension === 'none' ? 0 : 1),
        default_dose: rawJson.default_dose ?? 1,
        default_unit: rawJson.default_unit ?? fallbackBasalConfig.default_unit,
      });

      aiPartial = {
        onde_guardamos_efetivo:
          typeof rawJson.onde_guardamos_efetivo === 'string'
            ? rawJson.onde_guardamos_efetivo
            : undefined,
        default_basal_days: sanitizeDefaultBasalDays(rawJson.default_basal_days),
        dimensional_profile: dimParsed.success ? dimParsed.data : undefined,
        search_aliases: Array.isArray(rawJson.search_aliases)
          ? rawJson.search_aliases.filter((s): s is string => typeof s === 'string')
          : undefined,
        basal_config: basalParsed.success ? basalParsed.data : undefined,
      };
      }
    }

    if (aiPartial) {
      const storage = normalizeCanonicalStorageLocation(
        aiPartial.onde_guardamos_efetivo ?? fallbackStorage,
        { categoria_macro: input.categoria_macro, descricao: input.produto_generico },
      );
      const aliases =
        sanitizeSearchAliases(aiPartial.search_aliases, input.produto_generico, {
          productTypeKey: derivedKey,
        }) ?? fallbackAliases;
      return {
        product_type_key: derivedKey,
        onde_guardamos_efetivo: storage === 'Outro' ? fallbackStorage : storage,
        default_basal_days: sanitizeDefaultBasalDays(aiPartial.default_basal_days) ?? fallbackDays,
        dimensional_profile:
          sanitizeDimensionalProfile(aiPartial.dimensional_profile, {
            product_type_key: derivedKey,
            produto_generico: input.produto_generico,
            subcategoria: input.subcategoria,
            categoria_macro: input.categoria_macro,
          }) ?? fallbackDim,
        search_aliases: aliases.length > 0 ? aliases : fallbackAliases,
        basal_config: sanitizeBasalNodeConfig(aiPartial.basal_config) ?? fallbackBasalConfig,
        source: 'gemini',
        model: CURATION_GEMINI_MODEL,
      };
    }
  } catch {
    // Fallback determinístico silencioso quando IA estiver indisponível
  }

  return {
    product_type_key: derivedKey,
    onde_guardamos_efetivo: fallbackStorage,
    default_basal_days: fallbackDays,
    dimensional_profile: fallbackDim,
    search_aliases: fallbackAliases,
    basal_config: fallbackBasalConfig,
    source: 'deterministic_fallback',
    model: null,
  };
}

const PACK_NUTRITIONAL_GRAMS_FOLLOWING_PATTERN =
  /^[\s\-/]*(?:de\s+)?(?:proteinas?|protein|prot\b|colagenos?|collagen|fibras?|acucar(?:es)?|carboidratos?|carb(?:s)?|bcaa|creatina|cafeina|sodio|gorduras?)\b/i;

const PACK_FUNCTIONAL_PRECEDING_PATTERN =
  /\b(?:whey|colageno|collagen|proteina|protein)\s*$/i;

const PACK_BARE_KG_WEIGHABLE_PATTERN =
  /(?<![a-z0-9])(?:por\s+kg|o\s+kg|\/\s*kg|\bkg|\bquilo|\bkilo)(?![a-z])/;

/**
 * Extrai a quantidade líquida base (`kg` | `l` | `un`) e contagem de unidades (`pack_units`)
 * de um documento do `global_products_catalog`.
 */
export function extractCatalogSkuPackSpec(
  skuDoc: Record<string, unknown>,
  expectedBaseUnit: ConsumptionBaseUnit = 'un',
): {
  net_quantity_base: number | null;
  net_quantity_unit: ConsumptionBaseUnit;
  pack_units: number;
} {
  const explicitBaseQty =
    typeof skuDoc.net_quantity_base === 'number' &&
    Number.isFinite(skuDoc.net_quantity_base) &&
    skuDoc.net_quantity_base > 0
      ? skuDoc.net_quantity_base
      : null;
  const explicitUnit = sanitizeConsumptionBaseUnit(
    skuDoc.net_quantity_unit ?? skuDoc.base_unit ?? skuDoc.unidade_medida,
  );
  const explicitPackUnits =
    typeof skuDoc.pack_units === 'number' &&
    Number.isFinite(skuDoc.pack_units) &&
    skuDoc.pack_units >= 1
      ? Math.round(skuDoc.pack_units)
      : null;

  const text = [
    readStr(skuDoc, [
      'clean_display_name',
      'commercial_name',
      'descricao_limpa',
      'descricao',
      'descricao_original',
      'nome',
      'product_name',
      'title',
    ]),
    readStr(skuDoc, ['tamanho', 'tamanho_embalagem', 'peso_volume', 'size', 'package_size']),
  ]
    .filter(Boolean)
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  let packUnits = explicitPackUnits ?? 1;
  const multipackMatch = text.match(
    /(?<![a-z0-9])(\d{1,3})\s*(?:x|unid(?:ades?)?\s*de)\s*(\d+(?:[.,]\d+)?)\s*(kg|kilos?|quilos?|g|gr|gramas?|l|lt|litros?|ml)(?![a-z])/,
  );
  if (multipackMatch) {
    const count = Number.parseInt(multipackMatch[1]!, 10);
    const amount = Number.parseFloat(multipackMatch[2]!.replace(',', '.'));
    const unitToken = multipackMatch[3]!;
    const afterMatch = text.slice((multipackMatch.index ?? 0) + multipackMatch[0].length);
    const isGramUnit = unitToken === 'g' || unitToken === 'gr' || unitToken.startsWith('grama');
    if (
      Number.isFinite(count) &&
      count >= 1 &&
      Number.isFinite(amount) &&
      amount > 0 &&
      !(isGramUnit && PACK_NUTRITIONAL_GRAMS_FOLLOWING_PATTERN.test(afterMatch))
    ) {
      packUnits = count;
      if (unitToken === 'kg' || unitToken.startsWith('kilo') || unitToken.startsWith('quilo')) {
        return {
          net_quantity_base: Math.round(count * amount * 10000) / 10000,
          net_quantity_unit: 'kg',
          pack_units: count,
        };
      }
      if (isGramUnit) {
        return {
          net_quantity_base: Math.round(((count * amount) / 1000) * 10000) / 10000,
          net_quantity_unit: 'kg',
          pack_units: count,
        };
      }
      if (unitToken === 'l' || unitToken === 'lt' || unitToken.startsWith('litro')) {
        return {
          net_quantity_base: Math.round(count * amount * 10000) / 10000,
          net_quantity_unit: 'l',
          pack_units: count,
        };
      }
      if (unitToken === 'ml') {
        return {
          net_quantity_base: Math.round(((count * amount) / 1000) * 10000) / 10000,
          net_quantity_unit: 'l',
          pack_units: count,
        };
      }
    }
  }

  const measureMatches = Array.from(
    text.matchAll(
      /(?<![a-z0-9])(\d+(?:[.,]\d+)?)\s*(kg|kilos?|quilos?|g|gr|gramas?|l|lt|litros?|ml|un|und|unid(?:ades?)?|caps(?:ulas?)?|rolos?)(?![a-z])/g,
    ),
  );

  type ParsedMeasureCandidate = {
    net_quantity_base: number;
    net_quantity_unit: ConsumptionBaseUnit;
    pack_units: number;
    isFunctionalPreceded: boolean;
  };

  const parsedCandidates: ParsedMeasureCandidate[] = [];
  for (const m of measureMatches) {
    const val = Number.parseFloat(m[1]!.replace(',', '.'));
    const u = m[2]!;
    if (!Number.isFinite(val) || val <= 0) continue;

    const matchIndex = m.index ?? 0;
    const beforeMatch = text.slice(Math.max(0, matchIndex - 24), matchIndex);
    const afterMatch = text.slice(matchIndex + m[0].length);

    if (u === 'kg' || u.startsWith('kilo') || u.startsWith('quilo')) {
      parsedCandidates.push({
        net_quantity_base: Math.round(val * 10000) / 10000,
        net_quantity_unit: 'kg',
        pack_units: packUnits,
        isFunctionalPreceded: false,
      });
      continue;
    }
    if (u === 'g' || u === 'gr' || u.startsWith('grama')) {
      if (PACK_NUTRITIONAL_GRAMS_FOLLOWING_PATTERN.test(afterMatch)) {
        continue;
      }
      parsedCandidates.push({
        net_quantity_base: Math.round((val / 1000) * 10000) / 10000,
        net_quantity_unit: 'kg',
        pack_units: packUnits,
        isFunctionalPreceded: PACK_FUNCTIONAL_PRECEDING_PATTERN.test(beforeMatch),
      });
      continue;
    }
    if (u === 'l' || u === 'lt' || u.startsWith('litro')) {
      parsedCandidates.push({
        net_quantity_base: Math.round(val * 10000) / 10000,
        net_quantity_unit: 'l',
        pack_units: packUnits,
        isFunctionalPreceded: false,
      });
      continue;
    }
    if (u === 'ml') {
      parsedCandidates.push({
        net_quantity_base: Math.round((val / 1000) * 10000) / 10000,
        net_quantity_unit: 'l',
        pack_units: packUnits,
        isFunctionalPreceded: false,
      });
      continue;
    }
    if (
      u === 'un' ||
      u === 'und' ||
      u.startsWith('unid') ||
      u.startsWith('caps') ||
      u.startsWith('rolo')
    ) {
      const count = Math.max(1, Math.round(val));
      parsedCandidates.push({
        net_quantity_base: count,
        net_quantity_unit: 'un',
        pack_units: count,
        isFunctionalPreceded: false,
      });
    }
  }

  let parsedFromTitle: {
    net_quantity_base: number;
    net_quantity_unit: ConsumptionBaseUnit;
    pack_units: number;
  } | null = null;

  if (parsedCandidates.length > 0) {
    const nonFunctional = parsedCandidates.filter((c) => !c.isFunctionalPreceded);
    const pool = nonFunctional.length > 0 ? nonFunctional : parsedCandidates;
    const matchingExpected = pool.filter((c) => c.net_quantity_unit === expectedBaseUnit);
    const massOrVolume = pool.filter(
      (c) => c.net_quantity_unit === 'kg' || c.net_quantity_unit === 'l',
    );
    const chosenPool =
      matchingExpected.length > 0
        ? matchingExpected
        : massOrVolume.length > 0
          ? massOrVolume
          : pool;
    const chosen = chosenPool[chosenPool.length - 1]!;
    parsedFromTitle = {
      net_quantity_base: chosen.net_quantity_base,
      net_quantity_unit: chosen.net_quantity_unit,
      pack_units: chosen.pack_units,
    };
  }

  if (explicitBaseQty !== null) {
    const resolvedExplicitUnit = explicitUnit ?? expectedBaseUnit;
    // Se o título traz uma medida numérica explícita na mesma família que contradiz fortemente
    // um `net_quantity_base` legado/stale (ex.: título "Arroz 5kg" com campo salvo `1`), prioriza o título.
    if (
      parsedFromTitle !== null &&
      parsedFromTitle.net_quantity_unit === resolvedExplicitUnit
    ) {
      const ratio = parsedFromTitle.net_quantity_base / explicitBaseQty;
      if (ratio >= 1.5 || ratio <= 1 / 1.5) {
        return parsedFromTitle;
      }
    }
    return {
      net_quantity_base: Math.round(explicitBaseQty * 10000) / 10000,
      net_quantity_unit: resolvedExplicitUnit,
      pack_units: packUnits,
    };
  }

  if (parsedFromTitle !== null) {
    return parsedFromTitle;
  }

  // Itens pesáveis cujo título traz sufixo explícito "Kg" / "por Kg" sem número precedente (ex.: "Tomate Italiano Kg")
  if (expectedBaseUnit === 'kg' && PACK_BARE_KG_WEIGHABLE_PATTERN.test(text)) {
    return {
      net_quantity_base: 1,
      net_quantity_unit: 'kg',
      pack_units: packUnits,
    };
  }

  return {
    net_quantity_base: null,
    net_quantity_unit: explicitUnit ?? expectedBaseUnit,
    pack_units: packUnits,
  };
}

export function computePriceQuartilesFromSamples(samples: ReadonlyArray<number>): {
  p25_price: number | null;
  reference_price_median: number | null;
  p75_price: number | null;
} {
  const valid = samples
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0.25 && v < 10000)
    .sort((a, b) => a - b);
  if (valid.length === 0) {
    return { p25_price: null, reference_price_median: null, p75_price: null };
  }
  const quantile = (q: number): number => {
    if (valid.length === 1) return valid[0]!;
    const pos = (valid.length - 1) * q;
    const base = Math.floor(pos);
    const rest = pos - base;
    const lower = valid[base]!;
    const upper = valid[Math.min(valid.length - 1, base + 1)]!;
    return Math.round((lower + rest * (upper - lower)) * 100) / 100;
  };
  return {
    p25_price: quantile(0.25),
    reference_price_median: quantile(0.5),
    p75_price: quantile(0.75),
  };
}

export const REFERENCE_PRICE_MIN_PACK_RATIO = 0.5;
export const REFERENCE_PRICE_MAX_PACK_RATIO = 2.0;

/**
 * Avalia se um SKU ou oferta de vitrine é elegível para compor a mediana de preço
 * (`reference_price_median`, `p25_price`, `p75_price`) do nó de `product_taxonomy` e retorna
 * o fator de escala para `typical_net_quantity_base` quando o tamanho físico extraído está
 * estritamente dentro da janela `[0.5x .. 2.0x]` (excluindo `is_bundle`, `out_of_scope` e `pending`).
 */
export function resolveTaxonomyReferencePriceScaleFactor(
  skuOrOfferDoc: Record<string, unknown>,
  spec: {
    base_unit: ConsumptionBaseUnit;
    typical_net_quantity_base: number;
    expected_price_basis?: string;
  },
): number | null {
  if (!skuOrOfferDoc || spec.typical_net_quantity_base <= 0) {
    return null;
  }
  if (
    skuOrOfferDoc.archived === true ||
    skuOrOfferDoc.deleted === true ||
    skuOrOfferDoc.excluded_from_supermarket === true ||
    skuOrOfferDoc.catalog_status === 'out_of_scope' ||
    skuOrOfferDoc.catalog_status === 'pending' ||
    skuOrOfferDoc.needs_review === true ||
    skuOrOfferDoc.needs_curation === true
  ) {
    return null;
  }
  if (
    skuOrOfferDoc.manual_override !== true &&
    isLowConfidenceFallbackSource(
      skuOrOfferDoc.taxonomy_source,
      skuOrOfferDoc.classification_layer,
    )
  ) {
    return null;
  }
  if (skuOrOfferDoc.is_bundle === true || isMultiProductBundle(skuOrOfferDoc)) {
    return null;
  }
  const scope = evaluateSupermarketScopeGate({
    ncm: readStr(skuOrOfferDoc, ['ncm']) || null,
    description:
      readStr(skuOrOfferDoc, ['descricao_original', 'descricao', 'product_name', 'nome']) || null,
    commercialName: readStr(skuOrOfferDoc, ['commercial_name']) || null,
    cleanDisplayName: readStr(skuOrOfferDoc, ['clean_display_name']) || null,
    categoriaMacro: readStr(skuOrOfferDoc, ['categoria_macro']) || null,
    subcategoria: readStr(skuOrOfferDoc, ['subcategoria']) || null,
    productTypeKey: readStr(skuOrOfferDoc, ['product_type_key']) || null,
  });
  if (!scope.in_scope) {
    return null;
  }

  const parsedPack = extractCatalogSkuPackSpec(skuOrOfferDoc, spec.base_unit);
  let effectiveNetQty: number | null = null;

  if (parsedPack.net_quantity_base !== null && parsedPack.net_quantity_unit === spec.base_unit) {
    effectiveNetQty = parsedPack.net_quantity_base;
  } else if (parsedPack.net_quantity_base === null) {
    // Hortifrúti / açougue / frios vendidos por KG (preço já registrado por 1.0 kg)
    const skuBasis = readStr(skuOrOfferDoc, ['price_basis']).toUpperCase();
    const skuUnit = readStr(skuOrOfferDoc, ['unidade_efetiva', 'unit', 'unidade']).toUpperCase();
    if (
      spec.expected_price_basis === 'PER_WEIGHT' &&
      spec.base_unit === 'kg' &&
      (skuBasis === 'PER_WEIGHT' || skuUnit === 'KG')
    ) {
      effectiveNetQty = 1.0;
    } else if (spec.base_unit === 'un' && parsedPack.pack_units === 1) {
      // Itens unitários puros (ex.: 1 pé de alface, 1 escova dental) só passam se o nó típico for [0.5 .. 2.0] un
      effectiveNetQty = 1.0;
    }
  }

  if (effectiveNetQty === null || effectiveNetQty <= 0) {
    return null;
  }

  const sizeRatio = effectiveNetQty / spec.typical_net_quantity_base;
  if (
    sizeRatio < REFERENCE_PRICE_MIN_PACK_RATIO ||
    sizeRatio > REFERENCE_PRICE_MAX_PACK_RATIO
  ) {
    return null;
  }

  return spec.typical_net_quantity_base / effectiveNetQty;
}

export interface TaxonomyPhysicalAndQuoteMigrationResult {
  ok: true;
  dry_run: boolean;
  total_taxonomy_docs: number;
  active_taxonomy_docs: number;
  updated_docs: number;
  nodes_with_reference_price: number;
  sample_updated_nodes: Array<{
    product_type_key: string;
    per_capita_daily_consumption: number;
    consumption_base_unit: ConsumptionBaseUnit;
    typical_net_quantity_base: number;
    default_basal_days: number;
    brand_sensitivity: BrandSensitivity;
    culinary_form_class: CulinaryFormClass;
    reference_price_median: number | null;
  }>;
}

/**
 * Migração idempotente da Fase 1 na coleção `product_taxonomy` existente:
 * - Preenche `per_capita_daily_consumption`, `consumption_base_unit` e `dimensional_profile`
 *   (`typical_net_quantity_base`, `base_unit`, `price_basis`, `unit`, `typical_unit_weight_kg`) em 100% dos nós;
 * - Sincroniza `default_basal_days` como referência de 2 adultos (preservando overrides manuais explícitos
 *   apenas quando `manual_commercial_fields.default_basal_days === true`, exceto se `syncAllBasalDays === true`);
 * - Preenche `brand_sensitivity`, `culinary_form_class` e calcula `reference_price_median` (`p25_price`, `p75_price`)
 *   a partir dos SKUs vinculados em `global_products_catalog` e `market_price_cache`.
 */
export async function migrateTaxonomyPhysicalAndQuoteMetadata(options?: {
  db?: Firestore;
  dryRun?: boolean;
  syncAllBasalDays?: boolean;
  nowIso?: string;
}): Promise<TaxonomyPhysicalAndQuoteMigrationResult> {
  const db = options?.db ?? getDb();
  const dryRun = options?.dryRun === true;
  const syncAllBasalDays = options?.syncAllBasalDays ?? true;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const [taxSnap, catalogSnap, priceCacheSnap] = await Promise.all([
    db.collection(PRODUCT_TAXONOMY_COLLECTION).get(),
    db.collection(GLOBAL_CATALOG_COLLECTION).get(),
    db
      .collection('store_sku_index')
      .where('in_stock', '==', true)
      .select(
        'price',
        'effective_price',
        'regular_price',
        'preco',
        'gtin',
        'ean',
        'product_id',
        'catalog_id',
        'mapped_product_type_key',
        'product_type_key',
        'is_bundle',
        'store_product_name',
        'measurement_unit',
        'unit_multiplier',
      )
      .get()
      .catch(() => null),
  ]);

  // Indexa preços observados em `store_sku_index` por EAN/GTIN, product_id e product_type_key
  const pricesByEan = new Map<string, number[]>();
  const pricesByProductId = new Map<string, number[]>();
  const rawPricesByKey = new Map<string, number[]>();

  const pushMapPrice = (map: Map<string, number[]>, rawKey: string, price: number | null) => {
    const key = rawKey.trim().toLowerCase();
    if (!key || price === null || price <= 0.25) return;
    const arr = map.get(key) ?? [];
    arr.push(price);
    map.set(key, arr);
  };

  const cacheOffersByKey = new Map<
    string,
    Array<{ doc: Record<string, unknown>; price: number }>
  >();

  if (priceCacheSnap) {
    for (const doc of priceCacheSnap.docs) {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      if (data.is_bundle === true || isMultiProductBundle(data)) {
        continue;
      }
      const flatPrice =
        sanitizePositivePrice(data.price) ??
        sanitizePositivePrice(data.effective_price) ??
        sanitizePositivePrice(data.regular_price) ??
        sanitizePositivePrice(data.preco);
      const gtin = readStr(data, ['gtin', 'ean']);
      const pid = readStr(data, ['product_id', 'catalog_id']);
      const ptk = readStr(data, ['mapped_product_type_key', 'product_type_key']).toLowerCase();

      if (flatPrice !== null) {
        if (gtin) pushMapPrice(pricesByEan, gtin, flatPrice);
        if (pid) pushMapPrice(pricesByProductId, pid, flatPrice);
        if (ptk) {
          pushMapPrice(rawPricesByKey, ptk, flatPrice);
          const list = cacheOffersByKey.get(ptk) ?? [];
          list.push({ doc: data, price: flatPrice });
          cacheOffersByKey.set(ptk, list);
        }
      }

      for (const legacyField of ['mambo', 'paoDeAcucar', 'stMarche', 'naturalDaTerra']) {
        const nested = data[legacyField];
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
          const rec = nested as Record<string, unknown>;
          if (isMultiProductBundle(rec)) continue;
          const nestedPrice =
            sanitizePositivePrice(rec.preco) ??
            sanitizePositivePrice(rec.effective_price) ??
            sanitizePositivePrice(rec.price);
          if (nestedPrice !== null) {
            if (gtin) pushMapPrice(pricesByEan, gtin, nestedPrice);
            if (/^\d{8,14}$/.test(doc.id)) pushMapPrice(pricesByEan, doc.id, nestedPrice);
            if (pid) pushMapPrice(pricesByProductId, pid, nestedPrice);
            if (ptk) {
              pushMapPrice(rawPricesByKey, ptk, nestedPrice);
              const list = cacheOffersByKey.get(ptk) ?? [];
              list.push({ doc: { ...data, ...rec }, price: nestedPrice });
              cacheOffersByKey.set(ptk, list);
            }
          }
        }
      }
    }
  }

  // Agrupa SKUs unitários elegíveis (`ready`, em escopo e não-bundle) de `global_products_catalog` por `product_type_key`
  const skusByKey = new Map<string, Array<Record<string, unknown> & { id: string }>>();
  for (const doc of catalogSnap.docs) {
    const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
    if (
      data.archived === true ||
      data.deleted === true ||
      data.excluded_from_supermarket === true ||
      data.catalog_status === 'out_of_scope' ||
      data.catalog_status === 'pending' ||
      data.needs_review === true ||
      data.needs_curation === true ||
      data.is_bundle === true ||
      isMultiProductBundle(data)
    ) {
      continue;
    }
    const nestedTax =
      data.taxonomy && typeof data.taxonomy === 'object'
        ? (data.taxonomy as Record<string, unknown>)
        : {};
    const ptk = (
      readStr(data, ['product_type_key']) || readStr(nestedTax, ['product_type_key'])
    ).toLowerCase();
    if (!ptk) continue;
    const list = skusByKey.get(ptk) ?? [];
    list.push({ id: doc.id, ...data });
    skusByKey.set(ptk, list);
  }

  let activeCount = 0;
  let updatedDocs = 0;
  let nodesWithReferencePrice = 0;
  const sampleUpdatedNodes: TaxonomyPhysicalAndQuoteMigrationResult['sample_updated_nodes'] = [];

  let batch = db.batch();
  let batchOps = 0;

  for (const doc of taxSnap.docs) {
    const raw = (doc.data() as Record<string, unknown> | undefined) ?? {};
    const normalized = normalizeTaxonomyNodeDoc(doc.id, raw);
    const keyLower = (normalized.product_type_key || doc.id).trim().toLowerCase();
    if (normalized.active !== false) activeCount += 1;

    const manualFields = normalized.manual_commercial_fields ?? {};
    const spec = inferPhysicalTaxonomySpecForNode({
      product_type_key: normalized.product_type_key,
      produto_generico: normalized.produto_generico,
      product_type_label: normalized.product_type_label,
      categoria_macro: normalized.categoria_macro,
      subcategoria: normalized.subcategoria,
      onde_guardamos_efetivo: normalized.onde_guardamos_efetivo,
      per_capita_daily_consumption: manualFields.per_capita_daily_consumption
        ? normalized.per_capita_daily_consumption
        : undefined,
      consumption_base_unit: manualFields.per_capita_daily_consumption
        ? normalized.consumption_base_unit
        : undefined,
      brand_sensitivity: manualFields.brand_sensitivity ? normalized.brand_sensitivity : undefined,
      culinary_form_class: manualFields.culinary_form_class
        ? normalized.culinary_form_class
        : undefined,
      dimensional_profile: manualFields.dimensional_profile
        ? normalized.dimensional_profile
        : undefined,
      basal_config: normalized.basal_config ?? null,
    });

    // Coleta amostras de preço normalizadas estritamente de SKUs unitários `ready`
    // cujo tamanho físico extraído está dentro de [0.5x .. 2.0x] de `typical_net_quantity_base`
    const normalizedPriceSamples: number[] = [];
    const linkedSkus = skusByKey.get(keyLower) ?? [];
    for (const sku of linkedSkus) {
      const scaleFactor = resolveTaxonomyReferencePriceScaleFactor(sku, spec);
      if (scaleFactor === null) continue;

      const ean = readStr(sku, ['ean', 'gtin']);
      const skuPrices: number[] = [
        ...(ean ? (pricesByEan.get(ean.toLowerCase()) ?? []) : []),
        ...(pricesByProductId.get(sku.id.toLowerCase()) ?? []),
      ];
      if (skuPrices.length === 0) {
        const fallbackSkuPrice =
          sanitizePositivePrice(sku.ultimo_preco_unitario_liquido) ??
          sanitizePositivePrice(sku.reference_price) ??
          sanitizePositivePrice(sku.preco_medio) ??
          sanitizePositivePrice(sku.ultimo_preco) ??
          sanitizePositivePrice(sku.average_price) ??
          sanitizePositivePrice(sku.valor_unitario);
        if (fallbackSkuPrice !== null) skuPrices.push(fallbackSkuPrice);
      }
      if (skuPrices.length === 0) continue;

      for (const p of skuPrices) {
        const scaled = Math.round(p * scaleFactor * 100) / 100;
        if (scaled >= 0.5 && scaled <= 2500) {
          normalizedPriceSamples.push(scaled);
        }
      }
    }

    if (normalizedPriceSamples.length === 0) {
      for (const offerEntry of cacheOffersByKey.get(keyLower) ?? []) {
        const scaleFactor = resolveTaxonomyReferencePriceScaleFactor(offerEntry.doc, spec);
        if (scaleFactor === null) continue;
        const scaled = Math.round(offerEntry.price * scaleFactor * 100) / 100;
        if (scaled >= 0.5 && scaled <= 2500) {
          normalizedPriceSamples.push(scaled);
        }
      }
    }

    const quartiles = computePriceQuartilesFromSamples(normalizedPriceSamples);
    if (quartiles.reference_price_median !== null) {
      nodesWithReferencePrice += 1;
    }

    const nextDimensional: DimensionalProfile = {
      price_basis:
        manualFields.dimensional_profile && normalized.dimensional_profile
          ? normalized.dimensional_profile.price_basis
          : spec.expected_price_basis,
      unit:
        manualFields.dimensional_profile && normalized.dimensional_profile
          ? normalized.dimensional_profile.unit
          : spec.dimensional_unit,
      ...(spec.typical_unit_weight_kg !== undefined
        ? { typical_unit_weight_kg: spec.typical_unit_weight_kg }
        : {}),
      typical_net_quantity_base: spec.typical_net_quantity_base,
      base_unit: spec.base_unit,
    };

    const nextDefaultBasalDays =
      !syncAllBasalDays &&
      manualFields.default_basal_days &&
      normalized.default_basal_days !== undefined
        ? normalized.default_basal_days
        : spec.default_basal_days_2p;

    const patch: Record<string, unknown> = {
      per_capita_daily_consumption: spec.per_capita_daily_consumption,
      consumption_base_unit: spec.consumption_base_unit,
      dimensional_profile: nextDimensional,
      default_basal_days: nextDefaultBasalDays,
      brand_sensitivity: spec.brand_sensitivity,
      culinary_form_class: spec.culinary_form_class,
      reference_price_median: quartiles.reference_price_median,
      p25_price: quartiles.p25_price,
      p75_price: quartiles.p75_price,
      updated_at: nowIso,
    };

    if (!dryRun) {
      batch.set(doc.ref, patch, { merge: true });
      batchOps += 1;
      if (batchOps >= 400) {
        await batch.commit();
        batch = db.batch();
        batchOps = 0;
      }
    }

    updatedDocs += 1;
    if (
      sampleUpdatedNodes.length < 18 ||
      keyLower.includes('azeite') ||
      keyLower.includes('vinagre') ||
      keyLower.includes('sal') ||
      keyLower.includes('acucar')
    ) {
      if (sampleUpdatedNodes.length < 30) {
        sampleUpdatedNodes.push({
          product_type_key: normalized.product_type_key,
          per_capita_daily_consumption: spec.per_capita_daily_consumption,
          consumption_base_unit: spec.consumption_base_unit,
          typical_net_quantity_base: spec.typical_net_quantity_base,
          default_basal_days: nextDefaultBasalDays,
          brand_sensitivity: spec.brand_sensitivity,
          culinary_form_class: spec.culinary_form_class,
          reference_price_median: quartiles.reference_price_median,
        });
      }
    }
  }

  if (!dryRun && batchOps > 0) {
    await batch.commit();
  }
  invalidateCommercialRulesCache();

  return {
    ok: true,
    dry_run: dryRun,
    total_taxonomy_docs: taxSnap.size,
    active_taxonomy_docs: activeCount,
    updated_docs: updatedDocs,
    nodes_with_reference_price: nodesWithReferencePrice,
    sample_updated_nodes: sampleUpdatedNodes,
  };
}

// Re-exporta helpers de chaves obsoletas e whitelist canônica para consumo externo
export {
  CANONICAL_NEW_37_TAXONOMY_NODES,
  inferDefaultBasalDaysForNode,
  OBSOLETE_TAXONOMY_KEYS,
  OBSOLETE_TAXONOMY_NODE_MERGE_MAP,
  resolveObsoleteTaxonomyMergeTarget,
  sanitizeDefaultBasalDays,
};
