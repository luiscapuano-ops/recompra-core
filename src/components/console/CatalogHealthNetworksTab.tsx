import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Flame,
  Play,
  RefreshCw,
  Scale,
  ShieldAlert,
  Store,
} from 'lucide-react';
import type { CatalogMasterRow, GovernanceOverviewData } from './types.ts';
import { RecordDetailDrawer } from './RecordDetailDrawer.tsx';
import { EanOracleAndStoreIndexPanel } from './EanOracleAndStoreIndexPanel.tsx';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';

interface ParetoNetworkProgressItem {
  rede_slug: string;
  rede_nome: string;
  skus_collected: number;
  target: number;
  new_eans_added: number;
  offers_cached: number;
  classified_by_ai: number;
  departments_completed: string[];
  last_department_slug: string | null;
  last_error: string | null;
  last_run_at: string | null;
}

interface ParetoWarmupStatusPayload {
  status: 'idle' | 'running' | 'paused_quota' | 'completed';
  target_per_network: number;
  active_networks?: Array<{
    slug: string;
    label: string;
    platform: string;
  }>;
  networks: Record<string, ParetoNetworkProgressItem>;
  proxy_calls_today: number;
  proxy_daily_cap: number;
  proxy_calls_date: string;
  proxy_mode: 'fallback_only' | 'off';
  proxy_configured: boolean;
  total_skus_collected: number;
  total_target: number;
  total_new_eans_added: number;
  total_offers_cached: number;
  total_classified_by_ai: number;
  last_job_id: string | null;
  last_run_at: string | null;
  last_paused_reason: string | null;
}

interface ParetoStatusApiResponse {
  ok: boolean;
  status?: ParetoWarmupStatusPayload;
  job?: {
    id: string;
    status: string;
    updated_at: string;
  } | null;
  error?: {
    code?: string;
    message?: string;
  };
}

interface CatalogHealthNetworksTabProps {
  overview: GovernanceOverviewData | null;
  loading: boolean;
  apiToken?: string;
  adminEmail?: string;
  onAuthFailure?: (response: Response) => void;
  onRefresh: () => void;
  onOpenCurationItem: (item: CatalogMasterRow) => void;
}

type AnomalyFilter =
  | 'all'
  | 'missing_canonical_key'
  | 'external_breadcrumbs'
  | 'invalid_macro'
  | 'missing_location';

