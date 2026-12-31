import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  enrichCatalogMissingEanBatch,
  type CatalogCommercialBatchSummary,
  type CatalogCommercialEnricherDeps,
  type IssuerNetworkSlug,
} from './catalogCommercialEnricher.ts';
import {
  deduplicateGlobalCatalogSkus,
  isWeighableCatalogDoc,
  type DeduplicateCatalogDeps,
  type DeduplicateCatalogResult,
} from './catalogDeduplicationService.ts';
import {
  propagateCatalogChangesToUsers,
  type CatalogPropagationStore,
  type CatalogPropagationSummary,
} from './catalogPropagationService.ts';
import type {
  AutoEnrichCanonicalNodesDeps,
  CanonicalNodeSeed,
} from './taxonomyCommercialEnricher.ts';
import {
  executeRecalculateUser,
  FirestoreRecalculateUserStore,
  type RecalculateUserStore,
  type RecalculateUserSummary,
} from '../functions/recalculateUser.ts';
import {
  runSemanticFallbackForCatalogSkus,
  type SemanticFallbackDeps,
  type SemanticFallbackSummary,
} from './catalogSemanticFallbackService.ts';
import {
  syncClosedShoppingSessionsFeedback,
  type ShoppingSessionsFeedbackStore,
  type SyncShoppingSessionsSummary,
} from './shoppingSessionsFeedbackService.ts';

import {
  DEFAULT_PARETO_MAX_SLICES_PER_BATCH,
  DEFAULT_PARETO_TARGET_PER_NETWORK,
  runParetoWarmupBatch,
  type ParetoWarmupDeps,
  type ParetoWarmupRunStatus,
  type RunParetoWarmupBatchOptions,
  type RunParetoWarmupBatchResult,
} from './paretoCatalogWarmupService.ts';
import type { KnownNetworkSlug } from './storeCategoryTreeService.ts';
import {
  DEFAULT_MAX_EDGES_PER_SOURCE,
  type ProductSimilarityGraphStore,
  type RebuildSimilarityGraphOptions,
  type RebuildSimilarityGraphResult,
} from './productSimilarityGraphService.ts';

export const PIPELINE_JOBS_COLLECTION = 'pipeline_jobs';
export const CATALOG_ONLY_QUEUE_UID = '__catalog_only__';
export const PARETO_WARMUP_QUEUE_UID = '__pareto_warmup__';
export const PARETO_WARMUP_JOB_ID = 'pareto_warmup__batch';
export const SIMILARITY_GRAPH_QUEUE_UID = '__similarity_graph__';
export const SIMILARITY_GRAPH_JOB_ID = 'similarity_graph__rebuild';
export const DEFAULT_ZERO_TOUCH_DEBOUNCE_MS = 10_000;
export const DEFAULT_CURATION_DEBOUNCE_MS = 2_000;
export const DEFAULT_ZERO_TOUCH_LEASE_MS = 180_000;
export const DEFAULT_ZERO_TOUCH_MAX_ATTEMPTS = 5;
export const NFCE_RETRY_BACKOFF_SCHEDULE_MS = [
  5 * 60_000, // Tentativa 1: +5 min
  15 * 60_000, // Tentativa 2: +15 min
  60 * 60_000, // Tentativa 3: +60 min
] as const;
export const DEFAULT_NFCE_RETRY_MAX_ATTEMPTS = NFCE_RETRY_BACKOFF_SCHEDULE_MS.length;

export type ZeroTouchJobStatus = 'pending' | 'processing' | 'completed' | 'failed';
export type ZeroTouchJobType =
  | 'user_recalc'
  | 'nfce_retry'
  | 'pareto_catalog_warmup'
  | 'similarity_graph_rebuild';
export type ZeroTouchTriggerSource =
  | 'ingest_purchase'
  | 'curation_approve'
  | 'daily_pipeline'
  | 'manual_trigger'
  | 'user_signal'
  | 'nfce_pending_retry'
  | 'pareto_warmup'
  | 'similarity_graph';

export interface ParetoWarmupJobPayload {
  target_per_network: number;
  max_slices: number;
  networks: string[];
  reset: boolean;
  requested_by: string | null;
}

export interface SimilarityGraphJobPayload {
  product_type_key: string | null;
  max_edges_per_source: number;
  requested_by: string | null;
}

export interface EnqueueSimilarityGraphJobInput {
  productTypeKey?: string | null;
  maxEdgesPerSource?: number;
  requestedBy?: string | null;
}

export interface EnqueueParetoWarmupJobInput {
  targetPerNetwork?: number;
  maxSlices?: number;
  networks?: ReadonlyArray<string>;
  reset?: boolean;
  requestedBy?: string | null;
}

export interface NfceRetryJobPayload {
  purchase_id: string;
  access_key: string | null;
  url_nfce: string | null;
  attempt: number;
  max_attempts: number;
  backoff_schedule_ms: number[];
  last_attempt_at: string | null;
  last_reason: string | null;
}

export interface NfceRetryAttemptResult {
  outcome: 'recovered' | 'already_completed' | 'retry_needed';
  items_count: number;
  recalculate_executed?: boolean;
  recalculate_expanded_written?: number;
  recalculate_metrics_written?: number;
  reason?: string | null;
}

export interface ZeroTouchExecutionSummary {
  canonical_nodes_enriched: number;
  commercial_items_processed: number;
  eans_recovered: number;
  commercial_enriched: number;
  dedup_merged_count: number;
  dedup_updated_user_expanded_refs: number;
  semantic_fallback_updated?: number;
  semantic_fallback_reclassified?: number;
  semantic_fallback_clean_names?: number;
  propagation_users_synced: number;
  propagation_items_updated: number;
  sessions_feedback_processed?: number;
  recalculate_executed: boolean;
  recalculate_expanded_written: number;
  recalculate_metrics_written: number;
  extra_uids_enqueued: string[];
  nfce_retry_outcome?: 'recovered' | 'already_completed' | 'rescheduled' | 'exhausted';
  nfce_retry_purchase_id?: string;
  nfce_retry_attempt?: number;
  nfce_retry_items_count?: number;
  nfce_next_retry_at?: string | null;
  pareto_status?: ParetoWarmupRunStatus;
  pareto_slices_executed?: number;
  pareto_skus_collected?: number;
  pareto_new_eans_added?: number;
  pareto_offers_cached?: number;
  pareto_classified_by_ai?: number;
  pareto_has_more?: boolean;
  pareto_stopped_reason?: RunParetoWarmupBatchResult['stopped_reason'];
  similarity_graph_nodes?: number;
  similarity_graph_edges?: number;
  similarity_graph_sources?: number;
  finished_at: string;
}

