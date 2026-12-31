import {
  AlertTriangle,
  Cloud,
  Download,
  FolderTree,
  KeyRound,
  Layers,
  Loader2,
  Smartphone,
  Store,
  Wrench,
} from 'lucide-react';
import type { ConsoleTabId } from './types.ts';

export type PrimaryOperationalTab =
  | 'ops_networks'
  | 'catalog_curation'
  | 'taxonomy_basal'
  | 'users_showcases';

const PRIMARY_TABS: ReadonlyArray<{
  id: PrimaryOperationalTab;
  label: string;
  icon: typeof Store;
}> = [
  { id: 'ops_networks', label: 'Redes & Coleta', icon: Store },
  { id: 'catalog_curation', label: 'Catálogo & Curadoria', icon: Layers },
  { id: 'taxonomy_basal', label: 'Taxonomia & Basal', icon: FolderTree },
  { id: 'users_showcases', label: 'Usuários & Vitrines', icon: Smartphone },
];

export interface ConsoleTopNavProps {
  activePrimaryTab: PrimaryOperationalTab;
  onSelectPrimaryTab: (tab: PrimaryOperationalTab) => void;
  onBrandClick: () => void;
  isSuperAdmin: boolean;
  engineeringOpen: boolean;
  onOpenEngineering: () => void;
  queueAlertCount: number;
  authError: string | null;
  sessionEmail: string;
  policyLabel: string;
  onToggleTokenBar: () => void;
  firestoreOk: boolean;
  activeNetworksCount: number;
  storeSkuIndexTotal: number;
  catalogTotal: number;
  activeTaxonomyNodesCount: number;
  activeUsersCount: number;
  criticalAnomalies: number;
  totalAnomalies: number;
  onNavigateToTab: (tab: ConsoleTabId) => void;
  exportingDiagnostics: boolean;
  onExportDiagnostics: () => void;
}

export function ConsoleTopNav({
  activePrimaryTab,
  onSelectPrimaryTab,
  onBrandClick,
  isSuperAdmin,
  engineeringOpen,
  onOpenEngineering,
  queueAlertCount,
  authError,
  sessionEmail,
  policyLabel,
  onToggleTokenBar,
  firestoreOk,
  activeNetworksCount,
  storeSkuIndexTotal,
  catalogTotal,
  activeTaxonomyNodesCount,
  activeUsersCount,
  criticalAnomalies,
  totalAnomalies,
  onNavigateToTab,
  exportingDiagnostics,
  onExportDiagnostics,
}: ConsoleTopNavProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-[#E2E8F0] bg-white">
      <div className="mx-auto max-w-[1440px] px-5">
        {/* Linha 1: Marca + 4 Blocos Operacionais + Engenharia & Governança + Sessão */}
        <div className="flex items-center justify-between gap-3 py-2.5">
          <div className="flex items-center gap-4 min-w-0">
            <button
              type="button"
              onClick={onBrandClick}
              className="font-display text-sm font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 cursor-pointer hover:text-slate-700"
            >
              Recompra Core
            </button>

            <nav aria-label="Navegação Principal" className="flex items-center gap-1 overflow-x-auto">
              {PRIMARY_TABS.map((tab) => {
                const Icon = tab.icon;
                const active = activePrimaryTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => onSelectPrimaryTab(tab.id)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      active
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:bg-[#F8FAFC] hover:text-slate-900'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{tab.label}</span>
                    {tab.id === 'catalog_curation' && totalAnomalies > 0 && (
                      <span
                        className={`font-mono text-[11px] tabular-nums ${
                          active ? 'text-amber-300' : 'text-amber-700'
                        }`}
                      >
                        ({totalAnomalies})
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isSuperAdmin && (
              <button
                type="button"
                onClick={onOpenEngineering}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  engineeringOpen
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-[#E2E8F0] bg-white text-slate-700 hover:bg-[#F8FAFC] hover:text-slate-900'
                }`}
              >
                <Wrench className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Engenharia & Governança</span>
                {queueAlertCount > 0 && (
                  <span
                    className={`font-mono text-[11px] tabular-nums ${
                      engineeringOpen ? 'text-amber-300' : 'text-amber-700'
                    }`}
                  >
                    ({queueAlertCount})
                  </span>
                )}
              </button>
            )}

            <button
              type="button"
              onClick={onToggleTokenBar}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                authError
                  ? 'border-red-300 bg-red-50 text-red-700'
                  : 'border-[#E2E8F0] bg-[#F8FAFC] text-slate-700 hover:bg-slate-100'
              }`}
              title={`${sessionEmail} · ${policyLabel}`}
            >
              <KeyRound className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">{policyLabel}</span>
            </button>
          </div>
        </div>

        {/* Linha 2: Faixa de Pulso Global compacta em 1 linha (tabular-nums) + Exportar Diagnóstico (.md) */}
        <div className="flex items-center justify-between gap-4 border-t border-[#E2E8F0] py-1.5 text-[11px] text-slate-600 tabular-nums overflow-x-auto">
          <div className="flex items-center gap-4 whitespace-nowrap">
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                firestoreOk ? 'text-emerald-700' : 'text-amber-700'
              }`}
            >
              <Cloud className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{firestoreOk ? 'Nuvem ativa' : 'Verificando nuvem'}</span>
            </span>
            <span className="text-slate-300" aria-hidden="true">
              |
            </span>
            <span>
              Redes ativas:{' '}
              <strong className="font-mono text-slate-900 tabular-nums">{activeNetworksCount}</strong>
            </span>
            <span>
              Índice SKUs:{' '}
              <strong className="font-mono text-slate-900 tabular-nums">
                {storeSkuIndexTotal.toLocaleString('pt-BR')}
              </strong>
            </span>
            <span>
              Catálogo:{' '}
              <strong className="font-mono text-slate-900 tabular-nums">
                {catalogTotal.toLocaleString('pt-BR')}
              </strong>
            </span>
            <span>
              Taxonomia ativa:{' '}
              <strong className="font-mono text-slate-900 tabular-nums">
                {activeTaxonomyNodesCount}
              </strong>{' '}
              nós
            </span>
            <span>
              Usuários:{' '}
              <strong className="font-mono text-slate-900 tabular-nums">{activeUsersCount}</strong>
            </span>
            <button
              type="button"
              onClick={() => onNavigateToTab('curation')}
              className={`inline-flex items-center gap-1 font-medium whitespace-nowrap cursor-pointer ${
                criticalAnomalies > 0
                  ? 'text-red-700 hover:underline'
                  : totalAnomalies > 0
                    ? 'text-amber-700 hover:underline'
                    : 'text-emerald-700 hover:underline'
              }`}
            >
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="tabular-nums">
                Anomalias: {criticalAnomalies} críticas / {totalAnomalies} totais
              </span>
            </button>
          </div>

          <button
            type="button"
            onClick={onExportDiagnostics}
            disabled={exportingDiagnostics}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#E2E8F0] bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-[#F8FAFC] hover:text-slate-900 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {exportingDiagnostics ? (
              <Loader2 className="h-3 w-3 animate-spin shrink-0" aria-hidden="true" />
            ) : (
              <Download className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            <span>Exportar Diagnóstico (.md)</span>
          </button>
        </div>
      </div>
    </header>
  );
}
