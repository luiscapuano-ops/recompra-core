import {
  classifyHouseholdCompositionArchetype,
  evaluateBasalNodeEligibility,
  POF_CANONICAL_BASAL_TEMPLATES,
  POF_CHILDREN_SNACK_BREAKFAST_KEYS,
  POF_CHILDREN_WHOLE_MILK_KEY,
  POF_CHILDREN_WHOLE_MILK_VOLUME_MULTIPLIER,
  POF_COUPLE_CULINARY_PRODUCE_KEYS,
  POF_NON_FOOD_TOP7_CORE_KEYS,
  POF_SOLO_HEAVY_CLEANING_CYCLE_MULTIPLIER,
  POF_SOLO_HEAVY_CLEANING_KEYS,
  POF_SOLO_HEAVY_CLEANING_MIN_CYCLE_DAYS,
  POF_UNIVERSAL_FOOD_CORE_KEYS,
  type BasalCartItemNormalized,
  type BasalMemberScope,
  type BasalNodeRuleConfig,
  type BasalPriorityTier,
  type DietaryPreferenceCode,
  type HouseholdCompositionArchetype,
  type HouseholdRulerRatingsV6,
  type MedicalRestrictionEntry,
  type ParsedHouseholdBasalProfileV6,
  type PofCanonicalBasalTemplate,
  type StrictMedicalRestrictionCode,
} from './householdBasalProfileService.ts';
import {
  OFFICIAL_STORAGE_LOCATIONS,
} from '../engines/taxonomy.ts';
import { parseHouseholdFrequencyToHorizonDays } from '../engines/repurchase.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import { resolveFunctionalFamilyForNode } from '../engines/functionalFamilies.ts';
import {
  computePhysicalHouseholdBasalCycle,
  inferPhysicalTaxonomySpecForNode,
} from '../engines/taxonomyPhysicalConsumption.ts';

export type HomeStorageLocation =
  | 'Geladeira'
  | 'Freezer'
  | 'Despensa/Armário'
  | 'Bancada/Fruteira'
  | 'Área de serviço'
  | 'Banheiro';

const MIN_CYCLE_DAYS = 1;
const MAX_CYCLE_DAYS = 180;

/**
 * Limiar mínimo conceitual de relevância para entrar na cesta basal inicial.
 * Cômodos com menos itens realmente aderentes ao perfil permanecem enxutos
 * em vez de sofrerem "enchimento de cota" com itens irrelevantes.
 */
export const MIN_BASAL_RELEVANCE_SCORE = 70;

export interface ActiveTaxonomyBasalNode {
  product_type_key: string;
  produto_generico: string;
  product_type_label: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: string;
  default_basal_days: number;
  per_capita_daily_consumption?: number | null;
  consumption_base_unit?: string | null;
  brand_sensitivity?: string | null;
  culinary_form_class?: string | null;
  dimensional_profile?: {
    price_basis?: string | null;
    unit?: string | null;
    typical_unit_weight_kg?: number | null;
    typical_net_quantity_base?: number | null;
    base_unit?: string | null;
  } | null;
  active?: boolean;
  basal_config?: BasalNodeRuleConfig | null;
  functional_family?: string | null;
}

export interface CanonicalBasalCartResponseItem {
  doc_id: string;
  product_type_key: string;
  produto_generico: string;
  product_type_label: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: string;
  dose: number;
  unit: string;
  estimated_cycle_days: number;
  basal_cycle_days: number;
  dietary_preference_tags: DietaryPreferenceCode[];
  strict_medical_tags: StrictMedicalRestrictionCode[];
  member_scope: BasalMemberScope;
  affected_members_count: number | null;
  total_household_humans: number;
  priority_tier: BasalPriorityTier;
  pof_block: string | null;
  justificativa_perfil: string;
  brand_price_preference: string | null;
  final_score: number;
  ruler_rating: number | null;
}

export interface UnifiedBasalV6GenerationResult {
  onboarding_version: string;
  household_archetype: HouseholdCompositionArchetype;
  total_humans: number;
  effective_persons: number;
  house_trip_horizon_days: number;
  elastic_quotas: Record<HomeStorageLocation, number>;
  lifestyle_preferences: DietaryPreferenceCode[];
  medical_restrictions: MedicalRestrictionEntry[];
  brand_price_preference: string | null;
  zero_blocked_dimensions: string[];
  basal_cart_items: CanonicalBasalCartResponseItem[];
  normalized_basal_items: BasalCartItemNormalized[];
  coexistence_summary: {
    has_partial_medical_coexistence: boolean;
    full_household_restrictions: StrictMedicalRestrictionCode[];
    partial_household_restrictions: MedicalRestrictionEntry[];
    dedicated_member_items_count: number;
    shared_regular_items_count: number;
  };
}

/**
 * Catálogo conceitual estendido de templates canônicos usado exclusivamente como *seed/fallback*
 * quando `product_taxonomy` ativa não está carregada ou não possui `basal_config` explícito
 * (100% estrutural, zero marcas, nomes comerciais ou GTINs).
 */
