import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { getActiveNetworks } from '../config/retailNetworks.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import { serializeCanonicalGlobalCatalogPatch } from '../engines/globalCatalogSchema.ts';
import {
  countEligibleMissingEanCatalogItems,
  enrichCatalogMissingEanBatch,
  FirestoreCatalogCommercialEnricherStore,
  type CatalogCommercialBatchSummary,
  type CatalogCommercialEnricherDeps,
  type CatalogCommercialEnricherStore,
  type ResetCommercialEnrichmentResult,
} from './catalogCommercialEnricher.ts';
import {
  deduplicateGlobalCatalogSkus,
  FirestoreCatalogDeduplicationStore,
  type CatalogDeduplicationStore,
  type DeduplicateCatalogResult,
} from './catalogDeduplicationService.ts';
import {
  absorbOrphanHistoricalItemsToCatalog,
  FirestoreOrphanCatalogAbsorptionStore,
  type AbsorbOrphanCatalogItemsResult,
  type OrphanCatalogAbsorptionStore,
} from './orphanCatalogAbsorptionService.ts';
import {
  runNoReceiptNudgeDailyBatch,
  type NoReceiptNudgeBatchResult,
} from './lifecycleEmailService.ts';
import {
  detectMisclassifiedPerWeightSku,
  evaluateCatalogSkuHealth,
  extractValidGtinFromCatalogDoc,
  hasImproperUnitSuffix,
  isSkuWeighableOrBulk,
  needsCleanDisplayNameGeneration,
  normalizeBrand,
  stripImproperUnitSuffix,
  type TaxonomyNodeHealthRef,
} from '../engines/catalogSanitization.ts';
import {
  generateCleanDisplayNameAndBrandBatchWithGemini,
  sanitizeCleanDisplayName,
  type CleanNameAndBrandBatchItemInput,
  type CleanNameAndBrandBatchItemOutput,
  type CurationAiSuggestFn,
} from '../engines/curationAiSuggester.ts';
import {
  FirestoreShoppingSessionsFeedbackStore,
  syncClosedShoppingSessionsFeedback,
  type ShoppingSessionsFeedbackStore,
  type SyncShoppingSessionsSummary,
} from './shoppingSessionsFeedbackService.ts';
import {
  DEFAULT_NETWORK_SLUGS,
  FirestoreInternalStorePathsReader,
  FirestoreStoreCategoryTreeStore,
  syncAllStoreCategoryTrees,
  type FetchLike,
  type InternalStorePathsReader,
  type StoreCategoryProvider,
  type StoreCategoryTreeDoc,
  type StoreCategoryTreeStore,
  type SyncAllStoreTreesResult,
} from './storeCategoryTreeService.ts';
import {
  computeNodeEnrichmentNeeds,
  FirestoreProductTaxonomyStore,
  GLOBAL_CATALOG_COLLECTION,
  loadHydratedTaxonomyCommercialNodes,
  type CommercialEnrichmentAiFn,
  type EnrichTaxonomyBatchResult,
  type ProductTaxonomyStore,
} from './taxonomyCommercialEnricher.ts';
import {
  getActiveStoreSkuIndexNetworks,
  syncSpStoreEanIndexAndBatchPrices,
  type StoreEanIndexStore,
  type StoreEanIndexSyncSummary,
  type StoreSkuIndexNetworkSlug,
  type StoreSkuIndexStore,
} from './storeEanIndexService.ts';
import {
  DEFAULT_CURATION_DEBOUNCE_MS,
  drainZeroTouchQueue,
  FirestoreZeroTouchQueueStore,
  InMemoryZeroTouchQueueStore,
  type ZeroTouchQueueStore,
  type ZeroTouchRunnerDeps,
} from './zeroTouchQueueService.ts';
import type {
  ProductSimilarityGraphStore,
  RebuildSimilarityGraphResult,
} from './productSimilarityGraphService.ts';
import {
  purgeExpiredUsageBatches,
  USAGE_BATCH_TTL_DAYS,
  type PurgeExpiredUsageBatchesResult,
} from './usageTelemetryService.ts';
import { normalizeCatalogCurationStatusFields } from './catalogStructuralSanitizationService.ts';

export const SYSTEM_SETTINGS_COLLECTION = 'config';
export const PIPELINE_AUTOMATION_DOC_ID = 'pipeline_automation';
export const PIPELINE_RUNS_COLLECTION = 'pipeline_runs';
export const PIPELINE_RUN_TTL_DAYS = 90;
export const DEFAULT_DAILY_RUN_HOUR_BRT = 4;
export const DAILY_SCHEDULER_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_STAGE_4_EAN_BATCH_LIMIT = 50;

export type PipelineTrigger = 'nfe_realtime' | 'daily_cron' | 'manual_full' | 'manual_stage';
export type PipelineStageNumber = 1 | 2 | 3 | 4 | 5;
export type PipelineStageKey = '1' | '2' | '3' | '4' | '5';

export interface PipelineStageDefinition {
  stage: PipelineStageNumber;
  slug: string;
  title: string;
  shortDescription: string;
  pendingLabel: string;
}

function formatPortugueseList(items: ReadonlyArray<string>): string {
  if (items.length === 0) return 'redes cadastradas';
  if (items.length === 1) return items[0]!;
  if (items.length === 2) return `${items[0]} e ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} e ${items[items.length - 1]}`;
}

export function getPipelineStageDefinitions(
  envSource?: NodeJS.ProcessEnv,
): PipelineStageDefinition[] {
  const activeNetworks = getActiveNetworks({ envSource });
  const networkNamesLabel = formatPortugueseList(activeNetworks.map((net) => net.name));
  const networksCount = activeNetworks.length;

  return [
    {
      stage: 1,
      slug: 'sync_store_trees',
      title: 'Sincronizar Árvores das Redes',
      shortDescription: `Atualiza store_category_trees das ${networksCount} redes parceiras ativas (${networkNamesLabel}).`,
      pendingLabel: 'redes desatualizadas',
    },
    {
      stage: 2,
      slug: 'deduplicate_skus',
      title: 'Absorver Órfãos & Unificar SKUs Duplicados',
      shortDescription:
        'Absorve itens históricos órfãos de forma determinística (sem reclassificação em lote por IA) e deduplica/funde SKUs idênticos antes das demais etapas.',
      pendingLabel: 'grupos duplicados',
    },
    {
      stage: 3,
      slug: 'enrich_taxonomy_ai',
      title: 'Enriquecer Taxonomia Pendente (IA)',
      shortDescription:
        'Taxonomia fechada (whitelist canônica) — reclassificação automática em lote por IA desativada na Fase 3.',
      pendingLabel: 'nós pendentes',
    },
    {
      stage: 4,
      slug: 'recover_ean_and_enrich_catalog',
      title: 'Manutenção do Índice de Lojas (store_sku_index)',
      shortDescription: `Atualiza o índice determinístico store_sku_index das ${networksCount} redes ativas (${networkNamesLabel}) sem IA em lote e preservando SKUs estáveis.`,
      pendingLabel: 'SKUs elegíveis sem EAN',
    },
    {
      stage: 5,
      slug: 'audit_and_feedback_sessions',
      title: 'Retroalimentar Sessões Fechadas',
      shortDescription:
        'Consolida audit_shopping_sessions em supermarket_depara de forma determinística, preservando curadoria manual e classificações estáveis.',
      pendingLabel: 'itens auditáveis / sessões',
    },
  ];
}

export const PIPELINE_STAGE_DEFINITIONS: ReadonlyArray<PipelineStageDefinition> =
  getPipelineStageDefinitions({});

export interface PipelineStageExecutionResult {
  stage: PipelineStageNumber;
  slug: string;
  title: string;
  status: 'ok' | 'error' | 'skipped';
  started_at: string;
  finished_at: string;
  duration_ms: number;
  summary: Record<string, number | string | boolean | null>;
  error: string | null;
}

export interface PipelineRunRecord {
  id: string;
  trigger: PipelineTrigger;
  mode: 'full' | 'stage' | 'realtime';
  target_stage: PipelineStageNumber | null;
  status: 'ok' | 'partial_error' | 'error';
  started_at: string;
  finished_at: string;
  duration_ms: number;
  stages: PipelineStageExecutionResult[];
  summary: Record<string, number | string | boolean | null>;
  expires_at?: string;
  metadata?: Record<string, unknown>;
}

export function computePipelineRunExpiresAtIso(
  baseIsoOrMs: string | number,
  ttlDays: number = PIPELINE_RUN_TTL_DAYS,
): string {
  const baseMs =
    typeof baseIsoOrMs === 'number' && Number.isFinite(baseIsoOrMs)
      ? baseIsoOrMs
      : Date.parse(String(baseIsoOrMs));
  const safeBaseMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  const safeDays = Math.max(1, Math.trunc(ttlDays));
  return new Date(safeBaseMs + safeDays * 24 * 60 * 60 * 1000).toISOString();
}

export interface PipelineAutomationSettings {
  daily_auto_enabled: boolean;
  daily_run_hour_brt: number;
  last_daily_run_date: string | null;
  lastDailyTasksDate: string | null;
  last_daily_run_at: string | null;
  last_full_run_at: string | null;
  last_nfe_realtime_at: string | null;
  last_nfe_realtime_summary: Record<string, number | string | boolean | null> | null;
  stage_last_run_at: Partial<Record<PipelineStageKey, string>>;
  stage_last_summary: Partial<
    Record<PipelineStageKey, Record<string, number | string | boolean | null>>
  >;
  updated_at: string;
}

export interface PipelineStageStatusInfo extends PipelineStageDefinition {
  last_run_at: string | null;
  pending_count: number;
  last_summary: Record<string, number | string | boolean | null> | null;
}

export interface PipelineStatusResponse {
  ok: true;
  current_brt_date: string;
  current_brt_hour: number;
  settings: PipelineAutomationSettings;
  realtime_nfe: {
    active: true;
    last_processed_at: string | null;
    last_summary: Record<string, number | string | boolean | null> | null;
  };
  stages: PipelineStageStatusInfo[];
  active_networks?: Array<{ slug: string; name: string }>;
  recent_runs: PipelineRunRecord[];
}

export interface PipelineOrchestratorStore {
  getAutomationSettings(): Promise<PipelineAutomationSettings>;
  saveAutomationSettings(
    patch: Partial<PipelineAutomationSettings>,
  ): Promise<PipelineAutomationSettings>;
  claimDailyRunForDate(dateBrt: string, nowIso: string): Promise<boolean>;
  savePipelineRun(run: PipelineRunRecord): Promise<void>;
  listRecentPipelineRuns(limit?: number): Promise<PipelineRunRecord[]>;
}

export interface SafetyNetUserSnapshot {
  uid: string;
  profileUpdatedAt: unknown;
  latestFeedbackAt: unknown;
  latestPreferenceAt: unknown;
  latestMetricRecalculatedAt: unknown;
  hasActiveData?: boolean;
  earliestDueSnoozeAt?: unknown;
}

export interface MasterPipelineOrchestratorDeps {
  pipelineStore?: PipelineOrchestratorStore;
  treeStore?: StoreCategoryTreeStore;
  internalPathsReader?: InternalStorePathsReader;
  providers?: ReadonlyArray<StoreCategoryProvider>;
  fetchFn?: FetchLike;
  envSource?: NodeJS.ProcessEnv;
  taxonomyStore?: ProductTaxonomyStore;
  aiEnrichFn?: CommercialEnrichmentAiFn;
  deduplicationStore?: CatalogDeduplicationStore;
  orphanAbsorptionStore?: OrphanCatalogAbsorptionStore;
  orphanAiClassifier?: CurationAiSuggestFn;
  orphanAbsorptionExecutor?: () => Promise<AbsorbOrphanCatalogItemsResult>;
  catalogCommercialStore?: CatalogCommercialEnricherStore;
  catalogCommercialDeps?: CatalogCommercialEnricherDeps;
  storeEanIndexStore?: StoreEanIndexStore;
  storeSkuIndexStore?: StoreSkuIndexStore;
  storeSkuIndexSyncExecutor?: () => Promise<StoreEanIndexSyncSummary>;
  sessionsFeedbackStore?: ShoppingSessionsFeedbackStore;
  maintenanceStore?: CatalogMaintenanceStore;
  aiSanitizeNamesAndBrandsFn?: (
    inputs: ReadonlyArray<CleanNameAndBrandBatchItemInput>,
  ) => Promise<Map<string, CleanNameAndBrandBatchItemOutput>>;
  nowFn?: () => Date;
  zeroTouchQueueStore?: ZeroTouchQueueStore;
  zeroTouchRunnerDeps?: ZeroTouchRunnerDeps;
  safetyNetUserReader?: () => Promise<SafetyNetUserSnapshot[]>;
  checkStaleUsersSafetyNet?: () => Promise<{ scanned_users: number; enqueued_uids: string[] }>;
  runWeeklyDiscoveryRefresh?: () => Promise<unknown>;
  runNoReceiptNudgeBatch?: () => Promise<NoReceiptNudgeBatchResult>;
  similarityGraphStore?: ProductSimilarityGraphStore;
  rebuildSimilarityGraph?: () => Promise<RebuildSimilarityGraphResult>;
  // Optional stage executor overrides for deterministic tests
  stageExecutors?: Partial<{
    1: () => Promise<SyncAllStoreTreesResult>;
    2: () => Promise<DeduplicateCatalogResult>;
    3: (params: { force: boolean }) => Promise<EnrichTaxonomyBatchResult>;
    4: (params: { limit: number }) => Promise<CatalogCommercialBatchSummary>;
    5: () => Promise<{
      audit: ResetCommercialEnrichmentResult;
      sessions: SyncShoppingSessionsSummary;
    }>;
  }>;
}

