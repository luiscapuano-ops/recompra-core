import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { getDb, getFirebaseApp } from '../config/firebase.ts';
import { applyIngestPurchaseCorsHeaders } from './ingestPurchase.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';
import type { VerifiedFirebaseUser } from './userOnboardingRoutes.ts';
import {
  buildDefaultUserTierMatrix,
  FirestoreUserTierStore,
  refreshAndPersistUserTier,
  setManualUserTierLevel,
  TIER_FEATURE_KEYS,
  type TierFeatureKey,
  type TierLevelNumber,
  type UserTierStore,
} from '../services/userTierService.ts';
import {
  buildDefaultLifecycleTemplates,
  FirestoreLifecycleEmailStore,
  LIFECYCLE_STAGE_KEYS,
  listLifecycleEmailLogs,
  sendLifecycleTestEmail,
  triggerLifecycleEmailIfNeeded,
  type LifecycleEmailDeps,
  type LifecycleEmailStageKey,
  type LifecycleEmailStore,
} from '../services/lifecycleEmailService.ts';
import { getNfInboxPublicConfigStatus } from '../services/nfInboxEmailService.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';
const SAFE_UID_REGEX = /^[a-zA-Z0-9._:@-]{1,128}$/;
const DEFAULT_FIRST_LOGIN_EMAIL_TIMEOUT_MS = 6_000;

export interface UserTierAndLifecycleRoutesDeps {
  verifyFirebaseIdToken?: (idToken: string) => Promise<VerifiedFirebaseUser | null>;
  tierStore?: UserTierStore;
  lifecycleStore?: LifecycleEmailStore;
  lifecycleEmailDeps?: LifecycleEmailDeps;
  emailTimeoutMs?: number;
  allowedOrigins?: ReadonlyArray<string>;
  nowFn?: () => Date;
}

export interface AdminTierAndLifecycleRoutesDeps {
  apiToken?: string;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  tierStore?: UserTierStore;
  lifecycleStore?: LifecycleEmailStore;
  lifecycleEmailDeps?: LifecycleEmailDeps;
  envSource?: NodeJS.ProcessEnv;
  nowFn?: () => Date;
}

function extractBearerToken(req: Request): string | null {
  const auth = req.header('authorization')?.trim() ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : null;
}

function timingSafeMatches(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function getConfiguredApiToken(override?: string): string | null {
  const raw = override !== undefined ? override : (process.env.RECOMPRA_API_TOKEN ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function defaultVerifyFirebaseIdToken(
  idToken: string,
): Promise<VerifiedFirebaseUser | null> {
  try {
    const decoded = await getAuth(getFirebaseApp()).verifyIdToken(idToken);
    if (!decoded?.uid || typeof decoded.uid !== 'string') return null;
    return {
      uid: decoded.uid,
      email: typeof decoded.email === 'string' ? decoded.email : undefined,
      name: typeof decoded.name === 'string' ? decoded.name : undefined,
    };
  } catch {
    return null;
  }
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

function createAdminAuthMiddleware(deps?: AdminTierAndLifecycleRoutesDeps) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (hasVerifiedSuperAdminSession(req)) {
      next();
      return;
    }
    const expectedToken = getConfiguredApiToken(deps?.apiToken);
    if (!expectedToken) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'ADMIN_API_DISABLED',
          message: 'RECOMPRA_API_TOKEN não configurado no servidor.',
        },
      });
      return;
    }

    const providedToken = extractBearerToken(req);
    if (!providedToken || !timingSafeMatches(providedToken, expectedToken)) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Autenticação obrigatória via Authorization: Bearer.',
        },
      });
      return;
    }

    const actorEmail = (req.header('x-admin-email') ?? '').trim().toLowerCase();
    const adminUsers = await (deps?.listAdminUsers ? deps.listAdminUsers() : defaultListAdminUsers());
    if (actorEmail) {
      const matched = adminUsers.find(
        (u) => u.email.trim().toLowerCase() === actorEmail && u.active,
      );
      if (!matched || matched.role !== 'super_admin') {
        res.status(403).json({
          ok: false,
          error: {
            code: 'FORBIDDEN_RBAC',
            message: 'Acesso restrito a administradores com perfil super_admin.',
          },
        });
        return;
      }
    } else {
      const hasSuperAdmin = adminUsers.some((u) => u.role === 'super_admin' && u.active);
      if (!hasSuperAdmin) {
        res.status(403).json({
          ok: false,
          error: {
            code: 'FORBIDDEN_RBAC',
            message: 'Nenhum perfil super_admin ativo encontrado na política RBAC.',
          },
        });
        return;
      }
    }

    next();
  };
}

