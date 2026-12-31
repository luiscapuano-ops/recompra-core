import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Download,
  Eye,
  Lock,
  RefreshCw,
  Search,
  Sparkles,
  Users,
  AlertCircle,
  Award,
  CheckCircle2,
  Loader2,
} from 'lucide-react';
import type {
  AdminUserDirectoryEntry,
  UserAppMirrorPayload,
} from '../../functions/userAppMirrorRoutes.ts';
import {
  exportRowsToCsv,
  exportRowsToJson,
  exportRowsToXlsxBlob,
} from '../../utils/tableExport.ts';
import { HouseholdBasalProfileDetailCard } from './HouseholdBasalProfileSummary.tsx';
import { RecordDetailDrawer } from './RecordDetailDrawer.tsx';
import { UserAppMirrorPreview } from './UserAppMirrorPreview.tsx';
import { UserJourneyTimelinePanel } from './UserJourneyTimelinePanel.tsx';

export type MirrorSubView = 'metrics' | 'compras' | 'feedback_prefs' | 'sessions' | 'journey';

export interface UserAppMirrorTabProps {
  apiToken: string;
  adminEmail: string;
  initialUid?: string | null;
  initialSubView?: MirrorSubView;
}

function buildAuthHeaders(apiToken: string, adminEmail: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (apiToken.trim()) headers.Authorization = `Bearer ${apiToken.trim()}`;
  if (adminEmail.trim()) headers['X-Admin-Email'] = adminEmail.trim();
  return headers;
}

function formatDateTimePt(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  return d.toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatProbabilityPct(prob: number | null | undefined): string {
  if (prob === null || prob === undefined || !Number.isFinite(prob)) return '—';
  const pct = prob > 0 && prob < 1 ? prob * 100 : prob;
  return `${Math.round(Math.max(0, Math.min(100, pct)))}%`;
}

function probabilityBandLabel(
  band: 'high_certainty' | 'worth_checking' | 'low' | null | undefined,
): string {
  if (band === 'high_certainty') return 'Alta certeza';
  if (band === 'worth_checking') return 'Vale conferir';
  if (band === 'low') return 'Baixa';
  return '—';
}

function probabilityBandTone(
  band: 'high_certainty' | 'worth_checking' | 'low' | null | undefined,
): string {
  if (band === 'high_certainty') return 'text-emerald-700';
  if (band === 'worth_checking') return 'text-amber-700';
  return 'text-slate-500';
}

function isFutureIso(iso: string | null | undefined): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > Date.now();
}

