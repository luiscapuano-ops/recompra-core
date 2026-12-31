import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { createDiscoveryGraphRouter } from '../functions/discoveryGraphRoutes.ts';
import { createUserProductSimilarityRouter } from '../functions/productSimilarityRoutes.ts';
import {
  extractHouseholdDiscoveryRestrictions,
  getInterestRecommendationsForStore,
  getOccasionCandidatesByTaxonomy,
  InMemoryDiscoveryGraphStore,
  invalidateDiscoveryGraphCaches,
  listActiveDiscoveryTaxonomyNodes,
  normalizeCanonicalInterestId,
  parseMarketPriceCacheDocument,
  resolveCanonicalTaxonomyKey,
  resolveInterestTaxonomyMapping,
  type DiscoveryCatalogBoostSignal,
  type DiscoveryTaxonomyNode,
  type StoreSkuIndexRawRecord,
} from './discoveryGraphService.ts';
import type {
  MarketCacheOfferRecord,
  ProductSimilarityEdgeDoc,
  SimilarityCatalogProduct,
} from './productSimilarityGraphService.ts';

async function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Falha ao obter porta do servidor de teste.');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function buildFixtureStore(): InMemoryDiscoveryGraphStore {
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      display_name: 'Cerveja Artesanal IPA',
      category: 'Bebidas',
      subcategoria: 'Cervejas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'queijos__queijo_azul',
      display_name: 'Queijo Azul',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'carnes_bovinas__cortes_churrasco',
      display_name: 'Cortes de Churrasco',
      category: 'Açougue e peixaria',
      subcategoria: 'Carnes Bovinas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
  ];

  const catalog: SimilarityCatalogProduct[] = [
    {
      id: '7890001000001',
      ean: '7890001000001',
      clean_display_name: 'Cerveja IPA Artesanal Lata 473ml',
      marca: 'Cervejaria Alfa',
      tamanho: '473ml',
      image_url: 'https://cdn.example.com/ipa-alfa-473.jpg',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
    },
    {
      id: '7890001000002',
      ean: '7890001000002',
      clean_display_name: 'Cerveja IPA Puro Malte Lata 473ml',
      marca: 'Cervejaria Beta',
      tamanho: '473ml',
      image_url: 'https://cdn.example.com/ipa-beta-473.jpg',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
    },
    {
      id: '7890001000003',
      ean: '7890001000003',
      clean_display_name: 'Cerveja Session IPA Lata 350ml',
      marca: 'Cervejaria Gama',
      tamanho: '350ml',
      image_url: 'https://cdn.example.com/ipa-gama-350.jpg',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
    },
    {
      id: '7890001000004',
      ean: '7890001000004',
      clean_display_name: 'Cerveja Double IPA Garrafa 500ml',
      marca: 'Cervejaria Delta',
      tamanho: '500ml',
      image_url: 'https://cdn.example.com/ipa-delta-500.jpg',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
    },
    // Queijos (para testar fallback sem histórico + perfilMarcaPreco)
    {
      id: '7890002000001',
      ean: '7890002000001',
      clean_display_name: 'Queijo Gorgonzola Tradicional 200g',
      marca: 'Laticínio Econômico',
      tamanho: '200g',
      image_url: 'https://cdn.example.com/queijo-eco-200.jpg',
      product_type_key: 'queijos__queijo_azul',
    },
    {
      id: '7890002000002',
      ean: '7890002000002',
      clean_display_name: 'Queijo Gorgonzola Reserva 200g',
      marca: 'Laticínio Reserva',
      tamanho: '200g',
      image_url: 'https://cdn.example.com/queijo-res-200.jpg',
      product_type_key: 'queijos__queijo_azul',
    },
    {
      id: '7890002000003',
      ean: '7890002000003',
      clean_display_name: 'Queijo Azul Sem Foto 200g',
      marca: 'Laticínio Sem Foto',
      tamanho: '200g',
      image_url: null,
      product_type_key: 'queijos__queijo_azul',
    },
  ];

  const edges: ProductSimilarityEdgeDoc[] = [
    // Arestas a partir da semente histórica do usuário (7890001000001)
    {
      id: '7890001000001__7890001000002',
      source_product_id: '7890001000001',
      target_product_id: '7890001000002',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      relation_type: 'exact_equivalent',
      similarity_score: 0.94,
      base_similarity_score: 0.94,
      size_ratio: 1,
      reason_label: 'Mesma categoria e embalagem equivalente (473ml)',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 3, rejected: 0 },
      updated_at: '2026-12-16T07:00:00.000Z',
    },
    {
      id: '7890001000001__7890001000003',
      source_product_id: '7890001000001',
      target_product_id: '7890001000003',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      relation_type: 'size_variant',
      similarity_score: 0.81,
      base_similarity_score: 0.81,
      size_ratio: 0.74,
      reason_label: 'Variante de tamanho (350ml vs 473ml)',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T07:00:00.000Z',
    },
    // Aresta entre outros produtos (7890001000004 só tem estoque no St. Marche, NÃO no Mambo)
    {
      id: '7890001000001__7890001000004',
      source_product_id: '7890001000001',
      target_product_id: '7890001000004',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      relation_type: 'exact_equivalent',
      similarity_score: 0.97,
      base_similarity_score: 0.97,
      size_ratio: 1.05,
      reason_label: 'Mesma categoria e embalagem equivalente (500ml)',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T07:00:00.000Z',
    },
    {
      id: '7890001000002__7890001000001',
      source_product_id: '7890001000002',
      target_product_id: '7890001000001',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      relation_type: 'exact_equivalent',
      similarity_score: 0.92,
      base_similarity_score: 0.92,
      size_ratio: 1,
      reason_label: 'Mesma categoria e embalagem equivalente (473ml)',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T07:00:00.000Z',
    },
    // Queijos (mesmo score base para validar desempate por perfilMarcaPreco no fallback)
    {
      id: '7890002000002__7890002000001',
      source_product_id: '7890002000002',
      target_product_id: '7890002000001',
      product_type_key: 'queijos__queijo_azul',
      relation_type: 'exact_equivalent',
      similarity_score: 0.88,
      base_similarity_score: 0.88,
      size_ratio: 1,
      reason_label: 'Mesma categoria e embalagem equivalente (200g)',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T07:00:00.000Z',
    },
    {
      id: '7890002000001__7890002000002',
      source_product_id: '7890002000001',
      target_product_id: '7890002000002',
      product_type_key: 'queijos__queijo_azul',
      relation_type: 'exact_equivalent',
      similarity_score: 0.88,
      base_similarity_score: 0.88,
      size_ratio: 1,
      reason_label: 'Mesma categoria e embalagem equivalente (200g)',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T07:00:00.000Z',
    },
    {
      id: '7890002000001__7890002000003',
      source_product_id: '7890002000001',
      target_product_id: '7890002000003',
      product_type_key: 'queijos__queijo_azul',
      relation_type: 'exact_equivalent',
      similarity_score: 0.91,
      base_similarity_score: 0.91,
      size_ratio: 1,
      reason_label: 'Mesma categoria e embalagem equivalente (200g)',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T07:00:00.000Z',
    },
  ];

  const offers: MarketCacheOfferRecord[] = [
    // Cervejas no Mambo (0001, 0002, 0003 disponíveis; 0004 NÃO existe no Mambo!)
    {
      id: 'mambo__7890001000001',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7890001000001',
      sku: '1001',
      product_id: '7890001000001',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      effective_price: 11.9,
      regular_price: 13.9,
      discount_percent: 14,
      available: true,
      unit: 'un',
      source_url: 'https://www.mambo.com.br/p/1001',
      image_url: 'https://cdn.example.com/ipa-alfa-473.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'mambo__7890001000002',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7890001000002',
      sku: '1002',
      product_id: '7890001000002',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      effective_price: 10.5,
      regular_price: 12.0,
      discount_percent: 13,
      available: true,
      unit: 'un',
      source_url: 'https://www.mambo.com.br/p/1002',
      image_url: 'https://cdn.example.com/ipa-beta-473.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'mambo__7890001000003',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7890001000003',
      sku: '1003',
      product_id: '7890001000003',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      effective_price: 8.9,
      regular_price: 8.9,
      discount_percent: 0,
      available: true,
      unit: 'un',
      source_url: 'https://www.mambo.com.br/p/1003',
      image_url: 'https://cdn.example.com/ipa-gama-350.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    // 0004 só disponível no St. Marche
    {
      id: 'stmarche__7890001000004',
      rede: 'St. Marche',
      rede_slug: 'stmarche',
      gtin: '7890001000004',
      sku: '2004',
      product_id: '7890001000004',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      effective_price: 18.9,
      regular_price: 18.9,
      discount_percent: 0,
      available: true,
      unit: 'un',
      source_url: 'https://www.marche.com.br/p/2004',
      image_url: 'https://cdn.example.com/ipa-delta-500.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    // Queijos no Mambo (0001 mais barato: R$ 15,90; 0002 premium: R$ 34,90; 0003 sem foto)
    {
      id: 'mambo__7890002000001',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7890002000001',
      sku: '3001',
      product_id: '7890002000001',
      product_type_key: 'queijos__queijo_azul',
      effective_price: 15.9,
      regular_price: 17.9,
      discount_percent: 11,
      available: true,
      unit: 'un',
      source_url: 'https://www.mambo.com.br/p/3001',
      image_url: 'https://cdn.example.com/queijo-eco-200.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'mambo__7890002000002',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7890002000002',
      sku: '3002',
      product_id: '7890002000002',
      product_type_key: 'queijos__queijo_azul',
      effective_price: 34.9,
      regular_price: 34.9,
      discount_percent: 0,
      available: true,
      unit: 'un',
      source_url: 'https://www.mambo.com.br/p/3002',
      image_url: 'https://cdn.example.com/queijo-res-200.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'mambo__7890002000003',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7890002000003',
      sku: '3003',
      product_id: '7890002000003',
      product_type_key: 'queijos__queijo_azul',
      effective_price: 19.9,
      regular_price: 19.9,
      discount_percent: 0,
      available: true,
      unit: 'un',
      source_url: 'https://www.mambo.com.br/p/3003',
      image_url: null,
      updated_at: '2026-12-16T08:00:00.000Z',
    },
  ];

  return new InMemoryDiscoveryGraphStore({
    taxonomyNodes,
    catalog,
    edges,
    offers,
    userContexts: [
      {
        uid: 'user_economico',
        brand_price_preference: 'Mais barato',
        history_skus: [
          {
            product_id: '7890001000001',
            ean: '7890001000001',
            product_type_key: 'cervejas__cerveja_artesanal_ipa',
            display_name: 'Cerveja IPA Artesanal Lata 473ml',
            purchase_count: 4,
          },
        ],
      },
      {
        uid: 'user_marcas',
        brand_price_preference: 'Marcas favoritas',
        history_skus: [],
      },
    ],
  });
}

test('parseMarketPriceCacheDocument suporta tanto formato plano quanto aninhado das 4 redes e descarta indisponíveis', () => {
  const nestedParsed = parseMarketPriceCacheDocument('q_teste_cep_04711030', {
    mambo: {
      available: true,
      effective_price: 12.9,
      regular_price: 15.9,
      ean: '7891111111111',
      sku: '111',
      imageUrl: 'https://cdn.example.com/mambo.jpg',
      productUrl: 'https://www.mambo.com.br/p/111',
    },
    paoDeAcucar: {
      available: true,
      price: 14.5,
      ean: '7891111111111',
      sku: '222',
      imageUrl: 'https://cdn.example.com/pda.jpg',
    },
    naturalDaTerra: {
      available: false,
      price: 0,
      indisponivel: true,
    },
  });

  assert.equal(nestedParsed.length, 2);
  assert.deepEqual(
    nestedParsed.map((o) => o.rede_slug).sort(),
    ['mambo', 'paodeacucar'],
  );
  assert.equal(nestedParsed.find((o) => o.rede_slug === 'mambo')?.discount_percent, 19);

  const flatParsed = parseMarketPriceCacheDocument('stmarche__7892222222222', {
    rede_slug: 'stmarche',
    available: true,
    effective_price: 22.4,
    regular_price: 22.4,
    gtin: '7892222222222',
    image_url: 'https://cdn.example.com/stmarche.jpg',
  });
  assert.equal(flatParsed.length, 1);
  assert.equal(flatParsed[0]?.rede_slug, 'stmarche');
  assert.equal(flatParsed[0]?.effective_price, 22.4);
});

test('getOccasionCandidatesByTaxonomy ordena estritamente por similarity_score desc e prioriza histórico do usuário', async () => {
  invalidateDiscoveryGraphCaches();
  const store = buildFixtureStore();

  const result = await getOccasionCandidatesByTaxonomy(
    {
      productTypeKeys: ['cervejas__cerveja_artesanal_ipa'],
      uid: 'user_economico',
      limitPerNode: 20,
    },
    { store },
  );

  assert.equal(result.ok, true);
  assert.equal(result.nodes.length, 1);
  const node = result.nodes[0]!;
  assert.equal(node.has_user_history, true);
  assert.equal(node.candidates.length, 4);

  // Ordenação estritamente decrescente por similarity_score
  for (let i = 1; i < node.candidates.length; i++) {
    assert.ok(
      node.candidates[i - 1]!.similarity_score >= node.candidates[i]!.similarity_score,
      `Esperado score decrescente na posição ${i}`,
    );
  }

  // O SKU histórico da casa (0001: 1.0) vem no topo, seguido pelos 3 vizinhos diretos (0004: 0.97, 0002: 0.94, 0003: 0.81)
  assert.equal(node.candidates[0]?.product_id, '7890001000001');
  assert.equal(node.candidates[0]?.similarity_score, 1);
  assert.equal(node.candidates[0]?.matched_from_history, true);
  assert.equal(node.candidates[1]?.product_id, '7890001000004');
  assert.equal(node.candidates[1]?.matched_from_history, true);
  assert.equal(node.candidates[2]?.product_id, '7890001000002');
  assert.equal(node.candidates[2]?.matched_from_history, true);
  assert.equal(node.candidates[3]?.product_id, '7890001000003');
  assert.equal(node.candidates[3]?.matched_from_history, true);
  assert.ok(node.candidates[2]?.pack_size?.includes('473'));
});

test('getInterestRecommendationsForStore filtra estritamente pela loja escolhida, calcula R$/L e exclui itens já no carrinho', async () => {
  const store = buildFixtureStore();

  // Loja Mambo: 0004 (score 0.97) só existe no St. Marche -> NÃO pode aparecer!
  // 0002 está no carrinho via excludeEans -> NÃO pode aparecer!
  const mamboRes = await getInterestRecommendationsForStore(
    {
      uid: 'user_economico',
      interests: ['cervejas'],
      store: 'mambo',
      excludeEans: ['7890001000002'],
      limitPerInterest: 8,
    },
    { store },
  );

  assert.equal(mamboRes.ok, true);
  assert.equal(mamboRes.store, 'mambo');
  assert.equal(mamboRes.interests.length, 1);
  const cervejasBucket = mamboRes.interests[0]!;
  assert.equal(cervejasBucket.canonical_interest_id, 'cervejas_especiais');
  assert.equal(cervejasBucket.used_user_history, true);

  const ids = cervejasBucket.items.map((i) => i.product_id);
  assert.ok(!ids.includes('7890001000004'), 'Item disponível apenas no St. Marche não pode vazar no Mambo');
  assert.ok(!ids.includes('7890001000002'), 'Item já no carrinho (excludeEans) deve ser excluído');
  assert.ok(ids.includes('7890001000003'), 'Vizinho histórico disponível no Mambo deve aparecer');

  const item3 = cervejasBucket.items.find((i) => i.product_id === '7890001000003')!;
  assert.equal(item3.store_offer.store, 'mambo');
  assert.equal(item3.store_offer.effective_price, 8.9);
  assert.equal(item3.store_offer.unit_price_label, 'R$/L');
  assert.ok(item3.store_offer.unit_price && item3.store_offer.unit_price > 25);
  assert.equal(item3.recommendation_source, 'user_history_graph');

  // Excluindo também via excludeProductIds
  const excludedByIdRes = await getInterestRecommendationsForStore(
    {
      uid: 'user_economico',
      interests: ['cervejas'],
      store: 'mambo',
      excludeProductIds: ['7890001000003', '7890001000002', '7890001000001'],
      limitPerInterest: 8,
    },
    { store },
  );
  assert.equal(excludedByIdRes.interests[0]?.items.length, 0);

  // Trocando a loja para St. Marche -> 0004 aparece com preço exato do St. Marche!
  const stMarcheRes = await getInterestRecommendationsForStore(
    {
      uid: 'user_economico',
      interests: ['cervejas'],
      store: 'stmarche',
      limitPerInterest: 8,
    },
    { store },
  );
  assert.deepEqual(
    stMarcheRes.interests[0]?.items.map((i) => i.product_id),
    ['7890001000004'],
  );
  assert.equal(stMarcheRes.interests[0]?.items[0]?.store_offer.effective_price, 18.9);
  assert.equal(stMarcheRes.interests[0]?.items[0]?.store_offer.unit_price_label, 'R$/L');
});

test('getInterestRecommendationsForStore aplica fallback sem histórico compatível com perfilMarcaPreco e exige foto real', async () => {
  const store = buildFixtureStore();

  // Usuário sem histórico em queijos_frios com perfil "Mais barato"
  const ecoRes = await getInterestRecommendationsForStore(
    {
      uid: 'user_economico',
      interests: ['queijos_frios'],
      store: 'mambo',
      limitPerInterest: 6,
    },
    { store },
  );
  const ecoItems = ecoRes.interests[0]!.items;
  assert.equal(ecoRes.interests[0]?.used_user_history, false);
  // 0003 não tem foto real -> obrigatoriamente filtrado fora!
  assert.ok(!ecoItems.some((i) => i.product_id === '7890002000003'));
  assert.equal(ecoItems.length, 2);
  // Mais barato (0001, R$ 15,90) vence sobre o reserva (0002, R$ 34,90)
  assert.equal(ecoItems[0]?.product_id, '7890002000001');
  assert.equal(ecoItems[0]?.recommendation_source, 'taxonomy_graph_fallback');
  assert.equal(ecoItems[0]?.store_offer.unit_price_label, 'R$/kg');
  assert.ok(ecoItems[0]!.similarity_score > ecoItems[1]!.similarity_score);

  // Usuário sem histórico em queijos_frios com perfil "Marcas favoritas"
  const premiumRes = await getInterestRecommendationsForStore(
    {
      uid: 'user_marcas',
      interests: ['queijos_frios'],
      store: 'mambo',
      limitPerInterest: 6,
    },
    { store },
  );
  const premItems = premiumRes.interests[0]!.items;
  assert.equal(premItems.length, 2);
  // Seleção destaque/superior (0002) vence sobre o econômico (0001)
  assert.equal(premItems[0]?.product_id, '7890002000002');
  assert.ok(premItems[0]!.similarity_score > premItems[1]!.similarity_score);
});

test('Rotas HTTP /api/discovery/* e /api/products/by-taxonomy exigem autenticação, bloqueiam user_id cruzado (403) e respondem contratos completos', async () => {
  invalidateDiscoveryGraphCaches();
  const store = buildFixtureStore();
  const app = express();
  app.use(express.json());

  const verifyFirebaseIdToken = async (token: string) =>
    token === 'valid-token-eco' ? { uid: 'user_economico', email: 'eco@recompra.app' } : null;

  app.use(
    '/api/discovery',
    createDiscoveryGraphRouter({
      store,
      verifyFirebaseIdToken,
    }),
  );
  app.use(
    '/api/products',
    createUserProductSimilarityRouter({
      discoveryStore: store,
      verifyFirebaseIdToken,
    }),
  );

  const server = await startTestServer(app);
  try {
    // 1. Sem token -> 401
    const unauthTax = await fetch(`${server.baseUrl}/api/discovery/taxonomy-nodes`);
    assert.equal(unauthTax.status, 401);

    // 2. GET /api/discovery/taxonomy-nodes autenticado retorna nós ativos enxutos
    const taxRes = await fetch(`${server.baseUrl}/api/discovery/taxonomy-nodes`, {
      headers: { Authorization: 'Bearer valid-token-eco' },
    });
    assert.equal(taxRes.status, 200);
    const taxJson = (await taxRes.json()) as {
      ok: boolean;
      total: number;
      nodes: DiscoveryTaxonomyNode[];
    };
    assert.equal(taxJson.ok, true);
    assert.equal(taxJson.total, 3);

    // 3. POST /api/discovery/occasion-candidates com user_id de outro usuário -> 403
    const crossUserOcc = await fetch(`${server.baseUrl}/api/discovery/occasion-candidates`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-token-eco',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        product_type_keys: ['cervejas__cerveja_artesanal_ipa'],
        user_id: 'outro_usuario',
      }),
    });
    assert.equal(crossUserOcc.status, 403);

    // 4. POST /api/discovery/occasion-candidates válido -> 200 ordenado por similarity_score desc
    const occRes = await fetch(`${server.baseUrl}/api/discovery/occasion-candidates`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-token-eco',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        product_type_keys: ['cervejas__cerveja_artesanal_ipa'],
        limit_per_node: 10,
      }),
    });
    assert.equal(occRes.status, 200);
    const occJson = (await occRes.json()) as { ok: boolean; total_candidates: number };
    assert.equal(occJson.ok, true);
    assert.equal(occJson.total_candidates, 4);

    // 5. GET /api/products/by-taxonomy autenticado -> 200
    const byTaxRes = await fetch(
      `${server.baseUrl}/api/products/by-taxonomy?product_type_key=cervejas__cerveja_artesanal_ipa`,
      { headers: { Authorization: 'Bearer valid-token-eco' } },
    );
    assert.equal(byTaxRes.status, 200);
    const byTaxJson = (await byTaxRes.json()) as { ok: boolean; total_candidates: number };
    assert.equal(byTaxJson.ok, true);
    assert.equal(byTaxJson.total_candidates, 4);

    // 6. POST /api/discovery/interest-recommendations com loja inválida -> 400
    const badStoreRes = await fetch(`${server.baseUrl}/api/discovery/interest-recommendations`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-token-eco',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        interests: ['cervejas'],
        store: 'rede_inexistente',
      }),
    });
    assert.equal(badStoreRes.status, 400);

    // 7. POST /api/discovery/interest-recommendations válido -> 200 filtrado por Mambo
    const intRes = await fetch(`${server.baseUrl}/api/discovery/interest-recommendations`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-token-eco',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        interests: ['cervejas', 'queijos_frios'],
        store: 'mambo',
        exclude_eans: ['7890001000002'],
        limit_per_interest: 4,
      }),
    });
    assert.equal(intRes.status, 200);
    const intJson = (await intRes.json()) as {
      ok: boolean;
      store: string;
      interests: Array<{ canonical_interest_id: string; items: Array<{ product_id: string }> }>;
    };
    assert.equal(intJson.ok, true);
    assert.equal(intJson.store, 'mambo');
    assert.equal(intJson.interests.length, 2);

    // 8. Auxiliares de mapeamento conceitual e listagem ativa
    const listed = await listActiveDiscoveryTaxonomyNodes({ store });
    assert.equal(listed.total, 3);
    const mapped = resolveInterestTaxonomyMapping('churrasco', listed.nodes);
    assert.deepEqual(mapped.taxonomy_keys, ['carnes_bovinas__cortes_churrasco']);
  } finally {
    await server.close();
  }
});

