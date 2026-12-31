import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getDb } from '../config/firebase.ts';

export const ADMIN_SESSION_COOKIE_NAME = 'recompra_admin_session';
export const DEFAULT_ADMIN_SESSION_TTL_SEC = 12 * 3600; // 12 horas
const DEFAULT_PRIMARY_ADMIN_EMAIL = 'luiscapuano@gmail.com';
const ADMIN_USERS_CACHE_TTL_MS = 30_000;

export type AdminSessionAuthMethod = 'rbac_session_cookie' | 'bearer_token' | 'iap_header';

export interface VerifiedAdminSession {
  email: string;
  role: 'super_admin';
  auth_method: AdminSessionAuthMethod;
  issued_at: string;
  expires_at: string;
}

export interface AdminSessionRequest extends Request {
  adminSession?: VerifiedAdminSession;
}

export interface AdminUserLookupEntry {
  email: string;
  role: string;
  active: boolean;
}

export type ListAdminUsersFn = () => Promise<ReadonlyArray<AdminUserLookupEntry>>;

export interface AdminSessionVerificationDeps {
  sessionSecret?: string;
  apiToken?: string;
  envSource?: NodeJS.ProcessEnv;
  listAdminUsers?: ListAdminUsersFn;
  nowMs?: () => number;
}

interface SignedSessionPayload {
  sub: string;
  role: 'super_admin';
  iat: number;
  exp: number;
  jti: string;
}

// Chave efêmera por processo usada apenas em desenvolvimento/testes quando nenhum segredo de ambiente está definido
const EPHEMERAL_DEV_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

let cachedAdminUsers: { expiresAtMs: number; users: ReadonlyArray<AdminUserLookupEntry> } | null =
  null;

export function clearAdminSessionUsersCache(): void {
  cachedAdminUsers = null;
}

