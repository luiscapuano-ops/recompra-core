import { useMemo, useState } from 'react';
import {
  AlertCircle,
  History,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type {
  LifecycleEmailLogEntry,
  LifecycleEmailStageKey,
} from '../../services/lifecycleEmailService.ts';

export type LifecycleLogStageFilter = 'all' | LifecycleEmailStageKey;

export interface LifecycleEmailLogsSectionProps {
  logs: LifecycleEmailLogEntry[];
  loading: boolean;
  error: string | null;
  lastUpdatedAt: string | null;
  onRefresh: () => void;
}

const STAGE_FILTER_OPTIONS: ReadonlyArray<{
  key: LifecycleLogStageFilter;
  label: string;
  title: string;
}> = [
  { key: 'all', label: 'Todas', title: 'Mostrar todas as etapas' },
  { key: 'first_login', label: 'A', title: 'Etapa A · Boas-vindas (1º Login)' },
  { key: 'basal_created', label: 'B', title: 'Etapa B · Resumo da Casa (Basal)' },
  { key: 'first_cart', label: 'C', title: 'Etapa C · 1ª Cotação / Carrinho' },
  { key: 'no_receipt_nudge', label: 'D', title: 'Etapa D · Lembrete 1ª NF' },
];

const STAGE_SHORT_TITLES: Record<LifecycleEmailStageKey, string> = {
  first_login: 'Boas-vindas (1º Login)',
  basal_created: 'Resumo da Casa (Basal)',
  first_cart: '1ª Cotação / Carrinho',
  no_receipt_nudge: 'Lembrete 1ª NF',
};

export function formatLifecycleLogDateTimePt(iso: string | null | undefined): string {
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

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function filterLifecycleEmailLogs(
  logs: ReadonlyArray<LifecycleEmailLogEntry>,
  params: { stage: LifecycleLogStageFilter; query: string },
): LifecycleEmailLogEntry[] {
  const normalizedQuery = normalizeSearchText(params.query);
  return logs.filter((entry) => {
    if (params.stage !== 'all' && entry.stage_key !== params.stage) {
      return false;
    }
    if (!normalizedQuery) return true;
    const haystack = normalizeSearchText(
      [
        entry.nome,
        entry.email,
        entry.uid ?? '',
        entry.stage_label,
        entry.gmail_message_id ?? '',
        entry.subject ?? '',
        entry.status,
      ].join(' '),
    );
    return haystack.includes(normalizedQuery);
  });
}

export function LifecycleEmailLogsSection({
  logs,
  loading,
  error,
  lastUpdatedAt,
  onRefresh,
}: LifecycleEmailLogsSectionProps) {
  const [stageFilter, setStageFilter] = useState<LifecycleLogStageFilter>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');

  const countsByStage = useMemo(() => {
    const counts: Record<LifecycleLogStageFilter, number> = {
      all: logs.length,
      first_login: 0,
      basal_created: 0,
      first_cart: 0,
      no_receipt_nudge: 0,
    };
    for (const entry of logs) {
      counts[entry.stage_key] += 1;
    }
    return counts;
  }, [logs]);

  const statusCounts = useMemo(() => {
    let sent = 0;
    let test = 0;
    for (const entry of logs) {
      if (entry.status === 'Teste') test += 1;
      else sent += 1;
    }
    return { sent, test };
  }, [logs]);

  const filteredLogs = useMemo(
    () => filterLifecycleEmailLogs(logs, { stage: stageFilter, query: searchQuery }),
    [logs, stageFilter, searchQuery],
  );

  const hasActiveFilters = stageFilter !== 'all' || searchQuery.trim().length > 0;

  return (
    <section
      aria-label="Histórico de E-mails Enviados"
      className="rounded-xl border border-slate-200 bg-white overflow-hidden"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <History className="h-4 w-4 shrink-0 text-slate-700" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-slate-900">
              Histórico de E-mails Enviados
            </h3>
            <span className="text-xs text-slate-500 tabular-nums">
              {logs.length} {logs.length === 1 ? 'registro' : 'registros'} ·{' '}
              <span className="font-medium text-emerald-700">{statusCounts.sent} enviados</span>
              {statusCounts.test > 0 && (
                <>
                  {' · '}
                  <span className="font-medium text-amber-700">
                    {statusCounts.test} {statusCounts.test === 1 ? 'teste' : 'testes'}
                  </span>
                </>
              )}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Disparos reais registrados em <span className="font-mono text-[11px]">users/&#123;uid&#125;.lifecycle_emails</span> e testes recentes ordenados do mais recente para o mais antigo.
            {lastUpdatedAt && (
              <span className="ml-2 text-slate-400 tabular-nums">
                Atualizado {formatLifecycleLogDateTimePt(lastUpdatedAt)}
              </span>
            )}
          </p>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          Atualizar
        </button>
      </div>

      {/* Filter Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50/70 px-5 py-2.5">
        <div
          role="group"
          aria-label="Filtrar por etapa"
          className="inline-flex items-center rounded-lg border border-slate-200 bg-white p-0.5"
        >
          {STAGE_FILTER_OPTIONS.map((opt) => {
            const isActive = stageFilter === opt.key;
            const count = countsByStage[opt.key];
            return (
              <button
                key={opt.key}
                type="button"
                title={opt.title}
                aria-pressed={isActive}
                onClick={() => setStageFilter(opt.key)}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  isActive
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <span>{opt.label}</span>
                <span
                  className={`text-[10px] tabular-nums ${
                    isActive ? 'text-slate-300' : 'text-slate-400'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="relative flex-1 min-w-[220px] max-w-xs">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar por nome ou e-mail..."
            aria-label="Buscar por nome ou e-mail"
            className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-7 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-400 focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Limpar busca"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Error Banner */}
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 border-b border-rose-200 bg-rose-50 px-5 py-2.5 text-xs text-rose-800"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{error}</span>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            className="shrink-0 whitespace-nowrap font-semibold text-rose-900 underline hover:no-underline cursor-pointer"
          >
            Tentar novamente
          </button>
        </div>
      )}

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            <tr>
              <th className="px-5 py-2.5 whitespace-nowrap">Data/Hora</th>
              <th className="px-4 py-2.5">Destinatário</th>
              <th className="px-4 py-2.5 whitespace-nowrap">Etapa</th>
              <th className="px-5 py-2.5">Status / ID Gmail</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading && logs.length === 0 ? (
              Array.from({ length: 4 }).map((_, idx) => (
                <tr key={`skeleton-${idx}`} className="animate-pulse">
                  <td className="px-5 py-3">
                    <div className="h-3.5 w-24 rounded bg-slate-100" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="h-3.5 w-32 rounded bg-slate-100" />
                    <div className="mt-1.5 h-3 w-44 rounded bg-slate-100" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="h-3.5 w-36 rounded bg-slate-100" />
                  </td>
                  <td className="px-5 py-3">
                    <div className="h-3.5 w-40 rounded bg-slate-100" />
                  </td>
                </tr>
              ))
            ) : filteredLogs.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-5 py-8 text-center">
                  <p className="text-xs font-medium text-slate-600">
                    {logs.length === 0
                      ? 'Nenhum e-mail de ativação registrado até o momento.'
                      : 'Nenhum envio corresponde aos filtros selecionados.'}
                  </p>
                  <p className="mt-1 text-[11px] text-slate-400">
                    {logs.length === 0
                      ? 'Disparos automáticos (etapas A–D) e testes manuais aparecerão aqui automaticamente.'
                      : 'Ajuste a etapa ou o termo de busca para visualizar outros registros.'}
                  </p>
                  <div className="mt-3 flex justify-center">
                    {hasActiveFilters ? (
                      <button
                        type="button"
                        onClick={() => {
                          setStageFilter('all');
                          setSearchQuery('');
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                      >
                        Limpar filtros
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={onRefresh}
                        disabled={loading}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                      >
                        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                        Atualizar histórico
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ) : (
              filteredLogs.map((entry) => {
                const isTest = entry.status === 'Teste';
                const stageShort = STAGE_SHORT_TITLES[entry.stage_key] ?? entry.stage_label;
                return (
                  <tr key={entry.id} className="hover:bg-slate-50/80 transition-colors">
                    <td
                      className="px-5 py-2.5 align-top whitespace-nowrap font-mono text-[11px] text-slate-700 tabular-nums"
                      title={entry.sent_at}
                    >
                      {formatLifecycleLogDateTimePt(entry.sent_at)}
                    </td>
                    <td className="px-4 py-2.5 align-top">
                      <p className="font-semibold text-slate-900 leading-snug">{entry.nome}</p>
                      <p className="text-[11px] text-slate-500 break-all">
                        {entry.email || 'E-mail não registrado'}
                      </p>
                    </td>
                    <td className="px-4 py-2.5 align-top whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-slate-100 font-mono text-[11px] font-bold uppercase text-slate-700">
                          {entry.stage_code}
                        </span>
                        <span className="font-medium text-slate-800">{stageShort}</span>
                      </div>
                    </td>
                    <td className="px-5 py-2.5 align-top">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span
                          className={`font-semibold ${
                            isTest ? 'text-amber-700' : 'text-emerald-700'
                          }`}
                        >
                          {entry.status}
                        </span>
                        <span className="text-slate-300" aria-hidden="true">
                          ·
                        </span>
                        <span className="font-mono text-[11px] text-slate-600 tabular-nums">
                          {entry.gmail_message_id ?? 'Sem ID Gmail'}
                        </span>
                      </div>
                      {entry.subject && (
                        <p
                          className="mt-0.5 max-w-md truncate text-[11px] text-slate-500"
                          title={entry.subject}
                        >
                          {entry.subject}
                        </p>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
