import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Download,
  Eye,
  Loader2,
  RefreshCw,
  Search,
  Target,
  TrendingUp,
} from 'lucide-react';
import type {
  PredictionAccuracyOverviewPayload,
  PredictionAnomalyCode,
  PredictionAuditItemRow,
  PredictionCalcModeKey,
  PredictionUrgencyKey,
} from '../../functions/predictionAccuracyRoutes.ts';
import {
  exportRowsToCsv,
  exportRowsToJson,
  exportRowsToXlsxBlob,
} from '../../utils/tableExport.ts';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';
import { RecordDetailDrawer } from './RecordDetailDrawer.tsx';

export interface PredictionAccuracyTabProps {
  apiToken: string;
  adminEmail: string;
  onAuthFailure: (response: Response) => Promise<void>;
}

function buildAuthHeaders(apiToken: string, adminEmail: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const trimmedToken = apiToken.trim();
  if (trimmedToken) headers.Authorization = `Bearer ${trimmedToken}`;
  const trimmedEmail = adminEmail.trim();
  if (trimmedEmail) headers['X-Admin-Email'] = trimmedEmail;
  return headers;
}

function formatDateTimePt(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const URGENCY_COLORS: Record<PredictionUrgencyKey, string> = {
  buy_now: '#dc2626',
  soon: '#d97706',
  not_needed: '#059669',
  inactive: '#64748b',
};

const MODE_COLORS: Record<PredictionCalcModeKey, string> = {
  normalized_ema: '#10b981',
  burn_rate_90d: '#059669',
  seasonal_13m: '#2563eb',
  category_prior: '#6366f1',
  calibrated: '#d97706',
  passive_memory: '#64748b',
  basal_v6: '#0ea5e9',
};

export function PredictionAccuracyTab({
  apiToken,
  adminEmail,
  onAuthFailure,
}: PredictionAccuracyTabProps) {
  const [data, setData] = useState<PredictionAccuracyOverviewPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  // Filtros da tabela auditável
  const [tableView, setTableView] = useState<'items' | 'backtest'>('items');
  const [selectedUid, setSelectedUid] = useState<string>('all');
  const [urgencyFilter, setUrgencyFilter] = useState<'all' | PredictionUrgencyKey>('all');
  const [modeFilter, setModeFilter] = useState<'all' | PredictionCalcModeKey>('all');
  const [anomalyFilter, setAnomalyFilter] = useState<'all' | 'only_anomalies' | PredictionAnomalyCode>('all');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [includeTestAccounts, setIncludeTestAccounts] = useState<boolean>(false);

  // Inspeção em 1 clique
  const [inspectedRecord, setInspectedRecord] = useState<{
    record: Record<string, unknown>;
    title?: string;
    subtitle?: string;
  } | null>(null);

  const loadOverview = useCallback(
    async (force = false, includeTestOverride?: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const effectiveIncludeTest =
          includeTestOverride !== undefined ? includeTestOverride : includeTestAccounts;
        const params = new URLSearchParams();
        if (force) params.set('force', '1');
        if (effectiveIncludeTest) params.set('include_test', '1');
        const qs = params.toString();
        const url = `/api/admin/predictions/accuracy-overview${qs ? `?${qs}` : ''}`;
        const res = await fetch(url, { headers: buildAuthHeaders(apiToken, adminEmail) });
        if (res.status === 401 || res.status === 403) {
          await onAuthFailure(res);
          return;
        }
        const parsed = await parseJsonResponseSafe<
          PredictionAccuracyOverviewPayload & { error?: { message?: string } | string }
        >(res, url, 'Não foi possível carregar o painel de Previsão & Acurácia.');
        if (!parsed.ok) {
          setError(parsed.errorMessage);
          return;
        }
        setData(parsed.data);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Erro de rede ao carregar Previsão & Acurácia.');
      } finally {
        setLoading(false);
      }
    },
    [apiToken, adminEmail, onAuthFailure, includeTestAccounts],
  );

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  const filteredItems = useMemo<PredictionAuditItemRow[]>(() => {
    if (!data) return [];
    const needle = searchTerm.trim().toLowerCase();
    return data.items.filter((item) => {
      if (selectedUid !== 'all' && item.uid !== selectedUid) return false;
      if (urgencyFilter !== 'all' && item.urgency_status !== urgencyFilter) return false;
      if (modeFilter !== 'all' && item.calc_mode !== modeFilter) return false;
      if (anomalyFilter === 'only_anomalies' && !item.has_anomaly) return false;
      if (
        anomalyFilter !== 'all' &&
        anomalyFilter !== 'only_anomalies' &&
        !item.anomalies.includes(anomalyFilter)
      ) {
        return false;
      }
      if (needle) {
        const hay = `${item.display_name} ${item.product_type_key} ${item.user_label} ${item.categoria_macro}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [data, selectedUid, urgencyFilter, modeFilter, anomalyFilter, searchTerm]);

  const filteredBacktestSamples = useMemo(() => {
    if (!data) return [];
    const needle = searchTerm.trim().toLowerCase();
    return data.backtest.samples.filter((s) => {
      if (selectedUid !== 'all' && s.uid !== selectedUid) return false;
      if (needle) {
        const hay = `${s.display_name} ${s.product_type_key} ${s.user_label}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [data, selectedUid, searchTerm]);

  const handleExport = async (format: 'xlsx' | 'csv' | 'json') => {
    const stamp = new Date().toISOString().slice(0, 10);
    const collectionName =
      tableView === 'items' ? 'previsoes_acuracia_itens' : 'previsoes_backtest_walkforward';
    const rows: Array<Record<string, unknown>> =
      tableView === 'items'
        ? filteredItems.map((it) => ({
            uid: it.uid,
            usuario: it.user_label,
            product_type_key: it.product_type_key,
            display_name: it.display_name,
            categoria_macro: it.categoria_macro,
            origem: it.origem,
            urgency_status: it.urgency_status,
            calc_mode: it.calc_mode,
            ciclo_medio_dias: it.ciclo_medio_dias,
            days_until_next: it.days_until_next,
            last_unit_price: it.last_unit_price,
            purchase_count: it.purchase_count,
            active_feedback_type: it.active_feedback_type ?? '',
            decayed_from_buy_now: it.decayed_from_buy_now,
            anomalies: it.anomaly_labels.join(' | '),
          }))
        : filteredBacktestSamples.map((s) => ({
            uid: s.uid,
            usuario: s.user_label,
            product_type_key: s.product_type_key,
            display_name: s.display_name,
            previous_purchase_date: s.previous_purchase_date,
            actual_purchase_date: s.actual_purchase_date,
            predicted_cycle_days: s.predicted_cycle_days,
            actual_interval_days: s.actual_interval_days,
            error_days: s.error_days,
            abs_error_days: s.abs_error_days,
            window_outcome: s.window_outcome,
          }));

    if (format === 'xlsx') {
      const blob = await exportRowsToXlsxBlob({ collectionName, rows });
      triggerBlobDownload(blob, `recompra_${collectionName}_${stamp}.xlsx`);
    } else if (format === 'csv') {
      const csv = exportRowsToCsv({ collectionName, rows });
      triggerBlobDownload(
        new Blob([csv], { type: 'text/csv;charset=utf-8' }),
        `recompra_${collectionName}_${stamp}.csv`,
      );
    } else {
      const json = exportRowsToJson({ collectionName, rows });
      triggerBlobDownload(
        new Blob([json], { type: 'application/json;charset=utf-8' }),
        `recompra_${collectionName}_${stamp}.json`,
      );
    }
  };

  const maxModeCount = useMemo(() => {
    if (!data) return 1;
    return Math.max(1, ...data.distributions.by_calc_mode.map((m) => m.count));
  }, [data]);

  const maxFeedbackCount = useMemo(() => {
    if (!data) return 1;
    return Math.max(1, ...data.distributions.by_feedback_action.map((f) => f.count));
  }, [data]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Target className="h-5 w-5 text-indigo-600" aria-hidden="true" />
            <h1 className="text-lg font-bold tracking-tight text-slate-900">
              Previsão & Acurácia — Observabilidade do Motor 3.0
            </h1>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            Distribuição de urgência e modos de cálculo, feedbacks refletidos, decaimento <span className="font-mono">buy_now → inactive</span>, monitor de anomalias e backtest walk-forward.
            {data && (
              <span className="ml-2 text-slate-400">
                Atualizado: {formatDateTimePt(data.generated_at)}
                {data.cached ? ' (cache 45s)' : ''}
              </span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeTestAccounts}
              disabled={loading}
              onChange={(e) => {
                const next = e.target.checked;
                setIncludeTestAccounts(next);
                setSelectedUid('all');
              }}
              className="h-3.5 w-3.5 rounded border-slate-300 text-slate-900 focus:ring-slate-500 cursor-pointer disabled:opacity-50"
            />
            <span>Incluir contas de teste</span>
            {data && !includeTestAccounts && data.summary.excluded_test_users_count > 0 && (
              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 tabular-nums">
                {data.summary.excluded_test_users_count} oculta(s)
              </span>
            )}
          </label>
          <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white p-0.5 text-xs">
            <button
              type="button"
              onClick={() => void handleExport('xlsx')}
              disabled={!data}
              className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              .xlsx
            </button>
            <button
              type="button"
              onClick={() => void handleExport('csv')}
              disabled={!data}
              className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              .csv
            </button>
            <button
              type="button"
              onClick={() => void handleExport('json')}
              disabled={!data}
              className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              .json
            </button>
          </div>
          <button
            type="button"
            onClick={() => void loadOverview(true)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Atualizar
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800"
        >
          <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {loading && !data ? (
        <div className="flex items-center justify-center rounded-xl border border-slate-200 bg-white py-16 text-sm text-slate-500">
          <Loader2 className="mr-2 h-4 w-4 animate-spin text-indigo-600" aria-hidden="true" />
          Calculando métricas do Motor 3.0 e backtest walk-forward...
        </div>
      ) : data ? (
        <>
          {/* KPIs de Acurácia */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Erro Walk-Forward (MAE / MedAE)
                </span>
                <TrendingUp className="h-4 w-4 text-indigo-600" aria-hidden="true" />
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-slate-900 tabular-nums">
                  {data.backtest.mae_days !== null ? `${data.backtest.mae_days.toFixed(1)}d` : '—'}
                </span>
                <span className="text-xs text-slate-500 tabular-nums">
                  MedAE: {data.backtest.medae_days !== null ? `${data.backtest.medae_days.toFixed(1)}d` : '—'}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
                Viés médio:{' '}
                {data.backtest.mean_bias_days !== null
                  ? `${data.backtest.mean_bias_days >= 0 ? '+' : ''}${data.backtest.mean_bias_days.toFixed(1)}d`
                  : '—'}{' '}
                · {data.backtest.evaluated_repurchases} recompras reais
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Acerto na Janela (buy_now / soon)
                </span>
                <Target className="h-4 w-4 text-emerald-600" aria-hidden="true" />
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-slate-900 tabular-nums">
                  {data.backtest.window_hit_rate_pct !== null
                    ? `${data.backtest.window_hit_rate_pct.toFixed(1)}%`
                    : '—'}
                </span>
                <span className="text-xs text-slate-500 tabular-nums">
                  {data.backtest.evaluated_items} itens avaliados
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
                Cedo: {data.backtest.early_purchase_pct ?? 0}% · Tarde: {data.backtest.late_purchase_pct ?? 0}%
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Feedbacks Refletidos
                </span>
                <Activity className="h-4 w-4 text-amber-600" aria-hidden="true" />
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-slate-900 tabular-nums">
                  {data.summary.feedback_reflected_count}
                </span>
                <span className="text-xs text-slate-500 tabular-nums">
                  ({data.summary.feedback_reflected_pct.toFixed(1)}% das previsões)
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
                Ciclos calibrados por feedback: {data.summary.feedback_calibrated_count}
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Decaimento & Anomalias
                </span>
                <AlertTriangle className="h-4 w-4 text-red-600" aria-hidden="true" />
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-slate-900 tabular-nums">
                  {data.summary.anomalies_items_count}
                </span>
                <span className="text-xs text-slate-500 tabular-nums">
                  anomalias ({data.summary.anomalies_rate_pct.toFixed(1)}%)
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
                Decaimento buy_now→inactive: {data.summary.decayed_from_buy_now_count} ({data.summary.decay_rate_pct.toFixed(1)}%)
              </p>
            </div>
          </div>

          {/* 3 Gráficos SVG Limpos */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            {/* SVG 1: Urgência & Origem */}
            <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
              <div>
                <h2 className="text-sm font-bold text-slate-900">Origem & Urgência</h2>
                <p className="text-[11px] text-slate-500 tabular-nums">
                  {data.summary.total_metrics} previsões em {data.summary.active_users_count} usuários ({data.summary.total_compras} NFs)
                </p>
              </div>

              {/* Barra empilhada SVG: real_history vs basal_v6 */}
              <div>
                <div className="mb-1 flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-emerald-700 tabular-nums">
                    Histórico real: {data.summary.real_history_count} ({data.summary.real_history_pct.toFixed(1)}%)
                  </span>
                  <span className="font-semibold text-sky-700 tabular-nums">
                    Basal v6: {data.summary.basal_v6_count} ({data.summary.basal_v6_pct.toFixed(1)}%)
                  </span>
                </div>
                <svg viewBox="0 0 320 14" className="w-full h-3.5" role="img" aria-label="Origem real_history vs basal_v6">
                  <rect x={0} y={0} width={320} height={14} rx={7} fill="#e0f2fe" />
                  <rect
                    x={0}
                    y={0}
                    width={Math.round((data.summary.real_history_pct / 100) * 320)}
                    height={14}
                    rx={7}
                    fill="#059669"
                  />
                </svg>
              </div>

              {/* Barras SVG por Urgência */}
              <svg viewBox="0 0 340 132" className="w-full h-auto" role="img" aria-label="Distribuição por urgência">
                {data.distributions.by_urgency.map((row, idx) => {
                  const y = idx * 32 + 4;
                  const barW = Math.round((row.pct / 100) * 155);
                  return (
                    <g key={row.key} transform={`translate(0, ${y})`}>
                      <text x={0} y={16} fontSize={11} fontWeight={600} fill="#334155">
                        {row.label}
                      </text>
                      <rect x={118} y={6} width={155} height={12} rx={4} fill="#f1f5f9" />
                      {barW > 0 && (
                        <rect
                          x={118}
                          y={6}
                          width={Math.max(4, barW)}
                          height={12}
                          rx={4}
                          fill={URGENCY_COLORS[row.key]}
                        />
                      )}
                      <text
                        x={280}
                        y={16}
                        fontSize={10.5}
                        fontWeight={600}
                        fill="#0f172a"
                        style={{ fontVariantNumeric: 'tabular-nums' }}
                      >
                        {row.count} ({row.pct.toFixed(0)}%)
                      </text>
                    </g>
                  );
                })}
              </svg>
            </section>

            {/* SVG 2: Modos de Cálculo */}
            <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
              <div>
                <h2 className="text-sm font-bold text-slate-900">Modos de Cálculo (Motor 3.0)</h2>
                <p className="text-[11px] text-slate-500">
                  Clique em um modo para filtrar a tabela auditável abaixo
                </p>
              </div>

              <svg viewBox="0 0 340 186" className="w-full h-auto" role="img" aria-label="Distribuição por modo de cálculo">
                {data.distributions.by_calc_mode.map((row, idx) => {
                  const y = idx * 30 + 4;
                  const barW =
                    row.count > 0 ? Math.max(5, Math.round((row.count / maxModeCount) * 135)) : 0;
                  const isActive = modeFilter === row.key;
                  return (
                    <g
                      key={row.key}
                      transform={`translate(0, ${y})`}
                      onClick={() => setModeFilter((prev) => (prev === row.key ? 'all' : row.key))}
                      className="cursor-pointer"
                    >
                      <rect
                        x={0}
                        y={0}
                        width={340}
                        height={24}
                        rx={4}
                        fill={isActive ? '#eef2ff' : 'transparent'}
                      />
                      <text
                        x={4}
                        y={16}
                        fontSize={11}
                        fontWeight={isActive ? 700 : 500}
                        fill={isActive ? '#3730a3' : '#334155'}
                      >
                        {row.label}
                      </text>
                      <rect x={132} y={6} width={135} height={12} rx={4} fill="#f1f5f9" />
                      {barW > 0 && (
                        <rect
                          x={132}
                          y={6}
                          width={barW}
                          height={12}
                          rx={4}
                          fill={MODE_COLORS[row.key]}
                        />
                      )}
                      <text
                        x={274}
                        y={16}
                        fontSize={10.5}
                        fontWeight={600}
                        fill="#0f172a"
                        style={{ fontVariantNumeric: 'tabular-nums' }}
                      >
                        {row.count} ({row.pct.toFixed(0)}%)
                      </text>
                    </g>
                  );
                })}
              </svg>
            </section>

            {/* SVG 3: Feedbacks Refletidos & Backtest */}
            <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
              <div>
                <h2 className="text-sm font-bold text-slate-900">Feedbacks & Janela Walk-Forward</h2>
                <p className="text-[11px] text-slate-500">
                  Sinais aplicados no recálculo e precisão de janela nas recompras reais
                </p>
              </div>

              <svg viewBox="0 0 340 144" className="w-full h-auto" role="img" aria-label="Distribuição de feedbacks refletidos">
                {data.distributions.by_feedback_action.map((row, idx) => {
                  const y = idx * 28 + 4;
                  const barW =
                    row.count > 0 ? Math.max(5, Math.round((row.count / maxFeedbackCount) * 145)) : 0;
                  return (
                    <g key={row.key} transform={`translate(0, ${y})`}>
                      <text x={0} y={15} fontSize={11} fontWeight={500} fill="#334155">
                        {row.label}
                      </text>
                      <rect x={128} y={5} width={145} height={11} rx={4} fill="#f1f5f9" />
                      {barW > 0 && (
                        <rect x={128} y={5} width={barW} height={11} rx={4} fill="#f59e0b" />
                      )}
                      <text
                        x={280}
                        y={15}
                        fontSize={10.5}
                        fontWeight={600}
                        fill="#0f172a"
                        style={{ fontVariantNumeric: 'tabular-nums' }}
                      >
                        {row.count}
                      </text>
                    </g>
                  );
                })}
              </svg>

              {/* Barra SVG Walk-Forward: Acerto vs Cedo vs Tarde */}
              <div className="border-t border-slate-100 pt-3">
                <p className="mb-1 text-[11px] font-semibold text-slate-700">
                  Desfecho Walk-Forward (n={data.backtest.evaluated_repurchases})
                </p>
                <svg viewBox="0 0 320 14" className="w-full h-3.5" role="img" aria-label="Desfecho do backtest walk-forward">
                  <rect x={0} y={0} width={320} height={14} rx={7} fill="#e2e8f0" />
                  {data.backtest.evaluated_repurchases > 0 && (
                    <>
                      <rect
                        x={0}
                        y={0}
                        width={Math.round(((data.backtest.window_hit_rate_pct ?? 0) / 100) * 320)}
                        height={14}
                        rx={7}
                        fill="#10b981"
                      />
                      <rect
                        x={Math.round(((data.backtest.window_hit_rate_pct ?? 0) / 100) * 320)}
                        y={0}
                        width={Math.round(((data.backtest.early_purchase_pct ?? 0) / 100) * 320)}
                        height={14}
                        fill="#f59e0b"
                      />
                    </>
                  )}
                </svg>
                <div className="mt-1.5 flex items-center justify-between text-[10px] text-slate-500 tabular-nums">
                  <span className="text-emerald-700 font-semibold">
                    Na janela: {data.backtest.window_hit_rate_pct ?? 0}%
                  </span>
                  <span className="text-amber-700 font-semibold">
                    Cedo: {data.backtest.early_purchase_pct ?? 0}%
                  </span>
                  <span className="text-slate-600 font-semibold">
                    Tarde: {data.backtest.late_purchase_pct ?? 0}%
                  </span>
                </div>
              </div>
            </section>
          </div>

          {/* Monitor de Anomalias (cards clicáveis) */}
          <section className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-600" aria-hidden="true" />
                <h2 className="text-sm font-bold text-slate-900">
                  Monitor de Anomalias de Previsão
                </h2>
              </div>
              {anomalyFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => setAnomalyFilter('all')}
                  className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 cursor-pointer"
                >
                  Mostrar todos os itens
                </button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
              <button
                type="button"
                onClick={() => {
                  setTableView('items');
                  setAnomalyFilter((prev) => (prev === 'only_anomalies' ? 'all' : 'only_anomalies'));
                }}
                className={`rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer ${
                  anomalyFilter === 'only_anomalies'
                    ? 'border-red-300 bg-red-50'
                    : 'border-slate-200 bg-slate-50/70 hover:bg-slate-100'
                }`}
              >
                <p className="text-[10px] font-semibold uppercase text-slate-500">Total com anomalia</p>
                <p className="mt-0.5 text-lg font-bold text-red-700 tabular-nums">
                  {data.summary.anomalies_items_count}
                </p>
              </button>
              {data.distributions.by_anomaly_code.map((a) => (
                <button
                  key={a.key}
                  type="button"
                  onClick={() => {
                    setTableView('items');
                    setAnomalyFilter((prev) => (prev === a.key ? 'all' : a.key));
                  }}
                  className={`rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer ${
                    anomalyFilter === a.key
                      ? 'border-amber-400 bg-amber-50'
                      : 'border-slate-200 bg-white hover:bg-slate-50'
                  }`}
                >
                  <p className="text-[10px] font-semibold uppercase text-slate-500 truncate">
                    {a.label}
                  </p>
                  <p className="mt-0.5 text-lg font-bold text-slate-900 tabular-nums">{a.count}</p>
                </button>
              ))}
            </div>
          </section>

          {/* Tabela Auditável: Itens/Anomalias vs Backtest Walk-Forward */}
          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1">
                  <button
                    type="button"
                    onClick={() => setTableView('items')}
                    className={`rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                      tableView === 'items'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Itens & Anomalias ({filteredItems.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setTableView('backtest')}
                    className={`rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                      tableView === 'backtest'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Amostras Walk-Forward ({filteredBacktestSamples.length})
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative min-w-[200px]">
                    <Search
                      className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400"
                      aria-hidden="true"
                    />
                    <input
                      type="text"
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      placeholder="Buscar produto, chave ou usuário..."
                      className="w-full rounded-lg border border-slate-200 py-1.5 pl-8 pr-3 text-xs text-slate-800 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>

                  <select
                    aria-label="Filtrar por usuário"
                    value={selectedUid}
                    onChange={(e) => setSelectedUid(e.target.value)}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800"
                  >
                    <option value="all">Todos os usuários ({data.users.length})</option>
                    {data.users.map((u) => (
                      <option key={u.uid} value={u.uid}>
                        {u.display_name} ({u.metrics_total} prev. · {u.anomalies_count} anom.)
                      </option>
                    ))}
                  </select>

                  {tableView === 'items' && (
                    <>
                      <select
                        aria-label="Filtrar por urgência"
                        value={urgencyFilter}
                        onChange={(e) => setUrgencyFilter(e.target.value as 'all' | PredictionUrgencyKey)}
                        className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800"
                      >
                        <option value="all">Todas as urgências</option>
                        <option value="buy_now">Comprar agora</option>
                        <option value="soon">Em breve</option>
                        <option value="not_needed">Em dia</option>
                        <option value="inactive">Inativo</option>
                      </select>

                      <select
                        aria-label="Filtrar por modo de cálculo"
                        value={modeFilter}
                        onChange={(e) => setModeFilter(e.target.value as 'all' | PredictionCalcModeKey)}
                        className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800"
                      >
                        <option value="all">Todos os modos</option>
                        <option value="normalized_ema">Taxa Normalizada (EMA)</option>
                        <option value="burn_rate_90d">Burn Rate 90d</option>
                        <option value="seasonal_13m">Sazonal 13m</option>
                        <option value="category_prior">Prior de Categoria</option>
                        <option value="calibrated">Calibrado (Feedback)</option>
                        <option value="passive_memory">Memória Passiva</option>
                        <option value="basal_v6">Perfil Basal v6</option>
                      </select>
                    </>
                  )}
                </div>
              </div>
            </div>

            {tableView === 'items' ? (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <tr>
                      <th className="px-4 py-2.5">Produto / Usuário</th>
                      <th className="px-4 py-2.5">Origem & Modo</th>
                      <th className="px-4 py-2.5">Urgência</th>
                      <th className="px-4 py-2.5 text-right">Ciclo / Faltam</th>
                      <th className="px-4 py-2.5 text-right">Último Preço</th>
                      <th className="px-4 py-2.5">Sinais & Anomalias</th>
                      <th className="px-4 py-2.5 text-right">Ação</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredItems.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-4 py-10 text-center text-xs text-slate-400">
                          Nenhum item de previsão corresponde aos filtros atuais.
                        </td>
                      </tr>
                    ) : (
                      filteredItems.slice(0, 200).map((item) => (
                        <tr
                          key={item.id}
                          onClick={() =>
                            setInspectedRecord({
                              record: item.raw,
                              title: item.display_name,
                              subtitle: `users/${item.uid}/metricas_previsoes/${item.product_type_key}`,
                            })
                          }
                          className="hover:bg-slate-50/90 cursor-pointer transition-colors"
                        >
                          <td className="px-4 py-2.5">
                            <p className="font-semibold text-slate-900">{item.display_name}</p>
                            <p className="text-[10px] text-slate-500">
                              {item.user_label} · <span className="font-mono">{item.product_type_key}</span>
                            </p>
                          </td>
                          <td className="px-4 py-2.5">
                            <p className="font-medium text-slate-800">{item.calc_mode}</p>
                            <p className="text-[10px] text-slate-500">
                              {item.origem === 'real_history'
                                ? `Histórico real (${item.purchase_count}x)`
                                : 'Basal v6'}
                            </p>
                          </td>
                          <td className="px-4 py-2.5">
                            <span
                              className="inline-block rounded px-2 py-0.5 text-[10px] font-semibold text-white"
                              style={{ backgroundColor: URGENCY_COLORS[item.urgency_status] }}
                            >
                              {item.urgency_status}
                            </span>
                            {item.decayed_from_buy_now && (
                              <p className="mt-0.5 text-[10px] text-slate-500">Decaiu de buy_now</p>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums">
                            <p className="font-semibold text-slate-900">
                              {item.ciclo_medio_dias !== null ? `${item.ciclo_medio_dias}d` : '—'}
                            </p>
                            <p className="text-[10px] text-slate-500">
                              {item.days_until_next !== null ? `${item.days_until_next}d` : '—'}
                            </p>
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums">
                            {item.last_unit_price !== null
                              ? `R$ ${item.last_unit_price.toFixed(2)}`
                              : '—'}
                          </td>
                          <td className="px-4 py-2.5">
                            {item.has_anomaly ? (
                              <p className="font-semibold text-red-700">
                                {item.anomaly_labels.join(' · ')}
                              </p>
                            ) : (
                              <span className="text-emerald-700">Sem anomalia</span>
                            )}
                            {item.active_feedback_type && (
                              <p className="mt-0.5 text-[10px] text-amber-700">
                                Feedback: {item.active_feedback_type}
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setInspectedRecord({
                                  record: item.raw,
                                  title: item.display_name,
                                  subtitle: `users/${item.uid}/metricas_previsoes/${item.product_type_key}`,
                                });
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                            >
                              <Eye className="h-3 w-3" aria-hidden="true" />
                              Inspecionar
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <tr>
                      <th className="px-4 py-2.5">Produto / Usuário</th>
                      <th className="px-4 py-2.5">Compra Anterior → Real</th>
                      <th className="px-4 py-2.5 text-right">Ciclo Previsto</th>
                      <th className="px-4 py-2.5 text-right">Intervalo Real</th>
                      <th className="px-4 py-2.5 text-right">Erro (Viés)</th>
                      <th className="px-4 py-2.5">Desfecho Janela</th>
                      <th className="px-4 py-2.5 text-right">Ação</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredBacktestSamples.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-4 py-10 text-center text-xs text-slate-400">
                          Ainda não há itens com 3+ compras reais distintas para walk-forward neste filtro.
                        </td>
                      </tr>
                    ) : (
                      filteredBacktestSamples.map((s) => (
                        <tr
                          key={s.id}
                          onClick={() =>
                            setInspectedRecord({
                              record: s as unknown as Record<string, unknown>,
                              title: `Backtest: ${s.display_name}`,
                              subtitle: `${s.user_label} · ${s.actual_purchase_date}`,
                            })
                          }
                          className="hover:bg-slate-50/90 cursor-pointer"
                        >
                          <td className="px-4 py-2.5">
                            <p className="font-semibold text-slate-900">{s.display_name}</p>
                            <p className="text-[10px] text-slate-500">
                              {s.user_label} · <span className="font-mono">{s.product_type_key}</span>
                            </p>
                          </td>
                          <td className="px-4 py-2.5 tabular-nums text-slate-700">
                            {s.previous_purchase_date} → {s.actual_purchase_date}
                          </td>
                          <td className="px-4 py-2.5 text-right font-semibold text-slate-900 tabular-nums">
                            {s.predicted_cycle_days}d
                          </td>
                          <td className="px-4 py-2.5 text-right font-semibold text-slate-900 tabular-nums">
                            {s.actual_interval_days}d
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums">
                            <span
                              className={
                                s.abs_error_days <= 4
                                  ? 'font-semibold text-emerald-700'
                                  : 'font-semibold text-slate-700'
                              }
                            >
                              {s.error_days >= 0 ? `+${s.error_days}d` : `${s.error_days}d`}
                            </span>
                          </td>
                          <td className="px-4 py-2.5">
                            <span
                              className={`inline-block rounded px-2 py-0.5 text-[10px] font-semibold ${
                                s.window_outcome === 'hit_window'
                                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                  : s.window_outcome === 'early'
                                    ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                    : 'bg-slate-100 text-slate-700 border border-slate-200'
                              }`}
                            >
                              {s.window_outcome === 'hit_window'
                                ? 'Acerto na janela'
                                : s.window_outcome === 'early'
                                  ? 'Comprou antes'
                                  : 'Comprou depois'}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setInspectedRecord({
                                  record: s as unknown as Record<string, unknown>,
                                  title: `Backtest: ${s.display_name}`,
                                  subtitle: `${s.user_label} · ${s.actual_purchase_date}`,
                                });
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                            >
                              <Eye className="h-3 w-3" aria-hidden="true" />
                              Inspecionar
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : null}

      <RecordDetailDrawer
        record={inspectedRecord?.record ?? null}
        title={inspectedRecord?.title}
        subtitle={inspectedRecord?.subtitle}
        onClose={() => setInspectedRecord(null)}
      />
    </div>
  );
}
