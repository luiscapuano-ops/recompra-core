import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import { createUserOnboardingRouter } from './userOnboardingRoutes.ts';
import { InMemoryRecalculateUserStore } from './recalculateUser.ts';
import {
  buildWelcomeSummaryEmailContent,
  InMemoryWelcomeSummaryEmailStore,
  type WelcomeGmailSender,
} from '../services/welcomeSummaryEmailService.ts';
import {
  InMemoryNfInboxStore,
  pollNfInbox,
  type GmailMessageFull,
  type NfInboxGmailClient,
} from '../services/nfInboxEmailService.ts';
import { InMemoryIngestPurchaseStore } from './ingestPurchase.ts';
import { InMemoryZeroTouchQueueStore } from '../services/zeroTouchQueueService.ts';

async function withTestServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

function decodeBase64UrlToUtf8(b64url: string): string {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

function buildValidFiscalKey44(prefix43: string): string {
  let weight = 2;
  let sum = 0;
  for (let i = prefix43.length - 1; i >= 0; i -= 1) {
    sum += Number(prefix43[i]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const rem = sum % 11;
  const dv = rem === 0 || rem === 1 ? 0 : 11 - rem;
  return `${prefix43}${dv}`;
}

describe('Bloco 3 — Onboarding Zero-Touch (POST /api/users/onboarding-complete) + E-mail Resumo da Casa + Caixa nf.recompra@gmail.com', () => {
  it('(a) exige Firebase ID Token Bearer, ignora uid do body, popula metricas_previsoes imediatamente e envia e-mail "Resumo da Casa" via nf.recompra@gmail.com', async () => {
    const taxonomyDocs = [
      {
        id: 'laticinios__leite_integral',
        product_type_key: 'laticinios__leite_integral',
        produto_generico: 'Leite Integral',
        product_type_label: 'Leite Integral',
        default_basal_days: 7,
        active: true,
      },
      {
        id: 'cafes_e_chas__cafe_em_po',
        product_type_key: 'cafes_e_chas__cafe_em_po',
        produto_generico: 'Café em Pó',
        product_type_label: 'Café em Pó',
        default_basal_days: 15,
        active: true,
      },
      {
        id: 'higiene__creme_dental',
        product_type_key: 'higiene__creme_dental',
        produto_generico: 'Creme Dental',
        product_type_label: 'Creme Dental',
        default_basal_days: 30,
        active: true,
      },
    ];

    const householdProfile = {
      onboardingVersion: 'v6',
      completedAt: '2026-12-13T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultMen: 1,
        adultWomen: 1,
      },
      basalCartItems: [
        {
          product_type_key: 'laticinios__leite_integral',
          produto_generico: 'Leite Integral',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Laticínios',
          onde_guardamos_efetivo: 'Geladeira',
          adjustedCycleDays: 7,
          dose: 2,
          unit: 'UN',
        },
        {
          product_type_key: 'cafes_e_chas__cafe_em_po',
          produto_generico: 'Café em Pó',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Cafés e chás',
          onde_guardamos_efetivo: 'Despensa/Armário',
          adjustedCycleDays: 15,
          dose: 1,
          unit: 'UN',
        },
        {
          product_type_key: 'higiene__creme_dental',
          produto_generico: 'Creme Dental',
          categoria_macro: 'Higiene e beleza',
          subcategoria: 'Higiene bucal',
          onde_guardamos_efetivo: 'Banheiro',
          adjustedCycleDays: 30,
          dose: 1,
          unit: 'UN',
        },
      ],
    };

    const recalcStore = new InMemoryRecalculateUserStore({
      productTaxonomy: taxonomyDocs,
      householdProfilesByUser: {
        uid_maria: householdProfile,
      },
    });

    const emailStore = new InMemoryWelcomeSummaryEmailStore({
      users: {
        uid_maria: {
          id: 'uid_maria',
          email: 'maria@exemplo.com',
          displayName: 'Maria Silva',
        },
      },
      householdProfiles: {
        uid_maria: householdProfile,
      },
    });

    // Sincroniza `metricsByUser` no store de e-mail lendo diretamente o que o `executeRecalculateUser` gravou
    const originalGetSnapshot = emailStore.getUserSummarySnapshot.bind(emailStore);
    emailStore.getUserSummarySnapshot = async (uid: string) => {
      const snap = await originalGetSnapshot(uid);
      const writtenMetrics = Array.from(recalcStore.metricsByUser.get(uid)?.values() ?? []);
      return {
        ...snap,
        metricsDocs: writtenMetrics,
      };
    };

    const sentRawMessages: string[] = [];
    const fakeGmailSender: WelcomeGmailSender = {
      async sendRawMessage(rawBase64Url: string) {
        sentRawMessages.push(rawBase64Url);
        return { id: `gmail_sent_${sentRawMessages.length}` };
      },
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api/users',
      createUserOnboardingRouter({
        verifyFirebaseIdToken: async (token) => {
          if (token === 'valid_maria_token') {
            return { uid: 'uid_maria', email: 'maria@exemplo.com', name: 'Maria Silva' };
          }
          return null;
        },
        recalculateStore: recalcStore,
        welcomeEmailDeps: {
          store: emailStore,
          gmailSender: fakeGmailSender,
          nowFn: () => new Date('2026-12-13T12:00:00.000Z'),
          logger: { info: () => {}, warn: () => {} },
        },
        nowFn: () => new Date('2026-12-13T12:00:00.000Z'),
      }),
    );

    await withTestServer(app, async (baseUrl) => {
      // 1. Sem Bearer -> 401
      const noAuthRes = await fetch(`${baseUrl}/api/users/onboarding-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: 'uid_maria' }),
      });
      assert.equal(noAuthRes.status, 401);

      // 2. Token inválido -> 401
      const badAuthRes = await fetch(`${baseUrl}/api/users/onboarding-complete`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token_expirado',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(badAuthRes.status, 401);

      // 3. Token válido tentando spoofar outro uid no body -> usa estritamente uid do token (`uid_maria`)
      const okRes = await fetch(`${baseUrl}/api/users/onboarding-complete`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid_maria_token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ uid: 'uid_outro_usuario_malicioso' }),
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.uid, 'uid_maria');
      assert.equal(body.predictions_count, 3);
      assert.equal(body.welcome_email_status, 'sent');
      assert.equal(body.welcome_summary_email_sent_at, '2026-12-13T12:00:00.000Z');

      // Confirma que `metricas_previsoes` foi populado na hora apenas para `uid_maria`
      assert.equal(recalcStore.metricsByUser.get('uid_outro_usuario_malicioso'), undefined);
      assert.equal(recalcStore.metricsByUser.get('uid_maria')?.size, 3);

      // Confirma envio real via nf.recompra@gmail.com e conteúdo do e-mail
      assert.equal(sentRawMessages.length, 1);
      const decodedMime = decodeBase64UrlToUtf8(sentRawMessages[0]!);
      assert.ok(decodedMime.includes('From: Recompra <nf.recompra@gmail.com>'));
      assert.ok(decodedMime.includes('To: <maria@exemplo.com>'));

      // Extrai parte HTML (base64) para conferir conteúdo humano em português
      const htmlSectionMatch = decodedMime.match(
        /Content-Type: text\/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=]+)/,
      );
      assert.ok(htmlSectionMatch?.[1], 'Parte HTML do e-mail deve estar presente');
      const htmlDecoded = Buffer.from(htmlSectionMatch[1], 'base64').toString('utf8');
      assert.ok(htmlDecoded.includes('Olá, Maria!'));
      assert.ok(htmlDecoded.includes('Toda semana'));
      assert.ok(htmlDecoded.includes('Geladeira'));
      assert.ok(htmlDecoded.includes('Despensa/Armário'));
      assert.ok(htmlDecoded.includes('Banheiro'));
      assert.ok(htmlDecoded.includes('nf.recompra@gmail.com'));

      // Confirma carimbo idempotente gravado em `users/{uid}` e `household_profile`
      assert.equal(
        emailStore.users.get('uid_maria')?.welcome_summary_email_sent_at,
        '2026-12-13T12:00:00.000Z',
      );
      assert.equal(
        emailStore.householdProfiles.get('uid_maria')?.welcome_summary_email_sent_at,
        '2026-12-13T12:00:00.000Z',
      );

      // (b) Idempotência: segunda chamada (ex.: usuário editou perfil) recalcula sem reenviar e-mail
      const secondRes = await fetch(`${baseUrl}/api/users/onboarding-complete`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid_maria_token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(secondRes.status, 200);
      const secondBody = (await secondRes.json()) as Record<string, unknown>;
      assert.equal(secondBody.ok, true);
      assert.equal(secondBody.uid, 'uid_maria');
      assert.equal(secondBody.predictions_count, 3);
      assert.equal(secondBody.welcome_email_status, 'already_sent');
      assert.equal(secondBody.welcome_summary_email_sent_at, '2026-12-13T12:00:00.000Z');
      assert.equal(sentRawMessages.length, 1, 'Nunca deve duplicar o envio do e-mail de boas-vindas');
    });
  });

  it('(c) degrada com segurança quando NF_INBOX_* estiver ausente ou quando Gmail falhar (nunca falha o onboarding nem vaza segredos)', async () => {
    const recalcStore = new InMemoryRecalculateUserStore({
      productTaxonomy: [
        {
          id: 'laticinios__leite_integral',
          product_type_key: 'laticinios__leite_integral',
          produto_generico: 'Leite Integral',
          product_type_label: 'Leite Integral',
          default_basal_days: 7,
          active: true,
        },
      ],
      householdProfilesByUser: {
        uid_carlos: {
          onboardingVersion: 'v6',
          completedAt: '2026-12-13T10:00:00.000Z',
          answers: { shoppingFrequency: 'A cada 15 dias' },
          basalCartItems: [
            {
              product_type_key: 'laticinios__leite_integral',
              produto_generico: 'Leite Integral',
              categoria_macro: 'Frios e laticínios',
              subcategoria: 'Laticínios',
              onde_guardamos_efetivo: 'Geladeira',
              adjustedCycleDays: 14,
              dose: 1,
              unit: 'UN',
            },
          ],
        },
      },
    });

    const emailStore = new InMemoryWelcomeSummaryEmailStore({
      users: {
        uid_carlos: { id: 'uid_carlos', email: 'carlos@exemplo.com', displayName: 'Carlos' },
      },
    });

    const warnLogs: string[] = [];

    // Caso 1: Variáveis NF_INBOX_* ausentes
    const appMissingEnv = express();
    appMissingEnv.use(express.json());
    appMissingEnv.use(
      '/api/users',
      createUserOnboardingRouter({
        verifyFirebaseIdToken: async () => ({
          uid: 'uid_carlos',
          email: 'carlos@exemplo.com',
          name: 'Carlos',
        }),
        recalculateStore: recalcStore,
        welcomeEmailDeps: {
          store: emailStore,
          envSource: {} as NodeJS.ProcessEnv,
          logger: {
            info: () => {},
            warn: (msg: unknown) => warnLogs.push(String(msg)),
          },
        },
        nowFn: () => new Date('2026-12-13T12:00:00.000Z'),
      }),
    );

    await withTestServer(appMissingEnv, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/users/onboarding-complete`, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid_carlos' },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.uid, 'uid_carlos');
      assert.equal(body.predictions_count, 1);
      assert.equal(body.welcome_email_status, 'skipped_not_configured');
      assert.equal(recalcStore.metricsByUser.get('uid_carlos')?.size, 1);
      assert.equal(emailStore.users.get('uid_carlos')?.welcome_summary_email_sent_at, undefined);
      assert.ok(warnLogs.some((l) => l.includes('NF_INBOX_CLIENT_ID')));
    });

    // Caso 2: Erro na chamada Gmail API (com segredo no erro) -> degradação segura + redação de segredos
    const secretVal = 'super_secret_refresh_token_xyz999';
    const failLogs: string[] = [];
    const appFailSend = express();
    appFailSend.use(express.json());
    appFailSend.use(
      '/api/users',
      createUserOnboardingRouter({
        verifyFirebaseIdToken: async () => ({
          uid: 'uid_carlos',
          email: 'carlos@exemplo.com',
          name: 'Carlos',
        }),
        recalculateStore: recalcStore,
        welcomeEmailDeps: {
          store: emailStore,
          envSource: {
            NF_INBOX_CLIENT_ID: 'cid_test',
            NF_INBOX_CLIENT_SECRET: 'csec_test',
            NF_INBOX_REFRESH_TOKEN: secretVal,
          } as NodeJS.ProcessEnv,
          gmailSender: {
            async sendRawMessage() {
              throw new Error(`Gmail 503 failed with refresh_token=${secretVal}`);
            },
          },
          logger: {
            info: () => {},
            warn: (msg: unknown) => failLogs.push(String(msg)),
          },
        },
        nowFn: () => new Date('2026-12-13T12:00:00.000Z'),
      }),
    );

    await withTestServer(appFailSend, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/users/onboarding-complete`, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid_carlos' },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.welcome_email_status, 'failed_non_blocking');
      assert.equal(emailStore.users.get('uid_carlos')?.welcome_summary_email_sent_at, undefined);
      assert.ok(failLogs.length > 0);
      assert.equal(
        failLogs.some((l) => l.includes(secretVal)),
        false,
        'Segredo OAuth nunca deve aparecer em logs',
      );
    });
  });

  it('(d) escapa caracteres HTML no template do e-mail "Resumo da Casa" para bloquear injeção', () => {
    const content = buildWelcomeSummaryEmailContent({
      recipientName: '<script>alert("xss")</script>',
      shoppingFrequency: 'weekly',
      metricsDocs: [
        {
          onde_guardamos_efetivo: 'Geladeira & <Freezer>',
          urgency_status: 'not_needed',
        },
        {
          onde_guardamos_efetivo: 'Despensa/Armário',
          urgency_status: 'inactive', // inativos não entram na contagem ativa
        },
      ],
    });

    assert.equal(content.predictionsCount, 1);
    assert.equal(content.shoppingFrequencyLabel, 'Toda semana');
    assert.equal(content.html.includes('<script>'), false);
    assert.ok(content.html.includes('&lt;script&gt;'));
    assert.ok(content.html.includes('Geladeira &amp; &lt;Freezer&gt;'));
  });

  it('(e) fluxo de recebimento nf.recompra@gmail.com identifica usuário por e-mail, enfileira em pipeline_jobs e dispara executeRecalculateUser(uid)', async () => {
    const validKey = buildValidFiscalKey44('3526121122233300018155001000012345112345678');
    const xmlContent = `<?xml version="1.0" encoding="UTF-8"?>
<nfeProc><NFe><infNFe Id="NFe${validKey}">
  <ide><dhEmi>2026-12-10T14:00:00-03:00</dhEmi></ide>
  <emit><CNPJ>11222333000181</CNPJ><xNome>SUPERMERCADO CENTRAL LTDA</xNome><xFant>Supermercado Central</xFant></emit>
  <det nItem="1"><prod><cProd>101</cProd><cEAN>7891000100103</cEAN><xProd>LEITE INTEGRAL 1L</xProd><NCM>04012010</NCM><uCom>UN</uCom><qCom>2.0000</qCom><vUnCom>5.50</vUnCom><vProd>11.00</vProd></prod></det>
  <total><ICMSTot><vNF>11.00</vNF><vDesc>0.00</vDesc></ICMSTot></total>
</infNFe></NFe></nfeProc>`;

    const xmlBase64Url = Buffer.from(xmlContent, 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');

    const inboxStore = new InMemoryNfInboxStore();
    inboxStore.registerUser('uid_inbox_user', 'cliente.nf@exemplo.com');

    const ingestStore = new InMemoryIngestPurchaseStore();
    const queueStore = new InMemoryZeroTouchQueueStore();

    const recalculatedUids: string[] = [];
    const fakeGmail: NfInboxGmailClient = {
      async listUnreadMessageIds() {
        return ['msg_nf_001'];
      },
      async getMessage(id: string): Promise<GmailMessageFull> {
        return {
          id,
          threadId: 'thread_001',
          internalDate: String(Date.parse('2026-12-10T17:10:00.000Z')),
          payload: {
            headers: [
              { name: 'From', value: 'Cliente NF <cliente.nf@exemplo.com>' },
              { name: 'Subject', value: 'Minha nota fiscal' },
              { name: 'Authentication-Results', value: 'mx.google.com; spf=pass; dkim=pass; dmarc=pass' },
            ],
            parts: [
              {
                filename: 'nfe.xml',
                mimeType: 'application/xml',
                body: { data: xmlBase64Url, size: xmlContent.length },
              },
            ],
          },
        };
      },
      async getAttachmentBuffer() {
        return Buffer.alloc(0);
      },
      async applyLabelAndMarkRead(_msgId: string, labelName: string) {
        return labelName;
      },
    };

    const pollRes = await pollNfInbox(
      { trigger: 'cron', drainZeroTouch: true },
      {
        store: inboxStore,
        ingestStore,
        gmailClient: fakeGmail,
        zeroTouchRunnerDeps: {
          queueStore,
          recalculateUser: async ({ uid }) => {
            recalculatedUids.push(uid);
            return {
              ok: true,
              uid,
              purchases_scanned: 1,
              expanded_items_rebuilt: 1,
              expanded_items_removed: 0,
              product_groups_recalculated: 1,
              stale_metrics_removed: 0,
              user_preferences_preserved: 0,
              item_preferences_loaded: 0,
              item_preferences_deduplicated: 0,
              quero_comprar_reactivations: 0,
              feedback_events_loaded: 0,
              feedback_reflected_count: 0,
              unresolved_item_preferences_count: 0,
              unresolved_feedback_count: 0,
              global_receipt_gaps_detected: 0,
              house_trip_horizon_days: 7,
              mixed_units_warnings: 0,
              basal_v6_profile_found: false,
              basal_metrics_initialized: 0,
              basal_blocked_zero_count: 0,
              real_cycle_prioritized_count: 0,
              depara_updated: 0,
              depara_orphans_removed: 0,
              batches_committed: 1,
              duration_ms: 5,
            };
          },
        },
        nowFn: () => new Date('2026-12-10T17:15:00.000Z'),
      },
    );

    assert.equal(pollRes.ok, true);
    assert.equal(pollRes.processed, 1);
    assert.deepEqual(pollRes.zero_touch_drained_uids, ['uid_inbox_user']);
    assert.deepEqual(recalculatedUids, ['uid_inbox_user']);

    const jobs = await queueStore.listJobs(10);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.uid, 'uid_inbox_user');
    assert.equal(jobs[0]!.status, 'completed');
    assert.equal(jobs[0]!.last_result_summary?.recalculate_executed, true);
  });

  it('(f) modo Fonte Única da Verdade: gera cesta Basal V6 com coexistência médica no Core, persiste household_profile e popula metricas_previsoes sem colisão', async () => {
    const taxonomyDocs = [
      { id: 'laticinios__leite_integral', product_type_key: 'laticinios__leite_integral', produto_generico: 'Leite Integral', categoria_macro: 'Frios e laticínios', subcategoria: 'Laticínios', onde_guardamos: 'Geladeira', default_basal_days: 7, active: true },
      { id: 'cafes_e_chas__cafe_em_po', product_type_key: 'cafes_e_chas__cafe_em_po', produto_generico: 'Café em Pó', categoria_macro: 'Despensa e mercearia', subcategoria: 'Cafés e Chás', onde_guardamos: 'Despensa/Armário', default_basal_days: 14, active: true },
      { id: 'graos_e_cereais__arroz_branco', product_type_key: 'graos_e_cereais__arroz_branco', produto_generico: 'Arroz Branco', categoria_macro: 'Despensa e mercearia', subcategoria: 'Grãos e Cereais', onde_guardamos: 'Despensa/Armário', default_basal_days: 30, active: true },
      { id: 'graos_e_cereais__arroz_integral', product_type_key: 'graos_e_cereais__arroz_integral', produto_generico: 'Arroz Integral', categoria_macro: 'Despensa e mercearia', subcategoria: 'Grãos e Cereais', onde_guardamos: 'Despensa/Armário', default_basal_days: 30, active: true },
      { id: 'paes__pao_de_forma_tradicional', product_type_key: 'paes__pao_de_forma_tradicional', produto_generico: 'Pão de Forma Tradicional', categoria_macro: 'Padaria e café da manhã', subcategoria: 'Pães', onde_guardamos: 'Despensa/Armário', default_basal_days: 7, active: true },
      { id: 'paes__pao_de_forma_sem_gluten', product_type_key: 'paes__pao_de_forma_sem_gluten', produto_generico: 'Pão de Forma Sem Glúten', categoria_macro: 'Padaria e café da manhã', subcategoria: 'Pães', onde_guardamos: 'Despensa/Armário', default_basal_days: 7, active: true },
      { id: 'refrigerantes__refrigerante', product_type_key: 'refrigerantes__refrigerante', produto_generico: 'Refrigerante', categoria_macro: 'Bebidas', subcategoria: 'Refrigerantes', onde_guardamos: 'Geladeira', default_basal_days: 7, active: true },
      { id: 'acucares_e_adocantes__adocante', product_type_key: 'acucares_e_adocantes__adocante', produto_generico: 'Adoçante', categoria_macro: 'Despensa e mercearia', subcategoria: 'Açúcares e Adoçantes', onde_guardamos: 'Despensa/Armário', default_basal_days: 45, active: true },
      { id: 'papeis_sanitarios__papel_higienico', product_type_key: 'papeis_sanitarios__papel_higienico', produto_generico: 'Papel Higiênico', categoria_macro: 'Higiene e beleza', subcategoria: 'Papéis Sanitários', onde_guardamos: 'Banheiro', default_basal_days: 14, active: true },
      { id: 'cuidados_bebe__fralda_descartavel', product_type_key: 'cuidados_bebe__fralda_descartavel', produto_generico: 'Fralda Descartável', categoria_macro: 'Bebês e infantil', subcategoria: 'Cuidados com o Bebê', onde_guardamos: 'Banheiro', default_basal_days: 7, active: true },
      { id: 'alimentos_pet__racao_caes', product_type_key: 'alimentos_pet__racao_caes', produto_generico: 'Ração para Cães', categoria_macro: 'Pet shop', subcategoria: 'Alimentos Pet', onde_guardamos: 'Área de serviço', default_basal_days: 21, active: true },
    ];

    const recalcStore = new InMemoryRecalculateUserStore({
      productTaxonomy: taxonomyDocs,
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/users',
      createUserOnboardingRouter({
        verifyFirebaseIdToken: async (token) =>
          token === 'valid_unified_token'
            ? { uid: 'uid_familia_unificada', email: 'familia@exemplo.com', name: 'Família Silva' }
            : null,
        recalculateStore: recalcStore,
        welcomeEmailDeps: {
          store: new InMemoryWelcomeSummaryEmailStore({
            users: {
              uid_familia_unificada: {
                id: 'uid_familia_unificada',
                email: 'familia@exemplo.com',
                displayName: 'Família Silva',
              },
            },
          }),
          envSource: {} as NodeJS.ProcessEnv,
          logger: { info: () => {}, warn: () => {} },
        },
        nowFn: () => new Date('2026-12-15T12:00:00.000Z'),
      }),
    );

    await withTestServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/users/onboarding-complete`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid_unified_token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          uid: 'uid_ignorado_malicioso',
          onboardingVersion: 'v6',
          answers: {
            shoppingFrequency: 'Toda semana',
            adultMen: 1,
            adultWomen: 1,
            children: 1,
            babies: 1,
            dogs: 1,
            refrigerante: 2,
          },
          lifestylePreferences: ['pref_whole_grain'],
          medicalRestrictions: [
            { code: 'strict_celiac_gluten', affectedCount: 1 },
            { code: 'strict_diabetic', affectedCount: 1 },
          ],
        }),
      });

      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.uid, 'uid_familia_unificada');
      assert.equal(body.computed_by, 'recompra_core');
      assert.equal(body.total_humans, 4);
      assert.ok(Array.isArray(body.basal_cart_items));
      const items = body.basal_cart_items as Array<Record<string, unknown>>;
      assert.ok(items.length > 0);

      // Confirma persistência em household_profile/current + resumo leve em users/{uid}
      const savedProfile = recalcStore.householdProfilesByUser.get('uid_familia_unificada');
      assert.ok(savedProfile);
      assert.equal(savedProfile.computedBy, 'recompra_core');
      assert.ok(recalcStore.userSummaryPatchesByUser.get('uid_familia_unificada'));

      // Confirma gravação de coexistência sem colisão em metricas_previsoes
      const metrics = recalcStore.metricsByUser.get('uid_familia_unificada');
      assert.ok(metrics);
      assert.ok(metrics.has('refrigerantes__refrigerante'));
      assert.ok(metrics.has('refrigerantes__refrigerante__member_strict_diabetic'));
      assert.ok(metrics.has('paes__pao_de_forma_sem_gluten'));
      assert.ok(metrics.has('cuidados_bebe__fralda_descartavel'));
      assert.ok(metrics.has('alimentos_pet__racao_caes'));
    });
  });

  it('(g) rejeita payloads malformados com 400 VALIDATION_ERROR (restrição inválida, régua fora de 0..3 ou contagem negativa)', async () => {
    const recalcStore = new InMemoryRecalculateUserStore();
    const app = express();
    app.use(express.json());
    app.use(
      '/api/users',
      createUserOnboardingRouter({
        verifyFirebaseIdToken: async () => ({
          uid: 'uid_val',
          email: 'val@exemplo.com',
        }),
        recalculateStore: recalcStore,
      }),
    );

    await withTestServer(app, async (baseUrl) => {
      const badMedical = await fetch(`${baseUrl}/api/users/onboarding-complete`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          answers: { adultMen: 1 },
          medicalRestrictions: [{ code: 'invalid_diet_code', affectedCount: 1 }],
        }),
      });
      assert.equal(badMedical.status, 400);

      const badRuler = await fetch(`${baseUrl}/api/users/onboarding-complete`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          answers: { adultMen: 1, cerveja: 9 },
        }),
      });
      assert.equal(badRuler.status, 400);

      const badCount = await fetch(`${baseUrl}/api/users/onboarding-complete`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          answers: { adultMen: -2 },
        }),
      });
      assert.equal(badCount.status, 400);
    });
  });

  it('(h) retrocompatibilidade com body vazio: lê household_profile legado com aliases do Mobile (cicloEstimadoDias, quantidadeSugerida, skuSelecionado) e enriquece resposta', async () => {
    const recalcStore = new InMemoryRecalculateUserStore({
      productTaxonomy: [
        {
          id: 'leites__leite_integral',
          product_type_key: 'leites__leite_integral',
          produto_generico: 'Leite Integral',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Leites',
          onde_guardamos: 'Geladeira',
          default_basal_days: 7,
          active: true,
        },
      ],
      householdProfilesByUser: {
        uid_legado_mobile: {
          onboardingVersion: 'v6',
          completedAt: '2026-12-10T10:00:00.000Z',
          answers: {
            shoppingFrequency: 'Toda semana',
            adultMen: 1,
            adultWomen: 1,
          },
          basalCartItems: [
            {
              product_type_key: 'leites__leite_integral',
              produto_generico: 'Leite Integral',
              categoria_macro: 'Frios e laticínios',
              subcategoria: 'Leites',
              onde_guardamos_efetivo: 'Geladeira',
              cicloEstimadoDias: 9,
              quantidadeSugerida: 3,
              skuSelecionado: 'sku_mobile_legado_99',
            },
          ],
        },
      },
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/users',
      createUserOnboardingRouter({
        verifyFirebaseIdToken: async () => ({
          uid: 'uid_legado_mobile',
          email: 'legado@exemplo.com',
          name: 'Cliente Legado',
        }),
        recalculateStore: recalcStore,
        welcomeEmailDeps: {
          store: new InMemoryWelcomeSummaryEmailStore({
            users: {
              uid_legado_mobile: {
                id: 'uid_legado_mobile',
                email: 'legado@exemplo.com',
                displayName: 'Cliente Legado',
              },
            },
          }),
          envSource: {} as NodeJS.ProcessEnv,
          logger: { info: () => {}, warn: () => {} },
        },
        nowFn: () => new Date('2026-12-15T12:00:00.000Z'),
      }),
    );

    await withTestServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/users/onboarding-complete`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid_legacy',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.uid, 'uid_legado_mobile');
      assert.equal(body.computed_by, undefined);
      assert.equal(body.predictions_count, 1);
      assert.ok(body.elastic_quotas && typeof body.elastic_quotas === 'object');
      assert.ok(Array.isArray(body.basal_cart_items));
      const items = body.basal_cart_items as Array<Record<string, unknown>>;
      assert.equal(items.length, 1);
      assert.equal(items[0]?.product_type_key, 'leites__leite_integral');
      assert.equal(items[0]?.estimated_cycle_days, 9);
      assert.equal(items[0]?.dose, 3);

      const savedMetric = recalcStore.metricsByUser.get('uid_legado_mobile')?.get('leites__leite_integral');
      assert.ok(savedMetric);
      assert.equal(savedMetric.basal_selected_sku, 'sku_mobile_legado_99');
      assert.equal(savedMetric.basal_cycle_days, 21);
    });
  });
});


