import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import type {
  CategoriaMacro,
  OndeGuardamosEfetivo,
  UrgencyStatus,
} from '../types/index.ts';
import {
  buildAlphanumericCompactSignature,
  buildCanonicalIdentitySignature,
  buildSupermarketDeparaDocId,
  ingestReceiptItem,
  normalizarSupermercado,
  slugifySupermercadoRede,
  validateGs1Gtin,
} from '../engines/ingestion.ts';
import {
  analyzeItemRepurchase,
  classifyProbabilityBand,
  classifyProbabilityBandV2,
  computeHouseTripHorizonDays,
  countDistinct90dPurchases,
  type CycleCalculationMode,
  type FeedbackEventType,
  type ForecastHistoryEntry,
  type HouseTripRecord,
  type Motor3PreferenceContext,
  type NetVolumeUnit,
  type PredictionBasis,
  type PredictionConfidence,
  type ProbabilityBand,
  type ProbabilityBandV2,
  type PurchaseInstance,
  type TemporalWindowUsed,
} from '../engines/repurchase.ts';
import {
  buildCanonicalProductTypeKey,
  containsRetailerBreadcrumb,
  extractCanonicalEan,
  isExactOfficialCategoriaMacro,
  isLegacyTaxonomyValue,
  isValidCanonicalProductTypeKey,
  normalizeCategoriaMacro,
  sanitizeCanonicalGenericName,
} from '../engines/taxonomy.ts';
import { readCanonicalGlobalCatalogDoc } from '../engines/globalCatalogSchema.ts';
import {
  mergePreferencePreservingOverride,
  sanitizeFirestoreDocId,
  type RepurchasePreferenceRecord,
} from '../jobs/firestoreRepo.ts';

/** Limite rígido de operações por WriteBatch do Cloud Firestore. */
export const MAX_FIRESTORE_BATCH_OPERATIONS = 500;
export const DEFAULT_PROPAGATION_BATCH_SIZE = 450;
export const DEFAULT_SAME_DATE_CYCLE_FALLBACK_DAYS = 15;

export interface GroupRecurrencePrediction {
  purchaseCount: number;
  distinctDatesCount: number;
  isRecurring: boolean;
  recorrente: boolean;
  recurrenceSource: 'user_preference' | 'auto_purchase_count' | 'auto_motor3';
  recurrenceLabel: 'Recorrente' | 'Ocasional';
  estimated_cycle_days: number | null;
  ciclo_medio_dias: number | null;
  next_purchase_date: string | null;
  proxima_compra: string | null;
  days_until_next_purchase: number | null;
  dias_para_proxima_compra: number | null;
  urgency_status: UrgencyStatus;
  repurchase_probability?: number;
  house_trip_horizon_days?: number;
  probability_band?: ProbabilityBand;
  probability_band_v2?: ProbabilityBandV2;
  prediction_basis?: PredictionBasis;
  daily_household_consumption?: number;
  daily_household_consumption_unit?: NetVolumeUnit;
  max_shelf_life_days?: number | null;
  shelf_life_capped?: boolean;
  habit_pause_detected?: boolean;
  household_consumption_factor?: number;
  subsequent_missed_trips_count?: number;
  forecast_history?: ForecastHistoryEntry[];
  snoozed_until?: string | null;
  agora_nao_consecutive_votes?: number;
  last_purchase_date: string | null;
  temporal_window_used?: TemporalWindowUsed;
  cycle_calculation_mode?: CycleCalculationMode;
  confidence?: PredictionConfidence;
  confidence_reason?: string;
  daily_consumption_rate?: number;
  habitual_quantity?: number;
  last_unit_price?: number;
  sampling_gaps_count?: number;
  global_receipt_gaps_detected?: number;
  has_mixed_units?: boolean;
  is_weighable_item?: boolean;
  raw_estimated_cycle_days?: number | null;
  urgency_score?: number;
  active_feedback_type?: FeedbackEventType;
  active_feedback_date?: string;
  feedback_calibrated_cycle?: boolean;
  decayed_from_buy_now?: boolean;
  decay_reason?: string;
  overdue_cycles?: number;
}

/**
 * Verifica se há escolha explícita de recorrência definida pelo usuário em
 * `users/{uid}/preferencias_itens` (`isRecurring` ou `recorrente`).
 */
export function extractExplicitUserRecurrencePreference(
  pref: Record<string, unknown> | null | undefined,
): boolean | undefined {
  if (!pref) return undefined;

  const nestedOverrides =
    pref.user_overrides && typeof pref.user_overrides === 'object' && !Array.isArray(pref.user_overrides)
      ? (pref.user_overrides as Record<string, unknown>)
      : null;
  if (typeof nestedOverrides?.isRecurring === 'boolean') return nestedOverrides.isRecurring;
  if (typeof nestedOverrides?.recorrente === 'boolean') return nestedOverrides.recorrente;

  const nestedManual =
    pref.manual_override_data &&
    typeof pref.manual_override_data === 'object' &&
    !Array.isArray(pref.manual_override_data)
      ? (pref.manual_override_data as Record<string, unknown>)
      : null;
  if (typeof nestedManual?.isRecurring === 'boolean') return nestedManual.isRecurring;
  if (typeof nestedManual?.recorrente === 'boolean') return nestedManual.recorrente;

  const hasManualOverride = pref.user_override === true || pref.manual_override === true;
  const recurrenceSource = typeof pref.recurrence_source === 'string' ? pref.recurrence_source.trim() : '';

  // Se o registro foi gravado automaticamente pelo motor (sem override manual),
  // não deve travar futuras reavaliações quando o usuário fizer novas compras.
  if (
    (recurrenceSource === 'auto_purchase_count' ||
      recurrenceSource === 'auto_adaptive' ||
      recurrenceSource === 'auto_motor3') &&
    !hasManualOverride
  ) {
    return undefined;
  }

  if (typeof pref.isRecurring === 'boolean') return pref.isRecurring;
  if (typeof pref.recorrente === 'boolean') return pref.recorrente;

  if (hasManualOverride && typeof pref.is_recurring === 'boolean') {
    return pref.is_recurring;
  }
  return undefined;
}

function buildIsoFromMotor3DayKey(
  dayKey: string | null,
  anchorIso: string | null,
): string | null {
  if (!dayKey) return null;
  const timeSuffix =
    anchorIso && anchorIso.length >= 19 && anchorIso.includes('T')
      ? anchorIso.slice(10)
      : 'T00:00:00.000Z';
  return `${dayKey.slice(0, 10)}${timeSuffix}`;
}

/**
 * Fonte única da verdade para inferência de recorrência e previsão de reposição,
 * delegando o cálculo integral ao Motor 3.0 (`analyzeItemRepurchase`):
 * 1. Respeita escolha explícita em `users/{uid}/preferencias_itens` (`isRecurring`/`recorrente`).
 * 2. Sem override explícito: exige estritamente `distinctDatesCount >= 2` (NUNCA 2 linhas no mesmo dia)
 *    e janela ativa/sazonal (<= 13 meses; itens na janela passiva > 13m vão para `inactive`).
 * 3. Usa janela ativa 90d com run-rate por quantidade (com guarda anti-lote e suporte a pesáveis/unidades mistas),
 *    janela sazonal 13m com mediana ponderada e expurgo de outliers/blackouts globais, prior `product_taxonomy.default_basal_days`,
 *    calibração amortecida (EWMA) pelos 4 feedbacks (`quero_comprar`, `ainda_tenho`, `acabou_antes`, `agora_nao`) e
 *    decaimento/dormência (`buy_now` -> `inactive`).
 */
export function computeRecurrenceAndPredictionForGroup(params: {
  purchaseTimestampsMs: ReadonlyArray<number>;
  referenceMs: number;
  userPreference?: Record<string, unknown> | null;
  instances?: ReadonlyArray<PurchaseInstance>;
  productTypeKey?: string;
  displayName?: string;
  categoriaMacro?: string;
  subcategoria?: string;
  ondeGuardamosEfetivo?: string;
  taxonomyBasalCycleDays?: number | null;
  initialDailyConsumptionRate?: number | null;
  taxonomyBaseUnit?: 'kg' | 'l' | 'un' | null;
  taxonomyTypicalNetQuantityBase?: number | null;
  total90dPurchasesCount?: number;
  userReceiptDates?: ReadonlyArray<string>;
  houseTripHorizonDays?: number;
  householdShoppingFrequency?: string | null;
}): GroupRecurrencePrediction {
  const validMs = params.purchaseTimestampsMs
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => a - b);

  const resolvedInstances: PurchaseInstance[] =
    params.instances && params.instances.length > 0
      ? [...params.instances]
      : validMs.map((ms) => ({
          date: new Date(ms).toISOString(),
          quantity: 1,
          unitPrice: 0,
        }));

  const purchaseCount = resolvedInstances.length;
  const uniqueDays = Array.from(
    new Set(
      resolvedInstances.map((inst) => {
        const parsed = Date.parse(inst.date);
        if (Number.isFinite(parsed)) {
          return new Date(parsed).toISOString().slice(0, 10);
        }
        return inst.date.slice(0, 10);
      }),
    ),
  ).sort();
  const distinctDatesCount = uniqueDays.length;

  const instanceTimestampsMs = resolvedInstances
    .map((inst) => Date.parse(inst.date))
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => a - b);
  const lastPurchaseMs =
    instanceTimestampsMs.length > 0
      ? instanceTimestampsMs[instanceTimestampsMs.length - 1]!
      : validMs.length > 0
        ? validMs[validMs.length - 1]!
        : null;
  const lastPurchaseIso = lastPurchaseMs !== null ? new Date(lastPurchaseMs).toISOString() : null;
  const referenceIso = new Date(params.referenceMs).toISOString();

  const motor3 = analyzeItemRepurchase({
    productTypeKey: params.productTypeKey || 'unknown__item',
    displayName: params.displayName || params.productTypeKey || 'Item',
    instances: resolvedInstances,
    referenceDate: referenceIso,
    preference: (params.userPreference as Motor3PreferenceContext | null | undefined) ?? null,
    categoriaMacro: params.categoriaMacro,
    subcategoria: params.subcategoria,
    ondeGuardamosEfetivo: params.ondeGuardamosEfetivo,
    taxonomyBasalCycleDays: params.taxonomyBasalCycleDays ?? null,
    initialDailyConsumptionRate: params.initialDailyConsumptionRate ?? null,
    taxonomyBaseUnit: params.taxonomyBaseUnit ?? null,
    taxonomyTypicalNetQuantityBase: params.taxonomyTypicalNetQuantityBase ?? null,
    total90dPurchasesCount: params.total90dPurchasesCount,
    userReceiptDates: params.userReceiptDates,
    houseTripHorizonDays: params.houseTripHorizonDays,
    householdShoppingFrequency: params.householdShoppingFrequency,
    strictRecurringGatekeeper: false,
  });

  const explicitPref = extractExplicitUserRecurrencePreference(params.userPreference);
  const recurrenceSource: 'user_preference' | 'auto_motor3' =
    explicitPref !== undefined ? 'user_preference' : 'auto_motor3';

  // Se o motor rebaixou o item por 3 votos consecutivos de `agora_nao` ou `nao_tenho_interesse`,
  // respeita o rebaixamento para ocasional/inativo.
  const demotedByFeedbackOrSilence =
    motor3.urgencyStatus === 'inactive' &&
    !motor3.isRecurring &&
    (motor3.activeFeedbackType === 'nao_tenho_interesse' ||
      (motor3.agoraNaoConsecutiveVotes ?? 0) >= 3);

  // Exige estritamente >= 2 DATAS distintas (nunca 2 linhas no mesmo dia) quando não há preferência explícita;
  // itens apenas na janela passiva (> 13 meses) ou cujos únicos intervalos foram pausas de hábito entram em Ocasional salvo opt-in explícito.
  const allIntervalsWereHabitPauses =
    motor3.habitPauseDetected && motor3.cycleCalculationMode === 'category_prior';
  const isRecurring = demotedByFeedbackOrSilence
    ? false
    : explicitPref !== undefined
      ? explicitPref
      : distinctDatesCount >= 2 && !motor3.isPassiveWindowOnly && !allIntervalsWereHabitPauses;

  const motor3Meta = {
    repurchase_probability: motor3.repurchaseProbability,
    house_trip_horizon_days: motor3.houseTripHorizonDays,
    probability_band: motor3.probabilityBand,
    probability_band_v2: motor3.probabilityBandV2,
    prediction_basis: motor3.predictionBasis,
    daily_household_consumption: motor3.dailyHouseholdConsumption,
    daily_household_consumption_unit: motor3.dailyHouseholdConsumptionUnit,
    max_shelf_life_days: motor3.maxShelfLifeDays,
    shelf_life_capped: motor3.shelfLifeCapped,
    habit_pause_detected: motor3.habitPauseDetected,
    household_consumption_factor: motor3.householdConsumptionFactor,
    subsequent_missed_trips_count: motor3.subsequentMissedTripsCount,
    forecast_history: motor3.forecastHistory,
    ...(motor3.snoozedUntil ? { snoozed_until: motor3.snoozedUntil } : {}),
    ...(motor3.agoraNaoConsecutiveVotes && motor3.agoraNaoConsecutiveVotes > 0
      ? { agora_nao_consecutive_votes: motor3.agoraNaoConsecutiveVotes }
      : {}),
    temporal_window_used: motor3.temporalWindowUsed,
    cycle_calculation_mode: motor3.cycleCalculationMode,
    confidence: motor3.confidence,
    confidence_reason: motor3.confidenceReason,
    daily_consumption_rate: motor3.dailyConsumptionRate,
    habitual_quantity: motor3.habitualQuantity,
    ...(motor3.lastUnitPrice > 0 ? { last_unit_price: motor3.lastUnitPrice } : {}),
    sampling_gaps_count: motor3.samplingGapsCount,
    ...(motor3.globalReceiptGapsDetected !== undefined
      ? { global_receipt_gaps_detected: motor3.globalReceiptGapsDetected }
      : {}),
    ...(motor3.hasMixedUnits ? { has_mixed_units: true } : {}),
    ...(motor3.isWeighableItem ? { is_weighable_item: true } : {}),
    raw_estimated_cycle_days: motor3.rawEstimatedCycleDays,
    urgency_score: motor3.urgencyScore,
    ...(motor3.activeFeedbackType ? { active_feedback_type: motor3.activeFeedbackType } : {}),
    ...(motor3.activeFeedbackDate ? { active_feedback_date: motor3.activeFeedbackDate } : {}),
    feedback_calibrated_cycle: motor3.feedbackCalibratedCycle === true,
    decayed_from_buy_now: motor3.decayedFromBuyNow === true,
    ...(motor3.decayReason ? { decay_reason: motor3.decayReason } : {}),
    ...(motor3.overdueCycles && motor3.overdueCycles > 0
      ? { overdue_cycles: motor3.overdueCycles }
      : {}),
  };

  if (!isRecurring) {
    // `quero_comprar` é 100% neutro na previsão; apenas `acabou`/`acabou_antes`/`ja_acabou` puxa urgência imediata
    const activeImmediateFeedback =
      motor3.urgencyStatus === 'buy_now' &&
      (motor3.activeFeedbackType === 'acabou' ||
        motor3.activeFeedbackType === 'acabou_antes' ||
        motor3.activeFeedbackType === 'ja_acabou');

    const passiveOrSilenced =
      motor3.urgencyStatus === 'inactive' || motor3.isPassiveWindowOnly;

    const nonRecurringUrgency: UrgencyStatus = activeImmediateFeedback
      ? 'buy_now'
      : passiveOrSilenced
        ? 'inactive'
        : 'not_needed';

    const calibratedCycleOnAcabouAntes =
      activeImmediateFeedback && motor3.activeFeedbackType === 'acabou_antes'
        ? motor3.estimatedCycleDays
        : null;

    // Coerência UX/estatística: item classificado como Ocasional jamais exibe "Alta confiança"
    const coherentConfidence: PredictionConfidence = 'low';
    const coherentReason =
      passiveOrSilenced || activeImmediateFeedback
        ? motor3.confidenceReason
        : 'Item classificado como ocasional (sem ciclo ativo de reposição).';

    const nonRecurringProb = activeImmediateFeedback
      ? 95
      : nonRecurringUrgency === 'inactive'
        ? 0
        : Math.min(motor3.repurchaseProbability, 45);

    const isInactiveNonRecurring = nonRecurringUrgency === 'inactive';

    return {
      purchaseCount,
      distinctDatesCount,
      isRecurring: false,
      recorrente: false,
      recurrenceSource,
      recurrenceLabel: 'Ocasional',
      estimated_cycle_days: isInactiveNonRecurring ? null : calibratedCycleOnAcabouAntes,
      ciclo_medio_dias: isInactiveNonRecurring ? null : calibratedCycleOnAcabouAntes,
      next_purchase_date: activeImmediateFeedback ? referenceIso.slice(0, 10) : null,
      proxima_compra: activeImmediateFeedback ? referenceIso.slice(0, 10) : null,
      days_until_next_purchase: activeImmediateFeedback ? 0 : null,
      dias_para_proxima_compra: activeImmediateFeedback ? 0 : null,
      urgency_status: nonRecurringUrgency,
      last_purchase_date: lastPurchaseIso,
      ...motor3Meta,
      ...(isInactiveNonRecurring
        ? {
            raw_estimated_cycle_days: null,
            urgency_score: 0,
            daily_household_consumption: 0,
          }
        : {}),
      repurchase_probability: nonRecurringProb,
      probability_band: classifyProbabilityBand(nonRecurringProb),
      probability_band_v2: classifyProbabilityBandV2(nonRecurringProb, {
        isInactive: isInactiveNonRecurring,
      }),
      confidence: coherentConfidence,
      confidence_reason: coherentReason,
    };
  }

  // Guarda de janela passiva (> 13m): mesmo se marcado como recorrente, nunca promove para `buy_now`
  // sem feedback explícito recente (`acabou` / `acabou_antes` / `ja_acabou`).
  const hasFreshExplicitBuyFeedback =
    motor3.urgencyStatus === 'buy_now' &&
    (motor3.activeFeedbackType === 'acabou' ||
      motor3.activeFeedbackType === 'acabou_antes' ||
      motor3.activeFeedbackType === 'ja_acabou');
  const safeUrgencyStatus: UrgencyStatus =
    motor3.isPassiveWindowOnly && !hasFreshExplicitBuyFeedback
      ? 'inactive'
      : motor3.urgencyStatus;

  const isInactiveRecurring = safeUrgencyStatus === 'inactive';
  const safeProbability = isInactiveRecurring ? 0 : motor3.repurchaseProbability;
  const nextPurchaseIso = isInactiveRecurring
    ? null
    : buildIsoFromMotor3DayKey(motor3.predictedNextDate, lastPurchaseIso);

  return {
    purchaseCount,
    distinctDatesCount,
    isRecurring: !isInactiveRecurring,
    recorrente: !isInactiveRecurring,
    recurrenceSource,
    recurrenceLabel: isInactiveRecurring ? 'Ocasional' : 'Recorrente',
    estimated_cycle_days: isInactiveRecurring ? null : motor3.estimatedCycleDays,
    ciclo_medio_dias: isInactiveRecurring ? null : motor3.estimatedCycleDays,
    next_purchase_date: nextPurchaseIso,
    proxima_compra: nextPurchaseIso,
    days_until_next_purchase: isInactiveRecurring ? null : motor3.daysUntilNext,
    dias_para_proxima_compra: isInactiveRecurring ? null : motor3.daysUntilNext,
    urgency_status: safeUrgencyStatus,
    last_purchase_date: lastPurchaseIso,
    ...motor3Meta,
    ...(isInactiveRecurring
      ? {
          raw_estimated_cycle_days: null,
          urgency_score: 0,
          daily_household_consumption: 0,
        }
      : {}),
    repurchase_probability: safeProbability,
    probability_band: classifyProbabilityBand(safeProbability),
    probability_band_v2: classifyProbabilityBandV2(safeProbability, {
      isInactive: isInactiveRecurring,
    }),
  };
}