test('queijos_frios exclui itens básicos de rotina (requeijão, cream cheese, creme de ricota) e categorias invasoras (padaria/pães)', async () => {
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'queijos__queijo_azul',
      display_name: 'Queijo Azul',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'queijos__queijo_cottage_burrata',
      display_name: 'Burrata / Cottage',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'frios_embutidos_e_pates__salame',
      display_name: 'Salame',
      category: 'Frios e laticínios',
      subcategoria: 'Frios',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'frios_embutidos_e_pates__presunto_cru',
      display_name: 'Presunto Cru',
      category: 'Frios e laticínios',
      subcategoria: 'Frios',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    // Nós básicos / invasores que NÃO podem entrar em queijos_frios
    {
      product_type_key: 'queijos_cremosos__requeijao',
      display_name: 'Requeijão',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos Cremosos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'queijos_cremosos__cream_cheese',
      display_name: 'Cream Cheese',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos Cremosos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'queijos_cremosos__creme_de_ricota',
      display_name: 'Creme de Ricota',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos Cremosos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'queijos__queijo_mussarela',
      display_name: 'Queijo Mussarela',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'paes__pao_frances',
      display_name: 'Pão Francês / Filão',
      category: 'Padaria',
      subcategoria: 'Pães',
      storage_location: 'Despensa/Armário',
      functional_family: null,
    },
    {
      product_type_key: 'padaria__bolo',
      display_name: 'Bolo',
      category: 'Padaria',
      subcategoria: 'Padaria',
      storage_location: 'Despensa/Armário',
      functional_family: null,
    },
  ];

  const mapping = resolveInterestTaxonomyMapping('queijos_frios', taxonomyNodes);
  assert.deepEqual(mapping.taxonomy_keys.sort(), [
    'frios_embutidos_e_pates__presunto_cru',
    'frios_embutidos_e_pates__salame',
    'queijos__queijo_azul',
    'queijos__queijo_cottage_burrata',
  ]);
  assert.ok(!mapping.taxonomy_keys.includes('queijos_cremosos__requeijao'));
  assert.ok(!mapping.taxonomy_keys.includes('queijos_cremosos__cream_cheese'));
  assert.ok(!mapping.taxonomy_keys.includes('queijos_cremosos__creme_de_ricota'));
  assert.ok(!mapping.taxonomy_keys.includes('queijos__queijo_mussarela'));
  assert.ok(!mapping.taxonomy_keys.includes('paes__pao_frances'));
  assert.ok(!mapping.taxonomy_keys.includes('padaria__bolo'));
});

