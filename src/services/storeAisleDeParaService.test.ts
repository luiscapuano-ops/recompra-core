import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import {
  buildDeterministicAisleDeParaMatcher,
  classifyStoreAislePathDeterministically,
  InMemoryStoreAisleDeParaStore,
  runStoreAisleAutoDePara,
  type AisleDeParaTaxonomyDoc,
} from './storeAisleDeParaService.ts';
import {
  InMemoryStoreSkuTaxonomyBackfillStore,
  runStoreSkuTaxonomyBackfill,
} from './storeSkuTaxonomyBackfillService.ts';
import {
  buildMobileCommercialRulesPayload,
  type HydratedTaxonomyCommercialNode,
} from './taxonomyCommercialEnricher.ts';
import type { StoreCategoryTreeDoc } from './storeCategoryTreeService.ts';

function buildFixtureTaxonomyDocs(): AisleDeParaTaxonomyDoc[] {
  return [
    {
      id: 'queijos__queijo_ralado',
      product_type_key: 'queijos__queijo_ralado',
      active: true,
      produto_generico: 'Queijo Ralado',
      product_type_label: 'Queijo Ralado',
      categoria_macro: 'Laticínios e Frios',
      subcategoria: 'Queijos',
      search_aliases: ['queijo parmesao ralado'],
      negative_keywords: ['mussarela', 'prato', 'minas'],
      mapped_store_categories: {},
    },
    {
      id: 'queijos__queijo_mussarela',
      product_type_key: 'queijos__queijo_mussarela',
      active: true,
      produto_generico: 'Queijo Mussarela',
      product_type_label: 'Queijo Mussarela',
      categoria_macro: 'Laticínios e Frios',
      subcategoria: 'Queijos',
      search_aliases: ['mussarela fatiada', 'queijo mucarela'],
      negative_keywords: ['ralado', 'minas', 'parmesao'],
      mapped_store_categories: {},
    },
    {
      id: 'aguas__agua_mineral_sem_gas',
      product_type_key: 'aguas__agua_mineral_sem_gas',
      active: true,
      produto_generico: 'Água Mineral Sem Gás',
      product_type_label: 'Água Mineral Sem Gás',
      categoria_macro: 'Bebidas',
      subcategoria: 'Águas',
      search_aliases: ['agua sem gas'],
      negative_keywords: ['com gas', 'tonica'],
      mapped_store_categories: {},
    },
    {
      id: 'aguas__agua_mineral_com_gas',
      product_type_key: 'aguas__agua_mineral_com_gas',
      active: true,
      produto_generico: 'Água Mineral Com Gás',
      product_type_label: 'Água Mineral Com Gás',
      categoria_macro: 'Bebidas',
      subcategoria: 'Águas',
      search_aliases: ['agua com gas'],
      negative_keywords: ['sem gas'],
      mapped_store_categories: {},
    },
    {
      id: 'frutas__banana',
      product_type_key: 'frutas__banana',
      active: true,
      produto_generico: 'Banana',
      product_type_label: 'Banana',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      search_aliases: ['banana prata', 'banana nanica'],
      mapped_store_categories: {},
    },
    {
      id: 'frutas__maca',
      product_type_key: 'frutas__maca',
      active: true,
      produto_generico: 'Maçã',
      product_type_label: 'Maçã',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      search_aliases: ['maca gala', 'maca fuji'],
      mapped_store_categories: {},
    },
    {
      id: 'laticinios__leite_integral',
      product_type_key: 'laticinios__leite_integral',
      active: true,
      produto_generico: 'Leite Integral',
      product_type_label: 'Leite Integral',
      categoria_macro: 'Laticínios e Frios',
      subcategoria: 'Leites',
      search_aliases: ['leite uht integral'],
      negative_keywords: ['desnatado', 'semidesnatado', 'condensado', 'vegetal'],
      mapped_store_categories: {},
    },
    {
      id: 'limpeza__detergente_liquido',
      product_type_key: 'limpeza__detergente_liquido',
      active: true,
      produto_generico: 'Detergente Líquido',
      product_type_label: 'Detergente Líquido',
      categoria_macro: 'Limpeza e lavanderia',
      subcategoria: 'Cozinha',
      search_aliases: ['detergente lava loucas'],
      negative_keywords: ['em po', 'tablete', 'maquina'],
      mapped_store_categories: {},
    },
  ];
}