export interface SanitizeMasterCatalogResult {
  ok: true;
  dry_run: boolean;
  duration_ms: number;
  total_scanned: number;
  updated_count: number;
  suffixes_cleaned: number;
  brands_cleaned: number;
  ai_names_generated: number;
  brands_extracted: number;
  weighable_marked_na: number;
  per_weight_fixed: number;
  enrichment_unlocked: number;
  ready_count: number;
  pending_count: number;
  eligible_ean_count: number;
  manual_preserved: number;
  executed_at: string;
}

export const RESET_CONFIRMATION_PHRASE = 'RESETAR BASE CATALOGO' as const;

/**
 * Coleções estritamente protegidas contra qualquer rotina de reset operacional:
 * - Acessos e RBAC (`admin_users`, `app_roles_permissions`, `app_user_roles`)
 * - Taxonomia canônica de 88 nós (`product_taxonomy`, `master_taxonomy`)
 * - Configurações de sistema (`system_settings`)
 */
export const PROTECTED_RESET_COLLECTIONS: ReadonlySet<string> = new Set([
  'admin_users',
  'app_roles_permissions',
  'app_user_roles',
  'product_taxonomy',
  'config',
  'system_settings',
]);

/**
 * Coleções ativas de catálogo e execuções autorizadas para limpeza no reset controlado
 * (coleções legadas vazias foram aposentadas e removidas desta lista).
 */
export const RESETTABLE_CATALOG_AND_SIMULATION_COLLECTIONS: ReadonlyArray<string> = [
  'global_products_catalog',
  'pipeline_runs',
];

export interface CatalogMaintenanceStore {
  listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>>;
  batchPatchCatalogDocs(
    updates: ReadonlyArray<{ id: string; patch: Record<string, unknown> }>,
  ): Promise<number>;
  purgeCollection(collectionName: string): Promise<number>;
}

export interface ReprocessPreservingCurationResult {
  ok: true;
  cleanup: {
    total_scanned: number;
    taxonomy_cleared: number;
    commercial_cleared: number;
    store_lookup_eans_cleared: number;
    manual_taxonomy_preserved: number;
    manual_commercial_preserved: number;
    sefaz_eans_preserved: number;
  };
  run: PipelineRunRecord;
}

export interface ResetCatalogAndSimulationsResult {
  ok: true;
  deleted_by_collection: Record<string, number>;
  total_deleted: number;
  protected_collections_preserved: string[];
  executed_at: string;
}

export interface RealtimeNfeRunLogInput {
  uid: string;
  compraId: string;
  issuerNetwork: string;
  classifiedItemsCount: number;
  pendingCurationCount: number;
  canonicalNodesEnriched: number;
  catalogItemsEvaluated: number;
  eansRecovered: number;
  commercialEnriched: number;
  startedAtIso: string;
  finishedAtIso?: string;
  error?: string | null;
}

function defaultAutomationSettings(nowIso: string): PipelineAutomationSettings {
  return {
    daily_auto_enabled: true,
    daily_run_hour_brt: DEFAULT_DAILY_RUN_HOUR_BRT,
    last_daily_run_date: null,
    lastDailyTasksDate: null,
    last_daily_run_at: null,
    last_full_run_at: null,
    last_nfe_realtime_at: null,
    last_nfe_realtime_summary: null,
    stage_last_run_at: {},
    stage_last_summary: {},
    updated_at: nowIso,
  };
}

function normalizeAutomationSettings(
  raw: Record<string, unknown> | null | undefined,
  nowIso: string,
): PipelineAutomationSettings {
  const base = defaultAutomationSettings(nowIso);
  if (!raw) return base;

  const rawHour =
    typeof raw.daily_run_hour_brt === 'number' && Number.isFinite(raw.daily_run_hour_brt)
      ? Math.max(0, Math.min(23, Math.trunc(raw.daily_run_hour_brt)))
      : DEFAULT_DAILY_RUN_HOUR_BRT;

  const stageLastRunAt: Partial<Record<PipelineStageKey, string>> = {};
  if (raw.stage_last_run_at && typeof raw.stage_last_run_at === 'object') {
    for (const key of ['1', '2', '3', '4', '5'] as const) {
      const val = (raw.stage_last_run_at as Record<string, unknown>)[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        stageLastRunAt[key] = val.trim();
      }
    }
  }

  const stageLastSummary: Partial<
    Record<PipelineStageKey, Record<string, number | string | boolean | null>>
  > = {};
  if (raw.stage_last_summary && typeof raw.stage_last_summary === 'object') {
    for (const key of ['1', '2', '3', '4', '5'] as const) {
      const val = (raw.stage_last_summary as Record<string, unknown>)[key];
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        stageLastSummary[key] = val as Record<string, number | string | boolean | null>;
      }
    }
  }

  const normalizedLastDailyDate =
    typeof raw.lastDailyTasksDate === 'string' && raw.lastDailyTasksDate.trim().length > 0
      ? raw.lastDailyTasksDate.trim()
      : typeof raw.last_daily_run_date === 'string' && raw.last_daily_run_date.trim().length > 0
        ? raw.last_daily_run_date.trim()
        : null;

  return {
    daily_auto_enabled:
      typeof raw.daily_auto_enabled === 'boolean' ? raw.daily_auto_enabled : true,
    daily_run_hour_brt: rawHour,
    last_daily_run_date: normalizedLastDailyDate,
    lastDailyTasksDate: normalizedLastDailyDate,
    last_daily_run_at:
      typeof raw.last_daily_run_at === 'string' && raw.last_daily_run_at.trim().length > 0
        ? raw.last_daily_run_at.trim()
        : null,
    last_full_run_at:
      typeof raw.last_full_run_at === 'string' && raw.last_full_run_at.trim().length > 0
        ? raw.last_full_run_at.trim()
        : null,
    last_nfe_realtime_at:
      typeof raw.last_nfe_realtime_at === 'string' && raw.last_nfe_realtime_at.trim().length > 0
        ? raw.last_nfe_realtime_at.trim()
        : null,
    last_nfe_realtime_summary:
      raw.last_nfe_realtime_summary &&
      typeof raw.last_nfe_realtime_summary === 'object' &&
      !Array.isArray(raw.last_nfe_realtime_summary)
        ? (raw.last_nfe_realtime_summary as Record<string, number | string | boolean | null>)
        : null,
    stage_last_run_at: stageLastRunAt,
    stage_last_summary: stageLastSummary,
    updated_at:
      typeof raw.updated_at === 'string' && raw.updated_at.trim().length > 0
        ? raw.updated_at.trim()
        : nowIso,
  };
}

/**
 * Calcula a data (`YYYY-MM-DD`) e hora (`0..23`) correntes no fuso America/Sao_Paulo (BRT).
 */
export function getBrtDateAndHour(date: Date): { dateStr: string; hour: number } {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(date);
    const byType = new Map(parts.map((p) => [p.type, p.value]));
    const y = byType.get('year') ?? '2026';
    const m = byType.get('month') ?? '01';
    const d = byType.get('day') ?? '01';
    const hRaw = Number(byType.get('hour') ?? '0');
    const hour = Number.isFinite(hRaw) ? hRaw % 24 : 0;
    return { dateStr: `${y}-${m}-${d}`, hour };
  } catch {
    // Fallback determinístico UTC-3
    const brtMs = date.getTime() - 3 * 60 * 60 * 1000;
    const brtDate = new Date(brtMs);
    const y = brtDate.getUTCFullYear();
    const m = String(brtDate.getUTCMonth() + 1).padStart(2, '0');
    const d = String(brtDate.getUTCDate()).padStart(2, '0');
    return { dateStr: `${y}-${m}-${d}`, hour: brtDate.getUTCHours() };
  }
}

export class FirestorePipelineOrchestratorStore implements PipelineOrchestratorStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async getAutomationSettings(): Promise<PipelineAutomationSettings> {
    const nowIso = new Date().toISOString();
    const snap = await this.db
      .collection(SYSTEM_SETTINGS_COLLECTION)
      .doc(PIPELINE_AUTOMATION_DOC_ID)
      .get();
    return normalizeAutomationSettings(
      snap.exists ? (snap.data() as Record<string, unknown>) : null,
      nowIso,
    );
  }

  async saveAutomationSettings(
    patch: Partial<PipelineAutomationSettings>,
  ): Promise<PipelineAutomationSettings> {
    const nowIso = new Date().toISOString();
    const docRef = this.db.collection(SYSTEM_SETTINGS_COLLECTION).doc(PIPELINE_AUTOMATION_DOC_ID);
    const merged = await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const baseData = snap.exists ? (snap.data() as Record<string, unknown>) : null;
      const current = normalizeAutomationSettings(baseData, nowIso);
      const next: PipelineAutomationSettings = {
        ...current,
        ...patch,
        stage_last_run_at: {
          ...current.stage_last_run_at,
          ...(patch.stage_last_run_at ?? {}),
        },
        stage_last_summary: {
          ...current.stage_last_summary,
          ...(patch.stage_last_summary ?? {}),
        },
        updated_at: nowIso,
      };
      tx.set(docRef, next, { merge: true });
      return next;
    });
    return merged;
  }

  async claimDailyRunForDate(dateBrt: string, nowIso: string): Promise<boolean> {
    const docRef = this.db.collection(SYSTEM_SETTINGS_COLLECTION).doc(PIPELINE_AUTOMATION_DOC_ID);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const baseData = snap.exists ? (snap.data() as Record<string, unknown>) : null;
      const current = normalizeAutomationSettings(baseData, nowIso);
      if (current.lastDailyTasksDate === dateBrt || current.last_daily_run_date === dateBrt) {
        return false;
      }
      const next: PipelineAutomationSettings = {
        ...current,
        last_daily_run_date: dateBrt,
        lastDailyTasksDate: dateBrt,
        last_daily_run_at: nowIso,
        updated_at: nowIso,
      };
      tx.set(docRef, next, { merge: true });
      return true;
    });
  }

  async savePipelineRun(run: PipelineRunRecord): Promise<void> {
    const safeId = sanitizeFirestoreDocId(run.id);
    const enrichedRun: PipelineRunRecord = {
      ...run,
      expires_at:
        run.expires_at ??
        computePipelineRunExpiresAtIso(run.finished_at || run.started_at, PIPELINE_RUN_TTL_DAYS),
    };
    await this.db.collection(PIPELINE_RUNS_COLLECTION).doc(safeId).set(enrichedRun, { merge: true });
  }

  async listRecentPipelineRuns(limit = 20): Promise<PipelineRunRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    try {
      const snap = await this.db
        .collection(PIPELINE_RUNS_COLLECTION)
        .orderBy('started_at', 'desc')
        .limit(safeLimit)
        .get();
      return snap.docs.map((doc) => ({
        ...(doc.data() as PipelineRunRecord),
        id: doc.id,
      }));
    } catch {
      const snap = await this.db.collection(PIPELINE_RUNS_COLLECTION).limit(safeLimit).get();
      return snap.docs
        .map((doc) => ({
          ...(doc.data() as PipelineRunRecord),
          id: doc.id,
        }))
        .sort((a, b) => String(b.started_at ?? '').localeCompare(String(a.started_at ?? '')));
    }
  }
}

export class InMemoryPipelineOrchestratorStore implements PipelineOrchestratorStore {
  public settings: PipelineAutomationSettings;
  public runs: PipelineRunRecord[];

  constructor(initial?: {
    settings?: Partial<PipelineAutomationSettings>;
    runs?: PipelineRunRecord[];
  }) {
    const nowIso = new Date().toISOString();
    this.settings = normalizeAutomationSettings(
      initial?.settings as Record<string, unknown> | undefined,
      nowIso,
    );
    this.runs = (initial?.runs ?? []).map((r) => structuredClone(r));
  }

  async getAutomationSettings(): Promise<PipelineAutomationSettings> {
    return structuredClone(this.settings);
  }

  async saveAutomationSettings(
    patch: Partial<PipelineAutomationSettings>,
  ): Promise<PipelineAutomationSettings> {
    const nowIso = new Date().toISOString();
    this.settings = {
      ...this.settings,
      ...structuredClone(patch),
      stage_last_run_at: {
        ...this.settings.stage_last_run_at,
        ...(patch.stage_last_run_at ?? {}),
      },
      stage_last_summary: {
        ...this.settings.stage_last_summary,
        ...(patch.stage_last_summary ?? {}),
      },
      updated_at: nowIso,
    };
    return structuredClone(this.settings);
  }

  async claimDailyRunForDate(dateBrt: string, nowIso: string): Promise<boolean> {
    if (
      this.settings.lastDailyTasksDate === dateBrt ||
      this.settings.last_daily_run_date === dateBrt
    ) {
      return false;
    }
    this.settings = {
      ...this.settings,
      last_daily_run_date: dateBrt,
      lastDailyTasksDate: dateBrt,
      last_daily_run_at: nowIso,
      updated_at: nowIso,
    };
    return true;
  }

  async savePipelineRun(run: PipelineRunRecord): Promise<void> {
    const enrichedRun: PipelineRunRecord = {
      ...structuredClone(run),
      expires_at:
        run.expires_at ??
        computePipelineRunExpiresAtIso(run.finished_at || run.started_at, PIPELINE_RUN_TTL_DAYS),
    };
    const existingIdx = this.runs.findIndex((r) => r.id === enrichedRun.id);
    if (existingIdx >= 0) {
      this.runs[existingIdx] = enrichedRun;
    } else {
      this.runs.unshift(enrichedRun);
    }
  }

  async listRecentPipelineRuns(limit = 20): Promise<PipelineRunRecord[]> {
    return [...this.runs]
      .sort((a, b) => String(b.started_at ?? '').localeCompare(String(a.started_at ?? '')))
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }
}

function getStageDefinition(stage: PipelineStageNumber): PipelineStageDefinition {
  return PIPELINE_STAGE_DEFINITIONS.find((d) => d.stage === stage) ?? PIPELINE_STAGE_DEFINITIONS[0]!;
}

