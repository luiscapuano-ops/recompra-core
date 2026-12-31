import { evaluateBiologicalShelfLifeCap } from './repurchase.ts';
import type { DimensionalUnit, PriceBasis } from '../services/taxonomyCommercialEnricher.ts';

export const CONSUMPTION_BASE_UNITS = ['kg', 'l', 'un'] as const;
export type ConsumptionBaseUnit = (typeof CONSUMPTION_BASE_UNITS)[number];

export const BRAND_SENSITIVITY_VALUES = ['high', 'medium', 'low'] as const;
export type BrandSensitivity = (typeof BRAND_SENSITIVITY_VALUES)[number];

export const CULINARY_FORM_CLASSES = [
  'fresh_in_natura',
  'liquid_rtd',
  'dry_powder_granule',
  'paste_creamy',
  'solid_cut_sliced',
  'frozen_prepared',
  'capsule_pod',
  'non_food',
] as const;
export type CulinaryFormClass = (typeof CULINARY_FORM_CLASSES)[number];

export type PhysicalConsumerScope =
  | 'general_household'
  | 'single_consumer'
  | 'adults_only'
  | 'children_only'
  | 'babies_only'
  | 'adult_women_only'
  | 'dogs_only'
  | 'cats_only'
  | 'pets_all';

export const PHYSICAL_MIN_CYCLE_DAYS = 3;
export const PHYSICAL_FRESH_PERISHABLE_MAX_CYCLE_DAYS = 21;
export const PHYSICAL_GENERAL_MAX_CYCLE_DAYS = 180;

/** Amortecimento sublinear para itens compartilhados de limpeza da casa e lavanderia */
export const HOUSEHOLD_CLEANING_SUBLINEAR_SLOPE = 0.55;

export interface PhysicalTaxonomyNodeInput {
  product_type_key?: string | null;
  produto_generico?: string | null;
  product_type_label?: string | null;
  categoria_macro?: string | null;
  subcategoria?: string | null;
  onde_guardamos_efetivo?: string | null;
  per_capita_daily_consumption?: number | null;
  consumption_base_unit?: ConsumptionBaseUnit | string | null;
  consumer_scope?: PhysicalConsumerScope | string | null;
  brand_sensitivity?: BrandSensitivity | string | null;
  culinary_form_class?: CulinaryFormClass | string | null;
  dimensional_profile?: {
    price_basis?: PriceBasis | string | null;
    unit?: DimensionalUnit | string | null;
    typical_unit_weight_kg?: number | null;
    typical_net_quantity_base?: number | null;
    base_unit?: ConsumptionBaseUnit | string | null;
  } | null;
  basal_config?: {
    enabled?: boolean;
    ruler_dimension?: string | null;
    min_rating?: number | null;
    default_dose?: number | null;
    default_unit?: string | null;
  } | null;
}

export interface PhysicalTaxonomySpec {
  product_type_key: string;
  base_unit: ConsumptionBaseUnit;
  typical_net_quantity_base: number;
  expected_price_basis: PriceBasis;
  dimensional_unit: DimensionalUnit;
  typical_unit_weight_kg?: number;
  per_capita_daily_consumption: number;
  consumption_base_unit: ConsumptionBaseUnit;
  brand_sensitivity: BrandSensitivity;
  culinary_form_class: CulinaryFormClass;
  consumer_scope: PhysicalConsumerScope;
  is_household_cleaning_sublinear: boolean;
  is_culinary_kitchen_modulated: boolean;
  ruler_dimension: string;
  min_cycle_days: number;
  max_cycle_days: number;
  is_fresh_non_freezable_perishable: boolean;
  default_basal_days_2p: number;
}

export interface HouseholdCompositionForPhysicalCycle {
  adultMen?: number;
  adultWomen?: number;
  adultsTotal?: number;
  children?: number;
  babies?: number;
  dogs?: number;
  cats?: number;
}

export interface HouseholdRulerRatingsForPhysicalCycle {
  breakfast?: number | null;
  homeOffice?: number | null;
  fitness?: number | null;
  sweets?: number | null;
  coffee?: number | null;
  water?: number | null;
  soda?: number | null;
  juice?: number | null;
  beer?: number | null;
  wine?: number | null;
}

export interface PhysicalCycleComputationParams {
  spec: PhysicalTaxonomySpec;
  composition?: HouseholdCompositionForPhysicalCycle | null;
  kitchenUsage?: string | null;
  rulerRatings?: HouseholdRulerRatingsForPhysicalCycle | null;
  itemRulerRating?: number | null;
  memberScope?: 'full_household' | 'shared_regular' | 'dedicated_member' | null;
  affectedMembersCount?: number | null;
  packSizeOverrideBase?: number | null;
  /** Dose comprada por viagem (ex.: 2 caixas = 2 * typical_net_quantity_base). Default 1. */
  basalDose?: number | null;
}

export interface PhysicalCycleComputationResult {
  estimatedCycleDays: number;
  rawUnclampedCycleDays: number;
  typicalPackSizeBase: number;
  effectiveStockQuantityBase: number;
  basalDose: number;
  baseUnit: ConsumptionBaseUnit;
  perCapitaDailyConsumption: number;
  effectiveConsumers: number;
  routineFactor: number;
  dailyHouseholdConsumption: number;
  minCycleDays: number;
  maxCycleDays: number;
  shelfLifeCappedAt21d: boolean;
}

function foldAscii(raw?: string | null): string {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function roundClean(num: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(num * factor) / factor;
}

export function sanitizeConsumptionBaseUnit(raw: unknown): ConsumptionBaseUnit | undefined {
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === 'kg') return 'kg';
  if (norm === 'l' || norm === 'lt') return 'l';
  if (norm === 'un' || norm === 'und' || norm === 'unidade') return 'un';
  return undefined;
}

export function sanitizePerCapitaDailyConsumption(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : Number(String(raw).replace(',', '.').trim());
  if (!Number.isFinite(num) || num <= 0 || num > 100) return undefined;
  return roundClean(num, 5);
}

export function sanitizeTypicalNetQuantityBase(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : Number(String(raw).replace(',', '.').trim());
  if (!Number.isFinite(num) || num <= 0 || num > 500) return undefined;
  return roundClean(num, 4);
}

export function sanitizeBrandSensitivity(raw: unknown): BrandSensitivity | undefined {
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === 'high' || norm === 'medium' || norm === 'low') return norm;
  return undefined;
}

export function sanitizeCulinaryFormClass(raw: unknown): CulinaryFormClass | undefined {
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  if ((CULINARY_FORM_CLASSES as ReadonlyArray<string>).includes(norm)) {
    return norm as CulinaryFormClass;
  }
  return undefined;
}

export function toDimensionalUnit(baseUnit: ConsumptionBaseUnit): DimensionalUnit {
  if (baseUnit === 'l') return 'L';
  if (baseUnit === 'kg') return 'kg';
  return 'un';
}

export function toConsumptionBaseUnitFromDimensional(
  unit?: string | null,
  hasWeightKg = false,
): ConsumptionBaseUnit {
  const norm = (unit ?? '').trim().toLowerCase();
  if (norm === 'l' || norm === 'lt') return 'l';
  if (norm === 'kg') return 'kg';
  if (hasWeightKg) return 'kg';
  return 'un';
}

function sanitizeConsumerScope(raw: unknown): PhysicalConsumerScope | undefined {
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  if (
    norm === 'general_household' ||
    norm === 'single_consumer' ||
    norm === 'adults_only' ||
    norm === 'children_only' ||
    norm === 'babies_only' ||
    norm === 'adult_women_only' ||
    norm === 'dogs_only' ||
    norm === 'cats_only' ||
    norm === 'pets_all'
  ) {
    return norm;
  }
  return undefined;
}

