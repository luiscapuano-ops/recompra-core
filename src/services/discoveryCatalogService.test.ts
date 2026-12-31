import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import {
  buildDiscoveryCatalogPrompt,
  checkAndRunWeeklyDiscoveryCatalogRefresh,
  DISCOVERY_INTEREST_DEFINITIONS,
  DISCOVERY_INTEREST_IDS,
  filterExpiredDiscoveryItems,
  getBrtCalendarParts,
  getDiscoveryInterestDefinition,
  InMemoryDiscoveryCatalogStore,
  invalidateDiscoveryCatalogPublicCache,
  refreshAllDiscoveryCatalogs,
  refreshDiscoveryCatalogForInterest,
  sanitizeDiscoveryItem,
  selectInterestIdsDueForWeeklyRefresh,
  type DiscoveryCatalogItem,
  type DiscoveryPoolGeneratorFn,
} from './discoveryCatalogService.ts';
import {
  DISCOVERY_SHOWCASE_MODEL_ID,
  formatPackagingLabel,
  resolveSeasonalDiscoveryContext,
} from './discoveryShowcaseEngine.ts';
import {
  createAdminDiscoveryCatalogRouter,
  createPublicDiscoveryCatalogRouter,
} from '../functions/discoveryCatalogRoutes.ts';
import { OFFICIAL_STORAGE_LOCATIONS } from '../engines/taxonomy.ts';

async function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test('Discovery Catalog: 12 categorias oficiais e sanitização estrita contra product_taxonomy ativa', () => {
  assert.equal(DISCOVERY_INTEREST_IDS.length, 12);
  assert.equal(DISCOVERY_INTEREST_DEFINITIONS.length, 12);

  const activeTaxonomyKeys = new Set<string>([
    'queijos__queijo_minas_frescal',
    'vinhos_e_espumantes__vinho_tinto',
  ]);

  const validItem = sanitizeDiscoveryItem(
    {
      item_id: 'queijo_brie_artesanal',
      display_name: 'Queijo Brie Tradicional',
      search_query: 'queijo brie fatiado ou peca fresca',
      product_type_key: 'queijos__queijo_minas_frescal',
      slot_role: 'Queijo Macio',
      reason: 'Textura cremosa ideal para tábuas de queijos e vinhos.',
      note: 'Sirva em temperatura ambiente.',
      default_qty: 1,
      unit: 'UN',
      storage_location: 'Geladeira',
      contains_tags: ['lactose', 'origem_animal', 'invalida_xyz'],
      affinity_tags: ['gourmet', 'familia', 'outra_invalida'],
    },
    {
      interestId: 'queijos_frios',
      activeTaxonomyKeys,
      fallbackStorageLocation: 'Geladeira',
      index: 0,
      forceOrganic: true,
    },
  );

  assert.ok(validItem);
  assert.equal(validItem.product_type_key, 'queijos__queijo_minas_frescal');
  assert.equal(validItem.slot_role, 'queijo macio');
  assert.equal(validItem.storage_location, 'Geladeira');
  assert.ok(OFFICIAL_STORAGE_LOCATIONS.includes(validItem.storage_location));
  assert.deepEqual(validItem.contains_tags, ['lactose', 'origem_animal']);
  assert.deepEqual(validItem.affinity_tags, ['gourmet', 'familia']);
  assert.equal(validItem.search_query.split(' ').length <= 5, true);
  assert.equal(validItem.is_sponsored, false);

  // Chave inventada ou inativa em product_taxonomy DEVE ser coagida para null
  const inventedKeyItem = sanitizeDiscoveryItem(
    {
      display_name: 'Queijo Vegano de Castanha',
      search_query: 'queijo vegano castanha',
      product_type_key: 'queijos__chave_inventada_pela_ia',
      slot_role: 'queijo sem lactose',
      reason: 'Alternativa vegetal sem lactose.',
      default_qty: 1,
      unit: 'KG',
      storage_location: 'Outro', // proibido -> deve cair no fallback canônico
      contains_tags: [],
      affinity_tags: ['fitness', 'gourmet'],
    },
    {
      interestId: 'queijos_frios',
      activeTaxonomyKeys,
      fallbackStorageLocation: 'Geladeira',
      index: 1,
      forceOrganic: true,
    },
  );

  assert.ok(inventedKeyItem);
  assert.equal(inventedKeyItem.product_type_key, null);
  assert.equal(inventedKeyItem.unit, 'KG');
  assert.equal(inventedKeyItem.storage_location, 'Geladeira');
  assert.deepEqual(inventedKeyItem.contains_tags, []);
});

