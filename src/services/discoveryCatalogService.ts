import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { Firestore } from 'firebase-admin/firestore';
import { z } from 'zod';
import { getDb } from '../config/firebase.ts';
import {
  buildGeminiClientOptions,
  CURATION_GEMINI_MODEL,
  resolveGeminiServerConfig,
} from '../engines/curationAiSuggester.ts';
import {
  canonicalizeHomeStorageLocation,
  OFFICIAL_STORAGE_LOCATIONS,
} from '../engines/taxonomy.ts';
import { recordExternalApiCall } from './apiTelemetryService.ts';
import type {
  DietaryAttribute,
  MarketCacheOfferRecord,
  SimilarityCatalogProduct,
} from './productSimilarityGraphService.ts';
import {
  curateRealDiscoveryShowcaseForCategory,
  DISCOVERY_SHOWCASE_DEFAULT_TARGET_PER_CATEGORY,
  DISCOVERY_SHOWCASE_MAX_PER_CATEGORY,
  DISCOVERY_SHOWCASE_MIN_PER_CATEGORY,
  DISCOVERY_SHOWCASE_MODEL_ID,
  resolveSeasonalDiscoveryContext,
} from './discoveryShowcaseEngine.ts';

export type DiscoveryStorageLocation = (typeof OFFICIAL_STORAGE_LOCATIONS)[number];

export const DISCOVERY_CATALOG_COLLECTION = 'discovery_catalog';
export const DISCOVERY_CATALOG_CONTROL_COLLECTION = 'config';
export const DISCOVERY_CATALOG_CONTROL_DOC_ID = 'discovery_catalog_control';
export const DISCOVERY_CATALOG_DEFAULT_PAUSED = true;
export const PRODUCT_TAXONOMY_COLLECTION = 'product_taxonomy';
export const GLOBAL_PRODUCTS_CATALOG_COLLECTION = 'global_products_catalog';
export const DISCOVERY_PUBLIC_CACHE_TTL_MS = 15 * 60 * 1000;
export const DISCOVERY_STALE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DISCOVERY_WEEKLY_SCHEDULE_DAY_BRT = 0; // Domingo
export const DISCOVERY_WEEKLY_SCHEDULE_HOUR_BRT = 4; // 04:00 BRT
export const DISCOVERY_TARGET_MIN_ITEMS = DISCOVERY_SHOWCASE_MIN_PER_CATEGORY;
export const DISCOVERY_TARGET_MAX_ITEMS = DISCOVERY_SHOWCASE_MAX_PER_CATEGORY;

export function isDiscoveryCatalogPausedByEnv(): boolean {
  const raw = (process.env.DISCOVERY_CATALOG_PAUSED ?? '').trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'off') return false;
  if (raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on') return true;
  return DISCOVERY_CATALOG_DEFAULT_PAUSED;
}

export const DISCOVERY_IMAGE_THEMES = [
  'vinho_tinto',
  'vinho_branco_rose',
  'espumante',
  'cerveja_artesanal',
  'cafe_especial',
  'corte_churrasco',
  'linguica_aves',
  'queijo_tabua',
  'frios_charcutaria',
  'chocolate_doce',
  'proteina_fitness',
  'organico_hortifruti',
  'lanche_snack',
  'pao_padaria',
  'acompanhamento_molho',
  'bebida_sem_alcool',
  'bebes_cuidados',
  'beleza_cuidados',
  'casa_limpeza',
  'carvao_preparo',
] as const;

export type DiscoveryImageTheme = (typeof DISCOVERY_IMAGE_THEMES)[number];

export const DISCOVERY_CONTAINS_TAGS = [
  'lactose',
  'acucar',
  'gluten',
  'alcool',
  'carne',
  'origem_animal',
] as const;

export type DiscoveryContainsTag = (typeof DISCOVERY_CONTAINS_TAGS)[number];

export const DISCOVERY_AFFINITY_TAGS = [
  'fitness',
  'gourmet',
  'pratico',
  'economico',
  'familia',
  'individual',
] as const;

export type DiscoveryAffinityTag = (typeof DISCOVERY_AFFINITY_TAGS)[number];

export const DISCOVERY_INTEREST_IDS = [
  'vinhos_espumantes',
  'cervejas_especiais',
  'cafes_especiais',
  'churrasco_cortes',
  'queijos_frios',
  'chocolates_doces',
  'fitness_proteinas',
  'saudavel_organicos',
  'lanches_praticidade',
  'bebes_fraldas',
  'beleza_cuidados',
  'casa_limpeza',
] as const;

export type DiscoveryInterestId = (typeof DISCOVERY_INTEREST_IDS)[number];

export interface DiscoveryInterestDefinition {
  id: DiscoveryInterestId;
  label: string;
  short_label: string;
  description: string;
  default_storage_location: DiscoveryStorageLocation;
  suggested_slot_roles: ReadonlyArray<string>;
  taxonomy_hints: ReadonlyArray<string>;
}

export const DISCOVERY_INTEREST_DEFINITIONS: ReadonlyArray<DiscoveryInterestDefinition> = [
  {
    id: 'vinhos_espumantes',
    label: 'Vinhos & Espumantes',
    short_label: 'Vinhos',
    description:
      'Vinhos tintos, brancos, rosés, espumantes, opções sem álcool e acompanhamentos clássicos de adega e harmonização.',
    default_storage_location: 'Despensa/Armário',
    suggested_slot_roles: [
      'vinho tinto',
      'vinho branco',
      'vinho rose',
      'espumante',
      'bebida sem alcool',
      'acompanhamento',
      'queijo harmonizacao',
    ],
    taxonomy_hints: ['vinhos', 'espumantes', 'queijos', 'azeitonas', 'castanhas', 'torradas'],
  },
  {
    id: 'cervejas_especiais',
    label: 'Cervejas Especiais',
    short_label: 'Cervejas',
    description:
      'Cervejas artesanais (IPA, Weiss, Pilsen puro malte, Stout, sem álcool, sem glúten) e petiscos de boteco em casa.',
    default_storage_location: 'Geladeira',
    suggested_slot_roles: [
      'cerveja ipa',
      'cerveja pilsen',
      'cerveja de trigo',
      'cerveja escura',
      'cerveja sem alcool',
      'petisco',
    ],
    taxonomy_hints: ['cervejas', 'amendoim', 'salgadinhos', 'queijos', 'embutidos', 'azeitonas'],
  },
  {
    id: 'cafes_especiais',
    label: 'Cafés Especiais',
    short_label: 'Cafés',
    description:
      'Cafés em grãos, moídos gourmet, cápsulas, descafeinados, leites vegetais e acompanhamentos de cafeteria em casa.',
    default_storage_location: 'Despensa/Armário',
    suggested_slot_roles: [
      'cafe em graos',
      'cafe moido',
      'capsula',
      'bebida lactea ou vegetal',
      'acompanhamento',
      'adocante ou preparo',
    ],
    taxonomy_hints: ['cafes', 'leites', 'bebidas_vegetais', 'biscoitos', 'chocolates', 'acucar'],
  },
  {
    id: 'churrasco_cortes',
    label: 'Churrasco & Cortes',
    short_label: 'Churrasco',
    description:
      'Cortes bovinos, suínos, aves, linguiças, opções vegetarianas na brasa, acompanhamentos, temperos, carvão e molhos.',
    default_storage_location: 'Geladeira',
    suggested_slot_roles: [
      'corte nobre',
      'corte dia a dia',
      'linguica e embutido',
      'opcao vegetariana',
      'acompanhamento',
      'tempero e molho',
      'carvao e preparo',
    ],
    taxonomy_hints: ['carnes', 'aves', 'suinos', 'linguica', 'carvao', 'farofa', 'temperos', 'pao'],
  },
  {
    id: 'queijos_frios',
    label: 'Queijos & Frios',
    short_label: 'Queijos & Frios',
    description:
      'Queijos macios, curados, sem lactose, frios fatiados, embutidos, geleias, pães e antepastos para tábuas e lanches.',
    default_storage_location: 'Geladeira',
    suggested_slot_roles: [
      'queijo macio',
      'queijo curado',
      'queijo fresco',
      'frio fatiado',
      'antepasto e geleia',
      'pao e torrada',
      'acompanhamento',
    ],
    taxonomy_hints: ['queijos', 'frios', 'embutidos', 'geleias', 'paes', 'torradas', 'azeitonas'],
  },
  {
    id: 'chocolates_doces',
    label: 'Chocolates & Doces',
    short_label: 'Chocolates',
    description:
      'Chocolates amargos, ao leite, zero açúcar, sem lactose, biscoitos recheados, sobremesas, cremes e doces variados.',
    default_storage_location: 'Despensa/Armário',
    suggested_slot_roles: [
      'chocolate amargo',
      'chocolate ao leite',
      'doce zero acucar',
      'biscoito doce',
      'sobremesa pronta',
      'creme e cobertura',
    ],
    taxonomy_hints: ['chocolates', 'biscoitos', 'doces', 'sobremesas', 'sorvetes', 'bolos'],
  },
  {
    id: 'fitness_proteinas',
    label: 'Fitness & Proteínas',
    short_label: 'Fitness',
    description:
      'Iogurtes proteicos, barras de proteína, ovos, carnes magras, proteínas vegetais, cereais integrais e snacks low carb.',
    default_storage_location: 'Geladeira',
    suggested_slot_roles: [
      'proteina lactea',
      'proteina vegetal',
      'proteina animal magra',
      'snack proteico',
      'carboidrato complexo',
      'bebida funcional',
    ],
    taxonomy_hints: ['iogurtes', 'ovos', 'frango', 'aveia', 'pasta_de_amendoim', 'whey', 'barras'],
  },
  {
    id: 'saudavel_organicos',
    label: 'Saudável & Orgânicos',
    short_label: 'Saudável',
    description:
      'Hortifruti orgânico, grãos integrais, sementes, bebidas vegetais, azeites, produtos sem glúten e sem lactose.',
    default_storage_location: 'Despensa/Armário',
    suggested_slot_roles: [
      'hortifruti organico',
      'grao e semente',
      'bebida vegetal',
      'snack natural',
      'tempero natural',
      'cafe da manha saudavel',
    ],
    taxonomy_hints: ['hortifruti', 'organicos', 'graos', 'azeites', 'bebidas_vegetais', 'frutas'],
  },
  {
    id: 'lanches_praticidade',
    label: 'Lanches & Praticidade',
    short_label: 'Lanches',
    description:
      'Pratos prontos, congelados rápidos para airfryer, pães de queijo, wraps, snacks de lancheira e sopas práticas.',
    default_storage_location: 'Freezer',
    suggested_slot_roles: [
      'refeicao rapida',
      'salgado airfryer',
      'pao e wrap',
      'snack rapido',
      'bebida pronta',
      'sobremesa pratica',
    ],
    taxonomy_hints: ['congelados', 'salgados', 'paes', 'biscoitos', 'sucos', 'refeicoes'],
  },
  {
    id: 'bebes_fraldas',
    label: 'Bebês & Fraldas',
    short_label: 'Bebês',
    description:
      'Fraldas descartáveis, lenços umedecidos, pomadas, higiene suave infantil, papinhas, fórmulas e snacks para bebês.',
    default_storage_location: 'Banheiro',
    suggested_slot_roles: [
      'fralda',
      'lenco umedecido',
      'higiene bebe',
      'alimentacao infantil',
      'cuidado pele bebe',
      'lavagem roupas bebe',
    ],
    taxonomy_hints: ['fraldas', 'lencos', 'bebe', 'infantil', 'sabonete', 'shampoo', 'papinha'],
  },
  {
    id: 'beleza_cuidados',
    label: 'Beleza & Cuidados',
    short_label: 'Beleza',
    description:
      'Cuidados com cabelos, pele, corpo, protetor solar, desodorantes, higiene bucal e itens de autocuidado diário.',
    default_storage_location: 'Banheiro',
    suggested_slot_roles: [
      'cabelo',
      'skincare facial',
      'hidratacao corporal',
      'banho',
      'protecao e desodorante',
      'higiene bucal',
    ],
    taxonomy_hints: ['shampoo', 'condicionador', 'sabonete', 'desodorante', 'creme', 'higiene'],
  },
  {
    id: 'casa_limpeza',
    label: 'Casa & Limpeza',
    short_label: 'Casa',
    description:
      'Lavanderia, desinfetantes, lava-louças, multiusos, aromatizadores, sacos de lixo, esponjas e organização doméstica.',
    default_storage_location: 'Área de serviço',
    suggested_slot_roles: [
      'lavanderia',
      'cozinha e louca',
      'limpeza pesada',
      'perfumacao casa',
      'descartaveis e apoio',
      'limpeza ecologica',
    ],
    taxonomy_hints: ['lavanderia', 'limpeza', 'detergente', 'amaciante', 'desinfetante', 'papel'],
  },
];