export interface ZeroTouchJobRecord {
  id: string;
  uid: string;
  job_type?: ZeroTouchJobType;
  status: ZeroTouchJobStatus;
  trigger_sources: ZeroTouchTriggerSource[];
  dirty_catalog_ids: string[];
  issuer_network: IssuerNetworkSlug | null;
  cprod_by_catalog_id: Record<string, string>;
  canonical_node_seeds: CanonicalNodeSeed[];
  needs_commercial_enrich: boolean;
  needs_deduplication: boolean;
  needs_propagation: boolean;
  needs_session_feedback?: boolean;
  needs_recalculate: boolean;
  nfce_retry?: NfceRetryJobPayload | null;
  pareto_warmup?: ParetoWarmupJobPayload | null;
  similarity_graph?: SimilarityGraphJobPayload | null;
  batch_receipt_count: number;
  requeue_requested: boolean;
  scheduled_after: string;
  lease_until: string | null;
  attempts: number;
  last_error: string | null;
  last_result_summary: ZeroTouchExecutionSummary | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface EnqueueZeroTouchJobInput {
  uid: string;
  triggerSource: ZeroTouchTriggerSource;
  dirtyCatalogIds?: ReadonlyArray<string>;
  issuerNetwork?: IssuerNetworkSlug | null;
  cProdByCatalogId?: ReadonlyMap<string, string> | Record<string, string>;
  canonicalNodeSeeds?: ReadonlyArray<CanonicalNodeSeed>;
  needsCommercialEnrich?: boolean;
  needsDeduplication?: boolean;
  needsPropagation?: boolean;
  needsSessionFeedback?: boolean;
  needsRecalculate?: boolean;
  debounceMs?: number;
}

export interface EnqueueNfceRetryJobInput {
  uid: string;
  purchaseId: string;
  accessKey?: string | null;
  urlNfce?: string | null;
  attempt?: number;
  maxAttempts?: number;
  backoffScheduleMs?: ReadonlyArray<number>;
  lastReason?: string | null;
  preserveExistingSchedule?: boolean;
}

export interface ZeroTouchQueueStore {
  enqueueOrCoalesceJob(
    input: EnqueueZeroTouchJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord>;
  enqueueNfceRetryJob?(
    input: EnqueueNfceRetryJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord>;
  enqueueParetoWarmupJob?(
    input?: EnqueueParetoWarmupJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord>;
  enqueueSimilarityGraphRebuildJob?(
    input?: EnqueueSimilarityGraphJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord>;
  rescheduleNfceRetryJob?(
    jobId: string,
    params: {
      nextAttempt: number;
      nextScheduledAfterIso: string;
      reason: string;
      summary: ZeroTouchExecutionSummary;
      now: Date;
    },
  ): Promise<ZeroTouchJobRecord | null>;
  claimDueJobs(options: {
    limit: number;
    now: Date;
    force?: boolean;
    forceNfceRetry?: boolean;
    includeNfceRetries?: boolean;
    uid?: string;
    leaseMs: number;
  }): Promise<ZeroTouchJobRecord[]>;
  completeJob(
    jobId: string,
    summary: ZeroTouchExecutionSummary,
    now: Date,
  ): Promise<ZeroTouchJobRecord | null>;
  failJob(
    jobId: string,
    errorMessage: string,
    now: Date,
    maxAttempts?: number,
  ): Promise<ZeroTouchJobRecord | null>;
  listJobs(limit?: number): Promise<ZeroTouchJobRecord[]>;
}

export interface ZeroTouchRunnerDeps {
  queueStore?: ZeroTouchQueueStore;
  nowFn?: () => Date;
  taxonomyAutoEnrichDeps?: AutoEnrichCanonicalNodesDeps;
  autoEnrichCanonicalNodes?: (
    seeds: ReadonlyArray<CanonicalNodeSeed>,
  ) => Promise<{ enriched?: number } | null>;
  catalogCommercialEnricherDeps?: CatalogCommercialEnricherDeps;
  enrichCommercialBatch?: (params: {
    catalogIds: ReadonlyArray<string>;
    issuerNetworkByCatalogId?: ReadonlyMap<string, IssuerNetworkSlug>;
    cProdByCatalogId?: ReadonlyMap<string, string>;
    limit: number;
    force: boolean;
  }) => Promise<CatalogCommercialBatchSummary | null>;
  deduplicationDeps?: DeduplicateCatalogDeps;
  deduplicateTargeted?: (params: {
    dryRun: boolean;
    targetCatalogIds?: ReadonlyArray<string>;
    targetUids?: ReadonlyArray<string>;
  }) => Promise<DeduplicateCatalogResult>;
  semanticFallbackDeps?: SemanticFallbackDeps;
  runSemanticFallback?: (params: {
    catalogIds: ReadonlyArray<string>;
    maxItems?: number;
  }) => Promise<SemanticFallbackSummary | null>;
  propagationStore?: CatalogPropagationStore;
  propagateToUsers?: (params: {
    catalogIds: ReadonlyArray<string>;
    uids?: ReadonlyArray<string>;
    dryRun: boolean;
    referenceDate: string;
  }) => Promise<CatalogPropagationSummary>;
  recalculateStore?: RecalculateUserStore;
  recalculateUser?: (params: {
    uid: string;
    reference_date: string;
  }) => Promise<RecalculateUserSummary>;
  sessionsFeedbackStore?: ShoppingSessionsFeedbackStore;
  syncSessionsFeedback?: (params: {
    uid: string;
    limit?: number;
  }) => Promise<SyncShoppingSessionsSummary | null>;
  retryPendingNfcePurchase?: (params: {
    uid: string;
    purchaseId: string;
    accessKey: string | null;
    urlNfce: string | null;
    attempt: number;
    maxAttempts: number;
    now: Date;
    queueStore: ZeroTouchQueueStore;
  }) => Promise<NfceRetryAttemptResult>;
  updatePurchaseRetryMetadata?: (
    uid: string,
    purchaseId: string,
    patch: Record<string, unknown>,
  ) => Promise<void>;
  paretoWarmupDeps?: ParetoWarmupDeps;
  runParetoWarmup?: (
    options: RunParetoWarmupBatchOptions,
  ) => Promise<RunParetoWarmupBatchResult>;
  similarityGraphStore?: ProductSimilarityGraphStore;
  runSimilarityGraphRebuild?: (
    options: RebuildSimilarityGraphOptions,
  ) => Promise<RebuildSimilarityGraphResult>;
}

export interface DrainZeroTouchQueueResult {
  ok: true;
  claimed_count: number;
  completed_count: number;
  rescheduled_count?: number;
  failed_count: number;
  jobs: Array<{
    job_id: string;
    uid: string;
    job_type?: ZeroTouchJobType;
    status: 'completed' | 'rescheduled' | 'failed';
    batch_receipt_count: number;
    dirty_catalog_ids_count: number;
    summary: ZeroTouchExecutionSummary | null;
    error: string | null;
  }>;
}

export function buildZeroTouchJobId(uid: string): string {
  return `recalc_${sanitizeFirestoreDocId(uid.trim() || CATALOG_ONLY_QUEUE_UID)}`;
}

export function buildNfceRetryJobId(uid: string, purchaseId: string): string {
  return `nfce_retry_${sanitizeFirestoreDocId(uid.trim())}_${sanitizeFirestoreDocId(purchaseId.trim())}`;
}

export function computeNfceRetryBackoffMs(
  attempt: number,
  schedule: ReadonlyArray<number> = NFCE_RETRY_BACKOFF_SCHEDULE_MS,
): number {
  const effectiveSchedule =
    schedule.length > 0 ? schedule : NFCE_RETRY_BACKOFF_SCHEDULE_MS;
  const idx = Math.max(0, Math.min(effectiveSchedule.length - 1, Math.trunc(attempt) - 1));
  const raw = effectiveSchedule[idx] ?? NFCE_RETRY_BACKOFF_SCHEDULE_MS[0];
  return Math.max(1_000, Math.trunc(raw));
}

function mergeUniqueStrings(
  existing: ReadonlyArray<string> | undefined,
  incoming: ReadonlyArray<string> | undefined,
): string[] {
  const set = new Set<string>();
  for (const v of existing ?? []) {
    if (typeof v === 'string' && v.trim().length > 0) set.add(v.trim());
  }
  for (const v of incoming ?? []) {
    if (typeof v === 'string' && v.trim().length > 0) set.add(v.trim());
  }
  return Array.from(set);
}

function mergeCanonicalSeeds(
  existing: ReadonlyArray<CanonicalNodeSeed> | undefined,
  incoming: ReadonlyArray<CanonicalNodeSeed> | undefined,
): CanonicalNodeSeed[] {
  const byKey = new Map<string, CanonicalNodeSeed>();
  for (const seed of existing ?? []) {
    if (seed?.product_type_key) {
      byKey.set(seed.product_type_key.trim().toLowerCase(), seed);
    }
  }
  for (const seed of incoming ?? []) {
    if (seed?.product_type_key) {
      byKey.set(seed.product_type_key.trim().toLowerCase(), seed);
    }
  }
  return Array.from(byKey.values());
}

function normalizeCProdRecord(
  input?: ReadonlyMap<string, string> | Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (input instanceof Map) {
    for (const [k, v] of input.entries()) {
      if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
        out[k.trim()] = v.trim();
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(input)) {
    if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
      out[k.trim()] = v.trim();
    }
  }
  return out;
}

function mergeJobState(
  existing: ZeroTouchJobRecord | null,
  input: EnqueueZeroTouchJobInput,
  now: Date,
): ZeroTouchJobRecord {
  const uid = input.uid.trim() || CATALOG_ONLY_QUEUE_UID;
  const id = buildZeroTouchJobId(uid);
  const nowIso = now.toISOString();
  const debounceMs = Math.max(
    0,
    Math.min(120_000, Math.trunc(input.debounceMs ?? DEFAULT_ZERO_TOUCH_DEBOUNCE_MS)),
  );
  const scheduledAfterIso = new Date(now.getTime() + debounceMs).toISOString();
  const incomingCProd = normalizeCProdRecord(input.cProdByCatalogId);
  const isCatalogOnly = uid === CATALOG_ONLY_QUEUE_UID;

  const isActivePending = existing !== null && existing.status === 'pending';
  const isCurrentlyProcessing = existing !== null && existing.status === 'processing';

  const baseCatalogIds =
    isActivePending || isCurrentlyProcessing ? existing.dirty_catalog_ids : [];
  const baseCProd =
    isActivePending || isCurrentlyProcessing ? existing.cprod_by_catalog_id : {};
  const baseSeeds =
    isActivePending || isCurrentlyProcessing ? existing.canonical_node_seeds : [];
  const baseSources =
    isActivePending || isCurrentlyProcessing ? existing.trigger_sources : [];

  const mergedTriggerSources = Array.from(
    new Set<ZeroTouchTriggerSource>([...baseSources, input.triggerSource]),
  );

  const mergedCatalogIds = mergeUniqueStrings(baseCatalogIds, input.dirtyCatalogIds);
  const mergedSeeds = mergeCanonicalSeeds(baseSeeds, input.canonicalNodeSeeds);
  const mergedCProd: Record<string, string> = { ...baseCProd, ...incomingCProd };

  const needsCommercialEnrich =
    (isActivePending || isCurrentlyProcessing ? existing.needs_commercial_enrich : false) ||
    (input.needsCommercialEnrich ?? mergedCatalogIds.length > 0);
  const needsDeduplication =
    (isActivePending || isCurrentlyProcessing ? existing.needs_deduplication : false) ||
    (input.needsDeduplication ?? mergedCatalogIds.length > 0);
  const needsPropagation =
    (isActivePending || isCurrentlyProcessing ? existing.needs_propagation : false) ||
    (input.needsPropagation ?? (!isCatalogOnly && mergedCatalogIds.length > 0));
  const needsSessionFeedback =
    !isCatalogOnly &&
    ((isActivePending || isCurrentlyProcessing ? existing.needs_session_feedback === true : false) ||
      input.needsSessionFeedback === true);
  const needsRecalculate =
    !isCatalogOnly &&
    ((isActivePending || isCurrentlyProcessing ? existing.needs_recalculate : false) ||
      (input.needsRecalculate ?? true));

  return {
    id,
    uid,
    job_type: 'user_recalc',
    status: isCurrentlyProcessing ? 'processing' : 'pending',
    trigger_sources: mergedTriggerSources,
    dirty_catalog_ids: mergedCatalogIds,
    issuer_network: input.issuerNetwork ?? existing?.issuer_network ?? null,
    cprod_by_catalog_id: mergedCProd,
    canonical_node_seeds: mergedSeeds,
    needs_commercial_enrich: needsCommercialEnrich,
    needs_deduplication: needsDeduplication,
    needs_propagation: needsPropagation,
    needs_session_feedback: needsSessionFeedback,
    needs_recalculate: needsRecalculate,
    nfce_retry: null,
    batch_receipt_count:
      (isActivePending || isCurrentlyProcessing ? existing.batch_receipt_count : 0) + 1,
    requeue_requested: isCurrentlyProcessing ? true : false,
    scheduled_after: scheduledAfterIso,
    lease_until: isCurrentlyProcessing ? existing.lease_until : null,
    attempts: isCurrentlyProcessing ? existing.attempts : 0,
    last_error: isCurrentlyProcessing ? existing.last_error : null,
    last_result_summary: existing?.last_result_summary ?? null,
    created_at: existing?.created_at ?? nowIso,
    updated_at: nowIso,
    completed_at: isCurrentlyProcessing ? existing.completed_at : null,
  };
}

function mergeNfceRetryJobState(
  existing: ZeroTouchJobRecord | null,
  input: EnqueueNfceRetryJobInput,
  now: Date,
): ZeroTouchJobRecord {
  const uid = input.uid.trim();
  const purchaseId = input.purchaseId.trim();
  const id = buildNfceRetryJobId(uid, purchaseId);
  const nowIso = now.toISOString();
  const schedule =
    input.backoffScheduleMs && input.backoffScheduleMs.length > 0
      ? input.backoffScheduleMs.map((ms) => Math.max(1_000, Math.trunc(ms)))
      : [...NFCE_RETRY_BACKOFF_SCHEDULE_MS];
  const maxAttempts = Math.max(
    1,
    Math.min(10, Math.trunc(input.maxAttempts ?? schedule.length)),
  );
  const isActive =
    existing !== null &&
    (existing.status === 'pending' || existing.status === 'processing');

  // Idempotente: se já há retry pendente/em execução para esta nota, preserva agenda e tentativa
  if (isActive && input.preserveExistingSchedule !== false) {
    const existingPayload = existing.nfce_retry;
    return {
      ...existing,
      job_type: 'nfce_retry',
      nfce_retry: {
        purchase_id: purchaseId,
        access_key: input.accessKey ?? existingPayload?.access_key ?? null,
        url_nfce: input.urlNfce ?? existingPayload?.url_nfce ?? null,
        attempt: existingPayload?.attempt ?? Math.max(1, input.attempt ?? 1),
        max_attempts: existingPayload?.max_attempts ?? maxAttempts,
        backoff_schedule_ms: existingPayload?.backoff_schedule_ms ?? schedule,
        last_attempt_at: existingPayload?.last_attempt_at ?? null,
        last_reason: input.lastReason ?? existingPayload?.last_reason ?? null,
      },
      updated_at: nowIso,
    };
  }

  const attempt = Math.max(1, Math.min(maxAttempts, Math.trunc(input.attempt ?? 1)));
  const delayMs = computeNfceRetryBackoffMs(attempt, schedule);
  const scheduledAfterIso = new Date(now.getTime() + delayMs).toISOString();

  return {
    id,
    uid,
    job_type: 'nfce_retry',
    status: 'pending',
    trigger_sources: ['nfce_pending_retry'],
    dirty_catalog_ids: [],
    issuer_network: null,
    cprod_by_catalog_id: {},
    canonical_node_seeds: [],
    needs_commercial_enrich: false,
    needs_deduplication: false,
    needs_propagation: false,
    needs_session_feedback: false,
    needs_recalculate: true,
    nfce_retry: {
      purchase_id: purchaseId,
      access_key: input.accessKey?.trim() || null,
      url_nfce: input.urlNfce?.trim() || null,
      attempt,
      max_attempts: maxAttempts,
      backoff_schedule_ms: schedule,
      last_attempt_at: existing?.nfce_retry?.last_attempt_at ?? null,
      last_reason: input.lastReason ?? null,
    },
    batch_receipt_count: 1,
    requeue_requested: false,
    scheduled_after: scheduledAfterIso,
    lease_until: null,
    attempts: attempt - 1,
    last_error: null,
    last_result_summary: existing?.last_result_summary ?? null,
    created_at: existing?.created_at ?? nowIso,
    updated_at: nowIso,
    completed_at: null,
  };
}

function mergeParetoWarmupJobState(
  existing: ZeroTouchJobRecord | null,
  input: EnqueueParetoWarmupJobInput | undefined,
  now: Date,
): ZeroTouchJobRecord {
  const nowIso = now.toISOString();
  const isCurrentlyProcessing = existing?.status === 'processing';
  const payload: ParetoWarmupJobPayload = {
    target_per_network:
      typeof input?.targetPerNetwork === 'number' && Number.isFinite(input.targetPerNetwork)
        ? Math.trunc(input.targetPerNetwork)
        : existing?.pareto_warmup?.target_per_network ?? DEFAULT_PARETO_TARGET_PER_NETWORK,
    max_slices:
      typeof input?.maxSlices === 'number' && Number.isFinite(input.maxSlices)
        ? Math.trunc(input.maxSlices)
        : existing?.pareto_warmup?.max_slices ?? DEFAULT_PARETO_MAX_SLICES_PER_BATCH,
    networks:
      input?.networks && input.networks.length > 0
        ? [...input.networks]
        : existing?.pareto_warmup?.networks ?? [],
    reset: input?.reset === true,
    requested_by: input?.requestedBy?.trim() || existing?.pareto_warmup?.requested_by || null,
  };

  return {
    id: PARETO_WARMUP_JOB_ID,
    uid: PARETO_WARMUP_QUEUE_UID,
    job_type: 'pareto_catalog_warmup',
    status: isCurrentlyProcessing ? 'processing' : 'pending',
    trigger_sources: ['pareto_warmup'],
    dirty_catalog_ids: [],
    issuer_network: null,
    cprod_by_catalog_id: {},
    canonical_node_seeds: [],
    needs_commercial_enrich: false,
    needs_deduplication: false,
    needs_propagation: false,
    needs_session_feedback: false,
    needs_recalculate: false,
    nfce_retry: null,
    pareto_warmup: payload,
    batch_receipt_count: (isCurrentlyProcessing ? existing.batch_receipt_count : 0) + 1,
    requeue_requested: isCurrentlyProcessing ? true : false,
    scheduled_after: nowIso,
    lease_until: isCurrentlyProcessing ? existing.lease_until : null,
    attempts: isCurrentlyProcessing ? existing.attempts : 0,
    last_error: isCurrentlyProcessing ? existing.last_error : null,
    last_result_summary: existing?.last_result_summary ?? null,
    created_at: existing?.created_at ?? nowIso,
    updated_at: nowIso,
    completed_at: isCurrentlyProcessing ? existing.completed_at : null,
  };
}

function mergeSimilarityGraphJobState(
  existing: ZeroTouchJobRecord | null,
  input: EnqueueSimilarityGraphJobInput | undefined,
  now: Date,
): ZeroTouchJobRecord {
  const nowIso = now.toISOString();
  const isCurrentlyProcessing = existing?.status === 'processing';
  const payload: SimilarityGraphJobPayload = {
    product_type_key:
      input?.productTypeKey !== undefined
        ? input.productTypeKey?.trim().toLowerCase() || null
        : existing?.similarity_graph?.product_type_key ?? null,
    max_edges_per_source:
      typeof input?.maxEdgesPerSource === 'number' && Number.isFinite(input.maxEdgesPerSource)
        ? Math.max(1, Math.min(20, Math.trunc(input.maxEdgesPerSource)))
        : existing?.similarity_graph?.max_edges_per_source ?? DEFAULT_MAX_EDGES_PER_SOURCE,
    requested_by: input?.requestedBy?.trim() || existing?.similarity_graph?.requested_by || null,
  };

  return {
    id: SIMILARITY_GRAPH_JOB_ID,
    uid: SIMILARITY_GRAPH_QUEUE_UID,
    job_type: 'similarity_graph_rebuild',
    status: isCurrentlyProcessing ? 'processing' : 'pending',
    trigger_sources: ['similarity_graph'],
    dirty_catalog_ids: [],
    issuer_network: null,
    cprod_by_catalog_id: {},
    canonical_node_seeds: [],
    needs_commercial_enrich: false,
    needs_deduplication: false,
    needs_propagation: false,
    needs_session_feedback: false,
    needs_recalculate: false,
    nfce_retry: null,
    pareto_warmup: null,
    similarity_graph: payload,
    batch_receipt_count: (isCurrentlyProcessing ? existing.batch_receipt_count : 0) + 1,
    requeue_requested: isCurrentlyProcessing ? true : false,
    scheduled_after: nowIso,
    lease_until: isCurrentlyProcessing ? existing.lease_until : null,
    attempts: isCurrentlyProcessing ? existing.attempts : 0,
    last_error: isCurrentlyProcessing ? existing.last_error : null,
    last_result_summary: existing?.last_result_summary ?? null,
    created_at: existing?.created_at ?? nowIso,
    updated_at: nowIso,
    completed_at: isCurrentlyProcessing ? existing.completed_at : null,
  };
}

function isJobPendingDueForClaim(
  job: ZeroTouchJobRecord,
  options: { nowMs: number; force?: boolean; forceNfceRetry?: boolean },
): boolean {
  if (job.status !== 'pending') return false;
  const isNfceRetry = job.job_type === 'nfce_retry';
  if (isNfceRetry) {
    if (options.forceNfceRetry === true) return true;
    const schedMs = Date.parse(job.scheduled_after);
    return Number.isNaN(schedMs) || schedMs <= options.nowMs;
  }
  if (options.force === true) return true;
  const schedMs = Date.parse(job.scheduled_after);
  return Number.isNaN(schedMs) || schedMs <= options.nowMs;
}

/**
 * Implementação em memória determinística da fila durável (ideal para testes unitários).
 */
export class InMemoryZeroTouchQueueStore implements ZeroTouchQueueStore {
  private readonly jobs = new Map<string, ZeroTouchJobRecord>();

  async enqueueOrCoalesceJob(
    input: EnqueueZeroTouchJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord> {
    const now = options?.now ?? new Date();
    const id = buildZeroTouchJobId(input.uid);
    const existing = this.jobs.get(id) ?? null;
    const next = mergeJobState(existing, input, now);
    this.jobs.set(id, structuredClone(next));
    return structuredClone(next);
  }

  async enqueueNfceRetryJob(
    input: EnqueueNfceRetryJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord> {
    const now = options?.now ?? new Date();
    const id = buildNfceRetryJobId(input.uid, input.purchaseId);
    const existing = this.jobs.get(id) ?? null;
    const next = mergeNfceRetryJobState(existing, input, now);
    this.jobs.set(id, structuredClone(next));
    return structuredClone(next);
  }

  async enqueueParetoWarmupJob(
    input?: EnqueueParetoWarmupJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord> {
    const now = options?.now ?? new Date();
    const existing = this.jobs.get(PARETO_WARMUP_JOB_ID) ?? null;
    const next = mergeParetoWarmupJobState(existing, input, now);
    this.jobs.set(PARETO_WARMUP_JOB_ID, structuredClone(next));
    return structuredClone(next);
  }

  async enqueueSimilarityGraphRebuildJob(
    input?: EnqueueSimilarityGraphJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord> {
    const now = options?.now ?? new Date();
    const existing = this.jobs.get(SIMILARITY_GRAPH_JOB_ID) ?? null;
    const next = mergeSimilarityGraphJobState(existing, input, now);
    this.jobs.set(SIMILARITY_GRAPH_JOB_ID, structuredClone(next));
    return structuredClone(next);
  }

  async rescheduleNfceRetryJob(
    jobId: string,
    params: {
      nextAttempt: number;
      nextScheduledAfterIso: string;
      reason: string;
      summary: ZeroTouchExecutionSummary;
      now: Date;
    },
  ): Promise<ZeroTouchJobRecord | null> {
    const current = this.jobs.get(jobId);
    if (!current || !current.nfce_retry) return null;
    const nowIso = params.now.toISOString();
    const next: ZeroTouchJobRecord = {
      ...current,
      status: 'pending',
      lease_until: null,
      requeue_requested: false,
      scheduled_after: params.nextScheduledAfterIso,
      attempts: Math.max(current.attempts + 1, params.nextAttempt - 1),
      last_error: params.reason.slice(0, 400),
      last_result_summary: params.summary,
      nfce_retry: {
        ...current.nfce_retry,
        attempt: params.nextAttempt,
        last_attempt_at: nowIso,
        last_reason: params.reason.slice(0, 400),
      },
      updated_at: nowIso,
    };
    this.jobs.set(jobId, structuredClone(next));
    return structuredClone(next);
  }

  async claimDueJobs(options: {
    limit: number;
    now: Date;
    force?: boolean;
    forceNfceRetry?: boolean;
    includeNfceRetries?: boolean;
    uid?: string;
    leaseMs: number;
  }): Promise<ZeroTouchJobRecord[]> {
    const nowMs = options.now.getTime();
    const nowIso = options.now.toISOString();
    const leaseUntilIso = new Date(nowMs + options.leaseMs).toISOString();
    const targetDirectId = options.uid
      ? options.uid === PARETO_WARMUP_QUEUE_UID
        ? PARETO_WARMUP_JOB_ID
        : options.uid === SIMILARITY_GRAPH_QUEUE_UID
          ? SIMILARITY_GRAPH_JOB_ID
          : buildZeroTouchJobId(options.uid)
      : null;

    const candidates = Array.from(this.jobs.values())
      .filter((job) => {
        if (options.uid) {
          if (job.uid !== options.uid) return false;
          if (options.includeNfceRetries !== true && job.id !== targetDirectId) {
            return false;
          }
        }
        if (
          isJobPendingDueForClaim(job, {
            nowMs,
            force: options.force,
            forceNfceRetry: options.forceNfceRetry,
          })
        ) {
          return true;
        }
        if (job.status === 'processing' && job.lease_until) {
          const leaseMs = Date.parse(job.lease_until);
          return !Number.isNaN(leaseMs) && leaseMs <= nowMs;
        }
        return false;
      })
      .sort((a, b) => a.scheduled_after.localeCompare(b.scheduled_after))
      .slice(0, Math.max(1, options.limit));

    const claimed: ZeroTouchJobRecord[] = [];
    for (const job of candidates) {
      const updated: ZeroTouchJobRecord = {
        ...job,
        status: 'processing',
        lease_until: leaseUntilIso,
        requeue_requested: false,
        updated_at: nowIso,
      };
      this.jobs.set(job.id, structuredClone(updated));
      claimed.push(structuredClone(updated));
    }
    return claimed;
  }

  async completeJob(
    jobId: string,
    summary: ZeroTouchExecutionSummary,
    now: Date,
  ): Promise<ZeroTouchJobRecord | null> {
    const current = this.jobs.get(jobId);
    if (!current) return null;
    const nowIso = now.toISOString();
    const next: ZeroTouchJobRecord = current.requeue_requested
      ? {
          ...current,
          status: 'pending',
          requeue_requested: false,
          lease_until: null,
          last_error: null,
          last_result_summary: summary,
          updated_at: nowIso,
        }
      : {
          ...current,
          status: 'completed',
          dirty_catalog_ids: [],
          cprod_by_catalog_id: {},
          canonical_node_seeds: [],
          requeue_requested: false,
          lease_until: null,
          last_error: null,
          last_result_summary: summary,
          updated_at: nowIso,
          completed_at: nowIso,
        };
    this.jobs.set(jobId, structuredClone(next));
    return structuredClone(next);
  }

  async failJob(
    jobId: string,
    errorMessage: string,
    now: Date,
    maxAttempts = DEFAULT_ZERO_TOUCH_MAX_ATTEMPTS,
  ): Promise<ZeroTouchJobRecord | null> {
    const current = this.jobs.get(jobId);
    if (!current) return null;
    const nextAttempts = current.attempts + 1;
    const exhausted = nextAttempts >= maxAttempts;
    const backoffMs = Math.min(15 * 60_000, 30_000 * 2 ** (nextAttempts - 1));
    const next: ZeroTouchJobRecord = {
      ...current,
      status: exhausted ? 'failed' : 'pending',
      attempts: nextAttempts,
      lease_until: null,
      scheduled_after: exhausted
        ? current.scheduled_after
        : new Date(now.getTime() + backoffMs).toISOString(),
      last_error: errorMessage.slice(0, 400),
      updated_at: now.toISOString(),
    };
    this.jobs.set(jobId, structuredClone(next));
    return structuredClone(next);
  }

  async listJobs(limit = 50): Promise<ZeroTouchJobRecord[]> {
    return Array.from(this.jobs.values())
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, limit)
      .map((j) => structuredClone(j));
  }

  getJob(jobId: string): ZeroTouchJobRecord | null {
    const job = this.jobs.get(jobId);
    return job ? structuredClone(job) : null;
  }
}

/**
 * Implementação persistida em Firestore (`pipeline_jobs`) com transações atômicas
 * para coalescência de lotes e lease distribuído anti-concorrência no Cloud Run.
 */
export class FirestoreZeroTouchQueueStore implements ZeroTouchQueueStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async enqueueOrCoalesceJob(
    input: EnqueueZeroTouchJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord> {
    const now = options?.now ?? new Date();
    const jobId = buildZeroTouchJobId(input.uid);
    const ref = this.db.collection(PIPELINE_JOBS_COLLECTION).doc(jobId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists ? ((snap.data() as ZeroTouchJobRecord) ?? null) : null;
      const next = mergeJobState(existing, input, now);
      tx.set(ref, next);
      return next;
    });
  }

  async enqueueNfceRetryJob(
    input: EnqueueNfceRetryJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord> {
    const now = options?.now ?? new Date();
    const jobId = buildNfceRetryJobId(input.uid, input.purchaseId);
    const ref = this.db.collection(PIPELINE_JOBS_COLLECTION).doc(jobId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists ? ((snap.data() as ZeroTouchJobRecord) ?? null) : null;
      const next = mergeNfceRetryJobState(existing, input, now);
      tx.set(ref, next);
      return next;
    });
  }

  async enqueueParetoWarmupJob(
    input?: EnqueueParetoWarmupJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord> {
    const now = options?.now ?? new Date();
    const ref = this.db.collection(PIPELINE_JOBS_COLLECTION).doc(PARETO_WARMUP_JOB_ID);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists ? ((snap.data() as ZeroTouchJobRecord) ?? null) : null;
      const next = mergeParetoWarmupJobState(existing, input, now);
      tx.set(ref, next);
      return next;
    });
  }

  async enqueueSimilarityGraphRebuildJob(
    input?: EnqueueSimilarityGraphJobInput,
    options?: { now?: Date },
  ): Promise<ZeroTouchJobRecord> {
    const now = options?.now ?? new Date();
    const ref = this.db.collection(PIPELINE_JOBS_COLLECTION).doc(SIMILARITY_GRAPH_JOB_ID);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists ? ((snap.data() as ZeroTouchJobRecord) ?? null) : null;
      const next = mergeSimilarityGraphJobState(existing, input, now);
      tx.set(ref, next);
      return next;
    });
  }

  async rescheduleNfceRetryJob(
    jobId: string,
    params: {
      nextAttempt: number;
      nextScheduledAfterIso: string;
      reason: string;
      summary: ZeroTouchExecutionSummary;
      now: Date;
    },
  ): Promise<ZeroTouchJobRecord | null> {
    const ref = this.db.collection(PIPELINE_JOBS_COLLECTION).doc(jobId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const current = snap.data() as ZeroTouchJobRecord;
      if (!current.nfce_retry) return null;
      const nowIso = params.now.toISOString();
      const next: ZeroTouchJobRecord = {
        ...current,
        status: 'pending',
        lease_until: null,
        requeue_requested: false,
        scheduled_after: params.nextScheduledAfterIso,
        attempts: Math.max((current.attempts ?? 0) + 1, params.nextAttempt - 1),
        last_error: params.reason.slice(0, 400),
        last_result_summary: params.summary,
        nfce_retry: {
          ...current.nfce_retry,
          attempt: params.nextAttempt,
          last_attempt_at: nowIso,
          last_reason: params.reason.slice(0, 400),
        },
        updated_at: nowIso,
      };
      tx.set(ref, next);
      return next;
    });
  }

  async claimDueJobs(options: {
    limit: number;
    now: Date;
    force?: boolean;
    forceNfceRetry?: boolean;
    includeNfceRetries?: boolean;
    uid?: string;
    leaseMs: number;
  }): Promise<ZeroTouchJobRecord[]> {
    const nowMs = options.now.getTime();
    const nowIso = options.now.toISOString();
    const leaseUntilIso = new Date(nowMs + options.leaseMs).toISOString();
    const col = this.db.collection(PIPELINE_JOBS_COLLECTION);

    let docIds: string[] = [];
    if (options.uid && options.includeNfceRetries !== true) {
      docIds = [
        options.uid === PARETO_WARMUP_QUEUE_UID
          ? PARETO_WARMUP_JOB_ID
          : options.uid === SIMILARITY_GRAPH_QUEUE_UID
            ? SIMILARITY_GRAPH_JOB_ID
            : buildZeroTouchJobId(options.uid),
      ];
    } else if (options.uid) {
      const snap = await col
        .where('uid', '==', options.uid)
        .where('status', 'in', ['pending', 'processing'])
        .limit(Math.max(10, options.limit * 3))
        .get();
      docIds = snap.docs.map((d) => d.id);
    } else {
      const snap = await col
        .where('status', 'in', ['pending', 'processing'])
        .limit(Math.max(10, options.limit * 3))
        .get();
      docIds = snap.docs.map((d) => d.id);
    }

    const claimed: ZeroTouchJobRecord[] = [];
    for (const docId of docIds) {
      if (claimed.length >= options.limit) break;
      const ref = col.doc(docId);
      const maybeClaimed = await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return null;
        const job = snap.data() as ZeroTouchJobRecord;
        const isPendingDue = isJobPendingDueForClaim(job, {
          nowMs,
          force: options.force,
          forceNfceRetry: options.forceNfceRetry,
        });
        const isStaleLease =
          job.status === 'processing' &&
          typeof job.lease_until === 'string' &&
          !Number.isNaN(Date.parse(job.lease_until)) &&
          Date.parse(job.lease_until) <= nowMs;

        if (!isPendingDue && !isStaleLease) {
          return null;
        }
        const next: ZeroTouchJobRecord = {
          ...job,
          status: 'processing',
          lease_until: leaseUntilIso,
          requeue_requested: false,
          updated_at: nowIso,
        };
        tx.set(ref, next);
        return next;
      });

      if (maybeClaimed) {
        claimed.push(maybeClaimed);
      }
    }

    return claimed;
  }

