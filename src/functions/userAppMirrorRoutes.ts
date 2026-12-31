import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  parseHouseholdBasalProfile,
  parseTimestampToIso,
  type HouseholdBasalSummaryV6,
} from '../services/householdBasalProfileService.ts';
import {
  classifyProbabilityBand,
  classifyProbabilityBandV2,
  computeHouseTripHorizonDays,
  type ForecastHistoryEntry,
  type NetVolumeUnit,
  type PredictionBasis,
  type ProbabilityBand,
  type ProbabilityBandV2,
} from '../engines/repurchase.ts';
import { isValidCanonicalProductTypeKey } from '../engines/taxonomy.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';
import {
  buildDefaultUserTierMatrix,
  evaluateUserTier,
  type UserTierProfile,
} from '../services/userTierService.ts';
import { resolveQuoteSessionSummaryFields } from '../services/receiptQuoteMatchService.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';
export const DEFAULT_APP_MIRROR_CACHE_TTL_MS = 45_000;
export const DEFAULT_USER_LIST_CACHE_TTL_MS = 60_000;
export const DEFAULT_TAXONOMY_CACHE_TTL_MS = 60_000;

export interface AdminUserDirectoryEntry {
  uid: string;
  display_name: string;
  email: string | null;
  legal_consent_accepted: boolean;
  is_test?: boolean;
  updated_at: string | null;
  tier_profile?: UserTierProfile | null;
}

export interface AppMirrorRoomStockSummary {
  room: string;
  total: number;
  ok_count: number;
  soon_count: number;
  buy_now_count: number;
  inactive_count: number;
  stock_health_pct: number;
}

export interface AppMirrorMetricItem {
  id: string;
  product_type_key: string;
  display_name: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: string;
  prediction_origin: 'real_history' | 'basal_v6';
  urgency_status: 'buy_now' | 'soon' | 'not_needed' | 'inactive';
  ciclo_medio_dias: number | null;
  days_until_next: number | null;
  repurchase_probability: number | null;
  probability_band: ProbabilityBand | null;
  probability_band_v2?: ProbabilityBandV2 | null;
  prediction_basis?: PredictionBasis;
  daily_household_consumption?: number | null;
  daily_household_consumption_unit?: NetVolumeUnit | null;
  max_shelf_life_days?: number | null;
  shelf_life_capped?: boolean;
  household_consumption_factor?: number;
  forecast_history?: ForecastHistoryEntry[];
  house_trip_horizon_days: number | null;
  agora_nao_consecutive_votes: number;
  snoozed_until: string | null;
  total_purchases: number;
  last_purchase_date: string | null;
  next_expected_date: string | null;
  recalculated_at: string | null;
  brand: string | null;
  image_url: string | null;
  manual_feedback: string | null;
  feedback_updated_at: string | null;
  preference_excluded: boolean;
  preference_custom_cycle_days: number | null;
  preference_is_spot: boolean;
  raw: Record<string, unknown>;
}

export interface AppMirrorPurchaseEntry {
  id: string;
  estabelecimento: string;
  data_emissao: string | null;
  created_at: string | null;
  valor_total: number | null;
  total_itens: number;
  source: string;
  sefaz_fiscal_source: string | null;
  chave_acesso: string | null;
  linked_quote_id?: string | null;
  quote_match_rate?: number | null;
  raw: Record<string, unknown>;
}

export interface AppMirrorFeedbackEntry {
  id: string;
  product_type_key: string;
  action: string;
  updated_at: string | null;
  raw: Record<string, unknown>;
}

export interface AppMirrorPreferenceEntry {
  id: string;
  product_type_key: string;
  excluded_from_house: boolean;
  custom_cycle_days: number | null;
  is_spot: boolean;
  updated_at: string | null;
  raw: Record<string, unknown>;
}

export interface AppMirrorSessionEntry {
  id: string;
  status: string;
  supermarket: string | null;
  total_items: number;
  total_value: number | null;
  updated_at: string | null;
  linked_nf_id?: string | null;
  match_rate?: number | null;
  matched_items_count?: number | null;
  quoted_items_count?: number | null;
  actual_market?: string | null;
  linked_at?: string | null;
  raw: Record<string, unknown>;
}

export interface UserAppMirrorPayload {
  ok: true;
  read_only: true;
  generated_at: string;
  cached: boolean;
  user: {
    uid: string;
    display_name: string;
    email: string | null;
    legal_consent_accepted: boolean;
    is_test: boolean;
    selectedInterests: string[];
    selectedInterestsUpdatedAt: string | null;
    created_at: string | null;
    updated_at: string | null;
    tier_profile: UserTierProfile;
    auto_computed_level: number;
    raw: Record<string, unknown>;
  };
  household_profile: {
    has_profile: boolean;
    summary: HouseholdBasalSummaryV6 | null;
    raw: Record<string, unknown> | null;
  };
  counts: {
    metrics_total: number;
    metrics_real_history: number;
    metrics_basal_v6: number;
    buy_now: number;
    soon: number;
    not_needed: number;
    inactive: number;
    compras_total: number;
    feedback_total: number;
    item_preferences_total: number;
    shopping_sessions_total: number;
    house_health_score: number;
    house_trip_horizon_days: number | null;
  };
  rooms_summary: AppMirrorRoomStockSummary[];
  metrics: AppMirrorMetricItem[];
  recent_compras: AppMirrorPurchaseEntry[];
  recent_feedback: AppMirrorFeedbackEntry[];
  item_preferences: AppMirrorPreferenceEntry[];
  recent_sessions: AppMirrorSessionEntry[];
}

export interface UserAppMirrorRawSnapshot {
  userDoc: (Record<string, unknown> & { id: string }) | null;
  householdProfileDoc: Record<string, unknown> | null;
  metricsDocs: Array<Record<string, unknown> & { id: string }>;
  comprasDocs: Array<Record<string, unknown> & { id: string }>;
  feedbackDocs: Array<Record<string, unknown> & { id: string }>;
  itemPreferenceDocs: Array<Record<string, unknown> & { id: string }>;
  shoppingSessionDocs: Array<Record<string, unknown> & { id: string }>;
  productTaxonomyDocs?: Array<Record<string, unknown> & { id: string }>;
}