function inferConsumerScope(
  key: string,
  macro: string,
  combined: string,
  rulerDimension: string,
): PhysicalConsumerScope {
  if (rulerDimension === 'dogs' || /\b(cao|caes|cachorro|tapete higienico|racao caes)\b/.test(combined)) {
    return 'dogs_only';
  }
  if (rulerDimension === 'cats' || /\b(gato|gatos|felino|areia sanitaria|racao gatos)\b/.test(combined)) {
    return 'cats_only';
  }
  if (macro.includes('pet')) {
    return 'pets_all';
  }
  if (
    rulerDimension === 'babies' ||
    key.startsWith('cuidados_bebe__') ||
    /\b(fralda|lenco umedecido|formula infantil|papinha|bebe)\b/.test(combined)
  ) {
    return 'babies_only';
  }
  if (
    rulerDimension === 'adult_women' ||
    /\b(absorvente|protetor diario|tampao)\b/.test(combined)
  ) {
    return 'adult_women_only';
  }
  if (
    rulerDimension === 'children' ||
    key === 'paes__bisnaguinha' ||
    key === 'laticinios__leite_fermentado'
  ) {
    return 'children_only';
  }
  if (
    rulerDimension === 'fitness' ||
    /\b(whey|creatina|suplemento|barra de proteina|bebida proteica|pre treino|colageno|vitamina|barbear|lamina|pos barba|espuma de barbear|tintura|coloracao|hidratante facial|protetor solar facial|serum|maquiagem|esmalte|acetona|demaquilante|agua micelar|cera capilar|gel capilar|pomada capilar|adocante)\b/.test(
      combined,
    )
  ) {
    return 'single_consumer';
  }
  if (
    rulerDimension === 'beer' ||
    rulerDimension === 'wine' ||
    rulerDimension === 'coffee' ||
    key.startsWith('cervejas__') ||
    key.startsWith('vinhos_e_espumantes__') ||
    key.startsWith('destilados_e_drinks__') ||
    /\b(cerveja|vinho|espumante|prosecco|destilado|whisky|vodka|gin|cachaca|licor|bebida mista|energetico|cafe)\b/.test(
      combined,
    )
  ) {
    return 'adults_only';
  }
  return 'general_household';
}

function inferIsHouseholdCleaningSublinear(key: string, macro: string, combined: string): boolean {
  if (macro.includes('limpeza') || macro.includes('lavanderia')) return true;
  if (macro.includes('casa') && macro.includes('utilidad')) return true;
  if (
    /^(?:limpeza_|lavanderia__|lava_loucas__|alvejantes_|limpadores_multiuso__|descarte__|utensilios_limpeza__|papeis_domesticos__)/.test(
      key,
    )
  ) {
    return true;
  }
  return /\b(detergente|sabao em po|lava roupas|amaciante|agua sanitaria|desinfetante|alvejante|multiuso|saco de lixo|papel toalha|guardanapo|esponja|pano de limpeza|lustra moveis|limpa vidros)\b/.test(
    combined,
  );
}

function inferIsCulinaryKitchenModulated(
  key: string,
  macro: string,
  sub: string,
  combined: string,
): boolean {
  if (
    macro.includes('limpeza') ||
    macro.includes('higiene') ||
    macro.includes('pet') ||
    macro.includes('casa') ||
    macro.includes('bebida')
  ) {
    return false;
  }
  if (macro.includes('carnes') || macro.includes('pescado')) return true;
  if (sub.includes('legume') || sub.includes('verdura') || sub.includes('folhoso') || sub.includes('ovos')) {
    return true;
  }
  return /\b(azeite|oleo|vinagre|sal|tempero|condimento|pimenta|oregano|alho|cebola|arroz|feijao|lentilha|grao de bico|macarrao|massa|farinha|farofa|amido|fermento|molho de tomate|passata|extrato de tomate|molho de soja|shoyu|molho ingles|molho pesto|manteiga|creme de leite|leite condensado|caldo|coco ralado|bacon|linguica)\b/.test(
    `${key.replace(/__/g, ' ').replace(/_/g, ' ')} ${combined}`,
  );
}

function inferRulerDimensionForNode(
  key: string,
  macro: string,
  combined: string,
  explicitDimension?: string | null,
): string {
  if (explicitDimension && explicitDimension !== 'none') {
    return explicitDimension;
  }
  if (key.startsWith('cervejas__') || /\bcerveja\b/.test(combined)) return 'beer';
  if (key.startsWith('vinhos_e_espumantes__') || /\b(vinho|espumante|prosecco)\b/.test(combined)) {
    return 'wine';
  }
  if (/\b(cafe)\b/.test(combined)) return 'coffee';
  if (key.startsWith('aguas__agua_mineral') || /\bagua mineral\b/.test(combined)) return 'water';
  if (key.startsWith('refrigerantes__') || /\brefrigerante\b/.test(combined)) return 'soda';
  if (key.startsWith('sucos__') || /\b(suco|nectar)\b/.test(combined)) return 'juice';
  if (/\b(bebida proteica|whey|creatina|isotonico|suplemento)\b/.test(combined)) return 'fitness';
  if (
    key.startsWith('chocolates_e_doces__') ||
    key.startsWith('sorvetes_e_sobremesas__') ||
    key.startsWith('sobremesas_em_po__') ||
    /\b(chocolate|sorvete|sobremesa|bombom|marshmallow|bala|doce)\b/.test(combined)
  ) {
    return 'sweets';
  }
  if (
    macro.includes('padaria') ||
    /\b(pao|granola|aveia|cereal matinal|geleia|torrada|requeijao)\b/.test(combined)
  ) {
    return 'breakfast';
  }
  return 'none';
}

interface ConceptualFamilyPhysicalDefaults {
  base_unit: ConsumptionBaseUnit;
  typical_net_quantity_base: number;
  expected_price_basis: PriceBasis;
  per_capita_daily_consumption: number;
  brand_sensitivity: BrandSensitivity;
  culinary_form_class: CulinaryFormClass;
}

/**
 * Tabela conceitual de famílias físicas de produto (100% geral por natureza física e culinária,
 * sem marcas, GTINs ou hardcoding por usuário).
 * Taxas per capita representam o consumo diário médio de 1 consumidor equivalente na unidade base.
 */
