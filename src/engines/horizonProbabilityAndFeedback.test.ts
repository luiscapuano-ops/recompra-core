import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractVnfFromNfceUrl,
  isGenericStorePlaceholder,
  resolveSafePurchaseValorTotal,
} from './ingestion.ts';
import {
  analyzeItemRepurchase,
  applyFeedbackAndDecayToCycleAnchor,
  classifyProbabilityBand,
  computeHouseTripHorizonDays,
  computeRepurchaseProbability,
  evaluateAgoraNaoLadder,
  evaluateBuyNowOverdueDecay,
} from './repurchase.ts';
import {
  executeIngestPurchase,
  InMemoryIngestPurchaseStore,
} from '../functions/ingestPurchase.ts';
import {
  executeRecalculateUser,
  InMemoryRecalculateUserStore,
} from '../functions/recalculateUser.ts';
import {
  DISCOVERY_IMAGE_THEMES,
  InMemoryDiscoveryCatalogStore,
  refreshDiscoveryCatalogForInterest,
  resolvePreviewImageFromCatalog,
} from '../services/discoveryCatalogService.ts';
import { buildUserAppMirrorPayload } from '../functions/userAppMirrorRoutes.ts';

describe('Bloco 1 — Ingestão SEFAZ-SP/Infosimples, promoção sku_* -> GTIN e Discovery preview_image_url', () => {
  it('reconhece placeholders de processamento e calcula valorTotal seguro pela soma líquida ou vNF da urlNFCe', () => {
    assert.equal(isGenericStorePlaceholder('Cupom Fiscal (processando...)'), true);
    assert.equal(isGenericStorePlaceholder('Processando cupom...'), true);
    assert.equal(isGenericStorePlaceholder('Nota Fiscal Eletrônica'), true);
    assert.equal(isGenericStorePlaceholder('Supermercado Central Paulista'), false);

    // Extração de vNF em querystring e formato offline pipe
    assert.equal(
      extractVnfFromNfceUrl('https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica?p=35260000&vNF=142,85'),
      142.85,
    );
    assert.equal(
      extractVnfFromNfceUrl('https://www.nfce.fazenda.sp.gov.br/qrcode?p=352601|2|1|15|89.50|abc|1|hash'),
      89.5,
    );

    // Fallback pela soma líquida dos itens quando valorTotal <= 0
    assert.deepEqual(
      resolveSafePurchaseValorTotal({
        currentTotal: 0,
        items: [
          { valorTotal: 25.0, valorLiquido: 22.5 },
          { valorTotal: 17.5 },
        ],
      }),
      { value: 40, source: 'items_sum' },
    );

    // Fallback por vNF da urlNFCe quando itens estão vazios e valorTotal <= 0
    assert.deepEqual(
      resolveSafePurchaseValorTotal({
        currentTotal: 0,
        items: [],
        urlNfce: 'https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica?vNF=63.40',
      }),
      { value: 63.4, source: 'url_vnf' },
    );
  });

  it('promove ID provisório sku_* para <gtin> GS1 válido sem duplicar documento e preservando taxonomia/clean_display_name', async () => {
    const gtinValido = '7891000100103'; // dígito verificador GS1 EAN-13 válido
    const store = new InMemoryIngestPurchaseStore({
      globalCatalog: {
        sku_produto_teste_500g: {
          id: 'sku_produto_teste_500g',
          descricao_normalizada: 'PRODUTO TESTE 500G',
          clean_display_name: 'Produto Teste Tradicional 500g',
          display_name: 'Produto Teste Tradicional 500g',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Mercearia',
          produto_generico: 'Produto Teste',
          product_type_key: 'mercearia__produto_teste',
          product_type_label: 'Produto Teste',
          onde_guardamos_efetivo: 'Despensa/Armário',
          manual_override: true,
          aliases: ['produtoteste500g'],
        },
      },
      purchasesByUser: {
        uid_promo: {
          compra_promo_1: {
            id: 'compra_promo_1',
            estabelecimento: 'Cupom Fiscal (processando...)',
            data_compra: '2026-11-18T12:00:00.000Z',
            valor_total: 0,
            itens: [
              {
                descricaoOriginal: 'PRODUTO TESTE 500G',
                ean: gtinValido,
                quantidade: 2,
                valorUnitario: 12.5,
                valorTotal: 25.0,
              },
            ],
          },
        },
      },
    });

    const result = await executeIngestPurchase(
      {
        uid: 'uid_promo',
        compraId: 'compra_promo_1',
        source: 'nfce',
      },
      store,
      { enableAiFallback: false },
    );

    assert.equal(result.status, 200);
    // Documento sku_* antigo foi promovido e removido, ficando apenas o doc canônico pelo GTIN
    assert.equal(store.globalCatalog.has('sku_produto_teste_500g'), false);
    const promoted = store.globalCatalog.get(gtinValido);
    assert.ok(promoted, 'Documento canônico sob GTIN deve existir');
    assert.equal(promoted.clean_display_name, 'Produto Teste Tradicional 500g');
    assert.equal(promoted.manual_override, true);
    assert.equal(promoted.product_type_key, 'mercearia__produto_teste');

    // Valor total da compra caiu no fallback da soma líquida dos itens (25.0)
    const purchase = await store.getUserPurchase('uid_promo', 'compra_promo_1');
    assert.ok(purchase);
    assert.equal(purchase.valor_total, 25);
  });

  it('enriquece discovery_catalog com image_theme fechado (20 chaves) e preview_image_url do global_products_catalog sem exigir PEXELS_API_KEY', async () => {
    const store = new InMemoryDiscoveryCatalogStore();
    store.activeTaxonomyNodes = [
      {
        product_type_key: 'vinhos_e_espumantes__vinho_tinto',
        label: 'Vinho Tinto',
        categoria_macro: 'Bebidas',
        storage_location: 'Despensa/Armário',
      },
    ];
    store.catalogPreviewImages = [
      {
        product_type_key: 'vinhos_e_espumantes__vinho_tinto',
        display_name: 'Vinho Tinto Seco Reserva 750ml',
        image_url: 'https://cdn.exemplo.com/img/vinho-tinto.jpg',
      },
      {
        product_type_key: null,
        display_name: 'Queijo Maturado Artesanal 200g',
        image_url: 'https://cdn.exemplo.com/img/queijo-maturado.jpg',
      },
    ];

    assert.equal(DISCOVERY_IMAGE_THEMES.length, 20);

    const directMatch = resolvePreviewImageFromCatalog(
      {
        product_type_key: 'vinhos_e_espumantes__vinho_tinto',
        display_name: 'Vinho Tinto Seco',
        search_query: 'vinho tinto seco',
      },
      store.catalogPreviewImages,
    );
    assert.equal(directMatch, 'https://cdn.exemplo.com/img/vinho-tinto.jpg');

    const lexicalMatch = resolvePreviewImageFromCatalog(
      {
        product_type_key: null,
        display_name: 'Queijo Maturado para Tábua',
        search_query: 'queijo maturado artesanal',
      },
      store.catalogPreviewImages,
    );
    assert.equal(lexicalMatch, 'https://cdn.exemplo.com/img/queijo-maturado.jpg');

    const refreshed = await refreshDiscoveryCatalogForInterest({
      interestId: 'vinhos_espumantes',
      generatedBy: 'admin_manual',
      updatedBy: 'test_admin',
      store,
      generator: async () => ({
        model: 'gemini-3.5-flash-lite',
        items: [
          {
            item_id: 'vinho_tinto_seco',
            display_name: 'Vinho Tinto Seco',
            search_query: 'vinho tinto seco',
            product_type_key: 'vinhos_e_espumantes__vinho_tinto',
            slot_role: 'vinho tinto',
            reason: 'Combina com massas e carnes.',
            default_qty: 1,
            unit: 'UN',
            storage_location: 'Despensa/Armário',
            contains_tags: ['alcool'],
            affinity_tags: ['gourmet'],
            image_theme: 'vinho_tinto',
          },
          {
            item_id: 'espumante_brut',
            display_name: 'Espumante Brut',
            search_query: 'espumante brut',
            product_type_key: null,
            slot_role: 'espumante',
            reason: 'Ótimo para brindes e entradas.',
            default_qty: 1,
            unit: 'UN',
            storage_location: 'Geladeira',
            contains_tags: ['alcool'],
            affinity_tags: ['gourmet'],
            image_theme: 'chave_invalida_para_testar_fallback',
          },
        ],
      }),
    });

    assert.equal(refreshed.doc.items.length, 2);
    assert.equal(refreshed.doc.items[0]!.image_theme, 'vinho_tinto');
    assert.equal(
      refreshed.doc.items[0]!.preview_image_url,
      'https://cdn.exemplo.com/img/vinho-tinto.jpg',
    );
    assert.equal(refreshed.doc.items[1]!.image_theme, 'espumante');
    assert.equal(refreshed.doc.items[1]!.preview_image_url, null);
  });
});

