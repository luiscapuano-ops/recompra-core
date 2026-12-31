import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  executeIngestPurchase,
  InMemoryIngestPurchaseStore,
} from './ingestPurchase.ts';
import {
  createUserIngestPurchaseRouter,
  type UserIngestDedupLookup,
  type UserIngestPurchaseResponse,
} from './userIngestPurchaseRoutes.ts';
import { InMemoryZeroTouchQueueStore } from '../services/zeroTouchQueueService.ts';
import type { RecalculateUserSummary } from './recalculateUser.ts';
import {
  GLOBAL_CATALOG_CANONICAL_FIELD_SET,
  LEGACY_DUPLICATE_CATALOG_FIELDS,
} from '../engines/globalCatalogSchema.ts';

function buildValidMod11AccessKey(prefix43: string): string {
  assert.equal(prefix43.length, 43);
  let sum = 0;
  let weight = 2;
  for (let i = prefix43.length - 1; i >= 0; i -= 1) {
    sum += Number(prefix43[i]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const rem = sum % 11;
  const dv = rem === 0 || rem === 1 ? 0 : 11 - rem;
  return `${prefix43}${dv}`;
}

const VALID_MOD11_KEY = buildValidMod11AccessKey(
  '3526041234567800019565001000012345100012345',
);
const VALID_SP_NFCE_URL = `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${VALID_MOD11_KEY}|2|1|1|ABCDEF1234567890&vNF=84.50`;

function buildSampleNfeXml(accessKey44: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">
  <NFe>
    <infNFe Id="NFe${accessKey44}" versao="4.00">
      <ide>
        <dhEmi>2026-04-18T14:30:00-03:00</dhEmi>
      </ide>
      <emit>
        <CNPJ>12345678000195</CNPJ>
        <xNome>MERCADO EXEMPLO LTDA</xNome>
        <xFant>Mercado Exemplo</xFant>
      </emit>
      <det nItem="1">
        <prod>
          <cProd>101</cProd>
          <cEAN>7891000100103</cEAN>
          <xProd>LEITE INTEGRAL UHT 1L</xProd>
          <NCM>04012010</NCM>
          <CFOP>5102</CFOP>
          <uCom>UN</uCom>
          <qCom>3.0000</qCom>
          <vUnCom>6.5000</vUnCom>
          <vProd>19.50</vProd>
        </prod>
      </det>
      <det nItem="2">
        <prod>
          <cProd>102</cProd>
          <cEAN>7896006711117</cEAN>
          <xProd>ARROZ TIPO 1 5KG</xProd>
          <NCM>10063021</NCM>
          <CFOP>5102</CFOP>
          <uCom>UN</uCom>
          <qCom>1.0000</qCom>
          <vUnCom>25.0000</vUnCom>
          <vProd>25.00</vProd>
        </prod>
      </det>
      <total>
        <ICMSTot>
          <vProd>44.50</vProd>
          <vDesc>0.00</vDesc>
          <vNF>44.50</vNF>
        </ICMSTot>
      </total>
    </infNFe>
  </NFe>
</nfeProc>`;
}

function buildStubRecalcSummary(uid: string): RecalculateUserSummary {
  return {
    ok: true,
    uid,
    purchases_scanned: 1,
    expanded_items_rebuilt: 2,
    expanded_items_removed: 0,
    product_groups_recalculated: 2,
    stale_metrics_removed: 0,
    user_preferences_preserved: 0,
    basal_metrics_initialized: 0,
    house_trip_horizon_days: 7,
    batches_committed: 1,
    duration_ms: 10,
  };
}

function createStoreDedupLookup(store: InMemoryIngestPurchaseStore): UserIngestDedupLookup {
  return {
    async findExistingPurchase(uid, criteria) {
      const userPurchases = store.purchasesByUser.get(uid);
      if (!userPurchases) return null;
      for (const [compraId, doc] of userPurchases.entries()) {
        if (
          criteria.accessKey44 &&
          (doc.chave_acesso === criteria.accessKey44 ||
            doc.chaveAcesso === criteria.accessKey44 ||
            doc.accessKey === criteria.accessKey44)
        ) {
          return { compraId, doc };
        }
        if (
          criteria.messageId &&
          (doc.source_message_id === criteria.messageId ||
            doc.gmail_message_id === criteria.messageId)
        ) {
          return { compraId, doc };
        }
        if (criteria.purchaseHash && doc.purchase_dedup_hash === criteria.purchaseHash) {
          return { compraId, doc };
        }
      }
      return null;
    },
  };
}

async function withServer(
  router: express.Router,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use('/api/users/ingest-purchase', express.json({ limit: '12mb' }));
  app.use(express.json({ limit: '256kb' }));
  app.use('/api/users', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('POST /api/users/ingest-purchase exige Bearer token válido, isola estritamente pelo uid do token e bloqueia SSRF em nf_url', async () => {
  const store = new InMemoryIngestPurchaseStore();
  const recalcUids: string[] = [];

  const router = createUserIngestPurchaseRouter({
    getIngestStore: () => store,
    dedupLookup: createStoreDedupLookup(store),
    verifyFirebaseIdToken: async (token) =>
      token === 'valid_token_alice'
        ? { uid: 'uid_alice', email: 'alice@example.com' }
        : null,
    ingestOptions: { enableAiFallback: false },
    recalculateUser: async ({ uid }) => {
      recalcUids.push(uid);
      return buildStubRecalcSummary(uid);
    },
  });

  await withServer(router, async (baseUrl) => {
    // 1. Sem header Authorization -> 401
    const noAuth = await fetch(`${baseUrl}/api/users/ingest-purchase`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_channel: 'gmail_oauth',
        raw_text: 'Recibo de teste',
      }),
    });
    assert.equal(noAuth.status, 401);

    // 2. Bearer token inválido -> 401
    const badAuth = await fetch(`${baseUrl}/api/users/ingest-purchase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer invalid_or_expired',
      },
      body: JSON.stringify({
        source_channel: 'gmail_oauth',
        raw_text: 'Recibo de teste',
      }),
    });
    assert.equal(badAuth.status, 401);

    // 3. SSRF em nf_url (metadata / localhost) -> 400 INVALID_NF_URL
    for (const maliciousUrl of [
      'http://169.254.169.254/latest/meta-data',
      'http://localhost:3000/api/admin/collections',
      'http://127.0.0.1/secret',
    ]) {
      const ssrfRes = await fetch(`${baseUrl}/api/users/ingest-purchase`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid_token_alice',
        },
        body: JSON.stringify({
          source_channel: 'gmail_oauth',
          nf_url: maliciousUrl,
        }),
      });
      assert.equal(ssrfRes.status, 400);
      const errBody = (await ssrfRes.json()) as { ok: boolean; error?: { code?: string } };
      assert.equal(errBody.ok, false);
      assert.equal(errBody.error?.code, 'INVALID_NF_URL');
    }

    // 4. Payload tenta spoofar uid: 'uid_victim' no body, mas escrita e recálculo ficam 100% em 'uid_alice'
    const xmlBase64 = Buffer.from(buildSampleNfeXml(VALID_MOD11_KEY), 'utf8').toString('base64');
    const spoofRes = await fetch(`${baseUrl}/api/users/ingest-purchase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_token_alice',
      },
      body: JSON.stringify({
        uid: 'uid_victim',
        source_channel: 'gmail_oauth',
        message_id: 'gmail_msg_spoof_test',
        attachments: [
          {
            filename: 'nfe.xml',
            mime_type: 'application/xml',
            base64_data: xmlBase64,
          },
        ],
      }),
    });
    assert.equal(spoofRes.status, 200);
    const spoofBody = (await spoofRes.json()) as UserIngestPurchaseResponse;
    assert.equal(spoofBody.ok, true);
    assert.equal(spoofBody.status, 'ingested');
    assert.equal(store.purchasesByUser.get('uid_victim'), undefined);
    assert.ok(store.purchasesByUser.get('uid_alice')?.get(spoofBody.purchase_id));
    assert.deepEqual(recalcUids, ['uid_alice']);
  });
});

test('POST /api/users/ingest-purchase ingere XML do Gmail pessoal, dispara pipeline + Zero-Touch e deduplica por message_id e chave de acesso (cross-channel)', async () => {
  const store = new InMemoryIngestPurchaseStore({
    productTaxonomy: {
      laticinios__leite_integral: {
        product_type_key: 'laticinios__leite_integral',
        categoria_macro: 'Laticínios e Ovos',
        subcategoria: 'Leites',
        produto_generico: 'Leite Integral',
        product_type_label: 'Leite Integral',
        onde_guardamos_efetivo: 'Despensa/Armário',
        active: true,
      },
    },
  });
  const zeroTouchQueueStore = new InMemoryZeroTouchQueueStore();
  const recalcUids: string[] = [];

  const router = createUserIngestPurchaseRouter({
    getIngestStore: () => store,
    dedupLookup: createStoreDedupLookup(store),
    zeroTouchQueueStore,
    verifyFirebaseIdToken: async (token) =>
      token === 'valid_token_bruno'
        ? { uid: 'uid_bruno', email: 'bruno@example.com' }
        : null,
    ingestOptions: { enableAiFallback: false },
    recalculateUser: async ({ uid }) => {
      recalcUids.push(uid);
      return buildStubRecalcSummary(uid);
    },
  });

  const xmlBase64 = Buffer.from(buildSampleNfeXml(VALID_MOD11_KEY), 'utf8').toString('base64');

  await withServer(router, async (baseUrl) => {
    // 1ª chamada: ingere XML normalmente
    const res1 = await fetch(`${baseUrl}/api/users/ingest-purchase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_token_bruno',
      },
      body: JSON.stringify({
        source_channel: 'gmail_oauth',
        message_id: 'msg_gmail_001',
        email_subject: 'Sua Nota Fiscal Eletrônica',
        email_from: 'nfe@mercadoexemplo.com.br',
        email_date: '2026-04-18T14:35:00.000Z',
        attachments: [
          {
            filename: 'nota_fiscal.xml',
            mime_type: 'application/xml',
            base64_data: xmlBase64,
          },
        ],
      }),
    });

    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as UserIngestPurchaseResponse;
    assert.equal(body1.ok, true);
    assert.equal(body1.status, 'ingested');
    assert.equal(body1.purchase_id, `nfce_${VALID_MOD11_KEY}`);
    assert.equal(body1.items_count, 2);
    assert.equal(body1.store_name, 'Mercado Exemplo');
    assert.equal(body1.total_amount, 44.5);
    assert.deepEqual(recalcUids, ['uid_bruno']);

    const jobs = await zeroTouchQueueStore.listJobs(50);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.uid, 'uid_bruno');
    assert.equal(jobs[0]!.needs_recalculate, true);

    // 2ª chamada com mesmo message_id -> already_exists sem re-ingerir nem recalcular
    const res2 = await fetch(`${baseUrl}/api/users/ingest-purchase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_token_bruno',
      },
      body: JSON.stringify({
        source_channel: 'gmail_oauth',
        message_id: 'msg_gmail_001',
        raw_text: 'Reenvio idempotente do mesmo message_id',
      }),
    });

    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as UserIngestPurchaseResponse;
    assert.deepEqual(body2, {
      ok: true,
      status: 'already_exists',
      purchase_id: `nfce_${VALID_MOD11_KEY}`,
      items_count: 2,
      store_name: 'Mercado Exemplo',
      total_amount: 44.5,
    });
    assert.deepEqual(recalcUids, ['uid_bruno']);

    // 3ª chamada com OUTRO message_id (ex.: upload mobile ou outro e-mail) mas MESMA chave de acesso 44 dígitos -> already_exists
    const res3 = await fetch(`${baseUrl}/api/users/ingest-purchase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_token_bruno',
      },
      body: JSON.stringify({
        source_channel: 'mobile_upload',
        message_id: 'upload_outro_id_999',
        attachments: [
          {
            filename: 'duplicada.xml',
            mime_type: 'application/xml',
            base64_data: xmlBase64,
          },
        ],
      }),
    });

    assert.equal(res3.status, 200);
    const body3 = (await res3.json()) as UserIngestPurchaseResponse;
    assert.equal(body3.ok, true);
    assert.equal(body3.status, 'already_exists');
    assert.equal(body3.purchase_id, `nfce_${VALID_MOD11_KEY}`);
    assert.equal(store.purchasesByUser.get('uid_bruno')?.size, 1);
    assert.deepEqual(recalcUids, ['uid_bruno']);
  });
});

