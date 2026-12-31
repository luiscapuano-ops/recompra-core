import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Download,
  Eye,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Smartphone,
  Sparkles,
  Undo2,
} from 'lucide-react';
import type {
  PromptAppTarget,
  PromptRegistryKey,
  PromptRegistryListReport,
  PromptRegistryRecord,
} from '../../services/promptRegistryService.ts';
import {
  exportRowsToCsv,
  exportRowsToJson,
  exportRowsToXlsxBlob,
} from '../../utils/tableExport.ts';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';
import { RecordDetailDrawer } from './RecordDetailDrawer.tsx';

export interface PromptRegistryTabProps {
  apiToken: string;
  adminEmail: string;
  onAuthFailure: (response: Response) => Promise<void>;
}

type AppFilter = 'all' | PromptAppTarget;

function buildAuthHeaders(apiToken: string, adminEmail: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const trimmedToken = apiToken.trim();
  if (trimmedToken) headers.Authorization = `Bearer ${trimmedToken}`;
  const trimmedEmail = adminEmail.trim();
  if (trimmedEmail) headers['X-Admin-Email'] = trimmedEmail;
  return headers;
}

function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

function formatDateTimePt(iso: string | null | undefined): string {
  if (!iso) return 'Padrão do código';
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

export function PromptRegistryTab({
  apiToken,
  adminEmail,
  onAuthFailure,
}: PromptRegistryTabProps) {
  const [report, setReport] = useState<PromptRegistryListReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  const [appFilter, setAppFilter] = useState<AppFilter>('all');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [selectedKey, setSelectedKey] = useState<PromptRegistryKey>('core_curation_classify');

  // Estado do editor
  const [draftSystem, setDraftSystem] = useState<string>('');
  const [draftUser, setDraftUser] = useState<string>('');
  const [draftNote, setDraftNote] = useState<string>('');
  const [saving, setSaving] = useState<boolean>(false);
  const [resetting, setResetting] = useState<boolean>(false);
  const [confirmReset, setConfirmReset] = useState<boolean>(false);
  const [rollingBackVersion, setRollingBackVersion] = useState<number | null>(null);
  const [showHistory, setShowHistory] = useState<boolean>(false);

  // Inspeção em 1 clique
  const [inspectedRecord, setInspectedRecord] = useState<{
    record: Record<string, unknown>;
    title?: string;
    subtitle?: string;
  } | null>(null);

  const loadPrompts = useCallback(
    async (force = false) => {
      setLoading(true);
      setError(null);
      try {
        const url = force ? '/api/admin/prompts?force=1' : '/api/admin/prompts';
        const res = await fetch(url, {
          headers: buildAuthHeaders(apiToken, adminEmail),
        });
        if (res.status === 401 || res.status === 403) {
          await onAuthFailure(res);
          return;
        }
        const parsed = await parseJsonResponseSafe<
          PromptRegistryListReport & { error?: { message?: string } | string }
        >(res, url, 'Não foi possível carregar o registro de prompts.');
        if (!parsed.ok) {
          setError(parsed.errorMessage);
          return;
        }
        if (!parsed.data.ok) {
          const msg =
            typeof parsed.data.error === 'string'
              ? parsed.data.error
              : parsed.data.error?.message ?? 'Resposta inválida ao consultar prompts.';
          setError(msg);
          return;
        }
        setReport(parsed.data);
      } catch (err) {
        setError(
          err instanceof Error
            ? `Erro de rede ao consultar registro de prompts: ${err.message}`
            : 'Erro de rede ao consultar registro de prompts.',
        );
      } finally {
        setLoading(false);
      }
    },
    [adminEmail, apiToken, onAuthFailure],
  );

  useEffect(() => {
    void loadPrompts(false);
  }, [loadPrompts]);

  const prompts = report?.prompts ?? [];

  const filteredPrompts = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return prompts.filter((p) => {
      if (appFilter !== 'all' && p.app !== appFilter) return false;
      if (!q) return true;
      const hay = `${p.title} ${p.prompt_key} ${p.model} ${p.description} ${p.source_module}`.toLowerCase();
      return hay.includes(q);
    });
  }, [appFilter, prompts, searchTerm]);

  const selectedPrompt: PromptRegistryRecord | null = useMemo(() => {
    if (prompts.length === 0) return null;
    return prompts.find((p) => p.prompt_key === selectedKey) ?? prompts[0] ?? null;
  }, [prompts, selectedKey]);

  // Sincroniza o editor quando muda o prompt selecionado ou após salvar/resetar
  useEffect(() => {
    if (!selectedPrompt) return;
    setDraftSystem(selectedPrompt.system_instruction);
    setDraftUser(selectedPrompt.user_template);
    setDraftNote('');
    setConfirmReset(false);
  }, [
    selectedPrompt?.prompt_key,
    selectedPrompt?.version,
    selectedPrompt?.updated_at,
    selectedPrompt?.system_instruction,
    selectedPrompt?.user_template,
  ]);

  const isDirty = useMemo(() => {
    if (!selectedPrompt) return false;
    return (
      draftSystem !== selectedPrompt.system_instruction ||
      draftUser !== selectedPrompt.user_template
    );
  }, [draftSystem, draftUser, selectedPrompt]);

  const validationError = useMemo(() => {
    if (draftSystem.trim().length < 10) {
      return 'System Instruction deve ter pelo menos 10 caracteres.';
    }
    if (draftUser.trim().length < 5) {
      return 'User Template deve ter pelo menos 5 caracteres.';
    }
    return null;
  }, [draftSystem, draftUser]);

  const replacePromptInState = (updated: PromptRegistryRecord) => {
    setReport((prev) => {
      if (!prev) return prev;
      const nextList = prev.prompts.map((p) =>
        p.prompt_key === updated.prompt_key ? updated : p,
      );
      const customCount = nextList.filter((p) => p.is_override).length;
      return {
        ...prev,
        generated_at: new Date().toISOString(),
        cached: false,
        summary: {
          ...prev.summary,
          custom_override_count: customCount,
          default_code_count: nextList.length - customCount,
        },
        prompts: nextList,
      };
    });
  };

  const handleSave = async () => {
    if (!selectedPrompt || validationError) return;
    setSaving(true);
    setFeedbackBanner(null);
    try {
      const url = `/api/admin/prompts/${encodeURIComponent(selectedPrompt.prompt_key)}`;
      const res = await fetch(url, {
        method: 'PUT',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          system_instruction: draftSystem,
          user_template: draftUser,
          ...(draftNote.trim() ? { note: draftNote.trim() } : {}),
        }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        prompt?: PromptRegistryRecord;
        error?: { message?: string };
      }>(res, url, 'Não foi possível salvar a nova versão do prompt.');
      if (!parsed.ok || !parsed.data.ok || !parsed.data.prompt) {
        setFeedbackBanner({
          kind: 'error',
          message: parsed.ok
            ? parsed.data.error?.message ?? 'Erro ao salvar prompt.'
            : parsed.errorMessage,
        });
        return;
      }
      replacePromptInState(parsed.data.prompt);
      setDraftNote('');
      setFeedbackBanner({
        kind: 'success',
        message: `Nova versão v${parsed.data.prompt.version} publicada com sucesso (cache invalidado imediatamente).`,
      });
    } catch (err) {
      setFeedbackBanner({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Erro de rede ao salvar prompt.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleResetToDefault = async () => {
    if (!selectedPrompt) return;
    setResetting(true);
    setFeedbackBanner(null);
    try {
      const url = `/api/admin/prompts/${encodeURIComponent(selectedPrompt.prompt_key)}/reset`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        prompt?: PromptRegistryRecord;
        error?: { message?: string };
      }>(res, url, 'Não foi possível restaurar o padrão do código.');
      if (!parsed.ok || !parsed.data.ok || !parsed.data.prompt) {
        setFeedbackBanner({
          kind: 'error',
          message: parsed.ok
            ? parsed.data.error?.message ?? 'Erro ao restaurar padrão.'
            : parsed.errorMessage,
        });
        return;
      }
      replacePromptInState(parsed.data.prompt);
      setConfirmReset(false);
      setFeedbackBanner({
        kind: 'success',
        message: `Prompt "${selectedPrompt.title}" restaurado para o padrão original do código.`,
      });
    } catch (err) {
      setFeedbackBanner({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Erro de rede ao restaurar padrão.',
      });
    } finally {
      setResetting(false);
    }
  };

  const handleRollbackVersion = async (targetVersion: number) => {
    if (!selectedPrompt) return;
    setRollingBackVersion(targetVersion);
    setFeedbackBanner(null);
    try {
      const url = `/api/admin/prompts/${encodeURIComponent(selectedPrompt.prompt_key)}/rollback`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ version: targetVersion }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        prompt?: PromptRegistryRecord;
        error?: { message?: string };
      }>(res, url, `Não foi possível restaurar a versão v${targetVersion}.`);
      if (!parsed.ok || !parsed.data.ok || !parsed.data.prompt) {
        setFeedbackBanner({
          kind: 'error',
          message: parsed.ok
            ? parsed.data.error?.message ?? 'Erro ao executar rollback.'
            : parsed.errorMessage,
        });
        return;
      }
      replacePromptInState(parsed.data.prompt);
      setFeedbackBanner({
        kind: 'success',
        message: `Rollback concluído: conteúdo da v${targetVersion} publicado como v${parsed.data.prompt.version}.`,
      });
    } catch (err) {
      setFeedbackBanner({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Erro de rede ao executar rollback.',
      });
    } finally {
      setRollingBackVersion(null);
    }
  };

  const handleExport = async (format: 'xlsx' | 'csv' | 'json') => {
    if (prompts.length === 0) return;
    const rows = prompts.map((p) => ({
      prompt_key: p.prompt_key,
      app: p.app,
      model: p.model,
      title: p.title,
      status: p.status_label,
      is_override: p.is_override,
      version: p.version,
      approx_tokens: p.approx_tokens,
      source_module: p.source_module,
      updated_at: p.updated_at ?? '',
      updated_by: p.updated_by ?? '',
      system_instruction: p.system_instruction,
      user_template: p.user_template,
    }));
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'json') {
      const content = exportRowsToJson({ collectionName: 'ai_prompt_registry', rows });
      triggerBlobDownload(
        new Blob([content], { type: 'application/json;charset=utf-8' }),
        `recompra-ai-prompts-${stamp}.json`,
      );
      return;
    }
    if (format === 'csv') {
      const content = exportRowsToCsv({ collectionName: 'ai_prompt_registry', rows });
      triggerBlobDownload(
        new Blob([content], { type: 'text/csv;charset=utf-8' }),
        `recompra-ai-prompts-${stamp}.csv`,
      );
      return;
    }
    const blob = await exportRowsToXlsxBlob({ collectionName: 'ai_prompt_registry', rows });
    triggerBlobDownload(blob, `recompra-ai-prompts-${stamp}.xlsx`);
  };

  const summary = report?.summary;
  const sysTokens = estimateTokens(draftSystem);
  const userTokens = estimateTokens(draftUser);

  return (
    <section className="space-y-6">
      {/* Cabeçalho */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Gestão de Prompts &amp; IA
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Registro centralizado e versionado em{' '}
            <code className="font-mono text-xs text-slate-700">ai_prompt_registry</code> com
            fallback automático para o padrão do código e rollback em 1 clique.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {report?.generated_at && (
            <span className="text-xs font-mono text-slate-500 tabular-nums mr-1">
              {report.cached ? 'Cache 30s · ' : 'Ao vivo · '}
              {formatDateTimePt(report.generated_at)}
            </span>
          )}
          {(['xlsx', 'csv', 'json'] as const).map((fmt) => (
            <button
              key={fmt}
              type="button"
              disabled={prompts.length === 0}
              onClick={() => void handleExport(fmt)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 transition-colors cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>.{fmt}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => void loadPrompts(true)}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Atualizar</span>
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

      {/* Faixa Executiva de KPIs */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="grid grid-cols-2 divide-y divide-slate-200 sm:grid-cols-4 sm:divide-y-0 sm:divide-x">
          <div className="p-4">
            <p className="text-xs font-medium text-slate-500">Prompts Mapeados</p>
            <p className="mt-1 font-display text-xl font-bold text-slate-900 tabular-nums">
              {summary?.total_prompts ?? 6}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">Fallback seguro garantido no código</p>
          </div>

          <div className="p-4">
            <p className="text-xs font-medium text-slate-500">Customizados Ativos</p>
            <p className="mt-1 font-display text-xl font-bold text-indigo-700 tabular-nums">
              {summary?.custom_override_count ?? 0}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">
              {summary?.default_code_count ?? 6} em padrão original
            </p>
          </div>

          <div className="p-4">
            <p className="text-xs font-medium text-slate-500">Recompra Core</p>
            <p className="mt-1 font-display text-xl font-bold text-slate-900 tabular-nums">
              {summary?.core_count ?? 4}
            </p>
            <p className="mt-0.5 font-mono text-[11px] text-slate-500">gemini-3.5-flash-lite</p>
          </div>

          <div className="p-4">
            <p className="text-xs font-medium text-slate-500">Recompra Mobile</p>
            <p className="mt-1 font-display text-xl font-bold text-emerald-700 tabular-nums">
              {summary?.mobile_count ?? 2}
            </p>
            <p className="mt-0.5 font-mono text-[11px] text-slate-500">
              GET /api/prompts/active
            </p>
          </div>
        </div>
      </div>

      {/* Filtros por origem + Busca */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-200/70 p-1">
          {(
            [
              { id: 'all', label: `Todos (${summary?.total_prompts ?? 6})` },
              { id: 'core', label: `Recompra Core (${summary?.core_count ?? 4})` },
              { id: 'mobile', label: `Recompra Mobile (${summary?.mobile_count ?? 2})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setAppFilter(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                appFilter === tab.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-72">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Filtrar prompt, chave ou modelo..."
            className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-800 placeholder:text-slate-400 focus:border-slate-400 focus:outline-none"
          />
        </div>
      </div>

      {/* Workspace Split: Lista Lateral + Editor Versionado */}
      {loading && !report ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white py-16 text-xs text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>Carregando registro centralizado de prompts...</span>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12 items-start">
          {/* Lista Lateral de Prompts */}
          <aside className="space-y-2 lg:col-span-4">
            {filteredPrompts.length === 0 ? (
              <div className="rounded-xl border border-slate-200 bg-white p-6 text-center text-xs text-slate-500">
                Nenhum prompt encontrado para o filtro atual.
              </div>
            ) : (
              filteredPrompts.map((prompt) => {
                const isSelected = selectedPrompt?.prompt_key === prompt.prompt_key;
                const AppIcon = prompt.app === 'mobile' ? Smartphone : Cpu;
                return (
                  <button
                    key={prompt.prompt_key}
                    type="button"
                    onClick={() => {
                      setSelectedKey(prompt.prompt_key);
                      setFeedbackBanner(null);
                      setShowHistory(false);
                    }}
                    className={`w-full rounded-xl border p-4 text-left transition-colors cursor-pointer ${
                      isSelected
                        ? 'border-slate-900 bg-white ring-1 ring-slate-900/10'
                        : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/50'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-[11px] font-semibold">
                        <AppIcon
                          className={`h-3.5 w-3.5 ${
                            prompt.app === 'mobile' ? 'text-emerald-600' : 'text-slate-600'
                          }`}
                          aria-hidden="true"
                        />
                        <span
                          className={
                            prompt.app === 'mobile' ? 'text-emerald-700' : 'text-slate-600'
                          }
                        >
                          {prompt.app === 'mobile' ? 'Recompra Mobile' : 'Recompra Core'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {prompt.deprecated && (
                          <span className="rounded-md border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800 whitespace-nowrap">
                            Depreciado
                          </span>
                        )}
                        <span
                          className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold whitespace-nowrap ${
                            prompt.is_override
                              ? 'border-indigo-200 bg-indigo-50 text-indigo-800'
                              : 'border-slate-200 bg-slate-50 text-slate-600'
                          }`}
                        >
                          {prompt.status_label}
                        </span>
                      </div>
                    </div>

                    <h2 className="mt-2 text-sm font-bold text-slate-900 leading-snug">
                      {prompt.title}
                    </h2>
                    <p className="mt-1 text-[11px] text-slate-500 line-clamp-2 leading-snug">
                      {prompt.description}
                    </p>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2.5 text-[10px] font-mono text-slate-500 tabular-nums">
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700">
                        {prompt.model}
                      </span>
                      <span>~{prompt.approx_tokens} tok</span>
                    </div>
                  </button>
                );
              })
            )}
          </aside>

          {/* Editor do Prompt Selecionado */}
          <div className="lg:col-span-8">
            {selectedPrompt ? (
              <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                {/* Topo do Editor */}
                <div className="border-b border-slate-200 p-5 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <Sparkles className="h-4 w-4 text-emerald-600 shrink-0" aria-hidden="true" />
                        <h2 className="text-base font-bold text-slate-900">
                          {selectedPrompt.title}
                        </h2>
                        {selectedPrompt.deprecated && (
                          <span className="rounded-md border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                            Legado · Depreciado
                          </span>
                        )}
                        <span
                          className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
                            selectedPrompt.is_override
                              ? 'border-indigo-200 bg-indigo-50 text-indigo-800'
                              : 'border-slate-200 bg-slate-50 text-slate-600'
                          }`}
                        >
                          {selectedPrompt.status_label}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-500">{selectedPrompt.description}</p>
                      {selectedPrompt.deprecated && selectedPrompt.deprecation_note && (
                        <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-900">
                          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />
                          <div className="space-y-0.5">
                            <p className="font-medium leading-snug">{selectedPrompt.deprecation_note}</p>
                            {selectedPrompt.replacement_endpoint && (
                              <p className="font-mono text-[11px] text-amber-800">
                                Substituto ativo: {selectedPrompt.replacement_endpoint}
                              </p>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setInspectedRecord({
                            record: selectedPrompt as unknown as Record<string, unknown>,
                            title: selectedPrompt.title,
                            subtitle: `ai_prompt_registry/${selectedPrompt.prompt_key}`,
                          })
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                      >
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Inspecionar</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setShowHistory((prev) => !prev)}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                          showHistory
                            ? 'border-slate-900 bg-slate-900 text-white'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <History className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Histórico ({selectedPrompt.version_history.length})</span>
                      </button>
                    </div>
                  </div>

                  {/* Metadados técnicos */}
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500 tabular-nums">
                    <span>
                      Chave:{' '}
                      <code className="font-mono font-semibold text-slate-800">
                        {selectedPrompt.prompt_key}
                      </code>
                    </span>
                    <span>
                      Modelo:{' '}
                      <code className="font-mono font-semibold text-slate-800">
                        {selectedPrompt.model}
                      </code>
                    </span>
                    <span>
                      Origem:{' '}
                      <code className="font-mono text-slate-700">
                        {selectedPrompt.source_module}
                      </code>
                    </span>
                    <span>
                      Última edição: {formatDateTimePt(selectedPrompt.updated_at)}
                      {selectedPrompt.updated_by ? ` · ${selectedPrompt.updated_by}` : ''}
                    </span>
                  </div>

                  {selectedPrompt.placeholders.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-slate-100 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
                      <span className="font-semibold text-slate-700">Variáveis suportadas:</span>
                      {selectedPrompt.placeholders.map((ph) => (
                        <code
                          key={ph}
                          className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-800"
                        >
                          {`{{${ph}}}`}
                        </code>
                      ))}
                    </div>
                  )}
                </div>

                {/* Banner de Feedback */}
                {feedbackBanner && (
                  <div
                    role="status"
                    className={`flex items-center gap-2 border-b px-5 py-3 text-xs font-medium ${
                      feedbackBanner.kind === 'success'
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : 'border-red-200 bg-red-50 text-red-800'
                    }`}
                  >
                    {feedbackBanner.kind === 'success' ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                    ) : (
                      <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    <span>{feedbackBanner.message}</span>
                  </div>
                )}

                {/* Gaveta Inline de Histórico de Versões (Últimas 5) */}
                {showHistory && (
                  <div className="border-b border-slate-200 bg-slate-50/80 p-5 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-bold uppercase tracking-wide text-slate-700">
                          Histórico Recente (últimas 5 versões)
                        </h3>
                        <p className="text-[11px] text-slate-500">
                          Restaure qualquer versão anterior em 1 clique — a versão atual é
                          preservada no histórico automaticamente.
                        </p>
                      </div>
                    </div>

                    {selectedPrompt.version_history.length === 0 ? (
                      <p className="rounded-lg border border-slate-200 bg-white px-4 py-3 text-xs text-slate-500">
                        Nenhuma versão anterior gravada ainda. Ao salvar uma edição, o snapshot
                        anterior aparecerá aqui.
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {selectedPrompt.version_history.map((entry) => {
                          const isRollingBack = rollingBackVersion === entry.version;
                          return (
                            <div
                              key={`${entry.version}-${entry.updated_at}`}
                              className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-slate-200 bg-white p-3.5"
                            >
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-2 text-xs">
                                  <span className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
                                    v{entry.version}
                                  </span>
                                  <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                                    {formatDateTimePt(entry.updated_at)}
                                  </span>
                                  {entry.updated_by && (
                                    <span className="text-[11px] text-slate-500">
                                      · {entry.updated_by}
                                    </span>
                                  )}
                                  {entry.note && (
                                    <span className="text-[11px] font-medium text-slate-700">
                                      — {entry.note}
                                    </span>
                                  )}
                                </div>
                                <p className="font-mono text-[11px] text-slate-500 truncate">
                                  System: {entry.system_instruction.slice(0, 140)}
                                  {entry.system_instruction.length > 140 ? '…' : ''}
                                </p>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setInspectedRecord({
                                      record: entry as unknown as Record<string, unknown>,
                                      title: `${selectedPrompt.title} · v${entry.version}`,
                                      subtitle: formatDateTimePt(entry.updated_at),
                                    })
                                  }
                                  className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                                >
                                  Ver completo
                                </button>
                                <button
                                  type="button"
                                  disabled={rollingBackVersion !== null}
                                  onClick={() => void handleRollbackVersion(entry.version)}
                                  className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-800 hover:bg-indigo-100 disabled:opacity-50 cursor-pointer"
                                >
                                  {isRollingBack ? (
                                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                                  ) : (
                                    <Undo2 className="h-3 w-3" aria-hidden="true" />
                                  )}
                                  <span>Restaurar v{entry.version}</span>
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Campos do Editor */}
                <div className="p-5 space-y-5">
                  <div>
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <label
                        htmlFor="prompt-system-instruction"
                        className="text-xs font-bold text-slate-800"
                      >
                        System Instruction
                      </label>
                      <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                        {draftSystem.length.toLocaleString('pt-BR')} chars · ~{sysTokens} tokens
                      </span>
                    </div>
                    <textarea
                      id="prompt-system-instruction"
                      value={draftSystem}
                      onChange={(e) => setDraftSystem(e.target.value)}
                      rows={12}
                      spellCheck={false}
                      className="w-full rounded-lg border border-slate-300 bg-slate-50/40 p-3 font-mono text-xs leading-relaxed text-slate-900 focus:border-slate-900 focus:bg-white focus:outline-none"
                    />
                  </div>

                  <div>
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <label
                        htmlFor="prompt-user-template"
                        className="text-xs font-bold text-slate-800"
                      >
                        User Template
                      </label>
                      <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                        {draftUser.length.toLocaleString('pt-BR')} chars · ~{userTokens} tokens
                      </span>
                    </div>
                    <textarea
                      id="prompt-user-template"
                      value={draftUser}
                      onChange={(e) => setDraftUser(e.target.value)}
                      rows={7}
                      spellCheck={false}
                      className="w-full rounded-lg border border-slate-300 bg-slate-50/40 p-3 font-mono text-xs leading-relaxed text-slate-900 focus:border-slate-900 focus:bg-white focus:outline-none"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="prompt-version-note"
                      className="mb-1.5 block text-xs font-semibold text-slate-700"
                    >
                      Nota da alteração (opcional · gravada no histórico)
                    </label>
                    <input
                      id="prompt-version-note"
                      type="text"
                      value={draftNote}
                      onChange={(e) => setDraftNote(e.target.value)}
                      maxLength={240}
                      placeholder="Ex.: Reforço de regra para bebidas sem álcool e cortes bovinos..."
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-400 focus:outline-none"
                    />
                  </div>

                  {validationError && (
                    <p role="alert" className="text-xs font-medium text-red-700">
                      {validationError}
                    </p>
                  )}
                </div>

                {/* Rodapé de Ações */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50/70 px-5 py-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {!confirmReset ? (
                      <button
                        type="button"
                        disabled={!selectedPrompt.is_override || resetting || saving}
                        onClick={() => setConfirmReset(true)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40 transition-colors cursor-pointer"
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Restaurar padrão do código</span>
                      </button>
                    ) : (
                      <div className="inline-flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs">
                        <span className="font-medium text-amber-900">
                          Restaurar padrão original?
                        </span>
                        <button
                          type="button"
                          disabled={resetting}
                          onClick={() => void handleResetToDefault()}
                          className="rounded-md bg-amber-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-800 disabled:opacity-50 cursor-pointer"
                        >
                          {resetting ? 'Restaurando...' : 'Confirmar'}
                        </button>
                        <button
                          type="button"
                          disabled={resetting}
                          onClick={() => setConfirmReset(false)}
                          className="text-[11px] font-medium text-amber-800 hover:underline cursor-pointer"
                        >
                          Cancelar
                        </button>
                      </div>
                    )}

                    <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                      Total estimado: ~{(sysTokens + userTokens).toLocaleString('pt-BR')} tokens
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    {isDirty && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => {
                          setDraftSystem(selectedPrompt.system_instruction);
                          setDraftUser(selectedPrompt.user_template);
                          setDraftNote('');
                        }}
                        className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100 cursor-pointer"
                      >
                        Descartar
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={saving || !isDirty || Boolean(validationError)}
                      onClick={() => void handleSave()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40 transition-colors cursor-pointer"
                    >
                      {saving ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Save className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      <span>{saving ? 'Publicando...' : 'Salvar nova versão'}</span>
                    </button>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* Inspeção Completa em 1 Clique */}
      <RecordDetailDrawer
        record={inspectedRecord?.record ?? null}
        title={inspectedRecord?.title}
        subtitle={inspectedRecord?.subtitle}
        onClose={() => setInspectedRecord(null)}
      />
    </section>
  );
}
