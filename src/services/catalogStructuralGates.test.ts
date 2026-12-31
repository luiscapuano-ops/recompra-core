import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  evaluateSupermarketScopeGate,
  isLowConfidenceFallbackSource,
  isMultiProductBundle,
  resolveActiveEanMappingProductTypeKey,
  validateSkuTaxonomyCoherence,
  validateStoreLookupSemanticCoherence,
} from '../engines/catalogQualityGates.ts';
import {
  evaluateCatalogSkuHealth,
  type TaxonomyNodeHealthRef,
} from '../engines/catalogSanitization.ts';
import { inferPhysicalTaxonomySpecForNode } from '../engines/taxonomyPhysicalConsumption.ts';
import { validateGeminiSuggestionStrict } from '../engines/curationAiSuggester.ts';
import {
  absorbOrphanHistoricalItemsToCatalog,
  classifyItemToOfficialTaxonomy,
  InMemoryOrphanCatalogAbsorptionStore,
} from './orphanCatalogAbsorptionService.ts';
import {
  InMemoryProductSimilarityGraphStore,
  isCompositeKitProduct,
  rebuildProductSimilarityGraph,
} from './productSimilarityGraphService.ts';
import {
  getQuoteTaxonomyCandidates,
  type QuoteCandidatesDataSnapshot,
  type QuoteTaxonomyCandidatesStore,
} from './quoteTaxonomyCandidatesService.ts';
import {
  computePriceQuartilesFromSamples,
  isNonLiquidVolumeDisallowedNode,
  resolveTaxonomyReferencePriceScaleFactor,
} from './taxonomyCommercialEnricher.ts';

class StaticQuoteSnapshotStore implements QuoteTaxonomyCandidatesStore {
  private readonly snapshot: QuoteCandidatesDataSnapshot;

  constructor(snapshot: QuoteCandidatesDataSnapshot) {
    this.snapshot = snapshot;
  }

  async loadSnapshot(): Promise<QuoteCandidatesDataSnapshot> {
    return this.snapshot;
  }
}

describe('Portão 1 — Escopo por NCM e Domínio de Supermercado', () => {
  it('bloqueia capítulos/prefixos NCM fora de supermercado e conflitos cosméticos NCM 33* em alimentos', () => {
    // Vestuário/têxtil (61*, 62*, 63*)
    const shirt = evaluateSupermarketScopeGate({
      ncm: '61091000',
      description: 'CAMISA MASCULINA TAMANHO G',
    });
    assert.equal(shirt.in_scope, false);
    assert.equal(shirt.catalog_status, 'out_of_scope');
    assert.equal(shirt.excluded_from_supermarket, true);
    assert.equal(shirt.needs_review, false);

    const hammock = evaluateSupermarketScopeGate({
      ncm: '63049200',
      description: 'REDE DE DESCANSO DE LUXO AZUL MARINHO',
      productTypeKey: 'queijos__queijo_azul',
    });
    assert.equal(hammock.in_scope, false);
    assert.equal(hammock.reason_code, 'ncm_apparel_textile');

    // Aviamentos / armarinho (58*)
    const ribbon = evaluateSupermarketScopeGate({
      ncm: '58063200',
      description: 'FITA CETIM VERMELHA 10M',
    });
    assert.equal(ribbon.in_scope, false);
    assert.equal(ribbon.reason_code, 'ncm_haberdashery_ribbon');

    // Papelaria / fotografia / impressão (4811*, 49*, 37*) vs. papel sanitário legítimo (4818*)
    const photoPaper = evaluateSupermarketScopeGate({
      ncm: '48115123',
      description: 'FOTO PAPEL IMPRESSAO C/100',
    });
    assert.equal(photoPaper.in_scope, false);
    assert.equal(photoPaper.reason_code, 'ncm_stationery_photo_print');

    const toiletPaper = evaluateSupermarketScopeGate({
      ncm: '48181000',
      description: 'PAPEL HIGIENICO FOLHA DUPLA 12 ROLOS',
      productTypeKey: 'papeis_sanitarios__papel_higienico',
    });
    assert.equal(toiletPaper.in_scope, true);

    // Eletrônicos / ferragens / auto (84*, 85*, 87*)
    const hardware = evaluateSupermarketScopeGate({
      ncm: '85044010',
      description: 'CARREGADOR USB RAPIDO',
    });
    assert.equal(hardware.in_scope, false);
    assert.equal(hardware.reason_code, 'ncm_electronics_hardware_auto');

    // Cosmético corporal / capilar (3304*, 3305*, 3307*) em conflito com categoria alimentar
    const cosmeticAlmondOil = evaluateSupermarketScopeGate({
      ncm: '33072010',
      description: 'OLEO DE AMENDOAS CORPORAL 100ML',
      categoriaMacro: 'Despensa e mercearia',
      subcategoria: 'Óleos e Azeites',
      productTypeKey: 'oleos_e_azeites__oleo_de_soja',
    });
    assert.equal(cosmeticAlmondOil.in_scope, false);
    assert.equal(cosmeticAlmondOil.reason_code, 'ncm_cosmetic_food_conflict');

    // Higiene básica legítima (3305*, 3306*, 3307*) permanece em escopo
    const basicDeodorant = evaluateSupermarketScopeGate({
      ncm: '33072010',
      description: 'DEO AERO ANTITRANSPIRANTE 150ML',
      categoriaMacro: 'Higiene e cuidados pessoais',
      subcategoria: 'Desodorantes',
      productTypeKey: 'desodorantes__desodorante_aerosol',
    });
    assert.equal(basicDeodorant.in_scope, true);
  });
});

