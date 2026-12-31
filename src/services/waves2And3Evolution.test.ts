import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_FIREBASE_DATABASE_ID,
  resolveAllowedCorsOrigins,
  resolvePipelineInternalToken,
  validateOperationalEnvConfig,
} from '../config/env.ts';
import {
  buildStoreSkuIndexDocId,
  getActiveNetworks,
  getNetworksByPlatform,
  getRetailNetworkMetadata,
  RETAIL_NETWORK_REGISTRY,
} from '../config/retailNetworks.ts';
import {
  DEFAULT_BASAL_DAY_ZERO_PHASE_CONFIG,
  assignBasalDayZeroPhases,
  computeStableDayZeroHash,
  planBasalV6MetricsForUser,
  parseHouseholdBasalProfile,
} from './householdBasalProfileService.ts';
import {
  generateCanonicalBasalV6ForProfile,
  type ActiveTaxonomyBasalNode,
} from './unifiedBasalV6GeneratorService.ts';
import {
  CONCEPTUAL_INTEREST_RULES,
  InMemoryDiscoveryGraphStore,
  getInterestRecommendationsForStore,
  invalidateDiscoveryGraphCaches,
  type DiscoveryTaxonomyNode,
  type StoreSkuIndexRawRecord,
} from './discoveryGraphService.ts';
import {
  InMemoryAmazonRecomendaStore,
  computeAmazonRecomendaEtag,
  getCachedEnrichedAmazonRecomendaDeck,
  invalidateAmazonRecomendaCache,
  syncAmazonRecomendaDeck,
  type StoreSkuEnrichmentCandidate,
} from './amazonRecomendaService.ts';
import { createPublicUnauthenticatedAmazonRecomendaRouter } from '../functions/amazonRecomendaRoutes.ts';
import {
  extractGpaThreeTierPrices,
  getActiveStoreSkuIndexNetworks,
  resolveStoreNetworkPlatform,
  STALE_STOCK_HYGIENE_INTERVAL_HOURS,
  STALE_STOCK_TTL_HOURS,
} from './storeEanIndexService.ts';
import { isTrustedCategoryPathForNetwork } from './storeSkuTaxonomyBackfillService.ts';
import {
  extractStructuredListItemSlots,
  parseTextList,
  parseTextListDeterministic,
} from './parseTextListService.ts';
import { normalizeCatalogCurationStatusFields } from './catalogStructuralSanitizationService.ts';
import { LEGACY_EMPTY_ROOT_COLLECTIONS } from '../functions/adminCollections.ts';
import {
  computeUsageBatchExpiresAtIso,
  isUsageBatchExpired,
  USAGE_BATCH_TTL_DAYS,
} from './usageTelemetryService.ts';
import {
  computePipelineRunExpiresAtIso,
  InMemoryPipelineOrchestratorStore,
  isPipelineRunExpired,
  PIPELINE_RUN_TTL_DAYS,
  RESETTABLE_CATALOG_AND_SIMULATION_COLLECTIONS,
} from './masterPipelineOrchestrator.ts';

// =============================================================================
// 1. BASAL DIA ZERO & TEMPLATES DINÂMICOS DA TAXONOMIA (B.2-01 / B.2-02)
// =============================================================================

test('Basal Day Zero: steady-state phase partitions eligible items deterministically and prioritizes short cycles <= 14d', () => {
  const uid = 'uid_day_zero_steady_state_01';
  const items = Array.from({ length: 20 }, (_, idx) => ({
    docId: `basal__cat_${idx}__item_${idx}`,
    product_type_key: `cat_${idx}__item_${idx}`,
    baseCycleDays: idx < 6 ? 7 + idx : 20 + idx,
  }));

  const run1 = assignBasalDayZeroPhases({ uid, items, houseTripHorizonDays: 7 });
  const run2 = assignBasalDayZeroPhases({ uid, items, houseTripHorizonDays: 7 });

  assert.equal(run1.size, 20);
  for (const [k, v] of run1.entries()) {
    assert.deepEqual(v, run2.get(k), 'Day Zero phase assignment must be 100% deterministic');
  }

  let buyNow = 0;
  let buySoon = 0;
  let notNeeded = 0;
  let shortCycleInTop = 0;
  for (const item of items) {
    const entry = run1.get(item.docId)!;
    if (entry.bucket === 'buy_now') {
      buyNow += 1;
      if (item.baseCycleDays <= 14) shortCycleInTop += 1;
    } else if (entry.bucket === 'buy_soon') {
      buySoon += 1;
    } else {
      notNeeded += 1;
    }
  }

  assert.ok(buyNow >= 3 && buyNow <= 6, `Expected ~22% buy_now, got ${buyNow}`);
  assert.ok(buySoon >= 4 && buySoon <= 7, `Expected ~28% buy_soon, got ${buySoon}`);
  assert.ok(notNeeded >= 8 && notNeeded <= 12, `Expected ~50% not_needed, got ${notNeeded}`);
  assert.equal(shortCycleInTop, buyNow, 'Short-cycle items (<= 14d) must be prioritized in buy_now');
  assert.equal(
    computeStableDayZeroHash(uid, 'leites__leite_integral'),
    computeStableDayZeroHash(uid, 'leites__leite_integral'),
  );
  assert.equal(DEFAULT_BASAL_DAY_ZERO_PHASE_CONFIG.buy_now_ratio, 0.22);
});

