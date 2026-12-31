import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import {
  buildCanonicalAmazonAffiliateUrl,
  enrichAmazonRecomendaDeckImages,
  InMemoryAmazonRecomendaStore,
  normalizeAsin,
  pickReliableStoreImageCandidate,
  sanitizeRecompraImageUrl,
  syncAmazonRecomendaDeck,
  validateAndNormalizeAmazonRecomendaSyncPayload,
} from './amazonRecomendaService.ts';
import {
  createAdminAmazonRecomendaRouter,
  createPublicAmazonRecomendaRouter,
  createPublicUnauthenticatedAmazonRecomendaRouter,
} from '../functions/amazonRecomendaRoutes.ts';

function buildValidPayload() {
  return {
    schema_version: '1.0',
    source: 'recompra_recomenda.py',
    generated_at: '2026-12-29T05:00:00Z',
    associate_tag: 'recompra-20',
    cep_referencia: '04538-133',
    categories: [
      {
        categoria_id: 'papel_higienico',
        categoria_nome: 'Papel Higiênico',
        recompra_product_type_key: 'higiene__papel_higienico',
        options: [
          {
            ordem_baralho: 2,
            is_active: true,
            badge_perfil: 'Mais Vendido',
            asin: ' b08xyz1234 ',
            nome_curado: 'Papel Higiênico Neve Folha Tripla 12 Rolos',
            marca: 'Neve',
            tamanho_embalagem: '12 rolos',
            qtd_minima: 1,
            mais_por_menos: true,
            delivery_tier: 'prime',
            prazo_dias_sp: 1,
            nota: 4.8,
            qtd_avaliacoes: 3250,
            recompra_gtin: '7891172432200',
            recompra_image_url: '',
          },
          {
            ordem_baralho: 1,
            badge_perfil: 'Custo-Benefício',
            asin: 'b09abc5678',
            nome_curado: 'Papel Higiênico Personal Vip 16 Rolos',
            marca: 'Personal',
            tamanho_embalagem: '16 rolos',
            delivery_tier: 'prime',
            nota: 4.7,
            qtd_avaliacoes: 1120,
            recompra_gtin: '',
            recompra_image_url: '',
          },
        ],
      },
      {
        categoria_id: 'cafe_em_graos',
        categoria_nome: 'Café em Grãos',
        recompra_product_type_key: 'cafes__cafe_grao',
        options: [
          {
            ordem_baralho: 1,
            is_active: false,
            badge_perfil: 'Pausado',
            asin: 'B07CAFE001',
            nome_curado: 'Café em Grãos Orfeu Clássico 1kg',
            marca: 'Orfeu',
            tamanho_embalagem: '1kg',
            qtd_minima: 1,
            mais_por_menos: false,
            delivery_tier: 'standard',
            prazo_dias_sp: 2,
            nota: 4.9,
            qtd_avaliacoes: 980,
            recompra_gtin: '',
            recompra_image_url: 'https://cdn.recompra.app/images/orfeu-1kg.jpg',
          },
        ],
      },
    ],
  };
}

test('normalização de ASIN, affiliate_url canônica e compliance de imagem Amazon', () => {
  assert.equal(normalizeAsin(' b08xyz1234 '), 'B08XYZ1234');
  assert.equal(normalizeAsin('INVALID'), null);
  assert.equal(normalizeAsin('B08XYZ123!'), null);

  assert.equal(
    buildCanonicalAmazonAffiliateUrl('b08xyz1234', 'recompra-20'),
    'https://www.amazon.com.br/dp/B08XYZ1234?tag=recompra-20',
  );

  const blocked1 = sanitizeRecompraImageUrl('https://m.media-amazon.com/images/I/61abc.jpg');
  assert.equal(blocked1.url, '');
  assert.equal(blocked1.blockedAmazonHost, true);

  const blocked2 = sanitizeRecompraImageUrl(
    'https://images-na.ssl-images-amazon.com/images/I/61xyz.jpg',
  );
  assert.equal(blocked2.url, '');
  assert.equal(blocked2.blockedAmazonHost, true);

  const invalidProto = sanitizeRecompraImageUrl('javascript:alert(1)');
  assert.equal(invalidProto.url, '');
  assert.equal(invalidProto.invalidUrl, true);

  const valid = sanitizeRecompraImageUrl('https://mambo.vteximg.com.br/arquivos/ids/123/neve.jpg');
  assert.equal(valid.url, 'https://mambo.vteximg.com.br/arquivos/ids/123/neve.jpg');
  assert.equal(valid.blockedAmazonHost, false);
  assert.equal(valid.invalidUrl, false);
});