function inferFamilyPhysicalDefaults(
  key: string,
  macro: string,
  sub: string,
  generic: string,
  room: string,
): ConceptualFamilyPhysicalDefaults {
  const combined = `${key.replace(/__/g, ' ').replace(/_/g, ' ')} ${sub} ${generic}`.trim();

  // =========================================================================
  // 1. NÃO-ALIMENTARES: LIMPEZA, CASA, HIGIENE PESSOAL, BEBÊS & PET
  // =========================================================================
  if (macro.includes('pet') || /^(?:alimentos_pet__|higiene_pet__)/.test(key)) {
    if (/\b(areia)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 4.0,
        expected_price_basis: 'PER_WEIGHT',
        per_capita_daily_consumption: 0.25, // 1 gato: ~16d por saco de 4kg
        brand_sensitivity: 'medium',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(tapete higienico)\b/.test(combined)) {
      return {
        base_unit: 'un',
        typical_net_quantity_base: 30,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 1.2, // 1 cão: ~25d por pacote de 30 un
        brand_sensitivity: 'medium',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(petisco|sache|umida)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.3,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.02, // 1 pet: ~15d
        brand_sensitivity: 'high',
        culinary_form_class: 'non_food',
      };
    }
    return {
      base_unit: 'kg',
      typical_net_quantity_base: /\bgato/.test(combined) ? 1.5 : 3.0,
      expected_price_basis: 'PER_WEIGHT',
      per_capita_daily_consumption: /\bgato/.test(combined) ? 0.065 : 0.15, // ~20-23d para 1 pet
      brand_sensitivity: 'high',
      culinary_form_class: 'non_food',
    };
  }

  if (key.startsWith('cuidados_bebe__') || /\b(fralda|lenco umedecido)\b/.test(combined)) {
    if (/\b(lenco umedecido)\b/.test(combined)) {
      return {
        base_unit: 'un',
        typical_net_quantity_base: 48,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 4.8, // 1 bebê: ~10d
        brand_sensitivity: 'high',
        culinary_form_class: 'non_food',
      };
    }
    return {
      base_unit: 'un',
      typical_net_quantity_base: 40,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 4.5, // 1 bebê: ~9d por pacote de 40 fraldas
      brand_sensitivity: 'high',
      culinary_form_class: 'non_food',
    };
  }

  if (macro.includes('higiene') || macro.includes('beleza')) {
    if (/\b(papel higienico)\b/.test(combined)) {
      return {
        base_unit: 'un',
        typical_net_quantity_base: 12,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.43, // 1p = 28d, 2p = 14d, 4p = 8d
        brand_sensitivity: 'medium',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(absorvente|protetor diario)\b/.test(combined)) {
      return {
        base_unit: 'un',
        typical_net_quantity_base: 16,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.57, // 1 mulher adulta = 28d
        brand_sensitivity: 'high',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(creme dental|pasta de dente)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.09,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.0015, // 1p = 60d, 2p = 30d, 4p = 18d
        brand_sensitivity: 'high',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(fio dental|escova dental|escova de dente|cotonete|hastes|algodao|aparelho de barbear)\b/.test(combined)) {
      return {
        base_unit: 'un',
        typical_net_quantity_base: 1,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.0167, // 1p = 60d, 2p = 30d
        brand_sensitivity: 'medium',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(enxaguante bucal)\b/.test(combined)) {
      return {
        base_unit: 'l',
        typical_net_quantity_base: 0.5,
        expected_price_basis: 'PER_VOLUME',
        per_capita_daily_consumption: 0.0125, // 1p = 40d, 2p = 20d
        brand_sensitivity: 'high',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(desodorante)\b/.test(combined)) {
      return {
        base_unit: 'l',
        typical_net_quantity_base: 0.15,
        expected_price_basis: 'PER_VOLUME',
        per_capita_daily_consumption: 0.0033, // 1p = 45d, 2p = 23d
        brand_sensitivity: 'high',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(sabonete em barra|sabonete)\b/.test(combined) && !/\bliquido\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.09,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.0045, // 1p = 20d, 2p = 10d
        brand_sensitivity: 'high',
        culinary_form_class: 'non_food',
      };
    }
    // Shampoo, condicionador, sabonete líquido, hidratante, protetor solar
    return {
      base_unit: 'l',
      typical_net_quantity_base: 0.35,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: 0.007, // 1p = 50d, 2p = 25d, 4p = 15d
      brand_sensitivity: 'high',
      culinary_form_class: 'non_food',
    };
  }

  if (
    macro.includes('limpeza') ||
    macro.includes('lavanderia') ||
    (macro.includes('casa') && macro.includes('utilidad')) ||
    /\b(astromelia|caixa de viagem|camisa fan|fita cetim|vela|pilha|lampada|filme de pvc|papel aluminio|papel manteiga|filtro de papel|fosforo)\b/.test(
      combined,
    )
  ) {
    if (
      /\b(?:detergente.*maquina|maquina.*lavar\s+loucas?|lava\s+loucas\s+em\s+po|detergente\s+em\s+po|powder|tablete|capsula|pod|pastilha)\b/.test(
        combined,
      ) &&
      !/\b(?:sabao\s+em\s+po|lava\s+roupas)\b/.test(combined)
    ) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.45,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.008, // Solo = 56d, Casal (sublinear 1.55) = 36d
        brand_sensitivity: 'medium',
        culinary_form_class: 'non_food',
      };
    }
    if (
      /\b(detergente liquido|lava loucas liquido|detergente)\b/.test(combined) &&
      !/\b(po|powder|tablete|capsula|pod|pastilha|maquina|automatica)\b/.test(combined)
    ) {
      return {
        base_unit: 'l',
        typical_net_quantity_base: 0.5,
        expected_price_basis: 'PER_VOLUME',
        per_capita_daily_consumption: 0.014, // Solo = 36d, Casal (sublinear 1.55) = 23d, Família 4 = 16d
        brand_sensitivity: 'low',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(sabao em po|lava roupas em po)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 1.6,
        expected_price_basis: 'PER_WEIGHT',
        per_capita_daily_consumption: 0.032, // Solo = 50d, Casal = 32d, Família 4 = 22d
        brand_sensitivity: 'high',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(sabao liquido|lava roupas liquido|amaciante)\b/.test(combined)) {
      return {
        base_unit: 'l',
        typical_net_quantity_base: 2.0,
        expected_price_basis: 'PER_VOLUME',
        per_capita_daily_consumption: 0.04, // Solo = 50d, Casal = 32d, Família 4 = 22d
        brand_sensitivity: 'high',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(agua sanitaria|desinfetante|alvejante)\b/.test(combined)) {
      return {
        base_unit: 'l',
        typical_net_quantity_base: 1.0,
        expected_price_basis: 'PER_VOLUME',
        per_capita_daily_consumption: 0.024, // Solo = 42d, Casal = 27d, Família 4 = 18d
        brand_sensitivity: 'low',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(multiuso|limpa vidros|desengordurante|lustra moveis|limpador)\b/.test(combined)) {
      return {
        base_unit: 'l',
        typical_net_quantity_base: 0.5,
        expected_price_basis: 'PER_VOLUME',
        per_capita_daily_consumption: 0.011, // Solo = 45d, Casal = 29d, Família 4 = 20d
        brand_sensitivity: 'medium',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(papel toalha)\b/.test(combined)) {
      return {
        base_unit: 'un',
        typical_net_quantity_base: 2,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.09, // Solo = 22d, Casal = 14d, Família 4 = 10d
        brand_sensitivity: 'low',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(guardanapo)\b/.test(combined)) {
      return {
        base_unit: 'un',
        typical_net_quantity_base: 50,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 1.6, // Solo = 31d, Casal = 20d
        brand_sensitivity: 'low',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(saco de lixo)\b/.test(combined)) {
      return {
        base_unit: 'un',
        typical_net_quantity_base: 30,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.75, // Solo = 40d, Casal = 26d
        brand_sensitivity: 'low',
        culinary_form_class: 'non_food',
      };
    }
    if (/\b(tira manchas|sabao em barra|lava loucas em po|pastilha)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.45,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.008, // Solo = 56d, Casal = 36d
        brand_sensitivity: 'medium',
        culinary_form_class: 'non_food',
      };
    }
    // Esponjas, panos, papel alumínio, filme PVC, filtros e utilidades domésticas gerais
    return {
      base_unit: 'un',
      typical_net_quantity_base: 1,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.022, // Solo = 45d, Casal = 29d
      brand_sensitivity: 'low',
      culinary_form_class: 'non_food',
    };
  }

  // =========================================================================
  // 2. DESPENSA LONGA CULINÁRIA (SEM TETO ARTIFICIAL DE 30 DIAS!)
  // =========================================================================
  if (/\b(azeite)\b/.test(combined)) {
    return {
      base_unit: 'l',
      typical_net_quantity_base: 0.5,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: 0.0033, // 1p = 152d, 2p = 76d, 4p = 46d
      brand_sensitivity: 'high',
      culinary_form_class: 'liquid_rtd',
    };
  }
  if (/\b(oleo)\b/.test(combined) && !/\b(bronzeador|corporal|cabelo)\b/.test(combined)) {
    return {
      base_unit: 'l',
      typical_net_quantity_base: /\bcoco\b/.test(combined) ? 0.2 : 0.9,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: /\bcoco\b/.test(combined) ? 0.002 : 0.0075, // 1p = 100-120d, 2p = 50-60d
      brand_sensitivity: 'low',
      culinary_form_class: 'liquid_rtd',
    };
  }
  if (/\b(vinagre|aceto)\b/.test(combined)) {
    return {
      base_unit: 'l',
      typical_net_quantity_base: 0.5,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: 0.004, // 1p = 125d, 2p = 63d, 4p = 38d
      brand_sensitivity: 'low',
      culinary_form_class: 'liquid_rtd',
    };
  }
  if (/\b(sal refinado|sal grosso|sal marinho|flor de sal)\b/.test(combined) || key.endsWith('__sal')) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 1.0,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.004, // 1p = 180d (cap), 2p = 125d, 4p = 76d
      brand_sensitivity: 'low',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (/\b(adocante)\b/.test(combined)) {
    return {
      base_unit: 'l',
      typical_net_quantity_base: 0.1,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: 0.0009, // 1p = 111d, 2p = 56d
      brand_sensitivity: 'medium',
      culinary_form_class: 'liquid_rtd',
    };
  }
  if (/\b(acucar)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 1.0,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.016, // 1p = 63d, 2p = 31d, 4p = 19d
      brand_sensitivity: 'low',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (/\b(mel)\b/.test(combined) && !/\b(melao|melancia)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.3,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0033, // 1p = 91d, 2p = 45d
      brand_sensitivity: 'medium',
      culinary_form_class: 'paste_creamy',
    };
  }
  if (
    /\b(tempero|condimento|especiaria|pimenta do reino|oregano|canela|cominho|curcuma|paprica|louro|noz moscada|caldo)\b/.test(
      combined,
    ) &&
    !macro.includes('hortifruti')
  ) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.06,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0006, // 1p = 100d, 2p = 50d
      brand_sensitivity: 'low',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (/\b(fermento|bicarbonato|coco ralado)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.1,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0009, // 1p = 111d, 2p = 56d
      brand_sensitivity: 'medium',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (/\b(amido de milho|cacau em po|chocolate em po)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.2,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0022, // 1p = 91d, 2p = 45d
      brand_sensitivity: 'medium',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (/\b(molho de soja|shoyu|molho ingles|molho de pimenta)\b/.test(combined)) {
    return {
      base_unit: 'l',
      typical_net_quantity_base: 0.25,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: 0.0025, // 1p = 100d, 2p = 50d
      brand_sensitivity: 'medium',
      culinary_form_class: 'liquid_rtd',
    };
  }
  if (/\b(ketchup|catchup)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.4,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.005, // 1p = 80d, 2p = 40d
      brand_sensitivity: 'high',
      culinary_form_class: 'paste_creamy',
    };
  }
  if (/\b(mostarda)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.2,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0022, // 1p = 91d, 2p = 45d
      brand_sensitivity: 'high',
      culinary_form_class: 'paste_creamy',
    };
  }
  if (/\b(maionese)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.5,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0065, // 1p = 77d, 2p = 38d
      brand_sensitivity: 'high',
      culinary_form_class: 'paste_creamy',
    };
  }
  if (/\b(molho pesto|pesto|tomate seco|alcaparra|azeitona|palmito|champignon em conserva|picles)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.2,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0026, // 1p = 77d, 2p = 38d
      brand_sensitivity: 'medium',
      culinary_form_class: /\bpesto\b/.test(combined) ? 'paste_creamy' : 'solid_cut_sliced',
    };
  }

  // =========================================================================
  // 3. BEBIDAS & CAFÉS
  // =========================================================================
  if (/\b(cafe em capsula|capsula de cafe|capsula)\b/.test(combined)) {
    return {
      base_unit: 'un',
      typical_net_quantity_base: 10,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.7143, // 1 adulto = 14d, 2 adultos = 7d
      brand_sensitivity: 'high',
      culinary_form_class: 'capsule_pod',
    };
  }
  if (/\b(cafe soluvel)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.1,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0022, // 1 adulto = 45d, 2 adultos = 23d
      brand_sensitivity: 'high',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (/\b(cafe)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.5,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0167, // 1 adulto = 30d, 2 adultos = 15d
      brand_sensitivity: 'high',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (/\b(destilado|whisky|vodka|gin|cachaca|licor)\b/.test(combined)) {
    return {
      base_unit: 'l',
      typical_net_quantity_base: 0.75,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: 0.006, // 1 adulto = 125d, 2 adultos = 63d
      brand_sensitivity: 'high',
      culinary_form_class: 'liquid_rtd',
    };
  }
  if (key.startsWith('vinhos_e_espumantes__') || /\b(vinho|espumante|prosecco)\b/.test(combined)) {
    return {
      base_unit: 'l',
      typical_net_quantity_base: 0.75,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: 0.015, // 1 adulto = 50d, 2 adultos = 25d
      brand_sensitivity: 'high',
      culinary_form_class: 'liquid_rtd',
    };
  }
  if (key.startsWith('cervejas__') || /\b(cerveja)\b/.test(combined)) {
    return {
      base_unit: 'l',
      typical_net_quantity_base: /\bartesanal|ipa\b/.test(combined) ? 1.0 : 2.1, // 2x500ml ou pack 6x350ml
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: /\bartesanal|ipa\b/.test(combined) ? 0.0357 : 0.075, // 1 adulto = 28d, 2 adultos = 14d
      brand_sensitivity: 'high',
      culinary_form_class: 'liquid_rtd',
    };
  }
  if (/\b(agua mineral)\b/.test(combined)) {
    return {
      base_unit: 'l',
      typical_net_quantity_base: 1.5,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: 0.1071, // 1p = 14d, 2p = 7d
      brand_sensitivity: 'low',
      culinary_form_class: 'liquid_rtd',
    };
  }
  if (/\b(refrigerante)\b/.test(combined)) {
    return {
      base_unit: 'l',
      typical_net_quantity_base: 2.0,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: 0.1429, // 1p = 14d, 2p = 7d
      brand_sensitivity: 'high',
      culinary_form_class: 'liquid_rtd',
    };
  }
  if (/\b(bebida proteica|energetico|bebida mista|isotonico|kombucha)\b/.test(combined)) {
    return {
      base_unit: 'l',
      typical_net_quantity_base: /\bisotonico\b/.test(combined) ? 0.5 : 0.269,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: /\bisotonico\b/.test(combined) ? 0.025 : 0.0135, // 1p = 20d, 2p = 10d
      brand_sensitivity: 'high',
      culinary_form_class: 'liquid_rtd',
    };
  }
  if (
    macro.includes('bebida') ||
    /\b(suco|agua de coco|bebida vegetal|chas? prontos?|cha mate|ice tea|achocolatado pronto)\b/.test(
      combined,
    )
  ) {
    if (
      !key.startsWith('chas_prontos__') &&
      !sub.includes('pronto') &&
      /\b(cha|camomila|erva doce|hortela)\b/.test(combined) &&
      !/\b(prontos?|liquidos?|mate|ice tea|gelado)\b/.test(combined)
    ) {
      return {
        base_unit: 'un',
        typical_net_quantity_base: 15,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.5, // 1p = 30d, 2p = 15d
        brand_sensitivity: 'medium',
        culinary_form_class: 'dry_powder_granule',
      };
    }
    if (/\b(achocolatado em po)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.4,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.0095, // 1p = 42d, 2p = 21d
        brand_sensitivity: 'high',
        culinary_form_class: 'dry_powder_granule',
      };
    }
    return {
      base_unit: 'l',
      typical_net_quantity_base: 1.0,
      expected_price_basis: 'PER_VOLUME',
      per_capita_daily_consumption: 0.0714, // 1p = 14d, 2p = 7d
      brand_sensitivity: 'medium',
      culinary_form_class: 'liquid_rtd',
    };
  }

  // =========================================================================
  // 4. HORTIFRÚTI & OVOS (PERECÍVEIS FRESCOS NÃO CONGELÁVEIS -> TETO 21d)
  // =========================================================================
  if (key.startsWith('ovos__') || /\b(ovo|ovos)\b/.test(combined)) {
    return {
      base_unit: 'un',
      typical_net_quantity_base: 12,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.85, // 1p = 14d, 2p = 7d, 4p = 4d (cap <= 21d)
      brand_sensitivity: 'low',
      culinary_form_class: 'fresh_in_natura',
    };
  }
  if (macro.includes('hortifruti')) {
    if (/\b(alho|gengibre)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.2,
        expected_price_basis: 'PER_WEIGHT',
        per_capita_daily_consumption: 0.0095, // 1p = 21d, 2p = 11d
        brand_sensitivity: 'low',
        culinary_form_class: 'fresh_in_natura',
      };
    }
    if (
      sub.includes('folhos') ||
      sub.includes('verdura') ||
      sub.includes('erva') ||
      /\b(alface|rucula|agriao|espinafre|couve|brocolis|couve flor|cheiro verde|salsinha|cebolinha|coentro|manjericao|hortela|salada)\b/.test(
        combined,
      )
    ) {
      return {
        base_unit: 'un',
        typical_net_quantity_base: 1,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.1, // 1p = 10d, 2p = 5d (cap <= 21d)
        brand_sensitivity: 'low',
        culinary_form_class: 'fresh_in_natura',
      };
    }
    if (/\b(batata|cebola|cenoura|tomate|banana|laranja|maca|melancia|melao|abacaxi|mamao)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.8,
        expected_price_basis: 'PER_WEIGHT',
        per_capita_daily_consumption: 0.065, // 1p = 12d, 2p = 6d, 4p = 4d (cap <= 21d)
        brand_sensitivity: 'low',
        culinary_form_class: 'fresh_in_natura',
      };
    }
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.5,
      expected_price_basis: 'PER_WEIGHT',
      per_capita_daily_consumption: 0.042, // 1p = 12d, 2p = 6d (cap <= 21d)
      brand_sensitivity: 'low',
      culinary_form_class: 'fresh_in_natura',
    };
  }

  // =========================================================================
  // 5. CARNES, AVES E PESCADOS (CONGELÁVEIS — SEM TRAVA DE 21 DIAS)
  // =========================================================================
  if (macro.includes('carnes') || macro.includes('pescado')) {
    const isSpecialCut = /\b(file mignon|cortes churrasco|picanha|ancho|chorizo|salmao|camarao|bacalhau|cordeiro)\b/.test(
      combined,
    );
    return {
      base_unit: 'kg',
      typical_net_quantity_base: isSpecialCut ? 0.7 : 0.6,
      expected_price_basis: 'PER_WEIGHT',
      per_capita_daily_consumption: isSpecialCut ? 0.025 : 0.043, // Especial: 1p=28d, 2p=14d | Dia a dia: 1p=14d, 2p=7d
      brand_sensitivity: 'low',
      culinary_form_class: 'solid_cut_sliced',
    };
  }

  // =========================================================================
  // 6. FRIOS E LATICÍNIOS (SEM TRAVA DE 21 DIAS)
  // =========================================================================
  if (macro.includes('frios') || macro.includes('laticin')) {
    if (/\b(leite em po)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.4,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.0095, // 1p = 42d, 2p = 21d
        brand_sensitivity: 'high',
        culinary_form_class: 'dry_powder_granule',
      };
    }
    if (key.startsWith('leites__') || /\b(leite integral|leite desnatado|leite semidesnatado|leite zero)\b/.test(combined)) {
      return {
        base_unit: 'l',
        typical_net_quantity_base: 1.0,
        expected_price_basis: 'PER_VOLUME',
        per_capita_daily_consumption: 0.0714, // 1p = 14d, 2p = 7d, 4p = 4d
        brand_sensitivity: 'medium',
        culinary_form_class: 'liquid_rtd',
      };
    }
    if (/\b(leite fermentado)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.45,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.0643, // 1 criança = 7d, 2 crianças = 4d
        brand_sensitivity: 'high',
        culinary_form_class: 'liquid_rtd',
      };
    }
    if (/\b(leite condensado|creme de leite|chantilly)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: /\bcreme de leite\b/.test(combined) ? 0.2 : 0.395,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: /\bcreme de leite\b/.test(combined) ? 0.0071 : 0.01, // 1p = 28-40d, 2p = 14-20d
        brand_sensitivity: 'medium',
        culinary_form_class: 'paste_creamy',
      };
    }
    if (/\b(manteiga|margarina|requeijao|cream cheese|creme de ricota|homus|pate)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: /\bmargarina\b/.test(combined) ? 0.5 : 0.2,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: /\bmargarina\b/.test(combined) ? 0.012 : 0.0071, // 1p = 28-42d, 2p = 14-21d
        brand_sensitivity: 'high',
        culinary_form_class: 'paste_creamy',
      };
    }
    if (key.startsWith('iogurtes__') || /\b(iogurte|coalhada|kefir)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.5,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.0357, // 1p = 14d, 2p = 7d, 4p = 4d
        brand_sensitivity: 'high',
        culinary_form_class: 'paste_creamy',
      };
    }
    if (/\b(parmesao|gorgonzola|brie|camembert|gruyere|provolone|salame|copa|presunto cru|bacon|linguica)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.25,
        expected_price_basis: 'PER_WEIGHT',
        per_capita_daily_consumption: 0.0085, // 1p = 29d, 2p = 15d
        brand_sensitivity: 'medium',
        culinary_form_class: 'solid_cut_sliced',
      };
    }
    // Queijos e frios fatiados do dia a dia (mussarela, prato, minas, presunto, peito de peru, mortadela)
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.2,
      expected_price_basis: 'PER_WEIGHT',
      per_capita_daily_consumption: 0.0143, // 1p = 14d, 2p = 7d, 4p = 4d
      brand_sensitivity: 'medium',
      culinary_form_class: 'solid_cut_sliced',
    };
  }

  // =========================================================================
  // 7. CONGELADOS E PRATOS PRONTOS
  // =========================================================================
  if (macro.includes('congelad') || room.includes('freezer')) {
    if (/\b(sorvete|acai|picole)\b/.test(combined)) {
      return {
        base_unit: 'l',
        typical_net_quantity_base: 1.5,
        expected_price_basis: 'PER_VOLUME',
        per_capita_daily_consumption: 0.0375, // 1p = 40d, 2p = 20d
        brand_sensitivity: 'high',
        culinary_form_class: 'frozen_prepared',
      };
    }
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.4,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0143, // 1p = 28d, 2p = 14d, 4p = 8d
      brand_sensitivity: 'medium',
      culinary_form_class: 'frozen_prepared',
    };
  }

  // =========================================================================
  // 8. PADARIA E CAFÉ DA MANHÃ (SEM TRAVA DE 21 DIAS)
  // =========================================================================
  if (macro.includes('padaria')) {
    if (/\b(granola|aveia|cereal)\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.35,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.0125, // 1p = 28d, 2p = 14d
        brand_sensitivity: 'medium',
        culinary_form_class: 'dry_powder_granule',
      };
    }
    if (key === 'paes__bisnaguinha' || /\bbisnaguinha\b/.test(combined)) {
      return {
        base_unit: 'kg',
        typical_net_quantity_base: 0.3,
        expected_price_basis: 'PER_PACK',
        per_capita_daily_consumption: 0.0429, // 1 criança = 7d, 2 crianças = 4d
        brand_sensitivity: 'high',
        culinary_form_class: 'solid_cut_sliced',
      };
    }
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.45,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0321, // 1p = 14d, 2p = 7d, 4p = 4d
      brand_sensitivity: 'medium',
      culinary_form_class: 'solid_cut_sliced',
    };
  }

  // =========================================================================
  // 9. DESPENSA E MERCEARIA — BÁSICOS, GRÃOS, MASSAS, CONSERVAS, SNACKS
  // =========================================================================
  // Snacks ensacados, biscoitos e chocolates (precedem grãos para que `biscoito_de_arroz` e `batata_chips`
  // recebam 0.10–0.15 kg `solid_cut_sliced`, nunca 0.5–1.0 kg `dry_powder_granule`)
  if (
    (key.startsWith('biscoitos_e_snacks__') && !/\b(castanha|amendoim|nozes|amendoa|pistache)\b/.test(combined)) ||
    /\b(biscoito de arroz|batata chips|batata palha|biscoito|bolacha|cookie|wafer|torrada|chocolate|bombom|marshmallow|salgadinho|chips|snack|barra de cereal|barra de proteina)\b/.test(
      combined,
    )
  ) {
    const isLightPuffedRiceSnack = /\bbiscoito de arroz\b/.test(combined);
    const isChipsOrWaferOrPuff = /\b(batata chips|chips|wafer|salgadinho)\b/.test(combined);
    const typicalKg = isLightPuffedRiceSnack ? 0.1 : isChipsOrWaferOrPuff ? 0.12 : 0.15;
    const perCapitaKg = isLightPuffedRiceSnack ? 0.005 : isChipsOrWaferOrPuff ? 0.006 : 0.0068;
    return {
      base_unit: 'kg',
      typical_net_quantity_base: typicalKg,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: perCapitaKg, // 1p = 20-22d, 2p = 10-11d
      brand_sensitivity: 'high',
      culinary_form_class: 'solid_cut_sliced',
    };
  }
  if (/\b(arroz)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 1.0,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.025, // 1p = 40d, 2p = 20d, 4p = 12d
      brand_sensitivity: 'medium',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (/\b(feijao|lentilha|grao de bico|ervilha seca)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 1.0,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.024, // 1p = 42d, 2p = 21d, 4p = 13d
      brand_sensitivity: 'medium',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (/\b(macarrao|massa|espaguete|penne|fusilli|lasanha)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.5,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.018, // 1p = 28d, 2p = 14d, 4p = 8d
      brand_sensitivity: 'medium',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (/\b(molho de tomate|passata|extrato de tomate|tomate pelado)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.34,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.016, // 1p = 21d, 2p = 11d, 4p = 6d
      brand_sensitivity: 'medium',
      culinary_form_class: 'paste_creamy',
    };
  }
  if (/\b(farinha|farofa|tapioca|cuscuz|fuba|polvilho|pipoca)\b/.test(combined)) {
    const is1kg = /\bfarinha de trigo|farinha de mandioca\b/.test(combined);
    return {
      base_unit: 'kg',
      typical_net_quantity_base: is1kg ? 1.0 : 0.5,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.011, // 1p = 45-91d, 2p = 23-45d
      brand_sensitivity: 'low',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (
    key.startsWith('conservas_vegetais__') ||
    key.startsWith('conservas_de_pescados__') ||
    /\b(atum|sardinha|milho em conserva|ervilha em conserva|conserva|seleta|palmito|azeitona)\b/.test(
      combined,
    )
  ) {
    const isJarredHeartOfPalm = /\bpalmito\b/.test(combined);
    return {
      base_unit: 'kg',
      typical_net_quantity_base: isJarredHeartOfPalm ? 0.3 : 0.17,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: isJarredHeartOfPalm ? 0.006 : 0.0034, // 1p = 50d, 2p = 25d
      brand_sensitivity: 'medium',
      culinary_form_class: 'solid_cut_sliced',
    };
  }
  if (/\b(geleia|pasta de amendoim|creme de avela|doce de leite|goiabada)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.3,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0068, // 1p = 44d, 2p = 22d
      brand_sensitivity: 'high',
      culinary_form_class: 'paste_creamy',
    };
  }
  if (/\b(gelatina|pudim|sobremesa em po)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.035,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.0009, // 1p = 39d, 2p = 19d
      brand_sensitivity: 'medium',
      culinary_form_class: 'dry_powder_granule',
    };
  }
  if (/\b(castanha|amendoim|nozes|amendoa|pistache|fruta seca|uva passa)\b/.test(combined)) {
    return {
      base_unit: 'kg',
      typical_net_quantity_base: 0.2,
      expected_price_basis: 'PER_PACK',
      per_capita_daily_consumption: 0.007, // 1p = 29d, 2p = 14d
      brand_sensitivity: 'low',
      culinary_form_class: 'dry_powder_granule',
    };
  }

  // Fallback físico universal para qualquer nó futuro de mercearia/despensa
  return {
    base_unit: 'kg',
    typical_net_quantity_base: 0.5,
    expected_price_basis: 'PER_PACK',
    per_capita_daily_consumption: 0.012, // 1p = 42d, 2p = 21d
    brand_sensitivity: 'medium',
    culinary_form_class: 'dry_powder_granule',
  };
}

/**
 * Calcula os consumidores equivalentes (`effectiveConsumers`) para o nó físico com base na
 * composição domiciliar (`household_profile`), respeitando:
 * - Alimento/higiene geral: `max(1.0, adultos * 1.0 + criancas * 0.65 + bebes * 0.30)`
 * - Álcool e café: apenas `adultos` (`max(1.0, adultos)`)
 * - Infantil escolar / Bebês / Higiene feminina / Cães / Gatos: subgrupo específico
 * - Limpeza e lavanderia / utilidades da casa: amortecimento sublinear `1 + 0.55 * (humanos - 1)`
 * - Coexistência médica (`dedicated_member`): restrito aos moradores afetados
 */
export function computeEffectiveConsumersForSpec(
  spec: Pick<
    PhysicalTaxonomySpec,
    'consumer_scope' | 'is_household_cleaning_sublinear'
  >,
  composition?: HouseholdCompositionForPhysicalCycle | null,
  options?: {
    memberScope?: 'full_household' | 'shared_regular' | 'dedicated_member' | null;
    affectedMembersCount?: number | null;
  },
): number {
  if (
    options?.memberScope === 'dedicated_member' &&
    typeof options.affectedMembersCount === 'number' &&
    Number.isFinite(options.affectedMembersCount) &&
    options.affectedMembersCount > 0
  ) {
    return roundClean(Math.max(0.65, options.affectedMembersCount), 3);
  }

  const adultsRaw =
    typeof composition?.adultsTotal === 'number' && Number.isFinite(composition.adultsTotal)
      ? composition.adultsTotal
      : (composition?.adultMen ?? 0) + (composition?.adultWomen ?? 0);
  const adults = Math.max(0, adultsRaw);
  const children = Math.max(0, composition?.children ?? 0);
  const babies = Math.max(0, composition?.babies ?? 0);
  const adultWomen = Math.max(0, composition?.adultWomen ?? 0);
  const dogs = Math.max(0, composition?.dogs ?? 0);
  const cats = Math.max(0, composition?.cats ?? 0);

  // Coexistência compartilhada (`shared_regular`): `affectedMembersCount` indica os consumidores regulares restantes
  if (
    options?.memberScope === 'shared_regular' &&
    typeof options.affectedMembersCount === 'number' &&
    Number.isFinite(options.affectedMembersCount) &&
    options.affectedMembersCount > 0
  ) {
    const sharedHumans = Math.max(1.0, options.affectedMembersCount);
    if (spec.is_household_cleaning_sublinear) {
      return roundClean(
        1 + HOUSEHOLD_CLEANING_SUBLINEAR_SLOPE * Math.max(0, sharedHumans - 1),
        3,
      );
    }
    return roundClean(sharedHumans, 3);
  }

  let baseConsumers: number;
  switch (spec.consumer_scope) {
    case 'single_consumer':
      baseConsumers = 1.0;
      break;
    case 'adults_only':
      baseConsumers = Math.max(1.0, adults > 0 ? adults : 1.0);
      break;
    case 'babies_only':
      baseConsumers = Math.max(1.0, babies > 0 ? babies : children > 0 ? children : 1.0);
      break;
    case 'children_only':
      baseConsumers = Math.max(
        1.0,
        children + babies > 0 ? children * 1.0 + babies * 0.35 : 1.0,
      );
      break;
    case 'adult_women_only':
      baseConsumers = Math.max(1.0, adultWomen > 0 ? adultWomen : 1.0);
      break;
    case 'dogs_only':
      baseConsumers = Math.max(1.0, dogs > 0 ? dogs : 1.0);
      break;
    case 'cats_only':
      baseConsumers = Math.max(1.0, cats > 0 ? cats : 1.0);
      break;
    case 'pets_all':
      baseConsumers = Math.max(1.0, dogs + cats > 0 ? dogs + cats : 1.0);
      break;
    case 'general_household':
    default: {
      const hasAnyHuman = adults + children + babies > 0;
      const weightedHumans = hasAnyHuman
        ? adults * 1.0 + children * 0.65 + babies * 0.3
        : 1.0;
      baseConsumers = Math.max(1.0, weightedHumans);
      break;
    }
  }

  if (spec.is_household_cleaning_sublinear && spec.consumer_scope === 'general_household') {
    const damped = 1 + HOUSEHOLD_CLEANING_SUBLINEAR_SLOPE * Math.max(0, baseConsumers - 1);
    return roundClean(Math.max(1.0, damped), 3);
  }

  return roundClean(baseConsumers, 3);
}

/**
 * Calcula o modulador de rotina (`routineFactor`) do onboarding:
 * - `usoCozinha` (`kitchenUsage`) em itens culinários/despensa de preparo:
 *   `Cozinho quase todo dia` -> `1.25` | `Cozinho algumas vezes por semana` -> `1.00` | `Uso pouco / delivery` -> `0.65`
 * - Régua de frequência declarada (`1..3`) em bebidas e hábitos:
 *   nota `3` -> `1.30` | nota `2` (ou nula) -> `1.00` | nota `1` -> `0.70`
 */
export function computeRoutineFactorForSpec(
  spec: Pick<PhysicalTaxonomySpec, 'is_culinary_kitchen_modulated' | 'ruler_dimension'>,
  params?: {
    kitchenUsage?: string | null;
    rulerRatings?: HouseholdRulerRatingsForPhysicalCycle | null;
    itemRulerRating?: number | null;
  },
): number {
  let kitchenFactor = 1.0;
  if (spec.is_culinary_kitchen_modulated && params?.kitchenUsage) {
    const normKitchen = foldAscii(params.kitchenUsage);
    if (
      normKitchen.includes('quase todo dia') ||
      normKitchen.includes('fogao_alto') ||
      normKitchen.includes('fogao alto') ||
      normKitchen === 'daily' ||
      normKitchen === 'high'
    ) {
      kitchenFactor = 1.25;
    } else if (
      normKitchen.includes('delivery') ||
      normKitchen.includes('uso pouco') ||
      normKitchen.includes('praticidade') ||
      normKitchen.includes('prontos') ||
      normKitchen === 'low' ||
      normKitchen === 'rarely'
    ) {
      kitchenFactor = 0.65;
    }
  }

  let rulerRating: number | null =
    typeof params?.itemRulerRating === 'number' && Number.isFinite(params.itemRulerRating)
      ? Math.round(params.itemRulerRating)
      : null;

  if (rulerRating === null && params?.rulerRatings && spec.ruler_dimension !== 'none') {
    const dimKey = spec.ruler_dimension as keyof HouseholdRulerRatingsForPhysicalCycle;
    const candidate = params.rulerRatings[dimKey];
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      rulerRating = Math.round(candidate);
    }
  }

  let rulerFactor = 1.0;
  if (rulerRating === 3) {
    rulerFactor = 1.3;
  } else if (rulerRating === 1) {
    rulerFactor = 0.7;
  }

  return roundClean(Math.max(0.45, Math.min(1.75, kitchenFactor * rulerFactor)), 3);
}

