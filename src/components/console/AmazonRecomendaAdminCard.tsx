import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  Image as ImageIcon,
  Loader2,
  Package,
  RefreshCw,
  Upload,
} from 'lucide-react';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';

interface AmazonOptionSummary {
  asin: string;
  is_active: boolean;
  nome_curado: string;
  marca: string;
  recompra_image_url: string;
  affiliate_url: string;
}

interface AmazonCategorySummary {
  categoria_id: string;
  categoria_nome: string;
  recompra_product_type_key: string;
  updated_at: string;
  options: AmazonOptionSummary[];
}

interface AmazonStatusApiResponse {
  ok: boolean;
  etag?: string;
  status: {
    schema_version: string;
    source: string;
    associate_tag: string;
    cep_referencia: string;
    generated_at: string;
    synced_at: string;
    categories_count: number;
    options_count: number;
    active_options_count: number;
  } | null;
  categories: AmazonCategorySummary[];
  error?: { message?: string };
}

interface AmazonSyncApiResponse {
  ok: boolean;
  categories_synced?: number;
  options_synced?: number;
  enriched_images?: number;
  warnings?: string[];
  error?: { message?: string; issues?: Array<{ path: string; message: string }> };
}

interface AmazonRefreshCacheApiResponse {
  ok: boolean;
  refreshed_at?: string;
  etag?: string;
  categories_count?: number;
  active_options_count?: number;
  error?: { message?: string };
}