test('Caso 1 — classifica Folha (1:1), Corredor/Grupo amplo e bloqueia guarda-chuvas (alimentos, Empório, Mercearia)', () => {
  const matcher = buildDeterministicAisleDeParaMatcher(buildFixtureTaxonomyDocs());

  // Folha inequívoca (inclusive com prefixo da rede)
  const leafCheese = classifyStoreAislePathDeterministically(
    'Mambo > Frios e Laticínios > Queijos > Queijo Ralado',
    matcher,
  );
  assert.equal(leafCheese.status, 'leaf');
  assert.equal(leafCheese.mapped_product_type_key, 'queijos__queijo_ralado');
  assert.equal(leafCheese.mapped_group_key, 'queijos');

  // Folha composta por pai imediato + folha ("Águas > Sem Gás")
  const leafWater = classifyStoreAislePathDeterministically(
    'Bebidas > Águas > Sem Gás',
    matcher,
  );
  assert.equal(leafWater.status, 'leaf');
  assert.equal(leafWater.mapped_product_type_key, 'aguas__agua_mineral_sem_gas');
  assert.equal(leafWater.mapped_group_key, 'aguas');

  // Corredores amplos -> Nível Grupo (sem forçar uma folha errada)
  const groupQueijos = classifyStoreAislePathDeterministically(
    'Frios e Laticínios > Queijos',
    matcher,
  );
  assert.equal(groupQueijos.status, 'group');
  assert.equal(groupQueijos.mapped_product_type_key, null);
  assert.equal(groupQueijos.mapped_group_key, 'queijos');

  const groupAguas = classifyStoreAislePathDeterministically('Bebidas > Águas', matcher);
  assert.equal(groupAguas.status, 'group');
  assert.equal(groupAguas.mapped_product_type_key, null);
  assert.equal(groupAguas.mapped_group_key, 'aguas');

  const groupFrutas = classifyStoreAislePathDeterministically('Hortifrúti > Frutas', matcher);
  assert.equal(groupFrutas.status, 'group');
  assert.equal(groupFrutas.mapped_product_type_key, null);
  assert.equal(groupFrutas.mapped_group_key, 'frutas');

  // Corredores guarda-chuva amplos demais -> unmapped (zero falsos positivos)
  for (const broad of ['alimentos', 'Empório', 'Mercearia', 'Todos os Produtos', 'Ofertas']) {
    const res = classifyStoreAislePathDeterministically(broad, matcher);
    assert.equal(res.status, 'unmapped', `Esperado unmapped para "${broad}"`);
    assert.equal(res.reason, 'broad_umbrella');
    assert.equal(res.mapped_product_type_key, null);
  }
});

test('Caso 2 — aplica veto negativo e bloqueia vazamento alimento vs. não-alimento', () => {
  const matcher = buildDeterministicAisleDeParaMatcher(buildFixtureTaxonomyDocs());

  // Negative keyword "desnatado" impede falso positivo em leite_integral
  const milkSkim = classifyStoreAislePathDeterministically(
    'Laticínios > Leites > Leite Desnatado',
    matcher,
  );
  assert.notEqual(milkSkim.mapped_product_type_key, 'laticinios__leite_integral');

  // Corredor de Limpeza nunca casa com nós alimentícios; corredor alimentício nunca casa com limpeza
  const cleaningNotFood = classifyStoreAislePathDeterministically(
    'Limpeza > Perfumadores > Banana',
    matcher,
  );
  assert.notEqual(cleaningNotFood.mapped_product_type_key, 'frutas__banana');

  const foodNotCleaning = classifyStoreAislePathDeterministically(
    'Hortifrúti > Detergente Líquido',
    matcher,
  );
  assert.notEqual(foodNotCleaning.mapped_product_type_key, 'limpeza__detergente_liquido');
});

