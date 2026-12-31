import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { isValidCanonicalProductTypeKey } from '../engines/canonicalTaxonomy.ts';
import { normalizeBrand } from '../engines/catalogSanitization.ts';
import { resolveCatalogDisplayName } from '../engines/curationAiSuggester.ts';
import { stripDiacritics } from '../engines/ingestion.ts';
import {
  computeUnitPrice,
  DIETARY_ATTRIBUTES,
  extractDietaryAttributes,
  extractNormalizedQuantity,
  type DietaryAttribute,
  type EnrichedMarketOffer,
  type MarketCacheOfferRecord,
  type NormalizedQuantity,
  type ProductSimilarityEdgeDoc,
  type SimilarityCatalogProduct,
  type SimilarityRelationType,
} from './productSimilarityGraphService.ts';
import {
  inferPhysicalTaxonomySpecForNode,
  sanitizeCulinaryFormClass,
  type CulinaryFormClass,
} from '../engines/taxonomyPhysicalConsumption.ts';
import { extractValidIndustrializedGtin } from './eanOracleCascadeService.ts';
import { parseHouseholdBasalProfile } from './householdBasalProfileService.ts';
import { resolveNodeNegativeKeywordsAndExcludedTerms } from './taxonomyCommercialEnricher.ts';
import {
  getActiveNetworkSlugs,
  getRegisteredNetworkSlugs,
  getRetailNetworkLabel,
  normalizeOptionalRetailNetworkSlug,
  RETAIL_NETWORK_REGISTRY,
} from '../config/retailNetworks.ts';
import {
  buildGtinNetworkPresenceMap,
  compareDiscoveryRankingBreakdowns,
  DISCOVERY_MAX_SKUS_PER_BRAND_PER_PRODUCT_TYPE,
  DISCOVERY_MAX_SKUS_PER_PRODUCT_TYPE,
  evaluateDiscoveryHygiene,
  normalizeShowcaseBrandKey,
  scoreDiscoveryCandidate,
  selectDiverseShowcaseCards,
  type DiscoveryRankingBreakdown,
} from './discoveryShowcaseEngine.ts';

export const SUPPORTED_RETAILER_SLUGS: ReadonlyArray<string> = RETAIL_NETWORK_REGISTRY.filter(
  (net) => net.enabledByDefault,
).map((net) => net.slug);

export const ALL_RETAILER_SLUGS: ReadonlyArray<string> = getRegisteredNetworkSlugs();

export type SupportedRetailerSlug = string;

export function getActiveRetailerSlugs(
  envSource?: NodeJS.ProcessEnv,
): SupportedRetailerSlug[] {
  return getActiveNetworkSlugs({ envSource });
}

export const RETAILER_LABEL_BY_SLUG: Record<string, string> = Object.fromEntries(
  RETAIL_NETWORK_REGISTRY.map((net) => [net.slug, net.name]),
);

const NESTED_RETAILER_KEYS: ReadonlyArray<{
  field: string;
  slug: SupportedRetailerSlug;
}> = [
  { field: 'mambo', slug: 'mambo' },
  { field: 'paoDeAcucar', slug: 'paodeacucar' },
  { field: 'stMarche', slug: 'stmarche' },
  { field: 'naturalDaTerra', slug: 'naturaldaterra' },
  ...RETAIL_NETWORK_REGISTRY.filter(
    (n) => !['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra'].includes(n.slug),
  ).map((n) => ({ field: n.slug, slug: n.slug })),
];

export const DEFAULT_OCCASION_LIMIT_PER_NODE: number | undefined = undefined;
export const DEFAULT_OCCASION_SKUS_PER_NETWORK = 6;
export const MAX_OCCASION_SKUS_PER_NETWORK = 12;
export const MAX_OCCASION_LIMIT_PER_NODE = 500;
export const MAX_OCCASION_TAXONOMY_KEYS = 40;
export const DEFAULT_INTEREST_LIMIT_PER_INTEREST = 8;
export const MAX_INTEREST_LIMIT_PER_INTEREST = 12;
export const DEFAULT_INTEREST_GLOBAL_LIMIT = 60;
export const MAX_INTEREST_GLOBAL_LIMIT = 60;
export const DEFAULT_INTEREST_LIMIT = DEFAULT_INTEREST_LIMIT_PER_INTEREST;
export const MAX_INTEREST_LIMIT = MAX_INTEREST_LIMIT_PER_INTEREST;
export const MAX_INTERESTS_PER_REQUEST = 12;
export const DISCOVERY_MAX_SKUS_PER_BRAND_PER_CAROUSEL = 2;
export const DISCOVERY_MAX_SKUS_PER_PTK_PER_CAROUSEL = 2;
export const TAXONOMY_DISCOVERY_CACHE_TTL_MS = 30 * 60 * 1000;
export const ACTIVE_STOCK_SUMMARY_DOC_COLLECTION = 'config';
export const ACTIVE_STOCK_SUMMARY_DOC_ID = 'store_sku_active_stock_summary';
const MARKET_OFFERS_STORE_CACHE_TTL_MS = 10 * 60 * 1000;
const marketOffersStoreCache = new Map<
  string,
  { expiresAtMs: number; offers: MarketCacheOfferRecord[] }
>();
export const INTEREST_STORE_CACHE_TTL_MS = 15 * 60 * 1000;

export type BrandPriceMode = 'economico' | 'custo_beneficio' | 'marcas_favoritas';

export const OCCASION_CONTAINS_TAGS = [
  'lactose',
  'acucar',
  'gluten',
  'alcool',
  'carne',
  'origem_animal',
] as const;

export type OccasionContainsTag = (typeof OCCASION_CONTAINS_TAGS)[number];

export interface DiscoveryTaxonomyNode {
  product_type_key: string;
  display_name: string;
  product_type_label?: string | null;
  culinary_form_class?: string | null;
  category: string;
  subcategoria: string | null;
  storage_location: string | null;
  functional_family: string | null;
  produto_generico?: string | null;
  search_aliases?: string[];
  negative_keywords?: string[];
  excluded_terms?: string[];
}

export interface HouseholdDiscoveryRestrictions {
  strict_vegan: boolean;
  strict_vegetarian: boolean;
  strict_lactose_allergy: boolean;
  strict_celiac_gluten: boolean;
  strict_diabetic: boolean;
  no_alcohol: boolean;
  no_pets: boolean;
  no_babies: boolean;
}

export interface UserHistorySkuRecord {
  product_id: string | null;
  ean: string | null;
  product_type_key: string | null;
  display_name: string | null;
  is_favorite?: boolean;
  purchase_count?: number;
}

export interface UserDiscoveryProfileContext {
  uid: string;
  brand_price_preference: string | null;
  history_skus: UserHistorySkuRecord[];
  household_restrictions?: HouseholdDiscoveryRestrictions;
}

export interface StoreSkuIndexRawRecord {
  id: string;
  network: SupportedRetailerSlug;
  store_sku_id: string;
  product_id: string | null;
  gtin: string | null;
  store_product_name: string;
  brand?: string | null;
  measurement_unit?: string | null;
  unit_multiplier?: number | null;
  price: number | null;
  regular_price?: number | null;
  promo_price?: number | null;
  loyalty_price?: number | null;
  in_stock: boolean;
  image_url: string | null;
  product_url: string | null;
  mapped_product_type_key: string;
  category_rank?: number | null;
  last_seen_at?: string | Date | { toDate?: () => Date } | null;
  updated_at?: string | Date | { toDate?: () => Date } | null;
  contains_tags?: ReadonlyArray<string> | null;
}

export interface HydratedOccasionStoreOffer extends EnrichedMarketOffer {
  rede_slug: SupportedRetailerSlug;
  store_sku_id: string;
  promo_price: number | null;
  loyalty_price: number | null;
  min_valid_price: number;
  image_url: string;
}

export interface HydratedOccasionSku {
  product_id: string;
  canonical_merge_key: string;
  ean: string | null;
  gtin: string | null;
  name: string;
  display_name: string;
  brand: string | null;
  product_type_key: string;
  image_url: string;
  preview_image_url: string;
  packaging_label: string | null;
  pack_size: string | null;
  normalized_quantity: NormalizedQuantity | null;
  reference_price: number;
  reference_price_cents: number;
  reference_store_slug: SupportedRetailerSlug;
  available_stores: SupportedRetailerSlug[];
  dietary_attributes: DietaryAttribute[];
  contains_tags: OccasionContainsTag[];
  best_offer: HydratedOccasionStoreOffer;
  store_offers: HydratedOccasionStoreOffer[];
}

export interface HydratedOccasionNodeResult {
  product_type_key: string;
  taxonomy_node: DiscoveryTaxonomyNode;
  networks_with_stock: SupportedRetailerSlug[];
  raw_selected_count: number;
  filtered_by_restrictions_count: number;
  discarded_invalid_price_or_image_count: number;
  discarded_incompatible_count?: number;
  reference_price: number | null;
  reference_price_cents: number | null;
  reference_store_slug: SupportedRetailerSlug | null;
  preview_image_url: string | null;
  packaging_label: string | null;
  contains_tags: OccasionContainsTag[];
  skus: HydratedOccasionSku[];
}

export interface HydrateOccasionTaxonomyResult {
  nodes_by_key: Map<string, HydratedOccasionNodeResult>;
  discarded_out_of_whitelist_keys: string[];
  pruned_empty_keys: string[];
  total_raw_skus_selected: number;
  total_hydrated_skus: number;
}

export interface DiscoveryCatalogBoostSignal {
  canonical_interest_id: string;
  product_type_key: string | null;
  ean: string | null;
  product_id: string | null;
  display_name: string | null;
  reason: string | null;
  editorial_badge: string | null;
  is_sponsored: boolean;
  boost_weight: number;
}

export interface DiscoveryGraphStore {
  listActiveTaxonomyNodes(): Promise<DiscoveryTaxonomyNode[]>;
  listEdgesByTaxonomyKeys(productTypeKeys: ReadonlyArray<string>): Promise<ProductSimilarityEdgeDoc[]>;
  getCatalogProductsByIds(
    productIds: ReadonlyArray<string>,
  ): Promise<Map<string, SimilarityCatalogProduct>>;
  listCatalogProductsByTaxonomyKeys?(
    productTypeKeys: ReadonlyArray<string>,
  ): Promise<SimilarityCatalogProduct[]>;
  listInStockSkusByTaxonomyKeys?(
    productTypeKeys: ReadonlyArray<string>,
    options?: { network?: SupportedRetailerSlug | null },
  ): Promise<StoreSkuIndexRawRecord[]>;
  listDiscoveryCatalogBoosts?(
    canonicalInterestIds: ReadonlyArray<string>,
  ): Promise<Map<string, DiscoveryCatalogBoostSignal[]>>;
  listMarketOffers(params?: {
    store?: SupportedRetailerSlug | null;
    productTypeKeys?: ReadonlyArray<string>;
    gtins?: ReadonlyArray<string>;
  }): Promise<MarketCacheOfferRecord[]>;
  getUserDiscoveryProfileContext(uid: string): Promise<UserDiscoveryProfileContext>;
}

export type TaxonomyResolutionStatus = 'exact' | 'resolved_alias' | 'unresolved';

export interface TaxonomyKeyResolution {
  requested_key: string;
  resolved_product_type_key: string | null;
  resolution_status: TaxonomyResolutionStatus;
  matched_via: 'exact_key' | 'unique_suffix' | 'label_or_alias' | 'token_overlap' | null;
  taxonomy_node: DiscoveryTaxonomyNode | null;
}

export interface OccasionGraphCandidate {
  product_id: string;
  ean: string | null;
  name: string;
  brand: string | null;
  image_url: string | null;
  preview_image_url?: string | null;
  has_clean_image: boolean;
  has_active_offer: boolean;
  candidate_source: 'similarity_graph' | 'catalog_fallback' | 'store_sku_index';
  pack_size: string | null;
  packaging_label?: string | null;
  normalized_quantity: NormalizedQuantity | null;
  dietary_attributes: DietaryAttribute[];
  contains_tags?: OccasionContainsTag[];
  reference_price?: number | null;
  reference_price_cents?: number | null;
  reference_store_slug?: SupportedRetailerSlug | null;
  product_type_key: string;
  similarity_score: number;
  relation_type: SimilarityRelationType;
  reason_label: string;
  matched_from_history: boolean;
  source_product_id: string | null;
  available_stores: SupportedRetailerSlug[];
  best_offer: EnrichedMarketOffer | null;
  store_offers: EnrichedMarketOffer[];
}

export interface OccasionTaxonomyNodeCandidates {
  requested_key: string;
  resolved_product_type_key: string | null;
  resolution_status: TaxonomyResolutionStatus;
  product_type_key: string;
  taxonomy_node: DiscoveryTaxonomyNode | null;
  has_user_history: boolean;
  catalog_fallback_used: boolean;
  filtered_by_household_restrictions_count: number;
  seed_product_ids: string[];
  total_candidates: number;
  candidates: OccasionGraphCandidate[];
}

export interface GetOccasionCandidatesResult {
  ok: true;
  requested_keys_count: number;
  resolved_nodes_count: number;
  unresolved_keys_count: number;
  total_candidates: number;
  nodes: OccasionTaxonomyNodeCandidates[];
}

export interface StoreFilteredOfferDetails {
  store: SupportedRetailerSlug;
  store_slug?: SupportedRetailerSlug;
  network?: SupportedRetailerSlug;
  store_label: string;
  store_sku_id?: string | null;
  in_stock?: true;
  price?: number;
  price_cents?: number;
  effective_price: number;
  regular_price: number | null;
  promo_price?: number | null;
  loyalty_price?: number | null;
  discount_percent: number;
  unit_price: number | null;
  unit_price_label: 'R$/kg' | 'R$/L' | 'R$/un' | null;
  source_url: string | null;
  image_url?: string;
  updated_at: string | null;
}

export interface InterestStoreRecommendationItem {
  product_id: string;
  store_sku_id?: string | null;
  ean: string | null;
  name: string;
  brand: string | null;
  store: SupportedRetailerSlug;
  store_slug: SupportedRetailerSlug;
  network: SupportedRetailerSlug;
  in_stock: true;
  price: number;
  price_cents: number;
  reference_price: number;
  reference_price_cents: number;
  image_url: string;
  preview_image_url: string;
  pack_size: string | null;
  packaging_label: string | null;
  normalized_quantity: NormalizedQuantity | null;
  dietary_attributes: DietaryAttribute[];
  contains_tags: OccasionContainsTag[];
  product_type_key: string;
  taxonomy_display_name: string | null;
  similarity_score: number;
  relation_type: SimilarityRelationType;
  reason_label: string;
  recommendation_source:
    | 'store_sku_index'
    | 'user_history_graph'
    | 'taxonomy_graph_fallback'
    | 'store_catalog_fallback';
  source_product_id: string | null;
  is_sponsored?: boolean;
  editorial_badge?: string | null;
  store_offer: StoreFilteredOfferDetails;
  store_offers: Partial<Record<SupportedRetailerSlug, StoreFilteredOfferDetails>>;
}

export interface InterestRecommendationsBucket {
  interest_id: string;
  canonical_interest_id: string;
  label: string;
  mapped_taxonomy_keys: string[];
  used_user_history: boolean;
  catalog_fallback_used: boolean;
  total_returned: number;
  items: InterestStoreRecommendationItem[];
}

export interface GetInterestRecommendationsResult {
  ok: true;
  store: SupportedRetailerSlug;
  store_slug: SupportedRetailerSlug;
  network: SupportedRetailerSlug;
  store_label: string;
  limit_per_interest: number;
  limit: number;
  brand_price_preference: string | null;
  brand_price_mode: BrandPriceMode;
  total_recommendations: number;
  interests: InterestRecommendationsBucket[];
}

interface ConceptualInterestRule {
  canonical_id: string;
  label: string;
  aliases: ReadonlyArray<string>;
  taxonomy_keys: ReadonlyArray<string>;
  taxonomy_prefixes: ReadonlyArray<string>;
  exclude_keys?: ReadonlyArray<string>;
  exclude_prefixes?: ReadonlyArray<string>;
}

/**
 * Mapeamento 100% conceitual de interesses do usuário para nós oficiais de `product_taxonomy`.
 * Critério de curadoria: foco estrito em itens de descoberta, degustação, experiência ou indulgência —
 * excluindo itens básicos de rotina diária (requeijão, pão comum, arroz branco, óleo, ovo branco,
 * carne moída, etc.) e categorias invasoras. Nenhuma marca, SKU ou GTIN é referenciada aqui.
 */
export const CONCEPTUAL_INTEREST_RULES: ReadonlyArray<ConceptualInterestRule> = [
  {
    canonical_id: 'vinhos_espumantes',
    label: 'Vinhos & Espumantes',
    aliases: [
      'vinhos',
      'vinho',
      'espumantes',
      'espumante',
      'adega',
      'vinhos_e_espumantes',
      'vinhos & espumantes',
      'vinhos e espumantes',
      'vinhos_e_queijos',
      'wine',
      'destilados',
      'drinks',
    ],
    taxonomy_keys: [
      'vinhos_e_espumantes__vinho_tinto',
      'vinhos_e_espumantes__vinho_branco_rose',
      'vinhos_e_espumantes__espumante',
      'destilados_e_drinks__bebida_mista_pronta',
      'destilados_e_drinks__destilado',
    ],
    taxonomy_prefixes: ['vinhos_e_espumantes__', 'vinhos__', 'destilados_e_drinks__'],
    exclude_prefixes: ['padaria__', 'paes__', 'queijos_cremosos__'],
  },
  {
    canonical_id: 'cervejas_especiais',
    label: 'Cervejas Especiais',
    aliases: [
      'cervejas',
      'cerveja',
      'cervejas especiais',
      'cervejas artesanais',
      'cervejas_artesanais',
      'boteco',
      'ipa',
      'craft_beer',
      'beer',
      'chopp',
    ],
    taxonomy_keys: [
      'cervejas__cerveja_artesanal_ipa',
      'cervejas__cerveja_lager_puro_malte',
      'cervejas__cerveja_sem_alcool',
    ],
    taxonomy_prefixes: ['cervejas__'],
    exclude_prefixes: ['biscoitos_e_snacks__', 'conservas_vegetais__', 'padaria__', 'paes__'],
  },
  {
    canonical_id: 'cafes_especiais',
    label: 'Cafés Especiais',
    aliases: [
      'cafes',
      'cafe',
      'cafes especiais',
      'cafe especial',
      'cafe_especial',
      'cafeteria',
      'cafes_e_chas',
      'cafes & chas',
      'graos_especiais',
      'coffee',
    ],
    taxonomy_keys: [
      'cafes_e_chas__cafe_em_capsula',
      'cafes_e_chas__cafe_em_po',
      'cafes_e_chas__cafe_em_graos',
      'cafes_e_chas__cafe_soluvel',
      'cafes_e_chas__cha_em_sache_infusao',
      'cafe__cafe_em_capsula',
      'cafe__cafe_em_po',
      'cafe__cafe_soluvel',
      'cafes__cafe_em_po',
      'cafes__cafe_em_graos',
      'cafes__cafe_em_capsula',
      'chas_prontos__cha_verde',
    ],
    taxonomy_prefixes: ['cafes_e_chas__', 'cafe__', 'cafes__'],
    exclude_prefixes: ['achocolatados__', 'acucares_e_adocantes__', 'leites__', 'padaria__', 'paes__'],
  },
  {
    canonical_id: 'churrasco_cortes',
    label: 'Churrasco & Cortes',
    aliases: [
      'churrasco',
      'carnes',
      'cortes',
      'cortes_nobres',
      'acougue',
      'acougue_premium',
      'bbq',
      'churrasco_e_carnes',
      'churrasco & carnes',
      'churrasco e carnes',
      'churrasco & cortes',
      'churrasco e cortes',
    ],
    taxonomy_keys: [
      'carnes_bovinas__picanha',
      'carnes_bovinas__ancho_chorizo',
      'carnes_bovinas__fraldinha_maminha',
      'carnes_bovinas__costela_bovina',
      'carnes_bovinas__file_mignon',
      'carnes_bovinas__alcatra_contrafile',
      'carnes_bovinas__hamburguer',
      'carnes_suinas__lombo_suino',
      'frios_embutidos_e_pates__linguica',
      'farinhas_e_massas_secas__farofa',
      'aves__coxa_sobrecoxa_frango',
    ],
    taxonomy_prefixes: ['carnes_bovinas__', 'carnes_suinas__', 'churrasco__'],
    exclude_keys: [
      'carnes_bovinas__carne_moida',
      'carnes_bovinas__patinho_panela',
      'frios_embutidos_e_pates__salsicha',
      'frios_embutidos_e_pates__mortadela',
    ],
    exclude_prefixes: ['padaria__', 'paes__', 'queijos_cremosos__'],
  },
  {
    canonical_id: 'queijos_frios',
    label: 'Queijos & Frios Especiais',
    aliases: [
      'queijos',
      'frios',
      'queijos_e_frios',
      'queijos & frios',
      'queijos e frios',
      'queijos & frios especiais',
      'gourmet_e_queijos',
      'gourmet & queijos',
      'gourmet e queijos',
      'gourmet',
      'tabua',
      'charcutaria',
      'emporio',
      'importados',
      'antepastos',
    ],
    taxonomy_keys: [
      'queijos__queijo_azul',
      'queijos__queijo_cottage_burrata',
      'queijos__queijo_parmesao',
      'queijos__queijo_minas_padrao',
      'frios_embutidos_e_pates__presunto_cru',
      'frios_embutidos_e_pates__salame',
      'frios_embutidos_e_pates__kit_petisco',
      'frios_embutidos_e_pates__homus',
    ],
    taxonomy_prefixes: ['queijos__'],
    exclude_keys: [
      // Exclui queijos básicos de rotina diária e frios triviais de lanche
      'queijos__queijo_mussarela',
      'queijos__queijo_prato',
      'queijos__queijo_processado',
      'queijos__queijo_ralado',
      'queijos__queijo_minas_frescal',
      'queijos_cremosos__requeijao',
      'queijos_cremosos__cream_cheese',
      'queijos_cremosos__creme_de_ricota',
      'frios_embutidos_e_pates__presunto',
      'frios_embutidos_e_pates__peito_de_peru',
      'frios_embutidos_e_pates__mortadela',
      'frios_embutidos_e_pates__linguica',
      'frios_embutidos_e_pates__salsicha',
      'frios_embutidos_e_pates__bacon',
    ],
    exclude_prefixes: ['queijos_cremosos__', 'padaria__', 'paes__', 'biscoitos_e_snacks__'],
  },
  {
    canonical_id: 'chocolates_doces',
    label: 'Chocolates & Doces',
    aliases: [
      'chocolates',
      'chocolate',
      'doces',
      'sobremesas',
      'chocolates_e_doces',
      'chocolates & doces',
      'doces_e_chocolates',
      'doces & chocolates',
      'doces e chocolates',
      'confeitaria',
      'guloseimas',
    ],
    taxonomy_keys: [
      'chocolates_e_doces__chocolate',
      'chocolates_e_doces__marshmallow_baunilha_torcao',
      'geleias_e_doces_pastosos__creme_de_avela',
      'geleias_e_doces_pastosos__doce_de_leite',
      'geleias_e_doces_pastosos__geleia',
      'sorvetes_e_sobremesas__sorvete',
      'iogurtes__sobremesa_lactea',
      'biscoitos_e_snacks__cookie',
      'biscoitos_e_snacks__wafer',
    ],
    taxonomy_prefixes: [
      'chocolates_e_doces__',
      'chocolates__',
      'doces__',
      'sorvetes_e_sobremesas__',
      'geleias_e_doces_pastosos__',
    ],
    exclude_keys: [
      'laticinios_uht__leite_condensado',
      'sobremesas_em_po__gelatina',
      'biscoitos_e_snacks__biscoito_doce',
    ],
    exclude_prefixes: ['acucares_e_adocantes__', 'ingredientes_culinarios__', 'padaria__', 'paes__'],
  },
  {
    canonical_id: 'fitness_proteinas',
    label: 'Fitness & Proteínas',
    aliases: [
      'fitness',
      'proteinas',
      'proteina',
      'proteico',
      'treino',
      'low_carb',
      'saudavel_e_fitness',
      'saudavel & fitness',
      'saudavel e fitness',
      'fitness & proteinas',
      'fitness e proteinas',
      'bem_estar',
      'vida_saudavel',
      'healthy',
    ],
    taxonomy_keys: [
      'bebidas_proteicas__bebida_proteica',
      'plant_based__proteina_vegetal_congelada',
      'castanhas_e_pastas__pasta_de_amendoim',
      'graos_e_cereais__aveia_granola_cereais',
      'graos_e_cereais__quinoa_chia_linhaca',
      'matinais__granola',
      'matinais__aveia',
      'biscoitos_e_snacks__biscoito_de_arroz',
      'biscoitos_e_snacks__amendoim_e_castanhas',
      'iogurtes__iogurte_natural',
      'isotonicos__isotonico',
      'conservas_de_pescados__atum',
    ],
    taxonomy_prefixes: [
      'bebidas_proteicas__',
      'plant_based__',
      'isotonicos__',
      'castanhas_e_pastas__',
    ],
    exclude_keys: [
      'ovos__ovo_branco',
      'aves__peito_file_frango',
      'leites__leite_desnatado',
      'iogurtes__iogurte',
    ],
    exclude_prefixes: ['padaria__', 'paes__', 'queijos_cremosos__'],
  },
  {
    canonical_id: 'saudavel_organicos',
    label: 'Saudável & Orgânicos',
    aliases: [
      'saudavel',
      'organicos',
      'organico',
      'naturais',
      'natural',
      'plant_based',
      'vegano',
      'vegetariano',
      'saudavel & organicos',
      'saudavel e organicos',
      'organicos_e_naturais',
      'organicos & naturais',
      'organicos e naturais',
      'hortifruti_organico',
    ],
    taxonomy_keys: [
      'bebidas_vegetais__bebida_vegetal',
      'oleos_e_azeites__azeite_de_oliva',
      'graos_e_cereais__arroz_integral',
      'graos_e_cereais__arroz_integral_especial',
      'graos_e_cereais__quinoa_chia_linhaca',
      'graos_e_cereais__grao_de_bico',
      'aguas__agua_de_coco',
      'sucos__suco_integral',
      'acucares_e_adocantes__mel',
      'frutas_e_polpas_congeladas__acai_congelado',
      'frutas_e_polpas_congeladas__mirtilo_congelado',
      'frutas_e_polpas_congeladas__morango_congelado',
      'frutas_e_polpas_congeladas__polpa_de_fruta',
      'chas_prontos__cha_verde',
      'castanhas_e_pastas__pasta_de_amendoim',
      'frios_embutidos_e_pates__homus',
    ],
    taxonomy_prefixes: ['bebidas_vegetais__', 'frutas_e_polpas_congeladas__'],
    exclude_keys: [
      'graos_e_cereais__arroz_branco',
      'oleos_e_azeites__oleo_de_soja',
      'acucares_e_adocantes__acucar',
    ],
    exclude_prefixes: ['padaria__', 'paes__', 'queijos_cremosos__'],
  },
  {
    canonical_id: 'lanches_praticidade',
    label: 'Lanches & Praticidade',
    aliases: [
      'lanches',
      'praticidade',
      'snacks',
      'petiscos',
      'congelados',
      'lanches & praticidade',
      'lanches e praticidade',
      'cozinha_pratica',
      'cozinha pratica',
      'pratos_prontos',
      'receitas_rapidas',
      'airfryer',
      'culinaria_pratica',
    ],
    taxonomy_keys: [
      'refeicoes_prontas_e_salgados__guioza',
      'refeicoes_prontas_e_salgados__pao_de_queijo',
      'refeicoes_prontas_e_salgados__refeicao_pronta',
      'congelados__pizza_congelada',
      'congelados__empanado_de_frango',
      'congelados__batata_congelada',
      'biscoitos_e_snacks__batata_chips',
      'biscoitos_e_snacks__amendoim_e_castanhas',
      'paes__pao_tortilha',
      'frios_embutidos_e_pates__kit_petisco',
    ],
    taxonomy_prefixes: ['refeicoes_prontas_e_salgados__'],
    exclude_keys: [
      'congelados__legumes_congelados',
      'paes__pao_de_forma_tradicional',
      'paes__pao_frances',
      'paes__bisnaguinha',
    ],
    exclude_prefixes: ['padaria__', 'queijos_cremosos__'],
  },
  {
    canonical_id: 'massas_molhos',
    label: 'Massas & Molhos',
    aliases: ['massas', 'molhos', 'italiano', 'jantar', 'massas & molhos', 'massas e molhos'],
    taxonomy_keys: [
      'massas__macarrao_com_ovos',
      'massas__macarrao_grano_duro_integral',
      'massas__macarrao_sem_gluten',
      'graos_e_cereais__arroz_arboreo',
      'graos_e_cereais__arroz_integral_especial',
      'molhos_e_temperos__molho_pesto',
      'molhos_e_temperos__molho_de_tomate',
      'conservas_vegetais__tomate_pelado',
      'conservas_vegetais__tomate_seco',
      'queijos__queijo_parmesao',
      'oleos_e_azeites__azeite_de_oliva',
    ],
    taxonomy_prefixes: ['molhos_de_tomate__'],
    exclude_keys: [
      'massas__macarrao_instantaneo',
      'molhos_e_temperos__ketchup',
      'molhos_e_temperos__maionese',
      'molhos_e_temperos__sal_refinado',
    ],
    exclude_prefixes: ['padaria__', 'paes__'],
  },
  {
    canonical_id: 'padaria_cafe_manha',
    label: 'Padaria & Café da Manhã Especial',
    aliases: [
      'padaria',
      'paes',
      'cafe_da_manha',
      'matinais',
      'padaria_e_cafe_manha',
      'padaria & cafe da manha',
      'padaria e cafe da manha',
      'paes_artesanais',
      'fermentacao_natural',
      'breakfast',
    ],
    taxonomy_keys: [
      'padaria__bolo',
      'graos_e_cereais__aveia_granola_cereais',
      'matinais__granola',
      'geleias_e_doces_pastosos__geleia',
      'geleias_e_doces_pastosos__creme_de_avela',
      'acucares_e_adocantes__mel',
      'manteigas_e_margarinas__manteiga',
      'refeicoes_prontas_e_salgados__pao_de_queijo',
    ],
    taxonomy_prefixes: [],
    exclude_keys: [
      'paes__pao_frances',
      'paes__pao_de_forma_tradicional',
      'manteigas_e_margarinas__margarina',
    ],
  },
  {
    canonical_id: 'bebes_fraldas',
    label: 'Bebês & Fraldas',
    aliases: [
      'bebes',
      'bebe',
      'fraldas',
      'infantil',
      'bebes & fraldas',
      'bebes e fraldas',
      'bebes_e_fraldas',
      'maternidade',
    ],
    taxonomy_keys: [
      'cuidados_bebe__fralda_descartavel',
      'cuidados_bebe__lenco_umedecido',
      'cuidados_bebe__pomada_assadura',
      'cuidados_bebe__shampoo_infantil',
      'fraldas__fralda_descartavel',
      'higiene_infantil__lenco_umedecido',
      'alimentacao_infantil__papinha',
      'alimentacao_infantil__formula_infantil',
    ],
    taxonomy_prefixes: [
      'cuidados_bebe__',
      'fraldas__',
      'higiene_infantil__',
      'alimentacao_infantil__',
      'bebes__',
    ],
  },
  {
    canonical_id: 'beleza_cuidados',
    label: 'Beleza & Cuidados',
    aliases: [
      'beleza',
      'cuidados',
      'autocuidado',
      'higiene',
      'skincare',
      'beleza & cuidados',
      'beleza e cuidados',
      'beleza_e_cuidados',
      'cuidados_pessoais',
      'perfumaria',
    ],
    taxonomy_keys: [
      'desodorantes__desodorante_aerosol',
      'cuidados_com_o_cabelo__shampoo',
      'cuidados_com_o_cabelo__condicionador',
      'sabonetes__sabonete_em_barra',
      'sabonetes__sabonete',
    ],
    taxonomy_prefixes: [
      'desodorantes__',
      'cuidados_com_o_cabelo__',
      'cabelos__',
      'cuidados_pessoais__',
      'cuidados_corporais__',
      'sabonetes__',
      'skincare__',
      'protetor_solar__',
    ],
    exclude_prefixes: ['papeis_sanitarios__', 'higiene_bucal__'],
  },
  {
    canonical_id: 'casa_limpeza',
    label: 'Casa & Limpeza',
    aliases: [
      'casa',
      'limpeza',
      'lavanderia',
      'casa & limpeza',
      'casa e limpeza',
      'casa_e_organizacao',
      'casa & organizacao',
      'casa e organizacao',
      'organizacao',
      'cuidados_casa',
      'utilidades',
    ],
    taxonomy_keys: [
      'lavanderia__lava_roupas_liquido',
      'lavanderia__amaciante_de_roupas',
      'lavanderia__amaciante',
      'limpadores_multiuso__limpador_multiuso',
      'limpeza_geral__limpador_multiuso_vidros',
      'alvejantes_e_desinfetantes__desinfetante',
    ],
    taxonomy_prefixes: [
      'lavanderia__',
      'limpadores_multiuso__',
      'limpeza_geral__',
      'alvejantes_e_desinfetantes__',
    ],
    exclude_keys: ['lava_loucas__detergente_liquido', 'lavanderia__sabao_em_po'],
    exclude_prefixes: ['papeis_sanitarios__', 'descarte__'],
  },
  {
    canonical_id: 'mundo_pet',
    label: 'Mundo Pet',
    aliases: [
      'mundo pet',
      'pets',
      'pet',
      'caes_e_gatos',
      'caes & gatos',
      'cachorros',
      'gatos',
      'petshop',
    ],
    taxonomy_keys: [
      'alimentos_pet__racao_caes',
      'alimentos_pet__racao_gatos',
      'alimentos_pet__petisco_sache_caes',
      'alimentos_pet__petisco_sache_gatos',
      'higiene_pet__tapete_higienico',
      'higiene_pet__areia_sanitaria',
      'higiene_pet__areia_sanitaria_gatos',
    ],
    taxonomy_prefixes: ['alimentos_pet__', 'higiene_pet__', 'pet__', 'animais__'],
  },
];

