import { useEffect } from 'react';
import { Database, Radio, Shield, SlidersHorizontal, Sparkles, Wrench, X } from 'lucide-react';
import { BluesoftSandboxTab } from './BluesoftSandboxTab.tsx';
import { DatabaseExplorerTab } from './DatabaseExplorerTab.tsx';
import { IntegrationsHealthTab } from './IntegrationsHealthTab.tsx';
import { OperationsDiagnosticsTab } from './OperationsDiagnosticsTab.tsx';
import { PromptRegistryTab } from './PromptRegistryTab.tsx';
import { RbacGovernanceTab } from './RbacGovernanceTab.tsx';
import type {
  CatalogMasterRow,
  GovernanceOverviewData,
  HealthApiResponse,
} from './types.ts';

export type EngineeringDrawerSection =
  | 'prompts'
  | 'jobs_queue'
  | 'integrations_sandbox'
  | 'database_explorer'
  | 'rbac_audit';

export type IntegrationsSubMode = 'apis' | 'sandbox';

const ENGINEERING_SECTIONS: ReadonlyArray<{
  id: EngineeringDrawerSection;
  label: string;
  icon: typeof Sparkles;
}> = [
  { id: 'prompts', label: 'Prompts de IA', icon: Sparkles },
  { id: 'jobs_queue', label: 'Jobs, Cascata & Fila Zero-Touch', icon: SlidersHorizontal },
  { id: 'integrations_sandbox', label: 'Integrações & Sandbox', icon: Radio },
  { id: 'database_explorer', label: 'Explorador Firestore', icon: Database },
  { id: 'rbac_audit', label: 'RBAC & Auditoria', icon: Shield },
];

export interface EngineeringGovernanceDrawerProps {
  open: boolean;
  isSuperAdmin: boolean;
  onClose: () => void;
  activeSection: EngineeringDrawerSection;
  onSelectSection: (section: EngineeringDrawerSection) => void;
  integrationsSubMode: IntegrationsSubMode;
  onSelectIntegrationsSubMode: (mode: IntegrationsSubMode) => void;
  sessionEmail: string;
  apiToken: string;
  reloadTick: number;
  overview: GovernanceOverviewData | null;
  health: HealthApiResponse | null;
  loadingOverview: boolean;
  loadingHealth: boolean;
  overviewError: string | null;
  authError: string | null;
  onAuthFailure: (response: Response) => Promise<void>;
  onOpenTokenBar: () => void;
  onRefreshAll: () => void;
  onOpenCurationItem: (item: CatalogMasterRow) => void;
}

export function EngineeringGovernanceDrawer({
  open,
  isSuperAdmin,
  onClose,
  activeSection,
  onSelectSection,
  integrationsSubMode,
  onSelectIntegrationsSubMode,
  sessionEmail,
  apiToken,
  reloadTick,
  overview,
  health,
  loadingOverview,
  loadingHealth,
  overviewError,
  authError,
  onAuthFailure,
  onOpenTokenBar,
  onRefreshAll,
  onOpenCurationItem,
}: EngineeringGovernanceDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, open]);

  if (!open || !isSuperAdmin) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label="Engenharia e Governança"
    >
      <div className="flex h-full w-full max-w-6xl flex-col border-l border-[#E2E8F0] bg-[#F8FAFC] shadow-2xl">
        {/* Topo da Gaveta */}
        <div className="flex items-center justify-between gap-4 border-b border-[#E2E8F0] bg-white px-5 py-3.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <Wrench className="h-4 w-4 text-slate-800 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="font-display text-sm font-bold text-slate-900 truncate">
                Engenharia & Governança
              </h2>
              <p className="text-[11px] text-slate-500 truncate">
                Acesso restrito super_admin · {sessionEmail}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center gap-1 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-[#F8FAFC] whitespace-nowrap shrink-0 cursor-pointer"
          >
            <X className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Fechar</span>
          </button>
        </div>

        {/* Navegação da Gaveta (5 abas dedicadas) */}
        <div
          role="tablist"
          aria-label="Seções de Engenharia e Governança"
          className="flex items-center gap-1.5 border-b border-[#E2E8F0] bg-white px-5 py-2 overflow-x-auto"
        >
          {ENGINEERING_SECTIONS.map((sec) => {
            const Icon = sec.icon;
            const active = activeSection === sec.id;
            return (
              <button
                key={sec.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onSelectSection(sec.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-[#F8FAFC] hover:text-slate-900'
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{sec.label}</span>
              </button>
            );
          })}
        </div>

        {/* Corpo da Gaveta */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {activeSection === 'prompts' && (
            <PromptRegistryTab
              apiToken={apiToken}
              adminEmail={sessionEmail}
              onAuthFailure={onAuthFailure}
            />
          )}

          {activeSection === 'jobs_queue' && (
            <OperationsDiagnosticsTab
              overview={overview}
              health={health}
              loadingHealth={loadingHealth}
              apiToken={apiToken}
              onRefreshAll={onRefreshAll}
              onAuthFailure={onAuthFailure}
            />
          )}

          {activeSection === 'integrations_sandbox' && (
            <div className="space-y-4">
              <div className="inline-flex items-center gap-1 rounded-lg border border-[#E2E8F0] bg-white p-0.5">
                <button
                  type="button"
                  onClick={() => onSelectIntegrationsSubMode('apis')}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    integrationsSubMode === 'apis'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Saúde de APIs & Quotas
                </button>
                <button
                  type="button"
                  onClick={() => onSelectIntegrationsSubMode('sandbox')}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    integrationsSubMode === 'sandbox'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Sandbox Bluesoft / OFF
                </button>
              </div>

              {integrationsSubMode === 'apis' ? (
                <IntegrationsHealthTab
                  apiToken={apiToken}
                  adminEmail={sessionEmail}
                  onAuthFailure={onAuthFailure}
                />
              ) : (
                <BluesoftSandboxTab
                  apiToken={apiToken}
                  onAuthFailure={onAuthFailure}
                />
              )}
            </div>
          )}

          {activeSection === 'database_explorer' && (
            <DatabaseExplorerTab
              overview={overview}
              health={health}
              loading={loadingOverview}
              overviewError={overviewError}
              authError={authError}
              apiToken={apiToken}
              onAuthFailure={onAuthFailure}
              onOpenTokenBar={onOpenTokenBar}
              onRefresh={onRefreshAll}
              onOpenCurationItem={onOpenCurationItem}
            />
          )}

          {activeSection === 'rbac_audit' && (
            <RbacGovernanceTab
              apiToken={apiToken}
              reloadTick={reloadTick}
              onAuthFailure={onAuthFailure}
              onUsersChanged={onRefreshAll}
            />
          )}
        </div>
      </div>
    </div>
  );
}