export const EXTENDED_BASAL_V6_TEMPLATES: ReadonlyArray<PofCanonicalBasalTemplate> = [
  ...POF_CANONICAL_BASAL_TEMPLATES,

  // Pets (já ativos na product_taxonomy — categoria_macro oficial 'Pet')
  {
    product_type_key: 'alimentos_pet__racao_caes',
    produto_generico: 'Ração para Cães',
    categoria_macro: 'Pet',
    subcategoria: 'Alimentos Pet',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'higiene_pet__tapete_higienico',
    produto_generico: 'Tapete Higiênico',
    categoria_macro: 'Pet',
    subcategoria: 'Higiene Pet',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'alimentos_pet__racao_gatos',
    produto_generico: 'Ração para Gatos',
    categoria_macro: 'Pet',
    subcategoria: 'Alimentos Pet',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'higiene_pet__areia_sanitaria',
    produto_generico: 'Areia Sanitária',
    categoria_macro: 'Pet',
    subcategoria: 'Higiene Pet',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },

  // Bebês (semeados de forma idempotente)
  {
    product_type_key: 'cuidados_bebe__fralda_descartavel',
    produto_generico: 'Fralda Descartável',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cuidados com o Bebê',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'cuidados_bebe__lenco_umedecido',
    produto_generico: 'Lenço Umedecido',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cuidados com o Bebê',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },

  // Sem Glúten / Celíaco & Plant-Based / Restrições & Preferências
  {
    product_type_key: 'paes__pao_de_forma_sem_gluten',
    produto_generico: 'Pão de Forma Sem Glúten',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'massas__macarrao_sem_gluten',
    produto_generico: 'Macarrão Sem Glúten',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Massas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'biscoitos_e_snacks__biscoito_de_arroz',
    produto_generico: 'Biscoito de Arroz',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'farinhas_e_massas_secas__tapioca',
    produto_generico: 'Tapioca',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Farinhas e Massas Secas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'acucares_e_adocantes__adocante',
    produto_generico: 'Adoçante',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Açúcares e Adoçantes',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'bebidas_vegetais__bebida_vegetal',
    produto_generico: 'Bebida Vegetal',
    categoria_macro: 'Bebidas',
    subcategoria: 'Bebidas Vegetais',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'plant_based__proteina_vegetal_congelada',
    produto_generico: 'Proteína Vegetal Congelada',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Plant Based',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'frios_embutidos_e_pates__homus',
    produto_generico: 'Homus',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'graos_e_cereais__grao_de_bico',
    produto_generico: 'Grão de Bico',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'paes__pao_de_forma_integral',
    produto_generico: 'Pão de Forma Integral',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'graos_e_cereais__arroz_integral',
    produto_generico: 'Arroz Integral',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },

  // Cozinha, Proteínas, Freezer, Café da Manhã, Home Office, Fitness, Bebidas, Banheiro e Serviço
  {
    product_type_key: 'aves__peito_file_frango',
    produto_generico: 'Peito / Filé de Frango',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Aves',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'KG',
  },
  {
    product_type_key: 'carnes_bovinas__carne_moida',
    produto_generico: 'Carne Moída',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'KG',
  },
  {
    product_type_key: 'carnes_bovinas__alcatra_contrafile',
    produto_generico: 'Alcatra / Contrafilé',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'KG',
  },
  {
    product_type_key: 'carnes_bovinas__hamburguer',
    produto_generico: 'Hambúrguer',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'massas__macarrao_com_ovos',
    produto_generico: 'Macarrão com Ovos',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Massas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'molhos_e_temperos__molho_de_tomate',
    produto_generico: 'Molho de Tomate',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'congelados__legumes_congelados',
    produto_generico: 'Legumes Congelados',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Congelados',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'refeicoes_prontas_e_salgados__pao_de_queijo',
    produto_generico: 'Pão de Queijo',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Refeições Prontas e Salgados',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'refeicoes_prontas_e_salgados__refeicao_pronta',
    produto_generico: 'Refeição Pronta',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Refeições Prontas e Salgados',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'congelados__pizza_congelada',
    produto_generico: 'Pizza Congelada',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Congelados',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'congelados__empanado_de_frango',
    produto_generico: 'Empanado de Frango',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Congelados',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'frutas_e_polpas_congeladas__polpa_de_fruta',
    produto_generico: 'Polpa de Fruta',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Frutas e Polpas Congeladas',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'frutas_e_polpas_congeladas__morango_congelado',
    produto_generico: 'Morango Congelado',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Frutas e Polpas Congeladas',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'queijos_cremosos__requeijao',
    produto_generico: 'Requeijão',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos Cremosos',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'geleias_e_doces_pastosos__geleia',
    produto_generico: 'Geleia',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Geleias e Doces Pastosos',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'matinais__granola',
    produto_generico: 'Granola',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Matinais',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'matinais__aveia',
    produto_generico: 'Aveia',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Matinais',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'biscoitos_e_snacks__torrada',
    produto_generico: 'Torrada',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'biscoitos_e_snacks__amendoim_e_castanhas',
    produto_generico: 'Amendoim e Castanhas',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'castanhas_e_pastas__pasta_de_amendoim',
    produto_generico: 'Pasta de Amendoim',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Castanhas e Pastas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'bebidas_proteicas__bebida_proteica',
    produto_generico: 'Bebida Proteica',
    categoria_macro: 'Bebidas',
    subcategoria: 'Bebidas Proteicas',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'isotonicos__isotonico',
    produto_generico: 'Isotônico',
    categoria_macro: 'Bebidas',
    subcategoria: 'Isotônicos',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'iogurtes__iogurte_natural',
    produto_generico: 'Iogurte Natural',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Iogurtes',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'chocolates_e_doces__chocolate',
    produto_generico: 'Chocolate',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Chocolates e Doces',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'sorvetes_e_sobremesas__sorvete',
    produto_generico: 'Sorvete',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Sorvetes e Sobremesas',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'sobremesas_em_po__gelatina',
    produto_generico: 'Gelatina',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Sobremesas em Pó',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'cafes_e_chas__cafe_em_capsula',
    produto_generico: 'Café em Cápsula',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'chas_prontos__cha_mate',
    produto_generico: 'Chá Mate',
    categoria_macro: 'Bebidas',
    subcategoria: 'Chás Prontos',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'aguas__agua_mineral',
    produto_generico: 'Água Mineral',
    categoria_macro: 'Bebidas',
    subcategoria: 'Águas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'aguas__agua_mineral_com_gas',
    produto_generico: 'Água Mineral com Gás',
    categoria_macro: 'Bebidas',
    subcategoria: 'Águas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'refrigerantes__refrigerante',
    produto_generico: 'Refrigerante',
    categoria_macro: 'Bebidas',
    subcategoria: 'Refrigerantes',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'cervejas__cerveja_lager_puro_malte',
    produto_generico: 'Cerveja Lager Puro Malte',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 6,
    unit: 'UN',
  },
  {
    product_type_key: 'cervejas__cerveja_artesanal_ipa',
    produto_generico: 'Cerveja Artesanal IPA',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'vinhos_e_espumantes__vinho_tinto',
    produto_generico: 'Vinho Tinto',
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'vinhos_e_espumantes__vinho_branco_rose',
    produto_generico: 'Vinho Branco / Rosé',
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'frutas__maca',
    produto_generico: 'Maçã',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'KG',
  },
  {
    product_type_key: 'frutas__mamao',
    produto_generico: 'Mamão',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'frutas__laranja',
    produto_generico: 'Laranja',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'KG',
  },
  {
    product_type_key: 'legumes__alho',
    produto_generico: 'Alho',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'sabonetes__sabonete_em_barra',
    produto_generico: 'Sabonete em Barra',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Sabonetes',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 14,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'higiene_bucal__creme_dental',
    produto_generico: 'Creme Dental',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Higiene Bucal',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'cuidados_com_o_cabelo__shampoo',
    produto_generico: 'Shampoo',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cuidados com o Cabelo',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'desodorantes__desodorante_aerosol',
    produto_generico: 'Desodorante Aerosol',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Desodorantes',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'higiene_cuidados__absorvente_feminino',
    produto_generico: 'Absorvente Feminino',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Higiene e Cuidados',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 28,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'descarte__saco_de_lixo',
    produto_generico: 'Saco de Lixo',
    categoria_macro: 'Casa e utilidades',
    subcategoria: 'Descarte',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'limpadores_multiuso__limpador_multiuso',
    produto_generico: 'Limpador Multiuso',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Limpadores Multiuso',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'limpeza_acessorios__esponja_de_pia',
    produto_generico: 'Esponja de Pia',
    categoria_macro: 'Casa e utilidades',
    subcategoria: 'Limpeza Acessórios',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
];

const TEMPLATE_BY_KEY = new Map<string, PofCanonicalBasalTemplate>();
for (const tpl of EXTENDED_BASAL_V6_TEMPLATES) {
  TEMPLATE_BY_KEY.set(tpl.product_type_key.toLowerCase(), tpl);
}

const RESTRICTION_LABELS: Record<StrictMedicalRestrictionCode, string> = {
  strict_diabetic: 'Diabético (Sem Açúcar)',
  strict_celiac_gluten: 'Sem Glúten (Celíaco)',
  strict_lactose_allergy: 'Sem Lactose / APLV',
  strict_vegan: 'Vegano (100% Vegetal)',
  strict_vegetarian: 'Vegetariano (Sem Carnes)',
  strict_vegan_vegetarian: 'Vegetariano / Vegano',
};

const PREFERENCE_LABELS: Record<DietaryPreferenceCode, string> = {
  pref_sugar_free: 'Zero Açúcar',
  pref_whole_grain: 'Integral',
  pref_lactose_reduced: 'Prefere Sem Lactose',
  pref_organic: 'Orgânico',
};

const GLUTEN_CONTAINING_KEYS = new Set<string>([
  'paes__pao_de_forma_tradicional',
  'paes__pao_de_forma_integral',
  'paes__bisnaguinha',
  'massas__macarrao_com_ovos',
  'biscoitos_e_snacks__biscoito_doce',
  'biscoitos_e_snacks__cookie',
  'biscoitos_e_snacks__torrada',
  'congelados__pizza_congelada',
  'congelados__empanado_de_frango',
  'cervejas__cerveja_lager_puro_malte',
  'cervejas__cerveja_artesanal_ipa',
]);

const HIGH_SUGAR_FORBIDDEN_FOR_DIABETIC = new Set<string>([
  'acucares_e_adocantes__acucar',
  'laticinios_uht__leite_condensado',
  'biscoitos_e_snacks__biscoito_doce',
  'biscoitos_e_snacks__cookie',
  'sucos__suco_pronto',
]);

const SUGAR_CONTROLLED_KEYS = new Set<string>([
  'acucares_e_adocantes__adocante',
  'refrigerantes__refrigerante',
  'chocolates_e_doces__chocolate',
  'sobremesas_em_po__gelatina',
  'geleias_e_doces_pastosos__geleia',
  'sorvetes_e_sobremesas__sorvete',
  'iogurtes__iogurte',
  'sucos__suco_integral',
]);

const DAIRY_LACTOSE_KEYS = new Set<string>([
  'leites__leite_integral',
  'leites__leite_desnatado',
  'leites__leite_semidesnatado',
  'leites__leite_em_po',
  'iogurtes__iogurte',
  'iogurtes__iogurte_natural',
  'iogurtes__sobremesa_lactea',
  'queijos__queijo_mussarela',
  'queijos__queijo_prato',
  'queijos__queijo_minas_frescal',
  'queijos__queijo_parmesao',
  'queijos__queijo_ralado',
  'queijos_cremosos__requeijao',
  'queijos_cremosos__cream_cheese',
  'manteigas_e_margarinas__manteiga',
  'laticinios_uht__leite_condensado',
  'laticinios_culinarios__creme_de_leite',
  'laticinios__leite_fermentado',
  'geleias_e_doces_pastosos__doce_de_leite',
  'sorvetes_e_sobremesas__sorvete',
  'refeicoes_prontas_e_salgados__pao_de_queijo',
  'bebidas_proteicas__bebida_proteica',
]);

const ANIMAL_MEAT_KEYS = new Set<string>([
  'aves__peito_file_frango',
  'aves__coxa_sobrecoxa_frango',
  'carnes_bovinas__carne_moida',
  'carnes_bovinas__alcatra_contrafile',
  'carnes_bovinas__hamburguer',
  'carnes_bovinas__patinho_panela',
  'carnes_bovinas__file_mignon',
  'carnes_bovinas__picanha',
  'carnes_bovinas__ancho_chorizo',
  'carnes_bovinas__fraldinha_maminha',
  'carnes_bovinas__costela_bovina',
  'carnes_suinas__lombo_suino',
  'pescados_e_frutos_do_mar__peixe_fresco',
  'pescados_e_frutos_do_mar__camarao',
  'congelados__empanado_de_frango',
  'frios_embutidos_e_pates__presunto',
  'frios_embutidos_e_pates__peito_de_peru',
  'frios_embutidos_e_pates__bacon',
  'frios_embutidos_e_pates__linguica',
  'frios_embutidos_e_pates__mortadela',
  'frios_embutidos_e_pates__salame',
  'frios_embutidos_e_pates__salsicha',
  'frios_embutidos_e_pates__presunto_cru',
  'conservas_de_pescados__atum',
]);

/** Chaves com ingredientes de origem animal (bloqueadas em dieta estritamente Vegana) */
const ANIMAL_NON_VEGAN_KEYS = new Set<string>([
  ...ANIMAL_MEAT_KEYS,
  ...DAIRY_LACTOSE_KEYS,
  'ovos__ovo_branco',
  'massas__macarrao_com_ovos',
  'acucares_e_adocantes__mel',
  'sobremesas_em_po__gelatina',
  'congelados__pizza_congelada',
]);

// Famílias funcionais unificadas em `src/engines/functionalFamilies.ts`
// (fonte única compartilhada entre Basal V6 e aposentadoria Basal -> Real em recalculateUser.ts).

const ORGANIC_PREFERRED_KEYS = new Set<string>([
  'ovos__ovo_branco',
  'frutas__banana_nanica',
  'frutas__maca',
  'frutas__mamao',
  'frutas__laranja',
  'legumes__tomate',
  'legumes__cebola',
  'legumes__cenoura',
  'legumes__batata',
  'legumes__alho',
  'frutas_citricas__limao_taiti',
  'cafes_e_chas__cafe_em_po',
  'graos_e_cereais__arroz_branco',
  'graos_e_cereais__arroz_integral',
  'graos_e_cereais__feijao_carioca',
]);

const WHOLE_GRAIN_PREFERENCE_TAG_KEYS = new Set<string>([
  'paes__pao_de_forma_integral',
  'graos_e_cereais__arroz_integral',
  'matinais__aveia',
  'matinais__granola',
  'biscoitos_e_snacks__torrada',
  'biscoitos_e_snacks__biscoito_de_arroz',
]);

function clampInt(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(val)));
}

