import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { createAdminNfInboxRouter } from '../functions/nfInboxRoutes.ts';
import { createAdminPipelineRouter } from '../functions/pipelineRoutes.ts';
import { createQuoteRouter } from '../functions/quoteRoutes.ts';
import {
  createAdminTaxonomyCommercialRouter,
  createMobileTaxonomyCommercialRouter,
} from '../functions/taxonomyCommercialRoutes.ts';
import {
  verifyAdminBearerOrSession,
  validateSuperAdminRbacFailClosed,
} from './adminSessionAuthService.ts';
import {
  getQuoteTaxonomyCandidates,
  selectStratifiedQuoteCandidates,
  type QuoteCandidatesScopedQuery,
  type QuoteTaxonomyCandidateSku,
  type QuoteTaxonomyCandidatesStore,
} from './quoteTaxonomyCandidatesService.ts';
import {
  InMemoryStoreSkuIndexStore,
  shouldReplaceExistingMappedTaxonomyKey,
  type StoreSkuIndexRecord,
} from './storeEanIndexService.ts';
import type { StoreCategoryTreeDoc, StoreCategoryTreeStore } from './storeCategoryTreeService.ts';
import {
  computeStoreSkuPriceQuartilesByTaxonomyKey,
  invalidateCommercialRulesCache,
  type ProductTaxonomyNodeDoc,
  type ProductTaxonomyStore,
} from './taxonomyCommercialEnricher.ts';
import {
  InMemoryTaxonomyMigration285Store,
  sanitizeTaxonomyActiveBooleanFlags,
} from './taxonomyMigration285Service.ts';

async function withServer<T>(app: express.Express, fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Onda 1.1: cotação usa consulta indexada (sem loadSnapshot), preserva brand nativo, expõe pesáveis e estratifica redes', async () => {
  let fullSnapshotCalls = 0;
  let scopedCalls = 0;
  const receivedQueries: QuoteCandidatesScopedQuery[] = [];

  const taxonomyNodes: ProductTaxonomyNodeDoc[] = [
    {
      id: 'hortifruti__tomate',
      product_type_key: 'hortifruti__tomate',
      categoria_macro: 'Hortifruti',
      subcategoria: 'Legumes',
      produto_generico: 'Tomate',
      product_type_label: 'Tomate',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
    },
  ];

  const makeSku = (
    network: StoreSkuIndexRecord['network'],
    skuId: string,
    overrides?: Partial<StoreSkuIndexRecord>,
  ): StoreSkuIndexRecord => ({
    network,
    store_sku_id: skuId,
    product_id: `prod_${skuId}`,
    brand: 'Marca Campo',
    gtin: null,
    raw_ean: '2005597',
    is_internal_weighable_ean: true,
    store_product_name: 'Tomate Italiano 1kg',
    store_category_path: 'Hortifruti > Legumes',
    measurement_unit: 'kg',
    unit_multiplier: 0.1,
    price: 12.9,
    regular_price: 14.9,
    promo_price: 12.9,
    in_stock: true,
    image_url: 'https://cdn.example.com/tomate.jpg',
    product_url: 'https://www.mambo.com.br/tomate',
    mapped_product_type_key: 'hortifruti__tomate',
    mapping_source: 'taxonomy_deterministic',
    updated_at: '2026-12-29T10:00:00.000Z',
    last_seen_at: '2026-12-29T10:00:00.000Z',
    ...overrides,
  });

  // 4 SKUs presentes em 2 redes (mambo + paodeacucar) + 1 SKU exclusivo do stmarche (gtin null)
  const scopedRecords: StoreSkuIndexRecord[] = [
    makeSku('mambo', 'm1', { gtin: '7891000000011', raw_ean: '7891000000011', is_internal_weighable_ean: false, brand: 'Horti A' }),
    makeSku('paodeacucar', 'p1', { gtin: '7891000000011', raw_ean: '7891000000011', is_internal_weighable_ean: false, brand: 'Horti A' }),
    makeSku('mambo', 'm2', { gtin: '7891000000028', raw_ean: '7891000000028', is_internal_weighable_ean: false, brand: 'Horti B' }),
    makeSku('paodeacucar', 'p2', { gtin: '7891000000028', raw_ean: '7891000000028', is_internal_weighable_ean: false, brand: 'Horti B' }),
    makeSku('mambo', 'm3', { gtin: '7891000000035', raw_ean: '7891000000035', is_internal_weighable_ean: false, brand: 'Horti C' }),
    makeSku('paodeacucar', 'p3', { gtin: '7891000000035', raw_ean: '7891000000035', is_internal_weighable_ean: false, brand: 'Horti C' }),
    makeSku('stmarche', 'sm1', { gtin: null, brand: 'Fazenda St Marche', measurement_unit: 'kg', unit_multiplier: 0.15, is_internal_weighable_ean: true }),
  ];

  const scopedStore: QuoteTaxonomyCandidatesStore = {
    async loadSnapshot() {
      fullSnapshotCalls += 1;
      throw new Error('Full snapshot should not be called when scoped query methods exist');
    },
    async loadTaxonomyNodes() {
      return taxonomyNodes;
    },
    async loadScopedData(query) {
      scopedCalls += 1;
      receivedQueries.push(query);
      return {
        catalogDocs: [],
        similarityEdges: [],
        deparaRecords: [],
        marketOffers: [],
        storeSkuIndexRecords: scopedRecords,
      };
    },
  };

  // Com max_candidates_per_key = 3, o corte cego excluiria stmarche (1 rede) atrás dos 3 SKUs de 2 redes;
  // a seleção estratificada garante cota mínima para stmarche!
  const res = await getQuoteTaxonomyCandidates(
    {
      cep: '04538-133',
      items: [{ product_type_key: 'hortifruti__tomate' }],
      max_candidates_per_key: 3,
    },
    { store: scopedStore },
  );

  assert.equal(fullSnapshotCalls, 0);
  assert.equal(scopedCalls, 1);
  assert.ok(receivedQueries[0]?.canonicalKeys.includes('hortifruti__tomate'));

  const nodeResult = res.results_by_key['hortifruti__tomate'];
  assert.ok(nodeResult);
  assert.equal(nodeResult.candidates.length, 3);

  const stMarcheCandidate = nodeResult.candidates.find((c) => Boolean(c.store_offers.stmarche));
  assert.ok(stMarcheCandidate, 'Seleção estratificada deve preservar cota mínima do stmarche');
  assert.equal(stMarcheCandidate.brand, 'Fazenda St Marche');
  assert.equal(stMarcheCandidate.measurement_unit, 'kg');
  assert.equal(stMarcheCandidate.unit_multiplier, 0.15);
  assert.equal(stMarcheCandidate.is_internal_weighable_ean, true);
  assert.equal(stMarcheCandidate.raw_ean, '2005597');
  assert.equal(stMarcheCandidate.store_offers.stmarche?.unit_multiplier, 0.15);
  assert.equal(stMarcheCandidate.store_offers.stmarche?.is_internal_weighable_ean, true);
});