test('POST /api/users/ingest-purchase extrai recibo digital via raw_text (Gemini) e deduplica por purchase_dedup_hash', async () => {
  const store = new InMemoryIngestPurchaseStore();
  const recalcUids: string[] = [];
  let textExtractorCalls = 0;

  const router = createUserIngestPurchaseRouter({
    getIngestStore: () => store,
    dedupLookup: createStoreDedupLookup(store),
    verifyFirebaseIdToken: async (token) =>
      token === 'valid_token_clara'
        ? { uid: 'uid_clara', email: 'clara@example.com' }
        : null,
    ingestOptions: { enableAiFallback: false },
    extractTextWithGemini: async () => {
      textExtractorCalls += 1;
      return {
        is_fiscal_receipt: true,
        chave_acesso: null,
        estabelecimento: 'Mercadinho da Vila',
        cnpj_emissor: null,
        data_emissao: '2026-04-17',
        valor_total: 38.9,
        itens: [
          {
            descricao: 'BANANA PRATA KG',
            quantidade: 1.5,
            unidade: 'KG',
            valor_unitario: 9.8,
            valor_total: 14.7,
          },
          {
            descricao: 'OVOS BRANCOS C/12',
            quantidade: 2,
            unidade: 'UN',
            valor_unitario: 12.1,
            valor_total: 24.2,
          },
        ],
      };
    },
    recalculateUser: async ({ uid }) => {
      recalcUids.push(uid);
      return buildStubRecalcSummary(uid);
    },
  });

  await withServer(router, async (baseUrl) => {
    const receiptBody =
      'Pedido confirmado - Mercadinho da Vila - Data: 17/04/2026 - Itens: Banana Prata 1.5kg R$14,70; Ovos Brancos c/12 2un R$24,20 - Total R$38,90';

    // 1ª chamada: extrai recibo digital sem chave de acesso
    const res1 = await fetch(`${baseUrl}/api/users/ingest-purchase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_token_clara',
      },
      body: JSON.stringify({
        source_channel: 'gmail_oauth',
        message_id: 'gmail_receipt_1',
        email_subject: 'Seu pedido foi entregue',
        raw_text: receiptBody,
      }),
    });

    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as UserIngestPurchaseResponse;
    assert.equal(body1.ok, true);
    assert.equal(body1.status, 'ingested');
    assert.equal(body1.items_count, 2);
    assert.equal(body1.store_name, 'Mercadinho da Vila');
    assert.equal(body1.total_amount, 38.9);
    assert.equal(textExtractorCalls, 1);
    assert.deepEqual(recalcUids, ['uid_clara']);

    // 2ª chamada com OUTRO message_id, mesmo conteúdo -> deduplica por purchase_dedup_hash
    const res2 = await fetch(`${baseUrl}/api/users/ingest-purchase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_token_clara',
      },
      body: JSON.stringify({
        source_channel: 'gmail_oauth',
        message_id: 'gmail_receipt_2_duplicate',
        email_subject: 'Cópia do recibo',
        raw_text: receiptBody,
      }),
    });

    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as UserIngestPurchaseResponse;
    assert.equal(body2.ok, true);
    assert.equal(body2.status, 'already_exists');
    assert.equal(body2.purchase_id, body1.purchase_id);
    assert.equal(store.purchasesByUser.get('uid_clara')?.size, 1);
    assert.deepEqual(recalcUids, ['uid_clara']);
  });
});

