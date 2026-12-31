import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildVtexDepartmentSearchUrl,
  InMemoryStoreSkuIndexStore,
  mergeMinCategoryRank,
  parseStMarcheProductsBatchPage,
  parseStoreSkuIndexDoc,
  parseVtexProductsPageForIndex,
  shouldSkipRedundantStoreSkuWrite,
} from './storeEanIndexService.ts';
import {
  buildObaCatalogSearchUrl,
  parseObaVtexProductsPage,
} from './obaHortifrutiConnectorService.ts';
import {
  buildGtinNetworkPresenceMap,
  evaluateDiscoveryHygiene,
  isExemptFromPriceSanityCap,
  isProductAllowedBySeason,
  scoreDiscoveryCandidate,
  selectDiverseShowcaseCards,
} from './discoveryShowcaseEngine.ts';
import {
  getInterestRecommendationsForStore,
  hydrateOccasionTaxonomyKeysFromStoreSkuIndex,
  InMemoryDiscoveryGraphStore,
  invalidateDiscoveryGraphCaches,
  type ActiveStockTaxonomySummary,
  type DiscoveryTaxonomyNode,
  type StoreSkuIndexRawRecord,
} from './discoveryGraphService.ts';
import {
  generateHydratedOccasionPlan,
  type OccasionModelRunnerInput,
} from './discoveryOccasionPlanService.ts';
import { InMemoryPromptRegistryStore } from './promptRegistryService.ts';

// =============================================================================
// FRENTE 1 — `category_rank` por departamento + VTEX OrderByTopSaleDESC
// =============================================================================