test('Onda 1.1b: selectStratifiedQuoteCandidates preserva anchor_match antes de cotas por rede', () => {
  const mkCand = (
    id: string,
    store: 'mambo' | 'stmarche',
    rel: QuoteTaxonomyCandidateSku['relation_type'] = 'taxonomy_peer',
  ): QuoteTaxonomyCandidateSku => ({
    product_id: id,
    ean: null,
    clean_display_name: id,
    brand: 'Marca',
    product_type_key: 'hortifruti__tomate',
    net_quantity_base: 1,
    net_quantity_unit: 'kg',
    pack_units: 1,
    graph_centrality: 0,
    store_presence_count: 1,
    relation_type: rel,
    similarity_score: 0.8,
    depara_by_store: {},
    store_offers: {
      [store]: {
        store,
        available: true,
        effective_price: 10,
        regular_price: 10,
        promo_price: null,
        loyalty_price: null,
        discount_percent: null,
        unit: 'kg',
        sku: id,
        source_url: null,
        image_url: null,
        updated_at: '2026-12-29T10:00:00.000Z',
      },
    },
  });

  const sorted = [
    mkCand('anchor_mambo', 'mambo', 'anchor_match'),
    mkCand('peer_mambo_1', 'mambo'),
    mkCand('peer_mambo_2', 'mambo'),
    mkCand('peer_stmarche_1', 'stmarche'),
  ];
  const selected = selectStratifiedQuoteCandidates(sorted, ['mambo', 'stmarche'], 2);
  assert.deepEqual(
    selected.map((c) => c.product_id),
    ['anchor_mambo', 'peer_stmarche_1'],
  );
});