test('POST /api/users/ingest-purchase enfileira nfce_retry com backoff 5m e retorna queued_retry quando SEFAZ e Infosimples retornam 0 itens', async () => {
  const store = new InMemoryIngestPurchaseStore();
  const zeroTouchQueueStore = new InMemoryZeroTouchQueueStore();
  const fixedNow = new Date('2026-04-18T15:00:00.000Z');

  const router = createUserIngestPurchaseRouter({
    getIngestStore: () => store,
    dedupLookup: createStoreDedupLookup(store),
    zeroTouchQueueStore,
    nowFn: () => fixedNow,
    verifyFirebaseIdToken: async (token) =>
      token === 'valid_token_diego'
        ? { uid: 'uid_diego', email: 'diego@example.com' }
        : null,
    ingestOptions: {
      enableAiFallback: false,
      extractSefazHeadless: async () => ({
        ok: false,
        fallbackUsed: true,
        unavailableBrowser: false,
        failureCategory: 'timeout',
        httpStatus: 503,
        reason: 'SEFAZ temporariamente indisponível.',
        accessKey: VALID_MOD11_KEY,
        portal: 'sefaz_sp',
        sourceMode: null,
        navigatedToTabs: false,
        emitterCnpj: null,
        emitterName: null,
        items: [],
        allItems: [],
        discardedBagsCount: 0,
        blockedRequestsCount: 0,
        stepsTrace: ['timeout'],
      }),
      fetchInfosimples: async (key44) => ({
        ok: false,
        skippedReason: null,
        code: 601,
        codeMessage: 'Indisponibilidade temporária.',
        httpStatus: 503,
        accessKey: key44,
        emitter: null,
        receipt: null,
        items: [],
        allItems: [],
        discardedBagsCount: 0,
        error: 'Indisponibilidade temporária.',
      }),
    },
  });

  await withServer(router, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/users/ingest-purchase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_token_diego',
      },
      body: JSON.stringify({
        source_channel: 'gmail_oauth',
        message_id: 'gmail_nfce_url_1',
        nf_url: VALID_SP_NFCE_URL,
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as UserIngestPurchaseResponse;
    assert.equal(body.ok, true);
    assert.equal(body.status, 'queued_retry');
    assert.equal(body.purchase_id, `nfce_${VALID_MOD11_KEY}`);
    assert.equal(body.items_count, 0);
    assert.equal(body.total_amount, 84.5);

    const persisted = await store.getUserPurchase('uid_diego', body.purchase_id);
    assert.equal(persisted?.core_ingestion_status, 'pending_retry');
    assert.equal(persisted?.nfce_next_retry_at, '2026-04-18T15:05:00.000Z');

    const jobs = await zeroTouchQueueStore.listJobs(50);
    const retryJob = jobs.find((j) => j.job_type === 'nfce_retry');
    assert.ok(retryJob, 'Job nfce_retry deveria ter sido enfileirado em pipeline_jobs');
    assert.equal(retryJob.uid, 'uid_diego');
    assert.equal(retryJob.nfce_retry?.purchase_id, `nfce_${VALID_MOD11_KEY}`);
    assert.equal(retryJob.nfce_retry?.attempt, 1);
    assert.equal(retryJob.scheduled_after, '2026-04-18T15:05:00.000Z');
  });
});