test('Discovery Catalog: prompt impõe curadoria primeiro (>=70%), proíbe product_type_key aproximado e repetição de "Orgânico"', () => {
  const { systemInstruction, userPrompt } = buildDiscoveryCatalogPrompt({
    definition: getDiscoveryInterestDefinition('churrasco_cortes'),
    taxonomySample: [
      {
        product_type_key: 'carnes_bovinas__picanha',
        label: 'Picanha',
        categoria_macro: 'Carnes',
        storage_location: 'Geladeira',
      },
    ],
    weekKey: '2026-W50',
  });

  // 1) Proibição absoluta de mapeamento aproximado
  assert.match(systemInstruction, /SEMANTICAMENTE IDÊNTICO/i);
  assert.match(systemInstruction, /saco_de_lixo/);
  assert.match(systemInstruction, /product_type_key:\s*null/);
  assert.match(userPrompt, /100% semanticamente idêntico/i);

  // 2) Curadoria primeiro, >=70% especialidades do tema, proibição de rotina/limpeza fora do tema
  assert.match(systemInstruction, /CURADORIA PRIMEIRO, TAXONOMIA DEPOIS/);
  assert.match(systemInstruction, /70%/);
  assert.match(systemInstruction, /detergente/);

  // 3) Sem ambiguidade de "opções orgânicas" e proibição de carimbar "Orgânico"
  assert.equal(/opções orgânicas/i.test(systemInstruction), false);
  assert.match(systemInstruction, /NUNCA carimbe "Orgânico"/);

  // 4) Alternativas de restrição fiéis ao tema
  assert.match(systemInstruction, /ALTERNATIVAS DE RESTRIÇÃO DENTRO DO PRÓPRIO TEMA/);
  assert.match(systemInstruction, /vinho ou espumante sem álcool/i);
});

test('Discovery Catalog: regeneração semanal preserva itens is_sponsored ativos e remove campanhas expiradas', async () => {
  invalidateDiscoveryCatalogPublicCache();
  const store = new InMemoryDiscoveryCatalogStore();
  store.activeTaxonomyNodes = [
    {
      product_type_key: 'vinhos_e_espumantes__vinho_tinto',
      label: 'Vinho Tinto',
      categoria_macro: 'Bebidas',
      storage_location: 'Despensa/Armário',
    },
  ];

  const now = new Date('2026-12-13T08:00:00.000Z'); // Domingo 05:00 BRT
  const activeSponsored: DiscoveryCatalogItem = {
    item_id: 'sponsored_malbec_natal',
    display_name: 'Vinho Tinto Malbec Reserva Especial',
    search_query: 'vinho tinto malbec reserva',
    product_type_key: 'vinhos_e_espumantes__vinho_tinto',
    slot_role: 'vinho tinto',
    reason: 'Destaque sazonal selecionado para festas.',
    note: 'Oferta de dezembro',
    default_qty: 1,
    unit: 'UN',
    storage_location: 'Despensa/Armário',
    contains_tags: ['alcool'],
    affinity_tags: ['gourmet'],
    is_sponsored: true,
    sponsor_brand: 'Vinícola Aurora',
    sponsor_sku_gtin: '7891155000011',
    sponsor_image_url: 'https://cdn.example.com/malbec.jpg',
    boost_weight: 85,
    campaign_id: 'camp_dez_2026',
    valid_until: '2026-12-31T23:59:59.000Z',
    image_theme: 'vinho_tinto',
    preview_image_url: null,
  };

  const expiredSponsored: DiscoveryCatalogItem = {
    ...activeSponsored,
    item_id: 'sponsored_expirado_nov',
    display_name: 'Espumante Brut Campanha Expirada',
    campaign_id: 'camp_nov_2026',
    valid_until: '2026-11-30T23:59:59.000Z',
  };

  await store.saveCatalog({
    interest_id: 'vinhos_espumantes',
    label: 'Vinhos & Espumantes',
    short_label: 'Vinhos',
    description: 'Vinhos',
    week_key: '2026-W49',
    updated_at: '2026-12-06T07:00:00.000Z',
    generated_by: 'weekly_scheduler',
    updated_by: 'system',
    model: 'gemini-3.5-flash-lite',
    organic_count: 1,
    sponsored_count: 2,
    total_count: 3,
    items: [
      activeSponsored,
      expiredSponsored,
      {
        ...activeSponsored,
        item_id: 'org_antigo',
        display_name: 'Vinho Antigo Orgânico',
        is_sponsored: false,
        sponsor_brand: null,
        sponsor_sku_gtin: null,
        sponsor_image_url: null,
        boost_weight: 0,
        campaign_id: null,
        valid_until: null,
      },
    ],
  });

  const fakeGenerator: DiscoveryPoolGeneratorFn = async () => ({
    model: 'gemini-3.5-flash-lite',
    items: [
      {
        item_id: 'vinho_tinto_cabernet',
        display_name: 'Vinho Tinto Cabernet Sauvignon',
        search_query: 'vinho tinto cabernet sauvignon',
        product_type_key: 'vinhos_e_espumantes__vinho_tinto',
        slot_role: 'vinho tinto',
        reason: 'Clássico versátil para carnes e queijos curados.',
        note: null,
        default_qty: 1,
        unit: 'UN',
        storage_location: 'Despensa/Armário',
        contains_tags: ['alcool'],
        affinity_tags: ['gourmet', 'familia'],
      },
      {
        item_id: 'suco_uva_integral_zero_alcool',
        display_name: 'Suco de Uva Tinto Integral Sem Álcool',
        search_query: 'suco uva tinto integral',
        product_type_key: 'chave_inexistente_inativa',
        slot_role: 'bebida sem alcool',
        reason: 'Opção sem álcool para brindar com toda a família.',
        note: 'Sem açúcar adicionado.',
        default_qty: 1,
        unit: 'UN',
        storage_location: 'Geladeira',
        contains_tags: [],
        affinity_tags: ['familia', 'economico'],
      },
    ],
  });

  const result = await refreshDiscoveryCatalogForInterest({
    interestId: 'vinhos_espumantes',
    generatedBy: 'weekly_scheduler',
    updatedBy: 'system_weekly_scheduler',
    store,
    generator: fakeGenerator,
    now,
  });

  assert.equal(result.preserved_sponsored_count, 1);
  assert.equal(result.dropped_expired_sponsored_count, 1);
  assert.equal(result.doc.sponsored_count, 1);
  assert.equal(result.doc.organic_count, 2);
  assert.equal(result.doc.total_count, 3);

  const savedSponsored = result.doc.items.find((i) => i.item_id === 'sponsored_malbec_natal');
  assert.ok(savedSponsored);
  assert.equal(savedSponsored.is_sponsored, true);
  assert.equal(savedSponsored.sponsor_brand, 'Vinícola Aurora');
  assert.equal(savedSponsored.boost_weight, 85);
  assert.equal(savedSponsored.campaign_id, 'camp_dez_2026');

  assert.equal(
    result.doc.items.some((i) => i.item_id === 'sponsored_expirado_nov'),
    false,
  );
  assert.equal(
    result.doc.items.some((i) => i.item_id === 'org_antigo'),
    false,
  );
  const nonAlc = result.doc.items.find((i) => i.item_id === 'suco_uva_integral_zero_alcool');
  assert.ok(nonAlc);
  assert.equal(nonAlc.product_type_key, null);
  assert.deepEqual(nonAlc.contains_tags, []);
});

