import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildDefaultUserTierMatrix,
  evaluateUserTier,
  InMemoryUserTierStore,
  isPrivilegedRbacRole,
  refreshAndPersistUserTier,
  setManualUserTierLevel,
  TIER_FEATURE_KEYS,
} from './userTierService.ts';
import {
  buildDefaultLifecycleTemplates,
  InMemoryLifecycleEmailStore,
  renderLifecycleEmailContent,
  renderPlainTextBlocksToSafeHtml,
  runNoReceiptNudgeDailyBatch,
  sanitizeSafeCtaUrl,
  sendLifecycleTestEmail,
  triggerLifecycleEmailIfNeeded,
  type LifecycleEmailLogEntry,
} from './lifecycleEmailService.ts';
import {
  createAdminTierAndLifecycleRouter,
  createUserTierAndLifecycleRouter,
} from '../functions/userTierAndLifecycleRoutes.ts';
import { createUserOnboardingRouter } from '../functions/userOnboardingRoutes.ts';
import { createCoreHttpRouter } from '../functions/http.ts';
import type { WelcomeGmailSender } from './welcomeSummaryEmailService.ts';
import {
  filterLifecycleEmailLogs,
  LifecycleEmailLogsSection,
} from '../components/console/LifecycleEmailLogsSection.tsx';

function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}

function createFakeGmailSender(): {
  sender: WelcomeGmailSender;
  sent: Array<{ rawBase64Url: string; decoded: string }>;
} {
  const sent: Array<{ rawBase64Url: string; decoded: string }> = [];
  const sender: WelcomeGmailSender = {
    async sendRawMessage(rawBase64Url: string) {
      const decoded = Buffer.from(
        rawBase64Url.replace(/-/g, '+').replace(/_/g, '/'),
        'base64',
      ).toString('utf8');
      sent.push({ rawBase64Url, decoded });
      return { id: `gmail_msg_${sent.length}` };
    },
  };
  return { sender, sent };
}