function buildRunId(trigger: PipelineTrigger, now: Date): string {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(3).toString('hex');
  return sanitizeFirestoreDocId(`${trigger}_${stamp}_${rand}`);
}

async function executeStageInternal(
  stage: PipelineStageNumber,
  options: {
    forceTaxonomy?: boolean;
    eanBatchLimit?: number;
    skipStage4FullNetworkSync?: boolean;
    targetNetwork?: StoreSkuIndexNetworkSlug;
  },
  deps?: MasterPipelineOrchestratorDeps,
): Promise<PipelineStageExecutionResult> {
  const def = getStageDefinition(stage);
  const nowFn = deps?.nowFn ?? (() => new Date());
  const startedAt = nowFn();
  const startedAtIso = startedAt.toISOString();

  try {
    let summary: Record<string, number | string | boolean | null> = {};

    if (stage === 1) {
      const activeStage1Slugs = options.targetNetwork
        ? [options.targetNetwork]
        : getActiveNetworks({ envSource: deps?.envSource }).map((net) => net.slug);
      const res: SyncAllStoreTreesResult = deps?.stageExecutors?.[1]
        ? await deps.stageExecutors[1]()
        : await syncAllStoreCategoryTrees({
            store: deps?.treeStore ?? new FirestoreStoreCategoryTreeStore(),
            internalPathsReader:
              deps?.internalPathsReader ??
              (deps?.treeStore ? undefined : new FirestoreInternalStorePathsReader()),
            providers: deps?.providers,
            fetchFn: deps?.fetchFn,
            envSource: deps?.envSource,
            networkSlugs: activeStage1Slugs,
          });

      const totalPaths = res.results.reduce((acc, item) => acc + (item.total_paths ?? 0), 0);
      summary = {
        synced_ok: res.succeeded,
        networks_total: res.results.length > 0 ? res.results.length : activeStage1Slugs.length,
        partial_cached: res.cached_fallback,
        failed: res.failed,
        total_paths: totalPaths,
      };
    } else if (stage === 2) {
      let absorption: AbsorbOrphanCatalogItemsResult | null = null;
      if (deps?.orphanAbsorptionExecutor) {
        absorption = await deps.orphanAbsorptionExecutor();
      } else if (!deps?.stageExecutors?.[2] || deps?.orphanAbsorptionStore) {
        // Fase 3: absorção determinística de órfãos sem reclassificação em lote por IA
        // para não sobrescrever SKUs estáveis ou gerar chamadas Gemini em background.
        absorption = await absorbOrphanHistoricalItemsToCatalog(
          {
            dryRun: false,
            useAiClassification: false,
            reclassifyUnclassifiedExisting: false,
          },
          {
            store: deps?.orphanAbsorptionStore ?? new FirestoreOrphanCatalogAbsorptionStore(),
            aiClassifier: deps?.orphanAiClassifier,
            nowFn,
          },
        );
      }

      let sanitizeUpdatedCount = 0;
      if (!deps?.stageExecutors?.[2] && !deps?.deduplicationStore && !deps?.orphanAbsorptionStore) {
        try {
          const sanitizeRes = await sanitizeMasterCatalog(
            { dryRun: false, useAi: false, enrichUnlockedGtins: false },
            deps,
          );
          sanitizeUpdatedCount = sanitizeRes.updated_count;
        } catch {
          // Segue para absorção + deduplicação caso saneamento falhe isoladamente
        }
      }

      const res: DeduplicateCatalogResult = deps?.stageExecutors?.[2]
        ? await deps.stageExecutors[2]()
        : await deduplicateGlobalCatalogSkus(
            { dryRun: false },
            {
              store: deps?.deduplicationStore ?? new FirestoreCatalogDeduplicationStore(),
              nowFn,
            },
          );

      // Se a deduplicação remapeou `itens_expandidos` de usuários, enfileira recálculo seletivo
      // exclusivamente para os `uid`s afetados (sempre garantindo queueStore válida).
      if ((res.affectedUids?.length ?? 0) > 0) {
        const stageQueueStore = resolveOrchestratorZeroTouchQueueStore(deps, {
          allowInMemoryFallback: deps?.pipelineStore instanceof InMemoryPipelineOrchestratorStore,
        });
        let stageEnqueued = 0;
        for (const affectedUid of res.affectedUids ?? []) {
          await stageQueueStore.enqueueOrCoalesceJob(
            {
              uid: affectedUid,
              triggerSource: 'daily_pipeline',
              dirtyCatalogIds: res.winnerIds ?? [],
              needsCommercialEnrich: false,
              needsDeduplication: false,
              needsPropagation: true,
              needsRecalculate: true,
              debounceMs: DEFAULT_CURATION_DEBOUNCE_MS,
            },
            { now: nowFn() },
          );
          stageEnqueued += 1;
        }
        console.info(
          `[master-pipeline][stage2-dedup] enqueued_affected_users=${stageEnqueued}`,
        );
      }

      summary = {
        sanitized_updated: sanitizeUpdatedCount,
        orphans_scanned: absorption?.totalHistoricalItemsScanned ?? 0,
        orphans_detected: absorption?.orphansDetected ?? 0,
        orphans_absorbed: absorption?.absorbedCount ?? 0,
        orphans_reclassified: absorption?.reclassifiedExistingCount ?? 0,
        orphans_classified_ai: absorption?.classifiedByAiCount ?? 0,
        orphans_classified_existing: absorption?.classifiedFromExistingTaxonomyCount ?? 0,
        orphans_classified_fallback: absorption?.classifiedByFallbackCount ?? 0,
        total_scanned: res.totalScanned,
        duplicate_groups: res.duplicateGroupsCount,
        merged_count: res.mergedCount,
        updated_depara_refs: res.updatedDeparaRefs,
        updated_shopping_list_refs: res.updatedShoppingListRefs,
        updated_user_expanded_refs: res.updatedUserExpandedRefs ?? 0,
      };
    } else if (stage === 3) {
      const force = options.forceTaxonomy === true;
      if (deps?.stageExecutors?.[3]) {
        const res = await deps.stageExecutors[3]({ force });
        summary = {
          total_target: res.totalTarget,
          processed: res.processedInBatch,
          enriched: res.stats.enriched,
          mapped_departments: res.stats.mappedDepartments,
          preserved_manual: res.stats.preservedManual,
          failed: res.stats.failed,
        };
      } else {
        // Fase 3: `product_taxonomy` opera em whitelist fechada. Enriquecimento/reclassificação
        // automática em lote via IA fica desativada no pipeline recorrente.
        console.info(
          '[master-pipeline][stage3] batch AI taxonomy enrichment disabled (fase3_deterministic_taxonomy_closed)',
        );
        summary = {
          batch_ai_disabled: true,
          reason: 'fase3_deterministic_taxonomy_closed',
          total_target: 0,
          processed: 0,
          enriched: 0,
          mapped_departments: 0,
          preserved_manual: 0,
          failed: 0,
        };
      }
    } else if (stage === 4) {
      const limit = Math.max(
        1,
        Math.min(100, Math.trunc(options.eanBatchLimit ?? DEFAULT_STAGE_4_EAN_BATCH_LIMIT)),
      );
      if (deps?.stageExecutors?.[4]) {
        const res: CatalogCommercialBatchSummary = await deps.stageExecutors[4]({ limit });
        summary = {
          total_eligible: res.total_eligible,
          total_processed: res.total_processed,
          eans_recovered: res.eans_recovered,
          enriched_commercial: res.enriched_commercial,
          enriched_open_food_facts: res.open_food_facts_enriched,
          enriched_store_catalog: res.store_catalog_enriched,
          weighable_skipped: res.weighable_skipped,
          manual_preserved: res.manual_preserved,
          remaining_eligible: res.remaining_eligible,
        };
      } else if (options.skipStage4FullNetworkSync && !deps?.storeSkuIndexSyncExecutor) {
        // Quando acionado via /api/cron/daily-pipeline (fatiado a cada 15 min na madrugada),
        // a atualização de `store_sku_index` é executada em blocos curtos por rede no coletor noturno.
        summary = {
          store_sku_index_delegated_to_nightly_slice: true,
          skipped_full_sync: true,
          batch_ai_disabled: true,
          networks_executed: 0,
          sku_records_upserted: 0,
          ean_records_upserted: 0,
          price_offers_upserted: 0,
          total_eligible: 0,
          total_processed: 0,
        };
      } else {
        // Fase 3: manutenção determinística de `store_sku_index` nas redes ativas sem IA em lote
        // e sem sobrescrever SKUs já estáveis no `global_products_catalog`.
        const stage4Networks = options.targetNetwork
          ? [options.targetNetwork]
          : getActiveStoreSkuIndexNetworks(deps?.envSource);
        const syncSummary: StoreEanIndexSyncSummary = deps?.storeSkuIndexSyncExecutor
          ? await deps.storeSkuIndexSyncExecutor()
          : await syncSpStoreEanIndexAndBatchPrices(
              {
                networks: stage4Networks,
              },
              {
                store: deps?.storeEanIndexStore,
                skuStore: deps?.storeSkuIndexStore,
                fetchFn: deps?.fetchFn,
                nowFn,
              },
            );
        const skuRecordsUpserted = syncSummary.total_sku_records_upserted ?? 0;
        const eanRecordsUpserted = syncSummary.total_ean_records_upserted ?? 0;
        const priceOffersUpserted = syncSummary.total_price_offers_upserted ?? 0;
        summary = {
          store_sku_index_maintained: true,
          batch_ai_disabled: true,
          networks_executed: syncSummary.networks_executed.length,
          networks_total: stage4Networks.length,
          sku_records_upserted: skuRecordsUpserted,
          ean_records_upserted: eanRecordsUpserted,
          price_offers_upserted: priceOffersUpserted,
          total_eligible: 0,
          total_processed: skuRecordsUpserted,
          eans_recovered: 0,
          enriched_commercial: 0,
          enriched_open_food_facts: 0,
          enriched_store_catalog: skuRecordsUpserted,
          weighable_skipped: 0,
          manual_preserved: 0,
          remaining_eligible: 0,
        };
      }
    } else {
      // Stage 5: Retroalimentar Sessões Fechadas (sem reset/reclassificação destrutiva em lote)
      let auditRes: ResetCommercialEnrichmentResult | null = null;
      let sessionsRes: SyncShoppingSessionsSummary;

      if (deps?.stageExecutors?.[5]) {
        const both = await deps.stageExecutors[5]();
        auditRes = both.audit;
        sessionsRes = both.sessions;
      } else {
        sessionsRes = await syncClosedShoppingSessionsFeedback(
          { dryRun: false, limit: 500 },
          {
            store: deps?.sessionsFeedbackStore ?? new FirestoreShoppingSessionsFeedbackStore(),
            taxonomyStore: deps?.taxonomyStore ?? new FirestoreProductTaxonomyStore(),
            treeStore: deps?.treeStore ?? new FirestoreStoreCategoryTreeStore(),
            providers: deps?.providers,
          },
        );
      }

      const audited = auditRes?.mode === 'audit_existing' ? (auditRes.total_audited ?? 0) : 0;
      const cleared = auditRes?.mode === 'audit_existing' ? (auditRes.cleared_count ?? 0) : 0;
      const kept = auditRes?.mode === 'audit_existing' ? (auditRes.kept_count ?? 0) : 0;
      const contradictionsFlagged =
        auditRes?.mode === 'audit_existing' ? (auditRes.contradiction_flagged_count ?? 0) : 0;

      summary = {
        destructive_batch_audit_disabled: auditRes === null,
        audited_items: audited,
        false_positives_cleared: cleared,
        audited_kept: kept,
        contradictions_flagged: contradictionsFlagged,
        closed_sessions_processed: sessionsRes.closed_sessions_processed,
        depara_upserted: sessionsRes.depara_upserted,
        taxonomy_paths_incorporated: sessionsRes.taxonomy_paths_incorporated,
      };
    }

    const finishedAt = nowFn();
    return {
      stage,
      slug: def.slug,
      title: def.title,
      status: 'ok',
      started_at: startedAtIso,
      finished_at: finishedAt.toISOString(),
      duration_ms: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
      summary,
      error: null,
    };
  } catch (err) {
    const finishedAt = nowFn();
    const message =
      err instanceof Error && err.message.trim().length > 0
        ? err.message.trim().slice(0, 280)
        : 'Falha inesperada na etapa do pipeline.';
    return {
      stage,
      slug: def.slug,
      title: def.title,
      status: 'error',
      started_at: startedAtIso,
      finished_at: finishedAt.toISOString(),
      duration_ms: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
      summary: {},
      error: message,
    };
  }
}

/**
 * Executa uma etapa isolada (1..5) do pipeline mestre e persiste o log em `pipeline_runs`
 * + metadados em `system_settings/pipeline_automation`.
 */
export async function runPipelineStage(
  stage: PipelineStageNumber,
  options?: {
    trigger?: PipelineTrigger;
    forceTaxonomy?: boolean;
    eanBatchLimit?: number;
  },
  deps?: MasterPipelineOrchestratorDeps,
): Promise<PipelineRunRecord> {
  const nowFn = deps?.nowFn ?? (() => new Date());
  const pipelineStore = deps?.pipelineStore ?? new FirestorePipelineOrchestratorStore();
  const trigger: PipelineTrigger = options?.trigger ?? 'manual_stage';
  const startedAt = nowFn();

  const stageResult = await executeStageInternal(
    stage,
    {
      forceTaxonomy: options?.forceTaxonomy,
      eanBatchLimit: options?.eanBatchLimit,
    },
    deps,
  );

  const finishedAt = nowFn();
  const runRecord: PipelineRunRecord = {
    id: buildRunId(trigger, startedAt),
    trigger,
    mode: 'stage',
    target_stage: stage,
    status: stageResult.status === 'ok' ? 'ok' : 'error',
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    stages: [stageResult],
    summary: {
      stage,
      stages_ok: stageResult.status === 'ok' ? 1 : 0,
      stages_failed: stageResult.status === 'error' ? 1 : 0,
      ...stageResult.summary,
    },
  };

  const stageKey = String(stage) as PipelineStageKey;
  await Promise.all([
    pipelineStore.savePipelineRun(runRecord),
    pipelineStore.saveAutomationSettings({
      stage_last_run_at: { [stageKey]: finishedAt.toISOString() },
      stage_last_summary: { [stageKey]: stageResult.summary },
    }),
  ]);

  return runRecord;
}