test('Basal Day Zero: planBasalV6MetricsForUser stamps basal_day_zero_phase at day 0 and real NF-e immediately supersedes it', () => {
  const now = new Date('2026-06-15T12:00:00.000Z');
  const rawProfile = {
    adults: 2,
    children: 1,
    has_pets: false,
    completed_at: now.toISOString(),
    basal_cart_items: Array.from({ length: 12 }, (_, idx) => ({
      product_type_key: `despensa__item_${idx}`,
      produto_generico: `Item Basal ${idx}`,
      categoria_macro: 'Mercearia e despensa',
      onde_guardamos_efetivo: 'Despensa',
      estimated_cycle_days: idx < 4 ? 10 : 28,
      unit_quantity_per_cycle: 1,
    })),
  };
  const parsed = parseHouseholdBasalProfile(rawProfile);
  assert.ok(parsed, 'Profile should parse');

  // Dia zero (zero histórico real)
  const dayZeroOutcome = planBasalV6MetricsForUser({
    uid: 'uid_day_zero_nfe_test',
    profile: parsed!,
    realGroupsByKey: new Map(),
    prefByKey: new Map(),
    generateFromPofWhenEmpty: false,
    referenceMs: now.getTime(),
    nowIso: now.toISOString(),
  });

  const dayZeroWrites = dayZeroOutcome.basalMetrics;
  assert.ok(dayZeroWrites.length >= 12, `Expected at least 12 day-zero writes, got ${dayZeroWrites.length}`);
  const statuses = new Set(dayZeroWrites.map((w) => w.payload.mobile_urgency_status));
  assert.ok(statuses.has('buy_now'), 'Day zero must include buy_now items');
  assert.ok(statuses.has('buy_soon'), 'Day zero must include buy_soon items');
  assert.ok(statuses.has('not_needed'), 'Day zero must include not_needed items');
  assert.ok(
    dayZeroWrites.every((w) => w.payload.recurrence_source === 'basal_day_zero_phase'),
    'Day zero items must mark recurrence_source=basal_day_zero_phase',
  );

  // Chegada da 1ª NF-e para despensa__item_0 substitui imediatamente a fase sintética
  const targetKey = String(dayZeroWrites[0]!.product_type_key);
  const withRealNfe = planBasalV6MetricsForUser({
    uid: 'uid_day_zero_nfe_test',
    profile: parsed!,
    realGroupsByKey: new Map([
      [
        targetKey,
        {
          product_type_key: targetKey,
          product_type_label: 'Item Basal 0',
          produto_generico: 'Item Basal 0',
          categoria_macro: 'Mercearia e despensa',
          subcategoria: 'Despensa',
          onde_guardamos_efetivo: 'Despensa/Armário',
          purchaseCount: 1,
          distinctDatesCount: 1,
          lastPurchaseMs: now.getTime(),
          lastPurchaseId: 'nfe_001',
          lastMarket: 'St. Marche',
          lastPrice: 12.5,
          totalQuantity: 1,
        },
      ],
    ]),
    prefByKey: new Map(),
    generateFromPofWhenEmpty: false,
    referenceMs: now.getTime(),
    nowIso: now.toISOString(),
  });

  const itemAfterNfe = withRealNfe.basalMetrics.find(
    (w) => w.product_type_key === targetKey,
  );
  assert.ok(
    !itemAfterNfe || itemAfterNfe.payload.recurrence_source !== 'basal_day_zero_phase',
    'Real NF-e must immediately supersede synthetic Day Zero phase for that product_type_key',
  );
});