export function buildExpandedItemRecurrenceFields(
  prediction: GroupRecurrencePrediction,
): Record<string, unknown> {
  return {
    isRecurring: prediction.isRecurring,
    recorrente: prediction.recorrente,
    recurrence_label: prediction.recurrenceLabel,
    purchase_count: prediction.purchaseCount,
    distinct_dates_count: prediction.distinctDatesCount,
    estimated_cycle_days: prediction.estimated_cycle_days,
    ciclo_medio_dias: prediction.ciclo_medio_dias,
    average_cycle_days: prediction.estimated_cycle_days,
    next_purchase_date: prediction.next_purchase_date,
    proxima_compra: prediction.proxima_compra,
    days_until_next_purchase: prediction.days_until_next_purchase,
    dias_para_proxima_compra: prediction.dias_para_proxima_compra,
    days_until_next: prediction.days_until_next_purchase,
    urgency_status: prediction.urgency_status,
  };
}

export type CatalogDocRecord = Record<string, unknown> & { id: string };
export type ExpandedItemDocRecord = Record<string, unknown> & { id: string };
export type UserPreferenceDocRecord = Record<string, unknown> & { id: string };
export type SupermarketDeparaDocRecord = Record<string, unknown> & { id: string };

export interface PropagationBatchWrite {
  collectionPath: string;
  docId: string;
  data: Record<string, unknown>;
  merge: true;
  operation?: 'set' | 'delete';
}

export interface CatalogPropagationStore {
  listCatalogDocs(options?: {
    catalogIds?: ReadonlyArray<string>;
    limit?: number;
  }): Promise<CatalogDocRecord[]>;
  listUserIds(options?: {
    uids?: ReadonlyArray<string>;
    limit?: number;
  }): Promise<string[]>;
  listUserExpandedItems(uid: string): Promise<ExpandedItemDocRecord[]>;
  listUserPreferences(uid: string): Promise<UserPreferenceDocRecord[]>;
  listSupermarketDeparaDocs?(options?: {
    limit?: number;
  }): Promise<SupermarketDeparaDocRecord[]>;
  commitBatchWrites(
    writes: ReadonlyArray<PropagationBatchWrite>,
    options?: { maxBatchSize?: number },
  ): Promise<{ batchesCommitted: number; operationsCommitted: number }>;
}

export interface CanonicalCatalogTaxonomySnapshot {
  catalogId: string;
  ean: string | null;
  canonicalIdentityKey: string | null;
  compactDescriptionKey: string | null;
  assinaturaCompacta: string | null;
  aliases: string[];
  storeAliases: string[];
  categoria_macro: CategoriaMacro;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  onde_guardamos_efetivo: OndeGuardamosEfetivo;
  clean_display_name?: string | null;
  commercial_name?: string | null;
  brand?: string | null;
  image_url?: string | null;
  gtin_source?: string | null;
  enrichment_source?: string | null;
  price_basis?: string | null;
  size_text?: string | null;
  manual_override: boolean;
}

export interface UserFieldOverrides {
  hasUserOverride: boolean;
  categoria_macro?: string;
  subcategoria?: string;
  produto_generico?: string;
  product_type_key?: string;
  product_type_label?: string;
  descricao_generica?: string;
  display_name?: string;
  onde_guardamos_efetivo?: string;
  preservedFields: string[];
}

export interface MergedExpandedItemResult {
  changed: boolean;
  previousProductTypeKey: string;
  nextProductTypeKey: string;
  productTypeKeyChanged: boolean;
  preservedUserOverrideFields: string[];
  hasPreservedUserOverride: boolean;
  patch: Record<string, unknown>;
  mergedDoc: ExpandedItemDocRecord;
}

export interface UserPropagationDetail {
  uid: string;
  expanded_items_scanned: number;
  expanded_items_updated: number;
  user_overrides_preserved: number;
  cycles_recalculated: number;
  affected_product_type_keys: string[];
}

export interface CatalogPropagationSummary {
  executed: boolean;
  skipped_dry_run: boolean;
  mode: 'targeted' | 'full';
  catalog_ids_requested: number;
  catalog_docs_loaded: number;
  valid_catalog_docs: number;
  users_scanned: number;
  users_synced: number;
  expanded_items_scanned: number;
  expanded_items_updated: number;
  user_overrides_preserved: number;
  cycles_recalculated: number;
  depara_scanned?: number;
  depara_updated?: number;
  depara_orphans_removed?: number;
  batches_committed: number;
  operations_committed: number;
  affected_product_type_keys: string[];
  users: UserPropagationDetail[];
  warnings: string[];
  duration_ms: number;
}

export interface PropagateCatalogChangesOptions {
  /** Lista de IDs em `global_products_catalog` alterados. Omita para sincronização completa sob demanda. */
  catalogIds?: ReadonlyArray<string>;
  /** Lista opcional de UIDs alvo (quando omitido, sincroniza todos os usuários em `users/{uid}`). */
  uids?: ReadonlyArray<string>;
  /** UIDs a ignorar opcionalmente (útil se o chamador já recalculou um usuário específico). */
  excludeUids?: ReadonlyArray<string>;
  /** NUNCA executa propagação quando `dryRun === true`. */
  dryRun?: boolean;
  /** Limite máximo de documentos de catálogo ao rodar sincronização completa. */
  catalogLimit?: number;
  /** Limite máximo de usuários a percorrer. */
  userLimit?: number;
  /** Limite por WriteBatch (limitado estritamente a 1..500). */
  maxBatchSize?: number;
  /** Data de referência ISO para cálculo de ciclos Motor 3.0. */
  referenceDate?: string;
  /** Store de persistência (padrão: FirestoreCatalogPropagationStore). */
  store?: CatalogPropagationStore;
}

