import type { Firestore } from 'firebase-admin/firestore';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../config/firebase.ts';
import {
  buildCanonicalIdentitySignature,
  ingestReceiptItem,
  normalizarSupermercado,
} from '../engines/ingestion.ts';
import {
  extractCanonicalEan,
  isContaminatedCatalogTaxonomy,
  isLegacyTaxonomyValue,
  isValidCanonicalProductTypeKey,
  normalizeCategoriaMacro,
  sanitizeCanonicalGenericName,
} from '../engines/taxonomy.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import { buildUnifiedExpandedItemDocId } from '../jobs/reprocessPipeline.ts';
import {
  buildExpandedItemRecurrenceFields,
  computeRecurrenceAndPredictionForGroup,
  extractValidCatalogTaxonomy,
  planSupermarketDeparaSync,
  type CanonicalCatalogTaxonomySnapshot,
  type GroupRecurrencePrediction,
  type SupermarketDeparaDocRecord,
} from '../services/catalogPropagationService.ts';
import {
  applyIngestPurchaseCorsHeaders,
  verifyRequiredBearerToken,
} from './ingestPurchase.ts';
import {
  syncClosedShoppingSessionsFeedback,
  type SyncShoppingSessionsSummary,
} from '../services/shoppingSessionsFeedbackService.ts';
import {
  FirestoreReceiptQuoteMatchStore,
  reconcileUserReceiptQuoteMatches,
  type ReceiptQuoteMatchStore,
  type ReconcileUserQuoteMatchesSummary,
} from '../services/receiptQuoteMatchService.ts';
import { sanitizeDefaultBasalDays } from '../engines/canonicalTaxonomy.ts';
import {
  computePhysicalHouseholdBasalCycle,
  inferPhysicalTaxonomySpecForNode,
  type PhysicalTaxonomySpec,
} from '../engines/taxonomyPhysicalConsumption.ts';
import {
  buildFunctionalFamilyByKeyMap,
  lookupFunctionalFamily,
} from '../engines/functionalFamilies.ts';
import {
  BUY_NOW_FEEDBACK_VALIDITY_DAYS,
  classifyProbabilityBand,
  classifyProbabilityBandV2,
  computeHouseTripHorizonDays,
  countDistinct90dPurchases,
  detectGlobalReceiptBlackouts,
  type FeedbackEvent,
  type FeedbackEventType,
  type HouseTripRecord,
  type PurchaseInstance,
} from '../engines/repurchase.ts';
import {
  parseHouseholdBasalProfile,
  planBasalV6MetricsForUser,
  selectBestHouseholdProfileDocument,
  type BasalNodeRuleConfig,
  type RealGroupSnapshotForBasal,
} from '../services/householdBasalProfileService.ts';
import {
  BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY,
  isDurableBazarItem,
} from '../engines/catalogQualityGates.ts';
import {
  buildDeterministicTaxonomyClassifier,
  classifyStoreSkuDeterministicallyByTaxonomy,
  type BackfillTaxonomySeedDoc,
} from '../services/storeSkuTaxonomyBackfillService.ts';
import type { OndeGuardamosEfetivo, UrgencyStatus } from '../types/index.ts';

export const RecalculateUserPayloadSchema = z.object({
  uid: z
    .string()
    .trim()
    .min(1, 'uid é obrigatório.')
    .max(128)
    .regex(/^[a-zA-Z0-9._:@-]+$/, 'uid deve conter apenas caracteres seguros.'),
  reference_date: z.string().trim().max(64).optional(),
});

export type RecalculateUserPayload = z.infer<typeof RecalculateUserPayloadSchema>;

export interface RecalculateUserBatchDeleteOp {
  type: 'delete';
  collectionPath: string;
  docId: string;
}

export interface RecalculateUserBatchSetOp {
  type: 'set';
  collectionPath: string;
  docId: string;
  data: Record<string, unknown>;
  merge: boolean;
}

export type RecalculateUserBatchOp = RecalculateUserBatchSetOp | RecalculateUserBatchDeleteOp;

export interface RecalculateUserStore {
  listUserPurchases(uid: string): Promise<Array<Record<string, unknown> & { id: string }>>;
  listGlobalCatalog(): Promise<Array<Record<string, unknown> & { id: string }>>;
  listUserPreferences(uid: string): Promise<Array<Record<string, unknown> & { id: string }>>;
  listUserItemPreferences?(uid: string): Promise<Array<Record<string, unknown> & { id: string }>>;
  listUserFeedbackEvents?(uid: string): Promise<Array<Record<string, unknown> & { id: string }>>;
  listUserExpandedItemIds(uid: string): Promise<string[]>;
  listUserMetricIds(uid: string): Promise<string[]>;
  listProductTaxonomy?(): Promise<Array<Record<string, unknown> & { id: string }>>;
  getUserHouseholdProfile?(uid: string): Promise<Record<string, unknown> | null>;
  saveUserHouseholdProfile?(
    uid: string,
    profileDoc: Record<string, unknown>,
    userSummaryPatch?: Record<string, unknown>,
  ): Promise<void>;
  listSupermarketDepara?(): Promise<SupermarketDeparaDocRecord[]>;
  commitOperations(ops: ReadonlyArray<RecalculateUserBatchOp>): Promise<{ batchesCommitted: number }>;
}

export interface RecalculateUserSummary {
  ok: true;
  uid: string;
  purchases_scanned: number;
  expanded_items_rebuilt: number;
  expanded_items_removed: number;
  product_groups_recalculated: number;
  stale_metrics_removed: number;
  user_preferences_preserved: number;
  item_preferences_loaded?: number;
  item_preferences_deduplicated?: number;
  quero_comprar_reactivations?: number;
  feedback_events_loaded?: number;
  feedback_reflected_count?: number;
  unresolved_item_preferences_count?: number;
  unresolved_feedback_count?: number;
  global_receipt_gaps_detected?: number;
  house_trip_horizon_days?: number;
  mixed_units_warnings?: number;
  basal_v6_profile_found?: boolean;
  basal_metrics_initialized?: number;
  basal_blocked_zero_count?: number;
  basal_retired_by_functional_family?: number;
  basal_deduplicated_intra_family?: number;
  real_cycle_prioritized_count?: number;
  depara_updated?: number;
  depara_orphans_removed?: number;
  session_feedback?: {
    closed_sessions_processed: number;
    skipped_legacy_sessions: number;
    depara_upserted: number;
    taxonomy_paths_incorporated: number;
    skipped_orphans: number;
    skipped_quality_gate: number;
  };
  quote_matches_linked?: number;
  quote_matches?: {
    purchases_evaluated: number;
    already_linked: number;
    matched_and_linked: number;
    unmatched: number;
  };
  batches_committed: number;
  duration_ms: number;
}

export interface RecalculateUserHandlerDeps {
  getStore?: () => RecalculateUserStore;
  apiToken?: string;
  allowedOrigins?: ReadonlyArray<string>;
  syncShoppingSessions?: (uid: string, nowIso: string) => Promise<SyncShoppingSessionsSummary | null>;
  quoteMatchStore?: ReceiptQuoteMatchStore;
}

export interface ExecuteRecalculateUserOptions {
  syncShoppingSessions?: (uid: string, nowIso: string) => Promise<SyncShoppingSessionsSummary | null>;
  quoteMatchStore?: ReceiptQuoteMatchStore;
}

const MAX_BATCH_OPS = 500;

function readNonEmptyString(record: Record<string, unknown> | null | undefined, keys: string[]): string {
  if (!record) return '';
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function coerceNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value.replace(',', '.').trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parseIsoTimestampMs(value: unknown): number | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    if (typeof rec.toDate === 'function') {
      try {
        const d = (rec.toDate as () => Date)();
        const ms = d.getTime();
        return Number.isFinite(ms) ? ms : null;
      } catch {
        return null;
      }
    }
    if (typeof rec._seconds === 'number') {
      return rec._seconds * 1000;
    }
    if (typeof rec.seconds === 'number') {
      return rec.seconds * 1000;
    }
  }
  return null;
}

function buildCatalogIndexes(docs: ReadonlyArray<Record<string, unknown> & { id: string }>) {
  const byCatalogId = new Map<string, CanonicalCatalogTaxonomySnapshot>();
  const byEan = new Map<string, CanonicalCatalogTaxonomySnapshot>();
  const byIdentityKey = new Map<string, CanonicalCatalogTaxonomySnapshot>();
  const byCompactKey = new Map<string, CanonicalCatalogTaxonomySnapshot>();
  const byAlias = new Map<string, CanonicalCatalogTaxonomySnapshot>();

  for (const doc of docs) {
    const snap = extractValidCatalogTaxonomy(doc);
    if (!snap) continue;
    byCatalogId.set(snap.catalogId, snap);
    byCatalogId.set(sanitizeFirestoreDocId(snap.catalogId), snap);
    if (snap.ean && !byEan.has(snap.ean)) byEan.set(snap.ean, snap);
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
    // Indexa também IDs absorvidos pós-deduplicação (`merged_from_ids`)
    if (Array.isArray(doc.merged_from_ids)) {
      for (const oldId of doc.merged_from_ids) {
        if (typeof oldId === 'string' && oldId.trim().length > 0 && !byCatalogId.has(oldId.trim())) {
          byCatalogId.set(oldId.trim(), snap);
        }
      }
    }
  }

  return { byCatalogId, byEan, byIdentityKey, byCompactKey, byAlias };
}

function isUserCustomizedPreference(pref: Record<string, unknown>): boolean {
  return (
    pref.user_override === true ||
    pref.manual_override === true ||
    pref.custom_override === true ||
    pref.edited_by_user === true
  );
}

function normalizeSignalLookupToken(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeUserFeedbackAction(raw: unknown): FeedbackEventType | null {
  if (typeof raw !== 'string') return null;
  const norm = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[\s-]+/g, '_');

  if (norm === 'quero_comprar' || norm === 'buy_now' || norm === 'comprar_agora') {
    return 'quero_comprar';
  }
  if (
    norm === 'acabou' ||
    norm === 'ja_acabou' ||
    norm === 'acabou_antes' ||
    norm === 'ran_out_early'
  ) {
    return 'acabou_antes';
  }
  if (norm === 'ainda_tenho' || norm === 'still_have') return 'ainda_tenho';
  if (norm === 'agora_nao' || norm === 'not_now' || norm === 'adiar') return 'agora_nao';
  if (
    norm === 'nao_tenho_interesse' ||
    norm === 'nao_consumo' ||
    norm === 'ignorar' ||
    norm === 'not_interested' ||
    norm === 'exclude'
  ) {
    return 'nao_tenho_interesse';
  }
  return null;
}

/**
 * Resolve de forma 100% conceitual (via `product_taxonomy` ativa e nós do perfil basal)
 * um identificador vindo de `item_preferences` ou `feedback` (`product_type_key`, `itemKey`
 * ou `doc.id` como `pref_<nome>`) para uma chave canônica `subcategoria__produto`.
 */
