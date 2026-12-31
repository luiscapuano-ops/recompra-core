import { useMemo, useState } from 'react';
import {
  Eye,
  Home,
  Package,
  Receipt,
  ShoppingCart,
  ChevronRight,
  CheckCircle2,
  AlertTriangle,
  Clock,
} from 'lucide-react';
import type {
  AppMirrorMetricItem,
  AppMirrorPurchaseEntry,
  UserAppMirrorPayload,
} from '../../functions/userAppMirrorRoutes.ts';

type MirrorMobileTab = 'home' | 'buy' | 'products' | 'history';

export interface UserAppMirrorPreviewProps {
  data: UserAppMirrorPayload;
  onInspectRecord: (record: Record<string, unknown>, title: string, subtitle?: string) => void;
}

function formatCurrencyBrl(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatShortDate(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
  });
}

function formatDateTimeBrt(iso: string | null): string {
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

function probabilityBandLabelPt(
  band: AppMirrorMetricItem['probability_band'],
): string | null {
  if (band === 'high_certainty') return 'Alta certeza';
  if (band === 'worth_checking') return 'Vale conferir';
  if (band === 'low') return 'Baixa';
  return null;
}

function urgencyLabelPt(status: AppMirrorMetricItem['urgency_status']): string {
  if (status === 'buy_now') return 'Repor agora';
  if (status === 'soon') return 'Acabando';
  if (status === 'inactive') return 'Inativo';
  return 'Em dia';
}

function urgencyToneClass(status: AppMirrorMetricItem['urgency_status']): string {
  if (status === 'buy_now') return 'text-rose-700 bg-rose-50 border-rose-200';
  if (status === 'soon') return 'text-amber-800 bg-amber-50 border-amber-200';
  if (status === 'inactive') return 'text-slate-500 bg-slate-100 border-slate-200';
  return 'text-emerald-700 bg-emerald-50 border-emerald-200';
}

function feedbackLabelPt(action: string | null): string | null {
  if (!action) return null;
  const norm = action.toLowerCase();
  if (norm === 'quero_comprar') return 'Feedback: Quero comprar';
  if (norm === 'ainda_tenho') return 'Feedback: Ainda tenho';
  if (norm === 'agora_nao') return 'Feedback: Agora não';
  if (norm === 'acabou_antes') return 'Feedback: Acabou antes';
  if (norm === 'nao_tenho_interesse') return 'Feedback: Sem interesse';
  return `Feedback: ${action}`;
}

function buildMetricInspectionPayload(
  item: AppMirrorMetricItem,
  houseHorizonDays: number | null,
): Record<string, unknown> {
  return {
    ...item.raw,
    _mirror_diagnostico: {
      origem_previsao: item.prediction_origin,
      urgencia: item.urgency_status,
      probabilidade_recompra: item.repurchase_probability,
      probabilidade_recompra_pct: formatProbabilityPct(item.repurchase_probability),
      faixa_probabilidade: item.probability_band,
      horizonte_casa_dias: item.house_trip_horizon_days ?? houseHorizonDays,
      escada_agora_nao:
        item.agora_nao_consecutive_votes > 0
          ? `${item.agora_nao_consecutive_votes}/3`
          : '0/3',
      soneca_ate_brt: item.snoozed_until ? `${formatDateTimeBrt(item.snoozed_until)} BRT` : null,
      comodo_normalizado: item.onde_guardamos_efetivo,
      ciclo_medio_dias: item.ciclo_medio_dias,
      dias_ate_proxima_compra: item.days_until_next,
      feedback_aplicado: item.manual_feedback,
      feedback_atualizado_brt: item.feedback_updated_at
        ? `${formatDateTimeBrt(item.feedback_updated_at)} BRT`
        : null,
      preferencia_excluido_da_casa: item.preference_excluded,
      preferencia_ciclo_customizado: item.preference_custom_cycle_days,
      preferencia_item_esporadico: item.preference_is_spot,
    },
  };
}

export function UserAppMirrorPreview({ data, onInspectRecord }: UserAppMirrorPreviewProps) {
  const [activeTab, setActiveTab] = useState<MirrorMobileTab>('home');
  const [selectedRoom, setSelectedRoom] = useState<string>('ALL');

  const buyNowAndSoonItems = useMemo(() => {
    return data.metrics.filter((m) => {
      const isUrgent = m.urgency_status === 'buy_now' || m.urgency_status === 'soon';
      if (!isUrgent) return false;
      if (selectedRoom !== 'ALL' && m.onde_guardamos_efetivo !== selectedRoom) return false;
      return true;
    });
  }, [data.metrics, selectedRoom]);

  const productsByRoom = useMemo(() => {
    const map = new Map<string, AppMirrorMetricItem[]>();
    for (const item of data.metrics) {
      if (selectedRoom !== 'ALL' && item.onde_guardamos_efetivo !== selectedRoom) continue;
      const list = map.get(item.onde_guardamos_efetivo) ?? [];
      list.push(item);
      map.set(item.onde_guardamos_efetivo, list);
    }
    return Array.from(map.entries());
  }, [data.metrics, selectedRoom]);

  const healthColor =
    data.counts.house_health_score >= 75
      ? 'text-emerald-700'
      : data.counts.house_health_score >= 45
        ? 'text-amber-700'
        : 'text-rose-700';

  const handleOpenRoom = (room: string) => {
    setSelectedRoom(room);
    setActiveTab('buy');
  };

  return (
    <div className="mx-auto w-full max-w-[392px]">
      <div className="overflow-hidden rounded-[28px] border-2 border-slate-800 bg-slate-50 shadow-lg">
        {/* Topo fixo do simulador (somente leitura) */}
        <div className="bg-slate-900 px-4 py-2.5 text-white">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="inline-flex items-center gap-1.5 font-medium text-emerald-300">
              <Eye className="h-3.5 w-3.5" />
              Espelho Read-Only
            </span>
            <span className="truncate font-mono text-[10px] text-slate-300">
              {data.user.display_name}
            </span>
          </div>
        </div>

        {/* Viewport rolável do aparelho */}
        <div className="h-[580px] overflow-y-auto px-3.5 py-3.5 space-y-3">
          {activeTab === 'home' && (
            <>
              {/* Card Saúde do Estoque */}
              <div className="rounded-xl border border-slate-200 bg-white p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-[11px] font-medium text-slate-500">Saúde da Casa</div>
                    <div className={`mt-0.5 text-2xl font-bold tabular-nums ${healthColor}`}>
                      {data.counts.house_health_score}%
                    </div>
                  </div>
                  <div className="text-right text-[11px] text-slate-500 tabular-nums">
                    <div>{data.counts.metrics_real_history} histórico real</div>
                    <div>{data.counts.metrics_basal_v6} basal v6</div>
                    <div className="font-semibold text-slate-700">
                      Horizonte H:{' '}
                      {data.counts.house_trip_horizon_days !== null
                        ? `${data.counts.house_trip_horizon_days}d`
                        : '—'}
                    </div>
                  </div>
                </div>
                <div className="mt-2.5 grid grid-cols-3 gap-2 border-t border-slate-100 pt-2.5 text-center">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedRoom('ALL');
                      setActiveTab('buy');
                    }}
                    className="rounded-lg bg-rose-50 px-2 py-1.5 text-left transition-colors hover:bg-rose-100"
                  >
                    <div className="text-[10px] font-medium text-rose-700">Repor agora</div>
                    <div className="text-base font-bold text-rose-800 tabular-nums">
                      {data.counts.buy_now}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedRoom('ALL');
                      setActiveTab('buy');
                    }}
                    className="rounded-lg bg-amber-50 px-2 py-1.5 text-left transition-colors hover:bg-amber-100"
                  >
                    <div className="text-[10px] font-medium text-amber-800">Acabando</div>
                    <div className="text-base font-bold text-amber-900 tabular-nums">
                      {data.counts.soon}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedRoom('ALL');
                      setActiveTab('products');
                    }}
                    className="rounded-lg bg-emerald-50 px-2 py-1.5 text-left transition-colors hover:bg-emerald-100"
                  >
                    <div className="text-[10px] font-medium text-emerald-700">Em dia</div>
                    <div className="text-base font-bold text-emerald-800 tabular-nums">
                      {data.counts.not_needed}
                    </div>
                  </button>
                </div>
              </div>

              {/* Mapa Visual de Estoque por Cômodo */}
              <div className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-2.5">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-semibold text-slate-900">Estoque por Cômodo</h4>
                  <span className="text-[10px] text-slate-500">Toque para filtrar</span>
                </div>
                {data.rooms_summary.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    Nenhuma previsão ativa gerada para este usuário ainda.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {data.rooms_summary.map((room) => {
                      const activeTotal = Math.max(
                        1,
                        room.ok_count + room.soon_count + room.buy_now_count,
                      );
                      const okPct = Math.round((room.ok_count / activeTotal) * 100);
                      const soonPct = Math.round((room.soon_count / activeTotal) * 100);
                      const buyPct = Math.max(0, 100 - okPct - soonPct);
                      return (
                        <button
                          key={room.room}
                          type="button"
                          onClick={() => handleOpenRoom(room.room)}
                          className="w-full rounded-lg border border-slate-200/80 bg-slate-50/70 px-2.5 py-2 text-left transition-colors hover:border-slate-300 hover:bg-slate-100/70"
                        >
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-slate-900">{room.room}</span>
                            <span className="flex items-center gap-1 text-[11px] text-slate-600 tabular-nums">
                              {room.buy_now_count > 0 && (
                                <span className="font-semibold text-rose-700">
                                  {room.buy_now_count} repor
                                </span>
                              )}
                              {room.buy_now_count > 0 && ' · '}
                              {room.total} itens
                              <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                            </span>
                          </div>
                          <div className="mt-1.5 flex h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
                            {okPct > 0 && (
                              <div
                                className="h-full bg-emerald-500"
                                style={{ width: `${okPct}%` }}
                              />
                            )}
                            {soonPct > 0 && (
                              <div
                                className="h-full bg-amber-400"
                                style={{ width: `${soonPct}%` }}
                              />
                            )}
                            {buyPct > 0 && (
                              <div
                                className="h-full bg-rose-500"
                                style={{ width: `${buyPct}%` }}
                              />
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Prioridades imediatas */}
              <div className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-semibold text-slate-900">Prioridades de Hoje</h4>
                  <span className="text-[10px] text-slate-500">Clique para explicar cálculo</span>
                </div>
                {data.metrics.filter((m) => m.urgency_status === 'buy_now').slice(0, 5).length === 0 ? (
                  <p className="flex items-center gap-1.5 text-xs text-emerald-700">
                    <CheckCircle2 className="h-4 w-4" />
                    Nenhum item crítico para reposição imediata.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {data.metrics
                      .filter((m) => m.urgency_status === 'buy_now')
                      .slice(0, 5)
                      .map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() =>
                            onInspectRecord(
                              buildMetricInspectionPayload(item, data.counts.house_trip_horizon_days),
                              item.display_name,
                              `${item.product_type_key} · ${item.onde_guardamos_efetivo}`,
                            )
                          }
                          className="flex w-full items-center justify-between gap-2 py-2 text-left hover:bg-slate-50"
                        >
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium text-slate-900">
                              {item.display_name}
                            </div>
                            <div className="text-[10px] text-slate-500 tabular-nums">
                              {item.onde_guardamos_efetivo} ·{' '}
                              {item.prediction_origin === 'real_history' ? 'Histórico' : 'Basal v6'}
                              {item.ciclo_medio_dias ? ` · ciclo ${item.ciclo_medio_dias}d` : ''}
                              {item.agora_nao_consecutive_votes > 0
                                ? ` · escada ${item.agora_nao_consecutive_votes}/3`
                                : ''}
                            </div>
                          </div>
                          <div className="shrink-0 text-right tabular-nums">
                            <div className="text-[11px] font-semibold text-rose-700">
                              {item.repurchase_probability !== null
                                ? formatProbabilityPct(item.repurchase_probability)
                                : item.days_until_next !== null
                                  ? `${item.days_until_next}d`
                                  : 'agora'}
                            </div>
                            {probabilityBandLabelPt(item.probability_band) && (
                              <div className="text-[9px] text-slate-500">
                                {probabilityBandLabelPt(item.probability_band)}
                              </div>
                            )}
                          </div>
                        </button>
                      ))}
                  </div>
                )}
              </div>
            </>
          )}

          {activeTab === 'buy' && (
            <>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-semibold text-slate-900">Lista de Reposição</h4>
                  <p className="text-[11px] text-slate-500 tabular-nums">
                    {buyNowAndSoonItems.length} itens urgentes ou acabando
                  </p>
                </div>
                {selectedRoom !== 'ALL' && (
                  <button
                    type="button"
                    onClick={() => setSelectedRoom('ALL')}
                    className="text-[11px] font-medium text-emerald-700 hover:underline"
                  >
                    Ver todos ({selectedRoom})
                  </button>
                )}
              </div>

              <div className="flex gap-1.5 overflow-x-auto pb-1">
                <button
                  type="button"
                  onClick={() => setSelectedRoom('ALL')}
                  className={`shrink-0 rounded-md border px-2 py-1 text-[11px] font-medium ${
                    selectedRoom === 'ALL'
                      ? 'border-slate-900 bg-slate-900 text-white'
                      : 'border-slate-200 bg-white text-slate-700'
                  }`}
                >
                  Todos
                </button>
                {data.rooms_summary.map((r) => (
                  <button
                    key={r.room}
                    type="button"
                    onClick={() => setSelectedRoom(r.room)}
                    className={`shrink-0 rounded-md border px-2 py-1 text-[11px] font-medium ${
                      selectedRoom === r.room
                        ? 'border-slate-900 bg-slate-900 text-white'
                        : 'border-slate-200 bg-white text-slate-700'
                    }`}
                  >
                    {r.room}
                  </button>
                ))}
              </div>

              {buyNowAndSoonItems.length === 0 ? (
                <div className="rounded-xl border border-slate-200 bg-white p-4 text-center text-xs text-slate-500">
                  Nenhum item em alerta para este filtro.
                </div>
              ) : (
                <div className="space-y-2">
                  {buyNowAndSoonItems.map((item) => {
                    const fbText = feedbackLabelPt(item.manual_feedback);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() =>
                          onInspectRecord(
                            buildMetricInspectionPayload(item, data.counts.house_trip_horizon_days),
                            item.display_name,
                            `${item.product_type_key} · ${item.onde_guardamos_efetivo}`,
                          )
                        }
                        className="w-full rounded-xl border border-slate-200 bg-white p-3 text-left transition-colors hover:border-slate-300"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-slate-900">
                              {item.display_name}
                            </div>
                            <div className="mt-0.5 text-[11px] text-slate-500">
                              {item.onde_guardamos_efetivo} ·{' '}
                              {item.prediction_origin === 'real_history'
                                ? `Histórico (${item.total_purchases}x)`
                                : 'Basal v6'}
                            </div>
                          </div>
                          <span
                            className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${urgencyToneClass(item.urgency_status)}`}
                          >
                            {urgencyLabelPt(item.urgency_status)}
                          </span>
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-100 pt-1.5 text-[10px] text-slate-600 tabular-nums">
                          {item.repurchase_probability !== null && (
                            <span className="font-semibold text-slate-900">
                              Prob.: {formatProbabilityPct(item.repurchase_probability)}
                              {probabilityBandLabelPt(item.probability_band)
                                ? ` (${probabilityBandLabelPt(item.probability_band)})`
                                : ''}
                            </span>
                          )}
                          <span className="inline-flex items-center gap-1">
                            <Clock className="h-3 w-3 text-slate-400" />
                            Ciclo: {item.ciclo_medio_dias ? `${item.ciclo_medio_dias}d` : '—'}
                          </span>
                          <span>
                            Restante:{' '}
                            {item.days_until_next !== null ? `${item.days_until_next}d` : '—'}
                          </span>
                          {fbText && (
                            <span className="font-medium text-indigo-700">{fbText}</span>
                          )}
                          {item.agora_nao_consecutive_votes > 0 && (
                            <span className="font-mono font-semibold text-amber-700">
                              Escada {item.agora_nao_consecutive_votes}/3
                            </span>
                          )}
                          {item.snoozed_until && (
                            <span className="font-mono text-indigo-700">
                              Soneca até {formatDateTimeBrt(item.snoozed_until)} BRT
                            </span>
                          )}
                          {item.preference_custom_cycle_days && (
                            <span className="font-medium text-emerald-700">
                              Ciclo manual: {item.preference_custom_cycle_days}d
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {activeTab === 'products' && (
            <>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-semibold text-slate-900">Prateleiras da Casa</h4>
                  <p className="text-[11px] text-slate-500 tabular-nums">
                    {data.counts.metrics_total} itens rastreados em {data.rooms_summary.length}{' '}
                    cômodos
                  </p>
                </div>
                {selectedRoom !== 'ALL' && (
                  <button
                    type="button"
                    onClick={() => setSelectedRoom('ALL')}
                    className="text-[11px] font-medium text-emerald-700 hover:underline"
                  >
                    Limpar cômodo
                  </button>
                )}
              </div>

              {productsByRoom.length === 0 ? (
                <div className="rounded-xl border border-slate-200 bg-white p-4 text-center text-xs text-slate-500">
                  Sem itens para exibir.
                </div>
              ) : (
                <div className="space-y-3">
                  {productsByRoom.map(([room, items]) => (
                    <div key={room} className="rounded-xl border border-slate-200 bg-white p-3">
                      <div className="flex items-center justify-between border-b border-slate-100 pb-1.5">
                        <span className="text-xs font-semibold text-slate-900">{room}</span>
                        <span className="text-[10px] font-mono text-slate-500 tabular-nums">
                          {items.length}
                        </span>
                      </div>
                      <div className="divide-y divide-slate-100">
                        {items.slice(0, 25).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() =>
                              onInspectRecord(
                                buildMetricInspectionPayload(item, data.counts.house_trip_horizon_days),
                                item.display_name,
                                `${item.product_type_key} · ${room}`,
                              )
                            }
                            className="flex w-full items-center justify-between gap-2 py-2 text-left hover:bg-slate-50"
                          >
                            <div className="min-w-0">
                              <div className="truncate text-xs font-medium text-slate-900">
                                {item.display_name}
                              </div>
                              <div className="text-[10px] text-slate-500 tabular-nums">
                                {item.prediction_origin === 'real_history' ? 'NF real' : 'Basal v6'}
                                {item.repurchase_probability !== null
                                  ? ` · ${formatProbabilityPct(item.repurchase_probability)}`
                                  : ''}
                                {item.ciclo_medio_dias ? ` · ${item.ciclo_medio_dias}d` : ''}
                                {item.agora_nao_consecutive_votes > 0
                                  ? ` · escada ${item.agora_nao_consecutive_votes}/3`
                                  : ''}
                                {item.snoozed_until
                                  ? ` · soneca ${formatShortDate(item.snoozed_until)}`
                                  : ''}
                                {item.preference_excluded ? ' · excluído' : ''}
                              </div>
                            </div>
                            <span
                              className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${urgencyToneClass(item.urgency_status)}`}
                            >
                              {urgencyLabelPt(item.urgency_status)}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {activeTab === 'history' && (
            <>
              <div>
                <h4 className="text-xs font-semibold text-slate-900">Histórico de Notas Fiscais</h4>
                <p className="text-[11px] text-slate-500 tabular-nums">
                  {data.recent_compras.length} notas recentes · toque para auditar
                </p>
              </div>
              {data.recent_compras.length === 0 ? (
                <div className="rounded-xl border border-slate-200 bg-white p-4 text-center text-xs text-slate-500">
                  Este usuário ainda não possui notas fiscais importadas.
                </div>
              ) : (
                <div className="space-y-2">
                  {data.recent_compras.map((nf: AppMirrorPurchaseEntry) => (
                    <button
                      key={nf.id}
                      type="button"
                      onClick={() =>
                        onInspectRecord(
                          nf.raw,
                          nf.estabelecimento,
                          `${nf.id} · ${formatShortDate(nf.data_emissao)}`,
                        )
                      }
                      className="w-full rounded-xl border border-slate-200 bg-white p-3 text-left transition-colors hover:border-slate-300"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-slate-900">
                            {nf.estabelecimento}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                            {formatShortDate(nf.data_emissao)} · {nf.total_itens} itens ·{' '}
                            {nf.source}
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-xs font-semibold text-slate-900 tabular-nums">
                          {formatCurrencyBrl(nf.valor_total)}
                        </span>
                      </div>
                      {nf.sefaz_fiscal_source && (
                        <div className="mt-1.5 flex items-center gap-1 text-[10px] text-emerald-700">
                          <AlertTriangle className="h-3 w-3 hidden" />
                          <span>Enriquecida via {nf.sefaz_fiscal_source}</span>
                        </div>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        {/* Barra de navegação inferior simulando o App Mobile */}
        <div className="grid grid-cols-4 border-t border-slate-200 bg-white">
          {(
            [
              { id: 'home', label: 'Início', icon: Home },
              { id: 'buy', label: 'Comprar', icon: ShoppingCart },
              { id: 'products', label: 'Produtos', icon: Package },
              { id: 'history', label: 'Histórico', icon: Receipt },
            ] as const
          ).map(({ id, label, icon: Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`flex flex-col items-center justify-center gap-0.5 py-2.5 text-[11px] font-medium transition-colors ${
                  active ? 'text-emerald-700' : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <Icon className="h-4 w-4" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