function roundCleanDose(raw: number, unit: string): number {
  if (!Number.isFinite(raw) || raw <= 0) return unit.toUpperCase() === 'KG' ? 0.5 : 1;
  if (unit.toUpperCase() === 'KG') {
    const halfStep = Math.max(0.5, Math.round(raw * 2) / 2);
    return Number(halfStep.toFixed(1));
  }
  return Math.max(1, Math.round(raw));
}

function rulerCycleMultiplier(rating: number | null): number {
  if (rating === 1) return 1.25;
  if (rating === 3) return 0.8;
  return 1.0;
}

function rulerDoseMultiplier(rating: number | null): number {
  if (rating === 3) return 1.25;
  if (rating === 1) return 0.85;
  return 1.0;
}

function isOfficialRoom(room: string): room is HomeStorageLocation {
  return (OFFICIAL_STORAGE_LOCATIONS as ReadonlyArray<string>).includes(room);
}

/**
 * Calcula as cotas elásticas pelos 6 cômodos oficiais em função do tamanho da casa,
 * uso da cozinha, pets, bebês e réguas de consumo.
 */
export function computeElasticRoomQuotasV6(
  profile: ParsedHouseholdBasalProfileV6,
): Record<HomeStorageLocation, number> {
  const comp = profile.summary.composition;
  const effectivePersons = Math.max(
    1,
    comp.adultsTotal + comp.children * 0.65 + comp.babies * 0.35,
  );
  const kitchen = profile.summary.kitchen_usage;
  const ratings = profile.summary.ruler_ratings;
  const hasBabies = comp.babies > 0;
  // Crianças escolares estritamente separadas de bebês de colo
  const hasChildren = comp.children > 0;
  const hasAdultWomen = comp.adultWomen > 0;

  const activeDrinkRulers = [
    ratings.water,
    ratings.soda,
    ratings.juice,
    ratings.beer,
    ratings.wine,
  ].filter((r) => typeof r === 'number' && r > 0).length;

  const isHeavyCook = kitchen === 'Cozinho quase todo dia';
  const isDelivery = kitchen === 'Uso pouco / mais delivery e prontos';

  const geladeira = clampInt(
    9 +
      Math.round(effectivePersons * 1.4) +
      (hasChildren ? 3 : 0) +
      (activeDrinkRulers >= 3 ? 2 : 0) +
      (isHeavyCook ? 1 : 0),
    8,
    18,
  );

  const despensa = clampInt(
    9 +
      Math.round(effectivePersons * 1.2) +
      (hasChildren ? 3 : 0) +
      (ratings.homeOffice && ratings.homeOffice >= 2 ? 2 : 0) +
      (ratings.sweets && ratings.sweets >= 2 ? 1 : 0),
    8,
    18,
  );

  const bancada = clampInt(
    3 + (isHeavyCook ? 2 : 0) + (comp.adultsTotal >= 2 ? 1 : 0) + (hasChildren ? 1 : 0),
    3,
    8,
  );

  const freezer = clampInt(
    2 + (isDelivery ? 3 : isHeavyCook ? 2 : 1) + (ratings.fitness && ratings.fitness >= 2 ? 1 : 0),
    2,
    7,
  );

  const areaServico = clampInt(
    6 + (comp.dogs > 0 ? 2 : 0) + (comp.cats > 0 ? 2 : 0) + (effectivePersons >= 3 ? 1 : 0),
    5,
    12,
  );

  // Base 5 garante os 5 essenciais de higiene no Banheiro (incluindo sabonete em barra) sem corte alfabético
  const banheiro = clampInt(
    5 + (hasBabies ? 2 : 0) + (hasAdultWomen ? 1 : 0),
    5,
    8,
  );

  return {
    Geladeira: geladeira,
    'Despensa/Armário': despensa,
    'Bancada/Fruteira': bancada,
    Freezer: freezer,
    'Área de serviço': areaServico,
    Banheiro: banheiro,
  };
}

interface DraftBasalEntry {
  docId: string;
  product_type_key: string;
  produto_generico: string;
  product_type_label: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: HomeStorageLocation;
  base_days: number;
  base_dose: number;
  unit: string;
  priority_rank: number;
  priority_tier: BasalPriorityTier;
  pof_block: string | null;
  ruler_rating: number | null;
  dose_multiplier: number;
  dietary_preference_tags: Set<DietaryPreferenceCode>;
  strict_medical_tags: Set<StrictMedicalRestrictionCode>;
  member_scope: BasalMemberScope;
  affected_members_count: number | null;
  reasons: string[];
  protected_from_quota_trim: boolean;
  cycle_override_days?: number;
  dose_override?: number;
}

/**
 * Motor Unificado Basal V6 — Fonte Única da Verdade no Recompra Core.
 *
 * Combina deterministicamente:
 * - As 19 perguntas do Onboarding (composição, pets, bebês, frequência, cozinha, 10 réguas 0–3, marca/preço);
 * - Calibração empírica POF IBGE (SP Renda Alta) por arquétipo domiciliar;
 * - Separação entre Preferências de Estilo de Vida (`DIETARY_PREFERENCE`) vs. Restrições Médicas
 *   Individuais por Morador (`STRICT_MEDICAL_RESTRICTION`) com Substituição Total (100%) ou
 *   Coexistência Proporcional (`1 <= affectedCount < totalHumans`);
 * - Cotas elásticas pelos 6 cômodos oficiais sobre a `product_taxonomy` ativa.
 */
