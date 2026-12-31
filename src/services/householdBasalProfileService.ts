import {
  applyFeedbackAndDecayToCycleAnchor,
  evaluateBiologicalShelfLifeCap,
  extractPackageNetVolume,
  type Motor3PreferenceContext,
} from '../engines/repurchase.ts';
import {
  isValidCanonicalProductTypeKey,
  normalizeCategoriaMacro,
} from '../engines/taxonomy.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import { lookupFunctionalFamily } from '../engines/functionalFamilies.ts';
import {
  computePhysicalHouseholdBasalCycle,
  inferPhysicalTaxonomySpecForNode,
  type PhysicalCycleComputationResult,
  type PhysicalTaxonomySpec,
} from '../engines/taxonomyPhysicalConsumption.ts';

export const BASAL_V6_HORIZON_WEEKS = 8;
export const BASAL_V6_HORIZON_DAYS = BASAL_V6_HORIZON_WEEKS * 7; // 56 dias
const MIN_CYCLE_DAYS = 1;
const MAX_CYCLE_DAYS = 180;

export type BrandPriceProfileLabel =
  | 'Mais barato'
  | 'Melhor custo-benefício'
  | 'Marcas favoritas';

export const DIETARY_PREFERENCE_CODES = [
  'pref_sugar_free',
  'pref_whole_grain',
  'pref_lactose_reduced',
  'pref_organic',
] as const;

export type DietaryPreferenceCode = (typeof DIETARY_PREFERENCE_CODES)[number];

export const STRICT_MEDICAL_RESTRICTION_CODES = [
  'strict_diabetic',
  'strict_celiac_gluten',
  'strict_lactose_allergy',
  'strict_vegan',
  'strict_vegetarian',
  'strict_vegan_vegetarian',
] as const;

export type StrictMedicalRestrictionCode = (typeof STRICT_MEDICAL_RESTRICTION_CODES)[number];

export interface MedicalRestrictionEntry {
  code: StrictMedicalRestrictionCode;
  affectedCount: number;
}

export type BasalMemberScope = 'full_household' | 'shared_regular' | 'dedicated_member';

export interface HouseholdCompositionV6 {
  adultMen: number;
  adultWomen: number;
  adultsTotal: number;
  children: number;
  babies: number;
  dogs: number;
  cats: number;
  label: string;
}

export interface HouseholdRulerRatingsV6 {
  breakfast: number | null;
  homeOffice: number | null;
  fitness: number | null;
  sweets: number | null;
  coffee: number | null;
  water: number | null;
  soda: number | null;
  juice: number | null;
  beer: number | null;
  wine: number | null;
}

export interface BasalCartItemNormalized {
  product_type_key: string;
  produto_generico: string;
  product_type_label: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: string;
  adjusted_cycle_days: number;
  has_explicit_cycle_days: boolean;
  dose: number;
  unit: string;
  final_score: number | null;
  ruler_rating: number | null;
  explicitly_blocked: boolean;
  selected_sku: string | null;
  dietary_preference_tags?: DietaryPreferenceCode[];
  strict_medical_tags?: StrictMedicalRestrictionCode[];
  member_scope?: BasalMemberScope;
  affected_members_count?: number | null;
  total_household_humans?: number;
  justificativa_perfil?: string | null;
  pof_block?: string | null;
  priority_tier?: BasalPriorityTier;
  metric_doc_id?: string | null;
}

export type HouseholdCompositionArchetype =
  | 'family_with_children'
  | 'family_with_baby'
  | 'solo'
  | 'couple_no_children'
  | 'adults_group';

export type BasalPriorityTier =
  | 'profile_priority'
  | 'core_non_food_top7'
  | 'core_universal'
  | 'standard';

export interface HouseholdBasalSummaryV6 {
  onboarding_version: string;
  is_basal_v6: boolean;
  completed_at: string | null;
  composition: HouseholdCompositionV6;
  total_humans?: number;
  composition_archetype?: HouseholdCompositionArchetype;
  shopping_frequency: string | null;
  kitchen_usage: string | null;
  dietary_rules: string[];
  lifestyle_preferences: DietaryPreferenceCode[];
  medical_restrictions: MedicalRestrictionEntry[];
  brand_price_preference: BrandPriceProfileLabel | string | null;
  basal_cart_count: number;
  elastic_quotas: Record<string, number>;
  ruler_ratings: HouseholdRulerRatingsV6;
  zero_blocked_dimensions: string[];
}