  async completeJob(
    jobId: string,
    summary: ZeroTouchExecutionSummary,
    now: Date,
  ): Promise<ZeroTouchJobRecord | null> {
    const ref = this.db.collection(PIPELINE_JOBS_COLLECTION).doc(jobId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const current = snap.data() as ZeroTouchJobRecord;
      const nowIso = now.toISOString();
      const next: ZeroTouchJobRecord = current.requeue_requested
        ? {
            ...current,
            status: 'pending',
            requeue_requested: false,
            lease_until: null,
            last_error: null,
            last_result_summary: summary,
            updated_at: nowIso,
          }
        : {
            ...current,
            status: 'completed',
            dirty_catalog_ids: [],
            cprod_by_catalog_id: {},
            canonical_node_seeds: [],
            requeue_requested: false,
            lease_until: null,
            last_error: null,
            last_result_summary: summary,
            updated_at: nowIso,
            completed_at: nowIso,
          };
      tx.set(ref, next);
      return next;
    });
  }

  async failJob(
    jobId: string,
    errorMessage: string,
    now: Date,
    maxAttempts = DEFAULT_ZERO_TOUCH_MAX_ATTEMPTS,
  ): Promise<ZeroTouchJobRecord | null> {
    const ref = this.db.collection(PIPELINE_JOBS_COLLECTION).doc(jobId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const current = snap.data() as ZeroTouchJobRecord;
      const nextAttempts = (current.attempts ?? 0) + 1;
      const exhausted = nextAttempts >= maxAttempts;
      const backoffMs = Math.min(15 * 60_000, 30_000 * 2 ** (nextAttempts - 1));
      const next: ZeroTouchJobRecord = {
        ...current,
        status: exhausted ? 'failed' : 'pending',
        attempts: nextAttempts,
        lease_until: null,
        scheduled_after: exhausted
          ? current.scheduled_after
          : new Date(now.getTime() + backoffMs).toISOString(),
        last_error: errorMessage.slice(0, 400),
        updated_at: now.toISOString(),
      };
      tx.set(ref, next);
      return next;
    });
  }

  async listJobs(limit = 50): Promise<ZeroTouchJobRecord[]> {
    const snap = await this.db
      .collection(PIPELINE_JOBS_COLLECTION)
      .orderBy('updated_at', 'desc')
      .limit(limit)
      .get();
    return snap.docs.map((d) => d.data() as ZeroTouchJobRecord);
  }
}