const INTEREST_DEF_MAP = new Map<DiscoveryInterestId, DiscoveryInterestDefinition>(
  DISCOVERY_INTEREST_DEFINITIONS.map((def) => [def.id, def]),
);

export function isValidDiscoveryInterestId(value: string): value is DiscoveryInterestId {
  return INTEREST_DEF_MAP.has(value as DiscoveryInterestId);
}

export function getDiscoveryInterestDefinition(
  interestId: DiscoveryInterestId,
): DiscoveryInterestDefinition {
  const def = INTEREST_DEF_MAP.get(interestId);
  if (!def) {
    throw new Error(`Categoria de interesse inválida: ${interestId}`);
  }
  return def;
}

export interface DiscoveryCatalogItem {
  item_id: string;
  product_id?: string | null;
  category_key?: DiscoveryInterestId;
  title?: string;
  display_name: string;
  brand?: string | null;
  ean?: string | null;
  search_query: string;
  product_type_key: string | null;
  slot_role: string;
  reason: string;
  note: string | null;
  default_qty: number;
  unit: 'UN' | 'KG';
  storage_location: DiscoveryStorageLocation;
  contains_tags: DiscoveryContainsTag[];
  affinity_tags: DiscoveryAffinityTag[];
  image_theme: DiscoveryImageTheme;
  preview_image_url: string | null;
  packaging_label?: string | null;
  reference_price?: number | null;
  regular_price?: number | null;
  discount_percent?: number | null;
  unit_price?: number | null;
  unit_price_label?: string | null;
  reference_store?: string | null;
  reference_store_slug?: string | null;
  has_active_offer?: boolean;
  dietary_attributes?: DietaryAttribute[];
  editorial_badge?: string | null;
  seasonal_hook?: string | null;
  is_sponsored: boolean;
  sponsor_brand: string | null;
  sponsor_sku_gtin: string | null;
  sponsor_image_url: string | null;
  boost_weight: number;
  campaign_id: string | null;
  valid_until: string | null;
}

export interface DiscoveryCatalogDoc {
  interest_id: DiscoveryInterestId;
  label: string;
  short_label: string;
  description: string;
  week_key: string;
  season_key?: string;
  season_label?: string;
  editorial_tagline?: string;
  empty_reason?: string | null;
  updated_at: string;
  generated_by: 'weekly_scheduler' | 'admin_manual' | 'missing_bootstrap';
  updated_by: string;
  model: string;
  organic_count: number;
  sponsored_count: number;
  total_count: number;
  items: DiscoveryCatalogItem[];
}

export interface DiscoveryCatalogCategoryStatus {
  interest_id: DiscoveryInterestId;
  label: string;
  short_label: string;
  exists: boolean;
  stale: boolean;
  week_key: string | null;
  updated_at: string | null;
  age_days: number | null;
  total_count: number;
  organic_count: number;
  sponsored_count: number;
  active_sponsored_count: number;
  expired_sponsored_count: number;
  mapped_taxonomy_count: number;
  generated_by: string | null;
  updated_by: string | null;
  doc: DiscoveryCatalogDoc | null;
}

export interface DiscoveryCatalogStatusReport {
  ok: true;
  paused: boolean;
  generated_at: string;
  current_week_key: string;
  schedule_rule: string;
  summary: {
    total_categories: number;
    populated_categories: number;
    missing_categories: number;
    stale_categories: number;
    total_items: number;
    total_organic_items: number;
    total_active_sponsored_items: number;
    last_updated_at: string | null;
  };
  categories: DiscoveryCatalogCategoryStatus[];
}

export interface PublicDiscoveryCatalogPayload {
  ok: true;
  deprecated: boolean;
  paused: boolean;
  deprecation_notice: string;
  replacement_endpoints: {
    taxonomy_rules: string;
    quote_candidates: string;
  };
  generated_at: string;
  cached: boolean;
  cache_ttl_seconds: number;
  season_key?: string;
  season_label?: string;
  editorial_tagline?: string;
  catalogs: Record<
    string,
    {
      interest_id: DiscoveryInterestId;
      label: string;
      short_label: string;
      week_key: string;
      season_key?: string;
      season_label?: string;
      updated_at: string;
      total_count: number;
      organic_count: number;
      sponsored_count: number;
      empty_reason?: string | null;
      items: DiscoveryCatalogItem[];
    }
  >;
}

export interface ActiveTaxonomySummaryNode {
  product_type_key: string;
  label: string;
  categoria_macro: string;
  storage_location: string;
}

export interface CatalogPreviewImageCandidate {
  product_type_key: string | null;
  display_name: string;
  image_url: string;
}

export interface DiscoveryCatalogStore {
  getCatalog(interestId: DiscoveryInterestId): Promise<DiscoveryCatalogDoc | null>;
  listCatalogs(): Promise<DiscoveryCatalogDoc[]>;
  saveCatalog(doc: DiscoveryCatalogDoc): Promise<void>;
  listActiveTaxonomyNodes(): Promise<ActiveTaxonomySummaryNode[]>;
  listCatalogPreviewImages?(): Promise<CatalogPreviewImageCandidate[]>;
  listRealCatalogProducts?(): Promise<SimilarityCatalogProduct[]>;
  listActiveMarketOffers?(): Promise<MarketCacheOfferRecord[]>;
  isPaused?(): Promise<boolean>;
}

export interface DiscoveryPoolGeneratorFn {
  (params: {
    definition: DiscoveryInterestDefinition;
    activeTaxonomyNodes: ReadonlyArray<ActiveTaxonomySummaryNode>;
    weekKey: string;
  }): Promise<{
    items: Array<Record<string, unknown>>;
    model: string;
  }>;
}

export const RefreshDiscoveryCatalogBodySchema = z.object({
  interest_id: z.string().trim().min(1).max(80).optional(),
  force: z.boolean().optional(),
  target_per_category: z.coerce
    .number()
    .int()
    .min(DISCOVERY_SHOWCASE_MIN_PER_CATEGORY)
    .max(DISCOVERY_SHOWCASE_MAX_PER_CATEGORY)
    .optional(),
});

const CONTAINS_TAG_SET = new Set<string>(DISCOVERY_CONTAINS_TAGS);
const AFFINITY_TAG_SET = new Set<string>(DISCOVERY_AFFINITY_TAGS);
const IMAGE_THEME_SET = new Set<string>(DISCOVERY_IMAGE_THEMES);

