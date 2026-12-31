import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderSync,
  Layers,
  Play,
  RefreshCw,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';

interface TaxonomyMaintenancePanelProps {
  apiToken: string;
  adminEmail: string;
  isSuperAdmin: boolean;
  activeUserIds: string[];
  onRefreshAll: () => void;
  onAuthFailure: (response: Response) => Promise<void>;
}

interface Migrate285Summary {
  ok?: boolean;
  dry_run: boolean;
  executed_at?: string;
  active_docs_before: number;
  active_docs_after: number;
  created_count: number;
  updated_in_place_count: number;
  deactivated_count: number;
  cleaned_store_category_paths_count: number;
  non_quotable_auxiliary_count?: number;
  total_writes: number;
  error?: { message?: string };
}

interface BackfillNetworkRow {
  total_scanned?: number;
  mapped_before?: number;
  mapped_after?: number;
  filled?: number;
  moved?: number;
  unmapped?: number;
  coverage_before_pct?: number;
  coverage_after_pct?: number;
}

interface BackfillSummary {
  ok?: boolean;
  dryRun: boolean;
  reverify_existing: boolean;
  total_scanned: number;
  filled_total: number;
  moved_count: number;
  unmapped_count: number;
  still_unmapped: number;
  coverage_before_pct: number;
  estimated_coverage_after_pct: number;
  written_docs: number;
  written_batches: number;
  by_network?: Record<string, BackfillNetworkRow>;
  uncovered_top_terms?: Array<{ term: string; count: number }>;
  error?: { message?: string };
}

interface PropagateSummary {
  ok?: boolean;
  dry_run: boolean;
  target_user_id: string | null;
  active_taxonomy_nodes: number;
  deactivated_taxonomy_nodes: number;
  written_docs?: number;
  catalog?: {
    scanned: number;
    skipped_manual_override: number;
    reclassified_count: number;
    unmapped_count: number;
    canonical_aligned_count?: number;
  };
  users?: {
    targeted_count: number;
    affected_count: number;
    recalculated_count: number;
    recalculate_failed_count: number;
    total_itens_expandidos_updated?: number;
    total_preferencias_updated?: number;
    total_lists_and_favorites_updated?: number;
  };
  error?: { message?: string };
}

type ActiveConfirmKey = 'migrate' | 'backfill' | 'propagate' | null;

const NETWORK_LABELS: Record<string, string> = {
  mambo: 'Mambo',
  paodeacucar: 'Pão de Açúcar',
  naturaldaterra: 'Natural da Terra',
  stmarche: 'St. Marche',
  oba: 'Oba Hortifruti',
};