describe('Bloco 2 — Horizonte de Compra da Casa (H), Probabilidade Contínua e Lógica Inteligente de 2 Botões', () => {
  it('calcula Horizonte da Casa (H) pela mediana das viagens de abastecimento e usa fallback de household_profile (7d/14d/30d)', () => {
    // 4 viagens de abastecimento (>= 3 itens) a cada 14 dias + 1 compra pontual de 1 item no meio (ignorada)
    const horizonSupply = computeHouseTripHorizonDays({
      trips: [
        { date: '2026-09-01T12:00:00.000Z', itemCount: 12 },
        { date: '2026-09-04T12:00:00.000Z', itemCount: 1 }, // compra pontual
        { date: '2026-09-15T12:00:00.000Z', itemCount: 10 },
        { date: '2026-09-29T12:00:00.000Z', itemCount: 14 },
        { date: '2026-10-13T12:00:00.000Z', itemCount: 11 },
      ],
    });
    assert.equal(horizonSupply, 14);

    // Fallback para frequência do household_profile quando não há histórico suficiente
    assert.equal(computeHouseTripHorizonDays({ householdShoppingFrequency: 'Toda semana' }), 7);
    assert.equal(computeHouseTripHorizonDays({ householdShoppingFrequency: 'A cada 15 dias' }), 14);
    assert.equal(computeHouseTripHorizonDays({ householdShoppingFrequency: 'Uma vez por mês' }), 30);
    assert.equal(computeHouseTripHorizonDays({}), 7);
  });

  it('calcula curva logística suave de repurchase_probability (0..100%) com faixas e teto para irregular / basal_v6', () => {
    assert.equal(classifyProbabilityBand(80), 'high_certainty');
    assert.equal(classifyProbabilityBand(75), 'high_certainty');
    assert.equal(classifyProbabilityBand(62), 'worth_checking');
    assert.equal(classifyProbabilityBand(50), 'worth_checking');
    assert.equal(classifyProbabilityBand(49), 'low');

    // Item regular de ciclo 20d, H=7d:
    const early = computeRepurchaseProbability({
      elapsedDays: 3,
      houseTripHorizonDays: 7,
      cycleDays: 20,
      dispersionDays: 2,
      confidence: 'high',
    });
    assert.ok(early.repurchaseProbability < 30);
    assert.equal(early.probabilityBand, 'low');

    const mid = computeRepurchaseProbability({
      elapsedDays: 13,
      houseTripHorizonDays: 7,
      cycleDays: 20,
      dispersionDays: 2,
      confidence: 'high',
    });
    assert.equal(mid.repurchaseProbability, 50);
    assert.equal(mid.probabilityBand, 'worth_checking');

    const nearTrip = computeRepurchaseProbability({
      elapsedDays: 18,
      houseTripHorizonDays: 7,
      cycleDays: 20,
      dispersionDays: 2,
      confidence: 'high',
    });
    assert.ok(nearTrip.repurchaseProbability >= 75);
    assert.equal(nearTrip.probabilityBand, 'high_certainty');

    // Teto conceitual para basal_v6 sem histórico real (nunca atinge high_certainty)
    const basalCapped = computeRepurchaseProbability({
      elapsedDays: 30,
      houseTripHorizonDays: 7,
      cycleDays: 14,
      confidence: 'low',
      isBasalWithoutRealHistory: true,
    });
    assert.ok(basalCapped.repurchaseProbability <= 72);
    assert.equal(basalCapped.probabilityBand, 'worth_checking');

    // Teto conceitual para item irregular
    const irregularCapped = computeRepurchaseProbability({
      elapsedDays: 35,
      houseTripHorizonDays: 7,
      cycleDays: 14,
      confidence: 'medium',
      isIrregular: true,
    });
    assert.ok(irregularCapped.repurchaseProbability <= 74);
  });

  it('aplica trava de 1 voto por janela e escada de 3 passos no botão agora_nao (snooze -> alonga -> inativo; NF reseta)', () => {
    const purchases = ['2026-10-01T12:00:00.000Z', '2026-10-15T12:00:00.000Z', '2026-10-29T12:00:00.000Z'];

    // Trava anti-duplicata: clicar de manhã, à noite e 2 dias depois conta estritamente como 1 único voto
    const dedupLadder = evaluateAgoraNaoLadder({
      rawEvents: [
        { type: 'agora_nao', date: '2026-11-10T09:00:00.000Z' },
        { type: 'agora_nao', date: '2026-11-10T21:00:00.000Z' },
        { type: 'agora_nao', date: '2026-11-12T10:00:00.000Z' },
        { type: 'agora_nao', date: '2026-11-15T10:00:00.000Z' }, // ainda dentro do snooze de 7d (até 17/11)
      ],
      uniquePurchaseDatesAsc: purchases,
      referenceDateIso: '2026-11-12T12:00:00.000Z',
      houseTripHorizonDays: 7,
    });
    assert.equal(dedupLadder.voteCount, 1);
    assert.equal(dedupLadder.deduplicatedCount, 3);
    assert.equal(dedupLadder.step, 1);
    assert.equal(dedupLadder.isCurrentlySnoozed, true);
    assert.equal(dedupLadder.cycleMultiplier, 1);

    // Passo 1 no motor completo: snooze de 7d, probabilidade derrubada, ciclo intacto (14d com prior=14d)
    const step1Pred = analyzeItemRepurchase({
      productTypeKey: 'laticinios__item_teste',
      displayName: 'Item Teste',
      referenceDate: '2026-11-13T12:00:00.000Z',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 14,
      strictRecurringGatekeeper: false,
      instances: purchases.map((d) => ({ date: d, quantity: 1, unitPrice: 8 })),
      preference: {
        feedback_history: [
          { type: 'agora_nao', date: '2026-11-10T09:00:00.000Z' },
          { type: 'agora_nao', date: '2026-11-10T21:00:00.000Z' },
        ],
      },
    });
    assert.equal(step1Pred.estimatedCycleDays, 14);
    assert.equal(step1Pred.feedbackCalibratedCycle, false);
    assert.equal(step1Pred.urgencyStatus, 'not_needed');
    assert.equal(step1Pred.probabilityBand, 'low');
    assert.ok(step1Pred.repurchaseProbability <= 18);
    assert.equal(step1Pred.agoraNaoConsecutiveVotes, 1);
    assert.ok(step1Pred.snoozedUntil);

    // Passo 2: 2º voto em nova janela após snooze 1 expirar -> snooze limpo sem distorcer taxa/ciclo
    const step2Pred = analyzeItemRepurchase({
      productTypeKey: 'laticinios__item_teste',
      displayName: 'Item Teste',
      referenceDate: '2026-11-20T12:00:00.000Z',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 14,
      strictRecurringGatekeeper: false,
      instances: purchases.map((d) => ({ date: d, quantity: 1, unitPrice: 8 })),
      preference: {
        feedback_history: [
          { type: 'agora_nao', date: '2026-11-10T09:00:00.000Z' },
          { type: 'agora_nao', date: '2026-11-18T12:00:00.000Z' },
        ],
      },
    });
    assert.equal(step2Pred.agoraNaoConsecutiveVotes, 2);
    assert.equal(step2Pred.urgencyStatus, 'not_needed');
    assert.equal(step2Pred.feedbackCalibratedCycle, false);
    assert.equal(step2Pred.estimatedCycleDays, 14);
    assert.ok(step2Pred.snoozedUntil);

    // Passo 3: 3º voto consecutivo em nova janela (após 25/11 -> em 26/11) move para inactive
    const step3Pred = analyzeItemRepurchase({
      productTypeKey: 'laticinios__item_teste',
      displayName: 'Item Teste',
      referenceDate: '2026-11-27T12:00:00.000Z',
      houseTripHorizonDays: 7,
      strictRecurringGatekeeper: false,
      instances: purchases.map((d) => ({ date: d, quantity: 1, unitPrice: 8 })),
      preference: {
        feedback_history: [
          { type: 'agora_nao', date: '2026-11-10T09:00:00.000Z' },
          { type: 'agora_nao', date: '2026-11-18T12:00:00.000Z' },
          { type: 'agora_nao', date: '2026-11-26T12:00:00.000Z' },
        ],
      },
    });
    assert.equal(step3Pred.agoraNaoConsecutiveVotes, 3);
    assert.equal(step3Pred.urgencyStatus, 'inactive');
    assert.equal(step3Pred.repurchaseProbability, 0);

    // Nova NF posterior aos 3 votos reseta a escada completamente
    const afterNewNf = analyzeItemRepurchase({
      productTypeKey: 'laticinios__item_teste',
      displayName: 'Item Teste',
      referenceDate: '2026-12-10T12:00:00.000Z',
      houseTripHorizonDays: 7,
      strictRecurringGatekeeper: false,
      instances: [
        ...purchases.map((d) => ({ date: d, quantity: 1, unitPrice: 8 })),
        { date: '2026-12-01T12:00:00.000Z', quantity: 1, unitPrice: 8 },
      ],
      preference: {
        feedback_history: [
          { type: 'agora_nao', date: '2026-11-10T09:00:00.000Z' },
          { type: 'agora_nao', date: '2026-11-18T12:00:00.000Z' },
          { type: 'agora_nao', date: '2026-11-26T12:00:00.000Z' },
        ],
      },
    });
    assert.equal(afterNewNf.agoraNaoConsecutiveVotes, 0);
    assert.notEqual(afterNewNf.urgencyStatus, 'inactive');
  });

  it('mantém quero_comprar 100% neutro na previsão, diferencia ainda_tenho (calibra ciclo só com daysUntilNext <= 0) e nao_tenho_interesse direto para inactive', () => {
    const baseInstances = [
      { date: '2026-10-01T12:00:00.000Z', quantity: 1, unitPrice: 12 },
      { date: '2026-10-21T12:00:00.000Z', quantity: 1, unitPrice: 12 },
    ]; // 2 compras = ciclo 20d (próxima natural: 2026-11-10)

    // 1. `quero_comprar` precoce (10 dias após 21/10): 100% neutro — resultado idêntico ao baseline sem feedback
    const baselineEarly = analyzeItemRepurchase({
      productTypeKey: 'mercearia__item_qc',
      displayName: 'Item QC',
      referenceDate: '2026-11-01T12:00:00.000Z',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
    });
    const earlyQuero = analyzeItemRepurchase({
      productTypeKey: 'mercearia__item_qc',
      displayName: 'Item QC',
      referenceDate: '2026-11-01T12:00:00.000Z',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
      preference: {
        feedback_history: [{ type: 'quero_comprar', date: '2026-10-31T12:00:00.000Z' }],
      },
    });
    assert.equal(earlyQuero.urgencyStatus, baselineEarly.urgencyStatus);
    assert.equal(earlyQuero.urgencyStatus, 'not_needed');
    assert.equal(earlyQuero.urgencyScore, baselineEarly.urgencyScore);
    assert.equal(earlyQuero.daysUntilNext, baselineEarly.daysUntilNext);
    assert.equal(earlyQuero.daysUntilNext, 9);
    assert.equal(earlyQuero.predictedNextDate, baselineEarly.predictedNextDate);
    assert.equal(earlyQuero.predictedNextDate, '2026-11-10');
    assert.equal(earlyQuero.estimatedCycleDays, 20);
    assert.equal(earlyQuero.rawEstimatedCycleDays, 20);
    assert.equal(earlyQuero.feedbackCalibratedCycle, false);
    assert.equal(earlyQuero.cycleCalculationMode, baselineEarly.cycleCalculationMode);
    assert.equal(earlyQuero.repurchaseProbability, baselineEarly.repurchaseProbability);
    assert.equal(earlyQuero.probabilityBand, baselineEarly.probabilityBand);
    assert.equal(earlyQuero.confidenceReason, baselineEarly.confidenceReason);
    assert.equal(earlyQuero.activeFeedbackType, undefined);

    // 2. `quero_comprar` dentro da janela esperada (17 dias após 21/10): igualmente 100% neutro
    const baselineInWindow = analyzeItemRepurchase({
      productTypeKey: 'mercearia__item_qc',
      displayName: 'Item QC',
      referenceDate: '2026-11-08T12:00:00.000Z',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
    });
    const inWindowQuero = analyzeItemRepurchase({
      productTypeKey: 'mercearia__item_qc',
      displayName: 'Item QC',
      referenceDate: '2026-11-08T12:00:00.000Z',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
      preference: {
        feedback_history: [{ type: 'quero_comprar', date: '2026-11-07T12:00:00.000Z' }],
      },
    });
    assert.equal(inWindowQuero.urgencyStatus, baselineInWindow.urgencyStatus);
    assert.equal(inWindowQuero.daysUntilNext, baselineInWindow.daysUntilNext);
    assert.equal(inWindowQuero.predictedNextDate, baselineInWindow.predictedNextDate);
    assert.equal(inWindowQuero.estimatedCycleDays, 20);
    assert.equal(inWindowQuero.feedbackCalibratedCycle, false);
    assert.equal(inWindowQuero.cycleCalculationMode, baselineInWindow.cycleCalculationMode);
    assert.equal(inWindowQuero.repurchaseProbability, baselineInWindow.repurchaseProbability);
    assert.equal(inWindowQuero.probabilityBand, baselineInWindow.probabilityBand);
    assert.equal(inWindowQuero.confidenceReason, baselineInWindow.confidenceReason);

    // 3. `ainda_tenho` com previsão no futuro (`daysUntilNext = +1 > 0` em 09/11): confirmação 100% neutra (não altera ciclo nem data)
    const stillHaveFuture = analyzeItemRepurchase({
      productTypeKey: 'mercearia__item_qc',
      displayName: 'Item QC',
      referenceDate: '2026-11-09T12:00:00.000Z',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
      preference: {
        feedback_history: [
          { type: 'ainda_tenho', date: '2026-10-20T12:00:00.000Z' }, // daysUntilNext = +1 > 0
          { type: 'ainda_tenho', date: '2026-11-09T12:00:00.000Z' }, // daysUntilNext = +1 > 0
        ],
      },
    });
    assert.equal(stillHaveFuture.estimatedCycleDays, 20);
    assert.equal(stillHaveFuture.feedbackCalibratedCycle, false);
    assert.equal(stillHaveFuture.householdConsumptionFactor, 1);
    assert.notEqual(stillHaveFuture.cycleCalculationMode, 'feedback_adjusted');
    assert.equal(stillHaveFuture.daysUntilNext, 1);
    assert.equal(stillHaveFuture.urgencyStatus, 'soon');

    // 4. `acabou` (sinônimo de `acabou_antes`) continua calibrando a taxa (+15%) normalmente
    const acabouEarly = analyzeItemRepurchase({
      productTypeKey: 'mercearia__item_qc',
      displayName: 'Item QC',
      referenceDate: '2026-11-01T12:00:00.000Z',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
      preference: {
        feedback_history: [{ type: 'acabou', date: '2026-10-31T12:00:00.000Z' }],
      },
    });
    assert.equal(acabouEarly.urgencyStatus, 'buy_now');
    assert.equal(acabouEarly.feedbackCalibratedCycle, true);
    assert.ok(acabouEarly.estimatedCycleDays !== null && acabouEarly.estimatedCycleDays < 20);

    // 5. `nao_tenho_interesse` vai direto para inactive no 1º clique
    const escapeValve = analyzeItemRepurchase({
      productTypeKey: 'mercearia__item_qc',
      displayName: 'Item QC',
      referenceDate: '2026-11-08T12:00:00.000Z',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
      preference: {
        feedback_history: [{ type: 'nao_tenho_interesse', date: '2026-11-07T12:00:00.000Z' }],
      },
    });
    assert.equal(escapeValve.urgencyStatus, 'inactive');
    assert.equal(escapeValve.repurchaseProbability, 0);

    // 6. Mesmo contrato no helper basal (`applyFeedbackAndDecayToCycleAnchor`): `quero_comprar` 100% neutro
    const basalBaseline = applyFeedbackAndDecayToCycleAnchor({
      baseCycleDays: 20,
      anchorDateIso: '2026-10-21T12:00:00.000Z',
      referenceDateIso: '2026-11-01T12:00:00.000Z',
      houseTripHorizonDays: 7,
      isBasalWithoutRealPurchase: true,
    });
    const basalQuero = applyFeedbackAndDecayToCycleAnchor({
      baseCycleDays: 20,
      anchorDateIso: '2026-10-21T12:00:00.000Z',
      referenceDateIso: '2026-11-01T12:00:00.000Z',
      houseTripHorizonDays: 7,
      preference: {
        feedback_history: [{ type: 'quero_comprar', date: '2026-10-31T12:00:00.000Z' }],
      },
      isBasalWithoutRealPurchase: true,
    });
    assert.equal(basalQuero.urgencyStatus, basalBaseline.urgencyStatus);
    assert.equal(basalQuero.urgencyStatus, 'not_needed');
    assert.equal(basalQuero.daysUntilNext, basalBaseline.daysUntilNext);
    assert.equal(basalQuero.daysUntilNext, 9);
    assert.equal(basalQuero.predictedNextDateIso, basalBaseline.predictedNextDateIso);
    assert.equal(basalQuero.effectiveCycleDays, 20);
    assert.equal(basalQuero.feedbackCalibratedCycle, false);
    assert.equal(basalQuero.repurchaseProbability, basalBaseline.repurchaseProbability);
    assert.equal(basalQuero.probabilityBand, basalBaseline.probabilityBand);
    assert.equal(basalQuero.reason, basalBaseline.reason);
    assert.equal(basalQuero.activeFeedbackType, undefined);

    const basalAindaFuture = applyFeedbackAndDecayToCycleAnchor({
      baseCycleDays: 20,
      anchorDateIso: '2026-10-21T12:00:00.000Z',
      referenceDateIso: '2026-11-09T12:00:00.000Z',
      houseTripHorizonDays: 7,
      preference: {
        feedback_history: [{ type: 'ainda_tenho', date: '2026-11-09T12:00:00.000Z' }], // daysUntilNext = +1 > 0
      },
      isBasalWithoutRealPurchase: true,
    });
    assert.equal(basalAindaFuture.effectiveCycleDays, 20);
    assert.equal(basalAindaFuture.feedbackCalibratedCycle, false);
    assert.equal(basalAindaFuture.householdConsumptionFactor, 1);
    assert.equal(basalAindaFuture.daysUntilNext, 1);
    assert.equal(basalAindaFuture.urgencyStatus, 'soon');
  });

  it('persiste repurchase_probability, house_trip_horizon_days, probability_band e urgency_status retrocompatível em metricas_previsoes no executeRecalculateUser', async () => {
    const store = new InMemoryRecalculateUserStore({
      globalCatalog: [
        {
          id: 'cat_h_1',
          ean: '7890000800001',
          descricao: 'ITEM REGULAR A',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Mercearia',
          produto_generico: 'Item Regular A',
          product_type_key: 'mercearia__item_regular_a',
          product_type_label: 'Item Regular A',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
        {
          id: 'cat_h_2',
          ean: '7890000800002',
          descricao: 'ITEM REGULAR B',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Mercearia',
          produto_generico: 'Item Regular B',
          product_type_key: 'mercearia__item_regular_b',
          product_type_label: 'Item Regular B',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
        {
          id: 'cat_h_3',
          ean: '7890000800003',
          descricao: 'ITEM REGULAR C',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Mercearia',
          produto_generico: 'Item Regular C',
          product_type_key: 'mercearia__item_regular_c',
          product_type_label: 'Item Regular C',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
      purchasesByUser: {
        uid_h: [
          // 3 viagens de abastecimento a cada 7 dias (H = 7d)
          {
            id: 'nf_h_1',
            data_emissao: '2026-10-20T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM REGULAR A', ean: '7890000800001', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM REGULAR B', ean: '7890000800002', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM REGULAR C', ean: '7890000800003', quantidade: 1, valorUnitario: 10 },
            ],
          },
          {
            id: 'nf_h_2',
            data_emissao: '2026-10-27T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM REGULAR A', ean: '7890000800001', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM REGULAR B', ean: '7890000800002', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM REGULAR C', ean: '7890000800003', quantidade: 1, valorUnitario: 10 },
            ],
          },
          {
            id: 'nf_h_3',
            data_emissao: '2026-11-03T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM REGULAR A', ean: '7890000800001', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM REGULAR B', ean: '7890000800002', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM REGULAR C', ean: '7890000800003', quantidade: 1, valorUnitario: 10 },
            ],
          },
        ],
      },
      householdProfilesByUser: {
        uid_h: {
          onboardingVersion: 'v6',
          completedAt: '2026-10-01T12:00:00.000Z',
          answers: { shoppingFrequency: 'Toda semana', adultMen: 1, adultWomen: 1 },
          basalCartItems: [
            {
              product_type_key: 'bebidas__item_basal_teste',
              produto_generico: 'Item Basal Teste',
              categoria_macro: 'Bebidas',
              subcategoria: 'Bebidas',
              onde_guardamos_efetivo: 'Despensa/Armário',
              adjustedCycleDays: 14,
              dose: 1,
              unit: 'UN',
            },
          ],
        },
      },
    });

    const summary = await executeRecalculateUser(
      { uid: 'uid_h', reference_date: '2026-11-09T12:00:00.000Z' },
      store,
    );

    assert.equal(summary.house_trip_horizon_days, 7);
    const metrics = store.metricsByUser.get('uid_h')!;

    const realItem = metrics.get('mercearia__item_regular_a')!;
    assert.equal(realItem.house_trip_horizon_days, 7);
    assert.equal(typeof realItem.repurchase_probability, 'number');
    assert.ok((realItem.repurchase_probability as number) >= 50);
    assert.ok(
      realItem.probability_band === 'high_certainty' || realItem.probability_band === 'worth_checking',
    );
    assert.equal(realItem.urgency_status, 'soon'); // alinhado ao horizonte H=7d!

    const basalItem = metrics.get('bebidas__item_basal_teste')!;
    assert.equal(basalItem.house_trip_horizon_days, 7);
    assert.equal(typeof basalItem.repurchase_probability, 'number');
    assert.ok((basalItem.repurchase_probability as number) <= 72); // teto basal_v6
    assert.ok(
      basalItem.probability_band === 'worth_checking' || basalItem.probability_band === 'low',
    );
  });
});