export interface UserAppMirrorStore {
  listUsers(limit?: number): Promise<AdminUserDirectoryEntry[]>;
  getUserSnapshot(uid: string): Promise<UserAppMirrorRawSnapshot>;
}

export interface UserAppMirrorRoutesDeps {
  store?: UserAppMirrorStore;
  apiToken?: string;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  cacheTtlMs?: number;
  nowFn?: () => Date;
}

function readStr(obj: Record<string, unknown> | null | undefined, keys: ReadonlyArray<string>): string {
  if (!obj) return '';
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return '';
}

function readNum(obj: Record<string, unknown> | null | undefined, keys: ReadonlyArray<string>): number | null {
  if (!obj) return null;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim().length > 0) {
      const parsed = Number(v.replace(',', '.').trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function normalizeCanonicalRoomLabel(raw: string): string {
  const clean = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  if (!clean) return 'Despensa/Armário';
  if (clean.includes('freezer') || clean.includes('congel')) return 'Freezer';
  if (clean.includes('geladeira') || clean.includes('frigo') || clean.includes('adega')) {
    return 'Geladeira';
  }
  if (clean.includes('fruteira') || clean.includes('bancada')) return 'Bancada/Fruteira';
  if (clean.includes('banheiro') || clean.includes('lavabo')) return 'Banheiro';
  if (clean.includes('servico') || clean.includes('lavanderia')) return 'Área de Serviço';
  if (clean.includes('pet')) return 'Espaço Pet';
  if (clean.includes('despensa') || clean.includes('armario') || clean.includes('cozinha')) {
    return 'Despensa/Armário';
  }
  return raw.trim();
}

function normalizeUrgencyStatus(raw: unknown): 'buy_now' | 'soon' | 'not_needed' | 'inactive' {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'buy_now' || s === 'critical' || s === 'urgent' || s === 'comprar_agora') {
    return 'buy_now';
  }
  if (s === 'soon' || s === 'warning' || s === 'acabando' || s === 'em_breve') {
    return 'soon';
  }
  if (s === 'inactive' || s === 'excluded' || s === 'blocked' || s === 'suppressed') {
    return 'inactive';
  }
  return 'not_needed';
}

function detectPredictionOrigin(doc: Record<string, unknown>): 'real_history' | 'basal_v6' {
  const explicit = readStr(doc, [
    'prediction_origin',
    'origin',
    'source',
    'origem_previsao',
    'data_source',
  ]).toLowerCase();
  if (explicit.includes('basal') || explicit.includes('onboarding') || explicit.includes('cold_start')) {
    return 'basal_v6';
  }
  const totalPurchases = readNum(doc, ['total_purchases', 'purchase_count', 'qtd_compras']) ?? 0;
  if (doc.is_basal === true || doc.isBasal === true || totalPurchases <= 0) {
    return 'basal_v6';
  }
  return 'real_history';
}

function serializePlainFirestoreValue(val: unknown, depth = 0): unknown {
  if (depth > 5 || val === null || val === undefined) return val ?? null;
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val;
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) {
    return val.slice(0, 120).map((entry) => serializePlainFirestoreValue(entry, depth + 1));
  }
  if (typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (typeof rec.toDate === 'function') {
      try {
        return (rec.toDate as () => Date)().toISOString();
      } catch {
        return null;
      }
    }
    if (typeof rec._seconds === 'number') {
      return new Date(rec._seconds * 1000).toISOString();
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      out[k] = serializePlainFirestoreValue(v, depth + 1);
    }
    return out;
  }
  return String(val);
}

/**
 * Store Firestore estritamente SOMENTE LEITURA para o Espelho do App.
 * Realiza leituras sob demanda exclusivamente para o `uid` selecionado, com limites rígidos.
 */
export class FirestoreUserAppMirrorStore implements UserAppMirrorStore {
  private readonly db: Firestore;
  private taxonomyCache: {
    expiresAtMs: number;
    docs: Array<Record<string, unknown> & { id: string }>;
  } | null = null;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  private async getCachedProductTaxonomy(): Promise<Array<Record<string, unknown> & { id: string }>> {
    const nowMs = Date.now();
    if (this.taxonomyCache && this.taxonomyCache.expiresAtMs > nowMs) {
      return this.taxonomyCache.docs;
    }
    const snap = await this.db
      .collection('product_taxonomy')
      .get()
      .catch(() => null);
    const docs =
      snap?.docs.map((d) => ({
        id: d.id,
        ...((d.data() as Record<string, unknown>) ?? {}),
      })) ?? [];
    this.taxonomyCache = {
      expiresAtMs: nowMs + DEFAULT_TAXONOMY_CACHE_TTL_MS,
      docs,
    };
    return docs;
  }

  async listUsers(limit = 100): Promise<AdminUserDirectoryEntry[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const snap = await this.db.collection('users').limit(safeLimit).get();
    return snap.docs
      .map((doc) => {
        const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
        const displayName =
          readStr(data, ['displayName', 'display_name', 'name', 'nome']) ||
          readStr(data, ['email']) ||
          doc.id;
        const email = readStr(data, ['email']) || null;
        const consentObj =
          data.legalConsent && typeof data.legalConsent === 'object'
            ? (data.legalConsent as Record<string, unknown>)
            : null;
        const legalAccepted =
          data.legalConsentAccepted === true ||
          consentObj?.accepted === true ||
          Boolean(readStr(consentObj, ['acceptedAt', 'accepted_at', 'version']));

        const rawTier =
          data.tier_profile && typeof data.tier_profile === 'object' && !Array.isArray(data.tier_profile)
            ? (data.tier_profile as UserTierProfile)
            : null;

        return {
          uid: doc.id,
          display_name: displayName,
          email,
          legal_consent_accepted: legalAccepted,
          is_test: data.is_test === true,
          updated_at:
            parseTimestampToIso(data.updatedAt ?? data.updated_at ?? data.lastLoginAt ?? data.createdAt) ??
            null,
          ...(rawTier ? { tier_profile: rawTier } : {}),
        };
      })
      .sort((a, b) => a.display_name.localeCompare(b.display_name, 'pt-BR'));
  }