function readNonEmptyString(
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

function readFiniteNumber(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number.parseFloat(val.replace(',', '.'));
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function getNestedRecord(
  obj: Record<string, unknown> | null | undefined,
  key: string,
): Record<string, unknown> | null {
  if (!obj) return null;
  const val = obj[key];
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return null;
}

function coerceIsoDateString(value: unknown, fallbackIso: string): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  if (value && typeof value === 'object' && 'toDate' in value) {
    const fn = (value as { toDate?: unknown }).toDate;
    if (typeof fn === 'function') {
      try {
        return (fn as () => Date)().toISOString();
      } catch {
        // fallback below
      }
    }
  }
  return fallbackIso;
}

function isCleanCanonicalValue(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return false;
  if (containsRetailerBreadcrumb(trimmed) || /[>»]/.test(trimmed)) return false;
  if (isLegacyTaxonomyValue(trimmed, { treatOutrosAsLegacy: true })) return false;
  return true;
}

/**
 * Extrai e valida os 5 níveis canônicos de um documento do `global_products_catalog`.
 * Rejeita registros vazios, legados ou contaminados por breadcrumbs varejistas (`>`),
 * garantindo que o campo `gpc` permaneça estritamente isolado e nunca vaze para usuários.
 */
export function extractValidCatalogTaxonomy(
  doc: CatalogDocRecord,
): CanonicalCatalogTaxonomySnapshot | null {
  const nestedTax = getNestedRecord(doc, 'taxonomy');
  const canonicalDoc = readCanonicalGlobalCatalogDoc(doc, doc.id);

  const rawMacro =
    readNonEmptyString(doc, ['category_macro', 'categoria_macro']) ||
    readNonEmptyString(nestedTax, ['categoria_macro']) ||
    canonicalDoc.category_macro;
  const normalizedMacro = normalizeCategoriaMacro(rawMacro);
  if (!normalizedMacro || !isExactOfficialCategoriaMacro(normalizedMacro)) {
    return null;
  }

  const rawSub =
    readNonEmptyString(doc, ['subcategory', 'subcategoria']) ||
    readNonEmptyString(nestedTax, ['subcategoria']) ||
    canonicalDoc.subcategory;
  const subcategoria = rawSub.replace(/\s*\(legado\)\s*$/i, '').trim();
  if (!isCleanCanonicalValue(subcategoria)) {
    return null;
  }

  const rawGeneric =
    readNonEmptyString(doc, ['produto_generico']) ||
    readNonEmptyString(nestedTax, ['produto_generico']) ||
    canonicalDoc.produto_generico;
  const produtoGenerico = sanitizeCanonicalGenericName(rawGeneric);
  if (!produtoGenerico || !isCleanCanonicalValue(produtoGenerico)) {
    return null;
  }

  const rawKey = (
    readNonEmptyString(doc, ['product_type_key']) ||
    readNonEmptyString(nestedTax, ['product_type_key']) ||
    canonicalDoc.product_type_key
  ).toLowerCase();
  const productTypeKey = isValidCanonicalProductTypeKey(rawKey)
    ? rawKey
    : buildCanonicalProductTypeKey(subcategoria, produtoGenerico);
  if (!isValidCanonicalProductTypeKey(productTypeKey) || !isCleanCanonicalValue(productTypeKey)) {
    return null;
  }

  const rawLabel =
    readNonEmptyString(doc, ['product_type_label']) ||
    readNonEmptyString(nestedTax, ['product_type_label']) ||
    canonicalDoc.product_type_label;
  const productTypeLabel =
    rawLabel && isCleanCanonicalValue(rawLabel)
      ? sanitizeCanonicalGenericName(rawLabel) || produtoGenerico
      : produtoGenerico;

  const rawLocation =
    readNonEmptyString(doc, ['storage_location', 'onde_guardamos_efetivo', 'comodo', 'onde_guardamos']) ||
    readNonEmptyString(nestedTax, ['onde_guardamos_efetivo']) ||
    canonicalDoc.storage_location;
  if (
    !rawLocation ||
    rawLocation.toLowerCase() === 'outro' ||
    rawLocation.toLowerCase() === 'outros' ||
    !isCleanCanonicalValue(rawLocation)
  ) {
    return null;
  }

  const ean =
    canonicalDoc.gtin ??
    extractCanonicalEan(doc.ean) ??
    extractCanonicalEan(doc.gtin) ??
    extractCanonicalEan(doc.barcode) ??
    extractCanonicalEan(doc.id);

  const rawDesc = readNonEmptyString(doc, [
    'clean_display_name',
    'descricao_normalizada',
    'descricao',
    'display_name',
    'bluesoft_description',
    'nome',
    'name',
  ]);
  const explicitCompactKey = readNonEmptyString(doc, ['chave_compacta_descricao']);
  const derivedCompactKey =
    explicitCompactKey ||
    (rawDesc ? ingestReceiptItem({ descricao_raw: rawDesc }).chave_compacta_descricao : '');
  const identity = buildCanonicalIdentitySignature({
    ean,
    gtin: canonicalDoc.gtin ?? doc.gtin,
    barcode: doc.barcode,
    normalizedDescription: rawDesc,
    rawDescription: rawDesc,
  });

  const explicitIdentityKey = readNonEmptyString(doc, ['canonical_identity_key']);
  const explicitAssinatura = readNonEmptyString(doc, ['assinatura_compacta']).toLowerCase();
  const assinaturaCompacta =
    explicitAssinatura ||
    identity.assinaturaCompacta ||
    (rawDesc ? buildAlphanumericCompactSignature(rawDesc) : '') ||
    null;

  const aliasesSet = new Set<string>();
  if (Array.isArray(doc.aliases)) {
    for (const entry of doc.aliases) {
      if (typeof entry === 'string' && entry.trim().length > 0) {
        aliasesSet.add(entry.trim().toLowerCase());
      }
    }
  }
  if (assinaturaCompacta) {
    aliasesSet.add(assinaturaCompacta);
  }
  const rawOriginalDesc = readNonEmptyString(doc, ['descricao_original', 'descricao_raw']);
  if (rawOriginalDesc) {
    const origSig = buildAlphanumericCompactSignature(rawOriginalDesc);
    if (origSig) aliasesSet.add(origSig);
  }

  const storeAliasesSet = new Set<string>();
  if (Array.isArray(doc.store_aliases)) {
    for (const entry of doc.store_aliases) {
      if (typeof entry === 'string' && entry.trim().length > 0) {
        storeAliasesSet.add(entry.trim().toLowerCase());
      }
    }
  }

  const cleanDisplayName = readNonEmptyString(doc, ['clean_display_name', 'nome_limpo']) || null;
  const commercialName = readNonEmptyString(doc, ['commercial_name']) || null;
  const brand = canonicalDoc.brand;
  const imageUrl = canonicalDoc.image_url;
  const gtinSource = readNonEmptyString(doc, ['gtin_source']) || null;
  const enrichmentSource = readNonEmptyString(doc, ['enrichment_source']) || null;
  const priceBasis = readNonEmptyString(doc, ['price_basis']) || null;
  const sizeText =
    canonicalDoc.net_quantity ||
    readNonEmptyString(doc, ['tamanho', 'gramatura', 'peso_liquido', 'volume', 'size', 'size_text']) ||
    null;

  return {
    catalogId: doc.id,
    ean,
    canonicalIdentityKey: explicitIdentityKey || identity.identityKey || null,
    compactDescriptionKey: derivedCompactKey || identity.compactSignature || null,
    assinaturaCompacta,
    aliases: Array.from(aliasesSet),
    storeAliases: Array.from(storeAliasesSet),
    categoria_macro: normalizedMacro,
    subcategoria,
    produto_generico: produtoGenerico,
    product_type_key: productTypeKey,
    product_type_label: productTypeLabel,
    onde_guardamos_efetivo: rawLocation as OndeGuardamosEfetivo,
    ...(cleanDisplayName ? { clean_display_name: cleanDisplayName } : {}),
    ...(commercialName ? { commercial_name: commercialName } : {}),
    ...(brand ? { brand } : {}),
    ...(imageUrl ? { image_url: imageUrl } : {}),
    ...(gtinSource ? { gtin_source: gtinSource } : {}),
    ...(enrichmentSource ? { enrichment_source: enrichmentSource } : {}),
    ...(priceBasis ? { price_basis: priceBasis } : {}),
    ...(sizeText ? { size_text: sizeText } : {}),
    manual_override: doc.manual_override === true,
  };
}

function readItemProductTypeKey(item: ExpandedItemDocRecord): string {
  const nestedTax = getNestedRecord(item, 'taxonomy');
  return (
    readNonEmptyString(item, ['product_type_key']) ||
    readNonEmptyString(nestedTax, ['product_type_key'])
  );
}

function readItemCatalogMatchKeys(item: ExpandedItemDocRecord): {
  catalogId: string | null;
  ean: string | null;
  canonicalIdentityKey: string | null;
  compactDescriptionKey: string | null;
} {
  const nestedTax = getNestedRecord(item, 'taxonomy');
  const nestedSkuEan = getNestedRecord(nestedTax, 'sku_ean');
  const nestedIng = getNestedRecord(item, 'ingestion');

  const catalogId =
    readNonEmptyString(item, ['catalog_id', 'catalogId', 'global_product_id', 'globalProductId']) ||
    null;

  const ean =
    extractCanonicalEan(item.ean) ??
    extractCanonicalEan(item.gtin) ??
    extractCanonicalEan(item.barcode) ??
    extractCanonicalEan(nestedSkuEan?.ean) ??
    extractCanonicalEan(nestedSkuEan?.gtin) ??
    null;

  const explicitIdentityKey = readNonEmptyString(item, ['canonical_identity_key']);
  const explicitCompactKey =
    readNonEmptyString(item, ['chave_compacta_descricao']) ||
    readNonEmptyString(nestedIng, ['chave_compacta_descricao']);

  const rawDesc =
    readNonEmptyString(item, [
      'descricao_normalizada',
      'descricao_normalizada_salva',
      'descricaoOriginal',
      'descricao_raw',
      'descricao',
      'nome',
      'name',
    ]) ||
    readNonEmptyString(nestedIng, [
      'descricao_normalizada_salva',
      'descricao_higienizada',
      'descricao_original',
    ]);

  let derivedCompact = explicitCompactKey;
  if (!derivedCompact && rawDesc) {
    derivedCompact = ingestReceiptItem({ descricao_raw: rawDesc }).chave_compacta_descricao;
  }

  const derivedIdentity =
    explicitIdentityKey ||
    (ean || derivedCompact
      ? buildCanonicalIdentitySignature({
          ean,
          normalizedDescription: rawDesc,
          rawDescription: rawDesc,
        }).identityKey
      : '');

  return {
    catalogId,
    ean,
    canonicalIdentityKey: derivedIdentity || null,
    compactDescriptionKey: derivedCompact || null,
  };
}

function buildCatalogLookupIndexes(catalogSnapshots: ReadonlyArray<CanonicalCatalogTaxonomySnapshot>): {
  byCatalogId: Map<string, CanonicalCatalogTaxonomySnapshot>;
  byEan: Map<string, CanonicalCatalogTaxonomySnapshot>;
  byIdentityKey: Map<string, CanonicalCatalogTaxonomySnapshot>;
  byCompactKey: Map<string, CanonicalCatalogTaxonomySnapshot>;
  byAlias: Map<string, CanonicalCatalogTaxonomySnapshot>;
  byStoreAlias: Map<string, CanonicalCatalogTaxonomySnapshot>;
} {
  const byCatalogId = new Map<string, CanonicalCatalogTaxonomySnapshot>();
  const byEan = new Map<string, CanonicalCatalogTaxonomySnapshot>();
  const byIdentityKey = new Map<string, CanonicalCatalogTaxonomySnapshot>();
  const byCompactKey = new Map<string, CanonicalCatalogTaxonomySnapshot>();
  const byAlias = new Map<string, CanonicalCatalogTaxonomySnapshot>();
  const byStoreAlias = new Map<string, CanonicalCatalogTaxonomySnapshot>();

  for (const snap of catalogSnapshots) {
    byCatalogId.set(snap.catalogId, snap);
    byCatalogId.set(sanitizeFirestoreDocId(snap.catalogId), snap);

    if (snap.ean && !byEan.has(snap.ean)) {
      byEan.set(snap.ean, snap);
    }
    if (snap.canonicalIdentityKey && !byIdentityKey.has(snap.canonicalIdentityKey)) {
      byIdentityKey.set(snap.canonicalIdentityKey, snap);
    }
    if (snap.compactDescriptionKey && !byCompactKey.has(snap.compactDescriptionKey)) {
      byCompactKey.set(snap.compactDescriptionKey, snap);
    }
    if (snap.assinaturaCompacta && !byAlias.has(snap.assinaturaCompacta)) {
      byAlias.set(snap.assinaturaCompacta, snap);
    }
    for (const alias of snap.aliases) {
      if (alias && !byAlias.has(alias)) {
        byAlias.set(alias, snap);
      }
    }
    for (const storeAlias of snap.storeAliases) {
      if (storeAlias && !byStoreAlias.has(storeAlias)) {
        byStoreAlias.set(storeAlias, snap);
      }
    }
  }

  return { byCatalogId, byEan, byIdentityKey, byCompactKey, byAlias, byStoreAlias };
}

function matchExpandedItemToCatalog(
  item: ExpandedItemDocRecord,
  indexes: ReturnType<typeof buildCatalogLookupIndexes>,
): CanonicalCatalogTaxonomySnapshot | null {
  const keys = readItemCatalogMatchKeys(item);

  if (keys.catalogId) {
    const direct =
      indexes.byCatalogId.get(keys.catalogId) ??
      indexes.byCatalogId.get(sanitizeFirestoreDocId(keys.catalogId));
    if (direct) return direct;
  }
  if (keys.ean) {
    const byEan = indexes.byEan.get(keys.ean) ?? indexes.byCatalogId.get(keys.ean);
    if (byEan) return byEan;
  }
  if (keys.canonicalIdentityKey) {
    const byIdentity = indexes.byIdentityKey.get(keys.canonicalIdentityKey);
    if (byIdentity) return byIdentity;
  }
  if (keys.compactDescriptionKey) {
    const byCompact =
      indexes.byCompactKey.get(keys.compactDescriptionKey) ??
      indexes.byCatalogId.get(keys.compactDescriptionKey);
    if (byCompact) return byCompact;
  }
  const rawDesc = readNonEmptyString(item, [
    'descricao_normalizada',
    'descricao_normalizada_salva',
    'descricaoOriginal',
    'descricao_raw',
    'descricao',
    'nome',
  ]);
  const sig =
    readNonEmptyString(item, ['assinatura_compacta']).toLowerCase() ||
    (rawDesc ? buildAlphanumericCompactSignature(rawDesc) : '');
  if (sig) {
    const byAlias = indexes.byAlias.get(sig);
    if (byAlias) return byAlias;
  }
  return null;
}

export interface SupermarketDeparaSyncPlan {
  writes: PropagationBatchWrite[];
  scanned: number;
  updated: number;
  orphansRemoved: number;
}

interface CatalogDeparaEntry {
  docId: string;
  ean: string | null;
  snapshot: CanonicalCatalogTaxonomySnapshot | null;
  aliases: string[];
  storeAliases: string[];
  canonicalIdentityKey: string | null;
  compactDescriptionKey: string | null;
}

function buildRawCatalogDeparaIndexes(catalogDocs: ReadonlyArray<CatalogDocRecord>): {
  byCatalogId: Map<string, CatalogDeparaEntry>;
  byEan: Map<string, CatalogDeparaEntry>;
  byStoreAlias: Map<string, CatalogDeparaEntry>;
  byAlias: Map<string, CatalogDeparaEntry>;
  byIdentityKey: Map<string, CatalogDeparaEntry>;
  byCompactKey: Map<string, CatalogDeparaEntry>;
} {
  const byCatalogId = new Map<string, CatalogDeparaEntry>();
  const byEan = new Map<string, CatalogDeparaEntry>();
  const byStoreAlias = new Map<string, CatalogDeparaEntry>();
  const byAlias = new Map<string, CatalogDeparaEntry>();
  const byIdentityKey = new Map<string, CatalogDeparaEntry>();
  const byCompactKey = new Map<string, CatalogDeparaEntry>();

  for (const doc of catalogDocs) {
    const snapshot = extractValidCatalogTaxonomy(doc);
    const ean =
      snapshot?.ean ??
      validateGs1Gtin(doc.gtin).gtin_valido ??
      validateGs1Gtin(doc.ean).gtin_valido ??
      validateGs1Gtin(doc.barcode).gtin_valido ??
      extractCanonicalEan(doc.gtin) ??
      extractCanonicalEan(doc.ean) ??
      extractCanonicalEan(doc.id);

    const rawDesc = readNonEmptyString(doc, [
      'descricao_normalizada',
      'descricao',
      'display_name',
      'descricao_original',
      'descricao_raw',
      'nome',
      'name',
    ]);
    const rawOriginal = readNonEmptyString(doc, ['descricao_original', 'descricao_raw']);
    const identity = buildCanonicalIdentitySignature({
      ean,
      gtin: doc.gtin,
      barcode: doc.barcode,
      normalizedDescription: rawDesc,
      rawDescription: rawOriginal || rawDesc,
    });

    const aliasSet = new Set<string>(snapshot?.aliases ?? []);
    if (Array.isArray(doc.aliases)) {
      for (const a of doc.aliases) {
        if (typeof a === 'string' && a.trim().length > 0) {
          aliasSet.add(a.trim().toLowerCase());
        }
      }
    }
    const explicitAssinatura = readNonEmptyString(doc, ['assinatura_compacta']).toLowerCase();
    if (explicitAssinatura) aliasSet.add(explicitAssinatura);
    if (identity.assinaturaCompacta) aliasSet.add(identity.assinaturaCompacta);
    if (rawDesc) {
      const s = buildAlphanumericCompactSignature(rawDesc);
      if (s) aliasSet.add(s);
    }
    if (rawOriginal) {
      const s = buildAlphanumericCompactSignature(rawOriginal);
      if (s) aliasSet.add(s);
    }

    const storeAliasSet = new Set<string>(snapshot?.storeAliases ?? []);
    if (Array.isArray(doc.store_aliases)) {
      for (const sa of doc.store_aliases) {
        if (typeof sa === 'string' && sa.trim().length > 0) {
          storeAliasSet.add(sa.trim().toLowerCase());
        }
      }
    }

    const entry: CatalogDeparaEntry = {
      docId: doc.id,
      ean,
      snapshot,
      aliases: Array.from(aliasSet),
      storeAliases: Array.from(storeAliasSet),
      canonicalIdentityKey:
        snapshot?.canonicalIdentityKey ??
        (readNonEmptyString(doc, ['canonical_identity_key']) || identity.identityKey || null),
      compactDescriptionKey:
        snapshot?.compactDescriptionKey ??
        (readNonEmptyString(doc, ['chave_compacta_descricao']) || identity.compactSignature || null),
    };

    const preferEntry = (map: Map<string, CatalogDeparaEntry>, key: string | null): void => {
      if (!key) return;
      const existing = map.get(key);
      if (!existing || (!existing.snapshot && entry.snapshot)) {
        map.set(key, entry);
      }
    };

    preferEntry(byCatalogId, doc.id);
    preferEntry(byCatalogId, sanitizeFirestoreDocId(doc.id));
    preferEntry(byEan, ean);
    preferEntry(byIdentityKey, entry.canonicalIdentityKey);
    preferEntry(byCompactKey, entry.compactDescriptionKey);
    for (const a of entry.aliases) {
      preferEntry(byAlias, a);
    }
    for (const sa of entry.storeAliases) {
      preferEntry(byStoreAlias, sa);
    }
  }

  return { byCatalogId, byEan, byStoreAlias, byAlias, byIdentityKey, byCompactKey };
}

function readDeparaSupermarketRaw(doc: SupermarketDeparaDocRecord): string {
  const explicit = readNonEmptyString(doc, [
    'supermercado',
    'rede',
    'mercado',
    'store_name',
    'estabelecimento',
    'market',
    'supermarket',
    'store',
  ]);
  if (explicit) return explicit;
  const idx = doc.id.indexOf('__');
  if (idx > 0) {
    return doc.id.slice(0, idx).replace(/_/g, ' ');
  }
  return '';
}

function readDeparaDescriptionRaw(doc: SupermarketDeparaDocRecord): string {
  const explicit = readNonEmptyString(doc, [
    'descricao_cupom',
    'descricao_raw',
    'descricao_original',
    'descricao_loja',
    'descricao_normalizada',
    'descricao',
    'produto_loja',
    'nome_loja',
    'nome',
    'name',
    'description',
  ]);
  if (explicit) return explicit;
  const idx = doc.id.indexOf('__');
  if (idx >= 0 && idx + 2 < doc.id.length) {
    return doc.id.slice(idx + 2);
  }
  return doc.id;
}

/**
 * Planeja a sincronização, normalização de nomes de rede, preenchimento dos 5 níveis canônicos,
 * consolidação sob chave determinística `{rede_slug}__{assinatura_compacta}` e remoção de
 * duplicatas/órfãos sem `catalog_id` na coleção `supermarket_depara`.
 */
export function planSupermarketDeparaSync(params: {
  deparaDocs: ReadonlyArray<SupermarketDeparaDocRecord>;
  catalogDocs: ReadonlyArray<CatalogDocRecord>;
  mode: 'targeted' | 'full';
  nowIso: string;
}): SupermarketDeparaSyncPlan {
  const { deparaDocs, catalogDocs, mode, nowIso } = params;
  if (deparaDocs.length === 0) {
    return { writes: [], scanned: 0, updated: 0, orphansRemoved: 0 };
  }

  const catalogIndexes = buildRawCatalogDeparaIndexes(catalogDocs);

  interface AnalyzedDepara {
    doc: SupermarketDeparaDocRecord;
    rawSupermercado: string;
    normalizedRede: string;
    redeSlug: string;
    rawDescription: string;
    assinaturaCompacta: string;
    canonicalDocId: string;
    existingCatalogId: string | null;
    existingGtin: string | null;
    codigoInternoLoja: string | null;
    matchedCatalog: CatalogDeparaEntry | null;
  }

  const analyzedList: AnalyzedDepara[] = [];
  for (const doc of deparaDocs) {
    const rawSupermercado = readDeparaSupermarketRaw(doc);
    const normalizedRede = normalizarSupermercado(rawSupermercado) || 'Mercado';
    const redeSlug = slugifySupermercadoRede(normalizedRede);
    const rawDescription = readDeparaDescriptionRaw(doc);
    const assinaturaCompacta =
      buildAlphanumericCompactSignature(rawDescription) ||
      readNonEmptyString(doc, ['assinatura_compacta']).toLowerCase() ||
      'item';
    const canonicalDocId = buildSupermarketDeparaDocId(normalizedRede, rawDescription || assinaturaCompacta);

    const existingCatalogId =
      readNonEmptyString(doc, ['catalog_id', 'catalogId', 'global_product_id', 'globalProductId']) ||
      null;
    const existingGtin =
      validateGs1Gtin(doc.gtin).gtin_valido ??
      validateGs1Gtin(doc.ean).gtin_valido ??
      validateGs1Gtin(doc.barcode).gtin_valido ??
      extractCanonicalEan(doc.gtin) ??
      extractCanonicalEan(doc.ean) ??
      extractCanonicalEan(doc.barcode) ??
      null;

    const codigoInternoLoja =
      readNonEmptyString(doc, [
        'codigo_interno_loja',
        'codigo_interno',
        'codigo_produto',
        'sku_loja',
        'store_sku',
      ]) || null;

    const explicitStoreAlias = readNonEmptyString(doc, ['store_alias']).toLowerCase();
    const derivedStoreAlias = codigoInternoLoja
      ? `${redeSlug}:${codigoInternoLoja.toLowerCase()}`
      : '';
    const altStoreAlias = codigoInternoLoja
      ? `${normalizedRede.toLowerCase()}:${codigoInternoLoja.toLowerCase()}`
      : '';

    const normalizedDesc = readNonEmptyString(doc, ['descricao_normalizada', 'descricao']);
    const normalizedSig = normalizedDesc ? buildAlphanumericCompactSignature(normalizedDesc) : '';
    const explicitCompactKey = readNonEmptyString(doc, ['chave_compacta_descricao']);
    const derivedCompactKey = rawDescription
      ? ingestReceiptItem({ descricao_raw: rawDescription }).chave_compacta_descricao
      : '';
    const identityKey =
      readNonEmptyString(doc, ['canonical_identity_key']) ||
      buildCanonicalIdentitySignature({
        ean: existingGtin,
        normalizedDescription: normalizedDesc || rawDescription,
        rawDescription,
      }).identityKey;

    const matchedCatalog =
      (existingCatalogId
        ? catalogIndexes.byCatalogId.get(existingCatalogId) ??
          catalogIndexes.byCatalogId.get(sanitizeFirestoreDocId(existingCatalogId))
        : undefined) ??
      (existingGtin
        ? catalogIndexes.byEan.get(existingGtin) ?? catalogIndexes.byCatalogId.get(existingGtin)
        : undefined) ??
      (explicitStoreAlias ? catalogIndexes.byStoreAlias.get(explicitStoreAlias) : undefined) ??
      (derivedStoreAlias ? catalogIndexes.byStoreAlias.get(derivedStoreAlias) : undefined) ??
      (altStoreAlias ? catalogIndexes.byStoreAlias.get(altStoreAlias) : undefined) ??
      catalogIndexes.byAlias.get(assinaturaCompacta) ??
      (normalizedSig ? catalogIndexes.byAlias.get(normalizedSig) : undefined) ??
      (identityKey ? catalogIndexes.byIdentityKey.get(identityKey) : undefined) ??
      (explicitCompactKey ? catalogIndexes.byCompactKey.get(explicitCompactKey) : undefined) ??
      (derivedCompactKey ? catalogIndexes.byCompactKey.get(derivedCompactKey) : undefined) ??
      null;

    analyzedList.push({
      doc,
      rawSupermercado,
      normalizedRede,
      redeSlug,
      rawDescription,
      assinaturaCompacta,
      canonicalDocId,
      existingCatalogId,
      existingGtin,
      codigoInternoLoja,
      matchedCatalog,
    });
  }

  // Agrupa todos os registros pela chave determinística `{rede_slug}__{assinatura_compacta}`
  const groups = new Map<string, AnalyzedDepara[]>();
  for (const item of analyzedList) {
    const bucket = groups.get(item.canonicalDocId) ?? [];
    bucket.push(item);
    groups.set(item.canonicalDocId, bucket);
  }

  // Rastreia registros já vinculados a um `catalog_id` por rede+gtin e rede+catalog_id
  // para identificar e remover eventuais órfãos sem `catalog_id` com outro ID.
  const linkedByRedeGtin = new Map<string, string>(); // `${redeSlug}::${gtin}` -> canonicalDocId
  for (const [canonicalDocId, members] of groups.entries()) {
    const hasLink = members.some((m) => Boolean(m.matchedCatalog?.docId || m.existingCatalogId));
    if (!hasLink) continue;
    for (const m of members) {
      const gtin = m.matchedCatalog?.ean ?? m.existingGtin;
      if (gtin) {
        const key = `${m.redeSlug}::${gtin}`;
        if (!linkedByRedeGtin.has(key)) {
          linkedByRedeGtin.set(key, canonicalDocId);
        }
      }
    }
  }

  const writes: PropagationBatchWrite[] = [];
  let updated = 0;
  let orphansRemoved = 0;

  for (const [canonicalDocId, members] of groups.entries()) {
    const matchedMember =
      members.find((m) => Boolean(m.matchedCatalog?.snapshot)) ??
      members.find((m) => Boolean(m.matchedCatalog)) ??
      null;

    if (mode === 'targeted' && !matchedMember) {
      continue;
    }

    // Verifica se o grupo inteiro é um órfão sem `catalog_id` cujo equivalente já vinculado existe na mesma rede (mesmo GTIN)
    const anyCatalogId =
      matchedMember?.matchedCatalog?.docId ??
      members.find((m) => m.existingCatalogId)?.existingCatalogId ??
      null;
    const groupGtin =
      matchedMember?.matchedCatalog?.ean ??
      members.find((m) => m.existingGtin)?.existingGtin ??
      null;
    const redeSlug = members[0]!.redeSlug;

    if (!anyCatalogId && groupGtin) {
      const linkedSiblingDocId = linkedByRedeGtin.get(`${redeSlug}::${groupGtin}`);
      if (linkedSiblingDocId && linkedSiblingDocId !== canonicalDocId) {
        for (const orphan of members) {
          writes.push({
            collectionPath: 'supermarket_depara',
            docId: orphan.doc.id,
            data: {},
            merge: true,
            operation: 'delete',
          });
          orphansRemoved += 1;
        }
        continue;
      }
    }

    // Escolhe o documento base preferindo quem já tem o canonicalDocId ou mais metadados
    const canonicalExisting = members.find((m) => m.doc.id === canonicalDocId) ?? null;
    const primary =
      canonicalExisting ??
      matchedMember ??
      members.find((m) => Boolean(m.existingCatalogId)) ??
      members[0]!;

    const normalizedRede = primary.normalizedRede;
    const bestDescription =
      members.find((m) => readNonEmptyString(m.doc, ['descricao_cupom', 'descricao_raw', 'descricao_original']))
        ?.rawDescription ?? primary.rawDescription;
    const bestCodigoInterno =
      members.find((m) => m.codigoInternoLoja)?.codigoInternoLoja ?? null;
    const bestMarca =
      members
        .map((m) => readNonEmptyString(m.doc, ['marca', 'brand']))
        .find((v) => v.length > 0) ?? null;
    const bestTamanho =
      members
        .map((m) => readNonEmptyString(m.doc, ['tamanho', 'size', 'gramatura']))
        .find((v) => v.length > 0) ?? null;

    const snap = matchedMember?.matchedCatalog?.snapshot ?? null;

    // Monta payload limpo preservando campos auxiliares não-conflitantes do doc primário (sem vazar `gpc`)
    const mergedPayload: Record<string, unknown> = {
      supermercado: normalizedRede,
      rede: normalizedRede,
      rede_slug: redeSlug,
      assinatura_compacta: primary.assinaturaCompacta,
      descricao_cupom: bestDescription,
      descricao:
        readNonEmptyString(primary.doc, ['descricao']) || bestDescription,
      updated_at: nowIso,
    };

    if (anyCatalogId) {
      mergedPayload.catalog_id = anyCatalogId;
    }
    if (groupGtin) {
      mergedPayload.gtin = groupGtin;
      mergedPayload.ean = groupGtin;
    }
    if (bestCodigoInterno) {
      mergedPayload.codigo_interno_loja = bestCodigoInterno;
      mergedPayload.store_alias = `${redeSlug}:${bestCodigoInterno.toLowerCase()}`;
    }
    if (bestMarca) {
      mergedPayload.marca = bestMarca;
    }
    if (bestTamanho) {
      mergedPayload.tamanho = bestTamanho;
    }

    if (snap) {
      mergedPayload.categoria_macro = snap.categoria_macro;
      mergedPayload.subcategoria = snap.subcategoria;
      mergedPayload.produto_generico = snap.produto_generico;
      mergedPayload.product_type_key = snap.product_type_key;
      mergedPayload.product_type_label = snap.product_type_label;
      mergedPayload.onde_guardamos_efetivo = snap.onde_guardamos_efetivo;
      mergedPayload.comodo = snap.onde_guardamos_efetivo;
      mergedPayload.catalog_synced_at = nowIso;
    }

    // Verifica se há mudança efetiva em relação ao documento existente em `canonicalDocId`
    const existingDoc = canonicalExisting?.doc ?? null;
    const needsUpsert =
      !existingDoc ||
      members.length > 1 ||
      existingDoc.supermercado !== mergedPayload.supermercado ||
      existingDoc.rede !== mergedPayload.rede ||
      existingDoc.rede_slug !== mergedPayload.rede_slug ||
      existingDoc.assinatura_compacta !== mergedPayload.assinatura_compacta ||
      (anyCatalogId !== null && existingDoc.catalog_id !== anyCatalogId) ||
      (groupGtin !== null && (existingDoc.gtin !== groupGtin || existingDoc.ean !== groupGtin)) ||
      (snap !== null &&
        (existingDoc.categoria_macro !== snap.categoria_macro ||
          existingDoc.subcategoria !== snap.subcategoria ||
          existingDoc.produto_generico !== snap.produto_generico ||
          existingDoc.product_type_key !== snap.product_type_key ||
          existingDoc.product_type_label !== snap.product_type_label ||
          existingDoc.onde_guardamos_efetivo !== snap.onde_guardamos_efetivo ||
          existingDoc.comodo !== snap.onde_guardamos_efetivo));

    if (needsUpsert) {
      writes.push({
        collectionPath: 'supermarket_depara',
        docId: canonicalDocId,
        data: mergedPayload,
        merge: true,
        operation: 'set',
      });
      updated += 1;
    }

    // Remove documentos legados/duplicados (incluindo órfãos sem catalog_id) que colapsaram no canonicalDocId
    for (const member of members) {
      if (member.doc.id !== canonicalDocId) {
        writes.push({
          collectionPath: 'supermarket_depara',
          docId: member.doc.id,
          data: {},
          merge: true,
          operation: 'delete',
        });
        orphansRemoved += 1;
      }
    }
  }

  return {
    writes,
    scanned: deparaDocs.length,
    updated,
    orphansRemoved,
  };
}

function isPreferenceCustomizedByUser(pref: UserPreferenceDocRecord): boolean {
  if (
    pref.user_override === true ||
    pref.manual_override === true ||
    pref.custom_override === true ||
    pref.edited_by_user === true
  ) {
    return true;
  }
  const source = readNonEmptyString(pref, ['override_source', 'source', 'updated_by']).toLowerCase();
  if (source === 'user' || source === 'user_override' || source === 'manual_override') {
    return true;
  }
  if (getNestedRecord(pref, 'user_overrides') || getNestedRecord(pref, 'manual_override_data')) {
    return true;
  }
  const customKeys = [
    'custom_categoria_macro',
    'custom_subcategoria',
    'custom_produto_generico',
    'custom_product_type_key',
    'custom_product_type_label',
    'custom_display_name',
    'descricao_generica_customizada',
    'custom_onde_guardamos_efetivo',
    'custom_comodo',
  ];
  return customKeys.some((k) => readNonEmptyString(pref, [k]).length > 0);
}

function extractExplicitOverrideFieldSet(record: Record<string, unknown>): Set<string> | null {
  const fields = record.user_override_fields ?? record.override_fields ?? record.custom_fields;
  if (!Array.isArray(fields) || fields.length === 0) {
    return null;
  }
  const set = new Set<string>();
  for (const entry of fields) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      set.add(entry.trim());
    }
  }
  return set.size > 0 ? set : null;
}

