import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  Layers,
  Play,
  Radio,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Store,
} from 'lucide-react';
import { ArchitectureFlowDiagram } from './ArchitectureFlowDiagram.tsx';
import { RecordDetailDrawer } from './RecordDetailDrawer.tsx';
import type { UsageTelemetrySummary } from '../../services/usageTelemetryService.ts';
import type { UsageTelemetrySummaryResponse } from '../../functions/usageTelemetryRoutes.ts';
import type {
  CatalogMasterRow,
  ConsoleTabId,
  GovernanceOverviewData,
  HealthApiResponse,
} from './types.ts';

interface ControlPanelTabProps {
  overview: GovernanceOverviewData | null;
  health: HealthApiResponse | null;
  loading: boolean;
  apiToken: string;
  adminEmail?: string;
  onRefresh: () => void;
  onNavigate: (tab: ConsoleTabId) => void;
  onOpenUserJourney?: () => void;
  onOpenCurationItem: (item: CatalogMasterRow) => void;
  onAuthFailure: (response: Response) => Promise<void>;
}

function formatShortDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Sem registro';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ControlPanelTab({
  overview,
  health,
  loading,
  apiToken,
  adminEmail,
  onRefresh,
  onNavigate,
  onOpenUserJourney,
  onOpenCurationItem,
  onAuthFailure,
}: ControlPanelTabProps) {
  const [tableView, setTableView] = useState<'pending_skus' | 'zero_touch_jobs'>('pending_skus');
  const [drainingQueue, setDrainingQueue] = useState<boolean>(false);
  const [drainFeedback, setDrainFeedback] = useState<string | null>(null);
  const [usageSummary, setUsageSummary] = useState<UsageTelemetrySummary | null>(null);
  const [inspectedRecord, setInspectedRecord] = useState<{
    record: Record<string, unknown>;
    title?: string;
    subtitle?: string;
    catalogRow?: CatalogMasterRow;
  } | null>(null);

  const [runningNetworkSlug, setRunningNetworkSlug] = useState<string | null>(null);
  const effectiveAdminEmail = adminEmail?.trim() || overview?.session?.email?.trim() || '';
  const isSuperAdmin = (overview?.session?.role ?? 'super_admin') === 'super_admin';

  useEffect(() => {
    let cancelled = false;
    const headers: Record<string, string> = { Accept: 'application/json' };
    const trimmed = apiToken.trim();
    if (trimmed) headers.Authorization = `Bearer ${trimmed}`;
    if (effectiveAdminEmail) headers['X-Admin-Email'] = effectiveAdminEmail;

    void fetch('/api/admin/usage-telemetry/summary?days=30', {
      credentials: 'same-origin',
      headers,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: Partial<UsageTelemetrySummaryResponse> | null) => {
        if (!cancelled && body?.ok && body.summary) {
          setUsageSummary(body.summary);
        }
      })
      .catch(() => {
        // Telemetria em lote é complementar; não bloqueia o Painel de Controle
      });

    return () => {
      cancelled = true;
    };
  }, [apiToken, effectiveAdminEmail, overview?.generated_at]);

  const funnel = overview?.analytics?.funnel;
  const queue = overview?.analytics?.operations_pulse.zero_touch_queue;
  const daily = overview?.analytics?.operations_pulse.daily_pipeline;
  const networks = overview?.networks ?? [];

  const firestoreOk = health ? health.firestore.ok : (overview?.kpis.firestore_ok ?? false);
  const firestoreLatency = health?.firestore.latency_ms ?? null;
  const geminiOk = health ? health.gemini.ok : (overview?.kpis.gemini_ok ?? false);
  const geminiModel = health?.gemini.model || overview?.kpis.gemini_model || 'gemini-3.5-flash-lite';

  const queueActiveCount = (queue?.pending ?? 0) + (queue?.processing ?? 0);
  const queueFailedCount = queue?.failed ?? 0;
  const pendingCurationCount = overview?.kpis.catalog_pending ?? 0;
  const criticalAnomalies = overview?.anomalies.critical ?? 0;
  const totalAnomalies = overview?.anomalies.total ?? 0;

  const pendingCatalogRows = useMemo(() => {
    const rows = overview?.datasets.catalog_master ?? [];
    return rows
      .filter((row) => row.needs_review || row.critical_anomaly || row.anomaly_reasons.length > 0)
      .slice(0, 12);
  }, [overview]);

  const recentJobs = useMemo(() => {
    return queue?.recent_jobs ?? [];
  }, [queue]);

  const handleDrainQueueNow = async () => {
    setDrainingQueue(true);
    setDrainFeedback(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const trimmed = apiToken.trim();
      if (trimmed) headers.Authorization = `Bearer ${trimmed}`;
      const res = await fetch('/api/internal/pipeline/drain-queue', {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ max_jobs: 5 }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        processed_count?: number;
        error?: { message?: string };
      };
      if (!res.ok || data.ok === false) {
        setDrainFeedback(data.error?.message ?? `Falha ao drenar fila (HTTP ${res.status}).`);
      } else {
        setDrainFeedback(
          `Fila drenada com sucesso: ${data.processed_count ?? 0} job(s) processado(s).`,
        );
        onRefresh();
      }
    } catch (err) {
      setDrainFeedback(err instanceof Error ? err.message : 'Erro de rede ao drenar fila.');
    } finally {
      setDrainingQueue(false);
    }
  };

  const handleRunNetworkSliceNow = async (networkSlug: string, networkName: string) => {
    if (!isSuperAdmin || runningNetworkSlug !== null) return;
    setRunningNetworkSlug(networkSlug);
    setDrainFeedback(null);
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      };
      const trimmed = apiToken.trim();
      if (trimmed) headers.Authorization = `Bearer ${trimmed}`;
      if (effectiveAdminEmail) headers['x-admin-email'] = effectiveAdminEmail;

      const res = await fetch(
        `/api/cron/daily-pipeline?network=${encodeURIComponent(networkSlug)}`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({}),
        },
      );
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        skus_created?: number;
        skus_updated?: number;
        last_run_record?: { status?: string; cause_code?: string | null };
        error?: { message?: string };
      };
      if (!res.ok || data.ok === false) {
        setDrainFeedback(
          data.error?.message ?? `Erro HTTP ${res.status} ao rodar coleta de ${networkName}.`,
        );
      } else {
        const touched = (data.skus_created ?? 0) + (data.skus_updated ?? 0);
        const statusLabel = data.last_run_record?.status ?? 'OK';
        setDrainFeedback(
          `${networkName}: coleta ${statusLabel} (${touched} SKUs atualizados).`,
        );
        onRefresh();
      }
    } catch (err) {
      setDrainFeedback(
        err instanceof Error ? err.message : `Erro de rede ao rodar coleta de ${networkName}.`,
      );
    } finally {
      setRunningNetworkSlug(null);
    }
  };

  const miniFunnelSteps = useMemo(() => {
    const users = funnel?.active_users ?? overview?.kpis.active_users_count ?? 0;
    const receipts = funnel?.receipts_total ?? overview?.kpis.compras_total ?? 0;
    const expanded = funnel?.expanded_items_total ?? overview?.kpis.itens_expandidos_total ?? 0;
    const skus = funnel?.unique_skus_total ?? overview?.kpis.catalog_total ?? 0;
    const ready = funnel?.ready_including_weighables_total ?? overview?.kpis.catalog_classified ?? 0;
    const readyPct = skus > 0 ? Math.round((ready / skus) * 100) : 0;

    return [
      { label: 'Usuários ativos', value: users, hint: `${funnel?.registered_users ?? users} cadastrados` },
      {
        label: 'NFs importadas',
        value: receipts,
        hint: `${funnel?.receipts_xml ?? 0} XML · ${funnel?.receipts_qr ?? 0} QR`,
      },
      { label: 'Itens expandidos', value: expanded, hint: `${funnel?.predictions_total ?? 0} previsões` },
      {
        label: 'SKUs únicos',
        value: skus,
        hint: funnel?.dedup_ratio ? `Consolidação ${funnel.dedup_ratio}x` : 'Catálogo Master',
      },
      { label: 'SKUs prontos', value: ready, hint: `${readyPct}% do catálogo (incl. pesáveis)` },
    ];
  }, [funnel, overview]);

  return (
    <section className="space-y-6">
      {/* Cabeçalho da Tela Inicial */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Painel de Controle
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Visão executiva da operação em nuvem, fila Zero-Touch, saúde taxonômica e fluxo ponta a ponta.
          </p>
        </div>

        <div className="flex items-center gap-3">
          {overview?.generated_at && (
            <span className="text-xs text-slate-500 font-mono tabular-nums">
              Atualizado: {formatShortDateTime(overview.generated_at)}
            </span>
          )}
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Atualizar painel</span>
          </button>
        </div>
      </div>

      {drainFeedback && (
        <div
          role="status"
          className="flex items-center justify-between rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-700"
        >
          <span>{drainFeedback}</span>
          <button
            type="button"
            onClick={() => setDrainFeedback(null)}
            className="font-semibold text-slate-500 hover:text-slate-900 cursor-pointer"
          >
            Fechar
          </button>
        </div>
      )}

      {/* Bloco A: Faixa Superior de Saúde & Alertas Acionáveis (6 indicadores em 1 superfície dividida) */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="grid grid-cols-1 divide-y divide-slate-200 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-6 lg:divide-x">
          {/* 1. Firestore */}
          <button
            type="button"
            onClick={() => onNavigate('operations')}
            className="flex flex-col justify-between gap-2 p-4 text-left transition-colors hover:bg-slate-50 cursor-pointer"
          >
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
              <span className="font-medium">Firestore</span>
              <Database className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            </div>
            <div>
              <p
                className={`font-display text-lg font-bold ${
                  firestoreOk ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {firestoreOk ? 'Online' : 'Degradado'}
              </p>
              <p className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
                {firestoreLatency !== null ? `${firestoreLatency} ms` : 'Base em nuvem'}
              </p>
            </div>
          </button>

          {/* 2. Gemini IA */}
          <button
            type="button"
            onClick={() => onNavigate('operations')}
            className="flex flex-col justify-between gap-2 p-4 text-left transition-colors hover:bg-slate-50 cursor-pointer"
          >
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
              <span className="font-medium">Gemini IA</span>
              <Cpu className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            </div>
            <div>
              <p
                className={`font-display text-lg font-bold ${
                  geminiOk ? 'text-emerald-700' : 'text-amber-700'
                }`}
              >
                {geminiOk ? 'Ativo' : 'Atenção'}
              </p>
              <p className="mt-0.5 font-mono text-[11px] text-slate-500 truncate" title={geminiModel}>
                {geminiModel}
              </p>
            </div>
          </button>

          {/* 3. Fila Zero-Touch */}
          <div className="flex flex-col justify-between gap-2 p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
              <span className="font-medium">Fila Zero-Touch</span>
              <Clock className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            </div>
            <div>
              <p
                className={`font-display text-lg font-bold tabular-nums ${
                  queueFailedCount > 0
                    ? 'text-red-700'
                    : queueActiveCount > 0
                      ? 'text-amber-700'
                      : 'text-emerald-700'
                }`}
              >
                {queueFailedCount > 0
                  ? `${queueFailedCount} falha(s)`
                  : queueActiveCount > 0
                    ? `${queueActiveCount} na fila`
                    : 'Em dia'}
              </p>
              <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-slate-500 tabular-nums">
                <span>{queue?.completed ?? 0} concluído(s)</span>
                {queueActiveCount > 0 ? (
                  <button
                    type="button"
                    disabled={drainingQueue}
                    onClick={() => void handleDrainQueueNow()}
                    className="inline-flex items-center gap-1 font-semibold text-slate-900 underline underline-offset-2 hover:text-emerald-700 disabled:opacity-50 cursor-pointer"
                  >
                    <Play className="h-2.5 w-2.5" aria-hidden="true" />
                    <span>{drainingQueue ? 'Drenando...' : 'Drenar'}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onNavigate('operations')}
                    className="font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
                  >
                    Ver fila →
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* 4. Mesa de Curadoria */}
          <button
            type="button"
            onClick={() => onNavigate('curation')}
            className="flex flex-col justify-between gap-2 p-4 text-left transition-colors hover:bg-slate-50 cursor-pointer"
          >
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
              <span className="font-medium">Curadoria Pendente</span>
              <Layers className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            </div>
            <div>
              <p
                className={`font-display text-lg font-bold tabular-nums ${
                  pendingCurationCount > 0 ? 'text-amber-700' : 'text-emerald-700'
                }`}
              >
                {pendingCurationCount}
              </p>
              <p className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                {overview?.kpis.catalog_manual_override ?? 0} com manual_override
              </p>
            </div>
          </button>

          {/* 5. Anomalias Críticas */}
          <button
            type="button"
            onClick={() => onNavigate('health')}
            className="flex flex-col justify-between gap-2 p-4 text-left transition-colors hover:bg-slate-50 cursor-pointer"
          >
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
              <span className="font-medium">Anomalias Críticas</span>
              <ShieldAlert className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            </div>
            <div>
              <p
                className={`font-display text-lg font-bold tabular-nums ${
                  criticalAnomalies > 0
                    ? 'text-red-700'
                    : totalAnomalies > 0
                      ? 'text-amber-700'
                      : 'text-emerald-700'
                }`}
              >
                {criticalAnomalies}
              </p>
              <p className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                {totalAnomalies} totais · auditar →
              </p>
            </div>
          </button>

          {/* 6. Rotina Diária 04:00 BRT */}
          <button
            type="button"
            onClick={() => onNavigate('operations')}
            className="flex flex-col justify-between gap-2 p-4 text-left transition-colors hover:bg-slate-50 cursor-pointer"
          >
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
              <span className="font-medium">
                Rotina {String(daily?.daily_run_hour_brt ?? 4).padStart(2, '0')}:00 BRT
              </span>
              <CheckCircle2 className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            </div>
            <div>
              <p className="font-display text-lg font-bold text-slate-900 tabular-nums">
                {daily?.last_daily_run_at ? formatShortDateTime(daily.last_daily_run_at) : 'Agendada'}
              </p>
              <p className="mt-0.5 text-[11px] text-slate-500">
                {daily?.daily_auto_enabled === false ? 'Automação pausada' : 'Automação ativa'}
              </p>
            </div>
          </button>
        </div>
      </div>

      {/* Faixa Executiva de Atalhos: Saúde das APIs Externas + Simulador do App por Usuário */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <button
          type="button"
          onClick={() => onNavigate('integrations_health')}
          className="flex items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-5 py-4 text-left transition-colors hover:border-slate-300 hover:bg-slate-50/70 cursor-pointer"
        >
          <div className="flex items-start gap-3 min-w-0">
            <div className="rounded-lg bg-slate-100 p-2 text-slate-700 shrink-0">
              <Radio className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-slate-900">
                Saúde das APIs & Integrações Externas
              </p>
              <p className="mt-0.5 text-xs text-slate-500">
                SEFAZ-SP, Infosimples, Redes Varejistas, Gemini IA, Bluesoft, Open Food Facts e Gmail NF
                com ping ativo e cotas.
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-700 shrink-0 whitespace-nowrap">
            <span>Abrir monitor</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('user_mirror')}
          className="flex items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-5 py-4 text-left transition-colors hover:border-slate-300 hover:bg-slate-50/70 cursor-pointer"
        >
          <div className="flex items-start gap-3 min-w-0">
            <div className="rounded-lg bg-slate-100 p-2 text-slate-700 shrink-0">
              <Smartphone className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-slate-900">
                Usuários & Simulador do App (Somente Leitura)
              </p>
              <p className="mt-0.5 text-xs text-slate-500">
                {funnel?.registered_users ?? overview?.kpis.active_users_count ?? 0} usuário(s) —
                inspecione Perfil Basal v6, previsões, NFs e espelho exato da tela mobile sem
                alterar dados.
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-700 shrink-0 whitespace-nowrap">
            <span>Abrir simulador</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
        </button>
      </div>

      {/* Bloco B: Diagrama Estrutural Visual Vivo */}
      <ArchitectureFlowDiagram
        overview={overview}
        usageTelemetrySummary={usageSummary}
        onNavigate={onNavigate}
        onOpenUserJourney={onOpenUserJourney ?? (() => onNavigate('user_mirror'))}
      />

      {/* Bloco C: Mini-Funil + Pulso das 4 Redes | Tabela Resumo Acionável (1-clique abre detalhes completos) */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-stretch">
        {/* Esquerda (5 cols): Resumo do Funil + Pulso das 4 Redes */}
        <div className="lg:col-span-5 flex flex-col justify-between rounded-xl border border-slate-200 bg-white">
          <div>
            <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
              <div className="flex items-center gap-2">
                <BarChart3 className="h-4 w-4 text-slate-600" aria-hidden="true" />
                <h2 className="text-sm font-semibold text-slate-900">
                  Resumo do Funil & Redes ({networks.length})
                </h2>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('funnel_taxonomy')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-slate-700 hover:text-slate-900 cursor-pointer whitespace-nowrap"
              >
                <span>Ver gráficos completos</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            {/* Mini-funil */}
            <div className="divide-y divide-slate-100 px-5">
              {miniFunnelSteps.map((step, index) => (
                <div key={step.label} className="flex items-center justify-between gap-3 py-3 text-xs">
                  <div className="min-w-0">
                    <p className="font-medium text-slate-800">
                      <span className="mr-1.5 font-mono text-[11px] text-slate-400">
                        {index + 1}.
                      </span>
                      {step.label}
                    </p>
                    <p className="text-[11px] text-slate-500 truncate">{step.hint}</p>
                  </div>
                  <span className="font-display text-lg font-bold text-slate-900 tabular-nums shrink-0">
                    {step.value.toLocaleString('pt-BR')}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Pulso compacto das redes ativas */}
          <div className="border-t border-slate-200 bg-slate-50/70 px-5 py-4">
            <div className="flex items-center justify-between text-xs mb-3">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                <Store className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                <span>Pulso das Redes ({networks.length})</span>
              </span>
              <button
                type="button"
                onClick={() => onNavigate('health')}
                className="text-slate-600 hover:text-slate-900 font-medium cursor-pointer"
              >
                Detalhes →
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 text-xs">
              {networks.map((net) => {
                const slug =
                  net.pipeline_slug ??
                  (net.id === 'pao_de_acucar'
                    ? 'paodeacucar'
                    : net.id === 'st_marche'
                      ? 'stmarche'
                      : net.id === 'natural_da_terra'
                        ? 'naturaldaterra'
                        : net.id === 'oba_hortifruti'
                          ? 'oba'
                          : net.id);
                const lastRun = net.last_pipeline_run ?? null;
                const isRunningThis = runningNetworkSlug === slug;
                const runStatusTone =
                  lastRun?.status === 'OK'
                    ? 'text-emerald-700'
                    : lastRun?.status === 'PARCIAL'
                      ? 'text-amber-700'
                      : lastRun?.status === 'ERRO'
                        ? 'text-red-700'
                        : 'text-slate-400';

                return (
                  <div
                    key={net.id}
                    className="flex flex-col gap-1 border-b border-slate-200/70 pb-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-slate-700 truncate">{net.name}</span>
                      <span className="font-mono text-[11px] tabular-nums text-slate-600 shrink-0">
                        <strong
                          className={
                            net.status === 'saudavel'
                              ? 'text-emerald-700'
                              : net.status === 'parcial'
                                ? 'text-amber-700'
                                : 'text-slate-400'
                          }
                        >
                          {net.fresh_items}
                        </strong>
                        /{net.cached_items}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500">
                      <span className="truncate tabular-nums">
                        <strong className={`font-mono ${runStatusTone}`}>
                          {lastRun ? lastRun.status : '—'}
                        </strong>
                        {lastRun?.cause_code ? ` · ${lastRun.cause_code}` : ''}
                        {lastRun?.finished_at ? ` · ${formatShortDateTime(lastRun.finished_at)}` : ''}
                      </span>
                      <button
                        type="button"
                        disabled={!isSuperAdmin || runningNetworkSlug !== null}
                        onClick={() => void handleRunNetworkSliceNow(slug, net.name)}
                        className="inline-flex items-center gap-0.5 font-semibold text-slate-700 hover:text-slate-900 disabled:opacity-40 shrink-0 cursor-pointer"
                        title={`Rodar fatia agora (${net.name})`}
                      >
                        <Play className="h-2.5 w-2.5" aria-hidden="true" />
                        <span>{isRunningThis ? '...' : 'Rodar'}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Direita (7 cols): Fila de Atenção & Jobs Recentes — 1 clique abre RecordDetailDrawer */}
        <div className="lg:col-span-7 flex flex-col rounded-xl border border-slate-200 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
            <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5">
              <button
                type="button"
                onClick={() => setTableView('pending_skus')}
                className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  tableView === 'pending_skus'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Pendências do Catálogo ({pendingCatalogRows.length})
              </button>
              <button
                type="button"
                onClick={() => setTableView('zero_touch_jobs')}
                className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  tableView === 'zero_touch_jobs'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Jobs Zero-Touch ({recentJobs.length})
              </button>
            </div>
            <span className="text-[11px] text-slate-500">
              Clique em qualquer linha para ver o registro completo
            </span>
          </div>

          <div className="flex-1 overflow-x-auto">
            {tableView === 'pending_skus' ? (
              pendingCatalogRows.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center text-sm text-emerald-700">
                  <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
                  <p className="font-medium">Catálogo Master sem pendências de curadoria no momento.</p>
                </div>
              ) : (
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-[11px] text-slate-500">
                    <tr>
                      <th className="px-5 py-2.5 font-semibold">Produto / ID</th>
                      <th className="px-3 py-2.5 font-semibold">Categoria Macro</th>
                      <th className="px-3 py-2.5 font-semibold">Motivo</th>
                      <th className="px-5 py-2.5 text-right font-semibold">Ação</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {pendingCatalogRows.map((row) => (
                      <tr
                        key={row.id}
                        onClick={() =>
                          setInspectedRecord({
                            record: row as unknown as Record<string, unknown>,
                            title: row.clean_display_name || row.descricao,
                            subtitle: 'global_products_catalog',
                            catalogRow: row,
                          })
                        }
                        className="hover:bg-slate-50 transition-colors cursor-pointer"
                      >
                        <td className="px-5 py-3">
                          <p className="font-medium text-slate-900 truncate max-w-[230px]">
                            {row.clean_display_name || row.descricao}
                          </p>
                          <p className="font-mono text-[11px] text-slate-400">
                            {row.gtin || row.id}
                          </p>
                        </td>
                        <td className="px-3 py-3 text-slate-600">
                          {row.categoria_macro || 'Não classificado'}
                        </td>
                        <td className="px-3 py-3">
                          <span
                            className={`text-[11px] font-medium ${
                              row.critical_anomaly ? 'text-red-700' : 'text-amber-700'
                            }`}
                          >
                            {row.anomaly_reasons[0] ?? 'Revisão pendente'}
                          </span>
                        </td>
                        <td className="px-5 py-3 text-right">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenCurationItem(row);
                            }}
                            className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-900 hover:text-white transition-colors cursor-pointer"
                          >
                            Curar
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )
            ) : recentJobs.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center text-xs text-slate-500">
                <AlertTriangle className="h-4 w-4 text-slate-400" aria-hidden="true" />
                <p>Nenhum job registrado ainda na fila durável pipeline_jobs.</p>
              </div>
            ) : (
              <table className="w-full border-collapse text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] text-slate-500">
                  <tr>
                    <th className="px-5 py-2.5 font-semibold">Job / Usuário</th>
                    <th className="px-3 py-2.5 font-semibold">Status</th>
                    <th className="px-3 py-2.5 font-semibold">Origem</th>
                    <th className="px-5 py-2.5 text-right font-semibold">Atualizado</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 tabular-nums">
                  {recentJobs.map((job, idx) => {
                    const status = String(job.status ?? 'pending');
                    return (
                      <tr
                        key={`${String(job.id ?? idx)}`}
                        onClick={() =>
                          setInspectedRecord({
                            record: job,
                            title: `Job ${String(job.id ?? idx)}`,
                            subtitle: 'pipeline_jobs',
                          })
                        }
                        className="hover:bg-slate-50 transition-colors cursor-pointer"
                      >
                        <td className="px-5 py-3">
                          <p className="font-mono text-[11px] font-medium text-slate-900 truncate max-w-[200px]">
                            {String(job.id ?? '—')}
                          </p>
                          <p className="text-[11px] text-slate-500 truncate max-w-[200px]">
                            uid: {String(job.uid ?? 'global')}
                          </p>
                        </td>
                        <td className="px-3 py-3">
                          <span
                            className={`font-semibold ${
                              status === 'completed' || status === 'ok'
                                ? 'text-emerald-700'
                                : status === 'failed' || status === 'error'
                                  ? 'text-red-700'
                                  : 'text-amber-700'
                            }`}
                          >
                            {status}
                          </span>
                        </td>
                        <td className="px-3 py-3 text-slate-600">
                          {String(job.trigger ?? job.reason ?? 'ingest')}
                        </td>
                        <td className="px-5 py-3 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap">
                          {formatShortDateTime(
                            typeof job.updated_at === 'string' ? job.updated_at : null,
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>

      {/* Drawer de Inspeção Completa em 1 Clique */}
      <RecordDetailDrawer
        record={inspectedRecord?.record ?? null}
        title={inspectedRecord?.title}
        subtitle={inspectedRecord?.subtitle}
        onClose={() => setInspectedRecord(null)}
        primaryAction={
          inspectedRecord?.catalogRow
            ? {
                label: 'Abrir na Curadoria',
                onClick: () => onOpenCurationItem(inspectedRecord.catalogRow!),
              }
            : undefined
        }
      />
    </section>
  );
}