function buildCanonicalSignalKeyResolver(
  taxonomyDocs: ReadonlyArray<Record<string, unknown> & { id: string }>,
  basalItems: ReadonlyArray<{
    product_type_key: string;
    produto_generico: string;
    product_type_label: string;
  }>,
  catalogDocs: ReadonlyArray<Record<string, unknown> & { id: string }> = [],
): {
  resolve: (candidates: ReadonlyArray<string>) => string | null;
  activeTaxonomyKeys: Set<string>;
} {
  const activeTaxonomyKeys = new Set<string>();
  const byCanonicalLower = new Map<string, string>();
  const bySanitizedId = new Map<string, string>();
  const byNormalizedLabelCandidates = new Map<string, Set<string>>();

  for (const tax of taxonomyDocs) {
    if (tax.active === false) continue;
    const rawKey = (readNonEmptyString(tax, ['product_type_key']) || tax.id).trim().toLowerCase();
    if (rawKey && isValidCanonicalProductTypeKey(rawKey)) {
      activeTaxonomyKeys.add(rawKey);
    }
  }
  const strictTaxonomyMode = activeTaxonomyKeys.size > 0;

  const registerNode = (ptkRaw: string, labels: ReadonlyArray<string>) => {
    const ptk = ptkRaw.trim().toLowerCase();
    if (!ptk || !isValidCanonicalProductTypeKey(ptk)) return;
    if (strictTaxonomyMode && !activeTaxonomyKeys.has(ptk)) return;
    byCanonicalLower.set(ptk, ptk);
    bySanitizedId.set(sanitizeFirestoreDocId(ptk).toLowerCase(), ptk);
    // Também indexa a forma sem underscore duplo (`subcategoria_produto`) usada em alguns clientes
    const singleUnderscore = ptk.replace(/__/g, '_');
    if (!bySanitizedId.has(singleUnderscore)) {
      bySanitizedId.set(singleUnderscore, ptk);
    }

    const parts = ptk.split('__');
    const leafSlug = parts[1] ?? '';
    const allLabels = [...labels, leafSlug.replace(/_/g, ' ')];
    for (const lbl of allLabels) {
      const token = normalizeSignalLookupToken(lbl);
      if (token.length < 3) continue;
      let bucket = byNormalizedLabelCandidates.get(token);
      if (!bucket) {
        bucket = new Set<string>();
        byNormalizedLabelCandidates.set(token, bucket);
      }
      bucket.add(ptk);
    }
  };

  for (const tax of taxonomyDocs) {
    if (tax.active === false) continue;
    const ptk = readNonEmptyString(tax, ['product_type_key']) || tax.id;
    registerNode(ptk, [
      readNonEmptyString(tax, ['produto_generico']),
      readNonEmptyString(tax, ['product_type_label']),
    ]);
  }
  for (const b of basalItems) {
    registerNode(b.product_type_key, [b.produto_generico, b.product_type_label]);
  }
  for (const cat of catalogDocs) {
    const ptk = readNonEmptyString(cat, ['product_type_key']).toLowerCase();
    if (!ptk || !isValidCanonicalProductTypeKey(ptk)) continue;
    if (strictTaxonomyMode && !activeTaxonomyKeys.has(ptk)) continue;
    if (cat.id && !bySanitizedId.has(cat.id.toLowerCase())) {
      bySanitizedId.set(cat.id.toLowerCase(), ptk);
    }
    registerNode(ptk, [
      readNonEmptyString(cat, ['produto_generico']),
      readNonEmptyString(cat, ['product_type_label']),
      readNonEmptyString(cat, ['clean_display_name']),
    ]);
  }

  // Apenas labels inequívocos (1 único nó canônico correspondente) entram no mapa de fallback por nome
  const uniqueLabelToCanonical = new Map<string, string>();
  for (const [token, set] of byNormalizedLabelCandidates.entries()) {
    if (set.size === 1) {
      uniqueLabelToCanonical.set(token, Array.from(set)[0]!);
    }
  }

  const resolve = (candidates: ReadonlyArray<string>): string | null => {
    for (const raw of candidates) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const stripped = trimmed.replace(/^pref_/i, '').trim();
      const lower = stripped.toLowerCase();

      if (byCanonicalLower.has(lower)) return byCanonicalLower.get(lower)!;
      if (!strictTaxonomyMode && isValidCanonicalProductTypeKey(lower)) return lower;
      if (bySanitizedId.has(lower)) return bySanitizedId.get(lower)!;

      const labelToken = normalizeSignalLookupToken(stripped);
      if (labelToken && uniqueLabelToCanonical.has(labelToken)) {
        return uniqueLabelToCanonical.get(labelToken)!;
      }
    }
    return null;
  };

  return { resolve, activeTaxonomyKeys };
}

function extractTaxonomyBasalRuleConfig(raw: unknown): BasalNodeRuleConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const config: BasalNodeRuleConfig = {};
  let hasField = false;
  if (typeof rec.enabled === 'boolean') {
    config.enabled = rec.enabled;
    hasField = true;
  }
  if (typeof rec.ruler_dimension === 'string' && rec.ruler_dimension.trim().length > 0) {
    config.ruler_dimension = rec.ruler_dimension.trim();
    hasField = true;
  }
  if (typeof rec.min_rating === 'number' && Number.isFinite(rec.min_rating)) {
    config.min_rating = Math.max(0, Math.min(3, Math.round(rec.min_rating)));
    hasField = true;
  }
  if (typeof rec.default_dose === 'number' && Number.isFinite(rec.default_dose) && rec.default_dose > 0) {
    config.default_dose = Number(rec.default_dose.toFixed(3));
    hasField = true;
  }
  if (typeof rec.default_unit === 'string' && rec.default_unit.trim().length > 0) {
    config.default_unit = rec.default_unit.trim().toUpperCase();
    hasField = true;
  }
  return hasField ? config : null;
}

/**
 * Reconstrói integralmente `users/{uid}/itens_expandidos`, recalcula todos os intervalos
 * e datas de próxima compra a partir das compras restantes em `users/{uid}/compras`,
 * aplicando precedência (preferências do usuário > catálogo global > item da compra)
 * sem jamais alterar `global_products_catalog`.
 */