/**
 * Calcula uma dose basal fisicamente coerente com o horizonte de compra da casa (`H` dias):
 * `dose = clamp(round((R_0 * H) / typical_net_quantity_base), 1, maxDose)`.
 */
export function computeCoherentBasalDoseForHorizon(params: {
  dailyHouseholdConsumption: number;
  typicalPackSizeBase: number;
  houseTripHorizonDays: number;
  maxDose?: number;
}): number {
  const rate = Math.max(0.00001, params.dailyHouseholdConsumption);
  const pack = Math.max(0.0001, params.typicalPackSizeBase);
  const horizon = Math.max(1, Math.min(30, params.houseTripHorizonDays));
  const maxDose = Math.max(1, Math.round(params.maxDose ?? 12));
  const rawDose = (rate * horizon) / pack;
  return Math.max(1, Math.min(maxDose, Math.round(rawDose)));
}

/**
 * Fórmula física universal do ciclo basal domiciliar:
 * `R_0 = per_capita_daily_consumption * effectiveConsumers * routineFactor`
 * `Q_estoque = typicalPackSizeBase * basalDose`
 * `estimatedCycleDays = clamp(round(Q_estoque / R_0), minDays, maxDays)`
 *
 * Limites físicos:
 * - `minDays = 3`
 * - `maxDays = 21` EXCLUSIVAMENTE para os 4 grupos perecíveis frescos não congeláveis
 *   (ovos, folhosos/verduras/temperos frescos, frutas frescas, legumes frescos)
 * - `maxDays = 180` para todas as demais categorias (sem teto artificial de 30d).
 */