function stripDiacritics(input: string): string {
  return input.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

const DEFAULT_IMAGE_THEME_BY_INTEREST: Record<DiscoveryInterestId, DiscoveryImageTheme> = {
  vinhos_espumantes: 'vinho_tinto',
  cervejas_especiais: 'cerveja_artesanal',
  cafes_especiais: 'cafe_especial',
  churrasco_cortes: 'corte_churrasco',
  queijos_frios: 'queijo_tabua',
  chocolates_doces: 'chocolate_doce',
  fitness_proteinas: 'proteina_fitness',
  saudavel_organicos: 'organico_hortifruti',
  lanches_praticidade: 'lanche_snack',
  bebes_fraldas: 'bebes_cuidados',
  beleza_cuidados: 'beleza_cuidados',
  casa_limpeza: 'casa_limpeza',
};

export function inferDefaultImageTheme(
  interestId: DiscoveryInterestId,
  slotRole: string,
  displayName: string,
): DiscoveryImageTheme {
  const hay = stripDiacritics(`${slotRole} ${displayName}`).toLowerCase();

  if (/\b(espumante|prosecco|champagne|cava|moscatel|frisante)\b/.test(hay)) return 'espumante';
  if (/\b(vinho branco|vinho rose|sauvignon blanc|chardonnay|pinot grigio|rose)\b/.test(hay)) {
    return 'vinho_branco_rose';
  }
  if (/\b(vinho|malbec|cabernet|merlot|carmenere|syrah|tannat|pinot noir)\b/.test(hay)) {
    return 'vinho_tinto';
  }
  if (/\b(cerveja|chopp|ipa|pilsen|weiss|stout|lager|apa)\b/.test(hay)) return 'cerveja_artesanal';
  if (/\b(cafe|espresso|capsula|cappuccino|mocha|torra)\b/.test(hay)) return 'cafe_especial';
  if (/\b(carvao|acendedor|espeto|grelha|lenha|sal grosso|sal de parrilla)\b/.test(hay)) {
    return 'carvao_preparo';
  }
  if (/\b(linguica|salsichao|frango|asa|tulipa|coxa|coracao|sobrecoxa|galeto)\b/.test(hay)) {
    return 'linguica_aves';
  }
  if (/\b(picanha|ancho|chorizo|fraldinha|costela|maminha|alcatra|cupim|contrafile|bife|corte|carne)\b/.test(hay)) {
    return 'corte_churrasco';
  }
  if (/\b(queijo|brie|camembert|gorgonzola|parmesao|gouda|provolone|coalho|burrata|ricota|requeijao)\b/.test(hay)) {
    return 'queijo_tabua';
  }
  if (/\b(salame|presunto|parma|copa|peito de peru|mortadela|blanquet|lombo|embutido|frio)\b/.test(hay)) {
    return 'frios_charcutaria';
  }
  if (/\b(chocolate|cacau|bombom|trufa|brigadeiro|doce|sobremesa|bolo|biscoito doce|wafer|cookie)\b/.test(hay)) {
    return 'chocolate_doce';
  }
  if (/\b(whey|proteina|proteico|barra de proteina|creatina|iogurte|ovo|pasta de amendoim|aveia)\b/.test(hay)) {
    return 'proteina_fitness';
  }
  if (/\b(pao|torrada|baguete|focaccia|ciabatta|croissant|brioche|wrap|tapioca)\b/.test(hay)) {
    return 'pao_padaria';
  }
  if (/\b(molho|chimichurri|barbecue|geleia|antepasto|pesto|pate|farofa|azeitona|vinagrete|tempero|mostarda)\b/.test(hay)) {
    return 'acompanhamento_molho';
  }
  if (/\b(sem alcool|zero alcool|suco|cha|kombucha|agua com gas|agua tonica|bebida vegetal|leite vegetal|refrigerante)\b/.test(hay)) {
    return 'bebida_sem_alcool';
  }
  if (/\b(fralda|lenco umedecido|papinha|infantil|bebe|pomada assadura)\b/.test(hay)) {
    return 'bebes_cuidados';
  }
  if (/\b(shampoo|condicionador|sabonete|desodorante|hidratante|protetor solar|serum|creme facial|dental|bucal)\b/.test(hay)) {
    return 'beleza_cuidados';
  }
  if (/\b(detergente|amaciante|sabao|desinfetante|multiuso|alvejante|esponja|limpeza|aromatizador|saco de lixo)\b/.test(hay)) {
    return 'casa_limpeza';
  }
  if (/\b(organico|hortifruti|legume|verdura|fruta|cogumelo|salada|semente|grao|quinoa|chia|linhaca|azeite)\b/.test(hay)) {
    return 'organico_hortifruti';
  }
  if (/\b(petisco|amendoim|castanha|salgadinho|snack|chips|airfryer|congelado|nuggets|empanado|lasanha)\b/.test(hay)) {
    return 'lanche_snack';
  }

  return DEFAULT_IMAGE_THEME_BY_INTEREST[interestId];
}

export function normalizeDiscoveryImageTheme(
  raw: unknown,
  interestId: DiscoveryInterestId,
  slotRole: string,
  displayName: string,
): DiscoveryImageTheme {
  if (typeof raw === 'string') {
    const token = slugifyId(raw);
    if (IMAGE_THEME_SET.has(token)) {
      return token as DiscoveryImageTheme;
    }
  }
  return inferDefaultImageTheme(interestId, slotRole, displayName);
}

function sanitizeHttpsImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

const PREVIEW_LEXICAL_STOPWORDS = new Set([
  'de', 'da', 'do', 'das', 'dos', 'com', 'sem', 'para', 'por', 'em', 'no', 'na', 'nos', 'nas',
  'e', 'ou', 'ao', 'aos', 'a', 'o', 'as', 'os', 'um', 'uma', 'tipo', 'especial', 'tradicional',
  'original', 'pack', 'un', 'und', 'kg', 'ml', 'gr', 'pct', 'cx', 'lt',
]);

function extractCleanLexicalTokens(text: string): string[] {
  return Array.from(
    new Set(
      stripDiacritics(text)
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((tok) => tok.length >= 3 && !/^\d+$/.test(tok) && !PREVIEW_LEXICAL_STOPWORDS.has(tok)),
    ),
  );
}

/**
 * Resolve `preview_image_url` diretamente do `global_products_catalog` (HTTPS válido):
 * 1) Preferência para `product_type_key` exato (desempate por sobreposição lexical e diversidade visual);
 * 2) Fallback lexical limpo (>= 2 tokens significativos coincidentes).
 */
export function resolvePreviewImageFromCatalog(
  item: Pick<DiscoveryCatalogItem, 'product_type_key' | 'display_name' | 'search_query'>,
  candidates: ReadonlyArray<CatalogPreviewImageCandidate>,
  usedUrls?: Set<string>,
): string | null {
  if (candidates.length === 0) return null;

  const queryTokens = extractCleanLexicalTokens(`${item.display_name} ${item.search_query}`);
  const queryTokenSet = new Set(queryTokens);

  const scoreOverlap = (candidateName: string): number => {
    if (queryTokenSet.size === 0) return 0;
    const candTokens = extractCleanLexicalTokens(candidateName);
    let hits = 0;
    for (const tok of candTokens) {
      if (queryTokenSet.has(tok)) hits += 1;
    }
    return hits;
  };

  // Prioridade 1: correspondência exata de product_type_key
  if (item.product_type_key) {
    let bestUrl: string | null = null;
    let bestScore = -1;
    for (const cand of candidates) {
      if (cand.product_type_key !== item.product_type_key) continue;
      const url = sanitizeHttpsImageUrl(cand.image_url);
      if (!url) continue;
      const overlap = scoreOverlap(cand.display_name);
      const noveltyBonus = usedUrls && !usedUrls.has(url) ? 0.5 : 0;
      const total = overlap + noveltyBonus;
      if (total > bestScore) {
        bestScore = total;
        bestUrl = url;
      }
    }
    if (bestUrl) {
      usedUrls?.add(bestUrl);
      return bestUrl;
    }
  }

  // Prioridade 2: correspondência lexical limpa (>= 2 tokens significativos)
  if (queryTokenSet.size >= 2) {
    let bestUrl: string | null = null;
    let bestScore = 0;
    for (const cand of candidates) {
      const url = sanitizeHttpsImageUrl(cand.image_url);
      if (!url) continue;
      const overlap = scoreOverlap(cand.display_name);
      if (overlap < 2) continue;
      const noveltyBonus = usedUrls && !usedUrls.has(url) ? 0.25 : 0;
      const total = overlap + noveltyBonus;
      if (total > bestScore) {
        bestScore = total;
        bestUrl = url;
      }
    }
    if (bestUrl) {
      usedUrls?.add(bestUrl);
      return bestUrl;
    }
  }

  return null;
}

/**
 * Fallback externo estritamente opcional e não bloqueante (Pexels / Unsplash).
 * Só executa quando `PEXELS_API_KEY` ou `UNSPLASH_ACCESS_KEY` existir no ambiente.
 * Se ausente ou se falhar/timeout, retorna `null` sem nunca quebrar a geração.
 */
export async function fetchOptionalExternalPreviewImage(
  searchQuery: string,
  envSource: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const pexelsKey = (envSource.PEXELS_API_KEY || '').trim();
  const unsplashKey = (envSource.UNSPLASH_ACCESS_KEY || '').trim();
  if (!pexelsKey && !unsplashKey) return null;

  const query = searchQuery.trim();
  if (!query) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    if (pexelsKey) {
      const res = await fetch(
        `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=1&orientation=landscape`,
        {
          headers: { Authorization: pexelsKey },
          signal: controller.signal,
        },
      );
      if (res.ok) {
        const json = (await res.json()) as {
          photos?: Array<{ src?: { medium?: string; large?: string } }>;
        };
        const url = sanitizeHttpsImageUrl(
          json.photos?.[0]?.src?.medium ?? json.photos?.[0]?.src?.large,
        );
        if (url) return url;
      }
    }

    if (unsplashKey) {
      const res = await fetch(
        `https://api.unsplash.com/search/photos?query=${encodeURIComponent(query)}&per_page=1&orientation=landscape`,
        {
          headers: { Authorization: `Client-ID ${unsplashKey}` },
          signal: controller.signal,
        },
      );
      if (res.ok) {
        const json = (await res.json()) as {
          results?: Array<{ urls?: { small?: string; regular?: string } }>;
        };
        const url = sanitizeHttpsImageUrl(
          json.results?.[0]?.urls?.small ?? json.results?.[0]?.urls?.regular,
        );
        if (url) return url;
      }
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
  return null;
}

function slugifyId(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

/**
 * Converte Date para componentes de calendário no fuso horário de Brasília (America/Sao_Paulo = UTC-3).
 */
export function getBrtCalendarParts(date: Date): {
  year: number;
  month: number;
  day: number;
  dayOfWeek: number; // 0 = Domingo ... 6 = Sábado
  hour: number;
  minute: number;
  dateStr: string;
  weekKey: string;
} {
  const brtMs = date.getTime() - 3 * 60 * 60 * 1000;
  const brt = new Date(brtMs);
  const year = brt.getUTCFullYear();
  const month = brt.getUTCMonth() + 1;
  const day = brt.getUTCDate();
  const dayOfWeek = brt.getUTCDay();
  const hour = brt.getUTCHours();
  const minute = brt.getUTCMinutes();

  const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  // Chave semanal ancorada no domingo da semana corrente em BRT (ex.: "2026-W50-SUN20261213")
  const sundayAnchorMs = Date.UTC(year, month - 1, day - dayOfWeek);
  const sundayAnchor = new Date(sundayAnchorMs);
  const jan1Ms = Date.UTC(sundayAnchor.getUTCFullYear(), 0, 1);
  const dayOfYear = Math.floor((sundayAnchorMs - jan1Ms) / (24 * 60 * 60 * 1000));
  const weekNum = Math.floor(dayOfYear / 7) + 1;
  const weekKey = `${sundayAnchor.getUTCFullYear()}-W${String(weekNum).padStart(2, '0')}`;

  return { year, month, day, dayOfWeek, hour, minute, dateStr, weekKey };
}

function normalizeSearchQuery(raw: string, fallbackName: string): string {
  const source = (raw || fallbackName || '').replace(/[^\p{L}\p{N}\s-]/gu, ' ').trim();
  const words = source.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) return 'produto mercado';
  if (words.length === 1) {
    const fallbackWords = fallbackName
      .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length > 0);
    const combined = fallbackWords.length >= 2 ? fallbackWords : [words[0]!, 'mercado'];
    return combined.slice(0, 5).join(' ');
  }
  return words.slice(0, 5).join(' ');
}

function normalizeContainsTags(raw: unknown): DiscoveryContainsTag[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<DiscoveryContainsTag>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const token = slugifyId(entry);
    if (CONTAINS_TAG_SET.has(token)) {
      out.add(token as DiscoveryContainsTag);
      continue;
    }
    if (token.includes('leite') || token.includes('lact')) out.add('lactose');
    else if (token.includes('acucar') || token.includes('sugar')) out.add('acucar');
    else if (token.includes('glut') || token.includes('trigo')) out.add('gluten');
    else if (token.includes('alco')) out.add('alcool');
    else if (token.includes('carn') || token.includes('bovin') || token.includes('suin') || token.includes('frang')) {
      out.add('carne');
      out.add('origem_animal');
    } else if (token.includes('animal') || token.includes('ovo') || token.includes('mel')) {
      out.add('origem_animal');
    }
  }
  return Array.from(out);
}

function normalizeAffinityTags(raw: unknown): DiscoveryAffinityTag[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<DiscoveryAffinityTag>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const token = slugifyId(entry);
    if (AFFINITY_TAG_SET.has(token)) {
      out.add(token as DiscoveryAffinityTag);
      continue;
    }
    if (token.includes('fit') || token.includes('prot')) out.add('fitness');
    else if (token.includes('gourm') || token.includes('prem') || token.includes('artesan')) out.add('gourmet');
    else if (token.includes('prat') || token.includes('rapid')) out.add('pratico');
    else if (token.includes('econ') || token.includes('barat') || token.includes('dia')) out.add('economico');
    else if (token.includes('famil') || token.includes('compart')) out.add('familia');
    else if (token.includes('indiv') || token.includes('sozinho')) out.add('individual');
  }
  return Array.from(out);
}

function sanitizeOptionalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeValidUntil(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function isSponsoredItemActive(
  item: Pick<DiscoveryCatalogItem, 'is_sponsored' | 'valid_until'>,
  nowMs: number = Date.now(),
): boolean {
  if (!item.is_sponsored) return false;
  if (!item.valid_until) return true;
  const expiresMs = Date.parse(item.valid_until);
  if (!Number.isFinite(expiresMs)) return true;
  return expiresMs > nowMs;
}

export function filterExpiredDiscoveryItems(
  items: ReadonlyArray<DiscoveryCatalogItem>,
  nowMs: number = Date.now(),
): DiscoveryCatalogItem[] {
  return items.filter((item) => {
    if (!item.is_sponsored) return true;
    return isSponsoredItemActive(item, nowMs);
  });
}

export function sanitizeDiscoveryItem(
  raw: Record<string, unknown>,
  options: {
    interestId: DiscoveryInterestId;
    activeTaxonomyKeys: ReadonlySet<string>;
    fallbackStorageLocation: DiscoveryStorageLocation;
    index: number;
    forceOrganic?: boolean;
  },
): DiscoveryCatalogItem | null {
  const displayName =
    typeof raw.display_name === 'string' ? raw.display_name.replace(/\s+/g, ' ').trim() : '';
  if (displayName.length < 2) return null;

  const rawQuery = typeof raw.search_query === 'string' ? raw.search_query.trim() : '';
  const searchQuery = normalizeSearchQuery(rawQuery, displayName);

  const rawTypeKey =
    typeof raw.product_type_key === 'string' ? raw.product_type_key.trim() : '';
  const productTypeKey =
    rawTypeKey.length > 0 && options.activeTaxonomyKeys.has(rawTypeKey) ? rawTypeKey : null;

  const slotRoleRaw =
    typeof raw.slot_role === 'string' ? raw.slot_role.replace(/\s+/g, ' ').trim().toLowerCase() : '';
  const slotRole = slotRoleRaw.length >= 2 ? slotRoleRaw.slice(0, 48) : 'destaque';

  const reasonRaw =
    typeof raw.reason === 'string' ? raw.reason.replace(/\s+/g, ' ').trim() : '';
  const reason =
    reasonRaw.length >= 4
      ? reasonRaw.slice(0, 180)
      : `Boa opção para variar suas compras em ${getDiscoveryInterestDefinition(options.interestId).label}.`;

  const noteRaw = typeof raw.note === 'string' ? raw.note.replace(/\s+/g, ' ').trim() : '';
  const note = noteRaw.length > 0 ? noteRaw.slice(0, 140) : null;

  const rawQty = Number(raw.default_qty);
  const defaultQty =
    Number.isFinite(rawQty) && rawQty > 0 ? Math.min(20, Math.round(rawQty * 100) / 100) : 1;

  const rawUnit = typeof raw.unit === 'string' ? raw.unit.trim().toUpperCase() : 'UN';
  const unit: 'UN' | 'KG' = rawUnit === 'KG' ? 'KG' : 'UN';

  const rawStorage = typeof raw.storage_location === 'string' ? raw.storage_location : '';
  const canonicalStorage = canonicalizeHomeStorageLocation(rawStorage, {
    descricao: displayName,
  });
  const storageLocation: DiscoveryStorageLocation =
    canonicalStorage && OFFICIAL_STORAGE_LOCATIONS.includes(canonicalStorage)
      ? canonicalStorage
      : options.fallbackStorageLocation;

  const containsTags = normalizeContainsTags(raw.contains_tags);
  const affinityTags = normalizeAffinityTags(raw.affinity_tags);
  const imageTheme = normalizeDiscoveryImageTheme(
    raw.image_theme,
    options.interestId,
    slotRole,
    displayName,
  );
  const previewImageUrl = sanitizeHttpsImageUrl(raw.preview_image_url);

  const isSponsored = options.forceOrganic === true ? false : raw.is_sponsored === true;
  const sponsorBrand =
    isSponsored && typeof raw.sponsor_brand === 'string' && raw.sponsor_brand.trim()
      ? raw.sponsor_brand.trim().slice(0, 80)
      : null;
  const sponsorSkuGtin =
    isSponsored && typeof raw.sponsor_sku_gtin === 'string' && raw.sponsor_sku_gtin.trim()
      ? raw.sponsor_sku_gtin.trim().slice(0, 32)
      : null;
  const sponsorImageUrl = isSponsored ? sanitizeOptionalUrl(raw.sponsor_image_url) : null;
  const rawBoost = Number(raw.boost_weight);
  const boostWeight =
    isSponsored && Number.isFinite(rawBoost)
      ? Math.max(0, Math.min(100, Math.round(rawBoost)))
      : 0;
  const campaignId =
    isSponsored && typeof raw.campaign_id === 'string' && raw.campaign_id.trim()
      ? raw.campaign_id.trim().slice(0, 80)
      : null;
  const validUntil = isSponsored ? sanitizeValidUntil(raw.valid_until) : null;

  const rawItemId = typeof raw.item_id === 'string' ? slugifyId(raw.item_id) : '';
  const generatedSlug = slugifyId(`${options.interestId}_${displayName}`);
  const itemId =
    rawItemId.length >= 3
      ? rawItemId
      : generatedSlug.length >= 3
        ? generatedSlug
        : `${options.interestId}_item_${options.index + 1}`;

  return {
    item_id: itemId,
    display_name: displayName.slice(0, 96),
    search_query: searchQuery,
    product_type_key: productTypeKey,
    slot_role: slotRole,
    reason,
    note,
    default_qty: defaultQty,
    unit,
    storage_location: storageLocation,
    contains_tags: containsTags,
    affinity_tags: affinityTags,
    image_theme: imageTheme,
    preview_image_url: previewImageUrl,
    is_sponsored: isSponsored,
    sponsor_brand: sponsorBrand,
    sponsor_sku_gtin: sponsorSkuGtin,
    sponsor_image_url: sponsorImageUrl,
    boost_weight: boostWeight,
    campaign_id: campaignId,
    valid_until: validUntil,
  };
}

/**
 * Preserva 100% intactos os itens patrocinados (`is_sponsored: true`) ainda válidos
 * da coleção existente e combina com os itens orgânicos recém-gerados sem colisão de `item_id`.
 * Itens patrocinados expirados (`valid_until <= nowMs`) são descartados na regeneração.
 */
export function mergeSponsoredAndOrganicItems(
  existingItems: ReadonlyArray<DiscoveryCatalogItem>,
  freshOrganicItems: ReadonlyArray<DiscoveryCatalogItem>,
  nowMs: number = Date.now(),
): {
  merged: DiscoveryCatalogItem[];
  preservedSponsoredCount: number;
  droppedExpiredSponsoredCount: number;
  organicCount: number;
} {
  const activeSponsored: DiscoveryCatalogItem[] = [];
  let droppedExpiredSponsoredCount = 0;
  const usedIds = new Set<string>();
  const usedNames = new Set<string>();

  for (const item of existingItems) {
    if (!item.is_sponsored) continue;
    if (!isSponsoredItemActive(item, nowMs)) {
      droppedExpiredSponsoredCount += 1;
      continue;
    }
    const idKey = item.item_id.trim();
    if (!idKey || usedIds.has(idKey)) continue;
    usedIds.add(idKey);
    activeSponsored.push(structuredClone(item));
  }

  const organicPool: DiscoveryCatalogItem[] = [];
  for (const item of freshOrganicItems) {
    if (item.is_sponsored) continue;
    const normName = stripDiacritics(item.display_name).toLowerCase().trim();
    if (!normName || usedNames.has(normName)) continue;
    usedNames.add(normName);

    let finalId = item.item_id;
    let suffix = 2;
    while (usedIds.has(finalId)) {
      finalId = `${item.item_id}_${suffix}`;
      suffix += 1;
    }
    usedIds.add(finalId);
    organicPool.push({
      ...item,
      item_id: finalId,
      is_sponsored: false,
      sponsor_brand: null,
      sponsor_sku_gtin: null,
      sponsor_image_url: null,
      boost_weight: 0,
      campaign_id: null,
      valid_until: null,
    });
  }

  return {
    merged: [...activeSponsored, ...organicPool],
    preservedSponsoredCount: activeSponsored.length,
    droppedExpiredSponsoredCount,
    organicCount: organicPool.length,
  };
}

function selectRelevantTaxonomyNodesForPrompt(
  definition: DiscoveryInterestDefinition,
  activeNodes: ReadonlyArray<ActiveTaxonomySummaryNode>,
): ActiveTaxonomySummaryNode[] {
  if (activeNodes.length <= 120) return [...activeNodes];
  const hints = definition.taxonomy_hints.map((h) => stripDiacritics(h).toLowerCase());
  const scored = activeNodes.map((node) => {
    const hay = stripDiacritics(
      `${node.product_type_key} ${node.label} ${node.categoria_macro}`,
    ).toLowerCase();
    let score = 0;
    for (const h of hints) {
      if (hay.includes(h)) score += 10;
    }
    return { node, score };
  });
  scored.sort((a, b) => b.score - a.score || a.node.product_type_key.localeCompare(b.node.product_type_key));
  return scored.slice(0, 120).map((s) => s.node);
}

const DISCOVERY_GEMINI_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    items: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          item_id: { type: Type.STRING },
          display_name: { type: Type.STRING },
          search_query: { type: Type.STRING },
          product_type_key: { type: Type.STRING, nullable: true },
          slot_role: { type: Type.STRING },
          reason: { type: Type.STRING },
          note: { type: Type.STRING, nullable: true },
          default_qty: { type: Type.NUMBER },
          unit: { type: Type.STRING, enum: ['UN', 'KG'] },
          storage_location: {
            type: Type.STRING,
            enum: [...OFFICIAL_STORAGE_LOCATIONS],
          },
          contains_tags: {
            type: Type.ARRAY,
            items: {
              type: Type.STRING,
              enum: [...DISCOVERY_CONTAINS_TAGS],
            },
          },
          affinity_tags: {
            type: Type.ARRAY,
            items: {
              type: Type.STRING,
              enum: [...DISCOVERY_AFFINITY_TAGS],
            },
          },
          image_theme: {
            type: Type.STRING,
            enum: [...DISCOVERY_IMAGE_THEMES],
          },
        },
        required: [
          'item_id',
          'display_name',
          'search_query',
          'product_type_key',
          'slot_role',
          'reason',
          'default_qty',
          'unit',
          'storage_location',
          'contains_tags',
          'affinity_tags',
          'image_theme',
        ],
      },
    },
  },
  required: ['items'],
};

export function buildDiscoveryCatalogPrompt(params: {
  definition: DiscoveryInterestDefinition;
  taxonomySample: ReadonlyArray<ActiveTaxonomySummaryNode>;
  weekKey: string;
}): { systemInstruction: string; userPrompt: string } {
  const taxonomyLines =
    params.taxonomySample.length > 0
      ? params.taxonomySample
          .map((n) => `- ${n.product_type_key} (${n.label} | ${n.storage_location})`)
          .join('\n')
      : '- (nenhum nó disponível; usar null)';

  const systemInstruction = [
    'Você é o curador de gôndola de supermercado brasileiro do Recompra Core.',
    'Sua tarefa é gerar um catálogo semanal editorial (não patrocinado), autêntico e rico de 42 a 48 opções de supermercado para uma categoria de interesse.',
    'REGRAS ESTRITAS:',
    '1) CURADORIA PRIMEIRO, TAXONOMIA DEPOIS (ADERÊNCIA ESTRITA AO TEMA): Escolha primeiro os produtos reais e desejáveis da categoria na gôndola; somente depois cheque se há correspondência exata na taxonomia. É ESTRITAMENTE PROIBIDO inserir itens genéricos de rotina/limpeza fora do tema (como saco de lixo, detergente, esponja, papel toalha, maçã ou básicos desconexos) para preencher cota. Pelo menos 70% do pool DEVE ser composto por especialidades autênticas e protagonistas da categoria (ex.: em Churrasco, cortes reais como Picanha, Ancho, Chorizo, Fraldinha, Costela, Cupim, Linguiça Toscana/Cuiabana, Coração de Frango, Queijo Coalho, Pão de Alho, Farofa, Chimichurri, Carvão; em Vinhos, uvas/estilos variados + acompanhamentos reais de adega).',
    '2) PROIBIÇÃO ABSOLUTA DE `product_type_key` APROXIMADO: `product_type_key` SÓ pode ser preenchido quando o item for SEMANTICAMENTE IDÊNTICO ao nó da whitelist (exatamente o mesmo produto, nunca um substituto ou parente próximo). É estritamente proibido aproximar itens diferentes para "caber" na taxonomia (ex.: NUNCA mapear Carvão ou Espeto para `saco_de_lixo`, Abacaxi para `mamao`, Pimentão para `cenoura`, Queijo Coalho para `queijo_minas_frescal`, Pão de Alho para `pao_frances` ou Linguiça para `kit_petisco`). Na mínima dúvida — ou sempre que for uma especialidade fora dos nós exatos da lista — envie OBRIGATORIAMENTE `product_type_key: null` com um `search_query` limpo de gôndola. Nunca invente chaves fora da whitelist.',
    '3) PROIBIR REPETIÇÃO ARTIFICIAL DE ADJETIVOS: NUNCA carimbe "Orgânico" (nem qualquer outro adjetivo repetitivo como "Artesanal", "Gourmet" ou "Premium") em todos ou na maioria dos itens. Reserve "Orgânico" exclusivamente para a categoria `saudavel_organicos` ou, nas demais categorias, no máximo 1 a 2 opções pontuais quando fizer sentido natural na gôndola.',
    '4) ALTERNATIVAS DE RESTRIÇÃO DENTRO DO PRÓPRIO TEMA: Inclua variedade real para restrições alimentares (`sem_lactose`, `zero_acucar`, `sem_gluten`, `sem_alcool`, `vegetariano`) SEMPRE mantendo cada alternativa 100% fiel ao interesse atual (ex.: vinho ou espumante sem álcool em Vinhos; cerveja sem álcool ou sem glúten em Cervejas; espetinho de legumes, cogumelos na brasa ou queijo coalho em Churrasco), marcando `contains_tags` apenas com os ingredientes realmente presentes.',
    '5) NUNCA cite marcas comerciais específicas (mantenha nomes genéricos limpos de gôndola, ex.: "Queijo Brie", "Vinho Tinto Malbec", "Café Especial em Grãos Torra Média").',
    '6) `contains_tags` aceita SOMENTE: "lactose", "acucar", "gluten", "alcool", "carne", "origem_animal". Se o item não contém nenhum desses, retorne [].',
    '7) `affinity_tags` aceita SOMENTE: "fitness", "gourmet", "pratico", "economico", "familia", "individual". Escolha 1 a 3 tags por item.',
    '8) `search_query` deve ter de 2 a 5 palavras limpas de busca em supermercado brasileiro.',
    '9) `storage_location` DEVE ser exatamente um dos 6 locais oficiais: ' +
      OFFICIAL_STORAGE_LOCATIONS.map((l) => `"${l}"`).join(', ') +
      '.',
    '10) `slot_role` agrupa a função do item na montagem do deck (ex.: ' +
      params.definition.suggested_slot_roles.join(', ') +
      '). Distribua os itens entre vários `slot_role` diferentes.',
    '11) `reason` deve ter 1 frase curta e direta em português (máx. 120 caracteres). `note` é opcional (dica curta ou null).',
    '12) `image_theme` DEVE ser exatamente uma destas 20 chaves visuais fechadas: ' +
      DISCOVERY_IMAGE_THEMES.map((t) => `"${t}"`).join(', ') +
      '. Escolha o tema visual que melhor representa a foto editorial do item.',
  ].join('\n');

  const userPrompt = [
    `Categoria de interesse: ${params.definition.id} — ${params.definition.label}`,
    `Descrição: ${params.definition.description}`,
    `Semana de referência: ${params.weekKey}`,
    `Quantidade desejada: entre ${DISCOVERY_TARGET_MIN_ITEMS} e ${DISCOVERY_TARGET_MAX_ITEMS} itens distintos, autênticos ao tema e sem repetições.`,
    '',
    'WHITELIST DE product_type_key ATIVOS (preencha SOMENTE se o item for 100% semanticamente idêntico ao nó; caso contrário, use obrigatoriamente null — NÃO force aproximações nem escolha produtos só para preencher esta lista):',
    taxonomyLines,
  ].join('\n');

  return { systemInstruction, userPrompt };
}

