import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import {
  assessPurchaseIncompletenessForInfosimples,
  fetchSefazSpNfceViaInfosimples,
  INFOSIMPLES_SEFAZ_SP_NFCE_URL,
  normalizeSefazSpNfceAccessKey44,
  parseInfosimplesSefazSpNfcePayload,
  type SefazFetchLike,
} from './sefazFiscalDetailsService.ts';
import {
  executeIngestPurchase,
  InMemoryIngestPurchaseStore,
} from '../functions/ingestPurchase.ts';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import {
  drainZeroTouchQueue,
  InMemoryZeroTouchQueueStore,
} from './zeroTouchQueueService.ts';
import type { SemanticFallbackStore } from './catalogSemanticFallbackService.ts';

const VALID_SP_NFCE_KEY = '35260411222333000181650010000012341000000019';
const VALID_SP_NFE_MODEL55_KEY = '35260411222333000181550010000012341000000019';
const VALID_RJ_NFCE_KEY = '33260411222333000181650010000012341000000019';

// GTIN-13 sintéticos matematicamente válidos (dígito verificador GS1-13 válido)
const SYNTHETIC_GTIN_A = '7890000000017';
const SYNTHETIC_GTIN_B = '7890000000024';
const SYNTHETIC_SCALE_CODE = '2001234005009';

function buildRealisticInfosimplesPayload(): Record<string, unknown> {
  return {
    code: 200,
    code_message: 'A requisição foi processada com sucesso.',
    data: [
      {
        emitente: {
          nome_fantasia: 'VAREJO EXEMPLO PAULISTA',
          nome: 'COMERCIO VAREJISTA EXEMPLO LTDA',
          normalizado_cnpj: '11222333000181',
          cnpj: '11.222.333/0001-81',
          endereco: 'AVENIDA EXEMPLO CENTRAL, 500',
          bairro: 'CENTRO',
          municipio: 'SAO PAULO',
          uf: 'SP',
          cep: '01001-000',
        },
        nfe: {
          data_emissao: '10/04/2026 14:22:10-03:00',
          numero: '1234',
          serie: '1',
          modelo: '65',
        },
        totais: {
          normalizado_valor_total: 42.5,
          normalizado_valor_nfe: 42.5,
          normalizado_valor_produtos: 46.0,
          normalizado_valor_descontos: 3.5,
        },
        produtos: [
          {
            num: 1,
            codigo: 'COD-001',
            descricao: 'PRODUTO INDUSTRIALIZADO ALFA 250G',
            ean_comercial: SYNTHETIC_GTIN_A,
            ean_tributavel: 'SEM GTIN',
            ncm: '1905.31.00',
            cest: '17.053.00',
            cfop: '5102',
            qtd: '2,000',
            unidade_comercial: 'UN',
            valor_unitario_comercial: '12,00',
            normalizado_valor: 24.0,
            valor_desconto: '3,50',
          },
          {
            num: 2,
            codigo: 'COD-002',
            descricao: 'PRODUTO INDUSTRIALIZADO BETA 500ML',
            ean_comercial: 'SEM GTIN',
            ean_tributavel: SYNTHETIC_GTIN_B,
            ncm: '22021000',
            cest: '0300700',
            cfop: '5405',
            quantidade_comercial: '1,000',
            unidade_comercial: 'UN',
            valor_unitario_comercial: '15,00',
            normalizado_valor: 15.0,
            valor_desconto: '0,00',
          },
          {
            num: 3,
            codigo: 'PLU-900',
            descricao: 'ITEM GRANEL FRESCO KG',
            ean_comercial: SYNTHETIC_SCALE_CODE,
            ean_tributavel: 'SEM GTIN',
            ncm: '08051000',
            qtd: '0,500',
            unidade_comercial: 'KG',
            valor_unitario_comercial: '14,00',
            normalizado_valor: 7.0,
            valor_desconto: '0,00',
          },
          {
            num: 4,
            codigo: 'SAC-01',
            descricao: 'SACOLA PLASTICA BIODEGRADAVEL',
            ean_comercial: 'SEM GTIN',
            ncm: '39232190',
            qtd: '1',
            unidade_comercial: 'UN',
            normalizado_valor: 0.15,
            valor_desconto: '0,00',
          },
        ],
      },
    ],
  };
}

class InMemoryAdminAdapterForInfosimples implements AdminOperationsAdapter {
  readonly collections = new Map<string, Map<string, Record<string, unknown>>>();

  setDoc(collectionPath: string, docId: string, data: Record<string, unknown>): void {
    let col = this.collections.get(collectionPath);
    if (!col) {
      col = new Map();
      this.collections.set(collectionPath, col);
    }
    col.set(docId, { ...structuredClone(data), id: docId });
  }

  getDoc(collectionPath: string, docId: string): Record<string, unknown> | undefined {
    return this.collections.get(collectionPath)?.get(docId);
  }

  async listCollectionDocs(
    collectionPath: string,
    limit: number,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    const col = this.collections.get(collectionPath);
    if (!col) return [];
    return Array.from(col.entries())
      .slice(0, limit)
      .map(([id, data]) => ({ ...structuredClone(data), id }));
  }

  async getCollectionDoc(
    collectionPath: string,
    docId: string,
  ): Promise<(Record<string, unknown> & { id: string }) | null> {
    const existing = this.collections.get(collectionPath)?.get(docId);
    return existing ? { ...structuredClone(existing), id: docId } : null;
  }

