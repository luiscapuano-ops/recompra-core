import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getActiveNetworks,
  getRetailNetworkMetadata,
  isObaHortifrutiEnabled,
  isRetailNetworkEnabled,
  listRetailNetworks,
  OBA_HORTIFRUTI_FEATURE_FLAG_ENV,
  OBA_HORTIFRUTI_NETWORK_METADATA,
  OBA_HORTIFRUTI_SLUG,
  type RetailNetworkMetadata,
} from '../config/retailNetworks.ts';
import { withRecompraUtm } from '../utils/recompraUtm.ts';
import express from 'express';
import http from 'node:http';
import {
  getActiveRetailerSlugs,
  normalizeRetailerSlug,
  SUPPORTED_RETAILER_SLUGS,
} from './discoveryGraphService.ts';
import { normalizeStoreAislePath } from './storeAisleDeParaService.ts';
import { getRegisteredNetworkSlugs } from './storeCategoryTreeService.ts';
import {
  getActiveNightlyCatalogRotationOrder,
  getActiveStoreSkuIndexNetworks,
  parseVtexProductsPageForIndex,
  STORE_SKU_INDEXED_NETWORKS,
  type StoreEanIndexStore,
} from './storeEanIndexService.ts';
import {
  buildDefaultParetoWarmupStatus,
  buildParetoSliceRequests,
  getActiveParetoNetworks,
  PARETO_DEPARTMENTS,
  parseParetoRetailerPayload,
} from './paretoCatalogWarmupService.ts';
import { getManagedOverviewNetworks } from '../functions/governanceConsole.ts';
import { InMemoryPipelineOrchestratorStore } from './masterPipelineOrchestrator.ts';
import { createAdminEanOracleAndIndexRouter } from '../functions/eanOracleAndIndexRoutes.ts';
import { createCronPipelineRouter } from '../functions/pipelineRoutes.ts';
import { createQuoteRouter } from '../functions/quoteRoutes.ts';
import {
  assertAllowedObaEndpointUrl,
  buildObaCatalogSearchUrl,
  buildObaOneClickCartUrl,
  classifyObaEan,
  computeObaCartClickQuantity,
  consolidateObaCatalogToStoreSkuIndex,
  parseObaVtexProductsPage,
  validateObaSpSalesChannelAndRegion,
  type ObaFetchLike,
  type ObaSkuIndexWriter,
  type ObaStoreSkuIndexRecord,
} from './obaHortifrutiConnectorService.ts';

const SAMPLE_OBA_WEIGHABLE_PRODUCT = {
  productId: '8821',
  productName: 'Banana Prata Oba Unidade',
  brand: 'OBA',
  link: 'https://www.obahortifruti.com.br/banana-prata-oba-unidade/p',
  categories: ['/Hortifruti/Frutas/'],
  items: [
    {
      itemId: '11047',
      name: 'Banana Prata Oba Unidade',
      nameComplete: 'Banana Prata Oba Unidade',
      ean: '2005597',
      measurementUnit: 'kg',
      unitMultiplier: 0.13,
      images: [
        {
          imageUrl: 'https://obahortifruti.vteximg.com.br/arquivos/ids/12345/banana-prata.jpg',
        },
      ],
      sellers: [
        {
          sellerId: '1',
          sellerDefault: true,
          addToCartLink:
            'https://www.obahortifruti.com.br/checkout/cart/add?sku=11047&qty=1&seller=1&sc=1&price=1599&cv=_&sc=1',
          commertialOffer: {
            Price: 15.99,
            ListPrice: 17.99,
            AvailableQuantity: 99999,
            IsAvailable: true,
          },
        },
      ],
    },
  ],
};

const SAMPLE_OBA_WEIGHABLE_01_PRODUCT = {
  productId: '9910',
  productName: 'Tomate Italiano Oba Kg',
  brand: 'OBA',
  link: 'https://www.obahortifruti.com.br/tomate-italiano-oba-kg/p',
  categories: ['/Hortifruti/Legumes/'],
  items: [
    {
      itemId: '22001',
      nameComplete: 'Tomate Italiano Oba Kg',
      ean: '2001234',
      measurementUnit: 'kg',
      unitMultiplier: 0.1,
      sellers: [
        {
          sellerId: '1',
          sellerDefault: true,
          addToCartLink:
            'https://www.obahortifruti.com.br/checkout/cart/add?sku=22001&qty=1&seller=1&sc=1',
          commertialOffer: {
            Price: 12.9,
            ListPrice: 12.9,
            AvailableQuantity: 500,
            IsAvailable: true,
          },
        },
      ],
    },
  ],
};

const SAMPLE_OBA_PACKAGED_PRODUCT = {
  productId: '675',
  productName: 'Leite Integral Pasteurizado Tipo A Xandô 1L',
  brand: 'XANDO',
  link: 'https://www.obahortifruti.com.br/leite-integral-pasteurizado-tipo-a-xando-1l/p',
  categories: ['/Laticinios/Leites/'],
  items: [
    {
      itemId: '2645',
      nameComplete: 'Leite Integral Pasteurizado Tipo A Xandô 1L',
      ean: '7896623100011',
      measurementUnit: 'un',
      unitMultiplier: 1,
      images: [
        {
          imageUrl: 'https://obahortifruti.vteximg.com.br/arquivos/ids/99999/leite-xando.jpg',
        },
      ],
      sellers: [
        {
          sellerId: '1',
          sellerDefault: true,
          addToCartLink:
            'https://www.obahortifruti.com.br/checkout/cart/add?sku=2645&qty=1&seller=1&sc=1',
          commertialOffer: {
            Price: 13.99,
            ListPrice: 13.99,
            AvailableQuantity: 10,
            IsAvailable: true,
          },
        },
      ],
    },
  ],
};