test('Discovery Catalog: agendamento semanal (Domingo 04:00 BRT ou >7 dias / ausente)', async () => {
  invalidateDiscoveryCatalogPublicCache();
  const store = new InMemoryDiscoveryCatalogStore();

  // Quarta-feira 10:00 BRT com catálogo vazio -> deve disparar bootstrap de todas as 12 categorias
  const wednesday = new Date('2026-12-09T13:00:00.000Z');
  const dueEmpty = selectInterestIdsDueForWeeklyRefresh({
    existingDocs: [],
    now: wednesday,
  });
  assert.equal(dueEmpty.dueIds.length, 12);
  assert.equal(dueEmpty.reason, 'missing_or_stale');

  // Popula todas as 12 categorias na quarta-feira
  const wedBrt = getBrtCalendarParts(wednesday);
  const genCalls: string[] = [];
  const fakeGen: DiscoveryPoolGeneratorFn = async ({ definition }) => {
    genCalls.push(definition.id);
    return {
      model: 'gemini-3.5-flash-lite',
      items: [
        {
          display_name: `Item Base ${definition.short_label}`,
          search_query: `item base ${definition.short_label}`,
          product_type_key: null,
          slot_role: 'destaque',
          reason: 'Item de teste.',
          default_qty: 1,
          unit: 'UN',
          storage_location: definition.default_storage_location,
          contains_tags: [],
          affinity_tags: ['pratico'],
        },
      ],
    };
  };

  // Por padrão (Fase B), discovery_catalog nasce pausado e bloqueia refresh automático/em lote sem force: true
  const pausedWeeklyRun = await checkAndRunWeeklyDiscoveryCatalogRefresh({
    store,
    generator: fakeGen,
    now: wednesday,
  });
  assert.equal(pausedWeeklyRun.executed, false);
  assert.equal(pausedWeeklyRun.skipped, true);
  assert.equal(pausedWeeklyRun.reason, 'discovery_catalog_paused');
  assert.equal(genCalls.length, 0);

  const pausedBatchRun = await refreshAllDiscoveryCatalogs({
    generatedBy: 'admin_manual',
    updatedBy: 'admin@recompra.app',
    store,
    generator: fakeGen,
    now: wednesday,
  });
  assert.equal(pausedBatchRun.paused, true);
  assert.equal(pausedBatchRun.skipped, true);
  assert.equal(pausedBatchRun.refreshed_count, 0);
  assert.equal(genCalls.length, 0);

  // Quando explicitamente despausado, o agendamento semanal segue operando normalmente
  store.paused = false;
  const firstRun = await checkAndRunWeeklyDiscoveryCatalogRefresh({
    store,
    generator: fakeGen,
    now: wednesday,
  });
  assert.equal(firstRun.executed, true);
  assert.equal(firstRun.refreshed_count, 12);
  assert.equal(genCalls.length, 12);

  // Na sexta-feira seguinte (2 dias depois) -> tudo atualizado, zero chamadas ao Gemini
  const friday = new Date('2026-12-11T15:00:00.000Z');
  const fridayRun = await checkAndRunWeeklyDiscoveryCatalogRefresh({
    store,
    generator: fakeGen,
    now: friday,
  });
  assert.equal(fridayRun.executed, false);
  assert.equal(fridayRun.skipped, true);
  assert.equal(fridayRun.reason, 'up_to_date');
  assert.equal(genCalls.length, 12);

  // Domingo às 03:30 BRT (antes da janela 04:00 BRT) -> ainda não dispara
  const sundayBefore4am = new Date('2026-12-13T06:30:00.000Z');
  const sundayEarly = selectInterestIdsDueForWeeklyRefresh({
    existingDocs: await store.listCatalogs(),
    now: sundayBefore4am,
  });
  assert.equal(sundayEarly.dueIds.length, 0);

  // Domingo às 04:05 BRT -> nova week_key -> dispara atualização semanal das 12 categorias
  const sundayAfter4am = new Date('2026-12-13T07:05:00.000Z');
  const sunBrt = getBrtCalendarParts(sundayAfter4am);
  assert.notEqual(sunBrt.weekKey, wedBrt.weekKey);
  const sundayRun = await checkAndRunWeeklyDiscoveryCatalogRefresh({
    store,
    generator: fakeGen,
    now: sundayAfter4am,
  });
  assert.equal(sundayRun.executed, true);
  assert.equal(sundayRun.reason, 'sunday_weekly_window');
  assert.equal(sundayRun.refreshed_count, 12);
  assert.equal(genCalls.length, 24);
});

