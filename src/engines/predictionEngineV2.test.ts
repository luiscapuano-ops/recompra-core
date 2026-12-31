import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeItemRepurchase,
  applyFeedbackAndDecayToCycleAnchor,
  buildForecastHistory,
  classifyProbabilityBandV2,
  evaluateBiologicalShelfLifeCap,
  evaluateRanOutEarlyActionability,
  evaluateStillHaveActionability,
  extractPackageNetVolume,
  FORECAST_HISTORY_MAX_ENTRIES,
} from './repurchase.ts';
import { computeRecurrenceAndPredictionForGroup } from '../services/catalogPropagationService.ts';
import {
  executeRecalculateUser,
  InMemoryRecalculateUserStore,
} from '../functions/recalculateUser.ts';
import { buildUserAppMirrorPayload } from '../functions/userAppMirrorRoutes.ts';

function isoDaysAgo(refIso: string, daysAgo: number): string {
  const ms = Date.parse(refIso) - daysAgo * 24 * 60 * 60 * 1000;
  return new Date(ms).toISOString();
}

test('V2.1 — Probabilidade no Horizonte (7d, 14d, 30d) e faixas probability_band_v2', () => {
  const refDate = '2026-10-30T12:00:00.000Z';
  const instances = [
    { date: isoDaysAgo(refDate, 72), quantity: 1, unitPrice: 18, itemName: 'Item Regular 500g' },
    { date: isoDaysAgo(refDate, 48), quantity: 1, unitPrice: 18, itemName: 'Item Regular 500g' },
    { date: isoDaysAgo(refDate, 24), quantity: 1, unitPrice: 18, itemName: 'Item Regular 500g' },
    { date: isoDaysAgo(refDate, 10), quantity: 1, unitPrice: 18, itemName: 'Item Regular 500g' },
  ];

  // Ciclo ~24d, 10d decorridos -> faltam ~14d para esgotar
  const p7 = analyzeItemRepurchase({
    productTypeKey: 'graos_e_cereais__arroz_branco',
    displayName: 'Arroz Branco',
    categoriaMacro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    instances,
    referenceDate: refDate,
    houseTripHorizonDays: 7,
    strictRecurringGatekeeper: false,
  });

  const p14 = analyzeItemRepurchase({
    productTypeKey: 'graos_e_cereais__arroz_branco',
    displayName: 'Arroz Branco',
    categoriaMacro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    instances,
    referenceDate: refDate,
    houseTripHorizonDays: 14,
    strictRecurringGatekeeper: false,
  });

  const p30 = analyzeItemRepurchase({
    productTypeKey: 'graos_e_cereais__arroz_branco',
    displayName: 'Arroz Branco',
    categoriaMacro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    instances,
    referenceDate: refDate,
    houseTripHorizonDays: 30,
    strictRecurringGatekeeper: false,
  });

  assert.equal(p7.houseTripHorizonDays, 7);
  assert.equal(p14.houseTripHorizonDays, 14);
  assert.equal(p30.houseTripHorizonDays, 30);
  assert.ok(
    p7.repurchaseProbability < p14.repurchaseProbability &&
      p14.repurchaseProbability < p30.repurchaseProbability,
    `Esperava P(H=7)=${p7.repurchaseProbability} < P(H=14)=${p14.repurchaseProbability} < P(H=30)=${p30.repurchaseProbability}`,
  );
  assert.equal(p30.probabilityBandV2, 'high');
  assert.equal(classifyProbabilityBandV2(80), 'high');
  assert.equal(classifyProbabilityBandV2(55), 'medium');
  assert.equal(classifyProbabilityBandV2(30), 'low');
  assert.equal(classifyProbabilityBandV2(10), 'not_needed');
  assert.equal(classifyProbabilityBandV2(90, { isInactive: true }), 'not_needed');
});

test('V2.2 — Consumo diário por volume líquido (kg/dia, l/dia, un/dia) e escala proporcional em embalagem promocional 2x', () => {
  assert.deepEqual(extractPackageNetVolume({ sizeText: '500g' }), {
    value: 0.5,
    unit: 'kg',
    source: 'parsed_text',
  });
  assert.deepEqual(extractPackageNetVolume({ sizeText: '1,5kg' }), {
    value: 1.5,
    unit: 'kg',
    source: 'parsed_text',
  });
  assert.deepEqual(extractPackageNetVolume({ sizeText: '2L' }), {
    value: 2,
    unit: 'l',
    source: 'parsed_text',
  });
  assert.deepEqual(extractPackageNetVolume({ sizeText: '12 rolos' }), {
    value: 12,
    unit: 'un',
    source: 'parsed_text',
  });

  const refDate = '2026-10-30T12:00:00.000Z';
  // 3 compras a cada 15d (basal 15d): regra única de EMA por intervalo mantém ciclo em 15d mesmo com variação de embalagem (1kg/15d = 0.0667 kg/d)
  const coffeeBulk = analyzeItemRepurchase({
    productTypeKey: 'cafes_e_chas__cafe_em_po',
    displayName: 'Café em Pó',
    categoriaMacro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 15,
    instances: [
      { date: isoDaysAgo(refDate, 35), quantity: 1, unitPrice: 22, sizeText: '500g' },
      { date: isoDaysAgo(refDate, 20), quantity: 1, unitPrice: 22, sizeText: '500g' },
      { date: isoDaysAgo(refDate, 5), quantity: 1, unitPrice: 39, sizeText: '1kg' },
    ],
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });

  assert.equal(coffeeBulk.dailyHouseholdConsumptionUnit, 'kg');
  assert.ok(
    Math.abs(coffeeBulk.dailyHouseholdConsumption - 0.0667) < 0.002,
    `Consumo esperado ~0.0667 kg/dia, obtido ${coffeeBulk.dailyHouseholdConsumption}`,
  );
  assert.equal(coffeeBulk.estimatedCycleDays, 15);

  // Líquido em l/dia a cada 20d (basal 20d): ciclo estável em 20d (1L / 20d = 0.05 l/d)
  const oilBulk = analyzeItemRepurchase({
    productTypeKey: 'oleos_e_azeites__azeite_de_oliva',
    displayName: 'Azeite de Oliva',
    categoriaMacro: 'Despensa e mercearia',
    subcategoria: 'Óleos e Azeites',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
    instances: [
      { date: isoDaysAgo(refDate, 45), quantity: 1, unitPrice: 32, sizeText: '500ml' },
      { date: isoDaysAgo(refDate, 25), quantity: 1, unitPrice: 32, sizeText: '500ml' },
      { date: isoDaysAgo(refDate, 5), quantity: 2, unitPrice: 30, sizeText: '500ml' },
    ],
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });

  assert.equal(oilBulk.dailyHouseholdConsumptionUnit, 'l');
  assert.ok(Math.abs(oilBulk.dailyHouseholdConsumption - 0.05) < 0.002);
  assert.equal(oilBulk.estimatedCycleDays, 20);

  // Item pesável em KG a cada 10d reporta kg/dia (0.9 kg / 10d = 0.09 kg/dia)
  const weighable = analyzeItemRepurchase({
    productTypeKey: 'legumes__tomate',
    displayName: 'Tomate',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Legumes',
    ondeGuardamosEfetivo: 'Geladeira',
    taxonomyBasalCycleDays: 10,
    instances: [
      { date: isoDaysAgo(refDate, 24), quantity: 1.0, unitPrice: 9, unit: 'KG' },
      { date: isoDaysAgo(refDate, 14), quantity: 0.8, unitPrice: 9, unit: 'KG' },
      { date: isoDaysAgo(refDate, 4), quantity: 0.9, unitPrice: 9, unit: 'KG' },
    ],
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });

  assert.equal(weighable.dailyHouseholdConsumptionUnit, 'kg');
  assert.ok(Math.abs(weighable.dailyHouseholdConsumption - 0.09) < 0.01);
  assert.equal(weighable.estimatedCycleDays, 10);
});

