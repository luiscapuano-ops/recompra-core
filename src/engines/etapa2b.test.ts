import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  calculateNormalizedQuantity,
  calculateSymmetricSavings,
  isTrueWeighableKg,
} from './unitPricing.ts';
import {
  analyzeItemRepurchase,
  analyzeTemporalRegimes,
  classifyRecurrenceCategoryProfile,
  consolidateFeedbacksWith72hDebounce,
  consolidateInstancesByDate,
  countDistinct90dPurchases,
  evaluateAdaptiveRecurrencePromotion,
  evaluateUrgencyStatus,
  expungeExtremeIntervals13m,
  filterCleanRecurringBasket,
  generateAllItemPredictions,
  getCategoryPriorCycleDays,
  isEligibleForRepurchasePrediction,
  sortPredictionsByReplenishmentUrgency,
  type ItemPreference,
} from './repurchase.ts';
import {
  buildMarketCacheKey,
  expandSearchSynonyms,
  getMarketPriceWithFallback,
  MARKET_CACHE_TTL_MS,
  type MarketCacheEntry,
  type MarketPriceRecord,
} from './marketCache.ts';

describe('Etapa 2B — Motor de Unidades e Preço Simétrico (src/engines/unitPricing.ts)', () => {
  it('a) aplica trava anti-batata 115g como UN e mantém carne/queijo a vácuo granel como KG', () => {
    assert.equal(isTrueWeighableKg('KG', 'BATATA CHIPS RUFFLES 115G'), false);
    assert.equal(isTrueWeighableKg('KG', 'CAFE MELITTA TRADICIONAL 500G'), false);
    assert.equal(isTrueWeighableKg('GR', 'BISCOITO RECHEADO 450G'), false);

    const batata = calculateNormalizedQuantity({
      unidadeFiscal: 'KG',
      descricao: 'BATATA CHIPS RUFFLES 115G',
      quantidadeFiscal: 0.115,
      valorUnitario: 12.99,
      valorTotal: 12.99,
    });

    assert.equal(batata.is_weighable_kg, false);
    assert.equal(batata.unidade_efetiva, 'UN');
    assert.equal(batata.quantidade_normalizada, 1);
    assert.equal(batata.trava_anti_fracao_aplicada, true);
    assert.equal(batata.preco_unitario_efetivo, 12.99);

    assert.equal(isTrueWeighableKg('KG', 'CONTRA FILE BOVINO A VACUO KG'), true);
    assert.equal(isTrueWeighableKg('KG', 'QUEIJO MINAS PADRAO A VACUO'), true);
    assert.equal(isTrueWeighableKg('KG', 'CASTANHA DE CAJU A GRANEL 200G'), true);

    const carne = calculateNormalizedQuantity({
      unidadeFiscal: 'KG',
      descricao: 'CONTRA FILE BOVINO A VACUO KG',
      quantidadeFiscal: 0.85,
      valorUnitario: 48.9,
    });

    assert.equal(carne.is_weighable_kg, true);
    assert.equal(carne.unidade_efetiva, 'KG');
    assert.equal(carne.quantidade_normalizada, 0.85);
    assert.equal(carne.trava_anti_fracao_aplicada, false);
    assert.equal(carne.preco_unitario_efetivo, 48.9);

    const queijo = calculateNormalizedQuantity({
      unidadeFiscal: 'KG',
      descricao: 'QUEIJO MINAS PADRAO A VACUO',
      quantidadeFiscal: 0.42,
      valorUnitario: 59.9,
    });

    assert.equal(queijo.is_weighable_kg, true);
    assert.equal(queijo.unidade_efetiva, 'KG');
    assert.equal(queijo.quantidade_normalizada, 0.42);
  });

  it('b) garante paridade simétrica Anti-Veja (10 cápsulas vs 10 cápsulas = R$ 0,00) e normaliza packs distintos', () => {
    const samePack = calculateSymmetricSavings(32.98, 32.98, 10, 10, 'dose');

    assert.equal(samePack.comparison_mode, 'pack_to_pack');
    assert.equal(samePack.variation_amount, 0);
    assert.equal(samePack.savings_amount, 0);
    assert.equal(samePack.variation_percent, 0);
    assert.equal(samePack.is_cheaper_in_market, false);

    const equivalentDifferentPack = calculateSymmetricSavings(32.98, 65.96, 10, 20, 'dose');

    assert.equal(equivalentDifferentPack.comparison_mode, 'elementary_unit');
    assert.equal(equivalentDifferentPack.historical_unit_price, 3.298);
    assert.equal(equivalentDifferentPack.market_unit_price, 3.298);
    assert.equal(equivalentDifferentPack.variation_amount, 0);
    assert.equal(equivalentDifferentPack.savings_amount, 0);

    const cheaperLargePack = calculateSymmetricSavings(35.0, 60.0, 10, 20, 'dose');

    assert.equal(cheaperLargePack.comparison_mode, 'elementary_unit');
    assert.equal(cheaperLargePack.historical_unit_price, 3.5);
    assert.equal(cheaperLargePack.market_unit_price, 3.0);
    assert.equal(cheaperLargePack.savings_per_unit, 0.5);
    assert.equal(cheaperLargePack.savings_amount, 5);
    assert.equal(cheaperLargePack.variation_percent, -14.29);
    assert.equal(cheaperLargePack.is_cheaper_in_market, true);
  });
});