test('Frente 1: VTEX department URL aplica O=OrderByTopSaleDESC e parsers gravam category_rank resetado por departamento com Math.min em duplicatas', async () => {
  const mamboUrl = buildVtexDepartmentSearchUrl({
    baseUrl: 'https://www.mambo.com.br',
    leafIdPath: '10/20',
    salesChannel: '1',
    from: 0,
    to: 49,
  });
  assert.ok(mamboUrl.includes('O=OrderByTopSaleDESC'), 'VTEX department URL deve ordenar por OrderByTopSaleDESC');

  const customOrderUrl = buildVtexDepartmentSearchUrl({
    baseUrl: 'https://www.mambo.com.br',
    leafIdPath: '10/20',
    from: 50,
    to: 99,
    orderBy: 'OrderByPriceASC',
  });
  assert.ok(customOrderUrl.includes('O=OrderByPriceASC'));
  assert.ok(!customOrderUrl.includes('OrderByTopSaleDESC'));

  const obaDeptUrl = buildObaCatalogSearchUrl({ departmentId: '2', from: 0, to: 49 });
  assert.ok(obaDeptUrl.includes('O=OrderByTopSaleDESC'), 'Oba department URL deve aplicar OrderByTopSaleDESC');

  const nowIso = '2026-12-30T10:00:00.000Z';
  const makeVtexProd = (id: string, itemId: string, name: string) => ({
    productId: id,
    productName: name,
    brand: 'Marca X',
    categories: ['/Bebidas/Vinhos/'],
    items: [
      {
        itemId,
        nameComplete: name,
        ean: '',
        images: [{ imageUrl: `https://cdn.mambo.com.br/${itemId}.jpg` }],
        sellers: [
          {
            sellerId: '1',
            sellerDefault: true,
            commertialOffer: { Price: 49.9, ListPrice: 59.9, IsAvailable: true, AvailableQuantity: 5 },
          },
        ],
      },
    ],
  });

  // Departamento A (offset 0): SKU 100 na posição 1, SKU 200 na posição 2
  const deptAPage1 = parseVtexProductsPageForIndex({
    network: 'mambo',
    payload: [makeVtexProd('p1', 'sku100', 'Vinho Tinto A 750ml'), makeVtexProd('p2', 'sku200', 'Vinho Tinto B 750ml')],
    nowIso,
    rankOffset: 0,
  });
  assert.equal(deptAPage1.skuRecords.find((r) => r.store_sku_id === 'sku100')?.category_rank, 1);
  assert.equal(deptAPage1.skuRecords.find((r) => r.store_sku_id === 'sku200')?.category_rank, 2);

  // Departamento A (página 2, offset 50): SKU 300 na posição 51
  const deptAPage2 = parseVtexProductsPageForIndex({
    network: 'mambo',
    payload: [makeVtexProd('p3', 'sku300', 'Vinho Tinto C 750ml')],
    nowIso,
    rankOffset: 50,
  });
  assert.equal(deptAPage2.skuRecords[0]?.category_rank, 51);

  // Departamento B (reset para offset 0): SKU 200 aparece em posição 1 -> Math.min(2, 1) = 1
  const deptBPage1 = parseVtexProductsPageForIndex({
    network: 'mambo',
    payload: [makeVtexProd('p2', 'sku200', 'Vinho Tinto B 750ml')],
    nowIso,
    rankOffset: 0,
  });
  assert.equal(deptBPage1.skuRecords[0]?.category_rank, 1);

  assert.equal(mergeMinCategoryRank(12, 3), 3);
  assert.equal(mergeMinCategoryRank(null, 7), 7);
  assert.equal(mergeMinCategoryRank(4, undefined), 4);
  assert.equal(mergeMinCategoryRank(null, null), null);

  // Upsert em lote mantém sempre o menor category_rank quando o mesmo SKU aparece 2x
  const memStore = new InMemoryStoreSkuIndexStore();
  await memStore.upsertSkuRecordsBatchWithStats([
    ...deptAPage1.skuRecords,
    ...deptBPage1.skuRecords,
  ]);
  const savedSku200 = await memStore.getByNetworkAndSku('mambo', 'sku200');
  assert.equal(savedSku200?.category_rank, 1, 'SKU em múltiplos departamentos deve preservar o menor category_rank');

  // Shopify (St. Marche) preserva ordem nativa com offset
  const stMarcheParsed = parseStMarcheProductsBatchPage({
    payload: {
      products: [
        {
          id: 901,
          title: 'Azeite Extra Virgem 500ml',
          handle: 'azeite-500ml',
          vendor: 'Produtor Y',
          images: [{ src: 'https://cdn.marche.com.br/a.jpg' }],
          variants: [{ id: 9011, sku: 'sm901', price: '42.90', available: true }],
        },
        {
          id: 902,
          title: 'Azeite Orgânico 500ml',
          handle: 'azeite-org-500ml',
          vendor: 'Produtor Z',
          images: [{ src: 'https://cdn.marche.com.br/b.jpg' }],
          variants: [{ id: 9021, sku: 'sm902', price: '54.90', available: true }],
        },
      ],
    },
    nowIso,
    rankOffset: 250,
  });
  assert.equal(stMarcheParsed.skuRecords[0]?.category_rank, 251);
  assert.equal(stMarcheParsed.skuRecords[1]?.category_rank, 252);

  // Oba parser também aplica offset + index + 1
  const obaParsed = parseObaVtexProductsPage({
    payload: [makeVtexProd('o1', 'oba1', 'Maçã Gala 1kg')],
    nowIso,
    rankOffset: 10,
  });
  assert.equal(obaParsed.skuRecords[0]?.category_rank, 11);

  // Compatibilidade retroativa em parseStoreSkuIndexDoc (sem category_rank não quebra)
  const legacyDoc = parseStoreSkuIndexDoc({
    network: 'mambo',
    store_sku_id: 'legacy1',
    store_product_name: 'Arroz Tipo 1 5kg',
    price: 29.9,
    in_stock: true,
    updated_at: nowIso,
  });
  assert.ok(legacyDoc);
  assert.equal(legacyDoc.category_rank, undefined);

  const rankedDoc = parseStoreSkuIndexDoc({
    network: 'mambo',
    store_sku_id: 'ranked1',
    store_product_name: 'Arroz Tipo 1 5kg',
    price: 29.9,
    in_stock: true,
    category_rank: 4,
    updated_at: nowIso,
  });
  assert.equal(rankedDoc?.category_rank, 4);

  // Preserva economia do Firestore: skip de escrita redundante considera category_rank
  const nowMs = Date.parse(nowIso);
  assert.equal(
    shouldSkipRedundantStoreSkuWrite({
      existingData: {
        price: 29.9,
        regular_price: 29.9,
        promo_price: null,
        loyalty_price: null,
        in_stock: true,
        store_product_name: 'Arroz Tipo 1 5kg',
        brand: null,
        gtin: null,
        image_url: null,
        product_url: null,
        measurement_unit: null,
        unit_multiplier: null,
        mapped_product_type_key: null,
        category_rank: 4,
        last_seen_at: nowIso,
      },
      incomingRecord: {
        price: 29.9,
        regular_price: 29.9,
        promo_price: null,
        loyalty_price: null,
        in_stock: true,
        store_product_name: 'Arroz Tipo 1 5kg',
        brand: null,
        gtin: null,
        image_url: null,
        product_url: null,
        measurement_unit: null,
        unit_multiplier: null,
        mapped_product_type_key: null,
        category_rank: 4,
      },
      effectiveMappedProductTypeKey: null,
      nowMs,
    }),
    true,
    'Documento idêntico (<24h) com mesmo category_rank deve ser pulado',
  );
});

// =============================================================================
// FRENTE 2 — Higiene, Ranking Curva A e Diversidade no Carrossel de Sugestões
// =============================================================================