describe('Portão 2 — Detector Estrutural de Kits, Cestas e Bundles Multi-Produto', () => {
  it('detecta kits, cestas, combos e bundles A + B protegendo marca Kit Kat e fortificantes nutricionais', () => {
    assert.equal(isMultiProductBundle('Kit Churrasco Carnes Nobres'), true);
    assert.equal(isMultiProductBundle('Cesta Hortifruti Pequena - 11 itens'), true);
    assert.equal(isMultiProductBundle('Combo: 3 Margarinas Cremosas 500g'), true);
    assert.equal(
      isMultiProductBundle('Queijo Gorgonzola 100g + Vinho Tinto Porto 750ml'),
      true,
    );
    assert.equal(
      isMultiProductBundle('Shampoo Hidratação 400ml + Condicionador 200ml'),
      true,
    );

    // Falsos positivos que DEVEM continuar unitários (is_bundle = false)
    assert.equal(isMultiProductBundle('Chocolate Kit Kat 4 Fingers ao Leite 41,5g'), false);
    assert.equal(isMultiProductBundle('Chocolate KitKat Branco 41,5g'), false);
    assert.equal(isMultiProductBundle('Suplemento Vitamina C + Zinco 30 Comprimidos'), false);
    assert.equal(isMultiProductBundle('Amaciante Concentrado 1,7L + Maciez + Perfume'), false);
    assert.equal(isCompositeKitProduct({ clean_display_name: 'Chocolate Kit Kat 41,5g' }), false);
  });
});