  async getUserSnapshot(uid: string): Promise<UserAppMirrorRawSnapshot> {
    const userRef = this.db.collection('users').doc(uid);

    const [
      userSnap,
      profileCurrentSnap,
      metricsSnap,
      comprasSnap,
      feedbackSnap,
      prefsSnap,
      sessionsByUserIdSnap,
      sessionsByUidSnap,
      userSubSessionsSnap,
      productTaxonomyDocs,
    ] = await Promise.all([
      userRef.get(),
      userRef.collection('household_profile').doc('current').get().catch(() => null),
      userRef.collection('metricas_previsoes').limit(300).get().catch(() => null),
      userRef.collection('compras').limit(150).get().catch(() => null),
      userRef.collection('feedback').limit(200).get().catch(() => null),
      userRef.collection('item_preferences').limit(300).get().catch(() => null),
      this.db
        .collection('audit_shopping_sessions')
        .where('userId', '==', uid)
        .limit(20)
        .get()
        .catch(() => null),
      this.db
        .collection('audit_shopping_sessions')
        .where('uid', '==', uid)
        .limit(20)
        .get()
        .catch(() => null),
      userRef
        .collection('audit_shopping_sessions')
        .limit(20)
        .get()
        .catch(() => null),
      this.getCachedProductTaxonomy(),
    ]);

    const userDoc: (Record<string, unknown> & { id: string }) | null = userSnap.exists
      ? { ...((userSnap.data() as Record<string, unknown>) ?? {}), id: userSnap.id }
      : null;

    let householdProfileDoc: Record<string, unknown> | null =
      profileCurrentSnap && profileCurrentSnap.exists
        ? ((profileCurrentSnap.data() as Record<string, unknown>) ?? null)
        : null;

    if (!householdProfileDoc && userDoc) {
      const embedded =
        (userDoc.household_profile as Record<string, unknown> | undefined) ??
        (userDoc.householdProfile as Record<string, unknown> | undefined);
      if (embedded && typeof embedded === 'object' && !Array.isArray(embedded)) {
        householdProfileDoc = embedded;
      }
    }

    const sessionMap = new Map<string, Record<string, unknown> & { id: string }>();
    for (const snap of [sessionsByUserIdSnap, sessionsByUidSnap, userSubSessionsSnap]) {
      if (!snap) continue;
      for (const d of snap.docs) {
        if (!sessionMap.has(d.id)) {
          sessionMap.set(d.id, { id: d.id, ...((d.data() as Record<string, unknown>) ?? {}) });
        }
      }
    }

    return {
      userDoc,
      householdProfileDoc,
      metricsDocs:
        metricsSnap?.docs.map((d) => ({
          id: d.id,
          ...((d.data() as Record<string, unknown>) ?? {}),
        })) ?? [],
      comprasDocs:
        comprasSnap?.docs.map((d) => ({
          id: d.id,
          ...((d.data() as Record<string, unknown>) ?? {}),
        })) ?? [],
      feedbackDocs:
        feedbackSnap?.docs.map((d) => ({
          id: d.id,
          ...((d.data() as Record<string, unknown>) ?? {}),
        })) ?? [],
      itemPreferenceDocs:
        prefsSnap?.docs.map((d) => ({
          id: d.id,
          ...((d.data() as Record<string, unknown>) ?? {}),
        })) ?? [],
      shoppingSessionDocs: Array.from(sessionMap.values()).slice(0, 20),
      productTaxonomyDocs,
    };
  }
}

/**
 * Store em memória determinístico para testes unitários do Espelho do App.
 */
export class InMemoryUserAppMirrorStore implements UserAppMirrorStore {
  public readonly snapshots = new Map<string, UserAppMirrorRawSnapshot>();
  public readonly directory: AdminUserDirectoryEntry[] = [];
  public readCount = 0;

  constructor(initial?: {
    directory?: AdminUserDirectoryEntry[];
    snapshots?: Record<string, UserAppMirrorRawSnapshot>;
  }) {
    if (initial?.directory) {
      this.directory.push(...initial.directory.map((entry) => structuredClone(entry)));
    }
    if (initial?.snapshots) {
      for (const [uid, snap] of Object.entries(initial.snapshots)) {
        this.snapshots.set(uid, structuredClone(snap));
      }
    }
  }

  async listUsers(limit = 100): Promise<AdminUserDirectoryEntry[]> {
    return this.directory.slice(0, limit).map((e) => structuredClone(e));
  }

  async getUserSnapshot(uid: string): Promise<UserAppMirrorRawSnapshot> {
    this.readCount += 1;
    const found = this.snapshots.get(uid);
    if (!found) {
      return {
        userDoc: null,
        householdProfileDoc: null,
        metricsDocs: [],
        comprasDocs: [],
        feedbackDocs: [],
        itemPreferenceDocs: [],
        shoppingSessionDocs: [],
      };
    }
    return structuredClone(found);
  }
}