test('Fase 3 — Passo 2+3: GTIN GS1 válido resolvido via store_sku_index + mapped_store_categories com 0 chamadas Gemini', async () => {
  const store = new InMemoryIngestPurchaseStore({
    productTaxonomy: {
      laticinios__leite_uht: {
        active: true,
        product_type_key: 'laticinios__leite_uht',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite UHT',
        onde_guardamos_efetivo: 'Despensa',
        mapped_store_categories: {
          mambo: ['Laticínios > Leites > Leite UHT'],
        },
      },
    },
    storeSkuIndex: [
      {
        network: 'mambo',
        store_sku_id: '77001',
        product_id: '77001',
        gtin: '7891000100103',
        store_product_name: 'Leite Integral Ninho Forti+ 1L',
        store_category_path: 'Laticínios > Leites > Leite UHT',
        measurement_unit: 'l',
        unit_multiplier: 1,
        price: 6.49,
        in_stock: true,
        image_url: 'https://cdn.mambo.com.br/img/leite-ninho-1l.jpg',
        product_url: 'https://www.mambo.com.br/leite-ninho-1l/p',
        mapped_product_type_key: null,
        updated_at: '2026-05-01T10:00:00.000Z',
      },
    ],
    purchasesByUser: {
      uid_f3_a: {
        compra_f3_a: {
          estabelecimento: 'Mambo Supermercados',
          cnpj_emitente: '45.543.915/0001-81',
          itens: [
            {
              descricaoOriginal: 'LEITE INT NINHO 1L',
              ean: '7891000100103',
              cProd: '77001',
              quantidade: 2,
              unidade: 'UN',
              valorTotal: 12.98,
            },
          ],
        },
      },
    },
  });

  let aiCalls = 0;
  let cleanNameCalls = 0;

  const res = await executeIngestPurchase(
    { uid: 'uid_f3_a', compraId: 'compra_f3_a', source: 'nfce' },
    store,
    {
      enableAiFallback: true,
      curationAiSuggester: async () => {
        aiCalls += 1;
        return {
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Leites',
          produto_generico: 'Leite UHT',
          product_type_key: 'laticinios__leite_uht',
          product_type_label: 'Leite UHT',
          onde_guardamos_efetivo: 'Despensa',
          confidence: 0.9,
          reason: 'mock',
          model: 'mock',
        };
      },
      cleanDisplayNameGenerator: async () => {
        cleanNameCalls += 1;
        return 'Leite Ninho 1L';
      },
    },
  );

  assert.equal(res.status, 200);
  assert.equal(aiCalls, 0, 'Não deve chamar Gemini quando GTIN é resolvido via store_sku_index');
  assert.equal(cleanNameCalls, 0, 'Não deve chamar gerador de nome IA quando loja fornece nome limpo');

  const catalogDoc = await store.getCatalogProduct('7891000100103');
  assert.ok(catalogDoc);
  assert.equal(catalogDoc.product_type_key, 'laticinios__leite_uht');
  assert.equal(catalogDoc.needs_curation, false);
  assert.equal(catalogDoc.clean_display_name, 'Leite Integral Ninho Forti+ 1L');
  assert.equal(catalogDoc.image_url, 'https://cdn.mambo.com.br/img/leite-ninho-1l.jpg');
  assert.equal(catalogDoc.net_quantity, '1L');
  assert.equal(catalogDoc.source, 'store_sku_index_deterministic');
  assert.equal(typeof catalogDoc.updated_at, 'string');
  assert.equal('updatedAt' in catalogDoc, false);
  for (const key of Object.keys(catalogDoc)) {
    if (key === 'id') continue;
    assert.ok(
      GLOBAL_CATALOG_CANONICAL_FIELD_SET.has(key),
      `Campo fora do schema canônico gravado em global_products_catalog: ${key}`,
    );
    assert.ok(!LEGACY_DUPLICATE_CATALOG_FIELDS.has(key), `Campo legado gravado: ${key}`);
  }
});

