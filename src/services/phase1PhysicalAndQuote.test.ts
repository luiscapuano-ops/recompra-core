import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import {
  computePhysicalHouseholdBasalCycle,
  inferPhysicalTaxonomySpecForNode,
} from '../engines/taxonomyPhysicalConsumption.ts';
import { executeRecalculateUser, InMemoryRecalculateUserStore } from '../functions/recalculateUser.ts';
import { createQuoteRouter } from '../functions/quoteRoutes.ts';
import { parseHouseholdBasalProfile } from './householdBasalProfileService.ts';
import {
  getQuoteTaxonomyCandidates,
  type QuoteCandidatesDataSnapshot,
  type QuoteTaxonomyCandidatesStore,
} from './quoteTaxonomyCandidatesService.ts';
import {
  computeStoreSkuPriceQuartilesByTaxonomyKey,
  extractCatalogSkuPackSpec,
  isUnitPricePhysicallyPlausibleForNode,
} from './taxonomyCommercialEnricher.ts';

class InMemoryQuoteCandidatesStore implements QuoteTaxonomyCandidatesStore {
  private readonly snapshot: QuoteCandidatesDataSnapshot;

  constructor(snapshot: QuoteCandidatesDataSnapshot) {
    this.snapshot = snapshot;
  }

  async loadSnapshot(): Promise<QuoteCandidatesDataSnapshot> {
    return this.snapshot;
  }
}

