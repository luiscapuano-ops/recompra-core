import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bell,
  CheckCircle2,
  Download,
  Eye,
  Filter,
  Loader2,
  Megaphone,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react';
import type {
  AudienceStageKey,
  MarketingAudienceUserRow,
  MarketingCampaignDraftRecord,
  MarketingOverviewPayload,
} from '../../functions/marketingInsightsRoutes.ts';
import type {
  DiscoveryCatalogCategoryStatus,
  DiscoveryCatalogStatusReport,
  DiscoveryInterestId,
} from '../../services/discoveryCatalogService.ts';
import {
  exportRowsToCsv,
  exportRowsToJson,
  exportRowsToXlsxBlob,
} from '../../utils/tableExport.ts';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';
import { RecordDetailDrawer } from './RecordDetailDrawer.tsx';
import { TierMatrixAndEmailsSection } from './TierMatrixAndEmailsSection.tsx';

export interface MarketingPushesTabProps {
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

const STAGE_LABELS: Record<'all' | AudienceStageKey, string> = {
  all: 'Todos os estágios',
  '0_notas': '0 notas (Onboarding)',
  '1_3_notas': '1–3 notas (Ativação)',
  '4_plus_notas': '4+ notas (Recorrente)',
};

export function MarketingPushesTab({
  apiToken,
  adminEmail,
  onAuthFailure,
}: MarketingPushesTabProps) {
  const [data, setData] = useState<MarketingOverviewPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);

  // Filtros de audiência (compartilhados entre tabela e construtor de push)
  const [selectedInterest, setSelectedInterest] = useState<string>('');
  const [stageFilter, setStageFilter] = useState<'all' | AudienceStageKey>('all');
  const [onlyPets, setOnlyPets] = useState<boolean>(false);
  const [onlyChildren, setOnlyChildren] = useState<boolean>(false);
  const [onlyRestrictions, setOnlyRestrictions] = useState<boolean>(false);
  const [onlyLegalConsent, setOnlyLegalConsent] = useState<boolean>(false);
  const [searchTerm, setSearchTerm] = useState<string>('');

