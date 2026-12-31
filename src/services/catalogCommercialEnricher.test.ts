import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { buildCurationSystemInstruction } from '../engines/curationAiSuggester.ts';
import {
  deriveDimensionalFieldsFromTaxonomy,
  evaluateStoreEanRecoveryPlausibility,
  expandFiscalReceiptText,
  extractNormalizedPackageSize,
  isOpenFoodFactsCandidateCompatibleWithReceipt,
} from '../engines/skuPlausibility.ts';
import {
  auditExistingEnrichments,
  buildFillOnlyEmptyCommercialPatch,
  buildPrioritizedNetworksOrder,
  cleanConsumerBrandName,
  countEligibleMissingEanCatalogItems,
  enrichCatalogMissingEanBatch,
  fetchOpenFoodFactsCommercialMetadata,
  identifyIssuerNetworkFromReceipt,
  resetOrAuditCommercialEnrichment,
  type CatalogCommercialEnricherStore,
  type StoreCatalogCandidate,
} from './catalogCommercialEnricher.ts';
import type { ProductTaxonomyNodeDoc, ProductTaxonomyStore } from './taxonomyCommercialEnricher.ts';
import type { FetchLike, StoreCategoryTreeDoc, StoreCategoryTreeStore } from './storeCategoryTreeService.ts';
import { createAdminTaxonomyCommercialRouter } from '../functions/taxonomyCommercialRoutes.ts';
import {
  executeIngestPurchase,
  InMemoryIngestPurchaseStore,
} from '../functions/ingestPurchase.ts';

class InMemoryCatalogCommercialStore implements CatalogCommercialEnricherStore {
  public readonly catalog = new Map<string, Record<string, unknown> & { id: string }>();
  public readonly patches = new Map<string, Record<string, unknown>[]>();
  public readonly taxonomy: ProductTaxonomyNodeDoc[];
  public readonly cacheDocs: Array<Record<string, unknown> & { id: string }>;
  public readonly deparaDocs: Array<Record<string, unknown> & { id: string }>;

  constructor(params: {
    catalogDocs: Array<Record<string, unknown> & { id: string }>;
    taxonomyDocs?: ProductTaxonomyNodeDoc[];
    cacheDocs?: Array<Record<string, unknown> & { id: string }>;
    deparaDocs?: Array<Record<string, unknown> & { id: string }>;
  }) {
    for (const doc of params.catalogDocs) {
      this.catalog.set(doc.id, { ...doc });
    }
    this.taxonomy = params.taxonomyDocs ?? [];
    this.cacheDocs = params.cacheDocs ?? [];
    this.deparaDocs = params.deparaDocs ?? [];
  }

  async listCatalogDocs(limit = 1500): Promise<Array<Record<string, unknown> & { id: string }>> {
    return Array.from(this.catalog.values()).slice(0, limit);
  }

  async getCatalogDoc(docId: string): Promise<(Record<string, unknown> & { id: string }) | null> {
    const found = this.catalog.get(docId);
    return found ? { ...found } : null;
  }

  async patchCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    const prev = this.catalog.get(docId) ?? { id: docId };
    this.catalog.set(docId, { ...prev, ...patch });
    const list = this.patches.get(docId) ?? [];
    list.push({ ...patch });
    this.patches.set(docId, list);
  }

  async listTaxonomyDocs(): Promise<ProductTaxonomyNodeDoc[]> {
    return [...this.taxonomy];
  }

  async listMarketPriceCacheDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return [...this.cacheDocs];
  }

  async listDeparaDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return [...this.deparaDocs];
  }
}

test('identifyIssuerNetworkFromReceipt identifica as 4 redes por CNPJ e razão social e retorna externa fora delas', () => {
  assert.equal(
    identifyIssuerNetworkFromReceipt({ cnpj: '47.508.411/0001-56', razaoSocial: 'CBD LTDA' }),
    'paodeacucar',
  );
  assert.equal(
    identifyIssuerNetworkFromReceipt({ cnpj: '61.585.865/0001-01', razaoSocial: 'SUPERMERCADO' }),
    'mambo',
  );
  assert.equal(
    identifyIssuerNetworkFromReceipt({ razaoSocial: 'ST MARCHE SUPERMERCADOS LTDA' }),
    'stmarche',
  );
  assert.equal(
    identifyIssuerNetworkFromReceipt({ estabelecimento: 'Hortifruti Natural da Terra' }),
    'naturaldaterra',
  );
  assert.equal(
    identifyIssuerNetworkFromReceipt({ cnpj: '11.222.333/0001-81', razaoSocial: 'MERCADO BAIRRO LTDA' }),
    'externa',
  );

  assert.deepEqual(buildPrioritizedNetworksOrder('stmarche')[0], 'stmarche');
  assert.deepEqual(buildPrioritizedNetworksOrder('externa').length, 4);
});

test('evaluateStoreEanRecoveryPlausibility aprova match coerente e bloqueia PER_WEIGHT, manual_override, corredor, marca e gramatura divergentes', () => {
  // 1. Aprovado: corredor, marca e gramatura coerentes
  const ok = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'LEITE INTEGRAL PARMALAT 1L',
    itemUnit: 'UN',
    itemBrand: 'Parmalat',
    categoriaMacro: 'Frios e Laticínios',
    subcategoria: 'Leites',
    productTypeKey: 'leites__leite_integral',
    dimensionalProfile: { price_basis: 'PER_VOLUME', unit: 'L' },
    mappedStoreCategories: { paodeacucar: ['Alimentos > Laticínios > Leites'] },
    manualOverride: false,
    manualCommercialOverride: false,
    candidate: {
      redeSlug: 'paodeacucar',
      gtin: '7891000100103',
      name: 'Leite UHT Integral Parmalat 1L',
      brand: 'Parmalat',
      storeCategoryPath: 'Alimentos > Laticínios > Leites',
      netQuantityValue: 1,
      netQuantityUnit: 'L',
    },
  });
  assert.equal(ok.plausible, true);

  // 2. Bloqueia PER_WEIGHT (hortifrúti/granel)
  const weighableBlocked = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'BANANA NANICA KG',
    itemUnit: 'KG',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Frutas',
    productTypeKey: 'frutas__banana_nanica',
    dimensionalProfile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891000100103',
      name: 'Banana Nanica 1kg',
      brand: null,
      storeCategoryPath: 'Hortifrúti > Frutas',
    },
  });
  assert.equal(weighableBlocked.plausible, false);
  assert.equal(weighableBlocked.lock_triggered, 'weighable_per_weight_blocked');

  // 3. Bloqueia manual_override / manual_commercial_override
  const manualBlocked = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'CAFE PILAO 500G',
    itemUnit: 'UN',
    manualCommercialOverride: true,
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891000100103',
      name: 'Café Pilão Tradicional 500g',
      brand: 'Pilão',
      storeCategoryPath: 'Mercearia > Cafés',
    },
  });
  assert.equal(manualBlocked.plausible, false);
  assert.equal(manualBlocked.lock_triggered, 'manual_override_protected');

  // 4. Bloqueia corredor incompatível com mapped_store_categories
  const corridorBlocked = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'LEITE INTEGRAL PARMALAT 1L',
    itemUnit: 'UN',
    itemBrand: 'Parmalat',
    categoriaMacro: 'Frios e Laticínios',
    dimensionalProfile: { price_basis: 'PER_VOLUME', unit: 'L' },
    mappedStoreCategories: { paodeacucar: ['Alimentos > Laticínios > Leites'] },
    candidate: {
      redeSlug: 'paodeacucar',
      gtin: '7891000100103',
      name: 'Leite Integral Parmalat 1L',
      brand: 'Parmalat',
      storeCategoryPath: 'Limpeza > Detergentes',
    },
  });
  assert.equal(corridorBlocked.plausible, false);
  assert.equal(corridorBlocked.lock_triggered, 'corridor_mismatch');

  // 5. Bloqueia marca divergente quando marca existe no cupom
  const brandBlocked = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'LEITE INTEGRAL PARMALAT 1L',
    itemUnit: 'UN',
    itemBrand: 'Parmalat',
    categoriaMacro: 'Frios e Laticínios',
    dimensionalProfile: { price_basis: 'PER_VOLUME', unit: 'L' },
    candidate: {
      redeSlug: 'paodeacucar',
      gtin: '7891000100103',
      name: 'Leite Integral Piracanjuba 1L',
      brand: 'Piracanjuba',
      storeCategoryPath: 'Alimentos > Laticínios > Leites',
    },
  });
  assert.equal(brandBlocked.plausible, false);
  assert.equal(brandBlocked.lock_triggered, 'brand_mismatch');

  // 6. Bloqueia gramatura/volume divergente (>25%)
  const measureBlocked = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'CAFE PILAO TORRADO 500G',
    itemUnit: 'UN',
    itemBrand: 'Pilão',
    categoriaMacro: 'Mercearia',
    dimensionalProfile: { price_basis: 'PER_PACK', unit: 'un' },
    candidate: {
      redeSlug: 'paodeacucar',
      gtin: '7891000100103',
      name: 'Café Pilão Torrado 250g',
      brand: 'Pilão',
      storeCategoryPath: 'Mercearia > Cafés',
      netQuantityValue: 250,
      netQuantityUnit: 'g',
    },
  });
  assert.equal(measureBlocked.plausible, false);
  assert.equal(measureBlocked.lock_triggered, 'measure_mismatch');
});