test('getInterestRecommendationsForStore deduplique por nome comercial normalizado, respeita venda por Kg sem gramatura conflitante e não impõe teto artificial', async () => {
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'queijos__queijo_azul',
      display_name: 'Queijo Azul',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
  ];

  // Cria 12 produtos distintos válidos no grafo + 1 duplicado com o mesmo nome comercial normalizado
  // + 1 produto vendido por Kg que tinha tamanho legado conflitante ("200g")
  const catalog: SimilarityCatalogProduct[] = [];
  const edges: ProductSimilarityEdgeDoc[] = [];
  const offers: MarketCacheOfferRecord[] = [];

  // Produto vendido por Kg com tamanho legado conflitante "200g"
  catalog.push({
    id: 'kg_gorgonzola_1',
    ean: '7899000000001',
    clean_display_name: 'Queijo Gorgonzola Fracionado',
    marca: 'Laticínio Serra',
    tamanho: '200g',
    price_basis: 'PER_WEIGHT',
    unidade_efetiva: 'kg',
    image_url: 'https://cdn.example.com/kg-gorgonzola.jpg',
    product_type_key: 'queijos__queijo_azul',
  });
  offers.push({
    id: 'mambo__kg_gorgonzola_1',
    rede: 'Mambo',
    rede_slug: 'mambo',
    gtin: '7899000000001',
    sku: 'kg1',
    product_id: 'kg_gorgonzola_1',
    product_type_key: 'queijos__queijo_azul',
    effective_price: 89.9,
    regular_price: 89.9,
    discount_percent: 0,
    available: true,
    unit: 'kg',
    source_url: 'https://www.mambo.com.br/p/kg1',
    image_url: 'https://cdn.example.com/kg-gorgonzola.jpg',
    updated_at: '2026-12-16T08:00:00.000Z',
  });

  // Registro duplicado com mesmo nome comercial normalizado (pontuação/espaços diferentes) e score menor
  catalog.push({
    id: 'kg_gorgonzola_dup',
    ean: '7899000000099',
    clean_display_name: 'Queijo  Gorgonzola Fracionado!',
    marca: 'Laticínio Serra',
    tamanho: '200g',
    image_url: 'https://cdn.example.com/kg-gorgonzola-2.jpg',
    product_type_key: 'queijos__queijo_azul',
  });
  offers.push({
    id: 'mambo__kg_gorgonzola_dup',
    rede: 'Mambo',
    rede_slug: 'mambo',
    gtin: '7899000000099',
    sku: 'kgdup',
    product_id: 'kg_gorgonzola_dup',
    product_type_key: 'queijos__queijo_azul',
    effective_price: 89.9,
    regular_price: 89.9,
    discount_percent: 0,
    available: true,
    unit: 'kg',
    source_url: 'https://www.mambo.com.br/p/kgdup',
    image_url: 'https://cdn.example.com/kg-gorgonzola-2.jpg',
    updated_at: '2026-12-16T08:00:00.000Z',
  });

  // Mais 11 queijos especiais distintos (total esperado sem teto = 12 itens únicos!)
  for (let i = 2; i <= 12; i += 1) {
    const id = `queijo_especial_${i}`;
    const ean = `7899000000${String(i).padStart(3, '0')}`;
    catalog.push({
      id,
      ean,
      clean_display_name: `Queijo Azul Maturado Opção ${i} 180g`,
      marca: `Queijaria ${i}`,
      tamanho: '180g',
      image_url: `https://cdn.example.com/q-${i}.jpg`,
      product_type_key: 'queijos__queijo_azul',
    });
    offers.push({
      id: `mambo__${id}`,
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: ean,
      sku: `qsku_${i}`,
      product_id: id,
      product_type_key: 'queijos__queijo_azul',
      effective_price: 22 + i,
      regular_price: 22 + i,
      discount_percent: 0,
      available: true,
      unit: 'un',
      source_url: `https://www.mambo.com.br/p/${id}`,
      image_url: `https://cdn.example.com/q-${i}.jpg`,
      updated_at: '2026-12-16T08:00:00.000Z',
    });
    edges.push({
      id: `seed_node__${id}`,
      source_product_id: 'kg_gorgonzola_1',
      target_product_id: id,
      product_type_key: 'queijos__queijo_azul',
      relation_type: 'exact_equivalent',
      similarity_score: Number((0.95 - i * 0.01).toFixed(4)),
      base_similarity_score: Number((0.95 - i * 0.01).toFixed(4)),
      size_ratio: 1,
      reason_label: 'Mesma categoria',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T07:00:00.000Z',
    });
  }

  // Arestas apontando para kg_gorgonzola_1 (score alto 0.99) e para o duplicado (score menor 0.72)
  edges.push(
    {
      id: 'queijo_especial_2__kg_gorgonzola_1',
      source_product_id: 'queijo_especial_2',
      target_product_id: 'kg_gorgonzola_1',
      product_type_key: 'queijos__queijo_azul',
      relation_type: 'exact_equivalent',
      similarity_score: 0.99,
      base_similarity_score: 0.99,
      size_ratio: 1,
      reason_label: 'Mesma categoria',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T07:00:00.000Z',
    },
    {
      id: 'queijo_especial_2__kg_gorgonzola_dup',
      source_product_id: 'queijo_especial_2',
      target_product_id: 'kg_gorgonzola_dup',
      product_type_key: 'queijos__queijo_azul',
      relation_type: 'exact_equivalent',
      similarity_score: 0.72,
      base_similarity_score: 0.72,
      size_ratio: 1,
      reason_label: 'Mesma categoria',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T07:00:00.000Z',
    },
  );

  const store = new InMemoryDiscoveryGraphStore({
    taxonomyNodes,
    catalog,
    edges,
    offers,
  });

  // Passando limitPerInterest: 12 -> retorna TODOS os 12 candidatos únicos do grafo
  const res = await getInterestRecommendationsForStore(
    {
      uid: 'user_sem_teto',
      interests: ['queijos_frios'],
      store: 'mambo',
      limitPerInterest: 12,
    },
    { store },
  );

  const items = res.interests[0]!.items;
  assert.equal(items.length, 12, 'Deve retornar todos os 12 candidatos únicos quando limitPerInterest = 12');
  assert.ok(
    !items.some((i) => i.product_id === 'kg_gorgonzola_dup'),
    'Duplicata com mesmo nome comercial normalizado deve ser removida',
  );

  const kgItem = items.find((i) => i.product_id === 'kg_gorgonzola_1')!;
  assert.ok(kgItem);
  assert.equal(kgItem.pack_size, 'Kg', 'Item vendido por Kg não pode exibir gramatura fixa conflitante (200g)');
  assert.equal(kgItem.normalized_quantity, null);
  assert.equal(kgItem.store_offer.unit_price, 89.9);
  assert.equal(kgItem.store_offer.unit_price_label, 'R$/kg');
});