test('V2.3 — Teto único de 21 dias apenas para perecíveis frescos não congeláveis (ovos, folhosos, frutas e legumes) e isenção nas demais categorias', () => {
  // (a) TETO ÚNICO DE 21 DIAS: Ovos, Folhosos/Verduras/Temperos frescos, Frutas frescas, Legumes frescos
  const eggs = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'ovos__ovo_branco',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Ovos',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Ovo Branco',
  });
  assert.equal(eggs.maxShelfLifeDays, 21);
  assert.equal(eggs.isPerishable, true);

  // Ovos continuam com teto de 21d mesmo se classificados sob Frios e laticínios
  const eggsInDairyMacro = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'ovos__ovo_caipira',
    categoriaMacro: 'Frios e laticínios',
    subcategoria: 'Ovos',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Ovo Caipira',
  });
  assert.equal(eggsInDairyMacro.maxShelfLifeDays, 21);
  assert.equal(eggsInDairyMacro.isPerishable, true);

  const herb = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'temperos_frescos__salsinha',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Ervas e Temperos Frescos',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Salsinha Fresca',
  });
  assert.equal(herb.maxShelfLifeDays, 21);
  assert.equal(herb.isPerishable, true);

  const lettuce = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'verduras_e_folhas__alface',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Verduras e Folhas',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Alface Crespa',
  });
  assert.equal(lettuce.maxShelfLifeDays, 21);
  assert.equal(lettuce.isPerishable, true);

  const strawberry = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'frutas__morango',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Frutas',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Morango',
  });
  assert.equal(strawberry.maxShelfLifeDays, 21);
  assert.equal(strawberry.isPerishable, true);

  const lime = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'frutas_citricas__limao_taiti',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Frutas Cítricas',
    ondeGuardamosEfetivo: 'Fruteira',
    displayName: 'Limão Taiti',
  });
  assert.equal(lime.maxShelfLifeDays, 21);
  assert.equal(lime.isPerishable, true);

  const tomato = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'legumes__tomate',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Legumes',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Tomate Italiano',
  });
  assert.equal(tomato.maxShelfLifeDays, 21);
  assert.equal(tomato.isPerishable, true);

  const potato = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'legumes__batata',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Legumes',
    ondeGuardamosEfetivo: 'Fruteira',
    displayName: 'Batata Inglesa',
  });
  assert.equal(potato.maxShelfLifeDays, 21);
  assert.equal(potato.isPerishable, true);

  // (b) SEM TRAVA (maxShelfLifeDays === null): Pães/Padaria, Carnes/Aves/Peixes, Frios/Queijos, Laticínios, Congelados, Despensa/Limpeza
  const bread = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'paes__pao_de_forma_tradicional',
    categoriaMacro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    displayName: 'Pão de Forma Tradicional',
  });
  assert.equal(bread.maxShelfLifeDays, null);

  const frenchBread = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'paes__pao_frances',
    categoriaMacro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    displayName: 'Pão Francês',
  });
  assert.equal(frenchBread.maxShelfLifeDays, null);

  const freshMilk = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'leites__leite_fresco_pasteurizado',
    categoriaMacro: 'Frios e laticínios',
    subcategoria: 'Leites',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Leite Fresco Pasteurizado Tipo A',
  });
  assert.equal(freshMilk.maxShelfLifeDays, null);

  const yogurt = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'iogurtes__iogurte_natural',
    categoriaMacro: 'Frios e laticínios',
    subcategoria: 'Iogurtes',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Iogurte Natural',
  });
  assert.equal(yogurt.maxShelfLifeDays, null);

  const slicedHam = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'frios_embutidos_e_pates__presunto',
    categoriaMacro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Presunto Fatiado',
  });
  assert.equal(slicedHam.maxShelfLifeDays, null);

  const freshCheese = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'queijos__queijo_minas_frescal',
    categoriaMacro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Queijo Minas Frescal',
  });
  assert.equal(freshCheese.maxShelfLifeDays, null);

  const beef = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'carnes_bovinas__patinho',
    categoriaMacro: 'Açougue e peixaria',
    subcategoria: 'Carnes Bovinas',
    ondeGuardamosEfetivo: 'Freezer',
    displayName: 'Patinho Moído',
  });
  assert.equal(beef.maxShelfLifeDays, null);

  const poultry = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'aves__peito_de_frango',
    categoriaMacro: 'Açougue e peixaria',
    subcategoria: 'Aves',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Peito de Frango',
  });
  assert.equal(poultry.maxShelfLifeDays, null);

  const fish = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'peixes__salmao',
    categoriaMacro: 'Açougue e peixaria',
    subcategoria: 'Peixes',
    ondeGuardamosEfetivo: 'Geladeira',
    displayName: 'Filé de Salmão Fresco',
  });
  assert.equal(fish.maxShelfLifeDays, null);

  const frozenFruit = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'frutas_e_polpas_congeladas__morango_congelado',
    categoriaMacro: 'Congelados',
    subcategoria: 'Frutas Congeladas',
    ondeGuardamosEfetivo: 'Freezer',
    displayName: 'Morango Congelado 500g',
  });
  assert.equal(frozenFruit.maxShelfLifeDays, null);

  const uhtMilk = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'leites__leite_integral',
    categoriaMacro: 'Frios e laticínios',
    subcategoria: 'Leites',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    displayName: 'Leite Integral UHT 1L',
  });
  assert.equal(uhtMilk.maxShelfLifeDays, null);

  const detergent = evaluateBiologicalShelfLifeCap({
    productTypeKey: 'lava_loucas__detergente_liquido',
    categoriaMacro: 'Limpeza e lavanderia',
    subcategoria: 'Lava-louças',
    ondeGuardamosEfetivo: 'Área de serviço',
    displayName: 'Detergente Líquido 500ml',
  });
  assert.equal(detergent.maxShelfLifeDays, null);

  // Aplicação efetiva no motor: alface com compras espaçadas de 30d -> travado em 21d
  const refDate = '2026-10-30T12:00:00.000Z';
  const cappedLettuce = analyzeItemRepurchase({
    productTypeKey: 'verduras_e_folhas__alface',
    displayName: 'Alface Crespa',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Verduras e Folhas',
    ondeGuardamosEfetivo: 'Geladeira',
    taxonomyBasalCycleDays: 25,
    instances: [
      { date: isoDaysAgo(refDate, 64), quantity: 1, unitPrice: 5 },
      { date: isoDaysAgo(refDate, 34), quantity: 1, unitPrice: 5 },
      { date: isoDaysAgo(refDate, 4), quantity: 1, unitPrice: 5 },
    ],
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });

  assert.equal(cappedLettuce.maxShelfLifeDays, 21);
  assert.equal(cappedLettuce.shelfLifeCapped, true);
  assert.equal(cappedLettuce.estimatedCycleDays, 21);

  // Pão de forma e presunto/iogurte com intervalo real de 30d -> SEM trava, mantém 30d reais
  const uncappedBread = analyzeItemRepurchase({
    productTypeKey: 'paes__pao_de_forma_tradicional',
    displayName: 'Pão de Forma Tradicional',
    categoriaMacro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 30,
    instances: [
      { date: isoDaysAgo(refDate, 64), quantity: 1, unitPrice: 11 },
      { date: isoDaysAgo(refDate, 34), quantity: 1, unitPrice: 11 },
      { date: isoDaysAgo(refDate, 4), quantity: 1, unitPrice: 11 },
    ],
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });
  assert.equal(uncappedBread.maxShelfLifeDays, null);
  assert.equal(uncappedBread.shelfLifeCapped, false);
  assert.equal(uncappedBread.estimatedCycleDays, 30);

  const uncappedCheese = analyzeItemRepurchase({
    productTypeKey: 'queijos__queijo_minas_frescal',
    displayName: 'Queijo Minas Frescal',
    categoriaMacro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    ondeGuardamosEfetivo: 'Geladeira',
    taxonomyBasalCycleDays: 30,
    instances: [
      { date: isoDaysAgo(refDate, 64), quantity: 1, unitPrice: 24 },
      { date: isoDaysAgo(refDate, 34), quantity: 1, unitPrice: 24 },
      { date: isoDaysAgo(refDate, 4), quantity: 1, unitPrice: 24 },
    ],
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });
  assert.equal(uncappedCheese.maxShelfLifeDays, null);
  assert.equal(uncappedCheese.shelfLifeCapped, false);
  assert.equal(uncappedCheese.estimatedCycleDays, 30);
});