test('Onda 1.1c: POST /api/quote/one-click-cart suporta todas redes VTEX one_click (mambo, naturaldaterra, oba) e rejeita não-VTEX', async () => {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/quote',
    createQuoteRouter({
      apiToken: 'quote-secret',
      envSource: { ENABLE_OBA_HORTIFRUTI: 'false' },
    }),
  );

  await withServer(app, async (baseUrl) => {
    const mamboRes = await fetch(`${baseUrl}/api/quote/one-click-cart`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer quote-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        store: 'mambo',
        items: [{ item_id: '12345', qty: 2 }],
      }),
    });
    assert.equal(mamboRes.status, 200);
    const mamboBody = (await mamboRes.json()) as {
      ok: boolean;
      store: string;
      cart_url: string;
    };
    assert.equal(mamboBody.ok, true);
    assert.equal(mamboBody.store, 'mambo');
    assert.ok(mamboBody.cart_url.startsWith('https://www.mambo.com.br/checkout/cart/add?'));
    assert.ok(mamboBody.cart_url.includes('sku=12345'));
    assert.ok(mamboBody.cart_url.includes('qty=2'));

    const ndtRes = await fetch(`${baseUrl}/api/quote/one-click-cart`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer quote-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        store: 'natural_da_terra',
        items: [{ item_id: '555', desired_kg: 0.6, unit_multiplier: 0.2 }],
      }),
    });
    assert.equal(ndtRes.status, 200);
    const ndtBody = (await ndtRes.json()) as { store: string; cart_url: string };
    assert.equal(ndtBody.store, 'naturaldaterra');
    assert.ok(ndtBody.cart_url.startsWith('https://www.naturaldaterra.com.br/checkout/cart/add?'));
    assert.ok(ndtBody.cart_url.includes('qty=3'));

    // Rede GPA (paodeacucar) não é VTEX one_click -> 400
    const pdaRes = await fetch(`${baseUrl}/api/quote/one-click-cart`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer quote-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        store: 'paodeacucar',
        items: [{ item_id: '999', qty: 1 }],
      }),
    });
    assert.equal(pdaRes.status, 400);

    // Oba com flag false -> 403 (retrocompatível)
    const obaDisabledRes = await fetch(`${baseUrl}/api/quote/one-click-cart`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer quote-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        store: 'oba',
        items: [{ item_id: '777', qty: 1 }],
      }),
    });
    assert.equal(obaDisabledRes.status, 403);
  });
});

test('Onda 1.2: GET /api/taxonomy/commercial-rules usa cache/ETag (304), não lê global_products_catalog e calcula quartis de store_sku_index', async () => {
  invalidateCommercialRulesCache();
  let taxonomyReads = 0;
  let catalogReads = 0;

  const nodes: ProductTaxonomyNodeDoc[] = [
    {
      id: 'graos__arroz_branco',
      product_type_key: 'graos__arroz_branco',
      categoria_macro: 'Mercearia',
      subcategoria: 'Grãos',
      produto_generico: 'Arroz Branco',
      product_type_label: 'Arroz Branco',
      onde_guardamos_efetivo: 'Despensa',
      active: true,
      dimensional_profile: {
        price_basis: 'PER_PACK',
        unit: 'kg',
        typical_net_quantity_base: 5,
        base_unit: 'kg',
      },
    },
  ];

  const taxonomyStore: ProductTaxonomyStore = {
    async listTaxonomyNodes() {
      taxonomyReads += 1;
      return nodes;
    },
    async getTaxonomyNode() {
      return nodes[0]!;
    },
    async saveTaxonomyNode() {
      return;
    },
    async listCatalogSummary() {
      catalogReads += 1;
      throw new Error('listCatalogSummary should NOT be called by GET /api/taxonomy/commercial-rules');
    },
  };

  const treeStore: StoreCategoryTreeStore = {
    async getTree() {
      return null;
    },
    async listTrees(): Promise<StoreCategoryTreeDoc[]> {
      return [];
    },
    async saveTree() {
      return;
    },
  };

  const app = express();
  app.use(
    '/api/taxonomy',
    createMobileTaxonomyCommercialRouter({
      taxonomyStore,
      treeStore,
      apiToken: 'mobile-token',
      loadPriceQuartilesByTaxonomyKey: async (activeNodes) =>
        computeStoreSkuPriceQuartilesByTaxonomyKey(
          [
            {
              mapped_product_type_key: 'graos__arroz_branco',
              price: 25,
              in_stock: true,
              store_product_name: 'Arroz Tipo 1 5kg',
            },
            {
              mapped_product_type_key: 'graos__arroz_branco',
              price: 30,
              in_stock: true,
              store_product_name: 'Arroz Tipo 1 5kg',
            },
            {
              mapped_product_type_key: 'graos__arroz_branco',
              price: 35,
              in_stock: true,
              store_product_name: 'Arroz Tipo 1 5kg',
            },
          ],
          activeNodes,
        ),
    }),
  );

  await withServer(app, async (baseUrl) => {
    const res1 = await fetch(`${baseUrl}/api/taxonomy/commercial-rules`, {
      headers: { Authorization: 'Bearer mobile-token' },
    });
    assert.equal(res1.status, 200);
    assert.equal(catalogReads, 0);
    assert.equal(taxonomyReads, 1);
    const etag = res1.headers.get('etag');
    assert.ok(etag);
    assert.ok((res1.headers.get('cache-control') ?? '').includes('max-age=300'));

    const body1 = (await res1.json()) as {
      rulesByKey: Record<
        string,
        { p25_price: number | null; reference_price_median: number | null; p75_price: number | null }
      >;
    };
    const arroz = body1.rulesByKey['graos__arroz_branco'];
    assert.ok(arroz);
    assert.equal(arroz.reference_price_median, 30);
    assert.ok(arroz.p25_price !== null && arroz.p25_price < 30);
    assert.ok(arroz.p75_price !== null && arroz.p75_price > 30);

    // Segunda chamada com If-None-Match -> 304 e zero novas leituras de taxonomia (cache hit!)
    const res2 = await fetch(`${baseUrl}/api/taxonomy/commercial-rules`, {
      headers: { Authorization: 'Bearer mobile-token', 'If-None-Match': etag },
    });
    assert.equal(res2.status, 304);
    assert.equal(taxonomyReads, 1);
    assert.equal(catalogReads, 0);
  });
});