test('userTierService: calcula automaticamente Níveis 1 a 5 a partir dos marcos reais', () => {
  const now = new Date('2026-04-15T12:00:00.000Z');
  const matrix = buildDefaultUserTierMatrix();
  matrix.open_test_mode = false;

  // Nível 1 — Explorador (1º Login)
  const l1 = evaluateUserTier({
    snapshot: {
      uid: 'u1',
      userDoc: { first_login_at: '2026-04-14T10:00:00.000Z' },
      hasHouseholdProfile: false,
      purchasesCount: 0,
      lastNfImportedAt: null,
      nfCountLast30d: 0,
      hasFirstCartCompared: false,
      firstCartComparedAt: null,
      rbacRole: null,
    },
    matrix,
    now,
  });
  assert.equal(l1.tier_profile.level, 1);
  assert.equal(l1.tier_profile.level_key, 'level_1_explorer');
  assert.equal(l1.features.manual_list_paste.enabled, true);
  assert.equal(l1.features.basal_list_rooms.enabled, false);
  assert.equal(l1.features.ai_consultant.enabled, false);

  // Nível 2 — Casa Configurada (Basal V6 salvo)
  const l2 = evaluateUserTier({
    snapshot: {
      uid: 'u2',
      userDoc: { first_login_at: '2026-04-14T10:00:00.000Z' },
      hasHouseholdProfile: true,
      purchasesCount: 0,
      lastNfImportedAt: null,
      nfCountLast30d: 0,
      hasFirstCartCompared: false,
      firstCartComparedAt: null,
      rbacRole: null,
    },
    matrix,
    now,
  });
  assert.equal(l2.tier_profile.level, 2);
  assert.equal(l2.tier_profile.level_key, 'level_2_configured');
  assert.equal(l2.features.basal_list_rooms.enabled, true);
  assert.equal(l2.features.one_click_list.enabled, true);
  assert.equal(l2.features.search_similar.enabled, true);
  assert.equal(l2.features.split_cart_comparison.enabled, false);

  // Nível 3 — 1ª Cotação
  const l3 = evaluateUserTier({
    snapshot: {
      uid: 'u3',
      userDoc: { first_cart_compared_at: '2026-04-14T15:00:00.000Z' },
      hasHouseholdProfile: true,
      purchasesCount: 0,
      lastNfImportedAt: null,
      nfCountLast30d: 0,
      hasFirstCartCompared: true,
      firstCartComparedAt: '2026-04-14T15:00:00.000Z',
      rbacRole: null,
    },
    matrix,
    now,
  });
  assert.equal(l3.tier_profile.level, 3);
  assert.equal(l3.tier_profile.level_key, 'level_3_first_cart');
  assert.equal(l3.features.split_cart_comparison.enabled, true);
  assert.equal(l3.features.purchase_history_analytics.enabled, false);

  // Nível 4 — Casa Ativa (1+ NF)
  const l4 = evaluateUserTier({
    snapshot: {
      uid: 'u4',
      userDoc: {},
      hasHouseholdProfile: true,
      purchasesCount: 2,
      lastNfImportedAt: '2026-04-10T10:00:00.000Z',
      nfCountLast30d: 2,
      hasFirstCartCompared: true,
      firstCartComparedAt: '2026-04-08T10:00:00.000Z',
      rbacRole: null,
    },
    matrix,
    now,
  });
  assert.equal(l4.tier_profile.level, 4);
  assert.equal(l4.tier_profile.level_key, 'level_4_active_home');
  assert.equal(l4.tier_profile.monthly_activity_status, 'active_free');
  assert.equal(l4.features.purchase_history_analytics.enabled, true);
  assert.equal(l4.features.personal_catalog_brands.enabled, true);
  assert.equal(l4.features.smart_pantry_forecast.enabled, false);

  // Nível 5 — Casa Inteligente (3+ NFs): 36d sem NF -> grace; 45d sem NF -> inactive_30d
  const l5Grace = evaluateUserTier({
    snapshot: {
      uid: 'u5',
      userDoc: {},
      hasHouseholdProfile: true,
      purchasesCount: 3,
      lastNfImportedAt: '2026-03-10T10:00:00.000Z',
      nfCountLast30d: 0,
      hasFirstCartCompared: true,
      firstCartComparedAt: '2026-03-01T10:00:00.000Z',
      rbacRole: null,
    },
    matrix,
    now,
  });
  assert.equal(l5Grace.tier_profile.level, 5);
  assert.equal(l5Grace.tier_profile.level_key, 'level_5_smart_home');
  assert.equal(l5Grace.tier_profile.monthly_activity_status, 'grace');
  assert.equal(l5Grace.features.smart_pantry_forecast.enabled, true);
  assert.equal(l5Grace.features.ai_consultant.enabled, false);

  const l5Inactive = evaluateUserTier({
    snapshot: {
      uid: 'u5_old',
      userDoc: {},
      hasHouseholdProfile: true,
      purchasesCount: 3,
      lastNfImportedAt: '2026-02-20T10:00:00.000Z',
      nfCountLast30d: 0,
      hasFirstCartCompared: true,
      firstCartComparedAt: '2026-02-01T10:00:00.000Z',
      rbacRole: null,
    },
    matrix,
    now,
  });
  assert.equal(l5Inactive.tier_profile.monthly_activity_status, 'inactive_30d');
});

test('userTierService: RBAC curador/curator/super_admin destrava todas as features ativas, exceto ai_consultant enquanto globally_enabled=false', () => {
  const now = new Date('2026-04-15T12:00:00.000Z');
  const matrix = buildDefaultUserTierMatrix();
  matrix.open_test_mode = false;
  assert.equal(matrix.features.ai_consultant.globally_enabled, false);

  assert.equal(isPrivilegedRbacRole('super_admin'), true);
  assert.equal(isPrivilegedRbacRole('curator'), true);
  assert.equal(isPrivilegedRbacRole('curador'), true);
  assert.equal(isPrivilegedRbacRole('viewer'), false);

  for (const role of ['super_admin', 'curator', 'curador'] as const) {
    const evaluated = evaluateUserTier({
      snapshot: {
        uid: `staff_${role}`,
        userDoc: {},
        hasHouseholdProfile: false,
        purchasesCount: 0,
        lastNfImportedAt: null,
        nfCountLast30d: 0,
        hasFirstCartCompared: false,
        firstCartComparedAt: null,
        rbacRole: role,
      },
      matrix,
      now,
    });
    assert.equal(evaluated.rbac_full_access_bypass, true);
    for (const key of TIER_FEATURE_KEYS) {
      if (key === 'ai_consultant') {
        assert.equal(
          evaluated.features[key].enabled,
          false,
          `ai_consultant deve permanecer bloqueado para ${role} enquanto globally_enabled=false`,
        );
      } else {
        assert.equal(
          evaluated.features[key].enabled,
          true,
          `${key} deve ficar liberado para ${role}`,
        );
      }
    }
  }

  // Ativando ai_consultant globalmente -> passa a liberar para super_admin
  matrix.features.ai_consultant.globally_enabled = true;
  const adminWithAi = evaluateUserTier({
    snapshot: {
      uid: 'staff_admin',
      userDoc: {},
      hasHouseholdProfile: false,
      purchasesCount: 0,
      lastNfImportedAt: null,
      nfCountLast30d: 0,
      hasFirstCartCompared: false,
      firstCartComparedAt: null,
      rbacRole: 'super_admin',
    },
    matrix,
    now,
  });
  assert.equal(adminWithAi.features.ai_consultant.enabled, true);
});