export interface ActiveStockTaxonomyNodeStats {
  sku_count: number;
  by_network: Partial<Record<SupportedRetailerSlug, number>>;
  available_networks: SupportedRetailerSlug[];
}

export interface ActiveStockTaxonomySummary {
  ok: true;
  cached: boolean;
  total_active_skus: number;
  total_active_keys: number;
  by_key: Map<string, ActiveStockTaxonomyNodeStats>;
}

let taxonomyNodesCache: {
  expiresAtMs: number;
  nodes: DiscoveryTaxonomyNode[];
} | null = null;

let inFlightTaxonomyNodesPromise: Promise<DiscoveryTaxonomyNode[]> | null = null;

let activeStockTaxonomyCache: {
  expiresAtMs: number;
  total_active_skus: number;
  by_key: Map<string, ActiveStockTaxonomyNodeStats>;
} | null = null;

let inFlightStockSummaryPromise: Promise<{
  total_active_skus: number;
  by_key: Map<string, ActiveStockTaxonomyNodeStats>;
}> | null = null;

let loggedMissingCompositeIndexWarning = false;
let loggedMissingNetworkCompositeIndexWarning = false;

const discoveryCatalogBoostCache = new Map<
  string,
  { expiresAtMs: number; signals: DiscoveryCatalogBoostSignal[] }
>();
const inFlightDiscoveryCatalogBoostPromises = new Map<
  string,
  Promise<Map<string, DiscoveryCatalogBoostSignal[]>>
>();

interface InterestStoreSkuCacheEntry {
  generation: number;
  expiresAtMs: number;
  mappedKeysSignature: string;
  skus: StoreSkuIndexRawRecord[];
}

let discoveryGraphCacheGeneration = 0;
const defaultInterestStoreSkuCache = new Map<string, InterestStoreSkuCacheEntry>();
const storeScopedInterestSkuCache = new WeakMap<
  DiscoveryGraphStore,
  Map<string, InterestStoreSkuCacheEntry>
>();

function getInterestStoreCacheBucket(
  customStore?: DiscoveryGraphStore,
): Map<string, InterestStoreSkuCacheEntry> {
  if (!customStore) return defaultInterestStoreSkuCache;
  let bucket = storeScopedInterestSkuCache.get(customStore);
  if (!bucket) {
    bucket = new Map<string, InterestStoreSkuCacheEntry>();
    storeScopedInterestSkuCache.set(customStore, bucket);
  }
  return bucket;
}