describe('Etapa 2B — Motor de Previsão 3.0 (src/engines/repurchase.ts)', () => {
  it('c) avalia urgência e expira buy_now manual quando há compra posterior ou daysUntilNext > 5', () => {
    assert.equal(evaluateUrgencyStatus(0, false, 'agora_nao'), 'inactive');
    assert.equal(evaluateUrgencyStatus(1, false, 'ainda_tenho'), 'not_needed');

    // quero_comprar permanece buy_now sem compra posterior e com daysUntilNext <= 5
    assert.equal(evaluateUrgencyStatus(3, false, 'quero_comprar'), 'buy_now');
    assert.equal(evaluateUrgencyStatus(5, false, 'quero_comprar'), 'buy_now');

    // quero_comprar expira para not_needed com compra posterior OU daysUntilNext > 5
    assert.equal(evaluateUrgencyStatus(2, true, 'quero_comprar'), 'not_needed');
    assert.equal(evaluateUrgencyStatus(6, false, 'quero_comprar'), 'not_needed');

    // Sem feedback manual
    assert.equal(evaluateUrgencyStatus(0, false), 'buy_now');
    assert.equal(evaluateUrgencyStatus(-3, false), 'buy_now');
    assert.equal(evaluateUrgencyStatus(1, false), 'soon');
    assert.equal(evaluateUrgencyStatus(4, false), 'soon');
    assert.equal(evaluateUrgencyStatus(5, false), 'not_needed');
  });

  it('d) filtra a cesta recorrente descartando registros com display_name nulo/vazio ou sem product_type_key', () => {
    const rawPreferences: ItemPreference[] = [
      { id: '1', product_type_key: 'bebidas.cafe', display_name: '  Café Torrado  ' },
      { id: '2', product_type_key: 'limpeza.detergente', display_name: null },
      { id: '3', product_type_key: 'alimentos.arroz', display_name: undefined },
      { id: '4', product_type_key: 'alimentos.feijao', display_name: '   ' },
      { id: '5', product_type_key: '', display_name: 'Órfão sem chave' },
      { id: '6', product_type_key: null, display_name: 'Órfão nulo' },
      { id: '7', product_type_key: 'higiene.creme_dental', display_name: 'Creme Dental' },
    ];

    const clean = filterCleanRecurringBasket(rawPreferences);

    assert.equal(clean.length, 2);
    assert.equal(clean[0]?.product_type_key, 'bebidas.cafe');
    assert.equal(clean[0]?.display_name, 'Café Torrado');
    assert.equal(clean[1]?.product_type_key, 'higiene.creme_dental');
    assert.equal(clean[1]?.display_name, 'Creme Dental');
  });
});

describe('Etapa 2B — Cache de Preços e Sinônimos (src/engines/marketCache.ts)', () => {
  it('e.1) faz fallback silencioso para cache válido de 12h em erro 429/timeout e ignora cache expirado', async () => {
    const now = 1_750_000_000_000;
    const cacheMap = new Map<string, MarketCacheEntry<MarketPriceRecord>>();
    const key = buildMarketCacheKey('carrefour', 'limpeza.sabao_em_po');

    cacheMap.set(key, {
      cachedAt: now - 3 * 60 * 60 * 1000, // 3h atrás (válido dentro de 12h)
      data: {
        market: 'carrefour',
        product_type_key: 'limpeza.sabao_em_po',
        price: 21.9,
        pack_units: 1,
      },
    });

    const quotaFallback = await getMarketPriceWithFallback(
      'carrefour',
      'limpeza.sabao_em_po',
      cacheMap,
      async () => {
        throw new Error('429 Too Many Requests: quota exceeded');
      },
      { nowMs: now },
    );

    assert.equal(quotaFallback.source, 'cache_fallback');
    assert.equal(quotaFallback.data?.price, 21.9);
    assert.match(quotaFallback.fallbackReason ?? '', /429/);

    // Atualiza com consulta ao vivo quando a API responde
    const liveResult = await getMarketPriceWithFallback(
      'carrefour',
      'limpeza.sabao_em_po',
      cacheMap,
      async () => ({
        market: 'carrefour',
        product_type_key: 'limpeza.sabao_em_po',
        price: 19.9,
        pack_units: 1,
      }),
      { nowMs: now },
    );

    assert.equal(liveResult.source, 'live_api');
    assert.equal(liveResult.data?.price, 19.9);

    // Cache expirado (> 12h) não deve ser reutilizado em fallback
    const expiredResult = await getMarketPriceWithFallback(
      'carrefour',
      'limpeza.sabao_em_po',
      cacheMap,
      async () => {
        throw new Error('Network timeout');
      },
      { nowMs: now + MARKET_CACHE_TTL_MS + 1_000 },
    );

    assert.equal(expiredResult.source, 'miss');
    assert.equal(expiredResult.data, null);
  });

  it('e.2) expande sinônimos comerciais bidirecionais para cobertura Like-for-Like', () => {
    const sabaoSynonyms = expandSearchSynonyms('sabão em pó');
    assert.equal(sabaoSynonyms.includes('sabão em pó'), true);
    assert.equal(sabaoSynonyms.includes('lava roupas em pó'), true);

    const lavaRoupasSynonyms = expandSearchSynonyms('lava roupas em pó');
    assert.equal(lavaRoupasSynonyms.includes('sabão em pó'), true);

    const amacianteSynonyms = expandSearchSynonyms('amaciante concentrado');
    assert.equal(amacianteSynonyms.includes('amaciante concentrado'), true);
    assert.equal(amacianteSynonyms.includes('amaciante para roupas'), true);

    const amacianteReverse = expandSearchSynonyms('amaciante para roupas');
    assert.equal(amacianteReverse.includes('amaciante concentrado'), true);
  });
});

