import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Layers,
  Loader2,
  Mail,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
} from 'lucide-react';
import type {
  TierFeatureKey,
  TierLevelNumber,
  UserTierMatrixConfig,
} from '../../services/userTierService.ts';
import type {
  LifecycleEmailLogEntry,
  LifecycleEmailStageKey,
  LifecycleEmailTemplate,
  LifecycleEmailTemplatesConfig,
} from '../../services/lifecycleEmailService.ts';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';
import { LifecycleEmailLogsSection } from './LifecycleEmailLogsSection.tsx';

export interface TierMatrixAndEmailsSectionProps {
  apiToken: string;
  adminEmail: string;
  onAuthFailure: (response: Response) => Promise<void>;
  refreshToken?: number;
}

const ORDERED_FEATURE_KEYS: ReadonlyArray<TierFeatureKey> = [
  'manual_list_paste',
  'interests_discovery',
  'quote_4_stores',
  'whatsapp_export',
  'import_nf',
  'basal_list_rooms',
  'one_click_list',
  'search_similar',
  'split_cart_comparison',
  'purchase_history_analytics',
  'personal_catalog_brands',
  'smart_pantry_forecast',
  'ai_consultant',
];

const ORDERED_STAGES: ReadonlyArray<LifecycleEmailStageKey> = [
  'first_login',
  'basal_created',
  'first_cart',
  'no_receipt_nudge',
];

const LEVEL_NUMBERS: ReadonlyArray<TierLevelNumber> = [1, 2, 3, 4, 5, 6];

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

