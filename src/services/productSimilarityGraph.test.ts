import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  buildSimilarityEdgeDocId,
  computeUnitPrice,
  extractDietaryAttributes,
  extractNormalizedQuantity,
  getSimilarProductsForMobile,
  InMemoryProductSimilarityGraphStore,
  isCompositeKitProduct,
  rebuildProductSimilarityGraph,
  recordSimilarityEdgeFeedback,
  type MarketCacheOfferRecord,
  type SimilarityCatalogProduct,
} from './productSimilarityGraphService.ts';
import {
  createAdminSimilarityGraphRouter,
  createUserProductSimilarityRouter,
} from '../functions/productSimilarityRoutes.ts';
import { createCoreHttpRouter } from '../functions/http.ts';
import {
  drainZeroTouchQueue,
  InMemoryZeroTouchQueueStore,
  SIMILARITY_GRAPH_JOB_ID,
} from './zeroTouchQueueService.ts';
import {
  InMemoryPipelineOrchestratorStore,
  runFullPipeline,
} from './masterPipelineOrchestrator.ts';

async function withExpressServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

function buildTestCatalogFixture(): {
  catalog: SimilarityCatalogProduct[];
  activeTaxonomyKeys: string[];
  offers: MarketCacheOfferRecord[];
} {
  const catalog: SimilarityCatalogProduct[] = [
    // Requeijão: Light, Zero Lactose, Tradicional (200g e 400g), e Kit composto + pendente
    {
      id: 'prod_req_light_200',
      ean: '7890001000011',
      clean_display_name: 'Requeijão Cremoso Light Marca Alfa 200g',
      marca: 'Marca Alfa',
      product_type_key: 'queijos__requeijao',
      catalog_status: 'ready',
      image_url: 'https://cdn.example.com/req-light-200.jpg',
    },
    {
      id: 'prod_req_light_200_beta',
      ean: '7890001000028',
      clean_display_name: 'Requeijão Cremoso Light Marca Beta 200g',
      marca: 'Marca Beta',
      product_type_key: 'queijos__requeijao',
      catalog_status: 'ready',
      image_url: 'https://cdn.example.com/req-light-beta.jpg',
    },
    {
      id: 'prod_req_light_400_alfa',
      ean: '7890001000035',
      clean_display_name: 'Requeijão Cremoso Light Marca Alfa 400g',
      marca: 'Marca Alfa',
      product_type_key: 'queijos__requeijao',
      catalog_status: 'ready',
    },
    {
      id: 'prod_req_zero_lac_200_alfa',
      ean: '7890001000042',
      clean_display_name: 'Requeijão Cremoso Zero Lactose Marca Alfa 200g',
      marca: 'Marca Alfa',
      product_type_key: 'queijos__requeijao',
      catalog_status: 'ready',
    },
    {
      id: 'prod_req_zero_lac_200_beta',
      ean: '7890001000059',
      clean_display_name: 'Requeijão Cremoso Sem Lactose Marca Beta 200g',
      marca: 'Marca Beta',
      product_type_key: 'queijos__requeijao',
      catalog_status: 'ready',
    },
    {
      id: 'prod_req_trad_200_alfa',
      ean: '7890001000066',
      clean_display_name: 'Requeijão Cremoso Tradicional Marca Alfa 200g',
      marca: 'Marca Alfa',
      product_type_key: 'queijos__requeijao',
      catalog_status: 'ready',
    },
    {
      id: 'prod_req_trad_400_alfa',
      ean: '7890001000073',
      clean_display_name: 'Requeijão Cremoso Tradicional Marca Alfa 400g',
      marca: 'Marca Alfa',
      product_type_key: 'queijos__requeijao',
      catalog_status: 'ready',
    },
    {
      id: 'prod_req_kit_composto',
      ean: '7890001000080',
      clean_display_name: 'Kit Café da Manhã Requeijão + Manteiga 400g',
      marca: 'Marca Alfa',
      product_type_key: 'queijos__requeijao',
      catalog_status: 'ready',
    },
    {
      id: 'prod_req_pending',
      ean: '7890001000097',
      clean_display_name: 'Requeijão Cremoso Light Pendente 200g',
      marca: 'Marca Gama',
      product_type_key: 'queijos__requeijao',
      catalog_status: 'pending',
    },
    // Outro nó canônico (nunca pode cruzar aresta com queijos__requeijao)
    {
      id: 'prod_manteiga_200_alfa',
      ean: '7890002000018',
      clean_display_name: 'Manteiga Extra Com Sal Marca Alfa 200g',
      marca: 'Marca Alfa',
      product_type_key: 'manteigas_e_margarinas__manteiga',
      catalog_status: 'ready',
    },
    {
      id: 'prod_manteiga_200_beta',
      ean: '7890002000025',
      clean_display_name: 'Manteiga Extra Com Sal Marca Beta 200g',
      marca: 'Marca Beta',
      product_type_key: 'manteigas_e_margarinas__manteiga',
      catalog_status: 'ready',
    },
    // Item com nó fora da taxonomia ativa
    {
      id: 'prod_inactive_key',
      ean: '7890003000015',
      clean_display_name: 'Item de Nó Inativo 500g',
      marca: 'Marca X',
      product_type_key: 'legado__inativo',
      catalog_status: 'ready',
    },
  ];

  const activeTaxonomyKeys = [
    'queijos__requeijao',
    'manteigas_e_margarinas__manteiga',
  ];

  const offers: MarketCacheOfferRecord[] = [
    {
      id: 'mambo__7890001000028',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7890001000028',
      sku: null,
      product_id: 'prod_req_light_200_beta',
      product_type_key: 'queijos__requeijao',
      available: true,
      effective_price: 8.5,
      regular_price: 9.9,
      discount_percent: 14,
      unit: 'UN',
      source_url: 'https://www.mambo.com.br/p/1',
      image_url: 'https://cdn.example.com/offer-beta.jpg',
      updated_at: '2026-12-14T10:00:00.000Z',
    },
    {
      id: 'paodeacucar__7890001000035',
      rede: 'Pão de Açúcar',
      rede_slug: 'paodeacucar',
      gtin: '7890001000035',
      sku: null,
      product_id: 'prod_req_light_400_alfa',
      product_type_key: 'queijos__requeijao',
      available: true,
      effective_price: 16.0,
      regular_price: 16.0,
      discount_percent: 0,
      unit: 'UN',
      source_url: 'https://www.paodeacucar.com/p/2',
      image_url: null,
      updated_at: '2026-12-14T10:00:00.000Z',
    },
    {
      id: 'mambo__7890001000066_unavailable',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7890001000066',
      sku: null,
      product_id: 'prod_req_trad_200_alfa',
      product_type_key: 'queijos__requeijao',
      available: false,
      effective_price: 5.0,
      regular_price: 5.0,
      discount_percent: 0,
      unit: 'UN',
      source_url: null,
      image_url: null,
      updated_at: '2026-12-14T10:00:00.000Z',
    },
  ];

  return { catalog, activeTaxonomyKeys, offers };
}