test('resolveCanonicalTaxonomyKey resolve exato, sufixo único pós-__, label/alias (sem acento e singular/plural) e marca desconhecido como unresolved', () => {
  const nodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'carnes_bovinas__file_mignon',
      display_name: 'Filé Mignon Bovino',
      produto_generico: 'Filé Mignon',
      category: 'Carnes, aves e pescados',
      subcategoria: 'Carnes Bovinas',
      storage_location: 'Geladeira',
      functional_family: null,
      search_aliases: ['medalhao de file mignon', 'mignon bovino'],
    },
    {
      product_type_key: 'laticinios_culinarios__creme_de_leite',
      display_name: 'Creme de Leite',
      produto_generico: 'Creme de Leite',
      category: 'Frios e laticínios',
      subcategoria: 'Laticínios Culinários',
      storage_location: 'Geladeira',
      functional_family: null,
      search_aliases: ['creme de leite uht', 'nata culinaria'],
    },
    {
      product_type_key: 'carnes_bovinas__cortes_churrasco',
      display_name: 'Cortes Nobres / Churrasco',
      produto_generico: 'Cortes de Churrasco',
      category: 'Carnes, aves e pescados',
      subcategoria: 'Carnes Bovinas',
      storage_location: 'Geladeira',
      functional_family: null,
      search_aliases: ['picanha', 'bife ancho', 'chorizo'],
    },
  ];

  // (a) Exato
  const exact = resolveCanonicalTaxonomyKey('carnes_bovinas__file_mignon', nodes);
  assert.equal(exact.resolution_status, 'exact');
  assert.equal(exact.resolved_product_type_key, 'carnes_bovinas__file_mignon');

  // (b) Sufixo único pós-__ mesmo com prefixo diferente inventado pelo LLM
  const bySuffix = resolveCanonicalTaxonomyKey('carnes__file_mignon', nodes);
  assert.equal(bySuffix.resolution_status, 'resolved_alias');
  assert.equal(bySuffix.resolved_product_type_key, 'carnes_bovinas__file_mignon');

  // (c1) Label com plural/acento sem `__`
  const byPluralLabel = resolveCanonicalTaxonomyKey('Cremes de Leite', nodes);
  assert.equal(byPluralLabel.resolution_status, 'resolved_alias');
  assert.equal(byPluralLabel.resolved_product_type_key, 'laticinios_culinarios__creme_de_leite');

  // (c2) search_aliases da product_taxonomy (ex.: Picanhas -> cortes_churrasco)
  const byAlias = resolveCanonicalTaxonomyKey('carnes__picanhas', nodes);
  assert.equal(byAlias.resolution_status, 'resolved_alias');
  assert.equal(byAlias.resolved_product_type_key, 'carnes_bovinas__cortes_churrasco');

  // (d) Chave realmente inexistente -> unresolved sem lançar erro
  const unknown = resolveCanonicalTaxonomyKey('chave_totalmente_invalida_xyz_999', nodes);
  assert.equal(unknown.resolution_status, 'unresolved');
  assert.equal(unknown.resolved_product_type_key, null);
  assert.equal(unknown.taxonomy_node, null);
});

test('POST /api/discovery/occasion-candidates não falha com 400 para chave malformada, aplica fallback de catálogo em nó sem arestas e prioriza foto limpa + oferta ativa', async () => {
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'laticinios_culinarios__creme_de_leite',
      display_name: 'Creme de Leite',
      produto_generico: 'Creme de Leite',
      category: 'Frios e laticínios',
      subcategoria: 'Laticínios Culinários',
      storage_location: 'Geladeira',
      functional_family: null,
      search_aliases: ['creme de leite fresco'],
    },
    {
      product_type_key: 'molhos_e_temperos__champignon',
      display_name: 'Champignon',
      produto_generico: 'Champignon',
      category: 'Despensa e mercearia',
      subcategoria: 'Molhos e Temperos',
      storage_location: 'Despensa/Armário',
      functional_family: null,
      search_aliases: ['cogumelo paris', 'cogumelo fatiado'],
    },
  ];

  // Creme de leite tem 2 SKUs com arestas: um com score alto MAS sem foto/oferta, outro com score menor MAS foto limpa + oferta ativa
  // Champignon tem 0 arestas em product_similarity_edges, mas tem 1 SKU ativo em global_products_catalog (fallback!)
  const catalog: SimilarityCatalogProduct[] = [
    {
      id: 'creme_sem_foto_sem_oferta',
      ean: '7899001000001',
      clean_display_name: 'Creme de Leite Sem Foto 200g',
      marca: 'Marca X',
      tamanho: '200g',
      image_url: null,
      product_type_key: 'laticinios_culinarios__creme_de_leite',
    },
    {
      id: 'creme_completo',
      ean: '7899001000002',
      clean_display_name: 'Creme de Leite Tradicional 200g',
      marca: 'Marca Y',
      tamanho: '200g',
      image_url: 'https://cdn.example.com/creme-tradicional.jpg',
      product_type_key: 'laticinios_culinarios__creme_de_leite',
    },
    {
      id: 'champignon_unico_catalogo',
      ean: '7899002000001',
      clean_display_name: 'Champignon Fatiado Conserva 100g',
      marca: 'Marca Z',
      tamanho: '100g',
      image_url: 'https://cdn.example.com/champignon-100g.jpg',
      product_type_key: 'molhos_e_temperos__champignon',
    },
  ];

  const edges: ProductSimilarityEdgeDoc[] = [
    {
      id: 'creme_completo__creme_sem_foto_sem_oferta',
      source_product_id: 'creme_completo',
      target_product_id: 'creme_sem_foto_sem_oferta',
      product_type_key: 'laticinios_culinarios__creme_de_leite',
      relation_type: 'exact_equivalent',
      similarity_score: 0.96,
      base_similarity_score: 0.96,
      size_ratio: 1,
      reason_label: 'Equivalente',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'creme_sem_foto_sem_oferta__creme_completo',
      source_product_id: 'creme_sem_foto_sem_oferta',
      target_product_id: 'creme_completo',
      product_type_key: 'laticinios_culinarios__creme_de_leite',
      relation_type: 'exact_equivalent',
      similarity_score: 0.84,
      base_similarity_score: 0.84,
      size_ratio: 1,
      reason_label: 'Equivalente',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T08:00:00.000Z',
    },
  ];

  const offers: MarketCacheOfferRecord[] = [
    {
      id: 'mambo__7899001000002',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7899001000002',
      sku: 'c2',
      product_id: 'creme_completo',
      product_type_key: 'laticinios_culinarios__creme_de_leite',
      effective_price: 5.49,
      regular_price: 5.49,
      discount_percent: 0,
      available: true,
      unit: 'un',
      source_url: 'https://www.mambo.com.br/p/c2',
      image_url: 'https://cdn.example.com/creme-tradicional.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'paodeacucar__7899002000001',
      rede: 'Pão de Açúcar',
      rede_slug: 'paodeacucar',
      gtin: '7899002000001',
      sku: 'ch1',
      product_id: 'champignon_unico_catalogo',
      product_type_key: 'molhos_e_temperos__champignon',
      effective_price: 12.9,
      regular_price: 12.9,
      discount_percent: 0,
      available: true,
      unit: 'un',
      source_url: 'https://www.paodeacucar.com/p/ch1',
      image_url: 'https://cdn.example.com/champignon-100g.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
  ];

  const store = new InMemoryDiscoveryGraphStore({ taxonomyNodes, catalog, edges, offers });
  const app = express();
  app.use(express.json());
  app.use(
    '/api/discovery',
    createDiscoveryGraphRouter({
      store,
      verifyFirebaseIdToken: async (token) =>
        token === 'valid-tok' ? { uid: 'uid_oc_resilience', email: 'u@example.com' } : null,
    }),
  );

  const server = await startTestServer(app);
  try {
    // Lote misto: chave sem `__` resolvível por alias, chave por sufixo (nó com 0 arestas!), e chave inexistente
    const res = await fetch(`${server.baseUrl}/api/discovery/occasion-candidates`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-tok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        product_type_keys: [
          'Creme de Leite',
          'conservas__champignon',
          'item_inexistente_sem_duplo_underline',
        ],
      }),
    });

    assert.equal(res.status, 200, 'Lote com chave fora do padrão grupo__produto não deve retornar HTTP 400');
    const body = (await res.json()) as {
      ok: boolean;
      requested_keys_count: number;
      resolved_nodes_count: number;
      unresolved_keys_count: number;
      nodes: Array<{
        requested_key: string;
        resolved_product_type_key: string | null;
        resolution_status: string;
        catalog_fallback_used: boolean;
        candidates: Array<{
          product_id: string;
          has_clean_image: boolean;
          has_active_offer: boolean;
          candidate_source: string;
        }>;
      }>;
    };

    assert.equal(body.ok, true);
    assert.equal(body.requested_keys_count, 3);
    assert.equal(body.resolved_nodes_count, 2);
    assert.equal(body.unresolved_keys_count, 1);

    // Slot 1: resolvido por alias + foto limpa e oferta ativa priorizado em #1 sobre SKU sem foto/oferta
    const slot1 = body.nodes[0]!;
    assert.equal(slot1.requested_key, 'Creme de Leite');
    assert.equal(slot1.resolved_product_type_key, 'laticinios_culinarios__creme_de_leite');
    assert.equal(slot1.resolution_status, 'resolved_alias');
    assert.equal(slot1.candidates[0]?.product_id, 'creme_completo');
    assert.equal(slot1.candidates[0]?.has_clean_image, true);
    assert.equal(slot1.candidates[0]?.has_active_offer, true);

    // Slot 2: nó sem arestas no grafo -> fallback automático para global_products_catalog + market_price_cache
    const slot2 = body.nodes[1]!;
    assert.equal(slot2.requested_key, 'conservas__champignon');
    assert.equal(slot2.resolved_product_type_key, 'molhos_e_temperos__champignon');
    assert.equal(slot2.resolution_status, 'resolved_alias');
    assert.equal(slot2.catalog_fallback_used, true);
    assert.equal(slot2.candidates.length, 1);
    assert.equal(slot2.candidates[0]?.product_id, 'champignon_unico_catalogo');
    assert.equal(slot2.candidates[0]?.candidate_source, 'catalog_fallback');
    assert.equal(slot2.candidates[0]?.has_active_offer, true);

    // Slot 3: não resolvido reportado explicitamente sem quebrar os demais slots
    const slot3 = body.nodes[2]!;
    assert.equal(slot3.requested_key, 'item_inexistente_sem_duplo_underline');
    assert.equal(slot3.resolved_product_type_key, null);
    assert.equal(slot3.resolution_status, 'unresolved');
    assert.equal(slot3.candidates.length, 0);
  } finally {
    await server.close();
  }
});

