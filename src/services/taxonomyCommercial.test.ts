import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  assertAllowedRetailerEndpointUrl,
  extractInternalPathsFromCatalogAndCache,
  extractRetailerPathFromGpc,
  flattenStoreCategoryPaths,
  getRegisteredStoreCategoryProviders,
  incorporateStoreCategoryPathIntoTree,
  parseGpaCategoryTreePayload,
  parsePublicMenuHtmlCategories,
  parseShopifyCollectionsPayload,
  parseShopifyProductsPayload,
  parseVtexCategoryTreePayload,
  parseVtexIntelligentSearchFacetsPayload,
  parseVtexIntelligentSearchProductSearchPayload,
  ST_MARCHE_OFFICIAL_DEPARTMENTS,
  syncAllStoreCategoryTrees,
  type FetchLike,
  type InternalStorePathsReader,
  type StoreCategoryProvider,
  type StoreCategoryTreeDoc,
  type StoreCategoryTreeStore,
} from './storeCategoryTreeService.ts';
import {
  computePriceBenchmarks,
  summarizeCheckoutAccuracyAudit,
  type PriceBenchmarksDataStore,
} from './priceBenchmarksService.ts';
import { createIntelligenceRouter } from '../functions/intelligenceRoutes.ts';
import {
  buildCommercialEnrichmentResponseSchema,
  buildCommercialEnrichmentSystemInstruction,
  buildMobileCommercialRulesPayload,
  buildTaxonomyCriteriaMarkdown,
  ensureCanonicalNodesCommercialEnrichment,
  getCommercialRulesCacheVersion,
  incorporateMappedStoreCategoryIntoTaxonomyNode,
  isNonLiquidVolumeDisallowedNode,
  loadHydratedTaxonomyCommercialNodes,
  migrateLegacySpecializedTaxonomyCatalog,
  runTaxonomyCommercialEnrichmentBatch,
  runTaxonomyHygieneMigration,
  sanitizeDimensionalProfile,
  sanitizeSearchAliases,
  selectCandidateStorePathsForNode,
  type CanonicalNodeSeed,
  type CommercialEnrichmentAiFn,
  type CommercialEnrichmentRequestedFields,
  type LegacySpecializedMigrationStore,
  type ProductTaxonomyNodeDoc,
  type ProductTaxonomyStore,
} from './taxonomyCommercialEnricher.ts';
import {
  buildCurationSystemInstruction,
  buildExistingProductTypeKeysPromptSection,
  constrainAiCurationSuggestion,
} from '../engines/curationAiSuggester.ts';
import {
  classifyItemToMasterTaxonomy,
  normalizeCanonicalAiClassificationOutput,
  OFFICIAL_SPECIALIZED_TAXONOMY_NODES,
} from '../engines/taxonomy.ts';
import {
  createAdminTaxonomyCommercialRouter,
  createMobileTaxonomyCommercialRouter,
} from '../functions/taxonomyCommercialRoutes.ts';
import {
  normalizeStoreOfferForRead,
  upsertStoreOffers,
  type MarketPriceCacheStore,
  type PersistedStoreOfferDoc,
} from './marketPriceCacheService.ts';
import {
  createAdminMarketPriceCacheRouter,
  createMarketPriceCacheRouter,
} from '../functions/marketPriceCacheRoutes.ts';
import {
  exportRowsToCsv,
  exportRowsToJson,
  exportRowsToXlsxBlob,
} from '../utils/tableExport.ts';
import {
  executeIngestPurchase,
  InMemoryIngestPurchaseStore,
} from '../functions/ingestPurchase.ts';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import {
  syncClosedShoppingSessionsFeedback,
  type ShoppingSessionsFeedbackStore,
} from './shoppingSessionsFeedbackService.ts';
import {
  executeRecalculateUser,
  InMemoryRecalculateUserStore,
} from '../functions/recalculateUser.ts';

async function withServer(
  setup: (app: express.Express) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  setup(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function createInMemoryTreeStore(
  initial: StoreCategoryTreeDoc[] = [],
): StoreCategoryTreeStore & { map: Map<string, StoreCategoryTreeDoc> } {
  const map = new Map(initial.map((doc) => [doc.rede_slug, doc]));
  return {
    map,
    async getTree(redeSlug: string) {
      return map.get(redeSlug) ?? null;
    },
    async listTrees() {
      return Array.from(map.values());
    },
    async saveTree(doc: StoreCategoryTreeDoc) {
      map.set(doc.rede_slug, doc);
    },
  };
}

function createInMemoryTaxonomyStore(params?: {
  nodes?: ProductTaxonomyNodeDoc[];
  catalog?: Array<Record<string, unknown> & { id: string }>;
}): ProductTaxonomyStore & {
  savedMap: Map<string, Record<string, unknown>>;
} {
  const savedMap = new Map<string, Record<string, unknown>>();
  for (const n of params?.nodes ?? []) {
    savedMap.set(n.id, { ...n });
  }
  const catalog = params?.catalog ?? [];

  return {
    savedMap,
    async listTaxonomyNodes() {
      return Array.from(savedMap.entries()).map(([id, data]) => ({
        ...(data as unknown as ProductTaxonomyNodeDoc),
        id,
      }));
    },
    async getTaxonomyNode(docId: string) {
      const found = savedMap.get(docId);
      if (!found) return null;
      return { ...(found as unknown as ProductTaxonomyNodeDoc), id: docId };
    },
    async saveTaxonomyNode(docId: string, data: Record<string, unknown>) {
      const prev = savedMap.get(docId) ?? {};
      savedMap.set(docId, { ...prev, ...data, id: docId });
    },
    async listCatalogSummary() {
      return catalog;
    },
  };
}

test('parseVtexCategoryTreePayload, parseGpaCategoryTreePayload e assertAllowedRetailerEndpointUrl normalizam árvores e bloqueiam hosts não permitidos', () => {
  const vtexNodes = parseVtexCategoryTreePayload([
    {
      id: 1,
      name: 'Hortifrúti',
      children: [
        { id: 10, name: 'Frutas', children: [{ id: 100, name: 'Maçãs e Peras' }] },
        { id: 11, name: 'Verduras' },
      ],
    },
  ]);
  const vtexPaths = flattenStoreCategoryPaths(vtexNodes);
  assert.deepEqual(vtexPaths, [
    'Hortifrúti',
    'Hortifrúti > Frutas',
    'Hortifrúti > Frutas > Maçãs e Peras',
    'Hortifrúti > Verduras',
  ]);

  const gpaNodes = parseGpaCategoryTreePayload({
    content: [
      {
        id: 'dep-1',
        name: 'Frios e Laticínios',
        subCategories: [{ id: 'sub-1', name: 'Queijos' }],
      },
    ],
  });
  assert.deepEqual(flattenStoreCategoryPaths(gpaNodes), [
    'Frios e Laticínios',
    'Frios e Laticínios > Queijos',
  ]);

  // Segurança SSRF: bloqueia HTTP, loopback e hosts fora da allowlist
  assert.throws(() => assertAllowedRetailerEndpointUrl('http://www.mambo.com.br/api'));
  assert.throws(() => assertAllowedRetailerEndpointUrl('https://127.0.0.1/api'));
  assert.throws(() => assertAllowedRetailerEndpointUrl('https://169.254.169.254/latest/meta-data'));
  assert.throws(() => assertAllowedRetailerEndpointUrl('https://evil.example.com/tree'));
  assert.equal(
    assertAllowedRetailerEndpointUrl('https://www.mambo.com.br/api/catalog_system/pub/category/tree/3'),
    'https://www.mambo.com.br/api/catalog_system/pub/category/tree/3',
  );

  // Extração de GPC (Isolado)
  assert.deepEqual(extractRetailerPathFromGpc('Mambo > Hortifrúti > Frutas Frescas'), {
    redeSlug: 'mambo',
    cleanPath: 'Hortifrúti > Frutas Frescas',
  });
  assert.deepEqual(extractRetailerPathFromGpc('Pão de Açúcar > Bebidas > Águas'), {
    redeSlug: 'paodeacucar',
    cleanPath: 'Bebidas > Águas',
  });
});

test('syncAllStoreCategoryTrees sincroniza com resiliência e preserva cache anterior em caso de timeout/bloqueio', async () => {
  const cachedPda: StoreCategoryTreeDoc = {
    id: 'paodeacucar',
    rede_slug: 'paodeacucar',
    rede_nome: 'Pão de Açúcar',
    platform: 'gpa_api',
    source_url: 'https://api.vendas.gpa.digital/pa/v4/products/categories/ecom?storeId=461&isPrivate=false',
    status: 'ok',
    total_paths: 2,
    total_departments: 1,
    paths: ['Bebidas', 'Bebidas > Águas'],
    tree: [{ id: '1', name: 'Bebidas', slug: 'bebidas', path: 'Bebidas', level: 1 }],
    error_message: null,
    last_sync_attempt_at: '2026-01-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };

  const treeStore = createInMemoryTreeStore([cachedPda]);

  const mockFetch: FetchLike = async (input) => {
    const url = String(input);
    if (url.includes('mambo.com.br')) {
      const payload = JSON.stringify([
        { id: 1, name: 'Hortifrúti', children: [{ id: 2, name: 'Frutas' }] },
      ]);
      return {
        ok: true,
        status: 200,
        json: async () => JSON.parse(payload),
        text: async () => payload,
      };
    }
    // Simula bloqueio HTTP 403 nas demais redes
    return {
      ok: false,
      status: 403,
      json: async () => ({}),
      text: async () => 'Forbidden',
    };
  };

  const result = await syncAllStoreCategoryTrees({
    store: treeStore,
    fetchFn: mockFetch,
    timeoutMs: 2000,
    delayBetweenNetworksMs: 0,
    delayBetweenEndpointsMs: 0,
  });

  assert.equal(result.total_networks, 4);
  assert.equal(result.succeeded, 2); // Mambo (server_api) + St. Marche (official_fallback dos 19 departamentos)
  assert.equal(result.cached_fallback, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.browser_fallback_needed, 2);

  const mamboSaved = await treeStore.getTree('mambo');
  assert.equal(mamboSaved?.status, 'ok');
  assert.equal(mamboSaved?.sync_source, 'server_api');
  assert.equal(mamboSaved?.total_paths, 2);

  // St. Marche usa fallback seguro dos 19 departamentos oficiais e marca Sincronizado
  const stmarcheSaved = await treeStore.getTree('stmarche');
  assert.equal(stmarcheSaved?.status, 'ok');
  assert.equal(stmarcheSaved?.sync_source, 'official_fallback');
  assert.equal(stmarcheSaved?.total_departments, 19);

  // Cache anterior do Pão de Açúcar foi preservado apesar do HTTP 403
  const pdaSaved = await treeStore.getTree('paodeacucar');
  assert.equal(pdaSaved?.status, 'partial_cached');
  assert.deepEqual(pdaSaved?.paths, ['Bebidas', 'Bebidas > Águas']);
});

test('Parsers avançados (Intelligent Search facets + HTML __NEXT_DATA__), fallback de endpoints VTEX/GPA, headers de navegador e consolidação interna', async () => {
  // 1. Verifica novos endpoints oficiais e allowlist SSRF
  const providers = getRegisteredStoreCategoryProviders();
  const bySlug = new Map(providers.map((p) => [p.slug, p]));
  assert.ok(
    bySlug
      .get('mambo')
      ?.endpoints.includes('https://mambo.vtexcommercestable.com.br/api/catalog_system/pub/category/tree/3'),
  );
  assert.ok(
    bySlug
      .get('naturaldaterra')
      ?.endpoints.includes(
        'https://naturaldaterra.vtexcommercestable.com.br/api/catalog_system/pub/category/tree/3',
      ),
  );
  assert.equal(bySlug.get('stmarche')?.platform, 'shopify');
  assert.ok(
    bySlug
      .get('stmarche')
      ?.endpoints.includes('https://marche.com.br/collections.json?limit=250'),
  );
  assert.ok(
    bySlug
      .get('stmarche')
      ?.endpoints.includes('https://marche.com.br/products.json?limit=250'),
  );
  assert.ok(
    bySlug
      .get('paodeacucar')
      ?.endpoints.includes('https://api.vendas.gpa.digital/pa/v4/products/categories'),
  );
  assert.equal(
    assertAllowedRetailerEndpointUrl('https://marche.com.br/collections.json?limit=250'),
    'https://marche.com.br/collections.json?limit=250',
  );

  // 2. Parser de facetas da Intelligent Search (St. Marche)
  const facetsTree = parseVtexIntelligentSearchFacetsPayload({
    facets: [
      {
        key: 'category-1',
        name: 'Departamento',
        values: [
          {
            name: 'Padaria',
            children: [{ name: 'Pães Artesanais' }],
          },
        ],
      },
      {
        key: 'brand',
        name: 'Marca',
        values: [{ name: 'Marca Ignorada' }],
      },
    ],
  });
  assert.deepEqual(flattenStoreCategoryPaths(facetsTree), [
    'Padaria',
    'Padaria > Pães Artesanais',
  ]);

  // 3. Parser de menu público HTML (__NEXT_DATA__ do Pão de Açúcar)
  const htmlTree = parsePublicMenuHtmlCategories(`
    <html><body>
      <script id="__NEXT_DATA__" type="application/json">
        {"props":{"pageProps":{"menuCategories":[{"id":"1","name":"Bebidas","subCategories":[{"id":"2","name":"Vinhos"}]}]}}}
      </script>
    </body></html>
  `);
  assert.deepEqual(flattenStoreCategoryPaths(htmlTree), ['Bebidas', 'Bebidas > Vinhos']);

  // 4. Consolidação de caminhos históricos internos (global_products_catalog + market_price_cache)
  const internalExtracted = extractInternalPathsFromCatalogAndCache({
    catalogDocs: [
      { id: '1', gpc: 'Mambo > Mercearia > Massas' },
      { id: '2', gpc: 'Hortifrúti > Orgânicos', source: 'Natural da Terra' },
    ],
    cacheDocs: [
      {
        id: 'stmarche_123',
        market: 'St. Marche',
        category_breadcrumb: 'St. Marche > Açougue > Bovinos',
      },
      {
        id: 'pda_999',
        rede: 'Pão de Açúcar',
        department: 'Limpeza',
        subcategory: 'Lavanderia',
      },
    ],
  });
  assert.ok(internalExtracted.mambo?.includes('Mercearia > Massas'));
  assert.ok(internalExtracted.naturaldaterra?.includes('Hortifrúti > Orgânicos'));
  assert.ok(internalExtracted.stmarche?.includes('Açougue > Bovinos'));
  assert.ok(internalExtracted.paodeacucar?.includes('Limpeza > Lavanderia'));

  // 5. Execução sequencial com fallback para vtexcommercestable, headers reais e histórico interno sob 429
  const treeStore = createInMemoryTreeStore();
  const seenHeaders: Array<{ url: string; ua: string; acceptLang: string; referer: string }> = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const mockFetch: FetchLike = async (input, init) => {
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seenHeaders.push({
      url,
      ua: headers['User-Agent'] ?? '',
      acceptLang: headers['Accept-Language'] ?? '',
      referer: headers.Referer ?? '',
    });

    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1;

    // Mambo primário retorna 429, fallback vtexcommercestable funciona
    if (url.startsWith('https://mambo.vtexcommercestable.com.br/')) {
      const body = JSON.stringify([{ id: 1, name: 'Hortifrúti', children: [{ id: 2, name: 'Frutas' }] }]);
      return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
    }
    // St. Marche cai no fallback Intelligent Search facets
    if (url.includes('intelligent-search/facets')) {
      const body = JSON.stringify({
        facets: [{ key: 'category-1', name: 'Categorias', values: [{ name: 'Padaria' }] }],
      });
      return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
    }
    // Demais rotas retornam 429 (bloqueio de datacenter)
    return { ok: false, status: 429, json: async () => ({}), text: async () => 'Too Many Requests' };
  };

  const internalPathsReader: InternalStorePathsReader = {
    async readInternalPathsByNetwork() {
      return internalExtracted;
    },
  };

  const syncRes = await syncAllStoreCategoryTrees({
    store: treeStore,
    internalPathsReader,
    fetchFn: mockFetch,
    timeoutMs: 2000,
    delayBetweenNetworksMs: 0,
    delayBetweenEndpointsMs: 0,
  });

  // Garante execução 100% sequencial (sem burst paralelo) e headers de navegador Chrome
  assert.equal(maxConcurrent, 1);
  assert.ok(seenHeaders.length > 0);
  assert.ok(seenHeaders[0]!.ua.includes('Chrome/'));
  assert.ok(seenHeaders[0]!.acceptLang.includes('pt-BR'));
  assert.ok(seenHeaders[0]!.referer.startsWith('https://'));

  // Mambo sincronizou pelo fallback vtexcommercestable + mesclou histórico interno
  const mamboDoc = await treeStore.getTree('mambo');
  assert.equal(mamboDoc?.status, 'ok');
  assert.ok(mamboDoc?.paths.includes('Hortifrúti > Frutas'));
  assert.ok(mamboDoc?.paths.includes('Mercearia > Massas'));

  // St. Marche sincronizou via Intelligent Search facets + mesclou histórico interno
  const stmarcheDoc = await treeStore.getTree('stmarche');
  assert.equal(stmarcheDoc?.status, 'ok');
  assert.ok(stmarcheDoc?.paths.includes('Padaria'));
  assert.ok(stmarcheDoc?.paths.includes('Açougue > Bovinos'));

  // Natural da Terra e Pão de Açúcar sofreram 429 mas NÃO zeraram (consolidaram histórico interno + sinalizaram fallback de navegador)
  const pdaRes = syncRes.results.find((r) => r.rede_slug === 'paodeacucar');
  assert.equal(pdaRes?.status, 'partial_cached');
  assert.equal(pdaRes?.sync_source, 'internal_history');
  assert.equal(pdaRes?.needs_browser_fallback, true);
  assert.ok((pdaRes?.total_paths ?? 0) >= 2);
  assert.ok(pdaRes?.browser_fallback_endpoints.includes('https://api.vendas.gpa.digital/pa/v4/products/categories'));
});

test('runTaxonomyCommercialEnrichmentBatch é idempotente, preserva campos editados manualmente e gera mapa comercial para o Mobile', async () => {
  const treeStore = createInMemoryTreeStore([
    {
      id: 'mambo',
      rede_slug: 'mambo',
      rede_nome: 'Mambo',
      platform: 'vtex',
      source_url: 'https://www.mambo.com.br/api/catalog_system/pub/category/tree/3',
      status: 'ok',
      total_paths: 2,
      total_departments: 1,
      paths: ['Limpeza', 'Limpeza > Lava Roupas'],
      tree: [{ id: '1', name: 'Limpeza', slug: 'limpeza', path: 'Limpeza', level: 1 }],
      error_message: null,
      last_sync_attempt_at: '2026-02-01T10:00:00.000Z',
      created_at: '2026-02-01T10:00:00.000Z',
      updated_at: '2026-02-01T10:00:00.000Z',
    },
  ]);

  const taxonomyStore = createInMemoryTaxonomyStore({
    nodes: [
      {
        id: 'frutas__maca',
        product_type_key: 'frutas__maca',
        produto_generico: 'Maçã',
        product_type_label: 'Maçã',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
        mapped_store_categories: {
          mambo: ['Hortifrúti > Frutas'],
          paodeacucar: [],
          stmarche: [],
          naturaldaterra: [],
        },
        search_aliases: ['maca gala', 'maca fuji'],
        dimensional_profile: {
          price_basis: 'PER_WEIGHT',
          unit: 'kg',
          typical_unit_weight_kg: 0.16,
        },
        manual_commercial_override: true,
        manual_commercial_fields: {
          mapped_store_categories: true,
          search_aliases: true,
          dimensional_profile: true,
        },
      },
    ],
    catalog: [
      {
        id: '7891150012345',
        product_type_key: 'roupas__sabao_liquido',
        produto_generico: 'Sabão Líquido',
        categoria_macro: 'Limpeza e lavanderia',
        subcategoria: 'Roupas',
        onde_guardamos_efetivo: 'Área de serviço',
        gpc: 'Pão de Açúcar > Limpeza > Cuidados com a Roupa',
      },
    ],
  });

  let aiCalls = 0;
  const mockAi: CommercialEnrichmentAiFn = async ({ node, candidatePathsByNetwork }) => {
    aiCalls += 1;
    assert.equal(node.product_type_key, 'roupas__sabao_liquido');
    assert.ok(candidatePathsByNetwork.mambo?.includes('Limpeza > Lava Roupas'));
    assert.ok(candidatePathsByNetwork.paodeacucar?.includes('Limpeza > Cuidados com a Roupa'));

    return {
      mapped_store_categories: {
        mambo: ['Limpeza > Lava Roupas'],
        paodeacucar: ['Limpeza > Cuidados com a Roupa'],
        stmarche: [],
        naturaldaterra: [],
      },
      search_aliases: ['lava roupas liquido', 'detergente para roupas'],
      dimensional_profile: {
        price_basis: 'PER_VOLUME',
        unit: 'L',
      },
    };
  };

  // 1ª execução: enriquece apenas o nó pendente; ignora nó com proteção manual
  const run1 = await runTaxonomyCommercialEnrichmentBatch(
    { limit: 10, offset: 0, onlyMissing: true },
    { taxonomyStore, treeStore, aiEnrichFn: mockAi },
  );
  assert.equal(aiCalls, 1);
  assert.equal(run1.stats.enriched, 1);
  assert.equal(run1.stats.failed, 0);
  assert.equal(run1.done, true);

  const enrichedNode = await taxonomyStore.getTaxonomyNode('roupas__sabao_liquido');
  assert.deepEqual(enrichedNode?.mapped_store_categories?.mambo, ['Limpeza > Lava Roupas']);
  assert.deepEqual(enrichedNode?.search_aliases, ['lava roupas liquido', 'detergente para roupas']);
  assert.deepEqual(enrichedNode?.dimensional_profile, {
    price_basis: 'PER_VOLUME',
    unit: 'L',
    base_unit: 'l',
  });

  // 2ª execução (idempotência): nenhum nó pendente -> 0 chamadas de IA
  const run2 = await runTaxonomyCommercialEnrichmentBatch(
    { limit: 10, offset: 0, onlyMissing: true },
    { taxonomyStore, treeStore, aiEnrichFn: mockAi },
  );
  assert.equal(aiCalls, 1);
  assert.equal(run2.totalTarget, 0);
  assert.equal(run2.done, true);

  // Nó manual permanece intacto mesmo com onlyMissing: false
  const run3 = await runTaxonomyCommercialEnrichmentBatch(
    { limit: 10, offset: 0, onlyMissing: false, targetIds: ['frutas__maca'] },
    { taxonomyStore, treeStore, aiEnrichFn: mockAi },
  );
  assert.equal(run3.stats.preservedManual, 1);
  assert.equal(aiCalls, 1);

  // Payload Mobile contém taxonomia enriquecida e índice reverso por rede
  const hydrated = await loadHydratedTaxonomyCommercialNodes({ taxonomyStore });
  const candidates = selectCandidateStorePathsForNode(
    hydrated[0]!,
    treeStore.map,
    ['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra'],
  );
  assert.ok(Array.isArray(candidates.mambo));

  const mobilePayload = buildMobileCommercialRulesPayload({
    nodes: hydrated,
    storeTrees: await treeStore.listTrees(),
  });
  assert.equal(mobilePayload.ok, true);
  assert.equal(mobilePayload.total_nodes, 2);
  assert.deepEqual(mobilePayload.department_map_by_network.mambo?.['Limpeza > Lava Roupas'], [
    'roupas__sabao_liquido',
  ]);
  assert.deepEqual(mobilePayload.department_map_by_network.mambo?.['Hortifrúti > Frutas'], [
    'frutas__maca',
  ]);
});

test('Rotas HTTP administrativas exigem Bearer + super_admin e GET /api/taxonomy/commercial-rules exige autenticação para Mobile', async () => {
  const treeStore = createInMemoryTreeStore();
  const taxonomyStore = createInMemoryTaxonomyStore({
    nodes: [
      {
        id: 'leites__leite_integral',
        product_type_key: 'leites__leite_integral',
        produto_generico: 'Leite Integral',
        product_type_label: 'Leite Integral',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        onde_guardamos_efetivo: 'Geladeira',
        mapped_store_categories: {
          mambo: ['Laticínios > Leites'],
          paodeacucar: [],
          stmarche: [],
          naturaldaterra: [],
        },
        search_aliases: ['leite uht integral'],
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
      },
    ],
  });

  const mockProviders: StoreCategoryProvider[] = [
    {
      slug: 'mambo',
      name: 'Mambo',
      platform: 'vtex',
      endpoints: ['https://www.mambo.com.br/api/catalog_system/pub/category/tree/3'],
      gpcMatchers: ['mambo'],
      parsePayload: parseVtexCategoryTreePayload,
    },
  ];

  const deps = {
    taxonomyStore,
    treeStore,
    providers: mockProviders,
    apiToken: 'recompra-secret-token',
    listAdminUsers: async () => [
      { email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true },
      { email: 'viewer@recompra.app', role: 'viewer', active: true },
    ],
    verifyFirebaseIdToken: async (token: string) =>
      token === 'valid-firebase-mobile-jwt' ? { uid: 'mobile_user_1', email: 'u@app.com' } : null,
  };

  await withServer(
    (app) => {
      app.use('/api/admin', createAdminTaxonomyCommercialRouter(deps));
      app.use('/api/taxonomy', createMobileTaxonomyCommercialRouter(deps));
    },
    async (baseUrl) => {
      // Admin sem token -> 401
      const noAuth = await fetch(`${baseUrl}/api/admin/taxonomy/commercial-state`);
      assert.equal(noAuth.status, 401);

      // Admin com viewer -> 403
      const viewerDenied = await fetch(`${baseUrl}/api/admin/taxonomy/commercial-state`, {
        headers: {
          Authorization: 'Bearer recompra-secret-token',
          'x-admin-email': 'viewer@recompra.app',
        },
      });
      assert.equal(viewerDenied.status, 403);

      // Admin com super_admin -> 200
      const superAdminOk = await fetch(`${baseUrl}/api/admin/taxonomy/commercial-state`, {
        headers: {
          Authorization: 'Bearer recompra-secret-token',
          'x-admin-email': 'LuisCapuano@gmail.com',
        },
      });
      assert.equal(superAdminOk.status, 200);

      // Edição manual via PUT marca manual_commercial_override
      const putRes = await fetch(
        `${baseUrl}/api/admin/taxonomy/nodes/leites__leite_integral`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer recompra-secret-token',
            'x-admin-email': 'LuisCapuano@gmail.com',
          },
          body: JSON.stringify({
            search_aliases: ['leite uht', 'leite caixinha'],
            dimensional_profile: {
              price_basis: 'PER_VOLUME',
              unit: 'L',
              typical_unit_weight_kg: 1.03,
            },
          }),
        },
      );
      assert.equal(putRes.status, 200);
      const saved = await taxonomyStore.getTaxonomyNode('leites__leite_integral');
      assert.equal(saved?.manual_commercial_override, true);
      assert.deepEqual(saved?.search_aliases, ['leite uht', 'leite caixinha']);

      // Mobile sem Authorization -> 401
      const mobileUnauth = await fetch(`${baseUrl}/api/taxonomy/commercial-rules`);
      assert.equal(mobileUnauth.status, 401);

      // Mobile com Firebase ID Token válido -> 200
      const mobileFirebaseOk = await fetch(`${baseUrl}/api/taxonomy/commercial-rules`, {
        headers: { Authorization: 'Bearer valid-firebase-mobile-jwt' },
      });
      assert.equal(mobileFirebaseOk.status, 200);
      const mobileBody = (await mobileFirebaseOk.json()) as {
        ok: boolean;
        taxonomy: Array<Record<string, unknown>>;
        department_map_by_network: Record<string, Record<string, string[]>>;
      };
      assert.equal(mobileBody.ok, true);
      assert.equal(mobileBody.taxonomy.length, 1);
      assert.deepEqual(mobileBody.department_map_by_network.mambo?.['Laticínios > Leites'], [
        'leites__leite_integral',
      ]);

      // POST /api/admin/store-trees/import exige Bearer + super_admin e valida host/payload
      const importNoAuth = await fetch(`${baseUrl}/api/admin/store-trees/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rede_slug: 'mambo', paths: ['Bebidas > Águas'] }),
      });
      assert.equal(importNoAuth.status, 401);

      const importViewerDenied = await fetch(`${baseUrl}/api/admin/store-trees/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer recompra-secret-token',
          'x-admin-email': 'viewer@recompra.app',
        },
        body: JSON.stringify({ rede_slug: 'mambo', paths: ['Bebidas > Águas'] }),
      });
      assert.equal(importViewerDenied.status, 403);

      const importBadHost = await fetch(`${baseUrl}/api/admin/store-trees/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer recompra-secret-token',
          'x-admin-email': 'LuisCapuano@gmail.com',
        },
        body: JSON.stringify({
          rede_slug: 'mambo',
          source_url: 'https://evil.example.com/tree',
          paths: ['Bebidas > Águas'],
        }),
      });
      assert.equal(importBadHost.status, 400);

      const importOk = await fetch(`${baseUrl}/api/admin/store-trees/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer recompra-secret-token',
          'x-admin-email': 'LuisCapuano@gmail.com',
        },
        body: JSON.stringify({
          rede_slug: 'mambo',
          source_url: 'https://mambo.vtexcommercestable.com.br/api/catalog_system/pub/category/tree/3',
          paths: ['Hortifrúti > Frutas', 'Bebidas > Águas'],
        }),
      });
      assert.equal(importOk.status, 200);
      const importBody = (await importOk.json()) as {
        ok: boolean;
        result: { status: string; sync_source: string; total_paths: number };
      };
      assert.equal(importBody.ok, true);
      assert.equal(importBody.result.status, 'ok');
      assert.equal(importBody.result.sync_source, 'browser_import');
      assert.equal(importBody.result.total_paths, 4);

      const importedDoc = await treeStore.getTree('mambo');
      assert.equal(importedDoc?.sync_source, 'browser_import');
      assert.ok(importedDoc?.paths.includes('Bebidas > Águas'));
    },
  );
});