export function timingSafeSecretEquals(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function getConfiguredApiToken(
  override?: string,
  envSource: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = override !== undefined ? override : (envSource.RECOMPRA_API_TOKEN ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveAdminSessionSigningKey(params?: {
  sessionSecret?: string;
  apiToken?: string;
  envSource?: NodeJS.ProcessEnv;
}): Buffer {
  const envSource = params?.envSource ?? process.env;
  const explicitSecret =
    params?.sessionSecret !== undefined
      ? params.sessionSecret.trim()
      : (envSource.ADMIN_SESSION_SECRET ?? '').trim();
  if (explicitSecret.length > 0) {
    return crypto.createHash('sha256').update(`recompra-admin-session-v1:${explicitSecret}`).digest();
  }

  const apiToken = getConfiguredApiToken(params?.apiToken, envSource);
  if (apiToken) {
    return crypto.createHash('sha256').update(`recompra-admin-session-v1:${apiToken}`).digest();
  }

  return crypto
    .createHash('sha256')
    .update(`recompra-admin-session-ephemeral-v1:${EPHEMERAL_DEV_SESSION_SECRET}`)
    .digest();
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

function toBase64Url(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf.toString('base64url');
}

function fromBase64Url(input: string): Buffer | null {
  try {
    return Buffer.from(input, 'base64url');
  } catch {
    return null;
  }
}

export function createSignedAdminSessionToken(
  email: string,
  options?: {
    ttlSec?: number;
    sessionSecret?: string;
    apiToken?: string;
    envSource?: NodeJS.ProcessEnv;
    nowMs?: () => number;
  },
): { token: string; session: VerifiedAdminSession; maxAgeSec: number } {
  const normalizedEmail = email.trim().toLowerCase();
  const nowSec = Math.floor((options?.nowMs ? options.nowMs() : Date.now()) / 1000);
  const ttlSec = Math.max(
    300,
    Math.min(7 * 24 * 3600, Math.floor(options?.ttlSec ?? DEFAULT_ADMIN_SESSION_TTL_SEC)),
  );
  const payload: SignedSessionPayload = {
    sub: normalizedEmail,
    role: 'super_admin',
    iat: nowSec,
    exp: nowSec + ttlSec,
    jti: crypto.randomBytes(12).toString('base64url'),
  };

  const payloadSegment = toBase64Url(JSON.stringify(payload));
  const key = resolveAdminSessionSigningKey(options);
  const sigSegment = toBase64Url(
    crypto.createHmac('sha256', key).update(payloadSegment).digest(),
  );

  return {
    token: `${payloadSegment}.${sigSegment}`,
    maxAgeSec: ttlSec,
    session: {
      email: normalizedEmail,
      role: 'super_admin',
      auth_method: 'rbac_session_cookie',
      issued_at: new Date(payload.iat * 1000).toISOString(),
      expires_at: new Date(payload.exp * 1000).toISOString(),
    },
  };
}

export function verifySignedAdminSessionToken(
  rawToken: string | undefined | null,
  options?: {
    sessionSecret?: string;
    apiToken?: string;
    envSource?: NodeJS.ProcessEnv;
    nowMs?: () => number;
  },
): { ok: true; payload: SignedSessionPayload } | { ok: false; code: string; message: string } {
  if (!rawToken || typeof rawToken !== 'string') {
    return { ok: false, code: 'SESSION_MISSING', message: 'Sessão administrativa ausente.' };
  }
  const trimmed = rawToken.trim();
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== trimmed.lastIndexOf('.')) {
    return { ok: false, code: 'SESSION_MALFORMED', message: 'Cookie de sessão malformado.' };
  }

  const payloadSegment = trimmed.slice(0, dotIdx);
  const sigSegment = trimmed.slice(dotIdx + 1);
  if (!payloadSegment || !sigSegment) {
    return { ok: false, code: 'SESSION_MALFORMED', message: 'Cookie de sessão malformado.' };
  }

  const key = resolveAdminSessionSigningKey(options);
  const expectedSig = crypto.createHmac('sha256', key).update(payloadSegment).digest();
  const providedSig = fromBase64Url(sigSegment);
  if (!providedSig || providedSig.length !== expectedSig.length) {
    return { ok: false, code: 'SESSION_INVALID_SIGNATURE', message: 'Assinatura de sessão inválida.' };
  }
  if (!crypto.timingSafeEqual(providedSig, expectedSig)) {
    return { ok: false, code: 'SESSION_INVALID_SIGNATURE', message: 'Assinatura de sessão inválida.' };
  }

  const payloadBuf = fromBase64Url(payloadSegment);
  if (!payloadBuf) {
    return { ok: false, code: 'SESSION_MALFORMED', message: 'Payload de sessão inválido.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadBuf.toString('utf8'));
  } catch {
    return { ok: false, code: 'SESSION_MALFORMED', message: 'Payload de sessão inválido.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'SESSION_MALFORMED', message: 'Payload de sessão inválido.' };
  }

  const rec = parsed as Record<string, unknown>;
  const sub = typeof rec.sub === 'string' ? rec.sub.trim().toLowerCase() : '';
  const role = rec.role;
  const iat = typeof rec.iat === 'number' && Number.isFinite(rec.iat) ? rec.iat : 0;
  const exp = typeof rec.exp === 'number' && Number.isFinite(rec.exp) ? rec.exp : 0;
  const jti = typeof rec.jti === 'string' ? rec.jti : '';

  if (!sub || role !== 'super_admin' || exp <= 0) {
    return { ok: false, code: 'SESSION_INVALID_CLAIMS', message: 'Claims de sessão inválidas.' };
  }

  const nowSec = Math.floor((options?.nowMs ? options.nowMs() : Date.now()) / 1000);
  if (exp <= nowSec) {
    return { ok: false, code: 'SESSION_EXPIRED', message: 'Sessão administrativa expirada.' };
  }

  return {
    ok: true,
    payload: { sub, role: 'super_admin', iat, exp, jti },
  };
}

export function buildAdminSessionSetCookieHeader(params: {
  token: string;
  maxAgeSec: number;
  req?: Request;
  envSource?: NodeJS.ProcessEnv;
}): string {
  const envSource = params.envSource ?? process.env;
  const isHttps =
    envSource.NODE_ENV === 'production' ||
    params.req?.secure === true ||
    (params.req?.header('x-forwarded-proto') ?? '').toLowerCase().includes('https');

  const parts = [
    `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(params.token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(params.maxAgeSec))}`,
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearAdminSessionCookieHeader(params?: {
  req?: Request;
  envSource?: NodeJS.ProcessEnv;
}): string {
  return buildAdminSessionSetCookieHeader({
    token: '',
    maxAgeSec: 0,
    req: params?.req,
    envSource: params?.envSource,
  });
}

export async function defaultListAdminUsersForSession(): Promise<
  ReadonlyArray<AdminUserLookupEntry>
> {
  const nowMs = Date.now();
  if (cachedAdminUsers && cachedAdminUsers.expiresAtMs > nowMs) {
    return cachedAdminUsers.users;
  }
  const snap = await getDb().collection('admin_users').limit(200).get();
  const users = snap.docs.map((doc) => {
    const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
    const email =
      typeof data.email === 'string' && data.email.trim().length > 0
        ? data.email.trim().toLowerCase()
        : doc.id.trim().toLowerCase();
    const role = typeof data.role === 'string' ? data.role.trim() : 'viewer';
    return {
      email,
      role,
      active: data.active !== false,
    };
  });
  cachedAdminUsers = {
    expiresAtMs: nowMs + ADMIN_USERS_CACHE_TTL_MS,
    users,
  };
  return users;
}

export async function isActiveSuperAdminEmail(
  email: string,
  listAdminUsers: ListAdminUsersFn = defaultListAdminUsersForSession,
): Promise<boolean> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  const users = await listAdminUsers();
  if (users.length === 0) {
    return normalized === DEFAULT_PRIMARY_ADMIN_EMAIL;
  }
  return users.some(
    (u) => u.email.trim().toLowerCase() === normalized && u.active && u.role === 'super_admin',
  );
}

/**
 * Validação RBAC `super_admin` estritamente fail-closed:
 * - Aprova imediatamente sessões de navegador já verificadas via cookie `HttpOnly` assinado
 *   (`req.adminSession.role === 'super_admin'` com checagem CSRF same-origin);
 * - Para chamadas Bearer (CLI/automação), exige cabeçalho `x-admin-email` correspondente a um
 *   `super_admin` ativo em `admin_users` (nunca aprova ausência de `x-admin-email`);
 * - Em falha de leitura do Firestore, retorna 503 `RBAC_UNAVAILABLE` (nunca fail-open).
 */
export async function validateSuperAdminRbacFailClosed(
  req: Request,
  listAdminUsers: ListAdminUsersFn = defaultListAdminUsersForSession,
  options?: { envSource?: NodeJS.ProcessEnv },
): Promise<{ ok: true } | { ok: false; status: 403 | 503; code: string; message: string }> {
  if (hasVerifiedSuperAdminSession(req, { envSource: options?.envSource })) {
    return { ok: true };
  }

  try {
    const adminUsers = await listAdminUsers();
    const requestedEmail = req.header('x-admin-email')?.trim().toLowerCase() ?? '';
    if (!requestedEmail) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        message: 'Cabeçalho x-admin-email de um super_admin ativo é obrigatório para autenticação via Bearer.',
      };
    }

    const matched = adminUsers.find(
      (u) => u.email.trim().toLowerCase() === requestedEmail && u.active,
    );
    if (!matched || matched.role !== 'super_admin') {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        message: 'Acesso restrito a administradores com perfil super_admin.',
      };
    }

    return { ok: true };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'RBAC_UNAVAILABLE',
      message: 'Não foi possível validar o perfil RBAC no Firestore.',
    };
  }
}

/**
 * Proteção CSRF para requisições mutáveis autenticadas via cookie HttpOnly:
 * exige Origin ou Referer compatível com o host da requisição ou RECOMPRA_ALLOWED_ORIGINS.
 */
export function verifySameOriginForCookieMutation(
  req: Request,
  envSource: NodeJS.ProcessEnv = process.env,
): boolean {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  const origin = req.header('origin')?.trim() ?? '';
  const referer = req.header('referer')?.trim() ?? '';
  const host = (req.header('x-forwarded-host') ?? req.header('host') ?? '')
    .split(',')[0]
    ?.trim()
    .toLowerCase();

  const allowedOrigins = new Set<string>();
  const rawAllowed = (envSource.RECOMPRA_ALLOWED_ORIGINS ?? '').trim();
  if (rawAllowed) {
    for (const entry of rawAllowed.split(',')) {
      const trimmed = entry.trim().toLowerCase().replace(/\/+$/, '');
      if (trimmed) allowedOrigins.add(trimmed);
    }
  }
  const appUrl = (envSource.APP_URL ?? '').trim().toLowerCase().replace(/\/+$/, '');
  if (appUrl && /^https?:\/\//.test(appUrl)) {
    allowedOrigins.add(appUrl);
  }

  const matchesHostOrAllowlist = (rawUrl: string): boolean => {
    try {
      const parsed = new URL(rawUrl);
      const parsedOrigin = parsed.origin.toLowerCase();
      if (allowedOrigins.has(parsedOrigin)) return true;
      if (host && parsed.host.toLowerCase() === host) return true;
      return false;
    } catch {
      return false;
    }
  };

  if (origin) {
    return matchesHostOrAllowlist(origin);
  }
  if (referer) {
    return matchesHostOrAllowlist(referer);
  }

  const secFetchSite = (req.header('sec-fetch-site') ?? '').trim().toLowerCase();
  if (secFetchSite === 'same-origin') {
    return true;
  }

  // Sem Origin/Referer/Sec-Fetch-Site em chamada mutável com cookie: bloquear cross-site CSRF
  return false;
}

export async function verifyAdminSessionFromRequest(
  req: Request,
  deps?: AdminSessionVerificationDeps,
): Promise<
  | { ok: true; session: VerifiedAdminSession }
  | { ok: false; status: 401 | 403; code: string; message: string }
> {
  const cookies = parseCookieHeader(req.header('cookie'));
  const rawToken = cookies[ADMIN_SESSION_COOKIE_NAME];
  if (!rawToken) {
    return {
      ok: false,
      status: 401,
      code: 'SESSION_MISSING',
      message: 'Cookie de sessão administrativa ausente.',
    };
  }

  const verified = verifySignedAdminSessionToken(rawToken, deps);
  if (!verified.ok) {
    return {
      ok: false,
      status: 401,
      code: verified.code,
      message: verified.message,
    };
  }

  if (!verifySameOriginForCookieMutation(req, deps?.envSource)) {
    return {
      ok: false,
      status: 403,
      code: 'CSRF_ORIGIN_MISMATCH',
      message: 'Origem inválida para mutação autenticada por cookie de sessão.',
    };
  }

  let activeSuperAdmin = false;
  try {
    activeSuperAdmin = await isActiveSuperAdminEmail(
      verified.payload.sub,
      deps?.listAdminUsers ?? defaultListAdminUsersForSession,
    );
  } catch {
    return {
      ok: false,
      status: 403,
      code: 'RBAC_UNAVAILABLE',
      message: 'Não foi possível validar o perfil RBAC no Firestore.',
    };
  }
  if (!activeSuperAdmin) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      message: 'Sessão revogada: usuário não possui perfil super_admin ativo na política RBAC.',
    };
  }

  return {
    ok: true,
    session: {
      email: verified.payload.sub,
      role: 'super_admin',
      auth_method: 'rbac_session_cookie',
      issued_at: new Date(verified.payload.iat * 1000).toISOString(),
      expires_at: new Date(verified.payload.exp * 1000).toISOString(),
    },
  };
}