/**
 * Extrai estritamente os campos personalizados pelo usuário a partir de:
 * 1. Documento(s) correspondente(s) em `users/{uid}/preferencias_itens`
 * 2. Eventuais flags `user_override: true` / `manual_override: true` no próprio item em `itens_expandidos`
 *
 * Permite merge campo a campo: se o usuário personalizou apenas o cômodo ou o nome genérico,
 * apenas esses campos vencem e os demais continuam recebendo a atualização canônica do catálogo global.
 */
export function resolveUserFieldOverrides(params: {
  item: ExpandedItemDocRecord;
  matchingPreferences: ReadonlyArray<UserPreferenceDocRecord>;
}): UserFieldOverrides {
  const { item, matchingPreferences } = params;
  const overrides: UserFieldOverrides = {
    hasUserOverride: false,
    preservedFields: [],
  };

  const applyField = (
    field:
      | 'categoria_macro'
      | 'subcategoria'
      | 'produto_generico'
      | 'product_type_key'
      | 'product_type_label'
      | 'descricao_generica'
      | 'display_name'
      | 'onde_guardamos_efetivo',
    value: string,
  ): void => {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (overrides[field] === undefined) {
      overrides[field] = trimmed;
      overrides.hasUserOverride = true;
      if (!overrides.preservedFields.includes(field)) {
        overrides.preservedFields.push(field);
      }
    }
  };

  // 1. Override direto no próprio documento de `users/{uid}/itens_expandidos`
  //    (mais específico que uma preferência genérica de catálogo quando o usuário travou este item)
  const itemUserOverrides = getNestedRecord(item, 'user_overrides');
  const itemManualData = getNestedRecord(item, 'manual_override_data');
  const itemNestedTax = getNestedRecord(item, 'taxonomy');
  const itemFieldList = extractExplicitOverrideFieldSet(item);
  const itemHasFlag = item.user_override === true || item.manual_override === true;

  if (itemHasFlag || itemUserOverrides || itemManualData || itemFieldList) {
    const allowItemField = (aliases: ReadonlyArray<string>): boolean => {
      if (itemFieldList) {
        return aliases.some((a) => itemFieldList.has(a));
      }
      if (itemUserOverrides) {
        return false;
      }
      return itemHasFlag;
    };

    const itemMacro =
      readNonEmptyString(itemUserOverrides, ['categoria_macro']) ||
      readNonEmptyString(itemManualData, ['categoria_macro']) ||
      (allowItemField(['categoria_macro'])
        ? readNonEmptyString(item, ['categoria_macro']) ||
          readNonEmptyString(itemNestedTax, ['categoria_macro'])
        : '');
    if (itemMacro) applyField('categoria_macro', itemMacro);

    const itemSub =
      readNonEmptyString(itemUserOverrides, ['subcategoria']) ||
      readNonEmptyString(itemManualData, ['subcategoria']) ||
      (allowItemField(['subcategoria'])
        ? readNonEmptyString(item, ['subcategoria']) ||
          readNonEmptyString(itemNestedTax, ['subcategoria'])
        : '');
    if (itemSub) applyField('subcategoria', itemSub);

    const itemGen =
      readNonEmptyString(itemUserOverrides, ['produto_generico']) ||
      readNonEmptyString(itemManualData, ['produto_generico']) ||
      (allowItemField(['produto_generico'])
        ? readNonEmptyString(item, ['produto_generico']) ||
          readNonEmptyString(itemNestedTax, ['produto_generico'])
        : '');
    if (itemGen) applyField('produto_generico', itemGen);

    const itemKey =
      readNonEmptyString(itemUserOverrides, ['product_type_key']) ||
      readNonEmptyString(itemManualData, ['product_type_key']) ||
      (allowItemField(['product_type_key'])
        ? readNonEmptyString(item, ['product_type_key']) ||
          readNonEmptyString(itemNestedTax, ['product_type_key'])
        : '');
    if (itemKey) applyField('product_type_key', itemKey);

    const itemLabel =
      readNonEmptyString(itemUserOverrides, [
        'product_type_label',
        'descricao_generica',
        'display_name',
      ]) ||
      readNonEmptyString(itemManualData, ['product_type_label', 'display_name']) ||
      (allowItemField(['product_type_label', 'descricao_generica', 'display_name'])
        ? readNonEmptyString(item, ['product_type_label', 'descricao_generica', 'display_name']) ||
          readNonEmptyString(itemNestedTax, ['product_type_label'])
        : '');
    if (itemLabel) applyField('product_type_label', itemLabel);

    const itemDescGen =
      readNonEmptyString(itemUserOverrides, [
        'descricao_generica',
        'descricao_generica_customizada',
        'display_name',
      ]) ||
      readNonEmptyString(item, ['descricao_generica_customizada']) ||
      (allowItemField(['descricao_generica', 'descricao_generica_customizada', 'display_name'])
        ? readNonEmptyString(item, ['descricao_generica', 'display_name'])
        : '');
    if (itemDescGen) {
      applyField('descricao_generica', itemDescGen);
      applyField('display_name', itemDescGen);
    }

    const itemLoc =
      readNonEmptyString(itemUserOverrides, [
        'onde_guardamos_efetivo',
        'comodo',
        'onde_guardamos',
      ]) ||
      readNonEmptyString(itemManualData, ['onde_guardamos_efetivo', 'comodo']) ||
      (allowItemField(['onde_guardamos_efetivo', 'comodo', 'onde_guardamos'])
        ? readNonEmptyString(item, ['onde_guardamos_efetivo', 'comodo', 'onde_guardamos']) ||
          readNonEmptyString(itemNestedTax, ['onde_guardamos_efetivo'])
        : '');
    if (itemLoc) applyField('onde_guardamos_efetivo', itemLoc);
  }

  // 2. Preferências explícitas em `users/{uid}/preferencias_itens` (vence sempre sobre catálogo global)
  for (const pref of matchingPreferences) {
    if (!isPreferenceCustomizedByUser(pref)) {
      continue;
    }

    const nestedUserOverrides = getNestedRecord(pref, 'user_overrides');
    const nestedManualData = getNestedRecord(pref, 'manual_override_data');
    const explicitFieldList = extractExplicitOverrideFieldSet(pref);
    const hasGranularSpec = Boolean(nestedUserOverrides || explicitFieldList);

    const allowTopLevel = (fieldAliases: ReadonlyArray<string>): boolean => {
      if (explicitFieldList) {
        return fieldAliases.some((alias) => explicitFieldList.has(alias));
      }
      if (nestedUserOverrides) {
        return false;
      }
      return pref.user_override === true || pref.manual_override === true;
    };

    const macro =
      readNonEmptyString(nestedUserOverrides, ['categoria_macro']) ||
      readNonEmptyString(pref, ['custom_categoria_macro']) ||
      readNonEmptyString(nestedManualData, ['categoria_macro']) ||
      (allowTopLevel(['categoria_macro']) ? readNonEmptyString(pref, ['categoria_macro']) : '');
    if (macro) applyField('categoria_macro', macro);

    const sub =
      readNonEmptyString(nestedUserOverrides, ['subcategoria']) ||
      readNonEmptyString(pref, ['custom_subcategoria']) ||
      readNonEmptyString(nestedManualData, ['subcategoria']) ||
      (allowTopLevel(['subcategoria']) ? readNonEmptyString(pref, ['subcategoria']) : '');
    if (sub) applyField('subcategoria', sub);

    const generic =
      readNonEmptyString(nestedUserOverrides, ['produto_generico']) ||
      readNonEmptyString(pref, ['custom_produto_generico']) ||
      readNonEmptyString(nestedManualData, ['produto_generico']) ||
      (allowTopLevel(['produto_generico']) ? readNonEmptyString(pref, ['produto_generico']) : '');
    if (generic) applyField('produto_generico', generic);

    // `product_type_key` é a chave primária do doc em `preferencias_itens`;
    // só bloqueia atualização do catálogo se o usuário explicitamente customizou a chave.
    const typeKey =
      readNonEmptyString(nestedUserOverrides, ['product_type_key']) ||
      readNonEmptyString(pref, ['custom_product_type_key']) ||
      readNonEmptyString(nestedManualData, ['product_type_key']) ||
      (explicitFieldList && explicitFieldList.has('product_type_key')
        ? readNonEmptyString(pref, ['product_type_key'])
        : '');
    if (typeKey) applyField('product_type_key', typeKey);

    const typeLabel =
      readNonEmptyString(nestedUserOverrides, ['product_type_label', 'display_name']) ||
      readNonEmptyString(pref, [
        'custom_product_type_label',
        'custom_display_name',
        'descricao_generica_customizada',
      ]) ||
      readNonEmptyString(nestedManualData, ['product_type_label', 'display_name']) ||
      (allowTopLevel(['product_type_label', 'display_name', 'descricao_generica'])
        ? readNonEmptyString(pref, ['product_type_label', 'display_name', 'descricao_generica'])
        : '');
    if (typeLabel) applyField('product_type_label', typeLabel);

    const customGenericDesc =
      readNonEmptyString(nestedUserOverrides, [
        'descricao_generica',
        'descricao_generica_customizada',
        'display_name',
      ]) ||
      readNonEmptyString(pref, [
        'descricao_generica_customizada',
        'custom_display_name',
      ]) ||
      (allowTopLevel(['descricao_generica', 'descricao_generica_customizada', 'display_name'])
        ? readNonEmptyString(pref, ['descricao_generica', 'display_name'])
        : '');
    if (customGenericDesc) {
      applyField('descricao_generica', customGenericDesc);
      applyField('display_name', customGenericDesc);
    }

    const location =
      readNonEmptyString(nestedUserOverrides, [
        'onde_guardamos_efetivo',
        'comodo',
        'onde_guardamos',
      ]) ||
      readNonEmptyString(pref, ['custom_onde_guardamos_efetivo', 'custom_comodo']) ||
      readNonEmptyString(nestedManualData, ['onde_guardamos_efetivo', 'comodo']) ||
      (allowTopLevel(['onde_guardamos_efetivo', 'comodo', 'onde_guardamos'])
        ? readNonEmptyString(pref, ['onde_guardamos_efetivo', 'comodo', 'onde_guardamos'])
        : '');
    if (location) applyField('onde_guardamos_efetivo', location);

    // Se a preferência sinalizou explicitamente customização mas sem campos mapeados acima,
    // ainda preserva flag de override se houver spec granular vazia
    if (!hasGranularSpec && pref.user_override === true && !overrides.hasUserOverride) {
      overrides.hasUserOverride = true;
    }
  }

  return overrides;
}