/**
 * Avalia conceitualmente se um documento aprovado na Mesa de Curadoria ainda precisa
 * de enriquecimento comercial pendente (EAN/foto/marca/nome comercial), respeitando
 * itens pesáveis (`PER_WEIGHT`/KG) e sem hardcoding.
 */
export function skuNeedsPendingCommercialEnrichment(
  doc: Record<string, unknown> & { id?: string },
): boolean {
  if (isWeighableCatalogDoc(doc)) {
    return false;
  }
  const hasGtin = Boolean(
    (typeof doc.gtin === 'string' && /^\d{8,14}$/.test(doc.gtin.trim())) ||
      (typeof doc.ean === 'string' && /^\d{8,14}$/.test(doc.ean.trim())),
  );
  const hasImage = Boolean(
    (typeof doc.image_url === 'string' && doc.image_url.trim().length > 0) ||
      (typeof doc.foto_url === 'string' && doc.foto_url.trim().length > 0),
  );
  const hasBrand = Boolean(
    (typeof doc.brand === 'string' && doc.brand.trim().length > 0) ||
      (typeof doc.marca === 'string' && doc.marca.trim().length > 0),
  );
  const hasCommercialName =
    typeof doc.commercial_name === 'string' && doc.commercial_name.trim().length > 0;

  return !hasGtin || !hasImage || !hasBrand || !hasCommercialName;
}