test('userTierService: manual_level_override fixa Nível 6 (Premium) e impede rebaixamento automático', async () => {
  const now = new Date('2026-04-15T12:00:00.000Z');
  const store = new InMemoryUserTierStore({
    matrix: { open_test_mode: false },
    users: {
      u_vip: { email: 'vip@casa.com', first_login_at: '2026-04-10T10:00:00.000Z' },
    },
  });

  // Promove manualmente para Nível 6 Premium
  const promoted = await setManualUserTierLevel(
    {
      uid: 'u_vip',
      level: 6,
      manualOverride: true,
      actorEmail: 'LuisCapuano@gmail.com',
      reason: 'Cliente fundador',
    },
    { store, nowFn: () => now },
  );
  assert.equal(promoted.tier_profile.level, 6);
  assert.equal(promoted.tier_profile.level_key, 'level_6_premium');
  assert.equal(promoted.tier_profile.manual_level_override, true);
  assert.equal(promoted.tier_profile.assigned_by, 'super_admin');
  assert.equal(promoted.auto_computed_level, 1);

  // Recálculo automático posterior NÃO pode rebaixar
  const refreshed = await refreshAndPersistUserTier(
    { uid: 'u_vip' },
    { store, nowFn: () => now },
  );
  assert.equal(refreshed.tier_profile.level, 6);
  assert.equal(refreshed.tier_profile.manual_level_override, true);

  // Voltando para automático -> retorna ao Nível 1
  const restored = await setManualUserTierLevel(
    {
      uid: 'u_vip',
      level: null,
      manualOverride: false,
      actorEmail: 'LuisCapuano@gmail.com',
    },
    { store, nowFn: () => now },
  );
  assert.equal(restored.tier_profile.level, 1);
  assert.equal(restored.tier_profile.manual_level_override, false);
  assert.equal(restored.tier_profile.assigned_by, 'auto');
});

test('lifecycleEmailService: renderiza texto simples para HTML com escape seguro contra injeção e sanitização de URL', () => {
  const maliciousBody = [
    'Olá, {{nome}}! Confira **sua lista**:',
    '',
    '- <script>alert("xss")</script> item seguro',
    '- <img src=x onerror=alert(1)> segundo item',
  ].join('\n');

  const safeHtml = renderPlainTextBlocksToSafeHtml(maliciousBody);
  assert.ok(!safeHtml.includes('<script>'));
  assert.ok(!safeHtml.includes('<img '));
  assert.ok(safeHtml.includes('&lt;script&gt;'));
  assert.ok(safeHtml.includes('>sua lista</strong>'));
  assert.ok(safeHtml.includes('<ul '));

  assert.equal(sanitizeSafeCtaUrl('javascript:alert(1)'), 'https://recompra.app');
  assert.equal(sanitizeSafeCtaUrl('https://recompra.app/carrinho'), 'https://recompra.app/carrinho');

  const defaults = buildDefaultLifecycleTemplates();
  const rendered = renderLifecycleEmailContent({
    template: {
      ...defaults.templates.first_login,
      cta_url: 'javascript:evil()',
      body_text: maliciousBody,
    },
    variables: { nome: '<b>Ana</b>' },
  });
  assert.ok(rendered.html.includes('&lt;b&gt;Ana&lt;/b&gt;'));
  assert.ok(!rendered.html.includes('javascript:'));
  assert.ok(rendered.html.includes('https://recompra.app'));
});

