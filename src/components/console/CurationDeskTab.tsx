import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, Search, Sparkles, X } from 'lucide-react';
import {
  buildCanonicalProductTypeKey,
  buildSubcategoriesByMacroMap,
  OFFICIAL_CATEGORIA_MACRO_LIST,
  OFFICIAL_STORAGE_LOCATIONS,
  resolveSyncedCurationTaxonomy,
} from '../../engines/taxonomy.ts';
import type { CatalogMasterRow, GovernanceOverviewData } from './types.ts';

type CurationFilter = 'pending' | 'manual' | 'all';

interface CurationDeskTabProps {
  overview: GovernanceOverviewData | null;
  apiToken: string;
  initialItem: CatalogMasterRow | null;
  onClearInitialItem: () => void;
  onAuthFailure: (response: Response) => Promise<void>;
  onSaved: () => void;
}

interface CurationDraft {
  categoria_macro: string;
  subcategoria: string;
  produto_generico: string;
  product_type_label: string;
  product_type_key: string;
  onde_guardamos_efetivo: string;
  keyEditedManually: boolean;
}

export function CurationDeskTab({
  overview,
  apiToken,
  initialItem,
  onClearInitialItem,
  onAuthFailure,
  onSaved,
}: CurationDeskTabProps) {
  const [filter, setFilter] = useState<CurationFilter>('pending');
  const [search, setSearch] = useState<string>('');
  const [feedbackLine, setFeedbackLine] = useState<string | null>(null);

  const [selectedItem, setSelectedItem] = useState<CatalogMasterRow | null>(null);
  const [draft, setDraft] = useState<CurationDraft>({
    categoria_macro: '',
    subcategoria: '',
    produto_generico: '',
    product_type_label: '',
    product_type_key: '',
    onde_guardamos_efetivo: '',
    keyEditedManually: false,
  });
  const [suggesting, setSuggesting] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [modalHint, setModalHint] = useState<string | null>(null);

  const subcategoriesByMacro = useMemo(() => {
    const entries: Array<{ categoria_macro: string; subcategoria: string }> = [];
    for (const macroNode of overview?.taxonomy.macros ?? []) {
      for (const sub of macroNode.subcategorias) {
        entries.push({ categoria_macro: macroNode.categoria_macro, subcategoria: sub.nome });
      }
    }
    return buildSubcategoriesByMacroMap(entries);
  }, [overview]);

  const storageLocations = useMemo<string[]>(() => {
    const locs = (overview?.taxonomy.locations ?? []).map((l) => l.comodo);
    return locs.length > 0 ? locs : [...OFFICIAL_STORAGE_LOCATIONS];
  }, [overview]);

  const buildHeaders = useCallback(
    (includeJson = false): Record<string, string> => {
      const headers: Record<string, string> = {};
      if (includeJson) headers['Content-Type'] = 'application/json';
      const trimmed = apiToken.trim();
      if (trimmed) headers.Authorization = `Bearer ${trimmed}`;
      return headers;
    },
    [apiToken],
  );

  const openModal = useCallback(
    (item: CatalogMasterRow) => {
      const synced = resolveSyncedCurationTaxonomy({
        categoria_macro: item.categoria_macro,
        subcategoria: item.subcategoria,
        produto_generico: item.produto_generico,
        product_type_key: item.product_type_key,
        subcategoriesByMacro,
      });

      const genericVal = synced.produto_generico || item.produto_generico || '';
      const labelVal = item.product_type_label || genericVal;
      const derivedKey =
        synced.product_type_key ||
        buildCanonicalProductTypeKey(synced.subcategoria, genericVal) ||
        item.product_type_key ||
        '';
      const validLoc = storageLocations.includes(item.onde_guardamos_efetivo)
        ? item.onde_guardamos_efetivo
        : '';

      setSelectedItem(item);
      setDraft({
        categoria_macro: synced.categoria_macro,
        subcategoria: synced.subcategoria,
        produto_generico: genericVal,
        product_type_label: labelVal,
        product_type_key: derivedKey,
        onde_guardamos_efetivo: validLoc,
        keyEditedManually: false,
      });
      setModalError(null);
      setModalHint(null);
    },
    [storageLocations, subcategoriesByMacro],
  );

  useEffect(() => {
    if (initialItem) {
      openModal(initialItem);
      onClearInitialItem();
    }
  }, [initialItem, openModal, onClearInitialItem]);

  const closeModal = useCallback(() => {
    if (saving || suggesting) return;
    setSelectedItem(null);
    setModalError(null);
    setModalHint(null);
  }, [saving, suggesting]);

  useEffect(() => {
    if (!selectedItem) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeModal();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedItem, closeModal]);

  const allItems = overview?.datasets.catalog_master ?? [];
  const pendingCount = useMemo(() => allItems.filter((i) => i.needs_review).length, [allItems]);
  const manualCount = useMemo(() => allItems.filter((i) => i.manual_override).length, [allItems]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allItems.filter((item) => {
      if (filter === 'pending' && !item.needs_review) return false;
      if (filter === 'manual' && !item.manual_override) return false;
      if (!q) return true;
      const haystack = [
        item.descricao,
        item.descricao_original,
        item.gtin,
        item.produto_generico,
        item.product_type_key,
        item.product_type_label,
        item.categoria_macro,
        item.subcategoria,
        item.onde_guardamos_efetivo,
        item.id,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [allItems, filter, search]);

  const availableSubcategories = useMemo<string[]>(() => {
    if (!draft.categoria_macro) return [];
    const list = (subcategoriesByMacro as Record<string, string[]>)[draft.categoria_macro] ?? [];
    if (draft.subcategoria && !list.includes(draft.subcategoria)) {
      return [draft.subcategoria, ...list];
    }
    return list;
  }, [draft.categoria_macro, draft.subcategoria, subcategoriesByMacro]);

  const handleMacroChange = (nextMacro: string) => {
    const subs = (subcategoriesByMacro as Record<string, string[]>)[nextMacro] ?? [];
    const nextSub = subs.includes(draft.subcategoria) ? draft.subcategoria : (subs[0] ?? '');
    setDraft((prev) => ({
      ...prev,
      categoria_macro: nextMacro,
      subcategoria: nextSub,
      product_type_key: prev.keyEditedManually
        ? prev.product_type_key
        : buildCanonicalProductTypeKey(nextSub, prev.produto_generico) || prev.product_type_key,
    }));
    setModalError(null);
  };

  const handleSubChange = (nextSub: string) => {
    setDraft((prev) => ({
      ...prev,
      subcategoria: nextSub,
      product_type_key: prev.keyEditedManually
        ? prev.product_type_key
        : buildCanonicalProductTypeKey(nextSub, prev.produto_generico) || prev.product_type_key,
    }));
    setModalError(null);
  };

  const handleGenericChange = (nextGeneric: string) => {
    setDraft((prev) => {
      const labelWasSynced = !prev.product_type_label || prev.product_type_label === prev.produto_generico;
      return {
        ...prev,
        produto_generico: nextGeneric,
        product_type_label: labelWasSynced ? nextGeneric : prev.product_type_label,
        product_type_key: prev.keyEditedManually
          ? prev.product_type_key
          : buildCanonicalProductTypeKey(prev.subcategoria, nextGeneric) || prev.product_type_key,
      };
    });
    setModalError(null);
  };

  const handleSuggestWithAi = async () => {
    if (!selectedItem) return;
    setSuggesting(true);
    setModalError(null);
    setModalHint(null);
    try {
      const res = await fetch('/api/admin/curation/suggest', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({
          id: selectedItem.id,
          descricao: selectedItem.descricao_original || selectedItem.descricao,
          descricao_original: selectedItem.descricao_original || null,
          nome: selectedItem.descricao,
          ean: selectedItem.gtin || null,
          marca: selectedItem.marca || null,
          ncm: selectedItem.ncm || null,
          gpc: selectedItem.gpc || null,
          subcategorias_por_categoria: subcategoriesByMacro,
        }),
      });

      const rawText = await res.text();
      type SuggestApiResponse = {
        ok?: boolean;
        suggestion?: {
          categoria_macro?: string;
          subcategoria?: string;
          produto_generico?: string;
          product_type_key?: string;
          product_type_label?: string;
          onde_guardamos_efetivo?: string;
        };
        error?: { code?: string; message?: string };
      };
      let data: SuggestApiResponse | null = null;

      if (rawText.trim().length > 0) {
        try {
          data = JSON.parse(rawText) as SuggestApiResponse;
        } catch {
          data = null;
        }
      }

      const cleanRawSnippet = rawText
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 220);
      const serverDetail =
        data?.error?.message?.trim() ||
        cleanRawSnippet ||
        res.statusText ||
        'Resposta inválida do servidor.';

      if (res.status === 401 || res.status === 403) {
        if (!data?.error?.code || !data.error.code.startsWith('GEMINI_')) {
          await onAuthFailure(res);
        }
        setModalError(`Erro [${res.status}]: ${serverDetail}`);
        return;
      }

      if (!res.ok || !data?.ok || !data.suggestion) {
        setModalError(`Erro [${res.status}]: ${serverDetail}`);
        return;
      }

      const synced = resolveSyncedCurationTaxonomy({
        categoria_macro: data.suggestion.categoria_macro ?? '',
        subcategoria: data.suggestion.subcategoria ?? '',
        produto_generico: data.suggestion.produto_generico ?? '',
        product_type_key: data.suggestion.product_type_key ?? '',
        subcategoriesByMacro,
      });
      const generic = synced.produto_generico || data.suggestion.produto_generico || '';
      const key =
        synced.product_type_key ||
        buildCanonicalProductTypeKey(synced.subcategoria, generic) ||
        data.suggestion.product_type_key ||
        '';

      setDraft({
        categoria_macro: synced.categoria_macro,
        subcategoria: synced.subcategoria,
        produto_generico: generic,
        product_type_label: data.suggestion.product_type_label || generic,
        product_type_key: key,
        onde_guardamos_efetivo:
          data.suggestion.onde_guardamos_efetivo &&
          storageLocations.includes(data.suggestion.onde_guardamos_efetivo)
            ? data.suggestion.onde_guardamos_efetivo
            : draft.onde_guardamos_efetivo,
        keyEditedManually: false,
      });
      setModalHint('Sugestão preenchida pelo Gemini. Revise os 5 níveis e clique em Salvar.');
    } catch (error) {
      const detail =
        error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : 'Erro de rede desconhecido.';
      setModalError(`Erro [rede]: ${detail}`);
    } finally {
      setSuggesting(false);
    }
  };

  const handleSave = async () => {
    if (!selectedItem) return;
    const macro = draft.categoria_macro.trim();
    const sub = draft.subcategoria.trim();
    const generico = draft.produto_generico.trim();
    const label = draft.product_type_label.trim() || generico;
    const key = draft.product_type_key.trim() || buildCanonicalProductTypeKey(sub, generico);
    const local = draft.onde_guardamos_efetivo.trim();

    if (!macro || !sub || !generico || !key || !local) {
      setModalError('Preencha todas as 5 dimensões taxonômicas e o local onde guardamos.');
      return;
    }

    setSaving(true);
    setModalError(null);
    setModalHint(null);
    try {
      const res = await fetch('/api/admin/curation/item', {
        method: 'PATCH',
        headers: buildHeaders(true),
        body: JSON.stringify({
          collection_path: 'global_products_catalog',
          doc_id: selectedItem.id,
          categoria_macro: macro,
          subcategoria: sub,
          produto_generico: generico,
          product_type_key: key,
          product_type_label: label,
          comodo: local,
        }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        propagation?: { users_synced?: number; expanded_items_updated?: number };
        error?: { message?: string };
      };
      if (!res.ok || !data.ok) {
        setModalError(data.error?.message ?? 'Não foi possível salvar a curadoria.');
        return;
      }

      const syncedUsers = data.propagation?.users_synced ?? 0;
      const expandedUpdated = data.propagation?.expanded_items_updated ?? 0;
      setFeedbackLine(
        syncedUsers > 0
          ? `"${generico}" salvo com manual_override: true · ${expandedUpdated} itens atualizados em ${syncedUsers} ${syncedUsers === 1 ? 'usuário' : 'usuários'}.`
          : `"${generico}" salvo com manual_override: true no catálogo global.`,
      );
      setSelectedItem(null);
      onSaved();
    } catch {
      setModalError('Falha de comunicação ao salvar a curadoria.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="font-display text-xl font-bold tracking-tight text-slate-900">
            Mesa de Curadoria (5 Dimensões)
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Curadoria soberana gravada com <code className="font-mono text-slate-700">manual_override: true</code> e propagação imediata para os usuários ativos.
          </p>
        </div>

        <div className="flex items-center gap-4 text-xs text-slate-500 tabular-nums">
          <span>
            <strong className="font-semibold text-amber-700">{pendingCount}</strong> pendentes
          </span>
          <span aria-hidden="true" className="text-slate-300">·</span>
          <span>
            <strong className="font-semibold text-emerald-700">{manualCount}</strong> curados manualmente
          </span>
          <span aria-hidden="true" className="text-slate-300">·</span>
          <span>
            <strong className="font-semibold text-slate-900">{allItems.length}</strong> total
          </span>
        </div>
      </div>

      {feedbackLine && (
        <div className="flex items-center justify-between gap-4 rounded-lg border border-emerald-200 bg-emerald-50/70 px-4 py-2.5 text-xs text-emerald-950">
          <span>{feedbackLine}</span>
          <button
            type="button"
            onClick={() => setFeedbackLine(null)}
            className="font-medium text-emerald-800 hover:text-emerald-950 cursor-pointer"
          >
            Fechar
          </button>
        </div>
      )}

      {/* Filtros rápidos + busca */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1 sm:max-w-md">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar por descrição do cupom, EAN ou product_type_key..."
            aria-label="Buscar na Mesa de Curadoria"
            className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
          />
        </div>

        <div className="flex items-center gap-2">
          <div
            role="group"
            aria-label="Filtros da Mesa de Curadoria"
            className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5"
          >
            {(
              [
                { id: 'pending', label: 'Pendentes / Anomalias' },
                { id: 'manual', label: 'Curados manualmente' },
                { id: 'all', label: 'Todos' },
              ] as const
            ).map((btn) => (
              <button
                key={btn.id}
                type="button"
                onClick={() => setFilter(btn.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  filter === btn.id
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {btn.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={onSaved}
            aria-label="Recarregar fila"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900 cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Tabela das 5 dimensões */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        {filteredItems.length === 0 ? (
          <div className="px-6 py-14 text-center text-sm text-slate-500">
            Nenhum item encontrado neste filtro.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                  <th className="py-3 pl-5 pr-3">1. SKU / Cupom + EAN</th>
                  <th className="px-3 py-3">2. Produto Genérico</th>
                  <th className="px-3 py-3">3. Tipo de Produto / product_type_key</th>
                  <th className="px-3 py-3">4. Categoria Macro & Subcategoria</th>
                  <th className="px-3 py-3">5. Onde Guardamos</th>
                  <th className="py-3 pl-3 pr-5 text-right">Situação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredItems.map((item) => (
                  <tr
                    key={item.id}
                    onClick={() => openModal(item)}
                    className="hover:bg-slate-50 cursor-pointer transition-colors"
                  >
                    <td className="py-3 pl-5 pr-3 max-w-[280px]">
                      <p className="font-medium text-slate-900 truncate">
                        {item.descricao_original || item.descricao}
                      </p>
                      <p className="mt-0.5 font-mono text-[11px] text-slate-400">
                        {item.gtin ? `EAN ${item.gtin}` : item.id}
                      </p>
                    </td>
                    <td className="px-3 py-3 font-medium text-slate-800 whitespace-nowrap">
                      {item.produto_generico || <span className="text-amber-700">Pendente</span>}
                    </td>
                    <td className="px-3 py-3">
                      <p className="text-slate-800 whitespace-nowrap">
                        {item.product_type_label || '—'}
                      </p>
                      <p className="mt-0.5 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                        {item.product_type_key || <span className="text-red-700">chave ausente</span>}
                      </p>
                    </td>
                    <td className="px-3 py-3">
                      <p className="text-slate-800 whitespace-nowrap">
                        {item.categoria_macro || <span className="text-amber-700">Sem categoria</span>}
                      </p>
                      <p className="mt-0.5 text-[11px] text-slate-500 whitespace-nowrap">
                        {item.subcategoria || '—'}
                      </p>
                    </td>
                    <td className="px-3 py-3 text-slate-700 whitespace-nowrap">
                      {item.onde_guardamos_efetivo || (
                        <span className="text-amber-700">Sem cômodo</span>
                      )}
                    </td>
                    <td className="py-3 pl-3 pr-5 text-right whitespace-nowrap font-medium">
                      {item.needs_review ? (
                        <span className={item.critical_anomaly ? 'text-red-700' : 'text-amber-700'}>
                          {item.critical_anomaly ? 'Anomalia crítica' : 'Pendente'}
                        </span>
                      ) : item.manual_override ? (
                        <span className="text-emerald-700">Curado manual</span>
                      ) : (
                        <span className="text-slate-500">Classificado IA</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal de curadoria em 5 dimensões */}
      {selectedItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
          onClick={closeModal}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="curation-desk-modal-title"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-xl rounded-xl border border-slate-200 bg-white shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <div>
                <h3
                  id="curation-desk-modal-title"
                  className="font-display text-base font-bold text-slate-900"
                >
                  Curadoria de Produto (5 Níveis)
                </h3>
                <p className="text-[11px] text-slate-500">
                  Salvar grava <code className="font-mono text-slate-700">manual_override: true</code> e propaga aos usuários.
                </p>
              </div>
              <button
                type="button"
                onClick={closeModal}
                disabled={saving || suggesting}
                aria-label="Fechar modal"
                className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-4 px-6 py-5 max-h-[75vh] overflow-y-auto">
              {/* Metadados somente leitura: descrição, gtin e gpc isolado */}
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 space-y-2">
                <div>
                  <p className="text-[11px] font-medium text-slate-500">Descrição original do cupom</p>
                  <p className="mt-0.5 text-sm font-semibold text-slate-900">
                    {selectedItem.descricao_original || selectedItem.descricao}
                  </p>
                </div>
                <div className="grid grid-cols-1 gap-2 border-t border-slate-200 pt-2 sm:grid-cols-2 text-xs">
                  <div>
                    <span className="text-slate-500">GTIN / EAN (somente leitura): </span>
                    <span className="font-mono text-slate-800">
                      {selectedItem.gtin || 'Não informado'}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">GPC isolado (somente leitura): </span>
                    <span className="text-slate-700">
                      {selectedItem.gpc || 'Não informado'}
                    </span>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="desk-categoria-macro"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Categoria Macro (11 oficiais)
                  </label>
                  <select
                    id="desk-categoria-macro"
                    value={draft.categoria_macro}
                    onChange={(e) => handleMacroChange(e.target.value)}
                    disabled={saving || suggesting}
                    className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                  >
                    <option value="">Selecione...</option>
                    {OFFICIAL_CATEGORIA_MACRO_LIST.map((macro) => (
                      <option key={macro} value={macro}>
                        {macro}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="desk-subcategoria"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Subcategoria
                  </label>
                  <select
                    id="desk-subcategoria"
                    value={draft.subcategoria}
                    onChange={(e) => handleSubChange(e.target.value)}
                    disabled={saving || suggesting || !draft.categoria_macro}
                    className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none disabled:bg-slate-50"
                  >
                    <option value="">Selecione...</option>
                    {availableSubcategories.map((sub) => (
                      <option key={sub} value={sub}>
                        {sub}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="desk-produto-generico"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Produto Genérico
                  </label>
                  <input
                    id="desk-produto-generico"
                    type="text"
                    value={draft.produto_generico}
                    onChange={(e) => handleGenericChange(e.target.value)}
                    disabled={saving || suggesting}
                    placeholder="Ex.: Biscoito de Arroz, Pera, Ketchup"
                    className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                  />
                </div>

                <div>
                  <label
                    htmlFor="desk-product-type-label"
                    className="block text-xs font-medium text-slate-700"
                  >
                    product_type_label
                  </label>
                  <input
                    id="desk-product-type-label"
                    type="text"
                    value={draft.product_type_label}
                    onChange={(e) => {
                      setDraft((prev) => ({ ...prev, product_type_label: e.target.value }));
                      setModalError(null);
                    }}
                    disabled={saving || suggesting}
                    placeholder="Rótulo exibido ao usuário"
                    className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="desk-product-type-key"
                    className="block text-xs font-medium text-slate-700"
                  >
                    product_type_key (editável)
                  </label>
                  <input
                    id="desk-product-type-key"
                    type="text"
                    value={draft.product_type_key}
                    onChange={(e) => {
                      setDraft((prev) => ({
                        ...prev,
                        product_type_key: e.target.value.toLowerCase().replace(/\s+/g, '_'),
                        keyEditedManually: true,
                      }));
                      setModalError(null);
                    }}
                    disabled={saving || suggesting}
                    placeholder="subcategoria_slug__produto_generico_slug"
                    className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                  />
                </div>

                <div>
                  <label
                    htmlFor="desk-onde-guardamos"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Onde Guardamos
                  </label>
                  <select
                    id="desk-onde-guardamos"
                    value={draft.onde_guardamos_efetivo}
                    onChange={(e) => {
                      setDraft((prev) => ({ ...prev, onde_guardamos_efetivo: e.target.value }));
                      setModalError(null);
                    }}
                    disabled={saving || suggesting}
                    className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                  >
                    <option value="">Selecione...</option>
                    {storageLocations.map((loc) => (
                      <option key={loc} value={loc}>
                        {loc}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {modalHint && <p className="text-xs text-emerald-700">{modalHint}</p>}
              {modalError && (
                <p role="alert" className="text-xs text-red-700">
                  {modalError}
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-slate-200 bg-slate-50/70 px-6 py-4 rounded-b-xl">
              <button
                type="button"
                onClick={() => void handleSuggestWithAi()}
                disabled={suggesting || saving}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{suggesting ? 'Consultando Gemini...' : 'Sugerir com IA'}</span>
              </button>

              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={saving || suggesting}
                className="inline-flex items-center justify-center rounded-lg bg-slate-900 px-5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
              >
                {saving ? 'Salvando e propagando...' : 'Salvar'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