export interface ParsedHouseholdBasalProfileV6 {
  raw: Record<string, unknown>;
  summary: HouseholdBasalSummaryV6;
  basalCartItems: BasalCartItemNormalized[];
  explicitBlockedKeys: Set<string>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function stripDiacritics(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeToken(text: string): string {
  return stripDiacritics(text).toLowerCase().trim();
}

function readStr(record: Record<string, unknown> | null, keys: ReadonlyArray<string>): string {
  if (!record) return '';
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function readNum(record: Record<string, unknown> | null, keys: ReadonlyArray<string>): number | null {
  if (!record) return null;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val.replace(',', '.').trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function readNonNegativeInt(
  record: Record<string, unknown> | null,
  keys: ReadonlyArray<string>,
): number | null {
  const n = readNum(record, keys);
  if (n === null) return null;
  return Math.max(0, Math.round(n));
}

function readRulerRating(
  record: Record<string, unknown> | null,
  keys: ReadonlyArray<string>,
): number | null {
  const n = readNum(record, keys);
  if (n === null) return null;
  const rounded = Math.round(n);
  if (rounded < 0 || rounded > 3) return null;
  return rounded;
}

export function parseTimestampToIso(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    if (typeof rec.toDate === 'function') {
      try {
        const d = (rec.toDate as () => Date)();
        if (Number.isFinite(d.getTime())) return d.toISOString();
      } catch {
        return null;
      }
    }
    if (typeof rec._seconds === 'number') {
      return new Date(rec._seconds * 1000).toISOString();
    }
    if (typeof rec.seconds === 'number') {
      return new Date(rec.seconds * 1000).toISOString();
    }
  }
  return null;
}

function normalizeShoppingFrequency(raw: string): string | null {
  if (!raw) return null;
  const norm = normalizeToken(raw);
  if (
    norm.includes('toda semana') ||
    norm === 'semanal' ||
    norm === 'weekly' ||
    norm === '7' ||
    norm === '7d'
  ) {
    return 'Toda semana';
  }
  if (
    norm.includes('15 dias') ||
    norm.includes('quinzen') ||
    norm === 'biweekly' ||
    norm === '14' ||
    norm === '15'
  ) {
    return 'A cada 15 dias';
  }
  if (
    norm.includes('uma vez por mes') ||
    norm.includes('mensal') ||
    norm === 'monthly' ||
    norm === '30' ||
    norm === '30d'
  ) {
    return 'Uma vez por mês';
  }
  return raw;
}

function normalizeKitchenUsage(raw: string): string | null {
  if (!raw) return null;
  const norm = normalizeToken(raw);
  if (
    norm.includes('quase todo dia') ||
    norm.includes('fogao_alto') ||
    norm.includes('fogao alto') ||
    norm === 'daily' ||
    norm === 'high'
  ) {
    return 'Cozinho quase todo dia';
  }
  if (
    norm.includes('algumas vezes') ||
    norm.includes('equilibr') ||
    norm === 'sometimes' ||
    norm === 'medium'
  ) {
    return 'Cozinho algumas vezes por semana';
  }
  if (
    norm.includes('delivery') ||
    norm.includes('praticidade') ||
    norm.includes('uso pouco') ||
    norm.includes('prontos') ||
    norm === 'low' ||
    norm === 'rarely'
  ) {
    return 'Uso pouco / mais delivery e prontos';
  }
  return raw;
}

function normalizeDietaryRuleLabel(raw: string): string | null {
  const norm = normalizeToken(raw);
  if (!norm || norm === 'nenhuma' || norm === 'none' || norm === 'nao' || norm === 'n/a') {
    return null;
  }
  if (norm.includes('lactose')) return 'Sem lactose';
  if (norm.includes('acucar') || norm.includes('sugar') || norm.includes('diet') || norm.includes('zero')) {
    return 'Sem açúcar';
  }
  if (norm.includes('integral') || norm.includes('whole')) return 'Integral';
  if (norm.includes('organic')) return 'Orgânico';
  if (norm.includes('vegetar')) return 'Vegetariana';
  if (norm.includes('vegan')) return 'Vegana';
  if (norm.includes('gluten') || norm.includes('celiac')) return 'Sem glúten';
  if (norm.includes('diabet')) return 'Diabético';
  return raw.trim();
}

const DIETARY_PREFERENCE_SET = new Set<string>(DIETARY_PREFERENCE_CODES);
const STRICT_MEDICAL_SET = new Set<string>(STRICT_MEDICAL_RESTRICTION_CODES);

export function normalizeDietaryPreferenceCode(raw: unknown): DietaryPreferenceCode | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (DIETARY_PREFERENCE_SET.has(trimmed)) {
    return trimmed as DietaryPreferenceCode;
  }
  const norm = normalizeToken(raw);
  if (!norm || norm === 'nenhuma' || norm === 'none') return null;
  if (norm.includes('acucar') || norm.includes('sugar') || norm.includes('low carb') || norm.includes('low_carb') || norm.includes('baixa caloria') || norm.includes('zero') || norm.includes('diet')) {
    return 'pref_sugar_free';
  }
  if (norm.includes('integral') || norm.includes('whole')) {
    return 'pref_whole_grain';
  }
  if (norm.includes('lactose')) {
    return 'pref_lactose_reduced';
  }
  if (norm.includes('organic')) {
    return 'pref_organic';
  }
  return null;
}

export function formatStrictMedicalRestrictionLabel(
  code: StrictMedicalRestrictionCode,
): string {
  switch (code) {
    case 'strict_lactose_allergy':
      return 'Alergia / Intolerância à lactose';
    case 'strict_celiac_gluten':
      return 'Celíaco / Sem glúten';
    case 'strict_diabetic':
      return 'Diabético (Sem açúcar)';
    case 'strict_vegan':
      return 'Vegana';
    case 'strict_vegetarian':
      return 'Vegetariana';
    case 'strict_vegan_vegetarian':
      return 'Vegana / Vegetariana';
  }
}

export function normalizeStrictMedicalRestrictionCode(
  raw: unknown,
): StrictMedicalRestrictionCode | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (STRICT_MEDICAL_SET.has(trimmed)) {
    return trimmed as StrictMedicalRestrictionCode;
  }
  const norm = normalizeToken(raw);
  if (!norm || norm === 'nenhuma' || norm === 'none') return null;
  if (norm.includes('diabet')) return 'strict_diabetic';
  if (norm.includes('celiac') || norm.includes('gluten')) return 'strict_celiac_gluten';
  if (norm.includes('lactose') || norm.includes('aplv')) return 'strict_lactose_allergy';
  if (norm.includes('vegan') && !norm.includes('vegetar')) {
    return 'strict_vegan';
  }
  if (norm.includes('vegetar') || norm.includes('sem carne')) {
    return 'strict_vegetarian';
  }
  if (norm.includes('vegan')) {
    return 'strict_vegan';
  }
  return null;
}

function normalizeBrandPricePreference(raw: string): BrandPriceProfileLabel | string | null {
  if (!raw) return null;
  const norm = normalizeToken(raw);
  if (
    norm.includes('mais barato') ||
    norm.includes('cheapest') ||
    norm.includes('econom') ||
    norm === 'price' ||
    norm === 'budget' ||
    norm === 'tier_1' ||
    norm === 'low'
  ) {
    return 'Mais barato';
  }
  if (
    norm.includes('custo-beneficio') ||
    norm.includes('custo beneficio') ||
    norm.includes('best_value') ||
    norm.includes('best value') ||
    norm.includes('value') ||
    norm.includes('balanced') ||
    norm === 'tier_2' ||
    norm === 'mid'
  ) {
    return 'Melhor custo-benefício';
  }
  if (
    norm.includes('marcas favoritas') ||
    norm.includes('marca favorita') ||
    norm.includes('favorite_brand') ||
    norm.includes('premium') ||
    norm === 'brand' ||
    norm === 'tier_3' ||
    norm === 'high'
  ) {
    return 'Marcas favoritas';
  }
  return raw;
}

function formatCompositionLabel(comp: Omit<HouseholdCompositionV6, 'label'>): string {
  const parts: string[] = [];
  if (comp.adultsTotal > 0) {
    const adultWord = comp.adultsTotal === 1 ? 'adulto' : 'adultos';
    if (comp.adultMen > 0 || comp.adultWomen > 0) {
      const subParts: string[] = [];
      if (comp.adultMen > 0) subParts.push(`${comp.adultMen}H`);
      if (comp.adultWomen > 0) subParts.push(`${comp.adultWomen}M`);
      parts.push(`${comp.adultsTotal} ${adultWord} (${subParts.join(', ')})`);
    } else {
      parts.push(`${comp.adultsTotal} ${adultWord}`);
    }
  }
  if (comp.children > 0) {
    parts.push(`${comp.children} ${comp.children === 1 ? 'criança' : 'crianças'}`);
  }
  if (comp.babies > 0) {
    parts.push(`${comp.babies} ${comp.babies === 1 ? 'bebê' : 'bebês'}`);
  }
  if (comp.dogs > 0) {
    parts.push(`${comp.dogs} ${comp.dogs === 1 ? 'cão' : 'cães'}`);
  }
  if (comp.cats > 0) {
    parts.push(`${comp.cats} ${comp.cats === 1 ? 'gato' : 'gatos'}`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Não informada';
}

function extractDietaryRules(
  answers: Record<string, unknown> | null,
  root: Record<string, unknown>,
): string[] {
  const collected: string[] = [];
  const seen = new Set<string>();

  const pushRule = (val: unknown) => {
    if (typeof val !== 'string') return;
    const normalized = normalizeDietaryRuleLabel(val);
    if (!normalized) return;
    const key = normalizeToken(normalized);
    if (!seen.has(key)) {
      seen.add(key);
      collected.push(normalized);
    }
  };

  for (const source of [answers, root]) {
    if (!source) continue;
    for (const arrKey of ['dietaryRules', 'dietRules', 'regrasAlimentares', 'regras_alimentares']) {
      const arr = source[arrKey];
      if (Array.isArray(arr)) {
        for (const entry of arr) pushRule(entry);
      }
    }
    for (const singleKey of [
      'dietRule1',
      'dietaryRule1',
      'regraAlimentar1',
      'regra_alimentar_1',
      'dietRule2',
      'dietaryRule2',
      'regraAlimentar2',
      'regra_alimentar_2',
      'regraAlimentar',
      'dietRule',
    ]) {
      pushRule(source[singleKey]);
    }
  }

  return collected;
}

function extractLifestyleAndMedicalDietaryProfile(params: {
  answers: Record<string, unknown> | null;
  root: Record<string, unknown>;
  legacyDietaryRules: ReadonlyArray<string>;
  totalHumans: number;
}): {
  lifestylePreferences: DietaryPreferenceCode[];
  medicalRestrictions: MedicalRestrictionEntry[];
} {
  const { answers, root, legacyDietaryRules, totalHumans } = params;
  const safeHumans = Math.max(1, totalHumans);
  const prefSet = new Set<DietaryPreferenceCode>();
  const medicalMap = new Map<StrictMedicalRestrictionCode, number>();

  let hasExplicitMedicalField = false;

  for (const source of [answers, root]) {
    if (!source) continue;

    for (const prefKey of [
      'lifestylePreferences',
      'lifestyle_preferences',
      'dietaryPreferences',
      'dietary_preferences',
      'preferenciasAlimentares',
      'preferencias_alimentares',
    ]) {
      const arr = source[prefKey];
      if (Array.isArray(arr)) {
        for (const entry of arr) {
          const code = normalizeDietaryPreferenceCode(entry);
          if (code) prefSet.add(code);
        }
      }
    }

    for (const medKey of [
      'medicalRestrictions',
      'medical_restrictions',
      'strictMedicalRestrictions',
      'strict_medical_restrictions',
      'memberRestrictions',
      'member_restrictions',
      'restricoesMedicas',
      'restricoes_medicas',
    ]) {
      const rawList = source[medKey];
      if (Array.isArray(rawList)) {
        if (rawList.length > 0) {
          hasExplicitMedicalField = true;
        }
        for (const entry of rawList) {
          if (typeof entry === 'string') {
            const code = normalizeStrictMedicalRestrictionCode(entry);
            if (code) {
              medicalMap.set(code, Math.max(medicalMap.get(code) ?? 0, safeHumans));
            }
            continue;
          }
          const rec = asRecord(entry);
          if (!rec) continue;
          const code = normalizeStrictMedicalRestrictionCode(
            rec.key ?? rec.code ?? rec.restriction ?? rec.condition ?? rec.type,
          );
          if (!code) continue;
          const rawCount = readNum(rec, [
            'affectedResidents',
            'affected_residents',
            'affectedCount',
            'affected_count',
            'membersCount',
            'members_count',
            'count',
            'moradoresAfetados',
            'moradores_afetados',
          ]);
          const affectedCount =
            rawCount === null ? safeHumans : Math.max(0, Math.min(safeHumans, Math.round(rawCount)));
          if (affectedCount <= 0) continue;
          medicalMap.set(code, Math.max(medicalMap.get(code) ?? 0, affectedCount));
        }
      }
    }
  }

  // Retrocompatibilidade: valores legados de regraAlimentar1/regraAlimentar2 sem flag médica
  // mapeiam para DIETARY_PREFERENCE (exceto Vegetariana/Vegana que excluem carnes/derivados,
  // e Sem glúten/Diabético legados quando não há medicalRestrictions explícito).
  for (const rule of legacyDietaryRules) {
    const norm = normalizeToken(rule);
    if (norm.includes('vegan') && !norm.includes('vegetar')) {
      if (!medicalMap.has('strict_vegan') && !medicalMap.has('strict_vegan_vegetarian')) {
        medicalMap.set('strict_vegan', safeHumans);
      }
      continue;
    }
    if (norm.includes('vegetar')) {
      if (
        !medicalMap.has('strict_vegetarian') &&
        !medicalMap.has('strict_vegan') &&
        !medicalMap.has('strict_vegan_vegetarian')
      ) {
        medicalMap.set('strict_vegetarian', safeHumans);
      }
      continue;
    }
    if (!hasExplicitMedicalField && (norm.includes('gluten') || norm.includes('celiac'))) {
      if (!medicalMap.has('strict_celiac_gluten')) {
        medicalMap.set('strict_celiac_gluten', safeHumans);
      }
      continue;
    }
    if (!hasExplicitMedicalField && norm.includes('diabet')) {
      if (!medicalMap.has('strict_diabetic')) {
        medicalMap.set('strict_diabetic', safeHumans);
      }
      continue;
    }
    const prefCode = normalizeDietaryPreferenceCode(rule);
    if (prefCode) {
      prefSet.add(prefCode);
    }
  }

  const lifestylePreferences = DIETARY_PREFERENCE_CODES.filter((c) => prefSet.has(c));
  const medicalRestrictions: MedicalRestrictionEntry[] = [];
  for (const code of STRICT_MEDICAL_RESTRICTION_CODES) {
    const count = medicalMap.get(code);
    if (count && count > 0) {
      medicalRestrictions.push({ code, affectedCount: Math.min(safeHumans, count) });
    }
  }

  return { lifestylePreferences, medicalRestrictions };
}

function defaultCycleDaysFromFrequency(frequencyLabel: string | null): number {
  if (frequencyLabel === 'Toda semana') return 7;
  if (frequencyLabel === 'Uma vez por mês') return 30;
  return 15;
}

function normalizeBasalCartItem(
  rawEntry: unknown,
  fallbackCycleDays: number,
): BasalCartItemNormalized | null {
  const rec = asRecord(rawEntry);
  if (!rec) return null;

  const rawKey = readStr(rec, [
    'product_type_key',
    'productTypeKey',
    'node_key',
    'nodeKey',
    'canonical_key',
    'canonicalKey',
    'key',
    'id',
  ]);
  if (!rawKey) return null;

  const produtoGenerico =
    readStr(rec, [
      'produto_generico',
      'produtoGenerico',
      'product_type_label',
      'productTypeLabel',
      'genericName',
      'label',
      'name',
      'nome',
    ]) || rawKey;

  const productTypeLabel =
    readStr(rec, ['product_type_label', 'productTypeLabel', 'label', 'produto_generico']) ||
    produtoGenerico;

  const rawMacro = readStr(rec, ['categoria_macro', 'categoriaMacro', 'macro', 'category']);
  const categoriaMacro = normalizeCategoriaMacro(rawMacro) ?? rawMacro;
  const subcategoria = readStr(rec, ['subcategoria', 'subcategory']);
  const ondeGuardamos = readStr(rec, [
    'onde_guardamos_efetivo',
    'ondeGuardamosEfetivo',
    'onde_guardamos',
    'ondeGuardamos',
    'comodo',
    'room',
    'storageRoom',
  ]);

  const rawCycle = readNum(rec, [
    'adjustedCycleDays',
    'adjusted_cycle_days',
    'cycleDays',
    'cycle_days',
    'cicloEstimadoDias',
    'ciclo_estimado_dias',
    'ciclo_ajustado_dias',
    'ciclo_dias',
    'ciclo_medio_dias',
    'estimated_cycle_days',
    'baseCycleDays',
    'base_cycle_days',
  ]);
  const adjustedCycleDays = Math.max(
    MIN_CYCLE_DAYS,
    Math.min(
      MAX_CYCLE_DAYS,
      Math.round(rawCycle !== null && rawCycle > 0 ? rawCycle : fallbackCycleDays),
    ),
  );

  const rawDose = readNum(rec, [
    'dose',
    'recommendedQty',
    'recommended_qty',
    'recommendedQuantity',
    'recommended_quantity',
    'quantidadeSugerida',
    'quantidade_sugerida',
    'quantity',
    'quantidade',
    'qty',
    'unitsPerCycle',
    'units_per_cycle',
  ]);
  const dose = rawDose !== null && rawDose >= 0 ? Number(rawDose.toFixed(3)) : 1;

  const unit = readStr(rec, ['unit', 'unidade', 'unidade_efetiva', 'unidadeEfetiva']) || 'UN';
  const finalScore = readNum(rec, ['finalScore', 'final_score', 'score', 'rankScore']);
  const rulerRating = readRulerRating(rec, [
    'rulerRating',
    'ruler_rating',
    'rating',
    'rulerValue',
    'ruler_value',
    'regua',
    'nota',
  ]);

  const explicitlyBlocked =
    rec.blocked === true ||
    rec.excluded === true ||
    rec.blockedByZero === true ||
    rec.blocked_by_zero === true ||
    rulerRating === 0 ||
    (rawDose !== null && rawDose === 0);

  const skuObj = asRecord(rec.selectedSku ?? rec.selected_sku ?? rec.skuSelecionado ?? rec.sku_selecionado ?? rec.sku);
  const selectedSku =
    readStr(rec, ['selectedSkuName', 'skuName', 'sku_name']) ||
    (typeof rec.selectedSku === 'string' ? rec.selectedSku.trim() : '') ||
    (typeof rec.skuSelecionado === 'string' ? rec.skuSelecionado.trim() : '') ||
    readStr(skuObj, ['name', 'nome', 'title', 'commercial_name', 'sku']) ||
    null;

  const rawPrefTags = Array.isArray(rec.dietary_preference_tags)
    ? rec.dietary_preference_tags
    : Array.isArray(rec.dietaryPreferenceTags)
      ? rec.dietaryPreferenceTags
      : [];
  const dietaryPrefTags = Array.from(
    new Set(
      rawPrefTags
        .map((t) => normalizeDietaryPreferenceCode(t))
        .filter((t): t is DietaryPreferenceCode => t !== null),
    ),
  );

  const rawMedicalTags = Array.isArray(rec.strict_medical_tags)
    ? rec.strict_medical_tags
    : Array.isArray(rec.strictMedicalTags)
      ? rec.strictMedicalTags
      : [];
  const strictMedicalTags = Array.from(
    new Set(
      rawMedicalTags
        .map((t) => normalizeStrictMedicalRestrictionCode(t))
        .filter((t): t is StrictMedicalRestrictionCode => t !== null),
    ),
  );

  const rawMemberScope = readStr(rec, ['member_scope', 'memberScope']);
  const memberScope: BasalMemberScope | undefined =
    rawMemberScope === 'full_household' ||
    rawMemberScope === 'shared_regular' ||
    rawMemberScope === 'dedicated_member'
      ? rawMemberScope
      : undefined;

  const affectedMembersCount = readNonNegativeInt(rec, [
    'affected_members_count',
    'affectedMembersCount',
  ]);
  const totalHouseholdHumans = readNonNegativeInt(rec, [
    'total_household_humans',
    'totalHouseholdHumans',
  ]);
  const justificativaPerfil =
    readStr(rec, ['justificativa_perfil', 'justificativaPerfil', 'motivoSelecao', 'motivo_selecao']) ||
    null;
  const pofBlock = readStr(rec, ['pof_block', 'basal_pof_block', 'pofBlock']) || null;
  const metricDocId = readStr(rec, ['metric_doc_id', 'metricDocId']) || null;

  return {
    product_type_key: rawKey,
    produto_generico: produtoGenerico,
    product_type_label: productTypeLabel,
    categoria_macro: categoriaMacro,
    subcategoria,
    onde_guardamos_efetivo: ondeGuardamos,
    adjusted_cycle_days: adjustedCycleDays,
    has_explicit_cycle_days: rawCycle !== null && rawCycle > 0,
    dose,
    unit,
    final_score: finalScore !== null ? Number(finalScore.toFixed(2)) : null,
    ruler_rating: rulerRating,
    explicitly_blocked: explicitlyBlocked,
    selected_sku: selectedSku,
    ...(dietaryPrefTags.length > 0 ? { dietary_preference_tags: dietaryPrefTags } : {}),
    ...(strictMedicalTags.length > 0 ? { strict_medical_tags: strictMedicalTags } : {}),
    ...(memberScope ? { member_scope: memberScope } : {}),
    ...(affectedMembersCount !== null ? { affected_members_count: affectedMembersCount } : {}),
    ...(totalHouseholdHumans !== null && totalHouseholdHumans > 0
      ? { total_household_humans: totalHouseholdHumans }
      : {}),
    ...(justificativaPerfil ? { justificativa_perfil: justificativaPerfil } : {}),
    ...(pofBlock ? { pof_block: pofBlock } : {}),
    ...(metricDocId ? { metric_doc_id: metricDocId } : {}),
  };
}

/**
 * Calcula o multiplicador conceitual de ciclo basal (base: residência de 2 adultos-equivalentes)
 * a partir da composição familiar (`adultos + 0.65*crianças + 0.35*bebês`) e da régua de intensidade
 * do item/perfil (`1 = baixo -> 1.25x`, `2 = moderado -> 1.0x`, `3 = alto -> 0.80x`).
 * Valores menores significam consumo mais rápido (ciclo menor); maiores, ciclo mais longo.
 */
export function computeHouseholdBasalCycleMultiplier(
  profile: ParsedHouseholdBasalProfileV6,
  item: Pick<BasalCartItemNormalized, 'ruler_rating'>,
): number {
  const comp = profile.summary.composition;
  const effectivePersons = Math.max(
    1,
    comp.adultsTotal + comp.children * 0.65 + comp.babies * 0.35,
  );
  // Base de referência = 2.0 adultos-equivalentes (multiplicador 1.0)
  const sizeMultiplier = Math.max(0.55, Math.min(1.5, 2.0 / effectivePersons));

  let rulerMultiplier = 1.0;
  if (item.ruler_rating === 1) {
    rulerMultiplier = 1.25;
  } else if (item.ruler_rating === 3) {
    rulerMultiplier = 0.8;
  }

  return Math.max(0.45, Math.min(1.85, Number((sizeMultiplier * rulerMultiplier).toFixed(3))));
}

/**
 * Classificação conceitual do arquétipo domiciliar a partir da composição familiar do onboarding v6.
 * 100% estrutural (sem marcas, produtos ou GTINs).
 */
export function classifyHouseholdCompositionArchetype(
  composition: Pick<HouseholdCompositionV6, 'adultsTotal' | 'children' | 'babies'>,
): HouseholdCompositionArchetype {
  // Infantil escolar só é ativado quando há crianças (> 0), jamais confundido com bebês de colo
  if ((composition.children ?? 0) > 0) {
    return 'family_with_children';
  }
  if ((composition.babies ?? 0) > 0) {
    return 'family_with_baby';
  }
  if ((composition.adultsTotal ?? 0) === 1) {
    return 'solo';
  }
  if ((composition.adultsTotal ?? 0) === 2) {
    return 'couple_no_children';
  }
  return 'adults_group';
}

/**
 * Calibração empírica do Basal V6 por composição familiar (POF IBGE — SP renda alta).
 * Todas as referências são exclusivamente chaves canônicas da `product_taxonomy` ativa.
 */
export const POF_CHILDREN_WHOLE_MILK_KEY = 'leites__leite_integral';
export const POF_CHILDREN_WHOLE_MILK_VOLUME_MULTIPLIER = 1.5;
export const POF_SOLO_HEAVY_CLEANING_CYCLE_MULTIPLIER = 1.5;
export const POF_SOLO_HEAVY_CLEANING_MIN_CYCLE_DAYS = 35;

/** Bloco Lanche & Café Infantil ativado/elevado para Família com Crianças */
export const POF_CHILDREN_SNACK_BREAKFAST_KEYS: ReadonlySet<string> = new Set([
  'biscoitos_e_snacks__biscoito_doce',
  'biscoitos_e_snacks__cookie',
  'sucos__suco_pronto',
  'sucos__suco_integral',
  'iogurtes__iogurte',
  'iogurtes__iogurte_natural',
  'queijos__queijo_mussarela',
  'frios_embutidos_e_pates__presunto',
  'frios_embutidos_e_pates__peito_de_peru',
  'laticinios_uht__leite_condensado',
  'paes__bisnaguinha',
  'laticinios__leite_fermentado',
]);

/** Bloco Praticidade & Café Rápido priorizado para Mora Sozinho */
export const POF_SOLO_PRACTICAL_KEYS: ReadonlySet<string> = new Set([
  'aguas__agua_de_coco',
  'leites__leite_desnatado',
  'ovos__ovo_branco',
  'iogurtes__iogurte',
  'iogurtes__iogurte_natural',
]);

/** Itens de limpeza pesada com ciclo inicial alongado para Mora Sozinho */
export const POF_SOLO_HEAVY_CLEANING_KEYS: ReadonlySet<string> = new Set([
  'lava_loucas__detergente_liquido',
  'lavanderia__sabao_em_po',
  'alvejantes_e_desinfetantes__agua_sanitaria',
  'lavanderia__amaciante',
]);

/** Bloco Hortifrúti Culinário reforçado para Casal sem Filhos */
export const POF_COUPLE_CULINARY_PRODUCE_KEYS: ReadonlySet<string> = new Set([
  'legumes__tomate',
  'legumes__cebola',
  'frutas_citricas__limao_taiti',
  'legumes__cenoura',
  'legumes__batata',
]);

/** Top 7 não-alimentar de alto giro (Limpeza & Higiene Core) */
export const POF_NON_FOOD_TOP7_CORE_KEYS: ReadonlySet<string> = new Set([
  'papeis_sanitarios__papel_higienico',
  'lava_loucas__detergente_liquido',
  'lavanderia__sabao_em_po',
  'alvejantes_e_desinfetantes__agua_sanitaria',
  'papeis_domesticos__papel_toalha',
  'lavanderia__amaciante',
  'alvejantes_e_desinfetantes__desinfetante',
]);

/** Núcleo universal alimentar do Basal V6 */
export const POF_UNIVERSAL_FOOD_CORE_KEYS: ReadonlySet<string> = new Set([
  'graos_e_cereais__arroz_branco',
  'graos_e_cereais__feijao_carioca',
  'oleos_e_azeites__azeite_de_oliva',
  'cafes_e_chas__cafe_em_po',
  'acucares_e_adocantes__acucar',
  'leites__leite_integral',
  'ovos__ovo_branco',
  'paes__pao_de_forma_tradicional',
  'manteigas_e_margarinas__manteiga',
  'frutas__banana_nanica',
]);

export interface PofCanonicalBasalTemplate {
  product_type_key: string;
  produto_generico: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: string;
  default_basal_days: number;
  default_dose: number;
  unit: string;
}

export const POF_CANONICAL_BASAL_TEMPLATES: ReadonlyArray<PofCanonicalBasalTemplate> = [
  // Núcleo universal alimentar
  {
    product_type_key: 'graos_e_cereais__arroz_branco',
    produto_generico: 'Arroz Branco',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'graos_e_cereais__feijao_carioca',
    produto_generico: 'Feijão Carioca',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'oleos_e_azeites__azeite_de_oliva',
    produto_generico: 'Azeite de Oliva',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Óleos e Azeites',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'cafes_e_chas__cafe_em_po',
    produto_generico: 'Café em Pó',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 15,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'acucares_e_adocantes__acucar',
    produto_generico: 'Açúcar',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Açúcares e Adoçantes',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'leites__leite_integral',
    produto_generico: 'Leite Integral',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Leites',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'ovos__ovo_branco',
    produto_generico: 'Ovo Branco',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Ovos',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'paes__pao_de_forma_tradicional',
    produto_generico: 'Pão de Forma Tradicional',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'manteigas_e_margarinas__manteiga',
    produto_generico: 'Manteiga',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Manteigas e Margarinas',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'frutas__banana_nanica',
    produto_generico: 'Banana Nanica',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'KG',
  },

  // Top 7 Não-Alimentar (Limpeza & Higiene Core)
  {
    product_type_key: 'papeis_sanitarios__papel_higienico',
    produto_generico: 'Papel Higiênico',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Papéis Sanitários',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'lava_loucas__detergente_liquido',
    produto_generico: 'Detergente Líquido',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Lava-louças',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'lavanderia__sabao_em_po',
    produto_generico: 'Sabão em Pó',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'alvejantes_e_desinfetantes__agua_sanitaria',
    produto_generico: 'Água Sanitária',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Alvejantes e Desinfetantes',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'papeis_domesticos__papel_toalha',
    produto_generico: 'Papel Toalha',
    categoria_macro: 'Casa e utilidades',
    subcategoria: 'Papéis Domésticos',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'lavanderia__amaciante',
    produto_generico: 'Amaciante',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 30,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'alvejantes_e_desinfetantes__desinfetante',
    produto_generico: 'Desinfetante',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Alvejantes e Desinfetantes',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },

  // Bloco Lanche & Café Infantil (Família com Crianças)
  {
    product_type_key: 'biscoitos_e_snacks__biscoito_doce',
    produto_generico: 'Biscoito Doce',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'biscoitos_e_snacks__cookie',
    produto_generico: 'Cookie',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'sucos__suco_pronto',
    produto_generico: 'Suco Pronto',
    categoria_macro: 'Bebidas',
    subcategoria: 'Sucos',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'sucos__suco_integral',
    produto_generico: 'Suco Integral',
    categoria_macro: 'Bebidas',
    subcategoria: 'Sucos',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'iogurtes__iogurte',
    produto_generico: 'Iogurte',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Iogurtes',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 2,
    unit: 'UN',
  },
  {
    product_type_key: 'queijos__queijo_mussarela',
    produto_generico: 'Queijo Mussarela',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'frios_embutidos_e_pates__presunto',
    produto_generico: 'Presunto',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'frios_embutidos_e_pates__peito_de_peru',
    produto_generico: 'Peito de Peru',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'laticinios_uht__leite_condensado',
    produto_generico: 'Leite Condensado',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Laticínios UHT',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'paes__bisnaguinha',
    produto_generico: 'Bisnaguinha',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'laticinios__leite_fermentado',
    produto_generico: 'Leite Fermentado',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'UN',
  },

  // Bloco Praticidade & Café Rápido (Mora Sozinho)
  {
    product_type_key: 'aguas__agua_de_coco',
    produto_generico: 'Água de Coco',
    categoria_macro: 'Bebidas',
    subcategoria: 'Águas',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },
  {
    product_type_key: 'leites__leite_desnatado',
    produto_generico: 'Leite Desnatado',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Leites',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'UN',
  },

  // Bloco Hortifrúti Culinário (Casal sem Filhos)
  {
    product_type_key: 'legumes__tomate',
    produto_generico: 'Tomate',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
    default_dose: 1,
    unit: 'KG',
  },
  {
    product_type_key: 'legumes__cebola',
    produto_generico: 'Cebola',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'KG',
  },
  {
    product_type_key: 'frutas_citricas__limao_taiti',
    produto_generico: 'Limão Taiti',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas Cítricas',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'KG',
  },
  {
    product_type_key: 'legumes__cenoura',
    produto_generico: 'Cenoura',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'KG',
  },
  {
    product_type_key: 'legumes__batata',
    produto_generico: 'Batata',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
    default_dose: 1,
    unit: 'KG',
  },
];

export interface PofBasalItemCalibration {
  archetype: HouseholdCompositionArchetype;
  cycleDays: number;
  dose: number;
  volumeMultiplier: number;
  cycleAdjustmentFactor: number;
  priorityTier: BasalPriorityTier;
  priorityRank: number;
  pofBlock:
    | 'lanche_cafe_infantil'
    | 'praticidade_cafe_rapido'
    | 'limpeza_pesada_solo'
    | 'hortifruti_culinario'
    | 'limpeza_higiene_top7'
    | 'nucleo_universal'
    | null;
  isNonFoodTop7: boolean;
  isCoreOrProfileActivated: boolean;
}

/**
 * Verifica se uma chave pertence ao núcleo universal, Top 7 não-alimentar ou bloco ativado
 * para o arquétipo domiciliar (usado pela regra de corte do Basal inicial).
 */
export function isBasalKeyCoreOrProfileActivated(
  productTypeKey: string,
  archetype: HouseholdCompositionArchetype,
): boolean {
  const key = productTypeKey.trim().toLowerCase();
  if (!key) return false;
  if (
    POF_NON_FOOD_TOP7_CORE_KEYS.has(key) ||
    POF_UNIVERSAL_FOOD_CORE_KEYS.has(key) ||
    key === 'cafe__cafe_em_po'
  ) {
    return true;
  }
  if (archetype === 'family_with_children') {
    return POF_CHILDREN_SNACK_BREAKFAST_KEYS.has(key);
  }
  if (archetype === 'solo') {
    return POF_SOLO_PRACTICAL_KEYS.has(key);
  }
  if (archetype === 'couple_no_children') {
    return POF_COUPLE_CULINARY_PRODUCE_KEYS.has(key);
  }
  return POF_COUPLE_CULINARY_PRODUCE_KEYS.has(key);
}

/**
 * Calibra um item basal (ciclo inicial, dose/volume e prioridade) segundo a composição familiar
 * empiricamente ajustada pela POF IBGE (SP renda alta), respeitando overrides manuais de ciclo.
 */
export function calibrateBasalItemForHouseholdComposition(
  profile: ParsedHouseholdBasalProfileV6,
  item: Pick<BasalCartItemNormalized, 'product_type_key' | 'dose' | 'ruler_rating'>,
  baseCycleDays: number,
  hasCustomCycleOverride = false,
): PofBasalItemCalibration {
  const key = item.product_type_key.trim().toLowerCase();
  const archetype = classifyHouseholdCompositionArchetype(profile.summary.composition);
  const isNonFoodTop7 = POF_NON_FOOD_TOP7_CORE_KEYS.has(key);
  const isUniversalCore = POF_UNIVERSAL_FOOD_CORE_KEYS.has(key);

  let cycleDays = baseCycleDays;
  let dose = item.dose;
  let volumeMultiplier = 1;
  let cycleAdjustmentFactor = 1;
  let priorityTier: BasalPriorityTier = isNonFoodTop7
    ? 'core_non_food_top7'
    : isUniversalCore
      ? 'core_universal'
      : 'standard';
  let priorityRank = isNonFoodTop7 ? 85 : isUniversalCore ? 75 : 40;
  let pofBlock: PofBasalItemCalibration['pofBlock'] = isNonFoodTop7
    ? 'limpeza_higiene_top7'
    : isUniversalCore
      ? 'nucleo_universal'
      : null;

  if (archetype === 'family_with_children') {
    if (key === POF_CHILDREN_WHOLE_MILK_KEY) {
      volumeMultiplier = POF_CHILDREN_WHOLE_MILK_VOLUME_MULTIPLIER;
      dose = Number((item.dose * volumeMultiplier).toFixed(2));
      priorityTier = 'profile_priority';
      priorityRank = 98;
      pofBlock = 'lanche_cafe_infantil';
    } else if (POF_CHILDREN_SNACK_BREAKFAST_KEYS.has(key)) {
      priorityTier = 'profile_priority';
      priorityRank = 95;
      pofBlock = 'lanche_cafe_infantil';
    }
  } else if (archetype === 'solo') {
    if (POF_SOLO_HEAVY_CLEANING_KEYS.has(key)) {
      pofBlock = 'limpeza_pesada_solo';
      priorityTier = 'core_non_food_top7';
      priorityRank = 82;
      if (!hasCustomCycleOverride) {
        const lengthened = Math.max(
          POF_SOLO_HEAVY_CLEANING_MIN_CYCLE_DAYS,
          Math.round(baseCycleDays * POF_SOLO_HEAVY_CLEANING_CYCLE_MULTIPLIER),
        );
        cycleDays = Math.min(MAX_CYCLE_DAYS, lengthened);
        cycleAdjustmentFactor =
          baseCycleDays > 0 ? Number((cycleDays / baseCycleDays).toFixed(2)) : 1.5;
      }
    } else if (POF_SOLO_PRACTICAL_KEYS.has(key)) {
      priorityTier = 'profile_priority';
      priorityRank = 95;
      pofBlock = 'praticidade_cafe_rapido';
    }
  } else if (archetype === 'couple_no_children') {
    if (POF_COUPLE_CULINARY_PRODUCE_KEYS.has(key)) {
      priorityTier = 'profile_priority';
      priorityRank = 92;
      pofBlock = 'hortifruti_culinario';
    }
  }

  const isCoreOrProfileActivated = isBasalKeyCoreOrProfileActivated(key, archetype);

  return {
    archetype,
    cycleDays,
    dose,
    volumeMultiplier,
    cycleAdjustmentFactor,
    priorityTier,
    priorityRank,
    pofBlock,
    isNonFoodTop7,
    isCoreOrProfileActivated,
  };
}

/**
 * Gera (ou filtra via regra de corte) a cesta inicial do Basal V6 calibrada pela POF IBGE
 * de acordo com a composição familiar:
 * - Mantém estritamente núcleo universal + Top 7 não-alimentar + itens ativados pelo perfil;
 * - Deixa cauda longa fora do Basal inicial (para Descobertas ou histórico de NF);
 * - Respeita integralmente bloqueios de nota 0 e `basal_config`.
 */
export function buildPofCalibratedBasalCartItems(
  profile: ParsedHouseholdBasalProfileV6,
  options?: {
    candidateItems?: ReadonlyArray<BasalCartItemNormalized>;
    taxonomyBasalDaysByKey?: ReadonlyMap<string, number>;
    basalConfigByKey?: ReadonlyMap<string, BasalNodeRuleConfig>;
  },
): BasalCartItemNormalized[] {
  const archetype = classifyHouseholdCompositionArchetype(profile.summary.composition);
  const candidateByKey = new Map<string, BasalCartItemNormalized>();

  for (const item of options?.candidateItems ?? []) {
    const key = item.product_type_key.trim().toLowerCase();
    if (key) {
      candidateByKey.set(key, item);
    }
  }

  const targetKeys: string[] = [];
  const addedKeys = new Set<string>();
  const pushKey = (key: string) => {
    const k = key.trim().toLowerCase();
    if (!k || addedKeys.has(k)) return;
    addedKeys.add(k);
    targetKeys.push(k);
  };

  // 1. Itens ativados pelo perfil domiciliar (maior prioridade no mix)
  if (archetype === 'family_with_children') {
    for (const k of POF_CHILDREN_SNACK_BREAKFAST_KEYS) {
      pushKey(k);
    }
  } else if (archetype === 'solo') {
    for (const k of POF_SOLO_PRACTICAL_KEYS) {
      if (k !== 'iogurtes__iogurte_natural') pushKey(k);
    }
  } else {
    for (const k of POF_COUPLE_CULINARY_PRODUCE_KEYS) pushKey(k);
  }

  // 2. Núcleo universal alimentar (para Solo, substitui leite integral por desnatado quando aplicável,
  //    mantendo demais itens essenciais da casa)
  for (const k of POF_UNIVERSAL_FOOD_CORE_KEYS) {
    if (archetype === 'solo' && k === POF_CHILDREN_WHOLE_MILK_KEY) {
      continue;
    }
    pushKey(k);
  }

  // 3. Top 7 não-alimentar (Limpeza & Higiene Core)
  for (const k of POF_NON_FOOD_TOP7_CORE_KEYS) {
    pushKey(k);
  }

  const templateByKey = new Map<string, PofCanonicalBasalTemplate>(
    POF_CANONICAL_BASAL_TEMPLATES.map((tpl) => [tpl.product_type_key, tpl]),
  );

  const items: BasalCartItemNormalized[] = [];
  for (const key of targetKeys) {
    const existing = candidateByKey.get(key);
    const tpl = templateByKey.get(key);
    if (!existing && !tpl) continue;

    const rawBasalDays =
      options?.taxonomyBasalDaysByKey?.get(key) ??
      (existing?.has_explicit_cycle_days ? existing.adjusted_cycle_days : undefined) ??
      tpl?.default_basal_days ??
      defaultCycleDaysFromFrequency(profile.summary.shopping_frequency);

    const draftItem: BasalCartItemNormalized = existing
      ? { ...existing }
      : {
          product_type_key: tpl!.product_type_key,
          produto_generico: tpl!.produto_generico,
          product_type_label: tpl!.produto_generico,
          categoria_macro: tpl!.categoria_macro,
          subcategoria: tpl!.subcategoria,
          onde_guardamos_efetivo: tpl!.onde_guardamos_efetivo,
          adjusted_cycle_days: rawBasalDays,
          has_explicit_cycle_days: false,
          dose: tpl!.default_dose,
          unit: tpl!.unit,
          final_score: null,
          ruler_rating: null,
          explicitly_blocked: false,
          selected_sku: null,
        };

    const basalConfig = options?.basalConfigByKey?.get(key) ?? null;
    const zeroCheck = isBasalNodeBlockedByZeroRating(draftItem, profile, basalConfig);
    if (zeroCheck.blocked) {
      continue;
    }

    const householdMult = computeHouseholdBasalCycleMultiplier(profile, draftItem);
    const scaledCycle = draftItem.has_explicit_cycle_days
      ? draftItem.adjusted_cycle_days
      : Math.max(MIN_CYCLE_DAYS, Math.min(MAX_CYCLE_DAYS, Math.round(rawBasalDays * householdMult)));

    const calibration = calibrateBasalItemForHouseholdComposition(profile, draftItem, scaledCycle);
    items.push({
      ...draftItem,
      adjusted_cycle_days: calibration.cycleDays,
      dose: calibration.dose,
      final_score: calibration.priorityRank,
    });
  }

  return items;
}

/**
 * Seleciona o documento mais relevante de `users/{uid}/household_profile`
 * (subcoleção ou campo embutido no doc do usuário), priorizando `onboardingVersion: "v6"`
 * e o timestamp `completedAt`/`updatedAt` mais recente.
 */
export function selectBestHouseholdProfileDocument(
  candidates: ReadonlyArray<Record<string, unknown> | null | undefined>,
): Record<string, unknown> | null {
  const valid = candidates.filter((c): c is Record<string, unknown> => {
    const rec = asRecord(c);
    if (!rec) return false;
    return (
      Boolean(rec.onboardingVersion ?? rec.onboarding_version ?? rec.version) ||
      Boolean(rec.answers ?? rec.respostas) ||
      Array.isArray(rec.basalCartItems ?? rec.basal_cart_items ?? rec.cartItems) ||
      Boolean(rec.elasticQuotas ?? rec.elastic_quotas)
    );
  });

  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0]!;

  const scoreDoc = (doc: Record<string, unknown>): number => {
    const ver = normalizeToken(readStr(doc, ['onboardingVersion', 'onboarding_version', 'version']));
    const isV6 = ver === 'v6' || ver.startsWith('6');
    const tsIso = parseTimestampToIso(
      doc.completedAt ?? doc.completed_at ?? doc.updatedAt ?? doc.updated_at ?? doc.createdAt,
    );
    const tsMs = tsIso ? Date.parse(tsIso) : 0;
    const hasCart = Array.isArray(doc.basalCartItems ?? doc.basal_cart_items) ? 1 : 0;
    return (isV6 ? 1e15 : 0) + hasCart * 1e14 + (Number.isFinite(tsMs) ? tsMs : 0);
  };

  return [...valid].sort((a, b) => scoreDoc(b) - scoreDoc(a))[0]!;
}

/**
 * Faz o parse resiliente de `users/{uid}/household_profile` (v6 ou formatos equivalentes do Mobile).
 */
export function parseHouseholdBasalProfile(
  rawProfile: Record<string, unknown> | null | undefined,
): ParsedHouseholdBasalProfileV6 | null {
  const root = asRecord(rawProfile);
  if (!root) return null;

  const answers =
    asRecord(root.answers) ??
    asRecord(root.respostas) ??
    asRecord(root.diagnostic) ??
    asRecord(root.diagnostico) ??
    root;

  const onboardingVersion =
    readStr(root, ['onboardingVersion', 'onboarding_version', 'version']) ||
    readStr(answers, ['onboardingVersion', 'onboarding_version', 'version']) ||
    '';

  const completedAt = parseTimestampToIso(
    root.completedAt ??
      root.completed_at ??
      root.updatedAt ??
      root.updated_at ??
      root.createdAt ??
      root.created_at,
  );

  // Composição da casa (Tela 1)
  const adultMen =
    readNonNegativeInt(answers, ['adultMen', 'homensAdultos', 'homens_adultos', 'men', 'homens']) ??
    readNonNegativeInt(root, ['adultMen', 'homensAdultos', 'homens_adultos']) ??
    0;
  const adultWomen =
    readNonNegativeInt(answers, [
      'adultWomen',
      'mulheresAdultas',
      'mulheres_adultas',
      'women',
      'mulheres',
    ]) ??
    readNonNegativeInt(root, ['adultWomen', 'mulheresAdultas', 'mulheres_adultas']) ??
    0;
  const explicitAdults =
    readNonNegativeInt(answers, ['adults', 'adultos', 'adultsTotal', 'adults_total']) ??
    readNonNegativeInt(root, ['adults', 'adultos']);
  const adultsTotal =
    adultMen + adultWomen > 0 ? adultMen + adultWomen : (explicitAdults ?? 0);

  const children =
    readNonNegativeInt(answers, ['children', 'criancas', 'kids']) ??
    readNonNegativeInt(root, ['children', 'criancas']) ??
    0;
  const babies =
    readNonNegativeInt(answers, ['babies', 'bebes', 'infants']) ??
    readNonNegativeInt(root, ['babies', 'bebes']) ??
    0;
  const dogs =
    readNonNegativeInt(answers, ['dogs', 'cachorros', 'caes']) ??
    readNonNegativeInt(root, ['dogs', 'cachorros', 'caes']) ??
    0;
  const cats =
    readNonNegativeInt(answers, ['cats', 'gatos']) ??
    readNonNegativeInt(root, ['cats', 'gatos']) ??
    0;

  const compositionBase = {
    adultMen,
    adultWomen,
    adultsTotal,
    children,
    babies,
    dogs,
    cats,
  };
  const composition: HouseholdCompositionV6 = {
    ...compositionBase,
    label: formatCompositionLabel(compositionBase),
  };

  // Tela 2 e Tela 3
  const rawFreq =
    readStr(answers, [
      'shoppingFrequency',
      'purchaseFrequency',
      'frequenciaCompra',
      'frequencia_compra',
      'cadence',
      'cadencia',
      'frequency',
    ]) ||
    readStr(root, [
      'shoppingFrequency',
      'purchaseFrequency',
      'frequenciaCompra',
      'frequencia_compra',
      'cadence',
    ]);
  const shoppingFrequency = normalizeShoppingFrequency(rawFreq);

  const rawKitchen =
    readStr(answers, [
      'kitchenUsage',
      'usoCozinha',
      'uso_cozinha',
      'cookingProfile',
      'perfilCozinha',
      'cookingFrequency',
    ]) ||
    readStr(root, ['kitchenUsage', 'usoCozinha', 'uso_cozinha', 'cookingProfile']);
  const kitchenUsage = normalizeKitchenUsage(rawKitchen);

  // Tela 4 e Tela 5 — Régua 0–3 Contextual
  const routineSource = asRecord(answers.routine ?? answers.rotina) ?? answers;
  const fridgeSource =
    asRecord(answers.fridgeAndCellar ?? answers.geladeiraAdega ?? answers.beverages ?? answers.bebidas) ??
    answers;

  const rulerRatings: HouseholdRulerRatingsV6 = {
    breakfast:
      readRulerRating(routineSource, ['breakfast', 'cafeDaManha', 'cafe_da_manha', 'q9']) ??
      readRulerRating(answers, ['breakfast', 'cafeDaManha', 'cafe_da_manha']),
    homeOffice:
      readRulerRating(routineSource, [
        'homeOffice',
        'workFromHome',
        'trabalhoEmCasa',
        'trabalho_em_casa',
        'trabalhoEstudoCasa',
        'trabalho_estudo_casa',
        'studyFromHome',
        'q10',
      ]) ??
      readRulerRating(answers, [
        'homeOffice',
        'workFromHome',
        'trabalhoEmCasa',
        'trabalhoEstudoCasa',
        'trabalho_estudo_casa',
      ]),
    fitness:
      readRulerRating(routineSource, [
        'fitness',
        'workout',
        'treino',
        'treinoFitness',
        'treino_fitness',
        'rotinaFitness',
        'rotina_fitness',
        'q11',
      ]) ??
      readRulerRating(answers, [
        'fitness',
        'workout',
        'treino',
        'treinoFitness',
        'treino_fitness',
      ]),
    sweets:
      readRulerRating(routineSource, ['sweets', 'desserts', 'doces', 'docesSobremesas', 'doces_sobremesas', 'q12']) ??
      readRulerRating(answers, ['sweets', 'desserts', 'doces', 'docesSobremesas', 'doces_sobremesas']),
    coffee:
      readRulerRating(fridgeSource, ['coffee', 'cafe', 'q13']) ??
      readRulerRating(answers, ['coffee', 'cafe']),
    water:
      readRulerRating(fridgeSource, ['water', 'mineralWater', 'agua', 'aguaMineral', 'agua_mineral', 'q14']) ??
      readRulerRating(answers, ['water', 'mineralWater', 'aguaMineral', 'agua_mineral']),
    soda:
      readRulerRating(fridgeSource, ['soda', 'refrigerante', 'softDrink', 'q15']) ??
      readRulerRating(answers, ['soda', 'refrigerante']),
    juice:
      readRulerRating(fridgeSource, ['juice', 'naturalJuice', 'suco', 'sucoIntegral', 'suco_integral', 'sucoNatural', 'q16']) ??
      readRulerRating(answers, ['juice', 'suco', 'sucoIntegral', 'suco_integral']),
    beer:
      readRulerRating(fridgeSource, ['beer', 'cerveja', 'q17']) ??
      readRulerRating(answers, ['beer', 'cerveja']),
    wine:
      readRulerRating(fridgeSource, ['wine', 'vinho', 'q18']) ??
      readRulerRating(answers, ['wine', 'vinho']),
  };

  const zeroBlockedDimensions: string[] = [];
  if (composition.cats === 0) zeroBlockedDimensions.push('Gatos');
  if (composition.dogs === 0) zeroBlockedDimensions.push('Cachorros');
  if (composition.babies === 0) zeroBlockedDimensions.push('Bebês');
  const ratingLabels: ReadonlyArray<[keyof HouseholdRulerRatingsV6, string]> = [
    ['breakfast', 'Café da manhã'],
    ['homeOffice', 'Trabalho/estudo em casa'],
    ['fitness', 'Treino/fitness'],
    ['sweets', 'Doces e sobremesas'],
    ['coffee', 'Café'],
    ['water', 'Água mineral'],
    ['soda', 'Refrigerante'],
    ['juice', 'Suco natural/integral'],
    ['beer', 'Cerveja'],
    ['wine', 'Vinho'],
  ];
  for (const [field, label] of ratingLabels) {
    if (rulerRatings[field] === 0) {
      zeroBlockedDimensions.push(label);
    }
  }

  // Tela 6 — Regras Alimentares, Preferências de Estilo de Vida, Restrições Médicas & Preço/Marca
  const totalHumans = Math.max(1, composition.adultsTotal + composition.children + composition.babies);
  const rawDietaryRules = extractDietaryRules(answers, root);
  const { lifestylePreferences, medicalRestrictions } = extractLifestyleAndMedicalDietaryProfile({
    answers,
    root,
    legacyDietaryRules: rawDietaryRules,
    totalHumans,
  });

  // Garante que restrições médicas (incluindo `answers.strictMedicalRestrictions`) apareçam em
  // `summary.dietary_rules` (Regras Alimentares) quando os campos legados estiverem vazios ou parciais.
  const dietaryRules = [...rawDietaryRules];
  if (medicalRestrictions.length > 0) {
    const existingNorms = dietaryRules.map((r) => normalizeToken(r));
    const alreadyCoversCode = (code: StrictMedicalRestrictionCode): boolean => {
      switch (code) {
        case 'strict_lactose_allergy':
          return existingNorms.some((n) => n.includes('lactose') || n.includes('aplv'));
        case 'strict_celiac_gluten':
          return existingNorms.some((n) => n.includes('gluten') || n.includes('celiac'));
        case 'strict_diabetic':
          return existingNorms.some((n) => n.includes('diabet') || n.includes('acucar'));
        case 'strict_vegan':
          return existingNorms.some((n) => n.includes('vegan'));
        case 'strict_vegetarian':
          return existingNorms.some((n) => n.includes('vegetar'));
        case 'strict_vegan_vegetarian':
          return existingNorms.some((n) => n.includes('vegan') || n.includes('vegetar'));
      }
    };
    for (const entry of medicalRestrictions) {
      if (!alreadyCoversCode(entry.code)) {
        const label = formatStrictMedicalRestrictionLabel(entry.code);
        dietaryRules.push(label);
        existingNorms.push(normalizeToken(label));
      }
    }
  }
  const rawBrandPrice =
    readStr(answers, [
      'brandPricePreference',
      'brandPriceProfile',
      'priceProfile',
      'pricePreference',
      'brandTier',
      'perfilMarcaPreco',
      'perfil_marca_preco',
      'perfilPreco',
      'perfil_preco',
      'escolhaMarcaPreco',
      'escolha_marca_preco',
      'marcaPreco',
    ]) ||
    readStr(root, [
      'brandPricePreference',
      'priceProfile',
      'brandTier',
      'perfilMarcaPreco',
      'perfil_marca_preco',
      'perfilPreco',
      'perfil_preco',
    ]);
  const brandPricePreference = normalizeBrandPricePreference(rawBrandPrice);

  // Cotas elásticas por cômodo
  const rawQuotas = asRecord(root.elasticQuotas ?? root.elastic_quotas ?? root.roomQuotas);
  const elasticQuotas: Record<string, number> = {};
  if (rawQuotas) {
    for (const [room, val] of Object.entries(rawQuotas)) {
      const n = typeof val === 'number' ? val : Number(val);
      if (Number.isFinite(n) && n >= 0) {
        elasticQuotas[room] = Math.round(n);
      }
    }
  }

  // Cesta basal
  const rawCart =
    (Array.isArray(root.basalCartItems) ? root.basalCartItems : null) ??
    (Array.isArray(root.basal_cart_items) ? root.basal_cart_items : null) ??
    (Array.isArray(root.cartItems) ? root.cartItems : null) ??
    (Array.isArray(root.items) ? root.items : null) ??
    [];

  const fallbackCycle = defaultCycleDaysFromFrequency(shoppingFrequency);
  const basalCartItems: BasalCartItemNormalized[] = [];
  for (const entry of rawCart) {
    const normalized = normalizeBasalCartItem(entry, fallbackCycle);
    if (normalized) basalCartItems.push(normalized);
  }

  // Chaves explicitamente bloqueadas por nota 0 (caso o Mobile grave lista explícita)
  const explicitBlockedKeys = new Set<string>();
  for (const listKey of [
    'blockedProductTypeKeys',
    'blocked_product_type_keys',
    'zeroRatedKeys',
    'zero_rated_keys',
    'excludedKeys',
    'excluded_keys',
    'blockedNodes',
    'blocked_nodes',
  ]) {
    const arr = root[listKey] ?? answers[listKey];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string' && item.trim().length > 0) {
          explicitBlockedKeys.add(item.trim().toLowerCase());
        }
      }
    }
  }