describe('Fase 1 — Modelo Físico Universal de Consumo Per Capita Diário', () => {
  it('escala proporcionalmente o ciclo para 1 adulto, casal (2 adultos) e família de 4 pessoas (2 adultos + 2 crianças)', () => {
    const oliveOilSpec = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'oleos_e_azeites__azeite_de_oliva',
      produto_generico: 'Azeite de Oliva',
      categoria_macro: 'Mercearia e despensa',
      subcategoria: 'Óleos e Azeites',
    });

    assert.equal(oliveOilSpec.base_unit, 'l');
    assert.equal(oliveOilSpec.typical_net_quantity_base, 0.5);
    assert.equal(oliveOilSpec.per_capita_daily_consumption, 0.0033);

    const soloProfile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      answers: { adultMen: 1, adultWomen: 0, children: 0, babies: 0, kitchenUsage: 'medium' },
      basalCartItems: [],
    })!;
    const coupleProfile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      answers: { adultMen: 1, adultWomen: 1, children: 0, babies: 0, kitchenUsage: 'medium' },
      basalCartItems: [],
    })!;
    const family4Profile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      answers: { adultMen: 1, adultWomen: 1, children: 2, babies: 0, kitchenUsage: 'medium' },
      basalCartItems: [],
    })!;

    const soloCycle = computePhysicalHouseholdBasalCycle({
      spec: oliveOilSpec,
      composition: soloProfile.summary.composition,
      kitchenUsage: soloProfile.summary.kitchen_usage,
      itemRulerRating: 2,
    });
    const coupleCycle = computePhysicalHouseholdBasalCycle({
      spec: oliveOilSpec,
      composition: coupleProfile.summary.composition,
      kitchenUsage: coupleProfile.summary.kitchen_usage,
      itemRulerRating: 2,
    });
    const familyCycle = computePhysicalHouseholdBasalCycle({
      spec: oliveOilSpec,
      composition: family4Profile.summary.composition,
      kitchenUsage: family4Profile.summary.kitchen_usage,
      itemRulerRating: 2,
    });

    // 1 adulto (~152d) > casal (~76d) > família 4 pessoas (2 + 2*0.65 = 3.3 consumidores -> ~46d)
    assert.equal(soloCycle.effectiveConsumers, 1);
    assert.equal(coupleCycle.effectiveConsumers, 2);
    assert.equal(familyCycle.effectiveConsumers, 3.3);
    assert.equal(soloCycle.estimatedCycleDays, 152);
    assert.equal(coupleCycle.estimatedCycleDays, 76);
    assert.equal(familyCycle.estimatedCycleDays, 46);
    assert.ok(soloCycle.estimatedCycleDays > coupleCycle.estimatedCycleDays);
    assert.ok(coupleCycle.estimatedCycleDays > familyCycle.estimatedCycleDays);

    // Bebidas alcoólicas e café escalam apenas por adultos (crianças não reduzem o ciclo de vinho)
    const wineSpec = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'vinhos_e_espumantes__vinho_tinto',
      produto_generico: 'Vinho Tinto',
      categoria_macro: 'Bebidas alcoólicas',
      subcategoria: 'Vinhos e Espumantes',
    });
    const coupleWine = computePhysicalHouseholdBasalCycle({
      spec: wineSpec,
      composition: coupleProfile.summary.composition,
      itemRulerRating: 2,
    });
    const familyWine = computePhysicalHouseholdBasalCycle({
      spec: wineSpec,
      composition: family4Profile.summary.composition,
      itemRulerRating: 2,
    });
    assert.equal(coupleWine.effectiveConsumers, 2);
    assert.equal(familyWine.effectiveConsumers, 2);
    assert.equal(coupleWine.estimatedCycleDays, familyWine.estimatedCycleDays);

    // Limpeza doméstica aplica amortecimento sublinear: 1 + 0.55 * (effectiveConsumers - 1)
    const detergentSpec = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'lava_loucas__detergente_liquido',
      produto_generico: 'Detergente Líquido',
      categoria_macro: 'Limpeza e lavanderia',
      subcategoria: 'Lava-louças',
    });
    const soloDetergent = computePhysicalHouseholdBasalCycle({
      spec: detergentSpec,
      composition: soloProfile.summary.composition,
      itemRulerRating: 2,
    });
    const coupleDetergent = computePhysicalHouseholdBasalCycle({
      spec: detergentSpec,
      composition: coupleProfile.summary.composition,
      itemRulerRating: 2,
    });
    assert.equal(soloDetergent.effectiveConsumers, 1);
    assert.equal(coupleDetergent.effectiveConsumers, 1.55);
    assert.ok(soloDetergent.estimatedCycleDays >= 35);
    assert.ok(soloDetergent.estimatedCycleDays > coupleDetergent.estimatedCycleDays);
  });

  it('aplica teto de 21d estritamente nos 4 grupos frescos não congeláveis e permite até 180d em despensa longa', () => {
    const lowConsumptionSolo = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      answers: { adultMen: 1, adultWomen: 0, children: 0, babies: 0, kitchenUsage: 'low' },
      basalCartItems: [],
    })!;

    // 1) Perecível fresco não congelável (ovos, folhosos, frutas, legumes) -> teto estrito de 21 dias
    const freshGroups = [
      {
        product_type_key: 'ovos__ovos_brancos',
        produto_generico: 'Ovos Brancos',
        categoria_macro: 'Ovos',
        subcategoria: 'Ovos',
        per_capita_daily_consumption: 0.01,
        consumption_base_unit: 'un' as const,
        dimensional_profile: {
          price_basis: 'PER_PACK' as const,
          unit: 'un' as const,
          typical_net_quantity_base: 12,
          base_unit: 'un' as const,
        },
      },
      {
        product_type_key: 'folhosos_e_verduras__alface',
        produto_generico: 'Alface',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Folhosos e Verduras',
        per_capita_daily_consumption: 0.01,
        consumption_base_unit: 'un' as const,
        dimensional_profile: {
          price_basis: 'PER_PACK' as const,
          unit: 'un' as const,
          typical_net_quantity_base: 1,
          base_unit: 'un' as const,
        },
      },
      {
        product_type_key: 'frutas__maca',
        produto_generico: 'Maçã',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        per_capita_daily_consumption: 0.01,
        consumption_base_unit: 'kg' as const,
        dimensional_profile: {
          price_basis: 'PER_WEIGHT' as const,
          unit: 'kg' as const,
          typical_net_quantity_base: 1,
          base_unit: 'kg' as const,
        },
      },
      {
        product_type_key: 'legumes__cenoura',
        produto_generico: 'Cenoura',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Legumes',
        per_capita_daily_consumption: 0.01,
        consumption_base_unit: 'kg' as const,
        dimensional_profile: {
          price_basis: 'PER_WEIGHT' as const,
          unit: 'kg' as const,
          typical_net_quantity_base: 1,
          base_unit: 'kg' as const,
        },
      },
    ];

    for (const node of freshGroups) {
      const spec = inferPhysicalTaxonomySpecForNode(node);
      const res = computePhysicalHouseholdBasalCycle({
        spec,
        composition: lowConsumptionSolo.summary.composition,
        kitchenUsage: lowConsumptionSolo.summary.kitchen_usage,
        itemRulerRating: 1,
      });
      assert.equal(res.maxCycleDays, 21, `Esperava teto 21d para ${node.product_type_key}`);
      assert.equal(res.estimatedCycleDays, 21);
      assert.equal(res.shelfLifeCappedAt21d, true);
    }

    // 2) Despensa longa (sal refinado 1kg para 1 adulto que cozinha pouco) -> vai até 180d sem trava de 21d nem 30d
    const saltSpec = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'molhos_e_temperos__sal_refinado',
      produto_generico: 'Sal Refinado',
      categoria_macro: 'Mercearia e despensa',
      subcategoria: 'Molhos e Temperos',
    });
    const saltRes = computePhysicalHouseholdBasalCycle({
      spec: saltSpec,
      composition: lowConsumptionSolo.summary.composition,
      kitchenUsage: lowConsumptionSolo.summary.kitchen_usage,
      itemRulerRating: 2,
    });
    assert.equal(saltRes.maxCycleDays, 180);
    assert.equal(saltRes.estimatedCycleDays, 180);
    assert.equal(saltRes.shelfLifeCappedAt21d, false);

    // 3) Pães, carnes e queijos NÃO sofrem teto biológico de 21d
    const meatSpec = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'carnes_bovinas__alcatra_contrafile',
      produto_generico: 'Alcatra / Contrafilé',
      categoria_macro: 'Açougue e peixaria',
      subcategoria: 'Carnes Bovinas',
      per_capita_daily_consumption: 0.015,
      consumption_base_unit: 'kg',
      dimensional_profile: {
        price_basis: 'PER_WEIGHT',
        unit: 'kg',
        typical_net_quantity_base: 1.0,
        base_unit: 'kg',
      },
    });
    const meatRes = computePhysicalHouseholdBasalCycle({
      spec: meatSpec,
      composition: lowConsumptionSolo.summary.composition,
      kitchenUsage: lowConsumptionSolo.summary.kitchen_usage,
      itemRulerRating: 2,
    });
    assert.equal(meatRes.maxCycleDays, 180);
    assert.ok(meatRes.estimatedCycleDays > 21);
  });

  it('ignora cicloEstimadoDias legado congelado em basalCartItems, mas respeita custom_cycle_days manual em item_preferences', async () => {
    const store = new InMemoryRecalculateUserStore({
      productTaxonomy: [
        {
          id: 'oleos_e_azeites__azeite_de_oliva',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          produto_generico: 'Azeite de Oliva',
          product_type_label: 'Azeite de Oliva',
          categoria_macro: 'Mercearia e despensa',
          subcategoria: 'Óleos e Azeites',
          per_capita_daily_consumption: 0.0033,
          consumption_base_unit: 'l',
          dimensional_profile: {
            price_basis: 'PER_VOLUME',
            unit: 'L',
            typical_net_quantity_base: 0.5,
            base_unit: 'l',
          },
          default_basal_days: 76,
          active: true,
        },
        {
          id: 'molhos_e_temperos__vinagre',
          product_type_key: 'molhos_e_temperos__vinagre',
          produto_generico: 'Vinagre',
          product_type_label: 'Vinagre',
          categoria_macro: 'Mercearia e despensa',
          subcategoria: 'Molhos e Temperos',
          per_capita_daily_consumption: 0.0028,
          consumption_base_unit: 'l',
          dimensional_profile: {
            price_basis: 'PER_VOLUME',
            unit: 'L',
            typical_net_quantity_base: 0.75,
            base_unit: 'l',
          },
          default_basal_days: 134,
          active: true,
        },
      ],
      preferencesByUser: {
        uid_solo_azeite: [
          {
            id: 'molhos_e_temperos__vinagre',
            product_type_key: 'molhos_e_temperos__vinagre',
            custom_cycle_days: 42,
          },
        ],
      },
      householdProfilesByUser: {
        uid_solo_azeite: {
          onboardingVersion: 'v6',
          completedAt: '2026-12-01T10:00:00.000Z',
          basalCalibrationVersion: 'core_pof_v2_calibrated', // mesmo já marcado como calibrado antes!
          answers: {
            adultMen: 1,
            adultWomen: 0,
            children: 0,
            babies: 0,
            kitchenUsage: 'medium',
          },
          basalCartItems: [
            {
              // Legado congelado com cicloEstimadoDias = 30 -> DEVE ser ignorado e recalculado para ~152d!
              product_type_key: 'oleos_e_azeites__azeite_de_oliva',
              produto_generico: 'Azeite de Oliva',
              categoria_macro: 'Mercearia e despensa',
              subcategoria: 'Óleos e Azeites',
              onde_guardamos_efetivo: 'Despensa/Armário',
              cicloEstimadoDias: 30,
              adjustedCycleDays: 30,
              rulerRating: 2,
              dose: 1,
              unit: 'UN',
            },
            {
              // Tem custom_cycle_days = 42 manual em item_preferences -> DEVE respeitar 42d!
              product_type_key: 'molhos_e_temperos__vinagre',
              produto_generico: 'Vinagre',
              categoria_macro: 'Mercearia e despensa',
              subcategoria: 'Molhos e Temperos',
              onde_guardamos_efetivo: 'Despensa/Armário',
              cicloEstimadoDias: 30,
              adjustedCycleDays: 30,
              rulerRating: 2,
              dose: 1,
              unit: 'UN',
            },
          ],
        },
      },
    });

    await executeRecalculateUser(
      { uid: 'uid_solo_azeite', reference_date: '2026-12-17T12:00:00.000Z' },
      store,
    );

    const metrics = store.metricsByUser.get('uid_solo_azeite')!;
    const azeite = metrics.get('oleos_e_azeites__azeite_de_oliva')!;
    assert.ok(azeite);
    assert.equal(azeite.basal_cycle_source, 'product_taxonomy_per_capita');
    assert.equal(azeite.estimated_cycle_days, 152);
    assert.notEqual(azeite.estimated_cycle_days, 30);

    const vinagre = metrics.get('molhos_e_temperos__vinagre')!;
    assert.ok(vinagre);
    assert.equal(vinagre.basal_cycle_source, 'custom_cycle_days');
    assert.equal(vinagre.estimated_cycle_days, 42);
  });
});