const SAMPLE_OBA_OUT_OF_STOCK_PRODUCT = {
  productId: '777',
  productName: 'Azeite Extra Virgem 500ml',
  brand: 'OBA',
  link: 'https://www.obahortifruti.com.br/azeite-extra-virgem-500ml/p',
  categories: ['/Mercearia/Azeites/'],
  items: [
    {
      itemId: '7770',
      nameComplete: 'Azeite Extra Virgem 500ml',
      ean: '7891000100103',
      measurementUnit: 'un',
      unitMultiplier: 1,
      sellers: [
        {
          sellerId: '1',
          sellerDefault: true,
          commertialOffer: {
            Price: 49.9,
            ListPrice: 49.9,
            AvailableQuantity: 0,
            IsAvailable: false,
          },
        },
      ],
    },
  ],
};

test('withRecompraUtm preserva parametros repetidos VTEX e insere as 3 UTMs antes de #/cart', () => {
  const raw =
    'https://www.obahortifruti.com.br/checkout/cart/add?sku=11047&qty=5&seller=1&sc=1&sku=2645&qty=2&seller=1&sc=1#/cart';
  const result = withRecompraUtm(raw, 'checkout');

  const hashIdx = result.indexOf('#/cart');
  assert.ok(hashIdx > 0, 'Deve manter o fragmento #/cart no final');
  assert.ok(result.endsWith('#/cart'), 'Fragmento #/cart deve permanecer ao final da URL');

  const utmSourceIdx = result.indexOf('utm_source=recompra');
  const utmMediumIdx = result.indexOf('utm_medium=checkout');
  const utmCampaignIdx = result.indexOf('utm_campaign=recompra_checkout');

  assert.ok(utmSourceIdx > 0 && utmSourceIdx < hashIdx, 'utm_source deve vir antes de #/cart');
  assert.ok(utmMediumIdx > 0 && utmMediumIdx < hashIdx, 'utm_medium deve vir antes de #/cart');
  assert.ok(utmCampaignIdx > 0 && utmCampaignIdx < hashIdx, 'utm_campaign deve vir antes de #/cart');

  const parsed = new URL(result);
  assert.deepEqual(parsed.searchParams.getAll('sku'), ['11047', '2645']);
  assert.deepEqual(parsed.searchParams.getAll('qty'), ['5', '2']);
  assert.deepEqual(parsed.searchParams.getAll('seller'), ['1', '1']);
  assert.deepEqual(parsed.searchParams.getAll('sc'), ['1', '1']);
});

test('withRecompraUtm bloqueia protocolos nao HTTP(S) e URLs vazias', () => {
  assert.throws(() => withRecompraUtm('', 'checkout'));
  assert.throws(() => withRecompraUtm('javascript:alert(1)', 'checkout'));
  assert.throws(() => withRecompraUtm('data:text/html,<h1>x</h1>', 'checkout'));
});

test('buildObaOneClickCartUrl monta carrinho 1 clique multi-item com pesaveis e UTMs antes de #/cart', () => {
  assert.equal(computeObaCartClickQuantity({ desiredKg: 0.7, unitMultiplier: 0.1 }), 7);
  assert.equal(computeObaCartClickQuantity({ desiredKg: 0.65, unitMultiplier: 0.13 }), 5);
  assert.equal(computeObaCartClickQuantity({ qty: 3 }), 3);

  const url = buildObaOneClickCartUrl({
    items: [
      { itemId: '22001', desiredKg: 0.7, unitMultiplier: 0.1 },
      { itemId: '2645', qty: 2 },
    ],
    salesChannel: '1',
    defaultSellerId: '1',
  });

  assert.ok(
    url.startsWith(
      'https://www.obahortifruti.com.br/checkout/cart/add?sku=22001&qty=7&seller=1&sc=1&sku=2645&qty=2&seller=1&sc=1&',
    ),
    `URL inesperada: ${url}`,
  );
  assert.ok(url.endsWith('#/cart'));
  assert.ok(url.indexOf('utm_source=recompra') < url.indexOf('#/cart'));
  assert.ok(url.indexOf('utm_medium=checkout') < url.indexOf('#/cart'));
  assert.ok(url.indexOf('utm_campaign=recompra_checkout') < url.indexOf('#/cart'));

  assert.throws(() => buildObaOneClickCartUrl({ items: [] }));
  assert.throws(() =>
    buildObaOneClickCartUrl({ items: [{ itemId: 'bad sku/../../x', qty: 1 }] }),
  );
});

test('classifyObaEan diferencia codigo interno de pesavel de GTIN comercial GS1', () => {
  const weighable = classifyObaEan({
    rawEan: '2005597',
    measurementUnit: 'kg',
    unitMultiplier: 0.13,
  });
  assert.equal(weighable.rawEan, '2005597');
  assert.equal(weighable.commercialGtin, null);
  assert.equal(weighable.isInternalWeighableEan, true);

  const scale13Prefix2 = classifyObaEan({
    rawEan: '2000012345678',
    measurementUnit: 'kg',
    unitMultiplier: 0.1,
  });
  assert.equal(scale13Prefix2.commercialGtin, null);
  assert.equal(scale13Prefix2.isInternalWeighableEan, true);

  const packaged = classifyObaEan({
    rawEan: '7896623100011',
    measurementUnit: 'un',
    unitMultiplier: 1,
  });
  assert.equal(packaged.rawEan, '7896623100011');
  assert.equal(packaged.commercialGtin, '7896623100011');
  assert.equal(packaged.isInternalWeighableEan, false);
});

