import assert from 'node:assert/strict';
import test from 'node:test';
import { validateSkuTaxonomyCoherence } from '../engines/catalogQualityGates.ts';
import {
  isRetailerNetworkBrandContaminatedForTitle,
  normalizeBrand,
  sanitizeCatalogBrandForProduct,
} from '../engines/catalogSanitization.ts';
import {
  buildCurationSystemInstruction,
  CURATION_GEMINI_MODEL,
} from '../engines/curationAiSuggester.ts';
import { resolveProductTaxonomy } from '../engines/taxonomy.ts';
import {
  buildFillOnlyEmptyCommercialPatch,
  cleanConsumerBrandName,
} from './catalogCommercialEnricher.ts';
import {
  DEFAULT_CORE_CURATION_SYSTEM_INSTRUCTION,
  DEFAULT_CORE_TAXONOMY_COMMERCIAL_SYSTEM_INSTRUCTION,
  PROMPT_REGISTRY_DEFAULTS,
} from './promptRegistryService.ts';
import {
  extractCommercialMeasureFromTitleForShopify,
  parseStMarcheProductsBatchPage,
} from './storeEanIndexService.ts';
import {
  buildDeterministicTaxonomyClassifier,
  classifyStoreSkuDeterministicallyByTaxonomy,
  InMemoryStoreSkuTaxonomyBackfillStore,
  runStoreSkuTaxonomyBackfill,
  type BackfillTaxonomySeedDoc,
} from './storeSkuTaxonomyBackfillService.ts';
import {
  InMemoryTaxonomyCascadePropagationStore,
  runTaxonomyCascadePropagation,
} from './taxonomyCascadePropagationService.ts';
import {
  buildCommercialEnrichmentSystemInstruction,
  resolveNodeNegativeKeywordsAndExcludedTerms,
} from './taxonomyCommercialEnricher.ts';

