import type {
  CategoriaMacro,
  CleanItemPreference,
  ItemPreference,
  ManualFeedback,
  OndeGuardamosEfetivo,
  UrgencyStatus,
} from '../types/index.ts';

export type { CleanItemPreference, ItemPreference, ManualFeedback, UrgencyStatus };

// ============================================================================
// CONSTANTES CANÔNICAS DO MOTOR DE PREVISÃO 3.0 (Recompra Mobile + Core)
// ============================================================================

const BUY_NOW_MANUAL_EXPIRATION_DAYS = 5;
export const BUY_NOW_FEEDBACK_VALIDITY_DAYS = 7;
const SOON_THRESHOLD_DAYS = 4;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Parâmetros conceituais de decaimento/dormência por abandono de consumo (`buy_now` -> `inactive`). */
export const BUY_NOW_DECAY_REAL_MIN_OVERDUE_DAYS = 30;
export const BUY_NOW_DECAY_REAL_CYCLE_MULTIPLIER = 2.5;
export const BUY_NOW_DECAY_BASAL_MIN_OVERDUE_DAYS = 21;
export const BUY_NOW_DECAY_BASAL_CYCLE_MULTIPLIER = 1.5;
export const BUY_NOW_DECAY_MAX_OVERDUE_DAYS = 120;
/** Decaimento natural por abandono: compra única (`purchase_count <= 1`) vs recorrente (`purchase_count >= 2`). */
export const ABANDONMENT_SINGLE_INACTIVE_CYCLE_MULT = 3.0;
export const ABANDONMENT_SINGLE_MIN_DAYS_SINCE_LAST = 90;
export const ABANDONMENT_SINGLE_PROGRESSIVE_CYCLE_MULT = 2.0;
export const ABANDONMENT_SINGLE_PROGRESSIVE_MIN_DAYS = 45;
export const ABANDONMENT_RECURRING_DECAY_START_CYCLE_MULT = 2.5;
export const ABANDONMENT_RECURRING_INACTIVE_CYCLE_MULT = 4.0;
export const ABANDONMENT_RECURRING_MIN_OVERDUE_DAYS = 30;
export const ABANDONMENT_RECURRING_INACTIVE_MIN_DAYS_SINCE_LAST = 45;
export const ABANDONMENT_EXTREME_MAX_PROBABILITY = 5;

/** Parâmetros conceituais do motor unificado de Taxa Normalizada + EMA contínua. */
export const EMA_CONSUMPTION_ALPHA = 0.35;
export const EMA_OUTLIER_MIN_RATIO = 0.3;
export const EMA_OUTLIER_MAX_RATIO = 2.5;
/** Parâmetros conceituais de calibração suave de taxa (`R`) por feedbacks do usuário. */
export const JA_ACABOU_RATE_INCREASE_FACTOR = 1.15;
export const JA_ACABOU_RATE_MAX_MULTIPLIER = 2.0;
export const AINDA_TENHO_RATE_DECREASE_FACTOR = 0.9;
export const AINDA_TENHO_RATE_MIN_MULTIPLIER = 0.5;
export const ACABOU_ANTES_EWMA_WEIGHT = 0.35;
export const ACABOU_ANTES_MIN_CYCLE_DAYS = 2;
export const AINDA_TENHO_SINGLE_NEXT_ROUND_MULTIPLIER = 1.1;
export const AINDA_TENHO_REPEAT_MULTIPLIER = 1.15;
export const AINDA_TENHO_MAX_EXPANSION_RATIO = 2.0;
/** Janela imediata de reposição (em dias) para considerar `ainda_tenho` acionável (<= 0 = vencido/hoje). */
export const AINDA_TENHO_ACTIONABLE_WINDOW_DAYS = 0;
export const AGORA_NAO_MIN_COOLDOWN_DAYS = 30;
/** Limites conceituais do Motor V2 para pausas de hábito, viagens perdidas e histórico de acurácia. */
export const PERISHABLE_HABIT_PAUSE_MAX_GAP_DAYS = 45;
export const NON_PERISHABLE_HABIT_PAUSE_MAX_GAP_DAYS = 120;
export const MISSED_TRIPS_PROGRESSIVE_DECAY_MIN = 4;
export const MISSED_TRIPS_INACTIVE_DECAY_MIN = 6;
export const FORECAST_HISTORY_MAX_ENTRIES = 10;
/** Parâmetros conceituais do Horizonte de Compra da Casa (H) e da Lógica Inteligente de 2 Botões. */
export const HOUSE_TRIP_HORIZON_MIN_DAYS = 3;
export const HOUSE_TRIP_HORIZON_MAX_DAYS = 45;
export const HOUSE_TRIP_HORIZON_DEFAULT_DAYS = 7;
export const HOUSE_TRIP_SUPPLY_MIN_ITEMS = 6;
export const HOUSE_TRIP_BLACKOUT_MAX_GAP_DAYS = 90;
/** Teto de probabilidade enquanto um adiamento ativo de `ainda_tenho` mantém o item em `not_needed`. */
export const AINDA_TENHO_POSTPONED_NOT_NEEDED_MAX_PROBABILITY = 35;
export const AGORA_NAO_SNOOZE_MIN_DAYS = 5;
export const AGORA_NAO_SNOOZE_MAX_DAYS = 30;
export const AGORA_NAO_STEP2_CYCLE_MULTIPLIER = 1.0;
export const AGORA_NAO_MAX_CYCLE_MULTIPLIER = 2.0;
/** Regra única EMA de ciclo (2ª NF em diante): ignora < 3d (duplicada) e > 2.5x ciclo (hiato). */
export const CYCLE_EMA_ALPHA = 0.4;
export const CYCLE_EMA_MIN_INTERVAL_DAYS = 3;
export const CYCLE_EMA_MAX_GAP_MULTIPLIER = 2.5;
/** Janela temporal máxima (em dias) para calibração por feedbacks históricos. */
export const FEEDBACK_EWMA_WINDOW_DAYS = 180;
/** Limites conceituais da janela proporcional de `soon` (`clamp(round(ciclo * 0.2), 2, 7)`). */
export const SOON_THRESHOLD_MIN_DAYS = 2;
export const SOON_THRESHOLD_MAX_DAYS = 7;
export const SOON_THRESHOLD_CYCLE_RATIO = 0.2;
/** Limites conceituais de detecção de blackout global de envio de notas fiscais (dias sem nenhuma NF). */
export const GLOBAL_BLACKOUT_MIN_DAYS = 45;
export const GLOBAL_BLACKOUT_MAX_DAYS = 90;
export const GLOBAL_BLACKOUT_RHYTHM_MULTIPLIER = 3.5;

/** Janela 1: janela ativa de 90 dias para burn-rate real e recorrência recente. */
export const ACTIVE_WINDOW_DAYS = 90;

/** Janela 2: janela sazonal de 13 meses (~395 dias) para mediana com expurgo de outliers. */
export const SEASONAL_WINDOW_DAYS = 395;

/** Janela de debounce de feedback rápido (72 horas) — elimina penalidade de contradição. */
export const FEEDBACK_DEBOUNCE_WINDOW_MS = 72 * 60 * 60 * 1000;

/** Razão mínima de ciclo decorrido (< 20% = recém-reposto, empurrado para o fim da fila). */
export const RECENTLY_RESTOCKED_CYCLE_RATIO = 0.2;

/** Mínimo absoluto de compras distintas nos últimos 90 dias em base madura / itens de impulso. */
export const SUGGEST_RECURRING_MIN_90D_PURCHASES = 3;

/** Limite máximo de compras distintas em 90 dias para o estágio Onboarding (N <= 3). */
export const ONBOARDING_MAX_90D_PURCHASES = 3;

/** Limite máximo de compras distintas em 90 dias para o estágio Base em Formação (4 <= N <= 10). */
export const FORMING_MAX_90D_PURCHASES = 10;

/** Mínimo de compras em dias distintos em 90 dias para itens regulares na Base em Formação. */
export const FORMING_STANDARD_MIN_90D_PURCHASES = 2;

/** Mínimo de compras em dias distintos em 90 dias para álcool e doces/chocolates na Base em Formação. */
export const FORMING_IMPULSE_MIN_90D_PURCHASES = 3;

/** Frequência relativa mínima em 90 dias na Base Madura (N > 10): >= 25%. */
export const MATURE_MIN_RELATIVE_FREQUENCY_90D = 0.25;

/** Mínimo absoluto de compras em dias distintos em 90 dias na Base Madura (N > 10): >= 3. */
export const MATURE_MIN_ABSOLUTE_90D_PURCHASES = 3;

export type TemporalWindowUsed =
  | 'window_90d_burn_rate'
  | 'window_13m_median'
  | 'window_passive_memory'
  | 'category_prior';

export type CycleCalculationMode =
  | 'normalized_ema'
  | 'burn_rate_90d'
  | 'seasonal_13m'
  | 'passive_memory'
  | 'category_prior'
  | 'calibrated'
  | 'feedback_adjusted';

export type PredictionConfidence = 'high' | 'medium' | 'low';

export type ProbabilityBand = 'high_certainty' | 'worth_checking' | 'low';

export type ProbabilityBandV2 = 'high' | 'medium' | 'low' | 'not_needed';

export type PredictionBasis = 'basal_ibge' | 'ibge_blended' | 'real_history';

/** Unidade física canônica de taxa e estoque normalizado (`kg`, `l` ou `un`). */
export type NetVolumeUnit = 'kg' | 'l' | 'un';

/** Aceita unidades legadas (`g`, `ml`) na entrada, sempre normalizando para `kg` / `l` / `un`. */
export type LegacyCompatibleNetVolumeUnit = NetVolumeUnit | 'g' | 'ml';

export const FRESH_NON_FREEZABLE_MAX_SHELF_LIFE_DAYS = 21;

export type ShelfLifeTier =
  | 'eggs'
  | 'leafy_fresh_herbs'
  | 'fresh_fruits'
  | 'fresh_vegetables';

export interface BiologicalShelfLifeEvaluation {
  maxShelfLifeDays: number | null;
  shelfLifeTier: ShelfLifeTier | null;
  isPerishable: boolean;
  exemptReason?: string;
}

export interface PackageNetVolume {
  value: number;
  unit: NetVolumeUnit;
  source: 'explicit' | 'unit_direct' | 'parsed_text' | 'taxonomy_fallback' | 'unit_fallback';
}

export interface ForecastHistoryEntry {
  predicted_next_date: string;
  actual_purchase_date: string;
  cycle_days: number;
  daily_household_consumption: number;
  daily_household_consumption_unit: NetVolumeUnit;
  basis: PredictionBasis;
  shelf_life_capped: boolean;
  error_days: number;
}

export type FrequencyClassification = 'recorrente' | 'pontual' | 'em_observacao';

export type RecurrenceDensityRegime = 'onboarding' | 'forming' | 'mature';

export type RecurrenceCategoryProfile =
  | 'household_staple'
  | 'alcohol'
  | 'sweets_chocolates'
  | 'snacks_impulse'
  | 'standard';

export type RecurrencePromotionLabel = 'Recorrente' | 'Ocasional';

export type RecurrenceSource = 'manual_override' | 'user_explicit' | 'auto_adaptive';

export interface AdaptiveRecurrenceEvaluation {
  regime: RecurrenceDensityRegime;
  categoryProfile: RecurrenceCategoryProfile;
  total90dPurchasesCount: number;
  item90dPurchasesCount: number;
  relativeFrequency90d: number;
  minRequiredPurchases: number;
  promotedToRecurring: boolean;
  frequencyClassification: FrequencyClassification;
  label: RecurrencePromotionLabel;
  respectedManualOverride: boolean;
  recurrenceSource: RecurrenceSource;
  reason: string;
}

export type MobileUrgencyStatus = 'buy_now' | 'buy_soon' | 'not_needed' | 'inactive';

export type FeedbackEventType =
  | 'ainda_tenho'
  | 'acabou'
  | 'acabou_antes'
  | 'ja_acabou'
  | 'quero_comprar'
  | 'nao_tenho_interesse'
  | 'agora_nao'
  | 'comprei_agora'
  | 'marcar_recorrente'
  | 'marcar_pontual';

export interface FeedbackEvent {
  id?: string;
  type: FeedbackEventType;
  date: string;
  timestamp?: number;
  note?: string;
  productTypeKey?: string;
}

export interface PurchaseInstance {
  date: string;
  quantity: number;
  unitPrice: number;
  totalPrice?: number;
  market?: string;
  unit?: string;
  itemName?: string;
  productKey?: string;
  sku?: string;
  ean?: string;
  /** Peso/volume líquido unitário da embalagem (ex.: 0.5 para 500g em kg, 1 para 1L em l, 12 para 12 rolos em un). */
  packageNetValue?: number;
  /** Unidade do peso/volume líquido da embalagem (`kg`, `l`, `un`, ou legado `g`/`ml` convertido automaticamente). */
  packageNetUnit?: LegacyCompatibleNetVolumeUnit;
  /** Texto de tamanho/embalagem ou descrição fiscal para extração determinística de volume líquido. */
  sizeText?: string;
}

export interface ConsolidatedSkuBreakdown {
  name: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  netVolume?: number;
  netVolumeUnit?: NetVolumeUnit;
}

export interface ConsolidatedPurchasePoint {
  date: string;
  totalQuantity: number;
  totalPrice: number;
  avgUnitPrice: number;
  market: string;
  unit: string;
  skuCount: number;
  skuBreakdown: ConsolidatedSkuBreakdown[];
  totalNetVolume?: number;
  netVolumeUnit?: NetVolumeUnit;
  daysSincePrevious?: number;
  isAfterSamplingGap?: boolean;
  isHabitPauseGap?: boolean;
}

export interface GlobalReceiptBlackout {
  from: string;
  to: string;
  gapDays: number;
  thresholdDays: number;
}

export interface UnitMixAnalysis {
  isWeighable: boolean;
  hasMixedUnits: boolean;
  unitFamilies: string[];
}

export interface TemporalRegimeAnalysis {
  annotatedHistory: ConsolidatedPurchasePoint[];
  activeRegimeHistory: ConsolidatedPurchasePoint[];
  samplingGapsCount: number;
  globalBlackoutsDetected: number;
  coreCycleDays: number | null;
  habitPauseDetected?: boolean;
}

export interface DebouncedFeedbackResult {
  consolidated: FeedbackEvent[];
  latestEffective: FeedbackEvent | null;
  debouncedCount: number;
}

export interface Motor3PreferenceContext {
  product_type_key?: string;
  display_name?: string | null;
  categoria_macro?: CategoriaMacro | string;
  subcategoria?: string;
  onde_guardamos_efetivo?: OndeGuardamosEfetivo | string;
  manual_override?: boolean;
  manual_feedback?: ManualFeedback;
  custom_cycle_days?: number;
  customCycleDays?: number;
  manual_cadence_days?: number;
  cadence_days?: number;
  average_cycle_days?: number | null;
  is_recurring?: boolean;
  isRecurring?: boolean;
  is_spot?: boolean;
  isSpot?: boolean;
  recurrence_source?: RecurrenceSource;
  ignorar_reposicao?: boolean;
  status?: string;
  historico_nfce_confirmado?: boolean;
  last_purchase_date?: string;
  feedback_history?: FeedbackEvent[];
  feedbackHistory?: FeedbackEvent[];
  last_feedback_type?: FeedbackEventType;
  last_feedback_date?: string;
  alias_keys?: string[];
}

export interface AnalyzeItemRepurchaseInput {
  productTypeKey: string;
  displayName: string;
  instances: ReadonlyArray<PurchaseInstance>;
  referenceDate?: string | Date;
  preference?: Motor3PreferenceContext | null;
  categoriaMacro?: CategoriaMacro | string;
  subcategoria?: string;
  ondeGuardamosEfetivo?: OndeGuardamosEfetivo | string;
  /**
   * Total de compras distintas (notas fiscais) do usuário nos últimos 90 dias ($N$).
   * Controla o limiar adaptativo de promoção automática de recorrência:
   * - Onboarding ($N \le 3$)
   * - Base em Formação ($4 \le N \le 10$)
   * - Base Madura ($N > 10$)
   */
  total90dPurchasesCount?: number;
  /**
   * Quando `true` (padrão do Recompra Mobile), apenas itens marcados explicitamente
   * como recorrentes (ou com pedido ativo `quero_comprar`) recebem `eligibleForReplenishment = true`.
   * Quando `false` (modo pipeline/backfill para histórico sem flags explícitas),
   * itens comprados ativos não silenciados entram como candidatos elegíveis.
   */
  strictRecurringGatekeeper?: boolean;
  /**
   * Ciclo basal padrão (`default_basal_days`) vindo da coleção `product_taxonomy`.
   * Quando informado (inteiro entre 1 e 365), substitui o prior heurístico genérico
   * quando a taxa física `initialDailyConsumptionRate` não for informada diretamente.
   */
  taxonomyBasalCycleDays?: number | null;
  /**
   * Taxa basal física inicial da casa (`R_0 = per_capita_daily_consumption * effective_consumers`),
   * já expressa em `taxonomyBaseUnit` (`kg/dia`, `l/dia` ou `un/dia`).
   */
  initialDailyConsumptionRate?: number | null;
  /** Unidade física canônica da taxonomia (`kg`, `l` ou `un`). */
  taxonomyBaseUnit?: NetVolumeUnit | null;
  /** Quantidade líquida típica de 1 embalagem na unidade base (fallback quando a NF omite peso/volume). */
  taxonomyTypicalNetQuantityBase?: number | null;
  /**
   * Todas as datas de cupons/notas fiscais do usuário (qualquer item) para detectar
   * blackouts globais de envio de notas (ex.: usuário ficou meses sem importar NFs)
   * e impedir que esses hiatos inflam ciclos de itens com 2+ compras.
   */
  userReceiptDates?: ReadonlyArray<string>;
  /**
   * Quando informado, força o estado de compra posterior ao feedback manual
   * (usado pelo pipeline para manter compatibilidade com expiração de `quero_comprar`).
   */
  hasSubsequentPurchaseOverride?: boolean;
  /**
   * Horizonte de Compra da Casa (H, em dias) pré-calculado pela mediana dos intervalos
   * entre viagens de abastecimento do usuário (ou fallback da frequência do household_profile).
   */
  houseTripHorizonDays?: number;
  /**
   * Frequência de compras informada no `household_profile` (ex.: "Toda semana", "A cada 15 dias", "Uma vez por mês")
   * usada como fallback caso o usuário ainda não tenha histórico suficiente de viagens para estimar H.
   */
  householdShoppingFrequency?: string | null;
}

export interface HouseTripRecord {
  date: string;
  itemCount?: number;
}

export interface RepurchaseProbabilityInput {
  elapsedDays: number;
  houseTripHorizonDays: number;
  cycleDays: number;
  dispersionDays?: number | null;
  confidence: PredictionConfidence;
  isBasalWithoutRealHistory?: boolean;
  isIrregular?: boolean;
  isSnoozed?: boolean;
  isInactive?: boolean;
  hasActiveQueroComprar?: boolean;
  isRecurring?: boolean;
  purchaseCount?: number;
  daysUntilNext?: number;
  missedTripsAfterDue?: number;
  isPostponedAindaTenho?: boolean;
}

export interface RepurchaseProbabilityResult {
  repurchaseProbability: number;
  probabilityBand: ProbabilityBand;
  probabilityBandV2: ProbabilityBandV2;
  houseTripHorizonDays: number;
}

export interface AgoraNaoLadderResult {
  acceptedVotes: FeedbackEvent[];
  voteCount: number;
  deduplicatedCount: number;
  step: 0 | 1 | 2 | 3;
  snoozeDays: number;
  snoozedUntilIso: string | null;
  isCurrentlySnoozed: boolean;
  cycleMultiplier: number;
  shouldInactivate: boolean;
  latestVoteDate: string | null;
}

export interface RepurchasePrediction {
  productTypeKey: string;
  displayName: string;
  categoriaMacro: string;
  subcategoria: string;
  ondeGuardamosEfetivo: string;
  totalPurchases: number;
  recent90dPurchasesCount: number;
  recent13mPurchasesCount: number;
  firstPurchaseDate: string | null;
  lastPurchaseDate: string | null;
  daysSinceLastPurchase: number;
  estimatedCycleDays: number | null;
  rawEstimatedCycleDays: number | null;
  daysUntilNext: number | null;
  predictedNextDate: string | null;
  urgencyScore: number;
  urgencyStatus: UrgencyStatus;
  mobileUrgencyStatus: MobileUrgencyStatus;
  repurchaseProbability: number;
  houseTripHorizonDays: number;
  probabilityBand: ProbabilityBand;
  probabilityBandV2: ProbabilityBandV2;
  predictionBasis: PredictionBasis;
  dailyHouseholdConsumption: number;
  dailyHouseholdConsumptionUnit: NetVolumeUnit;
  maxShelfLifeDays: number | null;
  shelfLifeCapped: boolean;
  habitPauseDetected: boolean;
  householdConsumptionFactor: number;
  subsequentMissedTripsCount: number;
  forecastHistory: ForecastHistoryEntry[];
  snoozedUntil?: string | null;
  agoraNaoConsecutiveVotes?: number;
  confidence: PredictionConfidence;
  confidenceReason: string;
  temporalWindowUsed: TemporalWindowUsed;
  cycleCalculationMode: CycleCalculationMode;
  categoryPriorCycleDays: number;
  dailyConsumptionRate: number;
  habitualQuantity: number;
  lastPurchaseQuantity: number;
  lastUnitPrice: number;
  avgUnitPrice: number;
  lastMarket: string;
  samplingGapsCount: number;
  globalReceiptGapsDetected?: number;
  hasMixedUnits?: boolean;
  isWeighableItem?: boolean;
  isPassiveWindowOnly: boolean;
  isRecentlyRestocked: boolean;
  eligibleForReplenishment: boolean;
  isRecurring: boolean;
  frequencyClassification: FrequencyClassification;
  recurrenceLabel: RecurrencePromotionLabel;
  recurrenceRegime: RecurrenceDensityRegime;
  recurrenceCategoryProfile: RecurrenceCategoryProfile;
  recurrenceRelativeFrequency90d: number;
  user90dPurchasesCount: number;
  autoPromotedRecurring: boolean;
  recurrenceSource: RecurrenceSource;
  recurrenceDecisionReason: string;
  suggestMakeRecurring: boolean;
  hasSubsequentPurchase: boolean;
  activeFeedbackType?: FeedbackEventType;
  activeFeedbackDate?: string;
  debouncedFeedbackCount: number;
  feedbackCalibratedCycle?: boolean;
  decayedFromBuyNow?: boolean;
  decayReason?: string;
  overdueCycles?: number;
  consolidatedHistory: ConsolidatedPurchasePoint[];
  activeRegimeHistory: ConsolidatedPurchasePoint[];
}

export interface GenerateAllPredictionsInput {
  itemsByProductType: Record<
    string,
    {
      displayName: string;
      instances: ReadonlyArray<PurchaseInstance>;
      categoriaMacro?: CategoriaMacro | string;
      subcategoria?: string;
      ondeGuardamosEfetivo?: OndeGuardamosEfetivo | string;
      preference?: Motor3PreferenceContext | null;
    }
  >;
  referenceDate?: string | Date;
  /**
   * Total de compras distintas do usuário nos últimos 90 dias ($N$).
   * Quando omitido, é calculado automaticamente a partir das datas únicas
   * presentes nas instâncias dos itens dentro da janela de 90 dias.
   */
  total90dPurchasesCount?: number;
  strictRecurringGatekeeper?: boolean;
}

// ============================================================================
// FUNÇÕES BASE DA ETAPA 2B (100% RETROCOMPATÍVEIS)
// ============================================================================

/**
 * Calcula a janela proporcional de `soon` (`clamp(round(ciclo * 0.2), 2, 7)` dias)
 * para alinhar alertas antecipados ao ritmo real de cada produto (6d -> 2d, 20d -> 4d, 35d+ -> 7d).
 */
export function computeProportionalSoonThresholdDays(cycleDays: number): number {
  if (!Number.isFinite(cycleDays) || cycleDays <= 0) {
    return SOON_THRESHOLD_DAYS;
  }
  return clamp(
    Math.round(cycleDays * SOON_THRESHOLD_CYCLE_RATIO),
    SOON_THRESHOLD_MIN_DAYS,
    SOON_THRESHOLD_MAX_DAYS,
  );
}

/**
 * Avalia o status de urgência de recompra (Motor de Previsão 3.0):
 * - `manualFeedback === 'agora_nao'` -> `'inactive'`
 * - `manualFeedback === 'ainda_tenho'` -> `'not_needed'`
 * - `manualFeedback === 'quero_comprar'`:
 *     expira para `'not_needed'` se `hasSubsequentPurchase === true` OU `daysUntilNext > 5`;
 *     caso contrário mantém `'buy_now'`.
 * - Sem feedback manual:
 *     `daysUntilNext <= 0` -> `'buy_now'`
 *     `daysUntilNext <= soonThresholdDays` (padrão 4d; proporcional no Motor 3.0) -> `'soon'`
 *     caso contrário -> `'not_needed'`.
 */
export function evaluateUrgencyStatus(
  daysUntilNext: number,
  hasSubsequentPurchase: boolean,
  manualFeedback?: ManualFeedback,
  soonThresholdDays = SOON_THRESHOLD_DAYS,
): UrgencyStatus {
  if (!Number.isFinite(daysUntilNext)) {
    throw new RangeError('daysUntilNext deve ser um número finito.');
  }

  if (manualFeedback === 'agora_nao') {
    return 'inactive';
  }

  if (manualFeedback === 'ainda_tenho') {
    return 'not_needed';
  }

  // `quero_comprar` é 100% desacoplado do motor de ciclo/urgência (override apenas de lista ativa).
  if (manualFeedback === 'acabou_antes') {
    if (hasSubsequentPurchase || daysUntilNext > BUY_NOW_MANUAL_EXPIRATION_DAYS) {
      return 'not_needed';
    }
    return 'buy_now';
  }

  if (daysUntilNext <= 0) {
    return 'buy_now';
  }

  const effectiveSoonThreshold = Number.isFinite(soonThresholdDays)
    ? Math.max(1, Math.round(soonThresholdDays))
    : SOON_THRESHOLD_DAYS;
  if (daysUntilNext <= effectiveSoonThreshold) {
    return 'soon';
  }

  return 'not_needed';
}

export interface BuyNowOverdueDecayResult {
  decayedToInactive: boolean;
  inProgressiveDecayZone: boolean;
  overdueDays: number;
  overdueCycles: number;
  decayThresholdDays: number;
  probabilityDecayMultiplier: number;
  probabilityCeiling?: number;
  reason?: string;
}