  // Mapa opcional `nodeRatings` / `ratingsByKey` com nota 0 por nó canônico
  const nodeRatingsMap = asRecord(
    root.nodeRatings ?? root.node_ratings ?? answers.nodeRatings ?? answers.node_ratings,
  );
  if (nodeRatingsMap) {
    for (const [k, v] of Object.entries(nodeRatingsMap)) {
      const num = typeof v === 'number' ? v : Number(v);
      if (Number.isFinite(num) && Math.round(num) === 0) {
        explicitBlockedKeys.add(k.trim().toLowerCase());
      }
    }
  }

  const hasBasalSignals =
    normalizeToken(onboardingVersion) === 'v6' ||
    basalCartItems.length > 0 ||
    Object.keys(elasticQuotas).length > 0 ||
    composition.adultsTotal > 0 ||
    shoppingFrequency !== null ||
    kitchenUsage !== null ||
    brandPricePreference !== null ||
    lifestylePreferences.length > 0 ||
    medicalRestrictions.length > 0;

  if (!hasBasalSignals) {
    return null;
  }

  const effectiveVersion = onboardingVersion || 'v6';

  return {
    raw: root,
    summary: {
      onboarding_version: effectiveVersion,
      is_basal_v6: normalizeToken(effectiveVersion) === 'v6' || normalizeToken(effectiveVersion).startsWith('6'),
      completed_at: completedAt,
      composition,
      total_humans: totalHumans,
      composition_archetype: classifyHouseholdCompositionArchetype(composition),
      shopping_frequency: shoppingFrequency,
      kitchen_usage: kitchenUsage,
      dietary_rules: dietaryRules,
      lifestyle_preferences: lifestylePreferences,
      medical_restrictions: medicalRestrictions,
      brand_price_preference: brandPricePreference,
      basal_cart_count: basalCartItems.length,
      elastic_quotas: elasticQuotas,
      ruler_ratings: rulerRatings,
      zero_blocked_dimensions: zeroBlockedDimensions,
    },
    basalCartItems,
    explicitBlockedKeys,
  };
}

