import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import { extractDeterministicOriginCountry } from '../engines/globalCatalogSchema.ts';
import type { StoreSkuIndexNetworkSlug } from './storeEanIndexService.ts';
import {
  buildDeterministicTaxonomyClassifier,
  classifyStoreSkuDeterministicallyByTaxonomy,
  createStoreSkuLayer1And2Resolver,
  InMemoryStoreSkuTaxonomyBackfillStore,
  runStoreSkuTaxonomyBackfill,
  type BackfillCatalogSeedDoc,
  type BackfillStoreCategoryTreeSeedDoc,
  type BackfillTaxonomySeedDoc,
} from './storeSkuTaxonomyBackfillService.ts';
import {
  TAXONOMY_285_IN_PLACE_UPDATES,
  TAXONOMY_285_NEW_NODES,
} from './taxonomyMigration285Service.ts';

function buildBaseTaxonomyDocs(): BackfillTaxonomySeedDoc[] {
  return [
    {
      id: 'graos__arroz_branco',
      product_type_key: 'graos__arroz_branco',
      active: true,
      produto_generico: 'Arroz Branco',
      product_type_label: 'Arroz Branco',
      categoria_macro: 'Mercearia',
      subcategoria: 'Grãos e Cereais',
      search_aliases: ['arroz tipo 1', 'arroz agulhinha'],
      keywords: ['arroz branco', 'agulhinha'],
      negative_keywords: ['integral', 'parboilizado', 'arboreo'],
      mapped_store_categories: {
        mambo: ['Mercearia / Arroz e Feijão / Arroz Branco'],
      },
    },
    {
      id: 'graos__feijao_carioca',
      product_type_key: 'graos__feijao_carioca',
      active: true,
      produto_generico: 'Feijão Carioca',
      product_type_label: 'Feijão Carioca',
      categoria_macro: 'Mercearia',
      subcategoria: 'Grãos e Cereais',
      search_aliases: ['feijao carioca tipo 1'],
      keywords: ['feijao carioca'],
      negative_keywords: ['preto', 'branco', 'fradinho'],
    },
    {
      id: 'laticinios__leite_integral',
      product_type_key: 'laticinios__leite_integral',
      active: true,
      produto_generico: 'Leite Integral',
      product_type_label: 'Leite Integral',
      categoria_macro: 'Laticínios e Frios',
      subcategoria: 'Leites',
      search_aliases: ['leite uht integral', 'leite longa vida integral'],
      keywords: ['leite integral', 'leite uht integral'],
      negative_keywords: ['desnatado', 'semidesnatado', 'condensado', 'em po', 'vegetal'],
    },
    {
      id: 'bebidas__agua_mineral_sem_gas',
      product_type_key: 'bebidas__agua_mineral_sem_gas',
      active: true,
      produto_generico: 'Água Mineral Sem Gás',
      product_type_label: 'Água Mineral Sem Gás',
      categoria_macro: 'Bebidas',
      subcategoria: 'Águas',
      search_aliases: ['agua mineral natural sem gas'],
      keywords: ['agua mineral sem gas'],
      negative_keywords: ['com gas', 'tonica', 'saborizada'],
    },
    {
      id: 'legado__inativo_teste',
      product_type_key: 'legado__inativo_teste',
      active: false,
      produto_generico: 'Item Inativo',
      product_type_label: 'Item Inativo',
      categoria_macro: 'Mercearia',
      subcategoria: 'Outros',
    },
  ];
}

function buildBaseCatalogDocs(): BackfillCatalogSeedDoc[] {
  return [
    {
      id: '7891000100103',
      data: {
        gtin: '7891000100103',
        product_type_key: 'graos__arroz_branco',
        clean_display_name: 'Arroz Branco Tipo 1 5kg',
      },
    },
    {
      // Catálogo apontando para chave inexistente na taxonomia (deve ser rejeitado pela whitelist)
      id: '7891000100301',
      data: {
        gtin: '7891000100301',
        product_type_key: 'chave_fantasma__fora_da_whitelist',
        clean_display_name: 'Produto Fantasma',
      },
    },
    {
      // Catálogo apontando para chave inativa na taxonomia (deve ser rejeitado)
      id: '7891000100400',
      data: {
        gtin: '7891000100400',
        product_type_key: 'legado__inativo_teste',
        clean_display_name: 'Produto Inativo',
      },
    },
  ];
}

function buildBaseTreeDocs(): BackfillStoreCategoryTreeSeedDoc[] {
  return [
    {
      id: 'paodeacucar',
      rede_slug: 'paodeacucar',
      tree: [
        {
          id: '100',
          name: 'Mercearia',
          path: 'Mercearia',
          children: [
            {
              id: '101',
              name: 'Feijão Carioca',
              path: 'Mercearia / Feijão Carioca',
              mapped_product_type_key: 'graos__feijao_carioca',
              manual_override: true,
            },
            {
              id: '102',
              name: 'Corredor Fantasma',
              path: 'Mercearia / Corredor Fantasma',
              mapped_product_type_key: 'invalida__nao_existe_na_taxonomia',
            },
          ],
        },
      ],
    },
    {
      id: 'mambo',
      rede_slug: 'mambo',
      tree: [
        {
          id: '200',
          name: 'Mercearia',
          path: 'Mercearia',
          children: [
            {
              id: '201',
              name: 'Arroz e Feijão',
              path: 'Mercearia / Arroz e Feijão',
              children: [
                {
                  id: '202',
                  name: 'Arroz Branco',
                  path: 'Mercearia / Arroz e Feijão / Arroz Branco',
                  // Mesmo se a árvore tiver outra chave ou manual_override, Camada 1 (GTIN) prevalece
                  mapped_product_type_key: 'graos__feijao_carioca',
                },
              ],
            },
          ],
        },
      ],
    },
  ];
}

test('prioriza Camada 1 (GTIN) > Camada 2 (store_category_trees) > Camada 3 (product_taxonomy) e respeita dryRun vs gravação', async () => {
  const store = new InMemoryStoreSkuTaxonomyBackfillStore({
    taxonomyDocs: buildBaseTaxonomyDocs(),
    catalogDocs: buildBaseCatalogDocs(),
    treeDocs: buildBaseTreeDocs(),
    storeSkuDocs: {
      // Já mapeado anteriormente -> não deve ser regravado
      'mambo__already_1': {
        network: 'mambo',
        store_sku_id: 'already_1',
        store_product_name: 'Água Mineral Sem Gás 500ml',
        mapped_product_type_key: 'bebidas__agua_mineral_sem_gas',
        price: 2.5,
      },
      // Conflito proposital: GTIN aponta para arroz_branco (Camada 1), árvore aponta para feijao_carioca (Camada 2).
      // Camada 1 DEVE vencer.
      'mambo__sku_l1': {
        network: 'mambo',
        store_sku_id: 'sku_l1',
        gtin: '7891000100103',
        store_product_name: 'Arroz Tipo 1 Pacote 5kg',
        store_category_path: 'Mercearia / Arroz e Feijão / Arroz Branco',
        price: 29.9,
        in_stock: true,
        image_url: 'https://cdn.example.com/arroz.jpg',
      },
      // Sem GTIN no catálogo, mas categoria mapeada em store_category_trees (Camada 2).
      // Mesmo com nome que também casaria em Camada 3, Camada 2 DEVE vencer.
      'paodeacucar__sku_l2': {
        network: 'paodeacucar',
        store_sku_id: 'sku_l2',
        gtin: null,
        store_product_name: 'Feijão Carioca Tipo 1 1kg',
        store_category_path: 'Mercearia / Feijão Carioca',
        category_ids: ['100', '101'],
        price: 8.49,
      },
      // Sem GTIN no catálogo e sem árvore mapeada -> cai na Camada 3 determinística via product_taxonomy
      'stmarche__sku_l3': {
        network: 'stmarche',
        store_sku_id: 'sku_l3',
        gtin: null,
        store_product_name: 'Leite UHT Integral 1L',
        store_category_path: 'Laticínios / Leites Longa Vida',
        price: 6.29,
      },
      // Termo negativo ("desnatado") impede falso positivo em leite_integral -> permanece sem cobertura
      'stmarche__sku_unmapped_neg': {
        network: 'stmarche',
        store_sku_id: 'sku_unmapped_neg',
        gtin: null,
        store_product_name: 'Leite UHT Desnatado 1L',
        store_category_path: 'Laticínios / Leites Desnatados',
        price: 6.49,
      },
    },
  });

  // 1) Dry Run: 0 gravações, métricas completas e top corredores/termos descobertos
  const dryRes = await runStoreSkuTaxonomyBackfill({ dryRun: true }, { store });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.total_scanned, 5);
  assert.equal(dryRes.already_mapped, 1);
  assert.equal(dryRes.eligible_unmapped, 4);
  assert.equal(dryRes.filled_total, 3);
  assert.equal(dryRes.filled_by_layer.layer1_catalog_gtin, 1);
  assert.equal(dryRes.filled_by_layer.layer2_category_tree, 1);
  assert.equal(dryRes.filled_by_layer.layer3_taxonomy_deterministic, 1);
  assert.equal(dryRes.still_unmapped, 1);
  assert.equal(dryRes.coverage_before_pct, 20);
  assert.equal(dryRes.estimated_coverage_after_pct, 80);
  assert.equal(dryRes.written_docs, 0);
  assert.equal(dryRes.written_batches, 0);
  assert.equal(store.committedOps.length, 0);
  assert.equal(dryRes.uncovered_top_aisles.length, 1);
  assert.equal(dryRes.uncovered_top_aisles[0]?.network, 'stmarche');
  assert.equal(dryRes.uncovered_top_terms.length, 1);

  // 2) Execução real (`dryRun: false`) com lote controlado
  const applyRes = await runStoreSkuTaxonomyBackfill(
    { dryRun: false, batchSize: 2, nowIso: '2026-12-19T12:00:00.000Z' },
    { store },
  );
  assert.equal(applyRes.dryRun, false);
  assert.equal(applyRes.written_docs, 3);
  assert.equal(applyRes.written_batches, 2);

  // Confere prioridades e preservação intacta dos demais campos do SKU
  const docL1 = store.storeSkuDocs.get('mambo__sku_l1');
  assert.equal(docL1?.mapped_product_type_key, 'graos__arroz_branco');
  assert.equal(docL1?.mapping_source, 'catalog_gtin');
  assert.equal(docL1?.updated_at, '2026-12-19T12:00:00.000Z');
  assert.equal(docL1?.price, 29.9);
  assert.equal(docL1?.image_url, 'https://cdn.example.com/arroz.jpg');

  const docL2 = store.storeSkuDocs.get('paodeacucar__sku_l2');
  assert.equal(docL2?.mapped_product_type_key, 'graos__feijao_carioca');
  assert.equal(docL2?.mapping_source, 'category_tree');
  assert.equal(docL2?.price, 8.49);

  const docL3 = store.storeSkuDocs.get('stmarche__sku_l3');
  assert.equal(docL3?.mapped_product_type_key, 'laticinios__leite_integral');
  assert.equal(docL3?.mapping_source, 'taxonomy_deterministic');
  assert.equal(docL3?.price, 6.29);

  // Item bloqueado por negative_keywords permanece sem mapped_product_type_key
  const docNeg = store.storeSkuDocs.get('stmarche__sku_unmapped_neg');
  assert.equal(docNeg?.mapped_product_type_key, undefined);
});

test('preserva estritamente documentos de store_sku_index com manual_override === true', async () => {
  const store = new InMemoryStoreSkuTaxonomyBackfillStore({
    taxonomyDocs: buildBaseTaxonomyDocs(),
    catalogDocs: buildBaseCatalogDocs(),
    treeDocs: buildBaseTreeDocs(),
    storeSkuDocs: {
      // Protegido manualmente com chave própria (não pode ser sobrescrito mesmo com GTIN de arroz_branco)
      'mambo__manual_mapped': {
        network: 'mambo',
        store_sku_id: 'manual_mapped',
        gtin: '7891000100103',
        store_product_name: 'Arroz Tipo 1 5kg',
        mapped_product_type_key: 'graos__feijao_carioca',
        manual_override: true,
        price: 25.0,
      },
      // Protegido manualmente como vazio/null (curador decidiu não mapear -> não pode ser preenchido)
      'paodeacucar__manual_empty': {
        network: 'paodeacucar',
        store_sku_id: 'manual_empty',
        gtin: '7891000100103',
        store_product_name: 'Leite UHT Integral 1L',
        store_category_path: 'Mercearia / Feijão Carioca',
        mapped_product_type_key: null,
        manual_override: true,
        price: 7.0,
      },
    },
  });

  const res = await runStoreSkuTaxonomyBackfill({ dryRun: false }, { store });
  assert.equal(res.total_scanned, 2);
  assert.equal(res.skipped_manual_override, 2);
  assert.equal(res.already_mapped, 1);
  assert.equal(res.eligible_unmapped, 0);
  assert.equal(res.filled_total, 0);
  assert.equal(res.written_docs, 0);
  assert.equal(store.committedOps.length, 0);
  assert.equal(store.storeSkuDocs.get('mambo__manual_mapped')?.mapped_product_type_key, 'graos__feijao_carioca');
  assert.equal(store.storeSkuDocs.get('paodeacucar__manual_empty')?.mapped_product_type_key, null);
});

test('rejeita estritamente chaves inexistentes ou inativas fora da whitelist de product_taxonomy', async () => {
  const store = new InMemoryStoreSkuTaxonomyBackfillStore({
    taxonomyDocs: buildBaseTaxonomyDocs(),
    catalogDocs: buildBaseCatalogDocs(),
    treeDocs: buildBaseTreeDocs(),
    storeSkuDocs: {
      // GTIN existe no catálogo mas com product_type_key fora da taxonomia -> rejeitado
      'mambo__ghost_catalog_key': {
        network: 'mambo',
        store_sku_id: 'ghost_catalog_key',
        gtin: '7891000100301',
        store_product_name: 'Produto Genérico Sem Match Xyz',
        store_category_path: 'Bazar / Utensílios',
      },
      // GTIN existe no catálogo mas com product_type_key com active: false -> rejeitado
      'mambo__inactive_catalog_key': {
        network: 'mambo',
        store_sku_id: 'inactive_catalog_key',
        gtin: '7891000100400',
        store_product_name: 'Item Legado Desativado',
        store_category_path: 'Outros',
      },
      // Categoria mapeada em store_category_trees para chave fora da taxonomia -> rejeitado
      'paodeacucar__ghost_tree_key': {
        network: 'paodeacucar',
        store_sku_id: 'ghost_tree_key',
        gtin: null,
        store_product_name: 'Acessório Diverso Sem Match',
        store_category_path: 'Mercearia / Corredor Fantasma',
        category_ids: ['100', '102'],
      },
    },
  });

  const res = await runStoreSkuTaxonomyBackfill({ dryRun: false }, { store });
  assert.equal(res.total_scanned, 3);
  assert.equal(res.filled_total, 0);
  assert.equal(res.still_unmapped, 3);
  assert.equal(res.written_docs, 0);
  assert.equal(store.committedOps.length, 0);
});

