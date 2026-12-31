import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { parseTimestampToIso } from '../services/householdBasalProfileService.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';
export const PREDICTION_ACCURACY_CACHE_TTL_MS = 45_000;

export type PredictionOriginKey = 'real_history' | 'basal_v6';
export type PredictionUrgencyKey = 'buy_now' | 'soon' | 'not_needed' | 'inactive';
export type PredictionCalcModeKey =
  | 'normalized_ema'
  | 'burn_rate_90d'
  | 'seasonal_13m'
  | 'category_prior'
  | 'calibrated'
  | 'passive_memory'
  | 'basal_v6';

export type PredictionFeedbackActionKey =
  | 'quero_comprar'
  | 'ainda_tenho'
  | 'acabou_antes'
  | 'agora_nao'
  | 'nao_tenho_interesse';

export type PredictionAnomalyCode =
  | 'cycle_too_short'
  | 'cycle_too_long'
  | 'null_price_real_history'
  | 'mixed_units';

export interface PredictionAccuracyUserRawBundle {
  uid: string;
  displayName: string;
  isTest?: boolean;
  metricsDocs: Array<Record<string, unknown> & { id: string }>;
  comprasDocs: Array<Record<string, unknown> & { id: string }>;
  expandedItemsDocs: Array<Record<string, unknown> & { id: string }>;
}

export interface PredictionAuditItemRow {
  id: string;
  uid: string;
  user_label: string;
  product_type_key: string;
  display_name: string;
  categoria_macro: string;
  onde_guardamos_efetivo: string;
  origem: PredictionOriginKey;
  urgency_status: PredictionUrgencyKey;
  calc_mode: PredictionCalcModeKey;
  ciclo_medio_dias: number | null;
  days_until_next: number | null;
  last_unit_price: number | null;
  purchase_count: number;
  has_mixed_units: boolean;
  active_feedback_type: string | null;
  feedback_calibrated_cycle: boolean;
  decayed_from_buy_now: boolean;
  decay_reason: string | null;
  last_purchase_date: string | null;
  next_purchase_date: string | null;
  anomalies: PredictionAnomalyCode[];
  anomaly_labels: string[];
  has_anomaly: boolean;
  raw: Record<string, unknown>;
}

export interface WalkForwardBacktestSample {
  id: string;
  uid: string;
  user_label: string;
  product_type_key: string;
  display_name: string;
  previous_purchase_date: string;
  actual_purchase_date: string;
  prior_intervals_count: number;
  predicted_cycle_days: number;
  actual_interval_days: number;
  error_days: number;
  abs_error_days: number;
  window_outcome: 'hit_window' | 'early' | 'late';
  window_hit: boolean;
}

export interface WalkForwardBacktestSummary {
  evaluated_repurchases: number;
  evaluated_items: number;
  mae_days: number | null;
  medae_days: number | null;
  mean_bias_days: number | null;
  window_hit_rate_pct: number | null;
  early_purchase_pct: number | null;
  late_purchase_pct: number | null;
  samples: WalkForwardBacktestSample[];
}

export interface PredictionAccuracyOverviewPayload {
  ok: true;
  generated_at: string;
  cached: boolean;
  summary: {
    active_users_count: number;
    excluded_test_users_count: number;
    include_test_accounts: boolean;
    total_metrics: number;
    total_compras: number;
    real_history_count: number;
    real_history_pct: number;
    basal_v6_count: number;
    basal_v6_pct: number;
    feedback_reflected_count: number;
    feedback_reflected_pct: number;
    feedback_calibrated_count: number;
    decayed_from_buy_now_count: number;
    decay_rate_pct: number;
    anomalies_items_count: number;
    anomalies_rate_pct: number;
  };
  distributions: {
    by_origin: Array<{ key: PredictionOriginKey; label: string; count: number; pct: number }>;
    by_urgency: Array<{ key: PredictionUrgencyKey; label: string; count: number; pct: number }>;
    by_calc_mode: Array<{ key: PredictionCalcModeKey; label: string; count: number; pct: number }>;
    by_feedback_action: Array<{ key: PredictionFeedbackActionKey; label: string; count: number; pct_of_feedback: number }>;
    by_anomaly_code: Array<{ key: PredictionAnomalyCode; label: string; count: number }>;
  };
  backtest: WalkForwardBacktestSummary;
  users: Array<{
    uid: string;
    display_name: string;
    is_test: boolean;
    compras_total: number;
    metrics_total: number;
    real_history_count: number;
    basal_v6_count: number;
    anomalies_count: number;
    feedback_count: number;
    decayed_count: number;
  }>;
  items: PredictionAuditItemRow[];
}

