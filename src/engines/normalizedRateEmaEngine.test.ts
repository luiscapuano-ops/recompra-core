import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  analyzeItemRepurchase,
  applyFeedbackAndDecayToCycleAnchor,
  computeNormalizedEmaConsumptionRate,
  computeSequentialEmaCycleDays,
  consolidateInstancesByDate,
  CYCLE_EMA_ALPHA,
  CYCLE_EMA_MAX_GAP_MULTIPLIER,
  CYCLE_EMA_MIN_INTERVAL_DAYS,
  EMA_CONSUMPTION_ALPHA,
  EMA_OUTLIER_MAX_RATIO,
  EMA_OUTLIER_MIN_RATIO,
  extractPackageNetVolume,
  normalizeFeedbackEventType,
} from './repurchase.ts';
import {
  computePhysicalHouseholdBasalCycle,
  inferPhysicalTaxonomySpecForNode,
} from './taxonomyPhysicalConsumption.ts';
import {
  executeRecalculateUser,
  InMemoryRecalculateUserStore,
} from '../functions/recalculateUser.ts';
import { buildUserAppMirrorPayload } from '../functions/userAppMirrorRoutes.ts';

describe('Motor de Previsão Unificado — Taxa Normalizada (kg/L/un por dia) + EMA Contínua', () => {
  it('Cenário 1 (Cold Start + single_consumer + unidades canônicas kg/l/un): item individual não multiplica pela casa inteira', () => {
    const familyOfFour = {
      adultsTotal: 2,
      adultsFemale: 1,
      adultsMale: 1,
      seniors: 0,
      teens: 0,
      children: 2,
      babies: 0,
      dogs: 0,
      cats: 0,
    };

    const wheySpec = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'suplementos__whey_protein',
      produto_generico: 'Whey Protein',
      product_type_label: 'Whey Protein 900g',
      categoria_macro: 'Mercearia & Alimentos',
      subcategoria: 'Suplementos Fitness',
      onde_guardamos_efetivo: 'Despensa',
      per_capita_daily_consumption: 0.03, // 30g/dia em kg/dia
      consumption_base_unit: 'kg',
      dimensional_profile: {
        base_unit: 'kg',
        typical_net_quantity_base: 0.9, // pote 900g = 0.9 kg
      },
    });

    assert.equal(wheySpec.consumer_scope, 'single_consumer');
    assert.equal(wheySpec.base_unit, 'kg');

    const wheyCycle = computePhysicalHouseholdBasalCycle({
      spec: wheySpec,
      composition: familyOfFour,
      kitchenUsage: 'moderado',
      basalDose: 1,
    });

    // Mesmo numa família de 4 pessoas, item `single_consumer` mantém 1 consumidor efetivo
    assert.equal(wheyCycle.effectiveConsumers, 1);
    assert.equal(wheyCycle.baseUnit, 'kg');
    assert.equal(wheyCycle.dailyHouseholdConsumption, 0.03);
    assert.equal(wheyCycle.estimatedCycleDays, 30);

    // Já um item coletivo (`general_household`) escala pelos consumidores equivalentes da casa
    const riceSpec = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'graos_e_cereais__arroz_branco',
      produto_generico: 'Arroz Branco',
      product_type_label: 'Arroz Branco 5kg',
      categoria_macro: 'Mercearia & Alimentos',
      subcategoria: 'Grãos e Cereais',
      onde_guardamos_efetivo: 'Despensa',
      per_capita_daily_consumption: 0.08,
      consumption_base_unit: 'kg',
      dimensional_profile: {
        base_unit: 'kg',
        typical_net_quantity_base: 5.0,
      },
    });
    assert.equal(riceSpec.consumer_scope, 'general_household');
    const riceCycle = computePhysicalHouseholdBasalCycle({
      spec: riceSpec,
      composition: familyOfFour,
      kitchenUsage: 'moderado',
      basalDose: 1,
    });
    assert.ok(riceCycle.effectiveConsumers > 2.5);
    assert.ok(riceCycle.dailyHouseholdConsumption > 0.2);
  });

  it('Cenário 2 (Trava superior de outlier 2.5x na EMA): 1 compra seguida 2 dias depois não colapsa ciclo para 2 dias', () => {
    // R_0 = 0.1 kg/dia (1 kg dura 10 dias). Usuário compra 1kg dia 1 e outro 1kg dia 3 (delta_t = 2d => R_obs = 0.5 kg/dia).
    // Trava superior: R_clamped = 2.5 * 0.1 = 0.25 kg/dia.
    // R_novo = 0.35 * 0.25 + 0.65 * 0.1 = 0.1525 kg/dia => dias de estoque = 1 / 0.1525 ≈ 7 dias (jamais 2 dias!).
    const pts = consolidateInstancesByDate(
      [
        { date: '2026-03-01', quantity: 1, unitPrice: 8.9, sizeText: '1kg' },
        { date: '2026-03-03', quantity: 1, unitPrice: 8.9, sizeText: '1kg' },
      ],
      'Feijão Carioca',
      { baseUnit: 'kg', typicalNetQuantityBase: 1.0 },
    );

    const ema = computeNormalizedEmaConsumptionRate({
      initialRatePerDay: 0.1,
      unit: 'kg',
      points: pts,
    });

    const expectedRate =
      EMA_CONSUMPTION_ALPHA * (0.1 * EMA_OUTLIER_MAX_RATIO) + (1 - EMA_CONSUMPTION_ALPHA) * 0.1;
    assert.ok(Math.abs(ema.finalRatePerDay - expectedRate) < 1e-4);
    assert.equal(ema.clampedHighCount, 1);

    const pred = analyzeItemRepurchase({
      productTypeKey: 'graos__feijao_carioca',
      displayName: 'Feijão Carioca 1kg',
      categoriaMacro: 'Mercearia & Alimentos',
      subcategoria: 'Grãos',
      instances: [
        { date: '2026-03-01', quantity: 1, unitPrice: 8.9, sizeText: '1kg' },
        { date: '2026-03-03', quantity: 1, unitPrice: 8.9, sizeText: '1kg' },
      ],
      referenceDate: '2026-03-04',
      initialDailyConsumptionRate: 0.1,
      taxonomyBaseUnit: 'kg',
      taxonomyTypicalNetQuantityBase: 1.0,
      houseTripHorizonDays: 7,
    });

    assert.equal(pred.cycleCalculationMode, 'category_prior');
    assert.equal(pred.dailyHouseholdConsumptionUnit, 'kg');
    assert.ok(pred.estimatedCycleDays !== null && pred.estimatedCycleDays >= 10);
  });

  it('Cenário 3 (Trava inferior 0.3x em blackout de 120 dias): taxa decai suavemente sem estourar o ciclo', () => {
    // R_0 = 0.2 l/dia (1L dura 5 dias). Intervalo de 120 dias => R_obs = 1/120 = 0.00833 l/dia.
    // Trava inferior: R_clamped = 0.3 * 0.2 = 0.06 l/dia.
    // R_novo = 0.35 * 0.06 + 0.65 * 0.2 = 0.151 l/dia (0.755 * R_0).
    const pts = consolidateInstancesByDate(
      [
        { date: '2025-11-01', quantity: 1, unitPrice: 5.5, sizeText: '1L' },
        { date: '2026-03-01', quantity: 1, unitPrice: 5.5, sizeText: '1L' },
      ],
      'Leite Integral',
      { baseUnit: 'l', typicalNetQuantityBase: 1.0 },
    );

    const ema = computeNormalizedEmaConsumptionRate({
      initialRatePerDay: 0.2,
      unit: 'l',
      points: pts,
    });

    const expectedRate =
      EMA_CONSUMPTION_ALPHA * (0.2 * EMA_OUTLIER_MIN_RATIO) + (1 - EMA_CONSUMPTION_ALPHA) * 0.2;
    assert.ok(Math.abs(ema.finalRatePerDay - expectedRate) < 1e-4);
    assert.equal(ema.clampedLowCount, 1);
    assert.ok(Math.round(ema.daysOfStockFromLastPurchase) <= 8); // ~7 dias, jamais 120 dias!
  });

  it('Cenário 4 (Basal quinzenal H=14d com basal_dose > 1 + urgência alinhada a H): days_until_next=6 entra em soon', () => {
    const milkSpec = inferPhysicalTaxonomySpecForNode({
      product_type_key: 'laticinios__leite_uht_integral',
      produto_generico: 'Leite UHT Integral',
      product_type_label: 'Leite UHT Integral 1L',
      categoria_macro: 'Laticínios',
      subcategoria: 'Leites',
      onde_guardamos_efetivo: 'Despensa',
      per_capita_daily_consumption: 0.25, // 0.25 L/dia/pessoa
      consumption_base_unit: 'l',
      dimensional_profile: {
        base_unit: 'l',
        typical_net_quantity_base: 1.0,
      },
    });

    const coupleComp = {
      adultsTotal: 2,
      adultsFemale: 1,
      adultsMale: 1,
      seniors: 0,
      teens: 0,
      children: 0,
      babies: 0,
      dogs: 0,
      cats: 0,
    };

    // Com dose = 1 (1L) e R_0 = 0.5 L/dia => 2d (clamp 3d). Com dose = 6 (6L) => 12 dias!
    const cycle1 = computePhysicalHouseholdBasalCycle({
      spec: milkSpec,
      composition: coupleComp,
      kitchenUsage: 'moderado',
      basalDose: 1,
    });
    const cycle6 = computePhysicalHouseholdBasalCycle({
      spec: milkSpec,
      composition: coupleComp,
      kitchenUsage: 'moderado',
      basalDose: 6,
    });
    assert.equal(cycle6.effectiveStockQuantityBase, 6);
    assert.equal(cycle6.estimatedCycleDays, 12);
    assert.ok(cycle6.estimatedCycleDays > cycle1.estimatedCycleDays);

    // Ancoragem com ciclo = 12d, última compra há 6 dias => faltam 6 dias.
    // Com H = 14 dias (casa quinzenal), 0 < 6 <= 14 => status OBRIGATORIAMENTE 'soon' (nunca 'not_needed')!
    const anchored = applyFeedbackAndDecayToCycleAnchor({
      baseCycleDays: 12,
      baseDailyConsumptionRate: 0.5,
      stockQuantityBase: 6,
      anchorDateIso: '2026-03-01T12:00:00.000Z',
      referenceDateIso: '2026-03-07T12:00:00.000Z',
      houseTripHorizonDays: 14,
      purchaseCount: 1,
    });

    assert.equal(anchored.daysUntilNext, 6);
    assert.equal(anchored.urgencyStatus, 'soon');

    // E quando faltam 15 dias (> H = 14) => 'not_needed'
    const farAnchored = applyFeedbackAndDecayToCycleAnchor({
      baseCycleDays: 20,
      baseDailyConsumptionRate: 0.3,
      stockQuantityBase: 6,
      anchorDateIso: '2026-03-01T12:00:00.000Z',
      referenceDateIso: '2026-03-06T12:00:00.000Z',
      houseTripHorizonDays: 14,
      purchaseCount: 1,
    });
    assert.equal(farAnchored.daysUntilNext, 15);
    assert.equal(farAnchored.urgencyStatus, 'not_needed');
  });

  it('Cenário 5 (Unidades mistas, fallback taxonômico, pesáveis e multipacks): converte tudo para kg/l/un sem colapsar série', () => {
    // Multipack 6x350ml => 2.1 l
    const multipack = extractPackageNetVolume({ sizeText: 'Cerveja Lata 6x350ml' });
    assert.equal(multipack.unit, 'l');
    assert.ok(Math.abs(multipack.value - 2.1) < 1e-4);

    // Gramas => kg
    const grams = extractPackageNetVolume({ sizeText: 'Café Torrado 500g' });
    assert.equal(grams.unit, 'kg');
    assert.equal(grams.value, 0.5);

    // Sem peso na NF + fallback da taxonomia
    const fallback = extractPackageNetVolume({
      sizeText: 'ARROZ TIPO 1',
      unit: 'UN',
      fallbackNetQuantityBase: 5,
      fallbackBaseUnit: 'kg',
    });
    assert.equal(fallback.unit, 'kg');
    assert.equal(fallback.value, 5);
    assert.equal(fallback.source, 'taxonomy_fallback');

    // Pesável (0.625 KG) + item sem gramatura na NF: consolidação preserva unidade 'kg' e imputa o ponto sem peso
    const consolidatedPoints = consolidateInstancesByDate(
      [
        { date: '2026-01-01', quantity: 0.625, unit: 'KG', unitPrice: 39.9, sizeText: 'ALCATRA BOVINA' },
        { date: '2026-01-11', quantity: 1, unit: 'UN', unitPrice: 28.0, sizeText: 'ALCATRA BOVINA' },
      ],
      'Alcatra Bovina',
      { typicalNetQuantityBase: 0.8, baseUnit: 'kg' },
    );

    assert.equal(consolidatedPoints.length, 2);
    assert.equal(consolidatedPoints[0]!.netVolumeUnit, 'kg');
    assert.equal(consolidatedPoints[1]!.netVolumeUnit, 'kg');
    assert.ok(Math.abs((consolidatedPoints[0]!.totalNetVolume ?? 0) - 0.625) < 1e-4);
    assert.ok(Math.abs((consolidatedPoints[1]!.totalNetVolume ?? 0) - 0.8) < 1e-4);
  });

  it('Cenário 6 (Matriz de feedbacks): quero_comprar neutro, ja_acabou=acabou_antes (+15% R), ainda_tenho condicional (-10% R), agora_nao 3/3', () => {
    const baseInstances = [
      { date: '2026-01-01', quantity: 1, unitPrice: 10, sizeText: '1kg' },
      { date: '2026-01-21', quantity: 1, unitPrice: 10, sizeText: '1kg' },
    ];

    const baseline = analyzeItemRepurchase({
      productTypeKey: 'graos__arroz_branco',
      displayName: 'Arroz Branco 1kg',
      instances: baseInstances,
      referenceDate: '2026-01-31', // faltam ~10d (futuro)
      taxonomyBasalCycleDays: 20,
      initialDailyConsumptionRate: 0.05, // 1kg / 0.05 = 20 dias
      taxonomyBaseUnit: 'kg',
      taxonomyTypicalNetQuantityBase: 1,
      houseTripHorizonDays: 7,
    });

    // 6a. quero_comprar é 100% neutro
    const withQueroComprar = analyzeItemRepurchase({
      productTypeKey: 'graos__arroz_branco',
      displayName: 'Arroz Branco 1kg',
      instances: baseInstances,
      referenceDate: '2026-01-31',
      taxonomyBasalCycleDays: 20,
      initialDailyConsumptionRate: 0.05,
      taxonomyBaseUnit: 'kg',
      taxonomyTypicalNetQuantityBase: 1,
      houseTripHorizonDays: 7,
      preference: {
        feedback_history: [{ type: 'quero_comprar', date: '2026-01-30T12:00:00.000Z' }],
      },
    });
    assert.equal(withQueroComprar.estimatedCycleDays, baseline.estimatedCycleDays);
    assert.equal(withQueroComprar.daysUntilNext, baseline.daysUntilNext);
    assert.equal(withQueroComprar.urgencyStatus, baseline.urgencyStatus);
    assert.equal(withQueroComprar.repurchaseProbability, baseline.repurchaseProbability);
    assert.equal(withQueroComprar.dailyHouseholdConsumption, baseline.dailyHouseholdConsumption);
    assert.equal(withQueroComprar.feedbackCalibratedCycle, false);

    // 6b. ja_acabou e acabou_antes normalizam igualmente para acabou_antes, puxam para hoje e aumentam R em +15%
    assert.equal(normalizeFeedbackEventType('ja_acabou'), 'acabou_antes');
    assert.equal(normalizeFeedbackEventType('acabou_antes'), 'acabou_antes');

    const withJaAcabou = analyzeItemRepurchase({
      productTypeKey: 'graos__arroz_branco',
      displayName: 'Arroz Branco 1kg',
      instances: baseInstances,
      referenceDate: '2026-01-31',
      taxonomyBasalCycleDays: 20,
      initialDailyConsumptionRate: 0.05,
      taxonomyBaseUnit: 'kg',
      taxonomyTypicalNetQuantityBase: 1,
      houseTripHorizonDays: 7,
      preference: {
        feedback_history: [{ type: 'ja_acabou', date: '2026-01-31T09:00:00.000Z' }],
      },
    });
    assert.equal(withJaAcabou.activeFeedbackType, 'acabou_antes');
    assert.equal(withJaAcabou.urgencyStatus, 'buy_now');
    assert.equal(withJaAcabou.daysUntilNext, 0);
    assert.equal(withJaAcabou.feedbackCalibratedCycle, true);
    assert.ok(withJaAcabou.dailyHouseholdConsumption > baseline.dailyHouseholdConsumption * 1.1);
    assert.ok(withJaAcabou.estimatedCycleDays !== null && withJaAcabou.estimatedCycleDays < baseline.estimatedCycleDays!);

    // 6c. ainda_tenho quando previsão está no FUTURO (> 0): 100% neutro na taxa e ciclo
    const aindaTenhoFuturo = analyzeItemRepurchase({
      productTypeKey: 'graos__arroz_branco',
      displayName: 'Arroz Branco 1kg',
      instances: baseInstances,
      referenceDate: '2026-01-31', // faltam 10 dias > 0
      taxonomyBasalCycleDays: 20,
      initialDailyConsumptionRate: 0.05,
      taxonomyBaseUnit: 'kg',
      taxonomyTypicalNetQuantityBase: 1,
      houseTripHorizonDays: 7,
      preference: {
        feedback_history: [{ type: 'ainda_tenho', date: '2026-01-31T09:00:00.000Z' }],
      },
    });
    assert.equal(aindaTenhoFuturo.dailyHouseholdConsumption, baseline.dailyHouseholdConsumption);
    assert.equal(aindaTenhoFuturo.estimatedCycleDays, baseline.estimatedCycleDays);
    assert.equal(aindaTenhoFuturo.feedbackCalibratedCycle, false);

    // 6d. ainda_tenho quando previsão está HOJE ou ATRASADA (<= 0): reduz R em -10% e adia max(H, round(ciclo*0.3))
    const aindaTenhoVencido = analyzeItemRepurchase({
      productTypeKey: 'graos__arroz_branco',
      displayName: 'Arroz Branco 1kg',
      instances: baseInstances,
      referenceDate: '2026-02-12', // previsão era 2026-02-10 => daysUntilNext = -2 <= 0
      taxonomyBasalCycleDays: 20,
      initialDailyConsumptionRate: 0.05,
      taxonomyBaseUnit: 'kg',
      taxonomyTypicalNetQuantityBase: 1,
      houseTripHorizonDays: 7,
      preference: {
        feedback_history: [{ type: 'ainda_tenho', date: '2026-02-12T09:00:00.000Z' }],
      },
    });
    assert.equal(aindaTenhoVencido.feedbackCalibratedCycle, true);
    assert.ok(aindaTenhoVencido.dailyHouseholdConsumption < baseline.dailyHouseholdConsumption);
    assert.ok(aindaTenhoVencido.estimatedCycleDays! > baseline.estimatedCycleDays!);
    assert.equal(aindaTenhoVencido.urgencyStatus, 'not_needed');
    assert.ok(aindaTenhoVencido.daysUntilNext !== null && aindaTenhoVencido.daysUntilNext >= 7);

    // 6e. agora_nao: votos 1 e 2 (em janelas distintas >= H) são soneca limpa sem distorcer R/ciclo;
    // voto 3 rebaixa automaticamente para inactive + isRecurring: false
    const agoraNaoVote2 = analyzeItemRepurchase({
      productTypeKey: 'graos__arroz_branco',
      displayName: 'Arroz Branco 1kg',
      instances: baseInstances,
      referenceDate: '2026-02-12',
      taxonomyBasalCycleDays: 20,
      initialDailyConsumptionRate: 0.05,
      taxonomyBaseUnit: 'kg',
      taxonomyTypicalNetQuantityBase: 1,
      houseTripHorizonDays: 10,
      preference: {
        feedback_history: [
          { type: 'agora_nao', date: '2026-02-01T10:00:00.000Z' },
          { type: 'agora_nao', date: '2026-02-12T10:00:00.000Z' },
        ],
      },
    });
    assert.equal(agoraNaoVote2.agoraNaoConsecutiveVotes, 2);
    assert.equal(agoraNaoVote2.urgencyStatus, 'not_needed');
    assert.ok(agoraNaoVote2.snoozedUntil && agoraNaoVote2.snoozedUntil.startsWith('2026-02-22')); // soneca limpa por H = 10d
    assert.equal(agoraNaoVote2.estimatedCycleDays, baseline.estimatedCycleDays); // ciclo intacto!
    assert.equal(agoraNaoVote2.dailyHouseholdConsumption, baseline.dailyHouseholdConsumption); // R intacto!

    const agoraNaoVote3 = analyzeItemRepurchase({
      productTypeKey: 'graos__arroz_branco',
      displayName: 'Arroz Branco 1kg',
      instances: baseInstances,
      referenceDate: '2026-02-23',
      taxonomyBasalCycleDays: 20,
      initialDailyConsumptionRate: 0.05,
      taxonomyBaseUnit: 'kg',
      taxonomyTypicalNetQuantityBase: 1,
      houseTripHorizonDays: 10,
      preference: {
        feedback_history: [
          { type: 'agora_nao', date: '2026-02-01T10:00:00.000Z' },
          { type: 'agora_nao', date: '2026-02-12T10:00:00.000Z' },
          { type: 'agora_nao', date: '2026-02-23T10:00:00.000Z' },
        ],
      },
    });
    assert.equal(agoraNaoVote3.agoraNaoConsecutiveVotes, 3);
    assert.equal(agoraNaoVote3.urgencyStatus, 'inactive');
    assert.equal(agoraNaoVote3.isRecurring, false);
    assert.equal(agoraNaoVote3.estimatedCycleDays, null);
    assert.equal(agoraNaoVote3.daysUntilNext, null);
    assert.equal(agoraNaoVote3.predictedNextDate, null);
    assert.equal(agoraNaoVote3.urgencyScore, 0);
  });

  it('Regra única EMA 0.4/0.6: 0/1 NF mantém basal, ignora intervalo < 3d e hiato > 2.5x (ex.: 2023->2026) e converge intervalos válidos', () => {
    assert.equal(CYCLE_EMA_ALPHA, 0.4);
    assert.equal(CYCLE_EMA_MIN_INTERVAL_DAYS, 3);
    assert.equal(CYCLE_EMA_MAX_GAP_MULTIPLIER, 2.5);

    // 0 ou 1 NF (sem intervalos) -> mantém basal intacto
    const singleNf = computeSequentialEmaCycleDays({
      basalCycleDays: 28,
      datesAsc: ['2026-10-01'],
    });
    assert.equal(singleNf.estimatedCycleDays, 28);
    assert.equal(singleNf.validIntervalsCount, 0);

    // Intervalos < 3d (1d e 2d) e hiato 2023->2026 (> 2.5x) são ignorados; 2 intervalos válidos de 10d convergem pela EMA
    const guarded = computeSequentialEmaCycleDays({
      basalCycleDays: 20,
      datesAsc: [
        '2023-08-01',
        '2023-08-02', // +1d (< 3d, ignorado)
        '2023-08-04', // +2d (< 3d, ignorado)
        '2026-10-01', // hiato > 2.5x (ignorado)
        '2026-10-11', // +10d (válido -> 0.4*10 + 0.6*20 = 16)
        '2026-10-21', // +10d (válido -> 0.4*10 + 0.6*16 = 13.6 -> round = 14)
      ],
    });
    assert.equal(guarded.ignoredShortCount, 2);
    assert.equal(guarded.ignoredGapCount, 1);
    assert.equal(guarded.validIntervalsCount, 2);
    assert.equal(guarded.estimatedCycleDays, 14);
  });

  it('Cenário 7 (Higiene de inativos + espelho kg/l/un): ignorar_reposicao grava null/0 no Firestore e espelho converte g/ml legados', async () => {
    const uid = 'u-inactive-test';
    const store = new InMemoryRecalculateUserStore({
      purchasesByUser: {
        [uid]: [
          {
            id: 'c1',
            data_compra: '2026-01-01T10:00:00.000Z',
            mercado: 'Mercado A',
            itens: [
              {
                nome: 'Refrigerante Cola 2L',
                quantidade: 1,
                unidade: 'UN',
                valor_unitario: 9.5,
                product_type_key: 'bebidas__refrigerante_cola',
                produto_generico: 'Refrigerante Cola',
                categoria_macro: 'Bebidas',
                subcategoria: 'Refrigerantes',
                onde_guardamos_efetivo: 'Geladeira',
              },
            ],
          },
          {
            id: 'c2',
            data_compra: '2026-01-15T10:00:00.000Z',
            mercado: 'Mercado A',
            itens: [
              {
                nome: 'Refrigerante Cola 2L',
                quantidade: 1,
                unidade: 'UN',
                valor_unitario: 9.5,
                product_type_key: 'bebidas__refrigerante_cola',
                produto_generico: 'Refrigerante Cola',
                categoria_macro: 'Bebidas',
                subcategoria: 'Refrigerantes',
                onde_guardamos_efetivo: 'Geladeira',
              },
            ],
          },
        ],
      },
      preferencesByUser: {
        [uid]: [
          {
            id: 'bebidas__refrigerante_cola',
            product_type_key: 'bebidas__refrigerante_cola',
            ignorar_reposicao: true,
          },
        ],
      },
    });

    await executeRecalculateUser(
      { uid, reference_date: '2026-02-01T12:00:00.000Z' },
      store,
    );

    const metrics = Array.from(store.metricsByUser.get(uid)?.values() ?? []);
    const metric = metrics.find(
      (doc) => doc.product_type_key === 'bebidas__refrigerante_cola',
    );
    assert.ok(metric, 'Documento em metricas_previsoes deve existir para histórico real ignorado');
    assert.equal(metric.urgency_status, 'inactive');
    assert.equal(metric.isRecurring, false);
    assert.equal(metric.estimated_cycle_days, null);
    assert.equal(metric.ciclo_medio_dias, null);
    assert.equal(metric.average_cycle_days, null);
    assert.equal(metric.raw_estimated_cycle_days, null);
    assert.equal(metric.days_until_next, null);
    assert.equal(metric.days_until_next_purchase, null);
    assert.equal(metric.next_purchase_date, null);
    assert.equal(metric.proxima_compra, null);
    assert.equal(metric.urgency_score, 0);
    assert.equal(metric.repurchase_probability, 0);

    // Verifica que o Espelho do App aceita kg/l/un e converte legados g/ml -> kg/l
    const mirror = buildUserAppMirrorPayload(
      'u-mirror-unit',
      {
        userDoc: null,
        householdProfileDoc: null,
        comprasDocs: [],
        metricsDocs: [
          {
            id: 'arroz',
            product_type_key: 'graos__arroz',
            produto_generico: 'Arroz',
            origem: 'real_history',
            urgency_status: 'soon',
            ciclo_medio_dias: 15,
            days_until_next: 4,
            daily_household_consumption: 0.25,
            daily_household_consumption_unit: 'kg',
          },
          {
            id: 'leite_legado',
            product_type_key: 'laticinios__leite',
            produto_generico: 'Leite',
            origem: 'real_history',
            urgency_status: 'buy_now',
            ciclo_medio_dias: 7,
            days_until_next: 0,
            daily_household_consumption: 500,
            daily_household_consumption_unit: 'ml',
          },
        ],
        feedbackDocs: [],
        itemPreferenceDocs: [],
        shoppingSessionDocs: [],
      },
      '2026-02-01T12:00:00.000Z',
      false,
    );

    const arrozMirror = mirror.metrics.find((i) => i.product_type_key === 'graos__arroz');
    const leiteMirror = mirror.metrics.find((i) => i.product_type_key === 'laticinios__leite');
    assert.equal(arrozMirror?.daily_household_consumption_unit, 'kg');
    assert.equal(arrozMirror?.daily_household_consumption, 0.25);
    assert.equal(leiteMirror?.daily_household_consumption_unit, 'l');
    assert.equal(leiteMirror?.daily_household_consumption, 0.5);
  });
});
