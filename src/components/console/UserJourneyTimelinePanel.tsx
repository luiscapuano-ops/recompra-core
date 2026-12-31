import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Clock,
  Compass,
  Eye,
  Laptop,
  ListChecks,
  Monitor,
  RefreshCw,
  Search,
  ShoppingCart,
  Smartphone,
  Sparkles,
  Tags,
} from 'lucide-react';
import type {
  UsageDeviceType,
  UsageEventCategory,
  UsageSessionJourney,
  UsageTelemetrySummary,
  UsageTimelineEvent,
} from '../../services/usageTelemetryService.ts';
import type { UserUsageSessionsResponse } from '../../functions/usageTelemetryRoutes.ts';

type JourneyFilterMode = 'all' | 'pillars' | 'friction';

export interface UserJourneyTimelinePanelProps {
  uid: string;
  apiToken: string;
  adminEmail: string;
  onInspectRecord: (record: Record<string, unknown>, title: string, subtitle?: string) => void;
}

function buildAuthHeaders(apiToken: string, adminEmail: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (apiToken.trim()) headers.Authorization = `Bearer ${apiToken.trim()}`;
  if (adminEmail.trim()) headers['X-Admin-Email'] = adminEmail.trim();
  return headers;
}

function formatDurationSec(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '<1s';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  if (mins < 60) {
    return remSec > 0 ? `${mins}m ${String(remSec).padStart(2, '0')}s` : `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, '0')}m`;
}

function formatDeltaSec(delta: number | null): string {
  if (delta === null) return 'início';
  if (delta <= 0) return '+0s';
  return `+${formatDurationSec(delta)}`;
}

function deviceMeta(device: UsageDeviceType): {
  label: string;
  Icon: typeof Smartphone;
} {
  if (device === 'mobile') return { label: 'Mobile', Icon: Smartphone };
  if (device === 'desktop') return { label: 'Desktop', Icon: Monitor };
  return { label: 'Dispositivo', Icon: Laptop };
}

function categoryMeta(category: UsageEventCategory): {
  label: string;
  Icon: typeof Compass;
  nodeClass: string;
  textClass: string;
} {
  switch (category) {
    case 'funnel':
      return {
        label: 'Funil',
        Icon: ListChecks,
        nodeClass: 'border-blue-200 bg-blue-50 text-blue-700',
        textClass: 'text-blue-700',
      };
    case 'taxonomy':
      return {
        label: 'Taxonomia',
        Icon: Tags,
        nodeClass: 'border-purple-200 bg-purple-50 text-purple-700',
        textClass: 'text-purple-700',
      };
    case 'quote':
      return {
        label: 'Cotação',
        Icon: ShoppingCart,
        nodeClass: 'border-emerald-200 bg-emerald-50 text-emerald-700',
        textClass: 'text-emerald-700',
      };
    case 'discovery':
      return {
        label: 'Descobertas',
        Icon: Sparkles,
        nodeClass: 'border-amber-200 bg-amber-50 text-amber-700',
        textClass: 'text-amber-700',
      };
    case 'friction':
      return {
        label: 'Atrito/Erro',
        Icon: AlertTriangle,
        nodeClass: 'border-rose-200 bg-rose-50 text-rose-700',
        textClass: 'text-rose-700',
      };
    case 'navigation':
    default:
      return {
        label: 'Navegação',
        Icon: Compass,
        nodeClass: 'border-slate-200 bg-slate-100 text-slate-600',
        textClass: 'text-slate-600',
      };
  }
}

function matchesFilter(event: UsageTimelineEvent, mode: JourneyFilterMode): boolean {
  if (mode === 'all') return true;
  if (mode === 'pillars') {
    return (
      event.category === 'taxonomy' ||
      event.category === 'quote' ||
      event.is_similar_search ||
      event.is_recategorization ||
      event.is_quote
    );
  }
  return event.category === 'friction' || event.is_friction;
}

export function UserJourneyTimelinePanel({
  uid,
  apiToken,
  adminEmail,
  onInspectRecord,
}: UserJourneyTimelinePanelProps) {
  const [windowDays, setWindowDays] = useState<number>(30);
  const [filterMode, setFilterMode] = useState<JourneyFilterMode>('all');
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<UsageTelemetrySummary | null>(null);
  const [sessions, setSessions] = useState<UsageSessionJourney[]>([]);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const loadSessions = useCallback(
    async (force = false) => {
      if (!uid) return;
      setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams({ days: String(windowDays) });
        if (force) qs.set('force', '1');
        const res = await fetch(
          `/api/admin/usage-telemetry/users/${encodeURIComponent(uid)}/sessions?${qs.toString()}`,
          {
            headers: buildAuthHeaders(apiToken, adminEmail),
          },
        );
        const body = (await res.json().catch(() => ({}))) as Partial<UserUsageSessionsResponse> & {
          error?: { message?: string };
        };
        if (!res.ok || body.ok !== true) {
          throw new Error(
            body.error?.message || `Falha ao carregar telemetria do usuário (HTTP ${res.status}).`,
          );
        }
        const loadedSessions = body.sessions ?? [];
        setSessions(loadedSessions);
        setSummary(body.summary ?? null);
        setExpandedIds(loadedSessions[0] ? { [loadedSessions[0].session_id]: true } : {});
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Erro ao carregar linha do tempo.');
      } finally {
        setLoading(false);
      }
    },
    [uid, windowDays, apiToken, adminEmail],
  );

  useEffect(() => {
    void loadSessions(false);
  }, [loadSessions]);

  const toggleSession = (sessionId: string) => {
    setExpandedIds((prev) => ({ ...prev, [sessionId]: !prev[sessionId] }));
  };

  const filteredSessions = useMemo(() => {
    if (filterMode === 'all') return sessions;
    return sessions
      .map((session) => ({
        ...session,
        events: session.events.filter((ev) => matchesFilter(ev, filterMode)),
      }))
      .filter((session) => session.events.length > 0);
  }, [sessions, filterMode]);

  return (
    <div className="divide-y divide-slate-100">
      {/* Barra superior de filtros e janela */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 bg-slate-50/70 px-4 py-2.5">
        <div
          role="group"
          aria-label="Filtro de eventos da jornada"
          className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-slate-200 bg-white p-0.5"
        >
          {(
            [
              ['all', 'Todos'],
              ['pillars', 'Só Pilares (Taxonomia & Cotação)'],
              ['friction', 'Só Atritos/Erros'],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => setFilterMode(mode)}
              className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                filterMode === mode
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <select
            aria-label="Janela de telemetria"
            value={windowDays}
            onChange={(e) => setWindowDays(Number(e.target.value))}
            className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700"
          >
            <option value={7}>Últimos 7 dias</option>
            <option value={30}>Últimos 30 dias</option>
            <option value={90}>Últimos 90 dias</option>
          </select>

          <button
            type="button"
            onClick={() => void loadSessions(true)}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Atualizar
          </button>
        </div>
      </div>

      {/* Resumo compacto da telemetria deste usuário */}
      {summary && (
        <div className="grid grid-cols-2 gap-px bg-slate-100 sm:grid-cols-5">
          <div className="bg-white px-3.5 py-2">
            <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
              Sessões
            </div>
            <div className="font-mono text-sm font-bold text-slate-900 tabular-nums">
              {summary.total_sessions}
            </div>
          </div>
          <div className="bg-white px-3.5 py-2">
            <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
              Eventos
            </div>
            <div className="font-mono text-sm font-bold text-slate-900 tabular-nums">
              {summary.total_events}
            </div>
          </div>
          <div className="bg-white px-3.5 py-2">
            <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
              Buscas Similar
            </div>
            <div className="font-mono text-sm font-bold text-emerald-700 tabular-nums">
              {summary.total_similar_searches}
              <span className="ml-1 text-[10px] font-normal text-slate-400">
                ({summary.avg_similar_search_per_quote}/cot.)
              </span>
            </div>
          </div>
          <div className="bg-white px-3.5 py-2">
            <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
              Recategorizações
            </div>
            <div className="font-mono text-sm font-bold text-purple-700 tabular-nums">
              {summary.total_recategorizations}
            </div>
          </div>
          <div className="bg-white px-3.5 py-2">
            <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
              Sessões c/ Atrito
            </div>
            <div
              className={`font-mono text-sm font-bold tabular-nums ${
                summary.sessions_with_friction > 0 ? 'text-rose-700' : 'text-slate-900'
              }`}
            >
              {summary.sessions_with_friction}
            </div>
          </div>
        </div>
      )}

      {/* Conteúdo principal */}
      <div className="max-h-[540px] overflow-auto">
        {loading && sessions.length === 0 ? (
          <div className="space-y-3 p-4">
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                className="h-14 animate-pulse rounded-lg border border-slate-100 bg-slate-50"
              />
            ))}
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-8 text-center">
            <div className="inline-flex items-center gap-1.5 text-xs font-medium text-rose-700">
              <AlertCircle className="h-4 w-4" aria-hidden="true" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => void loadSessions(true)}
              className="rounded-md border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              Tentar novamente
            </button>
          </div>
        ) : sessions.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <p className="text-xs font-medium text-slate-700">
              Nenhum lote de telemetria (<span className="font-mono">usage_batches</span>) encontrado
              nos últimos {windowDays} dias.
            </p>
            <p className="mt-1 text-[11px] text-slate-500">
              Assim que o Recompra Mobile enviar lotes de uso deste usuário, a linha do tempo por
              sessão aparecerá automaticamente aqui.
            </p>
          </div>
        ) : filteredSessions.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <p className="text-xs font-medium text-slate-700">
              Nenhum evento corresponde ao filtro selecionado neste período.
            </p>
            <button
              type="button"
              onClick={() => setFilterMode('all')}
              className="mt-2 text-xs font-semibold text-emerald-700 hover:underline cursor-pointer"
            >
              Mostrar todos os eventos
            </button>
          </div>
        ) : (
          <div className="divide-y divide-slate-200">
            {filteredSessions.map((session) => {
              const isExpanded = Boolean(expandedIds[session.session_id]);
              const { label: devLabel, Icon: DeviceIcon } = deviceMeta(session.device_type);

              return (
                <div key={session.session_id} className="bg-white">
                  {/* Cabeçalho compacto da sessão */}
                  <button
                    type="button"
                    onClick={() => toggleSession(session.session_id)}
                    aria-expanded={isExpanded}
                    className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-slate-50 cursor-pointer"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      {isExpanded ? (
                        <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                      )}

                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                          <span className="font-mono font-semibold text-slate-900 tabular-nums">
                            {session.started_at_brt} BRT
                          </span>
                          <span className="text-slate-300" aria-hidden="true">
                            ·
                          </span>
                          <span className="inline-flex items-center gap-1 text-slate-600">
                            <DeviceIcon className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                            <span>{devLabel}</span>
                          </span>
                          <span className="text-slate-300" aria-hidden="true">
                            ·
                          </span>
                          <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-600 tabular-nums">
                            <Clock className="h-3 w-3 text-slate-400" aria-hidden="true" />
                            <span>{formatDurationSec(session.duration_sec)}</span>
                          </span>
                          <span className="text-slate-300" aria-hidden="true">
                            ·
                          </span>
                          <span className="font-mono text-[11px] text-slate-600 tabular-nums">
                            {session.events.length}
                            {filterMode !== 'all' ? `/${session.total_events}` : ''} passo(s)
                          </span>
                        </div>

                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-slate-500">
                          <span className="font-mono text-[10px] text-slate-400">
                            {session.session_id}
                          </span>
                          {session.screens_visited.length > 0 && (
                            <>
                              <span className="text-slate-300" aria-hidden="true">
                                ·
                              </span>
                              <span className="truncate max-w-[340px]">
                                Telas: {session.screens_visited.join(' → ')}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Indicadores semânticos de pilares e atrito */}
                    <div className="flex flex-wrap items-center gap-3 text-[11px] font-semibold">
                      {session.has_friction && (
                        <span className="inline-flex items-center gap-1 text-rose-700 tabular-nums">
                          <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Atrito ({session.friction_events_count})</span>
                        </span>
                      )}
                      {session.similar_searches_count > 0 && (
                        <span className="inline-flex items-center gap-1 text-emerald-700 tabular-nums">
                          <Search className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Similar ({session.similar_searches_count})</span>
                        </span>
                      )}
                      {session.recategorizations_count > 0 && (
                        <span className="inline-flex items-center gap-1 text-purple-700 tabular-nums">
                          <Tags className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Taxonomia ({session.recategorizations_count})</span>
                        </span>
                      )}
                    </div>
                  </button>

                  {/* Linha do tempo vertical passo a passo */}
                  {isExpanded && (
                    <div className="border-t border-slate-100 bg-slate-50/40 px-4 py-3.5">
                      <ol className="relative space-y-3 border-l border-slate-200 pl-5 ml-2">
                        {session.events.map((ev) => {
                          const cat = categoryMeta(ev.category);
                          const CatIcon = cat.Icon;

                          return (
                            <li key={`${ev.id}_${ev.timestamp_ms}`} className="relative">
                              {/* Nó colorido por categoria */}
                              <span
                                className={`absolute -left-[31px] top-0.5 flex h-5 w-5 items-center justify-center rounded-full border ${cat.nodeClass}`}
                                aria-hidden="true"
                              >
                                <CatIcon className="h-3 w-3" />
                              </span>

                              <div
                                role="button"
                                tabIndex={0}
                                onClick={() =>
                                  onInspectRecord(
                                    {
                                      session_id: session.session_id,
                                      batch_doc_id: ev.batch_doc_id,
                                      event_name: ev.event_name,
                                      category: ev.category,
                                      time_brt: ev.datetime_brt,
                                      delta_prev_sec: ev.delta_prev_sec,
                                      screen: ev.screen,
                                      raw_event: ev.raw,
                                    },
                                    ev.human_label,
                                    `usage_batches/${ev.batch_doc_id} · ${ev.datetime_brt} BRT`,
                                  )
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    onInspectRecord(
                                      {
                                        session_id: session.session_id,
                                        batch_doc_id: ev.batch_doc_id,
                                        event_name: ev.event_name,
                                        category: ev.category,
                                        time_brt: ev.datetime_brt,
                                        delta_prev_sec: ev.delta_prev_sec,
                                        screen: ev.screen,
                                        raw_event: ev.raw,
                                      },
                                      ev.human_label,
                                      `usage_batches/${ev.batch_doc_id} · ${ev.datetime_brt} BRT`,
                                    );
                                  }
                                }}
                                className="group rounded-lg border border-slate-200/80 bg-white px-3 py-2 transition-colors hover:border-slate-300 hover:bg-slate-50/70 cursor-pointer"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                    <span className="font-mono font-semibold text-slate-800 tabular-nums">
                                      {ev.time_brt}
                                    </span>
                                    <span className="font-mono text-[10px] text-slate-400 tabular-nums">
                                      {formatDeltaSec(ev.delta_prev_sec)}
                                    </span>
                                    <span className="text-slate-300" aria-hidden="true">
                                      ·
                                    </span>
                                    <span className={`font-semibold ${cat.textClass}`}>
                                      {cat.label}
                                    </span>
                                  </div>

                                  <span className="inline-flex items-center gap-1 font-mono text-[10px] text-slate-400 group-hover:text-slate-600">
                                    <span>{ev.event_name}</span>
                                    <Eye className="h-3 w-3 opacity-60" aria-hidden="true" />
                                  </span>
                                </div>

                                <p className="mt-1 text-xs font-medium text-slate-900">
                                  {ev.human_label}
                                </p>

                                {ev.metadata_chips.length > 0 && (
                                  <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-slate-500">
                                    {ev.metadata_chips.map((chip, idx) => (
                                      <span key={chip.key} className="inline-flex items-center gap-1">
                                        {idx > 0 && (
                                          <span className="mr-1.5 text-slate-300" aria-hidden="true">
                                            ·
                                          </span>
                                        )}
                                        <span className="text-slate-400">{chip.label}:</span>
                                        <span className="font-medium text-slate-700">
                                          {chip.value}
                                        </span>
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </li>
                          );
                        })}
                      </ol>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