test('1. Extração determinística de normalized_quantity (kg→g, L→ml, multipack, un) e dietary_attributes', () => {
  assert.deepEqual(
    extractNormalizedQuantity({ clean_display_name: 'Arroz Tipo 1 5kg' }),
    { value: 5000, unit: 'g' },
  );
  assert.deepEqual(
    extractNormalizedQuantity({ clean_display_name: 'Suco de Uva Integral 1,5 L' }),
    { value: 1500, unit: 'ml' },
  );
  assert.deepEqual(
    extractNormalizedQuantity({ clean_display_name: 'Refrigerante Zero Pack 6x350ml' }),
    { value: 2100, unit: 'ml' },
  );
  assert.deepEqual(
    extractNormalizedQuantity({ clean_display_name: 'Papel Higiênico Folha Dupla 12 rolos' }),
    { value: 12, unit: 'un' },
  );
  assert.deepEqual(
    extractNormalizedQuantity({ clean_display_name: 'Leite UHT 1 Litro' }),
    { value: 1000, unit: 'ml' },
  );

  assert.deepEqual(
    extractDietaryAttributes({
      clean_display_name: 'Bebida Láctea Zero Lactose Sem Açúcar Orgânico 1L',
    }).sort(),
    ['organico', 'zero_acucar', 'zero_lactose'].sort(),
  );
  assert.deepEqual(
    extractDietaryAttributes({
      clean_display_name: 'Café Torrado e Moído Descafeinado Sem Glúten 250g',
    }).sort(),
    ['descafeinado', 'sem_gluten'].sort(),
  );
  assert.deepEqual(
    extractDietaryAttributes({ clean_display_name: 'Leite UHT Semidesnatado 1L' }),
    ['semidesnatado'],
  );
  assert.deepEqual(
    extractDietaryAttributes({ clean_display_name: 'Leite UHT Desnatado 1L' }),
    ['desnatado'],
  );

  // Filtro de kits compostos
  assert.equal(
    isCompositeKitProduct({ clean_display_name: 'Kit Café da Manhã Requeijão + Torrada' }),
    true,
  );
  assert.equal(
    isCompositeKitProduct({ clean_display_name: 'Combo Limpeza Pesada 3 Itens' }),
    true,
  );
  assert.equal(
    isCompositeKitProduct({ clean_display_name: 'Requeijão Cremoso Light 200g' }),
    false,
  );

  // Cálculo de preço unitário R$/kg, R$/L e R$/un
  assert.deepEqual(computeUnitPrice(8.5, { value: 200, unit: 'g' }), {
    unit_price: 42.5,
    unit_price_label: 'R$/kg',
  });
  assert.deepEqual(computeUnitPrice(6.0, { value: 1500, unit: 'ml' }), {
    unit_price: 4.0,
    unit_price_label: 'R$/L',
  });
  assert.deepEqual(computeUnitPrice(24.0, { value: 12, unit: 'un' }), {
    unit_price: 2.0,
    unit_price_label: 'R$/un',
  });
});