test('validação rejeita associate_tag ausente, categories vazio, ASIN inválido e ASIN duplicado entre categorias', () => {
  const missingTag = { ...buildValidPayload(), associate_tag: '' };
  const r1 = validateAndNormalizeAmazonRecomendaSyncPayload(missingTag);
  assert.equal(r1.ok, false);

  const emptyCats = { ...buildValidPayload(), categories: [] };
  const r2 = validateAndNormalizeAmazonRecomendaSyncPayload(emptyCats);
  assert.equal(r2.ok, false);

  const noOptions = buildValidPayload();
  noOptions.categories[0]!.options = [];
  const r3 = validateAndNormalizeAmazonRecomendaSyncPayload(noOptions);
  assert.equal(r3.ok, false);

  const badAsin = buildValidPayload();
  badAsin.categories[0]!.options[0]!.asin = 'CURTO123';
  const r4 = validateAndNormalizeAmazonRecomendaSyncPayload(badAsin);
  assert.equal(r4.ok, false);

  const dupAcrossCategories = buildValidPayload();
  dupAcrossCategories.categories[1]!.options[0]!.asin = 'B08XYZ1234';
  const r5 = validateAndNormalizeAmazonRecomendaSyncPayload(dupAcrossCategories);
  assert.equal(r5.ok, false);
  if (!r5.ok) {
    assert.match(r5.message, /duplicado/i);
  }

  const badDefaults = buildValidPayload();
  (badDefaults.categories[0]!.options[0] as Record<string, unknown>).ordem_baralho = 0;
  (badDefaults.categories[0]!.options[0] as Record<string, unknown>).qtd_minima = 0;
  (badDefaults.categories[0]!.options[0] as Record<string, unknown>).prazo_dias_sp = -1;
  (badDefaults.categories[0]!.options[0] as Record<string, unknown>).is_active = 'sim';
  const r6 = validateAndNormalizeAmazonRecomendaSyncPayload(badDefaults);
  assert.equal(r6.ok, false);
});