/**
 * Regra conceitual de decaimento natural por abandono de consumo:
 * um item muito tempo sem ser recomprado deixa de parecer "cada vez mais urgente" e
 * decai progressivamente em probabilidade até entrar em dormência (`inactive`),
 * sempre respeitando pisos mínimos absolutos de dias para proteger ciclos muito curtos.
 *
 * - `basal_v6` sem compra real (`isBasalWithoutRealPurchase === true`):
 *   `overdueDays > min(120, max(21, round(ciclo * 1.5)))` -> `inactive`.
 * - Compra única (`purchaseCount <= 1`):
 *   `overdue_cycles > 3.0` E `daysSinceLastPurchase >= 90` (ou `overdueDays > 120`) -> `inactive` (`prob <= 5%`);
 *   entre `2.0x` e `3.0x` com `daysSinceLastPurchase >= 45`: atenuação progressiva suave.
 * - Recorrente (`purchaseCount >= 2`):
 *   piso absoluto de atraso (`overdueDays >= 30`) protegendo ciclos curtos (ex.: 7d);
 *   entre `2.5x` e `4.0x` (com `overdueDays >= 30`): decaimento progressivo suave da probabilidade;
 *   acima de `4.0x` (com `overdueDays >= 30` e `daysSinceLastPurchase >= 45`) ou `overdueDays > 120`:
 *   decaimento acentuado (`prob <= 5%`) e transição automática para `inactive`.
 */
export function evaluateBuyNowOverdueDecay(params: {
  daysUntilNext: number;
  effectiveCycleDays: number;
  isBasalWithoutRealPurchase?: boolean;
  purchaseCount?: number;
  daysSinceLastPurchase?: number;
  missedTripsAfterDue?: number;
}): BuyNowOverdueDecayResult {
  const safeCycle = clamp(Math.round(params.effectiveCycleDays || 15), 1, 365);
  const rawOverdueDays = params.daysUntilNext < 0 ? Math.abs(params.daysUntilNext) : 0;
  const overdueDays = Math.max(0, Math.round(rawOverdueDays));
  const overdueCyclesRaw = rawOverdueDays > 0 ? rawOverdueDays / safeCycle : 0;
  const overdueCycles = Number(overdueCyclesRaw.toFixed(2));
  const missedTripsAfterDue =
    typeof params.missedTripsAfterDue === 'number' && Number.isFinite(params.missedTripsAfterDue)
      ? Math.max(0, Math.floor(params.missedTripsAfterDue))
      : 0;
  const effectiveDaysSinceLast =
    typeof params.daysSinceLastPurchase === 'number' &&
    Number.isFinite(params.daysSinceLastPurchase) &&
    params.daysSinceLastPurchase >= 0
      ? Math.round(params.daysSinceLastPurchase)
      : safeCycle + overdueDays;

  // 1. Basal v6 sem nenhuma compra real no histórico
  if (params.isBasalWithoutRealPurchase) {
    const decayThresholdDays = Math.min(
      BUY_NOW_DECAY_MAX_OVERDUE_DAYS,
      Math.max(
        BUY_NOW_DECAY_BASAL_MIN_OVERDUE_DAYS,
        Math.round(safeCycle * BUY_NOW_DECAY_BASAL_CYCLE_MULTIPLIER),
      ),
    );
    if (overdueDays > decayThresholdDays) {
      return {
        decayedToInactive: true,
        inProgressiveDecayZone: false,
        overdueDays,
        overdueCycles,
        decayThresholdDays,
        probabilityDecayMultiplier: 0,
        probabilityCeiling: 0,
        reason: `Basal v6 sem compra real atrasado há ${overdueDays}d (${overdueCycles.toFixed(1)}x ciclo, > ${decayThresholdDays}d) — rebaixado para inativo.`,
      };
    }
    return {
      decayedToInactive: false,
      inProgressiveDecayZone: false,
      overdueDays,
      overdueCycles,
      decayThresholdDays,
      probabilityDecayMultiplier: 1,
    };
  }

  // 2. Modo diferenciado por histórico de compras (`purchaseCount` explícito)
  if (typeof params.purchaseCount === 'number' && Number.isFinite(params.purchaseCount)) {
    // 2a. Itens de compra única (`purchase_count <= 1`):
    // 1 NF não gera intervalo real; se o tempo decorrido ultrapassar 2.5x o ciclo basal (ou 120d de atraso),
    // decai imediatamente para `inactive` (eliminando atrasos negativos extremos como -217d / -1217d).
    if (params.purchaseCount <= 1) {
      const cycleThresholdDays = Math.round(safeCycle * CYCLE_EMA_MAX_GAP_MULTIPLIER);
      const decayThresholdDays = Math.min(
        BUY_NOW_DECAY_MAX_OVERDUE_DAYS,
        Math.max(1, cycleThresholdDays),
      );

      if (
        effectiveDaysSinceLast > cycleThresholdDays ||
        (overdueCyclesRaw > ABANDONMENT_SINGLE_INACTIVE_CYCLE_MULT &&
          effectiveDaysSinceLast >= ABANDONMENT_SINGLE_MIN_DAYS_SINCE_LAST) ||
        overdueDays > BUY_NOW_DECAY_MAX_OVERDUE_DAYS
      ) {
        return {
          decayedToInactive: true,
          inProgressiveDecayZone: false,
          overdueDays,
          overdueCycles,
          decayThresholdDays,
          probabilityDecayMultiplier: 0,
          probabilityCeiling: ABANDONMENT_EXTREME_MAX_PROBABILITY,
          reason: `Item de compra única sem recompra há ${effectiveDaysSinceLast}d (> ${CYCLE_EMA_MAX_GAP_MULTIPLIER}x ciclo basal de ${safeCycle}d) — rebaixado para inativo.`,
        };
      }

      if (
        overdueCyclesRaw >= ABANDONMENT_SINGLE_PROGRESSIVE_CYCLE_MULT &&
        effectiveDaysSinceLast >= ABANDONMENT_SINGLE_PROGRESSIVE_MIN_DAYS
      ) {
        const span = Math.max(
          0.1,
          ABANDONMENT_SINGLE_INACTIVE_CYCLE_MULT - ABANDONMENT_SINGLE_PROGRESSIVE_CYCLE_MULT,
        );
        const t = clamp((overdueCyclesRaw - ABANDONMENT_SINGLE_PROGRESSIVE_CYCLE_MULT) / span, 0, 1);
        const multiplier = Number((0.7 - t * 0.45).toFixed(3));
        const ceiling = Math.round(35 - t * 22);
        return {
          decayedToInactive: false,
          inProgressiveDecayZone: true,
          overdueDays,
          overdueCycles,
          decayThresholdDays,
          probabilityDecayMultiplier: multiplier,
          probabilityCeiling: ceiling,
          reason: `Item de compra única sem recompra há ${effectiveDaysSinceLast}d (${overdueCycles.toFixed(1)}x ciclo) — probabilidade em decaimento natural.`,
        };
      }

      return {
        decayedToInactive: false,
        inProgressiveDecayZone: false,
        overdueDays,
        overdueCycles,
        decayThresholdDays,
        probabilityDecayMultiplier: 1,
      };
    }

    // 2b. Itens recorrentes (`purchase_count >= 2`)
    const decayThresholdDays = Math.min(
      BUY_NOW_DECAY_MAX_OVERDUE_DAYS,
      Math.max(
        ABANDONMENT_RECURRING_MIN_OVERDUE_DAYS,
        Math.round(safeCycle * ABANDONMENT_RECURRING_INACTIVE_CYCLE_MULT),
      ),
    );

    if (
      (overdueCyclesRaw > ABANDONMENT_RECURRING_INACTIVE_CYCLE_MULT &&
        overdueDays >= ABANDONMENT_RECURRING_MIN_OVERDUE_DAYS &&
        effectiveDaysSinceLast >= ABANDONMENT_RECURRING_INACTIVE_MIN_DAYS_SINCE_LAST) ||
      overdueDays > BUY_NOW_DECAY_MAX_OVERDUE_DAYS
    ) {
      return {
        decayedToInactive: true,
        inProgressiveDecayZone: false,
        overdueDays,
        overdueCycles,
        decayThresholdDays,
        probabilityDecayMultiplier: 0,
        probabilityCeiling: ABANDONMENT_EXTREME_MAX_PROBABILITY,
        reason: `Item recorrente sem recompra há ${effectiveDaysSinceLast}d (atraso de ${overdueDays}d / ${overdueCycles.toFixed(1)}x ciclo de ${safeCycle}d) — rebaixado por abandono para inativo.`,
      };
    }

    // Zona de decaimento progressivo (2.5x a 4.0x o ciclo estimado, protegido pelo piso mínimo de 30d de atraso)
    if (
      overdueCyclesRaw >= ABANDONMENT_RECURRING_DECAY_START_CYCLE_MULT &&
      overdueDays >= ABANDONMENT_RECURRING_MIN_OVERDUE_DAYS
    ) {
      const span = Math.max(
        0.1,
        ABANDONMENT_RECURRING_INACTIVE_CYCLE_MULT - ABANDONMENT_RECURRING_DECAY_START_CYCLE_MULT,
      );
      const t = clamp(
        (overdueCyclesRaw - ABANDONMENT_RECURRING_DECAY_START_CYCLE_MULT) / span,
        0,
        1,
      );
      const multiplier = Number((0.74 - t * 0.59).toFixed(3));
      const ceiling = Math.round(74 - t * 59);
      return {
        decayedToInactive: false,
        inProgressiveDecayZone: true,
        overdueDays,
        overdueCycles,
        decayThresholdDays,
        probabilityDecayMultiplier: multiplier,
        probabilityCeiling: ceiling,
        reason: `Atraso prolongado de ${overdueDays}d (${overdueCycles.toFixed(1)}x ciclo de ${safeCycle}d) — probabilidade em decaimento progressivo por possível abandono.`,
      };
    }

    // Decaimento adicional V2 por múltiplas notas fiscais da casa após vencimento sem recompra
    if (
      missedTripsAfterDue >= MISSED_TRIPS_INACTIVE_DECAY_MIN &&
      overdueDays >= ABANDONMENT_RECURRING_INACTIVE_MIN_DAYS_SINCE_LAST
    ) {
      return {
        decayedToInactive: true,
        inProgressiveDecayZone: false,
        overdueDays,
        overdueCycles,
        decayThresholdDays,
        probabilityDecayMultiplier: 0,
        probabilityCeiling: ABANDONMENT_EXTREME_MAX_PROBABILITY,
        reason: `Item vencido há ${overdueDays}d sem recompra após ${missedTripsAfterDue} compras da casa — rebaixado para inativo.`,
      };
    }

    if (
      missedTripsAfterDue >= MISSED_TRIPS_PROGRESSIVE_DECAY_MIN &&
      overdueDays >= ABANDONMENT_RECURRING_MIN_OVERDUE_DAYS
    ) {
      const tripSpan = Math.max(1, MISSED_TRIPS_INACTIVE_DECAY_MIN - MISSED_TRIPS_PROGRESSIVE_DECAY_MIN);
      const tTrips = clamp((missedTripsAfterDue - MISSED_TRIPS_PROGRESSIVE_DECAY_MIN) / tripSpan, 0, 1);
      const multiplier = Number((0.62 - tTrips * 0.35).toFixed(3));
      const ceiling = Math.round(48 - tTrips * 26);
      return {
        decayedToInactive: false,
        inProgressiveDecayZone: true,
        overdueDays,
        overdueCycles,
        decayThresholdDays,
        probabilityDecayMultiplier: multiplier,
        probabilityCeiling: ceiling,
        reason: `Item vencido há ${overdueDays}d ignorado em ${missedTripsAfterDue} idas ao mercado — em decaimento gradual para revisão.`,
      };
    }

    return {
      decayedToInactive: false,
      inProgressiveDecayZone: false,
      overdueDays,
      overdueCycles,
      decayThresholdDays,
      probabilityDecayMultiplier: 1,
    };
  }

  // 3. Fallback legado (chamadas diretas sem `purchaseCount`): preserva limiar histórico 2.5x / min 30d / max 120d
  const rawThreshold = Math.max(
    BUY_NOW_DECAY_REAL_MIN_OVERDUE_DAYS,
    Math.round(safeCycle * BUY_NOW_DECAY_REAL_CYCLE_MULTIPLIER),
  );
  const decayThresholdDays = Math.min(BUY_NOW_DECAY_MAX_OVERDUE_DAYS, rawThreshold);

  if (overdueDays > decayThresholdDays) {
    return {
      decayedToInactive: true,
      inProgressiveDecayZone: false,
      overdueDays,
      overdueCycles,
      decayThresholdDays,
      probabilityDecayMultiplier: 0,
      probabilityCeiling: ABANDONMENT_EXTREME_MAX_PROBABILITY,
      reason: `Item sem recompra atrasado há ${overdueDays}d (> ${decayThresholdDays}d) — rebaixado para dormência (inativo).`,
    };
  }

  return {
    decayedToInactive: false,
    inProgressiveDecayZone: false,
    overdueDays,
    overdueCycles,
    decayThresholdDays,
    probabilityDecayMultiplier: 1,
  };
}

export interface FeedbackAndDecayAdjustmentInput {
  baseCycleDays: number;
  anchorDateIso: string;
  referenceDateIso: string;
  preference?: Motor3PreferenceContext | null;
  uniquePurchaseDatesAsc?: ReadonlyArray<string>;
  hasCustomCycleOverride?: boolean;
  isBasalWithoutRealPurchase?: boolean;
  purchaseCount?: number;
  hasSubsequentPurchaseOverride?: boolean;
  houseTripHorizonDays?: number;
  householdShoppingFrequency?: string | null;
  maxShelfLifeDays?: number | null;
  missedTripsAfterDue?: number;
  /** Taxa diária base normalizada (`R`, em `kg/dia`, `l/dia` ou `un/dia`) antes dos feedbacks. */
  baseDailyConsumptionRate?: number | null;
  /** Quantidade normalizada de estoque da última compra/dose basal (`Q`, na unidade base). */
  stockQuantityBase?: number | null;
}

export interface FeedbackAndDecayAdjustmentResult {
  effectiveCycleDays: number | null;
  predictedNextDateIso: string | null;
  daysUntilNext: number | null;
  overdueCycles: number;
  urgencyScore: number;
  urgencyStatus: UrgencyStatus;
  isRecurring: boolean;
  repurchaseProbability: number;
  houseTripHorizonDays: number;
  probabilityBand: ProbabilityBand;
  probabilityBandV2: ProbabilityBandV2;
  maxShelfLifeDays: number | null;
  shelfLifeCapped: boolean;
  householdConsumptionFactor: number;
  effectiveDailyConsumptionRate?: number | null;
  snoozedUntil: string | null;
  agoraNaoConsecutiveVotes: number;
  activeFeedbackType?: FeedbackEventType;
  activeFeedbackDate?: string;
  feedbackCalibratedCycle: boolean;
  decayedFromBuyNow: boolean;
  decayReason?: string;
  reason?: string;
}

/**
 * Converte a frequência de compras declarada no `household_profile` em dias de horizonte (H):
 * - Semanal ("Toda semana" / "semanal" / "weekly") -> 7d
 * - Quinzenal ("A cada 15 dias" / "quinzenal" / "biweekly") -> 14d
 * - Mensal ("Uma vez por mês" / "mensal" / "monthly") -> 30d
 * - 2x por semana -> 4d
 */
export function parseHouseholdFrequencyToHorizonDays(
  shoppingFrequency?: string | null,
): number | null {
  if (!shoppingFrequency || typeof shoppingFrequency !== 'string') return null;
  const norm = normalizeFoldedText(shoppingFrequency);
  if (!norm) return null;
  if (norm.includes('2x') || norm.includes('duas vezes') || norm.includes('twice') || norm.includes('diario')) {
    return 4;
  }
  if (
    norm.includes('toda semana') ||
    norm.includes('semanal') ||
    norm === 'weekly' ||
    norm === '7' ||
    norm === '7d'
  ) {
    return 7;
  }
  if (
    norm.includes('15 dias') ||
    norm.includes('14 dias') ||
    norm.includes('quinzen') ||
    norm === 'biweekly' ||
    norm === '14' ||
    norm === '15' ||
    norm === '14d' ||
    norm === '15d'
  ) {
    return 14;
  }
  if (
    norm.includes('uma vez por mes') ||
    norm.includes('mensal') ||
    norm === 'monthly' ||
    norm === '30' ||
    norm === '30d'
  ) {
    return 30;
  }
  const numericMatch = norm.match(/\b(\d{1,2})\b/);
  if (numericMatch?.[1]) {
    const parsed = Number.parseInt(numericMatch[1], 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return clamp(parsed, HOUSE_TRIP_HORIZON_MIN_DAYS, HOUSE_TRIP_HORIZON_MAX_DAYS);
    }
  }
  return null;
}

/**
 * Calcula o Horizonte de Compra da Casa (`house_trip_horizon_days`, H) em dias:
 * - Mediana dos intervalos entre viagens de abastecimento recentes (últimos 90 dias,
 *   com `>= 6` itens quando a contagem de itens está disponível, ignorando compras no mesmo
 *   dia/dia seguinte e blackouts > 90d).
 * - Quando não há viagens de abastecimento recentes suficientes, cai diretamente na cadência
 *   do `household_profile` (7d semanal, 14d quinzenal, 30d mensal; padrão seguro = 7d), sem
 *   se deixar distorcer por compras pequenas/avulsas de conveniência.
 */
export function computeHouseTripHorizonDays(params: {
  trips?: ReadonlyArray<HouseTripRecord>;
  purchaseDates?: ReadonlyArray<string>;
  householdShoppingFrequency?: string | null;
  referenceDate?: string | Date;
}): number {
  const itemsByDay = new Map<string, number>();

  if (params.trips && params.trips.length > 0) {
    for (const trip of params.trips) {
      if (!trip?.date) continue;
      const dk = toUtcDayKey(trip.date);
      const count =
        typeof trip.itemCount === 'number' && Number.isFinite(trip.itemCount) && trip.itemCount > 0
          ? trip.itemCount
          : 1;
      itemsByDay.set(dk, (itemsByDay.get(dk) ?? 0) + count);
    }
  } else if (params.purchaseDates && params.purchaseDates.length > 0) {
    for (const d of params.purchaseDates) {
      if (!d) continue;
      const dk = toUtcDayKey(d);
      itemsByDay.set(dk, (itemsByDay.get(dk) ?? 0) + 1);
    }
  }

  const allRawDaysAsc = Array.from(itemsByDay.keys()).sort();
  const refDayKey = params.referenceDate
    ? toUtcDayKey(params.referenceDate)
    : allRawDaysAsc.length > 0
      ? allRawDaysAsc[allRawDaysAsc.length - 1]!
      : null;

  // Janela de recência (90d) para impedir que viagens antigas distorçam o ritmo atual da casa
  const recentDaysAsc = refDayKey
    ? allRawDaysAsc.filter((dk) => diffDaysBetweenKeys(dk, refDayKey) <= ACTIVE_WINDOW_DAYS)
    : allRawDaysAsc;

  const hasExplicitItemCounts = Boolean(
    params.trips && params.trips.some((t) => typeof t.itemCount === 'number' && t.itemCount > 0),
  );
  const supplyDaysAsc = hasExplicitItemCounts
    ? recentDaysAsc.filter((dk) => (itemsByDay.get(dk) ?? 0) >= HOUSE_TRIP_SUPPLY_MIN_ITEMS)
    : recentDaysAsc;

  const extractValidGaps = (days: ReadonlyArray<string>): number[] => {
    const gaps: number[] = [];
    for (let i = 1; i < days.length; i += 1) {
      const gap = diffDaysBetweenKeys(days[i - 1]!, days[i]!);
      if (gap >= 2 && gap <= HOUSE_TRIP_BLACKOUT_MAX_GAP_DAYS) {
        gaps.push(gap);
      }
    }
    return gaps;
  };

  const validGaps = supplyDaysAsc.length >= 2 ? extractValidGaps(supplyDaysAsc) : [];

  if (validGaps.length > 0) {
    const medianGap = calculateMedian(validGaps);
    return clamp(
      Math.round(medianGap),
      HOUSE_TRIP_HORIZON_MIN_DAYS,
      HOUSE_TRIP_HORIZON_MAX_DAYS,
    );
  }

  const fromProfile = parseHouseholdFrequencyToHorizonDays(params.householdShoppingFrequency);
  if (fromProfile !== null) {
    return clamp(fromProfile, HOUSE_TRIP_HORIZON_MIN_DAYS, HOUSE_TRIP_HORIZON_MAX_DAYS);
  }

  return HOUSE_TRIP_HORIZON_DEFAULT_DAYS;
}

/**
 * Classifica a probabilidade de recompra (0..100%) nas 3 faixas oficiais retrocompatíveis:
 * - `high_certainty`: >= 75%
 * - `worth_checking`: 50%..74%
 * - `low`: < 50%
 */
export function classifyProbabilityBand(probability: number): ProbabilityBand {
  const safe = Number.isFinite(probability) ? probability : 0;
  if (safe >= 75) return 'high_certainty';
  if (safe >= 50) return 'worth_checking';
  return 'low';
}

/**
 * Classifica a probabilidade de recompra nas 4 faixas V2 orientadas ao horizonte da casa:
 * - `high`: >= 75%
 * - `medium`: 50%..74%
 * - `low`: 25%..49%
 * - `not_needed`: < 25% ou item inativo/silenciado
 */
export function classifyProbabilityBandV2(
  probability: number,
  options?: { isInactive?: boolean; isSnoozed?: boolean },
): ProbabilityBandV2 {
  if (options?.isInactive) return 'not_needed';
  const safe = Number.isFinite(probability) ? probability : 0;
  if (safe >= 75) return 'high';
  if (safe >= 50) return 'medium';
  if (safe >= 25 && !options?.isSnoozed) return 'low';
  return 'not_needed';
}

function parseLocaleDecimalPositive(raw: string): number {
  const parsed = Number(raw.replace(',', '.').trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : NaN;
}

function roundClean4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function normalizeFeedbackEventType(
  raw?: string | null,
): FeedbackEventType | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const norm = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[\s-]+/g, '_');
  if (norm === 'ja_acabou' || norm === 'acabou' || norm === 'acabou_antes' || norm === 'ran_out_early') {
    return 'acabou_antes';
  }
  if (norm === 'ainda_tenho' || norm === 'still_have') return 'ainda_tenho';
  if (norm === 'quero_comprar' || norm === 'buy_now') return 'quero_comprar';
  if (norm === 'agora_nao' || norm === 'not_now') return 'agora_nao';
  if (norm === 'nao_tenho_interesse' || norm === 'not_interested') return 'nao_tenho_interesse';
  if (norm === 'comprei_agora') return 'comprei_agora';
  if (norm === 'marcar_recorrente') return 'marcar_recorrente';
  if (norm === 'marcar_pontual') return 'marcar_pontual';
  return undefined;
}

function convertNetVolumeUnitToken(value: number, rawToken: string): PackageNetVolume | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const u = rawToken.replace(/\.$/, '').toUpperCase();
  if (u === 'KG' || u === 'KILO' || u === 'KILOS' || u === 'QUILO' || u === 'QUILOS') {
    return { value: roundClean4(value), unit: 'kg', source: 'parsed_text' };
  }
  if (u === 'G' || u === 'GR' || u === 'GRAMA' || u === 'GRAMAS') {
    return { value: roundClean4(value / 1000), unit: 'kg', source: 'parsed_text' };
  }
  if (u === 'L' || u === 'LT' || u === 'LTS' || u === 'LITRO' || u === 'LITROS') {
    return { value: roundClean4(value), unit: 'l', source: 'parsed_text' };
  }
  if (u === 'ML') {
    return { value: roundClean4(value / 1000), unit: 'l', source: 'parsed_text' };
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
    u === 'OVOS' ||
    u === 'FOLHA' ||
    u === 'FOLHAS' ||
    u === 'PACOTE' ||
    u === 'PACOTES' ||
    u === 'TABLETE' ||
    u === 'TABLETES'
  ) {
    return { value: roundClean4(value), unit: 'un', source: 'parsed_text' };
  }
  return null;
}

