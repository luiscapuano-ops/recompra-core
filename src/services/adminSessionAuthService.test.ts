import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request } from 'express';
import {
  ADMIN_SESSION_COOKIE_NAME,
  buildAdminSessionSetCookieHeader,
  clearAdminSessionUsersCache,
  createSignedAdminSessionToken,
  verifyAdminBearerOrSession,
  verifyAdminSessionFromRequest,
  verifySameOriginForCookieMutation,
  verifySignedAdminSessionToken,
  type AdminUserLookupEntry,
} from './adminSessionAuthService.ts';

function buildMockReq(params: {
  method?: string;
  headers?: Record<string, string>;
  secure?: boolean;
}): Request {
  const lowerHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    lowerHeaders[k.toLowerCase()] = v;
  }
  return {
    method: params.method ?? 'GET',
    secure: params.secure ?? false,
    headers: lowerHeaders,
    header(name: string) {
      return lowerHeaders[name.toLowerCase()];
    },
  } as unknown as Request;
}

const MOCK_USERS: ReadonlyArray<AdminUserLookupEntry> = [
  { email: 'admin@recompra.app', role: 'super_admin', active: true },
  { email: 'curator@recompra.app', role: 'curator', active: true },
  { email: 'inactive@recompra.app', role: 'super_admin', active: false },
];

test('signed admin session token: gera, valida, rejeita adulteração e expiração', () => {
  const baseMs = Date.parse('2026-12-24T10:00:00.000Z');
  const issued = createSignedAdminSessionToken('Admin@Recompra.App', {
    sessionSecret: 'test-session-secret-123',
    ttlSec: 3600,
    nowMs: () => baseMs,
  });

  const valid = verifySignedAdminSessionToken(issued.token, {
    sessionSecret: 'test-session-secret-123',
    nowMs: () => baseMs + 1000,
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.payload.sub, 'admin@recompra.app');
    assert.equal(valid.payload.role, 'super_admin');
  }

  // Adulteração do payload ou assinatura falha
  const tampered = `${issued.token.slice(0, -2)}xx`;
  const badSig = verifySignedAdminSessionToken(tampered, {
    sessionSecret: 'test-session-secret-123',
    nowMs: () => baseMs + 1000,
  });
  assert.equal(badSig.ok, false);

  // Expirado após TTL
  const expired = verifySignedAdminSessionToken(issued.token, {
    sessionSecret: 'test-session-secret-123',
    nowMs: () => baseMs + 3601 * 1000,
  });
  assert.equal(expired.ok, false);
  if (!expired.ok) {
    assert.equal(expired.code, 'SESSION_EXPIRED');
  }
});

test('Set-Cookie header inclui HttpOnly, SameSite=Lax, Path=/ e Secure em produção', () => {
  const header = buildAdminSessionSetCookieHeader({
    token: 'abc.def',
    maxAgeSec: 3600,
    envSource: { NODE_ENV: 'production' },
  });
  assert.ok(header.includes(`${ADMIN_SESSION_COOKIE_NAME}=`));
  assert.ok(header.includes('HttpOnly'));
  assert.ok(header.includes('SameSite=Lax'));
  assert.ok(header.includes('Path=/'));
  assert.ok(header.includes('Secure'));
});

test('RBAC super_admin: aprova cookie de super_admin ativo e bloqueia curator, inativo e x-admin-email avulso', async () => {
  clearAdminSessionUsersCache();
  const listAdminUsers = async () => MOCK_USERS;
  const secret = 'rbac-secret-xyz';

  // 1. super_admin ativo -> OK
  const adminToken = createSignedAdminSessionToken('admin@recompra.app', { sessionSecret: secret });
  const adminReq = buildMockReq({
    method: 'POST',
    headers: {
      host: 'core.recompra.app',
      origin: 'https://core.recompra.app',
      cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(adminToken.token)}`,
    },
  });
  const okRes = await verifyAdminSessionFromRequest(adminReq, {
    sessionSecret: secret,
    listAdminUsers,
  });
  assert.equal(okRes.ok, true);

  // 2. curator -> negado (403)
  const curatorToken = createSignedAdminSessionToken('curator@recompra.app', {
    sessionSecret: secret,
  });
  const curatorReq = buildMockReq({
    method: 'GET',
    headers: {
      cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(curatorToken.token)}`,
    },
  });
  const curatorRes = await verifyAdminSessionFromRequest(curatorReq, {
    sessionSecret: secret,
    listAdminUsers,
  });
  assert.equal(curatorRes.ok, false);

  // 3. super_admin inativo -> negado
  const inactiveToken = createSignedAdminSessionToken('inactive@recompra.app', {
    sessionSecret: secret,
  });
  const inactiveReq = buildMockReq({
    method: 'GET',
    headers: {
      cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(inactiveToken.token)}`,
    },
  });
  const inactiveRes = await verifyAdminSessionFromRequest(inactiveReq, {
    sessionSecret: secret,
    listAdminUsers,
  });
  assert.equal(inactiveRes.ok, false);

  // 4. Header x-admin-email avulso SEM cookie nem Bearer -> NUNCA autoriza
  const spoofReq = buildMockReq({
    method: 'POST',
    headers: { 'x-admin-email': 'admin@recompra.app' },
  });
  const spoofAllowed = verifyAdminBearerOrSession(spoofReq, {
    apiToken: 'external-bearer-token',
    sessionSecret: secret,
  });
  assert.equal(spoofAllowed, false);
});

test('CSRF same-origin bloqueia mutação por cookie de outra origem e preserva Bearer para CLI', async () => {
  clearAdminSessionUsersCache();
  const listAdminUsers = async () => MOCK_USERS;
  const secret = 'csrf-secret-xyz';
  const adminToken = createSignedAdminSessionToken('admin@recompra.app', { sessionSecret: secret });

  // Mutação cross-origin com cookie -> bloqueada
  const crossOriginReq = buildMockReq({
    method: 'POST',
    headers: {
      host: 'core.recompra.app',
      origin: 'https://evil.example.com',
      cookie: `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(adminToken.token)}`,
    },
  });
  assert.equal(verifySameOriginForCookieMutation(crossOriginReq), false);
  const blocked = await verifyAdminSessionFromRequest(crossOriginReq, {
    sessionSecret: secret,
    listAdminUsers,
  });
  assert.equal(blocked.ok, false);

  // CLI externo com Bearer válido sem Origin/cookie -> autorizado
  const cliReq = buildMockReq({
    method: 'POST',
    headers: {
      authorization: 'Bearer cli-secret-token-999',
    },
  });
  const cliAllowed = verifyAdminBearerOrSession(cliReq, {
    apiToken: 'cli-secret-token-999',
    sessionSecret: secret,
  });
  assert.equal(cliAllowed, true);
});