test('V2.4 — Transição suave POF IBGE (basal_ibge -> ibge_blended 50/50 -> real_history) e bloqueio de 1 compra como Recorrente', () => {
  const refMs = Date.parse('2026-10-30T12:00:00.000Z');
  const dayMs = 24 * 60 * 60 * 1000;

  // 1 compra real: basis = basal_ibge e NÃO vira Recorrente automaticamente
  const onePurchase = computeRecurrenceAndPredictionForGroup({
    purchaseTimestampsMs: [refMs - 10 * dayMs],
    referenceMs: refMs,
    productTypeKey: 'graos_e_cereais__feijao_carioca',
    displayName: 'Feijão Carioca',
    categoriaMacro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
  });
  assert.equal(onePurchase.prediction_basis, 'basal_ibge');
  assert.equal(onePurchase.isRecurring, false);
  assert.equal(onePurchase.recurrenceLabel, 'Ocasional');

  // 2 compras válidas (intervalo real = 10d, basal = 20d) -> EMA 0.4/0.6: 0.4*10 + 0.6*20 = 16d
  const twoPurchases = computeRecurrenceAndPredictionForGroup({
    purchaseTimestampsMs: [refMs - 15 * dayMs, refMs - 5 * dayMs],
    referenceMs: refMs,
    productTypeKey: 'graos_e_cereais__feijao_carioca',
    displayName: 'Feijão Carioca',
    categoriaMacro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
  });
  assert.equal(twoPurchases.prediction_basis, 'ibge_blended');
  assert.equal(twoPurchases.estimated_cycle_days, 16);
  assert.equal(twoPurchases.isRecurring, true);

  // 3+ compras válidas (intervalos reais = 10d, 10d) -> EMA 0.4/0.6: round(0.4*10 + 0.6*16) = 14d
  const threePurchases = computeRecurrenceAndPredictionForGroup({
    purchaseTimestampsMs: [refMs - 25 * dayMs, refMs - 15 * dayMs, refMs - 5 * dayMs],
    referenceMs: refMs,
    productTypeKey: 'graos_e_cereais__feijao_carioca',
    displayName: 'Feijão Carioca',
    categoriaMacro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
  });
  assert.equal(threePurchases.prediction_basis, 'real_history');
  assert.equal(threePurchases.estimated_cycle_days, 14);
});

