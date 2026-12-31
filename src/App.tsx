import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Cloud,
  Database,
  Download,
  FolderTree,
  KeyRound,
  Layers,
  Loader2,
  Megaphone,
  Radio,
  Shield,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Store,
  Target,
  Wrench,
  X,
} from 'lucide-react';
import {
  AdminSessionAuthBar,
  type AdminRbacSessionInfo,
} from './components/AdminSessionAuthBar.tsx';
import { AmazonRecomendaAdminCard } from './components/console/AmazonRecomendaAdminCard.tsx';
import { BasalDayZeroCalibrationPanel } from './components/console/BasalDayZeroCalibrationPanel.tsx';
import { BluesoftSandboxTab } from './components/console/BluesoftSandboxTab.tsx';
import { CatalogHealthNetworksTab } from './components/console/CatalogHealthNetworksTab.tsx';
import { ControlPanelTab } from './components/console/ControlPanelTab.tsx';
import { CurationDeskTab } from './components/console/CurationDeskTab.tsx';
import { DatabaseExplorerTab } from './components/console/DatabaseExplorerTab.tsx';
import { EanOracleAndStoreIndexPanel } from './components/console/EanOracleAndStoreIndexPanel.tsx';
import { FunnelTaxonomyAnalyticsTab } from './components/console/FunnelTaxonomyAnalyticsTab.tsx';
import { IntegrationsHealthTab } from './components/console/IntegrationsHealthTab.tsx';
import { MarketingPushesTab } from './components/console/MarketingPushesTab.tsx';
import { MasterTaxonomyTab } from './components/console/MasterTaxonomyTab.tsx';
import { OperationsDiagnosticsTab } from './components/console/OperationsDiagnosticsTab.tsx';
import { PredictionAccuracyTab } from './components/console/PredictionAccuracyTab.tsx';
import { PromptRegistryTab } from './components/console/PromptRegistryTab.tsx';
import { RbacGovernanceTab } from './components/console/RbacGovernanceTab.tsx';
import { UserAppMirrorTab } from './components/console/UserAppMirrorTab.tsx';
import type {
  CatalogMasterRow,
  ConsoleTabId,
  GovernanceOverviewData,
  HealthApiResponse,
} from './components/console/types.ts';
import { parseJsonResponseSafe } from './utils/safeApiFetch.ts';

const TOKEN_STORAGE_KEY = 'recompra_admin_api_token';

type PrimaryOperationalTab =
  | 'ops_networks'
  | 'catalog_curation'
  | 'taxonomy_basal'
  | 'users_showcases';

type OpsNetworksSubView = 'networks_amazon' | 'executive_pulse';
type CatalogCurationSubView = 'pending_curation' | 'global_catalog' | 'store_sku_index';
type TaxonomyBasalSubView = 'canonical_tree' | 'aisle_backfill' | 'coverage_basal';
type UsersShowcasesSubView = 'user_mirror' | 'receipts_accuracy' | 'discoveries_campaigns';
type EngineeringDrawerSection = 'prompts' | 'jobs_queue' | 'integrations_explorer' | 'rbac_audit';

const PRIMARY_TABS: ReadonlyArray<{
  id: PrimaryOperationalTab;
  label: string;
  icon: typeof Store;
}> = [
  { id: 'ops_networks', label: 'Operação & Redes', icon: Store },
  { id: 'catalog_curation', label: 'Catálogo & Curadoria', icon: Layers },
  { id: 'taxonomy_basal', label: 'Taxonomia & Basal', icon: FolderTree },
  { id: 'users_showcases', label: 'Usuários & Vitrines', icon: Smartphone },
];

const ENGINEERING_SECTIONS: ReadonlyArray<{
  id: EngineeringDrawerSection;
  label: string;
  icon: typeof Sparkles;
}> = [
  { id: 'prompts', label: 'Prompts de IA', icon: Sparkles },
  { id: 'jobs_queue', label: 'Jobs, Cascata & Fila Zero-Touch', icon: SlidersHorizontal },
  { id: 'integrations_explorer', label: 'Integrações, Quotas & Explorador Firestore', icon: Radio },
  { id: 'rbac_audit', label: 'RBAC & Auditoria', icon: Shield },
];