test('Filtro determinístico de restrições domiciliares bloqueia itens incompatíveis quando restrição é da casa inteira e preserva coexistência quando parcial', async () => {
  // 1) Verifica extração a partir do perfil da casa: casa 100% intolerante à lactose e sem álcool vs parcial
  const fullHouseRestrictions = extractHouseholdDiscoveryRestrictions({
    summary: {
      composition: { adultMen: 1, adultWomen: 1, adultsTotal: 2, children: 0, babies: 0, dogs: 0, cats: 0, label: 'Casal' },
      total_humans: 2,
      medical_restrictions: [{ code: 'strict_lactose_allergy', affectedCount: 2 }],
      dietary_rules: ['Sem álcool'],
      ruler_ratings: { beer: 0, wine: 0 },
    },
  });
  assert.equal(fullHouseRestrictions.strict_lactose_allergy, true);
  assert.equal(fullHouseRestrictions.no_alcohol, true);

  const partialHouseRestrictions = extractHouseholdDiscoveryRestrictions({
    summary: {
      composition: { adultMen: 1, adultWomen: 1, adultsTotal: 2, children: 1, babies: 0, dogs: 0, cats: 0, label: 'Família' },
      total_humans: 3,
      medical_restrictions: [{ code: 'strict_lactose_allergy', affectedCount: 1 }],
      dietary_rules: [],
      ruler_ratings: { beer: 3, wine: 2 },
    },
  });
  assert.equal(
    partialHouseRestrictions.strict_lactose_allergy,
    false,
    'Restrição parcial (1 de 3 moradores) não deve vetar laticínios regulares para o restante da casa',
  );

  // 2) Valida filtragem em getOccasionCandidatesByTaxonomy (mantém sem lactose e cerveja 0.0, veta tradicional e alcoólica)
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'queijos__queijo_minas_padrao',
      display_name: 'Queijo Minas Padrão',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'cervejas__cerveja_lager_puro_malte',
      display_name: 'Cerveja Lager',
      category: 'Bebidas',
      subcategoria: 'Cervejas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'cervejas__cerveja_sem_alcool',
      display_name: 'Cerveja Sem Álcool',
      category: 'Bebidas',
      subcategoria: 'Cervejas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
  ];

  const catalog: SimilarityCatalogProduct[] = [
    {
      id: 'q_com_lactose',
      ean: '7898801000001',
      clean_display_name: 'Queijo Minas Padrão Tradicional 300g',
      marca: 'Marca A',
      tamanho: '300g',
      image_url: 'https://cdn.example.com/q1.jpg',
      product_type_key: 'queijos__queijo_minas_padrao',
    },
    {
      id: 'q_sem_lactose',
      ean: '7898801000002',
      clean_display_name: 'Queijo Minas Padrão Zero Lactose 300g',
      marca: 'Marca B',
      tamanho: '300g',
      image_url: 'https://cdn.example.com/q2.jpg',
      product_type_key: 'queijos__queijo_minas_padrao',
    },
    {
      id: 'cerv_alc',
      ean: '7898802000001',
      clean_display_name: 'Cerveja Lager Puro Malte Lata 350ml',
      marca: 'Marca C',
      tamanho: '350ml',
      image_url: 'https://cdn.example.com/c1.jpg',
      product_type_key: 'cervejas__cerveja_lager_puro_malte',
    },
    {
      id: 'cerv_zero',
      ean: '7898802000002',
      clean_display_name: 'Cerveja Lager 0.0% Sem Álcool Lata 350ml',
      marca: 'Marca C',
      tamanho: '350ml',
      image_url: 'https://cdn.example.com/c2.jpg',
      product_type_key: 'cervejas__cerveja_sem_alcool',
    },
  ];

  const store = new InMemoryDiscoveryGraphStore({
    taxonomyNodes,
    catalog,
    edges: [],
    offers: [],
    userContexts: [
      {
        uid: 'uid_restrito',
        brand_price_preference: null,
        history_skus: [],
        household_restrictions: fullHouseRestrictions,
      },
    ],
  });

  const result = await getOccasionCandidatesByTaxonomy(
    {
      uid: 'uid_restrito',
      productTypeKeys: [
        'queijos__queijo_minas_padrao',
        'cervejas__cerveja_lager_puro_malte',
        'cervejas__cerveja_sem_alcool',
      ],
      includeStoreOffers: false,
    },
    { store },
  );

  const queijoNode = result.nodes.find((n) => n.resolved_product_type_key === 'queijos__queijo_minas_padrao')!;
  assert.deepEqual(
    queijoNode.candidates.map((c) => c.product_id),
    ['q_sem_lactose'],
    'Casa 100% intolerante à lactose deve manter apenas opções sem lactose',
  );
  assert.equal(queijoNode.filtered_by_household_restrictions_count, 1);

  const cervAlcNode = result.nodes.find((n) => n.resolved_product_type_key === 'cervejas__cerveja_lager_puro_malte')!;
  assert.equal(cervAlcNode.candidates.length, 0, 'Casa sem álcool deve vetar cerveja alcoólica');
  assert.equal(cervAlcNode.filtered_by_household_restrictions_count, 1);

  const cervZeroNode = result.nodes.find((n) => n.resolved_product_type_key === 'cervejas__cerveja_sem_alcool')!;
  assert.deepEqual(
    cervZeroNode.candidates.map((c) => c.product_id),
    ['cerv_zero'],
    'Casa sem álcool deve permitir explicitamente cerveja sem álcool',
  );
});

test('normalizeCanonicalInterestId converte rótulos legíveis do app/console e slugs canônicos de forma determinística', () => {
  const expectedPairs: Array<[string, string]> = [
    ['Gourmet & Queijos', 'queijos_frios'],
    ['Queijos & Frios', 'queijos_frios'],
    ['queijos_frios', 'queijos_frios'],
    ['Churrasco & Carnes', 'churrasco_cortes'],
    ['Churrasco & Cortes', 'churrasco_cortes'],
    ['churrasco_cortes', 'churrasco_cortes'],
    ['Saudável & Fitness', 'fitness_proteinas'],
    ['Fitness & Proteínas', 'fitness_proteinas'],
    ['fitness_proteinas', 'fitness_proteinas'],
    ['Cervejas Especiais', 'cervejas_especiais'],
    ['cervejas_especiais', 'cervejas_especiais'],
    ['Vinhos & Espumantes', 'vinhos_espumantes'],
    ['vinhos_espumantes', 'vinhos_espumantes'],
    ['Cafés Especiais', 'cafes_especiais'],
    ['cafes_especiais', 'cafes_especiais'],
    ['Doces & Chocolates', 'chocolates_doces'],
    ['Chocolates & Doces', 'chocolates_doces'],
    ['chocolates_doces', 'chocolates_doces'],
    ['Orgânicos & Naturais', 'saudavel_organicos'],
    ['Saudável & Orgânicos', 'saudavel_organicos'],
    ['saudavel_organicos', 'saudavel_organicos'],
    ['Cozinha Prática', 'lanches_praticidade'],
    ['Lanches & Praticidade', 'lanches_praticidade'],
    ['lanches_praticidade', 'lanches_praticidade'],
    ['Casa & Organização', 'casa_limpeza'],
    ['Casa & Limpeza', 'casa_limpeza'],
    ['casa_limpeza', 'casa_limpeza'],
    ['Beleza & Cuidados', 'beleza_cuidados'],
    ['beleza_cuidados', 'beleza_cuidados'],
    ['Bebês & Fraldas', 'bebes_fraldas'],
    ['bebes_fraldas', 'bebes_fraldas'],
    // Generalização por tokens sem hardcoding exato
    ['Carnes Nobres e Churrasco', 'churrasco_cortes'],
  ];

  for (const [input, expected] of expectedPairs) {
    assert.equal(
      normalizeCanonicalInterestId(input),
      expected,
      `Esperado "${input}" normalizar para "${expected}"`,
    );
  }
});

