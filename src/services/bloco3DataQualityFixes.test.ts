import assert from 'node:assert/strict';
import test from 'node:test';

import { hasExplicitAlcoholFreeEvidence } from '../engines/taxonomy.ts';
import {
  extractVtexThreeTierPrices,
  InMemoryStoreSkuIndexStore,
  isPromoScaleOutlier,
  parseStMarcheProductsBatchPage,
  parseVtexProductsPageForIndex,
  resolveThreeTierPrices,
  shouldSkipRedundantStoreSkuWrite,
  syncSpStoreEanIndexAndBatchPrices,
  type IndexedMarketOfferUpsert,
  type StoreEanIndexCheckpointDoc,
  type StoreEanIndexRecord,
  type StoreEanIndexStore,
  type StoreEanIndexedNetworkSlug,
} from './storeEanIndexService.ts';
import {
  buildDeterministicTaxonomyClassifier,
  classifyStoreSkuDeterministicallyByTaxonomy,
  createStoreSkuLayer1And2Resolver,
  hasBeerAlcoholFreeMarker,
  hasExplicitPositiveAbvMarker,
  isContradictoryBeerAlcoholGtinMapping,
  type BackfillTaxonomySeedDoc,
} from './storeSkuTaxonomyBackfillService.ts';

class MockStoreEanIndexStore implements StoreEanIndexStore {
  checkpoint: StoreEanIndexCheckpointDoc | null = null;
  async upsertIndexRecordsBatch(records: ReadonlyArray<StoreEanIndexRecord>): Promise<number> {
    return records.length;
  }
  async upsertMarketOffersBatch(offers: ReadonlyArray<IndexedMarketOfferUpsert>): Promise<number> {
    return offers.length;
  }
  async lookupByEan(
    _ean: string,
  ): Promise<Partial<Record<StoreEanIndexedNetworkSlug, StoreEanIndexRecord>>> {
    return {};
  }
  async lookupBatchByEans(
    _eans: ReadonlyArray<string>,
  ): Promise<Map<string, Partial<Record<StoreEanIndexedNetworkSlug, StoreEanIndexRecord>>>> {
    return new Map();
  }
  async listAllEntries(): Promise<StoreEanIndexRecord[]> {
    return [];
  }
  async listStMarcheDeparaSkus(): Promise<
    Map<string, { catalog_id: string | null; product_type_key: string | null }>
  > {
    return new Map();
  }
  async getCheckpoint(): Promise<StoreEanIndexCheckpointDoc | null> {
    return this.checkpoint;
  }
  async saveCheckpoint(doc: StoreEanIndexCheckpointDoc): Promise<void> {
    this.checkpoint = doc;
  }
}

const BEER_TAXONOMY_SEEDS: BackfillTaxonomySeedDoc[] = [
  {
    id: 'cervejas__cerveja_sem_alcool',
    product_type_key: 'cervejas__cerveja_sem_alcool',
    produto_generico: 'Cerveja Sem Álcool',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    search_aliases: ['cerveja sem alcool', 'cerveja zero', 'cerveja 0.0'],
    active: true,
  },
  {
    id: 'cervejas__cerveja_leve_low_carb_sem_gluten',
    product_type_key: 'cervejas__cerveja_leve_low_carb_sem_gluten',
    produto_generico: 'Cerveja Leve / Low Carb / Sem Glúten',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    search_aliases: ['cerveja sem gluten', 'cerveja low carb', 'cerveja zero acucar'],
    active: true,
  },
  {
    id: 'cervejas__cerveja_lager_puro_malte',
    product_type_key: 'cervejas__cerveja_lager_puro_malte',
    produto_generico: 'Cerveja Lager / Puro Malte',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    search_aliases: ['cerveja lager', 'cerveja puro malte'],
    active: true,
  },
  {
    id: 'cervejas__cerveja_pilsen',
    product_type_key: 'cervejas__cerveja_pilsen',
    produto_generico: 'Cerveja Pilsen',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    search_aliases: ['cerveja pilsen'],
    active: true,
  },
  {
    id: 'cervejas__cerveja_artesanal_ipa',
    product_type_key: 'cervejas__cerveja_artesanal_ipa',
    produto_generico: 'Cerveja IPA / APA',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    search_aliases: ['cerveja ipa', 'cerveja apa'],
    active: true,
  },
  {
    id: 'cervejas__cerveja_trigo_weiss_witbier',
    product_type_key: 'cervejas__cerveja_trigo_weiss_witbier',
    produto_generico: 'Cerveja de Trigo (Weiss / Witbier)',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    search_aliases: ['cerveja weiss', 'cerveja witbier'],
    active: true,
  },
  {
    id: 'cervejas__cerveja_escura_stout_malzbier',
    product_type_key: 'cervejas__cerveja_escura_stout_malzbier',
    produto_generico: 'Cerveja Escura (Stout / Malzbier)',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    search_aliases: ['cerveja malzbier', 'cerveja stout'],
    active: true,
  },
  {
    id: 'cervejas__cerveja_outras_especiais',
    product_type_key: 'cervejas__cerveja_outras_especiais',
    produto_generico: 'Outras Cervejas Especiais',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    search_aliases: ['cerveja sour', 'cerveja especial'],
    active: true,
  },
];