test('Caso 3 — preserva manual_override em store_category_trees e product_taxonomy, respeita dryRun e espelha só folhas', async () => {
  const taxonomyDocs = buildFixtureTaxonomyDocs();
  // Trava manual em `aguas__agua_mineral_sem_gas` -> não deve ser sobrescrito no espelhamento
  const lockedWater = taxonomyDocs.find((d) => d.id === 'aguas__agua_mineral_sem_gas')!;
  lockedWater.manual_override_fields = { mapped_store_categories: true };
  lockedWater.mapped_store_categories = { mambo: ['Bebidas > Águas > Manual Antigo'] };

  const store = new InMemoryStoreAisleDeParaStore({
    taxonomyDocs,
    treeDocs: [
      {
        id: 'mambo',
        rede_slug: 'mambo',
        paths: [
          'Frios e Laticínios > Queijos',
          'Frios e Laticínios > Queijos > Queijo Ralado',
          'Bebidas > Águas > Sem Gás',
          'alimentos',
          'Mercearia > Manual Curado',
        ],
        aisle_mappings: {
          'mercearia > manual curado': {
            raw_path: 'Mercearia > Manual Curado',
            normalized_path: 'mercearia > manual curado',
            level: 'leaf',
            mapped_product_type_key: 'frutas__banana',
            mapped_group_key: 'frutas',
            mapped_categoria_macro: 'Hortifrúti',
            confidence: 1,
            mapping_source: 'manual_override',
            manual_override: true,
            updated_at: '2026-12-01T00:00:00.000Z',
          },
        },
      },
    ],
  });

  // 1) Dry Run: 0 gravações
  const dryRes = await runStoreAisleAutoDePara({ dryRun: true }, { store });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.mapped_leaf_total, 2);
  assert.equal(dryRes.mapped_group_total, 1);
  assert.equal(dryRes.preserved_manual_override, 1);
  assert.equal(dryRes.unmapped_total, 1);
  assert.equal(dryRes.skipped_locked_taxonomy_docs, 1);
  assert.equal(dryRes.written_tree_docs, 0);
  assert.equal(dryRes.written_taxonomy_docs, 0);
  assert.equal(store.treeWriteCount, 0);
  assert.equal(store.taxonomyWriteCount, 0);

  // 2) Execução real (`dryRun: false`)
  const applyRes = await runStoreAisleAutoDePara(
    { dryRun: false, nowIso: '2026-12-19T10:00:00.000Z' },
    { store },
  );
  assert.equal(applyRes.dryRun, false);
  assert.equal(applyRes.written_tree_docs, 1);
  assert.equal(applyRes.written_taxonomy_docs, 2); // queijo_ralado + frutas__banana (via manual entry mirror)

  const mamboTree = store.treeDocs.get('mambo')!;
  assert.equal(
    mamboTree.aisle_mappings?.['frios e laticinios > queijos > queijo ralado']?.level,
    'leaf',
  );
  assert.equal(
    mamboTree.aisle_mappings?.['frios e laticinios > queijos']?.level,
    'group',
  );
  assert.equal(
    mamboTree.aisle_mappings?.['mercearia > manual curado']?.manual_override,
    true,
  );
  assert.equal(mamboTree.aisle_mappings?.['alimentos'], undefined);

  // Folha espelhada em product_taxonomy; grupo NÃO espelhado como folha
  const cheeseDoc = store.taxonomyDocs.get('queijos__queijo_ralado')!;
  assert.deepEqual(cheeseDoc.mapped_store_categories?.mambo, [
    'Frios e Laticínios > Queijos > Queijo Ralado',
  ]);

  // Documento travado por manual_override_fields permanece intacto
  const waterDoc = store.taxonomyDocs.get('aguas__agua_mineral_sem_gas')!;
  assert.deepEqual(waterDoc.mapped_store_categories?.mambo, ['Bebidas > Águas > Manual Antigo']);
});