  async mergeDocumentInTransaction(
    collectionPath: string,
    docId: string,
    updater: (existing: Record<string, unknown> | null) => Record<string, unknown>,
  ): Promise<Record<string, unknown> & { id: string }> {
    let col = this.collections.get(collectionPath);
    if (!col) {
      col = new Map();
      this.collections.set(collectionPath, col);
    }
    const existing = col.get(docId) ?? null;
    const patch = updater(existing ? structuredClone(existing) : null);
    const merged = { ...(existing ?? {}), ...structuredClone(patch), id: docId };
    col.set(docId, merged);
    return structuredClone(merged);
  }
}

// =============================================================================
// 1. PARSER E CLIENTE HTTP INFOSIMPLES (SEFAZ / SP / NFC-e)
// =============================================================================

test('normalizeSefazSpNfceAccessKey44 valida estritamente UF 35 + modelo 65 e remove sufixos de QR Code', () => {
  assert.equal(normalizeSefazSpNfceAccessKey44(VALID_SP_NFCE_KEY), VALID_SP_NFCE_KEY);
  assert.equal(
    normalizeSefazSpNfceAccessKey44(`${VALID_SP_NFCE_KEY}|3|1`),
    VALID_SP_NFCE_KEY,
  );
  assert.equal(
    normalizeSefazSpNfceAccessKey44(
      `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${VALID_SP_NFCE_KEY}|2|1|1`,
    ),
    VALID_SP_NFCE_KEY,
  );
  assert.equal(normalizeSefazSpNfceAccessKey44(VALID_SP_NFE_MODEL55_KEY), null);
  assert.equal(normalizeSefazSpNfceAccessKey44(VALID_RJ_NFCE_KEY), null);
  assert.equal(normalizeSefazSpNfceAccessKey44('chave-invalida'), null);
});

test('parseInfosimplesSefazSpNfcePayload extrai emitente, totais, EAN comercial/tributável, descontos e descarta sacolas', () => {
  const parsed = parseInfosimplesSefazSpNfcePayload(
    buildRealisticInfosimplesPayload(),
    VALID_SP_NFCE_KEY,
  );

  assert.equal(parsed.ok, true);
  assert.equal(parsed.code, 200);
  assert.equal(parsed.accessKey, VALID_SP_NFCE_KEY);
  assert.equal(parsed.emitter?.nomeFantasia, 'VAREJO EXEMPLO PAULISTA');
  assert.equal(parsed.emitter?.razaoSocial, 'COMERCIO VAREJISTA EXEMPLO LTDA');
  assert.equal(parsed.emitter?.displayName, 'VAREJO EXEMPLO PAULISTA');
  assert.equal(parsed.emitter?.cnpj, '11222333000181');
  assert.equal(parsed.emitter?.municipio, 'SAO PAULO');
  assert.equal(parsed.emitter?.uf, 'SP');

  assert.equal(parsed.receipt?.valorTotal, 42.5);
  assert.equal(parsed.receipt?.valorDescontos, 3.5);
  assert.ok(parsed.receipt?.dataEmissao?.startsWith('2026-04-10'));

  assert.equal(parsed.discardedBagsCount, 1);
  assert.equal(parsed.items.length, 3);

  // Item 1: EAN comercial válido + desconto líquido
  const item1 = parsed.items[0]!;
  assert.equal(item1.gtin, SYNTHETIC_GTIN_A);
  assert.equal(item1.ncm, '19053100');
  assert.equal(item1.cest, '1705300');
  assert.equal(item1.cProd, 'COD-001');
  assert.equal(item1.vProd, 24);
  assert.equal(item1.vDesc, 3.5);
  assert.equal(item1.vNet, 20.5);
  assert.equal(item1.vUnNet, 10.25);

  // Item 2: fallback para ean_tributavel quando ean_comercial === 'SEM GTIN'
  const item2 = parsed.items[1]!;
  assert.equal(item2.gtin, SYNTHETIC_GTIN_B);
  assert.equal(item2.ncm, '22021000');

  // Item 3: código de balança iniciado em 2 rejeitado como GTIN comercial
  const item3 = parsed.items[2]!;
  assert.equal(item3.gtin, null);
  assert.equal(item3.uCom, 'KG');
});

test('fetchSefazSpNfceViaInfosimples lê estritamente env, envia POST sem token na URL e trata erros sem vazar segredo', async () => {
  // Sem token -> skippedReason: 'missing_token' sem chamar fetch
  let fetchCalled = false;
  const skipped = await fetchSefazSpNfceViaInfosimples(VALID_SP_NFCE_KEY, {
    envSource: {},
    fetchFn: async () => {
      fetchCalled = true;
      throw new Error('não deveria ser chamado');
    },
  });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.skippedReason, 'missing_token');
  assert.equal(fetchCalled, false);

  // Com token -> POST application/x-www-form-urlencoded (token apenas no body, chave sem |3|1, timeout=600)
  const fakeTestToken = 'test_only_ephemeral_secret_value';
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedBody = '';
  const mockFetchOk: SefazFetchLike = async (input, init) => {
    capturedUrl = String(input);
    capturedMethod = init?.method ?? '';
    capturedBody = String(init?.body ?? '');
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(buildRealisticInfosimplesPayload()),
    };
  };

  const okRes = await fetchSefazSpNfceViaInfosimples(`${VALID_SP_NFCE_KEY}|3|1`, {
    envSource: { INFOSIMPLES_TOKEN: fakeTestToken },
    fetchFn: mockFetchOk,
  });
  assert.equal(okRes.ok, true);
  assert.equal(capturedUrl, INFOSIMPLES_SEFAZ_SP_NFCE_URL);
  assert.equal(capturedMethod, 'POST');
  assert.ok(!capturedUrl.includes(fakeTestToken));
  const sentParams = new URLSearchParams(capturedBody);
  assert.equal(sentParams.get('token'), fakeTestToken);
  assert.equal(sentParams.get('nfce'), VALID_SP_NFCE_KEY);
  assert.equal(sentParams.get('timeout'), '600');

  // Erro da API ou rede contendo o token -> retorna ok:false e redige o token
  const mockFetchFail: SefazFetchLike = async () => {
    throw new Error(`Falha de rede para token=${fakeTestToken}`);
  };
  const errRes = await fetchSefazSpNfceViaInfosimples(VALID_SP_NFCE_KEY, {
    envSource: { INFOSIMPLES_TOKEN: fakeTestToken },
    fetchFn: mockFetchFail,
  });
  assert.equal(errRes.ok, false);
  assert.ok(errRes.error && !errRes.error.includes(fakeTestToken));
  assert.ok(errRes.error?.includes('[REDACTED]'));
});