  // Rascunho de push/campanha (somente draft, sem disparo externo)
  const [draftTitle, setDraftTitle] = useState<string>('Novidades selecionadas para sua casa');
  const [draftMessage, setDraftMessage] = useState<string>(
    'Separamos ofertas e sugestões alinhadas aos seus interesses desta semana no Recompra.',
  );
  const [draftNotes, setDraftNotes] = useState<string>('');
  const [savingDraft, setSavingDraft] = useState<boolean>(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Inspeção em 1 clique
  const [inspectedRecord, setInspectedRecord] = useState<{
    record: Record<string, unknown>;
    title?: string;
    subtitle?: string;
  } | null>(null);

  // Catálogo Semanal de Descobertas (12 interesses)
  const [discoveryStatus, setDiscoveryStatus] = useState<DiscoveryCatalogStatusReport | null>(null);
  const [discoveryLoading, setDiscoveryLoading] = useState<boolean>(true);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [refreshingDiscoveryAll, setRefreshingDiscoveryAll] = useState<boolean>(false);
  const [confirmForceDiscoveryAll, setConfirmForceDiscoveryAll] = useState<boolean>(false);
  const [refreshingInterestId, setRefreshingInterestId] = useState<DiscoveryInterestId | null>(null);
  const [sectionRefreshToken, setSectionRefreshToken] = useState<number>(0);

  const loadDiscoveryStatus = useCallback(async () => {
    setDiscoveryLoading(true);
    setDiscoveryError(null);
    try {
      const url = '/api/admin/discovery-catalog/status';
      const res = await fetch(url, { headers: buildAuthHeaders(apiToken, adminEmail) });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<
        DiscoveryCatalogStatusReport & { error?: { message?: string } | string }
      >(res, url, 'Não foi possível carregar o status do catálogo semanal de descobertas.');
      if (!parsed.ok) {
        setDiscoveryError(parsed.errorMessage);
        return;
      }
      setDiscoveryStatus(parsed.data);
    } catch (err) {
      setDiscoveryError(
        err instanceof Error ? err.message : 'Erro de rede ao carregar discovery_catalog.',
      );
    } finally {
      setDiscoveryLoading(false);
    }
  }, [apiToken, adminEmail, onAuthFailure]);

  const handleRefreshDiscoveryCatalog = async (
    interestId?: DiscoveryInterestId,
    force = false,
  ) => {
    if (interestId) {
      setRefreshingInterestId(interestId);
    } else {
      setRefreshingDiscoveryAll(true);
      setConfirmForceDiscoveryAll(false);
    }
    setBanner(null);
    setDiscoveryError(null);
    try {
      const url = '/api/admin/discovery-catalog/refresh';
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(interestId ? { interest_id: interestId } : { force }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        refreshed_count?: number;
        failed_count?: number;
        week_key?: string;
        preserved_sponsored_count?: number;
        error?: { message?: string };
      }>(res, url, 'Não foi possível atualizar o catálogo de descobertas.');
      if (!parsed.ok) {
        setBanner({ kind: 'error', message: parsed.errorMessage });
        return;
      }
      if (parsed.data.failed_count && parsed.data.failed_count > 0) {
        setBanner({
          kind: 'error',
          message: `Catálogo atualizado parcialmente: ${parsed.data.refreshed_count ?? 0} categorias atualizadas e ${parsed.data.failed_count} com falha.`,
        });
      } else if (interestId) {
        setBanner({
          kind: 'success',
          message: `Categoria "${interestId}" regenerada com sucesso (${parsed.data.week_key ?? 'semana atual'} · ${parsed.data.preserved_sponsored_count ?? 0} patrocinados preservados).`,
        });
      } else {
        setBanner({
          kind: 'success',
          message: `Catálogo Semanal de Descobertas atualizado com sucesso (${parsed.data.refreshed_count ?? 12} categorias · ${parsed.data.week_key ?? 'semana atual'}).`,
        });
      }
      await loadDiscoveryStatus();
    } catch (err) {
      setBanner({
        kind: 'error',
        message:
          err instanceof Error ? err.message : 'Erro de rede ao regenerar discovery_catalog.',
      });
    } finally {
      setRefreshingDiscoveryAll(false);
      setRefreshingInterestId(null);
    }
  };

  const inspectDiscoveryCategory = (cat: DiscoveryCatalogCategoryStatus) => {
    setInspectedRecord({
      record: (cat.doc ?? {
        interest_id: cat.interest_id,
        label: cat.label,
        exists: false,
        stale: cat.stale,
        message: 'Categoria ainda não gerada em discovery_catalog.',
      }) as unknown as Record<string, unknown>,
      title: `Descobertas — ${cat.label}`,
      subtitle: `discovery_catalog/${cat.interest_id}`,
    });
  };

  const loadOverview = useCallback(
    async (force = false) => {
      setLoading(true);
      setError(null);
      try {
        const url = force ? '/api/admin/marketing/overview?force=1' : '/api/admin/marketing/overview';
        const res = await fetch(url, { headers: buildAuthHeaders(apiToken, adminEmail) });
        if (res.status === 401 || res.status === 403) {
          await onAuthFailure(res);
          return;
        }
        const parsed = await parseJsonResponseSafe<
          MarketingOverviewPayload & { error?: { message?: string } | string }
        >(res, url, 'Não foi possível carregar o painel de MKT & Pushes.');
        if (!parsed.ok) {
          setError(parsed.errorMessage);
          return;
        }
        setData(parsed.data);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Erro de rede ao carregar MKT & Pushes.');
      } finally {
        setLoading(false);
      }
    },
    [apiToken, adminEmail, onAuthFailure],
  );

  useEffect(() => {
    void loadOverview(false);
    void loadDiscoveryStatus();
  }, [loadOverview, loadDiscoveryStatus]);

  const filteredAudience = useMemo<MarketingAudienceUserRow[]>(() => {
    if (!data) return [];
    const needle = searchTerm.trim().toLowerCase();
    return data.audience_users.filter((u) => {
      if (selectedInterest) {
        const hasCanonical = u.selected_interests_canonical.includes(selectedInterest);
        const hasRaw = u.selected_interests_raw.some(
          (r) => r.toLowerCase() === selectedInterest.toLowerCase(),
        );
        if (!hasCanonical && !hasRaw) return false;
      }
      if (stageFilter !== 'all' && u.stage !== stageFilter) return false;
      if (onlyPets && !u.has_pets) return false;
      if (onlyChildren && !u.has_children) return false;
      if (onlyRestrictions && !u.has_restrictions) return false;
      if (onlyLegalConsent && !u.legal_consent_accepted) return false;
      if (needle) {
        const hay = `${u.display_name} ${u.uid} ${u.email ?? ''} ${u.selected_interests_labels.join(' ')}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [
    data,
    selectedInterest,
    stageFilter,
    onlyPets,
    onlyChildren,
    onlyRestrictions,
    onlyLegalConsent,
    searchTerm,
  ]);

  const activeFilterSummary = useMemo(() => {
    const parts: string[] = [];
    if (selectedInterest && data) {
      const cat = data.interest_ranking.find((c) => c.id === selectedInterest);
      parts.push(`Interesse: ${cat?.label ?? selectedInterest}`);
    }
    if (stageFilter !== 'all') parts.push(STAGE_LABELS[stageFilter]);
    if (onlyPets) parts.push('Com pets');
    if (onlyChildren) parts.push('Com crianças/bebês');
    if (onlyRestrictions) parts.push('Com restrições');
    if (onlyLegalConsent) parts.push('Consentimento aceito');
    return parts.length > 0 ? parts.join(' · ') : 'Base completa de usuários';
  }, [
    selectedInterest,
    data,
    stageFilter,
    onlyPets,
    onlyChildren,
    onlyRestrictions,
    onlyLegalConsent,
  ]);

  const handleResetFilters = () => {
    setSelectedInterest('');
    setStageFilter('all');
    setOnlyPets(false);
    setOnlyChildren(false);
    setOnlyRestrictions(false);
    setOnlyLegalConsent(false);
    setSearchTerm('');
  };

  const handleSaveDraft = async () => {
    const title = draftTitle.trim();
    const message = draftMessage.trim();
    if (title.length < 3 || message.length < 5) {
      setBanner({
        kind: 'error',
        message: 'Preencha um título (mín. 3 caracteres) e mensagem (mín. 5 caracteres) para salvar o rascunho.',
      });
      return;
    }
    setSavingDraft(true);
    setBanner(null);
    try {
      const url = '/api/admin/marketing/campaigns';
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title,
          message,
          notes: draftNotes.trim() || undefined,
          filters: {
            interest: selectedInterest || null,
            stage: stageFilter,
            has_pets: onlyPets,
            has_children: onlyChildren,
            has_restrictions: onlyRestrictions,
            only_legal_consent: onlyLegalConsent,
          },
        }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        campaign?: MarketingCampaignDraftRecord;
        error?: { message?: string };
      }>(res, url, 'Erro ao salvar rascunho de campanha.');
      if (!parsed.ok || !parsed.data.ok || !parsed.data.campaign) {
        setBanner({
          kind: 'error',
          message: parsed.ok
            ? (parsed.data.error?.message ?? 'Erro ao salvar rascunho.')
            : parsed.errorMessage,
        });
        return;
      }
      setDraftNotes('');
      setBanner({
        kind: 'success',
        message: `Rascunho "${parsed.data.campaign.title}" salvo em marketing_campaigns (alcance estimado: ${parsed.data.campaign.estimated_reach} usuários · sem disparo externo).`,
      });
      await loadOverview(true);
    } catch (err) {
      setBanner({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Erro de rede ao salvar rascunho.',
      });
    } finally {
      setSavingDraft(false);
    }
  };

  const handleDeleteDraft = async (id: string) => {
    setDeletingId(id);
    setBanner(null);
    try {
      const url = `/api/admin/marketing/campaigns/${encodeURIComponent(id)}`;
      const res = await fetch(url, {
        method: 'DELETE',
        headers: buildAuthHeaders(apiToken, adminEmail),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      setConfirmDeleteId(null);
      setBanner({ kind: 'success', message: 'Rascunho removido com sucesso.' });
      await loadOverview(true);
    } catch (err) {
      setBanner({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Erro ao remover rascunho.',
      });
    } finally {
      setDeletingId(null);
    }
  };

  const applyDraftToBuilder = (draft: MarketingCampaignDraftRecord) => {
    setDraftTitle(draft.title);
    setDraftMessage(draft.message);
    setDraftNotes(draft.notes ?? '');
    setSelectedInterest(draft.filters.interest ?? '');
    setStageFilter(draft.filters.stage);
    setOnlyPets(draft.filters.has_pets);
    setOnlyChildren(draft.filters.has_children);
    setOnlyRestrictions(draft.filters.has_restrictions);
    setOnlyLegalConsent(draft.filters.only_legal_consent);
  };

  const buildExportRows = (): Array<Record<string, unknown>> =>
    filteredAudience.map((u) => ({
      uid: u.uid,
      display_name: u.display_name,
      email: u.email ?? '',
      legal_consent_accepted: u.legal_consent_accepted,
      stage: u.stage_label,
      receipts_count: u.receipts_count,
      selected_interests: u.selected_interests_labels.join(' | '),
      selected_interests_updated_at: u.selected_interests_updated_at ?? '',
      household_label: u.household_label,
      has_pets: u.has_pets,
      has_children: u.has_children,
      has_restrictions: u.has_restrictions,
      dietary_rules: u.dietary_rules.join(' | '),
      metrics_total: u.metrics_total,
      buy_now_count: u.buy_now_count,
      soon_count: u.soon_count,
    }));

  const handleExport = async (format: 'xlsx' | 'csv' | 'json') => {
    const rows = buildExportRows();
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'xlsx') {
      const blob = await exportRowsToXlsxBlob({
        collectionName: 'mkt_audiencia_recompra',
        rows,
      });
      triggerBlobDownload(blob, `recompra_mkt_audiencia_${stamp}.xlsx`);
    } else if (format === 'csv') {
      const csv = exportRowsToCsv({ collectionName: 'mkt_audiencia_recompra', rows });
      triggerBlobDownload(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `recompra_mkt_audiencia_${stamp}.csv`);
    } else {
      const json = exportRowsToJson({ collectionName: 'mkt_audiencia_recompra', rows });
      triggerBlobDownload(new Blob([json], { type: 'application/json;charset=utf-8' }), `recompra_mkt_audiencia_${stamp}.json`);
    }
  };

  const maxInterestCount = useMemo(() => {
    if (!data) return 1;
    return Math.max(1, ...data.interest_ranking.map((r) => r.user_count));
  }, [data]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Megaphone className="h-5 w-5 text-emerald-600" aria-hidden="true" />
            <h1 className="text-lg font-bold tracking-tight text-slate-900">
              MKT & Pushes — Audiências, Interesses & Campanhas
            </h1>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            Ranking das 12 categorias de <span className="font-mono">selectedInterests</span>, segmentação de audiência e simulador de push em modo rascunho.
            {data && (
              <span className="ml-2 text-slate-400">
                Atualizado: {formatDateTimePt(data.generated_at)}
                {data.cached ? ' (cache 45s)' : ''}
              </span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white p-0.5 text-xs">
            <button
              type="button"
              onClick={() => void handleExport('xlsx')}
              disabled={filteredAudience.length === 0}
              className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              .xlsx
            </button>
            <button
              type="button"
              onClick={() => void handleExport('csv')}
              disabled={filteredAudience.length === 0}
              className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              .csv
            </button>
            <button
              type="button"
              onClick={() => void handleExport('json')}
              disabled={filteredAudience.length === 0}
              className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              .json
            </button>
          </div>
          <button
            type="button"
            onClick={() => {
              void loadOverview(true);
              void loadDiscoveryStatus();
              setSectionRefreshToken((prev) => prev + 1);
            }}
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

      {banner && (
        <div
          role="status"
          className={`flex items-center justify-between gap-2 rounded-lg border px-4 py-2.5 text-xs font-medium ${
            banner.kind === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
              : 'border-red-200 bg-red-50 text-red-800'
          }`}
        >
          <div className="flex items-center gap-2">
            {banner.kind === 'success' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />
            ) : (
              <AlertCircle className="h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
            )}
            <span>{banner.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="text-[11px] font-semibold underline cursor-pointer"
          >
            Fechar
          </button>
        </div>
      )}

      {loading && !data ? (
        <div className="flex items-center justify-center rounded-xl border border-slate-200 bg-white py-16 text-sm text-slate-500">
          <Loader2 className="mr-2 h-4 w-4 animate-spin text-emerald-600" aria-hidden="true" />
          Consolidando interesses, perfis da casa e audiências...
        </div>
      ) : data ? (
        <>
          {/* KPI Strip */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Usuários com Interesses
                </span>
                <Users className="h-4 w-4 text-emerald-600" aria-hidden="true" />
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-slate-900 tabular-nums">
                  {data.summary.users_with_interests}
                </span>
                <span className="text-xs text-slate-500 tabular-nums">
                  de {data.summary.total_users} cadastrados
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500">
                Consentimento legal: {data.summary.users_with_legal_consent} · Basal v6: {data.summary.users_with_basal_profile}
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Cobertura selectedInterests
                </span>
                <Sparkles className="h-4 w-4 text-indigo-600" aria-hidden="true" />
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-slate-900 tabular-nums">
                  {data.summary.interests_coverage_pct.toFixed(1)}%
                </span>
                <span className="text-xs text-slate-500">da base ativa</span>
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                <div
                  className="h-full rounded-full bg-indigo-600 transition-all"
                  style={{ width: `${Math.min(100, data.summary.interests_coverage_pct)}%` }}
                />
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Top Interesse
                </span>
                <Megaphone className="h-4 w-4 text-amber-600" aria-hidden="true" />
              </div>
              <div className="mt-2">
                <p className="truncate text-base font-bold text-slate-900">
                  {data.summary.top_interest_label ?? 'Sem seleção ainda'}
                </p>
                <p className="mt-1 text-xs text-slate-500 tabular-nums">
                  {data.summary.top_interest_count}{' '}
                  {data.summary.top_interest_count === 1 ? 'usuário interessado' : 'usuários interessados'}
                </p>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Campanhas em Rascunho
                </span>
                <Bell className="h-4 w-4 text-slate-600" aria-hidden="true" />
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-slate-900 tabular-nums">
                  {data.summary.draft_campaigns_count}
                </span>
                <span className="text-xs text-slate-500">em marketing_campaigns</span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500">
                Modo simulador (zero disparo externo)
              </p>
            </div>
          </div>

          {/* Gráfico 12 Categorias + Construtor/Simulador de Push */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Ranking SVG das 12 Categorias */}
            <section className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-7">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                <div>
                  <h2 className="text-sm font-bold text-slate-900">
                    Ranking das 12 Categorias de Interesses
                  </h2>
                  <p className="text-[11px] text-slate-500">
                    Clique em qualquer categoria para filtrar a audiência e o simulador de push
                  </p>
                </div>
                {selectedInterest && (
                  <button
                    type="button"
                    onClick={() => setSelectedInterest('')}
                    className="rounded-md border border-slate-200 px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
                  >
                    Limpar categoria
                  </button>
                )}
              </div>

              <div className="mt-4">
                <svg
                  viewBox="0 0 640 372"
                  className="w-full h-auto"
                  role="img"
                  aria-label="Gráfico de barras horizontais das 12 categorias de selectedInterests"
                >
                  {data.interest_ranking.map((row, idx) => {
                    const y = idx * 30 + 6;
                    const barTrackW = 330;
                    const barW =
                      row.user_count > 0
                        ? Math.max(8, Math.round((row.user_count / maxInterestCount) * barTrackW))
                        : 0;
                    const isSelected = selectedInterest === row.id;
                    return (
                      <g
                        key={row.id}
                        transform={`translate(0, ${y})`}
                        onClick={() =>
                          setSelectedInterest((prev) => (prev === row.id ? '' : row.id))
                        }
                        className="cursor-pointer"
                      >
                        <rect
                          x={0}
                          y={0}
                          width={640}
                          height={26}
                          rx={5}
                          fill={isSelected ? '#ecfdf5' : 'transparent'}
                        />
                        <text
                          x={8}
                          y={17}
                          fontSize={11.5}
                          fontWeight={isSelected ? 700 : 500}
                          fill={isSelected ? '#065f46' : '#334155'}
                        >
                          {row.label}
                        </text>
                        <rect
                          x={198}
                          y={6}
                          width={barTrackW}
                          height={14}
                          rx={4}
                          fill="#f1f5f9"
                        />
                        {barW > 0 && (
                          <rect
                            x={198}
                            y={6}
                            width={barW}
                            height={14}
                            rx={4}
                            fill={isSelected ? '#059669' : '#4f46e5'}
                          />
                        )}
                        <text
                          x={540}
                          y={17}
                          fontSize={11}
                          fontWeight={600}
                          fill="#0f172a"
                          style={{ fontVariantNumeric: 'tabular-nums' }}
                        >
                          {row.user_count} ({row.pct_of_users.toFixed(1)}%)
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>

              {data.extra_observed_interests.length > 0 && (
                <div className="mt-3 rounded-lg border border-slate-100 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
                  <span className="font-semibold text-slate-700">Outros termos observados:</span>{' '}
                  {data.extra_observed_interests
                    .map((e) => `${e.label} (${e.user_count})`)
                    .join(' · ')}
                </div>
              )}

              {/* Resumo de estágios & perfil da casa */}
              <div className="mt-4 grid grid-cols-3 gap-2 border-t border-slate-100 pt-3 text-center">
                <div className="rounded-lg bg-slate-50 px-2 py-2">
                  <p className="text-[10px] font-semibold uppercase text-slate-500">0 notas</p>
                  <p className="mt-0.5 text-sm font-bold text-slate-900 tabular-nums">
                    {data.summary.stage_counts.zero_receipts}
                  </p>
                </div>
                <div className="rounded-lg bg-slate-50 px-2 py-2">
                  <p className="text-[10px] font-semibold uppercase text-slate-500">1–3 notas</p>
                  <p className="mt-0.5 text-sm font-bold text-slate-900 tabular-nums">
                    {data.summary.stage_counts.one_to_three}
                  </p>
                </div>
                <div className="rounded-lg bg-slate-50 px-2 py-2">
                  <p className="text-[10px] font-semibold uppercase text-slate-500">4+ notas</p>
                  <p className="mt-0.5 text-sm font-bold text-slate-900 tabular-nums">
                    {data.summary.stage_counts.four_plus}
                  </p>
                </div>
              </div>
            </section>

            {/* Simulador & Rascunho de Push */}
            <section className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-5 flex flex-col justify-between gap-4">
              <div className="space-y-3">
                <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                  <div>
                    <h2 className="text-sm font-bold text-slate-900">
                      Simulador de Push & Campanha (Rascunho)
                    </h2>
                    <p className="text-[11px] text-slate-500">
                      Salva em <span className="font-mono">marketing_campaigns</span> sem disparo externo real
                    </p>
                  </div>
                  <span className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-1 text-xs font-bold text-emerald-800 tabular-nums">
                    Alcance: {filteredAudience.length}
                  </span>
                </div>

                {/* Prévia Mobile Notification */}
                <div className="rounded-2xl border border-slate-200 bg-slate-900 p-3.5 text-white shadow-sm">
                  <div className="flex items-center justify-between text-[10px] text-slate-400">
                    <div className="flex items-center gap-1.5">
                      <span className="inline-flex h-4 w-4 items-center justify-center rounded bg-emerald-500 text-[9px] font-bold text-white">
                        R
                      </span>
                      <span className="font-semibold uppercase tracking-wider text-slate-200">
                        Recompra
                      </span>
                    </div>
                    <span>agora</span>
                  </div>
                  <p className="mt-1.5 text-xs font-bold leading-snug text-white">
                    {draftTitle.trim() || 'Título da notificação push'}
                  </p>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-slate-300">
                    {draftMessage.trim() || 'Escreva a mensagem para visualizar como aparece na tela bloqueada do celular.'}
                  </p>
                  <p className="mt-2 border-t border-slate-800 pt-1.5 text-[10px] text-emerald-300 truncate">
                    Público: {activeFilterSummary}
                  </p>
                </div>

                <div>
                  <label
                    htmlFor="mkt-push-title"
                    className="block text-[11px] font-semibold text-slate-700"
                  >
                    Título do Push ({draftTitle.length}/90)
                  </label>
                  <input
                    id="mkt-push-title"
                    type="text"
                    maxLength={90}
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    placeholder="Ex.: Vinhos e queijos selecionados para o fim de semana"
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-1.5 text-xs text-slate-900 focus:border-emerald-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label
                    htmlFor="mkt-push-message"
                    className="block text-[11px] font-semibold text-slate-700"
                  >
                    Mensagem ({draftMessage.length}/240)
                  </label>
                  <textarea
                    id="mkt-push-message"
                    rows={3}
                    maxLength={240}
                    value={draftMessage}
                    onChange={(e) => setDraftMessage(e.target.value)}
                    placeholder="Corpo curto da notificação mobile..."
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-1.5 text-xs text-slate-900 focus:border-emerald-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label
                    htmlFor="mkt-push-notes"
                    className="block text-[11px] font-semibold text-slate-700"
                  >
                    Nota interna (opcional)
                  </label>
                  <input
                    id="mkt-push-notes"
                    type="text"
                    maxLength={400}
                    value={draftNotes}
                    onChange={(e) => setDraftNotes(e.target.value)}
                    placeholder="Objetivo da campanha, janela sugerida ou hipótese de teste..."
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-1.5 text-xs text-slate-900 focus:border-emerald-500 focus:outline-none"
                  />
                </div>

                <button
                  type="button"
                  onClick={() => void handleSaveDraft()}
                  disabled={savingDraft}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  {savingDraft ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Save className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  Salvar Rascunho de Campanha (Draft)
                </button>
              </div>

              {/* Rascunhos Salvos */}
              <div className="border-t border-slate-100 pt-3">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Rascunhos salvos ({data.campaigns.length})
                </p>
                {data.campaigns.length === 0 ? (
                  <p className="mt-1.5 text-xs text-slate-400">
                    Nenhum rascunho salvo ainda em marketing_campaigns.
                  </p>
                ) : (
                  <div className="mt-2 max-h-44 space-y-2 overflow-y-auto pr-1">
                    {data.campaigns.map((camp) => (
                      <div
                        key={camp.id}
                        className="rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate font-semibold text-slate-900">{camp.title}</p>
                            <p className="mt-0.5 line-clamp-1 text-[11px] text-slate-600">
                              {camp.message}
                            </p>
                            <p className="mt-1 text-[10px] text-slate-400 tabular-nums">
                              Alcance: {camp.estimated_reach} · {formatDateTimePt(camp.created_at)}
                            </p>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => applyDraftToBuilder(camp)}
                              className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                            >
                              Carregar
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setInspectedRecord({
                                  record: camp as unknown as Record<string, unknown>,
                                  title: camp.title,
                                  subtitle: `marketing_campaigns/${camp.id}`,
                                })
                              }
                              title="Inspecionar rascunho"
                              className="rounded border border-slate-200 bg-white p-1 text-slate-600 hover:bg-slate-100 cursor-pointer"
                            >
                              <Eye className="h-3 w-3" aria-hidden="true" />
                            </button>
                            {confirmDeleteId === camp.id ? (
                              <button
                                type="button"
                                onClick={() => void handleDeleteDraft(camp.id)}
                                disabled={deletingId === camp.id}
                                className="rounded bg-red-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-red-700 cursor-pointer"
                              >
                                {deletingId === camp.id ? '...' : 'Confirmar'}
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(camp.id)}
                                title="Excluir rascunho"
                                className="rounded border border-slate-200 bg-white p-1 text-slate-500 hover:text-red-600 cursor-pointer"
                              >
                                <Trash2 className="h-3 w-3" aria-hidden="true" />
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </div>

          {/* Segmentação de Audiência & Tabela Exportável */}
          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Filter className="h-4 w-4 text-slate-500" aria-hidden="true" />
                  <h2 className="text-sm font-bold text-slate-900">
                    Segmentação de Audiência ({filteredAudience.length} elegíveis)
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 cursor-pointer"
                >
                  Limpar todos os filtros
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative min-w-[200px] flex-1">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    placeholder="Buscar por nome, e-mail, UID ou interesse..."
                    className="w-full rounded-lg border border-slate-200 py-1.5 pl-8 pr-3 text-xs text-slate-800 focus:border-emerald-500 focus:outline-none"
                  />
                </div>

                <select
                  aria-label="Filtrar por categoria de interesse"
                  value={selectedInterest}
                  onChange={(e) => setSelectedInterest(e.target.value)}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800"
                >
                  <option value="">Todos os interesses</option>
                  {data.interest_ranking.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.label} ({cat.user_count})
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Filtrar por estágio do usuário"
                  value={stageFilter}
                  onChange={(e) => setStageFilter(e.target.value as 'all' | AudienceStageKey)}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800"
                >
                  <option value="all">Todos os estágios</option>
                  <option value="0_notas">0 notas (Onboarding)</option>
                  <option value="1_3_notas">1–3 notas (Ativação)</option>
                  <option value="4_plus_notas">4+ notas (Recorrente)</option>
                </select>

                <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={onlyPets}
                    onChange={(e) => setOnlyPets(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  Pets ({data.summary.household_flags.with_pets})
                </label>

                <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={onlyChildren}
                    onChange={(e) => setOnlyChildren(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  Crianças/Bebês ({data.summary.household_flags.with_children})
                </label>

                <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={onlyRestrictions}
                    onChange={(e) => setOnlyRestrictions(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  Restrições ({data.summary.household_flags.with_restrictions})
                </label>

                <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={onlyLegalConsent}
                    onChange={(e) => setOnlyLegalConsent(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  Consentimento legal
                </label>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">Usuário</th>
                    <th className="px-4 py-2.5">Estágio</th>
                    <th className="px-4 py-2.5">Interesses (selectedInterests)</th>
                    <th className="px-4 py-2.5">Perfil da Casa</th>
                    <th className="px-4 py-2.5 text-right">Previsões</th>
                    <th className="px-4 py-2.5 text-right">Ação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredAudience.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-10 text-center text-xs text-slate-400">
                        Nenhum usuário corresponde aos filtros selecionados.
                      </td>
                    </tr>
                  ) : (
                    filteredAudience.map((user) => (
                      <tr
                        key={user.uid}
                        onClick={() =>
                          setInspectedRecord({
                            record: user.raw,
                            title: user.display_name,
                            subtitle: `users/${user.uid}`,
                          })
                        }
                        className="hover:bg-slate-50/90 cursor-pointer transition-colors"
                      >
                        <td className="px-4 py-2.5">
                          <p className="font-semibold text-slate-900">{user.display_name}</p>
                          <p className="font-mono text-[10px] text-slate-400">{user.uid}</p>
                        </td>
                        <td className="px-4 py-2.5">
                          <span className="font-medium text-slate-800">{user.stage_label}</span>
                          <p className="text-[10px] text-slate-500 tabular-nums">
                            {user.receipts_count} NFs · {user.legal_consent_accepted ? 'Consentimento OK' : 'Sem consentimento'}
                          </p>
                        </td>
                        <td className="px-4 py-2.5 max-w-[280px]">
                          {user.selected_interests_labels.length > 0 ? (
                            <p className="text-slate-700 leading-snug">
                              {user.selected_interests_labels.join(' · ')}
                            </p>
                          ) : (
                            <span className="text-slate-400">Não definido</span>
                          )}
                          {user.selected_interests_updated_at && (
                            <p className="mt-0.5 text-[10px] text-slate-400">
                              Atualizado: {formatDateTimePt(user.selected_interests_updated_at)}
                            </p>
                          )}
                        </td>
                        <td className="px-4 py-2.5">
                          <p className="text-slate-700">{user.household_label}</p>
                          {(user.pets_summary || user.children_summary || user.has_restrictions) && (
                            <p className="mt-0.5 text-[10px] text-slate-500">
                              {[
                                user.pets_summary,
                                user.children_summary,
                                user.has_restrictions
                                  ? `Restrições: ${user.dietary_rules.slice(0, 2).join(', ')}`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </p>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums">
                          <p className="font-semibold text-slate-900">{user.metrics_total} itens</p>
                          <p className="text-[10px] text-slate-500">
                            {user.buy_now_count} agora · {user.soon_count} breve
                          </p>
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setInspectedRecord({
                                record: user.raw,
                                title: user.display_name,
                                subtitle: `users/${user.uid}`,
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
          </section>
        </>
      ) : null}

      {/* Catálogo Semanal de Descobertas (12 Interesses) */}
      <section className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-indigo-600" aria-hidden="true" />
              <h2 className="text-sm font-bold text-slate-900">
                Catálogo Semanal de Descobertas (12 Interesses)
              </h2>
              {discoveryStatus && (
                <span className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[10px] font-semibold text-slate-600">
                  {discoveryStatus.current_week_key}
                </span>
              )}
              {discoveryStatus?.paused && (
                <span className="rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                  Pausado (Retail Media preservado)
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] text-slate-500">
              Pool em <span className="font-mono">discovery_catalog</span> com leitura de campanhas patrocinadas (Retail Media) preservada.
              {discoveryStatus?.summary.last_updated_at && (
                <span className="ml-2 text-slate-400">
                  Última atualização: {formatDateTimePt(discoveryStatus.summary.last_updated_at)}
                </span>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {discoveryStatus && (
              <div className="flex items-center gap-3 rounded-lg border border-slate-100 bg-slate-50 px-3 py-1.5 text-[11px] text-slate-600 tabular-nums">
                <span>
                  <strong className="text-slate-900">
                    {discoveryStatus.summary.populated_categories}/12
                  </strong>{' '}
                  ativas
                </span>
                <span className="text-slate-300">|</span>
                <span>
                  <strong className="text-slate-900">
                    {discoveryStatus.summary.total_organic_items}
                  </strong>{' '}
                  orgânicos
                </span>
                <span className="text-slate-300">|</span>
                <span>
                  <strong className="text-emerald-700">
                    {discoveryStatus.summary.total_active_sponsored_items}
                  </strong>{' '}
                  patrocinados
                </span>
              </div>
            )}

            {discoveryStatus?.paused && !confirmForceDiscoveryAll ? (
              <button
                type="button"
                onClick={() => setConfirmForceDiscoveryAll(true)}
                disabled={refreshingDiscoveryAll || refreshingInterestId !== null}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Forçar Atualização em Lote
              </button>
            ) : discoveryStatus?.paused && confirmForceDiscoveryAll ? (
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleRefreshDiscoveryCatalog(undefined, true)}
                  disabled={refreshingDiscoveryAll || refreshingInterestId !== null}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50 cursor-pointer"
                >
                  {refreshingDiscoveryAll ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {refreshingDiscoveryAll ? 'Atualizando 12 categorias...' : 'Confirmar (force: true)'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmForceDiscoveryAll(false)}
                  disabled={refreshingDiscoveryAll}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
                >
                  Cancelar
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => void handleRefreshDiscoveryCatalog(undefined, false)}
                disabled={refreshingDiscoveryAll || refreshingInterestId !== null}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50 cursor-pointer"
              >
                {refreshingDiscoveryAll ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {refreshingDiscoveryAll ? 'Atualizando 12 categorias...' : 'Atualizar Catálogo Agora'}
              </button>
            )}
          </div>
        </div>

        {discoveryError && (
          <div className="border-b border-red-100 bg-red-50 px-5 py-2.5 text-xs text-red-700">
            {discoveryError}
          </div>
        )}

        {discoveryLoading && !discoveryStatus ? (
          <div className="flex items-center justify-center py-8 text-xs text-slate-500">
            <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin text-indigo-600" aria-hidden="true" />
            Consultando status das 12 categorias em discovery_catalog...
          </div>
        ) : discoveryStatus ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Categoria (interestId)</th>
                  <th className="px-4 py-2.5 text-right">Orgânicos</th>
                  <th className="px-4 py-2.5 text-right">Patrocinados</th>
                  <th className="px-4 py-2.5 text-right">Com Taxonomia</th>
                  <th className="px-4 py-2.5">Atualização / Status</th>
                  <th className="px-4 py-2.5 text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {discoveryStatus.categories.map((cat) => {
                  const isBusy = refreshingInterestId === cat.interest_id || refreshingDiscoveryAll;
                  return (
                    <tr
                      key={cat.interest_id}
                      onClick={() => inspectDiscoveryCategory(cat)}
                      className="hover:bg-slate-50/90 cursor-pointer transition-colors"
                    >
                      <td className="px-4 py-2.5">
                        <p className="font-semibold text-slate-900">{cat.label}</p>
                        <p className="font-mono text-[10px] text-slate-400">{cat.interest_id}</p>
                      </td>
                      <td className="px-4 py-2.5 text-right font-semibold text-slate-900 tabular-nums">
                        {cat.organic_count}
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums">
                        {cat.active_sponsored_count > 0 ? (
                          <span className="font-semibold text-emerald-700">
                            {cat.active_sponsored_count}
                            {cat.expired_sponsored_count > 0
                              ? ` (+${cat.expired_sponsored_count} exp.)`
                              : ''}
                          </span>
                        ) : (
                          <span className="text-slate-400">0</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right text-slate-600 tabular-nums">
                        {cat.mapped_taxonomy_count}/{cat.total_count}
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2">
                          <span
                            className={`inline-block h-2 w-2 rounded-full ${
                              !cat.exists
                                ? 'bg-slate-300'
                                : cat.stale
                                  ? 'bg-amber-500'
                                  : 'bg-emerald-500'
                            }`}
                            aria-hidden="true"
                          />
                          <span className="font-medium text-slate-700">
                            {!cat.exists
                              ? 'Não gerado'
                              : cat.stale
                                ? 'Desatualizado (>7d)'
                                : `Atualizado (${cat.week_key ?? 'OK'})`}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[10px] text-slate-400">
                          {cat.updated_at ? formatDateTimePt(cat.updated_at) : 'Aguardando 1ª geração'}
                        </p>
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleRefreshDiscoveryCatalog(cat.interest_id);
                            }}
                            title={`Regenerar ${cat.label}`}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                          >
                            <RefreshCw
                              className={`h-3 w-3 ${refreshingInterestId === cat.interest_id ? 'animate-spin' : ''}`}
                              aria-hidden="true"
                            />
                            Regenerar
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              inspectDiscoveryCategory(cat);
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                          >
                            <Eye className="h-3 w-3" aria-hidden="true" />
                            Inspecionar
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      <TierMatrixAndEmailsSection
        apiToken={apiToken}
        adminEmail={adminEmail}
        onAuthFailure={onAuthFailure}
        refreshToken={sectionRefreshToken}
      />

      <RecordDetailDrawer
        record={inspectedRecord?.record ?? null}
        title={inspectedRecord?.title}
        subtitle={inspectedRecord?.subtitle}
        onClose={() => setInspectedRecord(null)}
      />
    </div>
  );
}