test('Basal Taxonomy Dynamic Templates: reads basal_config directly from active product_taxonomy nodes', () => {
  const parsed = parseHouseholdBasalProfile({
    adults: 2,
    children: 0,
    has_pets: false,
    shopping_frequency: 'weekly',
    fitness: 2,
  });
  assert.ok(parsed);

  const activeTaxonomyNodes: ActiveTaxonomyBasalNode[] = [
    {
      product_type_key: 'graos_e_cereais__quinoa_organica',
      produto_generico: 'Quinoa Orgânica',
      product_type_label: 'Quinoa Orgânica',
      categoria_macro: 'Mercearia e despensa',
      subcategoria: 'Grãos e cereais',
      onde_guardamos_efetivo: 'Despensa/Armário',
      default_basal_days: 21,
      active: true,
      basal_config: {
        enabled: true,
        ruler_dimension: 'fitness',
        min_rating: 1,
        default_dose: 2,
        default_unit: 'UN',
      },
    },
  ];

  const result = generateCanonicalBasalV6ForProfile({
    profile: parsed!,
    activeTaxonomyNodes,
  });

  const dynamicNode = result.basal_cart_items.find(
    (item) => item.product_type_key === 'graos_e_cereais__quinoa_organica',
  );
  assert.ok(dynamicNode, 'Active product_taxonomy node with basal_config must be generated directly');
  assert.equal(dynamicNode!.onde_guardamos_efetivo, 'Despensa/Armário');
  assert.equal(dynamicNode!.dose, 2);
  assert.equal(dynamicNode!.unit, 'UN');
  assert.ok(dynamicNode!.estimated_cycle_days > 0);
});

// =============================================================================
// 2. DESCOBERTAS PÓS-MERCADO — INTEGRIDADE DOS 15 INTERESSES & GUARDRAILS (B.3-01 / B.3-02)
// =============================================================================