test('buildFillOnlyEmptyCommercialPatch preenche apenas campos vazios sem alterar descrição fiscal nem taxonomia', () => {
  const existing = {
    id: 'sku_1',
    descricao: 'LEITE INT PARMALAT 1L',
    descricao_original: 'LEITE INT PARMALAT 1L',
    categoria_macro: 'Frios e Laticínios',
    brand: 'Parmalat Original',
  };
  const patch = buildFillOnlyEmptyCommercialPatch({
    existingDoc: existing,
    recoveredGtin: '7891000100103',
    gtinSource: 'store_lookup',
    commercialName: 'Leite UHT Integral Parmalat 1L',
    brand: 'Outra Marca',
    imageUrl: 'https://images.openfoodfacts.org/leite.jpg',
    enrichmentSource: 'open_food_facts',
    nowIso: '2026-12-05T12:00:00.000Z',
    force: false,
  });

  assert.equal(patch.gtin, '7891000100103');
  assert.equal(patch.gtin_source, 'store_lookup');
  assert.equal(patch.commercial_name, 'Leite UHT Integral Parmalat 1L');
  assert.equal(patch.brand, undefined, 'Não deve sobrescrever brand já preenchida');
  assert.equal(patch.image_url, 'https://images.openfoodfacts.org/leite.jpg');
  assert.equal(patch.enrichment_source, 'open_food_facts');
  assert.equal(patch.descricao, undefined);
  assert.equal(patch.categoria_macro, undefined);
});