export async function executeRecalculateUser(
  payload: RecalculateUserPayload,
  store: RecalculateUserStore,
  options?: ExecuteRecalculateUserOptions,
): Promise<RecalculateUserSummary> {
  const startedAt = Date.now();
  const { uid } = payload;
  const referenceMs = payload.reference_date
    ? (parseIsoTimestampMs(payload.reference_date) ?? Date.now())
    : Date.now();
  const nowIso = new Date(referenceMs).toISOString();

  const [
    purchases,
    catalogDocs,
    preferences,
    itemPreferences,
    feedbackEvents,
    existingExpandedIds,
    existingMetricIds,
    deparaDocs,
    rawHouseholdProfile,
    taxonomyDocs,
  ] = await Promise.all([
    store.listUserPurchases(uid),
    store.listGlobalCatalog(),
    store.listUserPreferences(uid),
    typeof store.listUserItemPreferences === 'function'
      ? store.listUserItemPreferences(uid).catch(() => [])
      : Promise.resolve([]),
    typeof store.listUserFeedbackEvents === 'function'
      ? store.listUserFeedbackEvents(uid).catch(() => [])
      : Promise.resolve([]),
    store.listUserExpandedItemIds(uid),
    store.listUserMetricIds(uid),
    typeof store.listSupermarketDepara === 'function'
      ? store.listSupermarketDepara()
      : Promise.resolve([]),
    typeof store.getUserHouseholdProfile === 'function'
      ? store.getUserHouseholdProfile(uid).catch(() => null)
      : Promise.resolve(null),
    typeof store.listProductTaxonomy === 'function'
      ? store.listProductTaxonomy().catch(() => [])
      : Promise.resolve([]),
  ]);

  const basalProfile = parseHouseholdBasalProfile(rawHouseholdProfile);

  // Mapas `product_type_key` -> `PhysicalTaxonomySpec`, `default_basal_days` e `basal_config` da `product_taxonomy` ativa
  const taxonomyBasalDaysByKey = new Map<string, number>();
  const taxonomyPhysicalSpecByKey = new Map<string, PhysicalTaxonomySpec>();
  const taxonomyHasPerCapitaKeys = new Set<string>();
  const basalConfigByKey = new Map<string, BasalNodeRuleConfig>();
  for (const taxDoc of taxonomyDocs) {
    if (taxDoc.active === false) continue;
    const ptk = readNonEmptyString(taxDoc, ['product_type_key']);
    const basalCfg = extractTaxonomyBasalRuleConfig(taxDoc.basal_config);
    const hasExplicitPerCapita =
      typeof taxDoc.per_capita_daily_consumption === 'number' &&
      Number.isFinite(taxDoc.per_capita_daily_consumption) &&
      taxDoc.per_capita_daily_consumption > 0;
    const physicalSpec = inferPhysicalTaxonomySpecForNode({
      product_type_key: ptk || taxDoc.id,
      produto_generico: readNonEmptyString(taxDoc, ['produto_generico']),
      product_type_label: readNonEmptyString(taxDoc, ['product_type_label', 'produto_generico']),
      categoria_macro: readNonEmptyString(taxDoc, ['categoria_macro']),
      subcategoria: readNonEmptyString(taxDoc, ['subcategoria']),
      onde_guardamos_efetivo: readNonEmptyString(taxDoc, ['onde_guardamos_efetivo']),
      per_capita_daily_consumption: hasExplicitPerCapita
        ? (taxDoc.per_capita_daily_consumption as number)
        : null,
      consumption_base_unit: readNonEmptyString(taxDoc, ['consumption_base_unit']) || null,
      brand_sensitivity: readNonEmptyString(taxDoc, ['brand_sensitivity']) || null,
      culinary_form_class: readNonEmptyString(taxDoc, ['culinary_form_class']) || null,
      dimensional_profile:
        taxDoc.dimensional_profile && typeof taxDoc.dimensional_profile === 'object'
          ? (taxDoc.dimensional_profile as Record<string, unknown>)
          : null,
      basal_config: basalCfg,
    });
    if (ptk) {
      taxonomyPhysicalSpecByKey.set(ptk, physicalSpec);
      taxonomyPhysicalSpecByKey.set(ptk.toLowerCase(), physicalSpec);
      if (hasExplicitPerCapita) {
        taxonomyHasPerCapitaKeys.add(ptk);
        taxonomyHasPerCapitaKeys.add(ptk.toLowerCase());
      }
    }
    if (taxDoc.id) {
      taxonomyPhysicalSpecByKey.set(taxDoc.id, physicalSpec);
      taxonomyPhysicalSpecByKey.set(taxDoc.id.toLowerCase(), physicalSpec);
      if (hasExplicitPerCapita) {
        taxonomyHasPerCapitaKeys.add(taxDoc.id);
        taxonomyHasPerCapitaKeys.add(taxDoc.id.toLowerCase());
      }
    }

    const validDays =
      sanitizeDefaultBasalDays(taxDoc.default_basal_days) ?? physicalSpec.default_basal_days_2p;
    if (validDays) {
      if (ptk) {
        taxonomyBasalDaysByKey.set(ptk, validDays);
        taxonomyBasalDaysByKey.set(ptk.toLowerCase(), validDays);
      }
      if (taxDoc.id) {
        taxonomyBasalDaysByKey.set(taxDoc.id, validDays);
        taxonomyBasalDaysByKey.set(taxDoc.id.toLowerCase(), validDays);
      }
    }
    if (basalCfg) {
      if (ptk) {
        basalConfigByKey.set(ptk, basalCfg);
        basalConfigByKey.set(ptk.toLowerCase(), basalCfg);
      }
      if (taxDoc.id) {
        basalConfigByKey.set(taxDoc.id, basalCfg);
        basalConfigByKey.set(taxDoc.id.toLowerCase(), basalCfg);
      }
    }
  }

  const activeQuotableTaxonomyNodesByKey = new Map<
    string,
    {
      product_type_key: string;
      product_type_label: string;
      produto_generico: string;
      categoria_macro: string;
      subcategoria: string;
      onde_guardamos_efetivo: string;
    }
  >();
  const quotableSeedDocs: BackfillTaxonomySeedDoc[] = [];
  const deactivatedTaxonomyKeys = new Set<string>();
  for (const taxDoc of taxonomyDocs) {
    const key = (readNonEmptyString(taxDoc, ['product_type_key']) || taxDoc.id).trim().toLowerCase();
    if (taxDoc.active === false) {
      if (key) deactivatedTaxonomyKeys.add(key);
      continue;
    }
    if (taxDoc.quotable === false) continue;
    if (!key || key === BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY) continue;
    const prodGen = readNonEmptyString(taxDoc, ['produto_generico', 'product_type_label']) || key;
    const label = readNonEmptyString(taxDoc, ['product_type_label', 'produto_generico']) || prodGen;
    const macro = readNonEmptyString(taxDoc, ['categoria_macro']);
    const sub = readNonEmptyString(taxDoc, ['subcategoria']);
    const loc = readNonEmptyString(taxDoc, ['onde_guardamos_efetivo', 'comodo']) || 'Despensa/Armário';
    activeQuotableTaxonomyNodesByKey.set(key, {
      product_type_key: key,
      product_type_label: label,
      produto_generico: prodGen,
      categoria_macro: macro,
      subcategoria: sub,
      onde_guardamos_efetivo: loc,
    });
    const toStrArr = (raw: unknown): string[] =>
      Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : [];
    quotableSeedDocs.push({
      id: taxDoc.id,
      product_type_key: key,
      active: true,
      quotable: true,
      produto_generico: prodGen,
      product_type_label: label,
      categoria_macro: macro || undefined,
      subcategoria: sub || undefined,
      culinary_form_class:
        typeof taxDoc.culinary_form_class === 'string' ? taxDoc.culinary_form_class : null,
      allowed_measure_families: Array.isArray(taxDoc.allowed_measure_families)
        ? (taxDoc.allowed_measure_families.filter(
            (f): f is 'mass' | 'volume' | 'unit' =>
              f === 'mass' || f === 'volume' || f === 'unit',
          ) as Array<'mass' | 'volume' | 'unit'>)
        : null,
      search_aliases: toStrArr(taxDoc.search_aliases),
      keywords: toStrArr(taxDoc.keywords),
      positive_keywords: toStrArr(taxDoc.positive_keywords),
      synonyms: toStrArr(taxDoc.synonyms),
      negative_keywords: toStrArr(taxDoc.negative_keywords),
      excluded_terms: toStrArr(taxDoc.excluded_terms),
    });
  }
  const activeQuotableKeySet = new Set(activeQuotableTaxonomyNodesByKey.keys());
  const layer3QuotableClassifier =
    quotableSeedDocs.length > 0
      ? buildDeterministicTaxonomyClassifier(quotableSeedDocs, activeQuotableKeySet)
      : null;

  const functionalFamilyByKey = buildFunctionalFamilyByKeyMap(taxonomyDocs);
  const catalogIndexes = buildCatalogIndexes(catalogDocs);
  const { resolve: resolveCanonicalSignalKey, activeTaxonomyKeys } =
    buildCanonicalSignalKeyResolver(
      taxonomyDocs,
      basalProfile?.basalCartItems ?? [],
      catalogDocs,
    );
  const strictTaxonomyMode = activeTaxonomyKeys.size > 0;

  // Consolida `preferencias_itens` + `item_preferences` + `feedback` em um mapa unificado por `product_type_key`
  const prefByKey = new Map<string, Record<string, unknown> & { id: string }>();
  const itemPrefUpdatedAtMsByKey = new Map<string, number>();
  const exclusionTsMsByKey = new Map<string, number>();
  const legacyPrefDocsWithExclusionByKey = new Map<string, string[]>();

  const getOrCreateMergedPref = (key: string): Record<string, unknown> & { id: string } => {
    const existing = prefByKey.get(key) ?? prefByKey.get(sanitizeFirestoreDocId(key));
    if (existing) return existing;
    const created: Record<string, unknown> & { id: string } = {
      id: sanitizeFirestoreDocId(key),
      product_type_key: key,
    };
    prefByKey.set(key, created);
    prefByKey.set(created.id, created);
    return created;
  };

  const ops: RecalculateUserBatchOp[] = [];

  // 1) Base: `users/{uid}/item_preferences` deduplicada por `product_type_key` canônico (mantém o registro mais recente)
  let unresolvedItemPreferencesCount = 0;
  let itemPreferencesDeduplicatedCount = 0;
  const itemPrefsGroupedByKey = new Map<
    string,
    Array<{ doc: Record<string, unknown> & { id: string }; tsMs: number }>
  >();

  for (const itemPref of itemPreferences) {
    const resolvedKey = resolveCanonicalSignalKey([
      readNonEmptyString(itemPref, ['product_type_key', 'productTypeKey']),
      readNonEmptyString(itemPref, ['itemKey', 'item_key']),
      readNonEmptyString(itemPref, ['produto_generico', 'produtoGenerico', 'product_type_label']),
      itemPref.id,
    ]);
    if (!resolvedKey) {
      unresolvedItemPreferencesCount += 1;
      continue;
    }

    const itemPrefTsMs =
      parseIsoTimestampMs(
        itemPref.updatedAt ??
          itemPref.updated_at ??
          itemPref.lastUpdated ??
          itemPref.createdAt ??
          itemPref.created_at,
      ) ?? 0;

    const bucket = itemPrefsGroupedByKey.get(resolvedKey) ?? [];
    bucket.push({ doc: itemPref, tsMs: itemPrefTsMs });
    itemPrefsGroupedByKey.set(resolvedKey, bucket);
  }

  const winningItemPrefByKey = new Map<string, Record<string, unknown> & { id: string }>();
  const duplicateItemPrefIdsByKey = new Map<string, string[]>();

  for (const [resolvedKey, entries] of itemPrefsGroupedByKey.entries()) {
    const canonicalDocId = sanitizeFirestoreDocId(resolvedKey);
    // Ordena do mais recente para o mais antigo; em empate de timestamp, prioriza docId canônico
    entries.sort((a, b) => {
      if (b.tsMs !== a.tsMs) return b.tsMs - a.tsMs;
      const aCanonical = a.doc.id === canonicalDocId ? 1 : 0;
      const bCanonical = b.doc.id === canonicalDocId ? 1 : 0;
      if (bCanonical !== aCanonical) return bCanonical - aCanonical;
      return b.doc.id.localeCompare(a.doc.id);
    });

    const winner = entries[0]!;
    const itemPref = winner.doc;
    winningItemPrefByKey.set(resolvedKey, itemPref);
    itemPrefUpdatedAtMsByKey.set(resolvedKey, winner.tsMs);

    const dupIds = entries
      .map((entry) => entry.doc.id)
      .filter((docId) => docId !== canonicalDocId);
    if (dupIds.length > 0) {
      duplicateItemPrefIdsByKey.set(resolvedKey, dupIds);
      itemPreferencesDeduplicatedCount += entries.length > 1 ? entries.length - 1 : 0;
    }

    const merged = getOrCreateMergedPref(resolvedKey);
    const isManualFreq = itemPref.isManualFrequency === true || itemPref.manual_override === true;
    const freqClass = readNonEmptyString(itemPref, [
      'frequencyClassification',
      'frequency_classification',
    ]).toLowerCase();

    if (itemPref.excludedFromHouse === true || itemPref.ignorar_reposicao === true) {
      merged.excludedFromHouse = true;
      merged.ignorar_reposicao = true;
      merged.is_recurring = false;
      merged.isRecurring = false;
      merged.recurrence_source = 'user_preference';
      exclusionTsMsByKey.set(resolvedKey, Math.max(exclusionTsMsByKey.get(resolvedKey) ?? 0, winner.tsMs));
    }

    if (
      itemPref.isSpot === true ||
      itemPref.is_spot === true ||
      (isManualFreq &&
        (freqClass === 'ocasional' || freqClass === 'esporadico' || freqClass === 'spot'))
    ) {
      merged.is_spot = true;
      merged.isSpot = true;
      merged.is_recurring = false;
      merged.isRecurring = false;
      merged.recurrence_source = 'user_preference';
    } else if (isManualFreq && freqClass === 'recorrente') {
      merged.is_recurring = true;
      merged.isRecurring = true;
      merged.recurrence_source = 'user_preference';
    }

    const rawCustomCycle = coerceNumber(itemPref.customCycleDays ?? itemPref.custom_cycle_days);
    if (isManualFreq && rawCustomCycle !== undefined && rawCustomCycle >= 1 && rawCustomCycle <= 365) {
      merged.custom_cycle_days = Math.round(rawCustomCycle);
      merged.customCycleDays = Math.round(rawCustomCycle);
      merged.isManualFrequency = true;
    }

    const prefRoom = readNonEmptyString(itemPref, ['onde_guardamos_efetivo', 'ondeGuardamos', 'comodo']);
    if (prefRoom && prefRoom !== 'Outro' && !merged.onde_guardamos_efetivo) {
      merged.onde_guardamos_efetivo = prefRoom;
    }
    const prefSku = readNonEmptyString(itemPref, ['sku_preferido']);
    if (prefSku && !merged.sku_preferido) {
      merged.sku_preferido = prefSku;
    }
  }

  // 2) Merge com `users/{uid}/preferencias_itens` (deduplicado por `product_type_key` canônico, respeitando `updatedAt` mais recente)
  const legacyPrefsGroupedByKey = new Map<
    string,
    Array<{ doc: Record<string, unknown> & { id: string }; tsMs: number }>
  >();

  for (const pref of preferences) {
    const explicitPtk = readNonEmptyString(pref, ['product_type_key', 'productTypeKey']);
    const resolvedByTaxonomy = resolveCanonicalSignalKey([
      explicitPtk,
      readNonEmptyString(pref, ['itemKey', 'item_key']),
      readNonEmptyString(pref, ['produto_generico', 'produtoGenerico', 'product_type_label']),
      pref.id,
    ]);
    const resolvedKey = strictTaxonomyMode
      ? resolvedByTaxonomy
      : (resolvedByTaxonomy ?? explicitPtk) || pref.id;

    if (!resolvedKey) {
      unresolvedItemPreferencesCount += 1;
      continue;
    }

    const legacyPrefTsMs =
      parseIsoTimestampMs(
        pref.updatedAt ?? pref.updated_at ?? pref.last_updated ?? pref.createdAt ?? pref.created_at,
      ) ?? 0;

    if (pref.excludedFromHouse === true || pref.ignorar_reposicao === true) {
      const list = legacyPrefDocsWithExclusionByKey.get(resolvedKey) ?? [];
      list.push(pref.id);
      legacyPrefDocsWithExclusionByKey.set(resolvedKey, list);
    }

    const bucket = legacyPrefsGroupedByKey.get(resolvedKey) ?? [];
    bucket.push({ doc: pref, tsMs: legacyPrefTsMs });
    legacyPrefsGroupedByKey.set(resolvedKey, bucket);
  }

  for (const [resolvedKey, entries] of legacyPrefsGroupedByKey.entries()) {
    const canonicalDocId = sanitizeFirestoreDocId(resolvedKey);
    entries.sort((a, b) => {
      if (b.tsMs !== a.tsMs) return b.tsMs - a.tsMs;
      const aCanonical = a.doc.id === canonicalDocId ? 1 : 0;
      const bCanonical = b.doc.id === canonicalDocId ? 1 : 0;
      if (bCanonical !== aCanonical) return bCanonical - aCanonical;
      return b.doc.id.localeCompare(a.doc.id);
    });

    const winner = entries[0]!;
    const pref = winner.doc;
    const legacyPrefTsMs = winner.tsMs;
    const existing = prefByKey.get(resolvedKey);
    const existingItemPrefTsMs = itemPrefUpdatedAtMsByKey.get(resolvedKey) ?? 0;
    const itemPrefIsStrictlyNewer =
      Boolean(existing) &&
      existingItemPrefTsMs > 0 &&
      legacyPrefTsMs > 0 &&
      existingItemPrefTsMs > legacyPrefTsMs;

    const combined: Record<string, unknown> & { id: string } = existing
      ? itemPrefIsStrictlyNewer
        ? { ...pref, ...existing, id: canonicalDocId, product_type_key: resolvedKey }
        : { ...existing, ...pref, id: canonicalDocId, product_type_key: resolvedKey }
      : { ...pref, id: canonicalDocId, product_type_key: resolvedKey };

    if (
      (combined.excludedFromHouse === true || combined.ignorar_reposicao === true) &&
      !itemPrefIsStrictlyNewer
    ) {
      exclusionTsMsByKey.set(
        resolvedKey,
        Math.max(exclusionTsMsByKey.get(resolvedKey) ?? 0, legacyPrefTsMs),
      );
    }

    prefByKey.set(resolvedKey, combined);
    prefByKey.set(pref.id, combined);
    prefByKey.set(canonicalDocId, combined);
  }

  // 3) Eventos de feedback (`users/{uid}/feedback`: `quero_comprar`, `ainda_tenho`, `agora_nao`, `acabou_antes`, `nao_tenho_interesse`)
  const feedbackBucketsByKey = new Map<string, FeedbackEvent[]>();
  let unresolvedFeedbackCount = 0;
  for (const fbDoc of feedbackEvents) {
    const action = normalizeUserFeedbackAction(fbDoc.acao ?? fbDoc.type ?? fbDoc.feedback ?? fbDoc.action);
    if (!action) continue;
    const resolvedKey = resolveCanonicalSignalKey([
      readNonEmptyString(fbDoc, ['product_type_key', 'productTypeKey']),
      readNonEmptyString(fbDoc, ['itemKey', 'item_key']),
      readNonEmptyString(fbDoc, ['produtoGenerico', 'produto_generico', 'product_type_label']),
    ]);
    if (!resolvedKey) {
      unresolvedFeedbackCount += 1;
      continue;
    }

    const tsMs = parseIsoTimestampMs(
      fbDoc.timestamp ??
        fbDoc.createdAt ??
        fbDoc.created_at ??
        fbDoc.updatedAt ??
        fbDoc.updated_at ??
        fbDoc.data ??
        fbDoc.date ??
        fbDoc.created,
    );
    // Não fabrica `referenceMs` para feedbacks sem timestamp válido — evita que registros legados/órfãos
    // sejam tratados como cliques de "hoje" e sobrescrevam compras reais ou a janela de validade de 7 dias.
    if (tsMs === null) {
      unresolvedFeedbackCount += 1;
      continue;
    }
    const dateIso = new Date(tsMs).toISOString();
    const bucket = feedbackBucketsByKey.get(resolvedKey) ?? [];
    bucket.push({ type: action, date: dateIso });
    feedbackBucketsByKey.set(resolvedKey, bucket);
  }

  const reactivatedKeys = new Map<string, { reactivatedAtIso: string }>();

  for (const [resolvedKey, events] of feedbackBucketsByKey.entries()) {
    const merged = getOrCreateMergedPref(resolvedKey);
    const existingHistory = Array.isArray(merged.feedback_history)
      ? (merged.feedback_history as FeedbackEvent[])
      : [];
    const combinedEvents = [...existingHistory, ...events].sort(
      (a, b) => (parseIsoTimestampMs(a.date) ?? 0) - (parseIsoTimestampMs(b.date) ?? 0),
    );
    merged.feedback_history = combinedEvents;
    const latest = combinedEvents[combinedEvents.length - 1];
    if (latest) {
      merged.last_feedback_type = latest.type;
      merged.last_feedback_date = latest.date;
      // Mantém `feedback_history` datado como fonte da verdade para que compras reais posteriores
      // sobreponham feedbacks antigos (sem fallback indevido para `manual_feedback` sem data).
      if ('manual_feedback' in merged) {
        delete merged.manual_feedback;
      }

      // Reativação explícita via `quero_comprar`:
      // apenas quando o evento `quero_comprar` ainda estiver dentro da janela válida (<= 7d) e
      // for mais recente que uma exclusão prévia em Preferências.
      if (latest.type === 'quero_comprar') {
        const latestMs = parseIsoTimestampMs(latest.date) ?? 0;
        const isWithinFreshWindow =
          latestMs > 0 &&
          Math.max(0, referenceMs - latestMs) <= BUY_NOW_FEEDBACK_VALIDITY_DAYS * 86_400_000;
        const exclusionTsMs = exclusionTsMsByKey.get(resolvedKey) ?? 0;
        const wasExcludedInPrefs =
          merged.excludedFromHouse === true || merged.ignorar_reposicao === true;
        const shouldClearExclusion =
          isWithinFreshWindow &&
          wasExcludedInPrefs &&
          (latestMs > exclusionTsMs || exclusionTsMs === 0);

        if (shouldClearExclusion) {
          merged.excludedFromHouse = false;
          merged.ignorar_reposicao = false;
          merged.is_spot = false;
          merged.isSpot = false;
          merged.is_recurring = true;
          merged.isRecurring = true;
          merged.agora_nao_consecutive_votes = 0;
          merged.snoozed_until = null;
          merged.reactivated_by_feedback = 'quero_comprar';
          merged.reactivated_at = latest.date;
          reactivatedKeys.set(resolvedKey, { reactivatedAtIso: latest.date });
        } else if (isWithinFreshWindow) {
          // Mesmo quando não estava em `excludedFromHouse`, `quero_comprar` fresco zera qualquer resíduo da escada/soneca
          merged.agora_nao_consecutive_votes = 0;
          merged.snoozed_until = null;
        }
      }
    }
  }

  // 4) Upsert idempotente por `product_type_key` canônico em `users/{uid}/item_preferences`
  //    para deduplicar docs legados/repetidos e persistir reativações explícitas via `quero_comprar`.
  const itemPrefKeysToPersist = new Set<string>([
    ...duplicateItemPrefIdsByKey.keys(),
    ...reactivatedKeys.keys(),
  ]);

  for (const resolvedKey of itemPrefKeysToPersist) {
    const canonicalDocId = sanitizeFirestoreDocId(resolvedKey);
    const winningDoc = winningItemPrefByKey.get(resolvedKey);
    const reactivation = reactivatedKeys.get(resolvedKey);
    const dupIds = duplicateItemPrefIdsByKey.get(resolvedKey) ?? [];

    const basePayload: Record<string, unknown> = winningDoc
      ? { ...winningDoc }
      : {};
    delete basePayload.id;

    const canonicalPayload: Record<string, unknown> = {
      ...basePayload,
      product_type_key: resolvedKey,
      itemKey: resolvedKey,
      ...(reactivation
        ? {
            excludedFromHouse: false,
            ignorar_reposicao: false,
            isSpot: false,
            is_spot: false,
            isRecurring: true,
            is_recurring: true,
            agora_nao_consecutive_votes: 0,
            snoozed_until: null,
            reactivated_by_feedback: 'quero_comprar',
            reactivated_at: reactivation.reactivatedAtIso,
            updatedAt: nowIso,
            updated_at: nowIso,
          }
        : {
            updatedAt:
              basePayload.updatedAt ?? basePayload.updated_at ?? nowIso,
            updated_at:
              basePayload.updated_at ?? basePayload.updatedAt ?? nowIso,
          }),
    };

    ops.push({
      type: 'set',
      collectionPath: `users/${uid}/item_preferences`,
      docId: canonicalDocId,
      data: canonicalPayload,
      merge: true,
    });

    for (const dupId of dupIds) {
      if (dupId !== canonicalDocId) {
        ops.push({
          type: 'delete',
          collectionPath: `users/${uid}/item_preferences`,
          docId: dupId,
        });
      }
    }

    if (reactivation) {
      const legacyExclusionIds = legacyPrefDocsWithExclusionByKey.get(resolvedKey) ?? [];
      for (const legacyDocId of legacyExclusionIds) {
        ops.push({
          type: 'set',
          collectionPath: `users/${uid}/preferencias_itens`,
          docId: legacyDocId,
          data: {
            product_type_key: resolvedKey,
            excludedFromHouse: false,
            ignorar_reposicao: false,
            isRecurring: true,
            is_recurring: true,
            agora_nao_consecutive_votes: 0,
            snoozed_until: null,
            reactivated_by_feedback: 'quero_comprar',
            reactivated_at: reactivation.reactivatedAtIso,
            updated_at: nowIso,
          },
          merge: true,
        });
      }
    }
  }
  const nextExpandedIds = new Set<string>();
  const pendingExpandedDocs: Array<{
    docId: string;
    productTypeKey: string;
    payload: Record<string, unknown>;
  }> = [];
  const allUserPurchaseInstances: PurchaseInstance[] = [];
  const allUserReceiptDatesIso: string[] = [];
  const allUserTrips: HouseTripRecord[] = [];
  const eventsByKey = new Map<
    string,
    {
      product_type_key: string;
      product_type_label: string;
      produto_generico: string;
      categoria_macro: string;
      subcategoria: string;
      onde_guardamos_efetivo: string;
      timestampsMs: number[];
      instances: PurchaseInstance[];
      totalQuantity: number;
      lastPrice: number | null;
      lastPurchaseId: string;
      lastMarket: string;
    }
  >();

  let userPrefsPreserved = 0;

  for (const purchase of purchases) {
    const compraId = purchase.id;
    const purchaseDateMs =
      parseIsoTimestampMs(
        purchase.data_emissao ?? purchase.data_compra ?? purchase.data ?? purchase.created_at,
      ) ?? referenceMs;
    const purchaseDateIso = new Date(purchaseDateMs).toISOString();
    allUserReceiptDatesIso.push(purchaseDateIso);
    const rawMercado = readNonEmptyString(purchase, [
      'estabelecimento',
      'mercado',
      'supermercado',
      'store_name',
      'emitente',
      'rede',
    ]);
    const mercado = normalizarSupermercado(rawMercado);
    if (mercado && rawMercado && mercado !== rawMercado) {
      ops.push({
        type: 'set',
        collectionPath: `users/${uid}/compras`,
        docId: compraId,
        data: {
          estabelecimento: mercado,
          mercado,
          supermercado: mercado,
          rede: mercado,
          estabelecimento_original: rawMercado,
          updated_at: nowIso,
        },
        merge: true,
      });
    }

    const rawItems = Array.isArray(purchase.itens)
      ? purchase.itens
      : Array.isArray(purchase.items)
        ? purchase.items
        : [];
    allUserTrips.push({
      date: purchaseDateIso,
      itemCount: rawItems.length > 0 ? rawItems.length : 1,
    });

    for (let idx = 0; idx < rawItems.length; idx += 1) {
      const entry = rawItems[idx];
      if (!entry || typeof entry !== 'object') continue;
      const rawItem = entry as Record<string, unknown>;

      const rawDesc = readNonEmptyString(rawItem, [
        'descricaoOriginal',
        'descricao_raw',
        'descricao',
        'description',
        'nome',
        'name',
      ]);
      if (!rawDesc) continue;

      const ean =
        extractCanonicalEan(rawItem.ean) ??
        extractCanonicalEan(rawItem.gtin) ??
        extractCanonicalEan(rawItem.barcode) ??
        null;

      const unidadeRaw = readNonEmptyString(rawItem, ['unidade_efetiva', 'unidade_raw', 'unidade', 'unit']);
      const quantidade = coerceNumber(rawItem.quantidade_efetiva ?? rawItem.quantidade ?? rawItem.qty) ?? 1;
      const rawValorUnitario = coerceNumber(
        rawItem.valorUnitario ?? rawItem.valor_unitario ?? rawItem.preco_unitario_efetivo ?? rawItem.unitPrice,
      );
      const valorTotal = coerceNumber(
        rawItem.valorTotal ?? rawItem.valor_total ?? rawItem.totalPrice,
      );
      const valorUnitario =
        rawValorUnitario !== undefined && rawValorUnitario > 0
          ? rawValorUnitario
          : valorTotal !== undefined && valorTotal > 0 && quantidade > 0
            ? Number((valorTotal / quantidade).toFixed(2))
            : rawValorUnitario;

      const itemNcm = readNonEmptyString(rawItem, ['ncm', 'NCM', 'codigo_ncm']) || undefined;
      const ingestion = ingestReceiptItem({
        descricao_raw: rawDesc,
        ean: ean ?? undefined,
        gtin: ean ?? undefined,
        ncm: itemNcm,
        unidade_raw: unidadeRaw || undefined,
        quantidade,
        valor_unitario: valorUnitario,
        valor_total: valorTotal,
      });
      if (ingestion.descartado_como_ruido) continue;

      const identity = buildCanonicalIdentitySignature({
        ean: ean ?? undefined,
        gtin: ean ?? undefined,
        normalizedDescription: ingestion.descricao_normalizada_salva,
        rawDescription: rawDesc,
      });

      const explicitCatalogId = readNonEmptyString(rawItem, ['catalog_id', 'catalogId']);
      const derivedCatalogId = sanitizeFirestoreDocId(
        explicitCatalogId || identity.canonicalEan || ingestion.chave_compacta_descricao,
      );

      // Match com global_products_catalog (somente leitura)
      const catalogMatch =
        (explicitCatalogId ? catalogIndexes.byCatalogId.get(explicitCatalogId) : undefined) ??
        catalogIndexes.byCatalogId.get(derivedCatalogId) ??
        (identity.canonicalEan ? catalogIndexes.byEan.get(identity.canonicalEan) : undefined) ??
        (identity.identityKey ? catalogIndexes.byIdentityKey.get(identity.identityKey) : undefined) ??
        catalogIndexes.byCompactKey.get(ingestion.chave_compacta_descricao) ??
        (identity.assinaturaCompacta
          ? catalogIndexes.byAlias.get(identity.assinaturaCompacta)
          : undefined) ??
        null;

      // Resolve taxonomia base: catálogo global > item salvo na compra
      const itemMacro = normalizeCategoriaMacro(readNonEmptyString(rawItem, ['categoria_macro'])) ?? '';
      const itemSub = readNonEmptyString(rawItem, ['subcategoria']);
      const itemGeneric = sanitizeCanonicalGenericName(readNonEmptyString(rawItem, ['produto_generico']));
      const itemKey = readNonEmptyString(rawItem, ['product_type_key']);
      const itemLoc = readNonEmptyString(rawItem, ['onde_guardamos_efetivo', 'comodo']);
      const itemContaminated = isContaminatedCatalogTaxonomy(rawItem).contaminated;

      let categoria_macro = catalogMatch?.categoria_macro ?? (!itemContaminated ? itemMacro : '');
      let subcategoria =
        catalogMatch?.subcategoria ??
        (!itemContaminated && !isLegacyTaxonomyValue(itemSub, { treatOutrosAsLegacy: true }) ? itemSub : '');
      let produto_generico = catalogMatch?.produto_generico ?? (!itemContaminated ? itemGeneric : '');
      let product_type_key =
        catalogMatch?.product_type_key ??
        (!itemContaminated && isValidCanonicalProductTypeKey(itemKey) ? itemKey : '');
      let product_type_label =
        catalogMatch?.product_type_label ?? (produto_generico || '');
      let onde_guardamos_efetivo: string =
        catalogMatch?.onde_guardamos_efetivo ??
        (itemLoc && itemLoc !== 'Outro' ? (itemLoc as OndeGuardamosEfetivo) : '');

      // Precedência máxima: preferências do usuário (`users/{uid}/preferencias_itens`)
      const matchedPref =
        (product_type_key ? prefByKey.get(product_type_key) : undefined) ??
        (itemKey ? prefByKey.get(itemKey) : undefined);

      let userCustomizedDisplayName = '';
      if (matchedPref && isUserCustomizedPreference(matchedPref)) {
        const prefMacro = normalizeCategoriaMacro(
          readNonEmptyString(matchedPref, ['custom_categoria_macro', 'categoria_macro']),
        );
        const prefSub = readNonEmptyString(matchedPref, ['custom_subcategoria', 'subcategoria']);
        const prefGen = readNonEmptyString(matchedPref, ['custom_produto_generico', 'produto_generico']);
        const prefKey = readNonEmptyString(matchedPref, ['custom_product_type_key', 'product_type_key']);
        const prefLabel = readNonEmptyString(matchedPref, [
          'custom_product_type_label',
          'descricao_generica_customizada',
          'display_name',
          'product_type_label',
        ]);
        const prefLoc = readNonEmptyString(matchedPref, [
          'custom_onde_guardamos_efetivo',
          'custom_comodo',
          'onde_guardamos_efetivo',
          'comodo',
        ]);

        if (prefMacro) categoria_macro = prefMacro;
        if (prefSub) subcategoria = prefSub;
        if (prefGen) produto_generico = prefGen;
        if (prefKey) product_type_key = prefKey;
        if (prefLabel) {
          product_type_label = prefLabel;
          userCustomizedDisplayName = prefLabel;
        }
        if (prefLoc && prefLoc !== 'Outro') onde_guardamos_efetivo = prefLoc;
        userPrefsPreserved += 1;
      }

      const isolatedGpc = readNonEmptyString(rawItem, ['gpc', 'gpc_label', 'gpc_description']);
      const expandedDocId = buildUnifiedExpandedItemDocId(compraId, idx);
      nextExpandedIds.add(expandedDocId);

      const resolvedEan = identity.canonicalEan ?? catalogMatch?.ean ?? ean ?? null;
      const resolvedGtinSource = identity.canonicalEan
        ? 'sefaz'
        : catalogMatch?.gtin_source ?? null;
      const resolvedCleanDisplayName =
        catalogMatch?.clean_display_name ||
        readNonEmptyString(rawItem, ['clean_display_name']) ||
        null;
      const resolvedCommercialName =
        catalogMatch?.commercial_name ||
        readNonEmptyString(rawItem, ['commercial_name']) ||
        null;
      const resolvedBrand =
        catalogMatch?.brand || readNonEmptyString(rawItem, ['brand', 'marca']) || null;
      const resolvedImageUrl =
        catalogMatch?.image_url ||
        readNonEmptyString(rawItem, ['image_url', 'foto_url', 'imageUrl', 'fotoUrl']) ||
        null;
      const resolvedPriceBasis =
        catalogMatch?.price_basis || readNonEmptyString(rawItem, ['price_basis']) || null;
      const effectiveUnit = unidadeRaw || ingestion.embalagem.unidade || 'UN';
      const isWeighableItem =
        (resolvedPriceBasis ?? '').toUpperCase() === 'PER_WEIGHT' ||
        effectiveUnit.toUpperCase() === 'KG';

      // Bloco D: Isolamento de bazar durável (não-recorrente/não-cotável) e reconciliação de chaves órfãs via Camada 3
      const bazarCheck = isDurableBazarItem({
        ncm: itemNcm ?? null,
        description: rawDesc,
        cleanDisplayName: resolvedCleanDisplayName,
        commercialName: resolvedCommercialName,
        productTypeKey: product_type_key || itemKey || null,
      });
      let isNonRecurringBazar = false;
      let isQuotableItem = true;

      if (bazarCheck.is_bazar) {
        isNonRecurringBazar = true;
        isQuotableItem = false;
        categoria_macro = 'Casa e utilidades';
        subcategoria = 'Utilidades Domésticas';
        produto_generico = 'Bazar / Utilidades Duráveis';
        product_type_key = BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY;
        product_type_label = 'Bazar / Utilidades Duráveis';
        onde_guardamos_efetivo = 'Despensa/Armário';
      } else if (activeQuotableKeySet.size > 0) {
        const currentKeyLower = (product_type_key || '').trim().toLowerCase();
        const isMissingOrNonCanonical =
          !currentKeyLower || !isValidCanonicalProductTypeKey(currentKeyLower);
        const isExplicitlyDeactivated = Boolean(
          currentKeyLower && deactivatedTaxonomyKeys.has(currentKeyLower),
        );
        const isFullTaxonomyWhitelistLoaded = activeQuotableKeySet.size >= 20;
        const requiresWhitelistReconciliation =
          !activeQuotableKeySet.has(currentKeyLower) &&
          (isMissingOrNonCanonical ||
            isExplicitlyDeactivated ||
            isFullTaxonomyWhitelistLoaded ||
            !catalogMatch);

        if (requiresWhitelistReconciliation) {
          // Chave ausente, desativada ou órfã (ex.: `cha_leao_fuze_boldo`) -> tenta reconciliar via Camada 3 nos nós cotáveis
          const reconciliationTitle =
            resolvedCommercialName || resolvedCleanDisplayName || rawDesc;
          const l3Match =
            layer3QuotableClassifier && reconciliationTitle
              ? classifyStoreSkuDeterministicallyByTaxonomy({
                  network: 'mambo',
                  storeProductName: reconciliationTitle,
                  brand: resolvedBrand,
                  measurementUnit: effectiveUnit,
                  unitMultiplier: null,
                  storeCategoryPaths: [],
                  classifier: layer3QuotableClassifier,
                })
              : null;
          const reconciledNode =
            l3Match && activeQuotableTaxonomyNodesByKey.has(l3Match.mapped_product_type_key)
              ? activeQuotableTaxonomyNodesByKey.get(l3Match.mapped_product_type_key)!
              : null;
          if (reconciledNode) {
            product_type_key = reconciledNode.product_type_key;
            product_type_label = userCustomizedDisplayName || reconciledNode.product_type_label;
            produto_generico = reconciledNode.produto_generico;
            if (reconciledNode.categoria_macro) categoria_macro = reconciledNode.categoria_macro;
            if (reconciledNode.subcategoria) subcategoria = reconciledNode.subcategoria;
            if (!onde_guardamos_efetivo) {
              onde_guardamos_efetivo = reconciledNode.onde_guardamos_efetivo;
            }
            isQuotableItem = true;
          } else {
            // Falha na reconciliação: mantém histórico em itens_expandidos mas bloqueia cotação/previsão
            isQuotableItem = false;
          }
        }
      }

      const resolvedDisplayName =
        userCustomizedDisplayName ||
        (isWeighableItem
          ? resolvedCleanDisplayName || product_type_label || produto_generico
          : resolvedCommercialName || resolvedCleanDisplayName || product_type_label || produto_generico) ||
        null;

      const expandedPayload: Record<string, unknown> = {
        id: expandedDocId,
        uid,
        compra_id: compraId,
        catalog_id: catalogMatch?.catalogId ?? derivedCatalogId,
        ean: resolvedEan,
        ...(resolvedEan ? { gtin: resolvedEan } : {}),
        ...(resolvedGtinSource ? { gtin_source: resolvedGtinSource } : {}),
        canonical_identity_key: identity.identityKey,
        chave_compacta_descricao: ingestion.chave_compacta_descricao,
        descricao_original: rawDesc,
        descricao_normalizada: ingestion.descricao_normalizada_salva,
        ...(resolvedCleanDisplayName ? { clean_display_name: resolvedCleanDisplayName } : {}),
        ...(resolvedCommercialName ? { commercial_name: resolvedCommercialName } : {}),
        ...(resolvedDisplayName ? { display_name: resolvedDisplayName } : {}),
        ...(resolvedBrand ? { brand: resolvedBrand, marca: resolvedBrand } : {}),
        ...(resolvedImageUrl ? { image_url: resolvedImageUrl, foto_url: resolvedImageUrl } : {}),
        ...(resolvedPriceBasis ? { price_basis: resolvedPriceBasis } : {}),
        mercado: mercado || null,
        data_compra: purchaseDateIso,
        quantidade_efetiva: quantidade,
        unidade_efetiva: effectiveUnit,
        preco_unitario_efetivo: valorUnitario ?? null,
        valor_total: valorTotal ?? (valorUnitario !== undefined ? Number((valorUnitario * quantidade).toFixed(2)) : null),
        categoria_macro,
        subcategoria,
        produto_generico,
        product_type_key,
        product_type_label: product_type_label || produto_generico,
        onde_guardamos_efetivo,
        comodo: onde_guardamos_efetivo,
        quotable: isQuotableItem,
        ...(isNonRecurringBazar ? { non_recurring: true } : {}),
        needs_curation: isNonRecurringBazar
          ? false
          : !isQuotableItem || !product_type_key || !categoria_macro,
        ...(isolatedGpc ? { gpc: isolatedGpc } : {}),
        recalculated_at: nowIso,
        updated_at: nowIso,
      };

      pendingExpandedDocs.push({
        docId: expandedDocId,
        productTypeKey: product_type_key,
        payload: expandedPayload,
      });

      if (product_type_key && isQuotableItem && !isNonRecurringBazar) {
        const resolvedSizeText =
          catalogMatch?.size_text ||
          readNonEmptyString(rawItem, [
            'tamanho',
            'gramatura',
            'peso_liquido',
            'volume',
            'size',
            'size_text',
          ]) ||
          rawDesc;
        const instance: PurchaseInstance = {
          date: purchaseDateIso,
          quantity: quantidade,
          unitPrice: valorUnitario ?? 0,
          totalPrice:
            valorTotal ??
            (valorUnitario !== undefined ? Number((valorUnitario * quantidade).toFixed(2)) : undefined),
          market: mercado || undefined,
          unit: effectiveUnit,
          itemName: product_type_label || produto_generico || rawDesc,
          productKey: product_type_key,
          ean: ean ?? undefined,
          sizeText: resolvedSizeText,
        };
        allUserPurchaseInstances.push(instance);

        const currentGroup = eventsByKey.get(product_type_key);
        if (currentGroup) {
          currentGroup.timestampsMs.push(purchaseDateMs);
          currentGroup.instances.push(instance);
          currentGroup.totalQuantity += quantidade;
          if (purchaseDateMs >= Math.max(...currentGroup.timestampsMs)) {
            currentGroup.lastPrice = valorUnitario ?? currentGroup.lastPrice;
            currentGroup.lastPurchaseId = compraId;
            if (mercado) currentGroup.lastMarket = mercado;
          }
        } else {
          eventsByKey.set(product_type_key, {
            product_type_key,
            product_type_label: product_type_label || produto_generico || product_type_key,
            produto_generico: produto_generico || product_type_label || product_type_key,
            categoria_macro,
            subcategoria,
            onde_guardamos_efetivo,
            timestampsMs: [purchaseDateMs],
            instances: [instance],
            totalQuantity: quantidade,
            lastPrice: valorUnitario ?? null,
            lastPurchaseId: compraId,
            lastMarket: mercado,
          });
        }
      }
    }
  }

  // Remove itens_expandidos órfãos (de compras excluídas)
  let expandedItemsRemoved = 0;
  for (const oldId of existingExpandedIds) {
    if (!nextExpandedIds.has(oldId)) {
      ops.push({
        type: 'delete',
        collectionPath: `users/${uid}/itens_expandidos`,
        docId: oldId,
      });
      expandedItemsRemoved += 1;
    }
  }

  // Recalcula recorrência, ciclo efetivo e previsões via Motor 3.0 unificado (com Horizonte da Casa H e blackouts globais)
  const total90dPurchasesCount = countDistinct90dPurchases(allUserPurchaseInstances, nowIso);
  const globalReceiptGapsDetected = detectGlobalReceiptBlackouts(allUserReceiptDatesIso).length;
  const houseTripHorizonDays = computeHouseTripHorizonDays({
    trips: allUserTrips,
    purchaseDates: allUserReceiptDatesIso,
    householdShoppingFrequency: basalProfile?.summary.shopping_frequency ?? null,
    referenceDate: nowIso,
  });
  let mixedUnitsWarnings = 0;
  const predictionByKey = new Map<string, GroupRecurrencePrediction>();
  const realGroupsForBasal = new Map<string, RealGroupSnapshotForBasal>();
  for (const [ptk, group] of eventsByKey.entries()) {
    const docId = sanitizeFirestoreDocId(ptk);
    const pref = prefByKey.get(ptk) ?? prefByKey.get(docId) ?? null;
    const matchedPhysicalSpec =
      taxonomyPhysicalSpecByKey.get(ptk) ?? taxonomyPhysicalSpecByKey.get(ptk.toLowerCase()) ?? null;
    const rawExplicitTaxDays =
      taxonomyBasalDaysByKey.get(ptk) ?? taxonomyBasalDaysByKey.get(ptk.toLowerCase()) ?? null;
    const hasConfiguredPerCapita =
      taxonomyHasPerCapitaKeys.has(ptk) || taxonomyHasPerCapitaKeys.has(ptk.toLowerCase());
    const physicalCycle =
      basalProfile && matchedPhysicalSpec && (hasConfiguredPerCapita || rawExplicitTaxDays === null)
        ? computePhysicalHouseholdBasalCycle({
            spec: matchedPhysicalSpec,
            composition: basalProfile.summary.composition,
            kitchenUsage: basalProfile.summary.kitchen_usage,
            rulerRatings: basalProfile.summary.ruler_ratings,
          })
        : null;
    const taxonomyBasalCycleDays = physicalCycle
      ? physicalCycle.estimatedCycleDays
      : rawExplicitTaxDays;
    const prediction = computeRecurrenceAndPredictionForGroup({
      purchaseTimestampsMs: group.timestampsMs,
      instances: group.instances,
      referenceMs,
      userPreference: pref,
      productTypeKey: ptk,
      displayName: group.product_type_label,
      categoriaMacro: group.categoria_macro,
      subcategoria: group.subcategoria,
      ondeGuardamosEfetivo: group.onde_guardamos_efetivo,
      taxonomyBasalCycleDays,
      initialDailyConsumptionRate: physicalCycle?.dailyHouseholdConsumption ?? null,
      taxonomyBaseUnit: matchedPhysicalSpec?.base_unit ?? null,
      taxonomyTypicalNetQuantityBase: matchedPhysicalSpec?.typical_net_quantity_base ?? null,
      total90dPurchasesCount,
      userReceiptDates: allUserReceiptDatesIso,
      houseTripHorizonDays,
      householdShoppingFrequency: basalProfile?.summary.shopping_frequency ?? null,
    });
    if (prediction.has_mixed_units) {
      mixedUnitsWarnings += 1;
    }
    predictionByKey.set(ptk, prediction);

    const validTs = group.timestampsMs.filter((ms) => Number.isFinite(ms));
    const lastPurchaseMs = validTs.length > 0 ? Math.max(...validTs) : null;
    realGroupsForBasal.set(ptk, {
      product_type_key: ptk,
      product_type_label: group.product_type_label,
      produto_generico: group.produto_generico,
      categoria_macro: group.categoria_macro,
      subcategoria: group.subcategoria,
      onde_guardamos_efetivo: group.onde_guardamos_efetivo,
      purchaseCount: prediction.purchaseCount,
      distinctDatesCount: prediction.distinctDatesCount,
      lastPurchaseMs,
      lastPurchaseId: group.lastPurchaseId,
      lastMarket: group.lastMarket,
      lastPrice: prediction.last_unit_price ?? group.lastPrice,
      totalQuantity: group.totalQuantity,
    });
  }

  // Integra Perfil Basal v6 (`users/{uid}/household_profile`) com o modelo físico `per_capita_daily_consumption` da `product_taxonomy`
  // para nós sem >= 2 datas reais distintas, bloqueando nós com nota 0 (salvo se o usuário já comprou em NF)
  const basalPlan = basalProfile
    ? planBasalV6MetricsForUser({
        uid,
        profile: basalProfile,
        realGroupsByKey: realGroupsForBasal,
        prefByKey,
        taxonomyBasalDaysByKey,
        taxonomyPhysicalSpecByKey,
        basalConfigByKey,
        functionalFamilyByKey,
        houseTripHorizonDays,
        referenceMs,
        nowIso,
      })
    : {
        basalMetrics: [],
        blockedZeroCount: 0,
        realCyclePrioritizedCount: 0,
        retiredByFunctionalFamilyCount: 0,
        deduplicatedIntraBasalCount: 0,
      };

  // Prioriza entrada primária (`full_household` / `shared_regular`) por `product_type_key`
  // para que variantes `dedicated_member` (coexistência médica) não sobrescrevam o item regular da casa.
  const basalMetricByKey = new Map<string, (typeof basalPlan.basalMetrics)[number]>();
  for (const entry of basalPlan.basalMetrics) {
    const isDedicated = entry.payload.member_scope === 'dedicated_member';
    if (!basalMetricByKey.has(entry.product_type_key) || !isDedicated) {
      basalMetricByKey.set(entry.product_type_key, entry);
    }
  }

  const nextMetricIds = new Set<string>();
  const explicitlyOptedOutBasalKeys = new Set<string>();
  let feedbackReflectedCount = 0;

  for (const [ptk, group] of eventsByKey.entries()) {
    const docId = sanitizeFirestoreDocId(ptk);
    const prediction = predictionByKey.get(ptk)!;
    const prefForGroup = prefByKey.get(ptk) ?? prefByKey.get(docId) ?? null;

    // Se o usuário optou explicitamente por não-recorrente ou `nao_tenho_interesse` / `excludedFromHouse`,
    // respeita a preferência e impede reativação pelo bloco basal_v6
    const suppressedByFeedbackOrExclusion =
      prediction.active_feedback_type === 'nao_tenho_interesse' ||
      prefForGroup?.excludedFromHouse === true ||
      prefForGroup?.ignorar_reposicao === true;
    const explicitUserOptOut =
      suppressedByFeedbackOrExclusion ||
      (prediction.recurrenceSource === 'user_preference' && !prediction.isRecurring);
    if (explicitUserOptOut) {
      explicitlyOptedOutBasalKeys.add(ptk);
    }

    // Se há previsão basal ativa para este nó (< 2 datas reais distintas e sem opt-out explícito),
    // delega a escrita de metricas_previsoes para o bloco basal_v6 abaixo (evita duplicação)
    if (!explicitUserOptOut && basalMetricByKey.has(ptk)) {
      const basalEntry = basalMetricByKey.get(ptk)!;
      const basalCycle =
        typeof basalEntry.payload.estimated_cycle_days === 'number'
          ? basalEntry.payload.estimated_cycle_days
          : null;
      const basalNextIso =
        typeof basalEntry.payload.next_purchase_date === 'string'
          ? basalEntry.payload.next_purchase_date
          : null;
      const basalDaysUntil =
        typeof basalEntry.payload.days_until_next_purchase === 'number'
          ? basalEntry.payload.days_until_next_purchase
          : null;
      const rawBasalUrgency = basalEntry.payload.urgency_status;
      const basalUrgency: UrgencyStatus =
        rawBasalUrgency === 'buy_now' ||
        rawBasalUrgency === 'soon' ||
        rawBasalUrgency === 'inactive'
          ? rawBasalUrgency
          : 'not_needed';
      const basalIsInactive = basalUrgency === 'inactive';
      predictionByKey.set(ptk, {
        ...prediction,
        isRecurring: !basalIsInactive,
        recorrente: !basalIsInactive,
        recurrenceLabel: basalIsInactive ? 'Ocasional' : 'Recorrente',
        estimated_cycle_days: basalIsInactive ? null : basalCycle,
        ciclo_medio_dias: basalIsInactive ? null : basalCycle,
        next_purchase_date: basalIsInactive ? null : basalNextIso,
        proxima_compra: basalIsInactive ? null : basalNextIso,
        days_until_next_purchase: basalIsInactive ? null : basalDaysUntil,
        dias_para_proxima_compra: basalIsInactive ? null : basalDaysUntil,
        urgency_status: basalUrgency,
      });
      continue;
    }

    nextMetricIds.add(docId);
    if (prediction.active_feedback_type || prediction.feedback_calibrated_cycle === true) {
      feedbackReflectedCount += 1;
    }

    const effectiveUrgency: UrgencyStatus = suppressedByFeedbackOrExclusion
      ? 'inactive'
      : prediction.urgency_status;
    const isInactiveMetric = suppressedByFeedbackOrExclusion || effectiveUrgency === 'inactive';
    const effectiveIsRecurring = isInactiveMetric ? false : prediction.isRecurring;

    const metricPayload: Record<string, unknown> = {
      id: docId,
      uid,
      product_type_key: ptk,
      product_type_label: group.product_type_label,
      produto_generico: group.produto_generico,
      categoria_macro: group.categoria_macro,
      subcategoria: group.subcategoria,
      onde_guardamos_efetivo: group.onde_guardamos_efetivo,
      origem: 'real_history',
      previsao_origem: 'real_history',
      prediction_source: 'real_history',
      basis: prediction.prediction_basis ?? 'basal_ibge',
      prediction_basis: prediction.prediction_basis ?? 'basal_ibge',
      purchase_count: prediction.purchaseCount,
      distinct_dates_count: prediction.distinctDatesCount,
      intervals_count: Math.max(0, prediction.distinctDatesCount - 1),
      isRecurring: effectiveIsRecurring,
      recorrente: effectiveIsRecurring,
      is_recurring: effectiveIsRecurring,
      recurrence_source: prediction.recurrenceSource,
      recurrence_label: isInactiveMetric ? 'Ocasional' : prediction.recurrenceLabel,
      ...(suppressedByFeedbackOrExclusion ? { ignorar_reposicao: true } : {}),
      estimated_cycle_days: isInactiveMetric ? null : prediction.estimated_cycle_days,
      ciclo_medio_dias: isInactiveMetric ? null : prediction.ciclo_medio_dias,
      average_cycle_days: isInactiveMetric ? null : prediction.estimated_cycle_days,
      ...(isInactiveMetric
        ? { raw_estimated_cycle_days: null }
        : prediction.raw_estimated_cycle_days !== undefined
          ? { raw_estimated_cycle_days: prediction.raw_estimated_cycle_days }
          : {}),
      days_until_next_purchase: isInactiveMetric ? null : prediction.days_until_next_purchase,
      dias_para_proxima_compra: isInactiveMetric ? null : prediction.dias_para_proxima_compra,
      days_until_next: isInactiveMetric ? null : prediction.days_until_next_purchase,
      urgency_status: effectiveUrgency,
      repurchase_probability: isInactiveMetric ? 0 : (prediction.repurchase_probability ?? 0),
      house_trip_horizon_days: prediction.house_trip_horizon_days ?? houseTripHorizonDays,
      probability_band: isInactiveMetric
        ? 'low'
        : (prediction.probability_band ??
          classifyProbabilityBand(prediction.repurchase_probability ?? 0)),
      probability_band_v2: isInactiveMetric
        ? 'not_needed'
        : (prediction.probability_band_v2 ??
          classifyProbabilityBandV2(prediction.repurchase_probability ?? 0, {
            isInactive: false,
          })),
      ...(isInactiveMetric
        ? { daily_household_consumption: 0 }
        : prediction.daily_household_consumption !== undefined
          ? { daily_household_consumption: prediction.daily_household_consumption }
          : {}),
      ...(prediction.daily_household_consumption_unit
        ? { daily_household_consumption_unit: prediction.daily_household_consumption_unit }
        : {}),
      max_shelf_life_days: prediction.max_shelf_life_days ?? null,
      shelf_life_capped: prediction.shelf_life_capped === true,
      habit_pause_detected: prediction.habit_pause_detected === true,
      household_consumption_factor: prediction.household_consumption_factor ?? 1,
      subsequent_missed_trips_count: prediction.subsequent_missed_trips_count ?? 0,
      forecast_history: prediction.forecast_history ?? [],
      ...(!isInactiveMetric && prediction.snoozed_until
        ? { snoozed_until: prediction.snoozed_until }
        : {}),
      ...(prediction.agora_nao_consecutive_votes && prediction.agora_nao_consecutive_votes > 0
        ? { agora_nao_consecutive_votes: prediction.agora_nao_consecutive_votes }
        : {}),
      ...(isInactiveMetric
        ? { urgency_score: 0 }
        : prediction.urgency_score !== undefined
          ? { urgency_score: prediction.urgency_score }
          : {}),
      ...(prediction.temporal_window_used
        ? { temporal_window_used: prediction.temporal_window_used }
        : {}),
      ...(prediction.cycle_calculation_mode
        ? { cycle_calculation_mode: prediction.cycle_calculation_mode }
        : {}),
      ...(prediction.confidence ? { confidence: prediction.confidence } : {}),
      ...(prediction.confidence_reason ? { confidence_reason: prediction.confidence_reason } : {}),
      ...(prediction.daily_consumption_rate !== undefined
        ? { daily_consumption_rate: prediction.daily_consumption_rate }
        : {}),
      ...(prediction.habitual_quantity !== undefined
        ? {
            habitual_quantity: prediction.habitual_quantity,
            quantidade_habitual: prediction.habitual_quantity,
          }
        : {}),
      ...(prediction.sampling_gaps_count !== undefined
        ? { sampling_gaps_count: prediction.sampling_gaps_count }
        : {}),
      ...(prediction.global_receipt_gaps_detected !== undefined
        ? { global_receipt_gaps_detected: prediction.global_receipt_gaps_detected }
        : {}),
      ...(prediction.has_mixed_units ? { has_mixed_units: true } : {}),
      ...(prediction.is_weighable_item ? { is_weighable_item: true } : {}),
      ...(prediction.active_feedback_type
        ? { active_feedback_type: prediction.active_feedback_type }
        : {}),
      ...(prediction.active_feedback_date
        ? { active_feedback_date: prediction.active_feedback_date }
        : {}),
      feedback_calibrated_cycle: prediction.feedback_calibrated_cycle === true,
      decayed_from_buy_now: prediction.decayed_from_buy_now === true,
      ...(prediction.decay_reason ? { decay_reason: prediction.decay_reason } : {}),
      ...(prediction.overdue_cycles && prediction.overdue_cycles > 0
        ? { overdue_cycles: prediction.overdue_cycles }
        : {}),
      last_purchase_date: prediction.last_purchase_date,
      next_purchase_date: isInactiveMetric ? null : prediction.next_purchase_date,
      proxima_compra: isInactiveMetric ? null : prediction.proxima_compra,
      last_purchase_id: group.lastPurchaseId,
      last_market: group.lastMarket || null,
      last_unit_price: prediction.last_unit_price ?? group.lastPrice,
      total_quantity: Number(group.totalQuantity.toFixed(3)),
      ...(lookupFunctionalFamily(ptk, functionalFamilyByKey)
        ? { functional_family: lookupFunctionalFamily(ptk, functionalFamilyByKey) }
        : {}),
      recalculated_at: nowIso,
      updated_at: nowIso,
    };

    ops.push({
      type: 'set',
      collectionPath: `users/${uid}/metricas_previsoes`,
      docId,
      data: metricPayload,
      merge: false,
    });
  }

  // Inicializa/mantém previsões com origem "basal_v6" para nós sem >= 2 compras reais
  let basalMetricsInitialized = 0;
  for (const basalEntry of basalPlan.basalMetrics) {
    const isDedicatedMember = basalEntry.payload.member_scope === 'dedicated_member';
    if (
      explicitlyOptedOutBasalKeys.has(basalEntry.docId) ||
      (!isDedicatedMember && explicitlyOptedOutBasalKeys.has(basalEntry.product_type_key))
    ) {
      continue;
    }
    nextMetricIds.add(basalEntry.docId);
    if (
      basalEntry.payload.active_feedback_type ||
      basalEntry.payload.feedback_calibrated_cycle === true
    ) {
      feedbackReflectedCount += 1;
    }
    ops.push({
      type: 'set',
      collectionPath: `users/${uid}/metricas_previsoes`,
      docId: basalEntry.docId,
      data: basalEntry.payload,
      merge: false,
    });
    basalMetricsInitialized += 1;
  }

  // Grava todos os `users/{uid}/itens_expandidos` enriquecidos com recorrência, ciclo médio e próxima compra
  const occasionalFallbackFields = buildExpandedItemRecurrenceFields({
    purchaseCount: 1,
    distinctDatesCount: 1,
    isRecurring: false,
    recorrente: false,
    recurrenceSource: 'auto_purchase_count',
    recurrenceLabel: 'Ocasional',
    estimated_cycle_days: null,
    ciclo_medio_dias: null,
    next_purchase_date: null,
    proxima_compra: null,
    days_until_next_purchase: null,
    dias_para_proxima_compra: null,
    urgency_status: 'not_needed',
    last_purchase_date: null,
  });

  for (const entry of pendingExpandedDocs) {
    const groupPred = entry.productTypeKey ? predictionByKey.get(entry.productTypeKey) : undefined;
    const recurrenceFields = groupPred
      ? buildExpandedItemRecurrenceFields(groupPred)
      : occasionalFallbackFields;

    ops.push({
      type: 'set',
      collectionPath: `users/${uid}/itens_expandidos`,
      docId: entry.docId,
      data: {
        ...entry.payload,
        ...recurrenceFields,
      },
      merge: false,
    });
  }

  // Remove previsões/métricas de product_type_keys sem compras restantes
  let staleMetricsRemoved = 0;
  for (const oldMetricId of existingMetricIds) {
    if (!nextMetricIds.has(oldMetricId)) {
      ops.push({
        type: 'delete',
        collectionPath: `users/${uid}/metricas_previsoes`,
        docId: oldMetricId,
      });
      staleMetricsRemoved += 1;
    }
  }

  // Limpeza e sincronização retroativa de `supermarket_depara` (normalização de redes,
  // consolidação sob `{rede_slug}__{assinatura_compacta}`, preenchimento dos 5 níveis canônicos e remoção de órfãos)
  const deparaPlan =
    deparaDocs.length > 0
      ? planSupermarketDeparaSync({
          deparaDocs,
          catalogDocs,
          mode: 'full',
          nowIso,
        })
      : { writes: [], scanned: 0, updated: 0, orphansRemoved: 0 };

  for (const w of deparaPlan.writes) {
    if (w.operation === 'delete') {
      ops.push({
        type: 'delete',
        collectionPath: w.collectionPath,
        docId: w.docId,
      });
    } else {
      ops.push({
        type: 'set',
        collectionPath: w.collectionPath,
        docId: w.docId,
        data: w.data,
        merge: w.merge,
      });
    }
  }

  const { batchesCommitted } = await store.commitOperations(ops);

  // Retroalimentação idempotente das sessões de compra fechadas do usuário (`audit_shopping_sessions`)
  let sessionFeedbackSummary: RecalculateUserSummary['session_feedback'];
  if (options?.syncShoppingSessions || store instanceof FirestoreRecalculateUserStore) {
    try {
      const fb = options?.syncShoppingSessions
        ? await options.syncShoppingSessions(uid, nowIso)
        : await syncClosedShoppingSessionsFeedback({ uid, dryRun: false, nowIso });
      if (fb) {
        sessionFeedbackSummary = {
          closed_sessions_processed: fb.closed_sessions_processed,
          skipped_legacy_sessions: fb.skipped_legacy_sessions,
          depara_upserted: fb.depara_upserted,
          taxonomy_paths_incorporated: fb.taxonomy_paths_incorporated,
          skipped_orphans: fb.skipped_orphans,
          skipped_quality_gate: fb.skipped_quality_gate,
        };
      }
    } catch {
      // Falha secundária na leitura de sessões não bloqueia o recálculo concluído do usuário
    }
  }

  // Reconciliação retroativa idempotente 1-para-1 NF × Cotação (`audit_shopping_sessions`)
  let quoteMatchSummary: ReconcileUserQuoteMatchesSummary | undefined;
  const effectiveQuoteMatchStore: ReceiptQuoteMatchStore | null =
    options?.quoteMatchStore ??
    (store instanceof FirestoreRecalculateUserStore ? new FirestoreReceiptQuoteMatchStore() : null);

  if (effectiveQuoteMatchStore && purchases.length > 0) {
    try {
      const resolvedKeysByCompraId = new Map<string, Set<string>>();
      for (const expandedEntry of pendingExpandedDocs) {
        const compraIdRef =
          typeof expandedEntry.payload.compra_id === 'string'
            ? expandedEntry.payload.compra_id.trim()
            : '';
        if (!compraIdRef || !expandedEntry.productTypeKey) continue;
        const bucket = resolvedKeysByCompraId.get(compraIdRef) ?? new Set<string>();
        bucket.add(expandedEntry.productTypeKey);
        resolvedKeysByCompraId.set(compraIdRef, bucket);
      }

      const enrichedPurchasesForQuoteMatch = purchases.map((p) => {
        const extraKeys = resolvedKeysByCompraId.get(p.id);
        if (!extraKeys || extraKeys.size === 0) return p;
        const baseItems = Array.isArray(p.itens)
          ? p.itens
          : Array.isArray(p.items)
            ? p.items
            : [];
        const syntheticItems = Array.from(extraKeys).map((k) => ({ product_type_key: k }));
        return {
          ...p,
          itens: [...baseItems, ...syntheticItems],
        };
      });

      quoteMatchSummary = await reconcileUserReceiptQuoteMatches(
        {
          uid,
          purchases: enrichedPurchasesForQuoteMatch,
          nowIso,
        },
        { store: effectiveQuoteMatchStore },
      );
    } catch {
      // Falha secundária no match de cotações nunca bloqueia o recálculo concluído do usuário
    }
  }

  return {
    ok: true,
    uid,
    purchases_scanned: purchases.length,
    expanded_items_rebuilt: nextExpandedIds.size,
    expanded_items_removed: expandedItemsRemoved,
    product_groups_recalculated: eventsByKey.size,
    stale_metrics_removed: staleMetricsRemoved,
    user_preferences_preserved: userPrefsPreserved,
    item_preferences_loaded: itemPreferences.length,
    item_preferences_deduplicated: itemPreferencesDeduplicatedCount,
    quero_comprar_reactivations: reactivatedKeys.size,
    feedback_events_loaded: feedbackEvents.length,
    feedback_reflected_count: feedbackReflectedCount,
    unresolved_item_preferences_count: unresolvedItemPreferencesCount,
    unresolved_feedback_count: unresolvedFeedbackCount,
    global_receipt_gaps_detected: globalReceiptGapsDetected,
    house_trip_horizon_days: houseTripHorizonDays,
    mixed_units_warnings: mixedUnitsWarnings,
    basal_v6_profile_found: Boolean(basalProfile),
    basal_metrics_initialized: basalMetricsInitialized,
    basal_blocked_zero_count: basalPlan.blockedZeroCount,
    basal_retired_by_functional_family: basalPlan.retiredByFunctionalFamilyCount ?? 0,
    basal_deduplicated_intra_family: basalPlan.deduplicatedIntraBasalCount ?? 0,
    real_cycle_prioritized_count: basalPlan.realCyclePrioritizedCount,
    depara_updated: deparaPlan.updated,
    depara_orphans_removed: deparaPlan.orphansRemoved,
    ...(sessionFeedbackSummary ? { session_feedback: sessionFeedbackSummary } : {}),
    ...(quoteMatchSummary
      ? {
          quote_matches_linked: quoteMatchSummary.matched_and_linked,
          quote_matches: {
            purchases_evaluated: quoteMatchSummary.purchases_evaluated,
            already_linked: quoteMatchSummary.already_linked,
            matched_and_linked: quoteMatchSummary.matched_and_linked,
            unmatched: quoteMatchSummary.unmatched,
          },
        }
      : {}),
    batches_committed: batchesCommitted,
    duration_ms: Math.max(0, Date.now() - startedAt),
  };
}