test('Frente 2.1: Filtros de Higiene validam estoque, preço, imagem, exclusão de carrinho, trava sazonal e teto R$ 300 com exceção vinhos/destilados', () => {
  const baseCandidate = {
    in_stock: true,
    price: 49.9,
    regular_price: 59.9,
    promo_price: 49.9,
    loyalty_price: null,
    image_url: 'https://cdn.example.com/prod.jpg',
    gtin: '7891149105007',
    store_sku_id: 'sku_ok',
    product_id: 'prod_ok',
    id: 'mambo__sku_ok',
    network: 'mambo',
    store_product_name: 'Queijo Brie Artesanal 200g',
    mapped_product_type_key: 'queijos__queijo_brie_camembert',
  };

  const julyDate = new Date('2026-07-15T12:00:00.000Z');
  const novDate = new Date('2026-11-20T12:00:00.000Z');
  const decDate = new Date('2026-12-10T12:00:00.000Z');
  const marDate = new Date('2026-03-22T12:00:00.000Z');
  const aprDate = new Date('2026-04-05T12:00:00.000Z');

  assert.equal(evaluateDiscoveryHygiene(baseCandidate, { nowDate: julyDate }).ok, true);
  assert.equal(
    evaluateDiscoveryHygiene({ ...baseCandidate, in_stock: false }, { nowDate: julyDate }).reason,
    'out_of_stock',
  );
  assert.equal(
    evaluateDiscoveryHygiene(
      { ...baseCandidate, price: 0, regular_price: 0, promo_price: null },
      { nowDate: julyDate },
    ).reason,
    'invalid_price',
  );
  assert.equal(
    evaluateDiscoveryHygiene(
      { ...baseCandidate, image_url: 'https://cdn.example.com/placeholder.png' },
      { nowDate: julyDate },
    ).reason,
    'invalid_image',
  );

  // Exclusão de carrinho por GTIN e por store_sku_id
  assert.equal(
    evaluateDiscoveryHygiene(baseCandidate, {
      nowDate: julyDate,
      excludeGtins: ['7891149105007'],
    }).reason,
    'excluded_in_cart',
  );
  assert.equal(
    evaluateDiscoveryHygiene(baseCandidate, {
      nowDate: julyDate,
      excludeSkuIds: ['sku_ok'],
    }).reason,
    'excluded_in_cart',
  );

  // Trava sazonal: Panettone/Chocottone/Kit Natalino (apenas nov–dez)
  assert.equal(isProductAllowedBySeason('Panettone Frutas 500g', 'padaria__panettone', julyDate), false);
  assert.equal(isProductAllowedBySeason('Chocottone Trufado 400g', 'doces__bolo', aprDate), false);
  assert.equal(isProductAllowedBySeason('Kit Natalino Especial', 'cestas__kit', julyDate), false);
  assert.equal(isProductAllowedBySeason('Panettone Frutas 500g', 'padaria__panettone', novDate), true);
  assert.equal(isProductAllowedBySeason('Chocottone Trufado 400g', 'doces__bolo', decDate), true);

  // Trava sazonal: Ovo de Páscoa (apenas mar–abr)
  assert.equal(isProductAllowedBySeason('Ovo de Páscoa Ao Leite 250g', 'chocolates__ovo_de_pascoa', julyDate), false);
  assert.equal(isProductAllowedBySeason('Ovo de Páscoa Ao Leite 250g', 'chocolates__ovo_de_pascoa', decDate), false);
  assert.equal(isProductAllowedBySeason('Ovo de Páscoa Ao Leite 250g', 'chocolates__ovo_de_pascoa', marDate), true);
  assert.equal(isProductAllowedBySeason('Ovo de Páscoa Ao Leite 250g', 'chocolates__ovo_de_pascoa', aprDate), true);

  // Teto de sanidade de preço (> R$ 300 bloqueado, exceto vinhos, espumantes e destilados)
  assert.equal(
    evaluateDiscoveryHygiene(
      { ...baseCandidate, price: 349.9, regular_price: 349.9, promo_price: null },
      { nowDate: julyDate },
    ).reason,
    'price_above_cap',
  );
  assert.equal(
    isExemptFromPriceSanityCap('Vinagre de Vinho Tinto Envelhecido 500ml', 'molhos_e_temperos__vinagre'),
    false,
    'Vinagre de vinho não deve receber exceção de bebida alcoólica',
  );
  assert.equal(
    evaluateDiscoveryHygiene(
      {
        ...baseCandidate,
        store_product_name: 'Vinho Tinto Reserva Safra Especial 750ml',
        mapped_product_type_key: 'vinhos__vinho_tinto',
        price: 420.0,
        regular_price: 420.0,
        promo_price: null,
      },
      { nowDate: julyDate },
    ).ok,
    true,
    'Vinho acima de R$ 300 deve ser permitido',
  );
  assert.equal(
    evaluateDiscoveryHygiene(
      {
        ...baseCandidate,
        store_product_name: 'Single Malt Whisky 12 Anos 750ml',
        mapped_product_type_key: 'destilados__whisky',
        price: 389.0,
        regular_price: 389.0,
        promo_price: null,
      },
      { nowDate: julyDate },
    ).ok,
    true,
    'Destilado acima de R$ 300 deve ser permitido',
  );
});

