import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { InMemoryIngestPurchaseStore } from './ingestPurchase.ts';
import {
  createUserNfceQrRouter,
  type NfceQrProcessResponse,
} from './userNfceQrRoutes.ts';
import { InMemoryZeroTouchQueueStore } from '../services/zeroTouchQueueService.ts';
import type { RecalculateUserSummary } from './recalculateUser.ts';
import {
  extractEmissionDateFromSefazHtml,
  parseSefazTabbedProductsHtml,
  resolveValidatedNfceEmissionDate,
} from '../services/sefazFiscalDetailsService.ts';
import { extractSefazSpDetailedProductsHttp } from '../services/sefazParser.ts';

const VALID_SP_NFCE_KEY = '35260412345678000195650010000123451000123456';
const VALID_SP_NFCE_URL = `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${VALID_SP_NFCE_KEY}|2|1|1|ABCDEF1234567890`;

async function withServer(
  router: express.Router,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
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
    duration_ms: 12,
  };
}

test('POST /api/users/nfce-qr-process exige Firebase ID Token Bearer, isola estritamente pelo uid do token e valida URL/purchaseId', async () => {
  const store = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      uid_victim: {
        compra_qr_victim: {
          id: 'compra_qr_victim',
          estabelecimento: 'Cupom Fiscal (processando...)',
          valorTotal: 0,
          itens: [],
        },
      },
    },
  });

  const router = createUserNfceQrRouter({
    getIngestStore: () => store,
    verifyFirebaseIdToken: async (token) => {
      if (token === 'valid_attacker_token') {
        return { uid: 'uid_attacker', email: 'attacker@example.com' };
      }
      return null;
    },
  });

  await withServer(router, async (baseUrl) => {
    // 1. Sem Bearer => 401
    const noAuth = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purchaseId: 'compra_qr_victim' }),
    });
    assert.equal(noAuth.status, 401);

    // 2. Token inválido => 401
    const badAuth = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer expired_token',
      },
      body: JSON.stringify({ purchaseId: 'compra_qr_victim' }),
    });
    assert.equal(badAuth.status, 401);

    // 3. Body tenta spoofar uid: 'uid_victim', mas rota usa estritamente uid do token ('uid_attacker') => 404
    const spoofRes = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_attacker_token',
      },
      body: JSON.stringify({
        uid: 'uid_victim',
        purchaseId: 'compra_qr_victim',
      }),
    });
    assert.equal(spoofRes.status, 404);

    // 4. URL interna/privada (SSRF) bloqueada com 400
    const ssrfRes = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_attacker_token',
      },
      body: JSON.stringify({
        purchaseId: 'compra_qr_1',
        urlNFCe: 'http://169.254.169.254/latest/meta-data',
      }),
    });
    assert.equal(ssrfRes.status, 400);

    // 5. purchaseId com path traversal bloqueado com 400
    const traversalRes = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_attacker_token',
      },
      body: JSON.stringify({
        purchaseId: '../uid_victim/compras/compra_qr_victim',
      }),
    });
    assert.equal(traversalRes.status, 400);
  });
});