function createInMemoryMarketCacheStore(
  initial: Array<Record<string, unknown> & { id: string }> = [],
): MarketPriceCacheStore & { map: Map<string, Record<string, unknown>> } {
  const map = new Map<string, Record<string, unknown>>(
    initial.map((doc) => [doc.id, { ...doc }]),
  );
  return {
    map,
    async getOffer(docId: string) {
      return map.get(docId) ?? null;
    },
    async listOffers(limit = 500) {
      return Array.from(map.entries())
        .slice(0, limit)
        .map(([id, data]) => ({ ...data, id }));
    },
    async saveOffer(docId: string, doc: PersistedStoreOfferDoc) {
      map.set(docId, { ...(doc as unknown as Record<string, unknown>), id: docId });
    },
  };
}

test('Mapeamento departamental desacoplado processa nós já enriquecidos preservando 100% de search_aliases e dimensional_profile, e pagina sem pular nós', async () => {
  const treeStore = createInMemoryTreeStore([
    {
      id: 'mambo',
      rede_slug: 'mambo',
      rede_nome: 'Mambo',
      platform: 'vtex',
      source_url: 'https://www.mambo.com.br/api/catalog_system/pub/category/tree/3',
      status: 'ok',
      total_paths: 4,
      total_departments: 2,
      paths: [
        'Limpeza',
        'Limpeza > Lava Roupas',
        'Bebidas',
        'Bebidas > Águas',
      ],
      tree: [{ id: '1', name: 'Limpeza', slug: 'limpeza', path: 'Limpeza', level: 1 }],
      error_message: null,
      last_sync_attempt_at: '2026-05-01T10:00:00.000Z',
      created_at: '2026-05-01T10:00:00.000Z',
      updated_at: '2026-05-01T10:00:00.000Z',
    },
  ]);

  // 5 nós que JÁ tinham search_aliases e dimensional_profile preenchidos (ex.: rodada anterior antes do sync das árvores)
  const preEnrichedNodes: ProductTaxonomyNodeDoc[] = [
    {
      id: 'roupas__sabao_po',
      product_type_key: 'roupas__sabao_po',
      produto_generico: 'Sabão em Pó',
      product_type_label: 'Sabão em Pó',
      categoria_macro: 'Limpeza e lavanderia',
      subcategoria: 'Roupas',
      onde_guardamos_efetivo: 'Área de serviço',
      mapped_store_categories: { mambo: [], paodeacucar: [], stmarche: [], naturaldaterra: [] },
      search_aliases: ['sabao em po omo', 'lava roupas po'],
      dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 1.6 },
      commercial_enriched_at: '2026-04-01T00:00:00.000Z',
    },
    {
      id: 'bebidas__agua_sem_gas',
      product_type_key: 'bebidas__agua_sem_gas',
      produto_generico: 'Água Mineral Sem Gás',
      product_type_label: 'Água Mineral Sem Gás',
      categoria_macro: 'Bebidas',
      subcategoria: 'Águas',
      onde_guardamos_efetivo: 'Despensa',
      mapped_store_categories: { mambo: [], paodeacucar: [], stmarche: [], naturaldaterra: [] },
      search_aliases: ['agua mineral'],
      dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
      commercial_enriched_at: '2026-04-01T00:00:00.000Z',
    },
    {
      id: 'bebidas__agua_com_gas',
      product_type_key: 'bebidas__agua_com_gas',
      produto_generico: 'Água Mineral Com Gás',
      product_type_label: 'Água Mineral Com Gás',
      categoria_macro: 'Bebidas',
      subcategoria: 'Águas',
      onde_guardamos_efetivo: 'Geladeira',
      mapped_store_categories: { mambo: [], paodeacucar: [], stmarche: [], naturaldaterra: [] },
      search_aliases: ['agua com gas'],
      dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
      commercial_enriched_at: '2026-04-01T00:00:00.000Z',
    },
  ];

  const taxonomyStore = createInMemoryTaxonomyStore({ nodes: preEnrichedNodes });
  const observedRequests: Array<{
    key: string;
    requestedFields?: CommercialEnrichmentRequestedFields;
  }> = [];

  const mockAi: CommercialEnrichmentAiFn = async ({ node, requestedFields }) => {
    observedRequests.push({ key: node.product_type_key, requestedFields });
    return {
      mapped_store_categories: {
        mambo: node.product_type_key.startsWith('roupas__')
          ? ['Limpeza > Lava Roupas']
          : ['Bebidas > Águas'],
        paodeacucar: [],
        stmarche: [],
        naturaldaterra: [],
      },
      // Mesmo se o mock retornasse algo aqui, não deve sobrescrever o que já existia
      search_aliases: ['NAO_DEVE_SOBRESCREVER'],
      dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
    };
  };

  // Executa em 2 lotes de tamanho 2 para validar que a paginação com onlyMissing:true não pula nenhum nó
  let offset = 0;
  let totalMappedDepartments = 0;
  let guard = 0;
  while (guard < 5) {
    guard += 1;
    const res = await runTaxonomyCommercialEnrichmentBatch(
      { limit: 2, offset, onlyMissing: true },
      { taxonomyStore, treeStore, aiEnrichFn: mockAi },
    );
    totalMappedDepartments += res.stats.mappedDepartments;
    if (res.done || res.nextOffset === null) break;
    offset = res.nextOffset;
  }

  // Todos os 3 nós pré-enriquecidos foram processados sem pular nenhum
  assert.equal(observedRequests.length, 3);
  assert.equal(totalMappedDepartments, 3);

  // IA só pediu `mapDepartments: true` (sem gastar tokens com aliases/dimensional já existentes)
  for (const req of observedRequests) {
    assert.deepEqual(req.requestedFields, {
      mapDepartments: true,
      generateAliases: false,
      generateDimensional: false,
    });
  }

  // 100% de search_aliases e dimensional_profile preservados + mapped_store_categories atualizado
  const sabaoSaved = await taxonomyStore.getTaxonomyNode('roupas__sabao_po');
  assert.deepEqual(sabaoSaved?.search_aliases, ['sabao em po omo', 'lava roupas po']);
  assert.deepEqual(sabaoSaved?.dimensional_profile, {
    price_basis: 'PER_WEIGHT',
    unit: 'kg',
    typical_unit_weight_kg: 1.6,
  });
  assert.deepEqual(sabaoSaved?.mapped_store_categories?.mambo, ['Limpeza > Lava Roupas']);
  assert.ok(sabaoSaved?.mapped_tree_versions?.mambo);

  // 2ª rodada com as mesmas árvores: idempotente (0 chamadas de IA)
  const repeat = await runTaxonomyCommercialEnrichmentBatch(
    { limit: 10, offset: 0, onlyMissing: true },
    { taxonomyStore, treeStore, aiEnrichFn: mockAi },
  );
  assert.equal(repeat.totalTarget, 0);
  assert.equal(observedRequests.length, 3);
});