test('endpoint POST /api/admin/backfill-store-sku-taxonomy exige Bearer, usa dryRun=true por padrão e grava com dryRun=false', async () => {
  const store = new InMemoryStoreSkuTaxonomyBackfillStore({
    taxonomyDocs: buildBaseTaxonomyDocs(),
    catalogDocs: buildBaseCatalogDocs(),
    treeDocs: buildBaseTreeDocs(),
    storeSkuDocs: {
      'mambo__http_1': {
        network: 'mambo',
        store_sku_id: 'http_1',
        gtin: '7891000100103',
        store_product_name: 'Arroz Branco 5kg',
        price: 28.5,
      },
    },
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminOperationsRouter({
      apiToken: 'test-backfill-token',
      adapter: {} as AdminOperationsAdapter,
      backfillStore: store,
    }),
  );

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/api/admin/backfill-store-sku-taxonomy`;

    // 1) Sem token Bearer -> 401
    const unauthRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauthRes.status, 401);

    // 2) Body vazio -> dryRun = true por padrão (0 gravações)
    const dryHttpRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-backfill-token',
      },
      body: JSON.stringify({}),
    });
    assert.equal(dryHttpRes.status, 200);
    const dryBody = (await dryHttpRes.json()) as {
      ok: boolean;
      dryRun: boolean;
      filled_total: number;
      written_docs: number;
    };
    assert.equal(dryBody.ok, true);
    assert.equal(dryBody.dryRun, true);
    assert.equal(dryBody.filled_total, 1);
    assert.equal(dryBody.written_docs, 0);
    assert.equal(store.committedOps.length, 0);

    // 3) dryRun = false -> grava no store
    const applyHttpRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-backfill-token',
      },
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(applyHttpRes.status, 200);
    const applyBody = (await applyHttpRes.json()) as {
      ok: boolean;
      dryRun: boolean;
      written_docs: number;
      filled_by_layer: { layer1_catalog_gtin: number };
    };
    assert.equal(applyBody.ok, true);
    assert.equal(applyBody.dryRun, false);
    assert.equal(applyBody.written_docs, 1);
    assert.equal(applyBody.filled_by_layer.layer1_catalog_gtin, 1);
    assert.equal(store.storeSkuDocs.get('mambo__http_1')?.mapped_product_type_key, 'graos__arroz_branco');
    assert.equal(store.storeSkuDocs.get('mambo__http_1')?.mapping_source, 'catalog_gtin');
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

/**
 * Monta um subconjunto realista da Taxonomia 285 combinando nós novos e atualizações
 * in-place oficiais da migração para validar a blindagem determinística da Fase 1.
 */
function buildPhase1TaxonomyDocs(): BackfillTaxonomySeedDoc[] {
  const docsByKey = new Map<string, BackfillTaxonomySeedDoc>();

  // 1) Carrega todos os 82 novos nós oficiais do Bloco 1 (cervejas, vinhos, carnes, sopas, chás, etc.)
  for (const node of TAXONOMY_285_NEW_NODES) {
    docsByKey.set(node.product_type_key, {
      id: node.product_type_key,
      product_type_key: node.product_type_key,
      active: true,
      produto_generico: node.produto_generico,
      product_type_label: node.produto_generico,
      categoria_macro: node.categoria_macro,
      subcategoria: node.subcategoria,
      culinary_form_class: node.culinary_form_class,
      allowed_measure_families: [...node.allowed_measure_families],
      search_aliases: [...node.search_aliases],
      negative_keywords: [...node.negative_keywords],
    });
  }

  // 2) Nós pré-existentes essenciais para testar todas as regressões de contaminação
  const existingNodes: BackfillTaxonomySeedDoc[] = [
    {
      id: 'queijos__queijo_azul',
      product_type_key: 'queijos__queijo_azul',
      active: true,
      produto_generico: 'Queijo Azul / Gorgonzola',
      product_type_label: 'Queijo Azul / Gorgonzola',
      categoria_macro: 'Laticínios e Frios',
      subcategoria: 'Queijos',
      culinary_form_class: 'dairy_solid',
      allowed_measure_families: ['mass'],
      search_aliases: ['gorgonzola', 'roquefort', 'queijo azul'],
      negative_keywords: ['parmesao', 'provolone', 'brie', 'camembert', 'gouda'],
    },
    {
      id: 'queijos__queijo_parmesao',
      product_type_key: 'queijos__queijo_parmesao',
      active: true,
      produto_generico: 'Queijo Parmesão',
      product_type_label: 'Queijo Parmesão',
      categoria_macro: 'Laticínios e Frios',
      subcategoria: 'Queijos',
      culinary_form_class: 'dairy_solid',
      allowed_measure_families: ['mass'],
      search_aliases: ['queijo parmesao', 'parmesao ralado', 'parmesao peca', 'grana padano'],
      negative_keywords: ['molho', 'salgadinho', 'biscoito'],
    },
    {
      id: 'chas_prontos__cha_verde',
      product_type_key: 'chas_prontos__cha_verde',
      active: true,
      produto_generico: 'Chá Verde Pronto para Beber',
      product_type_label: 'Chá Verde Pronto para Beber',
      categoria_macro: 'Bebidas',
      subcategoria: 'Chás Prontos',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['cha verde pronto', 'cha verde lata', 'cha verde garrafa'],
      negative_keywords: ['sache', 'saquinho', 'infusao', 'capsula', 'caixa'],
    },
    {
      id: 'vinhos_e_espumantes__vinho_tinto',
      product_type_key: 'vinhos_e_espumantes__vinho_tinto',
      active: true,
      produto_generico: 'Vinho Tinto',
      product_type_label: 'Vinho Tinto',
      categoria_macro: 'Bebidas Alcoólicas',
      subcategoria: 'Vinhos e Espumantes',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['vinho tinto', 'vinho tinto seco', 'vinho tinto suave'],
      negative_keywords: ['vinagre', 'molho', 'geleia', 'azeite'],
    },
    {
      id: 'vinhos_e_espumantes__vinho_branco_rose',
      product_type_key: 'vinhos_e_espumantes__vinho_branco_rose',
      active: true,
      produto_generico: 'Vinho Branco',
      product_type_label: 'Vinho Branco',
      categoria_macro: 'Bebidas Alcoólicas',
      subcategoria: 'Vinhos e Espumantes',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['vinho branco', 'vinho branco seco', 'vinho verde'],
      negative_keywords: ['vinagre', 'rose', 'rosado', 'espumante'],
    },
    {
      id: 'vinhos_e_espumantes__espumante',
      product_type_key: 'vinhos_e_espumantes__espumante',
      active: true,
      produto_generico: 'Espumante / Prosecco',
      product_type_label: 'Espumante / Prosecco',
      categoria_macro: 'Bebidas Alcoólicas',
      subcategoria: 'Vinhos e Espumantes',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['espumante', 'prosecco', 'champagne', 'cava', 'brut', 'moscatel'],
      negative_keywords: ['vinagre', 'sabonete'],
    },
    {
      id: 'molhos_e_temperos__vinagre',
      product_type_key: 'molhos_e_temperos__vinagre',
      active: true,
      produto_generico: 'Vinagre',
      product_type_label: 'Vinagre',
      categoria_macro: 'Mercearia',
      subcategoria: 'Molhos e Temperos',
      culinary_form_class: 'condiment_sauce',
      allowed_measure_families: ['volume'],
      search_aliases: ['vinagre', 'vinagre de vinho tinto', 'vinagre de maca', 'vinagre balsamico'],
      negative_keywords: [],
    },
    {
      id: 'manteigas_e_margarinas__manteiga',
      product_type_key: 'manteigas_e_margarinas__manteiga',
      active: true,
      produto_generico: 'Manteiga',
      product_type_label: 'Manteiga',
      categoria_macro: 'Laticínios e Frios',
      subcategoria: 'Manteigas e Margarinas',
      culinary_form_class: 'dairy_solid',
      allowed_measure_families: ['mass'],
      search_aliases: ['manteiga', 'manteiga com sal', 'manteiga sem sal', 'manteiga extra'],
      negative_keywords: ['pipoca', 'biscoito', 'bolacha', 'cacau', 'amendoim'],
    },
    {
      id: 'conservas_de_pescados__atum',
      product_type_key: 'conservas_de_pescados__atum',
      active: true,
      produto_generico: 'Atum em Conserva',
      product_type_label: 'Atum em Conserva',
      categoria_macro: 'Mercearia',
      subcategoria: 'Conservas e Enlatados',
      culinary_form_class: 'canned_preserved',
      allowed_measure_families: ['mass'],
      search_aliases: ['atum', 'atum solido', 'atum ralado', 'atum em azeite'],
      negative_keywords: ['pate', 'sardinha'],
    },
    {
      id: 'oleos_e_azeites__azeite_de_oliva',
      product_type_key: 'oleos_e_azeites__azeite_de_oliva',
      active: true,
      produto_generico: 'Azeite de Oliva',
      product_type_label: 'Azeite de Oliva',
      categoria_macro: 'Mercearia',
      subcategoria: 'Óleos e Azeites',
      culinary_form_class: 'oil_fat',
      allowed_measure_families: ['volume'],
      search_aliases: ['azeite de oliva', 'azeite extra virgem', 'azeite virgem'],
      negative_keywords: ['atum', 'sardinha', 'azeitona', 'molho', 'sabonete'],
    },
    {
      id: 'legumes__cebola',
      product_type_key: 'legumes__cebola',
      active: true,
      produto_generico: 'Cebola',
      product_type_label: 'Cebola',
      categoria_macro: 'Hortifruti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_produce',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['cebola', 'cebola nacional', 'cebola roxa'],
      negative_keywords: ['sopa', 'creme', 'tempero', 'caldo', 'em po', 'desidratada', 'molho'],
    },
    {
      id: 'legumes__alho',
      product_type_key: 'legumes__alho',
      active: true,
      produto_generico: 'Alho',
      product_type_label: 'Alho',
      categoria_macro: 'Hortifruti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_produce',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['alho', 'alho roxo', 'alho granel'],
      negative_keywords: ['pao', 'torrada', 'tempero', 'pasta', 'molho', 'creme', 'em po'],
    },
    {
      id: 'legumes__tomate',
      product_type_key: 'legumes__tomate',
      active: true,
      produto_generico: 'Tomate',
      product_type_label: 'Tomate',
      categoria_macro: 'Hortifruti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_produce',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['tomate', 'tomate italiano', 'tomate cereja', 'tomate debora'],
      negative_keywords: ['molho', 'extrato', 'polpa', 'passata', 'pelado', 'seco', 'ketchup'],
    },
    {
      id: 'molhos_e_temperos__molho_de_tomate',
      product_type_key: 'molhos_e_temperos__molho_de_tomate',
      active: true,
      produto_generico: 'Molho de Tomate',
      product_type_label: 'Molho de Tomate',
      categoria_macro: 'Mercearia',
      subcategoria: 'Molhos e Temperos',
      culinary_form_class: 'condiment_sauce',
      allowed_measure_families: ['mass', 'volume'],
      search_aliases: ['molho de tomate', 'molho tomate tradicional', 'passata de tomate'],
      negative_keywords: ['ketchup'],
    },
    {
      id: 'aguas__agua_mineral',
      product_type_key: 'aguas__agua_mineral',
      active: true,
      produto_generico: 'Água Mineral',
      product_type_label: 'Água Mineral',
      categoria_macro: 'Bebidas',
      subcategoria: 'Águas',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['agua mineral', 'agua mineral sem gas', 'agua mineral com gas'],
      negative_keywords: ['sanitaria', 'oxigenada', 'micelar', 'coco', 'tonica', 'alvejante'],
    },
    {
      id: 'limpeza_geral__agua_sanitaria',
      product_type_key: 'limpeza_geral__agua_sanitaria',
      active: true,
      produto_generico: 'Água Sanitária',
      product_type_label: 'Água Sanitária',
      categoria_macro: 'Limpeza',
      subcategoria: 'Limpeza Geral',
      culinary_form_class: 'cleaning_household',
      allowed_measure_families: ['volume'],
      search_aliases: ['agua sanitaria', 'cloro ativo', 'alvejante com cloro'],
      negative_keywords: ['mineral'],
    },
    {
      id: 'verduras_e_folhas__alface',
      product_type_key: 'verduras_e_folhas__alface',
      active: true,
      produto_generico: 'Alface',
      product_type_label: 'Alface',
      categoria_macro: 'Hortifruti',
      subcategoria: 'Verduras e Folhas',
      culinary_form_class: 'fresh_produce',
      allowed_measure_families: ['unit', 'mass'],
      search_aliases: ['alface', 'alface americana', 'alface crespa', 'alface iceberg'],
      negative_keywords: [],
    },
    {
      id: 'cervejas__cerveja_pilsen',
      product_type_key: 'cervejas__cerveja_pilsen',
      active: true,
      produto_generico: 'Cerveja Pilsen',
      product_type_label: 'Cerveja Pilsen',
      categoria_macro: 'Bebidas Alcoólicas',
      subcategoria: 'Cervejas',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['cerveja pilsen', 'pilsen', 'pilsner'],
      negative_keywords: ['sem alcool', 'zero alcool', 'ipa', 'weiss', 'stout'],
    },
    {
      id: 'cervejas__cerveja_sem_alcool',
      product_type_key: 'cervejas__cerveja_sem_alcool',
      active: true,
      produto_generico: 'Cerveja Sem Álcool',
      product_type_label: 'Cerveja Sem Álcool',
      categoria_macro: 'Bebidas Alcoólicas',
      subcategoria: 'Cervejas',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['cerveja sem alcool', 'cerveja zero alcool', 'cerveja 0.0'],
      negative_keywords: [],
    },
    {
      id: 'cervejas__cerveja_lager_puro_malte',
      product_type_key: 'cervejas__cerveja_lager_puro_malte',
      active: true,
      produto_generico: 'Cerveja Lager / Puro Malte',
      product_type_label: 'Cerveja Lager / Puro Malte',
      categoria_macro: 'Bebidas Alcoólicas',
      subcategoria: 'Cervejas',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['cerveja puro malte', 'cerveja lager', 'puro malte'],
      negative_keywords: ['sem alcool', 'zero alcool', 'ipa', 'weiss', 'stout'],
    },
    {
      id: 'cervejas__cerveja_artesanal_ipa',
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      active: true,
      produto_generico: 'Cerveja IPA / Session IPA',
      product_type_label: 'Cerveja IPA / Session IPA',
      categoria_macro: 'Bebidas Alcoólicas',
      subcategoria: 'Cervejas',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['cerveja ipa', 'session ipa', 'india pale ale', 'double ipa', 'neipa'],
      negative_keywords: ['sem alcool', 'zero alcool'],
    },
    {
      id: 'destilados_e_drinks__destilado',
      product_type_key: 'destilados_e_drinks__destilado',
      active: true,
      produto_generico: 'Outros Destilados (Rum, Tequila, Saquê)',
      product_type_label: 'Outros Destilados (Rum, Tequila, Saquê)',
      categoria_macro: 'Bebidas Alcoólicas',
      subcategoria: 'Destilados e Drinks',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['rum', 'tequila', 'saque', 'conhaque', 'brandy', 'destilado'],
      negative_keywords: ['gin', 'vodka', 'whisky', 'cachaca', 'licor'],
    },
    {
      id: 'destilados_e_drinks__bebida_mista_pronta',
      product_type_key: 'destilados_e_drinks__bebida_mista_pronta',
      active: true,
      produto_generico: 'Drink Pronto / Ice',
      product_type_label: 'Drink Pronto / Ice',
      categoria_macro: 'Bebidas Alcoólicas',
      subcategoria: 'Destilados e Drinks',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['smirnoff ice', 'beats', 'skol beats', 'drink pronto', 'gin tonica lata', 'bebida mista alcoolica'],
      negative_keywords: ['alface', 'iceberg', 'sorvete', 'cha', 'cafe'],
    },
    // Nós desativados para validar manual_override e Layer 1/2
    {
      id: 'carnes_bovinas__cortes_churrasco',
      product_type_key: 'carnes_bovinas__cortes_churrasco',
      active: false,
      produto_generico: 'Cortes de Churrasco (Desativado)',
    },
    {
      id: 'mercearia_geral__camisa_fan_tamanho_g',
      product_type_key: 'mercearia_geral__camisa_fan_tamanho_g',
      active: false,
      produto_generico: 'Camisa Fan Tamanho G (Lixo Desativado)',
    },
  ];

  for (const node of existingNodes) {
    if (!docsByKey.has(node.product_type_key)) {
      docsByKey.set(node.product_type_key, node);
    }
  }

  // 3) Aplica overrides de atualização in-place oficiais da migração 285 quando o nó existir na fixture
  for (const patch of TAXONOMY_285_IN_PLACE_UPDATES) {
    const existing = docsByKey.get(patch.product_type_key);
    if (!existing) continue;
    if (patch.culinary_form_class) existing.culinary_form_class = patch.culinary_form_class;
    if (patch.allowed_measure_families) {
      existing.allowed_measure_families = [...patch.allowed_measure_families];
    }
    if (patch.negative_keywords && patch.negative_keywords.length > 0) {
      existing.negative_keywords = [
        ...(existing.negative_keywords ?? []),
        ...patch.negative_keywords,
      ];
    }
    if (patch.search_aliases && patch.search_aliases.length > 0) {
      existing.search_aliases = [
        ...(existing.search_aliases ?? []),
        ...patch.search_aliases,
      ];
    }
  }

  return Array.from(docsByKey.values());
}

function buildPhase1Classifier(taxonomyDocs: ReadonlyArray<BackfillTaxonomySeedDoc>) {
  const activeKeys = new Set(
    taxonomyDocs.filter((d) => d.active !== false).map((d) => d.product_type_key),
  );
  return buildDeterministicTaxonomyClassifier(taxonomyDocs, activeKeys);
}

test('Fase 1 — blindagem contra 12 regressões de contaminação (marca, gate físico, pós-preposição, negative_keywords, regra 1:1)', () => {
  const taxonomyDocs = buildPhase1TaxonomyDocs();
  const classifier = buildPhase1Classifier(taxonomyDocs);

  // 1) Subtração de marca: "Faixa Azul" não pode casar "queijos__queijo_azul"
  const queijoParmesao = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Queijo Parmesão Faixa Azul 200g',
    brand: 'Faixa Azul',
    measurementUnit: 'g',
    unitMultiplier: 200,
    storeCategoryPaths: ['Laticínios e Frios / Queijos'],
    classifier,
  });
  assert.equal(queijoParmesao?.mapped_product_type_key, 'queijos__queijo_parmesao');

  // 2) Gate físico/unitário: chá em sachê (g) não pode ir para chas_prontos__cha_verde (liquid_rtd / volume)
  const chaSache = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'paodeacucar',
    storeProductName: 'Chá Verde Leão 15g 10 Sachês',
    brand: 'Leão',
    measurementUnit: 'g',
    unitMultiplier: 15,
    storeCategoryPaths: ['Mercearia / Cafés e Chás'],
    classifier,
  });
  assert.equal(chaSache?.mapped_product_type_key, 'cafes_e_chas__cha_em_sache_infusao');

  // 3) Pós-preposição: "Vinagre de Vinho Tinto" -> vinagre (nunca vinho_tinto)
  const vinagre = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'stmarche',
    storeProductName: 'Vinagre de Vinho Tinto Castelo 750ml',
    brand: 'Castelo',
    measurementUnit: 'ml',
    unitMultiplier: 750,
    storeCategoryPaths: ['Mercearia / Molhos e Temperos / Vinagres'],
    classifier,
  });
  assert.equal(vinagre?.mapped_product_type_key, 'molhos_e_temperos__vinagre');

  // 4) Pós-preposição: "Pipoca ... Sabor Manteiga" nunca pode virar manteiga
  const pipoca = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Pipoca para Micro-ondas Sabor Manteiga 100g',
    brand: 'Yoki',
    measurementUnit: 'g',
    unitMultiplier: 100,
    storeCategoryPaths: ['Mercearia / Snacks e Salgadinhos'],
    classifier,
  });
  assert.notEqual(pipoca?.mapped_product_type_key, 'manteigas_e_margarinas__manteiga');

  // 5) Pós-preposição: "Atum Sólido em Azeite de Oliva" -> atum (nunca azeite_de_oliva)
  const atum = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Atum Sólido em Azeite de Oliva Gomes da Costa 170g',
    brand: 'Gomes da Costa',
    measurementUnit: 'g',
    unitMultiplier: 170,
    storeCategoryPaths: ['Mercearia / Conservas'],
    classifier,
  });
  assert.equal(atum?.mapped_product_type_key, 'conservas_de_pescados__atum');

  // 6) Pós-preposição: "Sopa Creme de Cebola" -> sopa_creme_pronto (nunca legumes__cebola)
  const sopa = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'paodeacucar',
    storeProductName: 'Sopa Creme de Cebola Maggi 68g',
    brand: 'Maggi',
    measurementUnit: 'g',
    unitMultiplier: 68,
    storeCategoryPaths: ['Mercearia / Sopas e Caldos'],
    classifier,
  });
  assert.equal(sopa?.mapped_product_type_key, 'sopas_e_caldos__sopa_creme_pronto');

  // 7) Pós-preposição: "Pão de Alho" nunca pode virar legumes__alho
  const paoAlho = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'stmarche',
    storeProductName: 'Pão de Alho Tradicional Santa Massa 400g',
    brand: 'Santa Massa',
    measurementUnit: 'g',
    unitMultiplier: 400,
    storeCategoryPaths: ['Padaria / Pães Especiais'],
    classifier,
  });
  assert.notEqual(paoAlho?.mapped_product_type_key, 'legumes__alho');

  // 8) Pós-preposição: "Molho de Tomate" -> molho_de_tomate (nunca legumes__tomate)
  const molhoTomate = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Molho de Tomate Tradicional Heinz 340g',
    brand: 'Heinz',
    measurementUnit: 'g',
    unitMultiplier: 340,
    storeCategoryPaths: ['Mercearia / Molhos'],
    classifier,
  });
  assert.equal(molhoTomate?.mapped_product_type_key, 'molhos_e_temperos__molho_de_tomate');

  // 9) Pós-preposição: "Salgadinho de Milho Sabor Queijo" nunca pode virar queijos__*
  const salgadinho = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'paodeacucar',
    storeProductName: 'Salgadinho de Milho Sabor Queijo Cheetos 90g',
    brand: 'Elma Chips',
    measurementUnit: 'g',
    unitMultiplier: 90,
    storeCategoryPaths: ['Mercearia / Salgadinhos'],
    classifier,
  });
  assert.equal(
    salgadinho?.mapped_product_type_key?.startsWith('queijos__') ?? false,
    false,
  );

  // 10) Negative keyword guard: "Água Sanitária" -> limpeza_geral__agua_sanitaria (nunca agua_mineral)
  const aguaSanitaria = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Água Sanitária Qboa 2L',
    brand: 'Qboa',
    measurementUnit: 'l',
    unitMultiplier: 2,
    storeCategoryPaths: ['Limpeza / Alvejantes e Água Sanitária'],
    classifier,
  });
  assert.equal(aguaSanitaria?.mapped_product_type_key, 'limpeza_geral__agua_sanitaria');

  // 11) Remoção de "ice" solto + guard: "Alface Iceberg" -> verduras_e_folhas__alface (nunca bebida_mista_pronta)
  const alfaceIceberg = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'naturaldaterra',
    storeProductName: 'Alface Iceberg Hidropônica 1un',
    measurementUnit: 'un',
    unitMultiplier: 1,
    storeCategoryPaths: ['Hortifruti / Verduras e Folhas'],
    classifier,
  });
  assert.equal(alfaceIceberg?.mapped_product_type_key, 'verduras_e_folhas__alface');

  // 12) Regra estrita 1:1 na Camada 2: corredor compartilhado (>= 2 nós ativos) NÃO atribui na Camada 2 e delega à Camada 3
  const sharedAisleTaxonomy: BackfillTaxonomySeedDoc[] = [
    ...taxonomyDocs.map((doc) => {
      if (doc.product_type_key === 'carnes_bovinas__picanha') {
        return {
          ...doc,
          mapped_store_categories: { mambo: ['Açougue / Bovinos / Cortes Especiais'] },
        };
      }
      if (doc.product_type_key === 'carnes_bovinas__costela_bovina') {
        return {
          ...doc,
          mapped_store_categories: { mambo: ['Açougue / Bovinos / Cortes Especiais'] },
        };
      }
      return doc;
    }),
  ];
  const resolver = createStoreSkuLayer1And2Resolver({
    taxonomyDocs: sharedAisleTaxonomy,
    catalogDocs: [
      {
        id: '7899999000111',
        data: {
          gtin: '7899999000111',
          product_type_key: 'carnes_bovinas__cortes_churrasco', // inativo -> deve ser ignorado na Camada 1
        },
      },
    ],
    treeDocs: [],
  });

  // Camada 1/2 isolada DEVE retornar null (GTIN inativo + corredor compartilhado por 2 nós)
  const l12Only = resolver.resolveLayers1And2({
    network: 'mambo',
    gtin: '7899999000111',
    store_category_path: 'Açougue / Bovinos / Cortes Especiais',
  });
  assert.equal(l12Only, null);

  // Candidatos do corredor compartilhado são repassados para a Camada 3
  const sharedCandidates = resolver.resolveLayer2CandidateKeys({
    network: 'mambo',
    store_category_path: 'Açougue / Bovinos / Cortes Especiais',
  });
  assert.deepEqual([...sharedCandidates].sort(), [
    'carnes_bovinas__costela_bovina',
    'carnes_bovinas__picanha',
  ]);

  // resolveAll3Layers delega à Camada 3 e acerta Picanha com mapping_source = taxonomy_deterministic
  const resolvedAll3 = resolver.resolveAll3Layers({
    network: 'mambo',
    gtin: '7899999000111',
    store_product_name: 'Picanha Bovina Angus Resfriada 1.2kg',
    measurement_unit: 'kg',
    unit_multiplier: 1.2,
    store_category_path: 'Açougue / Bovinos / Cortes Especiais',
  });
  assert.equal(resolvedAll3?.mapped_product_type_key, 'carnes_bovinas__picanha');
  assert.equal(resolvedAll3?.mapping_source, 'taxonomy_deterministic');
});

test('Fase 1 — vinhos (split Rosé + dicionário de uvas) e extração determinística de origin_country', () => {
  const classifier = buildPhase1Classifier(buildPhase1TaxonomyDocs());

  const rose = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'stmarche',
    storeProductName: 'Vinho Rosé Chileno Concha y Toro Reservado 750ml',
    measurementUnit: 'ml',
    unitMultiplier: 750,
    storeCategoryPaths: ['Bebidas Alcoólicas / Vinhos'],
    classifier,
  });
  assert.equal(rose?.mapped_product_type_key, 'vinhos_e_espumantes__vinho_rose');
  assert.equal(
    extractDeterministicOriginCountry(
      'Vinho Rosé Chileno Concha y Toro Reservado 750ml',
      rose?.mapped_product_type_key,
    ),
    'Chile',
  );

  // Sem palavra "branco" no título -> dicionário de uva Chardonnay resolve para vinho_branco_rose
  const chardonnay = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Vinho Casillero del Diablo Chardonnay 750ml',
    measurementUnit: 'ml',
    unitMultiplier: 750,
    storeCategoryPaths: ['Bebidas / Vinhos'],
    classifier,
  });
  assert.equal(chardonnay?.mapped_product_type_key, 'vinhos_e_espumantes__vinho_branco_rose');

  // Sem palavra "tinto" no título -> dicionário de uva Malbec resolve para vinho_tinto + região Mendoza -> Argentina
  const malbec = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'paodeacucar',
    storeProductName: 'Vinho Catena Zapata Malbec Mendoza 750ml',
    measurementUnit: 'ml',
    unitMultiplier: 750,
    storeCategoryPaths: ['Bebidas / Vinhos'],
    classifier,
  });
  assert.equal(malbec?.mapped_product_type_key, 'vinhos_e_espumantes__vinho_tinto');
  assert.equal(
    extractDeterministicOriginCountry(
      'Vinho Catena Zapata Malbec Mendoza 750ml',
      malbec?.mapped_product_type_key,
    ),
    'Argentina',
  );

  // Vinho do Porto -> vinho_outros_licorosos + Portugal
  const porto = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'stmarche',
    storeProductName: 'Vinho do Porto Tawny Taylor Portugal 750ml',
    measurementUnit: 'ml',
    unitMultiplier: 750,
    storeCategoryPaths: ['Bebidas / Vinhos Especiais'],
    classifier,
  });
  assert.equal(porto?.mapped_product_type_key, 'vinhos_e_espumantes__vinho_outros_licorosos');
  assert.equal(
    extractDeterministicOriginCountry(
      'Vinho do Porto Tawny Taylor Portugal 750ml',
      porto?.mapped_product_type_key,
    ),
    'Portugal',
  );
});

test('Fase 1 — cascata exata das 10 chaves canônicas de Cervejas e 7 chaves de Destilados', () => {
  const classifier = buildPhase1Classifier(buildPhase1TaxonomyDocs());

  const beerCases: Array<[string, string]> = [
    // Precedência máxima: Sem Álcool vence IPA e Puro Malte
    ['Cerveja Heineken 0.0 Sem Álcool Long Neck 330ml', 'cervejas__cerveja_sem_alcool'],
    ['Cerveja Colorado IPA Sem Álcool Lata 355ml', 'cervejas__cerveja_sem_alcool'],
    // 2ª prioridade: Leve / Low Carb / Sem Glúten
    ['Cerveja Michelob Ultra Low Carb Lata 350ml', 'cervejas__cerveja_leve_low_carb_sem_gluten'],
    ['Cerveja Stella Artois Pure Gold Sem Glúten 330ml', 'cervejas__cerveja_leve_low_carb_sem_gluten'],
    // Estilos específicos (chaves exatas do Bloco 1)
    ['Cerveja Lagunitas IPA Garrafa 355ml', 'cervejas__cerveja_artesanal_ipa'],
    ['Cerveja Baden Baden Witbier Lata 350ml', 'cervejas__cerveja_trigo_weiss_witbier'],
    ['Cerveja Guinness Draught Stout Lata 440ml', 'cervejas__cerveja_escura_stout_malzbier'],
    ['Cerveja Leffe Blonde Belga Abadia 330ml', 'cervejas__cerveja_belga_abadia_blond'],
    ['Cerveja Patagonia Amber Lager 740ml', 'cervejas__cerveja_pale_amber_red_vienna'],
    ['Cerveja Spaten Puro Malte Lager 350ml', 'cervejas__cerveja_lager_puro_malte'],
    ['Cerveja Brahma Chopp Pilsen Lata 350ml', 'cervejas__cerveja_pilsen'],
    // Fallback por último: Outras Especiais
    ['Cerveja Catharina Sour Frutas Vermelhas 473ml', 'cervejas__cerveja_outras_especiais'],
  ];

  for (const [title, expectedKey] of beerCases) {
    const result = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'mambo',
      storeProductName: title,
      measurementUnit: 'ml',
      unitMultiplier: 350,
      storeCategoryPaths: ['Bebidas Alcoólicas / Cervejas'],
      classifier,
    });
    assert.equal(
      result?.mapped_product_type_key,
      expectedKey,
      `Cerveja "${title}" deveria mapear para ${expectedKey}, obteve ${result?.mapped_product_type_key}`,
    );
  }

  const spiritCases: Array<[string, string]> = [
    ['Gin Tanqueray London Dry 750ml', 'destilados_e_drinks__gin'],
    ['Vodka Absolut Original Sueca 1L', 'destilados_e_drinks__vodka'],
    ['Whisky Johnnie Walker Black Label 12 Anos 1L', 'destilados_e_drinks__whisky'],
    ['Cachaça Ypióca Ouro Reserva 965ml', 'destilados_e_drinks__cachaca'],
    ['Aperitivo Aperol Italiano 750ml', 'destilados_e_drinks__licor_aperitivo'],
    ['Bebida Mista Smirnoff Ice Long Neck 275ml', 'destilados_e_drinks__bebida_mista_pronta'],
    // Fallback genérico destilado apenas por último (Rum, Tequila, Saquê)
    ['Rum Bacardi Carta Blanca 980ml', 'destilados_e_drinks__destilado'],
    ['Tequila Jose Cuervo Especial Ouro 750ml', 'destilados_e_drinks__destilado'],
    ['Saquê Azuma Kirin Dourado 740ml', 'destilados_e_drinks__destilado'],
  ];

  for (const [title, expectedKey] of spiritCases) {
    const result = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'paodeacucar',
      storeProductName: title,
      measurementUnit: 'ml',
      unitMultiplier: 750,
      storeCategoryPaths: ['Bebidas Alcoólicas / Destilados'],
      classifier,
    });
    assert.equal(
      result?.mapped_product_type_key,
      expectedKey,
      `Destilado "${title}" deveria mapear para ${expectedKey}, obteve ${result?.mapped_product_type_key}`,
    );
  }
});

test('Fase 1 — reverifyExisting reclassifica manual_override desativado, limpa lixo para null, move contaminados e gera relatório by_network', async () => {
  const store = new InMemoryStoreSkuTaxonomyBackfillStore({
    taxonomyDocs: buildPhase1TaxonomyDocs(),
    catalogDocs: [],
    treeDocs: [],
    storeSkuDocs: {
      // 1) manual_override em nó ATIVO -> deve ficar intocado
      'mambo__manual_active': {
        network: 'mambo',
        store_sku_id: 'manual_active',
        store_product_name: 'Queijo Parmesão Faixa Azul 200g',
        brand: 'Faixa Azul',
        mapped_product_type_key: 'queijos__queijo_parmesao',
        manual_override: true,
        price: 29.9,
      },
      // 2) manual_override apontando para cortes_churrasco (DESATIVADO) -> reclassifica automaticamente via Camada 3
      'mambo__manual_deactivated_cut': {
        network: 'mambo',
        store_sku_id: 'manual_deactivated_cut',
        store_product_name: 'Picanha Bovina Angus Resfriada 1.2kg',
        measurement_unit: 'kg',
        unit_multiplier: 1.2,
        store_category_path: 'Açougue / Bovinos',
        mapped_product_type_key: 'carnes_bovinas__cortes_churrasco',
        manual_override: true,
        price: 119.9,
      },
      // 3) manual_override apontando para nó lixo DESATIVADO -> sem match na Camada 3 -> limpa para null
      'mambo__manual_deactivated_junk': {
        network: 'mambo',
        store_sku_id: 'manual_deactivated_junk',
        store_product_name: 'Camisa Fan Tamanho G Oficial',
        store_category_path: 'Bazar / Vestuário',
        mapped_product_type_key: 'mercearia_geral__camisa_fan_tamanho_g',
        manual_override: true,
        price: 79.9,
      },
      // 4) SKU regular contaminado (Vinagre mapeado como vinho_tinto) -> move para vinagre
      'stmarche__contaminated_move': {
        network: 'stmarche',
        store_sku_id: 'contaminated_move',
        store_product_name: 'Vinagre de Vinho Tinto Castelo 750ml',
        measurement_unit: 'ml',
        unit_multiplier: 750,
        store_category_path: 'Mercearia / Molhos e Temperos',
        mapped_product_type_key: 'vinhos_e_espumantes__vinho_tinto',
        mapping_source: 'taxonomy_deterministic',
        price: 12.9,
      },
      // 5) SKU regular contaminado sem outro nó na fixture (Pipoca mapeada como manteiga) -> desmapeia para null
      'stmarche__contaminated_unmap': {
        network: 'stmarche',
        store_sku_id: 'contaminated_unmap',
        store_product_name: 'Pipoca para Micro-ondas Sabor Manteiga 100g',
        measurement_unit: 'g',
        unit_multiplier: 100,
        store_category_path: 'Mercearia / Snacks',
        mapped_product_type_key: 'manteigas_e_margarinas__manteiga',
        mapping_source: 'taxonomy_deterministic',
        price: 5.49,
      },
      // 6) SKU novo sem mapeamento -> mapeia para vinho_rose + extrai origin_country = Chile
      'paodeacucar__new_rose': {
        network: 'paodeacucar',
        store_sku_id: 'new_rose',
        store_product_name: 'Vinho Rosé Chileno Santa Helena 750ml',
        measurement_unit: 'ml',
        unit_multiplier: 750,
        store_category_path: 'Bebidas Alcoólicas / Vinhos',
        price: 49.9,
      },
    },
  });

  // 1) Dry Run com reverifyExisting: true
  const dryRes = await runStoreSkuTaxonomyBackfill(
    { dryRun: true, reverifyExisting: true },
    { store },
  );
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.reverify_existing, true);
  assert.equal(dryRes.skipped_manual_override, 1);
  assert.equal(dryRes.reclassified_manual_overrides.length, 2);
  assert.equal(dryRes.moved_count, 2); // manual_deactivated_cut + contaminated_move
  assert.equal(dryRes.unmapped_count, 2); // manual_deactivated_junk + contaminated_unmap
  assert.equal(dryRes.filled_total, 3); // manual_deactivated_cut + contaminated_move + new_rose
  assert.equal(dryRes.written_docs, 0);
  assert.equal(store.committedOps.length, 0);

  const manualCutEntry = dryRes.reclassified_manual_overrides.find(
    (entry) => entry.docId === 'mambo__manual_deactivated_cut',
  );
  assert.equal(manualCutEntry?.action, 'reclassified');
  assert.equal(manualCutEntry?.from_key, 'carnes_bovinas__cortes_churrasco');
  assert.equal(manualCutEntry?.to_key, 'carnes_bovinas__picanha');

  const manualJunkEntry = dryRes.reclassified_manual_overrides.find(
    (entry) => entry.docId === 'mambo__manual_deactivated_junk',
  );
  assert.equal(manualJunkEntry?.action, 'cleared_to_null');
  assert.equal(manualJunkEntry?.from_key, 'mercearia_geral__camisa_fan_tamanho_g');
  assert.equal(manualJunkEntry?.to_key, null);

  assert.equal(dryRes.by_network.mambo?.total, 3);
  assert.equal(dryRes.by_network.mambo?.mapped_before, 1); // apenas 1 chave ativa antes; os 2 manual_override apontavam para nós desativados
  assert.equal(dryRes.by_network.mambo?.mapped_after, 2);
  assert.equal(dryRes.by_network.stmarche?.mapped_before, 2);
  assert.equal(dryRes.by_network.stmarche?.mapped_after, 1);
  assert.equal(dryRes.by_network.paodeacucar?.mapped_before, 0);
  assert.equal(dryRes.by_network.paodeacucar?.mapped_after, 1);
  assert.equal(dryRes.by_network.paodeacucar?.coverage_after_pct, 100);

  // 2) Execução real via endpoint HTTP com reverifyExisting: true e dryRun: false
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminOperationsRouter({
      apiToken: 'test-reverify-token',
      adapter: {} as AdminOperationsAdapter,
      backfillStore: store,
    }),
  );

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/api/admin/backfill-store-sku-taxonomy`;

    const applyHttpRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-reverify-token',
      },
      body: JSON.stringify({ dryRun: false, reverifyExisting: true }),
    });
    assert.equal(applyHttpRes.status, 200);
    const body = (await applyHttpRes.json()) as {
      ok: boolean;
      reverify_existing: boolean;
      written_docs: number;
      moved_count: number;
      unmapped_count: number;
    };
    assert.equal(body.ok, true);
    assert.equal(body.reverify_existing, true);
    assert.equal(body.written_docs, 5);
    assert.equal(body.moved_count, 2);
    assert.equal(body.unmapped_count, 2);

    // Verifica persistência exata no store
    assert.equal(
      store.storeSkuDocs.get('mambo__manual_active')?.mapped_product_type_key,
      'queijos__queijo_parmesao',
    );
    assert.equal(
      store.storeSkuDocs.get('mambo__manual_deactivated_cut')?.mapped_product_type_key,
      'carnes_bovinas__picanha',
    );
    assert.equal(
      store.storeSkuDocs.get('mambo__manual_deactivated_junk')?.mapped_product_type_key,
      null,
    );
    assert.equal(
      store.storeSkuDocs.get('mambo__manual_deactivated_junk')?.mapping_source,
      null,
    );
    assert.equal(
      store.storeSkuDocs.get('stmarche__contaminated_move')?.mapped_product_type_key,
      'molhos_e_temperos__vinagre',
    );
    assert.equal(
      store.storeSkuDocs.get('stmarche__contaminated_unmap')?.mapped_product_type_key,
      null,
    );
    assert.equal(
      store.storeSkuDocs.get('paodeacucar__new_rose')?.mapped_product_type_key,
      'vinhos_e_espumantes__vinho_rose',
    );
    assert.equal(store.storeSkuDocs.get('paodeacucar__new_rose')?.origin_country, 'Chile');
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test('Blocos A/B/C: bloqueia as 8 contaminações de prateleira (Camada 2 ampla + Camada 3), corrige Heineken Sem Glúten, St. Marche sem corredor e isola quotable=false', async () => {
  const store = new InMemoryStoreSkuTaxonomyBackfillStore({
    taxonomyDocs: [
      {
        id: 'carnes_bovinas__file_mignon',
        product_type_key: 'carnes_bovinas__file_mignon',
        produto_generico: 'Filé Mignon',
        categoria_macro: 'Carnes',
        subcategoria: 'Carnes Bovinas',
        culinary_form_class: 'solid_cut_sliced',
        allowed_measure_families: ['mass'],
        search_aliases: ['file mignon', 'file mignon bovino'],
        negative_keywords: ['jerked', 'charque', 'carne seca', 'picanha', 'contrafile', 'moida', 'moido'],
        mapped_store_categories: { mambo: ['Açougue / Bovinos'] },
      },
      {
        id: 'carnes_bovinas__picanha',
        product_type_key: 'carnes_bovinas__picanha',
        produto_generico: 'Picanha',
        categoria_macro: 'Carnes',
        subcategoria: 'Carnes Bovinas',
        culinary_form_class: 'solid_cut_sliced',
        allowed_measure_families: ['mass'],
        search_aliases: ['picanha', 'picanha bovina'],
      },
      {
        id: 'carnes_bovinas__carne_moida',
        product_type_key: 'carnes_bovinas__carne_moida',
        produto_generico: 'Carne Moída',
        categoria_macro: 'Carnes',
        subcategoria: 'Carnes Bovinas',
        culinary_form_class: 'solid_cut_sliced',
        allowed_measure_families: ['mass'],
        search_aliases: ['carne moida', 'patinho moido', 'acem moido'],
      },
      {
        id: 'frutas_citricas__limao_taiti',
        product_type_key: 'frutas_citricas__limao_taiti',
        produto_generico: 'Limão Taiti',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas Cítricas',
        culinary_form_class: 'fresh_in_natura',
        allowed_measure_families: ['mass', 'unit'],
        search_aliases: ['limao taiti', 'limao tahiti'],
        negative_keywords: ['caviar', 'sal', 'tempero', 'ervas', 'torta', 'tortinha', 'pastilha', 'bala'],
      },
      {
        id: 'legumes__batata',
        product_type_key: 'legumes__batata',
        produto_generico: 'Batata',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Legumes',
        culinary_form_class: 'fresh_in_natura',
        allowed_measure_families: ['mass', 'unit'],
        search_aliases: ['batata inglesa', 'batata monalisa', 'batata'],
        negative_keywords: ['chips', 'congelada', 'crinkle', 'rustica', 'palito', 'palha'],
      },
      {
        id: 'biscoitos_e_snacks__batata_chips',
        product_type_key: 'biscoitos_e_snacks__batata_chips',
        produto_generico: 'Batata Chips',
        categoria_macro: 'Mercearia',
        subcategoria: 'Biscoitos e Snacks',
        culinary_form_class: 'dry_powder_granule',
        allowed_measure_families: ['mass'],
        search_aliases: ['batata chips', 'chips de batata'],
      },
      {
        id: 'conservas_de_pescados__atum',
        product_type_key: 'conservas_de_pescados__atum',
        produto_generico: 'Atum em Conserva',
        categoria_macro: 'Mercearia',
        subcategoria: 'Conservas de Pescados',
        culinary_form_class: 'solid_cut_sliced',
        allowed_measure_families: ['mass'],
        search_aliases: ['atum solido', 'atum ralado', 'atum em oleo', 'atum'],
        negative_keywords: ['sardinha', 'fresco', 'fresca', 'posta', 'sashimi'],
      },
      {
        id: 'conservas_de_pescados__sardinha',
        product_type_key: 'conservas_de_pescados__sardinha',
        produto_generico: 'Sardinha em Conserva',
        categoria_macro: 'Mercearia',
        subcategoria: 'Conservas de Pescados',
        culinary_form_class: 'solid_cut_sliced',
        allowed_measure_families: ['mass'],
        search_aliases: ['sardinha em oleo', 'sardinha em lata', 'sardinha'],
      },
      {
        id: 'higiene_bucal__creme_dental',
        product_type_key: 'higiene_bucal__creme_dental',
        produto_generico: 'Creme Dental',
        categoria_macro: 'Higiene e Beleza',
        subcategoria: 'Higiene Bucal',
        culinary_form_class: 'non_food',
        allowed_measure_families: ['mass', 'unit'],
        search_aliases: ['creme dental', 'pasta de dente', 'gel dental'],
        negative_keywords: ['enxaguante', 'antisseptico', 'enxaguatorio', 'fio dental', 'escova'],
        mapped_store_categories: { paodeacucar: ['Higiene > Higiene Bucal'] },
      },
      {
        id: 'higiene_bucal__enxaguante_bucal',
        product_type_key: 'higiene_bucal__enxaguante_bucal',
        produto_generico: 'Enxaguante Bucal',
        categoria_macro: 'Higiene e Beleza',
        subcategoria: 'Higiene Bucal',
        culinary_form_class: 'non_food',
        allowed_measure_families: ['volume', 'unit'],
        search_aliases: ['enxaguante bucal', 'antisseptico bucal'],
      },
      {
        id: 'lava_loucas__detergente_para_maquina_de_lavar_loucas',
        product_type_key: 'lava_loucas__detergente_para_maquina_de_lavar_loucas',
        produto_generico: 'Detergente para Máquina de Lavar Louças',
        categoria_macro: 'Limpeza',
        subcategoria: 'Lava Louças',
        culinary_form_class: 'non_food',
        allowed_measure_families: ['mass', 'unit'],
        search_aliases: ['detergente para maquina de lavar loucas', 'tablete lava loucas'],
        negative_keywords: ['sabao em barra', 'barra', 'limpa forno', 'polidor', 'metais'],
        mapped_store_categories: { mambo: ['Limpeza / Cozinha'] },
      },
      {
        id: 'frios_embutidos_e_pates__homus',
        product_type_key: 'frios_embutidos_e_pates__homus',
        produto_generico: 'Homus',
        categoria_macro: 'Frios e Laticínios',
        subcategoria: 'Frios, Embutidos e Patês',
        culinary_form_class: 'paste_creamy',
        allowed_measure_families: ['mass'],
        search_aliases: ['homus', 'hummus', 'pasta de grao de bico'],
        negative_keywords: ['babaganoush', 'babaganuche', 'alho', 'sardela', 'atum'],
        mapped_store_categories: { naturaldaterra: ['Frios > Pastas e Patês'] },
      },
      {
        id: 'molhos_e_temperos__molho_pesto',
        product_type_key: 'molhos_e_temperos__molho_pesto',
        produto_generico: 'Molho Pesto',
        categoria_macro: 'Mercearia',
        subcategoria: 'Molhos e Temperos',
        culinary_form_class: 'paste_creamy',
        allowed_measure_families: ['mass', 'volume'],
        search_aliases: ['molho pesto', 'pesto genoves'],
        negative_keywords: ['ingles', 'chimichurri', 'branco', 'alfredo', 'barbecue', 'shoyu'],
        mapped_store_categories: { mambo: ['Mercearia > Molhos'] },
      },
      {
        id: 'cervejas__cerveja_lager_puro_malte',
        product_type_key: 'cervejas__cerveja_lager_puro_malte',
        produto_generico: 'Cerveja Lager / Puro Malte',
        categoria_macro: 'Bebidas',
        subcategoria: 'Cervejas',
        culinary_form_class: 'liquid_rtd',
        allowed_measure_families: ['volume'],
        search_aliases: ['cerveja lager', 'cerveja puro malte'],
        negative_keywords: ['sem alcool', 'low carb', 'sem gluten'],
      },
      {
        id: 'cervejas__cerveja_leve_low_carb_sem_gluten',
        product_type_key: 'cervejas__cerveja_leve_low_carb_sem_gluten',
        produto_generico: 'Cerveja Leve / Low Carb / Sem Glúten',
        categoria_macro: 'Bebidas',
        subcategoria: 'Cervejas',
        culinary_form_class: 'liquid_rtd',
        allowed_measure_families: ['volume'],
        search_aliases: ['cerveja sem gluten', 'cerveja low carb', 'cerveja ultra', 'cerveja leve'],
      },
      {
        id: 'vinhos_e_espumantes__vinho_branco_rose',
        product_type_key: 'vinhos_e_espumantes__vinho_branco_rose',
        produto_generico: 'Vinho Branco',
        categoria_macro: 'Bebidas',
        subcategoria: 'Vinhos e Espumantes',
        culinary_form_class: 'liquid_rtd',
        allowed_measure_families: ['volume'],
        search_aliases: ['vinho branco', 'chardonnay', 'sauvignon blanc'],
      },
      {
        id: 'vinhos_e_espumantes__espumante',
        product_type_key: 'vinhos_e_espumantes__espumante',
        produto_generico: 'Espumante',
        categoria_macro: 'Bebidas',
        subcategoria: 'Vinhos e Espumantes',
        culinary_form_class: 'liquid_rtd',
        allowed_measure_families: ['volume'],
        search_aliases: ['espumante', 'prosecco', 'champagne'],
      },
      {
        id: 'chas_prontos__cha_mate',
        product_type_key: 'chas_prontos__cha_mate',
        produto_generico: 'Chá Mate Pronto',
        categoria_macro: 'Bebidas',
        subcategoria: 'Chás Prontos',
        culinary_form_class: 'liquid_rtd',
        allowed_measure_families: ['volume'],
        search_aliases: ['cha mate', 'cha mate limao', 'cha mate pronto'],
        negative_keywords: ['sache', 'saquinho', 'erva mate'],
      },
      {
        id: 'cafes_e_chas__cafe_em_po',
        product_type_key: 'cafes_e_chas__cafe_em_po',
        produto_generico: 'Café em Pó',
        categoria_macro: 'Mercearia',
        subcategoria: 'Cafés e Chás',
        culinary_form_class: 'dry_powder_granule',
        allowed_measure_families: ['mass'],
        search_aliases: ['cafe torrado e moido', 'cafe tradicional', 'cafe em po'],
        negative_keywords: ['capsula', 'soluvel', 'em graos'],
      },
      {
        id: 'matinais__aveia',
        product_type_key: 'matinais__aveia',
        produto_generico: 'Aveia',
        categoria_macro: 'Mercearia',
        subcategoria: 'Matinais',
        culinary_form_class: 'dry_powder_granule',
        allowed_measure_families: ['mass'],
        search_aliases: ['aveia em flocos', 'farinha de aveia', 'aveia'],
      },
      {
        id: 'manteigas_e_margarinas__manteiga',
        product_type_key: 'manteigas_e_margarinas__manteiga',
        produto_generico: 'Manteiga',
        categoria_macro: 'Frios e Laticínios',
        subcategoria: 'Manteigas e Margarinas',
        culinary_form_class: 'paste_creamy',
        allowed_measure_families: ['mass'],
        search_aliases: ['manteiga com sal', 'manteiga sem sal', 'manteiga'],
      },
      {
        id: 'biscoitos_e_snacks__cookie',
        product_type_key: 'biscoitos_e_snacks__cookie',
        produto_generico: 'Cookie',
        categoria_macro: 'Mercearia',
        subcategoria: 'Biscoitos e Snacks',
        culinary_form_class: 'dry_powder_granule',
        allowed_measure_families: ['mass'],
        search_aliases: ['cookie', 'cookies'],
      },
      {
        id: 'refrigerantes__refrigerante',
        product_type_key: 'refrigerantes__refrigerante',
        produto_generico: 'Refrigerante',
        categoria_macro: 'Bebidas',
        subcategoria: 'Refrigerantes',
        culinary_form_class: 'liquid_rtd',
        allowed_measure_families: ['volume'],
        search_aliases: ['refrigerante', 'refrigerante cola'],
      },
      {
        id: 'bebidas_funcionais__isotonico',
        product_type_key: 'bebidas_funcionais__isotonico',
        produto_generico: 'Isotônico',
        categoria_macro: 'Bebidas',
        subcategoria: 'Bebidas Funcionais',
        culinary_form_class: 'liquid_rtd',
        allowed_measure_families: ['volume'],
        search_aliases: ['isotonico', 'bebida isotonica'],
      },
      {
        id: 'congelados__hamburguer',
        product_type_key: 'congelados__hamburguer',
        produto_generico: 'Hambúrguer',
        categoria_macro: 'Congelados',
        subcategoria: 'Congelados',
        culinary_form_class: 'solid_cut_sliced',
        allowed_measure_families: ['mass'],
        search_aliases: ['hamburguer', 'hamburguer bovino'],
      },
      // Nó auxiliar não-cotável (Ajuste #2): NUNCA deve concorrer na Camada 3
      {
        id: 'utilidades_domesticas__bazar_nao_recorrente',
        product_type_key: 'utilidades_domesticas__bazar_nao_recorrente',
        active: true,
        quotable: false,
        produto_generico: 'Bazar / Utilidades Duráveis',
        categoria_macro: 'Casa e utilidades',
        subcategoria: 'Utilidades Domésticas',
        culinary_form_class: 'non_food',
        allowed_measure_families: ['unit'],
        search_aliases: ['jarra de vidro', 'copo de vidro', 'louca'],
      },
    ],
    catalogDocs: [
      // Catálogo global com mapeamento automático obsoleto (sem manual_override) para Heineken Sem Glúten
      {
        id: '7891991295001',
        data: {
          ean: '7891991295001',
          product_type_key: 'cervejas__cerveja_lager_puro_malte',
          manual_override: false,
        },
      },
    ],
    storeSkuDocs: {
      // Contaminação 1: Bovinos -> Jerked Beef não pode cair em file_mignon; Picanha vai para picanha
      'mambo__jerked': {
        network: 'mambo',
        store_sku_id: 'jerked',
        store_product_name: 'Jerked Beef Dianteiro 500g',
        measurement_unit: 'g',
        unit_multiplier: 500,
        store_category_path: 'Açougue / Bovinos',
      },
      'mambo__picanha_bovinos': {
        network: 'mambo',
        store_sku_id: 'picanha_bovinos',
        store_product_name: 'Picanha Bovina Resfriada 1kg',
        measurement_unit: 'kg',
        unit_multiplier: 1,
        store_category_path: 'Açougue / Bovinos',
      },
      // Contaminação 2: Limão Taiti
      'mambo__sal_limao': {
        network: 'mambo',
        store_sku_id: 'sal_limao',
        store_product_name: 'Sal Marinho com Limão Taiti e Ervas 120g',
        measurement_unit: 'g',
        unit_multiplier: 120,
      },
      'mambo__caviar_limao': {
        network: 'mambo',
        store_sku_id: 'caviar_limao',
        store_product_name: 'Caviar de Limão Taiti Gourmet 50g',
        measurement_unit: 'g',
        unit_multiplier: 50,
      },
      // Contaminação 3: Batata
      'mambo__batata_chips': {
        network: 'mambo',
        store_sku_id: 'batata_chips',
        store_product_name: 'Batata Chips Ondulada Tradicional 120g',
        measurement_unit: 'g',
        unit_multiplier: 120,
      },
      // Contaminação 4: Atum vs Sardinha & Atum Fresco
      'mambo__sardinha': {
        network: 'mambo',
        store_sku_id: 'sardinha',
        store_product_name: 'Sardinha em Óleo Lata 125g',
        measurement_unit: 'g',
        unit_multiplier: 125,
      },
      'mambo__atum_fresco': {
        network: 'mambo',
        store_sku_id: 'atum_fresco',
        store_product_name: 'Atum Fresco em Posta Resfriado 500g',
        measurement_unit: 'g',
        unit_multiplier: 500,
      },
      // Contaminação 5: Higiene Bucal ampla -> Enxaguante não cai em creme_dental
      'paodeacucar__enxaguante': {
        network: 'paodeacucar',
        store_sku_id: 'enxaguante',
        store_product_name: 'Enxaguante Bucal Antisséptico Menta 500ml',
        measurement_unit: 'ml',
        unit_multiplier: 500,
        store_category_path: 'Higiene > Higiene Bucal',
      },
      // Contaminação 6: Limpeza Cozinha -> Limpa Forno não cai em detergente_para_maquina
      'mambo__limpa_forno': {
        network: 'mambo',
        store_sku_id: 'limpa_forno',
        store_product_name: 'Limpa Forno e Fogão Desengordurante 300ml',
        measurement_unit: 'ml',
        unit_multiplier: 300,
        store_category_path: 'Limpeza / Cozinha',
      },
      // Contaminação 7: Pastas e Patês -> Babaganoush não cai em homus
      'naturaldaterra__babaganoush': {
        network: 'naturaldaterra',
        store_sku_id: 'babaganoush',
        store_product_name: 'Babaganoush Pasta de Berinjela 200g',
        measurement_unit: 'g',
        unit_multiplier: 200,
        store_category_path: 'Frios > Pastas e Patês',
      },
      // Contaminação 8: Molhos -> Molho Inglês não cai em molho_pesto
      'mambo__molho_ingles': {
        network: 'mambo',
        store_sku_id: 'molho_ingles',
        store_product_name: 'Molho Inglês Tradicional 150ml',
        measurement_unit: 'ml',
        unit_multiplier: 150,
        store_category_path: 'Mercearia > Molhos',
      },
      // Heineken Sem Glúten no Mambo (GTIN com lager automático obsoleto no catálogo -> Camada 3 vence!)
      'mambo__cerveja_sem_gluten': {
        network: 'mambo',
        store_sku_id: 'cerveja_sem_gluten',
        gtin: '7891991295001',
        store_product_name: 'Cerveja Puro Malte Sem Glúten Long Neck 330ml',
        measurement_unit: 'ml',
        unit_multiplier: 330,
      },
      // St. Marche: peso logístico Shopify (`kg`) em bebidas líquidas + sem corredor
      'stmarche__vinho_branco_demi_sec': {
        network: 'stmarche',
        store_sku_id: 'vinho_branco_demi_sec',
        store_product_name: 'Vinho Branco Demi Sec 750ml',
        measurement_unit: 'kg',
        unit_multiplier: 1.25,
        store_category_path: null,
      },
      'stmarche__cha_mate': {
        network: 'stmarche',
        store_sku_id: 'cha_mate',
        store_product_name: 'Chá Mate Limão Garrafa 1,5L',
        measurement_unit: 'kg',
        unit_multiplier: 1.6,
        store_category_path: null,
      },
      'stmarche__cafe_torrado': {
        network: 'stmarche',
        store_sku_id: 'cafe_torrado',
        store_product_name: 'Café Torrado e Moído Tradicional 500g',
        measurement_unit: 'g',
        unit_multiplier: 500,
        store_category_path: null,
      },
      'stmarche__patinho_moido': {
        network: 'stmarche',
        store_sku_id: 'patinho_moido',
        store_product_name: 'Patinho Moído Resfriado 500g',
        measurement_unit: 'g',
        unit_multiplier: 500,
        store_category_path: null,
      },
      'stmarche__aveia': {
        network: 'stmarche',
        store_sku_id: 'aveia',
        store_product_name: 'Aveia em Flocos Finos 200g',
        measurement_unit: 'g',
        unit_multiplier: 200,
        store_category_path: null,
      },
      'stmarche__manteiga': {
        network: 'stmarche',
        store_sku_id: 'manteiga',
        store_product_name: 'Manteiga Extra com Sal 200g',
        measurement_unit: 'g',
        unit_multiplier: 200,
        store_category_path: null,
      },
      'stmarche__atum_solido': {
        network: 'stmarche',
        store_sku_id: 'atum_solido',
        store_product_name: 'Atum Sólido ao Natural Lata 170g',
        measurement_unit: 'g',
        unit_multiplier: 170,
        store_category_path: null,
      },
      'stmarche__cookie': {
        network: 'stmarche',
        store_sku_id: 'cookie',
        store_product_name: 'Cookie Gotas de Chocolate 150g',
        measurement_unit: 'g',
        unit_multiplier: 150,
        store_category_path: null,
      },
      'stmarche__refrigerante': {
        network: 'stmarche',
        store_sku_id: 'refrigerante',
        store_product_name: 'Refrigerante Cola Garrafa 2L',
        measurement_unit: 'kg',
        unit_multiplier: 2.1,
        store_category_path: null,
      },
      'stmarche__isotonico': {
        network: 'stmarche',
        store_sku_id: 'isotonico',
        store_product_name: 'Isotônico Sabor Limão 500ml',
        measurement_unit: 'kg',
        unit_multiplier: 0.55,
        store_category_path: null,
      },
      'stmarche__hamburguer': {
        network: 'stmarche',
        store_sku_id: 'hamburguer',
        store_product_name: 'Hambúrguer Bovino Congelado 360g',
        measurement_unit: 'g',
        unit_multiplier: 360,
        store_category_path: null,
      },
      // Isolamento quotable=false: Jarra de vidro NÃO pode ser mapeada para bazar na Camada 3
      'stmarche__jarra_vidro': {
        network: 'stmarche',
        store_sku_id: 'jarra_vidro',
        store_product_name: 'Jarra de Vidro Transparente 1L',
        measurement_unit: 'un',
        unit_multiplier: 1,
        store_category_path: null,
      },
    },
  });

  const res = await runStoreSkuTaxonomyBackfill({ dryRun: false, reverifyExisting: true }, { store });
  assert.equal(res.dryRun, false);

  // 8 contaminações bloqueadas / realocadas corretamente
  assert.equal(store.storeSkuDocs.get('mambo__jerked')?.mapped_product_type_key ?? null, null);
  assert.equal(store.storeSkuDocs.get('mambo__picanha_bovinos')?.mapped_product_type_key, 'carnes_bovinas__picanha');
  assert.equal(store.storeSkuDocs.get('mambo__sal_limao')?.mapped_product_type_key ?? null, null);
  assert.equal(store.storeSkuDocs.get('mambo__caviar_limao')?.mapped_product_type_key ?? null, null);
  assert.equal(store.storeSkuDocs.get('mambo__batata_chips')?.mapped_product_type_key, 'biscoitos_e_snacks__batata_chips');
  assert.equal(store.storeSkuDocs.get('mambo__sardinha')?.mapped_product_type_key, 'conservas_de_pescados__sardinha');
  assert.equal(store.storeSkuDocs.get('mambo__atum_fresco')?.mapped_product_type_key ?? null, null);
  assert.equal(store.storeSkuDocs.get('paodeacucar__enxaguante')?.mapped_product_type_key, 'higiene_bucal__enxaguante_bucal');
  assert.equal(store.storeSkuDocs.get('mambo__limpa_forno')?.mapped_product_type_key ?? null, null);
  assert.equal(store.storeSkuDocs.get('naturaldaterra__babaganoush')?.mapped_product_type_key ?? null, null);
  assert.equal(store.storeSkuDocs.get('mambo__molho_ingles')?.mapped_product_type_key ?? null, null);

  // Cerveja Sem Glúten vence Camada 1 automática obsoleta
  assert.equal(
    store.storeSkuDocs.get('mambo__cerveja_sem_gluten')?.mapped_product_type_key,
    'cervejas__cerveja_leve_low_carb_sem_gluten',
  );

  // St. Marche sem corredor + peso logístico Shopify ignorado
  assert.equal(
    store.storeSkuDocs.get('stmarche__vinho_branco_demi_sec')?.mapped_product_type_key,
    'vinhos_e_espumantes__vinho_branco_rose',
  );
  assert.equal(store.storeSkuDocs.get('stmarche__cha_mate')?.mapped_product_type_key, 'chas_prontos__cha_mate');
  assert.equal(store.storeSkuDocs.get('stmarche__cafe_torrado')?.mapped_product_type_key, 'cafes_e_chas__cafe_em_po');
  assert.equal(store.storeSkuDocs.get('stmarche__patinho_moido')?.mapped_product_type_key, 'carnes_bovinas__carne_moida');
  assert.equal(store.storeSkuDocs.get('stmarche__aveia')?.mapped_product_type_key, 'matinais__aveia');
  assert.equal(store.storeSkuDocs.get('stmarche__manteiga')?.mapped_product_type_key, 'manteigas_e_margarinas__manteiga');
  assert.equal(store.storeSkuDocs.get('stmarche__atum_solido')?.mapped_product_type_key, 'conservas_de_pescados__atum');
  assert.equal(store.storeSkuDocs.get('stmarche__cookie')?.mapped_product_type_key, 'biscoitos_e_snacks__cookie');
  assert.equal(store.storeSkuDocs.get('stmarche__refrigerante')?.mapped_product_type_key, 'refrigerantes__refrigerante');
  assert.equal(store.storeSkuDocs.get('stmarche__isotonico')?.mapped_product_type_key, 'bebidas_funcionais__isotonico');
  assert.equal(store.storeSkuDocs.get('stmarche__hamburguer')?.mapped_product_type_key, 'congelados__hamburguer');

  // Isolamento quotable=false: nó de bazar nunca entra na Camada 3
  assert.equal(store.storeSkuDocs.get('stmarche__jarra_vidro')?.mapped_product_type_key ?? null, null);
});