function parseNetVolumeFromText(rawText?: string | null): PackageNetVolume | null {
  if (!rawText) return null;
  const upper = rawText
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (!upper) return null;

  // 1) Multipacks explícitos: "6X350ML", "12 X 1L", "4X200G"
  const multipackMatch = upper.match(
    /(?:^|[\s(/-])(\d{1,2})\s*[X*]\s*(\d+(?:[.,]\d+)?)\s*(KG|KILOS?|QUILOS?|GR|GRAMAS?|G|ML|LITROS?|LTS?|LT|L|UNIDADES?|UNID\.?|UND\.?|UN\.?|ROLOS?|CAPSULAS?|SACHES?|OVOS?)\b/,
  );
  if (multipackMatch) {
    const count = Number(multipackMatch[1]);
    const each = parseLocaleDecimalPositive(multipackMatch[2] ?? '');
    const token = multipackMatch[3] ?? '';
    if (Number.isFinite(count) && count > 0 && Number.isFinite(each)) {
      const converted = convertNetVolumeUnitToken(count * each, token);
      if (converted) return converted;
    }
  }

  // 2) Peso ou volume líquido direto: "500G", "1,5KG", "1L", "900ML"
  const weightOrVolMatch = upper.match(
    /(?:^|[\s(/-])(\d+(?:[.,]\d+)?)\s*(KG|KILOS?|QUILOS?|GR|GRAMAS?|G|ML|LITROS?|LTS?|LT|L)(?=$|[\s)/,.;+-])/,
  );
  if (weightOrVolMatch) {
    const num = parseLocaleDecimalPositive(weightOrVolMatch[1] ?? '');
    const token = weightOrVolMatch[2] ?? '';
    if (Number.isFinite(num)) {
      const converted = convertNetVolumeUnitToken(num, token);
      if (converted) return converted;
    }
  }

  // 3) Embalagens contadas em unidades: "12 ROLOS", "30 OVOS", "C/ 10 CAPSULAS"
  const countedMatch = upper.match(
    /(?:^|[\s(/-])(?:C\/\s*|COM\s+)?(\d{1,4})\s*(UNIDADES?|UNID\.?|UND\.?|UN\.?|ROLOS?|CAPSULAS?|SACHES?|OVOS?|FOLHAS?|PACOTES?|TABLETES?)(?=$|[\s)/,.;+-])/,
  );
  if (countedMatch) {
    const count = Number(countedMatch[1]);
    if (Number.isFinite(count) && count > 0) {
      return { value: roundClean4(count), unit: 'un', source: 'parsed_text' };
    }
  }

  return null;
}

/**
 * Extrai deterministicamente o peso/volume líquido unitário na unidade canônica (`kg`, `l` ou `un`)
 * para a equação física unificada (`daily_household_consumption`).
 * Converte automaticamente `g -> kg` (`/1000`) e `ml -> l` (`/1000`), com fallback opcional
 * para `typical_net_quantity_base` da taxonomia quando a nota fiscal não informar gramatura/volume.
 */
export function extractPackageNetVolume(input: {
  sizeText?: string;
  itemName?: string;
  unit?: string;
  packageNetValue?: number;
  packageNetUnit?: LegacyCompatibleNetVolumeUnit;
  fallbackNetQuantityBase?: number | null;
  fallbackBaseUnit?: NetVolumeUnit | null;
}): PackageNetVolume {
  const hasTaxonomyFallback =
    typeof input.fallbackNetQuantityBase === 'number' &&
    Number.isFinite(input.fallbackNetQuantityBase) &&
    input.fallbackNetQuantityBase > 0 &&
    (input.fallbackBaseUnit === 'kg' ||
      input.fallbackBaseUnit === 'l' ||
      input.fallbackBaseUnit === 'un');

  if (
    typeof input.packageNetValue === 'number' &&
    Number.isFinite(input.packageNetValue) &&
    input.packageNetValue > 0 &&
    input.packageNetUnit
  ) {
    const u = input.packageNetUnit;
    if (u === 'g') {
      return { value: roundClean4(input.packageNetValue / 1000), unit: 'kg', source: 'explicit' };
    }
    if (u === 'ml') {
      return { value: roundClean4(input.packageNetValue / 1000), unit: 'l', source: 'explicit' };
    }
    return {
      value: roundClean4(input.packageNetValue),
      unit: u,
      source: 'explicit',
    };
  }

  const unitNorm = normalizeFoldedText(input.unit).replace(/[^a-z]/g, '');
  if (unitNorm === 'kg' || unitNorm === 'kilo' || unitNorm === 'quilo') {
    return { value: 1, unit: 'kg', source: 'unit_direct' };
  }
  if (unitNorm === 'g' || unitNorm === 'gr' || unitNorm === 'grama' || unitNorm === 'gramas') {
    return { value: 0.001, unit: 'kg', source: 'unit_direct' };
  }
  if (unitNorm === 'l' || unitNorm === 'lt' || unitNorm === 'litro' || unitNorm === 'litros') {
    return { value: 1, unit: 'l', source: 'unit_direct' };
  }
  if (unitNorm === 'ml') {
    return { value: 0.001, unit: 'l', source: 'unit_direct' };
  }

  const fromSize = parseNetVolumeFromText(input.sizeText);
  if (fromSize) {
    if (!hasTaxonomyFallback || fromSize.unit === input.fallbackBaseUnit) {
      return fromSize;
    }
    // Se a taxonomia espera `kg`/`l` mas o texto só capturou contagem discreta (`un`), prefere fallback físico
    if (fromSize.unit === 'un' && (input.fallbackBaseUnit === 'kg' || input.fallbackBaseUnit === 'l')) {
      return {
        value: roundClean4(input.fallbackNetQuantityBase!),
        unit: input.fallbackBaseUnit,
        source: 'taxonomy_fallback',
      };
    }
    return fromSize;
  }

  const fromName = parseNetVolumeFromText(input.itemName);
  if (fromName) {
    if (!hasTaxonomyFallback || fromName.unit === input.fallbackBaseUnit) {
      return fromName;
    }
    if (fromName.unit === 'un' && (input.fallbackBaseUnit === 'kg' || input.fallbackBaseUnit === 'l')) {
      return {
        value: roundClean4(input.fallbackNetQuantityBase!),
        unit: input.fallbackBaseUnit,
        source: 'taxonomy_fallback',
      };
    }
    return fromName;
  }

  if (hasTaxonomyFallback) {
    return {
      value: roundClean4(input.fallbackNetQuantityBase!),
      unit: input.fallbackBaseUnit!,
      source: 'taxonomy_fallback',
    };
  }

  return { value: 1, unit: 'un', source: 'unit_fallback' };
}

const FREEZABLE_OR_MEAT_SHELF_EXEMPT_RE =
  /\b(congelad|freezer|polpa|prato pronto|lasanha|pizza congelada|nugget|hamburguer|sorvete|picole|acai congelad|pao de queijo congelad|carne|bovin|suin|ave|aves|frango|peixe|peixaria|pescado|camarao|salmao|tilapia|alcatra|patinho|contra file|file mignon|picanha|costela|maminha|acem|coxao|sobrecoxa|peito de frango|file de frango|linguica|bacon|salsicha|churrasco)\b/;

const LONG_SHELF_LIFE_EXEMPT_RE =
  /\b(uht|longa vida|em po|desidratad|conserva|enlatad|lata|extrato|molho|geleia|passata|torrada|torradas|farinha|mistura para|biscoito|bolacha|cookie|panetone|chocotone|parmesao|queijo ralado|creme de leite|leite condensado|leite de coco|azeite|oleo|vinagre|arroz|feijao|macarrao|massa seca|acucar|sal|cafe|cha|achocolatado|aveia|granola|cereal|fruta seca|frutas secas|uva passa|ameixa seca|damasco seco|banana passa|tomate seco|tomate pelado|castanha|amendoim|nozes|amendoa|pistache|oleaginosa|palmito|azeitona|suco|nectar|chips|salgadinho|batata palha|batata chips|pure instantaneo|tempero seco|tempero em po|oregano seco|pimenta do reino|caldo de|ovo de pascoa|ovo de chocolate)\b/;

const FRESH_EGGS_RE = /\b(ovo|ovos)\b/;

const LEAFY_HERBS_AND_GREENS_FRESH_RE =
  /\b(erva fresca|ervas frescas|cheiro verde|coentro|salsinha|salsa fresca|cebolinha|manjericao|hortela|alecrim fresco|tomilho fresco|rucula|agriao|espinafre|almeirao|chicoria|verdura|verduras|folhoso|folhosos|folha|folhas|alface|couve|repolho|acelga|brocolis|couve flor|salada pronta|mix de folhas|escarola|rabanete)\b/;

const FRESH_FRUITS_RE =
  /\b(morango|framboesa|mirtilo|amora|frutas vermelhas|uva|uvas|mamao|banana|pessego|ameixa|caqui|figo|manga|abacaxi|melancia|melao|abacate|kiwi|pera|salada de frutas|acerola|jabuticaba|pitaya|carambola|maca|laranja|limao|tangerina|mexerica|ponkan|goiaba|maracuja|coco verde|roma|cereja|damasco|nectarina|caju|graviola|fruta)\b/;

const FRESH_VEGETABLES_RE =
  /\b(tomate|cenoura|batata|cebola|alho|abobrinha|abobora|pepino|pimentao|berinjela|beterraba|chuchu|mandioca|aipim|macaxeira|inhame|cara|quiabo|vagem|aspargo|milho verde|ervilha fresca|gengibre|mandioquinha|nabo|palmito fresco|cogumelo|shimeji|shiitake|champignon fresco|legume|legumes|hortalica|hortalicas)\b/;

/**
 * Avalia deterministicamente o teto único de validade curta (`maxShelfLifeDays = 21`)
 * restrito exclusivamente a perecíveis frescos não congeláveis:
 * - Ovos
 * - Folhosos / Verduras / Temperos frescos
 * - Frutas frescas
 * - Legumes frescos
 *
 * Todas as demais categorias — incluindo pães/padaria, carnes/aves/peixes, frios e queijos,
 * laticínios, congelados, despensa/mercearia, bebidas, limpeza, higiene e pet — ficam isentas
 * (`maxShelfLifeDays: null`) para que o motor utilize livremente o intervalo real das NFs.
 */
export function evaluateBiologicalShelfLifeCap(input: {
  productTypeKey?: string;
  categoriaMacro?: CategoriaMacro | string;
  subcategoria?: string;
  ondeGuardamosEfetivo?: OndeGuardamosEfetivo | string;
  displayName?: string;
}): BiologicalShelfLifeEvaluation {
  const macro = normalizeFoldedText(input.categoriaMacro);
  const sub = normalizeFoldedText(input.subcategoria);
  const room = normalizeFoldedText(input.ondeGuardamosEfetivo);
  const name = normalizeFoldedText(input.displayName);
  const key = normalizeFoldedText(input.productTypeKey).replace(/[._-]+/g, ' ');
  const combined = `${macro} ${sub} ${name} ${key}`.trim();
  const itemText = `${sub} ${name} ${key}`.trim();

  // 1. Isenção absoluta: congelados / freezer / carnes / aves / peixes / polpas / pratos prontos
  if (
    room.includes('freezer') ||
    room.includes('congelad') ||
    macro.includes('acougue') ||
    macro.includes('peixaria') ||
    macro.includes('carnes') ||
    macro.includes('congelad') ||
    sub.includes('congelad') ||
    sub.includes('carne') ||
    sub.includes('ave') ||
    sub.includes('peixe') ||
    sub.includes('pescado') ||
    key.startsWith('congelados ') ||
    key.startsWith('frutas e polpas congeladas ') ||
    key.startsWith('polpas ') ||
    FREEZABLE_OR_MEAT_SHELF_EXEMPT_RE.test(combined)
  ) {
    return {
      maxShelfLifeDays: null,
      shelfLifeTier: null,
      isPerishable: false,
      exemptReason: 'freezable_or_meat',
    };
  }

  // 2. Isenção absoluta: limpeza, higiene, pet, utilidades, bebidas e secos/enlatados/processados longa vida
  if (
    macro.includes('limpeza') ||
    macro.includes('higiene') ||
    macro.includes('pet') ||
    macro.includes('utilidades') ||
    macro.includes('bebida') ||
    room.includes('lavanderia') ||
    room.includes('area de servico') ||
    room.includes('banheiro') ||
    room.includes('pet') ||
    room.includes('adega') ||
    room.includes('bar') ||
    sub.includes('fruta seca') ||
    sub.includes('frutas secas') ||
    sub.includes('castanha') ||
    sub.includes('oleaginosa') ||
    sub.includes('conserva') ||
    sub.includes('desidratad') ||
    sub.includes('suco') ||
    sub.includes('molho') ||
    sub.includes('extrato') ||
    sub.includes('geleia') ||
    key.startsWith('frutas secas ') ||
    key.startsWith('castanhas ') ||
    key.startsWith('sucos ') ||
    key.startsWith('molhos ') ||
    key.startsWith('conservas ') ||
    key.startsWith('temperos secos ') ||
    key.startsWith('especiarias ') ||
    LONG_SHELF_LIFE_EXEMPT_RE.test(itemText)
  ) {
    return {
      maxShelfLifeDays: null,
      shelfLifeTier: null,
      isPerishable: false,
      exemptReason: 'non_perishable_or_long_life',
    };
  }

  const isNonProduceExemptMacro =
    macro.includes('padaria') ||
    macro.includes('frios') ||
    macro.includes('laticin') ||
    macro.includes('despensa') ||
    macro.includes('mercearia') ||
    macro.includes('doces') ||
    macro.includes('bomboniere') ||
    macro.includes('snack');

  // 3. Categoria 1 com teto único de 21d — Ovos (mesmo quando classificados sob Frios/Laticínios ou Hortifrúti)
  if (
    key.startsWith('ovos ') ||
    sub.includes('ovos') ||
    (!macro.includes('padaria') &&
      !macro.includes('despensa') &&
      !macro.includes('mercearia') &&
      !macro.includes('doces') &&
      !macro.includes('bomboniere') &&
      FRESH_EGGS_RE.test(name))
  ) {
    return {
      maxShelfLifeDays: FRESH_NON_FREEZABLE_MAX_SHELF_LIFE_DAYS,
      shelfLifeTier: 'eggs',
      isPerishable: true,
    };
  }

  // 4. Isenção explícita: pães / padaria, frios e queijos, laticínios e despensa/mercearia (sem teto curto)
  if (
    macro.includes('padaria') ||
    sub.includes('paes') ||
    sub.includes('pao') ||
    key.startsWith('paes ') ||
    key.startsWith('padaria ')
  ) {
    return {
      maxShelfLifeDays: null,
      shelfLifeTier: null,
      isPerishable: false,
      exemptReason: 'bakery_no_short_cap',
    };
  }

  if (
    macro.includes('frios') ||
    macro.includes('laticin') ||
    sub.includes('frios') ||
    sub.includes('queijo') ||
    sub.includes('laticin') ||
    sub.includes('leite') ||
    sub.includes('iogurte') ||
    sub.includes('manteiga') ||
    key.startsWith('frios ') ||
    key.startsWith('queijos ') ||
    key.startsWith('leites ') ||
    key.startsWith('iogurtes ') ||
    key.startsWith('laticinios ') ||
    key.startsWith('manteigas ')
  ) {
    return {
      maxShelfLifeDays: null,
      shelfLifeTier: null,
      isPerishable: false,
      exemptReason: 'dairy_coldcuts_no_short_cap',
    };
  }

  // 5. Categoria 2 com teto único de 21d — Folhosos / Verduras / Temperos frescos
  if (
    key.startsWith('verduras ') ||
    key.startsWith('folhosos ') ||
    key.startsWith('temperos frescos ') ||
    key.startsWith('ervas frescas ') ||
    sub.includes('verdura') ||
    sub.includes('folha') ||
    sub.includes('folhoso') ||
    sub.includes('erva fresca') ||
    sub.includes('ervas frescas') ||
    sub.includes('tempero fresco') ||
    sub.includes('temperos frescos') ||
    (!isNonProduceExemptMacro && LEAFY_HERBS_AND_GREENS_FRESH_RE.test(itemText))
  ) {
    return {
      maxShelfLifeDays: FRESH_NON_FREEZABLE_MAX_SHELF_LIFE_DAYS,
      shelfLifeTier: 'leafy_fresh_herbs',
      isPerishable: true,
    };
  }

  // 6. Categoria 3 com teto único de 21d — Frutas frescas
  if (
    key.startsWith('frutas ') ||
    key.startsWith('frutas citricas ') ||
    key.startsWith('frutas tropicais ') ||
    key.startsWith('frutas vermelhas ') ||
    sub.includes('fruta') ||
    (!isNonProduceExemptMacro && FRESH_FRUITS_RE.test(itemText))
  ) {
    return {
      maxShelfLifeDays: FRESH_NON_FREEZABLE_MAX_SHELF_LIFE_DAYS,
      shelfLifeTier: 'fresh_fruits',
      isPerishable: true,
    };
  }

  // 7. Categoria 4 com teto único de 21d — Legumes frescos (e hortifrúti fresco remanescente)
  if (
    key.startsWith('legumes ') ||
    key.startsWith('hortalicas ') ||
    key.startsWith('raizes ') ||
    key.startsWith('tuberculos ') ||
    key.startsWith('cogumelos ') ||
    sub.includes('legume') ||
    sub.includes('hortalica') ||
    sub.includes('raiz') ||
    sub.includes('tuberculo') ||
    sub.includes('cogumelo') ||
    (!isNonProduceExemptMacro && FRESH_VEGETABLES_RE.test(itemText)) ||
    macro.includes('hortifruti') ||
    room.includes('fruteira')
  ) {
    return {
      maxShelfLifeDays: FRESH_NON_FREEZABLE_MAX_SHELF_LIFE_DAYS,
      shelfLifeTier: 'fresh_vegetables',
      isPerishable: true,
    };
  }

  // 8. Despensa / Armário / Mercearia e demais categorias -> sem teto curto
  if (
    room.includes('despensa') ||
    room.includes('armario') ||
    macro.includes('despensa') ||
    macro.includes('mercearia')
  ) {
    return {
      maxShelfLifeDays: null,
      shelfLifeTier: null,
      isPerishable: false,
      exemptReason: 'pantry_shelf_stable',
    };
  }

  return {
    maxShelfLifeDays: null,
    shelfLifeTier: null,
    isPerishable: false,
    exemptReason: 'general_category',
  };
}

/**
 * Calcula a probabilidade contínua de recompra (`0..100`) no Horizonte de Compra da Casa (`H`)
 * via curva logística suave comparando `elapsed_days + H` contra o ciclo `C` e dispersão `σ`,
 * aplicando tetos conceituais para itens irregulares ou `basal_v6` sem histórico real.
 */
export function computeRepurchaseProbability(
  params: RepurchaseProbabilityInput,
): RepurchaseProbabilityResult {
  const safeHorizon = clamp(
    Math.round(
      Number.isFinite(params.houseTripHorizonDays) && params.houseTripHorizonDays > 0
        ? params.houseTripHorizonDays
        : HOUSE_TRIP_HORIZON_DEFAULT_DAYS,
    ),
    HOUSE_TRIP_HORIZON_MIN_DAYS,
    HOUSE_TRIP_HORIZON_MAX_DAYS,
  );

  if (params.isInactive) {
    return {
      repurchaseProbability: 0,
      probabilityBand: 'low',
      probabilityBandV2: 'not_needed',
      houseTripHorizonDays: safeHorizon,
    };
  }

  if (params.hasActiveQueroComprar) {
    return {
      repurchaseProbability: 95,
      probabilityBand: 'high_certainty',
      probabilityBandV2: 'high',
      houseTripHorizonDays: safeHorizon,
    };
  }

  const safeCycle = Math.max(1, Number.isFinite(params.cycleDays) ? params.cycleDays : 15);
  const safeElapsed = Math.max(0, Number.isFinite(params.elapsedDays) ? params.elapsedDays : 0);
  const sigma =
    typeof params.dispersionDays === 'number' &&
    Number.isFinite(params.dispersionDays) &&
    params.dispersionDays > 0
      ? params.dispersionDays
      : safeCycle * 0.25;

  // Escala suave da curva logística combinando proporção do ciclo e dispersão observada (σ).
  // Quando `daysUntilNext` efetivo está disponível (ex.: após adiamento de `ainda_tenho`), usa
  // `safeHorizon - daysUntilNext` (algebricamente idêntico a `elapsed + H - cycle` sem adiamento).
  const scale = Math.max(2, safeCycle * 0.2, sigma * 0.75);
  const margin =
    typeof params.daysUntilNext === 'number' && Number.isFinite(params.daysUntilNext)
      ? safeHorizon - params.daysUntilNext
      : safeElapsed + safeHorizon - safeCycle;
  const logisticRaw = 100 / (1 + Math.exp(-margin / scale));

  // Teto conceitual por confiança / origem (itens irregulares ou basal_v6 sem histórico real não afirmam high_certainty)
  let ceiling = 99;
  if (params.isBasalWithoutRealHistory) {
    ceiling = 72;
  } else if (params.isIrregular || params.confidence === 'low') {
    ceiling = 74;
  } else if (params.confidence === 'medium') {
    ceiling = 92;
  }

  if (params.isRecurring === false) {
    ceiling = Math.min(ceiling, 45);
  }

  let effectiveProb = Math.min(logisticRaw, ceiling);

  if (params.isSnoozed) {
    effectiveProb = Math.min(effectiveProb * 0.25, 18);
  } else if (params.isPostponedAindaTenho) {
    effectiveProb = Math.min(effectiveProb, AINDA_TENHO_POSTPONED_NOT_NEEDED_MAX_PROBABILITY);
  } else {
    // Decaimento natural por abandono de consumo quando o item está muito atrasado sem recompra
    const inferredDaysUntilNext =
      typeof params.daysUntilNext === 'number' && Number.isFinite(params.daysUntilNext)
        ? params.daysUntilNext
        : safeCycle - safeElapsed;
    if (inferredDaysUntilNext < 0) {
      const inferredPurchaseCount =
        typeof params.purchaseCount === 'number' && Number.isFinite(params.purchaseCount)
          ? params.purchaseCount
          : params.isBasalWithoutRealHistory
            ? 0
            : params.isRecurring === false
              ? 1
              : 2;
      const abandonmentDecay = evaluateBuyNowOverdueDecay({
        daysUntilNext: inferredDaysUntilNext,
        effectiveCycleDays: safeCycle,
        isBasalWithoutRealPurchase: params.isBasalWithoutRealHistory === true,
        purchaseCount: inferredPurchaseCount,
        daysSinceLastPurchase: safeElapsed,
        missedTripsAfterDue: params.missedTripsAfterDue,
      });
      if (abandonmentDecay.decayedToInactive) {
        effectiveProb = Math.min(effectiveProb, ABANDONMENT_EXTREME_MAX_PROBABILITY);
      } else if (abandonmentDecay.inProgressiveDecayZone) {
        effectiveProb = effectiveProb * abandonmentDecay.probabilityDecayMultiplier;
        if (typeof abandonmentDecay.probabilityCeiling === 'number') {
          effectiveProb = Math.min(effectiveProb, abandonmentDecay.probabilityCeiling);
        }
      }
    }
  }

  const rounded = clamp(Math.round(effectiveProb), 0, 100);
  return {
    repurchaseProbability: rounded,
    probabilityBand: classifyProbabilityBand(rounded),
    probabilityBandV2: classifyProbabilityBandV2(rounded, {
      isInactive: params.isInactive,
      isSnoozed: params.isSnoozed,
    }),
    houseTripHorizonDays: safeHorizon,
  };
}


function isFeedbackAfterLastPurchase(
  ev: FeedbackEvent,
  lastPurchaseRaw: string | undefined,
): boolean {
  if (!lastPurchaseRaw) return true;
  const lastPurchaseDayKey = toUtcDayKey(lastPurchaseRaw);
  const lastPurchaseDayMs = dayKeyToUtcMs(lastPurchaseDayKey);
  const lastPurchaseHasRealTime = hasRealPurchaseTimeComponent(lastPurchaseRaw);
  const lastPurchaseExactMs = parseExactEventMs(lastPurchaseRaw);

  const evDayKey = toUtcDayKey(ev.date);
  const evDayMs = dayKeyToUtcMs(evDayKey);
  if (evDayMs > lastPurchaseDayMs) return true;
  if (evDayMs < lastPurchaseDayMs) return false;

  const evHasTime =
    hasExplicitTimeComponent(ev.date) ||
    (typeof ev.timestamp === 'number' && Number.isFinite(ev.timestamp) && ev.timestamp > 0);
  if (evHasTime && lastPurchaseHasRealTime) {
    return parseExactEventMs(ev.date, ev.timestamp) >= lastPurchaseExactMs;
  }
  if (
    !lastPurchaseHasRealTime &&
    (ev.type === 'quero_comprar' || ev.type === 'acabou' || ev.type === 'acabou_antes')
  ) {
    return false;
  }
  return true;
}

/**
 * Avalia a escada de 3 passos do botão `agora_nao` com trava rígida de 1 voto por janela:
 * - Deduplica cliques repetidos em < 72h OU enquanto `snoozed_until` anterior ainda estiver ativo
 *   (ex.: clicar de manhã e à noite conta estritamente como 1 único voto).
 * - Qualquer compra (NF) posterior ou reversão explícita (`quero_comprar`/`acabou`/`acabou_antes`)
 *   reseta a contagem consecutiva de votos `agora_nao`.
 * - Passo 1 (1º voto): snooze de `clamp(H, 5, 14)d`, derruba probabilidade durante o snooze, NÃO altera ciclo.
 * - Passo 2 (2º voto consecutivo em nova janela após expirar o snooze, sem NF no meio): novo snooze + alonga ciclo em +18% (teto 2x).
 * - Passo 3 (3º+ voto consecutivo sem NF no meio): move para `inactive` (dormência) até retornar em nova NF.
 */
export function evaluateAgoraNaoLadder(params: {
  rawEvents: ReadonlyArray<FeedbackEvent>;
  uniquePurchaseDatesAsc: ReadonlyArray<string>;
  referenceDateIso: string;
  houseTripHorizonDays: number;
}): AgoraNaoLadderResult {
  const snoozeDays = clamp(
    Math.round(
      Number.isFinite(params.houseTripHorizonDays) && params.houseTripHorizonDays > 0
        ? params.houseTripHorizonDays
        : HOUSE_TRIP_HORIZON_DEFAULT_DAYS,
    ),
    AGORA_NAO_SNOOZE_MIN_DAYS,
    AGORA_NAO_SNOOZE_MAX_DAYS,
  );

  const lastPurchaseRaw =
    params.uniquePurchaseDatesAsc.length > 0
      ? params.uniquePurchaseDatesAsc[params.uniquePurchaseDatesAsc.length - 1]
      : undefined;

  const sortedAfterPurchase = [...params.rawEvents]
    .filter((ev) => Boolean(ev && ev.type && ev.date) && isFeedbackAfterLastPurchase(ev, lastPurchaseRaw))
    .sort(
      (a, b) =>
        parseExactEventMs(a.date, a.timestamp) - parseExactEventMs(b.date, b.timestamp),
    );

  // Se houve reversão explícita positiva (`quero_comprar` / `acabou` / `acabou_antes` / `ja_acabou`), conta apenas `agora_nao` posteriores a ela
  let lastPositiveReversalIdx = -1;
  for (let i = 0; i < sortedAfterPurchase.length; i += 1) {
    const t = normalizeFeedbackEventType(sortedAfterPurchase[i]!.type) ?? sortedAfterPurchase[i]!.type;
    if (t === 'quero_comprar' || t === 'acabou' || t === 'acabou_antes' || t === 'ja_acabou') {
      lastPositiveReversalIdx = i;
    }
  }
  const relevantTail =
    lastPositiveReversalIdx >= 0
      ? sortedAfterPurchase.slice(lastPositiveReversalIdx + 1)
      : sortedAfterPurchase;

  const agoraNaoCandidates = relevantTail.filter((ev) => ev.type === 'agora_nao');
  if (agoraNaoCandidates.length === 0) {
    return {
      acceptedVotes: [],
      voteCount: 0,
      deduplicatedCount: 0,
      step: 0,
      snoozeDays,
      snoozedUntilIso: null,
      isCurrentlySnoozed: false,
      cycleMultiplier: 1,
      shouldInactivate: false,
      latestVoteDate: null,
    };
  }

  const acceptedVotes: FeedbackEvent[] = [];
  let deduplicatedCount = 0;
  let prevAcceptedMs = -Infinity;
  let prevSnoozedUntilMs = -Infinity;

  for (const ev of agoraNaoCandidates) {
    const evMs = parseExactEventMs(ev.date, ev.timestamp);
    if (acceptedVotes.length === 0) {
      acceptedVotes.push(ev);
      prevAcceptedMs = evMs;
      prevSnoozedUntilMs = evMs + snoozeDays * MS_PER_DAY;
      continue;
    }

    // Trava de 1 voto por janela: ignora se < 72h OU se snoozed_until anterior ainda está ativo
    const within72h = evMs - prevAcceptedMs < FEEDBACK_DEBOUNCE_WINDOW_MS;
    const withinActiveSnooze = evMs < prevSnoozedUntilMs;
    if (within72h || withinActiveSnooze) {
      deduplicatedCount += 1;
      continue;
    }

    acceptedVotes.push(ev);
    prevAcceptedMs = evMs;
    prevSnoozedUntilMs = evMs + snoozeDays * MS_PER_DAY;
  }

  const voteCount = acceptedVotes.length;
  const latestVote = acceptedVotes[voteCount - 1]!;
  const latestVoteMs = parseExactEventMs(latestVote.date, latestVote.timestamp);
  const refMs = hasExplicitTimeComponent(params.referenceDateIso)
    ? parseExactEventMs(params.referenceDateIso)
    : dayKeyToUtcMs(params.referenceDateIso);

  if (voteCount >= 3) {
    return {
      acceptedVotes,
      voteCount,
      deduplicatedCount,
      step: 3,
      snoozeDays,
      snoozedUntilIso: null,
      isCurrentlySnoozed: false,
      cycleMultiplier: 1,
      shouldInactivate: true,
      latestVoteDate: latestVote.date,
    };
  }

  const snoozedUntilMs = latestVoteMs + snoozeDays * MS_PER_DAY;
  const snoozedUntilIso = new Date(snoozedUntilMs).toISOString();
  const isCurrentlySnoozed = refMs < snoozedUntilMs;
  const step: 1 | 2 = voteCount === 2 ? 2 : 1;
  // Snooze limpo: NUNCA distorce R nem o ciclo estimado nos passos 1 e 2.
  const cycleMultiplier = 1;

  return {
    acceptedVotes,
    voteCount,
    deduplicatedCount,
    step,
    snoozeDays,
    snoozedUntilIso,
    isCurrentlySnoozed,
    cycleMultiplier,
    shouldInactivate: false,
    latestVoteDate: latestVote.date,
  };
}

export interface StillHaveEligibilityInput {
  anchorDayKey: string | null;
  feedbackDayKey: string;
  cycleDays: number;
  urgencyStatusAtFeedback?: UrgencyStatus;
}

export interface StillHaveEligibilityResult {
  isActionable: boolean;
  daysUntilNextAtFeedback: number | null;
}

/**
 * Trava conceitual para `ainda_tenho` (`still_have`):
 * Só considera o feedback acionável (para alongar ciclo e empurrar `next_purchase_date`)
 * se, na data do feedback, o item já estava vencido ou na janela imediata de reposição
 * (`days_until_next_purchase <= 2` ou `urgency_status === 'buy_now'`).
 * Se ocorrer confortavelmente dentro do prazo (`days_until_next_purchase > 2`),
 * trata como confirmação neutra de que a previsão está correta, sem alterar ciclo nem data.
 */
export function evaluateStillHaveActionability(
  input: StillHaveEligibilityInput,
): StillHaveEligibilityResult {
  const safeCycle = Math.max(1, Math.round(input.cycleDays));
  if (input.anchorDayKey) {
    const rawElapsedDays = diffDaysBetweenKeys(input.anchorDayKey, input.feedbackDayKey);
    if (rawElapsedDays < 0) {
      return {
        isActionable: input.urgencyStatusAtFeedback === 'buy_now',
        daysUntilNextAtFeedback: null,
      };
    }
    const daysUntilNextAtFeedback = safeCycle - rawElapsedDays;
    const isActionable =
      daysUntilNextAtFeedback <= AINDA_TENHO_ACTIONABLE_WINDOW_DAYS ||
      input.urgencyStatusAtFeedback === 'buy_now';
    return { isActionable, daysUntilNextAtFeedback };
  }
  return {
    isActionable: input.urgencyStatusAtFeedback === 'buy_now',
    daysUntilNextAtFeedback: null,
  };
}

export interface RanOutEarlyEligibilityInput {
  anchorDayKey: string | null;
  feedbackDayKey: string;
  cycleDays: number;
}

export interface RanOutEarlyEligibilityResult {
  canShortenCycle: boolean;
  elapsedDaysAtFeedback: number | null;
  daysUntilNextAtFeedback: number | null;
}

/**
 * Trava simétrica para `acabou_antes` (`ran_out_early`):
 * Só encurta o ciclo se, na data do feedback, o item realmente tiver acabado
 * ANTES da data prevista (`days_until_next_purchase > 0`).
 * Se já estava vencido (`days_until_next_purchase <= 0`), mantém a urgência imediata
 * sem encurtar artificialmente o ciclo.
 */
export function evaluateRanOutEarlyActionability(
  input: RanOutEarlyEligibilityInput,
): RanOutEarlyEligibilityResult {
  const safeCycle = Math.max(1, Math.round(input.cycleDays));
  if (!input.anchorDayKey) {
    return {
      canShortenCycle: false,
      elapsedDaysAtFeedback: null,
      daysUntilNextAtFeedback: null,
    };
  }
  const rawElapsedDays = diffDaysBetweenKeys(input.anchorDayKey, input.feedbackDayKey);
  if (rawElapsedDays < 0) {
    return {
      canShortenCycle: false,
      elapsedDaysAtFeedback: null,
      daysUntilNextAtFeedback: null,
    };
  }
  const daysUntilNextAtFeedback = safeCycle - rawElapsedDays;
  return {
    canShortenCycle: daysUntilNextAtFeedback > 0,
    elapsedDaysAtFeedback: Math.max(1, rawElapsedDays),
    daysUntilNextAtFeedback,
  };
}

/**
 * Helper conceitual compartilhado (usado pelo `basal_v6` e alinhado ao Motor 3.0)
 * para aplicar os feedbacks inteligentes (`quero_comprar`, `agora_nao` com escada de 3 passos,
 * `nao_tenho_interesse`, `ainda_tenho`, `acabou_antes`), decaimento de `buy_now` -> `inactive`
 * e cálculo da probabilidade contínua de recompra no Horizonte da Casa (H).
 */
export function applyFeedbackAndDecayToCycleAnchor(
  input: FeedbackAndDecayAdjustmentInput,
): FeedbackAndDecayAdjustmentResult {
  const refDayKey = toUtcDayKey(input.referenceDateIso);
  const anchorDayKey = toUtcDayKey(input.anchorDateIso);
  const anchorTimeSuffix =
    input.anchorDateIso.length >= 19 && input.anchorDateIso.includes('T')
      ? input.anchorDateIso.slice(10)
      : 'T00:00:00.000Z';

  const houseTripHorizonDays =
    typeof input.houseTripHorizonDays === 'number' &&
    Number.isFinite(input.houseTripHorizonDays) &&
    input.houseTripHorizonDays > 0
      ? clamp(
          Math.round(input.houseTripHorizonDays),
          HOUSE_TRIP_HORIZON_MIN_DAYS,
          HOUSE_TRIP_HORIZON_MAX_DAYS,
        )
      : computeHouseTripHorizonDays({
          householdShoppingFrequency: input.householdShoppingFrequency,
          referenceDate: input.referenceDateIso,
        });

  const pref = input.preference ?? null;
  const purchaseDatesAsc = [...(input.uniquePurchaseDatesAsc ?? [])].sort(
    (a, b) => parseExactEventMs(a) - parseExactEventMs(b),
  );
  const rawEvents = collectFeedbackEvents(pref);
  const debounced = consolidateFeedbacksWith72hDebounce(rawEvents, purchaseDatesAsc);
  const latestFeedback = debounced.latestEffective;
  const simpleManualFeedback = normalizeFeedbackEventType(pref?.manual_feedback);

  const hasSubsequentPurchase = input.hasSubsequentPurchaseOverride === true;
  const effectiveFeedbackType: FeedbackEventType | undefined =
    latestFeedback?.type ?? (!hasSubsequentPurchase ? simpleManualFeedback : undefined);
  const effectiveFeedbackDate = latestFeedback?.date;

  const baseCycleClamped = clamp(Math.round(input.baseCycleDays), 1, 365);
  const maxShelfLifeDays =
    typeof input.maxShelfLifeDays === 'number' &&
    Number.isFinite(input.maxShelfLifeDays) &&
    input.maxShelfLifeDays >= 1
      ? Math.round(input.maxShelfLifeDays)
      : null;

  const hasBaseRate =
    typeof input.baseDailyConsumptionRate === 'number' &&
    Number.isFinite(input.baseDailyConsumptionRate) &&
    input.baseDailyConsumptionRate > 0;
  const baseStockQty =
    typeof input.stockQuantityBase === 'number' &&
    Number.isFinite(input.stockQuantityBase) &&
    input.stockQuantityBase > 0
      ? input.stockQuantityBase
      : hasBaseRate
        ? input.baseDailyConsumptionRate! * baseCycleClamped
        : 1;
  const baseRate = hasBaseRate
    ? input.baseDailyConsumptionRate!
    : baseStockQty / Math.max(1, baseCycleClamped);

  let effectiveRate = baseRate;
  let effectiveCycleDays = baseCycleClamped;
  let shelfLifeCapped = false;
  if (!input.hasCustomCycleOverride && maxShelfLifeDays !== null && effectiveCycleDays > maxShelfLifeDays) {
    effectiveCycleDays = maxShelfLifeDays;
    shelfLifeCapped = true;
  }
  let feedbackCalibratedCycle = false;
  let householdConsumptionFactor = 1;

  const agoraNaoLadder = evaluateAgoraNaoLadder({
    rawEvents,
    uniquePurchaseDatesAsc: purchaseDatesAsc,
    referenceDateIso: input.referenceDateIso,
    houseTripHorizonDays,
  });

  // Calibração suave sobre a taxa normalizada `R` restrita à janela recente (<= 180d)
  let cycleBeforeAindaTenho = effectiveCycleDays;
  if (!input.hasCustomCycleOverride) {
    const recentConsolidated = debounced.consolidated.filter((ev) => {
      const ageDays = diffDaysBetweenKeys(toUtcDayKey(ev.date), refDayKey);
      return ageDays >= 0 && ageDays <= FEEDBACK_EWMA_WINDOW_DAYS;
    });

    // `ja_acabou` / `acabou_antes` / `acabou`: eleva suavemente R em +15% por ocorrência antecipada (teto 2x)
    const acabouAntesEvents = recentConsolidated.filter(
      (ev) => ev.type === 'acabou_antes' || ev.type === 'acabou' || ev.type === 'ja_acabou',
    );
    let actionableAcabouCount = 0;
    for (const ev of acabouAntesEvents) {
      const evDayKey = toUtcDayKey(ev.date);
      const ranOutEval = evaluateRanOutEarlyActionability({
        anchorDayKey,
        feedbackDayKey: evDayKey,
        cycleDays: effectiveCycleDays,
      });
      if (ranOutEval.canShortenCycle) {
        actionableAcabouCount += 1;
      }
    }
    if (actionableAcabouCount > 0) {
      const rateIncrease = Math.min(
        JA_ACABOU_RATE_MAX_MULTIPLIER,
        Math.pow(JA_ACABOU_RATE_INCREASE_FACTOR, actionableAcabouCount),
      );
      effectiveRate = baseRate * rateIncrease;
      effectiveCycleDays = clamp(
        Math.round(baseStockQty / Math.max(0.00001, effectiveRate)),
        ACABOU_ANTES_MIN_CYCLE_DAYS,
        365,
      );
      householdConsumptionFactor = Number((1 / rateIncrease).toFixed(3));
      feedbackCalibratedCycle = true;
    }

    // `quero_comprar`: 100% neutro na taxa R, ciclo e previsão.

    // `ainda_tenho`: neutro se previsão estiver no futuro (`daysUntilNext > 0`);
    // se vencida/hoje (`daysUntilNext <= 0`), reduz suavemente R em -10% (piso 0.5x) e adia data.
    cycleBeforeAindaTenho = effectiveCycleDays;
    const aindaTenhoEvents = recentConsolidated.filter((ev) => ev.type === 'ainda_tenho');
    const calibratableAindaTenhoEvents = aindaTenhoEvents.filter((ev) => {
      const stillHaveEval = evaluateStillHaveActionability({
        anchorDayKey,
        feedbackDayKey: toUtcDayKey(ev.date),
        cycleDays: cycleBeforeAindaTenho,
      });
      return (
        stillHaveEval.daysUntilNextAtFeedback !== null &&
        stillHaveEval.daysUntilNextAtFeedback <= 0
      );
    });
    if (calibratableAindaTenhoEvents.length > 0) {
      const rateDecrease = Math.max(
        AINDA_TENHO_RATE_MIN_MULTIPLIER,
        Math.pow(AINDA_TENHO_RATE_DECREASE_FACTOR, calibratableAindaTenhoEvents.length),
      );
      effectiveRate = effectiveRate * rateDecrease;
      const lengthened = clamp(
        Math.round(baseStockQty / Math.max(0.00001, effectiveRate)),
        1,
        365,
      );
      if (lengthened !== effectiveCycleDays) {
        effectiveCycleDays = lengthened;
      }
      householdConsumptionFactor = Number(
        clamp(baseRate / Math.max(0.00001, effectiveRate), 0.5, AINDA_TENHO_MAX_EXPANSION_RATIO).toFixed(3),
      );
      feedbackCalibratedCycle = true;
    }

    // `agora_nao` Passos 1 e 2: snooze limpo sem distorcer R ou ciclo.

    // Reaplica trava biológica após calibrações de feedback quando perecível fresco não-congelável
    if (maxShelfLifeDays !== null && effectiveCycleDays > maxShelfLifeDays) {
      effectiveCycleDays = maxShelfLifeDays;
      shelfLifeCapped = true;
    }
  }

  // Alinhamento direto de urgência ao Horizonte de Compra da Casa (H)
  let targetDayKey = addDaysToDayKey(anchorDayKey, effectiveCycleDays);
  let daysUntilNext = diffDaysBetweenKeys(refDayKey, targetDayKey);
  let urgencyStatus: UrgencyStatus =
    daysUntilNext <= 0 ? 'buy_now' : daysUntilNext <= houseTripHorizonDays ? 'soon' : 'not_needed';
  let decayedFromBuyNow = false;
  let decayReason: string | undefined;
  let reason: string | undefined;

  const isIgnored =
    pref?.ignorar_reposicao === true ||
    effectiveFeedbackType === 'nao_tenho_interesse';

  const isLegacyUndatedAgoraNao =
    !latestFeedback &&
    agoraNaoLadder.voteCount === 0 &&
    simpleManualFeedback === 'agora_nao' &&
    !hasSubsequentPurchase;

  const isAgoraNaoDormant = agoraNaoLadder.shouldInactivate || isLegacyUndatedAgoraNao;
  const isAgoraNaoSnoozed = !isAgoraNaoDormant && agoraNaoLadder.isCurrentlySnoozed;

  const isAcabouAntesFresh =
    (effectiveFeedbackType === 'acabou_antes' ||
      effectiveFeedbackType === 'acabou' ||
      effectiveFeedbackType === 'ja_acabou') &&
    !hasSubsequentPurchase &&
    (!effectiveFeedbackDate ||
      Math.max(0, diffDaysBetweenKeys(toUtcDayKey(effectiveFeedbackDate), refDayKey)) <=
        BUY_NOW_FEEDBACK_VALIDITY_DAYS);

  const isAindaTenhoActive =
    effectiveFeedbackType === 'ainda_tenho' && !hasSubsequentPurchase;
  const latestAindaFbDayKey = effectiveFeedbackDate
    ? toUtcDayKey(effectiveFeedbackDate)
    : refDayKey;
  const isAindaTenhoActionable =
    isAindaTenhoActive &&
    evaluateStillHaveActionability({
      anchorDayKey,
      feedbackDayKey: latestAindaFbDayKey,
      cycleDays: cycleBeforeAindaTenho,
      urgencyStatusAtFeedback: !effectiveFeedbackDate ? urgencyStatus : undefined,
    }).isActionable;
  const isAindaTenhoNeutralConfirmation = isAindaTenhoActive && !isAindaTenhoActionable;

  const elapsedDays = Math.max(0, diffDaysBetweenKeys(anchorDayKey, refDayKey));
  const resolvedPurchaseCount =
    typeof input.purchaseCount === 'number' && Number.isFinite(input.purchaseCount)
      ? input.purchaseCount
      : input.isBasalWithoutRealPurchase
        ? 0
        : input.uniquePurchaseDatesAsc && input.uniquePurchaseDatesAsc.length > 0
          ? input.uniquePurchaseDatesAsc.length
          : undefined;
  let inProgressiveDecayZone = false;
  let progressiveDecayReason: string | undefined;

  if (isIgnored || isAgoraNaoDormant) {
    urgencyStatus = 'inactive';
    if (agoraNaoLadder.shouldInactivate) {
      reason = `Item rebaixado para ocasional/inativo após ${agoraNaoLadder.voteCount} votos consecutivos de "Agora não" sem nova compra.`;
    } else if (isLegacyUndatedAgoraNao) {
      reason = 'Silenciado por feedback "Agora não".';
    }
  } else if (isAcabouAntesFresh) {
    urgencyStatus = 'buy_now';
    if (daysUntilNext > 0) {
      targetDayKey = refDayKey;
      daysUntilNext = 0;
    }
    reason = feedbackCalibratedCycle
      ? `Feedback "Já acabou" elevou urgência imediata e ajustou taxa (+15%, ciclo ${effectiveCycleDays}d).`
      : `Feedback "Já acabou" manteve urgência imediata (${effectiveCycleDays}d).`;
  } else if (isAgoraNaoSnoozed) {
    urgencyStatus = 'not_needed';
    reason = `Adiado temporariamente (${agoraNaoLadder.step}º voto "Agora não", snooze ${agoraNaoLadder.snoozeDays}d) sem alterar taxa.`;
  } else if (isAindaTenhoActionable) {
    const postponeDays = Math.max(
      houseTripHorizonDays,
      Math.round(effectiveCycleDays * 0.3),
    );
    const rawPostponedDayKey = addDaysToDayKey(latestAindaFbDayKey, postponeDays);
    targetDayKey =
      dayKeyToUtcMs(rawPostponedDayKey) <= dayKeyToUtcMs(targetDayKey)
        ? addDaysToDayKey(targetDayKey, 1)
        : rawPostponedDayKey;
    daysUntilNext = diffDaysBetweenKeys(refDayKey, targetDayKey);
    const postponeSoonThreshold = Math.max(1, Math.floor(postponeDays / 2));
    if (daysUntilNext <= 0) {
      urgencyStatus = 'buy_now';
      const decay = evaluateBuyNowOverdueDecay({
        daysUntilNext,
        effectiveCycleDays,
        isBasalWithoutRealPurchase: input.isBasalWithoutRealPurchase,
        purchaseCount: resolvedPurchaseCount,
        daysSinceLastPurchase: elapsedDays,
      });
      if (decay.decayedToInactive) {
        urgencyStatus = 'inactive';
        decayedFromBuyNow = true;
        decayReason = decay.reason;
        reason = decay.reason;
      } else if (decay.inProgressiveDecayZone) {
        inProgressiveDecayZone = true;
        progressiveDecayReason = decay.reason;
        reason = decay.reason;
      } else {
        reason = `Adiamento de "Ainda tenho" (+${postponeDays}d) expirou — item voltou para reposição.`;
      }
    } else if (postponeDays > 1 && daysUntilNext <= postponeSoonThreshold) {
      urgencyStatus = 'soon';
      reason = `Adiamento de "Ainda tenho" (+${postponeDays}d) próximo do vencimento.`;
    } else {
      urgencyStatus = 'not_needed';
      reason = `Adiado temporariamente (+${postponeDays}d) e taxa reduzida (-10%) por feedback "Ainda tenho".`;
    }
  } else if (urgencyStatus === 'buy_now') {
    const decay = evaluateBuyNowOverdueDecay({
      daysUntilNext,
      effectiveCycleDays,
      isBasalWithoutRealPurchase: input.isBasalWithoutRealPurchase,
      purchaseCount: resolvedPurchaseCount,
      daysSinceLastPurchase: elapsedDays,
    });
    if (decay.decayedToInactive) {
      urgencyStatus = 'inactive';
      decayedFromBuyNow = true;
      decayReason = decay.reason;
      reason = decay.reason;
    } else if (decay.inProgressiveDecayZone) {
      inProgressiveDecayZone = true;
      progressiveDecayReason = decay.reason;
      reason = decay.reason;
    }
  } else if (isAindaTenhoNeutralConfirmation) {
    reason =
      'Feedback "Ainda tenho" com previsão no futuro tratado como confirmação neutra sem alterar taxa ou data prevista.';
  }

  const isInactive = urgencyStatus === 'inactive';
  const isRecurringResult = !isIgnored && !isAgoraNaoDormant && !isInactive;

  const probResult = computeRepurchaseProbability({
    elapsedDays,
    houseTripHorizonDays,
    cycleDays: effectiveCycleDays,
    confidence: 'low',
    isBasalWithoutRealHistory: input.isBasalWithoutRealPurchase === true,
    isSnoozed: isAgoraNaoSnoozed,
    isInactive,
    hasActiveQueroComprar: isAcabouAntesFresh,
    isRecurring: isRecurringResult,
    purchaseCount: resolvedPurchaseCount,
    daysUntilNext,
    missedTripsAfterDue: input.missedTripsAfterDue,
    isPostponedAindaTenho: isAindaTenhoActionable && urgencyStatus === 'not_needed',
  });

  if (inProgressiveDecayZone && !decayedFromBuyNow && urgencyStatus === 'buy_now') {
    if (probResult.repurchaseProbability < 50) {
      urgencyStatus = probResult.repurchaseProbability < 30 ? 'not_needed' : 'soon';
    }
    if (progressiveDecayReason) {
      reason = progressiveDecayReason;
    }
  }

  const finalIsInactive = urgencyStatus === 'inactive';
  const overdueCycles =
    !finalIsInactive && daysUntilNext < 0
      ? Number((Math.abs(daysUntilNext) / Math.max(1, effectiveCycleDays)).toFixed(2))
      : 0;
  const urgencyScore = finalIsInactive
    ? 0
    : isAcabouAntesFresh
      ? 100
      : isAgoraNaoSnoozed
        ? 10
        : clamp(Math.round((elapsedDays / Math.max(1, effectiveCycleDays)) * 100), 0, 150);

  const canonicalFeedbackType = normalizeFeedbackEventType(effectiveFeedbackType);
  const isExpiredOrNeutralImmediateFeedback =
    canonicalFeedbackType === 'quero_comprar' ||
    (canonicalFeedbackType === 'acabou_antes' && !isAcabouAntesFresh);
  const reportedActiveFeedbackType = isExpiredOrNeutralImmediateFeedback
    ? undefined
    : canonicalFeedbackType;
  const reportedActiveFeedbackDate = isExpiredOrNeutralImmediateFeedback
    ? undefined
    : effectiveFeedbackDate;

  return {
    effectiveCycleDays: finalIsInactive ? null : effectiveCycleDays,
    predictedNextDateIso: finalIsInactive ? null : `${targetDayKey}${anchorTimeSuffix}`,
    daysUntilNext: finalIsInactive ? null : daysUntilNext,
    overdueCycles,
    urgencyScore,
    urgencyStatus,
    isRecurring: isRecurringResult,
    repurchaseProbability: finalIsInactive ? 0 : probResult.repurchaseProbability,
    houseTripHorizonDays: probResult.houseTripHorizonDays,
    probabilityBand: finalIsInactive ? 'low' : probResult.probabilityBand,
    probabilityBandV2: finalIsInactive ? 'not_needed' : probResult.probabilityBandV2,
    maxShelfLifeDays,
    shelfLifeCapped,
    householdConsumptionFactor,
    effectiveDailyConsumptionRate: finalIsInactive
      ? null
      : Math.max(0.0001, roundClean4(effectiveRate)),
    snoozedUntil: isAgoraNaoSnoozed ? agoraNaoLadder.snoozedUntilIso : null,
    agoraNaoConsecutiveVotes: agoraNaoLadder.voteCount,
    activeFeedbackType: reportedActiveFeedbackType,
    activeFeedbackDate: reportedActiveFeedbackDate,
    feedbackCalibratedCycle,
    decayedFromBuyNow,
    decayReason,
    reason,
  };
}

/**
 * Filtra a cesta recorrente descartando linhas órfãs sem `product_type_key`
 * ou com `display_name` nulo, indefinido ou vazio/somente espaços.
 */
export function filterCleanRecurringBasket(
  preferences: ReadonlyArray<ItemPreference>,
): CleanItemPreference[] {
  const clean: CleanItemPreference[] = [];

  for (const preference of preferences) {
    const productTypeKey =
      typeof preference.product_type_key === 'string'
        ? preference.product_type_key.trim()
        : '';

    const displayName =
      typeof preference.display_name === 'string'
        ? preference.display_name.trim()
        : '';

    if (productTypeKey.length === 0 || displayName.length === 0) {
      continue;
    }

    clean.push({
      ...preference,
      product_type_key: productTypeKey,
      display_name: displayName,
    });
  }

  return clean;
}

// ============================================================================
// UTILITÁRIOS INTERNOS DE DATA, TEXTO E ESTATÍSTICA
// ============================================================================

function normalizeFoldedText(value?: string | null): string {
  if (!value) {
    return '';
  }
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function toUtcDayKey(input: string | Date): string {
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      return new Date().toISOString().slice(0, 10);
    }
    return input.toISOString().slice(0, 10);
  }
  const trimmed = input.trim();
  const isoDayMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoDayMatch?.[1]) {
    return isoDayMatch[1];
  }
  const brMatch = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (brMatch?.[1] && brMatch[2] && brMatch[3]) {
    return `${brMatch[3]}-${brMatch[2]}-${brMatch[1]}`;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

function dayKeyToUtcMs(dayKey: string): number {
  const normalized = toUtcDayKey(dayKey);
  const ms = Date.parse(`${normalized}T12:00:00.000Z`);
  return Number.isFinite(ms) ? ms : Date.now();
}

function hasExplicitTimeComponent(dateStr?: string | null): boolean {
  if (!dateStr) return false;
  return /T\d{2}:\d{2}/.test(dateStr);
}

/**
 * Diferencia timestamps de NF com horário real de strings date-only normalizadas para meia-noite UTC
 * (`YYYY-MM-DDT00:00:00.000Z` / `YYYY-MM-DDT00:00:00Z`), evitando que um `quero_comprar` do mesmo dia
 * vença artificialmente uma compra sem horário explícito.
 */
function hasRealPurchaseTimeComponent(dateStr?: string | null): boolean {
  if (!hasExplicitTimeComponent(dateStr)) return false;
  if (/T00:00:00(?:\.0+)?(?:Z|[+-]00:00)?$/i.test(dateStr!.trim())) {
    return false;
  }
  return true;
}

function parseExactEventMs(dateStr: string, explicitTs?: number): number {
  if (typeof explicitTs === 'number' && Number.isFinite(explicitTs) && explicitTs > 0) {
    return explicitTs;
  }
  const parsed = Date.parse(dateStr);
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  return dayKeyToUtcMs(dateStr);
}

function diffDaysBetweenKeys(olderDayKey: string, newerDayKey: string): number {
  return Math.round((dayKeyToUtcMs(newerDayKey) - dayKeyToUtcMs(olderDayKey)) / MS_PER_DAY);
}

function addDaysToDayKey(dayKey: string, daysToAdd: number): string {
  const baseMs = dayKeyToUtcMs(dayKey);
  const nextMs = baseMs + Math.round(daysToAdd) * MS_PER_DAY;
  return new Date(nextMs).toISOString().slice(0, 10);
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

// ============================================================================
// PRIMITIVAS ESTATÍSTICAS E TEMPORAIS DO MOTOR 3.0
// ============================================================================

/**
 * Calcula a mediana aritmética de um conjunto numérico.
 */
export function calculateMedian(numbers: ReadonlyArray<number>): number {
  const valid = numbers.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (valid.length === 0) {
    return 0;
  }
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 0) {
    return ((valid[mid - 1] ?? 0) + (valid[mid] ?? 0)) / 2;
  }
  return valid[mid] ?? 0;
}

/**
 * Calcula a mediana ponderada (weighted median) para dar maior peso
 * aos intervalos de consumo mais recentes sem ser distorcida por outliers.
 */
export function calculateWeightedMedian(
  values: ReadonlyArray<number>,
  weights: ReadonlyArray<number>,
): number {
  if (values.length === 0) {
    return 0;
  }
  if (values.length === 1) {
    return values[0] ?? 0;
  }

  const pairs = values
    .map((value, idx) => ({
      value,
      weight: Math.max(0.0001, Number.isFinite(weights[idx]) ? (weights[idx] as number) : 1),
    }))
    .filter((pair) => Number.isFinite(pair.value))
    .sort((a, b) => a.value - b.value);

  if (pairs.length === 0) {
    return 0;
  }

  const totalWeight = pairs.reduce((sum, p) => sum + p.weight, 0);
  const halfWeight = totalWeight / 2;
  let cumulative = 0;

  for (const pair of pairs) {
    cumulative += pair.weight;
    if (cumulative >= halfWeight) {
      return pair.value;
    }
  }

  return pairs[pairs.length - 1]?.value ?? 0;
}

/**
 * Peso exponencial de recência do Motor 3.0:
 * `exp(-ageDays / 120)` combinado com reforço para janela <= 90d (1.35x),
 * <= 180d (1.0x) e amortecimento acima de 180d (0.5x).
 */
export function computeRecencyWeight(referenceLastDate: Date, endDateStr: string): number {
  const refDayKey = toUtcDayKey(referenceLastDate);
  const endDayKey = toUtcDayKey(endDateStr);
  const ageDays = Math.max(0, diffDaysBetweenKeys(endDayKey, refDayKey));

  const decay = Math.exp(-ageDays / 120);
  const windowBoost = ageDays <= 90 ? 1.35 : ageDays <= 180 ? 1.0 : 0.5;
  return Math.max(0.05, decay * windowBoost);
}

/**
 * Expurga intervalos extremos na janela sazonal de 13 meses:
 * - limita a `[1, 395]` dias
 * - remove intervalos acima de `max(21, 3 * mediana)`
 * - para 4+ intervalos, aplica cerca superior de Tukey (`Q3 + 1.5 * IQR`).
 */
export function expungeExtremeIntervals13m(rawIntervals: ReadonlyArray<number>): number[] {
  const bounded = rawIntervals
    .filter((d) => Number.isFinite(d) && d >= 1 && d <= SEASONAL_WINDOW_DAYS)
    .sort((a, b) => a - b);

  if (bounded.length <= 2) {
    return bounded;
  }

  const med = calculateMedian(bounded);
  const capByMedian = Math.max(21, med * 3);
  let filtered = bounded.filter((d) => d <= capByMedian);
  if (filtered.length === 0) {
    return bounded;
  }

  if (filtered.length >= 4) {
    const q1Idx = Math.floor((filtered.length - 1) * 0.25);
    const q3Idx = Math.floor((filtered.length - 1) * 0.75);
    const q1 = filtered[q1Idx] ?? filtered[0] ?? 0;
    const q3 = filtered[q3Idx] ?? filtered[filtered.length - 1] ?? 0;
    const iqr = Math.max(1, q3 - q1);
    const tukeyUpperFence = q3 + 1.5 * iqr;
    const tukeyFiltered = filtered.filter((d) => d <= tukeyUpperFence);
    if (tukeyFiltered.length >= 2) {
      filtered = tukeyFiltered;
    }
  }

  return filtered;
}

/**
 * Prior determinístico de ciclo (em dias) por categoria / cômodo / nome
 * para cold-start (1 compra) ou memória passiva (> 13 meses).
 *
 * - Hortifrúti & Pães Frescos: 6 dias
 * - Laticínios & Frios: 12 dias
 * - Carnes & Congelados: 17 dias
 * - Despensa Básica & Bebidas: 25 dias
 * - Limpeza, Área de Serviço, Higiene & Pet: 38 dias
 */
export function getCategoryPriorCycleDays(
  subcategoria?: string,
  ondeGuardamos?: string,
  displayName?: string,
  categoriaMacro?: string,
): number {
  const macro = normalizeFoldedText(categoriaMacro);
  const sub = normalizeFoldedText(subcategoria);
  const storage = normalizeFoldedText(ondeGuardamos);
  const name = normalizeFoldedText(displayName);
  const combined = `${macro} ${sub} ${storage} ${name}`;

  // 1. Hortifrúti & Pães Frescos (6 dias)
  if (
    macro.includes('hortifruti') ||
    macro.includes('padaria') ||
    storage.includes('fruteira') ||
    storage.includes('bancada') ||
    /\b(fruta|legume|verdura|folha|salada|alface|tomate|banana|maca|limao|laranja|pao|padaria|bisnaguinha|brioche|ovo|ovos)\b/.test(
      combined,
    )
  ) {
    return 6;
  }

  // 2. Laticínios & Frios (12 dias)
  if (
    macro.includes('laticinio') ||
    sub.includes('laticinio') ||
    sub.includes('frio') ||
    /\b(leite|queijo|iogurte|manteiga|margarina|requeijao|presunto|peito de peru|cream cheese|creme de leite|nata|ricota)\b/.test(
      combined,
    )
  ) {
    return 12;
  }

  // 3. Carnes & Congelados (17 dias)
  if (
    macro.includes('acougue') ||
    macro.includes('carne') ||
    macro.includes('congelad') ||
    storage.includes('freezer') ||
    /\b(carne|bovin|suin|frango|peixe|peixaria|linguica|bacon|hamburguer|nugget|congelad|lasanha|pizza congelada|sorvete|polpa)\b/.test(
      combined,
    )
  ) {
    return 17;
  }

  // 4. Limpeza, Área de Serviço, Higiene & Pet (38 dias)
  if (
    macro.includes('limpeza') ||
    macro.includes('higiene') ||
    macro.includes('pet') ||
    macro.includes('utilidades') ||
    storage.includes('area de servico') ||
    storage.includes('banheiro') ||
    storage.includes('pet') ||
    /\b(sabao|detergente|amaciante|agua sanitaria|desinfetante|alvejante|esponja|papel higienico|shampoo|condicionador|sabonete|creme dental|desodorante|racao|areia higienica|fralda)\b/.test(
      combined,
    )
  ) {
    return 38;
  }

  // 5. Despensa Básica & Bebidas (25 dias)
  return 25;
}

/**
 * Classifica a família dimensional de uma unidade fiscal (`weight`, `volume` ou `unit`).
 */
export function classifyUnitFamily(unit?: string): 'weight' | 'volume' | 'unit' {
  const normalized = normalizeFoldedText(unit).replace(/[^a-z]/g, '');
  if (!normalized) {
    return 'unit';
  }
  if (
    normalized === 'kg' ||
    normalized === 'g' ||
    normalized === 'gr' ||
    normalized === 'mg' ||
    normalized === 'quilo' ||
    normalized === 'kilo' ||
    normalized === 'grama' ||
    normalized === 'gramas' ||
    normalized === 'perweight'
  ) {
    return 'weight';
  }
  if (
    normalized === 'l' ||
    normalized === 'ml' ||
    normalized === 'litro' ||
    normalized === 'litros'
  ) {
    return 'volume';
  }
  return 'unit';
}

/**
 * Detecta se as instâncias de compra de um produto contêm itens pesáveis (`KG`/`G`)
 * ou mistura de famílias de unidade (ex.: `UN` + `KG`), onde a divisão linear de
 * quantidade por taxa diária (burn-rate) sofre distorção dimensional.
 */
export function hasMixedOrWeighableUnits(
  instances: ReadonlyArray<PurchaseInstance>,
): UnitMixAnalysis {
  const families = new Set<'weight' | 'volume' | 'unit'>();
  let hasFractionalWeightHint = false;

  for (const inst of instances) {
    const unitRaw = inst.unit?.trim();
    if (unitRaw) {
      const fam = classifyUnitFamily(unitRaw);
      families.add(fam);
    } else if (
      Number.isFinite(inst.quantity) &&
      inst.quantity > 0 &&
      Math.abs(inst.quantity - Math.round(inst.quantity)) >= 0.01
    ) {
      hasFractionalWeightHint = true;
    }
  }

  const familyList = Array.from(families);
  const isWeighable = families.has('weight') || (families.size === 0 && hasFractionalWeightHint);
  const hasMixedUnits = familyList.length > 1;

  return {
    isWeighable,
    hasMixedUnits,
    unitFamilies: familyList,
  };
}

/**
 * Calcula a quantidade habitual comprada por visita usando a mediana das quantidades
 * consolidadas por data (evitando subestimar quando múltiplos SKUs do mesmo produto
 * são comprados no mesmo dia).
 */
export function calculateHabitualQuantity(instances: ReadonlyArray<PurchaseInstance>): number {
  if (instances.length === 0) {
    return 1;
  }
  const byDay = new Map<string, number>();
  for (const item of instances) {
    if (!item || !Number.isFinite(item.quantity) || item.quantity <= 0) {
      continue;
    }
    const key = item.date ? toUtcDayKey(item.date) : `__idx_${byDay.size}`;
    byDay.set(key, (byDay.get(key) ?? 0) + item.quantity);
  }
  const quantities = Array.from(byDay.values()).filter((qty) => Number.isFinite(qty) && qty > 0);
  if (quantities.length === 0) {
    return 1;
  }
  const med = calculateMedian(quantities);
  return Math.max(0.1, Math.round(med * 100) / 100);
}

/**
 * Calcula o ritmo geral de idas ao mercado do usuário (em dias) com base
 * em todas as datas distintas de cupons emitidos.
 */
export function calculateUserGeneralRhythm(purchaseDates: ReadonlyArray<string>): number {
  const uniqueDays = Array.from(new Set(purchaseDates.map((d) => toUtcDayKey(d)))).sort();
  if (uniqueDays.length < 2) {
    return 7;
  }
  const intervals: number[] = [];
  for (let i = 1; i < uniqueDays.length; i += 1) {
    const prev = uniqueDays[i - 1];
    const curr = uniqueDays[i];
    if (prev && curr) {
      const diff = diffDaysBetweenKeys(prev, curr);
      if (diff >= 1 && diff <= 120) {
        intervals.push(diff);
      }
    }
  }
  if (intervals.length === 0) {
    return 7;
  }
  return clamp(Math.round(calculateMedian(intervals)), 1, 60);
}

/**
 * Detecta janelas globais de silêncio no envio de notas fiscais do usuário
 * (períodos sem NENHUMA compra importada >= `clamp(max(45, 3.5 * ritmo), 45, 90)` dias).
 * Permite distinguir lacunas de amostragem de ciclos reais longos mesmo com apenas 2 compras.
 */
export function detectGlobalReceiptBlackouts(
  userReceiptDates: ReadonlyArray<string>,
): GlobalReceiptBlackout[] {
  const uniqueDays = Array.from(
    new Set(userReceiptDates.filter(Boolean).map((d) => toUtcDayKey(d))),
  ).sort();
  if (uniqueDays.length < 2) {
    return [];
  }

  const rhythm = calculateUserGeneralRhythm(uniqueDays);
  const thresholdDays = clamp(
    Math.max(GLOBAL_BLACKOUT_MIN_DAYS, Math.round(rhythm * GLOBAL_BLACKOUT_RHYTHM_MULTIPLIER)),
    GLOBAL_BLACKOUT_MIN_DAYS,
    GLOBAL_BLACKOUT_MAX_DAYS,
  );

  const blackouts: GlobalReceiptBlackout[] = [];
  for (let i = 1; i < uniqueDays.length; i += 1) {
    const prev = uniqueDays[i - 1]!;
    const curr = uniqueDays[i]!;
    const gapDays = diffDaysBetweenKeys(prev, curr);
    if (gapDays >= thresholdDays) {
      blackouts.push({ from: prev, to: curr, gapDays, thresholdDays });
    }
  }

  return blackouts;
}

/**
 * Consolida múltiplos SKUs / sabores do mesmo produto comprados na mesma data
 * calendário (`YYYY-MM-DD`) em um único ponto de reposição, evitando falsos
 * ciclos de 0 dias e somando quantidades e valores exatos em centavos.
 */
export function consolidateInstancesByDate(
  instances: ReadonlyArray<PurchaseInstance>,
  fallbackDisplayName = 'Item',
  taxonomyNormalization?: {
    baseUnit?: NetVolumeUnit | null;
    typicalNetQuantityBase?: number | null;
  },
): ConsolidatedPurchasePoint[] {
  const validInstances = instances.filter((inst): inst is PurchaseInstance =>
    Boolean(inst && inst.date),
  );

  // Primeira passada: extrai o volume líquido normalizado (kg / l / un) com fallback taxonômico
  const extractedPerInstance = validInstances.map((inst) => {
    const qty = Number.isFinite(inst.quantity) && inst.quantity > 0 ? inst.quantity : 1;
    const pkgVol = extractPackageNetVolume({
      sizeText: inst.sizeText,
      itemName: inst.itemName,
      unit: inst.unit,
      packageNetValue: inst.packageNetValue,
      packageNetUnit: inst.packageNetUnit,
      fallbackBaseUnit: taxonomyNormalization?.baseUnit ?? null,
      fallbackNetQuantityBase: taxonomyNormalization?.typicalNetQuantityBase ?? null,
    });
    return { inst, qty, pkgVol };
  });

  // Proteção anti-colapso de unidades mistas: se houver pontos com unidade física real (`kg` ou `l`)
  // e alguns caíram em `unit_fallback` (`un`), imputa esses fallbacks pela mediana das embalagens
  // conhecidas da mesma série em vez de descartar todos os pesos/volumes.
  const physicalCountByUnit: Record<'kg' | 'l', number[]> = { kg: [], l: [] };
  for (const row of extractedPerInstance) {
    if (row.pkgVol.unit === 'kg' || row.pkgVol.unit === 'l') {
      const perUnitSize =
        row.pkgVol.source === 'unit_direct' ? row.qty * row.pkgVol.value : row.pkgVol.value;
      if (perUnitSize > 0) {
        physicalCountByUnit[row.pkgVol.unit].push(perUnitSize);
      }
    }
  }
  const preferredPhysicalUnit: 'kg' | 'l' | null =
    taxonomyNormalization?.baseUnit === 'kg' || taxonomyNormalization?.baseUnit === 'l'
      ? taxonomyNormalization.baseUnit
      : physicalCountByUnit.kg.length > 0 || physicalCountByUnit.l.length > 0
        ? physicalCountByUnit.kg.length >= physicalCountByUnit.l.length
          ? 'kg'
          : 'l'
        : null;
  const fallbackPhysicalPackSize =
    preferredPhysicalUnit !== null
      ? taxonomyNormalization?.typicalNetQuantityBase &&
        taxonomyNormalization.typicalNetQuantityBase > 0
        ? taxonomyNormalization.typicalNetQuantityBase
        : physicalCountByUnit[preferredPhysicalUnit].length > 0
          ? calculateMedian(physicalCountByUnit[preferredPhysicalUnit])
          : null
      : null;

  const byDay = new Map<
    string,
    {
      totalQuantity: number;
      totalCents: number;
      market: string;
      unit: string;
      skuBreakdown: ConsolidatedSkuBreakdown[];
      netVolumes: Array<{ volume: number; unit: NetVolumeUnit }>;
    }
  >();

  for (const { inst, qty, pkgVol } of extractedPerInstance) {
    const dayKey = toUtcDayKey(inst.date);
    const unitPrice =
      Number.isFinite(inst.unitPrice) && inst.unitPrice >= 0 ? inst.unitPrice : 0;
    const totalPrice =
      typeof inst.totalPrice === 'number' &&
      Number.isFinite(inst.totalPrice) &&
      inst.totalPrice >= 0
        ? inst.totalPrice
        : roundMoney(qty * unitPrice);

    let effectivePkgUnit = pkgVol.unit;
    let effectivePkgValue = pkgVol.value;
    if (
      pkgVol.source === 'unit_fallback' &&
      preferredPhysicalUnit !== null &&
      fallbackPhysicalPackSize !== null &&
      fallbackPhysicalPackSize > 0
    ) {
      effectivePkgUnit = preferredPhysicalUnit;
      effectivePkgValue = roundClean4(fallbackPhysicalPackSize);
    }

    const instNetVolume = roundClean4(qty * effectivePkgValue);

    const cents = Math.round(totalPrice * 100);
    const entry = byDay.get(dayKey) ?? {
      totalQuantity: 0,
      totalCents: 0,
      market: inst.market?.trim() || 'Mercado',
      unit: inst.unit?.trim() || 'UN',
      skuBreakdown: [],
      netVolumes: [],
    };

    entry.totalQuantity = Math.round((entry.totalQuantity + qty) * 1000) / 1000;
    entry.totalCents += cents;
    if (inst.market?.trim()) {
      entry.market = inst.market.trim();
    }
    if (inst.unit?.trim()) {
      entry.unit = inst.unit.trim();
    }

    entry.skuBreakdown.push({
      name: inst.itemName?.trim() || fallbackDisplayName,
      quantity: qty,
      unitPrice: roundMoney(unitPrice),
      totalPrice: roundMoney(totalPrice),
      netVolume: instNetVolume,
      netVolumeUnit: effectivePkgUnit,
    });
    entry.netVolumes.push({ volume: instNetVolume, unit: effectivePkgUnit });

    byDay.set(dayKey, entry);
  }

  return Array.from(byDay.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, data]) => {
      const totalPrice = roundMoney(data.totalCents / 100);
      const avgUnitPrice =
        data.totalQuantity > 0 ? roundMoney(totalPrice / data.totalQuantity) : 0;

      const distinctUnits = new Set(data.netVolumes.map((v) => v.unit));
      let totalNetVolume = data.totalQuantity;
      let netVolumeUnit: NetVolumeUnit = 'un';
      if (distinctUnits.size === 1 && data.netVolumes.length > 0) {
        netVolumeUnit = data.netVolumes[0]!.unit;
        totalNetVolume = roundClean4(data.netVolumes.reduce((sum, v) => sum + v.volume, 0));
      } else if (preferredPhysicalUnit !== null) {
        const sameUnitVolumes = data.netVolumes.filter((v) => v.unit === preferredPhysicalUnit);
        if (sameUnitVolumes.length > 0) {
          netVolumeUnit = preferredPhysicalUnit;
          totalNetVolume = roundClean4(sameUnitVolumes.reduce((sum, v) => sum + v.volume, 0));
        }
      }

      return {
        date,
        totalQuantity: data.totalQuantity,
        totalPrice,
        avgUnitPrice,
        market: data.market,
        unit: data.unit,
        skuCount: data.skuBreakdown.length,
        skuBreakdown: data.skuBreakdown,
        totalNetVolume,
        netVolumeUnit,
      };
    });
}

