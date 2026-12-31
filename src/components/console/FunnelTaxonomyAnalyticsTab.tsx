import { useMemo, useState } from 'react';
import {
  ArrowRight,
  Download,
  Filter,
  FolderTree,
  MapPin,
  RefreshCw,
  Search,
  Store,
  X,
} from 'lucide-react';
import { RecordDetailDrawer } from './RecordDetailDrawer.tsx';
import type {
  CatalogMasterRow,
  ConsoleTabId,
  GovernanceOverviewData,
} from './types.ts';
import { exportRowsToCsv, exportRowsToJson } from '../../utils/tableExport.ts';

interface FunnelTaxonomyAnalyticsTabProps {
  overview: GovernanceOverviewData | null;
  loading: boolean;
  onRefresh: () => void;
  onNavigate: (tab: ConsoleTabId) => void;
  onOpenCurationItem: (item: CatalogMasterRow) => void;
}

type QualityFilter =
  | 'all'
  | 'ai'
  | 'manual'
  | 'pending'
  | 'ean_photo'
  | 'ean_only'
  | 'missing_ean'
  | 'weighable';

function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 100);
}

function isWeighableSku(row: CatalogMasterRow): boolean {
  const hasEan = Boolean(row.gtin && row.gtin.trim().length > 0);
  return (
    row.price_basis === 'PER_WEIGHT' ||
    row.ean_lookup_status === 'not_applicable' ||
    (!hasEan &&
      typeof row.unidade_efetiva === 'string' &&
      /^(kg|g|gr)$/i.test(row.unidade_efetiva.trim()))
  );
}