test('Discovery 15 Interests Integrity: every conceptual interest rule matches active taxonomy nodes and enforces negative_keywords, diversity cap and 15m cache', async () => {
  invalidateDiscoveryGraphCaches();

  const activeNodes: DiscoveryTaxonomyNode[] = [
    { product_type_key: 'vinhos_e_espumantes__vinho_tinto', display_name: 'Vinho Tinto', category: 'Bebidas', subcategoria: 'Vinhos e Espumantes', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'cervejas__cerveja_artesanal_ipa', display_name: 'Cerveja IPA', category: 'Bebidas', subcategoria: 'Cervejas', storage_location: 'Geladeira', functional_family: null },
    { product_type_key: 'cafes_e_chas__cafe_em_graos', display_name: 'Café em Grãos', category: 'Bebidas', subcategoria: 'Cafés e Chás', storage_location: 'Despensa', functional_family: null, negative_keywords: ['sorvete', 'bala'], culinary_form_class: 'in_natura' },
    { product_type_key: 'carnes_bovinas__picanha', display_name: 'Picanha', category: 'Açougue', subcategoria: 'Carnes Bovinas', storage_location: 'Geladeira', functional_family: null },
    { product_type_key: 'queijos__queijo_azul', display_name: 'Queijo Azul', category: 'Frios', subcategoria: 'Queijos', storage_location: 'Geladeira', functional_family: null },
    { product_type_key: 'chocolates_e_doces__chocolate', display_name: 'Chocolate Amargo', category: 'Mercearia', subcategoria: 'Chocolates e Doces', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'bebidas_proteicas__bebida_proteica', display_name: 'Bebida Proteica', category: 'Bebidas', subcategoria: 'Bebidas Proteicas', storage_location: 'Geladeira', functional_family: null },
    { product_type_key: 'bebidas_vegetais__bebida_vegetal', display_name: 'Bebida Vegetal', category: 'Laticínios', subcategoria: 'Bebidas Vegetais', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'refeicoes_prontas_e_salgados__pao_de_queijo', display_name: 'Pão de Queijo Congelado', category: 'Congelados', subcategoria: 'Refeições Prontas', storage_location: 'Freezer', functional_family: null },
    { product_type_key: 'massas__macarrao_grano_duro_integral', display_name: 'Macarrão Grano Duro', category: 'Mercearia', subcategoria: 'Massas', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'padaria__bolo', display_name: 'Bolo Artesanal', category: 'Padaria', subcategoria: 'Padaria', storage_location: 'Despensa', functional_family: null },
    { product_type_key: 'alimentos_pet__racao_caes', display_name: 'Ração para Cães', category: 'Pet Shop', subcategoria: 'Alimentos Pet', storage_location: 'Lavanderia', functional_family: null },
    { product_type_key: 'higiene_pet__tapete_higienico', display_name: 'Tapete Higiênico Pet', category: 'Pet Shop', subcategoria: 'Higiene Pet', storage_location: 'Lavanderia', functional_family: null },
    { product_type_key: 'cuidados_bebe__fralda_descartavel', display_name: 'Fralda Descartável', category: 'Bebê', subcategoria: 'Cuidados Bebê', storage_location: 'Banheiro', functional_family: null },
    { product_type_key: 'cuidados_pessoais__protetor_solar', display_name: 'Protetor Solar', category: 'Higiene', subcategoria: 'Cuidados Pessoais', storage_location: 'Banheiro', functional_family: null },
    { product_type_key: 'lavanderia__amaciante_de_roupas', display_name: 'Amaciante Concentrado', category: 'Limpeza', subcategoria: 'Lavanderia', storage_location: 'Lavanderia', functional_family: null },
    { product_type_key: 'destilados_e_drinks__gin', display_name: 'Gin', category: 'Bebidas', subcategoria: 'Destilados', storage_location: 'Despensa', functional_family: null },
  ];

  // Integridade obrigatória: nenhum dos 15 interesses pode mapear 0 nós ativos
  assert.equal(CONCEPTUAL_INTEREST_RULES.length, 15);
  for (const rule of CONCEPTUAL_INTEREST_RULES) {
    const matched = activeNodes.filter((node) => {
      const ptk = node.product_type_key.toLowerCase();
      if (rule.exclude_keys?.includes(ptk)) return false;
      if (rule.exclude_prefixes?.some((ex) => ptk.startsWith(ex.toLowerCase()))) return false;
      return (
        rule.taxonomy_keys.some((exact) => ptk === exact.toLowerCase()) ||
        rule.taxonomy_prefixes.some((prefix) => ptk.startsWith(prefix.toLowerCase()))
      );
    });
    assert.ok(
      matched.length > 0,
      `Interest "${rule.canonical_id}" mapped 0 active taxonomy nodes! Fix CONCEPTUAL_INTEREST_RULES.`,
    );
  }

  // Validação de negative_keywords, diversidade (máx 2/marca, máx 2/product_type_key) e cache 15 min
  const mockSkus: StoreSkuIndexRawRecord[] = [
    {
      id: 'stmarche__bad1',
      network: 'stmarche',
      store_sku_id: 'bad1',
      product_id: 'p_bad1',
      gtin: null,
      store_product_name: 'Sorvete Sabor Café em Grãos 500ml',
      brand: 'MarcaBad',
      measurement_unit: 'un',
      price: 29.9,
      regular_price: 29.9,
      in_stock: true,
      image_url: 'https://cdn.example.com/bad1.jpg',
      product_url: 'https://www.marche.com.br/p/bad1',
      mapped_product_type_key: 'cafes_e_chas__cafe_em_graos',
      updated_at: '2026-06-15T10:00:00.000Z',
    },
    ...['c1', 'c2', 'c3', 'c4'].map((skuId, i) => ({
      id: `stmarche__${skuId}`,
      network: 'stmarche',
      store_sku_id: skuId,
      product_id: `p_${skuId}`,
      gtin: null,
      store_product_name: `Café Especial em Grãos Gourmet ${250 + i * 50}g`,
      brand: 'Orfeu',
      measurement_unit: 'un',
      price: 38.9 + i,
      regular_price: 38.9 + i,
      in_stock: true,
      image_url: `https://cdn.example.com/${skuId}.jpg`,
      product_url: `https://www.marche.com.br/p/${skuId}`,
      mapped_product_type_key: 'cafes_e_chas__cafe_em_graos',
      updated_at: '2026-06-15T10:00:00.000Z',
    })),
  ];

  const baseStore = new InMemoryDiscoveryGraphStore({
    taxonomyNodes: activeNodes,
    storeSkus: mockSkus,
  });
  let skuReadCount = 0;
  const origListStoreSkus = baseStore.listInStockSkusByTaxonomyKeys!.bind(baseStore);
  baseStore.listInStockSkusByTaxonomyKeys = async (keys, options) => {
    skuReadCount += 1;
    return origListStoreSkus(keys, options);
  };

  const first = await getInterestRecommendationsForStore(
    {
      uid: 'uid_discovery_test',
      store: 'stmarche',
      interests: ['cafes_especiais'],
      limitPerInterest: 10,
      globalLimit: 10,
    },
    { store: baseStore },
  );

  const cafeItems = first.interests[0]?.items ?? [];
  assert.ok(
    !cafeItems.some((item) => item.name.toLowerCase().includes('sorvete')),
    'negative_keywords must exclude contaminated SKUs',
  );
  assert.ok(
    cafeItems.length > 0 && cafeItems.length <= 2,
    `Diversity cap must limit max 2 SKUs per brand/product_type_key, got ${cafeItems.length}`,
  );
  const readsAfterFirst = skuReadCount;

  // Segunda chamada imediata deve acertar o cache de 15 min por (rede_slug, interest_id)
  const second = await getInterestRecommendationsForStore(
    {
      uid: 'uid_discovery_test',
      store: 'stmarche',
      interests: ['cafes_especiais'],
      limitPerInterest: 10,
      globalLimit: 10,
    },
    { store: baseStore },
  );
  assert.equal(second.interests[0]?.items.length, cafeItems.length);
  assert.equal(skuReadCount, readsAfterFirst, '15-min memory cache must prevent redundant store reads');
});

