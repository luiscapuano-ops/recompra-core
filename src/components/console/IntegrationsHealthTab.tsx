import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  Loader2,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  WifiOff,
  Zap,
} from 'lucide-react';
import type {
  ExternalApiErrorSample,
  ExternalApiProviderId,
  IntegrationsHealthReport,
  ProviderHealthSummary,
  ProviderPingResult,
} from '../../services/apiTelemetryService.ts';
import {
  exportRowsToCsv,
  exportRowsToJson,
  exportRowsToXlsxBlob,
} from '../../utils/tableExport.ts';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';
import { RecordDetailDrawer } from './RecordDetailDrawer.tsx';

export interface IntegrationsHealthTabProps {
  apiToken: string;
  adminEmail: string;
  onAuthFailure: (response: Response) => Promise<void>;
}

type CategoryFilter = 'all' | 'fiscal' | 'retail_network' | 'ai_catalog' | 'inbox';

function buildAuthHeaders(apiToken: string, adminEmail: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const trimmedToken = apiToken.trim();
  if (trimmedToken) headers.Authorization = `Bearer ${trimmedToken}`;
  const trimmedEmail = adminEmail.trim();
  if (trimmedEmail) headers['X-Admin-Email'] = trimmedEmail;
  return headers;
}

function formatDateTimePt(iso: string | null | undefined): string {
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

function billingLabel(mode: ProviderHealthSummary['billing_mode']): string {
  switch (mode) {
    case 'per_success_credit':
      return 'Crédito por sucesso (code 200)';
    case 'daily_quota':
      return 'Cota diária controlada';
    case 'metered_tokens':
      return 'Consumo por tokens';
    default:
      return 'Gratuito / Sem tarifa';
  }
}

function categoryLabel(cat: ProviderHealthSummary['category']): string {
  switch (cat) {
    case 'fiscal':
      return 'Fiscal (SEFAZ)';
    case 'retail_network':
      return 'Rede Varejista';
    case 'ai':
      return 'IA Generativa';
    case 'catalog':
      return 'Catálogo GTIN';
    case 'inbox':
      return 'Caixa de E-mail';
  }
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

export function IntegrationsHealthTab({
  apiToken,
  adminEmail,
  onAuthFailure,
}: IntegrationsHealthTabProps) {
  const [report, setReport] = useState<IntegrationsHealthReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [searchTerm, setSearchTerm] = useState<string>('');

  const [pingingId, setPingingId] = useState<ExternalApiProviderId | null>(null);
  const [pingResults, setPingResults] = useState<
    Partial<Record<ExternalApiProviderId, ProviderPingResult>>
  >({});

  const [inspectedRecord, setInspectedRecord] = useState<{
    record: Record<string, unknown>;
    title?: string;
    subtitle?: string;
  } | null>(null);

  const loadHealth = useCallback(
    async (force = false) => {
      setLoading(true);
      setError(null);
      try {
        const url = force
          ? '/api/admin/integrations/health?force=1'
          : '/api/admin/integrations/health';
        const res = await fetch(url, {
          headers: buildAuthHeaders(apiToken, adminEmail),
        });
        if (res.status === 401 || res.status === 403) {
          await onAuthFailure(res);
          return;
        }
        const parsed = await parseJsonResponseSafe<
          IntegrationsHealthReport & { error?: { message?: string } | string }
        >(res, url, 'Não foi possível carregar o status das APIs externas.');
        if (!parsed.ok) {
          setError(parsed.errorMessage);
          return;
        }
        if (!parsed.data.ok) {
          const msg =
            typeof parsed.data.error === 'string'
              ? parsed.data.error
              : parsed.data.error?.message ?? 'Resposta inválida ao consultar integrações.';
          setError(msg);
          return;
        }
        setReport(parsed.data);
      } catch (err) {
        setError(
          err instanceof Error
            ? `Erro de rede ao consultar saúde das APIs: ${err.message}`
            : 'Erro de rede ao consultar saúde das APIs.',
        );
      } finally {
        setLoading(false);
      }
    },
    [adminEmail, apiToken, onAuthFailure],
  );

  useEffect(() => {
    void loadHealth(false);
  }, [loadHealth]);

  const handlePingProvider = async (providerId: ExternalApiProviderId) => {
    setPingingId(providerId);
    try {
      const url = `/api/admin/integrations/ping/${encodeURIComponent(providerId)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        ping?: ProviderPingResult;
        error?: { message?: string };
      }>(res, url, 'Não foi possível executar o ping do provedor.');
      if (parsed.ok && parsed.data.ping) {
        const ping = parsed.data.ping;
        setPingResults((prev) => ({ ...prev, [providerId]: ping }));
      } else {
        setPingResults((prev) => ({
          ...prev,
          [providerId]: {
            ok: false,
            provider: providerId,
            status: 'degraded',
            http_status: res.status,
            latency_ms: 0,
            message: parsed.ok
              ? parsed.data.error?.message ?? 'Falha ao testar conectividade.'
              : parsed.errorMessage,
            checked_at: new Date().toISOString(),
          },
        }));
      }
    } catch (err) {
      setPingResults((prev) => ({
        ...prev,
        [providerId]: {
          ok: false,
          provider: providerId,
          status: 'degraded',
          http_status: null,
          latency_ms: 0,
          message: err instanceof Error ? err.message : 'Erro de rede ao executar ping.',
          checked_at: new Date().toISOString(),
        },
      }));
    } finally {
      setPingingId(null);
    }
  };

  const filteredProviders = useMemo(() => {
    const list = report?.providers ?? [];
    const q = searchTerm.trim().toLowerCase();
    return list.filter((p) => {
      if (categoryFilter === 'fiscal' && p.category !== 'fiscal') return false;
      if (categoryFilter === 'retail_network' && p.category !== 'retail_network') return false;
      if (categoryFilter === 'ai_catalog' && p.category !== 'ai' && p.category !== 'catalog') {
        return false;
      }
      if (categoryFilter === 'inbox' && p.category !== 'inbox') return false;
      if (q) {
        const hay = `${p.name} ${p.id} ${p.protocol} ${p.description} ${p.status_label}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [categoryFilter, report, searchTerm]);

  const recentErrors: ExternalApiErrorSample[] = report?.recent_errors ?? [];

  const handleExportErrors = async (format: 'csv' | 'json' | 'xlsx') => {
    const rows = recentErrors.map((e) => ({
      at: e.at,
      provider: e.provider,
      operation: e.operation,
      http_status: e.http_status ?? '',
      error_code: e.error_code,
      latency_ms: e.latency_ms,
      message: e.message,
    }));
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'json') {
      const content = exportRowsToJson({
        collectionName: 'api_telemetry_recent_errors',
        rows,
      });
      triggerBlobDownload(
        new Blob([content], { type: 'application/json;charset=utf-8' }),
        `recompra-api-errors-${stamp}.json`,
      );
      return;
    }
    if (format === 'csv') {
      const content = exportRowsToCsv({
        collectionName: 'api_telemetry_recent_errors',
        rows,
      });
      triggerBlobDownload(
        new Blob([content], { type: 'text/csv;charset=utf-8' }),
        `recompra-api-errors-${stamp}.csv`,
      );
      return;
    }
    const blob = await exportRowsToXlsxBlob({
      collectionName: 'api_telemetry_recent_errors',
      rows,
    });
    triggerBlobDownload(blob, `recompra-api-errors-${stamp}.xlsx`);
  };

  const handleExportProviders = async (format: 'csv' | 'json' | 'xlsx') => {
    const providersList = report?.providers ?? [];
    if (providersList.length === 0) return;
    const rows = providersList.map((p) => ({
      provider_id: p.id,
      name: p.name,
      category: p.category,
      status: p.status,
      circuit_state: p.circuit_breaker?.state ?? 'n/a',
      calls_today: p.today.calls_total,
      success_rate_today_pct: p.today.success_rate_percent ?? '',
      avg_latency_ms: p.today.avg_latency_ms ?? p.last_7d.avg_latency_ms ?? '',
      waf_blocks_403_today: p.today.waf_blocks_403,
      rate_limits_429_today: p.today.rate_limits_429,
      captcha_blocks_today: p.today.captcha_blocks,
      circuit_breaker_skips_today: p.today.circuit_breaker_skips,
      proxy_fallback_calls_today: p.today.proxy_fallback_calls,
      proxy_fallback_ok_today: p.today.proxy_fallback_ok,
      cache_hits_saved_today: p.today.cache_hits_saved,
      calls_7d: p.last_7d.calls_total,
      waf_blocks_403_7d: p.last_7d.waf_blocks_403,
      rate_limits_429_7d: p.last_7d.rate_limits_429,
      cache_hits_saved_7d: p.last_7d.cache_hits_saved,
      last_call_at: p.last_call_at ?? '',
      last_error_summary: p.last_error_summary ?? '',
    }));
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'json') {
      const content = exportRowsToJson({
        collectionName: 'api_telemetry_providers_health',
        rows,
      });
      triggerBlobDownload(
        new Blob([content], { type: 'application/json;charset=utf-8' }),
        `recompra-api-health-${stamp}.json`,
      );
      return;
    }
    if (format === 'csv') {
      const content = exportRowsToCsv({
        collectionName: 'api_telemetry_providers_health',
        rows,
      });
      triggerBlobDownload(
        new Blob([content], { type: 'text/csv;charset=utf-8' }),
        `recompra-api-health-${stamp}.csv`,
      );
      return;
    }
    const blob = await exportRowsToXlsxBlob({
      collectionName: 'api_telemetry_providers_health',
      rows,
    });
    triggerBlobDownload(blob, `recompra-api-health-${stamp}.xlsx`);
  };

  const summary = report?.summary;
  const proxyFallback = report?.proxy_fallback;

  return (
    <section className="space-y-6">
      {/* Cabeçalho */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Saúde das APIs & Integrações Externas
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Telemetria diária agregada (sem inflar leituras no Firestore), controle de cotas/créditos e
            teste ativo sob demanda sem consumir créditos pagos.
          </p>
        </div>

        <div className="flex items-center gap-3">
          {report?.generated_at && (
            <span className="text-xs font-mono text-slate-500 tabular-nums">
              {report.cached ? 'Cache 30s · ' : 'Ao vivo · '}
              {formatDateTimePt(report.generated_at)}
            </span>
          )}
          <div className="hidden sm:flex items-center gap-1.5">
            {(['xlsx', 'csv', 'json'] as const).map((fmt) => (
              <button
                key={fmt}
                type="button"
                disabled={!report || report.providers.length === 0}
                onClick={() => void handleExportProviders(fmt)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 transition-colors cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>.{fmt}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void loadHealth(true)}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Atualizar sem cache</span>
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800"
        >
          {error}
        </div>
      )}

      {/* Faixa Executiva de KPIs */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="grid grid-cols-1 divide-y divide-slate-200 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-6 lg:divide-x">
          <div className="p-4">
            <p className="text-xs font-medium text-slate-500">Provedores Saudáveis</p>
            <p className="mt-1 font-display text-xl font-bold text-emerald-700 tabular-nums">
              {summary?.online_or_idle_count ?? 0}
              <span className="text-sm font-normal text-slate-400">
                /{summary?.total_providers ?? 10}
              </span>
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">
              {summary?.configured_count ?? 0} configurado(s)
            </p>
          </div>

          <div className="p-4">
            <p className="text-xs font-medium text-slate-500">Degradados / Sem Config</p>
            <p
              className={`mt-1 font-display text-xl font-bold tabular-nums ${
                (summary?.degraded_count ?? 0) > 0
                  ? 'text-red-700'
                  : (summary?.not_configured_count ?? 0) > 0
                    ? 'text-amber-700'
                    : 'text-emerald-700'
              }`}
            >
              {summary?.degraded_count ?? 0}{' '}
              <span className="text-sm font-normal text-slate-400">
                · {summary?.not_configured_count ?? 0} pend.
              </span>
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">Monitoramento 7 dias</p>
          </div>

          <div className="p-4">
            <p className="text-xs font-medium text-slate-500">Chamadas Hoje</p>
            <p className="mt-1 font-display text-xl font-bold text-slate-900 tabular-nums">
              {(summary?.calls_today_total ?? 0).toLocaleString('pt-BR')}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
              {summary?.overall_success_rate_today !== null &&
              summary?.overall_success_rate_today !== undefined
                ? `${summary.overall_success_rate_today}% sucesso · ${summary.errors_today_total} erro(s)`
                : 'Sem chamadas hoje'}
            </p>
          </div>

          <div className="p-4">
            <p className="text-xs font-medium text-slate-500">Infosimples (Mês)</p>
            <p className="mt-1 font-display text-xl font-bold text-slate-900 tabular-nums">
              {(summary?.infosimples_month_credits_used ?? 0).toLocaleString('pt-BR')}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">Créditos cobráveis (code 200)</p>
          </div>

          <div className="p-4">
            <p className="text-xs font-medium text-slate-500">Bluesoft Cosmos (Hoje)</p>
            <p className="mt-1 font-display text-xl font-bold text-slate-900 tabular-nums">
              {(summary?.bluesoft_today_calls ?? 0).toLocaleString('pt-BR')}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">Fallback após Open Food Facts</p>
          </div>

          <div className="p-4">
            <p className="text-xs font-medium text-slate-500">Gemini IA (Hoje)</p>
            <p className="mt-1 font-display text-xl font-bold text-slate-900 tabular-nums">
              {(summary?.gemini_today_calls ?? 0).toLocaleString('pt-BR')}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">Classificação, fallback e OCR</p>
          </div>
        </div>

        {/* Faixa de Blindagem de Rede, WAF, Cache & Proxy Fallback sob Demanda */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50/70 px-4 py-2.5 text-[11px] tabular-nums">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-600">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
              Blindagem WAF &amp; Rede (Hoje):
            </span>
            <span>
              WAF 403:{' '}
              <strong className={(summary?.waf_blocks_today_total ?? 0) > 0 ? 'text-amber-700' : 'text-slate-800'}>
                {summary?.waf_blocks_today_total ?? 0}
              </strong>
            </span>
            <span>
              429 Rate Limit:{' '}
              <strong className={(summary?.rate_limits_today_total ?? 0) > 0 ? 'text-amber-700' : 'text-slate-800'}>
                {summary?.rate_limits_today_total ?? 0}
              </strong>
            </span>
            <span>
              CAPTCHA:{' '}
              <strong className={(summary?.captcha_blocks_today_total ?? 0) > 0 ? 'text-red-700' : 'text-slate-800'}>
                {summary?.captcha_blocks_today_total ?? 0}
              </strong>
            </span>
            <span>
              Circuitos Abertos:{' '}
              <strong className={(summary?.circuit_open_count ?? 0) > 0 ? 'text-red-700' : 'text-emerald-700'}>
                {summary?.circuit_open_count ?? 0}
              </strong>
            </span>
            <span className="inline-flex items-center gap-1">
              <Zap className="h-3 w-3 text-emerald-600" aria-hidden="true" />
              Cache Hits salvos:{' '}
              <strong className="text-emerald-700">
                {(summary?.cache_hits_today_saved ?? 0).toLocaleString('pt-BR')}
              </strong>
            </span>
          </div>

          <div className="flex items-center gap-2 text-slate-600">
            <span className="font-medium text-slate-700">Proxy Fallback:</span>
            {proxyFallback?.configured ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-800">
                Ativo sob demanda · {proxyFallback.daily_calls_today}/{proxyFallback.daily_cap} hoje
                {summary && summary.proxy_fallback_today_calls > 0
                  ? ` (${summary.proxy_fallback_today_ok} ok)`
                  : ''}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 font-medium text-slate-600">
                Desativado (custo $0 · RETAILER_PROXY_URL vazio)
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Filtros */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-200/70 p-1">
          {(
            [
              {
                id: 'all',
                label:
                  (report?.providers.length ?? 0) > 0
                    ? `Todos (${report?.providers.length})`
                    : 'Todos',
              },
              { id: 'fiscal', label: 'Fiscal / SEFAZ' },
              {
                id: 'retail_network',
                label: (() => {
                  const retailCount = (report?.providers ?? []).filter(
                    (p) => p.category === 'retail_network',
                  ).length;
                  return retailCount > 0 ? `Redes Varejistas (${retailCount})` : 'Redes Varejistas';
                })(),
              },
              { id: 'ai_catalog', label: 'IA & Catálogo GTIN' },
              { id: 'inbox', label: 'Caixa de E-mail' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setCategoryFilter(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                categoryFilter === tab.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Filtrar provedor ou protocolo..."
            className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-800 placeholder:text-slate-400 focus:border-slate-400 focus:outline-none"
          />
        </div>
      </div>

      {/* Grid de Provedores */}
      {loading && !report ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white py-14 text-xs text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>Consolidando telemetria das integrações externas...</span>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {filteredProviders.map((provider) => {
            const ping = pingResults[provider.id];
            const isPinging = pingingId === provider.id;

            const statusColor =
              provider.status === 'online'
                ? 'text-emerald-700'
                : provider.status === 'degraded'
                  ? 'text-red-700'
                  : provider.status === 'not_configured'
                    ? 'text-amber-700'
                    : 'text-slate-600';

            const StatusIcon =
              provider.status === 'online'
                ? CheckCircle2
                : provider.status === 'degraded'
                  ? ShieldAlert
                  : provider.status === 'not_configured'
                    ? WifiOff
                    : Clock;

            return (
              <article
                key={provider.id}
                className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-slate-300"
              >
                <div className="space-y-3">
                  {/* Cabeçalho do Provedor */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h2 className="text-sm font-bold text-slate-900 truncate">
                          {provider.name}
                        </h2>
                        <span className="font-mono text-[10px] uppercase tracking-wider text-slate-400">
                          {provider.protocol}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500 leading-snug">
                        {provider.description}
                      </p>
                    </div>

                    <div className={`inline-flex items-center gap-1.5 text-xs font-semibold shrink-0 ${statusColor}`}>
                      <StatusIcon className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{provider.status_label}</span>
                    </div>
                  </div>

                  {/* Métricas Hoje x 7 dias */}
                  <div className="grid grid-cols-3 gap-3 rounded-lg border border-slate-100 bg-slate-50/70 p-3 text-xs tabular-nums">
                    <div>
                      <p className="text-[11px] text-slate-500">Hoje</p>
                      <p className="mt-0.5 font-semibold text-slate-900">
                        {provider.today.calls_total.toLocaleString('pt-BR')} req
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {provider.today.success_rate_percent !== null
                          ? `${provider.today.success_rate_percent}% ok`
                          : '—'}
                      </p>
                    </div>

                    <div>
                      <p className="text-[11px] text-slate-500">Latência média</p>
                      <p className="mt-0.5 font-semibold text-slate-900">
                        {provider.today.avg_latency_ms !== null
                          ? `${provider.today.avg_latency_ms} ms`
                          : provider.last_7d.avg_latency_ms !== null
                            ? `${provider.last_7d.avg_latency_ms} ms`
                            : '—'}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {provider.today.max_latency_ms !== null
                          ? `máx ${provider.today.max_latency_ms} ms`
                          : 'janela 7d'}
                      </p>
                    </div>

                    <div>
                      <p className="text-[11px] text-slate-500">Últimos 7 dias</p>
                      <p className="mt-0.5 font-semibold text-slate-900">
                        {provider.last_7d.calls_total.toLocaleString('pt-BR')} req
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {provider.last_7d.success_rate_percent !== null
                          ? `${provider.last_7d.success_rate_percent}% ok`
                          : 'sem tráfego'}
                      </p>
                    </div>
                  </div>

                  {/* Cota / Cobrança / Variáveis ausentes */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                    <span>
                      <strong className="font-medium text-slate-700">{categoryLabel(provider.category)}</strong>
                      {' · '}
                      {billingLabel(provider.billing_mode)}
                    </span>
                    <span className="font-mono tabular-nums">
                      Última chamada: {formatDateTimePt(provider.last_call_at)}
                    </span>
                  </div>

                  {provider.quota_hint && (
                    <p className="rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 text-[11px] text-slate-700">
                      {provider.quota_hint}
                    </p>
                  )}

                  {/* Sinais de Resiliência (Circuit Breaker, WAF, Cache, Proxy) */}
                  {(provider.circuit_breaker ||
                    provider.today.waf_blocks_403 > 0 ||
                    provider.today.rate_limits_429 > 0 ||
                    provider.today.captcha_blocks > 0 ||
                    provider.today.cache_hits_saved > 0 ||
                    provider.today.proxy_fallback_calls > 0) && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-medium tabular-nums">
                      {provider.circuit_breaker && (
                        <span
                          className={`rounded-md border px-2 py-0.5 ${
                            provider.circuit_breaker.state === 'open'
                              ? 'border-red-200 bg-red-50 text-red-700'
                              : provider.circuit_breaker.state === 'half_open'
                                ? 'border-amber-200 bg-amber-50 text-amber-800'
                                : 'border-emerald-200 bg-emerald-50/70 text-emerald-800'
                          }`}
                        >
                          {provider.circuit_breaker.state === 'open'
                            ? `Circuit Aberto${provider.circuit_breaker.cooldown_until ? ` (até ${formatDateTimePt(provider.circuit_breaker.cooldown_until)})` : ''}`
                            : provider.circuit_breaker.state === 'half_open'
                              ? 'Circuit Half-Open (sonda)'
                              : 'Circuit OK (direto)'}
                        </span>
                      )}
                      {provider.today.waf_blocks_403 > 0 && (
                        <span className="rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-amber-800">
                          WAF 403: {provider.today.waf_blocks_403}
                        </span>
                      )}
                      {provider.today.rate_limits_429 > 0 && (
                        <span className="rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-amber-800">
                          429: {provider.today.rate_limits_429}
                        </span>
                      )}
                      {provider.today.captcha_blocks > 0 && (
                        <span className="rounded-md border border-red-200 bg-red-50 px-2 py-0.5 text-red-700">
                          CAPTCHA: {provider.today.captcha_blocks}
                        </span>
                      )}
                      {provider.today.circuit_breaker_skips > 0 && (
                        <span className="rounded-md border border-slate-200 bg-slate-100 px-2 py-0.5 text-slate-700">
                          Skips CB: {provider.today.circuit_breaker_skips}
                        </span>
                      )}
                      {provider.today.cache_hits_saved > 0 && (
                        <span className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-emerald-800">
                          Cache Hits: {provider.today.cache_hits_saved}
                        </span>
                      )}
                      {provider.today.proxy_fallback_calls > 0 && (
                        <span className="rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-indigo-800">
                          Proxy Fallback: {provider.today.proxy_fallback_ok}/
                          {provider.today.proxy_fallback_calls}
                        </span>
                      )}
                    </div>
                  )}

                  {provider.missing_env_vars.length > 0 && (
                    <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        Variáveis de ambiente ausentes:{' '}
                        <code className="font-mono font-semibold">
                          {provider.missing_env_vars.join(', ')}
                        </code>
                      </span>
                    </div>
                  )}

                  {provider.last_error_summary && (
                    <div className="rounded-md border border-red-100 bg-red-50/70 px-3 py-1.5 text-[11px] text-red-700 truncate" title={provider.last_error_summary}>
                      Último erro ({formatDateTimePt(provider.last_error_at)}): {provider.last_error_summary}
                    </div>
                  )}

                  {ping && (
                    <div
                      className={`rounded-md border px-3 py-2 text-[11px] ${
                        ping.ok
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                          : 'border-red-200 bg-red-50 text-red-800'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 font-semibold">
                        <span>
                          Ping {ping.ok ? 'OK' : 'Falhou'}
                          {ping.http_status !== null ? ` (HTTP ${ping.http_status})` : ''}
                        </span>
                        <span className="font-mono tabular-nums">{ping.latency_ms} ms</span>
                      </div>
                      <p className="mt-0.5 leading-snug">{ping.message}</p>
                    </div>
                  )}
                </div>

                {/* Ações do Card */}
                <div className="mt-4 flex items-center justify-between gap-3 border-t border-slate-100 pt-3">
                  <button
                    type="button"
                    onClick={() =>
                      setInspectedRecord({
                        record: provider as unknown as Record<string, unknown>,
                        title: provider.name,
                        subtitle: `api_telemetry_daily · ${provider.id}`,
                      })
                    }
                    className="text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
                  >
                    Ver telemetria completa →
                  </button>

                  <button
                    type="button"
                    disabled={isPinging}
                    onClick={() => void handlePingProvider(provider.id)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-900 hover:text-white disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {isPinging ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Radio className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{isPinging ? 'Testando...' : 'Testar conexão (Ping)'}</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Tabela de Erros Recentes Sanitizados + Exportações + 1-Clique Drawer */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-slate-600" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Log Sanitizado de Erros Recentes ({recentErrors.length})
              </h2>
              <p className="text-[11px] text-slate-500">
                Tokens, chaves e e-mails são automaticamente redigidos. Clique em uma linha para
                inspecionar o registro completo.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={recentErrors.length === 0}
              onClick={() => void handleExportErrors('xlsx')}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>.xlsx</span>
            </button>
            <button
              type="button"
              disabled={recentErrors.length === 0}
              onClick={() => void handleExportErrors('csv')}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>.csv</span>
            </button>
            <button
              type="button"
              disabled={recentErrors.length === 0}
              onClick={() => void handleExportErrors('json')}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>.json</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          {recentErrors.length === 0 ? (
            <div className="flex items-center justify-center gap-2 px-6 py-10 text-xs text-emerald-700">
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              <span>Nenhum erro externo registrado nos últimos 7 dias.</span>
            </div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] text-slate-500">
                <tr>
                  <th className="px-5 py-2.5 font-semibold">Data/Hora</th>
                  <th className="px-3 py-2.5 font-semibold">Provedor</th>
                  <th className="px-3 py-2.5 font-semibold">Operação</th>
                  <th className="px-3 py-2.5 font-semibold">HTTP / Código</th>
                  <th className="px-3 py-2.5 font-semibold">Latência</th>
                  <th className="px-5 py-2.5 font-semibold">Mensagem Sanitizada</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 tabular-nums">
                {recentErrors.map((item, idx) => (
                  <tr
                    key={`${item.provider}-${item.at}-${idx}`}
                    onClick={() =>
                      setInspectedRecord({
                        record: item as unknown as Record<string, unknown>,
                        title: `Erro · ${item.provider}`,
                        subtitle: `${item.operation} · ${formatDateTimePt(item.at)}`,
                      })
                    }
                    className="hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <td className="px-5 py-2.5 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                      {formatDateTimePt(item.at)}
                    </td>
                    <td className="px-3 py-2.5 font-semibold text-slate-900 whitespace-nowrap">
                      {item.provider}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-slate-600">
                      {item.operation}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-red-700 whitespace-nowrap">
                      {item.http_status !== null ? `HTTP ${item.http_status} · ` : ''}
                      {item.error_code}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                      {item.latency_ms} ms
                    </td>
                    <td className="px-5 py-2.5 text-slate-700 max-w-md truncate" title={item.message}>
                      {item.message}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Inspeção Completa em 1 Clique */}
      <RecordDetailDrawer
        record={inspectedRecord?.record ?? null}
        title={inspectedRecord?.title}
        subtitle={inspectedRecord?.subtitle}
        onClose={() => setInspectedRecord(null)}
      />
    </section>
  );
}