test('Fase 3 — Passo 2+3: GTIN GS1 válido fora do catálogo/índice consulta API pública das 4 redes, grava em store_sku_index e classifica com 0 chamadas Gemini', async () => {
  const store = new InMemoryIngestPurchaseStore({
    productTaxonomy: {
      higiene__creme_dental: {
        active: true,
        product_type_key: 'higiene__creme_dental',
        categoria_macro: 'Higiene e beleza',
        subcategoria: 'Higiene bucal',
        produto_generico: 'Creme Dental',
        onde_guardamos_efetivo: 'Banheiro',
        mapped_store_categories: {
          paodeacucar: ['Perfumaria > Higiene Bucal > Creme Dental'],
        },
      },
    },
    purchasesByUser: {
      uid_f3_b: {
        compra_f3_b: {
          estabelecimento: 'Pão de Açúcar',
          cnpj_emitente: '47.508.411/0001-56',
          itens: [
            {
              descricaoOriginal: 'CR DENT COLGATE TOTAL 90G',
              ean: '7891024135006',
              cProd: '88221',
              quantidade: 1,
              unidade: 'UN',
              valorTotal: 8.99,
            },
          ],
        },
      },
    },
  });

  let aiCalls = 0;
  let publicLookupCalls = 0;

  const res = await executeIngestPurchase(
    { uid: 'uid_f3_b', compraId: 'compra_f3_b', source: 'nfce' },
    store,
    {
      enableAiFallback: true,
      enableLiveStoreLookup: true,
      publicStoreLookup: async ({ gtin }) => {
        publicLookupCalls += 1;
        assert.equal(gtin, '7891024135006');
        return {
          network: 'paodeacucar',
          store_sku_id: '551109',
          product_id: '551109',
          gtin: '7891024135006',
          store_product_name: 'Creme Dental Colgate Total 12 90g',
          brand: 'Colgate',
          store_category_path: 'Perfumaria > Higiene Bucal > Creme Dental',
          measurement_unit: 'g',
          unit_multiplier: 90,
          price: 8.99,
          in_stock: true,
          image_url: 'https://cdn.paodeacucar.com/img/colgate-90g.jpg',
          product_url: 'https://www.paodeacucar.com/produto/551109',
          mapped_product_type_key: null,
          source: 'store_public_api',
        };
      },
      curationAiSuggester: async () => {
        aiCalls += 1;
        return {
          categoria_macro: 'Higiene e beleza',
          subcategoria: 'Higiene bucal',
          produto_generico: 'Creme Dental',
          product_type_key: 'higiene__creme_dental',
          product_type_label: 'Creme Dental',
          onde_guardamos_efetivo: 'Banheiro',
          confidence: 0.9,
          reason: 'mock',
          model: 'mock',
        };
      },
    },
  );

  assert.equal(res.status, 200);
  assert.equal(publicLookupCalls, 1);
  assert.equal(aiCalls, 0);

  const catalogDoc = await store.getCatalogProduct('7891024135006');
  assert.ok(catalogDoc);
  assert.equal(catalogDoc.product_type_key, 'higiene__creme_dental');
  assert.equal(catalogDoc.clean_display_name, 'Creme Dental Colgate Total 12 90g');
  assert.equal(catalogDoc.brand, 'Colgate');
  assert.equal(catalogDoc.image_url, 'https://cdn.paodeacucar.com/img/colgate-90g.jpg');
  assert.equal(catalogDoc.net_quantity, '90g');
  assert.equal(catalogDoc.needs_curation, false);
  assert.equal(catalogDoc.source, 'store_public_api_deterministic');
  assert.equal(typeof catalogDoc.updated_at, 'string');
  assert.equal('updatedAt' in catalogDoc, false);
  for (const key of Object.keys(catalogDoc)) {
    if (key === 'id') continue;
    assert.ok(
      GLOBAL_CATALOG_CANONICAL_FIELD_SET.has(key),
      `Campo fora do schema canônico gravado em global_products_catalog: ${key}`,
    );
  }

  const cachedIndex = await store.lookupStoreSkuIndexByGtin('7891024135006');
  assert.equal(cachedIndex.length, 1);
  assert.equal(cachedIndex[0]?.network, 'paodeacucar');
  assert.equal(cachedIndex[0]?.store_sku_id, '551109');
});

