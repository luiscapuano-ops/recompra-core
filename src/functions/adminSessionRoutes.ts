import express, { type Request, type Response, type Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { getFirebaseApp } from '../config/firebase.ts';
import {
  buildAdminSessionSetCookieHeader,
  buildClearAdminSessionCookieHeader,
  createSignedAdminSessionToken,
  defaultListAdminUsersForSession,
  extractTrustedIapEmail,
  getConfiguredApiToken,
  isActiveSuperAdminEmail,
  timingSafeSecretEquals,
  verifyAdminSessionFromRequest,
  type AdminSessionVerificationDeps,
} from '../services/adminSessionAuthService.ts';

const CreateSessionBodySchema = z.object({
  email: z.string().trim().email('Informe um e-mail administrativo válido.').max(180).optional(),
  credential: z.string().trim().max(512).optional(),
});

export interface AdminSessionRoutesDeps extends AdminSessionVerificationDeps {
  consolePassword?: string;
  verifyFirebaseIdToken?: (idToken: string) => Promise<{ email?: string | null }>;
}

function getConfiguredConsolePassword(
  override?: string,
  envSource: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = override !== undefined ? override : (envSource.ADMIN_CONSOLE_PASSWORD ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractBearer(req: Request): string | null {
  const auth = req.header('authorization')?.trim() ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : null;
}

export function createAdminSessionRouter(deps?: AdminSessionRoutesDeps): Router {
  const router = express.Router();
  const envSource = deps?.envSource ?? process.env;
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsersForSession;

  // GET /api/admin/auth/session
  router.get('/session', async (req: Request, res: Response) => {
    const apiToken = getConfiguredApiToken(deps?.apiToken, envSource);
    const consolePassword = getConfiguredConsolePassword(deps?.consolePassword, envSource);
    const iapEnabled = (envSource.TRUST_IAP_IDENTITY ?? '').trim().toLowerCase() === 'true';

    // 1. Verifica cookie HttpOnly já existente
    const existing = await verifyAdminSessionFromRequest(req, {
      ...deps,
      envSource,
      listAdminUsers,
    });
    if (existing.ok) {
      res.status(200).json({
        ok: true,
        authenticated: true,
        session: existing.session,
        auth_config: {
          bearer_configured: Boolean(apiToken),
          password_configured: Boolean(consolePassword),
          iap_enabled: iapEnabled,
        },
      });
      return;
    }

    // 2. Auto-bootstrap via identidade confiável do Google Cloud IAP (quando explicitamente habilitado)
    const iapEmail = extractTrustedIapEmail(req, envSource);
    if (iapEmail && (await isActiveSuperAdminEmail(iapEmail, listAdminUsers))) {
      const issued = createSignedAdminSessionToken(iapEmail, {
        sessionSecret: deps?.sessionSecret,
        apiToken: deps?.apiToken,
        envSource,
        nowMs: deps?.nowMs,
      });
      res.setHeader(
        'Set-Cookie',
        buildAdminSessionSetCookieHeader({
          token: issued.token,
          maxAgeSec: issued.maxAgeSec,
          req,
          envSource,
        }),
      );
      res.status(200).json({
        ok: true,
        authenticated: true,
        session: { ...issued.session, auth_method: 'iap_header' },
        auth_config: {
          bearer_configured: Boolean(apiToken),
          password_configured: Boolean(consolePassword),
          iap_enabled: iapEnabled,
        },
      });
      return;
    }

    res.status(200).json({
      ok: true,
      authenticated: false,
      session: null,
      auth_config: {
        bearer_configured: Boolean(apiToken),
        password_configured: Boolean(consolePassword),
        iap_enabled: iapEnabled,
      },
    });
  });

  // POST /api/admin/auth/session
  router.post('/session', async (req: Request, res: Response) => {
    const parsed = CreateSessionBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Dados inválidos para iniciar sessão.',
        },
      });
      return;
    }

    const apiToken = getConfiguredApiToken(deps?.apiToken, envSource);
    const consolePassword = getConfiguredConsolePassword(deps?.consolePassword, envSource);
    const bearer = extractBearer(req);
    const credential = parsed.data.credential?.trim() ?? '';
    let verifiedEmail: string | null = null;

    // Caminho A: Troca via Google Cloud IAP confiável
    const iapEmail = extractTrustedIapEmail(req, envSource);
    if (iapEmail) {
      verifiedEmail = iapEmail;
    }

    // Caminho B: Credencial válida (ADMIN_CONSOLE_PASSWORD ou RECOMPRA_API_TOKEN via corpo ou Bearer)
    if (!verifiedEmail) {
      const candidateSecret = credential || bearer || '';
      const matchesApiToken = Boolean(
        apiToken && candidateSecret && timingSafeSecretEquals(candidateSecret, apiToken),
      );
      const matchesConsolePassword = Boolean(
        consolePassword &&
          candidateSecret &&
          timingSafeSecretEquals(candidateSecret, consolePassword),
      );

      if (matchesApiToken || matchesConsolePassword) {
        verifiedEmail = parsed.data.email?.trim().toLowerCase() ?? null;
        if (!verifiedEmail) {
          const users = await listAdminUsers();
          const firstSuperAdmin = users.find((u) => u.active && u.role === 'super_admin');
          verifiedEmail = firstSuperAdmin?.email?.trim().toLowerCase() ?? 'luiscapuano@gmail.com';
        }
      }
    }

    // Caminho C: Firebase ID Token no Authorization: Bearer (verificado via Firebase Admin SDK)
    if (!verifiedEmail && bearer) {
      try {
        const verifyFn =
          deps?.verifyFirebaseIdToken ??
          (async (idToken: string) => {
            const decoded = await getAuth(getFirebaseApp()).verifyIdToken(idToken);
            return { email: decoded.email ?? null };
          });
        const decoded = await verifyFn(bearer);
        if (decoded.email && decoded.email.trim().length > 0) {
          verifiedEmail = decoded.email.trim().toLowerCase();
        }
      } catch {
        // Token não é um Firebase ID Token válido
      }
    }

    // Caminho D: Ambiente local sem RECOMPRA_API_TOKEN nem ADMIN_CONSOLE_PASSWORD (nunca em produção)
    if (
      !verifiedEmail &&
      !apiToken &&
      !consolePassword &&
      envSource.NODE_ENV !== 'production' &&
      parsed.data.email
    ) {
      verifiedEmail = parsed.data.email.trim().toLowerCase();
    }

    if (!verifiedEmail) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'INVALID_CREDENTIALS',
          message:
            'Credencial administrativa inválida ou ausente. Informe um e-mail super_admin e a credencial de acesso configurada no servidor.',
        },
      });
      return;
    }

    const isSuperAdmin = await isActiveSuperAdminEmail(verifiedEmail, listAdminUsers);
    if (!isSuperAdmin) {
      res.status(403).json({
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Acesso restrito a administradores ativos com perfil super_admin em admin_users.',
        },
      });
      return;
    }

    const issued = createSignedAdminSessionToken(verifiedEmail, {
      sessionSecret: deps?.sessionSecret,
      apiToken: deps?.apiToken,
      envSource,
      nowMs: deps?.nowMs,
    });

    res.setHeader(
      'Set-Cookie',
      buildAdminSessionSetCookieHeader({
        token: issued.token,
        maxAgeSec: issued.maxAgeSec,
        req,
        envSource,
      }),
    );

    res.status(200).json({
      ok: true,
      authenticated: true,
      session: issued.session,
    });
  });

  // POST /api/admin/auth/logout
  router.post('/logout', (req: Request, res: Response) => {
    res.setHeader(
      'Set-Cookie',
      buildClearAdminSessionCookieHeader({
        req,
        envSource,
      }),
    );
    res.status(200).json({
      ok: true,
      authenticated: false,
    });
  });

  return router;
}