/**
 * Verifica se a requisição já possui sessão RBAC super_admin validada (pelo middleware global
 * ou verificada de forma síncrona via cookie assinado quando o roteador é montado isoladamente).
 */
export function hasVerifiedSuperAdminSession(
  req: Request,
  options?: {
    sessionSecret?: string;
    apiToken?: string;
    envSource?: NodeJS.ProcessEnv;
  },
): boolean {
  const attached = (req as AdminSessionRequest).adminSession;
  if (attached && attached.role === 'super_admin') {
    return verifySameOriginForCookieMutation(req, options?.envSource);
  }
  return false;
}

/**
 * Helper unificado fail-closed para rotas `/api/admin/*`:
 * Autoriza SOMENTE se:
 *  1) A requisição possui sessão RBAC `super_admin` verificada em cookie `HttpOnly` assinado; OU
 *  2) `RECOMPRA_API_TOKEN` está configurado e o cabeçalho `Authorization: Bearer <token>` coincide
 *     em tempo constante.
 * Quando `RECOMPRA_API_TOKEN` não está configurado e não há cookie de sessão válido, retorna `false`
 * (fail-closed — jamais libera acesso sem autenticação).
 */
export function verifyAdminBearerOrSession(
  req: Request,
  options?: {
    apiToken?: string;
    sessionSecret?: string;
    envSource?: NodeJS.ProcessEnv;
    requireTokenWhenUnconfigured?: boolean;
  },
): boolean {
  if (hasVerifiedSuperAdminSession(req, options)) {
    return true;
  }

  const expected = getConfiguredApiToken(options?.apiToken, options?.envSource);
  if (!expected) {
    return false;
  }

  const auth = req.header('authorization')?.trim() ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) {
    return false;
  }
  const provided = auth.slice(7).trim();
  if (!provided) return false;
  return timingSafeSecretEquals(provided, expected);
}