// =============================================================================
// 3. AMAZON RECOMENDA — PERSISTÊNCIA DE IMAGEM VIA store_sku_index, CACHE & ETag 304 (B.5-01)
// =============================================================================

test('Amazon Recomenda: persists recompra_image_url via store_sku_index on sync, invalidates shared cache and returns ETag + 304', async () => {
  const storeSkuCandidates: StoreSkuEnrichmentCandidate[] = [
    {
      gtin: '7898914378015',
      mapped_product_type_key: 'cafes_e_chas__cafe_em_graos',
      store_product_name: 'Café Orfeu Clássico em Grãos 1kg',
      brand: 'Orfeu',
      image_url: 'https://stmarche.vteximg.com.br/arquivos/ids/cafe-orfeu-1kg.jpg',
      in_stock: true,
      updated_at: '2026-06-15T14:00:00.000Z',
    },
  ];

  const baseStore = new InMemoryAmazonRecomendaStore();
  let listCategoriesCalls = 0;
  const origListCategories = baseStore.listCategories.bind(baseStore);
  baseStore.listCategories = async () => {
    listCategoriesCalls += 1;
    return origListCategories();
  };
  baseStore.findStoreSkusByTaxonomyKey = async () => storeSkuCandidates;

  invalidateAmazonRecomendaCache(baseStore);

  const syncRes = await syncAmazonRecomendaDeck(
    {
      schema_version: '1.0',
      associate_tag: 'recompra01-20',
      categories: [
        {
          categoria_id: 'cafes_especiais',
          categoria_nome: 'Cafés Especiais',
          recompra_product_type_key: 'cafes_e_chas__cafe_em_graos',
          options: [
            {
              ordem_baralho: 1,
              asin: 'B08XYZ1234',
              nome_curado: 'Café Orfeu Clássico em Grãos 1kg',
              marca: 'Orfeu',
              tamanho_embalagem: '1kg',
              is_active: true,
              recompra_image_url: '',
            },
          ],
        },
      ],
    },
    { store: baseStore, nowIso: '2026-06-15T15:00:00.000Z' },
  );

  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.enriched_images, 1);
  const savedDoc = await baseStore.getCategoryById('cafes_especiais');
  assert.equal(
    savedDoc?.options[0]?.recompra_image_url,
    'https://stmarche.vteximg.com.br/arquivos/ids/cafe-orfeu-1kg.jpg',
    'recompra_image_url resolved from store_sku_index must be persisted directly on amazon_recomenda_categories',
  );

  // Cache compartilhado e ETag SHA-256
  const deck1 = await getCachedEnrichedAmazonRecomendaDeck({ store: baseStore });
  const readsAfterDeck1 = listCategoriesCalls;
  const deck2 = await getCachedEnrichedAmazonRecomendaDeck({ store: baseStore });
  assert.equal(listCategoriesCalls, readsAfterDeck1, 'Shared cache must avoid extra Firestore reads');
  assert.equal(deck1.etag, deck2.etag);
  assert.equal(deck1.etag, computeAmazonRecomendaEtag(deck1.deck));

  // HTTP ETag + If-None-Match -> 304 em rota pública compartilhada
  const app = express();
  app.use('/api/recomenda/amazon', createPublicUnauthenticatedAmazonRecomendaRouter({ store: baseStore }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const res1 = await fetch(`http://127.0.0.1:${port}/api/recomenda/amazon`);
    assert.equal(res1.status, 200);
    const etag = res1.headers.get('etag');
    assert.ok(etag && etag.startsWith('"') && etag.endsWith('"'), 'ETag header must be present');

    const res2 = await fetch(`http://127.0.0.1:${port}/api/recomenda/amazon`, {
      headers: { 'If-None-Match': etag! },
    });
    assert.equal(res2.status, 304, 'Matching If-None-Match must return HTTP 304 Not Modified');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// =============================================================================
// 4. PRONTIDÃO CARREFOUR, REDES DINÂMICAS, GPA/NDT & ESTOQUE (C.1-01 / C.2-01 / C.3-01)
// =============================================================================

test('Retail Networks Dynamic Dispatch & Regional Key: platform routing, optional VTEX activation, NDT curated paths and GPA 3-tier prices', () => {
  const defaultActive = getActiveNetworks({ envSource: {} });
  assert.equal(defaultActive.length, 4);
  const withObaActive = getActiveNetworks({ envSource: { ENABLE_OBA_HORTIFRUTI: 'true' } });
  assert.equal(withObaActive.length, 5);
  assert.ok(withObaActive.some((n) => n.slug === 'oba'));

  const vtexNets = getNetworksByPlatform('vtex', { includeOptional: true });
  assert.ok(vtexNets.some((n) => n.slug === 'mambo'));
  assert.ok(vtexNets.some((n) => n.slug === 'naturaldaterra'));
  assert.ok(vtexNets.some((n) => n.slug === 'oba'));

  assert.equal(resolveStoreNetworkPlatform('mambo'), 'vtex');
  assert.equal(resolveStoreNetworkPlatform('naturaldaterra'), 'vtex');
  assert.equal(resolveStoreNetworkPlatform('paodeacucar'), 'gpa');
  assert.equal(resolveStoreNetworkPlatform('stmarche'), 'shopify');
  assert.ok(RETAIL_NETWORK_REGISTRY.some((n) => n.slug === 'mambo' && n.platform === 'vtex'));
  assert.equal(getRetailNetworkMetadata('mambo')?.platform, 'vtex');
  assert.ok(getActiveStoreSkuIndexNetworks({}).length >= 4);

  // Chave regional retrocompatível em store_sku_index (prontidão Carrefour / multi-hub)
  assert.equal(buildStoreSkuIndexDocId('stmarche', '12345'), 'stmarche__12345');
  assert.equal(
    buildStoreSkuIndexDocId('carrefour', '98765', 'sp-zona-sul'),
    'carrefour__sp_zona_sul__98765',
  );

  // Curadoria de caminhos confiáveis do Natural da Terra
  assert.equal(
    isTrustedCategoryPathForNetwork('naturaldaterra', 'Hortifruti / Frutas / Frutas Frescas'),
    true,
  );
  assert.equal(
    isTrustedCategoryPathForNetwork('naturaldaterra', 'Ofertas / Destaques da Semana'),
    false,
  );
  assert.equal(isTrustedCategoryPathForNetwork('naturaldaterra', 'Suplementos / Proteínas'), false);

  // GPA 3-tier loyalty prices + alinhamento de TTL de higiene de estoque
  const gpaPrices = extractGpaThreeTierPrices({
    price: 19.9,
    priceFrom: 22.9,
    priceClube: 15.9,
  });
  assert.equal(gpaPrices.price, 19.9);
  assert.equal(gpaPrices.regular_price, 22.9);
  assert.equal(gpaPrices.loyalty_price, 15.9);
  assert.equal(STALE_STOCK_TTL_HOURS, 48);
  assert.equal(STALE_STOCK_HYGIENE_INTERVAL_HOURS, 12);
});

// =============================================================================
// 5. PARSE-TEXT-LIST SLOTS, LEGACY CLEANUP, TTL & CLOUD RUN ENV (E.1-01 / F.1-01)
// =============================================================================

test('POST /api/parse-text-list structured slots: extracts intent_mode, brand_hint, variant_hint, pack_multiplier and unit_measure backwards-compatibly', async () => {
  const taxonomy: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'leites__leite_integral',
      display_name: 'Leite Integral',
      produto_generico: 'Leite Integral',
      product_type_label: 'Leite Integral',
      category: 'Laticínios',
      subcategoria: 'Leites',
      storage_location: 'Despensa',
      functional_family: null,
    },
    {
      product_type_key: 'refrigerantes__refrigerante_cola',
      display_name: 'Refrigerante Cola',
      produto_generico: 'Refrigerante Cola',
      product_type_label: 'Refrigerante Cola',
      category: 'Bebidas',
      subcategoria: 'Refrigerantes',
      storage_location: 'Despensa',
      functional_family: null,
      search_aliases: ['coca cola', 'cola'],
    },
    {
      product_type_key: 'frutas__banana',
      display_name: 'Banana',
      produto_generico: 'Banana',
      product_type_label: 'Banana',
      category: 'Hortifrúti',
      subcategoria: 'Frutas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
  ];

  const deterministicItems = parseTextListDeterministic(
    'Coca-Cola Zero 6x350ml\nLeite Piracanjuba sem lactose 1L\nbanana',
    taxonomy,
  );
  assert.equal(deterministicItems.length, 3);

  const coca = deterministicItems[0]!;
  assert.equal(coca.intent_mode, 'specific_product');
  assert.equal(coca.brand_hint, 'Coca-Cola');
  assert.equal(coca.variant_hint, 'zero');
  assert.equal(coca.pack_multiplier, 6);
  assert.equal(coca.unit_measure, '350ml');

  const leite = deterministicItems[1]!;
  assert.equal(leite.intent_mode, 'specific_product');
  assert.equal(leite.brand_hint, 'Piracanjuba');
  assert.equal(leite.variant_hint, 'sem lactose');
  assert.equal(leite.unit_measure, '1L');

  const banana = deterministicItems[2]!;
  assert.equal(banana.intent_mode, 'generic_gondola');
  assert.equal(banana.brand_hint, null);
  assert.equal(banana.product_type_key, 'frutas__banana');

  // LLM path mantém compatibilidade com payload legado (sem slots) e preenche slots automaticamente
  const llmRes = await parseTextList(
    { rawText: '2x Leite integral Piracanjuba 1L' },
    {
      listTaxonomyNodes: async () => taxonomy,
      modelRunner: async () => ({
        items: [
          {
            rawText: '2x Leite integral Piracanjuba 1L',
            term: 'Leite integral Piracanjuba',
            quantity: 2,
            unit: 'l',
            hint: 'integral',
            product_type_key: 'leites__leite_integral',
          },
        ],
      }),
    },
  );
  assert.equal(llmRes.source, 'llm');
  assert.equal(llmRes.items[0]?.term, 'Leite integral Piracanjuba');
  assert.equal(llmRes.items[0]?.product_type_key, 'leites__leite_integral');
  assert.equal(llmRes.items[0]?.intent_mode, 'specific_product');
  assert.equal(llmRes.items[0]?.brand_hint, 'Piracanjuba');
  assert.equal(llmRes.items[0]?.variant_hint, 'integral');

  const directSlot = extractStructuredListItemSlots({
    rawText: 'Azeite Gallo extra virgem 500ml',
    term: 'Azeite extra virgem',
    hint: null,
    quantity: 0.5,
    unit: 'l',
  });
  assert.equal(directSlot.brand_hint, 'Gallo');
  assert.equal(directSlot.variant_hint, 'extra virgem');
  assert.equal(directSlot.unit_measure, '500ml');
});

test('Legacy collections cleanup, global_products_catalog status normalization, TTL and Cloud Run env alignment', async () => {
  // 16 coleções legadas ocultadas por padrão (14 originais + master_taxonomy + app_roles_permissions)
  assert.equal(LEGACY_EMPTY_ROOT_COLLECTIONS.size, 16);
  assert.ok(LEGACY_EMPTY_ROOT_COLLECTIONS.has('store_ean_index'));
  assert.ok(LEGACY_EMPTY_ROOT_COLLECTIONS.has('recompra_admin_compras'));
  assert.ok(LEGACY_EMPTY_ROOT_COLLECTIONS.has('master_taxonomy'));
  assert.ok(LEGACY_EMPTY_ROOT_COLLECTIONS.has('app_roles_permissions'));
  assert.ok(!RESETTABLE_CATALOG_AND_SIMULATION_COLLECTIONS.includes('audit_shopping_sessions'));
  assert.ok(!RESETTABLE_CATALOG_AND_SIMULATION_COLLECTIONS.includes('recompra_admin_compras'));

  // Normalização de divergência status vs curation_status
  const norm = normalizeCatalogCurationStatusFields(
    { catalog_status: 'ready', curation_status: 'pending', status: 'pending', needs_curation: true },
    'ready',
  );
  assert.equal(norm.changed, true);
  assert.equal(norm.patch.curation_status, 'approved');
  assert.equal(norm.patch.status, 'ready');
  assert.equal(norm.patch.needs_curation, false);

  // TTL de 30d (usage_batches) e 90d (pipeline_runs)
  const nowMs = Date.parse('2026-06-15T12:00:00.000Z');
  assert.equal(USAGE_BATCH_TTL_DAYS, 30);
  assert.equal(PIPELINE_RUN_TTL_DAYS, 90);
  assert.equal(
    isUsageBatchExpired({ created_at: '2026-05-01T00:00:00.000Z' }, nowMs),
    true,
  );
  assert.equal(
    isUsageBatchExpired({ expires_at: computeUsageBatchExpiresAtIso(nowMs, 30) }, nowMs),
    false,
  );
  assert.equal(
    isPipelineRunExpired({ started_at: '2026-03-01T00:00:00.000Z' }, nowMs),
    true,
  );
  assert.equal(
    isPipelineRunExpired({ expires_at: computePipelineRunExpiresAtIso(nowMs, 90) }, nowMs),
    false,
  );

  // savePipelineRun grava automaticamente expires_at (+90d)
  const memPipelineStore = new InMemoryPipelineOrchestratorStore();
  await memPipelineStore.savePipelineRun({
    id: 'run_ttl_test',
    trigger: 'daily_cron',
    mode: 'full',
    target_stage: null,
    status: 'ok',
    started_at: '2026-06-15T07:00:00.000Z',
    finished_at: '2026-06-15T07:05:00.000Z',
    duration_ms: 300_000,
    stages: [],
    summary: {},
  });
  const savedRuns = await memPipelineStore.listRecentPipelineRuns(5);
  assert.ok(savedRuns[0]?.expires_at, 'savePipelineRun must stamp expires_at (+90d)');

  // Cloud Run env alignment & startup validation
  assert.deepEqual(
    resolveAllowedCorsOrigins({
      RECOMPRA_ALLOWED_ORIGINS: 'https://app.recompra.com.br,https://admin.recompra.com.br',
      CORS_ALLOWED_ORIGINS: 'https://legacy.recompra.com.br',
    }),
    ['https://app.recompra.com.br', 'https://admin.recompra.com.br', 'https://legacy.recompra.com.br'],
  );
  assert.equal(
    resolvePipelineInternalToken({ PIPELINE_INTERNAL_TOKEN: 'tok_canonical', CRON_SECRET: 'tok_cron' }),
    'tok_canonical',
  );
  assert.equal(resolvePipelineInternalToken({ CRON_SECRET: 'tok_cron' }), 'tok_cron');

  const invalidDbReport = validateOperationalEnvConfig({
    NODE_ENV: 'production',
    FIREBASE_DATABASE_ID: '(default)',
  });
  assert.equal(invalidDbReport.ok, false);
  assert.ok(invalidDbReport.errors.length > 0);

  const validProdReport = validateOperationalEnvConfig({
    NODE_ENV: 'production',
    FIREBASE_DATABASE_ID: DEFAULT_FIREBASE_DATABASE_ID,
    RECOMPRA_API_TOKEN: 'secret-api-token',
    PIPELINE_INTERNAL_TOKEN: 'secret-pipeline-token',
    RECOMPRA_ALLOWED_ORIGINS: 'https://app.recompra.com.br',
  });
  assert.equal(validProdReport.ok, true);
  assert.equal(validProdReport.warnings.length, 0);
});