test('Discovery Catalog HTTP: GET /api/discovery-catalog (cache 15m + filtro expirados) e rotas admin RBAC', async () => {
  invalidateDiscoveryCatalogPublicCache();
  const store = new InMemoryDiscoveryCatalogStore();
  let currentNow = new Date('2026-12-13T12:00:00.000Z');

  await store.saveCatalog({
    interest_id: 'queijos_frios',
    label: 'Queijos & Frios',
    short_label: 'Queijos & Frios',
    description: 'Queijos',
    week_key: '2026-W50',
    updated_at: '2026-12-13T07:05:00.000Z',
    generated_by: 'weekly_scheduler',
    updated_by: 'system',
    model: 'gemini-3.5-flash-lite',
    organic_count: 1,
    sponsored_count: 2,
    total_count: 3,
    items: [
      {
        item_id: 'queijo_brie',
        display_name: 'Queijo Brie',
        search_query: 'queijo brie',
        product_type_key: null,
        slot_role: 'queijo macio',
        reason: 'Cremoso para tábuas.',
        note: null,
        default_qty: 1,
        unit: 'UN',
        storage_location: 'Geladeira',
        contains_tags: ['lactose', 'origem_animal'],
        affinity_tags: ['gourmet'],
        is_sponsored: false,
        sponsor_brand: null,
        sponsor_sku_gtin: null,
        sponsor_image_url: null,
        boost_weight: 0,
        campaign_id: null,
        valid_until: null,
        image_theme: 'queijo_tabua',
        preview_image_url: null,
      },
      {
        item_id: 'patrocinado_ativo',
        display_name: 'Queijo Parmesão Faixa Azul',
        search_query: 'queijo parmesao cunha',
        product_type_key: null,
        slot_role: 'queijo curado',
        reason: 'Destaque da semana.',
        note: null,
        default_qty: 1,
        unit: 'UN',
        storage_location: 'Geladeira',
        contains_tags: ['lactose', 'origem_animal'],
        affinity_tags: ['gourmet'],
        is_sponsored: true,
        sponsor_brand: 'Marca Parceira',
        sponsor_sku_gtin: '7890000000001',
        sponsor_image_url: 'https://cdn.example.com/parmesao.jpg',
        boost_weight: 90,
        campaign_id: 'camp_queijos_1',
        valid_until: '2026-12-13T12:10:00.000Z', // expira em 10 min
        image_theme: 'queijo_tabua',
        preview_image_url: null,
      },
      {
        item_id: 'patrocinado_ja_expirado',
        display_name: 'Queijo Expirado Ontem',
        search_query: 'queijo expirado',
        product_type_key: null,
        slot_role: 'queijo macio',
        reason: 'Campanha encerrada.',
        note: null,
        default_qty: 1,
        unit: 'UN',
        storage_location: 'Geladeira',
        contains_tags: ['lactose'],
        affinity_tags: ['gourmet'],
        is_sponsored: true,
        sponsor_brand: 'Marca Expirada',
        sponsor_sku_gtin: null,
        sponsor_image_url: null,
        boost_weight: 50,
        campaign_id: 'camp_old',
        valid_until: '2026-12-12T12:00:00.000Z',
        image_theme: 'queijo_tabua',
        preview_image_url: null,
      },
    ],
  });

  const apiToken = 'secret-discovery-token-2026';
  const fakeGen: DiscoveryPoolGeneratorFn = async ({ definition }) => ({
    model: 'gemini-3.5-flash-lite',
    items: [
      {
        item_id: `${definition.id}_novo_1`,
        display_name: `Novo Item ${definition.short_label}`,
        search_query: `novo item ${definition.short_label}`,
        product_type_key: null,
        slot_role: 'destaque',
        reason: 'Recém atualizado.',
        default_qty: 1,
        unit: 'UN',
        storage_location: definition.default_storage_location,
        contains_tags: [],
        affinity_tags: ['gourmet'],
      },
    ],
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createPublicDiscoveryCatalogRouter({
      store,
      apiToken,
      nowFn: () => currentNow,
      verifyFirebaseIdToken: async (tok) => (tok === 'valid-firebase-id-token' ? { uid: 'u_mob' } : null),
    }),
  );
  app.use(
    '/api/admin',
    createAdminDiscoveryCatalogRouter({
      store,
      generator: fakeGen,
      apiToken,
      nowFn: () => currentNow,
      listAdminUsers: async () => [
        { email: 'admin@recompra.app', role: 'super_admin', active: true },
        { email: 'viewer@recompra.app', role: 'viewer', active: true },
      ],
    }),
  );

  const server = await startTestServer(app);
  try {
    // 1. Leitura pública sem token retorna paused + suprime vitrine orgânica estática, preservando 100% do patrocinado ativo (Retail Media)
    const pub1 = await fetch(`${server.baseUrl}/api/discovery-catalog?interests=queijos_frios`);
    assert.equal(pub1.status, 200);
    assert.equal(pub1.headers.get('deprecation'), 'true');
    assert.equal(pub1.headers.get('link'), null);
    const pub1Json = (await pub1.json()) as {
      ok: boolean;
      deprecated: boolean;
      paused: boolean;
      deprecation_notice: string;
      replacement_endpoints: {
        taxonomy_rules: string;
        quote_candidates: string;
      };
      cached: boolean;
      catalogs: Record<
        string,
        { items: DiscoveryCatalogItem[]; organic_count: number; sponsored_count: number }
      >;
    };
    assert.equal(pub1Json.ok, true);
    assert.equal(pub1Json.deprecated, true);
    assert.equal(pub1Json.paused, true);
    assert.equal(pub1Json.deprecation_notice.includes('/api/discovery/'), false);
    assert.equal(
      pub1Json.replacement_endpoints.taxonomy_rules,
      '/api/taxonomy/commercial-rules',
    );
    assert.equal(
      pub1Json.replacement_endpoints.quote_candidates,
      '/api/quote/taxonomy-candidates',
    );
    assert.equal(pub1Json.cached, false);
    assert.equal(store.listReads, 1);
    assert.equal(pub1Json.catalogs.queijos_frios?.organic_count, 0);
    assert.equal(pub1Json.catalogs.queijos_frios?.sponsored_count, 1);
    assert.equal(pub1Json.catalogs.queijos_frios?.items.length, 1);

    // 2. Segunda chamada dentro dos 15 min vem do cache (listReads continua 1) e aceita Firebase ID Token
    const pub2 = await fetch(`${server.baseUrl}/api/discovery-catalog?interests=queijos_frios`, {
      headers: { Authorization: 'Bearer valid-firebase-id-token' },
    });
    assert.equal(pub2.status, 200);
    const pub2Json = (await pub2.json()) as { cached: boolean };
    assert.equal(pub2Json.cached, true);
    assert.equal(store.listReads, 1);

    // 3. Mesmo dentro da janela do cache (11 min depois), campanha que expirou aos 10 min é filtrada!
    currentNow = new Date('2026-12-13T12:11:00.000Z');
    const pub3 = await fetch(`${server.baseUrl}/api/discovery-catalog?interests=queijos_frios`);
    assert.equal(pub3.status, 200);
    const pub3Json = (await pub3.json()) as {
      cached: boolean;
      catalogs: Record<string, { items: DiscoveryCatalogItem[]; sponsored_count: number }>;
    };
    assert.equal(pub3Json.cached, true);
    assert.equal(pub3Json.catalogs.queijos_frios?.items.length, 0);
    assert.equal(pub3Json.catalogs.queijos_frios?.sponsored_count, 0);

    // 4. Token Bearer inválido retorna 401; interesse desconhecido retorna 400
    const badAuth = await fetch(`${server.baseUrl}/api/discovery-catalog`, {
      headers: { Authorization: 'Bearer token-invalido' },
    });
    assert.equal(badAuth.status, 401);

    const badInterest = await fetch(`${server.baseUrl}/api/discovery-catalog?interests=inexistente`);
    assert.equal(badInterest.status, 400);

    // 5. Rotas admin exigem Bearer (401) e RBAC super_admin (403)
    const adminNoAuth = await fetch(`${server.baseUrl}/api/admin/discovery-catalog/status`);
    assert.equal(adminNoAuth.status, 401);

    const adminViewer = await fetch(`${server.baseUrl}/api/admin/discovery-catalog/status`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'viewer@recompra.app',
      },
    });
    assert.equal(adminViewer.status, 403);

    const adminStatus = await fetch(`${server.baseUrl}/api/admin/discovery-catalog/status`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'admin@recompra.app',
      },
    });
    assert.equal(adminStatus.status, 200);
    const statusJson = (await adminStatus.json()) as {
      ok: boolean;
      paused: boolean;
      summary: { total_categories: number; populated_categories: number };
    };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.paused, true);
    assert.equal(statusJson.summary.total_categories, 12);
    assert.equal(statusJson.summary.populated_categories, 1);

    // 5b. POST /api/admin/discovery-catalog/refresh em lote SEM force: true é bloqueado (409) enquanto pausado
    const pausedBatchHttp = await fetch(`${server.baseUrl}/api/admin/discovery-catalog/refresh`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'admin@recompra.app',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(pausedBatchHttp.status, 409);
    const pausedBatchHttpJson = (await pausedBatchHttp.json()) as {
      ok: boolean;
      paused: boolean;
      error?: { code?: string };
    };
    assert.equal(pausedBatchHttpJson.ok, false);
    assert.equal(pausedBatchHttpJson.paused, true);
    assert.equal(pausedBatchHttpJson.error?.code, 'DISCOVERY_CATALOG_PAUSED');

    // 6. POST /api/admin/discovery-catalog/refresh regenera categoria específica e invalida cache público
    const adminRefresh = await fetch(`${server.baseUrl}/api/admin/discovery-catalog/refresh`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'admin@recompra.app',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ interest_id: 'cafes_especiais' }),
    });
    assert.equal(adminRefresh.status, 200);
    const refreshJson = (await adminRefresh.json()) as { ok: boolean; mode: string };
    assert.equal(refreshJson.ok, true);
    assert.equal(refreshJson.mode, 'single');

    // Cache foi invalidado -> próxima leitura pública lê novamente do store (e com opt-in legado expõe o item)
    const pubAfterRefresh = await fetch(
      `${server.baseUrl}/api/discovery-catalog?interests=cafes_especiais&include_legacy_organic=true`,
    );
    assert.equal(pubAfterRefresh.status, 200);
    const pubAfterRefreshJson = (await pubAfterRefresh.json()) as {
      cached: boolean;
      catalogs: Record<string, { items: DiscoveryCatalogItem[] }>;
    };
    assert.equal(pubAfterRefreshJson.cached, false);
    assert.equal(pubAfterRefreshJson.catalogs.cafes_especiais?.items.length, 1);
    assert.equal(
      filterExpiredDiscoveryItems(pubAfterRefreshJson.catalogs.cafes_especiais!.items).length,
      1,
    );
  } finally {
    await server.close();
  }
});