/**
 * Executa todas as 5 etapas do pipeline mestre na ordem estrita de dependência (1 -> 2 -> 3 -> 4 -> 5).
 */
export async function runFullPipeline(
  options?: {
    trigger?: PipelineTrigger;
    forceTaxonomy?: boolean;
    eanBatchLimit?: number;
    dailyDateBrt?: string;
    skipStage4FullNetworkSync?: boolean;
    targetNetwork?: StoreSkuIndexNetworkSlug;
  },
  deps?: MasterPipelineOrchestratorDeps,
): Promise<PipelineRunRecord> {
  const nowFn = deps?.nowFn ?? (() => new Date());
  const pipelineStore = deps?.pipelineStore ?? new FirestorePipelineOrchestratorStore();
  const trigger: PipelineTrigger = options?.trigger ?? 'manual_full';
  const startedAt = nowFn();

  const stageResults: PipelineStageExecutionResult[] = [];
  const stageLastRunAt: Partial<Record<PipelineStageKey, string>> = {};
  const stageLastSummary: Partial<
    Record<PipelineStageKey, Record<string, number | string | boolean | null>>
  > = {};

  for (const stage of [1, 2, 3, 4, 5] as const) {
    const res = await executeStageInternal(
      stage,
      {
        forceTaxonomy: options?.forceTaxonomy,
        eanBatchLimit: options?.eanBatchLimit,
        skipStage4FullNetworkSync: options?.skipStage4FullNetworkSync,
        targetNetwork: options?.targetNetwork,
      },
      deps,
    );
    stageResults.push(res);
    const key = String(stage) as PipelineStageKey;
    stageLastRunAt[key] = res.finished_at;
    stageLastSummary[key] = res.summary;
  }

  const finishedAt = nowFn();
  const stagesOk = stageResults.filter((s) => s.status === 'ok').length;
  const stagesFailed = stageResults.filter((s) => s.status === 'error').length;
  const status: PipelineRunRecord['status'] =
    stagesFailed === 0 ? 'ok' : stagesOk > 0 ? 'partial_error' : 'error';

  const runRecord: PipelineRunRecord = {
    id: buildRunId(trigger, startedAt),
    trigger,
    mode: 'full',
    target_stage: null,
    status,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    stages: stageResults,
    summary: {
      stages_total: 5,
      stages_ok: stagesOk,
      stages_failed: stagesFailed,
    },
  };

  const settingsPatch: Partial<PipelineAutomationSettings> = {
    last_full_run_at: finishedAt.toISOString(),
    stage_last_run_at: stageLastRunAt,
    stage_last_summary: stageLastSummary,
  };

  if (trigger === 'daily_cron') {
    const { dateStr } = getBrtDateAndHour(startedAt);
    const effectiveDateBrt = options?.dailyDateBrt ?? dateStr;
    settingsPatch.last_daily_run_date = effectiveDateBrt;
    settingsPatch.lastDailyTasksDate = effectiveDateBrt;
    settingsPatch.last_daily_run_at = finishedAt.toISOString();
  }

  const isInMemoryTestHarness =
    deps?.pipelineStore instanceof InMemoryPipelineOrchestratorStore;
  const effectiveQueueStore = resolveOrchestratorZeroTouchQueueStore(deps, {
    allowInMemoryFallback: isInMemoryTestHarness,
  });

  // Rede de segurança diária universal (04:00 BRT e manual_full):
  // garante 1x/dia BRT para TODOS os usuários ativos (virada de calendário, expiração de
  // `snoozed_until`, avanço de decay/probabilidade, aposentadoria Basal -> Real e mudanças
  // na taxonomia/catálogo), além de detectar qualquer input novo em perfil/feedback/preferências.
  const shouldRunSafetyNet =
    Boolean(deps?.checkStaleUsersSafetyNet) ||
    Boolean(deps?.safetyNetUserReader) ||
    ((trigger === 'daily_cron' || trigger === 'manual_full') && !isInMemoryTestHarness);

  let safetyNetScanned = 0;
  let safetyNetEnqueued = 0;

  if (shouldRunSafetyNet) {
    try {
      const safetyNet = deps?.checkStaleUsersSafetyNet
        ? await deps.checkStaleUsersSafetyNet()
        : await enqueueStaleUsersRecalcSafetyNet({
            zeroTouchQueueStore: effectiveQueueStore,
            safetyNetUserReader: deps?.safetyNetUserReader,
            nowFn,
            includeDailyCalendarRollover: true,
          });
      safetyNetScanned = safetyNet.scanned_users;
      safetyNetEnqueued = safetyNet.enqueued_uids.length;
      runRecord.summary.safety_net_users_scanned = safetyNetScanned;
      runRecord.summary.safety_net_users_enqueued = safetyNetEnqueued;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[master-pipeline][safety-net] Falha na rede de segurança: ${msg}`);
      runRecord.summary.safety_net_error = msg.slice(0, 240);
      if (msg.includes('zeroTouchQueueStore')) {
        throw err;
      }
    }
  }

  // `product_similarity_edges` foi aposentada (Fase A): não reconstruir automaticamente no `daily_cron`.
  // Mantém apenas o hook explícito caso injetado em testes isolados.
  if (deps?.rebuildSimilarityGraph) {
    try {
      const graphResult = await deps.rebuildSimilarityGraph();
      runRecord.summary.similarity_graph_nodes = graphResult.taxonomy_nodes_with_edges;
      runRecord.summary.similarity_graph_sources = graphResult.source_products_with_edges;
      runRecord.summary.similarity_graph_edges = graphResult.edges_created_or_updated;
      runRecord.summary.similarity_graph_deleted = graphResult.edges_deleted_stale;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[master-pipeline][similarity-graph] Falha ao reconstruir grafo: ${msg}`);
      runRecord.summary.similarity_graph_error = msg.slice(0, 240);
    }
  }

  // Ao fim do pipeline completo, drena efetivamente os jobs pendentes (incluindo Safety Net)
  // em lotes até esvaziar (respeitando teto seguro por execução) antes de persistir o log final.
  let queueJobsClaimed = 0;
  let queueJobsDrained = 0;
  let queueJobsRescheduled = 0;
  let queueJobsFailed = 0;
  const maxDrainBatches = 4;

  for (let batchIdx = 0; batchIdx < maxDrainBatches; batchIdx += 1) {
    const drainRes = await drainZeroTouchQueue(
      { limit: 50, force: true },
      {
        ...(deps?.zeroTouchRunnerDeps ?? {}),
        queueStore: effectiveQueueStore,
        nowFn,
      },
    );
    queueJobsClaimed += drainRes.claimed_count;
    queueJobsDrained += drainRes.completed_count;
    queueJobsRescheduled += drainRes.rescheduled_count ?? 0;
    queueJobsFailed += drainRes.failed_count;
    if (drainRes.claimed_count === 0) {
      break;
    }
  }

  runRecord.summary.queue_jobs_claimed = queueJobsClaimed;
  runRecord.summary.queue_jobs_drained = queueJobsDrained;
  runRecord.summary.queue_jobs_rescheduled = queueJobsRescheduled;
  runRecord.summary.queue_jobs_failed = queueJobsFailed;

  if (queueJobsFailed > 0 || status !== 'ok') {
    console.warn(
      `[master-pipeline][full-run] trigger=${trigger} status=${status} safety_net_scanned=${safetyNetScanned} safety_net_enqueued=${safetyNetEnqueued} queue_claimed=${queueJobsClaimed} queue_drained=${queueJobsDrained} queue_rescheduled=${queueJobsRescheduled} queue_failed=${queueJobsFailed}`,
    );
  } else {
    console.info(
      `[master-pipeline][full-run] trigger=${trigger} status=${status} safety_net_scanned=${safetyNetScanned} safety_net_enqueued=${safetyNetEnqueued} queue_claimed=${queueJobsClaimed} queue_drained=${queueJobsDrained} queue_rescheduled=${queueJobsRescheduled}`,
    );
  }

  // Rotina diária de retenção/TTL: usage_batches (30 dias) e pipeline_runs (90 dias)
  if (trigger === 'daily_cron' && !isInMemoryTestHarness) {
    try {
      const ttlPurge = await purgeExpiredTelemetryAndPipelineRuns({ nowFn });
      runRecord.summary.ttl_usage_batches_deleted = ttlPurge.usage_batches.deleted;
      runRecord.summary.ttl_pipeline_runs_deleted = ttlPurge.pipeline_runs.deleted;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[master-pipeline][ttl-purge] Falha não bloqueante na limpeza TTL: ${msg}`);
    }
  }

  await Promise.all([
    pipelineStore.savePipelineRun(runRecord),
    pipelineStore.saveAutomationSettings(settingsPatch),
  ]);

  return runRecord;
}

/**
 * Resolve e valida a instância de `ZeroTouchQueueStore` usada pelo orquestrador.
 * Em produção, sempre instancia `FirestoreZeroTouchQueueStore` quando não injetada,
 * e lança erro explícito se uma store nula/inválida for fornecida (jamais falha silenciosamente).
 */
export function resolveOrchestratorZeroTouchQueueStore(
  deps?: Pick<MasterPipelineOrchestratorDeps, 'zeroTouchQueueStore'>,
  options?: { allowInMemoryFallback?: boolean },
): ZeroTouchQueueStore {
  if (deps && Object.prototype.hasOwnProperty.call(deps, 'zeroTouchQueueStore')) {
    const provided = deps.zeroTouchQueueStore;
    if (provided !== undefined) {
      if (
        !provided ||
        typeof provided.enqueueOrCoalesceJob !== 'function' ||
        typeof provided.claimDueJobs !== 'function'
      ) {
        throw new Error(
          'zeroTouchQueueStore inválida/não inicializada no masterPipelineOrchestrator.',
        );
      }
      return provided;
    }
  }

  if (options?.allowInMemoryFallback) {
    return new InMemoryZeroTouchQueueStore();
  }

  const store = new FirestoreZeroTouchQueueStore();
  if (!store || typeof store.enqueueOrCoalesceJob !== 'function') {
    throw new Error(
      'Falha ao inicializar FirestoreZeroTouchQueueStore no masterPipelineOrchestrator.',
    );
  }
  return store;
}

function extractSafetyNetTimestampMs(raw: unknown): number | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'object' && raw !== null) {
    const obj = raw as { toMillis?: () => number; seconds?: number; _seconds?: number };
    if (typeof obj.toMillis === 'function') {
      const ms = obj.toMillis();
      return Number.isFinite(ms) ? ms : null;
    }
    const secs = typeof obj.seconds === 'number' ? obj.seconds : obj._seconds;
    if (typeof secs === 'number' && Number.isFinite(secs)) {
      return secs * 1000;
    }
  }
  return null;
}

const SAFETY_NET_PAGE_SIZE = 200;
const SAFETY_NET_MAX_USERS = 2_000;

async function readLatestTimestampDoc(
  colRef: FirebaseFirestore.CollectionReference,
  orderFields: ReadonlyArray<string>,
): Promise<Record<string, unknown> | null> {
  for (const field of orderFields) {
    const snap = await colRef
      .orderBy(field, 'desc')
      .limit(1)
      .get()
      .catch(() => null);
    if (snap && !snap.empty && snap.docs[0]) {
      return snap.docs[0].data() as Record<string, unknown>;
    }
  }
  return null;
}

async function readSafetyNetUserSnapshotsFromFirestore(
  now: Date = new Date(),
): Promise<SafetyNetUserSnapshot[]> {
  const db = getDb();
  const nowIso = now.toISOString();
  const snapshots: SafetyNetUserSnapshot[] = [];
  let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;

  while (snapshots.length < SAFETY_NET_MAX_USERS) {
    let query: FirebaseFirestore.Query = db
      .collection('users')
      .orderBy('__name__')
      .limit(SAFETY_NET_PAGE_SIZE);
    if (lastDoc) {
      query = query.startAfter(lastDoc);
    }

    const usersSnap = await query.get();
    if (usersSnap.empty) break;

    for (const userDoc of usersSnap.docs) {
      const uid = userDoc.id;
      const userData = (userDoc.data() as Record<string, unknown> | undefined) ?? {};
      const userRef = db.collection('users').doc(uid);

      const [
        profileSnap,
        latestMetricSnap,
        dueSnoozeSnap,
        latestFeedbackDoc,
        latestItemPrefDoc,
        latestLegacyPrefDoc,
      ] = await Promise.all([
        userRef.collection('household_profile').doc('current').get().catch(() => null),
        userRef
          .collection('metricas_previsoes')
          .orderBy('recalculated_at', 'desc')
          .limit(1)
          .get()
          .catch(() => null),
        userRef
          .collection('metricas_previsoes')
          .where('snoozed_until', '<=', nowIso)
          .orderBy('snoozed_until', 'asc')
          .limit(1)
          .get()
          .catch(() => null),
        readLatestTimestampDoc(userRef.collection('feedback'), [
          'timestamp',
          'serverCreatedAt',
          'updatedAt',
          'createdAt',
        ]),
        readLatestTimestampDoc(userRef.collection('item_preferences'), ['updatedAt', 'updated_at']),
        readLatestTimestampDoc(userRef.collection('preferencias_itens'), [
          'updatedAt',
          'updated_at',
          'dataAtualizacao',
        ]),
      ]);

      const profileData = profileSnap?.exists
        ? (profileSnap.data() as Record<string, unknown>)
        : null;
      const embeddedProfile =
        userData.household_profile &&
        typeof userData.household_profile === 'object' &&
        !Array.isArray(userData.household_profile)
          ? (userData.household_profile as Record<string, unknown>)
          : null;
      const metricDoc = latestMetricSnap?.docs[0]?.data() as
        | Record<string, unknown>
        | undefined;
      const dueSnoozeDoc = dueSnoozeSnap?.docs[0]?.data() as
        | Record<string, unknown>
        | undefined;

      const profileUpdatedAt = Math.max(
        extractSafetyNetTimestampMs(profileData?.updatedAt) ?? 0,
        extractSafetyNetTimestampMs(profileData?.updated_at) ?? 0,
        extractSafetyNetTimestampMs(profileData?.completedAt) ?? 0,
        extractSafetyNetTimestampMs(embeddedProfile?.updatedAt) ?? 0,
        extractSafetyNetTimestampMs(embeddedProfile?.updated_at) ?? 0,
        extractSafetyNetTimestampMs(embeddedProfile?.completedAt) ?? 0,
      );

      const latestFeedbackAt = Math.max(
        extractSafetyNetTimestampMs(latestFeedbackDoc?.timestamp) ?? 0,
        extractSafetyNetTimestampMs(latestFeedbackDoc?.serverCreatedAt) ?? 0,
        extractSafetyNetTimestampMs(latestFeedbackDoc?.updatedAt) ?? 0,
        extractSafetyNetTimestampMs(latestFeedbackDoc?.createdAt) ?? 0,
        extractSafetyNetTimestampMs(latestFeedbackDoc?.updated_at) ?? 0,
      );

      const latestPreferenceAt = Math.max(
        extractSafetyNetTimestampMs(latestItemPrefDoc?.updatedAt) ?? 0,
        extractSafetyNetTimestampMs(latestItemPrefDoc?.updated_at) ?? 0,
        extractSafetyNetTimestampMs(latestLegacyPrefDoc?.updatedAt) ?? 0,
        extractSafetyNetTimestampMs(latestLegacyPrefDoc?.updated_at) ?? 0,
        extractSafetyNetTimestampMs(latestLegacyPrefDoc?.dataAtualizacao) ?? 0,
      );

      const latestMetricRecalculatedAt = Math.max(
        extractSafetyNetTimestampMs(metricDoc?.recalculated_at) ?? 0,
        extractSafetyNetTimestampMs(metricDoc?.updated_at) ?? 0,
      );

      const earliestDueSnoozeAt =
        extractSafetyNetTimestampMs(dueSnoozeDoc?.snoozed_until) ?? 0;

      let hasActiveData = Boolean(
        profileSnap?.exists ||
          embeddedProfile ||
          (latestMetricSnap && !latestMetricSnap.empty) ||
          latestFeedbackAt > 0 ||
          latestPreferenceAt > 0,
      );

      // Se o usuário ainda não tem perfil/métricas, verifica de forma leve (limit 1) se há compras importadas
      if (!hasActiveData) {
        const anyPurchaseSnap = await userRef
          .collection('compras')
          .limit(1)
          .get()
          .catch(() => null);
        if (anyPurchaseSnap && !anyPurchaseSnap.empty) {
          hasActiveData = true;
        }
      }

      snapshots.push({
        uid,
        profileUpdatedAt,
        latestFeedbackAt,
        latestPreferenceAt,
        latestMetricRecalculatedAt,
        hasActiveData,
        earliestDueSnoozeAt,
      });

      if (snapshots.length >= SAFETY_NET_MAX_USERS) break;
    }

    lastDoc = usersSnap.docs[usersSnap.docs.length - 1] ?? null;
    if (usersSnap.docs.length < SAFETY_NET_PAGE_SIZE) break;
  }

  return snapshots;
}

/**
 * Rede de segurança diária universal (custo mínimo de leitura, paginada):
 * Garante recálculo idempotente 1x/dia BRT para TODOS os usuários ativos (avanço de
 * `days_until_next_purchase`, transição de `urgency_status`, decay, aposentadoria Basal -> Real
 * e alterações globais de catálogo/taxonomia), desperta sonecas `agora_nao` (`snoozed_until`)
 * vencidas e recupera qualquer escrita direta em `household_profile`, `feedback` (`timestamp`)
 * ou `item_preferences` / `preferencias_itens`.
 */
export async function enqueueStaleUsersRecalcSafetyNet(
  deps?: Pick<
    MasterPipelineOrchestratorDeps,
    'zeroTouchQueueStore' | 'safetyNetUserReader' | 'nowFn'
  > & {
    includeDailyCalendarRollover?: boolean;
  },
): Promise<{
  scanned_users: number;
  enqueued_uids: string[];
  failed_enqueue_count: number;
  reasons_by_uid?: Record<string, string>;
}> {
  const nowFn = deps?.nowFn ?? (() => new Date());
  const now = nowFn();
  const nowMs = now.getTime();
  const todayBrt = getBrtDateAndHour(now).dateStr;
  const includeDailyCalendarRollover = deps?.includeDailyCalendarRollover !== false;

  const queueStore = resolveOrchestratorZeroTouchQueueStore(deps, {
    allowInMemoryFallback: false,
  });

  const userSnapshots = deps?.safetyNetUserReader
    ? await deps.safetyNetUserReader()
    : await readSafetyNetUserSnapshotsFromFirestore(now);

  const enqueuedUids: string[] = [];
  const reasonsByUid: Record<string, string> = {};
  let failedEnqueueCount = 0;

  for (const snap of userSnapshots) {
    const profileTs = extractSafetyNetTimestampMs(snap.profileUpdatedAt) ?? 0;
    const feedbackTs = extractSafetyNetTimestampMs(snap.latestFeedbackAt) ?? 0;
    const prefTs = extractSafetyNetTimestampMs(snap.latestPreferenceAt) ?? 0;
    const latestRecalcTs = extractSafetyNetTimestampMs(snap.latestMetricRecalculatedAt) ?? 0;
    const earliestDueSnoozeTs = extractSafetyNetTimestampMs(snap.earliestDueSnoozeAt) ?? 0;

    const latestInputChangeTs = Math.max(profileTs, feedbackTs, prefTs);
    const hasActiveData =
      snap.hasActiveData === true || latestInputChangeTs > 0 || latestRecalcTs > 0;
    if (!hasActiveData) continue;

    let enqueueReason: string | null = null;
    if (latestRecalcTs <= 0) {
      enqueueReason = 'never_recalculated';
    } else if (latestInputChangeTs > latestRecalcTs + 60_000) {
      // Tolerância de 60s para evitar falso positivo por diferença de relógio
      enqueueReason = 'input_changed';
    } else if (
      earliestDueSnoozeTs > 0 &&
      earliestDueSnoozeTs <= nowMs &&
      latestRecalcTs < earliestDueSnoozeTs
    ) {
      enqueueReason = 'snooze_expired';
    } else if (includeDailyCalendarRollover) {
      const latestRecalcDateBrt = getBrtDateAndHour(new Date(latestRecalcTs)).dateStr;
      if (latestRecalcDateBrt < todayBrt) {
        enqueueReason = 'daily_calendar_rollover';
      }
    }

    if (enqueueReason) {
      try {
        await queueStore.enqueueOrCoalesceJob(
          {
            uid: snap.uid,
            triggerSource: 'daily_pipeline',
            needsCommercialEnrich: false,
            needsDeduplication: false,
            needsPropagation: false,
            needsRecalculate: true,
            debounceMs: DEFAULT_CURATION_DEBOUNCE_MS,
          },
          { now },
        );
        enqueuedUids.push(snap.uid);
        reasonsByUid[snap.uid] = enqueueReason;
      } catch (err) {
        failedEnqueueCount += 1;
        console.error(
          `[master-pipeline][safety-net] Falha ao enfileirar uid=${snap.uid}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  if (failedEnqueueCount > 0) {
    console.warn(
      `[master-pipeline][safety-net] scanned=${userSnapshots.length} enqueued=${enqueuedUids.length} failed=${failedEnqueueCount} today_brt=${todayBrt}`,
    );
  } else {
    console.info(
      `[master-pipeline][safety-net] scanned=${userSnapshots.length} enqueued=${enqueuedUids.length} today_brt=${todayBrt}`,
    );
  }

  return {
    scanned_users: userSnapshots.length,
    enqueued_uids: enqueuedUids,
    failed_enqueue_count: failedEnqueueCount,
    reasons_by_uid: reasonsByUid,
  };
}

/**
 * Registra o disparo automático em tempo real após ingestão de nova NF-e em `pipeline_runs`
 * (`trigger: "nfe_realtime"`) e atualiza `system_settings/pipeline_automation`.
 */
export async function recordRealtimeNfePipelineRun(
  input: RealtimeNfeRunLogInput,
  deps?: Pick<MasterPipelineOrchestratorDeps, 'pipelineStore' | 'nowFn'>,
): Promise<PipelineRunRecord> {
  const nowFn = deps?.nowFn ?? (() => new Date());
  const pipelineStore = deps?.pipelineStore ?? new FirestorePipelineOrchestratorStore();
  const startedAt = new Date(input.startedAtIso);
  const finishedAt = input.finishedAtIso ? new Date(input.finishedAtIso) : nowFn();
  const durationMs = Math.max(
    0,
    (Number.isNaN(finishedAt.getTime()) ? nowFn().getTime() : finishedAt.getTime()) -
      (Number.isNaN(startedAt.getTime()) ? nowFn().getTime() : startedAt.getTime()),
  );
  const finishedIso = Number.isNaN(finishedAt.getTime())
    ? nowFn().toISOString()
    : finishedAt.toISOString();

  const summary: Record<string, number | string | boolean | null> = {
    compra_id: input.compraId,
    issuer_network: input.issuerNetwork,
    classified_items: input.classifiedItemsCount,
    pending_curation: input.pendingCurationCount,
    canonical_nodes_enriched: input.canonicalNodesEnriched,
    catalog_items_evaluated: input.catalogItemsEvaluated,
    eans_recovered: input.eansRecovered,
    commercial_enriched: input.commercialEnriched,
  };

  const runRecord: PipelineRunRecord = {
    id: buildRunId('nfe_realtime', Number.isNaN(startedAt.getTime()) ? nowFn() : startedAt),
    trigger: 'nfe_realtime',
    mode: 'realtime',
    target_stage: null,
    status: input.error ? 'partial_error' : 'ok',
    started_at: input.startedAtIso,
    finished_at: finishedIso,
    duration_ms: durationMs,
    stages: [
      {
        stage: 2,
        slug: 'deduplicate_skus',
        title: 'Deduplicação & Vinculação NF-e',
        status: 'ok',
        started_at: input.startedAtIso,
        finished_at: finishedIso,
        duration_ms: durationMs,
        summary: {
          classified_items: input.classifiedItemsCount,
          pending_curation: input.pendingCurationCount,
        },
        error: null,
      },
      {
        stage: 3,
        slug: 'enrich_taxonomy_ai',
        title: 'Auto-enriquecimento Nó Canônico',
        status: 'ok',
        started_at: input.startedAtIso,
        finished_at: finishedIso,
        duration_ms: durationMs,
        summary: {
          canonical_nodes_enriched: input.canonicalNodesEnriched,
        },
        error: null,
      },
      {
        stage: 4,
        slug: 'recover_ean_and_enrich_catalog',
        title: 'Recuperação EAN Rede Emissora + Vitrine/OFF',
        status: input.error ? 'error' : 'ok',
        started_at: input.startedAtIso,
        finished_at: finishedIso,
        duration_ms: durationMs,
        summary: {
          catalog_items_evaluated: input.catalogItemsEvaluated,
          eans_recovered: input.eansRecovered,
          commercial_enriched: input.commercialEnriched,
        },
        error: input.error ?? null,
      },
    ],
    summary,
    metadata: {
      uid: input.uid,
      compra_id: input.compraId,
      issuer_network: input.issuerNetwork,
    },
  };

  await Promise.all([
    pipelineStore.savePipelineRun(runRecord),
    pipelineStore.saveAutomationSettings({
      last_nfe_realtime_at: finishedIso,
      last_nfe_realtime_summary: summary,
    }),
  ]);

  return runRecord;
}

/**
 * Atualiza `daily_auto_enabled` e/ou `daily_run_hour_brt` em `system_settings/pipeline_automation`.
 */
export async function updatePipelineAutomationSettings(
  patch: {
    daily_auto_enabled?: boolean;
    daily_run_hour_brt?: number;
  },
  deps?: Pick<MasterPipelineOrchestratorDeps, 'pipelineStore'>,
): Promise<PipelineAutomationSettings> {
  const pipelineStore = deps?.pipelineStore ?? new FirestorePipelineOrchestratorStore();
  const cleanPatch: Partial<PipelineAutomationSettings> = {};
  if (typeof patch.daily_auto_enabled === 'boolean') {
    cleanPatch.daily_auto_enabled = patch.daily_auto_enabled;
  }
  if (
    typeof patch.daily_run_hour_brt === 'number' &&
    Number.isFinite(patch.daily_run_hour_brt)
  ) {
    cleanPatch.daily_run_hour_brt = Math.max(0, Math.min(23, Math.trunc(patch.daily_run_hour_brt)));
  }
  return pipelineStore.saveAutomationSettings(cleanPatch);
}

/**
 * Calcula pendências leves por etapa e consolida o painel completo de status e histórico.
 */
export async function getPipelineStatus(
  deps?: MasterPipelineOrchestratorDeps,
): Promise<PipelineStatusResponse> {
  const nowFn = deps?.nowFn ?? (() => new Date());
  const now = nowFn();
  const { dateStr: currentBrtDate, hour: currentBrtHour } = getBrtDateAndHour(now);
  const pipelineStore = deps?.pipelineStore ?? new FirestorePipelineOrchestratorStore();
  const treeStore = deps?.treeStore ?? new FirestoreStoreCategoryTreeStore();
  const taxonomyStore = deps?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const deduplicationStore = deps?.deduplicationStore ?? new FirestoreCatalogDeduplicationStore();
  const catalogCommercialStore =
    deps?.catalogCommercialStore ??
    deps?.catalogCommercialDeps?.store ??
    new FirestoreCatalogCommercialEnricherStore();

  const [settings, recentRuns, trees, hydratedTaxonomy, dedupDryRun, catalogDocs, taxonomyDocs] =
    await Promise.all([
      pipelineStore.getAutomationSettings(),
      pipelineStore.listRecentPipelineRuns(15),
      treeStore.listTrees().catch((): StoreCategoryTreeDoc[] => []),
      loadHydratedTaxonomyCommercialNodes({
        taxonomyStore,
        providers: deps?.providers,
      }).catch(() => []),
      deduplicateGlobalCatalogSkus(
        { dryRun: true },
        {
          store: deduplicationStore,
          nowFn,
        },
      ).catch(() => null),
      catalogCommercialStore.listCatalogDocs(2000).catch(() => []),
      catalogCommercialStore.listTaxonomyDocs(800).catch(() => []),
    ]);

  // Etapa 1 pendências: redes ativas sem status ok ou atualizadas há mais de 24h
  const activeNetworks = getActiveNetworks({ envSource: deps?.envSource });
  const treeBySlug = new Map<string, StoreCategoryTreeDoc>(
    trees.map((t) => [t.rede_slug, t]),
  );
  const staleThresholdMs = now.getTime() - 24 * 60 * 60 * 1000;
  let stage1Pending = 0;
  for (const net of activeNetworks) {
    const t = treeBySlug.get(net.slug);
    const updatedMs = t?.updated_at ? Date.parse(t.updated_at) : NaN;
    if (!t || t.status !== 'ok' || Number.isNaN(updatedMs) || updatedMs < staleThresholdMs) {
      stage1Pending += 1;
    }
  }

  // Etapa 2 pendências: grupos duplicados detectados
  const stage2Pending = dedupDryRun?.duplicateGroupsCount ?? 0;

  // Etapa 3 pendências: nós canônicos incompletos (respeitando manual override)
  let stage3Pending = 0;
  for (const node of hydratedTaxonomy) {
    const needs = computeNodeEnrichmentNeeds(
      node,
      treeBySlug,
      DEFAULT_NETWORK_SLUGS,
      true,
      false,
    );
    if (needs.hasAnyWork) stage3Pending += 1;
  }

  // Etapa 4 pendências: apenas SKUs embalados sem EAN realmente elegíveis
  // (exclui pesáveis/granel do SKU ou da taxonomia e itens em cooldown de 30 dias not_found)
  const stage4Pending = countEligibleMissingEanCatalogItems(
    catalogDocs,
    taxonomyDocs,
    now,
  ).missing_ean_eligible;

  // Etapa 5 pendências: itens enriquecidos por vitrine passíveis de auditoria
  let stage5Pending = 0;
  for (const doc of catalogDocs) {
    const gtinSource = typeof doc.gtin_source === 'string' ? doc.gtin_source.toLowerCase() : '';
    const enrichSource =
      typeof doc.enrichment_source === 'string' ? doc.enrichment_source.toLowerCase() : '';
    if (
      (gtinSource === 'store_lookup' || enrichSource === 'store_catalog') &&
      doc.manual_override !== true &&
      doc.manual_commercial_override !== true
    ) {
      stage5Pending += 1;
    }
  }

  const pendingByStage: Record<PipelineStageNumber, number> = {
    1: stage1Pending,
    2: stage2Pending,
    3: stage3Pending,
    4: stage4Pending,
    5: stage5Pending,
  };

  const stages: PipelineStageStatusInfo[] = getPipelineStageDefinitions(deps?.envSource).map(
    (def) => {
      const key = String(def.stage) as PipelineStageKey;
      return {
        ...def,
        last_run_at: settings.stage_last_run_at[key] ?? null,
        pending_count: pendingByStage[def.stage],
        last_summary: settings.stage_last_summary[key] ?? null,
      };
    },
  );

  return {
    ok: true,
    current_brt_date: currentBrtDate,
    current_brt_hour: currentBrtHour,
    settings,
    realtime_nfe: {
      active: true,
      last_processed_at: settings.last_nfe_realtime_at,
      last_summary: settings.last_nfe_realtime_summary,
    },
    stages,
    active_networks: activeNetworks.map((net) => ({ slug: net.slug, name: net.name })),
    recent_runs: recentRuns,
  };
}

let inFlightDailyPipeline = false;

/**
 * Verifica as condições de agendamento diário (idempotente por data BRT) e executa
 * o pipeline completo (Etapas 1 -> 5) no máximo 1 vez por dia.
 */
export async function checkAndRunScheduledDailyPipeline(
  options?: {
    force?: boolean;
    ignoreScheduleWindow?: boolean;
    trigger?: PipelineTrigger;
    skipStage4FullNetworkSync?: boolean;
    targetNetwork?: StoreSkuIndexNetworkSlug;
  },
  deps?: MasterPipelineOrchestratorDeps,
): Promise<{
  ok: true;
  executed: boolean;
  skipped: boolean;
  reason?: string;
  date_brt: string;
  hour_brt: number;
  lastDailyTasksDate: string | null;
  run?: PipelineRunRecord;
}> {
  const nowFn = deps?.nowFn ?? (() => new Date());
  const now = nowFn();
  const { dateStr: todayBrt, hour: currentHourBrt } = getBrtDateAndHour(now);
  const pipelineStore = deps?.pipelineStore ?? new FirestorePipelineOrchestratorStore();

  if (inFlightDailyPipeline) {
    return {
      ok: true,
      executed: false,
      skipped: true,
      reason: 'already_in_progress',
      date_brt: todayBrt,
      hour_brt: currentHourBrt,
      lastDailyTasksDate: null,
    };
  }

  const settings = await pipelineStore.getAutomationSettings();
  const currentLastDailyTasksDate =
    settings.lastDailyTasksDate ?? settings.last_daily_run_date ?? null;
  const force = options?.force === true;
  const ignoreScheduleWindow = options?.ignoreScheduleWindow === true;

  if (!force && !settings.daily_auto_enabled) {
    return {
      ok: true,
      executed: false,
      skipped: true,
      reason: 'daily_auto_disabled',
      date_brt: todayBrt,
      hour_brt: currentHourBrt,
      lastDailyTasksDate: currentLastDailyTasksDate,
    };
  }

  if (!force && !ignoreScheduleWindow && currentHourBrt < settings.daily_run_hour_brt) {
    return {
      ok: true,
      executed: false,
      skipped: true,
      reason: 'before_scheduled_hour_brt',
      date_brt: todayBrt,
      hour_brt: currentHourBrt,
      lastDailyTasksDate: currentLastDailyTasksDate,
    };
  }

  if (!force && currentLastDailyTasksDate === todayBrt) {
    return {
      ok: true,
      executed: false,
      skipped: true,
      reason: 'already_ran_today_brt',
      date_brt: todayBrt,
      hour_brt: currentHourBrt,
      lastDailyTasksDate: currentLastDailyTasksDate,
    };
  }

  if (!force) {
    const claimed = await pipelineStore.claimDailyRunForDate(todayBrt, now.toISOString());
    if (!claimed) {
      return {
        ok: true,
        executed: false,
        skipped: true,
        reason: 'already_ran_today_brt',
        date_brt: todayBrt,
        hour_brt: currentHourBrt,
        lastDailyTasksDate: todayBrt,
      };
    }
  }

  inFlightDailyPipeline = true;
  try {
    const run = await runFullPipeline(
      {
        trigger: options?.trigger ?? 'daily_cron',
        dailyDateBrt: todayBrt,
        skipStage4FullNetworkSync: options?.skipStage4FullNetworkSync,
        targetNetwork: options?.targetNetwork,
      },
      deps,
    );

    // A vitrine estática semanal (`discovery_catalog` / `real_catalog_showcase_v2`) foi
    // descontinuada em favor do grafo dinâmico (`/api/discovery/*`). Mantemos apenas o
    // hook explícito quando injetado em testes ou manutenção controlada.
    if (deps?.runWeeklyDiscoveryRefresh) {
      await deps.runWeeklyDiscoveryRefresh().catch((err) => {
        console.error(
          '[daily-pipeline][weekly-discovery] Erro não-bloqueante:',
          err instanceof Error ? err.message : String(err),
        );
      });
    }

    // Régua automática de e-mail (d) `no_receipt_nudge`: envia lembrete idempotente
    // após `ciclo_da_casa + extra_days_after_cycle` para usuários ainda sem NF importada.
    if (deps?.runNoReceiptNudgeBatch) {
      await deps.runNoReceiptNudgeBatch().catch((err) => {
        console.error(
          '[daily-pipeline][no-receipt-nudge] Erro não-bloqueante:',
          err instanceof Error ? err.message : String(err),
        );
      });
    } else if (
      process.env.NODE_ENV !== 'test' &&
      !(deps?.pipelineStore instanceof InMemoryPipelineOrchestratorStore)
    ) {
      await runNoReceiptNudgeDailyBatch({ nowFn: () => now }).catch((err) => {
        console.error(
          '[daily-pipeline][no-receipt-nudge] Erro não-bloqueante:',
          err instanceof Error ? err.message : String(err),
        );
      });
    }

    return {
      ok: true,
      executed: true,
      skipped: false,
      date_brt: todayBrt,
      hour_brt: currentHourBrt,
      lastDailyTasksDate: todayBrt,
      run,
    };
  } finally {
    inFlightDailyPipeline = false;
  }
}

/**
 * Verificador agendado leve no servidor (a cada 15 min) para garantir execução diária
 * idempotente quando `daily_auto_enabled === true` e o horário BRT configurado foi atingido.
 */
export function startDailyPipelineScheduler(
  deps?: MasterPipelineOrchestratorDeps & { intervalMs?: number },
): { stop: () => void } {
  const intervalMs = Math.max(60_000, deps?.intervalMs ?? DAILY_SCHEDULER_INTERVAL_MS);

  const runTick = () => {
    void checkAndRunScheduledDailyPipeline(
      {
        force: false,
        ignoreScheduleWindow: false,
        trigger: 'daily_cron',
      },
      deps,
    ).catch((err) => {
      console.error(
        '[daily-pipeline-scheduler] Erro na verificação agendada:',
        err instanceof Error ? err.message : String(err),
      );
    });

    // Vitrine estática semanal `discovery_catalog` descontinuada — recomendações
    // agora operam sob demanda diretamente em cima do grafo `product_similarity_edges`.
  };

  const timer = setInterval(runTick, intervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    stop: () => clearInterval(timer),
  };
}

class FirestoreCatalogMaintenanceStore implements CatalogMaintenanceStore {
  async listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    const db = getDb();
    const snap = await db.collection(GLOBAL_CATALOG_COLLECTION).get();
    return snap.docs.map((d) => ({
      id: d.id,
      ...((d.data() as Record<string, unknown> | undefined) ?? {}),
    }));
  }

  async batchPatchCatalogDocs(
    updates: ReadonlyArray<{ id: string; patch: Record<string, unknown> }>,
  ): Promise<number> {
    if (updates.length === 0) return 0;
    const db = getDb();
    const batchSize = 400;
    let committed = 0;
    for (let i = 0; i < updates.length; i += batchSize) {
      const slice = updates.slice(i, i + batchSize);
      const batch = db.batch();
      for (const item of slice) {
        const ref = db.collection(GLOBAL_CATALOG_COLLECTION).doc(item.id);
        const canonicalPatch = serializeCanonicalGlobalCatalogPatch(item.patch, {
          docId: item.id,
          preserveManualOverride: true,
        });
        batch.set(ref, canonicalPatch, { merge: true });
      }
      await batch.commit();
      committed += slice.length;
    }
    return committed;
  }

  async purgeCollection(collectionName: string): Promise<number> {
    if (PROTECTED_RESET_COLLECTIONS.has(collectionName)) {
      throw new Error(`Coleção protegida não pode ser removida: ${collectionName}`);
    }
    const db = getDb();
    let totalDeleted = 0;
    while (true) {
      const snap = await db.collection(collectionName).limit(400).get();
      if (snap.empty) break;
      const batch = db.batch();
      for (const docSnap of snap.docs) {
        batch.delete(docSnap.ref);
      }
      await batch.commit();
      totalDeleted += snap.size;
      if (snap.size < 400) break;
    }
    return totalDeleted;
  }
}