test('parseObaVtexProductsPage mapeia todos os campos VTEX e ancora taxonomia sem depender de EAN', () => {
  const nowIso = '2026-12-28T12:00:00.000Z';
  const result = parseObaVtexProductsPage({
    payload: [
      SAMPLE_OBA_WEIGHABLE_PRODUCT,
      SAMPLE_OBA_WEIGHABLE_01_PRODUCT,
      SAMPLE_OBA_PACKAGED_PRODUCT,
      SAMPLE_OBA_OUT_OF_STOCK_PRODUCT,
    ],
    nowIso,
    salesChannel: '1',
    resolveTaxonomyKey: ({ productName }) => {
      const lower = productName.toLowerCase();
      if (lower.includes('banana prata')) return 'frutas__banana_prata';
      if (lower.includes('tomate italiano')) return 'legumes__tomate_italiano';
      if (lower.includes('leite integral')) return 'leites__leite_integral';
      return null;
    },
  });

  assert.equal(result.productsScanned, 4);
  assert.equal(result.items.length, 4);
  assert.equal(result.weighableInternalEanCount, 2);

  // 1) Pesável com EAN interno (unitMultiplier 0.13)
  const banana = result.items[0];
  assert.ok(banana);
  assert.equal(banana.productId, '8821');
  assert.equal(banana.itemId, '11047');
  assert.equal(banana.brand, 'OBA');
  assert.equal(banana.measurementUnit, 'kg');
  assert.equal(banana.unitMultiplier, 0.13);
  assert.equal(banana.price, 15.99);
  assert.equal(banana.listPrice, 17.99);
  assert.equal(banana.availableQuantity, 99999);
  assert.equal(banana.isAvailable, true);
  assert.equal(banana.link, 'https://www.obahortifruti.com.br/banana-prata-oba-unidade/p');
  assert.ok(banana.addToCartLink?.includes('sku=11047'));
  assert.equal(banana.rawEan, '2005597');
  assert.equal(banana.commercialGtin, null);
  assert.equal(banana.isInternalWeighableEan, true);
  assert.equal(banana.mapped_product_type_key, 'frutas__banana_prata');

  const bananaRec = result.skuRecords.find((r) => r.docId === 'oba__11047');
  assert.ok(bananaRec);
  assert.equal(bananaRec.gtin, null);
  assert.equal(bananaRec.raw_ean, '2005597');
  assert.equal(bananaRec.is_internal_weighable_ean, true);
  assert.equal(bananaRec.unit_multiplier, 0.13);
  assert.equal(bananaRec.promo_price, 15.99);
  assert.equal(bananaRec.regular_price, 17.99);
  assert.equal(bananaRec.mapped_product_type_key, 'frutas__banana_prata');
  assert.equal(bananaRec.mapping_source, 'taxonomy_resolver');

  // 2) Pesável com unitMultiplier 0.1
  const tomateRec = result.skuRecords.find((r) => r.docId === 'oba__22001');
  assert.ok(tomateRec);
  assert.equal(tomateRec.gtin, null);
  assert.equal(tomateRec.unit_multiplier, 0.1);
  assert.equal(tomateRec.mapped_product_type_key, 'legumes__tomate_italiano');

  // 3) Industrializado com GTIN comercial válido
  const leiteRec = result.skuRecords.find((r) => r.docId === 'oba__2645');
  assert.ok(leiteRec);
  assert.equal(leiteRec.gtin, '7896623100011');
  assert.equal(leiteRec.is_internal_weighable_ean, false);
  assert.equal(leiteRec.unit_multiplier, 1);
  assert.equal(leiteRec.in_stock, true);
  assert.equal(leiteRec.mapped_product_type_key, 'leites__leite_integral');

  // 4) Indisponível (IsAvailable: false)
  const azeiteRec = result.skuRecords.find((r) => r.docId === 'oba__7770');
  assert.ok(azeiteRec);
  assert.equal(azeiteRec.in_stock, false);
  assert.equal(azeiteRec.available_quantity, 0);
});

test('SSRF guard e buildObaCatalogSearchUrl usam %20 e restringem hosts permitidos', () => {
  const searchUrl = buildObaCatalogSearchUrl({
    query: 'banana nanica',
    salesChannel: '1',
    from: 0,
    to: 49,
  });
  assert.ok(searchUrl.includes('ft=banana%20nanica'), 'Espaços devem ser codificados com %20');
  assert.ok(!searchUrl.includes('banana+nanica'), 'Nunca usar + em ft do Oba VTEX');
  assert.ok(searchUrl.includes('sc=1&_from=0&_to=49'));

  const cappedUrl = buildObaCatalogSearchUrl({ departmentId: '2', from: 2450, to: 3000 });
  assert.ok(cappedUrl.includes('_to=2499'), 'Deve respeitar limite da janela VTEX');

  assert.throws(() => assertAllowedObaEndpointUrl('http://www.obahortifruti.com.br/api/x'));
  assert.throws(() => assertAllowedObaEndpointUrl('https://evil.example/api/x'));
  assert.throws(() => assertAllowedObaEndpointUrl('https://169.254.169.254/latest/meta-data/'));
});

