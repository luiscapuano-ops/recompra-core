import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { createDiscoveryGraphRouter } from '../functions/discoveryGraphRoutes.ts';
import {
  buildCompactTaxonomyWhitelistText,
  FirestoreDiscoveryGraphStore,
  getOccasionCandidatesByTaxonomy,
  hydrateOccasionTaxonomyKeysFromStoreSkuIndex,
  InMemoryDiscoveryGraphStore,
  invalidateDiscoveryGraphCaches,
  type DiscoveryTaxonomyNode,
  type StoreSkuIndexRawRecord,
} from './discoveryGraphService.ts';
import {
  evaluateOccasionSkuCompatibility,
  generateHydratedOccasionPlan,
  MAX_OCCASION_PROMPT_CONTEXT_CHARS,
  MAX_OCCASION_SLOTS,
  OccasionPlanUpstreamError,
  runGeminiOccasionModel,
  sanitizeOccasionModelOutput,
  sanitizeWordLimit,
  selectOccasionCoverSku,
  type OccasionModelRunnerInput,
} from './discoveryOccasionPlanService.ts';
import {
  getPromptDefaultDefinition,
  InMemoryPromptRegistryStore,
  MOBILE_DISCOVERY_OCCASION_RESPONSE_SCHEMA,
} from './promptRegistryService.ts';

async function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = await new Promise<ReturnType<express.Express['listen']>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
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

function makeSku(overrides: Partial<StoreSkuIndexRawRecord> & { id: string }): StoreSkuIndexRawRecord {
  return {
    network: 'mambo',
    store_sku_id: overrides.id,
    product_id: overrides.id,
    gtin: null,
    store_product_name: 'Produto Teste 500g',
    brand: 'Marca Alfa',
    measurement_unit: 'un',
    unit_multiplier: 1,
    price: 19.9,
    regular_price: overrides.regular_price ?? overrides.price ?? 22.9,
    promo_price: null,
    loyalty_price: null,
    in_stock: true,
    image_url: `https://cdn.example.com/${overrides.id}.jpg`,
    product_url: `https://loja.example.com/${overrides.id}`,
    mapped_product_type_key: 'carnes_bovinas__cortes_churrasco',
    updated_at: '2026-12-20T10:00:00.000Z',
    ...overrides,
  };
}

test('FirestoreDiscoveryGraphStore.listActiveTaxonomyNodes aplica active !== false (preserva nós sem campo active) e popula culinary_form_class', async () => {
  const fakeDocs = [
    {
      id: 'carnes_bovinas__cortes_churrasco',
      data: () => ({
        product_type_key: 'carnes_bovinas__cortes_churrasco',
        product_type_label: 'Cortes de Churrasco',
        categoria_macro: 'Carnes, aves e pescados',
        subcategoria: 'Carnes Bovinas',
        culinary_form_class: 'solid_cut_sliced',
        // `active` ausente/undefined -> deve ser PRESERVADO (`active !== false`)
      }),
    },
    {
      id: 'queijos__queijo_coalho',
      data: () => ({
        product_type_key: 'queijos__queijo_coalho',
        product_type_label: 'Queijo Coalho',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Queijos',
        active: null, // `active: null` -> deve ser PRESERVADO (`active !== false`)
      }),
    },
    {
      id: 'legado__inativo',
      data: () => ({
        product_type_key: 'legado__inativo',
        product_type_label: 'Item Inativo',
        categoria_macro: 'Despensa',
        active: false, // `active === false` -> DEVE ser excluído
      }),
    },
  ];

  const fakeDb = {
    collection: (name: string) => {
      assert.equal(name, 'product_taxonomy');
      return {
        get: async () => ({ docs: fakeDocs }),
      };
    },
  };

  const store = new FirestoreDiscoveryGraphStore(fakeDb as never);
  const nodes = await store.listActiveTaxonomyNodes();

  assert.deepEqual(
    nodes.map((n) => n.product_type_key),
    ['carnes_bovinas__cortes_churrasco', 'queijos__queijo_coalho'],
  );
  assert.equal(nodes[0]?.culinary_form_class, 'solid_cut_sliced');
  assert.ok(nodes[1]?.culinary_form_class, 'Nó sem culinary_form_class explícito deve inferir fallback válido');

  const compact = buildCompactTaxonomyWhitelistText(nodes);
  assert.match(compact, /^carnes_bovinas__cortes_churrasco\|Cortes de Churrasco\|solid_cut_sliced$/m);
  assert.match(compact, /^queijos__queijo_coalho\|Queijo Coalho\|[a-z_]+$/m);
});