test('Raio-X 23/12/2026 — blindagem estrutural global da Camada 3 (cabeça sintática, espécie proteica, termo composto, pet e Camada 2)', () => {
  const baseDocs = buildPhase1TaxonomyDocs();
  const extraDocs: BackfillTaxonomySeedDoc[] = [
    {
      id: 'paes_e_padaria__torrada',
      product_type_key: 'paes_e_padaria__torrada',
      active: true,
      produto_generico: 'Torrada',
      product_type_label: 'Torrada',
      categoria_macro: 'Padaria',
      subcategoria: 'Pães e Torradas',
      culinary_form_class: 'dry_powder_granule',
      allowed_measure_families: ['mass'],
      search_aliases: ['torrada tradicional', 'torrada integral', 'torrada leve'],
    },
    {
      id: 'frios_embutidos__peito_de_peru',
      product_type_key: 'frios_embutidos__peito_de_peru',
      active: true,
      produto_generico: 'Peito de Peru',
      product_type_label: 'Peito de Peru',
      categoria_macro: 'Frios e Laticínios',
      subcategoria: 'Frios e Embutidos',
      culinary_form_class: 'solid_cut_sliced',
      allowed_measure_families: ['mass'],
      search_aliases: ['peito de peru defumado', 'peito de peru fatiado'],
    },
    {
      id: 'biscoitos_e_snacks__cookie',
      product_type_key: 'biscoitos_e_snacks__cookie',
      active: true,
      produto_generico: 'Cookie',
      product_type_label: 'Cookie',
      categoria_macro: 'Mercearia',
      subcategoria: 'Biscoitos e Snacks',
      culinary_form_class: 'dry_powder_granule',
      allowed_measure_families: ['mass'],
      search_aliases: ['cookie', 'cookies', 'biscoito cookie'],
    },
    {
      id: 'biscoitos_e_snacks__amendoim_e_castanhas',
      product_type_key: 'biscoitos_e_snacks__amendoim_e_castanhas',
      active: true,
      produto_generico: 'Amendoim e Castanhas',
      product_type_label: 'Amendoim e Castanhas',
      categoria_macro: 'Mercearia',
      subcategoria: 'Biscoitos e Snacks',
      culinary_form_class: 'dry_powder_granule',
      allowed_measure_families: ['mass'],
      search_aliases: ['castanha de caju', 'castanha do para', 'amendoim torrado', 'amendoa', 'avela'],
      mapped_store_categories: {
        stmarche: ['Creme de Avelã, Amendoim e Outros'],
      },
    },
    {
      id: 'legumes__alho_poro',
      product_type_key: 'legumes__alho_poro',
      active: true,
      produto_generico: 'Alho Poró',
      product_type_label: 'Alho Poró',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['alho poro', 'alho-poro', 'alho poro organico'],
    },
    {
      id: 'legumes__batata_doce',
      product_type_key: 'legumes__batata_doce',
      active: true,
      produto_generico: 'Batata Doce',
      product_type_label: 'Batata Doce',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['batata doce', 'batata doce rosada', 'batata doce branca'],
    },
    {
      id: 'carnes_suinas__lombo_suino',
      product_type_key: 'carnes_suinas__lombo_suino',
      active: true,
      produto_generico: 'Lombo Suíno',
      product_type_label: 'Lombo Suíno',
      categoria_macro: 'Açougue',
      subcategoria: 'Carnes Suínas',
      culinary_form_class: 'solid_cut_sliced',
      allowed_measure_families: ['mass'],
      search_aliases: ['lombo suino', 'pernil suino', 'picanha suina', 'bisteca suina'],
    },
    {
      id: 'aves__peito_de_frango',
      product_type_key: 'aves__peito_de_frango',
      active: true,
      produto_generico: 'Peito de Frango',
      product_type_label: 'Peito de Frango',
      categoria_macro: 'Açougue',
      subcategoria: 'Aves',
      culinary_form_class: 'solid_cut_sliced',
      allowed_measure_families: ['mass'],
      search_aliases: ['peito de frango', 'file de peito de frango'],
    },
    {
      id: 'peixes_e_frutos_do_mar__salmao',
      product_type_key: 'peixes_e_frutos_do_mar__salmao',
      active: true,
      produto_generico: 'Salmão',
      product_type_label: 'Salmão',
      categoria_macro: 'Peixaria',
      subcategoria: 'Peixes e Frutos do Mar',
      culinary_form_class: 'solid_cut_sliced',
      allowed_measure_families: ['mass'],
      search_aliases: ['file de salmao', 'salmao fresco', 'posta de salmao'],
    },
    {
      id: 'alimentos_pet__racao_caes',
      product_type_key: 'alimentos_pet__racao_caes',
      active: true,
      produto_generico: 'Ração para Cães',
      product_type_label: 'Ração para Cães',
      categoria_macro: 'Pet',
      subcategoria: 'Alimentos Pet',
      culinary_form_class: 'non_food',
      allowed_measure_families: ['mass'],
      search_aliases: ['racao caes', 'racao para caes', 'racao seca caes', 'racao adulto caes'],
    },
    {
      id: 'alimentos_pet__racao_gatos',
      product_type_key: 'alimentos_pet__racao_gatos',
      active: true,
      produto_generico: 'Ração para Gatos',
      product_type_label: 'Ração para Gatos',
      categoria_macro: 'Pet',
      subcategoria: 'Alimentos Pet',
      culinary_form_class: 'non_food',
      allowed_measure_families: ['mass'],
      search_aliases: ['racao gatos', 'racao para gatos', 'racao seca gatos'],
    },
    {
      id: 'geleias_e_doces_pastosos__geleia',
      product_type_key: 'geleias_e_doces_pastosos__geleia',
      active: true,
      produto_generico: 'Geleia',
      product_type_label: 'Geleia',
      categoria_macro: 'Mercearia',
      subcategoria: 'Geleias e Doces Pastosos',
      culinary_form_class: 'paste_creamy',
      allowed_measure_families: ['mass'],
      search_aliases: ['geleia de frutas', 'geleia de morango', 'geleia'],
      mapped_store_categories: {
        mambo: ['Confeitaria e Sobremesa > Doces e Compotas'],
      },
    },
  ];

  const byKey = new Map<string, BackfillTaxonomySeedDoc>();
  for (const d of baseDocs) byKey.set(d.product_type_key, d);
  for (const d of extraDocs) byKey.set(d.product_type_key, d);
  const allDocs = Array.from(byKey.values());
  const classifier = buildPhase1Classifier(allDocs);

  // 1) Cabeça sintática sem preposição: "Torrada Peito de Peru" -> torrada (NUNCA peito_de_peru)
  const torradaPeitoPeru = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Torrada Peito de Peru 142g',
    measurementUnit: 'g',
    unitMultiplier: 142,
    storeCategoryPaths: ['Padaria > Torradas'],
    classifier,
  });
  assert.equal(torradaPeitoPeru?.mapped_product_type_key, 'paes_e_padaria__torrada');

  // Não-regressão: "Peito de Peru Defumado" continua indo para peito_de_peru
  const peitoPeruReal = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Peito de Peru Defumado Fatiado 200g',
    measurementUnit: 'g',
    unitMultiplier: 200,
    storeCategoryPaths: ['Frios e Embutidos'],
    classifier,
  });
  assert.equal(peitoPeruReal?.mapped_product_type_key, 'frios_embutidos__peito_de_peru');

  // 2) Cabeça sintática sem preposição: "Cappuccino Cookies Cream" -> NUNCA cookie
  const cappuccinoCookies = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'stmarche',
    storeProductName: 'Cappuccino Cookies Cream 200g',
    measurementUnit: 'g',
    unitMultiplier: 200,
    storeCategoryPaths: ['Mercearia > Cafés'],
    classifier,
  });
  assert.notEqual(cappuccinoCookies?.mapped_product_type_key, 'biscoitos_e_snacks__cookie');

  // 3) Preposição de finalidade "para": "Tomate para Molho" -> tomate (NUNCA molho_de_tomate)
  const tomateParaMolho = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'naturaldaterra',
    storeProductName: 'Tomate para Molho Selecionado 1kg',
    measurementUnit: 'kg',
    unitMultiplier: 1,
    storeCategoryPaths: ['Hortifruti > Legumes'],
    classifier,
  });
  assert.equal(tomateParaMolho?.mapped_product_type_key, 'legumes__tomate');

  // Não-regressão: "Molho de Tomate" continua indo para molho_de_tomate
  const molhoDeTomate = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Molho de Tomate Tradicional 340g',
    measurementUnit: 'g',
    unitMultiplier: 340,
    storeCategoryPaths: ['Mercearia > Molhos'],
    classifier,
  });
  assert.equal(molhoDeTomate?.mapped_product_type_key, 'molhos_e_temperos__molho_de_tomate');

  // 4) Cabeça "Creme": "Creme Castanha de Caju" -> NUNCA amendoim_e_castanhas
  const cremeCastanha = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'stmarche',
    storeProductName: 'Creme Castanha de Caju Integral 200g',
    measurementUnit: 'g',
    unitMultiplier: 200,
    storeCategoryPaths: ['Mercearia > Cremes'],
    classifier,
  });
  assert.notEqual(cremeCastanha?.mapped_product_type_key, 'biscoitos_e_snacks__amendoim_e_castanhas');

  // 5) Isolamento de espécie proteica: suíno, ave e pescado NUNCA entram em carnes_bovinas__*
  const picanhaSuina = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Picanha Suína Temperada Resfriada 1kg',
    measurementUnit: 'kg',
    unitMultiplier: 1,
    storeCategoryPaths: ['Açougue > Carnes'],
    classifier,
  });
  assert.equal(picanhaSuina?.mapped_product_type_key?.startsWith('carnes_bovinas__') ?? false, false);
  assert.equal(picanhaSuina?.mapped_product_type_key, 'carnes_suinas__lombo_suino');

  const fileMignonSuino = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'paodeacucar',
    storeProductName: 'Filé Mignon Suíno Resfriado 800g',
    measurementUnit: 'g',
    unitMultiplier: 800,
    storeCategoryPaths: ['Açougue > Suínos'],
    classifier,
  });
  assert.equal(fileMignonSuino?.mapped_product_type_key?.startsWith('carnes_bovinas__') ?? false, false);

  const peitoFrango = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Filé de Peito de Frango Resfriado 1kg',
    measurementUnit: 'kg',
    unitMultiplier: 1,
    storeCategoryPaths: ['Açougue > Aves'],
    classifier,
  });
  assert.equal(peitoFrango?.mapped_product_type_key, 'aves__peito_de_frango');

  const fileSalmao = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'stmarche',
    storeProductName: 'Filé de Salmão Fresco 500g',
    measurementUnit: 'g',
    unitMultiplier: 500,
    storeCategoryPaths: ['Peixaria > Peixes'],
    classifier,
  });
  assert.equal(fileSalmao?.mapped_product_type_key, 'peixes_e_frutos_do_mar__salmao');

  // Vice-versa: Picanha Bovina NUNCA entra em suíno/aves
  const picanhaBovina = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Picanha Bovina Maturada 1,2kg',
    measurementUnit: 'kg',
    unitMultiplier: 1.2,
    storeCategoryPaths: ['Açougue > Bovinos'],
    classifier,
  });
  assert.equal(picanhaBovina?.mapped_product_type_key, 'carnes_bovinas__picanha');

  // 6) Precedência dinâmica de termo composto específico: "Alho Poró" -> alho_poro (NUNCA alho)
  const alhoPoro = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'naturaldaterra',
    storeProductName: 'Alho Poró Orgânico 200g',
    measurementUnit: 'g',
    unitMultiplier: 200,
    storeCategoryPaths: ['Hortifruti > Legumes'],
    classifier,
  });
  assert.equal(alhoPoro?.mapped_product_type_key, 'legumes__alho_poro');

  const batataDoce = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'naturaldaterra',
    storeProductName: 'Batata Doce Rosada 1kg',
    measurementUnit: 'kg',
    unitMultiplier: 1,
    storeCategoryPaths: ['Hortifruti > Legumes'],
    classifier,
  });
  assert.equal(batataDoce?.mapped_product_type_key, 'legumes__batata_doce');

  // 7) Separação físico-comercial Pet: úmida/sachê/petisco NUNCA entra em ração seca
  const racaoUmidaSacheCaes = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Ração Úmida Sachê para Cães Adultos Carne ao Molho 85g',
    measurementUnit: 'g',
    unitMultiplier: 85,
    storeCategoryPaths: ['Petshop > Cães > Ração Úmida para Cães'],
    classifier,
  });
  assert.equal(racaoUmidaSacheCaes?.mapped_product_type_key, 'alimentos_pet__petisco_sache_caes');

  const petiscoBifinhoCaes = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'paodeacucar',
    storeProductName: 'Petisco Bifinho para Cães Sabor Carne 65g',
    measurementUnit: 'g',
    unitMultiplier: 65,
    storeCategoryPaths: ['Petshop > Cães > Petiscos'],
    classifier,
  });
  assert.equal(petiscoBifinhoCaes?.mapped_product_type_key, 'alimentos_pet__petisco_sache_caes');

  const racaoUmidaGatos = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Ração Úmida Sachê para Gatos Castrados Frango 85g',
    measurementUnit: 'g',
    unitMultiplier: 85,
    storeCategoryPaths: ['Petshop > Gatos > Ração Úmida'],
    classifier,
  });
  assert.equal(racaoUmidaGatos?.mapped_product_type_key, 'alimentos_pet__petisco_sache_gatos');

  const racaoSecaCaes = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Ração Seca para Cães Adultos Carne 10,1kg',
    measurementUnit: 'kg',
    unitMultiplier: 10.1,
    storeCategoryPaths: ['Petshop > Cães > Ração Seca'],
    classifier,
  });
  assert.equal(racaoSecaCaes?.mapped_product_type_key, 'alimentos_pet__racao_caes');

  // 8) Camada 2 + cabeça sintática: Doce de Leite / Compota no corredor do Mambo e Creme de Avelã no St. Marche
  const resolver = createStoreSkuLayer1And2Resolver({
    taxonomyDocs: allDocs,
    catalogDocs: [],
    treeDocs: [],
  });
  const doceDeLeiteMambo = resolver.resolveAll3Layers({
    network: 'mambo',
    store_product_name: 'Doce de Leite Cremoso 400g',
    measurement_unit: 'g',
    unit_multiplier: 400,
    store_category_path: 'Confeitaria e Sobremesa > Doces e Compotas',
  });
  assert.notEqual(doceDeLeiteMambo?.mapped_product_type_key, 'geleias_e_doces_pastosos__geleia');

  const compotaFigoMambo = resolver.resolveAll3Layers({
    network: 'mambo',
    store_product_name: 'Compota de Figo em Calda 400g',
    measurement_unit: 'g',
    unit_multiplier: 400,
    store_category_path: 'Confeitaria e Sobremesa > Doces e Compotas',
  });
  assert.notEqual(compotaFigoMambo?.mapped_product_type_key, 'geleias_e_doces_pastosos__geleia');

  const cremeAvelaStMarche = resolver.resolveAll3Layers({
    network: 'stmarche',
    store_product_name: 'Creme de Avelã com Cacau 350g',
    measurement_unit: 'g',
    unit_multiplier: 350,
    store_category_path: 'Creme de Avelã, Amendoim e Outros',
  });
  assert.notEqual(cremeAvelaStMarche?.mapped_product_type_key, 'biscoitos_e_snacks__amendoim_e_castanhas');
});