function findMatchingUserPreferences(
  item: ExpandedItemDocRecord,
  catalog: CanonicalCatalogTaxonomySnapshot,
  preferences: ReadonlyArray<UserPreferenceDocRecord>,
): UserPreferenceDocRecord[] {
  const itemKeys = readItemCatalogMatchKeys(item);
  const currentTypeKey = readItemProductTypeKey(item);
  const sanitizedCurrentKey = currentTypeKey ? sanitizeFirestoreDocId(currentTypeKey) : '';
  const sanitizedCatalogKey = sanitizeFirestoreDocId(catalog.product_type_key);

  const matched: UserPreferenceDocRecord[] = [];
  const seenIds = new Set<string>();

  for (const pref of preferences) {
    if (seenIds.has(pref.id)) continue;

    const prefTypeKey = readNonEmptyString(pref, ['product_type_key']);
    const prefCatalogId = readNonEmptyString(pref, ['catalog_id', 'catalogId', 'global_product_id']);
    const prefItemId = readNonEmptyString(pref, ['item_id', 'itemId', 'expanded_item_id']);
    const prefEan = extractCanonicalEan(pref.ean) ?? extractCanonicalEan(pref.gtin);
    const aliasKeys = Array.isArray(pref.alias_keys)
      ? pref.alias_keys.filter((k): k is string => typeof k === 'string')
      : [];

    const matches =
      (prefItemId && prefItemId === item.id) ||
      (prefCatalogId && (prefCatalogId === catalog.catalogId || prefCatalogId === itemKeys.catalogId)) ||
      (prefEan && (prefEan === catalog.ean || prefEan === itemKeys.ean)) ||
      (currentTypeKey &&
        (prefTypeKey === currentTypeKey ||
          pref.id === currentTypeKey ||
          pref.id === sanitizedCurrentKey ||
          aliasKeys.includes(currentTypeKey))) ||
      prefTypeKey === catalog.product_type_key ||
      pref.id === catalog.product_type_key ||
      pref.id === sanitizedCatalogKey ||
      aliasKeys.includes(catalog.product_type_key);

    if (matches) {
      seenIds.add(pref.id);
      matched.push(pref);
    }
  }

  return matched;
}

/**
 * Executa o merge campo a campo de um item em `users/{uid}/itens_expandidos`
 * seguindo rigorosamente a hierarquia de precedência:
 * 1. Preferência do usuário (`preferencias_itens` / `user_override: true`) — vence sempre
 * 2. Catálogo Global (`global_products_catalog`) — fonte padrão
 *
 * Mantém o campo `gpc` completamente isolado (jamais modificado ou copiado para taxonomia).
 */
export function mergeExpandedItemWithPrecedence(params: {
  item: ExpandedItemDocRecord;
  catalog: CanonicalCatalogTaxonomySnapshot;
  matchingPreferences: ReadonlyArray<UserPreferenceDocRecord>;
  nowIso: string;
}): MergedExpandedItemResult {
  const { item, catalog, matchingPreferences, nowIso } = params;
  const nestedTax = getNestedRecord(item, 'taxonomy');
  const overrides = resolveUserFieldOverrides({ item, matchingPreferences });

  const previousMacro =
    readNonEmptyString(item, ['categoria_macro']) ||
    readNonEmptyString(nestedTax, ['categoria_macro']);
  const previousSub =
    readNonEmptyString(item, ['subcategoria']) ||
    readNonEmptyString(nestedTax, ['subcategoria']);
  const previousGeneric =
    readNonEmptyString(item, ['produto_generico']) ||
    readNonEmptyString(nestedTax, ['produto_generico']);
  const previousKey = readItemProductTypeKey(item);
  const previousLabel =
    readNonEmptyString(item, ['product_type_label']) ||
    readNonEmptyString(nestedTax, ['product_type_label']);
  const previousLocation =
    readNonEmptyString(item, ['onde_guardamos_efetivo', 'comodo', 'onde_guardamos']) ||
    readNonEmptyString(nestedTax, ['onde_guardamos_efetivo']);

  const nextMacro = overrides.categoria_macro ?? catalog.categoria_macro;
  const nextSub = overrides.subcategoria ?? catalog.subcategoria;
  const nextGeneric = overrides.produto_generico ?? catalog.produto_generico;
  const nextKey = overrides.product_type_key ?? catalog.product_type_key;
  const nextLabel =
    overrides.product_type_label ??
    overrides.descricao_generica ??
    overrides.display_name ??
    catalog.product_type_label;
  const nextLocation = overrides.onde_guardamos_efetivo ?? catalog.onde_guardamos_efetivo;

  const previousCleanDisplayName = readNonEmptyString(item, ['clean_display_name']);
  const nextCleanDisplayName = catalog.clean_display_name?.trim() || previousCleanDisplayName;
  const previousCommercialName = readNonEmptyString(item, ['commercial_name']);
  const nextCommercialName = catalog.commercial_name?.trim() || previousCommercialName;
  const previousBrand = readNonEmptyString(item, ['brand', 'marca']);
  const nextBrand = catalog.brand?.trim() || previousBrand;
  const previousImageUrl = readNonEmptyString(item, ['image_url', 'foto_url', 'imageUrl', 'fotoUrl']);
  const nextImageUrl = catalog.image_url?.trim() || previousImageUrl;
  const previousEan = readNonEmptyString(item, ['gtin', 'ean']);
  const nextEan = catalog.ean?.trim() || previousEan;
  const previousPriceBasis = readNonEmptyString(item, ['price_basis']);
  const nextPriceBasis = catalog.price_basis?.trim() || previousPriceBasis;
  const previousCatalogId = readNonEmptyString(item, ['catalog_id', 'catalogId']);
  const previousDisplayName = readNonEmptyString(item, ['display_name']);

  const isWeighableCatalog =
    (nextPriceBasis || readNonEmptyString(item, ['price_basis'])).toUpperCase() ===
      'PER_WEIGHT' ||
    readNonEmptyString(item, ['unidade_efetiva', 'unidade_fiscal', 'unit']).toUpperCase() === 'KG';
  const derivedDisplayName = isWeighableCatalog
    ? nextCleanDisplayName || ''
    : nextCommercialName || nextCleanDisplayName || '';
  const effectiveDisplayName = overrides.display_name || derivedDisplayName || previousDisplayName;

  const hasChanged =
    previousMacro !== nextMacro ||
    previousSub !== nextSub ||
    previousGeneric !== nextGeneric ||
    previousKey !== nextKey ||
    previousLabel !== nextLabel ||
    previousLocation !== nextLocation ||
    previousCatalogId !== catalog.catalogId ||
    Boolean(catalog.clean_display_name && previousCleanDisplayName !== nextCleanDisplayName) ||
    Boolean(catalog.commercial_name && previousCommercialName !== nextCommercialName) ||
    Boolean(catalog.brand && previousBrand !== nextBrand) ||
    Boolean(catalog.image_url && previousImageUrl !== nextImageUrl) ||
    Boolean(catalog.ean && previousEan !== nextEan) ||
    Boolean(catalog.price_basis && previousPriceBasis !== nextPriceBasis) ||
    Boolean(!overrides.display_name && derivedDisplayName && previousDisplayName !== effectiveDisplayName);

  const productTypeKeyChanged = previousKey !== nextKey;

  if (!hasChanged) {
    return {
      changed: false,
      previousProductTypeKey: previousKey,
      nextProductTypeKey: nextKey,
      productTypeKeyChanged: false,
      preservedUserOverrideFields: overrides.preservedFields,
      hasPreservedUserOverride: overrides.hasUserOverride && overrides.preservedFields.length > 0,
      patch: {},
      mergedDoc: item,
    };
  }

  const patch: Record<string, unknown> = {
    categoria_macro: nextMacro,
    subcategoria: nextSub,
    produto_generico: nextGeneric,
    product_type_key: nextKey,
    product_type_label: nextLabel,
    onde_guardamos_efetivo: nextLocation,
    comodo: nextLocation,
    ...(nextCleanDisplayName ? { clean_display_name: nextCleanDisplayName } : {}),
    ...(nextCommercialName ? { commercial_name: nextCommercialName } : {}),
    ...(nextBrand ? { brand: nextBrand, marca: nextBrand } : {}),
    ...(nextImageUrl ? { image_url: nextImageUrl, foto_url: nextImageUrl } : {}),
    ...(nextEan ? { ean: nextEan, gtin: nextEan } : {}),
    ...(catalog.gtin_source ? { gtin_source: catalog.gtin_source } : {}),
    ...(nextPriceBasis ? { price_basis: nextPriceBasis } : {}),
    catalog_id: catalog.catalogId,
    catalog_synced_at: nowIso,
    updated_at: nowIso,
  };

  // Preserva descrição genérica customizada pelo usuário sem jamais sobrescrevê-la
  if (overrides.descricao_generica) {
    patch.descricao_generica = overrides.descricao_generica;
  }
  if (overrides.display_name) {
    patch.display_name = overrides.display_name;
  } else if (derivedDisplayName) {
    patch.display_name = derivedDisplayName;
  }

  // Sincroniza estrutura aninhada `taxonomy` quando o documento segue o formato NormalizedItemRecord
  if (nestedTax) {
    patch.taxonomy = {
      ...nestedTax,
      categoria_macro: nextMacro,
      subcategoria: nextSub,
      produto_generico: nextGeneric,
      product_type_key: nextKey,
      product_type_label: nextLabel,
      onde_guardamos_efetivo: nextLocation,
      manual_override: item.manual_override === true || nestedTax.manual_override === true,
    };
  }

  const mergedDoc: ExpandedItemDocRecord = {
    ...item,
    ...patch,
    id: item.id,
  };

  return {
    changed: true,
    previousProductTypeKey: previousKey,
    nextProductTypeKey: nextKey,
    productTypeKeyChanged,
    preservedUserOverrideFields: overrides.preservedFields,
    hasPreservedUserOverride: overrides.hasUserOverride && overrides.preservedFields.length > 0,
    patch,
    mergedDoc,
  };
}

function readItemPurchaseDateRaw(item: ExpandedItemDocRecord): unknown {
  return (
    item.data_compra ??
    item.dataCompra ??
    item.data_emissao ??
    item.dataEmissao ??
    item.date ??
    item.data ??
    item.created_at ??
    item.createdAt
  );
}

function expandedItemToPurchaseInstance(
  item: ExpandedItemDocRecord,
  fallbackIso: string,
): PurchaseInstance {
  const nestedIng = getNestedRecord(item, 'ingestion');
  const nestedTax = getNestedRecord(item, 'taxonomy');
  const nestedSkuEan = getNestedRecord(nestedTax, 'sku_ean');

  const date = coerceIsoDateString(readItemPurchaseDateRaw(item), fallbackIso);
  const quantity =
    readFiniteNumber(item, [
      'quantidade_efetiva',
      'quantidade_normalizada',
      'quantidade',
      'quantity',
      'qty',
    ]) ?? 1;
  const safeQty = quantity > 0 ? quantity : 1;
  const unitPrice =
    readFiniteNumber(item, [
      'preco_unitario_efetivo',
      'valor_unitario',
      'valorUnitario',
      'unit_price',
      'unitPrice',
      'preco',
    ]) ?? 0;
  const totalPrice =
    readFiniteNumber(item, ['valor_total', 'valorTotal', 'total_price', 'totalPrice']) ??
    Math.round(safeQty * unitPrice * 100) / 100;

  return {
    date,
    quantity: safeQty,
    unitPrice: unitPrice >= 0 ? unitPrice : 0,
    totalPrice: totalPrice >= 0 ? totalPrice : 0,
    market:
      readNonEmptyString(item, ['store_id', 'estabelecimento', 'mercado', 'market']) || 'Mercado',
    unit: readNonEmptyString(item, ['unidade_efetiva', 'unidade', 'unit']) || 'UN',
    itemName:
      readNonEmptyString(item, [
        'product_type_label',
        'produto_generico',
        'descricao_normalizada',
        'descricao',
        'nome',
      ]) ||
      readNonEmptyString(nestedIng, ['descricao_normalizada_salva', 'descricao_higienizada']) ||
      item.id,
    productKey: readItemProductTypeKey(item),
    sku: readNonEmptyString(item, ['sku']) || readNonEmptyString(nestedSkuEan, ['sku']) || undefined,
    ean:
      extractCanonicalEan(item.ean) ??
      extractCanonicalEan(item.gtin) ??
      extractCanonicalEan(nestedSkuEan?.ean) ??
      undefined,
  };
}