export function computePhysicalHouseholdBasalCycle(
  params: PhysicalCycleComputationParams,
): PhysicalCycleComputationResult {
  const { spec } = params;
  const typicalPackSizeBase =
    typeof params.packSizeOverrideBase === 'number' &&
    Number.isFinite(params.packSizeOverrideBase) &&
    params.packSizeOverrideBase > 0
      ? params.packSizeOverrideBase
      : spec.typical_net_quantity_base;

  const basalDose =
    typeof params.basalDose === 'number' && Number.isFinite(params.basalDose) && params.basalDose > 0
      ? roundClean(params.basalDose, 3)
      : 1;

  const effectiveConsumers = computeEffectiveConsumersForSpec(spec, params.composition, {
    memberScope: params.memberScope,
    affectedMembersCount: params.affectedMembersCount,
  });

  const routineFactor = computeRoutineFactorForSpec(spec, {
    kitchenUsage: params.kitchenUsage,
    rulerRatings: params.rulerRatings,
    itemRulerRating: params.itemRulerRating,
  });

  const dailyHouseholdConsumption = Math.max(
    0.00001,
    spec.per_capita_daily_consumption * effectiveConsumers * routineFactor,
  );

  const effectiveStockQuantityBase = typicalPackSizeBase * basalDose;
  const rawUnclampedCycleDays = Math.round(effectiveStockQuantityBase / dailyHouseholdConsumption);
  const clampedMin = Math.max(spec.min_cycle_days, rawUnclampedCycleDays);
  const estimatedCycleDays = Math.min(spec.max_cycle_days, clampedMin);
  const shelfLifeCappedAt21d =
    spec.is_fresh_non_freezable_perishable && rawUnclampedCycleDays > spec.max_cycle_days;

  return {
    estimatedCycleDays,
    rawUnclampedCycleDays,
    typicalPackSizeBase: roundClean(typicalPackSizeBase, 4),
    effectiveStockQuantityBase: roundClean(effectiveStockQuantityBase, 4),
    basalDose,
    baseUnit: spec.base_unit,
    perCapitaDailyConsumption: spec.per_capita_daily_consumption,
    effectiveConsumers,
    routineFactor,
    dailyHouseholdConsumption: roundClean(dailyHouseholdConsumption, 5),
    minCycleDays: spec.min_cycle_days,
    maxCycleDays: spec.max_cycle_days,
    shelfLifeCappedAt21d,
  };
}