function isGeminiAuthOrExpressError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /401|403|api key|unauthenticated|permission|vertex/i.test(msg);
}

export async function generateOrganicDiscoveryPoolWithGemini(params: {
  definition: DiscoveryInterestDefinition;
  activeTaxonomyNodes: ReadonlyArray<ActiveTaxonomySummaryNode>;
  weekKey: string;
}): Promise<{ items: Array<Record<string, unknown>>; model: string }> {
  const cfg = resolveGeminiServerConfig();
  if (!cfg.configured || !cfg.apiKey) {
    throw new Error(
      'GEMINI_API_KEY / GOOGLE_API_KEY ausente no ambiente do servidor para gerar discovery_catalog.',
    );
  }

  const taxonomySample = selectRelevantTaxonomyNodesForPrompt(
    params.definition,
    params.activeTaxonomyNodes,
  );
  const { systemInstruction, userPrompt } = buildDiscoveryCatalogPrompt({
    definition: params.definition,
    taxonomySample,
    weekKey: params.weekKey,
  });

  const executeCall = async (forceStandardApi: boolean): Promise<string> => {
    const clientOpts = buildGeminiClientOptions(process.env, { forceStandardApi });
    if (!clientOpts) {
      throw new Error(
        'GEMINI_API_KEY / GOOGLE_API_KEY ausente ao inicializar o cliente Gemini para discovery_catalog.',
      );
    }
    const ai = new GoogleGenAI(
      clientOpts.vertexai === true ? clientOpts : { ...clientOpts, vertexai: false },
    );
    const response = await ai.models.generateContent({
      model: CURATION_GEMINI_MODEL,
      contents: userPrompt,
      config: {
        systemInstruction,
        temperature: 0.55,
        responseMimeType: 'application/json',
        responseSchema: DISCOVERY_GEMINI_RESPONSE_SCHEMA,
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
      },
    });
    const text = response.text;
    if (!text || text.trim().length === 0) {
      throw new Error(`Gemini retornou resposta vazia para discovery_catalog/${params.definition.id}.`);
    }
    return text;
  };

  const startedAt = Date.now();
  let rawText = '';
  try {
    rawText = await executeCall(false);
    recordExternalApiCall({
      provider: 'gemini_ai',
      operation: `discovery_catalog:${params.definition.id}`,
      ok: true,
      httpStatus: 200,
      latencyMs: Date.now() - startedAt,
    });
  } catch (primaryErr) {
    if (cfg.mode === 'vertex_express' && isGeminiAuthOrExpressError(primaryErr)) {
      try {
        rawText = await executeCall(true);
        recordExternalApiCall({
          provider: 'gemini_ai',
          operation: `discovery_catalog:${params.definition.id}:fallback_std`,
          ok: true,
          httpStatus: 200,
          latencyMs: Date.now() - startedAt,
        });
      } catch (fallbackErr) {
        recordExternalApiCall({
          provider: 'gemini_ai',
          operation: `discovery_catalog:${params.definition.id}`,
          ok: false,
          httpStatus: 502,
          latencyMs: Date.now() - startedAt,
          errorMessage: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
        });
        throw fallbackErr;
      }
    } else {
      recordExternalApiCall({
        provider: 'gemini_ai',
        operation: `discovery_catalog:${params.definition.id}`,
        ok: false,
        httpStatus: 502,
        latencyMs: Date.now() - startedAt,
        errorMessage: primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
      });
      throw primaryErr;
    }
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (parseErr) {
    throw new Error(
      `Falha ao fazer parse do JSON do Gemini para ${params.definition.id}: ${
        parseErr instanceof Error ? parseErr.message : String(parseErr)
      }`,
    );
  }

  const record =
    parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)
      ? (parsedJson as Record<string, unknown>)
      : null;
  const rawItems = Array.isArray(record?.items) ? record.items : [];
  const objectItems = rawItems.filter(
    (entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
  );

  if (objectItems.length === 0) {
    throw new Error(
      `Gemini não retornou itens válidos para discovery_catalog/${params.definition.id}.`,
    );
  }

  return {
    items: objectItems,
    model: CURATION_GEMINI_MODEL,
  };
}

function hydrateDiscoveryCatalogDoc(
  interestId: DiscoveryInterestId,
  raw: Record<string, unknown>,
): DiscoveryCatalogDoc {
  const def = getDiscoveryInterestDefinition(interestId);
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: DiscoveryCatalogItem[] = [];

  for (let i = 0; i < rawItems.length; i += 1) {
    const entry = rawItems[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const displayName =
      typeof rec.display_name === 'string' ? rec.display_name.trim() : '';
    if (!displayName) continue;
    const unit: 'UN' | 'KG' = rec.unit === 'KG' ? 'KG' : 'UN';
    const rawStorage = typeof rec.storage_location === 'string' ? rec.storage_location : '';
    const canonicalStorage = canonicalizeHomeStorageLocation(rawStorage, {
      descricao: displayName,
    });
    const storageLocation: DiscoveryStorageLocation =
      canonicalStorage && OFFICIAL_STORAGE_LOCATIONS.includes(canonicalStorage)
        ? canonicalStorage
        : def.default_storage_location;

    const isSponsored = rec.is_sponsored === true;
    const rawBoost = Number(rec.boost_weight);
    const rawQty = Number(rec.default_qty);

    const slotRole =
      typeof rec.slot_role === 'string' && rec.slot_role.trim()
        ? rec.slot_role.trim()
        : 'destaque';

    const title =
      typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : displayName;
    const rawRefPrice = Number(rec.reference_price);
    const rawRegPrice = Number(rec.regular_price);
    const rawDisc = Number(rec.discount_percent);
    const rawUnitPrice = Number(rec.unit_price);

    items.push({
      item_id:
        typeof rec.item_id === 'string' && rec.item_id.trim()
          ? rec.item_id.trim()
          : slugifyId(`${interestId}_${displayName}_${i}`),
      ...(typeof rec.product_id === 'string' && rec.product_id.trim()
        ? { product_id: rec.product_id.trim() }
        : { product_id: null }),
      category_key:
        typeof rec.category_key === 'string' && isValidDiscoveryInterestId(rec.category_key)
          ? rec.category_key
          : interestId,
      title,
      display_name: displayName,
      brand: typeof rec.brand === 'string' && rec.brand.trim() ? rec.brand.trim() : null,
      ean: typeof rec.ean === 'string' && rec.ean.trim() ? rec.ean.trim() : null,
      search_query:
        typeof rec.search_query === 'string' && rec.search_query.trim()
          ? rec.search_query.trim()
          : normalizeSearchQuery('', displayName),
      product_type_key:
        typeof rec.product_type_key === 'string' && rec.product_type_key.trim()
          ? rec.product_type_key.trim()
          : null,
      slot_role: slotRole,
      reason:
        typeof rec.reason === 'string' && rec.reason.trim()
          ? rec.reason.trim()
          : `Sugestão selecionada para ${def.label}.`,
      note: typeof rec.note === 'string' && rec.note.trim() ? rec.note.trim() : null,
      default_qty: Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 1,
      unit,
      storage_location: storageLocation,
      contains_tags: normalizeContainsTags(rec.contains_tags),
      affinity_tags: normalizeAffinityTags(rec.affinity_tags),
      image_theme: normalizeDiscoveryImageTheme(rec.image_theme, interestId, slotRole, displayName),
      preview_image_url: sanitizeHttpsImageUrl(rec.preview_image_url),
      packaging_label:
        typeof rec.packaging_label === 'string' && rec.packaging_label.trim()
          ? rec.packaging_label.trim()
          : null,
      reference_price: Number.isFinite(rawRefPrice) && rawRefPrice > 0 ? rawRefPrice : null,
      regular_price: Number.isFinite(rawRegPrice) && rawRegPrice > 0 ? rawRegPrice : null,
      discount_percent: Number.isFinite(rawDisc) && rawDisc > 0 ? rawDisc : null,
      unit_price: Number.isFinite(rawUnitPrice) && rawUnitPrice > 0 ? rawUnitPrice : null,
      unit_price_label:
        typeof rec.unit_price_label === 'string' && rec.unit_price_label.trim()
          ? rec.unit_price_label.trim()
          : null,
      reference_store:
        typeof rec.reference_store === 'string' && rec.reference_store.trim()
          ? rec.reference_store.trim()
          : null,
      reference_store_slug:
        typeof rec.reference_store_slug === 'string' && rec.reference_store_slug.trim()
          ? rec.reference_store_slug.trim()
          : null,
      has_active_offer: rec.has_active_offer === true,
      dietary_attributes: Array.isArray(rec.dietary_attributes)
        ? (rec.dietary_attributes.filter((a): a is DietaryAttribute => typeof a === 'string'))
        : [],
      editorial_badge:
        typeof rec.editorial_badge === 'string' && rec.editorial_badge.trim()
          ? rec.editorial_badge.trim()
          : null,
      seasonal_hook:
        typeof rec.seasonal_hook === 'string' && rec.seasonal_hook.trim()
          ? rec.seasonal_hook.trim()
          : null,
      is_sponsored: isSponsored,
      sponsor_brand:
        isSponsored && typeof rec.sponsor_brand === 'string' && rec.sponsor_brand.trim()
          ? rec.sponsor_brand.trim()
          : null,
      sponsor_sku_gtin:
        isSponsored && typeof rec.sponsor_sku_gtin === 'string' && rec.sponsor_sku_gtin.trim()
          ? rec.sponsor_sku_gtin.trim()
          : null,
      sponsor_image_url: isSponsored ? sanitizeOptionalUrl(rec.sponsor_image_url) : null,
      boost_weight:
        isSponsored && Number.isFinite(rawBoost)
          ? Math.max(0, Math.min(100, Math.round(rawBoost)))
          : 0,
      campaign_id:
        isSponsored && typeof rec.campaign_id === 'string' && rec.campaign_id.trim()
          ? rec.campaign_id.trim()
          : null,
      valid_until: isSponsored ? sanitizeValidUntil(rec.valid_until) : null,
    });
  }

  const sponsoredCount = items.filter((item) => item.is_sponsored).length;
  const organicCount = items.length - sponsoredCount;
  const generatedByRaw = typeof raw.generated_by === 'string' ? raw.generated_by : 'weekly_scheduler';
  const generatedBy: DiscoveryCatalogDoc['generated_by'] =
    generatedByRaw === 'admin_manual' || generatedByRaw === 'missing_bootstrap'
      ? generatedByRaw
      : 'weekly_scheduler';

  return {
    interest_id: interestId,
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : def.label,
    short_label:
      typeof raw.short_label === 'string' && raw.short_label.trim()
        ? raw.short_label.trim()
        : def.short_label,
    description:
      typeof raw.description === 'string' && raw.description.trim()
        ? raw.description.trim()
        : def.description,
    week_key: typeof raw.week_key === 'string' && raw.week_key.trim() ? raw.week_key.trim() : '',
    ...(typeof raw.season_key === 'string' && raw.season_key.trim()
      ? { season_key: raw.season_key.trim() }
      : {}),
    ...(typeof raw.season_label === 'string' && raw.season_label.trim()
      ? { season_label: raw.season_label.trim() }
      : {}),
    ...(typeof raw.editorial_tagline === 'string' && raw.editorial_tagline.trim()
      ? { editorial_tagline: raw.editorial_tagline.trim() }
      : {}),
    ...(typeof raw.empty_reason === 'string' && raw.empty_reason.trim()
      ? { empty_reason: raw.empty_reason.trim() }
      : { empty_reason: null }),
    updated_at:
      typeof raw.updated_at === 'string' && raw.updated_at.trim()
        ? raw.updated_at.trim()
        : new Date(0).toISOString(),
    generated_by: generatedBy,
    updated_by: typeof raw.updated_by === 'string' && raw.updated_by.trim() ? raw.updated_by.trim() : 'system',
    model:
      typeof raw.model === 'string' && raw.model.trim()
        ? raw.model.trim()
        : CURATION_GEMINI_MODEL,
    organic_count: organicCount,
    sponsored_count: sponsoredCount,
    total_count: items.length,
    items,
  };
}

export class FirestoreDiscoveryCatalogStore implements DiscoveryCatalogStore {
  private readonly dbFactory: () => Firestore;

  constructor(dbFactory: () => Firestore = getDb) {
    this.dbFactory = dbFactory;
  }

  async getCatalog(interestId: DiscoveryInterestId): Promise<DiscoveryCatalogDoc | null> {
    const db = this.dbFactory();
    const snap = await db.collection(DISCOVERY_CATALOG_COLLECTION).doc(interestId).get();
    if (!snap.exists) return null;
    const data = (snap.data() as Record<string, unknown> | undefined) ?? {};
    return hydrateDiscoveryCatalogDoc(interestId, data);
  }

  async listCatalogs(): Promise<DiscoveryCatalogDoc[]> {
    const db = this.dbFactory();
    const snap = await db.collection(DISCOVERY_CATALOG_COLLECTION).limit(50).get();
    const out: DiscoveryCatalogDoc[] = [];
    for (const doc of snap.docs) {
      if (!isValidDiscoveryInterestId(doc.id)) continue;
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      out.push(hydrateDiscoveryCatalogDoc(doc.id, data));
    }
    return out;
  }

  async saveCatalog(doc: DiscoveryCatalogDoc): Promise<void> {
    const db = this.dbFactory();
    await db
      .collection(DISCOVERY_CATALOG_COLLECTION)
      .doc(doc.interest_id)
      .set(doc, { merge: false });
  }

  async listActiveTaxonomyNodes(): Promise<ActiveTaxonomySummaryNode[]> {
    const db = this.dbFactory();
    const snap = await db.collection(PRODUCT_TAXONOMY_COLLECTION).limit(600).get();
    const nodes: ActiveTaxonomySummaryNode[] = [];
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      if (data.active === false || data.deleted === true) continue;
      const statusRaw = typeof data.status === 'string' ? data.status.toLowerCase() : '';
      if (statusRaw === 'inactive' || statusRaw === 'disabled') continue;
      const key =
        typeof data.product_type_key === 'string' && data.product_type_key.trim()
          ? data.product_type_key.trim()
          : doc.id;
      if (!key) continue;
      const label =
        typeof data.product_type_label === 'string' && data.product_type_label.trim()
          ? data.product_type_label.trim()
          : typeof data.label === 'string' && data.label.trim()
            ? data.label.trim()
            : key;
      const categoriaMacro =
        typeof data.categoria_macro === 'string' ? data.categoria_macro.trim() : '';
      const storageLocation =
        typeof data.onde_guardamos === 'string'
          ? data.onde_guardamos.trim()
          : typeof data.storage_location === 'string'
            ? data.storage_location.trim()
            : '';
      nodes.push({
        product_type_key: key,
        label,
        categoria_macro: categoriaMacro,
        storage_location: storageLocation,
      });
    }
    return nodes;
  }

  async listCatalogPreviewImages(): Promise<CatalogPreviewImageCandidate[]> {
    const db = this.dbFactory();
    const snap = await db.collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION).limit(1200).get();
    const out: CatalogPreviewImageCandidate[] = [];
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      const imageUrl =
        sanitizeHttpsImageUrl(data.image_url) ??
        sanitizeHttpsImageUrl(data.foto_url) ??
        sanitizeHttpsImageUrl(data.thumbnail);
      if (!imageUrl) continue;
      const productTypeKey =
        typeof data.product_type_key === 'string' && data.product_type_key.trim()
          ? data.product_type_key.trim()
          : null;
      const displayName =
        typeof data.clean_display_name === 'string' && data.clean_display_name.trim()
          ? data.clean_display_name.trim()
          : typeof data.display_name === 'string' && data.display_name.trim()
            ? data.display_name.trim()
            : typeof data.nome_limpo === 'string' && data.nome_limpo.trim()
              ? data.nome_limpo.trim()
              : '';
      out.push({
        product_type_key: productTypeKey,
        display_name: displayName,
        image_url: imageUrl,
      });
    }
    return out;
  }

  async listRealCatalogProducts(): Promise<SimilarityCatalogProduct[]> {
    const db = this.dbFactory();
    const snap = await db.collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION).get();
    const out: SimilarityCatalogProduct[] = [];
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      const str = (v: unknown): string | null =>
        typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
      out.push({
        id: doc.id,
        ean: str(data.ean),
        gtin: str(data.gtin),
        sku: str(data.sku),
        clean_display_name:
          str(data.clean_display_name) ?? str(data.display_name) ?? str(data.nome_limpo),
        nome: str(data.nome),
        descricao: str(data.descricao) ?? str(data.descricao_original),
        marca: str(data.marca) ?? str(data.brand),
        tamanho: str(data.tamanho) ?? str(data.peso_volume),
        image_url:
          str(data.image_url) ??
          str(data.imagem_url) ??
          str(data.foto_url) ??
          str(data.thumbnail),
        imagem_url: str(data.imagem_url),
        product_type_key: str(data.product_type_key),
        categoria_macro: str(data.categoria_macro),
        subcategoria: str(data.subcategoria),
        onde_guardamos_efetivo: str(data.onde_guardamos_efetivo) ?? str(data.onde_guardamos),
        catalog_status: str(data.catalog_status),
      });
    }
    return out;
  }

  async listActiveMarketOffers(): Promise<MarketCacheOfferRecord[]> {
    // Ofertas legadas descontinuadas; vitrine orgânica em pausa controlada (Fase B).
    return [];
  }

  async isPaused(): Promise<boolean> {
    try {
      const db = this.dbFactory();
      const snap = await db
        .collection(DISCOVERY_CATALOG_CONTROL_COLLECTION)
        .doc(DISCOVERY_CATALOG_CONTROL_DOC_ID)
        .get();
      if (snap.exists) {
        const data = (snap.data() as Record<string, unknown> | undefined) ?? {};
        if (typeof data.paused === 'boolean') {
          return data.paused;
        }
      }
    } catch {
      // Falha de leitura de controle cai no default seguro (pausado)
    }
    return isDiscoveryCatalogPausedByEnv();
  }
}