const STABLE_DETERMINISTIC_TAXONOMY_SOURCES: ReadonlySet<string> = new Set([
  'store_sku_index_deterministic',
  'store_public_api_deterministic',
  'mapped_store_categories',
  'depara_deterministic',
]);

/**
 * Identifica SKUs já estáveis no `global_products_catalog` que não podem ser sobrescritos
 * ou reclassificados em lote:
 * - Curadoria humana (`manual_override === true`)
 * - Classificação determinística via `mapped_store_categories` / `store_sku_index` / `depara`
 */
export function isStableDeterministicCatalogSku(doc: Record<string, unknown>): boolean {
  if (doc.manual_override === true) return true;
  const nestedTax =
    doc.taxonomy && typeof doc.taxonomy === 'object'
      ? (doc.taxonomy as Record<string, unknown>)
      : {};
  const productTypeKey =
    (typeof doc.product_type_key === 'string' && doc.product_type_key.trim()) ||
    (typeof nestedTax.product_type_key === 'string' && nestedTax.product_type_key.trim()) ||
    '';
  if (!productTypeKey) return false;

  const taxonomySource =
    (typeof doc.taxonomy_source === 'string' && doc.taxonomy_source.trim().toLowerCase()) ||
    (typeof doc.source === 'string' && doc.source.trim().toLowerCase()) ||
    '';
  if (STABLE_DETERMINISTIC_TAXONOMY_SOURCES.has(taxonomySource)) {
    return true;
  }

  const classificationLayer =
    typeof doc.classification_layer === 'string'
      ? doc.classification_layer.trim().toLowerCase()
      : '';
  return classificationLayer === 'layer0_store_deterministic';
}