function parseIsoMs(iso: string, fallback: number): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : fallback;
}

/**
 * Recalcula intervalos entre compras e previsões de reposição (Motor 3.0 — mesmo motor
 * da ingestão de compras) exclusivamente para os grupos `product_type_key` afetados
 * (tanto a chave anterior quanto a nova chave canônica).
 */
export function recalculateAffectedCyclesForUser(params: {
  uid: string;
  affectedKeys: ReadonlySet<string>;
  allExpandedItemsPostMerge: ReadonlyArray<ExpandedItemDocRecord>;
  existingPreferences: ReadonlyArray<UserPreferenceDocRecord>;
  referenceDateIso: string;
}): {
  writes: PropagationBatchWrite[];
  cyclesRecalculated: number;
} {
  const {
    uid,
    affectedKeys,
    allExpandedItemsPostMerge,
    existingPreferences,
    referenceDateIso,
  } = params;

  if (affectedKeys.size === 0) {
    return { writes: [], cyclesRecalculated: 0 };
  }

  const safeUid = sanitizeFirestoreDocId(uid);
  const prefsCollectionPath = `users/${safeUid}/preferencias_itens`;
  const referenceNowMs = parseIsoMs(referenceDateIso, Date.now());

  // Agrupa todos os itens pós-merge do usuário pelo product_type_key efetivo
  const itemsByTypeKey = new Map<string, ExpandedItemDocRecord[]>();
  const distinctPurchaseRefs = new Map<string, { id: string; date: string; itemCount: number }>();

  for (const item of allExpandedItemsPostMerge) {
    const dateIso = coerceIsoDateString(readItemPurchaseDateRaw(item), referenceDateIso);
    const purchaseId =
      readNonEmptyString(item, ['purchase_id', 'compra_id', 'compraId']) ||
      `day_${dateIso.slice(0, 10)}`;
    const existingRef = distinctPurchaseRefs.get(purchaseId);
    if (!existingRef) {
      distinctPurchaseRefs.set(purchaseId, { id: purchaseId, date: dateIso, itemCount: 1 });
    } else {
      existingRef.itemCount += 1;
    }

    const typeKey = readItemProductTypeKey(item);
    if (!typeKey) continue;
    const bucket = itemsByTypeKey.get(typeKey) ?? [];
    bucket.push(item);
    itemsByTypeKey.set(typeKey, bucket);
  }

  const tripRefs = Array.from(distinctPurchaseRefs.values());
  const userDistinct90dPurchasesCount = countDistinct90dPurchases(tripRefs, referenceDateIso);
  const userHouseTripHorizonDays = computeHouseTripHorizonDays({
    trips: tripRefs.map((t): HouseTripRecord => ({ date: t.date, itemCount: t.itemCount })),
  });

  // Indexa preferências existentes por chave e por docId sanitizado
  const existingPrefByKey = new Map<string, UserPreferenceDocRecord>();
  for (const pref of existingPreferences) {
    existingPrefByKey.set(pref.id, pref);
    const pk = readNonEmptyString(pref, ['product_type_key']);
    if (pk) {
      existingPrefByKey.set(pk, pref);
      existingPrefByKey.set(sanitizeFirestoreDocId(pk), pref);
    }
  }

  const writes: PropagationBatchWrite[] = [];
  let cyclesRecalculated = 0;

  for (const rawKey of affectedKeys) {
    const productTypeKey = rawKey.trim();
    if (!productTypeKey) continue;

    const docId = sanitizeFirestoreDocId(productTypeKey);
    const existingPrefRaw =
      existingPrefByKey.get(productTypeKey) ?? existingPrefByKey.get(docId) ?? null;
    const groupItems = itemsByTypeKey.get(productTypeKey) ?? [];

    // Caso 1: chave antiga ficou sem nenhum item após migração/unificação -> inativa previsão obsoleta
    if (groupItems.length === 0) {
      if (!existingPrefRaw) {
        continue;
      }
      writes.push({
        collectionPath: prefsCollectionPath,
        docId: existingPrefRaw.id,
        data: {
          active: false,
          total_purchases: 0,
          recent_90d_purchases_count: 0,
          eligible_for_replenishment: false,
          urgency_status: 'inactive',
          urgency_score: 0,
          predicted_next_date: null,
          cycle_recalculated_at: referenceDateIso,
          updated_at: referenceDateIso,
        },
        merge: true,
      });
      cyclesRecalculated += 1;
      continue;
    }

    // Caso 2: chave possui 1 ou mais itens -> recalcula ciclo completo via Motor 3.0 (`analyzeItemRepurchase`)
    const sortedItems = [...groupItems].sort((a, b) => {
      const dateA = coerceIsoDateString(readItemPurchaseDateRaw(a), referenceDateIso);
      const dateB = coerceIsoDateString(readItemPurchaseDateRaw(b), referenceDateIso);
      return parseIsoMs(dateA, referenceNowMs) - parseIsoMs(dateB, referenceNowMs);
    });

    const latestItem = sortedItems[sortedItems.length - 1]!;
    const latestTax = getNestedRecord(latestItem, 'taxonomy');
    const latestDateIso = coerceIsoDateString(readItemPurchaseDateRaw(latestItem), referenceDateIso);

    const existingPref = existingPrefRaw as unknown as RepurchasePreferenceRecord | null;
    const latestMacro =
      normalizeCategoriaMacro(
        readNonEmptyString(latestItem, ['categoria_macro']) ||
          readNonEmptyString(latestTax, ['categoria_macro']),
      ) ??
      normalizeCategoriaMacro(readNonEmptyString(existingPrefRaw, ['categoria_macro']));
    const latestSub =
      readNonEmptyString(latestItem, ['subcategoria']) ||
      readNonEmptyString(latestTax, ['subcategoria']) ||
      readNonEmptyString(existingPrefRaw, ['subcategoria']);
    const latestGeneric =
      readNonEmptyString(latestItem, ['produto_generico']) ||
      readNonEmptyString(latestTax, ['produto_generico']) ||
      readNonEmptyString(existingPrefRaw, ['produto_generico']);
    const latestLabel =
      readNonEmptyString(latestItem, ['product_type_label']) ||
      readNonEmptyString(latestTax, ['product_type_label']) ||
      latestGeneric ||
      productTypeKey;
    const latestLocation =
      (readNonEmptyString(latestItem, ['onde_guardamos_efetivo', 'comodo']) ||
        readNonEmptyString(latestTax, ['onde_guardamos_efetivo']) ||
        readNonEmptyString(existingPrefRaw, ['onde_guardamos_efetivo', 'comodo']) ||
        'Despensa') as OndeGuardamosEfetivo;

    if (!latestMacro) {
      continue;
    }

    const instances = sortedItems.map((it) => expandedItemToPurchaseInstance(it, referenceDateIso));
    const latestPurchaseMs = parseIsoMs(latestDateIso, referenceNowMs);
    const previousPurchaseMs = existingPref?.last_purchase_date
      ? parseIsoMs(existingPref.last_purchase_date, 0)
      : 0;
    const hasSubsequentPurchase =
      existingPref !== null && previousPurchaseMs > 0 && latestPurchaseMs > previousPurchaseMs;

    const existingUserOverrides = existingPrefRaw
      ? resolveUserFieldOverrides({
          item: latestItem,
          matchingPreferences: [existingPrefRaw],
        })
      : null;

    const displayName =
      existingUserOverrides?.display_name ??
      existingUserOverrides?.descricao_generica ??
      existingPref?.display_name?.trim() ??
      latestLabel;

    const prediction = analyzeItemRepurchase({
      productTypeKey,
      displayName,
      instances,
      referenceDate: referenceDateIso,
      preference: existingPref,
      categoriaMacro: existingUserOverrides?.categoria_macro ?? latestMacro,
      subcategoria: existingUserOverrides?.subcategoria ?? latestSub,
      ondeGuardamosEfetivo: existingUserOverrides?.onde_guardamos_efetivo ?? latestLocation,
      total90dPurchasesCount: userDistinct90dPurchasesCount,
      houseTripHorizonDays: userHouseTripHorizonDays,
      strictRecurringGatekeeper: false,
      hasSubsequentPurchaseOverride: hasSubsequentPurchase,
    });

    const latestUnitPrice = readFiniteNumber(latestItem, [
      'preco_unitario_efetivo',
      'valor_unitario',
      'valorUnitario',
      'unit_price',
      'unitPrice',
    ]);

    const candidatePref: RepurchasePreferenceRecord = {
      id: existingPrefRaw?.id ?? docId,
      product_type_key: productTypeKey,
      display_name: displayName,
      categoria_macro: (existingUserOverrides?.categoria_macro as CategoriaMacro | undefined) ?? latestMacro,
      subcategoria: existingUserOverrides?.subcategoria ?? latestSub,
      produto_generico: existingUserOverrides?.produto_generico ?? latestGeneric,
      product_type_label:
        existingUserOverrides?.product_type_label ??
        existingUserOverrides?.descricao_generica ??
        latestLabel,
      onde_guardamos_efetivo:
        (existingUserOverrides?.onde_guardamos_efetivo as OndeGuardamosEfetivo | undefined) ??
        latestLocation,
      manual_override: existingPref?.manual_override === true,
      manual_override_data: existingPref?.manual_override_data,
      manual_feedback: existingPref?.manual_feedback,
      average_cycle_days: prediction.estimatedCycleDays,
      cadence_days: existingPref?.cadence_days ?? prediction.estimatedCycleDays ?? undefined,
      custom_cycle_days: existingPref?.custom_cycle_days,
      manual_cadence_days: existingPref?.manual_cadence_days,
      days_until_next: prediction.daysUntilNext,
      days_since_last_purchase: prediction.daysSinceLastPurchase,
      predicted_next_date: prediction.predictedNextDate,
      has_subsequent_purchase: hasSubsequentPurchase,
      urgency_status: prediction.urgencyStatus,
      urgency_score: prediction.urgencyScore,
      temporal_window_used: prediction.temporalWindowUsed,
      cycle_calculation_mode: prediction.cycleCalculationMode,
      confidence: prediction.confidence,
      confidence_reason: prediction.confidenceReason,
      daily_consumption_rate: prediction.dailyConsumptionRate,
      habitual_quantity: prediction.habitualQuantity,
      total_purchases: prediction.totalPurchases,
      recent_90d_purchases_count: prediction.recent90dPurchasesCount,
      sampling_gaps_count: prediction.samplingGapsCount,
      is_recently_restocked: prediction.isRecentlyRestocked,
      is_passive_window_only: prediction.isPassiveWindowOnly,
      eligible_for_replenishment: prediction.eligibleForReplenishment,
      is_recurring:
        existingPref?.manual_override === true && existingPref.is_recurring !== undefined
          ? existingPref.is_recurring
          : prediction.autoPromotedRecurring,
      is_spot:
        existingPref?.manual_override === true && existingPref.is_spot !== undefined
          ? existingPref.is_spot
          : !prediction.autoPromotedRecurring,
      suggest_make_recurring: prediction.suggestMakeRecurring,
      frequency_classification: prediction.frequencyClassification,
      recurrence_label: prediction.recurrenceLabel,
      recurrence_regime: prediction.recurrenceRegime,
      recurrence_relative_frequency_90d: prediction.recurrenceRelativeFrequency90d,
      user_90d_purchases_count: prediction.user90dPurchasesCount,
      auto_promoted_recurring: prediction.autoPromotedRecurring,
      recurrence_source: prediction.recurrenceSource,
      recurrence_decision_reason: prediction.recurrenceDecisionReason,
      last_purchase_date: latestDateIso,
      historical_price: latestUnitPrice ?? existingPref?.historical_price,
      updated_at: referenceDateIso,
    };

    // Fonte única da verdade: Motor 3.0 (`prediction` acima) sem sobrescrita por média linear.
    // Exige >= 2 datas distintas (`prediction.totalPurchases >= 2`) para recorrência automática.
    const explicitPref = extractExplicitUserRecurrencePreference(existingPrefRaw);
    const demotedInactive = prediction.urgencyStatus === 'inactive' && !prediction.isRecurring;
    const unifiedIsRecurring = demotedInactive
      ? false
      : explicitPref !== undefined
        ? explicitPref
        : prediction.totalPurchases >= 2 && !prediction.isPassiveWindowOnly;
    const unifiedRecurrenceSource =
      explicitPref !== undefined ? 'user_preference' : 'auto_motor3';
    const unifiedNextPurchaseIso =
      unifiedIsRecurring && prediction.urgencyStatus !== 'inactive'
        ? buildIsoFromMotor3DayKey(prediction.predictedNextDate, latestDateIso)
        : null;

    const mergedPref = mergePreferencePreservingOverride(existingPref, candidatePref);
    const unifiedUrgency: UrgencyStatus = unifiedIsRecurring
      ? prediction.urgencyStatus
      : prediction.urgencyStatus === 'inactive' || prediction.isPassiveWindowOnly
        ? 'inactive'
        : prediction.urgencyStatus === 'buy_now' &&
            (prediction.activeFeedbackType === 'acabou' ||
              prediction.activeFeedbackType === 'acabou_antes' ||
              prediction.activeFeedbackType === 'ja_acabou')
          ? 'buy_now'
          : 'not_needed';
    const isInactiveUnified = unifiedUrgency === 'inactive';
    const writeData: Record<string, unknown> = {
      ...mergedPref.record,
      isRecurring: isInactiveUnified ? false : unifiedIsRecurring,
      recorrente: isInactiveUnified ? false : unifiedIsRecurring,
      is_recurring: isInactiveUnified ? false : unifiedIsRecurring,
      is_spot: isInactiveUnified ? true : !unifiedIsRecurring,
      recurrence_source: unifiedRecurrenceSource,
      recurrence_label: unifiedIsRecurring && !isInactiveUnified ? 'Recorrente' : 'Ocasional',
      estimated_cycle_days:
        unifiedIsRecurring && !isInactiveUnified ? prediction.estimatedCycleDays : null,
      ciclo_medio_dias:
        unifiedIsRecurring && !isInactiveUnified ? prediction.estimatedCycleDays : null,
      next_purchase_date: unifiedNextPurchaseIso,
      proxima_compra: unifiedNextPurchaseIso,
      days_until_next_purchase:
        unifiedIsRecurring && !isInactiveUnified ? prediction.daysUntilNext : null,
      dias_para_proxima_compra:
        unifiedIsRecurring && !isInactiveUnified ? prediction.daysUntilNext : null,
      urgency_status: unifiedUrgency,
      ...(isInactiveUnified ? { urgency_score: 0 } : {}),
      decayed_from_buy_now: prediction.decayedFromBuyNow === true,
      feedback_calibrated_cycle: prediction.feedbackCalibratedCycle === true,
      cycle_recalculated_at: referenceDateIso,
    };

    // Preserva flags e campos customizados extras existentes na preferência do usuário
    if (existingPrefRaw) {
      if (existingPrefRaw.user_override === true) {
        writeData.user_override = true;
      }
      if (existingPrefRaw.user_overrides && typeof existingPrefRaw.user_overrides === 'object') {
        writeData.user_overrides = existingPrefRaw.user_overrides;
      }
      if (typeof existingPrefRaw.descricao_generica_customizada === 'string') {
        writeData.descricao_generica_customizada = existingPrefRaw.descricao_generica_customizada;
      }
    }

    writes.push({
      collectionPath: prefsCollectionPath,
      docId: existingPrefRaw?.id ?? docId,
      data: writeData,
      merge: true,
    });
    cyclesRecalculated += 1;
  }

  return { writes, cyclesRecalculated };
}

/**
 * Divide qualquer lista de operações de escrita em lotes que respeitam
 * estritamente o limite de 500 operações por `WriteBatch` do Firestore.
 */