test('hydrateOccasionTaxonomyKeysFromStoreSkuIndex aplica N = 6 x n por rede, tolera updated_at nulo/inválido, dedup GTIN + nome+gramatura e escolhe menor preço (price/promo/loyalty) em reais e centavos', async () => {
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'carnes_bovinas__cortes_churrasco',
      display_name: 'Cortes de Churrasco',
      product_type_label: 'Cortes de Churrasco',
      culinary_form_class: 'fresh_cut',
      category: 'Carnes, aves e pescados',
      subcategoria: 'Carnes Bovinas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'cervejas__cerveja_lager_puro_malte',
      display_name: 'Cerveja Lager Puro Malte',
      product_type_label: 'Cerveja Lager Puro Malte',
      culinary_form_class: 'ready_beverage',
      category: 'Bebidas',
      subcategoria: 'Cervejas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
  ];

  // Cria 8 SKUs em cada uma das 4 redes para cortes_churrasco (32 SKUs totais -> limite N = 6 x 4 = 24)
  const networks = ['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra'] as const;
  const manyMeatSkus: StoreSkuIndexRawRecord[] = [];
  for (const net of networks) {
    for (let i = 1; i <= 8; i += 1) {
      manyMeatSkus.push(
        makeSku({
          id: `${net}_corte_${i}`,
          network: net,
          store_sku_id: `${net}_corte_${i}`,
          gtin: null,
          store_product_name: `Picanha Bovina Corte ${net} ${i} 1kg`,
          measurement_unit: 'kg',
          price: 70 + i,
          regular_price: 89.9,
          // Testa updated_at nulo/inválido nos itens 7 e 8 (não podem lançar erro nem vencer itens recentes)
          updated_at:
            i === 7
              ? null
              : i === 8
                ? 'data-invalida'
                : `2026-12-${String(10 + i).padStart(2, '0')}T12:00:00.000Z`,
          mapped_product_type_key: 'carnes_bovinas__cortes_churrasco',
        }),
      );
    }
  }

  // Testa dedup cross-network por GTIN (Mambo + Pão de Açúcar com loyalty_price menor)
  // e dedup sem GTIN por nome+gramatura normalizados (St. Marche + Natural da Terra)
  // + descarte estrito de SKUs fantasma (sem foto, placeholder, .svg, preço <= 0)
  const beerSkus: StoreSkuIndexRawRecord[] = [
    makeSku({
      id: 'mambo_cerv_gtin',
      network: 'mambo',
      store_sku_id: 'm100',
      gtin: '7891149105007',
      store_product_name: 'Cerveja Puro Malte Lata 350ml',
      price: 5.49,
      regular_price: 5.99,
      promo_price: 4.99,
      loyalty_price: null,
      mapped_product_type_key: 'cervejas__cerveja_lager_puro_malte',
    }),
    makeSku({
      id: 'pda_cerv_gtin',
      network: 'paodeacucar',
      store_sku_id: 'p100',
      gtin: '7891149105007',
      store_product_name: 'Cerveja Puro Malte Lata 350ml',
      price: 5.29,
      regular_price: 5.99,
      promo_price: null,
      loyalty_price: 4.49, // Menor preço válido -> vence reference_price = 4.49 / 449 cents
      mapped_product_type_key: 'cervejas__cerveja_lager_puro_malte',
    }),
    makeSku({
      id: 'stm_sem_gtin',
      network: 'stmarche',
      store_sku_id: 'stm_501',
      gtin: null,
      store_product_name: 'Cerveja Artesanal Especial 500ml',
      price: 12.9,
      regular_price: 14.9,
      mapped_product_type_key: 'cervejas__cerveja_lager_puro_malte',
    }),
    makeSku({
      id: 'ndt_sem_gtin_mesmo_nome',
      network: 'naturaldaterra',
      store_sku_id: 'ndt_501',
      gtin: null,
      store_product_name: 'Cerveja Artesanal Especial 500ml',
      price: 11.5,
      regular_price: 13.5,
      mapped_product_type_key: 'cervejas__cerveja_lager_puro_malte',
    }),
    // Fantasmas que DEVEM ser descartados estritamente
    makeSku({
      id: 'ghost_no_image',
      network: 'mambo',
      store_sku_id: 'g1',
      image_url: null,
      price: 2.99,
      mapped_product_type_key: 'cervejas__cerveja_lager_puro_malte',
    }),
    makeSku({
      id: 'ghost_placeholder',
      network: 'paodeacucar',
      store_sku_id: 'g2',
      image_url: 'https://cdn.example.com/placeholder-product.jpg',
      price: 2.99,
      mapped_product_type_key: 'cervejas__cerveja_lager_puro_malte',
    }),
    makeSku({
      id: 'ghost_svg',
      network: 'stmarche',
      store_sku_id: 'g3',
      image_url: 'https://cdn.example.com/no-photo.svg',
      price: 2.99,
      mapped_product_type_key: 'cervejas__cerveja_lager_puro_malte',
    }),
    makeSku({
      id: 'ghost_zero_price',
      network: 'naturaldaterra',
      store_sku_id: 'g4',
      price: 0,
      regular_price: 0,
      mapped_product_type_key: 'cervejas__cerveja_lager_puro_malte',
    }),
  ];

  const store = new InMemoryDiscoveryGraphStore({
    taxonomyNodes,
    storeSkus: [...manyMeatSkus, ...beerSkus],
  });
  const activeWhitelistByKey = new Map(taxonomyNodes.map((n) => [n.product_type_key, n]));

  const result = await hydrateOccasionTaxonomyKeysFromStoreSkuIndex({
    productTypeKeys: [
      'carnes_bovinas__cortes_churrasco',
      'cervejas__cerveja_lager_puro_malte',
      'chave_alucinada__fora_da_whitelist',
    ],
    activeWhitelistByKey,
    store,
  });

  assert.deepEqual(result.discarded_out_of_whitelist_keys, ['chave_alucinada__fora_da_whitelist']);

  const meatNode = result.nodes_by_key.get('carnes_bovinas__cortes_churrasco')!;
  assert.ok(meatNode);
  assert.equal(meatNode.networks_with_stock.length, 4);
  assert.equal(meatNode.raw_selected_count, 24, 'N deve ser 6 x 4 = 24 SKUs brutos');
  assert.equal(meatNode.skus.length, 24);
  // Verifica que os 2 itens com updated_at nulo/inválido ficaram fora do top 6 de cada rede
  assert.ok(
    meatNode.skus.every(
      (s) => !s.best_offer.store_sku_id.endsWith('_7') && !s.best_offer.store_sku_id.endsWith('_8'),
    ),
  );

  const beerNode = result.nodes_by_key.get('cervejas__cerveja_lager_puro_malte')!;
  assert.ok(beerNode);
  assert.equal(beerNode.discarded_invalid_price_or_image_count, 4);
  assert.equal(beerNode.skus.length, 2, '4 SKUs válidos devem se fundir em 2 SKUs canônicos');
  assert.equal(beerNode.reference_price, 4.49);
  assert.equal(beerNode.reference_price_cents, 449);
  assert.equal(beerNode.reference_store_slug, 'paodeacucar');

  const mergedGtinSku = beerNode.skus.find((s) => s.gtin === '7891149105007')!;
  assert.ok(mergedGtinSku);
  assert.equal(mergedGtinSku.available_stores.length, 2);
  assert.equal(mergedGtinSku.reference_price, 4.49);
  assert.equal(mergedGtinSku.reference_price_cents, 449);
  assert.equal(mergedGtinSku.reference_store_slug, 'paodeacucar');
  assert.equal(mergedGtinSku.packaging_label, '350 ml');

  const mergedNamePackSku = beerNode.skus.find((s) => s.gtin === null)!;
  assert.ok(mergedNamePackSku);
  assert.equal(mergedNamePackSku.available_stores.length, 2);
  assert.equal(mergedNamePackSku.reference_price, 11.5);
  assert.equal(mergedNamePackSku.reference_price_cents, 1150);
  assert.equal(mergedNamePackSku.reference_store_slug, 'naturaldaterra');
});