test('Fase 3/5B — Passo 1+2+3 sem GTIN válido (pesável 2*, zero-padded 00000* e SEM GTIN) resolve exclusivamente via store_sku_index com 0 chamadas Gemini e 0 gravações em supermarket_depara', async () => {
  const store = new InMemoryIngestPurchaseStore({
    productTaxonomy: {
      hortifruti__banana_nanica: {
        active: true,
        product_type_key: 'hortifruti__banana_nanica',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        produto_generico: 'Banana Nanica',
        onde_guardamos_efetivo: 'Fruteira',
        mapped_store_categories: {
          mambo: ['Hortifruti > Frutas > Banana'],
          stmarche: ['Hortifruti > Frutas'],
          paodeacucar: ['Feira > Frutas > Banana'],
        },
      },
      padaria__pao_frances: {
        active: true,
        product_type_key: 'padaria__pao_frances',
        categoria_macro: 'Padaria e café da manhã',
        subcategoria: 'Pães',
        produto_generico: 'Pão Francês',
        onde_guardamos_efetivo: 'Despensa',
        mapped_store_categories: {
          stmarche: ['Padaria > Paes Artesanais'],
        },
      },
    },
    storeSkuIndex: [
      {
        network: 'mambo',
        store_sku_id: '4012',
        product_id: '4012',
        gtin: null,
        store_product_name: 'Banana Nanica Orgânica',
        store_category_path: 'Hortifruti > Frutas > Banana',
        measurement_unit: 'kg',
        unit_multiplier: 1,
        price: 11.9,
        in_stock: true,
        image_url: 'https://cdn.mambo.com.br/img/banana.jpg',
        product_url: 'https://www.mambo.com.br/banana/p',
        mapped_product_type_key: 'hortifruti__banana_nanica',
        updated_at: '2026-05-01T10:00:00.000Z',
      },
      {
        network: 'stmarche',
        store_sku_id: '12345',
        product_id: '12345',
        gtin: null,
        store_product_name: 'Pão Francês St Marche',
        store_category_path: 'Padaria > Paes Artesanais',
        measurement_unit: 'kg',
        unit_multiplier: 1,
        price: 22.9,
        in_stock: true,
        image_url: 'https://cdn.marche.com.br/img/pao.jpg',
        product_url: 'https://www.marche.com.br/pao',
        mapped_product_type_key: null,
        updated_at: '2026-05-01T10:00:00.000Z',
      },
      {
        network: 'paodeacucar',
        store_sku_id: '998877',
        product_id: '998877',
        gtin: null,
        store_product_name: 'Banana Nanica GPA',
        store_category_path: 'Feira > Frutas > Banana',
        measurement_unit: 'kg',
        unit_multiplier: 1,
        price: 9.9,
        in_stock: true,
        image_url: 'https://cdn.paodeacucar.com/img/banana.jpg',
        product_url: 'https://www.paodeacucar.com/produto/998877',
        mapped_product_type_key: 'hortifruti__banana_nanica',
        updated_at: '2026-05-01T10:00:00.000Z',
      },
    ],
    purchasesByUser: {
      uid_f3_c: {
        compra_mambo_pesavel: {
          estabelecimento: 'Mambo Supermercados',
          cnpj_emitente: '45.543.915/0001-81',
          itens: [
            {
              descricaoOriginal: 'BANANA NANICA KG',
              ean: '2000123005004',
              cProd: '4012',
              quantidade: 0.85,
              unidade: 'KG',
              valorTotal: 10.12,
            },
          ],
        },
        compra_stmarche_zeropad: {
          estabelecimento: 'St Marche Supermercados',
          cnpj_emitente: '05.053.704/0001-12',
          itens: [
            {
              descricaoOriginal: 'PAO FRANCES KG',
              ean: '0000000012345',
              cProd: '0000012345',
              quantidade: 0.4,
              unidade: 'KG',
              valorTotal: 9.16,
            },
          ],
        },
        compra_gpa_depara: {
          estabelecimento: 'Pão de Açúcar',
          cnpj_emitente: '47.508.411/0001-56',
          itens: [
            {
              descricaoOriginal: 'BANANA NANICA KG',
              ean: 'SEM GTIN',
              cProd: '998877',
              quantidade: 1.0,
              unidade: 'KG',
              valorTotal: 9.9,
            },
          ],
        },
      },
    },
  });

  let aiCalls = 0;
  const curationAiSuggester = async () => {
    aiCalls += 1;
    return {
      categoria_macro: 'Hortifrúti' as const,
      subcategoria: 'Frutas',
      produto_generico: 'Fruta',
      product_type_key: 'hortifruti__banana_nanica',
      product_type_label: 'Banana Nanica',
      onde_guardamos_efetivo: 'Fruteira' as const,
      confidence: 0.9,
      reason: 'mock',
      model: 'mock',
    };
  };

  const resMambo = await executeIngestPurchase(
    { uid: 'uid_f3_c', compraId: 'compra_mambo_pesavel', source: 'nfce' },
    store,
    { enableAiFallback: true, curationAiSuggester },
  );
  const resMarche = await executeIngestPurchase(
    { uid: 'uid_f3_c', compraId: 'compra_stmarche_zeropad', source: 'nfce' },
    store,
    { enableAiFallback: true, curationAiSuggester },
  );
  const resGpa = await executeIngestPurchase(
    { uid: 'uid_f3_c', compraId: 'compra_gpa_depara', source: 'nfce' },
    store,
    { enableAiFallback: true, curationAiSuggester },
  );

  assert.equal(resMambo.status, 200);
  assert.equal(resMarche.status, 200);
  assert.equal(resGpa.status, 200);
  assert.equal(aiCalls, 0, 'Nenhum dos 3 itens sem GTIN válido deveria acionar Gemini');
  assert.equal(
    store.supermarketDepara.size,
    0,
    'Fase 5B: ingestão não deve gravar na coleção legada supermarket_depara',
  );

  const pMambo = await store.getUserPurchase('uid_f3_c', 'compra_mambo_pesavel');
  const itemMambo = (pMambo?.itens as Array<Record<string, unknown>>)[0];
  assert.ok(itemMambo);
  assert.equal(itemMambo.product_type_key, 'hortifruti__banana_nanica');
  assert.equal(itemMambo.clean_display_name, 'Banana Nanica Orgânica');
  assert.equal(itemMambo.needs_curation, false);

  const pMarche = await store.getUserPurchase('uid_f3_c', 'compra_stmarche_zeropad');
  const itemMarche = (pMarche?.itens as Array<Record<string, unknown>>)[0];
  assert.ok(itemMarche);
  assert.equal(itemMarche.product_type_key, 'padaria__pao_frances');
  assert.equal(itemMarche.clean_display_name, 'Pão Francês St Marche');
  assert.equal(itemMarche.needs_curation, false);
  // Pseudo-EAN 00000* não pode ter sido salvo como GTIN válido
  assert.equal(itemMarche.gtin ?? null, null);

  const pGpa = await store.getUserPurchase('uid_f3_c', 'compra_gpa_depara');
  const itemGpa = (pGpa?.itens as Array<Record<string, unknown>>)[0];
  assert.ok(itemGpa);
  assert.equal(itemGpa.product_type_key, 'hortifruti__banana_nanica');
  assert.equal(itemGpa.needs_curation, false);
});