export function chunkBatchWrites<T>(
  writes: ReadonlyArray<T>,
  maxBatchSize = DEFAULT_PROPAGATION_BATCH_SIZE,
): T[][] {
  if (writes.length === 0) return [];
  const safeSize = Math.max(
    1,
    Math.min(MAX_FIRESTORE_BATCH_OPERATIONS, Math.floor(maxBatchSize)),
  );
  const chunks: T[][] = [];
  for (let i = 0; i < writes.length; i += safeSize) {
    chunks.push(writes.slice(i, i + safeSize));
  }
  return chunks;
}

/**
 * Extrai o UID do usuário a partir do caminho completo de um documento em subcoleção
 * retornada por `collectionGroup` (ex.: `users/uid_123/itens_expandidos/item_1` -> `uid_123`
 * ou `users/uid_123/compras/compra_1` -> `uid_123`).
 */
export function extractUserUidFromSubcollectionDocPath(docPath: string): string | null {
  const parts = docPath
    .trim()
    .split('/')
    .filter((seg) => seg.length > 0);
  if (parts.length < 4 || parts[0] !== 'users') {
    return null;
  }
  const rawUid = parts[1]?.trim() ?? '';
  return rawUid.length > 0 ? rawUid : null;
}

/**
 * Implementação concreta de persistência em lote usando Firebase Admin SDK
 * (`zinc-shard-226315` / `ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318`).
 */
export class FirestoreCatalogPropagationStore implements CatalogPropagationStore {
  private readonly firestore: Firestore;

  constructor(firestoreInstance?: Firestore) {
    this.firestore = firestoreInstance ?? getDb();
  }

  async listCatalogDocs(options?: {
    catalogIds?: ReadonlyArray<string>;
    limit?: number;
  }): Promise<CatalogDocRecord[]> {
    const col = this.firestore.collection('global_products_catalog');

    if (options?.catalogIds && options.catalogIds.length > 0) {
      const uniqueIds = Array.from(
        new Set(
          options.catalogIds
            .map((id) => id.trim())
            .filter((id) => id.length > 0)
            .map((id) => sanitizeFirestoreDocId(id)),
        ),
      );
      const docs: CatalogDocRecord[] = [];
      // Lê em grupos de até 100 documentos com getAll para eficiência
      for (let i = 0; i < uniqueIds.length; i += 100) {
        const slice = uniqueIds.slice(i, i + 100);
        const refs = slice.map((id) => col.doc(id));
        const snaps = await this.firestore.getAll(...refs);
        for (const snap of snaps) {
          if (snap.exists) {
            docs.push({
              ...((snap.data() as Record<string, unknown>) ?? {}),
              id: snap.id,
            });
          }
        }
      }
      return docs;
    }

    const limit = Math.max(1, Math.min(2000, Math.floor(options?.limit ?? 1000)));
    const snap = await col.limit(limit).get();
    return snap.docs.map((doc) => ({
      ...((doc.data() as Record<string, unknown>) ?? {}),
      id: doc.id,
    }));
  }

  async listUserIds(options?: {
    uids?: ReadonlyArray<string>;
    limit?: number;
  }): Promise<string[]> {
    if (options?.uids && options.uids.length > 0) {
      return Array.from(
        new Set(
          options.uids
            .map((u) => u.trim())
            .filter((u) => u.length > 0)
            .map((u) => sanitizeFirestoreDocId(u)),
        ),
      );
    }

    const limit = Math.max(1, Math.min(1000, Math.floor(options?.limit ?? 500)));
    const uidSet = new Set<string>();

    const collectFromGroup = async (groupName: 'itens_expandidos' | 'compras'): Promise<void> => {
      try {
        const snap = await this.firestore.collectionGroup(groupName).select().get();
        for (const doc of snap.docs) {
          const uid = extractUserUidFromSubcollectionDocPath(doc.ref.path);
          if (uid) {
            uidSet.add(uid);
            if (uidSet.size >= limit) break;
          }
        }
      } catch {
        // Fallback gracioso caso o ambiente/emulador restrinja collectionGroup
      }
    };

    // Descoberta principal via collectionGroup('itens_expandidos') e collectionGroup('compras'),
    // garantindo detecção mesmo quando o documento raiz `users/{uid}` não existe fisicamente.
    await Promise.all([collectFromGroup('itens_expandidos'), collectFromGroup('compras')]);

    // Complemento opcional via listDocuments() em `users`
    if (uidSet.size < limit) {
      try {
        const docRefs = await this.firestore.collection('users').listDocuments();
        for (const ref of docRefs) {
          uidSet.add(ref.id);
          if (uidSet.size >= limit) break;
        }
      } catch {
        // Segue com os usuários já descobertos via collectionGroup
      }
    }

    return Array.from(uidSet).slice(0, limit);
  }

  async listUserExpandedItems(uid: string): Promise<ExpandedItemDocRecord[]> {
    const safeUid = sanitizeFirestoreDocId(uid);
    const snap = await this.firestore.collection(`users/${safeUid}/itens_expandidos`).get();
    return snap.docs.map((doc) => ({
      ...((doc.data() as Record<string, unknown>) ?? {}),
      id: doc.id,
    }));
  }

  async listUserPreferences(uid: string): Promise<UserPreferenceDocRecord[]> {
    const safeUid = sanitizeFirestoreDocId(uid);
    const snap = await this.firestore.collection(`users/${safeUid}/preferencias_itens`).get();
    return snap.docs.map((doc) => ({
      ...((doc.data() as Record<string, unknown>) ?? {}),
      id: doc.id,
    }));
  }

  async listSupermarketDeparaDocs(_options?: {
    limit?: number;
  }): Promise<SupermarketDeparaDocRecord[]> {
    // Coleção `supermarket_depara` aposentada e removida no Firestore (Fase A)
    return [];
  }

  async commitBatchWrites(
    writes: ReadonlyArray<PropagationBatchWrite>,
    options?: { maxBatchSize?: number },
  ): Promise<{ batchesCommitted: number; operationsCommitted: number }> {
    const chunks = chunkBatchWrites(writes, options?.maxBatchSize ?? DEFAULT_PROPAGATION_BATCH_SIZE);
    let batchesCommitted = 0;
    let operationsCommitted = 0;

    for (const chunk of chunks) {
      const batch = this.firestore.batch();
      for (const op of chunk) {
        const ref = this.firestore.collection(op.collectionPath).doc(op.docId);
        if (op.operation === 'delete') {
          batch.delete(ref);
        } else {
          batch.set(ref, op.data, { merge: op.merge });
        }
      }
      await batch.commit();
      batchesCommitted += 1;
      operationsCommitted += chunk.length;
    }

    return { batchesCommitted, operationsCommitted };
  }
}

/**
 * Store em memória para testes unitários 100% offline com auditoria exata
 * do número de lotes e operações gravadas (verificando limite <= 500/lote).
 */
export class InMemoryCatalogPropagationStore implements CatalogPropagationStore {
  readonly catalog = new Map<string, CatalogDocRecord>();
  readonly users = new Set<string>();
  readonly expandedItemsByUser = new Map<string, Map<string, ExpandedItemDocRecord>>();
  readonly preferencesByUser = new Map<string, Map<string, UserPreferenceDocRecord>>();
  readonly supermarketDepara = new Map<string, SupermarketDeparaDocRecord>();
  readonly committedBatchSizes: number[] = [];

  constructor(seed?: {
    catalog?: ReadonlyArray<CatalogDocRecord>;
    users?: ReadonlyArray<string>;
    expandedItemsByUser?: Record<string, ReadonlyArray<ExpandedItemDocRecord>>;
    preferencesByUser?: Record<string, ReadonlyArray<UserPreferenceDocRecord>>;
    supermarketDepara?: ReadonlyArray<SupermarketDeparaDocRecord>;
  }) {
    for (const doc of seed?.catalog ?? []) {
      this.catalog.set(doc.id, structuredClone(doc));
    }
    for (const uid of seed?.users ?? []) {
      this.users.add(sanitizeFirestoreDocId(uid));
    }
    for (const [uid, items] of Object.entries(seed?.expandedItemsByUser ?? {})) {
      const safeUid = sanitizeFirestoreDocId(uid);
      this.users.add(safeUid);
      const map = new Map<string, ExpandedItemDocRecord>();
      for (const item of items) {
        map.set(item.id, structuredClone(item));
      }
      this.expandedItemsByUser.set(safeUid, map);
    }
    for (const [uid, prefs] of Object.entries(seed?.preferencesByUser ?? {})) {
      const safeUid = sanitizeFirestoreDocId(uid);
      this.users.add(safeUid);
      const map = new Map<string, UserPreferenceDocRecord>();
      for (const pref of prefs) {
        map.set(pref.id, structuredClone(pref));
      }
      this.preferencesByUser.set(safeUid, map);
    }
    for (const doc of seed?.supermarketDepara ?? []) {
      this.supermarketDepara.set(doc.id, structuredClone(doc));
    }
  }

  async listCatalogDocs(options?: {
    catalogIds?: ReadonlyArray<string>;
    limit?: number;
  }): Promise<CatalogDocRecord[]> {
    if (options?.catalogIds && options.catalogIds.length > 0) {
      const out: CatalogDocRecord[] = [];
      const seen = new Set<string>();
      for (const rawId of options.catalogIds) {
        const id = rawId.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const found = this.catalog.get(id) ?? this.catalog.get(sanitizeFirestoreDocId(id));
        if (found) out.push(structuredClone(found));
      }
      return out;
    }
    const limit = Math.max(1, Math.floor(options?.limit ?? 1000));
    return Array.from(this.catalog.values())
      .slice(0, limit)
      .map((d) => structuredClone(d));
  }

  async listUserIds(options?: {
    uids?: ReadonlyArray<string>;
    limit?: number;
  }): Promise<string[]> {
    if (options?.uids && options.uids.length > 0) {
      return Array.from(new Set(options.uids.map((u) => sanitizeFirestoreDocId(u))));
    }
    const limit = Math.max(1, Math.floor(options?.limit ?? 500));
    return Array.from(this.users).slice(0, limit);
  }

  async listUserExpandedItems(uid: string): Promise<ExpandedItemDocRecord[]> {
    const map = this.expandedItemsByUser.get(sanitizeFirestoreDocId(uid));
    return map ? Array.from(map.values()).map((d) => structuredClone(d)) : [];
  }

  async listUserPreferences(uid: string): Promise<UserPreferenceDocRecord[]> {
    const map = this.preferencesByUser.get(sanitizeFirestoreDocId(uid));
    return map ? Array.from(map.values()).map((d) => structuredClone(d)) : [];
  }

  async listSupermarketDeparaDocs(options?: {
    limit?: number;
  }): Promise<SupermarketDeparaDocRecord[]> {
    const limit = Math.max(1, Math.floor(options?.limit ?? 5000));
    return Array.from(this.supermarketDepara.values())
      .slice(0, limit)
      .map((d) => structuredClone(d));
  }

  async commitBatchWrites(
    writes: ReadonlyArray<PropagationBatchWrite>,
    options?: { maxBatchSize?: number },
  ): Promise<{ batchesCommitted: number; operationsCommitted: number }> {
    const chunks = chunkBatchWrites(writes, options?.maxBatchSize ?? DEFAULT_PROPAGATION_BATCH_SIZE);
    let batchesCommitted = 0;
    let operationsCommitted = 0;

    for (const chunk of chunks) {
      this.committedBatchSizes.push(chunk.length);
      for (const op of chunk) {
        if (op.collectionPath === 'supermarket_depara') {
          if (op.operation === 'delete') {
            this.supermarketDepara.delete(op.docId);
          } else {
            const existing = this.supermarketDepara.get(op.docId) ?? { id: op.docId };
            this.supermarketDepara.set(op.docId, {
              ...existing,
              ...structuredClone(op.data),
              id: op.docId,
            });
          }
          continue;
        }

        const match = op.collectionPath.match(/^users\/([^/]+)\/(itens_expandidos|preferencias_itens)$/);
        if (!match) continue;
        const safeUid = sanitizeFirestoreDocId(match[1]!);
        const sub = match[2]!;
        this.users.add(safeUid);

        if (sub === 'itens_expandidos') {
          let map = this.expandedItemsByUser.get(safeUid);
          if (!map) {
            map = new Map();
            this.expandedItemsByUser.set(safeUid, map);
          }
          if (op.operation === 'delete') {
            map.delete(op.docId);
          } else {
            const existing = map.get(op.docId) ?? { id: op.docId };
            map.set(op.docId, {
              ...existing,
              ...structuredClone(op.data),
              id: op.docId,
            });
          }
        } else {
          let map = this.preferencesByUser.get(safeUid);
          if (!map) {
            map = new Map();
            this.preferencesByUser.set(safeUid, map);
          }
          if (op.operation === 'delete') {
            map.delete(op.docId);
          } else {
            const existing = map.get(op.docId) ?? { id: op.docId };
            map.set(op.docId, {
              ...existing,
              ...structuredClone(op.data),
              id: op.docId,
            });
          }
        }
      }
      batchesCommitted += 1;
      operationsCommitted += chunk.length;
    }

    return { batchesCommitted, operationsCommitted };
  }
}

export interface AdapterLikeForPropagation {
  listCollectionDocs(
    collectionPath: string,
    limit: number,
  ): Promise<Array<Record<string, unknown> & { id: string }>>;
  getCollectionDoc(
    collectionPath: string,
    docId: string,
  ): Promise<(Record<string, unknown> & { id: string }) | null>;
  mergeDocumentInTransaction(
    collectionPath: string,
    docId: string,
    updater: (existing: Record<string, unknown> | null) => Record<string, unknown>,
  ): Promise<Record<string, unknown> & { id: string }>;
  deleteCollectionDoc?(collectionPath: string, docId: string): Promise<void>;
}

/**
 * Cria um `CatalogPropagationStore` sobre um `AdminOperationsAdapter` genérico
 * (usado quando um adaptador customizado/in-memory é injetado em `createAdminOperationsRouter`).
 */
export function createAdapterBackedPropagationStore(
  adapter: AdapterLikeForPropagation,
): CatalogPropagationStore {
  return {
    async listCatalogDocs(options) {
      if (options?.catalogIds && options.catalogIds.length > 0) {
        const docs: CatalogDocRecord[] = [];
        const seen = new Set<string>();
        for (const rawId of options.catalogIds) {
          const id = rawId.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const doc = await adapter.getCollectionDoc('global_products_catalog', id);
          if (doc) docs.push(doc);
        }
        return docs;
      }
      return adapter.listCollectionDocs('global_products_catalog', options?.limit ?? 1000);
    },

    async listUserIds(options) {
      if (options?.uids && options.uids.length > 0) {
        return Array.from(new Set(options.uids.map((u) => sanitizeFirestoreDocId(u))));
      }
      const userDocs = await adapter.listCollectionDocs('users', options?.limit ?? 500);
      return userDocs.map((u) => u.id);
    },

    async listUserExpandedItems(uid) {
      const safeUid = sanitizeFirestoreDocId(uid);
      return adapter.listCollectionDocs(`users/${safeUid}/itens_expandidos`, 2000);
    },

    async listUserPreferences(uid) {
      const safeUid = sanitizeFirestoreDocId(uid);
      return adapter.listCollectionDocs(`users/${safeUid}/preferencias_itens`, 2000);
    },

    async listSupermarketDeparaDocs(options) {
      return adapter.listCollectionDocs('supermarket_depara', options?.limit ?? 5000);
    },

    async commitBatchWrites(writes, options) {
      const chunks = chunkBatchWrites(writes, options?.maxBatchSize ?? DEFAULT_PROPAGATION_BATCH_SIZE);
      let batchesCommitted = 0;
      let operationsCommitted = 0;

      for (const chunk of chunks) {
        for (const op of chunk) {
          if (op.operation === 'delete') {
            if (typeof adapter.deleteCollectionDoc === 'function') {
              await adapter.deleteCollectionDoc(op.collectionPath, op.docId);
            }
          } else {
            await adapter.mergeDocumentInTransaction(op.collectionPath, op.docId, () => op.data);
          }
        }
        batchesCommitted += 1;
        operationsCommitted += chunk.length;
      }

      return { batchesCommitted, operationsCommitted };
    },
  };
}

/**
 * Orquestra a propagação estrutural de alterações do `global_products_catalog`
 * para `users/{uid}/itens_expandidos` e recálculo automático de ciclos em
 * `users/{uid}/preferencias_itens`:
 *
 * 1. Bloqueio rígido em simulação (`dryRun === true`): não dispara leitura nem escrita.
 * 2. Precedência rigorosa campo a campo:
 *    - Preferência do Usuário (`users/{uid}/preferencias_itens` + `user_override: true`) vence sempre
 *    - Catálogo Global (`global_products_catalog`) atualiza todos os demais campos canônicos
 *    - `gpc` permanece estritamente isolado (nunca sobrescrito nem vazado)
 * 3. Recálculo automático de ciclos de reposição (Motor 3.0) para todos os `product_type_key`
 *    alterados (chave anterior e nova chave canônica).
 * 4. Escrita paginada segura em `WriteBatch` respeitando o limite de 500 operações por lote.
 */
