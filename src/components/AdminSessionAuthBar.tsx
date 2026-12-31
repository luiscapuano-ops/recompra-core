import { useState, type FormEvent } from 'react';
import { ChevronDown, Eye, EyeOff, LogOut, ShieldCheck, ShieldEllipsis } from 'lucide-react';
import { BearerTokenBar } from './BearerTokenBar.tsx';

export interface AdminRbacSessionInfo {
  email: string;
  role: 'super_admin';
  issued_at: string;
  expires_at: string;
  auth_method: 'signed_cookie' | 'iap_header';
}

interface AdminSessionAuthBarProps {
  rbacSession: AdminRbacSessionInfo | null;
  apiToken: string;
  authError: string | null;
  onSessionEstablished: (session: AdminRbacSessionInfo) => void;
  onSessionLogout: () => Promise<void>;
  onApplyToken: (nextToken: string) => void;
  onClearToken: () => void;
}

export function AdminSessionAuthBar({
  rbacSession,
  apiToken,
  authError,
  onSessionEstablished,
  onSessionLogout,
  onApplyToken,
  onClearToken,
}: AdminSessionAuthBarProps) {
  const [email, setEmail] = useState<string>(rbacSession?.email ?? 'LuisCapuano@gmail.com');
  const [credential, setCredential] = useState<string>('');
  const [showCredential, setShowCredential] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [loggingOut, setLoggingOut] = useState<boolean>(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [showManualBearer, setShowManualBearer] = useState<boolean>(false);

  const handleLoginSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setLocalError(null);
    try {
      const res = await fetch('/api/admin/auth/session', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: email.trim() || undefined,
          credential: credential.trim() || undefined,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        authenticated?: boolean;
        session?: AdminRbacSessionInfo;
        error?: { message?: string };
      } | null;

      if (!res.ok || !data?.ok || !data.authenticated || !data.session) {
        setLocalError(
          data?.error?.message ?? `Erro HTTP ${res.status} ao iniciar sessão RBAC.`,
        );
        return;
      }

      setCredential('');
      onSessionEstablished(data.session);
    } catch {
      setLocalError('Falha de conexão ao autenticar sessão RBAC.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogoutClick = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await onSessionLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div className="space-y-2.5">
      {rbacSession ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50/50 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-700">
            <ShieldCheck className="h-4 w-4 text-emerald-600 shrink-0" aria-hidden="true" />
            <span className="font-semibold text-emerald-800">
              Sessão RBAC ativa (cookie HttpOnly assinado)
            </span>
            <span className="text-slate-300" aria-hidden="true">
              ·
            </span>
            <span className="font-mono text-slate-800">{rbacSession.email}</span>
            <span className="text-slate-300" aria-hidden="true">
              ·
            </span>
            <span className="text-slate-500">
              Sem necessidade de colar Bearer token manualmente
            </span>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setShowManualBearer((prev) => !prev)}
              className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
            >
              <span>Bearer CLI (opcional)</span>
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform ${
                  showManualBearer ? 'rotate-180' : ''
                }`}
                aria-hidden="true"
              />
            </button>
            <button
              type="button"
              disabled={loggingOut}
              onClick={() => void handleLogoutClick()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{loggingOut ? 'Saindo...' : 'Encerrar sessão'}</span>
            </button>
          </div>
        </div>
      ) : (
        <form
          onSubmit={(e) => void handleLoginSubmit(e)}
          className={`flex flex-col gap-3 rounded-lg border px-4 py-3 ${
            authError || localError ? 'border-red-300 bg-red-50/40' : 'border-slate-200 bg-white'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
              <ShieldEllipsis
                className={`h-4 w-4 ${authError || localError ? 'text-red-600' : 'text-slate-600'}`}
                aria-hidden="true"
              />
              <span>Iniciar Sessão Administrativa RBAC (HttpOnly · super_admin)</span>
            </div>
            <button
              type="button"
              onClick={() => setShowManualBearer((prev) => !prev)}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-900 cursor-pointer"
            >
              <span>Usar token Bearer manual</span>
              <ChevronDown
                className={`h-3 w-3 transition-transform ${showManualBearer ? 'rotate-180' : ''}`}
                aria-hidden="true"
              />
            </button>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="E-mail super_admin (ex.: LuisCapuano@gmail.com)"
              autoComplete="username"
              className="flex-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
            />
            <div className="relative flex-1">
              <input
                type={showCredential ? 'text' : 'password'}
                value={credential}
                onChange={(e) => setCredential(e.target.value)}
                placeholder="Credencial do painel (ADMIN_CONSOLE_PASSWORD ou RECOMPRA_API_TOKEN)"
                autoComplete="current-password"
                className="w-full rounded-md border border-slate-300 bg-white py-1.5 pl-3 pr-8 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowCredential((prev) => !prev)}
                aria-label={showCredential ? 'Ocultar credencial' : 'Mostrar credencial'}
                className="absolute right-2 top-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                {showCredential ? (
                  <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
            </div>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-md bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {submitting ? 'Autenticando...' : 'Entrar no Painel'}
            </button>
          </div>

          {(localError || authError) && (
            <p role="alert" className="text-xs text-red-700">
              {localError ?? authError}
            </p>
          )}
        </form>
      )}

      {showManualBearer && (
        <BearerTokenBar
          apiToken={apiToken}
          authError={authError}
          onApplyToken={onApplyToken}
          onClearToken={onClearToken}
          inputId="recompra-core-token"
        />
      )}
    </div>
  );
}