/**
 * Reprocessa o catálogo preservando integralmente toda curadoria humana, SKUs classificados
 * deterministicamente via `mapped_store_categories` / `store_sku_index` e EANs fiscais da SEFAZ:
 * - Preserva taxonomia em itens com `manual_override === true` ou classificação determinística estável.
 * - Preserva metadados comerciais em itens com `manual_override === true`, `manual_commercial_override === true` ou estáveis de loja.
 * - Jamais remove GTIN/EAN cuja origem seja `gtin_source === 'sefaz'` (apenas limpa `store_lookup`).
 * - Limpa classificações e enriquecimentos automáticos destravados e dispara o Pipeline Completo (Etapas 1 → 5).
 */
export async function reprocessCatalogPreservingCuration(
  options?: { eanBatchLimit?: number },
  deps?: MasterPipelineOrchestratorDeps,
): Promise<ReprocessPreservingCurationResult> {
  const maintenanceStore = deps?.maintenanceStore ?? new FirestoreCatalogMaintenanceStore();
  const nowIso = (deps?.nowFn ?? (() => new Date()))().toISOString();

  const docs = await maintenanceStore.listCatalogDocs();
  let taxonomyCleared = 0;
  let commercialCleared = 0;
  let storeLookupEansCleared = 0;
  let manualTaxonomyPreserved = 0;
  let manualCommercialPreserved = 0;
  let sefazEansPreserved = 0;

  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];

  for (const doc of docs) {
    const manualTax = isStableDeterministicCatalogSku(doc);
    const manualCommercial = manualTax || doc.manual_commercial_override === true;
    const rawGtinSource =
      typeof doc.gtin_source === 'string' ? doc.gtin_source.trim().toLowerCase() : '';
    const hasGtin = Boolean(
      (typeof doc.gtin === 'string' && doc.gtin.trim()) ||
        (typeof doc.ean === 'string' && doc.ean.trim()),
    );
    const isSefazEan = rawGtinSource === 'sefaz' || (hasGtin && rawGtinSource !== 'store_lookup');

    if (manualTax) {
      manualTaxonomyPreserved += 1;
    }
    if (manualCommercial) {
      manualCommercialPreserved += 1;
    }
    if (hasGtin && isSefazEan) {
      sefazEansPreserved += 1;
    }

    const patch: Record<string, unknown> = {};

    if (!manualTax) {
      patch.categoria_macro = '';
      patch.subcategoria = '';
      patch.produto_generico = '';
      patch.product_type_key = '';
      patch.product_type_label = '';
      patch.onde_guardamos_efetivo = '';
      patch.comodo = '';
      patch.needs_curation = true;
      patch.taxonomy_source = 'pending_reprocess';
      taxonomyCleared += 1;
    }

    if (!manualCommercial) {
      patch.commercial_name = null;
      patch.brand = null;
      patch.image_url = null;
      patch.foto_url = null;
      patch.enrichment_source = 'none';
      patch.enrichment_dismissed = false;
      commercialCleared += 1;

      if (rawGtinSource === 'store_lookup') {
        patch.gtin = null;
        patch.ean = null;
        patch.gtin_source = 'none';
        storeLookupEansCleared += 1;
      }
    }

    if (Object.keys(patch).length > 0) {
      patch.updated_at = nowIso;
      updates.push({ id: doc.id, patch });
    }
  }

  if (updates.length > 0) {
    await maintenanceStore.batchPatchCatalogDocs(updates);
  }

  const run = await runFullPipeline(
    {
      trigger: 'manual_full',
      forceTaxonomy: false,
      eanBatchLimit: options?.eanBatchLimit ?? 50,
    },
    deps,
  );

  return {
    ok: true,
    cleanup: {
      total_scanned: docs.length,
      taxonomy_cleared: taxonomyCleared,
      commercial_cleared: commercialCleared,
      store_lookup_eans_cleared: storeLookupEansCleared,
      manual_taxonomy_preserved: manualTaxonomyPreserved,
      manual_commercial_preserved: manualCommercialPreserved,
      sefaz_eans_preserved: sefazEansPreserved,
    },
    run,
  };
}

