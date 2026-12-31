import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assignBasalDayZeroPhases,
  computeHouseholdBasalCycleMultiplier,
  formatStrictMedicalRestrictionLabel,
  hasUserManualFeedbackSignal,
  parseHouseholdBasalProfile,
  planBasalV6MetricsForUser,
} from './householdBasalProfileService.ts';
import { analyzeItemRepurchase } from '../engines/repurchase.ts';
import { extractBasalV6SummaryFromRow } from '../components/console/HouseholdBasalProfileSummary.tsx';

test('parseHouseholdBasalProfile lê answers.strictMedicalRestrictions no formato real { key, affectedResidents } e preenche Regras Alimentares', () => {
  const parsed = parseHouseholdBasalProfile({
    onboardingVersion: 'v6',
    answers: {
      adultMen: 1,
      adultWomen: 1,
      children: 1,
      shoppingFrequency: 'Toda semana',
      kitchenUsage: 'Cozinho quase todo dia',
      medicalRestrictions: [],
      strictMedicalRestrictions: [
        { key: 'strict_lactose_allergy', affectedResidents: 1 },
      ],
    },
  });

  assert.ok(parsed);
  assert.deepEqual(parsed.summary.medical_restrictions, [
    { code: 'strict_lactose_allergy', affectedCount: 1 },
  ]);
  assert.deepEqual(parsed.summary.dietary_rules, [
    formatStrictMedicalRestrictionLabel('strict_lactose_allergy'),
  ]);
});

test('parseHouseholdBasalProfile também aceita { code, affectedCount } e strings em answers.strictMedicalRestrictions sem duplicar dietaryRules existentes', () => {
  const parsed = parseHouseholdBasalProfile({
    onboardingVersion: 'v6',
    answers: {
      adultMen: 1,
      adultWomen: 1,
      dietaryRules: ['Sem lactose'],
      strictMedicalRestrictions: [
        { key: 'strict_lactose_allergy', affectedResidents: 1 },
        { code: 'strict_celiac_gluten', affectedCount: 2 },
        'strict_diabetic',
      ],
    },
  });

  assert.ok(parsed);
  assert.deepEqual(parsed.summary.medical_restrictions, [
    { code: 'strict_diabetic', affectedCount: 2 },
    { code: 'strict_celiac_gluten', affectedCount: 2 },
    { code: 'strict_lactose_allergy', affectedCount: 1 },
  ]);
  // "Sem lactose" já cobre lactose -> não duplica; acrescenta Celíaco e Diabético legíveis
  assert.deepEqual(parsed.summary.dietary_rules, [
    'Sem lactose',
    'Diabético (Sem açúcar)',
    'Celíaco / Sem glúten',
  ]);
});

test('extractBasalV6SummaryFromRow exibe answers.strictMedicalRestrictions ({ key, affectedResidents }) em Regras Alimentares quando medicalRestrictions e dietary_rules estão vazios', () => {
  // 1) Fallback direto do documento bruto household_profile
  const fromRaw = extractBasalV6SummaryFromRow({
    onboardingVersion: 'v6',
    answers: {
      adultMen: 1,
      adultWomen: 1,
      medicalRestrictions: [],
      strictMedicalRestrictions: [
        { key: 'strict_lactose_allergy', affectedResidents: 1 },
      ],
    },
  });
  assert.ok(fromRaw);
  assert.deepEqual(fromRaw.dietary_rules, ['Alergia / Intolerância à lactose']);

  // 2) Precomputed com dietary_rules vazio mas medical_restrictions ou raw answers.strictMedicalRestrictions preenchido
  const fromPrecomputed = extractBasalV6SummaryFromRow({
    household_profile_v6_summary: {
      onboarding_version: 'v6',
      is_basal_v6: true,
      composition: { adultsTotal: 2, adultMen: 1, adultWomen: 1, children: 0, babies: 0, dogs: 0, cats: 0 },
      dietary_rules: [],
      medical_restrictions: [{ code: 'strict_lactose_allergy', affectedCount: 1 }],
      basal_cart_count: 10,
      elastic_quotas: {},
      zero_blocked_dimensions: [],
    },
  });
  assert.ok(fromPrecomputed);
  assert.deepEqual(fromPrecomputed.dietary_rules, ['Alergia / Intolerância à lactose']);
});

