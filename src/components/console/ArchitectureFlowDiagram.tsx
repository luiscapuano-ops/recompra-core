import {
  ArrowRight,
  Cpu,
  Database,
  RefreshCw,
  ShoppingBag,
  Smartphone,
} from 'lucide-react';
import type { ConsoleTabId, GovernanceOverviewData } from './types.ts';
import type { UsageTelemetrySummary } from '../../services/usageTelemetryService.ts';

interface ArchitectureFlowDiagramProps {
  overview: GovernanceOverviewData | null;
  usageTelemetrySummary?: UsageTelemetrySummary | null;
  onNavigate: (tab: ConsoleTabId) => void;
  onOpenUserJourney?: () => void;
}

function formatCompactTime(iso: string | null | undefined): string {
  if (!iso) return 'Aguardando';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ArchitectureFlowDiagram({
  overview,
  usageTelemetrySummary,
  onNavigate,
  onOpenUserJourney,
}: ArchitectureFlowDiagramProps) {
  const funnel = overview?.analytics?.funnel;
  const tax125 = overview?.analytics?.taxonomy_125;
  const queue = overview?.analytics?.operations_pulse.zero_touch_queue;
  const daily = overview?.analytics?.operations_pulse.daily_pipeline;
  const checkoutAudit = overview?.checkout_audit;

  const activeUsers = funnel?.active_users ?? overview?.kpis.active_users_count ?? 0;
  const basalV6Users = funnel?.basal_v6_users ?? 0;
  const receiptsTotal = funnel?.receipts_total ?? overview?.kpis.compras_total ?? 0;
  const receiptsXml = funnel?.receipts_xml ?? 0;
  const receiptsQr = funnel?.receipts_qr ?? 0;

  const queuePending = (queue?.pending ?? 0) + (queue?.processing ?? 0);
  const queueFailed = queue?.failed ?? 0;
  const classifiedPct = overview?.kpis.catalog_classified_percent ?? 0;

  const catalogTotal = overview?.kpis.catalog_total ?? 0;
  const activeTaxNodes = tax125?.total_active_nodes ?? 125;
  const cache4Redes = overview?.kpis.cache_4_redes_total ?? 0;
  const manualOverrideCount = overview?.kpis.catalog_manual_override ?? 0;

  const expandedItems = funnel?.expanded_items_total ?? overview?.kpis.itens_expandidos_total ?? 0;
  const predictionsTotal = funnel?.predictions_total ?? 0;
  const dedupRatio = funnel?.dedup_ratio ?? 0;

  const activeLists = overview?.kpis.active_lists_total ?? 0;
  const closedLists = overview?.kpis.closed_lists_total ?? 0;
  const checkoutAccuracy = checkoutAudit?.accuracy_score_percent ?? null;

  const stages: Array<{
    step: string;
    title: string;
    subtitle: string;
    icon: typeof Smartphone;
    statusText: string;
    statusTone: 'ok' | 'warn' | 'error' | 'neutral';
    metrics: Array<{ label: string; value: string }>;
    components: string[];
    targetTab: ConsoleTabId;
    ctaLabel: string;
    secondaryAction?: { label: string; onClick: () => void };
  }> = [
    {
      step: '01',
      title: 'App Mobile',
      subtitle: 'Entrada & Onboarding',
      icon: Smartphone,
      statusText: receiptsTotal > 0 ? 'Captando NFs' : 'Pronto',
      statusTone: receiptsTotal > 0 ? 'ok' : 'neutral',
      metrics: [
        { label: 'Usuários ativos', value: `${activeUsers}` },
        { label: 'Perfis Basal v6', value: `${basalV6Users}` },
        { label: 'NFs (XML · QR)', value: `${receiptsTotal} (${receiptsXml} · ${receiptsQr})` },
      ],
      components: ['Onboarding Basal v6', 'XML Gmail / E-mail', 'QR Code NFC-e SEFAZ'],
      targetTab: 'funnel_taxonomy',
      ctaLabel: 'Ver funil',
    },
    {
      step: '02',
      title: 'Core Zero-Touch',
      subtitle: 'Processamento Assíncrono',
      icon: Cpu,
      statusText:
        queueFailed > 0
          ? `${queueFailed} falha(s)`
          : queuePending > 0
            ? `${queuePending} em fila`
            : 'Em dia',
      statusTone: queueFailed > 0 ? 'error' : queuePending > 0 ? 'warn' : 'ok',
      metrics: [
        { label: 'Fila pipeline_jobs', value: `${queuePending} pendente(s)` },
        { label: 'Conformidade IA', value: `${classifiedPct}%` },
        { label: 'Última NF real-time', value: formatCompactTime(daily?.last_nfe_realtime_at) },
      ],
      components: [
        'Fila durável por uid',
        overview?.kpis.gemini_model ?? 'gemini-3.5-flash-lite',
        'Enriquecimento & Deduplicação',
      ],
      targetTab: 'operations',
      ctaLabel: 'Abrir fila',
    },
    {
      step: '03',
      title: 'Base em Nuvem',
      subtitle: 'Fonte Única de Verdade',
      icon: Database,
      statusText: overview?.kpis.firestore_ok ? 'Firestore Online' : 'Verificar',
      statusTone: overview?.kpis.firestore_ok ? 'ok' : 'error',
      metrics: [
        { label: 'Catálogo Master', value: `${catalogTotal} SKUs` },
        { label: 'Taxonomia ativa', value: `${activeTaxNodes} nós` },
        { label: 'Índice de Redes', value: `${cache4Redes} ofertas` },
      ],
      components: [
        `${manualOverrideCount} curados (manual_override)`,
        'Campo gpc isolado',
        'De-Para por supermercado',
      ],
      targetTab: 'taxonomy',
      ctaLabel: 'Ver taxonomia',
    },
    {
      step: '04',
      title: 'Recálculo & Previsões',
      subtitle: 'Motor Preditivo',
      icon: RefreshCw,
      statusText: predictionsTotal > 0 ? 'Sincronizado' : 'Aguardando',
      statusTone: predictionsTotal > 0 ? 'ok' : 'neutral',
      metrics: [
        { label: 'Itens expandidos', value: `${expandedItems}` },
        { label: 'Previsões ativas', value: `${predictionsTotal}` },
        { label: 'Consolidação SKU', value: dedupRatio > 0 ? `${dedupRatio}x` : '—' },
      ],
      components: ['Propagação comercial', 'Ciclo real + Basal v6', 'Urgência por cômodo'],
      targetTab: 'funnel_taxonomy',
      ctaLabel: 'Analisar dados',
    },
    {
      step: '05',
      title: 'Retorno ao Mobile',
      subtitle: 'Consumo, Feedback & Telemetria',
      icon: ShoppingBag,
      statusText:
        usageTelemetrySummary && usageTelemetrySummary.total_sessions > 0
          ? `${usageTelemetrySummary.total_sessions} sess. (${usageTelemetrySummary.window_days}d)`
          : checkoutAccuracy !== null
            ? `Acurácia ${checkoutAccuracy}%`
            : 'Listas prontas',
      statusTone:
        usageTelemetrySummary && usageTelemetrySummary.sessions_with_friction > 0
          ? 'warn'
          : checkoutAccuracy === null
            ? 'ok'
            : checkoutAccuracy >= 90
              ? 'ok'
              : 'warn',
      metrics: [
        {
          label: 'Telemetria em lote',
          value: usageTelemetrySummary
            ? `${usageTelemetrySummary.total_sessions} sess. · ${usageTelemetrySummary.total_events} ev.`
            : 'Aguardando',
        },
        {
          label: 'Pilares (Sim./Recat.)',
          value: usageTelemetrySummary
            ? `${usageTelemetrySummary.avg_similar_search_per_quote}/cot. · ${usageTelemetrySummary.total_recategorizations}`
            : '—',
        },
        {
          label: 'Listas · Checkouts',
          value: `${activeLists}/${closedLists} · ${checkoutAudit?.sessions_with_real_checkout ?? 0}`,
        },
      ],
      components: [
        'Telemetria em lote (usage_batches)',
        'Comparador de Redes & Similares',
        'Fechamento dos 2 Pilares',
      ],
      targetTab: 'health',
      ctaLabel: 'Ver auditoria',
      secondaryAction: onOpenUserJourney
        ? {
            label: 'Auditar jornadas',
            onClick: onOpenUserJourney,
          }
        : undefined,
    },
  ];

  const statusToneClass = (tone: 'ok' | 'warn' | 'error' | 'neutral'): string => {
    if (tone === 'ok') return 'text-emerald-700';
    if (tone === 'warn') return 'text-amber-700';
    if (tone === 'error') return 'text-red-700';
    return 'text-slate-500';
  };

  return (
    <section
      aria-label="Diagrama estrutural da arquitetura do Recompra"
      className="rounded-xl border border-slate-200 bg-white"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
        <div>
          <h2 className="font-display text-base font-bold text-slate-900">
            Arquitetura Viva do Ecossistema Recompra
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Fluxo ponta a ponta em tempo real — clique em qualquer estágio para abrir a visão correspondente.
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs text-slate-500 tabular-nums">
          <span>GCP zinc-shard-226315</span>
          <span aria-hidden="true">·</span>
          <span>125 nós ativos</span>
          <span aria-hidden="true">·</span>
          <span>Zero-Touch</span>
        </div>
      </div>

      {/* Trilha visual SVG de fluxo horizontal (visível em desktop lg+) */}
      <div className="hidden lg:block px-5 pt-4">
        <svg
          viewBox="0 0 1200 26"
          className="h-6 w-full"
          aria-hidden="true"
          preserveAspectRatio="none"
        >
          <line x1="120" y1="13" x2="1080" y2="13" stroke="#cbd5e1" strokeWidth="1.5" strokeDasharray="4 4" />
          {[120, 360, 600, 840, 1080].map((cx, idx) => (
            <g key={cx}>
              <circle cx={cx} cy="13" r="5" fill={idx === 1 && queuePending > 0 ? '#d97706' : '#0f172a'} />
              {idx < 4 && (
                <polygon
                  points={`${cx + 124},13 ${cx + 115},8.5 ${cx + 115},17.5`}
                  fill="#64748b"
                />
              )}
            </g>
          ))}
        </svg>
      </div>

      {/* 5 Estágios do Diagrama */}
      <div className="grid grid-cols-1 divide-y divide-slate-200 md:grid-cols-2 md:divide-y-0 lg:grid-cols-5 lg:divide-x">
        {stages.map((stage) => {
          const Icon = stage.icon;
          const secondaryAction = stage.secondaryAction;

          return (
            <div
              key={stage.step}
              className="group flex flex-col justify-between transition-colors hover:bg-slate-50/70"
            >
              <button
                type="button"
                onClick={() => onNavigate(stage.targetTab)}
                className="flex flex-1 flex-col justify-between p-5 pb-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-slate-900 cursor-pointer"
              >
                <div className="w-full">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-mono font-semibold text-slate-400 tabular-nums">
                      {stage.step}.
                    </span>
                    <span className={`font-semibold tabular-nums ${statusToneClass(stage.statusTone)}`}>
                      {stage.statusText}
                    </span>
                  </div>

                  <div className="mt-2.5 flex items-center gap-2">
                    <Icon className="h-4 w-4 text-slate-700 shrink-0" aria-hidden="true" />
                    <h3 className="font-display text-sm font-bold text-slate-900">
                      {stage.title}
                    </h3>
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-500">{stage.subtitle}</p>

                  {/* Métricas vivas do estágio */}
                  <dl className="mt-4 space-y-2 border-t border-slate-100 pt-3">
                    {stage.metrics.map((metric) => (
                      <div
                        key={metric.label}
                        className="flex items-baseline justify-between gap-2 text-xs"
                      >
                        <dt className="text-slate-500 truncate">{metric.label}</dt>
                        <dd className="font-mono font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                          {metric.value}
                        </dd>
                      </div>
                    ))}
                  </dl>

                  {/* Camadas internas */}
                  <ul className="mt-3.5 space-y-1 border-t border-slate-100 pt-3 text-[11px] text-slate-600">
                    {stage.components.map((comp) => (
                      <li key={comp} className="truncate">
                        · {comp}
                      </li>
                    ))}
                  </ul>
                </div>
              </button>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-5 py-3 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => onNavigate(stage.targetTab)}
                  className="inline-flex items-center gap-1 text-slate-700 hover:text-slate-900 cursor-pointer"
                >
                  <span>{stage.ctaLabel}</span>
                  <ArrowRight
                    className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </button>
                {secondaryAction && (
                  <button
                    type="button"
                    onClick={secondaryAction.onClick}
                    className="inline-flex items-center gap-1 text-emerald-700 hover:text-emerald-900 cursor-pointer"
                  >
                    <span>{secondaryAction.label}</span>
                    <ArrowRight className="h-3 w-3" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Feedback loop visual de retorno Mobile -> Core */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50/70 px-5 py-2.5 text-[11px] text-slate-600">
        <span>
          Ciclo contínuo (2 Pilares): a telemetria em lote do Mobile (buscas de similares,
          recategorizações e sessões) retroalimenta continuamente a Taxonomia e a Cotação no Core.
        </span>
        <span className="font-mono text-slate-500 tabular-nums">
          Rotina diária: {String(daily?.daily_run_hour_brt ?? 4).padStart(2, '0')}:00 BRT ·{' '}
          {daily?.daily_auto_enabled === false ? 'Pausada' : 'Ativa'}
        </span>
      </div>
    </section>
  );
}