function formatShortDateTime(iso: string | null): string {
  if (!iso) return 'Sem atualização';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatBrl(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatSignedBrl(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`;
}

function formatRunDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m ${rem}s`;
}

function resolvePipelineSlug(netId: string, explicitSlug?: string): string {
  if (explicitSlug) return explicitSlug;
  if (netId === 'pao_de_acucar') return 'paodeacucar';
  if (netId === 'st_marche') return 'stmarche';
  if (netId === 'natural_da_terra') return 'naturaldaterra';
  if (netId === 'oba_hortifruti') return 'oba';
  return netId;
}

export function CatalogHealthNetworksTab({
  overview,
  loading,
  apiToken,
  adminEmail,
  onAuthFailure,
  onRefresh,
  onOpenCurationItem,
}: CatalogHealthNetworksTabProps) {
  const [anomalyFilter, setAnomalyFilter] = useState<AnomalyFilter>('all');
  const [inspectedRecord, setInspectedRecord] = useState<{
    record: Record<string, unknown>;
    title?: string;
    subtitle?: string;
    catalogRow?: CatalogMasterRow;
  } | null>(null);
  const [paretoStatus, setParetoStatus] = useState<ParetoWarmupStatusPayload | null>(null);
  const [paretoJobStatus, setParetoJobStatus] = useState<string | null>(null);
  const [loadingPareto, setLoadingPareto] = useState<boolean>(false);
  const [triggeringPareto, setTriggeringPareto] = useState<boolean>(false);
  const [paretoFeedback, setParetoFeedback] = useState<{
    kind: 'ok' | 'error';
    message: string;
  } | null>(null);
  const [runningNetworkSlug, setRunningNetworkSlug] = useState<string | null>(null);
  const [networkRunFeedback, setNetworkRunFeedback] = useState<{
    kind: 'ok' | 'warning' | 'error';
    message: string;
  } | null>(null);

  const isSuperAdmin = overview?.session?.role === 'super_admin';

  const buildRequestHeaders = useCallback(
    (includeJson = false): Record<string, string> => {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (includeJson) headers['Content-Type'] = 'application/json';
      const trimmed = apiToken?.trim() ?? '';
      if (trimmed) headers.Authorization = `Bearer ${trimmed}`;
      if (adminEmail) headers['x-admin-email'] = adminEmail;
      return headers;
    },
    [adminEmail, apiToken],
  );

  const fetchParetoStatus = useCallback(async () => {
    setLoadingPareto(true);
    try {
      const res = await fetch('/api/admin/pareto-warmup/status', {
        credentials: 'same-origin',
        headers: buildRequestHeaders(false),
      });
      if (res.status === 401 || res.status === 403) {
        onAuthFailure?.(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<ParetoStatusApiResponse>(
        res,
        '/api/admin/pareto-warmup/status',
        'Não foi possível consultar o status do Pré-Aquecimento Pareto.',
      );
      if (parsed.ok && parsed.data.status) {
        setParetoStatus(parsed.data.status);
        setParetoJobStatus(parsed.data.job?.status ?? null);
      }
    } catch {
      // Falha silenciosa de consulta inicial; botão atualizar permite retry
    } finally {
      setLoadingPareto(false);
    }
  }, [buildRequestHeaders, onAuthFailure]);

  useEffect(() => {
    void fetchParetoStatus();
  }, [fetchParetoStatus]);

  const handleTriggerParetoBatch = useCallback(async () => {
    if (!isSuperAdmin || triggeringPareto) return;
    setTriggeringPareto(true);
    setParetoFeedback(null);
    try {
      const res = await fetch('/api/admin/pareto-warmup/run', {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildRequestHeaders(true),
        body: JSON.stringify({
          max_slices: 4,
        }),
      });
      if (res.status === 401 || res.status === 403) {
        onAuthFailure?.(res);
        setParetoFeedback({
          kind: 'error',
          message: 'Ação restrita ao perfil super_admin.',
        });
        return;
      }
      const parsed = await parseJsonResponseSafe<ParetoStatusApiResponse>(
        res,
        '/api/admin/pareto-warmup/run',
        'Erro ao enfileirar lote Pareto.',
      );
      if (!parsed.ok) {
        setParetoFeedback({ kind: 'error', message: parsed.errorMessage });
        return;
      }
      if (parsed.data.status) {
        setParetoStatus(parsed.data.status);
      }
      setParetoJobStatus(parsed.data.job?.status ?? 'pending');
      setParetoFeedback({
        kind: 'ok',
        message: 'Lote Pareto enfileirado em pipeline_jobs (execução segura em segundo plano).',
      });
      window.setTimeout(() => {
        void fetchParetoStatus();
      }, 3_500);
    } catch (err) {
      setParetoFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Falha de rede ao acionar o lote Pareto.',
      });
    } finally {
      setTriggeringPareto(false);
    }
  }, [buildRequestHeaders, fetchParetoStatus, isSuperAdmin, onAuthFailure, triggeringPareto]);

  const handleRunNetworkNow = useCallback(
    async (networkSlug: string, networkName: string) => {
      if (!isSuperAdmin || runningNetworkSlug !== null) return;
      setRunningNetworkSlug(networkSlug);
      setNetworkRunFeedback(null);
      try {
        const res = await fetch(
          `/api/cron/daily-pipeline?network=${encodeURIComponent(networkSlug)}`,
          {
            method: 'POST',
            credentials: 'same-origin',
            headers: buildRequestHeaders(true),
            body: JSON.stringify({}),
          },
        );
        if (res.status === 401 || res.status === 403) {
          onAuthFailure?.(res);
          setNetworkRunFeedback({
            kind: 'error',
            message: 'Ação restrita a sessões RBAC super_admin.',
          });
          return;
        }
        const parsed = await parseJsonResponseSafe<{
          ok?: boolean;
          status?: string;
          skus_created?: number;
          skus_updated?: number;
          pages_scanned?: number;
          last_run_record?: { status?: string; cause_code?: string | null; duration_ms?: number };
          error?: { message?: string };
        }>(
          res,
          `/api/cron/daily-pipeline?network=${networkSlug}`,
          `Falha ao disparar coleta de ${networkName}.`,
        );
        if (!parsed.ok) {
          setNetworkRunFeedback({ kind: 'error', message: parsed.errorMessage });
          return;
        }
        const d = parsed.data;
        const runStatus = d.last_run_record?.status ?? (d.ok ? 'OK' : 'PARCIAL');
        const totalTouched = (d.skus_created ?? 0) + (d.skus_updated ?? 0);
        const causeSuffix = d.last_run_record?.cause_code
          ? ` · causa: ${d.last_run_record.cause_code}`
          : '';
        setNetworkRunFeedback({
          kind: runStatus === 'OK' ? 'ok' : runStatus === 'PARCIAL' ? 'warning' : 'error',
          message: `${networkName}: execução ${runStatus} (${totalTouched} SKUs atualizados em ${d.pages_scanned ?? 0} pág.${causeSuffix}).`,
        });
        onRefresh();
      } catch (err) {
        setNetworkRunFeedback({
          kind: 'error',
          message:
            err instanceof Error
              ? err.message
              : `Falha de rede ao acionar coleta de ${networkName}.`,
        });
      } finally {
        setRunningNetworkSlug(null);
      }
    },
    [buildRequestHeaders, isSuperAdmin, onAuthFailure, onRefresh, runningNetworkSlug],
  );

  const paretoNetworkRows = useMemo(() => {
    const fallbackTarget = paretoStatus?.target_per_network ?? 350;
    const dynamicList =
      paretoStatus?.active_networks && paretoStatus.active_networks.length > 0
        ? paretoStatus.active_networks.map((n) => ({ slug: n.slug, label: n.label }))
        : paretoStatus?.networks && Object.keys(paretoStatus.networks).length > 0
          ? Object.values(paretoStatus.networks).map((n) => ({
              slug: n.rede_slug,
              label: n.rede_nome,
            }))
          : (overview?.networks ?? []).map((n) => ({
              slug: resolvePipelineSlug(n.id, n.pipeline_slug),
              label: n.name,
            }));

    return dynamicList.map(({ slug, label }) => {
      const existing = paretoStatus?.networks?.[slug];
      return (
        existing ?? {
          rede_slug: slug,
          rede_nome: label,
          skus_collected: 0,
          target: fallbackTarget,
          new_eans_added: 0,
          offers_cached: 0,
          classified_by_ai: 0,
          departments_completed: [],
          last_department_slug: null,
          last_error: null,
          last_run_at: null,
        }
      );
    });
  }, [overview?.networks, paretoStatus]);

  const breakdown = overview?.anomalies.breakdown ?? {
    missing_canonical_key: 0,
    external_breadcrumbs: 0,
    invalid_macro: 0,
    missing_location: 0,
  };

  const networks = overview?.networks ?? [];
  const catalogRows = overview?.datasets.catalog_master ?? [];

  const anomalyRows = useMemo(() => {
    const flagged = catalogRows.filter(
      (row) => row.needs_review || row.anomaly_reasons.length > 0,
    );
    if (anomalyFilter === 'all') return flagged;

    return flagged.filter((row) => {
      const reasons = row.anomaly_reasons.join(' | ').toLowerCase();
      if (anomalyFilter === 'missing_canonical_key') {
        return reasons.includes('chave canônica');
      }
      if (anomalyFilter === 'external_breadcrumbs') {
        return reasons.includes('breadcrumb');
      }
      if (anomalyFilter === 'invalid_macro') {
        return reasons.includes('categoria macro');
      }
      if (anomalyFilter === 'missing_location') {
        return reasons.includes('cômodo');
      }
      return true;
    });
  }, [catalogRows, anomalyFilter]);

  const totalCatalog = overview?.kpis.catalog_total ?? 0;
  const cleanCount = overview?.kpis.catalog_classified ?? 0;
  const integrityPct = overview?.kpis.catalog_classified_percent ?? 0;

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Saúde do Catálogo & Redes
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Auditoria de integridade taxonômica do catálogo mestre e monitoramento do cache de
            preços das redes integradas ({networks.length}).
          </p>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>Reauditar agora</span>
        </button>
      </div>

      {/* Painel 1: Auditoria de Integridade Taxonômica */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-slate-600" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-slate-900">
              Integridade Taxonômica — global_products_catalog
            </h2>
          </div>
          <div className="flex items-center gap-3 text-xs tabular-nums">
            <span className="text-slate-500">
              Conformidade:{' '}
              <strong className="font-semibold text-slate-900">
                {cleanCount}/{totalCatalog} ({integrityPct}%)
              </strong>
            </span>
            <span className="text-slate-300">|</span>
            <span
              className={
                (overview?.anomalies.critical ?? 0) > 0
                  ? 'font-semibold text-red-700'
                  : 'font-semibold text-emerald-700'
              }
            >
              {overview?.anomalies.critical ?? 0} críticas · {overview?.anomalies.total ?? 0} totais
            </span>
          </div>
        </div>

        {/* 4 Indicadores de anomalia filtráveis */}
        <div className="grid grid-cols-1 divide-y divide-slate-200 sm:grid-cols-2 sm:divide-y-0 sm:divide-x lg:grid-cols-4">
          {(
            [
              {
                id: 'missing_canonical_key',
                label: 'Sem chave canônica',
                hint: 'Fora de subcategoria__produto',
                value: breakdown.missing_canonical_key,
                critical: true,
              },
              {
                id: 'external_breadcrumbs',
                label: 'Breadcrumbs externos (>)',
                hint: 'Trilhas de varejo/GPC na taxonomia',
                value: breakdown.external_breadcrumbs,
                critical: true,
              },
              {
                id: 'invalid_macro',
                label: 'Categoria macro inválida',
                hint: 'Fora das 11 categorias oficiais',
                value: breakdown.invalid_macro,
                critical: true,
              },
              {
                id: 'missing_location',
                label: 'Sem cômodo definido',
                hint: 'onde_guardamos_efetivo vazio/Outro',
                value: breakdown.missing_location,
                critical: false,
              },
            ] as const
          ).map((card) => {
            const active = anomalyFilter === card.id;
            const hasIssue = card.value > 0;
            return (
              <button
                key={card.id}
                type="button"
                onClick={() => setAnomalyFilter(active ? 'all' : card.id)}
                className={`flex flex-col items-start gap-1 p-5 text-left transition-colors cursor-pointer ${
                  active ? 'bg-slate-900 text-white' : 'hover:bg-slate-50'
                }`}
              >
                <span
                  className={`text-xs font-medium ${active ? 'text-slate-300' : 'text-slate-500'}`}
                >
                  {card.label}
                </span>
                <span
                  className={`font-display text-2xl font-bold tabular-nums ${
                    active
                      ? 'text-white'
                      : hasIssue
                        ? card.critical
                          ? 'text-red-700'
                          : 'text-amber-700'
                        : 'text-emerald-700'
                  }`}
                >
                  {card.value}
                </span>
                <span
                  className={`text-[11px] ${active ? 'text-slate-300' : 'text-slate-400'}`}
                >
                  {card.hint}
                </span>
              </button>
            );
          })}
        </div>

        {/* Lista acionável de anomalias */}
        <div className="border-t border-slate-200">
          <div className="flex items-center justify-between bg-slate-50 px-5 py-2.5 text-xs">
            <span className="font-medium text-slate-700 tabular-nums">
              Registros sinalizados ({anomalyRows.length})
              {anomalyFilter !== 'all' ? ' · filtro ativo' : ''}
            </span>
            {anomalyFilter !== 'all' && (
              <button
                type="button"
                onClick={() => setAnomalyFilter('all')}
                className="font-medium text-slate-600 underline underline-offset-2 hover:text-slate-900 cursor-pointer"
              >
                Mostrar todas
              </button>
            )}
          </div>

          {anomalyRows.length === 0 ? (
            <div className="flex items-center justify-center gap-2 px-5 py-8 text-sm text-emerald-700">
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              <span>Nenhuma anomalia encontrada para o critério selecionado.</span>
            </div>
          ) : (
            <div className="max-h-[340px] overflow-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="sticky top-0 bg-white text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="px-5 py-2.5 font-semibold">Produto / EAN</th>
                    <th className="px-4 py-2.5 font-semibold">Macro / Subcategoria</th>
                    <th className="px-4 py-2.5 font-semibold">Chave Atual</th>
                    <th className="px-4 py-2.5 font-semibold">Anomalias Detectadas</th>
                    <th className="px-5 py-2.5 text-right font-semibold">Ação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {anomalyRows.slice(0, 80).map((row) => (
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
                        <div className="font-medium text-slate-900">{row.descricao}</div>
                        <div className="font-mono text-[11px] text-slate-500">
                          {row.gtin || row.id}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-700">
                        <div>{row.categoria_macro || '—'}</div>
                        <div className="text-[11px] text-slate-500">{row.subcategoria || '—'}</div>
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-600">
                        {row.product_type_key || '—'}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1">
                          {row.anomaly_reasons.map((reason) => (
                            <span
                              key={reason}
                              className={`inline-block rounded border px-1.5 py-0.5 text-[11px] font-medium ${
                                row.critical_anomaly
                                  ? 'border-red-200 bg-red-50 text-red-700'
                                  : 'border-amber-200 bg-amber-50 text-amber-800'
                              }`}
                            >
                              {reason}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="px-5 py-3 text-right">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenCurationItem(row);
                          }}
                          className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-900 hover:text-white transition-colors cursor-pointer"
                        >
                          <span>Curar</span>
                          <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Card compacto: Pré-Aquecimento Pareto (Redes Ativas) */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Flame className="h-4 w-4 text-emerald-700" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Pré-Aquecimento Pareto ({paretoNetworkRows.length} Redes)
              </h2>
              <p className="text-xs text-slate-500">
                Top SKUs mais vendidos nos 8 departamentos de alto giro · fila{' '}
                <code className="font-mono">pipeline_jobs</code>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-3 text-xs text-slate-600 tabular-nums">
              <span>
                Proxy hoje:{' '}
                <strong
                  className={
                    paretoStatus &&
                    paretoStatus.proxy_daily_cap > 0 &&
                    paretoStatus.proxy_calls_today >= paretoStatus.proxy_daily_cap
                      ? 'font-semibold text-amber-700'
                      : 'font-semibold text-slate-900'
                  }
                >
                  {paretoStatus?.proxy_calls_today ?? 0}/{paretoStatus?.proxy_daily_cap ?? 120}
                </strong>
              </span>
              <span className="text-slate-300">|</span>
              <span>
                Última execução:{' '}
                <strong className="font-medium text-slate-800">
                  {formatShortDateTime(paretoStatus?.last_run_at ?? null)}
                </strong>
              </span>
            </div>

            <button
              type="button"
              onClick={() => void fetchParetoStatus()}
              disabled={loadingPareto}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              title="Atualizar status do checkpoint Pareto"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loadingPareto ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Status</span>
            </button>

            <button
              type="button"
              onClick={() => void handleTriggerParetoBatch()}
              disabled={!isSuperAdmin || triggeringPareto}
              title={
                isSuperAdmin
                  ? 'Enfileira e drena um lote seguro de Pré-Aquecimento Pareto sem bloquear a tela'
                  : 'Restrito a administradores com perfil super_admin'
              }
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {triggeringPareto
                  ? 'Enfileirando...'
                  : 'Iniciar / Continuar Lote Pareto'}
              </span>
            </button>
          </div>
        </div>

        {(paretoStatus?.status === 'paused_quota' || paretoFeedback) && (
          <div className="border-b border-slate-200 px-5 py-2.5 text-xs">
            {paretoStatus?.status === 'paused_quota' && paretoStatus.last_paused_reason && (
              <div className="flex items-center gap-2 text-amber-800">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{paretoStatus.last_paused_reason}</span>
              </div>
            )}
            {paretoFeedback && (
              <div
                className={`mt-1 flex items-center gap-2 ${
                  paretoFeedback.kind === 'ok' ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {paretoFeedback.kind === 'ok' ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{paretoFeedback.message}</span>
              </div>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 divide-y divide-slate-200 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-[repeat(auto-fit,minmax(220px,1fr))] lg:divide-x">
          {paretoNetworkRows.map((net) => {
            const pct =
              net.target > 0
                ? Math.min(100, Math.round((net.skus_collected / net.target) * 100))
                : 0;
            return (
              <div key={net.rede_slug} className="p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-900">{net.rede_nome}</span>
                  <span className="font-mono text-[11px] font-semibold text-slate-700 tabular-nums">
                    {net.skus_collected}/{net.target} ({pct}%)
                  </span>
                </div>

                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className={`h-full transition-all ${
                      pct >= 100 ? 'bg-emerald-600' : 'bg-slate-900'
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>

                <div className="flex items-center justify-between text-[11px] text-slate-500 tabular-nums">
                  <span>
                    Novos EANs:{' '}
                    <strong className="font-semibold text-emerald-700">
                      +{net.new_eans_added}
                    </strong>
                  </span>
                  <span>
                    Cache:{' '}
                    <strong className="font-medium text-slate-700">{net.offers_cached}</strong>
                  </span>
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-5 py-2 text-[11px] text-slate-500 tabular-nums">
          <span>
            Total acumulado:{' '}
            <strong className="font-semibold text-slate-800">
              {paretoStatus?.total_skus_collected ?? 0}/{paretoStatus?.total_target ?? 1400} SKUs
            </strong>{' '}
            ·{' '}
            <strong className="font-semibold text-emerald-700">
              +{paretoStatus?.total_new_eans_added ?? 0} EANs novos
            </strong>{' '}
            · {paretoStatus?.total_classified_by_ai ?? 0} classificados (gemini-3.5-flash-lite)
          </span>
          <span>
            Checkpoint:{' '}
            <strong className="font-mono text-slate-700">
              {paretoStatus?.status ?? 'idle'}
            </strong>
            {paretoJobStatus ? ` · job: ${paretoJobStatus}` : ''}
          </span>
        </div>
      </div>

      {/* Painel 1.5: Oráculo de EAN em Cascata & Índice Determinístico SP (`store_sku_index`) */}
      <EanOracleAndStoreIndexPanel
        apiToken={apiToken}
        adminEmail={adminEmail}
        isSuperAdmin={isSuperAdmin}
        section="networks_and_oracle"
        onAuthFailure={onAuthFailure}
        onCompleted={onRefresh}
      />

      {/* Painel 2: Monitoramento do Cache de Preços das Redes Ativas */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Store className="h-4 w-4 text-slate-500" aria-hidden="true" />
            <h2>Monitoramento de Cache — {networks.length} Redes Integradas</h2>
          </div>
          <span className="text-xs text-slate-500 tabular-nums">
            Coleção <code className="font-mono">store_sku_index</code> ·{' '}
            {overview?.kpis.cache_4_redes_total ?? 0} registros totais
          </span>
        </div>

        {networkRunFeedback && (
          <div
            role="status"
            className={`flex items-center justify-between gap-3 rounded-lg border px-4 py-2.5 text-xs ${
              networkRunFeedback.kind === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : networkRunFeedback.kind === 'warning'
                  ? 'border-amber-200 bg-amber-50 text-amber-800'
                  : 'border-red-200 bg-red-50 text-red-800'
            }`}
          >
            <span>{networkRunFeedback.message}</span>
            <button
              type="button"
              onClick={() => setNetworkRunFeedback(null)}
              className="font-semibold underline underline-offset-2 cursor-pointer"
            >
              Fechar
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-[repeat(auto-fit,minmax(240px,1fr))]">
          {networks.map((net) => {
            const pipelineSlug = resolvePipelineSlug(net.id, net.pipeline_slug);
            const lastRun = net.last_pipeline_run ?? null;
            const isRunningThis = runningNetworkSlug === pipelineSlug;
            const freshPct =
              net.cached_items > 0 ? Math.round((net.fresh_items / net.cached_items) * 100) : 0;
            const statusMeta =
              net.status === 'saudavel'
                ? {
                    label: 'Saudável',
                    textClass: 'text-emerald-700',
                    icon: CheckCircle2,
                  }
                : net.status === 'parcial'
                  ? {
                      label: 'Expirado (>36h)',
                      textClass: 'text-amber-700',
                      icon: Clock,
                    }
                  : {
                      label: 'Sem cache',
                      textClass: 'text-slate-500',
                      icon: AlertTriangle,
                    };
            const StatusIcon = statusMeta.icon;
            const runBadgeClass =
              lastRun?.status === 'OK'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : lastRun?.status === 'PARCIAL'
                  ? 'border-amber-200 bg-amber-50 text-amber-800'
                  : lastRun?.status === 'ERRO'
                    ? 'border-red-200 bg-red-50 text-red-800'
                    : 'border-slate-200 bg-slate-50 text-slate-600';

            return (
              <article
                key={net.id}
                className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 space-y-4"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="font-display text-base font-bold text-slate-900">{net.name}</h3>
                    <p className="text-[11px] font-mono text-slate-400">{pipelineSlug}</p>
                  </div>
                  <div
                    className={`inline-flex items-center gap-1 text-xs font-semibold ${statusMeta.textClass}`}
                  >
                    <StatusIcon className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{statusMeta.label}</span>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2 border-y border-slate-100 py-3 text-center">
                  <div>
                    <p className="text-[11px] text-slate-500">Total</p>
                    <p className="font-display text-lg font-bold tabular-nums text-slate-900">
                      {net.cached_items}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-slate-500">Frescos</p>
                    <p className="font-display text-lg font-bold tabular-nums text-emerald-700">
                      {net.fresh_items}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-slate-500">Expirados</p>
                    <p className="font-display text-lg font-bold tabular-nums text-amber-700">
                      {net.stale_items}
                    </p>
                  </div>
                </div>

                <div className="space-y-1.5 text-[11px] text-slate-500">
                  <div className="flex items-center justify-between">
                    <span>Frescor do cache</span>
                    <span className="font-mono font-semibold tabular-nums text-slate-800">
                      {freshPct}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded bg-slate-100">
                    <div
                      className="h-full bg-emerald-600 transition-all"
                      style={{ width: `${freshPct}%` }}
                    />
                  </div>
                  <p className="pt-1 text-slate-500">
                    Última atualização: {formatShortDateTime(net.last_updated_at)}
                  </p>
                </div>

                {/* Observabilidade da última coleta + botão Rodar agora (Fase D) */}
                <div className="rounded-lg border border-slate-100 bg-slate-50/80 p-3 space-y-2 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-700">Última coleta</span>
                    <span
                      className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${runBadgeClass}`}
                    >
                      {lastRun ? lastRun.status : 'SEM REGISTRO'}
                    </span>
                  </div>
                  {lastRun ? (
                    <div className="space-y-1 text-slate-600 tabular-nums">
                      <div className="flex items-center justify-between gap-2">
                        <span>{formatShortDateTime(lastRun.finished_at || lastRun.attempted_at)}</span>
                        <span className="font-mono text-slate-700">
                          {formatRunDurationMs(lastRun.duration_ms)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span>
                          SKUs:{' '}
                          <strong className="text-slate-900">
                            {lastRun.skus_created + lastRun.skus_updated}
                          </strong>{' '}
                          ({lastRun.pages_scanned} pág.)
                        </span>
                        {lastRun.warnings_count > 0 && (
                          <span className="text-amber-700 font-medium">
                            {lastRun.warnings_count} aviso(s)
                          </span>
                        )}
                      </div>
                      {(lastRun.cause_code || lastRun.http_status) && (
                        <p className="font-mono text-[10px] text-amber-800 truncate" title={lastRun.summary_message ?? undefined}>
                          {lastRun.cause_code ?? 'HTTP'}
                          {lastRun.http_status ? ` · HTTP ${lastRun.http_status}` : ''}
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="text-slate-400">
                      Nenhuma execução registrada no checkpoint ainda.
                    </p>
                  )}

                  <button
                    type="button"
                    disabled={!isSuperAdmin || runningNetworkSlug !== null}
                    onClick={() => void handleRunNetworkNow(pipelineSlug, net.name)}
                    className="mt-1 inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-900 hover:text-white disabled:cursor-not-allowed disabled:opacity-50 transition-colors cursor-pointer"
                  >
                    <Play
                      className={`h-3 w-3 ${isRunningThis ? 'animate-pulse' : ''}`}
                      aria-hidden="true"
                    />
                    <span>{isRunningThis ? 'Coletando fatia...' : 'Rodar agora'}</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </div>

      {/* Painel 3: Auditoria Cotação vs. Checkout Real (`audit_shopping_sessions`) */}
      {(() => {
        const audit = overview?.checkout_audit ?? {
          total_sessions: 0,
          sessions_with_quote: 0,
          sessions_with_regular_comparison: 0,
          sessions_with_real_checkout: 0,
          total_quoted_cesta: 0,
          total_regular_cesta: 0,
          estimated_promo_savings_total: 0,
          estimated_promo_savings_percent: null,
          avg_checkout_delta_brl: null,
          avg_checkout_delta_percent: null,
          avg_abs_error_percent: null,
          accuracy_score_percent: null,
          recent_sessions: [],
        };

        return (
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
              <div className="flex items-center gap-2">
                <Scale className="h-4 w-4 text-slate-600" aria-hidden="true" />
                <h2 className="text-sm font-semibold text-slate-900">
                  Auditoria Cotação vs. Checkout Real
                </h2>
              </div>
              <span className="text-xs text-slate-500 tabular-nums">
                Coleção <code className="font-mono">audit_shopping_sessions</code> ·{' '}
                {audit.total_sessions} sessões registradas
              </span>
            </div>

            <div className="grid grid-cols-1 divide-y divide-slate-200 sm:grid-cols-2 sm:divide-y-0 sm:divide-x lg:grid-cols-4">
              <div className="flex flex-col gap-1 p-5">
                <span className="text-xs font-medium text-slate-500">Sessões Auditadas</span>
                <span className="font-display text-2xl font-bold tabular-nums text-slate-900">
                  {audit.sessions_with_quote}
                  <span className="ml-1 text-sm font-normal text-slate-400">
                    / {audit.total_sessions}
                  </span>
                </span>
                <span className="text-[11px] text-slate-400 tabular-nums">
                  {audit.sessions_with_real_checkout} com checkout real informado
                </span>
              </div>

              <div className="flex flex-col gap-1 p-5">
                <span className="text-xs font-medium text-slate-500">
                  Economia Oferta vs. Regular
                </span>
                <span className="font-display text-2xl font-bold tabular-nums text-emerald-700">
                  {formatBrl(audit.estimated_promo_savings_total)}
                </span>
                <span className="text-[11px] text-slate-400 tabular-nums">
                  {audit.sessions_with_regular_comparison > 0 &&
                  audit.estimated_promo_savings_percent !== null
                    ? `Média de ${audit.estimated_promo_savings_percent}% em ${audit.sessions_with_regular_comparison} cestas`
                    : 'valorFinalCesta vs. valorFinalCestaRegular'}
                </span>
              </div>

              <div className="flex flex-col gap-1 p-5">
                <span className="text-xs font-medium text-slate-500">
                  Desvio Médio no Checkout
                </span>
                <span
                  className={`font-display text-2xl font-bold tabular-nums ${
                    audit.avg_checkout_delta_brl === null
                      ? 'text-slate-400'
                      : Math.abs(audit.avg_checkout_delta_percent ?? 0) <= 5
                        ? 'text-emerald-700'
                        : 'text-amber-700'
                  }`}
                >
                  {audit.avg_checkout_delta_brl !== null
                    ? formatSignedBrl(audit.avg_checkout_delta_brl)
                    : '—'}
                </span>
                <span className="text-[11px] text-slate-400 tabular-nums">
                  {audit.avg_checkout_delta_percent !== null
                    ? `${audit.avg_checkout_delta_percent > 0 ? '+' : ''}${audit.avg_checkout_delta_percent}% frente à cotação`
                    : 'Aguardando checkouts reais'}
                </span>
              </div>

              <div className="flex flex-col gap-1 p-5">
                <span className="text-xs font-medium text-slate-500">Acurácia da Cotação</span>
                <span
                  className={`font-display text-2xl font-bold tabular-nums ${
                    audit.accuracy_score_percent === null
                      ? 'text-slate-400'
                      : audit.accuracy_score_percent >= 92
                        ? 'text-emerald-700'
                        : audit.accuracy_score_percent >= 85
                          ? 'text-amber-700'
                          : 'text-red-700'
                  }`}
                >
                  {audit.accuracy_score_percent !== null
                    ? `${audit.accuracy_score_percent}%`
                    : '—'}
                </span>
                <span className="text-[11px] text-slate-400 tabular-nums">
                  {audit.avg_abs_error_percent !== null
                    ? `Erro médio absoluto: ${audit.avg_abs_error_percent}%`
                    : 'Calculado ao registrar checkout real'}
                </span>
              </div>
            </div>

            <div className="border-t border-slate-200">
              {audit.recent_sessions.length === 0 ? (
                <div className="px-5 py-6 text-center text-xs text-slate-500">
                  Nenhuma sessão registrada em <code className="font-mono">audit_shopping_sessions</code> ainda.
                </div>
              ) : (
                <div className="max-h-[280px] overflow-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                      <tr>
                        <th className="px-5 py-2.5 font-semibold">Sessão / Rede</th>
                        <th className="px-4 py-2.5 text-right font-semibold">Cotação Oferta</th>
                        <th className="px-4 py-2.5 text-right font-semibold">Cotação Regular</th>
                        <th className="px-4 py-2.5 text-right font-semibold">Economia Oferta</th>
                        <th className="px-4 py-2.5 text-right font-semibold">Checkout Real</th>
                        <th className="px-5 py-2.5 text-right font-semibold">Desvio</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 tabular-nums">
                      {audit.recent_sessions.map((row) => (
                        <tr
                          key={row.id}
                          onClick={() =>
                            setInspectedRecord({
                              record: row as unknown as Record<string, unknown>,
                              title: `${row.rede} · Sessão ${row.id}`,
                              subtitle: 'audit_shopping_sessions',
                            })
                          }
                          className="hover:bg-slate-50 transition-colors cursor-pointer"
                        >
                          <td className="px-5 py-2.5">
                            <div className="font-medium text-slate-900">{row.rede}</div>
                            <div className="font-mono text-[11px] text-slate-400">
                              {row.id} · {formatShortDateTime(row.closed_at)}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-right font-medium text-slate-900">
                            {formatBrl(row.valor_final_cesta)}
                          </td>
                          <td className="px-4 py-2.5 text-right text-slate-600">
                            {formatBrl(row.valor_final_cesta_regular)}
                          </td>
                          <td className="px-4 py-2.5 text-right text-emerald-700 font-medium">
                            {row.economia_oferta_brl !== null
                              ? `${formatBrl(row.economia_oferta_brl)}${
                                  row.economia_oferta_percent !== null
                                    ? ` (-${row.economia_oferta_percent}%)`
                                    : ''
                                }`
                              : '—'}
                          </td>
                          <td className="px-4 py-2.5 text-right font-medium text-slate-900">
                            {formatBrl(row.valor_real_checkout)}
                          </td>
                          <td
                            className={`px-5 py-2.5 text-right font-medium ${
                              row.desvio_checkout_brl === null
                                ? 'text-slate-400'
                                : Math.abs(row.desvio_checkout_percent ?? 0) <= 5
                                  ? 'text-emerald-700'
                                  : 'text-amber-700'
                            }`}
                          >
                            {row.desvio_checkout_brl !== null
                              ? `${formatSignedBrl(row.desvio_checkout_brl)} (${
                                  (row.desvio_checkout_percent ?? 0) > 0 ? '+' : ''
                                }${row.desvio_checkout_percent ?? 0}%)`
                              : 'Não informado'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        );
      })()}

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