test('syncAmazonRecomendaDeck aplica compliance Amazon, enriquece via store_sku_index e grava upsert idempotente', async () => {
  const store = new InMemoryAmazonRecomendaStore({
    skuIndex: [
      {
        gtin: '7891172432200',
        image_url: 'https://mambo.vteximg.com.br/arquivos/ids/1001/neve-12.jpg',
        brand: 'Neve',
        store_product_name: 'Papel Higiênico Neve Folha Tripla 12 Rolos',
        in_stock: true,
        updated_at: '2026-12-29T04:00:00Z',
        mapped_product_type_key: 'higiene__papel_higienico',
      },
      {
        gtin: '7896007549991',
        image_url: 'https://mambo.vteximg.com.br/arquivos/ids/1002/personal-16.jpg',
        brand: null,
        store_product_name: 'Papel Higienico Personal Vip Folha Dupla 16 Rolos',
        in_stock: true,
        updated_at: '2026-12-29T04:10:00Z',
        mapped_product_type_key: 'higiene__papel_higienico',
      },
    ],
  });

  const payload = buildValidPayload();
  // Injeta campos proibidos de compliance Amazon para validar strip + warnings
  Object.assign(payload.categories[0]!.options[0]!, {
    price: 39.9,
    preco: 39.9,
    unit_price: 3.32,
    affiliate_url: 'https://evil.example.com/phish',
    recompra_image_url: 'https://m.media-amazon.com/images/I/blocked.jpg',
  });

  const res = await syncAmazonRecomendaDeck(payload, {
    store,
    nowIso: '2026-12-29T06:00:00.000Z',
  });

  assert.equal(res.ok, true);
  assert.equal(res.categories_synced, 2);
  assert.equal(res.options_synced, 3);
  assert.equal(res.enriched_images, 2);
  assert.ok(res.warnings.length >= 2);
  assert.ok(res.warnings.some((w) => /preço raspado/i.test(w)));
  assert.ok(res.warnings.some((w) => /domínio da Amazon/i.test(w)));

  const status = await store.getStatus();
  assert.ok(status);
  assert.equal(status.schema_version, '1.0');
  assert.equal(status.associate_tag, 'recompra-20');
  assert.equal(status.cep_referencia, '04538-133');
  assert.equal(status.categories_count, 2);
  assert.equal(status.options_count, 3);
  assert.equal(status.active_options_count, 2);
  assert.equal(status.synced_at, '2026-12-29T06:00:00.000Z');

  const papel = await store.getCategoryById('papel_higienico');
  assert.ok(papel);
  assert.equal(papel.options.length, 2);
  // Ordenado por ordem_baralho (1 = Personal, 2 = Neve)
  assert.equal(papel.options[0]!.asin, 'B09ABC5678');
  assert.equal(papel.options[0]!.qtd_minima, 1);
  assert.equal(papel.options[0]!.prazo_dias_sp, 0);
  assert.equal(papel.options[0]!.is_active, true);
  assert.equal(papel.options[0]!.mais_por_menos, false);
  assert.equal(papel.options[0]!.recompra_gtin, '7896007549991');
  assert.equal(
    papel.options[0]!.recompra_image_url,
    'https://mambo.vteximg.com.br/arquivos/ids/1002/personal-16.jpg',
  );

  const neve = papel.options[1]!;
  assert.equal(neve.asin, 'B08XYZ1234');
  assert.equal(
    neve.affiliate_url,
    'https://www.amazon.com.br/dp/B08XYZ1234?tag=recompra-20',
  );
  assert.equal(
    neve.recompra_image_url,
    'https://mambo.vteximg.com.br/arquivos/ids/1001/neve-12.jpg',
  );
  // Nenhum campo de preço persistido
  assert.equal('price' in neve, false);
  assert.equal('preco' in neve, false);
  assert.equal('unit_price' in neve, false);

  // Re-sync idempotente (2ª chamada não duplica)
  const res2 = await syncAmazonRecomendaDeck(buildValidPayload(), {
    store,
    nowIso: '2026-12-29T06:05:00.000Z',
  });
  assert.equal(res2.categories_synced, 2);
  assert.equal((await store.listCategories()).length, 2);
});