test('generateHydratedOccasionPlan aplica filtros médicos, limites de palavras, descarte de chave fora da whitelist e poda de itens/slots vazios', async () => {
  invalidateDiscoveryGraphCaches();

  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'queijos__queijo_minas_padrao',
      display_name: 'Queijo Minas Padrão',
      product_type_label: 'Queijo Minas Padrão',
      culinary_form_class: 'sliceable_dairy',
      category: 'Frios e laticínios',
      subcategoria: 'Queijos',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'cervejas__cerveja_lager_puro_malte',
      display_name: 'Cerveja Lager Puro Malte',
      product_type_label: 'Cerveja Lager Puro Malte',
      culinary_form_class: 'ready_beverage',
      category: 'Bebidas',
      subcategoria: 'Cervejas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'cervejas__cerveja_sem_alcool',
      display_name: 'Cerveja Sem Álcool',
      product_type_label: 'Cerveja Sem Álcool',
      culinary_form_class: 'ready_beverage',
      category: 'Bebidas',
      subcategoria: 'Cervejas',
      storage_location: 'Geladeira',
      functional_family: null,
    },
    {
      product_type_key: 'chocolates_e_doces__chocolate',
      display_name: 'Chocolate',
      product_type_label: 'Chocolate',
      culinary_form_class: 'confectionery',
      category: 'Despensa e mercearia',
      subcategoria: 'Chocolates e Doces',
      storage_location: 'Despensa/Armário',
      functional_family: null,
    },
  ];

  const storeSkus: StoreSkuIndexRawRecord[] = [
    makeSku({
      id: 'q_com_lactose',
      network: 'mambo',
      store_product_name: 'Queijo Minas Padrão Tradicional 300g',
      price: 24.9,
      mapped_product_type_key: 'queijos__queijo_minas_padrao',
    }),
    makeSku({
      id: 'q_zero_lactose',
      network: 'paodeacucar',
      store_product_name: 'Queijo Minas Padrão Zero Lactose 300g',
      price: 27.9,
      mapped_product_type_key: 'queijos__queijo_minas_padrao',
    }),
    makeSku({
      id: 'cerv_alc',
      network: 'mambo',
      store_product_name: 'Cerveja Puro Malte Lata 350ml',
      price: 4.99,
      mapped_product_type_key: 'cervejas__cerveja_lager_puro_malte',
    }),
    makeSku({
      id: 'cerv_zero',
      network: 'stmarche',
      store_product_name: 'Cerveja 0.0 Sem Álcool Lata 350ml',
      price: 5.49,
      mapped_product_type_key: 'cervejas__cerveja_sem_alcool',
    }),
    makeSku({
      id: 'choc_com_acucar',
      network: 'mambo',
      store_product_name: 'Chocolate ao Leite Tradicional 90g',
      price: 9.9,
      mapped_product_type_key: 'chocolates_e_doces__chocolate',
    }),
  ];

  const store = new InMemoryDiscoveryGraphStore({ taxonomyNodes, storeSkus });
  const promptStore = new InMemoryPromptRegistryStore();
  let capturedInput: OccasionModelRunnerInput | null = null;

  const plan = await generateHydratedOccasionPlan(
    {
      occasionQuery: 'Noite de queijos e cervejas para 4 pessoas',
      householdRestrictions: {
        strict_lactose_allergy: true,
        no_alcohol: true,
        strict_diabetic: true,
      },
    },
    {
      store,
      promptStore,
      modelRunner: async (input) => {
        capturedInput = input;
        return {
          occasion_title: 'Noite de Queijos e Cerveja Sem Álcool',
          occasion_summary: 'Seleção segura respeitando todas as restrições da casa.',
          slots: [
            {
              slot_id: 'queijos',
              slot_title: 'Queijos da Tábua',
              items: [
                {
                  product_type_key: 'queijos__queijo_minas_padrao',
                  quantity: 0.6,
                  unit: 'kg',
                  // 13 palavras -> deve truncar para <= 10 palavras
                  subtitle:
                    'Queijo minas padrão suave macio perfeito para cortar em cubos na tábua hoje',
                  // 22 palavras -> deve truncar para <= 18 palavras
                  reason:
                    'Base leve de sabor equilibrado que funciona muito bem na tábua de frios para quatro pessoas em uma noite descontraída sem pesar',
                },
                {
                  product_type_key: 'chave_inexistente__salame_trufado',
                  quantity: 1,
                  unit: 'un',
                  subtitle: 'Salame fora da whitelist',
                  reason: 'Deve ser descartado pela defesa pós-IA.',
                },
              ],
            },
            {
              slot_id: 'bebidas',
              slot_title: 'Bebidas',
              items: [
                {
                  product_type_key: 'cervejas__cerveja_lager_puro_malte',
                  quantity: 6,
                  unit: 'un',
                  subtitle: 'Cerveja lager tradicional gelada',
                  reason: 'Deve ser vetada por no_alcohol.',
                },
                {
                  product_type_key: 'cervejas__cerveja_sem_alcool',
                  quantity: 6,
                  unit: 'un',
                  subtitle: 'Cerveja zero álcool refrescante',
                  reason: 'Acompanha a tábua de queijos respeitando a restrição sem álcool.',
                },
              ],
            },
            {
              slot_id: 'sobremesa',
              slot_title: 'Sobremesa',
              items: [
                {
                  // Único item do slot: chocolate com açúcar -> filtrado por strict_diabetic -> slot inteiro podado!
                  product_type_key: 'chocolates_e_doces__chocolate',
                  quantity: 2,
                  unit: 'un',
                  subtitle: 'Chocolate para finalizar',
                  reason: 'Será podado por strict_diabetic deixando o slot vazio.',
                },
              ],
            },
          ],
          omitted_notes: ['Geleia de pimenta não disponível na whitelist ativa'],
        };
      },
    },
  );

  assert.ok(capturedInput);
  assert.equal((capturedInput as OccasionModelRunnerInput).temperature, 0);
  assert.match(
    (capturedInput as OccasionModelRunnerInput).user_prompt,
    /queijos__queijo_minas_padrao\|Queijo Minas Padrão\|sliceable_dairy/,
  );

  assert.equal(plan.ok, true);
  assert.deepEqual(plan.omitted_notes, ['Geleia de pimenta não disponível na whitelist ativa']);
  assert.deepEqual(plan.stats.discarded_out_of_whitelist_keys, [
    'chave_inexistente__salame_trufado',
  ]);
  assert.equal(plan.stats.pruned_empty_slots_count, 1, 'Slot Sobremesa vazio deve ser removido');
  assert.deepEqual(
    plan.slots.map((s) => s.slot_id),
    ['queijos', 'bebidas'],
  );

  const queijoItem = plan.slots[0]!.items[0]!;
  assert.equal(queijoItem.product_type_key, 'queijos__queijo_minas_padrao');
  assert.equal(queijoItem.quantity, 0.6);
  assert.equal(queijoItem.default_qty, 0.6);
  assert.equal(queijoItem.unit, 'kg');
  assert.ok(queijoItem.subtitle.split(/\s+/).length <= 10);
  assert.ok(queijoItem.reason.split(/\s+/).length <= 18);
  assert.equal(queijoItem.skus.length, 1);
  assert.equal(queijoItem.skus[0]?.product_id, 'q_zero_lactose');
  assert.equal(queijoItem.reference_price, 27.9);
  assert.equal(queijoItem.reference_price_cents, 2790);

  const bebidasSlot = plan.slots[1]!;
  assert.deepEqual(
    bebidasSlot.items.map((i) => i.product_type_key),
    ['cervejas__cerveja_sem_alcool'],
    'Cerveja alcoólica deve ser removida por no_alcohol mantendo apenas a sem álcool',
  );
  assert.equal(bebidasSlot.items[0]?.reference_price, 5.49);
  assert.equal(bebidasSlot.items[0]?.reference_price_cents, 549);
});

test('sanitizeOccasionModelOutput limita a 8 slots, limpa pipe/aspas, deduplica chaves repetidas e garante quantity > 0', () => {
  const raw = {
    occasion_title: 'Teste Limites',
    occasion_summary: 'Resumo',
    slots: Array.from({ length: 10 }, (_, idx) => ({
      slot_id: `slot_${idx + 1}`,
      slot_title: `Slot ${idx + 1}`,
      items: [
        {
          product_type_key:
            idx === 0
              ? '`a__item_1|Item 1|fresh_in_natura`'
              : idx === 1
                ? 'a__item_1'
                : `a__item_${idx + 1}`,
          quantity: idx === 0 ? -2 : 2,
          unit: 'invalid_unit',
          subtitle: 'um dois tres quatro cinco seis sete oito nove dez onze doze',
          reason: 'Motivo ok',
        },
      ],
    })),
    omitted_notes: ['Item A', 'Item A', 'Item B'],
  };

  const sanitized = sanitizeOccasionModelOutput(raw);
  assert.equal(MAX_OCCASION_SLOTS, 8);
  assert.equal(sanitized.slots.length, 8);
  assert.equal(sanitized.slots[0]?.items[0]?.product_type_key, 'a__item_1');
  assert.equal(sanitized.slots[0]?.items[0]?.quantity, 1, 'quantity <= 0 deve normalizar para 1');
  assert.equal(sanitized.slots[0]?.items[0]?.unit, 'un');
  assert.equal(sanitizeWordLimit(sanitized.slots[0]?.items[0]?.subtitle, 10).split(' ').length, 10);
  assert.deepEqual(sanitized.omitted_notes, ['Item A', 'Item B']);
});