export class InMemoryDiscoveryCatalogStore implements DiscoveryCatalogStore {
  public catalogs = new Map<DiscoveryInterestId, DiscoveryCatalogDoc>();
  public activeTaxonomyNodes: ActiveTaxonomySummaryNode[] = [];
  public catalogPreviewImages: CatalogPreviewImageCandidate[] = [];
  public realCatalogProducts: SimilarityCatalogProduct[] = [];
  public activeMarketOffers: MarketCacheOfferRecord[] = [];
  public paused = DISCOVERY_CATALOG_DEFAULT_PAUSED;
  public listReads = 0;

  async getCatalog(interestId: DiscoveryInterestId): Promise<DiscoveryCatalogDoc | null> {
    const doc = this.catalogs.get(interestId);
    return doc ? structuredClone(doc) : null;
  }

  async listCatalogs(): Promise<DiscoveryCatalogDoc[]> {
    this.listReads += 1;
    return Array.from(this.catalogs.values()).map((d) => structuredClone(d));
  }

  async saveCatalog(doc: DiscoveryCatalogDoc): Promise<void> {
    this.catalogs.set(doc.interest_id, structuredClone(doc));
  }

  async listActiveTaxonomyNodes(): Promise<ActiveTaxonomySummaryNode[]> {
    return structuredClone(this.activeTaxonomyNodes);
  }

  async listCatalogPreviewImages(): Promise<CatalogPreviewImageCandidate[]> {
    return structuredClone(this.catalogPreviewImages);
  }

  async listRealCatalogProducts(): Promise<SimilarityCatalogProduct[]> {
    return structuredClone(this.realCatalogProducts);
  }

  async listActiveMarketOffers(): Promise<MarketCacheOfferRecord[]> {
    return structuredClone(this.activeMarketOffers);
  }

  async isPaused(): Promise<boolean> {
    return this.paused;
  }
}

// Cache em memória de 15 minutos para leitura pública / Mobile (`GET /api/discovery-catalog`)
let publicCatalogCache: {
  expiresAtMs: number;
  docsByInterest: Map<DiscoveryInterestId, DiscoveryCatalogDoc>;
  fetchedAtIso: string;
} | null = null;

let inFlightWeeklyDiscoveryRefresh = false;

export function invalidateDiscoveryCatalogPublicCache(): void {
  publicCatalogCache = null;
}

export function isDiscoveryCatalogDocStale(
  doc: DiscoveryCatalogDoc | null,
  nowMs: number = Date.now(),
  maxAgeMs: number = DISCOVERY_STALE_MAX_AGE_MS,
): boolean {
  if (!doc) return true;
  const hasLegitEmptyReason = doc.empty_reason === 'no_eligible_catalog_products';
  if ((!Array.isArray(doc.items) || doc.items.length === 0) && !hasLegitEmptyReason) return true;
  const updatedMs = Date.parse(doc.updated_at);
  if (!Number.isFinite(updatedMs)) return true;
  return nowMs - updatedMs > maxAgeMs;
}