test('Caso 4 — Camada 2 resolve folhas com prefixo de loja e restringe Camada 3 pelo grupo em corredores amplos', async () => {
  const taxonomyDocs = buildFixtureTaxonomyDocs();
  const deParaStore = new InMemoryStoreAisleDeParaStore({
    taxonomyDocs,
    treeDocs: [
      {
        id: 'mambo',
        rede_slug: 'mambo',
        paths: [
          'Frios e Laticínios > Queijos',
          'Frios e Laticínios > Queijos > Queijo Ralado',
        ],
      },
    ],
  });

  await runStoreAisleAutoDePara({ dryRun: false }, { store: deParaStore });
  const mamboTree = deParaStore.treeDocs.get('mambo')!;

  const backfillStore = new InMemoryStoreSkuTaxonomyBackfillStore({
    taxonomyDocs,
    catalogDocs: [],
    treeDocs: [
      {
        id: 'mambo',
        rede_slug: 'mambo',
        paths: mamboTree.paths,
        aisle_mappings: mamboTree.aisle_mappings,
      },
    ],
    storeSkuDocs: {
      // Corredor Folha com prefixo "Mambo >" -> DEVE resolver na Camada 2 (`category_tree`)
      'mambo__sku_leaf': {
        network: 'mambo',
        store_sku_id: 'sku_leaf',
        gtin: null,
        store_product_name: 'Parmesão Pacote 50g',
        store_category_path: 'Mambo > Frios e Laticínios > Queijos > Queijo Ralado',
        price: 7.9,
      },
      // Corredor Grupo amplo ("Frios e Laticínios > Queijos") -> Camada 2 NÃO força folha,
      // restringe Camada 3 ao grupo `queijos` e resolve `queijos__queijo_mussarela`
      'mambo__sku_group_ok': {
        network: 'mambo',
        store_sku_id: 'sku_group_ok',
        gtin: null,
        store_product_name: 'Mussarela Fatiada 200g',
        store_category_path: 'Mambo > Frios e Laticínios > Queijos',
        price: 12.5,
      },
      // SKU dentro do corredor `Queijos` cujo nome tem palavra de outro grupo ("Banana") ->
      // graças à restrição de grupo `queijos` na Camada 3, NÃO vaza para `frutas__banana`!
      'mambo__sku_group_no_leak': {
        network: 'mambo',
        store_sku_id: 'sku_group_no_leak',
        gtin: null,
        store_product_name: 'Queijo Brie com Banana 120g',
        store_category_path: 'Mambo > Frios e Laticínios > Queijos',
        price: 18.9,
      },
    },
  });

  const res = await runStoreSkuTaxonomyBackfill({ dryRun: false }, { store: backfillStore });
  assert.equal(res.filled_by_layer.layer2_category_tree, 1);
  assert.equal(res.filled_by_layer.layer3_taxonomy_deterministic, 1);
  assert.equal(res.still_unmapped, 1);

  assert.equal(
    backfillStore.storeSkuDocs.get('mambo__sku_leaf')?.mapped_product_type_key,
    'queijos__queijo_ralado',
  );
  assert.equal(
    backfillStore.storeSkuDocs.get('mambo__sku_leaf')?.mapping_source,
    'category_tree',
  );

  assert.equal(
    backfillStore.storeSkuDocs.get('mambo__sku_group_ok')?.mapped_product_type_key,
    'queijos__queijo_mussarela',
  );
  assert.equal(
    backfillStore.storeSkuDocs.get('mambo__sku_group_ok')?.mapping_source,
    'taxonomy_deterministic',
  );

  // Não vazou para frutas__banana
  assert.equal(
    backfillStore.storeSkuDocs.get('mambo__sku_group_no_leak')?.mapped_product_type_key,
    undefined,
  );
});