test('POST /api/discovery/occasion-plan valida autenticação (401), isolamento de user_id (403), schema (400) e retorna plano hidratado (200)', async () => {
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'massas__macarrao_com_ovos',
      display_name: 'Macarrão com Ovos',
      product_type_label: 'Macarrão com Ovos',
      culinary_form_class: 'dry_pasta',
      category: 'Despensa e mercearia',
      subcategoria: 'Massas',
      storage_location: 'Despensa/Armário',
      functional_family: null,
    },
    {
      product_type_key: 'molhos_e_temperos__molho_de_tomate',
      display_name: 'Molho de Tomate',
      product_type_label: 'Molho de Tomate',
      culinary_form_class: 'ready_sauce',
      category: 'Despensa e mercearia',
      subcategoria: 'Molhos e Temperos',
      storage_location: 'Despensa/Armário',
      functional_family: null,
    },
  ];

  const store = new InMemoryDiscoveryGraphStore({
    taxonomyNodes,
    storeSkus: [
      makeSku({
        id: 'mambo_massa_1',
        network: 'mambo',
        gtin: '7896005200010',
        store_product_name: 'Macarrão Espaguete Grano Duro 500g',
        price: 8.9,
        mapped_product_type_key: 'massas__macarrao_com_ovos',
      }),
      makeSku({
        id: 'pda_molho_1',
        network: 'paodeacucar',
        gtin: '7896005200027',
        store_product_name: 'Molho de Tomate Pelado 340g',
        price: 7.49,
        promo_price: 6.49,
        mapped_product_type_key: 'molhos_e_temperos__molho_de_tomate',
      }),
    ],
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/discovery',
    createDiscoveryGraphRouter({
      store,
      promptStore: new InMemoryPromptRegistryStore(),
      verifyFirebaseIdToken: async (tok) =>
        tok === 'tok-ok' ? { uid: 'uid_certo', email: 'u@recompra.app' } : null,
      occasionModelRunner: async () => ({
        occasion_title: 'Jantar de Massa Rápido',
        occasion_summary: 'Clássico italiano prático para a noite.',
        slots: [
          {
            slot_id: 'base',
            slot_title: 'Massa',
            items: [
              {
                product_type_key: 'massas__macarrao_com_ovos',
                quantity: 1,
                unit: 'un',
                subtitle: 'Espaguete para a base do jantar',
                reason: 'Cozimento rápido e rende bem para duas pessoas.',
              },
            ],
          },
          {
            slot_id: 'molho',
            slot_title: 'Molho',
            items: [
              {
                product_type_key: 'molhos_e_temperos__molho_de_tomate',
                quantity: 1,
                unit: 'un',
                subtitle: 'Molho encorpado pronto para servir',
                reason: 'Harmoniza perfeitamente com o espaguete escolhido.',
              },
            ],
          },
        ],
        omitted_notes: [],
      }),
    }),
  );

  const server = await startTestServer(app);
  try {
    // 1) Sem token -> 401
    const unauth = await fetch(`${server.baseUrl}/api/discovery/occasion-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ occasion_query: 'Jantar italiano' }),
    });
    assert.equal(unauth.status, 401);

    // 2) Payload inválido -> 400
    const badReq = await fetch(`${server.baseUrl}/api/discovery/occasion-plan`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-ok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ occasion_query: 'a' }),
    });
    assert.equal(badReq.status, 400);

    // 3) user_id cruzado -> 403
    const forbidden = await fetch(`${server.baseUrl}/api/discovery/occasion-plan`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-ok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ occasion_query: 'Jantar italiano', user_id: 'uid_outro' }),
    });
    assert.equal(forbidden.status, 403);

    // 4) Sucesso completo -> 200
    const okRes = await fetch(`${server.baseUrl}/api/discovery/occasion-plan`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-ok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        occasion_query: 'Jantar de massa rápido para 2 pessoas',
        user_id: 'uid_certo',
      }),
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as {
      ok: boolean;
      occasion_title: string;
      slots: Array<{
        slot_id: string;
        items: Array<{
          product_type_key: string;
          reference_price: number;
          reference_price_cents: number;
          reference_store_slug: string;
          preview_image_url: string;
          skus: Array<{ product_id: string }>;
        }>;
      }>;
    };

    assert.equal(body.ok, true);
    assert.equal(body.occasion_title, 'Jantar de Massa Rápido');
    assert.equal(body.slots.length, 2);
    assert.equal(body.slots[0]?.items[0]?.reference_price, 8.9);
    assert.equal(body.slots[0]?.items[0]?.reference_price_cents, 890);
    assert.equal(body.slots[1]?.items[0]?.reference_price, 6.49);
    assert.equal(body.slots[1]?.items[0]?.reference_price_cents, 649);
    assert.equal(body.slots[1]?.items[0]?.reference_store_slug, 'paodeacucar');
    assert.match(body.slots[1]?.items[0]?.preview_image_url ?? '', /^https:\/\//);
  } finally {
    await server.close();
  }
});

test('runGeminiOccasionModel usa executeWithConfiguredGeminiClient + ai.models.generateContent e registra telemetria em sucesso e erro', async () => {
  const telemetryEvents: Array<{
    provider: string;
    operation: string;
    ok: boolean;
    httpStatus?: number | null;
    errorCode?: string | null;
  }> = [];
  let capturedGenerateContentArgs: Record<string, unknown> | null = null;

  const modelInput: OccasionModelRunnerInput = {
    model: 'gemini-3.5-flash-lite',
    temperature: 0,
    system_instruction: 'Sistema teste',
    user_prompt: 'Ocasião teste',
    response_schema: MOBILE_DISCOVERY_OCCASION_RESPONSE_SCHEMA,
  };

  // 1) Sucesso via ai.models.generateContent
  const okOutput = await runGeminiOccasionModel(modelInput, {
    recordTelemetry: (ev) => {
      telemetryEvents.push({
        provider: ev.provider,
        operation: ev.operation,
        ok: ev.ok,
        httpStatus: ev.httpStatus,
        errorCode: ev.errorCode,
      });
    },
    executeGemini: async (op) => {
      const fakeAi = {
        models: {
          generateContent: async (args: Record<string, unknown>) => {
            capturedGenerateContentArgs = args;
            return {
              text: JSON.stringify({
                occasion_title: 'Jantar Especial',
                occasion_summary: 'Plano completo de strogonoff.',
                slots: [
                  {
                    slot_id: 'principal',
                    slot_title: 'Principal',
                    items: [
                      {
                        product_type_key: 'pescados_e_frutos_do_mar__camarao',
                        quantity: 1,
                        unit: 'kg',
                        subtitle: 'Camarão limpo para strogonoff',
                        reason: 'Proteína principal do prato para 4 a 6 pessoas.',
                      },
                    ],
                  },
                ],
                omitted_notes: [],
              }),
            };
          },
        },
      };
      const value = await op(fakeAi as never, {
        config: {
          configured: true,
          apiKey: 'AQ.FakeVertexKey',
          envVar: 'GEMINI_API_KEY',
          mode: 'vertex_express',
          modeLabel: 'Vertex Express (AQ.*)',
          model: 'gemini-3.5-flash-lite',
          keySuffix: 'Key',
          statusLabel: 'ok',
        },
        usedStandardFallback: false,
      });
      return { configured: true, value, usedStandardFallback: false };
    },
  });

  assert.equal(okOutput.occasion_title, 'Jantar Especial');
  assert.equal(okOutput.slots.length, 1);
  assert.ok(capturedGenerateContentArgs);
  const argsRec = capturedGenerateContentArgs as Record<string, unknown>;
  assert.equal(argsRec.model, 'gemini-3.5-flash-lite');
  assert.equal(argsRec.contents, 'Ocasião teste');
  const cfg = argsRec.config as Record<string, unknown>;
  assert.equal(cfg.responseMimeType, 'application/json');
  assert.equal(cfg.temperature, 0);
  assert.deepEqual(telemetryEvents[0], {
    provider: 'gemini_ai',
    operation: 'discovery_occasion_plan',
    ok: true,
    httpStatus: 200,
    errorCode: undefined,
  });

  // 2) Chave ausente -> 500 GEMINI_API_KEY_MISSING + telemetria
  await assert.rejects(
    () =>
      runGeminiOccasionModel(modelInput, {
        recordTelemetry: (ev) => {
          telemetryEvents.push({
            provider: ev.provider,
            operation: ev.operation,
            ok: ev.ok,
            httpStatus: ev.httpStatus,
            errorCode: ev.errorCode,
          });
        },
        executeGemini: async () => ({ configured: false }),
      }),
    (err: unknown) =>
      err instanceof OccasionPlanUpstreamError &&
      err.code === 'GEMINI_API_KEY_MISSING' &&
      err.statusCode === 500,
  );
  assert.equal(telemetryEvents[1]?.errorCode, 'GEMINI_API_KEY_MISSING');

  // 3) Erro upstream -> 502 GEMINI_UPSTREAM_ERROR + telemetria com status HTTP extraído
  await assert.rejects(
    () =>
      runGeminiOccasionModel(modelInput, {
        recordTelemetry: (ev) => {
          telemetryEvents.push({
            provider: ev.provider,
            operation: ev.operation,
            ok: ev.ok,
            httpStatus: ev.httpStatus,
            errorCode: ev.errorCode,
          });
        },
        executeGemini: async () => {
          throw new Error('HTTP 403 PERMISSION_DENIED');
        },
      }),
    (err: unknown) =>
      err instanceof OccasionPlanUpstreamError &&
      err.code === 'GEMINI_UPSTREAM_ERROR' &&
      err.statusCode === 502,
  );
  assert.equal(telemetryEvents[2]?.errorCode, 'GEMINI_UPSTREAM_ERROR');
  assert.equal(telemetryEvents[2]?.httpStatus, 403);
});

test('POST /api/discovery/occasion-plan tolera null nos opcionais, pantry_context > 1500 chars, chaves extras em household_restrictions e preferred_eans mistos', async () => {
  const taxonomyNodes: DiscoveryTaxonomyNode[] = [
    {
      product_type_key: 'pescados_e_frutos_do_mar__camarao',
      display_name: 'Camarão',
      product_type_label: 'Camarão',
      culinary_form_class: 'fresh_cut',
      category: 'Carnes, aves e pescados',
      subcategoria: 'Pescados e Frutos do Mar',
      storage_location: 'Freezer',
      functional_family: null,
    },
  ];

  const store = new InMemoryDiscoveryGraphStore({
    taxonomyNodes,
    storeSkus: [
      makeSku({
        id: 'mambo_camarao_1',
        network: 'mambo',
        gtin: '7896005200010',
        store_product_name: 'Camarão Cinza Descascado 400g',
        price: 49.9,
        mapped_product_type_key: 'pescados_e_frutos_do_mar__camarao',
      }),
    ],
  });

  let capturedUserPrompt = '';
  const app = express();
  app.use(express.json());
  app.use(
    '/api/discovery',
    createDiscoveryGraphRouter({
      store,
      promptStore: new InMemoryPromptRegistryStore(),
      verifyFirebaseIdToken: async (tok) =>
        tok === 'tok-ok' ? { uid: 'uid_mobile', email: 'u@recompra.app' } : null,
      occasionModelRunner: async (input) => {
        capturedUserPrompt = input.user_prompt;
        return {
          occasion_title: 'Jantar Especial de Strogonoff',
          occasion_summary: 'Seleção completa para 4 a 6 pessoas.',
          slots: [
            {
              slot_id: 'proteina',
              slot_title: 'Proteína',
              items: [
                {
                  product_type_key: 'pescados_e_frutos_do_mar__camarao',
                  quantity: 1,
                  unit: 'kg',
                  subtitle: 'Camarão selecionado para strogonoff',
                  reason: 'Base principal do prato para até seis pessoas.',
                },
              ],
            },
          ],
          omitted_notes: [],
        };
      },
    }),
  );

  const server = await startTestServer(app);
  try {
    const hugePantry = Array.from({ length: 220 }, (_, i) => `item_em_despensa_${i + 1}_com_nome_extenso`).join(', ');
    assert.ok(hugePantry.length > 5000);

    const res1 = await fetch(`${server.baseUrl}/api/discovery/occasion-plan`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-ok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        occasion_query: 'Jantar Especial & Massas (strogonoff de camarao, 4–6 pessoas)',
        household_context: null,
        pantry_context: hugePantry,
        household_restrictions: {
          strict_lactose_allergy: false,
          extra_mobile_preference_flag: true,
        },
        user_id: '',
        preferred_eans: ['', 'shopify-no-gtin', '7896005200010', '123', null],
        max_skus_per_network: null,
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as { ok: boolean; slots: Array<{ items: unknown[] }> };
    assert.equal(body1.ok, true);
    assert.equal(body1.slots.length, 1);
    assert.equal(body1.slots[0]?.items.length, 1);
    // Verifica que o pantry_context enorme foi truncado com segurança antes de ir ao prompt
    assert.ok(
      capturedUserPrompt.length < hugePantry.length,
      `Prompt deve truncar pantry_context acima de ${MAX_OCCASION_PROMPT_CONTEXT_CHARS} chars`,
    );

    const res2 = await fetch(`${server.baseUrl}/api/discovery/occasion-plan`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-ok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        occasion_query: 'Praia & Calor (3 dias no guaraja)',
        household_context: null,
        pantry_context: null,
        household_restrictions: null,
        user_id: null,
        preferred_eans: null,
        max_skus_per_network: null,
      }),
    });
    assert.equal(res2.status, 200);
  } finally {
    await server.close();
  }
});

test('hydrateOccasionTaxonomyKeysFromStoreSkuIndex descarta SKUs por negative_keywords e culinary_form_class antes de montar skus[]', async () => {
  const ketchupNode: DiscoveryTaxonomyNode = {
    product_type_key: 'molhos_e_temperos__ketchup',
    display_name: 'Ketchup',
    product_type_label: 'Ketchup',
    culinary_form_class: 'paste_creamy',
    category: 'Mercearia',
    subcategoria: 'Molhos e Temperos',
    storage_location: 'Despensa',
    functional_family: null,
    negative_keywords: ['sanduiche', 'kit', 'salgadinho'],
  };
  const beverageNode: DiscoveryTaxonomyNode = {
    product_type_key: 'sucos__suco_de_uva_integral',
    display_name: 'Suco de Uva Integral',
    product_type_label: 'Suco de Uva Integral',
    culinary_form_class: 'liquid',
    category: 'Bebidas',
    subcategoria: 'Sucos',
    storage_location: 'Geladeira',
    functional_family: null,
  };
  const cheeseNode: DiscoveryTaxonomyNode = {
    product_type_key: 'queijos__queijo_mussarela',
    display_name: 'Queijo Mussarela',
    product_type_label: 'Queijo Mussarela',
    culinary_form_class: 'solid_cut_sliced',
    category: 'Frios e Laticínios',
    subcategoria: 'Queijos',
    storage_location: 'Geladeira',
    functional_family: null,
  };

  assert.equal(
    evaluateOccasionSkuCompatibility('Sanduíche Congelado X-Burguer com Ketchup 145g', ketchupNode)
      .compatible,
    false,
  );
  assert.equal(
    evaluateOccasionSkuCompatibility('Salgadinho Milho Sabor Ketchup 90g', ketchupNode).compatible,
    false,
  );
  assert.equal(
    evaluateOccasionSkuCompatibility('Refresco em Pó Uva 25g', beverageNode).compatible,
    false,
  );
  assert.equal(
    evaluateOccasionSkuCompatibility('Lasanha Congelada Quatro Queijos Mussarela 600g', cheeseNode)
      .compatible,
    false,
  );
  assert.equal(
    evaluateOccasionSkuCompatibility('Ketchup Tradicional Frasco 397g', ketchupNode).compatible,
    true,
  );

  const taxonomyNodes = [ketchupNode, beverageNode, cheeseNode];
  const storeSkus: StoreSkuIndexRawRecord[] = [
    // Incompatíveis que devem ser descartados antes de entrar em skus[]
    makeSku({
      id: 'bad_sandwich_ketchup',
      network: 'mambo',
      store_sku_id: 'bad1',
      store_product_name: 'Sanduíche Congelado com Ketchup 145g',
      price: 4.99,
      image_url: 'https://cdn.example.com/bad-sandwich.jpg',
      mapped_product_type_key: 'molhos_e_temperos__ketchup',
    }),
    makeSku({
      id: 'bad_kit_ketchup',
      network: 'paodeacucar',
      store_sku_id: 'bad2',
      store_product_name: 'Kit Ketchup Tradicional 397g + Mostarda',
      price: 19.9,
      image_url: 'https://cdn.example.com/bad-kit.jpg',
      mapped_product_type_key: 'molhos_e_temperos__ketchup',
    }),
    makeSku({
      id: 'bad_flavor_ketchup',
      network: 'stmarche',
      store_sku_id: 'bad3',
      store_product_name: 'Batata Chips Sabor Ketchup 100g',
      price: 6.5,
      image_url: 'https://cdn.example.com/bad-chips.jpg',
      mapped_product_type_key: 'molhos_e_temperos__ketchup',
    }),
    makeSku({
      id: 'good_ketchup_397',
      network: 'mambo',
      store_sku_id: 'ok1',
      gtin: '7896102501230',
      store_product_name: 'Ketchup Tradicional 397g',
      price: 13.9,
      image_url: 'https://cdn.example.com/ketchup-397.jpg',
      mapped_product_type_key: 'molhos_e_temperos__ketchup',
    }),
    // Bebida líquida vs pó
    makeSku({
      id: 'bad_powder_drink',
      network: 'mambo',
      store_sku_id: 'bad_bev',
      store_product_name: 'Preparado em Pó para Suco de Uva 25g',
      price: 1.29,
      image_url: 'https://cdn.example.com/bad-powder.jpg',
      mapped_product_type_key: 'sucos__suco_de_uva_integral',
    }),
    makeSku({
      id: 'good_juice_1l',
      network: 'mambo',
      store_sku_id: 'ok_bev',
      gtin: '7891000200304',
      store_product_name: 'Suco de Uva Integral Garrafa 1L',
      price: 16.9,
      image_url: 'https://cdn.example.com/juice-1l.jpg',
      mapped_product_type_key: 'sucos__suco_de_uva_integral',
    }),
    // Queijo fatiado vs lasanha pronta
    makeSku({
      id: 'bad_lasanha_mussarela',
      network: 'paodeacucar',
      store_sku_id: 'bad_cheese',
      store_product_name: 'Lasanha Bolonhesa com Mussarela 600g',
      price: 12.9,
      image_url: 'https://cdn.example.com/bad-lasanha.jpg',
      mapped_product_type_key: 'queijos__queijo_mussarela',
    }),
    makeSku({
      id: 'good_mussarela_200g',
      network: 'paodeacucar',
      store_sku_id: 'ok_cheese',
      gtin: '7891000200311',
      store_product_name: 'Queijo Mussarela Fatiado 200g',
      price: 14.5,
      image_url: 'https://cdn.example.com/mussarela-200g.jpg',
      mapped_product_type_key: 'queijos__queijo_mussarela',
    }),
  ];

  const store = new InMemoryDiscoveryGraphStore({ taxonomyNodes, storeSkus });
  const activeWhitelistByKey = new Map(taxonomyNodes.map((n) => [n.product_type_key, n]));

  const result = await hydrateOccasionTaxonomyKeysFromStoreSkuIndex({
    productTypeKeys: taxonomyNodes.map((n) => n.product_type_key),
    activeWhitelistByKey,
    store,
  });

  const ketchupRes = result.nodes_by_key.get('molhos_e_temperos__ketchup')!;
  assert.equal(ketchupRes.skus.length, 1);
  assert.equal(ketchupRes.discarded_incompatible_count, 3);
  assert.equal(ketchupRes.preview_image_url, 'https://cdn.example.com/ketchup-397.jpg');
  assert.equal(ketchupRes.reference_price, 13.9);

  const juiceRes = result.nodes_by_key.get('sucos__suco_de_uva_integral')!;
  assert.equal(juiceRes.skus.length, 1);
  assert.equal(juiceRes.discarded_incompatible_count, 1);
  assert.equal(juiceRes.preview_image_url, 'https://cdn.example.com/juice-1l.jpg');

  const cheeseRes = result.nodes_by_key.get('queijos__queijo_mussarela')!;
  assert.equal(cheeseRes.skus.length, 1);
  assert.equal(cheeseRes.discarded_incompatible_count, 1);
  assert.equal(cheeseRes.preview_image_url, 'https://cdn.example.com/mussarela-200g.jpg');
});

test('capa (preview_image_url e packaging_label) desacopla de reference_price: prioriza preferred_eans, depois mediana da embalagem e fallback', async () => {
  const ketchupNode: DiscoveryTaxonomyNode = {
    product_type_key: 'molhos_e_temperos__ketchup',
    display_name: 'Ketchup',
    product_type_label: 'Ketchup',
    culinary_form_class: 'paste_creamy',
    category: 'Mercearia',
    subcategoria: 'Molhos e Temperos',
    storage_location: 'Despensa',
    functional_family: null,
  };

  // Distribuição de embalagens: 10g (sachê outlier mais barato), 380g, 400g (mediana exata), 420g, 1010g (galão)
  const storeSkus: StoreSkuIndexRawRecord[] = [
    makeSku({
      id: 'sachet_10g',
      network: 'mambo',
      store_sku_id: 'k_10g',
      gtin: '7896102500011',
      store_product_name: 'Ketchup Sachê Individual 10g',
      price: 1.5, // Menor preço válido -> reference_price DEVE permanecer 1.50
      image_url: 'https://cdn.example.com/ketchup-10g.jpg',
      mapped_product_type_key: 'molhos_e_temperos__ketchup',
    }),
    makeSku({
      id: 'bottle_380g',
      network: 'paodeacucar',
      store_sku_id: 'k_380g',
      gtin: '7896102500028',
      store_product_name: 'Ketchup Tradicional 380g',
      price: 11.9,
      image_url: 'https://cdn.example.com/ketchup-380g.jpg',
      mapped_product_type_key: 'molhos_e_temperos__ketchup',
    }),
    makeSku({
      id: 'bottle_400g',
      network: 'stmarche',
      store_sku_id: 'k_400g',
      gtin: '7896102500035',
      store_product_name: 'Ketchup Tradicional 400g',
      price: 13.5,
      image_url: 'https://cdn.example.com/ketchup-400g.jpg',
      mapped_product_type_key: 'molhos_e_temperos__ketchup',
    }),
    makeSku({
      id: 'bottle_420g',
      network: 'naturaldaterra',
      store_sku_id: 'k_420g',
      gtin: '7896102500042',
      store_product_name: 'Ketchup Clássico 420g',
      price: 14.9,
      image_url: 'https://cdn.example.com/ketchup-420g.jpg',
      mapped_product_type_key: 'molhos_e_temperos__ketchup',
    }),
    makeSku({
      id: 'bulk_1010g',
      network: 'mambo',
      store_sku_id: 'k_1010g',
      gtin: '7896102500059',
      store_product_name: 'Ketchup Tradicional Galão 1010g',
      price: 26.9,
      image_url: 'https://cdn.example.com/ketchup-1010g.jpg',
      mapped_product_type_key: 'molhos_e_temperos__ketchup',
    }),
  ];

  const store = new InMemoryDiscoveryGraphStore({
    taxonomyNodes: [ketchupNode],
    storeSkus,
  });
  const activeWhitelistByKey = new Map([[ketchupNode.product_type_key, ketchupNode]]);

  // 1) Sem preferred_eans: capa deve escolher a embalagem mediana (400g), mantendo reference_price = 1.50 do sachê 10g
  const medianHydration = await hydrateOccasionTaxonomyKeysFromStoreSkuIndex({
    productTypeKeys: ['molhos_e_temperos__ketchup'],
    activeWhitelistByKey,
    store,
  });
  const medianNode = medianHydration.nodes_by_key.get('molhos_e_temperos__ketchup')!;
  assert.equal(medianNode.reference_price, 1.5);
  assert.equal(medianNode.reference_price_cents, 150);
  assert.equal(medianNode.reference_store_slug, 'mambo');
  assert.equal(medianNode.preview_image_url, 'https://cdn.example.com/ketchup-400g.jpg');
  assert.equal(medianNode.packaging_label, '400 g');

  // 2) Com preferred_eans apontando para o frasco de 1010g: capa DEVE priorizar o histórico do usuário, mantendo reference_price = 1.50
  const preferredHydration = await hydrateOccasionTaxonomyKeysFromStoreSkuIndex({
    productTypeKeys: ['molhos_e_temperos__ketchup'],
    activeWhitelistByKey,
    store,
    preferredEans: ['7896102500059'],
  });
  const preferredNode = preferredHydration.nodes_by_key.get('molhos_e_temperos__ketchup')!;
  assert.equal(preferredNode.reference_price, 1.5);
  assert.equal(preferredNode.reference_price_cents, 150);
  assert.equal(preferredNode.preview_image_url, 'https://cdn.example.com/ketchup-1010g.jpg');
  assert.equal(preferredNode.packaging_label, '1.01 kg');

  // 3) Fallback: quando nenhum SKU possui peso/embalagem parseável, escolhe o primeiro SKU válido com image_url
  const unmeasuredSkus = medianNode.skus.slice(0, 2).map((sku, idx) => ({
    ...sku,
    name: `Ketchup Artesanal Especial ${idx + 1}`,
    display_name: `Ketchup Artesanal Especial ${idx + 1}`,
    packaging_label: null,
    pack_size: null,
    normalized_quantity: null,
    preview_image_url: `https://cdn.example.com/fallback-${idx + 1}.jpg`,
    image_url: `https://cdn.example.com/fallback-${idx + 1}.jpg`,
  }));
  const fallbackCover = selectOccasionCoverSku({
    skus: unmeasuredSkus,
    culinaryFormClass: 'paste_creamy',
    taxonomyNode: ketchupNode,
  });
  assert.equal(fallbackCover.selection_reason, 'fallback_first_valid_image');
  assert.equal(fallbackCover.preview_image_url, 'https://cdn.example.com/fallback-1.jpg');
});