// =============================================================================
// 2. FALLBACK ECONÔMICO NO PASSO 0 DE ingestPurchase.ts
// =============================================================================

test('ingestPurchase Passo 0 NÃO aciona Infosimples quando extração gratuita SEFAZ-SP retorna emitente real + cEANs completos', async () => {
  const store = new InMemoryIngestPurchaseStore();
  let infosimplesCalls = 0;

  const result = await executeIngestPurchase(
    {
      uid: 'uid_econ_skip',
      compraId: 'compra_sp_completa',
      source: 'mobile_import',
      chave_acesso: VALID_SP_NFCE_KEY,
      purchase: {
        chave_acesso: VALID_SP_NFCE_KEY,
        estabelecimento: 'Estabelecimento',
        data: '2026-04-10',
        itens: [
          {
            descricao: 'PRODUTO INDUSTRIALIZADO ALFA 250G',
            quantidade: 1,
            unidade: 'UN',
            valorUnitario: 12.0,
            valorTotal: 12.0,
          },
        ],
      },
    },
    store,
    {
      enableAiFallback: false,
      extractSefazHeadless: async () => ({
        ok: true,
        fallbackUsed: false,
        unavailableBrowser: false,
        failureCategory: 'none',
        httpStatus: 200,
        reason: null,
        accessKey: VALID_SP_NFCE_KEY,
        portal: 'sefaz_sp',
        sourceMode: 'tabbed_html',
        navigatedToTabs: true,
        emitterCnpj: '11222333000181',
        emitterName: 'VAREJO EXEMPLO PAULISTA',
        items: parseInfosimplesSefazSpNfcePayload(
          buildRealisticInfosimplesPayload(),
          VALID_SP_NFCE_KEY,
        ).items.slice(0, 1),
        allItems: parseInfosimplesSefazSpNfcePayload(
          buildRealisticInfosimplesPayload(),
          VALID_SP_NFCE_KEY,
        ).items.slice(0, 1),
        discardedBagsCount: 0,
        blockedRequestsCount: 0,
        stepsTrace: ['tabbed_html_ok'],
      }),
      fetchInfosimples: async () => {
        infosimplesCalls += 1;
        return parseInfosimplesSefazSpNfcePayload(
          buildRealisticInfosimplesPayload(),
          VALID_SP_NFCE_KEY,
        );
      },
    },
  );

  assert.equal(result.status, 200);
  assert.equal(infosimplesCalls, 0);
  if (result.status === 200) {
    assert.equal(result.body.sefazHeadless?.infosimplesFallback, undefined);
  }
});

test('ingestPurchase Passo 0 aciona fallback Infosimples quando SEFAZ-SP gratuita falha ou deixa Estabelecimento/sem cEAN', async () => {
  const store = new InMemoryIngestPurchaseStore();
  let infosimplesCalls = 0;

  const result = await executeIngestPurchase(
    {
      uid: 'uid_econ_fallback',
      compraId: 'compra_sp_incompleta',
      source: 'mobile_import',
      chave_acesso: `${VALID_SP_NFCE_KEY}|3|1`,
      purchase: {
        chave_acesso: `${VALID_SP_NFCE_KEY}|3|1`,
        estabelecimento: 'Estabelecimento',
        data: '2026-04-10',
        itens: [
          {
            descricao: 'PRODUTO INDUSTRIALIZADO ALFA 250G',
            codigo: 'COD-001',
            quantidade: 2,
            unidade: 'UN',
            valorUnitario: 12.0,
            valorTotal: 24.0,
          },
        ],
      },
    },
    store,
    {
      enableAiFallback: false,
      extractSefazHeadless: async () => ({
        ok: false,
        fallbackUsed: true,
        unavailableBrowser: false,
        failureCategory: 'captcha',
        httpStatus: 200,
        reason: 'CAPTCHA detectado no portal SEFAZ-SP.',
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
        stepsTrace: ['captcha_detected'],
      }),
      fetchInfosimples: async (key) => {
        infosimplesCalls += 1;
        assert.equal(key, VALID_SP_NFCE_KEY);
        return parseInfosimplesSefazSpNfcePayload(buildRealisticInfosimplesPayload(), key);
      },
    },
  );

  assert.equal(result.status, 200);
  assert.equal(infosimplesCalls, 1);
  if (result.status === 200) {
    assert.equal(result.body.sefazHeadless?.infosimplesFallback?.attempted, true);
    assert.equal(result.body.sefazHeadless?.infosimplesFallback?.succeeded, true);
    assert.equal(result.body.sefazHeadless?.infosimplesFallback?.emitterUpdated, true);
  }

  const savedPurchase = store.purchasesByUser.get('uid_econ_fallback')?.get('compra_sp_incompleta');
  assert.ok(savedPurchase);
  assert.equal(savedPurchase.estabelecimento, 'VAREJO EXEMPLO PAULISTA');
  assert.equal(savedPurchase.nome_fantasia, 'VAREJO EXEMPLO PAULISTA');
  assert.equal(savedPurchase.cnpj_emissor, '11222333000181');
  assert.equal(savedPurchase.sefaz_fiscal_source, 'infosimples');

  const savedItems = savedPurchase.itens as Array<Record<string, unknown>>;
  assert.equal(savedItems[0]?.gtin, SYNTHETIC_GTIN_A);
  assert.equal(savedItems[0]?.gtin_source, 'sefaz');
  assert.equal(savedItems[0]?.ncm, '19053100');
  assert.equal(savedItems[0]?.vDesc, 3.5);
  assert.equal(savedItems[0]?.preco_liquido, 20.5);

  const catalogDoc = store.globalCatalog.get(SYNTHETIC_GTIN_A);
  assert.ok(catalogDoc, 'Item enriquecido via Infosimples deve ser indexado pelo GTIN oficial');
  assert.equal(catalogDoc.gtin_source, 'sefaz');
  assert.equal(catalogDoc.ncm, '19053100');
});