const TierFeaturePatchSchema = z.object({
  min_level: z.number().int().min(1).max(6).optional(),
  globally_enabled: z.boolean().optional(),
  label: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().min(1).max(300).optional(),
});

const UpdateTierMatrixBodySchema = z.object({
  reset_default: z.boolean().optional(),
  open_test_mode: z.boolean().optional(),
  enforce_monthly_nf_rule: z.boolean().optional(),
  monthly_nf_required_count: z.number().int().min(1).max(10).optional(),
  monthly_grace_days: z.number().int().min(0).max(30).optional(),
  features: z.record(z.string(), TierFeaturePatchSchema).optional(),
});

const UpdateUserTierBodySchema = z.object({
  level: z.number().int().min(1).max(6).nullable().optional(),
  manual_level_override: z.boolean(),
  reason: z.string().trim().max(240).optional(),
});

const LifecycleStageKeyEnum = z.enum([
  'first_login',
  'basal_created',
  'first_cart',
  'no_receipt_nudge',
]);

const LifecycleTemplatePatchSchema = z.object({
  enabled: z.boolean().optional(),
  rule_summary: z.string().trim().min(1).max(300).optional(),
  extra_days_after_cycle: z.number().int().min(0).max(60).optional(),
  subject: z.string().trim().min(1).max(200).optional(),
  body_text: z.string().trim().min(1).max(12_000).optional(),
  cta_label: z.string().trim().max(80).optional(),
  cta_url: z.string().trim().max(500).optional(),
});

const UpdateLifecycleTemplatesBodySchema = z.object({
  reset_stage: z
    .enum(['first_login', 'basal_created', 'first_cart', 'no_receipt_nudge', 'all'])
    .optional(),
  stage_key: LifecycleStageKeyEnum.optional(),
  template: LifecycleTemplatePatchSchema.optional(),
  templates: z.record(z.string(), LifecycleTemplatePatchSchema).optional(),
});

const TestLifecycleEmailBodySchema = z.object({
  stage_key: LifecycleStageKeyEnum,
  to_email: z.string().trim().email('Informe um e-mail válido para o envio de teste.'),
  override_template: z
    .object({
      subject: z.string().trim().max(200).optional(),
      body_text: z.string().max(12_000).optional(),
      cta_label: z.string().trim().max(80).optional(),
      cta_url: z.string().trim().max(500).optional(),
    })
    .optional(),
});

const ListLifecycleEmailLogsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  stage: z
    .enum(['all', 'first_login', 'basal_created', 'first_cart', 'no_receipt_nudge'])
    .optional(),
});

/**
 * Rotas self-service autenticadas via Firebase ID Token (`Authorization: Bearer`):
 * - `GET /api/users/me/tier`
 * - `POST /api/users/first-login`
 *
 * Isolamento estrito: usa exclusivamente o `uid` verificado do token (nunca confia em `uid` do body).
 */