test('Descobertas por Ocasião suporta 8 slots e 12 nós distintos sem corte silencioso, resgata grafia/pipe/alias na whitelist ativa e mantém prompt atualizado para 2 a 8 slots', async () => {
  const promptDef = getPromptDefaultDefinition('mobile_discovery_occasion');
  assert.match(promptDef.system_instruction, /2 A 8 SLOTS/i);
  assert.match(promptDef.user_template, /2 a 8 slots/i);
  assert.match(promptDef.user_template, /10–20/i);

  const nodeDefs: Array<{ key: string; label: string; category: string; form: string }> = [
    { key: 'carnes_bovinas__picanha', label: 'Picanha', category: 'Carnes', form: 'fresh_in_natura' },
    { key: 'carnes_suinas__linguica_toscana', label: 'Linguiça Toscana', category: 'Carnes', form: 'fresh_in_natura' },
    { key: 'queijos__queijo_coalho', label: 'Queijo Coalho', category: 'Laticínios', form: 'ready_solid' },
    { key: 'padaria__pao_de_alho', label: 'Pão de Alho', category: 'Padaria', form: 'ready_solid' },
    { key: 'mercearia__farofa_pronta', label: 'Farofa Pronta', category: 'Mercearia', form: 'ready_solid' },
    { key: 'hortifruti__tomate', label: 'Tomate', category: 'Hortifruti', form: 'fresh_in_natura' },
    { key: 'hortifruti__cebola', label: 'Cebola', category: 'Hortifruti', form: 'fresh_in_natura' },
    { key: 'temperos__sal_grosso', label: 'Sal Grosso', category: 'Mercearia', form: 'dry_powder_granule' },
    { key: 'cervejas__cerveja_puro_malte', label: 'Cerveja Puro Malte', category: 'Bebidas', form: 'liquid_rtd' },
    { key: 'bebidas__agua_mineral', label: 'Água Mineral', category: 'Bebidas', form: 'liquid_rtd' },
    { key: 'sobremesas__sorvete', label: 'Sorvete', category: 'Congelados', form: 'frozen_prepared' },
    { key: 'churrasco__carvao_vegetal', label: 'Carvão Vegetal', category: 'Utilidades', form: 'non_food' },
  ];

  const taxonomyNodes: DiscoveryTaxonomyNode[] = nodeDefs.map((d) => ({
    product_type_key: d.key,
    display_name: d.label,
    product_type_label: d.label,
    culinary_form_class: d.form,
    category: d.category,
    subcategoria: d.category,
    storage_location: 'Despensa',
    functional_family: null,
  }));

  const networks = ['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra'] as const;
  const storeSkus: StoreSkuIndexRawRecord[] = [];
  for (const def of nodeDefs) {
    for (let netIdx = 0; netIdx < networks.length; netIdx += 1) {
      const net = networks[netIdx]!;
      storeSkus.push(
        makeSku({
          id: `${net}__${def.key}`,
          network: net,
          store_sku_id: `${net}_${def.key}`,
          gtin: null,
          store_product_name: `${def.label} Selecionado ${net} 500g`,
          price: 10 + netIdx * 2,
          regular_price: 12 + netIdx * 2,
          mapped_product_type_key: def.key,
        }),
      );
    }
  }

  const store = new InMemoryDiscoveryGraphStore({ taxonomyNodes, storeSkus });

  const plan = await generateHydratedOccasionPlan(
    {
      occasionQuery: 'Churrasco completo de fim de semana em casa de praia para 10 pessoas',
      householdContext: '10 adultos, 2 dias',
      pantryContext: 'Casa de temporada (despensa vazia)',
    },
    {
      store,
      promptStore: new InMemoryPromptRegistryStore(),
      modelRunner: async () => ({
        occasion_title: 'Churrasco Completo de Fim de Semana',
        occasion_summary: 'Plano generoso para 10 adultos com carnes, entradas, acompanhamentos, bebidas e brasa.',
        slots: [
          {
            slot_id: 'proteinas',
            slot_title: 'Proteínas na Brasa',
            items: [
              // Formato com linha inteira pipe da whitelist -> deve ser resgatado
              { product_type_key: 'carnes_bovinas__picanha|Picanha|fresh_in_natura', quantity: 3, unit: 'kg', subtitle: 'Corte principal da grelha', reason: 'Principal corte para 10 adultos.' },
              // Divergência de underscore simples -> deve ser resgatado contra whitelist ativa
              { product_type_key: 'carnes_suinas_linguica_toscana', quantity: 2, unit: 'kg', subtitle: 'Linguiça para abrir a brasa', reason: 'Complemento clássico de churrasco.' },
            ],
          },
          {
            slot_id: 'entradas',
            slot_title: 'Entradas & Petiscos',
            items: [
              // Alias pelo rótulo de um nó na whitelist ativa -> deve ser resgatado
              { product_type_key: 'Queijo Coalho', quantity: 4, unit: 'un', subtitle: 'Espetinhos de queijo na brasa', reason: 'Entrada rápida enquanto a carne assa.' },
              { product_type_key: 'padaria__pao_de_alho', quantity: 4, unit: 'un', subtitle: 'Pão de alho assado', reason: 'Acompanhamento de entrada muito pedido.' },
            ],
          },
          {
            slot_id: 'acompanhamentos',
            slot_title: 'Acompanhamentos',
            items: [
              { product_type_key: 'mercearia__farofa_pronta', quantity: 2, unit: 'un', subtitle: 'Farofa crocante para servir', reason: 'Complementa carnes grelhadas.' },
            ],
          },
          {
            slot_id: 'vinagrete',
            slot_title: 'Vinagrete Fresco',
            items: [
              { product_type_key: 'hortifruti__tomate', quantity: 1.5, unit: 'kg', subtitle: 'Tomate maduro para vinagrete', reason: 'Base fresca do vinagrete.' },
              { product_type_key: 'hortifruti__cebola', quantity: 1, unit: 'kg', subtitle: 'Cebola para vinagrete e grelha', reason: 'Equilibra o tempero do vinagrete.' },
            ],
          },
          {
            slot_id: 'temperos',
            slot_title: 'Temperos',
            items: [
              { product_type_key: 'temperos__sal_grosso', quantity: 1, unit: 'kg', subtitle: 'Sal grosso para carnes', reason: 'Tempero essencial na churrasqueira.' },
            ],
          },
          {
            slot_id: 'bebidas',
            slot_title: 'Bebidas & Hidratação',
            items: [
              { product_type_key: 'cervejas__cerveja_puro_malte', quantity: 24, unit: 'un', subtitle: 'Cerveja gelada para o grupo', reason: 'Harmonização clássica com brasa.' },
              { product_type_key: 'bebidas__agua_mineral', quantity: 12, unit: 'l', subtitle: 'Água mineral para hidratação', reason: 'Hidratação durante todo o evento.' },
            ],
          },
          {
            slot_id: 'sobremesa',
            slot_title: 'Sobremesa',
            items: [
              { product_type_key: 'sobremesas__sorvete', quantity: 2, unit: 'un', subtitle: 'Sorvete para fechar o almoço', reason: 'Sobremesa prática para o grupo.' },
            ],
          },
          {
            slot_id: 'brasa_utilidades',
            slot_title: 'Brasa & Utilidades',
            items: [
              { product_type_key: 'churrasco__carvao_vegetal', quantity: 2, unit: 'un', subtitle: 'Carvão para manter a brasa', reason: 'Essencial para assar todas as rodadas.' },
              // Chave realmente inexistente fora da whitelist -> deve continuar sendo descartada
              { product_type_key: 'utilidades__acendedor_alucinado', quantity: 1, unit: 'un', subtitle: 'Fora da whitelist', reason: 'Teste de descarte seguro.' },
            ],
          },
        ],
        omitted_notes: ['Gelo em cubo (não coberto no catálogo atual)'],
      }),
    },
  );

  assert.equal(plan.slots.length, 8, 'Deve preservar todos os 8 slots temáticos sem cortar no 6º');
  assert.equal(plan.stats.total_items, 12, 'Deve hidratar todos os 12 nós distintos válidos');
  assert.deepEqual(plan.stats.discarded_out_of_whitelist_keys, ['utilidades__acendedor_alucinado']);

  const allHydratedKeys = plan.slots.flatMap((s) => s.items.map((i) => i.product_type_key));
  assert.ok(allHydratedKeys.includes('carnes_bovinas__picanha'));
  assert.ok(allHydratedKeys.includes('carnes_suinas__linguica_toscana'));
  assert.ok(allHydratedKeys.includes('queijos__queijo_coalho'));
  assert.ok(allHydratedKeys.includes('churrasco__carvao_vegetal'));
});