describe('Portão 3 — Fim de Promoção Forçada em deterministic_orphan_fallback e Guarda de ean_mappings', () => {
  it('nunca promove deterministic_orphan_fallback a ready, bloqueia vizinhos semânticos errados e ignora chaves legadas em ean_mappings', async () => {
    assert.equal(isLowConfidenceFallbackSource('deterministic_orphan_fallback', null), true);
    assert.equal(isLowConfidenceFallbackSource(null, 'motor2a_fallback'), true);
    assert.equal(isLowConfidenceFallbackSource('gemini_layer1', 'layer1_gemini_ai'), false);

    const activeMap = new Map<string, TaxonomyNodeHealthRef>([
      [
        'frutas__pera',
        {
          product_type_key: 'frutas__pera',
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Frutas',
          produto_generico: 'Pera',
          onde_guardamos_efetivo: 'Geladeira',
          dimensional_profile: { unit: 'kg', price_basis: 'PER_WEIGHT' },
        },
      ],
    ]);

    // Item com deterministic_orphan_fallback jamais pode ficar ready
    const fallbackHealth = evaluateCatalogSkuHealth(
      {
        id: 'sku_fallback_1',
        descricao_original: 'PERA WILLIAMS KG',
        clean_display_name: 'Pera Williams',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        produto_generico: 'Pera',
        product_type_key: 'frutas__pera',
        onde_guardamos_efetivo: 'Geladeira',
        taxonomy_source: 'deterministic_orphan_fallback',
      },
      activeMap,
    );
    assert.equal(fallbackHealth.catalog_status, 'pending');

    // Absorção de órfão sem IA cai em deterministic_fallback -> grava pending + needs_review: true
    const orphanStore = new InMemoryOrphanCatalogAbsorptionStore({
      taxonomyNodes: [
        {
          product_type_key: 'frutas__pera',
          product_type_label: 'Pera',
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Frutas',
          produto_generico: 'Pera',
          onde_guardamos_efetivo: 'Geladeira',
        },
      ],
      historicalItems: [
        {
          source: 'user_compras',
          sourceDocId: 'c1__0',
          uid: 'u1',
          raw: {
            descricao_original: 'MORANGO BANDEJA 250G',
            unidade: 'UN',
          },
        },
      ],
    });
    await absorbOrphanHistoricalItemsToCatalog(
      { dryRun: false, useAiClassification: false },
      { store: orphanStore },
    );
    const absorbedStrawberry = orphanStore.catalogDocs.get('SKU_MORANGOBANDEJA250G');
    assert.ok(absorbedStrawberry);
    assert.equal(absorbedStrawberry.catalog_status, 'pending');
    assert.equal(absorbedStrawberry.needs_review, true);
    assert.equal(absorbedStrawberry.needs_curation, true);
    assert.notEqual(absorbedStrawberry.product_type_key, 'frutas__pera');

    // Colisões conceituais de vizinhança e formato
    assert.equal(
      validateSkuTaxonomyCoherence({
        description: 'CHA CAMOMILA SACHE 15G',
        ncm: '09021000',
        productTypeKey: 'cafes__cafe_torrado_e_moido',
        categoriaMacro: 'Padaria e café da manhã',
      }).coherent,
      false,
    );
    assert.equal(
      validateSkuTaxonomyCoherence({
        description: 'SARDINHA EM OLEO LATA 125G',
        ncm: '16041310',
        productTypeKey: 'conservas_de_pescados__atum_em_conserva',
        categoriaMacro: 'Despensa e mercearia',
      }).coherent,
      false,
    );
    assert.equal(
      validateSkuTaxonomyCoherence({
        description: 'QUEIJO BRIE FRANCES 125G',
        productTypeKey: 'queijos__queijo_azul',
        categoriaMacro: 'Frios e laticínios',
      }).coherent,
      false,
    );
    assert.equal(
      validateSkuTaxonomyCoherence({
        description: 'BATATA CHIPS ONDULADA 100G',
        productTypeKey: 'biscoitos_e_snacks__batata_palha',
        categoriaMacro: 'Despensa e mercearia',
      }).coherent,
      false,
    );
    assert.equal(
      validateSkuTaxonomyCoherence({
        description: 'AGUA TONICA LATA 350ML',
        productTypeKey: 'frutas__pera',
        categoriaMacro: 'Hortifrúti',
      }).coherent,
      false,
    );

    // Guarda de ean_mappings: ignora product_type_key legado inexistente na product_taxonomy ativa
    const activeKeys = new Set(['leites__leite_integral', 'queijos__queijo_parmesao']);
    assert.equal(
      resolveActiveEanMappingProductTypeKey({ product_type_key: 'leites__leite' }, activeKeys),
      null,
    );
    assert.equal(
      resolveActiveEanMappingProductTypeKey(
        { product_type_key: 'leites__leite_integral' },
        activeKeys,
      ),
      'leites__leite_integral',
    );
  });
});

