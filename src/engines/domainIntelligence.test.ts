import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  areDescriptionsFamilyCompatible,
  extractSemanticNucleus,
  isForbiddenStorageLocation,
  isInternalStoreScaleCode,
  normalizeCanonicalStorageLocation,
  separateExplicitNumericUnits,
  validateStrictEan,
} from './canonicalTaxonomy.ts';
import { ingestReceiptItem } from './ingestion.ts';
import {
  areTaxonomiesEquivalentForComparison,
  isGlobalCatalogEntryCoherentWithReceiptItem,
  isPlausibleEquivalentSku,
} from './skuPlausibility.ts';
import { resolveProductTaxonomy } from './taxonomy.ts';

describe('Domínio Canônico — Normalização Segura, Cômodos e GS1 (canonicalTaxonomy.ts)', () => {
  it('espaça apenas unidades numéricas explícitas (ignorando 18G/23G PROT) e jamais fatia palavras ou marcas', () => {
    assert.equal(separateExplicitNumericUnits('IOGURTE NATURAL 170G'), 'IOGURTE NATURAL 170 g');
    assert.equal(
      separateExplicitNumericUnits('YOPRO 250ML 18G PROT'),
      'YOPRO 250 ml 18G PROT',
    );
    assert.equal(
      separateExplicitNumericUnits('BEBIDA PROTEICA 250ML 23G PROTEINAS'),
      'BEBIDA PROTEICA 250 ml 23G PROTEINAS',
    );
    assert.equal(separateExplicitNumericUnits('LEITE PARMALAT 1L'), 'LEITE PARMALAT 1 l');

    // Strings coladas NÃO são fatiadas no meio das palavras ou marcas
    const glued = ingestReceiptItem({ descricao_raw: 'CHAVDEFEELGOODTP1LLIMAO' });
    assert.equal(glued.descricao_normalizada_salva, 'CHAVDEFEELGOODTP1LLIMAO');

    const gluedMeat = ingestReceiptItem({ descricao_raw: 'CARNEMOIDAPATINHODOCHEF500G' });
    assert.equal(gluedMeat.descricao_normalizada_salva, 'CARNEMOIDAPATINHODOCHEF500G');

    const normal = separateExplicitNumericUnits('QUEIJO MUSSARELA FATIADO 200G');
    assert.equal(normal, 'QUEIJO MUSSARELA FATIADO 200 g');
  });

  it('rejeita categorias proibidas como local físico e normaliza para os 7 cômodos canônicos', () => {
    assert.equal(isForbiddenStorageLocation('Bebidas'), true);
    assert.equal(isForbiddenStorageLocation('Lavanderia'), true);
    assert.equal(isForbiddenStorageLocation('Limpeza da casa'), true);

    assert.equal(
      normalizeCanonicalStorageLocation('Bebidas', { descricao: 'REFRIGERANTE COCA COLA 2L' }),
      'Geladeira',
    );
    assert.equal(
      normalizeCanonicalStorageLocation('Bebidas', { descricao: 'CAFE TORRADO MELITTA 500G' }),
      'Despensa/Armário',
    );
    assert.equal(normalizeCanonicalStorageLocation('Lavanderia'), 'Área de serviço');
    assert.equal(normalizeCanonicalStorageLocation('Limpeza da casa'), 'Área de serviço');
    assert.equal(normalizeCanonicalStorageLocation('Fruteira'), 'Bancada/Fruteira');
    assert.equal(normalizeCanonicalStorageLocation('Despensa'), 'Despensa/Armário');
  });

  it('isola códigos internos de balança GS1 prefixo 2 e valida dígito verificador EAN-13', () => {
    assert.equal(isInternalStoreScaleCode('2001234004509'), true);
    assert.equal(isInternalStoreScaleCode('12345'), true);
    assert.equal(isInternalStoreScaleCode('7891910000197'), false);

    assert.equal(validateStrictEan('2001234004509').valid, false);
    assert.equal(validateStrictEan('7891910000197').valid, true);
    assert.equal(validateStrictEan('7891910000198').valid, false);
  });

  it('extrai núcleo nominal separando sabores/modificadores após C/, COM e SABOR', () => {
    const homus = extractSemanticNucleus('HOMUS SAJ C/ CEBOLA DOURADA 180G');
    assert.equal(homus.head, 'HOMUS SAJ');
    assert.equal(homus.modifiers, 'CEBOLA DOURADA 180G');

    const iogurte = extractSemanticNucleus('IOGURTE GREGO SABOR MORANGO 100G');
    assert.equal(iogurte.head, 'IOGURTE GREGO');
    assert.equal(iogurte.modifiers, 'MORANGO 100G');
  });
});