function buildOnda1TaxonomyNodes(): BackfillTaxonomySeedDoc[] {
  return [
    {
      id: 'pescados_e_frutos_do_mar__salmao',
      product_type_key: 'pescados_e_frutos_do_mar__salmao',
      active: true,
      produto_generico: 'Salmão',
      product_type_label: 'Salmão',
      categoria_macro: 'Carnes, aves e pescados',
      subcategoria: 'Pescados e Frutos do Mar',
      // Simula aliases amplos legados da auditoria para garantir que o guardrail bloqueie outros pescados
      search_aliases: ['salmao fresco', 'bacalhau', 'lula', 'polvo', 'vieira', 'atum', 'mexilhao'],
      keywords: ['salmao', 'peixe'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'pescados_e_frutos_do_mar__peixe_branco',
      product_type_key: 'pescados_e_frutos_do_mar__peixe_branco',
      active: true,
      produto_generico: 'Peixe Branco',
      product_type_label: 'Peixe Branco',
      categoria_macro: 'Carnes, aves e pescados',
      subcategoria: 'Pescados e Frutos do Mar',
      search_aliases: ['file de tilapia', 'tilapia', 'merluza', 'robalo', 'pescada', 'bacalhau', 'abrotea'],
      keywords: ['peixe branco', 'file de tilapia', 'tilapia', 'merluza', 'bacalhau'],
      negative_keywords: ['salmao'],
      mapped_store_categories: {},
    },
    {
      id: 'frutas__morango',
      product_type_key: 'frutas__morango',
      active: true,
      produto_generico: 'Morango',
      product_type_label: 'Morango',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      search_aliases: ['morango fresco', 'bandeja morango'],
      keywords: ['morango'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'frutas_citricas__limao_taiti',
      product_type_key: 'frutas_citricas__limao_taiti',
      active: true,
      produto_generico: 'Limão Taiti',
      product_type_label: 'Limão Taiti',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas Cítricas',
      search_aliases: ['limao taiti', 'limao'],
      keywords: ['limao'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'legumes__batata',
      product_type_key: 'legumes__batata',
      active: true,
      produto_generico: 'Batata',
      product_type_label: 'Batata',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Legumes',
      search_aliases: ['batata inglesa', 'batata monalisa'],
      keywords: ['batata'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'verduras_e_folhosas__espinafre',
      product_type_key: 'verduras_e_folhosas__espinafre',
      active: true,
      produto_generico: 'Espinafre',
      product_type_label: 'Espinafre',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Verduras e Folhosas',
      search_aliases: ['espinafre fresco'],
      keywords: ['espinafre'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'carnes_bovinas__alcatra_contrafile',
      product_type_key: 'carnes_bovinas__alcatra_contrafile',
      active: true,
      produto_generico: 'Alcatra / Contrafilé',
      product_type_label: 'Alcatra / Contrafilé',
      categoria_macro: 'Carnes, aves e pescados',
      subcategoria: 'Carnes Bovinas',
      search_aliases: ['contrafile', 'alcatra', 'bife'],
      keywords: ['alcatra', 'contrafile'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'carnes_bovinas__carne_moida',
      product_type_key: 'carnes_bovinas__carne_moida',
      active: true,
      produto_generico: 'Carne Moída Bovina',
      product_type_label: 'Carne Moída Bovina',
      categoria_macro: 'Carnes, aves e pescados',
      subcategoria: 'Carnes Bovinas',
      search_aliases: ['carne moida', 'patinho moido'],
      keywords: ['carne moida'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'aves__peito_file_frango',
      product_type_key: 'aves__peito_file_frango',
      active: true,
      produto_generico: 'Peito / Filé de Frango',
      product_type_label: 'Peito / Filé de Frango',
      categoria_macro: 'Carnes, aves e pescados',
      subcategoria: 'Aves',
      search_aliases: ['file de frango', 'peito de frango', 'frango'],
      keywords: ['peito de frango', 'file de frango', 'frango'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'carnes_suinas__lombo_suino',
      product_type_key: 'carnes_suinas__lombo_suino',
      active: true,
      produto_generico: 'Lombo Suíno',
      product_type_label: 'Lombo Suíno',
      categoria_macro: 'Carnes, aves e pescados',
      subcategoria: 'Carnes Suínas',
      search_aliases: ['lombo suino', 'costelinha suina'],
      keywords: ['lombo suino'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'alimentos_pet__racao_gatos',
      product_type_key: 'alimentos_pet__racao_gatos',
      active: true,
      produto_generico: 'Ração para Gatos',
      product_type_label: 'Ração para Gatos',
      categoria_macro: 'Pet',
      subcategoria: 'Alimentos Pet',
      search_aliases: ['racao gato', 'petisco gato', 'gato'],
      keywords: ['racao', 'gato', 'gatos'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'alimentos_pet__racao_caes',
      product_type_key: 'alimentos_pet__racao_caes',
      active: true,
      produto_generico: 'Ração para Cães',
      product_type_label: 'Ração para Cães',
      categoria_macro: 'Pet',
      subcategoria: 'Alimentos Pet',
      search_aliases: ['racao cao', 'racao canina', 'biscoito canino'],
      keywords: ['racao', 'cao', 'canina'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'molhos_e_temperos__sal_grosso_churrasco',
      product_type_key: 'molhos_e_temperos__sal_grosso_churrasco',
      active: true,
      produto_generico: 'Sal Grosso / Flor de Sal',
      product_type_label: 'Sal Grosso / Flor de Sal',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Molhos e Temperos',
      search_aliases: ['sal grosso', 'flor de sal', 'sal parrillero'],
      keywords: ['sal grosso', 'flor de sal'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'cuidados_bebe__lenco_umedecido',
      product_type_key: 'cuidados_bebe__lenco_umedecido',
      active: true,
      produto_generico: 'Lenço Umedecido Infantil',
      product_type_label: 'Lenço Umedecido Infantil',
      categoria_macro: 'Bebê e infantil',
      subcategoria: 'Cuidados Bebê',
      search_aliases: ['lenco umedecido', 'toalha umedecida'],
      keywords: ['lenco umedecido', 'toalha umedecida'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'papeis_sanitarios__papel_higienico',
      product_type_key: 'papeis_sanitarios__papel_higienico',
      active: true,
      produto_generico: 'Papel Higiênico',
      product_type_label: 'Papel Higiênico',
      categoria_macro: 'Higiene pessoal',
      subcategoria: 'Papéis Sanitários',
      search_aliases: ['papel higienico', 'papel folha dupla'],
      keywords: ['papel higienico', 'papel'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
  ];
}

function buildOnda1Classifier() {
  const nodes = buildOnda1TaxonomyNodes();
  const activeKeys = new Set(nodes.map((n) => (n.product_type_key || n.id).toLowerCase()));
  return buildDeterministicTaxonomyClassifier(nodes, activeKeys);
}

// =============================================================================
// FRENTE 1.1 — Restrição estrita de pescados_e_frutos_do_mar__salmao
// =============================================================================
test('Frente 1.1: apenas títulos com "salmao" explícito podem cair em pescados_e_frutos_do_mar__salmao', () => {
  const classifier = buildOnda1Classifier();

  const validSalmon = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'stmarche',
    storeProductName: 'Filé de Salmão Fresco 500g',
    storeCategoryPaths: [],
    classifier,
  });
  assert.equal(validSalmon?.mapped_product_type_key, 'pescados_e_frutos_do_mar__salmao');

  const nonSalmonTitles = [
    'Lombo de Bacalhau Dessalgado 800g',
    'Anéis de Lula Congelados 400g',
    'Tentáculos de Polvo Cozido 500g',
    'Vieira Canadense Congelada 250g',
    'Lombo de Atum Fresco 400g',
    'Mexilhão Meia Concha 500g',
    'Ostra Fresca Dúzia',
    'Filé de Merluza Congelado 500g',
    'Filé de Tilápia Fresco 400g',
    'Filé de Robalo 500g',
    'Filé de Pescada Branca 500g',
    'Truta Salmonada Fresca 400g',
    'Filé de Abrótea Congelado 500g',
  ];

  for (const title of nonSalmonTitles) {
    const res = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'stmarche',
      storeProductName: title,
      storeCategoryPaths: [],
      classifier,
    });
    assert.notEqual(
      res?.mapped_product_type_key,
      'pescados_e_frutos_do_mar__salmao',
      `Título "${title}" não pode cair em pescados_e_frutos_do_mar__salmao`,
    );

    const coherence = validateSkuTaxonomyCoherence({
      description: title,
      productTypeKey: 'pescados_e_frutos_do_mar__salmao',
      categoriaMacro: 'Carnes, aves e pescados',
      subcategoria: 'Pescados e Frutos do Mar',
    });
    assert.equal(
      coherence.coherent,
      false,
      `Coerência deve rejeitar "${title}" em pescados_e_frutos_do_mar__salmao`,
    );
  }
});

// =============================================================================
// FRENTE 1.2 — Precedência de substantivo-raiz contra hortifrúti e açougue
// =============================================================================
test('Frente 1.2A: industrializados/bebidas/suplementos/snacks sabor fruta ou legume são bloqueados em hortifrúti', () => {
  const classifier = buildOnda1Classifier();

  const industrializedSamples: Array<{ title: string; blockedKey: string }> = [
    { title: 'Iogurte Grego Morango 170g', blockedKey: 'frutas__morango' },
    { title: 'Bebida Láctea UHT Morango 250ml', blockedKey: 'frutas__morango' },
    { title: 'Shake Proteico Morango 250ml', blockedKey: 'frutas__morango' },
    { title: 'Whey Protein Morango 900g', blockedKey: 'frutas__morango' },
    { title: 'Colágeno Hidrolisado Limão 300g', blockedKey: 'frutas_citricas__limao_taiti' },
    { title: 'Collagen Powder Morango 250g', blockedKey: 'frutas__morango' },
    { title: 'Suco Integral Morango 1L', blockedKey: 'frutas__morango' },
    { title: 'Chá Gelado Limão 500ml', blockedKey: 'frutas_citricas__limao_taiti' },
    { title: 'Biscoito Recheado Morango 130g', blockedKey: 'frutas__morango' },
    { title: 'Wafer Proteico Wheyfer Morango 45g', blockedKey: 'frutas__morango' },
    { title: 'Batata Chips Original Tubo 114g', blockedKey: 'legumes__batata' },
    { title: 'Batata Palha Tradicional 120g', blockedKey: 'legumes__batata' },
    { title: 'Batata Frita Ondulada 90g', blockedKey: 'legumes__batata' },
    { title: 'Salgadinho Aperitivo Batata 100g', blockedKey: 'legumes__batata' },
    { title: 'Torresmo Crocante Limão 80g', blockedKey: 'frutas_citricas__limao_taiti' },
    { title: 'Macarrão Fusilli de Espinafre 500g', blockedKey: 'verduras_e_folhosas__espinafre' },
    { title: 'Chocolate ao Leite Morango 90g', blockedKey: 'frutas__morango' },
    { title: 'Bala de Goma Morango 70g', blockedKey: 'frutas__morango' },
  ];

  for (const { title, blockedKey } of industrializedSamples) {
    const res = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'mambo',
      storeProductName: title,
      storeCategoryPaths: [],
      classifier,
    });
    const key = res?.mapped_product_type_key ?? '';
    assert.equal(
      key.startsWith('frutas__') ||
        key.startsWith('frutas_citricas__') ||
        key.startsWith('legumes__') ||
        key.startsWith('verduras_e_folhosas__'),
      false,
      `Industrializado "${title}" não pode cair em hortifrúti (recebeu "${key}")`,
    );

    const gate = validateSkuTaxonomyCoherence({
      description: title,
      productTypeKey: blockedKey,
      categoriaMacro: 'Hortifrúti',
    });
    assert.equal(gate.coherent, false, `Gate deve bloquear "${title}" em "${blockedKey}"`);
  }

  // Hortifrúti real segue funcionando normalmente
  const freshProduce = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'hortifruti',
    storeProductName: 'Morango Bandeja 250g',
    storeCategoryPaths: [],
    classifier,
  });
  assert.equal(freshProduce?.mapped_product_type_key, 'frutas__morango');
});

test('Frente 1.2B: marmitas e pratos prontos são bloqueados em carnes_bovinas/suinas/aves', () => {
  const classifier = buildOnda1Classifier();

  const readyMealSamples: Array<{ title: string; blockedKey: string }> = [
    { title: 'Marmita Fit Filé de Frango 350g', blockedKey: 'aves__peito_file_frango' },
    { title: 'Prato Pronto Alcatra Grelhada 380g', blockedKey: 'carnes_bovinas__alcatra_contrafile' },
    { title: 'Lasanha Bolonhesa Carne Moída 600g', blockedKey: 'carnes_bovinas__carne_moida' },
    { title: 'Escondidinho de Carne Moída 400g', blockedKey: 'carnes_bovinas__carne_moida' },
    { title: 'Peito de Frango com Arroz e Feijão 350g', blockedKey: 'aves__peito_file_frango' },
    { title: 'Lombo Suíno com Purê de Batata 350g', blockedKey: 'carnes_suinas__lombo_suino' },
  ];

  for (const { title, blockedKey } of readyMealSamples) {
    const res = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'stmarche',
      storeProductName: title,
      storeCategoryPaths: [],
      classifier,
    });
    const key = res?.mapped_product_type_key ?? '';
    assert.equal(
      key.startsWith('carnes_bovinas__') ||
        key.startsWith('carnes_suinas__') ||
        key.startsWith('aves__'),
      false,
      `Refeição pronta "${title}" não pode cair em açougue (recebeu "${key}")`,
    );

    const gate = validateSkuTaxonomyCoherence({
      description: title,
      productTypeKey: blockedKey,
      categoriaMacro: 'Carnes, aves e pescados',
    });
    assert.equal(gate.coherent, false, `Gate deve bloquear "${title}" em "${blockedKey}"`);

    // Também verifica o classificador legado de fallback órfão
    const legacy = resolveProductTaxonomy({ item: { descricao_raw: title } });
    assert.notEqual(
      legacy.taxonomy.categoria_macro,
      'Carnes, aves e pescados',
      `Fallback taxonomy.ts não deve mandar "${title}" para Carnes in natura`,
    );
  }
});

// =============================================================================
// FRENTE 1.3 — Falsos positivos por palavra secundária / sabor / idioma
// =============================================================================
test('Frente 1.3: bloqueios contra pet, sal grosso, lenço bebê e papel higiênico', () => {
  const classifier = buildOnda1Classifier();

  // 1) alimentos_pet__*
  const nonPetTitles = [
    'Chocolate Língua de Gato Ao Leite 85g',
    'Trufa Língua de Gato 100g',
    'Biscoito Recheado Patrulha Canina 120g',
    'Supercafé Solúvel Gato Preto 220g',
    'Café Torrado e Moído Gato Negro 500g',
    'Suplemento Alimentar Infantil Patrulha Canina 60 Cápsulas',
  ];
  for (const title of nonPetTitles) {
    const res = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'mambo',
      storeProductName: title,
      storeCategoryPaths: [],
      classifier,
    });
    assert.equal(
      (res?.mapped_product_type_key ?? '').startsWith('alimentos_pet__'),
      false,
      `"${title}" não pode cair em alimentos_pet__*`,
    );
    const gate = validateSkuTaxonomyCoherence({
      description: title,
      productTypeKey: 'alimentos_pet__racao_gatos',
      categoriaMacro: 'Pet',
    });
    assert.equal(gate.coherent, false, `Gate deve bloquear "${title}" em alimentos_pet__*`);
  }

  // Pet real continua funcionando
  const realPet = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Ração Seca para Gatos Adultos 1kg',
    storeCategoryPaths: [],
    classifier,
  });
  assert.equal(realPet?.mapped_product_type_key, 'alimentos_pet__racao_gatos');

  // 2) molhos_e_temperos__sal_grosso_churrasco
  const nonSaltSeasoningTitles = [
    'Supercafé Caramelo com Flor de Sal 220g',
    'Café Especial Caramelo e Flor de Sal 250g',
    'Chocolate Amargo 70% Flor de Sal 80g',
    'Biscoito Cookie Caramelo com Flor de Sal 100g',
    'Pipoca Artesanal Caramelo Flor de Sal 90g',
    'Snack Crocante Flor de Sal 75g',
  ];
  for (const title of nonSaltSeasoningTitles) {
    const res = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'stmarche',
      storeProductName: title,
      storeCategoryPaths: [],
      classifier,
    });
    assert.notEqual(
      res?.mapped_product_type_key,
      'molhos_e_temperos__sal_grosso_churrasco',
      `"${title}" não pode cair em sal_grosso_churrasco`,
    );
    const gate = validateSkuTaxonomyCoherence({
      description: title,
      productTypeKey: 'molhos_e_temperos__sal_grosso_churrasco',
    });
    assert.equal(gate.coherent, false, `Gate deve bloquear "${title}" em sal_grosso_churrasco`);
  }

  // Sal real continua funcionando
  const realSalt = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'mambo',
    storeProductName: 'Flor de Sal Marinho Pote 150g',
    storeCategoryPaths: [],
    classifier,
  });
  assert.equal(realSalt?.mapped_product_type_key, 'molhos_e_temperos__sal_grosso_churrasco');

  // 3) cuidados_bebe__lenco_umedecido
  const nonBabyWipeTitles = [
    'Lenço Umedecido Removedor de Esmalte 32un',
    'Lenço Umedecido Demaquilante Facial 25un',
    'Toalha Umedecida Limpeza Facial Micelar 20un',
    'Lenço Umedecido Adulto Sênior 40un',
    'Toalha Umedecida Geriátrica Adulto 50un',
  ];
  for (const title of nonBabyWipeTitles) {
    const res = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'paodeacucar',
      storeProductName: title,
      storeCategoryPaths: [],
      classifier,
    });
    assert.notEqual(
      res?.mapped_product_type_key,
      'cuidados_bebe__lenco_umedecido',
      `"${title}" não pode cair em cuidados_bebe__lenco_umedecido`,
    );
    const gate = validateSkuTaxonomyCoherence({
      description: title,
      productTypeKey: 'cuidados_bebe__lenco_umedecido',
    });
    assert.equal(gate.coherent, false, `Gate deve bloquear "${title}" em lenco_umedecido`);
  }

  // Lenço infantil real continua funcionando
  const realBabyWipe = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'paodeacucar',
    storeProductName: 'Lenço Umedecido Infantil Recém-Nascido 48un',
    storeCategoryPaths: [],
    classifier,
  });
  assert.equal(realBabyWipe?.mapped_product_type_key, 'cuidados_bebe__lenco_umedecido');

  // 4) papeis_sanitarios__papel_higienico
  const coffeeFilterTitles = [
    'Filtro de Papel para Café 103 30un',
    'Coador de Papel 102 Caixa 30un',
  ];
  for (const title of coffeeFilterTitles) {
    const res = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'mambo',
      storeProductName: title,
      storeCategoryPaths: [],
      classifier,
    });
    assert.notEqual(
      res?.mapped_product_type_key,
      'papeis_sanitarios__papel_higienico',
      `"${title}" não pode cair em papel_higienico`,
    );
    const gate = validateSkuTaxonomyCoherence({
      description: title,
      productTypeKey: 'papeis_sanitarios__papel_higienico',
    });
    assert.equal(gate.coherent, false, `Gate deve bloquear "${title}" em papel_higienico`);

    const legacy = resolveProductTaxonomy({ item: { descricao_raw: title } });
    assert.notEqual(legacy.taxonomy.product_type_key, 'papeis_sanitarios__papel_higienico');
    assert.notEqual(legacy.taxonomy.produto_generico, 'Papel Higiênico');
  }
});