test('POST /api/users/nfce-qr-process é 100% idempotente para nota já processada sem reconsultar SEFAZ nem Infosimples', async () => {
  const store = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      uid_ana: {
        compra_qr_ready: {
          id: 'compra_qr_ready',
          estabelecimento: 'Mambo',
          valorTotal: 154.9,
          valor_total: 154.9,
          chave_acesso: VALID_SP_NFCE_KEY,
          core_ingestion_status: 'completed',
          sefaz_fiscal_source: 'infosimples',
          itens: [
            {
              descricao: 'Azeite Extra Virgem 500ml',
              quantidade: 1,
              valorTotal: 54.9,
              product_type_key: 'oleos_e_azeites__azeite_de_oliva',
            },
            {
              descricao: 'Café Especial Torrado 500g',
              quantidade: 2,
              valorTotal: 100.0,
              product_type_key: 'cafes_e_chas__cafe_em_po',
            },
          ],
        },
      },
    },
  });

  let sefazCalls = 0;
  let infosimplesCalls = 0;
  let recalcCalls = 0;

  const router = createUserNfceQrRouter({
    getIngestStore: () => store,
    verifyFirebaseIdToken: async () => ({ uid: 'uid_ana', email: 'ana@example.com' }),
    ingestOptions: {
      enableAiFallback: false,
      extractSefazHeadless: async () => {
        sefazCalls += 1;
        throw new Error('Não deveria consultar SEFAZ para nota já processada');
      },
      fetchInfosimples: async () => {
        infosimplesCalls += 1;
        throw new Error('Não deveria consultar Infosimples para nota já processada');
      },
    },
    recalculateUser: async ({ uid }) => {
      recalcCalls += 1;
      return buildStubRecalcSummary(uid);
    },
  });

  await withServer(router, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_ana_token',
      },
      body: JSON.stringify({
        purchaseId: 'compra_qr_ready',
        accessKey: VALID_SP_NFCE_KEY,
        urlNFCe: VALID_SP_NFCE_URL,
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as NfceQrProcessResponse;
    assert.deepEqual(body, {
      ok: true,
      status: 'already_processed',
      store_name: 'Mambo',
      total_value: 154.9,
      items_count: 2,
      data: null,
      data_emissao: null,
      dhEmi: null,
      data_emissao_pendente: true,
    });
    assert.equal(sefazCalls, 0);
    assert.equal(infosimplesCalls, 0);
    assert.equal(recalcCalls, 0);
  });
});