// =============================================================================
// 3. REPROCESSAMENTO ADMINISTRATIVO POST /api/admin/purchases/reprocess-sefaz-nfce
// =============================================================================

test('POST /api/admin/purchases/reprocess-sefaz-nfce reprocessa apenas notas SP incompletas, protege manual_override/gpc e enfileira Zero-Touch', async () => {
  const adapter = new InMemoryAdminAdapterForInfosimples();
  const queueStore = new InMemoryZeroTouchQueueStore();
  const uid = 'uid_reprocess_sp';

  // Nota 1: NFC-e SP incompleta (Estabelecimento + sem EAN + sem NCM) ligada a `sku_legado_alfa`
  adapter.setDoc(`users/${uid}/compras`, 'compra_incompleta_01', {
    chave_acesso: `${VALID_SP_NFCE_KEY}|3|1`,
    estabelecimento: 'Estabelecimento',
    data: '2026-04-10',
    itens: [
      {
        descricao: 'PRODUTO INDUSTRIALIZADO ALFA 250G',
        codigo: 'COD-001',
        quantidade: 2,
        unidade: 'UN',
        valorUnitario: 12.0,
        valorTotal: 24.0,
        catalog_product_id: 'sku_legado_alfa',
      },
    ],
  });

  // Nota 2: NFC-e SP já completa (deve ser pulada quando only_incomplete: true)
  const completeKey = '35260411222333000181650010000099991000000019';
  adapter.setDoc(`users/${uid}/compras`, 'compra_completa_02', {
    chave_acesso: completeKey,
    estabelecimento: 'MERCADO COMPLETO EXEMPLO',
    data: '2026-04-09',
    itens: [
      {
        descricao: 'PRODUTO INDUSTRIALIZADO BETA 500ML',
        ean: SYNTHETIC_GTIN_B,
        gtin: SYNTHETIC_GTIN_B,
        ncm: '22021000',
        quantidade: 1,
        unidade: 'UN',
      },
    ],
  });

  // Nota 3: NF-e modelo 55 (não é NFC-e SP modelo 65 -> ignorada)
  adapter.setDoc(`users/${uid}/compras`, 'compra_nfe55_03', {
    chave_acesso: VALID_SP_NFE_MODEL55_KEY,
    estabelecimento: 'Estabelecimento',
    itens: [{ descricao: 'ITEM MODELO 55', quantidade: 1, unidade: 'UN' }],
  });

  // Documento antigo sem EAN no catálogo global (com gpc isolado e taxonomia prévia)
  adapter.setDoc('global_products_catalog', 'sku_legado_alfa', {
    descricao: 'PRODUTO INDUSTRIALIZADO ALFA 250G',
    descricao_original: 'PRODUTO INDUSTRIALIZADO ALFA 250G',
    compact_description_key: 'PRODUTOINDUSTRIALIZADOALFA250G',
    categoria_macro: 'Mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Biscoito',
    product_type_key: 'biscoitos_e_snacks__biscoito',
    onde_guardamos_efetivo: 'Despensa/Armário',
    clean_display_name: 'Produto Alfa 250g',
    gpc: '10000161',
    manual_override: false,
  });

  // Verificação rápida do detector de incompletude
  const completenessCheck = assessPurchaseIncompletenessForInfosimples(
    adapter.getDoc(`users/${uid}/compras`, 'compra_completa_02')!,
  );
  assert.equal(completenessCheck.isIncompleteForReprocess, false);

  const fetchedKeys: string[] = [];
  const adminToken = 'test_admin_bearer_token_infosimples';
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminOperationsRouter({
      adapter,
      apiToken: adminToken,
      zeroTouchQueueStore: queueStore,
      fetchInfosimples: async (accessKey) => {
        fetchedKeys.push(accessKey);
        return parseInfosimplesSefazSpNfcePayload(buildRealisticInfosimplesPayload(), accessKey);
      },
    }),
  );

  const server = app.listen(0);
  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Sem Bearer -> 401
    const unauthRes = await fetch(`${baseUrl}/api/admin/purchases/reprocess-sefaz-nfce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid }),
    });
    assert.equal(unauthRes.status, 401);

    // Autenticado -> reprocessa apenas compra_incompleta_01
    const res = await fetch(`${baseUrl}/api/admin/purchases/reprocess-sefaz-nfce`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ uid, only_incomplete: true, limit: 10 }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;

    assert.equal(body.ok, true);
    assert.equal(body.purchases_scanned, 3);
    assert.equal(body.eligible_found, 1);
    assert.equal(body.receipts_succeeded, 1);
    assert.equal(body.skipped_complete, 1);
    assert.equal(body.skipped_non_sp_nfce, 1);
    assert.equal(body.emitters_updated, 1);
    assert.equal(body.gtins_discovered, 1);
    assert.deepEqual(fetchedKeys, [VALID_SP_NFCE_KEY]);
    assert.ok(typeof body.zero_touch_job_id === 'string' && body.zero_touch_job_id.length > 0);

    // Confirma atualização na compra salva
    const updatedPurchase = adapter.getDoc(`users/${uid}/compras`, 'compra_incompleta_01')!;
    assert.equal(updatedPurchase.estabelecimento, 'VAREJO EXEMPLO PAULISTA');
    assert.equal(updatedPurchase.cnpj_emissor, '11222333000181');
    assert.equal(updatedPurchase.sefaz_fiscal_source, 'infosimples');
    assert.equal(updatedPurchase.core_ingestion_signature, null);
    const updatedItems = updatedPurchase.itens as Array<Record<string, unknown>>;
    assert.equal(updatedItems[0]?.gtin, SYNTHETIC_GTIN_A);
    assert.equal(updatedItems[0]?.gtin_source, 'sefaz');
    assert.equal(updatedItems[0]?.ncm, '19053100');

    // Confirma que `sku_legado_alfa` preservou gpc e recebeu GTIN + `<gtin>` herdou taxonomia/clean_display_name
    const legacyDoc = adapter.getDoc('global_products_catalog', 'sku_legado_alfa')!;
    assert.equal(legacyDoc.gtin, SYNTHETIC_GTIN_A);
    assert.equal(legacyDoc.gpc, '10000161');

    const canonicalDoc = adapter.getDoc('global_products_catalog', SYNTHETIC_GTIN_A)!;
    assert.equal(canonicalDoc.gtin, SYNTHETIC_GTIN_A);
    assert.equal(canonicalDoc.gtin_source, 'sefaz');
    assert.equal(canonicalDoc.clean_display_name, 'Produto Alfa 250g');
    assert.equal(canonicalDoc.product_type_key, 'biscoitos_e_snacks__biscoito');

    // Confirma job Zero-Touch na fila durável encadeando dedup (`sku_legado_alfa` -> `<gtin>`) + propagação + recálculo
    const queuedJobs = await queueStore.listJobs(10);
    assert.equal(queuedJobs.length, 1);
    assert.equal(queuedJobs[0]?.uid, uid);
    assert.ok(queuedJobs[0]?.dirty_catalog_ids.includes('sku_legado_alfa'));
    assert.ok(queuedJobs[0]?.dirty_catalog_ids.includes(SYNTHETIC_GTIN_A));
    assert.equal(queuedJobs[0]?.needs_deduplication, true);
    assert.equal(queuedJobs[0]?.needs_propagation, true);
    assert.equal(queuedJobs[0]?.needs_recalculate, true);

    // Simula drain do job Zero-Touch verificando a cadeia completa
    const stagesExecuted: string[] = [];
    const drainRes = await drainZeroTouchQueue(
      { limit: 5, force: true },
      {
        queueStore,
        enrichCommercialBatch: async () => {
          stagesExecuted.push('enrich');
          return {
            ok: true,
            total_scanned: 1,
            total_eligible: 1,
            total_processed: 1,
            eans_recovered: 0,
            enriched_commercial: 1,
            open_food_facts_enriched: 0,
            store_catalog_enriched: 1,
            weighable_skipped: 0,
            manual_preserved: 0,
            already_complete_skipped: 0,
            no_match_count: 0,
            remaining_eligible: 0,
            outcomes: [],
          };
        },
        deduplicateTargeted: async (params) => {
          stagesExecuted.push('deduplicate');
          assert.ok(params.targetCatalogIds?.includes('sku_legado_alfa'));
          assert.ok(params.targetCatalogIds?.includes(SYNTHETIC_GTIN_A));
          return {
            ok: true,
            dryRun: false,
            totalScanned: 2,
            duplicateGroupsCount: 1,
            mergedCount: 1,
            updatedDeparaRefs: 0,
            updatedShoppingListRefs: 0,
            updatedUserExpandedRefs: 1,
            affectedUids: [uid],
            winnerIds: [SYNTHETIC_GTIN_A],
            absorbedToWinner: { sku_legado_alfa: SYNTHETIC_GTIN_A },
            groups: [],
          };
        },
        propagateToUsers: async (params) => {
          stagesExecuted.push('propagate');
          assert.deepEqual(params.uids, [uid]);
          return {
            executed: true,
            skipped_dry_run: false,
            mode: 'targeted',
            catalog_ids_requested: 1,
            catalog_docs_loaded: 1,
            valid_catalog_docs: 1,
            users_scanned: 1,
            users_synced: 1,
            expanded_items_scanned: 1,
            expanded_items_updated: 1,
            user_overrides_preserved: 0,
            cycles_recalculated: 0,
            batches_committed: 1,
            operations_committed: 1,
            affected_product_type_keys: ['biscoitos_e_snacks__biscoito'],
            users: [],
            warnings: [],
            duration_ms: 4,
          };
        },
        recalculateUser: async (params) => {
          stagesExecuted.push('recalculate');
          assert.equal(params.uid, uid);
          return {
            ok: true,
            uid,
            purchases_scanned: 2,
            expanded_items_rebuilt: 2,
            expanded_items_removed: 0,
            product_groups_recalculated: 2,
            stale_metrics_removed: 0,
            user_preferences_preserved: 0,
            batches_committed: 1,
            duration_ms: 6,
          };
        },
      },
    );

    assert.equal(drainRes.completed_count, 1);
    assert.deepEqual(stagesExecuted, ['enrich', 'deduplicate', 'propagate', 'recalculate']);
  } finally {
    server.close();
  }
});

// =============================================================================
// 4. PRESERVAÇÃO DE METADADOS DE ORIGEM, DRENO IMEDIATO, FALLBACK SEMÂNTICO E NOME AMIGÁVEL
// =============================================================================

test('resolveFriendlyEmitterName prioriza nome_fantasia amigável sobre razão social extensa e evita códigos de filial puros', async () => {
  const { resolveFriendlyEmitterName, isLegalCorporateRazaoSocial, isBranchOnlyStoreFantasia } =
    await import('../engines/ingestion.ts');

  assert.equal(
    isLegalCorporateRazaoSocial('REDE INTEGRADA DE LOJAS DE CONVENIENCIA E PROXIMIDADE S.A'),
    true,
  );
  assert.equal(isLegalCorporateRazaoSocial('COMERCIO VAREJISTA EXEMPLO LTDA'), true);
  assert.equal(isLegalCorporateRazaoSocial('MERCADO BAIRRO CENTRAL'), false);
  assert.equal(isBranchOnlyStoreFantasia('SP CH ST ANTONIO 3'), true);
  assert.equal(isBranchOnlyStoreFantasia('FILIAL 04'), true);
  assert.equal(isBranchOnlyStoreFantasia('VAREJO EXEMPLO PAULISTA'), false);

  // Razão social extensa + nome_fantasia com prefixo numérico de franquia -> limpa prefixo e substitui
  const res1 = resolveFriendlyEmitterName({
    currentName: 'REDE INTEGRADA DE LOJAS DE CONVENIENCIA E PROXIMIDADE S.A',
    nomeFantasia: '1109498 LOJA CONVENIENCIA CENTRO',
    razaoSocial: 'REDE INTEGRADA DE LOJAS DE CONVENIENCIA E PROXIMIDADE S.A',
  });
  assert.equal(res1.shouldReplaceCurrent, true);
  assert.equal(res1.displayName, 'LOJA CONVENIENCIA CENTRO');

  // Razão social curta com sufixo S.A + nome_fantasia apenas código UF/filial -> remove sufixo S.A
  const res2 = resolveFriendlyEmitterName({
    currentName: 'REDE FARMACEUTICA EXEMPLO S.A',
    nomeFantasia: 'SP CH ST ANTONIO 3',
    razaoSocial: 'REDE FARMACEUTICA EXEMPLO S.A',
  });
  assert.equal(res2.shouldReplaceCurrent, true);
  assert.equal(res2.displayName, 'REDE FARMACEUTICA EXEMPLO');

  // Estabelecimento já amigável -> preservado
  const res3 = resolveFriendlyEmitterName({
    currentName: 'MERCADO COMPLETO EXEMPLO',
    nomeFantasia: 'FILIAL 02',
    razaoSocial: 'COMERCIO DE ALIMENTOS EXEMPLO LTDA',
  });
  assert.equal(res3.shouldReplaceCurrent, false);
  assert.equal(res3.displayName, 'MERCADO COMPLETO EXEMPLO');
});

test('POST /api/admin/purchases/reprocess-sefaz-nfce preserva taxonomy_source/catalog_status e executa dreno imediato sem janela de duplicados', async () => {
  const { buildMergedWinnerPatch } = await import('./catalogDeduplicationService.ts');
  const adapter = new InMemoryAdminAdapterForInfosimples();
  const queueStore = new InMemoryZeroTouchQueueStore();
  const uid = 'uid_reprocess_immediate';

  adapter.setDoc(`users/${uid}/compras`, 'compra_razao_extensa', {
    chave_acesso: VALID_SP_NFCE_KEY,
    estabelecimento: 'COMERCIO VAREJISTA EXEMPLO LTDA',
    data: '2026-04-10',
    itens: [
      {
        descricao: 'PRODUTO INDUSTRIALIZADO ALFA 250G',
        codigo: 'COD-001',
        quantidade: 1,
        unidade: 'UN',
        catalog_product_id: 'sku_legado_origem',
      },
    ],
  });

  adapter.setDoc('global_products_catalog', 'sku_legado_origem', {
    descricao: 'PRODUTO INDUSTRIALIZADO ALFA 250G',
    descricao_original: 'PRODUTO INDUSTRIALIZADO ALFA 250G',
    compact_description_key: 'PRODUTOINDUSTRIALIZADOALFA250G',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e snacks',
    produto_generico: 'Biscoito',
    product_type_key: 'biscoitos_e_snacks__biscoito',
    onde_guardamos_efetivo: 'Despensa/Armário',
    clean_display_name: 'Produto Alfa 250g',
    taxonomy_source: 'gemini_layer1',
    source: 'gemini_layer1',
    classification_layer: 'layer1',
    catalog_status: 'ready',
    needs_curation: false,
    gpc: '10000161',
    manual_override: false,
  });

  // Verifica também buildMergedWinnerPatch preservando metadados de origem quando ausentes no vencedor
  const mergePatch = buildMergedWinnerPatch({
    winner: {
      id: SYNTHETIC_GTIN_A,
      gtin: SYNTHETIC_GTIN_A,
      gtin_source: 'sefaz',
      product_type_key: 'biscoitos_e_snacks__biscoito',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Biscoitos e snacks',
      produto_generico: 'Biscoito',
      onde_guardamos_efetivo: 'Despensa/Armário',
      clean_display_name: 'Produto Alfa 250g',
      gpc: '10000999',
    },
    absorbed: [
      {
        id: 'sku_legado_origem',
        taxonomy_source: 'gemini_layer1',
        source: 'gemini_layer1',
        classification_layer: 'layer1',
        catalog_status: 'ready',
        needs_curation: false,
        ean_lookup_status: 'found',
        gpc: '10000161',
      },
    ],
    nowIso: '2026-04-10T15:00:00.000Z',
  });
  assert.equal(mergePatch.taxonomy_source, 'gemini_layer1');
  assert.equal(mergePatch.source, 'gemini_layer1');
  assert.equal(mergePatch.classification_layer, 'layer1');
  assert.equal(mergePatch.catalog_status, 'ready');
  assert.equal(mergePatch.needs_curation, false);
  assert.equal(mergePatch.ean_lookup_status, 'found');
  assert.equal(mergePatch.gpc, undefined, 'gpc existente no vencedor nunca pode ser sobrescrito');

  let immediateDrainCalledWithUid: string | null = null;
  const adminToken = 'test_admin_bearer_token_immediate';
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminOperationsRouter({
      adapter,
      apiToken: adminToken,
      zeroTouchQueueStore: queueStore,
      drainZeroTouchQueueFn: async (opts) => {
        immediateDrainCalledWithUid = opts.uid ?? null;
        return {
          ok: true,
          claimed_count: 1,
          completed_count: 1,
          failed_count: 0,
          jobs: [],
        };
      },
      fetchInfosimples: async (accessKey) =>
        parseInfosimplesSefazSpNfcePayload(buildRealisticInfosimplesPayload(), accessKey),
    }),
  );

  const server = app.listen(0);
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/purchases/reprocess-sefaz-nfce`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ uid, only_incomplete: true, limit: 10 }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.zero_touch_drained, true);
    assert.equal(immediateDrainCalledWithUid, uid);

    // Razão social extensa foi substituída pelo nome_fantasia amigável
    const updatedPurchase = adapter.getDoc(`users/${uid}/compras`, 'compra_razao_extensa')!;
    assert.equal(updatedPurchase.estabelecimento, 'VAREJO EXEMPLO PAULISTA');
    assert.equal(updatedPurchase.estabelecimento_original, 'COMERCIO VAREJISTA EXEMPLO LTDA');

    // Documento canônico `<gtin>` herdou taxonomy_source, source, catalog_status e needs_curation
    const canonicalDoc = adapter.getDoc('global_products_catalog', SYNTHETIC_GTIN_A)!;
    assert.equal(canonicalDoc.taxonomy_source, 'gemini_layer1');
    assert.equal(canonicalDoc.source, 'gemini_layer1');
    assert.equal(canonicalDoc.catalog_status, 'ready');
    assert.equal(canonicalDoc.needs_curation, false);
  } finally {
    server.close();
  }
});

