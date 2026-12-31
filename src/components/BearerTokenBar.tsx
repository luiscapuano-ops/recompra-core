import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, KeyRound, ShieldCheck } from 'lucide-react';

interface BearerTokenBarProps {
  apiToken: string;
  authError: string | null;
  apiTokenConfigured?: boolean;
  onApplyToken: (nextToken: string) => void;
  onClearToken: () => void;
  inputId?: string;
}

/**
 * Barra discreta de autenticação Bearer (`RECOMPRA_API_TOKEN` salvo em `sessionStorage`).
 * Quando o token já está validado na sessão (sem erro 401/403), recolhe o campo
 * para um indicador compacto ("Sessão autenticada") com botão discreto "Alterar token".
 */
export function BearerTokenBar({
  apiToken,
  authError,
  apiTokenConfigured,
  onApplyToken,
  onClearToken,
  inputId = 'recompra-bearer-token',
}: BearerTokenBarProps) {
  const [draft, setDraft] = useState<string>(apiToken);
  const [showToken, setShowToken] = useState<boolean>(false);
  const [editing, setEditing] = useState<boolean>(false);

  const isAuthenticated = apiToken.trim().length > 0 && !authError;
  const showCompact = isAuthenticated && !editing;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    onApplyToken(draft.trim());
    setEditing(false);
  };

  if (showCompact) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-4 py-2.5">
        <div className="flex items-center gap-2 text-xs text-slate-700">
          <ShieldCheck className="h-4 w-4 text-emerald-600 shrink-0" aria-hidden="true" />
          <span className="font-semibold text-emerald-700">Sessão autenticada</span>
          <span className="text-slate-400" aria-hidden="true">
            ·
          </span>
          <span className="text-slate-500">
            Bearer ativo em <code className="font-mono text-slate-700">sessionStorage</code>
          </span>
        </div>

        <button
          type="button"
          onClick={() => {
            setDraft(apiToken);
            setEditing(true);
          }}
          className="text-xs font-medium text-slate-600 underline underline-offset-4 hover:text-slate-900 cursor-pointer"
        >
          Alterar token
        </button>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className={`flex flex-col gap-3 rounded-lg border px-4 py-3 sm:flex-row sm:items-center sm:justify-between ${
        authError ? 'border-red-300 bg-red-50/40' : 'border-slate-200 bg-white'
      }`}
    >
      <div className="flex items-center gap-2.5 shrink-0">
        <KeyRound
          className={`h-4 w-4 ${authError ? 'text-red-600' : 'text-slate-400'}`}
          aria-hidden="true"
        />
        <label htmlFor={inputId} className="text-xs font-medium text-slate-700 whitespace-nowrap">
          Token da API (Bearer)
        </label>
      </div>

      <div className="flex flex-1 flex-wrap items-center gap-2 sm:justify-end">
        <div className="relative flex-1 sm:max-w-sm">
          <input
            id={inputId}
            type={showToken ? 'text' : 'password'}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Cole o RECOMPRA_API_TOKEN (salvo apenas nesta sessão)"
            autoComplete="off"
            className="w-full rounded-md border border-slate-300 bg-white py-1.5 pl-3 pr-8 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setShowToken((prev) => !prev)}
            aria-label={showToken ? 'Ocultar token' : 'Mostrar token'}
            className="absolute right-2 top-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
          >
            {showToken ? (
              <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
        </div>

        <button
          type="submit"
          className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
        >
          Aplicar
        </button>

        {editing && isAuthenticated && (
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Cancelar
          </button>
        )}

        {apiToken.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setDraft('');
              setEditing(false);
              onClearToken();
            }}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Limpar
          </button>
        )}

        {!editing && (
          <span className="text-[11px] text-slate-500 whitespace-nowrap">
            {authError
              ? 'Autenticação pendente'
              : apiTokenConfigured
                ? 'Exigido pelo servidor'
                : 'Opcional localmente'}
          </span>
        )}
      </div>
    </form>
  );
}