test('2. Isolamento estrito de product_type_key, prioridade de atributos (Light/Zero Lactose vs Tradicional) e size_ratio', async () => {
  const fixture = buildTestCatalogFixture();
  const store = new InMemoryProductSimilarityGraphStore(fixture);

  const res = await rebuildProductSimilarityGraph(
    { dryRun: false, nowIso: '2026-12-14T12:00:00.000Z' },
    { store },
  );

  assert.equal(res.ok, true);
  assert.equal(res.skipped_not_ready, 1);
  assert.equal(res.skipped_composite_kit, 1);
  assert.equal(res.skipped_invalid_key, 1);
  assert.equal(res.taxonomy_nodes_with_edges, 2);

  // Nenhuma aresta pode cruzar nós canônicos diferentes
  const allEdges = await store.listAllEdges();
  assert(allEdges.length > 0);
  for (const edge of allEdges) {
    const src = fixture.catalog.find((p) => p.id === edge.source_product_id);
    const tgt = fixture.catalog.find((p) => p.id === edge.target_product_id);
    assert(src && tgt);
    assert.equal(src.product_type_key, edge.product_type_key);
    assert.equal(tgt.product_type_key, edge.product_type_key);
    assert.notEqual(edge.source_product_id, edge.target_product_id);
    assert.notEqual(edge.target_product_id, 'prod_req_kit_composto');
    assert.notEqual(edge.target_product_id, 'prod_req_pending');
  }

  // Requeijão Light 200g -> primeiro substituto DEVE ser outro Requeijão Light 200g (exact_equivalent),
  // seguido por size_variant Light 400g (size_ratio = 2.0), e apenas depois attribute_fallback (Tradicional/Zero Lactose) com score <= 0.72
  const lightEdges = await store.listEdgesForSource('prod_req_light_200', 10);
  assert(lightEdges.length >= 3);
  assert.equal(lightEdges[0]?.target_product_id, 'prod_req_light_200_beta');
  assert.equal(lightEdges[0]?.relation_type, 'exact_equivalent');
  assert(lightEdges[0]!.similarity_score >= 0.85);

  const sizeVariantEdge = lightEdges.find((e) => e.target_product_id === 'prod_req_light_400_alfa');
  assert(sizeVariantEdge);
  assert.equal(sizeVariantEdge.relation_type, 'size_variant');
  assert.equal(sizeVariantEdge.size_ratio, 2);

  const fallbackTradEdge = lightEdges.find((e) => e.target_product_id === 'prod_req_trad_200_alfa');
  assert(fallbackTradEdge);
  assert.equal(fallbackTradEdge.relation_type, 'attribute_fallback');
  assert(fallbackTradEdge.similarity_score <= 0.72);
  assert(fallbackTradEdge.similarity_score < lightEdges[0]!.similarity_score);
  assert.match(fallbackTradEdge.reason_label, /atenção|versão|diferente/i);

  // Zero Lactose 200g -> primeiro substituto DEVE ser o outro Zero Lactose 200g (nunca Tradicional no topo)
  const zeroLacEdges = await store.listEdgesForSource('prod_req_zero_lac_200_alfa', 10);
  assert.equal(zeroLacEdges[0]?.target_product_id, 'prod_req_zero_lac_200_beta');
  assert.equal(zeroLacEdges[0]?.relation_type, 'exact_equivalent');
  const zeroLacToTrad = zeroLacEdges.find((e) => e.target_product_id === 'prod_req_trad_200_alfa');
  assert(zeroLacToTrad);
  assert.equal(zeroLacToTrad.relation_type, 'attribute_fallback');
  assert(zeroLacToTrad.similarity_score <= 0.72);
});