test('fetchOpenFoodFactsCommercialMetadata prioriza product_name_pt / generic_name_pt / product_name e rejeita http não-https', async () => {
  const mockFetch: FetchLike = async (input) => {
    const url = String(input);
    assert.ok(url.startsWith('https://world.openfoodfacts.org/api/v2/product/7891000100103.json'));
    return new Response(
      JSON.stringify({
        status: 1,
        product: {
          product_name_pt: 'Leite UHT Integral Parmalat 1L',
          product_name: 'Whole Milk',
          brands: 'Parmalat',
          image_front_url: 'https://images.openfoodfacts.org/images/products/leite.jpg',
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const info = await fetchOpenFoodFactsCommercialMetadata('7891000100103', mockFetch);
  assert.equal(info.found, true);
  assert.equal(info.commercial_name, 'Leite UHT Integral Parmalat 1L');
  assert.equal(info.brand, 'Parmalat');
  assert.equal(info.image_url, 'https://images.openfoodfacts.org/images/products/leite.jpg');
});

test('enrichCatalogMissingEanBatch prioriza rede emissora e Catálogos de Varejo (Prioridade 1), herda price_basis/unidade_efetiva/tamanho e pula PER_WEIGHT e manual_override', async () => {
  const taxonomyDocs: ProductTaxonomyNodeDoc[] = [
    {
      id: 'leites__leite_integral',
      product_type_key: 'leites__leite_integral',
      produto_generico: 'Leite Integral',
      product_type_label: 'Leite Integral',
      categoria_macro: 'Frios e Laticínios',
      subcategoria: 'Leites',
      onde_guardamos_efetivo: 'Geladeira',
      mapped_store_categories: {
        stmarche: ['Laticínios > Leites'],
        mambo: ['Frios e Laticínios > Leites'],
      },
      search_aliases: ['leite integral 1l'],
      dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
    },
    {
      id: 'detergentes__detergente_liquido',
      product_type_key: 'detergentes__detergente_liquido',
      produto_generico: 'Detergente Líquido',
      product_type_label: 'Detergente Líquido',
      categoria_macro: 'Limpeza',
      subcategoria: 'Detergentes',
      onde_guardamos_efetivo: 'Área de serviço',
      mapped_store_categories: {
        paodeacucar: ['Limpeza > Cozinha > Detergentes'],
      },
      search_aliases: ['detergente liquido 500ml'],
      dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
    },
    {
      id: 'frutas__banana_nanica',
      product_type_key: 'frutas__banana_nanica',
      produto_generico: 'Banana Nanica',
      product_type_label: 'Banana Nanica',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      onde_guardamos_efetivo: 'Bancada/Fruteira',
      dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
    },
  ];

  const store = new InMemoryCatalogCommercialStore({
    catalogDocs: [
      {
        id: 'sku_leite_sem_ean',
        descricao: 'LEITE INTEGRAL PARMALAT 1L',
        descricao_original: 'LEITE INTEGRAL PARMALAT 1L',
        gtin: null,
        categoria_macro: 'Frios e Laticínios',
        subcategoria: 'Leites',
        product_type_key: 'leites__leite_integral',
        issuer_network_slug: 'stmarche',
      },
      {
        id: 'sku_detergente_sem_ean',
        descricao: 'DETERGENTE LIQ YPE NEUTRO 500ML',
        descricao_original: 'DETERGENTE LIQ YPE NEUTRO 500ML',
        gtin: null,
        categoria_macro: 'Limpeza',
        subcategoria: 'Detergentes',
        product_type_key: 'detergentes__detergente_liquido',
        issuer_network_slug: 'paodeacucar',
      },
      {
        id: 'sku_banana_pesavel',
        descricao: 'BANANA NANICA KG',
        gtin: null,
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        product_type_key: 'frutas__banana_nanica',
        unidade_efetiva: 'KG',
      },
      {
        id: 'sku_manual_protegido',
        descricao: 'CAFE MANUAL 500G',
        gtin: null,
        categoria_macro: 'Mercearia',
        subcategoria: 'Cafés',
        manual_override: true,
        unidade_efetiva: 'UN',
      },
    ],
    taxonomyDocs,
  });

  const queriedOrderByItem = new Map<string, string[]>();
  const storeSearchFn = async ({
    redeSlug,
    queries,
  }: {
    redeSlug: string;
    queries: string[];
  }): Promise<StoreCatalogCandidate[]> => {
    const firstQuery = queries[0] ?? '';
    const arr = queriedOrderByItem.get(firstQuery) ?? [];
    arr.push(redeSlug);
    queriedOrderByItem.set(firstQuery, arr);

    if (firstQuery.includes('LEITE') && redeSlug === 'stmarche') {
      return [
        {
          rede_slug: 'stmarche',
          gtin: '7891000100103',
          name: 'Leite UHT Integral Parmalat 1L',
          brand: 'Parmalat',
          image_url: 'https://cdn.stmarche.com.br/leite.jpg',
          store_category_path: 'Laticínios > Leites',
          net_quantity_value: 1,
          net_quantity_unit: 'L',
          origin: 'live_api',
        },
      ];
    }
    if (firstQuery.includes('DETERGENTE') && redeSlug === 'paodeacucar') {
      return [
        {
          rede_slug: 'paodeacucar',
          gtin: '7896098900208',
          name: 'Detergente Líquido Ypê Neutro 500ml',
          brand: 'Ypê',
          image_url: 'https://static.paodeacucar.com/detergente-ype.jpg',
          store_category_path: 'Limpeza > Cozinha > Detergentes',
          net_quantity_value: 500,
          net_quantity_unit: 'ml',
          origin: 'live_api',
        },
      ];
    }
    return [];
  };

  let offCallCount = 0;
  const mockFetch: FetchLike = async (input) => {
    const url = String(input);
    if (url.includes('world.openfoodfacts.org/api/v2/product/')) {
      offCallCount += 1;
    }
    return new Response(JSON.stringify({ status: 0 }), { status: 404 });
  };

  const summary = await enrichCatalogMissingEanBatch(
    { force: false, limit: 25 },
    {
      store,
      storeSearchFn,
      fetchFn: mockFetch,
      openFoodFactsDelayMs: 0,
      enableLiveStoreLookup: false,
    },
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.total_processed, 2);
  assert.equal(summary.eans_recovered, 2);
  assert.equal(summary.enriched_commercial, 2);
  assert.equal(summary.store_catalog_enriched, 2);
  assert.equal(summary.open_food_facts_enriched, 0);
  assert.equal(summary.weighable_skipped, 1);
  assert.equal(summary.manual_preserved, 1);
  assert.equal(
    offCallCount,
    0,
    'Prioridade 1 (Catálogos de Varejo) completa evita chamadas desnecessárias ao Open Food Facts',
  );

  // Rede emissora foi consultada PRIMEIRO
  assert.equal(queriedOrderByItem.get('LEITE INTEGRAL PARMALAT 1L')?.[0], 'stmarche');
  assert.equal(queriedOrderByItem.get('DETERGENTE LIQ YPE NEUTRO 500ML')?.[0], 'paodeacucar');

  // Verifica documentos persistidos, integridade da descrição fiscal e preenchimento automático de price_basis/unidade_efetiva/tamanho
  const leiteDoc = store.catalog.get('sku_leite_sem_ean')!;
  assert.equal(leiteDoc.gtin, '7891000100103');
  assert.equal(leiteDoc.gtin_source, 'store_lookup');
  assert.equal(leiteDoc.enrichment_source, 'store_catalog');
  assert.equal(leiteDoc.commercial_name, 'Leite UHT Integral Parmalat 1L');
  assert.equal(leiteDoc.brand, 'Parmalat');
  assert.equal(leiteDoc.image_url, 'https://cdn.stmarche.com.br/leite.jpg');
  assert.equal(leiteDoc.price_basis, 'PER_VOLUME');
  assert.equal(leiteDoc.unidade_efetiva, 'L');
  assert.equal(leiteDoc.tamanho, '1L');
  assert.equal(leiteDoc.descricao, 'LEITE INTEGRAL PARMALAT 1L', 'Descrição fiscal preservada');

  const detergenteDoc = store.catalog.get('sku_detergente_sem_ean')!;
  assert.equal(detergenteDoc.gtin, '7896098900208');
  assert.equal(detergenteDoc.gtin_source, 'store_lookup');
  assert.equal(detergenteDoc.enrichment_source, 'store_catalog');
  assert.equal(detergenteDoc.commercial_name, 'Detergente Líquido Ypê Neutro 500ml');
  assert.equal(detergenteDoc.image_url, 'https://static.paodeacucar.com/detergente-ype.jpg');
  assert.equal(detergenteDoc.price_basis, 'PER_PACK');
  assert.equal(detergenteDoc.unidade_efetiva, 'un');
  assert.equal(detergenteDoc.tamanho, '500ml');

  // Em force=false, pesável e manual jamais recebem patch
  assert.equal(store.patches.has('sku_banana_pesavel'), false);
  assert.equal(store.patches.has('sku_manual_protegido'), false);

  // Contagem após o lote deve zerar elegíveis
  const afterCounts = countEligibleMissingEanCatalogItems(
    Array.from(store.catalog.values()),
    taxonomyDocs,
  );
  assert.equal(afterCounts.total_eligible, 0);
  assert.equal(afterCounts.weighable_count, 1);
  assert.equal(afterCounts.manual_protected_count, 1);
});

test('executeIngestPurchase identifica rede emissora, grava gtin_source e aciona enriquecimento comercial não-bloqueante', async () => {
  const store = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      user_1: {
        compra_mambo_1: {
          cnpj_emissor: '61.585.865/0001-01',
          estabelecimento: 'Mambo Supermercados',
          data_compra: '2026-12-05T10:00:00.000Z',
          itens: [
            {
              codigo: '99812',
              descricao: 'LEITE INTEGRAL PARMALAT 1L',
              gtin: 'SEM GTIN',
              quantidade: 2,
              unidade: 'UN',
              valor_unitario: 6.49,
            },
            {
              codigo: '11223',
              descricao: 'ARROZ TIO JOAO 5KG',
              gtin: '7893500024996',
              quantidade: 1,
              unidade: 'UN',
              valor_unitario: 32.9,
            },
          ],
        },
      },
    },
  });

  let hookPayload:
    | { catalogIds: string[]; issuerNetwork: string; cProdByCatalogId: Map<string, string> }
    | null = null;

  const result = await executeIngestPurchase(
    { uid: 'user_1', compraId: 'compra_mambo_1', source: 'nfce' },
    store,
    {
      enableAiFallback: false,
      enrichReceiptCatalogCommercial: (params) => {
        hookPayload = params;
      },
    },
  );

  assert.equal(result.status, 200);
  assert.ok(hookPayload, 'Hook não-bloqueante de enriquecimento comercial deve ser acionado');
  const captured = hookPayload as {
    catalogIds: string[];
    issuerNetwork: string;
    cProdByCatalogId: Map<string, string>;
  };
  assert.equal(captured.issuerNetwork, 'mambo');
  assert.equal(captured.catalogIds.length, 2);
  assert.equal(Array.from(captured.cProdByCatalogId.values()).includes('99812'), true);

  const arrozDoc = await store.getCatalogProduct('7893500024996');
  assert.equal(arrozDoc?.gtin_source, 'sefaz');
  assert.equal(arrozDoc?.issuer_network_slug, 'mambo');
});

test('POST /api/admin/catalog/enrich-missing-ean respeita Bearer + RBAC super_admin e retorna resumo completo', async () => {
  const catalogStore = new InMemoryCatalogCommercialStore({
    catalogDocs: [
      {
        id: 'sku_http_1',
        descricao: 'DETERGENTE YPE NEUTRO 500ML',
        gtin: null,
        categoria_macro: 'Limpeza',
        subcategoria: 'Detergentes',
        issuer_network_slug: 'mambo',
        unidade_efetiva: 'UN',
      },
    ],
  });

  const emptyTaxonomyStore: ProductTaxonomyStore = {
    listTaxonomyNodes: async () => [],
    getTaxonomyNode: async () => null,
    saveTaxonomyNode: async () => {},
    listCatalogSummary: async () => [],
  };
  const emptyTreeStore: StoreCategoryTreeStore = {
    listTrees: async () => [],
    getTree: async () => null,
    saveTree: async (_doc: StoreCategoryTreeDoc) => {},
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminTaxonomyCommercialRouter({
      apiToken: 'test-super-secret',
      taxonomyStore: emptyTaxonomyStore,
      treeStore: emptyTreeStore,
      catalogCommercialStore: catalogStore,
      catalogCommercialDeps: {
        openFoodFactsDelayMs: 0,
        enableLiveStoreLookup: false,
        storeSearchFn: async ({ redeSlug }) =>
          redeSlug === 'mambo'
            ? [
                {
                  rede_slug: 'mambo',
                  gtin: '7896098900208',
                  name: 'Detergente Líquido Ypê Neutro 500ml',
                  brand: 'Ypê',
                  image_url: 'https://mambo.vteximg.com.br/ype.jpg',
                  store_category_path: 'Limpeza > Detergentes',
                  net_quantity_value: 500,
                  net_quantity_unit: 'ml',
                  origin: 'live_api',
                },
              ]
            : [],
      },
      listAdminUsers: async () => [
        { email: 'admin@recompra.app', role: 'super_admin', active: true },
        { email: 'viewer@recompra.app', role: 'viewer', active: true },
      ],
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Sem Bearer -> 401
    const unauth = await fetch(`${baseUrl}/api/admin/catalog/enrich-missing-ean`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 10 }),
    });
    assert.equal(unauth.status, 401);

    // 2. Com Bearer mas perfil viewer -> 403
    const forbidden = await fetch(`${baseUrl}/api/admin/catalog/enrich-missing-ean`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-super-secret',
        'x-admin-email': 'viewer@recompra.app',
      },
      body: JSON.stringify({ limit: 10 }),
    });
    assert.equal(forbidden.status, 403);

    // 3. Com Bearer + super_admin -> 200 com resumo completo
    const okRes = await fetch(`${baseUrl}/api/admin/catalog/enrich-missing-ean`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-super-secret',
        'x-admin-email': 'admin@recompra.app',
      },
      body: JSON.stringify({ force: false, limit: 10 }),
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as {
      ok: boolean;
      total_processed: number;
      eans_recovered: number;
      enriched_commercial: number;
      store_catalog_enriched: number;
    };
    assert.equal(body.ok, true);
    assert.equal(body.total_processed, 1);
    assert.equal(body.eans_recovered, 1);
    assert.equal(body.enriched_commercial, 1);
    assert.equal(body.store_catalog_enriched, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Regras B, C, D e E bloqueiam todos os falsos positivos reais (tipo/formato, marca abreviada, sabor/variante, peso >10% e contagem C/N)', () => {
  // Regra B (Higiene): Desodorante Aerosol Dove != Sabonete Líquido Dove
  const deoVsSabonete = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'DEO AERO DOVE 250ML',
    categoriaMacro: 'Higiene e Beleza',
    subcategoria: 'Desodorantes',
    canonicalName: 'Desodorante Aerosol',
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891150056787',
      name: 'Sabonete Líquido Dove 250ml',
      brand: 'Dove',
      storeCategoryPath: 'Higiene > Sabonetes',
      netQuantityValue: 250,
      netQuantityUnit: 'ml',
    },
  });
  assert.equal(deoVsSabonete.plausible, false);
  assert.equal(deoVsSabonete.lock_triggered, 'product_type_format_mismatch');

  // Regra B (Limpeza): Lava Roupa Pó Omo 2,2kg != Lava Roupas Líquido Omo Refil 900ml
  const poVsLiquido = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'LAVA ROUPA PO OMO 2,2KG',
    categoriaMacro: 'Limpeza',
    subcategoria: 'Lava-Roupas',
    canonicalName: 'Sabão em Pó',
    candidate: {
      redeSlug: 'paodeacucar',
      gtin: '7891150056787',
      name: 'Lava Roupas Líquido Omo Refil 900ml',
      brand: 'Omo',
      storeCategoryPath: 'Limpeza > Lava Roupas',
      netQuantityValue: 900,
      netQuantityUnit: 'ml',
    },
  });
  assert.equal(poVsLiquido.plausible, false);
  assert.equal(poVsLiquido.lock_triggered, 'product_type_format_mismatch');

  // Regra B (Alimentos): Rúcula != Mandioca e Molho Pesto != Tomate Pelado
  const ruculaVsMandioca = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'RUCULA LA VITA 150G',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Verduras',
    canonicalName: 'Rúcula',
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891150056787',
      name: 'Mandioca Descascada La Vita 600g',
      brand: 'La Vita',
      storeCategoryPath: 'Hortifrúti > Legumes',
      netQuantityValue: 600,
      netQuantityUnit: 'g',
    },
  });
  assert.equal(ruculaVsMandioca.plausible, false);

  const pestoVsTomatePelado = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'MOLHO PES BARIL 190G',
    categoriaMacro: 'Mercearia',
    subcategoria: 'Molhos',
    canonicalName: 'Molho Pesto',
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891150056787',
      name: 'Tomate Pelado Barilla 190g',
      brand: 'Barilla',
      storeCategoryPath: 'Mercearia > Molhos',
      netQuantityValue: 190,
      netQuantityUnit: 'g',
    },
  });
  assert.equal(pestoVsTomatePelado.plausible, false);
  assert.equal(pestoVsTomatePelado.lock_triggered, 'product_type_format_mismatch');

  // Regra C (Marca com expansão de abreviação fiscal): BAR -> Barilla != Renata, BARIL -> Barilla != Cirio, DON RAVELLO != Mutti
  const barillaVsRenata = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'MAC C/ OVOS BAR LING 500G',
    categoriaMacro: 'Mercearia',
    subcategoria: 'Massas',
    canonicalName: 'Macarrão Linguine',
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891150056787',
      name: 'Macarrão com Ovos Linguine Renata 500g',
      brand: 'Renata',
      storeCategoryPath: 'Mercearia > Massas',
      netQuantityValue: 500,
      netQuantityUnit: 'g',
    },
  });
  assert.equal(barillaVsRenata.plausible, false);
  assert.equal(barillaVsRenata.lock_triggered, 'brand_mismatch');

  const barillaVsCirio = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'MOLHO PES BARIL 190G',
    categoriaMacro: 'Mercearia',
    subcategoria: 'Molhos',
    canonicalName: 'Molho Pesto',
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891150056787',
      name: 'Molho Pesto alla Genovese Cirio 190g',
      brand: 'Cirio',
      storeCategoryPath: 'Mercearia > Molhos',
      netQuantityValue: 190,
      netQuantityUnit: 'g',
    },
  });
  assert.equal(barillaVsCirio.plausible, false);
  assert.equal(barillaVsCirio.lock_triggered, 'brand_mismatch');

  const donRavelloVsMutti = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'TOMATE PELADO DON RAVELLO 400G',
    categoriaMacro: 'Mercearia',
    subcategoria: 'Molhos',
    canonicalName: 'Tomate Pelado',
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891150056787',
      name: 'Tomate Pelado Italiano Mutti 400g',
      brand: 'Mutti',
      storeCategoryPath: 'Mercearia > Molhos',
      netQuantityValue: 400,
      netQuantityUnit: 'g',
    },
  });
  assert.equal(donRavelloVsMutti.plausible, false);
  assert.equal(donRavelloVsMutti.lock_triggered, 'brand_mismatch');

  // Regra D (Sabor/Variante/Dietético): mirtilo != framboesa, damasco != cappuccino/avelã, zero != tradicional
  const mirtiloVsFramboesa = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'GELEIA MIRTILO QUEENSBERRY 320G',
    categoriaMacro: 'Mercearia',
    subcategoria: 'Geleias',
    canonicalName: 'Geleia de Mirtilo',
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891150056787',
      name: 'Geleia de Framboesa Queensberry 320g',
      brand: 'Queensberry',
      storeCategoryPath: 'Mercearia > Geleias',
      netQuantityValue: 320,
      netQuantityUnit: 'g',
    },
  });
  assert.equal(mirtiloVsFramboesa.plausible, false);
  assert.equal(mirtiloVsFramboesa.lock_triggered, 'flavor_variant_mismatch');

  const damascoVsCappuccino = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'BISC DAMASCO G.SQUARE 150G',
    categoriaMacro: 'Mercearia',
    subcategoria: 'Biscoitos',
    canonicalName: 'Biscoito Recheado',
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891150056787',
      name: 'Biscoito Grano Square Cappuccino e Avelã 150g',
      brand: 'Grano Square',
      storeCategoryPath: 'Mercearia > Biscoitos',
      netQuantityValue: 150,
      netQuantityUnit: 'g',
    },
  });
  assert.equal(damascoVsCappuccino.plausible, false);
  assert.equal(damascoVsCappuccino.lock_triggered, 'flavor_variant_mismatch');

  // Regra E (Peso >10% e contagem exata C/12 != C/20)
  const weight150Vs120 = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'BISCOITO JASMINE INTEGRAL 150G',
    categoriaMacro: 'Mercearia',
    subcategoria: 'Biscoitos',
    canonicalName: 'Biscoito Integral',
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891150056787',
      name: 'Biscoito Integral Jasmine 120g',
      brand: 'Jasmine',
      storeCategoryPath: 'Mercearia > Biscoitos',
      netQuantityValue: 120,
      netQuantityUnit: 'g',
    },
  });
  assert.equal(weight150Vs120.plausible, false);
  assert.equal(weight150Vs120.lock_triggered, 'measure_mismatch');

  const ovo12Vs20 = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'OVO BRANCO EXTRA C/12 MANTIQUEIRA',
    categoriaMacro: 'Frios e Laticínios',
    subcategoria: 'Ovos',
    canonicalName: 'Ovo Branco',
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891150056787',
      name: 'Ovos Brancos Extra Mantiqueira com 20 Unidades',
      brand: 'Mantiqueira',
      storeCategoryPath: 'Frios e Laticínios > Ovos',
    },
  });
  assert.equal(ovo12Vs20.plausible, false);
  assert.equal(ovo12Vs20.lock_triggered, 'unit_count_mismatch');
});