/**
 * Executa a cadeia completa e idempotente de um job Zero-Touch já reivindicado:
 * 1) Auto-enriquecimento de nós de `product_taxonomy` (quando há seeds);
 * 2) Enriquecimento comercial (EAN/foto/marca/nome comercial);
 * 3) Deduplicação direcionada apenas nos clusters tocados + remapeamento de referências;
 * 4) Propagação completa (taxonomia + comercial) para o(s) usuário(s) afetado(s);
 * 5) Recálculo integral `executeRecalculateUser` (atualiza `itens_expandidos` + `metricas_previsoes`).
 */
export async function executeZeroTouchJob(
  job: ZeroTouchJobRecord,
  deps?: ZeroTouchRunnerDeps,
): Promise<ZeroTouchExecutionSummary> {
  const nowFn = deps?.nowFn ?? (() => new Date());
  const nowIso = nowFn().toISOString();
  const isCatalogOnly = job.uid === CATALOG_ONLY_QUEUE_UID;

  let canonicalNodesEnriched = 0;
  let commercialItemsProcessed = 0;
  let eansRecovered = 0;
  let commercialEnriched = 0;
  let dedupMergedCount = 0;
  let dedupUpdatedUserExpandedRefs = 0;
  let semanticFallbackUpdated = 0;
  let semanticFallbackReclassified = 0;
  let semanticFallbackCleanNames = 0;
  let propagationUsersSynced = 0;
  let propagationItemsUpdated = 0;
  let sessionsFeedbackProcessed = 0;
  let recalculateExecuted = false;
  let recalculateExpandedWritten = 0;
  let recalculateMetricsWritten = 0;
  const extraUidsToEnqueue = new Set<string>();

  // 1) Auto-enriquecimento de nós canônicos de `product_taxonomy` (desativado em produção — taxonomia fechada;
  //    executa apenas se injetado explicitamente em testes via `deps.autoEnrichCanonicalNodes`)
  if (job.canonical_node_seeds.length > 0 && deps?.autoEnrichCanonicalNodes) {
    const res = await deps.autoEnrichCanonicalNodes(job.canonical_node_seeds);
    canonicalNodesEnriched = typeof res?.enriched === 'number' ? res.enriched : 0;
  }

  let effectiveCatalogIds = [...job.dirty_catalog_ids];

  // 2) Enriquecimento comercial (EAN / foto / marca / commercial_name)
  if (job.needs_commercial_enrich && effectiveCatalogIds.length > 0) {
    const issuerMap = new Map<string, IssuerNetworkSlug>();
    if (job.issuer_network) {
      for (const id of effectiveCatalogIds) {
        issuerMap.set(id, job.issuer_network);
      }
    }
    const cProdMap = new Map<string, string>(Object.entries(job.cprod_by_catalog_id ?? {}));
    const enrichParams = {
      catalogIds: effectiveCatalogIds,
      ...(issuerMap.size > 0 ? { issuerNetworkByCatalogId: issuerMap } : {}),
      ...(cProdMap.size > 0 ? { cProdByCatalogId: cProdMap } : {}),
      limit: Math.min(100, effectiveCatalogIds.length),
      force: false,
    };

    const res = deps?.enrichCommercialBatch
      ? await deps.enrichCommercialBatch(enrichParams)
      : await enrichCatalogMissingEanBatch(enrichParams, deps?.catalogCommercialEnricherDeps);

    if (res) {
      commercialItemsProcessed = res.total_processed;
      eansRecovered = res.eans_recovered;
      commercialEnriched = res.enriched_commercial;
    }
  }

  // 3) Deduplicação direcionada (clusters contendo `dirty_catalog_ids`)
  if (job.needs_deduplication && effectiveCatalogIds.length > 0) {
    const dedupParams = {
      dryRun: false,
      targetCatalogIds: effectiveCatalogIds,
      ...(isCatalogOnly ? {} : { targetUids: [job.uid] }),
    };
    const dedupRes = deps?.deduplicateTargeted
      ? await deps.deduplicateTargeted(dedupParams)
      : await deduplicateGlobalCatalogSkus(dedupParams, deps?.deduplicationDeps);

    dedupMergedCount = dedupRes.mergedCount;
    dedupUpdatedUserExpandedRefs = dedupRes.updatedUserExpandedRefs ?? 0;

    if (dedupRes.absorbedToWinner) {
      const remapped = new Set<string>();
      for (const id of effectiveCatalogIds) {
        remapped.add(dedupRes.absorbedToWinner[id] ?? id);
      }
      for (const w of dedupRes.winnerIds ?? []) {
        remapped.add(w);
      }
      effectiveCatalogIds = Array.from(remapped);
    }

    for (const affectedUid of dedupRes.affectedUids ?? []) {
      if (affectedUid && affectedUid !== job.uid && affectedUid !== CATALOG_ONLY_QUEUE_UID) {
        extraUidsToEnqueue.add(affectedUid);
      }
    }
  }

  // 3.5) Fallback semântico via `gemini-3.5-flash-lite` para itens `not_found` sem `clean_display_name`
  //      ou presos em nós ad-hoc `mercearia_geral__*` antes de propagar para os usuários
  const hasMockedStageOverrides = Boolean(
    deps?.enrichCommercialBatch ||
      deps?.deduplicateTargeted ||
      deps?.propagateToUsers ||
      deps?.recalculateUser,
  );
  const shouldRunSemanticFallback =
    effectiveCatalogIds.length > 0 &&
    (Boolean(deps?.runSemanticFallback) ||
      Boolean(deps?.semanticFallbackDeps) ||
      !hasMockedStageOverrides);

  if (shouldRunSemanticFallback) {
    const semParams = {
      catalogIds: effectiveCatalogIds,
      maxItems: Math.min(60, effectiveCatalogIds.length),
    };
    const semRes = deps?.runSemanticFallback
      ? await deps.runSemanticFallback(semParams)
      : await runSemanticFallbackForCatalogSkus(semParams, deps?.semanticFallbackDeps);
    if (semRes) {
      semanticFallbackUpdated = semRes.updated;
      semanticFallbackReclassified = semRes.reclassified_taxonomy;
      semanticFallbackCleanNames = semRes.clean_names_generated;
    }
  }

  // 4) Propagação completa (taxonomia + comercial) para o usuário alvo
  if (!isCatalogOnly && job.needs_propagation && effectiveCatalogIds.length > 0) {
    const propParams = {
      catalogIds: effectiveCatalogIds,
      uids: [job.uid],
      dryRun: false,
      referenceDate: nowIso,
    };
    const propRes = deps?.propagateToUsers
      ? await deps.propagateToUsers(propParams)
      : await propagateCatalogChangesToUsers({
          ...propParams,
          store: deps?.propagationStore,
        });

    propagationUsersSynced = propRes.users_synced;
    propagationItemsUpdated = propRes.expanded_items_updated;
  }

  // 4.5) Retroalimentação de sessões de compra fechadas (quando sinalizado pelo App Mobile)
  if (!isCatalogOnly && job.needs_session_feedback) {
    try {
      const sessRes = deps?.syncSessionsFeedback
        ? await deps.syncSessionsFeedback({ uid: job.uid, limit: 50 })
        : await syncClosedShoppingSessionsFeedback(
            { uid: job.uid, dryRun: false, limit: 50 },
            deps?.sessionsFeedbackStore ? { store: deps.sessionsFeedbackStore } : undefined,
          );
      sessionsFeedbackProcessed = sessRes?.closed_sessions_processed ?? 0;
    } catch {
      // Não-bloqueante: segue para recálculo do usuário
    }
  }

  // 5) Recálculo integral do usuário (`itens_expandidos` + `metricas_previsoes` + Perfil Basal v6)
  if (!isCatalogOnly && job.needs_recalculate) {
    const recalcRes = deps?.recalculateUser
      ? await deps.recalculateUser({ uid: job.uid, reference_date: nowIso })
      : await executeRecalculateUser(
          { uid: job.uid, reference_date: nowIso },
          deps?.recalculateStore ?? new FirestoreRecalculateUserStore(),
        );

    recalculateExecuted = true;
    recalculateExpandedWritten = recalcRes.expanded_items_rebuilt;
    recalculateMetricsWritten = recalcRes.product_groups_recalculated;
  }

  // Enfileira recálculo leve para eventuais usuários adicionais impactados por fusão de SKU
  const extraUidList = Array.from(extraUidsToEnqueue);
  if (extraUidList.length > 0 && deps?.queueStore) {
    for (const extraUid of extraUidList) {
      await deps.queueStore.enqueueOrCoalesceJob(
        {
          uid: extraUid,
          triggerSource: 'daily_pipeline',
          dirtyCatalogIds: effectiveCatalogIds,
          needsCommercialEnrich: false,
          needsDeduplication: false,
          needsPropagation: true,
          needsRecalculate: true,
          debounceMs: DEFAULT_CURATION_DEBOUNCE_MS,
        },
        { now: nowFn() },
      );
    }
  }

  return {
    canonical_nodes_enriched: canonicalNodesEnriched,
    commercial_items_processed: commercialItemsProcessed,
    eans_recovered: eansRecovered,
    commercial_enriched: commercialEnriched,
    dedup_merged_count: dedupMergedCount,
    dedup_updated_user_expanded_refs: dedupUpdatedUserExpandedRefs,
    semantic_fallback_updated: semanticFallbackUpdated,
    semantic_fallback_reclassified: semanticFallbackReclassified,
    semantic_fallback_clean_names: semanticFallbackCleanNames,
    propagation_users_synced: propagationUsersSynced,
    propagation_items_updated: propagationItemsUpdated,
    sessions_feedback_processed: sessionsFeedbackProcessed,
    recalculate_executed: recalculateExecuted,
    recalculate_expanded_written: recalculateExpandedWritten,
    recalculate_metrics_written: recalculateMetricsWritten,
    extra_uids_enqueued: extraUidList,
    finished_at: nowFn().toISOString(),
  };
}