test('V2.5 — Proteção contra hiatos / pausas de hábito (>45d perecíveis e >120d não perecíveis)', () => {
  const refDate = '2026-10-30T12:00:00.000Z';
  const refMs = Date.parse(refDate);
  const dayMs = 24 * 60 * 60 * 1000;

  // Perecível com 2 compras separadas por 60d (hiato ignorado > 2.5x) e compra recente há 5d:
  // mantém ciclo basal ativo (não zera ciclo_medio_dias para null)
  const perishablePauseOnly = computeRecurrenceAndPredictionForGroup({
    purchaseTimestampsMs: [refMs - 65 * dayMs, refMs - 5 * dayMs],
    referenceMs: refMs,
    productTypeKey: 'frutas__morango',
    displayName: 'Morango',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Frutas',
    ondeGuardamosEfetivo: 'Geladeira',
  });
  assert.equal(perishablePauseOnly.habit_pause_detected, true);
  assert.equal(perishablePauseOnly.prediction_basis, 'basal_ibge');
  assert.equal(perishablePauseOnly.isRecurring, true);
  assert.ok(perishablePauseOnly.estimated_cycle_days !== null && perishablePauseOnly.estimated_cycle_days > 0);

  // Perecível com rotina semanal (7d) interrompida por pausa de 55d e retomada semanal (7d):
  // mediana permanece 7d, sem ser contaminada pela pausa de 55d
  const perishableResumed = analyzeItemRepurchase({
    productTypeKey: 'frutas__morango',
    displayName: 'Morango',
    categoriaMacro: 'Hortifrúti',
    subcategoria: 'Frutas',
    ondeGuardamosEfetivo: 'Geladeira',
    instances: [
      { date: isoDaysAgo(refDate, 72), quantity: 1, unitPrice: 12 },
      { date: isoDaysAgo(refDate, 65), quantity: 1, unitPrice: 12 },
      { date: isoDaysAgo(refDate, 10), quantity: 1, unitPrice: 12 },
      { date: isoDaysAgo(refDate, 3), quantity: 1, unitPrice: 12 },
    ],
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });
  assert.equal(perishableResumed.habitPauseDetected, true);
  assert.equal(perishableResumed.estimatedCycleDays, 7);

  // Não perecível com rotina mensal (30d), pausa de 140d (> 120d) e retomada em 30d:
  const nonPerishableResumed = analyzeItemRepurchase({
    productTypeKey: 'lavanderia__amaciante',
    displayName: 'Amaciante',
    categoriaMacro: 'Limpeza e lavanderia',
    subcategoria: 'Lavanderia',
    ondeGuardamosEfetivo: 'Área de serviço',
    taxonomyBasalCycleDays: 30,
    instances: [
      { date: isoDaysAgo(refDate, 205), quantity: 1, unitPrice: 18, sizeText: '2L' },
      { date: isoDaysAgo(refDate, 175), quantity: 1, unitPrice: 18, sizeText: '2L' },
      { date: isoDaysAgo(refDate, 35), quantity: 1, unitPrice: 18, sizeText: '2L' },
      { date: isoDaysAgo(refDate, 5), quantity: 1, unitPrice: 18, sizeText: '2L' },
    ],
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });
  assert.equal(nonPerishableResumed.habitPauseDetected, true);
  assert.equal(nonPerishableResumed.estimatedCycleDays, 30);
});

test('V2.6 — Reset imediato na NF e decaimento por viagens subsequentes da casa sem recompra', () => {
  const refDate = '2026-10-30T12:00:00.000Z';

  // Item com ciclo 20d, última compra há 66d (46d vencido) e 6 NFs posteriores da casa sem ele -> inactive
  const decayed = analyzeItemRepurchase({
    productTypeKey: 'biscoitos_e_snacks__biscoito_doce',
    displayName: 'Biscoito Doce',
    categoriaMacro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
    instances: [
      { date: isoDaysAgo(refDate, 106), quantity: 1, unitPrice: 7 },
      { date: isoDaysAgo(refDate, 86), quantity: 1, unitPrice: 7 },
      { date: isoDaysAgo(refDate, 66), quantity: 1, unitPrice: 7 },
    ],
    userReceiptDates: [
      isoDaysAgo(refDate, 106),
      isoDaysAgo(refDate, 86),
      isoDaysAgo(refDate, 66),
      isoDaysAgo(refDate, 42),
      isoDaysAgo(refDate, 35),
      isoDaysAgo(refDate, 28),
      isoDaysAgo(refDate, 21),
      isoDaysAgo(refDate, 14),
      isoDaysAgo(refDate, 7),
    ],
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });

  assert.equal(decayed.subsequentMissedTripsCount, 6);
  assert.equal(decayed.urgencyStatus, 'inactive');
  assert.equal(decayed.decayedFromBuyNow, true);
  assert.equal(decayed.probabilityBandV2, 'not_needed');

  // Nova NF hoje reseta imediatamente para not_needed / recém-reposto
  const resetAfterNf = analyzeItemRepurchase({
    productTypeKey: 'biscoitos_e_snacks__biscoito_doce',
    displayName: 'Biscoito Doce',
    categoriaMacro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
    instances: [
      { date: isoDaysAgo(refDate, 86), quantity: 1, unitPrice: 7 },
      { date: isoDaysAgo(refDate, 66), quantity: 1, unitPrice: 7 },
      { date: isoDaysAgo(refDate, 1), quantity: 1, unitPrice: 7 },
    ],
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });

  assert.equal(resetAfterNf.urgencyStatus, 'not_needed');
  assert.equal(resetAfterNf.isRecentlyRestocked, true);
  assert.equal(resetAfterNf.subsequentMissedTripsCount, 0);
});

test('V2.7 — Aprendizado contínuo pelos 4 feedbacks (ainda_tenho recalibra taxa -10%, acabou_antes +15%, quero_comprar neutro, agora_nao)', () => {
  const refDate = '2026-10-30T12:00:00.000Z';

  // 1) ainda_tenho único na rodada anterior no vencimento (`daysUntilNext <= 0`) + nova compra posterior -> recalibra taxa em -10% (20 / 0.9 = 22d)
  const aindaTenhoNextRound = analyzeItemRepurchase({
    productTypeKey: 'cafes_e_chas__cafe_em_po',
    displayName: 'Café em Pó',
    categoriaMacro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
    instances: [
      { date: isoDaysAgo(refDate, 45), quantity: 1, unitPrice: 22, sizeText: '500g' },
      { date: isoDaysAgo(refDate, 25), quantity: 1, unitPrice: 22, sizeText: '500g' },
      { date: isoDaysAgo(refDate, 5), quantity: 1, unitPrice: 22, sizeText: '500g' },
    ],
    preference: {
      // Ciclo anterior (âncora -25d, previsto -5d 12h): feedback em -5d 09h (`daysUntilNext = 0 <= 0`) antes da NF de -5d 12h
      feedback_history: [{ type: 'ainda_tenho', date: '2026-10-25T09:00:00.000Z' }],
    },
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });

  assert.equal(aindaTenhoNextRound.estimatedCycleDays, 22);
  assert.ok(aindaTenhoNextRound.householdConsumptionFactor >= 1.1);
  assert.equal(aindaTenhoNextRound.feedbackCalibratedCycle, true);

  // 2) acabou_antes aumenta taxa (+15%) e ativa buy_now imediato
  const acabouAntes = analyzeItemRepurchase({
    productTypeKey: 'cafes_e_chas__cafe_em_po',
    displayName: 'Café em Pó',
    categoriaMacro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
    instances: [
      { date: isoDaysAgo(refDate, 50), quantity: 1, unitPrice: 22, sizeText: '500g' },
      { date: isoDaysAgo(refDate, 30), quantity: 1, unitPrice: 22, sizeText: '500g' },
      { date: isoDaysAgo(refDate, 10), quantity: 1, unitPrice: 22, sizeText: '500g' },
    ],
    preference: {
      feedback_history: [{ type: 'acabou_antes', date: isoDaysAgo(refDate, 1) }],
    },
    referenceDate: refDate,
    strictRecurringGatekeeper: false,
  });

  assert.equal(acabouAntes.urgencyStatus, 'buy_now');
  assert.ok(acabouAntes.estimatedCycleDays !== null && acabouAntes.estimatedCycleDays < 20);
  assert.ok(acabouAntes.householdConsumptionFactor < 1);
});