/**
 * Calcula `default_basal_days` de referência para 2 adultos (`adultsTotal = 2`, `routineFactor = 1.0`),
 * mantendo `default_basal_days` em `product_taxonomy` automaticamente sincronizado com o modelo físico.
 */
export function deriveTwoAdultReferenceBasalDays(
  spec: Pick<
    PhysicalTaxonomySpec,
    | 'typical_net_quantity_base'
    | 'per_capita_daily_consumption'
    | 'consumer_scope'
    | 'is_household_cleaning_sublinear'
    | 'min_cycle_days'
    | 'max_cycle_days'
  >,
): number {
  const referenceConsumers =
    spec.consumer_scope === 'single_consumer' ||
    spec.consumer_scope === 'babies_only' ||
    spec.consumer_scope === 'children_only' ||
    spec.consumer_scope === 'adult_women_only' ||
    spec.consumer_scope === 'dogs_only' ||
    spec.consumer_scope === 'cats_only' ||
    spec.consumer_scope === 'pets_all'
      ? 1.0
      : spec.is_household_cleaning_sublinear
        ? 1 + HOUSEHOLD_CLEANING_SUBLINEAR_SLOPE * (2.0 - 1.0)
        : 2.0;

  const daily = Math.max(0.00001, spec.per_capita_daily_consumption * referenceConsumers);
  const rawDays = Math.round(spec.typical_net_quantity_base / daily);
  return Math.max(spec.min_cycle_days, Math.min(spec.max_cycle_days, rawDays));
}