async function defaultUpdatePurchaseRetryMetadata(
  uid: string,
  purchaseId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const db = getDb();
  await db
    .collection(`users/${uid}/compras`)
    .doc(purchaseId)
    .set(patch, { merge: true });
}

async function defaultRetryPendingNfcePurchase(params: {
  uid: string;
  purchaseId: string;
  accessKey: string | null;
  urlNfce: string | null;
  attempt: number;
  maxAttempts: number;
  now: Date;
  queueStore: ZeroTouchQueueStore;
  recalculateStore?: RecalculateUserStore;
  recalculateUser?: ZeroTouchRunnerDeps['recalculateUser'];
}): Promise<NfceRetryAttemptResult> {
  const { executeIngestPurchase, FirestoreIngestPurchaseStore } = await import(
    '../functions/ingestPurchase.ts'
  );
  const ingestStore = new FirestoreIngestPurchaseStore();
  const existing = await ingestStore.getUserPurchase(params.uid, params.purchaseId);
  if (!existing) {
    return {
      outcome: 'already_completed',
      items_count: 0,
      reason: 'Compra não existe mais no Firestore.',
    };
  }

  const existingItems = Array.isArray(existing.itens)
    ? existing.itens
    : Array.isArray(existing.items)
      ? existing.items
      : [];
  if (existingItems.length > 0 && existing.core_ingestion_status !== 'pending_retry') {
    return {
      outcome: 'already_completed',
      items_count: existingItems.length,
      reason: 'Compra já possui itens processados.',
    };
  }

  const effectiveAccessKey =
    params.accessKey ??
    (typeof existing.chave_acesso === 'string' && existing.chave_acesso.trim().length > 0
      ? existing.chave_acesso.trim()
      : null);
  const effectiveUrlNfce =
    params.urlNfce ??
    (typeof existing.urlNFCe === 'string' && existing.urlNFCe.trim().length > 0
      ? existing.urlNFCe.trim()
      : typeof existing.url_nfce === 'string' && existing.url_nfce.trim().length > 0
        ? existing.url_nfce.trim()
        : null);

  if (existing.core_ingestion_status === 'completed') {
    await ingestStore.updateUserPurchase(params.uid, params.purchaseId, {
      core_ingestion_status: 'reprocessing',
    });
  }

  const ingestResult = await executeIngestPurchase(
    {
      uid: params.uid,
      compraId: params.purchaseId,
      source: 'nfce',
      ...(effectiveAccessKey ? { chave_acesso: effectiveAccessKey } : {}),
      ...(effectiveUrlNfce ? { urlNFCe: effectiveUrlNfce } : {}),
    },
    ingestStore,
    {
      zeroTouchQueueStore: params.queueStore,
    },
  );

  if (ingestResult.status === 404) {
    return {
      outcome: 'already_completed',
      items_count: 0,
      reason: 'Compra não encontrada durante retry.',
    };
  }

  const refreshed = (await ingestStore.getUserPurchase(params.uid, params.purchaseId)) ?? existing;
  const refreshedItems = Array.isArray(refreshed.itens)
    ? refreshed.itens
    : Array.isArray(refreshed.items)
      ? refreshed.items
      : [];

  if (refreshedItems.length > 0) {
    const nowIso = params.now.toISOString();
    await ingestStore.updateUserPurchase(params.uid, params.purchaseId, {
      core_ingestion_status: 'completed',
      nfce_retry_attempt: params.attempt,
      nfce_retry_max_attempts: params.maxAttempts,
      nfce_retry_completed_at: nowIso,
      nfce_next_retry_at: null,
      nfce_last_retry_reason: null,
    });

    const recalcRes = params.recalculateUser
      ? await params.recalculateUser({ uid: params.uid, reference_date: nowIso })
      : await executeRecalculateUser(
          { uid: params.uid, reference_date: nowIso },
          params.recalculateStore ?? new FirestoreRecalculateUserStore(),
        );

    return {
      outcome: 'recovered',
      items_count: refreshedItems.length,
      recalculate_executed: true,
      recalculate_expanded_written: recalcRes.expanded_items_rebuilt,
      recalculate_metrics_written: recalcRes.product_groups_recalculated,
      reason: null,
    };
  }

  return {
    outcome: 'retry_needed',
    items_count: 0,
    reason: 'SEFAZ-SP e Infosimples ainda retornaram 0 itens nesta tentativa.',
  };
}

function buildEmptyExecutionSummary(nowIso: string): ZeroTouchExecutionSummary {
  return {
    canonical_nodes_enriched: 0,
    commercial_items_processed: 0,
    eans_recovered: 0,
    commercial_enriched: 0,
    dedup_merged_count: 0,
    dedup_updated_user_expanded_refs: 0,
    semantic_fallback_updated: 0,
    semantic_fallback_reclassified: 0,
    semantic_fallback_clean_names: 0,
    propagation_users_synced: 0,
    propagation_items_updated: 0,
    sessions_feedback_processed: 0,
    recalculate_executed: false,
    recalculate_expanded_written: 0,
    recalculate_metrics_written: 0,
    extra_uids_enqueued: [],
    finished_at: nowIso,
  };
}

/**
 * Drena jobs vencidos na fila durável `pipeline_jobs`.
 * Projetado para ser chamado via HTTP autenticado (`POST /api/internal/pipeline/drain-queue`
 * ou `POST /api/cron/drain-queue`) garantindo alocação ativa de CPU no Cloud Run.
 */