test('3. Teto máximo de 10 substitutos por source_product_id e preservação de feedback em rebuilds subsequentes', async () => {
  const catalog: SimilarityCatalogProduct[] = [];
  for (let i = 1; i <= 15; i += 1) {
    catalog.push({
      id: `prod_cafe_${i}`,
      ean: `78911110000${String(i).padStart(2, '0')}`,
      clean_display_name: `Café Torrado e Moído Tradicional Marca ${i} 500g`,
      marca: `Marca ${i}`,
      product_type_key: 'cafes__cafe_em_po',
      catalog_status: 'ready',
    });
  }

  const store = new InMemoryProductSimilarityGraphStore({
    catalog,
    activeTaxonomyKeys: ['cafes__cafe_em_po'],
  });

  await rebuildProductSimilarityGraph({ dryRun: false }, { store });

  const edgesForFirst = await store.listEdgesForSource('prod_cafe_1', 20);
  assert.equal(edgesForFirst.length, 10, 'Deve respeitar estritamente o teto de Top 10 por produto origem');

  // Registra feedback positivo em uma aresta e garante preservação após rebuild
  const chosenTarget = edgesForFirst[0]!.target_product_id;
  const edgeId = buildSimilarityEdgeDocId('prod_cafe_1', chosenTarget);
  const scoreBefore = edgesForFirst[0]!.similarity_score;

  await recordSimilarityEdgeFeedback(
    { sourceProductId: 'prod_cafe_1', targetProductId: chosenTarget, action: 'accepted' },
    { store },
  );
  await recordSimilarityEdgeFeedback(
    { sourceProductId: 'prod_cafe_1', targetProductId: chosenTarget, action: 'accepted' },
    { store },
  );

  const edgeAfterFb = await store.getEdge(edgeId);
  assert(edgeAfterFb);
  assert.equal(edgeAfterFb.feedback.accepted, 2);
  assert.equal(edgeAfterFb.feedback.rejected, 0);
  assert(edgeAfterFb.similarity_score >= scoreBefore);

  // Rebuild idempotente deve preservar feedback.accepted = 2
  const rebuild2 = await rebuildProductSimilarityGraph({ dryRun: false }, { store });
  assert(rebuild2.feedback_preserved_count >= 1);
  const edgeAfterRebuild = await store.getEdge(edgeId);
  assert(edgeAfterRebuild);
  assert.equal(edgeAfterRebuild.feedback.accepted, 2);
  assert.equal(edgeAfterRebuild.feedback.rejected, 0);
});