export function buildUserAppMirrorPayload(
  uid: string,
  snapshot: UserAppMirrorRawSnapshot,
  nowIso: string,
  cached: boolean,
): UserAppMirrorPayload {
  const userDoc: Record<string, unknown> & { id: string } = snapshot.userDoc ?? { id: uid };
  const displayName =
    readStr(userDoc, ['displayName', 'display_name', 'name', 'nome']) ||
    readStr(userDoc, ['email']) ||
    uid;
  const email = readStr(userDoc, ['email']) || null;
  const consentObj =
    userDoc.legalConsent && typeof userDoc.legalConsent === 'object'
      ? (userDoc.legalConsent as Record<string, unknown>)
      : null;
  const legalConsentAccepted =
    userDoc.legalConsentAccepted === true ||
    consentObj?.accepted === true ||
    Boolean(readStr(consentObj, ['acceptedAt', 'accepted_at', 'version']));

  const rawSelectedInterests = userDoc.selectedInterests ?? userDoc.selected_interests;
  const selectedInterests: string[] = [];
  const seenInterests = new Set<string>();
  if (Array.isArray(rawSelectedInterests)) {
    for (const item of rawSelectedInterests) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seenInterests.has(key)) continue;
      seenInterests.add(key);
      selectedInterests.push(trimmed);
    }
  }
  const selectedInterestsUpdatedAt = parseTimestampToIso(
    userDoc.selectedInterestsUpdatedAt ?? userDoc.selected_interests_updated_at,
  );

  const parsedBasal = parseHouseholdBasalProfile(snapshot.householdProfileDoc);

  const parseIsoMs = (iso: string | null): number => {
    if (!iso) return 0;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : 0;
  };

  // Resolver conceitual guiado exclusivamente pela `product_taxonomy` ativa (sem nomes hardcoded)
  const normalizeLookupToken = (raw: string): string =>
    raw
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  const activeTaxonomyKeys = new Set<string>();
  const byCanonicalLower = new Map<string, string>();
  const bySanitizedId = new Map<string, string>();
  const byLabelCandidates = new Map<string, Set<string>>();

  for (const tax of snapshot.productTaxonomyDocs ?? []) {
    if (tax.active === false) continue;
    const ptk = (readStr(tax, ['product_type_key', 'productTypeKey']) || tax.id).trim().toLowerCase();
    if (!ptk || !isValidCanonicalProductTypeKey(ptk)) continue;
    activeTaxonomyKeys.add(ptk);
    byCanonicalLower.set(ptk, ptk);
    bySanitizedId.set(sanitizeFirestoreDocId(ptk).toLowerCase(), ptk);
    const singleUnderscore = ptk.replace(/__/g, '_');
    if (!bySanitizedId.has(singleUnderscore)) {
      bySanitizedId.set(singleUnderscore, ptk);
    }
    const leafSlug = (ptk.split('__')[1] ?? '').replace(/_/g, ' ');
    const labels = [
      readStr(tax, ['produto_generico']),
      readStr(tax, ['product_type_label']),
      leafSlug,
    ];
    for (const lbl of labels) {
      const token = normalizeLookupToken(lbl);
      if (token.length < 3) continue;
      const bucket = byLabelCandidates.get(token) ?? new Set<string>();
      bucket.add(ptk);
      byLabelCandidates.set(token, bucket);
    }
  }

  const uniqueLabelToCanonical = new Map<string, string>();
  for (const [token, set] of byLabelCandidates.entries()) {
    if (set.size === 1) {
      uniqueLabelToCanonical.set(token, Array.from(set)[0]!);
    }
  }
  const strictTaxonomyFilter = activeTaxonomyKeys.size > 0;

  const resolveActiveSignalKey = (candidates: ReadonlyArray<string>): string | null => {
    for (const raw of candidates) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const stripped = trimmed.replace(/^pref_/i, '').trim();
      const lower = stripped.toLowerCase();
      if (byCanonicalLower.has(lower)) return byCanonicalLower.get(lower)!;
      if (!strictTaxonomyFilter && isValidCanonicalProductTypeKey(lower)) return lower;
      if (bySanitizedId.has(lower)) return bySanitizedId.get(lower)!;
      const token = normalizeLookupToken(stripped);
      if (token && uniqueLabelToCanonical.has(token)) {
        return uniqueLabelToCanonical.get(token)!;
      }
    }
    if (!strictTaxonomyFilter) {
      const fallback = candidates.find((c) => c.trim().length > 0)?.trim();
      return fallback ? fallback.toLowerCase() : null;
    }
    return null;
  };

  // Indexa feedback filtrado por `product_taxonomy` ativa e ordenado do mais recente para o mais antigo
  const feedbackByKey = new Map<string, AppMirrorFeedbackEntry>();
  const recentFeedback: AppMirrorFeedbackEntry[] = [];
  for (const doc of snapshot.feedbackDocs) {
    const resolvedKey = resolveActiveSignalKey([
      readStr(doc, ['product_type_key', 'productTypeKey']),
      readStr(doc, ['itemKey', 'item_key', 'key']),
      readStr(doc, ['produtoGenerico', 'produto_generico', 'product_type_label']),
      doc.id,
    ]);
    if (!resolvedKey) continue;

    const action =
      readStr(doc, ['acao', 'action', 'feedback', 'status', 'manual_feedback', 'type']) || 'registrado';
    const updatedAt = parseTimestampToIso(
      doc.timestamp ?? doc.updatedAt ?? doc.updated_at ?? doc.createdAt ?? doc.created_at ?? doc.data,
    );
    const entry: AppMirrorFeedbackEntry = {
      id: doc.id,
      product_type_key: resolvedKey,
      action,
      updated_at: updatedAt,
      raw: serializePlainFirestoreValue(doc) as Record<string, unknown>,
    };
    recentFeedback.push(entry);

    const prev = feedbackByKey.get(resolvedKey);
    if (!prev || parseIsoMs(updatedAt) >= parseIsoMs(prev.updated_at)) {
      feedbackByKey.set(resolvedKey, entry);
    }
  }
  recentFeedback.sort((a, b) => {
    const diff = parseIsoMs(b.updated_at) - parseIsoMs(a.updated_at);
    if (diff !== 0) return diff;
    return b.id.localeCompare(a.id);
  });

  // Deduplica item_preferences por `product_type_key` canônico mantendo o registro mais recente
  const prefsByKey = new Map<string, AppMirrorPreferenceEntry>();
  for (const doc of snapshot.itemPreferenceDocs) {
    const resolvedKey = resolveActiveSignalKey([
      readStr(doc, ['product_type_key', 'productTypeKey']),
      readStr(doc, ['itemKey', 'item_key', 'key']),
      readStr(doc, ['produto_generico', 'produtoGenerico', 'product_type_label']),
      doc.id,
    ]);
    if (!resolvedKey) continue;

    const excluded =
      doc.excludedFromHouse === true ||
      doc.excluded_from_house === true ||
      doc.ignorar_reposicao === true;
    const customCycle = readNum(doc, ['customCycleDays', 'custom_cycle_days']);
    const isSpot = doc.isSpot === true || doc.is_spot === true;
    const updatedAt = parseTimestampToIso(
      doc.updatedAt ?? doc.updated_at ?? doc.lastUpdated ?? doc.createdAt ?? doc.created_at,
    );
    const entry: AppMirrorPreferenceEntry = {
      id: doc.id,
      product_type_key: resolvedKey,
      excluded_from_house: excluded,
      custom_cycle_days: customCycle !== null && customCycle > 0 ? Math.round(customCycle) : null,
      is_spot: isSpot,
      updated_at: updatedAt,
      raw: serializePlainFirestoreValue(doc) as Record<string, unknown>,
    };

    const existing = prefsByKey.get(resolvedKey);
    if (!existing) {
      prefsByKey.set(resolvedKey, entry);
      continue;
    }
    const existingMs = parseIsoMs(existing.updated_at);
    const nextMs = parseIsoMs(entry.updated_at);
    const canonicalDocId = sanitizeFirestoreDocId(resolvedKey);
    if (
      nextMs > existingMs ||
      (nextMs === existingMs && entry.id === canonicalDocId && existing.id !== canonicalDocId)
    ) {
      prefsByKey.set(resolvedKey, entry);
    }
  }
  const itemPreferences: AppMirrorPreferenceEntry[] = Array.from(prefsByKey.values()).sort((a, b) =>
    a.product_type_key.localeCompare(b.product_type_key),
  );

  // Constrói métricas enriquecidas com feedback + preferências + probabilidade + escada agora_nao
  const urgencyOrder: Record<AppMirrorMetricItem['urgency_status'], number> = {
    buy_now: 0,
    soon: 1,
    not_needed: 2,
    inactive: 3,
  };

  const normalizeProbabilityBand = (
    rawBand: unknown,
    probability: number | null,
  ): ProbabilityBand | null => {
    if (typeof rawBand === 'string') {
      const lower = rawBand.trim().toLowerCase();
      if (lower === 'high_certainty' || lower === 'worth_checking' || lower === 'low') {
        return lower;
      }
    }
    if (probability !== null) {
      return classifyProbabilityBand(probability);
    }
    return null;
  };

  const metrics: AppMirrorMetricItem[] = snapshot.metricsDocs
    .map((doc) => {
      const key =
        readStr(doc, ['product_type_key', 'productTypeKey', 'canonical_key']) || doc.id;
      const keyLower = key.trim().toLowerCase();
      const fb = feedbackByKey.get(keyLower);
      const pref = prefsByKey.get(keyLower);

      const displayName =
        readStr(doc, [
          'clean_display_name',
          'commercial_name',
          'product_type_label',
          'produto_generico',
          'display_name',
          'nome',
        ]) || key;
      const room = normalizeCanonicalRoomLabel(
        readStr(doc, ['onde_guardamos_efetivo', 'onde_guardamos', 'comodo', 'room']),
      );
      const origin = detectPredictionOrigin(doc);
      const urgency = normalizeUrgencyStatus(doc.urgency_status ?? doc.status_urgencia ?? doc.status);
      const cycleDays = readNum(doc, [
        'ciclo_medio_dias',
        'adjusted_cycle_days',
        'estimated_cycle_days',
        'cycle_days',
      ]);
      const daysUntilNext = readNum(doc, [
        'days_until_next',
        'days_until_next_purchase',
        'dias_para_proxima_compra',
        'dias_ate_proxima_compra',
      ]);
      const rawProbability = readNum(doc, ['repurchase_probability', 'repurchaseProbability']);
      const repurchaseProbability =
        rawProbability !== null
          ? Math.max(
              0,
              Math.min(
                100,
                Math.round(rawProbability > 0 && rawProbability < 1 ? rawProbability * 100 : rawProbability),
              ),
            )
          : null;
      const probabilityBand = normalizeProbabilityBand(
        doc.probability_band ?? doc.probabilityBand,
        repurchaseProbability,
      );
      const rawBandV2 = readStr(doc, ['probability_band_v2', 'probabilityBandV2']).toLowerCase();
      const probabilityBandV2: ProbabilityBandV2 | null =
        rawBandV2 === 'high' ||
        rawBandV2 === 'medium' ||
        rawBandV2 === 'low' ||
        rawBandV2 === 'not_needed'
          ? rawBandV2
          : repurchaseProbability !== null
            ? classifyProbabilityBandV2(repurchaseProbability, {
                isInactive: urgency === 'inactive',
              })
            : null;
      const rawBasis = readStr(doc, ['prediction_basis', 'basis']).toLowerCase();
      const predictionBasis: PredictionBasis =
        rawBasis === 'real_history' || rawBasis === 'ibge_blended' || rawBasis === 'basal_ibge'
          ? rawBasis
          : origin === 'basal_v6'
            ? 'basal_ibge'
            : 'real_history';
      const rawDailyHouseholdConsumption = readNum(doc, [
        'daily_household_consumption',
        'dailyHouseholdConsumption',
      ]);
      const rawConsumptionUnit = readStr(doc, [
        'daily_household_consumption_unit',
        'dailyHouseholdConsumptionUnit',
      ]).toLowerCase();
      let dailyHouseholdConsumptionUnit: NetVolumeUnit | null = null;
      let dailyHouseholdConsumption = rawDailyHouseholdConsumption;
      if (rawConsumptionUnit === 'kg' || rawConsumptionUnit === 'l' || rawConsumptionUnit === 'un') {
        dailyHouseholdConsumptionUnit = rawConsumptionUnit;
      } else if (rawConsumptionUnit === 'g') {
        dailyHouseholdConsumptionUnit = 'kg';
        if (rawDailyHouseholdConsumption !== null) {
          dailyHouseholdConsumption = Math.round((rawDailyHouseholdConsumption / 1000) * 10000) / 10000;
        }
      } else if (rawConsumptionUnit === 'ml') {
        dailyHouseholdConsumptionUnit = 'l';
        if (rawDailyHouseholdConsumption !== null) {
          dailyHouseholdConsumption = Math.round((rawDailyHouseholdConsumption / 1000) * 10000) / 10000;
        }
      }
      const maxShelfLifeDays = readNum(doc, ['max_shelf_life_days', 'maxShelfLifeDays']);
      const shelfLifeCapped = doc.shelf_life_capped === true || doc.shelfLifeCapped === true;
      const householdConsumptionFactor =
        readNum(doc, ['household_consumption_factor', 'householdConsumptionFactor']) ?? 1;
      const forecastHistory = Array.isArray(doc.forecast_history)
        ? (serializePlainFirestoreValue(doc.forecast_history) as ForecastHistoryEntry[])
        : [];
      const metricHorizon = readNum(doc, ['house_trip_horizon_days', 'houseTripHorizonDays']);
      const rawAgoraNaoVotes = readNum(doc, [
        'agora_nao_consecutive_votes',
        'agoraNaoConsecutiveVotes',
      ]);
      const agoraNaoConsecutiveVotes =
        rawAgoraNaoVotes !== null ? Math.max(0, Math.min(3, Math.round(rawAgoraNaoVotes))) : 0;
      const snoozedUntil = parseTimestampToIso(doc.snoozed_until ?? doc.snoozedUntil);
      const totalPurchases = Math.max(
        0,
        Math.round(readNum(doc, ['total_purchases', 'purchase_count', 'qtd_compras']) ?? 0),
      );
      const manualFeedback =
        readStr(doc, ['active_feedback_type', 'manual_feedback', 'last_feedback_action', 'feedback']) ||
        fb?.action ||
        null;

      return {
        id: doc.id,
        product_type_key: key,
        display_name: displayName,
        categoria_macro: readStr(doc, ['categoria_macro', 'category']) || 'Despensa e mercearia',
        subcategoria: readStr(doc, ['subcategoria', 'subcategory']) || '',
        onde_guardamos_efetivo: room,
        prediction_origin: origin,
        urgency_status: urgency,
        ciclo_medio_dias: cycleDays !== null ? Number(cycleDays.toFixed(1)) : null,
        days_until_next: daysUntilNext !== null ? Math.round(daysUntilNext) : null,
        repurchase_probability: repurchaseProbability,
        probability_band: probabilityBand,
        probability_band_v2: probabilityBandV2,
        prediction_basis: predictionBasis,
        daily_household_consumption: dailyHouseholdConsumption,
        daily_household_consumption_unit: dailyHouseholdConsumptionUnit,
        max_shelf_life_days:
          maxShelfLifeDays !== null && maxShelfLifeDays > 0 ? Math.round(maxShelfLifeDays) : null,
        shelf_life_capped: shelfLifeCapped,
        household_consumption_factor: householdConsumptionFactor,
        forecast_history: forecastHistory,
        house_trip_horizon_days:
          metricHorizon !== null && metricHorizon > 0 ? Math.round(metricHorizon) : null,
        agora_nao_consecutive_votes: agoraNaoConsecutiveVotes,
        snoozed_until: snoozedUntil,
        total_purchases: totalPurchases,
        last_purchase_date: parseTimestampToIso(doc.last_purchase_date ?? doc.ultima_compra),
        next_expected_date: parseTimestampToIso(
          doc.next_purchase_date ??
            doc.proxima_compra ??
            doc.next_expected_date ??
            doc.proxima_compra_estimada,
        ),
        recalculated_at: parseTimestampToIso(doc.recalculated_at ?? doc.updated_at),
        brand: readStr(doc, ['brand', 'marca']) || null,
        image_url: readStr(doc, ['image_url', 'foto_url', 'thumbnail']) || null,
        manual_feedback: manualFeedback,
        feedback_updated_at:
          parseTimestampToIso(doc.active_feedback_date) ?? fb?.updated_at ?? null,
        preference_excluded: pref?.excluded_from_house === true,
        preference_custom_cycle_days: pref?.custom_cycle_days ?? null,
        preference_is_spot: pref?.is_spot === true,
        raw: serializePlainFirestoreValue(doc) as Record<string, unknown>,
      };
    })
    .sort((a, b) => {
      const urgDiff = urgencyOrder[a.urgency_status] - urgencyOrder[b.urgency_status];
      if (urgDiff !== 0) return urgDiff;
      const probDiff = (b.repurchase_probability ?? -1) - (a.repurchase_probability ?? -1);
      if (probDiff !== 0) return probDiff;
      const daysA = a.days_until_next ?? 9999;
      const daysB = b.days_until_next ?? 9999;
      if (daysA !== daysB) return daysA - daysB;
      return a.display_name.localeCompare(b.display_name, 'pt-BR');
    });

  // Agregação por cômodo (Mapa Visual de Estoque)
  const roomBuckets = new Map<string, AppMirrorRoomStockSummary>();
  for (const item of metrics) {
    const room = item.onde_guardamos_efetivo;
    const bucket = roomBuckets.get(room) ?? {
      room,
      total: 0,
      ok_count: 0,
      soon_count: 0,
      buy_now_count: 0,
      inactive_count: 0,
      stock_health_pct: 100,
    };
    bucket.total += 1;
    if (item.urgency_status === 'buy_now') bucket.buy_now_count += 1;
    else if (item.urgency_status === 'soon') bucket.soon_count += 1;
    else if (item.urgency_status === 'inactive') bucket.inactive_count += 1;
    else bucket.ok_count += 1;
    roomBuckets.set(room, bucket);
  }

  const roomsSummary = Array.from(roomBuckets.values())
    .map((bucket) => {
      const activeTotal = bucket.ok_count + bucket.soon_count + bucket.buy_now_count;
      const weightedOk = bucket.ok_count + bucket.soon_count * 0.5;
      const pct = activeTotal > 0 ? Math.round((weightedOk / activeTotal) * 100) : 100;
      return { ...bucket, stock_health_pct: pct };
    })
    .sort((a, b) => b.buy_now_count - a.buy_now_count || b.total - a.total);

  // Compras recentes (ordenadas por data/criação mais recente no topo para a última nota importada aparecer sempre na 1ª linha)
  const recentCompras: AppMirrorPurchaseEntry[] = snapshot.comprasDocs
    .map((doc) => {
      const itensArr = Array.isArray(doc.itens)
        ? doc.itens
        : Array.isArray(doc.items)
          ? doc.items
          : [];
      const totalItens =
        readNum(doc, ['total_itens', 'items_count', 'qtd_itens']) ?? itensArr.length;
      const createdAt = parseTimestampToIso(
        doc.createdAt ??
          doc.created_at ??
          doc.imported_at ??
          doc.importedAt ??
          doc.core_ingested_at ??
          doc.core_registered_at ??
          doc.updatedAt ??
          doc.updated_at,
      );
      const dataEmissao = parseTimestampToIso(
        doc.data_emissao ??
          doc.dataCompra ??
          doc.data_compra ??
          doc.data ??
          doc.date ??
          createdAt,
      );
      return {
        id: doc.id,
        estabelecimento:
          readStr(doc, ['estabelecimento', 'nome_fantasia', 'supermercado', 'mercado', 'razao_social']) ||
          'Estabelecimento',
        data_emissao: dataEmissao,
        created_at: createdAt,
        valor_total: readNum(doc, ['valor_total', 'valorTotal', 'total']),
        total_itens: Math.max(0, Math.round(totalItens)),
        source:
          readStr(doc, ['source', 'origem', 'import_source']) ||
          (doc.id.startsWith('compra_qr_') ? 'qr_code' : 'xml'),
        sefaz_fiscal_source: readStr(doc, ['sefaz_fiscal_source']) || null,
        chave_acesso: readStr(doc, ['chave_acesso', 'access_key', 'chaveAcesso']) || null,
        linked_quote_id: readStr(doc, ['linked_quote_id']) || null,
        quote_match_rate: readNum(doc, ['quote_match_rate']),
        raw: serializePlainFirestoreValue(doc) as Record<string, unknown>,
      };
    })
    .sort((a, b) => {
      const topMsA = Math.max(parseIsoMs(a.created_at), parseIsoMs(a.data_emissao));
      const topMsB = Math.max(parseIsoMs(b.created_at), parseIsoMs(b.data_emissao));
      if (topMsB !== topMsA) return topMsB - topMsA;
      const emissaoDiff = parseIsoMs(b.data_emissao) - parseIsoMs(a.data_emissao);
      if (emissaoDiff !== 0) return emissaoDiff;
      return b.id.localeCompare(a.id);
    });

  // Sessões de compra recentes (compatível com schema real Mobile `statusSessao`/`mercadoEscolhidoFinal`/`cestasPorMercado` e legado)
  const recentSessions: AppMirrorSessionEntry[] = snapshot.shoppingSessionDocs
    .map((doc) => {
      const resolved = resolveQuoteSessionSummaryFields(doc);
      return {
        id: doc.id,
        status: resolved.status,
        supermarket: resolved.marketName,
        total_items: resolved.totalItems,
        total_value: resolved.totalValue,
        updated_at:
          resolved.updatedAtIso ??
          parseTimestampToIso(
            doc.dataFechamentoSessao ??
              doc.data_fechamento_sessao ??
              doc.updatedAt ??
              doc.updated_at ??
              doc.closedAt ??
              doc.dataCriacaoSessao ??
              doc.data_criacao_sessao ??
              doc.createdAt ??
              doc.created_at,
          ),
        linked_nf_id: readStr(doc, ['linked_nf_id']) || null,
        match_rate: readNum(doc, ['match_rate']),
        matched_items_count: readNum(doc, ['matched_items_count']),
        quoted_items_count: readNum(doc, ['quoted_items_count']),
        actual_market: readStr(doc, ['actual_market']) || null,
        linked_at: parseTimestampToIso(doc.linked_at),
        raw: serializePlainFirestoreValue(doc) as Record<string, unknown>,
      };
    })
    .sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''));

  const buyNowCount = metrics.filter((m) => m.urgency_status === 'buy_now').length;
  const soonCount = metrics.filter((m) => m.urgency_status === 'soon').length;
  const notNeededCount = metrics.filter((m) => m.urgency_status === 'not_needed').length;
  const inactiveCount = metrics.filter((m) => m.urgency_status === 'inactive').length;
  const realHistoryCount = metrics.filter((m) => m.prediction_origin === 'real_history').length;
  const basalCount = metrics.filter((m) => m.prediction_origin === 'basal_v6').length;
  const activeCount = buyNowCount + soonCount + notNeededCount;
  const houseHealthScore =
    activeCount > 0 ? Math.round(((notNeededCount + soonCount * 0.5) / activeCount) * 100) : 100;

  const metricHorizonCandidate =
    metrics.find((m) => typeof m.house_trip_horizon_days === 'number' && m.house_trip_horizon_days > 0)
      ?.house_trip_horizon_days ?? null;
  const computedFallbackHorizon = computeHouseTripHorizonDays({
    trips: recentCompras
      .filter((c) => Boolean(c.data_emissao))
      .map((c) => ({ date: c.data_emissao!, itemCount: c.total_itens })),
    householdShoppingFrequency: parsedBasal?.summary?.shopping_frequency ?? null,
    referenceDate: nowIso,
  });
  const houseTripHorizonDays = metricHorizonCandidate ?? computedFallbackHorizon;

  const nowDate = new Date(nowIso);
  const cutoff30dMs = nowDate.getTime() - 30 * 24 * 60 * 60 * 1000;
  let nfCountLast30d = 0;
  let lastNfImportedAt: string | null = null;
  let lastNfMs = 0;
  for (const compra of recentCompras) {
    const tsIso = compra.data_emissao ?? compra.created_at;
    if (tsIso) {
      const ms = Date.parse(tsIso);
      if (Number.isFinite(ms)) {
        if (ms >= cutoff30dMs) nfCountLast30d += 1;
        if (ms > lastNfMs) {
          lastNfMs = ms;
          lastNfImportedAt = tsIso;
        }
      }
    }
  }
  const firstCartComparedAt =
    parseTimestampToIso(userDoc.first_cart_compared_at ?? userDoc.firstCartComparedAt) ??
    (recentSessions.length > 0 ? recentSessions[recentSessions.length - 1]?.updated_at ?? null : null);

  const evaluatedTier = evaluateUserTier({
    snapshot: {
      uid,
      userDoc,
      hasHouseholdProfile: Boolean(parsedBasal || snapshot.householdProfileDoc),
      purchasesCount: recentCompras.length,
      lastNfImportedAt,
      nfCountLast30d,
      hasFirstCartCompared: Boolean(firstCartComparedAt || recentSessions.length > 0),
      firstCartComparedAt,
      rbacRole: null,
    },
    matrix: buildDefaultUserTierMatrix(),
    now: nowDate,
  });

  return {
    ok: true,
    read_only: true,
    generated_at: nowIso,
    cached,
    user: {
      uid,
      display_name: displayName,
      email,
      legal_consent_accepted: legalConsentAccepted,
      is_test: userDoc.is_test === true,
      selectedInterests,
      selectedInterestsUpdatedAt,
      created_at: parseTimestampToIso(userDoc.createdAt ?? userDoc.created_at),
      updated_at: parseTimestampToIso(userDoc.updatedAt ?? userDoc.updated_at ?? userDoc.lastLoginAt),
      tier_profile: evaluatedTier.tier_profile,
      auto_computed_level: evaluatedTier.auto_computed_level,
      raw: serializePlainFirestoreValue(userDoc) as Record<string, unknown>,
    },
    household_profile: {
      has_profile: Boolean(parsedBasal || snapshot.householdProfileDoc),
      summary: parsedBasal?.summary ?? null,
      raw: snapshot.householdProfileDoc
        ? (serializePlainFirestoreValue(snapshot.householdProfileDoc) as Record<string, unknown>)
        : null,
    },
    counts: {
      metrics_total: metrics.length,
      metrics_real_history: realHistoryCount,
      metrics_basal_v6: basalCount,
      buy_now: buyNowCount,
      soon: soonCount,
      not_needed: notNeededCount,
      inactive: inactiveCount,
      compras_total: recentCompras.length,
      feedback_total: recentFeedback.length,
      item_preferences_total: itemPreferences.length,
      shopping_sessions_total: recentSessions.length,
      house_health_score: houseHealthScore,
      house_trip_horizon_days: houseTripHorizonDays,
    },
    rooms_summary: roomsSummary,
    metrics,
    recent_compras: recentCompras,
    recent_feedback: recentFeedback,
    item_preferences: itemPreferences,
    recent_sessions: recentSessions,
  };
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
        typeof data.email === 'string' && data.email.trim().length > 0 ? data.email.trim() : doc.id;
      const role = typeof data.role === 'string' ? data.role.trim() : 'viewer';
      return { email, role, active: data.active !== false };
    });
  } catch {
    return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
  }
}