test('lifecycleEmailService: garante idempotência nas 4 etapas e compatibilidade com welcome_summary_email_sent_at', async () => {
  const now = new Date('2026-04-20T12:00:00.000Z');
  const store = new InMemoryLifecycleEmailStore({
    users: {
      u_a: {
        email: 'ana@teste.com',
        displayName: 'Ana Silva',
        created_at: '2026-04-01T10:00:00.000Z',
      },
      u_legacy: {
        email: 'legado@teste.com',
        displayName: 'Carlos',
        welcome_summary_email_sent_at: '2026-04-05T10:00:00.000Z',
      },
      u_with_nf: {
        email: 'ativo@teste.com',
        displayName: 'Bia',
        created_at: '2026-04-01T10:00:00.000Z',
      },
    },
    householdProfiles: {
      u_a: {
        shopping_frequency: 'semanal', // ciclo 7d + 3d extras = 10d (19d decorridos -> elegível)
        created_at: '2026-04-01T10:00:00.000Z',
      },
      u_with_nf: {
        shopping_frequency: 'semanal',
        created_at: '2026-04-01T10:00:00.000Z',
      },
    },
    purchasesCountByUser: {
      u_a: 0,
      u_legacy: 0,
      u_with_nf: 1,
    },
  });

  const { sender, sent } = createFakeGmailSender();

  // (a) first_login: envia 1x e depois retorna already_sent
  const first1 = await triggerLifecycleEmailIfNeeded(
    { uid: 'u_a', stageKey: 'first_login' },
    { store, gmailSender: sender, nowFn: () => now },
  );
  assert.equal(first1.status, 'sent');
  assert.equal(sent.length, 1);

  const first2 = await triggerLifecycleEmailIfNeeded(
    { uid: 'u_a', stageKey: 'first_login' },
    { store, gmailSender: sender, nowFn: () => now },
  );
  assert.equal(first2.status, 'already_sent');
  assert.equal(sent.length, 1);

  // (b) basal_created: respeita welcome_summary_email_sent_at já existente (usuário legado)
  const legacyBasal = await triggerLifecycleEmailIfNeeded(
    { uid: 'u_legacy', stageKey: 'basal_created' },
    { store, gmailSender: sender, nowFn: () => now },
  );
  assert.equal(legacyBasal.status, 'already_sent');
  assert.equal(sent.length, 1);

  // (c) first_cart: envia 1x com variáveis do carrinho
  const cart1 = await triggerLifecycleEmailIfNeeded(
    {
      uid: 'u_a',
      stageKey: 'first_cart',
      variables: {
        qtd_itens: 12,
        melhor_loja: 'Mambo',
        total_melhor_loja: 'R$ 210,00',
        economia_formatada: 'R$ 34,50',
      },
    },
    { store, gmailSender: sender, nowFn: () => now },
  );
  assert.equal(cart1.status, 'sent');
  assert.equal(sent.length, 2);

  // (d) no_receipt_nudge em lote: dispara somente para u_a (0 NFs e > 7+3 dias), ignora u_with_nf
  const nudgeBatch1 = await runNoReceiptNudgeDailyBatch({
    store,
    gmailSender: sender,
    nowFn: () => now,
  });
  assert.equal(nudgeBatch1.sent_count, 1);
  assert.equal(sent.length, 3);

  // Reexecutar lote no dia seguinte: idempotente (0 novos envios)
  const nudgeBatch2 = await runNoReceiptNudgeDailyBatch({
    store,
    gmailSender: sender,
    nowFn: () => new Date('2026-04-21T12:00:00.000Z'),
  });
  assert.equal(nudgeBatch2.sent_count, 0);
  assert.equal(sent.length, 3);

  // Envio manual de teste não bloqueia nem exige usuário no Firestore
  const testRes = await sendLifecycleTestEmail(
    { stageKey: 'first_login', toEmail: 'qa@recompra.app' },
    { store, gmailSender: sender, nowFn: () => now },
  );
  assert.equal(testRes.ok, true);
  assert.equal(sent.length, 4);
});