describe('Motor de Previsão 3.0 — Inteligência Recompra Mobile (src/engines/repurchase.ts)', () => {
  it('consolida múltiplos SKUs/sabores comprados no mesmo dia em um único ponto sem ciclo de 0 dias', () => {
    const consolidated = consolidateInstancesByDate(
      [
        { date: '2026-11-01T10:00:00.000Z', quantity: 2, unitPrice: 5.5, totalPrice: 11.0, itemName: 'Iogurte Morango' },
        { date: '2026-11-01T10:05:00.000Z', quantity: 3, unitPrice: 6.0, totalPrice: 18.0, itemName: 'Iogurte Natural' },
        { date: '2026-11-11T09:00:00.000Z', quantity: 5, unitPrice: 5.8, totalPrice: 29.0, itemName: 'Iogurte Morango' },
      ],
      'Iogurte',
    );

    assert.equal(consolidated.length, 2);
    assert.equal(consolidated[0]?.date, '2026-11-01');
    assert.equal(consolidated[0]?.totalQuantity, 5);
    assert.equal(consolidated[0]?.totalPrice, 29);
    assert.equal(consolidated[0]?.skuCount, 2);
    assert.equal(consolidated[0]?.avgUnitPrice, 5.8);
  });

  it('opera nas 3 janelas temporais: 90d burn-rate, 13m mediana com expurgo de outliers e passiva >13m sem alertas', () => {
    // Janela 1 — Ativa 90 dias (burn-rate consistente -> alta confiança)
    const active90d = analyzeItemRepurchase({
      productTypeKey: 'laticinios.leite',
      displayName: 'Leite Integral',
      categoriaMacro: 'Laticínios e Frios',
      subcategoria: 'Laticínios',
      ondeGuardamosEfetivo: 'Geladeira',
      referenceDate: '2026-11-28',
      taxonomyBasalCycleDays: 14,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-10-01', quantity: 6, unitPrice: 5.0 },
        { date: '2026-10-15', quantity: 6, unitPrice: 5.2 },
        { date: '2026-10-29', quantity: 6, unitPrice: 5.1 },
        { date: '2026-11-12', quantity: 6, unitPrice: 5.0 },
      ],
    });

    assert.equal(active90d.temporalWindowUsed, 'window_90d_burn_rate');
    assert.equal(active90d.cycleCalculationMode, 'normalized_ema');
    assert.equal(active90d.estimatedCycleDays, 14);
    assert.equal(active90d.confidence, 'high');
    assert.equal(active90d.urgencyStatus, 'buy_now');
    assert.equal(active90d.urgencyScore >= 100, true);

    // Janela 2 — Sazonal 13 meses com outlier expurgado
    assert.deepEqual(expungeExtremeIntervals13m([28, 30, 31, 32, 240]), [28, 30, 31, 32]);
    const seasonal13m = analyzeItemRepurchase({
      productTypeKey: 'limpeza.sabao_em_po',
      displayName: 'Sabão em Pó',
      categoriaMacro: 'Limpeza',
      subcategoria: 'Lavanderia',
      ondeGuardamosEfetivo: 'Área de Serviço',
      referenceDate: '2026-11-28',
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2025-12-01', quantity: 1, unitPrice: 22 },
        { date: '2026-01-30', quantity: 1, unitPrice: 23 },
        { date: '2026-03-31', quantity: 1, unitPrice: 24 },
        { date: '2026-08-15', quantity: 1, unitPrice: 25 },
      ],
    });

    assert.equal(seasonal13m.temporalWindowUsed, 'window_13m_median');
    assert.equal(seasonal13m.cycleCalculationMode, 'normalized_ema');
    assert.equal(seasonal13m.confidence, 'medium');
    assert.ok(seasonal13m.estimatedCycleDays !== null && seasonal13m.estimatedCycleDays >= 45 && seasonal13m.estimatedCycleDays <= 65);

    // Janela 3 — Passiva (> 13 meses): memória de portfólio, sem ciclos absurdos ou alertas
    const passive = analyzeItemRepurchase({
      productTypeKey: 'alimentos.azeite',
      displayName: 'Azeite Extra Virgem',
      categoriaMacro: 'Alimentos',
      subcategoria: 'Óleos e Temperos',
      ondeGuardamosEfetivo: 'Despensa',
      referenceDate: '2026-11-28',
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2024-01-10', quantity: 1, unitPrice: 39.9 },
        { date: '2025-05-01', quantity: 1, unitPrice: 44.9 },
      ],
    });

    assert.equal(passive.temporalWindowUsed, 'window_passive_memory');
    assert.equal(passive.isPassiveWindowOnly, true);
    assert.equal(passive.eligibleForReplenishment, false);
    assert.equal(passive.urgencyScore, 0);
    assert.equal(passive.estimatedCycleDays, null); // Inativo/passivo zera previsão ativa (nunca 477 dias)
  });

  it('aplica priors determinísticos por categoria e detecta lacunas de amostragem (sampling gaps)', () => {
    assert.equal(getCategoryPriorCycleDays('Frutas', 'Fruteira', 'Banana Prata', 'Hortifruti'), 6);
    assert.equal(getCategoryPriorCycleDays('Laticínios', 'Geladeira', 'Queijo Minas', 'Laticínios e Frios'), 12);
    assert.equal(getCategoryPriorCycleDays('Carnes', 'Freezer', 'Patinho Moído', 'Açougue e Peixaria'), 17);
    assert.equal(getCategoryPriorCycleDays('Mercearia', 'Despensa', 'Arroz Tipo 1', 'Alimentos'), 25);
    assert.equal(getCategoryPriorCycleDays('Lavanderia', 'Área de Serviço', 'Detergente', 'Limpeza'), 38);

    const history = consolidateInstancesByDate([
      { date: '2025-01-01', quantity: 1, unitPrice: 10 },
      { date: '2025-01-15', quantity: 1, unitPrice: 10 },
      { date: '2025-01-29', quantity: 1, unitPrice: 10 },
      // Lacuna de 120 dias (> 3 * 14d = 42d)
      { date: '2025-05-29', quantity: 1, unitPrice: 10 },
      { date: '2025-06-12', quantity: 1, unitPrice: 10 },
    ]);
    const regime = analyzeTemporalRegimes(history);
    assert.equal(regime.samplingGapsCount, 1);
    assert.equal(regime.activeRegimeHistory.length, 2);
    assert.equal(regime.activeRegimeHistory[0]?.isAfterSamplingGap, true);
  });

  it('consolida feedbacks com debounce de 72h, adia ainda_tenho +30% sem alterar ciclo histórico, aplica trava <20% e ordena fila', () => {
    const debounced = consolidateFeedbacksWith72hDebounce(
      [
        { type: 'quero_comprar', date: '2026-11-25T10:00:00.000Z' },
        { type: 'ainda_tenho', date: '2026-11-26T12:00:00.000Z' }, // < 72h sem compra -> prevalece última intenção
      ],
      ['2026-11-01', '2026-11-11'],
    );
    assert.equal(debounced.consolidated.length, 1);
    assert.equal(debounced.debouncedCount, 1);
    assert.equal(debounced.latestEffective?.type, 'ainda_tenho');

    // `ainda_tenho` antes do vencimento (previsão natural EMA = 22d em 11/12, faltam 3d > 0) é confirmação neutra sem alterar ciclo
    const postponed = analyzeItemRepurchase({
      productTypeKey: 'bebidas.cafe',
      displayName: 'Café Torrado',
      categoriaMacro: 'Bebidas',
      referenceDate: '2026-12-09',
      strictRecurringGatekeeper: false,
      taxonomyBasalCycleDays: 20,
      instances: [
        { date: '2026-10-10', quantity: 1, unitPrice: 18 },
        { date: '2026-10-30', quantity: 1, unitPrice: 18 },
        { date: '2026-11-19', quantity: 1, unitPrice: 19 },
      ],
      preference: {
        feedback_history: [
          { type: 'quero_comprar', date: '2026-12-07T10:00:00.000Z' },
          { type: 'ainda_tenho', date: '2026-12-09T09:00:00.000Z' }, // no vencimento (20d após 19/11 = 09/12 -> daysUntilNext = 0 <= 0)
        ],
      },
    });
    assert.equal(postponed.estimatedCycleDays, 22); // -10% na taxa (20 / 0.9 = 22d)
    assert.equal(postponed.feedbackCalibratedCycle, true);
    assert.equal(postponed.cycleCalculationMode, 'feedback_adjusted');
    assert.equal(postponed.urgencyStatus, 'not_needed');
    assert.ok(postponed.daysUntilNext !== null && postponed.daysUntilNext >= 7); // adia >= max(H=7d, round(ciclo * 0.3))

    // Recém-reposto (< 20% do ciclo) vai para o final da fila com urgencyScore <= 5
    const restocked = analyzeItemRepurchase({
      productTypeKey: 'limpeza.amaciante',
      displayName: 'Amaciante Concentrado',
      categoriaMacro: 'Limpeza',
      referenceDate: '2026-11-28',
      strictRecurringGatekeeper: false,
      instances: [{ date: '2026-11-27', quantity: 1, unitPrice: 16 }],
    });
    assert.equal(restocked.isRecentlyRestocked, true);
    assert.equal(restocked.urgencyScore <= 5, true);

    // Gatekeeper de elegibilidade e sugestão de recorrência (>= 3 compras em 90d)
    assert.equal(isEligibleForRepurchasePrediction({ status: 'nunca_comprado' }), false);
    assert.equal(isEligibleForRepurchasePrediction({ ignorar_reposicao: true }), false);
    assert.equal(
      isEligibleForRepurchasePrediction({
        status: 'sugestao_descoberta',
        historico_nfce_confirmado: false,
      }),
      false,
    );

    const suggestRecurring = analyzeItemRepurchase({
      productTypeKey: 'hortifruti.banana',
      displayName: 'Banana Prata',
      categoriaMacro: 'Hortifruti',
      referenceDate: '2026-11-28',
      strictRecurringGatekeeper: true,
      instances: [
        { date: '2026-11-01', quantity: 1, unitPrice: 7 },
        { date: '2026-11-10', quantity: 1, unitPrice: 7 },
        { date: '2026-11-19', quantity: 1, unitPrice: 7 },
      ],
    });
    assert.equal(suggestRecurring.suggestMakeRecurring, true);
    assert.equal(suggestRecurring.eligibleForReplenishment, false); // gatekeeper estrito sem isRecurring=true

    // Ordenação: urgente elegível vem antes de recém-reposto e antes de inelegível
    const urgent = analyzeItemRepurchase({
      productTypeKey: 'laticinios.manteiga',
      displayName: 'Manteiga',
      categoriaMacro: 'Laticínios e Frios',
      referenceDate: '2026-11-28',
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-10-20', quantity: 1, unitPrice: 14 },
        { date: '2026-11-05', quantity: 1, unitPrice: 14 },
      ],
    });
    const sorted = sortPredictionsByReplenishmentUrgency([suggestRecurring, restocked, urgent]);
    assert.equal(sorted[0]?.productTypeKey, 'laticinios.manteiga');
    assert.equal(sorted[1]?.productTypeKey, 'limpeza.amaciante');
    assert.equal(sorted[2]?.productTypeKey, 'hortifruti.banana');
  });

  it('Estágio 1 — Onboarding (N=2 compras em 90d): promove uso contínuo doméstico com >= 1 compra e mantém impulso como Ocasional', () => {
    const refDate = '2026-11-28';
    const singleRecent = [{ date: '2026-11-20', quantity: 1, unitPrice: 10 }];

    // Uso contínuo doméstico: Laticínios, Hortifruti, Padaria (pães), Açougue, Café, Água, Higiene básica
    const staples = [
      {
        productTypeKey: 'laticinios.leite_uht',
        displayName: 'Leite Integral 1L',
        categoriaMacro: 'Laticínios e Frios',
        subcategoria: 'Leites',
      },
      {
        productTypeKey: 'hortifruti.banana',
        displayName: 'Banana Prata',
        categoriaMacro: 'Hortifruti',
        subcategoria: 'Frutas',
      },
      {
        productTypeKey: 'padaria.pao_frances',
        displayName: 'Pão Francês',
        categoriaMacro: 'Padaria e Confeitaria',
        subcategoria: 'Pães',
      },
      {
        productTypeKey: 'acougue.patinho',
        displayName: 'Carne Patinho Moído',
        categoriaMacro: 'Açougue e Peixaria',
        subcategoria: 'Carnes Bovinas',
      },
      {
        productTypeKey: 'bebidas.cafe',
        displayName: 'Café Torrado e Moído 500g',
        categoriaMacro: 'Bebidas',
        subcategoria: 'Cafés',
      },
      {
        productTypeKey: 'bebidas.agua_mineral',
        displayName: 'Água Mineral Sem Gás 1,5L',
        categoriaMacro: 'Bebidas',
        subcategoria: 'Águas',
      },
      {
        productTypeKey: 'higiene.creme_dental',
        displayName: 'Creme Dental Colgate 90g',
        categoriaMacro: 'Higiene e Cuidados Pessoais',
        subcategoria: 'Higiene Bucal',
      },
    ];

    for (const item of staples) {
      const pred = analyzeItemRepurchase({
        ...item,
        referenceDate: refDate,
        total90dPurchasesCount: 2,
        strictRecurringGatekeeper: false,
        instances: singleRecent,
      });
      assert.equal(pred.recurrenceRegime, 'onboarding', item.displayName);
      assert.equal(pred.recurrenceCategoryProfile, 'household_staple', item.displayName);
      assert.equal(pred.autoPromotedRecurring, true, item.displayName);
      assert.equal(pred.isRecurring, true, item.displayName);
      assert.equal(pred.recurrenceLabel, 'Recorrente', item.displayName);
      assert.equal(pred.frequencyClassification, 'recorrente', item.displayName);
    }

    // Compras de impulso e confeitaria/doces: permanecem como Ocasional
    const impulseItems = [
      {
        productTypeKey: 'padaria.bolo_chocolate',
        displayName: 'Bolo de Chocolate Recheado',
        categoriaMacro: 'Padaria e Confeitaria',
        subcategoria: 'Confeitaria',
        expectedProfile: 'sweets_chocolates',
      },
      {
        productTypeKey: 'bebidas.cerveja',
        displayName: 'Cerveja Heineken Long Neck 330ml',
        categoriaMacro: 'Bebidas',
        subcategoria: 'Cervejas',
        expectedProfile: 'alcohol',
      },
      {
        productTypeKey: 'alimentos.chocolate',
        displayName: 'Chocolate ao Leite Lacta 90g',
        categoriaMacro: 'Alimentos',
        subcategoria: 'Chocolates e Doces',
        expectedProfile: 'sweets_chocolates',
      },
      {
        productTypeKey: 'alimentos.batata_chips',
        displayName: 'Batata Chips Ruffles 115g',
        categoriaMacro: 'Alimentos',
        subcategoria: 'Biscoitos e Snacks',
        expectedProfile: 'snacks_impulse',
      },
    ] as const;

    for (const item of impulseItems) {
      const pred = analyzeItemRepurchase({
        productTypeKey: item.productTypeKey,
        displayName: item.displayName,
        categoriaMacro: item.categoriaMacro,
        subcategoria: item.subcategoria,
        referenceDate: refDate,
        total90dPurchasesCount: 2,
        strictRecurringGatekeeper: false,
        instances: singleRecent,
      });
      assert.equal(pred.recurrenceRegime, 'onboarding', item.displayName);
      assert.equal(pred.recurrenceCategoryProfile, item.expectedProfile, item.displayName);
      assert.equal(pred.autoPromotedRecurring, false, item.displayName);
      assert.equal(pred.isRecurring, false, item.displayName);
      assert.equal(pred.recurrenceLabel, 'Ocasional', item.displayName);
      assert.equal(pred.frequencyClassification, 'pontual', item.displayName);
    }

    // Água sanitária (Limpeza) NÃO pode ser confundida com água mineral potável
    assert.equal(
      classifyRecurrenceCategoryProfile({
        categoriaMacro: 'Limpeza',
        subcategoria: 'Lavanderia',
        displayName: 'Água Sanitária Qboa 2L',
        productTypeKey: 'limpeza.agua_sanitaria',
      }),
      'standard',
    );
  });

  it('Estágio 2 — Base em Formação (N=8 compras em 90d): promove >= 2 compras em dias distintos e exige >= 3 para álcool e doces/chocolates', () => {
    const refDate = '2026-11-28';

    // Item regular com 2 compras no MESMO dia -> conta apenas 1 dia distinto -> Ocasional
    const sameDayArroz = analyzeItemRepurchase({
      productTypeKey: 'alimentos.arroz',
      displayName: 'Arroz Branco 5kg',
      categoriaMacro: 'Alimentos',
      subcategoria: 'Grãos e Cereais',
      referenceDate: refDate,
      total90dPurchasesCount: 8,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-11-10T09:00:00.000Z', quantity: 1, unitPrice: 28 },
        { date: '2026-11-10T18:00:00.000Z', quantity: 1, unitPrice: 28 },
      ],
    });
    assert.equal(sameDayArroz.recurrenceRegime, 'forming');
    assert.equal(sameDayArroz.recent90dPurchasesCount, 1);
    assert.equal(sameDayArroz.autoPromotedRecurring, false);
    assert.equal(sameDayArroz.recurrenceLabel, 'Ocasional');

    // Item regular com 2 compras em dias distintos -> Recorrente
    const twoDaysArroz = analyzeItemRepurchase({
      productTypeKey: 'alimentos.arroz',
      displayName: 'Arroz Branco 5kg',
      categoriaMacro: 'Alimentos',
      subcategoria: 'Grãos e Cereais',
      referenceDate: refDate,
      total90dPurchasesCount: 8,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-10-15', quantity: 1, unitPrice: 28 },
        { date: '2026-11-15', quantity: 1, unitPrice: 29 },
      ],
    });
    assert.equal(twoDaysArroz.recurrenceRegime, 'forming');
    assert.equal(twoDaysArroz.autoPromotedRecurring, true);
    assert.equal(twoDaysArroz.isRecurring, true);
    assert.equal(twoDaysArroz.recurrenceLabel, 'Recorrente');
    assert.equal(twoDaysArroz.frequencyClassification, 'recorrente');

    // Bebida alcoólica: 2 compras -> Ocasional; 3 compras -> Recorrente
    const beerTwo = analyzeItemRepurchase({
      productTypeKey: 'bebidas.cerveja',
      displayName: 'Cerveja Stella Artois',
      categoriaMacro: 'Bebidas',
      subcategoria: 'Cervejas',
      referenceDate: refDate,
      total90dPurchasesCount: 8,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-10-10', quantity: 6, unitPrice: 5.5 },
        { date: '2026-11-10', quantity: 6, unitPrice: 5.5 },
      ],
    });
    assert.equal(beerTwo.autoPromotedRecurring, false);
    assert.equal(beerTwo.recurrenceLabel, 'Ocasional');

    const beerThree = analyzeItemRepurchase({
      productTypeKey: 'bebidas.cerveja',
      displayName: 'Cerveja Stella Artois',
      categoriaMacro: 'Bebidas',
      subcategoria: 'Cervejas',
      referenceDate: refDate,
      total90dPurchasesCount: 8,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-09-25', quantity: 6, unitPrice: 5.5 },
        { date: '2026-10-20', quantity: 6, unitPrice: 5.5 },
        { date: '2026-11-15', quantity: 6, unitPrice: 5.5 },
      ],
    });
    assert.equal(beerThree.autoPromotedRecurring, true);
    assert.equal(beerThree.recurrenceLabel, 'Recorrente');

    // Doces / chocolates: 2 compras -> Ocasional; 3 compras -> Recorrente
    const chocTwo = analyzeItemRepurchase({
      productTypeKey: 'alimentos.chocolate',
      displayName: 'Chocolate Meio Amargo',
      categoriaMacro: 'Alimentos',
      subcategoria: 'Chocolates e Doces',
      referenceDate: refDate,
      total90dPurchasesCount: 8,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-10-12', quantity: 1, unitPrice: 8.5 },
        { date: '2026-11-12', quantity: 1, unitPrice: 8.5 },
      ],
    });
    assert.equal(chocTwo.autoPromotedRecurring, false);
    assert.equal(chocTwo.recurrenceLabel, 'Ocasional');

    const chocThree = analyzeItemRepurchase({
      productTypeKey: 'alimentos.chocolate',
      displayName: 'Chocolate Meio Amargo',
      categoriaMacro: 'Alimentos',
      subcategoria: 'Chocolates e Doces',
      referenceDate: refDate,
      total90dPurchasesCount: 8,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-09-20', quantity: 1, unitPrice: 8.5 },
        { date: '2026-10-15', quantity: 1, unitPrice: 8.5 },
        { date: '2026-11-12', quantity: 1, unitPrice: 8.5 },
      ],
    });
    assert.equal(chocThree.autoPromotedRecurring, true);
    assert.equal(chocThree.recurrenceLabel, 'Recorrente');
  });

  it('Estágio 3 — Base Madura (N=20 compras em 90d): exige frequência relativa >= 25% E mínimo absoluto >= 3 compras', () => {
    const refDate = '2026-11-28';

    // N=20 -> 25% = 5 compras. Com 4 compras (20%) permanece Ocasional
    const fourOfTwenty = analyzeItemRepurchase({
      productTypeKey: 'laticinios.leite_uht',
      displayName: 'Leite Desnatado 1L',
      categoriaMacro: 'Laticínios e Frios',
      subcategoria: 'Leites',
      referenceDate: refDate,
      total90dPurchasesCount: 20,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-09-15', quantity: 2, unitPrice: 5.5 },
        { date: '2026-10-05', quantity: 2, unitPrice: 5.5 },
        { date: '2026-10-25', quantity: 2, unitPrice: 5.5 },
        { date: '2026-11-15', quantity: 2, unitPrice: 5.5 },
      ],
    });
    assert.equal(fourOfTwenty.recurrenceRegime, 'mature');
    assert.equal(fourOfTwenty.recurrenceRelativeFrequency90d, 0.2);
    assert.equal(fourOfTwenty.autoPromotedRecurring, false);
    assert.equal(fourOfTwenty.recurrenceLabel, 'Ocasional');

    // N=20 -> Com 5 compras (25% >= 25% e >= 3) promove a Recorrente
    const fiveOfTwenty = analyzeItemRepurchase({
      productTypeKey: 'laticinios.leite_uht',
      displayName: 'Leite Desnatado 1L',
      categoriaMacro: 'Laticínios e Frios',
      subcategoria: 'Leites',
      referenceDate: refDate,
      total90dPurchasesCount: 20,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-09-10', quantity: 2, unitPrice: 5.5 },
        { date: '2026-09-25', quantity: 2, unitPrice: 5.5 },
        { date: '2026-10-12', quantity: 2, unitPrice: 5.5 },
        { date: '2026-10-28', quantity: 2, unitPrice: 5.5 },
        { date: '2026-11-15', quantity: 2, unitPrice: 5.5 },
      ],
    });
    assert.equal(fiveOfTwenty.recurrenceRegime, 'mature');
    assert.equal(fiveOfTwenty.recurrenceRelativeFrequency90d, 0.25);
    assert.equal(fiveOfTwenty.autoPromotedRecurring, true);
    assert.equal(fiveOfTwenty.isRecurring, true);
    assert.equal(fiveOfTwenty.recurrenceLabel, 'Recorrente');

    // Fronteira da base madura (N=11): exige mínimo absoluto >= 3 e >= 25%
    const edgeMature2 = evaluateAdaptiveRecurrencePromotion({
      categoriaMacro: 'Hortifruti',
      displayName: 'Tomate',
      item90dPurchasesCount: 2,
      total90dPurchasesCount: 11,
    });
    assert.equal(edgeMature2.regime, 'mature');
    assert.equal(edgeMature2.promotedToRecurring, false);

    const edgeMature3 = evaluateAdaptiveRecurrencePromotion({
      categoriaMacro: 'Hortifruti',
      displayName: 'Tomate',
      item90dPurchasesCount: 3,
      total90dPurchasesCount: 11,
    });
    assert.equal(edgeMature3.regime, 'mature');
    assert.equal(edgeMature3.promotedToRecurring, true);

    // countDistinct90dPurchases e generateAllItemPredictions inferem N automaticamente
    assert.equal(
      countDistinct90dPurchases(
        [
          { id: 'c1', date: '2026-11-01' },
          { id: 'c2', date: '2026-11-10' },
          { id: 'c_old', date: '2026-05-01' }, // fora dos 90 dias
        ],
        refDate,
      ),
      2,
    );

    const batch = generateAllItemPredictions({
      referenceDate: refDate,
      strictRecurringGatekeeper: false,
      itemsByProductType: {
        'laticinios.leite': {
          displayName: 'Leite',
          categoriaMacro: 'Laticínios e Frios',
          instances: [{ date: '2026-11-10', quantity: 2, unitPrice: 5.5 }],
        },
        'bebidas.cerveja': {
          displayName: 'Cerveja',
          categoriaMacro: 'Bebidas',
          subcategoria: 'Cervejas',
          instances: [{ date: '2026-11-20', quantity: 6, unitPrice: 5.0 }],
        },
      },
    });
    const leiteBatch = batch.find((p) => p.productTypeKey === 'laticinios.leite');
    const cervejaBatch = batch.find((p) => p.productTypeKey === 'bebidas.cerveja');
    assert.equal(leiteBatch?.user90dPurchasesCount, 2);
    assert.equal(leiteBatch?.recurrenceLabel, 'Recorrente');
    assert.equal(cervejaBatch?.user90dPurchasesCount, 2);
    assert.equal(cervejaBatch?.recurrenceLabel, 'Ocasional');
  });

  it('Respeita estritamente manual_override: true (nunca promove contra bloqueio manual nem rebaixa item fixado como Recorrente)', () => {
    const refDate = '2026-11-28';

    // Leite em Onboarding (N=2) com manual_override=true e is_recurring=false -> NUNCA promove
    const lockedNonRecurring = analyzeItemRepurchase({
      productTypeKey: 'laticinios.leite_uht',
      displayName: 'Leite Integral',
      categoriaMacro: 'Laticínios e Frios',
      subcategoria: 'Leites',
      referenceDate: refDate,
      total90dPurchasesCount: 2,
      strictRecurringGatekeeper: false,
      instances: [{ date: '2026-11-20', quantity: 2, unitPrice: 5.5 }],
      preference: {
        manual_override: true,
        is_recurring: false,
        is_spot: true,
      },
    });
    assert.equal(lockedNonRecurring.autoPromotedRecurring, false);
    assert.equal(lockedNonRecurring.isRecurring, false);
    assert.equal(lockedNonRecurring.recurrenceLabel, 'Ocasional');
    assert.equal(lockedNonRecurring.frequencyClassification, 'pontual');
    assert.equal(lockedNonRecurring.recurrenceSource, 'manual_override');
    assert.equal(lockedNonRecurring.suggestMakeRecurring, false);

    // Cerveja em Base Madura (N=20) com apenas 1 compra (5%), mas manual_override=true e is_recurring=true -> NUNCA rebaixa
    const lockedRecurring = analyzeItemRepurchase({
      productTypeKey: 'bebidas.cerveja',
      displayName: 'Cerveja Artesanal IPA',
      categoriaMacro: 'Bebidas',
      subcategoria: 'Cervejas',
      referenceDate: refDate,
      total90dPurchasesCount: 20,
      strictRecurringGatekeeper: false,
      instances: [{ date: '2026-11-15', quantity: 2, unitPrice: 14.9 }],
      preference: {
        manual_override: true,
        is_recurring: true,
      },
    });
    assert.equal(lockedRecurring.autoPromotedRecurring, true);
    assert.equal(lockedRecurring.isRecurring, true);
    assert.equal(lockedRecurring.recurrenceLabel, 'Recorrente');
    assert.equal(lockedRecurring.frequencyClassification, 'recorrente');
    assert.equal(lockedRecurring.recurrenceSource, 'manual_override');
  });
});