async function validateSuperAdminRbac(
  req: Request,
  listAdminUsers: () => Promise<AdminUserRbacRecord[]>,
): Promise<{ ok: true } | { ok: false; status: 403 | 503; code: string; message: string }> {
  try {
    const adminUsers = await listAdminUsers();
    const requestedEmail = req.header('x-admin-email')?.trim().toLowerCase() ?? '';
    if (requestedEmail) {
      const matched = adminUsers.find(
        (u) => u.email.toLowerCase() === requestedEmail && u.active,
      );
      if (!matched || matched.role !== 'super_admin') {
        return {
          ok: false,
          status: 403,
          code: 'FORBIDDEN',
          message: 'Acesso restrito a administradores com perfil super_admin.',
        };
      }
    } else {
      const hasSuperAdmin = adminUsers.some((u) => u.role === 'super_admin' && u.active);
      if (!hasSuperAdmin) {
        return {
          ok: false,
          status: 403,
          code: 'FORBIDDEN',
          message: 'Nenhum perfil super_admin ativo encontrado na política RBAC.',
        };
      }
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'RBAC_UNAVAILABLE',
      message: 'Não foi possível validar o perfil RBAC no Firestore.',
    };
  }
}

/**
 * Router administrativo estritamente SOMENTE LEITURA (apenas GET) para o Espelho do App por Usuário:
 * - `GET /api/admin/users/directory` (lista leve de usuários, cache 60s)
 * - `GET /api/admin/users/:uid/app-mirror` (snapshot completo do usuário selecionado, cache 45s por uid)
 */