test('rotas HTTP: POST /api/admin/amazon-recomenda/sync, GET status e GET /api/amazon-recomenda', async () => {
  const store = new InMemoryAmazonRecomendaStore();
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminAmazonRecomendaRouter({
      apiToken: 'test-admin-secret',
      store,
      listAdminUsers: async () => [
        { email: 'admin@recompra.app', role: 'super_admin', active: true },
        { email: 'viewer@recompra.app', role: 'viewer', active: true },
      ],
      nowFn: () => new Date('2026-12-29T06:15:00.000Z'),
    }),
  );
  app.use(
    '/api/amazon-recomenda',
    createPublicAmazonRecomendaRouter({
      apiToken: 'test-admin-secret',
      store,
      verifyFirebaseIdToken: async (tok) =>
        tok === 'valid-firebase-jwt' ? { uid: 'u123', email: 'user@recompra.app' } : null,
    }),
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    // 1) Sem Bearer -> 401
    const unauth = await fetch(`${base}/api/admin/amazon-recomenda/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildValidPayload()),
    });
    assert.equal(unauth.status, 401);

    // 2) Viewer RBAC -> 403
    const forbidden = await fetch(`${base}/api/admin/amazon-recomenda/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-admin-secret',
        'X-Admin-Email': 'viewer@recompra.app',
      },
      body: JSON.stringify(buildValidPayload()),
    });
    assert.equal(forbidden.status, 403);

    // 3) Payload inválido -> 400
    const badReq = await fetch(`${base}/api/admin/amazon-recomenda/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-admin-secret',
      },
      body: JSON.stringify({ associate_tag: 'recompra-20', categories: [] }),
    });
    assert.equal(badReq.status, 400);

    // 4) Sync válido via Bearer -> 200 com contrato exato
    const okSync = await fetch(`${base}/api/admin/amazon-recomenda/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-admin-secret',
      },
      body: JSON.stringify(buildValidPayload()),
    });
    assert.equal(okSync.status, 200);
    const syncBody = (await okSync.json()) as Record<string, unknown>;
    assert.deepEqual(syncBody, {
      ok: true,
      categories_synced: 2,
      options_synced: 3,
      enriched_images: 0,
      warnings: [],
    });

    // 5) Admin status retorna inclusive categoria inativa
    const adminStatus = await fetch(`${base}/api/admin/amazon-recomenda/status`, {
      headers: { Authorization: 'Bearer test-admin-secret' },
    });
    assert.equal(adminStatus.status, 200);
    const statusJson = (await adminStatus.json()) as {
      ok: boolean;
      status: { categories_count: number; active_options_count: number };
      categories: Array<{ categoria_id: string }>;
    };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.status.categories_count, 2);
    assert.equal(statusJson.status.active_options_count, 2);
    assert.equal(statusJson.categories.length, 2);

    // 6) Mobile GET sem token -> 401
    const mobileUnauth = await fetch(`${base}/api/amazon-recomenda`);
    assert.equal(mobileUnauth.status, 401);

    // 7) Mobile GET com Firebase JWT retorna somente opções/categorias ativas
    const mobileOk = await fetch(`${base}/api/amazon-recomenda`, {
      headers: { Authorization: 'Bearer valid-firebase-jwt' },
    });
    assert.equal(mobileOk.status, 200);
    const mobileJson = (await mobileOk.json()) as {
      ok: boolean;
      categories: Array<{ categoria_id: string; options: Array<{ asin: string }> }>;
    };
    assert.equal(mobileJson.ok, true);
    assert.equal(mobileJson.categories.length, 1);
    assert.equal(mobileJson.categories[0]!.categoria_id, 'papel_higienico');
    assert.equal(mobileJson.categories[0]!.options.length, 2);

    // 8) Mobile GET categoria por ID (inativa -> 404; ativa -> 200)
    const inactiveCat = await fetch(`${base}/api/amazon-recomenda/cafe_em_graos`, {
      headers: { Authorization: 'Bearer valid-firebase-jwt' },
    });
    assert.equal(inactiveCat.status, 404);

    const activeCat = await fetch(`${base}/api/amazon-recomenda/papel_higienico`, {
      headers: { Authorization: 'Bearer valid-firebase-jwt' },
    });
    assert.equal(activeCat.status, 200);
    const activeCatJson = (await activeCat.json()) as {
      ok: boolean;
      category: { categoria_id: string; options: Array<{ affiliate_url: string }> };
    };
    assert.equal(activeCatJson.category.categoria_id, 'papel_higienico');
    assert.equal(
      activeCatJson.category.options[0]!.affiliate_url,
      'https://www.amazon.com.br/dp/B09ABC5678?tag=recompra-20',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Rotas públicas sem autenticação GET /api/recomenda/amazon e alias /api/amazon/recommendations com cache em memória e ?refresh=1', async () => {
  const store = new InMemoryAmazonRecomendaStore();
  let listCalls = 0;
  const countingStore = new InMemoryAmazonRecomendaStore();
  await syncAmazonRecomendaDeck(buildValidPayload(), {
    store: countingStore,
    nowIso: '2026-12-29T12:17:59.253Z',
  });
  const trackedStore = {
    findStoreSkusByGtin: (gtin: string) => countingStore.findStoreSkusByGtin(gtin),
    findStoreSkusByTaxonomyKey: (ptk: string) => countingStore.findStoreSkusByTaxonomyKey(ptk),
    upsertBatch: countingStore.upsertBatch.bind(countingStore),
    getStatus: () => countingStore.getStatus(),
    listCategories: async () => {
      listCalls += 1;
      return countingStore.listCategories();
    },
    getCategoryById: (id: string) => countingStore.getCategoryById(id),
  };

  let fakeNowMs = Date.parse('2026-12-29T12:20:00.000Z');
  const app = express();
  const publicRouter = createPublicUnauthenticatedAmazonRecomendaRouter({
    store: trackedStore,
    cacheTtlMs: 10 * 60 * 1000,
    nowFn: () => new Date(fakeNowMs),
  });
  app.use('/api/recomenda/amazon', publicRouter);
  app.use('/api/amazon/recommendations', publicRouter);

  // Rota vazia para validar 404 sem dados mockados
  const emptyRouter = createPublicUnauthenticatedAmazonRecomendaRouter({
    store,
    cacheTtlMs: 10 * 60 * 1000,
  });
  app.use('/api/recomenda/empty', emptyRouter);

  // Rota com erro de leitura para validar 503 sem vazamento interno
  const failingRouter = createPublicUnauthenticatedAmazonRecomendaRouter({
    store: {
      findStoreSkusByGtin: async () => [],
      findStoreSkusByTaxonomyKey: async () => [],
      upsertBatch: async () => {},
      getStatus: async () => {
        throw new Error('Firestore connection refused internal secret');
      },
      listCategories: async () => {
        throw new Error('Firestore connection refused internal secret');
      },
      getCategoryById: async () => null,
    },
  });
  app.use('/api/recomenda/failing', failingRouter);

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // 1) GET /api/recomenda/amazon funciona SEM autenticação
    const first = await fetch(`${base}/api/recomenda/amazon`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('access-control-allow-origin'), '*');
    const firstJson = (await first.json()) as {
      ok: boolean;
      associate_tag: string;
      cached: boolean;
      categories_count: number;
      items_count: number;
      categories: Array<{ id: string; slug: string; name: string; count: number }>;
      items: Array<Record<string, unknown>>;
    };
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.associate_tag, 'recompra-20');
    assert.equal(firstJson.cached, false);
    assert.equal(firstJson.categories_count, 1);
    assert.equal(firstJson.items_count, 2);
    assert.equal(firstJson.categories[0]!.id, 'papel_higienico');
    assert.equal(firstJson.categories[0]!.slug, 'papel_higienico');
    assert.equal(firstJson.categories[0]!.name, 'Papel Higiênico');
    assert.equal(firstJson.categories[0]!.count, 2);
    assert.equal(firstJson.items[0]!.asin, 'B09ABC5678');
    assert.equal(firstJson.items[0]!.title, 'Papel Higiênico Personal Vip 16 Rolos');
    assert.equal(firstJson.items[0]!.name, 'Papel Higiênico Personal Vip 16 Rolos');
    assert.equal(firstJson.items[0]!.category, 'papel_higienico');
    assert.equal(firstJson.items[0]!.rank, 1);
    assert.equal(firstJson.items[0]!.benefit, 'Custo-Benefício');
    assert.equal(firstJson.items[0]!.highlight, 'Custo-Benefício');
    assert.equal('price' in firstJson.items[0]!, false);
    assert.equal('preco' in firstJson.items[0]!, false);
    assert.equal(listCalls, 1);

    // 2) Alias GET /api/amazon/recommendations usa cache em memória (sem nova leitura)
    fakeNowMs += 60_000;
    const second = await fetch(`${base}/api/amazon/recommendations`);
    assert.equal(second.status, 200);
    const secondJson = (await second.json()) as {
      ok: boolean;
      cached: boolean;
      items_count: number;
    };
    assert.equal(secondJson.ok, true);
    assert.equal(secondJson.cached, true);
    assert.equal(secondJson.items_count, 2);
    assert.equal(listCalls, 1);

    // 3) ?refresh=1 ignora cache e recarrega do store
    const refreshed = await fetch(`${base}/api/recomenda/amazon?refresh=1`);
    assert.equal(refreshed.status, 200);
    const refreshedJson = (await refreshed.json()) as { ok: boolean; cached: boolean };
    assert.equal(refreshedJson.ok, true);
    assert.equal(refreshedJson.cached, false);
    assert.equal(listCalls, 2);

    // 4) Vazio -> 404 com contrato explícito e zero dados mockados
    const emptyRes = await fetch(`${base}/api/recomenda/empty`);
    assert.equal(emptyRes.status, 404);
    assert.deepEqual(await emptyRes.json(), {
      ok: false,
      error: 'Curadoria Amazon não encontrada',
      categories: [],
      items: [],
    });

    // 5) Falha no Firestore -> 503 com mensagem segura
    const failRes = await fetch(`${base}/api/recomenda/failing`);
    assert.equal(failRes.status, 503);
    assert.deepEqual(await failRes.json(), {
      ok: false,
      error: 'Curadoria Amazon não encontrada',
      categories: [],
      items: [],
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Enriquecimento de imagens nas rotas públicas segue Prioridade 1 (existente), 2 (EAN exato) e 3 (marca+produto+volume confiável) apenas na montagem do cache', async () => {
  const store = new InMemoryAmazonRecomendaStore({
    status: {
      schema_version: '1.0',
      source: 'depara_amazon_xlsm',
      associate_tag: 'recompra-20',
      cep_referencia: '01319-900',
      generated_at: '2026-12-29T12:19:45.000Z',
      synced_at: '2026-12-29T12:17:59.253Z',
      categories_count: 2,
      options_count: 5,
      active_options_count: 5,
    },
    categories: [
      {
        categoria_id: 'multiuso',
        categoria_nome: 'Limpador Multiuso',
        recompra_product_type_key: '',
        associate_tag: 'recompra-20',
        cep_referencia: '01319-900',
        updated_at: '2026-12-29T12:17:59.253Z',
        last_generated_at: '2026-12-29T12:19:45.000Z',
        options: [
          {
            // Prioridade 1: já tem imagem própria válida
            ordem_baralho: 1,
            is_active: true,
            badge_perfil: 'Destaque',
            asin: 'B09PRI1000',
            affiliate_url: 'https://www.amazon.com.br/dp/B09PRI1000?tag=recompra-20',
            nome_curado: 'Limpador Multiuso Veja Original 500ml',
            marca: 'Veja',
            tamanho_embalagem: '500ml',
            qtd_minima: 1,
            mais_por_menos: false,
            delivery_tier: 'FAST_SP',
            prazo_dias_sp: 1,
            nota: 4.8,
            qtd_avaliacoes: 100,
            recompra_gtin: '7891035800214',
            recompra_image_url: 'https://cdn.recompra.com.br/img/existing-veja.png',
          },
          {
            // Prioridade 2: sem imagem, mas com EAN exato presente no índice
            ordem_baralho: 2,
            is_active: true,
            badge_perfil: 'Mais Vendido',
            asin: 'B09PRI2000',
            affiliate_url: 'https://www.amazon.com.br/dp/B09PRI2000?tag=recompra-20',
            nome_curado: 'Limpador Multiuso Veja Power Fusion Limão 500ml',
            marca: 'Veja',
            tamanho_embalagem: '500ml',
            qtd_minima: 1,
            mais_por_menos: false,
            delivery_tier: 'FAST_SP',
            prazo_dias_sp: 1,
            nota: 4.8,
            qtd_avaliacoes: 200,
            recompra_gtin: '7891035800214',
            recompra_image_url: '',
          },
          {
            // Prioridade 3: sem EAN, match confiável por marca+produto+volume (ignorando Kit)
            ordem_baralho: 3,
            is_active: true,
            badge_perfil: 'Custo-Benefício',
            asin: 'B09PRI3000',
            affiliate_url: 'https://www.amazon.com.br/dp/B09PRI3000?tag=recompra-20',
            nome_curado: 'Limpador Multiuso Power Fusion Limão Veja 500ml',
            marca: 'Veja',
            tamanho_embalagem: '500ml',
            qtd_minima: 1,
            mais_por_menos: false,
            delivery_tier: 'FAST_SP',
            prazo_dias_sp: 1,
            nota: 4.7,
            qtd_avaliacoes: 150,
            recompra_gtin: '',
            recompra_image_url: '',
          },
          {
            // Sem match confiável: galão 5L não deve pegar foto de frasco 500ml -> null
            ordem_baralho: 4,
            is_active: true,
            badge_perfil: 'Econômico',
            asin: 'B09NO50000',
            affiliate_url: 'https://www.amazon.com.br/dp/B09NO50000?tag=recompra-20',
            nome_curado: 'Limpador Multiuso Veja Pro Line Original 5L',
            marca: 'Veja',
            tamanho_embalagem: '5L',
            qtd_minima: 1,
            mais_por_menos: false,
            delivery_tier: 'FAST_SP',
            prazo_dias_sp: 1,
            nota: 4.9,
            qtd_avaliacoes: 500,
            recompra_gtin: '',
            recompra_image_url: '',
          },
        ],
      },
      {
        categoria_id: 'desinfetante',
        categoria_nome: 'Desinfetante',
        recompra_product_type_key: '',
        associate_tag: 'recompra-20',
        cep_referencia: '01319-900',
        updated_at: '2026-12-29T12:17:59.253Z',
        last_generated_at: '2026-12-29T12:19:45.000Z',
        options: [
          {
            // Aerossol 432ml NÃO pode pegar foto de Borrifador 500ml -> null
            ordem_baralho: 1,
            is_active: true,
            badge_perfil: 'Prático',
            asin: 'B09AERO001',
            affiliate_url: 'https://www.amazon.com.br/dp/B09AERO001?tag=recompra-20',
            nome_curado: 'Lysoform Original Desinfetante Aerosol para Superfícies 432ml',
            marca: 'Lysoform',
            tamanho_embalagem: '432ml',
            qtd_minima: 1,
            mais_por_menos: false,
            delivery_tier: 'FAST_SP',
            prazo_dias_sp: 1,
            nota: 4.8,
            qtd_avaliacoes: 300,
            recompra_gtin: '',
            recompra_image_url: '',
          },
        ],
      },
    ],
    skuIndex: [
      {
        gtin: '7891035800214',
        image_url: 'https://mambodelivery.vteximg.com.br/arquivos/ids/exact-ean-veja.jpg',
        brand: 'Veja',
        store_product_name: 'Kit Finish 1kg + Limpador Multiuso Veja Power Fusion Limão 500ml',
        in_stock: true,
        updated_at: '2026-12-29T10:00:00.000Z',
        mapped_product_type_key: 'limpeza_geral__limpador_multiuso_vidros',
      },
      {
        gtin: '7891035800999',
        image_url: 'https://mambodelivery.vteximg.com.br/arquivos/ids/single-veja-500ml.jpg',
        brand: 'Veja',
        store_product_name: 'Limpador Multiuso Power Fusion Limão Veja 500ml',
        in_stock: true,
        updated_at: '2026-12-29T09:00:00.000Z',
        mapped_product_type_key: 'limpeza_geral__limpador_multiuso_vidros',
      },
      {
        gtin: null,
        image_url: 'https://cdn.shopify.com/lysoform-borrifador-500ml.png',
        brand: 'Lysoform',
        store_product_name: 'Desinfetante Lysoform Original Borrifador 500ml',
        in_stock: true,
        updated_at: '2026-12-29T09:00:00.000Z',
        mapped_product_type_key: 'alvejantes_e_desinfetantes__desinfetante',
      },
    ],
  });

  // Verifica diretamente que pickReliableStoreImageCandidate ignora Kit e Borrifador
  const singleMatch = pickReliableStoreImageCandidate(store.skuIndex, {
    categoriaId: 'multiuso',
    marca: 'Veja',
    nome_curado: 'Limpador Multiuso Power Fusion Limão Veja 500ml',
    tamanho_embalagem: '500ml',
  });
  assert.equal(
    singleMatch?.imageUrl,
    'https://mambodelivery.vteximg.com.br/arquivos/ids/single-veja-500ml.jpg',
  );

  let brandLookups = 0;
  const wrappedStore = {
    findStoreSkusByGtin: (g: string) => store.findStoreSkusByGtin(g),
    findStoreSkusByTaxonomyKey: (p: string) => store.findStoreSkusByTaxonomyKey(p),
    findStoreSkusByBrands: async (b: ReadonlyArray<string>) => {
      brandLookups += 1;
      return store.findStoreSkusByBrands(b);
    },
    upsertBatch: store.upsertBatch.bind(store),
    getStatus: () => store.getStatus(),
    listCategories: () => store.listCategories(),
    getCategoryById: (id: string) => store.getCategoryById(id),
  };

  const app = express();
  const router = createPublicUnauthenticatedAmazonRecomendaRouter({
    store: wrappedStore,
    cacheTtlMs: 10 * 60 * 1000,
  });
  app.use('/api/recomenda/amazon', router);
  app.use('/api/amazon/recommendations', router);

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const r1 = await fetch(`${base}/api/recomenda/amazon`);
    assert.equal(r1.status, 200);
    const j1 = (await r1.json()) as {
      ok: boolean;
      cached: boolean;
      items: Array<{ asin: string; image_url: string | null; imageUrl: string | null }>;
    };
    const byAsin = new Map(j1.items.map((i) => [i.asin, i]));

    // P1 mantida
    assert.equal(byAsin.get('B09PRI1000')?.image_url, 'https://cdn.recompra.com.br/img/existing-veja.png');
    assert.equal(byAsin.get('B09PRI1000')?.imageUrl, 'https://cdn.recompra.com.br/img/existing-veja.png');
    // P2 resolvida via EAN exato
    assert.equal(byAsin.get('B09PRI2000')?.image_url, 'https://mambodelivery.vteximg.com.br/arquivos/ids/exact-ean-veja.jpg');
    // P3 resolvida via match unitário (ignora Kit)
    assert.equal(byAsin.get('B09PRI3000')?.image_url, 'https://mambodelivery.vteximg.com.br/arquivos/ids/single-veja-500ml.jpg');
    // Sem falso positivo: 5L != 500ml -> null
    assert.equal(byAsin.get('B09NO50000')?.image_url, null);
    // Sem falso positivo: Aerosol 432ml != Borrifador 500ml -> null
    assert.equal(byAsin.get('B09AERO001')?.image_url, null);
    assert.equal(brandLookups, 1);

    // Segunda requisição vem do cache sem novas consultas ao índice
    const r2 = await fetch(`${base}/api/amazon/recommendations`);
    assert.equal(r2.status, 200);
    const j2 = (await r2.json()) as { cached: boolean };
    assert.equal(j2.cached, true);
    assert.equal(brandLookups, 1);

    // ?refresh=1 força nova montagem do cache
    const r3 = await fetch(`${base}/api/recomenda/amazon?refresh=1`);
    assert.equal(r3.status, 200);
    const j3 = (await r3.json()) as { cached: boolean };
    assert.equal(j3.cached, false);
    assert.equal(brandLookups, 2);

    // Também garante função direta não quebra quando tudo já tem imagem
    const noopDeck = await enrichAmazonRecomendaDeckImages(
      { ok: true, status: store.status, categories: [] },
      { store: wrappedStore },
    );
    assert.equal(noopDeck.categories.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});