test('HTTP routes: /api/users/me/tier, /api/users/first-login, /api/core/user-signal (first_cart_compared), onboarding-complete e RBAC /api/admin/*', async () => {
  const now = new Date('2026-04-15T12:00:00.000Z');
  const tierStore = new InMemoryUserTierStore({
    matrix: { open_test_mode: false },
    users: {
      uid_mobile_1: { email: 'maria@teste.com', displayName: 'Maria' },
    },
  });
  const lifecycleStore = new InMemoryLifecycleEmailStore({
    users: {
      uid_mobile_1: { email: 'maria@teste.com', displayName: 'Maria' },
    },
  });
  const { sender, sent } = createFakeGmailSender();

  const app = express();
  app.use(express.json());
  app.use(
    '/api/users',
    createUserTierAndLifecycleRouter({
      verifyFirebaseIdToken: async (tok) =>
        tok === 'valid_mobile_token'
          ? { uid: 'uid_mobile_1', email: 'maria@teste.com', name: 'Maria' }
          : null,
      tierStore,
      lifecycleStore,
      lifecycleEmailDeps: { store: lifecycleStore, gmailSender: sender, nowFn: () => now },
      nowFn: () => now,
    }),
  );
  app.use(
    '/api/users',
    createUserOnboardingRouter({
      verifyFirebaseIdToken: async (tok) =>
        tok === 'valid_mobile_token'
          ? { uid: 'uid_mobile_1', email: 'maria@teste.com', name: 'Maria' }
          : null,
      recalculateUser: async ({ uid }) => ({
        ok: true,
        uid,
        purchases_scanned: 0,
        expanded_items_rebuilt: 0,
        expanded_items_removed: 0,
        product_groups_recalculated: 28,
        stale_metrics_removed: 0,
        user_preferences_preserved: 0,
        basal_metrics_initialized: 28,
        house_trip_horizon_days: 7,
        batches_committed: 1,
        duration_ms: 12,
      }),
      tierStore,
      lifecycleEmailDeps: { store: lifecycleStore, gmailSender: sender, nowFn: () => now },
      nowFn: () => now,
    }),
  );
  app.use(
    '/api/core',
    createCoreHttpRouter({
      apiToken: 'admin_secret_123',
      verifyFirebaseIdToken: async (tok) =>
        tok === 'valid_mobile_token' ? { uid: 'uid_mobile_1' } : null,
      userTierStore: tierStore,
      lifecycleEmailDeps: { store: lifecycleStore, gmailSender: sender, nowFn: () => now },
    }),
  );
  app.use(
    '/api/admin',
    createAdminTierAndLifecycleRouter({
      apiToken: 'admin_secret_123',
      listAdminUsers: async () => [
        { email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true },
        { email: 'curador@recompra.app', role: 'curator', active: true },
      ],
      tierStore,
      lifecycleStore,
      lifecycleEmailDeps: { store: lifecycleStore, gmailSender: sender, nowFn: () => now },
      nowFn: () => now,
    }),
  );

  const server = await startTestServer(app);
  try {
    // 1. Sem Bearer -> 401
    const unauth = await fetch(`${server.baseUrl}/api/users/me/tier`);
    assert.equal(unauth.status, 401);

    // 2. POST /api/users/first-login (usa estritamente uid do token, ignora body.uid)
    const loginRes = await fetch(`${server.baseUrl}/api/users/first-login`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid_mobile_token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ uid: 'attacker_uid' }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody = (await loginRes.json()) as {
      ok: boolean;
      uid: string;
      tier_profile: { level: number };
      email_status: string;
    };
    assert.equal(loginBody.uid, 'uid_mobile_1');
    assert.equal(loginBody.tier_profile.level, 1);
    assert.equal(loginBody.email_status, 'sent');

    // 3. POST /api/users/onboarding-complete -> atualiza Basal e envia etapa (b)
    tierStore.householdProfileUids.add('uid_mobile_1');
    const onbRes = await fetch(`${server.baseUrl}/api/users/onboarding-complete`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid_mobile_token' },
    });
    assert.equal(onbRes.status, 200);
    const onbBody = (await onbRes.json()) as {
      ok: boolean;
      welcome_email_status: string;
      tier_profile: { level: number };
    };
    assert.equal(onbBody.welcome_email_status, 'sent');
    assert.equal(onbBody.tier_profile.level, 2);

    // 4. POST /api/core/user-signal com first_cart_compared (uid mismatch -> 403)
    const mismatchRes = await fetch(`${server.baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid_mobile_token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ uid: 'other_uid', event: 'first_cart_compared' }),
    });
    assert.equal(mismatchRes.status, 403);

    // 5. POST /api/core/user-signal com first_cart_compared válido -> Nível 3 + e-mail (c)
    const cartRes = await fetch(`${server.baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid_mobile_token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        uid: 'uid_mobile_1',
        event: 'first_cart_compared',
        cart_summary: {
          qtd_itens: 9,
          melhor_loja: 'Pão de Açúcar',
          total_melhor_loja: 189.9,
          economia_valor: 24.1,
        },
      }),
    });
    assert.equal(cartRes.status, 202);
    const cartBody = (await cartRes.json()) as {
      ok: boolean;
      data: { tier_profile: { level: number }; lifecycle_email_status: string };
    };
    assert.equal(cartBody.data.tier_profile.level, 3);
    assert.equal(cartBody.data.lifecycle_email_status, 'sent');

    // 6. Admin RBAC: curator -> 403; super_admin -> 200
    const forbiddenMatrix = await fetch(`${server.baseUrl}/api/admin/tier-matrix`, {
      headers: {
        Authorization: 'Bearer admin_secret_123',
        'X-Admin-Email': 'curador@recompra.app',
      },
    });
    assert.equal(forbiddenMatrix.status, 403);

    const promoteRes = await fetch(`${server.baseUrl}/api/admin/users/uid_mobile_1/tier`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin_secret_123',
        'X-Admin-Email': 'LuisCapuano@gmail.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ level: 6, manual_level_override: true }),
    });
    assert.equal(promoteRes.status, 200);

    // 7. GET /api/users/me/tier reflete Nível 6 promovido manualmente
    const meTierRes = await fetch(`${server.baseUrl}/api/users/me/tier`, {
      headers: { Authorization: 'Bearer valid_mobile_token' },
    });
    assert.equal(meTierRes.status, 200);
    const meTierBody = (await meTierRes.json()) as {
      tier_profile: { level: number; level_key: string; manual_level_override: boolean };
    };
    assert.equal(meTierBody.tier_profile.level, 6);
    assert.equal(meTierBody.tier_profile.level_key, 'level_6_premium');
    assert.equal(meTierBody.tier_profile.manual_level_override, true);

    // 8. Admin teste de e-mail
    const testEmailRes = await fetch(`${server.baseUrl}/api/admin/lifecycle-emails/test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin_secret_123',
        'X-Admin-Email': 'LuisCapuano@gmail.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        stage_key: 'no_receipt_nudge',
        to_email: 'LuisCapuano@gmail.com',
      }),
    });
    assert.equal(testEmailRes.status, 200);
    assert.equal(sent.length, 4);
  } finally {
    await server.close();
  }
});

test('GET /api/admin/lifecycle-emails/logs: protege via RBAC, ordena por sent_at desc, suporta limit/stage, legado e registra testes sem travar idempotência', async () => {
  let currentNow = new Date('2026-04-20T15:30:00.000Z');
  const lifecycleStore = new InMemoryLifecycleEmailStore({
    users: {
      uid_luis: {
        displayName: 'Luis Capuano',
        email: 'luiscapuano@gmail.com',
        lifecycle_emails: {
          first_login: {
            sent_at: '2026-04-14T21:59:25.560Z',
            subject: 'Bem-vindo ao Recompra!',
            gmail_message_id: '1a276915aa363dd4',
          },
          basal_created: {
            sent_at: '2026-04-15T11:12:18.031Z',
            subject: 'Sua casa foi mapeada no Recompra',
            gmail_message_id: '1a279673bf886d48',
          },
          first_cart: {
            sent_at: '2026-04-16T20:56:07.998Z',
            subject: 'Sua primeira cotação está pronta',
            gmail_message_id: '1a280a41b3ae78fb',
          },
        },
      },
      uid_beto: {
        displayName: 'Beto Rades',
        email: 'betorades@gmail.com',
        lifecycle_emails: {
          no_receipt_nudge: {
            sent_at: '2026-04-18T09:00:00.000Z',
            subject: 'Que tal enviar sua 1ª nota fiscal?',
            gmail_message_id: '1a29000011223344',
          },
        },
      },
      uid_legacy: {
        name: 'Carla Legado',
        email: 'carla@legado.com',
        welcome_summary_email_sent_at: '2026-04-10T08:00:00.000Z',
      },
    },
  });
  const { sender } = createFakeGmailSender();

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminTierAndLifecycleRouter({
      apiToken: 'admin_secret_123',
      listAdminUsers: async () => [
        { email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true },
        { email: 'curador@recompra.app', role: 'curator', active: true },
      ],
      lifecycleStore,
      lifecycleEmailDeps: {
        store: lifecycleStore,
        gmailSender: sender,
        nowFn: () => currentNow,
      },
      nowFn: () => currentNow,
    }),
  );

  const server = await startTestServer(app);
  try {
    // 1. Sem token -> 401
    const unauth = await fetch(`${server.baseUrl}/api/admin/lifecycle-emails/logs`);
    assert.equal(unauth.status, 401);

    // 2. Curator (não super_admin) -> 403
    const forbidden = await fetch(`${server.baseUrl}/api/admin/lifecycle-emails/logs`, {
      headers: {
        Authorization: 'Bearer admin_secret_123',
        'X-Admin-Email': 'curador@recompra.app',
      },
    });
    assert.equal(forbidden.status, 403);

    // 3. Super admin -> 200, ordenado do mais recente para o mais antigo (5 registros reais incl. legado)
    const okRes = await fetch(`${server.baseUrl}/api/admin/lifecycle-emails/logs`, {
      headers: {
        Authorization: 'Bearer admin_secret_123',
        'X-Admin-Email': 'LuisCapuano@gmail.com',
      },
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as {
      ok: boolean;
      total: number;
      logs: LifecycleEmailLogEntry[];
      summary: { total: number; sent_count: number; test_count: number };
    };
    assert.equal(body.ok, true);
    assert.equal(body.total, 5);
    assert.equal(body.summary.sent_count, 5);
    assert.equal(body.summary.test_count, 0);
    assert.deepEqual(
      body.logs.map((l) => `${l.uid}:${l.stage_key}`),
      [
        'uid_beto:no_receipt_nudge',
        'uid_luis:first_cart',
        'uid_luis:basal_created',
        'uid_luis:first_login',
        'uid_legacy:basal_created',
      ],
    );
    assert.equal(body.logs[0]?.nome, 'Beto Rades');
    assert.equal(body.logs[0]?.email, 'betorades@gmail.com');
    assert.equal(body.logs[0]?.stage_code, 'd');
    assert.equal(body.logs[0]?.status, 'Enviado');
    assert.equal(body.logs[0]?.gmail_message_id, '1a29000011223344');

    // 4. Disparo de teste aparece imediatamente no topo como status='Teste' sem gravar em users/{uid}.lifecycle_emails
    currentNow = new Date('2026-04-20T16:00:00.000Z');
    const testSendRes = await fetch(`${server.baseUrl}/api/admin/lifecycle-emails/test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin_secret_123',
        'X-Admin-Email': 'LuisCapuano@gmail.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        stage_key: 'no_receipt_nudge',
        to_email: 'luiscapuano@gmail.com',
      }),
    });
    assert.equal(testSendRes.status, 200);

    // Garante que a trava de idempotência em users/uid_luis.lifecycle_emails.no_receipt_nudge NÃO foi criada
    const luisDoc = lifecycleStore.users.get('uid_luis') as {
      lifecycle_emails?: Record<string, unknown>;
    };
    assert.equal(luisDoc.lifecycle_emails?.no_receipt_nudge, undefined);

    // Consulta logs com limit=2 -> teste mais recente aparece primeiro
    const afterTestRes = await fetch(`${server.baseUrl}/api/admin/lifecycle-emails/logs?limit=2`, {
      headers: {
        Authorization: 'Bearer admin_secret_123',
        'X-Admin-Email': 'LuisCapuano@gmail.com',
      },
    });
    assert.equal(afterTestRes.status, 200);
    const afterTestBody = (await afterTestRes.json()) as {
      total: number;
      logs: LifecycleEmailLogEntry[];
      summary: { sent_count: number; test_count: number };
    };
    assert.equal(afterTestBody.total, 2);
    assert.equal(afterTestBody.logs[0]?.status, 'Teste');
    assert.equal(afterTestBody.logs[0]?.email, 'luiscapuano@gmail.com');
    assert.equal(afterTestBody.logs[0]?.nome, 'Luis Capuano');
    assert.equal(afterTestBody.logs[0]?.stage_key, 'no_receipt_nudge');
    assert.ok(afterTestBody.logs[0]?.subject?.startsWith('[TESTE] '));
    assert.equal(afterTestBody.logs[1]?.uid, 'uid_beto');
    assert.equal(afterTestBody.logs[1]?.status, 'Enviado');

    // 5. Filtro por etapa ?stage=basal_created
    const stageRes = await fetch(
      `${server.baseUrl}/api/admin/lifecycle-emails/logs?stage=basal_created`,
      {
        headers: {
          Authorization: 'Bearer admin_secret_123',
          'X-Admin-Email': 'LuisCapuano@gmail.com',
        },
      },
    );
    assert.equal(stageRes.status, 200);
    const stageBody = (await stageRes.json()) as { logs: LifecycleEmailLogEntry[] };
    assert.equal(stageBody.logs.length, 2);
    assert.ok(stageBody.logs.every((l) => l.stage_key === 'basal_created'));
  } finally {
    await server.close();
  }
});