describe('Portão 4 — Trava de Coerência Semântica no Enriquecimento store_lookup', () => {
  it('rejeita colisão de domínio, inversão de atributos críticos e troca silenciosa de marca conhecida', () => {
    // 1. Colisão de domínio: sabão em pó vs. alimento/açaí
    const soapVsAcai = validateStoreLookupSemanticCoherence({
      originalDescription: 'SABAO EM PO LAVA ROUPAS 1.6KG',
      categoriaMacro: 'Limpeza e lavanderia',
      candidateName: 'Açaí Tradicional com Guaraná Pote 1,5L',
      candidateCategoryPath: 'Congelados > Sorvetes e Açaí',
    });
    assert.equal(soapVsAcai.coherent, false);
    assert.equal(soapVsAcai.lock_triggered, 'domain_mismatch');

    // 2a. Inversão com gás <-> sem gás
    const gasFlip = validateStoreLookupSemanticCoherence({
      originalDescription: 'AGUA MINERAL COM GAS 500ML',
      productTypeKey: 'aguas__agua_mineral_com_gas',
      candidateName: 'Água Mineral Natural Sem Gás 500ml',
    });
    assert.equal(gasFlip.coherent, false);
    assert.equal(gasFlip.lock_triggered, 'critical_attribute_mismatch');

    // 2b. Inversão zero açúcar <-> normal
    const sugarFlip = validateStoreLookupSemanticCoherence({
      originalDescription: 'REFRIGERANTE COLA ZERO ACUCAR 2L',
      candidateName: 'Refrigerante Cola Tradicional Garrafa 2L',
    });
    assert.equal(sugarFlip.coherent, false);
    assert.equal(sugarFlip.lock_triggered, 'critical_attribute_mismatch');

    // 2c. Inversão sem lactose <-> regular
    const lactoseFlip = validateStoreLookupSemanticCoherence({
      originalDescription: 'LEITE UHT ZERO LACTOSE 1L',
      candidateName: 'Leite UHT Integral 1L',
    });
    assert.equal(lactoseFlip.coherent, false);
    assert.equal(lactoseFlip.lock_triggered, 'critical_attribute_mismatch');

    // 2d. Inversão em pó <-> líquido
    const stateFlip = validateStoreLookupSemanticCoherence({
      originalDescription: 'SABAO EM PO CAIXA 1.6KG',
      candidateName: 'Lava Roupas Líquido Frasco 1,5L',
    });
    assert.equal(stateFlip.coherent, false);
    assert.equal(stateFlip.lock_triggered, 'critical_attribute_mismatch');

    // 2e. Unitário <-> Kit/Bundle
    const kitFlip = validateStoreLookupSemanticCoherence({
      originalDescription: 'REFRIGERANTE GUARANA 2L',
      candidateName: 'Kit Refrigerante Guaraná 2L + Pipoca',
    });
    assert.equal(kitFlip.coherent, false);
    assert.equal(kitFlip.lock_triggered, 'bundle_unitary_mismatch');

    // 3. Proteção de marca conhecida: Scala nunca pode ser trocada por Kitchen
    const brandFlip = validateStoreLookupSemanticCoherence({
      originalDescription: 'TOALHA PAPEL SCALA 120 FOLHAS',
      candidateName: 'Toalha de Papel Branca KITCHEN 120 Folhas',
      candidateBrand: 'Kitchen',
    });
    assert.equal(brandFlip.coherent, false);
    assert.equal(brandFlip.lock_triggered, 'known_brand_mismatch');
    assert.equal(brandFlip.detectedOriginalBrand, 'SCALA');

    // Match legítimo da mesma marca e atributos continua aprovado
    const validMatch = validateStoreLookupSemanticCoherence({
      originalDescription: 'TOALHA PAPEL SCALA 120 FOLHAS',
      candidateName: 'Toalha de Papel Folha Dupla Scala Pacote 2 Rolos 120 Folhas',
      candidateBrand: 'Scala',
    });
    assert.equal(validMatch.coherent, true);
  });
});