function triggerDownload(content: string, mime: string, filename: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function FunnelTaxonomyAnalyticsTab({
  overview,
  loading,
  onRefresh,
  onNavigate,
  onOpenCurationItem,
}: FunnelTaxonomyAnalyticsTabProps) {
  const [distributionMetric, setDistributionMetric] = useState<'skus' | 'imported'>('skus');
  const [selectedMacro, setSelectedMacro] = useState<string | null>(null);
  const [selectedLocation, setSelectedLocation] = useState<string | null>(null);
  const [qualityFilter, setQualityFilter] = useState<QualityFilter>('all');
  const [drillSearch, setDrillSearch] = useState<string>('');
  const [inspectedRow, setInspectedRow] = useState<CatalogMasterRow | null>(null);

  const analytics = overview?.analytics;
  const catalogRows = overview?.datasets.catalog_master ?? [];

  const funnel = analytics?.funnel ?? {
    active_users: overview?.kpis.active_users_count ?? 0,
    registered_users: overview?.kpis.registered_users_total ?? 0,
    basal_v6_users: 0,
    receipts_total: overview?.kpis.compras_total ?? 0,
    receipts_xml: 0,
    receipts_qr: 0,
    receipts_other: overview?.kpis.compras_total ?? 0,
    expanded_items_total: overview?.kpis.itens_expandidos_total ?? 0,
    unique_skus_total: overview?.kpis.catalog_total ?? 0,
    ready_skus_total: 0,
    ready_including_weighables_total: overview?.kpis.catalog_classified ?? 0,
    eligible_packaged_skus_total: overview?.kpis.catalog_total ?? 0,
    predictions_total: 0,
    dedup_ratio: 0,
  };

  const classification = analytics?.classification_breakdown ?? {
    ai_classified: Math.max(
      0,
      (overview?.kpis.catalog_classified ?? 0) - (overview?.kpis.catalog_manual_override ?? 0),
    ),
    manual_override: overview?.kpis.catalog_manual_override ?? 0,
    pending_review: overview?.kpis.catalog_pending ?? 0,
    total: overview?.kpis.catalog_total ?? 0,
  };

  const commercial = analytics?.commercial_breakdown ?? {
    ean_and_photo: 0,
    ean_only: 0,
    missing_ean_industrial: 0,
    weighable_na: 0,
    weighable_with_photo: 0,
    ean_source_sefaz: 0,
    ean_source_store_lookup: 0,
    total: overview?.kpis.catalog_total ?? 0,
  };

  const tax125 = analytics?.taxonomy_125 ?? {
    total_active_nodes: 125,
    nodes_with_dimensional: 0,
    nodes_with_basal_days: 0,
    nodes_mapped_any_network: 0,
    nodes_mapped_all_4_networks: 0,
    unassigned_macro_items: 0,
    unassigned_location_items: 0,
    by_macro: (overview?.taxonomy.macros ?? []).map((m) => ({
      categoria_macro: m.categoria_macro,
      active_nodes: 0,
      sku_count: m.sku_count,
      imported_items_count: 0,
    })),
    by_location: (overview?.taxonomy.locations ?? []).map((l) => ({
      comodo: l.comodo,
      active_nodes: 0,
      sku_count: l.sku_count,
      imported_items_count: 0,
    })),
    by_network: (overview?.networks ?? []).map((n) => ({
      ...n,
      mapped_nodes: 0,
      mapped_percent: 0,
      total_paths: 0,
    })),
  };

  // SVG Donut para Classificação Taxonômica
  const donutSegments = useMemo(() => {
    const total = Math.max(classification.total, 1);
    const radius = 52;
    const circumference = 2 * Math.PI * radius;
    const items = [
      {
        id: 'ai' as const,
        label: 'Classificado por IA',
        count: classification.ai_classified,
        color: '#0f172a',
        swatch: 'bg-slate-900',
      },
      {
        id: 'manual' as const,
        label: 'Curadoria Manual (manual_override)',
        count: classification.manual_override,
        color: '#059669',
        swatch: 'bg-emerald-600',
      },
      {
        id: 'pending' as const,
        label: 'Pendente / Em Revisão',
        count: classification.pending_review,
        color: '#d97706',
        swatch: 'bg-amber-600',
      },
    ];

    let offset = 0;
    return items.map((item) => {
      const length = (item.count / total) * circumference;
      const seg = {
        ...item,
        percent: pct(item.count, classification.total),
        dasharray: `${length} ${Math.max(0, circumference - length)}`,
        dashoffset: -offset,
      };
      offset += length;
      return seg;
    });
  }, [classification]);

  const sortedMacros = useMemo(() => {
    return [...tax125.by_macro].sort((a, b) => {
      const va = distributionMetric === 'skus' ? a.sku_count : a.imported_items_count;
      const vb = distributionMetric === 'skus' ? b.sku_count : b.imported_items_count;
      return vb - va || b.active_nodes - a.active_nodes;
    });
  }, [tax125.by_macro, distributionMetric]);

  const maxMacroVal = useMemo(() => {
    return Math.max(
      1,
      ...sortedMacros.map((m) => (distributionMetric === 'skus' ? m.sku_count : m.imported_items_count)),
    );
  }, [sortedMacros, distributionMetric]);

  const sortedLocations = useMemo(() => {
    return [...tax125.by_location].sort((a, b) => {
      const va = distributionMetric === 'skus' ? a.sku_count : a.imported_items_count;
      const vb = distributionMetric === 'skus' ? b.sku_count : b.imported_items_count;
      return vb - va || b.active_nodes - a.active_nodes;
    });
  }, [tax125.by_location, distributionMetric]);

  const maxLocationVal = useMemo(() => {
    return Math.max(
      1,
      ...sortedLocations.map((l) =>
        distributionMetric === 'skus' ? l.sku_count : l.imported_items_count,
      ),
    );
  }, [sortedLocations, distributionMetric]);

  // Tabela Drill-down filtrável pelos gráficos
  const filteredCatalogRows = useMemo(() => {
    const q = drillSearch.trim().toLowerCase();
    return catalogRows.filter((row) => {
      if (selectedMacro && row.categoria_macro !== selectedMacro) return false;
      if (selectedLocation && row.onde_guardamos_efetivo !== selectedLocation) return false;

      if (qualityFilter !== 'all') {
        const hasEan = Boolean(row.gtin && row.gtin.trim().length > 0);
        const hasPhoto = Boolean(row.foto && row.foto.trim().length > 0);
        const weighable = isWeighableSku(row);
        if (qualityFilter === 'ai' && (row.manual_override || row.needs_review)) return false;
        if (qualityFilter === 'manual' && !row.manual_override) return false;
        if (qualityFilter === 'pending' && (row.manual_override || !row.needs_review)) return false;
        if (qualityFilter === 'ean_photo' && (weighable || !hasEan || !hasPhoto)) return false;
        if (qualityFilter === 'ean_only' && (weighable || !hasEan || hasPhoto)) return false;
        if (qualityFilter === 'missing_ean' && (weighable || hasEan)) return false;
        if (qualityFilter === 'weighable' && !weighable) return false;
      }

      if (q) {
        const hay = [
          row.clean_display_name,
          row.commercial_name,
          row.descricao,
          row.gtin,
          row.brand,
          row.marca,
          row.categoria_macro,
          row.subcategoria,
          row.product_type_key,
          row.onde_guardamos_efetivo,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [catalogRows, selectedMacro, selectedLocation, qualityFilter, drillSearch]);

  const hasActiveFilters =
    selectedMacro !== null ||
    selectedLocation !== null ||
    qualityFilter !== 'all' ||
    drillSearch.trim().length > 0;

  const xmlPct = pct(funnel.receipts_xml, funnel.receipts_total);
  const qrPct = pct(funnel.receipts_qr, funnel.receipts_total);
  const otherPct = Math.max(0, 100 - xmlPct - qrPct);
  const avgItemsPerReceipt =
    funnel.receipts_total > 0
      ? (funnel.expanded_items_total / funnel.receipts_total).toFixed(1)
      : '0.0';
  const readyPackagedPct = pct(funnel.ready_skus_total, funnel.eligible_packaged_skus_total);
  const readyOverallPct = pct(funnel.ready_including_weighables_total, funnel.unique_skus_total);

  const funnelStages = [
    {
      step: '01',
      label: 'Usuários Ativos',
      value: funnel.active_users,
      barWidthPct: 100,
      accent: 'bg-slate-900',
      meta: `${funnel.registered_users} cadastrados · ${funnel.basal_v6_users} com Basal v6`,
    },
    {
      step: '02',
      label: 'NFs Importadas (XML vs. QR Code)',
      value: funnel.receipts_total,
      barWidthPct: 86,
      accent: 'bg-slate-800',
      meta: `${funnel.receipts_xml} XML (${xmlPct}%) · ${funnel.receipts_qr} QR Code (${qrPct}%)${
        funnel.receipts_other > 0 ? ` · ${funnel.receipts_other} outras` : ''
      }`,
    },
    {
      step: '03',
      label: 'Itens Importados (itens_expandidos)',
      value: funnel.expanded_items_total,
      barWidthPct: 74,
      accent: 'bg-slate-700',
      meta: `Média de ${avgItemsPerReceipt} itens por NF · ${funnel.predictions_total} previsões geradas`,
    },
    {
      step: '04',
      label: 'SKUs Únicos Consolidados',
      value: funnel.unique_skus_total,
      barWidthPct: 60,
      accent: 'bg-emerald-700',
      meta: `Índice de consolidação ${funnel.dedup_ratio}x · ${commercial.weighable_na} pesáveis (N/A)`,
    },
    {
      step: '05',
      label: 'SKUs Prontos (Taxonomia + EAN + Foto)',
      value: funnel.ready_skus_total,
      barWidthPct: Math.max(24, Math.round((readyOverallPct / 100) * 60)),
      accent: 'bg-emerald-600',
      meta: `${readyPackagedPct}% dos industrializados (${funnel.ready_skus_total}/${funnel.eligible_packaged_skus_total}) · ${readyOverallPct}% geral incl. pesáveis (${funnel.ready_including_weighables_total}/${funnel.unique_skus_total})`,
    },
  ];

  const handleExportFilteredCsv = () => {
    const csv = exportRowsToCsv({
      collectionName: 'funil_catalogo_filtrado',
      rows: filteredCatalogRows as unknown as Array<Record<string, unknown>>,
    });
    triggerDownload(
      csv,
      'text/csv;charset=utf-8;',
      `recompra-funil-catalogo-${new Date().toISOString().slice(0, 10)}.csv`,
    );
  };

  const handleExportFilteredJson = () => {
    const json = exportRowsToJson({
      collectionName: 'funil_catalogo_filtrado',
      rows: filteredCatalogRows as unknown as Array<Record<string, unknown>>,
    });
    triggerDownload(
      json,
      'application/json;charset=utf-8;',
      `recompra-funil-catalogo-${new Date().toISOString().slice(0, 10)}.json`,
    );
  };

  return (
    <section className="space-y-6">
      {/* Cabeçalho */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Funil de Dados & Taxonomia
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Conversão ponta a ponta do ecossistema, cobertura dos {tax125.total_active_nodes} nós da taxonomia mestre e maturidade comercial do catálogo.
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => onNavigate('taxonomy')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer whitespace-nowrap"
          >
            <FolderTree className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Gerir Taxonomia ({tax125.total_active_nodes} nós)</span>
          </button>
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
            <span>Atualizar métricas</span>
          </button>
        </div>
      </div>

      {/* Seção 1: Funil Executivo do Ecossistema */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900">
              Funil Executivo do Ecossistema
            </h2>
            <p className="text-xs text-slate-500">
              Da base de usuários e notas fiscais (XML vs. QR Code) até SKUs consolidados prontos no Catálogo Master.
            </p>
          </div>
          {funnel.receipts_total > 0 && (
            <div className="flex items-center gap-3 text-xs tabular-nums">
              <span className="font-medium text-slate-700">
                XML: <strong className="font-mono text-slate-900">{xmlPct}%</strong>
              </span>
              <span className="text-slate-300">·</span>
              <span className="font-medium text-slate-700">
                QR Code: <strong className="font-mono text-emerald-700">{qrPct}%</strong>
              </span>
            </div>
          )}
        </div>

        <div className="p-5 space-y-4">
          {funnelStages.map((stage) => (
            <div key={stage.step} className="grid grid-cols-1 gap-2 md:grid-cols-12 md:items-center">
              <div className="md:col-span-4">
                <div className="flex items-baseline gap-2">
                  <span className="font-mono text-xs font-semibold text-slate-400">
                    {stage.step}.
                  </span>
                  <span className="text-sm font-semibold text-slate-900">{stage.label}</span>
                </div>
                <p className="mt-0.5 text-[11px] text-slate-500 tabular-nums">{stage.meta}</p>
              </div>

              <div className="md:col-span-6">
                {stage.step === '02' && funnel.receipts_total > 0 ? (
                  <div className="h-7 w-full overflow-hidden rounded-lg bg-slate-100 flex">
                    <div
                      className="h-full bg-slate-900 flex items-center justify-center text-[10px] font-mono font-semibold text-white transition-all"
                      style={{ width: `${Math.max(xmlPct, funnel.receipts_xml > 0 ? 8 : 0)}%` }}
                      title={`XML: ${funnel.receipts_xml} (${xmlPct}%)`}
                    >
                      {funnel.receipts_xml > 0 ? `XML ${xmlPct}%` : ''}
                    </div>
                    <div
                      className="h-full bg-emerald-600 flex items-center justify-center text-[10px] font-mono font-semibold text-white transition-all"
                      style={{ width: `${Math.max(qrPct, funnel.receipts_qr > 0 ? 8 : 0)}%` }}
                      title={`QR Code: ${funnel.receipts_qr} (${qrPct}%)`}
                    >
                      {funnel.receipts_qr > 0 ? `QR ${qrPct}%` : ''}
                    </div>
                    {funnel.receipts_other > 0 && (
                      <div
                        className="h-full bg-slate-400 flex items-center justify-center text-[10px] font-mono font-semibold text-white"
                        style={{ width: `${Math.max(otherPct, 6)}%` }}
                        title={`Outras origens: ${funnel.receipts_other}`}
                      />
                    )}
                  </div>
                ) : (
                  <div className="h-7 w-full overflow-hidden rounded-lg bg-slate-100">
                    <div
                      className={`h-full rounded-lg ${stage.accent} transition-all`}
                      style={{ width: `${stage.barWidthPct}%` }}
                    />
                  </div>
                )}
              </div>

              <div className="md:col-span-2 md:text-right">
                <span className="font-display text-xl font-bold text-slate-900 tabular-nums">
                  {stage.value.toLocaleString('pt-BR')}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Seção 2: Qualidade de Classificação (Donut SVG) & Cobertura Comercial EAN/Foto */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 items-stretch">
        {/* Esquerda: Donut IA vs Curadoria Manual vs Pendente */}
        <div className="rounded-xl border border-slate-200 bg-white flex flex-col justify-between">
          <div className="border-b border-slate-200 px-5 py-4">
            <h2 className="text-sm font-semibold text-slate-900">
              Origem da Classificação Taxonômica
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Proporção entre IA automática, Curadoria Manual protegida e itens em revisão — clique para filtrar a tabela abaixo.
            </p>
          </div>

          <div className="flex flex-col items-center gap-6 p-6 sm:flex-row">
            <div className="relative h-36 w-36 shrink-0">
              <svg viewBox="0 0 140 140" className="h-full w-full -rotate-90" role="img" aria-label="Gráfico de classificação taxonômica">
                <circle
                  cx="70"
                  cy="70"
                  r="52"
                  fill="none"
                  stroke="#f1f5f9"
                  strokeWidth="18"
                />
                {donutSegments.map((seg) => (
                  <circle
                    key={seg.id}
                    cx="70"
                    cy="70"
                    r="52"
                    fill="none"
                    stroke={seg.color}
                    strokeWidth={qualityFilter === seg.id ? 21 : 18}
                    strokeDasharray={seg.dasharray}
                    strokeDashoffset={seg.dashoffset}
                    className="transition-all cursor-pointer"
                    onClick={() =>
                      setQualityFilter((prev) => (prev === seg.id ? 'all' : seg.id))
                    }
                  />
                ))}
              </svg>
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
                <span className="font-display text-2xl font-bold text-slate-900 tabular-nums">
                  {classification.total}
                </span>
                <span className="text-[11px] text-slate-500">SKUs</span>
              </div>
            </div>

            <div className="flex-1 w-full divide-y divide-slate-100">
              {donutSegments.map((seg) => {
                const active = qualityFilter === seg.id;
                return (
                  <button
                    key={seg.id}
                    type="button"
                    onClick={() => setQualityFilter(active ? 'all' : seg.id)}
                    className={`flex w-full items-center justify-between gap-3 py-2.5 px-2 text-left text-xs rounded transition-colors cursor-pointer ${
                      active ? 'bg-slate-900 text-white' : 'hover:bg-slate-50 text-slate-700'
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span className={`h-2.5 w-2.5 rounded-xs shrink-0 ${seg.swatch}`} aria-hidden="true" />
                      <span className="truncate font-medium">{seg.label}</span>
                    </span>
                    <span className="font-mono font-semibold tabular-nums whitespace-nowrap">
                      {seg.count} ({seg.percent}%)
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Direita: Cobertura Comercial EAN & Foto (separando Pesáveis N/A) */}
        <div className="rounded-xl border border-slate-200 bg-white flex flex-col justify-between">
          <div className="border-b border-slate-200 px-5 py-4">
            <h2 className="text-sm font-semibold text-slate-900">
              Cobertura Comercial — EAN, Foto & Pesáveis (N/A)
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Pesáveis (PER_WEIGHT) são isolados para medir a cobertura real dos itens industrializados.
            </p>
          </div>

          <div className="p-6 space-y-5">
            {/* Barra empilhada 100% */}
            <div className="h-5 w-full overflow-hidden rounded-lg bg-slate-100 flex">
              {(
                [
                  { id: 'ean_photo', count: commercial.ean_and_photo, cls: 'bg-emerald-600' },
                  { id: 'ean_only', count: commercial.ean_only, cls: 'bg-sky-600' },
                  { id: 'missing_ean', count: commercial.missing_ean_industrial, cls: 'bg-amber-500' },
                  { id: 'weighable', count: commercial.weighable_na, cls: 'bg-slate-400' },
                ] as const
              ).map((seg) => {
                const widthPct = pct(seg.count, commercial.total);
                if (seg.count <= 0) return null;
                return (
                  <button
                    key={seg.id}
                    type="button"
                    onClick={() =>
                      setQualityFilter((prev) => (prev === seg.id ? 'all' : seg.id))
                    }
                    className={`h-full ${seg.cls} hover:opacity-85 transition-opacity cursor-pointer`}
                    style={{ width: `${Math.max(widthPct, 2)}%` }}
                    title={`${seg.count} SKUs (${widthPct}%)`}
                    aria-label={`Filtrar segmento ${seg.id}`}
                  />
                );
              })}
            </div>

            {/* Breakdown clicável */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {(
                [
                  {
                    id: 'ean_photo' as const,
                    label: 'EAN + Foto completos',
                    count: commercial.ean_and_photo,
                    swatch: 'bg-emerald-600',
                    hint: `${commercial.ean_source_sefaz} SEFAZ · ${commercial.ean_source_store_lookup} Loja`,
                  },
                  {
                    id: 'ean_only' as const,
                    label: 'Com EAN (sem foto)',
                    count: commercial.ean_only,
                    swatch: 'bg-sky-600',
                    hint: 'Aguardando imagem de vitrine',
                  },
                  {
                    id: 'missing_ean' as const,
                    label: 'Industrializado sem EAN',
                    count: commercial.missing_ean_industrial,
                    swatch: 'bg-amber-500',
                    hint: 'Alvo de busca comercial',
                  },
                  {
                    id: 'weighable' as const,
                    label: 'Pesáveis (EAN N/A)',
                    count: commercial.weighable_na,
                    swatch: 'bg-slate-400',
                    hint: `${commercial.weighable_with_photo} com foto ilustrativa`,
                  },
                ] as const
              ).map((item) => {
                const active = qualityFilter === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setQualityFilter(active ? 'all' : item.id)}
                    className={`flex flex-col gap-1 rounded-lg border px-3.5 py-2.5 text-left transition-colors cursor-pointer ${
                      active
                        ? 'border-slate-900 bg-slate-900 text-white'
                        : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-900'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="flex items-center gap-1.5 font-medium truncate">
                        <span className={`h-2 w-2 rounded-xs shrink-0 ${item.swatch}`} aria-hidden="true" />
                        <span className="truncate">{item.label}</span>
                      </span>
                      <span className="font-mono font-bold tabular-nums shrink-0">
                        {item.count} ({pct(item.count, commercial.total)}%)
                      </span>
                    </div>
                    <span
                      className={`text-[11px] tabular-nums ${
                        active ? 'text-slate-300' : 'text-slate-500'
                      }`}
                    >
                      {item.hint}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Seção 3: Distribuição por Categoria Macro (11) e por Cômodo (6) */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900">
              Distribuição da Taxonomia Mestre ({tax125.total_active_nodes} nós ativos)
            </h2>
            <p className="text-xs text-slate-500">
              Clique em uma Categoria Macro ou Cômodo para filtrar os SKUs correspondentes na tabela de detalhamento.
            </p>
          </div>

          <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-0.5">
            <button
              type="button"
              onClick={() => setDistributionMetric('skus')}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                distributionMetric === 'skus'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              SKUs no Catálogo
            </button>
            <button
              type="button"
              onClick={() => setDistributionMetric('imported')}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                distributionMetric === 'imported'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Itens Importados
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 divide-y divide-slate-200 lg:grid-cols-12 lg:divide-y-0 lg:divide-x">
          {/* 11 Categorias Macro */}
          <div className="lg:col-span-7 p-5 space-y-2.5">
            <div className="flex items-center justify-between text-xs mb-3">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                <FolderTree className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                <span>Por Categoria Macro (11 oficiais)</span>
              </span>
              {tax125.unassigned_macro_items > 0 && (
                <span className="text-[11px] text-amber-700 font-medium tabular-nums">
                  {tax125.unassigned_macro_items} itens sem macro oficial
                </span>
              )}
            </div>

            {sortedMacros.map((macro) => {
              const primaryVal =
                distributionMetric === 'skus' ? macro.sku_count : macro.imported_items_count;
              const widthPct = Math.round((primaryVal / maxMacroVal) * 100);
              const active = selectedMacro === macro.categoria_macro;

              return (
                <button
                  key={macro.categoria_macro}
                  type="button"
                  onClick={() =>
                    setSelectedMacro((prev) =>
                      prev === macro.categoria_macro ? null : macro.categoria_macro,
                    )
                  }
                  className={`block w-full rounded-lg px-2.5 py-1.5 text-left transition-colors cursor-pointer ${
                    active ? 'bg-slate-900 text-white' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-baseline justify-between gap-3 text-xs">
                    <span className="font-medium truncate">{macro.categoria_macro}</span>
                    <span
                      className={`font-mono text-[11px] tabular-nums whitespace-nowrap ${
                        active ? 'text-slate-200' : 'text-slate-600'
                      }`}
                    >
                      <strong>{primaryVal}</strong>{' '}
                      {distributionMetric === 'skus' ? 'SKUs' : 'itens'} · {macro.active_nodes} nós
                    </span>
                  </div>
                  <div
                    className={`mt-1.5 h-2 w-full overflow-hidden rounded ${
                      active ? 'bg-white/20' : 'bg-slate-100'
                    }`}
                  >
                    <div
                      className={`h-full rounded transition-all ${
                        active ? 'bg-emerald-400' : 'bg-slate-800'
                      }`}
                      style={{ width: `${primaryVal > 0 ? Math.max(widthPct, 3) : 0}%` }}
                    />
                  </div>
                </button>
              );
            })}
          </div>

          {/* 6 Cômodos */}
          <div className="lg:col-span-5 p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-3">
              <div className="flex items-center justify-between text-xs mb-3">
                <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                  <MapPin className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                  <span>Por Cômodo (Onde Guardamos)</span>
                </span>
                {tax125.unassigned_location_items > 0 && (
                  <span className="text-[11px] text-amber-700 font-medium tabular-nums">
                    {tax125.unassigned_location_items} sem cômodo
                  </span>
                )}
              </div>

              {sortedLocations.map((loc) => {
                const primaryVal =
                  distributionMetric === 'skus' ? loc.sku_count : loc.imported_items_count;
                const widthPct = Math.round((primaryVal / maxLocationVal) * 100);
                const active = selectedLocation === loc.comodo;

                return (
                  <button
                    key={loc.comodo}
                    type="button"
                    onClick={() =>
                      setSelectedLocation((prev) => (prev === loc.comodo ? null : loc.comodo))
                    }
                    className={`block w-full rounded-lg px-2.5 py-2 text-left transition-colors cursor-pointer ${
                      active ? 'bg-slate-900 text-white' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2 text-xs">
                      <span className="font-medium">{loc.comodo}</span>
                      <span
                        className={`font-mono text-[11px] tabular-nums whitespace-nowrap ${
                          active ? 'text-slate-200' : 'text-slate-600'
                        }`}
                      >
                        <strong>{primaryVal}</strong>{' '}
                        {distributionMetric === 'skus' ? 'SKUs' : 'itens'} · {loc.active_nodes} nós
                      </span>
                    </div>
                    <div
                      className={`mt-1.5 h-2 w-full overflow-hidden rounded ${
                        active ? 'bg-white/20' : 'bg-slate-100'
                      }`}
                    >
                      <div
                        className={`h-full rounded transition-all ${
                          active ? 'bg-emerald-400' : 'bg-emerald-600'
                        }`}
                        style={{ width: `${primaryVal > 0 ? Math.max(widthPct, 3) : 0}%` }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Indicadores de Maturidade dos 125 Nós */}
            <div className="border-t border-slate-200 pt-4 grid grid-cols-2 gap-3 text-xs tabular-nums">
              <div>
                <p className="text-[11px] text-slate-500">Perfil dimensional</p>
                <p className="font-display text-base font-bold text-slate-900">
                  {tax125.nodes_with_dimensional}/{tax125.total_active_nodes}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-slate-500">Ciclo basal definido</p>
                <p className="font-display text-base font-bold text-slate-900">
                  {tax125.nodes_with_basal_days}/{tax125.total_active_nodes}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-slate-500">Mapeados (≥ 1 rede)</p>
                <p className="font-display text-base font-bold text-emerald-700">
                  {tax125.nodes_mapped_any_network}/{tax125.total_active_nodes}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-slate-500">
                  Mapeados nas {tax125.by_network.length} redes
                </p>
                <p className="font-display text-base font-bold text-slate-900">
                  {tax125.nodes_mapped_all_4_networks}/{tax125.total_active_nodes}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Seção 4: Cobertura da Taxonomia & Cache nas Redes Ativas */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2">
            <Store className="h-4 w-4 text-slate-600" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Cobertura de Taxonomia & Cache — {tax125.by_network.length} Redes Ativas
              </h2>
              <p className="text-xs text-slate-500">
                Nós da product_taxonomy mapeados em cada vitrine comercial e frescor do cache de preços.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('health')}
            className="inline-flex items-center gap-1 text-xs font-semibold text-slate-700 hover:text-slate-900 cursor-pointer whitespace-nowrap"
          >
            <span>Abrir Auditoria & Redes</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <div className="grid grid-cols-1 divide-y divide-slate-200 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-[repeat(auto-fit,minmax(220px,1fr))] lg:divide-x">
          {tax125.by_network.map((net) => {
            const freshPct = pct(net.fresh_items, net.cached_items);
            return (
              <div key={net.id} className="p-5 space-y-4">
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="font-display text-sm font-bold text-slate-900">{net.name}</h3>
                  <span
                    className={`text-[11px] font-semibold ${
                      net.status === 'saudavel'
                        ? 'text-emerald-700'
                        : net.status === 'parcial'
                          ? 'text-amber-700'
                          : 'text-slate-400'
                    }`}
                  >
                    {net.status === 'saudavel'
                      ? 'Cache ativo'
                      : net.status === 'parcial'
                        ? 'Expirado'
                        : 'Sem cache'}
                  </span>
                </div>

                {/* Cobertura dos 125 nós */}
                <div className="space-y-1.5">
                  <div className="flex items-baseline justify-between text-xs tabular-nums">
                    <span className="text-slate-500">Taxonomia mapeada</span>
                    <span className="font-mono font-bold text-slate-900">
                      {net.mapped_nodes}/{tax125.total_active_nodes} ({net.mapped_percent}%)
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded bg-slate-100">
                    <div
                      className="h-full bg-slate-900 transition-all"
                      style={{ width: `${net.mapped_percent}%` }}
                    />
                  </div>
                  <p className="text-[11px] text-slate-400 tabular-nums">
                    {net.total_paths} trilha(s) de vitrine mapeadas
                  </p>
                </div>

                {/* Frescor de cache */}
                <div className="space-y-1.5 border-t border-slate-100 pt-3">
                  <div className="flex items-baseline justify-between text-xs tabular-nums">
                    <span className="text-slate-500">Ofertas frescas</span>
                    <span className="font-mono font-semibold text-emerald-700">
                      {net.fresh_items}/{net.cached_items} ({freshPct}%)
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded bg-slate-100">
                    <div
                      className="h-full bg-emerald-600 transition-all"
                      style={{ width: `${freshPct}%` }}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Seção 5: Tabela Resumo Drill-Down com Inspeção Completa em 1 Clique + Exportação */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Filter className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
            <span className="font-semibold text-slate-900 tabular-nums">
              Detalhamento de SKUs ({filteredCatalogRows.length} de {catalogRows.length})
            </span>
            {selectedMacro && (
              <span className="text-slate-600">· Macro: {selectedMacro}</span>
            )}
            {selectedLocation && (
              <span className="text-slate-600">· Cômodo: {selectedLocation}</span>
            )}
            {qualityFilter !== 'all' && (
              <span className="text-slate-600">· Segmento: {qualityFilter}</span>
            )}
            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setSelectedMacro(null);
                  setSelectedLocation(null);
                  setQualityFilter('all');
                  setDrillSearch('');
                }}
                className="inline-flex items-center gap-1 text-slate-500 underline underline-offset-2 hover:text-slate-900 cursor-pointer"
              >
                <X className="h-3 w-3" aria-hidden="true" />
                <span>Limpar filtros</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <input
                type="search"
                value={drillSearch}
                onChange={(e) => setDrillSearch(e.target.value)}
                placeholder="Filtrar produto, EAN, marca..."
                className="w-52 rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
              />
            </div>

            <button
              type="button"
              onClick={handleExportFilteredCsv}
              disabled={filteredCatalogRows.length === 0}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>CSV</span>
            </button>
            <button
              type="button"
              onClick={handleExportFilteredJson}
              disabled={filteredCatalogRows.length === 0}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>JSON</span>
            </button>
          </div>
        </div>

        <div className="max-h-[380px] overflow-auto">
          {filteredCatalogRows.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs text-slate-500">
              Nenhum SKU encontrado para o recorte selecionado.
            </div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 border-b border-slate-200 bg-slate-50 text-[11px] text-slate-500">
                <tr>
                  <th className="px-5 py-2.5 font-semibold">Produto / Marca</th>
                  <th className="px-3 py-2.5 font-semibold">EAN / Tipo</th>
                  <th className="px-3 py-2.5 font-semibold">Macro / Cômodo</th>
                  <th className="px-3 py-2.5 font-semibold">Classificação</th>
                  <th className="px-5 py-2.5 text-right font-semibold">Foto</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 tabular-nums">
                {filteredCatalogRows.slice(0, 100).map((row) => {
                  const weighable = isWeighableSku(row);
                  return (
                    <tr
                      key={row.id}
                      onClick={() => setInspectedRow(row)}
                      className="hover:bg-slate-50 transition-colors cursor-pointer"
                    >
                      <td className="px-5 py-2.5">
                        <p className="font-medium text-slate-900 truncate max-w-[260px]">
                          {row.clean_display_name || row.commercial_name || row.descricao}
                        </p>
                        <p className="text-[11px] text-slate-500 truncate max-w-[260px]">
                          {row.brand || row.marca || 'Sem marca'} · {row.product_type_key || 'sem_chave'}
                        </p>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                        {weighable ? 'Pesável (N/A)' : row.gtin || 'Sem EAN'}
                      </td>
                      <td className="px-3 py-2.5 text-slate-700">
                        <div>{row.categoria_macro || '—'}</div>
                        <div className="text-[11px] text-slate-400">
                          {row.onde_guardamos_efetivo || '—'}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span
                          className={`font-medium ${
                            row.manual_override
                              ? 'text-emerald-700'
                              : row.needs_review
                                ? 'text-amber-700'
                                : 'text-slate-700'
                          }`}
                        >
                          {row.manual_override
                            ? 'Curadoria Manual'
                            : row.needs_review
                              ? 'Pendente'
                              : 'IA Automática'}
                        </span>
                      </td>
                      <td className="px-5 py-2.5 text-right whitespace-nowrap">
                        <span className={row.foto ? 'text-emerald-700 font-medium' : 'text-slate-400'}>
                          {row.foto ? 'Sim' : 'Não'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        {filteredCatalogRows.length > 100 && (
          <div className="border-t border-slate-100 bg-slate-50/70 px-5 py-2 text-[11px] text-slate-500">
            Exibindo os primeiros 100 de {filteredCatalogRows.length} SKUs do recorte. Use a busca ou exporte CSV/JSON para todos os registros.
          </div>
        )}
      </div>

      {/* Drawer de Inspeção Completa em 1 Clique */}
      <RecordDetailDrawer
        record={inspectedRow as unknown as Record<string, unknown> | null}
        title={
          inspectedRow
            ? inspectedRow.clean_display_name || inspectedRow.commercial_name || inspectedRow.descricao
            : undefined
        }
        subtitle="global_products_catalog"
        onClose={() => setInspectedRow(null)}
        primaryAction={
          inspectedRow
            ? {
                label: 'Abrir na Curadoria',
                onClick: () => onOpenCurationItem(inspectedRow),
              }
            : undefined
        }
      />
    </section>
  );
}