export interface BasalEligibilityEvaluation {
  eligible: boolean;
  blocked: boolean;
  reason: string | null;
}

/**
 * Chaves canônicas estritamente infantis (crianças em idade escolar/pré-escolar — NÃO bebês de colo).
 * Exigem `composition.children > 0` para entrar no Basal automático.
 */
const SCHOOL_CHILD_ONLY_KEYS: ReadonlySet<string> = new Set([
  'paes__bisnaguinha',
  'laticinios__leite_fermentado',
  'achocolatados__achocolatado_pronto',
  'achocolatados__achocolatado_em_po',
  'biscoitos_e_snacks__biscoito_recheado',
  'sucos__suco_pronto',
]);

/** Chaves canônicas de nicho plant-based que exigem dieta vegana/vegetariana */
const PLANT_BASED_PROTEIN_NICHE_KEYS: ReadonlySet<string> = new Set([
  'plant_based__proteina_vegetal_congelada',
  'frios_embutidos_e_pates__homus',
]);

/** Chaves canônicas de bebidas vegetais (exigem dieta vegana ou restrição/preferência sem lactose) */
const PLANT_MILK_NICHE_KEYS: ReadonlySet<string> = new Set([
  'bebidas_vegetais__bebida_vegetal',
]);

/** Chaves canônicas sem glúten (exigem restrição celíaca / sem glúten) */
const GLUTEN_FREE_NICHE_KEYS: ReadonlySet<string> = new Set([
  'paes__pao_de_forma_sem_gluten',
  'massas__macarrao_sem_gluten',
]);

