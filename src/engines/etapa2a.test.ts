import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ingestReceiptItem,
  normalizeReceiptText,
  sanitizeSpreadsheetCell,
  stripSefazAndFiscalNoise,
} from './ingestion.ts';
import { resolveProductTaxonomy } from './taxonomy.ts';

describe('Etapa 2A — Motor de Ingestão (src/engines/ingestion.ts)', () => {
  it('higieniza cabeçalhos, rodapés SEFAZ-SP, URLs, chaves de acesso e CNPJs sem fatiar palavras', () => {
    const raw =
      'SEFAZ-SP DANFE NFC-e CNPJ: 12.345.678/0001-99 001 7891000100103 QUEIJO MUSSARELA FATIADO 200G ' +
      'Consulte pela Chave de Acesso em https://www.nfce.fazenda.sp.gov.br/consulta ' +
      '3526 1112 3456 7800 0199 6500 1000 0012 3410 0001 2345 Lei Federal 12.741/2012';

    const cleaned = stripSefazAndFiscalNoise(raw);
    assert.equal(cleaned.includes('SEFAZ'), false);
    assert.equal(cleaned.includes('12.345.678/0001-99'), false);
    assert.equal(cleaned.includes('fazenda.sp.gov.br'), false);

    const result = ingestReceiptItem({
      descricao_raw: raw,
      cnpj_emissor: '12.345.678/0001-99',
      unidade_raw: 'GR',
      quantidade: 1,
    });

    assert.equal(result.descartado_como_ruido, false);
    assert.equal(result.descricao_normalizada_salva, 'QUEIJO MUSSARELA FATIADO 200 g');
    assert.equal(result.chave_compacta_descricao, 'queijo_mussarela_fatiado_200_g');
    assert.equal(
      result.chave_store_scoped,
      'cnpj_12345678000199::queijo_mussarela_fatiado_200_g',
    );
    assert.deepEqual(result.abreviacoes_expandidas, ['NUMERIC_UNIT_SPACING']);
  });

  it('marca linhas puramente institucionais da SEFAZ-SP como ruído descartado', () => {
    const result = ingestReceiptItem({
      descricao_raw:
        'DOCUMENTO AUXILIAR DA NOTA FISCAL DE CONSUMIDOR ELETRONICA - CNPJ 47.508.411/0001-56 - CONSUMIDOR NAO IDENTIFICADO',
    });

    assert.equal(result.descartado_como_ruido, true);
    assert.equal(result.descricao_normalizada_salva, '');
  });

  it('normaliza apenas espaços e unidades numéricas explícitas (ignorando 18G/23G PROT) sem fatiar palavras ou marcas', () => {
    assert.equal(normalizeReceiptText('  IOGURTE   NATURAL   170G  '), 'IOGURTE NATURAL 170 g');
    assert.equal(normalizeReceiptText('BEBIDA PROTEICA 250ML 18G PROT'), 'BEBIDA PROTEICA 250 ml 18G PROT');
    assert.equal(
      normalizeReceiptText('YOPRO CHOCOLATE 250ML 23G PROTEINAS'),
      'YOPRO CHOCOLATE 250 ml 23G PROTEINAS',
    );
    assert.equal(normalizeReceiptText('LEITE INTEGRAL PARMALAT 1L'), 'LEITE INTEGRAL PARMALAT 1 l');
    // Jamais fatia tokens colados no meio de palavras/marcas
    assert.equal(
      normalizeReceiptText('LEITELVPARMALAT1LDESNATADO'),
      'LEITELVPARMALAT1LDESNATADO',
    );

    const proteinDrink = ingestReceiptItem({
      descricao_raw: 'YOPRO BEBIDA PROTEICA 250ML 18G PROT',
    });
    assert.equal(proteinDrink.descricao_normalizada_salva, 'YOPRO BEBIDA PROTEICA 250 ml 18G PROT');
    assert.equal(proteinDrink.embalagem.unidade, 'ML');
    assert.equal(proteinDrink.embalagem.peso_ou_volume_unitario, 250);

    const cases = [
      {
        raw: 'CERVEJA HEINEKEN 6X350ML',
        expected: 'CERVEJA HEINEKEN 6X350ML',
        multipack: true,
        qty: 6,
        totalMl: 2100,
      },
      {
        raw: 'REFRIGERANTE COCA COLA ZERO 2L',
        expected: 'REFRIGERANTE COCA COLA ZERO 2 l',
        multipack: false,
        qty: 1,
        totalMl: 2000,
      },
      {
        raw: 'BISCOITO CREAM CRACKER 200G',
        expected: 'BISCOITO CREAM CRACKER 200 g',
        multipack: false,
        qty: 1,
        totalMl: 200,
      },
      {
        raw: 'CREME DENTAL COLGATE TOTAL 12 90G',
        expected: 'CREME DENTAL COLGATE TOTAL 12 90 g',
        multipack: false,
        qty: 1,
        totalMl: 90,
      },
    ];

    for (const testCase of cases) {
      const result = ingestReceiptItem({ descricao_raw: testCase.raw });
      assert.equal(result.descricao_normalizada_salva, testCase.expected);
      assert.equal(result.embalagem.multipack.is_multipack, testCase.multipack);
      assert.equal(result.embalagem.multipack.pack_quantity, testCase.qty);
      assert.equal(result.embalagem.multipack.total_normalized_quantity, testCase.totalMl);
    }
  });

  it('sanitiza strings contra injeção de fórmulas em planilhas (=, +, -, @, tab/CR)', () => {
    assert.equal(sanitizeSpreadsheetCell('=SUM(A1:A10)'), "'=SUM(A1:A10)");
    assert.equal(sanitizeSpreadsheetCell("+cmd|' /C calc'!A0"), "'+cmd|' /C calc'!A0");
    assert.equal(sanitizeSpreadsheetCell('-2+3*cmd'), "'-2+3*cmd");
    assert.equal(sanitizeSpreadsheetCell('@SUM(1+1)'), "'@SUM(1+1)");
    assert.equal(sanitizeSpreadsheetCell('\t=HYPERLINK("http://x")'), '\'=HYPERLINK("http://x")');
    assert.equal(sanitizeSpreadsheetCell('\r\n+1+1'), "'+1+1");
    assert.equal(sanitizeSpreadsheetCell('ARROZ TIPO 1 5KG'), 'ARROZ TIPO 1 5KG');
  });
});