test('Regra A bloqueia cópia de foto/nome da vitrine sem EAN válido e Regra F aciona validação semântica Gemini em confiança intermediária', async () => {
  // 1. Regra A: RUCULA LA VITA 150G e PRIMAVERA MIX 250G sem EAN nunca recebem foto/nome de busca textual sem GTIN
  const storeA = new InMemoryCatalogCommercialStore({
    catalogDocs: [
      {
        id: 'sku_rucula_lavita',
        descricao: 'RUCULA LA VITA 150G',
        descricao_original: 'RUCULA LA VITA 150G',
        gtin: null,
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Verduras',
        unidade_efetiva: 'UN',
        issuer_network_slug: 'mambo',
      },
      {
        id: 'sku_primavera_mix',
        descricao: 'PRIMAVERA MIX 250G',
        descricao_original: 'PRIMAVERA MIX 250G',
        gtin: null,
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Saladas',
        unidade_efetiva: 'UN',
        issuer_network_slug: 'mambo',
      },
    ],
  });

  const batchA = await enrichCatalogMissingEanBatch(
    { force: false, limit: 10 },
    {
      store: storeA,
      enableLiveStoreLookup: false,
      openFoodFactsDelayMs: 0,
      storeSearchFn: async ({ redeSlug, queries }) => {
        if (redeSlug !== 'mambo') return [];
        const q = queries[0] ?? '';
        if (q.includes('RUCULA')) {
          return [
            {
              rede_slug: 'mambo',
              gtin: null,
              name: 'Mandioca Descascada La Vita 600g',
              brand: 'La Vita',
              image_url: 'https://mambo.vteximg.com.br/mandioca.jpg',
              store_category_path: 'Hortifrúti > Legumes',
              origin: 'live_api',
            },
          ];
        }
        return [
          {
            rede_slug: 'mambo',
            gtin: null,
            name: 'Mix de Quinoa Vapza 250g',
            brand: 'Vapza',
            image_url: 'https://mambo.vteximg.com.br/quinoa.jpg',
            store_category_path: 'Mercearia > Grãos',
            origin: 'live_api',
          },
        ];
      },
    },
  );

  assert.equal(batchA.eans_recovered, 0);
  assert.equal(batchA.enriched_commercial, 0);
  assert.equal(storeA.catalog.get('sku_rucula_lavita')?.image_url, undefined);
  assert.equal(storeA.catalog.get('sku_rucula_lavita')?.commercial_name, undefined);
  assert.equal(storeA.catalog.get('sku_rucula_lavita')?.enrichment_source, 'none');
  assert.equal(storeA.catalog.get('sku_primavera_mix')?.commercial_name, undefined);

  // 2. Regra F: candidato com confiança intermediária (0.70–0.88) consulta aiVerifyMatchFn e descarta se false
  const storeF = new InMemoryCatalogCommercialStore({
    catalogDocs: [
      {
        id: 'sku_intermediario',
        descricao: 'AZEITE EXTRA VIRGEM 500ML',
        descricao_original: 'AZEITE EXTRA VIRGEM 500ML',
        gtin: null,
        categoria_macro: 'Mercearia',
        subcategoria: 'Azeites',
        unidade_efetiva: 'UN',
        issuer_network_slug: 'mambo',
      },
    ],
  });

  let aiVerifyCalled = 0;
  const batchF = await enrichCatalogMissingEanBatch(
    { force: false, limit: 10 },
    {
      store: storeF,
      enableLiveStoreLookup: false,
      openFoodFactsDelayMs: 0,
      aiVerifyMatchFn: async () => {
        aiVerifyCalled += 1;
        return {
          same_product: false,
          reason: 'Marca não confirmada no cupom fiscal.',
          model: 'gemini-3.5-flash-lite',
        };
      },
      storeSearchFn: async ({ redeSlug }) =>
        redeSlug === 'mambo'
          ? [
              {
                rede_slug: 'mambo',
                gtin: '7891000100103',
                name: 'Azeite de Oliva Extra Virgem Português 500ml',
                brand: 'Gallo',
                image_url: 'https://mambo.vteximg.com.br/azeite.jpg',
                store_category_path: 'Mercearia > Azeites',
                net_quantity_value: 500,
                net_quantity_unit: 'ml',
                origin: 'live_api',
              },
            ]
          : [],
    },
  );

  assert.ok(aiVerifyCalled >= 1, 'Regra F deve acionar validação semântica em confiança intermediária');
  assert.equal(batchF.eans_recovered, 0);
  assert.equal(storeF.catalog.get('sku_intermediario')?.gtin, null);
});