test('Dia Zero (0 compras) usa regra determinística de meio estoque (50%) por faixas semanais sem puxar ciclo longo para buy_now/soon', () => {
  const byKey = assignBasalDayZeroPhases({
    uid: 'u_day_zero',
    houseTripHorizonDays: 7,
    items: [
      { docId: 'hortifruti__alface', product_type_key: 'hortifruti__alface', baseCycleDays: 6 },
      { docId: 'padaria__pao', product_type_key: 'padaria__pao', baseCycleDays: 7 },
      { docId: 'laticinios__leite', product_type_key: 'laticinios__leite', baseCycleDays: 10 },
      { docId: 'ovos__ovo_branco', product_type_key: 'ovos__ovo_branco', baseCycleDays: 14 },
      { docId: 'higiene__creme_dental', product_type_key: 'higiene__creme_dental', baseCycleDays: 60 },
      { docId: 'oleos__azeite', product_type_key: 'oleos__azeite', baseCycleDays: 180 },
    ],
  });

  // <= 7d -> buy_now com days_until_next = round(ciclo * 0.5)
  assert.equal(byKey.get('hortifruti__alface')?.bucket, 'buy_now');
  assert.equal(byKey.get('hortifruti__alface')?.targetDaysUntilNext, 3);
  assert.equal(byKey.get('padaria__pao')?.bucket, 'buy_now');
  assert.equal(byKey.get('padaria__pao')?.targetDaysUntilNext, 4);

  // 8..14d -> buy_soon com days_until_next = round(ciclo * 0.5)
  assert.equal(byKey.get('laticinios__leite')?.bucket, 'buy_soon');
  assert.equal(byKey.get('laticinios__leite')?.targetDaysUntilNext, 5);
  assert.equal(byKey.get('ovos__ovo_branco')?.bucket, 'buy_soon');
  assert.equal(byKey.get('ovos__ovo_branco')?.targetDaysUntilNext, 7);

  // > 14d -> not_needed com days_until_next = round(ciclo * 0.5) (jamais puxa Azeite 180d ou Creme Dental 60d para o topo!)
  assert.equal(byKey.get('higiene__creme_dental')?.bucket, 'not_needed');
  assert.equal(byKey.get('higiene__creme_dental')?.targetDaysUntilNext, 30);
  assert.equal(byKey.get('oleos__azeite')?.bucket, 'not_needed');
  assert.equal(byKey.get('oleos__azeite')?.targetDaysUntilNext, 90);
});

