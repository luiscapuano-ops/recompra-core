import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Check,
  Minus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserPlus,
} from 'lucide-react';

type AdminRole = 'super_admin' | 'curator' | 'viewer';

interface AdminUserRow {
  id: string;
  email: string;
  display_name: string;
  role: AdminRole;
  active: boolean;
  updated_at: string | null;
  seeded?: boolean;
}

interface PermissionMatrixRow {
  role: AdminRole;
  label: string;
  description: string;
  permissions: {
    manage_rbac: boolean;
    curate_catalog: boolean;
    run_ai_batch: boolean;
    recalculate_users: boolean;
    export_explorer: boolean;
    view_diagnostics: boolean;
  };
}

interface RbacGovernanceTabProps {
  apiToken: string;
  reloadTick: number;
  onAuthFailure: (response: Response) => Promise<void>;
  onUsersChanged: () => void;
}

const ROLE_LABELS: Record<AdminRole, string> = {
  super_admin: 'Super Admin',
  curator: 'Curador',
  viewer: 'Auditor (Somente Leitura)',
};

const PERMISSION_COLUMNS: ReadonlyArray<{
  key: keyof PermissionMatrixRow['permissions'];
  label: string;
}> = [
  { key: 'manage_rbac', label: 'Gerir RBAC' },
  { key: 'curate_catalog', label: 'Curar Catálogo' },
  { key: 'run_ai_batch', label: 'Executar IA' },
  { key: 'recalculate_users', label: 'Recalcular Usuários' },
  { key: 'export_explorer', label: 'Exportar Local' },
  { key: 'view_diagnostics', label: 'Diagnóstico' },
];