export function generateCanonicalBasalV6ForProfile(params: {
  profile: ParsedHouseholdBasalProfileV6;
  activeTaxonomyNodes?: ReadonlyArray<ActiveTaxonomyBasalNode>;
}): UnifiedBasalV6GenerationResult {
  const { profile } = params;
  const comp = profile.summary.composition;
  const ratings = profile.summary.ruler_ratings;
  const archetype = classifyHouseholdCompositionArchetype(comp);
  const totalHumans = Math.max(1, comp.adultsTotal + comp.children + comp.babies);
  const effectivePersons = Math.max(
    1,
    comp.adultsTotal + comp.children * 0.65 + comp.babies * 0.35,
  );
  const houseTripHorizonDays =
    parseHouseholdFrequencyToHorizonDays(profile.summary.shopping_frequency) ?? 7;
  const elasticQuotas = computeElasticRoomQuotasV6(profile);
  const lifestylePrefs = profile.summary.lifestyle_preferences ?? [];
  const medicalRestrictions = profile.summary.medical_restrictions ?? [];

  const taxonomyByKey = new Map<string, ActiveTaxonomyBasalNode>();
  const hasLiveTaxonomy = Boolean(params.activeTaxonomyNodes && params.activeTaxonomyNodes.length > 0);
  if (params.activeTaxonomyNodes) {
    for (const node of params.activeTaxonomyNodes) {
      if (node.active === false) continue;
      const key = node.product_type_key.trim().toLowerCase();
      if (key) taxonomyByKey.set(key, node);
    }
  }

  const resolveMeta = (
    rawKey: string,
  ): {
    product_type_key: string;
    produto_generico: string;
    product_type_label: string;
    categoria_macro: string;
    subcategoria: string;
    onde_guardamos_efetivo: HomeStorageLocation;
    default_basal_days: number;
    default_dose: number;
    unit: string;
    basal_config: BasalNodeRuleConfig | null;
  } | null => {
    const key = rawKey.trim().toLowerCase();
    const live = taxonomyByKey.get(key);
    const tpl = TEMPLATE_BY_KEY.get(key);

    // Quando há taxonomia ativa carregada, só aceita chaves ativas na product_taxonomy
    if (hasLiveTaxonomy && !live) {
      return null;
    }
    if (!live && !tpl) return null;

    const rawRoom = live?.onde_guardamos_efetivo || tpl?.onde_guardamos_efetivo || 'Despensa/Armário';
    const room: HomeStorageLocation = isOfficialRoom(rawRoom) ? rawRoom : 'Despensa/Armário';
    const liveBasalDose =
      typeof live?.basal_config?.default_dose === 'number' &&
      Number.isFinite(live.basal_config.default_dose) &&
      live.basal_config.default_dose > 0
        ? Number(live.basal_config.default_dose.toFixed(3))
        : null;
    const liveBasalUnit =
      typeof live?.basal_config?.default_unit === 'string' &&
      live.basal_config.default_unit.trim().length > 0
        ? live.basal_config.default_unit.trim().toUpperCase()
        : null;

    return {
      product_type_key: live?.product_type_key ?? tpl!.product_type_key,
      produto_generico: live?.produto_generico || tpl?.produto_generico || key,
      product_type_label: live?.product_type_label || live?.produto_generico || tpl?.produto_generico || key,
      categoria_macro: live?.categoria_macro || tpl?.categoria_macro || 'Despensa e mercearia',
      subcategoria: live?.subcategoria || tpl?.subcategoria || 'Geral',
      onde_guardamos_efetivo: room,
      default_basal_days:
        typeof live?.default_basal_days === 'number' && live.default_basal_days > 0
          ? Math.round(live.default_basal_days)
          : (tpl?.default_basal_days ?? 14),
      default_dose: liveBasalDose ?? tpl?.default_dose ?? 1,
      unit: liveBasalUnit ?? tpl?.unit ?? 'UN',
      basal_config: live?.basal_config ?? null,
    };
  };

  const entries = new Map<string, DraftBasalEntry>();

  const upsertCandidate = (input: {
    key: string;
    docId?: string;
    priorityRank: number;
    priorityTier: BasalPriorityTier;
    pofBlock: string | null;
    rulerRating?: number | null;
    doseMultiplier?: number;
    reason: string;
    memberScope?: BasalMemberScope;
    affectedMembersCount?: number | null;
    strictTags?: ReadonlyArray<StrictMedicalRestrictionCode>;
    prefTags?: ReadonlyArray<DietaryPreferenceCode>;
    protectedFromTrim?: boolean;
    baseDoseOverride?: number;
  }): DraftBasalEntry | null => {
    const meta = resolveMeta(input.key);
    if (!meta) return null;

    const eligibility = evaluateBasalNodeEligibility(
      {
        product_type_key: meta.product_type_key,
        produto_generico: meta.produto_generico,
        subcategoria: meta.subcategoria,
        categoria_macro: meta.categoria_macro,
        explicitly_blocked: false,
        ruler_rating: input.rulerRating ?? null,
      },
      profile,
      meta.basal_config,
    );
    if (!eligibility.eligible) return null;

    const docId = input.docId
      ? sanitizeFirestoreDocId(input.docId)
      : sanitizeFirestoreDocId(meta.product_type_key);

    const existing = entries.get(docId);
    if (existing) {
      if (input.priorityRank > existing.priority_rank) {
        existing.priority_rank = input.priorityRank;
        existing.priority_tier = input.priorityTier;
        if (input.pofBlock) existing.pof_block = input.pofBlock;
      }
      if (typeof input.rulerRating === 'number') {
        existing.ruler_rating =
          existing.ruler_rating === null
            ? input.rulerRating
            : Math.max(existing.ruler_rating, input.rulerRating);
      }
      if (input.doseMultiplier && input.doseMultiplier > existing.dose_multiplier) {
        existing.dose_multiplier = input.doseMultiplier;
      }
      if (input.protectedFromTrim) existing.protected_from_quota_trim = true;
      if (input.reason && !existing.reasons.includes(input.reason)) {
        existing.reasons.push(input.reason);
      }
      for (const t of input.strictTags ?? []) existing.strict_medical_tags.add(t);
      for (const t of input.prefTags ?? []) existing.dietary_preference_tags.add(t);
      return existing;
    }

    const created: DraftBasalEntry = {
      docId,
      product_type_key: meta.product_type_key,
      produto_generico: meta.produto_generico,
      product_type_label: meta.product_type_label,
      categoria_macro: meta.categoria_macro,
      subcategoria: meta.subcategoria,
      onde_guardamos_efetivo: meta.onde_guardamos_efetivo,
      base_days: meta.default_basal_days,
      base_dose: input.baseDoseOverride ?? meta.default_dose,
      unit: meta.unit,
      priority_rank: input.priorityRank,
      priority_tier: input.priorityTier,
      pof_block: input.pofBlock,
      ruler_rating: input.rulerRating ?? null,
      dose_multiplier: input.doseMultiplier ?? 1,
      dietary_preference_tags: new Set(input.prefTags ?? []),
      strict_medical_tags: new Set(input.strictTags ?? []),
      member_scope: input.memberScope ?? 'full_household',
      affected_members_count:
        input.affectedMembersCount !== undefined
          ? input.affectedMembersCount
          : (input.memberScope ?? 'full_household') === 'full_household'
            ? totalHumans
            : null,
      reasons: input.reason ? [input.reason] : [],
      protected_from_quota_trim: input.protectedFromTrim === true,
    };

    entries.set(docId, created);
    return created;
  };

  // =========================================================================
  // 1. Núcleo Universal Alimentar + Top 7 Não-Alimentar + 5 Essenciais de Banheiro
  // =========================================================================
  for (const key of POF_UNIVERSAL_FOOD_CORE_KEYS) {
    if (archetype === 'solo' && key === POF_CHILDREN_WHOLE_MILK_KEY) continue;
    // Sem café e sem doces, não força açúcar na despensa inicial
    if (
      key === 'acucares_e_adocantes__acucar' &&
      ratings.coffee === 0 &&
      ratings.sweets === 0
    ) {
      continue;
    }
    const ratingForKey = key === 'cafes_e_chas__cafe_em_po' ? ratings.coffee : null;
    upsertCandidate({
      key,
      priorityRank: 78,
      priorityTier: 'core_universal',
      pofBlock: 'nucleo_universal',
      rulerRating: ratingForKey,
      reason: 'Item essencial da despensa da casa (núcleo POF IBGE)',
      protectedFromTrim: true,
    });
  }

  for (const key of POF_NON_FOOD_TOP7_CORE_KEYS) {
    upsertCandidate({
      key,
      priorityRank: 86,
      priorityTier: 'core_non_food_top7',
      pofBlock: 'limpeza_higiene_top7',
      reason: 'Essencial de limpeza e higiene de alto giro (Top 7)',
      protectedFromTrim: true,
    });
  }

  // 5 Essenciais de higiene no Banheiro (junto com papel higiênico do Top 7 — protegidos contra corte alfabético)
  for (const key of [
    'sabonetes__sabonete_em_barra',
    'higiene_bucal__creme_dental',
    'cuidados_com_o_cabelo__shampoo',
    'desodorantes__desodorante_aerosol',
  ]) {
    upsertCandidate({
      key,
      priorityRank: 76,
      priorityTier: 'core_universal',
      pofBlock: 'higiene_banheiro_core',
      reason: 'Higiene pessoal essencial do banheiro',
      protectedFromTrim: true,
    });
  }

  // Higiene feminina ativada estritamente quando há mulheres adultas na casa
  if (comp.adultWomen > 0) {
    upsertCandidate({
      key: 'higiene_cuidados__absorvente_feminino',
      priorityRank: 74,
      priorityTier: 'profile_priority',
      pofBlock: 'higiene_feminina',
      reason: 'Higiene feminina ativada pela composição da casa',
    });
  }

  // Área de serviço essencial (sem enchimento de baixa relevância)
  upsertCandidate({
    key: 'descarte__saco_de_lixo',
    priorityRank: 72,
    priorityTier: 'core_universal',
    pofBlock: 'limpeza_complementar',
    reason: 'Rotina essencial da área de serviço',
  });
  upsertCandidate({
    key: 'limpadores_multiuso__limpador_multiuso',
    priorityRank: 70,
    priorityTier: 'standard',
    pofBlock: 'limpeza_complementar',
    reason: 'Limpeza doméstica recorrente da área de serviço',
  });

  // =========================================================================
  // 2. Arquétipo POF IBGE (SP Renda Alta) — Crianças escolares separadas de Bebês
  // =========================================================================
  if (archetype === 'family_with_children') {
    const kidsCount = comp.children;
    const kidsLabel = kidsCount === 1 ? '1 criança' : `${kidsCount} crianças`;
    upsertCandidate({
      key: POF_CHILDREN_WHOLE_MILK_KEY,
      priorityRank: 98,
      priorityTier: 'profile_priority',
      pofBlock: 'lanche_cafe_infantil',
      doseMultiplier: POF_CHILDREN_WHOLE_MILK_VOLUME_MULTIPLIER,
      reason: `Volume reforçado (1,5x) para casa com ${kidsLabel}`,
      protectedFromTrim: true,
    });
    for (const key of POF_CHILDREN_SNACK_BREAKFAST_KEYS) {
      // Evita duplicidade funcional de iogurte na mesma cesta (mantém `iogurtes__iogurte`)
      if (key === 'iogurtes__iogurte_natural') continue;
      const dimRating = key.startsWith('sucos__')
        ? ratings.juice
        : key === 'biscoitos_e_snacks__biscoito_doce' ||
            key === 'biscoitos_e_snacks__cookie' ||
            key === 'laticinios_uht__leite_condensado'
          ? ratings.sweets
          : ratings.breakfast;
      upsertCandidate({
        key,
        priorityRank: 94,
        priorityTier: 'profile_priority',
        pofBlock: 'lanche_cafe_infantil',
        rulerRating: dimRating,
        reason: `Ativado pelo bloco Lanche & Café Infantil (${kidsLabel})`,
      });
    }
  } else if (archetype === 'solo') {
    // Praticidade solo sem forçar itens de nicho/preferência específica como água de coco
    const soloCoreKeys = ['ovos__ovo_branco', 'iogurtes__iogurte', 'leites__leite_desnatado'];
    for (const key of soloCoreKeys) {
      if (key === 'leites__leite_desnatado' && ratings.breakfast === 0) continue;
      upsertCandidate({
        key,
        priorityRank: 90,
        priorityTier: 'profile_priority',
        pofBlock: 'praticidade_cafe_rapido',
        reason: 'Praticidade e café rápido calibrados para quem mora sozinho',
      });
    }
  } else {
    const label =
      archetype === 'family_with_baby'
        ? 'Hortifrúti culinário para casa com bebê (sem itens infantis escolares)'
        : archetype === 'couple_no_children'
          ? 'Hortifrúti culinário reforçado para casal'
          : 'Hortifrúti culinário para residência de adultos';
    for (const key of POF_COUPLE_CULINARY_PRODUCE_KEYS) {
      upsertCandidate({
        key,
        priorityRank: 91,
        priorityTier: 'profile_priority',
        pofBlock: 'hortifruti_culinario',
        reason: label,
      });
    }
  }

  // =========================================================================
  // 3. Pets & Bebês
  // =========================================================================
  if (comp.dogs > 0) {
    const dogLabel = comp.dogs === 1 ? '1 cachorro' : `${comp.dogs} cachorros`;
    for (const key of ['alimentos_pet__racao_caes', 'higiene_pet__tapete_higienico']) {
      upsertCandidate({
        key,
        priorityRank: 97,
        priorityTier: 'profile_priority',
        pofBlock: 'pets_core',
        baseDoseOverride: Math.max(1, comp.dogs),
        reason: `Essencial pet ativado para ${dogLabel}`,
        protectedFromTrim: true,
      });
    }
  }

  if (comp.cats > 0) {
    const catLabel = comp.cats === 1 ? '1 gato' : `${comp.cats} gatos`;
    for (const key of ['alimentos_pet__racao_gatos', 'higiene_pet__areia_sanitaria']) {
      upsertCandidate({
        key,
        priorityRank: 97,
        priorityTier: 'profile_priority',
        pofBlock: 'pets_core',
        baseDoseOverride: Math.max(1, comp.cats),
        reason: `Essencial pet ativado para ${catLabel}`,
        protectedFromTrim: true,
      });
    }
  }

  if (comp.babies > 0) {
    const babyLabel = comp.babies === 1 ? '1 bebê' : `${comp.babies} bebês`;
    for (const key of ['cuidados_bebe__fralda_descartavel', 'cuidados_bebe__lenco_umedecido']) {
      upsertCandidate({
        key,
        priorityRank: 99,
        priorityTier: 'profile_priority',
        pofBlock: 'bebes_core',
        baseDoseOverride: Math.max(1, comp.babies),
        reason: `Cuidado essencial ativado para ${babyLabel}`,
        protectedFromTrim: true,
      });
    }
  }

  // =========================================================================
  // 4. Uso da Cozinha (`usoCozinha`) — inclusive cobertura de Freezer
  // =========================================================================
  const kitchenUsage = profile.summary.kitchen_usage;
  if (kitchenUsage === 'Cozinho quase todo dia') {
    for (const key of [
      'aves__peito_file_frango',
      'carnes_bovinas__carne_moida',
      'carnes_bovinas__alcatra_contrafile',
      'massas__macarrao_com_ovos',
      'molhos_e_temperos__molho_de_tomate',
      'legumes__tomate',
      'legumes__cebola',
      'legumes__alho',
      'congelados__legumes_congelados',
      'frutas_e_polpas_congeladas__polpa_de_fruta',
    ]) {
      upsertCandidate({
        key,
        priorityRank: 88,
        priorityTier: 'profile_priority',
        pofBlock: 'cozinha_alta',
        reason: 'Selecionado para rotina de cozinhar quase todo dia',
      });
    }
  } else if (kitchenUsage === 'Uso pouco / mais delivery e prontos') {
    for (const key of [
      'refeicoes_prontas_e_salgados__refeicao_pronta',
      'refeicoes_prontas_e_salgados__pao_de_queijo',
      'congelados__pizza_congelada',
      'congelados__empanado_de_frango',
      'carnes_bovinas__hamburguer',
      'biscoitos_e_snacks__torrada',
      'queijos_cremosos__requeijao',
    ]) {
      upsertCandidate({
        key,
        priorityRank: 88,
        priorityTier: 'profile_priority',
        pofBlock: 'praticidade_delivery',
        reason: 'Opções práticas alinhadas ao perfil de menos fogão',
      });
    }
  } else {
    // Cozinha moderada/fallback: sem enchimento artificial de Freezer com pão de queijo
    for (const key of [
      'aves__peito_file_frango',
      'massas__macarrao_com_ovos',
      'molhos_e_temperos__molho_de_tomate',
      'congelados__legumes_congelados',
    ]) {
      upsertCandidate({
        key,
        priorityRank: 76,
        priorityTier: 'standard',
        pofBlock: 'cozinha_equilibrada',
        reason: 'Base prática para cozinhar algumas vezes por semana',
      });
    }
  }

  // =========================================================================
  // 5. As 10 Réguas Contextuais (0 = Hard Block, 1–3 = Opt-in & Intensidade)
  // =========================================================================
  const activateByRuler = (
    dim: keyof HouseholdRulerRatingsV6,
    keys: ReadonlyArray<{ key: string; minRating: number; pofBlock: string; reason: string }>,
  ) => {
    const rating = ratings[dim];
    if (rating === null || rating <= 0) return;
    for (const spec of keys) {
      if (rating < spec.minRating) continue;
      upsertCandidate({
        key: spec.key,
        priorityRank: 74 + rating * 6,
        priorityTier: rating >= 2 ? 'profile_priority' : 'standard',
        pofBlock: spec.pofBlock,
        rulerRating: rating,
        reason: spec.reason,
      });
    }
  };

  activateByRuler('breakfast', [
    { key: 'queijos_cremosos__requeijao', minRating: 1, pofBlock: 'cafe_da_manha', reason: 'Ativado pela régua de café da manhã' },
    { key: 'matinais__granola', minRating: 2, pofBlock: 'cafe_da_manha', reason: 'Café da manhã frequente em casa' },
    { key: 'geleias_e_doces_pastosos__geleia', minRating: 2, pofBlock: 'cafe_da_manha', reason: 'Café da manhã frequente em casa' },
    { key: 'frios_embutidos_e_pates__peito_de_peru', minRating: 2, pofBlock: 'cafe_da_manha', reason: 'Café da manhã completo em casa' },
  ]);

  activateByRuler('homeOffice', [
    { key: 'biscoitos_e_snacks__amendoim_e_castanhas', minRating: 1, pofBlock: 'home_office', reason: 'Snack prático para trabalho/estudo em casa' },
    { key: 'biscoitos_e_snacks__torrada', minRating: 1, pofBlock: 'home_office', reason: 'Lanche rápido para home office' },
    { key: 'cafes_e_chas__cafe_em_capsula', minRating: 2, pofBlock: 'home_office', reason: 'Pausa rápida para rotina em casa' },
    { key: 'chas_prontos__cha_mate', minRating: 2, pofBlock: 'home_office', reason: 'Bebida pronta para rotina de home office' },
  ]);

  activateByRuler('fitness', [
    { key: 'bebidas_proteicas__bebida_proteica', minRating: 1, pofBlock: 'rotina_fitness', reason: 'Aporte proteico para rotina fitness' },
    { key: 'matinais__aveia', minRating: 1, pofBlock: 'rotina_fitness', reason: 'Carboidrato funcional para rotina fitness' },
    { key: 'iogurtes__iogurte_natural', minRating: 1, pofBlock: 'rotina_fitness', reason: 'Laticínio base para rotina fitness' },
    { key: 'castanhas_e_pastas__pasta_de_amendoim', minRating: 2, pofBlock: 'rotina_fitness', reason: 'Energia saudável para treinos frequentes' },
    { key: 'frutas_e_polpas_congeladas__morango_congelado', minRating: 2, pofBlock: 'rotina_fitness', reason: 'Fruta congelada para vitaminas pós-treino' },
    { key: 'isotonicos__isotonico', minRating: 3, pofBlock: 'rotina_fitness', reason: 'Hidratação para treinos intensos' },
  ]);

  activateByRuler('sweets', [
    { key: 'chocolates_e_doces__chocolate', minRating: 1, pofBlock: 'doces_sobremesas', reason: 'Ativado pela régua de doces e sobremesas' },
    { key: 'sorvetes_e_sobremesas__sorvete', minRating: 2, pofBlock: 'doces_sobremesas', reason: 'Sobremesa congelada para a rotina da casa' },
    { key: 'sobremesas_em_po__gelatina', minRating: 2, pofBlock: 'doces_sobremesas', reason: 'Sobremesa prática de despensa' },
  ]);

  activateByRuler('coffee', [
    { key: 'cafes_e_chas__cafe_em_po', minRating: 1, pofBlock: 'cafe_rotina', reason: 'Consumo regular de café na casa' },
    { key: 'cafes_e_chas__cafe_em_capsula', minRating: 3, pofBlock: 'cafe_rotina', reason: 'Alto consumo de café no dia a dia' },
  ]);

  activateByRuler('water', [
    { key: 'aguas__agua_mineral', minRating: 1, pofBlock: 'bebidas_agua', reason: 'Consumo de água mineral informado no perfil' },
    { key: 'aguas__agua_mineral_com_gas', minRating: 2, pofBlock: 'bebidas_agua', reason: 'Preferência recorrente por água mineral' },
  ]);

  activateByRuler('soda', [
    { key: 'refrigerantes__refrigerante', minRating: 1, pofBlock: 'bebidas_refrigerante', reason: 'Consumo de refrigerante informado no perfil' },
  ]);

  activateByRuler('juice', [
    { key: 'sucos__suco_integral', minRating: 1, pofBlock: 'bebidas_suco', reason: 'Consumo de suco natural/integral na casa' },
  ]);

  activateByRuler('beer', [
    { key: 'cervejas__cerveja_lager_puro_malte', minRating: 1, pofBlock: 'adega_cerveja', reason: 'Consumo de cerveja informado no perfil' },
    { key: 'cervejas__cerveja_artesanal_ipa', minRating: 3, pofBlock: 'adega_cerveja', reason: 'Alta frequência de cerveja na casa' },
  ]);

  activateByRuler('wine', [
    { key: 'vinhos_e_espumantes__vinho_tinto', minRating: 1, pofBlock: 'adega_vinho', reason: 'Consumo de vinho informado no perfil' },
    { key: 'vinhos_e_espumantes__vinho_branco_rose', minRating: 3, pofBlock: 'adega_vinho', reason: 'Alta frequência de vinho na casa' },
  ]);

  // =========================================================================
  // 5b. Leitura Dinâmica Direta de `basal_config` nos Nós Ativos da `product_taxonomy`
  //     (EXTENDED_BASAL_V6_TEMPLATES atua apenas como seed/fallback)
  // =========================================================================
  if (hasLiveTaxonomy) {
    for (const node of taxonomyByKey.values()) {
      const cfg = node.basal_config;
      if (!cfg || cfg.enabled === false) continue;
      const dim = cfg.ruler_dimension?.trim();
      if (!dim || dim === 'none') continue;

      const nodeDocId = sanitizeFirestoreDocId(node.product_type_key);
      if (entries.has(nodeDocId)) continue;

      const configuredDose =
        typeof cfg.default_dose === 'number' && Number.isFinite(cfg.default_dose) && cfg.default_dose > 0
          ? cfg.default_dose
          : undefined;

      if (dim === 'dogs' && comp.dogs > 0) {
        upsertCandidate({
          key: node.product_type_key,
          priorityRank: 90,
          priorityTier: 'profile_priority',
          pofBlock: 'taxonomy_basal_config',
          baseDoseOverride: configuredDose ?? Math.max(1, comp.dogs),
          reason: 'Ativado dinamicamente pela taxonomia ativa (perfil com cachorros)',
        });
      } else if (dim === 'cats' && comp.cats > 0) {
        upsertCandidate({
          key: node.product_type_key,
          priorityRank: 90,
          priorityTier: 'profile_priority',
          pofBlock: 'taxonomy_basal_config',
          baseDoseOverride: configuredDose ?? Math.max(1, comp.cats),
          reason: 'Ativado dinamicamente pela taxonomia ativa (perfil com gatos)',
        });
      } else if (dim === 'babies' && comp.babies > 0) {
        upsertCandidate({
          key: node.product_type_key,
          priorityRank: 92,
          priorityTier: 'profile_priority',
          pofBlock: 'taxonomy_basal_config',
          baseDoseOverride: configuredDose ?? Math.max(1, comp.babies),
          reason: 'Ativado dinamicamente pela taxonomia ativa (perfil com bebês)',
        });
      } else if (dim === 'children' && comp.children > 0) {
        upsertCandidate({
          key: node.product_type_key,
          priorityRank: 88,
          priorityTier: 'profile_priority',
          pofBlock: 'taxonomy_basal_config',
          baseDoseOverride: configuredDose,
          reason: 'Ativado dinamicamente pela taxonomia ativa (perfil com crianças)',
        });
      } else if (dim === 'adult_women' && comp.adultWomen > 0) {
        upsertCandidate({
          key: node.product_type_key,
          priorityRank: 74,
          priorityTier: 'profile_priority',
          pofBlock: 'taxonomy_basal_config',
          baseDoseOverride: configuredDose,
          reason: 'Ativado dinamicamente pela taxonomia ativa (composição da casa)',
        });
      } else if (dim in ratings) {
        const rulerKey = dim as keyof HouseholdRulerRatingsV6;
        const userRating = ratings[rulerKey];
        const minRating =
          typeof cfg.min_rating === 'number' && Number.isFinite(cfg.min_rating)
            ? Math.max(1, Math.min(3, Math.round(cfg.min_rating)))
            : 1;
        if (userRating !== null && userRating >= minRating) {
          upsertCandidate({
            key: node.product_type_key,
            priorityRank: 74 + userRating * 6,
            priorityTier: userRating >= 2 ? 'profile_priority' : 'standard',
            pofBlock: 'taxonomy_basal_config',
            rulerRating: userRating,
            baseDoseOverride: configuredDose,
            reason: 'Ativado dinamicamente pela taxonomia ativa (basal_config)',
          });
        }
      }
    }
  }

  // =========================================================================
  // 6. Camada Dietética: Restrições Médicas (Hard Block / Coexistência) > Preferências
  // =========================================================================
  const fullHouseholdRestrictions: StrictMedicalRestrictionCode[] = [];
  const partialHouseholdRestrictions: MedicalRestrictionEntry[] = [];

  const removeEntriesByKeys = (keys: ReadonlySet<string>) => {
    for (const [docId, entry] of Array.from(entries.entries())) {
      if (keys.has(entry.product_type_key.toLowerCase())) {
        entries.delete(docId);
      }
    }
  };

  const applyPartialCoexistenceRegularScaling = (
    keys: ReadonlySet<string>,
    affectedCount: number,
  ) => {
    const regularMembers = Math.max(1, totalHumans - affectedCount);
    const regularShare = regularMembers / totalHumans;
    const effectiveRegular = Math.max(1, effectivePersons * regularShare);
    const sizeMultRegular = Math.max(0.55, Math.min(1.5, 2.0 / effectiveRegular));

    for (const entry of entries.values()) {
      if (entry.member_scope === 'dedicated_member') continue;
      if (!keys.has(entry.product_type_key.toLowerCase())) continue;

      const fullHouseholdDose = roundCleanDose(
        entry.base_dose *
          (effectivePersons / 2.0) *
          entry.dose_multiplier *
          rulerDoseMultiplier(entry.ruler_rating),
        entry.unit,
      );
      entry.member_scope = 'shared_regular';
      entry.affected_members_count = regularMembers;
      entry.dose_override = roundCleanDose(fullHouseholdDose * regularShare, entry.unit);
      const regularReason = `Calibrado para ${regularMembers} de ${totalHumans} moradores (demais membros da casa)`;
      if (!entry.reasons.includes(regularReason)) {
        entry.reasons = [regularReason];
      }
    }
  };

  const addDedicatedMemberItem = (paramsDedicated: {
    key: string;
    restrictionCode: StrictMedicalRestrictionCode;
    affectedCount: number;
    shareDocSuffixIfExists?: boolean;
    rulerRating?: number | null;
    baseDoseOverride?: number;
  }) => {
    const { key, restrictionCode, affectedCount, shareDocSuffixIfExists, rulerRating } =
      paramsDedicated;
    const baseDocId = sanitizeFirestoreDocId(key);
    const needsSuffix = shareDocSuffixIfExists === true && entries.has(baseDocId);
    const docId = needsSuffix
      ? sanitizeFirestoreDocId(`${key}__member_${restrictionCode}`)
      : baseDocId;

    const label = RESTRICTION_LABELS[restrictionCode];
    const reason = `Dedicado para ${affectedCount} de ${totalHumans} moradores · restrição médica ${label}`;

    const created = upsertCandidate({
      key,
      docId,
      priorityRank: 99,
      priorityTier: 'profile_priority',
      pofBlock: 'coexistencia_medica',
      rulerRating: rulerRating ?? null,
      reason,
      memberScope: 'dedicated_member',
      affectedMembersCount: affectedCount,
      strictTags: [restrictionCode],
      protectedFromTrim: true,
      baseDoseOverride: paramsDedicated.baseDoseOverride,
    });

    if (created) {
      const affectedShare = affectedCount / totalHumans;
      const effectiveAffected = Math.max(0.65, effectivePersons * affectedShare);
      const sizeMultAffected = Math.max(0.65, Math.min(1.65, 2.0 / effectiveAffected));
      const fullHouseholdDose = roundCleanDose(
        created.base_dose * (effectivePersons / 2.0) * rulerDoseMultiplier(created.ruler_rating),
        created.unit,
      );

      created.member_scope = 'dedicated_member';
      created.affected_members_count = affectedCount;
      created.strict_medical_tags.add(restrictionCode);
      created.dose_override = roundCleanDose(fullHouseholdDose * affectedShare, created.unit);
      created.reasons = [reason];
    }
  };

  for (const med of medicalRestrictions) {
    const affectedCount = clampInt(med.affectedCount, 0, totalHumans);
    if (affectedCount <= 0) continue;
    const isFullHousehold = affectedCount >= totalHumans;

    if (isFullHousehold) {
      fullHouseholdRestrictions.push(med.code);
    } else {
      partialHouseholdRestrictions.push({ code: med.code, affectedCount });
    }

    if (med.code === 'strict_celiac_gluten') {
      if (isFullHousehold) {
        const hadPasta = entries.has(sanitizeFirestoreDocId('massas__macarrao_com_ovos'));
        removeEntriesByKeys(GLUTEN_CONTAINING_KEYS);
        const fullReason = 'Substituição integral · restrição médica Sem Glúten (100% da casa)';
        for (const safeKey of [
          'paes__pao_de_forma_sem_gluten',
          'biscoitos_e_snacks__biscoito_de_arroz',
          'farinhas_e_massas_secas__tapioca',
        ]) {
          upsertCandidate({
            key: safeKey,
            priorityRank: 98,
            priorityTier: 'profile_priority',
            pofBlock: 'restricao_medica_integral',
            reason: fullReason,
            strictTags: ['strict_celiac_gluten'],
            protectedFromTrim: true,
          });
        }
        if (hadPasta || kitchenUsage !== 'Uso pouco / mais delivery e prontos') {
          upsertCandidate({
            key: 'massas__macarrao_sem_gluten',
            priorityRank: 95,
            priorityTier: 'profile_priority',
            pofBlock: 'restricao_medica_integral',
            reason: fullReason,
            strictTags: ['strict_celiac_gluten'],
            protectedFromTrim: true,
          });
        }
        // Carimba Hard Block nos demais grãos/padaria/snacks da casa
        for (const entry of entries.values()) {
          if (
            entry.categoria_macro === 'Padaria e café da manhã' ||
            entry.product_type_key.startsWith('biscoitos_e_snacks__') ||
            entry.product_type_key.startsWith('massas__') ||
            entry.product_type_key.startsWith('farinhas_e_massas_secas__')
          ) {
            entry.strict_medical_tags.add('strict_celiac_gluten');
          }
        }
      } else {
        // Caso B — Coexistência Inteligente: mantém regulares calibrados para (totalHumans - affectedCount)
        applyPartialCoexistenceRegularScaling(GLUTEN_CONTAINING_KEYS, affectedCount);
        const hadPasta = entries.has(sanitizeFirestoreDocId('massas__macarrao_com_ovos'));
        addDedicatedMemberItem({
          key: 'paes__pao_de_forma_sem_gluten',
          restrictionCode: 'strict_celiac_gluten',
          affectedCount,
        });
        addDedicatedMemberItem({
          key: 'biscoitos_e_snacks__biscoito_de_arroz',
          restrictionCode: 'strict_celiac_gluten',
          affectedCount,
        });
        addDedicatedMemberItem({
          key: 'farinhas_e_massas_secas__tapioca',
          restrictionCode: 'strict_celiac_gluten',
          affectedCount,
        });
        if (hadPasta) {
          addDedicatedMemberItem({
            key: 'massas__macarrao_sem_gluten',
            restrictionCode: 'strict_celiac_gluten',
            affectedCount,
          });
        }
      }
    } else if (med.code === 'strict_diabetic') {
      if (isFullHousehold) {
        removeEntriesByKeys(HIGH_SUGAR_FORBIDDEN_FOR_DIABETIC);
        upsertCandidate({
          key: 'acucares_e_adocantes__adocante',
          priorityRank: 98,
          priorityTier: 'profile_priority',
          pofBlock: 'restricao_medica_integral',
          reason: 'Substituição integral · restrição médica Diabético (100% da casa)',
          strictTags: ['strict_diabetic'],
          protectedFromTrim: true,
        });
        for (const entry of entries.values()) {
          if (SUGAR_CONTROLLED_KEYS.has(entry.product_type_key.toLowerCase())) {
            entry.strict_medical_tags.add('strict_diabetic');
          }
        }
      } else {
        applyPartialCoexistenceRegularScaling(
          new Set([...HIGH_SUGAR_FORBIDDEN_FOR_DIABETIC, ...SUGAR_CONTROLLED_KEYS]),
          affectedCount,
        );
        addDedicatedMemberItem({
          key: 'acucares_e_adocantes__adocante',
          restrictionCode: 'strict_diabetic',
          affectedCount,
        });
        if (ratings.soda && ratings.soda >= 1) {
          addDedicatedMemberItem({
            key: 'refrigerantes__refrigerante',
            restrictionCode: 'strict_diabetic',
            affectedCount,
            shareDocSuffixIfExists: true,
            rulerRating: ratings.soda,
          });
        }
        if (ratings.sweets && ratings.sweets >= 1) {
          addDedicatedMemberItem({
            key: 'chocolates_e_doces__chocolate',
            restrictionCode: 'strict_diabetic',
            affectedCount,
            shareDocSuffixIfExists: true,
            rulerRating: ratings.sweets,
          });
        }
      }
    } else if (med.code === 'strict_lactose_allergy') {
      if (isFullHousehold) {
        removeEntriesByKeys(
          new Set([
            'leites__leite_integral',
            'leites__leite_desnatado',
            'laticinios_uht__leite_condensado',
            'laticinios__leite_fermentado',
          ]),
        );
        upsertCandidate({
          key: 'bebidas_vegetais__bebida_vegetal',
          priorityRank: 98,
          priorityTier: 'profile_priority',
          pofBlock: 'restricao_medica_integral',
          reason: 'Substituição integral · restrição médica Sem Lactose / APLV (100% da casa)',
          strictTags: ['strict_lactose_allergy'],
          protectedFromTrim: true,
        });
        for (const entry of entries.values()) {
          if (DAIRY_LACTOSE_KEYS.has(entry.product_type_key.toLowerCase())) {
            entry.strict_medical_tags.add('strict_lactose_allergy');
          }
        }
      } else {
        applyPartialCoexistenceRegularScaling(DAIRY_LACTOSE_KEYS, affectedCount);
        addDedicatedMemberItem({
          key: 'bebidas_vegetais__bebida_vegetal',
          restrictionCode: 'strict_lactose_allergy',
          affectedCount,
        });
        if (entries.has(sanitizeFirestoreDocId('iogurtes__iogurte'))) {
          addDedicatedMemberItem({
            key: 'iogurtes__iogurte',
            restrictionCode: 'strict_lactose_allergy',
            affectedCount,
            shareDocSuffixIfExists: true,
          });
        }
      }
    } else if (
      med.code === 'strict_vegan' ||
      med.code === 'strict_vegetarian' ||
      med.code === 'strict_vegan_vegetarian'
    ) {
      const hasExplicitVeganLabel = (profile.summary.dietary_rules ?? []).some((r) => {
        const lower = r.toLowerCase();
        return lower.includes('vegan') && !lower.includes('vegetar');
      });
      const isStrictVegan =
        med.code === 'strict_vegan' ||
        (med.code === 'strict_vegan_vegetarian' && hasExplicitVeganLabel);

      if (isFullHousehold) {
        if (isStrictVegan) {
          // Dieta estritamente Vegana: remove carnes, frios, ovos, laticínios, massas com ovos, mel e gelatina
          removeEntriesByKeys(ANIMAL_NON_VEGAN_KEYS);
          const fullReason = 'Substituição integral · dieta Vegana 100% vegetal (100% da casa)';
          for (const plantKey of [
            'plant_based__proteina_vegetal_congelada',
            'frios_embutidos_e_pates__homus',
            'bebidas_vegetais__bebida_vegetal',
            'graos_e_cereais__grao_de_bico',
          ]) {
            upsertCandidate({
              key: plantKey,
              priorityRank: 96,
              priorityTier: 'profile_priority',
              pofBlock: 'restricao_medica_integral',
              reason: fullReason,
              strictTags: [med.code],
              protectedFromTrim: true,
            });
          }
        } else {
          // Dieta Vegetariana (ou código legado misto sem flag Vegana): remove carnes/peixes/embutidos/gelatina, preserva ovos e laticínios
          removeEntriesByKeys(new Set([...ANIMAL_MEAT_KEYS, 'sobremesas_em_po__gelatina']));
          const fullReason =
            med.code === 'strict_vegetarian'
              ? 'Substituição integral · dieta Vegetariana sem carnes (100% da casa)'
              : 'Substituição integral · dieta Vegetariana/Vegana (100% da casa)';
          const vegPlantKeys =
            med.code === 'strict_vegan_vegetarian'
              ? [
                  'plant_based__proteina_vegetal_congelada',
                  'frios_embutidos_e_pates__homus',
                  'bebidas_vegetais__bebida_vegetal',
                ]
              : [
                  'plant_based__proteina_vegetal_congelada',
                  'frios_embutidos_e_pates__homus',
                  'graos_e_cereais__grao_de_bico',
                ];
          for (const plantKey of vegPlantKeys) {
            upsertCandidate({
              key: plantKey,
              priorityRank: 96,
              priorityTier: 'profile_priority',
              pofBlock: 'restricao_medica_integral',
              reason: fullReason,
              strictTags: [med.code],
              protectedFromTrim: true,
            });
          }
        }
      } else {
        applyPartialCoexistenceRegularScaling(
          isStrictVegan ? ANIMAL_NON_VEGAN_KEYS : ANIMAL_MEAT_KEYS,
          affectedCount,
        );
        addDedicatedMemberItem({
          key: 'plant_based__proteina_vegetal_congelada',
          restrictionCode: med.code,
          affectedCount,
        });
        addDedicatedMemberItem({
          key: 'frios_embutidos_e_pates__homus',
          restrictionCode: med.code,
          affectedCount,
        });
        if (isStrictVegan) {
          addDedicatedMemberItem({
            key: 'bebidas_vegetais__bebida_vegetal',
            restrictionCode: med.code,
            affectedCount,
          });
        }
      }
    }
  }

  // =========================================================================
  // 7. Preferências de Estilo de Vida (`DIETARY_PREFERENCE` — Soft Priority)
  // =========================================================================
  const hasFullCeliac = fullHouseholdRestrictions.includes('strict_celiac_gluten');
  const hasPartialDiabetic = partialHouseholdRestrictions.some((r) => r.code === 'strict_diabetic');
  const hasFullDiabetic = fullHouseholdRestrictions.includes('strict_diabetic');

  for (const pref of lifestylePrefs) {
    if (pref === 'pref_whole_grain') {
      // Soft swap arroz branco -> arroz integral e pão tradicional -> pão integral (se não celíaco 100%)
      const whiteRiceId = sanitizeFirestoreDocId('graos_e_cereais__arroz_branco');
      if (entries.has(whiteRiceId) && entries.get(whiteRiceId)!.member_scope === 'full_household') {
        entries.delete(whiteRiceId);
        upsertCandidate({
          key: 'graos_e_cereais__arroz_integral',
          priorityRank: 84,
          priorityTier: 'profile_priority',
          pofBlock: 'preferencia_integral',
          reason: `Adaptado para preferência de estilo de vida ${PREFERENCE_LABELS.pref_whole_grain}`,
          prefTags: ['pref_whole_grain'],
          protectedFromTrim: true,
        });
      }

      const whiteBreadId = sanitizeFirestoreDocId('paes__pao_de_forma_tradicional');
      if (
        !hasFullCeliac &&
        entries.has(whiteBreadId) &&
        entries.get(whiteBreadId)!.member_scope === 'full_household'
      ) {
        entries.delete(whiteBreadId);
        upsertCandidate({
          key: 'paes__pao_de_forma_integral',
          priorityRank: 84,
          priorityTier: 'profile_priority',
          pofBlock: 'preferencia_integral',
          reason: `Adaptado para preferência de estilo de vida ${PREFERENCE_LABELS.pref_whole_grain}`,
          prefTags: ['pref_whole_grain'],
          protectedFromTrim: true,
        });
      }

      for (const extraKey of ['matinais__aveia', 'matinais__granola']) {
        upsertCandidate({
          key: extraKey,
          priorityRank: 82,
          priorityTier: 'profile_priority',
          pofBlock: 'preferencia_integral',
          reason: `Priorizado pela preferência ${PREFERENCE_LABELS.pref_whole_grain}`,
          prefTags: ['pref_whole_grain'],
        });
      }

      for (const entry of entries.values()) {
        if (WHOLE_GRAIN_PREFERENCE_TAG_KEYS.has(entry.product_type_key.toLowerCase())) {
          entry.dietary_preference_tags.add('pref_whole_grain');
        }
      }
    } else if (pref === 'pref_sugar_free') {
      const sugarId = sanitizeFirestoreDocId('acucares_e_adocantes__acucar');
      if (!hasFullDiabetic && !hasPartialDiabetic && entries.has(sugarId)) {
        entries.delete(sugarId);
        upsertCandidate({
          key: 'acucares_e_adocantes__adocante',
          priorityRank: 82,
          priorityTier: 'profile_priority',
          pofBlock: 'preferencia_zero_acucar',
          reason: `Adaptado para preferência ${PREFERENCE_LABELS.pref_sugar_free} (sem bloqueio médico)`,
          prefTags: ['pref_sugar_free'],
          protectedFromTrim: true,
        });
      }
      for (const entry of entries.values()) {
        if (
          SUGAR_CONTROLLED_KEYS.has(entry.product_type_key.toLowerCase()) ||
          entry.product_type_key === 'biscoitos_e_snacks__biscoito_doce' ||
          entry.product_type_key === 'biscoitos_e_snacks__cookie'
        ) {
          entry.dietary_preference_tags.add('pref_sugar_free');
        }
      }
    } else if (pref === 'pref_lactose_reduced') {
      for (const entry of entries.values()) {
        if (DAIRY_LACTOSE_KEYS.has(entry.product_type_key.toLowerCase())) {
          entry.dietary_preference_tags.add('pref_lactose_reduced');
        }
      }
    } else if (pref === 'pref_organic') {
      for (const entry of entries.values()) {
        if (ORGANIC_PREFERRED_KEYS.has(entry.product_type_key.toLowerCase())) {
          entry.dietary_preference_tags.add('pref_organic');
        }
      }
    }
  }

  // =========================================================================
  // 8. Finalização de Doses, Ciclos e Seleção por Cotas Elásticas dos 6 Cômodos
  // =========================================================================
  const finalizedByRoom = new Map<HomeStorageLocation, CanonicalBasalCartResponseItem[]>();
  for (const room of OFFICIAL_STORAGE_LOCATIONS) {
    if (isOfficialRoom(room)) {
      finalizedByRoom.set(room, []);
    }
  }

  const sizeMultiplierHouse = Math.max(0.55, Math.min(1.5, 2.0 / effectivePersons));

  const rankedEntries = Array.from(entries.values()).sort((a, b) => {
    if (a.protected_from_quota_trim !== b.protected_from_quota_trim) {
      return a.protected_from_quota_trim ? -1 : 1;
    }
    if (b.priority_rank !== a.priority_rank) return b.priority_rank - a.priority_rank;
    return a.docId.localeCompare(b.docId);
  });

  const selectedEntries: DraftBasalEntry[] = [];
  const baseRegularQuotas: Record<HomeStorageLocation, number> = { ...elasticQuotas };
  const regularRoomCounts = new Map<HomeStorageLocation, number>();
  const totalRoomCounts = new Map<HomeStorageLocation, number>();
  const seenFunctionalFamilyByScope = new Set<string>();

  for (const entry of rankedEntries) {
    // 1) Limiar mínimo de relevância: impede enchimento de cômodo com itens de baixa afinidade
    if (!entry.protected_from_quota_trim && entry.priority_rank < MIN_BASAL_RELEVANCE_SCORE) {
      continue;
    }

    // 2) Deduplicação por família funcional dentro do mesmo escopo (ex.: máx. 1 iogurte regular)
    const activeTaxNode = taxonomyByKey.get(entry.product_type_key.toLowerCase());
    const family = resolveFunctionalFamilyForNode(entry.product_type_key, activeTaxNode);
    if (family) {
      const scopeBucket =
        entry.member_scope === 'dedicated_member'
          ? `dedicated:${Array.from(entry.strict_medical_tags).sort().join(',')}`
          : 'regular';
      const familyScopeKey = `${scopeBucket}::${family}`;
      if (seenFunctionalFamilyByScope.has(familyScopeKey)) {
        continue;
      }
      seenFunctionalFamilyByScope.add(familyScopeKey);
    }

    const room = entry.onde_guardamos_efetivo;
    const isDedicatedSlot = entry.member_scope === 'dedicated_member';
    const currentRegularCount = regularRoomCounts.get(room) ?? 0;
    const regularQuota = baseRegularQuotas[room] ?? 8;

    // 3) Itens `dedicated_member` entram em slot aditivo (não consomem a cota regular dos demais moradores)
    if (!isDedicatedSlot && !entry.protected_from_quota_trim && currentRegularCount >= regularQuota) {
      continue;
    }

    if (!isDedicatedSlot) {
      regularRoomCounts.set(room, currentRegularCount + 1);
    }
    const nextTotal = (totalRoomCounts.get(room) ?? 0) + 1;
    totalRoomCounts.set(room, nextTotal);
    if (nextTotal > (elasticQuotas[room] ?? regularQuota)) {
      elasticQuotas[room] = nextTotal;
    }
    selectedEntries.push(entry);
  }

  const basalCartItems: CanonicalBasalCartResponseItem[] = [];
  const normalizedBasalItems: BasalCartItemNormalized[] = [];
  let dedicatedMemberItemsCount = 0;
  let sharedRegularItemsCount = 0;

  for (const entry of selectedEntries) {
    const keyLower = entry.product_type_key.toLowerCase();

    // Dose calibrada (respeita override de coexistência e multiplicador de leite 1.5x infantil)
    const dose =
      typeof entry.dose_override === 'number'
        ? entry.dose_override
        : entry.pof_block === 'pets_core' || entry.pof_block === 'bebes_core'
          ? roundCleanDose(entry.base_dose, entry.unit)
          : roundCleanDose(
              entry.base_dose *
                Math.max(0.75, effectivePersons / 2.0) *
                entry.dose_multiplier *
                rulerDoseMultiplier(entry.ruler_rating),
              entry.unit,
            );

    // Ciclo físico universal acoplado à dose: dias = (basal_dose * typical_net_quantity_base) / R_0
    let cycleDays: number;
    if (typeof entry.cycle_override_days === 'number') {
      cycleDays = entry.cycle_override_days;
    } else {
      const liveNode = taxonomyByKey.get(keyLower);
      const physicalSpec = inferPhysicalTaxonomySpecForNode({
        product_type_key: entry.product_type_key,
        produto_generico: entry.produto_generico,
        product_type_label: entry.product_type_label,
        categoria_macro: entry.categoria_macro,
        subcategoria: entry.subcategoria,
        onde_guardamos_efetivo: entry.onde_guardamos_efetivo,
        per_capita_daily_consumption: liveNode?.per_capita_daily_consumption ?? null,
        consumption_base_unit: liveNode?.consumption_base_unit ?? null,
        brand_sensitivity: liveNode?.brand_sensitivity ?? null,
        culinary_form_class: liveNode?.culinary_form_class ?? null,
        dimensional_profile: liveNode?.dimensional_profile ?? null,
        basal_config: liveNode?.basal_config ?? null,
      });
      cycleDays = computePhysicalHouseholdBasalCycle({
        spec: physicalSpec,
        composition: comp,
        kitchenUsage,
        rulerRatings: ratings,
        itemRulerRating: entry.ruler_rating,
        memberScope: entry.member_scope,
        affectedMembersCount: entry.affected_members_count,
        basalDose: dose,
      }).estimatedCycleDays;
    }

    const prefTags = Array.from(entry.dietary_preference_tags);
    const strictTags = Array.from(entry.strict_medical_tags);

    let justificativa = entry.reasons[0] ?? 'Selecionado para o perfil da casa (Basal V6)';
    if (
      entry.member_scope === 'full_household' &&
      prefTags.length > 0 &&
      !justificativa.toLowerCase().includes('preferência')
    ) {
      const prefText = prefTags.map((p) => PREFERENCE_LABELS[p]).join(', ');
      justificativa = `${justificativa} · preferência ${prefText}`;
    }

    if (entry.member_scope === 'dedicated_member') dedicatedMemberItemsCount += 1;
    if (entry.member_scope === 'shared_regular') sharedRegularItemsCount += 1;

    const responseItem: CanonicalBasalCartResponseItem = {
      doc_id: entry.docId,
      product_type_key: entry.product_type_key,
      produto_generico: entry.produto_generico,
      product_type_label: entry.product_type_label,
      categoria_macro: entry.categoria_macro,
      subcategoria: entry.subcategoria,
      onde_guardamos_efetivo: entry.onde_guardamos_efetivo,
      dose,
      unit: entry.unit,
      estimated_cycle_days: cycleDays,
      basal_cycle_days: cycleDays,
      dietary_preference_tags: prefTags,
      strict_medical_tags: strictTags,
      member_scope: entry.member_scope,
      affected_members_count: entry.affected_members_count,
      total_household_humans: totalHumans,
      priority_tier: entry.priority_tier,
      pof_block: entry.pof_block,
      justificativa_perfil: justificativa,
      brand_price_preference: profile.summary.brand_price_preference ?? null,
      final_score: entry.priority_rank,
      ruler_rating: entry.ruler_rating,
    };

    basalCartItems.push(responseItem);
    finalizedByRoom.get(entry.onde_guardamos_efetivo)?.push(responseItem);

    normalizedBasalItems.push({
      product_type_key: entry.product_type_key,
      produto_generico: entry.produto_generico,
      product_type_label: entry.product_type_label,
      categoria_macro: entry.categoria_macro,
      subcategoria: entry.subcategoria,
      onde_guardamos_efetivo: entry.onde_guardamos_efetivo,
      adjusted_cycle_days: cycleDays,
      has_explicit_cycle_days: true,
      dose,
      unit: entry.unit,
      final_score: entry.priority_rank,
      ruler_rating: entry.ruler_rating,
      explicitly_blocked: false,
      selected_sku: null,
      dietary_preference_tags: prefTags,
      strict_medical_tags: strictTags,
      member_scope: entry.member_scope,
      affected_members_count: entry.affected_members_count,
      total_household_humans: totalHumans,
      justificativa_perfil: justificativa,
      pof_block: entry.pof_block,
      priority_tier: entry.priority_tier,
      metric_doc_id: entry.docId,
    });
  }

  return {
    onboarding_version: profile.summary.onboarding_version || 'v6',
    household_archetype: archetype,
    total_humans: totalHumans,
    effective_persons: Number(effectivePersons.toFixed(2)),
    house_trip_horizon_days: houseTripHorizonDays,
    elastic_quotas: elasticQuotas,
    lifestyle_preferences: lifestylePrefs,
    medical_restrictions: medicalRestrictions,
    brand_price_preference: profile.summary.brand_price_preference ?? null,
    zero_blocked_dimensions: profile.summary.zero_blocked_dimensions,
    basal_cart_items: basalCartItems,
    normalized_basal_items: normalizedBasalItems,
    coexistence_summary: {
      has_partial_medical_coexistence: partialHouseholdRestrictions.length > 0,
      full_household_restrictions: fullHouseholdRestrictions,
      partial_household_restrictions: partialHouseholdRestrictions,
      dedicated_member_items_count: dedicatedMemberItemsCount,
      shared_regular_items_count: sharedRegularItemsCount,
    },
  };
}
