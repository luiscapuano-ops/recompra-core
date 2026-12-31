import { useCallback, useEffect, useState } from 'react';
import { Loader2, Play, RotateCcw, Save, SlidersHorizontal } from 'lucide-react';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';

interface BasalDayZeroConfig {
  buy_now_ratio: number;
  buy_soon_ratio: number;
  short_cycle_threshold_days: number;
}

interface SimulatedItemRow {
  product_type_key: string;
  produto_generico: string;
  categoria_macro: string;
  status: 'buy_now' | 'buy_soon' | 'not_needed';
  cycle_days: number;
  days_until_depletion: number;
  suggested_quantity: number;
  unit: string;
  recurrence_source: string;
}

interface BasalSimulationResponse {
  ok: boolean;
  uid: string;
  config: BasalDayZeroConfig;
  active_taxonomy_nodes_count: number;
  total_items: number;
  breakdown: {
    buy_now: number;
    buy_soon: number;
    not_needed: number;
  };
  items: SimulatedItemRow[];
  error?: { message?: string };
}

interface BasalDayZeroCalibrationPanelProps {
  apiToken?: string;
  adminEmail?: string;
  isSuperAdmin: boolean;
  onAuthFailure?: (response: Response) => void;
}

const DEFAULT_CONFIG: BasalDayZeroConfig = {
  buy_now_ratio: 0.22,
  buy_soon_ratio: 0.28,
  short_cycle_threshold_days: 14,
};