export const DEFAULT_RECALCULATE_SHARED_READ_CACHE_TTL_MS = 90_000;

interface RecalculateSharedReadCacheEntry {
  expiresAtMs: number;
  docs: Array<Record<string, unknown> & { id: string }>;
}

interface RecalculateSharedReadCacheBucket {
  globalCatalog?: RecalculateSharedReadCacheEntry;
  globalCatalogInFlight?: Promise<Array<Record<string, unknown> & { id: string }>>;
  productTaxonomy?: RecalculateSharedReadCacheEntry;
  productTaxonomyInFlight?: Promise<Array<Record<string, unknown> & { id: string }>>;
}

const recalculateSharedReadCache = new WeakMap<Firestore, RecalculateSharedReadCacheBucket>();

export function clearRecalculateSharedReadCache(db?: Firestore): void {
  if (db) {
    recalculateSharedReadCache.delete(db);
  }
}

function getSharedReadCacheBucket(db: Firestore): RecalculateSharedReadCacheBucket {
  let bucket = recalculateSharedReadCache.get(db);
  if (!bucket) {
    bucket = {};
    recalculateSharedReadCache.set(db, bucket);
  }
  return bucket;
}

export class FirestoreRecalculateUserStore implements RecalculateUserStore {
  private readonly db: Firestore;
  private readonly cacheTtlMs: number;
  private readonly nowFn: () => number;