// =============================================================================
// FRENTE 2 — Parser de peso/medida do St. Marche (Shopify)
// =============================================================================
test('Frente 2: St. Marche parser exige fronteira de palavra (14 Grãos) e ignora gramas nutricionais', () => {
  // 1) "Grãos" não pode casar com "g"/"gr"
  for (const grainsTitle of [
    'Pão de Forma 14 Grãos',
    'Pão Integral 7 Grãos',
    'Torrada 12 Grãos',
    'Biscoito Salgado 18 Grãos',
  ]) {
    const parsed = extractCommercialMeasureFromTitleForShopify(grainsTitle);
    assert.equal(
      parsed.measurement_unit,
      null,
      `"${grainsTitle}" não pode virar medida em gramas`,
    );
    assert.equal(parsed.unit_multiplier, null);
  }

  // Com peso real no final + "14 Grãos" no meio -> pega apenas o peso real
  assert.deepEqual(extractCommercialMeasureFromTitleForShopify('Pão de Forma 14 Grãos 450g'), {
    measurement_unit: 'g',
    unit_multiplier: 450,
  });

  // 2) Gramas nutricionais descartadas e prioridade para a última medida válida de embalagem
  assert.deepEqual(
    extractCommercialMeasureFromTitleForShopify('Iogurte Líquido 15g de Proteína 250g'),
    { measurement_unit: 'g', unit_multiplier: 250 },
  );
  assert.deepEqual(
    extractCommercialMeasureFromTitleForShopify('Bebida Proteica 21g Proteína 250g'),
    { measurement_unit: 'g', unit_multiplier: 250 },
  );
  assert.deepEqual(
    extractCommercialMeasureFromTitleForShopify('Bebida Láctea 15g Protein 250ml'),
    { measurement_unit: 'ml', unit_multiplier: 250 },
  );
  assert.deepEqual(
    extractCommercialMeasureFromTitleForShopify('Whey 25g 900g'),
    { measurement_unit: 'g', unit_multiplier: 900 },
  );
  assert.deepEqual(
    extractCommercialMeasureFromTitleForShopify('Colágeno 10g 300g'),
    { measurement_unit: 'g', unit_multiplier: 300 },
  );
  assert.deepEqual(
    extractCommercialMeasureFromTitleForShopify('Barra de Cereal 5g de Fibra 30g'),
    { measurement_unit: 'g', unit_multiplier: 30 },
  );
  assert.deepEqual(
    extractCommercialMeasureFromTitleForShopify('Barra Proteica 15g de Proteína'),
    { measurement_unit: null, unit_multiplier: null },
  );

  // Integração completa no parser de lote Shopify St. Marche
  const batch = parseStMarcheProductsBatchPage({
    nowIso: '2026-12-30T00:00:00.000Z',
    payload: {
      products: [
        {
          id: 101,
          title: 'Pão Integral 14 Grãos',
          handle: 'pao-integral-14-graos',
          vendor: 'St. Marche',
          product_type: 'Padaria',
          variants: [{ id: 1001, sku: '1001', price: '14.90', available: true }],
        },
        {
          id: 102,
          title: 'Iogurte Líquido 21g Proteína 250g',
          handle: 'iogurte-21g-proteina-250g',
          vendor: 'Laticínio Exemplo',
          product_type: 'Laticínios',
          variants: [{ id: 1002, sku: '1002', price: '9.90', available: true }],
        },
      ],
    },
  });

  const pao = batch.skuRecords.find((r) => r.store_sku_id === '1001');
  const iogurte = batch.skuRecords.find((r) => r.store_sku_id === '1002');
  assert.equal(pao?.measurement_unit, null);
  assert.equal(pao?.unit_multiplier, null);
  assert.equal(iogurte?.measurement_unit, 'g');
  assert.equal(iogurte?.unit_multiplier, 250);
});