test('validateObaSpSalesChannelAndRegion valida regiao SP e sc ativo, rejeitando sc inativo', async () => {
  const capturedCookies: string[] = [];
  const okFetch: ObaFetchLike = async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers.Cookie) capturedCookies.push(headers.Cookie);

    if (url.includes('/api/checkout/pub/regions')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify([
            {
              id: 'v2.FE402C694A6D5293568FAD11FC526488',
              sellers: [
                { id: 'obaitaimbibi2', name: 'Oba Hortifruti | Loja Itaim Bibi 2 - São Paulo' },
              ],
            },
          ]),
      };
    }

    if (url.includes('sc=1')) {
      return {
        ok: true,
        status: 206,
        text: async () => JSON.stringify([SAMPLE_OBA_WEIGHABLE_PRODUCT]),
      };
    }

    return {
      ok: false,
      status: 400,
      text: async () => 'sc is inactive',
    };
  };

  const valid = await validateObaSpSalesChannelAndRegion({
    cep: '04538-133',
    salesChannel: '1',
    fetchFn: okFetch,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.salesChannel, '1');
  assert.equal(valid.regionId, 'v2.FE402C694A6D5293568FAD11FC526488');
  assert.equal(valid.spBranchSellerId, 'obaitaimbibi2');
  assert.equal(valid.catalogSellerId, '1');
  assert.equal(valid.sampleItemId, '11047');
  assert.equal(valid.samplePrice, 15.99);
  assert.ok(capturedCookies.some((c) => c.startsWith('vtex_segment=')));

  const inactiveSc = await validateObaSpSalesChannelAndRegion({
    cep: '04538-133',
    salesChannel: '2',
    fetchFn: okFetch,
  });
  assert.equal(inactiveSc.ok, false);
  assert.ok(inactiveSc.reason?.includes('sc=2'));
});

