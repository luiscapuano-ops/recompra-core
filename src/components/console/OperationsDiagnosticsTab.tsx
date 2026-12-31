import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  Download,
  FileCode2,
  FileText,
  Mail,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type { GovernanceOverviewData, HealthApiResponse } from './types.ts';
import { TaxonomyMaintenancePanel } from './TaxonomyMaintenancePanel.tsx';

interface OperationsDiagnosticsTabProps {
  overview: GovernanceOverviewData | null;
  health: HealthApiResponse | null;
  loadingHealth: boolean;
  apiToken: string;
  onRefreshAll: () => void;
  onAuthFailure: (response: Response) => Promise<void>;
}

const DEFAULT_BATCH_LIMIT = 15;

interface PipelineStageExecutionResult {
  stage: 1 | 2 | 3 | 4 | 5;
  slug: string;
  title: string;
  status: 'ok' | 'error' | 'skipped';
  started_at: string;
  finished_at: string;
  duration_ms: number;
  summary: Record<string, number | string | boolean | null>;
  error: string | null;
}

interface PipelineRunRecord {
  id: string;
  trigger: 'nfe_realtime' | 'daily_cron' | 'manual_full' | 'manual_stage';
  mode: 'full' | 'stage' | 'realtime';
  target_stage: 1 | 2 | 3 | 4 | 5 | null;
  status: 'ok' | 'partial_error' | 'error';
  started_at: string;
  finished_at: string;
  duration_ms: number;
  stages: PipelineStageExecutionResult[];
  summary: Record<string, number | string | boolean | null>;
}

interface PipelineStageStatusInfo {
  stage: 1 | 2 | 3 | 4 | 5;
  slug: string;
  title: string;
  shortDescription: string;
  pendingLabel: string;
  last_run_at: string | null;
  pending_count: number;
  last_summary: Record<string, number | string | boolean | null> | null;
}

interface PipelineStatusPayload {
  ok: true;
  current_brt_date: string;
  current_brt_hour: number;
  settings: {
    daily_auto_enabled: boolean;
    daily_run_hour_brt: number;
    last_daily_run_date: string | null;
    last_daily_run_at: string | null;
    last_full_run_at: string | null;
    last_nfe_realtime_at: string | null;
    last_nfe_realtime_summary: Record<string, number | string | boolean | null> | null;
    updated_at: string;
  };
  realtime_nfe: {
    active: true;
    last_processed_at: string | null;
    last_summary: Record<string, number | string | boolean | null> | null;
  };
  stages: PipelineStageStatusInfo[];
  active_networks?: Array<{ slug: string; name: string }>;
  recent_runs: PipelineRunRecord[];
}

interface BatchProgressState {
  scope: 'pending' | 'all' | 'reclassify_and_enrich';
  phase: 'ai_classification' | 'open_source_enrichment';
  status: 'running' | 'completed' | 'interrupted' | 'error';
  processedItems: number;
  totalTarget: number;
  currentBatch: number;
  totalBatches: number;
  aiClassified: number;
  totalClassified: number;
  failedCount: number;
  sampleErrors: string[];
  manualPreserved: number;
  usersSynced: number;
  cyclesRecalculated: number;
  eansRecovered: number;
  storeCatalogEnriched: number;
  bluesoftEnriched: number;
  offEnriched: number;
  offRejectedByGuard: number;
  dimensionalFilled: number;
  finishedAt: string | null;
}

interface RecalculateUserResult {
  uid: string;
  purchases_scanned: number;
  expanded_items_rebuilt: number;
  expanded_items_removed: number;
  product_groups_recalculated: number;
  stale_metrics_removed: number;
  user_preferences_preserved: number;
  basal_v6_profile_found?: boolean;
  basal_metrics_initialized?: number;
  basal_blocked_zero_count?: number;
  real_cycle_prioritized_count?: number;
  session_feedback?: {
    closed_sessions_processed: number;
    skipped_legacy_sessions?: number;
    depara_upserted: number;
    taxonomy_paths_incorporated: number;
    skipped_orphans: number;
    skipped_quality_gate?: number;
  };
  duration_ms: number;
}

interface ReprocessSefazNfceResult {
  ok: true;
  uid: string;
  dry_run: boolean;
  only_incomplete: boolean;
  purchases_scanned: number;
  eligible_found: number;
  receipts_processed: number;
  receipts_succeeded: number;
  receipts_failed: number;
  skipped_non_sp_nfce: number;
  skipped_complete: number;
  emitters_updated: number;
  items_enriched: number;
  gtins_discovered: number;
  catalog_docs_touched: number;
  zero_touch_job_id: string | null;
  duration_ms: number;
}

interface AutoClassifyBatchResponse {
  ok?: boolean;
  processedInBatch?: number;
  totalTarget?: number;
  succeededInBatch?: number;
  failedInBatch?: number;
  sampleErrors?: string[];
  updatedCatalogIds?: string[];
  nextOffset?: number;
  done?: boolean;
  stats?: {
    classified_count?: number;
    succeeded_count?: number;
    failed_count?: number;
    failed_in_batch?: number;
    sample_errors?: string[];
    ai_classified_count?: number;
    skipped_manual_override?: number;
    manual_override_total?: number;
    users_synced?: number;
    expanded_items_updated?: number;
    cycles_recalculated?: number;
    synced_user_ids?: string[];
  };
  summary?: {
    scanned?: number;
    classified_count?: number;
    failed_count?: number;
    failed_in_batch?: number;
    sample_errors?: string[];
    ai_classified_count?: number;
    skipped_manual_override?: number;
    propagation?: {
      users_synced?: number;
      expanded_items_updated?: number;
      cycles_recalculated?: number;
    };
  };
  error?: { code?: string; message?: string };
}

interface NfInboxReceiptItem {
  id: string;
  gmail_message_id: string;
  gmail_thread_id: string | null;
  from_email: string | null;
  from_raw: string | null;
  subject: string | null;
  received_at: string | null;
  auth_verdict: 'pass' | 'fail' | 'not_present';
  auth_spf: string | null;
  auth_dkim: string | null;
  auth_dmarc: string | null;
  uid: string | null;
  status:
    | 'processing'
    | 'processed'
    | 'duplicate_receipt'
    | 'unmatched_sender'
    | 'rejected_spoofing'
    | 'no_fiscal_data'
    | 'error';
  extraction_method:
    | 'xml_attachment'
    | 'zip_xml_attachment'
    | 'sefaz_url'
    | 'access_key_body'
    | 'pdf_text_key'
    | 'gemini_media_ocr'
    | 'none';
  chave_acesso: string | null;
  compra_id: string | null;
  items_count: number;
  label_applied: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  processed_at: string | null;
}

interface NfInboxStatusPayload {
  ok: true;
  config: {
    configured: boolean;
    inbox_email: string;
    max_messages_per_poll: number;
    missing_env_vars: string[];
  };
  state: {
    last_poll_at: string | null;
    last_poll_trigger: 'cron' | 'manual' | 'internal' | null;
    last_poll_status: 'ok' | 'unconfigured' | 'error' | null;
    last_poll_error: string | null;
    totals: {
      processed: number;
      duplicates: number;
      unmatched_sender: number;
      rejected_spoofing: number;
      no_fiscal_data: number;
      errors: number;
    };
  } | null;
  recent_receipts: NfInboxReceiptItem[];
}

interface NfInboxPollPayload {
  ok: boolean;
  configured: boolean;
  inbox_email: string;
  messages_scanned: number;
  processed: number;
  duplicates: number;
  unmatched_sender: number;
  rejected_spoofing: number;
  no_fiscal_data: number;
  errors: number;
  skipped_already_handled: number;
  duration_ms: number;
  zero_touch_drained_uids: string[];
  error?: string | null;
}

const NF_INBOX_STATUS_BADGE: Record<
  NfInboxReceiptItem['status'],
  { label: string; className: string }
> = {
  processed: {
    label: 'Processada',
    className: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  },
  duplicate_receipt: {
    label: 'Duplicada',
    className: 'border-slate-200 bg-slate-100 text-slate-700',
  },
  unmatched_sender: {
    label: 'Não cadastrado',
    className: 'border-amber-200 bg-amber-50 text-amber-800',
  },
  rejected_spoofing: {
    label: 'Quarentena',
    className: 'border-red-200 bg-red-50 text-red-800',
  },
  no_fiscal_data: {
    label: 'Sem nota',
    className: 'border-slate-200 bg-slate-50 text-slate-600',
  },
  processing: {
    label: 'Processando',
    className: 'border-blue-200 bg-blue-50 text-blue-800',
  },
  error: {
    label: 'Erro',
    className: 'border-red-200 bg-red-50 text-red-800',
  },
};

const NF_INBOX_METHOD_LABELS: Record<NfInboxReceiptItem['extraction_method'], string> = {
  xml_attachment: 'XML anexo',
  zip_xml_attachment: 'ZIP + XML',
  sefaz_url: 'URL SEFAZ',
  access_key_body: 'Chave 44d',
  pdf_text_key: 'Chave PDF',
  gemini_media_ocr: 'IA Mídia',
  none: '—',
};

const BRT_HOURS = Array.from({ length: 24 }, (_, h) => h);

const TRIGGER_LABELS: Record<PipelineRunRecord['trigger'], string> = {
  nfe_realtime: 'NF-e Tempo Real',
  daily_cron: 'Rotina Diária',
  manual_full: 'Manual (1 → 5)',
  manual_stage: 'Etapa Isolada',
};