export async function drainZeroTouchQueue(
  options?: {
    limit?: number;
    force?: boolean;
    forceNfceRetry?: boolean;
    includeNfceRetries?: boolean;
    uid?: string;
    leaseMs?: number;
  },
  deps?: ZeroTouchRunnerDeps,
): Promise<DrainZeroTouchQueueResult> {
  const queueStore = deps?.queueStore ?? new FirestoreZeroTouchQueueStore();
  const nowFn = deps?.nowFn ?? (() => new Date());
  const limit = Math.max(1, Math.min(50, Math.trunc(options?.limit ?? 10)));
  const leaseMs = Math.max(30_000, Math.trunc(options?.leaseMs ?? DEFAULT_ZERO_TOUCH_LEASE_MS));

  const claimed = await queueStore.claimDueJobs({
    limit,
    now: nowFn(),
    force: options?.force === true,
    forceNfceRetry: options?.forceNfceRetry === true,
    includeNfceRetries: options?.includeNfceRetries,
    uid: options?.uid,
    leaseMs,
  });

  const jobResults: DrainZeroTouchQueueResult['jobs'] = [];
  let completedCount = 0;
  let rescheduledCount = 0;
  let failedCount = 0;

  for (const job of claimed) {
    if (job.job_type === 'pareto_catalog_warmup') {
      const payload = job.pareto_warmup;
      try {
        const batchOptions: RunParetoWarmupBatchOptions = {
          targetPerNetwork: payload?.target_per_network ?? DEFAULT_PARETO_TARGET_PER_NETWORK,
          maxSlices: payload?.max_slices ?? DEFAULT_PARETO_MAX_SLICES_PER_BATCH,
          ...(payload?.networks && payload.networks.length > 0
            ? { networks: payload.networks }
            : {}),
          reset: payload?.reset === true,
          jobId: job.id,
        };
        const paretoRes = deps?.runParetoWarmup
          ? await deps.runParetoWarmup(batchOptions)
          : await runParetoWarmupBatch(batchOptions, {
              ...deps?.paretoWarmupDeps,
              nowFn,
            });

        const summary: ZeroTouchExecutionSummary = {
          ...buildEmptyExecutionSummary(nowFn().toISOString()),
          pareto_status: paretoRes.status,
          pareto_slices_executed: paretoRes.slices_executed,
          pareto_skus_collected: paretoRes.skus_collected_in_batch,
          pareto_new_eans_added: paretoRes.new_eans_added_in_batch,
          pareto_offers_cached: paretoRes.offers_cached_in_batch,
          pareto_classified_by_ai: paretoRes.classified_by_ai_in_batch,
          pareto_has_more: paretoRes.has_more,
          pareto_stopped_reason: paretoRes.stopped_reason,
        };

        await queueStore.completeJob(job.id, summary, nowFn());
        completedCount += 1;
        console.info(
          `[zero-touch-pareto] jobId=${job.id} status=${paretoRes.status} slices=${paretoRes.slices_executed} skus=${paretoRes.skus_collected_in_batch} newEans=${paretoRes.new_eans_added_in_batch} offers=${paretoRes.offers_cached_in_batch} proxy=${paretoRes.proxy_calls_today}/${paretoRes.proxy_daily_cap}`,
        );
        jobResults.push({
          job_id: job.id,
          uid: job.uid,
          job_type: 'pareto_catalog_warmup',
          status: 'completed',
          batch_receipt_count: job.batch_receipt_count,
          dirty_catalog_ids_count: 0,
          summary,
          error: null,
        });
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : 'Erro inesperado durante lote de Pré-Aquecimento Pareto.';
        await queueStore.failJob(job.id, message, nowFn());
        failedCount += 1;
        jobResults.push({
          job_id: job.id,
          uid: job.uid,
          job_type: 'pareto_catalog_warmup',
          status: 'failed',
          batch_receipt_count: job.batch_receipt_count,
          dirty_catalog_ids_count: 0,
          summary: null,
          error: message,
        });
      }
      continue;
    }

    if (job.job_type === 'similarity_graph_rebuild') {
      // Coleção `product_similarity_edges` aposentada (Fase A): conclui job legado em no-op
      // sem recriar documentos no Firestore (mantém hook opcional apenas se injetado em testes).
      const payload = job.similarity_graph;
      try {
        let graphRes: RebuildSimilarityGraphResult = {
          ok: true,
          dry_run: true,
          total_catalog_scanned: 0,
          eligible_products: 0,
          skipped_not_ready: 0,
          skipped_invalid_key: 0,
          skipped_composite_kit: 0,
          taxonomy_nodes_with_edges: 0,
          source_products_with_edges: 0,
          edges_created_or_updated: 0,
          edges_deleted_stale: 0,
          feedback_preserved_count: 0,
          relation_breakdown: {
            exact_equivalent: 0,
            size_variant: 0,
            attribute_fallback: 0,
          },
          executed_at: nowFn().toISOString(),
        };
        if (deps?.runSimilarityGraphRebuild) {
          const rebuildOptions: RebuildSimilarityGraphOptions = {
            dryRun: false,
            productTypeKey: payload?.product_type_key ?? null,
            maxEdgesPerSource: payload?.max_edges_per_source ?? DEFAULT_MAX_EDGES_PER_SOURCE,
            nowIso: nowFn().toISOString(),
          };
          graphRes = await deps.runSimilarityGraphRebuild(rebuildOptions);
        }

        const summary: ZeroTouchExecutionSummary = {
          ...buildEmptyExecutionSummary(nowFn().toISOString()),
          similarity_graph_nodes: graphRes.taxonomy_nodes_with_edges,
          similarity_graph_edges: graphRes.edges_created_or_updated,
          similarity_graph_sources: graphRes.source_products_with_edges,
        };

        await queueStore.completeJob(job.id, summary, nowFn());
        completedCount += 1;
        jobResults.push({
          job_id: job.id,
          uid: job.uid,
          job_type: 'similarity_graph_rebuild',
          status: 'completed',
          batch_receipt_count: job.batch_receipt_count,
          dirty_catalog_ids_count: 0,
          summary,
          error: null,
        });
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : 'Erro inesperado durante encerramento de job legado similarity_graph_rebuild.';
        await queueStore.failJob(job.id, message, nowFn());
        failedCount += 1;
        jobResults.push({
          job_id: job.id,
          uid: job.uid,
          job_type: 'similarity_graph_rebuild',
          status: 'failed',
          batch_receipt_count: job.batch_receipt_count,
          dirty_catalog_ids_count: 0,
          summary: null,
          error: message,
        });
      }
      continue;
    }

    if (job.job_type === 'nfce_retry' && job.nfce_retry) {
      const retryMeta = job.nfce_retry;
      const attemptNow = nowFn();
      const attemptNowIso = attemptNow.toISOString();
      const updatePurchaseMeta =
        deps?.updatePurchaseRetryMetadata ??
        (deps?.retryPendingNfcePurchase ? undefined : defaultUpdatePurchaseRetryMetadata);

      try {
        const retryResult = deps?.retryPendingNfcePurchase
          ? await deps.retryPendingNfcePurchase({
              uid: job.uid,
              purchaseId: retryMeta.purchase_id,
              accessKey: retryMeta.access_key,
              urlNfce: retryMeta.url_nfce,
              attempt: retryMeta.attempt,
              maxAttempts: retryMeta.max_attempts,
              now: attemptNow,
              queueStore,
            })
          : await defaultRetryPendingNfcePurchase({
              uid: job.uid,
              purchaseId: retryMeta.purchase_id,
              accessKey: retryMeta.access_key,
              urlNfce: retryMeta.url_nfce,
              attempt: retryMeta.attempt,
              maxAttempts: retryMeta.max_attempts,
              now: attemptNow,
              queueStore,
              recalculateStore: deps?.recalculateStore,
              recalculateUser: deps?.recalculateUser,
            });

        if (retryResult.outcome === 'recovered' || retryResult.outcome === 'already_completed') {
          const summary: ZeroTouchExecutionSummary = {
            ...buildEmptyExecutionSummary(nowFn().toISOString()),
            recalculate_executed: retryResult.recalculate_executed === true,
            recalculate_expanded_written: retryResult.recalculate_expanded_written ?? 0,
            recalculate_metrics_written: retryResult.recalculate_metrics_written ?? 0,
            nfce_retry_outcome: retryResult.outcome,
            nfce_retry_purchase_id: retryMeta.purchase_id,
            nfce_retry_attempt: retryMeta.attempt,
            nfce_retry_items_count: retryResult.items_count,
            nfce_next_retry_at: null,
          };
          await queueStore.completeJob(job.id, summary, nowFn());
          completedCount += 1;
          console.info(
            `[zero-touch-nfce-retry] outcome=${retryResult.outcome} uid=${job.uid} purchaseId=${retryMeta.purchase_id} attempt=${retryMeta.attempt}/${retryMeta.max_attempts} items=${retryResult.items_count}`,
          );
          jobResults.push({
            job_id: job.id,
            uid: job.uid,
            job_type: 'nfce_retry',
            status: 'completed',
            batch_receipt_count: job.batch_receipt_count,
            dirty_catalog_ids_count: 0,
            summary,
            error: null,
          });
        } else if (retryMeta.attempt < retryMeta.max_attempts) {
          const nextAttempt = retryMeta.attempt + 1;
          const nextDelayMs = computeNfceRetryBackoffMs(
            nextAttempt,
            retryMeta.backoff_schedule_ms,
          );
          const nextScheduledAfterIso = new Date(
            attemptNow.getTime() + nextDelayMs,
          ).toISOString();
          const reason =
            retryResult.reason?.trim() ||
            'SEFAZ-SP ainda não propagou os itens da NFC-e; reagendado com backoff exponencial.';

          if (updatePurchaseMeta) {
            await updatePurchaseMeta(job.uid, retryMeta.purchase_id, {
              core_ingestion_status: 'pending_retry',
              nfce_retry_attempt: retryMeta.attempt,
              nfce_retry_max_attempts: retryMeta.max_attempts,
              nfce_last_retry_at: attemptNowIso,
              nfce_next_retry_at: nextScheduledAfterIso,
              nfce_last_retry_reason: reason,
            }).catch(() => {});
          }

          const summary: ZeroTouchExecutionSummary = {
            ...buildEmptyExecutionSummary(nowFn().toISOString()),
            nfce_retry_outcome: 'rescheduled',
            nfce_retry_purchase_id: retryMeta.purchase_id,
            nfce_retry_attempt: retryMeta.attempt,
            nfce_retry_items_count: 0,
            nfce_next_retry_at: nextScheduledAfterIso,
          };

          if (queueStore.rescheduleNfceRetryJob) {
            await queueStore.rescheduleNfceRetryJob(job.id, {
              nextAttempt,
              nextScheduledAfterIso,
              reason,
              summary,
              now: attemptNow,
            });
          } else {
            await queueStore.failJob(job.id, reason, attemptNow, retryMeta.max_attempts);
          }

          rescheduledCount += 1;
          console.info(
            `[zero-touch-nfce-retry] outcome=rescheduled uid=${job.uid} purchaseId=${retryMeta.purchase_id} attempt=${retryMeta.attempt}/${retryMeta.max_attempts} next_attempt=${nextAttempt} next_at=${nextScheduledAfterIso}`,
          );
          jobResults.push({
            job_id: job.id,
            uid: job.uid,
            job_type: 'nfce_retry',
            status: 'rescheduled',
            batch_receipt_count: job.batch_receipt_count,
            dirty_catalog_ids_count: 0,
            summary,
            error: null,
          });
        } else {
          const reason =
            retryResult.reason?.trim() ||
            `Limite máximo de ${retryMeta.max_attempts} tentativas SEFAZ/Infosimples atingido sem retorno de itens.`;
          if (updatePurchaseMeta) {
            await updatePurchaseMeta(job.uid, retryMeta.purchase_id, {
              core_ingestion_status: 'retry_exhausted',
              nfce_retry_attempt: retryMeta.attempt,
              nfce_retry_max_attempts: retryMeta.max_attempts,
              nfce_last_retry_at: attemptNowIso,
              nfce_retry_exhausted_at: attemptNowIso,
              nfce_next_retry_at: null,
              nfce_last_retry_reason: reason,
            }).catch(() => {});
          }
          await queueStore.failJob(
            job.id,
            `NFCE_RETRY_EXHAUSTED (${retryMeta.attempt}/${retryMeta.max_attempts}): ${reason}`,
            attemptNow,
            1,
          );
          failedCount += 1;
          console.warn(
            `[zero-touch-nfce-retry] outcome=exhausted uid=${job.uid} purchaseId=${retryMeta.purchase_id} attempts=${retryMeta.attempt}/${retryMeta.max_attempts}`,
          );
          jobResults.push({
            job_id: job.id,
            uid: job.uid,
            job_type: 'nfce_retry',
            status: 'failed',
            batch_receipt_count: job.batch_receipt_count,
            dirty_catalog_ids_count: 0,
            summary: {
              ...buildEmptyExecutionSummary(nowFn().toISOString()),
              nfce_retry_outcome: 'exhausted',
              nfce_retry_purchase_id: retryMeta.purchase_id,
              nfce_retry_attempt: retryMeta.attempt,
              nfce_retry_items_count: 0,
              nfce_next_retry_at: null,
            },
            error: reason,
          });
        }
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : 'Erro inesperado durante retry de NFC-e pendente.';
        if (retryMeta.attempt < retryMeta.max_attempts && queueStore.rescheduleNfceRetryJob) {
          const nextAttempt = retryMeta.attempt + 1;
          const nextDelayMs = computeNfceRetryBackoffMs(
            nextAttempt,
            retryMeta.backoff_schedule_ms,
          );
          const nextScheduledAfterIso = new Date(
            attemptNow.getTime() + nextDelayMs,
          ).toISOString();
          if (updatePurchaseMeta) {
            await updatePurchaseMeta(job.uid, retryMeta.purchase_id, {
              core_ingestion_status: 'pending_retry',
              nfce_retry_attempt: retryMeta.attempt,
              nfce_retry_max_attempts: retryMeta.max_attempts,
              nfce_last_retry_at: attemptNowIso,
              nfce_next_retry_at: nextScheduledAfterIso,
              nfce_last_retry_reason: message,
            }).catch(() => {});
          }
          const summary: ZeroTouchExecutionSummary = {
            ...buildEmptyExecutionSummary(nowFn().toISOString()),
            nfce_retry_outcome: 'rescheduled',
            nfce_retry_purchase_id: retryMeta.purchase_id,
            nfce_retry_attempt: retryMeta.attempt,
            nfce_retry_items_count: 0,
            nfce_next_retry_at: nextScheduledAfterIso,
          };
          await queueStore.rescheduleNfceRetryJob(job.id, {
            nextAttempt,
            nextScheduledAfterIso,
            reason: message,
            summary,
            now: attemptNow,
          });
          rescheduledCount += 1;
          jobResults.push({
            job_id: job.id,
            uid: job.uid,
            job_type: 'nfce_retry',
            status: 'rescheduled',
            batch_receipt_count: job.batch_receipt_count,
            dirty_catalog_ids_count: 0,
            summary,
            error: message,
          });
        } else {
          if (updatePurchaseMeta) {
            await updatePurchaseMeta(job.uid, retryMeta.purchase_id, {
              core_ingestion_status: 'retry_exhausted',
              nfce_retry_attempt: retryMeta.attempt,
              nfce_retry_max_attempts: retryMeta.max_attempts,
              nfce_last_retry_at: attemptNowIso,
              nfce_retry_exhausted_at: attemptNowIso,
              nfce_next_retry_at: null,
              nfce_last_retry_reason: message,
            }).catch(() => {});
          }
          await queueStore.failJob(job.id, message, attemptNow, 1);
          failedCount += 1;
          jobResults.push({
            job_id: job.id,
            uid: job.uid,
            job_type: 'nfce_retry',
            status: 'failed',
            batch_receipt_count: job.batch_receipt_count,
            dirty_catalog_ids_count: 0,
            summary: null,
            error: message,
          });
        }
      }
      continue;
    }

    try {
      const summary = await executeZeroTouchJob(job, {
        ...deps,
        queueStore,
      });
      await queueStore.completeJob(job.id, summary, nowFn());
      completedCount += 1;
      jobResults.push({
        job_id: job.id,
        uid: job.uid,
        job_type: 'user_recalc',
        status: 'completed',
        batch_receipt_count: job.batch_receipt_count,
        dirty_catalog_ids_count: job.dirty_catalog_ids.length,
        summary,
        error: null,
      });
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : 'Erro ao executar job Zero-Touch.';
      await queueStore.failJob(job.id, message, nowFn());
      failedCount += 1;
      jobResults.push({
        job_id: job.id,
        uid: job.uid,
        job_type: 'user_recalc',
        status: 'failed',
        batch_receipt_count: job.batch_receipt_count,
        dirty_catalog_ids_count: job.dirty_catalog_ids.length,
        summary: null,
        error: message,
      });
    }
  }

  return {
    ok: true,
    claimed_count: claimed.length,
    completed_count: completedCount,
    rescheduled_count: rescheduledCount,
    failed_count: failedCount,
    jobs: jobResults,
  };
}