/**
 * Detecta regimes temporais e lacunas de amostragem (sampling gaps),
 * combinando (a) blackouts globais de envio de notas do usuário (`userReceiptDates`)
 * e (b) hiatos locais do item (`> 540 dias` ou `> max(14, 3 * ciclo_core)`),
 * evitando que períodos sem escaneamento de notas distorçam o ciclo real.
 */
export function analyzeTemporalRegimes(
  consolidatedHistory: ReadonlyArray<ConsolidatedPurchasePoint>,
  _referenceLastDate?: Date,
  userReceiptDates?: ReadonlyArray<string>,
  options?: { isPerishable?: boolean },
): TemporalRegimeAnalysis {
  if (consolidatedHistory.length === 0) {
    return {
      annotatedHistory: [],
      activeRegimeHistory: [],
      samplingGapsCount: 0,
      globalBlackoutsDetected: 0,
      coreCycleDays: null,
      habitPauseDetected: false,
    };
  }

  const globalBlackouts =
    userReceiptDates && userReceiptDates.length >= 2
      ? detectGlobalReceiptBlackouts(userReceiptDates)
      : [];

  const sorted = [...consolidatedHistory].sort((a, b) => a.date.localeCompare(b.date));
  const rawIntervals: number[] = [];

  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (prev && curr) {
      rawIntervals.push(Math.max(1, diffDaysBetweenKeys(prev.date, curr.date)));
    }
  }

  const under540 = rawIntervals.filter((d) => d <= 540);
  const coreCycleDays = under540.length > 0 ? Math.round(calculateMedian(under540)) : null;
  const hasActiveShortInterval = rawIntervals.some((iv) => iv <= ACTIVE_WINDOW_DAYS);
  const isPerishable = options?.isPerishable === true;

  const annotatedHistory: ConsolidatedPurchasePoint[] = [];
  let samplingGapsCount = 0;
  let globalBlackoutsCrossed = 0;
  let habitPauseDetected = false;
  let lastGapIndex = -1;

  for (let i = 0; i < sorted.length; i += 1) {
    const point = sorted[i]!;
    if (i === 0) {
      annotatedHistory.push({
        ...point,
        daysSincePrevious: undefined,
        isAfterSamplingGap: false,
        isHabitPauseGap: false,
      });
      continue;
    }

    const prev = sorted[i - 1]!;
    const diffDays = Math.max(1, diffDaysBetweenKeys(prev.date, point.date));

    const spansGlobalBlackout = globalBlackouts.some(
      (gap) => prev.date <= gap.from && point.date >= gap.to,
    );

    // Proteção contra pausas de hábito (V2):
    // - Perecíveis frescos: qualquer hiato > 45d é pausa/viagem (nunca contamina mediana)
    // - Não perecíveis: hiato > 120d quando existe ritmo ativo <= 90d, ou > 180d com >= 2 intervalos
    const isPerishablePause =
      isPerishable && diffDays > PERISHABLE_HABIT_PAUSE_MAX_GAP_DAYS;
    const isNonPerishablePause =
      !isPerishable &&
      ((diffDays > NON_PERISHABLE_HABIT_PAUSE_MAX_GAP_DAYS && hasActiveShortInterval) ||
        (diffDays > 180 && rawIntervals.length >= 2));
    const isHabitPauseGap = !spansGlobalBlackout && (isPerishablePause || isNonPerishablePause);

    let isGap = diffDays > 540 || spansGlobalBlackout || isHabitPauseGap;
    if (!isGap && coreCycleDays !== null && under540.length >= 3) {
      const dynamicThreshold = Math.max(14, coreCycleDays * 3);
      if (diffDays > dynamicThreshold) {
        const nonGapCount = rawIntervals.filter(
          (iv) => iv <= 540 && iv <= dynamicThreshold,
        ).length;
        if (nonGapCount >= 2) {
          isGap = true;
        }
      }
    }

    if (spansGlobalBlackout) {
      globalBlackoutsCrossed += 1;
    }
    if (isHabitPauseGap) {
      habitPauseDetected = true;
    }
    if (isGap) {
      samplingGapsCount += 1;
      lastGapIndex = i;
    }

    annotatedHistory.push({
      ...point,
      daysSincePrevious: diffDays,
      isAfterSamplingGap: isGap,
      isHabitPauseGap,
    });
  }

  const activeRegimeHistory =
    lastGapIndex >= 0 ? annotatedHistory.slice(lastGapIndex) : annotatedHistory;

  return {
    annotatedHistory,
    activeRegimeHistory,
    samplingGapsCount,
    globalBlackoutsDetected: globalBlackoutsCrossed,
    coreCycleDays,
    habitPauseDetected,
  };
}