test('POST /api/users/nfce-qr-process dispara SEFAZ-SP + fallback Infosimples + ingestão + Zero-Touch e torna a 2ª chamada idempotente', async () => {
  const store = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      uid_carlos: {
        compra_qr_pending: {
          id: 'compra_qr_pending',
          estabelecimento: 'Cupom Fiscal (processando...)',
          valorTotal: 0,
          data_emissao: '2026-04-15T14:00:00.000Z',
          itens: [],
        },
      },
    },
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
  let sefazCalls = 0;
  let infosimplesCalls = 0;
  const recalcUids: string[] = [];

  const router = createUserNfceQrRouter({
    getIngestStore: () => store,
    zeroTouchQueueStore,
    verifyFirebaseIdToken: async (token) =>
      token === 'valid_carlos_token'
        ? { uid: 'uid_carlos', email: 'carlos@example.com' }
        : null,
    ingestOptions: {
      enableAiFallback: false,
      extractSefazHeadless: async () => {
        sefazCalls += 1;
        return {
          ok: false,
          fallbackUsed: true,
          unavailableBrowser: false,
          failureCategory: 'captcha',
          httpStatus: 200,
          reason: 'CAPTCHA exigido na consulta pública gratuita.',
          accessKey: VALID_SP_NFCE_KEY,
          portal: 'sefaz_sp',
          sourceMode: null,
          navigatedToTabs: false,
          emitterCnpj: null,
          emitterName: null,
          items: [],
          allItems: [],
          discardedBagsCount: 0,
          blockedRequestsCount: 0,
          stepsTrace: ['captcha'],
        };
      },
      fetchInfosimples: async (key44) => {
        infosimplesCalls += 1;
        assert.equal(key44, VALID_SP_NFCE_KEY);
        const items = [
          {
            itemIndex: 1,
            cProd: '1001',
            xProd: 'LEITE INTEGRAL UHT 1L',
            cEAN: '7891000100103',
            cEANTrib: '7891000100103',
            gtin: '7891000100103',
            ncm: '04012010',
            cest: null,
            cfop: '5102',
            qCom: 4,
            uCom: 'UN',
            vUnCom: 6.5,
            vProd: 26.0,
            vDesc: 0,
            vNet: 26.0,
            vUnNet: 6.5,
            discardedAsCheckoutBag: false,
          },
          {
            itemIndex: 2,
            cProd: '1002',
            xProd: 'ARROZ TIPO 1 5KG',
            cEAN: '7896006711117',
            cEANTrib: '7896006711117',
            gtin: '7896006711117',
            ncm: '10063021',
            cest: null,
            cfop: '5102',
            qCom: 1,
            uCom: 'UN',
            vUnCom: 16.5,
            vProd: 16.5,
            vDesc: 0,
            vNet: 16.5,
            vUnNet: 16.5,
            discardedAsCheckoutBag: false,
          },
        ];
        return {
          ok: true,
          skippedReason: null,
          code: 200,
          codeMessage: 'A requisição foi processada com sucesso.',
          httpStatus: 200,
          accessKey: key44,
          emitter: {
            razaoSocial: 'SUPERMERCADO MAMBO LTDA',
            nomeFantasia: 'Mambo',
            displayName: 'Mambo',
            cnpj: '12345678000195',
            endereco: 'Av. Paulista, 1000',
            bairro: 'Bela Vista',
            municipio: 'São Paulo',
            uf: 'SP',
            cep: '01310-100',
          },
          receipt: {
            dataEmissao: '2026-04-15T14:00:00.000Z',
            valorTotal: 42.5,
            valorDescontos: 2.5,
            valorProdutos: 45.0,
            numero: '12345',
            serie: '1',
            modelo: '65',
          },
          items,
          allItems: items,
          discardedBagsCount: 0,
          error: null,
        };
      },
    },
    recalculateUser: async ({ uid }) => {
      recalcUids.push(uid);
      return buildStubRecalcSummary(uid);
    },
  });

  await withServer(router, async (baseUrl) => {
    // 1ª chamada: processa via SEFAZ -> fallback Infosimples + ingestão + Zero-Touch
    const res1 = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_carlos_token',
      },
      body: JSON.stringify({
        purchaseId: 'compra_qr_pending',
        accessKey: VALID_SP_NFCE_KEY,
        urlNFCe: VALID_SP_NFCE_URL,
      }),
    });

    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as NfceQrProcessResponse;
    assert.equal(body1.ok, true);
    assert.equal(body1.status, 'processed');
    assert.equal(body1.store_name, 'Mambo');
    assert.equal(body1.total_value, 42.5);
    assert.equal(body1.items_count, 2);

    assert.equal(sefazCalls, 1);
    assert.equal(infosimplesCalls, 1);
    assert.deepEqual(recalcUids, ['uid_carlos']);

    // Verifica que a fila Zero-Touch (pipeline_jobs) recebeu job para uid_carlos
    const queuedJobs = await zeroTouchQueueStore.listJobs(50);
    assert.equal(queuedJobs.length, 1);
    assert.equal(queuedJobs[0]!.uid, 'uid_carlos');
    assert.equal(queuedJobs[0]!.needs_recalculate, true);

    // Verifica persistência atualizada no documento da compra
    const persisted = await store.getUserPurchase('uid_carlos', 'compra_qr_pending');
    assert.ok(persisted);
    assert.equal(persisted.estabelecimento, 'Mambo');
    assert.equal(persisted.valorTotal, 42.5);
    assert.equal(persisted.sefaz_fiscal_source, 'infosimples');

    // 2ª chamada idêntica: retorna already_processed sem reconsultar SEFAZ nem Infosimples
    const res2 = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_carlos_token',
      },
      body: JSON.stringify({
        purchaseId: 'compra_qr_pending',
        accessKey: VALID_SP_NFCE_KEY,
        urlNFCe: VALID_SP_NFCE_URL,
      }),
    });

    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as NfceQrProcessResponse;
    assert.deepEqual(body2, {
      ok: true,
      status: 'already_processed',
      store_name: 'Mambo',
      total_value: 42.5,
      items_count: 2,
      data: '2026-04-15',
      data_emissao: '2026-04-15',
      dhEmi: '2026-04-15T14:00:00Z',
    });
    assert.equal(sefazCalls, 1);
    assert.equal(infosimplesCalls, 1);
    assert.deepEqual(recalcUids, ['uid_carlos']);
  });
});