test('POST /api/discovery/interest-recommendations aceita rótulos legíveis (com &) e aplica fallback de catálogo na loja quando o grafo estiver esparso, mantendo exclusões de rotina básica, carrinho e restrições', async () => {
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'queijos__queijo_azul',
      display_name: 'Queijo Azul',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'queijos_cremosos__requeijao',
      display_name: 'Requeijão',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos Cremosos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'carnes_bovinas__cortes_churrasco',
      display_name: 'Cortes de Churrasco',
      category: 'Açougue e peixaria',
      subcategoria: 'Carnes Bovinas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'carnes_bovinas__carne_moida',
      display_name: 'Carne Moída',
      category: 'Açougue e peixaria',
      subcategoria: 'Carnes Bovinas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'bebidas_proteicas__bebida_proteica',
      display_name: 'Bebida Proteica',
      category: 'Bebidas',
      subcategoria: 'Bebidas Proteicas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
  ];

  // Cenário realista de grafo esparso na loja `mambo`:
  // - `queijos__queijo_azul` tem aresta APENAS entre SKUs indisponíveis no Mambo (só St. Marche),
  //   mas possui 1 SKU ativo no `global_products_catalog` com oferta no Mambo + foto limpa -> fallback de catálogo!
  // - `carnes_bovinas__cortes_churrasco` tem 0 arestas no grafo, mas possui 2 SKUs ativos no Mambo
  //   (1 já no carrinho -> deve ser excluído; 1 elegível -> deve retornar!) + 1 carne moída (rotina básica -> excluída!).
  // - `bebidas_proteicas__bebida_proteica` tem 1 SKU regular com lactose (vetado pela casa 100% intolerante à lactose)
  //   e 1 SKU Zero Lactose no catálogo do Mambo -> apenas Zero Lactose deve entrar no fallback!
  const catalog: SimilarityCatalogProduct[] = [
    {
      id: 'q_stmarche_only_1',
      ean: '7897701000001',
      clean_display_name: 'Queijo Gorgonzola St Marche A 200g',
      marca: 'Marca A',
      tamanho: '200g',
      image_url: 'https://cdn.example.com/q-stm-a.jpg',
      product_type_key: 'queijos__queijo_azul',
    },
    {
      id: 'q_stmarche_only_2',
      ean: '7897701000002',
      clean_display_name: 'Queijo Gorgonzola St Marche B 200g',
      marca: 'Marca B',
      tamanho: '200g',
      image_url: 'https://cdn.example.com/q-stm-b.jpg',
      product_type_key: 'queijos__queijo_azul',
    },
    {
      id: 'q_mambo_catalog_fallback',
      ean: '7897701000003',
      clean_display_name: 'Queijo Gorgonzola Zero Lactose Mambo 200g',
      marca: 'Queijaria Mambo',
      tamanho: '200g',
      image_url: 'https://cdn.example.com/q-mambo-zl.jpg',
      product_type_key: 'queijos__queijo_azul',
    },
    {
      id: 'requeijao_rotina_basica',
      ean: '7897701000099',
      clean_display_name: 'Requeijão Cremoso Zero Lactose 200g',
      marca: 'Marca Basica',
      tamanho: '200g',
      image_url: 'https://cdn.example.com/requeijao.jpg',
      product_type_key: 'queijos_cremosos__requeijao',
    },
    {
      id: 'corte_churrasco_no_carrinho',
      ean: '7897702000001',
      clean_display_name: 'Picanha Bovina Resfriada',
      marca: 'Frigorífico Alfa',
      price_basis: 'PER_WEIGHT',
      unidade_efetiva: 'kg',
      image_url: 'https://cdn.example.com/picanha.jpg',
      product_type_key: 'carnes_bovinas__cortes_churrasco',
    },
    {
      id: 'corte_churrasco_mambo_elegivel',
      ean: '7897702000002',
      clean_display_name: 'Bife Ancho Bovino Resfriado',
      marca: 'Frigorífico Beta',
      price_basis: 'PER_WEIGHT',
      unidade_efetiva: 'kg',
      image_url: 'https://cdn.example.com/ancho.jpg',
      product_type_key: 'carnes_bovinas__cortes_churrasco',
    },
    {
      id: 'carne_moida_rotina_basica',
      ean: '7897702000099',
      clean_display_name: 'Carne Moída Patinho 500g',
      marca: 'Frigorífico Basico',
      tamanho: '500g',
      image_url: 'https://cdn.example.com/moida.jpg',
      product_type_key: 'carnes_bovinas__carne_moida',
    },
    {
      id: 'prot_zero_lactose_mambo',
      ean: '7897703000001',
      clean_display_name: 'Bebida Proteica Chocolate Zero Lactose 250ml',
      marca: 'Fit Lab',
      tamanho: '250ml',
      image_url: 'https://cdn.example.com/prot-zl.jpg',
      product_type_key: 'bebidas_proteicas__bebida_proteica',
    },
  ];

  const edges: ProductSimilarityEdgeDoc[] = [
    // Aresta em queijos aponta só para SKUs do St. Marche (0 opções do grafo no Mambo!)
    {
      id: 'q_stmarche_only_1__q_stmarche_only_2',
      source_product_id: 'q_stmarche_only_1',
      target_product_id: 'q_stmarche_only_2',
      product_type_key: 'queijos__queijo_azul',
      relation_type: 'exact_equivalent',
      similarity_score: 0.91,
      base_similarity_score: 0.91,
      size_ratio: 1,
      reason_label: 'Equivalente',
      source_attributes: [],
      target_attributes: [],
      feedback: { accepted: 0, rejected: 0 },
      updated_at: '2026-12-16T08:00:00.000Z',
    },
  ];

  const offers: MarketCacheOfferRecord[] = [
    {
      id: 'stmarche__7897701000002',
      rede: 'St. Marche',
      rede_slug: 'stmarche',
      gtin: '7897701000002',
      sku: 'stm2',
      product_id: 'q_stmarche_only_2',
      product_type_key: 'queijos__queijo_azul',
      effective_price: 29.9,
      regular_price: 29.9,
      discount_percent: 0,
      available: true,
      unit: 'un',
      source_url: 'https://www.marche.com.br/p/stm2',
      image_url: 'https://cdn.example.com/q-stm-b.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'mambo__7897701000003',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7897701000003',
      sku: 'mbq3',
      product_id: 'q_mambo_catalog_fallback',
      product_type_key: 'queijos__queijo_azul',
      effective_price: 26.9,
      regular_price: 29.9,
      discount_percent: 10,
      available: true,
      unit: 'un',
      source_url: 'https://www.mambo.com.br/p/mbq3',
      image_url: 'https://cdn.example.com/q-mambo-zl.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'mambo__7897701000099',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7897701000099',
      sku: 'mbreq',
      product_id: 'requeijao_rotina_basica',
      product_type_key: 'queijos_cremosos__requeijao',
      effective_price: 9.9,
      regular_price: 9.9,
      discount_percent: 0,
      available: true,
      unit: 'un',
      source_url: 'https://www.mambo.com.br/p/mbreq',
      image_url: 'https://cdn.example.com/requeijao.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'mambo__7897702000001',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7897702000001',
      sku: 'mbpic',
      product_id: 'corte_churrasco_no_carrinho',
      product_type_key: 'carnes_bovinas__cortes_churrasco',
      effective_price: 99.9,
      regular_price: 99.9,
      discount_percent: 0,
      available: true,
      unit: 'kg',
      source_url: 'https://www.mambo.com.br/p/mbpic',
      image_url: 'https://cdn.example.com/picanha.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'mambo__7897702000002',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7897702000002',
      sku: 'mbancho',
      product_id: 'corte_churrasco_mambo_elegivel',
      product_type_key: 'carnes_bovinas__cortes_churrasco',
      effective_price: 89.9,
      regular_price: 99.9,
      discount_percent: 10,
      available: true,
      unit: 'kg',
      source_url: 'https://www.mambo.com.br/p/mbancho',
      image_url: 'https://cdn.example.com/ancho.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'mambo__7897702000099',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7897702000099',
      sku: 'mbmoida',
      product_id: 'carne_moida_rotina_basica',
      product_type_key: 'carnes_bovinas__carne_moida',
      effective_price: 27.9,
      regular_price: 27.9,
      discount_percent: 0,
      available: true,
      unit: 'un',
      source_url: 'https://www.mambo.com.br/p/mbmoida',
      image_url: 'https://cdn.example.com/moida.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
    {
      id: 'mambo__7897703000001',
      rede: 'Mambo',
      rede_slug: 'mambo',
      gtin: '7897703000001',
      sku: 'mbprot',
      product_id: 'prot_zero_lactose_mambo',
      product_type_key: 'bebidas_proteicas__bebida_proteica',
      effective_price: 11.9,
      regular_price: 11.9,
      discount_percent: 0,
      available: true,
      unit: 'un',
      source_url: 'https://www.mambo.com.br/p/mbprot',
      image_url: 'https://cdn.example.com/prot-zl.jpg',
      updated_at: '2026-12-16T08:00:00.000Z',
    },
  ];

  const store = new InMemoryDiscoveryGraphStore({
    taxonomyNodes,
    catalog,
    edges,
    offers,
    userContexts: [
      {
        uid: 'uid_labels_fallback',
        brand_price_preference: 'Melhor custo-benefício',
        history_skus: [],
        household_restrictions: {
          strict_vegan: false,
          strict_vegetarian: false,
          strict_lactose_allergy: true,
          strict_celiac_gluten: false,
          strict_diabetic: false,
          no_alcohol: false,
          no_pets: false,
          no_babies: false,
        },
      },
    ],
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/discovery',
    createDiscoveryGraphRouter({
      store,
      verifyFirebaseIdToken: async (tok) =>
        tok === 'tok-labels' ? { uid: 'uid_labels_fallback', email: 'u@recompra.app' } : null,
    }),
  );

  const server = await startTestServer(app);
  try {
    // Envia rótulos legíveis com `&` e acentos + duplicidade intencional ("Gourmet & Queijos" + "queijos_frios")
    const res = await fetch(`${server.baseUrl}/api/discovery/interest-recommendations`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-labels',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        interests: [
          'Gourmet & Queijos',
          'queijos_frios',
          'Churrasco & Carnes',
          'Saudável & Fitness',
        ],
        store: 'mambo',
        exclude_eans: ['7897702000001'], // Picanha já está no carrinho!
      }),
    });

    assert.equal(res.status, 200, 'Rótulos legíveis com "&" e acentos não podem falhar com HTTP 400');
    const body = (await res.json()) as {
      ok: boolean;
      total_recommendations: number;
      interests: Array<{
        interest_id: string;
        canonical_interest_id: string;
        catalog_fallback_used: boolean;
        items: Array<{
          product_id: string;
          recommendation_source: string;
          pack_size: string | null;
        }>;
      }>;
    };

    assert.equal(body.ok, true);
    // Deduplicação canônica: "Gourmet & Queijos" + "queijos_frios" viram apenas 1 bucket
    assert.equal(body.interests.length, 3);

    const gourmetBucket = body.interests.find((b) => b.canonical_interest_id === 'queijos_frios')!;
    assert.ok(gourmetBucket);
    assert.equal(gourmetBucket.interest_id, 'Gourmet & Queijos');
    assert.equal(gourmetBucket.catalog_fallback_used, true);
    assert.deepEqual(
      gourmetBucket.items.map((i) => i.product_id),
      ['q_mambo_catalog_fallback'],
      'Fallback de catálogo no Mambo deve trazer o queijo elegível e excluir requeijão de rotina básica',
    );
    assert.equal(gourmetBucket.items[0]?.recommendation_source, 'store_catalog_fallback');

    const churrascoBucket = body.interests.find(
      (b) => b.canonical_interest_id === 'churrasco_cortes',
    )!;
    assert.ok(churrascoBucket);
    assert.equal(churrascoBucket.interest_id, 'Churrasco & Carnes');
    assert.equal(churrascoBucket.catalog_fallback_used, true);
    assert.deepEqual(
      churrascoBucket.items.map((i) => i.product_id),
      ['corte_churrasco_mambo_elegivel'],
      'Fallback de churrasco deve excluir Picanha no carrinho e Carne Moída de rotina básica',
    );
    assert.equal(churrascoBucket.items[0]?.pack_size, 'Kg');

    const fitnessBucket = body.interests.find(
      (b) => b.canonical_interest_id === 'fitness_proteinas',
    )!;
    assert.ok(fitnessBucket);
    assert.equal(fitnessBucket.interest_id, 'Saudável & Fitness');
    assert.equal(fitnessBucket.catalog_fallback_used, true);
    assert.deepEqual(
      fitnessBucket.items.map((i) => i.product_id),
      ['prot_zero_lactose_mambo'],
    );
  } finally {
    await server.close();
  }
});