export function createUserTierAndLifecycleRouter(
  deps?: UserTierAndLifecycleRoutesDeps,
): Router {
  const router = express.Router();
  const verifyFirebaseIdToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;
  const nowFn = deps?.nowFn ?? (() => new Date());
  const emailTimeoutMs =
    typeof deps?.emailTimeoutMs === 'number' &&
    Number.isFinite(deps.emailTimeoutMs) &&
    deps.emailTimeoutMs > 0
      ? Math.trunc(deps.emailTimeoutMs)
      : DEFAULT_FIRST_LOGIN_EMAIL_TIMEOUT_MS;

  const authenticateUser = async (
    req: Request,
    res: Response,
  ): Promise<VerifiedFirebaseUser | null> => {
    const idToken = extractBearerToken(req);
    if (!idToken) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Cabeçalho Authorization: Bearer <Firebase ID Token> é obrigatório.',
        },
      });
      return null;
    }
    const verified = await verifyFirebaseIdToken(idToken);
    if (!verified?.uid || !SAFE_UID_REGEX.test(verified.uid.trim())) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Firebase ID Token inválido ou expirado.',
        },
      });
      return null;
    }
    return {
      uid: verified.uid.trim(),
      email: verified.email,
      name: verified.name,
    };
  };

  router.options('/me/tier', (req: Request, res: Response) => {
    applyIngestPurchaseCorsHeaders(req, res, deps?.allowedOrigins);
    res.status(204).end();
  });

  router.get('/me/tier', async (req: Request, res: Response) => {
    applyIngestPurchaseCorsHeaders(req, res, deps?.allowedOrigins);
    const verified = await authenticateUser(req, res);
    if (!verified) return;

    try {
      const store = deps?.tierStore ?? new FirestoreUserTierStore();
      const evaluated = await refreshAndPersistUserTier(
        {
          uid: verified.uid,
          fallbackEmail: verified.email ?? null,
        },
        { store, nowFn },
      );

      res.status(200).json({
        ok: true,
        ...evaluated,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'USER_TIER_FETCH_ERROR',
          message:
            err instanceof Error && err.message.trim().length > 0
              ? err.message.trim()
              : 'Erro ao calcular o nível de perfil do usuário.',
        },
      });
    }
  });

  router.options('/first-login', (req: Request, res: Response) => {
    applyIngestPurchaseCorsHeaders(req, res, deps?.allowedOrigins);
    res.status(204).end();
  });

  router.post('/first-login', async (req: Request, res: Response) => {
    applyIngestPurchaseCorsHeaders(req, res, deps?.allowedOrigins);
    const verified = await authenticateUser(req, res);
    if (!verified) return;

    try {
      const now = nowFn();
      const nowIso = now.toISOString();
      const tierStore = deps?.tierStore ?? new FirestoreUserTierStore();
      const snapshot = await tierStore.getUserTierSnapshot(verified.uid, verified.email ?? null);
      const alreadyHasFirstLogin = Boolean(
        snapshot.userDoc?.first_login_at || snapshot.userDoc?.firstLoginAt,
      );

      const extraPatch: Record<string, unknown> = {
        last_login_at: nowIso,
        ...(alreadyHasFirstLogin ? {} : { first_login_at: nowIso }),
        ...(verified.email && !snapshot.userDoc?.email ? { email: verified.email.trim().toLowerCase() } : {}),
        ...(verified.name && !snapshot.userDoc?.displayName ? { displayName: verified.name.trim() } : {}),
      };

      const evaluated = await refreshAndPersistUserTier(
        {
          uid: verified.uid,
          fallbackEmail: verified.email ?? null,
          extraUserPatch: extraPatch,
        },
        { store: tierStore, nowFn: () => now },
      );

      // Disparo idempotente e não-bloqueante do e-mail (a) `first_login`
      const lifecycleDeps: LifecycleEmailDeps = {
        ...(deps?.lifecycleEmailDeps ?? {}),
        ...(deps?.lifecycleStore ? { store: deps.lifecycleStore } : {}),
        nowFn: () => now,
      };

      const emailPromise = triggerLifecycleEmailIfNeeded(
        {
          uid: verified.uid,
          stageKey: 'first_login',
          recipientEmail: verified.email ?? null,
          recipientName: verified.name ?? null,
          variables: {
            nivel_atual: `Nível ${evaluated.tier_profile.level} — ${evaluated.tier_profile.level_name}`,
          },
        },
        lifecycleDeps,
      ).catch(() => ({
        stage_key: 'first_login' as const,
        status: 'failed_non_blocking' as const,
        sent_at: null,
        recipient_email: verified.email ?? null,
        gmail_message_id: null,
        subject: null,
      }));

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const sentinel = Symbol('first_login_email_timeout');
      let emailStatus: string = 'queued_background';

      try {
        const raceRes = await Promise.race([
          emailPromise,
          new Promise<typeof sentinel>((resolve) => {
            timeoutHandle = setTimeout(() => resolve(sentinel), emailTimeoutMs);
          }),
        ]);
        if (raceRes === sentinel) {
          emailStatus = 'queued_background';
          void emailPromise.catch(() => {});
        } else {
          emailStatus = raceRes.status;
        }
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }

      res.status(200).json({
        ok: true,
        uid: verified.uid,
        first_login_recorded: !alreadyHasFirstLogin,
        tier_profile: evaluated.tier_profile,
        features: evaluated.features,
        open_test_mode: evaluated.open_test_mode,
        email_status: emailStatus,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'FIRST_LOGIN_ERROR',
          message:
            err instanceof Error && err.message.trim().length > 0
              ? err.message.trim()
              : 'Erro ao registrar primeiro login do usuário.',
        },
      });
    }
  });

  return router;
}