test('4. GET /api/products/similar exige Bearer Firebase ID Token e retorna ofertas enriquecidas com R$/kg', async () => {
  const fixture = buildTestCatalogFixture();
  const store = new InMemoryProductSimilarityGraphStore(fixture);
  await rebuildProductSimilarityGraph({ dryRun: false }, { store });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/products',
    createUserProductSimilarityRouter({
      store,
      verifyFirebaseIdToken: async (token) =>
        token === 'valid-mobile-token' ? { uid: 'uid_mobile_1', email: 'user@example.com' } : null,
    }),
  );

  await withExpressServer(app, async (baseUrl) => {
    // Sem token -> 401
    const unauthRes = await fetch(`${baseUrl}/api/products/similar?product_id=prod_req_light_200`);
    assert.equal(unauthRes.status, 401);

    // Token inválido -> 401
    const badTokRes = await fetch(`${baseUrl}/api/products/similar?product_id=prod_req_light_200`, {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    assert.equal(badTokRes.status, 401);

    // Consulta por EAN autenticado -> 200 com ofertas ativas e R$/kg
    const okRes = await fetch(`${baseUrl}/api/products/similar?ean=7890001000011&limit=4`, {
      headers: { Authorization: 'Bearer valid-mobile-token' },
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as {
      ok: boolean;
      source_product: { id: string; normalized_quantity: { value: number; unit: string } };
      items: Array<{
        target_product_id: string;
        relation_type: string;
        similarity_score: number;
        size_ratio: number | null;
        best_offer: { rede: string; effective_price: number; unit_price: number; unit_price_label: string } | null;
      }>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.source_product.id, 'prod_req_light_200');
    assert.deepEqual(body.source_product.normalized_quantity, { value: 200, unit: 'g' });
    assert(body.items.length >= 2);

    // Ordenação decrescente por similarity_score
    for (let i = 1; i < body.items.length; i += 1) {
      assert(body.items[i - 1]!.similarity_score >= body.items[i]!.similarity_score);
    }

    // Oferta ativa de R$ 8,50 / 200g => R$ 42,50/kg
    const firstItem = body.items[0]!;
    assert.equal(firstItem.target_product_id, 'prod_req_light_200_beta');
    assert(firstItem.best_offer);
    assert.equal(firstItem.best_offer.rede, 'Mambo');
    assert.equal(firstItem.best_offer.unit_price, 42.5);
    assert.equal(firstItem.best_offer.unit_price_label, 'R$/kg');

    // Oferta indisponível não deve aparecer
    const tradItem = body.items.find((i) => i.target_product_id === 'prod_req_trad_200_alfa');
    if (tradItem) {
      assert.equal(tradItem.best_offer, null);
    }
  });
});

test('5. POST /api/core/user-signal aceita similar_accepted/similar_rejected sem modificar global_products_catalog', async () => {
  const fixture = buildTestCatalogFixture();
  const store = new InMemoryProductSimilarityGraphStore(fixture);
  await rebuildProductSimilarityGraph({ dryRun: false }, { store });

  const catalogBeforeSnapshot = JSON.stringify(Array.from(store.catalog.entries()));
  const edgeId = buildSimilarityEdgeDocId('prod_req_light_200', 'prod_req_light_200_beta');
  const edgeBefore = await store.getEdge(edgeId);
  assert(edgeBefore);

  const app = express();
  app.use(express.json());
  app.use(
    '/api/core',
    createCoreHttpRouter({
      similarityGraphStore: store,
      verifyFirebaseIdToken: async (token) =>
        token === 'user-token-abc' ? { uid: 'uid_alice' } : null,
    }),
  );

  await withExpressServer(app, async (baseUrl) => {
    // Rejeita 403 se uid do payload não bater com o token
    const mismatchRes = await fetch(`${baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer user-token-abc',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        uid: 'uid_other',
        event: 'similar_accepted',
        source_product_id: 'prod_req_light_200',
        target_product_id: 'prod_req_light_200_beta',
      }),
    });
    assert.equal(mismatchRes.status, 403);

    // Aceita similar_rejected do próprio usuário e ajusta score para baixo
    const rejectRes = await fetch(`${baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer user-token-abc',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        uid: 'uid_alice',
        event: 'similar_rejected',
        source_product_id: 'prod_req_light_200',
        target_product_id: 'prod_req_light_200_beta',
      }),
    });
    assert.equal(rejectRes.status, 202);
    const rejectJson = (await rejectRes.json()) as {
      ok: boolean;
      data: {
        found_existing_edge: boolean;
        feedback: { accepted: number; rejected: number };
        similarity_score: number;
      };
    };
    assert.equal(rejectJson.ok, true);
    assert.equal(rejectJson.data.found_existing_edge, true);
    assert.equal(rejectJson.data.feedback.rejected, 1);
    assert(rejectJson.data.similarity_score < edgeBefore.similarity_score);

    // Aceita similar_accepted e incrementa accepted
    const acceptRes = await fetch(`${baseUrl}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer user-token-abc',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        uid: 'uid_alice',
        event: 'similar_accepted',
        source_product_id: 'prod_req_light_200',
        target_product_id: 'prod_req_light_200_beta',
      }),
    });
    assert.equal(acceptRes.status, 202);
    const acceptJson = (await acceptRes.json()) as {
      ok: boolean;
      data: { feedback: { accepted: number; rejected: number } };
    };
    assert.equal(acceptJson.data.feedback.accepted, 1);
    assert.equal(acceptJson.data.feedback.rejected, 1);
  });

  // Garantia absoluta: global_products_catalog permanece 100% intacto
  assert.equal(JSON.stringify(Array.from(store.catalog.entries())), catalogBeforeSnapshot);
});

test('6. POST /api/admin/similarity-graph/rebuild exige super_admin RBAC e suporta fila pipeline_jobs + daily pipeline', async () => {
  const fixture = buildTestCatalogFixture();
  const store = new InMemoryProductSimilarityGraphStore(fixture);
  const queueStore = new InMemoryZeroTouchQueueStore();

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminSimilarityGraphRouter({
      apiToken: 'admin-secret-token',
      store,
      zeroTouchQueueStore: queueStore,
      listAdminUsers: async () => [
        { email: 'super@recompra.app', role: 'super_admin', active: true },
        { email: 'curador@recompra.app', role: 'curador', active: true },
      ],
    }),
  );

  await withExpressServer(app, async (baseUrl) => {
    // Sem Bearer -> 401
    const noAuth = await fetch(`${baseUrl}/api/admin/similarity-graph/rebuild`, { method: 'POST' });
    assert.equal(noAuth.status, 401);

    // Curador -> 403 (restrito estritamente a super_admin)
    const curadorRes = await fetch(`${baseUrl}/api/admin/similarity-graph/rebuild`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-secret-token',
        'X-Admin-Email': 'curador@recompra.app',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dry_run: true }),
    });
    assert.equal(curadorRes.status, 403);

    // Super admin -> 200 rebuild direto
    const directRes = await fetch(`${baseUrl}/api/admin/similarity-graph/rebuild`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-secret-token',
        'X-Admin-Email': 'super@recompra.app',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dry_run: false }),
    });
    assert.equal(directRes.status, 200);
    const directBody = (await directRes.json()) as {
      ok: boolean;
      edges_created_or_updated: number;
    };
    assert.equal(directBody.ok, true);
    assert(directBody.edges_created_or_updated > 0);

    // Super admin com enqueue: true -> 202 e drena via pipeline_jobs
    const enqueueRes = await fetch(`${baseUrl}/api/admin/similarity-graph/rebuild`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-secret-token',
        'X-Admin-Email': 'super@recompra.app',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ enqueue: true }),
    });
    assert.equal(enqueueRes.status, 202);
    const enqueueBody = (await enqueueRes.json()) as {
      ok: boolean;
      enqueued: boolean;
      job_id: string;
      job_type: string;
    };
    assert.equal(enqueueBody.enqueued, true);
    assert.equal(enqueueBody.job_id, SIMILARITY_GRAPH_JOB_ID);
    assert.equal(enqueueBody.job_type, 'similarity_graph_rebuild');
  });

  // Drena o job enfileirado via drainZeroTouchQueue
  const drainRes = await drainZeroTouchQueue(
    { force: true, limit: 10 },
    { queueStore, similarityGraphStore: store },
  );
  assert.equal(drainRes.completed_count, 1);
  assert.equal(drainRes.jobs[0]?.job_type, 'similarity_graph_rebuild');
  assert((drainRes.jobs[0]?.summary?.similarity_graph_edges ?? 0) > 0);

  // Verifica acoplamento idempotente no daily pipeline (masterPipelineOrchestrator)
  const pipelineStore = new InMemoryPipelineOrchestratorStore();
  const runRecord = await runFullPipeline(
    { trigger: 'daily_cron' },
    {
      pipelineStore,
      zeroTouchQueueStore: new InMemoryZeroTouchQueueStore(),
      similarityGraphStore: store,
      stageExecutors: {
        1: async () => ({
          synced_at: '2026-12-14T07:00:00.000Z',
          total_networks: 0,
          succeeded: 0,
          cached_fallback: 0,
          browser_fallback_needed: 0,
          failed: 0,
          results: [],
        }),
        2: async () => ({
          ok: true,
          dryRun: false,
          totalScanned: 0,
          duplicateGroupsCount: 0,
          mergedCount: 0,
          updatedDeparaRefs: 0,
          updatedShoppingListRefs: 0,
          groups: [],
        }),
        3: async ({ force }) => ({
          processedInBatch: 0,
          totalTarget: 0,
          nextOffset: 0,
          done: true,
          model: 'gemini-3.5-flash-lite',
          force,
          stats: {
            enriched: 0,
            mappedDepartments: 0,
            skippedIdempotent: 0,
            preservedManual: 0,
            failed: 0,
          },
          queueSummary: {
            totalNodes: 0,
            alreadyEnriched: 0,
            preservedManual: 0,
          },
          sampleErrors: [],
        }),
        4: async () => ({
          ok: true,
          total_scanned: 0,
          total_eligible: 0,
          total_processed: 0,
          eans_recovered: 0,
          enriched_commercial: 0,
          open_food_facts_enriched: 0,
          store_catalog_enriched: 0,
          weighable_skipped: 0,
          manual_preserved: 0,
          already_complete_skipped: 0,
          no_match_count: 0,
          remaining_eligible: 0,
          outcomes: [],
        }),
        5: async () => ({
          audit: {
            ok: true,
            mode: 'audit_existing',
            total_audited: 0,
            kept_count: 0,
            cleared_count: 0,
            manual_skipped: 0,
            cleared_items: [],
          },
          sessions: {
            ok: true,
            dry_run: false,
            uid_filter: null,
            sessions_scanned: 0,
            closed_sessions_processed: 0,
            skipped_legacy_sessions: 0,
            confirmed_items_scanned: 0,
            substitutes_scanned: 0,
            depara_upserted: 0,
            depara_unchanged: 0,
            skipped_orphans: 0,
            skipped_non_partner: 0,
            skipped_quality_gate: 0,
            taxonomy_paths_incorporated: 0,
            taxonomy_paths_already_present: 0,
            taxonomy_manual_preserved: 0,
            tree_paths_incorporated: 0,
            duration_ms: 1,
          },
        }),
      },
    },
  );
  assert.equal(runRecord.status, 'ok');
  assert.equal(runRecord.summary.similarity_graph_nodes, 2);
  assert(Number(runRecord.summary.similarity_graph_edges) > 0);
});