  constructor(
    db?: Firestore,
    options?: {
      sharedReadCacheTtlMs?: number;
      nowFn?: () => number;
    },
  ) {
    this.db = db ?? getDb();
    this.cacheTtlMs =
      typeof options?.sharedReadCacheTtlMs === 'number' &&
      Number.isFinite(options.sharedReadCacheTtlMs) &&
      options.sharedReadCacheTtlMs >= 0
        ? Math.floor(options.sharedReadCacheTtlMs)
        : DEFAULT_RECALCULATE_SHARED_READ_CACHE_TTL_MS;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  async listUserPurchases(uid: string): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db.collection(`users/${uid}/compras`).get();
    return snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Record<string, unknown>) }));
  }

  async listGlobalCatalog(): Promise<Array<Record<string, unknown> & { id: string }>> {
    if (this.cacheTtlMs <= 0) {
      const snap = await this.db.collection('global_products_catalog').get();
      return snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Record<string, unknown>) }));
    }

    const bucket = getSharedReadCacheBucket(this.db);
    const nowMs = this.nowFn();
    if (bucket.globalCatalog && nowMs < bucket.globalCatalog.expiresAtMs) {
      return bucket.globalCatalog.docs.map((d) => ({ ...d }));
    }
    if (bucket.globalCatalogInFlight) {
      const docs = await bucket.globalCatalogInFlight;
      return docs.map((d) => ({ ...d }));
    }

    const loadPromise = this.db
      .collection('global_products_catalog')
      .get()
      .then((snap) => {
        const docs = snap.docs.map((doc) => ({
          id: doc.id,
          ...(doc.data() as Record<string, unknown>),
        }));
        bucket.globalCatalog = {
          expiresAtMs: this.nowFn() + this.cacheTtlMs,
          docs,
        };
        return docs;
      })
      .finally(() => {
        bucket.globalCatalogInFlight = undefined;
      });

    bucket.globalCatalogInFlight = loadPromise;
    const docs = await loadPromise;
    return docs.map((d) => ({ ...d }));
  }

  async listUserPreferences(_uid: string): Promise<Array<Record<string, unknown> & { id: string }>> {
    // Dual-read legado de `users/{uid}/preferencias_itens` desligado (Bloco 3); fonte oficial única: `users/{uid}/item_preferences`.
    return [];
  }

  async listUserItemPreferences(uid: string): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db.collection(`users/${uid}/item_preferences`).get();
    return snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Record<string, unknown>) }));
  }

  async listUserFeedbackEvents(uid: string): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db.collection(`users/${uid}/feedback`).get();
    return snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Record<string, unknown>) }));
  }

  async listUserExpandedItemIds(uid: string): Promise<string[]> {
    const snap = await this.db.collection(`users/${uid}/itens_expandidos`).select().get();
    return snap.docs.map((doc) => doc.id);
  }

  async listUserMetricIds(uid: string): Promise<string[]> {
    const snap = await this.db.collection(`users/${uid}/metricas_previsoes`).select().get();
    return snap.docs.map((doc) => doc.id);
  }

  async listProductTaxonomy(): Promise<Array<Record<string, unknown> & { id: string }>> {
    if (this.cacheTtlMs <= 0) {
      const snap = await this.db.collection('product_taxonomy').get();
      return snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Record<string, unknown>) }));
    }

    const bucket = getSharedReadCacheBucket(this.db);
    const nowMs = this.nowFn();
    if (bucket.productTaxonomy && nowMs < bucket.productTaxonomy.expiresAtMs) {
      return bucket.productTaxonomy.docs.map((d) => ({ ...d }));
    }
    if (bucket.productTaxonomyInFlight) {
      const docs = await bucket.productTaxonomyInFlight;
      return docs.map((d) => ({ ...d }));
    }

    const loadPromise = this.db
      .collection('product_taxonomy')
      .get()
      .then((snap) => {
        const docs = snap.docs.map((doc) => ({
          id: doc.id,
          ...(doc.data() as Record<string, unknown>),
        }));
        bucket.productTaxonomy = {
          expiresAtMs: this.nowFn() + this.cacheTtlMs,
          docs,
        };
        return docs;
      })
      .finally(() => {
        bucket.productTaxonomyInFlight = undefined;
      });

    bucket.productTaxonomyInFlight = loadPromise;
    const docs = await loadPromise;
    return docs.map((d) => ({ ...d }));
  }

  async getUserHouseholdProfile(uid: string): Promise<Record<string, unknown> | null> {
    const [subSnap, userSnap] = await Promise.all([
      this.db
        .collection(`users/${uid}/household_profile`)
        .limit(10)
        .get()
        .catch(() => null),
      this.db
        .collection('users')
        .doc(uid)
        .get()
        .catch(() => null),
    ]);

    const candidates: Array<Record<string, unknown> | null> = [];
    if (subSnap && !subSnap.empty) {
      for (const doc of subSnap.docs) {
        candidates.push({ id: doc.id, ...(doc.data() as Record<string, unknown>) });
      }
    }
    if (userSnap && userSnap.exists) {
      const userData = userSnap.data() as Record<string, unknown> | undefined;
      const embedded =
        (userData?.household_profile as Record<string, unknown> | undefined) ??
        (userData?.householdProfile as Record<string, unknown> | undefined);
      if (embedded && typeof embedded === 'object' && !Array.isArray(embedded)) {
        candidates.push(embedded);
      }
    }

    return selectBestHouseholdProfileDocument(candidates);
  }

  async saveUserHouseholdProfile(
    uid: string,
    profileDoc: Record<string, unknown>,
    userSummaryPatch?: Record<string, unknown>,
  ): Promise<void> {
    const batch = this.db.batch();
    const profileRef = this.db.collection(`users/${uid}/household_profile`).doc('current');
    batch.set(profileRef, profileDoc, { merge: true });
    if (userSummaryPatch && Object.keys(userSummaryPatch).length > 0) {
      const userRef = this.db.collection('users').doc(uid);
      batch.set(userRef, userSummaryPatch, { merge: true });
    }
    await batch.commit();
  }

  async listSupermarketDepara(): Promise<SupermarketDeparaDocRecord[]> {
    // Coleção `supermarket_depara` aposentada e removida no Firestore (Fase A)
    return [];
  }

  async commitOperations(
    ops: ReadonlyArray<RecalculateUserBatchOp>,
  ): Promise<{ batchesCommitted: number }> {
    if (ops.length === 0) return { batchesCommitted: 0 };

    // Usa chunking estrito <= 500 ops por WriteBatch
    let batchesCommitted = 0;
    for (let i = 0; i < ops.length; i += MAX_BATCH_OPS) {
      const slice = ops.slice(i, i + MAX_BATCH_OPS);
      const batch = this.db.batch();
      for (const op of slice) {
        const ref = this.db.collection(op.collectionPath).doc(op.docId);
        if (op.type === 'delete') {
          batch.delete(ref);
        } else {
          batch.set(ref, op.data, { merge: op.merge });
        }
      }
      await batch.commit();
      batchesCommitted += 1;
    }

    return { batchesCommitted };
  }
}