describe('Taxonomia Canônica Mobile — Casos Reais (taxonomy.ts)', () => {
  it('classifica itens reais nas 11 categorias macro Mobile com chave subcategoria_slug__produto_generico_slug', () => {
    const cases: Array<{
      raw: string;
      expectedKey: string;
      expectedMacro: string;
      expectedStorage: string;
    }> = [
      {
        raw: 'CHA VERDE FEEL GOOD 1L LIMAO',
        expectedKey: 'chas_prontos__cha_pronto',
        expectedMacro: 'Bebidas',
        expectedStorage: 'Geladeira',
      },
      {
        raw: 'CARNE MOIDA PATINHO 500G',
        expectedKey: 'carnes_bovinas__carne_moida',
        expectedMacro: 'Carnes, aves e pescados',
        expectedStorage: 'Geladeira',
      },
      {
        raw: 'HOMUS SAJ C/ CEBOLA DOURADA 180G',
        expectedKey: 'frios_embutidos_e_pates__homus',
        expectedMacro: 'Frios e laticínios',
        expectedStorage: 'Geladeira',
      },
      {
        raw: 'MOLHO ALEMAO KUHNE MOSTARDA E MEL 250ML',
        expectedKey: 'molhos_e_temperos__molho_de_mostarda_e_mel',
        expectedMacro: 'Despensa e mercearia',
        expectedStorage: 'Despensa',
      },
      {
        raw: 'MARMITA LIVUP CARNE MOIDA 300G',
        expectedKey: 'refeicoes_prontas_e_salgados__marmita_pronta',
        expectedMacro: 'Congelados e pratos prontos',
        expectedStorage: 'Freezer',
      },
      {
        raw: 'PAO DE QUEIJO FORNO DE MINAS 400G',
        expectedKey: 'refeicoes_prontas_e_salgados__pao_de_queijo',
        expectedMacro: 'Congelados e pratos prontos',
        expectedStorage: 'Freezer',
      },
      {
        raw: 'GUIOZA LONG WAY SUINO 300G',
        expectedKey: 'refeicoes_prontas_e_salgados__guioza',
        expectedMacro: 'Congelados e pratos prontos',
        expectedStorage: 'Freezer',
      },
      {
        raw: 'CAMARAO CINZA LIMPO 400G',
        expectedKey: 'pescados_e_frutos_do_mar__camarao',
        expectedMacro: 'Carnes, aves e pescados',
        expectedStorage: 'Freezer',
      },
      {
        raw: 'RUCULA HIDROPONICA UN',
        expectedKey: 'verduras_e_folhosas__folhosas',
        expectedMacro: 'Hortifrúti',
        expectedStorage: 'Geladeira',
      },
      {
        raw: 'TOMATE PELADO HEINZ 400G',
        expectedKey: 'conservas_vegetais__tomate_pelado',
        expectedMacro: 'Despensa e mercearia',
        expectedStorage: 'Despensa',
      },
      {
        raw: 'BISCOITO DE ARROZ CAMIL 150G',
        expectedKey: 'biscoitos_e_snacks__biscoito_de_arroz',
        expectedMacro: 'Despensa e mercearia',
        expectedStorage: 'Despensa',
      },
      {
        raw: 'COOKIE JASMINE CACAU 150G',
        expectedKey: 'biscoitos_e_snacks__cookie',
        expectedMacro: 'Despensa e mercearia',
        expectedStorage: 'Despensa',
      },
      {
        raw: 'CAFE EM CAPSULA NESPRESSO 10UN',
        expectedKey: 'cafes__cafe_em_capsula',
        expectedMacro: 'Bebidas',
        expectedStorage: 'Despensa',
      },
      {
        raw: 'GATORADE LIMAO 500ML',
        expectedKey: 'isotonicos__isotonico',
        expectedMacro: 'Bebidas',
        expectedStorage: 'Geladeira',
      },
      {
        raw: 'RED BULL ENERGY 250ML',
        expectedKey: 'energeticos__energetico',
        expectedMacro: 'Bebidas',
        expectedStorage: 'Geladeira',
      },
      {
        raw: 'CREAM CHEESE PHILADELPHIA 150G',
        expectedKey: 'queijos_cremosos__cream_cheese',
        expectedMacro: 'Frios e laticínios',
        expectedStorage: 'Geladeira',
      },
      {
        raw: 'CREME DE RICOTA TIROLEZ 200G',
        expectedKey: 'queijos_cremosos__creme_de_ricota',
        expectedMacro: 'Frios e laticínios',
        expectedStorage: 'Geladeira',
      },
      {
        raw: 'IOGURTE ATILATTE NATURAL 170G',
        expectedKey: 'iogurtes__iogurte',
        expectedMacro: 'Frios e laticínios',
        expectedStorage: 'Geladeira',
      },
      {
        raw: 'GRANOLA TRADICIONAL 250G',
        expectedKey: 'matinais__granola',
        expectedMacro: 'Padaria e café da manhã',
        expectedStorage: 'Despensa/Armário',
      },
      {
        raw: 'LIMPADOR MULTIUSO VEJA 500ML',
        expectedKey: 'limpadores_multiuso__limpador_multiuso',
        expectedMacro: 'Limpeza e lavanderia',
        expectedStorage: 'Área de Serviço',
      },
      {
        raw: 'VINHO TINTO MALBEC 750ML',
        expectedKey: 'vinhos_e_espumantes__vinho_tinto',
        expectedMacro: 'Bebidas',
        expectedStorage: 'Despensa/Armário',
      },
      {
        raw: 'LEITE TIPO A XANDO INTEGRAL 1L',
        expectedKey: 'leites__leite',
        expectedMacro: 'Frios e laticínios',
        expectedStorage: 'Geladeira',
      },
      {
        raw: 'LEITE UHT INTEGRAL PIRACANJUBA 1L',
        expectedKey: 'leites__leite',
        expectedMacro: 'Frios e laticínios',
        expectedStorage: 'Despensa',
      },
      {
        raw: 'LAVA ROUPAS LIQUIDO OMO 3L',
        expectedKey: 'lavanderia__sabao_liquido',
        expectedMacro: 'Limpeza e lavanderia',
        expectedStorage: 'Área de Serviço',
      },
      {
        raw: 'CHA DE CAMOMILA LEAO SACHE 10UN',
        expectedKey: 'cafes_e_chas__cha_em_sache',
        expectedMacro: 'Bebidas',
        expectedStorage: 'Despensa',
      },
    ];

    for (const c of cases) {
      const res = resolveProductTaxonomy({ item: { descricao_raw: c.raw } });
      assert.equal(res.source, 'semantic_core', `Esperado semantic_core para "${c.raw}"`);
      assert.equal(res.taxonomy.product_type_key, c.expectedKey, `product_type_key divergente em "${c.raw}"`);
      assert.equal(res.taxonomy.categoria_macro, c.expectedMacro, `categoria_macro divergente em "${c.raw}"`);
      assert.equal(
        res.taxonomy.onde_guardamos_efetivo,
        c.expectedStorage,
        `onde_guardamos_efetivo divergente em "${c.raw}"`,
      );
      assert.ok(res.canonical_storage_location);
    }
  });

  it('envia sigla fiscal críptica "VH CONQUEST 750ML" para curadoria pendente (sem Outros) com sugestão segura "Vinho"', () => {
    const res = resolveProductTaxonomy({
      item: { descricao_raw: 'VH CONQUEST 750ML' },
    });

    assert.equal(res.source, 'curation_fallback');
    assert.equal(res.needs_curation, true);
    assert.equal(res.taxonomy.categoria_macro, '');
    assert.equal(res.taxonomy.product_type_key, '');
    assert.equal(res.curation_suggestion, 'Vinho');
  });

  it('bloqueia vínculos cruzados de famílias exclusivas (ex.: Iogurte vs Creme de Ricota e Homus vs Cebola)', () => {
    const yogurtVsRicotta = resolveProductTaxonomy({
      item: { descricao_raw: 'IOGURTE ATILATTE NATURAL 170G' },
      catalog_reference: {
        source: 'legacy',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Queijos Cremosos',
        produto_generico: 'Creme de Ricota',
        product_type_key: 'queijos_cremosos__creme_de_ricota',
        product_type_label: 'Creme de Ricota',
      },
    });

    assert.equal(yogurtVsRicotta.source, 'semantic_core');
    assert.equal(yogurtVsRicotta.blocked_cross_links.length, 1);
    assert.equal(yogurtVsRicotta.taxonomy.product_type_key, 'iogurtes__iogurte');

    const homusVsCebola = resolveProductTaxonomy({
      item: { descricao_raw: 'HOMUS SAJ C/ CEBOLA DOURADA 180G' },
      catalog_reference: {
        source: 'legacy',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Legumes',
        produto_generico: 'Cebola',
        product_type_key: 'legumes__cebola',
        product_type_label: 'Cebola',
      },
    });

    assert.equal(homusVsCebola.source, 'semantic_core');
    assert.equal(homusVsCebola.blocked_cross_links.length, 1);
    assert.equal(homusVsCebola.taxonomy.product_type_key, 'frios_embutidos_e_pates__homus');
  });
});