function formatDateTimePtBr(iso: string | null | undefined): string {
  if (!iso) return 'Ainda não executado';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m ${rem}s`;
}

function formatStageMetricsInline(
  stage: 1 | 2 | 3 | 4 | 5,
  summary: Record<string, number | string | boolean | null> | null,
  activeNetworksCount?: number,
): string | null {
  if (!summary || Object.keys(summary).length === 0) return null;
  if (stage === 1) {
    const syncedOk = Number(summary.synced_ok ?? 0);
    const totalNetworks =
      typeof summary.networks_total === 'number' && summary.networks_total > 0
        ? summary.networks_total
        : typeof activeNetworksCount === 'number' && activeNetworksCount > 0
          ? activeNetworksCount
          : null;
    const networksLabel = totalNetworks
      ? `${syncedOk}/${totalNetworks} redes OK`
      : `${syncedOk} redes OK`;
    return `${networksLabel} · ${summary.total_paths ?? 0} caminhos`;
  }
  if (stage === 2) {
    const orphansPart =
      typeof summary.orphans_absorbed === 'number'
        ? `${summary.orphans_absorbed} órfãos absorvidos · `
        : '';
    return `${orphansPart}${summary.duplicate_groups ?? 0} grupos · ${summary.merged_count ?? 0} SKUs fundidos · ${summary.updated_depara_refs ?? 0} refs De-Para`;
  }
  if (stage === 3) {
    return `${summary.enriched ?? 0} nós enriquecidos · ${summary.mapped_departments ?? 0} deptos mapeados · ${summary.preserved_manual ?? 0} manuais preservados`;
  }
  if (stage === 4) {
    if (summary.store_sku_index_maintained === true) {
      const executed = Number(summary.networks_executed ?? 0);
      const totalNetworks =
        typeof summary.networks_total === 'number' && summary.networks_total > 0
          ? summary.networks_total
          : typeof activeNetworksCount === 'number' && activeNetworksCount > 0
            ? activeNetworksCount
            : null;
      const networksLabel = totalNetworks
        ? `${executed}/${totalNetworks} redes`
        : `${executed} redes`;
      return `${networksLabel} · ${Number(summary.sku_records_upserted ?? 0).toLocaleString('pt-BR')} SKUs indexados`;
    }
    if (summary.store_sku_index_delegated_to_nightly_slice === true) {
      return 'Delegado ao coletor noturno fatiado por rede';
    }
    return `${summary.eans_recovered ?? 0} EANs recuperados · ${summary.enriched_commercial ?? 0} enriquecidos (Vitrine: ${summary.enriched_store_catalog ?? 0} · OFF: ${summary.enriched_open_food_facts ?? 0})`;
  }
  return `${summary.audited_items ?? 0} auditados · ${summary.false_positives_cleared ?? 0} falsos positivos limpos · ${summary.closed_sessions_processed ?? 0} sessões · ${summary.depara_upserted ?? 0} De-Para`;
}

export function OperationsDiagnosticsTab({
  overview,
  health,
  loadingHealth,
  apiToken,
  onRefreshAll,
  onAuthFailure,
}: OperationsDiagnosticsTabProps) {
  // Estado do Orquestrador Hierárquico (Etapas 1 -> 5) & Automação
  const [pipelineStatus, setPipelineStatus] = useState<PipelineStatusPayload | null>(null);
  const [loadingPipeline, setLoadingPipeline] = useState<boolean>(false);
  const [pipelineError, setPipelineError] = useState<string | null>(null);
  const [savingAutomation, setSavingAutomation] = useState<boolean>(false);
  const [runningPipelineTarget, setRunningPipelineTarget] = useState<
    'full' | 'reprocess_preserving_curation' | 'sanitize_catalog' | 1 | 2 | 3 | 4 | 5 | null
  >(null);
  const [lastPipelineBanner, setLastPipelineBanner] = useState<{
    kind: 'success' | 'warning' | 'error';
    message: string;
  } | null>(null);

  // Saneamento idempotente do Catálogo Master
  const [sanitizeResult, setSanitizeResult] = useState<{
    duration_ms: number;
    total_scanned: number;
    updated_count: number;
    suffixes_cleaned: number;
    brands_cleaned: number;
    ai_names_generated: number;
    brands_extracted: number;
    weighable_marked_na: number;
    ready_count: number;
    pending_count: number;
    eligible_ean_count: number;
    manual_preserved: number;
  } | null>(null);
  const [sanitizeError, setSanitizeError] = useState<string | null>(null);

  // Área de Manutenção — Reset destrutivo controlado
  const [resetModalOpen, setResetModalOpen] = useState<boolean>(false);
  const [resetConfirmText, setResetConfirmText] = useState<string>('');
  const [resettingCatalog, setResettingCatalog] = useState<boolean>(false);
  const [resetFeedback, setResetFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Exportação & Documentação
  const [downloadingCriteria, setDownloadingCriteria] = useState<boolean>(false);
  const [codeInventoryAvailable, setCodeInventoryAvailable] = useState<boolean>(false);
  const [downloadingCodeInventory, setDownloadingCodeInventory] = useState<boolean>(false);
  const [exportFeedback, setExportFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Classificação em Lote AI-First + Re-enriquecimento Fontes Abertas
  const [runningScope, setRunningScope] = useState<'pending' | 'all' | 'reclassify_and_enrich' | null>(
    null,
  );
  const [confirmReclassifyAll, setConfirmReclassifyAll] = useState<boolean>(false);
  const [confirmReclassifyAndEnrich, setConfirmReclassifyAndEnrich] = useState<boolean>(false);
  const [stopping, setStopping] = useState<boolean>(false);
  const [progress, setProgress] = useState<BatchProgressState | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const stopRequestedRef = useRef<boolean>(false);

  // Recálculo Integral por Usuário
  const activeUserIds = overview?.kpis.active_user_ids ?? [];
  const [selectedUid, setSelectedUid] = useState<string>('');
  const [customUid, setCustomUid] = useState<string>('');
  const [recalculating, setRecalculating] = useState<boolean>(false);
  const [recalcResult, setRecalcResult] = useState<RecalculateUserResult | null>(null);
  const [recalcError, setRecalcError] = useState<string | null>(null);

  // Contingência: Reprocessamento NFC-e SP via API Infosimples
  const [infosimplesCompraId, setInfosimplesCompraId] = useState<string>('');
  const [infosimplesOnlyIncomplete, setInfosimplesOnlyIncomplete] = useState<boolean>(true);
  const [reprocessingInfosimples, setReprocessingInfosimples] = useState<boolean>(false);
  const [infosimplesResult, setInfosimplesResult] = useState<ReprocessSefazNfceResult | null>(null);
  const [infosimplesError, setInfosimplesError] = useState<string | null>(null);

  // Caixa Fiscal dedicada (nf.recompra@gmail.com)
  const [nfInboxStatus, setNfInboxStatus] = useState<NfInboxStatusPayload | null>(null);
  const [loadingNfInbox, setLoadingNfInbox] = useState<boolean>(false);
  const [pollingNfInbox, setPollingNfInbox] = useState<boolean>(false);
  const [nfInboxError, setNfInboxError] = useState<string | null>(null);
  const [nfInboxPollResult, setNfInboxPollResult] = useState<NfInboxPollPayload | null>(null);
  const [selectedNfReceipt, setSelectedNfReceipt] = useState<NfInboxReceiptItem | null>(null);

  const effectiveUid = (customUid.trim() || selectedUid || activeUserIds[0] || '').trim();
  const isSuperAdmin = (overview?.session.role ?? 'super_admin') === 'super_admin';
  const isConfirmedSuperAdmin = overview?.session.role === 'super_admin';
  const adminEmail = overview?.session.email ?? '';

  const buildHeaders = useCallback(
    (includeJson = true): Record<string, string> => {
      const headers: Record<string, string> = {};
      if (includeJson) headers['Content-Type'] = 'application/json';
      const trimmed = apiToken.trim();
      if (trimmed) headers.Authorization = `Bearer ${trimmed}`;
      if (adminEmail) headers['x-admin-email'] = adminEmail;
      return headers;
    },
    [adminEmail, apiToken],
  );

  useEffect(() => {
    if (!isConfirmedSuperAdmin) {
      setCodeInventoryAvailable(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    void fetch('/api/admin/code-inventory', {
      method: 'HEAD',
      credentials: 'same-origin',
      headers: buildHeaders(false),
      signal: controller.signal,
    })
      .then((res) => {
        if (!cancelled) {
          setCodeInventoryAvailable(res.ok);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCodeInventoryAvailable(false);
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [buildHeaders, isConfirmedSuperAdmin]);

  const fetchPipelineStatus = useCallback(async () => {
    setLoadingPipeline(true);
    setPipelineError(null);
    try {
      const res = await fetch('/api/admin/pipeline/status', {
        headers: buildHeaders(false),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json()) as Partial<PipelineStatusPayload> & {
        error?: { message?: string };
      };
      if (!res.ok || !data.ok) {
        setPipelineError(
          data.error?.message ?? 'Não foi possível carregar o status do Orquestrador Hierárquico.',
        );
        return;
      }
      setPipelineStatus(data as PipelineStatusPayload);
    } catch {
      setPipelineError('Falha de rede ao consultar GET /api/admin/pipeline/status.');
    } finally {
      setLoadingPipeline(false);
    }
  }, [buildHeaders, onAuthFailure]);

  const fetchNfInboxStatus = useCallback(async () => {
    if (!isSuperAdmin) return;
    setLoadingNfInbox(true);
    setNfInboxError(null);
    try {
      const res = await fetch('/api/admin/nf-inbox/status?limit=15', {
        headers: buildHeaders(false),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json()) as Partial<NfInboxStatusPayload> & {
        error?: { message?: string };
      };
      if (!res.ok || !data.ok || !data.config) {
        setNfInboxError(
          data.error?.message ?? 'Não foi possível consultar o status da caixa fiscal.',
        );
        return;
      }
      setNfInboxStatus(data as NfInboxStatusPayload);
    } catch {
      setNfInboxError('Falha de rede ao consultar GET /api/admin/nf-inbox/status.');
    } finally {
      setLoadingNfInbox(false);
    }
  }, [buildHeaders, isSuperAdmin, onAuthFailure]);

  const handlePollNfInbox = async () => {
    if (!isSuperAdmin || pollingNfInbox) return;
    setPollingNfInbox(true);
    setNfInboxError(null);
    setNfInboxPollResult(null);
    try {
      const res = await fetch('/api/admin/nf-inbox/poll', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({ drain_zero_touch: true }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json()) as Omit<Partial<NfInboxPollPayload>, 'error'> & {
        error?: string | { message?: string } | null;
      };
      if (!res.ok && !data.configured && data.ok !== true) {
        const msg =
          typeof data.error === 'string'
            ? data.error
            : (data.error?.message ?? `Erro HTTP ${res.status} ao verificar e-mails.`);
        setNfInboxError(msg);
        return;
      }
      setNfInboxPollResult(data as NfInboxPollPayload);
      await fetchNfInboxStatus();
      if ((data.processed ?? 0) > 0) {
        onRefreshAll();
      }
    } catch {
      setNfInboxError('Falha de rede ao acionar POST /api/admin/nf-inbox/poll.');
    } finally {
      setPollingNfInbox(false);
    }
  };

  useEffect(() => {
    void fetchPipelineStatus();
    void fetchNfInboxStatus();
  }, [fetchNfInboxStatus, fetchPipelineStatus, overview?.generated_at]);

  const handleUpdateAutomation = async (patch: {
    daily_auto_enabled?: boolean;
    daily_run_hour_brt?: number;
  }) => {
    if (!isSuperAdmin || savingAutomation) return;
    setSavingAutomation(true);
    setPipelineError(null);
    try {
      const res = await fetch('/api/admin/pipeline/run', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({
          action: 'update_settings',
          ...patch,
        }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        settings?: PipelineStatusPayload['settings'];
        error?: { message?: string };
      };
      if (!res.ok || !data.ok || !data.settings) {
        setPipelineError(
          data.error?.message ?? `Erro HTTP ${res.status} ao atualizar a rotina automática diária.`,
        );
        return;
      }
      setPipelineStatus((prev) => (prev ? { ...prev, settings: data.settings! } : prev));
    } catch {
      setPipelineError('Falha de conexão ao salvar configurações da rotina diária.');
    } finally {
      setSavingAutomation(false);
    }
  };

  const handleReprocessSefazNfce = async () => {
    if (!effectiveUid || reprocessingInfosimples) return;
    setReprocessingInfosimples(true);
    setInfosimplesError(null);
    setInfosimplesResult(null);
    try {
      const payload: Record<string, unknown> = {
        uid: effectiveUid,
        only_incomplete: infosimplesOnlyIncomplete,
        limit: 20,
      };
      const trimmedCompraId = infosimplesCompraId.trim();
      if (trimmedCompraId) {
        payload.compra_id = trimmedCompraId;
      }

      const res = await fetch('/api/admin/purchases/reprocess-sefaz-nfce', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify(payload),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json()) as Partial<ReprocessSefazNfceResult> & {
        error?: { message?: string };
      };
      if (!res.ok || !data.ok) {
        setInfosimplesError(
          data.error?.message ??
            `Erro HTTP ${res.status} ao reprocessar NFC-e SP via API Infosimples.`,
        );
        return;
      }
      setInfosimplesResult(data as ReprocessSefazNfceResult);
      onRefreshAll();
    } catch {
      setInfosimplesError(
        'Falha de conexão ao chamar POST /api/admin/purchases/reprocess-sefaz-nfce.',
      );
    } finally {
      setReprocessingInfosimples(false);
    }
  };

  const handleRunPipeline = async (target: 'full' | 1 | 2 | 3 | 4 | 5) => {
    if (!isSuperAdmin || runningPipelineTarget !== null) return;
    setRunningPipelineTarget(target);
    setLastPipelineBanner(null);
    setPipelineError(null);
    try {
      const body =
        target === 'full'
          ? { mode: 'full' }
          : { mode: 'stage', stage: target };
      const res = await fetch('/api/admin/pipeline/run', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify(body),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        run?: PipelineRunRecord;
        error?: { message?: string };
      };
      if (!res.ok || !data.ok || !data.run) {
        setLastPipelineBanner({
          kind: 'error',
          message:
            data.error?.message ?? `Erro HTTP ${res.status} ao executar o pipeline orquestrado.`,
        });
        return;
      }

      const run = data.run;
      const failedStages = run.stages.filter((s) => s.status === 'error');
      const label =
        target === 'full'
          ? 'Pipeline Completo (Etapas 1 → 5)'
          : `Etapa ${target} (${run.stages[0]?.title ?? ''})`;

      if (failedStages.length === 0) {
        setLastPipelineBanner({
          kind: 'success',
          message: `${label} concluído com sucesso em ${formatDurationMs(run.duration_ms)}.`,
        });
      } else {
        setLastPipelineBanner({
          kind: 'warning',
          message: `${label} finalizado com ${failedStages.length} etapa(s) com alerta em ${formatDurationMs(run.duration_ms)}: ${failedStages
            .map((s) => `Etapa ${s.stage} (${s.error ?? 'erro'})`)
            .join('; ')}.`,
        });
      }

      await fetchPipelineStatus();
      onRefreshAll();
    } catch {
      setLastPipelineBanner({
        kind: 'error',
        message: 'Falha de conexão ao acionar POST /api/admin/pipeline/run.',
      });
    } finally {
      setRunningPipelineTarget(null);
    }
  };

  const handleDownloadCriteriaMarkdown = async () => {
    if (downloadingCriteria || !isSuperAdmin) return;
    setDownloadingCriteria(true);
    setExportFeedback(null);
    try {
      const response = await fetch('/api/admin/taxonomy/criteria-markdown', {
        method: 'GET',
        headers: buildHeaders(false),
      });
      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        return;
      }
      const data = (await response.json()) as {
        ok?: boolean;
        filename?: string;
        markdown?: string;
        total_nodes?: number;
        error?: { message?: string };
      };
      if (!response.ok || !data.ok || typeof data.markdown !== 'string') {
        setExportFeedback({
          kind: 'error',
          message:
            data.error?.message ??
            `Erro HTTP ${response.status} ao gerar o documento de critérios da IA.`,
        });
        return;
      }

      const filename = data.filename || 'recompra-criterios-taxonomia-ia.md';
      const blob = new Blob([data.markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
      } finally {
        URL.revokeObjectURL(url);
      }

      setExportFeedback({
        kind: 'success',
        message: `Arquivo ${filename} exportado (${data.total_nodes ?? 0} nós canônicos e prompts ativos).`,
      });
    } catch {
      setExportFeedback({
        kind: 'error',
        message: 'Falha de conexão ao baixar os critérios e prompts de IA (.md).',
      });
    } finally {
      setDownloadingCriteria(false);
    }
  };

  const handleDownloadCodeInventoryMarkdown = async () => {
    if (downloadingCodeInventory || !isConfirmedSuperAdmin || !codeInventoryAvailable) return;
    setDownloadingCodeInventory(true);
    setExportFeedback(null);
    try {
      const response = await fetch('/api/admin/code-inventory', {
        method: 'GET',
        credentials: 'same-origin',
        headers: {
          ...buildHeaders(false),
          Accept: 'text/markdown, text/plain, application/json',
        },
      });
      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        return;
      }
      if (response.status === 404) {
        setCodeInventoryAvailable(false);
        setExportFeedback({
          kind: 'error',
          message: 'Raio-X do código indisponível neste ambiente.',
        });
        return;
      }
      if (!response.ok) {
        let errorMsg = `Erro HTTP ${response.status} ao gerar o Raio-X do código.`;
        try {
          const errPayload = (await response.json()) as { error?: { message?: string } };
          if (errPayload.error?.message) errorMsg = errPayload.error.message;
        } catch {
          // resposta não JSON
        }
        setExportFeedback({ kind: 'error', message: errorMsg });
        return;
      }

      const markdownText = await response.text();
      const contentDisposition = response.headers.get('content-disposition') ?? '';
      const filenameMatch = /filename="([^"]+)"/i.exec(contentDisposition);
      const todayUtc = new Date().toISOString().slice(0, 10);
      const safeFilename =
        filenameMatch?.[1]?.replace(/[^a-zA-Z0-9._-]/g, '') ||
        `recompra-core-raio-x-${todayUtc}.md`;

      const blob = new Blob([markdownText], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = safeFilename;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
      } finally {
        URL.revokeObjectURL(url);
      }

      setExportFeedback({
        kind: 'success',
        message: `Arquivo ${safeFilename} exportado com GEMINI.md e inventário atualizado de src/.`,
      });
    } catch {
      setExportFeedback({
        kind: 'error',
        message: 'Falha de conexão ao baixar o Raio-X do código (.md).',
      });
    } finally {
      setDownloadingCodeInventory(false);
    }
  };

  const handleRequestStop = () => {
    stopRequestedRef.current = true;
    setStopping(true);
  };

  const handleRunClassification = async (scope: 'pending' | 'all' | 'reclassify_and_enrich') => {
    setConfirmReclassifyAll(false);
    setConfirmReclassifyAndEnrich(false);
    setRunningScope(scope);
    setStopping(false);
    setBatchError(null);
    stopRequestedRef.current = false;

    const classifyApiScope: 'pending' | 'all' = scope === 'pending' ? 'pending' : 'all';
    const estimatedInitialTotal =
      scope === 'pending'
        ? Math.max(0, overview?.kpis.catalog_pending ?? 0)
        : Math.max(
            0,
            (overview?.kpis.catalog_total ?? 0) - (overview?.kpis.catalog_manual_override ?? 0),
          );
    const estimatedInitialBatches = Math.max(
      1,
      Math.ceil(estimatedInitialTotal / DEFAULT_BATCH_LIMIT),
    );

    setProgress({
      scope,
      phase: 'ai_classification',
      status: 'running',
      processedItems: 0,
      totalTarget: estimatedInitialTotal,
      currentBatch: 1,
      totalBatches: estimatedInitialBatches,
      aiClassified: 0,
      totalClassified: 0,
      failedCount: 0,
      sampleErrors: [],
      manualPreserved: overview?.kpis.catalog_manual_override ?? 0,
      usersSynced: 0,
      cyclesRecalculated: 0,
      eansRecovered: 0,
      storeCatalogEnriched: 0,
      bluesoftEnriched: 0,
      offEnriched: 0,
      offRejectedByGuard: 0,
      dimensionalFilled: 0,
      finishedAt: null,
    });

    let offset = 0;
    let batchNumber = 0;
    let initialTotalTarget = estimatedInitialTotal;
    let processedSoFar = 0;
    let totalAiClassified = 0;
    let totalClassified = 0;
    let totalFailed = 0;
    let totalManualPreserved = 0;
    let totalCyclesRecalculated = 0;
    let fallbackUsersSyncedMax = 0;
    const syncedUserIdSet = new Set<string>();
    const updatedCatalogIdSet = new Set<string>();
    const sampleErrorList: string[] = [];
    const seenSampleErrors = new Set<string>();
    const MAX_SAFETY_BATCHES = 200;

    try {
      while (batchNumber < MAX_SAFETY_BATCHES) {
        batchNumber += 1;

        setProgress((prev) =>
          prev
            ? {
                ...prev,
                status: 'running',
                currentBatch: batchNumber,
                totalBatches: Math.max(
                  batchNumber,
                  Math.ceil(Math.max(initialTotalTarget, processedSoFar) / DEFAULT_BATCH_LIMIT) || 1,
                ),
              }
            : prev,
        );

        const res = await fetch('/api/admin/curation/auto-classify', {
          method: 'POST',
          headers: buildHeaders(true),
          body: JSON.stringify({
            source: 'global_products_catalog',
            scope: classifyApiScope,
            dry_run: false,
            limit: DEFAULT_BATCH_LIMIT,
            offset,
            use_ai_fallback: true,
            skip_propagation: true,
          }),
        });

        const rawText = await res.text();
        let data: AutoClassifyBatchResponse | null = null;
        if (rawText.trim().length > 0) {
          try {
            data = JSON.parse(rawText) as AutoClassifyBatchResponse;
          } catch {
            data = null;
          }
        }

        const cleanRawSnippet = rawText
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 220);
        const serverErrorDetail =
          data?.error?.message?.trim() ||
          cleanRawSnippet ||
          res.statusText ||
          'Resposta inválida do servidor.';

        if (res.status === 401 || res.status === 403) {
          setProgress(null);
          setBatchError(`Erro [${res.status}]: ${serverErrorDetail}`);
          await onAuthFailure(res);
          return;
        }

        if (!res.ok || !data?.ok) {
          setBatchError(`Erro [${res.status}]: ${serverErrorDetail}`);
          setProgress((prev) =>
            prev
              ? {
                  ...prev,
                  status: 'error',
                  finishedAt: new Date().toLocaleTimeString('pt-BR', {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  }),
                }
              : prev,
          );
          return;
        }

        const processedInBatch = data.processedInBatch ?? 0;
        const batchTotalTarget = data.totalTarget ?? 0;

        if (batchNumber === 1) {
          initialTotalTarget = batchTotalTarget;
        } else if (scope === 'pending') {
          const exactCohortTotal = totalClassified + batchTotalTarget;
          initialTotalTarget = Math.max(initialTotalTarget, exactCohortTotal);
        } else {
          initialTotalTarget = Math.max(initialTotalTarget, batchTotalTarget);
        }

        processedSoFar += processedInBatch;

        const batchAiCount =
          data.stats?.ai_classified_count ?? data.summary?.ai_classified_count ?? 0;
        const batchClassifiedCount =
          data.succeededInBatch ??
          data.stats?.classified_count ??
          data.summary?.classified_count ??
          0;
        const batchFailedCount =
          data.failedInBatch ??
          data.stats?.failed_in_batch ??
          data.stats?.failed_count ??
          data.summary?.failed_in_batch ??
          data.summary?.failed_count ??
          0;
        const batchSampleErrors =
          data.sampleErrors ?? data.stats?.sample_errors ?? data.summary?.sample_errors ?? [];
        const batchManualPreserved =
          data.stats?.skipped_manual_override ?? data.summary?.skipped_manual_override ?? 0;
        const batchManualTotal = data.stats?.manual_override_total;
        const batchCycles =
          data.stats?.cycles_recalculated ??
          data.summary?.propagation?.cycles_recalculated ??
          0;
        const batchUsersSynced =
          data.stats?.users_synced ?? data.summary?.propagation?.users_synced ?? 0;

        totalAiClassified += batchAiCount;
        totalClassified += batchClassifiedCount;
        totalFailed += batchFailedCount;
        for (const errMsg of batchSampleErrors) {
          const cleanErr = String(errMsg).trim();
          if (!cleanErr || seenSampleErrors.has(cleanErr)) continue;
          seenSampleErrors.add(cleanErr);
          if (sampleErrorList.length < 8) {
            sampleErrorList.push(cleanErr);
          }
        }
        if (typeof batchManualTotal === 'number') {
          totalManualPreserved = Math.max(totalManualPreserved, batchManualTotal);
        } else {
          totalManualPreserved += batchManualPreserved;
        }
        totalCyclesRecalculated += batchCycles;
        fallbackUsersSyncedMax = Math.max(fallbackUsersSyncedMax, batchUsersSynced);

        for (const uid of data.stats?.synced_user_ids ?? []) {
          if (uid) syncedUserIdSet.add(uid);
        }
        for (const catalogId of data.updatedCatalogIds ?? []) {
          if (catalogId) updatedCatalogIdSet.add(catalogId);
        }

        const effectiveUsersSynced =
          syncedUserIdSet.size > 0 ? syncedUserIdSet.size : fallbackUsersSyncedMax;
        const effectiveTotalTarget = Math.max(initialTotalTarget, processedSoFar);
        const totalBatches = Math.max(
          batchNumber,
          effectiveTotalTarget > 0 ? Math.ceil(effectiveTotalTarget / DEFAULT_BATCH_LIMIT) : 1,
        );

        const isDone = data.done === true || processedInBatch === 0;
        const wasInterrupted = !isDone && stopRequestedRef.current;
        const willContinueToEnrichment =
          scope === 'reclassify_and_enrich' && isDone && !stopRequestedRef.current;

        setProgress({
          scope,
          phase: 'ai_classification',
          status:
            isDone && !willContinueToEnrichment
              ? 'completed'
              : wasInterrupted
                ? 'interrupted'
                : 'running',
          processedItems: processedSoFar,
          totalTarget: effectiveTotalTarget,
          currentBatch: batchNumber,
          totalBatches: isDone ? batchNumber : totalBatches,
          aiClassified: totalAiClassified,
          totalClassified,
          failedCount: totalFailed,
          sampleErrors: [...sampleErrorList],
          manualPreserved: totalManualPreserved,
          usersSynced: effectiveUsersSynced,
          cyclesRecalculated: totalCyclesRecalculated,
          eansRecovered: 0,
          storeCatalogEnriched: 0,
          bluesoftEnriched: 0,
          offEnriched: 0,
          offRejectedByGuard: 0,
          dimensionalFilled: 0,
          finishedAt:
            (isDone && !willContinueToEnrichment) || wasInterrupted
              ? new Date().toLocaleTimeString('pt-BR', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })
              : null,
        });

        if (isDone || wasInterrupted) {
          break;
        }

        offset = typeof data.nextOffset === 'number' ? data.nextOffset : offset + processedInBatch;
      }

      // Propagação única e consolidada para os usuários afetados (elimina N×M leituras por página)
      if (updatedCatalogIdSet.size > 0 && !stopRequestedRef.current) {
        const collectedIds = Array.from(updatedCatalogIdSet);
        const syncPayload =
          collectedIds.length <= 500
            ? { catalog_ids: collectedIds, dry_run: false }
            : { dry_run: false };
        const syncRes = await fetch('/api/admin/catalog/sync-users', {
          method: 'POST',
          headers: buildHeaders(true),
          body: JSON.stringify(syncPayload),
        });
        if (syncRes.ok) {
          const syncData = (await syncRes.json().catch(() => null)) as {
            ok?: boolean;
            propagation?: {
              users_synced?: number;
              cycles_recalculated?: number;
              users?: Array<{ uid?: string; expanded_items_updated?: number; cycles_recalculated?: number }>;
            };
          } | null;
          const prop = syncData?.propagation;
          if (prop) {
            totalCyclesRecalculated += prop.cycles_recalculated ?? 0;
            fallbackUsersSyncedMax = Math.max(fallbackUsersSyncedMax, prop.users_synced ?? 0);
            for (const u of prop.users ?? []) {
              if (u.uid && ((u.expanded_items_updated ?? 0) > 0 || (u.cycles_recalculated ?? 0) > 0)) {
                syncedUserIdSet.add(u.uid);
              }
            }
            const consolidatedUsersSynced =
              syncedUserIdSet.size > 0 ? syncedUserIdSet.size : fallbackUsersSyncedMax;
            setProgress((prev) =>
              prev
                ? {
                    ...prev,
                    usersSynced: consolidatedUsersSynced,
                    cyclesRecalculated: totalCyclesRecalculated,
                  }
                : prev,
            );
          }
        }
      }

      // Fase 2 (quando `scope === 'reclassify_and_enrich'`): re-enriquecimento não-destrutivo
      // com Fontes Abertas (Prioridade 1 Varejo -> Prioridade 1.5 Sandbox -> Prioridade 2 Bluesoft -> Prioridade 3 OFF com trava anti-ruído)
      // + preenchimento automático de `price_basis`, `unidade_efetiva` e `tamanho`, pulando SKUs já completos.
      if (scope === 'reclassify_and_enrich' && !stopRequestedRef.current) {
        const ENRICH_BATCH_LIMIT = 20;
        let enrichOffset = 0;
        let enrichBatchNumber = 0;
        let enrichProcessedSoFar = 0;
        let enrichTotalTarget = Math.max(1, initialTotalTarget);
        let totalEansRecovered = 0;
        let totalStoreEnriched = 0;
        let totalBluesoftEnriched = 0;
        let totalOffEnriched = 0;
        let totalOffRejected = 0;
        let totalDimensionalFilled = 0;
        const effectiveUsersSyncedFinal =
          syncedUserIdSet.size > 0 ? syncedUserIdSet.size : fallbackUsersSyncedMax;

        while (enrichBatchNumber < MAX_SAFETY_BATCHES) {
          enrichBatchNumber += 1;

          setProgress((prev) =>
            prev
              ? {
                  ...prev,
                  phase: 'open_source_enrichment',
                  status: 'running',
                  currentBatch: enrichBatchNumber,
                  totalBatches: Math.max(
                    enrichBatchNumber,
                    Math.ceil(Math.max(enrichTotalTarget, enrichProcessedSoFar) / ENRICH_BATCH_LIMIT) || 1,
                  ),
                }
              : prev,
          );

          const enrichRes = await fetch('/api/admin/catalog/enrich-missing-ean', {
            method: 'POST',
            headers: buildHeaders(true),
            body: JSON.stringify({
              force: false,
              only_missing_commercial: true,
              limit: ENRICH_BATCH_LIMIT,
              offset: enrichOffset,
            }),
          });

          if (enrichRes.status === 401 || enrichRes.status === 403) {
            setBatchError(`Erro [${enrichRes.status}]: acesso negado na fase de fontes abertas.`);
            await onAuthFailure(enrichRes);
            return;
          }

          const enrichData = (await enrichRes.json().catch(() => null)) as {
            ok?: boolean;
            total_eligible?: number;
            total_processed?: number;
            eans_recovered?: number;
            store_catalog_enriched?: number;
            bluesoft_cosmos_enriched?: number;
            open_food_facts_enriched?: number;
            off_rejected_by_guard?: number;
            dimensional_fields_filled?: number;
            manual_preserved?: number;
            next_offset?: number;
            done?: boolean;
            error?: { message?: string };
          } | null;

          if (!enrichRes.ok || !enrichData?.ok) {
            setBatchError(
              `Erro [${enrichRes.status}] na fase de fontes abertas: ${enrichData?.error?.message ?? 'Falha ao re-enriquecer catálogo.'}`,
            );
            setProgress((prev) =>
              prev
                ? {
                    ...prev,
                    phase: 'open_source_enrichment',
                    status: 'error',
                    finishedAt: new Date().toLocaleTimeString('pt-BR', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    }),
                  }
                : prev,
            );
            return;
          }

          const batchProcessed = enrichData.total_processed ?? 0;
          enrichTotalTarget = Math.max(
            enrichData.total_eligible ?? 0,
            enrichProcessedSoFar + batchProcessed,
          );
          enrichProcessedSoFar += batchProcessed;
          totalEansRecovered += enrichData.eans_recovered ?? 0;
          totalStoreEnriched += enrichData.store_catalog_enriched ?? 0;
          totalBluesoftEnriched += enrichData.bluesoft_cosmos_enriched ?? 0;
          totalOffEnriched += enrichData.open_food_facts_enriched ?? 0;
          totalOffRejected += enrichData.off_rejected_by_guard ?? 0;
          totalDimensionalFilled += enrichData.dimensional_fields_filled ?? 0;
          if (typeof enrichData.manual_preserved === 'number') {
            totalManualPreserved = Math.max(totalManualPreserved, enrichData.manual_preserved);
          }

          const enrichDone = enrichData.done === true || batchProcessed === 0;
          const enrichInterrupted = !enrichDone && stopRequestedRef.current;

          setProgress({
            scope,
            phase: 'open_source_enrichment',
            status: enrichDone ? 'completed' : enrichInterrupted ? 'interrupted' : 'running',
            processedItems: enrichProcessedSoFar,
            totalTarget: enrichTotalTarget,
            currentBatch: enrichBatchNumber,
            totalBatches: enrichDone
              ? enrichBatchNumber
              : Math.max(
                  enrichBatchNumber,
                  enrichTotalTarget > 0 ? Math.ceil(enrichTotalTarget / ENRICH_BATCH_LIMIT) : 1,
                ),
            aiClassified: totalAiClassified,
            totalClassified,
            failedCount: totalFailed,
            sampleErrors: [...sampleErrorList],
            manualPreserved: totalManualPreserved,
            usersSynced: effectiveUsersSyncedFinal,
            cyclesRecalculated: totalCyclesRecalculated,
            eansRecovered: totalEansRecovered,
            storeCatalogEnriched: totalStoreEnriched,
            bluesoftEnriched: totalBluesoftEnriched,
            offEnriched: totalOffEnriched,
            offRejectedByGuard: totalOffRejected,
            dimensionalFilled: totalDimensionalFilled,
            finishedAt:
              enrichDone || enrichInterrupted
                ? new Date().toLocaleTimeString('pt-BR', {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  })
                : null,
          });

          if (enrichDone || enrichInterrupted) {
            break;
          }

          enrichOffset =
            typeof enrichData.next_offset === 'number'
              ? enrichData.next_offset
              : enrichOffset + batchProcessed;
        }
      }

      onRefreshAll();
    } catch (error) {
      const detail =
        error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : 'Erro de rede desconhecido.';
      setBatchError(`Erro [rede]: ${detail}`);
      setProgress((prev) =>
        prev
          ? {
              ...prev,
              status: 'error',
              finishedAt: new Date().toLocaleTimeString('pt-BR', {
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              }),
            }
          : prev,
      );
    } finally {
      stopRequestedRef.current = false;
      setStopping(false);
      setRunningScope(null);
    }
  };

  const handleRecalculateUser = async () => {
    if (!effectiveUid) {
      setRecalcError('Selecione ou informe o UID do usuário para recalcular.');
      return;
    }

    setRecalculating(true);
    setRecalcError(null);
    setRecalcResult(null);

    try {
      const res = await fetch('/api/core/recalculate-user', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({ uid: effectiveUid }),
      });

      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }

      const data = (await res.json()) as Partial<RecalculateUserResult> & {
        ok?: boolean;
        error?: { message?: string };
      };

      if (!res.ok || !data.ok) {
        setRecalcError(data.error?.message ?? 'Não foi possível recalcular os itens do usuário.');
        return;
      }

      setRecalcResult({
        uid: data.uid ?? effectiveUid,
        purchases_scanned: data.purchases_scanned ?? 0,
        expanded_items_rebuilt: data.expanded_items_rebuilt ?? 0,
        expanded_items_removed: data.expanded_items_removed ?? 0,
        product_groups_recalculated: data.product_groups_recalculated ?? 0,
        stale_metrics_removed: data.stale_metrics_removed ?? 0,
        user_preferences_preserved: data.user_preferences_preserved ?? 0,
        basal_v6_profile_found: data.basal_v6_profile_found,
        basal_metrics_initialized: data.basal_metrics_initialized,
        basal_blocked_zero_count: data.basal_blocked_zero_count,
        real_cycle_prioritized_count: data.real_cycle_prioritized_count,
        ...(data.session_feedback ? { session_feedback: data.session_feedback } : {}),
        duration_ms: data.duration_ms ?? 0,
      });
      onRefreshAll();
    } catch {
      setRecalcError('Erro de rede ao acionar o recálculo do usuário.');
    } finally {
      setRecalculating(false);
    }
  };

  const RESET_CONFIRMATION_PHRASE = 'RESETAR BASE CATALOGO';

  useEffect(() => {
    if (!resetModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !resettingCatalog) {
        setResetModalOpen(false);
        setResetConfirmText('');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [resetModalOpen, resettingCatalog]);

  const handleReprocessPreservingCuration = async () => {
    setRunningPipelineTarget('reprocess_preserving_curation');
    setPipelineError(null);
    setLastPipelineBanner(null);

    try {
      const res = await fetch('/api/admin/pipeline/reprocess-preserving-curation', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({}),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }

      const data = (await res.json()) as {
        ok?: boolean;
        cleanup?: {
          total_scanned: number;
          taxonomy_cleared: number;
          commercial_cleared: number;
          manual_taxonomy_preserved: number;
          manual_commercial_preserved: number;
          sefaz_eans_preserved: number;
        };
        run?: PipelineRunRecord;
        error?: { message?: string };
      };

      if (!res.ok || !data.ok || !data.run) {
        setPipelineError(
          data.error?.message ?? 'Não foi possível executar o reprocessamento preservando curadoria.',
        );
        return;
      }

      const c = data.cleanup;
      const preservedSummary = c
        ? ` Curadoria preservada: ${c.manual_taxonomy_preserved} taxonomia manual, ${c.manual_commercial_preserved} comercial manual e ${c.sefaz_eans_preserved} EANs SEFAZ (${c.taxonomy_cleared} classificações e ${c.commercial_cleared} enriquecimentos automáticos limpos).`
        : '';
      const hasErrors = data.run.status !== 'ok';
      setLastPipelineBanner({
        kind: hasErrors ? 'warning' : 'success',
        message: `Reprocessamento preservando curadoria concluído em ${formatDurationMs(data.run.duration_ms)}.${preservedSummary}`,
      });

      await fetchPipelineStatus();
      onRefreshAll();
    } catch {
      setPipelineError('Erro de rede ao reprocessar catálogo preservando curadoria.');
    } finally {
      setRunningPipelineTarget(null);
    }
  };

  const handleSanitizeMasterCatalog = async () => {
    setRunningPipelineTarget('sanitize_catalog');
    setSanitizeError(null);
    setSanitizeResult(null);

    try {
      const res = await fetch('/api/admin/pipeline/sanitize-catalog', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({ useAi: true, batchLimit: 80 }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }

      const data = (await res.json()) as {
        ok?: boolean;
        duration_ms?: number;
        total_scanned?: number;
        updated_count?: number;
        suffixes_cleaned?: number;
        brands_cleaned?: number;
        ai_names_generated?: number;
        brands_extracted?: number;
        weighable_marked_na?: number;
        ready_count?: number;
        pending_count?: number;
        eligible_ean_count?: number;
        manual_preserved?: number;
        error?: { message?: string };
      };

      if (!res.ok || !data.ok) {
        setSanitizeError(
          data.error?.message ?? 'Não foi possível concluir o saneamento do Catálogo Master.',
        );
        return;
      }

      setSanitizeResult({
        duration_ms: data.duration_ms ?? 0,
        total_scanned: data.total_scanned ?? 0,
        updated_count: data.updated_count ?? 0,
        suffixes_cleaned: data.suffixes_cleaned ?? 0,
        brands_cleaned: data.brands_cleaned ?? 0,
        ai_names_generated: data.ai_names_generated ?? 0,
        brands_extracted: data.brands_extracted ?? 0,
        weighable_marked_na: data.weighable_marked_na ?? 0,
        ready_count: data.ready_count ?? 0,
        pending_count: data.pending_count ?? 0,
        eligible_ean_count: data.eligible_ean_count ?? 0,
        manual_preserved: data.manual_preserved ?? 0,
      });

      await fetchPipelineStatus();
      onRefreshAll();
    } catch {
      setSanitizeError('Erro de rede ao executar o saneamento do Catálogo Master.');
    } finally {
      setRunningPipelineTarget(null);
    }
  };

  const handleConfirmResetCatalogAndSimulations = async () => {
    if (resetConfirmText.trim() !== RESET_CONFIRMATION_PHRASE) return;
    setResettingCatalog(true);
    setResetFeedback(null);

    try {
      const res = await fetch('/api/admin/pipeline/reset-catalog-and-simulations', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({ confirmation: RESET_CONFIRMATION_PHRASE }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }

      const data = (await res.json()) as {
        ok?: boolean;
        total_deleted?: number;
        deleted_by_collection?: Record<string, number>;
        error?: { message?: string };
      };

      if (!res.ok || !data.ok) {
        setResetFeedback({
          kind: 'error',
          message:
            data.error?.message ?? 'Não foi possível concluir o reset de catálogo e simulações.',
        });
        return;
      }

      setResetModalOpen(false);
      setResetConfirmText('');
      setResetFeedback({
        kind: 'success',
        message: `Reset concluído: ${data.total_deleted ?? 0} registros de catálogo e simulações removidos. Acessos super_admin (RBAC) e os 88 nós da taxonomia oficial permaneceram intactos.`,
      });
      await fetchPipelineStatus();
      onRefreshAll();
    } catch {
      setResetFeedback({
        kind: 'error',
        message: 'Erro de rede ao executar o reset de catálogo e simulações.',
      });
    } finally {
      setResettingCatalog(false);
    }
  };

  const firestoreOk = health?.firestore.ok ?? overview?.kpis.firestore_ok ?? false;
  const geminiOk = health?.gemini.ok ?? overview?.kpis.gemini_ok ?? false;
  const geminiModel = health?.gemini.model ?? overview?.kpis.gemini_model ?? 'gemini-3.5-flash-lite';

  const progressPercent = progress
    ? progress.totalTarget > 0
      ? Math.min(100, Math.round((progress.processedItems / progress.totalTarget) * 100))
      : progress.status === 'completed'
        ? 100
        : 0
    : 0;

  const dailyAutoEnabled = pipelineStatus?.settings.daily_auto_enabled ?? true;
  const dailyRunHourBrt = pipelineStatus?.settings.daily_run_hour_brt ?? 4;
  const stages = pipelineStatus?.stages ?? [];
  const recentRuns = pipelineStatus?.recent_runs ?? [];

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Operações & Diagnóstico
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Orquestrador hierárquico do catálogo (Etapas 1 → 5), automações em tempo real e diária,
            saúde da nuvem e recálculo integral.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            onRefreshAll();
            void fetchPipelineStatus();
          }}
          disabled={loadingHealth || loadingPipeline}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${loadingHealth || loadingPipeline ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>Atualizar diagnóstico</span>
        </button>
      </div>

      {/* Seção dedicada de Manutenção de Taxonomia & Propagação (Fase C) */}
      <TaxonomyMaintenancePanel
        apiToken={apiToken}
        adminEmail={adminEmail}
        isSuperAdmin={isSuperAdmin}
        activeUserIds={activeUserIds}
        onRefreshAll={onRefreshAll}
        onAuthFailure={onAuthFailure}
      />

      {/* Painel de Automação: Gatilho NF-e Tempo Real + Rotina Automática Diária */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Card 1: Gatilho Automático na Entrada de NF-e */}
        <div className="lg:col-span-5 rounded-xl border border-slate-200 bg-white p-5 flex flex-col justify-between gap-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-800 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1">
                <Zap className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                <span>Gatilho Automático na Entrada de NF-e: Ativo</span>
              </div>
            </div>
            <p className="text-xs text-slate-500 leading-relaxed">
              Toda nova nota fiscal ingerida dispara automaticamente, sem bloquear o retorno HTTP:
              deduplicação/vinculação de SKU, classificação canônica ({geminiModel}) +
              auto-enriquecimento do nó e recuperação de EAN pela rede emissora com trava rígida de
              plausibilidade.
            </p>
          </div>

          <div className="rounded-lg border border-slate-100 bg-slate-50/80 px-3.5 py-2.5 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">Última nota processada:</span>
              <span className="font-mono font-semibold text-slate-800 tabular-nums">
                {formatDateTimePtBr(pipelineStatus?.realtime_nfe.last_processed_at)}
              </span>
            </div>
            {pipelineStatus?.realtime_nfe.last_summary && (
              <p className="text-[11px] text-slate-600 tabular-nums">
                Itens: <strong>{String(pipelineStatus.realtime_nfe.last_summary.classified_items ?? 0)}</strong>{' '}
                · EANs recuperados:{' '}
                <strong>{String(pipelineStatus.realtime_nfe.last_summary.eans_recovered ?? 0)}</strong>{' '}
                · Enriquecidos:{' '}
                <strong>
                  {String(pipelineStatus.realtime_nfe.last_summary.commercial_enriched ?? 0)}
                </strong>
              </p>
            )}
          </div>
        </div>

        {/* Card 2: Rotina Automática Diária + Botão Mestre */}
        <div className="lg:col-span-7 rounded-xl border border-slate-200 bg-white p-5 flex flex-col justify-between gap-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <CalendarClock className="h-4 w-4 text-slate-700" aria-hidden="true" />
                <h2 className="text-sm font-semibold text-slate-900">Rotina Automática Diária</h2>
              </div>
              <p className="text-xs text-slate-500">
                Executa a esteira completa (Etapas 1 → 5) no máximo 1 vez ao dia via agendador
                interno ou <code className="font-mono text-[11px]">POST /api/cron/daily-pipeline</code>.
              </p>
            </div>

            {/* Switch Ativo / Pausado + Seletor de horário BRT */}
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                role="switch"
                aria-checked={dailyAutoEnabled}
                disabled={!isSuperAdmin || savingAutomation}
                onClick={() =>
                  void handleUpdateAutomation({ daily_auto_enabled: !dailyAutoEnabled })
                }
                className={`inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50 cursor-pointer ${
                  dailyAutoEnabled
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                    : 'border-slate-300 bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    dailyAutoEnabled ? 'bg-emerald-600' : 'bg-slate-400'
                  }`}
                  aria-hidden="true"
                />
                <span>{dailyAutoEnabled ? 'Ativo' : 'Pausado'}</span>
              </button>

              <div className="inline-flex items-center gap-1.5">
                <label
                  htmlFor="daily-run-hour-brt"
                  className="text-[11px] font-medium text-slate-600"
                >
                  Horário:
                </label>
                <select
                  id="daily-run-hour-brt"
                  value={dailyRunHourBrt}
                  disabled={!isSuperAdmin || savingAutomation}
                  onChange={(e) =>
                    void handleUpdateAutomation({
                      daily_run_hour_brt: Number(e.target.value),
                    })
                  }
                  className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs font-medium text-slate-900 focus:border-slate-900 focus:outline-none disabled:opacity-50"
                >
                  {BRT_HOURS.map((hour) => (
                    <option key={hour} value={hour}>
                      {String(hour).padStart(2, '0')}:00 BRT
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3.5">
            <div className="flex items-center gap-2 text-xs text-slate-600">
              <Clock className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
              <span>
                Última execução diária:{' '}
                <strong className="font-mono text-slate-800">
                  {formatDateTimePtBr(pipelineStatus?.settings.last_daily_run_at)}
                </strong>
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!isSuperAdmin || runningPipelineTarget !== null}
                onClick={() => void handleReprocessPreservingCuration()}
                title="Limpa classificações automáticas e reexecuta a esteira mantendo todas as curadorias manuais e EANs da SEFAZ"
                className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-semibold text-slate-800 whitespace-nowrap hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer"
              >
                <RotateCcw
                  className={`h-3.5 w-3.5 ${
                    runningPipelineTarget === 'reprocess_preserving_curation' ? 'animate-spin' : ''
                  }`}
                  aria-hidden="true"
                />
                <span>
                  {runningPipelineTarget === 'reprocess_preserving_curation'
                    ? 'Reprocessando...'
                    : 'Reprocessar mantendo curadoria'}
                </span>
              </button>

              <button
                type="button"
                disabled={!isSuperAdmin || runningPipelineTarget !== null}
                onClick={() => void handleRunPipeline('full')}
                title="Executa em sequência as Etapas 1 a 5 do catálogo"
                className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer"
              >
                {runningPipelineTarget === 'full' ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {runningPipelineTarget === 'full'
                    ? 'Executando Etapas 1 → 5...'
                    : 'Rodar Etapas 1 → 5 agora'}
                </span>
              </button>
            </div>
          </div>

          <p className="text-[11px] text-slate-500">
            <strong>Rodar Etapas 1 → 5 agora</strong> atualiza a esteira completa;{' '}
            <strong>Reprocessar mantendo curadoria</strong> refaz apenas itens automáticos preservando curadorias manuais e EANs da SEFAZ.
          </p>
        </div>
      </div>

      {/* Saneamento Único e Idempotente do Catálogo Master */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 max-w-2xl">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-slate-700" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-slate-900">Sanear Catálogo Master</h2>
            </div>
            <p className="text-xs text-slate-500">
              Remove sufixos &quot;(kg)&quot; indevidos, limpa marcas genéricas, gera nomes limpos via IA e recalcula o status &quot;Pronto&quot; e elegibilidade de EAN preservando curadorias manuais.
            </p>
          </div>

          <button
            type="button"
            disabled={!isSuperAdmin || runningPipelineTarget !== null}
            onClick={() => void handleSanitizeMasterCatalog()}
            className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer"
          >
            {runningPipelineTarget === 'sanitize_catalog' ? (
              <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>
              {runningPipelineTarget === 'sanitize_catalog'
                ? 'Saneando Catálogo Master...'
                : 'Sanear Catálogo Master'}
            </span>
          </button>
        </div>

        {sanitizeError && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800"
          >
            {sanitizeError}
          </div>
        )}

        {sanitizeResult && (
          <div
            role="status"
            className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-4 text-xs text-emerald-950 space-y-2.5"
          >
            <div className="flex items-center justify-between font-semibold">
              <span>
                Saneamento concluído: {sanitizeResult.updated_count} de {sanitizeResult.total_scanned} SKUs atualizados
              </span>
              <span className="font-mono text-[11px] text-emerald-800">
                {formatDurationMs(sanitizeResult.duration_ms)}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8 tabular-nums">
              <div>
                <span className="block text-[11px] text-emerald-800">Prontos</span>
                <strong>{sanitizeResult.ready_count}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Pendentes</span>
                <strong>{sanitizeResult.pending_count}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Sufixos limpos</span>
                <strong>{sanitizeResult.suffixes_cleaned}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Marcas limpas</span>
                <strong>{sanitizeResult.brands_cleaned}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Nomes IA</span>
                <strong>{sanitizeResult.ai_names_generated}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Marcas extraídas</span>
                <strong>{sanitizeResult.brands_extracted}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Elegíveis EAN</span>
                <strong>{sanitizeResult.eligible_ean_count}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Manuais intactos</span>
                <strong>{sanitizeResult.manual_preserved}</strong>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Esteira Hierárquica Numerada (Etapas 1 -> 5) */}
      <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Esteira Hierárquica do Catálogo (Etapas 1 → 5)
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Ordem estrita de dependência: primeiro atualiza árvores e unifica duplicatas, depois
              enriquece taxonomia e EANs, e encerra auditando falsos positivos e retroalimentando
              sessões fechadas.
            </p>
          </div>
          {pipelineStatus?.settings.last_full_run_at && (
            <span className="font-mono text-[11px] text-slate-500">
              Última esteira completa: {formatDateTimePtBr(pipelineStatus.settings.last_full_run_at)}
            </span>
          )}
        </div>

        {pipelineError && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800"
          >
            {pipelineError}
          </div>
        )}

        {lastPipelineBanner && (
          <div
            role={lastPipelineBanner.kind === 'error' ? 'alert' : 'status'}
            className={`flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-xs font-medium ${
              lastPipelineBanner.kind === 'error'
                ? 'border-red-200 bg-red-50 text-red-800'
                : lastPipelineBanner.kind === 'warning'
                  ? 'border-amber-200 bg-amber-50 text-amber-900'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-800'
            }`}
          >
            <span>{lastPipelineBanner.message}</span>
            <button
              type="button"
              onClick={() => setLastPipelineBanner(null)}
              className="shrink-0 underline underline-offset-2 cursor-pointer"
            >
              Fechar
            </button>
          </div>
        )}

        <ol className="space-y-3">
          {stages.map((item) => {
            const isRunningThis =
              runningPipelineTarget === item.stage || runningPipelineTarget === 'full';
            const activeNetworksCount =
              pipelineStatus?.active_networks?.length ?? overview?.networks?.length ?? 0;
            const metricsText = formatStageMetricsInline(
              item.stage,
              item.last_summary,
              activeNetworksCount,
            );

            return (
              <li
                key={item.stage}
                className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-slate-50/50 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex items-start gap-3.5 min-w-0">
                  <div
                    className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg font-display text-sm font-bold tabular-nums ${
                      isRunningThis
                        ? 'bg-slate-900 text-white'
                        : item.pending_count === 0
                          ? 'bg-emerald-100 text-emerald-900 border border-emerald-200'
                          : 'bg-white text-slate-900 border border-slate-300'
                    }`}
                  >
                    {item.stage}
                  </div>

                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">
                        Etapa {item.stage} — {item.title}
                      </h3>
                      <span
                        className={`inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                          item.pending_count > 0
                            ? 'border-amber-200 bg-amber-50 text-amber-900'
                            : 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        }`}
                      >
                        {item.pending_count > 0
                          ? `${item.pending_count} ${item.pendingLabel}`
                          : 'Em dia'}
                      </span>
                    </div>

                    <p className="text-xs text-slate-600">{item.shortDescription}</p>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500">
                      <span>
                        Última execução:{' '}
                        <strong className="font-mono text-slate-700">
                          {formatDateTimePtBr(item.last_run_at)}
                        </strong>
                      </span>
                      {metricsText && (
                        <span className="font-mono text-slate-600 tabular-nums">{metricsText}</span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="shrink-0 flex items-center justify-end">
                  <button
                    type="button"
                    disabled={!isSuperAdmin || runningPipelineTarget !== null}
                    onClick={() => void handleRunPipeline(item.stage)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:border-slate-900 hover:bg-slate-900 hover:text-white disabled:opacity-50 transition-colors cursor-pointer"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${isRunningThis ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span>
                      {runningPipelineTarget === item.stage
                        ? `Rodando Etapa ${item.stage}...`
                        : `Rodar Etapa ${item.stage}`}
                    </span>
                  </button>
                </div>
              </li>
            );
          })}

          {stages.length === 0 && !loadingPipeline && (
            <li className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-500">
              Conecte seu token de administrador para visualizar e operar a Esteira Hierárquica.
            </li>
          )}
        </ol>

        {/* Histórico recente (`pipeline_runs`) */}
        {recentRuns.length > 0 && (
          <div className="border-t border-slate-200 pt-4 space-y-2.5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Execuções Recentes (pipeline_runs)
            </h3>
            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-[11px] font-semibold text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="px-3 py-2">Gatilho</th>
                    <th className="px-3 py-2">Escopo</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2">Início</th>
                    <th className="px-3 py-2 text-right">Duração</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {recentRuns.slice(0, 6).map((run) => (
                    <tr key={run.id} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2 font-medium text-slate-800">
                        {TRIGGER_LABELS[run.trigger] ?? run.trigger}
                      </td>
                      <td className="px-3 py-2 text-slate-600">
                        {run.mode === 'full'
                          ? 'Completo (Etapas 1 → 5)'
                          : run.mode === 'realtime'
                            ? `NF-e (${String(run.summary.issuer_network ?? 'externa')})`
                            : `Etapa ${run.target_stage ?? '—'}`}
                      </td>
                      <td className="px-3 py-2">
                        <span
                          className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                            run.status === 'ok'
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                              : run.status === 'partial_error'
                                ? 'border-amber-200 bg-amber-50 text-amber-800'
                                : 'border-red-200 bg-red-50 text-red-700'
                          }`}
                        >
                          {run.status === 'ok'
                            ? 'Concluído'
                            : run.status === 'partial_error'
                              ? 'Parcial'
                              : 'Erro'}
                        </span>
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-600 tabular-nums">
                        {formatDateTimePtBr(run.started_at)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-[11px] text-slate-600 tabular-nums">
                        {formatDurationMs(run.duration_ms)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Exportação & Documentação (agrupado separadamente da esteira operacional) */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <FileText className="h-4 w-4 text-slate-600" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-slate-900">Exportação & Documentação</h2>
            </div>
            <p className="text-xs text-slate-500">
              Ferramentas somente-leitura para auditoria de critérios taxonômicos, regras comerciais
              e prompts ativos de IA ({geminiModel}).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isConfirmedSuperAdmin && codeInventoryAvailable && (
              <button
                type="button"
                onClick={() => void handleDownloadCodeInventoryMarkdown()}
                disabled={downloadingCodeInventory}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 cursor-pointer"
                title="Baixar Raio-X completo de src/ + GEMINI.md (exclusivo Super Admin)"
              >
                <FileCode2
                  className={`h-3.5 w-3.5 ${downloadingCodeInventory ? 'animate-pulse' : ''}`}
                  aria-hidden="true"
                />
                <span>
                  {downloadingCodeInventory
                    ? 'Gerando Raio-X...'
                    : 'Baixar Raio-X do Código (.md)'}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() => void handleDownloadCriteriaMarkdown()}
              disabled={!isSuperAdmin || downloadingCriteria}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <Download
                className={`h-3.5 w-3.5 ${downloadingCriteria ? 'animate-pulse' : ''}`}
                aria-hidden="true"
              />
              <span>
                {downloadingCriteria
                  ? 'Gerando Markdown...'
                  : 'Baixar Critérios & Prompt IA (.md)'}
              </span>
            </button>
          </div>
        </div>

        {exportFeedback && (
          <div
            role={exportFeedback.kind === 'error' ? 'alert' : 'status'}
            className={`rounded-lg border px-3.5 py-2 text-xs font-medium ${
              exportFeedback.kind === 'error'
                ? 'border-red-200 bg-red-50 text-red-800'
                : 'border-emerald-200 bg-emerald-50 text-emerald-800'
            }`}
          >
            {exportFeedback.message}
          </div>
        )}
      </div>

      {/* Semáforo de Saúde: Firebase & Gemini IA */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="flex items-start justify-between gap-4 rounded-xl border border-slate-200 bg-white p-5">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Database className="h-4 w-4 text-slate-500" aria-hidden="true" />
              <h2>Firebase Firestore</h2>
            </div>
            <p className="font-mono text-xs text-slate-500">
              {health?.firestore.project_id ?? overview?.project_id ?? 'zinc-shard-226315'}
            </p>
            <p className="font-mono text-[11px] text-slate-400">
              DB: {health?.firestore.database_id ?? overview?.database_id ?? '—'}
              {typeof health?.firestore.latency_ms === 'number'
                ? ` · ${health.firestore.latency_ms} ms`
                : ''}
            </p>
          </div>

          <div
            className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-semibold ${
              firestoreOk
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                : 'border-red-200 bg-red-50 text-red-700'
            }`}
          >
            {firestoreOk ? (
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{firestoreOk ? 'Conectado' : 'Indisponível'}</span>
          </div>
        </div>

        <div className="flex items-start justify-between gap-4 rounded-xl border border-slate-200 bg-white p-5">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Cpu className="h-4 w-4 text-slate-500" aria-hidden="true" />
              <h2>Gemini IA (Motor AI-First)</h2>
            </div>
            <p className="font-mono text-xs text-slate-500">Modelo ativo: {geminiModel}</p>
            <p className="text-[11px] text-slate-400">
              {health?.gemini.status_label ?? overview?.kpis.gemini_status_label ?? 'Verificando...'}
            </p>
          </div>

          <div
            className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-semibold ${
              geminiOk
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                : 'border-red-200 bg-red-50 text-red-700'
            }`}
          >
            {geminiOk ? (
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{geminiOk ? 'Ativo' : 'Indisponível'}</span>
          </div>
        </div>
      </div>

      {/* Execução em Lote: Motor Unificado AI-First */}
      <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-5">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Classificação em Lote — Motor Unificado AI-First ({geminiModel})
          </h2>
          <p className="mt-1 text-xs text-slate-500">
            Processa itens em lotes paginados de {DEFAULT_BATCH_LIMIT} itens com Gemini, preserva
            curadorias manuais (<code className="font-mono">manual_override: true</code>), mantém{' '}
            <code className="font-mono">gpc</code> isolado e propaga automaticamente para todos os
            usuários afetados.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3.5 flex flex-col justify-between gap-2.5">
            <p className="text-[11px] text-slate-600">
              Classifica apenas itens sem categoria ou com pendência taxonômica e propaga aos usuários.
            </p>
            <button
              type="button"
              onClick={() => void handleRunClassification('pending')}
              disabled={runningScope !== null}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
            >
              {runningScope === 'pending' ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>
                {runningScope === 'pending'
                  ? 'Classificando pendentes...'
                  : 'Classificar pendentes (IA)'}
              </span>
            </button>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3.5 flex flex-col justify-between gap-2.5">
            <p className="text-[11px] text-slate-600">
              Reclassifica itens automáticos com IA e reconsulta vitrines/fontes abertas mantendo curadorias manuais.
            </p>
            {!confirmReclassifyAndEnrich ? (
              <button
                type="button"
                onClick={() => {
                  setConfirmReclassifyAll(false);
                  setConfirmReclassifyAndEnrich(true);
                }}
                disabled={!isSuperAdmin || runningScope !== null}
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-900 bg-white px-3.5 py-2 text-xs font-semibold text-slate-900 hover:bg-slate-900 hover:text-white disabled:opacity-50 transition-colors cursor-pointer"
              >
                {runningScope === 'reclassify_and_enrich' ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {runningScope === 'reclassify_and_enrich'
                    ? 'Reclassificando e buscando vitrines...'
                    : 'Reclassificar e atualizar vitrines'}
                </span>
              </button>
            ) : (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs">
                <span className="text-amber-950">Confirmar reclassificação + vitrines nos destravados?</span>
                <button
                  type="button"
                  onClick={() => void handleRunClassification('reclassify_and_enrich')}
                  className="font-semibold text-amber-900 underline underline-offset-2 hover:text-amber-950 cursor-pointer"
                >
                  Confirmar
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmReclassifyAndEnrich(false)}
                  className="text-slate-600 hover:text-slate-900 cursor-pointer"
                >
                  Cancelar
                </button>
              </div>
            )}
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3.5 flex flex-col justify-between gap-2.5">
            <p className="text-[11px] text-slate-600">
              Reavalia apenas a taxonomia por IA em todos os itens destravados, sem consultar vitrines externas.
            </p>
            {!confirmReclassifyAll ? (
              <button
                type="button"
                onClick={() => {
                  setConfirmReclassifyAndEnrich(false);
                  setConfirmReclassifyAll(true);
                }}
                disabled={runningScope !== null}
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
              >
                <span>
                  {runningScope === 'all'
                    ? 'Reclassificando taxonomia...'
                    : 'Reclassificar só taxonomia (IA)'}
                </span>
              </button>
            ) : (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs">
                <span className="text-amber-950">Reclassificar taxonomia mantendo curadorias manuais?</span>
                <button
                  type="button"
                  onClick={() => void handleRunClassification('all')}
                  className="font-semibold text-amber-900 underline underline-offset-2 hover:text-amber-950 cursor-pointer"
                >
                  Confirmar
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmReclassifyAll(false)}
                  className="text-slate-600 hover:text-slate-900 cursor-pointer"
                >
                  Cancelar
                </button>
              </div>
            )}
          </div>
        </div>

        {batchError && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800"
          >
            {batchError}
          </div>
        )}

        {progress && (
          <div
            aria-live="polite"
            className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <p className="text-xs font-semibold text-slate-900 tabular-nums">
                  {progress.status === 'running'
                    ? `${
                        progress.scope === 'reclassify_and_enrich'
                          ? progress.phase === 'ai_classification'
                            ? 'Fase 1/2 (IA Fiscal): '
                            : 'Fase 2/2 (Fontes Abertas + Dimensões): '
                          : ''
                      }Processando ${progress.processedItems} de ${progress.totalTarget} itens · Lote ${progress.currentBatch} de ${progress.totalBatches}`
                    : progress.status === 'completed'
                      ? progress.totalTarget === 0
                        ? 'Nenhum item pendente para processar'
                        : `Concluído: ${progress.processedItems} de ${progress.totalTarget} itens · ${progress.currentBatch} ${progress.currentBatch === 1 ? 'lote' : 'lotes'}`
                      : progress.status === 'interrupted'
                        ? `Interrompido após lote ${progress.currentBatch} de ${progress.totalBatches} · ${progress.processedItems} de ${progress.totalTarget} itens processados`
                        : `Erro durante o lote ${progress.currentBatch} de ${progress.totalBatches}`}
                </p>
                <p className="text-[11px] text-slate-500">
                  Escopo:{' '}
                  {progress.scope === 'reclassify_and_enrich'
                    ? 'Reclassificação IA + Re-enriquecimento Fontes Abertas (destravados)'
                    : progress.scope === 'all'
                      ? 'Reclassificação geral (IA)'
                      : 'Pendentes e anomalias'}
                  {progress.finishedAt ? ` · Finalizado às ${progress.finishedAt}` : ''}
                </p>
              </div>

              <div className="flex items-center gap-3">
                <span className="font-mono text-sm font-bold tabular-nums text-slate-900">
                  {progressPercent}%
                </span>

                {progress.status === 'running' && (
                  <button
                    type="button"
                    onClick={handleRequestStop}
                    disabled={stopping}
                    className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:border-red-300 hover:bg-red-50 hover:text-red-700 disabled:opacity-50 transition-colors cursor-pointer"
                  >
                    <Square className="h-3 w-3" aria-hidden="true" />
                    <span>{stopping ? 'Interrompendo...' : 'Interromper'}</span>
                  </button>
                )}
              </div>
            </div>

            <div
              role="progressbar"
              aria-valuenow={progressPercent}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Progresso da classificação em lote"
              className="h-2 w-full overflow-hidden rounded bg-slate-200"
            >
              <div
                className={`h-full transition-all duration-300 ${
                  progress.status === 'completed'
                    ? 'bg-emerald-600'
                    : progress.status === 'interrupted'
                      ? 'bg-amber-600'
                      : progress.status === 'error'
                        ? 'bg-red-600'
                        : 'bg-slate-900'
                }`}
                style={{ width: `${progressPercent}%` }}
              />
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <p className="text-[11px] text-slate-500">Classificados por IA</p>
                <p className="mt-1 font-display text-xl font-bold tabular-nums text-slate-900">
                  {progress.aiClassified}
                </p>
              </div>
              <div
                className={`rounded-lg border p-3 ${
                  progress.failedCount > 0
                    ? 'border-red-200 bg-red-50'
                    : 'border-slate-200 bg-white'
                }`}
              >
                <p
                  className={`text-[11px] ${
                    progress.failedCount > 0 ? 'text-red-700 font-medium' : 'text-slate-500'
                  }`}
                >
                  Falhas na IA
                </p>
                <p
                  className={`mt-1 font-display text-xl font-bold tabular-nums ${
                    progress.failedCount > 0 ? 'text-red-700' : 'text-slate-900'
                  }`}
                >
                  {progress.failedCount}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <p className="text-[11px] text-slate-500">Curadorias preservadas</p>
                <p className="mt-1 font-display text-xl font-bold tabular-nums text-slate-900">
                  {progress.manualPreserved}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <p className="text-[11px] text-slate-500">Usuários sincronizados</p>
                <p className="mt-1 font-display text-xl font-bold tabular-nums text-emerald-700">
                  {progress.usersSynced}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <p className="text-[11px] text-slate-500">Ciclos recalculados</p>
                <p className="mt-1 font-display text-xl font-bold tabular-nums text-slate-900">
                  {progress.cyclesRecalculated}
                </p>
              </div>
            </div>

            {progress.scope === 'reclassify_and_enrich' && (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-6 border-t border-slate-200 pt-3">
                <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                  <p className="text-[10px] text-slate-500">EANs recuperados</p>
                  <p className="mt-0.5 font-display text-base font-bold tabular-nums text-emerald-700">
                    {progress.eansRecovered}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                  <p className="text-[10px] text-slate-500">1. Vitrine Redes</p>
                  <p className="mt-0.5 font-display text-base font-bold tabular-nums text-indigo-700">
                    {progress.storeCatalogEnriched}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                  <p className="text-[10px] text-slate-500">2. Bluesoft</p>
                  <p className="mt-0.5 font-display text-base font-bold tabular-nums text-violet-700">
                    {progress.bluesoftEnriched}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                  <p className="text-[10px] text-slate-500">3. Open Food Facts</p>
                  <p className="mt-0.5 font-display text-base font-bold tabular-nums text-sky-700">
                    {progress.offEnriched}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                  <p className="text-[10px] text-slate-500">OFF bloqueados (ruído)</p>
                  <p className="mt-0.5 font-display text-base font-bold tabular-nums text-amber-700">
                    {progress.offRejectedByGuard}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                  <p className="text-[10px] text-slate-500">Dimensão/Tamanho</p>
                  <p className="mt-0.5 font-display text-base font-bold tabular-nums text-slate-900">
                    {progress.dimensionalFilled}
                  </p>
                </div>
              </div>
            )}

            {(progress.failedCount > 0 || progress.sampleErrors.length > 0) && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 space-y-2"
              >
                <div className="flex items-center gap-2 text-xs font-semibold text-red-800">
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>
                    {progress.failedCount}{' '}
                    {progress.failedCount === 1
                      ? 'item falhou na classificação com IA'
                      : 'itens falharam na classificação com IA'}
                  </span>
                </div>
                {progress.sampleErrors.length > 0 && (
                  <ul className="space-y-1 pl-6 list-disc text-[11px] text-red-800 font-mono break-words">
                    {progress.sampleErrors.map((errMsg, idx) => (
                      <li key={`${idx}-${errMsg.slice(0, 24)}`}>{errMsg}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Gatilho Operacional: Recálculo Integral por Usuário */}
      <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Recálculo Integral por Usuário (POST /api/core/recalculate-user)
          </h2>
          <p className="mt-1 text-xs text-slate-500">
            Reconstrói <code className="font-mono">users/{'{uid}'}/itens_expandidos</code> e
            recalcula todos os ciclos/previsões a partir das compras restantes (removendo itens
            órfãos de compras excluídas e mantendo <code className="font-mono">global_products_catalog</code>{' '}
            intacto).
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          {activeUserIds.length > 0 && (
            <div className="space-y-1">
              <label htmlFor="recalc-uid-select" className="block text-xs font-medium text-slate-700">
                Usuário ativo descoberto
              </label>
              <select
                id="recalc-uid-select"
                value={selectedUid || activeUserIds[0] || ''}
                onChange={(e) => {
                  setSelectedUid(e.target.value);
                  setCustomUid('');
                }}
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
              >
                {activeUserIds.map((uid) => (
                  <option key={uid} value={uid}>
                    {uid}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="flex-1 min-w-[220px] space-y-1">
            <label htmlFor="recalc-uid-input" className="block text-xs font-medium text-slate-700">
              Ou informar UID manualmente
            </label>
            <input
              id="recalc-uid-input"
              type="text"
              value={customUid}
              onChange={(e) => setCustomUid(e.target.value)}
              placeholder={activeUserIds[0] || 'Ex.: uid_usuario_01'}
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:bg-white focus:outline-none"
            />
          </div>

          <button
            type="button"
            onClick={() => void handleRecalculateUser()}
            disabled={recalculating || !effectiveUid}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-900 bg-white px-4 py-2 text-xs font-semibold text-slate-900 hover:bg-slate-900 hover:text-white disabled:opacity-50 transition-colors cursor-pointer"
          >
            <RotateCcw
              className={`h-3.5 w-3.5 ${recalculating ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{recalculating ? 'Recalculando...' : 'Recalcular usuário'}</span>
          </button>
        </div>

        {recalcError && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800"
          >
            {recalcError}
          </div>
        )}

        {recalcResult && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-4 text-xs text-emerald-950 space-y-2">
            <div className="flex items-center justify-between font-semibold">
              <span>
                Recálculo concluído para <code className="font-mono">{recalcResult.uid}</code>
              </span>
              <span className="font-mono text-[11px] text-emerald-800">
                {recalcResult.duration_ms} ms
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6 tabular-nums">
              <div>
                <span className="block text-[11px] text-emerald-800">Compras lidas</span>
                <strong>{recalcResult.purchases_scanned}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Itens reconstruídos</span>
                <strong>{recalcResult.expanded_items_rebuilt}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Órfãos removidos</span>
                <strong>{recalcResult.expanded_items_removed}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Ciclos recalculados</span>
                <strong>{recalcResult.product_groups_recalculated}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Métricas limpas</span>
                <strong>{recalcResult.stale_metrics_removed}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-emerald-800">Prefs preservadas</span>
                <strong>{recalcResult.user_preferences_preserved}</strong>
              </div>
            </div>
            {recalcResult.basal_v6_profile_found && (
              <p className="border-t border-emerald-200/80 pt-2 text-[11px] text-emerald-900 tabular-nums">
                Perfil Basal v6 integrado: {recalcResult.basal_metrics_initialized ?? 0} previsões
                basais inicializadas (horizonte 8 sem.) ·{' '}
                {recalcResult.real_cycle_prioritized_count ?? 0} ciclos reais priorizados (&ge;2
                compras) · {recalcResult.basal_blocked_zero_count ?? 0} nós bloqueados por nota 0.
              </p>
            )}
            {recalcResult.session_feedback && (
              <p className="border-t border-emerald-200/80 pt-2 text-[11px] text-emerald-900">
                Retroalimentação de sessões: {recalcResult.session_feedback.closed_sessions_processed}{' '}
                sessões fechadas · {recalcResult.session_feedback.depara_upserted} vínculos De-Para ·{' '}
                {recalcResult.session_feedback.taxonomy_paths_incorporated} trilhas departamentais
                incorporadas.
              </p>
            )}
          </div>
        )}

        {/* Contingência discreta: Reprocessamento de NFC-e SP incompletas via API Infosimples */}
        <div className="border-t border-slate-200 pt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold text-slate-800">
                Contingência Fiscal — Reprocessar NFC-e SP via Infosimples
              </h3>
              <p className="mt-0.5 text-[11px] text-slate-500">
                Preenche emitente real, <code className="font-mono">cEAN</code>,{' '}
                <code className="font-mono">NCM</code> e descontos em notas NFC-e SP (35/65) salvas
                incompletas e enfileira reconciliação Zero-Touch (unificação{' '}
                <code className="font-mono">sku_*</code> → <code className="font-mono">GTIN</code>,
                itens expandidos e previsões).
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[200px] flex-1 max-w-xs space-y-1">
              <label
                htmlFor="infosimples-compra-id"
                className="block text-[11px] font-medium text-slate-600"
              >
                ID da compra específico (opcional)
              </label>
              <input
                id="infosimples-compra-id"
                type="text"
                value={infosimplesCompraId}
                onChange={(e) => setInfosimplesCompraId(e.target.value)}
                placeholder="Deixe vazio para varrer notas do UID"
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:bg-white focus:outline-none"
              />
            </div>

            <label className="inline-flex items-center gap-2 pb-1.5 text-xs text-slate-700 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={infosimplesOnlyIncomplete}
                onChange={(e) => setInfosimplesOnlyIncomplete(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
              />
              <span>Somente incompletas</span>
            </label>

            <button
              type="button"
              onClick={() => void handleReprocessSefazNfce()}
              disabled={reprocessingInfosimples || !effectiveUid}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-slate-50 px-3.5 py-1.5 text-xs font-medium text-slate-800 hover:border-slate-900 hover:bg-slate-900 hover:text-white disabled:opacity-50 transition-colors cursor-pointer"
            >
              <FileText
                className={`h-3.5 w-3.5 ${reprocessingInfosimples ? 'animate-pulse' : ''}`}
                aria-hidden="true"
              />
              <span>
                {reprocessingInfosimples
                  ? 'Consultando Infosimples...'
                  : 'Reprocessar NFC-e SP (Infosimples)'}
              </span>
            </button>
          </div>

          {infosimplesError && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
            >
              {infosimplesError}
            </div>
          )}

          {infosimplesResult && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-800 space-y-1.5">
              <div className="flex items-center justify-between font-medium">
                <span>
                  Reprocessamento NFC-e SP concluído para{' '}
                  <code className="font-mono">{infosimplesResult.uid}</code>
                </span>
                <span className="font-mono text-[11px] text-slate-500">
                  {infosimplesResult.duration_ms} ms
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6 tabular-nums text-[11px]">
                <div>
                  <span className="block text-slate-500">Notas lidas</span>
                  <strong>{infosimplesResult.purchases_scanned}</strong>
                </div>
                <div>
                  <span className="block text-slate-500">Elegíveis</span>
                  <strong>{infosimplesResult.eligible_found}</strong>
                </div>
                <div>
                  <span className="block text-slate-500">Reprocessadas</span>
                  <strong>{infosimplesResult.receipts_succeeded}</strong>
                </div>
                <div>
                  <span className="block text-slate-500">Emitentes corrigidos</span>
                  <strong>{infosimplesResult.emitters_updated}</strong>
                </div>
                <div>
                  <span className="block text-slate-500">EANs descobertos</span>
                  <strong>{infosimplesResult.gtins_discovered}</strong>
                </div>
                <div>
                  <span className="block text-slate-500">SKUs tocados</span>
                  <strong>{infosimplesResult.catalog_docs_touched}</strong>
                </div>
              </div>
              {infosimplesResult.zero_touch_job_id && (
                <p className="text-[11px] text-emerald-800">
                  Reconciliação Zero-Touch enfileirada:{' '}
                  <code className="font-mono">{infosimplesResult.zero_touch_job_id}</code>
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Caixa Fiscal (nf.recompra@gmail.com) — Observabilidade e Verificação Manual (RBAC super_admin) */}
      <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 max-w-2xl">
            <div className="flex flex-wrap items-center gap-2">
              <Mail className="h-4 w-4 text-slate-700 shrink-0" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-slate-900">
                Caixa Fiscal ({nfInboxStatus?.config.inbox_email ?? 'nf.recompra@gmail.com'})
              </h2>
              {nfInboxStatus ? (
                <span
                  className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                    nfInboxStatus.config.configured
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                      : 'border-amber-200 bg-amber-50 text-amber-800'
                  }`}
                >
                  {nfInboxStatus.config.configured ? 'Configurada' : 'Não configurada'}
                </span>
              ) : null}
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              Ingestão automática de NF-e e NFC-e encaminhadas pelos usuários cadastrados (XML, ZIP,
              URL/chave SEFAZ ou PDF/foto), com deduplicação entre canais e acionamento imediato do
              pipeline Zero-Touch.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!isSuperAdmin || loadingNfInbox}
              onClick={() => void fetchNfInboxStatus()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loadingNfInbox ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Atualizar</span>
            </button>

            <button
              type="button"
              disabled={!isSuperAdmin || pollingNfInbox}
              onClick={() => void handlePollNfInbox()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer"
            >
              <Play
                className={`h-3.5 w-3.5 ${pollingNfInbox ? 'animate-pulse' : ''}`}
                aria-hidden="true"
              />
              <span>{pollingNfInbox ? 'Verificando caixa...' : 'Verificar e-mails agora'}</span>
            </button>
          </div>
        </div>

        {nfInboxStatus && !nfInboxStatus.config.configured && (
          <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3.5 py-2.5 text-xs text-amber-900">
            Credenciais OAuth dedicadas da caixa ainda não foram definidas no ambiente do servidor (
            <span className="font-mono">
              {nfInboxStatus.config.missing_env_vars.join(', ')}
            </span>
            ). O servidor segue operando normalmente e o botão voltará a importar assim que forem
            configuradas.
          </div>
        )}

        {nfInboxError && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800"
          >
            {nfInboxError}
          </div>
        )}

        {nfInboxPollResult && (
          <div
            role="status"
            className={`rounded-lg border px-3.5 py-2.5 text-xs ${
              nfInboxPollResult.ok
                ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
                : 'border-red-200 bg-red-50 text-red-800'
            }`}
          >
            {!nfInboxPollResult.configured ? (
              <span>
                Verificação ignorada: caixa fiscal ainda sem credenciais OAuth configuradas.
              </span>
            ) : nfInboxPollResult.ok ? (
              <span>
                Varredura concluída em{' '}
                <strong className="font-mono">{formatDurationMs(nfInboxPollResult.duration_ms)}</strong>:{' '}
                <strong>{nfInboxPollResult.messages_scanned}</strong> lidos ·{' '}
                <strong>{nfInboxPollResult.processed}</strong> importados ·{' '}
                <strong>{nfInboxPollResult.duplicates}</strong> duplicados ·{' '}
                <strong>{nfInboxPollResult.unmatched_sender}</strong> não cadastrados ·{' '}
                <strong>{nfInboxPollResult.rejected_spoofing}</strong> quarentena ·{' '}
                <strong>{nfInboxPollResult.errors}</strong> erros.
              </span>
            ) : (
              <span>
                Falha na varredura: {nfInboxPollResult.error ?? 'erro desconhecido'}.
              </span>
            )}
          </div>
        )}

        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-7 text-xs">
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2">
            <span className="block text-[11px] text-slate-500">Última varredura</span>
            <strong className="text-slate-900 font-medium">
              {formatDateTimePtBr(nfInboxStatus?.state?.last_poll_at)}
            </strong>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 tabular-nums">
            <span className="block text-[11px] text-slate-500">Processadas</span>
            <strong className="text-emerald-700 font-semibold">
              {nfInboxStatus?.state?.totals.processed ?? 0}
            </strong>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 tabular-nums">
            <span className="block text-[11px] text-slate-500">Duplicadas</span>
            <strong className="text-slate-700 font-semibold">
              {nfInboxStatus?.state?.totals.duplicates ?? 0}
            </strong>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 tabular-nums">
            <span className="block text-[11px] text-slate-500">Não cadastradas</span>
            <strong className="text-amber-700 font-semibold">
              {nfInboxStatus?.state?.totals.unmatched_sender ?? 0}
            </strong>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 tabular-nums">
            <span className="block text-[11px] text-slate-500">Quarentena</span>
            <strong className="text-red-700 font-semibold">
              {nfInboxStatus?.state?.totals.rejected_spoofing ?? 0}
            </strong>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 tabular-nums">
            <span className="block text-[11px] text-slate-500">Sem nota</span>
            <strong className="text-slate-600 font-semibold">
              {nfInboxStatus?.state?.totals.no_fiscal_data ?? 0}
            </strong>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 tabular-nums">
            <span className="block text-[11px] text-slate-500">Erros</span>
            <strong className="text-red-700 font-semibold">
              {nfInboxStatus?.state?.totals.errors ?? 0}
            </strong>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs">
            <h3 className="font-semibold text-slate-800">
              Últimos e-mails auditados (<code className="font-mono">inbound_email_receipts</code>)
            </h3>
            <span className="text-[11px] text-slate-500">
              Clique em uma linha para inspecionar o documento completo
            </span>
          </div>

          {nfInboxStatus && nfInboxStatus.recent_receipts.length > 0 ? (
            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="min-w-full divide-y divide-slate-200 text-xs">
                <thead className="bg-slate-50 text-[11px] font-semibold text-slate-600">
                  <tr>
                    <th className="px-3 py-2 text-left">Recebido</th>
                    <th className="px-3 py-2 text-left">Remetente</th>
                    <th className="px-3 py-2 text-left">Status</th>
                    <th className="px-3 py-2 text-left">Extração</th>
                    <th className="px-3 py-2 text-left">Compra / Itens</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {nfInboxStatus.recent_receipts.map((rec) => {
                    const badge = NF_INBOX_STATUS_BADGE[rec.status] ?? NF_INBOX_STATUS_BADGE.error;
                    return (
                      <tr
                        key={rec.id}
                        onClick={() => setSelectedNfReceipt(rec)}
                        className="hover:bg-slate-50 cursor-pointer transition-colors"
                      >
                        <td className="px-3 py-2 whitespace-nowrap text-slate-600 tabular-nums">
                          {formatDateTimePtBr(rec.received_at ?? rec.created_at)}
                        </td>
                        <td className="px-3 py-2 max-w-[200px] truncate text-slate-800 font-mono text-[11px]">
                          {rec.from_email ?? '—'}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap text-slate-600">
                          {NF_INBOX_METHOD_LABELS[rec.extraction_method] ?? rec.extraction_method}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap text-slate-700 font-mono text-[11px]">
                          {rec.compra_id
                            ? `${rec.compra_id.slice(0, 22)}${rec.compra_id.length > 22 ? '…' : ''} (${rec.items_count})`
                            : rec.error
                              ? rec.error.slice(0, 36)
                              : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="rounded-lg border border-dashed border-slate-200 bg-slate-50/50 px-3.5 py-3 text-xs text-slate-500">
              Nenhum e-mail registrado em <code className="font-mono">inbound_email_receipts</code>{' '}
              até o momento.
            </p>
          )}
        </div>
      </div>

      {/* Área de Manutenção — Ações Destrutivas Isoladas (RBAC super_admin) */}
      <div className="rounded-xl border border-red-200 bg-white p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 max-w-2xl">
            <div className="flex items-center gap-2 text-red-700">
              <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-slate-900">Área de Manutenção</h2>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              Apaga catálogo, caches de preço, histórico de execuções e simulações de teste, mantendo intactos os acessos <code className="font-mono">super_admin</code> e todos os nós ativos da <code className="font-mono">product_taxonomy</code>.
            </p>
          </div>

          <button
            type="button"
            disabled={!isSuperAdmin || resettingCatalog || runningPipelineTarget !== null}
            onClick={() => {
              setResetConfirmText('');
              setResetFeedback(null);
              setResetModalOpen(true);
            }}
            className="inline-flex items-center gap-2 rounded-lg border border-red-300 bg-white px-4 py-2 text-xs font-semibold text-red-700 whitespace-nowrap hover:bg-red-50 disabled:opacity-50 transition-colors cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Resetar catálogo e simulações</span>
          </button>
        </div>

        {resetFeedback && (
          <div
            role={resetFeedback.kind === 'error' ? 'alert' : 'status'}
            className={`rounded-lg border px-4 py-3 text-xs font-medium ${
              resetFeedback.kind === 'error'
                ? 'border-red-200 bg-red-50 text-red-800'
                : 'border-emerald-200 bg-emerald-50 text-emerald-800'
            }`}
          >
            {resetFeedback.message}
          </div>
        )}
      </div>

      {/* Modal de Confirmação Explícita para Reset de Catálogo e Simulações */}
      {resetModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          onClick={() => {
            if (!resettingCatalog) {
              setResetModalOpen(false);
              setResetConfirmText('');
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="reset-catalog-modal-title"
            className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2 text-red-700">
                <ShieldAlert className="h-5 w-5 shrink-0" aria-hidden="true" />
                <h3 id="reset-catalog-modal-title" className="text-base font-semibold text-slate-900">
                  Confirmar reset da base de catálogo e simulações
                </h3>
              </div>
              <button
                type="button"
                aria-label="Fechar modal"
                disabled={resettingCatalog}
                onClick={() => {
                  setResetModalOpen(false);
                  setResetConfirmText('');
                }}
                className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-2 text-xs text-slate-600 leading-relaxed">
              <p>
                Esta ação remove permanentemente os documentos do catálogo (
                <code className="font-mono">global_products_catalog</code>), execuções do pipeline e
                simulações/compras administrativas de teste.
              </p>
              <p className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-emerald-900">
                <strong>Mantidos intactos:</strong> contas e papéis RBAC (
                <code className="font-mono">super_admin</code>) e todos os nós oficiais ativos de{' '}
                <code className="font-mono">product_taxonomy</code>.
              </p>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="reset-confirmation-input"
                className="block text-xs font-medium text-slate-700"
              >
                Digite <code className="font-mono font-semibold text-red-700">{RESET_CONFIRMATION_PHRASE}</code>{' '}
                para habilitar a confirmação:
              </label>
              <input
                id="reset-confirmation-input"
                type="text"
                autoComplete="off"
                value={resetConfirmText}
                onChange={(e) => setResetConfirmText(e.target.value)}
                placeholder={RESET_CONFIRMATION_PHRASE}
                disabled={resettingCatalog}
                className="w-full rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-red-600 focus:bg-white focus:outline-none focus:ring-2 focus:ring-red-200"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={resettingCatalog}
                onClick={() => {
                  setResetModalOpen(false);
                  setResetConfirmText('');
                }}
                className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={resettingCatalog || resetConfirmText.trim() !== RESET_CONFIRMATION_PHRASE}
                onClick={() => void handleConfirmResetCatalogAndSimulations()}
                className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-40 transition-colors cursor-pointer"
              >
                {resettingCatalog ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{resettingCatalog ? 'Resetando...' : 'Confirmar reset'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Modal de Inspeção Completa de E-mail Fiscal (1 clique) */}
      {selectedNfReceipt && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          onClick={() => setSelectedNfReceipt(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="nf-receipt-detail-title"
            className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-xl border border-slate-200 bg-white p-6 shadow-xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-0.5">
                <h3 id="nf-receipt-detail-title" className="text-sm font-semibold text-slate-900">
                  Auditoria de E-mail Fiscal
                </h3>
                <p className="font-mono text-[11px] text-slate-500">
                  inbound_email_receipts/{selectedNfReceipt.id}
                </p>
              </div>
              <button
                type="button"
                aria-label="Fechar detalhes do e-mail"
                onClick={() => setSelectedNfReceipt(null)}
                className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 text-xs">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
                <span className="block text-[11px] text-slate-500">Remetente</span>
                <span className="font-mono text-slate-900 break-all">
                  {selectedNfReceipt.from_email ?? '—'}
                </span>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
                <span className="block text-[11px] text-slate-500">UID associado</span>
                <span className="font-mono text-slate-900 break-all">
                  {selectedNfReceipt.uid ?? 'Não vinculado'}
                </span>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
                <span className="block text-[11px] text-slate-500">Autenticação (SPF/DKIM/DMARC)</span>
                <span className="font-mono text-slate-900">
                  {selectedNfReceipt.auth_verdict} (spf={selectedNfReceipt.auth_spf ?? '-'}, dkim=
                  {selectedNfReceipt.auth_dkim ?? '-'}, dmarc={selectedNfReceipt.auth_dmarc ?? '-'})
                </span>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
                <span className="block text-[11px] text-slate-500">Chave de acesso (44d)</span>
                <span className="font-mono text-slate-900 break-all">
                  {selectedNfReceipt.chave_acesso ?? '—'}
                </span>
              </div>
            </div>

            <div className="space-y-1">
              <span className="text-[11px] font-semibold text-slate-600">
                Documento completo (JSON)
              </span>
              <pre className="max-h-72 overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-3 font-mono text-[11px] text-slate-100">
                {JSON.stringify(selectedNfReceipt, null, 2)}
              </pre>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