export interface PredictionAccuracyStore {
  listActiveUserBundles(limit?: number): Promise<PredictionAccuracyUserRawBundle[]>;
}

export interface PredictionAccuracyRoutesDeps {
  store?: PredictionAccuracyStore;
  apiToken?: string;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  cacheTtlMs?: number;
  nowFn?: () => Date;
}

const ANOMALY_LABELS: Record<PredictionAnomalyCode, string> = {
  cycle_too_short: 'Ciclo < 3 dias',
  cycle_too_long: 'Ciclo > 180 dias',
  null_price_real_history: 'Preço nulo (histórico real)',
  mixed_units: 'Unidades mistas',
};

const FEEDBACK_LABELS: Record<PredictionFeedbackActionKey, string> = {
  quero_comprar: 'Quero comprar',
  ainda_tenho: 'Ainda tenho',
  acabou_antes: 'Acabou antes',
  agora_nao: 'Agora não',
  nao_tenho_interesse: 'Não tenho interesse',
};

const CALC_MODE_LABELS: Record<PredictionCalcModeKey, string> = {
  normalized_ema: 'Taxa Normalizada (EMA)',
  burn_rate_90d: 'Burn Rate 90d',
  seasonal_13m: 'Sazonal 13m',
  category_prior: 'Prior de Categoria',
  calibrated: 'Calibrado (Feedback)',
  passive_memory: 'Memória Passiva',
  basal_v6: 'Perfil Basal v6',
};

const URGENCY_LABELS: Record<PredictionUrgencyKey, string> = {
  buy_now: 'Comprar agora',
  soon: 'Em breve',
  not_needed: 'Em dia',
  inactive: 'Inativo / Decaído',
};

function readStr(obj: Record<string, unknown> | null | undefined, keys: ReadonlyArray<string>): string {
  if (!obj) return '';
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

function readNum(obj: Record<string, unknown> | null | undefined, keys: ReadonlyArray<string>): number | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val.replace(',', '.').trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return round1((part / total) * 100);
}

function median(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const midVal = sorted[mid] ?? 0;
  if (sorted.length % 2 === 1) return midVal;
  const prevVal = sorted[mid - 1] ?? midVal;
  return (prevVal + midVal) / 2;
}

function normalizeOrigin(doc: Record<string, unknown>): PredictionOriginKey {
  const raw = readStr(doc, ['origem', 'previsao_origem', 'prediction_source']).toLowerCase();
  return raw === 'basal_v6' ? 'basal_v6' : 'real_history';
}

function normalizeUrgency(doc: Record<string, unknown>): PredictionUrgencyKey {
  const raw = readStr(doc, ['urgency_status', 'status_urgencia', 'urgency']).toLowerCase();
  if (raw === 'buy_now' || raw === 'comprar_agora') return 'buy_now';
  if (raw === 'soon' || raw === 'em_breve') return 'soon';
  if (raw === 'inactive' || raw === 'inativo') return 'inactive';
  return 'not_needed';
}

function normalizeCalcMode(
  doc: Record<string, unknown>,
  origin: PredictionOriginKey,
): PredictionCalcModeKey {
  const rawMode = readStr(doc, ['cycle_calculation_mode', 'calculation_mode']).toLowerCase();
  const rawWindow = readStr(doc, ['temporal_window_used']).toLowerCase();
  const feedbackCalibrated = doc.feedback_calibrated_cycle === true;

  if (rawMode === 'calibrated' || feedbackCalibrated) return 'calibrated';
  if (rawMode === 'normalized_ema') return 'normalized_ema';
  if (rawMode === 'burn_rate_90d' || rawWindow === 'window_90d_burn_rate') return 'burn_rate_90d';
  if (rawMode === 'seasonal_13m' || rawWindow === 'window_13m_seasonal') return 'seasonal_13m';
  if (rawMode === 'category_prior' || rawWindow === 'category_prior') return 'category_prior';
  if (rawMode === 'passive_memory' || rawWindow === 'window_passive_memory') return 'passive_memory';
  if (origin === 'basal_v6') return 'basal_v6';
  return 'category_prior';
}