export function BasalDayZeroCalibrationPanel({
  apiToken = '',
  adminEmail = '',
  isSuperAdmin,
  onAuthFailure,
}: BasalDayZeroCalibrationPanelProps) {
  const [config, setConfig] = useState<BasalDayZeroConfig>(DEFAULT_CONFIG);
  const [loadingConfig, setLoadingConfig] = useState<boolean>(true);
  const [savingConfig, setSavingConfig] = useState<boolean>(false);
  const [simulating, setSimulating] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);

  const [simProfile, setSimProfile] = useState({
    uid: 'familia_exemplo_sp',
    adults: 2,
    children: 1,
    babies: 0,
    dogs: 1,
    cats: 0,
    coffee: 4,
    fitness: 3,
    breakfast: 4,
  });
  const [simResult, setSimResult] = useState<BasalSimulationResponse | null>(null);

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

  const loadConfig = useCallback(async () => {
    setLoadingConfig(true);
    try {
      const res = await fetch('/api/admin/taxonomy/basal-day-zero-config', {
        credentials: 'same-origin',
        headers: buildHeaders(false),
      });
      if (res.status === 401 || res.status === 403) {
        onAuthFailure?.(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok: boolean;
        config?: BasalDayZeroConfig;
      }>(
        res,
        '/api/admin/taxonomy/basal-day-zero-config',
        'Não foi possível carregar a calibração Basal Dia Zero.',
      );
      if (parsed.ok && parsed.data.ok && parsed.data.config) {
        setConfig(parsed.data.config);
      }
    } catch {
      // Mantém padrão em memória
    } finally {
      setLoadingConfig(false);
    }
  }, [buildHeaders, onAuthFailure]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const notNeededRatio = Math.max(0, Number((1 - config.buy_now_ratio - config.buy_soon_ratio).toFixed(4)));

  const handleSaveConfig = async () => {
    if (!isSuperAdmin || savingConfig) return;
    setSavingConfig(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/taxonomy/basal-day-zero-config', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: buildHeaders(true),
        body: JSON.stringify(config),
      });
      if (res.status === 401 || res.status === 403) {
        onAuthFailure?.(res);
        setFeedback({ kind: 'error', message: 'Ação restrita ao perfil super_admin.' });
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok: boolean;
        config?: BasalDayZeroConfig;
        error?: { message?: string };
      }>(
        res,
        '/api/admin/taxonomy/basal-day-zero-config',
        'Erro ao salvar calibração Basal Dia Zero.',
      );
      if (!parsed.ok || !parsed.data.ok) {
        setFeedback({
          kind: 'error',
          message: parsed.ok
            ? (parsed.data.error?.message ?? 'Não foi possível salvar a calibração.')
            : parsed.errorMessage,
        });
        return;
      }
      if (parsed.data.config) setConfig(parsed.data.config);
      setFeedback({
        kind: 'ok',
        message: 'Proporções de Distribuição Estacionária no Dia Zero salvas com sucesso.',
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Erro de rede ao salvar calibração.',
      });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleRunSimulation = async () => {
    if (simulating) return;
    setSimulating(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/taxonomy/basal-simulate', {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildHeaders(true),
        body: JSON.stringify({
          ...simProfile,
          day_zero_config: config,
        }),
      });
      if (res.status === 401 || res.status === 403) {
        onAuthFailure?.(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<BasalSimulationResponse>(
        res,
        '/api/admin/taxonomy/basal-simulate',
        'Erro ao simular consumo basal do perfil.',
      );
      if (!parsed.ok || !parsed.data.ok) {
        setFeedback({
          kind: 'error',
          message: parsed.ok
            ? (parsed.data.error?.message ?? 'Falha na simulação.')
            : parsed.errorMessage,
        });
        return;
      }
      setSimResult(parsed.data);
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Erro de rede na simulação.',
      });
    } finally {
      setSimulating(false);
    }
  };

  const buyNowPct = Math.round(config.buy_now_ratio * 100);
  const buySoonPct = Math.round(config.buy_soon_ratio * 100);
  const notNeededPct = Math.max(0, 100 - buyNowPct - buySoonPct);

  return (
    <div className="rounded-xl border border-slate-200 bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
        <div>
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-slate-700" aria-hidden="true" />
            <h2 className="font-display text-sm font-bold text-slate-900">
              Calibração Basal Dia Zero & Simulador de Despensa
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            Particionamento determinístico inicial para cadastros sem histórico fiscal, substituído automaticamente na primeira NF-e ou feedback manual.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!isSuperAdmin || savingConfig}
            onClick={() => setConfig(DEFAULT_CONFIG)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Restaurar padrão</span>
          </button>
          <button
            type="button"
            disabled={!isSuperAdmin || savingConfig || loadingConfig}
            onClick={() => void handleSaveConfig()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
          >
            {savingConfig ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Save className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>Salvar Calibração</span>
          </button>
        </div>
      </div>

      <div className="p-5 space-y-5">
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

        {/* Controles de faixa Dia Zero */}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-4 tabular-nums">
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-800">Comprar agora</span>
              <span className="font-mono font-bold text-emerald-700">{buyNowPct}%</span>
            </div>
            <input
              type="range"
              min={5}
              max={60}
              step={1}
              value={buyNowPct}
              disabled={!isSuperAdmin}
              onChange={(e) => {
                const nextNow = Number(e.target.value) / 100;
                const maxSoon = Math.max(0.05, 0.9 - nextNow);
                setConfig((prev) => ({
                  ...prev,
                  buy_now_ratio: Number(nextNow.toFixed(2)),
                  buy_soon_ratio: Number(Math.min(prev.buy_soon_ratio, maxSoon).toFixed(2)),
                }));
              }}
              className="w-full accent-slate-900"
            />
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-800">Comprar em breve</span>
              <span className="font-mono font-bold text-amber-700">{buySoonPct}%</span>
            </div>
            <input
              type="range"
              min={5}
              max={60}
              step={1}
              value={buySoonPct}
              disabled={!isSuperAdmin}
              onChange={(e) => {
                const nextSoon = Number(e.target.value) / 100;
                const maxSoon = Math.max(0.05, 0.9 - config.buy_now_ratio);
                setConfig((prev) => ({
                  ...prev,
                  buy_soon_ratio: Number(Math.min(nextSoon, maxSoon).toFixed(2)),
                }));
              }}
              className="w-full accent-slate-900"
            />
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-1">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-800">Em estoque</span>
              <span className="font-mono font-bold text-slate-700">{notNeededPct}%</span>
            </div>
            <p className="text-[11px] text-slate-500">
              Complemento automático ({Math.round(notNeededRatio * 100)}%)
            </p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-1.5">
            <label className="flex items-center justify-between text-xs font-semibold text-slate-800">
              <span>Prioridade giro curto</span>
              <span className="font-mono text-slate-900">&le; {config.short_cycle_threshold_days}d</span>
            </label>
            <input
              type="number"
              min={3}
              max={45}
              value={config.short_cycle_threshold_days}
              disabled={!isSuperAdmin}
              onChange={(e) =>
                setConfig((prev) => ({
                  ...prev,
                  short_cycle_threshold_days: Math.max(3, Math.min(45, Number(e.target.value) || 14)),
                }))
              }
              className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1 font-mono text-xs text-slate-900"
            />
          </div>
        </div>

        {/* Simulador de Perfil Residencial */}
        <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-800">
                Simulador de Perfil Residencial (Dry-Run)
              </h3>
              <p className="text-[11px] text-slate-500">
                Executa o gerador basal direto sobre os nós ativos da taxonomia sem gravar no Firestore.
              </p>
            </div>
            <button
              type="button"
              disabled={simulating}
              onClick={() => void handleRunSimulation()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900 bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
            >
              {simulating ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{simulating ? 'Simulando...' : 'Simular Dia Zero'}</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7 text-xs">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">Adultos</span>
              <input
                type="number"
                min={1}
                max={10}
                value={simProfile.adults}
                onChange={(e) => setSimProfile((p) => ({ ...p, adults: Number(e.target.value) || 1 }))}
                className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">Crianças</span>
              <input
                type="number"
                min={0}
                max={8}
                value={simProfile.children}
                onChange={(e) => setSimProfile((p) => ({ ...p, children: Number(e.target.value) || 0 }))}
                className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">Bebês</span>
              <input
                type="number"
                min={0}
                max={4}
                value={simProfile.babies}
                onChange={(e) => setSimProfile((p) => ({ ...p, babies: Number(e.target.value) || 0 }))}
                className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">Cães</span>
              <input
                type="number"
                min={0}
                max={6}
                value={simProfile.dogs}
                onChange={(e) => setSimProfile((p) => ({ ...p, dogs: Number(e.target.value) || 0 }))}
                className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">Gatos</span>
              <input
                type="number"
                min={0}
                max={6}
                value={simProfile.cats}
                onChange={(e) => setSimProfile((p) => ({ ...p, cats: Number(e.target.value) || 0 }))}
                className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">Café (1-5)</span>
              <input
                type="number"
                min={1}
                max={5}
                value={simProfile.coffee}
                onChange={(e) => setSimProfile((p) => ({ ...p, coffee: Number(e.target.value) || 1 }))}
                className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">Fitness (1-5)</span>
              <input
                type="number"
                min={1}
                max={5}
                value={simProfile.fitness}
                onChange={(e) => setSimProfile((p) => ({ ...p, fitness: Number(e.target.value) || 1 }))}
                className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              />
            </label>
          </div>

          {simResult && (
            <div className="space-y-3 border-t border-slate-200 pt-3">
              <div className="flex flex-wrap items-center gap-4 text-xs tabular-nums">
                <span className="text-slate-600">
                  Nós ativos lidos: <strong className="font-mono text-slate-900">{simResult.active_taxonomy_nodes_count}</strong>
                </span>
                <span className="text-slate-600">
                  Itens gerados: <strong className="font-mono text-slate-900">{simResult.total_items}</strong>
                </span>
                <span className="text-emerald-700">
                  Comprar agora: <strong className="font-mono">{simResult.breakdown.buy_now}</strong>
                </span>
                <span className="text-amber-700">
                  Em breve: <strong className="font-mono">{simResult.breakdown.buy_soon}</strong>
                </span>
                <span className="text-slate-600">
                  Em estoque: <strong className="font-mono">{simResult.breakdown.not_needed}</strong>
                </span>
              </div>

              <div className="max-h-56 overflow-y-auto rounded-lg border border-slate-200 bg-white">
                <table className="min-w-full divide-y divide-slate-200 text-xs">
                  <thead className="bg-slate-50 sticky top-0">
                    <tr className="text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      <th className="px-3 py-2">Item</th>
                      <th className="px-3 py-2">Categoria</th>
                      <th className="px-3 py-2">Estado Dia Zero</th>
                      <th className="px-3 py-2 text-right">Ciclo</th>
                      <th className="px-3 py-2 text-right">Restante</th>
                      <th className="px-3 py-2 text-right">Dose</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 tabular-nums">
                    {simResult.items.slice(0, 30).map((item) => (
                      <tr key={item.product_type_key} className="hover:bg-slate-50/70">
                        <td className="px-3 py-1.5 font-medium text-slate-900">{item.produto_generico}</td>
                        <td className="px-3 py-1.5 text-slate-600">{item.categoria_macro}</td>
                        <td className="px-3 py-1.5">
                          <span
                            className={`inline-block rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              item.status === 'buy_now'
                                ? 'bg-emerald-100 text-emerald-800'
                                : item.status === 'buy_soon'
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {item.status === 'buy_now'
                              ? 'Comprar agora'
                              : item.status === 'buy_soon'
                                ? 'Em breve'
                                : 'Em estoque'}
                          </span>
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono text-slate-700">{item.cycle_days}d</td>
                        <td className="px-3 py-1.5 text-right font-mono text-slate-700">
                          {item.days_until_depletion}d
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono text-slate-900">
                          {item.suggested_quantity} {item.unit}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