export function invalidateDiscoveryGraphCaches(): void {
  discoveryGraphCacheGeneration += 1;
  taxonomyNodesCache = null;
  inFlightTaxonomyNodesPromise = null;
  activeStockTaxonomyCache = null;
  inFlightStockSummaryPromise = null;
  discoveryCatalogBoostCache.clear();
  inFlightDiscoveryCatalogBoostPromises.clear();
  defaultInterestStoreSkuCache.clear();
  marketOffersStoreCache.clear();
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function roundCurrency(n: number): number {
  return Math.round(n * 100) / 100;
}

function clampScore(n: number): number {
  return round4(Math.max(0.01, Math.min(1, n)));
}

function relationSortRank(relation: SimilarityRelationType): number {
  if (relation === 'exact_equivalent') return 0;
  if (relation === 'size_variant') return 1;
  return 2;
}

function normalizeToken(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function normalizeRetailerSlug(raw: unknown): SupportedRetailerSlug | null {
  return normalizeOptionalRetailNetworkSlug(raw);
}

export function resolveBrandPriceMode(raw: string | null | undefined): BrandPriceMode {
  if (!raw || typeof raw !== 'string') return 'custo_beneficio';
  const norm = stripDiacritics(raw).toLowerCase().trim();
  if (
    norm.includes('barato') ||
    norm.includes('econom') ||
    norm.includes('menor preco') ||
    norm === 'preco'
  ) {
    return 'economico';
  }
  if (
    norm.includes('marca') ||
    norm.includes('favorit') ||
    norm.includes('premium') ||
    norm.includes('qualidade')
  ) {
    return 'marcas_favoritas';
  }
  return 'custo_beneficio';
}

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

const BLOCKED_DISCOVERY_IMAGE_PATTERN =
  /(placeholder|no[-_]?image|sem[-_]?foto|sem[-_]?imagem|default[-_]?product|blank\.gif|\.svg(\?|$))/i;

function isCleanShowcaseImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (BLOCKED_DISCOVERY_IMAGE_PATTERN.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolveCleanProductImage(
  doc: SimilarityCatalogProduct,
  fallbackOfferImage?: string | null,
): string | null {
  return (
    isCleanShowcaseImageUrl(doc.image_url) ??
    isCleanShowcaseImageUrl(doc.imagem_url) ??
    isCleanShowcaseImageUrl(fallbackOfferImage) ??
    null
  );
}

export function normalizeCommercialNameKey(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isKgUnitString(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const norm = stripDiacritics(raw).toLowerCase().trim();
  return (
    norm === 'kg' ||
    norm === 'quilo' ||
    norm === 'quilos' ||
    norm === 'kilo' ||
    norm === 'kilos' ||
    norm === 'per_weight' ||
    /(^|[\s/])kg($|[\s)])/.test(norm)
  );
}

export function isSoldByWeightKg(
  doc: SimilarityCatalogProduct,
  rawOffers?: ReadonlyArray<MarketCacheOfferRecord>,
): boolean {
  if (typeof doc.price_basis === 'string' && doc.price_basis.trim().toUpperCase() === 'PER_WEIGHT') {
    return true;
  }
  if (isKgUnitString(doc.unidade_efetiva)) {
    return true;
  }
  if (rawOffers && rawOffers.length > 0) {
    for (const offer of rawOffers) {
      if (isKgUnitString(offer.unit)) return true;
    }
  }
  return false;
}

export function formatPackSize(
  doc: SimilarityCatalogProduct,
  quantity: NormalizedQuantity | null,
  soldByWeight = false,
): string | null {
  if (soldByWeight) {
    return 'Kg';
  }
  if (typeof doc.tamanho === 'string' && doc.tamanho.trim().length > 0) {
    return doc.tamanho.trim();
  }
  if (!quantity || !Number.isFinite(quantity.value) || quantity.value <= 0) return null;
  if (quantity.unit === 'g') {
    if (quantity.value >= 1000) {
      const kg = Math.round((quantity.value / 1000) * 100) / 100;
      return `${kg} kg`;
    }
    return `${Math.round(quantity.value)} g`;
  }
  if (quantity.unit === 'ml') {
    if (quantity.value >= 1000) {
      const liters = Math.round((quantity.value / 1000) * 100) / 100;
      return `${liters} L`;
    }
    return `${Math.round(quantity.value)} ml`;
  }
  return `${Math.round(quantity.value)} un`;
}

function parseOptionalPositiveNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const parsed = Number(value.replace(',', '.').trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/**
 * Normaliza documentos de `market_price_cache` em AMBOS os formatos reais do Firestore:
 * 1) Formato plano `StoreOffer` (`mambo__<gtin>`, `stmarche__sku_<id>`, etc.);
 * 2) Formato aninhado das 4 redes (`doc.mambo`, `doc.paoDeAcucar`, `doc.stMarche`, `doc.naturalDaTerra`).
 * Retorna apenas ofertas estritamente disponíveis com preço positivo.
 */
export function parseMarketPriceCacheDocument(
  docId: string,
  data: Record<string, unknown>,
): MarketCacheOfferRecord[] {
  const results: MarketCacheOfferRecord[] = [];
  const docUpdatedAt =
    typeof data.updated_at === 'string'
      ? data.updated_at
      : typeof data.cached_at === 'string'
        ? data.cached_at
        : typeof data.fetchedAt === 'string'
          ? data.fetchedAt
          : null;
  const docProductTypeKey =
    typeof data.product_type_key === 'string' && data.product_type_key.trim().length > 0
      ? data.product_type_key.trim().toLowerCase()
      : null;
  const docEan =
    typeof data.ean === 'string'
      ? data.ean.replace(/\D/g, '').trim() || null
      : typeof data.gtin === 'string'
        ? data.gtin.replace(/\D/g, '').trim() || null
        : null;

  let handledNested = false;
  for (const { field, slug } of NESTED_RETAILER_KEYS) {
    const nested = data[field];
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue;
    handledNested = true;
    const entry = nested as Record<string, unknown>;
    const isAvailable =
      entry.available !== false &&
      entry.isAvailable !== false &&
      entry.disponivel !== false &&
      entry.indisponivel !== true;
    if (!isAvailable) continue;

    const effectivePrice =
      parseOptionalPositiveNumber(entry.effective_price) ??
      parseOptionalPositiveNumber(entry.price) ??
      parseOptionalPositiveNumber(entry.preco_atual) ??
      parseOptionalPositiveNumber(entry.preco_oferta);
    if (!effectivePrice) continue;

    const regularPriceRaw =
      parseOptionalPositiveNumber(entry.regular_price) ??
      parseOptionalPositiveNumber(entry.listPrice) ??
      parseOptionalPositiveNumber(entry.preco_de) ??
      effectivePrice;
    const regularPrice = regularPriceRaw >= effectivePrice ? regularPriceRaw : effectivePrice;
    const discountPercent =
      regularPrice > effectivePrice
        ? Math.max(0, Math.round(((regularPrice - effectivePrice) / regularPrice) * 100))
        : 0;

    const gtinRaw =
      typeof entry.ean === 'string'
        ? entry.ean
        : typeof entry.gtin === 'string'
          ? entry.gtin
          : docEan ?? '';
    const gtin = gtinRaw.replace(/\D/g, '').trim() || null;
    const sku =
      typeof entry.sku === 'string' && entry.sku.trim().length > 0
        ? entry.sku.trim()
        : typeof entry.sku === 'number'
          ? String(entry.sku)
          : null;
    const productId =
      typeof entry.product_id === 'string' && entry.product_id.trim().length > 0
        ? entry.product_id.trim()
        : null;
    const imageUrl =
      isCleanShowcaseImageUrl(entry.imageUrl) ?? isCleanShowcaseImageUrl(entry.image_url);
    const sourceUrl =
      typeof entry.productUrl === 'string'
        ? entry.productUrl
        : typeof entry.source_url === 'string'
          ? entry.source_url
          : null;

    results.push({
      id: `${docId}__${slug}`,
      rede: RETAILER_LABEL_BY_SLUG[slug] ?? slug,
      rede_slug: slug,
      gtin,
      sku,
      product_id: productId,
      product_type_key: docProductTypeKey,
      effective_price: roundCurrency(effectivePrice),
      regular_price: roundCurrency(regularPrice),
      discount_percent: discountPercent,
      available: true,
      unit:
        typeof entry.price_basis === 'string' && entry.price_basis.trim().toUpperCase() === 'PER_WEIGHT'
          ? 'kg'
          : typeof entry.unidade_medida === 'string'
            ? entry.unidade_medida
            : typeof entry.unit === 'string'
              ? entry.unit
              : null,
      source_url: sourceUrl,
      image_url: imageUrl,
      updated_at: docUpdatedAt,
    });
  }

  if (handledNested) {
    return results;
  }

  // Formato plano StoreOffer
  if (data.available === false) return [];
  const effectivePrice =
    parseOptionalPositiveNumber(data.effective_price) ??
    parseOptionalPositiveNumber(data.preco_oferta) ??
    parseOptionalPositiveNumber(data.price) ??
    parseOptionalPositiveNumber(data.preco);
  if (!effectivePrice) return [];

  const slug =
    normalizeRetailerSlug(data.rede_slug) ??
    normalizeRetailerSlug(data.rede) ??
    normalizeRetailerSlug(data.market) ??
    normalizeRetailerSlug(docId.split('__')[0]);
  if (!slug) return [];

  const regularPriceRaw =
    parseOptionalPositiveNumber(data.regular_price) ??
    parseOptionalPositiveNumber(data.preco_regular) ??
    parseOptionalPositiveNumber(data.list_price) ??
    effectivePrice;
  const regularPrice = regularPriceRaw >= effectivePrice ? regularPriceRaw : effectivePrice;
  const rawDiscount = Number(data.discount_percent ?? data.desconto_percent ?? 0);
  const discountPercent =
    Number.isFinite(rawDiscount) && rawDiscount > 0
      ? Math.round(rawDiscount)
      : regularPrice > effectivePrice
        ? Math.max(0, Math.round(((regularPrice - effectivePrice) / regularPrice) * 100))
        : 0;

  const gtin =
    typeof data.gtin === 'string'
      ? data.gtin.replace(/\D/g, '').trim() || null
      : typeof data.ean === 'string'
        ? data.ean.replace(/\D/g, '').trim() || null
        : null;
  const sku =
    typeof data.sku === 'string' && data.sku.trim().length > 0
      ? data.sku.trim()
      : typeof data.sku === 'number'
        ? String(data.sku)
        : null;
  const productId =
    typeof data.product_id === 'string' && data.product_id.trim().length > 0
      ? data.product_id.trim()
      : null;

  results.push({
    id: docId,
    rede: RETAILER_LABEL_BY_SLUG[slug] ?? slug,
    rede_slug: slug,
    gtin,
    sku,
    product_id: productId,
    product_type_key: docProductTypeKey,
    effective_price: roundCurrency(effectivePrice),
    regular_price: roundCurrency(regularPrice),
    discount_percent: discountPercent,
    available: true,
    unit:
      typeof data.price_basis === 'string' && data.price_basis.trim().toUpperCase() === 'PER_WEIGHT'
        ? 'kg'
        : typeof data.unit === 'string'
          ? data.unit
          : typeof data.unidade === 'string'
            ? data.unidade
            : null,
    source_url: typeof data.source_url === 'string' ? data.source_url : null,
    image_url: isCleanShowcaseImageUrl(data.image_url),
    updated_at: docUpdatedAt,
  });

  return results;
}

function mapFirestoreCatalogDoc(
  docId: string,
  data: Record<string, unknown>,
): SimilarityCatalogProduct {
  const str = (v: unknown): string | null =>
    typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
  return {
    id: docId,
    ean: str(data.ean) ?? str(data.gtin),
    gtin: str(data.gtin) ?? str(data.ean),
    sku: str(data.sku),
    nome: str(data.nome),
    descricao: str(data.descricao),
    descricao_original: str(data.descricao_original),
    clean_display_name: str(data.clean_display_name) ?? str(data.display_name) ?? str(data.nome_limpo),
    commercial_name: str(data.commercial_name),
    marca: str(data.marca) ?? str(data.brand),
    tamanho: str(data.tamanho) ?? str(data.peso_volume),
    imagem_url: str(data.imagem_url),
    image_url: str(data.image_url) ?? str(data.imagem_url) ?? str(data.foto_url) ?? str(data.thumbnail),
    product_type_key: str(data.product_type_key)?.toLowerCase() ?? null,
    categoria_macro: str(data.categoria_macro),
    subcategoria: str(data.subcategoria),
    produto_generico: str(data.produto_generico),
    onde_guardamos_efetivo: str(data.onde_guardamos_efetivo) ?? str(data.onde_guardamos),
    catalog_status: str(data.catalog_status),
    unidade_efetiva: str(data.unidade_efetiva),
    price_basis: str(data.price_basis),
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

export class FirestoreDiscoveryGraphStore implements DiscoveryGraphStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listActiveTaxonomyNodes(): Promise<DiscoveryTaxonomyNode[]> {
    const snap = await this.db.collection('product_taxonomy').get();
    const nodes: DiscoveryTaxonomyNode[] = [];
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      if (data.active === false) continue;
      const key = String(data.product_type_key || doc.id).trim().toLowerCase();
      if (!key || !isValidCanonicalProductTypeKey(key)) continue;
      const displayName =
        (typeof data.product_type_label === 'string' && data.product_type_label.trim()) ||
        (typeof data.produto_generico === 'string' && data.produto_generico.trim()) ||
        (typeof data.label === 'string' && data.label.trim()) ||
        key.split('__')[1]?.replace(/_/g, ' ') ||
        key;
      const category =
        (typeof data.categoria_macro === 'string' && data.categoria_macro.trim()) ||
        (typeof data.subcategoria === 'string' && data.subcategoria.trim()) ||
        'Outros';
      const subcategoria =
        typeof data.subcategoria === 'string' && data.subcategoria.trim().length > 0
          ? data.subcategoria.trim()
          : null;
      const storageLocation =
        typeof data.onde_guardamos_efetivo === 'string' && data.onde_guardamos_efetivo.trim().length > 0
          ? data.onde_guardamos_efetivo.trim()
          : typeof data.onde_guardamos === 'string' && data.onde_guardamos.trim().length > 0
            ? data.onde_guardamos.trim()
            : null;
      const functionalFamily =
        typeof data.functional_family === 'string' && data.functional_family.trim().length > 0
          ? data.functional_family.trim()
          : null;
      const produtoGenerico =
        typeof data.produto_generico === 'string' && data.produto_generico.trim().length > 0
          ? data.produto_generico.trim()
          : null;
      const searchAliases = Array.isArray(data.search_aliases)
        ? data.search_aliases
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())
        : [];

      const extractCleanStringList = (value: unknown): string[] =>
        Array.isArray(value)
          ? value
              .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
              .map((item) => item.trim())
          : [];
      const commercialRules =
        data.commercial_rules && typeof data.commercial_rules === 'object'
          ? (data.commercial_rules as Record<string, unknown>)
          : null;
      const negativeKeywords = Array.from(
        new Set([
          ...extractCleanStringList(data.negative_keywords),
          ...extractCleanStringList(commercialRules?.negative_keywords),
        ]),
      );
      const excludedTerms = Array.from(
        new Set([
          ...extractCleanStringList(data.excluded_terms),
          ...extractCleanStringList(commercialRules?.excluded_terms),
        ]),
      );

      const persistedFormClass = sanitizeCulinaryFormClass(data.culinary_form_class);
      const inferredFormClass =
        persistedFormClass ??
        inferPhysicalTaxonomySpecForNode({
          product_type_key: key,
          categoria_macro: category,
          subcategoria: subcategoria ?? undefined,
          produto_generico: produtoGenerico ?? displayName,
          product_type_label: displayName,
          onde_guardamos_efetivo: storageLocation ?? undefined,
        }).culinary_form_class;

      nodes.push({
        product_type_key: key,
        display_name: displayName,
        product_type_label: displayName,
        culinary_form_class: inferredFormClass,
        category,
        subcategoria,
        storage_location: storageLocation,
        functional_family: functionalFamily,
        produto_generico: produtoGenerico,
        search_aliases: searchAliases,
        ...(negativeKeywords.length > 0 ? { negative_keywords: negativeKeywords } : {}),
        ...(excludedTerms.length > 0 ? { excluded_terms: excludedTerms } : {}),
      });
    }
    return nodes.sort((a, b) => {
      const catCmp = a.category.localeCompare(b.category, 'pt-BR');
      if (catCmp !== 0) return catCmp;
      return a.display_name.localeCompare(b.display_name, 'pt-BR');
    });
  }

  async listEdgesByTaxonomyKeys(
    _productTypeKeys: ReadonlyArray<string>,
  ): Promise<ProductSimilarityEdgeDoc[]> {
    // Coleção `product_similarity_edges` aposentada e removida no Firestore (Fase A)
    return [];
  }

  async listInStockSkusByTaxonomyKeys(
    productTypeKeys: ReadonlyArray<string>,
    options?: { network?: SupportedRetailerSlug | null },
  ): Promise<StoreSkuIndexRawRecord[]> {
    const uniqueKeys = Array.from(
      new Set(productTypeKeys.map((k) => k.trim().toLowerCase()).filter(Boolean)),
    );
    if (uniqueKeys.length === 0) return [];

    const targetNetwork = options?.network ?? null;
    const col = this.db.collection('store_sku_index');
    const results: StoreSkuIndexRawRecord[] = [];
    const CONCURRENCY = 6;

    const parseSkuDoc = (
      docId: string,
      data: Record<string, unknown>,
      fallbackKey: string,
    ): StoreSkuIndexRawRecord | null => {
      if (data.in_stock !== true || data.available === false) return null;
      const slug =
        normalizeRetailerSlug(data.network) ??
        normalizeRetailerSlug(data.rede_slug) ??
        normalizeRetailerSlug(data.store) ??
        normalizeRetailerSlug(data.rede) ??
        normalizeRetailerSlug(data.market) ??
        normalizeRetailerSlug(docId.split('__')[0]);
      if (!slug) return null;
      if (targetNetwork && slug !== targetNetwork) return null;

      const mappedKey =
        typeof data.mapped_product_type_key === 'string' && data.mapped_product_type_key.trim()
          ? data.mapped_product_type_key.trim().toLowerCase()
          : fallbackKey;
      const storeSkuId =
        typeof data.store_sku_id === 'string' && data.store_sku_id.trim()
          ? data.store_sku_id.trim()
          : typeof data.store_sku_id === 'number'
            ? String(data.store_sku_id)
            : docId;
      const rawName =
        typeof data.store_product_name === 'string' && data.store_product_name.trim()
          ? data.store_product_name.trim()
          : typeof data.product_name === 'string' && data.product_name.trim()
            ? data.product_name.trim()
            : typeof data.display_name === 'string' && data.display_name.trim()
              ? data.display_name.trim()
              : typeof data.name === 'string' && data.name.trim()
                ? data.name.trim()
                : '';

      const rawPrice =
        parseOptionalPositiveNumber(data.price) ??
        parseOptionalPositiveNumber(data.effective_price) ??
        parseOptionalPositiveNumber(data.preco_oferta) ??
        parseOptionalPositiveNumber(data.preco);
      const regularPrice = parseOptionalPositiveNumber(data.regular_price);
      const promoPrice =
        parseOptionalPositiveNumber(data.promo_price) ??
        parseOptionalPositiveNumber(data.preco_oferta);
      const loyaltyPrice = parseOptionalPositiveNumber(data.loyalty_price);
      const imageUrl =
        typeof data.image_url === 'string' && data.image_url.trim()
          ? data.image_url.trim()
          : typeof data.imagem_url === 'string' && data.imagem_url.trim()
            ? data.imagem_url.trim()
            : null;

      return {
        id: docId,
        network: slug,
        store_sku_id: storeSkuId,
        product_id:
          typeof data.product_id === 'string' && data.product_id.trim()
            ? data.product_id.trim()
            : null,
        gtin:
          typeof data.gtin === 'string' && data.gtin.trim()
            ? data.gtin.trim()
            : typeof data.ean === 'string' && data.ean.trim()
              ? data.ean.trim()
              : null,
        store_product_name: rawName,
        brand: typeof data.brand === 'string' && data.brand.trim() ? data.brand.trim() : null,
        measurement_unit:
          typeof data.measurement_unit === 'string' && data.measurement_unit.trim()
            ? data.measurement_unit.trim()
            : null,
        unit_multiplier:
          typeof data.unit_multiplier === 'number' && Number.isFinite(data.unit_multiplier)
            ? data.unit_multiplier
            : null,
        price: rawPrice,
        regular_price: regularPrice,
        promo_price: promoPrice,
        loyalty_price: loyaltyPrice,
        in_stock: true,
        image_url: imageUrl,
        product_url:
          typeof data.product_url === 'string' && data.product_url.trim()
            ? data.product_url.trim()
            : null,
        mapped_product_type_key: mappedKey,
        category_rank:
          typeof data.category_rank === 'number' &&
          Number.isFinite(data.category_rank) &&
          data.category_rank >= 1
            ? Math.floor(data.category_rank)
            : null,
        last_seen_at:
          (data.last_seen_at as StoreSkuIndexRawRecord['last_seen_at']) ??
          (data.updated_at as StoreSkuIndexRawRecord['last_seen_at']) ??
          null,
        updated_at:
          (data.updated_at as StoreSkuIndexRawRecord['updated_at']) ??
          (data.last_seen_at as StoreSkuIndexRawRecord['updated_at']) ??
          null,
        contains_tags: Array.isArray(data.contains_tags)
          ? data.contains_tags.filter((t): t is string => typeof t === 'string')
          : null,
      };
    };

    const SKU_SELECT_FIELDS = [
      'network',
      'rede_slug',
      'store',
      'rede',
      'market',
      'store_sku_id',
      'product_id',
      'gtin',
      'ean',
      'store_product_name',
      'product_name',
      'display_name',
      'name',
      'brand',
      'measurement_unit',
      'unit_multiplier',
      'price',
      'effective_price',
      'preco_oferta',
      'preco',
      'regular_price',
      'promo_price',
      'loyalty_price',
      'in_stock',
      'available',
      'image_url',
      'imagem_url',
      'product_url',
      'mapped_product_type_key',
      'category_rank',
      'last_seen_at',
      'updated_at',
      'contains_tags',
    ] as const;

    const executeProjectedQuery = (
      query: FirebaseFirestore.Query,
    ): Promise<FirebaseFirestore.QuerySnapshot> => {
      const selectable = query as FirebaseFirestore.Query & {
        select?: (...fields: string[]) => FirebaseFirestore.Query;
      };
      if (typeof selectable.select === 'function') {
        return selectable.select(...SKU_SELECT_FIELDS).get();
      }
      return query.get();
    };

    const isMissingIndexError = (err: unknown): boolean => {
      const msg = err instanceof Error ? err.message : String(err);
      const errCode = (err as { code?: unknown } | null)?.code;
      return (
        errCode === 9 || /FAILED_PRECONDITION|requires an index|composite index/i.test(msg)
      );
    };

    const parseSnapshot = (
      snap: FirebaseFirestore.QuerySnapshot,
      fallbackKey: string,
    ): StoreSkuIndexRawRecord[] => {
      const keyDocs: StoreSkuIndexRawRecord[] = [];
      for (const doc of snap.docs) {
        const parsed = parseSkuDoc(doc.id, (doc.data() as Record<string, unknown>) ?? {}, fallbackKey);
        if (parsed) keyDocs.push(parsed);
      }
      return keyDocs;
    };

    const queryKey = async (key: string): Promise<StoreSkuIndexRawRecord[]> => {
      if (targetNetwork) {
        try {
          const snap = await executeProjectedQuery(
            col
              .where('mapped_product_type_key', '==', key)
              .where('network', '==', targetNetwork)
              .where('in_stock', '==', true),
          );
          return parseSnapshot(snap, key);
        } catch (err) {
          if (!isMissingIndexError(err)) throw err;
          if (!loggedMissingNetworkCompositeIndexWarning) {
            loggedMissingNetworkCompositeIndexWarning = true;
            console.warn(
              '[discoveryGraphService] Índice composto (mapped_product_type_key, network, in_stock) ausente em store_sku_index; usando fallback determinístico para (mapped_product_type_key, in_stock) + filtro de rede em memória.',
            );
          }
        }
      }

      try {
        const snap = await executeProjectedQuery(
          col.where('mapped_product_type_key', '==', key).where('in_stock', '==', true),
        );
        return parseSnapshot(snap, key);
      } catch (err) {
        if (!isMissingIndexError(err)) throw err;

        if (!loggedMissingCompositeIndexWarning) {
          loggedMissingCompositeIndexWarning = true;
          console.warn(
            '[discoveryGraphService] Índice composto (mapped_product_type_key, in_stock) ausente em store_sku_index; usando fallback determinístico single-field + filtro em memória.',
          );
        }
        const fallbackSnap = await executeProjectedQuery(
          col.where('mapped_product_type_key', '==', key),
        );
        return parseSnapshot(fallbackSnap, key);
      }
    };

    for (let i = 0; i < uniqueKeys.length; i += CONCURRENCY) {
      const batch = uniqueKeys.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(batch.map((k) => queryKey(k)));
      for (const list of batchResults) {
        results.push(...list);
      }
    }

    return results;
  }

  async listDiscoveryCatalogBoosts(
    canonicalInterestIds: ReadonlyArray<string>,
  ): Promise<Map<string, DiscoveryCatalogBoostSignal[]>> {
    const uniqueIds = Array.from(
      new Set(canonicalInterestIds.map((id) => id.trim().toLowerCase()).filter(Boolean)),
    ).sort();
    const out = new Map<string, DiscoveryCatalogBoostSignal[]>();
    if (uniqueIds.length === 0) return out;

    const nowMs = Date.now();
    const missingIds: string[] = [];
    for (const id of uniqueIds) {
      const cached = discoveryCatalogBoostCache.get(id);
      if (cached && nowMs < cached.expiresAtMs) {
        out.set(id, cached.signals);
      } else {
        missingIds.push(id);
      }
    }

    if (missingIds.length === 0) return out;

    const flightKey = missingIds.join(',');
    let fetchPromise = inFlightDiscoveryCatalogBoostPromises.get(flightKey);
    if (!fetchPromise) {
      fetchPromise = (async () => {
        const fetched = new Map<string, DiscoveryCatalogBoostSignal[]>();
        const refs = missingIds.map((id) => this.db.collection('discovery_catalog').doc(id));
        const snaps = await this.db.getAll(...refs).catch(() => []);
        const snapById = new Map(snaps.map((s) => [s.id.toLowerCase(), s]));

        for (const id of missingIds) {
          const snap = snapById.get(id);
          const signals: DiscoveryCatalogBoostSignal[] = [];
          if (snap?.exists) {
            const docData = (snap.data() as Record<string, unknown> | undefined) ?? {};
            const rawItems = Array.isArray(docData.items) ? docData.items : [];
            for (const rawItem of rawItems) {
              if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
              const rec = rawItem as Record<string, unknown>;
              const rawEan =
                typeof rec.sponsor_sku_gtin === 'string' && rec.sponsor_sku_gtin.trim()
                  ? rec.sponsor_sku_gtin
                  : typeof rec.ean === 'string' && rec.ean.trim()
                    ? rec.ean
                    : null;
              const ean = extractValidIndustrializedGtin(rawEan);
              const productId =
                typeof rec.product_id === 'string' && rec.product_id.trim()
                  ? rec.product_id.trim()
                  : null;
              const productTypeKey =
                typeof rec.product_type_key === 'string' && rec.product_type_key.trim()
                  ? rec.product_type_key.trim().toLowerCase()
                  : null;
              if (!ean && !productId && !productTypeKey) continue;

              const validUntilMs = parseSafeTimestampMs(rec.valid_until);
              const isSponsoredActive =
                rec.is_sponsored === true && (validUntilMs === 0 || validUntilMs >= nowMs);
              const rawBoost =
                typeof rec.boost_weight === 'number' && Number.isFinite(rec.boost_weight)
                  ? Math.max(0, Math.min(5, rec.boost_weight))
                  : 1;

              signals.push({
                canonical_interest_id: id,
                product_type_key: productTypeKey,
                ean,
                product_id: productId,
                display_name:
                  typeof rec.display_name === 'string' && rec.display_name.trim()
                    ? rec.display_name.trim()
                    : null,
                reason:
                  typeof rec.reason === 'string' && rec.reason.trim() ? rec.reason.trim() : null,
                editorial_badge:
                  typeof rec.editorial_badge === 'string' && rec.editorial_badge.trim()
                    ? rec.editorial_badge.trim()
                    : null,
                is_sponsored: isSponsoredActive,
                boost_weight: rawBoost,
              });
            }
          }
          discoveryCatalogBoostCache.set(id, {
            expiresAtMs: nowMs + TAXONOMY_DISCOVERY_CACHE_TTL_MS,
            signals,
          });
          fetched.set(id, signals);
        }
        return fetched;
      })();

      inFlightDiscoveryCatalogBoostPromises.set(flightKey, fetchPromise);
    }

    try {
      const fetched = await fetchPromise;
      for (const [id, signals] of fetched.entries()) {
        out.set(id, signals);
      }
    } finally {
      if (inFlightDiscoveryCatalogBoostPromises.get(flightKey) === fetchPromise) {
        inFlightDiscoveryCatalogBoostPromises.delete(flightKey);
      }
    }

    return out;
  }

  async getCatalogProductsByIds(
    productIds: ReadonlyArray<string>,
  ): Promise<Map<string, SimilarityCatalogProduct>> {
    const map = new Map<string, SimilarityCatalogProduct>();
    const unique = Array.from(new Set(productIds.filter(Boolean)));
    if (unique.length === 0) return map;

    const refs = unique.map((id) => this.db.collection('global_products_catalog').doc(id));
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

  async listCatalogProductsByTaxonomyKeys(
    productTypeKeys: ReadonlyArray<string>,
  ): Promise<SimilarityCatalogProduct[]> {
    const uniqueKeys = Array.from(
      new Set(productTypeKeys.map((k) => k.trim().toLowerCase()).filter(Boolean)),
    );
    if (uniqueKeys.length === 0) return [];

    const col = this.db.collection('global_products_catalog');
    const results: SimilarityCatalogProduct[] = [];
    const CHUNK_SIZE = 20;
    for (let i = 0; i < uniqueKeys.length; i += CHUNK_SIZE) {
      const chunk = uniqueKeys.slice(i, i + CHUNK_SIZE);
      const snap = await col.where('product_type_key', 'in', chunk).get();
      for (const doc of snap.docs) {
        const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
        if (data.active === false) continue;
        const status = typeof data.status === 'string' ? data.status.trim().toLowerCase() : '';
        if (status === 'archived' || status === 'inactive' || status === 'deleted') continue;
        results.push(mapFirestoreCatalogDoc(doc.id, data));
      }
    }
    return results;
  }

  async listMarketOffers(params?: {
    store?: SupportedRetailerSlug | null;
    productTypeKeys?: ReadonlyArray<string>;
    gtins?: ReadonlyArray<string>;
  }): Promise<MarketCacheOfferRecord[]> {
    // Redirecionado de `market_price_cache` (aposentada) para `store_sku_index` (Fase A)
    const col = this.db.collection('store_sku_index');
    const results = new Map<string, MarketCacheOfferRecord>();
    const targetStore = params?.store ?? null;

    const OFFER_SELECT_FIELDS = [
      'network',
      'store_sku_id',
      'product_id',
      'gtin',
      'brand',
      'store_product_name',
      'mapped_product_type_key',
      'price',
      'regular_price',
      'promo_price',
      'loyalty_price',
      'in_stock',
      'image_url',
      'product_url',
      'measurement_unit',
      'unit_multiplier',
      'updated_at',
    ] as const;

    const addParsedFromSnap = (docs: FirebaseFirestore.QueryDocumentSnapshot[]): void => {
      for (const doc of docs) {
        const raw = (doc.data() as Record<string, unknown> | undefined) ?? {};
        const adapted: Record<string, unknown> = {
          ...raw,
          rede_slug: raw.network,
          rede: raw.network,
          sku: raw.store_sku_id,
          product_type_key: raw.mapped_product_type_key,
          effective_price: raw.price,
          regular_price: raw.regular_price ?? raw.price,
          promo_price: raw.promo_price ?? null,
          loyalty_price: raw.loyalty_price ?? null,
          available: raw.in_stock,
          source_url: raw.product_url,
          product_name: raw.store_product_name,
        };
        const parsedList = parseMarketPriceCacheDocument(doc.id, adapted);
        for (const offer of parsedList) {
          if (!offer.available || offer.effective_price <= 0) continue;
          if (targetStore && offer.rede_slug !== targetStore) continue;
          results.set(offer.id, offer);
        }
      }
    };

    const uniqueKeys = Array.from(
      new Set((params?.productTypeKeys ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean)),
    );
    const uniqueGtins = Array.from(
      new Set(
        (params?.gtins ?? [])
          .map((g) => g.replace(/\D/g, '').trim())
          .filter((g) => g.length >= 8 && g.length <= 14),
      ),
    );

    // 1) Consulta seletiva por taxonomia (+ rede quando informada) usando índices compostos
    if (uniqueKeys.length > 0) {
      for (let i = 0; i < uniqueKeys.length; i += 20) {
        const chunk = uniqueKeys.slice(i, i + 20);
        let q: FirebaseFirestore.Query = col.where('mapped_product_type_key', 'in', chunk);
        if (targetStore) {
          q = q.where('network', '==', targetStore);
        }
        const snap = await q
          .where('in_stock', '==', true)
          .select(...OFFER_SELECT_FIELDS)
          .get()
          .catch(() =>
            q
              .select(...OFFER_SELECT_FIELDS)
              .get()
              .catch(() => null),
          );
        if (snap) addParsedFromSnap(snap.docs);
      }
    }

    // 2) Consulta seletiva por GTIN (+ rede quando informada)
    if (uniqueGtins.length > 0) {
      for (let i = 0; i < uniqueGtins.length; i += 20) {
        const chunk = uniqueGtins.slice(i, i + 20);
        let q: FirebaseFirestore.Query = col.where('gtin', 'in', chunk);
        if (targetStore) {
          q = q.where('network', '==', targetStore);
        }
        const snap = await q
          .select(...OFFER_SELECT_FIELDS)
          .get()
          .catch(() => null);
        if (snap) addParsedFromSnap(snap.docs);
      }
    }

    if (uniqueKeys.length > 0 || uniqueGtins.length > 0) {
      return Array.from(results.values());
    }

    // 3) Fallback restrito por loja (apenas quando nenhum filtro de taxonomia/GTIN foi passado):
    //    aplica `in_stock == true`, projeção enxuta, teto reduzido (500) e cache de 10 min.
    if (targetStore) {
      const nowMs = Date.now();
      const cached = marketOffersStoreCache.get(targetStore);
      if (cached && nowMs < cached.expiresAtMs) {
        return cached.offers;
      }
      const snap = await col
        .where('network', '==', targetStore)
        .where('in_stock', '==', true)
        .select(...OFFER_SELECT_FIELDS)
        .limit(500)
        .get()
        .catch(() =>
          col
            .where('network', '==', targetStore)
            .select(...OFFER_SELECT_FIELDS)
            .limit(500)
            .get()
            .catch(() => null),
        );
      if (snap) addParsedFromSnap(snap.docs);
      const out = Array.from(results.values());
      marketOffersStoreCache.set(targetStore, {
        expiresAtMs: nowMs + MARKET_OFFERS_STORE_CACHE_TTL_MS,
        offers: out,
      });
      return out;
    }

    return Array.from(results.values());
  }

  async getUserDiscoveryProfileContext(uid: string): Promise<UserDiscoveryProfileContext> {
    const safeUid = uid.trim();
    if (!safeUid) {
      return { uid: '', brand_price_preference: null, history_skus: [] };
    }

    const userRef = this.db.collection('users').doc(safeUid);
    const [householdSnap, expandedSnap, prefsSnap] = await Promise.all([
      userRef.collection('household_profile').doc('current').get().catch(() => null),
      userRef.collection('itens_expandidos').limit(1500).get().catch(() => null),
      userRef.collection('preferencias_itens').limit(500).get().catch(() => null),
    ]);

    let brandPricePreference: string | null = null;
    let householdRestrictions: HouseholdDiscoveryRestrictions | undefined;
    if (householdSnap?.exists) {
      const data = (householdSnap.data() as Record<string, unknown> | undefined) ?? {};
      const summary = (data.summary as Record<string, unknown> | undefined) ?? {};
      const answers = (data.answers as Record<string, unknown> | undefined) ?? {};
      const rawPref =
        summary.brand_price_preference ??
        data.brand_price_preference ??
        answers.perfilMarcaPreco ??
        data.perfilMarcaPreco;
      if (typeof rawPref === 'string' && rawPref.trim().length > 0) {
        brandPricePreference = rawPref.trim();
      }
      householdRestrictions = extractHouseholdDiscoveryRestrictions(data);
    }

    const historyByKey = new Map<string, UserHistorySkuRecord>();
    const addHistoryRecord = (rec: UserHistorySkuRecord): void => {
      const idPart = rec.product_id?.trim() || '';
      const eanPart = rec.ean?.replace(/\D/g, '').trim() || '';
      const dedupKey = idPart || eanPart;
      if (!dedupKey) return;
      const existing = historyByKey.get(dedupKey);
      if (existing) {
        existing.purchase_count = (existing.purchase_count ?? 1) + (rec.purchase_count ?? 1);
        if (rec.is_favorite) existing.is_favorite = true;
        if (!existing.product_type_key && rec.product_type_key) {
          existing.product_type_key = rec.product_type_key;
        }
        if (!existing.ean && eanPart) existing.ean = eanPart;
        if (!existing.product_id && idPart) existing.product_id = idPart;
        return;
      }
      historyByKey.set(dedupKey, {
        product_id: idPart || null,
        ean: eanPart || null,
        product_type_key: rec.product_type_key ? rec.product_type_key.trim().toLowerCase() : null,
        display_name: rec.display_name ?? null,
        is_favorite: Boolean(rec.is_favorite),
        purchase_count: rec.purchase_count ?? 1,
      });
    };

    if (expandedSnap && !expandedSnap.empty) {
      for (const doc of expandedSnap.docs) {
        const d = (doc.data() as Record<string, unknown> | undefined) ?? {};
        const eanRaw =
          typeof d.ean === 'string'
            ? d.ean
            : typeof d.gtin === 'string'
              ? d.gtin
              : typeof d.codigo_barras === 'string'
                ? d.codigo_barras
                : '';
        const ean = eanRaw.replace(/\D/g, '').trim() || null;
        const productId =
          typeof d.global_product_id === 'string' && d.global_product_id.trim()
            ? d.global_product_id.trim()
            : typeof d.product_id === 'string' && d.product_id.trim()
              ? d.product_id.trim()
              : ean;
        const productTypeKey =
          typeof d.product_type_key === 'string' && d.product_type_key.trim()
            ? d.product_type_key.trim().toLowerCase()
            : null;
        const displayName =
          typeof d.clean_display_name === 'string'
            ? d.clean_display_name
            : typeof d.descricao === 'string'
              ? d.descricao
              : null;
        addHistoryRecord({
          product_id: productId,
          ean,
          product_type_key: productTypeKey,
          display_name: displayName,
          purchase_count: 1,
        });
      }
    }

    if (prefsSnap && !prefsSnap.empty) {
      for (const doc of prefsSnap.docs) {
        const d = (doc.data() as Record<string, unknown> | undefined) ?? {};
        const eanRaw =
          typeof d.preferred_ean === 'string'
            ? d.preferred_ean
            : typeof d.ean === 'string'
              ? d.ean
              : typeof d.gtin === 'string'
                ? d.gtin
                : '';
        const ean = eanRaw.replace(/\D/g, '').trim() || null;
        const productId =
          typeof d.preferred_product_id === 'string' && d.preferred_product_id.trim()
            ? d.preferred_product_id.trim()
            : typeof d.product_id === 'string' && d.product_id.trim()
              ? d.product_id.trim()
              : ean;
        const productTypeKey =
          typeof d.product_type_key === 'string' && d.product_type_key.trim()
            ? d.product_type_key.trim().toLowerCase()
            : isValidCanonicalProductTypeKey(doc.id)
              ? doc.id.trim().toLowerCase()
              : null;
        if (productId || ean) {
          addHistoryRecord({
            product_id: productId,
            ean,
            product_type_key: productTypeKey,
            display_name: typeof d.preferred_name === 'string' ? d.preferred_name : null,
            is_favorite: true,
            purchase_count: 1,
          });
        }
      }
    }

    return {
      uid: safeUid,
      brand_price_preference: brandPricePreference,
      history_skus: Array.from(historyByKey.values()),
      ...(householdRestrictions ? { household_restrictions: householdRestrictions } : {}),
    };
  }
}

export class InMemoryDiscoveryGraphStore implements DiscoveryGraphStore {
  public taxonomyNodes: DiscoveryTaxonomyNode[] = [];
  public edges: ProductSimilarityEdgeDoc[] = [];
  public catalog = new Map<string, SimilarityCatalogProduct>();
  public offers: MarketCacheOfferRecord[] = [];
  public storeSkus: StoreSkuIndexRawRecord[] | null = null;
  public discoveryCatalogBoosts: DiscoveryCatalogBoostSignal[] = [];
  public userContexts = new Map<string, UserDiscoveryProfileContext>();
  public listInStockSkusByTaxonomyKeys?: (
    productTypeKeys: ReadonlyArray<string>,
    options?: { network?: SupportedRetailerSlug | null },
  ) => Promise<StoreSkuIndexRawRecord[]>;

  constructor(initial?: {
    taxonomyNodes?: ReadonlyArray<DiscoveryTaxonomyNode>;
    edges?: ReadonlyArray<ProductSimilarityEdgeDoc>;
    catalog?: ReadonlyArray<SimilarityCatalogProduct>;
    offers?: ReadonlyArray<MarketCacheOfferRecord>;
    storeSkus?: ReadonlyArray<StoreSkuIndexRawRecord>;
    discoveryCatalogBoosts?: ReadonlyArray<DiscoveryCatalogBoostSignal>;
    userContexts?: ReadonlyArray<UserDiscoveryProfileContext>;
  }) {
    for (const node of initial?.taxonomyNodes ?? []) {
      this.taxonomyNodes.push(structuredClone(node));
    }
    for (const edge of initial?.edges ?? []) {
      this.edges.push(structuredClone(edge));
    }
    for (const prod of initial?.catalog ?? []) {
      this.catalog.set(prod.id, structuredClone(prod));
    }
    for (const offer of initial?.offers ?? []) {
      this.offers.push(structuredClone(offer));
    }
    for (const boost of initial?.discoveryCatalogBoosts ?? []) {
      this.discoveryCatalogBoosts.push(structuredClone(boost));
    }
    if (initial?.storeSkus) {
      this.storeSkus = initial.storeSkus.map((s) => structuredClone(s));
      this.listInStockSkusByTaxonomyKeys = async (
        productTypeKeys: ReadonlyArray<string>,
        options?: { network?: SupportedRetailerSlug | null },
      ) => {
        const keySet = new Set(productTypeKeys.map((k) => k.trim().toLowerCase()).filter(Boolean));
        const targetNet = options?.network ?? null;
        return (this.storeSkus ?? [])
          .filter(
            (sku) =>
              sku.in_stock === true &&
              (!targetNet || normalizeRetailerSlug(sku.network) === targetNet) &&
              keySet.has(sku.mapped_product_type_key.trim().toLowerCase()),
          )
          .map((sku) => structuredClone(sku));
      };
    }
    for (const ctx of initial?.userContexts ?? []) {
      this.userContexts.set(ctx.uid, structuredClone(ctx));
    }
  }

  async listDiscoveryCatalogBoosts(
    canonicalInterestIds: ReadonlyArray<string>,
  ): Promise<Map<string, DiscoveryCatalogBoostSignal[]>> {
    const idSet = new Set(canonicalInterestIds.map((id) => id.trim().toLowerCase()).filter(Boolean));
    const out = new Map<string, DiscoveryCatalogBoostSignal[]>();
    for (const id of idSet) {
      out.set(id, []);
    }
    for (const boost of this.discoveryCatalogBoosts) {
      const id = boost.canonical_interest_id.trim().toLowerCase();
      if (!idSet.has(id)) continue;
      out.get(id)?.push(structuredClone(boost));
    }
    return out;
  }

  async listActiveTaxonomyNodes(): Promise<DiscoveryTaxonomyNode[]> {
    return this.taxonomyNodes
      .map((n) => structuredClone(n))
      .sort((a, b) => {
        const catCmp = a.category.localeCompare(b.category, 'pt-BR');
        if (catCmp !== 0) return catCmp;
        return a.display_name.localeCompare(b.display_name, 'pt-BR');
      });
  }

  async listEdgesByTaxonomyKeys(
    productTypeKeys: ReadonlyArray<string>,
  ): Promise<ProductSimilarityEdgeDoc[]> {
    const keySet = new Set(productTypeKeys.map((k) => k.trim().toLowerCase()));
    return this.edges
      .filter((e) => keySet.has(e.product_type_key.trim().toLowerCase()))
      .map((e) => structuredClone(e));
  }

  async getCatalogProductsByIds(
    productIds: ReadonlyArray<string>,
  ): Promise<Map<string, SimilarityCatalogProduct>> {
    const out = new Map<string, SimilarityCatalogProduct>();
    for (const id of productIds) {
      const found = this.catalog.get(id);
      if (found) out.set(id, structuredClone(found));
    }
    return out;
  }

  async listCatalogProductsByTaxonomyKeys(
    productTypeKeys: ReadonlyArray<string>,
  ): Promise<SimilarityCatalogProduct[]> {
    const keySet = new Set(productTypeKeys.map((k) => k.trim().toLowerCase()).filter(Boolean));
    const out: SimilarityCatalogProduct[] = [];
    for (const prod of this.catalog.values()) {
      const key = (prod.product_type_key ?? '').trim().toLowerCase();
      if (key && keySet.has(key)) {
        out.push(structuredClone(prod));
      }
    }
    return out;
  }

  async listMarketOffers(params?: {
    store?: SupportedRetailerSlug | null;
    productTypeKeys?: ReadonlyArray<string>;
    gtins?: ReadonlyArray<string>;
  }): Promise<MarketCacheOfferRecord[]> {
    const store = params?.store ?? null;
    const keySet =
      params?.productTypeKeys && params.productTypeKeys.length > 0
        ? new Set(params.productTypeKeys.map((k) => k.trim().toLowerCase()))
        : null;
    const gtinSet =
      params?.gtins && params.gtins.length > 0
        ? new Set(params.gtins.map((g) => g.replace(/\D/g, '').trim()))
        : null;

    return this.offers
      .filter((o) => {
        if (!o.available || o.effective_price <= 0) return false;
        if (store && o.rede_slug !== store) return false;
        if (!store && (keySet || gtinSet)) {
          const matchesKey = Boolean(o.product_type_key && keySet?.has(o.product_type_key));
          const offerGtin = o.gtin?.replace(/\D/g, '').trim() || '';
          const matchesGtin = Boolean(offerGtin && gtinSet?.has(offerGtin));
          return matchesKey || matchesGtin;
        }
        return true;
      })
      .map((o) => structuredClone(o));
  }

  async getUserDiscoveryProfileContext(uid: string): Promise<UserDiscoveryProfileContext> {
    const found = this.userContexts.get(uid);
    if (found) return structuredClone(found);
    return { uid, brand_price_preference: null, history_skus: [] };
  }
}

interface OfferIndex {
  byGtin: Map<string, MarketCacheOfferRecord[]>;
  byProductId: Map<string, MarketCacheOfferRecord[]>;
  bySku: Map<string, MarketCacheOfferRecord[]>;
}

function buildOfferIndex(offers: ReadonlyArray<MarketCacheOfferRecord>): OfferIndex {
  const byGtin = new Map<string, MarketCacheOfferRecord[]>();
  const byProductId = new Map<string, MarketCacheOfferRecord[]>();
  const bySku = new Map<string, MarketCacheOfferRecord[]>();

  const pushTo = (map: Map<string, MarketCacheOfferRecord[]>, key: string, item: MarketCacheOfferRecord) => {
    const arr = map.get(key);
    if (arr) arr.push(item);
    else map.set(key, [item]);
  };

  for (const offer of offers) {
    if (!offer.available || offer.effective_price <= 0) continue;
    const gtin = offer.gtin?.replace(/\D/g, '').trim();
    if (gtin && gtin.length >= 8) pushTo(byGtin, gtin, offer);
    if (offer.product_id && offer.product_id.trim()) pushTo(byProductId, offer.product_id.trim(), offer);
    if (offer.sku && offer.sku.trim()) pushTo(bySku, offer.sku.trim(), offer);
  }

  return { byGtin, byProductId, bySku };
}

function findMatchingOffersForProduct(
  product: SimilarityCatalogProduct,
  index: OfferIndex,
  restrictStore?: SupportedRetailerSlug | null,
): MarketCacheOfferRecord[] {
  const ean = resolveProductEan(product);
  const sku = resolveProductSku(product);
  const matched = new Map<string, MarketCacheOfferRecord>();

  const collect = (list: ReadonlyArray<MarketCacheOfferRecord> | undefined) => {
    if (!list) return;
    for (const offer of list) {
      if (restrictStore && offer.rede_slug !== restrictStore) continue;
      matched.set(offer.id, offer);
    }
  };

  if (ean) collect(index.byGtin.get(ean));
  collect(index.byProductId.get(product.id));
  if (sku) {
    const skuCandidates = index.bySku.get(sku) ?? [];
    for (const offer of skuCandidates) {
      if (restrictStore && offer.rede_slug !== restrictStore) continue;
      // Para SKU sem EAN, evita colisão entre redes diferentes caso product.id indique outra rede
      const productRetailer = normalizeRetailerSlug(product.id);
      if (productRetailer && productRetailer !== offer.rede_slug) continue;
      matched.set(offer.id, offer);
    }
  }

  return Array.from(matched.values());
}

function buildEnrichedOffersByNetwork(
  rawOffers: ReadonlyArray<MarketCacheOfferRecord>,
  quantity: NormalizedQuantity | null,
  docSoldByWeight = false,
): EnrichedMarketOffer[] {
  const byNetwork = new Map<SupportedRetailerSlug, EnrichedMarketOffer>();
  for (const offer of rawOffers) {
    const slug = normalizeRetailerSlug(offer.rede_slug);
    if (!slug) continue;
    const offerSoldByWeight = docSoldByWeight || isKgUnitString(offer.unit);
    const unitCalc = offerSoldByWeight
      ? { unit_price: roundCurrency(offer.effective_price), unit_price_label: 'R$/kg' as const }
      : computeUnitPrice(offer.effective_price, quantity);
    const enriched: EnrichedMarketOffer = {
      rede: RETAILER_LABEL_BY_SLUG[slug] ?? slug,
      rede_slug: slug,
      effective_price: offer.effective_price,
      regular_price: offer.regular_price,
      discount_percent: offer.discount_percent,
      unit_price: unitCalc?.unit_price ?? null,
      unit_price_label: unitCalc?.unit_price_label ?? null,
      source_url: offer.source_url,
      updated_at: offer.updated_at,
    };
    const existing = byNetwork.get(slug);
    if (!existing || enriched.effective_price < existing.effective_price) {
      byNetwork.set(slug, enriched);
    }
  }
  return Array.from(byNetwork.values()).sort((a, b) => a.effective_price - b.effective_price);
}

const INTEREST_CONNECTOR_WORDS = new Set([
  'e',
  'de',
  'da',
  'do',
  'das',
  'dos',
  'com',
  'para',
  'por',
  'em',
]);

function normalizeInterestCompactKey(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[&+/|,_-]+/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0 && !INTEREST_CONNECTOR_WORDS.has(w))
    .join('_');
}

function tokenizeInterestSingular(raw: string): string[] {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[&+/|,_-]+/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !INTEREST_CONNECTOR_WORDS.has(w))
    .map((w) => singularizePtWord(w));
}

function matchConceptualInterestRule(rawInterest: string): ConceptualInterestRule | null {
  const trimmed = rawInterest.trim();
  if (!trimmed) return null;

  const rawNorm = normalizeToken(trimmed);
  const compactNorm = normalizeInterestCompactKey(trimmed);
  const singularTokens = tokenizeInterestSingular(trimmed);
  const singularKey = singularTokens.join('_');

  const candidateKeys = new Set(
    [rawNorm, compactNorm, singularKey].filter((k) => k.length > 0),
  );

  // Estágio 1: Match determinístico direto por slug canônico, rótulo legível ou alias
  for (const rule of CONCEPTUAL_INTEREST_RULES) {
    const ruleVariants = [rule.canonical_id, rule.label, ...rule.aliases];
    for (const variant of ruleVariants) {
      const vRaw = normalizeToken(variant);
      const vCompact = normalizeInterestCompactKey(variant);
      const vSingular = tokenizeInterestSingular(variant).join('_');
      if (
        (vRaw && candidateKeys.has(vRaw)) ||
        (vCompact && candidateKeys.has(vCompact)) ||
        (vSingular && candidateKeys.has(vSingular))
      ) {
        return rule;
      }
    }
  }

  // Estágio 2: Sobreposição conceitual de tokens significativos (ex.: "Carnes Nobres e Churrasco", "Queijos Importados")
  if (singularTokens.length === 0) return null;
  const inputSet = new Set(singularTokens);

  let bestRule: ConceptualInterestRule | null = null;
  let bestScore = 0;
  let secondBestScore = 0;

  for (const rule of CONCEPTUAL_INTEREST_RULES) {
    const primaryTokens = new Set([
      ...tokenizeInterestSingular(rule.canonical_id),
      ...tokenizeInterestSingular(rule.label),
    ]);
    const aliasTokens = new Set(rule.aliases.flatMap((a) => tokenizeInterestSingular(a)));

    let matchedPrimary = 0;
    let matchedAliasOnly = 0;
    for (const token of inputSet) {
      if (primaryTokens.has(token)) {
        matchedPrimary += 1;
      } else if (aliasTokens.has(token)) {
        matchedAliasOnly += 1;
      }
    }

    const totalMatched = matchedPrimary + matchedAliasOnly;
    if (totalMatched === 0) continue;

    // Pontuação prioriza cobertura do input e fidelidade aos tokens principais da regra
    const inputCoverage = totalMatched / inputSet.size;
    const primaryCoverage = primaryTokens.size > 0 ? matchedPrimary / primaryTokens.size : 0;
    const score =
      inputCoverage * 0.6 +
      (matchedPrimary / inputSet.size) * 0.25 +
      primaryCoverage * 0.15;

    if (score > bestScore) {
      secondBestScore = bestScore;
      bestScore = score;
      bestRule = rule;
    } else if (score > secondBestScore) {
      secondBestScore = score;
    }
  }

  // Aceita apenas vencedor claro com cobertura mínima de 50% dos tokens do interesse
  if (bestRule && bestScore >= 0.45 && bestScore - secondBestScore >= 0.05) {
    return bestRule;
  }

  return null;
}

/**
 * Normaliza determinísticamente qualquer interesse (slug canônico ou rótulo legível do app/console,
 * ex.: "Gourmet & Queijos" -> `queijos_frios`, "Churrasco & Carnes" -> `churrasco_cortes`,
 * "Saudável & Fitness" -> `fitness_proteinas`) para o seu ID canônico.
 */
export function normalizeCanonicalInterestId(rawInterest: string): string {
  const trimmed = rawInterest.trim();
  if (!trimmed) return '';
  if (isValidCanonicalProductTypeKey(trimmed.toLowerCase())) {
    return trimmed.toLowerCase();
  }
  const matched = matchConceptualInterestRule(trimmed);
  if (matched) return matched.canonical_id;
  return normalizeInterestCompactKey(trimmed) || normalizeToken(trimmed) || trimmed.toLowerCase();
}

/**
 * Mapeia um interesse do usuário (slug canônico, rótulo legível do app/console, alias curto ou
 * chave direta de taxonomia) para os nós ativos de `product_taxonomy` correspondentes.
 */
export function resolveInterestTaxonomyMapping(
  rawInterest: string,
  activeTaxonomyNodes: ReadonlyArray<DiscoveryTaxonomyNode>,
): {
  interest_id: string;
  canonical_interest_id: string;
  label: string;
  taxonomy_keys: string[];
} {
  const trimmed = rawInterest.trim();
  const normalized = normalizeToken(trimmed);
  const compactNorm = normalizeInterestCompactKey(trimmed);
  const activeKeySet = new Set(activeTaxonomyNodes.map((n) => n.product_type_key));

  // 1) Se o cliente passou diretamente uma `product_type_key` ativa
  if (activeKeySet.has(trimmed.toLowerCase())) {
    const node = activeTaxonomyNodes.find((n) => n.product_type_key === trimmed.toLowerCase())!;
    return {
      interest_id: trimmed,
      canonical_interest_id: node.product_type_key,
      label: node.display_name,
      taxonomy_keys: [node.product_type_key],
    };
  }

  // 2) Match conceitual determinístico contra regras canônicas, rótulos legíveis e aliases
  const matchedRule = matchConceptualInterestRule(trimmed);

  if (matchedRule) {
    const excludedKeys = new Set(matchedRule.exclude_keys ?? []);
    const excludedPrefixes = matchedRule.exclude_prefixes ?? [];
    const selectedKeys = new Set<string>();

    for (const explicitKey of matchedRule.taxonomy_keys) {
      if (activeKeySet.has(explicitKey) && !excludedKeys.has(explicitKey)) {
        selectedKeys.add(explicitKey);
      }
    }

    for (const node of activeTaxonomyNodes) {
      const key = node.product_type_key;
      if (excludedKeys.has(key)) continue;
      if (excludedPrefixes.some((p) => key.startsWith(p))) continue;
      if (matchedRule.taxonomy_prefixes.some((p) => key.startsWith(p))) {
        selectedKeys.add(key);
      }
    }

    return {
      interest_id: trimmed,
      canonical_interest_id: matchedRule.canonical_id,
      label: matchedRule.label,
      taxonomy_keys: Array.from(selectedKeys).sort(),
    };
  }

  // 3) Fallback 100% conceitual: busca por termo ou tokens significativos nos nós ativos da taxonomia
  const fallbackKeys: string[] = [];
  const singularTokens = tokenizeInterestSingular(trimmed).filter((t) => t.length >= 3);
  if (normalized.length >= 3 || singularTokens.length > 0) {
    for (const node of activeTaxonomyNodes) {
      const rawHaystack = `${node.product_type_key} ${node.display_name} ${node.category} ${node.subcategoria ?? ''} ${(node.search_aliases ?? []).join(' ')}`;
      const tokenHaystack = normalizeToken(rawHaystack);
      const nodeSingularTokens = new Set(tokenizeInterestSingular(rawHaystack));

      const exactSubstringMatch =
        (normalized.length >= 3 && tokenHaystack.includes(normalized)) ||
        (compactNorm.length >= 3 && tokenHaystack.includes(compactNorm));
      const allTokensMatch =
        singularTokens.length > 0 && singularTokens.every((t) => nodeSingularTokens.has(t));

      if (exactSubstringMatch || allTokensMatch) {
        fallbackKeys.push(node.product_type_key);
      }
    }
  }

  return {
    interest_id: trimmed,
    canonical_interest_id: compactNorm || normalized || trimmed,
    label: trimmed,
    taxonomy_keys: Array.from(new Set(fallbackKeys)).sort(),
  };
}

// =============================================================================
// 1. NÓS ATIVOS DA `product_taxonomy` (ÂNCORA PARA O PROMPT DE OCASIÕES)
// =============================================================================

export function resolveDiscoveryNodeCulinaryFormClass(node: DiscoveryTaxonomyNode): string {
  const persisted = sanitizeCulinaryFormClass(node.culinary_form_class);
  if (persisted) return persisted;
  if (typeof node.culinary_form_class === 'string' && node.culinary_form_class.trim().length > 0) {
    return node.culinary_form_class.trim().toLowerCase();
  }
  return inferPhysicalTaxonomySpecForNode({
    product_type_key: node.product_type_key,
    categoria_macro: node.category,
    subcategoria: node.subcategoria ?? undefined,
    produto_generico: node.produto_generico ?? node.display_name,
    product_type_label: node.product_type_label ?? node.display_name,
    onde_guardamos_efetivo: node.storage_location ?? undefined,
  }).culinary_form_class;
}

/**
 * Formata uma linha compacta da whitelist enviada ao modelo `mobile_discovery_occasion`:
 * `product_type_key|product_type_label|culinary_form_class`
 */
export function formatCompactTaxonomyWhitelistLine(node: DiscoveryTaxonomyNode): string {
  const key = node.product_type_key.trim().toLowerCase();
  const label = (node.product_type_label ?? node.display_name ?? key)
    .replace(/\|/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
  const formClass = resolveDiscoveryNodeCulinaryFormClass(node);
  return `${key}|${label}|${formClass}`;
}

export function buildCompactTaxonomyWhitelistText(
  nodes: ReadonlyArray<DiscoveryTaxonomyNode>,
): string {
  return nodes.map((n) => formatCompactTaxonomyWhitelistLine(n)).join('\n');
}

export async function listActiveDiscoveryTaxonomyNodes(deps?: {
  store?: DiscoveryGraphStore;
  nowMs?: number;
  bypassCache?: boolean;
}): Promise<{
  ok: true;
  total: number;
  cached: boolean;
  nodes: DiscoveryTaxonomyNode[];
}> {
  const nowMs = deps?.nowMs ?? Date.now();
  const useCache = !deps?.store && !deps?.bypassCache;

  if (useCache && taxonomyNodesCache && nowMs < taxonomyNodesCache.expiresAtMs) {
    return {
      ok: true,
      total: taxonomyNodesCache.nodes.length,
      cached: true,
      nodes: taxonomyNodesCache.nodes,
    };
  }

  if (useCache && inFlightTaxonomyNodesPromise) {
    const nodes = await inFlightTaxonomyNodesPromise;
    return {
      ok: true,
      total: nodes.length,
      cached: true,
      nodes,
    };
  }

  const store = deps?.store ?? new FirestoreDiscoveryGraphStore();
  const fetchPromise = store.listActiveTaxonomyNodes();
  if (useCache) {
    inFlightTaxonomyNodesPromise = fetchPromise;
  }

  try {
    const nodes = await fetchPromise;
    if (useCache) {
      taxonomyNodesCache = {
        expiresAtMs: nowMs + TAXONOMY_DISCOVERY_CACHE_TTL_MS,
        nodes,
      };
    }

    return {
      ok: true,
      total: nodes.length,
      cached: false,
      nodes,
    };
  } finally {
    if (useCache && inFlightTaxonomyNodesPromise === fetchPromise) {
      inFlightTaxonomyNodesPromise = null;
    }
  }
}

function resolveLowestPositivePriceFromRecord(data: Record<string, unknown>): number | null {
  const candidates = [
    parseOptionalPositiveNumber(data.promo_price),
    parseOptionalPositiveNumber(data.loyalty_price),
    parseOptionalPositiveNumber(data.effective_price),
    parseOptionalPositiveNumber(data.preco_oferta),
    parseOptionalPositiveNumber(data.price),
    parseOptionalPositiveNumber(data.regular_price),
    parseOptionalPositiveNumber(data.preco),
  ].filter((n): n is number => n !== null && n > 0);
  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}

/**
 * Índice leve e cacheado (15 min + single-flight) de quais `product_type_key` possuem estoque
 * ativo real e hidratável em `store_sku_index` (`in_stock === true`, preço > 0 e foto HTTPS limpa),
 * com quebra por rede varejista. Usado por `GET /api/prompts/active?include_taxonomy=true` e pelo
 * orquestrador `POST /api/discovery/occasion-plan` para eliminar rupturas e cards fantasmas.
 */
export async function listActiveStockTaxonomySummary(deps?: {
  db?: Firestore;
  nowMs?: number;
  bypassCache?: boolean;
}): Promise<ActiveStockTaxonomySummary> {
  const nowMs = deps?.nowMs ?? Date.now();
  const useCache = !deps?.db && !deps?.bypassCache;

  if (useCache && activeStockTaxonomyCache && nowMs < activeStockTaxonomyCache.expiresAtMs) {
    return {
      ok: true,
      cached: true,
      total_active_skus: activeStockTaxonomyCache.total_active_skus,
      total_active_keys: activeStockTaxonomyCache.by_key.size,
      by_key: activeStockTaxonomyCache.by_key,
    };
  }

  if (useCache && inFlightStockSummaryPromise) {
    const resolved = await inFlightStockSummaryPromise;
    return {
      ok: true,
      cached: true,
      total_active_skus: resolved.total_active_skus,
      total_active_keys: resolved.by_key.size,
      by_key: resolved.by_key,
    };
  }

  const db = deps?.db ?? getDb();
  const loadSummary = async (): Promise<{
    total_active_skus: number;
    by_key: Map<string, ActiveStockTaxonomyNodeStats>;
  }> => {
    const activeRetailers = getActiveRetailerSlugs();
    const activeRetailerSet = new Set<SupportedRetailerSlug>(activeRetailers);

    // 1) Tenta ler resumo pré-computado em `config/store_sku_active_stock_summary` (1 leitura em vez de ~58k)
    if (!deps?.bypassCache) {
      try {
        const summaryDocRef = db
          .collection(ACTIVE_STOCK_SUMMARY_DOC_COLLECTION)
          .doc(ACTIVE_STOCK_SUMMARY_DOC_ID);
        const summarySnap = await summaryDocRef.get();
        if (summarySnap?.exists) {
          const summaryData = (summarySnap.data() as Record<string, unknown> | undefined) ?? {};
          const updatedAtMs =
            typeof summaryData.updated_at_ms === 'number' && Number.isFinite(summaryData.updated_at_ms)
              ? summaryData.updated_at_ms
              : typeof summaryData.updated_at === 'string'
                ? Date.parse(summaryData.updated_at)
                : 0;
          const rawByKey =
            summaryData.by_key && typeof summaryData.by_key === 'object' && !Array.isArray(summaryData.by_key)
              ? (summaryData.by_key as Record<string, unknown>)
              : null;
          if (
            rawByKey &&
            Number.isFinite(updatedAtMs) &&
            nowMs - updatedAtMs < TAXONOMY_DISCOVERY_CACHE_TTL_MS
          ) {
            const restoredMap = new Map<string, ActiveStockTaxonomyNodeStats>();
            let restoredTotal = 0;
            for (const [k, rawEntry] of Object.entries(rawByKey)) {
              if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
              const entryRec = rawEntry as Record<string, unknown>;
              const skuCount =
                typeof entryRec.sku_count === 'number' && Number.isFinite(entryRec.sku_count)
                  ? Math.max(0, Math.trunc(entryRec.sku_count))
                  : 0;
              if (skuCount <= 0) continue;
              const byNetRaw =
                entryRec.by_network && typeof entryRec.by_network === 'object'
                  ? (entryRec.by_network as Record<string, unknown>)
                  : {};
              const byNetwork: Partial<Record<SupportedRetailerSlug, number>> = {};
              const availNets: SupportedRetailerSlug[] = [];
              for (const slug of activeRetailers) {
                const countVal = byNetRaw[slug];
                if (typeof countVal === 'number' && Number.isFinite(countVal) && countVal > 0) {
                  byNetwork[slug] = Math.trunc(countVal);
                  availNets.push(slug);
                }
              }
              restoredMap.set(k, {
                sku_count: skuCount,
                by_network: byNetwork,
                available_networks: availNets,
              });
              restoredTotal += skuCount;
            }
            if (restoredMap.size > 0) {
              return {
                total_active_skus:
                  typeof summaryData.total_active_skus === 'number' &&
                  Number.isFinite(summaryData.total_active_skus)
                    ? Math.trunc(summaryData.total_active_skus)
                    : restoredTotal,
                by_key: restoredMap,
              };
            }
          }
        }
      } catch {
        // Fallback transparente para reconstrução direta de `store_sku_index`
      }
    }

    const snap = await db
      .collection('store_sku_index')
      .where('in_stock', '==', true)
      .select(
        'mapped_product_type_key',
        'network',
        'in_stock',
        'price',
        'regular_price',
        'promo_price',
        'loyalty_price',
        'image_url',
      )
      .get();

    const byKey = new Map<
      string,
      {
        sku_count: number;
        by_network: Partial<Record<SupportedRetailerSlug, number>>;
        network_set: Set<SupportedRetailerSlug>;
      }
    >();
    let totalActiveSkus = 0;

    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      if (data.in_stock !== true || data.available === false) continue;

      const lowestPrice = resolveLowestPositivePriceFromRecord(data);
      if (lowestPrice === null || lowestPrice <= 0) continue;

      // Garante que a whitelist só anuncie chaves com ao menos 1 SKU com foto HTTPS limpa
      if (!isCleanShowcaseImageUrl(data.image_url)) continue;

      const rawKey =
        typeof data.mapped_product_type_key === 'string'
          ? data.mapped_product_type_key.trim().toLowerCase()
          : '';
      if (!rawKey) continue;

      const slug =
        normalizeRetailerSlug(data.rede_slug) ??
        normalizeRetailerSlug(data.network) ??
        normalizeRetailerSlug(data.store) ??
        normalizeRetailerSlug(data.rede) ??
        normalizeRetailerSlug(data.market) ??
        normalizeRetailerSlug(doc.id.split('__')[0]);
      if (slug && !activeRetailerSet.has(slug)) continue;

      let entry = byKey.get(rawKey);
      if (!entry) {
        entry = {
          sku_count: 0,
          by_network: {},
          network_set: new Set<SupportedRetailerSlug>(),
        };
        byKey.set(rawKey, entry);
      }

      entry.sku_count += 1;
      totalActiveSkus += 1;
      if (slug) {
        entry.by_network[slug] = (entry.by_network[slug] ?? 0) + 1;
        entry.network_set.add(slug);
      }
    }

    const normalizedMap = new Map<string, ActiveStockTaxonomyNodeStats>();
    const serializedByKey: Record<
      string,
      { sku_count: number; by_network: Partial<Record<SupportedRetailerSlug, number>> }
    > = {};
    for (const [key, entry] of byKey.entries()) {
      normalizedMap.set(key, {
        sku_count: entry.sku_count,
        by_network: entry.by_network,
        available_networks: activeRetailers.filter((slug) => entry.network_set.has(slug)),
      });
      serializedByKey[key] = {
        sku_count: entry.sku_count,
        by_network: entry.by_network,
      };
    }

    // Persiste resumo compacto em `config/store_sku_active_stock_summary` (best-effort)
    // para que cold starts e outras réplicas do Cloud Run leiam 1 doc em vez de ~58k docs.
    if (normalizedMap.size > 0) {
      try {
        const summaryDocRef = db
          .collection(ACTIVE_STOCK_SUMMARY_DOC_COLLECTION)
          .doc(ACTIVE_STOCK_SUMMARY_DOC_ID);
        if (typeof summaryDocRef?.set === 'function') {
          void summaryDocRef
            .set(
              {
                updated_at: new Date(nowMs).toISOString(),
                updated_at_ms: nowMs,
                total_active_skus: totalActiveSkus,
                total_active_keys: normalizedMap.size,
                by_key: serializedByKey,
              },
              { merge: false },
            )
            .catch(() => undefined);
        }
      } catch {
        // Ignora silenciosamente em bancos mockados de teste
      }
    }

    return {
      total_active_skus: totalActiveSkus,
      by_key: normalizedMap,
    };
  };

  const fetchPromise = loadSummary();
  if (useCache) {
    inFlightStockSummaryPromise = fetchPromise;
  }

  try {
    const resolved = await fetchPromise;
    if (useCache) {
      activeStockTaxonomyCache = {
        expiresAtMs: nowMs + TAXONOMY_DISCOVERY_CACHE_TTL_MS,
        total_active_skus: resolved.total_active_skus,
        by_key: resolved.by_key,
      };
    }

    return {
      ok: true,
      cached: false,
      total_active_skus: resolved.total_active_skus,
      total_active_keys: resolved.by_key.size,
      by_key: resolved.by_key,
    };
  } finally {
    if (useCache && inFlightStockSummaryPromise === fetchPromise) {
      inFlightStockSummaryPromise = null;
    }
  }
}

// =============================================================================
// 1B. RESOLVEDOR CANÔNICO DETERMINÍSTICO DE TAXONOMIA & FILTRO DOMICILIAR
// =============================================================================

const PT_STOPWORDS = new Set([
  'de',
  'da',
  'do',
  'das',
  'dos',
  'e',
  'em',
  'com',
  'para',
  'por',
  'a',
  'o',
  'as',
  'os',
  'no',
  'na',
  'nos',
  'nas',
]);

function normalizePtPhrase(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[_/()|,-]+/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function singularizePtWord(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith('oes') && word.length > 4) return `${word.slice(0, -3)}ao`;
  if (word.endsWith('aes') && word.length > 4) return `${word.slice(0, -3)}ao`;
  if (word.endsWith('aos') && word.length > 4) return `${word.slice(0, -1)}`;
  if (word.endsWith('eis') && word.length > 4) return `${word.slice(0, -3)}el`;
  if ((word.endsWith('res') || word.endsWith('zes')) && word.length > 4) {
    return word.slice(0, -2);
  }
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) {
    return word.slice(0, -1);
  }
  return word;
}

function normalizePtSingularPhrase(raw: string): string {
  const norm = normalizePtPhrase(raw);
  if (!norm) return '';
  return norm
    .split(' ')
    .filter(Boolean)
    .map((w) => singularizePtWord(w))
    .join(' ');
}

function tokenizePtSignificant(raw: string): string[] {
  return normalizePtSingularPhrase(raw)
    .split(' ')
    .filter((w) => w.length >= 2 && !PT_STOPWORDS.has(w));
}

function expandLabelVariants(rawLabel: string): string[] {
  const variants = new Set<string>();
  const trimmed = rawLabel.trim();
  if (!trimmed) return [];
  variants.add(trimmed);
  // Remove conteúdo entre parênteses (ex.: "Alcatra / Contrafilé (Bifes)" -> "Alcatra / Contrafilé")
  const withoutParens = trimmed.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (withoutParens) variants.add(withoutParens);
  // Desdobra rótulos compostos separados por "/" (ex.: "Vinho Branco / Rosé")
  if (withoutParens.includes('/')) {
    for (const part of withoutParens.split('/')) {
      const cleaned = part.trim();
      if (cleaned.length >= 3) variants.add(cleaned);
    }
  }
  return Array.from(variants);
}

/**
 * Resolvedor canônico 100% determinístico alimentado exclusivamente pela `product_taxonomy` ativa:
 * (a) Match exato em `product_type_key`
 * (b) Match único pelo sufixo pós-`__` (normalizado + singular/plural)
 * (c) Match normalizado (sem acento + singular/plural) contra `display_name`, `produto_generico` e `search_aliases`
 * (d) Sobreposição de tokens de alta precisão (>= 80% e vencedor único) para expressões compostas
 */
export function resolveCanonicalTaxonomyKey(
  rawInput: string,
  activeNodes: ReadonlyArray<DiscoveryTaxonomyNode>,
): TaxonomyKeyResolution {
  const requested = rawInput.trim();
  if (!requested || activeNodes.length === 0) {
    return {
      requested_key: requested,
      resolved_product_type_key: null,
      resolution_status: 'unresolved',
      matched_via: null,
      taxonomy_node: null,
    };
  }

  const lower = requested.toLowerCase();

  // (a) Match exato em product_type_key
  const exactNode = activeNodes.find((n) => n.product_type_key === lower);
  if (exactNode) {
    return {
      requested_key: requested,
      resolved_product_type_key: exactNode.product_type_key,
      resolution_status: 'exact',
      matched_via: 'exact_key',
      taxonomy_node: exactNode,
    };
  }

  // Separa prefixo e sufixo caso o input tenha formato `grupo__produto`
  const hasDoubleUnderscore = lower.includes('__');
  const [rawPrefix, rawSuffix] = hasDoubleUnderscore
    ? [lower.split('__')[0] ?? '', lower.split('__').slice(1).join('__')]
    : ['', lower];

  const candidateSuffixPhrase = normalizePtPhrase(rawSuffix);
  const candidateSuffixSingular = normalizePtSingularPhrase(rawSuffix);
  const candidateFullPhrase = normalizePtPhrase(requested);
  const candidateFullSingular = normalizePtSingularPhrase(requested);
  const prefixTokens = rawPrefix ? tokenizePtSignificant(rawPrefix) : [];

  // (b) Match único pelo sufixo pós-`__`
  if (candidateSuffixPhrase) {
    const suffixMatches = activeNodes.filter((node) => {
      const nodeSuffix = node.product_type_key.split('__')[1] ?? '';
      if (!nodeSuffix) return false;
      const nodeSuffixPhrase = normalizePtPhrase(nodeSuffix);
      const nodeSuffixSingular = normalizePtSingularPhrase(nodeSuffix);
      return (
        nodeSuffixPhrase === candidateSuffixPhrase ||
        nodeSuffixSingular === candidateSuffixSingular
      );
    });

    if (suffixMatches.length === 1) {
      const winner = suffixMatches[0]!;
      return {
        requested_key: requested,
        resolved_product_type_key: winner.product_type_key,
        resolution_status: 'resolved_alias',
        matched_via: 'unique_suffix',
        taxonomy_node: winner,
      };
    }

    // Se mais de um nó compartilha o sufixo, tenta desambiguar pelo prefixo de grupo/categoria
    if (suffixMatches.length > 1 && prefixTokens.length > 0) {
      const disambiguated = suffixMatches.filter((node) => {
        const nodePrefix = node.product_type_key.split('__')[0] ?? '';
        const ctxTokens = new Set(
          tokenizePtSignificant(`${nodePrefix} ${node.category} ${node.subcategoria ?? ''}`),
        );
        return prefixTokens.some((t) => ctxTokens.has(t));
      });
      if (disambiguated.length === 1) {
        const winner = disambiguated[0]!;
        return {
          requested_key: requested,
          resolved_product_type_key: winner.product_type_key,
          resolution_status: 'resolved_alias',
          matched_via: 'unique_suffix',
          taxonomy_node: winner,
        };
      }
    }
  }

  // (c) Match normalizado (sem acento + singular/plural) contra display_name, produto_generico e search_aliases
  const candidateTerms = new Set<string>(
    [
      candidateFullPhrase,
      candidateFullSingular,
      candidateSuffixPhrase,
      candidateSuffixSingular,
    ].filter((t) => t.length >= 2),
  );

  interface AliasMatch {
    node: DiscoveryTaxonomyNode;
    priority: number;
  }
  const exactLabelMatches: AliasMatch[] = [];

  for (const node of activeNodes) {
    let bestPriority = Number.POSITIVE_INFINITY;

    const checkTerms = (terms: ReadonlyArray<string>, priority: number) => {
      for (const rawTerm of terms) {
        for (const variant of expandLabelVariants(rawTerm)) {
          const normV = normalizePtPhrase(variant);
          const singV = normalizePtSingularPhrase(variant);
          if (
            (normV && candidateTerms.has(normV)) ||
            (singV && candidateTerms.has(singV))
          ) {
            if (priority < bestPriority) bestPriority = priority;
          }
        }
      }
    };

    checkTerms([node.display_name], 1);
    if (node.produto_generico) checkTerms([node.produto_generico], 1);
    if (node.search_aliases && node.search_aliases.length > 0) {
      checkTerms(node.search_aliases, 2);
    }

    if (Number.isFinite(bestPriority)) {
      exactLabelMatches.push({ node, priority: bestPriority });
    }
  }

  if (exactLabelMatches.length > 0) {
    exactLabelMatches.sort((a, b) => a.priority - b.priority);
    const minPriority = exactLabelMatches[0]!.priority;
    const topMatches = exactLabelMatches.filter((m) => m.priority === minPriority);
    if (topMatches.length === 1) {
      const winner = topMatches[0]!.node;
      return {
        requested_key: requested,
        resolved_product_type_key: winner.product_type_key,
        resolution_status: 'resolved_alias',
        matched_via: 'label_or_alias',
        taxonomy_node: winner,
      };
    }
    if (topMatches.length > 1 && prefixTokens.length > 0) {
      const narrowed = topMatches.filter((m) => {
        const nodePrefix = m.node.product_type_key.split('__')[0] ?? '';
        const ctxTokens = new Set(
          tokenizePtSignificant(`${nodePrefix} ${m.node.category} ${m.node.subcategoria ?? ''}`),
        );
        return prefixTokens.some((t) => ctxTokens.has(t));
      });
      if (narrowed.length === 1) {
        const winner = narrowed[0]!.node;
        return {
          requested_key: requested,
          resolved_product_type_key: winner.product_type_key,
          resolution_status: 'resolved_alias',
          matched_via: 'label_or_alias',
          taxonomy_node: winner,
        };
      }
    }
  }

  // (d) Sobreposição de tokens de alta precisão (ex.: "creme de leite fresco" -> laticinios_culinarios__creme_de_leite)
  const inputTokens = tokenizePtSignificant(hasDoubleUnderscore ? rawSuffix : requested);
  if (inputTokens.length >= 2) {
    const inputSet = new Set(inputTokens);
    const scoredNodes: Array<{ node: DiscoveryTaxonomyNode; score: number }> = [];

    for (const node of activeNodes) {
      const nodeVariants: string[] = [
        node.product_type_key.split('__')[1] ?? '',
        ...expandLabelVariants(node.display_name),
        ...(node.produto_generico ? expandLabelVariants(node.produto_generico) : []),
        ...(node.search_aliases ?? []).flatMap((a) => expandLabelVariants(a)),
      ];

      let bestNodeScore = 0;
      for (const variant of nodeVariants) {
        const varTokens = tokenizePtSignificant(variant);
        if (varTokens.length === 0) continue;
        const varSet = new Set(varTokens);
        let intersection = 0;
        for (const t of inputSet) {
          if (varSet.has(t)) intersection += 1;
        }
        if (intersection === 0) continue;
        const recallOfInput = intersection / inputSet.size;
        const recallOfNode = intersection / varSet.size;
        // Exige que todos os tokens do nó ou do input estejam cobertos com alta precisão
        if (
          (recallOfNode === 1 && recallOfInput >= 0.65) ||
          (recallOfInput === 1 && recallOfNode >= 0.65)
        ) {
          const f1 = (2 * recallOfInput * recallOfNode) / (recallOfInput + recallOfNode);
          if (f1 > bestNodeScore) bestNodeScore = f1;
        }
      }

      if (bestNodeScore >= 0.78) {
        scoredNodes.push({ node, score: bestNodeScore });
      }
    }

    if (scoredNodes.length > 0) {
      scoredNodes.sort((a, b) => b.score - a.score);
      const best = scoredNodes[0]!;
      const second = scoredNodes[1];
      if (!second || best.score - second.score >= 0.05) {
        return {
          requested_key: requested,
          resolved_product_type_key: best.node.product_type_key,
          resolution_status: 'resolved_alias',
          matched_via: 'token_overlap',
          taxonomy_node: best.node,
        };
      }
    }
  }

  return {
    requested_key: requested,
    resolved_product_type_key: null,
    resolution_status: 'unresolved',
    matched_via: null,
    taxonomy_node: null,
  };
}

export function extractHouseholdDiscoveryRestrictions(
  rawHouseholdProfile: Record<string, unknown>,
): HouseholdDiscoveryRestrictions {
  const parsed = parseHouseholdBasalProfile(rawHouseholdProfile);
  const rawSummary =
    (rawHouseholdProfile.summary &&
    typeof rawHouseholdProfile.summary === 'object' &&
    !Array.isArray(rawHouseholdProfile.summary)
      ? (rawHouseholdProfile.summary as Record<string, unknown>)
      : rawHouseholdProfile) ?? {};

  const rawComp =
    (rawSummary.composition &&
    typeof rawSummary.composition === 'object' &&
    !Array.isArray(rawSummary.composition)
      ? (rawSummary.composition as Record<string, unknown>)
      : {}) ?? {};

  const adultsTotal =
    parsed?.summary.composition.adultsTotal ??
    (typeof rawComp.adultsTotal === 'number' && Number.isFinite(rawComp.adultsTotal)
      ? rawComp.adultsTotal
      : (typeof rawComp.adultMen === 'number' ? rawComp.adultMen : 0) +
        (typeof rawComp.adultWomen === 'number' ? rawComp.adultWomen : 0));
  const children =
    parsed?.summary.composition.children ??
    (typeof rawComp.children === 'number' && Number.isFinite(rawComp.children) ? rawComp.children : 0);
  const babies =
    parsed?.summary.composition.babies ??
    (typeof rawComp.babies === 'number' && Number.isFinite(rawComp.babies) ? rawComp.babies : 0);
  const dogs =
    parsed?.summary.composition.dogs ??
    (typeof rawComp.dogs === 'number' && Number.isFinite(rawComp.dogs) ? rawComp.dogs : 0);
  const cats =
    parsed?.summary.composition.cats ??
    (typeof rawComp.cats === 'number' && Number.isFinite(rawComp.cats) ? rawComp.cats : 0);

  const explicitTotalHumans =
    parsed?.summary.total_humans ??
    (typeof rawSummary.total_humans === 'number' && Number.isFinite(rawSummary.total_humans)
      ? rawSummary.total_humans
      : undefined);
  const totalHumans = Math.max(1, explicitTotalHumans ?? adultsTotal + children + babies);

  const medicalRestrictions: Array<{ code: string; affectedCount: number }> = parsed
    ? parsed.summary.medical_restrictions.map((m) => ({
        code: m.code,
        affectedCount: m.affectedCount,
      }))
    : Array.isArray(rawSummary.medical_restrictions)
      ? rawSummary.medical_restrictions
          .filter(
            (item): item is Record<string, unknown> =>
              Boolean(item) && typeof item === 'object' && !Array.isArray(item),
          )
          .map((item) => ({
            code: typeof item.code === 'string' ? item.code.trim() : '',
            affectedCount:
              typeof item.affectedCount === 'number' && Number.isFinite(item.affectedCount)
                ? item.affectedCount
                : totalHumans,
          }))
          .filter((item) => item.code.length > 0)
      : [];

  // Restrições médicas/dietéticas só geram veto absoluto para a casa inteira quando
  // abrangem todos os moradores (coexistência domiciliar preservada quando parcial).
  const isHouseWideMedical = (codes: ReadonlyArray<string>): boolean =>
    medicalRestrictions.some(
      (entry) => codes.includes(entry.code) && entry.affectedCount >= totalHumans,
    );

  const rawDietaryRules = parsed
    ? parsed.summary.dietary_rules
    : Array.isArray(rawSummary.dietary_rules)
      ? rawSummary.dietary_rules.filter((r): r is string => typeof r === 'string')
      : [];
  const normalizedRules = rawDietaryRules.map((r) => normalizePtPhrase(r));

  const rawZeroBlocked = parsed
    ? parsed.summary.zero_blocked_dimensions
    : Array.isArray(rawSummary.zero_blocked_dimensions)
      ? rawSummary.zero_blocked_dimensions.filter((z): z is string => typeof z === 'string')
      : [];
  const zeroBlocked = new Set(rawZeroBlocked.map((z) => z.toLowerCase()));

  const rawRulers =
    (rawSummary.ruler_ratings &&
    typeof rawSummary.ruler_ratings === 'object' &&
    !Array.isArray(rawSummary.ruler_ratings)
      ? (rawSummary.ruler_ratings as Record<string, unknown>)
      : {}) ?? {};
  const beerRating =
    parsed?.summary.ruler_ratings.beer ??
    (typeof rawRulers.beer === 'number' ? rawRulers.beer : null);
  const wineRating =
    parsed?.summary.ruler_ratings.wine ??
    (typeof rawRulers.wine === 'number' ? rawRulers.wine : null);

  const strictVegan = isHouseWideMedical(['strict_vegan']);
  const strictVegetarian =
    strictVegan || isHouseWideMedical(['strict_vegetarian', 'strict_vegan_vegetarian']);
  const strictLactoseAllergy = isHouseWideMedical(['strict_lactose_allergy']);
  const strictCeliacGluten = isHouseWideMedical(['strict_celiac_gluten']);
  const strictDiabetic = isHouseWideMedical(['strict_diabetic']);

  const noAlcoholByRules = normalizedRules.some(
    (r) => r.includes('sem alcool') || r.includes('nao bebe') || r.includes('zero alcool'),
  );
  const noAlcoholByRuler =
    (beerRating === 0 && wineRating === 0) ||
    (zeroBlocked.has('nota_0_cerveja') && zeroBlocked.has('nota_0_vinho'));

  const noPets = dogs === 0 && cats === 0 && zeroBlocked.has('sem_pets');
  const noBabies = babies === 0 && zeroBlocked.has('sem_bebes');

  return {
    strict_vegan: strictVegan,
    strict_vegetarian: strictVegetarian,
    strict_lactose_allergy: strictLactoseAllergy,
    strict_celiac_gluten: strictCeliacGluten,
    strict_diabetic: strictDiabetic,
    no_alcohol: noAlcoholByRules || noAlcoholByRuler,
    no_pets: noPets,
    no_babies: noBabies,
  };
}

function hasAnyActiveHouseholdRestriction(
  restrictions: HouseholdDiscoveryRestrictions | undefined,
): restrictions is HouseholdDiscoveryRestrictions {
  if (!restrictions) return false;
  return (
    restrictions.strict_vegan ||
    restrictions.strict_vegetarian ||
    restrictions.strict_lactose_allergy ||
    restrictions.strict_celiac_gluten ||
    restrictions.strict_diabetic ||
    restrictions.no_alcohol ||
    restrictions.no_pets ||
    restrictions.no_babies
  );
}

const ANIMAL_FLESH_PREFIXES = [
  'carnes_bovinas__',
  'carnes_suinas__',
  'suinos__',
  'aves__',
  'peixes_e_frutos_do_mar__',
  'peixes__',
  'frutos_do_mar__',
  'pescados__',
];

const DAIRY_TAXONOMY_PREFIXES = [
  'leites__',
  'iogurtes__',
  'queijos__',
  'queijos_cremosos__',
  'laticinios_culinarios__',
  'laticinios__',
  'sobremesas_lacteas__',
];

const GLUTEN_TAXONOMY_PREFIXES = [
  'paes__',
  'massas__',
  'padaria__',
  'biscoitos_e_snacks__',
  'cervejas__',
];

const HIGH_SUGAR_PREFIXES = [
  'chocolates__',
  'doces_e_sobremesas__',
  'doces__',
  'refrigerantes__',
];

/**
 * Filtro 100% geral e conceitual de restrições alimentares/domiciliares sobre qualquer
 * candidato do catálogo/taxonomia (segunda barreira determinística no servidor).
 */
export function isProductAllowedByHouseholdRestrictions(
  product: SimilarityCatalogProduct,
  taxonomyKey: string,
  dietaryAttributes: ReadonlyArray<DietaryAttribute>,
  restrictions: HouseholdDiscoveryRestrictions | undefined,
): boolean {
  if (!hasAnyActiveHouseholdRestriction(restrictions)) return true;

  const key = taxonomyKey.trim().toLowerCase();
  const attrSet = new Set(dietaryAttributes);
  const nameNorm = normalizePtPhrase(
    `${product.clean_display_name ?? ''} ${product.nome ?? ''} ${product.descricao ?? ''}`,
  );
  const isPlantBasedSku =
    key.startsWith('bebidas_vegetais__') ||
    key.includes('vegetal') ||
    /\b(vegano|vegana|plant based|de plantas|soja|aveia|amendoa|amendoas|coco|futuro)\b/.test(
      nameNorm,
    );

  // 1) Sem álcool
  if (restrictions.no_alcohol) {
    const isAlcoholCategory =
      key.startsWith('cervejas__') ||
      key.startsWith('vinhos_e_espumantes__') ||
      key.startsWith('vinhos__') ||
      key.startsWith('destilados_e_drinks__');
    const isExplicitlyAlcoholFree =
      key.endsWith('_sem_alcool') ||
      /\b(sem alcool|zero alcool|0 0|00)\b/.test(nameNorm);
    if (isAlcoholCategory && !isExplicitlyAlcoholFree) {
      return false;
    }
  }

  // 2) Sem pets / Sem bebês
  if (
    restrictions.no_pets &&
    (key.startsWith('pet__') || key.startsWith('animais__') || key.includes('racao'))
  ) {
    return false;
  }
  if (
    restrictions.no_babies &&
    (key.startsWith('cuidados_bebe__') || key.includes('fralda') || key.includes('papinha'))
  ) {
    return false;
  }

  // 3) Vegetariano / Vegano estrito (casa inteira)
  if (restrictions.strict_vegetarian || restrictions.strict_vegan) {
    const isMeatOrSeafood =
      ANIMAL_FLESH_PREFIXES.some((p) => key.startsWith(p)) ||
      (key.startsWith('frios_embutidos_e_pates__') &&
        !key.includes('homus') &&
        !key.includes('vegetal'));
    if (isMeatOrSeafood && !isPlantBasedSku) {
      return false;
    }
  }

  if (restrictions.strict_vegan) {
    const isAnimalDerived =
      DAIRY_TAXONOMY_PREFIXES.some((p) => key.startsWith(p)) ||
      key.startsWith('ovos__') ||
      key === 'manteigas_e_margarinas__manteiga' ||
      key.includes('__mel');
    if (isAnimalDerived && !isPlantBasedSku) {
      return false;
    }
  }

  // 4) Alergia/Intolerância estrita à lactose (casa inteira)
  if (restrictions.strict_lactose_allergy) {
    const isDairy =
      DAIRY_TAXONOMY_PREFIXES.some((p) => key.startsWith(p)) ||
      key === 'manteigas_e_margarinas__manteiga';
    const isLactoseSafe =
      attrSet.has('zero_lactose') ||
      isPlantBasedSku ||
      key.includes('sem_lactose') ||
      /\b(sem lactose|zero lactose|lacfree|nolac)\b/.test(nameNorm);
    if (isDairy && !isLactoseSafe) {
      return false;
    }
  }

  // 5) Doença celíaca / Sem glúten estrito (casa inteira)
  if (restrictions.strict_celiac_gluten) {
    const isNaturallyGlutenFreeException =
      key.includes('sem_gluten') ||
      key.includes('biscoito_de_arroz') ||
      key.includes('batata_chips') ||
      key.includes('batata_palha') ||
      key.includes('tapioca') ||
      key.includes('pipoca') ||
      key.includes('polvilho');
    const isGlutenBearing =
      !isNaturallyGlutenFreeException &&
      (GLUTEN_TAXONOMY_PREFIXES.some((p) => key.startsWith(p)) ||
        key.includes('farinha_de_trigo'));
    const isGlutenFreeSku =
      attrSet.has('sem_gluten') ||
      /\b(sem gluten|zero gluten|gluten free)\b/.test(nameNorm);
    if (isGlutenBearing && !isGlutenFreeSku) {
      return false;
    }
  }

  // 6) Diabético / Zero açúcar estrito (casa inteira)
  if (restrictions.strict_diabetic) {
    const isHighSugar =
      HIGH_SUGAR_PREFIXES.some((p) => key.startsWith(p)) ||
      key === 'acucares_e_adocantes__acucar' ||
      key.includes('achocolatado') ||
      key.includes('leite_condensado');
    const isSugarSafe =
      attrSet.has('zero_acucar') ||
      key === 'acucares_e_adocantes__adocante' ||
      /\b(zero acucar|sem acucar|diet|zero|adocante)\b/.test(nameNorm);
    if (isHighSugar && !isSugarSafe) {
      return false;
    }
  }

  return true;
}

const VALID_OCCASION_CONTAINS_TAG_SET = new Set<string>(OCCASION_CONTAINS_TAGS);

/**
 * Infere deterministicamente `contains_tags` (`lactose`, `acucar`, `gluten`, `alcool`,
 * `carne`, `origem_animal`) para qualquer SKU de `store_sku_index`, combinando tags explícitas
 * (quando presentes no documento) com inferência conceitual sem hardcoding de marca/SKU.
 */
export function inferDiscoveryContainsTags(
  productTypeKey: string,
  title: string,
  dietaryAttributes: ReadonlyArray<DietaryAttribute>,
  explicitTags?: ReadonlyArray<string> | null,
): OccasionContainsTag[] {
  const tags = new Set<OccasionContainsTag>();
  for (const rawTag of explicitTags ?? []) {
    const norm = stripDiacritics(rawTag).toLowerCase().trim();
    if (VALID_OCCASION_CONTAINS_TAG_SET.has(norm)) {
      tags.add(norm as OccasionContainsTag);
    }
  }

  const hay = stripDiacritics(`${productTypeKey.replace(/__/g, ' ').replace(/_/g, ' ')} ${title}`).toLowerCase();
  const isZeroLac = dietaryAttributes.includes('zero_lactose');
  const isZeroSugar = dietaryAttributes.includes('zero_acucar');
  const isGlutenFree = dietaryAttributes.includes('sem_gluten');
  const isPlantBased =
    /\b(bebida vegetal|leite vegetal|leite de coco|aveia|amendoa|amendoas|soja|vegano|vegana|plant based)\b/.test(
      hay,
    );

  if (
    !isZeroLac &&
    !isPlantBased &&
    /\b(leite|queijo|requeijao|iogurte|manteiga|creme de leite|condensado|ricota|burrata|cream cheese|lactea|nata|mussarela|parmesao|gorgonzola|brie|camembert)\b/.test(
      hay,
    )
  ) {
    tags.add('lactose');
    tags.add('origem_animal');
  }
  if (
    !isZeroSugar &&
    /\b(chocolate|doce|geleia|sorvete|biscoito doce|biscoito recheado|cookie|wafer|condensado|achocolatado|refrigerante|acucar)\b/.test(
      hay,
    ) &&
    !/\b(zero acucar|sem acucar|diet|adocante)\b/.test(hay)
  ) {
    tags.add('acucar');
  }
  if (
    !isGlutenFree &&
    /\b(pao|bisnaguinha|torrada|macarrao|massa|pizza|biscoito|cookie|wafer|cerveja|farinha de trigo)\b/.test(
      hay,
    ) &&
    !/\b(biscoito de arroz|tapioca|pao de queijo|sem gluten|zero gluten|gluten free)\b/.test(hay)
  ) {
    tags.add('gluten');
  }
  if (
    /\b(vinho|espumante|prosecco|champagne|cerveja|destilado|chopp|ipa|lager|gin|vodka|whisky|licor|cacha[cç]a)\b/.test(
      hay,
    ) &&
    !/\b(sem alcool|zero alcool|0\.0%?|0,0%?)\b/.test(hay)
  ) {
    tags.add('alcool');
  }
  if (
    !isPlantBased &&
    /\b(carne|bovin|suin|frango|ave|picanha|alcatra|patinho|file mignon|contrafile|hamburguer|linguica|presunto|salame|peito de peru|salsicha|bacon|camarao|atum|salmao|peixe|bacalhau|costela)\b/.test(
      hay,
    )
  ) {
    tags.add('carne');
    tags.add('origem_animal');
  }
  if (!isPlantBased && /\b(ovo|ovos|mel)\b/.test(hay)) {
    tags.add('origem_animal');
  }

  return Array.from(tags);
}

export function isContainsTagsAllowedByRestrictions(
  containsTags: ReadonlyArray<OccasionContainsTag>,
  restrictions: HouseholdDiscoveryRestrictions | undefined,
): boolean {
  if (!hasAnyActiveHouseholdRestriction(restrictions)) return true;
  const tagSet = new Set(containsTags);
  if (restrictions.strict_vegan) {
    if (tagSet.has('carne') || tagSet.has('origem_animal') || tagSet.has('lactose')) {
      return false;
    }
  }
  if (restrictions.strict_vegetarian && tagSet.has('carne')) {
    return false;
  }
  if (restrictions.strict_lactose_allergy && tagSet.has('lactose')) {
    return false;
  }
  if (restrictions.strict_celiac_gluten && tagSet.has('gluten')) {
    return false;
  }
  if (restrictions.strict_diabetic && tagSet.has('acucar')) {
    return false;
  }
  if (restrictions.no_alcohol && tagSet.has('alcool')) {
    return false;
  }
  return true;
}

function parseSafeTimestampMs(raw: unknown): number {
  if (!raw) return 0;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  if (typeof raw === 'object' && typeof (raw as { toDate?: unknown }).toDate === 'function') {
    try {
      const d = (raw as { toDate: () => Date }).toDate();
      const ms = d instanceof Date ? d.getTime() : NaN;
      return Number.isFinite(ms) && ms > 0 ? ms : 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

function formatSafeIsoTimestamp(raw: unknown): string | null {
  const ms = parseSafeTimestampMs(raw);
  return ms > 0 ? new Date(ms).toISOString() : null;
}

function computeSkuPriceBreakdown(sku: StoreSkuIndexRawRecord): {
  minValidPrice: number;
  effectivePrice: number;
  regularPrice: number;
  promoPrice: number | null;
  loyaltyPrice: number | null;
  discountPercent: number;
} | null {
  const rawPrice = parseOptionalPositiveNumber(sku.price);
  const rawRegular = parseOptionalPositiveNumber(sku.regular_price);
  const rawPromo = parseOptionalPositiveNumber(sku.promo_price);
  const rawLoyalty = parseOptionalPositiveNumber(sku.loyalty_price);

  const activePrices = [rawPrice, rawPromo, rawLoyalty].filter(
    (n): n is number => n !== null && n > 0,
  );
  const candidatePrices =
    activePrices.length > 0
      ? activePrices
      : rawRegular !== null && rawRegular > 0
        ? [rawRegular]
        : [];
  if (candidatePrices.length === 0) return null;

  const minValidPrice = roundCurrency(Math.min(...candidatePrices));
  const openCandidates = [rawPromo, rawPrice].filter(
    (n): n is number => n !== null && n > 0,
  );
  const effectivePrice = roundCurrency(
    openCandidates.length > 0
      ? Math.min(...openCandidates)
      : (rawRegular ?? minValidPrice),
  );
  const regularPrice = roundCurrency(
    Math.max(rawRegular ?? effectivePrice, effectivePrice),
  );
  const promoPrice =
    rawPromo !== null && rawPromo < regularPrice ? roundCurrency(rawPromo) : null;
  const loyaltyPrice =
    rawLoyalty !== null && rawLoyalty < effectivePrice ? roundCurrency(rawLoyalty) : null;
  const discountPercent =
    regularPrice > minValidPrice
      ? Math.max(0, Math.round(((regularPrice - minValidPrice) / regularPrice) * 100))
      : 0;

  return {
    minValidPrice,
    effectivePrice,
    regularPrice,
    promoPrice,
    loyaltyPrice,
    discountPercent,
  };
}

function buildSkuNormalizedWeightKey(
  quantity: NormalizedQuantity | null,
  soldByWeight: boolean,
): string | null {
  if (soldByWeight) return 'kg';
  if (!quantity || !Number.isFinite(quantity.value) || quantity.value <= 0) return null;
  return `${Math.round(quantity.value)}_${quantity.unit}`;
}

function normalizeOccasionComparisonText(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholeOccasionPhrase(normalizedText: string, normalizedPhrase: string): boolean {
  if (!normalizedText || !normalizedPhrase) return false;
  if (normalizedPhrase === 'desidratad') {
    return /(?:^| )desidratad[oa]s?(?=$| )/.test(normalizedText);
  }
  const escaped = escapeRegExpLiteral(normalizedPhrase);
  const tokens = normalizedPhrase.split(' ');
  const lastToken = tokens[tokens.length - 1] ?? '';
  const pluralSuffix = lastToken.length >= 3 ? '(?:s|es)?' : '';
  const pattern = new RegExp(`(?:^| )${escaped}${pluralSuffix}(?=$| )`);
  return pattern.test(normalizedText);
}

/**
 * Normaliza `culinary_form_class` para uma classe canônica, aceitando aliases
 * comuns (ex.: `liquid`, `fresh_cut`, `ready_beverage`, `ready_sauce`, `sliceable_dairy`).
 */
export function normalizeOccasionCulinaryFormClass(
  raw: string | null | undefined,
): CulinaryFormClass | null {
  const direct = sanitizeCulinaryFormClass(raw);
  if (direct) return direct;
  if (typeof raw !== 'string') return null;
  const norm = normalizeOccasionComparisonText(raw);
  if (!norm) return null;
  if (
    norm === 'liquid' ||
    norm === 'liquido' ||
    norm === 'beverage' ||
    norm === 'ready beverage' ||
    norm === 'drink'
  ) {
    return 'liquid_rtd';
  }
  if (
    norm === 'paste' ||
    norm === 'creamy' ||
    norm === 'sauce' ||
    norm === 'ready sauce' ||
    norm === 'spread'
  ) {
    return 'paste_creamy';
  }
  if (
    norm === 'solid' ||
    norm === 'sliced' ||
    norm === 'solid cut' ||
    norm === 'fresh cut' ||
    norm === 'sliceable dairy'
  ) {
    return 'solid_cut_sliced';
  }
  if (norm === 'fresh' || norm === 'in natura') {
    return 'fresh_in_natura';
  }
  if (norm === 'dry' || norm === 'powder' || norm === 'granule' || norm === 'dry pasta') {
    return 'dry_powder_granule';
  }
  if (norm === 'capsule' || norm === 'pod') {
    return 'capsule_pod';
  }
  if (norm === 'frozen' || norm === 'prepared') {
    return 'frozen_prepared';
  }
  if (norm === 'non food') {
    return 'non_food';
  }
  return null;
}

const CULINARY_FORM_INCOMPATIBLE_TERMS: Record<CulinaryFormClass, ReadonlyArray<string>> = {
  paste_creamy: [
    'sanduiche',
    'hamburguer',
    'hot pocket',
    'pizza',
    'lasanha',
    'salgadinho',
    'chips',
    'biscoito',
    'bolacha',
    'nuggets',
    'empanado',
    'coxinha',
    'esfiha',
    'pastel',
    'empada',
    'wrap',
    'burrito',
    'torta',
    'macarrao instantaneo',
    'miojo',
    'refeicao pronta',
    'prato pronto',
    'risoto pronto',
    'escondidinho',
    'strogonoff pronto',
    'sopa pronta',
    'yakisoba',
    'em po',
    'po para',
    'mistura para',
    'caldo em cubos',
    'caldo em po',
    'capsula',
    'bala',
    'chiclete',
    'refrigerante',
    'cerveja',
    'vinho',
  ],
  solid_cut_sliced: [
    'sanduiche',
    'hamburguer',
    'hot pocket',
    'pizza',
    'lasanha',
    'nuggets',
    'empanado',
    'coxinha',
    'esfiha',
    'pastel',
    'empada',
    'wrap',
    'burrito',
    'torta',
    'macarrao instantaneo',
    'miojo',
    'refeicao pronta',
    'prato pronto',
    'risoto pronto',
    'escondidinho',
    'strogonoff pronto',
    'sopa pronta',
    'yakisoba',
    'molho pronto',
    'caldo em cubos',
    'caldo em po',
    'em po',
    'po para',
    'capsula',
    'suco',
    'nectar',
    'refrigerante',
    'cerveja',
    'vinho',
    'petisco',
    'sache gato',
    'sache cao',
    'racao',
  ],
  fresh_in_natura: [
    'sanduiche',
    'hamburguer',
    'hot pocket',
    'pizza',
    'lasanha',
    'salgadinho',
    'chips',
    'biscoito',
    'bolacha',
    'nuggets',
    'empanado',
    'coxinha',
    'esfiha',
    'pastel',
    'empada',
    'torta',
    'pao',
    'paes',
    'paozinho',
    'baguete',
    'torrada',
    'focaccia',
    'bolo',
    'macarrao',
    'pate',
    'pasta de',
    'tempero pronto',
    'suco',
    'nectar',
    'refrigerante',
    'cerveja',
    'vinho',
    'geleia',
    'compota',
    'bala',
    'chiclete',
    'sorvete',
    'picole',
    'iogurte',
    'desidratad',
    'em po',
    'po para',
    'capsula',
    'essencia',
    'molho',
    'caldo em cubos',
    'caldo em po',
  ],
  liquid_rtd: [
    'em po',
    'po para',
    'mistura para',
    'capsula',
    'sache de cha',
    'saquinho',
    'erva seca',
    'bala',
    'chiclete',
    'biscoito',
    'bolacha',
    'salgadinho',
    'chips',
    'chocolate em barra',
    'sanduiche',
    'hamburguer',
    'hot pocket',
    'pizza',
    'lasanha',
    'torta',
    'nuggets',
    'empanado',
    'corporal',
    'capilar',
    'shampoo',
    'sabonete',
    'detergente',
  ],
  dry_powder_granule: [
    'pronto para beber',
    'refrigerante',
    'suco',
    'nectar',
    'cerveja',
    'vinho',
    'sanduiche',
    'hamburguer',
    'hot pocket',
    'pizza',
    'lasanha',
    'coxinha',
    'esfiha',
    'pastel',
    'empada',
    'sorvete',
    'picole',
    'iogurte',
    'biscoito recheado',
    'salgadinho',
    'chips',
    'capsula',
    'nuggets',
    'empanado',
    'refeicao pronta',
    'prato pronto',
    'risoto pronto',
    'strogonoff pronto',
  ],
  capsule_pod: [
    'em graos',
    'soluvel',
    'filtro de papel',
    'garrafa pet',
    'pronto para beber',
    'biscoito',
    'sanduiche',
    'pizza',
    'lasanha',
  ],
  frozen_prepared: ['racao', 'uso veterinario', 'detergente', 'shampoo', 'corporal', 'capilar'],
  non_food: [],
};

export interface OccasionSkuCompatibilityResult {
  compatible: boolean;
  reason: 'ok' | 'negative_keyword' | 'flavor_derivative' | 'culinary_form_mismatch';
  matched_term: string | null;
}

/**
 * Avalia compatibilidade geral (zero hardcoding) de um SKU com um nó de taxonomia:
 * 1) Regras comerciais da taxonomia (`negative_keywords` / `excluded_terms` persistidos + derivados);
 * 2) Contaminação por sabor/acompanhamento (`sabor <ingrediente do nó>`);
 * 3) Compatibilidade com `culinary_form_class` do nó (protegida pela assinatura do próprio nó).
 */
export function evaluateOccasionSkuCompatibility(
  storeProductName: string,
  taxonomyNode: DiscoveryTaxonomyNode,
  overrideCulinaryFormClass?: string | null,
): OccasionSkuCompatibilityResult {
  const normalizedName = normalizeOccasionComparisonText(storeProductName);
  if (!normalizedName) {
    return { compatible: false, reason: 'negative_keyword', matched_term: 'empty_name' };
  }

  const effectiveFormClass =
    normalizeOccasionCulinaryFormClass(overrideCulinaryFormClass) ??
    normalizeOccasionCulinaryFormClass(taxonomyNode.culinary_form_class) ??
    inferPhysicalTaxonomySpecForNode({
      product_type_key: taxonomyNode.product_type_key,
      categoria_macro: taxonomyNode.category,
      subcategoria: taxonomyNode.subcategoria ?? undefined,
      produto_generico: taxonomyNode.produto_generico ?? taxonomyNode.display_name,
      product_type_label: taxonomyNode.product_type_label ?? taxonomyNode.display_name,
      onde_guardamos_efetivo: taxonomyNode.storage_location ?? undefined,
    }).culinary_form_class;

  const keySuffix = taxonomyNode.product_type_key.includes('__')
    ? taxonomyNode.product_type_key.split('__').slice(1).join(' ')
    : taxonomyNode.product_type_key;

  const strictSelfSignature = normalizeOccasionComparisonText(
    [
      taxonomyNode.product_type_key.replace(/_/g, ' '),
      taxonomyNode.display_name,
      taxonomyNode.product_type_label ?? '',
      taxonomyNode.produto_generico ?? '',
    ].join(' '),
  );

  const broadSelfSignature = normalizeOccasionComparisonText(
    [
      strictSelfSignature,
      taxonomyNode.category,
      taxonomyNode.subcategoria ?? '',
      ...(taxonomyNode.search_aliases ?? []),
    ].join(' '),
  );

  // 1) Regras comerciais da taxonomia (persistidas + derivadas por `resolveNodeNegativeKeywordsAndExcludedTerms`)
  const resolvedCommercialExclusions = resolveNodeNegativeKeywordsAndExcludedTerms({
    product_type_key: taxonomyNode.product_type_key,
    produto_generico: taxonomyNode.produto_generico ?? taxonomyNode.display_name,
    categoria_macro: taxonomyNode.category,
    subcategoria: taxonomyNode.subcategoria ?? '',
    culinary_form_class: effectiveFormClass,
    persisted_negative_keywords: taxonomyNode.negative_keywords,
    persisted_excluded_terms: taxonomyNode.excluded_terms,
  });

  const combinedExclusionTerms = Array.from(
    new Set([
      ...(taxonomyNode.negative_keywords ?? []),
      ...(taxonomyNode.excluded_terms ?? []),
      ...resolvedCommercialExclusions.negative_keywords,
      ...resolvedCommercialExclusions.excluded_terms,
    ]),
  );

  for (const rawTerm of combinedExclusionTerms) {
    const termNorm = normalizeOccasionComparisonText(rawTerm);
    if (!termNorm) continue;
    if (containsWholeOccasionPhrase(strictSelfSignature, termNorm)) continue;
    if (containsWholeOccasionPhrase(normalizedName, termNorm)) {
      return {
        compatible: false,
        reason: 'negative_keyword',
        matched_term: termNorm,
      };
    }
  }

  // 2) Contaminação por derivado com "sabor <ingrediente do nó>" (ex.: "Salgadinho Sabor Ketchup")
  if (effectiveFormClass !== 'non_food') {
    const corePhrases = Array.from(
      new Set(
        [keySuffix, taxonomyNode.display_name, taxonomyNode.product_type_label ?? '']
          .map((value) => normalizeOccasionComparisonText(value))
          .filter((value) => value.length >= 4),
      ),
    );
    for (const corePhrase of corePhrases) {
      const flavorPhrase = `sabor ${corePhrase}`;
      if (
        !containsWholeOccasionPhrase(strictSelfSignature, 'sabor') &&
        containsWholeOccasionPhrase(normalizedName, flavorPhrase)
      ) {
        return {
          compatible: false,
          reason: 'flavor_derivative',
          matched_term: flavorPhrase,
        };
      }
    }
  }

  // 3) Compatibilidade com `culinary_form_class`
  const formIncompatibleTerms = CULINARY_FORM_INCOMPATIBLE_TERMS[effectiveFormClass] ?? [];
  for (const rawTerm of formIncompatibleTerms) {
    const termNorm = normalizeOccasionComparisonText(rawTerm);
    if (!termNorm) continue;
    if (containsWholeOccasionPhrase(broadSelfSignature, termNorm)) continue;
    if (containsWholeOccasionPhrase(normalizedName, termNorm)) {
      return {
        compatible: false,
        reason: 'culinary_form_mismatch',
        matched_term: termNorm,
      };
    }
  }

  return { compatible: true, reason: 'ok', matched_term: null };
}

export function isSkuCompatibleWithOccasionTaxonomyNode(
  storeProductName: string,
  taxonomyNode: DiscoveryTaxonomyNode,
  overrideCulinaryFormClass?: string | null,
): boolean {
  return evaluateOccasionSkuCompatibility(
    storeProductName,
    taxonomyNode,
    overrideCulinaryFormClass,
  ).compatible;
}

function resolveOccasionSkuPackMeasure(sku: HydratedOccasionSku): NormalizedQuantity | null {
  if (sku.normalized_quantity && Number.isFinite(sku.normalized_quantity.value) && sku.normalized_quantity.value > 0) {
    return sku.normalized_quantity;
  }
  const combinedText = [sku.packaging_label, sku.pack_size, sku.display_name, sku.name]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ');
  if (!combinedText) return null;
  return extractNormalizedQuantity({
    nome: combinedText,
    descricao: combinedText,
    clean_display_name: combinedText,
  });
}

function normalizePreferredEanDigits(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '').trim();
  return digits.length >= 8 && digits.length <= 14 ? digits : null;
}

export interface OccasionCoverSkuSelection {
  cover_sku: HydratedOccasionSku | null;
  preview_image_url: string | null;
  packaging_label: string | null;
  selection_reason:
    | 'preferred_ean'
    | 'culinary_form_median_pack'
    | 'fallback_first_valid_image'
    | 'none';
  median_pack_value: number | null;
  median_pack_unit: 'g' | 'ml' | 'un' | null;
}

/**
 * Seleciona o SKU de capa (`preview_image_url` e `packaging_label`) separado do `reference_price`:
 * 1) Histórico do usuário (`preferred_eans`) entre SKUs válidos com `image_url`;
 * 2) Forma culinária (`culinary_form_class`) + embalagem/peso mais próxima da mediana do nó;
 * 3) Fallback: primeiro SKU válido com `image_url` não vazia.
 */
export function selectOccasionCoverSku(params: {
  skus: ReadonlyArray<HydratedOccasionSku>;
  preferredEans?: ReadonlyArray<string> | ReadonlySet<string>;
  culinaryFormClass?: string | null;
  taxonomyNode?: DiscoveryTaxonomyNode;
}): OccasionCoverSkuSelection {
  const validImageSkus = params.skus.filter((sku) => {
    const img = (sku.preview_image_url || sku.image_url || '').trim();
    return img.length > 0;
  });

  if (validImageSkus.length === 0) {
    return {
      cover_sku: null,
      preview_image_url: null,
      packaging_label: null,
      selection_reason: 'none',
      median_pack_value: null,
      median_pack_unit: null,
    };
  }

  const preferredEanSet = new Set<string>();
  if (params.preferredEans) {
    for (const raw of params.preferredEans) {
      const normalized = normalizePreferredEanDigits(raw);
      if (normalized) preferredEanSet.add(normalized);
    }
  }

  const effectiveCulinaryForm =
    params.culinaryFormClass ?? params.taxonomyNode?.culinary_form_class ?? null;

  const isCulinaryCompatible = (sku: HydratedOccasionSku): boolean => {
    if (!params.taxonomyNode) return true;
    return isSkuCompatibleWithOccasionTaxonomyNode(
      sku.display_name || sku.name,
      params.taxonomyNode,
      effectiveCulinaryForm,
    );
  };

  const getSkuImage = (sku: HydratedOccasionSku): string =>
    (sku.preview_image_url || sku.image_url || '').trim();

  // 1) Histórico do usuário (`preferred_eans`)
  if (preferredEanSet.size > 0) {
    const preferredMatches = validImageSkus.filter((sku) => {
      const gtinNorm = normalizePreferredEanDigits(sku.gtin);
      const eanNorm = normalizePreferredEanDigits(sku.ean);
      return (
        (gtinNorm !== null && preferredEanSet.has(gtinNorm)) ||
        (eanNorm !== null && preferredEanSet.has(eanNorm))
      );
    });

    if (preferredMatches.length > 0) {
      const sortedPreferred = [...preferredMatches].sort((a, b) => {
        const aCompat = isCulinaryCompatible(a) ? 1 : 0;
        const bCompat = isCulinaryCompatible(b) ? 1 : 0;
        if (bCompat !== aCompat) return bCompat - aCompat;
        if (b.available_stores.length !== a.available_stores.length) {
          return b.available_stores.length - a.available_stores.length;
        }
        if (a.reference_price_cents !== b.reference_price_cents) {
          return a.reference_price_cents - b.reference_price_cents;
        }
        return a.product_id.localeCompare(b.product_id);
      });
      const winner = sortedPreferred[0]!;
      return {
        cover_sku: winner,
        preview_image_url: getSkuImage(winner),
        packaging_label: winner.packaging_label ?? winner.pack_size ?? null,
        selection_reason: 'preferred_ean',
        median_pack_value: null,
        median_pack_unit: null,
      };
    }
  }

  // 2) Forma culinária + embalagem mais próxima da mediana do nó
  const compatiblePool = validImageSkus.filter(isCulinaryCompatible);
  const candidatePool = compatiblePool.length > 0 ? compatiblePool : validImageSkus;

  const measuredByUnit = new Map<
    'g' | 'ml' | 'un',
    Array<{ sku: HydratedOccasionSku; value: number }>
  >();

  for (const sku of candidatePool) {
    const measure = resolveOccasionSkuPackMeasure(sku);
    if (!measure) continue;
    const list = measuredByUnit.get(measure.unit);
    if (list) list.push({ sku, value: measure.value });
    else measuredByUnit.set(measure.unit, [{ sku, value: measure.value }]);
  }

  let dominantUnit: 'g' | 'ml' | 'un' | null = null;
  let dominantEntries: Array<{ sku: HydratedOccasionSku; value: number }> = [];
  const unitTiePriority: Record<'g' | 'ml' | 'un', number> = { g: 3, ml: 2, un: 1 };

  for (const [unit, entries] of measuredByUnit.entries()) {
    if (
      entries.length > dominantEntries.length ||
      (entries.length === dominantEntries.length &&
        dominantUnit !== null &&
        unitTiePriority[unit] > unitTiePriority[dominantUnit])
    ) {
      dominantUnit = unit;
      dominantEntries = entries;
    }
  }

  if (dominantUnit !== null && dominantEntries.length > 0) {
    const sortedValues = dominantEntries
      .map((entry) => entry.value)
      .sort((a, b) => a - b);
    const mid = Math.floor(sortedValues.length / 2);
    const median =
      sortedValues.length % 2 === 1
        ? sortedValues[mid]!
        : (sortedValues[mid - 1]! + sortedValues[mid]!) / 2;

    const rankedByMedian = [...dominantEntries].sort((a, b) => {
      const aDist = Math.abs(a.value - median);
      const bDist = Math.abs(b.value - median);
      if (Math.abs(aDist - bDist) > 1e-6) return aDist - bDist;
      if (b.sku.available_stores.length !== a.sku.available_stores.length) {
        return b.sku.available_stores.length - a.sku.available_stores.length;
      }
      if (a.sku.reference_price_cents !== b.sku.reference_price_cents) {
        return a.sku.reference_price_cents - b.sku.reference_price_cents;
      }
      return a.sku.product_id.localeCompare(b.sku.product_id);
    });

    const winner = rankedByMedian[0]!.sku;
    return {
      cover_sku: winner,
      preview_image_url: getSkuImage(winner),
      packaging_label: winner.packaging_label ?? winner.pack_size ?? null,
      selection_reason: 'culinary_form_median_pack',
      median_pack_value: median,
      median_pack_unit: dominantUnit,
    };
  }

  // 3) Fallback: primeiro SKU válido com imagem não vazia
  const fallbackWinner = candidatePool[0]!;
  return {
    cover_sku: fallbackWinner,
    preview_image_url: getSkuImage(fallbackWinner),
    packaging_label: fallbackWinner.packaging_label ?? fallbackWinner.pack_size ?? null,
    selection_reason: 'fallback_first_valid_image',
    median_pack_value: null,
    median_pack_unit: null,
  };
}

/**
 * Hidratador determinístico de SKUs para Descobertas — Ocasiões (Zero IA, `N = 6 × n`):
 * - Descarta defensivamente qualquer `product_type_key` fora da whitelist ativa;
 * - Consulta `store_sku_index` (`mapped_product_type_key == key`, `in_stock == true`);
 * - Descarta estritamente SKUs sem preço válido (`<= 0`) ou sem imagem HTTPS limpa;
 * - Aplica filtro geral de compatibilidade (`negative_keywords` / `excluded_terms` + `culinary_form_class`);
 * - Aplica filtro determinístico de restrições médicas/domiciliares (`contains_tags` + `dietary_attributes`);
 * - Seleciona até `maxSkusPerNetwork` (padrão `6`) SKUs por rede com estoque (`n <= 4`, até 24 brutos/nó)
 *   com ordenação determinística tolerante a `updated_at` nulo/inválido;
 * - Deduplica/mescla entre redes por GTIN válido (ou nome+gramatura normalizados / `network::store_sku_id`);
 * - Calcula `reference_price` mínimo em reais (compatível com `discovery_catalog`) e `reference_price_cents` inteiro;
 * - Seleciona o SKU de capa (`preview_image_url` e `packaging_label`) separado do `reference_price`:
 *   1) `preferred_eans`; 2) `culinary_form_class` + embalagem mediana; 3) fallback primeiro SKU válido com imagem.
 */
export async function hydrateOccasionTaxonomyKeysFromStoreSkuIndex(params: {
  productTypeKeys: ReadonlyArray<string>;
  activeWhitelistByKey: ReadonlyMap<string, DiscoveryTaxonomyNode>;
  store: Pick<DiscoveryGraphStore, 'listInStockSkusByTaxonomyKeys'>;
  restrictions?: HouseholdDiscoveryRestrictions;
  preferredEans?: ReadonlyArray<string>;
  preferredEansByKey?: ReadonlyMap<string, ReadonlyArray<string>>;
  networks?: ReadonlyArray<SupportedRetailerSlug>;
  excludeGtins?: ReadonlyArray<string>;
  excludeSkuIds?: ReadonlyArray<string>;
  nowDate?: Date;
  maxSkusPerNetwork?: number;
}): Promise<HydrateOccasionTaxonomyResult> {
  const maxSkusPerNetwork = Math.max(
    1,
    Math.min(
      MAX_OCCASION_SKUS_PER_NETWORK,
      Math.floor(params.maxSkusPerNetwork ?? DEFAULT_OCCASION_SKUS_PER_NETWORK),
    ),
  );
  const nowDate = params.nowDate ?? new Date();
  const nowMs = nowDate.getTime();
  const activeRetailers = getActiveRetailerSlugs();
  const requestedNetworks = (params.networks ?? [])
    .map((n) => normalizeRetailerSlug(n))
    .filter((n): n is SupportedRetailerSlug => Boolean(n && activeRetailers.includes(n)));
  const activeOccasionRetailers: SupportedRetailerSlug[] =
    requestedNetworks.length > 0 ? Array.from(new Set(requestedNetworks)) : [...activeRetailers];
  const allowedNetworkSet = new Set<SupportedRetailerSlug>(activeOccasionRetailers);

  const excludeGtinsSet = new Set(
    (params.excludeGtins ?? [])
      .map((e) => e.replace(/\D/g, '').trim())
      .filter((e) => e.length >= 8),
  );
  const excludeSkuIdsSet = new Set(
    (params.excludeSkuIds ?? []).map((id) => id.trim()).filter(Boolean),
  );

  const uniqueRequestedKeys: string[] = [];
  const seenRequested = new Set<string>();
  for (const raw of params.productTypeKeys) {
    const key = raw.trim().toLowerCase();
    if (!key || seenRequested.has(key)) continue;
    seenRequested.add(key);
    uniqueRequestedKeys.push(key);
  }

  const validKeys: string[] = [];
  const discardedOutOfWhitelist: string[] = [];
  for (const key of uniqueRequestedKeys) {
    if (params.activeWhitelistByKey.has(key)) {
      validKeys.push(key);
    } else {
      discardedOutOfWhitelist.push(key);
    }
  }

  const nodesByKey = new Map<string, HydratedOccasionNodeResult>();
  const prunedEmptyKeys: string[] = [];
  let totalRawSelected = 0;
  let totalHydratedSkus = 0;

  if (validKeys.length === 0 || !params.store.listInStockSkusByTaxonomyKeys) {
    return {
      nodes_by_key: nodesByKey,
      discarded_out_of_whitelist_keys: discardedOutOfWhitelist,
      pruned_empty_keys: validKeys,
      total_raw_skus_selected: 0,
      total_hydrated_skus: 0,
    };
  }

  const globalPreferredEans = (params.preferredEans ?? [])
    .map((e) => normalizePreferredEanDigits(e))
    .filter((e): e is string => e !== null);

  // Quando o usuário restringiu a 1 única rede, aproveita o índice composto (mapped_product_type_key, network, in_stock)
  const rawSkus = await params.store.listInStockSkusByTaxonomyKeys(
    validKeys,
    activeOccasionRetailers.length === 1 ? { network: activeOccasionRetailers[0] } : undefined,
  );
  const rawByKey = new Map<string, StoreSkuIndexRawRecord[]>();
  for (const sku of rawSkus) {
    const key = sku.mapped_product_type_key.trim().toLowerCase();
    if (!key) continue;
    const arr = rawByKey.get(key);
    if (arr) arr.push(sku);
    else rawByKey.set(key, [sku]);
  }

  interface EligibleRawSku {
    sku: StoreSkuIndexRawRecord;
    cleanImage: string;
    displayName: string;
    brand: string | null;
    gtin: string | null;
    soldByWeight: boolean;
    quantity: NormalizedQuantity | null;
    packagingLabel: string | null;
    dietaryAttributes: DietaryAttribute[];
    containsTags: OccasionContainsTag[];
    pricing: NonNullable<ReturnType<typeof computeSkuPriceBreakdown>>;
    ranking: DiscoveryRankingBreakdown;
    updatedAtMs: number;
    updatedAtIso: string | null;
  }

  for (const key of validKeys) {
    const taxonomyNode = params.activeWhitelistByKey.get(key)!;
    const candidatesForKey = rawByKey.get(key) ?? [];
    const gtinNetworkPresence = buildGtinNetworkPresenceMap(candidatesForKey);

    const keySpecificPreferredEans = (params.preferredEansByKey?.get(key) ?? [])
      .map((e) => normalizePreferredEanDigits(e))
      .filter((e): e is string => e !== null);
    const preferredEanSet = new Set<string>([...globalPreferredEans, ...keySpecificPreferredEans]);

    let filteredByRestrictionsCount = 0;
    let discardedInvalidPriceOrImageCount = 0;
    let discardedIncompatibleCount = 0;

    const byNetwork = new Map<SupportedRetailerSlug, EligibleRawSku[]>();

    for (const sku of candidatesForKey) {
      if (sku.in_stock !== true) continue;
      const network = normalizeRetailerSlug(sku.network);
      if (!network || !allowedNetworkSet.has(network)) continue;

      const displayName = sku.store_product_name.trim();
      if (!displayName) {
        discardedInvalidPriceOrImageCount += 1;
        continue;
      }

      // Camada 1 compartilhada (Higiene): estoque, preço > 0, foto válida, exclusão carrinho,
      // trava sazonal (Natal nov–dez; Páscoa mar–abr) e teto de sanidade > R$ 300 (exceto vinhos/destilados).
      const hygiene = evaluateDiscoveryHygiene(
        {
          in_stock: sku.in_stock,
          price: sku.price,
          regular_price: sku.regular_price,
          promo_price: sku.promo_price,
          loyalty_price: sku.loyalty_price,
          image_url: sku.image_url,
          gtin: sku.gtin,
          store_sku_id: sku.store_sku_id,
          product_id: sku.product_id,
          id: sku.id,
          network,
          store_product_name: displayName,
          mapped_product_type_key: key,
        },
        {
          nowDate,
          excludeGtins: excludeGtinsSet,
          excludeSkuIds: excludeSkuIdsSet,
        },
      );
      if (!hygiene.ok) {
        if (hygiene.reason === 'invalid_price' || hygiene.reason === 'invalid_image') {
          discardedInvalidPriceOrImageCount += 1;
        } else if (hygiene.reason === 'out_of_season' || hygiene.reason === 'price_above_cap') {
          discardedIncompatibleCount += 1;
        }
        continue;
      }

      const cleanImage = isCleanShowcaseImageUrl(sku.image_url) ?? hygiene.cleanImageUrl;
      const pricing = computeSkuPriceBreakdown(sku);
      if (!cleanImage || !pricing) {
        discardedInvalidPriceOrImageCount += 1;
        continue;
      }

      // Filtro geral de compatibilidade com a taxonomia (`negative_keywords` + `culinary_form_class`)
      const compatibility = evaluateOccasionSkuCompatibility(displayName, taxonomyNode);
      if (!compatibility.compatible) {
        discardedIncompatibleCount += 1;
        continue;
      }

      const gtin = extractValidIndustrializedGtin(sku.gtin);
      const pseudoCatalogDoc: SimilarityCatalogProduct = {
        id: sku.product_id || sku.id,
        ean: gtin,
        gtin,
        sku: sku.store_sku_id,
        nome: displayName,
        descricao: displayName,
        clean_display_name: displayName,
        marca: sku.brand ?? null,
        unidade_efetiva: sku.measurement_unit ?? null,
        product_type_key: key,
      };

      const dietaryAttributes = extractDietaryAttributes(pseudoCatalogDoc);
      const containsTags = inferDiscoveryContainsTags(
        key,
        displayName,
        dietaryAttributes,
        sku.contains_tags,
      );

      if (
        !isProductAllowedByHouseholdRestrictions(
          pseudoCatalogDoc,
          key,
          dietaryAttributes,
          params.restrictions,
        ) ||
        !isContainsTagsAllowedByRestrictions(containsTags, params.restrictions)
      ) {
        filteredByRestrictionsCount += 1;
        continue;
      }

      const soldByWeight = isKgUnitString(sku.measurement_unit);
      const quantity = soldByWeight ? null : extractNormalizedQuantity(pseudoCatalogDoc);
      const packagingLabel = formatPackSize(pseudoCatalogDoc, quantity, soldByWeight);
      const updatedAtMs = parseSafeTimestampMs(sku.updated_at);
      const updatedAtIso = formatSafeIsoTimestamp(sku.updated_at);

      // Camada 2 compartilhada (Ranking Determinístico): oferta real 10–50% + Curva A + frescor 48h
      const ranking = scoreDiscoveryCandidate(
        {
          price: pricing.minValidPrice,
          regular_price: pricing.regularPrice,
          promo_price: pricing.promoPrice,
          category_rank: sku.category_rank ?? null,
          gtin,
          last_seen_at: sku.last_seen_at ?? sku.updated_at ?? null,
          updated_at: sku.updated_at ?? null,
        },
        {
          nowMs,
          gtinNetworkCountByGtin: gtinNetworkPresence,
        },
      );

      const entry: EligibleRawSku = {
        sku: { ...sku, network },
        cleanImage,
        displayName,
        brand: normalizeBrand(sku.brand),
        gtin,
        soldByWeight,
        quantity,
        packagingLabel,
        dietaryAttributes,
        containsTags,
        pricing,
        ranking,
        updatedAtMs,
        updatedAtIso,
      };

      const list = byNetwork.get(network);
      if (list) list.push(entry);
      else byNetwork.set(network, [entry]);
    }

    const computeEligibleMergeKey = (item: EligibleRawSku): string => {
      const normalizedName = normalizeCommercialNameKey(item.displayName);
      const weightKey = buildSkuNormalizedWeightKey(item.quantity, item.soldByWeight);
      return item.gtin
        ? `gtin:${item.gtin}`
        : normalizedName && weightKey
          ? `namepack:${normalizedName}::${weightKey}`
          : `sku:${item.sku.network}::${item.sku.store_sku_id}`;
    };

    // Seleciona até `maxSkusPerNetwork` (6) SKUs únicos por rede com estoque (N = 6 × n, n <= 4),
    // ordenados pelo motor determinístico Curva A + diversidade de marca (1 SKU/marca primeiro)
    // e deduplicados intra-rede ANTES do corte para não desperdiçar cota da rede.
    const selectedRawAcrossNetworks: EligibleRawSku[] = [];
    const networksWithStock: SupportedRetailerSlug[] = [];

    for (const network of activeOccasionRetailers) {
      const list = byNetwork.get(network);
      if (!list || list.length === 0) continue;
      networksWithStock.push(network);
      list.sort((a, b) => {
        const aPref = a.gtin && preferredEanSet.has(a.gtin) ? 1 : 0;
        const bPref = b.gtin && preferredEanSet.has(b.gtin) ? 1 : 0;
        if (bPref !== aPref) return bPref - aPref;
        const rankCmp = compareDiscoveryRankingBreakdowns(a.ranking, b.ranking);
        if (rankCmp !== 0) return rankCmp;
        if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
        if (a.pricing.minValidPrice !== b.pricing.minValidPrice) {
          return a.pricing.minValidPrice - b.pricing.minValidPrice;
        }
        return a.sku.store_sku_id.localeCompare(b.sku.store_sku_id);
      });

      const dedupedForNetwork: EligibleRawSku[] = [];
      const seenMergeKeysInNetwork = new Map<string, number>();
      for (const item of list) {
        const mergeKey = computeEligibleMergeKey(item);
        const existingIdx = seenMergeKeysInNetwork.get(mergeKey);
        if (existingIdx === undefined) {
          seenMergeKeysInNetwork.set(mergeKey, dedupedForNetwork.length);
          dedupedForNetwork.push(item);
        } else {
          const prev = dedupedForNetwork[existingIdx]!;
          const itemPref = item.gtin && preferredEanSet.has(item.gtin) ? 1 : 0;
          const prevPref = prev.gtin && preferredEanSet.has(prev.gtin) ? 1 : 0;
          const shouldReplace =
            itemPref > prevPref ||
            (itemPref === prevPref && item.pricing.minValidPrice < prev.pricing.minValidPrice) ||
            (itemPref === prevPref &&
              item.pricing.minValidPrice === prev.pricing.minValidPrice &&
              item.updatedAtMs > prev.updatedAtMs);
          if (shouldReplace) {
            dedupedForNetwork[existingIdx] = item;
          }
        }
      }

      // Camada 3 (Diversidade de marca intra-chave): prioriza 1 SKU por marca distinta no primeiro passe
      // e só completa até `maxSkusPerNetwork` se houver menos marcas distintas disponíveis.
      const diverseSelection: EligibleRawSku[] = [];
      const overflowSameBrand: EligibleRawSku[] = [];
      const seenBrandsInNetwork = new Set<string>();
      for (const item of dedupedForNetwork) {
        const brandKey = normalizeShowcaseBrandKey(item.brand);
        if (!brandKey || !seenBrandsInNetwork.has(brandKey)) {
          if (brandKey) seenBrandsInNetwork.add(brandKey);
          diverseSelection.push(item);
          if (diverseSelection.length >= maxSkusPerNetwork) break;
        } else {
          overflowSameBrand.push(item);
        }
      }
      if (diverseSelection.length < maxSkusPerNetwork && overflowSameBrand.length > 0) {
        diverseSelection.push(
          ...overflowSameBrand.slice(0, maxSkusPerNetwork - diverseSelection.length),
        );
      }

      selectedRawAcrossNetworks.push(...diverseSelection);
    }

    totalRawSelected += selectedRawAcrossNetworks.length;

    // Deduplicação / mesclagem cross-network:
    // 1) GTIN GS1 válido; 2) nome + gramatura normalizados (ex.: St. Marche sem GTIN); 3) network::store_sku_id
    const mergedGroups = new Map<string, EligibleRawSku[]>();
    for (const item of selectedRawAcrossNetworks) {
      const mergeKey = computeEligibleMergeKey(item);
      const group = mergedGroups.get(mergeKey);
      if (group) group.push(item);
      else mergedGroups.set(mergeKey, [item]);
    }

    const hydratedSkus: HydratedOccasionSku[] = [];
    const rankingByMergeKey = new Map<string, DiscoveryRankingBreakdown>();
    for (const [mergeKey, group] of mergedGroups.entries()) {
      const bestByNetwork = new Map<SupportedRetailerSlug, EligibleRawSku>();
      for (const candidate of group) {
        const prev = bestByNetwork.get(candidate.sku.network);
        if (
          !prev ||
          candidate.pricing.minValidPrice < prev.pricing.minValidPrice ||
          (candidate.pricing.minValidPrice === prev.pricing.minValidPrice &&
            candidate.updatedAtMs > prev.updatedAtMs)
        ) {
          bestByNetwork.set(candidate.sku.network, candidate);
        }
      }

      let bestGroupRanking = group[0]!.ranking;
      for (const cand of group) {
        if (compareDiscoveryRankingBreakdowns(cand.ranking, bestGroupRanking) < 0) {
          bestGroupRanking = cand.ranking;
        }
      }
      rankingByMergeKey.set(mergeKey, bestGroupRanking);

      const offersWithSource = Array.from(bestByNetwork.values()).map((entry) => {
        const unitCalc = entry.soldByWeight
          ? { unit_price: entry.pricing.minValidPrice, unit_price_label: 'R$/kg' as const }
          : computeUnitPrice(entry.pricing.minValidPrice, entry.quantity);
        const offer: HydratedOccasionStoreOffer = {
          rede: RETAILER_LABEL_BY_SLUG[entry.sku.network] ?? entry.sku.network,
          rede_slug: entry.sku.network,
          store_sku_id: entry.sku.store_sku_id,
          effective_price: entry.pricing.effectivePrice,
          regular_price: entry.pricing.regularPrice,
          promo_price: entry.pricing.promoPrice,
          loyalty_price: entry.pricing.loyaltyPrice,
          min_valid_price: entry.pricing.minValidPrice,
          discount_percent: entry.pricing.discountPercent,
          unit_price: unitCalc?.unit_price ?? null,
          unit_price_label: unitCalc?.unit_price_label ?? null,
          source_url: entry.sku.product_url ?? null,
          image_url: entry.cleanImage,
          updated_at: entry.updatedAtIso,
        };
        return { entry, offer };
      });

      offersWithSource.sort((a, b) => {
        if (a.offer.min_valid_price !== b.offer.min_valid_price) {
          return a.offer.min_valid_price - b.offer.min_valid_price;
        }
        return a.offer.rede_slug.localeCompare(b.offer.rede_slug);
      });

      const winner = offersWithSource[0];
      if (!winner) continue;

      const representative =
        offersWithSource.find((x) => Boolean(x.entry.gtin))?.entry ?? winner.entry;
      const referencePrice = roundCurrency(winner.offer.min_valid_price);
      const referencePriceCents = Math.round(referencePrice * 100);
      const mergedDietary = Array.from(
        new Set(group.flatMap((g) => g.dietaryAttributes)),
      );
      const mergedContains = Array.from(
        new Set(group.flatMap((g) => g.containsTags)),
      );

      hydratedSkus.push({
        product_id: representative.gtin || representative.sku.product_id || representative.sku.id,
        canonical_merge_key: mergeKey,
        ean: representative.gtin,
        gtin: representative.gtin,
        name: representative.displayName,
        display_name: representative.displayName,
        brand: representative.brand ?? offersWithSource.find((x) => x.entry.brand)?.entry.brand ?? null,
        product_type_key: key,
        image_url: winner.offer.image_url,
        preview_image_url: winner.offer.image_url,
        packaging_label:
          representative.packagingLabel ??
          offersWithSource.find((x) => x.entry.packagingLabel)?.entry.packagingLabel ??
          null,
        pack_size:
          representative.packagingLabel ??
          offersWithSource.find((x) => x.entry.packagingLabel)?.entry.packagingLabel ??
          null,
        normalized_quantity: representative.quantity,
        reference_price: referencePrice,
        reference_price_cents: referencePriceCents,
        reference_store_slug: winner.offer.rede_slug,
        available_stores: offersWithSource.map((x) => x.offer.rede_slug),
        dietary_attributes: mergedDietary,
        contains_tags: mergedContains,
        best_offer: winner.offer,
        store_offers: offersWithSource.map((x) => x.offer),
      });
    }

    // Ordenação balanceada cross-network alimentada pelo ranking determinístico compartilhado:
    // 1) Preferidos do histórico do usuário;
    // 2) SKUs presentes em múltiplas redes (ranking Curva A / oferta real -> cobertura -> menor preço);
    // 3) SKUs exclusivos de uma rede intercalados em round-robin por ranking Curva A e preço.
    const compareHydratedByShowcaseScore = (a: HydratedOccasionSku, b: HydratedOccasionSku): number => {
      const aRank = rankingByMergeKey.get(a.canonical_merge_key);
      const bRank = rankingByMergeKey.get(b.canonical_merge_key);
      if (aRank && bRank) {
        const scoreCmp = compareDiscoveryRankingBreakdowns(aRank, bRank);
        if (scoreCmp !== 0) return scoreCmp;
      }
      if (b.available_stores.length !== a.available_stores.length) {
        return b.available_stores.length - a.available_stores.length;
      }
      if (a.reference_price_cents !== b.reference_price_cents) {
        return a.reference_price_cents - b.reference_price_cents;
      }
      return a.product_id.localeCompare(b.product_id);
    };

    const preferredTier: HydratedOccasionSku[] = [];
    const multiStoreTier: HydratedOccasionSku[] = [];
    const singleStoreByNetwork = new Map<SupportedRetailerSlug, HydratedOccasionSku[]>();

    for (const sku of hydratedSkus) {
      if (sku.gtin && preferredEanSet.has(sku.gtin)) {
        preferredTier.push(sku);
      } else if (sku.available_stores.length > 1) {
        multiStoreTier.push(sku);
      } else {
        const net = sku.reference_store_slug;
        const bucket = singleStoreByNetwork.get(net);
        if (bucket) bucket.push(sku);
        else singleStoreByNetwork.set(net, [sku]);
      }
    }

    preferredTier.sort(compareHydratedByShowcaseScore);
    multiStoreTier.sort(compareHydratedByShowcaseScore);

    let maxSingleBucketLen = 0;
    for (const bucket of singleStoreByNetwork.values()) {
      bucket.sort(compareHydratedByShowcaseScore);
      if (bucket.length > maxSingleBucketLen) {
        maxSingleBucketLen = bucket.length;
      }
    }

    const roundRobinSingleTier: HydratedOccasionSku[] = [];
    for (let round = 0; round < maxSingleBucketLen; round += 1) {
      const roundItems: HydratedOccasionSku[] = [];
      for (const network of activeOccasionRetailers) {
        const item = singleStoreByNetwork.get(network)?.[round];
        if (item) roundItems.push(item);
      }
      roundItems.sort(compareHydratedByShowcaseScore);
      roundRobinSingleTier.push(...roundItems);
    }

    hydratedSkus.length = 0;
    hydratedSkus.push(...preferredTier, ...multiStoreTier, ...roundRobinSingleTier);

    if (hydratedSkus.length === 0) {
      prunedEmptyKeys.push(key);
      continue;
    }

    totalHydratedSkus += hydratedSkus.length;

    // `reference_price` permanece estritamente o menor preço válido do nó ("A partir de R$ X")
    let minPriceSku = hydratedSkus[0]!;
    for (const sku of hydratedSkus) {
      if (sku.reference_price_cents < minPriceSku.reference_price_cents) {
        minPriceSku = sku;
      }
    }

    // SKU de capa (`preview_image_url` e `packaging_label`) desacoplado do `reference_price`
    const coverSelection = selectOccasionCoverSku({
      skus: hydratedSkus,
      preferredEans: preferredEanSet,
      culinaryFormClass: taxonomyNode.culinary_form_class,
      taxonomyNode,
    });

    const nodeContainsTags = Array.from(
      new Set(hydratedSkus.flatMap((s) => s.contains_tags)),
    );

    nodesByKey.set(key, {
      product_type_key: key,
      taxonomy_node: taxonomyNode,
      networks_with_stock: networksWithStock,
      raw_selected_count: selectedRawAcrossNetworks.length,
      filtered_by_restrictions_count: filteredByRestrictionsCount,
      discarded_invalid_price_or_image_count: discardedInvalidPriceOrImageCount,
      discarded_incompatible_count: discardedIncompatibleCount,
      reference_price: minPriceSku.reference_price,
      reference_price_cents: minPriceSku.reference_price_cents,
      reference_store_slug: minPriceSku.reference_store_slug,
      preview_image_url: coverSelection.preview_image_url ?? hydratedSkus[0]!.preview_image_url,
      packaging_label: coverSelection.packaging_label ?? hydratedSkus[0]!.packaging_label,
      contains_tags: nodeContainsTags,
      skus: hydratedSkus,
    });
  }

  return {
    nodes_by_key: nodesByKey,
    discarded_out_of_whitelist_keys: discardedOutOfWhitelist,
    pruned_empty_keys: prunedEmptyKeys,
    total_raw_skus_selected: totalRawSelected,
    total_hydrated_skus: totalHydratedSkus,
  };
}

// =============================================================================
// 2. CANDIDATOS DO GRAFO POR NÓ DE TAXONOMIA (OCASIÕES — PRÉ-COTAÇÃO)
// =============================================================================

export async function getOccasionCandidatesByTaxonomy(
  params: {
    productTypeKeys: ReadonlyArray<string>;
    uid?: string | null;
    preferredProductIds?: ReadonlyArray<string>;
    preferredEans?: ReadonlyArray<string>;
    householdRestrictions?: HouseholdDiscoveryRestrictions;
    limitPerNode?: number;
    includeStoreOffers?: boolean;
  },
  deps?: { store?: DiscoveryGraphStore },
): Promise<GetOccasionCandidatesResult> {
  const store = deps?.store ?? new FirestoreDiscoveryGraphStore();

  // Preserva a ordem e deduplica apenas strings idênticas após trim, sem descartar chaves malformadas
  const requestedKeys: string[] = [];
  const seenRequested = new Set<string>();
  for (const raw of params.productTypeKeys) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const dedupToken = trimmed.toLowerCase();
    if (seenRequested.has(dedupToken)) continue;
    seenRequested.add(dedupToken);
    requestedKeys.push(trimmed);
    if (requestedKeys.length >= MAX_OCCASION_TAXONOMY_KEYS) break;
  }

  const limitPerNode =
    params.limitPerNode !== undefined && Number.isFinite(params.limitPerNode)
      ? Math.max(1, Math.min(MAX_OCCASION_LIMIT_PER_NODE, Math.floor(params.limitPerNode)))
      : Number.POSITIVE_INFINITY;
  const includeStoreOffers = params.includeStoreOffers !== false;

  if (requestedKeys.length === 0) {
    return {
      ok: true,
      requested_keys_count: 0,
      resolved_nodes_count: 0,
      unresolved_keys_count: 0,
      total_candidates: 0,
      nodes: [],
    };
  }

  // Passo 1: Carrega taxonomia ativa e contexto domiciliar/histórico em paralelo
  const [taxonomyNodes, userContext] = await Promise.all([
    store.listActiveTaxonomyNodes(),
    params.uid ? store.getUserDiscoveryProfileContext(params.uid) : Promise.resolve(null),
  ]);

  // Passo 2: Resolve determinísticamente cada chave solicitada contra a `product_taxonomy` ativa
  const resolutions = requestedKeys.map((rawKey) =>
    resolveCanonicalTaxonomyKey(rawKey, taxonomyNodes),
  );
  const resolvedUniqueKeys = Array.from(
    new Set(
      resolutions
        .map((r) => r.resolved_product_type_key)
        .filter((k): k is string => typeof k === 'string' && k.length > 0),
    ),
  );

  // Passo 2B (Caminho Primário): Hidratação determinística direta de `store_sku_index` (N = 6 × n, Zero IA)
  if (store.listInStockSkusByTaxonomyKeys) {
    const activeWhitelistByKey = new Map(
      taxonomyNodes.map((n) => [n.product_type_key.trim().toLowerCase(), n]),
    );
    const effectiveRestrictions =
      params.householdRestrictions ?? userContext?.household_restrictions;
    const preferredEansCombined = Array.from(
      new Set([
        ...(params.preferredEans ?? []),
        ...(userContext?.history_skus.map((h) => h.ean).filter((e): e is string => Boolean(e)) ?? []),
      ]),
    );

    const hydration = await hydrateOccasionTaxonomyKeysFromStoreSkuIndex({
      productTypeKeys: resolvedUniqueKeys,
      activeWhitelistByKey,
      store,
      restrictions: effectiveRestrictions,
      preferredEans: preferredEansCombined,
    });

    const nodeResults: OccasionTaxonomyNodeCandidates[] = [];
    let totalCandidates = 0;

    for (const resolution of resolutions) {
      const resolvedKey = resolution.resolved_product_type_key;
      if (!resolvedKey) {
        nodeResults.push({
          requested_key: resolution.requested_key,
          resolved_product_type_key: null,
          resolution_status: 'unresolved',
          product_type_key: resolution.requested_key,
          taxonomy_node: null,
          has_user_history: false,
          catalog_fallback_used: false,
          filtered_by_household_restrictions_count: 0,
          seed_product_ids: [],
          total_candidates: 0,
          candidates: [],
        });
        continue;
      }

      const hydratedNode = hydration.nodes_by_key.get(resolvedKey);
      const slicedSkus = (hydratedNode?.skus ?? []).slice(0, limitPerNode);
      const prefSet = new Set(preferredEansCombined.map((e) => e.replace(/\D/g, '').trim()));
      const candidates: OccasionGraphCandidate[] = slicedSkus.map((sku, idx) => {
        const matchedHistory = Boolean(sku.ean && prefSet.has(sku.ean));
        return {
          product_id: sku.product_id,
          ean: sku.ean,
          name: sku.name,
          brand: sku.brand,
          image_url: sku.image_url,
          preview_image_url: sku.preview_image_url,
          has_clean_image: true,
          has_active_offer: true,
          candidate_source: 'store_sku_index',
          pack_size: sku.pack_size,
          packaging_label: sku.packaging_label,
          normalized_quantity: sku.normalized_quantity,
          dietary_attributes: sku.dietary_attributes,
          contains_tags: sku.contains_tags,
          reference_price: sku.reference_price,
          reference_price_cents: sku.reference_price_cents,
          reference_store_slug: sku.reference_store_slug,
          product_type_key: resolvedKey,
          similarity_score: clampScore(matchedHistory ? 1 : Math.max(0.7, 0.95 - idx * 0.01)),
          relation_type: matchedHistory ? 'exact_equivalent' : 'attribute_fallback',
          reason_label: matchedHistory
            ? 'Item do seu histórico nesta categoria'
            : 'Disponível em estoque nas redes',
          matched_from_history: matchedHistory,
          source_product_id: matchedHistory ? sku.product_id : null,
          available_stores: sku.available_stores,
          best_offer: includeStoreOffers ? sku.best_offer : null,
          store_offers: includeStoreOffers ? sku.store_offers : [],
        };
      });

      const seedIds = candidates.filter((c) => c.matched_from_history).map((c) => c.product_id);
      totalCandidates += candidates.length;
      nodeResults.push({
        requested_key: resolution.requested_key,
        resolved_product_type_key: resolvedKey,
        resolution_status: resolution.resolution_status,
        product_type_key: resolvedKey,
        taxonomy_node: resolution.taxonomy_node,
        has_user_history: seedIds.length > 0,
        catalog_fallback_used: false,
        filtered_by_household_restrictions_count:
          hydratedNode?.filtered_by_restrictions_count ?? 0,
        seed_product_ids: seedIds,
        total_candidates: candidates.length,
        candidates,
      });
    }

    return {
      ok: true,
      requested_keys_count: requestedKeys.length,
      resolved_nodes_count: nodeResults.filter((n) => n.total_candidates > 0).length,
      unresolved_keys_count: nodeResults.filter((n) => n.resolution_status === 'unresolved').length,
      total_candidates: totalCandidates,
      nodes: nodeResults,
    };
  }

  // Passo 3 (Caminho legado para stores em memória sem `store_sku_index`): Consulta arestas/catálogo
  const allEdges =
    resolvedUniqueKeys.length > 0
      ? await store.listEdgesByTaxonomyKeys(resolvedUniqueKeys)
      : [];

  const allGraphProductIds = new Set<string>();
  const edgesByKey = new Map<string, ProductSimilarityEdgeDoc[]>();
  for (const edge of allEdges) {
    const key = edge.product_type_key.trim().toLowerCase();
    const list = edgesByKey.get(key);
    if (list) list.push(edge);
    else edgesByKey.set(key, [edge]);
    if (edge.source_product_id) allGraphProductIds.add(edge.source_product_id);
    if (edge.target_product_id) allGraphProductIds.add(edge.target_product_id);
  }

  // Passo 4: Fallback de catálogo para nós oficiais resolvidos que tenham 0 arestas no grafo
  const zeroEdgeResolvedKeys = resolvedUniqueKeys.filter(
    (k) => (edgesByKey.get(k)?.length ?? 0) === 0,
  );
  const [catalogById, fallbackCatalogDocs] = await Promise.all([
    store.getCatalogProductsByIds(Array.from(allGraphProductIds)),
    zeroEdgeResolvedKeys.length > 0 && store.listCatalogProductsByTaxonomyKeys
      ? store.listCatalogProductsByTaxonomyKeys(zeroEdgeResolvedKeys)
      : Promise.resolve([]),
  ]);

  const fallbackCatalogByKey = new Map<string, SimilarityCatalogProduct[]>();
  for (const doc of fallbackCatalogDocs) {
    const docKey = (doc.product_type_key ?? '').trim().toLowerCase();
    if (!docKey) continue;
    if (!catalogById.has(doc.id)) {
      catalogById.set(doc.id, doc);
    }
    const list = fallbackCatalogByKey.get(docKey);
    if (list) list.push(doc);
    else fallbackCatalogByKey.set(docKey, [doc]);
  }

  // Índice EAN -> product_ids no catálogo carregado (para casar histórico do usuário via EAN)
  const productIdsByEan = new Map<string, Set<string>>();
  for (const [id, prod] of catalogById.entries()) {
    const ean = resolveProductEan(prod);
    if (!ean) continue;
    const set = productIdsByEan.get(ean);
    if (set) set.add(id);
    else productIdsByEan.set(ean, new Set([id]));
  }

  // Ofertas das 4 redes (incluindo GTINs dos SKUs de fallback de catálogo)
  let offerIndex: OfferIndex = {
    byGtin: new Map(),
    byProductId: new Map(),
    bySku: new Map(),
  };
  if (includeStoreOffers && catalogById.size > 0) {
    const gtins: string[] = [];
    for (const prod of catalogById.values()) {
      const ean = resolveProductEan(prod);
      if (ean) gtins.push(ean);
    }
    const rawOffers = await store.listMarketOffers({
      productTypeKeys: resolvedUniqueKeys,
      gtins,
    });
    offerIndex = buildOfferIndex(rawOffers);
  }

  // Constrói conjunto de SKUs sementes do usuário (histórico + favoritos + hints explícitos)
  const explicitSeedIds = new Set(
    (params.preferredProductIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const explicitSeedEans = new Set(
    (params.preferredEans ?? []).map((e) => e.replace(/\D/g, '').trim()).filter((e) => e.length >= 8),
  );
  const userHistorySeedIds = new Set<string>(explicitSeedIds);
  const userHistorySeedEans = new Set<string>(explicitSeedEans);

  if (userContext) {
    for (const rec of userContext.history_skus) {
      if (rec.product_id) userHistorySeedIds.add(rec.product_id);
      if (rec.ean) userHistorySeedEans.add(rec.ean);
    }
  }
  for (const ean of userHistorySeedEans) {
    const ids = productIdsByEan.get(ean);
    if (ids) {
      for (const id of ids) userHistorySeedIds.add(id);
    }
  }

  const householdRestrictions = userContext?.household_restrictions;
  const nodeResults: OccasionTaxonomyNodeCandidates[] = [];
  let totalCandidates = 0;

  for (const resolution of resolutions) {
    const resolvedKey = resolution.resolved_product_type_key;
    if (!resolvedKey) {
      nodeResults.push({
        requested_key: resolution.requested_key,
        resolved_product_type_key: null,
        resolution_status: 'unresolved',
        product_type_key: resolution.requested_key,
        taxonomy_node: null,
        has_user_history: false,
        catalog_fallback_used: false,
        filtered_by_household_restrictions_count: 0,
        seed_product_ids: [],
        total_candidates: 0,
        candidates: [],
      });
      continue;
    }

    const nodeEdges = edgesByKey.get(resolvedKey) ?? [];
    const taxonomyNode = resolution.taxonomy_node;
    const isCatalogFallback = nodeEdges.length === 0;

    interface ScoredCandidateDraft {
      product_id: string;
      similarity_score: number;
      relation_type: SimilarityRelationType;
      reason_label: string;
      matched_from_history: boolean;
      source_product_id: string | null;
      incoming_degree: number;
      candidate_source: 'similarity_graph' | 'catalog_fallback';
    }

    const draftsByProductId = new Map<string, ScoredCandidateDraft>();
    const seedIdsInNode = new Set<string>();

    if (!isCatalogFallback) {
      for (const edge of nodeEdges) {
        if (userHistorySeedIds.has(edge.source_product_id)) {
          seedIdsInNode.add(edge.source_product_id);
        }
        if (userHistorySeedIds.has(edge.target_product_id)) {
          seedIdsInNode.add(edge.target_product_id);
        }
      }
      const hasUserHistory = seedIdsInNode.size > 0;

      const incomingDegree = new Map<string, number>();
      const bestIncomingEdge = new Map<string, ProductSimilarityEdgeDoc>();

      for (const edge of nodeEdges) {
        incomingDegree.set(
          edge.target_product_id,
          (incomingDegree.get(edge.target_product_id) ?? 0) + 1,
        );
        const prev = bestIncomingEdge.get(edge.target_product_id);
        if (
          !prev ||
          edge.similarity_score > prev.similarity_score ||
          (edge.similarity_score === prev.similarity_score &&
            relationSortRank(edge.relation_type) < relationSortRank(prev.relation_type))
        ) {
          bestIncomingEdge.set(edge.target_product_id, edge);
        }
      }

      let minHistoryScore = 1;
      if (hasUserHistory) {
        for (const seedId of seedIdsInNode) {
          draftsByProductId.set(seedId, {
            product_id: seedId,
            similarity_score: 1,
            relation_type: 'exact_equivalent',
            reason_label: 'Item do seu histórico nesta categoria',
            matched_from_history: true,
            source_product_id: seedId,
            incoming_degree: incomingDegree.get(seedId) ?? 1,
            candidate_source: 'similarity_graph',
          });
        }

        for (const edge of nodeEdges) {
          if (!seedIdsInNode.has(edge.source_product_id)) continue;
          const targetId = edge.target_product_id;
          if (seedIdsInNode.has(targetId)) continue;
          const existing = draftsByProductId.get(targetId);
          const score = clampScore(edge.similarity_score);
          if (!existing || score > existing.similarity_score) {
            draftsByProductId.set(targetId, {
              product_id: targetId,
              similarity_score: score,
              relation_type: edge.relation_type,
              reason_label: edge.reason_label || 'Similar ao item do seu histórico',
              matched_from_history: true,
              source_product_id: edge.source_product_id,
              incoming_degree: incomingDegree.get(targetId) ?? 1,
              candidate_source: 'similarity_graph',
            });
            if (score < minHistoryScore) minHistoryScore = score;
          }
        }
      }

      const maxDegree = Math.max(1, ...Array.from(incomingDegree.values()));
      for (const [targetId, edge] of bestIncomingEdge.entries()) {
        if (draftsByProductId.has(targetId)) continue;
        const deg = incomingDegree.get(targetId) ?? 1;
        const centralityBonus = (deg / maxDegree) * 0.02;
        const rawScore = hasUserHistory
          ? clampScore(
              Math.min(minHistoryScore - 0.01, edge.similarity_score * 0.85 + centralityBonus * 0.5),
            )
          : clampScore(edge.similarity_score + centralityBonus);

        draftsByProductId.set(targetId, {
          product_id: targetId,
          similarity_score: rawScore,
          relation_type: edge.relation_type,
          reason_label: edge.reason_label || 'Opção central do grafo nesta categoria',
          matched_from_history: false,
          source_product_id: edge.source_product_id,
          incoming_degree: deg,
          candidate_source: 'similarity_graph',
        });
      }
    } else {
      // Fallback automático para global_products_catalog quando o nó válido tem 0 arestas no grafo
      const fallbackDocs = fallbackCatalogByKey.get(resolvedKey) ?? [];
      for (const doc of fallbackDocs) {
        const isSeed = userHistorySeedIds.has(doc.id);
        if (isSeed) seedIdsInNode.add(doc.id);
        draftsByProductId.set(doc.id, {
          product_id: doc.id,
          similarity_score: isSeed ? 1 : 0.78,
          relation_type: isSeed ? 'exact_equivalent' : 'attribute_fallback',
          reason_label: isSeed
            ? 'Item do seu histórico nesta categoria'
            : 'Opção ativa do catálogo nesta categoria',
          matched_from_history: isSeed,
          source_product_id: isSeed ? doc.id : null,
          incoming_degree: 0,
          candidate_source: 'catalog_fallback',
        });
      }
    }

    const hasUserHistory = seedIdsInNode.size > 0;
    const rawHydrated: Array<{
      candidate: OccasionGraphCandidate;
      qualityTier: number;
      incomingDegree: number;
    }> = [];
    const seenEans = new Set<string>();
    const seenIds = new Set<string>();
    const seenNormalizedNames = new Set<string>();
    let filteredByRestrictionsCount = 0;

    // Pré-ordena drafts por similarity_score desc para que deduplicação sempre retenha o melhor SKU
    const preSortedDrafts = Array.from(draftsByProductId.values()).sort((a, b) => {
      if (b.similarity_score !== a.similarity_score) {
        return b.similarity_score - a.similarity_score;
      }
      if (a.matched_from_history !== b.matched_from_history) {
        return a.matched_from_history ? -1 : 1;
      }
      if (b.incoming_degree !== a.incoming_degree) {
        return b.incoming_degree - a.incoming_degree;
      }
      const relCmp = relationSortRank(a.relation_type) - relationSortRank(b.relation_type);
      if (relCmp !== 0) return relCmp;
      return a.product_id.localeCompare(b.product_id);
    });

    for (const draft of preSortedDrafts) {
      if (seenIds.has(draft.product_id)) continue;

      const doc = catalogById.get(draft.product_id);
      if (!doc) continue;

      const docKey = (doc.product_type_key ?? '').trim().toLowerCase();
      if (docKey && docKey !== resolvedKey) continue;

      const attrs = extractDietaryAttributes(doc);
      if (!isProductAllowedByHouseholdRestrictions(doc, resolvedKey, attrs, householdRestrictions)) {
        filteredByRestrictionsCount += 1;
        continue;
      }

      const ean = resolveProductEan(doc);
      if (ean && seenEans.has(ean)) continue;

      const displayName =
        resolveCatalogDisplayName(doc as unknown as Record<string, unknown>) ||
        doc.nome ||
        doc.descricao ||
        doc.id;
      const normalizedNameKey = normalizeCommercialNameKey(displayName);
      if (normalizedNameKey && seenNormalizedNames.has(normalizedNameKey)) continue;

      const rawOffers = includeStoreOffers ? findMatchingOffersForProduct(doc, offerIndex) : [];
      const soldByWeight = isSoldByWeightKg(doc, rawOffers);
      const qty = soldByWeight ? null : extractNormalizedQuantity(doc);
      const enrichedOffers = includeStoreOffers
        ? buildEnrichedOffersByNetwork(rawOffers, qty, soldByWeight)
        : [];
      const fallbackOfferImg = rawOffers.find((o) => Boolean(o.image_url))?.image_url ?? null;
      const cleanImage = resolveCleanProductImage(doc, fallbackOfferImg);
      const hasCleanImage = cleanImage !== null;
      const hasActiveOffer = enrichedOffers.length > 0;

      // Camadas de qualidade: prioriza foto HTTPS limpa + oferta ativa em pelo menos 1 das 4 redes
      const qualityTier = includeStoreOffers
        ? hasCleanImage && hasActiveOffer
          ? 0
          : hasActiveOffer
            ? 1
            : hasCleanImage
              ? 2
              : 3
        : hasCleanImage
          ? 0
          : 1;

      seenIds.add(doc.id);
      if (ean) seenEans.add(ean);
      if (normalizedNameKey) seenNormalizedNames.add(normalizedNameKey);

      const packSizeLabel = formatPackSize(doc, qty, soldByWeight);
      const bestOffer = enrichedOffers[0] ?? null;
      const bestOfferPrice =
        bestOffer && bestOffer.effective_price > 0 ? roundCurrency(bestOffer.effective_price) : null;
      const bestOfferSlug = bestOffer ? normalizeRetailerSlug(bestOffer.rede_slug) : null;
      const containsTags = inferDiscoveryContainsTags(resolvedKey, displayName, attrs);

      rawHydrated.push({
        qualityTier,
        incomingDegree: draft.incoming_degree,
        candidate: {
          product_id: doc.id,
          ean,
          name: displayName,
          brand: normalizeBrand(doc.marca),
          image_url: cleanImage,
          preview_image_url: cleanImage,
          has_clean_image: hasCleanImage,
          has_active_offer: hasActiveOffer,
          candidate_source: draft.candidate_source,
          pack_size: packSizeLabel,
          packaging_label: packSizeLabel,
          normalized_quantity: qty,
          dietary_attributes: attrs,
          contains_tags: containsTags,
          reference_price: bestOfferPrice,
          reference_price_cents:
            bestOfferPrice !== null ? Math.round(bestOfferPrice * 100) : null,
          reference_store_slug: bestOfferSlug,
          product_type_key: resolvedKey,
          similarity_score: draft.similarity_score,
          relation_type: draft.relation_type,
          reason_label: draft.reason_label,
          matched_from_history: draft.matched_from_history,
          source_product_id: draft.source_product_id,
          available_stores: enrichedOffers
            .map((o) => normalizeRetailerSlug(o.rede_slug))
            .filter((s): s is SupportedRetailerSlug => s !== null),
          best_offer: bestOffer,
          store_offers: enrichedOffers,
        },
      });
    }

    // Ordenação final: qualidade (foto limpa + oferta ativa) -> similarity_score desc -> histórico -> grau
    rawHydrated.sort((a, b) => {
      if (a.qualityTier !== b.qualityTier) return a.qualityTier - b.qualityTier;
      if (b.candidate.similarity_score !== a.candidate.similarity_score) {
        return b.candidate.similarity_score - a.candidate.similarity_score;
      }
      if (a.candidate.matched_from_history !== b.candidate.matched_from_history) {
        return a.candidate.matched_from_history ? -1 : 1;
      }
      if (b.incomingDegree !== a.incomingDegree) {
        return b.incomingDegree - a.incomingDegree;
      }
      return a.candidate.product_id.localeCompare(b.candidate.product_id);
    });

    const candidates = rawHydrated.slice(0, limitPerNode).map((item) => item.candidate);

    totalCandidates += candidates.length;
    nodeResults.push({
      requested_key: resolution.requested_key,
      resolved_product_type_key: resolvedKey,
      resolution_status: resolution.resolution_status,
      product_type_key: resolvedKey,
      taxonomy_node: taxonomyNode,
      has_user_history: hasUserHistory,
      catalog_fallback_used: isCatalogFallback && candidates.length > 0,
      filtered_by_household_restrictions_count: filteredByRestrictionsCount,
      seed_product_ids: Array.from(seedIdsInNode).sort(),
      total_candidates: candidates.length,
      candidates,
    });
  }

  return {
    ok: true,
    requested_keys_count: requestedKeys.length,
    resolved_nodes_count: nodeResults.filter((n) => n.total_candidates > 0).length,
    unresolved_keys_count: nodeResults.filter((n) => n.resolution_status === 'unresolved').length,
    total_candidates: totalCandidates,
    nodes: nodeResults,
  };
}

// =============================================================================
// 3. RECOMENDAÇÕES DE "MEUS INTERESSES" FILTRADAS PELA LOJA ESCOLHIDA (PÓS-SELEÇÃO)
// =============================================================================

function mergeInterestHouseholdRestrictions(
  base: HouseholdDiscoveryRestrictions | undefined,
  override: Partial<HouseholdDiscoveryRestrictions> | null | undefined,
): HouseholdDiscoveryRestrictions | undefined {
  if (!base && !override) return undefined;
  const merged: HouseholdDiscoveryRestrictions = {
    strict_vegan: override?.strict_vegan ?? base?.strict_vegan ?? false,
    strict_vegetarian:
      override?.strict_vegetarian ??
      (override?.strict_vegan ? true : undefined) ??
      base?.strict_vegetarian ??
      false,
    strict_lactose_allergy:
      override?.strict_lactose_allergy ?? base?.strict_lactose_allergy ?? false,
    strict_celiac_gluten:
      override?.strict_celiac_gluten ?? base?.strict_celiac_gluten ?? false,
    strict_diabetic: override?.strict_diabetic ?? base?.strict_diabetic ?? false,
    no_alcohol: override?.no_alcohol ?? base?.no_alcohol ?? false,
    no_pets: override?.no_pets ?? base?.no_pets ?? false,
    no_babies: override?.no_babies ?? base?.no_babies ?? false,
  };
  if (merged.strict_vegan) {
    merged.strict_vegetarian = true;
  }
  return merged;
}

/**
 * Distribuição balanceada round-robin entre buckets de interesse quando a soma total excede
 * `globalLimit` (ex.: 60), impedindo que 1 ou 2 interesses consumam todo o orçamento global.
 */
function allocateBalancedInterestBuckets(
  buckets: InterestRecommendationsBucket[],
  limitPerInterest: number,
  globalLimit: number,
): { buckets: InterestRecommendationsBucket[]; totalRecommendations: number } {
  const capped = buckets.map((b) => ({
    ...b,
    items: b.items.slice(0, limitPerInterest),
  }));

  const rawSum = capped.reduce((acc, b) => acc + b.items.length, 0);
  if (rawSum <= globalLimit) {
    let total = 0;
    const finalBuckets = capped.map((b) => {
      total += b.items.length;
      return { ...b, total_returned: b.items.length };
    });
    return { buckets: finalBuckets, totalRecommendations: total };
  }

  const allocatedByIdx: InterestStoreRecommendationItem[][] = capped.map(() => []);
  let remaining = globalLimit;
  let round = 0;

  while (remaining > 0) {
    let progressed = false;
    for (let idx = 0; idx < capped.length && remaining > 0; idx += 1) {
      const candidate = capped[idx]!.items[round];
      if (!candidate) continue;
      allocatedByIdx[idx]!.push(candidate);
      remaining -= 1;
      progressed = true;
    }
    if (!progressed) break;
    round += 1;
  }

  let total = 0;
  const finalBuckets = capped.map((b, idx) => {
    const items = allocatedByIdx[idx]!;
    total += items.length;
    return {
      ...b,
      total_returned: items.length,
      items,
    };
  });

  return { buckets: finalBuckets, totalRecommendations: total };
}

export async function getInterestRecommendationsForStore(
  params: {
    uid?: string | null;
    interests: ReadonlyArray<string>;
    store: SupportedRetailerSlug;
    excludeProductIds?: ReadonlyArray<string>;
    excludeSkuIds?: ReadonlyArray<string>;
    excludeEans?: ReadonlyArray<string>;
    householdRestrictions?: Partial<HouseholdDiscoveryRestrictions> | null;
    limitPerInterest?: number;
    globalLimit?: number;
    nowDate?: Date;
  },
  deps?: { store?: DiscoveryGraphStore },
): Promise<GetInterestRecommendationsResult> {
  const dataStore = deps?.store ?? new FirestoreDiscoveryGraphStore();
  const targetStore = normalizeRetailerSlug(params.store) ?? params.store;
  const storeLabel = getRetailNetworkLabel(targetStore);
  const nowDate = params.nowDate ?? new Date();
  const nowMs = nowDate.getTime();
  const limitPerInterest =
    params.limitPerInterest !== undefined && Number.isFinite(params.limitPerInterest)
      ? Math.max(
          1,
          Math.min(MAX_INTEREST_LIMIT_PER_INTEREST, Math.floor(params.limitPerInterest)),
        )
      : DEFAULT_INTEREST_LIMIT_PER_INTEREST;
  const globalLimit =
    params.globalLimit !== undefined && Number.isFinite(params.globalLimit)
      ? Math.max(1, Math.min(MAX_INTEREST_GLOBAL_LIMIT, Math.floor(params.globalLimit)))
      : DEFAULT_INTEREST_GLOBAL_LIMIT;
  const requestedInterests = Array.from(
    new Set(params.interests.map((i) => i.trim()).filter((i) => i.length > 0)),
  ).slice(0, MAX_INTERESTS_PER_REQUEST);

  // Carrega taxonomia ativa (com cache 15m quando usando store padrão Firestore) e perfil do usuário em paralelo
  const [taxonomyNodes, userContext] = await Promise.all([
    deps?.store
      ? dataStore.listActiveTaxonomyNodes()
      : listActiveDiscoveryTaxonomyNodes().then((r) => r.nodes),
    params.uid
      ? dataStore.getUserDiscoveryProfileContext(params.uid).catch(
          (): UserDiscoveryProfileContext => ({
            uid: params.uid ?? '',
            brand_price_preference: null,
            history_skus: [],
          }),
        )
      : Promise.resolve<UserDiscoveryProfileContext>({
          uid: '',
          brand_price_preference: null,
          history_skus: [],
        }),
  ]);

  const taxonomyByKey = new Map(taxonomyNodes.map((n) => [n.product_type_key, n]));
  const brandPriceMode = resolveBrandPriceMode(userContext.brand_price_preference);
  const effectiveRestrictions = mergeInterestHouseholdRestrictions(
    userContext.household_restrictions,
    params.householdRestrictions,
  );

  // Mapeia cada interesse (slug canônico ou rótulo legível) aos seus nós ativos na taxonomia,
  // deduplicando por canonical_interest_id para evitar carrosséis repetidos
  const mappedInterests: Array<ReturnType<typeof resolveInterestTaxonomyMapping>> = [];
  const seenCanonicalInterestIds = new Set<string>();
  for (const interest of requestedInterests) {
    const mapped = resolveInterestTaxonomyMapping(interest, taxonomyNodes);
    if (seenCanonicalInterestIds.has(mapped.canonical_interest_id)) continue;
    seenCanonicalInterestIds.add(mapped.canonical_interest_id);
    mappedInterests.push(mapped);
  }
  const allMappedTaxonomyKeys = Array.from(
    new Set(mappedInterests.flatMap((m) => m.taxonomy_keys)),
  );
  const canonicalInterestIds = mappedInterests.map((m) => m.canonical_interest_id);

  // Conjuntos de exclusão estrita (itens já presentes no carrinho/lista por `gtin` ou `store_sku_id`/`product_id`)
  const excludedIds = new Set(
    [...(params.excludeProductIds ?? []), ...(params.excludeSkuIds ?? [])]
      .map((id) => id.trim())
      .filter(Boolean),
  );
  const excludedEans = new Set(
    (params.excludeEans ?? [])
      .map((e) => e.replace(/\D/g, '').trim())
      .filter((e) => e.length >= 8),
  );

  const userHistoryEans = new Set<string>();
  const userSeedProductIds = new Set<string>();
  for (const rec of userContext.history_skus) {
    if (rec.product_id) userSeedProductIds.add(rec.product_id);
    if (rec.ean) userHistoryEans.add(rec.ean);
  }

  // =========================================================================
  // CAMINHO PRIMÁRIO DETERMINÍSTICO: `store_sku_index` direto + motor em 3 camadas
  // (1. Higiene -> 2. Ranking Curva A / Oferta Real / Frescor 48h -> 3. Diversidade + Round-Robin)
  // Cache em memória de 15 min por `(rede_slug, interest_id)` + índices compostos seletivos.
  // =========================================================================
  if (dataStore.listInStockSkusByTaxonomyKeys) {
    const cacheNowMs = Date.now();
    const cacheBucket = getInterestStoreCacheBucket(deps?.store);
    const cachedRawSkusByDocId = new Map<string, StoreSkuIndexRawRecord>();
    const uncachedMappings: Array<ReturnType<typeof resolveInterestTaxonomyMapping>> = [];
    const uncachedTaxonomyKeys = new Set<string>();

    for (const mapping of mappedInterests) {
      const cacheKey = `${targetStore}::${mapping.canonical_interest_id}`;
      const keysSig = mapping.taxonomy_keys.join(',');
      const hit = cacheBucket.get(cacheKey);
      if (
        hit &&
        hit.generation === discoveryGraphCacheGeneration &&
        hit.expiresAtMs > cacheNowMs &&
        hit.mappedKeysSignature === keysSig
      ) {
        for (const sku of hit.skus) {
          cachedRawSkusByDocId.set(sku.id, sku);
        }
      } else {
        uncachedMappings.push(mapping);
        for (const key of mapping.taxonomy_keys) {
          uncachedTaxonomyKeys.add(key);
        }
      }
    }

    const [fetchedUncachedSkus, boostsByInterest] = await Promise.all([
      uncachedTaxonomyKeys.size > 0
        ? dataStore.listInStockSkusByTaxonomyKeys(Array.from(uncachedTaxonomyKeys), {
            network: targetStore,
          })
        : Promise.resolve<StoreSkuIndexRawRecord[]>([]),
      dataStore.listDiscoveryCatalogBoosts && canonicalInterestIds.length > 0
        ? dataStore
            .listDiscoveryCatalogBoosts(canonicalInterestIds)
            .catch(() => new Map<string, DiscoveryCatalogBoostSignal[]>())
        : Promise.resolve(new Map<string, DiscoveryCatalogBoostSignal[]>()),
    ]);

    if (uncachedMappings.length > 0) {
      const fetchedByKey = new Map<string, StoreSkuIndexRawRecord[]>();
      for (const sku of fetchedUncachedSkus) {
        cachedRawSkusByDocId.set(sku.id, sku);
        const k = sku.mapped_product_type_key.trim().toLowerCase();
        if (!k) continue;
        const arr = fetchedByKey.get(k);
        if (arr) arr.push(sku);
        else fetchedByKey.set(k, [sku]);
      }

      for (const mapping of uncachedMappings) {
        const skusForInterest: StoreSkuIndexRawRecord[] = [];
        for (const k of mapping.taxonomy_keys) {
          const list = fetchedByKey.get(k);
          if (list) skusForInterest.push(...list);
        }
        cacheBucket.set(`${targetStore}::${mapping.canonical_interest_id}`, {
          generation: discoveryGraphCacheGeneration,
          expiresAtMs: cacheNowMs + INTEREST_STORE_CACHE_TTL_MS,
          mappedKeysSignature: mapping.taxonomy_keys.join(','),
          skus: skusForInterest,
        });
      }
    }

    const rawStoreSkus = Array.from(cachedRawSkusByDocId.values());
    const gtinNetworkPresence = buildGtinNetworkPresenceMap(rawStoreSkus);

    interface ValidDirectStoreSku {
      sku: StoreSkuIndexRawRecord;
      productId: string;
      gtin: string | null;
      displayName: string;
      brand: string | null;
      cleanImage: string;
      soldByWeight: boolean;
      quantity: NormalizedQuantity | null;
      packSize: string | null;
      dietaryAttributes: DietaryAttribute[];
      containsTags: OccasionContainsTag[];
      pricing: NonNullable<ReturnType<typeof computeSkuPriceBreakdown>>;
      ranking: DiscoveryRankingBreakdown;
      comparablePrice: number;
      updatedAtMs: number;
      storeOffer: StoreFilteredOfferDetails;
    }

    const validByTaxonomyKey = new Map<string, ValidDirectStoreSku[]>();
    const pricesByTaxonomyKey = new Map<string, number[]>();

    for (const sku of rawStoreSkus) {
      if (sku.in_stock !== true) continue;
      if (normalizeRetailerSlug(sku.network) !== targetStore) continue;

      const key = sku.mapped_product_type_key.trim().toLowerCase();
      if (!key) continue;

      const displayName = sku.store_product_name.trim();
      if (!displayName) continue;

      const gtin = extractValidIndustrializedGtin(sku.gtin);
      const productId = gtin || sku.product_id || sku.id;

      // Camada 1 (Filtros de Higiene pré-ranking): estoque, preço > 0, foto válida,
      // exclusão de itens já no carrinho (`gtin`/`store_sku_id`), trava sazonal e teto > R$ 300.
      const hygiene = evaluateDiscoveryHygiene(
        {
          in_stock: sku.in_stock,
          price: sku.price,
          regular_price: sku.regular_price,
          promo_price: sku.promo_price,
          loyalty_price: sku.loyalty_price,
          image_url: sku.image_url,
          gtin: gtin ?? sku.gtin,
          store_sku_id: sku.store_sku_id,
          product_id: productId,
          id: sku.id,
          network: targetStore,
          store_product_name: displayName,
          mapped_product_type_key: key,
        },
        {
          nowDate,
          excludeGtins: excludedEans,
          excludeSkuIds: excludedIds,
        },
      );
      if (!hygiene.ok) continue;

      if (sku.product_id && excludedIds.has(sku.product_id)) continue;

      const cleanImage = isCleanShowcaseImageUrl(sku.image_url) ?? hygiene.cleanImageUrl;
      const pricing = computeSkuPriceBreakdown(sku);
      if (!cleanImage || !pricing) continue;

      // Validação de `negative_keywords` e `culinary_form_class` do nó de taxonomia
      const taxNode = taxonomyByKey.get(key);
      if (taxNode && !isSkuCompatibleWithOccasionTaxonomyNode(displayName, taxNode)) {
        continue;
      }

      const pseudoCatalogDoc: SimilarityCatalogProduct = {
        id: productId,
        ean: gtin,
        gtin,
        sku: sku.store_sku_id,
        nome: displayName,
        descricao: displayName,
        clean_display_name: displayName,
        marca: sku.brand ?? null,
        unidade_efetiva: sku.measurement_unit ?? null,
        product_type_key: key,
      };

      const dietaryAttributes = extractDietaryAttributes(pseudoCatalogDoc);
      const containsTags = inferDiscoveryContainsTags(
        key,
        displayName,
        dietaryAttributes,
        sku.contains_tags,
      );

      // Barreira determinística de restrições médicas/domiciliares
      if (
        !isProductAllowedByHouseholdRestrictions(
          pseudoCatalogDoc,
          key,
          dietaryAttributes,
          effectiveRestrictions,
        ) ||
        !isContainsTagsAllowedByRestrictions(containsTags, effectiveRestrictions)
      ) {
        continue;
      }

      const soldByWeight = isKgUnitString(sku.measurement_unit);
      const quantity = soldByWeight ? null : extractNormalizedQuantity(pseudoCatalogDoc);
      const packSize = formatPackSize(pseudoCatalogDoc, quantity, soldByWeight);
      const unitCalc = soldByWeight
        ? { unit_price: pricing.minValidPrice, unit_price_label: 'R$/kg' as const }
        : computeUnitPrice(pricing.minValidPrice, quantity);
      const comparablePrice = unitCalc?.unit_price ?? pricing.minValidPrice;
      const priceCents = Math.round(pricing.minValidPrice * 100);
      const updatedAtMs = parseSafeTimestampMs(sku.updated_at);
      const updatedAtIso = formatSafeIsoTimestamp(sku.updated_at);

      // Camada 2 (Ranking Determinístico): oferta real (10%–50%) + Curva A + frescor 48h
      const ranking = scoreDiscoveryCandidate(
        {
          price: pricing.minValidPrice,
          regular_price: pricing.regularPrice,
          promo_price: pricing.promoPrice,
          category_rank: sku.category_rank ?? null,
          gtin,
          last_seen_at: sku.last_seen_at ?? sku.updated_at ?? null,
          updated_at: sku.updated_at ?? null,
        },
        {
          nowMs,
          gtinNetworkCountByGtin: gtinNetworkPresence,
        },
      );

      const storeOffer: StoreFilteredOfferDetails = {
        store: targetStore,
        store_slug: targetStore,
        network: targetStore,
        store_label: storeLabel,
        store_sku_id: sku.store_sku_id,
        in_stock: true,
        price: pricing.minValidPrice,
        price_cents: priceCents,
        effective_price: pricing.minValidPrice,
        regular_price: pricing.regularPrice,
        promo_price: pricing.promoPrice,
        loyalty_price: pricing.loyaltyPrice,
        discount_percent: pricing.discountPercent,
        unit_price: unitCalc?.unit_price ?? null,
        unit_price_label: unitCalc?.unit_price_label ?? null,
        source_url: sku.product_url ?? null,
        image_url: cleanImage,
        updated_at: updatedAtIso,
      };

      const entry: ValidDirectStoreSku = {
        sku,
        productId,
        gtin,
        displayName,
        brand: normalizeBrand(sku.brand),
        cleanImage,
        soldByWeight,
        quantity,
        packSize,
        dietaryAttributes,
        containsTags,
        pricing,
        ranking,
        comparablePrice,
        updatedAtMs,
        storeOffer,
      };

      const keyList = validByTaxonomyKey.get(key);
      if (keyList) keyList.push(entry);
      else validByTaxonomyKey.set(key, [entry]);

      const priceList = pricesByTaxonomyKey.get(key);
      if (priceList) priceList.push(comparablePrice);
      else pricesByTaxonomyKey.set(key, [comparablePrice]);
    }

    for (const prices of pricesByTaxonomyKey.values()) {
      prices.sort((a, b) => a - b);
    }

    const computeDirectPricePref = (
      productKey: string,
      comparablePrice: number,
      isRealPromo: boolean,
    ): { delta: number; tag: string | null } => {
      const sorted = pricesByTaxonomyKey.get(productKey) ?? [];
      let percentile = 0.5;
      if (sorted.length >= 2) {
        const minP = sorted[0]!;
        const maxP = sorted[sorted.length - 1]!;
        if (maxP > minP) {
          percentile = Math.max(0, Math.min(1, (comparablePrice - minP) / (maxP - minP)));
        }
      }
      if (brandPriceMode === 'economico') {
        const economySignal = 1 - percentile;
        return {
          delta: economySignal * 0.04,
          tag: economySignal >= 0.65 ? `Opção econômica no ${storeLabel}` : null,
        };
      }
      if (brandPriceMode === 'marcas_favoritas') {
        return {
          delta: percentile * 0.04,
          tag: percentile >= 0.6 ? `Seleção destaque no ${storeLabel}` : null,
        };
      }
      const centralityAroundMid = 1 - Math.abs(percentile - 0.42) * 1.4;
      return {
        delta: Math.max(0, centralityAroundMid) * 0.03,
        tag: isRealPromo ? `Em oferta no ${storeLabel}` : `Disponível no ${storeLabel}`,
      };
    };

    interface ScoredDirectCandidate {
      entry: ValidDirectStoreSku;
      key: string;
      score: number;
      rankingTotal: number;
      dedupKey: string;
      matchedHistory: boolean;
      isSponsored: boolean;
      editorialBadge: string | null;
      reasonLabel: string;
    }

    const diversityInputBuckets: Array<{
      interestId: string;
      candidates: ScoredDirectCandidate[];
    }> = [];
    const metaByInterestId = new Map<
      string,
      {
        mapping: ReturnType<typeof resolveInterestTaxonomyMapping>;
        usedUserHistory: boolean;
      }
    >();

    for (const mapping of mappedInterests) {
      const mappingKeySet = new Set(mapping.taxonomy_keys);
      const boostSignals = boostsByInterest.get(mapping.canonical_interest_id) ?? [];

      const boostByEan = new Map<string, DiscoveryCatalogBoostSignal>();
      const boostByProductId = new Map<string, DiscoveryCatalogBoostSignal>();
      const boostByTaxKey = new Map<string, DiscoveryCatalogBoostSignal>();
      for (const sig of boostSignals) {
        const pickBetter = (
          prev: DiscoveryCatalogBoostSignal | undefined,
          next: DiscoveryCatalogBoostSignal,
        ): DiscoveryCatalogBoostSignal => {
          if (!prev) return next;
          if (next.is_sponsored !== prev.is_sponsored) return next.is_sponsored ? next : prev;
          return next.boost_weight > prev.boost_weight ? next : prev;
        };
        if (sig.ean) boostByEan.set(sig.ean, pickBetter(boostByEan.get(sig.ean), sig));
        if (sig.product_id) {
          boostByProductId.set(
            sig.product_id,
            pickBetter(boostByProductId.get(sig.product_id), sig),
          );
        }
        if (sig.product_type_key) {
          boostByTaxKey.set(
            sig.product_type_key,
            pickBetter(boostByTaxKey.get(sig.product_type_key), sig),
          );
        }
      }

      const scoredCandidates: ScoredDirectCandidate[] = [];
      let usedUserHistory = false;

      for (const key of mapping.taxonomy_keys) {
        const keyEntries = validByTaxonomyKey.get(key) ?? [];
        for (const entry of keyEntries) {
          const prefAdj = computeDirectPricePref(
            key,
            entry.comparablePrice,
            entry.ranking.is_real_promo,
          );
          const matchedHistory =
            userSeedProductIds.has(entry.productId) ||
            Boolean(entry.gtin && userHistoryEans.has(entry.gtin));
          if (matchedHistory) usedUserHistory = true;

          const exactBoost =
            (entry.gtin ? boostByEan.get(entry.gtin) : undefined) ??
            boostByProductId.get(entry.productId) ??
            (entry.sku.product_id ? boostByProductId.get(entry.sku.product_id) : undefined);
          const keyBoost = boostByTaxKey.get(key);

          const historyBonus = matchedHistory ? 0.05 : 0;
          let catalogBonus = 0;
          let isSponsored = false;
          let editorialBadge: string | null = null;
          let reasonLabel = `Seleção ${mapping.label} · ${prefAdj.tag ?? `Disponível no ${storeLabel}`}`;

          if (exactBoost?.is_sponsored) {
            isSponsored = true;
            catalogBonus = Math.min(0.10, Math.max(0.05, exactBoost.boost_weight * 0.04));
            editorialBadge = exactBoost.editorial_badge ?? 'Destaque';
            if (exactBoost.reason) reasonLabel = exactBoost.reason;
          } else if (exactBoost) {
            catalogBonus = 0.03;
            editorialBadge = exactBoost.editorial_badge;
            if (exactBoost.reason) reasonLabel = exactBoost.reason;
          } else if (keyBoost?.is_sponsored) {
            catalogBonus = 0.025;
          } else if (keyBoost) {
            catalogBonus = 0.015;
          }

          if (matchedHistory && !isSponsored) {
            reasonLabel = `Similar ao seu histórico · Disponível no ${storeLabel}`;
          }

          // Combina sinal determinístico Curva A (oferta real + category_rank + frescor 48h)
          // com ajustes sutis de preferência/histórico/patrocínio.
          const rankingTotal = Number(
            (entry.ranking.total_score + prefAdj.delta + historyBonus + catalogBonus).toFixed(6),
          );
          const score = clampScore(0.55 + rankingTotal * 0.45);
          const normName = normalizeCommercialNameKey(entry.displayName);
          const weightSuffix = buildSkuNormalizedWeightKey(entry.quantity, entry.soldByWeight);
          const dedupKey = entry.gtin
            ? `gtin:${entry.gtin}`
            : normName
              ? weightSuffix
                ? `name:${normName}::${weightSuffix}`
                : `name:${normName}`
              : `sku:${entry.productId}`;

          scoredCandidates.push({
            entry,
            key,
            score,
            rankingTotal,
            dedupKey,
            matchedHistory,
            isSponsored,
            editorialBadge,
            reasonLabel,
          });
        }
      }

      scoredCandidates.sort((a, b) => {
        if (b.rankingTotal !== a.rankingTotal) return b.rankingTotal - a.rankingTotal;
        const rankCmp = compareDiscoveryRankingBreakdowns(a.entry.ranking, b.entry.ranking);
        if (rankCmp !== 0) return rankCmp;
        if (b.entry.updatedAtMs !== a.entry.updatedAtMs) {
          return b.entry.updatedAtMs - a.entry.updatedAtMs;
        }
        if (a.entry.pricing.minValidPrice !== b.entry.pricing.minValidPrice) {
          return a.entry.pricing.minValidPrice - b.entry.pricing.minValidPrice;
        }
        return a.entry.sku.store_sku_id.localeCompare(b.entry.sku.store_sku_id);
      });

      // Deduplicação determinística intra-interesse antes da Trava de Diversidade
      const dedupedForInterest: ScoredDirectCandidate[] = [];
      const seenProductIds = new Set<string>();
      const seenEans = new Set<string>();
      const seenDedupKeys = new Set<string>();

      for (const cand of scoredCandidates) {
        if (!mappingKeySet.has(cand.key)) continue;
        if (seenProductIds.has(cand.entry.productId)) continue;
        if (cand.entry.gtin && seenEans.has(cand.entry.gtin)) continue;
        if (seenDedupKeys.has(cand.dedupKey)) continue;

        seenProductIds.add(cand.entry.productId);
        if (cand.entry.gtin) seenEans.add(cand.entry.gtin);
        seenDedupKeys.add(cand.dedupKey);
        dedupedForInterest.push(cand);
      }

      diversityInputBuckets.push({
        interestId: mapping.canonical_interest_id,
        candidates: dedupedForInterest,
      });
      metaByInterestId.set(mapping.canonical_interest_id, {
        mapping,
        usedUserHistory,
      });
    }

    // Camada 3 (Trava de Diversidade + Round-Robin entre interesses):
    // - Máx. 2 SKUs por `mapped_product_type_key`;
    // - Máx. 1 SKU por marca dentro do mesmo `mapped_product_type_key`;
    // - Round-robin entre os interesses selecionados até `globalLimit` (e `limitPerInterest` por interesse).
    const diverseShowcase = selectDiverseShowcaseCards<ScoredDirectCandidate>({
      interestBuckets: diversityInputBuckets,
      getProductTypeKey: (cand) => cand.key,
      getBrandKey: (cand) => cand.entry.brand,
      getDedupKey: (cand) => cand.dedupKey,
      maxCards: globalLimit,
      maxPerInterest: limitPerInterest,
      maxPerProductTypeKey: DISCOVERY_MAX_SKUS_PER_PRODUCT_TYPE,
      maxPerBrandPerProductTypeKey: DISCOVERY_MAX_SKUS_PER_BRAND_PER_PRODUCT_TYPE,
    });

    const finalBuckets: InterestRecommendationsBucket[] = mappedInterests.map((mapping) => {
      const selected = diverseShowcase.byInterest.get(mapping.canonical_interest_id) ?? [];
      const meta = metaByInterestId.get(mapping.canonical_interest_id);
      const items: InterestStoreRecommendationItem[] = selected.map((cand) => {
        const taxNode = taxonomyByKey.get(cand.key) ?? null;
        const price = cand.entry.pricing.minValidPrice;
        const priceCents = Math.round(price * 100);
        return {
          product_id: cand.entry.productId,
          store_sku_id: cand.entry.sku.store_sku_id,
          ean: cand.entry.gtin,
          name: cand.entry.displayName,
          brand: cand.entry.brand,
          store: targetStore,
          store_slug: targetStore,
          network: targetStore,
          in_stock: true,
          price,
          price_cents: priceCents,
          reference_price: price,
          reference_price_cents: priceCents,
          image_url: cand.entry.cleanImage,
          preview_image_url: cand.entry.cleanImage,
          pack_size: cand.entry.packSize,
          packaging_label: cand.entry.packSize,
          normalized_quantity: cand.entry.quantity,
          dietary_attributes: cand.entry.dietaryAttributes,
          contains_tags: cand.entry.containsTags,
          product_type_key: cand.key,
          taxonomy_display_name: taxNode?.display_name ?? null,
          similarity_score: cand.score,
          relation_type: cand.matchedHistory ? 'exact_equivalent' : 'attribute_fallback',
          reason_label: cand.reasonLabel,
          recommendation_source: 'store_sku_index',
          source_product_id: cand.matchedHistory ? cand.entry.productId : null,
          ...(cand.isSponsored ? { is_sponsored: true } : {}),
          ...(cand.editorialBadge ? { editorial_badge: cand.editorialBadge } : {}),
          store_offer: cand.entry.storeOffer,
          store_offers: {
            [targetStore]: cand.entry.storeOffer,
          },
        };
      });

      return {
        interest_id: mapping.interest_id,
        canonical_interest_id: mapping.canonical_interest_id,
        label: mapping.label,
        mapped_taxonomy_keys: mapping.taxonomy_keys,
        used_user_history: meta?.usedUserHistory ?? false,
        catalog_fallback_used: false,
        total_returned: items.length,
        items,
      };
    });

    return {
      ok: true,
      store: targetStore,
      store_slug: targetStore,
      network: targetStore,
      store_label: storeLabel,
      limit_per_interest: limitPerInterest,
      limit: globalLimit,
      brand_price_preference: userContext.brand_price_preference,
      brand_price_mode: brandPriceMode,
      total_recommendations: diverseShowcase.cards.length,
      interests: finalBuckets,
    };
  }

  // =========================================================================
  // CAMINHO LEGADO (preservado exclusivamente para stores em memória sem `store_sku_index`)
  // =========================================================================
  const [storeOffers, allEdges] = await Promise.all([
    dataStore.listMarketOffers({ store: targetStore }),
    allMappedTaxonomyKeys.length > 0
      ? dataStore.listEdgesByTaxonomyKeys(allMappedTaxonomyKeys)
      : Promise.resolve<ProductSimilarityEdgeDoc[]>([]),
  ]);

  const edgesByKey = new Map<string, ProductSimilarityEdgeDoc[]>();
  const allGraphProductIds = new Set<string>();
  for (const edge of allEdges) {
    const key = edge.product_type_key.trim().toLowerCase();
    const arr = edgesByKey.get(key);
    if (arr) arr.push(edge);
    else edgesByKey.set(key, [edge]);
    if (edge.source_product_id) allGraphProductIds.add(edge.source_product_id);
    if (edge.target_product_id) allGraphProductIds.add(edge.target_product_id);
  }

  const catalogById = await dataStore.getCatalogProductsByIds(Array.from(allGraphProductIds));
  const offerIndex = buildOfferIndex(storeOffers);

  // Índice EAN -> product_ids no catálogo carregado para casar histórico do usuário
  const productIdsByEan = new Map<string, Set<string>>();
  const indexCatalogEan = (id: string, prod: SimilarityCatalogProduct): void => {
    const ean = resolveProductEan(prod);
    if (!ean) return;
    const set = productIdsByEan.get(ean);
    if (set) set.add(id);
    else productIdsByEan.set(ean, new Set([id]));
  };
  for (const [id, prod] of catalogById.entries()) {
    indexCatalogEan(id, prod);
  }

  for (const rec of userContext.history_skus) {
    if (rec.ean) {
      const mappedIds = productIdsByEan.get(rec.ean);
      if (mappedIds) {
        for (const id of mappedIds) userSeedProductIds.add(id);
      }
    }
  }

  interface ValidStoreProduct {
    doc: SimilarityCatalogProduct;
    ean: string | null;
    sold_by_weight: boolean;
    quantity: NormalizedQuantity | null;
    attributes: DietaryAttribute[];
    contains_tags: OccasionContainsTag[];
    image_url: string;
    store_offer: StoreFilteredOfferDetails;
    comparable_price: number;
  }

  const validProductsById = new Map<string, ValidStoreProduct>();
  const pricesByTaxonomyKey = new Map<string, number[]>();

  const registerValidStoreProduct = (
    id: string,
    doc: SimilarityCatalogProduct,
  ): ValidStoreProduct | null => {
    const cached = validProductsById.get(id);
    if (cached) return cached;

    if (excludedIds.has(id)) return null;
    const ean = resolveProductEan(doc);
    if (ean && excludedEans.has(ean)) return null;

    const matchingOffers = findMatchingOffersForProduct(doc, offerIndex, targetStore);
    if (matchingOffers.length === 0) return null;

    const soldByWeight = isSoldByWeightKg(doc, matchingOffers);
    const qty = soldByWeight ? null : extractNormalizedQuantity(doc);
    const enriched = buildEnrichedOffersByNetwork(matchingOffers, qty, soldByWeight);
    const bestStoreOffer = enriched[0];
    if (!bestStoreOffer || bestStoreOffer.effective_price <= 0) return null;

    const offerImg = matchingOffers.find((o) => Boolean(o.image_url))?.image_url ?? null;
    const cleanImg = resolveCleanProductImage(doc, offerImg);
    if (!cleanImg) return null;

    const attrs = extractDietaryAttributes(doc);
    const docKey = (doc.product_type_key ?? '').trim().toLowerCase();
    const displayName =
      resolveCatalogDisplayName(doc as unknown as Record<string, unknown>) ||
      doc.nome ||
      doc.descricao ||
      doc.id;
    const containsTags = inferDiscoveryContainsTags(docKey, displayName, attrs);
    if (
      !isProductAllowedByHouseholdRestrictions(doc, docKey, attrs, effectiveRestrictions) ||
      !isContainsTagsAllowedByRestrictions(containsTags, effectiveRestrictions)
    ) {
      return null;
    }

    const comparablePrice = bestStoreOffer.unit_price ?? bestStoreOffer.effective_price;
    if (docKey) {
      const list = pricesByTaxonomyKey.get(docKey);
      if (list) list.push(comparablePrice);
      else pricesByTaxonomyKey.set(docKey, [comparablePrice]);
    }

    const priceReais = roundCurrency(bestStoreOffer.effective_price);
    const priceCents = Math.round(priceReais * 100);
    const validEntry: ValidStoreProduct = {
      doc,
      ean,
      sold_by_weight: soldByWeight,
      quantity: qty,
      attributes: attrs,
      contains_tags: containsTags,
      image_url: cleanImg,
      store_offer: {
        store: targetStore,
        store_slug: targetStore,
        network: targetStore,
        store_label: storeLabel,
        in_stock: true,
        price: priceReais,
        price_cents: priceCents,
        effective_price: priceReais,
        regular_price: bestStoreOffer.regular_price,
        discount_percent: bestStoreOffer.discount_percent,
        unit_price: bestStoreOffer.unit_price,
        unit_price_label: bestStoreOffer.unit_price_label,
        source_url: bestStoreOffer.source_url,
        image_url: cleanImg,
        updated_at: bestStoreOffer.updated_at,
      },
      comparable_price: comparablePrice,
    };

    validProductsById.set(id, validEntry);
    return validEntry;
  };

  for (const [id, doc] of catalogById.entries()) {
    registerValidStoreProduct(id, doc);
  }

  const sortTaxonomyPriceRanges = (): void => {
    for (const prices of pricesByTaxonomyKey.values()) {
      prices.sort((a, b) => a - b);
    }
  };
  sortTaxonomyPriceRanges();

  const computePricePreferenceAdjustment = (
    productKey: string,
    comparablePrice: number,
    discountPercent: number,
    mode: BrandPriceMode,
  ): { delta: number; tag: string | null } => {
    const sorted = pricesByTaxonomyKey.get(productKey) ?? [];
    let percentile = 0.5;
    if (sorted.length >= 2) {
      const minP = sorted[0]!;
      const maxP = sorted[sorted.length - 1]!;
      if (maxP > minP) {
        percentile = Math.max(0, Math.min(1, (comparablePrice - minP) / (maxP - minP)));
      }
    }

    if (mode === 'economico') {
      const economySignal = 1 - percentile;
      const promoBonus = discountPercent > 0 ? 0.025 : 0;
      return {
        delta: economySignal * 0.08 + promoBonus,
        tag: economySignal >= 0.65 ? `Opção econômica no ${storeLabel}` : null,
      };
    }

    if (mode === 'marcas_favoritas') {
      return {
        delta: percentile * 0.07,
        tag: percentile >= 0.6 ? `Seleção destaque no ${storeLabel}` : null,
      };
    }

    const centralityAroundMid = 1 - Math.abs(percentile - 0.42) * 1.4;
    const promoBonus = discountPercent > 0 ? 0.035 : 0;
    return {
      delta: Math.max(0, centralityAroundMid) * 0.06 + promoBonus,
      tag:
        discountPercent > 0
          ? `Em oferta no ${storeLabel}`
          : `Bom custo-benefício no ${storeLabel}`,
    };
  };

  interface InterestCandidateDraft {
    product_id: string;
    similarity_score: number;
    relation_type: SimilarityRelationType;
    reason_label: string;
    recommendation_source:
      | 'user_history_graph'
      | 'taxonomy_graph_fallback'
      | 'store_catalog_fallback';
    source_product_id: string | null;
    valid: ValidStoreProduct;
  }

  const finalizeBucketItems = (
    drafts: ReadonlyArray<InterestCandidateDraft>,
    mappingKeySet: ReadonlySet<string>,
  ): InterestStoreRecommendationItem[] => {
    const sorted = [...drafts].sort((a, b) => {
      if (b.similarity_score !== a.similarity_score) {
        return b.similarity_score - a.similarity_score;
      }
      if (a.recommendation_source !== b.recommendation_source) {
        if (a.recommendation_source === 'user_history_graph') return -1;
        if (b.recommendation_source === 'user_history_graph') return 1;
        if (a.recommendation_source === 'taxonomy_graph_fallback') return -1;
        if (b.recommendation_source === 'taxonomy_graph_fallback') return 1;
      }
      return a.product_id.localeCompare(b.product_id);
    });

    const items: InterestStoreRecommendationItem[] = [];
    const seenIds = new Set<string>();
    const seenEans = new Set<string>();
    const seenNormalizedNames = new Set<string>();

    for (const draft of sorted) {
      if (items.length >= limitPerInterest) break;
      if (seenIds.has(draft.product_id)) continue;
      if (draft.valid.ean && seenEans.has(draft.valid.ean)) continue;

      const doc = draft.valid.doc;
      const key = (doc.product_type_key ?? '').trim().toLowerCase();
      if (key && !mappingKeySet.has(key)) continue;

      const displayName =
        resolveCatalogDisplayName(doc as unknown as Record<string, unknown>) ||
        doc.nome ||
        doc.descricao ||
        doc.id;
      const normalizedNameKey = normalizeCommercialNameKey(displayName);
      if (normalizedNameKey && seenNormalizedNames.has(normalizedNameKey)) continue;

      seenIds.add(draft.product_id);
      if (draft.valid.ean) seenEans.add(draft.valid.ean);
      if (normalizedNameKey) seenNormalizedNames.add(normalizedNameKey);

      const taxNode = taxonomyByKey.get(key) ?? null;
      const packSize = formatPackSize(doc, draft.valid.quantity, draft.valid.sold_by_weight);
      const priceReais = roundCurrency(draft.valid.store_offer.effective_price);
      const priceCents = Math.round(priceReais * 100);

      items.push({
        product_id: doc.id,
        ean: draft.valid.ean,
        name: displayName,
        brand: normalizeBrand(doc.marca),
        store: targetStore,
        store_slug: targetStore,
        network: targetStore,
        in_stock: true,
        price: priceReais,
        price_cents: priceCents,
        reference_price: priceReais,
        reference_price_cents: priceCents,
        image_url: draft.valid.image_url,
        preview_image_url: draft.valid.image_url,
        pack_size: packSize,
        packaging_label: packSize,
        normalized_quantity: draft.valid.quantity,
        dietary_attributes: draft.valid.attributes,
        contains_tags: draft.valid.contains_tags,
        product_type_key: key,
        taxonomy_display_name: taxNode?.display_name ?? null,
        similarity_score: draft.similarity_score,
        relation_type: draft.relation_type,
        reason_label: draft.reason_label,
        recommendation_source: draft.recommendation_source,
        source_product_id: draft.source_product_id,
        store_offer: draft.valid.store_offer,
        store_offers: {
          [targetStore]: draft.valid.store_offer,
        },
      });
    }

    return items;
  };

  interface PendingInterestBucket {
    mapping: ReturnType<typeof resolveInterestTaxonomyMapping>;
    usedUserHistory: boolean;
    catalogFallbackUsed: boolean;
    items: InterestStoreRecommendationItem[];
  }

  const pendingBuckets: PendingInterestBucket[] = [];

  for (const mapping of mappedInterests) {
    const interestEdges: ProductSimilarityEdgeDoc[] = [];
    for (const key of mapping.taxonomy_keys) {
      const list = edgesByKey.get(key);
      if (list) interestEdges.push(...list);
    }

    const seedIdsInInterest = new Set<string>();
    for (const edge of interestEdges) {
      if (userSeedProductIds.has(edge.source_product_id)) {
        seedIdsInInterest.add(edge.source_product_id);
      }
    }

    const draftsByProductId = new Map<string, InterestCandidateDraft>();

    let hasHistoryCandidates = false;
    if (seedIdsInInterest.size > 0) {
      for (const edge of interestEdges) {
        if (!seedIdsInInterest.has(edge.source_product_id)) continue;
        if (seedIdsInInterest.has(edge.target_product_id)) continue;
        const valid = validProductsById.get(edge.target_product_id);
        if (!valid) continue;

        const key = edge.product_type_key;
        const prefAdj = computePricePreferenceAdjustment(
          key,
          valid.comparable_price,
          valid.store_offer.discount_percent,
          brandPriceMode,
        );
        const finalScore = clampScore(edge.similarity_score + prefAdj.delta * 0.35);
        const existing = draftsByProductId.get(edge.target_product_id);

        if (!existing || finalScore > existing.similarity_score) {
          hasHistoryCandidates = true;
          const baseReason = edge.reason_label || 'Similar ao que você costuma comprar';
          draftsByProductId.set(edge.target_product_id, {
            product_id: edge.target_product_id,
            similarity_score: finalScore,
            relation_type: edge.relation_type,
            reason_label: `${baseReason} · Disponível no ${storeLabel}`,
            recommendation_source: 'user_history_graph',
            source_product_id: edge.source_product_id,
            valid,
          });
        }
      }
    }

    const degreeByTarget = new Map<string, number>();
    const bestEdgeByTarget = new Map<string, ProductSimilarityEdgeDoc>();

    for (const edge of interestEdges) {
      degreeByTarget.set(
        edge.target_product_id,
        (degreeByTarget.get(edge.target_product_id) ?? 0) + 1,
      );
      const prev = bestEdgeByTarget.get(edge.target_product_id);
      if (!prev || edge.similarity_score > prev.similarity_score) {
        bestEdgeByTarget.set(edge.target_product_id, edge);
      }
    }

    const maxDegree = Math.max(1, ...Array.from(degreeByTarget.values()));
    for (const [targetId, edge] of bestEdgeByTarget.entries()) {
      if (draftsByProductId.has(targetId)) continue;
      const valid = validProductsById.get(targetId);
      if (!valid) continue;

      const deg = degreeByTarget.get(targetId) ?? 1;
      const centralityNorm = deg / maxDegree;
      const prefAdj = computePricePreferenceAdjustment(
        edge.product_type_key,
        valid.comparable_price,
        valid.store_offer.discount_percent,
        brandPriceMode,
      );

      const baseGraphQuality = edge.similarity_score * (hasHistoryCandidates ? 0.82 : 0.88);
      const fallbackScore = clampScore(
        baseGraphQuality + centralityNorm * 0.04 + prefAdj.delta,
      );

      const reasonTag = prefAdj.tag ?? `Destaque no ${storeLabel}`;
      draftsByProductId.set(targetId, {
        product_id: targetId,
        similarity_score: fallbackScore,
        relation_type: edge.relation_type,
        reason_label: `Destaque no grafo · ${reasonTag}`,
        recommendation_source: 'taxonomy_graph_fallback',
        source_product_id: null,
        valid,
      });
    }

    const mappingKeySet = new Set(mapping.taxonomy_keys);
    const items = finalizeBucketItems(Array.from(draftsByProductId.values()), mappingKeySet);

    pendingBuckets.push({
      mapping,
      usedUserHistory: hasHistoryCandidates,
      catalogFallbackUsed: false,
      items,
    });
  }

  const sparseBuckets = pendingBuckets.filter(
    (b) => b.items.length === 0 && b.mapping.taxonomy_keys.length > 0,
  );
  if (sparseBuckets.length > 0 && dataStore.listCatalogProductsByTaxonomyKeys) {
    const sparseTaxonomyKeys = Array.from(
      new Set(sparseBuckets.flatMap((b) => b.mapping.taxonomy_keys)),
    );
    const fallbackCatalogDocs =
      await dataStore.listCatalogProductsByTaxonomyKeys(sparseTaxonomyKeys);

    const fallbackDocsByKey = new Map<string, SimilarityCatalogProduct[]>();
    for (const doc of fallbackCatalogDocs) {
      const docKey = (doc.product_type_key ?? '').trim().toLowerCase();
      if (!docKey) continue;
      if (!catalogById.has(doc.id)) {
        catalogById.set(doc.id, doc);
        indexCatalogEan(doc.id, doc);
      }
      const ean = resolveProductEan(doc);
      if (ean && userHistoryEans.has(ean)) {
        userSeedProductIds.add(doc.id);
      }
      const valid = registerValidStoreProduct(doc.id, doc);
      if (!valid) continue;
      const list = fallbackDocsByKey.get(docKey);
      if (list) list.push(doc);
      else fallbackDocsByKey.set(docKey, [doc]);
    }

    sortTaxonomyPriceRanges();

    for (const bucket of sparseBuckets) {
      const mappingKeySet = new Set(bucket.mapping.taxonomy_keys);
      const fallbackDrafts: InterestCandidateDraft[] = [];

      for (const key of bucket.mapping.taxonomy_keys) {
        const docsForKey = fallbackDocsByKey.get(key) ?? [];
        for (const doc of docsForKey) {
          const valid = validProductsById.get(doc.id);
          if (!valid) continue;
          const prefAdj = computePricePreferenceAdjustment(
            key,
            valid.comparable_price,
            valid.store_offer.discount_percent,
            brandPriceMode,
          );
          const isHistoryBonus = userSeedProductIds.has(doc.id) ? 0.04 : 0;
          const fallbackScore = clampScore(0.76 + prefAdj.delta + isHistoryBonus);
          const reasonTag = prefAdj.tag ?? `Disponível no ${storeLabel}`;

          fallbackDrafts.push({
            product_id: doc.id,
            similarity_score: fallbackScore,
            relation_type: 'attribute_fallback',
            reason_label: `Seleção ${bucket.mapping.label} · ${reasonTag}`,
            recommendation_source: 'store_catalog_fallback',
            source_product_id: null,
            valid,
          });
        }
      }

      const fallbackItems = finalizeBucketItems(fallbackDrafts, mappingKeySet);
      if (fallbackItems.length > 0) {
        bucket.items = fallbackItems;
        bucket.catalogFallbackUsed = true;
      }
    }
  }

  const rawLegacyBuckets: InterestRecommendationsBucket[] = pendingBuckets.map((pending) => ({
    interest_id: pending.mapping.interest_id,
    canonical_interest_id: pending.mapping.canonical_interest_id,
    label: pending.mapping.label,
    mapped_taxonomy_keys: pending.mapping.taxonomy_keys,
    used_user_history: pending.usedUserHistory,
    catalog_fallback_used: pending.catalogFallbackUsed,
    total_returned: pending.items.length,
    items: pending.items,
  }));

  const balancedLegacy = allocateBalancedInterestBuckets(
    rawLegacyBuckets,
    limitPerInterest,
    globalLimit,
  );

  return {
    ok: true,
    store: targetStore,
    store_slug: targetStore,
    network: targetStore,
    store_label: storeLabel,
    limit_per_interest: limitPerInterest,
    limit: globalLimit,
    brand_price_preference: userContext.brand_price_preference,
    brand_price_mode: brandPriceMode,
    total_recommendations: balancedLegacy.totalRecommendations,
    interests: balancedLegacy.buckets,
  };
}