test('Onda 1.3: saneamento de active booleano e atualização de mapped_product_type_key obsoleta no sync', async () => {
  const migStore = new InMemoryTaxonomyMigration285Store([
    { id: 'graos__arroz_branco', data: { product_type_key: 'graos__arroz_branco' } },
    { id: 'lavanderia__amaciante', data: { product_type_key: 'lavanderia__amaciante' } },
    { id: 'laticinios__leite_uht', data: { product_type_key: 'laticinios__leite_uht', active: true } },
    { id: 'carnes_bovinas__cortes_churrasco', data: { product_type_key: 'carnes_bovinas__cortes_churrasco', active: false } },
  ]);

  const sanitized = await sanitizeTaxonomyActiveBooleanFlags({ dryRun: false }, { store: migStore });
  assert.equal(sanitized.missing_active_before, 2);
  assert.equal(sanitized.normalized_count, 2);
  assert.equal(sanitized.active_true_after, 2);
  assert.equal(sanitized.active_false_after, 2);
  assert.equal(migStore.docs.get('graos__arroz_branco')?.active, true);
  assert.equal(migStore.docs.get('lavanderia__amaciante')?.active, false);

  // Teste de substituição de chave obsoleta/inativa em store_sku_index no sync
  const activeSet = new Set(['lavanderia__amaciante_de_roupas', 'graos__arroz_branco']);
  assert.equal(
    shouldReplaceExistingMappedTaxonomyKey({
      existingKey: 'lavanderia__amaciante',
      manualOverride: false,
      incomingKey: 'lavanderia__amaciante_de_roupas',
      activeTaxonomyKeys: activeSet,
    }),
    true,
  );
  assert.equal(
    shouldReplaceExistingMappedTaxonomyKey({
      existingKey: 'lavanderia__amaciante',
      manualOverride: true,
      incomingKey: 'lavanderia__amaciante_de_roupas',
      activeTaxonomyKeys: activeSet,
    }),
    false,
  );
  assert.equal(
    shouldReplaceExistingMappedTaxonomyKey({
      existingKey: 'graos__arroz_branco',
      manualOverride: false,
      incomingKey: 'lavanderia__amaciante_de_roupas',
      activeTaxonomyKeys: activeSet,
    }),
    false,
  );

  const skuStore = new InMemoryStoreSkuIndexStore([
    {
      network: 'mambo',
      store_sku_id: 'sku-obsolete',
      product_id: 'p1',
      gtin: '7891000000011',
      store_product_name: 'Amaciante Concentrado 1L',
      store_category_path: 'Limpeza > Lavanderia',
      measurement_unit: 'un',
      unit_multiplier: 1,
      price: 18.9,
      in_stock: true,
      image_url: 'https://cdn.example.com/amaciante.jpg',
      product_url: 'https://www.mambo.com.br/amaciante',
      mapped_product_type_key: 'lavanderia__amaciante',
      mapping_source: 'category_tree',
      updated_at: '2026-12-28T00:00:00.000Z',
    },
  ]);

  await skuStore.upsertSkuRecordsBatchWithStats(
    [
      {
        network: 'mambo',
        store_sku_id: 'sku-obsolete',
        product_id: 'p1',
        gtin: '7891000000011',
        store_product_name: 'Amaciante Concentrado 1L',
        store_category_path: 'Limpeza > Lavanderia',
        measurement_unit: 'un',
        unit_multiplier: 1,
        price: 17.5,
        in_stock: true,
        image_url: 'https://cdn.example.com/amaciante.jpg',
        product_url: 'https://www.mambo.com.br/amaciante',
        mapped_product_type_key: 'lavanderia__amaciante_de_roupas',
        mapping_source: 'taxonomy_deterministic',
        updated_at: '2026-12-29T10:00:00.000Z',
      },
    ],
    { activeTaxonomyKeys: activeSet },
  );

  const updatedRec = await skuStore.getByNetworkAndSku('mambo', 'sku-obsolete');
  assert.equal(updatedRec?.mapped_product_type_key, 'lavanderia__amaciante_de_roupas');
  assert.equal(updatedRec?.price, 17.5);
});