// =============================================================================
// FRENTE 3 — Guarda anti-contaminação de brand por nome da rede
// =============================================================================
test('Frente 3: impede que nomes de redes contaminem brand de terceiros, preservando marcas próprias legítimas', () => {
  // Bloqueio de nomes de redes quando o título não indica marca própria
  const contaminatedPairs: Array<[string, string]> = [
    ['Hortifruti', 'Banana Nanica Kg'],
    ['St. Marche', 'Iogurte Natural 170g'],
    ['Mambo', 'Azeite Extra Virgem 500ml'],
    ['Pão de Açúcar', 'Café Torrado e Moído 500g'],
    ['Oba', 'Morango Bandeja 250g'],
  ];

  for (const [networkBrand, title] of contaminatedPairs) {
    assert.equal(
      isRetailerNetworkBrandContaminatedForTitle(networkBrand, title),
      true,
      `"${networkBrand}" deve ser sinalizado como contaminado para "${title}"`,
    );
    assert.equal(sanitizeCatalogBrandForProduct(networkBrand, title), null);
    assert.equal(cleanConsumerBrandName(networkBrand, title), null);
    assert.equal(normalizeBrand(networkBrand, { productTitle: title }), null);
  }

  // Marca própria legítima "Natural da Terra" preservada mesmo sem menção literal
  assert.equal(
    isRetailerNetworkBrandContaminatedForTitle('Natural da Terra', 'Abacate Avocado Kg'),
    false,
  );
  assert.equal(
    sanitizeCatalogBrandForProduct('Natural da Terra', 'Abacate Avocado Kg'),
    'Natural da Terra',
  );

  // Marca própria explicitamente presente no título da rede é preservada
  assert.equal(
    sanitizeCatalogBrandForProduct('St. Marche', 'Pão de Queijo St. Marche 400g'),
    'St. Marche',
  );
  assert.equal(
    sanitizeCatalogBrandForProduct('Pão de Açúcar', 'Azeite Pão de Açúcar 500ml'),
    'Pão de Açúcar',
  );

  // buildFillOnlyEmptyCommercialPatch não grava brand contaminado e limpa brand já contaminado
  const cleanPatch = buildFillOnlyEmptyCommercialPatch({
    existingDoc: {
      descricao_original: 'Banana Nanica Kg',
      brand: 'Hortifruti',
      marca: 'Hortifruti',
    },
    commercialName: 'Banana Nanica Kg',
    brand: 'Hortifruti',
    imageUrl: null,
    enrichmentSource: 'store_catalog',
    recoveredGtin: null,
    gtinSource: 'none',
    nowIso: '2026-12-30T00:00:00.000Z',
  });
  assert.equal(cleanPatch.brand, null);
  assert.equal(cleanPatch.marca, null);
});