export function createAdminUserAppMirrorRouter(deps?: UserAppMirrorRoutesDeps): Router {
  const router = express.Router();
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;
  const nowFn = deps?.nowFn ?? (() => new Date());
  const cacheTtlMs = deps?.cacheTtlMs ?? DEFAULT_APP_MIRROR_CACHE_TTL_MS;

  let cachedDirectory: { expiresAt: number; users: AdminUserDirectoryEntry[] } | null = null;
  const mirrorCacheByUid = new Map<string, { expiresAt: number; payload: UserAppMirrorPayload }>();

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
    const check = await validateSuperAdminRbac(req, listAdminUsers);
    if (!check.ok) {
      res.status(check.status).json({
        ok: false,
        error: { code: check.code, message: check.message },
      });
      return;
    }
    next();
  };

  router.get(
    '/users/directory',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const nowMs = nowFn().getTime();
        if (!force && cachedDirectory && cachedDirectory.expiresAt > nowMs) {
          res.status(200).json({
            ok: true,
            read_only: true,
            cached: true,
            users: cachedDirectory.users,
          });
          return;
        }
        const store = deps?.store ?? new FirestoreUserAppMirrorStore();
        const users = await store.listUsers(100);
        cachedDirectory = {
          expiresAt: nowMs + DEFAULT_USER_LIST_CACHE_TTL_MS,
          users,
        };
        res.status(200).json({
          ok: true,
          read_only: true,
          cached: false,
          users,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'USER_DIRECTORY_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao carregar lista de usuários.',
          },
        });
      }
    },
  );

  router.get(
    '/users/:uid/app-mirror',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const uid = String(req.params.uid ?? '').trim();
      if (!uid || !/^[a-zA-Z0-9._:@-]{1,128}$/.test(uid)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_UID',
            message: 'Identificador de usuário (uid) inválido.',
          },
        });
        return;
      }

      try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const now = nowFn();
        const nowMs = now.getTime();
        const cachedEntry = mirrorCacheByUid.get(uid);
        if (!force && cachedEntry && cachedEntry.expiresAt > nowMs) {
          res.status(200).json({
            ...cachedEntry.payload,
            cached: true,
          });
          return;
        }

        const store = deps?.store ?? new FirestoreUserAppMirrorStore();
        const snapshot = await store.getUserSnapshot(uid);
        if (
          !snapshot.userDoc &&
          !snapshot.householdProfileDoc &&
          snapshot.metricsDocs.length === 0 &&
          snapshot.comprasDocs.length === 0
        ) {
          res.status(404).json({
            ok: false,
            error: {
              code: 'USER_NOT_FOUND',
              message: `Nenhum registro encontrado para o usuário "${uid}".`,
            },
          });
          return;
        }

        const payload = buildUserAppMirrorPayload(uid, snapshot, now.toISOString(), false);
        mirrorCacheByUid.set(uid, {
          expiresAt: nowMs + cacheTtlMs,
          payload,
        });

        res.status(200).json(payload);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'USER_APP_MIRROR_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao montar o espelho read-only do usuário.',
          },
        });
      }
    },
  );

  return router;
}