test('LifecycleEmailLogsSection: filtra por etapa/busca e renderiza tabela limpa com Data/Hora, Destinatário, Etapa e Status/ID Gmail', () => {
  const sampleLogs: LifecycleEmailLogEntry[] = [
    {
      id: 'test__no_receipt_nudge__2026-04-20T16:00:00.000Z',
      uid: 'uid_luis',
      nome: 'Luis Capuano',
      email: 'luiscapuano@gmail.com',
      stage_key: 'no_receipt_nudge',
      stage_code: 'd',
      stage_label: 'D · Lembrete 1ª NF',
      sent_at: '2026-04-20T16:00:00.000Z',
      gmail_message_id: 'gmail_test_99',
      status: 'Teste',
      subject: '[TESTE] Que tal enviar sua 1ª NF?',
    },
    {
      id: 'uid_beto__first_cart__2026-04-19T12:00:00.000Z',
      uid: 'uid_beto',
      nome: 'Beto Rades',
      email: 'betorades@gmail.com',
      stage_key: 'first_cart',
      stage_code: 'c',
      stage_label: 'C · 1ª Cotação / Carrinho',
      sent_at: '2026-04-19T12:00:00.000Z',
      gmail_message_id: '1a280a41b3ae78fb',
      status: 'Enviado',
      subject: 'Sua 1ª cotação está pronta',
    },
  ];

  // Filtragem por etapa e busca sem acento/caixa
  assert.equal(filterLifecycleEmailLogs(sampleLogs, { stage: 'all', query: '' }).length, 2);
  assert.equal(
    filterLifecycleEmailLogs(sampleLogs, { stage: 'first_cart', query: '' }).length,
    1,
  );
  assert.equal(
    filterLifecycleEmailLogs(sampleLogs, { stage: 'all', query: 'betorades' }).length,
    1,
  );
  assert.equal(
    filterLifecycleEmailLogs(sampleLogs, { stage: 'no_receipt_nudge', query: 'LUIS' }).length,
    1,
  );
  assert.equal(
    filterLifecycleEmailLogs(sampleLogs, { stage: 'first_login', query: '' }).length,
    0,
  );

  // Renderização populada
  const populatedHtml = renderToStaticMarkup(
    React.createElement(LifecycleEmailLogsSection, {
      logs: sampleLogs,
      loading: false,
      error: null,
      lastUpdatedAt: '2026-04-20T16:01:00.000Z',
      onRefresh: () => {},
    }),
  );
  assert.ok(populatedHtml.includes('Histórico de E-mails Enviados'));
  assert.ok(populatedHtml.includes('Data/Hora'));
  assert.ok(populatedHtml.includes('Destinatário'));
  assert.ok(populatedHtml.includes('Status / ID Gmail'));
  assert.ok(populatedHtml.includes('Luis Capuano'));
  assert.ok(populatedHtml.includes('luiscapuano@gmail.com'));
  assert.ok(populatedHtml.includes('gmail_test_99'));
  assert.ok(populatedHtml.includes('Teste'));
  assert.ok(populatedHtml.includes('Beto Rades'));
  assert.ok(populatedHtml.includes('1a280a41b3ae78fb'));
  assert.ok(populatedHtml.includes('Enviado'));

  // Renderização vazia
  const emptyHtml = renderToStaticMarkup(
    React.createElement(LifecycleEmailLogsSection, {
      logs: [],
      loading: false,
      error: null,
      lastUpdatedAt: null,
      onRefresh: () => {},
    }),
  );
  assert.ok(emptyHtml.includes('Nenhum e-mail de ativação registrado até o momento.'));
});