test('POST /api/discovery/occasion-candidates hidrata direto de store_sku_index expondo reference_price (reais + centavos) e descartando SKUs sem foto limpa ou preço <= 0', async () => {
  const store = new InMemoryDiscoveryGraphStore({
    taxonomyNodes: [
      {
        product_type_key: 'queijos__queijo_parmesao',
        display_name: 'Queijo Parmesão',
        product_type_label: 'Queijo Parmesão',
        culinary_form_class: 'aged_cheese',
        category: 'Frios e laticínios',
        subcategoria: 'Queijos',
        storage_location: 'Geladeira',
        functional_family: null,
      },
    ],
    storeSkus: [
      {
        id: 'mambo__q1',
        network: 'mambo',
        store_sku_id: 'q1',
        product_id: '7898001234561',
        gtin: '7898001234561',
        store_product_name: 'Queijo Parmesão Faixa Azul 200g',
        brand: 'Faixa Azul',
        measurement_unit: 'un',
        price: 31.9,
        regular_price: 34.9,
        promo_price: 29.9,
        loyalty_price: null,
        in_stock: true,
        image_url: 'https://cdn.example.com/parmesao-200g.jpg',
        product_url: 'https://mambo.example.com/q1',
        mapped_product_type_key: 'queijos__queijo_parmesao',
        updated_at: '2026-12-20T08:00:00.000Z',
      },
      {
        id: 'pda__q_ghost_sem_foto',
        network: 'paodeacucar',
        store_sku_id: 'q2',
        product_id: 'pda_q2',
        gtin: null,
        store_product_name: 'Queijo Parmesão Fantasma 200g',
        brand: 'Fantasma',
        measurement_unit: 'un',
        price: 19.9,
        regular_price: 19.9,
        in_stock: true,
        image_url: 'https://cdn.example.com/no-image.svg',
        product_url: null,
        mapped_product_type_key: 'queijos__queijo_parmesao',
        updated_at: '2026-12-20T09:00:00.000Z',
      },
      {
        id: 'stm__q_ghost_preco_zero',
        network: 'stmarche',
        store_sku_id: 'q3',
        product_id: 'stm_q3',
        gtin: null,
        store_product_name: 'Queijo Parmesão Sem Preço 200g',
        brand: 'Fantasma',
        measurement_unit: 'un',
        price: 0,
        regular_price: 0,
        in_stock: true,
        image_url: 'https://cdn.example.com/parmesao-stm.jpg',
        product_url: null,
        mapped_product_type_key: 'queijos__queijo_parmesao',
        updated_at: '2026-12-20T09:00:00.000Z',
      },
    ],
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/discovery',
    createDiscoveryGraphRouter({
      store,
      apiToken: 'test-token-occasion-sku',
    }),
  );

  const server = await startTestServer(app);
  try {
    const res = await fetch(`${server.baseUrl}/api/discovery/occasion-candidates`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token-occasion-sku',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        product_type_keys: ['queijos__queijo_parmesao'],
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      total_candidates: number;
      nodes: Array<{
        product_type_key: string;
        candidates: Array<{
          product_id: string;
          candidate_source: string;
          reference_price?: number | null;
          reference_price_cents?: number | null;
          reference_store_slug?: string | null;
          preview_image_url?: string | null;
          packaging_label?: string | null;
          contains_tags?: string[];
        }>;
      }>;
    };

    assert.equal(body.ok, true);
    assert.equal(body.total_candidates, 1, 'SKUs sem foto limpa ou com preço <= 0 devem ser descartados');
    const cand = body.nodes[0]?.candidates[0]!;
    assert.equal(cand.candidate_source, 'store_sku_index');
    assert.equal(cand.reference_price, 29.9);
    assert.equal(cand.reference_price_cents, 2990);
    assert.equal(cand.reference_store_slug, 'mambo');
    assert.equal(cand.preview_image_url, 'https://cdn.example.com/parmesao-200g.jpg');
    assert.equal(cand.packaging_label, '200 g');
    assert.ok(cand.contains_tags?.includes('lactose'));
  } finally {
    await server.close();
  }
});

test('POST /api/discovery/interest-recommendations hidrata direto de store_sku_index para St. Marche sem GTIN, aceita alias camelCase (stMarche), descarta fantasmas/restrições e devolve store_offers + store_offer', async () => {
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'queijos__queijo_azul',
      display_name: 'Queijo Azul',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      display_name: 'Cerveja IPA',
      category: 'Bebidas',
      subcategoria: 'Cervejas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
  ];

  const storeSkus: StoreSkuIndexRawRecord[] = [
    // SKU válido Shopify do St. Marche SEM GTIN e com promo_price menor que price
    {
      id: 'stmarche__shopify_queijo_1',
      network: 'stmarche',
      store_sku_id: 'shopify_queijo_1',
      product_id: null,
      gtin: null,
      store_product_name: 'Queijo Gorgonzola Zero Lactose St. Marche 180g',
      brand: 'Queijaria Artesanal',
      measurement_unit: 'un',
      price: 29.9,
      regular_price: 34.9,
      promo_price: 24.5,
      loyalty_price: null,
      in_stock: true,
      image_url: 'https://cdn.shopify.com/s/files/gorgonzola-zl.jpg',
      product_url: 'https://www.marche.com.br/products/gorgonzola-zl',
      mapped_product_type_key: 'queijos__queijo_azul',
      updated_at: '2026-12-21T01:00:00.000Z',
    },
    // SKU com lactose (deve ser vetado pela household_restrictions.strict_lactose_allergy)
    {
      id: 'stmarche__shopify_queijo_lactose',
      network: 'stmarche',
      store_sku_id: 'shopify_queijo_lactose',
      product_id: null,
      gtin: null,
      store_product_name: 'Queijo Roquefort Tradicional 180g',
      brand: 'Queijaria Tradicional',
      measurement_unit: 'un',
      price: 32.0,
      regular_price: 32.0,
      in_stock: true,
      image_url: 'https://cdn.shopify.com/s/files/roquefort.jpg',
      product_url: 'https://www.marche.com.br/products/roquefort',
      mapped_product_type_key: 'queijos__queijo_azul',
      updated_at: '2026-12-21T01:00:00.000Z',
    },
    // SKU sem estoque -> descartado
    {
      id: 'stmarche__shopify_queijo_oos',
      network: 'stmarche',
      store_sku_id: 'shopify_queijo_oos',
      product_id: null,
      gtin: null,
      store_product_name: 'Queijo Azul Zero Lactose Esgotado 180g',
      brand: 'Marca B',
      measurement_unit: 'un',
      price: 21.0,
      regular_price: 21.0,
      in_stock: false,
      image_url: 'https://cdn.shopify.com/s/files/oos.jpg',
      product_url: null,
      mapped_product_type_key: 'queijos__queijo_azul',
      updated_at: '2026-12-21T01:00:00.000Z',
    },
    // SKU fantasma com placeholder .svg -> descartado
    {
      id: 'stmarche__shopify_queijo_svg',
      network: 'stmarche',
      store_sku_id: 'shopify_queijo_svg',
      product_id: null,
      gtin: null,
      store_product_name: 'Queijo Azul Zero Lactose Sem Foto 180g',
      brand: 'Marca C',
      measurement_unit: 'un',
      price: 19.9,
      regular_price: 19.9,
      in_stock: true,
      image_url: 'https://cdn.shopify.com/s/files/placeholder.svg',
      product_url: null,
      mapped_product_type_key: 'queijos__queijo_azul',
      updated_at: '2026-12-21T01:00:00.000Z',
    },
    // SKU de outra rede (paodeacucar) -> não pode vazar para consulta stmarche
    {
      id: 'paodeacucar__pda_queijo_1',
      network: 'paodeacucar',
      store_sku_id: 'pda_queijo_1',
      product_id: null,
      gtin: '7891234567890',
      store_product_name: 'Queijo Azul Zero Lactose Pão de Açúcar 180g',
      brand: 'Marca PDA',
      measurement_unit: 'un',
      price: 20.0,
      regular_price: 20.0,
      in_stock: true,
      image_url: 'https://cdn.paodeacucar.com/queijo.jpg',
      product_url: null,
      mapped_product_type_key: 'queijos__queijo_azul',
      updated_at: '2026-12-21T01:00:00.000Z',
    },
    // SKU alcoólico -> deve ser vetado por household_restrictions.no_alcohol enviado no body
    {
      id: 'stmarche__shopify_ipa_1',
      network: 'stmarche',
      store_sku_id: 'shopify_ipa_1',
      product_id: null,
      gtin: null,
      store_product_name: 'Cerveja Artesanal IPA 355ml',
      brand: 'Cervejaria Alfa',
      measurement_unit: 'un',
      price: 14.9,
      regular_price: 14.9,
      in_stock: true,
      image_url: 'https://cdn.shopify.com/s/files/ipa.jpg',
      product_url: null,
      mapped_product_type_key: 'cervejas__cerveja_artesanal_ipa',
      updated_at: '2026-12-21T01:00:00.000Z',
    },
  ];

  const store = new InMemoryDiscoveryGraphStore({
    taxonomyNodes,
    storeSkus,
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/discovery',
    createDiscoveryGraphRouter({
      store,
      apiToken: 'tok-interest-stmarche',
    }),
  );

  const server = await startTestServer(app);
  try {
    const res = await fetch(`${server.baseUrl}/api/discovery/interest-recommendations`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-interest-stmarche',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        interests: ['queijos_frios', 'cervejas_especiais'],
        store_slug: 'stMarche',
        household_restrictions: {
          strict_lactose_allergy: true,
          no_alcohol: true,
        },
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      store: string;
      store_slug: string;
      network: string;
      limit_per_interest: number;
      limit: number;
      total_recommendations: number;
      interests: Array<{
        canonical_interest_id: string;
        items: Array<{
          product_id: string;
          store_sku_id: string;
          ean: string | null;
          store: string;
          store_slug: string;
          network: string;
          in_stock: boolean;
          price: number;
          price_cents: number;
          reference_price: number;
          reference_price_cents: number;
          image_url: string | null;
          preview_image_url: string | null;
          recommendation_source: string;
          store_offer: {
            store: string;
            store_slug?: string;
            network?: string;
            effective_price: number;
            regular_price: number;
          };
          store_offers: Record<string, { store: string; effective_price: number }>;
        }>;
      }>;
    };

    assert.equal(body.ok, true);
    assert.equal(body.store, 'stmarche');
    assert.equal(body.store_slug, 'stmarche');
    assert.equal(body.network, 'stmarche');
    assert.equal(body.limit_per_interest, 8);
    assert.equal(body.limit, 60);
    assert.equal(body.total_recommendations, 1);

    const cheeseBucket = body.interests.find((b) => b.canonical_interest_id === 'queijos_frios')!;
    assert.equal(cheeseBucket.items.length, 1);
    const item = cheeseBucket.items[0]!;
    assert.equal(item.store_sku_id, 'shopify_queijo_1');
    assert.equal(item.ean, null, 'SKU Shopify do St. Marche sem GTIN deve ser hidratado normalmente');
    assert.equal(item.store, 'stmarche');
    assert.equal(item.store_slug, 'stmarche');
    assert.equal(item.network, 'stmarche');
    assert.equal(item.in_stock, true);
    assert.equal(item.price, 24.5, 'Deve escolher promo_price (menor preço válido)');
    assert.equal(item.price_cents, 2450);
    assert.equal(item.reference_price, 24.5);
    assert.equal(item.reference_price_cents, 2450);
    assert.equal(item.image_url, 'https://cdn.shopify.com/s/files/gorgonzola-zl.jpg');
    assert.equal(item.preview_image_url, 'https://cdn.shopify.com/s/files/gorgonzola-zl.jpg');
    assert.equal(item.recommendation_source, 'store_sku_index');
    assert.equal(item.store_offer.store, 'stmarche');
    assert.equal(item.store_offer.store_slug, 'stmarche');
    assert.equal(item.store_offer.network, 'stmarche');
    assert.equal(item.store_offer.effective_price, 24.5);
    assert.equal(item.store_offer.regular_price, 34.9);
    assert.equal(item.store_offers.stmarche?.store, 'stmarche');
    assert.equal(item.store_offers.stmarche?.effective_price, 24.5);

    const beerBucket = body.interests.find((b) => b.canonical_interest_id === 'cervejas_especiais')!;
    assert.equal(beerBucket.items.length, 0, 'Restrição no_alcohol deve filtrar cerveja alcoólica');
  } finally {
    await server.close();
  }
});

test('POST /api/discovery/interest-recommendations aplica boost determinístico de discovery_catalog sem filtrar por reference_store_slug e respeita loyalty_price no Pão de Açúcar', async () => {
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'cafes__cafe_em_graos',
      display_name: 'Café em Grãos',
      category: 'Mercearia',
      subcategoria: 'Cafés',
      storage_location: 'Despensa',
      functional_family: null,
    },
  ];

  const storeSkus: StoreSkuIndexRawRecord[] = [
    {
      id: 'paodeacucar__cafe_a',
      network: 'paodeacucar',
      store_sku_id: 'cafe_a',
      product_id: '7896001000001',
      gtin: '7896001000001',
      store_product_name: 'Café em Grãos Seleção A 250g',
      brand: 'Torrefação A',
      measurement_unit: 'un',
      price: 29.9,
      regular_price: 34.9,
      promo_price: null,
      loyalty_price: null,
      in_stock: true,
      image_url: 'https://cdn.paodeacucar.com/cafe-a.jpg',
      product_url: 'https://www.paodeacucar.com/produto/cafe-a',
      mapped_product_type_key: 'cafes__cafe_em_graos',
      updated_at: '2026-12-21T01:05:00.000Z',
    },
    {
      id: 'paodeacucar__cafe_b_sponsored',
      network: 'paodeacucar',
      store_sku_id: 'cafe_b',
      product_id: '7896001000002',
      gtin: '7896001000002',
      store_product_name: 'Café em Grãos Especial B 250g',
      brand: 'Torrefação B',
      measurement_unit: 'un',
      price: 36.9,
      regular_price: 39.9,
      promo_price: 34.9,
      loyalty_price: 31.5,
      in_stock: true,
      image_url: 'https://cdn.paodeacucar.com/cafe-b.jpg',
      product_url: 'https://www.paodeacucar.com/produto/cafe-b',
      mapped_product_type_key: 'cafes__cafe_em_graos',
      updated_at: '2026-12-21T01:00:00.000Z',
    },
  ];

  const discoveryCatalogBoosts: DiscoveryCatalogBoostSignal[] = [
    {
      canonical_interest_id: 'cafes_especiais',
      product_type_key: 'cafes__cafe_em_graos',
      ean: '7896001000002',
      product_id: '7896001000002',
      display_name: 'Café em Grãos Especial B 250g',
      reason: 'Seleção Curadoria Barista',
      editorial_badge: 'Curadoria',
      is_sponsored: true,
      boost_weight: 2.0,
    },
  ];

  const store = new InMemoryDiscoveryGraphStore({
    taxonomyNodes,
    storeSkus,
    discoveryCatalogBoosts,
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/discovery',
    createDiscoveryGraphRouter({
      store,
      apiToken: 'tok-interest-pda-boost',
    }),
  );

  const server = await startTestServer(app);
  try {
    const res = await fetch(`${server.baseUrl}/api/discovery/interest-recommendations`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-interest-pda-boost',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        interests: ['cafes_especiais'],
        store: 'paoDeAcucar',
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      store: string;
      interests: Array<{
        items: Array<{
          store_sku_id: string;
          price: number;
          price_cents: number;
          is_sponsored?: boolean;
          editorial_badge?: string | null;
          reason_label: string;
          store_offers: Record<string, { effective_price: number }>;
        }>;
      }>;
    };

    assert.equal(body.ok, true);
    assert.equal(body.store, 'paodeacucar');
    const items = body.interests[0]!.items;
    assert.equal(items.length, 2);
    // Item B promovido para #1 pelo boost de discovery_catalog, com loyalty_price como menor preço válido
    assert.equal(items[0]?.store_sku_id, 'cafe_b');
    assert.equal(items[0]?.is_sponsored, true);
    assert.equal(items[0]?.editorial_badge, 'Curadoria');
    assert.equal(items[0]?.reason_label, 'Seleção Curadoria Barista');
    assert.equal(items[0]?.price, 31.5);
    assert.equal(items[0]?.price_cents, 3150);
    assert.equal(items[0]?.store_offers.paodeacucar?.effective_price, 31.5);
  } finally {
    await server.close();
  }
});