interface AmazonRecomendaAdminCardProps {
  apiToken?: string;
  adminEmail?: string;
  isSuperAdmin: boolean;
  onAuthFailure?: (response: Response) => void;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Sem sincronização';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function AmazonRecomendaAdminCard({
  apiToken = '',
  adminEmail = '',
  isSuperAdmin,
  onAuthFailure,
}: AmazonRecomendaAdminCardProps) {
  const [statusData, setStatusData] = useState<AmazonStatusApiResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshingCache, setRefreshingCache] = useState<boolean>(false);
  const [syncingPayload, setSyncingPayload] = useState<boolean>(false);
  const [showSyncDrawer, setShowSyncDrawer] = useState<boolean>(false);
  const [rawJsonInput, setRawJsonInput] = useState<string>('');
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);

  const buildHeaders = useCallback(
    (jsonBody = false): Record<string, string> => {
      const headers: Record<string, string> = { Accept: 'application/json' };
      const trimmed = apiToken.trim();
      if (trimmed) headers.Authorization = `Bearer ${trimmed}`;
      if (adminEmail.trim()) headers['x-admin-email'] = adminEmail.trim();
      if (jsonBody) headers['Content-Type'] = 'application/json';
      return headers;
    },
    [adminEmail, apiToken],
  );

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/amazon-recomenda/status', {
        credentials: 'same-origin',
        headers: buildHeaders(false),
      });
      if (res.status === 401 || res.status === 403) {
        onAuthFailure?.(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<AmazonStatusApiResponse>(
        res,
        '/api/admin/amazon-recomenda/status',
        'Não foi possível consultar o status do Recompra Recomenda — Amazon.',
      );
      if (parsed.ok && parsed.data.ok) {
        setStatusData(parsed.data);
      } else if (!parsed.ok) {
        setFeedback({ kind: 'error', message: parsed.errorMessage });
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Erro de rede ao consultar Amazon Recomenda.',
      });
    } finally {
      setLoading(false);
    }
  }, [buildHeaders, onAuthFailure]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleRefreshCache = async () => {
    if (!isSuperAdmin || refreshingCache) return;
    setRefreshingCache(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/amazon-recomenda/refresh-cache', {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildHeaders(true),
        body: JSON.stringify({}),
      });
      if (res.status === 401 || res.status === 403) {
        onAuthFailure?.(res);
        setFeedback({ kind: 'error', message: 'Ação restrita ao perfil super_admin.' });
        return;
      }
      const parsed = await parseJsonResponseSafe<AmazonRefreshCacheApiResponse>(
        res,
        '/api/admin/amazon-recomenda/refresh-cache',
        'Erro ao atualizar cache do baralho Amazon.',
      );
      if (!parsed.ok || !parsed.data.ok) {
        setFeedback({
          kind: 'error',
          message: parsed.ok
            ? (parsed.data.error?.message ?? 'Falha ao atualizar cache.')
            : parsed.errorMessage,
        });
        return;
      }
      setFeedback({
        kind: 'ok',
        message: `Cache compartilhado atualizado (${parsed.data.categories_count ?? 0} categorias, ${parsed.data.active_options_count ?? 0} opções ativas). ETag ${parsed.data.etag?.slice(0, 14) ?? 'gerado'}...`,
      });
      await loadStatus();
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Falha de rede ao atualizar cache.',
      });
    } finally {
      setRefreshingCache(false);
    }
  };

  const handleFileUpload = (file: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setRawJsonInput(reader.result);
      }
    };
    reader.readAsText(file);
  };

  const handleSyncDeck = async () => {
    if (!isSuperAdmin || syncingPayload) return;
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(rawJsonInput);
    } catch {
      setFeedback({
        kind: 'error',
        message: 'JSON inválido. Verifique a estrutura do payload do baralho Amazon antes de sincronizar.',
      });
      return;
    }

    setSyncingPayload(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/amazon-recomenda/sync', {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildHeaders(true),
        body: JSON.stringify(parsedPayload),
      });
      if (res.status === 401 || res.status === 403) {
        onAuthFailure?.(res);
        setFeedback({ kind: 'error', message: 'Ação restrita ao perfil super_admin.' });
        return;
      }
      const parsed = await parseJsonResponseSafe<AmazonSyncApiResponse>(
        res,
        '/api/admin/amazon-recomenda/sync',
        'Erro ao sincronizar baralho Recompra Recomenda — Amazon.',
      );
      if (!parsed.ok || !parsed.data.ok) {
        const issueHint = parsed.ok && parsed.data.error?.issues?.[0]
          ? ` (${parsed.data.error.issues[0].path}: ${parsed.data.error.issues[0].message})`
          : '';
        setFeedback({
          kind: 'error',
          message: parsed.ok
            ? `${parsed.data.error?.message ?? 'Falha na validação do payload.'}${issueHint}`
            : parsed.errorMessage,
        });
        return;
      }
      setFeedback({
        kind: 'ok',
        message: `Baralho sincronizado: ${parsed.data.categories_synced ?? 0} categorias, ${parsed.data.options_synced ?? 0} opções e ${parsed.data.enriched_images ?? 0} imagem(ns) enriquecida(s) via store_sku_index. Cache invalidado automaticamente.`,
      });
      setRawJsonInput('');
      setShowSyncDrawer(false);
      await loadStatus();
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Erro de rede ao sincronizar baralho Amazon.',
      });
    } finally {
      setSyncingPayload(false);
    }
  };

  const categories = statusData?.categories ?? [];
  const totalActiveOptions = categories.reduce(
    (sum, cat) => sum + cat.options.filter((opt) => opt.is_active).length,
    0,
  );
  const activeWithImage = categories.reduce(
    (sum, cat) =>
      sum + cat.options.filter((opt) => opt.is_active && opt.recompra_image_url.trim().length > 0).length,
    0,
  );
  const imageCoveragePct =
    totalActiveOptions > 0 ? Math.round((activeWithImage / totalActiveOptions) * 100) : 0;

  return (
    <div className="rounded-xl border border-slate-200 bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Package className="h-4 w-4 text-slate-700" aria-hidden="true" />
            <h2 className="font-display text-sm font-bold text-slate-900">
              Recompra Recomenda — Amazon
            </h2>
            {statusData?.status?.associate_tag && (
              <span className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-700">
                {statusData.status.associate_tag}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            Curadoria pré-login com persistência de imagens via índice das lojas, ETag e invalidação imediata de cache.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadStatus()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Atualizar</span>
          </button>

          <button
            type="button"
            disabled={!isSuperAdmin || refreshingCache}
            onClick={() => void handleRefreshCache()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            {refreshingCache ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
            )}
            <span>Atualizar Cache</span>
          </button>

          <button
            type="button"
            disabled={!isSuperAdmin}
            onClick={() => setShowSyncDrawer((prev) => !prev)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{showSyncDrawer ? 'Fechar Sync' : 'Sincronizar Baralho'}</span>
          </button>
        </div>
      </div>

      <div className="p-5 space-y-4">
        {feedback && (
          <div
            role="status"
            className={`rounded-lg border px-3.5 py-2.5 text-xs font-medium ${
              feedback.kind === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                : 'border-red-200 bg-red-50 text-red-800'
            }`}
          >
            {feedback.message}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 tabular-nums">
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5">
            <p className="text-[11px] font-medium text-slate-500">Categorias ativas</p>
            <p className="mt-1 font-mono text-lg font-bold text-slate-900">
              {statusData?.status?.categories_count ?? categories.length}
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5">
            <p className="text-[11px] font-medium text-slate-500">Opções ativas</p>
            <p className="mt-1 font-mono text-lg font-bold text-slate-900">
              {statusData?.status?.active_options_count ?? totalActiveOptions}
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5">
            <p className="flex items-center gap-1 text-[11px] font-medium text-slate-500">
              <ImageIcon className="h-3 w-3" aria-hidden="true" />
              <span>Cobertura de fotos</span>
            </p>
            <p className="mt-1 font-mono text-lg font-bold text-emerald-700">
              {imageCoveragePct}%{' '}
              <span className="text-xs font-normal text-slate-500">
                ({activeWithImage}/{totalActiveOptions})
              </span>
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5">
            <p className="text-[11px] font-medium text-slate-500">Última sincronização</p>
            <p className="mt-1 text-xs font-semibold text-slate-900">
              {formatDateTime(statusData?.status?.synced_at)}
            </p>
            {statusData?.etag && (
              <p className="mt-0.5 truncate font-mono text-[10px] text-slate-500" title={statusData.etag}>
                ETag {statusData.etag.replace(/"/g, '').slice(0, 12)}
              </p>
            )}
          </div>
        </div>

        {showSyncDrawer && (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-900">
                Enviar payload JSON para POST /api/admin/amazon-recomenda/sync
              </p>
              <label className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer">
                <Upload className="h-3 w-3" aria-hidden="true" />
                <span>Carregar arquivo .json</span>
                <input
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={(e) => handleFileUpload(e.target.files?.[0] ?? null)}
                />
              </label>
            </div>
            <textarea
              value={rawJsonInput}
              onChange={(e) => setRawJsonInput(e.target.value)}
              rows={6}
              spellCheck={false}
              placeholder='{"schema_version":"1.0","associate_tag":"recompra-20","categories":[...]}'
              className="w-full rounded-lg border border-slate-300 bg-white p-3 font-mono text-[11px] text-slate-900 focus:border-slate-900 focus:outline-none"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowSyncDrawer(false)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={syncingPayload || rawJsonInput.trim().length === 0}
                onClick={() => void handleSyncDeck()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
              >
                {syncingPayload ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{syncingPayload ? 'Sincronizando...' : 'Validar e Sincronizar'}</span>
              </button>
            </div>
          </div>
        )}

        {categories.length > 0 && (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-xs">
              <thead>
                <tr className="text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <th className="py-2 pr-3">Categoria</th>
                  <th className="py-2 px-3">Nó Taxonomia</th>
                  <th className="py-2 px-3 text-right">Ativas</th>
                  <th className="py-2 px-3 text-right">Com Foto</th>
                  <th className="py-2 pl-3 text-right">Rotas Públicas</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 tabular-nums">
                {categories.slice(0, 8).map((cat) => {
                  const activeOpts = cat.options.filter((o) => o.is_active);
                  const withImg = activeOpts.filter((o) => o.recompra_image_url.trim().length > 0).length;
                  return (
                    <tr key={cat.categoria_id} className="hover:bg-slate-50/70">
                      <td className="py-2 pr-3 font-medium text-slate-900">{cat.categoria_nome}</td>
                      <td className="py-2 px-3 font-mono text-[11px] text-slate-600">
                        {cat.recompra_product_type_key || '—'}
                      </td>
                      <td className="py-2 px-3 text-right font-mono text-slate-900">{activeOpts.length}</td>
                      <td className="py-2 px-3 text-right font-mono text-emerald-700">
                        {withImg}/{activeOpts.length}
                      </td>
                      <td className="py-2 pl-3 text-right">
                        <a
                          href="/api/recomenda/deck"
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 hover:text-slate-900"
                        >
                          <span>/api/recomenda/deck</span>
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