describe('Higiene guiada por product_taxonomy ativa, deduplicação de preferências, reativação via quero_comprar e auditoria do Espelho', () => {
  it('filtra estritamente chaves fora de product_taxonomy ativa em executeRecalculateUser e buildUserAppMirrorPayload (sem hardcoding)', async () => {
    const taxonomyDocs = [
      {
        id: 'laticinios__leite_integral',
        product_type_key: 'laticinios__leite_integral',
        produto_generico: 'Leite Integral',
        product_type_label: 'Leite Integral',
        active: true,
      },
      {
        id: 'legado__no_desativado',
        product_type_key: 'legado__no_desativado',
        produto_generico: 'Nó Desativado',
        active: false,
      },
    ];

    const store = new InMemoryRecalculateUserStore({
      productTaxonomy: taxonomyDocs,
      globalCatalog: [
        {
          id: 'cat_leite_1',
          ean: '7890000900001',
          descricao: 'LEITE INTEGRAL 1L',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Laticínios',
          produto_generico: 'Leite Integral',
          product_type_key: 'laticinios__leite_integral',
          product_type_label: 'Leite Integral',
          onde_guardamos_efetivo: 'Geladeira',
        },
      ],
      purchasesByUser: {
        uid_hygiene: [
          {
            id: 'nf_1',
            data_emissao: '2026-10-15T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'LEITE INTEGRAL 1L', ean: '7890000900001', quantidade: 1, valorUnitario: 6 }],
          },
          {
            id: 'nf_2',
            data_emissao: '2026-10-29T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'LEITE INTEGRAL 1L', ean: '7890000900001', quantidade: 1, valorUnitario: 6 }],
          },
        ],
      },
      itemPreferencesByUser: {
        uid_hygiene: [
          {
            id: 'laticinios__leite_integral',
            product_type_key: 'laticinios__leite_integral',
            customCycleDays: 10,
            isManualFrequency: true,
            updatedAt: '2026-11-01T12:00:00.000Z',
          },
          {
            id: 'system_metadata_doc',
            product_type_key: 'sistema__chave_fantasma',
            excludedFromHouse: true,
            updatedAt: '2026-11-01T12:00:00.000Z',
          },
          {
            id: 'legado__no_desativado',
            product_type_key: 'legado__no_desativado',
            excludedFromHouse: true,
            updatedAt: '2026-11-01T12:00:00.000Z',
          },
        ],
      },
      feedbackEventsByUser: {
        uid_hygiene: [
          {
            id: 'fb_valid',
            product_type_key: 'laticinios__leite_integral',
            acao: 'quero_comprar',
            timestamp: '2026-11-05T15:00:00.000Z',
          },
          {
            id: 'fb_legacy_inactive',
            product_type_key: 'legado__no_desativado',
            acao: 'agora_nao',
            timestamp: '2026-11-06T10:00:00.000Z',
          },
          {
            id: 'fb_system_doc',
            itemKey: 'doc_sistema_fora_taxonomia',
            acao: 'nao_tenho_interesse',
            timestamp: '2026-11-06T11:00:00.000Z',
          },
        ],
      },
    });

    const summary = await executeRecalculateUser(
      { uid: 'uid_hygiene', reference_date: '2026-11-06T12:00:00.000Z' },
      store,
    );

    // 2 preferências fora da taxonomia ativa e 2 feedbacks fora da taxonomia ativa foram ignorados
    assert.equal(summary.unresolved_item_preferences_count, 2);
    assert.equal(summary.unresolved_feedback_count, 2);

    const leiteMetric = store.metricsByUser.get('uid_hygiene')!.get('laticinios__leite_integral')!;
    assert.equal(leiteMetric.urgency_status, 'soon');
    assert.equal(leiteMetric.days_until_next_purchase, 2);
    assert.equal(leiteMetric.estimated_cycle_days, 10);

    // No Espelho do App, docs fora da taxonomia ativa também são filtrados
    const mirror = buildUserAppMirrorPayload(
      'uid_hygiene',
      {
        userDoc: { id: 'uid_hygiene', displayName: 'Usuário Teste' },
        householdProfileDoc: null,
        metricsDocs: [{ ...leiteMetric, id: 'laticinios__leite_integral' }],
        comprasDocs: [],
        feedbackDocs: await store.listUserFeedbackEvents('uid_hygiene'),
        itemPreferenceDocs: await store.listUserItemPreferences('uid_hygiene'),
        shoppingSessionDocs: [],
        productTaxonomyDocs: taxonomyDocs,
      },
      '2026-11-06T12:00:00.000Z',
      false,
    );

    assert.equal(mirror.recent_feedback.length, 1);
    assert.equal(mirror.recent_feedback[0]!.product_type_key, 'laticinios__leite_integral');
    assert.equal(mirror.item_preferences.length, 1);
    assert.equal(mirror.item_preferences[0]!.product_type_key, 'laticinios__leite_integral');
  });

  it('deduplica Preferências por product_type_key canônico mantendo o registro mais recente e faz upsert idempotente', async () => {
    const taxonomyDocs = [
      {
        id: 'cafes_e_chas__cafe_em_po',
        product_type_key: 'cafes_e_chas__cafe_em_po',
        produto_generico: 'Café em Pó',
        product_type_label: 'Café em Pó',
        active: true,
      },
    ];

    const store = new InMemoryRecalculateUserStore({
      productTaxonomy: taxonomyDocs,
      globalCatalog: [
        {
          id: 'cat_cafe_1',
          ean: '7890000900002',
          descricao: 'CAFE EM PO 500G',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Cafés e chás',
          produto_generico: 'Café em Pó',
          product_type_key: 'cafes_e_chas__cafe_em_po',
          product_type_label: 'Café em Pó',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
      purchasesByUser: {
        uid_dedup: [
          {
            id: 'nf_c1',
            data_emissao: '2026-10-01T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'CAFE EM PO 500G', ean: '7890000900002', quantidade: 1, valorUnitario: 18 }],
          },
          {
            id: 'nf_c2',
            data_emissao: '2026-10-21T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'CAFE EM PO 500G', ean: '7890000900002', quantidade: 1, valorUnitario: 18 }],
          },
        ],
      },
      // Duas entradas para o mesmo product_type_key: a mais antiga excluía o item, a mais recente reativou com ciclo customizado 15d
      itemPreferencesByUser: {
        uid_dedup: [
          {
            id: 'pref_cafe_em_po',
            itemKey: 'cafes_e_chas__cafe_em_po',
            excludedFromHouse: true,
            updatedAt: '2026-10-22T10:00:00.000Z',
          },
          {
            id: 'cafes_e_chas__cafe_em_po',
            product_type_key: 'cafes_e_chas__cafe_em_po',
            excludedFromHouse: false,
            isManualFrequency: true,
            customCycleDays: 15,
            updatedAt: '2026-10-25T14:30:00.000Z',
          },
        ],
      },
    });

    // Primeiro verifica deduplicação de leitura no Espelho do App antes da limpeza
    const mirrorBefore = buildUserAppMirrorPayload(
      'uid_dedup',
      {
        userDoc: { id: 'uid_dedup', displayName: 'Dedup User' },
        householdProfileDoc: null,
        metricsDocs: [],
        comprasDocs: [],
        feedbackDocs: [],
        itemPreferenceDocs: await store.listUserItemPreferences('uid_dedup'),
        shoppingSessionDocs: [],
        productTaxonomyDocs: taxonomyDocs,
      },
      '2026-11-01T12:00:00.000Z',
      false,
    );
    assert.equal(mirrorBefore.item_preferences.length, 1);
    assert.equal(mirrorBefore.item_preferences[0]!.excluded_from_house, false);
    assert.equal(mirrorBefore.item_preferences[0]!.custom_cycle_days, 15);

    // Agora executa recálculo: deve prevalecer o registro mais recente (15d, não excluído) e remover o doc duplicado legado
    const summary = await executeRecalculateUser(
      { uid: 'uid_dedup', reference_date: '2026-11-01T12:00:00.000Z' },
      store,
    );
    assert.equal(summary.item_preferences_deduplicated, 1);

    const remainingPrefs = await store.listUserItemPreferences('uid_dedup');
    assert.equal(remainingPrefs.length, 1);
    assert.equal(remainingPrefs[0]!.id, 'cafes_e_chas__cafe_em_po');
    assert.equal(remainingPrefs[0]!.excludedFromHouse, false);

    const cafeMetric = store.metricsByUser.get('uid_dedup')!.get('cafes_e_chas__cafe_em_po')!;
    assert.equal(cafeMetric.estimated_cycle_days, 15);
    assert.notEqual(cafeMetric.urgency_status, 'inactive');
  });

  it('reativa automaticamente item excluído / nao_tenho_interesse / inativo quando chega quero_comprar mais recente (histórico real e basal_v6)', async () => {
    const taxonomyDocs = [
      {
        id: 'laticinios__manteiga',
        product_type_key: 'laticinios__manteiga',
        produto_generico: 'Manteiga',
        product_type_label: 'Manteiga',
        active: true,
      },
      {
        id: 'higiene__creme_dental',
        product_type_key: 'higiene__creme_dental',
        produto_generico: 'Creme Dental',
        product_type_label: 'Creme Dental',
        active: true,
      },
    ];

    const store = new InMemoryRecalculateUserStore({
      productTaxonomy: taxonomyDocs,
      globalCatalog: [
        {
          id: 'cat_mant_1',
          ean: '7890000900003',
          descricao: 'MANTEIGA COM SAL 200G',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Laticínios',
          produto_generico: 'Manteiga',
          product_type_key: 'laticinios__manteiga',
          product_type_label: 'Manteiga',
          onde_guardamos_efetivo: 'Geladeira',
        },
      ],
      purchasesByUser: {
        uid_react: [
          {
            id: 'nf_r1',
            data_emissao: '2026-10-01T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'MANTEIGA COM SAL 200G', ean: '7890000900003', quantidade: 1, valorUnitario: 12 }],
          },
          {
            id: 'nf_r2',
            data_emissao: '2026-10-15T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'MANTEIGA COM SAL 200G', ean: '7890000900003', quantidade: 1, valorUnitario: 12 }],
          },
        ],
      },
      householdProfilesByUser: {
        uid_react: {
          onboardingVersion: 'v6',
          completedAt: '2026-10-01T12:00:00.000Z',
          answers: { shoppingFrequency: 'Toda semana', adultMen: 1, adultWomen: 1 },
          basalCartItems: [
            {
              product_type_key: 'higiene__creme_dental',
              produto_generico: 'Creme Dental',
              categoria_macro: 'Higiene e beleza',
              subcategoria: 'Higiene',
              onde_guardamos_efetivo: 'Banheiro',
              adjustedCycleDays: 30,
              dose: 1,
              unit: 'UN',
            },
          ],
        },
      },
      // Ambos os itens estavam excluídos da casa em Preferências antes do `quero_comprar`
      itemPreferencesByUser: {
        uid_react: [
          {
            id: 'pref_manteiga_antiga',
            product_type_key: 'laticinios__manteiga',
            excludedFromHouse: true,
            ignorar_reposicao: true,
            updatedAt: '2026-10-20T10:00:00.000Z',
          },
          {
            id: 'higiene__creme_dental',
            product_type_key: 'higiene__creme_dental',
            excludedFromHouse: true,
            ignorar_reposicao: true,
            updatedAt: '2026-10-20T10:00:00.000Z',
          },
        ],
      },
      preferencesByUser: {
        uid_react: [
          {
            id: 'laticinios__manteiga',
            product_type_key: 'laticinios__manteiga',
            excludedFromHouse: true,
            ignorar_reposicao: true,
            updated_at: '2026-10-20T10:00:00.000Z',
          },
        ],
      },
      // Histórico de feedbacks: 3x `agora_nao` + `nao_tenho_interesse` seguidos por `quero_comprar` mais recente!
      feedbackEventsByUser: {
        uid_react: [
          {
            id: 'fb_m_1',
            product_type_key: 'laticinios__manteiga',
            acao: 'agora_nao',
            timestamp: '2026-10-16T10:00:00.000Z',
          },
          {
            id: 'fb_m_2',
            product_type_key: 'laticinios__manteiga',
            acao: 'agora_nao',
            timestamp: '2026-10-25T10:00:00.000Z',
          },
          {
            id: 'fb_m_3',
            product_type_key: 'laticinios__manteiga',
            acao: 'agora_nao',
            timestamp: '2026-11-03T10:00:00.000Z',
          },
          {
            id: 'fb_m_4',
            product_type_key: 'laticinios__manteiga',
            acao: 'nao_tenho_interesse',
            timestamp: '2026-11-04T10:00:00.000Z',
          },
          {
            id: 'fb_m_5_reactivate',
            product_type_key: 'laticinios__manteiga',
            acao: 'quero_comprar',
            timestamp: '2026-11-08T14:00:00.000Z',
          },
          {
            id: 'fb_cd_1_optout',
            product_type_key: 'higiene__creme_dental',
            acao: 'nao_tenho_interesse',
            timestamp: '2026-10-22T10:00:00.000Z',
          },
          {
            id: 'fb_cd_2_reactivate',
            product_type_key: 'higiene__creme_dental',
            acao: 'quero_comprar',
            timestamp: '2026-11-08T15:00:00.000Z',
          },
        ],
      },
    });

    const summary = await executeRecalculateUser(
      { uid: 'uid_react', reference_date: '2026-11-09T12:00:00.000Z' },
      store,
    );

    assert.equal(summary.quero_comprar_reactivations, 2);

    // 1. Item de histórico real voltou ao ciclo ativo com escada zerada e sem snooze
    const manteigaMetric = store.metricsByUser.get('uid_react')!.get('laticinios__manteiga')!;
    assert.equal(manteigaMetric.urgency_status, 'buy_now');
    assert.equal(manteigaMetric.isRecurring, true);
    assert.equal(manteigaMetric.agora_nao_consecutive_votes, undefined);
    assert.equal(manteigaMetric.snoozed_until, undefined);
    assert.ok((manteigaMetric.repurchase_probability as number) >= 75);
    assert.equal(manteigaMetric.probability_band, 'high_certainty');

    // 2. Item basal_v6 também saiu da exclusão e voltou ativo
    const cremeMetric = store.metricsByUser.get('uid_react')!.get('higiene__creme_dental')!;
    assert.equal(cremeMetric.origem, 'basal_v6');
    assert.equal(cremeMetric.urgency_status, 'buy_now');
    assert.equal(cremeMetric.agora_nao_consecutive_votes, undefined);
    assert.equal(cremeMetric.snoozed_until, undefined);

    // 3. Estado persistido em `item_preferences` e `preferencias_itens` foi limpo com upsert canônico
    const itemPrefsAfter = store.itemPreferencesByUser.get('uid_react')!;
    assert.equal(itemPrefsAfter.has('pref_manteiga_antiga'), false);
    assert.equal(itemPrefsAfter.get('laticinios__manteiga')!.excludedFromHouse, false);
    assert.equal(itemPrefsAfter.get('laticinios__manteiga')!.ignorar_reposicao, false);
    assert.equal(itemPrefsAfter.get('higiene__creme_dental')!.excludedFromHouse, false);

    const legacyPrefsAfter = store.preferencesByUser.get('uid_react')!;
    assert.equal(legacyPrefsAfter.get('laticinios__manteiga')!.excludedFromHouse, false);
    assert.equal(legacyPrefsAfter.get('laticinios__manteiga')!.ignorar_reposicao, false);
  });

  it('expõe repurchase_probability (0..100), probability_band, house_trip_horizon_days, escada agora_nao, snoozed_until e feedbacks mais recentes primeiro no Espelho do App', () => {
    const mirror = buildUserAppMirrorPayload(
      'uid_mirror_audit',
      {
        userDoc: { id: 'uid_mirror_audit', displayName: 'Auditoria App' },
        householdProfileDoc: null,
        metricsDocs: [
          {
            id: 'laticinios__iogurte',
            product_type_key: 'laticinios__iogurte',
            product_type_label: 'Iogurte',
            onde_guardamos_efetivo: 'Geladeira',
            urgency_status: 'not_needed',
            ciclo_medio_dias: 14,
            days_until_next_purchase: 8,
            repurchase_probability: 16,
            probability_band: 'low',
            house_trip_horizon_days: 9,
            agora_nao_consecutive_votes: 2,
            snoozed_until: '2026-11-18T12:00:00.000Z',
            active_feedback_type: 'agora_nao',
            active_feedback_date: '2026-11-09T12:00:00.000Z',
          },
        ],
        comprasDocs: [],
        feedbackDocs: [
          {
            id: 'fb_old',
            product_type_key: 'laticinios__iogurte',
            acao: 'agora_nao',
            timestamp: '2026-11-01T12:00:00.000Z',
          },
          {
            id: 'fb_newest',
            product_type_key: 'laticinios__iogurte',
            acao: 'agora_nao',
            timestamp: '2026-11-09T18:30:00.000Z',
          },
          {
            id: 'fb_mid',
            product_type_key: 'laticinios__iogurte',
            acao: 'quero_comprar',
            timestamp: '2026-11-05T09:15:00.000Z',
          },
        ],
        itemPreferenceDocs: [],
        shoppingSessionDocs: [],
      },
      '2026-11-10T15:00:00.000Z',
      false,
    );

    assert.equal(mirror.counts.house_trip_horizon_days, 9);
    assert.equal(mirror.metrics.length, 1);
    const m = mirror.metrics[0]!;
    assert.equal(m.repurchase_probability, 16);
    assert.equal(m.probability_band, 'low');
    assert.equal(m.house_trip_horizon_days, 9);
    assert.equal(m.agora_nao_consecutive_votes, 2);
    assert.equal(m.snoozed_until, '2026-11-18T12:00:00.000Z');

    // Feedbacks estritamente ordenados do mais recente para o mais antigo
    assert.deepEqual(
      mirror.recent_feedback.map((f) => f.id),
      ['fb_newest', 'fb_mid', 'fb_old'],
    );
  });
});

describe('Bloco 5 — Decaimento Natural por Abandono de Consumo (Compra Única vs Recorrente)', () => {
  it('protege itens de ciclo curto (ex.: 7d) com piso mínimo absoluto de dias contra decaimento prematuro', () => {
    // Ciclo = 7d, atraso de 20d -> overdue_cycles = 2.86x, mas overdueDays = 20 < 30 (piso mínimo)
    const shortCycleDecay = evaluateBuyNowOverdueDecay({
      daysUntilNext: -20,
      effectiveCycleDays: 7,
      purchaseCount: 3,
      daysSinceLastPurchase: 27,
    });
    assert.equal(shortCycleDecay.decayedToInactive, false);
    assert.equal(shortCycleDecay.inProgressiveDecayZone, false);

    const shortCycleProb = computeRepurchaseProbability({
      elapsedDays: 27,
      houseTripHorizonDays: 7,
      cycleDays: 7,
      confidence: 'high',
      purchaseCount: 3,
      daysUntilNext: -20,
    });
    assert.ok(shortCycleProb.repurchaseProbability >= 75);
    assert.equal(shortCycleProb.probabilityBand, 'high_certainty');

    // Compra única de ciclo curto (7d) com 35d desde a compra (overdue_cycles = 4.0x, mas < 90d)
    const shortSingleDecay = evaluateBuyNowOverdueDecay({
      daysUntilNext: -28,
      effectiveCycleDays: 7,
      purchaseCount: 1,
      daysSinceLastPurchase: 35,
    });
    assert.equal(shortSingleDecay.decayedToInactive, false);
  });

  it('recorrente (purchase_count >= 2): decai progressivamente entre 2.5x e 4.0x e move para inactive acima de 4.0x (prob <= 5%)', () => {
    // Ciclo de 20d, recorrente (3 compras)
    const pAt2x = computeRepurchaseProbability({
      elapsedDays: 60, // daysUntilNext = -40 -> 2.0x (ainda não atingiu 2.5x)
      houseTripHorizonDays: 7,
      cycleDays: 20,
      confidence: 'high',
      purchaseCount: 3,
      daysUntilNext: -40,
    });
    const pAt3x = computeRepurchaseProbability({
      elapsedDays: 80, // daysUntilNext = -60 -> 3.0x (zona progressiva 2.5x..4.0x)
      houseTripHorizonDays: 7,
      cycleDays: 20,
      confidence: 'high',
      purchaseCount: 3,
      daysUntilNext: -60,
    });
    const pAt36x = computeRepurchaseProbability({
      elapsedDays: 92, // daysUntilNext = -72 -> 3.6x (perto de 4.0x -> faixa low)
      houseTripHorizonDays: 7,
      cycleDays: 20,
      confidence: 'high',
      purchaseCount: 3,
      daysUntilNext: -72,
    });
    const pAt45x = computeRepurchaseProbability({
      elapsedDays: 110, // daysUntilNext = -90 -> 4.5x (> 4.0x -> abandono extremo)
      houseTripHorizonDays: 7,
      cycleDays: 20,
      confidence: 'high',
      purchaseCount: 3,
      daysUntilNext: -90,
    });

    assert.ok(pAt2x.repurchaseProbability >= 75, `2.0x deve continuar alto (got ${pAt2x.repurchaseProbability})`);
    assert.ok(
      pAt3x.repurchaseProbability < 75 && pAt3x.repurchaseProbability > pAt36x.repurchaseProbability,
      `3.0x (${pAt3x.repurchaseProbability}) deve cair abaixo de high_certainty e acima de 3.6x (${pAt36x.repurchaseProbability})`,
    );
    assert.equal(pAt36x.probabilityBand, 'low');
    assert.ok(pAt45x.repurchaseProbability <= 5);
    assert.equal(pAt45x.probabilityBand, 'low');

    // Via analyzeItemRepurchase: ciclo 20d (compras em 01/05, 21/05, 10/06)
    const instances = [
      { date: '2026-05-01', quantity: 1, unit: 'UN', unitPrice: 10 },
      { date: '2026-05-21', quantity: 1, unit: 'UN', unitPrice: 10 },
      { date: '2026-06-10', quantity: 1, unit: 'UN', unitPrice: 10 },
    ];

    // Em 29/08: 80d desde 10/06 -> daysUntilNext = -60 -> overdueCycles = 3.0x (zona progressiva)
    const predProgressive = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_teste_a',
      displayName: 'Item Teste A',
      instances,
      referenceDate: '2026-08-29',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 20,
    });
    assert.equal(predProgressive.decayedFromBuyNow, false);
    assert.notEqual(predProgressive.urgencyStatus, 'inactive');
    assert.ok(predProgressive.repurchaseProbability < 75);
    assert.equal(predProgressive.overdueCycles, 3);

    // Em 10/09: 92d desde 10/06 -> daysUntilNext = -72 -> overdueCycles = 3.6x (faixa low, coerência de urgência)
    const predDeepProgressive = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_teste_a',
      displayName: 'Item Teste A',
      instances,
      referenceDate: '2026-09-10',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 20,
    });
    assert.equal(predDeepProgressive.decayedFromBuyNow, false);
    assert.notEqual(predDeepProgressive.urgencyStatus, 'buy_now');
    assert.notEqual(predDeepProgressive.urgencyStatus, 'inactive');
    assert.equal(predDeepProgressive.probabilityBand, 'low');

    // Em 28/09: 110d desde 10/06 -> daysUntilNext = -90 -> overdueCycles = 4.5x (> 4.0x -> inactive)
    const predAbandoned = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_teste_a',
      displayName: 'Item Teste A',
      instances,
      referenceDate: '2026-09-28',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 20,
    });
    assert.equal(predAbandoned.urgencyStatus, 'inactive');
    assert.equal(predAbandoned.decayedFromBuyNow, true);
    assert.ok(predAbandoned.repurchaseProbability <= 5);
    assert.equal(predAbandoned.probabilityBand, 'low');
    assert.equal(predAbandoned.overdueCycles, 4.5);
    assert.ok(predAbandoned.decayReason && predAbandoned.decayReason.includes('abandono'));
  });

  it('compra única (purchase_count = 1) com atraso > 3x e >= 90d vai para inactive sem quero_comprar, mas permanece buy_now se houver quero_comprar ativo', async () => {
    const taxonomyDocs = [
      {
        id: 'bebidas__item_unico_a',
        product_type_key: 'bebidas__item_unico_a',
        produto_generico: 'Bebida Única A',
        product_type_label: 'Bebida Única A',
        default_basal_days: 20,
        active: true,
      },
      {
        id: 'bebidas__item_unico_b',
        product_type_key: 'bebidas__item_unico_b',
        produto_generico: 'Bebida Única B',
        product_type_label: 'Bebida Única B',
        default_basal_days: 20,
        active: true,
      },
      {
        id: 'despensa__item_recorrente_abandono',
        product_type_key: 'despensa__item_recorrente_abandono',
        produto_generico: 'Item Recorrente Abandonado',
        product_type_label: 'Item Recorrente Abandonado',
        default_basal_days: 20,
        active: true,
      },
    ];

    const store = new InMemoryRecalculateUserStore({
      productTaxonomy: taxonomyDocs,
      globalCatalog: [
        {
          id: 'cat_u1',
          ean: '7890000910001',
          descricao: 'BEBIDA UNICA A 1L',
          categoria_macro: 'Bebidas',
          subcategoria: 'Bebidas',
          produto_generico: 'Bebida Única A',
          product_type_key: 'bebidas__item_unico_a',
          product_type_label: 'Bebida Única A',
          onde_guardamos_efetivo: 'Geladeira',
        },
        {
          id: 'cat_u2',
          ean: '7890000910002',
          descricao: 'BEBIDA UNICA B 1L',
          categoria_macro: 'Bebidas',
          subcategoria: 'Bebidas',
          produto_generico: 'Bebida Única B',
          product_type_key: 'bebidas__item_unico_b',
          product_type_label: 'Bebida Única B',
          onde_guardamos_efetivo: 'Geladeira',
        },
        {
          id: 'cat_r1',
          ean: '7890000910003',
          descricao: 'ITEM RECORRENTE ABANDONADO 500G',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Despensa',
          produto_generico: 'Item Recorrente Abandonado',
          product_type_key: 'despensa__item_recorrente_abandono',
          product_type_label: 'Item Recorrente Abandonado',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
      purchasesByUser: {
        uid_abandon: [
          {
            id: 'nf_ab_1',
            data_emissao: '2026-05-01T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM RECORRENTE ABANDONADO 500G', ean: '7890000910003', quantidade: 1, valorUnitario: 10 },
            ],
          },
          {
            id: 'nf_ab_2',
            data_emissao: '2026-05-21T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM RECORRENTE ABANDONADO 500G', ean: '7890000910003', quantidade: 1, valorUnitario: 10 },
            ],
          },
          {
            id: 'nf_ab_3',
            data_emissao: '2026-06-10T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'BEBIDA UNICA A 1L', ean: '7890000910001', quantidade: 1, valorUnitario: 12 },
              { descricaoOriginal: 'BEBIDA UNICA B 1L', ean: '7890000910002', quantidade: 1, valorUnitario: 12 },
              { descricaoOriginal: 'ITEM RECORRENTE ABANDONADO 500G', ean: '7890000910003', quantidade: 1, valorUnitario: 10 },
            ],
          },
        ],
      },
      feedbackEventsByUser: {
        uid_abandon: [
          {
            id: 'fb_qc_single_b',
            product_type_key: 'bebidas__item_unico_b',
            acao: 'quero_comprar',
            timestamp: '2026-09-26T12:00:00.000Z',
          },
        ],
      },
    });

    // Referência: 2026-09-28 (110 dias desde 2026-06-10; ciclo 20d -> overdueCycles = 4.5x)
    await executeRecalculateUser(
      { uid: 'uid_abandon', reference_date: '2026-09-28T12:00:00.000Z' },
      store,
    );

    const metrics = store.metricsByUser.get('uid_abandon')!;

    // 1. Compra única A sem `quero_comprar` (> 3x e >= 90d) -> inactive + decayed_from_buy_now + prob <= 5%
    const singleA = metrics.get('bebidas__item_unico_a')!;
    assert.equal(singleA.purchase_count, 1);
    assert.equal(singleA.urgency_status, 'inactive');
    assert.equal(singleA.decayed_from_buy_now, true);
    assert.ok((singleA.repurchase_probability as number) <= 5);
    assert.equal(singleA.probability_band, 'low');

    // 2. Compra única B COM `quero_comprar` recente (2d atrás): `quero_comprar` é 100% neutro e segue o decaimento natural
    const singleB = metrics.get('bebidas__item_unico_b')!;
    assert.equal(singleB.purchase_count, 1);
    assert.equal(singleB.urgency_status, 'inactive');
    assert.equal(singleB.decayed_from_buy_now, true);
    assert.ok((singleB.repurchase_probability as number) <= 5);
    assert.equal(singleB.probability_band, 'low');

    // 3. Recorrente abandonado (> 4.0x) -> inactive + decayed_from_buy_now + prob <= 5% + overdue_cycles = 4.5
    const recurringAbandoned = metrics.get('despensa__item_recorrente_abandono')!;
    assert.equal(recurringAbandoned.purchase_count, 3);
    assert.equal(recurringAbandoned.urgency_status, 'inactive');
    assert.equal(recurringAbandoned.decayed_from_buy_now, true);
    assert.ok((recurringAbandoned.repurchase_probability as number) <= 5);
    assert.equal(recurringAbandoned.probability_band, 'low');
    assert.equal(recurringAbandoned.overdue_cycles, 4.5);
  });
});