/**
 * Middleware Express global para `/api/admin` e `/api/cron`:
 * Quando o navegador envia o cookie `recompra_admin_session` válido de um `super_admin` ativo,
 * anexa `req.adminSession` e injeta o e-mail verificado no contexto da requisição.
 * Nunca bloqueia chamadas sem cookie (que seguem para validação de Bearer / X-Cron-Secret).
 */
export function createAttachAdminSessionMiddleware(deps?: AdminSessionVerificationDeps) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const cookies = parseCookieHeader(req.header('cookie'));
      if (!cookies[ADMIN_SESSION_COOKIE_NAME]) {
        next();
        return;
      }
      const verified = await verifyAdminSessionFromRequest(req, deps);
      if (verified.ok) {
        (req as AdminSessionRequest).adminSession = verified.session;
        req.headers['x-admin-email'] = verified.session.email;
      }
    } catch {
      // Falha silenciosa: rota seguirá para validação Bearer/401 padrão
    }
    next();
  };
}

/**
 * Extrai e-mail confiável do header Google Cloud IAP (`X-Goog-Authenticated-User-Email`)
 * somente quando `TRUST_IAP_IDENTITY=true` está explicitamente habilitado no ambiente.
 */
export function extractTrustedIapEmail(
  req: Request,
  envSource: NodeJS.ProcessEnv = process.env,
): string | null {
  if ((envSource.TRUST_IAP_IDENTITY ?? '').trim().toLowerCase() !== 'true') {
    return null;
  }
  const raw = req.header('x-goog-authenticated-user-email')?.trim() ?? '';
  if (!raw) return null;
  const cleaned = raw.replace(/^accounts\.google\.com:/i, '').trim().toLowerCase();
  if (!cleaned.includes('@')) return null;
  return cleaned;
}