/**
 * Consolida eventos de feedback rápido com debounce de 72 horas:
 * se o usuário clicar múltiplos botões em menos de 72h sem nenhuma compra
 * intermediária, prevalece apenas a última intenção sem penalidade de contradição.
 * Compara timestamps completos quando disponíveis no mesmo dia para que uma compra
 * à tarde limpe corretamente um `quero_comprar` da manhã.
 */
export function consolidateFeedbacksWith72hDebounce(
  events: ReadonlyArray<FeedbackEvent>,
  uniquePurchaseDatesAsc: ReadonlyArray<string>,
): DebouncedFeedbackResult {
  if (events.length === 0) {
    return {
      consolidated: [],
      latestEffective: null,
      debouncedCount: 0,
    };
  }

  const sortedEvents = [...events]
    .filter((ev) => Boolean(ev && ev.type && ev.date))
    .sort(
      (a, b) =>
        parseExactEventMs(a.date, a.timestamp) - parseExactEventMs(b.date, b.timestamp),
    );

  const purchaseMsList = uniquePurchaseDatesAsc
    .map((d) => (hasExplicitTimeComponent(d) ? parseExactEventMs(d) : dayKeyToUtcMs(d)))
    .sort((a, b) => a - b);

  const consolidated: FeedbackEvent[] = [];
  let debouncedCount = 0;

  for (const current of sortedEvents) {
    const prev = consolidated[consolidated.length - 1];
    if (!prev) {
      consolidated.push(current);
      continue;
    }

    const prevMs = parseExactEventMs(prev.date, prev.timestamp);
    const currMs = parseExactEventMs(current.date, current.timestamp);
    const hasPurchaseBetween = purchaseMsList.some((pMs) => pMs > prevMs && pMs <= currMs);

    if (!hasPurchaseBetween && currMs - prevMs <= FEEDBACK_DEBOUNCE_WINDOW_MS) {
      consolidated[consolidated.length - 1] = current;
      debouncedCount += 1;
    } else {
      consolidated.push(current);
    }
  }

  const lastPurchaseRaw =
    uniquePurchaseDatesAsc.length > 0
      ? uniquePurchaseDatesAsc[uniquePurchaseDatesAsc.length - 1]
      : undefined;
  const lastPurchaseDayKey = lastPurchaseRaw ? toUtcDayKey(lastPurchaseRaw) : null;
  const lastPurchaseDayMs = lastPurchaseDayKey ? dayKeyToUtcMs(lastPurchaseDayKey) : 0;
  const lastPurchaseHasRealTime = hasRealPurchaseTimeComponent(lastPurchaseRaw);
  const lastPurchaseExactMs = lastPurchaseRaw ? parseExactEventMs(lastPurchaseRaw) : 0;

  // Apenas feedbacks posteriores à última compra continuam efetivos (com precisão de horário no mesmo dia)
  const effectiveAfterPurchase = consolidated.filter((ev) => {
    if (!lastPurchaseDayKey) {
      return true;
    }
    const evDayKey = toUtcDayKey(ev.date);
    const evDayMs = dayKeyToUtcMs(evDayKey);
    if (evDayMs > lastPurchaseDayMs) {
      return true;
    }
    if (evDayMs < lastPurchaseDayMs) {
      return false;
    }
    const evHasTime =
      hasExplicitTimeComponent(ev.date) ||
      (typeof ev.timestamp === 'number' && Number.isFinite(ev.timestamp) && ev.timestamp > 0);
    if (evHasTime && lastPurchaseHasRealTime) {
      return parseExactEventMs(ev.date, ev.timestamp) >= lastPurchaseExactMs;
    }
    if (
      !lastPurchaseHasRealTime &&
      (ev.type === 'quero_comprar' || ev.type === 'acabou' || ev.type === 'acabou_antes')
    ) {
      return false;
    }
    return true;
  });

  const latestEffective =
    effectiveAfterPurchase.length > 0
      ? (effectiveAfterPurchase[effectiveAfterPurchase.length - 1] ?? null)
      : null;

  return {
    consolidated,
    latestEffective,
    debouncedCount,
  };
}