function formatCurrencyPt(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  return val.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatInterestLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  // Preserva rótulos já formatados pelo app; humaniza chaves slug/snake_case.
  if (/[A-ZÁÀÂÃÉÊÍÓÔÕÚÇ]/.test(trimmed) || trimmed.includes(' ')) {
    return trimmed;
  }
  return trimmed
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function UserAppMirrorTab({
  apiToken,
  adminEmail,
  initialUid,
  initialSubView,
}: UserAppMirrorTabProps) {
  const [directory, setDirectory] = useState<AdminUserDirectoryEntry[]>([]);
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [selectedUid, setSelectedUid] = useState<string>(initialUid ?? '');
  const [mirrorData, setMirrorData] = useState<UserAppMirrorPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Filtros analíticos
  const [subView, setSubView] = useState<MirrorSubView>(initialSubView ?? 'metrics');
  useEffect(() => {
    if (initialSubView) {
      setSubView(initialSubView);
    }
  }, [initialSubView]);
  const [searchTerm, setSearchTerm] = useState('');
  const [originFilter, setOriginFilter] = useState<'all' | 'real_history' | 'basal_v6'>('all');
  const [urgencyFilter, setUrgencyFilter] = useState<
    'all' | 'buy_now' | 'soon' | 'not_needed' | 'inactive'
  >('all');

  // Controle de nível de perfil do usuário (Automático ou Fixar Nível 1–6) e flag `is_test`
  const [tierSelection, setTierSelection] = useState<string>('auto');
  const [tierSaving, setTierSaving] = useState<boolean>(false);
  const [isTestSaving, setIsTestSaving] = useState<boolean>(false);
  const [tierMessage, setTierMessage] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  // Drawer de inspeção em 1 clique
  const [drawerState, setDrawerState] = useState<{
    record: Record<string, unknown>;
    title: string;
    subtitle?: string;
  } | null>(null);

  const loadDirectory = useCallback(
    async (force = false) => {
      setDirectoryLoading(true);
      try {
        const res = await fetch(
          `/api/admin/users/directory${force ? '?force=1' : ''}`,
          { headers: buildAuthHeaders(apiToken, adminEmail) },
        );
        const body = (await res.json()) as {
          ok?: boolean;
          users?: AdminUserDirectoryEntry[];
          error?: { message?: string };
        };
        if (!res.ok || !body.ok) {
          throw new Error(body.error?.message || `HTTP ${res.status}`);
        }
        const list = body.users ?? [];
        setDirectory(list);
        setSelectedUid((prev) => {
          if (prev && list.some((u) => u.uid === prev)) return prev;
          if (initialUid && list.some((u) => u.uid === initialUid)) return initialUid;
          return list[0]?.uid ?? '';
        });
      } catch (err) {
        setError(
          err instanceof Error ? err.message : 'Falha ao carregar lista de usuários.',
        );
      } finally {
        setDirectoryLoading(false);
      }
    },
    [apiToken, adminEmail, initialUid],
  );

  const loadMirror = useCallback(
    async (uid: string, force = false) => {
      if (!uid) return;
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `/api/admin/users/${encodeURIComponent(uid)}/app-mirror${force ? '?force=1' : ''}`,
          { headers: buildAuthHeaders(apiToken, adminEmail) },
        );
        const body = (await res.json()) as UserAppMirrorPayload & {
          error?: { message?: string };
        };
        if (!res.ok || !body.ok) {
          throw new Error(body.error?.message || `HTTP ${res.status}`);
        }
        setMirrorData(body);
      } catch (err) {
        setMirrorData(null);
        setError(
          err instanceof Error ? err.message : 'Falha ao carregar espelho do usuário.',
        );
      } finally {
        setLoading(false);
      }
    },
    [apiToken, adminEmail],
  );

  useEffect(() => {
    void loadDirectory(false);
  }, [loadDirectory]);

  useEffect(() => {
    if (selectedUid) {
      setTierMessage(null);
      void loadMirror(selectedUid, false);
    }
  }, [selectedUid, loadMirror]);

  useEffect(() => {
    const tp = mirrorData?.user?.tier_profile;
    if (!tp) {
      setTierSelection('auto');
      return;
    }
    setTierSelection(tp.manual_level_override ? String(tp.level) : 'auto');
  }, [mirrorData]);

  const handleSaveUserTier = async () => {
    if (!selectedUid) return;
    setTierSaving(true);
    setTierMessage(null);
    try {
      const isAuto = tierSelection === 'auto';
      const parsedLevel = isAuto ? null : Number.parseInt(tierSelection, 10);
      const res = await fetch(`/api/admin/users/${encodeURIComponent(selectedUid)}/tier`, {
        method: 'POST',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manual_level_override: !isAuto,
          level: isAuto ? null : parsedLevel,
        }),
      });
      const body = (await res.json()) as {
        ok?: boolean;
        tier_profile?: { level: number; level_name: string; manual_level_override: boolean };
        error?: { message?: string };
      };
      if (!res.ok || !body.ok || !body.tier_profile) {
        throw new Error(body.error?.message || `HTTP ${res.status}`);
      }
      setTierMessage({
        kind: 'success',
        text: body.tier_profile.manual_level_override
          ? `Nível ${body.tier_profile.level} (${body.tier_profile.level_name}) fixado manualmente.`
          : `Nível restaurado para cálculo automático (Nível ${body.tier_profile.level} — ${body.tier_profile.level_name}).`,
      });
      await Promise.all([loadMirror(selectedUid, true), loadDirectory(true)]);
    } catch (err) {
      setTierMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Falha ao atualizar nível do usuário.',
      });
    } finally {
      setTierSaving(false);
    }
  };

  const handleToggleTestAccount = async (nextIsTest: boolean) => {
    if (!selectedUid) return;
    setIsTestSaving(true);
    setTierMessage(null);
    try {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(selectedUid)}/flags`, {
        method: 'PATCH',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ is_test: nextIsTest }),
      });
      const body = (await res.json()) as {
        ok?: boolean;
        is_test?: boolean;
        error?: { message?: string };
      };
      if (!res.ok || !body.ok) {
        throw new Error(body.error?.message || `HTTP ${res.status}`);
      }
      setTierMessage({
        kind: 'success',
        text: nextIsTest
          ? 'Usuário marcado como Conta de teste (oculto por padrão no relatório de acurácia).'
          : 'Marcação de Conta de teste removida (usuário volta a compor métricas de acurácia).',
      });
      await Promise.all([loadMirror(selectedUid, true), loadDirectory(true)]);
    } catch (err) {
      setTierMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Falha ao atualizar flag de conta de teste.',
      });
    } finally {
      setIsTestSaving(false);
    }
  };

  const filteredMetrics = useMemo(() => {
    if (!mirrorData) return [];
    const needle = searchTerm.trim().toLowerCase();
    return mirrorData.metrics.filter((m) => {
      if (originFilter !== 'all' && m.prediction_origin !== originFilter) return false;
      if (urgencyFilter !== 'all' && m.urgency_status !== urgencyFilter) return false;
      if (!needle) return true;
      return (
        m.display_name.toLowerCase().includes(needle) ||
        m.product_type_key.toLowerCase().includes(needle) ||
        m.onde_guardamos_efetivo.toLowerCase().includes(needle) ||
        m.categoria_macro.toLowerCase().includes(needle)
      );
    });
  }, [mirrorData, searchTerm, originFilter, urgencyFilter]);

  const exportMetricsRows = useMemo(() => {
    return filteredMetrics.map((m) => ({
      product_type_key: m.product_type_key,
      display_name: m.display_name,
      onde_guardamos_efetivo: m.onde_guardamos_efetivo,
      categoria_macro: m.categoria_macro,
      prediction_origin: m.prediction_origin,
      urgency_status: m.urgency_status,
      repurchase_probability_pct:
        m.repurchase_probability !== null
          ? Math.round(
              Math.max(
                0,
                Math.min(
                  100,
                  m.repurchase_probability > 0 && m.repurchase_probability < 1
                    ? m.repurchase_probability * 100
                    : m.repurchase_probability,
                ),
              ),
            )
          : null,
      probability_band: m.probability_band,
      house_trip_horizon_days:
        m.house_trip_horizon_days ?? mirrorData?.counts.house_trip_horizon_days ?? null,
      ciclo_medio_dias: m.ciclo_medio_dias,
      days_until_next: m.days_until_next,
      agora_nao_consecutive_votes: m.agora_nao_consecutive_votes,
      snoozed_until: m.snoozed_until,
      total_purchases: m.total_purchases,
      manual_feedback: m.manual_feedback,
      preference_excluded: m.preference_excluded,
      preference_custom_cycle_days: m.preference_custom_cycle_days,
      recalculated_at: m.recalculated_at,
    }));
  }, [filteredMetrics, mirrorData]);

  const handleExport = async (format: 'xlsx' | 'csv' | 'json') => {
    if (!mirrorData || exportMetricsRows.length === 0) return;
    const baseName = `espelho_previsoes_${mirrorData.user.uid.slice(0, 12)}`;
    const triggerDownload = (blob: Blob, fileName: string) => {
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    if (format === 'xlsx') {
      const blob = await exportRowsToXlsxBlob({
        collectionName: 'metricas_previsoes',
        rows: exportMetricsRows,
      });
      triggerDownload(blob, `${baseName}.xlsx`);
    } else if (format === 'csv') {
      const csv = exportRowsToCsv({
        collectionName: 'metricas_previsoes',
        rows: exportMetricsRows,
      });
      triggerDownload(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${baseName}.csv`);
    } else {
      const json = exportRowsToJson({
        collectionName: 'metricas_previsoes',
        rows: exportMetricsRows,
      });
      triggerDownload(
        new Blob([json], { type: 'application/json;charset=utf-8' }),
        `${baseName}.json`,
      );
    }
  };

  return (
    <div className="space-y-4">
      {/* Cabeçalho + Seletor de Usuário + Banner Somente Leitura */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900">
              <Users className="h-4 w-4 text-emerald-600" />
              Usuários &amp; Simulador do App
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Audite o Diagnóstico Basal v6, previsões ativas, feedback e visualize exatamente como o
              usuário enxerga o aplicativo móvel.
            </p>
          </div>
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-800">
            <Lock className="h-3.5 w-3.5" />
            Modo Espelho · Somente Leitura
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 pt-3">
          <div className="flex-1 min-w-[260px]">
            <label className="block text-[11px] font-medium text-slate-500">
              Usuário selecionado ({directory.length} cadastrados)
            </label>
            <select
              value={selectedUid}
              onChange={(e) => setSelectedUid(e.target.value)}
              disabled={directoryLoading}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-emerald-600 focus:outline-none"
            >
              {directory.length === 0 && <option value="">Carregando usuários...</option>}
              {directory.map((u) => (
                <option key={u.uid} value={u.uid}>
                  {u.is_test ? '[Teste] ' : ''}
                  {u.tier_profile ? `[N${u.tier_profile.level}] ` : ''}
                  {u.display_name}
                  {u.email && u.email !== u.display_name ? ` (${u.email})` : ''} — {u.uid.slice(0, 12)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-end gap-2 pt-4">
            <button
              type="button"
              onClick={() => selectedUid && void loadMirror(selectedUid, true)}
              disabled={loading || !selectedUid}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Atualizar (sem cache)
            </button>
          </div>
        </div>

        {mirrorData && (
          <div className="space-y-2.5 border-t border-slate-100 pt-2.5">
            {/* Faixa de Nível de Perfil + Promoção Manual + Atividade 30d */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200/80 bg-slate-50/70 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2.5 text-xs">
                <span className="inline-flex items-center gap-1.5 rounded-md border border-indigo-200 bg-indigo-50 px-2.5 py-1 font-semibold text-indigo-800">
                  <Award className="h-3.5 w-3.5" aria-hidden="true" />
                  Nível {mirrorData.user.tier_profile.level} ·{' '}
                  {mirrorData.user.tier_profile.level_name}
                  {mirrorData.user.tier_profile.manual_level_override ? (
                    <span className="ml-1 rounded bg-indigo-600 px-1 py-0.5 text-[10px] font-semibold text-white">
                      Manual
                    </span>
                  ) : (
                    <span className="ml-1 text-[10px] font-normal text-indigo-600">Auto</span>
                  )}
                </span>
                <span className="text-[11px] text-slate-600 tabular-nums">
                  NFs últimos 30d:{' '}
                  <strong className="text-slate-900">
                    {mirrorData.user.tier_profile.nf_count_last_30d}
                  </strong>
                  <span className="ml-1.5 text-slate-400">
                    (
                    {mirrorData.user.tier_profile.monthly_activity_status === 'active_free'
                      ? 'ativo'
                      : mirrorData.user.tier_profile.monthly_activity_status === 'grace'
                        ? 'carência'
                        : 'sem NF 30d'}
                    )
                  </span>
                </span>
              </div>

              <div className="flex flex-col items-end gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Selecionar nível do usuário"
                    value={tierSelection}
                    onChange={(e) => setTierSelection(e.target.value)}
                    disabled={tierSaving}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-800 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="auto">
                      Automático (Nível {mirrorData.user.auto_computed_level})
                    </option>
                    <option value="1">Fixar Nível 1 — Explorador</option>
                    <option value="2">Fixar Nível 2 — Casa Configurada</option>
                    <option value="3">Fixar Nível 3 — 1ª Cotação</option>
                    <option value="4">Fixar Nível 4 — Casa Ativa</option>
                    <option value="5">Fixar Nível 5 — Casa Inteligente</option>
                    <option value="6">Fixar Nível 6 — Premium</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => void handleSaveUserTier()}
                    disabled={tierSaving}
                    className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50 cursor-pointer"
                  >
                    {tierSaving ? (
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    ) : (
                      <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                    )}
                    Aplicar nível
                  </button>
                </div>

                <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={mirrorData.user.is_test === true}
                    disabled={isTestSaving}
                    onChange={(e) => void handleToggleTestAccount(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-slate-300 text-slate-900 focus:ring-slate-500 cursor-pointer disabled:opacity-50"
                  />
                  <span className="font-medium">Conta de teste</span>
                  {mirrorData.user.is_test && (
                    <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                      Oculta na acurácia
                    </span>
                  )}
                </label>
              </div>
            </div>

            {tierMessage && (
              <div
                className={`rounded-md px-3 py-1.5 text-[11px] font-medium ${
                  tierMessage.kind === 'success'
                    ? 'border border-emerald-200 bg-emerald-50 text-emerald-800'
                    : 'border border-rose-200 bg-rose-50 text-rose-800'
                }`}
              >
                {tierMessage.text}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[11px] text-slate-600 tabular-nums">
              <span>
                <strong className="text-slate-800">UID:</strong>{' '}
                <span className="font-mono">{mirrorData.user.uid}</span>
              </span>
              <span>
                <strong className="text-slate-800">Consentimento LGPD:</strong>{' '}
                {mirrorData.user.legal_consent_accepted ? 'Aceito' : 'Pendente'}
              </span>
              <span>
                <strong className="text-slate-800">Previsões:</strong>{' '}
                {mirrorData.counts.metrics_total} ({mirrorData.counts.metrics_real_history} real ·{' '}
                {mirrorData.counts.metrics_basal_v6} basal)
              </span>
              <span>
                <strong className="text-slate-800">Horizonte da Casa (H):</strong>{' '}
                {mirrorData.counts.house_trip_horizon_days !== null
                  ? `${mirrorData.counts.house_trip_horizon_days}d`
                  : '—'}
              </span>
              <span>
                <strong className="text-slate-800">NFs:</strong> {mirrorData.counts.compras_total} ·{' '}
                <strong className="text-slate-800">Feedbacks:</strong>{' '}
                {mirrorData.counts.feedback_total} ·{' '}
                <strong className="text-slate-800">Preferências:</strong>{' '}
                {mirrorData.counts.item_preferences_total}
              </span>
              <span className="text-slate-400">
                Snapshot {mirrorData.cached ? 'em cache (45s)' : 'ao vivo'} ·{' '}
                {formatDateTimePt(mirrorData.generated_at)} BRT
              </span>
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading && !mirrorData && (
        <div className="rounded-xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-500">
          Carregando snapshot read-only do usuário...
        </div>
      )}

      {mirrorData && (
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-12 items-start">
          {/* Coluna Esquerda (~60%): Diagnóstico Basal v6 + Tabelas Auditáveis */}
          <div className="space-y-4 xl:col-span-7">
            {/* Diagnóstico Basal v6 + Régua 0–3 */}
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
              {mirrorData.household_profile.summary ? (
                <HouseholdBasalProfileDetailCard
                  summary={{
                    ...mirrorData.household_profile.summary,
                    ruler_ratings: mirrorData.household_profile.summary.ruler_ratings as unknown as Record<
                      string,
                      number | null
                    >,
                  }}
                />
              ) : (
                <div className="px-5 py-4 text-xs text-slate-500">
                  Este usuário ainda não concluiu o Diagnóstico Basal v6 (`household_profile/current`
                  ausente).
                </div>
              )}
              {/* Meus Interesses (somente leitura · isolado do Basal v6 e de metricas_previsoes) */}
              <div className="border-t border-slate-100 bg-slate-50/50 px-5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    <Sparkles className="h-3.5 w-3.5 text-amber-600" aria-hidden="true" />
                    Meus Interesses ({mirrorData.user.selectedInterests?.length ?? 0})
                  </span>
                  <span className="text-[11px] text-slate-400 tabular-nums">
                    {mirrorData.user.selectedInterestsUpdatedAt
                      ? `Atualizado em ${formatDateTimePt(mirrorData.user.selectedInterestsUpdatedAt)}`
                      : 'Somente leitura · MKT & Descobertas'}
                  </span>
                </div>
                {mirrorData.user.selectedInterests && mirrorData.user.selectedInterests.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {mirrorData.user.selectedInterests.map((interest) => (
                      <span
                        key={interest}
                        title={interest}
                        className="inline-flex items-center rounded-md border border-amber-200/80 bg-amber-50/70 px-2 py-0.5 text-[11px] font-medium text-amber-900"
                      >
                        {formatInterestLabel(interest)}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="mt-1.5 text-xs text-slate-400">
                    Nenhum interesse selecionado pelo usuário ainda.
                  </p>
                )}
              </div>

              {mirrorData.household_profile.raw && (
                <div className="flex items-center justify-end border-t border-slate-100 bg-white px-5 py-2.5">
                  <button
                    type="button"
                    onClick={() =>
                      setDrawerState({
                        record: mirrorData.household_profile.raw!,
                        title: `household_profile/current · ${mirrorData.user.display_name}`,
                        subtitle: mirrorData.user.uid,
                      })
                    }
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 hover:underline"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    Inspecionar documento completo do Perfil da Casa
                  </button>
                </div>
              )}
            </div>

            {/* Navegação das tabelas analíticas */}
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      ['metrics', `Previsões (${mirrorData.counts.metrics_total})`],
                      ['journey', 'Jornada & Sessões'],
                      ['compras', `Notas Fiscais (${mirrorData.counts.compras_total})`],
                      [
                        'feedback_prefs',
                        `Feedback & Prefs (${mirrorData.counts.feedback_total + mirrorData.counts.item_preferences_total})`,
                      ],
                      ['sessions', `Cotações (${mirrorData.counts.shopping_sessions_total})`],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setSubView(id)}
                      className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                        subView === id
                          ? 'bg-slate-900 text-white'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {subView === 'metrics' && (
                  <div className="flex items-center gap-1.5">
                    {(['xlsx', 'csv', 'json'] as const).map((fmt) => (
                      <button
                        key={fmt}
                        type="button"
                        onClick={() => handleExport(fmt)}
                        disabled={exportMetricsRows.length === 0}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                      >
                        <Download className="h-3 w-3" />.{fmt}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {subView === 'metrics' && (
                <>
                  <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 bg-slate-50/70 px-4 py-2.5">
                    <div className="relative flex-1 min-w-[180px]">
                      <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                      <input
                        type="text"
                        value={searchTerm}
                        onChange={(e) => setSearchTerm(e.target.value)}
                        placeholder="Filtrar produto, chave ou cômodo..."
                        className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                      />
                    </div>
                    <select
                      value={originFilter}
                      onChange={(e) =>
                        setOriginFilter(e.target.value as 'all' | 'real_history' | 'basal_v6')
                      }
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700"
                    >
                      <option value="all">Todas origens</option>
                      <option value="real_history">Histórico real</option>
                      <option value="basal_v6">Basal v6</option>
                    </select>
                    <select
                      value={urgencyFilter}
                      onChange={(e) =>
                        setUrgencyFilter(
                          e.target.value as 'all' | 'buy_now' | 'soon' | 'not_needed' | 'inactive',
                        )
                      }
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700"
                    >
                      <option value="all">Todas urgências</option>
                      <option value="buy_now">Repor agora (buy_now)</option>
                      <option value="soon">Acabando (soon)</option>
                      <option value="not_needed">Em dia (not_needed)</option>
                      <option value="inactive">Inativo (inactive)</option>
                    </select>
                  </div>

                  <div className="max-h-[460px] overflow-auto">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                        <tr className="border-b border-slate-200">
                          <th className="px-3.5 py-2.5 font-semibold">Produto / Cômodo</th>
                          <th className="px-3 py-2.5 font-semibold">Origem</th>
                          <th className="px-3 py-2.5 font-semibold">Urgência</th>
                          <th className="px-3 py-2.5 font-semibold text-right">Prob. (H) / Faixa</th>
                          <th className="px-3 py-2.5 font-semibold text-right">Ciclo / Rest.</th>
                          <th className="px-3 py-2.5 font-semibold">Feedback / Escada / Soneca</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {filteredMetrics.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                              Nenhuma previsão encontrada para os filtros aplicados.
                            </td>
                          </tr>
                        ) : (
                          filteredMetrics.map((m) => (
                            <tr
                              key={m.id}
                              onClick={() =>
                                setDrawerState({
                                  record: m.raw,
                                  title: m.display_name,
                                  subtitle: `${m.product_type_key} · ${m.onde_guardamos_efetivo}`,
                                })
                              }
                              className="cursor-pointer hover:bg-emerald-50/40"
                            >
                              <td className="px-3.5 py-2.5">
                                <div className="font-medium text-slate-900">{m.display_name}</div>
                                <div className="text-[11px] text-slate-500">
                                  {m.onde_guardamos_efetivo} ·{' '}
                                  <span className="font-mono text-[10px]">{m.product_type_key}</span>
                                </div>
                              </td>
                              <td className="px-3 py-2.5 whitespace-nowrap">
                                <span
                                  className={`text-[11px] font-medium ${
                                    m.prediction_origin === 'real_history'
                                      ? 'text-slate-900'
                                      : 'text-indigo-700'
                                  }`}
                                >
                                  {m.prediction_origin === 'real_history'
                                    ? `Real (${m.total_purchases}x)`
                                    : 'Basal v6'}
                                </span>
                              </td>
                              <td className="px-3 py-2.5 whitespace-nowrap">
                                <span
                                  className={`font-semibold ${
                                    m.urgency_status === 'buy_now'
                                      ? 'text-rose-700'
                                      : m.urgency_status === 'soon'
                                        ? 'text-amber-700'
                                        : m.urgency_status === 'inactive'
                                          ? 'text-slate-400'
                                          : 'text-emerald-700'
                                  }`}
                                >
                                  {m.urgency_status}
                                </span>
                              </td>
                              <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                                <div className="font-mono font-semibold text-slate-900">
                                  {formatProbabilityPct(m.repurchase_probability)}
                                </div>
                                <div
                                  title={m.probability_band ?? undefined}
                                  className={`text-[10px] font-medium ${probabilityBandTone(m.probability_band)}`}
                                >
                                  {probabilityBandLabel(m.probability_band)}
                                </div>
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                                {m.ciclo_medio_dias ? `${m.ciclo_medio_dias}d` : '—'} /{' '}
                                {m.days_until_next !== null ? `${m.days_until_next}d` : '—'}
                              </td>
                              <td className="px-3 py-2.5 text-[11px] text-slate-600">
                                <div className="space-y-0.5">
                                  <div>
                                    {m.manual_feedback ||
                                      (m.preference_excluded
                                        ? 'Excluído da casa'
                                        : m.preference_custom_cycle_days
                                          ? `Ciclo ${m.preference_custom_cycle_days}d`
                                          : m.preference_is_spot
                                            ? 'Esporádico'
                                            : '—')}
                                  </div>
                                  {m.agora_nao_consecutive_votes > 0 && (
                                    <div
                                      className={`font-mono text-[10px] font-semibold tabular-nums ${
                                        m.agora_nao_consecutive_votes >= 3
                                          ? 'text-rose-700'
                                          : 'text-amber-700'
                                      }`}
                                    >
                                      Escada agora_nao: {m.agora_nao_consecutive_votes}/3
                                    </div>
                                  )}
                                  {m.snoozed_until && (
                                    <div
                                      className={`font-mono text-[10px] tabular-nums ${
                                        isFutureIso(m.snoozed_until)
                                          ? 'font-medium text-indigo-700'
                                          : 'text-slate-400'
                                      }`}
                                    >
                                      {isFutureIso(m.snoozed_until)
                                        ? 'Soneca até '
                                        : 'Soneca expirou '}
                                      {formatDateTimePt(m.snoozed_until)} BRT
                                    </div>
                                  )}
                                </div>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              {subView === 'compras' && (
                <div className="max-h-[480px] overflow-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                      <tr className="border-b border-slate-200">
                        <th className="px-3.5 py-2.5 font-semibold">Estabelecimento</th>
                        <th className="px-3 py-2.5 font-semibold">Data</th>
                        <th className="px-3 py-2.5 font-semibold">Origem / SEFAZ</th>
                        <th className="px-3 py-2.5 font-semibold text-right">Itens</th>
                        <th className="px-3 py-2.5 font-semibold text-right">Valor</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {mirrorData.recent_compras.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                            Nenhuma nota fiscal encontrada.
                          </td>
                        </tr>
                      ) : (
                        [...mirrorData.recent_compras]
                          .sort((a, b) => {
                            const parseMs = (iso?: string | null) => {
                              if (!iso) return 0;
                              const ms = Date.parse(iso);
                              return Number.isFinite(ms) ? ms : 0;
                            };
                            const aRec = a as typeof a & { created_at?: string | null };
                            const bRec = b as typeof b & { created_at?: string | null };
                            const aKey = Math.max(parseMs(aRec.created_at), parseMs(a.data_emissao));
                            const bKey = Math.max(parseMs(bRec.created_at), parseMs(b.data_emissao));
                            if (bKey !== aKey) return bKey - aKey;
                            return parseMs(b.data_emissao) - parseMs(a.data_emissao);
                          })
                          .map((nf) => (
                          <tr
                            key={nf.id}
                            onClick={() =>
                              setDrawerState({
                                record: nf.raw,
                                title: nf.estabelecimento,
                                subtitle: nf.id,
                              })
                            }
                            className="cursor-pointer hover:bg-emerald-50/40"
                          >
                            <td className="px-3.5 py-2.5">
                              <div className="font-medium text-slate-900">{nf.estabelecimento}</div>
                              <div className="font-mono text-[10px] text-slate-500">{nf.id}</div>
                            </td>
                            <td className="px-3.5 py-2.5 whitespace-nowrap tabular-nums">
                              {formatDateTimePt(nf.data_emissao)}
                            </td>
                            <td className="px-3 py-2.5 text-[11px]">
                              {nf.source}
                              {nf.sefaz_fiscal_source ? ` · ${nf.sefaz_fiscal_source}` : ''}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                              {nf.total_itens}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                              {formatCurrencyPt(nf.valor_total)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              )}

              {subView === 'feedback_prefs' && (
                <div className="grid grid-cols-1 divide-y divide-slate-200 md:grid-cols-2 md:divide-x md:divide-y-0">
                  <div className="max-h-[460px] overflow-auto p-3.5">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h4 className="text-xs font-semibold text-slate-900">
                        Feedbacks ({mirrorData.recent_feedback.length})
                      </h4>
                      <span className="text-[10px] text-slate-400">Mais recente → mais antigo (BRT)</span>
                    </div>
                    {mirrorData.recent_feedback.length === 0 ? (
                      <p className="text-xs text-slate-500">Sem feedbacks registrados.</p>
                    ) : (
                      <div className="divide-y divide-slate-100">
                        {[...mirrorData.recent_feedback]
                          .sort((a, b) => {
                            const msA = a.updated_at ? Date.parse(a.updated_at) : 0;
                            const msB = b.updated_at ? Date.parse(b.updated_at) : 0;
                            const safeA = Number.isFinite(msA) ? msA : 0;
                            const safeB = Number.isFinite(msB) ? msB : 0;
                            if (safeB !== safeA) return safeB - safeA;
                            return b.id.localeCompare(a.id);
                          })
                          .map((fb) => (
                            <button
                              key={fb.id}
                              type="button"
                              onClick={() =>
                                setDrawerState({
                                  record: fb.raw,
                                  title: fb.product_type_key,
                                  subtitle: `Feedback · ${fb.action} · ${formatDateTimePt(fb.updated_at)} BRT`,
                                })
                              }
                              className="flex w-full items-center justify-between gap-2 py-2 text-left text-xs hover:bg-slate-50"
                            >
                              <div className="min-w-0">
                                <div className="truncate font-mono text-[11px] text-slate-800">
                                  {fb.product_type_key}
                                </div>
                                <div className="font-mono text-[10px] text-slate-400 tabular-nums">
                                  {formatDateTimePt(fb.updated_at)} BRT
                                </div>
                              </div>
                              <span className="shrink-0 font-semibold text-indigo-700">
                                {fb.action}
                              </span>
                            </button>
                          ))}
                      </div>
                    )}
                  </div>
                  <div className="max-h-[460px] overflow-auto p-3.5">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h4 className="text-xs font-semibold text-slate-900">
                        Preferências ({mirrorData.item_preferences.length})
                      </h4>
                      <span className="text-[10px] text-slate-400">Deduplicadas por chave canônica</span>
                    </div>
                    {mirrorData.item_preferences.length === 0 ? (
                      <p className="text-xs text-slate-500">Sem preferências customizadas.</p>
                    ) : (
                      <div className="divide-y divide-slate-100">
                        {mirrorData.item_preferences.map((pref) => (
                          <button
                            key={pref.id}
                            type="button"
                            onClick={() =>
                              setDrawerState({
                                record: pref.raw,
                                title: pref.product_type_key,
                                subtitle: `item_preferences · ${formatDateTimePt(pref.updated_at)} BRT`,
                              })
                            }
                            className="flex w-full items-center justify-between gap-2 py-2 text-left text-xs hover:bg-slate-50"
                          >
                            <div className="min-w-0">
                              <div className="truncate font-mono text-[11px] text-slate-800">
                                {pref.product_type_key}
                              </div>
                              <div className="font-mono text-[10px] text-slate-400 tabular-nums">
                                {formatDateTimePt(pref.updated_at)} BRT
                              </div>
                            </div>
                            <span
                              className={`shrink-0 text-[11px] font-medium ${
                                pref.excluded_from_house ? 'text-rose-700' : 'text-slate-600'
                              }`}
                            >
                              {pref.excluded_from_house
                                ? 'Excluído'
                                : pref.custom_cycle_days
                                  ? `Ciclo ${pref.custom_cycle_days}d`
                                  : pref.is_spot
                                    ? 'Esporádico'
                                    : 'Ativo'}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {subView === 'sessions' && (
                <div className="max-h-[460px] overflow-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                      <tr className="border-b border-slate-200">
                        <th className="px-3.5 py-2.5 font-semibold">Sessão / Rede</th>
                        <th className="px-3 py-2.5 font-semibold">Status</th>
                        <th className="px-3 py-2.5 font-semibold text-right">Itens</th>
                        <th className="px-3 py-2.5 font-semibold text-right">Total</th>
                        <th className="px-3 py-2.5 font-semibold">Atualizada</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {mirrorData.recent_sessions.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                            Nenhuma sessão de compra/cotação encontrada para este usuário.
                          </td>
                        </tr>
                      ) : (
                        mirrorData.recent_sessions.map((s) => (
                          <tr
                            key={s.id}
                            onClick={() =>
                              setDrawerState({
                                record: s.raw,
                                title: s.supermarket || s.id,
                                subtitle: `audit_shopping_sessions · ${s.status}`,
                              })
                            }
                            className="cursor-pointer hover:bg-emerald-50/40"
                          >
                            <td className="px-3.5 py-2.5">
                              <div className="font-medium text-slate-900">
                                {s.supermarket || 'Sessão sem rede'}
                              </div>
                              <div className="font-mono text-[10px] text-slate-500">{s.id}</div>
                            </td>
                            <td className="px-3 py-2.5">{s.status}</td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                              {s.total_items}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                              {formatCurrencyPt(s.total_value)}
                            </td>
                            <td className="px-3 py-2.5 whitespace-nowrap tabular-nums">
                              {formatDateTimePt(s.updated_at)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              )}

              {subView === 'journey' && selectedUid && (
                <UserJourneyTimelinePanel
                  uid={selectedUid}
                  apiToken={apiToken}
                  adminEmail={adminEmail}
                  onInspectRecord={(record, title, subtitle) =>
                    setDrawerState({ record, title, subtitle })
                  }
                />
              )}
            </div>
          </div>

          {/* Coluna Direita (~40% sticky): Simulador Mobile Read-Only */}
          <div className="xl:col-span-5 xl:sticky xl:top-20">
            <UserAppMirrorPreview
              data={mirrorData}
              onInspectRecord={(record, title, subtitle) =>
                setDrawerState({ record, title, subtitle })
              }
            />
          </div>
        </div>
      )}

      {drawerState && (
        <RecordDetailDrawer
          record={drawerState.record}
          title={drawerState.title}
          subtitle={drawerState.subtitle}
          onClose={() => setDrawerState(null)}
        />
      )}
    </div>
  );
}