function readSessionToken(): string {
  try {
    return window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeSessionToken(token: string): void {
  try {
    if (token.trim().length > 0) {
      window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
    } else {
      window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // sessionStorage indisponível no contexto atual
  }
}

const OVERVIEW_TIMEOUT_MS = 15_000;
const HEALTH_TIMEOUT_MS = 8_000;

async function extractHttpErrorDetail(response: Response, fallback: string): Promise<string> {
  const parsed = await parseJsonResponseSafe<Record<string, unknown>>(
    response,
    response.url || '/api/admin/governance/overview',
    fallback,
  );
  if (!parsed.ok) {
    return parsed.errorMessage;
  }
  return `Erro HTTP ${response.status}: ${fallback}`;
}

export default function App() {
  const [activePrimaryTab, setActivePrimaryTab] = useState<PrimaryOperationalTab>('ops_networks');
  const [opsSubView, setOpsSubView] = useState<OpsNetworksSubView>('networks_amazon');
  const [catalogSubView, setCatalogSubView] = useState<CatalogCurationSubView>('pending_curation');
  const [taxonomySubView, setTaxonomySubView] = useState<TaxonomyBasalSubView>('canonical_tree');
  const [usersSubView, setUsersSubView] = useState<UsersShowcasesSubView>('user_mirror');
  const [userMirrorInitialSubView, setUserMirrorInitialSubView] = useState<'metrics' | 'journey'>(
    'metrics',
  );

  const [engineeringOpen, setEngineeringOpen] = useState<boolean>(false);
  const [engineeringSection, setEngineeringSection] = useState<EngineeringDrawerSection>('prompts');
  const [integrationsSubMode, setIntegrationsSubMode] = useState<'apis' | 'sandbox' | 'firestore'>(
    'apis',
  );

  const [apiToken, setApiToken] = useState<string>(() => readSessionToken());
  const [rbacSession, setRbacSession] = useState<AdminRbacSessionInfo | null>(null);
  const [reloadTick, setReloadTick] = useState<number>(0);
  const [authError, setAuthError] = useState<string | null>(null);
  const [showTokenBar, setShowTokenBar] = useState<boolean>(false);

  const [overview, setOverview] = useState<GovernanceOverviewData | null>(null);
  const [health, setHealth] = useState<HealthApiResponse | null>(null);
  const [loadingOverview, setLoadingOverview] = useState<boolean>(true);
  const [loadingHealth, setLoadingHealth] = useState<boolean>(true);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  const [pendingCurationItem, setPendingCurationItem] = useState<CatalogMasterRow | null>(null);
  const [exportingDiagnostics, setExportingDiagnostics] = useState<boolean>(false);
  const forceRefreshRef = useRef<boolean>(false);
  const activeRequestIdRef = useRef<number>(0);

  const sessionRole = rbacSession?.role ?? overview?.session.role ?? 'super_admin';
  const isSuperAdmin = sessionRole === 'super_admin';

  useEffect(() => {
    if (!engineeringOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setEngineeringOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [engineeringOpen]);

  const navigateToTab = useCallback(
    (tab: ConsoleTabId) => {
      switch (tab) {
        case 'control_panel':
          setActivePrimaryTab('ops_networks');
          setOpsSubView('executive_pulse');
          setEngineeringOpen(false);
          break;
        case 'health':
          setActivePrimaryTab('ops_networks');
          setOpsSubView('networks_amazon');
          setEngineeringOpen(false);
          break;
        case 'curation':
          setActivePrimaryTab('catalog_curation');
          setCatalogSubView('pending_curation');
          setEngineeringOpen(false);
          break;
        case 'explorer':
          setActivePrimaryTab('catalog_curation');
          setCatalogSubView('global_catalog');
          setEngineeringOpen(false);
          break;
        case 'taxonomy':
          setActivePrimaryTab('taxonomy_basal');
          setTaxonomySubView('canonical_tree');
          setEngineeringOpen(false);
          break;
        case 'funnel_taxonomy':
          setActivePrimaryTab('taxonomy_basal');
          setTaxonomySubView('coverage_basal');
          setEngineeringOpen(false);
          break;
        case 'user_mirror':
          setActivePrimaryTab('users_showcases');
          setUsersSubView('user_mirror');
          setUserMirrorInitialSubView('metrics');
          setEngineeringOpen(false);
          break;
        case 'prediction_accuracy':
          setActivePrimaryTab('users_showcases');
          setUsersSubView('receipts_accuracy');
          setEngineeringOpen(false);
          break;
        case 'marketing_pushes':
          setActivePrimaryTab('users_showcases');
          setUsersSubView('discoveries_campaigns');
          setEngineeringOpen(false);
          break;
        case 'prompt_registry':
          if (isSuperAdmin) {
            setEngineeringSection('prompts');
            setEngineeringOpen(true);
          }
          break;
        case 'operations':
          if (isSuperAdmin) {
            setEngineeringSection('jobs_queue');
            setEngineeringOpen(true);
          }
          break;
        case 'integrations_health':
          if (isSuperAdmin) {
            setEngineeringSection('integrations_explorer');
            setIntegrationsSubMode('apis');
            setEngineeringOpen(true);
          }
          break;
        case 'bluesoft_sandbox':
          if (isSuperAdmin) {
            setEngineeringSection('integrations_explorer');
            setIntegrationsSubMode('sandbox');
            setEngineeringOpen(true);
          }
          break;
        case 'rbac':
          if (isSuperAdmin) {
            setEngineeringSection('rbac_audit');
            setEngineeringOpen(true);
          }
          break;
      }
    },
    [isSuperAdmin],
  );

  const handleOpenUserJourney = useCallback(() => {
    setActivePrimaryTab('users_showcases');
    setUsersSubView('user_mirror');
    setUserMirrorInitialSubView('journey');
    setEngineeringOpen(false);
  }, []);

  const handleApplyToken = useCallback((nextToken: string) => {
    const trimmed = nextToken.trim();
    writeSessionToken(trimmed);
    setAuthError(null);
    setOverviewError(null);
    setApiToken(trimmed);
    setShowTokenBar(false);
    forceRefreshRef.current = true;
    setReloadTick((n) => n + 1);
  }, []);

  const handleClearToken = useCallback(() => {
    writeSessionToken('');
    setApiToken('');
    setAuthError(null);
    setOverviewError(null);
    setOverview(null);
    forceRefreshRef.current = true;
    setReloadTick((n) => n + 1);
  }, []);

  const handleSessionEstablished = useCallback((session: AdminRbacSessionInfo) => {
    setRbacSession(session);
    setAuthError(null);
    setOverviewError(null);
    setShowTokenBar(false);
    forceRefreshRef.current = true;
    setReloadTick((n) => n + 1);
  }, []);

  const handleSessionLogout = useCallback(async () => {
    try {
      await fetch('/api/admin/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });
    } catch {
      // Ignora falha de rede ao limpar cookie
    }
    writeSessionToken('');
    setApiToken('');
    setRbacSession(null);
    setAuthError(null);
    setOverviewError(null);
    setOverview(null);
    setShowTokenBar(true);
    setEngineeringOpen(false);
    forceRefreshRef.current = true;
    setReloadTick((n) => n + 1);
  }, []);

  const handleAuthFailure = useCallback(async (response: Response) => {
    const msg = await extractHttpErrorDetail(
      response,
      'Sessão RBAC ausente, expirada ou sem permissão super_admin.',
    );
    setAuthError(msg);
    setShowTokenBar(true);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/admin/auth/session', {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ok?: boolean; authenticated?: boolean; session?: AdminRbacSessionInfo } | null) => {
        if (cancelled) return;
        if (data?.ok && data.authenticated && data.session) {
          setRbacSession(data.session);
        } else {
          setRbacSession(null);
        }
      })
      .catch(() => {
        // Silencioso: fallback para estado atual
      });
    return () => {
      cancelled = true;
    };
  }, [reloadTick]);

  useEffect(() => {
    const requestId = activeRequestIdRef.current + 1;
    activeRequestIdRef.current = requestId;

    const overviewController = new AbortController();
    const healthController = new AbortController();
    const overviewTimeout = window.setTimeout(() => overviewController.abort(), OVERVIEW_TIMEOUT_MS);
    const healthTimeout = window.setTimeout(() => healthController.abort(), HEALTH_TIMEOUT_MS);

    const force = forceRefreshRef.current;
    forceRefreshRef.current = false;

    setLoadingOverview(true);
    setLoadingHealth(true);
    setOverviewError(null);

    const headers: Record<string, string> = { Accept: 'application/json' };
    const trimmed = apiToken.trim();
    if (trimmed) headers.Authorization = `Bearer ${trimmed}`;

    const overviewUrl = force
      ? '/api/admin/governance/overview?force=1'
      : '/api/admin/governance/overview';

    const fetchOverviewWithHtmlGuard = async (attempt: number): Promise<void> => {
      const res = await fetch(overviewUrl, {
        credentials: 'same-origin',
        headers,
        signal: overviewController.signal,
      });
      if (activeRequestIdRef.current !== requestId) return;

      if (res.status === 401 || res.status === 403) {
        setOverview(null);
        await handleAuthFailure(res);
        return;
      }

      const parsed = await parseJsonResponseSafe<
        GovernanceOverviewData & { error?: { message?: string } | string }
      >(res, overviewUrl, 'Não foi possível carregar os dados do Console Operacional.');

      if (activeRequestIdRef.current !== requestId) return;

      if (!parsed.ok) {
        if (parsed.isHtmlFallback && attempt === 0) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 900));
          if (activeRequestIdRef.current === requestId && !overviewController.signal.aborted) {
            await fetchOverviewWithHtmlGuard(1);
          }
          return;
        }
        setOverviewError(parsed.errorMessage);
        return;
      }

      const data = parsed.data;
      if (!data.ok) {
        const msg =
          typeof data.error === 'string'
            ? data.error
            : data.error?.message ?? 'Resposta inválida do Console Operacional.';
        setOverviewError(`Erro HTTP ${res.status}: ${msg}`);
        return;
      }

      setAuthError(null);
      setOverviewError(null);
      setOverview(data);
    };

    const overviewPromise = fetchOverviewWithHtmlGuard(0)
      .catch((err: unknown) => {
        if (activeRequestIdRef.current !== requestId) return;
        const isAbort = err instanceof Error && err.name === 'AbortError';
        setOverviewError(
          isAbort
            ? 'Erro HTTP 504 (Timeout): o servidor não respondeu em 15s ao consultar o Firestore.'
            : `Falha de conexão ao consultar o Console Operacional: ${
                err instanceof Error ? err.message : 'erro de rede'
              }`,
        );
      })
      .finally(() => {
        window.clearTimeout(overviewTimeout);
        if (activeRequestIdRef.current === requestId) {
          setLoadingOverview(false);
        }
      });

    const healthPromise = fetch('/api/health?soft=1', {
      headers: { Accept: 'application/json' },
      signal: healthController.signal,
    })
      .then(async (res) => {
        if (activeRequestIdRef.current !== requestId) return;
        const parsed = await parseJsonResponseSafe<HealthApiResponse>(
          res,
          '/api/health?soft=1',
          'Healthcheck indisponível.',
        );
        if (parsed.ok) {
          setHealth(parsed.data);
          return;
        }
        if (!parsed.isHtmlFallback && parsed.data && typeof parsed.data.firestore === 'object') {
          setHealth(parsed.data);
          return;
        }
        setHealth(null);
      })
      .catch(() => {
        if (activeRequestIdRef.current === requestId) {
          setHealth(null);
        }
      })
      .finally(() => {
        window.clearTimeout(healthTimeout);
        if (activeRequestIdRef.current === requestId) {
          setLoadingHealth(false);
        }
      });

    void Promise.all([overviewPromise, healthPromise]);

    return () => {
      window.clearTimeout(overviewTimeout);
      window.clearTimeout(healthTimeout);
      overviewController.abort();
      healthController.abort();
    };
  }, [apiToken, handleAuthFailure, reloadTick]);

  const handleRefreshAll = useCallback(() => {
    forceRefreshRef.current = true;
    setReloadTick((n) => n + 1);
  }, []);

  const handleOpenCurationItem = useCallback((item: CatalogMasterRow) => {
    setPendingCurationItem(item);
    setActivePrimaryTab('catalog_curation');
    setCatalogSubView('pending_curation');
    setEngineeringOpen(false);
  }, []);

  const handleExportDiagnosticsMd = useCallback(async () => {
    if (exportingDiagnostics) return;
    setExportingDiagnostics(true);
    try {
      const headers: Record<string, string> = {
        Accept: 'text/markdown, text/plain, application/json',
      };
      const trimmed = apiToken.trim();
      if (trimmed) headers.Authorization = `Bearer ${trimmed}`;
      const res = await fetch('/api/admin/diagnostics/export-md', {
        method: 'GET',
        credentials: 'same-origin',
        headers,
      });
      if (res.status === 401 || res.status === 403) {
        await handleAuthFailure(res);
        return;
      }
      if (!res.ok) {
        const msg = await extractHttpErrorDetail(
          res,
          'Não foi possível exportar o diagnóstico em Markdown.',
        );
        setOverviewError(msg);
        return;
      }
      const markdownText = await res.text();
      const contentDisposition = res.headers.get('content-disposition') ?? '';
      const filenameMatch = /filename="([^"]+)"/i.exec(contentDisposition);
      const safeFilename =
        filenameMatch?.[1]?.replace(/[^a-zA-Z0-9._-]/g, '') || 'recompra-core-diagnostico.md';

      const blob = new Blob([markdownText], { type: 'text/markdown;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = safeFilename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1_000);
    } catch (err) {
      setOverviewError(
        `Falha ao exportar diagnóstico (.md): ${
          err instanceof Error ? err.message : 'erro de rede'
        }`,
      );
    } finally {
      setExportingDiagnostics(false);
    }
  }, [apiToken, exportingDiagnostics, handleAuthFailure]);

  const sessionEmail = rbacSession?.email ?? overview?.session.email ?? 'LuisCapuano@gmail.com';
  const policyLabel = rbacSession
    ? 'Sessão RBAC'
    : (overview?.session.policy_label ?? 'RBAC Ativo');
  const criticalAnomalies = overview?.anomalies.critical ?? 0;
  const totalAnomalies = overview?.anomalies.total ?? 0;
  const queuePulse = overview?.analytics?.operations_pulse.zero_touch_queue;
  const queueAlertCount =
    (queuePulse?.failed ?? 0) + (queuePulse?.pending ?? 0) + (queuePulse?.processing ?? 0);
  const activeNetworksCount = overview?.networks.length ?? 0;
  const activeTaxonomyNodesCount = overview?.analytics?.taxonomy_125.total_active_nodes ?? 0;
  const firestoreOk = health ? health.firestore.ok : (overview?.kpis.firestore_ok ?? false);

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900">
      {/* Topo Global — 4 Abas Operacionais + Engenharia (super_admin) + Faixa de Pulso Global */}
      <header className="sticky top-0 z-30 border-b border-[#E2E8F0] bg-white">
        <div className="mx-auto max-w-[1440px] px-5">
          {/* Linha 1: Marca + 4 Abas Primárias + [Engenharia] + Sessão */}
          <div className="flex flex-wrap items-center justify-between gap-3 py-2.5">
            <div className="flex items-center gap-4 min-w-0">
              <button
                type="button"
                onClick={() => {
                  setActivePrimaryTab('ops_networks');
                  setOpsSubView('networks_amazon');
                }}
                className="font-display text-sm font-bold tracking-tight text-slate-900 whitespace-nowrap cursor-pointer hover:text-slate-700"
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
                      onClick={() => {
                        setActivePrimaryTab(tab.id);
                        setEngineeringOpen(false);
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                        active
                          ? 'bg-slate-900 text-white'
                          : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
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
                  onClick={() => setEngineeringOpen(true)}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    engineeringOpen
                      ? 'border-slate-900 bg-slate-900 text-white'
                      : 'border-[#E2E8F0] bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Engenharia</span>
                  {queueAlertCount > 0 && (
                    <span className="font-mono text-[11px] text-amber-700 tabular-nums">
                      ({queueAlertCount})
                    </span>
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={() => setShowTokenBar((prev) => !prev)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  authError
                    ? 'border-red-300 bg-red-50 text-red-700'
                    : 'border-[#E2E8F0] bg-slate-50 text-slate-700 hover:bg-slate-100'
                }`}
                title={`${sessionEmail} · ${policyLabel}`}
              >
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">{policyLabel}</span>
              </button>
            </div>
          </div>

          {/* Linha 2: Faixa de Pulso Global compacta em 1 linha (tabular-nums) + Exportar Diagnóstico (.md) */}
          <div className="flex items-center justify-between gap-4 border-t border-slate-100 py-1.5 text-[11px] text-slate-600 tabular-nums overflow-x-auto">
            <div className="flex items-center gap-4 whitespace-nowrap">
              <span
                className={`inline-flex items-center gap-1 font-medium ${
                  firestoreOk ? 'text-emerald-700' : 'text-amber-700'
                }`}
              >
                <Cloud className="h-3 w-3" aria-hidden="true" />
                <span>{firestoreOk ? 'Nuvem ativa' : 'Verificando nuvem'}</span>
              </span>
              <span className="text-slate-300">|</span>
              <span>
                Redes ativas: <strong className="font-mono text-slate-900">{activeNetworksCount}</strong>
              </span>
              <span>
                Índice SKUs:{' '}
                <strong className="font-mono text-slate-900">
                  {(overview?.kpis.cache_4_redes_total ?? 0).toLocaleString('pt-BR')}
                </strong>
              </span>
              <span>
                Catálogo:{' '}
                <strong className="font-mono text-slate-900">
                  {(overview?.kpis.catalog_total ?? 0).toLocaleString('pt-BR')}
                </strong>
              </span>
              <span>
                Taxonomia ativa:{' '}
                <strong className="font-mono text-slate-900">{activeTaxonomyNodesCount}</strong> nós
              </span>
              <span>
                Usuários:{' '}
                <strong className="font-mono text-slate-900">
                  {overview?.kpis.active_users_count ?? 0}
                </strong>
              </span>
              <button
                type="button"
                onClick={() => navigateToTab('curation')}
                className={`inline-flex items-center gap-1 font-medium cursor-pointer ${
                  criticalAnomalies > 0
                    ? 'text-red-700 hover:underline'
                    : totalAnomalies > 0
                      ? 'text-amber-700 hover:underline'
                      : 'text-emerald-700 hover:underline'
                }`}
              >
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                <span>
                  Anomalias: {criticalAnomalies} críticas / {totalAnomalies} totais
                </span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => void handleExportDiagnosticsMd()}
              disabled={exportingDiagnostics}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#E2E8F0] bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 hover:text-slate-900 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {exportingDiagnostics ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : (
                <Download className="h-3 w-3" aria-hidden="true" />
              )}
              <span>Exportar Diagnóstico (.md)</span>
            </button>
          </div>
        </div>
      </header>

      {/* Conteúdo Principal */}
      <main className="mx-auto w-full max-w-[1440px] px-5 py-5 space-y-5">
        {(showTokenBar || authError) && (
          <AdminSessionAuthBar
            rbacSession={rbacSession}
            apiToken={apiToken}
            authError={authError}
            onSessionEstablished={handleSessionEstablished}
            onSessionLogout={handleSessionLogout}
            onApplyToken={handleApplyToken}
            onClearToken={handleClearToken}
          />
        )}

        {overviewError && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800"
          >
            {overviewError}
          </div>
        )}

        {/* ABA 1 — OPERAÇÃO & REDES */}
        {activePrimaryTab === 'ops_networks' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E8F0] pb-3">
              <div className="inline-flex items-center gap-1 rounded-lg bg-slate-200/70 p-1">
                <button
                  type="button"
                  onClick={() => setOpsSubView('networks_amazon')}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                    opsSubView === 'networks_amazon'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Redes Ativas, Pareto & Amazon Recomenda
                </button>
                <button
                  type="button"
                  onClick={() => setOpsSubView('executive_pulse')}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                    opsSubView === 'executive_pulse'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Pulso Executivo & Fluxo Ponta a Ponta
                </button>
              </div>
              <span className="text-xs text-slate-500 tabular-nums">
                {activeNetworksCount} redes integradas · atualização sob demanda ou diária
              </span>
            </div>

            {opsSubView === 'networks_amazon' ? (
              <div className="space-y-5">
                <AmazonRecomendaAdminCard
                  apiToken={apiToken}
                  adminEmail={sessionEmail}
                  isSuperAdmin={isSuperAdmin}
                  onAuthFailure={handleAuthFailure}
                />
                <CatalogHealthNetworksTab
                  overview={overview}
                  loading={loadingOverview}
                  apiToken={apiToken}
                  adminEmail={sessionEmail}
                  onAuthFailure={handleAuthFailure}
                  onRefresh={handleRefreshAll}
                  onOpenCurationItem={handleOpenCurationItem}
                />
              </div>
            ) : (
              <ControlPanelTab
                overview={overview}
                health={health}
                loading={loadingOverview}
                apiToken={apiToken}
                adminEmail={sessionEmail}
                onRefresh={handleRefreshAll}
                onNavigate={navigateToTab}
                onOpenUserJourney={handleOpenUserJourney}
                onOpenCurationItem={handleOpenCurationItem}
                onAuthFailure={handleAuthFailure}
              />
            )}
          </div>
        )}

        {/* ABA 2 — CATÁLOGO & CURADORIA */}
        {activePrimaryTab === 'catalog_curation' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E8F0] pb-3">
              <div className="inline-flex items-center gap-1 rounded-lg bg-slate-200/70 p-1 overflow-x-auto">
                <button
                  type="button"
                  onClick={() => setCatalogSubView('pending_curation')}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    catalogSubView === 'pending_curation'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Pendentes de Curadoria
                  {totalAnomalies > 0 && (
                    <span className="ml-1.5 font-mono text-[11px] text-amber-700 tabular-nums">
                      ({totalAnomalies})
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setCatalogSubView('global_catalog')}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    catalogSubView === 'global_catalog'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Catálogo Global
                </button>
                <button
                  type="button"
                  onClick={() => setCatalogSubView('store_sku_index')}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    catalogSubView === 'store_sku_index'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Índice de SKUs das Lojas
                </button>
              </div>
              <span className="text-xs text-slate-500">
                Enriquecimento unificado de EAN, higienização de nomes/marcas e curadoria soberana
              </span>
            </div>

            {catalogSubView === 'pending_curation' && (
              <CurationDeskTab
                overview={overview}
                apiToken={apiToken}
                initialItem={pendingCurationItem}
                onClearInitialItem={() => setPendingCurationItem(null)}
                onAuthFailure={handleAuthFailure}
                onSaved={handleRefreshAll}
              />
            )}

            {catalogSubView === 'global_catalog' && (
              <DatabaseExplorerTab
                overview={overview}
                health={health}
                loading={loadingOverview}
                overviewError={overviewError}
                authError={authError}
                apiToken={apiToken}
                initialSubTab="catalog_master"
                onAuthFailure={handleAuthFailure}
                onOpenTokenBar={() => setShowTokenBar(true)}
                onRefresh={handleRefreshAll}
                onOpenCurationItem={handleOpenCurationItem}
              />
            )}

            {catalogSubView === 'store_sku_index' && (
              <DatabaseExplorerTab
                overview={overview}
                health={health}
                loading={loadingOverview}
                overviewError={overviewError}
                authError={authError}
                apiToken={apiToken}
                initialSubTab="economizar_cache"
                onAuthFailure={handleAuthFailure}
                onOpenTokenBar={() => setShowTokenBar(true)}
                onRefresh={handleRefreshAll}
                onOpenCurationItem={handleOpenCurationItem}
              />
            )}
          </div>
        )}

        {/* ABA 3 — TAXONOMIA & BASAL */}
        {activePrimaryTab === 'taxonomy_basal' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E8F0] pb-3">
              <div className="inline-flex items-center gap-1 rounded-lg bg-slate-200/70 p-1 overflow-x-auto">
                <button
                  type="button"
                  onClick={() => setTaxonomySubView('canonical_tree')}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    taxonomySubView === 'canonical_tree'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Árvore Canônica & Regras Comerciais
                </button>
                <button
                  type="button"
                  onClick={() => setTaxonomySubView('aisle_backfill')}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    taxonomySubView === 'aisle_backfill'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  De-Para de Gôndolas & Backfill Unificado
                </button>
                <button
                  type="button"
                  onClick={() => setTaxonomySubView('coverage_basal')}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    taxonomySubView === 'coverage_basal'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Cobertura por Nó & Calibração Basal Dia Zero
                </button>
              </div>
              <span className="text-xs text-slate-500 tabular-nums">
                {activeTaxonomyNodesCount} nós ativos · {activeNetworksCount} redes
              </span>
            </div>

            {taxonomySubView === 'canonical_tree' && (
              <MasterTaxonomyTab
                overview={overview}
                loading={loadingOverview}
                apiToken={apiToken}
                onAuthFailure={handleAuthFailure}
                onRefresh={handleRefreshAll}
                onOpenOperations={() => navigateToTab('operations')}
              />
            )}

            {taxonomySubView === 'aisle_backfill' && (
              <EanOracleAndStoreIndexPanel
                apiToken={apiToken}
                adminEmail={sessionEmail}
                isSuperAdmin={isSuperAdmin}
                section="aisle_and_backfill"
                onAuthFailure={handleAuthFailure}
                onCompleted={handleRefreshAll}
              />
            )}

            {taxonomySubView === 'coverage_basal' && (
              <div className="space-y-5">
                <BasalDayZeroCalibrationPanel
                  apiToken={apiToken}
                  adminEmail={sessionEmail}
                  isSuperAdmin={isSuperAdmin}
                  onAuthFailure={handleAuthFailure}
                />
                <FunnelTaxonomyAnalyticsTab
                  overview={overview}
                  loading={loadingOverview}
                  onRefresh={handleRefreshAll}
                  onNavigate={navigateToTab}
                  onOpenCurationItem={handleOpenCurationItem}
                />
              </div>
            )}
          </div>
        )}

        {/* ABA 4 — USUÁRIOS & VITRINES */}
        {activePrimaryTab === 'users_showcases' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E8F0] pb-3">
              <div className="inline-flex items-center gap-1 rounded-lg bg-slate-200/70 p-1 overflow-x-auto">
                <button
                  type="button"
                  onClick={() => setUsersSubView('user_mirror')}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    usersSubView === 'user_mirror'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Espelho do Usuário & Cotação</span>
                </button>
                <button
                  type="button"
                  onClick={() => setUsersSubView('receipts_accuracy')}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    usersSubView === 'receipts_accuracy'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Target className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Notas Fiscais (QR / E-mail) & Acurácia</span>
                </button>
                <button
                  type="button"
                  onClick={() => setUsersSubView('discoveries_campaigns')}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    usersSubView === 'discoveries_campaigns'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Megaphone className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Vitrines de Descobertas & Campanhas</span>
                </button>
              </div>
            </div>

            {usersSubView === 'user_mirror' && (
              <UserAppMirrorTab
                apiToken={apiToken}
                adminEmail={sessionEmail}
                initialSubView={userMirrorInitialSubView}
              />
            )}

            {usersSubView === 'receipts_accuracy' && (
              <PredictionAccuracyTab
                apiToken={apiToken}
                adminEmail={sessionEmail}
                onAuthFailure={handleAuthFailure}
              />
            )}

            {usersSubView === 'discoveries_campaigns' && (
              <MarketingPushesTab
                apiToken={apiToken}
                adminEmail={sessionEmail}
                onAuthFailure={handleAuthFailure}
              />
            )}
          </div>
        )}
      </main>

      {/* GAVETA LATERAL — ENGENHARIA & GOVERNANÇA (restrita a super_admin) */}
      {engineeringOpen && isSuperAdmin && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-label="Engenharia e Governança"
        >
          <div
            className="flex h-full w-full max-w-6xl flex-col bg-[#F8FAFC] shadow-2xl border-l border-[#E2E8F0]"
          >
            {/* Topo da Gaveta */}
            <div className="flex items-center justify-between gap-4 border-b border-[#E2E8F0] bg-white px-5 py-3.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <Wrench className="h-4 w-4 text-slate-800 shrink-0" aria-hidden="true" />
                <div>
                  <h2 className="font-display text-sm font-bold text-slate-900">
                    Engenharia & Governança
                  </h2>
                  <p className="text-[11px] text-slate-500">
                    Acesso restrito super_admin · {sessionEmail}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEngineeringOpen(false)}
                className="inline-flex items-center gap-1 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Fechar</span>
              </button>
            </div>

            {/* Navegação da Gaveta */}
            <div className="flex items-center gap-1.5 border-b border-[#E2E8F0] bg-white px-5 py-2 overflow-x-auto">
              {ENGINEERING_SECTIONS.map((sec) => {
                const Icon = sec.icon;
                const active = engineeringSection === sec.id;
                return (
                  <button
                    key={sec.id}
                    type="button"
                    onClick={() => setEngineeringSection(sec.id)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      active
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{sec.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Corpo da Gaveta */}
            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {engineeringSection === 'prompts' && (
                <PromptRegistryTab
                  apiToken={apiToken}
                  adminEmail={sessionEmail}
                  onAuthFailure={handleAuthFailure}
                />
              )}

              {engineeringSection === 'jobs_queue' && (
                <OperationsDiagnosticsTab
                  overview={overview}
                  health={health}
                  loadingHealth={loadingHealth}
                  apiToken={apiToken}
                  onRefreshAll={handleRefreshAll}
                  onAuthFailure={handleAuthFailure}
                />
              )}

              {engineeringSection === 'integrations_explorer' && (
                <div className="space-y-4">
                  <div className="inline-flex items-center gap-1 rounded-lg bg-slate-200/70 p-1">
                    <button
                      type="button"
                      onClick={() => setIntegrationsSubMode('apis')}
                      className={`rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                        integrationsSubMode === 'apis'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Saúde de APIs & Quotas
                    </button>
                    <button
                      type="button"
                      onClick={() => setIntegrationsSubMode('sandbox')}
                      className={`rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                        integrationsSubMode === 'sandbox'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Sandbox Bluesoft / OFF
                    </button>
                    <button
                      type="button"
                      onClick={() => setIntegrationsSubMode('firestore')}
                      className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                        integrationsSubMode === 'firestore'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      <Database className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Explorador Firestore</span>
                    </button>
                  </div>

                  {integrationsSubMode === 'apis' && (
                    <IntegrationsHealthTab
                      apiToken={apiToken}
                      adminEmail={sessionEmail}
                      onAuthFailure={handleAuthFailure}
                    />
                  )}
                  {integrationsSubMode === 'sandbox' && (
                    <BluesoftSandboxTab
                      apiToken={apiToken}
                      onAuthFailure={handleAuthFailure}
                    />
                  )}
                  {integrationsSubMode === 'firestore' && (
                    <DatabaseExplorerTab
                      overview={overview}
                      health={health}
                      loading={loadingOverview}
                      overviewError={overviewError}
                      authError={authError}
                      apiToken={apiToken}
                      onAuthFailure={handleAuthFailure}
                      onOpenTokenBar={() => setShowTokenBar(true)}
                      onRefresh={handleRefreshAll}
                      onOpenCurationItem={handleOpenCurationItem}
                    />
                  )}
                </div>
              )}

              {engineeringSection === 'rbac_audit' && (
                <RbacGovernanceTab
                  apiToken={apiToken}
                  reloadTick={reloadTick}
                  onAuthFailure={handleAuthFailure}
                  onUsersChanged={handleRefreshAll}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