// ============================================================================
// GATEKEEPERS DE RECORRÊNCIA E ELEGIBILIDADE
// ============================================================================

/**
 * Verifica se o item está explicitamente marcado como recorrente nas preferências.
 */
export function isItemExplicitlyRecurring(
  preference?: Motor3PreferenceContext | null,
): boolean {
  if (!preference) {
    return false;
  }
  if (preference.is_recurring === true || preference.isRecurring === true) {
    return true;
  }
  if (preference.is_recurring === false || preference.isRecurring === false) {
    return false;
  }
  if (preference.is_spot === true || preference.isSpot === true) {
    return false;
  }
  return false;
}

/**
 * Gatekeeper estrito de elegibilidade para entrar no motor de previsão:
 * bloqueia itens nunca comprados, descartados como não consumíveis,
 * marcados com `ignorar_reposicao`, ou sugestões de descoberta sem NFC-e confirmada.
 */
export function isEligibleForRepurchasePrediction(
  record?: Motor3PreferenceContext | null,
): boolean {
  if (!record) {
    return true;
  }
  if (record.ignorar_reposicao === true) {
    return false;
  }

  const status = normalizeFoldedText(record.status);
  if (
    status === 'nunca_comprado' ||
    status === 'descartado_nao_consumivel' ||
    status === 'nao_consumivel' ||
    status === 'arquivado'
  ) {
    return false;
  }

  if (status === 'sugestao_descoberta' && record.historico_nfce_confirmado !== true) {
    return false;
  }

  return true;
}

const ALCOHOL_KEYWORDS_RE =
  /\b(cerveja|chopp|chope|vinho|espumante|champagne|champanhe|prosecco|vodka|vodca|whisky|whiskey|gin|cachaca|aguardente|licor|tequila|rum|conhaque|saque|sake|aperol|campari|vermute|catuaba|sidra|skol|brahma|heineken|stella artois|corona|budweiser|spaten|bohemia|amstel|eisenbahn|becks|baden baden|colorado|patagonia|hoegaarden)\b/;

const SWEETS_CHOCOLATES_KEYWORDS_RE =
  /\b(chocolate|chocolates|bombom|bombons|trufa|trufas|nutella|creme de avela|doce de leite|doce|doces|bala|balas|chiclete|pirulito|marshmallow|goma|fini|pacoca|goiabada|brigadeiro|beijinho|brownie|pudim|mousse|sorvete|picole|bolo|bolos|torta doce|torta de|rocambole|panetone|chocotone|cupcake|donut|donuts|sonho|churros|petit gateau|alfajor|wafer|biscoito recheado|bolacha recheada|oreo|negresco|passatempo|trakinas|prestigio|kitkat|kit kat|bis|sonho de valsa|ouro branco|ferrero|lindt|milka|lacta|garoto|suflair|snickers|twix|mentos|halls|trident|achocolatado|nescau|toddy|ovomatine|ovomaltine|pao doce|geleia|confeitaria)\b/;

const SNACKS_IMPULSE_KEYWORDS_RE =
  /\b(salgadinho|salgadinhos|chips|doritos|ruffles|lays|pringles|cheetos|fandangos|elma chips|torcida|pipoca|cookie|cookies|biscoito|bolacha|cracker|club social|amendoim|castanha|pistache|energetico|red bull|monster|batata palha|torresmo|nachos|snack|snacks|aperitivo|petisco)\b/;

const COFFEE_KEYWORDS_RE = /\b(cafe|cappuccino|expresso|espresso|descafeinado)\b/;

const WATER_KEYWORDS_RE =
  /\b(agua mineral|agua sem gas|agua com gas|agua natural|agua galao|agua potavel|agua de coco|agua tonica|agua)\b/;

const NON_DRINKING_WATER_EXCLUSION_RE =
  /\b(sanitaria|oxigenada|micelar|termal|perfumada|destilada|desmineralizada|de cheiro|florida|colonia|aromatizada para roupa)\b/;

const BASIC_HYGIENE_KEYWORDS_RE =
  /\b(papel higienico|sabonete|creme dental|pasta de dente|escova dental|escova de dente|fio dental|enxaguante bucal|shampoo|xampu|condicionador|desodorante|antitranspirante|absorvente|fralda|lenco umedecido|cotonete|haste flexivel|algodao|aparelho de barbear|lamina de barbear|gel dental)\b/;

/**
 * Classifica o perfil de recorrência do produto para o limiar adaptativo do Motor 3.0:
 * - `alcohol`: bebidas alcoólicas
 * - `sweets_chocolates`: chocolates, doces e itens de confeitaria (mesmo sob `Padaria e Confeitaria`)
 * - `snacks_impulse`: snacks, salgadinhos, chips, biscoitos e energéticos
 * - `household_staple`: uso contínuo doméstico (`Laticínios e Frios`, `Hortifruti`,
 *   `Padaria e Confeitaria` exceto doces/chocolates, `Açougue e Peixaria`, café, água e higiene básica)
 * - `standard`: demais categorias regulares de despensa/limpeza/mercado
 */
export function classifyRecurrenceCategoryProfile(input: {
  categoriaMacro?: CategoriaMacro | string;
  subcategoria?: string;
  displayName?: string;
  productTypeKey?: string;
}): RecurrenceCategoryProfile {
  const macro = normalizeFoldedText(input.categoriaMacro);
  const sub = normalizeFoldedText(input.subcategoria);
  const name = normalizeFoldedText(input.displayName);
  const key = normalizeFoldedText(input.productTypeKey).replace(/[._-]+/g, ' ');
  const combinedText = `${sub} ${name} ${key}`.trim();

  // 1. Bebidas alcoólicas (exclui vinagre de vinho / molhos culinários)
  const isVinegarOrSauce = /\b(vinagre|molho|tempero)\b/.test(combinedText);
  if (
    !isVinegarOrSauce &&
    (sub.includes('cerveja') ||
      sub.includes('vinho') ||
      sub.includes('espumante') ||
      sub.includes('destilado') ||
      sub.includes('alcool') ||
      ALCOHOL_KEYWORDS_RE.test(combinedText))
  ) {
    return 'alcohol';
  }

  // 2. Chocolates, doces e confeitaria (inclui doces/bolos dentro de Padaria e Confeitaria)
  if (
    sub.includes('chocolate') ||
    sub.includes('doce') ||
    sub.includes('confeitaria') ||
    sub.includes('sobremesa') ||
    sub.includes('sorvete') ||
    sub.includes('bombom') ||
    sub.includes('guloseima') ||
    sub.includes('geleia') ||
    sub.includes('bolo') ||
    sub.includes('torta') ||
    SWEETS_CHOCOLATES_KEYWORDS_RE.test(combinedText)
  ) {
    return 'sweets_chocolates';
  }

  // 3. Snacks e compras de impulso (exclui batata in natura do Hortifruti)
  const isFreshHortifruti =
    macro.includes('hortifruti') &&
    !/\b(chips|palha|ruffles|lays|pringles|salgadinho|snack|torrado|caramelizad)\b/.test(
      combinedText,
    );
  if (
    !isFreshHortifruti &&
    (sub.includes('snack') ||
      sub.includes('salgadinho') ||
      sub.includes('biscoito') ||
      sub.includes('bolacha') ||
      sub.includes('petisco') ||
      sub.includes('aperitivo') ||
      sub.includes('energetico') ||
      SNACKS_IMPULSE_KEYWORDS_RE.test(combinedText))
  ) {
    return 'snacks_impulse';
  }

  // 4. Itens de uso contínuo doméstico (staples)
  if (
    macro.includes('laticinio') ||
    macro.includes('frios') ||
    macro.includes('hortifruti') ||
    macro.includes('padaria') ||
    macro.includes('acougue') ||
    macro.includes('peixaria') ||
    macro.includes('carnes')
  ) {
    return 'household_staple';
  }

  // Café
  if (sub.includes('cafe') || COFFEE_KEYWORDS_RE.test(combinedText)) {
    return 'household_staple';
  }

  // Água (exceto água sanitária, oxigenada, micelar, etc.)
  const isLimpezaOrNonDrinking =
    macro.includes('limpeza') || NON_DRINKING_WATER_EXCLUSION_RE.test(combinedText);
  if (
    !isLimpezaOrNonDrinking &&
    (sub.includes('agua') ||
      key.startsWith('bebidas agua') ||
      (macro.includes('bebida') && WATER_KEYWORDS_RE.test(combinedText)) ||
      /\b(agua mineral|agua sem gas|agua com gas|agua natural|agua galao)\b/.test(combinedText))
  ) {
    return 'household_staple';
  }

  // Higiene básica
  const isLuxuryCosmetic =
    sub.includes('maquiagem') || sub.includes('perfumaria') || /\b(perfume|batom|esmalte)\b/.test(combinedText);
  if (
    !isLuxuryCosmetic &&
    (macro.includes('higiene') ||
      sub.includes('higiene') ||
      sub.includes('banho') ||
      sub.includes('bucal') ||
      sub.includes('desodorante') ||
      sub.includes('papeis sanitario') ||
      sub.includes('papel sanitario') ||
      key.startsWith('higiene ') ||
      BASIC_HYGIENE_KEYWORDS_RE.test(combinedText))
  ) {
    return 'household_staple';
  }

  return 'standard';
}

/**
 * Determina o estágio de densidade de histórico a partir de $N$ compras distintas nos últimos 90 dias.
 */
export function resolveRecurrenceDensityRegime(
  total90dPurchasesCount: number,
): RecurrenceDensityRegime {
  const safeN = Number.isFinite(total90dPurchasesCount)
    ? Math.max(0, Math.floor(total90dPurchasesCount))
    : 0;
  if (safeN <= ONBOARDING_MAX_90D_PURCHASES) {
    return 'onboarding';
  }
  if (safeN <= FORMING_MAX_90D_PURCHASES) {
    return 'forming';
  }
  return 'mature';
}

/**
 * Avalia a regra adaptativa de promoção automática de recorrência do Motor 3.0
 * baseada na densidade de notas fiscais ($N$ compras distintas nos últimos 90 dias),
 * preservando estritamente `manual_override: true` e escolhas explícitas do usuário.
 */
export function evaluateAdaptiveRecurrencePromotion(input: {
  preference?: Motor3PreferenceContext | null;
  categoriaMacro?: CategoriaMacro | string;
  subcategoria?: string;
  displayName?: string;
  productTypeKey?: string;
  item90dPurchasesCount: number;
  total90dPurchasesCount: number;
  totalPurchases?: number;
}): AdaptiveRecurrenceEvaluation {
  const pref = input.preference;
  const item90d = Number.isFinite(input.item90dPurchasesCount)
    ? Math.max(0, Math.floor(input.item90dPurchasesCount))
    : 0;
  const rawTotal90d = Number.isFinite(input.total90dPurchasesCount)
    ? Math.max(0, Math.floor(input.total90dPurchasesCount))
    : 0;
  const effectiveTotal90d = Math.max(rawTotal90d, item90d);
  const regime = resolveRecurrenceDensityRegime(effectiveTotal90d);
  const categoryProfile = classifyRecurrenceCategoryProfile({
    categoriaMacro: input.categoriaMacro ?? pref?.categoria_macro,
    subcategoria: input.subcategoria ?? pref?.subcategoria,
    displayName: input.displayName ?? pref?.display_name ?? undefined,
    productTypeKey: input.productTypeKey ?? pref?.product_type_key,
  });
  const relativeFrequency90d =
    effectiveTotal90d > 0
      ? Math.round((item90d / effectiveTotal90d) * 10000) / 10000
      : 0;

  const hasExplicitTrue = pref?.is_recurring === true || pref?.isRecurring === true;
  const hasExplicitFalse =
    pref?.is_recurring === false ||
    pref?.isRecurring === false ||
    pref?.is_spot === true ||
    pref?.isSpot === true;

  // 0. Trava absoluta de curadoria/decisão soberana (`manual_override: true`)
  if (pref?.manual_override === true) {
    if (hasExplicitTrue) {
      return {
        regime,
        categoryProfile,
        total90dPurchasesCount: effectiveTotal90d,
        item90dPurchasesCount: item90d,
        relativeFrequency90d,
        minRequiredPurchases: 0,
        promotedToRecurring: true,
        frequencyClassification: 'recorrente',
        label: 'Recorrente',
        respectedManualOverride: true,
        recurrenceSource: 'manual_override',
        reason: 'Recorrência mantida como Recorrente por trava manual_override=true.',
      };
    }
    if (hasExplicitFalse) {
      return {
        regime,
        categoryProfile,
        total90dPurchasesCount: effectiveTotal90d,
        item90dPurchasesCount: item90d,
        relativeFrequency90d,
        minRequiredPurchases: 0,
        promotedToRecurring: false,
        frequencyClassification: 'pontual',
        label: 'Ocasional',
        respectedManualOverride: true,
        recurrenceSource: 'manual_override',
        reason: 'Recorrência mantida como Ocasional por trava manual_override=true.',
      };
    }
  }

  // 0b. Decisão explícita do usuário (quando não gerada automaticamente pelo modo adaptativo)
  if (pref?.recurrence_source !== 'auto_adaptive') {
    if (hasExplicitTrue) {
      return {
        regime,
        categoryProfile,
        total90dPurchasesCount: effectiveTotal90d,
        item90dPurchasesCount: item90d,
        relativeFrequency90d,
        minRequiredPurchases: 0,
        promotedToRecurring: true,
        frequencyClassification: 'recorrente',
        label: 'Recorrente',
        respectedManualOverride: false,
        recurrenceSource: 'user_explicit',
        reason: 'Item marcado explicitamente como Recorrente pelo usuário.',
      };
    }
    if (hasExplicitFalse) {
      return {
        regime,
        categoryProfile,
        total90dPurchasesCount: effectiveTotal90d,
        item90dPurchasesCount: item90d,
        relativeFrequency90d,
        minRequiredPurchases: 0,
        promotedToRecurring: false,
        frequencyClassification: 'pontual',
        label: 'Ocasional',
        respectedManualOverride: false,
        recurrenceSource: 'user_explicit',
        reason: 'Item marcado explicitamente como Ocasional/Pontual pelo usuário.',
      };
    }
  }

  // 1. Estágio Onboarding (N <= 3 compras distintas em 90 dias)
  if (regime === 'onboarding') {
    if (categoryProfile === 'household_staple') {
      const promoted = item90d >= 1;
      return {
        regime,
        categoryProfile,
        total90dPurchasesCount: effectiveTotal90d,
        item90dPurchasesCount: item90d,
        relativeFrequency90d,
        minRequiredPurchases: 1,
        promotedToRecurring: promoted,
        frequencyClassification: promoted ? 'recorrente' : 'pontual',
        label: promoted ? 'Recorrente' : 'Ocasional',
        respectedManualOverride: false,
        recurrenceSource: 'auto_adaptive',
        reason: promoted
          ? `Onboarding (N=${effectiveTotal90d}): item de uso contínuo doméstico promovido a Recorrente com ${item90d} compra(s) em 90d.`
          : `Onboarding (N=${effectiveTotal90d}): sem compra recente em 90d.`,
      };
    }

    if (
      categoryProfile === 'alcohol' ||
      categoryProfile === 'sweets_chocolates' ||
      categoryProfile === 'snacks_impulse'
    ) {
      return {
        regime,
        categoryProfile,
        total90dPurchasesCount: effectiveTotal90d,
        item90dPurchasesCount: item90d,
        relativeFrequency90d,
        minRequiredPurchases: FORMING_IMPULSE_MIN_90D_PURCHASES,
        promotedToRecurring: false,
        frequencyClassification: 'pontual',
        label: 'Ocasional',
        respectedManualOverride: false,
        recurrenceSource: 'auto_adaptive',
        reason: `Onboarding (N=${effectiveTotal90d}): compra de impulso (${categoryProfile}) mantida como Ocasional.`,
      };
    }

    const promoted = item90d >= FORMING_STANDARD_MIN_90D_PURCHASES;
    return {
      regime,
      categoryProfile,
      total90dPurchasesCount: effectiveTotal90d,
      item90dPurchasesCount: item90d,
      relativeFrequency90d,
      minRequiredPurchases: FORMING_STANDARD_MIN_90D_PURCHASES,
      promotedToRecurring: promoted,
      frequencyClassification: promoted ? 'recorrente' : 'pontual',
      label: promoted ? 'Recorrente' : 'Ocasional',
      respectedManualOverride: false,
      recurrenceSource: 'auto_adaptive',
      reason: promoted
        ? `Onboarding (N=${effectiveTotal90d}): item regular repetido em ${item90d} dias distintos em 90d promovido a Recorrente.`
        : `Onboarding (N=${effectiveTotal90d}): item regular com ${item90d} compra em 90d mantido como Ocasional.`,
    };
  }

  // 2. Estágio Base em Formação (4 <= N <= 10 compras distintas em 90 dias)
  if (regime === 'forming') {
    const requiresThree =
      categoryProfile === 'alcohol' || categoryProfile === 'sweets_chocolates';
    const minRequired = requiresThree
      ? FORMING_IMPULSE_MIN_90D_PURCHASES
      : FORMING_STANDARD_MIN_90D_PURCHASES;
    const promoted = item90d >= minRequired;
    return {
      regime,
      categoryProfile,
      total90dPurchasesCount: effectiveTotal90d,
      item90dPurchasesCount: item90d,
      relativeFrequency90d,
      minRequiredPurchases: minRequired,
      promotedToRecurring: promoted,
      frequencyClassification: promoted ? 'recorrente' : 'pontual',
      label: promoted ? 'Recorrente' : 'Ocasional',
      respectedManualOverride: false,
      recurrenceSource: 'auto_adaptive',
      reason: promoted
        ? `Base em Formação (N=${effectiveTotal90d}): ${item90d} compras em dias distintos em 90d (>= ${minRequired}) promovido a Recorrente.`
        : `Base em Formação (N=${effectiveTotal90d}): ${item90d}/${minRequired} compras em dias distintos em 90d mantido como Ocasional.`,
    };
  }

  // 3. Estágio Base Madura (N > 10 compras distintas em 90 dias)
  // Frequência relativa >= 25% (aritmética inteira exata: item90d * 4 >= N) E >= 3 compras distintas
  const minRequired = Math.max(
    MATURE_MIN_ABSOLUTE_90D_PURCHASES,
    Math.ceil(effectiveTotal90d * MATURE_MIN_RELATIVE_FREQUENCY_90D),
  );
  const meetsRelative = effectiveTotal90d > 0 && item90d * 4 >= effectiveTotal90d;
  const promoted = item90d >= MATURE_MIN_ABSOLUTE_90D_PURCHASES && meetsRelative;
  const pct = Math.round(relativeFrequency90d * 100);

  return {
    regime,
    categoryProfile,
    total90dPurchasesCount: effectiveTotal90d,
    item90dPurchasesCount: item90d,
    relativeFrequency90d,
    minRequiredPurchases: minRequired,
    promotedToRecurring: promoted,
    frequencyClassification: promoted ? 'recorrente' : 'pontual',
    label: promoted ? 'Recorrente' : 'Ocasional',
    respectedManualOverride: false,
    recurrenceSource: 'auto_adaptive',
    reason: promoted
      ? `Base Madura (N=${effectiveTotal90d}): ${item90d} compras em 90d (${pct}% >= 25% e >= 3) promovido a Recorrente.`
      : `Base Madura (N=${effectiveTotal90d}): ${item90d} compras em 90d (${pct}%, exige >= 25% e >= 3 -> min ${minRequired}) mantido como Ocasional.`,
  };
}

/**
 * Classifica o perfil de frequência do item (`recorrente`, `pontual`, `em_observacao`),
 * aplicando o limiar adaptativo por densidade de histórico quando o contexto está disponível.
 */
export function resolveFrequencyClassification(
  preference?: Motor3PreferenceContext | null,
  recent90dPurchasesCount = 0,
  totalPurchases = 0,
  adaptiveContext?: {
    total90dPurchasesCount?: number;
    categoriaMacro?: CategoriaMacro | string;
    subcategoria?: string;
    displayName?: string;
    productTypeKey?: string;
  },
): FrequencyClassification {
  if (adaptiveContext) {
    const evaluated = evaluateAdaptiveRecurrencePromotion({
      preference,
      categoriaMacro: adaptiveContext.categoriaMacro,
      subcategoria: adaptiveContext.subcategoria,
      displayName: adaptiveContext.displayName,
      productTypeKey: adaptiveContext.productTypeKey,
      item90dPurchasesCount: recent90dPurchasesCount,
      total90dPurchasesCount:
        adaptiveContext.total90dPurchasesCount ?? Math.max(1, recent90dPurchasesCount),
      totalPurchases,
    });
    return evaluated.frequencyClassification;
  }

  if (preference?.is_recurring === true || preference?.isRecurring === true) {
    return 'recorrente';
  }
  if (
    preference?.is_spot === true ||
    preference?.isSpot === true ||
    preference?.is_recurring === false ||
    preference?.isRecurring === false
  ) {
    return 'pontual';
  }
  if (recent90dPurchasesCount >= SUGGEST_RECURRING_MIN_90D_PURCHASES) {
    return 'recorrente';
  }
  if (totalPurchases >= 2) {
    return 'em_observacao';
  }
  return 'pontual';
}

// ============================================================================
// MOTOR DE PREVISÃO 3.0 — ANÁLISE COMPLETA POR PRODUTO (3 JANELAS TEMPORAIS)
// ============================================================================

function mapUrgencyToMobileStatus(status: UrgencyStatus): MobileUrgencyStatus {
  return status === 'soon' ? 'buy_soon' : status;
}

function resolveCalibratedCycleDays(preference?: Motor3PreferenceContext | null): number | null {
  if (!preference) {
    return null;
  }
  const candidates = [
    preference.custom_cycle_days,
    preference.customCycleDays,
    preference.manual_cadence_days,
    preference.manual_override === true ? preference.cadence_days : undefined,
  ];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
      return clamp(Math.round(value), 1, 365);
    }
  }
  return null;
}

function collectFeedbackEvents(preference?: Motor3PreferenceContext | null): FeedbackEvent[] {
  if (!preference) {
    return [];
  }
  const history = preference.feedback_history ?? preference.feedbackHistory ?? [];
  const normalized: FeedbackEvent[] = history.map((ev) => ({
    ...ev,
    type: normalizeFeedbackEventType(ev.type) ?? ev.type,
  }));

  const lastType = normalizeFeedbackEventType(preference.last_feedback_type);
  if (
    lastType &&
    preference.last_feedback_date &&
    !normalized.some(
      (ev) =>
        ev.type === lastType &&
        ev.date === preference.last_feedback_date,
    )
  ) {
    normalized.push({
      type: lastType,
      date: preference.last_feedback_date,
    });
  }

  return normalized;
}

function computeCoefficientOfVariation(values: ReadonlyArray<number>): number {
  if (values.length < 2) {
    return 0;
  }
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  if (mean <= 0) {
    return 0;
  }
  const variance =
    values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / mean;
}

export interface NormalizedEmaRateInput {
  points: ReadonlyArray<ConsolidatedPurchasePoint>;
  unit: NetVolumeUnit;
  initialRatePerDay: number;
  alpha?: number;
  minOutlierRatio?: number;
  maxOutlierRatio?: number;
}

export interface NormalizedEmaRateResult {
  initialRatePerDay: number;
  finalRatePerDay: number;
  unit: NetVolumeUnit;
  intervalsCount: number;
  clampedLowCount: number;
  clampedHighCount: number;
  lastPurchaseQuantityBase: number;
  daysOfStockFromLastPurchase: number;
  observedIntervals: number[];
}

function readNormalizedPointQuantity(
  pt: ConsolidatedPurchasePoint,
  targetUnit: NetVolumeUnit,
): number {
  if (
    typeof pt.totalNetVolume === 'number' &&
    Number.isFinite(pt.totalNetVolume) &&
    pt.totalNetVolume > 0 &&
    (pt.netVolumeUnit === targetUnit || targetUnit === 'un')
  ) {
    return pt.totalNetVolume;
  }
  return Math.max(0.01, pt.totalQuantity);
}

export interface SequentialEmaCycleInput {
  datesAsc: ReadonlyArray<string>;
  basalCycleDays: number;
  minCycleDays?: number;
  maxCycleDays?: number;
  alpha?: number;
  minIntervalDays?: number;
  maxGapMultiplier?: number;
}

export interface SequentialEmaCycleResult {
  initialBasalCycleDays: number;
  estimatedCycleDays: number;
  validIntervalsCount: number;
  ignoredShortCount: number;
  ignoredGapCount: number;
  observedIntervals: number[];
}

/**
 * Regra única e determinística de atualização de ciclo por EMA sequencial:
 * - 0 ou 1 NF (`datesAsc.length < 2`): mantém integralmente o ciclo basal.
 * - 2ª NF em diante: calcula `intervalo = data_atual - data_anterior`:
 *   - Se `intervalo < 3d` (compra duplicada) ou `intervalo > ciclo_atual * 2.5` (hiato sem subir NF):
 *     ignora o intervalo e mantém `ciclo_atual`.
 *   - Caso contrário: `ciclo_novo = Math.round(0.4 * intervalo + 0.6 * ciclo_atual)`.
 */