export function RbacGovernanceTab({
  apiToken,
  reloadTick,
  onAuthFailure,
  onUsersChanged,
}: RbacGovernanceTabProps) {
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [matrix, setMatrix] = useState<PermissionMatrixRow[]>([]);
  const [activeSuperAdmins, setActiveSuperAdmins] = useState<number>(1);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedbackMsg, setFeedbackMsg] = useState<string | null>(null);

  const [newEmail, setNewEmail] = useState<string>('');
  const [newName, setNewName] = useState<string>('');
  const [newRole, setNewRole] = useState<AdminRole>('curator');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [mutatingId, setMutatingId] = useState<string | null>(null);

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

  const loadRbac = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/admin/rbac/admin-users', {
        headers: buildHeaders(false),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        users?: AdminUserRow[];
        matrix?: PermissionMatrixRow[];
        active_super_admins?: number;
        error?: { message?: string };
      };
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error?.message ?? 'Não foi possível carregar os usuários RBAC.');
        return;
      }
      setUsers(data.users ?? []);
      setMatrix(data.matrix ?? []);
      setActiveSuperAdmins(data.active_super_admins ?? 0);
    } catch {
      setErrorMsg('Falha de comunicação ao carregar a coleção admin_users.');
    } finally {
      setLoading(false);
    }
  }, [buildHeaders, onAuthFailure]);

  useEffect(() => {
    void loadRbac();
  }, [loadRbac, reloadTick]);

  const handleAddUser = async (event: FormEvent) => {
    event.preventDefault();
    const emailTrimmed = newEmail.trim();
    if (!emailTrimmed) return;

    setSubmitting(true);
    setErrorMsg(null);
    setFeedbackMsg(null);

    try {
      const res = await fetch('/api/admin/rbac/admin-users', {
        method: 'PUT',
        headers: buildHeaders(true),
        body: JSON.stringify({
          email: emailTrimmed,
          display_name: newName.trim(),
          role: newRole,
          active: true,
        }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        user?: AdminUserRow;
        error?: { message?: string };
      };
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error?.message ?? 'Não foi possível salvar o usuário administrativo.');
        return;
      }

      setNewEmail('');
      setNewName('');
      setNewRole('curator');
      setFeedbackMsg(`Usuário ${data.user?.email ?? emailTrimmed} salvo em admin_users.`);
      await loadRbac();
      onUsersChanged();
    } catch {
      setErrorMsg('Erro de rede ao cadastrar usuário em admin_users.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleChangeRole = async (user: AdminUserRow, nextRole: AdminRole) => {
    if (user.role === nextRole) return;
    setMutatingId(user.id);
    setErrorMsg(null);
    setFeedbackMsg(null);

    try {
      const res = await fetch('/api/admin/rbac/admin-users', {
        method: 'PUT',
        headers: buildHeaders(true),
        body: JSON.stringify({
          email: user.email,
          display_name: user.display_name,
          role: nextRole,
          active: user.active,
        }),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        error?: { message?: string };
      };
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error?.message ?? 'Não foi possível atualizar o perfil.');
        return;
      }
      setFeedbackMsg(`Perfil de ${user.email} atualizado para ${ROLE_LABELS[nextRole]}.`);
      await loadRbac();
      onUsersChanged();
    } catch {
      setErrorMsg('Erro de rede ao atualizar perfil RBAC.');
    } finally {
      setMutatingId(null);
    }
  };

  const handleDeleteUser = async (user: AdminUserRow) => {
    setMutatingId(user.id);
    setErrorMsg(null);
    setFeedbackMsg(null);

    try {
      const res = await fetch(`/api/admin/rbac/admin-users/${encodeURIComponent(user.id)}`, {
        method: 'DELETE',
        headers: buildHeaders(false),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        error?: { message?: string };
      };
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error?.message ?? 'Não foi possível remover o usuário.');
        return;
      }
      setFeedbackMsg(`Acesso de ${user.email} revogado da coleção admin_users.`);
      await loadRbac();
      onUsersChanged();
    } catch {
      setErrorMsg('Erro de rede ao revogar acesso administrativo.');
    } finally {
      setMutatingId(null);
    }
  };

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Perfis & Permissões (RBAC)
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Matriz de privilégios e gestão persistida na coleção{' '}
            <code className="font-mono text-xs text-slate-700">admin_users</code> com proteção
            obrigatória do último Super Admin ativo.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadRbac()}
          disabled={loading}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>Atualizar RBAC</span>
        </button>
      </div>

      {/* Feedback / Erros (incluindo proteção 409 do último super_admin) */}
      {errorMsg && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800"
        >
          {errorMsg}
        </div>
      )}
      {feedbackMsg && (
        <div
          role="status"
          className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs font-medium text-emerald-800"
        >
          {feedbackMsg}
        </div>
      )}

      {/* Matriz de Permissões */}
      <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-slate-600" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-slate-900">Matriz de Permissões RBAC</h2>
          </div>
          <span className="text-xs text-slate-500 tabular-nums">
            Super Admins ativos: <strong className="text-slate-900">{activeSuperAdmins}</strong>
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
              <tr>
                <th className="px-5 py-3 font-semibold">Perfil</th>
                {PERMISSION_COLUMNS.map((col) => (
                  <th key={col.key} className="px-3 py-3 text-center font-semibold">
                    {col.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {matrix.map((row) => (
                <tr key={row.role}>
                  <td className="px-5 py-3.5">
                    <div className="font-semibold text-slate-900">
                      {row.label}{' '}
                      <span className="font-mono text-[11px] font-normal text-slate-500">
                        ({row.role})
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-500">{row.description}</p>
                  </td>
                  {PERMISSION_COLUMNS.map((col) => {
                    const allowed = row.permissions[col.key];
                    return (
                      <td key={col.key} className="px-3 py-3.5 text-center">
                        {allowed ? (
                          <span
                            className="inline-flex h-6 w-6 items-center justify-center rounded border border-emerald-200 bg-emerald-50 text-emerald-700"
                            title="Permitido"
                          >
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          </span>
                        ) : (
                          <span
                            className="inline-flex h-6 w-6 items-center justify-center rounded border border-slate-200 bg-slate-50 text-slate-400"
                            title="Sem permissão"
                          >
                            <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Formulário de cadastro / promoção + Tabela de usuários */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <form
          onSubmit={(e) => void handleAddUser(e)}
          className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 lg:col-span-4 self-start"
        >
          <div className="flex items-center gap-2">
            <UserPlus className="h-4 w-4 text-slate-600" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-slate-900">Conceder ou Atualizar Acesso</h2>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="rbac-email" className="block text-xs font-medium text-slate-700">
              E-mail corporativo / Google
            </label>
            <input
              id="rbac-email"
              type="email"
              required
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              placeholder="curador@recompra.app"
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:bg-white focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="rbac-name" className="block text-xs font-medium text-slate-700">
              Nome de exibição
            </label>
            <input
              id="rbac-name"
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Ex.: Equipe de Curadoria"
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:bg-white focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="rbac-role" className="block text-xs font-medium text-slate-700">
              Perfil RBAC
            </label>
            <select
              id="rbac-role"
              value={newRole}
              onChange={(e) => setNewRole(e.target.value as AdminRole)}
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-900 focus:border-slate-900 focus:outline-none"
            >
              <option value="super_admin">Super Admin (super_admin)</option>
              <option value="curator">Curador (curator)</option>
              <option value="viewer">Auditor Somente Leitura (viewer)</option>
            </select>
          </div>

          <button
            type="submit"
            disabled={submitting || !newEmail.trim()}
            className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
          >
            {submitting ? 'Salvando em admin_users...' : 'Salvar usuário em admin_users'}
          </button>
        </form>

        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden lg:col-span-8">
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
            <h2 className="text-sm font-semibold text-slate-900">
              Usuários Administrativos ({users.length})
            </h2>
            <span className="font-mono text-[11px] text-slate-500">Firestore · admin_users</span>
          </div>

          {loading && users.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">
              Consultando coleção admin_users...
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="px-5 py-3 font-semibold">Usuário</th>
                    <th className="px-4 py-3 font-semibold">Perfil</th>
                    <th className="px-4 py-3 font-semibold">Status</th>
                    <th className="px-5 py-3 text-right font-semibold">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {users.map((user) => {
                    const isLastSuperAdmin =
                      user.role === 'super_admin' && user.active && activeSuperAdmins <= 1;
                    const busy = mutatingId === user.id;

                    return (
                      <tr key={user.id} className="hover:bg-slate-50">
                        <td className="px-5 py-3.5">
                          <div className="font-medium text-slate-900">
                            {user.display_name || 'Administrador'}
                          </div>
                          <div className="font-mono text-[11px] text-slate-500">{user.email}</div>
                        </td>
                        <td className="px-4 py-3.5">
                          <select
                            aria-label={`Alterar perfil de ${user.email}`}
                            value={user.role}
                            disabled={busy}
                            onChange={(e) =>
                              void handleChangeRole(user, e.target.value as AdminRole)
                            }
                            className="rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-900 focus:border-slate-900 focus:outline-none disabled:opacity-50"
                          >
                            <option value="super_admin">Super Admin (super_admin)</option>
                            <option value="curator">Curador (curator)</option>
                            <option value="viewer">Auditor (viewer)</option>
                          </select>
                        </td>
                        <td className="px-4 py-3.5">
                          <span
                            className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${
                              user.active
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                : 'border-slate-200 bg-slate-100 text-slate-600'
                            }`}
                          >
                            {user.active ? 'Ativo' : 'Inativo'}
                          </span>
                          {isLastSuperAdmin && (
                            <p className="mt-1 text-[10px] text-slate-400">
                              Protegido (último Super Admin)
                            </p>
                          )}
                        </td>
                        <td className="px-5 py-3.5 text-right">
                          <button
                            type="button"
                            disabled={busy || isLastSuperAdmin}
                            onClick={() => void handleDeleteUser(user)}
                            title={
                              isLastSuperAdmin
                                ? 'Não é permitido remover o último Super Admin ativo.'
                                : 'Revogar acesso administrativo'
                            }
                            className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-red-700 hover:border-red-300 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Revogar</span>
                          </button>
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
    </section>
  );
}