test('Basal Opção 2 usa default_basal_days ajustado apenas pelo número de moradores (ignora dose, rulerRating e per_capita) e quero_comprar não desarma Dia Zero', () => {
  const coupleProfile = parseHouseholdBasalProfile({
    onboardingVersion: 'v6',
    completedAt: '2026-12-01T12:00:00.000Z',
    answers: { adultMen: 1, adultWomen: 1, shoppingFrequency: 'Toda semana' },
    basalCartItems: [
      {
        product_type_key: 'oleos__azeite',
        produto_generico: 'Azeite',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Óleos',
        onde_guardamos_efetivo: 'Despensa',
        rulerRating: 3,
        dose: 4,
      },
      {
        product_type_key: 'hortifruti__alface',
        produto_generico: 'Alface',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Verduras',
        onde_guardamos_efetivo: 'Geladeira',
        rulerRating: 1,
        dose: 3,
      },
    ],
  })!;

  const familyProfile = parseHouseholdBasalProfile({
    onboardingVersion: 'v6',
    completedAt: '2026-12-01T12:00:00.000Z',
    answers: { adultMen: 2, adultWomen: 2, shoppingFrequency: 'Toda semana' },
    basalCartItems: [],
  })!;

  // Casal (2 adultos) -> 1.0x; 4 adultos -> 2/4 = 0.5 -> clamp 0.55x (ignora ruler_rating)
  assert.equal(computeHouseholdBasalCycleMultiplier(coupleProfile, { ruler_rating: 1 }), 1);
  assert.equal(computeHouseholdBasalCycleMultiplier(coupleProfile, { ruler_rating: 3 }), 1);
  assert.equal(computeHouseholdBasalCycleMultiplier(familyProfile, { ruler_rating: 1 }), 0.55);

  // quero_comprar não conta como sinal manual de feedback que desarma Dia Zero
  assert.equal(
    hasUserManualFeedbackSignal({
      feedback_history: [{ type: 'quero_comprar', date: '2026-12-01T13:00:00.000Z' }],
    }),
    false,
  );
  assert.equal(
    hasUserManualFeedbackSignal({
      feedback_history: [{ type: 'ainda_tenho', date: '2026-12-01T13:00:00.000Z' }],
    }),
    true,
  );

  const nowIso = '2026-12-01T14:00:00.000Z';
  const planned = planBasalV6MetricsForUser({
    uid: 'u_basal_opt2',
    profile: coupleProfile,
    realGroupsByKey: new Map(),
    prefByKey: new Map(),
    referenceMs: Date.parse(nowIso),
    nowIso,
    houseTripHorizonDays: 7,
    taxonomyBasalDaysByKey: new Map([
      ['oleos__azeite', 180],
      ['hortifruti__alface', 7],
    ]),
  });

  const azeite = planned.basalMetrics.find((p) => p.docId === 'oleos__azeite')!;
  assert.equal(azeite.payload.basal_cycle_source, 'product_taxonomy_default_basal_days');
  assert.equal(azeite.payload.estimated_cycle_days, 180);
  assert.equal(azeite.payload.days_until_next_purchase, 90);
  assert.equal(azeite.payload.urgency_status, 'not_needed');

  const alface = planned.basalMetrics.find((p) => p.docId === 'hortifruti__alface')!;
  assert.equal(alface.payload.basal_cycle_source, 'product_taxonomy_default_basal_days');
  assert.equal(alface.payload.estimated_cycle_days, 7);
  assert.equal(alface.payload.days_until_next_purchase, 4);
  assert.equal(alface.payload.urgency_status, 'buy_now');
});

test('1 única NF antiga (> 2.5x ciclo basal ou memória passiva) decai para inactive sem emitir atraso negativo extremo (-217d/-1217d)', () => {
  // 1 NF há 60d com basal 20d (60 > 20 * 2.5 = 50d) -> decai para inactive + decayedFromBuyNow
  const decayedSingle = analyzeItemRepurchase({
    productTypeKey: 'despensa__molho_de_tomate',
    displayName: 'Molho de Tomate',
    categoriaMacro: 'Despensa e mercearia',
    taxonomyBasalCycleDays: 20,
    referenceDate: '2026-12-31',
    instances: [{ date: '2026-11-01', quantity: 1, unitPrice: 4.5 }],
  });
  assert.equal(decayedSingle.urgencyStatus, 'inactive');
  assert.equal(decayedSingle.daysUntilNext, null);
  assert.equal(decayedSingle.decayedFromBuyNow, true);

  // 1 NF muito antiga (2023) -> inactive com daysUntilNext: null (nunca -1217d)
  const ancientSingle = analyzeItemRepurchase({
    productTypeKey: 'despensa__molho_de_tomate',
    displayName: 'Molho de Tomate',
    categoriaMacro: 'Despensa e mercearia',
    taxonomyBasalCycleDays: 20,
    referenceDate: '2026-12-31',
    instances: [{ date: '2023-08-01', quantity: 1, unitPrice: 4.5 }],
  });
  assert.equal(ancientSingle.urgencyStatus, 'inactive');
  assert.equal(ancientSingle.daysUntilNext, null);
});