export function computeSequentialEmaCycleDays(
  input: SequentialEmaCycleInput,
): SequentialEmaCycleResult {
  const minCycle = Math.max(1, Math.round(input.minCycleDays ?? 3));
  const maxCycle = Math.max(minCycle, Math.round(input.maxCycleDays ?? 180));
  const alpha =
    typeof input.alpha === 'number' && Number.isFinite(input.alpha) && input.alpha > 0 && input.alpha <= 1
      ? input.alpha
      : CYCLE_EMA_ALPHA;
  const minInterval = Math.max(1, Math.round(input.minIntervalDays ?? CYCLE_EMA_MIN_INTERVAL_DAYS));
  const maxGapMult =
    typeof input.maxGapMultiplier === 'number' && Number.isFinite(input.maxGapMultiplier) && input.maxGapMultiplier > 1
      ? input.maxGapMultiplier
      : CYCLE_EMA_MAX_GAP_MULTIPLIER;

  const initialBasalCycleDays = clamp(Math.round(input.basalCycleDays || 15), minCycle, maxCycle);
  let currentCycleFloat = initialBasalCycleDays;
  let validIntervalsCount = 0;
  let ignoredShortCount = 0;
  let ignoredGapCount = 0;
  const observedIntervals: number[] = [];

  for (let i = 1; i < input.datesAsc.length; i += 1) {
    const prevDate = input.datesAsc[i - 1]!;
    const currDate = input.datesAsc[i]!;
    const interval = diffDaysBetweenKeys(prevDate, currDate);

    if (interval < minInterval) {
      ignoredShortCount += 1;
      continue;
    }
    if (interval > currentCycleFloat * maxGapMult) {
      ignoredGapCount += 1;
      continue;
    }

    currentCycleFloat = clamp(
      alpha * interval + (1 - alpha) * currentCycleFloat,
      minCycle,
      maxCycle,
    );
    validIntervalsCount += 1;
    observedIntervals.push(interval);
  }

  return {
    initialBasalCycleDays,
    estimatedCycleDays: clamp(Math.round(currentCycleFloat), minCycle, maxCycle),
    validIntervalsCount,
    ignoredShortCount,
    ignoredGapCount,
    observedIntervals,
  };
}

/**
 * Equação física unificada de taxa de consumo normalizada + EMA contínua:
 * - Parte de `R_0` (taxa basal da casa em `kg/dia`, `l/dia` ou `un/dia`).
 * - Para cada par consecutivo de compras `(i-1, i)` com `delta_t >= 1`:
 *   - `R_obs = Q_anterior / delta_t`
 *   - Trava de outlier: `R_obs_clamped = clamp(R_obs, 0.3 * R_atual, 2.5 * R_atual)`
 *   - Suavização EMA: `R_novo = alpha * R_obs_clamped + (1 - alpha) * R_atual` (`alpha = 0.35`)
 * - Estoque da última compra: `dias_de_estoque = Q_ultima_compra / R_novo`.
 */
export function computeNormalizedEmaConsumptionRate(
  input: NormalizedEmaRateInput,
): NormalizedEmaRateResult {
  const alpha =
    typeof input.alpha === 'number' && Number.isFinite(input.alpha) && input.alpha > 0 && input.alpha <= 1
      ? input.alpha
      : EMA_CONSUMPTION_ALPHA;
  const minRatio =
    typeof input.minOutlierRatio === 'number' && input.minOutlierRatio > 0
      ? input.minOutlierRatio
      : EMA_OUTLIER_MIN_RATIO;
  const maxRatio =
    typeof input.maxOutlierRatio === 'number' && input.maxOutlierRatio > minRatio
      ? input.maxOutlierRatio
      : EMA_OUTLIER_MAX_RATIO;

  const initialRate = Math.max(0.00001, input.initialRatePerDay);
  let currentRate = initialRate;
  let intervalsCount = 0;
  let clampedLowCount = 0;
  let clampedHighCount = 0;
  const observedIntervals: number[] = [];

  for (let i = 1; i < input.points.length; i += 1) {
    const prev = input.points[i - 1]!;
    const curr = input.points[i]!;
    if (curr.isAfterSamplingGap) {
      continue;
    }
    const deltaT = diffDaysBetweenKeys(prev.date, curr.date);
    if (deltaT < 1) {
      continue;
    }
    const qPrev = Math.max(0.0001, readNormalizedPointQuantity(prev, input.unit));
    const rObs = qPrev / deltaT;
    const minAllowed = currentRate * minRatio;
    const maxAllowed = currentRate * maxRatio;
    let rClamped = rObs;
    if (rObs < minAllowed) {
      rClamped = minAllowed;
      clampedLowCount += 1;
    } else if (rObs > maxAllowed) {
      rClamped = maxAllowed;
      clampedHighCount += 1;
    }
    currentRate = alpha * rClamped + (1 - alpha) * currentRate;
    intervalsCount += 1;
    observedIntervals.push(deltaT);
  }

  const lastPt = input.points.length > 0 ? input.points[input.points.length - 1]! : null;
  const lastPurchaseQuantityBase = lastPt
    ? roundClean4(Math.max(0.0001, readNormalizedPointQuantity(lastPt, input.unit)))
    : 0;
  const daysOfStockFromLastPurchase =
    lastPurchaseQuantityBase > 0 ? lastPurchaseQuantityBase / Math.max(0.00001, currentRate) : 0;

  return {
    initialRatePerDay: Math.max(0.0001, roundClean4(initialRate)),
    finalRatePerDay: Math.max(0.0001, roundClean4(currentRate)),
    unit: input.unit,
    intervalsCount,
    clampedLowCount,
    clampedHighCount,
    lastPurchaseQuantityBase,
    daysOfStockFromLastPurchase,
    observedIntervals,
  };
}

/**
 * Constrói o histórico determinístico de acurácia (`forecast_history`, últimos 10 eventos)
 * simulando walk-forward o que a equação EMA previa imediatamente ANTES de cada compra real
 * versus a data efetiva em que o cliente voltou a comprar.
 */
export function buildForecastHistory(input: {
  consolidatedHistory: ReadonlyArray<ConsolidatedPurchasePoint>;
  categoryPriorCycleDays: number;
  taxonomyBasalCycleDays?: number | null;
  maxShelfLifeDays: number | null;
  isWeighableOrMixed: boolean;
  unit?: NetVolumeUnit;
  initialRatePerDay?: number;
}): ForecastHistoryEntry[] {
  const history = input.consolidatedHistory;
  if (history.length < 2) {
    return [];
  }

  const netUnit: NetVolumeUnit =
    input.unit ??
    (history[0]?.netVolumeUnit ?? 'un');
  const firstQty = Math.max(0.0001, readNormalizedPointQuantity(history[0]!, netUnit));
  const maxCycleLimit = input.maxShelfLifeDays ?? 180;
  const priorDays = clamp(
    Math.round(
      typeof input.taxonomyBasalCycleDays === 'number' && input.taxonomyBasalCycleDays >= 1
        ? input.taxonomyBasalCycleDays
        : input.categoryPriorCycleDays,
    ),
    3,
    maxCycleLimit,
  );

  const entries: ForecastHistoryEntry[] = [];
  for (let i = 1; i < history.length; i += 1) {
    const priorSlice = history.slice(0, i);
    const prev = history[i - 1]!;
    const curr = history[i]!;

    const seqBefore = computeSequentialEmaCycleDays({
      datesAsc: priorSlice.map((p) => p.date),
      basalCycleDays: priorDays,
      minCycleDays: 3,
      maxCycleDays: maxCycleLimit,
    });

    const basis: PredictionBasis =
      seqBefore.validIntervalsCount === 0
        ? 'basal_ibge'
        : seqBefore.validIntervalsCount === 1
          ? 'ibge_blended'
          : 'real_history';

    const cycleBefore = seqBefore.estimatedCycleDays;
    const shelfLifeCapped =
      input.maxShelfLifeDays !== null && cycleBefore >= input.maxShelfLifeDays;
    const prevQty = Math.max(0.0001, readNormalizedPointQuantity(prev, netUnit));
    const dailyRateBefore = Math.max(0.0001, roundClean4(prevQty / Math.max(1, cycleBefore)));
    const predictedNextDate = addDaysToDayKey(prev.date, cycleBefore);
    const errorDays = diffDaysBetweenKeys(predictedNextDate, curr.date);

    entries.push({
      predicted_next_date: predictedNextDate,
      actual_purchase_date: curr.date,
      cycle_days: cycleBefore,
      daily_household_consumption: dailyRateBefore,
      daily_household_consumption_unit: netUnit,
      basis,
      shelf_life_capped: shelfLifeCapped,
      error_days: errorDays,
    });
  }

  return entries.slice(-FORECAST_HISTORY_MAX_ENTRIES);
}

/**
 * Executa a análise completa do Motor de Previsão 3.0 para um produto (`product_type_key`):
 * - Consolida múltiplos SKUs/sabores comprados na mesma data
 * - Detecta lacunas de amostragem (sampling gaps)
 * - Opera nas 3 janelas temporais:
 *     1. Janela Ativa 90 dias (burn-rate real de consumo)
 *     2. Janela Sazonal 13 meses (mediana ponderada com expurgo de outliers)
 *     3. Janela Passiva > 13 meses (memória de portfólio, sem ciclos absurdos ou alertas)
 * - Aplica priors de categoria para cold-start (6d / 12d / 17d / 25d / 38d)
 * - Respeita calibração manual (`custom_cycle_days` / `manual_override`)
 * - Consolida feedback rápido com debounce de 72h (`ainda_tenho` +30% sem corromper histórico,
 *   `quero_comprar` soberano, `agora_nao`/`nao_tenho_interesse` silencia)
 * - Aplica trava de recém-reposto (< 20% do ciclo -> score <= 5 e empurrado para o fim)
 */