describe('Bloco 5 — Isolamento em Cotação, Grafo, Mediana [0.5x..2.0x] e Formas Físicas da Taxonomia', () => {
  it('exclui SKUs out_of_scope, pending e is_bundle de POST /api/quote/taxonomy-candidates e de product_similarity_edges', async () => {
    const quoteStore = new StaticQuoteSnapshotStore({
      taxonomyNodes: [
        {
          id: 'oleos_e_azeites__azeite_de_oliva',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          produto_generico: 'Azeite de Oliva',
          product_type_label: 'Azeite de Oliva',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Óleos e Azeites',
          onde_guardamos_efetivo: 'Despensa/Armário',
          active: true,
          per_capita_daily_consumption: 0.0033,
          consumption_base_unit: 'l',
          dimensional_profile: {
            price_basis: 'PER_VOLUME',
            unit: 'L',
            typical_net_quantity_base: 0.5,
            base_unit: 'l',
          },
        },
      ],
      catalogDocs: [
        {
          id: 'unitary_ready_1',
          ean: '7890000000019',
          clean_display_name: 'Azeite Extra Virgem Clássico 500ml',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'ready',
          is_bundle: false,
        },
        {
          id: 'cosmetic_out_of_scope',
          ean: '7890000000026',
          clean_display_name: 'Óleo Corporal de Amêndoas 100ml',
          ncm: '33072010',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'out_of_scope',
          excluded_from_supermarket: true,
        },
        {
          id: 'bundle_kit_azeite',
          ean: '7890000000033',
          clean_display_name: 'Kit Azeite 500ml + Vinagre Balsâmico 250ml',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'ready',
          is_bundle: true,
        },
        {
          id: 'orphan_fallback_pending',
          ean: '7890000000040',
          clean_display_name: 'Óleo Especial Importado 500ml',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'pending',
          taxonomy_source: 'deterministic_orphan_fallback',
        },
      ],
      similarityEdges: [],
      deparaRecords: [],
      marketOffers: [],
    });

    const quoteRes = await getQuoteTaxonomyCandidates(
      {
        cep: '04543-011',
        items: [{ product_type_key: 'oleos_e_azeites__azeite_de_oliva' }],
      },
      { store: quoteStore },
    );
    const candidates =
      quoteRes.results_by_key['oleos_e_azeites__azeite_de_oliva']?.candidates ?? [];
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.product_id, 'unitary_ready_1');

    // Grafo de similaridade também exclui out_of_scope e is_bundle
    const graphStore = new InMemoryProductSimilarityGraphStore({
      activeTaxonomyKeys: ['oleos_e_azeites__azeite_de_oliva'],
      catalog: [
        {
          id: 'unitary_ready_1',
          clean_display_name: 'Azeite Extra Virgem Marca A 500ml',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'ready',
          is_bundle: false,
        },
        {
          id: 'unitary_ready_2',
          clean_display_name: 'Azeite Extra Virgem Marca B 500ml',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'ready',
          is_bundle: false,
        },
        {
          id: 'cosmetic_out_of_scope',
          clean_display_name: 'Óleo Capilar Tratamento 100ml',
          ncm: '33059000',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'out_of_scope',
          excluded_from_supermarket: true,
        },
        {
          id: 'bundle_kit_azeite',
          clean_display_name: 'Kit Azeite 500ml + Queijo Parmesão 200g',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'ready',
          is_bundle: true,
        },
      ],
    });

    const rebuild = await rebuildProductSimilarityGraph({ dryRun: false }, { store: graphStore });
    assert.equal(rebuild.eligible_products, 2);
    assert.equal(rebuild.skipped_not_ready, 1);
    assert.equal(rebuild.skipped_composite_kit, 1);
  });

  it('filtra reference_price_median estritamente em [0.5x .. 2.0x] de typical_net_quantity_base e corrige formas físicas de chás prontos e snacks', () => {
    const dogFoodSpec = {
      base_unit: 'kg' as const,
      typical_net_quantity_base: 3.0,
      expected_price_basis: 'PER_WEIGHT',
    };

    // Sachê 85g (0.085 / 3.0 = 0.028x < 0.5x) -> estritamente rejeitado (null)
    assert.equal(
      resolveTaxonomyReferencePriceScaleFactor(
        {
          clean_display_name: 'Ração Úmida Cães Adultos Sachê 85g',
          catalog_status: 'ready',
          is_bundle: false,
        },
        dogFoodSpec,
      ),
      null,
    );

    // Saco 15kg atacado (15 / 3.0 = 5.0x > 2.0x) -> estritamente rejeitado (null)
    assert.equal(
      resolveTaxonomyReferencePriceScaleFactor(
        {
          clean_display_name: 'Ração Seca Cães Adultos Saco 15kg',
          catalog_status: 'ready',
          is_bundle: false,
        },
        dogFoodSpec,
      ),
      null,
    );

    // Kit/bundle mesmo dentro de 3kg -> estritamente rejeitado (null)
    assert.equal(
      resolveTaxonomyReferencePriceScaleFactor(
        {
          clean_display_name: 'Kit Ração Seca Cães 3kg + Petisco',
          catalog_status: 'ready',
          is_bundle: true,
        },
        dogFoodSpec,
      ),
      null,
    );

    // Pacote 3kg (1.0x) e pacote 2kg (0.67x dentro de [0.5x .. 2.0x]) -> aceitos e escalados para 3kg
    const scale3kg = resolveTaxonomyReferencePriceScaleFactor(
      {
        clean_display_name: 'Ração Seca Cães Adultos Pacote 3kg',
        catalog_status: 'ready',
        is_bundle: false,
      },
      dogFoodSpec,
    );
    const scale2kg = resolveTaxonomyReferencePriceScaleFactor(
      {
        clean_display_name: 'Ração Seca Cães Adultos Pacote 2kg',
        catalog_status: 'ready',
        is_bundle: false,
      },
      dogFoodSpec,
    );
    assert.equal(scale3kg, 1.0);
    assert.equal(scale2kg, 1.5);

    const quartiles = computePriceQuartilesFromSamples([54.0 * scale3kg!, 38.0 * scale2kg!]);
    assert.equal(quartiles.reference_price_median, 55.5);

    // Chás prontos -> liquid_rtd, 1.0 L (nunca dry_powder_granule / 15 un)
    const greenRtdTea = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'chas_prontos__cha_verde',
      produto_generico: 'Chá Verde Pronto',
      categoria_macro: 'Bebidas',
      subcategoria: 'Chás Prontos',
    });
    assert.equal(greenRtdTea.culinary_form_class, 'liquid_rtd');
    assert.equal(greenRtdTea.base_unit, 'l');
    assert.equal(greenRtdTea.typical_net_quantity_base, 1.0);

    // Snacks ensacados -> 0.10–0.15 kg solid_cut_sliced (nunca 0.5–1.0 kg dry_powder_granule)
    const riceCracker = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'biscoitos_e_snacks__biscoito_de_arroz',
      produto_generico: 'Biscoito de Arroz',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Biscoitos e Snacks',
    });
    assert.equal(riceCracker.culinary_form_class, 'solid_cut_sliced');
    assert.equal(riceCracker.typical_net_quantity_base, 0.1);

    const potatoChips = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'biscoitos_e_snacks__batata_chips',
      produto_generico: 'Batata Chips',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Biscoitos e Snacks',
    });
    assert.equal(potatoChips.culinary_form_class, 'solid_cut_sliced');
    assert.equal(potatoChips.typical_net_quantity_base, 0.12);
  });
});