/** Chaves canônicas de adoçante (exigem diabético ou preferência zero açúcar) */
const SWEETENER_NICHE_KEYS: ReadonlySet<string> = new Set([
  'acucares_e_adocantes__adocante',
]);

/** Chaves canônicas de bebidas nichadas sem régua própria no Onboarding V6 (ficam para Descobertas/NF) */
const NON_BASAL_NICHE_DRINK_KEYS: ReadonlySet<string> = new Set([
  'cervejas__cerveja_sem_alcool',
  'destilados_e_drinks__destilado',
  'destilados_e_drinks__bebida_mista_pronta',
  'energeticos__energetico',
]);

/**
 * Avalia deterministicamente a elegibilidade de um nó canônico da `product_taxonomy`
 * para o Motor Basal V6 (100% conceitual, zero hardcoding de marcas ou GTINs):
 *
 * 1) `basal_config.enabled === false` ou bloqueio explícito (`nota 0` / `explicitBlockedKeys`);
 * 2) `basal_config.ruler_dimension` com opt-in estrito quando `min_rating >= 1`
 *    (dimensão não respondida `null` também bloqueia quando `min_rating >= 1`);
 * 3) Travas rígidas de nicho por composição/dieta:
 *    - Pets (gatos vs. cachorros), Bebês (`babies > 0`), Infantil Escolar (`children > 0`),
 *      Higiene Feminina (`adultWomen > 0`), Plant-Based, Sem Glúten, Adoçante,
 *      Cerveja Sem Álcool / Destilados / Drinks / Energéticos e chaves legadas de cupom/kit;
 * 4) Bloqueios de régua `=== 0` sem falsos positivos em `categoria_macro` ou `Hortifrúti`.
 */
export function evaluateBasalNodeEligibility(
  item: Pick<
    BasalCartItemNormalized,
    'product_type_key' | 'produto_generico' | 'subcategoria' | 'explicitly_blocked' | 'ruler_rating'
  > & { categoria_macro?: string },
  profile: ParsedHouseholdBasalProfileV6,
  basalConfig?: {
    enabled?: boolean;
    ruler_dimension?: string;
    min_rating?: number;
  } | null,
): BasalEligibilityEvaluation {
  const deny = (reason: string): BasalEligibilityEvaluation => ({
    eligible: false,
    blocked: true,
    reason,
  });

  if (basalConfig && basalConfig.enabled === false) {
    return deny('basal_config_disabled');
  }

  if (item.explicitly_blocked || item.ruler_rating === 0) {
    return deny('nota_0_item');
  }

  const keyLower = item.product_type_key.trim().toLowerCase();
  if (profile.explicitBlockedKeys.has(keyLower)) {
    return deny('nota_0_explicit_key');
  }

  // Rejeição de chaves legadas de cupom com gramatura/embalagem ou kits compostos
  if (
    /\d+(?:g|kg|ml|l|itens)\b/i.test(keyLower) ||
    keyLower.includes('cesta_hortifruti')
  ) {
    return deny('nicho_chave_legada_invalida');
  }

  const ratings = profile.summary.ruler_ratings;
  const composition = profile.summary.composition;
  const medicalCodes = new Set(
    (profile.summary.medical_restrictions ?? [])
      .filter((m) => m.affectedCount > 0)
      .map((m) => m.code),
  );
  const lifestylePrefs = new Set(profile.summary.lifestyle_preferences ?? []);

  const hasVeganOrVeg =
    medicalCodes.has('strict_vegan') ||
    medicalCodes.has('strict_vegetarian') ||
    medicalCodes.has('strict_vegan_vegetarian');
  const hasLactoseSignal =
    medicalCodes.has('strict_lactose_allergy') ||
    lifestylePrefs.has('pref_lactose_reduced');
  const hasCeliacSignal = medicalCodes.has('strict_celiac_gluten');
  const hasSugarFreeOrDiabeticSignal =
    medicalCodes.has('strict_diabetic') || lifestylePrefs.has('pref_sugar_free');

  // 0) Regra explícita da Taxonomia Mestre (`product_taxonomy.basal_config.ruler_dimension`)
  const configuredDim = basalConfig?.ruler_dimension?.trim();
  if (configuredDim && configuredDim !== 'none') {
    if (configuredDim === 'cats' && composition.cats === 0) {
      return deny('composicao_0_gatos');
    }
    if (configuredDim === 'dogs' && composition.dogs === 0) {
      return deny('composicao_0_cachorros');
    }
    if (configuredDim === 'babies' && composition.babies === 0) {
      return deny('composicao_0_bebes');
    }
    if (configuredDim === 'children' && composition.children === 0) {
      return deny('composicao_0_criancas');
    }
    if (configuredDim === 'adult_women' && composition.adultWomen === 0) {
      return deny('composicao_0_mulheres_adultas');
    }
    if (configuredDim in ratings) {
      const dimKey = configuredDim as keyof HouseholdRulerRatingsV6;
      const userRating = ratings[dimKey];
      const minRating =
        typeof basalConfig?.min_rating === 'number' && Number.isFinite(basalConfig.min_rating)
          ? Math.max(0, Math.min(3, Math.round(basalConfig.min_rating)))
          : 1;
      // Opt-in estrito: quando min_rating >= 1, régua ausente (null) ou abaixo do mínimo bloqueia o item de nicho
      if (userRating === 0 || (minRating >= 1 && (userRating === null || userRating < minRating))) {
        return deny(`basal_config_dim_${dimKey}`);
      }
    }
  }

  // Texto específico do item (SEM `categoria_macro` para evitar falsos positivos como "Padaria e café da manhã")
  const itemText = normalizeToken(
    `${item.product_type_key} ${item.subcategoria} ${item.produto_generico}`,
  ).replace(/[_/]+/g, ' ');
  const fullHaystack = normalizeToken(
    `${item.product_type_key} ${item.categoria_macro ?? ''} ${item.subcategoria} ${item.produto_generico}`,
  ).replace(/[_/]+/g, ' ');
  const macroNorm = normalizeToken(item.categoria_macro ?? '');

  // 1) Travas rígidas de composição familiar, pets e gênero
  const isCatSpecific =
    /\bgato[s]?\b|\bfelino[s]?\b|\bareia sanitaria\b|\bracao\s+(?:para\s+)?gato[s]?\b/.test(fullHaystack);
  const isDogSpecific =
    /\bcachorro[s]?\b|\bcao\b|\bcaes\b|\bcanino[s]?\b|\btapete higienico\b|\bracao\s+(?:para\s+)?(?:caes|cao|cachorro[s]?)\b/.test(
      fullHaystack,
    );
  const isGenericPet =
    /\bpet\b|\balimentos pet\b|\bhigiene pet\b|\balimentacao e higiene pet\b|\bracao\b/.test(
      fullHaystack,
    );
  const isBabySpecific =
    keyLower.startsWith('cuidados_bebe__') ||
    /\bbebe[s]?\b|\bfralda[s]?\b|\blenco[s]?\s+umedecido[s]?\b|\bformula infantil\b|\bpapinha[s]?\b|\bmamadeira[s]?\b|\bchupeta[s]?\b/.test(
      fullHaystack,
    );
  const isSchoolChildSpecific =
    SCHOOL_CHILD_ONLY_KEYS.has(keyLower) ||
    /\bbisnaguinha\b|\bleite fermentado\b|\bachocolatado pronto\b|\bbiscoito recheado\b/.test(
      itemText,
    );
  const isFeminineHygieneSpecific =
    keyLower === 'higiene_cuidados__absorvente_feminino' ||
    /\babsorvente[s]?\s+(?:feminino|intimo|noturno|diurno)\b/.test(itemText);

  if (composition.cats === 0 && isCatSpecific) {
    return deny('composicao_0_gatos');
  }
  if (composition.dogs === 0 && isDogSpecific) {
    return deny('composicao_0_cachorros');
  }
  if (composition.cats === 0 && composition.dogs === 0 && isGenericPet) {
    return deny('composicao_0_pets');
  }
  if (composition.babies === 0 && isBabySpecific) {
    return deny('composicao_0_bebes');
  }
  if (composition.children === 0 && isSchoolChildSpecific) {
    return deny('composicao_0_criancas');
  }
  if (composition.adultWomen === 0 && isFeminineHygieneSpecific) {
    return deny('composicao_0_mulheres_adultas');
  }

  // 2) Travas rígidas de nicho dietético, médico e bebidas sem gatilho explícito
  const isPlantProteinNiche =
    PLANT_BASED_PROTEIN_NICHE_KEYS.has(keyLower) || keyLower.startsWith('plant_based__');
  if (isPlantProteinNiche && !hasVeganOrVeg) {
    return deny('nicho_plant_based_sem_gatilho');
  }

  const isPlantMilkNiche =
    PLANT_MILK_NICHE_KEYS.has(keyLower) || keyLower.startsWith('bebidas_vegetais__');
  if (isPlantMilkNiche && !hasVeganOrVeg && !hasLactoseSignal) {
    return deny('nicho_bebida_vegetal_sem_gatilho');
  }

  const isGlutenFreeNiche =
    GLUTEN_FREE_NICHE_KEYS.has(keyLower) || /\bsem gluten\b/.test(itemText);
  if (isGlutenFreeNiche && !hasCeliacSignal) {
    return deny('nicho_sem_gluten_sem_gatilho');
  }

  const productNameNorm = normalizeToken(item.produto_generico).replace(/[_/]+/g, ' ');
  const isSweetenerNiche =
    SWEETENER_NICHE_KEYS.has(keyLower) ||
    keyLower.endsWith('__adocante') ||
    /\badocante[s]?\b/.test(productNameNorm);
  if (isSweetenerNiche && !hasSugarFreeOrDiabeticSignal) {
    return deny('nicho_adocante_sem_gatilho');
  }

  const isNonBasalNicheDrink =
    NON_BASAL_NICHE_DRINK_KEYS.has(keyLower) ||
    keyLower.startsWith('destilados_e_drinks__') ||
    keyLower.startsWith('energeticos__') ||
    /\bcerveja sem alcool\b/.test(itemText);
  if (isNonBasalNicheDrink) {
    return deny('nicho_bebida_sem_gatilho_basal');
  }

  // 3) Bloqueios por régua opt-in === 0 (nunca / não consumo), sem falsos positivos
  const isHortifruti = macroNorm === 'hortifruti' || keyLower.startsWith('legumes__') || keyLower.startsWith('frutas__') || keyLower.startsWith('verduras_e_folhosas__');

  // Café: avalia exclusivamente `itemText` (sem `categoria_macro` "Padaria e café da manhã")
  if (ratings.coffee === 0) {
    const itemWithoutBreakfastPhrase = itemText.replace(/\bcafe da manha\b/g, ' ');
    if (
      keyLower.startsWith('cafes_e_chas__cafe') ||
      /\bcafe[s]?\b|\bcapsula[s]?\s+(?:de\s+)?cafe\b|\bcafe soluvel\b|\bcafe em po\b|\bcafe torrado\b|\bcafe moido\b/.test(
        itemWithoutBreakfastPhrase,
      )
    ) {
      return deny('nota_0_cafe');
    }
  }

  // Doces e sobremesas: nunca bloqueia Hortifrúti (ex.: legumes__batata_doce) e cobre cookie/wafer/leite condensado
  if (ratings.sweets === 0 && !isHortifruti) {
    if (
      /\bdoce[s]?\b|\bsobremesa[s]?\b|\bchocolate[s]?\b|\bbombom\b|\bsorvete[s]?\b|\bbiscoito recheado\b|\bbolacha recheada\b|\bbiscoito doce\b|\bcookie[s]?\b|\bwafer[s]?\b|\bleite condensado\b|\bcreme de avela\b|\bdoce de leite\b|\bgelatina\b|\bmarshmallow\b|\bgoiabada\b|\bpudim\b|\bbrigadeiro\b|\bachocolatado\b/.test(
        itemText,
      )
    ) {
      return deny('nota_0_doces');
    }
  }

  // Fitness: restrito a suplementos, bebida proteica e isotônicos — NUNCA bloqueia proteína vegetal plant-based
  if (ratings.fitness === 0 && !isPlantProteinNiche) {
    if (
      keyLower === 'bebidas_proteicas__bebida_proteica' ||
      keyLower.startsWith('isotonicos__') ||
      /\bwhey\b|\bbebida[s]?\s+proteica[s]?\b|\bbarra\s+(?:de\s+)?proteina\b|\bbarra proteica\b|\bcreatina\b|\bsuplemento[s]?\b|\bisotonico[s]?\b/.test(
        itemText,
      )
    ) {
      return deny('nota_0_fitness');
    }
  }

  const zeroDimensionRules: ReadonlyArray<{
    dimension: keyof HouseholdRulerRatingsV6;
    pattern: RegExp;
    reason: string;
  }> = [
    {
      dimension: 'beer',
      pattern: /\bcerveja[s]?\b|\bchopp\b|\bipa\b|\blager\b|\bpilsen\b/,
      reason: 'nota_0_cerveja',
    },
    {
      dimension: 'wine',
      pattern: /\bvinho[s]?\b|\bespumante[s]?\b|\bprosecco\b|\bchampagne\b/,
      reason: 'nota_0_vinho',
    },
    {
      dimension: 'soda',
      pattern: /\brefrigerante[s]?\b|\bguarana\b|\bcola\b|\bsoda\b/,
      reason: 'nota_0_refrigerante',
    },
    {
      dimension: 'juice',
      pattern: /\bsuco[s]?\b|\bnectar\b/,
      reason: 'nota_0_suco',
    },
    {
      dimension: 'water',
      pattern: /\bagua mineral\b|\bagua com gas\b|\bagua sem gas\b/,
      reason: 'nota_0_agua_mineral',
    },
    {
      dimension: 'breakfast',
      pattern:
        /\bmatinais\b|\bgranola\b|\bcereal matinal\b|\bsucrilhos\b|\bpao de forma\b|\bbisnaguinha\b|\btorrada[s]?\b|\bgeleia\b|\bpeito de peru\b|\bpresunto\b|\brequeijao\b|\bbolo\b/,
      reason: 'nota_0_cafe_da_manha',
    },
  ];

  for (const rule of zeroDimensionRules) {
    if (ratings[rule.dimension] === 0 && rule.pattern.test(itemText)) {
      return deny(rule.reason);
    }
  }

  return { eligible: true, blocked: false, reason: null };
}

