import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatStrictMedicalRestrictionLabel,
  parseHouseholdBasalProfile,
} from './householdBasalProfileService.ts';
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