describe('Validador de Plausibilidade de SKU e Equivalência (skuPlausibility.ts)', () => {
  it('bloqueia fronteira alcoólica, proteínas incompatíveis, famílias exclusivas e dimensões distintas', () => {
    const alcoholBlock = isPlausibleEquivalentSku(
      { descricao: 'CHA PRONTO MATTE LEAO 1,5L', price: 8.5 },
      { descricao: 'CERVEJA HEINEKEN 350ML', price: 6.5 },
    );
    assert.equal(alcoholBlock.plausible, false);
    assert.equal(alcoholBlock.lock_triggered, 'alcohol_boundary');

    const proteinBlock = isPlausibleEquivalentSku(
      { descricao: 'ALCATRA BOVINA KG', unidade: 'KG', price: 48 },
      { descricao: 'LOMBO SUINO KG', unidade: 'KG', price: 24 },
    );
    assert.equal(proteinBlock.plausible, false);
    assert.equal(proteinBlock.lock_triggered, 'exclusive_family_mismatch');

    const familyCompat = areDescriptionsFamilyCompatible(
      'TOMATE PELADO HEINZ 400G',
      'MOLHO DE TOMATE POMAROLA 300G',
    );
    assert.equal(familyCompat.compatible, false);

    const capsuleVsGround = areTaxonomiesEquivalentForComparison(
      { descricao: 'CAFE EM CAPSULA NESPRESSO 10UN' },
      { descricao: 'CAFE PILAO TRADICIONAL 500G' },
    );
    assert.equal(capsuleVsGround.equivalent, false);
  });

  it('bloqueia kits/combos > 2.2x, escala de volume lata vs garrafa >= 1L e outliers de preço > 3.5x', () => {
    const kitBlock = isPlausibleEquivalentSku(
      { descricao: 'CERVEJA HEINEKEN 350ML', price: 5.5 },
      { descricao: 'CERVEJA HEINEKEN PACK 12X350ML', price: 64.0 },
    );
    assert.equal(kitBlock.plausible, false);
    assert.equal(kitBlock.lock_triggered, 'kit_combo_ratio');

    const volumeBlock = isPlausibleEquivalentSku(
      { descricao: 'REFRIGERANTE COCA COLA 350ML', price: 4.5 },
      { descricao: 'REFRIGERANTE COCA COLA 2L', price: 10.9 },
    );
    assert.equal(volumeBlock.plausible, false);
    assert.equal(volumeBlock.lock_triggered, 'volume_scale_mismatch');

    const outlierBlock = isPlausibleEquivalentSku(
      { descricao: 'QUEIJO MUSSARELA FATIADO 200G', price: 12.0 },
      { descricao: 'QUEIJO MUSSARELA FATIADO IMPORTADO 200G', price: 55.0 },
    );
    assert.equal(outlierBlock.plausible, false);
    assert.equal(outlierBlock.lock_triggered, 'price_outlier');
  });

  it('aprova SKUs equivalentes plausíveis e valida coerência catálogo-cupom', () => {
    const validMatch = isPlausibleEquivalentSku(
      { descricao: 'REFRIGERANTE COCA COLA 2L', price: 10.5 },
      { descricao: 'REFRIGERANTE GUARANA ANTARCTICA 2L', price: 8.9 },
    );
    assert.equal(validMatch.plausible, true);
    assert.equal(validMatch.lock_triggered, null);

    const incoherentCatalog = isGlobalCatalogEntryCoherentWithReceiptItem({
      receiptDescription: 'CHA PRONTO MATTE LEAO 1,5L',
      catalogDescription: 'CERVEJA SKOL PILSEN LATA 350ML',
    });
    assert.equal(incoherentCatalog.coherent, false);

    const coherentCatalog = isGlobalCatalogEntryCoherentWithReceiptItem({
      receiptDescription: 'QUEIJO MUSSARELA FATIADO 200G',
      catalogDescription: 'Queijo Mussarela Fatiado Presidente 200g',
    });
    assert.equal(coherentCatalog.coherent, true);
  });
});