// =============================================================================
// FRENTE 4 — Prompts enxutos, alinhados e mantidos em gemini-3.5-flash-lite
// =============================================================================
test('Frente 4: prompts mantêm gemini-3.5-flash-lite, unificam regras 5 e 6 e reforçam bloqueios da auditoria', () => {
  assert.equal(CURATION_GEMINI_MODEL, 'gemini-3.5-flash-lite');

  const curationDef = PROMPT_REGISTRY_DEFAULTS.find(
    (p) => p.prompt_key === 'core_curation_classify',
  );
  const enrichDef = PROMPT_REGISTRY_DEFAULTS.find(
    (p) => p.prompt_key === 'core_taxonomy_commercial_enrich',
  );
  assert.equal(curationDef?.model, 'gemini-3.5-flash-lite');
  assert.equal(enrichDef?.model, 'gemini-3.5-flash-lite');

  const curationPrompt = buildCurationSystemInstruction();
  assert.equal(curationPrompt, DEFAULT_CORE_CURATION_SYSTEM_INSTRUCTION);

  // Regra 5 e 6 unificadas (sem bloco duplicado "Abreviações fiscais de carnes, vinhos, cervejas e destilados")
  assert.equal(
    curationPrompt.includes('Abreviações fiscais de carnes, vinhos, cervejas e destilados:'),
    false,
  );
  // Bloqueios reforçados
  assert.match(curationPrompt, /língua de gato/i);
  assert.match(curationPrompt, /Patrulha Canina/i);
  assert.match(curationPrompt, /alimentos_pet__\*/);
  assert.match(curationPrompt, /marmitas, pratos prontos/i);
  assert.match(curationPrompt, /pescados_e_frutos_do_mar__salmao/);

  // negative_keywords reforçados no prompt de enriquecimento comercial
  const enrichPrompt = buildCommercialEnrichmentSystemInstruction();
  for (const promptText of [DEFAULT_CORE_TAXONOMY_COMMERCIAL_SYSTEM_INSTRUCTION, enrichPrompt]) {
    assert.match(promptText, /pescados_e_frutos_do_mar__salmao.*bacalhau/i);
    assert.match(promptText, /frutas__morango.*whey/i);
    assert.match(promptText, /legumes__batata.*chips/i);
  }
});