test('Caso 5 — contrato aditivo em commercial-rules e endpoint POST /api/admin/store-trees/auto-map-aisles', async () => {
  const taxonomyDocs = buildFixtureTaxonomyDocs();
  const deParaStore = new InMemoryStoreAisleDeParaStore({
    taxonomyDocs,
    treeDocs: [
      {
        id: 'mambo',
        rede_slug: 'mambo',
        paths: [
          'Frios e Laticínios > Queijos',
          'Frios e Laticínios > Queijos > Queijo Ralado',
        ],
      },
    ],
  });

  // 5A) Endpoint Admin HTTP
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminOperationsRouter({
      apiToken: 'test-aisle-token',
      adapter: {} as AdminOperationsAdapter,
      aisleDeParaStore: deParaStore,
    }),
  );

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/api/admin/store-trees/auto-map-aisles`;

    const unauth = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauth.status, 401);

    const dryHttp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-aisle-token',
      },
      body: JSON.stringify({}),
    });
    assert.equal(dryHttp.status, 200);
    const dryJson = (await dryHttp.json()) as {
      ok: boolean;
      dryRun: boolean;
      mapped_leaf_total: number;
      mapped_group_total: number;
      written_tree_docs: number;
    };
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.mapped_leaf_total, 1);
    assert.equal(dryJson.mapped_group_total, 1);
    assert.equal(dryJson.written_tree_docs, 0);

    const applyHttp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-aisle-token',
      },
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(applyHttp.status, 200);
    const applyJson = (await applyHttp.json()) as {
      ok: boolean;
      dryRun: boolean;
      written_tree_docs: number;
    };
    assert.equal(applyJson.ok, true);
    assert.equal(applyJson.dryRun, false);
    assert.equal(applyJson.written_tree_docs, 1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }

  // 5B) Payload aditivo de `GET /api/taxonomy/commercial-rules` (`buildMobileCommercialRulesPayload`)
  const mamboStored = deParaStore.treeDocs.get('mambo')!;
  const fakeTreeDoc: StoreCategoryTreeDoc = {
    id: 'mambo',
    rede_slug: 'mambo',
    rede_nome: 'Mambo',
    platform: 'vtex',
    source_url: 'https://www.mambo.com.br/',
    status: 'ok',
    total_paths: 2,
    total_departments: 1,
    paths: mamboStored.paths ?? [],
    tree: [],
    aisle_mappings: mamboStored.aisle_mappings,
    error_message: null,
    last_sync_attempt_at: '2026-12-19T10:00:00.000Z',
    created_at: '2026-12-19T10:00:00.000Z',
    updated_at: '2026-12-19T10:00:00.000Z',
  };

  const hydratedNodes: HydratedTaxonomyCommercialNode[] = [
    {
      id: 'queijos__queijo_ralado',
      product_type_key: 'queijos__queijo_ralado',
      produto_generico: 'Queijo Ralado',
      product_type_label: 'Queijo Ralado',
      categoria_macro: 'Laticínios e Frios',
      subcategoria: 'Queijos',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
      mapped_store_categories: {
        mambo: ['Frios e Laticínios > Queijos > Queijo Ralado'],
      },
      search_aliases: ['queijo parmesao ralado'],
      manual_commercial_override: false,
      default_basal_days: 30,
      per_capita_daily_consumption: 5,
      consumption_base_unit: 'kg',
      brand_sensitivity: 'low',
      culinary_form_class: 'dry_powder_granule',
      reference_price_median: null,
      p25_price: null,
      p75_price: null,
      basal_config: null,
      sku_count: 1,
      observed_gpc_paths: {},
      persisted_in_product_taxonomy: true,
      updated_at: '2026-12-19T10:00:00.000Z',
    },
  ];

  const payload = buildMobileCommercialRulesPayload({
    nodes: hydratedNodes,
    storeTrees: [fakeTreeDoc],
  });

  assert.equal(payload.ok, true);
  assert.equal(payload.rulesByKey['queijos__queijo_ralado']?.group_key, 'queijos');
  assert.deepEqual(payload.aisle_map_by_network.mambo?.by_product_type_key['queijos__queijo_ralado'], [
    'Frios e Laticínios > Queijos > Queijo Ralado',
  ]);
  assert.deepEqual(payload.aisle_map_by_network.mambo?.by_group_key['queijos'], [
    'Frios e Laticínios > Queijos > Queijo Ralado',
    'Frios e Laticínios > Queijos',
  ]);
  assert.deepEqual(payload.aisle_map_by_network.mambo?.by_macro['Laticínios e Frios'], [
    'Frios e Laticínios > Queijos > Queijo Ralado',
    'Frios e Laticínios > Queijos',
  ]);
});