// ============================================================================
// FRENTE 1 — `promo_outlier_escala` (VTEX / Mambo)
// ============================================================================
test('Frente 1: descarta promo_outlier_escala na VTEX preservando regular_price e mantem promocoes legitimas', () => {
  // Helper puro
  assert.equal(isPromoScaleOutlier(0.99, 129.9), true);
  assert.equal(isPromoScaleOutlier(5.0, 40.0), true); // 87,5% off (> 75%)
  assert.equal(isPromoScaleOutlier(0.99, 15.0), true); // < R$ 1 com regular >= R$ 15
  assert.equal(isPromoScaleOutlier(15.9, 19.9), false); // ~20% off legítimo
  assert.equal(isPromoScaleOutlier(24.0, 40.0), false); // 40% off legítimo
  assert.equal(isPromoScaleOutlier(10.0, 40.0), false); // exatamente 75% (limite não excedido)

  // resolveThreeTierPrices descarta promo corrompida e protege loyalty corrompido
  const resolvedOutlier = resolveThreeTierPrices({
    price: 0.99,
    regularPrice: 129.9,
    promoPrice: 0.99,
    loyaltyPrice: 0.89,
  });
  assert.deepEqual(resolvedOutlier, {
    price: 129.9,
    regular_price: 129.9,
    promo_price: null,
    loyalty_price: null,
  });

  // extractVtexThreeTierPrices com ListPrice 129.90 e Price 0.99 + teaser 10% OFF
  const vtexOutlier = extractVtexThreeTierPrices({
    ListPrice: 129.9,
    Price: 0.99,
    Teasers: [
      {
        Name: 'Clube 10% OFF',
        Conditions: { MinimumQuantity: 1 },
        Effects: { Parameters: [{ Name: 'PercentualDiscount', Value: '10' }] },
      },
    ],
  });
  assert.equal(vtexOutlier.price, 129.9);
  assert.equal(vtexOutlier.regular_price, 129.9);
  assert.equal(vtexOutlier.promo_price, null);
  assert.equal(vtexOutlier.loyalty_price, 116.91);

  // Promoção legítima (30% off) permanece preservada
  const vtexLegitPromo = extractVtexThreeTierPrices({
    ListPrice: 25.0,
    Price: 17.5,
  });
  assert.deepEqual(vtexLegitPromo, {
    price: 17.5,
    regular_price: 25.0,
    promo_price: 17.5,
    loyalty_price: null,
  });

  // Parser completo VTEX não grava preço corrompido em `store_sku_index`
  const nowIso = '2027-01-02T12:00:00.000Z';
  const parsedVtex = parseVtexProductsPageForIndex({
    network: 'mambo',
    nowIso,
    payload: [
      {
        productId: 'p-outlier',
        productName: 'Azeite Extra Virgem Garrafa 500ml',
        brand: 'Produtor Teste',
        categories: ['/Mercearia/Azeites/'],
        items: [
          {
            itemId: 'sku-outlier',
            ean: '7891000100103',
            images: [{ imageUrl: 'https://cdn.mambo.com.br/a.jpg' }],
            sellers: [
              {
                sellerDefault: true,
                commertialOffer: {
                  ListPrice: 129.9,
                  Price: 0.99,
                  AvailableQuantity: 5,
                  IsAvailable: true,
                },
              },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(parsedVtex.skuRecords.length, 1);
  assert.equal(parsedVtex.skuRecords[0]?.price, 129.9);
  assert.equal(parsedVtex.skuRecords[0]?.regular_price, 129.9);
  assert.equal(parsedVtex.skuRecords[0]?.promo_price, null);

  // shouldSkipRedundantStoreSkuWrite detecta a correção e NÃO pula a regravação de SKU contaminado
  const shouldSkip = shouldSkipRedundantStoreSkuWrite({
    existingData: {
      price: 0.99,
      regular_price: 129.9,
      promo_price: 0.99,
      loyalty_price: null,
      in_stock: true,
      store_product_name: 'Azeite Extra Virgem Garrafa 500ml',
      image_url: 'https://cdn.mambo.com.br/a.jpg',
      category_rank: 1,
      gtin: '7891000100103',
      mapped_product_type_key: null,
      last_seen_at: '2027-01-02T10:00:00.000Z',
    },
    incomingRecord: parsedVtex.skuRecords[0] as unknown as Record<string, unknown>,
    nowMs: Date.parse(nowIso),
  });
  assert.equal(shouldSkip, false, 'SKU contaminado deve ser regravado na proxima passada');
});

// ============================================================================
// FRENTE 2 — Taxonomia de Cervejas + Trava de GTIN Contraditório
// ============================================================================
test('Frente 2: precedencia maxima sem_alcool, fallback lager_puro_malte e trava contra GTIN contraditorio', () => {
  const activeKeys = new Set(BEER_TAXONOMY_SEEDS.map((d) => d.product_type_key));
  const classifier = buildDeterministicTaxonomyClassifier(BEER_TAXONOMY_SEEDS, activeKeys);
  const classify = (title: string) =>
    classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'mambo',
      storeProductName: title,
      storeCategoryPaths: ['Bebidas > Cervejas'],
      classifier,
    });

  // 2.1 Precedência máxima de cerveja_sem_alcool (inclusive quando há estilo no título)
  const alcoholFreeTitles = [
    'Cerveja Pilsen Zero Lata 350ml',
    'Cerveja Lager Sem Álcool Long Neck 330ml',
    'Cerveja IPA 0,0% Lata 350ml',
    'Cerveja Weiss 0.0 Garrafa 500ml',
    'Cerveja Malzbier Zero Álcool Lata 350ml',
    'Cerveja 0% Lata 350ml',
    'Cerveja 0 Lata 350ml',
    'Cerveja 0.0% Pack 6 Unidades 330ml',
  ];
  for (const title of alcoholFreeTitles) {
    assert.equal(
      classify(title)?.mapped_product_type_key,
      'cervejas__cerveja_sem_alcool',
      `Esperado cerveja_sem_alcool para "${title}"`,
    );
  }

  // Falsos positivos bloqueados: volumes (350ml, 600ml) e atributos nutricionais (zero açúcar, sem glúten)
  assert.equal(hasBeerAlcoholFreeMarker('Cerveja Lata 350ml'), false);
  assert.equal(hasBeerAlcoholFreeMarker('Cerveja Garrafa 600ml'), false);
  assert.equal(hasBeerAlcoholFreeMarker('Cerveja Zero Açúcar Lata 350ml'), false);
  assert.equal(hasBeerAlcoholFreeMarker('Cerveja Zero Glúten Long Neck 355ml'), false);
  assert.equal(hasBeerAlcoholFreeMarker('Cerveja Zero Carb 350ml'), false);

  assert.equal(
    classify('Cerveja Zero Açúcar Lata 350ml')?.mapped_product_type_key,
    'cervejas__cerveja_leve_low_carb_sem_gluten',
  );
  assert.equal(
    classify('Cerveja Sem Glúten Long Neck 330ml')?.mapped_product_type_key,
    'cervejas__cerveja_leve_low_carb_sem_gluten',
  );

  // hasExplicitAlcoholFreeEvidence (taxonomy.ts) coerente com 0%, cerveja 0 e zero sem atributo nutricional
  assert.equal(hasExplicitAlcoholFreeEvidence(['CERVEJA 0% LATA 350ML']), true);
  assert.equal(hasExplicitAlcoholFreeEvidence(['CERVEJA 0 LATA 350ML']), true);
  assert.equal(hasExplicitAlcoholFreeEvidence(['CERVEJA PILSEN ZERO 350ML']), true);
  assert.equal(hasExplicitAlcoholFreeEvidence(['CERVEJA ZERO ACUCAR 350ML']), false);
  assert.equal(hasExplicitAlcoholFreeEvidence(['CERVEJA LATA 350ML']), false);

  // 2.2 Fallback de cervejas sem estilo explícito -> lager_puro_malte (e não outras_especiais)
  assert.equal(
    classify('Cerveja Lata 350ml')?.mapped_product_type_key,
    'cervejas__cerveja_lager_puro_malte',
  );
  assert.equal(
    classify('Cerveja Garrafa 600ml')?.mapped_product_type_key,
    'cervejas__cerveja_lager_puro_malte',
  );
  // Cerveja artesanal/especial explícita continua em outras_especiais
  assert.equal(
    classify('Cerveja Catharina Sour Frutas Vermelhas 473ml')?.mapped_product_type_key,
    'cervejas__cerveja_outras_especiais',
  );

  // Detecção de ABV positivo (> 0%) sem falso positivo em 0% ou 100% malte
  assert.equal(hasExplicitPositiveAbvMarker('Cerveja Lager 5% Lata 350ml'), true);
  assert.equal(hasExplicitPositiveAbvMarker('Cerveja Pilsen 4,7% ABV 350ml'), true);
  assert.equal(hasExplicitPositiveAbvMarker('Cerveja 0,0% Lata 350ml'), false);
  assert.equal(hasExplicitPositiveAbvMarker('Cerveja 100% Puro Malte 350ml'), false);

  // 2.3 Trava contra GTIN contraditório (com preservação incondicional de manual_override)
  assert.equal(
    isContradictoryBeerAlcoholGtinMapping({
      gtinMappedKey: 'cervejas__cerveja_sem_alcool',
      storeProductName: 'Cerveja Lager 5% Lata 350ml',
    }),
    true,
  );
  assert.equal(
    isContradictoryBeerAlcoholGtinMapping({
      gtinMappedKey: 'cervejas__cerveja_sem_alcool',
      storeProductName: 'Cerveja Pilsen Garrafa 600ml',
    }),
    true,
  );
  assert.equal(
    isContradictoryBeerAlcoholGtinMapping({
      gtinMappedKey: 'cervejas__cerveja_lager_puro_malte',
      storeProductName: 'Cerveja 0,0% Lata 350ml',
    }),
    true,
  );

  const resolver = createStoreSkuLayer1And2Resolver({
    taxonomyDocs: BEER_TAXONOMY_SEEDS,
    catalogDocs: [
      {
        id: 'cat-sem-alc',
        data: {
          gtin: '7891149100019',
          product_type_key: 'cervejas__cerveja_sem_alcool',
          manual_override: false,
        },
      },
      {
        id: 'cat-lager',
        data: {
          gtin: '7891149100026',
          product_type_key: 'cervejas__cerveja_lager_puro_malte',
          manual_override: false,
        },
      },
      {
        id: 'cat-manual',
        data: {
          gtin: '7891149100033',
          product_type_key: 'cervejas__cerveja_sem_alcool',
          manual_override: true,
        },
      },
    ],
    treeDocs: [],
  });

  // GTIN contaminado como sem_alcool NÃO sobrescreve cerveja alcoólica (ABV > 0% ou sem marcador zero)
  const alcoholicResolved = resolver.resolveAll3Layers({
    network: 'paodeacucar',
    gtin: '7891149100019',
    store_product_name: 'Cerveja Pilsen 4,7% Lata 350ml',
    store_category_path: 'Bebidas > Cervejas',
  });
  assert.equal(alcoholicResolved?.mapped_product_type_key, 'cervejas__cerveja_pilsen');
  assert.equal(alcoholicResolved?.mapping_source, 'taxonomy_deterministic');

  const standardBeerResolved = resolver.resolveAll3Layers({
    network: 'paodeacucar',
    gtin: '7891149100019',
    store_product_name: 'Cerveja Garrafa 600ml',
    store_category_path: 'Bebidas > Cervejas',
  });
  assert.equal(standardBeerResolved?.mapped_product_type_key, 'cervejas__cerveja_lager_puro_malte');
  assert.equal(standardBeerResolved?.mapping_source, 'taxonomy_deterministic');

  // Sentido inverso: GTIN alcoólico NÃO sobrescreve cerveja explicitamente 0,0%
  const zeroBeerResolved = resolver.resolveAll3Layers({
    network: 'mambo',
    gtin: '7891149100026',
    store_product_name: 'Cerveja 0,0% Long Neck 330ml',
    store_category_path: 'Bebidas > Cervejas',
  });
  assert.equal(zeroBeerResolved?.mapped_product_type_key, 'cervejas__cerveja_sem_alcool');
  assert.equal(zeroBeerResolved?.mapping_source, 'taxonomy_deterministic');

  // Curadoria humana (`manual_override: true`) é preservada incondicionalmente
  const manualOverrideResolved = resolver.resolveAll3Layers({
    network: 'mambo',
    gtin: '7891149100033',
    store_product_name: 'Cerveja Garrafa 600ml',
    store_category_path: 'Bebidas > Cervejas',
  });
  assert.equal(manualOverrideResolved?.mapped_product_type_key, 'cervejas__cerveja_sem_alcool');
  assert.equal(manualOverrideResolved?.mapping_source, 'catalog_gtin');
});

// ============================================================================
// FRENTE 3 — `category_rank` em GPA (Pão de Açúcar) e St. Marche (Shopify)
// ============================================================================
test('Frente 3A: GPA grava category_rank numerico reiniciado em 1 por departamento com Math.min em duplicatas e nao sobrescreve com null', async () => {
  const nowIso = '2027-01-02T12:00:00.000Z';
  const eanStore = new MockStoreEanIndexStore();
  const skuStore = new InMemoryStoreSkuIndexStore();

  let gpaCallCount = 0;
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://api.vendas.gpa.digital/pa/search/category-page') {
      gpaCallCount += 1;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const dept = String(body.multiCategory ?? '');
      if (gpaCallCount === 1) {
        return new Response(
          JSON.stringify({
            totalPages: 1,
            products: [
              {
                id: 1001,
                sku: 'gpa-a1',
                name: 'Arroz Tipo 1 5kg',
                price: 29.9,
                stock: true,
                categories: [dept],
              },
              {
                id: 1002,
                sku: 'gpa-shared',
                name: 'Azeite Extra Virgem 500ml',
                price: 44.9,
                stock: true,
                categories: [dept],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          totalPages: 1,
          products: [
            {
              id: 1002,
              sku: 'gpa-shared',
              name: 'Azeite Extra Virgem 500ml',
              price: 44.9,
              stock: true,
              categories: [dept],
            },
            {
              id: 1003,
              sku: 'gpa-b2',
              name: 'Feijao Carioca 1kg',
              price: 8.9,
              stock: true,
              categories: [dept],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  await syncSpStoreEanIndexAndBatchPrices(
    {
      networks: ['paodeacucar'],
      maxGpaDepartmentPages: 2,
      maxGpaDetailLookups: 0,
    },
    {
      store: eanStore,
      skuStore,
      fetchFn: mockFetch,
      nowFn: () => new Date(nowIso),
      jitterSleepFn: async () => {},
    },
  );

  const a1 = await skuStore.getByNetworkAndSku('paodeacucar', 'gpa-a1');
  const shared = await skuStore.getByNetworkAndSku('paodeacucar', 'gpa-shared');
  const b2 = await skuStore.getByNetworkAndSku('paodeacucar', 'gpa-b2');

  assert.equal(a1?.category_rank, 1);
  assert.equal(shared?.category_rank, 1, 'SKU presente no dept 1 (pos 2) e dept 2 (pos 1) deve manter Math.min = 1');
  assert.equal(b2?.category_rank, 2, 'Dept 2 deve reiniciar contagem em 1 (segundo item = 2)');

  // Um upsert posterior com category_rank: null NÃO deve apagar o rank numérico válido
  await skuStore.upsertSkuRecordsBatchWithStats([
    {
      ...a1!,
      price: 30.9,
      category_rank: null,
      updated_at: '2027-01-02T13:00:00.000Z',
      last_seen_at: '2027-01-02T13:00:00.000Z',
    },
  ]);
  const a1After = await skuStore.getByNetworkAndSku('paodeacucar', 'gpa-a1');
  assert.equal(a1After?.category_rank, 1, 'category_rank numerico nao deve ser sobrescrito por null');
});

test('Frente 3B: St. Marche zera category_rank em 1 por colecao/product_type entre paginas e preserva Math.min em duplicatas', async () => {
  const nowIso = '2027-01-02T12:00:00.000Z';

  // Teste unitário do parser com múltiplas categorias na mesma página
  const counterMap = new Map<string, number>();
  const page1 = parseStMarcheProductsBatchPage({
    nowIso,
    rankCounterByCategory: counterMap,
    payload: {
      products: [
        {
          id: 1,
          title: 'Cerveja Lager 350ml',
          handle: 'cerveja-1',
          product_type: 'Bebidas',
          variants: [{ id: 11, sku: 'sm-beb-1', price: '5.90', available: true }],
        },
        {
          id: 2,
          title: 'Azeite Virgem 500ml',
          handle: 'azeite-1',
          product_type: 'Mercearia',
          variants: [{ id: 21, sku: 'sm-mer-1', price: '39.90', available: true }],
        },
        {
          id: 3,
          title: 'Agua Mineral 500ml',
          handle: 'agua-2',
          product_type: 'Bebidas',
          variants: [{ id: 31, sku: 'sm-beb-2', price: '2.90', available: true }],
        },
      ],
    },
  });

  const page2 = parseStMarcheProductsBatchPage({
    nowIso,
    rankCounterByCategory: counterMap,
    payload: {
      products: [
        {
          id: 4,
          title: 'Suco Integral 1L',
          handle: 'suco-3',
          product_type: 'Bebidas',
          variants: [{ id: 41, sku: 'sm-beb-3', price: '14.90', available: true }],
        },
        {
          id: 5,
          title: 'Arroz Organico 1kg',
          handle: 'arroz-2',
          product_type: 'Mercearia',
          variants: [{ id: 51, sku: 'sm-mer-2', price: '12.90', available: true }],
        },
        {
          id: 6,
          title: 'Detergente Neutro 500ml',
          handle: 'detergente-1',
          product_type: 'Limpeza',
          variants: [{ id: 61, sku: 'sm-lim-1', price: '3.90', available: true }],
        },
      ],
    },
  });

  assert.equal(page1.skuRecords.find((r) => r.store_sku_id === 'sm-beb-1')?.category_rank, 1);
  assert.equal(page1.skuRecords.find((r) => r.store_sku_id === 'sm-beb-2')?.category_rank, 2);
  assert.equal(page1.skuRecords.find((r) => r.store_sku_id === 'sm-mer-1')?.category_rank, 1);
  assert.equal(page2.skuRecords.find((r) => r.store_sku_id === 'sm-beb-3')?.category_rank, 3);
  assert.equal(page2.skuRecords.find((r) => r.store_sku_id === 'sm-mer-2')?.category_rank, 2);
  assert.equal(page2.skuRecords.find((r) => r.store_sku_id === 'sm-lim-1')?.category_rank, 1);

  // Teste integrado em syncStMarcheBatchPrices com 2 páginas (página 1 com 250 itens + página 2 com nova categoria)
  const eanStore = new MockStoreEanIndexStore();
  const skuStore = new InMemoryStoreSkuIndexStore();
  const page1Products = Array.from({ length: 250 }, (_, idx) => ({
    id: 1000 + idx,
    title: `Produto Mercearia ${idx + 1}`,
    handle: `merc-${idx + 1}`,
    product_type: 'Mercearia',
    variants: [{ id: 2000 + idx, sku: `sm-p1-${idx + 1}`, price: '10.00', available: true }],
  }));
  const page2Products = [
    {
      id: 9001,
      title: 'Queijo Brie 125g',
      handle: 'brie-1',
      product_type: 'Laticínios',
      variants: [{ id: 9011, sku: 'sm-lat-1', price: '22.90', available: true }],
    },
    {
      id: 1000,
      title: 'Produto Mercearia 1',
      handle: 'merc-1',
      product_type: 'Mercearia',
      variants: [{ id: 2000, sku: 'sm-p1-1', price: '10.00', available: true }],
    },
  ];

  const mockFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('page=1')) {
      return new Response(JSON.stringify({ products: page1Products }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('page=2')) {
      return new Response(JSON.stringify({ products: page2Products }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ products: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  await syncSpStoreEanIndexAndBatchPrices(
    {
      networks: ['stmarche'],
      maxStMarchePages: 2,
    },
    {
      store: eanStore,
      skuStore,
      fetchFn: mockFetch,
      nowFn: () => new Date(nowIso),
      jitterSleepFn: async () => {},
    },
  );

  const lat1 = await skuStore.getByNetworkAndSku('stmarche', 'sm-lat-1');
  const dupMerc1 = await skuStore.getByNetworkAndSku('stmarche', 'sm-p1-1');
  assert.equal(
    lat1?.category_rank,
    1,
    'Categoria nova na pagina 2 do St. Marche deve iniciar em 1 (e nao em 251)',
  );
  assert.equal(
    dupMerc1?.category_rank,
    1,
    'SKU repetido na pagina 2 (pos 251 da categoria) deve manter Math.min = 1',
  );
});