/**
 * Deriva a especificação física e comercial completa (`PhysicalTaxonomySpec`) para qualquer nó
 * de `product_taxonomy`, respeitando valores já persistidos/curados no documento e preenchendo
 * deterministicamente qualquer campo ausente.
 */
export function inferPhysicalTaxonomySpecForNode(
  node: PhysicalTaxonomyNodeInput,
): PhysicalTaxonomySpec {
  const key = (node.product_type_key ?? '').trim().toLowerCase();
  const macro = foldAscii(node.categoria_macro);
  const sub = foldAscii(node.subcategoria);
  const generic = foldAscii(node.produto_generico ?? node.product_type_label);
  const room = foldAscii(node.onde_guardamos_efetivo);
  const combined = `${key.replace(/__/g, ' ').replace(/_/g, ' ')} ${sub} ${generic}`.trim();

  const familyDefaults = inferFamilyPhysicalDefaults(key, macro, sub, generic, room);

  // Unidade base: prioriza `consumption_base_unit` ou `dimensional_profile.base_unit`,
  // caindo para a família física canônica quando ausente ou incoerente
  const persistedBaseUnit =
    sanitizeConsumptionBaseUnit(node.consumption_base_unit) ??
    sanitizeConsumptionBaseUnit(node.dimensional_profile?.base_unit);

  const baseUnit: ConsumptionBaseUnit = persistedBaseUnit ?? familyDefaults.base_unit;

  // Quantidade líquida típica da embalagem na unidade base:
  // prioriza `dimensional_profile.typical_net_quantity_base`; se ausente e unidade base for `kg`,
  // aproveita `typical_unit_weight_kg` quando fisicamente coerente; senão usa `familyDefaults`.
  const persistedNetQty = sanitizeTypicalNetQuantityBase(
    node.dimensional_profile?.typical_net_quantity_base,
  );
  const legacyWeightKg =
    baseUnit === 'kg' &&
    typeof node.dimensional_profile?.typical_unit_weight_kg === 'number' &&
    Number.isFinite(node.dimensional_profile.typical_unit_weight_kg) &&
    node.dimensional_profile.typical_unit_weight_kg >= 0.005 &&
    node.dimensional_profile.typical_unit_weight_kg <= 50
      ? roundClean(node.dimensional_profile.typical_unit_weight_kg, 4)
      : undefined;

  const typicalNetQuantityBase =
    persistedNetQty ?? legacyWeightKg ?? familyDefaults.typical_net_quantity_base;

  // Taxa de consumo per capita diário: prioriza valor persistido no nó, senão usa a família física.
  // Se apenas o tamanho da embalagem foi customizado (sem `per_capita_daily_consumption` explícito)
  // e a unidade coincide com `familyDefaults.base_unit`, preserva a taxa física per capita da família!
  const persistedPerCapita = sanitizePerCapitaDailyConsumption(
    node.per_capita_daily_consumption,
  );
  const perCapitaDailyConsumption =
    persistedPerCapita !== undefined && persistedBaseUnit === baseUnit
      ? persistedPerCapita
      : persistedPerCapita !== undefined && !persistedBaseUnit
        ? persistedPerCapita
        : baseUnit === familyDefaults.base_unit
          ? familyDefaults.per_capita_daily_consumption
          : roundClean(typicalNetQuantityBase / 30, 5);

  const persistedBasis = node.dimensional_profile?.price_basis;
  const validPersistedBasis: PriceBasis | undefined =
    persistedBasis === 'PER_PACK' ||
    persistedBasis === 'PER_WEIGHT' ||
    persistedBasis === 'PER_VOLUME'
      ? persistedBasis
      : undefined;

  const expectedPriceBasis: PriceBasis =
    baseUnit === 'l'
      ? 'PER_VOLUME'
      : validPersistedBasis && !(validPersistedBasis === 'PER_VOLUME')
        ? validPersistedBasis
        : familyDefaults.expected_price_basis;

  const dimensionalUnit: DimensionalUnit = toDimensionalUnit(baseUnit);
  const typicalUnitWeightKg =
    baseUnit === 'kg'
      ? typicalNetQuantityBase
      : typeof node.dimensional_profile?.typical_unit_weight_kg === 'number' &&
          Number.isFinite(node.dimensional_profile.typical_unit_weight_kg) &&
          node.dimensional_profile.typical_unit_weight_kg >= 0.005
        ? roundClean(node.dimensional_profile.typical_unit_weight_kg, 3)
        : undefined;

  const brandSensitivity =
    sanitizeBrandSensitivity(node.brand_sensitivity) ?? familyDefaults.brand_sensitivity;
  const culinaryFormClass =
    sanitizeCulinaryFormClass(node.culinary_form_class) ?? familyDefaults.culinary_form_class;

  const explicitRulerDim =
    typeof node.basal_config?.ruler_dimension === 'string'
      ? node.basal_config.ruler_dimension.trim()
      : null;
  const rulerDimension = inferRulerDimensionForNode(key, macro, combined, explicitRulerDim);
  const consumerScope =
    sanitizeConsumerScope(node.consumer_scope) ??
    inferConsumerScope(key, macro, combined, rulerDimension);
  const isHouseholdCleaningSublinear = inferIsHouseholdCleaningSublinear(key, macro, combined);
  const isCulinaryKitchenModulated = inferIsCulinaryKitchenModulated(key, macro, sub, combined);

  // Teto biológico de 21 dias RESTRITO EXCLUSIVAMENTE aos 4 grupos perecíveis frescos não congeláveis
  const shelfLifeEval = evaluateBiologicalShelfLifeCap({
    productTypeKey: key,
    categoriaMacro: node.categoria_macro ?? '',
    subcategoria: node.subcategoria ?? '',
    ondeGuardamosEfetivo: node.onde_guardamos_efetivo ?? '',
    displayName: node.produto_generico ?? node.product_type_label ?? '',
  });
  const isFreshNonFreezablePerishable = shelfLifeEval.maxShelfLifeDays === 21;
  const maxCycleDays = isFreshNonFreezablePerishable
    ? PHYSICAL_FRESH_PERISHABLE_MAX_CYCLE_DAYS
    : PHYSICAL_GENERAL_MAX_CYCLE_DAYS;

  const partialSpec = {
    typical_net_quantity_base: typicalNetQuantityBase,
    per_capita_daily_consumption: perCapitaDailyConsumption,
    consumer_scope: consumerScope,
    is_household_cleaning_sublinear: isHouseholdCleaningSublinear,
    min_cycle_days: PHYSICAL_MIN_CYCLE_DAYS,
    max_cycle_days: maxCycleDays,
  };

  const defaultBasalDays2p = deriveTwoAdultReferenceBasalDays(partialSpec);

  return {
    product_type_key: key,
    base_unit: baseUnit,
    typical_net_quantity_base: typicalNetQuantityBase,
    expected_price_basis: expectedPriceBasis,
    dimensional_unit: dimensionalUnit,
    ...(typicalUnitWeightKg !== undefined ? { typical_unit_weight_kg: typicalUnitWeightKg } : {}),
    per_capita_daily_consumption: perCapitaDailyConsumption,
    consumption_base_unit: baseUnit,
    brand_sensitivity: brandSensitivity,
    culinary_form_class: culinaryFormClass,
    consumer_scope: consumerScope,
    is_household_cleaning_sublinear: isHouseholdCleaningSublinear,
    is_culinary_kitchen_modulated: isCulinaryKitchenModulated,
    ruler_dimension: rulerDimension,
    min_cycle_days: PHYSICAL_MIN_CYCLE_DAYS,
    max_cycle_days: maxCycleDays,
    is_fresh_non_freezable_perishable: isFreshNonFreezablePerishable,
    default_basal_days_2p: defaultBasalDays2p,
  };
}