test('Onda 1.4: auth admin e RBAC são estritamente fail-closed quando RECOMPRA_API_TOKEN está ausente ou x-admin-email falta', async () => {
  const unauthReq = {
    method: 'GET',
    headers: {},
    header: () => undefined,
  } as unknown as express.Request;

  // Sem RECOMPRA_API_TOKEN configurado e sem cookie -> deve retornar false (fail-closed)
  assert.equal(
    verifyAdminBearerOrSession(unauthReq, { envSource: {} }),
    false,
  );

  // Sem sessão verificada e sem x-admin-email -> 403 FORBIDDEN (nunca fail-open)
  const rbacMissingEmail = await validateSuperAdminRbacFailClosed(unauthReq, async () => [
    { email: 'admin@recompra.app', role: 'super_admin', active: true },
  ]);
  assert.equal(rbacMissingEmail.ok, false);
  if (!rbacMissingEmail.ok) {
    assert.equal(rbacMissingEmail.status, 403);
  }

  // Erro no Firestore ao listar admin_users -> 503 RBAC_UNAVAILABLE (nunca fail-open)
  const rbacError = await validateSuperAdminRbacFailClosed(
    {
      method: 'GET',
      headers: { 'x-admin-email': 'admin@recompra.app' },
      header: (h: string) => (h.toLowerCase() === 'x-admin-email' ? 'admin@recompra.app' : undefined),
    } as unknown as express.Request,
    async () => {
      throw new Error('Firestore down');
    },
  );
  assert.equal(rbacError.ok, false);
  if (!rbacError.ok) {
    assert.equal(rbacError.status, 503);
  }

  // Routers admin sem apiToken configurado -> 401 UNAUTHORIZED (fail-closed)
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminPipelineRouter({
      envSource: {},
      listAdminUsers: async () => [{ email: 'admin@recompra.app', role: 'super_admin', active: true }],
    }),
  );
  app.use(
    '/api/admin',
    createAdminNfInboxRouter({
      envSource: {},
      listAdminUsers: async () => [{ email: 'admin@recompra.app', role: 'super_admin', active: true }],
    }),
  );
  app.use(
    '/api/admin',
    createAdminTaxonomyCommercialRouter({
      envSource: {},
      listAdminUsers: async () => [{ email: 'admin@recompra.app', role: 'super_admin', active: true }],
    }),
  );

  await withServer(app, async (baseUrl) => {
    const pRes = await fetch(`${baseUrl}/api/admin/pipeline/status`);
    assert.equal(pRes.status, 401);
    const nfRes = await fetch(`${baseUrl}/api/admin/nf-inbox/status`);
    assert.equal(nfRes.status, 401);
    const taxRes = await fetch(`${baseUrl}/api/admin/taxonomy/commercial-state`);
    assert.equal(taxRes.status, 401);
  });

  // Com Bearer válido mas sem x-admin-email -> 403 FORBIDDEN (fail-closed)
  const appWithToken = express();
  appWithToken.use(express.json());
  appWithToken.use(
    '/api/admin',
    createAdminPipelineRouter({
      apiToken: 'valid-secret',
      listAdminUsers: async () => [{ email: 'admin@recompra.app', role: 'super_admin', active: true }],
    }),
  );
  await withServer(appWithToken, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/admin/pipeline/status`, {
      headers: { Authorization: 'Bearer valid-secret' },
    });
    assert.equal(res.status, 403);
  });
});