describe('Etapa 2A — Motor de Taxonomia (src/engines/taxonomy.ts)', () => {
  it('respeita estritamente a precedência: manual_override > catálogo/GTIN > núcleo semântico > curadoria', () => {
    const manualResult = resolveProductTaxonomy({
      item: { descricao_raw: 'CERVEJA HEINEKEN 350ML', ean: '78936683' },
      catalog_reference: {
        source: 'gtin',
        gtin: '78936683',
        categoria_macro: 'Bebidas',
        subcategoria: 'Cervejas',
        produto_generico: 'Cerveja',
        product_type_key: 'cervejas__cerveja',
        product_type_label: 'Cerveja',
      },
      manual_override: {
        manual_override: true,
        categoria_macro: 'Bebidas',
        subcategoria: 'Cervejas Especiais',
        produto_generico: 'Cerveja Long Neck',
        product_type_key: 'cervejas_especiais__cerveja_long_neck',
        product_type_label: 'Cerveja Long Neck',
        onde_guardamos_efetivo: 'Adega / Bar',
      },
    });

    assert.equal(manualResult.source, 'manual_override');
    assert.equal(manualResult.taxonomy.manual_override, true);
    assert.equal(manualResult.taxonomy.product_type_key, 'cervejas_especiais__cerveja_long_neck');
    assert.equal(manualResult.taxonomy.onde_guardamos_efetivo, 'Adega / Bar');

    const catalogResult = resolveProductTaxonomy({
      item: { descricao_raw: 'QUEIJO MUSSARELA FATIADO 200G', gtin: '7891234567890' },
      catalog_reference: {
        source: 'gtin',
        gtin: '7891234567890',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Queijos',
        produto_generico: 'Queijo Mussarela',
        product_type_key: 'queijos__queijo_mussarela',
        product_type_label: 'Queijo Mussarela',
        onde_guardamos_efetivo: 'Geladeira',
      },
    });

    assert.equal(catalogResult.source, 'catalog_gtin_gpc');
    assert.equal(catalogResult.taxonomy.categoria_macro, 'Frios e laticínios');
    assert.equal(catalogResult.taxonomy.product_type_key, 'queijos__queijo_mussarela');
    assert.equal(catalogResult.taxonomy.sku_ean.gtin, '7891234567890');
  });

  it('bloqueia vínculo cruzado antigo: Limão associado a Bebida Proteica', () => {
    const result = resolveProductTaxonomy({
      item: { descricao_raw: 'LIMAO TAHITI KG', unidade_raw: 'KG' },
      catalog_reference: {
        source: 'legacy',
        categoria_macro: 'Bebidas',
        subcategoria: 'Bebidas Proteicas',
        produto_generico: 'Bebida Proteica',
        product_type_key: 'bebidas_proteicas__bebida_proteica',
        product_type_label: 'Bebida Proteica',
      },
    });

    assert.equal(result.source, 'semantic_core');
    assert.equal(result.blocked_cross_links.length, 1);
    assert.equal(result.taxonomy.categoria_macro, 'Hortifrúti');
    assert.equal(result.taxonomy.produto_generico, 'Limão Taiti');
    assert.equal(result.taxonomy.product_type_key, 'frutas_citricas__limao_taiti');
    assert.equal(result.taxonomy.onde_guardamos_efetivo, 'Fruteira');
  });

  it('bloqueia vínculo cruzado antigo: Chá pronto associado a Cerveja', () => {
    const result = resolveProductTaxonomy({
      item: { descricao_raw: 'CHA PRONTO MATTE LEAO LIMAO 1,5L' },
      catalog_reference: {
        source: 'legacy',
        categoria_macro: 'Bebidas',
        subcategoria: 'Cervejas',
        produto_generico: 'Cerveja',
        product_type_key: 'cervejas__cerveja',
        product_type_label: 'Cerveja',
      },
    });

    assert.equal(result.source, 'semantic_core');
    assert.equal(result.blocked_cross_links.length, 1);
    assert.equal(result.taxonomy.subcategoria, 'Chás Prontos');
    assert.equal(result.taxonomy.produto_generico, 'Chá Pronto');
    assert.equal(result.taxonomy.product_type_key, 'chas_prontos__cha_pronto');
  });

  it('bloqueia vínculo cruzado antigo: Refrigerante Zero Açúcar associado a Açúcar', () => {
    const result = resolveProductTaxonomy({
      item: { descricao_raw: 'REFRIGERANTE COCA COLA ZERO ACUCAR 2L' },
      catalog_reference: {
        source: 'legacy',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Açúcares e Adoçantes',
        produto_generico: 'Açúcar',
        product_type_key: 'acucares_e_adocantes__acucar',
        product_type_label: 'Açúcar',
      },
    });

    assert.equal(result.source, 'semantic_core');
    assert.equal(result.blocked_cross_links.length, 1);
    assert.equal(result.taxonomy.categoria_macro, 'Bebidas');
    assert.equal(result.taxonomy.subcategoria, 'Refrigerantes');
    assert.equal(result.taxonomy.produto_generico, 'Refrigerante');
    assert.equal(result.taxonomy.product_type_key, 'refrigerantes__refrigerante');
  });

  it('evita "Não identificado", "Outros" e "curadoria.*": classifica sinais claros e deixa sem match pendente vazio', () => {
    const fromBadCatalog = resolveProductTaxonomy({
      item: { descricao_raw: 'CREME DENTAL COLGATE 90G' },
      catalog_reference: {
        source: 'gpc',
        categoria_macro: 'Outros',
        produto_generico: 'Não identificado',
        product_type_label: 'Não identificado',
      },
    });

    assert.equal(fromBadCatalog.source, 'semantic_core');
    assert.equal(fromBadCatalog.taxonomy.categoria_macro, 'Higiene e beleza');
    assert.equal(fromBadCatalog.taxonomy.produto_generico, 'Creme Dental');
    assert.equal(fromBadCatalog.taxonomy.product_type_key, 'higiene_bucal__creme_dental');
    assert.equal(fromBadCatalog.taxonomy.onde_guardamos_efetivo, 'Banheiro');

    // Granola agora classifica de forma limpa no contrato Mobile
    const granola = resolveProductTaxonomy({
      item: { descricao_raw: 'GRANOLA ARTESANAL MEL 250G' },
    });
    assert.equal(granola.source, 'semantic_core');
    assert.equal(granola.needs_curation, false);
    assert.equal(granola.taxonomy.categoria_macro, 'Padaria e café da manhã');
    assert.equal(granola.taxonomy.subcategoria, 'Matinais');
    assert.equal(granola.taxonomy.produto_generico, 'Granola');
    assert.equal(granola.taxonomy.product_type_key, 'matinais__granola');

    // Item sem match fica pendente com campos vazios (sem Outros e sem curadoria.*)
    const pendingItem = resolveProductTaxonomy({
      item: { descricao_raw: 'ITEM CODIGO INTERNO ZZZ 9988' },
    });
    assert.equal(pendingItem.source, 'curation_fallback');
    assert.equal(pendingItem.needs_curation, true);
    assert.equal(pendingItem.taxonomy.categoria_macro, '');
    assert.equal(pendingItem.taxonomy.subcategoria, '');
    assert.equal(pendingItem.taxonomy.produto_generico, '');
    assert.equal(pendingItem.taxonomy.product_type_key, '');
    assert.equal(pendingItem.taxonomy.onde_guardamos_efetivo, '');

    const pureNoise = resolveProductTaxonomy({
      item: { descricao_raw: 'SEFAZ-SP CNPJ 12.345.678/0001-99 DANFE NFC-e' },
    });
    assert.equal(pureNoise.source, 'curation_fallback');
    assert.equal(pureNoise.needs_curation, true);
    assert.equal(pureNoise.taxonomy.categoria_macro, '');
    assert.equal(pureNoise.taxonomy.product_type_key, '');
  });

  it('diferencia bebida proteica sabor limão de limão in natura sem falso bloqueio', () => {
    const proteinDrink = resolveProductTaxonomy({
      item: { descricao_raw: 'BEBIDA PROTEICA WHEY LIMAO 250ML 18G PROT' },
      catalog_reference: {
        source: 'gtin',
        gtin: '7899999999999',
        categoria_macro: 'Bebidas',
        subcategoria: 'Bebidas Proteicas',
        produto_generico: 'Bebida Proteica',
        product_type_key: 'bebidas_proteicas__bebida_proteica',
        product_type_label: 'Bebida Proteica',
        onde_guardamos_efetivo: 'Geladeira',
      },
    });

    assert.equal(proteinDrink.source, 'catalog_gtin_gpc');
    assert.equal(proteinDrink.blocked_cross_links.length, 0);
    assert.equal(proteinDrink.taxonomy.produto_generico, 'Bebida Proteica');
    assert.equal(proteinDrink.taxonomy.product_type_key, 'bebidas_proteicas__bebida_proteica');
  });

  it('detecta multipack por contagem (C/12) preservando texto sem expansão artificial', () => {
    const packResult = ingestReceiptItem({
      descricao_raw: 'PAPEL HIGIENICO NEVE FOLHA DUPLA C/12',
      unidade_raw: 'UN',
      store_id: 'Mercado Central',
    });

    assert.equal(packResult.descricao_normalizada_salva, 'PAPEL HIGIENICO NEVE FOLHA DUPLA C/12');
    assert.equal(packResult.embalagem.unidade, 'UN');
    assert.equal(packResult.embalagem.multipack.is_multipack, true);
    assert.equal(packResult.embalagem.multipack.pack_quantity, 12);
    assert.equal(
      packResult.chave_store_scoped,
      'store_mercado_central::papel_higienico_neve_folha_dupla_c_12',
    );
  });
});