/**
 * Enfileira o acompanhamento Zero-Touch após aprovação/salvamento na Mesa de Curadoria
 * (`PATCH /api/admin/curation/item`): dispara enriquecimento comercial apenas se faltarem
 * dados comerciais em item não pesável, e recalcula exclusivamente os `uid`s afetados.
 */
export async function enqueueCurationZeroTouchFollowUp(
  params: {
    docId: string;
    updatedDoc: Record<string, unknown>;
    affectedUids: ReadonlyArray<string>;
    debounceMs?: number;
  },
  deps?: Pick<ZeroTouchRunnerDeps, 'queueStore' | 'nowFn'>,
): Promise<{
  enqueued_job_ids: string[];
  needs_commercial_enrich: boolean;
  affected_uids_count: number;
}> {
  const queueStore = deps?.queueStore ?? new FirestoreZeroTouchQueueStore();
  const now = (deps?.nowFn ?? (() => new Date()))();
  const needsCommercialEnrich = skuNeedsPendingCommercialEnrichment(params.updatedDoc);
  const uniqueUids = Array.from(
    new Set(
      params.affectedUids
        .map((u) => u.trim())
        .filter((u) => u.length > 0 && u !== CATALOG_ONLY_QUEUE_UID),
    ),
  );
  const debounceMs = params.debounceMs ?? DEFAULT_CURATION_DEBOUNCE_MS;
  const enqueuedJobIds: string[] = [];

  if (uniqueUids.length === 0) {
    if (needsCommercialEnrich) {
      const job = await queueStore.enqueueOrCoalesceJob(
        {
          uid: CATALOG_ONLY_QUEUE_UID,
          triggerSource: 'curation_approve',
          dirtyCatalogIds: [params.docId],
          needsCommercialEnrich: true,
          needsDeduplication: true,
          needsPropagation: false,
          needsRecalculate: false,
          debounceMs,
        },
        { now },
      );
      enqueuedJobIds.push(job.id);
    }
    return {
      enqueued_job_ids: enqueuedJobIds,
      needs_commercial_enrich: needsCommercialEnrich,
      affected_uids_count: 0,
    };
  }

  // O primeiro usuário carrega o enriquecimento + deduplicação do SKU; todos recalculam suas métricas
  for (let i = 0; i < uniqueUids.length; i += 1) {
    const uid = uniqueUids[i]!;
    const isPrimary = i === 0;
    const job = await queueStore.enqueueOrCoalesceJob(
      {
        uid,
        triggerSource: 'curation_approve',
        dirtyCatalogIds: [params.docId],
        needsCommercialEnrich: isPrimary && needsCommercialEnrich,
        needsDeduplication: isPrimary && needsCommercialEnrich,
        needsPropagation: needsCommercialEnrich,
        needsRecalculate: true,
        debounceMs,
      },
      { now },
    );
    enqueuedJobIds.push(job.id);
  }

  return {
    enqueued_job_ids: enqueuedJobIds,
    needs_commercial_enrich: needsCommercialEnrich,
    affected_uids_count: uniqueUids.length,
  };
}

let activeDrainPollerInFlight = false;

/**
 * Verificador leve em processo para desenvolvimento local e containers ativos.
 * Em produção no Cloud Run (scale-to-zero), o disparo garantido é feito por
 * Cloud Scheduler / Cloud Tasks em `POST /api/internal/pipeline/drain-queue`.
 */
export function startZeroTouchQueuePoller(
  deps?: ZeroTouchRunnerDeps & { intervalMs?: number },
): { stop: () => void } {
  const intervalMs = Math.max(5_000, deps?.intervalMs ?? 15_000);

  const tick = () => {
    if (activeDrainPollerInFlight) return;
    activeDrainPollerInFlight = true;
    void drainZeroTouchQueue({ limit: 5, force: false }, deps)
      .catch((err) => {
        console.error(
          '[zero-touch-queue] Erro ao drenar fila:',
          err instanceof Error ? err.message : String(err),
        );
      })
      .finally(() => {
        activeDrainPollerInFlight = false;
      });
  };

  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    stop: () => clearInterval(timer),
  };
}