describe('Regressões da Auditoria de metricas_previsoes (4 anomalias determinísticas)', () => {
  it('Anomalia 1: quero_comprar é 100% neutro na previsão (preserva prazo distante, memória passiva e compra no mesmo dia)', () => {
    // 1a. Item com próxima compra distante (+70d) + quero_comprar fresco (2d atrás) -> idêntico ao baseline sem feedback
    const baselineDistant = analyzeItemRepurchase({
      productTypeKey: 'acucares_e_adocantes__adocante',
      displayName: 'Adoçante',
      referenceDate: '2026-12-21',
      houseTripHorizonDays: 7,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-09-20T12:00:00.000Z', quantity: 1, unitPrice: 12 },
        { date: '2026-12-10T12:00:00.000Z', quantity: 1, unitPrice: 12 },
      ],
    });
    const activeQuero = analyzeItemRepurchase({
      productTypeKey: 'acucares_e_adocantes__adocante',
      displayName: 'Adoçante',
      referenceDate: '2026-12-21',
      houseTripHorizonDays: 7,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-09-20T12:00:00.000Z', quantity: 1, unitPrice: 12 },
        { date: '2026-12-10T12:00:00.000Z', quantity: 1, unitPrice: 12 },
      ],
      preference: {
        feedback_history: [{ type: 'quero_comprar', date: '2026-12-19T14:00:00.000Z' }],
      },
    });
    assert.equal(activeQuero.urgencyStatus, baselineDistant.urgencyStatus);
    assert.equal(activeQuero.urgencyStatus, 'not_needed');
    assert.equal(activeQuero.repurchaseProbability, baselineDistant.repurchaseProbability);
    assert.equal(activeQuero.daysUntilNext, baselineDistant.daysUntilNext);
    assert.ok(activeQuero.daysUntilNext !== null && activeQuero.daysUntilNext > 20);
    assert.equal(activeQuero.predictedNextDate, baselineDistant.predictedNextDate);
    assert.equal(activeQuero.estimatedCycleDays, baselineDistant.estimatedCycleDays);
    assert.equal(activeQuero.confidenceReason, baselineDistant.confidenceReason);
    assert.equal(activeQuero.activeFeedbackType, undefined);

    // 1b. quero_comprar (mesmo recente) em item de memória passiva (2023) -> permanece inactive e prob 0
    const passiveWithQuero = analyzeItemRepurchase({
      productTypeKey: 'frutas__kiwi',
      displayName: 'Kiwi',
      referenceDate: '2026-12-21',
      houseTripHorizonDays: 7,
      strictRecurringGatekeeper: false,
      instances: [{ date: '2023-08-10T12:00:00.000Z', quantity: 1, unitPrice: 14 }],
      preference: {
        feedback_history: [{ type: 'quero_comprar', date: '2026-12-19T10:00:00.000Z' }],
      },
    });
    assert.equal(passiveWithQuero.urgencyStatus, 'inactive');
    assert.equal(passiveWithQuero.activeFeedbackType, undefined);
    assert.equal(passiveWithQuero.activeFeedbackDate, undefined);
    assert.equal(passiveWithQuero.repurchaseProbability, 0);

    // 1c. Compra no mesmo dia com timestamp normalizado para meia-noite UTC (`T00:00:00.000Z`) segue previsão natural
    const sameDayMidnightNf = analyzeItemRepurchase({
      productTypeKey: 'cafes_e_chas__cafe_em_capsula',
      displayName: 'Café em Cápsula',
      referenceDate: '2026-12-21',
      houseTripHorizonDays: 7,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-12-13T00:00:00.000Z', quantity: 1, unitPrice: 22 },
        { date: '2026-12-20T00:00:00.000Z', quantity: 1, unitPrice: 22 },
      ],
      preference: {
        feedback_history: [{ type: 'quero_comprar', date: '2026-12-20T09:30:00.000Z' }],
      },
    });
    assert.notEqual(sameDayMidnightNf.urgencyStatus, 'buy_now');
    assert.equal(sameDayMidnightNf.activeFeedbackType, undefined);
    assert.ok(sameDayMidnightNf.daysUntilNext !== null && sameDayMidnightNf.daysUntilNext > 0);
  });

  it('Anomalia 2: house_trip_horizon_days exige viagens >= 6 itens nos últimos 90d e cai no perfil sem ser distorcido por compras pequenas', () => {
    // Compras pequenas (< 6 itens) espaçadas a cada 3d NÃO derrubam H para 3d -> cai no perfil quinzenal (14d)
    const hSmallTrips = computeHouseTripHorizonDays({
      trips: [
        { date: '2026-12-01', itemCount: 2 },
        { date: '2026-12-04', itemCount: 4 },
        { date: '2026-12-07', itemCount: 3 },
        { date: '2026-12-10', itemCount: 5 },
        { date: '2026-12-13', itemCount: 2 },
      ],
      householdShoppingFrequency: 'A cada 15 dias',
      referenceDate: '2026-12-21',
    });
    assert.equal(hSmallTrips, 14);

    // Viagens grandes antigas (> 90d) são ignoradas -> cai no fallback semanal (7d)
    const hOldTrips = computeHouseTripHorizonDays({
      trips: [
        { date: '2026-06-01', itemCount: 15 },
        { date: '2026-06-04', itemCount: 12 },
        { date: '2026-06-07', itemCount: 14 },
      ],
      householdShoppingFrequency: null,
      referenceDate: '2026-12-21',
    });
    assert.equal(hOldTrips, 7);

    // Viagens grandes (>= 6 itens) recentes (<= 90d) calculam mediana real ignorando compras pequenas intermediárias
    const hRecentSupply = computeHouseTripHorizonDays({
      trips: [
        { date: '2026-11-01', itemCount: 10 },
        { date: '2026-11-04', itemCount: 3 },
        { date: '2026-11-11', itemCount: 9 },
        { date: '2026-11-14', itemCount: 4 },
        { date: '2026-11-21', itemCount: 8 },
      ],
      householdShoppingFrequency: 'Uma vez por mês',
      referenceDate: '2026-12-21',
    });
    assert.equal(hRecentSupply, 10);
  });

  it('Anomalia 3: ainda_tenho em ciclos curtos (4d/5d) respeita piso mínimo max(H, round(ciclo * 0.3)) e sai da faixa imediata', () => {
    // Ciclo 5d (bebida proteica) com H=7 -> adia +7d (não +2d!), entra em not_needed e prob baixa
    const shortCycle5d = analyzeItemRepurchase({
      productTypeKey: 'bebidas_proteicas__bebida_proteica',
      displayName: 'Bebida Proteica',
      referenceDate: '2026-12-21',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 5,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-12-06T12:00:00.000Z', quantity: 1, unitPrice: 9 },
        { date: '2026-12-11T12:00:00.000Z', quantity: 1, unitPrice: 9 },
        { date: '2026-12-16T12:00:00.000Z', quantity: 1, unitPrice: 9 },
      ],
      preference: {
        feedback_history: [{ type: 'ainda_tenho', date: '2026-12-21T08:00:00.000Z' }],
      },
    });
    assert.equal(shortCycle5d.daysUntilNext, 7);
    assert.equal(shortCycle5d.urgencyStatus, 'not_needed');
    assert.ok(
      shortCycle5d.repurchaseProbability < 50,
      `Probabilidade após ainda_tenho deve sair de worth_checking (got ${shortCycle5d.repurchaseProbability})`,
    );
    assert.equal(shortCycle5d.probabilityBand, 'low');

    // Ciclo 4d (cerveja) com H=7 -> adia +7d (não +1d!), entra em not_needed
    const shortCycle4d = analyzeItemRepurchase({
      productTypeKey: 'cervejas__cerveja_lager_puro_malte',
      displayName: 'Cerveja Lager Puro Malte',
      referenceDate: '2026-12-21',
      houseTripHorizonDays: 7,
      taxonomyBasalCycleDays: 4,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-12-09T12:00:00.000Z', quantity: 1, unitPrice: 5 },
        { date: '2026-12-13T12:00:00.000Z', quantity: 1, unitPrice: 5 },
        { date: '2026-12-17T12:00:00.000Z', quantity: 1, unitPrice: 5 },
      ],
      preference: {
        feedback_history: [{ type: 'ainda_tenho', date: '2026-12-21T08:00:00.000Z' }],
      },
    });
    assert.equal(shortCycle4d.daysUntilNext, 7);
    assert.equal(shortCycle4d.urgencyStatus, 'not_needed');
    assert.equal(shortCycle4d.probabilityBand, 'low');
  });

  it('Anomalia 4: basal_v6 com not_needed após ainda_tenho não fica travado em repurchase_probability=74 (worth_checking)', () => {
    // Caso creme_dental / morango_congelado em basal_v6 com 1 compra antiga (elapsed alto) + ainda_tenho adiando +20d ou +7d
    const directProb = computeRepurchaseProbability({
      elapsedDays: 90,
      houseTripHorizonDays: 7,
      cycleDays: 30,
      confidence: 'low',
      isBasalWithoutRealHistory: false,
      isRecurring: true,
      purchaseCount: 1,
      daysUntilNext: 20,
      isPostponedAindaTenho: true,
    });
    assert.ok(
      directProb.repurchaseProbability < 30,
      `Com +20d de folga, probabilidade deve ser baixa e nunca travar em 74 (got ${directProb.repurchaseProbability})`,
    );
    assert.equal(directProb.probabilityBand, 'low');

    // Fluxo real do basal_v6 (`applyFeedbackAndDecayToCycleAnchor`): purchaseCount=1, ciclo 30d, âncora há 60d + ainda_tenho hoje
    const basalPostponed = applyFeedbackAndDecayToCycleAnchor({
      baseCycleDays: 30,
      anchorDateIso: '2026-10-22T12:00:00.000Z',
      referenceDateIso: '2026-12-21T12:00:00.000Z',
      preference: {
        feedback_history: [{ type: 'ainda_tenho', date: '2026-12-21T09:00:00.000Z' }],
      },
      uniquePurchaseDatesAsc: ['2026-10-22T12:00:00.000Z'],
      isBasalWithoutRealPurchase: false,
      purchaseCount: 1,
      houseTripHorizonDays: 7,
    });
    assert.equal(basalPostponed.urgencyStatus, 'not_needed');
    assert.ok(basalPostponed.daysUntilNext !== null && basalPostponed.daysUntilNext >= 9);
    assert.ok(
      basalPostponed.repurchaseProbability < 50,
      `basal_v6 em not_needed após ainda_tenho não pode travar em 74 (got ${basalPostponed.repurchaseProbability})`,
    );
    assert.equal(basalPostponed.probabilityBand, 'low');
  });
});