/**
 * Rotas administrativas (Bearer + RBAC `super_admin`):
 * - `GET /api/admin/tier-matrix`
 * - `PUT /api/admin/tier-matrix`
 * - `POST /api/admin/users/:uid/tier`
 * - `GET /api/admin/lifecycle-emails/templates`
 * - `PUT /api/admin/lifecycle-emails/templates`
 * - `POST /api/admin/lifecycle-emails/test`
 */
export function createAdminTierAndLifecycleRouter(
  deps?: AdminTierAndLifecycleRoutesDeps,
): Router {
  const router = express.Router();
  const requireAdmin = createAdminAuthMiddleware(deps);
  const nowFn = deps?.nowFn ?? (() => new Date());

  router.get('/tier-matrix', requireAdmin, async (_req: Request, res: Response) => {
    try {
      const store = deps?.tierStore ?? new FirestoreUserTierStore();
      const matrix = await store.getTierMatrix();
      res.status(200).json({ ok: true, matrix });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'TIER_MATRIX_READ_ERROR',
          message: err instanceof Error ? err.message : 'Falha ao ler config/user_tier_matrix.',
        },
      });
    }
  });

  router.put('/tier-matrix', requireAdmin, async (req: Request, res: Response) => {
    const parsed = UpdateTierMatrixBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Payload inválido para PUT /api/admin/tier-matrix.',
        },
      });
      return;
    }

    try {
      const actorEmail = (req.header('x-admin-email') ?? '').trim() || DEFAULT_PRIMARY_ADMIN_EMAIL;
      const nowIso = nowFn().toISOString();
      const store = deps?.tierStore ?? new FirestoreUserTierStore();
      const current = parsed.data.reset_default
        ? buildDefaultUserTierMatrix()
        : await store.getTierMatrix();

      if (typeof parsed.data.open_test_mode === 'boolean') {
        current.open_test_mode = parsed.data.open_test_mode;
      }
      if (typeof parsed.data.enforce_monthly_nf_rule === 'boolean') {
        current.enforce_monthly_nf_rule = parsed.data.enforce_monthly_nf_rule;
      }
      if (typeof parsed.data.monthly_nf_required_count === 'number') {
        current.monthly_nf_required_count = parsed.data.monthly_nf_required_count;
      }
      if (typeof parsed.data.monthly_grace_days === 'number') {
        current.monthly_grace_days = parsed.data.monthly_grace_days;
      }

      if (parsed.data.features) {
        const validKeys = new Set<string>(TIER_FEATURE_KEYS);
        for (const [key, patch] of Object.entries(parsed.data.features)) {
          if (!validKeys.has(key)) continue;
          const featKey = key as TierFeatureKey;
          const existingFeat = current.features[featKey];
          current.features[featKey] = {
            ...existingFeat,
            ...(typeof patch.min_level === 'number'
              ? { min_level: patch.min_level as TierLevelNumber }
              : {}),
            ...(typeof patch.globally_enabled === 'boolean'
              ? { globally_enabled: patch.globally_enabled }
              : {}),
            ...(patch.label ? { label: patch.label } : {}),
            ...(patch.description ? { description: patch.description } : {}),
          };
        }
      }

      const saved = await store.saveTierMatrix(current, actorEmail, nowIso);
      res.status(200).json({ ok: true, matrix: saved });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'TIER_MATRIX_SAVE_ERROR',
          message: err instanceof Error ? err.message : 'Falha ao salvar config/user_tier_matrix.',
        },
      });
    }
  });

  router.post('/users/:uid/tier', requireAdmin, async (req: Request, res: Response) => {
    const rawUid = typeof req.params.uid === 'string' ? req.params.uid.trim() : '';
    if (!rawUid || !SAFE_UID_REGEX.test(rawUid)) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_UID',
          message: 'Identificador uid inválido.',
        },
      });
      return;
    }

    const parsed = UpdateUserTierBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Payload inválido para promoção manual de nível.',
        },
      });
      return;
    }

    if (parsed.data.manual_level_override && typeof parsed.data.level !== 'number') {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Informe level (1 a 6) quando manual_level_override for true.',
        },
      });
      return;
    }

    try {
      const actorEmail = (req.header('x-admin-email') ?? '').trim() || DEFAULT_PRIMARY_ADMIN_EMAIL;
      const store = deps?.tierStore ?? new FirestoreUserTierStore();
      const evaluated = await setManualUserTierLevel(
        {
          uid: rawUid,
          level: (parsed.data.level ?? null) as TierLevelNumber | null,
          manualOverride: parsed.data.manual_level_override,
          actorEmail,
          reason: parsed.data.reason ?? null,
        },
        { store, nowFn },
      );

      res.status(200).json({
        ok: true,
        ...evaluated,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'USER_TIER_OVERRIDE_ERROR',
          message: err instanceof Error ? err.message : 'Falha ao atualizar nível do usuário.',
        },
      });
    }
  });

  router.get('/lifecycle-emails/templates', requireAdmin, async (_req: Request, res: Response) => {
    try {
      const store =
        deps?.lifecycleStore ?? deps?.lifecycleEmailDeps?.store ?? new FirestoreLifecycleEmailStore();
      const config = await store.getTemplatesConfig();
      const inboxStatus = getNfInboxPublicConfigStatus(deps?.envSource);
      res.status(200).json({
        ok: true,
        config,
        sender_configured: inboxStatus.configured,
        sender_email: inboxStatus.inbox_email,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'LIFECYCLE_TEMPLATES_READ_ERROR',
          message:
            err instanceof Error
              ? err.message
              : 'Falha ao carregar modelos em config/lifecycle_email_templates.',
        },
      });
    }
  });

  router.put('/lifecycle-emails/templates', requireAdmin, async (req: Request, res: Response) => {
    const parsed = UpdateLifecycleTemplatesBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ??
            'Payload inválido para PUT /api/admin/lifecycle-emails/templates.',
        },
      });
      return;
    }

    try {
      const actorEmail = (req.header('x-admin-email') ?? '').trim() || DEFAULT_PRIMARY_ADMIN_EMAIL;
      const nowIso = nowFn().toISOString();
      const store =
        deps?.lifecycleStore ?? deps?.lifecycleEmailDeps?.store ?? new FirestoreLifecycleEmailStore();
      const current = await store.getTemplatesConfig();
      const defaults = buildDefaultLifecycleTemplates();

      if (parsed.data.reset_stage) {
        const stagesToReset: LifecycleEmailStageKey[] =
          parsed.data.reset_stage === 'all'
            ? [...LIFECYCLE_STAGE_KEYS]
            : [parsed.data.reset_stage];
        for (const stage of stagesToReset) {
          const prevSentCount = current.templates[stage].sent_count ?? 0;
          current.templates[stage] = {
            ...defaults.templates[stage],
            sent_count: prevSentCount,
            updated_at: nowIso,
            updated_by: actorEmail,
          };
        }
      }

      const applyPatch = (
        stageKey: LifecycleEmailStageKey,
        patch: z.infer<typeof LifecycleTemplatePatchSchema>,
      ) => {
        const prev = current.templates[stageKey];
        current.templates[stageKey] = {
          ...prev,
          ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
          ...(patch.rule_summary ? { rule_summary: patch.rule_summary } : {}),
          ...(stageKey === 'no_receipt_nudge' && typeof patch.extra_days_after_cycle === 'number'
            ? { extra_days_after_cycle: patch.extra_days_after_cycle }
            : {}),
          ...(patch.subject ? { subject: patch.subject } : {}),
          ...(patch.body_text ? { body_text: patch.body_text } : {}),
          ...(typeof patch.cta_label === 'string' ? { cta_label: patch.cta_label } : {}),
          ...(patch.cta_url ? { cta_url: patch.cta_url } : {}),
          updated_at: nowIso,
          updated_by: actorEmail,
        };
      };

      if (parsed.data.stage_key && parsed.data.template) {
        applyPatch(parsed.data.stage_key, parsed.data.template);
      }

      if (parsed.data.templates) {
        const validStages = new Set<string>(LIFECYCLE_STAGE_KEYS);
        for (const [k, patch] of Object.entries(parsed.data.templates)) {
          if (validStages.has(k)) {
            applyPatch(k as LifecycleEmailStageKey, patch);
          }
        }
      }

      const saved = await store.saveTemplatesConfig(current, actorEmail, nowIso);
      res.status(200).json({ ok: true, config: saved });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'LIFECYCLE_TEMPLATES_SAVE_ERROR',
          message:
            err instanceof Error
              ? err.message
              : 'Falha ao salvar modelos em config/lifecycle_email_templates.',
        },
      });
    }
  });

  router.post('/lifecycle-emails/test', requireAdmin, async (req: Request, res: Response) => {
    const parsed = TestLifecycleEmailBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ??
            'Payload inválido para POST /api/admin/lifecycle-emails/test.',
        },
      });
      return;
    }

    try {
      const store =
        deps?.lifecycleStore ?? deps?.lifecycleEmailDeps?.store ?? new FirestoreLifecycleEmailStore();
      const result = await sendLifecycleTestEmail(
        {
          stageKey: parsed.data.stage_key,
          toEmail: parsed.data.to_email,
          overrideTemplate: parsed.data.override_template,
        },
        {
          ...(deps?.lifecycleEmailDeps ?? {}),
          store,
          envSource: deps?.envSource ?? deps?.lifecycleEmailDeps?.envSource,
          nowFn,
        },
      );

      if (!result.ok) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'TEST_EMAIL_SEND_FAILED',
            message: result.error ?? 'Não foi possível enviar o e-mail de teste.',
          },
          result,
        });
        return;
      }

      res.status(200).json({
        ok: true,
        result,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'TEST_EMAIL_SEND_ERROR',
          message: err instanceof Error ? err.message : 'Erro interno ao enviar e-mail de teste.',
        },
      });
    }
  });

  router.get('/lifecycle-emails/logs', requireAdmin, async (req: Request, res: Response) => {
    const parsed = ListLifecycleEmailLogsQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ??
            'Parâmetros inválidos para GET /api/admin/lifecycle-emails/logs.',
        },
      });
      return;
    }

    try {
      const limit = parsed.data.limit ?? 50;
      const stage = parsed.data.stage ?? 'all';
      const store =
        deps?.lifecycleStore ?? deps?.lifecycleEmailDeps?.store ?? new FirestoreLifecycleEmailStore();

      const logs = await listLifecycleEmailLogs(
        { limit, stage },
        {
          ...(deps?.lifecycleEmailDeps ?? {}),
          store,
          nowFn,
        },
      );

      const byStage: Record<LifecycleEmailStageKey, number> = {
        first_login: 0,
        basal_created: 0,
        first_cart: 0,
        no_receipt_nudge: 0,
      };
      let sentCount = 0;
      let testCount = 0;
      for (const entry of logs) {
        byStage[entry.stage_key] += 1;
        if (entry.status === 'Teste') {
          testCount += 1;
        } else {
          sentCount += 1;
        }
      }

      res.status(200).json({
        ok: true,
        logs,
        total: logs.length,
        limit,
        stage,
        summary: {
          total: logs.length,
          sent_count: sentCount,
          test_count: testCount,
          by_stage: byStage,
        },
        generated_at: nowFn().toISOString(),
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'LIFECYCLE_LOGS_READ_ERROR',
          message:
            err instanceof Error
              ? err.message
              : 'Falha ao consultar histórico de e-mails enviados no Firestore.',
        },
      });
    }
  });

  return router;
}