export class InMemoryRecalculateUserStore implements RecalculateUserStore {
  readonly purchasesByUser = new Map<string, Map<string, Record<string, unknown> & { id: string }>>();
  readonly globalCatalog = new Map<string, Record<string, unknown> & { id: string }>();
  readonly preferencesByUser = new Map<string, Map<string, Record<string, unknown> & { id: string }>>();
  readonly itemPreferencesByUser = new Map<string, Map<string, Record<string, unknown> & { id: string }>>();
  readonly feedbackEventsByUser = new Map<string, Map<string, Record<string, unknown> & { id: string }>>();
  readonly expandedByUser = new Map<string, Map<string, Record<string, unknown> & { id: string }>>();
  readonly metricsByUser = new Map<string, Map<string, Record<string, unknown> & { id: string }>>();
  readonly productTaxonomy = new Map<string, Record<string, unknown> & { id: string }>();
  readonly householdProfilesByUser = new Map<string, Record<string, unknown>>();
  readonly userSummaryPatchesByUser = new Map<string, Record<string, unknown>>();
  readonly supermarketDepara = new Map<string, SupermarketDeparaDocRecord>();

  constructor(seed?: {
    purchasesByUser?: Record<string, Array<Record<string, unknown> & { id: string }>>;
    globalCatalog?: Array<Record<string, unknown> & { id: string }>;
    preferencesByUser?: Record<string, Array<Record<string, unknown> & { id: string }>>;
    itemPreferencesByUser?: Record<string, Array<Record<string, unknown> & { id: string }>>;
    feedbackEventsByUser?: Record<string, Array<Record<string, unknown> & { id: string }>>;
    expandedByUser?: Record<string, Array<Record<string, unknown> & { id: string }>>;
    metricsByUser?: Record<string, Array<Record<string, unknown> & { id: string }>>;
    productTaxonomy?: Array<Record<string, unknown> & { id: string }>;
    householdProfilesByUser?: Record<string, Record<string, unknown>>;
    supermarketDepara?: Array<SupermarketDeparaDocRecord>;
  }) {
    for (const [uid, rows] of Object.entries(seed?.purchasesByUser ?? {})) {
      this.purchasesByUser.set(uid, new Map(rows.map((r) => [r.id, structuredClone(r)])));
    }
    for (const row of seed?.globalCatalog ?? []) {
      this.globalCatalog.set(row.id, structuredClone(row));
    }
    for (const [uid, rows] of Object.entries(seed?.preferencesByUser ?? {})) {
      this.preferencesByUser.set(uid, new Map(rows.map((r) => [r.id, structuredClone(r)])));
    }
    for (const [uid, rows] of Object.entries(seed?.itemPreferencesByUser ?? {})) {
      this.itemPreferencesByUser.set(uid, new Map(rows.map((r) => [r.id, structuredClone(r)])));
    }
    for (const [uid, rows] of Object.entries(seed?.feedbackEventsByUser ?? {})) {
      this.feedbackEventsByUser.set(uid, new Map(rows.map((r) => [r.id, structuredClone(r)])));
    }
    for (const [uid, rows] of Object.entries(seed?.expandedByUser ?? {})) {
      this.expandedByUser.set(uid, new Map(rows.map((r) => [r.id, structuredClone(r)])));
    }
    for (const [uid, rows] of Object.entries(seed?.metricsByUser ?? {})) {
      this.metricsByUser.set(uid, new Map(rows.map((r) => [r.id, structuredClone(r)])));
    }
    for (const row of seed?.productTaxonomy ?? []) {
      this.productTaxonomy.set(row.id, structuredClone(row));
    }
    for (const [uid, profile] of Object.entries(seed?.householdProfilesByUser ?? {})) {
      this.householdProfilesByUser.set(uid, structuredClone(profile));
    }
    for (const row of seed?.supermarketDepara ?? []) {
      this.supermarketDepara.set(row.id, structuredClone(row));
    }
  }