test('POST /api/users/nfce-qr-process retorna status queued e marca pending_retry quando SEFAZ e Infosimples não retornam itens', async () => {
  const store = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      uid_diego: {
        compra_qr_unavailable: {
          id: 'compra_qr_unavailable',
          estabelecimento: 'Cupom Fiscal (processando...)',
          valorTotal: 0,
          itens: [],
        },
      },
    },
  });

  const zeroTouchQueueStore = new InMemoryZeroTouchQueueStore();

  const router = createUserNfceQrRouter({
    getIngestStore: () => store,
    zeroTouchQueueStore,
    verifyFirebaseIdToken: async () => ({ uid: 'uid_diego' }),
    ingestOptions: {
      enableAiFallback: false,
      extractSefazHeadless: async () => ({
        ok: false,
        fallbackUsed: true,
        unavailableBrowser: false,
        failureCategory: 'timeout',
        httpStatus: 503,
        reason: 'SEFAZ indisponível temporariamente.',
        accessKey: VALID_SP_NFCE_KEY,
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
    const res = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_diego_token',
      },
      body: JSON.stringify({
        purchaseId: 'compra_qr_unavailable',
        accessKey: VALID_SP_NFCE_KEY,
        urlNFCe: `${VALID_SP_NFCE_URL}&vNF=59.90`,
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as NfceQrProcessResponse;
    assert.equal(body.ok, true);
    assert.equal(body.status, 'queued');
    assert.equal(body.items_count, 0);
    assert.equal(body.total_value, 59.9);

    const updated = await store.getUserPurchase('uid_diego', 'compra_qr_unavailable');
    assert.equal(updated?.core_ingestion_status, 'pending_retry');
    const jobs = await zeroTouchQueueStore.listJobs(50);
    assert.ok(jobs.length >= 1);
  });
});

test('Parser SEFAZ-SP extrai data real de emissão em HTML resumido (multiline + Via Consumidor), abas e dhEmi sem confundir Data da Consulta', () => {
  // 1. HTML resumido DANFE SEFAZ-SP com quebra de linha, espaços múltiplos e distrator "Data da Consulta"
  const danfeHtml = `
    <html><body>
      <div class="txtTopo">MERCADO MODELO LTDA</div>
      <div class="text">CNPJ: 26.563.652/0503-03</div>
      <div id="infos">
        <ul>
          <li>
            <strong>Número: </strong>67963
            <strong>Série: </strong>1
            <strong>Emissão:</strong>
              27/11/2026 18:42:10 - Via Consumidor
          </li>
          <li><strong>Data da Consulta:</strong> 30/12/2026 04:50:00</li>
        </ul>
      </div>
    </body></html>
  `;
  const parsedDanfe = extractEmissionDateFromSefazHtml(danfeHtml);
  assert.ok(parsedDanfe);
  assert.equal(parsedDanfe.dataEmissao, '2026-11-27');
  assert.equal(parsedDanfe.dhEmi, '2026-11-27T18:42:10-03:00');

  // 2. HTML em abas SEFAZ-SP com horário noturno (-03:00) — NÃO pode virar 28/11 por conversão UTC
  const tabbedHtml = `
    <html><body>
      <fieldset>
        <legend>Dados da NFC-e</legend>
        <td>
          <label>Data de Emissão</label>
          <span>27/11/2026 22:45:00-03:00</span>
        </td>
        <td>
          <label>Data da Consulta</label>
          <span>30/12/2026 09:00:00-03:00</span>
        </td>
      </fieldset>
      <div id="Prod">
        <table class="toggle box">
          <tr>
            <td class="fixo-prod-serv-numero">1</td>
            <td class="fixo-prod-serv-descricao">AGUA MINERAL SEM GAS 500ML</td>
            <td class="fixo-prod-serv-qtd">2</td>
            <td class="fixo-prod-serv-uc">UN</td>
            <td class="fixo-prod-serv-vb">7,00</td>
          </tr>
        </table>
        <table class="toggable box">
          <tr>
            <td><label>Código do Produto</label><span>1001</span></td>
            <td><label>Código NCM</label><span>22011000</span></td>
            <td><label>Código EAN Comercial</label><span>7894900530001</span></td>
            <td><label>Valor unitário de comercialização</label><span>3,50</span></td>
          </tr>
        </table>
      </div>
    </body></html>
  `;
  const parsedTabbed = parseSefazTabbedProductsHtml(tabbedHtml);
  assert.equal(parsedTabbed.dataEmissao, '2026-11-27');
  assert.equal(parsedTabbed.dhEmi, '2026-11-27T22:45:00-03:00');
  assert.equal(parsedTabbed.items.length, 1);

  // 3. Formato XML / dhEmi ISO
  const xmlLike = `<ide><dhEmi>2026-11-27T23:55:10-03:00</dhEmi></ide>`;
  const parsedXmlDate = extractEmissionDateFromSefazHtml(xmlLike);
  assert.ok(parsedXmlDate);
  assert.equal(parsedXmlDate.dataEmissao, '2026-11-27');
  assert.equal(parsedXmlDate.dhEmi, '2026-11-27T23:55:10-03:00');
});

test('extractSefazSpDetailedProductsHttp preserva dataEmissao/dhEmi da etapa 1 quando a aba de produtos omite cabeçalho', async () => {
  const keyNov2026 = '35261126563652050303650010000679631713930704';
  const qrUrl = `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${keyNov2026}|2|1|1|HASH1234`;

  const step1Html = `
    <html><body>
      <form id="form1" action="ConsultaQRCode.aspx">
        <input type="hidden" name="__VIEWSTATE" value="VS1" />
        <input type="hidden" name="__EVENTVALIDATION" value="EV1" />
        <input type="submit" name="btnVisualizarAbas" value="Visualizar em Abas" />
      </form>
      <div class="txtTopo">MERCADO MODELO SP</div>
      <div class="text">CNPJ: 26.563.652/0503-03</div>
      <div id="infos">
        <strong>Emissão:</strong>
          27/11/2026 18:42:10 - Via Consumidor
      </div>
    </body></html>
  `;

  const step2ProductsOnlyHtml = `
    <html><body>
      <div id="Prod">
        <table class="toggle box">
          <tr>
            <td class="fixo-prod-serv-numero">1</td>
            <td class="fixo-prod-serv-descricao">CAFE TORRADO E MOIDO 500G</td>
            <td class="fixo-prod-serv-qtd">1</td>
            <td class="fixo-prod-serv-uc">UN</td>
            <td class="fixo-prod-serv-vb">19,90</td>
          </tr>
        </table>
        <table class="toggable box">
          <tr>
            <td><label>Código do Produto</label><span>2001</span></td>
            <td><label>Código NCM</label><span>09012100</span></td>
            <td><label>Código EAN Comercial</label><span>7896005800010</span></td>
            <td><label>Valor unitário de comercialização</label><span>19,90</span></td>
          </tr>
        </table>
      </div>
    </body></html>
  `;

  let callIndex = 0;
  const mockFetch = (async () => {
    callIndex += 1;
    const html = callIndex === 1 ? step1Html : step2ProductsOnlyHtml;
    return new Response(html, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }) as unknown as typeof fetch;

  const result = await extractSefazSpDetailedProductsHttp(
    {
      accessKey: keyNov2026,
      qrUrl,
    },
    { fetchFn: mockFetch },
  );

  assert.equal(result.ok, true);
  assert.equal(result.items.length, 1);
  assert.equal(result.dataEmissao, '2026-11-27');
  assert.equal(result.dhEmi, '2026-11-27T18:42:10-03:00');
});

test('Trava AAMM da chave de 44 dígitos bloqueia fallback silencioso para today quando YYYY-MM diverge', () => {
  const keyNov2026 = '35261126563652050303650010000679631713930704';
  const warnings: string[] = [];

  // 1. Extração falhou e app gravou data de hoje (2026-12-30) para nota de AAMM=2611 (2026-11)
  const mismatch = resolveValidatedNfceEmissionDate({
    extractedDataEmissao: null,
    extractedDhEmi: null,
    existingDataEmissao: '2026-12-30',
    existingData: '2026-12-30',
    accessKey: keyNov2026,
    now: new Date('2026-12-30T04:50:00.000Z'),
    logger: { warn: (msg: string) => warnings.push(msg) },
  });
  assert.equal(mismatch.dataEmissao, null);
  assert.equal(mismatch.dhEmi, null);
  assert.equal(mismatch.aammMismatch, true);
  assert.equal(mismatch.expectedYearMonth, '2026-11');
  assert.equal(mismatch.source, 'unresolved_aamm_mismatch');
  assert.ok(warnings.length >= 1);

  // 2. Data real extraída (2026-11-27) bate com AAMM=2611 -> aceita e sobrepõe a data de hoje
  const valid = resolveValidatedNfceEmissionDate({
    extractedDataEmissao: '2026-11-27',
    extractedDhEmi: '2026-11-27T18:42:10-03:00',
    existingDataEmissao: '2026-12-30',
    existingData: '2026-12-30',
    accessKey: keyNov2026,
    now: new Date('2026-12-30T04:50:00.000Z'),
  });
  assert.equal(valid.dataEmissao, '2026-11-27');
  assert.equal(valid.dhEmi, '2026-11-27T18:42:10-03:00');
  assert.equal(valid.aammMismatch, false);
  assert.equal(valid.source, 'extracted');
});

test('POST /api/users/nfce-qr-process sobrepõe data de upload pela data real extraída da SEFAZ-SP e bloqueia fallback para today quando AAMM diverge', async () => {
  const keyNov2026 = '35261126563652050303650010000679631713930704';
  const qrUrlNov2026 = `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${keyNov2026}|2|1|1|HASH9999`;
  const uploadNow = new Date('2026-12-30T04:50:00.000Z');

  // Cenário A: doc criado no dia do upload (2026-12-30), SEFAZ-SP extrai data real (2026-11-27)
  const storeExtracted = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      uid_real_date: {
        compra_nov_2026: {
          id: 'compra_nov_2026',
          estabelecimento: 'Cupom Fiscal (processando...)',
          data: '2026-12-30',
          data_emissao: '2026-12-30',
          uploadedAt: '2026-12-30T04:50:00.000Z',
          createdAt: '2026-12-30T04:50:00.000Z',
          valorTotal: 0,
          itens: [],
        },
      },
    },
  });

  const routerExtracted = createUserNfceQrRouter({
    getIngestStore: () => storeExtracted,
    nowFn: () => uploadNow,
    verifyFirebaseIdToken: async () => ({ uid: 'uid_real_date' }),
    recalculateUser: async ({ uid }) => buildStubRecalcSummary(uid),
    ingestOptions: {
      enableAiFallback: false,
      extractSefazHeadless: async () => ({
        ok: true,
        fallbackUsed: false,
        unavailableBrowser: false,
        failureCategory: 'none',
        httpStatus: 200,
        reason: null,
        accessKey: keyNov2026,
        portal: 'sefaz_sp',
        sourceMode: 'tabbed_html',
        navigatedToTabs: true,
        emitterCnpj: '26563652050303',
        emitterName: 'MERCADO BAIRRO CENTRAL',
        dataEmissao: '2026-11-27',
        dhEmi: '2026-11-27T18:42:10-03:00',
        items: [
          {
            itemIndex: 1,
            cProd: '101',
            xProd: 'AGUA COM GAS 500ML',
            cEAN: '7894900530001',
            cEANTrib: '7894900530001',
            gtin: '7894900530001',
            ncm: '22011000',
            cest: null,
            cfop: '5102',
            qCom: 2,
            uCom: 'UN',
            vUnCom: 4.5,
            vProd: 9.0,
            vDesc: 0,
            vNet: 9.0,
            vUnNet: 4.5,
            discardedAsCheckoutBag: false,
          },
        ],
        allItems: [],
        discardedBagsCount: 0,
        blockedRequestsCount: 0,
        stepsTrace: ['http_tabbed_html'],
      }),
    },
  });

  await withServer(routerExtracted, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token_real_date',
      },
      body: JSON.stringify({
        purchaseId: 'compra_nov_2026',
        accessKey: keyNov2026,
        urlNFCe: qrUrlNov2026,
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as NfceQrProcessResponse;
    assert.equal(body.status, 'processed');
    assert.equal(body.data, '2026-11-27');
    assert.equal(body.data_emissao, '2026-11-27');
    assert.equal(body.dhEmi, '2026-11-27T18:42:10-03:00');
    assert.equal(body.data_emissao_pendente, undefined);

    const persisted = await storeExtracted.getUserPurchase('uid_real_date', 'compra_nov_2026');
    assert.ok(persisted);
    assert.equal(persisted.data, '2026-11-27');
    assert.equal(persisted.data_emissao, '2026-11-27');
    assert.equal(persisted.dhEmi, '2026-11-27T18:42:10-03:00');
    assert.equal(persisted.data_emissao_pendente, false);
    // uploadedAt e createdAt permanecem separados e intactos
    assert.equal(persisted.uploadedAt, '2026-12-30T04:50:00.000Z');
    assert.equal(persisted.createdAt, '2026-12-30T04:50:00.000Z');
  });

  // Cenário B: HTML da SEFAZ falha em extrair data de emissão em upload de 2026-12-30 para chave AAMM=2611
  const storeMissingDate = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      uid_aamm_guard: {
        compra_nov_missing_date: {
          id: 'compra_nov_missing_date',
          estabelecimento: 'Cupom Fiscal (processando...)',
          data: '2026-12-30',
          data_emissao: '2026-12-30',
          uploadedAt: '2026-12-30T04:50:00.000Z',
          valorTotal: 0,
          itens: [],
        },
      },
    },
  });

  const routerMissingDate = createUserNfceQrRouter({
    getIngestStore: () => storeMissingDate,
    nowFn: () => uploadNow,
    verifyFirebaseIdToken: async () => ({ uid: 'uid_aamm_guard' }),
    recalculateUser: async ({ uid }) => buildStubRecalcSummary(uid),
    ingestOptions: {
      enableAiFallback: false,
      extractSefazHeadless: async () => ({
        ok: true,
        fallbackUsed: false,
        unavailableBrowser: false,
        failureCategory: 'none',
        httpStatus: 200,
        reason: null,
        accessKey: keyNov2026,
        portal: 'sefaz_sp',
        sourceMode: 'tabbed_html',
        navigatedToTabs: true,
        emitterCnpj: '26563652050303',
        emitterName: 'MERCADO BAIRRO CENTRAL',
        dataEmissao: null,
        dhEmi: null,
        items: [
          {
            itemIndex: 1,
            cProd: '101',
            xProd: 'AGUA COM GAS 500ML',
            cEAN: '7894900530001',
            cEANTrib: '7894900530001',
            gtin: '7894900530001',
            ncm: '22011000',
            cest: null,
            cfop: '5102',
            qCom: 1,
            uCom: 'UN',
            vUnCom: 4.5,
            vProd: 4.5,
            vDesc: 0,
            vNet: 4.5,
            vUnNet: 4.5,
            discardedAsCheckoutBag: false,
          },
        ],
        allItems: [],
        discardedBagsCount: 0,
        blockedRequestsCount: 0,
        stepsTrace: ['http_tabbed_html'],
      }),
    },
  });

  await withServer(routerMissingDate, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/users/nfce-qr-process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token_aamm_guard',
      },
      body: JSON.stringify({
        purchaseId: 'compra_nov_missing_date',
        accessKey: keyNov2026,
        urlNFCe: qrUrlNov2026,
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as NfceQrProcessResponse;
    assert.equal(body.status, 'processed');
    assert.equal(body.data, null);
    assert.equal(body.data_emissao, null);
    assert.equal(body.dhEmi, null);
    assert.equal(body.data_emissao_pendente, true);

    const persisted = await storeMissingDate.getUserPurchase(
      'uid_aamm_guard',
      'compra_nov_missing_date',
    );
    assert.ok(persisted);
    assert.equal(persisted.data, null);
    assert.equal(persisted.data_emissao, null);
    assert.equal(persisted.dhEmi, null);
    assert.equal(persisted.data_emissao_pendente, true);
    assert.equal(persisted.data_emissao_expected_ym, '2026-11');
    assert.equal(persisted.uploadedAt, '2026-12-30T04:50:00.000Z');
  });
});