test('St. Marche usa coletor Shopify (collections.json + products.json), possui fallback seguro de 19 departamentos oficiais como Sincronizado e retroalimenta store_category_trees', async () => {
  // 1. Parsers públicos Shopify (collections.json e products.json) + VTEX product_search preservado
  const vtexParsed = parseVtexIntelligentSearchProductSearchPayload({
    products: [{ categories: ['/Hortifrúti/Frutas/'] }],
  });
  assert.ok(flattenStoreCategoryPaths(vtexParsed).includes('Hortifrúti > Frutas'));

  const shopifyCols = flattenStoreCategoryPaths(
    parseShopifyCollectionsPayload({
      collections: [
        { title: 'Home page' }, // ignorado
        { title: 'Vinhos' },
        { title: 'Padaria / Pães Artesanais' },
      ],
    }),
  );
  assert.ok(shopifyCols.includes('Vinhos'));
  assert.ok(shopifyCols.includes('Padaria > Pães Artesanais'));
  assert.ok(!shopifyCols.includes('Home page'));

  const shopifyProds = flattenStoreCategoryPaths(
    parseShopifyProductsPayload({
      products: [
        { product_type: 'Hortifrúti > Frutas', tags: ['departamento:Mercearia'] },
        { product_type: 'Sushi' },
      ],
    }),
  );
  assert.ok(shopifyProds.includes('Hortifrúti > Frutas'));
  assert.ok(shopifyProds.includes('Mercearia'));
  assert.ok(shopifyProds.includes('Sushi'));

  // 2. Coleta agregada Shopify (collections.json + products.json) sem rotas legadas VTEX
  const treeStore = createInMemoryTreeStore();
  const stmarcheProvider = getRegisteredStoreCategoryProviders().find((p) => p.slug === 'stmarche');
  assert.ok(stmarcheProvider);
  assert.equal(stmarcheProvider.platform, 'shopify');
  assert.equal(
    stmarcheProvider.endpoints.some((u) => u.includes('vtex') || u.includes('intelligent-search')),
    false,
  );
  assert.equal(ST_MARCHE_OFFICIAL_DEPARTMENTS.length, 19);

  const visitedUrls: string[] = [];
  const mockShopifyFetch: FetchLike = async (input) => {
    const url = String(input);
    visitedUrls.push(url);
    if (url.includes('/collections.json')) {
      const body = JSON.stringify({
        collections: [{ title: 'Vinhos' }, { title: 'Padaria / Pães Artesanais' }],
      });
      return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
    }
    if (url.includes('/products.json')) {
      const body = JSON.stringify({
        products: [{ product_type: 'Açougue > Bovinos' }, { product_type: 'Sushi' }],
      });
      return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => 'Not Found' };
  };

  const syncRes = await syncAllStoreCategoryTrees({
    store: treeStore,
    providers: [stmarcheProvider],
    fetchFn: mockShopifyFetch,
    timeoutMs: 2000,
    delayBetweenNetworksMs: 0,
    delayBetweenEndpointsMs: 0,
  });

  assert.equal(syncRes.succeeded, 1);
  assert.equal(visitedUrls.length, 2);
  const stDoc = await treeStore.getTree('stmarche');
  assert.equal(stDoc?.status, 'ok');
  assert.equal(stDoc?.platform, 'shopify');
  assert.ok(stDoc?.paths.includes('Padaria > Pães Artesanais'));
  assert.ok(stDoc?.paths.includes('Açougue > Bovinos'));
  assert.ok(stDoc?.paths.includes('Floricultura')); // departamento oficial preservado

  // 3. Fallback seguro quando Shopify estiver bloqueado: 19 departamentos oficiais + histórico interno -> status `ok` (Sincronizado)
  const fallbackStore = createInMemoryTreeStore();
  const mockBlockedFetch: FetchLike = async () => ({
    ok: false,
    status: 403,
    json: async () => ({}),
    text: async () => 'Forbidden',
  });
  const internalReader: InternalStorePathsReader = {
    async readInternalPathsByNetwork() {
      return { stmarche: ['Mercearia > Massas Especiais'] };
    },
  };
  const fallbackSync = await syncAllStoreCategoryTrees({
    store: fallbackStore,
    internalPathsReader: internalReader,
    providers: [stmarcheProvider],
    fetchFn: mockBlockedFetch,
    timeoutMs: 2000,
    delayBetweenNetworksMs: 0,
    delayBetweenEndpointsMs: 0,
  });
  assert.equal(fallbackSync.succeeded, 1);
  assert.equal(fallbackSync.failed, 0);
  const stFallbackDoc = await fallbackStore.getTree('stmarche');
  assert.equal(stFallbackDoc?.status, 'ok');
  assert.equal(stFallbackDoc?.sync_source, 'official_fallback');
  assert.equal(stFallbackDoc?.error_message, null);
  for (const dept of ST_MARCHE_OFFICIAL_DEPARTMENTS) {
    assert.ok(stFallbackDoc?.paths.includes(dept), `Departamento oficial ausente: ${dept}`);
  }
  assert.ok(stFallbackDoc?.paths.includes('Mercearia > Massas Especiais'));

  // 4. Retroalimentação automática: caminho novo de market_price_cache entra em store_category_trees/stmarche sem duplicar
  const firstIncorp = await incorporateStoreCategoryPathIntoTree(
    {
      redeOrMarket: 'St. Marche',
      storeCategoryPath: '/Empório/Azeites Especiais/',
    },
    { store: treeStore },
  );
  assert.equal(firstIncorp.incorporated, true);
  assert.equal(firstIncorp.redeSlug, 'stmarche');
  assert.equal(firstIncorp.canonicalPath, 'Empório > Azeites Especiais');

  const updatedSt = await treeStore.getTree('stmarche');
  assert.ok(updatedSt?.paths.includes('Empório > Azeites Especiais'));

  const secondIncorp = await incorporateStoreCategoryPathIntoTree(
    {
      redeOrMarket: 'St. Marche',
      storeCategoryPath: 'Empório > Azeites Especiais',
    },
    { store: treeStore },
  );
  assert.equal(secondIncorp.incorporated, false);
});

test('Contrato StoreOffer de 2 preços no Cache 4 Redes: retrocompatibilidade, validação HTTP, RBAC, retroalimentação e exportações', async () => {
  // 1. Retrocompatibilidade na leitura de registro legado vs. registro StoreOffer completo
  const legacyRow = normalizeStoreOfferForRead('mambo__leite_integral', {
    market: 'Mambo',
    product_type_key: 'leites__leite_integral',
    product_name: 'Leite Integral 1L',
    price: 6.49,
    unit: 'L',
    updated_at: new Date().toISOString(),
  });
  assert.equal(legacyRow.effective_price, 6.49);
  assert.equal(legacyRow.preco_oferta, 6.49);
  assert.equal(legacyRow.regular_price, 6.49);
  assert.equal(legacyRow.preco_regular, 6.49);
  assert.equal(legacyRow.desconto_percent, 0);

  const promoRow = normalizeStoreOfferForRead('paodeacucar__leite_integral', {
    rede: 'Pão de Açúcar',
    product_type_key: 'leites__leite_integral',
    descricao: 'Leite Integral Piracanjuba 1L',
    effective_price: 5.1,
    regular_price: 6.0,
    price_basis: 'PER_VOLUME',
    net_quantity_base: 1,
    store_category_path: 'Laticínios > Leites UHT',
    updated_at: new Date().toISOString(),
  });
  assert.equal(promoRow.preco_oferta, 5.1);
  assert.equal(promoRow.preco_regular, 6.0);
  assert.equal(promoRow.desconto_percent, 15);
  assert.equal(promoRow.price_basis, 'PER_VOLUME');
  assert.equal(promoRow.net_quantity_base, 1);
  assert.equal(promoRow.base_peso, 'PER_VOLUME · 1 L');
  assert.equal(promoRow.store_category_path, 'Laticínios > Leites UHT');

  // 2. Rotas HTTP (Mobile/Core + Admin RBAC) + retroalimentação automática de store_category_trees
  const cacheStore = createInMemoryMarketCacheStore();
  const treeStore = createInMemoryTreeStore();

  const deps = {
    cacheStore,
    treeStore,
    apiToken: 'recompra-secret-token',
    listAdminUsers: async () => [
      { email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true },
      { email: 'viewer@recompra.app', role: 'viewer', active: true },
    ],
    verifyFirebaseIdToken: async (token: string) =>
      token === 'valid-mobile-jwt' ? { uid: 'uid_mobile_1', email: 'user@recompra.app' } : null,
  };

  await withServer(
    (app) => {
      app.use('/api/market-cache', createMarketPriceCacheRouter(deps));
      app.use('/api/admin/market-cache', createAdminMarketPriceCacheRouter(deps));
    },
    async (baseUrl) => {
      // Sem token -> 401
      const noAuth = await fetch(`${baseUrl}/api/market-cache/offers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rede: 'St. Marche', effective_price: 9.9 }),
      });
      assert.equal(noAuth.status, 401);

      // Admin com viewer -> 403
      const viewerDenied = await fetch(`${baseUrl}/api/admin/market-cache/offers`, {
        headers: {
          Authorization: 'Bearer recompra-secret-token',
          'x-admin-email': 'viewer@recompra.app',
        },
      });
      assert.equal(viewerDenied.status, 403);

      // Payload inválido (price_basis desconhecido / preço negativo) -> 400
      const badPayload = await fetch(`${baseUrl}/api/market-cache/offers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-mobile-jwt',
        },
        body: JSON.stringify({
          rede: 'St. Marche',
          effective_price: -5,
          price_basis: 'INVALID_BASIS',
        }),
      });
      assert.equal(badPayload.status, 400);

      // Gravação válida StoreOffer de 2 preços via Mobile JWT -> 200 + incorpora caminho em store_category_trees/stmarche
      const postOk = await fetch(`${baseUrl}/api/market-cache/offers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-mobile-jwt',
        },
        body: JSON.stringify({
          offers: [
            {
              rede: 'St. Marche',
              product_type_key: 'graos__arroz_tipo1',
              descricao: 'Arroz Branco Camil 5kg',
              effective_price: 27.9,
              regular_price: 34.9,
              price_basis: 'PER_WEIGHT',
              net_quantity_base: 5,
              store_category_path: '/Mercearia/Grãos e Cereais/Arroz/',
            },
          ],
        }),
      });
      assert.equal(postOk.status, 200);
      const postBody = (await postOk.json()) as {
        ok: boolean;
        saved_count: number;
        incorporated_tree_paths: number;
        offers: Array<Record<string, unknown>>;
      };
      assert.equal(postBody.ok, true);
      assert.equal(postBody.saved_count, 1);
      assert.equal(postBody.incorporated_tree_paths, 1);
      assert.equal(postBody.offers[0]?.preco_oferta, 27.9);
      assert.equal(postBody.offers[0]?.preco_regular, 34.9);
      assert.equal(postBody.offers[0]?.desconto_percent, 20.1);
      assert.equal(postBody.offers[0]?.price_basis, 'PER_WEIGHT');
      assert.equal(postBody.offers[0]?.net_quantity_base, 5);
      assert.equal(postBody.offers[0]?.store_category_path, 'Mercearia > Grãos e Cereais > Arroz');

      const stTree = await treeStore.getTree('stmarche');
      assert.ok(stTree?.paths.includes('Mercearia > Grãos e Cereais > Arroz'));

      // Leitura via rota admin super_admin retorna oferta normalizada
      const adminGet = await fetch(`${baseUrl}/api/admin/market-cache/offers?network=stmarche`, {
        headers: {
          Authorization: 'Bearer recompra-secret-token',
          'x-admin-email': 'LuisCapuano@gmail.com',
        },
      });
      assert.equal(adminGet.status, 200);
      const adminBody = (await adminGet.json()) as { ok: boolean; total: number; offers: Array<Record<string, unknown>> };
      assert.equal(adminBody.ok, true);
      assert.equal(adminBody.total, 1);
      assert.equal(adminBody.offers[0]?.preco_oferta, 27.9);
    },
  );

  // 3. Exportações CSV, JSON e XLSX incluem Preço Oferta, Preço Cheio, Desconto % e Base / Peso
  const directRes = await upsertStoreOffers(
    [
      {
        rede: 'Mambo',
        product_type_key: 'bebidas__azeite_extra_virgem',
        descricao: 'Azeite Extra Virgem 500ml',
        effective_price: 39.9,
        regular_price: 49.9,
        price_basis: 'PER_VOLUME',
        net_quantity_base: 0.5,
        store_category_path: 'Mercearia > Azeites e Óleos',
      },
    ],
    { cacheStore, treeStore },
  );
  const exportRows = directRes.offers as unknown as Array<Record<string, unknown>>;

  const csv = exportRowsToCsv({ collectionName: 'market_price_cache', rows: exportRows });
  assert.ok(csv.includes('preco_oferta'));
  assert.ok(csv.includes('preco_regular'));
  assert.ok(csv.includes('desconto_percent'));
  assert.ok(csv.includes('base_peso'));
  assert.ok(csv.includes('PER_VOLUME'));

  const json = exportRowsToJson({ collectionName: 'market_price_cache', rows: exportRows });
  const parsedJson = JSON.parse(json) as { items: Array<Record<string, unknown>> };
  assert.equal(parsedJson.items[0]?.preco_oferta, 39.9);
  assert.equal(parsedJson.items[0]?.preco_regular, 49.9);
  assert.equal(parsedJson.items[0]?.desconto_percent, 20);
  assert.equal(parsedJson.items[0]?.net_quantity_base, 0.5);

  const xlsxBlob = await exportRowsToXlsxBlob({
    collectionName: 'market_price_cache',
    rows: exportRows,
  });
  assert.ok(xlsxBlob.size > 0);
});

test('Engrenagem 1: Auto-enriquecimento comercial imediato (Ingestão de NF e Curadoria) é assíncrono, cruza store_category_trees e nunca sobrescreve já enriquecidos ou manual_override', async () => {
  const treeStore = createInMemoryTreeStore([
    {
      id: 'mambo',
      rede_slug: 'mambo',
      rede_nome: 'Mambo',
      platform: 'vtex',
      source_url: 'https://www.mambo.com.br/api/catalog_system/pub/category/tree/3',
      status: 'ok',
      total_paths: 2,
      total_departments: 1,
      paths: ['Mercearia', 'Mercearia > Café e Chás'],
      tree: [{ id: '1', name: 'Mercearia', slug: 'mercearia', path: 'Mercearia', level: 1 }],
      error_message: null,
      last_sync_attempt_at: '2026-06-01T00:00:00.000Z',
      created_at: '2026-06-01T00:00:00.000Z',
      updated_at: '2026-06-01T00:00:00.000Z',
    },
  ]);

  const taxonomyStore = createInMemoryTaxonomyStore({
    nodes: [
      {
        id: 'graos__arroz',
        product_type_key: 'graos__arroz',
        produto_generico: 'Arroz',
        product_type_label: 'Arroz',
        categoria_macro: 'Mercearia básica',
        subcategoria: 'Grãos',
        onde_guardamos_efetivo: 'Despensa/Armário',
        mapped_store_categories: { mambo: ['Mercearia > Grãos'], paodeacucar: [], stmarche: [], naturaldaterra: [] },
        search_aliases: ['arroz branco'],
        dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 5 },
        commercial_enriched_at: '2026-05-01T00:00:00.000Z',
      },
      {
        id: 'frutas__banana',
        product_type_key: 'frutas__banana',
        produto_generico: 'Banana',
        product_type_label: 'Banana',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
        manual_override: true,
        search_aliases: ['banana prata manual'],
      },
    ],
  });

  const aiCalledKeys: string[] = [];
  const mockAi: CommercialEnrichmentAiFn = async ({ node, candidatePathsByNetwork }) => {
    aiCalledKeys.push(node.product_type_key);
    assert.ok(candidatePathsByNetwork.mambo?.includes('Mercearia > Café e Chás'));
    return {
      mapped_store_categories: {
        mambo: ['Mercearia > Café e Chás'],
        paodeacucar: [],
        stmarche: [],
        naturaldaterra: [],
      },
      search_aliases: ['cafe em po', 'cafe torrado e moido'],
      dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.5 },
    };
  };

  // 1. Execução direta sobre 3 nós: 1 novo, 1 já enriquecido, 1 com manual_override
  const directRes = await ensureCanonicalNodesCommercialEnrichment(
    [
      {
        product_type_key: 'cafe_cha__cafe_moido',
        produto_generico: 'Café Moído',
        categoria_macro: 'Mercearia básica',
        subcategoria: 'Café e chá',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
      {
        product_type_key: 'graos__arroz',
        produto_generico: 'Arroz',
        categoria_macro: 'Mercearia básica',
        subcategoria: 'Grãos',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
      {
        product_type_key: 'frutas__banana',
        produto_generico: 'Banana',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
      },
    ],
    { taxonomyStore, treeStore, aiEnrichFn: mockAi },
  );

  assert.equal(directRes.enriched, 1);
  assert.equal(directRes.skippedAlreadyEnriched, 1);
  assert.equal(directRes.skippedManualOverride, 1);
  assert.deepEqual(aiCalledKeys, ['cafe_cha__cafe_moido']);

  const savedCafe = await taxonomyStore.getTaxonomyNode('cafe_cha__cafe_moido');
  assert.deepEqual(savedCafe?.mapped_store_categories?.mambo, ['Mercearia > Café e Chás']);
  assert.deepEqual(savedCafe?.search_aliases, ['cafe em po', 'cafe torrado e moido']);
  assert.deepEqual(savedCafe?.dimensional_profile, {
    price_basis: 'PER_WEIGHT',
    unit: 'kg',
    typical_unit_weight_kg: 0.5,
  });

  // Nó com manual_override permanece 100% intocado
  const savedBanana = await taxonomyStore.getTaxonomyNode('frutas__banana');
  assert.deepEqual(savedBanana?.search_aliases, ['banana prata manual']);
  assert.equal(savedBanana?.dimensional_profile, undefined);

  // 2. Integração não-bloqueante na Ingestão de NF (`executeIngestPurchase`)
  const ingestStore = new InMemoryIngestPurchaseStore({
    purchasesByUser: {
      uid_auto_1: {
        compra_1: {
          estabelecimento: 'Mambo',
          data_emissao: '2026-06-02T12:00:00.000Z',
          itens: [
            {
              descricaoOriginal: 'CAFE PILAO TRADICIONAL 500G',
              gtin: '7896089011357',
              quantidade: 1,
              unidade: 'UN',
              valorUnitario: 22.9,
            },
          ],
        },
      },
    },
  });

  let ingestEnrichPromise: Promise<unknown> | null = null;
  let ingestSeedsReceived: CanonicalNodeSeed[] = [];
  let enrichFinished = false;

  const ingestRes = await executeIngestPurchase(
    { uid: 'uid_auto_1', compraId: 'compra_1', source: 'nfce' },
    ingestStore,
    {
      curationAiSuggester: async () => ({
        categoria_macro: 'Bebidas',
        subcategoria: 'Cafés e Chás',
        produto_generico: 'Café em Grãos',
        product_type_key: 'cafes_e_chas__cafe_em_graos',
        product_type_label: 'Café em Grãos',
        onde_guardamos_efetivo: 'Despensa',
        model: 'gemini-3.5-flash-lite',
        source: 'gemini',
      }),
      autoEnrichCanonicalNodes: (seeds) => {
        ingestSeedsReceived = seeds;
        ingestEnrichPromise = (async () => {
          await new Promise((r) => setTimeout(r, 25));
          await ensureCanonicalNodesCommercialEnrichment(seeds, {
            taxonomyStore,
            treeStore,
            aiEnrichFn: mockAi,
          });
          enrichFinished = true;
        })();
        return ingestEnrichPromise;
      },
    },
  );

  // Resposta da ingestão retornou ANTES do enriquecimento assíncrono finalizar (não-bloqueante)
  assert.equal(ingestRes.status, 200);
  assert.equal(enrichFinished, false);
  assert.equal(ingestSeedsReceived.length, 1);
  const ingestedCanonicalKey = ingestSeedsReceived[0]!.product_type_key;
  assert.ok(ingestedCanonicalKey.includes('__'));
  assert.ok(ingestEnrichPromise);
  await ingestEnrichPromise;
  assert.equal(enrichFinished, true);
  assert.ok(await taxonomyStore.getTaxonomyNode(ingestedCanonicalKey));

  // 3. Integração não-bloqueante na Mesa de Curadoria (`PATCH /api/admin/curation/item`)
  const curationDocs = new Map<string, Record<string, unknown>>([
    [
      'sku_cha_1',
      {
        id: 'sku_cha_1',
        descricao: 'Chá Mate Leão 250g',
        needs_curation: true,
      },
    ],
  ]);
  const mockAdapter: AdminOperationsAdapter = {
    async listCollectionDocs(_colPath: string) {
      return Array.from(curationDocs.entries()).map(([id, data]) => ({ ...data, id }));
    },
    async getCollectionDoc(_colPath: string, docId: string) {
      const existing = curationDocs.get(docId);
      return existing ? { ...existing, id: docId } : null;
    },
    async deleteCollectionDoc(_colPath: string, docId: string) {
      curationDocs.delete(docId);
    },
    async mergeDocumentInTransaction(_colPath: string, docId: string, buildPatch) {
      const existing = curationDocs.get(docId) ?? null;
      const patch = buildPatch(existing);
      const merged = { ...(existing ?? {}), ...patch, id: docId };
      curationDocs.set(docId, merged);
      return merged;
    },
  };

  let curationTriggeredSeeds: CanonicalNodeSeed[] = [];
  await withServer(
    (app) => {
      app.use(
        '/api/admin',
        createAdminOperationsRouter({
          adapter: mockAdapter,
          apiToken: 'recompra-secret-token',
          autoEnrichCanonicalNodes: (seeds) => {
            curationTriggeredSeeds = seeds;
          },
        }),
      );
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/admin/curation/item`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer recompra-secret-token',
        },
        body: JSON.stringify({
          collection_path: 'global_products_catalog',
          doc_id: 'sku_cha_1',
          categoria_macro: 'Bebidas',
          subcategoria: 'Cafés e Chás',
          produto_generico: 'Chá Mate',
          product_type_key: 'cafes_e_chas__cha_mate',
          product_type_label: 'Chá Mate',
          comodo: 'Despensa',
        }),
      });
      assert.equal(res.status, 200);
      assert.equal(curationTriggeredSeeds.length, 1);
      assert.ok(curationTriggeredSeeds[0]?.product_type_key.includes('cha_mate'));
    },
  );
});