describe('Bloco 6 — Separação Estrutural de Lava-Louças (Líquido de Pia ≠ Máquina em Pó/Tablete/Cápsula)', () => {
  it('bloqueia mistura em validateSkuTaxonomyCoherence, ajusta física/dimensional e redireciona na IA e absorção de órfãos', async () => {
    // 1. Coerência bloqueia detergente em pó/tablete/máquina no nó líquido de pia e vice-versa
    const powderInLiquid = validateSkuTaxonomyCoherence({
      description: 'DETERGENTE EM PO PARA MAQUINA LAVA LOUCAS 450G',
      productTypeKey: 'lava_loucas__detergente_liquido',
    });
    assert.equal(powderInLiquid.coherent, false);
    assert.equal(powderInLiquid.reason_code, 'dishwasher_machine_in_liquid_detergent');

    const tabletInLiquid = validateSkuTaxonomyCoherence({
      description: 'TABLETE LAVA LOUCAS AUTOMATICA QUANTUM 20UN',
      productTypeKey: 'lava_loucas__detergente_liquido',
    });
    assert.equal(tabletInLiquid.coherent, false);

    const liquidInMachine = validateSkuTaxonomyCoherence({
      description: 'DETERGENTE LIQUIDO NEUTRO 500ML',
      productTypeKey: 'lava_loucas__detergente_para_maquina_de_lavar_loucas',
    });
    assert.equal(liquidInMachine.coherent, false);
    assert.equal(liquidInMachine.reason_code, 'liquid_sink_detergent_in_dishwasher_machine');

    const validSink = validateSkuTaxonomyCoherence({
      description: 'DETERGENTE LAVA LOUCAS NEUTRO 500ML',
      productTypeKey: 'lava_loucas__detergente_liquido',
    });
    assert.equal(validSink.coherent, true);

    // 2. Perfil físico e proibição de PER_VOLUME no nó de máquina de lavar louças
    const machineSpec = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'lava_loucas__detergente_para_maquina_de_lavar_loucas',
      produto_generico: 'Detergente para Máquina de Lavar Louças',
      categoria_macro: 'Limpeza e lavanderia',
      subcategoria: 'Lava-Louças',
    });
    assert.equal(machineSpec.base_unit, 'kg');
    assert.equal(machineSpec.expected_price_basis, 'PER_PACK');
    assert.equal(
      isNonLiquidVolumeDisallowedNode({
        product_type_key: 'lava_loucas__detergente_para_maquina_de_lavar_loucas',
        produto_generico: 'Detergente para Máquina de Lavar Louças',
        categoria_macro: 'Limpeza e lavanderia',
        subcategoria: 'Lava-Louças',
      }),
      true,
    );
    assert.equal(
      isNonLiquidVolumeDisallowedNode({
        product_type_key: 'lava_loucas__detergente_liquido',
        produto_generico: 'Detergente Líquido',
        categoria_macro: 'Limpeza e lavanderia',
        subcategoria: 'Lava-Louças',
      }),
      false,
    );

    // 3. validateGeminiSuggestionStrict + classifyItemToOfficialTaxonomy redirecionam pó/tablete para máquina
    const whitelist = [
      {
        product_type_key: 'lava_loucas__detergente_liquido',
        categoria_macro: 'Limpeza e lavanderia',
        subcategoria: 'Lava-Louças',
        produto_generico: 'Detergente Líquido',
        product_type_label: 'Detergente Líquido',
        onde_guardamos_efetivo: 'Área de serviço',
        active: true,
      },
      {
        product_type_key: 'lava_loucas__detergente_para_maquina_de_lavar_loucas',
        categoria_macro: 'Limpeza e lavanderia',
        subcategoria: 'Lava-Louças',
        produto_generico: 'Detergente para Máquina de Lavar Louças',
        product_type_label: 'Detergente para Máquina de Lavar Louças',
        onde_guardamos_efetivo: 'Área de serviço',
        active: true,
      },
    ];

    const testSubcategoriesByMacro = {
      Bebidas: [],
      'Carnes, aves e pescados': [],
      'Casa e utilidades': [],
      'Congelados e pratos prontos': [],
      'Despensa e mercearia': [],
      'Frios e laticínios': [],
      'Higiene e beleza': [],
      Hortifrúti: [],
      'Limpeza e lavanderia': ['Lava-Louças'],
      'Padaria e café da manhã': [],
      Pet: [],
    };

    const strictRedirect = validateGeminiSuggestionStrict(
      {
        categoria_macro: 'Limpeza e lavanderia',
        subcategoria: 'Lava-Louças',
        produto_generico: 'Detergente Líquido',
        product_type_key: 'lava_loucas__detergente_liquido',
        product_type_label: 'Detergente Líquido',
        onde_guardamos_efetivo: 'Área de serviço',
        clean_display_name: 'Detergente Pó Máquina Lava-Louças 1kg',
      },
      {
        id: 'sku_powder_machine',
        descricao_original: 'DETERGENTE PO MAQUINA LAVA LOUCAS 1KG',
        activeTaxonomyNodes: whitelist,
        subcategoriesByMacro: testSubcategoriesByMacro,
      },
    );
    assert.equal(
      strictRedirect?.product_type_key,
      'lava_loucas__detergente_para_maquina_de_lavar_loucas',
    );

    const taxonomyByKey = new Map(whitelist.map((n) => [n.product_type_key, n]));
    const classified = await classifyItemToOfficialTaxonomy(
      {
        gtin: null,
        compactKey: 'det_po_maq_450g',
        descricaoOriginal: 'DETERGENTE EM PO PARA MAQUINA LAVA LOUCAS 450G',
        existingProductTypeKey: 'lava_loucas__detergente_liquido',
      },
      {
        taxonomyList: whitelist,
        taxonomyByKey,
        officialKeys: whitelist.map((n) => n.product_type_key),
        subcategoriesByMacro: testSubcategoriesByMacro,
        useAiClassification: false,
      },
    );
    assert.equal(
      classified.product_type_key,
      'lava_loucas__detergente_para_maquina_de_lavar_loucas',
    );
  });
});