test('Discovery Showcase Real: curadoria rica (12–18 SKUs), elegibilidade estrita, diversidade de marca (<=2) e faixas de preço + preservação de patrocinados', async () => {
  invalidateDiscoveryCatalogPublicCache();
  const store = new InMemoryDiscoveryCatalogStore();
  store.activeTaxonomyNodes = [
    {
      product_type_key: 'vinhos_e_espumantes__vinho_tinto',
      label: 'Vinho Tinto',
      categoria_macro: 'Bebidas',
      storage_location: 'Despensa/Armário',
    },
    {
      product_type_key: 'vinhos_e_espumantes__vinho_branco',
      label: 'Vinho Branco',
      categoria_macro: 'Bebidas',
      storage_location: 'Geladeira',
    },
    {
      product_type_key: 'vinhos_e_espumantes__espumante',
      label: 'Espumante',
      categoria_macro: 'Bebidas',
      storage_location: 'Geladeira',
    },
  ];

  // Cria 20 SKUs reais elegíveis (com marcas variadas + 4 SKUs da mesma marca para validar trava <= 2)
  const brands = [
    'Vinicola Alfa',
    'Vinicola Alfa',
    'Vinicola Alfa',
    'Vinicola Alfa',
    'Adega Beta',
    'Adega Gama',
    'Quinta Delta',
    'Quinta Epsilon',
    'Bodega Zeta',
    'Bodega Eta',
    'Reserva Theta',
    'Reserva Iota',
    'Domaine Kappa',
    'Domaine Lambda',
    'Estate Mu',
    'Estate Nu',
    'Casa Xi',
    'Casa Omicron',
    'Vale Pi',
    'Vale Rho',
  ];
  const ptks = [
    'vinhos_e_espumantes__vinho_tinto',
    'vinhos_e_espumantes__vinho_branco',
    'vinhos_e_espumantes__espumante',
  ];

  for (let i = 0; i < brands.length; i += 1) {
    const id = `sku_vinho_${i + 1}`;
    const ean = `7891000000${String(100 + i)}`;
    const ptk = ptks[i % ptks.length]!;
    const size = i % 3 === 0 ? '750ml' : i % 3 === 1 ? '1L' : '375ml';
    store.realCatalogProducts.push({
      id,
      ean,
      gtin: ean,
      clean_display_name: `Vinho Selecao ${i + 1} ${brands[i]} ${size}`,
      marca: brands[i]!,
      tamanho: size,
      image_url: `https://cdn.example.com/vinhos/${id}.jpg`,
      product_type_key: ptk,
      categoria_macro: 'Bebidas',
      onde_guardamos_efetivo: 'Despensa/Armário',
      catalog_status: 'ready',
    });
    const price = 29.9 + i * 9.5; // cobre faixas econômico, intermediário e premium
    const regularPrice = i % 4 === 0 ? price * 1.25 : price;
    store.activeMarketOffers.push({
      id: `mambo__${ean}`,
      rede: i % 2 === 0 ? 'Mambo' : 'Pão de Açúcar',
      rede_slug: i % 2 === 0 ? 'mambo' : 'paodeacucar',
      gtin: ean,
      sku: null,
      product_id: id,
      product_type_key: ptk,
      available: true,
      effective_price: Math.round(price * 100) / 100,
      regular_price: Math.round(regularPrice * 100) / 100,
      discount_percent: i % 4 === 0 ? 20 : 0,
      unit: 'UN',
      source_url: null,
      image_url: null,
      updated_at: '2026-12-14T10:00:00.000Z',
    });
  }

  // Adiciona SKUs inelegíveis que DEVEM ser excluídos: pending, imagem HTTP, placeholder, kit composto, taxonomia inativa
  store.realCatalogProducts.push(
    {
      id: 'sku_pending_ignorado',
      clean_display_name: 'Vinho Pending 750ml',
      marca: 'Marca Pending',
      tamanho: '750ml',
      image_url: 'https://cdn.example.com/pending.jpg',
      product_type_key: 'vinhos_e_espumantes__vinho_tinto',
      catalog_status: 'pending',
    },
    {
      id: 'sku_http_inseguro',
      clean_display_name: 'Vinho HTTP Inseguro 750ml',
      marca: 'Marca Http',
      tamanho: '750ml',
      image_url: 'http://cdn.example.com/inseguro.jpg',
      product_type_key: 'vinhos_e_espumantes__vinho_tinto',
      catalog_status: 'ready',
    },
    {
      id: 'sku_placeholder_img',
      clean_display_name: 'Vinho Placeholder 750ml',
      marca: 'Marca Placeholder',
      tamanho: '750ml',
      image_url: 'https://cdn.example.com/no-image-placeholder.png',
      product_type_key: 'vinhos_e_espumantes__vinho_tinto',
      catalog_status: 'ready',
    },
    {
      id: 'sku_kit_composto',
      clean_display_name: 'Kit 3 Vinhos Presente 750ml',
      marca: 'Marca Kit',
      tamanho: '750ml',
      image_url: 'https://cdn.example.com/kit.jpg',
      product_type_key: 'vinhos_e_espumantes__vinho_tinto',
      catalog_status: 'ready',
    },
    {
      id: 'sku_taxonomia_inativa',
      clean_display_name: 'Vinho Chave Inativa 750ml',
      marca: 'Marca Inativa',
      tamanho: '750ml',
      image_url: 'https://cdn.example.com/inativa.jpg',
      product_type_key: 'vinhos_e_espumantes__chave_fora_da_whitelist',
      catalog_status: 'ready',
    },
  );

  // Semeia 1 patrocinado ativo e 1 expirado antes da regeneração
  const nowDec = new Date('2026-12-14T15:00:00.000Z');
  await store.saveCatalog({
    interest_id: 'vinhos_espumantes',
    label: 'Vinhos & Espumantes',
    short_label: 'Vinhos',
    description: 'Vinhos',
    week_key: '2026-W49',
    updated_at: '2026-12-07T07:00:00.000Z',
    generated_by: 'weekly_scheduler',
    updated_by: 'system',
    model: DISCOVERY_SHOWCASE_MODEL_ID,
    organic_count: 0,
    sponsored_count: 2,
    total_count: 2,
    items: [
      {
        item_id: 'spon_ativo',
        display_name: 'Espumante Patrocinado Ativo 750ml',
        search_query: 'espumante brut',
        product_type_key: 'vinhos_e_espumantes__espumante',
        slot_role: 'espumante',
        reason: 'Campanha ativa de dezembro.',
        note: null,
        default_qty: 1,
        unit: 'UN',
        storage_location: 'Geladeira',
        contains_tags: ['alcool'],
        affinity_tags: ['gourmet'],
        is_sponsored: true,
        sponsor_brand: 'Vinicola Parceira',
        sponsor_sku_gtin: '7899999999999',
        sponsor_image_url: 'https://cdn.example.com/spon.jpg',
        boost_weight: 90,
        campaign_id: 'camp_dez_26',
        valid_until: '2026-12-31T23:59:59.000Z',
        image_theme: 'espumante',
        preview_image_url: 'https://cdn.example.com/spon.jpg',
      },
      {
        item_id: 'spon_expirado',
        display_name: 'Vinho Patrocinado Expirado',
        search_query: 'vinho expirado',
        product_type_key: 'vinhos_e_espumantes__vinho_tinto',
        slot_role: 'vinho tinto',
        reason: 'Campanha encerrada.',
        note: null,
        default_qty: 1,
        unit: 'UN',
        storage_location: 'Despensa/Armário',
        contains_tags: ['alcool'],
        affinity_tags: ['gourmet'],
        is_sponsored: true,
        sponsor_brand: 'Vinicola Antiga',
        sponsor_sku_gtin: null,
        sponsor_image_url: null,
        boost_weight: 50,
        campaign_id: 'camp_nov_26',
        valid_until: '2026-11-30T23:59:59.000Z',
        image_theme: 'vinho_tinto',
        preview_image_url: null,
      },
    ],
  });

  // Refresh sem generator customizado -> aciona o motor de vitrine real!
  const result = await refreshDiscoveryCatalogForInterest({
    interestId: 'vinhos_espumantes',
    generatedBy: 'admin_manual',
    updatedBy: 'admin@recompra.app',
    store,
    targetPerCategory: 15,
    now: nowDec,
  });

  assert.equal(result.doc.model, DISCOVERY_SHOWCASE_MODEL_ID);
  assert.equal(result.doc.season_key, 'festas_fim_de_ano');
  assert.equal(result.doc.season_label, 'Festas & Verão');
  assert.equal(result.preserved_sponsored_count, 1);
  assert.equal(result.dropped_expired_sponsored_count, 1);
  assert.equal(result.doc.organic_count, 15);
  assert.equal(result.doc.sponsored_count, 1);
  assert.equal(result.doc.total_count, 16);

  const organicItems = result.doc.items.filter((i) => !i.is_sponsored);
  assert.equal(organicItems.length, 15);

  // Nenhum inelegível entrou
  const forbiddenIds = new Set([
    'sku_pending_ignorado',
    'sku_http_inseguro',
    'sku_placeholder_img',
    'sku_kit_composto',
    'sku_taxonomia_inativa',
  ]);
  const brandCounts = new Map<string, number>();
  for (const item of organicItems) {
    assert.ok(item.product_id && !forbiddenIds.has(item.product_id));
    assert.equal(item.category_key, 'vinhos_espumantes');
    assert.equal(item.title, item.display_name);
    assert.ok(item.preview_image_url?.startsWith('https://'));
    assert.ok(item.packaging_label && /^(375ml|750ml|1L)$/.test(item.packaging_label));
    assert.equal(item.has_active_offer, true);
    assert.ok(typeof item.reference_price === 'number' && item.reference_price > 0);
    assert.ok(typeof item.unit_price === 'number' && item.unit_price > 0);
    assert.equal(item.unit_price_label, 'R$/L');
    assert.ok(item.reference_store === 'Mambo' || item.reference_store === 'Pão de Açúcar');
    assert.equal(item.seasonal_hook, 'festas_fim_de_ano');
    assert.ok(item.editorial_badge && item.editorial_badge.length > 0);
    const b = (item.brand ?? '').toLowerCase();
    brandCounts.set(b, (brandCounts.get(b) ?? 0) + 1);
  }

  // Trava <= 2 itens por marca respeitada mesmo com 4 SKUs da "Vinicola Alfa"
  assert.ok((brandCounts.get('vinicola alfa') ?? 0) <= 2);

  // Faixas de preço variadas (econômico < 60 e premium > 150 presentes na vitrine)
  const prices = organicItems.map((i) => i.reference_price ?? 0);
  assert.ok(Math.min(...prices) < 60, 'Deve incluir faixa econômica');
  assert.ok(Math.max(...prices) > 150, 'Deve incluir faixa premium');
});