test('Fase 3 — Passo 4: IA é acionada apenas para itens sem match determinístico e respeita estritamente a whitelist fechada de product_taxonomy', async () => {
  const store = new InMemoryIngestPurchaseStore({
    productTaxonomy: {
      laticinios__leite_uht: {
        active: true,
        product_type_key: 'laticinios__leite_uht',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite UHT',
        onde_guardamos_efetivo: 'Despensa',
        mapped_store_categories: {
          mambo: ['Laticínios > Leites > Leite UHT'],
        },
      },
      mercearia__azeite: {
        active: true,
        product_type_key: 'mercearia__azeite',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Óleos e azeites',
        produto_generico: 'Azeite de Oliva',
        onde_guardamos_efetivo: 'Despensa',
        mapped_store_categories: {},
      },
    },
    storeSkuIndex: [
      {
        network: 'mambo',
        store_sku_id: '77001',
        product_id: '77001',
        gtin: '7891000100103',
        store_product_name: 'Leite Integral Ninho 1L',
        store_category_path: 'Laticínios > Leites > Leite UHT',
        measurement_unit: 'l',
        unit_multiplier: 1,
        price: 6.49,
        in_stock: true,
        image_url: 'https://cdn.mambo.com.br/img/leite.jpg',
        product_url: null,
        mapped_product_type_key: null,
        updated_at: '2026-05-01T10:00:00.000Z',
      },
    ],
    purchasesByUser: {
      uid_f3_d: {
        compra_f3_d: {
          estabelecimento: 'Mambo Supermercados',
          cnpj_emitente: '45.543.915/0001-81',
          itens: [
            {
              descricaoOriginal: 'LEITE INT NINHO 1L',
              ean: '7891000100103',
              cProd: '77001',
              quantidade: 1,
              unidade: 'UN',
              valorTotal: 6.49,
            },
            {
              descricaoOriginal: 'ITEM ARTESANAL DESCONHECIDO 500ML',
              ean: 'SEM GTIN',
              cProd: '999999',
              quantidade: 1,
              unidade: 'UN',
              valorTotal: 39.9,
            },
          ],
        },
      },
    },
  });

  const aiSeenDescriptions: string[] = [];
  const res = await executeIngestPurchase(
    { uid: 'uid_f3_d', compraId: 'compra_f3_d', source: 'nfce' },
    store,
    {
      enableAiFallback: true,
      curationAiSuggester: async (input) => {
        aiSeenDescriptions.push(input.descricao_original ?? '');
        // Tenta devolver uma chave inventada fora da whitelist -> deve ser rejeitada pelo motor2aCascade
        return {
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Especial',
          produto_generico: 'Inventado',
          product_type_key: 'gourmet__chave_inventada_fora_da_whitelist',
          product_type_label: 'Inventado',
          onde_guardamos_efetivo: 'Despensa',
          confidence: 0.9,
          reason: 'mock',
          model: 'mock',
        };
      },
    },
  );

  assert.equal(res.status, 200);
  assert.deepEqual(aiSeenDescriptions, ['ITEM ARTESANAL DESCONHECIDO 500ML']);

  const purchase = await store.getUserPurchase('uid_f3_d', 'compra_f3_d');
  const items = purchase?.itens as Array<Record<string, unknown>>;
  assert.equal(items[0]?.product_type_key, 'laticinios__leite_uht');
  assert.equal(items[0]?.needs_curation, false);
  assert.notEqual(
    items[1]?.product_type_key,
    'gourmet__chave_inventada_fora_da_whitelist',
    'Whitelist fechada deve rejeitar product_type_key inventado pela IA',
  );
  assert.equal(items[1]?.needs_curation, true);
});