/**
 * Avalia se um nó canônico da cesta basal deve ser bloqueado na sugestão automática
 * por elegibilidade de nicho, `basal_config` ou nota `0` no diagnóstico v6.
 * Delega integralmente para `evaluateBasalNodeEligibility`.
 */
export function isBasalNodeBlockedByZeroRating(
  item: Pick<
    BasalCartItemNormalized,
    'product_type_key' | 'produto_generico' | 'subcategoria' | 'explicitly_blocked' | 'ruler_rating'
  > & { categoria_macro?: string },
  profile: ParsedHouseholdBasalProfileV6,
  basalConfig?: {
    enabled?: boolean;
    ruler_dimension?: string;
    min_rating?: number;
  } | null,
): { blocked: boolean; reason: string | null } {
  const result = evaluateBasalNodeEligibility(item, profile, basalConfig);
  return { blocked: result.blocked, reason: result.reason };
}

export interface BasalMetricWritePlan {
  docId: string;
  product_type_key: string;
  payload: Record<string, unknown>;
}

export interface BasalMetricsIntegrationOutcome {
  basalMetrics: BasalMetricWritePlan[];
  blockedZeroCount: number;
  realCyclePrioritizedCount: number;
  retiredByFunctionalFamilyCount?: number;
  deduplicatedIntraBasalCount?: number;
  cutRuleFilteredCount?: number;
  householdArchetype?: HouseholdCompositionArchetype;
}

export interface RealGroupSnapshotForBasal {
  product_type_key: string;
  product_type_label: string;
  produto_generico: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: string;
  purchaseCount: number;
  distinctDatesCount: number;
  lastPurchaseMs: number | null;
  lastPurchaseId: string;
  lastMarket: string;
  lastPrice: number | null;
  totalQuantity: number;
}

export interface BasalNodeRuleConfig {
  enabled?: boolean;
  ruler_dimension?: string;
  min_rating?: number;
  default_dose?: number;
  default_unit?: string;
}

export type BasalDayZeroPhaseBucket = 'buy_now' | 'buy_soon' | 'not_needed';

export interface BasalDayZeroPhaseConfig {
  enabled: boolean;
  /** Fração alvo de itens basais em `buy_now` no Dia Zero (padrão: 0.22 = 22%). */
  buy_now_ratio: number;
  /** Fração alvo de itens basais em `buy_soon` (`soon`) no Dia Zero (padrão: 0.28 = 28%). */
  buy_soon_ratio: number;
  /** Limiar de ciclo curto priorizado no topo da fila Dia Zero (padrão: 14 dias). */
  short_cycle_threshold_days: number;
}

export const DEFAULT_BASAL_DAY_ZERO_PHASE_CONFIG: Readonly<BasalDayZeroPhaseConfig> = Object.freeze({
  enabled: true,
  buy_now_ratio: 0.22,
  buy_soon_ratio: 0.28,
  short_cycle_threshold_days: 14,
});

let runtimeDayZeroPhaseConfig: BasalDayZeroPhaseConfig = {
  ...DEFAULT_BASAL_DAY_ZERO_PHASE_CONFIG,
};

export function sanitizeBasalDayZeroPhaseConfig(
  input?: Partial<BasalDayZeroPhaseConfig> | null,
  base: BasalDayZeroPhaseConfig = DEFAULT_BASAL_DAY_ZERO_PHASE_CONFIG,
): BasalDayZeroPhaseConfig {
  const enabled = typeof input?.enabled === 'boolean' ? input.enabled : base.enabled;
  const rawBuyNow =
    typeof input?.buy_now_ratio === 'number' && Number.isFinite(input.buy_now_ratio)
      ? Math.max(0, Math.min(0.85, input.buy_now_ratio))
      : base.buy_now_ratio;
  const rawBuySoon =
    typeof input?.buy_soon_ratio === 'number' && Number.isFinite(input.buy_soon_ratio)
      ? Math.max(0, Math.min(0.85, input.buy_soon_ratio))
      : base.buy_soon_ratio;

  let buyNowRatio = Number(rawBuyNow.toFixed(4));
  let buySoonRatio = Number(rawBuySoon.toFixed(4));
  const sum = buyNowRatio + buySoonRatio;
  if (sum > 0.95) {
    const scale = 0.95 / sum;
    buyNowRatio = Number((buyNowRatio * scale).toFixed(4));
    buySoonRatio = Number((buySoonRatio * scale).toFixed(4));
  }

  const shortCycleThreshold =
    typeof input?.short_cycle_threshold_days === 'number' &&
    Number.isFinite(input.short_cycle_threshold_days)
      ? Math.max(5, Math.min(30, Math.round(input.short_cycle_threshold_days)))
      : base.short_cycle_threshold_days;

  return {
    enabled,
    buy_now_ratio: buyNowRatio,
    buy_soon_ratio: buySoonRatio,
    short_cycle_threshold_days: shortCycleThreshold,
  };
}

export function getBasalDayZeroPhaseConfig(): BasalDayZeroPhaseConfig {
  return { ...runtimeDayZeroPhaseConfig };
}

export function setBasalDayZeroPhaseConfig(
  patch?: Partial<BasalDayZeroPhaseConfig> | null,
): BasalDayZeroPhaseConfig {
  runtimeDayZeroPhaseConfig = sanitizeBasalDayZeroPhaseConfig(patch, runtimeDayZeroPhaseConfig);
  return { ...runtimeDayZeroPhaseConfig };
}

/**
 * Hash determinístico FNV-1a 32-bit em [0, 1) para particionamento estável de fase Dia Zero
 * sobre `uid + product_type_key` (zero aleatoriedade entre execuções/rebuilds).
 */