test('Engrenagem 2 + Trava de Qualidade: Retroalimentação idempotente de audit_shopping_sessions ignora legadas e substitutos incompatíveis, endpoint Bearer+RBAC e Recalcular usuário', async () => {
  const deparaMap = new Map<string, Record<string, unknown>>();
  const catalogList: Array<Record<string, unknown> & { id: string }> = [
    {
      id: '7891000053508',
      gtin: '7891000053508',
      ean: '7891000053508',
      descricao: 'Leite Integral Ninho 1L',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Leites',
      produto_generico: 'Leite Integral',
      product_type_key: 'leites__leite_integral',
      product_type_label: 'Leite Integral',
      onde_guardamos_efetivo: 'Geladeira',
      manual_override: true,
    },
    {
      id: '7896006711115',
      gtin: '7896006711115',
      ean: '7896006711115',
      descricao: 'Arroz Branco Camil 5kg',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Grãos',
      produto_generico: 'Arroz Branco',
      product_type_key: 'graos__arroz_branco',
      product_type_label: 'Arroz Branco',
      onde_guardamos_efetivo: 'Despensa',
    },
  ];

  const sessionsList: Array<Record<string, unknown> & { id: string }> = [
    // Sessão ABERTA deve ser ignorada
    {
      id: 'sess_open_1',
      uid: 'uid_user_1',
      status: 'open',
      rede: 'Mambo',
      items: [
        {
          descricao: 'Leite Integral Ninho 1L',
          product_type_key: 'leites__leite_integral',
          effective_price: 5.99,
          regular_price: 6.49,
          price_basis: 'PER_VOLUME',
          store_category_path: 'Laticínios > Leites UHT',
        },
      ],
    },
    // Sessão LEGADA (sem contrato StoreOffer de 2 preços) -> deve ser ignorada pela trava de qualidade
    {
      id: 'sess_legacy_old',
      uid: 'uid_user_1',
      status: 'closed',
      closed_at: '2026-01-10T10:00:00.000Z',
      rede: 'Mambo',
      items: [
        {
          descricao: 'Substituto Ruidoso Legado',
          product_type_key: 'leites__leite_integral',
          catalog_id: '7891000053508',
          confirmed: true,
        },
      ],
    },
    // Sessão FECHADA com contrato StoreOffer completo, substituto válido, substituto ruidoso incompatível, órfão e rede não parceira
    {
      id: 'sess_closed_1',
      uid: 'uid_user_1',
      status: 'closed',
      closed_at: '2026-06-02T15:00:00.000Z',
      selected_market: 'M5-BROOKLIN', // deve normalizar para Mambo
      valorFinalCesta: 120.5,
      valorFinalCestaRegular: 138.0,
      items: [
        {
          descricao: 'Leite Integral Piracanjuba 1L',
          product_type_key: 'leites__leite_integral',
          catalog_id: '7891000053508',
          effective_price: 5.49,
          regular_price: 6.29,
          price_basis: 'PER_VOLUME',
          net_quantity_base: 1,
          store_category_path: '/Laticínios/Leites UHT/',
          confirmed: true,
        },
        {
          // Substituto confirmado COMPATÍVEL em St. Marche (departamento Mercearia mapeado) + nó com manual_override
          product_type_key: 'graos__arroz_branco',
          substituted: true,
          confirmed_substitute: {
            rede: 'ST MARCHE',
            descricao: 'Arroz Branco Tio João 5kg',
            gtin: '7896006711115',
            effective_price: 29.9,
            regular_price: 34.9,
            price_basis: 'PER_WEIGHT',
            net_quantity_base: 5,
            store_category_path: 'Mercearia > Grãos e Cereais > Arroz',
            confirmed: true,
          },
        },
        {
          // Substituto RUIDOSO INCOMPATÍVEL (corredor de Limpeza para Leite Integral!) -> bloqueado pela trava de qualidade
          product_type_key: 'leites__leite_integral',
          substituted: true,
          confirmed_substitute: {
            rede: 'Mambo',
            descricao: 'Detergente Ypê Neutro 500ml',
            effective_price: 2.99,
            regular_price: 3.49,
            price_basis: 'PER_VOLUME',
            store_category_path: 'Limpeza > Cozinha > Detergentes',
            confirmed: true,
          },
        },
        {
          // Item ÓRFÃO (com StoreOffer completo, mas sem catalog_id nem nó em product_taxonomy) -> não cria órfão
          descricao: 'Produto Fantasma Sem Vínculo',
          product_type_key: 'desconhecido__fantasma',
          effective_price: 9.9,
          regular_price: 11.9,
          price_basis: 'PER_PACK',
          store_category_path: 'Mercearia > Outros',
          confirmed: true,
        },
        {
          // Rede não parceira -> ignorado
          rede: 'Mercadinho do Bairro LTDA',
          descricao: 'Leite Integral 1L',
          product_type_key: 'leites__leite_integral',
          effective_price: 5.9,
          regular_price: 6.5,
          price_basis: 'PER_VOLUME',
          store_category_path: 'Laticínios > Leites',
          confirmed: true,
        },
        {
          // Item cancelado pelo usuário -> ignorado
          descricao: 'Leite Cancelado',
          product_type_key: 'leites__leite_integral',
          effective_price: 5.9,
          regular_price: 6.5,
          price_basis: 'PER_VOLUME',
          store_category_path: 'Laticínios > Leites',
          confirmed: false,
        },
      ],
    },
  ];

  const feedbackStore: ShoppingSessionsFeedbackStore = {
    async listAuditShoppingSessions(opts) {
      if (opts?.uid) {
        return sessionsList.filter((s) => s.uid === opts.uid);
      }
      return sessionsList;
    },
    async listGlobalCatalog() {
      return catalogList;
    },
    async listSupermarketDepara() {
      return Array.from(deparaMap.entries()).map(([id, data]) => ({ ...data, id }));
    },
    async upsertSupermarketDepara(docId, data) {
      const prev = deparaMap.get(docId) ?? {};
      deparaMap.set(docId, { ...prev, ...data, id: docId });
    },
  };

  const taxonomyStore = createInMemoryTaxonomyStore({
    nodes: [
      {
        id: 'leites__leite_integral',
        product_type_key: 'leites__leite_integral',
        produto_generico: 'Leite Integral',
        product_type_label: 'Leite Integral',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        onde_guardamos_efetivo: 'Geladeira',
        mapped_store_categories: {
          mambo: ['Laticínios > Leites'],
          paodeacucar: ['Frios e Laticínios > Leites'],
          stmarche: ['Frios e Laticínios'],
          naturaldaterra: [],
        },
      },
      {
        id: 'graos__arroz_branco',
        product_type_key: 'graos__arroz_branco',
        produto_generico: 'Arroz Branco',
        product_type_label: 'Arroz Branco',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos',
        onde_guardamos_efetivo: 'Despensa',
        manual_override: true,
        mapped_store_categories: {
          mambo: ['Mercearia > Grãos e Cereais'],
          paodeacucar: [],
          stmarche: ['Mercearia'],
          naturaldaterra: [],
        },
      },
    ],
  });
  const treeStore = createInMemoryTreeStore();

  // 1ª execução: ignora sessão legada + bloqueia substituto ruidoso de Limpeza + cria apenas os 2 De-Para válidos
  const run1 = await syncClosedShoppingSessionsFeedback(
    { dryRun: false },
    { store: feedbackStore, taxonomyStore, treeStore },
  );

  assert.equal(run1.closed_sessions_processed, 1);
  assert.equal(run1.skipped_legacy_sessions, 1);
  assert.equal(run1.confirmed_items_scanned, 4); // Leite válido, Arroz substituto válido, Detergente ruidoso, Fantasma órfão
  assert.equal(run1.substitutes_scanned, 2);
  assert.equal(run1.depara_upserted, 2);
  assert.equal(run1.skipped_orphans, 1);
  assert.equal(run1.skipped_non_partner, 1);
  assert.equal(run1.skipped_quality_gate, 1); // Detergente incompatível bloqueado!
  assert.equal(run1.taxonomy_paths_incorporated, 1);
  assert.equal(run1.taxonomy_manual_preserved, 1);
  assert.equal(run1.tree_paths_incorporated, 1);

  const mamboDepara = deparaMap.get('mambo__leiteintegralpiracanjuba1l');
  assert.ok(mamboDepara);
  assert.equal(mamboDepara?.supermercado, 'Mambo');
  assert.equal(mamboDepara?.catalog_id, '7891000053508');
  assert.equal(mamboDepara?.product_type_key, 'leites__leite_integral');

  const stDepara = deparaMap.get('st_marche__arrozbrancotiojoao5kg');
  assert.ok(stDepara);
  assert.equal(stDepara?.supermercado, 'St. Marche');
  assert.equal(stDepara?.catalog_id, '7896006711115');
  assert.equal(stDepara?.confirmed_substitute, true);

  // Substituto ruidoso e sessão legada NÃO poluíram `supermarket_depara`
  assert.equal(deparaMap.has('mambo__detergenteypeneuro500ml'), false);
  assert.equal(deparaMap.has('mambo__substitutoruidosolegado'), false);
  assert.equal(deparaMap.size, 2);

  // `mapped_store_categories` do Leite incorporou o sub-corredor do Mambo; Arroz com manual_override permaneceu intacto
  const leiteNode = await taxonomyStore.getTaxonomyNode('leites__leite_integral');
  assert.ok(leiteNode?.mapped_store_categories?.mambo?.includes('Laticínios > Leites UHT'));
  const arrozNode = await taxonomyStore.getTaxonomyNode('graos__arroz_branco');
  assert.deepEqual(arrozNode?.mapped_store_categories?.stmarche, ['Mercearia']);

  // 2ª execução (idempotência absoluta): 0 novas gravações
  const run2 = await syncClosedShoppingSessionsFeedback(
    { dryRun: false },
    { store: feedbackStore, taxonomyStore, treeStore },
  );
  assert.equal(run2.depara_upserted, 0);
  assert.equal(run2.depara_unchanged, 2);
  assert.equal(run2.skipped_legacy_sessions, 1);
  assert.equal(run2.skipped_quality_gate, 1);

  // Endpoint autenticado POST /api/admin/feedback/sync-sessions (Bearer + RBAC super_admin)
  await withServer(
    (app) => {
      app.use(
        '/api/admin',
        createAdminTaxonomyCommercialRouter({
          taxonomyStore,
          treeStore,
          sessionsFeedbackStore: feedbackStore,
          apiToken: 'recompra-secret-token',
          listAdminUsers: async () => [
            { email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true },
            { email: 'viewer@recompra.app', role: 'viewer', active: true },
          ],
        }),
      );
    },
    async (baseUrl) => {
      const noAuth = await fetch(`${baseUrl}/api/admin/feedback/sync-sessions`, { method: 'POST' });
      assert.equal(noAuth.status, 401);

      const viewerDenied = await fetch(`${baseUrl}/api/admin/feedback/sync-sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer recompra-secret-token',
          'x-admin-email': 'viewer@recompra.app',
        },
        body: JSON.stringify({}),
      });
      assert.equal(viewerDenied.status, 403);

      const badUid = await fetch(`${baseUrl}/api/admin/feedback/sync-sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer recompra-secret-token',
          'x-admin-email': 'LuisCapuano@gmail.com',
        },
        body: JSON.stringify({ uid: '../evil' }),
      });
      assert.equal(badUid.status, 400);

      const okRes = await fetch(`${baseUrl}/api/admin/feedback/sync-sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer recompra-secret-token',
          'x-admin-email': 'LuisCapuano@gmail.com',
        },
        body: JSON.stringify({ uid: 'uid_user_1' }),
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as {
        ok: boolean;
        closed_sessions_processed: number;
        skipped_legacy_sessions: number;
        skipped_quality_gate: number;
        depara_unchanged: number;
      };
      assert.equal(body.ok, true);
      assert.equal(body.closed_sessions_processed, 1);
      assert.equal(body.skipped_legacy_sessions, 1);
      assert.equal(body.skipped_quality_gate, 1);
      assert.equal(body.depara_unchanged, 2);
    },
  );

  // Integração com Recalcular usuário (`executeRecalculateUser`)
  const recalcStore = new InMemoryRecalculateUserStore({
    purchasesByUser: { uid_user_1: [] },
    globalCatalog: catalogList,
  });
  const recalcRes = await executeRecalculateUser({ uid: 'uid_user_1' }, recalcStore, {
    syncShoppingSessions: (uid, nowIso) =>
      syncClosedShoppingSessionsFeedback(
        { uid, nowIso, dryRun: false },
        { store: feedbackStore, taxonomyStore, treeStore },
      ),
  });
  assert.equal(recalcRes.ok, true);
  assert.equal(recalcRes.session_feedback?.closed_sessions_processed, 1);
  assert.equal(recalcRes.session_feedback?.skipped_legacy_sessions, 1);
  assert.equal(recalcRes.session_feedback?.skipped_quality_gate, 1);
});

test('Motor de Referência Histórica de Preços (GET /api/intelligence/price-benchmarks) e Auditoria Cotação vs. Checkout Real', async () => {
  const nowMs = Date.parse('2026-06-05T12:00:00.000Z');

  const taxonomyStore = createInMemoryTaxonomyStore({
    nodes: [
      {
        id: 'cafes__cafe_moido',
        product_type_key: 'cafes__cafe_moido',
        produto_generico: 'Café Moído',
        product_type_label: 'Café Moído',
        categoria_macro: 'Bebidas',
        subcategoria: 'Cafés e Chás',
        onde_guardamos_efetivo: 'Despensa',
        dimensional_profile: {
          price_basis: 'PER_WEIGHT',
          unit: 'kg',
          typical_unit_weight_kg: 0.5,
        },
      },
      {
        id: 'leites__leite_integral',
        product_type_key: 'leites__leite_integral',
        produto_generico: 'Leite Integral',
        product_type_label: 'Leite Integral',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        onde_guardamos_efetivo: 'Geladeira',
        dimensional_profile: {
          price_basis: 'PER_VOLUME',
          unit: 'L',
        },
      },
    ],
  });

  const dataStore: PriceBenchmarksDataStore = {
    async listUserPurchases(opts) {
      const all = [
        {
          id: 'c1',
          uid: 'uid_1',
          supermercado: 'M5-BROOKLIN', // normaliza para Mambo
          data_emissao: '2026-06-01T10:00:00.000Z',
          itens: [
            {
              // 500g por R$ 20,00 => R$ 40,00/kg
              descricao_original: 'CAFE PILAO TRADICIONAL 500G',
              product_type_key: 'cafes__cafe_moido',
              valorUnitario: 20.0,
              unidade_efetiva: 'UN',
            },
            {
              // 1L por R$ 5,50 => R$ 5,50/L
              descricao_original: 'LEITE INTEGRAL PIRACANJUBA 1L',
              product_type_key: 'leites__leite_integral',
              valorUnitario: 5.5,
              unidade_efetiva: 'L',
            },
          ],
        },
        {
          id: 'c2',
          uid: 'uid_2',
          supermercado: 'PAO DE ACUCAR',
          data_emissao: '2026-06-03T11:00:00.000Z',
          itens: [
            {
              // 500g por R$ 18,00 => R$ 36,00/kg
              descricao_original: 'CAFE MELITTA 500G',
              product_type_key: 'cafes__cafe_moido',
              valorUnitario: 18.0,
              unidade_efetiva: 'UN',
            },
            {
              // 1L por R$ 6,00 => R$ 6,00/L
              descricao_original: 'LEITE INTEGRAL NINHO 1L',
              product_type_key: 'leites__leite_integral',
              valorUnitario: 6.0,
              unidade_efetiva: 'L',
            },
          ],
        },
      ];
      return opts?.uid ? all.filter((p) => p.uid === opts.uid) : all;
    },
    async listMarketPriceCache() {
      return [
        {
          id: 'stmarche__cafes__cafe_moido',
          rede: 'St. Marche',
          rede_slug: 'stmarche',
          product_type_key: 'cafes__cafe_moido',
          descricao: 'Café Moído 500g',
          effective_price: 22.0, // 500g => R$ 44,00/kg
          regular_price: 25.0,
          price_basis: 'PER_WEIGHT',
          net_quantity_base: 0.5,
          cachedAt: nowMs - 60_000,
          updated_at: new Date(nowMs - 60_000).toISOString(),
        },
      ];
    },
    async listGlobalCatalog() {
      return [];
    },
  };

  // 1. Cálculo direto do motor de benchmarks
  const result = await computePriceBenchmarks({ nowMs }, { store: dataStore, taxonomyStore });
  assert.equal(result.ok, true);
  assert.equal(result.summary.total_product_types, 2);
  assert.equal(result.summary.total_receipt_samples, 4);
  assert.equal(result.summary.total_cache_samples, 1);

  const cafe = result.benchmarks.find((b) => b.product_type_key === 'cafes__cafe_moido');
  assert.ok(cafe);
  assert.equal(cafe.base_unit, 'R$/kg');
  assert.equal(cafe.mediana_historica, 38); // mediana real dos cupons [36, 40] = 38 R$/kg
  assert.equal(cafe.faixa_minima, 36); // Pão de Açúcar R$ 36/kg
  assert.equal(cafe.faixa_maxima, 44); // St. Marche cache R$ 44/kg
  assert.equal(cafe.rede_mais_barata, 'Pão de Açúcar');
  assert.equal(cafe.rede_mais_barata_slug, 'paodeacucar');
  assert.equal(cafe.receipt_samples, 2);
  assert.equal(cafe.cache_samples, 1);

  const leite = result.benchmarks.find((b) => b.product_type_key === 'leites__leite_integral');
  assert.ok(leite);
  assert.equal(leite.base_unit, 'R$/L');
  assert.equal(leite.mediana_historica, 5.75);
  assert.equal(leite.rede_mais_barata, 'Mambo');

  // 2. Rota HTTP GET /api/intelligence/price-benchmarks (Bearer obrigatório + isolamento por UID)
  await withServer(
    (app) => {
      app.use(
        '/api/intelligence',
        createIntelligenceRouter({
          store: dataStore,
          taxonomyStore,
          apiToken: 'recompra-secret-token',
          verifyFirebaseIdToken: async (tok) =>
            tok === 'firebase-uid-1' ? { uid: 'uid_1', email: 'u1@recompra.app' } : null,
        }),
      );
    },
    async (baseUrl) => {
      const noAuth = await fetch(`${baseUrl}/api/intelligence/price-benchmarks`);
      assert.equal(noAuth.status, 401);

      const forbiddenCrossUid = await fetch(
        `${baseUrl}/api/intelligence/price-benchmarks?uid=uid_2`,
        { headers: { Authorization: 'Bearer firebase-uid-1' } },
      );
      assert.equal(forbiddenCrossUid.status, 403);

      const badNetwork = await fetch(
        `${baseUrl}/api/intelligence/price-benchmarks?network=inv@lid!`,
        { headers: { Authorization: 'Bearer recompra-secret-token' } },
      );
      assert.equal(badNetwork.status, 400);

      const okRes = await fetch(
        `${baseUrl}/api/intelligence/price-benchmarks?product_type_key=cafes__cafe_moido`,
        { headers: { Authorization: 'Bearer recompra-secret-token' } },
      );
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as {
        ok: boolean;
        benchmarks: Array<{ product_type_key: string; mediana_historica: number; rede_mais_barata: string }>;
      };
      assert.equal(body.ok, true);
      assert.equal(body.benchmarks.length, 1);
      assert.equal(body.benchmarks[0]?.mediana_historica, 38);
      assert.equal(body.benchmarks[0]?.rede_mais_barata, 'Pão de Açúcar');
    },
  );

  // 3. Auditoria Cotação vs. Checkout Real (`summarizeCheckoutAccuracyAudit`)
  const audit = summarizeCheckoutAccuracyAudit([
    {
      id: 'sess_1',
      uid: 'uid_1',
      rede: 'M5-BROOKLIN',
      status: 'closed',
      closed_at: '2026-06-02T14:00:00.000Z',
      valorFinalCesta: 200,
      valorFinalCestaRegular: 250,
      valorRealCheckout: 206, // +R$ 6 (+3%)
    },
    {
      id: 'sess_2',
      uid: 'uid_2',
      rede: 'St. Marche',
      status: 'closed',
      closed_at: '2026-06-03T16:00:00.000Z',
      valorFinalCesta: 100,
      valorFinalCestaRegular: 110,
      valorRealCheckout: 98, // -R$ 2 (-2%)
    },
    {
      id: 'sess_3',
      uid: 'uid_1',
      rede: 'Pão de Açúcar',
      status: 'closed',
      closed_at: '2026-06-04T18:00:00.000Z',
      valorFinalCesta: 150,
      valorFinalCestaRegular: 165,
      // sem valorRealCheckout informado ainda
    },
  ]);

  assert.equal(audit.total_sessions, 3);
  assert.equal(audit.sessions_with_quote, 3);
  assert.equal(audit.sessions_with_regular_comparison, 3);
  assert.equal(audit.sessions_with_real_checkout, 2);
  assert.equal(audit.estimated_promo_savings_total, 75); // 50 + 10 + 15
  assert.equal(audit.avg_checkout_delta_brl, 2); // (+6 + -2) / 2 = +2
  assert.equal(audit.avg_checkout_delta_percent, 0.5); // (+3% + -2%) / 2 = +0.5%
  assert.equal(audit.avg_abs_error_percent, 2.5); // (3% + 2%) / 2 = 2.5%
  assert.equal(audit.accuracy_score_percent, 97.5); // 100 - 2.5 = 97.5%
  assert.equal(audit.recent_sessions[0]?.id, 'sess_3');
  assert.equal(audit.recent_sessions[2]?.rede, 'Mambo');
});

test('POST /api/admin/taxonomy/enrich-ai diferencia Enriquecer Pendentes (onlyMissing) e Reprocessar Todos (force: true) preservando edições manuais', async () => {
  const treeStore = createInMemoryTreeStore([
    {
      id: 'mambo',
      rede_slug: 'mambo',
      rede_nome: 'Mambo',
      platform: 'vtex',
      source_url: 'https://www.mambo.com.br/api/catalog_system/pub/category/tree/3',
      status: 'ok',
      total_paths: 2,
      total_departments: 1,
      paths: ['Laticínios', 'Laticínios > Leites'],
      tree: [{ id: '1', name: 'Laticínios', slug: 'laticinios', path: 'Laticínios', level: 1 }],
      error_message: null,
      last_sync_attempt_at: '2026-06-01T10:00:00.000Z',
      created_at: '2026-06-01T10:00:00.000Z',
      updated_at: '2026-06-01T10:00:00.000Z',
    },
    {
      id: 'stmarche',
      rede_slug: 'stmarche',
      rede_nome: 'St. Marche',
      platform: 'shopify',
      source_url: 'https://www.marche.com.br/collections.json',
      status: 'ok',
      total_paths: 2,
      total_departments: 2,
      paths: ['Laticínios', 'Padaria'],
      tree: [
        { id: '1', name: 'Laticínios', slug: 'laticinios', path: 'Laticínios', level: 1 },
        { id: '2', name: 'Padaria', slug: 'padaria', path: 'Padaria', level: 1 },
      ],
      error_message: null,
      last_sync_attempt_at: '2026-06-02T10:00:00.000Z',
      created_at: '2026-06-02T10:00:00.000Z',
      updated_at: '2026-06-02T10:00:00.000Z',
    },
  ]);

  const taxonomyStore = createInMemoryTaxonomyStore({
    nodes: [
      {
        id: 'laticinios__leite_integral',
        product_type_key: 'laticinios__leite_integral',
        produto_generico: 'Leite Integral',
        product_type_label: 'Leite Integral',
        categoria_macro: 'Laticínios e frios',
        subcategoria: 'Leites',
        onde_guardamos_efetivo: 'Geladeira',
        mapped_store_categories: {
          mambo: ['Laticínios > Leites'],
          paodeacucar: [],
          stmarche: ['Laticínios'],
          naturaldaterra: [],
        },
        mapped_tree_versions: {
          mambo: '2026-06-01T10:00:00.000Z|2',
          stmarche: '2026-06-02T10:00:00.000Z|2',
        },
        search_aliases: ['leite integral uht'],
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
        commercial_enriched_at: '2026-06-02T11:00:00.000Z',
      },
      {
        id: 'padaria__pao_forma',
        product_type_key: 'padaria__pao_forma',
        produto_generico: 'Pão de Forma',
        product_type_label: 'Pão de Forma',
        categoria_macro: 'Padaria',
        subcategoria: 'Pães',
        onde_guardamos_efetivo: 'Despensa',
        // Sem dimensional_profile, search_aliases nem mapped_store_categories -> pendente
      },
      {
        id: 'laticinios__queijo_minas',
        product_type_key: 'laticinios__queijo_minas',
        produto_generico: 'Queijo Minas',
        product_type_label: 'Queijo Minas',
        categoria_macro: 'Laticínios e frios',
        subcategoria: 'Queijos',
        onde_guardamos_efetivo: 'Geladeira',
        mapped_store_categories: {
          mambo: ['Laticínios'],
          paodeacucar: [],
          stmarche: [],
          naturaldaterra: [],
        },
        search_aliases: ['queijo minas frescal manual'],
        dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.4 },
        manual_commercial_override: true,
        manual_commercial_fields: {
          mapped_store_categories: true,
          search_aliases: true,
          dimensional_profile: true,
        },
      },
      {
        id: 'hortifruti__banana',
        product_type_key: 'hortifruti__banana',
        produto_generico: 'Banana',
        product_type_label: 'Banana',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
        search_aliases: ['banana prata manual'],
        dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
        manual_override: true,
      },
    ],
  });

  const aiCalls: Array<{ key: string; requestedFields?: CommercialEnrichmentRequestedFields }> = [];
  const mockAi: CommercialEnrichmentAiFn = async ({ node, requestedFields }) => {
    aiCalls.push({ key: node.product_type_key, requestedFields });
    return {
      mapped_store_categories: {
        mambo: ['Laticínios > Leites'],
        paodeacucar: [],
        stmarche: [node.product_type_key.startsWith('padaria__') ? 'Padaria' : 'Laticínios'],
        naturaldaterra: [],
      },
      search_aliases: [`${node.produto_generico.toLowerCase()} v2`],
      dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
    };
  };

  const router = createAdminTaxonomyCommercialRouter({
    taxonomyStore,
    treeStore,
    aiEnrichFn: mockAi,
    apiToken: 'test-secret-token',
    listAdminUsers: async () => [
      { email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true },
    ],
  });

  await withServer(
    (app) => {
      app.use('/api/admin', router);
    },
    async (baseUrl) => {
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-secret-token',
      'x-admin-email': 'LuisCapuano@gmail.com',
    };

    // 1. Estado inicial deve reportar exatamente 1 nó pendente (`padaria__pao_forma`)
    const stateRes = await fetch(`${baseUrl}/api/admin/taxonomy/commercial-state`, {
      headers: authHeaders,
    });
    assert.equal(stateRes.status, 200);
    const stateData = (await stateRes.json()) as {
      ok: boolean;
      stats: { pending_nodes: number; total_nodes: number };
    };
    assert.equal(stateData.stats.total_nodes, 4);
    assert.equal(stateData.stats.pending_nodes, 1);

    // 2. Botão 1 (Enriquecer Itens Pendentes): processa apenas o nó pendente e reporta pulados/manuais no queueSummary
    const pendingRes = await fetch(`${baseUrl}/api/admin/taxonomy/enrich-ai`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ limit: 10, offset: 0, onlyMissing: true, force: false }),
    });
    assert.equal(pendingRes.status, 200);
    const pendingData = (await pendingRes.json()) as {
      ok: boolean;
      force: boolean;
      totalTarget: number;
      stats: { enriched: number; skippedIdempotent: number; preservedManual: number };
      queueSummary: { totalNodes: number; alreadyEnriched: number; preservedManual: number };
    };
    assert.equal(pendingData.ok, true);
    assert.equal(pendingData.force, false);
    assert.equal(pendingData.totalTarget, 1);
    assert.equal(pendingData.stats.enriched, 1);
    assert.equal(pendingData.queueSummary.totalNodes, 4);
    assert.equal(pendingData.queueSummary.alreadyEnriched, 1);
    assert.equal(pendingData.queueSummary.preservedManual, 2);
    assert.deepEqual(
      aiCalls.map((c) => c.key),
      ['padaria__pao_forma'],
    );

    // 3. Nova chamada pendente agora encontra 0 pendentes
    const stateAfterRes = await fetch(`${baseUrl}/api/admin/taxonomy/commercial-state`, {
      headers: authHeaders,
    });
    const stateAfter = (await stateAfterRes.json()) as { stats: { pending_nodes: number } };
    assert.equal(stateAfter.stats.pending_nodes, 0);

    // 4. Botão 2 (Reprocessar Todos com IA -> force: true): reprocessa todos os 2 nós não-manuais
    // (inclusive o já enriquecido) e preserva estritamente os 2 manuais (`manual_override` e `manual_commercial_override`)
    aiCalls.length = 0;
    const forceRes = await fetch(`${baseUrl}/api/admin/taxonomy/enrich-ai`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ limit: 10, offset: 0, onlyMissing: false, force: true }),
    });
    assert.equal(forceRes.status, 200);
    const forceData = (await forceRes.json()) as {
      ok: boolean;
      force: boolean;
      totalTarget: number;
      stats: {
        enriched: number;
        mappedDepartments: number;
        skippedIdempotent: number;
        preservedManual: number;
      };
    };
    assert.equal(forceData.ok, true);
    assert.equal(forceData.force, true);
    assert.equal(forceData.totalTarget, 4);
    assert.equal(forceData.stats.enriched, 2);
    assert.equal(forceData.stats.mappedDepartments, 2);
    assert.equal(forceData.stats.preservedManual, 2);
    assert.equal(aiCalls.length, 2);
    for (const call of aiCalls) {
      assert.deepEqual(call.requestedFields, {
        mapDepartments: true,
        generateAliases: true,
        generateDimensional: true,
      });
    }

    // Leite Integral foi reenriquecido e Queijo Minas / Banana permaneceram intocados
    const leiteSaved = await taxonomyStore.getTaxonomyNode('laticinios__leite_integral');
    assert.deepEqual(leiteSaved?.search_aliases, ['leite integral v2']);
    assert.deepEqual(leiteSaved?.mapped_store_categories?.stmarche, ['Laticínios']);

    const queijoSaved = await taxonomyStore.getTaxonomyNode('laticinios__queijo_minas');
    assert.deepEqual(queijoSaved?.search_aliases, ['queijo minas frescal manual']);
    assert.deepEqual(queijoSaved?.mapped_store_categories?.stmarche, []);

    const bananaSaved = await taxonomyStore.getTaxonomyNode('hortifruti__banana');
    assert.deepEqual(bananaSaved?.search_aliases, ['banana prata manual']);
  });
});

test('Evolução Taxonomia Mestre: 16 nós especializados (Carnes, Aves, Vinhos, Cervejas), expansão fiscal e guardrails negativos', () => {
  assert.equal(OFFICIAL_SPECIALIZED_TAXONOMY_NODES.length, 16);

  const cases: Array<{ desc: string; expectedKey: string; expectedGeneric: string; expectedMacro: string }> = [
    { desc: 'F MIGNON S/CORDAO KG', expectedKey: 'carnes_bovinas__file_mignon', expectedGeneric: 'Filé Mignon Bovino', expectedMacro: 'Carnes, aves e pescados' },
    { desc: 'PICANHA BOVINA CHURR MATURATTA KG', expectedKey: 'carnes_bovinas__picanha', expectedGeneric: 'Picanha Bovina', expectedMacro: 'Carnes, aves e pescados' },
    { desc: 'BIFE C/FILE BOVINO RESFRIADO 1KG', expectedKey: 'carnes_bovinas__alcatra_contrafile', expectedGeneric: 'Alcatra / Contrafilé (Bifes)', expectedMacro: 'Carnes, aves e pescados' },
    { desc: 'PATINHO EM CUBOS PANELA 500G', expectedKey: 'carnes_bovinas__patinho_panela', expectedGeneric: 'Patinho / Carne de Panela', expectedMacro: 'Carnes, aves e pescados' },
    { desc: 'CARNEMOIDAPATINHODOCHEF500G', expectedKey: 'carnes_bovinas__carne_moida', expectedGeneric: 'Carne Moída Bovina', expectedMacro: 'Carnes, aves e pescados' },
    { desc: 'FILE DE PEITO DE FRANGO SASSAMI 1KG', expectedKey: 'aves__peito_file_frango', expectedGeneric: 'Peito / Filé de Frango', expectedMacro: 'Carnes, aves e pescados' },
    { desc: 'COXA E SOBRECOXA DE FRANGO SEARA 1KG', expectedKey: 'aves__coxa_sobrecoxa_frango', expectedGeneric: 'Coxa / Sobrecoxa de Frango', expectedMacro: 'Carnes, aves e pescados' },
    { desc: 'VINHO CAB SAUV RESERVA 750ML', expectedKey: 'vinhos_e_espumantes__vinho_tinto', expectedGeneric: 'Vinho Tinto', expectedMacro: 'Bebidas' },
    { desc: 'VINHO BRANCO SAUV BLANC CHILENO 750ML', expectedKey: 'vinhos_e_espumantes__vinho_branco_rose', expectedGeneric: 'Vinho Branco / Rosé', expectedMacro: 'Bebidas' },
    { desc: 'ESPUM PROSECCO BRUT SALTON 750ML', expectedKey: 'vinhos_e_espumantes__espumante', expectedGeneric: 'Espumante / Prosecco', expectedMacro: 'Bebidas' },
    { desc: 'CERV CORONA EXTRA LT SLEEK 350ML', expectedKey: 'cervejas__cerveja_lager_puro_malte', expectedGeneric: 'Cerveja Lager / Puro Malte', expectedMacro: 'Bebidas' },
    { desc: 'CERV ALE ERDINGER WEISS GF 500ML', expectedKey: 'cervejas__cerveja_artesanal_ipa', expectedGeneric: 'Cerveja Artesanal / IPA / Especiais', expectedMacro: 'Bebidas' },
    { desc: 'CERVEJA HEINEKEN ZERO 0.0 SEM ALC 330ML', expectedKey: 'cervejas__cerveja_sem_alcool', expectedGeneric: 'Cerveja Sem Álcool', expectedMacro: 'Bebidas' },
  ];

  for (const c of cases) {
    const res = classifyItemToMasterTaxonomy({ id: c.desc, descricao: c.desc });
    assert.equal(res.product_type_key, c.expectedKey, `Falha em "${c.desc}"`);
    assert.equal(res.produto_generico, c.expectedGeneric, `Label em "${c.desc}"`);
    assert.equal(res.categoria_macro, c.expectedMacro, `Macro em "${c.desc}"`);
  }

  // Guardrail 1: Guioza bovino NUNCA pode ser classificado em Carnes, aves e pescados
  const guiozaAiMisclassified = normalizeCanonicalAiClassificationOutput(
    {
      categoria_macro: 'Carnes, aves e pescados',
      subcategoria: 'Carnes Bovinas',
      produto_generico: 'Carne Moída Bovina',
      product_type_key: 'carnes_bovinas__carne_moida',
      onde_guardamos_efetivo: 'Freezer',
    },
    { descricaoContext: 'GUIOZA BOVINO LONG WAY 500G' },
  );
  assert.equal(guiozaAiMisclassified, null);

  // Guardrail 2: Filé Mignon / Picanha jamais podem cair em carne_moida ou patinho_panela
  const nobleRedirect = normalizeCanonicalAiClassificationOutput(
    {
      categoria_macro: 'Carnes, aves e pescados',
      subcategoria: 'Carnes Bovinas',
      produto_generico: 'Carne Moída Bovina',
      product_type_key: 'carnes_bovinas__carne_moida',
      onde_guardamos_efetivo: 'Geladeira',
    },
    { descricaoContext: 'F MIGNON S/CORDAO BOVINO KG' },
  );
  assert.equal(nobleRedirect?.product_type_key, 'carnes_bovinas__file_mignon');
  assert.equal(nobleRedirect?.produto_generico, 'Filé Mignon Bovino');

  // Prompts oficiais contêm explicitamente abreviações fiscais, os 13 nós e guardrails
  const skuPrompt = buildCurationSystemInstruction();
  assert.ok(skuPrompt.includes('carnes_bovinas__file_mignon'));
  assert.ok(skuPrompt.includes('F MIGNON'));
  assert.ok(skuPrompt.includes('C/FILE'));
  assert.ok(skuPrompt.includes('PICANHA'));
  assert.ok(skuPrompt.includes('PROSECCO'));
  assert.ok(skuPrompt.includes('Guioza'));

  const enrichPrompt = buildCommercialEnrichmentSystemInstruction();
  assert.ok(enrichPrompt.includes('carnes_bovinas__picanha'));
  assert.ok(enrichPrompt.includes('vinhos_e_espumantes__espumante'));
  assert.ok(enrichPrompt.includes('cervejas__cerveja_sem_alcool'));
  assert.ok(enrichPrompt.includes('Guioza'));

  // Chaves legadas genéricas e obsoletas são removidas da seção de reuso enquanto os nós canônicos entram
  const keysSection = buildExistingProductTypeKeysPromptSection([
    'carnes_bovinas__carne_bovina',
    'cervejas__cerveja',
    'vinhos_e_espumantes__vinho',
    'frutas__banana',
    'frutas_citricas__limao',
    'molhos_e_temperos__fe_em_po_do_ben',
    'frutas__banana_nanica',
  ]);
  assert.ok(keysSection.includes('carnes_bovinas__file_mignon'));
  assert.ok(keysSection.includes('frutas__banana_nanica'));
  assert.ok(!keysSection.includes('carnes_bovinas__carne_bovina'));
  assert.ok(!keysSection.includes('cervejas__cerveja,'));
  assert.ok(!keysSection.includes('frutas__banana,'));
  assert.ok(!keysSection.includes('frutas_citricas__limao'));
  assert.ok(!keysSection.includes('molhos_e_temperos__fe_em_po_do_ben'));
});

test('Migração de catálogo legado para os 13 nós especializados preserva 100% manual_override e campo gpc isolado', async () => {
  const catalogDocs = new Map<string, Record<string, unknown> & { id: string }>([
    [
      'f_mignon_s_cordao',
      {
        id: 'f_mignon_s_cordao',
        descricao: 'F MIGNON S/CORDAO',
        product_type_key: 'carnes_bovinas__carne_bovina',
        produto_generico: 'Carne Bovina',
        gpc: 'Mambo > Açougue > Bovinos',
        manual_override: false,
      },
    ],
    [
      'cerv_erdinger',
      {
        id: 'cerv_erdinger',
        descricao: 'CERV ALE ERDINGER TRAD GF 500ML',
        product_type_key: 'cervejas__cerveja',
        produto_generico: 'Cerveja',
        gpc: 'Mambo > Bebidas > Cervejas Especiais',
        manual_override: false,
      },
    ],
    [
      'cam_85_100_400_g',
      {
        id: 'cam_85_100_400_g',
        descricao: 'CAM 85/100 400G',
        product_type_key: 'vinhos_e_espumantes__vinho',
        produto_generico: 'Vinho',
        gpc: 'Manual GPC',
        manual_override: true,
      },
    ],
  ]);

  const taxonomyDocs = new Map<string, ProductTaxonomyNodeDoc>([
    [
      'carnes_bovinas__carne_bovina',
      {
        id: 'carnes_bovinas__carne_bovina',
        product_type_key: 'carnes_bovinas__carne_bovina',
        produto_generico: 'Carne Bovina',
        product_type_label: 'Carne Bovina',
        categoria_macro: 'Carnes, aves e pescados',
        subcategoria: 'Carnes Bovinas',
        onde_guardamos_efetivo: 'Geladeira',
      },
    ],
    [
      'cervejas__cerveja',
      {
        id: 'cervejas__cerveja',
        product_type_key: 'cervejas__cerveja',
        produto_generico: 'Cerveja',
        product_type_label: 'Cerveja',
        categoria_macro: 'Bebidas',
        subcategoria: 'Cervejas',
        onde_guardamos_efetivo: 'Geladeira',
      },
    ],
    [
      'vinhos_e_espumantes__vinho',
      {
        id: 'vinhos_e_espumantes__vinho',
        product_type_key: 'vinhos_e_espumantes__vinho',
        produto_generico: 'Vinho',
        product_type_label: 'Vinho',
        categoria_macro: 'Bebidas',
        subcategoria: 'Vinhos e Espumantes',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
    ],
  ]);

  const memStore: LegacySpecializedMigrationStore = {
    async listCatalogDocs() {
      return Array.from(catalogDocs.values());
    },
    async updateCatalogDoc(docId, patch) {
      const prev = catalogDocs.get(docId) ?? { id: docId };
      catalogDocs.set(docId, { ...prev, ...patch, id: docId });
    },
    async listTaxonomyDocs() {
      return Array.from(taxonomyDocs.values());
    },
    async saveTaxonomyDoc(docId, data) {
      const prev = taxonomyDocs.get(docId);
      taxonomyDocs.set(docId, {
        ...(prev ?? {
          id: docId,
          product_type_key: docId,
          produto_generico: docId,
          product_type_label: docId,
          categoria_macro: '',
          subcategoria: '',
          onde_guardamos_efetivo: '',
        }),
        ...(data as Partial<ProductTaxonomyNodeDoc>),
        id: docId,
      });
    },
    async deleteTaxonomyDoc(docId) {
      taxonomyDocs.delete(docId);
    },
  };

  const result = await migrateLegacySpecializedTaxonomyCatalog({ store: memStore });
  assert.equal(result.seededSpecializedNodes.length, 16);
  assert.equal(result.migratedSkus.length, 2);
  assert.equal(result.skippedManualOverrideSkus.length, 1);
  assert.equal(result.skippedManualOverrideSkus[0]?.id, 'cam_85_100_400_g');

  // SKUs migrados com campo gpc 100% preservado
  assert.equal(catalogDocs.get('f_mignon_s_cordao')?.product_type_key, 'carnes_bovinas__file_mignon');
  assert.equal(catalogDocs.get('f_mignon_s_cordao')?.gpc, 'Mambo > Açougue > Bovinos');
  assert.equal(catalogDocs.get('cerv_erdinger')?.product_type_key, 'cervejas__cerveja_artesanal_ipa');
  assert.equal(catalogDocs.get('cerv_erdinger')?.gpc, 'Mambo > Bebidas > Cervejas Especiais');

  // SKU manual_override 100% intacto
  assert.equal(catalogDocs.get('cam_85_100_400_g')?.product_type_key, 'vinhos_e_espumantes__vinho');
  assert.equal(catalogDocs.get('cam_85_100_400_g')?.manual_override, true);

  // Órfãos removidos, mas vinhos_e_espumantes__vinho mantido pois ainda há 1 SKU manual apontando
  assert.ok(result.removedOrphanLegacyNodes.includes('carnes_bovinas__carne_bovina'));
  assert.ok(result.removedOrphanLegacyNodes.includes('cervejas__cerveja'));
  assert.ok(result.keptLegacyNodes.includes('vinhos_e_espumantes__vinho'));
});

test('GET /api/admin/taxonomy/criteria-markdown respeita Bearer + RBAC super_admin e exporta Markdown completo com prompts e 11 macros', async () => {
  const taxonomyStore = createInMemoryTaxonomyStore({
    nodes: [
      {
        id: 'carnes_bovinas__file_mignon',
        product_type_key: 'carnes_bovinas__file_mignon',
        produto_generico: 'Filé Mignon Bovino',
        product_type_label: 'Filé Mignon Bovino',
        categoria_macro: 'Carnes, aves e pescados',
        subcategoria: 'Carnes Bovinas',
        onde_guardamos_efetivo: 'Geladeira',
        dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
        search_aliases: ['file mignon', 'medalhao de file mignon'],
        mapped_store_categories: {
          mambo: ['Açougue > Carnes Bovinas'],
          paodeacucar: ['Carnes e Aves'],
          stmarche: ['Açougue > Bovinos'],
          naturaldaterra: ['Açougue > Carnes'],
        },
      },
    ],
  });
  const treeStore = createInMemoryTreeStore([
    {
      id: 'mambo',
      rede_slug: 'mambo',
      rede_nome: 'Mambo',
      platform: 'vtex',
      source_url: 'https://www.mambo.com.br/api/catalog_system/pub/category/tree/3',
      status: 'ok',
      total_paths: 1,
      total_departments: 1,
      paths: ['Açougue > Carnes Bovinas'],
      tree: [{ id: '1', name: 'Açougue', slug: 'acougue', path: 'Açougue', level: 1 }],
      error_message: null,
      last_sync_attempt_at: '2026-06-01T00:00:00.000Z',
      created_at: '2026-06-01T00:00:00.000Z',
      updated_at: '2026-06-01T00:00:00.000Z',
    },
  ]);

  await withServer(
    (app) => {
      app.use(
        '/api/admin',
        createAdminTaxonomyCommercialRouter({
          taxonomyStore,
          treeStore,
          apiToken: 'recompra-secret-token',
          listAdminUsers: async () => [
            { email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true },
            { email: 'viewer@recompra.app', role: 'viewer', active: true },
          ],
        }),
      );
    },
    async (baseUrl) => {
    const noAuth = await fetch(`${baseUrl}/api/admin/taxonomy/criteria-markdown`);
    assert.equal(noAuth.status, 401);

    const viewerDenied = await fetch(`${baseUrl}/api/admin/taxonomy/criteria-markdown`, {
      headers: {
        Authorization: 'Bearer recompra-secret-token',
        'x-admin-email': 'viewer@recompra.app',
      },
    });
    assert.equal(viewerDenied.status, 403);

    const okRes = await fetch(`${baseUrl}/api/admin/taxonomy/criteria-markdown`, {
      headers: {
        Authorization: 'Bearer recompra-secret-token',
        'x-admin-email': 'LuisCapuano@gmail.com',
      },
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as {
      ok: boolean;
      filename: string;
      model: string;
      exported_at: string;
      total_nodes: number;
      markdown: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.filename, 'recompra-criterios-taxonomia-ia.md');
    assert.equal(body.model, 'gemini-3.5-flash-lite');
    assert.equal(body.total_nodes, 1);

    // Verifica as 4 seções obrigatórias no Markdown gerado
    assert.ok(body.markdown.includes('## 1. Metadados da Exportação'));
    assert.ok(body.markdown.includes('gemini-3.5-flash-lite'));
    assert.ok(body.markdown.includes('## 2. Prompts Ativos de IA'));
    assert.ok(body.markdown.includes('Prompt de Classificação de SKUs'));
    assert.ok(body.markdown.includes('Prompt de Enriquecimento Estrutural Multi-Rede'));
    assert.ok(body.markdown.includes('## 3. Regras Comerciais, Desambiguação e Travas de Governança'));
    assert.ok(body.markdown.includes('## 4. Catálogo Completo de Nós Canônicos Ativos (11 Categorias Macro)'));
    assert.ok(body.markdown.includes('### Carnes, aves e pescados'));
    assert.ok(body.markdown.includes('### Bebidas'));
    assert.ok(body.markdown.includes('`carnes_bovinas__file_mignon`'));
    assert.ok(body.markdown.includes('Açougue > Carnes Bovinas'));
    assert.ok(body.markdown.includes('medalhao de file mignon'));
  });

  // Validação direta da função pura buildTaxonomyCriteriaMarkdown
  const mdDirect = buildTaxonomyCriteriaMarkdown({
    nodes: await loadHydratedTaxonomyCommercialNodes({ taxonomyStore }),
    exportedAt: '2026-12-04T12:00:00.000Z',
  });
  assert.ok(mdDirect.includes('2026-12-04T12:00:00.000Z'));
});

test('Coletor GPA (paodeacucar) expande recursivamente subníveis 2 e 3, consolida cache_4_redes/supermarket_depara e habilita mapeamento nível 2/3 na Taxonomia Mestre', async () => {
  // 1. Expansão recursiva via API JSON (`subCategory` singular + `subCategories` + `children`) limitada ao nível 3
  const apiTree = parseGpaCategoryTreePayload({
    content: [
      {
        id: 12001,
        name: 'Alimentos',
        subCategory: [
          {
            id: 12013,
            name: 'Carnes e Aves',
            subCategory: [
              {
                id: 12066,
                name: 'Bovinos',
                subCategory: [{ id: 12296, name: 'Nível 4 Ignorado' }],
              },
            ],
          },
          {
            id: 12020,
            name: 'Hortifrúti',
            subCategories: [{ id: 12080, name: 'Legumes' }],
          },
          {
            id: 12030,
            name: 'Congelados',
            children: [{ id: 12090, name: 'Pratos Prontos' }],
          },
        ],
      },
      {
        id: 12004,
        name: 'Bebidas',
        subCategory: [{ id: 12040, name: 'Vinhos' }],
      },
    ],
  });

  const apiPaths = flattenStoreCategoryPaths(apiTree);
  assert.deepEqual(apiPaths, [
    'Alimentos',
    'Alimentos > Carnes e Aves',
    'Alimentos > Carnes e Aves > Bovinos',
    'Alimentos > Congelados',
    'Alimentos > Congelados > Pratos Prontos',
    'Alimentos > Hortifrúti',
    'Alimentos > Hortifrúti > Legumes',
    'Bebidas',
    'Bebidas > Vinhos',
  ]);
  assert.ok(!apiPaths.some((p) => p.includes('Nível 4 Ignorado')));

  // Verifica id, name, slug, path e level preservados
  const alimentosNode = apiTree.find((n) => n.name === 'Alimentos');
  assert.equal(alimentosNode?.id, '12001');
  assert.equal(alimentosNode?.level, 1);
  assert.equal(alimentosNode?.slug, 'alimentos');
  const carnesNode = alimentosNode?.children?.find((n) => n.name === 'Carnes e Aves');
  assert.equal(carnesNode?.id, '12013');
  assert.equal(carnesNode?.level, 2);
  assert.equal(carnesNode?.path, 'Alimentos > Carnes e Aves');
  const bovinosNode = carnesNode?.children?.find((n) => n.name === 'Bovinos');
  assert.equal(bovinosNode?.id, '12066');
  assert.equal(bovinosNode?.level, 3);
  assert.equal(bovinosNode?.path, 'Alimentos > Carnes e Aves > Bovinos');

  // 2. HTML Next.js (`layoutProps.categories` real do Pão de Açúcar com `subCategory`) preserva IDs e nível 3
  const nextHtml = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      initialProps: {
        layoutProps: {
          categories: [
            {
              id: 12001,
              name: 'Alimentos',
              subCategory: [
                {
                  id: 12013,
                  name: 'Açougue',
                  subCategory: [
                    {
                      id: 12066,
                      name: 'Carnes',
                      subCategory: [{ id: 12296, name: 'Carne Bovina Nivel 4' }],
                    },
                  ],
                },
              ],
            },
            {
              id: 12004,
              name: 'Bebidas',
              subCategory: [{ id: 12040, name: 'Vinhos' }],
            },
          ],
        },
      },
    },
  })}</script></body></html>`;

  const htmlTree = parsePublicMenuHtmlCategories(nextHtml);
  const htmlPaths = flattenStoreCategoryPaths(htmlTree);
  assert.deepEqual(htmlPaths, [
    'Alimentos',
    'Alimentos > Açougue',
    'Alimentos > Açougue > Carnes',
    'Bebidas',
    'Bebidas > Vinhos',
  ]);
  assert.equal(htmlTree[0]?.id, '12001');
  assert.equal(htmlTree[0]?.children?.[0]?.children?.[0]?.id, '12066');

  // 3. Consolidação de trilhas reais da GPA em `market_price_cache` (formato aninhado `paoDeAcucar`) + `supermarket_depara`
  const extracted = extractInternalPathsFromCatalogAndCache({
    catalogDocs: [],
    cacheDocs: [
      {
        id: 'q_vinho_tinto_cep_04711030',
        paoDeAcucar: {
          store: 'paoDeAcucar',
          storeLabel: 'Pão de Açúcar',
          store_category_path: 'Pão de Açúcar > Bebidas > Vinhos > Vinhos Tintos',
        },
        mambo: {
          store: 'mambo',
          store_category_path: 'Mambo > Adega > Vinho Tinto',
        },
      },
    ],
    deparaDocs: [
      {
        id: 'pao_de_acucar__lasanha_bolonhesa',
        rede: 'Pão de Açúcar',
        store_category_path: 'Alimentos > Congelados > Pratos Prontos',
      },
      {
        id: 'pao_de_acucar__duplicado',
        rede_slug: 'paodeacucar',
        store_category_path: 'Alimentos > Congelados > Pratos Prontos',
      },
    ],
  });

  assert.ok(extracted.paodeacucar?.includes('Bebidas > Vinhos > Vinhos Tintos'));
  assert.ok(extracted.paodeacucar?.includes('Alimentos > Congelados > Pratos Prontos'));
  assert.ok(extracted.mambo?.includes('Adega > Vinho Tinto'));

  // 4. Sincronização exclusiva de `paodeacucar` consolida API + histórico interno e preserva nós já enriquecidos
  //    até que `Reprocessar Todos com IA` (`force: true`) mapeie para os corredores nível 2/3 da GPA
  const treeStore = createInMemoryTreeStore();
  const mockFetch: FetchLike = async (input) => {
    const url = String(input);
    if (url.includes('categories/ecom')) {
      const payload = JSON.stringify({
        content: [
          {
            id: 12001,
            name: 'Alimentos',
            subCategory: [
              {
                id: 12013,
                name: 'Carnes e Aves',
                subCategory: [{ id: 12066, name: 'Bovinos' }],
              },
              {
                id: 12020,
                name: 'Hortifrúti',
                subCategory: [{ id: 12080, name: 'Legumes' }],
              },
            ],
          },
          {
            id: 12004,
            name: 'Bebidas',
            subCategory: [{ id: 12040, name: 'Vinhos' }],
          },
        ],
      });
      return {
        ok: true,
        status: 200,
        json: async () => JSON.parse(payload),
        text: async () => payload,
      };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => 'Not Found' };
  };

  const syncRes = await syncAllStoreCategoryTrees({
    store: treeStore,
    networkSlugs: ['paodeacucar'],
    fetchFn: mockFetch,
    internalPathsReader: {
      async readInternalPathsByNetwork() {
        return { paodeacucar: extracted.paodeacucar ?? [] };
      },
    },
    delayBetweenNetworksMs: 0,
    delayBetweenEndpointsMs: 0,
  });

  assert.equal(syncRes.succeeded, 1);
  const savedPda = await treeStore.getTree('paodeacucar');
  assert.equal(savedPda?.status, 'ok');
  assert.ok((savedPda?.internal_history_paths_count ?? 0) >= 3);
  assert.ok(savedPda?.paths.includes('Alimentos > Carnes e Aves > Bovinos'));
  assert.ok(savedPda?.paths.includes('Alimentos > Hortifrúti > Legumes'));
  assert.ok(savedPda?.paths.includes('Alimentos > Congelados > Pratos Prontos'));
  assert.ok(savedPda?.paths.includes('Bebidas > Vinhos > Vinhos Tintos'));

  // Reprocessar Todos com IA (`force: true`) recebe os corredores nível 2/3 do Pão de Açúcar e preserva manual_override
  const taxonomyStore = createInMemoryTaxonomyStore({
    nodes: [
      {
        id: 'carnes_bovinas__file_mignon',
        product_type_key: 'carnes_bovinas__file_mignon',
        produto_generico: 'Filé Mignon',
        product_type_label: 'Filé Mignon',
        categoria_macro: 'Carnes, aves e pescados',
        subcategoria: 'Carnes bovinas',
        onde_guardamos_efetivo: 'Geladeira',
        mapped_store_categories: {
          mambo: ['Carnes e Aves > Bovinos'],
          paodeacucar: ['Alimentos'],
          stmarche: [],
          naturaldaterra: [],
        },
        search_aliases: ['file mignon'],
        dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
        commercial_enriched_at: '2026-06-01T00:00:00.000Z',
      },
      {
        id: 'vinhos_e_espumantes__vinho_tinto',
        product_type_key: 'vinhos_e_espumantes__vinho_tinto',
        produto_generico: 'Vinho Tinto',
        product_type_label: 'Vinho Tinto',
        categoria_macro: 'Bebidas',
        subcategoria: 'Vinhos e espumantes',
        onde_guardamos_efetivo: 'Despensa',
        mapped_store_categories: {
          mambo: [],
          paodeacucar: ['Bebidas > Vinhos'],
          stmarche: [],
          naturaldaterra: [],
        },
        search_aliases: ['vinho tinto manual'],
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
        manual_commercial_override: true,
      },
    ],
  });

  const observedPdaCandidates: string[] = [];
  const forceResult = await runTaxonomyCommercialEnrichmentBatch(
    { limit: 10, offset: 0, force: true },
    {
      taxonomyStore,
      treeStore,
      aiEnrichFn: async ({ candidatePathsByNetwork }) => {
        observedPdaCandidates.push(...(candidatePathsByNetwork.paodeacucar ?? []));
        return {
          mapped_store_categories: {
            mambo: ['Carnes e Aves > Bovinos'],
            paodeacucar: ['Alimentos > Carnes e Aves > Bovinos'],
            stmarche: [],
            naturaldaterra: [],
          },
          search_aliases: ['file mignon bovino'],
          dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
        };
      },
    },
  );

  assert.equal(forceResult.stats.enriched, 1);
  assert.equal(forceResult.stats.preservedManual, 1);
  assert.ok(observedPdaCandidates.includes('Alimentos > Carnes e Aves > Bovinos'));
  const fileNode = await taxonomyStore.getTaxonomyNode('carnes_bovinas__file_mignon');
  assert.deepEqual(fileNode?.mapped_store_categories?.paodeacucar, [
    'Alimentos > Carnes e Aves > Bovinos',
  ]);
  const vinhoManual = await taxonomyStore.getTaxonomyNode('vinhos_e_espumantes__vinho_tinto');
  assert.deepEqual(vinhoManual?.search_aliases, ['vinho tinto manual']);
});

test('Higienização cirúrgica da Taxonomia Mestre: fusão idempotente de 4 nós obsoletos, correção dimensional, limpeza de aliases e endurecimento dos prompts IA', async () => {
  // 1. Validação dimensional: bloqueia PER_VOLUME para molhos pastosos e frutas congeladas, mantém para líquidos
  assert.equal(
    isNonLiquidVolumeDisallowedNode({
      product_type_key: 'molhos_e_temperos__ketchup',
      produto_generico: 'Ketchup',
    }),
    true,
  );
  assert.equal(
    isNonLiquidVolumeDisallowedNode({
      product_type_key: 'molhos_e_temperos__maionese',
      produto_generico: 'Maionese',
    }),
    true,
  );
  assert.equal(
    isNonLiquidVolumeDisallowedNode({
      product_type_key: 'sucos__suco_de_laranja',
      produto_generico: 'Suco de Laranja',
      categoria_macro: 'Bebidas',
    }),
    false,
  );

  assert.deepEqual(
    sanitizeDimensionalProfile(
      { price_basis: 'PER_VOLUME', unit: 'L', typical_unit_weight_kg: 0.4 },
      { product_type_key: 'molhos_e_temperos__ketchup', produto_generico: 'Ketchup' },
    ),
    {
      price_basis: 'PER_PACK',
      unit: 'kg',
      typical_unit_weight_kg: 0.4,
      typical_net_quantity_base: 0.4,
      base_unit: 'kg',
    },
  );
  assert.deepEqual(
    sanitizeDimensionalProfile(
      { pricing_basis: 'PER_VOLUME', canonical_unit: 'L' },
      { product_type_key: 'molhos_e_temperos__molho_pesto', produto_generico: 'Molho Pesto' },
    ),
    {
      price_basis: 'PER_PACK',
      unit: 'kg',
      typical_unit_weight_kg: 0.19,
      typical_net_quantity_base: 0.19,
      base_unit: 'kg',
    },
  );
  assert.deepEqual(
    sanitizeDimensionalProfile(
      { price_basis: 'PER_VOLUME', unit: 'L', typical_unit_weight_kg: 1 },
      { product_type_key: 'leites__leite', produto_generico: 'Leite', categoria_macro: 'Frios e laticínios' },
    ),
    { price_basis: 'PER_VOLUME', unit: 'L', typical_unit_weight_kg: 1, base_unit: 'l' },
  );

  // 2. Sanitização de search_aliases: remove abreviações truncadas/typos, marcas e sinônimos genéricos colidentes
  assert.deepEqual(
    sanitizeSearchAliases(['multiuso', 'vege', 'Veja', 'limpa tudo'], 'Limpador Multiuso', {
      productTypeKey: 'limpadores_multiuso__limpador_multiuso',
    }),
    ['multiuso', 'limpa tudo'],
  );
  assert.deepEqual(
    sanitizeSearchAliases(
      ['mussarela', 'mela', 'queijo fatiado', 'mussarela fatiada'],
      'Queijo Mussarela',
      { productTypeKey: 'queijos__queijo_mussarela' },
    ),
    ['mussarela', 'mussarela fatiada'],
  );
  assert.deepEqual(
    sanitizeSearchAliases(
      ['shake proteico', 'mitky proteico', 'whey ready to drink'],
      'Bebida Proteica',
      { productTypeKey: 'bebidas_proteicas__bebida_proteica' },
    ),
    ['shake proteico', 'whey ready to drink'],
  );

  // 3. Endurecimento dos prompts IA (classificação SKU + enriquecimento comercial)
  const curationPrompt = buildCurationSystemInstruction();
  assert.ok(curationPrompt.includes('ABSTRAÇÃO CANÔNICA'));
  assert.ok(curationPrompt.includes('molhos_e_temperos__tempero_condimento'));
  assert.ok(curationPrompt.includes('frutas__banana_nanica'));
  assert.ok(curationPrompt.includes('frutas_citricas__limao_taiti'));

  const enrichPrompt = buildCommercialEnrichmentSystemInstruction();
  assert.ok(enrichPrompt.includes('2 a 5 termos reais'));
  assert.ok(enrichPrompt.includes('queijo fatiado'));
  assert.ok(enrichPrompt.includes('PER_VOLUME'));
  assert.ok(enrichPrompt.includes('molhos cremosos/pastosos'));
  assert.ok(enrichPrompt.includes('ABSTRAÇÃO CANÔNICA'));

  // 4. Redirecionamento automático de nós obsoletos em constrainAiCurationSuggestion
  const redirected = constrainAiCurationSuggestion(
    {
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Molhos e Temperos',
      produto_generico: 'Fé em Pó do Ben',
      onde_guardamos_efetivo: 'Despensa/Armário',
    },
    {
      id: 'sku_fe_em_po',
      descricao: 'FE EM PO DO BEN 100G',
      subcategoriesByMacro: {
        'Frios e laticínios': ['Queijos'],
        'Despensa e mercearia': ['Molhos e Temperos'],
        Bebidas: ['Vinhos e Espumantes'],
        Hortifrúti: ['Frutas', 'Frutas Cítricas'],
        'Padaria e café da manhã': ['Pães'],
        'Carnes, aves e pescados': ['Carnes Bovinas'],
        'Congelados e pratos prontos': ['Frutas e Polpas Congeladas'],
        'Limpeza e lavanderia': ['Limpadores Multiuso'],
        'Higiene e beleza': ['Sabonetes'],
        Pet: ['Rações'],
        'Casa e utilidades': ['Descartáveis'],
      },
    },
  );
  assert.equal(redirected.product_type_key, 'molhos_e_temperos__tempero_condimento');
  assert.equal(redirected.produto_generico, 'Tempero / Condimento');

  // 5. Migração idempotente runTaxonomyHygieneMigration (fusão 4 nós + SKUs + gpc preservado + dimensional + aliases)
  const catalogMap = new Map<string, Record<string, unknown> & { id: string }>([
    [
      'cam_85_100_400_g',
      {
        id: 'cam_85_100_400_g',
        descricao: 'VINHO TINTO RESERVA 750ML',
        product_type_key: 'vinhos_e_espumantes__vinho',
        produto_generico: 'Vinho',
        gpc: 'Mambo > Adega > Vinhos',
        manual_override: true,
      },
    ],
    [
      'bananananicakg',
      {
        id: 'bananananicakg',
        descricao: 'BANANA NANICA KG',
        product_type_key: 'frutas__banana',
        produto_generico: 'Banana',
        gpc: 'St. Marche > Hortifrúti > Frutas',
        manual_override: false,
      },
    ],
    [
      'limao_tahiti_kg',
      {
        id: 'limao_tahiti_kg',
        descricao: 'LIMAO TAHITI KG',
        product_type_key: 'frutas_citricas__limao',
        produto_generico: 'Limão',
        gpc: 'Pão de Açúcar > Hortifrúti > Cítricos',
        manual_override: false,
      },
    ],
    [
      'fe_em_po_do_ben_100_g',
      {
        id: 'fe_em_po_do_ben_100_g',
        descricao: 'FE EM PO DO BEN 100G',
        product_type_key: 'molhos_e_temperos__fe_em_po_do_ben',
        produto_generico: 'Fé em Pó do Ben',
        gpc: 'Mambo > Mercearia > Temperos',
        manual_override: false,
      },
    ],
  ]);

  const taxonomyMap = new Map<string, ProductTaxonomyNodeDoc>([
    [
      'vinhos_e_espumantes__vinho',
      {
        id: 'vinhos_e_espumantes__vinho',
        product_type_key: 'vinhos_e_espumantes__vinho',
        produto_generico: 'Vinho',
        product_type_label: 'Vinho',
        categoria_macro: 'Bebidas',
        subcategoria: 'Vinhos e Espumantes',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
    ],
    [
      'vinhos_e_espumantes__vinho_tinto',
      {
        id: 'vinhos_e_espumantes__vinho_tinto',
        product_type_key: 'vinhos_e_espumantes__vinho_tinto',
        produto_generico: 'Vinho Tinto',
        product_type_label: 'Vinho Tinto',
        categoria_macro: 'Bebidas',
        subcategoria: 'Vinhos e Espumantes',
        onde_guardamos_efetivo: 'Despensa/Armário',
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L', typical_unit_weight_kg: 0.75 },
      },
    ],
    [
      'frutas__banana',
      {
        id: 'frutas__banana',
        product_type_key: 'frutas__banana',
        produto_generico: 'Banana',
        product_type_label: 'Banana',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
      },
    ],
    [
      'frutas__banana_nanica',
      {
        id: 'frutas__banana_nanica',
        product_type_key: 'frutas__banana_nanica',
        produto_generico: 'Banana Nanica',
        product_type_label: 'Banana Nanica',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
      },
    ],
    [
      'frutas_citricas__limao',
      {
        id: 'frutas_citricas__limao',
        product_type_key: 'frutas_citricas__limao',
        produto_generico: 'Limão',
        product_type_label: 'Limão',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas Cítricas',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
      },
    ],
    [
      'frutas_citricas__limao_taiti',
      {
        id: 'frutas_citricas__limao_taiti',
        product_type_key: 'frutas_citricas__limao_taiti',
        produto_generico: 'Limão Taiti',
        product_type_label: 'Limão Taiti',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas Cítricas',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
      },
    ],
    [
      'molhos_e_temperos__fe_em_po_do_ben',
      {
        id: 'molhos_e_temperos__fe_em_po_do_ben',
        product_type_key: 'molhos_e_temperos__fe_em_po_do_ben',
        produto_generico: 'Fé em Pó do Ben',
        product_type_label: 'Fé em Pó do Ben',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Molhos e Temperos',
        onde_guardamos_efetivo: 'Despensa/Armário',
        mapped_store_categories: {
          mambo: ['Mercearia > Temperos e Condimentos'],
          paodeacucar: [],
          stmarche: [],
          naturaldaterra: [],
        },
      },
    ],
    [
      'molhos_e_temperos__ketchup',
      {
        id: 'molhos_e_temperos__ketchup',
        product_type_key: 'molhos_e_temperos__ketchup',
        produto_generico: 'Ketchup',
        product_type_label: 'Ketchup',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Molhos e Temperos',
        onde_guardamos_efetivo: 'Despensa/Armário',
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L', typical_unit_weight_kg: 0.4 },
        search_aliases: ['catchup', 'ketup', 'molho de tomate temperado'],
      },
    ],
    [
      'molhos_e_temperos__mostarda',
      {
        id: 'molhos_e_temperos__mostarda',
        product_type_key: 'molhos_e_temperos__mostarda',
        produto_generico: 'Mostarda',
        product_type_label: 'Mostarda',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Molhos e Temperos',
        onde_guardamos_efetivo: 'Despensa/Armário',
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L', typical_unit_weight_kg: 0.2 },
      },
    ],
    [
      'molhos_e_temperos__molho_pesto',
      {
        id: 'molhos_e_temperos__molho_pesto',
        product_type_key: 'molhos_e_temperos__molho_pesto',
        produto_generico: 'Molho Pesto',
        product_type_label: 'Molho Pesto',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Molhos e Temperos',
        onde_guardamos_efetivo: 'Despensa/Armário',
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L', typical_unit_weight_kg: 0.19 },
      },
    ],
    [
      'frutas_e_polpas_congeladas__mirtilo_congelado',
      {
        id: 'frutas_e_polpas_congeladas__mirtilo_congelado',
        product_type_key: 'frutas_e_polpas_congeladas__mirtilo_congelado',
        produto_generico: 'Mirtilo Congelado',
        product_type_label: 'Mirtilo Congelado',
        categoria_macro: 'Congelados e pratos prontos',
        subcategoria: 'Frutas e Polpas Congeladas',
        onde_guardamos_efetivo: 'Freezer',
        dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.3 },
      },
    ],
    [
      'queijos__queijo_mussarela',
      {
        id: 'queijos__queijo_mussarela',
        product_type_key: 'queijos__queijo_mussarela',
        produto_generico: 'Queijo Mussarela',
        product_type_label: 'Queijo Mussarela',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Queijos',
        onde_guardamos_efetivo: 'Geladeira',
        search_aliases: ['mussarela', 'mela', 'queijo fatiado', 'mussarela fatiada'],
      },
    ],
  ]);

  const migrationStore: LegacySpecializedMigrationStore = {
    async listCatalogDocs() {
      return Array.from(catalogMap.values()).map((d) => ({ ...d }));
    },
    async updateCatalogDoc(docId, patch) {
      const prev = catalogMap.get(docId) ?? { id: docId };
      catalogMap.set(docId, { ...prev, ...patch, id: docId });
    },
    async listTaxonomyDocs() {
      return Array.from(taxonomyMap.values()).map((d) => ({ ...d }));
    },
    async saveTaxonomyDoc(docId, data) {
      const prev = taxonomyMap.get(docId);
      taxonomyMap.set(docId, { ...(prev ?? {}), ...data, id: docId } as ProductTaxonomyNodeDoc);
    },
    async deleteTaxonomyDoc(docId) {
      taxonomyMap.delete(docId);
    },
  };

  const versionBefore = getCommercialRulesCacheVersion();
  const run1 = await runTaxonomyHygieneMigration({ store: migrationStore });
  assert.equal(run1.deletedObsoleteNodes.length, 4);
  assert.equal(run1.updatedSkus.length, 4);
  assert.equal(run1.fixedDimensionalProfiles.length, 4);
  assert.equal(run1.cleanedAliasNodes.length, 2);
  assert.ok(run1.cacheVersion > versionBefore);

  // Verifica SKUs atualizados com campo `gpc` intacto e 0 nós obsoletos remanescentes
  assert.equal(catalogMap.get('cam_85_100_400_g')?.product_type_key, 'vinhos_e_espumantes__vinho_tinto');
  assert.equal(catalogMap.get('cam_85_100_400_g')?.gpc, 'Mambo > Adega > Vinhos');
  assert.equal(catalogMap.get('bananananicakg')?.product_type_key, 'frutas__banana_nanica');
  assert.equal(catalogMap.get('limao_tahiti_kg')?.product_type_key, 'frutas_citricas__limao_taiti');
  assert.equal(
    catalogMap.get('fe_em_po_do_ben_100_g')?.product_type_key,
    'molhos_e_temperos__tempero_condimento',
  );
  assert.equal(catalogMap.get('fe_em_po_do_ben_100_g')?.gpc, 'Mambo > Mercearia > Temperos');

  assert.equal(taxonomyMap.has('vinhos_e_espumantes__vinho'), false);
  assert.equal(taxonomyMap.has('frutas__banana'), false);
  assert.equal(taxonomyMap.has('frutas_citricas__limao'), false);
  assert.equal(taxonomyMap.has('molhos_e_temperos__fe_em_po_do_ben'), false);
  assert.equal(taxonomyMap.has('molhos_e_temperos__tempero_condimento'), true);
  assert.deepEqual(
    taxonomyMap.get('molhos_e_temperos__tempero_condimento')?.mapped_store_categories?.mambo,
    ['Mercearia > Temperos e Condimentos'],
  );

  // Perfis dimensionais corrigidos
  assert.deepEqual(taxonomyMap.get('molhos_e_temperos__ketchup')?.dimensional_profile, {
    price_basis: 'PER_PACK',
    unit: 'kg',
    typical_unit_weight_kg: 0.4,
  });
  assert.deepEqual(taxonomyMap.get('molhos_e_temperos__mostarda')?.dimensional_profile, {
    price_basis: 'PER_PACK',
    unit: 'kg',
    typical_unit_weight_kg: 0.2,
  });
  assert.deepEqual(taxonomyMap.get('molhos_e_temperos__molho_pesto')?.dimensional_profile, {
    price_basis: 'PER_PACK',
    unit: 'kg',
    typical_unit_weight_kg: 0.19,
  });
  assert.deepEqual(
    taxonomyMap.get('frutas_e_polpas_congeladas__mirtilo_congelado')?.dimensional_profile,
    {
      price_basis: 'PER_PACK',
      unit: 'kg',
      typical_unit_weight_kg: 0.3,
    },
  );
  assert.deepEqual(taxonomyMap.get('molhos_e_temperos__ketchup')?.search_aliases, [
    'catchup',
    'molho de tomate temperado',
  ]);
  assert.deepEqual(taxonomyMap.get('queijos__queijo_mussarela')?.search_aliases, [
    'mussarela',
    'mussarela fatiada',
  ]);

  // Idempotência: segunda execução deve resultar em zero alterações
  const run2 = await runTaxonomyHygieneMigration({ store: migrationStore });
  assert.equal(run2.totalChanges, 0);

  // 6. GET /api/taxonomy/commercial-rules retorna Cache-Control: no-store e taxonomia limpa
  const mobileTaxonomyStore = createInMemoryTaxonomyStore({
    nodes: Array.from(taxonomyMap.values()),
  });
  const app = express();
  app.use(
    '/api/taxonomy',
    createMobileTaxonomyCommercialRouter({
      taxonomyStore: mobileTaxonomyStore,
      treeStore: createInMemoryTreeStore(),
      apiToken: 'mobile-secret-token',
    }),
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/taxonomy/commercial-rules`, {
      headers: { Authorization: 'Bearer mobile-secret-token' },
    });
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('cache-control') ?? '').includes('private'));
    assert.ok((res.headers.get('cache-control') ?? '').includes('max-age=300'));
    const etag = res.headers.get('etag');
    assert.ok(etag && etag.length > 4);
    const res304 = await fetch(`http://127.0.0.1:${port}/api/taxonomy/commercial-rules`, {
      headers: { Authorization: 'Bearer mobile-secret-token', 'If-None-Match': etag },
    });
    assert.equal(res304.status, 304);
    const body = (await res.json()) as {
      ok: boolean;
      taxonomy: Array<{
        product_type_key: string;
        dimensional_profile?: { price_basis: string; unit: string; typical_unit_weight_kg?: number };
      }>;
    };
    assert.equal(body.ok, true);
    assert.equal(
      body.taxonomy.find((n) => n.product_type_key === 'vinhos_e_espumantes__vinho'),
      undefined,
    );
    assert.equal(
      body.taxonomy.find((n) => n.product_type_key === 'molhos_e_temperos__fe_em_po_do_ben'),
      undefined,
    );
    assert.deepEqual(
      body.taxonomy.find((n) => n.product_type_key === 'molhos_e_temperos__ketchup')
        ?.dimensional_profile,
      {
        price_basis: 'PER_PACK',
        unit: 'kg',
        typical_unit_weight_kg: 0.4,
        typical_net_quantity_base: 0.4,
        base_unit: 'kg',
      },
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('whitelist guard: incorporateMappedStoreCategoryIntoTaxonomyNode não cria nó novo quando !existing mesmo com nodeMetadata', async () => {
  const taxonomyStore = createInMemoryTaxonomyStore({
    nodes: [
      {
        id: 'iogurtes__iogurte',
        product_type_key: 'iogurtes__iogurte',
        produto_generico: 'Iogurte',
        product_type_label: 'Iogurte',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Iogurtes',
        onde_guardamos_efetivo: 'Geladeira',
        mapped_store_categories: { mambo: ['Laticínios > Iogurtes'] },
      },
    ],
  });

  const missingResult = await incorporateMappedStoreCategoryIntoTaxonomyNode(
    {
      productTypeKey: 'subcategoria_inventada__produto_novo',
      networkSlug: 'mambo',
      storeCategoryPath: 'Mambo > Mercearia > Inventado',
      nodeMetadata: {
        produto_generico: 'Produto Novo',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Subcategoria Inventada',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
    },
    { taxonomyStore },
  );
  assert.equal(missingResult.incorporated, false);
  assert.equal(missingResult.reason, 'node_not_found');
  assert.equal(await taxonomyStore.getTaxonomyNode('subcategoria_inventada__produto_novo'), null);
  assert.equal((await taxonomyStore.listTaxonomyNodes()).length, 1);

  const existingResult = await incorporateMappedStoreCategoryIntoTaxonomyNode(
    {
      productTypeKey: 'iogurtes__iogurte',
      networkSlug: 'paodeacucar',
      storeCategoryPath: 'Pão de Açúcar > Laticínios > Iogurtes',
    },
    { taxonomyStore },
  );
  assert.equal(existingResult.incorporated, true);
  const updated = await taxonomyStore.getTaxonomyNode('iogurtes__iogurte');
  assert.deepEqual(updated?.mapped_store_categories?.paodeacucar, ['Laticínios > Iogurtes']);
});

test('Fase 2 (Bloco 4) — buildCommercialEnrichmentResponseSchema inclui negative_keywords, Regra 4 alinhada e batch persiste negative_keywords', async () => {
  const schema = buildCommercialEnrichmentResponseSchema(['mambo'], {
    mapDepartments: false,
    generateAliases: true,
    generateDimensional: true,
  });
  assert.ok(schema.required.includes('negative_keywords'));
  assert.ok(schema.properties.negative_keywords);

  const instruction = buildCommercialEnrichmentSystemInstruction({
    mapDepartments: false,
    generateAliases: true,
    generateDimensional: true,
  });
  assert.match(instruction, /negative_keywords/);
  assert.ok(instruction.includes('carnes_bovinas__picanha'));
  assert.ok(instruction.includes('vinhos_e_espumantes__vinho_rose'));
  assert.ok(instruction.includes('cervejas__cerveja_trigo_weiss_witbier'));
  assert.ok(instruction.includes('destilados_e_drinks__destilado'));
  assert.ok(!instruction.includes('carnes_bovinas__cortes_churrasco'));

  const savedNodes = new Map<string, ProductTaxonomyNodeDoc>();
  const seedNode: ProductTaxonomyNodeDoc = {
    id: 'legumes__cebola',
    product_type_key: 'legumes__cebola',
    produto_generico: 'Cebola',
    product_type_label: 'Cebola',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
  };
  savedNodes.set(seedNode.id, seedNode);

  const taxonomyStore: ProductTaxonomyStore = {
    async listTaxonomyNodes() {
      return Array.from(savedNodes.values());
    },
    async getTaxonomyNode(docId) {
      return savedNodes.get(docId) ?? null;
    },
    async saveTaxonomyNode(docId, data) {
      const prev = savedNodes.get(docId);
      savedNodes.set(docId, {
        ...(prev ?? seedNode),
        ...(data as Partial<ProductTaxonomyNodeDoc>),
        id: docId,
      });
    },
    async listCatalogSummary() {
      return [];
    },
  };

  const treeStore: StoreCategoryTreeStore = {
    async listTrees() {
      return [];
    },
    async getTree() {
      return null;
    },
    async saveTree() {},
  };

  const aiEnrichFn: CommercialEnrichmentAiFn = async () => ({
    search_aliases: ['cebola nacional', 'cebola roxa'],
    negative_keywords: ['sopa', 'creme', 'caldo', 'tempero', 'desidratada'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
  });

  const batchRes = await runTaxonomyCommercialEnrichmentBatch(
    { onlyMissing: true, limit: 10, targetIds: ['legumes__cebola'] },
    { taxonomyStore, treeStore, aiEnrichFn },
  );
  assert.equal(batchRes.stats.enriched, 1, JSON.stringify(batchRes));
  const persisted = savedNodes.get('legumes__cebola');
  assert.deepEqual(persisted?.negative_keywords, [
    'sopa',
    'creme',
    'caldo',
    'tempero',
    'desidratada',
  ]);
});