/**
 * Reset destrutivo controlado da base de catálogo e simulações de teste:
 * - Exige frase explícita de confirmação (`RESETAR BASE CATALOGO`).
 * - Limpa exclusivamente coleções de catálogo e simulações da allowlist.
 * - Preserva integralmente RBAC (`admin_users`, `app_roles_permissions`, `app_user_roles`),
 *   os 88 nós oficiais de `product_taxonomy` / `master_taxonomy` e `system_settings`.
 */
export async function resetCatalogAndSimulations(
  options: { confirmation: string },
  deps?: MasterPipelineOrchestratorDeps,
): Promise<ResetCatalogAndSimulationsResult> {
  if ((options?.confirmation ?? '').trim() !== RESET_CONFIRMATION_PHRASE) {
    throw new Error(
      `Confirmação explícita obrigatória. Informe exatamente "${RESET_CONFIRMATION_PHRASE}".`,
    );
  }

  const maintenanceStore = deps?.maintenanceStore ?? new FirestoreCatalogMaintenanceStore();
  const nowIso = (deps?.nowFn ?? (() => new Date()))().toISOString();

  const deletedByCollection: Record<string, number> = {};
  let totalDeleted = 0;

  for (const collectionName of RESETTABLE_CATALOG_AND_SIMULATION_COLLECTIONS) {
    if (PROTECTED_RESET_COLLECTIONS.has(collectionName)) {
      throw new Error(`Operação bloqueada: tentativa de limpar coleção protegida ${collectionName}.`);
    }
    const deleted = await maintenanceStore.purgeCollection(collectionName);
    deletedByCollection[collectionName] = deleted;
    totalDeleted += deleted;
  }

  return {
    ok: true,
    deleted_by_collection: deletedByCollection,
    total_deleted: totalDeleted,
    protected_collections_preserved: Array.from(PROTECTED_RESET_COLLECTIONS),
    executed_at: nowIso,
  };
}

/**
 * Rotina única e idempotente de saneamento do Catálogo Master (`global_products_catalog`):
 * 1. Remove sufixos indevidos de unidade entre parênteses (`(kg)`, `(L)`, `(un)`, etc.) dos nomes.
 * 2. Limpa marcas genéricas/placeholders (`"não identificada"`, `"sem marca"`, `"genérico"`, `"-"`, etc.) para `null`.
 * 3. Gera `clean_display_name` legível em português (Title Case) e extrai `brand` real via
 *    `gemini-3.5-flash-lite` (`ThinkingLevel.MINIMAL`, JSON) quando ausente/abreviado.
 * 4. Recalcula `catalog_status` (`"ready"` | `"pending"`) desacoplado de foto/vitrine e
 *    atualiza elegibilidade de EAN (excluindo pesáveis/granel via SKU ou `product_taxonomy`).
 * 5. Preserva integralmente `product_type_key` e taxonomia de `manual_override: true` e o campo `gpc`.
 */