// =============================================================================
// FRENTE 5 — Dry-run seguro em backfill-store-sku-taxonomy e global_products_catalog
// =============================================================================
test('Frente 5: backfill-store-sku-taxonomy e propagate-taxonomy-to-users suportam dryRun: true com resumo de alterações sem gravar', async () => {
  const taxonomyNodes = buildOnda1TaxonomyNodes();

  // 1) store_sku_index backfill com reverifyExisting: true e dryRun: true
  const backfillStore = new InMemoryStoreSkuTaxonomyBackfillStore({
    taxonomyDocs: taxonomyNodes,
    storeSkuDocs: {
      stmarche__tilapia_errada: {
        network: 'stmarche',
        store_sku_id: 'tilapia_errada',
        store_product_name: 'Filé de Tilápia Fresco 400g',
        mapped_product_type_key: 'pescados_e_frutos_do_mar__salmao',
        mapping_source: 'taxonomy_deterministic',
      },
      mambo__lingua_gato_errado: {
        network: 'mambo',
        store_sku_id: 'lingua_gato_errado',
        store_product_name: 'Chocolate Língua de Gato 85g',
        mapped_product_type_key: 'alimentos_pet__racao_gatos',
        mapping_source: 'taxonomy_deterministic',
      },
    },
  });

  const backfillDry = await runStoreSkuTaxonomyBackfill(
    { dryRun: true, reverifyExisting: true },
    { store: backfillStore },
  );
  assert.equal(backfillDry.dryRun, true);
  assert.equal(backfillDry.written_docs, 0);
  assert.equal(backfillDry.moved_count, 1); // Tilápia -> peixe_branco
  assert.equal(backfillDry.unmapped_count, 1); // Língua de gato -> null
  assert.equal(backfillDry.moved_samples.length, 1);
  assert.equal(backfillDry.unmapped_samples.length, 1);
  // Confirma que nada foi gravado no dryRun
  assert.equal(
    backfillStore.storeSkuDocs.get('mambo__lingua_gato_errado')?.mapped_product_type_key,
    'alimentos_pet__racao_gatos',
  );

  // 2) global_products_catalog reclassificação/limpeza via propagate-taxonomy-to-users em dryRun: true
  const cascadeStore = new InMemoryTaxonomyCascadePropagationStore({
    taxonomyDocs: taxonomyNodes,
    catalogDocs: {
      cat_tilapia_salmao: {
        clean_display_name: 'Filé de Tilápia Fresco 400g',
        product_type_key: 'pescados_e_frutos_do_mar__salmao',
      },
      cat_lingua_gato_pet: {
        clean_display_name: 'Chocolate Língua de Gato 85g',
        product_type_key: 'alimentos_pet__racao_gatos',
      },
    },
    users: {},
  });

  const cascadeDry = await runTaxonomyCascadePropagation(
    { dryRun: true },
    { store: cascadeStore },
  );
  assert.equal(cascadeDry.dry_run, true);
  assert.equal(cascadeDry.written_docs, 0);
  assert.equal(cascadeDry.catalog.reclassified_count, 1);
  assert.equal(cascadeDry.catalog.unmapped_count, 1);
  assert.equal(cascadeDry.catalog.samples.length, 2);
  // Confirma que nada foi gravado no dryRun
  assert.equal(
    cascadeStore.catalogDocs.get('cat_lingua_gato_pet')?.product_type_key,
    'alimentos_pet__racao_gatos',
  );
});