export function computeStableDayZeroHash(uid: string, productTypeKey: string): number {
  const input = `${uid.trim()}::${productTypeKey.trim().toLowerCase()}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return ((hash >>> 0) % 1_000_000) / 1_000_000;
}

export interface BasalDayZeroPhaseAssignment {
  bucket: BasalDayZeroPhaseBucket;
  syntheticElapsedDays: number;
  targetDaysUntilNext: number;
  rankIndex: number;
  totalEligible: number;
  hashFraction: number;
}

/**
 * Particiona deterministicamente itens basais elegíveis (sem NF-e nem feedback manual)
 * em 3 faixas de fase estacionária (`buy_now` ~22%, `buy_soon` ~28%, `not_needed` ~50%),
 * priorizando itens de giro curto (`<= short_cycle_threshold_days`, padrão 14d) no topo.
 */
export function assignBasalDayZeroPhases(params: {
  uid: string;
  items: ReadonlyArray<{ docId: string; product_type_key: string; baseCycleDays: number }>;
  houseTripHorizonDays: number;
  config?: Partial<BasalDayZeroPhaseConfig> | null;
}): Map<string, BasalDayZeroPhaseAssignment> {
  const cfg = sanitizeBasalDayZeroPhaseConfig(params.config, runtimeDayZeroPhaseConfig);
  const result = new Map<string, BasalDayZeroPhaseAssignment>();
  if (!cfg.enabled || params.items.length === 0) return result;

  const horizon = Math.max(1, Math.round(params.houseTripHorizonDays || 7));
  const ranked = params.items
    .map((entry) => ({
      ...entry,
      isShortCycle: entry.baseCycleDays <= cfg.short_cycle_threshold_days,
      hashFraction: computeStableDayZeroHash(params.uid, entry.product_type_key),
    }))
    .sort((a, b) => {
      if (a.isShortCycle !== b.isShortCycle) return a.isShortCycle ? -1 : 1;
      if (a.hashFraction !== b.hashFraction) return a.hashFraction - b.hashFraction;
      return a.docId.localeCompare(b.docId);
    });

  const total = ranked.length;
  let buyNowCount = 0;
  let buySoonCount = 0;

  if (total >= 3) {
    buyNowCount =
      cfg.buy_now_ratio > 0 ? Math.min(total, Math.max(1, Math.round(total * cfg.buy_now_ratio))) : 0;
    buySoonCount =
      cfg.buy_soon_ratio > 0 && total > buyNowCount
        ? Math.min(total - buyNowCount, Math.max(1, Math.round(total * cfg.buy_soon_ratio)))
        : 0;
  } else {
    for (const item of ranked) {
      if (item.hashFraction < cfg.buy_now_ratio) buyNowCount += 1;
      else if (item.hashFraction < cfg.buy_now_ratio + cfg.buy_soon_ratio) buySoonCount += 1;
    }
  }

  for (let idx = 0; idx < ranked.length; idx += 1) {
    const item = ranked[idx]!;
    const cycle = Math.max(1, Math.round(item.baseCycleDays));
    let bucket: BasalDayZeroPhaseBucket;
    if (idx < buyNowCount) {
      bucket = 'buy_now';
    } else if (idx < buyNowCount + buySoonCount) {
      bucket = 'buy_soon';
    } else {
      bucket = 'not_needed';
    }

    let targetDaysUntilNext: number;
    let syntheticElapsedDays: number;
    if (bucket === 'buy_now') {
      targetDaysUntilNext = 0;
      syntheticElapsedDays = cycle;
    } else if (bucket === 'buy_soon') {
      const maxSoonDays = Math.max(1, Math.min(horizon, cycle - 1));
      const minSoonDays = Math.min(maxSoonDays, 2);
      const frac = 0.25 + item.hashFraction * 0.5;
      targetDaysUntilNext = Math.max(
        minSoonDays,
        Math.min(maxSoonDays, Math.round(minSoonDays + (maxSoonDays - minSoonDays) * frac)),
      );
      syntheticElapsedDays = Math.max(0, cycle - targetDaysUntilNext);
    } else {
      // not_needed: mantém folga acima do horizonte de ida ao mercado
      const minNotNeededDays = horizon + 1;
      if (cycle > minNotNeededDays) {
        const maxElapsed = Math.max(0, cycle - minNotNeededDays);
        syntheticElapsedDays = Math.min(maxElapsed, Math.round(maxElapsed * item.hashFraction * 0.5));
        targetDaysUntilNext = Math.max(minNotNeededDays, cycle - syntheticElapsedDays);
      } else {
        syntheticElapsedDays = 0;
        targetDaysUntilNext = minNotNeededDays;
      }
    }

    result.set(item.docId, {
      bucket,
      syntheticElapsedDays,
      targetDaysUntilNext,
      rankIndex: idx,
      totalEligible: total,
      hashFraction: item.hashFraction,
    });
  }

  return result;
}

function hasUserManualFeedbackSignal(userPref: Record<string, unknown> | null): boolean {
  if (!userPref) return false;
  if (userPref.ignorar_reposicao === true || userPref.excludedFromHouse === true) return true;
  if (userPref.isManualFrequency === true || userPref.manual_override === true) return true;
  if (typeof userPref.custom_cycle_days === 'number' && Number.isFinite(userPref.custom_cycle_days)) {
    return true;
  }
  const feedbackFields = [
    'last_feedback_type',
    'status_feedback',
    'feedback_type',
    'active_feedback_type',
    'manual_feedback',
    'feedback',
  ];
  for (const field of feedbackFields) {
    const val = userPref[field];
    if (typeof val === 'string' && val.trim().length > 0) return true;
  }
  const history = userPref.feedback_history ?? userPref.feedbackHistory;
  if (Array.isArray(history) && history.length > 0) return true;
  return false;
}

/**
 * Gera os documentos `users/{uid}/metricas_previsoes` a partir do Perfil Basal v6:
 * - Nós com >= 2 compras reais: prioridade total ao ciclo real observado (não gera basal).
 * - Nós marcados com nota 0 no diagnóstico ou desabilitados/bloqueados via `product_taxonomy.basal_config`:
 *   bloqueados na sugestão basal automática, exceto se já houver compra real em nota fiscal.
 * - Nós sem histórico fiscal nem feedback manual: aplica Distribuição Estacionária de Fase no Dia Zero
 *   (`Steady-State Pantry Phase`, `recurrence_source: 'basal_day_zero_phase'`), particionando
 *   deterministicamente em ~22% `buy_now`, ~28% `buy_soon` (`soon`) e ~50% `not_needed`.
 * - Assim que chegar a 1ª NF-e ou feedback manual, o fato real substitui imediatamente a fase sintética.
 */
export function planBasalV6MetricsForUser(params: {
  uid: string;
  profile: ParsedHouseholdBasalProfileV6;
  realGroupsByKey: ReadonlyMap<string, RealGroupSnapshotForBasal>;
  prefByKey: ReadonlyMap<string, Record<string, unknown>>;
  taxonomyBasalDaysByKey?: ReadonlyMap<string, number>;
  taxonomyPhysicalSpecByKey?: ReadonlyMap<string, PhysicalTaxonomySpec>;
  basalConfigByKey?: ReadonlyMap<string, BasalNodeRuleConfig>;
  functionalFamilyByKey?: ReadonlyMap<string, string | null>;
  houseTripHorizonDays?: number;
  dayZeroPhaseConfig?: Partial<BasalDayZeroPhaseConfig> | null;
  applyPofCutRule?: boolean;
  generateFromPofWhenEmpty?: boolean;
  referenceMs: number;
  nowIso: string;
}): BasalMetricsIntegrationOutcome {
  const {
    uid,
    profile,
    realGroupsByKey,
    prefByKey,
    taxonomyBasalDaysByKey,
    taxonomyPhysicalSpecByKey,
    basalConfigByKey,
    functionalFamilyByKey,
    houseTripHorizonDays,
    dayZeroPhaseConfig,
    applyPofCutRule = false,
    generateFromPofWhenEmpty = true,
    referenceMs,
    nowIso,
  } = params;
  const basalMetrics: BasalMetricWritePlan[] = [];
  const seenKeys = new Set<string>();
  let blockedZeroCount = 0;
  let realCyclePrioritizedCount = 0;
  let retiredByFunctionalFamilyCount = 0;
  let deduplicatedIntraBasalCount = 0;
  let cutRuleFilteredCount = 0;

  // Famílias funcionais já compradas de verdade em notas fiscais (`purchase_count >= 1`):
  // qualquer item puramente basal (`purchase_count === 0`) da mesma família é aposentado automaticamente,
  // exceto variantes `dedicated_member` (coexistência médica por morador).
  const activeRealFamilies = new Set<string>();
  for (const [realKey, realGroup] of realGroupsByKey.entries()) {
    if ((realGroup?.purchaseCount ?? 0) >= 1) {
      const fam = lookupFunctionalFamily(realKey, functionalFamilyByKey);
      if (fam) {
        activeRealFamilies.add(fam);
      }
    }
  }
  const emittedBasalByFamily = new Map<string, { index: number; score: number }>();

  const householdArchetype = classifyHouseholdCompositionArchetype(profile.summary.composition);
  const completedMs = profile.summary.completed_at
    ? Date.parse(profile.summary.completed_at)
    : NaN;
  const basalAnchorMs = Number.isFinite(completedMs) ? completedMs : referenceMs;
  const referenceDateIso = new Date(referenceMs).toISOString();
  const effectiveHorizonDays =
    typeof houseTripHorizonDays === 'number' && Number.isFinite(houseTripHorizonDays) && houseTripHorizonDays >= 1
      ? Math.round(houseTripHorizonDays)
      : defaultCycleDaysFromFrequency(profile.summary.shopping_frequency);

  // Quando o onboarding v6 foi salvo sem `basalCartItems` explícitos, gera a cesta basal calibrada pela POF
  const generatedFromPof =
    profile.basalCartItems.length === 0 &&
    generateFromPofWhenEmpty &&
    profile.summary.is_basal_v6 &&
    profile.summary.composition.adultsTotal > 0;

  const effectiveCartItems: BasalCartItemNormalized[] = generatedFromPof
    ? buildPofCalibratedBasalCartItems(profile, {
        taxonomyBasalDaysByKey,
        basalConfigByKey,
      })
    : profile.basalCartItems;

  interface PreparedBasalCandidate {
    item: BasalCartItemNormalized;
    ptk: string;
    dedupKey: string;
    docId: string;
    isDedicatedMemberVariant: boolean;
    realGroup: RealGroupSnapshotForBasal | undefined;
    hasOwnRealPurchase: boolean;
    realPurchaseCount: number;
    realDistinctDatesCount: number;
    itemFunctionalFamily: string | null;
    basalConfig: BasalNodeRuleConfig | null;
    userPref: Record<string, unknown> | null;
    hasCustomCycle: boolean;
    hasManualFeedback: boolean;
    physicalCycle: PhysicalCycleComputationResult;
    validTaxonomyBasal: number;
    householdMultiplier: number;
    basalCycleSource:
      | 'custom_cycle_days'
      | 'product_taxonomy_per_capita'
      | 'onboarding_adjusted'
      | 'product_taxonomy_default_basal_days'
      | 'frequency_fallback';
    pofCalibration: PofBasalItemCalibration & { cycleDays: number; dose: number };
    baseCycleDays: number;
    baseDailyConsumptionRate: number;
  }

  const preparedCandidates: PreparedBasalCandidate[] = [];

  for (const item of effectiveCartItems) {
    const ptk = item.product_type_key.trim();
    if (!ptk) continue;
    const dedupKey = ptk.toLowerCase();
    const isDedicatedMemberVariant = item.member_scope === 'dedicated_member';
    const baseDocId = sanitizeFirestoreDocId(ptk);
    const preferredDocId = item.metric_doc_id?.trim()
      ? sanitizeFirestoreDocId(item.metric_doc_id.trim())
      : isDedicatedMemberVariant && seenKeys.has(baseDocId)
        ? sanitizeFirestoreDocId(
            `${ptk}__member_${item.strict_medical_tags?.[0] ?? 'dedicated'}`,
          )
        : baseDocId;
    if (seenKeys.has(preferredDocId)) continue;
    seenKeys.add(preferredDocId);

    const realGroup = isDedicatedMemberVariant ? undefined : realGroupsByKey.get(ptk);
    const hasOwnRealPurchase = Boolean(realGroup) && (realGroup?.purchaseCount ?? 0) >= 1;
    // Exige >= 2 DATAS distintas de compra real (nunca 2 linhas no mesmo cupom/dia)
    const hasEnoughRealHistory =
      Boolean(realGroup) && (realGroup?.distinctDatesCount ?? 0) >= 2;

    if (hasEnoughRealHistory) {
      realCyclePrioritizedCount += 1;
      continue;
    }

    const itemFunctionalFamily = lookupFunctionalFamily(ptk, functionalFamilyByKey);
    if (
      !isDedicatedMemberVariant &&
      !hasOwnRealPurchase &&
      itemFunctionalFamily &&
      activeRealFamilies.has(itemFunctionalFamily)
    ) {
      retiredByFunctionalFamilyCount += 1;
      continue;
    }

    const basalConfig = basalConfigByKey?.get(ptk) ?? basalConfigByKey?.get(dedupKey) ?? null;
    const zeroCheck = isBasalNodeBlockedByZeroRating(item, profile, basalConfig);
    if (zeroCheck.blocked) {
      blockedZeroCount += 1;
      continue;
    }

    if (
      applyPofCutRule &&
      !realGroup &&
      !isDedicatedMemberVariant &&
      !(item.strict_medical_tags && item.strict_medical_tags.length > 0) &&
      !isBasalKeyCoreOrProfileActivated(ptk, householdArchetype)
    ) {
      cutRuleFilteredCount += 1;
      continue;
    }

    const docId = preferredDocId;
    const userPref = prefByKey.get(docId) ?? prefByKey.get(ptk) ?? prefByKey.get(baseDocId) ?? null;

    if (
      userPref &&
      (userPref.ignorar_reposicao === true || userPref.excludedFromHouse === true)
    ) {
      blockedZeroCount += 1;
      continue;
    }

    const rawCustomCycle =
      userPref?.custom_cycle_days ??
      (userPref?.isManualFrequency === true || userPref?.manual_override === true
        ? userPref?.customCycleDays
        : undefined);
    const customCycleNum =
      typeof rawCustomCycle === 'number' && Number.isFinite(rawCustomCycle)
        ? rawCustomCycle
        : typeof rawCustomCycle === 'string' && rawCustomCycle.trim().length > 0
          ? Number.parseFloat(rawCustomCycle.replace(',', '.'))
          : NaN;

    const hasCustomCycle =
      Number.isFinite(customCycleNum) &&
      customCycleNum >= MIN_CYCLE_DAYS &&
      customCycleNum <= MAX_CYCLE_DAYS;
    const hasManualFeedback = hasCustomCycle || hasUserManualFeedbackSignal(userPref);

    const resolvedMacroEarly = realGroup?.categoria_macro || item.categoria_macro || '';
    const resolvedSubEarly = realGroup?.subcategoria || item.subcategoria || '';
    const resolvedGenericEarly = realGroup?.produto_generico || item.produto_generico || ptk;
    const resolvedLabelEarly =
      realGroup?.product_type_label || item.product_type_label || resolvedGenericEarly;
    const resolvedRoomEarly =
      realGroup?.onde_guardamos_efetivo || item.onde_guardamos_efetivo || '';

    const physicalSpec: PhysicalTaxonomySpec =
      taxonomyPhysicalSpecByKey?.get(ptk) ??
      taxonomyPhysicalSpecByKey?.get(dedupKey) ??
      inferPhysicalTaxonomySpecForNode({
        product_type_key: ptk,
        produto_generico: resolvedGenericEarly,
        product_type_label: resolvedLabelEarly,
        categoria_macro: resolvedMacroEarly,
        subcategoria: resolvedSubEarly,
        onde_guardamos_efetivo: resolvedRoomEarly,
        basal_config: basalConfig,
      });

    const preservePrecomputedDose =
      generatedFromPof ||
      Boolean(profile.raw.basalCalibrationVersion ?? profile.raw.basal_calibration_version) ||
      item.member_scope === 'shared_regular' ||
      item.member_scope === 'dedicated_member';
    const rawPofCalibration = calibrateBasalItemForHouseholdComposition(
      profile,
      item,
      physicalSpec.default_basal_days_2p,
      true,
    );
    const calibratedDose = preservePrecomputedDose ? item.dose : rawPofCalibration.dose;

    const physicalCycle: PhysicalCycleComputationResult = computePhysicalHouseholdBasalCycle({
      spec: physicalSpec,
      composition: profile.summary.composition,
      kitchenUsage: profile.summary.kitchen_usage,
      rulerRatings: profile.summary.ruler_ratings,
      itemRulerRating: item.ruler_rating,
      memberScope: item.member_scope ?? 'full_household',
      affectedMembersCount: item.affected_members_count ?? null,
      basalDose: calibratedDose,
    });

    const rawTaxonomyBasal =
      taxonomyBasalDaysByKey?.get(ptk) ??
      taxonomyBasalDaysByKey?.get(dedupKey) ??
      physicalSpec.default_basal_days_2p;
    const validTaxonomyBasal =
      typeof rawTaxonomyBasal === 'number' &&
      Number.isFinite(rawTaxonomyBasal) &&
      rawTaxonomyBasal >= MIN_CYCLE_DAYS
        ? Math.round(rawTaxonomyBasal)
        : physicalSpec.default_basal_days_2p;

    const householdMultiplier = computeHouseholdBasalCycleMultiplier(profile, item);

    let preCalibrationCycleDays: number;
    let basalCycleSource: PreparedBasalCandidate['basalCycleSource'];

    if (hasCustomCycle) {
      preCalibrationCycleDays = Math.round(customCycleNum);
      basalCycleSource = 'custom_cycle_days';
    } else {
      preCalibrationCycleDays = physicalCycle.estimatedCycleDays;
      basalCycleSource = 'product_taxonomy_per_capita';
    }

    const pofCalibration = {
      ...rawPofCalibration,
      cycleDays: preCalibrationCycleDays,
      dose: calibratedDose,
    };

    const baseCycleDays = pofCalibration.cycleDays;
    const baseDailyConsumptionRate =
      hasCustomCycle && baseCycleDays > 0
        ? physicalCycle.effectiveStockQuantityBase / baseCycleDays
        : physicalCycle.dailyHouseholdConsumption;

    preparedCandidates.push({
      item,
      ptk,
      dedupKey,
      docId,
      isDedicatedMemberVariant,
      realGroup,
      hasOwnRealPurchase,
      realPurchaseCount: realGroup?.purchaseCount ?? 0,
      realDistinctDatesCount: realGroup?.distinctDatesCount ?? 0,
      itemFunctionalFamily,
      basalConfig,
      userPref,
      hasCustomCycle,
      hasManualFeedback,
      physicalCycle,
      validTaxonomyBasal,
      householdMultiplier,
      basalCycleSource,
      pofCalibration,
      baseCycleDays,
      baseDailyConsumptionRate,
    });
  }

  // Distribuição Estacionária de Fase no Dia Zero (`Steady-State Pantry Phase`):
  // aplica-se aos itens elegíveis sem histórico fiscal próprio nem feedback manual.
  const dayZeroEligibleInputs = preparedCandidates
    .filter((c) => c.realPurchaseCount === 0 && !c.hasManualFeedback && !c.hasCustomCycle)
    .map((c) => ({
      docId: c.docId,
      product_type_key: c.ptk,
      baseCycleDays: c.baseCycleDays,
    }));

  const dayZeroAssignments = assignBasalDayZeroPhases({
    uid,
    items: dayZeroEligibleInputs,
    houseTripHorizonDays: effectiveHorizonDays,
    config: dayZeroPhaseConfig,
  });

  const DAY_MS = 24 * 60 * 60 * 1000;
  const elapsedFromOnboardingDays = Math.max(0, (referenceMs - basalAnchorMs) / DAY_MS);

  for (const cand of preparedCandidates) {
    const {
      item,
      ptk,
      docId,
      isDedicatedMemberVariant,
      realGroup,
      hasOwnRealPurchase,
      realPurchaseCount,
      realDistinctDatesCount,
      itemFunctionalFamily,
      userPref,
      hasCustomCycle,
      hasManualFeedback,
      physicalCycle,
      validTaxonomyBasal,
      householdMultiplier,
      basalCycleSource,
      pofCalibration,
      baseCycleDays,
      baseDailyConsumptionRate,
    } = cand;
    const calibratedDose = pofCalibration.dose;

    const lastPurchaseIso =
      realGroup?.lastPurchaseMs !== null && realGroup?.lastPurchaseMs !== undefined
        ? new Date(realGroup.lastPurchaseMs).toISOString()
        : null;

    const dayZeroPhase =
      realPurchaseCount === 0 && !hasManualFeedback && !hasCustomCycle
        ? (dayZeroAssignments.get(docId) ?? null)
        : null;

    // Se houver 1 compra real, ancora a partir dela;
    // se houver 0 compras reais e sem feedback manual, ancora pela fase estacionária do Dia Zero.
    const anchorMs =
      realGroup?.lastPurchaseMs ??
      (dayZeroPhase
        ? basalAnchorMs - dayZeroPhase.syntheticElapsedDays * DAY_MS
        : basalAnchorMs);
    const anchorDateIso = new Date(anchorMs).toISOString();

    const canonicalValid = isValidCanonicalProductTypeKey(ptk);
    const resolvedMacro = realGroup?.categoria_macro || item.categoria_macro || '';
    const resolvedSub = realGroup?.subcategoria || item.subcategoria || '';
    const resolvedGeneric = realGroup?.produto_generico || item.produto_generico || ptk;
    const resolvedLabel = realGroup?.product_type_label || item.product_type_label || resolvedGeneric;
    const resolvedRoom = realGroup?.onde_guardamos_efetivo || item.onde_guardamos_efetivo || '';

    const shelfLifeEval = evaluateBiologicalShelfLifeCap({
      productTypeKey: ptk,
      categoriaMacro: resolvedMacro,
      subcategoria: resolvedSub,
      ondeGuardamosEfetivo: resolvedRoom,
      displayName: resolvedLabel,
    });

    const feedbackAndDecay = applyFeedbackAndDecayToCycleAnchor({
      baseCycleDays,
      baseDailyConsumptionRate,
      stockQuantityBase: physicalCycle.effectiveStockQuantityBase,
      anchorDateIso,
      referenceDateIso,
      preference: userPref as Motor3PreferenceContext | null,
      uniquePurchaseDatesAsc: lastPurchaseIso ? [lastPurchaseIso] : [],
      hasCustomCycleOverride: hasCustomCycle,
      isBasalWithoutRealPurchase: realPurchaseCount === 0,
      purchaseCount: realPurchaseCount,
      houseTripHorizonDays: effectiveHorizonDays,
      householdShoppingFrequency: profile.summary.shopping_frequency,
      maxShelfLifeDays: shelfLifeEval.maxShelfLifeDays,
    });

    if (feedbackAndDecay.activeFeedbackType === 'nao_tenho_interesse') {
      blockedZeroCount += 1;
      continue;
    }

    const useDayZeroPhase =
      Boolean(dayZeroPhase) &&
      realPurchaseCount === 0 &&
      !feedbackAndDecay.activeFeedbackType &&
      !feedbackAndDecay.feedbackCalibratedCycle &&
      !hasManualFeedback &&
      !hasCustomCycle;

    let urgencyStatus = feedbackAndDecay.urgencyStatus;
    let isInactive = urgencyStatus === 'inactive' || !feedbackAndDecay.isRecurring;
    const effectiveCycleDays = isInactive ? null : feedbackAndDecay.effectiveCycleDays;
    let nextPurchaseIso = isInactive ? null : feedbackAndDecay.predictedNextDateIso;
    let daysUntilNext = isInactive ? null : feedbackAndDecay.daysUntilNext;

    // No Dia Zero (<= 1 dia do onboarding), garante fidelidade exata às 3 faixas configuradas
    // mesmo quando `baseCycleDays <= houseTripHorizonDays` (ex.: ciclo 7d com ida semanal H=7d).
    if (useDayZeroPhase && dayZeroPhase && !isInactive && elapsedFromOnboardingDays <= 1.5) {
      const targetUrgency: 'buy_now' | 'soon' | 'not_needed' =
        dayZeroPhase.bucket === 'buy_now'
          ? 'buy_now'
          : dayZeroPhase.bucket === 'buy_soon'
            ? 'soon'
            : 'not_needed';
      urgencyStatus = targetUrgency;
      isInactive = false;
      if (daysUntilNext === null || (targetUrgency === 'not_needed' && daysUntilNext <= effectiveHorizonDays)) {
        daysUntilNext = dayZeroPhase.targetDaysUntilNext;
        nextPurchaseIso = new Date(referenceMs + daysUntilNext * DAY_MS).toISOString();
      } else if (targetUrgency === 'soon' && (daysUntilNext <= 0 || daysUntilNext > effectiveHorizonDays)) {
        daysUntilNext = dayZeroPhase.targetDaysUntilNext;
        nextPurchaseIso = new Date(referenceMs + daysUntilNext * DAY_MS).toISOString();
      } else if (targetUrgency === 'buy_now' && daysUntilNext > 0) {
        daysUntilNext = 0;
        nextPurchaseIso = new Date(referenceMs).toISOString();
      }
    }

    const mobileUrgencyStatus: 'buy_now' | 'buy_soon' | 'not_needed' | 'inactive' =
      urgencyStatus === 'soon' ? 'buy_soon' : urgencyStatus;

    const recurrenceSource:
      | 'basal_day_zero_phase'
      | 'real_purchase'
      | 'user_preference'
      | 'basal_v6' = useDayZeroPhase
      ? 'basal_day_zero_phase'
      : realPurchaseCount >= 1
        ? 'real_purchase'
        : hasManualFeedback ||
            hasCustomCycle ||
            Boolean(feedbackAndDecay.activeFeedbackType) ||
            feedbackAndDecay.feedbackCalibratedCycle
          ? 'user_preference'
          : 'basal_v6';

    const basalPkgVol = extractPackageNetVolume({
      sizeText: item.selected_sku ?? resolvedLabel,
      unit: item.unit,
      fallbackNetQuantityBase: physicalCycle.typicalPackSizeBase,
      fallbackBaseUnit: physicalCycle.baseUnit,
    });
    const basalNetDose = Math.round(calibratedDose * basalPkgVol.value * 1000) / 1000;
    const basalDailyHouseholdConsumption =
      !isInactive && effectiveCycleDays !== null && effectiveCycleDays > 0
        ? Math.round((basalNetDose / effectiveCycleDays) * 10000) / 10000
        : 0;
    const effectiveDailyHouseholdConsumption = isInactive
      ? 0
      : feedbackAndDecay.effectiveDailyConsumptionRate !== null &&
          feedbackAndDecay.effectiveDailyConsumptionRate !== undefined
        ? feedbackAndDecay.effectiveDailyConsumptionRate
        : basalCycleSource === 'product_taxonomy_per_capita'
          ? physicalCycle.dailyHouseholdConsumption
          : basalDailyHouseholdConsumption;
    const basalConfidenceReason =
      feedbackAndDecay.reason ||
      item.justificativa_perfil ||
      'Estimativa inicial do Perfil Basal v6 (aguardando histórico real de compras).';

    const effectiveFinalScore =
      item.final_score !== null
        ? Math.max(item.final_score, pofCalibration.priorityRank)
        : pofCalibration.priorityRank;

    const dietaryPreferenceTags = item.dietary_preference_tags ?? [];
    const strictMedicalTags = item.strict_medical_tags ?? [];
    const memberScope: BasalMemberScope = item.member_scope ?? 'full_household';
    const totalHumans =
      item.total_household_humans ??
      profile.summary.total_humans ??
      Math.max(
        1,
        profile.summary.composition.adultsTotal +
          profile.summary.composition.children +
          profile.summary.composition.babies,
      );
    const affectedMembersCount =
      typeof item.affected_members_count === 'number'
        ? item.affected_members_count
        : memberScope === 'full_household'
          ? totalHumans
          : null;
    const effectivePofBlock = item.pof_block ?? pofCalibration.pofBlock;
    const effectivePriorityTier = item.priority_tier ?? pofCalibration.priorityTier;

    const payload: Record<string, unknown> = {
      id: docId,
      uid,
      product_type_key: ptk,
      product_type_label: resolvedLabel,
      produto_generico: resolvedGeneric,
      categoria_macro: resolvedMacro,
      subcategoria: resolvedSub,
      onde_guardamos_efetivo: resolvedRoom,
      origem: 'basal_v6',
      previsao_origem: 'basal_v6',
      prediction_source: 'basal_v6',
      recurrence_source: recurrenceSource,
      ...(useDayZeroPhase && dayZeroPhase
        ? {
            day_zero_phase_bucket: dayZeroPhase.bucket,
            day_zero_synthetic_elapsed_days: dayZeroPhase.syntheticElapsedDays,
          }
        : {}),
      basis: 'basal_ibge',
      prediction_basis: 'basal_ibge',
      onboarding_version: profile.summary.onboarding_version,
      household_archetype: pofCalibration.archetype,
      basal_priority_tier: effectivePriorityTier,
      ...(effectivePofBlock ? { basal_pof_block: effectivePofBlock } : {}),
      ...(pofCalibration.isNonFoodTop7 ? { basal_is_non_food_top7: true } : {}),
      ...(pofCalibration.volumeMultiplier !== 1
        ? { basal_volume_multiplier: pofCalibration.volumeMultiplier }
        : {}),
      ...(pofCalibration.cycleAdjustmentFactor !== 1
        ? { basal_cycle_pof_factor: pofCalibration.cycleAdjustmentFactor }
        : {}),
      dietary_preference_tags: dietaryPreferenceTags,
      strict_medical_tags: strictMedicalTags,
      member_scope: memberScope,
      affected_members_count: affectedMembersCount,
      total_household_humans: totalHumans,
      justificativa_perfil: item.justificativa_perfil ?? basalConfidenceReason,
      brand_price_preference: profile.summary.brand_price_preference ?? null,
      canonical_key_valid: canonicalValid,
      purchase_count: realPurchaseCount,
      real_purchase_count: realPurchaseCount,
      distinct_dates_count: realDistinctDatesCount,
      intervals_count: Math.max(0, realDistinctDatesCount - 1),
      isRecurring: !isInactive,
      recorrente: !isInactive,
      is_recurring: !isInactive,
      recurrence_label: isInactive ? 'Ocasional' : 'Basal v6',
      confidence: 'low',
      confidence_reason: basalConfidenceReason,
      estimated_cycle_days: effectiveCycleDays,
      ciclo_medio_dias: effectiveCycleDays,
      average_cycle_days: effectiveCycleDays,
      raw_estimated_cycle_days: effectiveCycleDays,
      basal_cycle_days: baseCycleDays,
      basal_cycle_source: basalCycleSource,
      per_capita_daily_consumption: physicalCycle.perCapitaDailyConsumption,
      consumption_base_unit: physicalCycle.baseUnit,
      typical_net_quantity_base: physicalCycle.typicalPackSizeBase,
      effective_consumers: physicalCycle.effectiveConsumers,
      routine_factor: physicalCycle.routineFactor,
      ...(validTaxonomyBasal !== null
        ? {
            taxonomy_default_basal_days: validTaxonomyBasal,
            household_cycle_multiplier: householdMultiplier,
          }
        : {}),
      basal_dose: calibratedDose,
      habitual_quantity: calibratedDose,
      quantidade_habitual: calibratedDose,
      basal_unit: item.unit,
      daily_household_consumption: effectiveDailyHouseholdConsumption,
      daily_household_consumption_unit:
        basalCycleSource === 'product_taxonomy_per_capita'
          ? physicalCycle.baseUnit
          : basalPkgVol.unit,
      max_shelf_life_days: feedbackAndDecay.maxShelfLifeDays,
      shelf_life_capped: Boolean(
        feedbackAndDecay.shelfLifeCapped || (!hasCustomCycle && physicalCycle.shelfLifeCappedAt21d),
      ),
      habit_pause_detected: false,
      household_consumption_factor: feedbackAndDecay.householdConsumptionFactor,
      subsequent_missed_trips_count: 0,
      forecast_history: [],
      basal_horizon_weeks: BASAL_V6_HORIZON_WEEKS,
      basal_horizon_days: BASAL_V6_HORIZON_DAYS,
      basal_final_score: effectiveFinalScore,
      ...(item.selected_sku ? { basal_selected_sku: item.selected_sku } : {}),
      days_until_next_purchase: daysUntilNext,
      dias_para_proxima_compra: daysUntilNext,
      days_until_next: daysUntilNext,
      urgency_status: urgencyStatus,
      mobile_urgency_status: mobileUrgencyStatus,
      urgency_score: isInactive ? 0 : feedbackAndDecay.urgencyScore,
      repurchase_probability: isInactive ? 0 : feedbackAndDecay.repurchaseProbability,
      house_trip_horizon_days: feedbackAndDecay.houseTripHorizonDays,
      probability_band: feedbackAndDecay.probabilityBand,
      probability_band_v2: feedbackAndDecay.probabilityBandV2,
      ...(feedbackAndDecay.snoozedUntil ? { snoozed_until: feedbackAndDecay.snoozedUntil } : {}),
      ...(feedbackAndDecay.agoraNaoConsecutiveVotes > 0
        ? { agora_nao_consecutive_votes: feedbackAndDecay.agoraNaoConsecutiveVotes }
        : {}),
      ...(feedbackAndDecay.activeFeedbackType
        ? { active_feedback_type: feedbackAndDecay.activeFeedbackType }
        : {}),
      ...(feedbackAndDecay.activeFeedbackDate
        ? { active_feedback_date: feedbackAndDecay.activeFeedbackDate }
        : {}),
      feedback_calibrated_cycle: feedbackAndDecay.feedbackCalibratedCycle,
      decayed_from_buy_now: feedbackAndDecay.decayedFromBuyNow,
      ...(feedbackAndDecay.decayReason ? { decay_reason: feedbackAndDecay.decayReason } : {}),
      ...(feedbackAndDecay.overdueCycles > 0
        ? { overdue_cycles: feedbackAndDecay.overdueCycles }
        : {}),
      last_purchase_date: lastPurchaseIso,
      next_purchase_date: nextPurchaseIso,
      proxima_compra: nextPurchaseIso,
      last_purchase_id: realGroup?.lastPurchaseId ?? null,
      last_market: realGroup?.lastMarket || null,
      last_unit_price: realGroup?.lastPrice ?? null,
      total_quantity: Number((realGroup?.totalQuantity ?? calibratedDose).toFixed(3)),
      ...(itemFunctionalFamily ? { functional_family: itemFunctionalFamily } : {}),
      recalculated_at: nowIso,
      updated_at: nowIso,
    };

    const metricPlan: BasalMetricWritePlan = {
      docId,
      product_type_key: ptk,
      payload,
    };

    if (!generatedFromPof && !isDedicatedMemberVariant && !hasOwnRealPurchase && itemFunctionalFamily) {
      const existingWinner = emittedBasalByFamily.get(itemFunctionalFamily);
      if (existingWinner) {
        deduplicatedIntraBasalCount += 1;
        if (effectiveFinalScore > existingWinner.score) {
          basalMetrics[existingWinner.index] = metricPlan;
          emittedBasalByFamily.set(itemFunctionalFamily, {
            index: existingWinner.index,
            score: effectiveFinalScore,
          });
        }
        continue;
      }
      emittedBasalByFamily.set(itemFunctionalFamily, {
        index: basalMetrics.length,
        score: effectiveFinalScore,
      });
    }

    basalMetrics.push(metricPlan);
  }

  return {
    basalMetrics,
    blockedZeroCount,
    realCyclePrioritizedCount,
    retiredByFunctionalFamilyCount,
    deduplicatedIntraBasalCount,
    cutRuleFilteredCount,
    householdArchetype,
  };
}