test('resetOrAuditCommercialEnrichment e POST /api/admin/catalog/reset-commercial-enrichment suportam clear, clear_and_revalidate e audit_existing preservando GTIN SEFAZ e RBAC', async () => {
  const catalogStore = new InMemoryCatalogCommercialStore({
    catalogDocs: [
      // Falso positivo com gtin_source = store_lookup -> deve limpar TUDO (inclusive gtin)
      {
        id: 'sku_fp_dove',
        descricao: 'DEO AERO DOVE 250ML',
        descricao_original: 'DEO AERO DOVE 250ML',
        gtin: '7891150056787',
        ean: '7891150056787',
        gtin_source: 'store_lookup',
        enrichment_source: 'store_catalog',
        commercial_name: 'Sabonete Líquido Dove 250ml',
        brand: 'Dove',
        marca: 'Dove',
        image_url: 'https://mambo.vteximg.com.br/sabonete.jpg',
        foto_url: 'https://mambo.vteximg.com.br/sabonete.jpg',
        categoria_macro: 'Higiene e Beleza',
        subcategoria: 'Desodorantes',
      },
      // Falso positivo com gtin_source = sefaz -> deve PRESERVAR gtin SEFAZ e limpar apenas foto/nome/marca errados
      {
        id: 'sku_fp_sefaz_barilla',
        descricao: 'MOLHO PES BARIL 190G',
        descricao_original: 'MOLHO PES BARIL 190G',
        gtin: '8076809513753',
        ean: '8076809513753',
        gtin_source: 'sefaz',
        enrichment_source: 'store_catalog',
        commercial_name: 'Molho Pesto Cirio 190g',
        brand: 'Cirio',
        marca: 'Cirio',
        image_url: 'https://mambo.vteximg.com.br/cirio.jpg',
        foto_url: 'https://mambo.vteximg.com.br/cirio.jpg',
        categoria_macro: 'Mercearia',
        subcategoria: 'Molhos',
      },
      // Match válido -> deve ser MANTIDO pela auditoria
      {
        id: 'sku_valid_ype',
        descricao: 'DETERGENTE LIQ YPE NEUTRO 500ML',
        descricao_original: 'DETERGENTE LIQ YPE NEUTRO 500ML',
        gtin: '7896098900208',
        ean: '7896098900208',
        gtin_source: 'store_lookup',
        enrichment_source: 'store_catalog',
        commercial_name: 'Detergente Líquido Ypê Neutro 500ml',
        brand: 'Ypê',
        marca: 'Ypê',
        image_url: 'https://static.paodeacucar.com/ype.jpg',
        categoria_macro: 'Limpeza',
        subcategoria: 'Detergentes',
      },
      // Override manual -> deve ser PULADO pela auditoria
      {
        id: 'sku_manual_keep',
        descricao: 'ITEM MANUAL TESTE',
        gtin: '7891150056787',
        gtin_source: 'store_lookup',
        enrichment_source: 'store_catalog',
        commercial_name: 'Nome Editado Manualmente',
        manual_commercial_override: true,
        categoria_macro: 'Mercearia',
      },
    ],
  });

  // 1. Testa audit_existing diretamente
  const auditRes = await resetOrAuditCommercialEnrichment(
    { mode: 'audit_existing' },
    { store: catalogStore, enableLiveStoreLookup: false, openFoodFactsDelayMs: 0 },
  );
  assert.equal(auditRes.ok, true);
  assert.equal(auditRes.total_audited, 3);
  assert.equal(auditRes.kept_count, 1);
  assert.equal(auditRes.cleared_count, 2);
  assert.equal(auditRes.manual_skipped, 1);

  // Dove (store_lookup) teve GTIN apagado e metadados limpos
  const doveAfter = catalogStore.catalog.get('sku_fp_dove')!;
  assert.equal(doveAfter.gtin, null);
  assert.equal(doveAfter.gtin_source, 'none');
  assert.equal(doveAfter.enrichment_source, 'none');
  assert.equal(doveAfter.commercial_name, null);
  assert.equal(doveAfter.image_url, null);

  // Barilla (sefaz) PRESERVOU GTIN da SEFAZ e limpou Cirio errado
  const barillaAfter = catalogStore.catalog.get('sku_fp_sefaz_barilla')!;
  assert.equal(barillaAfter.gtin, '8076809513753');
  assert.equal(barillaAfter.gtin_source, 'sefaz');
  assert.equal(barillaAfter.enrichment_source, 'none');
  assert.equal(barillaAfter.commercial_name, null);
  assert.equal(barillaAfter.brand, null);

  // Ypê válido mantido intacto
  assert.equal(catalogStore.catalog.get('sku_valid_ype')?.gtin, '7896098900208');
  assert.equal(catalogStore.catalog.get('sku_valid_ype')?.enrichment_source, 'store_catalog');

  // 2. Testa endpoint HTTP POST /api/admin/catalog/reset-commercial-enrichment (401, 403, clear + dismissed, clear_and_revalidate)
  const emptyTaxonomyStore: ProductTaxonomyStore = {
    listTaxonomyNodes: async () => [],
    getTaxonomyNode: async () => null,
    saveTaxonomyNode: async () => {},
    listCatalogSummary: async () => [],
  };
  const emptyTreeStore: StoreCategoryTreeStore = {
    listTrees: async () => [],
    getTree: async () => null,
    saveTree: async (_doc: StoreCategoryTreeDoc) => {},
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminTaxonomyCommercialRouter({
      apiToken: 'reset-secret-token',
      taxonomyStore: emptyTaxonomyStore,
      treeStore: emptyTreeStore,
      catalogCommercialStore: catalogStore,
      catalogCommercialDeps: {
        openFoodFactsDelayMs: 0,
        enableLiveStoreLookup: false,
        storeSearchFn: async ({ redeSlug }) =>
          redeSlug === 'mambo'
            ? [
                {
                  rede_slug: 'mambo',
                  gtin: '7896098900208',
                  name: 'Detergente Líquido Ypê Neutro 500ml',
                  brand: 'Ypê',
                  image_url: 'https://mambo.vteximg.com.br/ype-novo.jpg',
                  store_category_path: 'Limpeza > Detergentes',
                  net_quantity_value: 500,
                  net_quantity_unit: 'ml',
                  origin: 'live_api',
                },
              ]
            : [],
      },
      listAdminUsers: async () => [
        { email: 'admin@recompra.app', role: 'super_admin', active: true },
        { email: 'viewer@recompra.app', role: 'viewer', active: true },
      ],
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Sem Bearer -> 401
    const r401 = await fetch(`${baseUrl}/api/admin/catalog/reset-commercial-enrichment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'audit_existing' }),
    });
    assert.equal(r401.status, 401);

    // Viewer -> 403
    const r403 = await fetch(`${baseUrl}/api/admin/catalog/reset-commercial-enrichment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer reset-secret-token',
        'x-admin-email': 'viewer@recompra.app',
      },
      body: JSON.stringify({ mode: 'audit_existing' }),
    });
    assert.equal(r403.status, 403);

    // mode = clear em sku_valid_ype -> limpa e marca enrichment_dismissed = true
    const clearRes = await fetch(`${baseUrl}/api/admin/catalog/reset-commercial-enrichment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer reset-secret-token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: JSON.stringify({ skuId: 'sku_valid_ype', mode: 'clear' }),
    });
    assert.equal(clearRes.status, 200);
    const clearBody = (await clearRes.json()) as {
      ok: boolean;
      cleared: boolean;
      gtin_erased: boolean;
      updated_doc: Record<string, unknown>;
    };
    assert.equal(clearBody.ok, true);
    assert.equal(clearBody.cleared, true);
    assert.equal(clearBody.gtin_erased, true);
    assert.equal(clearBody.updated_doc.enrichment_dismissed, true);

    // Lote automático subsequente deve PULAR sku_valid_ype porque enrichment_dismissed === true
    const skipCheck = countEligibleMissingEanCatalogItems(
      [catalogStore.catalog.get('sku_valid_ype')!],
      [],
    );
    assert.equal(skipCheck.total_eligible, 0);
    assert.equal(skipCheck.dismissed_count, 1);

    // mode = clear_and_revalidate em sku_valid_ype -> limpa dismissed e revalida imediatamente
    const revalRes = await fetch(`${baseUrl}/api/admin/catalog/reset-commercial-enrichment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer reset-secret-token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: JSON.stringify({ skuId: 'sku_valid_ype', mode: 'clear_and_revalidate' }),
    });
    assert.equal(revalRes.status, 200);
    const revalBody = (await revalRes.json()) as {
      ok: boolean;
      outcome: { status: string } | null;
      updated_doc: Record<string, unknown>;
    };
    assert.equal(revalBody.ok, true);
    assert.equal(revalBody.outcome?.status, 'enriched');
    assert.equal(revalBody.updated_doc.gtin, '7896098900208');
    assert.equal(revalBody.updated_doc.image_url, 'https://mambo.vteximg.com.br/ype-novo.jpg');
    assert.equal(revalBody.updated_doc.enrichment_dismissed, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Prompt de classificação fiscal inclui desambiguação de prefixos polissêmicos (CR) e reconstrução de truncamento térmico', () => {
  const prompt = buildCurationSystemInstruction();
  assert.match(prompt, /CR LTE.*laticinios_culinarios__creme_de_leite/i);
  assert.match(prompt, /CR RIC.*queijos_cremosos__creme_de_ricota/i);
  assert.match(prompt, /CR CHEESE.*queijos_cremosos__cream_cheese/i);
  assert.match(prompt, /CR DENTAL.*higiene_bucal__creme_dental/i);
  assert.match(prompt, /TRUNCAMENTO DE CARACTERES INICIAIS/i);
  assert.match(prompt, /FE EM PO/i);

  assert.equal(expandFiscalReceiptText('CR LTE NESTLE 200G'), 'CREME DE LEITE NESTLE 200G');
  assert.equal(expandFiscalReceiptText('CR RIC TIROLEZ 200G'), 'CREME DE RICOTA TIROLEZ 200G');
  assert.equal(expandFiscalReceiptText('CR CHEESE PHILADELPHIA 150G'), 'CREAM CHEESE PHILADELPHIA 150G');
  assert.equal(expandFiscalReceiptText('CR DENTAL COLGATE 90G'), 'CREME DENTAL COLGATE 90G');
});

test('deriveDimensionalFieldsFromTaxonomy e extractNormalizedPackageSize normalizam price_basis, unidade_efetiva e tamanho', () => {
  assert.deepEqual(deriveDimensionalFieldsFromTaxonomy({ price_basis: 'PER_WEIGHT', unit: 'kg' }), {
    price_basis: 'PER_WEIGHT',
    unidade_efetiva: 'kg',
  });
  assert.deepEqual(deriveDimensionalFieldsFromTaxonomy({ price_basis: 'PER_VOLUME', unit: 'L' }), {
    price_basis: 'PER_VOLUME',
    unidade_efetiva: 'L',
  });
  assert.deepEqual(deriveDimensionalFieldsFromTaxonomy({ price_basis: 'PER_PACK', unit: 'un' }), {
    price_basis: 'PER_PACK',
    unidade_efetiva: 'un',
  });
  assert.deepEqual(deriveDimensionalFieldsFromTaxonomy({ price_basis: 'PER_PACK', unit: 'kg' }), {
    price_basis: 'PER_PACK',
    unidade_efetiva: 'kg',
  });

  assert.equal(extractNormalizedPackageSize(['Rúcula Hidropônica 150g']), '150g');
  assert.equal(extractNormalizedPackageSize(['LEITE INTEGRAL 1 LT']), '1L');
  assert.equal(extractNormalizedPackageSize(['Detergente Neutro 500 ML']), '500ml');
  assert.equal(extractNormalizedPackageSize(['LAVA ROUPA PO 2.2KG']), '2,2kg');
  assert.equal(extractNormalizedPackageSize(['OVO BRANCO EXTRA C/12']), '12un');
  assert.equal(cleanConsumerBrandName('Laticínios Boa Vista Ind. e Com. Ltda'), 'Laticínios Boa Vista');
});

test('Cascata Fontes Abertas: Prioridade 2 Bluesoft fallback + Prioridade 3 Open Food Facts com Trava Anti-Ruído + Paginação offset preservando manual_override', async () => {
  // 1. Trava Anti-Ruído OFF aceita compatível e rejeita produto/sabor/rótulo divergente
  const offOk = isOpenFoodFactsCandidateCompatibleWithReceipt({
    fiscalDescription: 'IOGURTE GREGO MORANGO 100G',
    offProductName: 'Iogurte Grego Sabor Morango 100g',
    offBrand: 'Vigor',
    categoriaMacro: 'Frios e laticínios',
    canonicalName: 'Iogurte',
  });
  assert.equal(offOk.compatible, true);

  const offBadFlavor = isOpenFoodFactsCandidateCompatibleWithReceipt({
    fiscalDescription: 'IOGURTE GREGO MORANGO 100G',
    offProductName: 'Iogurte Grego Sabor Baunilha 100g',
    offBrand: 'Vigor',
    categoriaMacro: 'Frios e laticínios',
    canonicalName: 'Iogurte',
  });
  assert.equal(offBadFlavor.compatible, false);

  const offNoisyUnrelated = isOpenFoodFactsCandidateCompatibleWithReceipt({
    fiscalDescription: 'CREME DE RICOTA LIGHT 200G',
    offProductName: 'Biscoito Wafer Recheado Chocolate 140g',
    offBrand: 'Bauducco',
    categoriaMacro: 'Frios e laticínios',
    canonicalName: 'Creme de Ricota',
  });
  assert.equal(offNoisyUnrelated.compatible, false);

  // 2. Cascata completa em lote:
  // - sku_bluesoft: Varejo não acha -> Bluesoft (Prioridade 2) resolve com marca limpa (sem LTDA)
  // - sku_off_valido: Varejo + Bluesoft não acham -> OFF (Prioridade 3) aceita (compatível)
  // - sku_off_ruido: Varejo + Bluesoft não acham -> OFF (Prioridade 3) rejeitado pela trava anti-ruído
  // - sku_pesavel: em force=true recebe APENAS price_basis/unidade_efetiva (nunca GTIN/foto/nome comercial)
  // - sku_manual: manual_override=true 100% intocado mesmo com force=true
  const taxonomyDocs: ProductTaxonomyNodeDoc[] = [
    {
      id: 'queijos_cremosos__creme_de_ricota',
      product_type_key: 'queijos_cremosos__creme_de_ricota',
      produto_generico: 'Creme de Ricota',
      product_type_label: 'Creme de Ricota',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Queijos Cremosos',
      onde_guardamos_efetivo: 'Geladeira',
      dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg' },
    },
    {
      id: 'frutas__banana_nanica',
      product_type_key: 'frutas__banana_nanica',
      produto_generico: 'Banana Nanica',
      product_type_label: 'Banana Nanica',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      onde_guardamos_efetivo: 'Bancada/Fruteira',
      dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
    },
  ];

  const store = new InMemoryCatalogCommercialStore({
    catalogDocs: [
      {
        id: 'sku_bluesoft',
        descricao: 'CR RIC TIROLEZ 200G',
        descricao_original: 'CR RIC TIROLEZ 200G',
        gtin: '7896256600117',
        gtin_source: 'sefaz',
        categoria_macro: 'Frios e laticínios',
        product_type_key: 'queijos_cremosos__creme_de_ricota',
      },
      {
        id: 'sku_off_valido',
        descricao: 'CR RIC LIGHT 200G',
        descricao_original: 'CR RIC LIGHT 200G',
        gtin: '7896256600124',
        gtin_source: 'sefaz',
        categoria_macro: 'Frios e laticínios',
        product_type_key: 'queijos_cremosos__creme_de_ricota',
      },
      {
        id: 'sku_off_ruido',
        descricao: 'CR RIC TRADICIONAL 200G',
        descricao_original: 'CR RIC TRADICIONAL 200G',
        gtin: '7896256600131',
        gtin_source: 'sefaz',
        categoria_macro: 'Frios e laticínios',
        product_type_key: 'queijos_cremosos__creme_de_ricota',
      },
      {
        id: 'sku_pesavel',
        descricao: 'BANANA NANICA KG',
        gtin: null,
        categoria_macro: 'Hortifrúti',
        product_type_key: 'frutas__banana_nanica',
      },
      {
        id: 'sku_manual',
        descricao: 'ITEM TRAVADO MANUALMENTE 500G',
        gtin: null,
        categoria_macro: 'Despensa e mercearia',
        manual_override: true,
        commercial_name: 'Nome Manual Preservado',
      },
    ],
    taxonomyDocs,
  });

  const mockFetch: FetchLike = async (input) => {
    const url = String(input);
    if (url.includes('7896256600124.json')) {
      return new Response(
        JSON.stringify({
          status: 1,
          product: {
            product_name_pt: 'Creme de Ricota Light 200g',
            brands: 'Tirolez',
            quantity: '200 g',
            image_front_url: 'https://images.openfoodfacts.org/ricota-light.jpg',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('7896256600131.json')) {
      // Cadastro colaborativo corrompido no OFF (produto completamente diferente)
      return new Response(
        JSON.stringify({
          status: 1,
          product: {
            product_name_pt: 'Biscoito Recheado Chocolate 130g',
            brands: 'Marca Errada',
            quantity: '130g',
            image_front_url: 'https://images.openfoodfacts.org/errado.jpg',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ status: 0 }), { status: 404 });
  };

  const summary = await enrichCatalogMissingEanBatch(
    { force: true, limit: 10, offset: 0 },
    {
      store,
      storeSearchFn: async () => [],
      bluesoftLookupFn: async ({ ean }) =>
        ean === '7896256600117'
          ? {
              found: true,
              commercial_name: 'Creme de Ricota Tirolez 200g',
              brand: 'Tirolez Laticinios Ltda',
              image_url: 'https://cdn-cosmos.bluesoft.com.br/products/7896256600117',
              quantity: '200g',
            }
          : { found: false, commercial_name: null, brand: null, image_url: null, quantity: null },
      fetchFn: mockFetch,
      openFoodFactsDelayMs: 0,
      enableLiveStoreLookup: false,
    },
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.bluesoft_cosmos_enriched, 1);
  assert.equal(summary.open_food_facts_enriched, 1);
  assert.equal(summary.off_rejected_by_guard, 1);
  assert.equal(summary.manual_preserved, 1);
  assert.equal(summary.done, true);

  const bluesoftDoc = store.catalog.get('sku_bluesoft')!;
  assert.equal(bluesoftDoc.enrichment_source, 'bluesoft_cosmos');
  assert.equal(bluesoftDoc.brand, 'Tirolez Laticinios');
  assert.equal(bluesoftDoc.tamanho, '200g');
  assert.equal(bluesoftDoc.price_basis, 'PER_PACK');
  assert.equal(bluesoftDoc.unidade_efetiva, 'kg');

  const offValidDoc = store.catalog.get('sku_off_valido')!;
  assert.equal(offValidDoc.enrichment_source, 'open_food_facts');
  assert.equal(offValidDoc.commercial_name, 'Creme de Ricota Light 200g');
  assert.equal(offValidDoc.tamanho, '200g');

  const offNoisyDoc = store.catalog.get('sku_off_ruido')!;
  assert.equal(offNoisyDoc.commercial_name, undefined, 'OFF ruidoso jamais polui commercial_name');
  assert.equal(offNoisyDoc.image_url, undefined, 'OFF ruidoso jamais polui image_url');
  assert.equal(offNoisyDoc.enrichment_source, 'none');
  assert.equal(offNoisyDoc.price_basis, 'PER_PACK');
  assert.equal(offNoisyDoc.tamanho, '200g');

  const pesavelDoc = store.catalog.get('sku_pesavel')!;
  assert.equal(pesavelDoc.price_basis, 'PER_WEIGHT');
  assert.equal(pesavelDoc.unidade_efetiva, 'kg');
  assert.equal(pesavelDoc.gtin, null);
  assert.equal(pesavelDoc.image_url, undefined);

  // Manual 100% preservado
  assert.equal(store.patches.has('sku_manual'), false);
  assert.equal(store.catalog.get('sku_manual')?.commercial_name, 'Nome Manual Preservado');
});

test('auditExistingEnrichments calibrado preserva abreviações fiscais válidas e limpa apenas conflitos graves ou PER_WEIGHT a granel', async () => {
  const taxonomyDocs: ProductTaxonomyNodeDoc[] = [
    {
      id: 'queijos__queijo_mussarela',
      product_type_key: 'queijos__queijo_mussarela',
      produto_generico: 'Queijo Mussarela',
      product_type_label: 'Queijo Mussarela',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Queijos',
      onde_guardamos_efetivo: 'Geladeira',
      dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
    },
    {
      id: 'frutas__banana_nanica',
      product_type_key: 'frutas__banana_nanica',
      produto_generico: 'Banana Nanica',
      product_type_label: 'Banana Nanica',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      onde_guardamos_efetivo: 'Bancada/Fruteira',
      dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
    },
  ];

  const store = new InMemoryCatalogCommercialStore({
    taxonomyDocs,
    catalogDocs: [
      // 4 itens válidos com abreviações fiscais reais -> TODOS DEVEM SER MANTIDOS
      {
        id: '7898955617526',
        descricao: 'QJO MUSSARELA PRESIDENT FAT 150G',
        gtin: '7898955617526',
        gtin_source: 'sefaz',
        enrichment_source: 'store_catalog',
        commercial_name: 'Queijo Mussarela Fatiado Président 150g',
        brand: 'Président',
        image_url: 'https://www.paodeacucar.com/img/mussarela.png',
        categoria_macro: 'Frios e laticínios',
        product_type_key: 'queijos__queijo_mussarela',
      },
      {
        id: '7898192031895',
        descricao: 'CHA VDE FEEL GOOD TP 1L LIMAO',
        gtin: '7898192031895',
        gtin_source: 'sefaz',
        enrichment_source: 'store_catalog',
        commercial_name: 'Chá Verde Sem Adição de Açúcar Feel Good 1 Litro',
        brand: 'Feel Good',
        image_url: 'https://mambo.vtexassets.com/cha-verde.jpg',
        categoria_macro: 'Bebidas',
      },
      {
        id: '7898215151913',
        descricao: 'LEITE L V PIRACANJUBA 1L DESNATADO',
        gtin: '7898215151913',
        gtin_source: 'sefaz',
        enrichment_source: 'store_catalog',
        commercial_name: 'Leite UHT Desnatado Piracanjuba 1L',
        brand: 'Piracanjuba',
        image_url: 'https://naturalterra.vtexassets.com/leite.jpg',
        categoria_macro: 'Frios e laticínios',
      },
      {
        id: '7898967072030',
        descricao: 'HAMBURGER BOV 481 360G BRISKET SMASH',
        gtin: '7898967072030',
        gtin_source: 'sefaz',
        enrichment_source: 'store_catalog',
        commercial_name: 'Hambúrguer Bovino Brisket Smash Congelado 481 360g com 4 Unidades',
        brand: '481',
        image_url: 'https://mambo.vtexassets.com/481.jpg',
        categoria_macro: 'Congelados',
      },
      // 3 conflitos reais que DEVEM ser limpos:
      // a) Limpeza com foto/nome de alimento
      {
        id: 'sku_limpeza_alimento',
        descricao: 'DETERGENTE LIQ YPE 500ML',
        gtin: '7896098900208',
        gtin_source: 'sefaz',
        enrichment_source: 'store_catalog',
        commercial_name: 'Biscoito Recheado Chocolate 140g',
        brand: 'Bauducco',
        image_url: 'https://mambo.vtexassets.com/biscoito.jpg',
        categoria_macro: 'Limpeza',
        store_category_path: 'Mercearia > Biscoitos',
      },
      // b) Divergência grave de gramatura (> 2x: 250ml vs 1L)
      {
        id: 'sku_gramatura_grave',
        descricao: 'AZEITE EXTRA VIRGEM GALLO 250ML',
        gtin: '5601020001053',
        gtin_source: 'sefaz',
        enrichment_source: 'store_catalog',
        commercial_name: 'Azeite Extra Virgem Gallo 1L',
        brand: 'Gallo',
        image_url: 'https://mambo.vtexassets.com/azeite-1l.jpg',
        categoria_macro: 'Despensa e mercearia',
      },
      // c) Item PER_WEIGHT a granel sem embalagem fechada
      {
        id: 'sku_granel_banana',
        descricao: 'BANANA NANICA KG',
        gtin: '7891150056787',
        gtin_source: 'store_lookup',
        enrichment_source: 'store_catalog',
        commercial_name: 'Banana Nanica 1kg',
        image_url: 'https://mambo.vtexassets.com/banana.jpg',
        categoria_macro: 'Hortifrúti',
        product_type_key: 'frutas__banana_nanica',
      },
      // Override manual -> preservado
      {
        id: 'sku_override_manual',
        descricao: 'ITEM MANUAL QUALQUER',
        gtin: '7891150056787',
        gtin_source: 'store_lookup',
        enrichment_source: 'store_catalog',
        commercial_name: 'Biscoito Manual',
        categoria_macro: 'Limpeza',
        manual_override: true,
      },
    ],
  });

  const audit = await auditExistingEnrichments({ store, enableLiveStoreLookup: false });
  assert.equal(audit.ok, true);
  assert.equal(audit.total_audited, 7);
  assert.equal(audit.kept_count, 4);
  assert.equal(audit.cleared_count, 3);
  assert.equal(audit.manual_skipped, 1);

  // Todos os 4 produtos válidos mantidos intactos
  assert.equal(store.catalog.get('7898955617526')?.enrichment_source, 'store_catalog');
  assert.equal(store.catalog.get('7898192031895')?.enrichment_source, 'store_catalog');
  assert.equal(store.catalog.get('7898215151913')?.enrichment_source, 'store_catalog');
  assert.equal(store.catalog.get('7898967072030')?.enrichment_source, 'store_catalog');

  // Conflitos reais limpos (preservando GTIN SEFAZ e apagando store_lookup do granel)
  assert.equal(store.catalog.get('sku_limpeza_alimento')?.commercial_name, null);
  assert.equal(store.catalog.get('sku_limpeza_alimento')?.gtin, '7896098900208');
  assert.equal(store.catalog.get('sku_gramatura_grave')?.commercial_name, null);
  assert.equal(store.catalog.get('sku_granel_banana')?.gtin, null);
  assert.equal(store.catalog.get('sku_granel_banana')?.commercial_name, null);

  // Override manual intocado
  assert.equal(store.catalog.get('sku_override_manual')?.commercial_name, 'Biscoito Manual');
});

test('enrichCatalogMissingEanBatch com onlyWithValidGtin + retailOnly restaura via market_price_cache aninhado das 4 redes sem acionar Bluesoft/OFF', async () => {
  const store = new InMemoryCatalogCommercialStore({
    catalogDocs: [
      {
        id: '7898955617526',
        descricao: 'QJO MUSSARELA PRESIDENT FAT 150G',
        gtin: '7898955617526',
        gtin_source: 'sefaz',
        enrichment_source: 'none',
        commercial_name: null,
        image_url: null,
        categoria_macro: 'Frios e laticínios',
      },
      {
        id: 'sku_sem_gtin',
        descricao: 'RUCULA HIDROPONICA 150G',
        gtin: null,
        categoria_macro: 'Hortifrúti',
      },
    ],
    cacheDocs: [
      {
        id: 'ean_7898955617526_cep_04538133',
        ean: '7898955617526',
        paoDeAcucar: {
          name: 'Queijo Mussarela Fatiado Président 150g',
          brand: 'Président',
          ean: '7898955617526',
          imageUrl: 'https://www.paodeacucar.com/img/uploads/1/450/33036450.png',
          store_category_path: 'Alimentos > Frios e Laticínios > Queijos',
        },
      },
    ],
  });

  let externalFallbackCalled = false;
  const summary = await enrichCatalogMissingEanBatch(
    { onlyWithValidGtin: true, retailOnly: true, force: false, limit: 25 },
    {
      store,
      enableLiveStoreLookup: false,
      openFoodFactsDelayMs: 0,
      bluesoftLookupFn: async () => {
        externalFallbackCalled = true;
        return { found: false, commercial_name: null, brand: null, image_url: null, quantity: null };
      },
      fetchFn: async () => {
        externalFallbackCalled = true;
        return new Response(JSON.stringify({ status: 0 }), { status: 404 });
      },
    },
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.total_eligible, 1);
  assert.equal(summary.store_catalog_enriched, 1);
  assert.equal(summary.bluesoft_cosmos_enriched, 0);
  assert.equal(summary.open_food_facts_enriched, 0);
  assert.equal(externalFallbackCalled, false, 'Modo retailOnly nunca deve consultar Bluesoft nem OFF');

  const restored = store.catalog.get('7898955617526')!;
  assert.equal(restored.commercial_name, 'Queijo Mussarela Fatiado Président 150g');
  assert.equal(restored.brand, 'Président');
  assert.equal(restored.image_url, 'https://www.paodeacucar.com/img/uploads/1/450/33036450.png');
  assert.equal(restored.enrichment_source, 'store_catalog');
});