export async function propagateCatalogChangesToUsers(
  options: PropagateCatalogChangesOptions = {},
): Promise<CatalogPropagationSummary> {
  const startedAt = Date.now();
  const requestedCatalogIds = Array.from(
    new Set(
      (options.catalogIds ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  );
  const mode: 'targeted' | 'full' = requestedCatalogIds.length > 0 ? 'targeted' : 'full';

  // Regra absoluta: nunca dispara propagação em modo simulação (`dry_run: true`)
  if (options.dryRun === true) {
    return {
      executed: false,
      skipped_dry_run: true,
      mode,
      catalog_ids_requested: requestedCatalogIds.length,
      catalog_docs_loaded: 0,
      valid_catalog_docs: 0,
      users_scanned: 0,
      users_synced: 0,
      expanded_items_scanned: 0,
      expanded_items_updated: 0,
      user_overrides_preserved: 0,
      cycles_recalculated: 0,
      depara_scanned: 0,
      depara_updated: 0,
      depara_orphans_removed: 0,
      batches_committed: 0,
      operations_committed: 0,
      affected_product_type_keys: [],
      users: [],
      warnings: [],
      duration_ms: Math.max(0, Date.now() - startedAt),
    };
  }

  const store = options.store ?? new FirestoreCatalogPropagationStore();
  const nowIso = options.referenceDate ?? new Date().toISOString();
  const warnings: string[] = [];

  const catalogDocs = await store.listCatalogDocs({
    catalogIds: mode === 'targeted' ? requestedCatalogIds : undefined,
    limit: options.catalogLimit,
  });

  const validSnapshots: CanonicalCatalogTaxonomySnapshot[] = [];
  for (const doc of catalogDocs) {
    const snap = extractValidCatalogTaxonomy(doc);
    if (snap) {
      validSnapshots.push(snap);
    }
  }

  // Sincronização da coleção `supermarket_depara` (normalização de redes, vínculo catalog_id,
  // propagação dos 5 níveis canônicos e remoção de órfãos/duplicatas)
  let deparaPlan: SupermarketDeparaSyncPlan = {
    writes: [],
    scanned: 0,
    updated: 0,
    orphansRemoved: 0,
  };
  if (typeof store.listSupermarketDeparaDocs === 'function') {
    try {
      const deparaDocs = await store.listSupermarketDeparaDocs({ limit: 5000 });
      deparaPlan = planSupermarketDeparaSync({
        deparaDocs,
        catalogDocs,
        mode,
        nowIso,
      });
    } catch (deparaError) {
      warnings.push(
        `Falha ao ler supermarket_depara: ${deparaError instanceof Error ? deparaError.message : 'erro desconhecido'}`,
      );
    }
  }

  if (validSnapshots.length === 0) {
    const deparaBatchResult =
      deparaPlan.writes.length > 0
        ? await store.commitBatchWrites(deparaPlan.writes, {
            maxBatchSize: options.maxBatchSize ?? DEFAULT_PROPAGATION_BATCH_SIZE,
          })
        : { batchesCommitted: 0, operationsCommitted: 0 };

    return {
      executed: true,
      skipped_dry_run: false,
      mode,
      catalog_ids_requested: requestedCatalogIds.length,
      catalog_docs_loaded: catalogDocs.length,
      valid_catalog_docs: 0,
      users_scanned: 0,
      users_synced: 0,
      expanded_items_scanned: 0,
      expanded_items_updated: 0,
      user_overrides_preserved: 0,
      cycles_recalculated: 0,
      depara_scanned: deparaPlan.scanned,
      depara_updated: deparaPlan.updated,
      depara_orphans_removed: deparaPlan.orphansRemoved,
      batches_committed: deparaBatchResult.batchesCommitted,
      operations_committed: deparaBatchResult.operationsCommitted,
      affected_product_type_keys: [],
      users: [],
      warnings:
        catalogDocs.length > 0
          ? [
              ...warnings,
              'Nenhum documento de catálogo elegível com os 5 níveis canônicos válidos para propagação.',
            ]
          : warnings,
      duration_ms: Math.max(0, Date.now() - startedAt),
    };
  }

  const indexes = buildCatalogLookupIndexes(validSnapshots);
  const excludeSet = new Set(
    (options.excludeUids ?? [])
      .map((u) => u.trim())
      .filter((u) => u.length > 0)
      .map((u) => sanitizeFirestoreDocId(u)),
  );

  const rawUserIds = await store.listUserIds({
    uids: options.uids,
    limit: options.userLimit,
  });
  const targetUserIds = rawUserIds.filter((uid) => !excludeSet.has(sanitizeFirestoreDocId(uid)));

  const allPendingWrites: PropagationBatchWrite[] = [...deparaPlan.writes];
  const allAffectedKeys = new Set<string>();
  const userDetails: UserPropagationDetail[] = [];

  let totalExpandedScanned = 0;
  let totalExpandedUpdated = 0;
  let totalUserOverridesPreserved = 0;
  let totalCyclesRecalculated = 0;
  let usersSynced = 0;

  for (const uid of targetUserIds) {
    let expandedItems: ExpandedItemDocRecord[];
    let userPreferences: UserPreferenceDocRecord[];
    try {
      [expandedItems, userPreferences] = await Promise.all([
        store.listUserExpandedItems(uid),
        store.listUserPreferences(uid),
      ]);
    } catch (error) {
      warnings.push(
        `Falha ao ler subcoleções de users/${uid}: ${error instanceof Error ? error.message : 'erro desconhecido'}`,
      );
      continue;
    }

    totalExpandedScanned += expandedItems.length;
    if (expandedItems.length === 0) {
      continue;
    }

    const safeUid = sanitizeFirestoreDocId(uid);
    const expandedCollectionPath = `users/${safeUid}/itens_expandidos`;

    const postMergeItems: ExpandedItemDocRecord[] = [];
    const userWrites: PropagationBatchWrite[] = [];
    const userAffectedKeys = new Set<string>();
    let userExpandedUpdated = 0;
    let userOverridesPreserved = 0;

    for (const item of expandedItems) {
      const matchedCatalog = matchExpandedItemToCatalog(item, indexes);
      if (!matchedCatalog) {
        postMergeItems.push(item);
        continue;
      }

      const matchingPrefs = findMatchingUserPreferences(item, matchedCatalog, userPreferences);
      const merged = mergeExpandedItemWithPrecedence({
        item,
        catalog: matchedCatalog,
        matchingPreferences: matchingPrefs,
        nowIso,
      });

      if (merged.hasPreservedUserOverride) {
        userOverridesPreserved += 1;
      }

      postMergeItems.push(merged.mergedDoc);

      if (merged.changed) {
        userExpandedUpdated += 1;
        userWrites.push({
          collectionPath: expandedCollectionPath,
          docId: item.id,
          data: merged.patch,
          merge: true,
        });

        if (merged.productTypeKeyChanged) {
          if (merged.previousProductTypeKey) {
            userAffectedKeys.add(merged.previousProductTypeKey);
            allAffectedKeys.add(merged.previousProductTypeKey);
          }
          if (merged.nextProductTypeKey) {
            userAffectedKeys.add(merged.nextProductTypeKey);
            allAffectedKeys.add(merged.nextProductTypeKey);
          }
        }
      }
    }

    // Agrupa todos os itens pós-merge do usuário por `product_type_key` para calcular
    // recorrência automática (`isRecurring`/`recorrente`), ciclo médio e próxima compra
    const referenceNowMs = parseIsoMs(nowIso, Date.now());
    const prefByTypeKey = new Map<string, UserPreferenceDocRecord>();
    for (const pref of userPreferences) {
      prefByTypeKey.set(pref.id, pref);
      const pk = readNonEmptyString(pref, ['product_type_key']);
      if (pk) {
        prefByTypeKey.set(pk, pref);
        prefByTypeKey.set(sanitizeFirestoreDocId(pk), pref);
      }
    }

    const postMergeTimestampsByKey = new Map<string, number[]>();
    const postMergeInstancesByKey = new Map<string, PurchaseInstance[]>();
    const postMergeMetaByKey = new Map<
      string,
      { displayName: string; categoriaMacro: string; subcategoria: string; ondeGuardamosEfetivo: string }
    >();
    const allPostMergeInstances: PurchaseInstance[] = [];
    for (const item of postMergeItems) {
      const ptk = readItemProductTypeKey(item);
      if (!ptk) continue;
      const dateIso = coerceIsoDateString(readItemPurchaseDateRaw(item), nowIso);
      const tsMs = parseIsoMs(dateIso, referenceNowMs);
      const list = postMergeTimestampsByKey.get(ptk) ?? [];
      list.push(tsMs);
      postMergeTimestampsByKey.set(ptk, list);

      const inst = expandedItemToPurchaseInstance(item, nowIso);
      allPostMergeInstances.push(inst);
      const instList = postMergeInstancesByKey.get(ptk) ?? [];
      instList.push(inst);
      postMergeInstancesByKey.set(ptk, instList);

      const nestedTax = getNestedRecord(item, 'taxonomy');
      postMergeMetaByKey.set(ptk, {
        displayName:
          readNonEmptyString(item, ['product_type_label', 'produto_generico']) ||
          readNonEmptyString(nestedTax, ['product_type_label', 'produto_generico']) ||
          ptk,
        categoriaMacro:
          readNonEmptyString(item, ['categoria_macro']) ||
          readNonEmptyString(nestedTax, ['categoria_macro']),
        subcategoria:
          readNonEmptyString(item, ['subcategoria']) ||
          readNonEmptyString(nestedTax, ['subcategoria']),
        ondeGuardamosEfetivo:
          readNonEmptyString(item, ['onde_guardamos_efetivo', 'comodo']) ||
          readNonEmptyString(nestedTax, ['onde_guardamos_efetivo']),
      });
    }

    const total90dCount = countDistinct90dPurchases(allPostMergeInstances, nowIso);
    const userReceiptDates = allPostMergeInstances.map((inst) => inst.date);
    const tripCountByPurchaseId = new Map<string, { date: string; itemCount: number }>();
    for (const item of postMergeItems) {
      const dateIso = coerceIsoDateString(readItemPurchaseDateRaw(item), nowIso);
      const pid =
        readNonEmptyString(item, ['purchase_id', 'compra_id', 'compraId']) ||
        `day_${dateIso.slice(0, 10)}`;
      const cur = tripCountByPurchaseId.get(pid);
      if (!cur) {
        tripCountByPurchaseId.set(pid, { date: dateIso, itemCount: 1 });
      } else {
        cur.itemCount += 1;
      }
    }
    const houseTripHorizonDays = computeHouseTripHorizonDays({
      trips: Array.from(tripCountByPurchaseId.values()),
      referenceDate: new Date(referenceNowMs).toISOString(),
    });
    const recurrenceByKey = new Map<string, GroupRecurrencePrediction>();
    const getPredictionForKey = (ptk: string): GroupRecurrencePrediction => {
      const cached = recurrenceByKey.get(ptk);
      if (cached) return cached;
      const pref = prefByTypeKey.get(ptk) ?? prefByTypeKey.get(sanitizeFirestoreDocId(ptk)) ?? null;
      const meta = postMergeMetaByKey.get(ptk);
      const pred = computeRecurrenceAndPredictionForGroup({
        purchaseTimestampsMs: postMergeTimestampsByKey.get(ptk) ?? [],
        instances: postMergeInstancesByKey.get(ptk) ?? [],
        referenceMs: referenceNowMs,
        userPreference: pref,
        productTypeKey: ptk,
        displayName: meta?.displayName,
        categoriaMacro: meta?.categoriaMacro,
        subcategoria: meta?.subcategoria,
        ondeGuardamosEfetivo: meta?.ondeGuardamosEfetivo,
        total90dPurchasesCount: total90dCount,
        userReceiptDates,
        houseTripHorizonDays,
      });
      recurrenceByKey.set(ptk, pred);
      return pred;
    };

    const userWriteByDocId = new Map<string, PropagationBatchWrite>();
    for (const w of userWrites) {
      userWriteByDocId.set(w.docId, w);
    }

    // 1. Enriquece in-place todos os itens já alterados em `users/{uid}/itens_expandidos`
    for (const item of postMergeItems) {
      const ptk = readItemProductTypeKey(item);
      if (!ptk) continue;
      const existingWrite = userWriteByDocId.get(item.id);
      const recurrenceFields = buildExpandedItemRecurrenceFields(getPredictionForKey(ptk));

      if (existingWrite) {
        existingWrite.data = {
          ...existingWrite.data,
          ...recurrenceFields,
        };
      } else if (userAffectedKeys.has(ptk) || mode === 'full') {
        const needsRecurrenceSync =
          item.isRecurring !== recurrenceFields.isRecurring ||
          item.recorrente !== recurrenceFields.recorrente ||
          item.estimated_cycle_days !== recurrenceFields.estimated_cycle_days ||
          item.ciclo_medio_dias !== recurrenceFields.ciclo_medio_dias ||
          item.next_purchase_date !== recurrenceFields.next_purchase_date ||
          item.proxima_compra !== recurrenceFields.proxima_compra ||
          item.days_until_next_purchase !== recurrenceFields.days_until_next_purchase ||
          item.dias_para_proxima_compra !== recurrenceFields.dias_para_proxima_compra ||
          item.urgency_status !== recurrenceFields.urgency_status;

        if (needsRecurrenceSync) {
          const siblingWrite: PropagationBatchWrite = {
            collectionPath: expandedCollectionPath,
            docId: item.id,
            data: {
              ...recurrenceFields,
              updated_at: nowIso,
            },
            merge: true,
          };
          userWrites.push(siblingWrite);
          userWriteByDocId.set(item.id, siblingWrite);
        }
      }
    }

    // Recalcula ciclos de reposição para todos os product_type_key alterados (anterior + novo)
    const cycleOutcome = recalculateAffectedCyclesForUser({
      uid,
      affectedKeys: userAffectedKeys,
      allExpandedItemsPostMerge: postMergeItems,
      existingPreferences: userPreferences,
      referenceDateIso: nowIso,
    });

    if (userWrites.length > 0 || cycleOutcome.writes.length > 0) {
      usersSynced += 1;
      allPendingWrites.push(...userWrites, ...cycleOutcome.writes);
    }

    totalExpandedUpdated += userExpandedUpdated;
    totalUserOverridesPreserved += userOverridesPreserved;
    totalCyclesRecalculated += cycleOutcome.cyclesRecalculated;

    if (userExpandedUpdated > 0 || userOverridesPreserved > 0 || cycleOutcome.cyclesRecalculated > 0) {
      userDetails.push({
        uid,
        expanded_items_scanned: expandedItems.length,
        expanded_items_updated: userExpandedUpdated,
        user_overrides_preserved: userOverridesPreserved,
        cycles_recalculated: cycleOutcome.cyclesRecalculated,
        affected_product_type_keys: Array.from(userAffectedKeys),
      });
    }
  }

  const batchResult =
    allPendingWrites.length > 0
      ? await store.commitBatchWrites(allPendingWrites, {
          maxBatchSize: options.maxBatchSize ?? DEFAULT_PROPAGATION_BATCH_SIZE,
        })
      : { batchesCommitted: 0, operationsCommitted: 0 };

  return {
    executed: true,
    skipped_dry_run: false,
    mode,
    catalog_ids_requested: requestedCatalogIds.length,
    catalog_docs_loaded: catalogDocs.length,
    valid_catalog_docs: validSnapshots.length,
    users_scanned: targetUserIds.length,
    users_synced: usersSynced,
    expanded_items_scanned: totalExpandedScanned,
    expanded_items_updated: totalExpandedUpdated,
    user_overrides_preserved: totalUserOverridesPreserved,
    cycles_recalculated: totalCyclesRecalculated,
    depara_scanned: deparaPlan.scanned,
    depara_updated: deparaPlan.updated,
    depara_orphans_removed: deparaPlan.orphansRemoved,
    batches_committed: batchResult.batchesCommitted,
    operations_committed: batchResult.operationsCommitted,
    affected_product_type_keys: Array.from(allAffectedKeys),
    users: userDetails,
    warnings,
    duration_ms: Math.max(0, Date.now() - startedAt),
  };
}