export async function sanitizeMasterCatalog(
  options?: {
    dryRun?: boolean;
    useAi?: boolean;
    batchLimit?: number;
    enrichUnlockedGtins?: boolean;
  },
  deps?: MasterPipelineOrchestratorDeps,
): Promise<SanitizeMasterCatalogResult> {
  const startedAt = Date.now();
  const nowFn = deps?.nowFn ?? (() => new Date());
  const now = nowFn();
  const nowIso = now.toISOString();
  const dryRun = options?.dryRun === true;
  const useAi = options?.useAi === true;
  const aiLimit = Math.max(1, Math.min(200, options?.batchLimit ?? 80));

  const maintenanceStore = deps?.maintenanceStore ?? new FirestoreCatalogMaintenanceStore();
  const catalogCommercialStore =
    deps?.catalogCommercialStore ??
    deps?.catalogCommercialDeps?.store ??
    new FirestoreCatalogCommercialEnricherStore();

  const [docs, taxonomyDocs] = await Promise.all([
    maintenanceStore.listCatalogDocs(),
    catalogCommercialStore.listTaxonomyDocs(800).catch(() => []),
  ]);

  const activeTaxonomyByKey = new Map<string, TaxonomyNodeHealthRef>();
  for (const node of taxonomyDocs) {
    if (!node.product_type_key) continue;
    const rawActive = (node as unknown as Record<string, unknown>).active;
    if (rawActive === false) continue;
    activeTaxonomyByKey.set(node.product_type_key.trim().toLowerCase(), {
      product_type_key: node.product_type_key.trim().toLowerCase(),
      categoria_macro: node.categoria_macro ?? null,
      subcategoria: node.subcategoria ?? null,
      produto_generico: node.produto_generico ?? null,
      onde_guardamos_efetivo: node.onde_guardamos_efetivo ?? null,
      dimensional_profile: node.dimensional_profile
        ? {
            unit: node.dimensional_profile.unit ?? null,
            price_basis: node.dimensional_profile.price_basis ?? null,
          }
        : null,
    });
  }

  const readString = (obj: Record<string, unknown>, keys: ReadonlyArray<string>): string => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim().length > 0) return v.trim();
    }
    return '';
  };

  interface PreprocessedEntry {
    doc: Record<string, unknown> & { id: string };
    taxNode: TaxonomyNodeHealthRef | null;
    manualOverride: boolean;
    weighable: boolean;
    cleanedCleanName: string;
    suffixCleanedOnClean: boolean;
    suffixCleanedOnDisplay: boolean;
    cleanedDisplayName: string;
    normalizedBrand: string | null;
    brandHadPlaceholder: boolean;
    needsAiName: boolean;
    needsAiBrand: boolean;
  }

  const entries: PreprocessedEntry[] = [];
  const aiInputs: CleanNameAndBrandBatchItemInput[] = [];

  for (const doc of docs) {
    const nestedTax =
      doc.taxonomy && typeof doc.taxonomy === 'object'
        ? (doc.taxonomy as Record<string, unknown>)
        : {};
    const ptk = (readString(doc, ['product_type_key']) || readString(nestedTax, ['product_type_key'])).toLowerCase();
    const taxNode = ptk ? activeTaxonomyByKey.get(ptk) ?? null : null;
    const manualOverride = doc.manual_override === true;
    const weighable = isSkuWeighableOrBulk(doc, taxNode);

    const rawCleanName = readString(doc, ['clean_display_name']);
    const rawDisplayName = readString(doc, ['display_name']);
    const rawCommercialName = readString(doc, ['commercial_name']);
    const rawFiscalDesc = readString(doc, [
      'descricao_original',
      'descricao',
      'descricao_normalizada',
      'nome',
    ]);

    const suffixCleanedOnClean = Boolean(rawCleanName && hasImproperUnitSuffix(rawCleanName));
    const cleanedCleanName = rawCleanName
      ? sanitizeCleanDisplayName(rawCleanName, {
          ean: extractValidGtinFromCatalogDoc(doc),
        })
      : '';

    const suffixCleanedOnDisplay = Boolean(rawDisplayName && hasImproperUnitSuffix(rawDisplayName));
    const cleanedDisplayName = suffixCleanedOnDisplay
      ? stripImproperUnitSuffix(rawDisplayName)
      : rawDisplayName;

    const rawBrandField = typeof doc.brand === 'string' ? doc.brand : null;
    const rawMarcaField = typeof doc.marca === 'string' ? doc.marca : null;
    const titleForBrandGuard = rawCommercialName || cleanedCleanName || rawFiscalDesc;
    const normalizedBrand = normalizeBrand(rawBrandField ?? rawMarcaField, {
      productTitle: titleForBrandGuard,
    });
    const brandHadPlaceholder = Boolean(
      (rawBrandField &&
        rawBrandField.trim().length > 0 &&
        normalizeBrand(rawBrandField, { productTitle: titleForBrandGuard }) === null) ||
        (rawMarcaField &&
          rawMarcaField.trim().length > 0 &&
          normalizeBrand(rawMarcaField, { productTitle: titleForBrandGuard }) === null),
    );

    const projectedForNameCheck: Record<string, unknown> = {
      ...doc,
      clean_display_name: cleanedCleanName || undefined,
    };
    const needsAiName = needsCleanDisplayNameGeneration(projectedForNameCheck);
    const needsAiBrand =
      !weighable &&
      normalizedBrand === null &&
      doc.brand_ai_checked !== true &&
      Boolean(rawCommercialName || cleanedCleanName || rawFiscalDesc);

    entries.push({
      doc,
      taxNode,
      manualOverride,
      weighable,
      cleanedCleanName,
      suffixCleanedOnClean,
      suffixCleanedOnDisplay,
      cleanedDisplayName,
      normalizedBrand,
      brandHadPlaceholder,
      needsAiName,
      needsAiBrand,
    });

    const currentSource = readString(doc, ['source', 'taxonomy_source']).toLowerCase();
    const isAlreadyOutOfScope =
      doc.out_of_scope === true ||
      doc.excluded_from_supermarket === true ||
      readString(doc, ['catalog_status']) === 'out_of_scope' ||
      currentSource === 'out_of_scope' ||
      currentSource === 'out_of_scope_gate';

    if (
      useAi &&
      !manualOverride &&
      !isAlreadyOutOfScope &&
      (needsAiName || needsAiBrand) &&
      aiInputs.length < aiLimit
    ) {
      const sourceText = rawFiscalDesc || rawCommercialName || cleanedCleanName;
      if (sourceText) {
        aiInputs.push({
          id: doc.id,
          descricao: sourceText,
          commercial_name: rawCommercialName || null,
          clean_display_name: cleanedCleanName || null,
          brand: normalizedBrand,
          unidade: readString(doc, ['unidade_efetiva', 'unidade', 'unit']) || null,
          priceBasis: readString(doc, ['price_basis']) || null,
          tamanho: readString(doc, ['tamanho']) || null,
          produto_generico:
            readString(doc, ['produto_generico']) || taxNode?.produto_generico || null,
          ean: extractValidGtinFromCatalogDoc(doc),
        });
      }
    }
  }

  let aiResults = new Map<string, CleanNameAndBrandBatchItemOutput>();
  if (useAi && aiInputs.length > 0) {
    const aiFn =
      deps?.aiSanitizeNamesAndBrandsFn ??
      ((batch) => generateCleanDisplayNameAndBrandBatchWithGemini(batch));
    aiResults = await aiFn(aiInputs);
  }

  let suffixesCleaned = 0;
  let brandsCleaned = 0;
  let aiNamesGenerated = 0;
  let brandsExtracted = 0;
  let weighableMarkedNa = 0;
  let perWeightFixed = 0;
  let enrichmentUnlocked = 0;
  let readyCount = 0;
  let pendingCount = 0;
  let eligibleEanCount = 0;
  let manualPreserved = 0;

  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const unlockedGtinCatalogIds: string[] = [];

  for (const entry of entries) {
    const { doc, taxNode, manualOverride } = entry;
    // Curadoria soberana: `manual_override === true` JAMAIS sofre mutação automática ou sobrescrita por IA
    if (manualOverride) {
      manualPreserved += 1;
      const preservedHealth = evaluateCatalogSkuHealth(doc, activeTaxonomyByKey, now);
      if (preservedHealth.catalog_status === 'ready') {
        readyCount += 1;
      } else {
        pendingCount += 1;
      }
      if (preservedHealth.eligible_for_ean_lookup) {
        eligibleEanCount += 1;
      }
      continue;
    }

    const aiHit = aiResults.get(doc.id);
    const patch: Record<string, unknown> = {};

    // 1. Nome limpo (`clean_display_name`) + limpeza de sufixos `(kg)`/`(L)`/`(un)`
    let finalCleanName = entry.cleanedCleanName;
    if (entry.suffixCleanedOnClean) {
      suffixesCleaned += 1;
    }
    if (entry.suffixCleanedOnDisplay) {
      if (!entry.suffixCleanedOnClean) suffixesCleaned += 1;
      patch.display_name = entry.cleanedDisplayName;
    }

    if (entry.needsAiName && aiHit?.clean_display_name) {
      finalCleanName = aiHit.clean_display_name;
      aiNamesGenerated += 1;
    } else if (!finalCleanName && readString(doc, ['commercial_name'])) {
      const sanitizedCommercial = sanitizeCleanDisplayName(readString(doc, ['commercial_name']), {
        ean: extractValidGtinFromCatalogDoc(doc),
      });
      if (sanitizedCommercial && !needsCleanDisplayNameGeneration({ clean_display_name: sanitizedCommercial })) {
        finalCleanName = sanitizedCommercial;
      }
    }

    const existingCleanRaw = typeof doc.clean_display_name === 'string' ? doc.clean_display_name : '';
    if (finalCleanName && finalCleanName !== existingCleanRaw) {
      patch.clean_display_name = finalCleanName;
    }

    // 2. Marca normalizada (`brand` / `marca`) — limpa placeholders e aplica marca real extraída por IA
    let finalBrand = entry.normalizedBrand;
    if (entry.brandHadPlaceholder) {
      brandsCleaned += 1;
    }
    if (finalBrand === null && !entry.weighable && aiHit?.brand) {
      finalBrand = normalizeBrand(aiHit.brand, {
        productTitle: finalCleanName || readString(doc, ['commercial_name', 'descricao_original', 'descricao']),
      });
      if (finalBrand) {
        brandsExtracted += 1;
      }
    }

    const currentBrandVal = doc.brand === undefined ? undefined : doc.brand;
    const currentMarcaVal = doc.marca === undefined ? undefined : doc.marca;
    if (finalBrand === null) {
      if (currentBrandVal !== null && currentBrandVal !== undefined) {
        patch.brand = null;
      }
      if (currentMarcaVal !== null && currentMarcaVal !== undefined) {
        patch.marca = null;
      }
    } else {
      if (currentBrandVal !== finalBrand) {
        patch.brand = finalBrand;
      }
      if (currentMarcaVal !== finalBrand) {
        patch.marca = finalBrand;
      }
    }

    if (entry.needsAiBrand && aiHit) {
      patch.brand_ai_checked = true;
    }

    // 3. Correção automática de `PER_WEIGHT` indevido em embalados (GTIN GS1 válido ou unidade `UN`, sem `manual_override`)
    const misclassifiedPerWeight = detectMisclassifiedPerWeightSku(doc, taxNode);
    if (misclassifiedPerWeight.misclassified) {
      patch.price_basis = misclassifiedPerWeight.corrected_price_basis;
      patch.unidade_efetiva = misclassifiedPerWeight.corrected_unit;
      perWeightFixed += 1;
      if (misclassifiedPerWeight.unlock_enrichment) {
        enrichmentUnlocked += 1;
      }
    }

    // 4. Avaliação conceitual de saúde (`catalog_status`) e elegibilidade de EAN
    const projectedDoc: Record<string, unknown> = {
      ...doc,
      ...patch,
      clean_display_name: finalCleanName || doc.clean_display_name,
      brand: finalBrand,
      marca: finalBrand,
    };

    const health = evaluateCatalogSkuHealth(projectedDoc, activeTaxonomyByKey, now);

    // Preenche unidade_efetiva / price_basis coerentes quando ausentes (ou já corrigidos acima)
    if (!readString(doc, ['unidade_efetiva']) && !patch.unidade_efetiva) {
      patch.unidade_efetiva = health.resolved_unit;
    }
    if (!readString(doc, ['price_basis']) && !patch.price_basis) {
      patch.price_basis = health.resolved_price_basis;
    }

    // Marca itens pesáveis/granel sem EAN como `ean_lookup_status: 'not_applicable'`
    // e desbloqueia itens embalados (GTIN válido ou UN) que estavam travados como `not_applicable`
    const currentEanLookupStatus = readString(doc, ['ean_lookup_status']).toLowerCase();
    const hasValidGtin = extractValidGtinFromCatalogDoc(projectedDoc) !== null;
    if (health.is_weighable_or_bulk && !hasValidGtin) {
      if (currentEanLookupStatus !== 'not_applicable') {
        patch.ean_lookup_status = 'not_applicable';
        weighableMarkedNa += 1;
      }
    } else if (hasValidGtin) {
      if (currentEanLookupStatus !== 'found') {
        patch.ean_lookup_status = 'found';
      }
      const missingImageOrCommercial =
        !readString(projectedDoc, ['image_url', 'foto_url', 'thumbnail']) ||
        !readString(projectedDoc, ['commercial_name']);
      if (misclassifiedPerWeight.misclassified && missingImageOrCommercial) {
        unlockedGtinCatalogIds.push(doc.id);
      }
    } else if (currentEanLookupStatus === 'not_applicable') {
      patch.ean_lookup_status = 'pending';
    }

    const statusSync = normalizeCatalogCurationStatusFields(doc, health.catalog_status);
    if (statusSync.changed) {
      Object.assign(patch, statusSync.patch);
    }
    if (Boolean(doc.excluded_from_supermarket) !== health.excluded_from_supermarket) {
      patch.excluded_from_supermarket = health.excluded_from_supermarket;
    }
    if (Boolean(doc.is_bundle) !== health.is_bundle) {
      patch.is_bundle = health.is_bundle;
    }
    if (health.catalog_status === 'out_of_scope') {
      if (doc.needs_review !== false) patch.needs_review = false;
      if (doc.needs_curation !== false) patch.needs_curation = false;
    } else if (health.catalog_status === 'pending' && !isStableDeterministicCatalogSku(doc)) {
      if (doc.needs_review !== true) patch.needs_review = true;
      if (doc.needs_curation !== true) patch.needs_curation = true;
    }

    if (health.catalog_status === 'ready') {
      readyCount += 1;
    } else {
      pendingCount += 1;
    }
    if (health.eligible_for_ean_lookup) {
      eligibleEanCount += 1;
    }

    if (Object.keys(patch).length > 0) {
      patch.updated_at = nowIso;
      updates.push({ id: doc.id, patch });
    }
  }

  if (!dryRun && updates.length > 0) {
    await maintenanceStore.batchPatchCatalogDocs(updates);
  }

  // Quando solicitado (ou quando houver SKUs com GTIN válido recém-desbloqueados de PER_WEIGHT),
  // aciona automaticamente a busca de foto e detalhes comerciais nas 4 redes pelo GTIN.
  if (
    !dryRun &&
    unlockedGtinCatalogIds.length > 0 &&
    (options?.enrichUnlockedGtins === true || Boolean(deps?.catalogCommercialDeps))
  ) {
    await enrichCatalogMissingEanBatch(
      {
        catalogIds: unlockedGtinCatalogIds,
        onlyWithValidGtin: true,
        limit: Math.min(50, unlockedGtinCatalogIds.length),
        force: false,
      },
      {
        ...(deps?.catalogCommercialDeps ?? {}),
        store: deps?.catalogCommercialDeps?.store ?? catalogCommercialStore,
        nowFn,
      },
    ).catch(() => null);
  }

  return {
    ok: true,
    dry_run: dryRun,
    duration_ms: Math.max(0, Date.now() - startedAt),
    total_scanned: docs.length,
    updated_count: updates.length,
    suffixes_cleaned: suffixesCleaned,
    brands_cleaned: brandsCleaned,
    ai_names_generated: aiNamesGenerated,
    brands_extracted: brandsExtracted,
    weighable_marked_na: weighableMarkedNa,
    per_weight_fixed: perWeightFixed,
    enrichment_unlocked: enrichmentUnlocked,
    ready_count: readyCount,
    pending_count: pendingCount,
    eligible_ean_count: eligibleEanCount,
    manual_preserved: manualPreserved,
    executed_at: nowIso,
  };
}

export interface PurgeExpiredPipelineRunsResult {
  collection: typeof PIPELINE_RUNS_COLLECTION;
  ttl_days: number;
  scanned: number;
  expired_detected: number;
  deleted: number;
  dry_run: boolean;
  cutoff_iso: string;
}

export function isPipelineRunExpired(
  data: Record<string, unknown>,
  nowMs: number,
  ttlDays: number = PIPELINE_RUN_TTL_DAYS,
): boolean {
  if (typeof data.expires_at === 'string' && data.expires_at.trim().length > 0) {
    const expMs = Date.parse(data.expires_at);
    if (Number.isFinite(expMs)) return expMs <= nowMs;
  }
  const refRaw =
    typeof data.finished_at === 'string' && data.finished_at.trim().length > 0
      ? data.finished_at
      : typeof data.started_at === 'string'
        ? data.started_at
        : '';
  const refMs = Date.parse(refRaw);
  if (!Number.isFinite(refMs)) return false;
  const cutoffMs = nowMs - Math.max(1, Math.trunc(ttlDays)) * 24 * 60 * 60 * 1000;
  return refMs < cutoffMs;
}

/**
 * Executa a política unificada de retenção/TTL:
 * - `usage_batches`: 30 dias
 * - `pipeline_runs`: 90 dias
 */
export async function purgeExpiredTelemetryAndPipelineRuns(options?: {
  db?: Firestore;
  nowFn?: () => Date;
  dryRun?: boolean;
  usageTtlDays?: number;
  pipelineRunTtlDays?: number;
  maxDeletesPerCollection?: number;
}): Promise<{
  usage_batches: PurgeExpiredUsageBatchesResult;
  pipeline_runs: PurgeExpiredPipelineRunsResult;
}> {
  const db = options?.db ?? getDb();
  const nowFn = options?.nowFn ?? (() => new Date());
  const nowMs = nowFn().getTime();
  const dryRun = options?.dryRun === true;
  const pipelineTtlDays = Math.max(1, Math.trunc(options?.pipelineRunTtlDays ?? PIPELINE_RUN_TTL_DAYS));
  const maxDeletes = Math.max(1, Math.min(500, Math.trunc(options?.maxDeletesPerCollection ?? 400)));
  const cutoffIso = new Date(nowMs - pipelineTtlDays * 24 * 60 * 60 * 1000).toISOString();

  const usageRes = await purgeExpiredUsageBatches({
    db,
    nowFn,
    ttlDays: options?.usageTtlDays ?? USAGE_BATCH_TTL_DAYS,
    maxDeletes,
    dryRun,
  });

  const runsSnap = await db.collection(PIPELINE_RUNS_COLLECTION).limit(800).get();
  const expiredRunRefs: FirebaseFirestore.DocumentReference[] = [];
  for (const doc of runsSnap.docs) {
    const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
    if (isPipelineRunExpired(data, nowMs, pipelineTtlDays)) {
      expiredRunRefs.push(doc.ref);
      if (expiredRunRefs.length >= maxDeletes) break;
    }
  }

  if (!dryRun && expiredRunRefs.length > 0) {
    const batch = db.batch();
    for (const ref of expiredRunRefs) {
      batch.delete(ref);
    }
    await batch.commit();
  }

  return {
    usage_batches: usageRes,
    pipeline_runs: {
      collection: PIPELINE_RUNS_COLLECTION,
      ttl_days: pipelineTtlDays,
      scanned: runsSnap.size,
      expired_detected: expiredRunRefs.length,
      deleted: dryRun ? 0 : expiredRunRefs.length,
      dry_run: dryRun,
      cutoff_iso: cutoffIso,
    },
  };
}