test('consolidateObaCatalogToStoreSkuIndex respeita feature flag, gate de SP e grava apenas fora de dryRun', async () => {
  let fetchCalls = 0;
  let writtenBatches: ObaStoreSkuIndexRecord[][] = [];

  const mockWriter: ObaSkuIndexWriter = {
    async upsertBatch(records) {
      writtenBatches.push([...records]);
      return records.length;
    },
  };

  const mockFetch: ObaFetchLike = async (input) => {
    fetchCalls += 1;
    const url = String(input);
    if (url.includes('/api/checkout/pub/regions')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify([
            {
              id: 'v2.FE402C694A6D5293568FAD11FC526488',
              sellers: [{ id: 'obaitaimbibi2', name: 'Oba Hortifruti | Loja Itaim Bibi 2' }],
            },
          ]),
      };
    }
    if (url.includes('sc=2')) {
      return { ok: false, status: 400, text: async () => 'sc is inactive' };
    }
    return {
      ok: true,
      status: 206,
      text: async () =>
        JSON.stringify([SAMPLE_OBA_WEIGHABLE_PRODUCT, SAMPLE_OBA_PACKAGED_PRODUCT]),
    };
  };

  // 1) Bloqueado por padrão (sem env flag e sem selectedNetworks)
  const blocked = await consolidateObaCatalogToStoreSkuIndex({
    envSource: {},
    fetchFn: mockFetch,
    writer: mockWriter,
    dryRun: false,
  });
  assert.equal(blocked.ok, false);
  assert.equal(fetchCalls, 0);
  assert.equal(writtenBatches.length, 0);
  assert.ok(blocked.blocked_reason?.includes('ENABLE_OBA_HORTIFRUTI=false'));

  // 2) Bloqueado se validação de sc SP falhar (não chama writer)
  const failedGate = await consolidateObaCatalogToStoreSkuIndex({
    envSource: { [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' },
    salesChannel: '2',
    fetchFn: mockFetch,
    writer: mockWriter,
    dryRun: false,
  });
  assert.equal(failedGate.ok, false);
  assert.equal(failedGate.sp_validation?.ok, false);
  assert.equal(writtenBatches.length, 0);

  // 3) dryRun: true com seleção explícita ('oba') não grava no Firestore
  const dryRes = await consolidateObaCatalogToStoreSkuIndex({
    envSource: {},
    selectedNetworks: ['oba'],
    salesChannel: '1',
    pageSize: 50,
    maxPagesPerQuery: 1,
    dryRun: true,
    fetchFn: mockFetch,
    writer: mockWriter,
    resolveTaxonomyKey: ({ productName }) =>
      productName.toLowerCase().includes('banana') ? 'frutas__banana_prata' : 'leites__leite_integral',
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dry_run, true);
  assert.equal(dryRes.skus_mapped, 2);
  assert.equal(dryRes.weighable_internal_ean_skus, 1);
  assert.equal(dryRes.taxonomy_anchored_skus, 2);
  assert.equal(dryRes.written_docs, 0);
  assert.equal(writtenBatches.length, 0);

  // 4) dryRun: false grava via writer mantendo unit_multiplier e mapped_product_type_key
  const liveRes = await consolidateObaCatalogToStoreSkuIndex({
    envSource: { [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' },
    salesChannel: '1',
    pageSize: 50,
    maxPagesPerQuery: 1,
    dryRun: false,
    fetchFn: mockFetch,
    writer: mockWriter,
    resolveTaxonomyKey: ({ productName }) =>
      productName.toLowerCase().includes('banana') ? 'frutas__banana_prata' : 'leites__leite_integral',
  });
  assert.equal(liveRes.ok, true);
  assert.equal(liveRes.written_docs, 2);
  assert.equal(writtenBatches.length, 1);
  const firstBatch = writtenBatches[0];
  assert.ok(firstBatch);
  assert.deepEqual(
    firstBatch.map((r) => r.docId),
    ['oba__11047', 'oba__2645'],
  );
});

test('metadados do Oba Hortifruti e isolamento do Podio padrao', () => {
  assert.equal(OBA_HORTIFRUTI_NETWORK_METADATA.slug, OBA_HORTIFRUTI_SLUG);
  assert.equal(OBA_HORTIFRUTI_NETWORK_METADATA.name, 'Oba Hortifruti');
  assert.equal(OBA_HORTIFRUTI_NETWORK_METADATA.checkoutMode, 'one_click');
  assert.equal(OBA_HORTIFRUTI_NETWORK_METADATA.checkoutModeLabel, '1 clique');
  assert.equal(OBA_HORTIFRUTI_NETWORK_METADATA.minOrderValue, 89.9);
  assert.equal(OBA_HORTIFRUTI_NETWORK_METADATA.enabledByDefault, false);
  assert.equal(OBA_HORTIFRUTI_NETWORK_METADATA.activeInDefaultPodium, false);

  assert.equal(getRetailNetworkMetadata('oba-hortifruti')?.slug, 'oba');
  assert.equal(isObaHortifrutiEnabled({ envSource: {} }), false);
  assert.equal(
    isObaHortifrutiEnabled({ envSource: { [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' } }),
    true,
  );
  assert.equal(isObaHortifrutiEnabled({ envSource: {}, selectedNetworks: ['mambo'] }), false);
  assert.equal(isObaHortifrutiEnabled({ envSource: {}, selectedNetworks: ['Oba Hortifruti'] }), true);
  assert.equal(isObaHortifrutiEnabled({ envSource: {}, selectedNetworks: ['oba_hortifruti'] }), true);

  const defaultPodium = listRetailNetworks({ envSource: {}, podiumOnly: true }).map((n) => n.slug);
  assert.deepEqual(defaultPodium, ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche']);

  const withOptIn = listRetailNetworks({
    envSource: {},
    selectedNetworks: ['oba'],
    podiumOnly: true,
  }).map((n) => n.slug);
  assert.deepEqual(withOptIn, ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche', 'oba']);
});

test('flag ENABLE_OBA_HORTIFRUTI controla listas ativas sem alterar constantes padrao de 4 redes', () => {
  assert.deepEqual(STORE_SKU_INDEXED_NETWORKS, ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche']);
  assert.deepEqual(SUPPORTED_RETAILER_SLUGS, ['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra']);

  // Flag OFF
  assert.deepEqual(getActiveStoreSkuIndexNetworks({}), ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche']);
  assert.deepEqual(getActiveNightlyCatalogRotationOrder({}), [
    'paodeacucar',
    'mambo',
    'naturaldaterra',
    'stmarche',
  ]);
  assert.deepEqual(getActiveRetailerSlugs({}), ['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra']);
  assert.deepEqual(getRegisteredNetworkSlugs({ envSource: {} }), [
    'mambo',
    'paodeacucar',
    'stmarche',
    'naturaldaterra',
  ]);

  // Flag ON
  const envOn = { [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' };
  assert.deepEqual(getActiveStoreSkuIndexNetworks(envOn), [
    'mambo',
    'naturaldaterra',
    'paodeacucar',
    'stmarche',
    'oba',
  ]);
  assert.deepEqual(getActiveNightlyCatalogRotationOrder(envOn), [
    'paodeacucar',
    'mambo',
    'naturaldaterra',
    'stmarche',
    'oba',
  ]);
  assert.deepEqual(getActiveRetailerSlugs(envOn), [
    'mambo',
    'paodeacucar',
    'stmarche',
    'naturaldaterra',
    'oba',
  ]);
  assert.deepEqual(getRegisteredNetworkSlugs({ envSource: envOn }), [
    'mambo',
    'paodeacucar',
    'stmarche',
    'naturaldaterra',
    'oba',
  ]);

  assert.equal(normalizeRetailerSlug('Oba Hortifruti'), 'oba');
  assert.equal(normalizeRetailerSlug('oba_hortifruti'), 'oba');
  assert.equal(normalizeStoreAislePath('Oba Hortifruti / Hortifruti / Frutas'), 'hortifruti > frutas');
});

test('parseVtexProductsPageForIndex trata pesaveis do Oba sem GTIN comercial e sem gravar store_ean_index legado', () => {
  const parsed = parseVtexProductsPageForIndex({
    network: 'oba',
    fallbackCategoryLabel: 'Hortifruti',
    payload: [SAMPLE_OBA_WEIGHABLE_PRODUCT, SAMPLE_OBA_PACKAGED_PRODUCT],
    nowIso: '2026-12-28T12:00:00.000Z',
  });

  assert.equal(parsed.productsScanned, 2);
  assert.equal(parsed.skuRecords.length, 2);
  assert.equal(parsed.indexRecords.length, 0, 'Oba não deve gravar na coleção legada store_ean_index');

  const weighableSku = parsed.skuRecords.find((r) => r.store_sku_id === '11047');
  assert.ok(weighableSku);
  assert.equal(weighableSku.gtin, null, 'EAN interno de pesável nunca deve virar GTIN comercial');
  assert.equal(weighableSku.unit_multiplier, 0.13);
  assert.equal(weighableSku.measurement_unit, 'kg');

  const packagedSku = parsed.skuRecords.find((r) => r.store_sku_id === '2645');
  assert.ok(packagedSku);
  assert.equal(packagedSku.gtin, '7896623100011');
  assert.equal(packagedSku.unit_multiplier, 1);
});

async function withHttpServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind test HTTP server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('rotas admin do Oba expoem status/contadores, bloqueiam RBAC e rodam Dry-Run isolado com 0 gravacoes', async () => {
  const indexStore: StoreEanIndexStore = {
    async upsertIndexRecordsBatch() {
      return 0;
    },
    async upsertMarketOffersBatch() {
      return 0;
    },
    async lookupByEan() {
      return {};
    },
    async lookupBatchByEans() {
      return new Map();
    },
    async listAllEntries() {
      return [];
    },
    async listStMarcheDeparaSkus() {
      return new Map();
    },
    async getCheckpoint() {
      return null;
    },
    async saveCheckpoint() {},
  };
  const mockObaFetch: ObaFetchLike = async (input) => {
    const url = String(input);
    if (url.includes('/api/checkout/pub/regions')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify([
            {
              id: 'v2.FE402C694A6D5293568FAD11FC526488',
              sellers: [{ id: 'obaitaimbibi2', name: 'Oba Itaim Bibi 2' }],
            },
          ]),
      };
    }
    return {
      ok: true,
      status: 206,
      text: async () =>
        JSON.stringify([SAMPLE_OBA_WEIGHABLE_PRODUCT, SAMPLE_OBA_PACKAGED_PRODUCT]),
    };
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminEanOracleAndIndexRouter({
      apiToken: 'secret-admin-token',
      envSource: {},
      listAdminUsers: async () => [
        { email: 'admin@recompra.app', role: 'super_admin', active: true },
        { email: 'viewer@recompra.app', role: 'viewer', active: true },
      ],
      storeEanIndexDeps: { store: indexStore },
      obaFetchFn: mockObaFetch,
      getObaIndexedCounts: async () => ({
        total_skus: 120,
        skus_with_commercial_ean: 85,
        weighable_internal_ean_skus: 35,
        mapped_taxonomy_skus: 102,
        in_stock_skus: 114,
        last_updated_at: '2026-12-28T12:00:00.000Z',
      }),
    }),
  );

  await withHttpServer(app, async (baseUrl) => {
    // 1) Status expõe flag ENABLE_OBA_HORTIFRUTI e contadores
    const statusRes = await fetch(`${baseUrl}/api/admin/store-ean-index/status`, {
      headers: { Authorization: 'Bearer secret-admin-token' },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as Record<string, any>;
    assert.equal(statusBody.oba_hortifruti.feature_flag_env, 'ENABLE_OBA_HORTIFRUTI');
    assert.equal(statusBody.oba_hortifruti.enabled, false);
    assert.equal(statusBody.oba_hortifruti.indexed_counts.total_skus, 120);
    assert.equal(statusBody.oba_hortifruti.indexed_counts.weighable_internal_ean_skus, 35);

    // 2) RBAC bloqueia sem token (401) e viewer (403)
    const unauthRes = await fetch(`${baseUrl}/api/admin/store-ean-index/oba/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dry_run: true }),
    });
    assert.equal(unauthRes.status, 401);

    const viewerRes = await fetch(`${baseUrl}/api/admin/store-ean-index/oba/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-admin-token',
        'x-admin-email': 'viewer@recompra.app',
      },
      body: JSON.stringify({ dry_run: true }),
    });
    assert.equal(viewerRes.status, 403);

    // 3) Sync geral rejeita 'oba' quando ENABLE_OBA_HORTIFRUTI=false
    const blockedGeneral = await fetch(`${baseUrl}/api/admin/store-ean-index/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-admin-token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: JSON.stringify({ networks: ['oba'] }),
    });
    assert.equal(blockedGeneral.status, 400);
    const blockedBody = (await blockedGeneral.json()) as Record<string, any>;
    assert.equal(blockedBody.error.code, 'OBA_FLAG_DISABLED');

    // 4) Dry-Run isolado do Oba funciona sem alterar as outras 4 redes e grava 0 docs
    const dryRes = await fetch(`${baseUrl}/api/admin/store-ean-index/oba/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-admin-token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: JSON.stringify({ dry_run: true, max_pages_per_subcategory: 1 }),
    });
    assert.equal(dryRes.status, 200);
    const dryBody = (await dryRes.json()) as Record<string, any>;
    assert.equal(dryBody.ok, true);
    assert.equal(dryBody.dry_run, true);
    assert.equal(dryBody.written_docs, 0);
    assert.equal(dryBody.skus_mapped, 2);
    assert.equal(dryBody.weighable_internal_ean_skus, 1);
    assert.equal(dryBody.sp_validation.spBranchSellerId, 'obaitaimbibi2');
  });
});

test('POST /api/quote/one-click-cart exige auth, respeita flag e preserva UTMs antes de #/cart', async () => {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/quote',
    createQuoteRouter({
      apiToken: 'quote-token',
      envSource: {},
    }),
  );

  await withHttpServer(app, async (baseUrl) => {
    const noAuth = await fetch(`${baseUrl}/api/quote/one-click-cart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ store: 'oba', items: [{ item_id: '2645', qty: 1 }] }),
    });
    assert.equal(noAuth.status, 401);

    // Flag OFF sem opt-in -> 403
    const disabled = await fetch(`${baseUrl}/api/quote/one-click-cart`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer quote-token',
      },
      body: JSON.stringify({ store: 'oba', items: [{ item_id: '2645', qty: 1 }] }),
    });
    assert.equal(disabled.status, 403);

    // Opt-in controlado -> 200 com URL 1 clique + UTMs antes de #/cart
    const okRes = await fetch(`${baseUrl}/api/quote/one-click-cart`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer quote-token',
      },
      body: JSON.stringify({
        store: 'oba',
        include_optional_networks: ['oba'],
        items: [
          { item_id: '22001', desired_kg: 0.7, unit_multiplier: 0.1 },
          { item_id: '2645', qty: 2 },
        ],
      }),
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as Record<string, any>;
    assert.equal(body.ok, true);
    assert.equal(body.min_order_value, 89.9);
    assert.equal(body.items_count, 2);
    assert.ok(String(body.cart_url).includes('sku=22001&qty=7&seller=1&sc=1'));
    assert.ok(String(body.cart_url).endsWith('#/cart'));
    assert.ok(
      String(body.cart_url).indexOf('utm_source=recompra') < String(body.cart_url).indexOf('#/cart'),
    );
  });
});

test('POST /api/cron/daily-pipeline?network=oba respeita ENABLE_OBA_HORTIFRUTI', async () => {
  const appOff = express();
  appOff.use(express.json());
  appOff.use(
    '/api/cron',
    createCronPipelineRouter({
      cronSecret: 'cron-secret',
      envSource: {},
      pipelineStore: new InMemoryPipelineOrchestratorStore(),
    }),
  );

  await withHttpServer(appOff, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/cron/daily-pipeline?network=oba`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Secret': 'cron-secret',
      },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body.error, 'invalid_network');
    assert.ok(!body.allowed.includes('oba'));
  });

  let receivedNetwork: string | null = null;
  const appOn = express();
  appOn.use(express.json());
  appOn.use(
    '/api/cron',
    createCronPipelineRouter({
      cronSecret: 'cron-secret',
      envSource: { [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' },
      pipelineStore: new InMemoryPipelineOrchestratorStore(),
      runNightlyCatalogSlice: async (opts) => {
        receivedNetwork = opts?.network ?? null;
        return {
          ok: true,
          executed: true,
          skipped: false,
          date_brt: '2026-12-28',
          network: 'oba',
          hub: null,
          pages_scanned: 2,
          skus_created: 5,
          skus_updated: 5,
          cursor_saved: 5,
          completed_cycle: false,
          paused_waf_backoff: false,
          waf_backoff_http_status: null,
          closure: null,
          rotation_state: {
            cycle_date_brt: '2026-12-28',
            next_rotation_index: 0,
            last_network_processed: 'oba',
            completed_networks_today: [],
            waf_paused_networks_today: [],
            failed_networks_today: [],
          },
          errors: [],
        };
      },
    }),
  );

  await withHttpServer(appOn, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/cron/daily-pipeline?network=oba`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Secret': 'cron-secret',
      },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    assert.equal(receivedNetwork, 'oba');
  });
});

test('getActiveNetworks e isRetailNetworkEnabled suportam qualquer rede futura via feature flag', () => {
  const activeOff = getActiveNetworks({ envSource: {} });
  assert.deepEqual(
    activeOff.map((n) => n.slug),
    ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche'],
  );

  const activeOn = getActiveNetworks({
    envSource: { [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' },
  });
  assert.deepEqual(
    activeOn.map((n) => n.slug),
    ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche', 'oba'],
  );

  const futureCarrefour: RetailNetworkMetadata = {
    slug: 'carrefour',
    aliases: ['carrefour', 'mercado carrefour'],
    name: 'Carrefour',
    platform: 'vtex',
    checkoutMode: 'one_click',
    checkoutModeLabel: '1 clique',
    minOrderValue: 99.9,
    currency: 'BRL',
    baseUrl: 'https://mercado.carrefour.com.br',
    catalogSearchBaseUrl:
      'https://mercado.carrefour.com.br/api/catalog_system/pub/products/search',
    categoryTreeUrl: 'https://mercado.carrefour.com.br/api/catalog_system/pub/category/tree/3',
    checkoutCartBaseUrl: 'https://mercado.carrefour.com.br/checkout/cart/add',
    allowedHosts: ['mercado.carrefour.com.br'],
    spRegion: { cep: '04538-133', salesChannel: '1', defaultSellerId: '1' },
    enabledByDefault: false,
    featureFlagEnvVar: 'ENABLE_CARREFOUR',
    activeInDefaultPodium: false,
  };
  assert.equal(isRetailNetworkEnabled(futureCarrefour, { envSource: {} }), false);
  assert.equal(
    isRetailNetworkEnabled(futureCarrefour, { envSource: { ENABLE_CARREFOUR: 'true' } }),
    true,
  );
  assert.equal(
    isRetailNetworkEnabled(futureCarrefour, { envSource: {}, selectedNetworks: ['carrefour'] }),
    true,
  );

  assert.equal(getManagedOverviewNetworks({}).length, 4);
  const managedOn = getManagedOverviewNetworks({ [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' });
  assert.equal(managedOn.length, 5);
  assert.ok(
    managedOn.some((n) => n.pipeline_slug === 'oba' && n.name === 'Oba Hortifruti'),
  );
});

test('Pareto Warmup inclui Oba dinamicamente com sc=1, vtex_segment e proteção contra EAN interno de pesáveis', () => {
  const specsOff = getActiveParetoNetworks({ envSource: {} });
  assert.deepEqual(
    specsOff.map((n) => n.slug),
    ['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra'],
  );

  const specsOn = getActiveParetoNetworks({
    envSource: { [OBA_HORTIFRUTI_FEATURE_FLAG_ENV]: 'true' },
  });
  assert.deepEqual(
    specsOn.map((n) => n.slug),
    ['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra', 'oba'],
  );

  const statusOn = buildDefaultParetoWarmupStatus({
    now: new Date('2026-12-28T12:00:00.000Z'),
    activeNetworks: specsOn,
  });
  assert.deepEqual(
    statusOn.active_networks?.map((n) => n.slug),
    ['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra', 'oba'],
  );
  assert.ok(statusOn.networks.oba);
  assert.equal(statusOn.networks.oba.rede_nome, 'Oba Hortifruti');

  const reqs = buildParetoSliceRequests({
    redeSlug: 'oba',
    department: PARETO_DEPARTMENTS[0]!,
    page: 1,
    pageSize: 10,
  });
  assert.ok(reqs.length >= 1);
  assert.ok(
    reqs[0]!.url.includes(
      'https://www.obahortifruti.com.br/api/catalog_system/pub/products/search',
    ),
  );
  assert.ok(reqs[0]!.url.includes('sc=1'));
  assert.ok(reqs[0]!.extraHeaders?.Cookie?.startsWith('vtex_segment='));

  const parsed = parseParetoRetailerPayload({
    redeSlug: 'oba',
    departmentSlug: 'hortifruti',
    body: [SAMPLE_OBA_WEIGHABLE_PRODUCT, SAMPLE_OBA_PACKAGED_PRODUCT],
  });
  assert.equal(parsed.length, 2);
  const weighable = parsed.find((p) => p.sku === '11047');
  assert.ok(weighable);
  assert.equal(
    weighable.gtin,
    null,
    'EAN interno de pesável do Oba não pode virar EAN comercial no Pareto',
  );
  const packaged = parsed.find((p) => p.sku === '2645');
  assert.ok(packaged);
  assert.equal(packaged.gtin, '7896623100011');
});

test('status e sync unificados de store-ean-index listam todas as redes dinamicamente e suportam Dry-Run por rede', async () => {
  const indexStore: StoreEanIndexStore = {
    async upsertIndexRecordsBatch() {
      return 0;
    },
    async upsertMarketOffersBatch() {
      return 0;
    },
    async lookupByEan() {
      return {};
    },
    async lookupBatchByEans() {
      return new Map();
    },
    async listAllEntries() {
      return [];
    },
    async listStMarcheDeparaSkus() {
      return new Map();
    },
    async getCheckpoint() {
      return null;
    },
    async saveCheckpoint() {},
  };
  const mockObaFetch: ObaFetchLike = async (input) => {
    const url = String(input);
    if (url.includes('/api/checkout/pub/regions')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify([
            {
              id: 'v2.FE402C694A6D5293568FAD11FC526488',
              sellers: [{ id: 'obaitaimbibi2', name: 'Oba Itaim Bibi 2' }],
            },
          ]),
      };
    }
    return {
      ok: true,
      status: 206,
      text: async () =>
        JSON.stringify([SAMPLE_OBA_WEIGHABLE_PRODUCT, SAMPLE_OBA_PACKAGED_PRODUCT]),
    };
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminEanOracleAndIndexRouter({
      apiToken: 'secret-admin-token',
      envSource: {},
      listAdminUsers: async () => [
        { email: 'admin@recompra.app', role: 'super_admin', active: true },
      ],
      storeEanIndexDeps: { store: indexStore },
      obaFetchFn: mockObaFetch,
      getNetworkIndexedCounts: async () => ({
        mambo: {
          total_skus: 1000,
          skus_with_commercial_ean: 800,
          weighable_internal_ean_skus: 0,
          mapped_taxonomy_skus: 900,
          in_stock_skus: 950,
          last_updated_at: '2026-12-28T12:00:00.000Z',
        },
        oba: {
          total_skus: 77,
          skus_with_commercial_ean: 50,
          weighable_internal_ean_skus: 27,
          mapped_taxonomy_skus: 65,
          in_stock_skus: 70,
          last_updated_at: '2026-12-28T12:00:00.000Z',
        },
      }),
    }),
  );

  await withHttpServer(app, async (baseUrl) => {
    const statusRes = await fetch(`${baseUrl}/api/admin/store-ean-index/status`, {
      headers: { Authorization: 'Bearer secret-admin-token' },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as Record<string, any>;
    assert.ok(Array.isArray(statusBody.networks));
    assert.equal(statusBody.networks.length, 5);
    const obaEntry = statusBody.networks.find((n: any) => n.slug === 'oba');
    assert.ok(obaEntry);
    assert.equal(obaEntry.enabled, false);
    assert.equal(obaEntry.feature_flag_env, 'ENABLE_OBA_HORTIFRUTI');
    assert.equal(obaEntry.supports_dry_run, true);
    assert.equal(obaEntry.indexed_counts.total_skus, 77);
    assert.equal(obaEntry.indexed_counts.weighable_internal_ean_skus, 27);

    // Dry-run unificado via POST /api/admin/store-ean-index/sync funciona mesmo com flag OFF (0 gravações)
    const unifiedDryRes = await fetch(`${baseUrl}/api/admin/store-ean-index/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-admin-token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: JSON.stringify({
        networks: ['oba'],
        dry_run: true,
        max_pages_per_subcategory: 1,
      }),
    });
    assert.equal(unifiedDryRes.status, 200);
    const unifiedDryBody = (await unifiedDryRes.json()) as Record<string, any>;
    assert.equal(unifiedDryBody.ok, true);
    assert.equal(unifiedDryBody.dry_run, true);
    assert.equal(unifiedDryBody.written_docs, 0);
    assert.equal(unifiedDryBody.skus_mapped, 2);
  });
});