export function TierMatrixAndEmailsSection({
  apiToken,
  adminEmail,
  onAuthFailure,
  refreshToken = 0,
}: TierMatrixAndEmailsSectionProps) {
  // ---- Bloco 1: Matriz de 6 Níveis × Funcionalidades ----
  const [matrix, setMatrix] = useState<UserTierMatrixConfig | null>(null);
  const [matrixLoading, setMatrixLoading] = useState<boolean>(true);
  const [matrixSaving, setMatrixSaving] = useState<boolean>(false);
  const [matrixDirty, setMatrixDirty] = useState<boolean>(false);
  const [matrixFeedback, setMatrixFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // ---- Bloco 2: Régua de 4 E-mails Automáticos ----
  const [templatesConfig, setTemplatesConfig] = useState<LifecycleEmailTemplatesConfig | null>(null);
  const [senderConfigured, setSenderConfigured] = useState<boolean>(false);
  const [senderEmail, setSenderEmail] = useState<string>('nf.recompra@gmail.com');
  const [emailsLoading, setEmailsLoading] = useState<boolean>(true);
  const [activeStage, setActiveStage] = useState<LifecycleEmailStageKey>('first_login');
  const [savingStage, setSavingStage] = useState<LifecycleEmailStageKey | null>(null);
  const [testingStage, setTestingStage] = useState<LifecycleEmailStageKey | null>(null);
  const [testRecipient, setTestRecipient] = useState<string>(adminEmail || '');
  const [emailFeedback, setEmailFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // ---- Bloco 3: Histórico de E-mails Enviados ----
  const [emailLogs, setEmailLogs] = useState<LifecycleEmailLogEntry[]>([]);
  const [emailLogsLoading, setEmailLogsLoading] = useState<boolean>(true);
  const [emailLogsError, setEmailLogsError] = useState<string | null>(null);
  const [emailLogsUpdatedAt, setEmailLogsUpdatedAt] = useState<string | null>(null);

  useEffect(() => {
    if (adminEmail && !testRecipient) {
      setTestRecipient(adminEmail);
    }
  }, [adminEmail, testRecipient]);

  const loadMatrix = useCallback(async () => {
    setMatrixLoading(true);
    setMatrixFeedback(null);
    try {
      const url = '/api/admin/tier-matrix';
      const res = await fetch(url, {
        headers: buildAuthHeaders(apiToken, adminEmail),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        matrix?: UserTierMatrixConfig;
        error?: { message?: string };
      }>(res, url, 'Falha ao carregar matriz de níveis.');
      if (!parsed.ok || !parsed.data.ok || !parsed.data.matrix) {
        throw new Error(
          !parsed.ok
            ? parsed.errorMessage
            : parsed.data.error?.message || `HTTP ${res.status}`,
        );
      }
      setMatrix(parsed.data.matrix);
      setMatrixDirty(false);
    } catch (err) {
      setMatrixFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Falha ao carregar matriz de níveis.',
      });
    } finally {
      setMatrixLoading(false);
    }
  }, [apiToken, adminEmail, onAuthFailure]);

  const loadTemplates = useCallback(async () => {
    setEmailsLoading(true);
    setEmailFeedback(null);
    try {
      const url = '/api/admin/lifecycle-emails/templates';
      const res = await fetch(url, {
        headers: buildAuthHeaders(apiToken, adminEmail),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        config?: LifecycleEmailTemplatesConfig;
        sender_configured?: boolean;
        sender_email?: string;
        error?: { message?: string };
      }>(res, url, 'Falha ao carregar modelos de e-mail.');
      if (!parsed.ok || !parsed.data.ok || !parsed.data.config) {
        throw new Error(
          !parsed.ok
            ? parsed.errorMessage
            : parsed.data.error?.message || `HTTP ${res.status}`,
        );
      }
      setTemplatesConfig(parsed.data.config);
      setSenderConfigured(Boolean(parsed.data.sender_configured));
      if (parsed.data.sender_email) setSenderEmail(parsed.data.sender_email);
    } catch (err) {
      setEmailFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Falha ao carregar modelos de e-mail.',
      });
    } finally {
      setEmailsLoading(false);
    }
  }, [apiToken, adminEmail, onAuthFailure]);

  const loadEmailLogs = useCallback(async () => {
    setEmailLogsLoading(true);
    setEmailLogsError(null);
    try {
      const url = '/api/admin/lifecycle-emails/logs?limit=50';
      const res = await fetch(url, {
        headers: buildAuthHeaders(apiToken, adminEmail),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        logs?: LifecycleEmailLogEntry[];
        generated_at?: string;
        error?: { message?: string };
      }>(res, url, 'Falha ao carregar histórico de e-mails enviados.');
      if (!parsed.ok || !parsed.data.ok || !Array.isArray(parsed.data.logs)) {
        throw new Error(
          !parsed.ok
            ? parsed.errorMessage
            : parsed.data.error?.message || `HTTP ${res.status}`,
        );
      }
      setEmailLogs(parsed.data.logs);
      setEmailLogsUpdatedAt(parsed.data.generated_at ?? new Date().toISOString());
    } catch (err) {
      setEmailLogsError(
        err instanceof Error ? err.message : 'Falha ao carregar histórico de e-mails enviados.',
      );
    } finally {
      setEmailLogsLoading(false);
    }
  }, [apiToken, adminEmail, onAuthFailure]);

  useEffect(() => {
    void loadMatrix();
    void loadTemplates();
    void loadEmailLogs();
  }, [loadMatrix, loadTemplates, loadEmailLogs, refreshToken]);

  const handleSetFeatureMinLevel = (featureKey: TierFeatureKey, minLevel: TierLevelNumber) => {
    setMatrix((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        features: {
          ...prev.features,
          [featureKey]: {
            ...prev.features[featureKey],
            min_level: minLevel,
          },
        },
      };
    });
    setMatrixDirty(true);
  };

  const handleToggleFeatureGlobal = (featureKey: TierFeatureKey) => {
    setMatrix((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        features: {
          ...prev.features,
          [featureKey]: {
            ...prev.features[featureKey],
            globally_enabled: !prev.features[featureKey].globally_enabled,
          },
        },
      };
    });
    setMatrixDirty(true);
  };

  const handleSaveMatrix = async (resetDefault = false) => {
    if (!matrix && !resetDefault) return;
    setMatrixSaving(true);
    setMatrixFeedback(null);
    try {
      const payload = resetDefault
        ? { reset_default: true }
        : {
            open_test_mode: matrix!.open_test_mode,
            enforce_monthly_nf_rule: matrix!.enforce_monthly_nf_rule,
            features: Object.fromEntries(
              ORDERED_FEATURE_KEYS.map((key) => [
                key,
                {
                  min_level: matrix!.features[key].min_level,
                  globally_enabled: matrix!.features[key].globally_enabled,
                },
              ]),
            ),
          };
      const url = '/api/admin/tier-matrix';
      const res = await fetch(url, {
        method: 'PUT',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        matrix?: UserTierMatrixConfig;
        error?: { message?: string };
      }>(res, url, 'Falha ao salvar matriz de níveis.');
      if (!parsed.ok || !parsed.data.ok || !parsed.data.matrix) {
        throw new Error(
          !parsed.ok
            ? parsed.errorMessage
            : parsed.data.error?.message || `HTTP ${res.status}`,
        );
      }
      setMatrix(parsed.data.matrix);
      setMatrixDirty(false);
      setMatrixFeedback({
        kind: 'success',
        message: resetDefault
          ? 'Matriz restaurada para os valores padrão em config/user_tier_matrix.'
          : 'Matriz de 6 Níveis × Funcionalidades salva em config/user_tier_matrix.',
      });
    } catch (err) {
      setMatrixFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Falha ao salvar matriz de níveis.',
      });
    } finally {
      setMatrixSaving(false);
    }
  };

  const updateStageDraft = (
    stageKey: LifecycleEmailStageKey,
    patch: Partial<LifecycleEmailTemplate>,
  ) => {
    setTemplatesConfig((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        templates: {
          ...prev.templates,
          [stageKey]: {
            ...prev.templates[stageKey],
            ...patch,
          },
        },
      };
    });
  };

  const handleInsertVariable = (stageKey: LifecycleEmailStageKey, varName: string) => {
    setTemplatesConfig((prev) => {
      if (!prev) return prev;
      const current = prev.templates[stageKey];
      const token = `{{${varName}}}`;
      const sep = current.body_text.endsWith(' ') || current.body_text.endsWith('\n') ? '' : ' ';
      return {
        ...prev,
        templates: {
          ...prev.templates,
          [stageKey]: {
            ...current,
            body_text: `${current.body_text}${sep}${token}`,
          },
        },
      };
    });
  };

  const handleSaveStage = async (stageKey: LifecycleEmailStageKey) => {
    if (!templatesConfig) return;
    const tpl = templatesConfig.templates[stageKey];
    setSavingStage(stageKey);
    setEmailFeedback(null);
    try {
      const url = '/api/admin/lifecycle-emails/templates';
      const res = await fetch(url, {
        method: 'PUT',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          stage_key: stageKey,
          template: {
            enabled: tpl.enabled,
            subject: tpl.subject,
            body_text: tpl.body_text,
            cta_label: tpl.cta_label,
            cta_url: tpl.cta_url,
            ...(stageKey === 'no_receipt_nudge'
              ? { extra_days_after_cycle: tpl.extra_days_after_cycle ?? 3 }
              : {}),
          },
        }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        config?: LifecycleEmailTemplatesConfig;
        error?: { message?: string };
      }>(res, url, 'Falha ao salvar modelo de e-mail.');
      if (!parsed.ok || !parsed.data.ok || !parsed.data.config) {
        throw new Error(
          !parsed.ok
            ? parsed.errorMessage
            : parsed.data.error?.message || `HTTP ${res.status}`,
        );
      }
      setTemplatesConfig(parsed.data.config);
      setEmailFeedback({
        kind: 'success',
        message: `Etapa (${tpl.stage_code}) "${tpl.title}" salva com sucesso em config/lifecycle_email_templates.`,
      });
    } catch (err) {
      setEmailFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Falha ao salvar modelo de e-mail.',
      });
    } finally {
      setSavingStage(null);
    }
  };

  const handleResetStage = async (stageKey: LifecycleEmailStageKey) => {
    setSavingStage(stageKey);
    setEmailFeedback(null);
    try {
      const url = '/api/admin/lifecycle-emails/templates';
      const res = await fetch(url, {
        method: 'PUT',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reset_stage: stageKey }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        config?: LifecycleEmailTemplatesConfig;
        error?: { message?: string };
      }>(res, url, 'Falha ao restaurar modelo padrão.');
      if (!parsed.ok || !parsed.data.ok || !parsed.data.config) {
        throw new Error(
          !parsed.ok
            ? parsed.errorMessage
            : parsed.data.error?.message || `HTTP ${res.status}`,
        );
      }
      setTemplatesConfig(parsed.data.config);
      setEmailFeedback({
        kind: 'success',
        message: `Texto padrão da etapa (${parsed.data.config.templates[stageKey].stage_code}) restaurado.`,
      });
    } catch (err) {
      setEmailFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Falha ao restaurar modelo padrão.',
      });
    } finally {
      setSavingStage(null);
    }
  };

  const handleSendTestEmail = async (stageKey: LifecycleEmailStageKey) => {
    if (!templatesConfig) return;
    const to = testRecipient.trim();
    if (!to) {
      setEmailFeedback({
        kind: 'error',
        message: 'Informe um e-mail de destino para o envio de teste.',
      });
      return;
    }
    const tpl = templatesConfig.templates[stageKey];
    setTestingStage(stageKey);
    setEmailFeedback(null);
    try {
      const url = '/api/admin/lifecycle-emails/test';
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          ...buildAuthHeaders(apiToken, adminEmail),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          stage_key: stageKey,
          to_email: to,
          override_template: {
            subject: tpl.subject,
            body_text: tpl.body_text,
            cta_label: tpl.cta_label,
            cta_url: tpl.cta_url,
          },
        }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        result?: { subject?: string; gmail_message_id?: string | null };
        error?: { message?: string };
      }>(res, url, 'Falha ao enviar e-mail de teste.');
      if (!parsed.ok || !parsed.data.ok) {
        throw new Error(
          !parsed.ok
            ? parsed.errorMessage
            : parsed.data.error?.message || `HTTP ${res.status}`,
        );
      }
      setEmailFeedback({
        kind: 'success',
        message: `E-mail de teste (${tpl.stage_code}) enviado para ${to} via ${senderEmail}.`,
      });
      void loadEmailLogs();
    } catch (err) {
      setEmailFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Falha ao enviar e-mail de teste.',
      });
    } finally {
      setTestingStage(null);
    }
  };

  const currentTemplate = templatesConfig ? templatesConfig.templates[activeStage] : null;

  return (
    <div className="space-y-6">
      {/* ================================================================= */}
      {/* BLOCO 1: MATRIZ DE 6 NÍVEIS × FUNCIONALIDADES                     */}
      {/* ================================================================= */}
      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-emerald-600" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-slate-900">
                Matriz de 6 Níveis × Funcionalidades do Mobile
              </h3>
              <span className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
                config/user_tier_matrix
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Defina a partir de qual nível cada recurso do app é liberado. Clique no nível mínimo
              desejado na grade abaixo e salve para aplicar em tempo real.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadMatrix()}
              disabled={matrixLoading || matrixSaving}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${matrixLoading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              Recarregar
            </button>
            <button
              type="button"
              onClick={() => void handleSaveMatrix(true)}
              disabled={matrixLoading || matrixSaving}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              Restaurar padrão
            </button>
            <button
              type="button"
              onClick={() => void handleSaveMatrix(false)}
              disabled={matrixLoading || matrixSaving || !matrix}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
            >
              {matrixSaving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {matrixDirty ? 'Salvar alterações' : 'Salvar Matriz'}
            </button>
          </div>
        </div>

        {matrixFeedback && (
          <div
            className={`flex items-center gap-2 border-b px-5 py-2.5 text-xs ${
              matrixFeedback.kind === 'success'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-rose-200 bg-rose-50 text-rose-800'
            }`}
          >
            {matrixFeedback.kind === 'success' ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span>{matrixFeedback.message}</span>
          </div>
        )}

        {matrixLoading && !matrix ? (
          <div className="flex items-center justify-center py-10 text-xs text-slate-500">
            <Loader2 className="mr-2 h-4 w-4 animate-spin text-emerald-600" aria-hidden="true" />
            Carregando matriz de níveis...
          </div>
        ) : matrix ? (
          <div>
            {/* Flags globais + Regra RBAC */}
            <div className="grid grid-cols-1 gap-3 border-b border-slate-100 bg-slate-50/70 px-5 py-3.5 lg:grid-cols-3">
              <label className="flex items-start justify-between gap-3 rounded-lg border border-slate-200 bg-white p-3 cursor-pointer">
                <div>
                  <span className="block text-xs font-semibold text-slate-900">
                    Modo Teste Aberto (open_test_mode)
                  </span>
                  <span className="mt-0.5 block text-[11px] text-slate-500">
                    Quando ativo, todos os recursos com <code className="font-mono">globally_enabled</code>{' '}
                    ficam liberados para qualquer usuário logado.
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={matrix.open_test_mode}
                  onChange={(e) => {
                    setMatrix({ ...matrix, open_test_mode: e.target.checked });
                    setMatrixDirty(true);
                  }}
                  className="mt-0.5 h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                />
              </label>

              <label className="flex items-start justify-between gap-3 rounded-lg border border-slate-200 bg-white p-3 cursor-pointer">
                <div>
                  <span className="block text-xs font-semibold text-slate-900">
                    Exigir 1 NF/mês (enforce_monthly_nf_rule)
                  </span>
                  <span className="mt-0.5 block text-[11px] text-slate-500">
                    Preparação silenciosa: por padrão desligada. Monitora{' '}
                    <code className="font-mono">nf_count_last_30d</code> sem bloquear hoje.
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={matrix.enforce_monthly_nf_rule}
                  onChange={(e) => {
                    setMatrix({ ...matrix, enforce_monthly_nf_rule: e.target.checked });
                    setMatrixDirty(true);
                  }}
                  className="mt-0.5 h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                />
              </label>

              <div className="flex items-start gap-2.5 rounded-lg border border-indigo-200/80 bg-indigo-50/60 p-3 text-[11px] text-indigo-900">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" aria-hidden="true" />
                <div>
                  <span className="block font-semibold">Regra RBAC (Curador &amp; Super Admin)</span>
                  <span className="mt-0.5 block text-indigo-800/90">
                    Usuários com perfil <code className="font-mono">curador</code> ou{' '}
                    <code className="font-mono">super_admin</code> têm acesso automático a todos os
                    recursos ativos — exceto <code className="font-mono">ai_consultant</code> enquanto
                    estiver desligado globalmente.
                  </span>
                </div>
              </div>
            </div>

            {/* Grade editável 13 funcionalidades × 6 níveis */}
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 min-w-[240px]">Funcionalidade do Mobile</th>
                    <th className="px-3 py-2.5 text-center whitespace-nowrap">Ativo Global</th>
                    {matrix.levels.map((lvl) => (
                      <th key={lvl.level} className="px-2.5 py-2.5 text-center min-w-[92px]">
                        <div className="font-semibold text-slate-900">Nível {lvl.level}</div>
                        <div className="text-[10px] font-normal text-slate-500">{lvl.level_name}</div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {ORDERED_FEATURE_KEYS.map((featKey) => {
                    const feat = matrix.features[featKey];
                    if (!feat) return null;
                    const isAiConsultant = featKey === 'ai_consultant';
                    return (
                      <tr
                        key={featKey}
                        className={`transition-colors ${
                          !feat.globally_enabled ? 'bg-slate-50/70 text-slate-500' : 'hover:bg-slate-50/60'
                        }`}
                      >
                        <td className="px-4 py-2.5">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-slate-900">{feat.label}</span>
                            {isAiConsultant && !feat.globally_enabled && (
                              <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                                Desativado p/ todos
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex items-center gap-2 text-[10px] text-slate-400">
                            <span className="font-mono">{feat.key}</span>
                            <span>·</span>
                            <span>Nível mín.: {feat.min_level}</span>
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-center">
                          <input
                            type="checkbox"
                            aria-label={`Ativar globalmente ${feat.label}`}
                            checked={feat.globally_enabled}
                            onChange={() => handleToggleFeatureGlobal(featKey)}
                            className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer"
                          />
                        </td>
                        {LEVEL_NUMBERS.map((lvlNum) => {
                          const unlocked = feat.globally_enabled && lvlNum >= feat.min_level;
                          const isThreshold = lvlNum === feat.min_level;
                          return (
                            <td key={lvlNum} className="px-2.5 py-2.5 text-center">
                              <button
                                type="button"
                                onClick={() => handleSetFeatureMinLevel(featKey, lvlNum)}
                                title={`Definir Nível ${lvlNum} como mínimo para ${feat.label}`}
                                className={`inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors cursor-pointer ${
                                  unlocked
                                    ? isThreshold
                                      ? 'border-emerald-600 bg-emerald-600 text-white'
                                      : 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:border-emerald-400'
                                    : isThreshold
                                      ? 'border-slate-400 bg-slate-200 text-slate-600'
                                      : 'border-slate-200 bg-white text-slate-300 hover:border-slate-300 hover:text-slate-500'
                                }`}
                              >
                                {unlocked ? <Check className="h-3.5 w-3.5" /> : <span className="text-[10px]">—</span>}
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/50 px-5 py-2.5 text-[11px] text-slate-500">
              <span>
                Célula verde escura indica o <strong>nível mínimo</strong> de liberação da funcionalidade.
              </span>
              <span className="tabular-nums">
                Última atualização: {formatDateTimePt(matrix.updated_at)}
                {matrix.updated_by ? ` · ${matrix.updated_by}` : ''}
              </span>
            </div>
          </div>
        ) : null}
      </section>

      {/* ================================================================= */}
      {/* BLOCO 2: E-MAILS AUTOMÁTICOS (4 ETAPAS)                           */}
      {/* ================================================================= */}
      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <div className="flex items-center gap-2">
              <Mail className="h-4 w-4 text-indigo-600" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-slate-900">
                E-mails Automáticos de Ativação (4 Etapas)
              </h3>
              <span className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
                {senderEmail}
              </span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                  senderConfigured
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-amber-50 text-amber-800 border border-amber-200'
                }`}
              >
                {senderConfigured ? 'OAuth Gmail pronto' : 'OAuth Gmail pendente'}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Edite textos em linguagem simples (sem HTML). O sistema converte automaticamente para
              layout limpo e responsivo com cabeçalho Recompra e controle idempotente (máx. 1 envio
              por etapa por usuário).
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              void loadTemplates();
              void loadEmailLogs();
            }}
            disabled={emailsLoading || emailLogsLoading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${emailsLoading || emailLogsLoading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Recarregar
          </button>
        </div>

        {emailFeedback && (
          <div
            className={`flex items-center gap-2 border-b px-5 py-2.5 text-xs ${
              emailFeedback.kind === 'success'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-rose-200 bg-rose-50 text-rose-800'
            }`}
          >
            {emailFeedback.kind === 'success' ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span>{emailFeedback.message}</span>
          </div>
        )}

        {emailsLoading && !templatesConfig ? (
          <div className="flex items-center justify-center py-10 text-xs text-slate-500">
            <Loader2 className="mr-2 h-4 w-4 animate-spin text-indigo-600" aria-hidden="true" />
            Carregando modelos de e-mail automático...
          </div>
        ) : templatesConfig && currentTemplate ? (
          <div className="grid grid-cols-1 lg:grid-cols-12">
            {/* Coluna esquerda: lista das 4 etapas */}
            <div className="border-b border-slate-200 lg:col-span-4 lg:border-b-0 lg:border-r divide-y divide-slate-100">
              {ORDERED_STAGES.map((stageKey) => {
                const tpl = templatesConfig.templates[stageKey];
                const isSelected = stageKey === activeStage;
                return (
                  <button
                    key={stageKey}
                    type="button"
                    onClick={() => setActiveStage(stageKey)}
                    className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer ${
                      isSelected ? 'bg-indigo-50/70' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[11px] font-bold uppercase ${
                            isSelected
                              ? 'bg-indigo-600 text-white'
                              : 'bg-slate-200 text-slate-700'
                          }`}
                        >
                          {tpl.stage_code}
                        </span>
                        <span className="truncate text-xs font-semibold text-slate-900">
                          {tpl.title}
                        </span>
                      </div>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                          tpl.enabled
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-slate-200 text-slate-600'
                        }`}
                      >
                        {tpl.enabled ? 'Ativo' : 'Inativo'}
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-[11px] text-slate-500">
                      {tpl.rule_summary}
                    </p>
                    <div className="mt-1.5 flex items-center justify-between text-[10px] text-slate-400 tabular-nums">
                      <span>{tpl.sent_count} enviados</span>
                      <span>
                        {tpl.updated_at ? `Editado ${formatDateTimePt(tpl.updated_at)}` : 'Padrão'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Coluna direita: editor simples da etapa selecionada */}
            <div className="p-5 lg:col-span-8 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="inline-flex h-5 w-5 items-center justify-center rounded bg-indigo-600 text-[11px] font-bold uppercase text-white">
                      {currentTemplate.stage_code}
                    </span>
                    <h4 className="text-sm font-semibold text-slate-900">
                      {currentTemplate.title}
                    </h4>
                    <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 tabular-nums">
                      {currentTemplate.sent_count} enviados
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-500">{currentTemplate.rule_summary}</p>
                </div>
                <label className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={currentTemplate.enabled}
                    onChange={(e) =>
                      updateStageDraft(activeStage, { enabled: e.target.checked })
                    }
                    className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  Envio automático ativo
                </label>
              </div>

              {activeStage === 'no_receipt_nudge' && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50/70 px-3.5 py-2.5 text-xs">
                  <div>
                    <span className="font-semibold text-amber-950">
                      Janela de disparo após o ciclo da casa
                    </span>
                    <p className="text-[11px] text-amber-800">
                      Disparado no pipeline diário se o usuário tiver 0 NFs após{' '}
                      <code className="font-mono">ciclo_da_casa + dias extras</code>.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="text-[11px] font-medium text-amber-900">Dias extras:</label>
                    <input
                      type="number"
                      min={0}
                      max={60}
                      value={currentTemplate.extra_days_after_cycle ?? 3}
                      onChange={(e) =>
                        updateStageDraft('no_receipt_nudge', {
                          extra_days_after_cycle: Math.max(
                            0,
                            Math.min(60, Number.parseInt(e.target.value, 10) || 0),
                          ),
                        })
                      }
                      className="w-16 rounded-md border border-amber-300 bg-white px-2 py-1 text-xs font-semibold text-slate-900 text-center tabular-nums"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Assunto do e-mail
                </label>
                <input
                  type="text"
                  value={currentTemplate.subject}
                  onChange={(e) => updateStageDraft(activeStage, { subject: e.target.value })}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    Corpo em texto simples (use **negrito** e &quot;- &quot; para listas)
                  </label>
                  <span className="text-[10px] text-slate-400">
                    HTML bruto é escapado automaticamente por segurança
                  </span>
                </div>
                <textarea
                  rows={10}
                  value={currentTemplate.body_text}
                  onChange={(e) => updateStageDraft(activeStage, { body_text: e.target.value })}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-sans text-xs leading-relaxed text-slate-900 focus:border-indigo-500 focus:outline-none"
                />
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-slate-500">
                    Variáveis disponíveis (clique para inserir):
                  </span>
                  {currentTemplate.available_variables.map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => handleInsertVariable(activeStage, v)}
                      className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-700 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 cursor-pointer"
                    >
                      {`{{${v}}}`}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    Texto do botão (CTA)
                  </label>
                  <input
                    type="text"
                    value={currentTemplate.cta_label}
                    onChange={(e) => updateStageDraft(activeStage, { cta_label: e.target.value })}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    Link do botão (HTTPS)
                  </label>
                  <input
                    type="url"
                    value={currentTemplate.cta_url}
                    onChange={(e) => updateStageDraft(activeStage, { cta_url: e.target.value })}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs text-slate-700 focus:border-indigo-500 focus:outline-none"
                  />
                </div>
              </div>

              {/* Ações: Salvar, Restaurar padrão e Enviar teste */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleSaveStage(activeStage)}
                    disabled={savingStage !== null}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50 cursor-pointer"
                  >
                    {savingStage === activeStage ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Save className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    Salvar etapa
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleResetStage(activeStage)}
                    disabled={savingStage !== null}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    Restaurar padrão
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="email"
                    placeholder="seu.email@exemplo.com"
                    value={testRecipient}
                    onChange={(e) => setTestRecipient(e.target.value)}
                    className="w-52 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handleSendTestEmail(activeStage)}
                    disabled={testingStage !== null}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 cursor-pointer"
                  >
                    {testingStage === activeStage ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Send className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    Enviar teste
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </section>

      {/* ================================================================= */}
      {/* BLOCO 3: HISTÓRICO DE E-MAILS ENVIADOS (ETAPAS A–D + TESTES)      */}
      {/* ================================================================= */}
      <LifecycleEmailLogsSection
        logs={emailLogs}
        loading={emailLogsLoading}
        error={emailLogsError}
        lastUpdatedAt={emailLogsUpdatedAt}
        onRefresh={() => void loadEmailLogs()}
      />
    </div>
  );
}