function normalizeFeedbackAction(doc: Record<string, unknown>): PredictionFeedbackActionKey | null {
  const raw = readStr(doc, [
    'active_feedback_type',
    'manual_feedback',
    'last_feedback_action',
    'feedback',
  ])
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, '_');

  if (raw === 'quero_comprar' || raw === 'buy_now') return 'quero_comprar';
  if (raw === 'ainda_tenho' || raw === 'still_have') return 'ainda_tenho';
  if (raw === 'acabou_antes' || raw === 'ja_acabou' || raw === 'acabou' || raw === 'ran_out_early') {
    return 'acabou_antes';
  }
  if (raw === 'agora_nao' || raw === 'not_now') return 'agora_nao';
  if (raw === 'nao_tenho_interesse' || raw === 'not_interested') return 'nao_tenho_interesse';
  return null;
}

function extractPurchaseDateMs(doc: Record<string, unknown>): number | null {
  const iso = parseTimestampToIso(
    doc.data_compra ?? doc.data_emissao ?? doc.purchase_date ?? doc.data ?? doc.created_at,
  );
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Backtest Walk-Forward 100% conceitual sobre recompras reais consecutivas:
 * Para cada item com >= 3 datas distintas de compra, prevê cada recompra `i`
 * usando estritamente os intervalos anteriores `[0 .. i-1]` (mediana robusta,
 * clamp [3, 180] dias) e mede MAE, MedAE, viés médio e acerto na janela buy_now/soon.
 */
export function computeWalkForwardBacktest(
  bundles: ReadonlyArray<PredictionAccuracyUserRawBundle>,
): WalkForwardBacktestSummary {
  const samples: WalkForwardBacktestSample[] = [];
  const evaluatedItemKeys = new Set<string>();

  for (const bundle of bundles) {
    const compraDateById = new Map<string, number>();
    for (const c of bundle.comprasDocs) {
      const ms = extractPurchaseDateMs(c);
      if (ms !== null) compraDateById.set(c.id, ms);
    }

    // Agrupa datas reais distintas por product_type_key
    const byPtk = new Map<string, { displayName: string; dayMap: Map<string, number> }>();

    for (const item of bundle.expandedItemsDocs) {
      const ptk = readStr(item, ['product_type_key', 'canonical_product_type_key']);
      if (!ptk) continue;
      const compraId = readStr(item, ['compra_id', 'purchase_id']);
      const ms = extractPurchaseDateMs(item) ?? (compraId ? (compraDateById.get(compraId) ?? null) : null);
      if (ms === null) continue;

      const dayKey = new Date(ms).toISOString().slice(0, 10);
      const displayName =
        readStr(item, ['produto_generico', 'product_type_label', 'clean_display_name', 'descricao']) ||
        ptk;

      let group = byPtk.get(ptk);
      if (!group) {
        group = { displayName, dayMap: new Map<string, number>() };
        byPtk.set(ptk, group);
      }
      if (!group.dayMap.has(dayKey)) {
        group.dayMap.set(dayKey, ms);
      }
    }

    for (const [ptk, group] of byPtk.entries()) {
      const sortedDates = Array.from(group.dayMap.entries())
        .sort((a, b) => a[1] - b[1])
        .map(([day, ms]) => ({ day, ms }));
      if (sortedDates.length < 3) continue;

      const allIntervals: number[] = [];
      for (let i = 1; i < sortedDates.length; i += 1) {
        const currDate = sortedDates[i];
        const prevDate = sortedDates[i - 1];
        if (!currDate || !prevDate) continue;
        const diffDays = Math.round((currDate.ms - prevDate.ms) / 86_400_000);
        allIntervals.push(diffDays);
      }

      // Walk-forward nos últimos até 4 passos reais de cada item (mínimo i=2 para ter >=2 intervalos anteriores)
      const startIdx = Math.max(2, sortedDates.length - 4);
      for (let i = startIdx; i < sortedDates.length; i += 1) {
        const currDate = sortedDates[i];
        const prevDate = sortedDates[i - 1];
        const actualGap = allIntervals[i - 1];
        if (!currDate || !prevDate || actualGap === undefined) continue;
        if (actualGap < 1 || actualGap > 240) continue;

        const priorIntervals = allIntervals
          .slice(0, i - 1)
          .filter((d) => d >= 1 && d <= 240);
        if (priorIntervals.length === 0) continue;

        const rawPred = Math.round(median(priorIntervals));
        const predCycle = Math.max(3, Math.min(180, rawPred));

        const errorDays = predCycle - actualGap;
        const absErrorDays = Math.abs(errorDays);

        // Janela acionável do Motor 3.0: soon abre em max(3, 25% do ciclo) antes;
        // buy_now permanece acionável até max(7, min(45, 50% do ciclo)) após.
        const soonLeadDays = Math.max(3, Math.round(predCycle * 0.25));
        const lateGraceDays = Math.max(7, Math.min(45, Math.round(predCycle * 0.5)));

        let windowOutcome: WalkForwardBacktestSample['window_outcome'];
        if (actualGap < predCycle - soonLeadDays) {
          windowOutcome = 'early';
        } else if (actualGap > predCycle + lateGraceDays) {
          windowOutcome = 'late';
        } else {
          windowOutcome = 'hit_window';
        }

        evaluatedItemKeys.add(`${bundle.uid}::${ptk}`);
        samples.push({
          id: `${bundle.uid}__${ptk}__${currDate.day}`,
          uid: bundle.uid,
          user_label: bundle.displayName,
          product_type_key: ptk,
          display_name: group.displayName,
          previous_purchase_date: prevDate.day,
          actual_purchase_date: currDate.day,
          prior_intervals_count: priorIntervals.length,
          predicted_cycle_days: predCycle,
          actual_interval_days: actualGap,
          error_days: errorDays,
          abs_error_days: absErrorDays,
          window_outcome: windowOutcome,
          window_hit: windowOutcome === 'hit_window',
        });
      }
    }
  }

  samples.sort((a, b) => b.actual_purchase_date.localeCompare(a.actual_purchase_date));

  if (samples.length === 0) {
    return {
      evaluated_repurchases: 0,
      evaluated_items: 0,
      mae_days: null,
      medae_days: null,
      mean_bias_days: null,
      window_hit_rate_pct: null,
      early_purchase_pct: null,
      late_purchase_pct: null,
      samples: [],
    };
  }

  const absErrors = samples.map((s) => s.abs_error_days);
  const signedErrors = samples.map((s) => s.error_days);
  const hitCount = samples.filter((s) => s.window_hit).length;
  const earlyCount = samples.filter((s) => s.window_outcome === 'early').length;
  const lateCount = samples.filter((s) => s.window_outcome === 'late').length;

  return {
    evaluated_repurchases: samples.length,
    evaluated_items: evaluatedItemKeys.size,
    mae_days: round1(absErrors.reduce((acc, v) => acc + v, 0) / samples.length),
    medae_days: round1(median(absErrors)),
    mean_bias_days: round1(signedErrors.reduce((acc, v) => acc + v, 0) / samples.length),
    window_hit_rate_pct: pct(hitCount, samples.length),
    early_purchase_pct: pct(earlyCount, samples.length),
    late_purchase_pct: pct(lateCount, samples.length),
    samples: samples.slice(0, 120),
  };
}

export function buildPredictionAccuracyOverviewPayload(params: {
  bundles: ReadonlyArray<PredictionAccuracyUserRawBundle>;
  now?: Date;
  cached?: boolean;
  excludedTestUsersCount?: number;
  includeTestAccounts?: boolean;
}): PredictionAccuracyOverviewPayload {
  const nowIso = (params.now ?? new Date()).toISOString();

  const originCounts: Record<PredictionOriginKey, number> = {
    real_history: 0,
    basal_v6: 0,
  };
  const urgencyCounts: Record<PredictionUrgencyKey, number> = {
    buy_now: 0,
    soon: 0,
    not_needed: 0,
    inactive: 0,
  };
  const calcModeCounts: Record<PredictionCalcModeKey, number> = {
    normalized_ema: 0,
    burn_rate_90d: 0,
    seasonal_13m: 0,
    category_prior: 0,
    calibrated: 0,
    passive_memory: 0,
    basal_v6: 0,
  };
  const feedbackCounts: Record<PredictionFeedbackActionKey, number> = {
    quero_comprar: 0,
    ainda_tenho: 0,
    acabou_antes: 0,
    agora_nao: 0,
    nao_tenho_interesse: 0,
  };
  const anomalyCounts: Record<PredictionAnomalyCode, number> = {
    cycle_too_short: 0,
    cycle_too_long: 0,
    null_price_real_history: 0,
    mixed_units: 0,
  };

  let totalCompras = 0;
  let feedbackReflectedCount = 0;
  let feedbackCalibratedCount = 0;
  let decayedFromBuyNowCount = 0;
  let anomaliesItemsCount = 0;

  const items: PredictionAuditItemRow[] = [];
  const usersSummary: PredictionAccuracyOverviewPayload['users'] = [];

  for (const bundle of params.bundles) {
    totalCompras += bundle.comprasDocs.length;
    let userReal = 0;
    let userBasal = 0;
    let userAnomalies = 0;
    let userFeedback = 0;
    let userDecayed = 0;

    for (const doc of bundle.metricsDocs) {
      const origin = normalizeOrigin(doc);
      const urgency = normalizeUrgency(doc);
      const calcMode = normalizeCalcMode(doc, origin);
      const cycleDays = readNum(doc, ['ciclo_medio_dias', 'estimated_cycle_days', 'average_cycle_days']);
      const daysUntilNext = readNum(doc, [
        'days_until_next_purchase',
        'dias_para_proxima_compra',
        'days_until_next',
      ]);
      const lastUnitPrice = readNum(doc, ['last_unit_price', 'ultimo_preco', 'unit_price']);
      const purchaseCount = Math.max(0, Math.trunc(readNum(doc, ['purchase_count', 'total_purchases']) ?? 0));
      const hasMixedUnits = doc.has_mixed_units === true;
      const feedbackAction = normalizeFeedbackAction(doc);
      const feedbackCalibrated = doc.feedback_calibrated_cycle === true;
      const decayedFromBuyNow = doc.decayed_from_buy_now === true;
      const decayReason = readStr(doc, ['decay_reason']) || null;

      originCounts[origin] += 1;
      urgencyCounts[urgency] += 1;
      calcModeCounts[calcMode] += 1;

      if (origin === 'real_history') userReal += 1;
      else userBasal += 1;

      if (feedbackAction) {
        feedbackCounts[feedbackAction] += 1;
        feedbackReflectedCount += 1;
        userFeedback += 1;
      } else if (feedbackCalibrated) {
        feedbackReflectedCount += 1;
        userFeedback += 1;
      }
      if (feedbackCalibrated) feedbackCalibratedCount += 1;
      if (decayedFromBuyNow) {
        decayedFromBuyNowCount += 1;
        userDecayed += 1;
      }

      const itemAnomalies: PredictionAnomalyCode[] = [];
      if (cycleDays !== null && cycleDays < 3) {
        itemAnomalies.push('cycle_too_short');
        anomalyCounts.cycle_too_short += 1;
      }
      if (cycleDays !== null && cycleDays > 180) {
        itemAnomalies.push('cycle_too_long');
        anomalyCounts.cycle_too_long += 1;
      }
      if (origin === 'real_history' && (lastUnitPrice === null || lastUnitPrice <= 0)) {
        itemAnomalies.push('null_price_real_history');
        anomalyCounts.null_price_real_history += 1;
      }
      if (hasMixedUnits) {
        itemAnomalies.push('mixed_units');
        anomalyCounts.mixed_units += 1;
      }

      if (itemAnomalies.length > 0) {
        anomaliesItemsCount += 1;
        userAnomalies += 1;
      }

      const ptk = readStr(doc, ['product_type_key']) || doc.id;
      const displayName =
        readStr(doc, ['produto_generico', 'product_type_label', 'clean_display_name']) || ptk;

      items.push({
        id: `${bundle.uid}__${doc.id}`,
        uid: bundle.uid,
        user_label: bundle.displayName,
        product_type_key: ptk,
        display_name: displayName,
        categoria_macro: readStr(doc, ['categoria_macro']) || 'Não classificado',
        onde_guardamos_efetivo: readStr(doc, ['onde_guardamos_efetivo']) || 'Despensa/Armário',
        origem: origin,
        urgency_status: urgency,
        calc_mode: calcMode,
        ciclo_medio_dias: cycleDays !== null ? round1(cycleDays) : null,
        days_until_next: daysUntilNext !== null ? round1(daysUntilNext) : null,
        last_unit_price: lastUnitPrice !== null ? Math.round(lastUnitPrice * 100) / 100 : null,
        purchase_count: purchaseCount,
        has_mixed_units: hasMixedUnits,
        active_feedback_type: feedbackAction,
        feedback_calibrated_cycle: feedbackCalibrated,
        decayed_from_buy_now: decayedFromBuyNow,
        decay_reason: decayReason,
        last_purchase_date: parseTimestampToIso(doc.last_purchase_date),
        next_purchase_date: parseTimestampToIso(doc.next_purchase_date ?? doc.proxima_compra),
        anomalies: itemAnomalies,
        anomaly_labels: itemAnomalies.map((code) => ANOMALY_LABELS[code]),
        has_anomaly: itemAnomalies.length > 0,
        raw: {
          uid: bundle.uid,
          user_label: bundle.displayName,
          doc_id: doc.id,
          anomalies: itemAnomalies,
          ...doc,
        },
      });
    }

    usersSummary.push({
      uid: bundle.uid,
      display_name: bundle.displayName,
      is_test: bundle.isTest === true,
      compras_total: bundle.comprasDocs.length,
      metrics_total: bundle.metricsDocs.length,
      real_history_count: userReal,
      basal_v6_count: userBasal,
      anomalies_count: userAnomalies,
      feedback_count: userFeedback,
      decayed_count: userDecayed,
    });
  }

  usersSummary.sort((a, b) => b.metrics_total - a.metrics_total || a.display_name.localeCompare(b.display_name, 'pt-BR'));

  // Ordena itens priorizando anomalias primeiro, depois buy_now/soon
  const urgencyRank: Record<PredictionUrgencyKey, number> = {
    buy_now: 0,
    soon: 1,
    not_needed: 2,
    inactive: 3,
  };
  items.sort((a, b) => {
    if (a.has_anomaly !== b.has_anomaly) return a.has_anomaly ? -1 : 1;
    if (b.anomalies.length !== a.anomalies.length) return b.anomalies.length - a.anomalies.length;
    if (urgencyRank[a.urgency_status] !== urgencyRank[b.urgency_status]) {
      return urgencyRank[a.urgency_status] - urgencyRank[b.urgency_status];
    }
    return a.display_name.localeCompare(b.display_name, 'pt-BR');
  });

  const totalMetrics = items.length;
  const decayDenom = urgencyCounts.buy_now + decayedFromBuyNowCount;
  const backtest = computeWalkForwardBacktest(params.bundles);

  return {
    ok: true,
    generated_at: nowIso,
    cached: params.cached === true,
    summary: {
      active_users_count: params.bundles.filter((b) => b.metricsDocs.length > 0 || b.comprasDocs.length > 0).length,
      excluded_test_users_count: params.excludedTestUsersCount ?? 0,
      include_test_accounts: params.includeTestAccounts === true,
      total_metrics: totalMetrics,
      total_compras: totalCompras,
      real_history_count: originCounts.real_history,
      real_history_pct: pct(originCounts.real_history, totalMetrics),
      basal_v6_count: originCounts.basal_v6,
      basal_v6_pct: pct(originCounts.basal_v6, totalMetrics),
      feedback_reflected_count: feedbackReflectedCount,
      feedback_reflected_pct: pct(feedbackReflectedCount, totalMetrics),
      feedback_calibrated_count: feedbackCalibratedCount,
      decayed_from_buy_now_count: decayedFromBuyNowCount,
      decay_rate_pct: pct(decayedFromBuyNowCount, decayDenom),
      anomalies_items_count: anomaliesItemsCount,
      anomalies_rate_pct: pct(anomaliesItemsCount, totalMetrics),
    },
    distributions: {
      by_origin: [
        {
          key: 'real_history',
          label: 'Histórico Real (NFs)',
          count: originCounts.real_history,
          pct: pct(originCounts.real_history, totalMetrics),
        },
        {
          key: 'basal_v6',
          label: 'Perfil Basal v6',
          count: originCounts.basal_v6,
          pct: pct(originCounts.basal_v6, totalMetrics),
        },
      ],
      by_urgency: (['buy_now', 'soon', 'not_needed', 'inactive'] as const).map((key) => ({
        key,
        label: URGENCY_LABELS[key],
        count: urgencyCounts[key],
        pct: pct(urgencyCounts[key], totalMetrics),
      })),
      by_calc_mode: (
        [
          'normalized_ema',
          'burn_rate_90d',
          'seasonal_13m',
          'category_prior',
          'calibrated',
          'passive_memory',
          'basal_v6',
        ] as const
      ).map((key) => ({
        key,
        label: CALC_MODE_LABELS[key],
        count: calcModeCounts[key],
        pct: pct(calcModeCounts[key], totalMetrics),
      })),
      by_feedback_action: (
        ['quero_comprar', 'ainda_tenho', 'acabou_antes', 'agora_nao', 'nao_tenho_interesse'] as const
      ).map((key) => ({
        key,
        label: FEEDBACK_LABELS[key],
        count: feedbackCounts[key],
        pct_of_feedback: pct(feedbackCounts[key], feedbackReflectedCount),
      })),
      by_anomaly_code: (
        ['cycle_too_short', 'cycle_too_long', 'null_price_real_history', 'mixed_units'] as const
      ).map((key) => ({
        key,
        label: ANOMALY_LABELS[key],
        count: anomalyCounts[key],
      })),
    },
    backtest,
    users: usersSummary,
    items: items.slice(0, 800),
  };
}

export class FirestorePredictionAccuracyStore implements PredictionAccuracyStore {
  private readonly dbFactory: () => Firestore;

  constructor(dbFactory: () => Firestore = getDb) {
    this.dbFactory = dbFactory;
  }

  async listActiveUserBundles(limit = 120): Promise<PredictionAccuracyUserRawBundle[]> {
    const db = this.dbFactory();
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const usersSnap = await db.collection('users').limit(safeLimit).get();

    const bundles = await Promise.all(
      usersSnap.docs.map(async (userSnap): Promise<PredictionAccuracyUserRawBundle> => {
        const uid = userSnap.id;
        const userData = (userSnap.data() as Record<string, unknown> | undefined) ?? {};
        const displayName =
          readStr(userData, ['displayName', 'display_name', 'name', 'nome']) ||
          `Usuário ${uid.slice(0, 6)}`;
        const userRef = db.collection('users').doc(uid);

        const [metricsSnap, comprasSnap, expandedSnap] = await Promise.all([
          userRef.collection('metricas_previsoes').limit(350).get().catch(() => null),
          userRef.collection('compras').limit(150).get().catch(() => null),
          userRef.collection('itens_expandidos').limit(1200).get().catch(() => null),
        ]);

        return {
          uid,
          displayName,
          isTest: userData.is_test === true,
          metricsDocs: (metricsSnap?.docs ?? []).map((d) => ({
            id: d.id,
            ...((d.data() as Record<string, unknown> | undefined) ?? {}),
          })),
          comprasDocs: (comprasSnap?.docs ?? []).map((d) => ({
            id: d.id,
            ...((d.data() as Record<string, unknown> | undefined) ?? {}),
          })),
          expandedItemsDocs: (expandedSnap?.docs ?? []).map((d) => ({
            id: d.id,
            ...((d.data() as Record<string, unknown> | undefined) ?? {}),
          })),
        };
      }),
    );

    return bundles;
  }
}

export class InMemoryPredictionAccuracyStore implements PredictionAccuracyStore {
  public bundles: PredictionAccuracyUserRawBundle[] = [];
  public readCount = 0;

  async listActiveUserBundles(): Promise<PredictionAccuracyUserRawBundle[]> {
    this.readCount += 1;
    return structuredClone(this.bundles);
  }
}

function getConfiguredApiToken(override?: string): string | null {
  const raw = override !== undefined ? override : (process.env.RECOMPRA_API_TOKEN ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function timingSafeMatches(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function extractBearerToken(req: Request): string | null {
  const auth = req.header('authorization')?.trim() ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : null;
}

async function defaultListAdminUsers(): Promise<AdminUserRbacRecord[]> {
  try {
    const db = getDb();
    const snap = await db.collection('admin_users').limit(200).get();
    if (snap.docs.length === 0) {
      return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
    }
    return snap.docs.map((doc) => {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      const email =
        typeof data.email === 'string' && data.email.trim().length > 0
          ? data.email.trim()
          : doc.id;
      const role = typeof data.role === 'string' ? data.role.trim() : 'viewer';
      return { email, role, active: data.active !== false };
    });
  } catch {
    return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
  }
}

export function createAdminPredictionAccuracyRouter(deps?: PredictionAccuracyRoutesDeps): Router {
  const router = express.Router();
  const store = deps?.store ?? new FirestorePredictionAccuracyStore();
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;
  const cacheTtlMs = deps?.cacheTtlMs ?? PREDICTION_ACCURACY_CACHE_TTL_MS;
  const nowFn = deps?.nowFn ?? (() => new Date());

  const cachedOverviewsByKey = new Map<
    string,
    { expiresAtMs: number; payload: PredictionAccuracyOverviewPayload }
  >();

  const requireAdminBearer = (req: Request, res: Response, next: NextFunction): void => {
    if (hasVerifiedSuperAdminSession(req)) {
      next();
      return;
    }
    const expected = getConfiguredApiToken(deps?.apiToken);
    if (!expected) {
      next();
      return;
    }
    const provided = extractBearerToken(req);
    if (!provided || !timingSafeMatches(provided, expected)) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Token Bearer (RECOMPRA_API_TOKEN) ausente ou inválido.',
        },
      });
      return;
    }
    next();
  };

  const requireSuperAdminRbac = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const adminUsers = await listAdminUsers();
      const requestedEmail = req.header('x-admin-email')?.trim().toLowerCase() ?? '';
      if (requestedEmail) {
        const matched = adminUsers.find(
          (u) => u.email.toLowerCase() === requestedEmail && u.active,
        );
        if (!matched || matched.role !== 'super_admin') {
          res.status(403).json({
            ok: false,
            error: {
              code: 'FORBIDDEN',
              message: 'Acesso restrito a administradores com perfil super_admin.',
            },
          });
          return;
        }
      } else {
        const hasSuperAdmin = adminUsers.some((u) => u.role === 'super_admin' && u.active);
        if (!hasSuperAdmin) {
          res.status(403).json({
            ok: false,
            error: {
              code: 'FORBIDDEN',
              message: 'Nenhum perfil super_admin ativo encontrado na política RBAC.',
            },
          });
          return;
        }
      }
      next();
    } catch {
      res.status(503).json({
        ok: false,
        error: {
          code: 'RBAC_UNAVAILABLE',
          message: 'Não foi possível validar o perfil RBAC no Firestore.',
        },
      });
    }
  };

  router.get(
    '/predictions/accuracy-overview',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const includeTest =
          req.query.include_test === '1' ||
          req.query.include_test === 'true' ||
          req.query.include_test_accounts === '1' ||
          req.query.include_test_accounts === 'true';
        const rawUid = typeof req.query.uid === 'string' ? req.query.uid.trim() : '';
        const filterUid = rawUid && /^[a-zA-Z0-9._:@-]{1,128}$/.test(rawUid) ? rawUid : null;
        const rawExclude =
          typeof req.query.exclude_uids === 'string' ? req.query.exclude_uids : '';
        const excludeUids = Array.from(
          new Set(
            rawExclude
              .split(',')
              .map((s) => s.trim())
              .filter((s) => /^[a-zA-Z0-9._:@-]{1,128}$/.test(s)),
          ),
        ).sort();
        const excludeSet = new Set(excludeUids);
        const cacheKey = `${filterUid ?? '*'}|${excludeUids.join(',')}|${includeTest ? '1' : '0'}`;

        const now = nowFn();
        const cachedEntry = cachedOverviewsByKey.get(cacheKey);
        if (!force && cachedEntry && now.getTime() < cachedEntry.expiresAtMs) {
          res.status(200).json({ ...cachedEntry.payload, cached: true });
          return;
        }

        const allBundles = await store.listActiveUserBundles(120);
        let excludedTestUsersCount = 0;
        const filteredBundles = allBundles.filter((bundle) => {
          if (filterUid && bundle.uid !== filterUid) return false;
          if (excludeSet.has(bundle.uid)) return false;
          if (!includeTest && bundle.isTest === true) {
            excludedTestUsersCount += 1;
            return false;
          }
          return true;
        });

        const payload = buildPredictionAccuracyOverviewPayload({
          bundles: filteredBundles,
          now,
          cached: false,
          excludedTestUsersCount,
          includeTestAccounts: includeTest,
        });
        cachedOverviewsByKey.set(cacheKey, {
          expiresAtMs: now.getTime() + cacheTtlMs,
          payload,
        });
        res.status(200).json(payload);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'PREDICTION_ACCURACY_OVERVIEW_FAILED',
            message:
              err instanceof Error
                ? err.message
                : 'Não foi possível carregar o painel de Previsão & Acurácia.',
          },
        });
      }
    },
  );

  return router;
}