export function analyzeItemRepurchase(
  input: AnalyzeItemRepurchaseInput,
): RepurchasePrediction {
  const refDate =
    input.referenceDate instanceof Date
      ? input.referenceDate
      : input.referenceDate
        ? new Date(input.referenceDate)
        : new Date();
  const refDayKey = toUtcDayKey(refDate);

  const pref = input.preference ?? null;
  const categoriaMacro = String(
    input.categoriaMacro ?? pref?.categoria_macro ?? 'Outros',
  );
  const subcategoria = String(input.subcategoria ?? pref?.subcategoria ?? 'Outros');
  const ondeGuardamos = String(
    input.ondeGuardamosEfetivo ?? pref?.onde_guardamos_efetivo ?? 'Despensa',
  );

  const taxonomyPrior =
    typeof input.taxonomyBasalCycleDays === 'number' &&
    Number.isFinite(input.taxonomyBasalCycleDays) &&
    input.taxonomyBasalCycleDays >= 1
      ? clamp(Math.round(input.taxonomyBasalCycleDays), 1, 365)
      : null;

  const categoryPriorCycleDays =
    taxonomyPrior ??
    getCategoryPriorCycleDays(
      subcategoria,
      ondeGuardamos,
      input.displayName,
      categoriaMacro,
    );
  const calibratedCycleDays = resolveCalibratedCycleDays(pref);

  const shelfLifeEval = evaluateBiologicalShelfLifeCap({
    productTypeKey: input.productTypeKey,
    categoriaMacro,
    subcategoria,
    ondeGuardamosEfetivo: ondeGuardamos,
    displayName: input.displayName,
  });

  const taxonomyNormalization =
    input.taxonomyBaseUnit || input.taxonomyTypicalNetQuantityBase
      ? {
          baseUnit: input.taxonomyBaseUnit ?? null,
          typicalNetQuantityBase: input.taxonomyTypicalNetQuantityBase ?? null,
        }
      : undefined;

  const consolidated = consolidateInstancesByDate(
    input.instances,
    input.displayName,
    taxonomyNormalization,
  );
  const regime = analyzeTemporalRegimes(consolidated, refDate, input.userReceiptDates, {
    isPerishable: shelfLifeEval.isPerishable,
  });
  const annotatedHistory = regime.annotatedHistory;
  const activeRegimeHistory = regime.activeRegimeHistory;
  const habitPauseDetected = Boolean(regime.habitPauseDetected);
  const unitAnalysis = hasMixedOrWeighableUnits(input.instances);

  const totalPurchases = annotatedHistory.length;
  const firstPoint = annotatedHistory[0] ?? null;
  const latestPoint = annotatedHistory[annotatedHistory.length - 1] ?? null;

  const lastPurchaseDate =
    latestPoint?.date ?? (pref?.last_purchase_date ? toUtcDayKey(pref.last_purchase_date) : null);
  const daysSinceLastPurchase = lastPurchaseDate
    ? Math.max(0, diffDaysBetweenKeys(lastPurchaseDate, refDayKey))
    : 0;

  const history90d = annotatedHistory.filter(
    (pt) => diffDaysBetweenKeys(pt.date, refDayKey) <= ACTIVE_WINDOW_DAYS,
  );
  const history13m = annotatedHistory.filter(
    (pt) => diffDaysBetweenKeys(pt.date, refDayKey) <= SEASONAL_WINDOW_DAYS,
  );

  const recent90dPurchasesCount = history90d.length;
  const recent13mPurchasesCount = history13m.length;

  const consolidatedQuantities = annotatedHistory
    .map((pt) => pt.totalQuantity)
    .filter((qty) => Number.isFinite(qty) && qty > 0);
  const habitualQuantity =
    consolidatedQuantities.length > 0
      ? Math.max(0.1, Math.round(calculateMedian(consolidatedQuantities) * 100) / 100)
      : calculateHabitualQuantity(input.instances);
  const lastPurchaseQuantity = latestPoint?.totalQuantity ?? habitualQuantity;

  const historyPhysicalUnits = new Set(
    annotatedHistory
      .map((pt) => pt.netVolumeUnit ?? 'un')
      .filter((u): u is 'kg' | 'l' => u === 'kg' || u === 'l'),
  );
  const dailyHouseholdConsumptionUnit: NetVolumeUnit =
    input.taxonomyBaseUnit === 'kg' || input.taxonomyBaseUnit === 'l' || input.taxonomyBaseUnit === 'un'
      ? input.taxonomyBaseUnit
      : historyPhysicalUnits.size === 1
        ? Array.from(historyPhysicalUnits)[0]!
        : annotatedHistory.length > 0
          ? (annotatedHistory[annotatedHistory.length - 1]?.netVolumeUnit ?? 'un')
          : 'un';

  const readPointNetVolume = (pt: ConsolidatedPurchasePoint): number =>
    readNormalizedPointQuantity(pt, dailyHouseholdConsumptionUnit);
  const consolidatedNetVolumes = annotatedHistory
    .map(readPointNetVolume)
    .filter((vol) => Number.isFinite(vol) && vol > 0);
  const habitualNetVolume =
    consolidatedNetVolumes.length > 0
      ? Math.max(0.001, roundClean4(calculateMedian(consolidatedNetVolumes)))
      : typeof input.taxonomyTypicalNetQuantityBase === 'number' &&
          input.taxonomyTypicalNetQuantityBase > 0
        ? roundClean4(input.taxonomyTypicalNetQuantityBase)
        : habitualQuantity;
  const lastNetVolume = latestPoint
    ? Math.max(0.001, roundClean4(readPointNetVolume(latestPoint)))
    : habitualNetVolume;

  const rawLastUnitPrice = latestPoint?.avgUnitPrice ?? 0;
  const positivePrices = annotatedHistory
    .map((pt) => pt.avgUnitPrice)
    .filter((p) => Number.isFinite(p) && p > 0);
  const medianUnitPrice = positivePrices.length >= 3 ? calculateMedian(positivePrices) : 0;
  const isPricePackOutlier =
    medianUnitPrice > 0 &&
    rawLastUnitPrice > 0 &&
    (rawLastUnitPrice > medianUnitPrice * 4 || rawLastUnitPrice < medianUnitPrice / 4);
  const lastUnitPrice = isPricePackOutlier ? roundMoney(medianUnitPrice) : rawLastUnitPrice;
  const avgUnitPrice =
    annotatedHistory.length > 0
      ? roundMoney(
          annotatedHistory.reduce((sum, pt) => sum + pt.avgUnitPrice, 0) /
            annotatedHistory.length,
        )
      : 0;
  const lastMarket = latestPoint?.market ?? 'Mercado';

  // Taxa inicial basal R_0 (em kg/dia, l/dia ou un/dia)
  const referencePackForPrior = firstPoint
    ? readPointNetVolume(firstPoint)
    : typeof input.taxonomyTypicalNetQuantityBase === 'number' &&
        Number.isFinite(input.taxonomyTypicalNetQuantityBase) &&
        input.taxonomyTypicalNetQuantityBase > 0
      ? input.taxonomyTypicalNetQuantityBase
      : habitualNetVolume;
  const initialRateR0 =
    typeof input.initialDailyConsumptionRate === 'number' &&
    Number.isFinite(input.initialDailyConsumptionRate) &&
    input.initialDailyConsumptionRate > 0
      ? input.initialDailyConsumptionRate
      : Math.max(0.00001, referencePackForPrior / Math.max(1, categoryPriorCycleDays));

  // Regra única de ciclo (0/1 NF mantém ciclo basal; 2ª NF+ EMA 0.4/0.6 com trava < 3d e > 2.5x ciclo)
  const basalStartCycleDays = clamp(Math.round(categoryPriorCycleDays), 3, 180);
  const sequentialEma = computeSequentialEmaCycleDays({
    datesAsc: annotatedHistory.map((pt) => pt.date),
    basalCycleDays: basalStartCycleDays,
    minCycleDays: 3,
    maxCycleDays: 180,
  });

  const isPassiveWindowOnly = totalPurchases > 0 && recent13mPurchasesCount === 0;
  const predictionBasis: PredictionBasis =
    totalPurchases < 2 || sequentialEma.validIntervalsCount === 0
      ? 'basal_ibge'
      : sequentialEma.validIntervalsCount === 1
        ? 'ibge_blended'
        : 'real_history';

  let rawEstimatedCycleDays =
    totalPurchases >= 2 && !isPassiveWindowOnly
      ? sequentialEma.estimatedCycleDays
      : basalStartCycleDays;
  let estimatedCycleDays = rawEstimatedCycleDays;
  let effectiveRatePerDay = Math.max(
    0.0001,
    lastNetVolume / Math.max(1, estimatedCycleDays),
  );
  let temporalWindowUsed: TemporalWindowUsed = isPassiveWindowOnly
    ? 'window_passive_memory'
    : totalPurchases < 2 || sequentialEma.validIntervalsCount === 0
      ? 'category_prior'
      : recent90dPurchasesCount >= 2
        ? 'window_90d_burn_rate'
        : 'window_13m_median';
  let cycleCalculationMode: CycleCalculationMode = isPassiveWindowOnly
    ? 'passive_memory'
    : totalPurchases < 2 || sequentialEma.validIntervalsCount === 0
      ? 'category_prior'
      : 'normalized_ema';
  let dailyConsumptionRate =
    estimatedCycleDays > 0
      ? roundClean4(habitualQuantity / estimatedCycleDays)
      : 0;
  let dailyHouseholdConsumption = Math.max(0.0001, roundClean4(effectiveRatePerDay));

  let observedDispersionDays: number | null = null;
  let isIrregularPattern = false;
  if (sequentialEma.observedIntervals.length >= 2) {
    const ivs = sequentialEma.observedIntervals;
    const meanIv = ivs.reduce((s, v) => s + v, 0) / ivs.length;
    const varianceIv = ivs.reduce((s, v) => s + Math.pow(v - meanIv, 2), 0) / ivs.length;
    observedDispersionDays = Math.sqrt(varianceIv);
    const cv = computeCoefficientOfVariation(ivs);
    const minIv = Math.min(...ivs);
    const maxIv = Math.max(...ivs);
    isIrregularPattern = cv > 0.65 || maxIv / Math.max(1, minIv) > 3.5;
  }

  let confidence: PredictionConfidence = 'low';
  let confidenceReason: string;
  if (isPassiveWindowOnly) {
    confidence = 'low';
    confidenceReason = 'Última compra há mais de 13 meses (memória de portfólio sem alertas).';
  } else if (totalPurchases < 2) {
    confidence = 'low';
    confidenceReason =
      totalPurchases === 1
        ? `Compra única registrada; ciclo basal preservado (${estimatedCycleDays}d) aguardando 2ª NF.`
        : `Sem histórico confirmado; ancorado no ciclo basal (${estimatedCycleDays}d).`;
  } else if (sequentialEma.validIntervalsCount === 0) {
    confidence = 'low';
    confidenceReason = `Intervalos entre compras descartados como duplicados (< 3d) ou hiato (> 2.5x); ciclo basal mantido (${estimatedCycleDays}d).`;
  } else if (sequentialEma.validIntervalsCount >= 3 && !isIrregularPattern) {
    confidence = 'high';
    confidenceReason = `Ciclo EMA (0.4/0.6) consistente (${totalPurchases} compras, ciclo ${estimatedCycleDays}d).`;
  } else {
    confidence = 'medium';
    confidenceReason = `Ciclo EMA (0.4/0.6) em atualização contínua (${totalPurchases} compras, ciclo ${estimatedCycleDays}d).`;
  }

  let shelfLifeCapped = false;
  let householdConsumptionFactor = 1;

  // Sobreposição por calibração manual soberana (`custom_cycle_days` / `manual_cadence_days`)
  if (calibratedCycleDays !== null) {
    estimatedCycleDays = calibratedCycleDays;
    cycleCalculationMode = 'calibrated';
    effectiveRatePerDay = Math.max(0.0001, lastNetVolume / Math.max(1, estimatedCycleDays));
    dailyConsumptionRate = roundClean4(habitualQuantity / Math.max(1, estimatedCycleDays));
    dailyHouseholdConsumption = Math.max(0.0001, roundClean4(effectiveRatePerDay));
    if (confidence === 'low' && !isPassiveWindowOnly) {
      confidence = 'medium';
    }
    confidenceReason = `Ciclo calibrado manualmente (${calibratedCycleDays}d).`;
  } else if (
    !isPassiveWindowOnly &&
    shelfLifeEval.maxShelfLifeDays !== null &&
    estimatedCycleDays > shelfLifeEval.maxShelfLifeDays
  ) {
    // Trava Biológica de Validade Curta (exclusiva para os 4 grupos perecíveis frescos não congeláveis)
    estimatedCycleDays = shelfLifeEval.maxShelfLifeDays;
    shelfLifeCapped = true;
    dailyConsumptionRate = roundClean4(habitualQuantity / Math.max(1, estimatedCycleDays));
    confidenceReason = `${confidenceReason} Trava biológica de validade curta aplicada (máx ${shelfLifeEval.maxShelfLifeDays}d).`;
  }

  // Feedbacks com debounce de 72h (preservando precisão de horário no mesmo dia quando presente nas instâncias)
  const uniquePurchaseDatesAsc = annotatedHistory.map((pt) => pt.date);
  const latestRawByDay = new Map<string, string>();
  for (const inst of input.instances) {
    if (!inst?.date) continue;
    const dk = toUtcDayKey(inst.date);
    const prevRaw = latestRawByDay.get(dk);
    if (!prevRaw || parseExactEventMs(inst.date) >= parseExactEventMs(prevRaw)) {
      latestRawByDay.set(dk, inst.date);
    }
  }
  const purchaseDatesForFeedback = uniquePurchaseDatesAsc.map((dk) => latestRawByDay.get(dk) ?? dk);
  const rawFeedbackEvents = collectFeedbackEvents(pref);
  const debouncedFeedback = consolidateFeedbacksWith72hDebounce(
    rawFeedbackEvents,
    purchaseDatesForFeedback,
  );
  const latestFeedback = debouncedFeedback.latestEffective;

  const simpleManualFeedback = normalizeFeedbackEventType(pref?.manual_feedback);
  const previousPrefLastDateMs = pref?.last_purchase_date
    ? dayKeyToUtcMs(pref.last_purchase_date)
    : 0;
  const currentLastDateMs = latestPoint ? dayKeyToUtcMs(latestPoint.date) : 0;
  const inferredHasSubsequentPurchase =
    input.hasSubsequentPurchaseOverride !== undefined
      ? input.hasSubsequentPurchaseOverride
      : Boolean(
          pref &&
            previousPrefLastDateMs > 0 &&
            currentLastDateMs > previousPrefLastDateMs,
        );

  const effectiveFeedbackType: FeedbackEventType | undefined =
    latestFeedback?.type ??
    (!inferredHasSubsequentPurchase ? simpleManualFeedback : undefined);
  const effectiveFeedbackDate = latestFeedback?.date;

  const effectiveHouseTripHorizonDays =
    typeof input.houseTripHorizonDays === 'number' &&
    Number.isFinite(input.houseTripHorizonDays) &&
    input.houseTripHorizonDays > 0
      ? clamp(
          Math.round(input.houseTripHorizonDays),
          HOUSE_TRIP_HORIZON_MIN_DAYS,
          HOUSE_TRIP_HORIZON_MAX_DAYS,
        )
      : computeHouseTripHorizonDays({
          purchaseDates:
            input.userReceiptDates && input.userReceiptDates.length > 0
              ? input.userReceiptDates
              : undefined,
          householdShoppingFrequency: input.householdShoppingFrequency,
          referenceDate: input.referenceDate,
        });

  const referenceIsoForFeedback =
    typeof input.referenceDate === 'string' && hasExplicitTimeComponent(input.referenceDate)
      ? input.referenceDate
      : input.referenceDate instanceof Date
        ? input.referenceDate.toISOString()
        : `${refDayKey}T12:00:00.000Z`;

  const agoraNaoLadder = evaluateAgoraNaoLadder({
    rawEvents: rawFeedbackEvents,
    uniquePurchaseDatesAsc: purchaseDatesForFeedback,
    referenceDateIso: referenceIsoForFeedback,
    houseTripHorizonDays: effectiveHouseTripHorizonDays,
  });

  // Calibração suave sobre a taxa `R` restrita à janela recente (<= 180d) via feedbacks
  let feedbackCalibratedCycle = false;
  const baseRateBeforeFeedback = effectiveRatePerDay;
  let cycleBeforeAindaTenho = estimatedCycleDays;

  const findAnchorDayForFeedback = (ev: FeedbackEvent): string | null => {
    const evDayKey = toUtcDayKey(ev.date);
    const evMs = parseExactEventMs(ev.date, ev.timestamp);
    let anchorDayForEvent: string | null = null;
    for (const pDate of uniquePurchaseDatesAsc) {
      const pRaw = latestRawByDay.get(pDate) ?? pDate;
      if (dayKeyToUtcMs(pDate) < dayKeyToUtcMs(evDayKey)) {
        anchorDayForEvent = pDate;
      } else if (
        pDate === evDayKey &&
        hasRealPurchaseTimeComponent(pRaw) &&
        parseExactEventMs(pRaw) <= evMs
      ) {
        anchorDayForEvent = pDate;
      }
    }
    return anchorDayForEvent;
  };

  if (calibratedCycleDays === null && !isPassiveWindowOnly) {
    const recentConsolidated = debouncedFeedback.consolidated.filter((ev) => {
      const ageDays = diffDaysBetweenKeys(toUtcDayKey(ev.date), refDayKey);
      return ageDays >= 0 && ageDays <= FEEDBACK_EWMA_WINDOW_DAYS;
    });

    // `ja_acabou` / `acabou_antes` / `acabou`: aumenta R suavemente (+15% por ocorrência antecipada, teto 2x)
    const acabouAntesEvents = recentConsolidated.filter(
      (ev) => ev.type === 'acabou_antes' || ev.type === 'acabou' || ev.type === 'ja_acabou',
    );
    let actionableAcabouCount = 0;
    for (const ev of acabouAntesEvents) {
      const evDayKey = toUtcDayKey(ev.date);
      const anchorDayForEvent = findAnchorDayForFeedback(ev);
      const ranOutEval = evaluateRanOutEarlyActionability({
        anchorDayKey: anchorDayForEvent,
        feedbackDayKey: evDayKey,
        cycleDays: estimatedCycleDays,
      });
      if (ranOutEval.canShortenCycle) {
        actionableAcabouCount += 1;
      }
    }
    if (actionableAcabouCount > 0) {
      const rateIncrease = Math.min(
        JA_ACABOU_RATE_MAX_MULTIPLIER,
        Math.pow(JA_ACABOU_RATE_INCREASE_FACTOR, actionableAcabouCount),
      );
      effectiveRatePerDay = baseRateBeforeFeedback * rateIncrease;
      estimatedCycleDays = clamp(
        Math.round(lastNetVolume / Math.max(0.00001, effectiveRatePerDay)),
        ACABOU_ANTES_MIN_CYCLE_DAYS,
        180,
      );
      feedbackCalibratedCycle = true;
    }

    // `quero_comprar`: 100% neutro na taxa R, ciclo e previsão.

    // `ainda_tenho`: neutro se previsão natural estiver no futuro (`daysUntilNext > 0`);
    // se vencida/hoje (`daysUntilNext <= 0`), reduz R suavemente (-10%, piso 0.5x) e adia data.
    cycleBeforeAindaTenho = estimatedCycleDays;
    const aindaTenhoEvents = recentConsolidated.filter((ev) => ev.type === 'ainda_tenho');
    const calibratableAindaTenhoEvents = aindaTenhoEvents.filter((ev) => {
      const evDayKey = toUtcDayKey(ev.date);
      const anchorDayForEvent = findAnchorDayForFeedback(ev);
      const stillHaveEval = evaluateStillHaveActionability({
        anchorDayKey: anchorDayForEvent,
        feedbackDayKey: evDayKey,
        cycleDays: cycleBeforeAindaTenho,
      });
      return (
        stillHaveEval.daysUntilNextAtFeedback !== null &&
        stillHaveEval.daysUntilNextAtFeedback <= 0
      );
    });
    if (calibratableAindaTenhoEvents.length > 0) {
      const rateDecrease = Math.max(
        AINDA_TENHO_RATE_MIN_MULTIPLIER,
        Math.pow(AINDA_TENHO_RATE_DECREASE_FACTOR, calibratableAindaTenhoEvents.length),
      );
      effectiveRatePerDay = effectiveRatePerDay * rateDecrease;
      estimatedCycleDays = clamp(
        Math.round(lastNetVolume / Math.max(0.00001, effectiveRatePerDay)),
        1,
        180,
      );
      feedbackCalibratedCycle = true;
    }

    if (feedbackCalibratedCycle && baseRateBeforeFeedback > 0 && effectiveRatePerDay > 0) {
      householdConsumptionFactor = Math.round((baseRateBeforeFeedback / effectiveRatePerDay) * 100) / 100;
    }

    // `agora_nao` Passos 1 e 2: snooze limpo sem alterar R ou ciclo.

    if (feedbackCalibratedCycle) {
      if (
        shelfLifeEval.maxShelfLifeDays !== null &&
        estimatedCycleDays > shelfLifeEval.maxShelfLifeDays
      ) {
        estimatedCycleDays = shelfLifeEval.maxShelfLifeDays;
        shelfLifeCapped = true;
      }
      householdConsumptionFactor = Number(
        clamp(baseRateBeforeFeedback / Math.max(0.00001, effectiveRatePerDay), 0.5, 2.0).toFixed(3),
      );
      cycleCalculationMode = 'feedback_adjusted';
      dailyConsumptionRate = roundClean4(habitualQuantity / Math.max(1, estimatedCycleDays));
      dailyHouseholdConsumption = Math.max(0.0001, roundClean4(effectiveRatePerDay));
    }
  }

  // Cálculo inicial de prazo e urgência
  let daysUntilNext = estimatedCycleDays - daysSinceLastPurchase;
  let predictedNextDate = lastPurchaseDate
    ? addDaysToDayKey(lastPurchaseDate, estimatedCycleDays)
    : null;

  // Contagem de viagens/NFs da casa ocorridas após o vencimento previsto sem recompra do item
  let subsequentMissedTripsCount = 0;
  if (
    predictedNextDate &&
    daysUntilNext < 0 &&
    input.userReceiptDates &&
    input.userReceiptDates.length > 0
  ) {
    const distinctReceiptDays = new Set(
      input.userReceiptDates.filter(Boolean).map((d) => toUtcDayKey(d)),
    );
    for (const receiptDay of distinctReceiptDays) {
      if (receiptDay > predictedNextDate && receiptDay <= refDayKey) {
        subsequentMissedTripsCount += 1;
      }
    }
  }

  const rawElapsedRatio =
    estimatedCycleDays > 0 ? daysSinceLastPurchase / estimatedCycleDays : 0;
  const rawUrgencyScore = clamp(Math.round(rawElapsedRatio * 100), 0, 150);

  // Recorrência Adaptativa & Gatekeeper
  const explicitlyRecurring = isItemExplicitlyRecurring(pref);
  const explicitlyNonRecurring =
    pref?.recurrence_source !== 'auto_adaptive' &&
    (pref?.is_recurring === false ||
      pref?.isRecurring === false ||
      pref?.is_spot === true ||
      pref?.isSpot === true);
  const manualOverrideNonRecurring =
    pref?.manual_override === true &&
    (pref?.is_recurring === false ||
      pref?.isRecurring === false ||
      pref?.is_spot === true ||
      pref?.isSpot === true);

  const eligibleRecord = isEligibleForRepurchasePrediction(pref);
  const strictGatekeeper = input.strictRecurringGatekeeper ?? true;
  const effectiveUser90dPurchasesCount =
    typeof input.total90dPurchasesCount === 'number' &&
    Number.isFinite(input.total90dPurchasesCount)
      ? Math.max(0, Math.floor(input.total90dPurchasesCount))
      : Math.max(1, recent90dPurchasesCount);

  const adaptiveRecurrence = evaluateAdaptiveRecurrencePromotion({
    preference: pref,
    categoriaMacro,
    subcategoria,
    displayName: input.displayName,
    productTypeKey: input.productTypeKey,
    item90dPurchasesCount: recent90dPurchasesCount,
    total90dPurchasesCount: effectiveUser90dPurchasesCount,
    totalPurchases,
  });

  let frequencyClassification = adaptiveRecurrence.frequencyClassification;
  let isRecurring = strictGatekeeper
    ? explicitlyRecurring
    : adaptiveRecurrence.promotedToRecurring;

  const suggestMakeRecurring =
    !explicitlyRecurring &&
    !explicitlyNonRecurring &&
    !manualOverrideNonRecurring &&
    adaptiveRecurrence.promotedToRecurring;

  let urgencyScore = rawUrgencyScore;
  let isRecentlyRestocked = false;
  let decayedFromBuyNow = false;
  let decayReason: string | undefined;
  const passesReplenishmentGate = strictGatekeeper
    ? explicitlyRecurring
    : !explicitlyNonRecurring && !manualOverrideNonRecurring;
  let eligibleForReplenishment =
    eligibleRecord && !isPassiveWindowOnly && passesReplenishmentGate;
  let urgencyStatus: UrgencyStatus;

  const isLegacyUndatedAgoraNao =
    !latestFeedback &&
    agoraNaoLadder.voteCount === 0 &&
    simpleManualFeedback === 'agora_nao' &&
    !inferredHasSubsequentPurchase;

  const isAgoraNaoDormant = agoraNaoLadder.shouldInactivate || isLegacyUndatedAgoraNao;
  const isAgoraNaoSnoozed = !isAgoraNaoDormant && agoraNaoLadder.isCurrentlySnoozed;

  const isSilenced =
    effectiveFeedbackType === 'nao_tenho_interesse' || isAgoraNaoDormant;

  // `quero_comprar` é 100% neutro no motor de previsão (apenas ação de lista/carrinho imediata).
  const isExplicitAcabouAntes =
    (effectiveFeedbackType === 'acabou_antes' ||
      effectiveFeedbackType === 'acabou' ||
      effectiveFeedbackType === 'ja_acabou') &&
    !inferredHasSubsequentPurchase &&
    (!effectiveFeedbackDate ||
      Math.max(0, diffDaysBetweenKeys(toUtcDayKey(effectiveFeedbackDate), refDayKey)) <=
        BUY_NOW_FEEDBACK_VALIDITY_DAYS);

  const isExplicitAindaTenho =
    effectiveFeedbackType === 'ainda_tenho' && !inferredHasSubsequentPurchase;

  const latestAindaFeedbackDayKey = effectiveFeedbackDate
    ? toUtcDayKey(effectiveFeedbackDate)
    : refDayKey;
  const latestAindaAnchorDay = effectiveFeedbackDate
    ? findAnchorDayForFeedback(
        latestFeedback ?? { type: 'ainda_tenho', date: effectiveFeedbackDate },
      )
    : lastPurchaseDate;
  const isActionableAindaTenho =
    isExplicitAindaTenho &&
    evaluateStillHaveActionability({
      anchorDayKey: latestAindaAnchorDay,
      feedbackDayKey: latestAindaFeedbackDayKey,
      cycleDays: cycleBeforeAindaTenho,
      urgencyStatusAtFeedback:
        !effectiveFeedbackDate && daysUntilNext <= 0 ? 'buy_now' : undefined,
    }).isActionable;
  const isNeutralAindaTenhoConfirmation = isExplicitAindaTenho && !isActionableAindaTenho;

  let inProgressiveDecayZone = false;
  let progressiveDecayReason: string | undefined;

  if (!eligibleRecord || isSilenced) {
    eligibleForReplenishment = false;
    isRecurring = false;
    frequencyClassification = 'pontual';
    urgencyScore = 0;
    urgencyStatus = 'inactive';
    if (agoraNaoLadder.shouldInactivate) {
      confidenceReason = `Rebaixado para ocasional/inativo após ${agoraNaoLadder.voteCount} votos consecutivos de "Agora não" sem nova NF.`;
    } else if (isLegacyUndatedAgoraNao) {
      confidenceReason = 'Silenciado por feedback "Agora não".';
    }
  } else if (isExplicitAcabouAntes) {
    eligibleForReplenishment = true;
    urgencyScore = Math.max(100, rawUrgencyScore);
    urgencyStatus = 'buy_now';
    if (daysUntilNext > 0 || !predictedNextDate) {
      predictedNextDate = refDayKey;
      daysUntilNext = 0;
    }
    if (feedbackCalibratedCycle) {
      cycleCalculationMode = 'feedback_adjusted';
      confidenceReason = `Feedback "Já acabou" elevou urgência imediata e aumentou taxa (+15%, ciclo ${estimatedCycleDays}d).`;
    } else {
      confidenceReason = `Feedback "Já acabou" manteve urgência imediata (${estimatedCycleDays}d).`;
    }
  } else if (isAgoraNaoSnoozed) {
    urgencyStatus = 'not_needed';
    urgencyScore = Math.min(18, rawUrgencyScore);
    confidenceReason = `Adiado temporariamente (${agoraNaoLadder.step}º voto "Agora não", snooze ${agoraNaoLadder.snoozeDays}d) sem alterar taxa.`;
  } else if (isPassiveWindowOnly) {
    eligibleForReplenishment = false;
    urgencyScore = 0;
    urgencyStatus = 'inactive';
  } else if (isActionableAindaTenho) {
    const postponeDays = Math.max(
      effectiveHouseTripHorizonDays,
      Math.round(estimatedCycleDays * 0.3),
    );
    const rawPostponedTargetDate = addDaysToDayKey(latestAindaFeedbackDayKey, postponeDays);
    const postponedTargetDate =
      predictedNextDate && dayKeyToUtcMs(rawPostponedTargetDate) <= dayKeyToUtcMs(predictedNextDate)
        ? addDaysToDayKey(predictedNextDate, 1)
        : rawPostponedTargetDate;
    predictedNextDate = postponedTargetDate;
    daysUntilNext = diffDaysBetweenKeys(refDayKey, postponedTargetDate);
    const postponeSoonThreshold = Math.max(1, Math.floor(postponeDays / 2));

    if (daysUntilNext <= 0) {
      urgencyStatus = 'buy_now';
      urgencyScore = Math.max(100, rawUrgencyScore);
      const decay = evaluateBuyNowOverdueDecay({
        daysUntilNext,
        effectiveCycleDays: estimatedCycleDays,
        isBasalWithoutRealPurchase: totalPurchases === 0,
        purchaseCount: totalPurchases,
        daysSinceLastPurchase,
        missedTripsAfterDue: subsequentMissedTripsCount,
      });
      if (decay.decayedToInactive) {
        urgencyStatus = 'inactive';
        eligibleForReplenishment = false;
        urgencyScore = 0;
        decayedFromBuyNow = true;
        decayReason = decay.reason;
        confidenceReason = decay.reason ?? confidenceReason;
      } else if (decay.inProgressiveDecayZone) {
        inProgressiveDecayZone = true;
        progressiveDecayReason = decay.reason;
        confidenceReason = decay.reason ?? confidenceReason;
      } else {
        confidenceReason = `Adiamento de "Ainda tenho" (+${postponeDays}d) expirou — item voltou para reposição.`;
      }
    } else if (postponeDays > 1 && daysUntilNext <= postponeSoonThreshold) {
      urgencyStatus = 'soon';
      urgencyScore = clamp(
        Math.round(
          ((estimatedCycleDays - Math.max(0, daysUntilNext)) /
            Math.max(1, estimatedCycleDays)) *
            100,
        ),
        50,
        95,
      );
      confidenceReason = `Adiamento de "Ainda tenho" (+${postponeDays}d) próximo do vencimento.`;
    } else {
      urgencyStatus = 'not_needed';
      urgencyScore = clamp(
        Math.round(
          ((estimatedCycleDays - Math.max(0, daysUntilNext)) /
            Math.max(1, estimatedCycleDays)) *
            100,
        ),
        0,
        70,
      );
      confidenceReason = `Adiado (+${postponeDays}d) e taxa reduzida (-10%, ciclo ${estimatedCycleDays}d) por feedback "Ainda tenho".`;
    }
  } else {
    if (
      lastPurchaseDate &&
      daysSinceLastPurchase >= 0 &&
      rawElapsedRatio < RECENTLY_RESTOCKED_CYCLE_RATIO
    ) {
      isRecentlyRestocked = true;
      urgencyScore = Math.min(5, Math.max(0, Math.round(rawElapsedRatio * 25)));
    }

    // Alinhamento direto de urgência ao Horizonte de Compra da Casa (H):
    // <= 0d => buy_now | 0 < d <= H => soon | > H => not_needed
    urgencyStatus = evaluateUrgencyStatus(
      daysUntilNext,
      inferredHasSubsequentPurchase,
      undefined,
      effectiveHouseTripHorizonDays,
    );

    if (urgencyStatus === 'buy_now') {
      const decay = evaluateBuyNowOverdueDecay({
        daysUntilNext,
        effectiveCycleDays: estimatedCycleDays,
        isBasalWithoutRealPurchase: totalPurchases === 0,
        purchaseCount: totalPurchases,
        daysSinceLastPurchase,
        missedTripsAfterDue: subsequentMissedTripsCount,
      });
      if (decay.decayedToInactive) {
        urgencyStatus = 'inactive';
        eligibleForReplenishment = false;
        urgencyScore = 0;
        decayedFromBuyNow = true;
        decayReason = decay.reason;
        confidenceReason = decay.reason ?? confidenceReason;
      } else if (decay.inProgressiveDecayZone) {
        inProgressiveDecayZone = true;
        progressiveDecayReason = decay.reason;
      }
    }

    if (isNeutralAindaTenhoConfirmation && !decayedFromBuyNow && !inProgressiveDecayZone) {
      confidenceReason =
        'Feedback "Ainda tenho" com previsão no futuro tratado como confirmação neutra sem alterar taxa ou data prevista.';
    }
  }

  const hasActiveQueroComprarFlag =
    urgencyStatus === 'buy_now' && isExplicitAcabouAntes;

  const probResult = computeRepurchaseProbability({
    elapsedDays: daysSinceLastPurchase,
    houseTripHorizonDays: effectiveHouseTripHorizonDays,
    cycleDays: estimatedCycleDays,
    dispersionDays: observedDispersionDays,
    confidence,
    isBasalWithoutRealHistory: totalPurchases === 0,
    isIrregular: isIrregularPattern,
    isSnoozed: isAgoraNaoSnoozed,
    isInactive: urgencyStatus === 'inactive',
    hasActiveQueroComprar: hasActiveQueroComprarFlag,
    isRecurring,
    purchaseCount: totalPurchases,
    daysUntilNext,
    missedTripsAfterDue: subsequentMissedTripsCount,
    isPostponedAindaTenho: isActionableAindaTenho && urgencyStatus === 'not_needed',
  });

  if (inProgressiveDecayZone && !decayedFromBuyNow && urgencyStatus === 'buy_now') {
    urgencyScore = Math.min(urgencyScore, Math.max(10, probResult.repurchaseProbability));
    if (probResult.repurchaseProbability < 50) {
      urgencyStatus = probResult.repurchaseProbability < 30 ? 'not_needed' : 'soon';
    }
    if (progressiveDecayReason) {
      confidenceReason = progressiveDecayReason;
    }
  }

  const finalIsInactive = urgencyStatus === 'inactive' || pref?.ignorar_reposicao === true;
  if (finalIsInactive) {
    urgencyStatus = 'inactive';
    eligibleForReplenishment = false;
    urgencyScore = 0;
  }

  const overdueCycles =
    (!finalIsInactive || decayedFromBuyNow) && daysUntilNext < 0
      ? Number((Math.abs(daysUntilNext) / Math.max(1, estimatedCycleDays)).toFixed(2))
      : 0;

  const forecastHistory = buildForecastHistory({
    consolidatedHistory: annotatedHistory,
    categoryPriorCycleDays,
    taxonomyBasalCycleDays: taxonomyPrior,
    maxShelfLifeDays: shelfLifeEval.maxShelfLifeDays,
    isWeighableOrMixed: unitAnalysis.isWeighable || unitAnalysis.hasMixedUnits,
    unit: dailyHouseholdConsumptionUnit,
    initialRatePerDay: initialRateR0,
  });

  const canonicalActiveFeedback = normalizeFeedbackEventType(effectiveFeedbackType);
  const hideImmediateFeedback =
    (canonicalActiveFeedback === 'quero_comprar' || canonicalActiveFeedback === 'acabou_antes') &&
    !hasActiveQueroComprarFlag;

  return {
    productTypeKey: input.productTypeKey,
    displayName: input.displayName,
    categoriaMacro,
    subcategoria,
    ondeGuardamosEfetivo: ondeGuardamos,
    totalPurchases,
    recent90dPurchasesCount,
    recent13mPurchasesCount,
    firstPurchaseDate: firstPoint?.date ?? null,
    lastPurchaseDate,
    daysSinceLastPurchase,
    estimatedCycleDays: finalIsInactive ? null : estimatedCycleDays,
    rawEstimatedCycleDays: finalIsInactive ? null : rawEstimatedCycleDays,
    daysUntilNext: finalIsInactive ? null : daysUntilNext,
    predictedNextDate: finalIsInactive ? null : predictedNextDate,
    urgencyScore: finalIsInactive ? 0 : urgencyScore,
    urgencyStatus,
    mobileUrgencyStatus: mapUrgencyToMobileStatus(urgencyStatus),
    repurchaseProbability: finalIsInactive ? 0 : probResult.repurchaseProbability,
    houseTripHorizonDays: probResult.houseTripHorizonDays,
    probabilityBand: finalIsInactive ? 'low' : probResult.probabilityBand,
    probabilityBandV2: finalIsInactive ? 'not_needed' : probResult.probabilityBandV2,
    predictionBasis,
    dailyHouseholdConsumption,
    dailyHouseholdConsumptionUnit,
    maxShelfLifeDays: shelfLifeEval.maxShelfLifeDays,
    shelfLifeCapped,
    habitPauseDetected,
    householdConsumptionFactor,
    subsequentMissedTripsCount,
    forecastHistory,
    snoozedUntil: isAgoraNaoSnoozed ? agoraNaoLadder.snoozedUntilIso : null,
    agoraNaoConsecutiveVotes: agoraNaoLadder.voteCount,
    confidence,
    confidenceReason,
    temporalWindowUsed,
    cycleCalculationMode,
    categoryPriorCycleDays,
    dailyConsumptionRate,
    habitualQuantity,
    lastPurchaseQuantity,
    lastUnitPrice,
    avgUnitPrice,
    lastMarket,
    samplingGapsCount: regime.samplingGapsCount,
    globalReceiptGapsDetected: regime.globalBlackoutsDetected,
    hasMixedUnits: unitAnalysis.hasMixedUnits,
    isWeighableItem: unitAnalysis.isWeighable,
    isPassiveWindowOnly,
    isRecentlyRestocked,
    eligibleForReplenishment,
    isRecurring,
    frequencyClassification,
    recurrenceLabel: isRecurring ? 'Recorrente' : 'Ocasional',
    recurrenceRegime: adaptiveRecurrence.regime,
    recurrenceCategoryProfile: adaptiveRecurrence.categoryProfile,
    recurrenceRelativeFrequency90d: adaptiveRecurrence.relativeFrequency90d,
    user90dPurchasesCount: adaptiveRecurrence.total90dPurchasesCount,
    autoPromotedRecurring: adaptiveRecurrence.promotedToRecurring,
    recurrenceSource: adaptiveRecurrence.recurrenceSource,
    recurrenceDecisionReason: adaptiveRecurrence.reason,
    suggestMakeRecurring,
    hasSubsequentPurchase: inferredHasSubsequentPurchase,
    activeFeedbackType: hideImmediateFeedback ? undefined : canonicalActiveFeedback,
    activeFeedbackDate: hideImmediateFeedback ? undefined : effectiveFeedbackDate,
    debouncedFeedbackCount: debouncedFeedback.debouncedCount + agoraNaoLadder.deduplicatedCount,
    feedbackCalibratedCycle,
    decayedFromBuyNow,
    ...(decayReason ? { decayReason } : {}),
    ...(overdueCycles > 0 ? { overdueCycles } : {}),
    consolidatedHistory: annotatedHistory,
    activeRegimeHistory,
  };
}

/**
 * Ordenação canônica de previsões por prioridade real de reposição:
 * 1. `eligibleForReplenishment` DESC
 * 2. `isRecentlyRestocked` ASC (recém-repostos vão para o final)
 * 3. `urgencyScore` DESC
 * 4. `totalPurchases` DESC
 * 5. `displayName` ASC
 */
export function sortPredictionsByReplenishmentUrgency(
  predictions: ReadonlyArray<RepurchasePrediction>,
): RepurchasePrediction[] {
  return [...predictions].sort((a, b) => {
    if (a.eligibleForReplenishment !== b.eligibleForReplenishment) {
      return a.eligibleForReplenishment ? -1 : 1;
    }
    if (a.isRecentlyRestocked !== b.isRecentlyRestocked) {
      return a.isRecentlyRestocked ? 1 : -1;
    }
    if (b.urgencyScore !== a.urgencyScore) {
      return b.urgencyScore - a.urgencyScore;
    }
    if (b.totalPurchases !== a.totalPurchases) {
      return b.totalPurchases - a.totalPurchases;
    }
    return a.displayName.localeCompare(b.displayName, 'pt-BR');
  });
}

/**
 * Conta quantas compras distintas ocorreram na janela de 90 dias até `referenceDate`.
 * Usa o `id` da nota fiscal quando informado (ou a data `YYYY-MM-DD` quando omitido).
 */
export function countDistinct90dPurchases(
  purchases: ReadonlyArray<{ id?: string; date: string }>,
  referenceDate?: string | Date,
): number {
  const refDayKey = toUtcDayKey(referenceDate ?? new Date());
  const distinctKeys = new Set<string>();

  for (const purchase of purchases) {
    const dayKey = toUtcDayKey(purchase.date);
    const ageDays = diffDaysBetweenKeys(dayKey, refDayKey);
    if (ageDays >= 0 && ageDays <= ACTIVE_WINDOW_DAYS) {
      const uniqueKey = purchase.id?.trim() ? `id:${purchase.id.trim()}` : `day:${dayKey}`;
      distinctKeys.add(uniqueKey);
    }
  }

  return distinctKeys.size;
}

/**
 * Gera em lote as previsões do Motor 3.0 agrupadas por `product_type_key` (5ª camada)
 * já ordenadas pela prioridade de reposição.
 */
export function generateAllItemPredictions(
  input: GenerateAllPredictionsInput,
): RepurchasePrediction[] {
  const predictions: RepurchasePrediction[] = [];
  const allBatchDates = Object.values(input.itemsByProductType).flatMap((group) =>
    group.instances.map((inst) => inst.date),
  );
  const total90dPurchasesCount =
    typeof input.total90dPurchasesCount === 'number' &&
    Number.isFinite(input.total90dPurchasesCount)
      ? Math.max(0, Math.floor(input.total90dPurchasesCount))
      : countDistinct90dPurchases(
          allBatchDates.map((date) => ({ date })),
          input.referenceDate,
        );

  for (const [productTypeKey, group] of Object.entries(input.itemsByProductType)) {
    const trimmedKey = productTypeKey.trim();
    const trimmedName = group.displayName.trim();
    if (!trimmedKey || !trimmedName) {
      continue;
    }

    predictions.push(
      analyzeItemRepurchase({
        productTypeKey: trimmedKey,
        displayName: trimmedName,
        instances: group.instances,
        referenceDate: input.referenceDate,
        preference: group.preference ?? null,
        categoriaMacro: group.categoriaMacro,
        subcategoria: group.subcategoria,
        ondeGuardamosEfetivo: group.ondeGuardamosEfetivo,
        total90dPurchasesCount,
        userReceiptDates: allBatchDates,
        strictRecurringGatekeeper: input.strictRecurringGatekeeper,
      }),
    );
  }

  return sortPredictionsByReplenishmentUrgency(predictions);
}