test('Frente 2.2 e 2.3: Ranking Determinístico (oferta real 10–50% + Curva A + frescor 48h) e Trava de Diversidade (máx 2/PTK, máx 1/marca no mesmo PTK, round-robin 8–12 cards)', async () => {
  invalidateDiscoveryGraphCaches();
  const nowDate = new Date('2026-07-15T12:00:00.000Z');
  const freshIso = '2026-07-15T06:00:00.000Z'; // 6h atrás (<= 48h)
  const staleIso = '2026-07-10T06:00:00.000Z'; // 5 dias atrás (> 48h)

  // Teste unitário direto dos sinais de ranking
  const presenceMap = buildGtinNetworkPresenceMap([
    { gtin: '7890001112223', network: 'mambo' },
    { gtin: '7890001112223', network: 'paodeacucar' },
    { gtin: '7890001112223', network: 'stmarche' },
    { gtin: '7890009998887', network: 'mambo' },
  ]);

  const promoRank1Fresh = scoreDiscoveryCandidate(
    {
      price: 24,
      regular_price: 30,
      promo_price: 24, // 20% desconto real
      category_rank: 1,
      gtin: '7890001112223',
      last_seen_at: freshIso,
    },
    { nowMs: nowDate.getTime(), gtinNetworkCountByGtin: presenceMap },
  );
  const fakePromo70Pct = scoreDiscoveryCandidate(
    {
      price: 9,
      regular_price: 30,
      promo_price: 9, // 70% fora da faixa 10–50% -> ignorado como oferta real
      category_rank: 1,
      gtin: '7890001112223',
      last_seen_at: freshIso,
    },
    { nowMs: nowDate.getTime(), gtinNetworkCountByGtin: presenceMap },
  );
  const tinyPromo5Pct = scoreDiscoveryCandidate(
    {
      price: 28.5,
      regular_price: 30,
      promo_price: 28.5, // 5% abaixo do piso de 10%
      category_rank: 1,
      gtin: '7890001112223',
      last_seen_at: freshIso,
    },
    { nowMs: nowDate.getTime(), gtinNetworkCountByGtin: presenceMap },
  );
  const staleRank50 = scoreDiscoveryCandidate(
    {
      price: 30,
      regular_price: 30,
      promo_price: null,
      category_rank: 50,
      gtin: '7890009998887',
      last_seen_at: staleIso,
    },
    { nowMs: nowDate.getTime(), gtinNetworkCountByGtin: presenceMap },
  );

  assert.equal(promoRank1Fresh.is_real_promo, true);
  assert.equal(promoRank1Fresh.is_fresh_48h, true);
  assert.equal(promoRank1Fresh.gtin_network_count, 3);
  assert.equal(fakePromo70Pct.is_real_promo, false);
  assert.equal(tinyPromo5Pct.is_real_promo, false);
  assert.equal(staleRank50.is_fresh_48h, false);
  assert.ok(promoRank1Fresh.total_score > fakePromo70Pct.total_score);
  assert.ok(fakePromo70Pct.total_score > staleRank50.total_score);

  // Teste integrado em `getInterestRecommendationsForStore`:
  // - Panettone em julho descartado
  // - Queijo > R$ 300 descartado
  // - Item já no carrinho por store_sku_id descartado
  // - Mesma marca dentro do mesmo PTK limitada a 1 SKU
  // - Mesmo PTK limitado a 2 SKUs
  // - Round-robin entre 2 interesses entregando 10 cards finais (faixa 8–12)
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    { product_type_key: 'queijos__queijo_azul', display_name: 'Queijo Azul', category: 'Frios', subcategoria: 'Queijos', storage_location: 'Geladeira', functional_family: null },
    { product_type_key: 'queijos__queijo_brie_camembert', display_name: 'Queijo Brie', category: 'Frios', subcategoria: 'Queijos', storage_location: 'Geladeira', functional_family: null },
    { product_type_key: 'queijos__queijo_parmesao', display_name: 'Queijo Parmesão', category: 'Frios', subcategoria: 'Queijos', storage_location: 'Geladeira', functional_family: null },
    { product_type_key: 'cafes__cafe_em_graos', display_name: 'Café em Grãos', category: 'Cafés', subcategoria: 'Cafés', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'cafes__cafe_em_capsula', display_name: 'Café em Cápsula', category: 'Cafés', subcategoria: 'Cafés', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'cafes_e_chas__cafe_soluvel', display_name: 'Café Solúvel', category: 'Cafés', subcategoria: 'Cafés', storage_location: 'Despensa', functional_family: null },
  ];

  const mkSku = (
    skuId: string,
    ptk: string,
    name: string,
    brand: string,
    price: number,
    extra?: Partial<StoreSkuIndexRawRecord>,
  ): StoreSkuIndexRawRecord => ({
    id: `mambo__${skuId}`,
    network: 'mambo',
    store_sku_id: skuId,
    product_id: `prod_${skuId}`,
    gtin: null,
    store_product_name: name,
    brand,
    measurement_unit: 'un',
    price,
    regular_price: price,
    promo_price: null,
    in_stock: true,
    image_url: `https://cdn.mambo.com.br/${skuId}.jpg`,
    product_url: `https://www.mambo.com.br/p/${skuId}`,
    mapped_product_type_key: ptk,
    last_seen_at: freshIso,
    updated_at: freshIso,
    ...extra,
  });

  const storeSkus: StoreSkuIndexRawRecord[] = [
    // Queijo Azul: 2 SKUs da MESMA marca "Marca A" (só 1 pode entrar) + 2 de marcas distintas (teto PTK = 2)
    mkSku('qa_a1', 'queijos__queijo_azul', 'Queijo Azul Serra 150g', 'Marca A', 24, { regular_price: 30, promo_price: 24, category_rank: 1 }),
    mkSku('qa_a2', 'queijos__queijo_azul', 'Queijo Azul Reserva 180g', 'Marca A', 26, { category_rank: 2 }),
    mkSku('qa_b1', 'queijos__queijo_azul', 'Queijo Azul Campo 160g', 'Marca B', 25, { category_rank: 3 }),
    mkSku('qa_c1', 'queijos__queijo_azul', 'Queijo Azul Nobre 170g', 'Marca C', 27, { category_rank: 10 }),
    // Queijo Brie: 1 acima do teto R$ 300 (descartado), 1 no carrinho via excludeSkuIds (descartado), 2 válidos
    mkSku('qb_expensive', 'queijos__queijo_brie_camembert', 'Queijo Brie Roda Inteira 3kg', 'Marca Luxo', 380),
    mkSku('qb_cart', 'queijos__queijo_brie_camembert', 'Queijo Brie No Carrinho 125g', 'Marca Cart', 22),
    mkSku('qb_1', 'queijos__queijo_brie_camembert', 'Queijo Brie Clássico 125g', 'Marca D', 21, { category_rank: 4 }),
    mkSku('qb_2', 'queijos__queijo_brie_camembert', 'Queijo Brie Cremoso 140g', 'Marca E', 23, { category_rank: 6 }),
    // Queijo Parmesão: 2 válidos
    mkSku('qp_1', 'queijos__queijo_parmesao', 'Queijo Parmesão Capa Preta 200g', 'Marca F', 29, { category_rank: 2 }),
    mkSku('qp_2', 'queijos__queijo_parmesao', 'Queijo Parmesão Cunhas 200g', 'Marca G', 31, { category_rank: 5 }),
    // Cafés: 1 sazonal fora de época (Panettone de café em julho -> descartado!) + 6 válidos em 3 PTKs
    mkSku('cg_natal', 'cafes__cafe_em_graos', 'Panettone com Café Especial 500g', 'Marca Natal', 45),
    mkSku('cg_1', 'cafes__cafe_em_graos', 'Café em Grãos Cerrado 250g', 'Torra 1', 32, { regular_price: 40, promo_price: 32, category_rank: 1 }),
    mkSku('cg_2', 'cafes__cafe_em_graos', 'Café em Grãos Sul de Minas 250g', 'Torra 2', 36, { category_rank: 4 }),
    mkSku('cc_1', 'cafes__cafe_em_capsula', 'Café em Cápsula Intenso 10un', 'Torra 3', 24, { category_rank: 2 }),
    mkSku('cc_2', 'cafes__cafe_em_capsula', 'Café em Cápsula Lungo 10un', 'Torra 4', 25, { category_rank: 5 }),
    mkSku('cs_1', 'cafes_e_chas__cafe_soluvel', 'Café Solúvel Liofilizado 100g', 'Torra 5', 22, { category_rank: 3 }),
    mkSku('cs_2', 'cafes_e_chas__cafe_soluvel', 'Café Solúvel Gourmet 100g', 'Torra 6', 23, { category_rank: 8 }),
  ];

  const store = new InMemoryDiscoveryGraphStore({ taxonomyNodes, storeSkus });

  const result = await getInterestRecommendationsForStore(
    {
      uid: 'uid_wave2_showcase',
      interests: ['queijos_frios', 'cafes_especiais'],
      store: 'mambo',
      excludeSkuIds: ['qb_cart'],
      limitPerInterest: 8,
      globalLimit: 10,
      nowDate,
    },
    { store },
  );

  assert.equal(result.total_recommendations, 10, 'Round-robin deve entregar 10 cards finais');
  assert.deepEqual(
    result.interests.map((b) => b.items.length),
    [5, 5],
    'Round-robin deve balancear igualmente entre os 2 interesses selecionados',
  );

  const allItems = result.interests.flatMap((b) => b.items);
  assert.ok(!allItems.some((i) => i.store_sku_id === 'qb_expensive'), 'Item > R$ 300 não-bebida deve ser filtrado');
  assert.ok(!allItems.some((i) => i.store_sku_id === 'qb_cart'), 'Item no carrinho por store_sku_id deve ser filtrado');
  assert.ok(!allItems.some((i) => i.store_sku_id === 'cg_natal'), 'Panettone em julho deve ser bloqueado pela trava sazonal');
  assert.ok(!allItems.some((i) => i.store_sku_id === 'qa_a2'), 'Segunda opção da mesma Marca A no mesmo PTK deve ser bloqueada');

  // Valida teto estrito: máx 2 SKUs por PTK e máx 1 SKU por marca dentro do mesmo PTK
  const ptkCount = new Map<string, number>();
  const brandPerPtkCount = new Map<string, number>();
  for (const item of allItems) {
    ptkCount.set(item.product_type_key, (ptkCount.get(item.product_type_key) ?? 0) + 1);
    if (item.brand) {
      const k = `${item.product_type_key}::${item.brand.toLowerCase()}`;
      brandPerPtkCount.set(k, (brandPerPtkCount.get(k) ?? 0) + 1);
    }
  }
  for (const [ptk, count] of ptkCount.entries()) {
    assert.ok(count <= 2, `PTK ${ptk} excedeu teto de 2 SKUs (got ${count})`);
  }
  for (const [k, count] of brandPerPtkCount.entries()) {
    assert.ok(count <= 1, `Marca+PTK ${k} excedeu teto de 1 SKU por marca no mesmo PTK (got ${count})`);
  }

  // Oferta real + category_rank 1 vence no topo do interesse Queijos e Cafés
  assert.equal(result.interests[0]?.items[0]?.store_sku_id, 'qa_a1');
  assert.equal(result.interests[1]?.items[0]?.store_sku_id, 'cg_1');

  // Valida também selectDiverseShowcaseCards direto (round-robin produzindo 8–12 cards)
  const diverseDirect = selectDiverseShowcaseCards({
    interestBuckets: [
      {
        interestId: 'int_a',
        candidates: [
          { id: '1', ptk: 'p1', brand: 'B1' },
          { id: '2', ptk: 'p1', brand: 'B1' }, // mesma marca mesmo ptk -> bloqueado
          { id: '3', ptk: 'p1', brand: 'B2' },
          { id: '4', ptk: 'p1', brand: 'B3' }, // 3o item mesmo ptk -> bloqueado
        ],
      },
      {
        interestId: 'int_b',
        candidates: [
          { id: '5', ptk: 'p2', brand: 'B1' }, // mesma marca B1 em OUTRO ptk -> permitido!
          { id: '6', ptk: 'p2', brand: 'B2' },
        ],
      },
    ],
    getProductTypeKey: (x) => x.ptk,
    getBrandKey: (x) => x.brand,
    maxCards: 12,
  });
  assert.deepEqual(
    diverseDirect.cards.map((c) => c.id),
    ['1', '5', '3', '6'],
    'Round-robin deve intercalar interesses e permitir mesma marca apenas em PTKs distintos',
  );
});