  async listUserPurchases(uid: string) {
    return Array.from(this.purchasesByUser.get(uid)?.values() ?? []).map((r) => structuredClone(r));
  }

  async listGlobalCatalog() {
    return Array.from(this.globalCatalog.values()).map((r) => structuredClone(r));
  }

  async listUserPreferences(uid: string) {
    return Array.from(this.preferencesByUser.get(uid)?.values() ?? []).map((r) =>
      structuredClone(r),
    );
  }

  async listUserItemPreferences(uid: string) {
    return Array.from(this.itemPreferencesByUser.get(uid)?.values() ?? []).map((r) =>
      structuredClone(r),
    );
  }

  async listUserFeedbackEvents(uid: string) {
    return Array.from(this.feedbackEventsByUser.get(uid)?.values() ?? []).map((r) =>
      structuredClone(r),
    );
  }

  async listUserExpandedItemIds(uid: string) {
    return Array.from(this.expandedByUser.get(uid)?.keys() ?? []);
  }

  async listUserMetricIds(uid: string) {
    return Array.from(this.metricsByUser.get(uid)?.keys() ?? []);
  }

  async listProductTaxonomy() {
    return Array.from(this.productTaxonomy.values()).map((r) => structuredClone(r));
  }

  async getUserHouseholdProfile(uid: string) {
    const found = this.householdProfilesByUser.get(uid);
    return found ? structuredClone(found) : null;
  }