test('Discovery Showcase Real: categoria sem estoque real não inventa produtos, marca empty_reason e não entra em loop stale; rotação semanal + sazonalidade BRT funcionam', async () => {
  invalidateDiscoveryCatalogPublicCache();
  const store = new InMemoryDiscoveryCatalogStore();
  store.activeTaxonomyNodes = [
    {
      product_type_key: 'cafes_e_chas__cafe_em_po',
      label: 'Café em Pó',
      categoria_macro: 'Bebidas',
      storage_location: 'Despensa/Armário',
    },
  ];

  // Semeia 24 cafés reais elegíveis (0 produtos para bebes_fraldas)
  for (let i = 1; i <= 24; i += 1) {
    const id = `sku_cafe_${i}`;
    store.realCatalogProducts.push({
      id,
      ean: `7892000000${String(100 + i)}`,
      clean_display_name: `Cafe Especial Torra Media Marca${i} 250g`,
      marca: `Marca${i}`,
      tamanho: '250g',
      image_url: `https://cdn.example.com/cafes/${id}.jpg`,
      product_type_key: 'cafes_e_chas__cafe_em_po',
      categoria_macro: 'Bebidas',
      onde_guardamos_efetivo: 'Despensa/Armário',
      catalog_status: 'ready',
    });
  }

  const week1 = new Date('2026-12-14T14:00:00.000Z'); // W50
  const run1 = await refreshAllDiscoveryCatalogs({
    interestIds: ['cafes_especiais', 'bebes_fraldas'],
    generatedBy: 'weekly_scheduler',
    updatedBy: 'system',
    store,
    targetPerCategory: 12,
    force: true,
    now: week1,
  });

  assert.equal(run1.ok, true);
  assert.equal(run1.refreshed_count, 2);
  const cafesW1 = (await store.getCatalog('cafes_especiais'))!;
  const bebesW1 = (await store.getCatalog('bebes_fraldas'))!;
  assert.equal(cafesW1.total_count, 12);
  assert.equal(bebesW1.total_count, 0);
  assert.equal(bebesW1.empty_reason, 'no_eligible_catalog_products');

  // Na quarta-feira da mesma semana, bebes_fraldas legitimamente vazia NÃO é considerada stale
  const midWeek = new Date('2026-12-16T14:00:00.000Z');
  const dueCheck = selectInterestIdsDueForWeeklyRefresh({
    existingDocs: [cafesW1, bebesW1],
    now: midWeek,
  });
  assert.equal(dueCheck.dueIds.includes('bebes_fraldas'), false);
  assert.equal(dueCheck.dueIds.includes('cafes_especiais'), false);

  // Na semana seguinte (W51), a rotação semanal prioriza os 12 cafés ainda NÃO exibidos em W50!
  const week2 = new Date('2026-12-21T14:00:00.000Z');
  await refreshDiscoveryCatalogForInterest({
    interestId: 'cafes_especiais',
    generatedBy: 'weekly_scheduler',
    updatedBy: 'system',
    store,
    targetPerCategory: 12,
    now: week2,
  });
  const cafesW2 = (await store.getCatalog('cafes_especiais'))!;
  const idsW1 = new Set(cafesW1.items.map((i) => i.product_id));
  const idsW2 = new Set(cafesW2.items.map((i) => i.product_id));
  const newInW2 = Array.from(idsW2).filter((id) => !idsW1.has(id));
  assert.equal(newInW2.length, 12, 'Rotação semanal deve priorizar SKUs novos frente à edição anterior');

  // Sazonalidade determinística BRT nos diferentes meses + formatação de embalagem
  assert.equal(resolveSeasonalDiscoveryContext(new Date('2026-12-15T12:00:00.000Z')).season_key, 'festas_fim_de_ano');
  assert.equal(resolveSeasonalDiscoveryContext(new Date('2026-02-10T12:00:00.000Z')).season_key, 'verao_carnaval');
  assert.equal(resolveSeasonalDiscoveryContext(new Date('2026-04-02T12:00:00.000Z')).season_key, 'pascoa_outono');
  assert.equal(resolveSeasonalDiscoveryContext(new Date('2026-07-15T12:00:00.000Z')).season_key, 'inverno_aconchego');
  assert.equal(formatPackagingLabel({ value: 160, unit: 'g' }), '160g');
  assert.equal(formatPackagingLabel({ value: 750, unit: 'ml' }), '750ml');
  assert.equal(formatPackagingLabel({ value: 1000, unit: 'ml' }), '1L');
});