export function TaxonomyMaintenancePanel({
  apiToken,
  adminEmail,
  isSuperAdmin,
  activeUserIds,
  onRefreshAll,
  onAuthFailure,
}: TaxonomyMaintenancePanelProps) {
  const [confirmApply, setConfirmApply] = useState<ActiveConfirmKey>(null);

  // 1. Migrar Taxonomia (285 nós)
  const [runningMigrate, setRunningMigrate] = useState<'dry' | 'apply' | null>(null);
  const [migrateResult, setMigrateResult] = useState<Migrate285Summary | null>(null);
  const [migrateError, setMigrateError] = useState<string | null>(null);

  // 2. Reclassificar SKUs (store_sku_index)
  const [reverifyExisting, setReverifyExisting] = useState<boolean>(true);
  const [runningBackfill, setRunningBackfill] = useState<'dry' | 'apply' | null>(null);
  const [backfillResult, setBackfillResult] = useState<BackfillSummary | null>(null);
  const [backfillError, setBackfillError] = useState<string | null>(null);

  // 3. Propagar Taxonomia para Usuários
  const [targetUserId, setTargetUserId] = useState<string>('');
  const [runningPropagate, setRunningPropagate] = useState<'dry' | 'apply' | null>(null);
  const [propagateResult, setPropagateResult] = useState<PropagateSummary | null>(null);
  const [propagateError, setPropagateError] = useState<string | null>(null);

  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    const trimmed = apiToken.trim();
    if (trimmed) headers.Authorization = `Bearer ${trimmed}`;
    if (adminEmail) headers['x-admin-email'] = adminEmail;
    return headers;
  };

  const handleRunMigrate = async (dryRun: boolean) => {
    if (!isSuperAdmin || runningMigrate !== null) return;
    setConfirmApply(null);
    setRunningMigrate(dryRun ? 'dry' : 'apply');
    setMigrateError(null);
    try {
      const res = await fetch('/api/admin/migrate-taxonomy-285', {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildHeaders(),
        body: JSON.stringify({ dryRun }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<Migrate285Summary>(
        res,
        '/api/admin/migrate-taxonomy-285',
        'Erro ao executar migração da taxonomia.',
      );
      if (!parsed.ok) {
        setMigrateError(parsed.errorMessage);
        return;
      }
      setMigrateResult(parsed.data);
      if (!dryRun) onRefreshAll();
    } catch (err) {
      setMigrateError(err instanceof Error ? err.message : 'Falha de rede na migração.');
    } finally {
      setRunningMigrate(null);
    }
  };

  const handleRunBackfill = async (dryRun: boolean) => {
    if (!isSuperAdmin || runningBackfill !== null) return;
    setConfirmApply(null);
    setRunningBackfill(dryRun ? 'dry' : 'apply');
    setBackfillError(null);
    try {
      const res = await fetch('/api/admin/backfill-store-sku-taxonomy', {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildHeaders(),
        body: JSON.stringify({
          dryRun,
          reverifyExisting,
        }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<BackfillSummary>(
        res,
        '/api/admin/backfill-store-sku-taxonomy',
        'Erro ao reclassificar store_sku_index.',
      );
      if (!parsed.ok) {
        setBackfillError(parsed.errorMessage);
        return;
      }
      setBackfillResult(parsed.data);
      if (!dryRun) onRefreshAll();
    } catch (err) {
      setBackfillError(err instanceof Error ? err.message : 'Falha de rede no backfill.');
    } finally {
      setRunningBackfill(null);
    }
  };

  const handleRunPropagate = async (dryRun: boolean) => {
    if (!isSuperAdmin || runningPropagate !== null) return;
    setConfirmApply(null);
    setRunningPropagate(dryRun ? 'dry' : 'apply');
    setPropagateError(null);
    try {
      const cleanedUid = targetUserId.trim();
      const payload: Record<string, unknown> = { dryRun };
      if (cleanedUid) payload.targetUserId = cleanedUid;

      const res = await fetch('/api/admin/propagate-taxonomy-to-users', {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildHeaders(),
        body: JSON.stringify(payload),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<PropagateSummary>(
        res,
        '/api/admin/propagate-taxonomy-to-users',
        'Erro ao propagar taxonomia para usuários.',
      );
      if (!parsed.ok) {
        setPropagateError(parsed.errorMessage);
        return;
      }
      setPropagateResult(parsed.data);
      if (!dryRun) onRefreshAll();
    } catch (err) {
      setPropagateError(err instanceof Error ? err.message : 'Falha de rede na propagação.');
    } finally {
      setRunningPropagate(null);
    }
  };

  return (
    <div className="rounded-xl border border-slate-200 bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
        <div className="flex items-center gap-2.5">
          <FolderSync className="h-4 w-4 text-slate-700" aria-hidden="true" />
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Manutenção de Taxonomia & Propagação (Sem Cloud Shell)
            </h2>
            <p className="text-xs text-slate-500">
              Execute migração canônica, reclassificação determinística do índice das redes integradas e
              propagação em cascata com simulação prévia obrigatória e confirmação antes de gravar.
            </p>
          </div>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
          <span>{isSuperAdmin ? 'Autorizado (super_admin)' : 'Somente leitura'}</span>
        </span>
      </div>

      <div className="grid grid-cols-1 divide-y divide-slate-200 xl:grid-cols-3 xl:divide-y-0 xl:divide-x">
        {/* Card 1: Migrar Taxonomia (285 nós) */}
        <div className="flex flex-col justify-between gap-4 p-5">
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                <Layers className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                <span>1. Migrar Taxonomia</span>
              </span>
              <code className="font-mono text-[10px] text-slate-400">migrate-taxonomy-285</code>
            </div>
            <p className="text-xs text-slate-500 leading-relaxed">
              Sincroniza nós oficiais, aliases, regras negativas e remove caminhos contaminados em{' '}
              <code className="font-mono text-[11px]">product_taxonomy</code> preservando{' '}
              <code className="font-mono text-[11px]">manual_override</code>.
            </p>

            {migrateError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{migrateError}</span>
              </div>
            )}

            {migrateResult && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span
                    className={`inline-flex items-center gap-1 font-semibold ${
                      migrateResult.dry_run ? 'text-amber-700' : 'text-emerald-700'
                    }`}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      {migrateResult.dry_run ? 'Simulação (0 gravações)' : 'Aplicado no Firestore'}
                    </span>
                  </span>
                  <span className="font-mono text-[11px] text-slate-600 tabular-nums">
                    {migrateResult.active_docs_before} → {migrateResult.active_docs_after} ativos
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-1.5 text-[11px] text-slate-600 tabular-nums">
                  <span>
                    Atualizados: <strong className="text-slate-900">{migrateResult.updated_in_place_count}</strong>
                  </span>
                  <span>
                    Criados: <strong className="text-slate-900">{migrateResult.created_count}</strong>
                  </span>
                  <span>
                    Desativados: <strong className="text-slate-900">{migrateResult.deactivated_count}</strong>
                  </span>
                  <span>
                    Caminhos limpos:{' '}
                    <strong className="text-slate-900">{migrateResult.cleaned_store_category_paths_count}</strong>
                  </span>
                  <span className="col-span-2">
                    Gravações planejadas/aplicadas:{' '}
                    <strong className="text-slate-900">{migrateResult.total_writes}</strong>
                  </span>
                </div>
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-slate-100 pt-3">
            {confirmApply === 'migrate' ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2 text-xs">
                <p className="font-medium text-amber-900">
                  Confirmar gravação em <code className="font-mono">product_taxonomy</code>?
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={runningMigrate !== null}
                    onClick={() => void handleRunMigrate(false)}
                    className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                  >
                    Confirmar aplicação
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmApply(null)}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!isSuperAdmin || runningMigrate !== null}
                  onClick={() => void handleRunMigrate(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${runningMigrate === 'dry' ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{runningMigrate === 'dry' ? 'Simulando...' : 'Simular'}</span>
                </button>
                <button
                  type="button"
                  disabled={!isSuperAdmin || runningMigrate !== null}
                  onClick={() => setConfirmApply('migrate')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{runningMigrate === 'apply' ? 'Aplicando...' : 'Aplicar'}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Card 2: Reclassificar SKUs (store_sku_index) */}
        <div className="flex flex-col justify-between gap-4 p-5">
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                <FolderSync className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                <span>2. Reclassificar SKUs</span>
              </span>
              <code className="font-mono text-[10px] text-slate-400">backfill-store-sku</code>
            </div>
            <p className="text-xs text-slate-500 leading-relaxed">
              Executa o classificador determinístico de 3 camadas sobre{' '}
              <code className="font-mono text-[11px]">store_sku_index</code> (zero IA) e calcula
              cobertura antes/depois por rede.
            </p>

            <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={reverifyExisting}
                onChange={(e) => setReverifyExisting(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
              />
              <span>Revalidar SKUs já mapeados (reverifyExisting)</span>
            </label>

            {backfillError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{backfillError}</span>
              </div>
            )}

            {backfillResult && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span
                    className={`inline-flex items-center gap-1 font-semibold ${
                      backfillResult.dryRun ? 'text-amber-700' : 'text-emerald-700'
                    }`}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      {backfillResult.dryRun ? 'Simulação (0 gravações)' : `${backfillResult.written_docs} SKUs gravados`}
                    </span>
                  </span>
                  <span className="font-mono text-[11px] font-semibold text-slate-800 tabular-nums">
                    {backfillResult.coverage_before_pct}% → {backfillResult.estimated_coverage_after_pct}%
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-1 text-[11px] text-slate-600 tabular-nums">
                  <span>
                    Varredura: <strong className="text-slate-900">{backfillResult.total_scanned.toLocaleString('pt-BR')}</strong>
                  </span>
                  <span>
                    Preenchidos: <strong className="text-emerald-700">+{backfillResult.filled_total}</strong>
                  </span>
                  <span>
                    Realocados: <strong className="text-slate-900">{backfillResult.moved_count}</strong>
                  </span>
                  <span>
                    Limpos: <strong className="text-amber-700">{backfillResult.unmapped_count}</strong>
                  </span>
                </div>

                {backfillResult.by_network && Object.keys(backfillResult.by_network).length > 0 && (
                  <div className="border-t border-slate-200 pt-2 space-y-1">
                    {Object.entries(backfillResult.by_network).map(([net, info]) => (
                      <div
                        key={net}
                        className="flex items-center justify-between text-[11px] text-slate-600 tabular-nums"
                      >
                        <span className="font-medium text-slate-700">
                          {NETWORK_LABELS[net] ?? net}
                        </span>
                        <span className="font-mono">
                          {info.coverage_before_pct ?? 0}% →{' '}
                          <strong className="text-slate-900">{info.coverage_after_pct ?? 0}%</strong>
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {backfillResult.uncovered_top_terms &&
                  backfillResult.uncovered_top_terms.length > 0 && (
                    <div className="border-t border-slate-200 pt-2">
                      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 mb-1">
                        Top termos sem cobertura
                      </p>
                      <div className="flex flex-wrap gap-1">
                        {backfillResult.uncovered_top_terms.slice(0, 8).map((item) => (
                          <span
                            key={item.term}
                            className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-700"
                          >
                            {item.term} ({item.count})
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-slate-100 pt-3">
            {confirmApply === 'backfill' ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2 text-xs">
                <p className="font-medium text-amber-900">
                  Confirmar gravação em <code className="font-mono">store_sku_index</code>?
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={runningBackfill !== null}
                    onClick={() => void handleRunBackfill(false)}
                    className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                  >
                    Confirmar aplicação
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmApply(null)}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!isSuperAdmin || runningBackfill !== null}
                  onClick={() => void handleRunBackfill(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${runningBackfill === 'dry' ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{runningBackfill === 'dry' ? 'Simulando...' : 'Simular'}</span>
                </button>
                <button
                  type="button"
                  disabled={!isSuperAdmin || runningBackfill !== null}
                  onClick={() => setConfirmApply('backfill')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{runningBackfill === 'apply' ? 'Aplicando...' : 'Aplicar'}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Card 3: Propagar Taxonomia para Usuários */}
        <div className="flex flex-col justify-between gap-4 p-5">
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                <Users className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                <span>3. Propagar para Usuários</span>
              </span>
              <code className="font-mono text-[10px] text-slate-400">propagate-taxonomy</code>
            </div>
            <p className="text-xs text-slate-500 leading-relaxed">
              Alinha <code className="font-mono text-[11px]">global_products_catalog</code>,{' '}
              <code className="font-mono text-[11px]">itens_expandidos</code>, preferências e
              dispara recálculo dos usuários afetados.
            </p>

            <div>
              <label
                htmlFor="propagate-target-uid"
                className="block text-[11px] font-medium text-slate-600 mb-1"
              >
                UID específico (opcional — vazio propaga para todos)
              </label>
              <input
                id="propagate-target-uid"
                type="text"
                list="propagate-active-uids"
                value={targetUserId}
                onChange={(e) => setTargetUserId(e.target.value)}
                placeholder="Todos os usuários ativos"
                className="w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
              />
              {activeUserIds.length > 0 && (
                <datalist id="propagate-active-uids">
                  {activeUserIds.map((uid) => (
                    <option key={uid} value={uid} />
                  ))}
                </datalist>
              )}
            </div>

            {propagateError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{propagateError}</span>
              </div>
            )}

            {propagateResult && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span
                    className={`inline-flex items-center gap-1 font-semibold ${
                      propagateResult.dry_run ? 'text-amber-700' : 'text-emerald-700'
                    }`}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      {propagateResult.dry_run
                        ? 'Simulação (0 gravações)'
                        : `${propagateResult.written_docs ?? 0} doc(s) atualizados`}
                    </span>
                  </span>
                  <span className="font-mono text-[11px] text-slate-600 tabular-nums">
                    {propagateResult.target_user_id ? `UID ${propagateResult.target_user_id.slice(0, 8)}…` : 'Todos'}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-1 text-[11px] text-slate-600 tabular-nums">
                  <span>
                    Catálogo realocado:{' '}
                    <strong className="text-slate-900">
                      {propagateResult.catalog?.reclassified_count ?? 0}
                    </strong>
                  </span>
                  <span>
                    Manuais preservados:{' '}
                    <strong className="text-slate-900">
                      {propagateResult.catalog?.skipped_manual_override ?? 0}
                    </strong>
                  </span>
                  <span>
                    Usuários afetados:{' '}
                    <strong className="text-slate-900">
                      {propagateResult.users?.affected_count ?? 0}/
                      {propagateResult.users?.targeted_count ?? 0}
                    </strong>
                  </span>
                  <span>
                    Recalculados:{' '}
                    <strong className="text-emerald-700">
                      {propagateResult.users?.recalculated_count ?? 0}
                    </strong>
                  </span>
                  <span className="col-span-2">
                    Itens/Prefs/Listas:{' '}
                    <strong className="text-slate-900">
                      {propagateResult.users?.total_itens_expandidos_updated ?? 0} /{' '}
                      {propagateResult.users?.total_preferencias_updated ?? 0} /{' '}
                      {propagateResult.users?.total_lists_and_favorites_updated ?? 0}
                    </strong>
                  </span>
                </div>
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-slate-100 pt-3">
            {confirmApply === 'propagate' ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2 text-xs">
                <p className="font-medium text-amber-900">
                  Confirmar propagação e recálculo{' '}
                  {targetUserId.trim() ? `para ${targetUserId.trim()}` : 'para todos os usuários'}?
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={runningPropagate !== null}
                    onClick={() => void handleRunPropagate(false)}
                    className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                  >
                    Confirmar aplicação
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmApply(null)}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!isSuperAdmin || runningPropagate !== null}
                  onClick={() => void handleRunPropagate(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${runningPropagate === 'dry' ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{runningPropagate === 'dry' ? 'Simulando...' : 'Simular'}</span>
                </button>
                <button
                  type="button"
                  disabled={!isSuperAdmin || runningPropagate !== null}
                  onClick={() => setConfirmApply('propagate')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{runningPropagate === 'apply' ? 'Aplicando...' : 'Aplicar'}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