test('Fase 4 — leitura retrocompatível de documento legado PT/EN em global_products_catalog durante ingestão preserva curadoria sem chamar IA e grava apenas campos canônicos', async () => {
  const store = new InMemoryIngestPurchaseStore({
    productTaxonomy: {
      laticinios__leite_uht: {
        active: true,
        product_type_key: 'laticinios__leite_uht',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite UHT',
        onde_guardamos_efetivo: 'Despensa',
      },
    },
    globalCatalog: {
      '7891000100103': {
        ean: '7891000100103',
        nome: 'LEITE INTEGRAL NINHO 1L',
        nome_limpo: 'Leite Integral Ninho 1L',
        marca: 'Nestlé',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite UHT',
        product_type_key: 'laticinios__leite_uht',
        comodo: 'Despensa',
        tamanho: '1L',
        unidade_efetiva: 'UN',
        imagem_url: 'https://cdn.example.com/leite-ninho.jpg',
        manual_override: true,
        updatedAt: '2025-11-01T10:00:00.000Z',
        createdAt: '2025-01-01T10:00:00.000Z',
      },
    },
    purchasesByUser: {
      uid_f4_legacy: {
        compra_f4_legacy: {
          estabelecimento: 'Mambo',
          cnpj_emitente: '61.186.888/0001-93',
          itens: [
            {
              descricaoOriginal: 'LEITE UHT INT NINHO 1L',
              ean: '7891000100103',
              cProd: '100103',
              quantidade: 2,
              unidade: 'UN',
              valorTotal: 11.98,
            },
          ],
        },
      },
    },
  });

  let aiCalls = 0;
  const res = await executeIngestPurchase(
    { uid: 'uid_f4_legacy', compraId: 'compra_f4_legacy', source: 'nfce' },
    store,
    {
      enableAiFallback: true,
      curationAiSuggester: async () => {
        aiCalls += 1;
        throw new Error('IA não deveria ser chamada para SKU legado curado no catálogo');
      },
    },
  );

  assert.equal(res.status, 200);
  assert.equal(aiCalls, 0);

  const purchase = await store.getUserPurchase('uid_f4_legacy', 'compra_f4_legacy');
  const items = purchase?.itens as Array<Record<string, unknown>>;
  assert.equal(items[0]?.product_type_key, 'laticinios__leite_uht');
  assert.equal(items[0]?.categoria_macro, 'Frios e laticínios');
  assert.equal(items[0]?.onde_guardamos_efetivo, 'Despensa');

  const catalogDoc = await store.getCatalogProduct('7891000100103');
  assert.ok(catalogDoc);
  assert.equal(catalogDoc.manual_override, true);
  assert.equal(catalogDoc.product_type_key, 'laticinios__leite_uht');
  assert.equal(catalogDoc.category_macro, 'Frios e laticínios');
  assert.equal(catalogDoc.storage_location, 'Despensa');
  assert.equal(catalogDoc.created_at, '2025-01-01T10:00:00.000Z');
  assert.equal(typeof catalogDoc.updated_at, 'string');
  assert.equal('updatedAt' in catalogDoc, false);
  for (const key of Object.keys(catalogDoc)) {
    if (key === 'id') continue;
    assert.ok(
      GLOBAL_CATALOG_CANONICAL_FIELD_SET.has(key),
      `Campo fora do schema canônico gravado em global_products_catalog: ${key}`,
    );
    assert.ok(!LEGACY_DUPLICATE_CATALOG_FIELDS.has(key), `Campo legado duplicado gravado: ${key}`);
  }
});