test('V2.8 — Histórico de acurácia (forecast_history, máx 10) persistido em metricas_previsoes e exposto no App Mirror', async () => {
  const refIso = '2026-10-30T12:00:00.000Z';

  // Verifica teto de 10 entradas no buildForecastHistory com 14 compras
  const manyPoints = Array.from({ length: 14 }, (_, idx) => ({
    date: isoDaysAgo(refIso, (14 - idx) * 7).slice(0, 10),
    totalQuantity: 1,
    totalPrice: 10,
    avgUnitPrice: 10,
    market: 'Mercado',
    unit: 'UN',
    skuCount: 1,
    skuBreakdown: [],
    totalNetVolume: 0.5,
    netVolumeUnit: 'kg' as const,
  }));
  const fullHistory = buildForecastHistory({
    consolidatedHistory: manyPoints,
    categoryPriorCycleDays: 14,
    taxonomyBasalCycleDays: 14,
    maxShelfLifeDays: null,
    isWeighableOrMixed: false,
  });
  assert.equal(fullHistory.length, FORECAST_HISTORY_MAX_ENTRIES);
  assert.equal(fullHistory[fullHistory.length - 1]?.error_days, 0);

  // Fluxo completo via executeRecalculateUser + buildUserAppMirrorPayload
  const uid = 'uid_v2_e2e';
  const store = new InMemoryRecalculateUserStore({
    globalCatalog: [
      {
        id: 'cat_cafe_500g',
        ean: '7890000000101',
        descricao_normalizada: 'Cafe em Po 500g',
        tamanho: '500g',
        categoria_macro: 'Bebidas',
        subcategoria: 'Cafés e Chás',
        produto_generico: 'Café em Pó',
        product_type_key: 'cafes_e_chas__cafe_em_po',
        product_type_label: 'Café em Pó',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
    ],
    productTaxonomy: [
      {
        id: 'cafes_e_chas__cafe_em_po',
        product_type_key: 'cafes_e_chas__cafe_em_po',
        produto_generico: 'Café em Pó',
        categoria_macro: 'Bebidas',
        subcategoria: 'Cafés e Chás',
        onde_guardamos_efetivo: 'Despensa/Armário',
        default_basal_days: 15,
        active: true,
      },
      {
        id: 'verduras_e_folhas__alface',
        product_type_key: 'verduras_e_folhas__alface',
        produto_generico: 'Alface',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Verduras e Folhas',
        onde_guardamos_efetivo: 'Geladeira',
        per_capita_daily_consumption: 0.015,
        consumption_base_unit: 'un',
        dimensional_profile: {
          price_basis: 'PER_UNIT',
          unit: 'un',
          typical_net_quantity_base: 1,
          base_unit: 'un',
        },
        default_basal_days: 30,
        active: true,
      },
    ],
    purchasesByUser: {
      [uid]: [
        {
          id: 'nf_1',
          data_emissao: isoDaysAgo(refIso, 42),
          estabelecimento: 'Mercado Teste',
          itens: [{ descricao: 'CAFE EM PO 500G', ean: '7890000000101', quantidade: 1, valorUnitario: 20 }],
        },
        {
          id: 'nf_2',
          data_emissao: isoDaysAgo(refIso, 28),
          estabelecimento: 'Mercado Teste',
          itens: [{ descricao: 'CAFE EM PO 500G', ean: '7890000000101', quantidade: 1, valorUnitario: 20 }],
        },
        {
          id: 'nf_3',
          data_emissao: isoDaysAgo(refIso, 14),
          estabelecimento: 'Mercado Teste',
          itens: [{ descricao: 'CAFE EM PO 500G', ean: '7890000000101', quantidade: 1, valorUnitario: 20 }],
        },
        {
          id: 'nf_4',
          data_emissao: isoDaysAgo(refIso, 2),
          estabelecimento: 'Mercado Teste',
          itens: [{ descricao: 'CAFE EM PO 500G', ean: '7890000000101', quantidade: 1, valorUnitario: 20 }],
        },
      ],
    },
    householdProfilesByUser: {
      [uid]: {
        onboardingVersion: 'v6',
        completedAt: isoDaysAgo(refIso, 3),
        composition: { adultsTotal: 2, children: 0, babies: 0, dogs: 0, cats: 0 },
        basalCartItems: [
          {
            product_type_key: 'verduras_e_folhas__alface',
            produto_generico: 'Alface',
            categoria_macro: 'Hortifrúti',
            subcategoria: 'Verduras e Folhas',
            onde_guardamos_efetivo: 'Geladeira',
            adjustedCycleDays: 30,
            dose: 4,
            unit: 'UN',
          },
        ],
      },
    },
  });

  const summary = await executeRecalculateUser(
    { uid, reference_date: refIso },
    store,
  );
  assert.equal(summary.ok, true);

  const metricsCol = store.metricsByUser.get(uid);
  assert.ok(metricsCol);

  const coffeeMetric = metricsCol.get('cafes_e_chas__cafe_em_po');
  assert.ok(coffeeMetric);
  assert.equal(coffeeMetric.prediction_basis, 'real_history');
  assert.equal(coffeeMetric.daily_household_consumption_unit, 'kg');
  assert.ok(typeof coffeeMetric.daily_household_consumption === 'number' && coffeeMetric.daily_household_consumption > 0);
  assert.equal(coffeeMetric.shelf_life_capped, false);
  assert.ok(Array.isArray(coffeeMetric.forecast_history) && coffeeMetric.forecast_history.length === 3);

  // Basal V6 de Alface teve ciclo 30d travado pelo teto único de 21d!
  const lettuceBasalMetric = metricsCol.get('verduras_e_folhas__alface');
  assert.ok(lettuceBasalMetric);
  assert.equal(lettuceBasalMetric.prediction_basis, 'basal_ibge');
  assert.equal(lettuceBasalMetric.max_shelf_life_days, 21);
  assert.equal(lettuceBasalMetric.shelf_life_capped, true);
  assert.equal(lettuceBasalMetric.estimated_cycle_days, 21);

  // Exposição no App Mirror
  const mirror = buildUserAppMirrorPayload(
    uid,
    {
      userDoc: { id: uid, displayName: 'Tester V2' },
      householdProfileDoc: null,
      metricsDocs: Array.from(metricsCol.entries()).map(([id, data]) => ({ ...data, id })),
      comprasDocs: [],
      feedbackDocs: [],
      itemPreferenceDocs: [],
      shoppingSessionDocs: [],
    },
    refIso,
    false,
  );
  const mirrorCoffee = mirror.metrics.find((m) => m.product_type_key === 'cafes_e_chas__cafe_em_po');
  assert.ok(mirrorCoffee);
  assert.equal(mirrorCoffee.prediction_basis, 'real_history');
  assert.equal(mirrorCoffee.daily_household_consumption_unit, 'kg');
  assert.equal(mirrorCoffee.forecast_history?.length, 3);
  assert.ok(mirrorCoffee.probability_band_v2);
});

test('V2.9 — Travas conceituais de timing para still_have (ainda_tenho) e ran_out_early (acabou_antes) no motor e basal', () => {
  // Helpers puros de elegibilidade
  assert.equal(
    evaluateStillHaveActionability({
      anchorDayKey: '2026-10-01',
      feedbackDayKey: '2026-10-18', // 20 - 17 = 3d > 2 -> confirmação neutra
      cycleDays: 20,
    }).isActionable,
    false,
  );
  assert.equal(
    evaluateStillHaveActionability({
      anchorDayKey: '2026-10-01',
      feedbackDayKey: '2026-10-19', // 20 - 18 = +2d > 0 -> previsão ainda no futuro (neutro)
      cycleDays: 20,
    }).isActionable,
    false,
  );
  assert.equal(
    evaluateStillHaveActionability({
      anchorDayKey: '2026-10-01',
      feedbackDayKey: '2026-10-21', // 20 - 20 = 0d <= 0 -> no vencimento (acionável)
      cycleDays: 20,
    }).isActionable,
    true,
  );
  assert.equal(
    evaluateStillHaveActionability({
      anchorDayKey: '2026-10-01',
      feedbackDayKey: '2026-10-25', // vencido (-4d <= 0) -> acionável
      cycleDays: 20,
    }).isActionable,
    true,
  );
  assert.equal(
    evaluateRanOutEarlyActionability({
      anchorDayKey: '2026-10-01',
      feedbackDayKey: '2026-10-15', // 20 - 14 = +6d > 0 -> encurta
      cycleDays: 20,
    }).canShortenCycle,
    true,
  );
  assert.equal(
    evaluateRanOutEarlyActionability({
      anchorDayKey: '2026-10-01',
      feedbackDayKey: '2026-10-21', // 20 - 20 = 0 <= 0 -> vencido, não encurta
      cycleDays: 20,
    }).canShortenCycle,
    false,
  );
  assert.equal(
    evaluateRanOutEarlyActionability({
      anchorDayKey: '2026-10-01',
      feedbackDayKey: '2026-10-24', // 20 - 23 = -3 <= 0 -> vencido, não encurta
      cycleDays: 20,
    }).canShortenCycle,
    false,
  );

  // Compras com ciclo exato de 20 dias: 2026-09-20 -> 2026-10-10 -> 2026-10-30 (próxima prevista: 2026-11-19)
  const baseInstances = [
    { date: '2026-09-20T12:00:00.000Z', quantity: 1, unitPrice: 20, sizeText: '500g' },
    { date: '2026-10-10T12:00:00.000Z', quantity: 1, unitPrice: 20, sizeText: '500g' },
    { date: '2026-10-30T12:00:00.000Z', quantity: 1, unitPrice: 20, sizeText: '500g' },
  ];

  // 1) still_have ANTES do prazo (days_until_next_purchase > 0): ciclo e data prevista permanecem INALTERADOS
  const stillHaveEarly = analyzeItemRepurchase({
    productTypeKey: 'cafes_e_chas__cafe_em_po',
    displayName: 'Café em Pó',
    categoriaMacro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
    instances: baseInstances,
    preference: {
      feedback_history: [
        // Dois eventos precoces em ciclos distintos (ambos com days_until_next > 0): nenhum alonga ou adia!
        { type: 'ainda_tenho', date: '2026-10-18T12:00:00.000Z' }, // âncora 10/10, faltavam 12d
        { type: 'ainda_tenho', date: '2026-11-16T12:00:00.000Z' }, // âncora 30/10, faltavam 3d (> 0)
      ],
    },
    referenceDate: '2026-11-16T12:00:00.000Z',
    strictRecurringGatekeeper: false,
  });
  assert.equal(stillHaveEarly.estimatedCycleDays, 20);
  assert.equal(stillHaveEarly.predictedNextDate, '2026-11-19');
  assert.equal(stillHaveEarly.daysUntilNext, 3);
  assert.equal(stillHaveEarly.householdConsumptionFactor, 1);
  assert.equal(stillHaveEarly.feedbackCalibratedCycle, false);

  // Mesmo avançando para o dia do vencimento (19/11), confirmação neutra anterior não suprime buy_now
  const stillHaveEarlyAtDue = analyzeItemRepurchase({
    productTypeKey: 'cafes_e_chas__cafe_em_po',
    displayName: 'Café em Pó',
    categoriaMacro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
    instances: baseInstances,
    preference: {
      feedback_history: [{ type: 'ainda_tenho', date: '2026-11-10T12:00:00.000Z' }],
    },
    referenceDate: '2026-11-19T12:00:00.000Z',
    strictRecurringGatekeeper: false,
  });
  assert.equal(stillHaveEarlyAtDue.estimatedCycleDays, 20);
  assert.equal(stillHaveEarlyAtDue.predictedNextDate, '2026-11-19');
  assert.equal(stillHaveEarlyAtDue.urgencyStatus, 'buy_now');

  // 2) still_have NO VENCIMENTO / PASSADO (`days_until_next_purchase <= 0`): reduz taxa (-10% por rodada) e empurra data prevista
  const stillHaveDueRepeated = analyzeItemRepurchase({
    productTypeKey: 'cafes_e_chas__cafe_em_po',
    displayName: 'Café em Pó',
    categoriaMacro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
    instances: baseInstances,
    preference: {
      feedback_history: [
        { type: 'ainda_tenho', date: '2026-10-30T09:00:00.000Z' }, // âncora 10/10, no vencimento (`daysUntilNext = 0 <= 0`, antes da NF de 30/10 12h)
        { type: 'ainda_tenho', date: '2026-11-20T12:00:00.000Z' }, // âncora 30/10, vencido (`daysUntilNext = -1 <= 0`)
      ],
    },
    referenceDate: '2026-11-20T12:00:00.000Z',
    strictRecurringGatekeeper: false,
  });
  assert.equal(stillHaveDueRepeated.estimatedCycleDays, 25); // 20 / (0.9^2) = 24.69 -> 25d
  assert.equal(stillHaveDueRepeated.feedbackCalibratedCycle, true);
  assert.equal(stillHaveDueRepeated.urgencyStatus, 'not_needed');
  assert.ok(stillHaveDueRepeated.predictedNextDate! > '2026-11-20');

  // 2b) still_have com previsão ainda no FUTURO (`daysUntilNext = +1 > 0`): confirmação 100% neutra (não altera taxa nem data)
  const stillHaveFutureWindow = analyzeItemRepurchase({
    productTypeKey: 'cafes_e_chas__cafe_em_po',
    displayName: 'Café em Pó',
    categoriaMacro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
    instances: baseInstances,
    preference: {
      feedback_history: [
        { type: 'ainda_tenho', date: '2026-10-28T12:00:00.000Z' }, // âncora 10/10, faltavam 2d (> 0)
        { type: 'ainda_tenho', date: '2026-11-18T12:00:00.000Z' }, // âncora 30/10, faltava 1d (> 0)
      ],
    },
    referenceDate: '2026-11-18T12:00:00.000Z',
    strictRecurringGatekeeper: false,
  });
  assert.equal(stillHaveFutureWindow.estimatedCycleDays, 20);
  assert.equal(stillHaveFutureWindow.feedbackCalibratedCycle, false);
  assert.equal(stillHaveFutureWindow.householdConsumptionFactor, 1);
  assert.notEqual(stillHaveFutureWindow.cycleCalculationMode, 'feedback_adjusted');
  assert.equal(stillHaveFutureWindow.predictedNextDate, '2026-11-19');

  // 3) ran_out_early ANTES do prazo (days_until_next_purchase > 0): aumenta taxa (+15%) e eleva para buy_now
  const ranOutEarlyBeforeDue = analyzeItemRepurchase({
    productTypeKey: 'cafes_e_chas__cafe_em_po',
    displayName: 'Café em Pó',
    categoriaMacro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
    instances: baseInstances,
    preference: {
      feedback_history: [{ type: 'acabou_antes', date: '2026-11-09T12:00:00.000Z' }], // 10d decorridos, faltavam 10d (> 0)
    },
    referenceDate: '2026-11-10T12:00:00.000Z',
    strictRecurringGatekeeper: false,
  });
  assert.equal(ranOutEarlyBeforeDue.urgencyStatus, 'buy_now');
  assert.equal(ranOutEarlyBeforeDue.estimatedCycleDays, 17); // 20 / 1.15 = 17.39 -> 17d
  assert.equal(ranOutEarlyBeforeDue.feedbackCalibratedCycle, true);

  // 4) ran_out_early APÓS VENCIMENTO (days_until_next_purchase <= 0): mantém buy_now SEM distorcer taxa
  const ranOutAfterDue = analyzeItemRepurchase({
    productTypeKey: 'cafes_e_chas__cafe_em_po',
    displayName: 'Café em Pó',
    categoriaMacro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    ondeGuardamosEfetivo: 'Despensa/Armário',
    taxonomyBasalCycleDays: 20,
    instances: baseInstances,
    preference: {
      feedback_history: [{ type: 'acabou_antes', date: '2026-11-21T12:00:00.000Z' }], // 22d decorridos, vencido (-2d <= 0)
    },
    referenceDate: '2026-11-22T12:00:00.000Z',
    strictRecurringGatekeeper: false,
  });
  assert.equal(ranOutAfterDue.urgencyStatus, 'buy_now');
  assert.equal(ranOutAfterDue.estimatedCycleDays, 20);
  assert.equal(ranOutAfterDue.householdConsumptionFactor, 1);
  assert.equal(ranOutAfterDue.feedbackCalibratedCycle, false);
  assert.equal(ranOutAfterDue.predictedNextDate, '2026-11-19');

  // 5) Mesmo comportamento no helper basal_v6 (`applyFeedbackAndDecayToCycleAnchor`)
  const basalStillHaveEarly = applyFeedbackAndDecayToCycleAnchor({
    baseCycleDays: 20,
    anchorDateIso: '2026-10-30T12:00:00.000Z',
    referenceDateIso: '2026-11-10T12:00:00.000Z',
    preference: {
      feedback_history: [{ type: 'ainda_tenho', date: '2026-11-08T12:00:00.000Z' }], // faltavam 11d (> 2)
    },
    isBasalWithoutRealPurchase: true,
  });
  assert.equal(basalStillHaveEarly.effectiveCycleDays, 20);
  assert.equal(basalStillHaveEarly.predictedNextDateIso?.slice(0, 10), '2026-11-19');
  assert.equal(basalStillHaveEarly.householdConsumptionFactor, 1);
  assert.equal(basalStillHaveEarly.feedbackCalibratedCycle, false);

  const basalRanOutAfterDue = applyFeedbackAndDecayToCycleAnchor({
    baseCycleDays: 20,
    anchorDateIso: '2026-10-30T12:00:00.000Z',
    referenceDateIso: '2026-11-22T12:00:00.000Z',
    preference: {
      feedback_history: [{ type: 'acabou_antes', date: '2026-11-21T12:00:00.000Z' }], // vencido (-2d <= 0)
    },
    isBasalWithoutRealPurchase: true,
  });
  assert.equal(basalRanOutAfterDue.urgencyStatus, 'buy_now');
  assert.equal(basalRanOutAfterDue.effectiveCycleDays, 20);
  assert.equal(basalRanOutAfterDue.feedbackCalibratedCycle, false);
});

test('V2.10 — executeRecalculateUser aplica travas de still_have e ran_out_early vindos de users/{uid}/feedback em metricas_previsoes', async () => {
  const uid = 'uid_fb_guards';
  const store = new InMemoryRecalculateUserStore({
    productTaxonomy: [
      {
        id: 'mercearia__item_still_early',
        product_type_key: 'mercearia__item_still_early',
        product_type_label: 'Item Still Early',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia',
        default_basal_days: 20,
      },
      {
        id: 'mercearia__item_still_due',
        product_type_key: 'mercearia__item_still_due',
        product_type_label: 'Item Still Due',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia',
        default_basal_days: 20,
      },
      {
        id: 'mercearia__item_ran_early',
        product_type_key: 'mercearia__item_ran_early',
        product_type_label: 'Item Ran Early',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia',
        default_basal_days: 20,
      },
      {
        id: 'mercearia__item_ran_overdue',
        product_type_key: 'mercearia__item_ran_overdue',
        product_type_label: 'Item Ran Overdue',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia',
        default_basal_days: 20,
      },
    ],
    globalCatalog: [
      {
        id: '7891000100103',
        ean: '7891000100103',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia',
        produto_generico: 'Item Still Early',
        product_type_key: 'mercearia__item_still_early',
        product_type_label: 'Item Still Early',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
      {
        id: '7891000200209',
        ean: '7891000200209',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia',
        produto_generico: 'Item Still Due',
        product_type_key: 'mercearia__item_still_due',
        product_type_label: 'Item Still Due',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
      {
        id: '7891000300305',
        ean: '7891000300305',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia',
        produto_generico: 'Item Ran Early',
        product_type_key: 'mercearia__item_ran_early',
        product_type_label: 'Item Ran Early',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
      {
        id: '7891000400401',
        ean: '7891000400401',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Mercearia',
        produto_generico: 'Item Ran Overdue',
        product_type_key: 'mercearia__item_ran_overdue',
        product_type_label: 'Item Ran Overdue',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
    ],
    purchasesByUser: {
      [uid]: [
        // Ciclo real exato de 20d: 2026-09-20 -> 2026-10-10 -> 2026-10-30 (próxima prevista: 2026-11-19)
        {
          id: 'nf_g1',
          data_emissao: '2026-09-20T12:00:00.000Z',
          itens: [
            { descricaoOriginal: 'ITEM STILL EARLY 1UN', ean: '7891000100103', quantidade: 1, valorUnitario: 10 },
            { descricaoOriginal: 'ITEM STILL DUE 1UN', ean: '7891000200209', quantidade: 1, valorUnitario: 10 },
            { descricaoOriginal: 'ITEM RAN EARLY 1UN', ean: '7891000300305', quantidade: 1, valorUnitario: 10 },
            { descricaoOriginal: 'ITEM RAN OVERDUE 1UN', ean: '7891000400401', quantidade: 1, valorUnitario: 10 },
          ],
        },
        {
          id: 'nf_g2',
          data_emissao: '2026-10-10T12:00:00.000Z',
          itens: [
            { descricaoOriginal: 'ITEM STILL EARLY 1UN', ean: '7891000100103', quantidade: 1, valorUnitario: 10 },
            { descricaoOriginal: 'ITEM STILL DUE 1UN', ean: '7891000200209', quantidade: 1, valorUnitario: 10 },
            { descricaoOriginal: 'ITEM RAN EARLY 1UN', ean: '7891000300305', quantidade: 1, valorUnitario: 10 },
            { descricaoOriginal: 'ITEM RAN OVERDUE 1UN', ean: '7891000400401', quantidade: 1, valorUnitario: 10 },
          ],
        },
        {
          id: 'nf_g3',
          data_emissao: '2026-10-30T12:00:00.000Z',
          itens: [
            { descricaoOriginal: 'ITEM STILL EARLY 1UN', ean: '7891000100103', quantidade: 1, valorUnitario: 10 },
            { descricaoOriginal: 'ITEM STILL DUE 1UN', ean: '7891000200209', quantidade: 1, valorUnitario: 10 },
            { descricaoOriginal: 'ITEM RAN EARLY 1UN', ean: '7891000300305', quantidade: 1, valorUnitario: 10 },
            { descricaoOriginal: 'ITEM RAN OVERDUE 1UN', ean: '7891000400401', quantidade: 1, valorUnitario: 10 },
          ],
        },
      ],
    },
    feedbackEventsByUser: {
      [uid]: [
        // 1) still_have antes do prazo (2026-11-10 -> faltavam 9d > 2)
        {
          id: 'fb_still_early',
          product_type_key: 'mercearia__item_still_early',
          acao: 'still_have',
          timestamp: '2026-11-10T12:00:00.000Z',
        },
        // 2) still_have em 2 ciclos no vencimento/passado (2026-10-30 09h -> daysUntilNext = 0; 2026-11-20 -> vencido -1d)
        {
          id: 'fb_still_due_1',
          product_type_key: 'mercearia__item_still_due',
          acao: 'still_have',
          timestamp: '2026-10-30T09:00:00.000Z',
        },
        {
          id: 'fb_still_due_2',
          product_type_key: 'mercearia__item_still_due',
          acao: 'still_have',
          timestamp: '2026-11-20T12:00:00.000Z',
        },
        // 3) ran_out_early antes do prazo (2026-11-09 -> 10d decorridos, faltavam 10d > 0)
        {
          id: 'fb_ran_early',
          product_type_key: 'mercearia__item_ran_early',
          acao: 'ran_out_early',
          timestamp: '2026-11-09T12:00:00.000Z',
        },
        // 4) ran_out_early após vencimento (2026-11-21 -> vencido -2d <= 0)
        {
          id: 'fb_ran_overdue',
          product_type_key: 'mercearia__item_ran_overdue',
          acao: 'ran_out_early',
          timestamp: '2026-11-21T09:00:00.000Z',
        },
      ],
    },
  });

  // Referência 2026-11-11 para validar still_have antes do prazo e ran_out_early antes do prazo
  await executeRecalculateUser(
    { uid, reference_date: '2026-11-11T12:00:00.000Z' },
    store,
  );
  const m11 = store.metricsByUser.get(uid)!;

  const stillEarlyMetric = m11.get('mercearia__item_still_early')!;
  assert.equal(stillEarlyMetric.estimated_cycle_days, 20);
  assert.equal(String(stillEarlyMetric.next_purchase_date).slice(0, 10), '2026-11-19');
  assert.equal(stillEarlyMetric.feedback_calibrated_cycle, false);
  assert.equal(stillEarlyMetric.household_consumption_factor, 1);

  const ranEarlyMetric = m11.get('mercearia__item_ran_early')!;
  assert.equal(ranEarlyMetric.urgency_status, 'buy_now');
  assert.equal(ranEarlyMetric.estimated_cycle_days, 17);
  assert.equal(ranEarlyMetric.feedback_calibrated_cycle, true);

  // Referência 2026-11-21T12:00Z para validar still_have no prazo/vencido (adiado para 27/11 -> not_needed) e ran_out_early após vencimento
  await executeRecalculateUser(
    { uid, reference_date: '2026-11-21T12:00:00.000Z' },
    store,
  );
  const m21 = store.metricsByUser.get(uid)!;

  const stillDueMetric = m21.get('mercearia__item_still_due')!;
  assert.equal(stillDueMetric.estimated_cycle_days, 25); // 20 / (0.9^2) = 25d
  assert.equal(stillDueMetric.feedback_calibrated_cycle, true);
  assert.equal(stillDueMetric.urgency_status, 'not_needed');
  assert.equal(String(stillDueMetric.next_purchase_date).slice(0, 10), '2026-11-28'); // max(H=7, round(25*0.3)=8) = +8d a partir de 20/11

  const ranOverdueMetric = m21.get('mercearia__item_ran_overdue')!;
  assert.equal(ranOverdueMetric.urgency_status, 'buy_now');
  assert.equal(ranOverdueMetric.estimated_cycle_days, 20);
  assert.equal(ranOverdueMetric.feedback_calibrated_cycle, false);
  assert.equal(ranOverdueMetric.household_consumption_factor, 1);
  assert.equal(String(ranOverdueMetric.next_purchase_date).slice(0, 10), '2026-11-19');
});