  async saveUserHouseholdProfile(
    uid: string,
    profileDoc: Record<string, unknown>,
    userSummaryPatch?: Record<string, unknown>,
  ) {
    const existing = this.householdProfilesByUser.get(uid) ?? {};
    this.householdProfilesByUser.set(uid, {
      ...existing,
      ...structuredClone(profileDoc),
    });
    if (userSummaryPatch && Object.keys(userSummaryPatch).length > 0) {
      const existingPatch = this.userSummaryPatchesByUser.get(uid) ?? {};
      this.userSummaryPatchesByUser.set(uid, {
        ...existingPatch,
        ...structuredClone(userSummaryPatch),
      });
    }
  }

  async listSupermarketDepara() {
    return Array.from(this.supermarketDepara.values()).map((r) => structuredClone(r));
  }

  async commitOperations(ops: ReadonlyArray<RecalculateUserBatchOp>) {
    if (ops.length === 0) return { batchesCommitted: 0 };
    const batchesCommitted = Math.ceil(ops.length / MAX_BATCH_OPS);
    for (const op of ops) {
      if (op.collectionPath === 'supermarket_depara') {
        if (op.type === 'delete') {
          this.supermarketDepara.delete(op.docId);
        } else if (op.merge) {
          const existing = this.supermarketDepara.get(op.docId) ?? { id: op.docId };
          this.supermarketDepara.set(op.docId, {
            ...existing,
            ...structuredClone(op.data),
            id: op.docId,
          });
        } else {
          this.supermarketDepara.set(op.docId, { ...structuredClone(op.data), id: op.docId });
        }
        continue;
      }

      const parts = op.collectionPath.split('/');
      const uid = parts[1] ?? '';
      const sub = parts[2] ?? '';
      const targetRoot =
        sub === 'itens_expandidos'
          ? this.expandedByUser
          : sub === 'metricas_previsoes'
            ? this.metricsByUser
            : sub === 'compras'
              ? this.purchasesByUser
              : sub === 'item_preferences'
                ? this.itemPreferencesByUser
                : sub === 'preferencias_itens'
                  ? this.preferencesByUser
                  : null;
      if (!targetRoot) continue;
      let col = targetRoot.get(uid);
      if (!col) {
        col = new Map();
        targetRoot.set(uid, col);
      }
      if (op.type === 'delete') {
        col.delete(op.docId);
      } else if (op.merge) {
        const existing = col.get(op.docId) ?? { id: op.docId };
        col.set(op.docId, { ...existing, ...structuredClone(op.data), id: op.docId });
      } else {
        col.set(op.docId, { ...structuredClone(op.data), id: op.docId });
      }
    }
    return { batchesCommitted };
  }
}

/**
 * Handler HTTP protegido (`POST /api/core/recalculate-user` + `OPTIONS`) com CORS completo.
 */
export function createRecalculateUserHandler(deps?: RecalculateUserHandlerDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    applyIngestPurchaseCorsHeaders(req, res, deps?.allowedOrigins);

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    const auth = verifyRequiredBearerToken(req, deps?.apiToken);
    if (!auth.ok) {
      res.status(auth.status ?? 401).json({
        ok: false,
        error: {
          code: auth.code ?? 'UNAUTHORIZED',
          message: auth.message ?? 'Não autorizado.',
        },
      });
      return;
    }

    const parsed = RecalculateUserPayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Payload inválido para recálculo do usuário.',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.') || 'body',
            message: issue.message,
          })),
        },
      });
      return;
    }

    try {
      const store = deps?.getStore ? deps.getStore() : new FirestoreRecalculateUserStore();
      const summary = await executeRecalculateUser(parsed.data, store, {
        syncShoppingSessions: deps?.syncShoppingSessions,
        quoteMatchStore: deps?.quoteMatchStore,
      });
      res.status(200).json(summary);
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : 'Erro interno ao recalcular itens expandidos e previsões do usuário.';
      res.status(500).json({
        ok: false,
        error: {
          code: 'RECALCULATE_USER_ERROR',
          message,
        },
      });
    }
  };
}