// =============================================================================
// AJUSTE CIRÚRGICO — Café Solúvel, Azeitona, Resíduos Hortifrúti e Chocolate em Pet
// =============================================================================
test('Ajuste Cirúrgico Taxonomia: isola café solúvel, blinda azeitona e fecha resíduos de hortifrúti e pet sem falsos positivos', () => {
  const taxonomyNodes: BackfillTaxonomySeedDoc[] = [
    ...buildOnda1TaxonomyNodes(),
    {
      id: 'cafes_e_chas__cafe_em_po',
      product_type_key: 'cafes_e_chas__cafe_em_po',
      active: true,
      produto_generico: 'Café em Pó',
      product_type_label: 'Café em Pó',
      categoria_macro: 'Mercearia e despensa',
      subcategoria: 'Cafés e Chás',
      culinary_form_class: 'dry_powder_granule',
      search_aliases: ['cafe em po', 'cafe torrado e moido', 'cafe tradicional', 'cafe extra forte'],
      negative_keywords: ['soluvel', 'instantaneo', 'liofilizado', 'granulado', 'capsula', 'em graos'],
      mapped_store_categories: {},
    },
    {
      id: 'cafes_e_chas__cafe_soluvel',
      product_type_key: 'cafes_e_chas__cafe_soluvel',
      active: true,
      produto_generico: 'Café Solúvel',
      product_type_label: 'Café Solúvel',
      categoria_macro: 'Mercearia e despensa',
      subcategoria: 'Cafés e Chás',
      culinary_form_class: 'dry_powder_granule',
      search_aliases: [
        'cafe soluvel',
        'cafe instantaneo',
        'cafe granulado',
        'cafe liofilizado',
        'cafe soluvel granulado',
      ],
      negative_keywords: ['capsula', 'em graos', 'torrado e moido', 'cappuccino'],
      mapped_store_categories: {},
    },
    {
      id: 'conservas_vegetais__azeitona',
      product_type_key: 'conservas_vegetais__azeitona',
      active: true,
      produto_generico: 'Azeitona',
      product_type_label: 'Azeitona',
      categoria_macro: 'Mercearia e despensa',
      subcategoria: 'Conservas Vegetais',
      culinary_form_class: 'solid_cut_sliced',
      search_aliases: ['azeitona verde', 'azeitona preta', 'azeitona sem caroco', 'azeitona fatiada'],
      negative_keywords: ['tapenade', 'antepasto', 'bruschetta', 'pesto', 'pasta de azeitona', 'pate de azeitona'],
      mapped_store_categories: {},
    },
    {
      id: 'verduras_e_folhosas__couve',
      product_type_key: 'verduras_e_folhosas__couve',
      active: true,
      produto_generico: 'Couve',
      product_type_label: 'Couve',
      categoria_macro: 'Hortifruti',
      subcategoria: 'Verduras e Folhosas',
      culinary_form_class: 'fresh_in_natura',
      search_aliases: ['couve manteiga', 'couve folha', 'couve organica'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'legumes__tomate',
      product_type_key: 'legumes__tomate',
      active: true,
      produto_generico: 'Tomate',
      product_type_label: 'Tomate',
      categoria_macro: 'Hortifruti',
      subcategoria: 'Legumes',
      culinary_form_class: 'fresh_in_natura',
      search_aliases: ['tomate italiano', 'tomate debora', 'tomate salada'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
    {
      id: 'frutas__coco',
      product_type_key: 'frutas__coco',
      active: true,
      produto_generico: 'Coco',
      product_type_label: 'Coco',
      categoria_macro: 'Hortifruti',
      subcategoria: 'Frutas',
      culinary_form_class: 'fresh_in_natura',
      search_aliases: ['coco seco', 'coco verde'],
      negative_keywords: [],
      mapped_store_categories: {},
    },
  ];

  const activeKeys = new Set(taxonomyNodes.map((n) => (n.product_type_key || n.id).toLowerCase()));
  const classifier = buildDeterministicTaxonomyClassifier(taxonomyNodes, activeKeys);

  // 1) Café solúvel vs Café em pó
  for (const solubleTitle of [
    'Café Solúvel Granulado Tradicional 100g',
    'Café Instantâneo Liofilizado Vidro 50g',
    'Café Solúvel Extra Forte Sachê 40g',
  ]) {
    const res = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'paodeacucar',
      storeProductName: solubleTitle,
      storeCategoryPaths: [],
      classifier,
    });
    assert.equal(res?.mapped_product_type_key, 'cafes_e_chas__cafe_soluvel', `"${solubleTitle}" deve mapear para cafe_soluvel`);
    assert.equal(
      validateSkuTaxonomyCoherence({
        description: solubleTitle,
        productTypeKey: 'cafes_e_chas__cafe_em_po',
      }).coherent,
      false,
    );
  }

  const groundRes = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'paodeacucar',
    storeProductName: 'Café Torrado e Moído Tradicional 500g',
    storeCategoryPaths: [],
    classifier,
  });
  assert.equal(groundRes?.mapped_product_type_key, 'cafes_e_chas__cafe_em_po');
  assert.equal(
    validateSkuTaxonomyCoherence({
      description: 'Café Torrado e Moído Tradicional 500g',
      productTypeKey: 'cafes_e_chas__cafe_soluvel',
    }).coherent,
    false,
  );

  // 2) Azeitona vs tapenade / antepasto / bruschetta / pesto / pasta / patê
  for (const spreadTitle of [
    'Tapenade de Azeitona Preta 180g',
    'Antepasto de Azeitona Verde com Ervas 200g',
    'Bruschetta de Azeitona Preta 190g',
    'Pesto de Azeitona Preta 180g',
    'Pasta de Azeitona Verde 170g',
    'Patê de Azeitona Preta 150g',
  ]) {
    const res = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'stmarche',
      storeProductName: spreadTitle,
      storeCategoryPaths: [],
      classifier,
    });
    assert.notEqual(res?.mapped_product_type_key, 'conservas_vegetais__azeitona', `"${spreadTitle}" não pode vazar em azeitona`);
    assert.equal(
      validateSkuTaxonomyCoherence({
        description: spreadTitle,
        productTypeKey: 'conservas_vegetais__azeitona',
      }).coherent,
      false,
    );
  }

  const validOlive = classifyStoreSkuDeterministicallyByTaxonomy({
    network: 'stmarche',
    storeProductName: 'Azeitona Verde Sem Caroço Vidro 200g',
    storeCategoryPaths: [],
    classifier,
  });
  assert.equal(validOlive?.mapped_product_type_key, 'conservas_vegetais__azeitona');

  // 3) Resíduos industrializado_em_hortifruti bloqueados, preservando frescos legítimos
  for (const processedProduce of [
    'Passata de Tomate Italiano Vidro 680g',
    'Molho de Tomate Manjericão 340g',
    'Antepasto de Tomate Seco 200g',
    'Sopa Creme de Tomate 300g',
    'Marmita Escondidinho de Batata com Carne 350g',
    'Purê de Batata Pronto 250g',
  ]) {
    const res = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'stmarche',
      storeProductName: processedProduce,
      storeCategoryPaths: [],
      classifier,
    });
    assert.notEqual(res?.mapped_product_type_key, 'legumes__tomate');
    assert.notEqual(res?.mapped_product_type_key, 'legumes__batata');
  }

  assert.equal(
    validateSkuTaxonomyCoherence({
      description: 'Tomate Italiano para Molho 1kg',
      productTypeKey: 'legumes__tomate',
    }).coherent,
    true,
  );
  assert.equal(
    validateSkuTaxonomyCoherence({
      description: 'Couve Manteiga Orgânica Maço 200g',
      productTypeKey: 'verduras_e_folhosas__couve',
    }).coherent,
    true,
  );
  assert.equal(
    validateSkuTaxonomyCoherence({
      description: 'Coco Seco Unidade',
      productTypeKey: 'frutas__coco',
    }).coherent,
    true,
  );

  // 4) Resíduos chocolate_em_pet bloqueados (inclusive variações choc / tablete / corredor doces)
  for (const chocoItem of [
    { title: 'Choc Ao Leite Gato Mia 70g', category: 'Doces e Chocolates > Chocolates' },
    { title: 'Tablete 70% Cacau Patinhas 90g', category: 'Confeitaria > Chocolates' },
    { title: 'Bombom Trufado Cachorro Quente 120g', category: 'Doces e Chocolates > Bombons' },
    { title: 'Biscoito Recheado Choco Dog 130g', category: 'Mercearia > Biscoitos' },
  ]) {
    const res = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'mambo',
      storeProductName: chocoItem.title,
      storeCategoryPaths: [chocoItem.category],
      classifier,
    });
    assert.ok(
      !res?.mapped_product_type_key?.startsWith('alimentos_pet__'),
      `"${chocoItem.title}" não pode mapear para pet`,
    );
    assert.equal(
      validateSkuTaxonomyCoherence({
        description: chocoItem.title,
        productTypeKey: 'alimentos_pet__racao_caes',
      }).coherent,
      false,
    );
  }

  // 5) resolveNodeNegativeKeywordsAndExcludedTerms cobre cafés canônicos, azeitona, hortifrúti e pet
  const groundCoffeeDerived = resolveNodeNegativeKeywordsAndExcludedTerms({
    product_type_key: 'cafes_e_chas__cafe_em_po',
    produto_generico: 'Café em Pó',
    categoria_macro: 'Mercearia e despensa',
    subcategoria: 'Cafés e Chás',
    culinary_form_class: 'dry_powder_granule',
  });
  assert.ok(groundCoffeeDerived.negative_keywords.includes('soluvel'));
  assert.ok(groundCoffeeDerived.negative_keywords.includes('instantaneo'));

  const azeitonaDerived = resolveNodeNegativeKeywordsAndExcludedTerms({
    product_type_key: 'conservas_vegetais__azeitona',
    produto_generico: 'Azeitona',
    categoria_macro: 'Mercearia e despensa',
    subcategoria: 'Conservas Vegetais',
    culinary_form_class: 'solid_cut_sliced',
  });
  assert.ok(azeitonaDerived.negative_keywords.includes('tapenade'));
  assert.ok(azeitonaDerived.negative_keywords.includes('bruschetta'));

  const hortifrutiDerived = resolveNodeNegativeKeywordsAndExcludedTerms({
    product_type_key: 'verduras_e_folhosas__couve',
    produto_generico: 'Couve',
    categoria_macro: 'Hortifruti',
    subcategoria: 'Verduras e Folhosas',
    culinary_form_class: 'fresh_in_natura',
  });
  assert.ok(hortifrutiDerived.negative_keywords.includes('molho'));
  assert.ok(hortifrutiDerived.negative_keywords.includes('marmita'));
});