test('POST /api/discovery/interest-recommendations aplica default 8 por interesse e distribuição round-robin balanceada quando limit global é menor que a soma', async () => {
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    { product_type_key: 'queijos__queijo_azul', display_name: 'Queijo Azul', category: 'Frios e laticínios', subcategoria: 'Queijos', storage_location: 'Geladeira', functional_family: null },
    { product_type_key: 'queijos__queijo_brie_camembert', display_name: 'Queijo Brie', category: 'Frios e laticínios', subcategoria: 'Queijos', storage_location: 'Geladeira', functional_family: null },
    { product_type_key: 'queijos__queijo_parmesao', display_name: 'Queijo Parmesão', category: 'Frios e laticínios', subcategoria: 'Queijos', storage_location: 'Geladeira', functional_family: null },
    { product_type_key: 'queijos__queijo_gouda_emmental', display_name: 'Queijo Gouda', category: 'Frios e laticínios', subcategoria: 'Queijos', storage_location: 'Geladeira', functional_family: null },
    { product_type_key: 'cafes__cafe_em_graos', display_name: 'Café em Grãos', category: 'Mercearia', subcategoria: 'Cafés', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'cafes__cafe_em_capsula', display_name: 'Café em Cápsula', category: 'Mercearia', subcategoria: 'Cafés', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'cafes_e_chas__cafe_soluvel', display_name: 'Café Solúvel', category: 'Mercearia', subcategoria: 'Cafés e Chás', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'cafes_e_chas__cha_em_sache_infusao', display_name: 'Chá Especial', category: 'Mercearia', subcategoria: 'Cafés e Chás', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'chocolates__chocolate_amargo', display_name: 'Chocolate Amargo', category: 'Mercearia', subcategoria: 'Chocolates', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'chocolates__chocolate_ao_leite', display_name: 'Chocolate ao Leite', category: 'Mercearia', subcategoria: 'Chocolates', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'chocolates__trufa_bombom', display_name: 'Trufa e Bombom', category: 'Mercearia', subcategoria: 'Chocolates', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'doces__doce_de_leite', display_name: 'Doce de Leite', category: 'Mercearia', subcategoria: 'Doces', storage_location: 'Despensa', functional_family: null },
  ];

  const storeSkus: StoreSkuIndexRawRecord[] = [];
  const specs: Array<{ key: string; prefix: string; label: string }> = [
    { key: 'queijos__queijo_azul', prefix: 'qa', label: 'Queijo Azul Artesanal' },
    { key: 'queijos__queijo_brie_camembert', prefix: 'qb', label: 'Queijo Brie Artesanal' },
    { key: 'queijos__queijo_parmesao', prefix: 'qp', label: 'Queijo Parmesão Curado' },
    { key: 'queijos__queijo_gouda_emmental', prefix: 'qg', label: 'Queijo Gouda Holandês' },
    { key: 'cafes__cafe_em_graos', prefix: 'cg', label: 'Café em Grãos Especial' },
    { key: 'cafes__cafe_em_capsula', prefix: 'cc', label: 'Café em Cápsula Intenso' },
    { key: 'cafes_e_chas__cafe_soluvel', prefix: 'cs', label: 'Café Solúvel Liofilizado' },
    { key: 'cafes_e_chas__cha_em_sache_infusao', prefix: 'ct', label: 'Chá Especial Infusão' },
    { key: 'chocolates__chocolate_amargo', prefix: 'cha', label: 'Chocolate Amargo 70%' },
    { key: 'chocolates__chocolate_ao_leite', prefix: 'chl', label: 'Chocolate ao Leite Belga' },
    { key: 'chocolates__trufa_bombom', prefix: 'cht', label: 'Trufa Belga Cacau' },
    { key: 'doces__doce_de_leite', prefix: 'ddl', label: 'Doce de Leite Mineiro' },
  ];

  for (const spec of specs) {
    for (let i = 1; i <= 4; i += 1) {
      storeSkus.push({
        id: `mambo__${spec.prefix}_${i}`,
        network: 'mambo',
        store_sku_id: `${spec.prefix}_${i}`,
        product_id: `prod_${spec.prefix}_${i}`,
        gtin: null,
        store_product_name: `${spec.label} Edição ${i} 200g`,
        brand: `Marca ${spec.prefix.toUpperCase()} ${i}`,
        measurement_unit: 'un',
        price: 15 + i,
        regular_price: 15 + i,
        in_stock: true,
        image_url: `https://cdn.mambo.com.br/${spec.prefix}-${i}.jpg`,
        product_url: `https://www.mambo.com.br/p/${spec.prefix}-${i}`,
        mapped_product_type_key: spec.key,
        updated_at: '2026-12-21T01:00:00.000Z',
      });
    }
  }

  const store = new InMemoryDiscoveryGraphStore({ taxonomyNodes, storeSkus });

  // 1) Default (sem limitPerInterest e sem globalLimit): 8 por interesse * 3 interesses = 24
  const defaultRes = await getInterestRecommendationsForStore(
    {
      uid: 'uid_balanced_default',
      interests: ['queijos_frios', 'cafes_especiais', 'chocolates_doces'],
      store: 'mambo',
    },
    { store },
  );

  assert.equal(defaultRes.limit_per_interest, 8);
  assert.equal(defaultRes.limit, 60);
  assert.equal(defaultRes.total_recommendations, 24);
  assert.deepEqual(
    defaultRes.interests.map((b) => b.items.length),
    [8, 8, 8],
    'Default deve devolver 8 itens por interesse com orçamento global 60',
  );

  // 2) Orçamento global apertado (limitPerInterest: 12, globalLimit: 10) -> round-robin balanceado [4, 3, 3]
  const tightRes = await getInterestRecommendationsForStore(
    {
      uid: 'uid_balanced_tight',
      interests: ['queijos_frios', 'cafes_especiais', 'chocolates_doces'],
      store: 'mambo',
      limitPerInterest: 12,
      globalLimit: 10,
    },
    { store },
  );

  assert.equal(tightRes.limit_per_interest, 12);
  assert.equal(tightRes.limit, 10);
  assert.equal(tightRes.total_recommendations, 10);
  assert.deepEqual(
    tightRes.interests.map((b) => b.items.length),
    [4, 3, 3],
    'Orçamento global deve ser distribuído de forma balanceada (round-robin) entre todos os interesses',
  );
});