test('Fallback semântico via gemini-3.5-flash-lite sana itens not_found sem clean_display_name e higieniza nós ad-hoc mercearia_geral__* respeitando manual_override e gpc', async () => {
  const { purgeAdHocMerceariaGeralTaxonomyNodes } = await import(
    './catalogSemanticFallbackService.ts'
  );
  const { isAdHocMerceariaGeralKey } = await import('../engines/catalogSanitization.ts');

  assert.equal(isAdHocMerceariaGeralKey('mercearia_geral__item_bruto_30mmx07m'), true);
  assert.equal(isAdHocMerceariaGeralKey('bebidas__cha_pronto'), false);

  const catalogMap = new Map<string, Record<string, unknown> & { id: string }>([
    [
      SYNTHETIC_GTIN_A,
      {
        id: SYNTHETIC_GTIN_A,
        gtin: SYNTHETIC_GTIN_A,
        descricao: 'INSUMO MEDICO ABREV 3ML 30MMX07M',
        ncm: '90183119',
        enrichment_source: 'none',
        ean_lookup_status: 'not_found',
        product_type_key: 'mercearia_geral__insumo_medico_abrev_3ml_30mmx07m',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia Geral',
        unidade_efetiva: 'UN',
        price_basis: 'PER_PACK',
        gpc: '99990001',
        manual_override: false,
      },
    ],
    [
      SYNTHETIC_GTIN_B,
      {
        id: SYNTHETIC_GTIN_B,
        gtin: SYNTHETIC_GTIN_B,
        descricao: 'INFUSAO VERDE LIMAO 1L',
        ncm: '21012010',
        enrichment_source: 'none',
        ean_lookup_status: 'not_found',
        product_type_key: 'mercearia_geral__infusao_verde_limao_1l',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia Geral',
        unidade_efetiva: 'UN',
        price_basis: 'PER_PACK',
        gpc: '99990002',
        manual_override: false,
      },
    ],
    [
      'sku_manual_protegido',
      {
        id: 'sku_manual_protegido',
        descricao: 'ITEM CURADO MANUALMENTE',
        clean_display_name: 'Item Curado Manualmente',
        product_type_key: 'mercearia_geral__item_curado_manual',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia Geral',
        gpc: '99990003',
        manual_override: true,
      },
    ],
  ]);

  const taxonomyMap = new Map<string, Record<string, unknown> & { id: string }>([
    [
      'chas_e_infusoes__cha_pronto',
      {
        id: 'chas_e_infusoes__cha_pronto',
        product_type_key: 'chas_e_infusoes__cha_pronto',
        product_type_label: 'Chá Pronto',
        categoria_macro: 'Bebidas',
        subcategoria: 'Chás e infusões',
        onde_guardamos_efetivo: 'Geladeira',
        default_unit: 'UN',
        default_price_basis: 'PER_PACK',
      },
    ],
    [
      'mercearia_geral__insumo_medico_abrev_3ml_30mmx07m',
      {
        id: 'mercearia_geral__insumo_medico_abrev_3ml_30mmx07m',
        product_type_key: 'mercearia_geral__insumo_medico_abrev_3ml_30mmx07m',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia Geral',
      },
    ],
    [
      'mercearia_geral__infusao_verde_limao_1l',
      {
        id: 'mercearia_geral__infusao_verde_limao_1l',
        product_type_key: 'mercearia_geral__infusao_verde_limao_1l',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia Geral',
      },
    ],
    [
      'mercearia_geral__item_curado_manual',
      {
        id: 'mercearia_geral__item_curado_manual',
        product_type_key: 'mercearia_geral__item_curado_manual',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia Geral',
      },
    ],
  ]);

  const store: SemanticFallbackStore = {
    async getCatalogDocs(ids) {
      return ids
        .map((id) => catalogMap.get(id))
        .filter((d): d is Record<string, unknown> & { id: string } => Boolean(d))
        .map((d) => structuredClone(d));
    },
    async listAllCatalogDocs() {
      return Array.from(catalogMap.values()).map((d) => structuredClone(d));
    },
    async listActiveTaxonomyDocs() {
      return Array.from(taxonomyMap.values()).map((d) => structuredClone(d));
    },
    async mergeCatalogDoc(docId, patch) {
      const existing = catalogMap.get(docId);
      if (existing) {
        catalogMap.set(docId, { ...existing, ...structuredClone(patch), id: docId });
      }
    },
    async deleteTaxonomyDoc(docId) {
      taxonomyMap.delete(docId);
    },
  };

  const result = await purgeAdHocMerceariaGeralTaxonomyNodes({
    store,
    suggestCurationFn: async (input) => {
      if (input.ncm === '21012010') {
        return {
          categoria_macro: 'Bebidas',
          subcategoria: 'Chás e infusões',
          produto_generico: 'Chá Pronto',
          product_type_key: 'chas_e_infusoes__cha_pronto',
          product_type_label: 'Chá Pronto',
          onde_guardamos_efetivo: 'Geladeira',
          clean_display_name: 'Chá Verde Limão 1L',
          justificativa: 'Reclassificado na taxonomia ativa.',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      }
      // Item médico fora da taxonomia alimentar: sem product_type_key, mas retorna nome limpo
      return {
        categoria_macro: '',
        subcategoria: '',
        produto_generico: '',
        product_type_key: '',
        product_type_label: '',
        onde_guardamos_efetivo: '',
        clean_display_name: 'Seringa Descartável 3ml',
        justificativa: 'Fora da taxonomia ativa de supermercado.',
        model: 'gemini-3.5-flash-lite',
        source: 'gemini',
      };
    },
    generateCleanNameFn: async () => 'Seringa Descartável 3ml',
  });

  assert.equal(result.adhoc_nodes_found, 3);
  // 2 nós removidos; o nó referenciado por `sku_manual_protegido` (`manual_override: true`) foi protegido
  assert.equal(result.adhoc_nodes_deleted, 2);
  assert.equal(taxonomyMap.has('mercearia_geral__insumo_medico_abrev_3ml_30mmx07m'), false);
  assert.equal(taxonomyMap.has('mercearia_geral__infusao_verde_limao_1l'), false);
  assert.equal(taxonomyMap.has('mercearia_geral__item_curado_manual'), true);

  // Item reclassificado ficou ready na taxonomia ativa e preservou gpc
  const docB = catalogMap.get(SYNTHETIC_GTIN_B)!;
  assert.equal(docB.product_type_key, 'chas_e_infusoes__cha_pronto');
  assert.equal(docB.clean_display_name, 'Chá Verde Limão 1L');
  assert.equal(docB.catalog_status, 'ready');
  assert.equal(docB.needs_curation, false);
  assert.equal(docB.gpc, '99990002');

  // Item fora da taxonomia ativa ganhou clean_display_name legível, saiu do nó ad-hoc e foi encaminhado à curadoria
  const docA = catalogMap.get(SYNTHETIC_GTIN_A)!;
  assert.equal(docA.clean_display_name, 'Seringa Descartável 3ml');
  assert.equal(docA.product_type_key, '');
  assert.equal(docA.needs_curation, true);
  assert.equal(docA.gpc, '99990001');

  // Item manual_override: true permaneceu intocado
  const docManual = catalogMap.get('sku_manual_protegido')!;
  assert.equal(docManual.product_type_key, 'mercearia_geral__item_curado_manual');
  assert.equal(docManual.gpc, '99990003');
});