// =============================================================================
// FRENTE 3 — Ocasiões (`mobile_discovery_occasion`) no mesmo motor + whitelist por rede
// =============================================================================

test('Frente 3: generateHydratedOccasionPlan filtra whitelist viva pelas redes do usuário (via summary cacheado, 0 full scans) e hidrata com Higiene + Ranking Curva A', async () => {
  invalidateDiscoveryGraphCaches();
  const julyDate = new Date('2026-07-15T12:00:00.000Z');
  const freshIso = '2026-07-15T08:00:00.000Z';

  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'queijos__queijo_brie_camembert',
      display_name: 'Queijo Brie',
      product_type_label: 'Queijo Brie',
      culinary_form_class: 'sliceable_dairy',
      category: 'Frios',
      subcategoria: 'Queijos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'vinhos__vinho_tinto',
      display_name: 'Vinho Tinto',
      product_type_label: 'Vinho Tinto',
      culinary_form_class: 'ready_beverage',
      category: 'Bebidas',
      subcategoria: 'Vinhos',
      storage_location: 'Despensa',
      functional_family: null,
    },
    {
      product_type_key: 'paes__pao_italiano',
      display_name: 'Pão Italiano',
      product_type_label: 'Pão Italiano',
      culinary_form_class: 'ready_solid',
      category: 'Padaria',
      subcategoria: 'Pães',
      storage_location: 'Despensa',
      functional_family: null,
    },
  ];

  // Summary cacheado: `paes__pao_italiano` só tem estoque no St. Marche, NÃO no Mambo!
  const mockSummary: ActiveStockTaxonomySummary = {
    ok: true,
    cached: true,
    total_active_skus: 10,
    total_active_keys: 3,
    by_key: new Map([
      [
        'queijos__queijo_brie_camembert',
        { sku_count: 4, by_network: { mambo: 3, stmarche: 1 }, available_networks: ['mambo', 'stmarche'] },
      ],
      [
        'vinhos__vinho_tinto',
        { sku_count: 2, by_network: { mambo: 2 }, available_networks: ['mambo'] },
      ],
      [
        'paes__pao_italiano',
        { sku_count: 3, by_network: { stmarche: 3 }, available_networks: ['stmarche'] },
      ],
    ]),
  };

  const storeSkus: StoreSkuIndexRawRecord[] = [
    // Mambo Queijo Brie:
    // - 1 acima do teto R$ 300 -> bloqueado pela Higiene
    // - 1 sazonal Panettone (teste de defesa) -> bloqueado pela Higiene
    // - 1 sem promo rank 40 -> perde para oferta real rank 1
    // - 1 oferta real 25% + rank 1 + fresco -> vence em 1º lugar!
    {
      id: 'mambo__brie_expensive',
      network: 'mambo',
      store_sku_id: 'brie_expensive',
      product_id: 'p_exp',
      gtin: null,
      store_product_name: 'Queijo Brie Roda Gigante 4kg',
      brand: 'Luxo',
      measurement_unit: 'un',
      price: 450,
      regular_price: 450,
      promo_price: null,
      in_stock: true,
      image_url: 'https://cdn.mambo.com.br/brie-exp.jpg',
      product_url: 'https://www.mambo.com.br/p/exp',
      mapped_product_type_key: 'queijos__queijo_brie_camembert',
      category_rank: 1,
      last_seen_at: freshIso,
      updated_at: freshIso,
    },
    {
      id: 'mambo__brie_slow',
      network: 'mambo',
      store_sku_id: 'brie_slow',
      product_id: 'p_slow',
      gtin: null,
      store_product_name: 'Queijo Brie Comum 125g',
      brand: 'Marca Lenta',
      measurement_unit: 'un',
      price: 22,
      regular_price: 22,
      promo_price: null,
      in_stock: true,
      image_url: 'https://cdn.mambo.com.br/brie-slow.jpg',
      product_url: 'https://www.mambo.com.br/p/slow',
      mapped_product_type_key: 'queijos__queijo_brie_camembert',
      category_rank: 40,
      last_seen_at: '2026-07-01T00:00:00.000Z',
      updated_at: '2026-07-01T00:00:00.000Z',
    },
    {
      id: 'mambo__brie_top',
      network: 'mambo',
      store_sku_id: 'brie_top',
      product_id: 'p_top',
      gtin: '7894445556661',
      store_product_name: 'Queijo Brie Artesanal 125g',
      brand: 'Marca Top',
      measurement_unit: 'un',
      price: 24,
      regular_price: 32,
      promo_price: 24, // 25% real promo
      in_stock: true,
      image_url: 'https://cdn.mambo.com.br/brie-top.jpg',
      product_url: 'https://www.mambo.com.br/p/top',
      mapped_product_type_key: 'queijos__queijo_brie_camembert',
      category_rank: 1,
      last_seen_at: freshIso,
      updated_at: freshIso,
    },
    // St. Marche Queijo Brie (NÃO deve aparecer pois o usuário escolheu networks: ['mambo'])
    {
      id: 'stmarche__brie_sm',
      network: 'stmarche',
      store_sku_id: 'brie_sm',
      product_id: 'p_sm',
      gtin: null,
      store_product_name: 'Queijo Brie St Marche 125g',
      brand: 'Marca SM',
      measurement_unit: 'un',
      price: 19,
      regular_price: 19,
      promo_price: null,
      in_stock: true,
      image_url: 'https://cdn.marche.com.br/brie-sm.jpg',
      product_url: 'https://www.marche.com.br/p/sm',
      mapped_product_type_key: 'queijos__queijo_brie_camembert',
      category_rank: 1,
      last_seen_at: freshIso,
      updated_at: freshIso,
    },
    // Mambo Vinho > R$ 300 -> PERMITIDO pela exceção de vinhos/espumantes/destilados!
    {
      id: 'mambo__vinho_reserva',
      network: 'mambo',
      store_sku_id: 'vinho_reserva',
      product_id: 'p_vinho',
      gtin: '7895556667772',
      store_product_name: 'Vinho Tinto Gran Reserva 750ml',
      brand: 'Vinícola Sul',
      measurement_unit: 'un',
      price: 360,
      regular_price: 450,
      promo_price: 360,
      in_stock: true,
      image_url: 'https://cdn.mambo.com.br/vinho.jpg',
      product_url: 'https://www.mambo.com.br/p/vinho',
      mapped_product_type_key: 'vinhos__vinho_tinto',
      category_rank: 2,
      last_seen_at: freshIso,
      updated_at: freshIso,
    },
  ];

  const store = new InMemoryDiscoveryGraphStore({ taxonomyNodes, storeSkus });
  let capturedNetworkFilter: string | null | undefined;
  const origList = store.listInStockSkusByTaxonomyKeys!.bind(store);
  store.listInStockSkusByTaxonomyKeys = async (keys, options) => {
    capturedNetworkFilter = options?.network;
    return origList(keys, options);
  };

  let capturedPromptInput: OccasionModelRunnerInput | null = null;
  const plan = await generateHydratedOccasionPlan(
    {
      occasionQuery: 'Noite de queijos e vinhos',
      networks: ['mambo'],
      nowDate: julyDate,
    },
    {
      store,
      promptStore: new InMemoryPromptRegistryStore(),
      listTaxonomyNodes: async () => taxonomyNodes,
      listActiveStockSummary: async () => mockSummary,
      modelRunner: async (input) => {
        capturedPromptInput = input;
        return {
          occasion_title: 'Noite de queijos e vinhos',
          occasion_summary: 'Seleção prática para receber bem.',
          slots: [
            {
              slot_id: 'tabua',
              slot_title: 'Queijos e vinhos',
              items: [
                {
                  product_type_key: 'queijos__queijo_brie_camembert',
                  quantity: 1,
                  unit: 'un',
                  subtitle: 'Clássico cremoso',
                  reason: 'Combina perfeitamente com vinho tinto.',
                },
                {
                  product_type_key: 'vinhos__vinho_tinto',
                  quantity: 1,
                  unit: 'un',
                  subtitle: 'Tinto encorpado',
                  reason: 'Harmoniza com queijos maturados.',
                },
              ],
            },
          ],
          omitted_notes: [],
        };
      },
    },
  );

  // 1) Whitelist viva enviada à IA exclui `paes__pao_italiano` (só tinha estoque no St. Marche)
  const promptInput = capturedPromptInput as OccasionModelRunnerInput | null;
  assert.ok(promptInput);
  assert.ok(
    promptInput.user_prompt.includes('queijos__queijo_brie_camembert'),
    'Chave com estoque no Mambo deve entrar na whitelist',
  );
  assert.ok(
    promptInput.user_prompt.includes('vinhos__vinho_tinto'),
    'Vinho com estoque no Mambo deve entrar na whitelist',
  );
  assert.ok(
    !promptInput.user_prompt.includes('paes__pao_italiano'),
    'Chave sem estoque nas redes selecionadas pelo usuário NÃO pode entrar na whitelist enviada à IA',
  );
  assert.equal(plan.stats.whitelist_nodes_count, 2);

  // 2) Consulta seletiva por rede única usou o filtro de índice composto `{ network: 'mambo' }`
  assert.equal(capturedNetworkFilter, 'mambo');

  // 3) Hidratação aplicou Higiene (descartou brie R$ 450, manteve vinho R$ 360) + Ranking Curva A (brie_top em 1º)
  const items = plan.slots[0]!.items;
  assert.equal(items.length, 2);

  const brieItem = items.find((i) => i.product_type_key === 'queijos__queijo_brie_camembert')!;
  assert.ok(brieItem);
  assert.ok(
    !brieItem.skus.some((s) => s.best_offer.store_sku_id === 'brie_expensive'),
    'Queijo > R$ 300 deve ser barrado pela Higiene na hidratação de Ocasiões',
  );
  assert.ok(
    brieItem.skus.every((s) => s.available_stores.every((net) => net === 'mambo')),
    'Apenas redes selecionadas pelo usuário podem aparecer nos SKUs hidratados',
  );
  assert.equal(
    brieItem.skus[0]?.best_offer.store_sku_id,
    'brie_top',
    'SKU com oferta real + category_rank 1 + fresco deve liderar a hidratação',
  );

  const vinhoItem = items.find((i) => i.product_type_key === 'vinhos__vinho_tinto')!;
  assert.ok(vinhoItem);
  assert.equal(vinhoItem.skus.length, 1);
  assert.equal(vinhoItem.skus[0]?.best_offer.store_sku_id, 'vinho_reserva');

  // 4) Testa também exclusão direta de carrinho na hidratação de Ocasiões
  const excludedHydration = await hydrateOccasionTaxonomyKeysFromStoreSkuIndex({
    productTypeKeys: ['queijos__queijo_brie_camembert'],
    activeWhitelistByKey: new Map(taxonomyNodes.map((n) => [n.product_type_key, n])),
    store,
    networks: ['mambo'],
    excludeGtins: ['7894445556661'],
    nowDate: julyDate,
  });
  const brieAfterExclude = excludedHydration.nodes_by_key.get('queijos__queijo_brie_camembert')!;
  assert.ok(
    !brieAfterExclude.skus.some((s) => s.gtin === '7894445556661'),
    'SKU excluído por GTIN no carrinho não pode aparecer na hidratação de Ocasiões',
  );
});