export async function refreshDiscoveryCatalogForInterest(params: {
  interestId: DiscoveryInterestId;
  generatedBy: DiscoveryCatalogDoc['generated_by'];
  updatedBy: string;
  store?: DiscoveryCatalogStore;
  generator?: DiscoveryPoolGeneratorFn;
  now?: Date;
  targetPerCategory?: number;
  activeTaxonomyNodes?: ReadonlyArray<ActiveTaxonomySummaryNode>;
  catalogPreviewImages?: ReadonlyArray<CatalogPreviewImageCandidate>;
  realCatalogProducts?: ReadonlyArray<SimilarityCatalogProduct>;
  activeMarketOffers?: ReadonlyArray<MarketCacheOfferRecord>;
  excludeGlobalProductIds?: ReadonlySet<string>;
  externalImageFetcher?: (searchQuery: string) => Promise<string | null>;
}): Promise<{
  ok: true;
  doc: DiscoveryCatalogDoc;
  preserved_sponsored_count: number;
  dropped_expired_sponsored_count: number;
  selected_product_ids: string[];
}> {
  const store = params.store ?? new FirestoreDiscoveryCatalogStore();
  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const brt = getBrtCalendarParts(now);
  const seasonal = resolveSeasonalDiscoveryContext(now);
  const definition = getDiscoveryInterestDefinition(params.interestId);

  const [existingDoc, activeNodes] = await Promise.all([
    store.getCatalog(params.interestId),
    params.activeTaxonomyNodes
      ? Promise.resolve(params.activeTaxonomyNodes)
      : store.listActiveTaxonomyNodes(),
  ]);

  const activeTaxonomyKeys = new Set<string>(
    activeNodes.map((n) => n.product_type_key.trim().toLowerCase()).filter(Boolean),
  );

  // Modo padrão (Vitrine Real): seleciona 12-18 SKUs reais elegíveis do global_products_catalog
  // com foto HTTPS limpa, diversidade e rotação semanal (preservando 100% dos patrocinados Retail Media).
  // Quando um `generator` customizado é injetado (ex.: testes legados), preserva integralmente o fluxo legado.
  if (!params.generator) {
    const [realCatalogProducts, activeMarketOffers] = await Promise.all([
      params.realCatalogProducts
        ? Promise.resolve(params.realCatalogProducts)
        : store.listRealCatalogProducts
          ? store.listRealCatalogProducts()
          : Promise.resolve([] as SimilarityCatalogProduct[]),
      params.activeMarketOffers
        ? Promise.resolve(params.activeMarketOffers)
        : store.listActiveMarketOffers
          ? store.listActiveMarketOffers().catch(() => [] as MarketCacheOfferRecord[])
          : Promise.resolve([] as MarketCacheOfferRecord[]),
    ]);

    const previousProductIds = new Set<string>(
      (existingDoc?.items ?? [])
        .map((item) => item.product_id?.trim() ?? '')
        .filter((id) => id.length > 0),
    );

    const curated = curateRealDiscoveryShowcaseForCategory({
      interestId: params.interestId,
      weekKey: brt.weekKey,
      now,
      catalogProducts: realCatalogProducts,
      activeTaxonomyKeys,
      marketOffers: activeMarketOffers,
      previousProductIds,
      excludeGlobalProductIds: params.excludeGlobalProductIds,
      targetCount: params.targetPerCategory ?? DISCOVERY_SHOWCASE_DEFAULT_TARGET_PER_CATEGORY,
    });

    const mergedResult = mergeSponsoredAndOrganicItems(
      existingDoc?.items ?? [],
      curated.items,
      nowMs,
    );

    const doc: DiscoveryCatalogDoc = {
      interest_id: params.interestId,
      label: definition.label,
      short_label: definition.short_label,
      description: definition.description,
      week_key: brt.weekKey,
      season_key: curated.seasonal.season_key,
      season_label: curated.seasonal.season_label,
      editorial_tagline: curated.seasonal.editorial_tagline,
      empty_reason: mergedResult.organicCount === 0 ? 'no_eligible_catalog_products' : null,
      updated_at: now.toISOString(),
      generated_by: params.generatedBy,
      updated_by: params.updatedBy,
      model: DISCOVERY_SHOWCASE_MODEL_ID,
      organic_count: mergedResult.organicCount,
      sponsored_count: mergedResult.preservedSponsoredCount,
      total_count: mergedResult.merged.length,
      items: mergedResult.merged,
    };

    await store.saveCatalog(doc);
    invalidateDiscoveryCatalogPublicCache();

    return {
      ok: true,
      doc,
      preserved_sponsored_count: mergedResult.preservedSponsoredCount,
      dropped_expired_sponsored_count: mergedResult.droppedExpiredSponsoredCount,
      selected_product_ids: curated.selected_product_ids,
    };
  }

  // Fluxo legado quando `generator` customizado é explicitamente passado
  const catalogPreviewImages = params.catalogPreviewImages
    ? params.catalogPreviewImages
    : store.listCatalogPreviewImages
      ? await store.listCatalogPreviewImages().catch(() => [] as CatalogPreviewImageCandidate[])
      : [];

  const generated = await params.generator({
    definition,
    activeTaxonomyNodes: activeNodes,
    weekKey: brt.weekKey,
  });

  const usedPreviewUrls = new Set<string>();
  const hasOptionalExternalProvider =
    Boolean(params.externalImageFetcher) ||
    Boolean((process.env.PEXELS_API_KEY || '').trim()) ||
    Boolean((process.env.UNSPLASH_ACCESS_KEY || '').trim());
  const externalFetcher =
    params.externalImageFetcher ?? ((q: string) => fetchOptionalExternalPreviewImage(q));
  let externalLookupCount = 0;
  const MAX_EXTERNAL_PREVIEW_LOOKUPS_PER_CATEGORY = 8;

  const sanitizedOrganic: DiscoveryCatalogItem[] = [];
  for (let i = 0; i < generated.items.length; i += 1) {
    const raw = generated.items[i];
    if (!raw) continue;
    const item = sanitizeDiscoveryItem(raw, {
      interestId: params.interestId,
      activeTaxonomyKeys,
      fallbackStorageLocation: definition.default_storage_location,
      index: i,
      forceOrganic: true,
    });
    if (!item) continue;
    if (!item.preview_image_url) {
      const fromCatalog = resolvePreviewImageFromCatalog(
        item,
        catalogPreviewImages,
        usedPreviewUrls,
      );
      if (fromCatalog) {
        item.preview_image_url = fromCatalog;
      } else if (
        hasOptionalExternalProvider &&
        externalLookupCount < MAX_EXTERNAL_PREVIEW_LOOKUPS_PER_CATEGORY
      ) {
        externalLookupCount += 1;
        const extUrl = await externalFetcher(item.search_query).catch(() => null);
        if (extUrl) {
          item.preview_image_url = sanitizeHttpsImageUrl(extUrl);
        }
      }
    }
    sanitizedOrganic.push(item);
  }

  if (sanitizedOrganic.length === 0) {
    throw new Error(
      `Nenhum item orgânico válido após sanitização para discovery_catalog/${params.interestId}.`,
    );
  }

  const mergedResult = mergeSponsoredAndOrganicItems(
    existingDoc?.items ?? [],
    sanitizedOrganic,
    nowMs,
  );

  const doc: DiscoveryCatalogDoc = {
    interest_id: params.interestId,
    label: definition.label,
    short_label: definition.short_label,
    description: definition.description,
    week_key: brt.weekKey,
    season_key: seasonal.season_key,
    season_label: seasonal.season_label,
    editorial_tagline: seasonal.editorial_tagline,
    empty_reason: null,
    updated_at: now.toISOString(),
    generated_by: params.generatedBy,
    updated_by: params.updatedBy,
    model: generated.model || CURATION_GEMINI_MODEL,
    organic_count: mergedResult.organicCount,
    sponsored_count: mergedResult.preservedSponsoredCount,
    total_count: mergedResult.merged.length,
    items: mergedResult.merged,
  };

  await store.saveCatalog(doc);
  invalidateDiscoveryCatalogPublicCache();

  return {
    ok: true,
    doc,
    preserved_sponsored_count: mergedResult.preservedSponsoredCount,
    dropped_expired_sponsored_count: mergedResult.droppedExpiredSponsoredCount,
    selected_product_ids: [],
  };
}

export interface RefreshAllDiscoveryCatalogsResult {
  ok: boolean;
  paused?: boolean;
  skipped?: boolean;
  reason?: string;
  refreshed_count: number;
  failed_count: number;
  week_key: string;
  season_key?: string;
  season_label?: string;
  total_published_items?: number;
  results: Array<{
    interest_id: DiscoveryInterestId;
    ok: boolean;
    total_count?: number;
    organic_count?: number;
    sponsored_count?: number;
    active_offer_count?: number;
    error?: string;
  }>;
}

