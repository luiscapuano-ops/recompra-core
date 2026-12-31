import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { z } from 'zod';
import { getDb } from '../config/firebase.ts';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';
const SAFE_UID_REGEX = /^[a-zA-Z0-9._:@-]{1,128}$/;

export const UpdateUserFlagsBodySchema = z.object({
  is_test: z.boolean(),
});

export interface AdminUserFlagsStore {
  updateUserFlags(params: {
    uid: string;
    isTest: boolean;
    actorEmail: string;
    nowIso: string;
  }): Promise<{ uid: string; is_test: boolean; updated_at: string }>;
}

export class FirestoreAdminUserFlagsStore implements AdminUserFlagsStore {
  private readonly dbFactory: () => Firestore;

  constructor(dbFactory: () => Firestore = getDb) {
    this.dbFactory = dbFactory;
  }

  async updateUserFlags(params: {
    uid: string;
    isTest: boolean;
    actorEmail: string;
    nowIso: string;
  }): Promise<{ uid: string; is_test: boolean; updated_at: string }> {
    const db = this.dbFactory();
    const userRef = db.collection('users').doc(params.uid);
    await userRef.set(
      {
        is_test: params.isTest,
        is_test_updated_at: params.nowIso,
        is_test_updated_by: params.actorEmail,
      },
      { merge: true },
    );
    return {
      uid: params.uid,
      is_test: params.isTest,
      updated_at: params.nowIso,
    };
  }
}

export interface AdminUserFlagsRoutesDeps {
  store?: AdminUserFlagsStore;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  apiToken?: string;
  nowFn?: () => Date;
}

function getConfiguredApiToken(override?: string): string | null {
  const raw = override !== undefined ? override : (process.env.RECOMPRA_API_TOKEN ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function timingSafeMatches(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function extractBearerToken(req: Request): string | null {
  const auth = req.header('authorization')?.trim() ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : null;
}

async function defaultListAdminUsers(): Promise<AdminUserRbacRecord[]> {
  try {
    const db = getDb();
    const snap = await db.collection('admin_users').limit(200).get();
    if (snap.docs.length === 0) {
      return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
    }
    return snap.docs.map((doc) => {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      const email =
        typeof data.email === 'string' && data.email.trim().length > 0 ? data.email.trim() : doc.id;
      const role = typeof data.role === 'string' ? data.role.trim() : 'viewer';
      return { email, role, active: data.active !== false };
    });
  } catch {
    return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
  }
}

/**
 * Router administrativo fail-closed (`super_admin`) para flags operacionais em `users/{uid}`:
 * - `PATCH /api/admin/users/:uid/flags` — atualiza `{ is_test: boolean }` sem alterar RBAC (`admin_users`)
 *   nem exigir migração dos documentos existentes (ausente = `false`).
 */
export function createAdminUserFlagsRouter(deps?: AdminUserFlagsRoutesDeps): Router {
  const router = express.Router();
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;
  const nowFn = deps?.nowFn ?? (() => new Date());

  const requireAdminBearer = (req: Request, res: Response, next: NextFunction): void => {
    if (hasVerifiedSuperAdminSession(req)) {
      next();
      return;
    }
    const expected = getConfiguredApiToken(deps?.apiToken);
    if (!expected) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Autenticação administrativa obrigatória.',
        },
      });
      return;
    }
    const provided = extractBearerToken(req);
    if (!provided || !timingSafeMatches(provided, expected)) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Token Bearer (RECOMPRA_API_TOKEN) ausente ou inválido.',
        },
      });
      return;
    }
    next();
  };

  const requireSuperAdminRbac = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const adminUsers = await listAdminUsers();
      const requestedEmail = req.header('x-admin-email')?.trim().toLowerCase() ?? '';
      if (requestedEmail) {
        const matched = adminUsers.find(
          (u) => u.email.toLowerCase() === requestedEmail && u.active,
        );
        if (!matched || matched.role !== 'super_admin') {
          res.status(403).json({
            ok: false,
            error: {
              code: 'FORBIDDEN',
              message: 'Acesso restrito a administradores com perfil super_admin.',
            },
          });
          return;
        }
      } else if (!hasVerifiedSuperAdminSession(req)) {
        const hasSuperAdmin = adminUsers.some((u) => u.role === 'super_admin' && u.active);
        if (!hasSuperAdmin) {
          res.status(403).json({
            ok: false,
            error: {
              code: 'FORBIDDEN',
              message: 'Nenhum perfil super_admin ativo encontrado na política RBAC.',
            },
          });
          return;
        }
      }
      next();
    } catch {
      res.status(503).json({
        ok: false,
        error: {
          code: 'RBAC_UNAVAILABLE',
          message: 'Não foi possível validar o perfil RBAC no Firestore.',
        },
      });
    }
  };

  router.patch(
    '/users/:uid/flags',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const uid = typeof req.params.uid === 'string' ? req.params.uid.trim() : '';
      if (!uid || !SAFE_UID_REGEX.test(uid)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_UID',
            message: 'Identificador de usuário (uid) inválido.',
          },
        });
        return;
      }

      const parsed = UpdateUserFlagsBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Informe is_test como booleano.',
          },
        });
        return;
      }

      try {
        const store = deps?.store ?? new FirestoreAdminUserFlagsStore();
        const actorEmail = (req.header('x-admin-email') ?? '').trim() || DEFAULT_PRIMARY_ADMIN_EMAIL;
        const nowIso = nowFn().toISOString();
        const saved = await store.updateUserFlags({
          uid,
          isTest: parsed.data.is_test,
          actorEmail,
          nowIso,
        });
        res.status(200).json({
          ok: true,
          ...saved,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'USER_FLAGS_UPDATE_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Falha ao atualizar flags do usuário.',
          },
        });
      }
    },
  );

  return router;
}