test('Auditorias #1/#2 — Os 4 Guardrails Estruturais, Petit Suisse, Proteína Vegetal, Desempate de Nós Vazios e Isolamento do naturaldaterra', () => {
  const taxonomyDocs: BackfillTaxonomySeedDoc[] = [
    {
      id: 'iogurtes__petit_suisse',
      product_type_key: 'iogurtes__petit_suisse',
      produto_generico: 'Petit Suisse',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Iogurtes',
      culinary_form_class: 'paste_creamy',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['petit suisse', 'danoninho', 'chambinho', 'batavinho'],
      negative_keywords: ['sorvete', 'picole', 'biscoito'],
    },
    {
      id: 'frutas__morango',
      product_type_key: 'frutas__morango',
      produto_generico: 'Morango',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['morango', 'morango fresco'],
    },
    {
      id: 'frutas__banana_prata',
      product_type_key: 'frutas__banana_prata',
      produto_generico: 'Banana Prata',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['banana', 'banana prata'],
    },
    {
      id: 'frutas__pessego',
      product_type_key: 'frutas__pessego',
      produto_generico: 'Pêssego',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['pessego'],
    },
    {
      id: 'frutas__uva',
      product_type_key: 'frutas__uva',
      produto_generico: 'Uva',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['uva', 'uva thompson'],
    },
    {
      id: 'legumes__tomate',
      product_type_key: 'legumes__tomate',
      produto_generico: 'Tomate',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['tomate', 'tomate italiano', 'tomate cereja'],
    },
    {
      id: 'conservas_vegetais__tomate_pelado',
      product_type_key: 'conservas_vegetais__tomate_pelado',
      produto_generico: 'Tomate Pelado',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Conservas Vegetais',
      culinary_form_class: 'paste_creamy',
      allowed_measure_families: ['mass'],
      search_aliases: ['tomate pelado', 'tomate pelati', 'pelati', 'tomate em lata'],
    },
    {
      id: 'legumes__cebola',
      product_type_key: 'legumes__cebola',
      produto_generico: 'Cebola',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['cebola', 'cebola nacional'],
      negative_keywords: ['cebola roxa', 'roxa', 'caramelizada'],
    },
    {
      id: 'legumes__cebola_roxa',
      product_type_key: 'legumes__cebola_roxa',
      produto_generico: 'Cebola Roxa',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['cebola roxa', 'cebola roxa fresca'],
    },
    {
      id: 'legumes__pepino',
      product_type_key: 'legumes__pepino',
      produto_generico: 'Pepino',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['pepino', 'pepino japones'],
    },
    {
      id: 'legumes__berinjela',
      product_type_key: 'legumes__berinjela',
      produto_generico: 'Berinjela',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['berinjela'],
    },
    {
      id: 'legumes__alho',
      product_type_key: 'legumes__alho',
      produto_generico: 'Alho',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_in_natura',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['alho', 'alho roxo'],
    },
    {
      id: 'acucares_e_adocantes__acucar',
      product_type_key: 'acucares_e_adocantes__acucar',
      produto_generico: 'Açúcar',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Açúcares e Adoçantes',
      culinary_form_class: 'dry_powder_granule',
      allowed_measure_families: ['mass'],
      search_aliases: ['acucar', 'acucar comum'],
      negative_keywords: ['refinado', 'cristal', 'demerara', 'mascavo', 'sem acucar', 'zero acucar'],
    },
    {
      id: 'acucares_e_adocantes__acucar_refinado_cristal',
      product_type_key: 'acucares_e_adocantes__acucar_refinado_cristal',
      produto_generico: 'Açúcar Refinado / Cristal',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Açúcares e Adoçantes',
      culinary_form_class: 'dry_powder_granule',
      allowed_measure_families: ['mass'],
      search_aliases: ['acucar refinado', 'acucar cristal'],
    },
    {
      id: 'biscoitos_e_snacks__batata_chips',
      product_type_key: 'biscoitos_e_snacks__batata_chips',
      produto_generico: 'Batata Chips',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Biscoitos e Snacks',
      culinary_form_class: 'solid_cut_sliced',
      allowed_measure_families: ['mass'],
      search_aliases: ['batata chips', 'batata frita pacote'],
      negative_keywords: ['batata palha', 'palha'],
    },
    {
      id: 'biscoitos_e_snacks__batata_palha',
      product_type_key: 'biscoitos_e_snacks__batata_palha',
      produto_generico: 'Batata Palha',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Biscoitos e Snacks',
      culinary_form_class: 'solid_cut_sliced',
      allowed_measure_families: ['mass'],
      search_aliases: ['batata palha', 'batata palha fina'],
    },
    {
      id: 'plant_based__proteina_vegetal_congelada',
      product_type_key: 'plant_based__proteina_vegetal_congelada',
      produto_generico: 'Proteína Vegetal Congelada',
      categoria_macro: 'Congelados e pratos prontos',
      subcategoria: 'Plant Based',
      culinary_form_class: 'frozen_prepared',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['proteina vegetal', 'hamburguer vegetal', 'almondega vegetal', 'fazenda futuro'],
    },
    {
      id: 'frios_embutidos_e_pates__linguica',
      product_type_key: 'frios_embutidos_e_pates__linguica',
      produto_generico: 'Linguiça',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Frios, Embutidos e Patês',
      culinary_form_class: 'solid_cut_sliced',
      allowed_measure_families: ['mass'],
      search_aliases: ['linguica', 'linguica toscana', 'linguica calabresa'],
    },
    {
      id: 'congelados__empanado_de_frango',
      product_type_key: 'congelados__empanado_de_frango',
      produto_generico: 'Empanado de Frango',
      categoria_macro: 'Congelados e pratos prontos',
      subcategoria: 'Congelados',
      culinary_form_class: 'frozen_prepared',
      allowed_measure_families: ['mass'],
      search_aliases: ['empanado de frango', 'nuggets de frango'],
    },
    {
      id: 'alimentos_pet__petisco_sache_gatos',
      product_type_key: 'alimentos_pet__petisco_sache_gatos',
      produto_generico: 'Petisco / Sachê para Gatos',
      categoria_macro: 'Pet',
      subcategoria: 'Alimentos Pet',
      culinary_form_class: 'non_food',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['petisco para gatos', 'sache para gatos'],
    },
    {
      id: 'destilados_e_drinks__whisky',
      product_type_key: 'destilados_e_drinks__whisky',
      produto_generico: 'Whisky',
      categoria_macro: 'Bebidas',
      subcategoria: 'Destilados e Drinks',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['whisky', 'whiskey', 'scotch'],
    },
    {
      id: 'vinhos_e_espumantes__vinho_tinto',
      product_type_key: 'vinhos_e_espumantes__vinho_tinto',
      produto_generico: 'Vinho Tinto',
      categoria_macro: 'Bebidas',
      subcategoria: 'Vinhos e Espumantes',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['vinho tinto', 'cabernet sauvignon', 'malbec'],
    },
    {
      id: 'vinhos_e_espumantes__espumante',
      product_type_key: 'vinhos_e_espumantes__espumante',
      produto_generico: 'Espumante',
      categoria_macro: 'Bebidas',
      subcategoria: 'Vinhos e Espumantes',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['espumante', 'prosecco', 'champagne'],
    },
    {
      id: 'cervejas__cerveja_pilsen',
      product_type_key: 'cervejas__cerveja_pilsen',
      produto_generico: 'Cerveja Pilsen',
      categoria_macro: 'Bebidas',
      subcategoria: 'Cervejas',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['cerveja pilsen'],
    },
    {
      id: 'limpeza_geral__limpador_multiuso_vidros',
      product_type_key: 'limpeza_geral__limpador_multiuso_vidros',
      produto_generico: 'Limpador Multiuso',
      categoria_macro: 'Limpeza e lavanderia',
      subcategoria: 'Limpeza Geral',
      culinary_form_class: 'non_food',
      allowed_measure_families: ['volume'],
      search_aliases: ['limpador multiuso', 'limpa vidros'],
    },
    {
      id: 'lavanderia__amaciante_de_roupas',
      product_type_key: 'lavanderia__amaciante_de_roupas',
      produto_generico: 'Amaciante de Roupas',
      categoria_macro: 'Limpeza e lavanderia',
      subcategoria: 'Lavanderia',
      culinary_form_class: 'non_food',
      allowed_measure_families: ['volume'],
      search_aliases: ['amaciante de roupas', 'amaciante concentrado', 'amaciante'],
    },
    {
      id: 'molhos_e_temperos__tempero_condimento',
      product_type_key: 'molhos_e_temperos__tempero_condimento',
      produto_generico: 'Tempero / Condimento',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Molhos e Temperos',
      culinary_form_class: 'dry_powder_granule',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['tempero pronto', 'lemon pepper', 'oregano'],
    },
    {
      id: 'cafes_e_chas__cha_em_sache_infusao',
      product_type_key: 'cafes_e_chas__cha_em_sache_infusao',
      produto_generico: 'Chá em Sachê / Infusão',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Cafés e Chás',
      culinary_form_class: 'dry_powder_granule',
      allowed_measure_families: ['mass', 'unit'],
      search_aliases: ['cha em sache', 'cha camomila', 'cha verde sache', 'cha mate tostado', 'cha frutas vermelhas'],
    },
    {
      id: 'chas_prontos__cha_verde',
      product_type_key: 'chas_prontos__cha_verde',
      produto_generico: 'Chá Verde Pronto',
      categoria_macro: 'Bebidas',
      subcategoria: 'Chás Prontos',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['cha verde pronto', 'cha verde caixa', 'cha verde garrafa'],
    },
    {
      id: 'cuidados_bebe__lenco_umedecido',
      product_type_key: 'cuidados_bebe__lenco_umedecido',
      produto_generico: 'Lenço Umedecido Infantil',
      categoria_macro: 'Higiene e beleza',
      subcategoria: 'Cuidados Bebê',
      culinary_form_class: 'non_food',
      allowed_measure_families: ['unit'],
      search_aliases: ['lenco umedecido infantil', 'toalhas umedecidas', 'lenco umedecido bebe'],
    },
    {
      id: 'descarte__saco_de_lixo',
      product_type_key: 'descarte__saco_de_lixo',
      produto_generico: 'Saco de Lixo',
      categoria_macro: 'Limpeza e lavanderia',
      subcategoria: 'Descarte',
      culinary_form_class: 'non_food',
      allowed_measure_families: ['unit'],
      search_aliases: ['saco de lixo', 'saco para lixo'],
    },
  ];

  const activeKeys = new Set(taxonomyDocs.map((d) => d.product_type_key));
  const classifier = buildDeterministicTaxonomyClassifier(taxonomyDocs, activeKeys);
  const classify = (
    title: string,
    opts?: {
      network?: StoreSkuIndexNetworkSlug;
      unit?: string;
      mult?: number;
      paths?: string[];
    },
  ) =>
    classifyStoreSkuDeterministicallyByTaxonomy({
      network: opts?.network ?? 'paodeacucar',
      storeProductName: title,
      measurementUnit: opts?.unit ?? null,
      unitMultiplier: opts?.mult ?? null,
      storeCategoryPaths: opts?.paths ?? [],
      classifier,
    });

  // 1) Guardrail 1 — Negação, sabor e homônimos críticos
  assert.notEqual(classify('Refrigerante Coca-Cola Sem Açúcar 2L', { unit: 'L', mult: 2 })?.mapped_product_type_key, 'acucares_e_adocantes__acucar');
  assert.notEqual(classify('Minibolo Sem Adição de Açúcar 40g', { unit: 'g', mult: 40 })?.mapped_product_type_key, 'acucares_e_adocantes__acucar');
  assert.notEqual(classify('Chocolate Língua de Gato Kopenhagen 85g', { unit: 'g', mult: 85 })?.mapped_product_type_key, 'alimentos_pet__petisco_sache_gatos');
  assert.notEqual(classify('Cápsula Dolce Gusto Língua de Gato 100g', { unit: 'g', mult: 100 })?.mapped_product_type_key, 'alimentos_pet__petisco_sache_gatos');
  assert.notEqual(classify('Supercoffee Língua de Gato 220g', { unit: 'g', mult: 220 })?.mapped_product_type_key, 'alimentos_pet__petisco_sache_gatos');
  assert.notEqual(classify('Esponja Scotch-Brite Multiuso 4 Unidades', { unit: 'un', mult: 4 })?.mapped_product_type_key, 'destilados_e_drinks__whisky');
  assert.notEqual(classify('Panceta Suína Temperada Lemon Pepper 500g', { unit: 'g', mult: 500 })?.mapped_product_type_key, 'molhos_e_temperos__tempero_condimento');
  assert.notEqual(classify('Baguete Recheada Lemon Pepper 200g', { unit: 'g', mult: 200 })?.mapped_product_type_key, 'molhos_e_temperos__tempero_condimento');
  assert.notEqual(classify('Combo Cerveja Brahma 350ml + Linguiça Toscana 500g', { unit: 'un', mult: 1 })?.mapped_product_type_key, 'frios_embutidos_e_pates__linguica');
  assert.notEqual(classify('Lenço Umedecido Desinfetante Lysoform Superfícies 36un', { unit: 'un', mult: 36 })?.mapped_product_type_key, 'cuidados_bebe__lenco_umedecido');
  assert.notEqual(classify('Lenço Demaquilante Facial Neutrogena 25un', { unit: 'un', mult: 25 })?.mapped_product_type_key, 'cuidados_bebe__lenco_umedecido');

  // 2) Guardrail 2 — Cabeça sintática de Bazar/Utensílios + Carnes em Vinhos
  assert.equal(classify('Jogo de Taças para Vinho Tinto Cristal 650ml', { unit: 'un', mult: 6 }), null);
  assert.equal(classify('Caneca de Chopp Cerveja Vidro 340ml', { unit: 'un', mult: 1 }), null);
  assert.equal(classify('Decanter de Cristal para Vinho 1,5L', { unit: 'un', mult: 1 }), null);
  assert.equal(classify('Cortador de Lacre para Vinho', { unit: 'un', mult: 1 }), null);
  assert.equal(classify('Acendedor Multiuso Bic Handy 1un', { unit: 'un', mult: 1 }), null);
  assert.equal(classify('Luva Multiuso Látex Média', { unit: 'un', mult: 1 }), null);
  assert.equal(classify('Pernil Suíno Temperado ao Vinho 1,5kg', { unit: 'kg', mult: 1.5 }), null);
  assert.equal(classify('Pernil Suíno com Espumante 2kg', { unit: 'kg', mult: 2 }), null);

  // 3) Guardrail 3 — Hortifruti in natura blindado + Tomate Pelati redirecionado
  assert.equal(classify('Pêssego em Calda Metades Lata 450g', { unit: 'g', mult: 450 }), null);
  assert.equal(classify('Tomate Pelati Italiano Lata 400g', { unit: 'g', mult: 400 })?.mapped_product_type_key, 'conservas_vegetais__tomate_pelado');
  assert.equal(classify('Tomate Italiano em Cubos Lata 400g', { unit: 'g', mult: 400 })?.mapped_product_type_key, 'conservas_vegetais__tomate_pelado');
  assert.equal(classify('Tomate Italiano Fresco 500g', { unit: 'g', mult: 500 })?.mapped_product_type_key, 'legumes__tomate');
  assert.equal(classify('Uva Passa Escura Sem Semente 200g', { unit: 'g', mult: 200 }), null);
  assert.equal(classify('Pepino Cornichon em Conserva 300g', { unit: 'g', mult: 300 }), null);
  assert.equal(classify('Cebola Roxa Caramelizada Pote 200g', { unit: 'g', mult: 200 }), null);
  assert.equal(classify('Caponata de Berinjela Antepasto 250g', { unit: 'g', mult: 250 }), null);
  assert.equal(classify('Alho Tostado Areia Desidratado 100g', { unit: 'g', mult: 100 }), null);
  assert.equal(classify('Morango Liofilizado Crocante 30g', { unit: 'g', mult: 30 }), null);

  // 4) Guardrail 4 — Petit Suisse, Proteína Vegetal, Gate Físico 1L e Resgate dos Nós Vazios
  assert.equal(classify('Queijo Petit Suisse Danoninho Morango 320g', { unit: 'g', mult: 320 })?.mapped_product_type_key, 'iogurtes__petit_suisse');
  assert.equal(classify('Chambinho Morango e Banana 320g', { unit: 'g', mult: 320 })?.mapped_product_type_key, 'iogurtes__petit_suisse');
  assert.equal(classify('Hambúrguer Vegetal Fazenda Futuro Burger 230g', { unit: 'g', mult: 230 })?.mapped_product_type_key, 'plant_based__proteina_vegetal_congelada');
  assert.equal(classify('Empanado de Frango 100% Vegetal Seara Incrível 300g', { unit: 'g', mult: 300 })?.mapped_product_type_key, 'plant_based__proteina_vegetal_congelada');
  assert.equal(classify('Linguiça Vegetal PlantPlus Defumada 300g', { unit: 'g', mult: 300 })?.mapped_product_type_key, 'plant_based__proteina_vegetal_congelada');
  assert.equal(classify('Almôndega Vegetal Superbom 300g', { unit: 'g', mult: 300 })?.mapped_product_type_key, 'plant_based__proteina_vegetal_congelada');
  assert.notEqual(classify('Suco de Uva Integral Superbom 1L', { unit: 'L', mult: 1 })?.mapped_product_type_key, 'plant_based__proteina_vegetal_congelada');

  // Gate físico: chá líquido 1L NUNCA entra em cha_em_sache_infusao; saco de lixo 50L continua válido!
  assert.notEqual(classify('Chá Verde Feel Good Caixa 1L', { unit: 'L', mult: 1 })?.mapped_product_type_key, 'cafes_e_chas__cha_em_sache_infusao');
  assert.equal(classify('Chá Camomila 10 Sachês 15g', { unit: 'g', mult: 15 })?.mapped_product_type_key, 'cafes_e_chas__cha_em_sache_infusao');
  assert.equal(classify('Saco de Lixo Reforçado 50L 20 Unidades', { unit: 'un', mult: 20 })?.mapped_product_type_key, 'descarte__saco_de_lixo');

  // Resgate dos 4 nós vazios (desempate de aliases)
  assert.equal(classify('Amaciante de Roupas Concentrado 1L', { unit: 'L', mult: 1 })?.mapped_product_type_key, 'lavanderia__amaciante_de_roupas');
  assert.equal(classify('Cebola Roxa Orgânica 500g', { unit: 'g', mult: 500 })?.mapped_product_type_key, 'legumes__cebola_roxa');
  assert.equal(classify('Açúcar Refinado Especial 1kg', { unit: 'kg', mult: 1 })?.mapped_product_type_key, 'acucares_e_adocantes__acucar_refinado_cristal');
  assert.equal(classify('Batata Palha Extra Fina 140g', { unit: 'g', mult: 140 })?.mapped_product_type_key, 'biscoitos_e_snacks__batata_palha');

  // 5) Isolamento do categoryPath corrompido do naturaldaterra (Camada 2 e Camada 3)
  const resolver = createStoreSkuLayer1And2Resolver({
    taxonomyDocs: [
      ...taxonomyDocs,
      {
        id: 'bebidas_energeticas__energetico',
        product_type_key: 'bebidas_energeticas__energetico',
        produto_generico: 'Energético',
        categoria_macro: 'Bebidas',
        subcategoria: 'Energéticos',
        culinary_form_class: 'liquid_rtd',
        allowed_measure_families: ['volume'],
        search_aliases: ['energetico', 'energy drink'],
        mapped_store_categories: { naturaldaterra: ['Suplementos > Energéticos'] },
      },
    ],
    catalogDocs: [],
    treeDocs: [],
  });
  const ndtCorruptedAisle = resolver.resolveAll3Layers({
    network: 'naturaldaterra',
    store_product_name: 'Cebola Roxa Orgânica 500g',
    measurement_unit: 'g',
    unit_multiplier: 500,
    store_category_path: 'Suplementos > Energéticos',
  });
  assert.equal(ndtCorruptedAisle?.mapped_product_type_key, 'legumes__cebola_roxa');
  assert.equal(ndtCorruptedAisle?.mapping_source, 'taxonomy_deterministic');

  // 6) Casos de borda reais capturados na simulação dryRun:true sobre 60.301 SKUs
  assert.notEqual(classify('Ração de Carne com Vegetais Pedigree 900g', { unit: 'g', mult: 900 })?.mapped_product_type_key, 'plant_based__proteina_vegetal_congelada');
  assert.notEqual(classify('NUTS BAR CASTANHAS E SEMENT S ACUCAR 50G', { network: 'naturaldaterra', unit: 'g', mult: 50 })?.mapped_product_type_key, 'acucares_e_adocantes__acucar');
  assert.equal(classify('UVA MOSCATEL kg', { network: 'naturaldaterra' })?.mapped_product_type_key, 'frutas__uva');
  assert.equal(classify('BISC RECH MAIS MORANGO TRAKINAS 126g', { network: 'naturaldaterra', unit: 'g', mult: 126 }), null);
  assert.equal(classify('IOGUR GREGO MORANGO PENSE ZERO 100g', { network: 'naturaldaterra', unit: 'g', mult: 100 }), null);
  assert.notEqual(classify('Filé de Sobrecoxa Chimichurri Aurora 800g', { unit: 'g', mult: 800 })?.mapped_product_type_key, 'molhos_e_temperos__tempero_condimento');
  assert.equal(classify("Lenço Umedecido Limpeza e Suavidade Johnson's Baby 44 unidades", { unit: 'un', mult: 44 })?.mapped_product_type_key, 'cuidados_bebe__lenco_umedecido');
  assert.equal(classify('Chá Preto Gelado com Frutas Vermelhas Leão 25g com 10 unidades', { unit: 'g', mult: 25 })?.mapped_product_type_key, 'cafes_e_chas__cha_em_sache_infusao');
  assert.notEqual(classify('Tira Mancha Vegetal Positiva 350g', { unit: 'g', mult: 350 })?.mapped_product_type_key, 'plant_based__proteina_vegetal_congelada');
  assert.equal(classify('PAPINHA UVA BAN ORG NATURNES NESTLE 120g', { network: 'naturaldaterra', unit: 'g', mult: 120 }), null);
});