export async function refreshAllDiscoveryCatalogs(params: {
  interestIds?: ReadonlyArray<DiscoveryInterestId>;
  generatedBy: DiscoveryCatalogDoc['generated_by'];
  updatedBy: string;
  store?: DiscoveryCatalogStore;
  generator?: DiscoveryPoolGeneratorFn;
  targetPerCategory?: number;
  force?: boolean;
  now?: Date;
}): Promise<RefreshAllDiscoveryCatalogsResult> {
  const store = params.store ?? new FirestoreDiscoveryCatalogStore();
  const now = params.now ?? new Date();
  const brt = getBrtCalendarParts(now);
  const seasonal = resolveSeasonalDiscoveryContext(now);

  if (params.force !== true) {
    const paused = store.isPaused
      ? await store.isPaused()
      : isDiscoveryCatalogPausedByEnv();
    if (paused) {
      return {
        ok: true,
        paused: true,
        skipped: true,
        reason: 'discovery_catalog_paused',
        refreshed_count: 0,
        failed_count: 0,
        week_key: brt.weekKey,
        season_key: seasonal.season_key,
        season_label: seasonal.season_label,
        total_published_items: 0,
        results: [],
      };
    }
  }

  const targets =
    params.interestIds && params.interestIds.length > 0
      ? params.interestIds
      : DISCOVERY_INTEREST_IDS;

  const [activeTaxonomyNodes, catalogPreviewImages, realCatalogProducts, activeMarketOffers] =
    await Promise.all([
      store.listActiveTaxonomyNodes(),
      params.generator && store.listCatalogPreviewImages
        ? store.listCatalogPreviewImages().catch(() => [] as CatalogPreviewImageCandidate[])
        : Promise.resolve([] as CatalogPreviewImageCandidate[]),
      !params.generator && store.listRealCatalogProducts
        ? store.listRealCatalogProducts()
        : Promise.resolve([] as SimilarityCatalogProduct[]),
      !params.generator && store.listActiveMarketOffers
        ? store.listActiveMarketOffers().catch(() => [] as MarketCacheOfferRecord[])
        : Promise.resolve([] as MarketCacheOfferRecord[]),
    ]);

  const results: RefreshAllDiscoveryCatalogsResult['results'] = [];
  const usedGlobalProductIds = new Set<string>();
  let totalPublishedItems = 0;

  for (const interestId of targets) {
    try {
      const outcome = await refreshDiscoveryCatalogForInterest({
        interestId,
        generatedBy: params.generatedBy,
        updatedBy: params.updatedBy,
        store,
        generator: params.generator,
        targetPerCategory: params.targetPerCategory,
        now,
        activeTaxonomyNodes,
        catalogPreviewImages,
        realCatalogProducts,
        activeMarketOffers,
        excludeGlobalProductIds: usedGlobalProductIds,
      });
      for (const pid of outcome.selected_product_ids) {
        usedGlobalProductIds.add(pid);
      }
      totalPublishedItems += outcome.doc.total_count;
      const activeOfferCount = outcome.doc.items.filter((i) => i.has_active_offer === true).length;
      results.push({
        interest_id: interestId,
        ok: true,
        total_count: outcome.doc.total_count,
        organic_count: outcome.doc.organic_count,
        sponsored_count: outcome.doc.sponsored_count,
        active_offer_count: activeOfferCount,
      });
    } catch (err) {
      results.push({
        interest_id: interestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const refreshedCount = results.filter((r) => r.ok).length;
  const failedCount = results.length - refreshedCount;

  return {
    ok: failedCount === 0,
    refreshed_count: refreshedCount,
    failed_count: failedCount,
    week_key: brt.weekKey,
    season_key: seasonal.season_key,
    season_label: seasonal.season_label,
    total_published_items: totalPublishedItems,
    results,
  };
}

/**
 * Avalia quais das 12 categorias precisam de regeneração semanal:
 * - Qualquer categoria ausente ou com mais de 7 dias (`> 7d`) é sempre elegível;
 * - Aos domingos a partir de 04:00 BRT, qualquer categoria com `week_key !== currentWeekKey`
 *   também entra na regeneração semanal automática.
 */
export function selectInterestIdsDueForWeeklyRefresh(params: {
  existingDocs: ReadonlyArray<DiscoveryCatalogDoc>;
  now?: Date;
  maxAgeMs?: number;
}): {
  dueIds: DiscoveryInterestId[];
  reason: 'sunday_weekly_window' | 'missing_or_stale' | 'up_to_date';
  weekKey: string;
} {
  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const brt = getBrtCalendarParts(now);
  const maxAgeMs = params.maxAgeMs ?? DISCOVERY_STALE_MAX_AGE_MS;

  const docsById = new Map<DiscoveryInterestId, DiscoveryCatalogDoc>(
    params.existingDocs.map((d) => [d.interest_id, d]),
  );

  const isSundayWindow =
    brt.dayOfWeek === DISCOVERY_WEEKLY_SCHEDULE_DAY_BRT &&
    brt.hour >= DISCOVERY_WEEKLY_SCHEDULE_HOUR_BRT;

  const missingOrStaleIds: DiscoveryInterestId[] = [];
  const sundayOutdatedIds: DiscoveryInterestId[] = [];

  for (const interestId of DISCOVERY_INTEREST_IDS) {
    const doc = docsById.get(interestId) ?? null;
    if (isDiscoveryCatalogDocStale(doc, nowMs, maxAgeMs)) {
      missingOrStaleIds.push(interestId);
      continue;
    }
    if (isSundayWindow && doc && doc.week_key !== brt.weekKey) {
      sundayOutdatedIds.push(interestId);
    }
  }

  const dueIds = Array.from(new Set([...missingOrStaleIds, ...sundayOutdatedIds]));
  if (dueIds.length === 0) {
    return { dueIds: [], reason: 'up_to_date', weekKey: brt.weekKey };
  }

  return {
    dueIds,
    reason: isSundayWindow && sundayOutdatedIds.length > 0 ? 'sunday_weekly_window' : 'missing_or_stale',
    weekKey: brt.weekKey,
  };
}

export async function checkAndRunWeeklyDiscoveryCatalogRefresh(options?: {
  store?: DiscoveryCatalogStore;
  generator?: DiscoveryPoolGeneratorFn;
  now?: Date;
  force?: boolean;
}): Promise<{
  ok: boolean;
  executed: boolean;
  skipped: boolean;
  reason: string;
  week_key: string;
  refreshed_count: number;
  failed_count: number;
}> {
  const now = options?.now ?? new Date();
  const brt = getBrtCalendarParts(now);

  if (inFlightWeeklyDiscoveryRefresh) {
    return {
      ok: true,
      executed: false,
      skipped: true,
      reason: 'already_in_progress',
      week_key: brt.weekKey,
      refreshed_count: 0,
      failed_count: 0,
    };
  }

  const store = options?.store ?? new FirestoreDiscoveryCatalogStore();
  if (options?.force !== true) {
    const paused = store.isPaused
      ? await store.isPaused()
      : isDiscoveryCatalogPausedByEnv();
    if (paused) {
      return {
        ok: true,
        executed: false,
        skipped: true,
        reason: 'discovery_catalog_paused',
        week_key: brt.weekKey,
        refreshed_count: 0,
        failed_count: 0,
      };
    }
  }

  const existingDocs = await store.listCatalogs();

  const plan = options?.force
    ? {
        dueIds: [...DISCOVERY_INTEREST_IDS] as DiscoveryInterestId[],
        reason: 'forced_manual' as const,
        weekKey: brt.weekKey,
      }
    : selectInterestIdsDueForWeeklyRefresh({ existingDocs, now });

  if (plan.dueIds.length === 0) {
    return {
      ok: true,
      executed: false,
      skipped: true,
      reason: 'up_to_date',
      week_key: plan.weekKey,
      refreshed_count: 0,
      failed_count: 0,
    };
  }

  inFlightWeeklyDiscoveryRefresh = true;
  try {
    const generatedBy: DiscoveryCatalogDoc['generated_by'] =
      plan.reason === 'missing_or_stale' ? 'missing_bootstrap' : 'weekly_scheduler';
    const summary = await refreshAllDiscoveryCatalogs({
      interestIds: plan.dueIds,
      generatedBy,
      updatedBy: 'system_weekly_scheduler',
      store,
      generator: options?.generator,
      force: options?.force === true,
      now,
    });
    return {
      ok: summary.ok,
      executed: true,
      skipped: false,
      reason: plan.reason,
      week_key: summary.week_key,
      refreshed_count: summary.refreshed_count,
      failed_count: summary.failed_count,
    };
  } finally {
    inFlightWeeklyDiscoveryRefresh = false;
  }
}

export async function getDiscoveryCatalogStatus(options?: {
  store?: DiscoveryCatalogStore;
  now?: Date;
}): Promise<DiscoveryCatalogStatusReport> {
  const store = options?.store ?? new FirestoreDiscoveryCatalogStore();
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const brt = getBrtCalendarParts(now);

  const existingDocs = await store.listCatalogs();
  const docsById = new Map<DiscoveryInterestId, DiscoveryCatalogDoc>(
    existingDocs.map((d) => [d.interest_id, d]),
  );

  let populatedCategories = 0;
  let missingCategories = 0;
  let staleCategories = 0;
  let totalItems = 0;
  let totalOrganicItems = 0;
  let totalActiveSponsoredItems = 0;
  let lastUpdatedMs = 0;

  const categories: DiscoveryCatalogCategoryStatus[] = DISCOVERY_INTEREST_DEFINITIONS.map((def) => {
    const doc = docsById.get(def.id) ?? null;
    if (!doc) {
      missingCategories += 1;
      return {
        interest_id: def.id,
        label: def.label,
        short_label: def.short_label,
        exists: false,
        stale: true,
        week_key: null,
        updated_at: null,
        age_days: null,
        total_count: 0,
        organic_count: 0,
        sponsored_count: 0,
        active_sponsored_count: 0,
        expired_sponsored_count: 0,
        mapped_taxonomy_count: 0,
        generated_by: null,
        updated_by: null,
        doc: null,
      };
    }

    populatedCategories += 1;
    const stale = isDiscoveryCatalogDocStale(doc, nowMs);
    if (stale) staleCategories += 1;

    const updatedMs = Date.parse(doc.updated_at);
    const ageDays = Number.isFinite(updatedMs)
      ? Math.max(0, Math.round(((nowMs - updatedMs) / (24 * 60 * 60 * 1000)) * 10) / 10)
      : null;
    if (Number.isFinite(updatedMs) && updatedMs > lastUpdatedMs) {
      lastUpdatedMs = updatedMs;
    }

    let organicCount = 0;
    let sponsoredCount = 0;
    let activeSponsoredCount = 0;
    let expiredSponsoredCount = 0;
    let mappedTaxonomyCount = 0;

    for (const item of doc.items) {
      if (item.product_type_key) mappedTaxonomyCount += 1;
      if (item.is_sponsored) {
        sponsoredCount += 1;
        if (isSponsoredItemActive(item, nowMs)) {
          activeSponsoredCount += 1;
        } else {
          expiredSponsoredCount += 1;
        }
      } else {
        organicCount += 1;
      }
    }

    totalItems += organicCount + activeSponsoredCount;
    totalOrganicItems += organicCount;
    totalActiveSponsoredItems += activeSponsoredCount;

    return {
      interest_id: def.id,
      label: def.label,
      short_label: def.short_label,
      exists: true,
      stale,
      week_key: doc.week_key || null,
      updated_at: doc.updated_at,
      age_days: ageDays,
      total_count: doc.items.length,
      organic_count: organicCount,
      sponsored_count: sponsoredCount,
      active_sponsored_count: activeSponsoredCount,
      expired_sponsored_count: expiredSponsoredCount,
      mapped_taxonomy_count: mappedTaxonomyCount,
      generated_by: doc.generated_by,
      updated_by: doc.updated_by,
      doc,
    };
  });

  const paused = store.isPaused
    ? await store.isPaused()
    : isDiscoveryCatalogPausedByEnv();

  return {
    ok: true,
    paused,
    generated_at: now.toISOString(),
    current_week_key: brt.weekKey,
    schedule_rule: paused
      ? 'Pausado (Retail Media preservado — requer force: true explícito para refresh em lote)'
      : 'Domingos às 04:00 BRT ou quando categoria ausente / > 7 dias',
    summary: {
      total_categories: DISCOVERY_INTEREST_DEFINITIONS.length,
      populated_categories: populatedCategories,
      missing_categories: missingCategories,
      stale_categories: staleCategories,
      total_items: totalItems,
      total_organic_items: totalOrganicItems,
      total_active_sponsored_items: totalActiveSponsoredItems,
      last_updated_at: lastUpdatedMs > 0 ? new Date(lastUpdatedMs).toISOString() : null,
    },
    categories,
  };
}

export async function getPublicDiscoveryCatalog(options?: {
  interests?: ReadonlyArray<DiscoveryInterestId>;
  store?: DiscoveryCatalogStore;
  now?: Date;
  cacheTtlMs?: number;
  bypassCache?: boolean;
  includeLegacyOrganic?: boolean;
}): Promise<PublicDiscoveryCatalogPayload> {
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const ttlMs = options?.cacheTtlMs ?? DISCOVERY_PUBLIC_CACHE_TTL_MS;
  const includeLegacyOrganic = options?.includeLegacyOrganic === true;

  let docsByInterest: Map<DiscoveryInterestId, DiscoveryCatalogDoc>;
  let cached = false;
  let fetchedAtIso = now.toISOString();

  if (
    !options?.bypassCache &&
    publicCatalogCache &&
    nowMs < publicCatalogCache.expiresAtMs
  ) {
    docsByInterest = publicCatalogCache.docsByInterest;
    fetchedAtIso = publicCatalogCache.fetchedAtIso;
    cached = true;
  } else {
    const store = options?.store ?? new FirestoreDiscoveryCatalogStore();
    const docs = await store.listCatalogs();
    docsByInterest = new Map<DiscoveryInterestId, DiscoveryCatalogDoc>(
      docs.map((d) => [d.interest_id, d]),
    );
    publicCatalogCache = {
      expiresAtMs: nowMs + ttlMs,
      docsByInterest,
      fetchedAtIso,
    };
  }

  const targetIds: ReadonlyArray<DiscoveryInterestId> =
    options?.interests && options.interests.length > 0
      ? options.interests
      : DISCOVERY_INTEREST_IDS;

  const catalogs: PublicDiscoveryCatalogPayload['catalogs'] = {};

  for (const interestId of targetIds) {
    const doc = docsByInterest.get(interestId);
    if (!doc) continue;

    // Filtra dinamicamente campanhas patrocinadas expiradas mesmo durante a janela do cache.
    // A vitrine orgânica estática está em pausa controlada; campanhas patrocinadas (Retail Media)
    // continuam 100% preservadas e ativas na leitura pública.
    const nonExpiredItems = filterExpiredDiscoveryItems(doc.items, nowMs);
    const validItems = includeLegacyOrganic
      ? nonExpiredItems
      : nonExpiredItems.filter((item) => item.is_sponsored === true);
    const sponsoredCount = validItems.filter((item) => item.is_sponsored).length;
    const organicCount = validItems.length - sponsoredCount;

    catalogs[interestId] = {
      interest_id: doc.interest_id,
      label: doc.label,
      short_label: doc.short_label,
      week_key: doc.week_key,
      ...(doc.season_key ? { season_key: doc.season_key } : {}),
      ...(doc.season_label ? { season_label: doc.season_label } : {}),
      updated_at: doc.updated_at,
      total_count: validItems.length,
      organic_count: organicCount,
      sponsored_count: sponsoredCount,
      empty_reason:
        !includeLegacyOrganic && validItems.length === 0
          ? 'paused_static_showcase_retail_media_only'
          : (doc.empty_reason ?? null),
      items: validItems,
    };
  }

  const seasonal = resolveSeasonalDiscoveryContext(now);
  const paused = options?.store?.isPaused
    ? await options.store.isPaused()
    : isDiscoveryCatalogPausedByEnv();
  return {
    ok: true,
    deprecated: true,
    paused,
    deprecation_notice:
      'A vitrine orgânica estática de discovery_catalog está em pausa controlada; campanhas patrocinadas (Retail Media) seguem ativas.',
    replacement_endpoints: {
      taxonomy_rules: '/api/taxonomy/commercial-rules',
      quote_candidates: '/api/quote/taxonomy-candidates',
    },
    generated_at: fetchedAtIso,
    cached,
    cache_ttl_seconds: Math.round(ttlMs / 1000),
    season_key: seasonal.season_key,
    season_label: seasonal.season_label,
    editorial_tagline: seasonal.editorial_tagline,
    catalogs,
  };
}