describe('Fase 1 — Contrato do Endpoint POST /api/quote/taxonomy-candidates', () => {
  const fixtureStore = new InMemoryQuoteCandidatesStore({
    taxonomyNodes: [
      {
        id: 'oleos_e_azeites__azeite_de_oliva',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        produto_generico: 'Azeite de Oliva',
        product_type_label: 'Azeite de Oliva',
        categoria_macro: 'Mercearia e despensa',
        subcategoria: 'Óleos e Azeites',
        onde_guardamos_efetivo: 'Despensa',
        active: true,
        per_capita_daily_consumption: 0.0033,
        consumption_base_unit: 'l',
        brand_sensitivity: 'high',
        culinary_form_class: 'liquid_rtd',
        reference_price_median: 42.9,
        p25_price: 37.5,
        p75_price: 49.9,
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
        id: '5601234567890',
        ean: '5601234567890',
        clean_display_name: 'Azeite de Oliva Extra Virgem Andorinha 500ml',
        marca: 'Andorinha',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        tamanho: '500ml',
      },
      {
        id: '5601234567999',
        ean: '5601234567999',
        clean_display_name: 'Azeite de Oliva Extra Virgem Gallo 500ml',
        marca: 'Gallo',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        tamanho: '500ml',
      },
      {
        id: '5601234567111',
        ean: '5601234567111',
        clean_display_name: 'Azeite de Oliva Extra Virgem Andorinha 250ml',
        marca: 'Andorinha',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        tamanho: '250ml',
      },
      {
        id: '5601234567222',
        ean: '5601234567222',
        clean_display_name: 'Azeite de Oliva Extra Virgem Borges 500ml',
        marca: 'Borges',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        tamanho: '500ml',
      },
    ],
    similarityEdges: [
      {
        id: 'edge_1',
        source_product_id: '5601234567890',
        target_product_id: '5601234567999',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        relation_type: 'exact_equivalent',
        similarity_score: 0.94,
      },
      {
        id: 'edge_2',
        source_product_id: '5601234567890',
        target_product_id: '5601234567111',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        relation_type: 'size_variant',
        similarity_score: 0.87,
      },
    ],
    deparaRecords: [
      {
        id: 'mambo__azeite_andorinha_500',
        store: 'mambo',
        catalog_id: '5601234567890',
        ean: '5601234567890',
        store_sku: 'MB-9981',
        receipt_alias: 'AZEITE EV ANDORINHA VD 500ML',
        store_category_path: 'Mercearia > Azeites e Óleos',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
      },
      {
        id: 'paodeacucar__azeite_gallo_500',
        store: 'paodeacucar',
        catalog_id: '5601234567999',
        ean: '5601234567999',
        store_sku: 'GPA-44210',
        receipt_alias: 'AZEITE GALLO EXTRA VIRGEM 500ML',
        store_category_path: 'Alimentos Básicos > Azeites',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
      },
    ],
    marketOffers: [
      {
        id: 'offer_mambo_1',
        store: 'mambo',
        product_id: '5601234567890',
        ean: '5601234567890',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        available: true,
        effective_price: 41.9,
        regular_price: 45.9,
        discount_percent: 8.71,
        unit: 'UN',
        sku: 'MB-9981',
        source_url: 'https://www.mambo.com.br/azeite-andorinha-500ml/p',
        image_url: null,
        updated_at: '2026-12-17T10:00:00.000Z',
      },
      {
        id: 'offer_gpa_2',
        store: 'paodeacucar',
        product_id: '5601234567999',
        ean: '5601234567999',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        available: true,
        effective_price: 43.5,
        regular_price: null,
        discount_percent: null,
        unit: 'UN',
        sku: 'GPA-44210',
        source_url: 'https://www.paodeacucar.com/produto/44210',
        image_url: null,
        updated_at: '2026-12-17T10:00:00.000Z',
      },
    ],
  });

  it('hidrata canonical_pack_spec, SKUs candidatos, vizinhos do grafo, depara_by_store e store_offers sem falhar em chaves desconhecidas', async () => {
    const result = await getQuoteTaxonomyCandidates(
      {
        cep: '04543-011',
        items: [
          {
            product_type_key: 'oleos_e_azeites__azeite_de_oliva',
            anchor_ean: '5601234567890',
          },
          {
            product_type_key: 'chave_inexistente__teste',
          },
        ],
        max_candidates_per_key: 10,
      },
      { store: fixtureStore },
    );

    assert.equal(result.ok, true);
    assert.equal(result.cep, '04543011');
    assert.equal(result.total_requested_items, 2);

    const oliveSlot = result.results_by_key['oleos_e_azeites__azeite_de_oliva']!;
    assert.ok(oliveSlot);
    assert.equal(oliveSlot.resolution_status, 'exact');
    assert.deepEqual(oliveSlot.canonical_pack_spec, {
      base_unit: 'l',
      typical_net_quantity_base: 0.5,
      expected_price_basis: 'PER_VOLUME',
      reference_price_median: 42.9,
      p25_price: 37.5,
      p75_price: 49.9,
      brand_sensitivity: 'high',
      culinary_form_class: 'liquid_rtd',
    });

    assert.equal(oliveSlot.candidates.length, 4);
    assert.equal(oliveSlot.candidates[0]?.product_id, '5601234567890');
    assert.equal(oliveSlot.candidates[0]?.relation_type, 'anchor_match');
    assert.equal(oliveSlot.candidates[0]?.net_quantity_base, 0.5);
    assert.equal(oliveSlot.candidates[0]?.net_quantity_unit, 'l');
    assert.equal(oliveSlot.candidates[0]?.depara_by_store.mambo?.store_sku, 'MB-9981');
    assert.equal(oliveSlot.candidates[0]?.store_offers.mambo?.effective_price, 41.9);

    const gallo = oliveSlot.candidates.find((c) => c.product_id === '5601234567999')!;
    assert.equal(gallo.relation_type, 'exact_equivalent');
    assert.equal(gallo.similarity_score, 0.94);
    assert.equal(gallo.store_offers.paodeacucar?.effective_price, 43.5);

    const sizeVar = oliveSlot.candidates.find((c) => c.product_id === '5601234567111')!;
    assert.equal(sizeVar.relation_type, 'size_variant');
    assert.equal(sizeVar.net_quantity_base, 0.25);

    const peer = oliveSlot.candidates.find((c) => c.product_id === '5601234567222')!;
    assert.equal(peer.relation_type, 'taxonomy_peer');

    const unknownSlot = result.results_by_key['chave_inexistente__teste']!;
    assert.equal(unknownSlot.resolution_status, 'unresolved');
    assert.equal(unknownSlot.canonical_pack_spec, null);
    assert.deepEqual(unknownSlot.candidates, []);
  });

  it('valida autenticação Bearer e schema Zod na rota HTTP POST /api/quote/taxonomy-candidates', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/api/quote',
      createQuoteRouter({
        apiToken: 'test-quote-secret-token',
        store: fixtureStore,
      }),
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1) Sem token -> 401
      const unauthRes = await fetch(`${baseUrl}/api/quote/taxonomy-candidates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cep: '04543-011',
          items: [{ product_type_key: 'oleos_e_azeites__azeite_de_oliva' }],
        }),
      });
      assert.equal(unauthRes.status, 401);

      // 2) CEP inválido -> 400
      const badCepRes = await fetch(`${baseUrl}/api/quote/taxonomy-candidates`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-quote-secret-token',
        },
        body: JSON.stringify({
          cep: '123',
          items: [{ product_type_key: 'oleos_e_azeites__azeite_de_oliva' }],
        }),
      });
      assert.equal(badCepRes.status, 400);

      // 3) Requisição autenticada válida -> 200
      const okRes = await fetch(`${baseUrl}/api/quote/taxonomy-candidates`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-quote-secret-token',
        },
        body: JSON.stringify({
          cep: '04543-011',
          items: [
            {
              product_type_key: 'oleos_e_azeites__azeite_de_oliva',
              anchor_ean: '5601234567890',
            },
          ],
          max_candidates_per_key: 5,
        }),
      });
      assert.equal(okRes.status, 200);
      const payload = (await okRes.json()) as {
        ok: boolean;
        cep: string;
        results_by_key: Record<string, { candidates: unknown[]; canonical_pack_spec: { brand_sensitivity: string } }>;
      };
      assert.equal(payload.ok, true);
      assert.equal(payload.cep, '04543011');
      assert.equal(
        payload.results_by_key['oleos_e_azeites__azeite_de_oliva']?.canonical_pack_spec
          .brand_sensitivity,
        'high',
      );
      assert.equal(
        payload.results_by_key['oleos_e_azeites__azeite_de_oliva']?.candidates.length,
        4,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Ajuste Cirúrgico — Sanidade de packSize e Preço por Kg na Cotação', () => {
  it('extractCatalogSkuPackSpec reconcilia peso stale contra título, ignora gramas nutricionais e reconhece sufixo Kg pesável', () => {
    // 1) Título explícito 5kg sobrepõe `net_quantity_base: 1` legado/stale
    const rice5kg = extractCatalogSkuPackSpec(
      {
        clean_display_name: 'Arroz Branco Tipo 1 5kg',
        net_quantity_base: 1,
        net_quantity_unit: 'kg',
      },
      'kg',
    );
    assert.equal(rice5kg.net_quantity_base, 5);
    assert.equal(rice5kg.net_quantity_unit, 'kg');

    // 2) Gramas nutricionais descartadas; escolhe a última medida válida de embalagem
    const yogurt = extractCatalogSkuPackSpec(
      { clean_display_name: 'Iogurte Natural 15g de Proteína 500g' },
      'kg',
    );
    assert.equal(yogurt.net_quantity_base, 0.5);
    assert.equal(yogurt.net_quantity_unit, 'kg');

    // 3) Prefere unidade esperada do nó quando título tem contagem + peso líquido
    const strawberry = extractCatalogSkuPackSpec(
      { clean_display_name: 'Bandeja 1 Un Morango Fresco 250g' },
      'kg',
    );
    assert.equal(strawberry.net_quantity_base, 0.25);
    assert.equal(strawberry.net_quantity_unit, 'kg');

    // 4) Sufixo pesável "Kg" sem número -> 1 kg quando unidade esperada é kg
    const tomatoKg = extractCatalogSkuPackSpec(
      { clean_display_name: 'Tomate Italiano Oba Kg' },
      'kg',
    );
    assert.equal(tomatoKg.net_quantity_base, 1);
    assert.equal(tomatoKg.net_quantity_unit, 'kg');

    // 5) Plausibilidade física bloqueia fruta a R$ 320/kg e preserva fruta a R$ 15,99/kg
    assert.equal(
      isUnitPricePhysicallyPlausibleForNode({
        productTypeKey: 'frutas__banana_prata',
        baseUnit: 'kg',
        typicalNetQuantityBase: 1,
        pricePerBaseUnit: 15.99,
      }),
      true,
    );
    assert.equal(
      isUnitPricePhysicallyPlausibleForNode({
        productTypeKey: 'frutas__banana_prata',
        baseUnit: 'kg',
        typicalNetQuantityBase: 1,
        pricePerBaseUnit: 320,
      }),
      false,
    );
  });

  it('normaliza pesável VTEX (unit_multiplier < 1) como 1 kg no preço e filtra outliers extremos de packSize/preço na cotação', async () => {
    const prevObaFlag = process.env.ENABLE_OBA_HORTIFRUTI;
    process.env.ENABLE_OBA_HORTIFRUTI = 'true';
    try {
      const store = new InMemoryQuoteCandidatesStore({
        taxonomyNodes: [
          {
            id: 'frutas__banana_prata',
            product_type_key: 'frutas__banana_prata',
            produto_generico: 'Banana Prata',
            product_type_label: 'Banana Prata',
            categoria_macro: 'Hortifruti',
            subcategoria: 'Frutas',
            onde_guardamos_efetivo: 'Fruteira',
            active: true,
            per_capita_daily_consumption: 0.08,
            consumption_base_unit: 'kg',
            brand_sensitivity: 'low',
            culinary_form_class: 'fresh_in_natura',
            reference_price_median: 14.5,
            p25_price: 11.9,
            p75_price: 16.9,
            dimensional_profile: {
              price_basis: 'PER_WEIGHT',
              unit: 'kg',
              typical_net_quantity_base: 1,
              base_unit: 'kg',
            },
          },
          {
            id: 'graos_e_cereais__arroz_branco',
            product_type_key: 'graos_e_cereais__arroz_branco',
            produto_generico: 'Arroz Branco',
            product_type_label: 'Arroz Branco',
            categoria_macro: 'Mercearia e despensa',
            subcategoria: 'Grãos e Cereais',
            onde_guardamos_efetivo: 'Despensa',
            active: true,
            per_capita_daily_consumption: 0.08,
            consumption_base_unit: 'kg',
            brand_sensitivity: 'medium',
            culinary_form_class: 'dry_powder_granule',
            reference_price_median: 7.5,
            p25_price: 6.5,
            p75_price: 8.9,
            dimensional_profile: {
              price_basis: 'PER_WEIGHT',
              unit: 'kg',
              typical_net_quantity_base: 1,
              base_unit: 'kg',
            },
          },
        ],
        catalogDocs: [],
        similarityEdges: [],
        deparaRecords: [],
        marketOffers: [],
        storeSkuIndexRecords: [
          // Pesável VTEX Oba: preço R$ 15,99/kg com unit_multiplier 0.13 (incremento de carrinho)
          {
            network: 'oba',
            store_sku_id: '11047',
            product_id: '8821',
            gtin: null,
            raw_ean: '2005597',
            is_internal_weighable_ean: true,
            store_product_name: 'Banana Prata Oba Unidade',
            brand: 'Oba',
            store_category_path: 'Hortifruti > Frutas',
            measurement_unit: 'kg',
            unit_multiplier: 0.13,
            price: 15.99,
            regular_price: 17.99,
            promo_price: 15.99,
            loyalty_price: null,
            in_stock: true,
            image_url: null,
            product_url: null,
            mapped_product_type_key: 'frutas__banana_prata',
            updated_at: '2026-12-30T10:00:00.000Z',
          },
          // Outlier absurdo de fruta (R$ 320/kg) -> deve ser descartado
          {
            network: 'stmarche',
            store_sku_id: 'banana_outlier',
            product_id: 'banana_outlier',
            gtin: null,
            store_product_name: 'Banana Prata Bandeja 100g',
            brand: null,
            store_category_path: 'Hortifruti > Frutas',
            measurement_unit: 'g',
            unit_multiplier: 100,
            price: 32.0,
            regular_price: 32.0,
            promo_price: null,
            loyalty_price: null,
            in_stock: true,
            image_url: null,
            product_url: null,
            mapped_product_type_key: 'frutas__banana_prata',
            updated_at: '2026-12-30T10:00:00.000Z',
          },
          // Arroz 5kg normal (R$ 34,90 -> R$ 6,98/kg) -> válido
          {
            network: 'paodeacucar',
            store_sku_id: 'arroz_5kg_ok',
            product_id: 'arroz_5kg_ok',
            gtin: '7891111111111',
            store_product_name: 'Arroz Branco Tipo 1 5kg',
            brand: 'Marca A',
            store_category_path: 'Mercearia > Arroz',
            measurement_unit: 'un',
            unit_multiplier: 1,
            price: 34.9,
            regular_price: 34.9,
            promo_price: null,
            loyalty_price: null,
            in_stock: true,
            image_url: null,
            product_url: null,
            mapped_product_type_key: 'graos_e_cereais__arroz_branco',
            updated_at: '2026-12-30T10:00:00.000Z',
          },
          // Outlier: pacote 5kg entrando a preço de 1kg (R$ 6,50 / 5kg = R$ 1,30/kg -> 0.17x da mediana) -> descartado
          {
            network: 'mambo',
            store_sku_id: 'arroz_5kg_bug_preco',
            product_id: 'arroz_5kg_bug_preco',
            gtin: '7892222222222',
            store_product_name: 'Arroz Branco Tipo 1 Pacote 5kg',
            brand: 'Marca B',
            store_category_path: 'Mercearia > Arroz',
            measurement_unit: 'un',
            unit_multiplier: 1,
            price: 6.5,
            regular_price: 6.5,
            promo_price: null,
            loyalty_price: null,
            in_stock: true,
            image_url: null,
            product_url: null,
            mapped_product_type_key: 'graos_e_cereais__arroz_branco',
            updated_at: '2026-12-30T10:00:00.000Z',
          },
          // Outlier: pacote sem peso extraído a preço de fardo (R$ 36,90 assumindo 1kg -> 4.92x da mediana) -> descartado
          {
            network: 'stmarche',
            store_sku_id: 'arroz_sem_peso_fardo',
            product_id: 'arroz_sem_peso_fardo',
            gtin: null,
            store_product_name: 'Arroz Branco Tipo 1 Econômico',
            brand: 'Marca C',
            store_category_path: 'Mercearia > Arroz',
            measurement_unit: 'kg',
            unit_multiplier: 1,
            price: 36.9,
            regular_price: 36.9,
            promo_price: null,
            loyalty_price: null,
            in_stock: true,
            image_url: null,
            product_url: null,
            mapped_product_type_key: 'graos_e_cereais__arroz_branco',
            updated_at: '2026-12-30T10:00:00.000Z',
          },
        ],
      });

      const response = await getQuoteTaxonomyCandidates(
        {
          cep: '04543-011',
          items: [
            { product_type_key: 'frutas__banana_prata' },
            { product_type_key: 'graos_e_cereais__arroz_branco' },
          ],
        },
        { store },
      );

      const bananaCandidates = response.results_by_key['frutas__banana_prata']?.candidates ?? [];
      assert.equal(bananaCandidates.length, 1);
      assert.equal(bananaCandidates[0]?.product_id, 'oba__11047');
      assert.equal(bananaCandidates[0]?.net_quantity_base, 1);
      assert.equal(bananaCandidates[0]?.net_quantity_unit, 'kg');
      assert.equal(bananaCandidates[0]?.unit_multiplier, 0.13);

      const riceCandidates = response.results_by_key['graos_e_cereais__arroz_branco']?.candidates ?? [];
      assert.equal(riceCandidates.length, 1);
      assert.equal(riceCandidates[0]?.ean, '7891111111111');
      assert.equal(riceCandidates[0]?.net_quantity_base, 5);

      // Quartis do store_sku_index também ignoram outlier de fruta e tratam pesável VTEX como 1 kg
      const quartiles = computeStoreSkuPriceQuartilesByTaxonomyKey(
        [
          {
            mapped_product_type_key: 'frutas__banana_prata',
            network: 'oba',
            price: 15.99,
            in_stock: true,
            store_product_name: 'Banana Prata Oba Unidade',
            measurement_unit: 'kg',
            unit_multiplier: 0.13,
          },
          {
            mapped_product_type_key: 'frutas__banana_prata',
            network: 'stmarche',
            price: 32.0,
            in_stock: true,
            store_product_name: 'Banana Prata Bandeja 100g',
          },
        ],
        [
          {
            product_type_key: 'frutas__banana_prata',
            produto_generico: 'Banana Prata',
            product_type_label: 'Banana Prata',
            categoria_macro: 'Hortifruti',
            subcategoria: 'Frutas',
            onde_guardamos_efetivo: 'Fruteira',
            dimensional_profile: {
              price_basis: 'PER_WEIGHT',
              unit: 'kg',
              typical_net_quantity_base: 1,
              base_unit: 'kg',
            },
          },
        ],
      );
      assert.equal(quartiles.get('frutas__banana_prata')?.reference_price_median, 15.99);
    } finally {
      if (prevObaFlag === undefined) {
        delete process.env.ENABLE_OBA_HORTIFRUTI;
      } else {
        process.env.ENABLE_OBA_HORTIFRUTI = prevObaFlag;
      }
    }
  });
});