test('Hidratação N = n * 6 deduplica intra-rede antes do corte de 6, intercala round-robin por preço entre redes e mantém occasion-candidates balanceado com limit_per_node', async () => {
  const node: DiscoveryTaxonomyNode = {
    product_type_key: 'cervejas__cerveja_artesanal',
    display_name: 'Cerveja Artesanal',
    product_type_label: 'Cerveja Artesanal',
    culinary_form_class: 'liquid_rtd',
    category: 'Bebidas',
    subcategoria: 'Cervejas',
    storage_location: 'Geladeira',
    functional_family: null,
  };

  // Mambo muito mais barato (R$ 5..10), Pão de Açúcar médio (R$ 11..16),
  // Natural da Terra (R$ 17..22), St. Marche mais caro (R$ 23..28).
  // Além disso, Mambo tem 2 registros duplicados com o MESMO GTIN entre os mais recentes:
  // deduplicação intra-rede ANTES do slice(0, 6) garante 6 SKUs únicos de Mambo (N = 4 * 6 = 24).
  const basePrices: Record<'mambo' | 'paodeacucar' | 'naturaldaterra' | 'stmarche', number> = {
    mambo: 5,
    paodeacucar: 11,
    naturaldaterra: 17,
    stmarche: 23,
  };

  const storeSkus: StoreSkuIndexRawRecord[] = [];
  for (const net of ['mambo', 'paodeacucar', 'naturaldaterra', 'stmarche'] as const) {
    for (let i = 1; i <= 7; i += 1) {
      storeSkus.push(
        makeSku({
          id: `${net}_beer_${i}`,
          network: net,
          store_sku_id: `${net}_beer_${i}`,
          gtin: `789${net === 'mambo' ? '1' : net === 'paodeacucar' ? '2' : net === 'naturaldaterra' ? '3' : '4'}0000000${i}0`,
          store_product_name: `Cerveja Artesanal ${net} Estilo ${i} 500ml`,
          price: basePrices[net] + i - 1,
          regular_price: basePrices[net] + i + 1,
          updated_at: `2026-12-${String(20 - i).padStart(2, '0')}T12:00:00.000Z`,
          mapped_product_type_key: node.product_type_key,
        }),
      );
    }
  }
  // Registro duplicado intra-rede no Mambo (mesmo GTIN do mambo_beer_1, mais caro e recente)
  storeSkus.push(
    makeSku({
      id: 'mambo_beer_1_dup',
      network: 'mambo',
      store_sku_id: 'mambo_beer_1_dup',
      gtin: '7891000000010',
      store_product_name: 'Cerveja Artesanal mambo Estilo 1 500ml',
      price: 9.99,
      regular_price: 11.99,
      updated_at: '2026-12-21T12:00:00.000Z',
      mapped_product_type_key: node.product_type_key,
    }),
  );

  const store = new InMemoryDiscoveryGraphStore({ taxonomyNodes: [node], storeSkus });
  const whitelistMap = new Map([[node.product_type_key, node]]);

  const hydration = await hydrateOccasionTaxonomyKeysFromStoreSkuIndex({
    productTypeKeys: [node.product_type_key],
    activeWhitelistByKey: whitelistMap,
    store,
  });

  const hydratedNode = hydration.nodes_by_key.get(node.product_type_key)!;
  assert.ok(hydratedNode);
  assert.equal(hydratedNode.networks_with_stock.length, 4);
  assert.equal(hydratedNode.raw_selected_count, 24, 'Deve entregar 6 SKUs únicos por rede × 4 redes = 24');
  assert.equal(hydratedNode.skus.length, 24);

  // Rodada 0 (primeiros 4 itens) deve conter 1 SKU de cada rede, ordenado por menor preço
  assert.deepEqual(
    hydratedNode.skus.slice(0, 4).map((s) => s.reference_store_slug),
    ['mambo', 'paodeacucar', 'naturaldaterra', 'stmarche'],
  );
  // Rodada 1 (próximos 4 itens) também deve intercalar todas as 4 redes por preço
  assert.deepEqual(
    hydratedNode.skus.slice(4, 8).map((s) => s.reference_store_slug),
    ['mambo', 'paodeacucar', 'naturaldaterra', 'stmarche'],
  );

  // Mesmo quando occasion-candidates recebe limit_per_node = 8, todas as 4 redes ficam igualmente representadas (2 cada)
  const candidatesResult = await getOccasionCandidatesByTaxonomy(
    {
      productTypeKeys: [node.product_type_key],
      limitPerNode: 8,
    },
    { store },
  );
  const cands = candidatesResult.nodes[0]?.candidates ?? [];
  assert.equal(cands.length, 8);
  const countByNetwork = new Map<string, number>();
  for (const c of cands) {
    const slug = c.reference_store_slug ?? 'none';
    countByNetwork.set(slug, (countByNetwork.get(slug) ?? 0) + 1);
  }
  assert.equal(countByNetwork.get('mambo'), 2);
  assert.equal(countByNetwork.get('paodeacucar'), 2);
  assert.equal(countByNetwork.get('naturaldaterra'), 2);
  assert.equal(countByNetwork.get('stmarche'), 2);
});


