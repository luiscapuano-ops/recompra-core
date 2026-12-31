import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  CANONICAL_POF_CHILDREN_TAXONOMY_NODES,
  inferDefaultBasalDaysForNode,
  isContaminatedCatalogTaxonomy,
  isValidCanonicalProductTypeKey,
} from '../engines/canonicalTaxonomy.ts';
import {
  buildCurationSystemInstruction,
  validateGeminiSuggestionStrict,
  type ActiveTaxonomyWhitelistNode,
} from '../engines/curationAiSuggester.ts';
import { classifyItemWithMotor2ACascade } from '../engines/motor2aCascade.ts';
import {
  buildSubcategoriesByMacroMap,
  hasExplicitProteinBeverageEvidence,
  isExactOfficialCategoriaMacro,
  isIsotonicTaxonomyKey,
  normalizeCanonicalAiClassificationOutput,
  OFFICIAL_STORAGE_LOCATIONS,
  resolveProductTaxonomy,
} from '../engines/taxonomy.ts';
import {
  buildPofCalibratedBasalCartItems,
  classifyHouseholdCompositionArchetype,
  parseHouseholdBasalProfile,
  planBasalV6MetricsForUser,
  POF_CHILDREN_SNACK_BREAKFAST_KEYS,
  POF_COUPLE_CULINARY_PRODUCE_KEYS,
  POF_NON_FOOD_TOP7_CORE_KEYS,
  POF_SOLO_HEAVY_CLEANING_KEYS,
  POF_SOLO_PRACTICAL_KEYS,
} from './householdBasalProfileService.ts';
import {
  classifyItemToOfficialTaxonomy,
  createOfficialTaxonomyClassificationContext,
} from './orphanCatalogAbsorptionService.ts';
import {
  InMemoryProteinIsotonicSanitizationStore,
  sanitizeProteinDrinksMisclassifiedAsIsotonic,
} from './proteinIsotonicSanitizationService.ts';
import {
  InMemoryCatalogPropagationStore,
} from './catalogPropagationService.ts';
import {
  seedPofChildrenTaxonomyNodes,
  type ProductTaxonomyNodeDoc,
  type ProductTaxonomyStore,
} from './taxonomyCommercialEnricher.ts';
import {
  DEFAULT_CORE_CURATION_SYSTEM_INSTRUCTION,
  DEFAULT_CORE_TAXONOMY_COMMERCIAL_SYSTEM_INSTRUCTION,
} from './promptRegistryService.ts';
import {
  InMemoryLifecycleEmailStore,
  sendLifecycleTestEmail,
} from './lifecycleEmailService.ts';
import {
  createAdminTierAndLifecycleRouter,
} from '../functions/userTierAndLifecycleRoutes.ts';
import { InMemoryUserTierStore } from './userTierService.ts';

class InMemorySimpleTaxonomyStore implements ProductTaxonomyStore {
  readonly nodes = new Map<string, Record<string, unknown>>();

  async listTaxonomyNodes(): Promise<ProductTaxonomyNodeDoc[]> {
    return Array.from(this.nodes.entries()).map(([id, data]) => ({
      id,
      ...(structuredClone(data) as Omit<ProductTaxonomyNodeDoc, 'id'>),
    }));
  }

  async getTaxonomyNode(id: string): Promise<ProductTaxonomyNodeDoc | null> {
    const found = this.nodes.get(id);
    if (!found) return null;
    return {
      id,
      ...(structuredClone(found) as Omit<ProductTaxonomyNodeDoc, 'id'>),
    };
  }

  async saveTaxonomyNode(id: string, data: Record<string, unknown>): Promise<void> {
    this.nodes.set(id, { ...(this.nodes.get(id) ?? {}), ...structuredClone(data), id });
  }

  async listCatalogSummary(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return [];
  }
}

function decodeBase64UrlMime(rawBase64Url: string): string {
  const padded = rawBase64Url.replace(/-/g, '+').replace(/_/g, '/');
  const rawMime = Buffer.from(padded, 'base64').toString('utf8');
  const parts = rawMime.split(/\r?\n\r?\n/);
  const decodedChunks = [rawMime];
  for (const part of parts) {
    const compact = part.replace(/\s+/g, '');
    if (compact.length >= 24 && /^[A-Za-z0-9+/=]+$/.test(compact)) {
      try {
        decodedChunks.push(Buffer.from(compact, 'base64').toString('utf8'));
      } catch {
        // ignore non-base64 segments
      }
    }
  }
  return decodedChunks.join('\n');
}

async function withServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// ============================================================================
// 1. Calibração Empírica POF IBGE do Basal V6 + 2 Nós Infantis na Taxonomia
// ============================================================================

test('POF IBGE: 2 novos nós infantis (paes__bisnaguinha e laticinios__leite_fermentado) são canônicos, válidos e idempotentes no seed', async () => {
  assert.equal(CANONICAL_POF_CHILDREN_TAXONOMY_NODES.length, 2);
  const validLocations = new Set<string>(OFFICIAL_STORAGE_LOCATIONS);

  for (const node of CANONICAL_POF_CHILDREN_TAXONOMY_NODES) {
    assert.ok(isValidCanonicalProductTypeKey(node.product_type_key));
    assert.ok(isExactOfficialCategoriaMacro(node.categoria_macro));
    assert.ok(validLocations.has(node.onde_guardamos_efetivo));
    assert.equal(inferDefaultBasalDaysForNode(node), 7);
    assert.equal(
      isContaminatedCatalogTaxonomy({
        categoria_macro: node.categoria_macro,
        subcategoria: node.subcategoria,
        produto_generico: node.produto_generico,
        product_type_key: node.product_type_key,
        onde_guardamos_efetivo: node.onde_guardamos_efetivo,
      }).contaminated,
      false,
    );
  }

  const taxStore = new InMemorySimpleTaxonomyStore();
  const firstRun = await seedPofChildrenTaxonomyNodes({ taxonomyStore: taxStore });
  assert.deepEqual(firstRun.inserted_keys.sort(), [
    'laticinios__leite_fermentado',
    'paes__bisnaguinha',
  ]);
  assert.deepEqual(firstRun.already_present_keys, []);

  // Idempotência na segunda execução
  const secondRun = await seedPofChildrenTaxonomyNodes({ taxonomyStore: taxStore });
  assert.deepEqual(secondRun.inserted_keys, []);
  assert.deepEqual(secondRun.already_present_keys.sort(), [
    'laticinios__leite_fermentado',
    'paes__bisnaguinha',
  ]);
});

test('POF IBGE Basal V6: diferencia mix, volume de leite integral (1,5x) e ciclos de limpeza pesada entre Mora Sozinho, Casal sem Filhos e Família com Crianças', () => {
  const nowIso = '2026-12-01T12:00:00.000Z';
  const referenceMs = Date.parse(nowIso);

  const soloProfile = parseHouseholdBasalProfile({
    onboardingVersion: 'v6',
    completedAt: nowIso,
    answers: {
      adultMen: 1,
      adultWomen: 0,
      children: 0,
      babies: 0,
      shoppingFrequency: 'A cada 15 dias',
      breakfast: 2,
      juice: 2,
    },
  })!;

  const coupleProfile = parseHouseholdBasalProfile({
    onboardingVersion: 'v6',
    completedAt: nowIso,
    answers: {
      adultMen: 1,
      adultWomen: 1,
      children: 0,
      babies: 0,
      shoppingFrequency: 'Toda semana',
      breakfast: 2,
      juice: 2,
    },
  })!;

  const familyProfile = parseHouseholdBasalProfile({
    onboardingVersion: 'v6',
    completedAt: nowIso,
    answers: {
      adultMen: 1,
      adultWomen: 1,
      children: 2,
      babies: 0,
      shoppingFrequency: 'Toda semana',
      breakfast: 3,
      juice: 3,
      sweets: 2,
    },
  })!;

  assert.equal(classifyHouseholdCompositionArchetype(soloProfile.summary.composition), 'solo');
  assert.equal(
    classifyHouseholdCompositionArchetype(coupleProfile.summary.composition),
    'couple_no_children',
  );
  assert.equal(
    classifyHouseholdCompositionArchetype(familyProfile.summary.composition),
    'family_with_children',
  );

  const soloPlan = planBasalV6MetricsForUser({
    uid: 'u_solo',
    profile: soloProfile,
    realGroupsByKey: new Map(),
    prefByKey: new Map(),
    referenceMs,
    nowIso,
  });
  const couplePlan = planBasalV6MetricsForUser({
    uid: 'u_couple',
    profile: coupleProfile,
    realGroupsByKey: new Map(),
    prefByKey: new Map(),
    referenceMs,
    nowIso,
  });
  const familyPlan = planBasalV6MetricsForUser({
    uid: 'u_family',
    profile: familyProfile,
    realGroupsByKey: new Map(),
    prefByKey: new Map(),
    referenceMs,
    nowIso,
  });

  const soloMap = new Map(soloPlan.basalMetrics.map((m) => [m.product_type_key, m.payload]));
  const coupleMap = new Map(couplePlan.basalMetrics.map((m) => [m.product_type_key, m.payload]));
  const familyMap = new Map(familyPlan.basalMetrics.map((m) => [m.product_type_key, m.payload]));

  // 1) Família com Crianças ativa bloco Lanche & Café Infantil (inclui chaves específicas recém-semeadas)
  for (const childKey of [
    'biscoitos_e_snacks__biscoito_doce',
    'biscoitos_e_snacks__cookie',
    'sucos__suco_pronto',
    'sucos__suco_integral',
    'iogurtes__iogurte',
    'queijos__queijo_mussarela',
    'frios_embutidos_e_pates__presunto',
    'frios_embutidos_e_pates__peito_de_peru',
    'laticinios_uht__leite_condensado',
    'paes__bisnaguinha',
    'laticinios__leite_fermentado',
  ]) {
    assert.ok(POF_CHILDREN_SNACK_BREAKFAST_KEYS.has(childKey));
    const entry = familyMap.get(childKey);
    assert.ok(entry, `Família com crianças deve ativar ${childKey}`);
    assert.equal(entry.basal_priority_tier, 'profile_priority');
    assert.equal(entry.basal_pof_block, 'lanche_cafe_infantil');
    // Não deve poluir o basal inicial de Mora Sozinho (exceto iogurte que também é praticidade solo)
    if (childKey !== 'iogurtes__iogurte') {
      assert.equal(soloMap.has(childKey), false, `Solo não deve ativar bloco infantil (${childKey})`);
    }
  }

  // Multiplicador ~1,5x no leite integral frente a casal sem filhos
  const familyMilk = familyMap.get('leites__leite_integral')!;
  const coupleMilk = coupleMap.get('leites__leite_integral')!;
  assert.equal(familyMilk.basal_volume_multiplier, 1.5);
  assert.equal(
    Number(familyMilk.basal_dose),
    Number((Number(coupleMilk.basal_dose) * 1.5).toFixed(2)),
  );

  // 2) Mora Sozinho prioriza praticidade & café rápido e alonga ciclos de limpeza pesada
  for (const soloKey of [
    'aguas__agua_de_coco',
    'leites__leite_desnatado',
    'ovos__ovo_branco',
    'iogurtes__iogurte',
  ]) {
    assert.ok(POF_SOLO_PRACTICAL_KEYS.has(soloKey));
    const entry = soloMap.get(soloKey);
    assert.ok(entry, `Mora Sozinho deve ativar ${soloKey}`);
    assert.equal(entry.basal_priority_tier, 'profile_priority');
  }
  for (const heavyCleanKey of POF_SOLO_HEAVY_CLEANING_KEYS) {
    const soloClean = soloMap.get(heavyCleanKey)!;
    const coupleClean = coupleMap.get(heavyCleanKey)!;
    assert.ok(soloClean && coupleClean, `Limpeza pesada ${heavyCleanKey} presente em ambos`);
    assert.ok(
      Number(soloClean.estimated_cycle_days) > Number(coupleClean.estimated_cycle_days),
      `Mora Sozinho deve alongar ciclo de ${heavyCleanKey} (${soloClean.estimated_cycle_days}d > ${coupleClean.estimated_cycle_days}d)`,
    );
    assert.ok(Number(soloClean.estimated_cycle_days) >= 35);
  }

  // 3) Casal sem Filhos reforça hortifrúti culinário
  for (const produceKey of POF_COUPLE_CULINARY_PRODUCE_KEYS) {
    const entry = coupleMap.get(produceKey);
    assert.ok(entry, `Casal sem filhos deve reforçar ${produceKey}`);
    assert.equal(entry.basal_priority_tier, 'profile_priority');
    assert.equal(entry.basal_pof_block, 'hortifruti_culinario');
  }

  // 4) Top 7 Não-Alimentar priorizado em todos os perfis
  for (const top7Key of POF_NON_FOOD_TOP7_CORE_KEYS) {
    assert.ok(soloMap.get(top7Key)?.basal_is_non_food_top7 === true);
    assert.ok(coupleMap.get(top7Key)?.basal_is_non_food_top7 === true);
    assert.ok(familyMap.get(top7Key)?.basal_is_non_food_top7 === true);
  }

  // 5) Regra de corte: cauda longa sem ativação de perfil sai do Basal inicial
  const profileWithLongTail = parseHouseholdBasalProfile({
    onboardingVersion: 'v6',
    completedAt: nowIso,
    answers: { adultMen: 1, adultWomen: 0, children: 0, babies: 0 },
    basalCartItems: [
      {
        product_type_key: 'papeis_sanitarios__papel_higienico',
        produto_generico: 'Papel Higiênico',
        categoria_macro: 'Higiene e beleza',
        subcategoria: 'Papéis Sanitários',
        onde_guardamos_efetivo: 'Banheiro',
        adjustedCycleDays: 14,
        dose: 1,
      },
      {
        product_type_key: 'temperos__acafrao_importado_cauda_longa',
        produto_generico: 'Açafrão Importado',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Temperos',
        onde_guardamos_efetivo: 'Despensa/Armário',
        adjustedCycleDays: 90,
        dose: 1,
      },
    ],
  })!;

  const cutPlan = planBasalV6MetricsForUser({
    uid: 'u_cut',
    profile: profileWithLongTail,
    realGroupsByKey: new Map(),
    prefByKey: new Map(),
    applyPofCutRule: true,
    referenceMs,
    nowIso,
  });

  assert.equal(cutPlan.cutRuleFilteredCount, 1);
  assert.deepEqual(
    cutPlan.basalMetrics.map((m) => m.product_type_key),
    ['papeis_sanitarios__papel_higienico'],
  );

  // buildPofCalibratedBasalCartItems também exclui cauda longa automaticamente
  const directCart = buildPofCalibratedBasalCartItems(soloProfile);
  assert.ok(directCart.some((i) => i.product_type_key === 'aguas__agua_de_coco'));
  assert.equal(
    directCart.some((i) => i.product_type_key === 'temperos__acafrao_importado_cauda_longa'),
    false,
  );
});

// ============================================================================
// 2. Trava Conceitual: Bebida Proteica vs. Isotônico + Sanitização Idempotente
// ============================================================================

test('Trava conceitual Bebida Proteica vs. Isotônico: cobre prompts, determinístico, gemini_layer1, gemini_orphan_absorption e validador pós-IA sem prejudicar isotônicos puros', async () => {
  // Prompts oficiais carregam a diretriz conceitual sem marcas hardcoded
  const sysPrompt = buildCurationSystemInstruction();
  assert.ok(sysPrompt.includes('bebidas_proteicas__bebida_proteica'));
  assert.ok(sysPrompt.includes('isotonicos__isotonico'));
  assert.ok(DEFAULT_CORE_CURATION_SYSTEM_INSTRUCTION.includes('bebidas_proteicas__bebida_proteica'));
  assert.ok(
    DEFAULT_CORE_TAXONOMY_COMMERCIAL_SYSTEM_INSTRUCTION.includes(
      'bebidas_proteicas__bebida_proteica',
    ),
  );

  // Helpers conceituais
  assert.equal(isIsotonicTaxonomyKey('isotonicos__isotonico'), true);
  assert.equal(isIsotonicTaxonomyKey('bebidas_proteicas__bebida_proteica'), false);
  assert.equal(
    hasExplicitProteinBeverageEvidence(['BEBIDA HIDROPROTEIN LIMAO REFRESCANTE 500ML']),
    true,
  );
  assert.equal(
    hasExplicitProteinBeverageEvidence(['CLEAR PROTEIN TANGERINA 15G PROTEINA 350ML']),
    true,
  );
  assert.equal(
    hasExplicitProteinBeverageEvidence(['BEBIDA HIDRATANTE WHEY FRUTAS CITRICAS 20G PROT 500ML']),
    true,
  );
  assert.equal(
    hasExplicitProteinBeverageEvidence(['BEBIDA ISOTONICA HIDROELETROLITICA LIMAO 500ML']),
    false,
  );
  assert.equal(
    hasExplicitProteinBeverageEvidence(['ISOTONICO TANGERINA ZERO ACUCAR 500ML']),
    false,
  );

  // Determinístico resolveProductTaxonomy
  const detProtein = resolveProductTaxonomy({
    item: {
      descricao_raw: 'BEBIDA HIDROPROTEIN LIMAO REFRESCANTE 500ML',
      unidade_raw: 'UN',
      quantidade: 1,
      valor_total: 12.9,
    },
  });
  assert.equal(detProtein.taxonomy.product_type_key, 'bebidas_proteicas__bebida_proteica');

  const detIsotonic = resolveProductTaxonomy({
    item: {
      descricao_raw: 'BEBIDA ISOTONICA HIDROELETROLITICA LIMAO 500ML',
      unidade_raw: 'UN',
      quantidade: 1,
      valor_total: 6.5,
    },
  });
  assert.equal(detIsotonic.taxonomy.product_type_key, 'isotonicos__isotonico');

  // normalizeCanonicalAiClassificationOutput (pós-IA sem whitelist)
  const normProtein = normalizeCanonicalAiClassificationOutput(
    {
      categoria_macro: 'Bebidas',
      subcategoria: 'Isotônicos',
      produto_generico: 'Isotônico',
      product_type_key: 'isotonicos__isotonico',
      onde_guardamos_efetivo: 'Geladeira',
    },
    { descricaoContext: 'HYDROPROTEIN REFRESCANTE LIMAO 15G PROTEINA 500ML' },
  );
  assert.equal(normProtein?.product_type_key, 'bebidas_proteicas__bebida_proteica');

  const normIsotonic = normalizeCanonicalAiClassificationOutput(
    {
      categoria_macro: 'Bebidas',
      subcategoria: 'Isotônicos',
      produto_generico: 'Isotônico',
      product_type_key: 'isotonicos__isotonico',
      onde_guardamos_efetivo: 'Geladeira',
    },
    { descricaoContext: 'ISOTONICO HIDROELETROLITICO LARANJA 500ML' },
  );
  assert.equal(normIsotonic?.product_type_key, 'isotonicos__isotonico');

  const activeWhitelist: ActiveTaxonomyWhitelistNode[] = [
    {
      product_type_key: 'bebidas_proteicas__bebida_proteica',
      categoria_macro: 'Bebidas',
      subcategoria: 'Bebidas Proteicas',
      produto_generico: 'Bebida Proteica',
      product_type_label: 'Bebida Proteica',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
    },
    {
      product_type_key: 'isotonicos__isotonico',
      categoria_macro: 'Bebidas',
      subcategoria: 'Isotônicos',
      produto_generico: 'Isotônico',
      product_type_label: 'Isotônico',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
    },
  ];

  // validateGeminiSuggestionStrict (com whitelist ativa)
  const strictProtein = validateGeminiSuggestionStrict(
    {
      categoria_macro: 'Bebidas',
      subcategoria: 'Isotônicos',
      produto_generico: 'Isotônico',
      product_type_key: 'isotonicos__isotonico',
      onde_guardamos_efetivo: 'Geladeira',
    },
    {
      id: 'item_hydroprotein',
      descricao: 'BEBIDA HIDROPROTEIN FRUTAS CITRICAS 15G PROT 500ML',
      subcategoriesByMacro: buildSubcategoriesByMacroMap(),
      activeTaxonomyNodes: activeWhitelist,
    },
  );
  assert.equal(strictProtein?.product_type_key, 'bebidas_proteicas__bebida_proteica');

  // gemini_layer1 (classifyItemWithMotor2ACascade) com Gemini simulado tentando classificar como isotônico
  const layer1Result = await classifyItemWithMotor2ACascade(
    {
      id: 'sku_clear_protein',
      descricao: 'DRINK CLEAR PROTEIN LIMAO REFRESCANTE 20G PROTEINA 500ML',
    },
    {
      activeTaxonomyNodes: activeWhitelist,
      aiSuggester: async () => ({
        categoria_macro: 'Bebidas',
        subcategoria: 'Isotônicos',
        produto_generico: 'Isotônico',
        product_type_key: 'isotonicos__isotonico',
        product_type_label: 'Isotônico',
        onde_guardamos_efetivo: 'Geladeira',
        model: 'gemini-3.5-flash-lite',
        source: 'gemini',
      }),
    },
  );
  assert.equal(layer1Result.resolved, true);
  assert.equal(layer1Result.taxonomy_source, 'gemini_layer1');
  assert.equal(layer1Result.product_type_key, 'bebidas_proteicas__bebida_proteica');

  // gemini_layer1 mantém isotônico puro em isotonicos__isotonico
  const layer1Isotonic = await classifyItemWithMotor2ACascade(
    {
      id: 'sku_pure_isotonic',
      descricao: 'BEBIDA ISOTONICA REPOSITOR ELETROLITICO TANGERINA 500ML',
    },
    {
      activeTaxonomyNodes: activeWhitelist,
      aiSuggester: async () => ({
        categoria_macro: 'Bebidas',
        subcategoria: 'Isotônicos',
        produto_generico: 'Isotônico',
        product_type_key: 'isotonicos__isotonico',
        product_type_label: 'Isotônico',
        onde_guardamos_efetivo: 'Geladeira',
        model: 'gemini-3.5-flash-lite',
        source: 'gemini',
      }),
    },
  );
  assert.equal(layer1Isotonic.product_type_key, 'isotonicos__isotonico');

  // gemini_orphan_absorption (classifyItemToOfficialTaxonomy) também aplica a trava
  const orphanCtx = createOfficialTaxonomyClassificationContext(
    activeWhitelist.map((n) => ({
      product_type_key: n.product_type_key,
      categoria_macro: n.categoria_macro,
      subcategoria: n.subcategoria,
      produto_generico: n.produto_generico,
      product_type_label: n.product_type_label ?? n.produto_generico,
      onde_guardamos_efetivo: n.onde_guardamos_efetivo,
    })),
    {
      useAiClassification: true,
      aiClassifier: async () => ({
        categoria_macro: 'Bebidas',
        subcategoria: 'Isotônicos',
        produto_generico: 'Isotônico',
        product_type_key: 'isotonicos__isotonico',
        product_type_label: 'Isotônico',
        onde_guardamos_efetivo: 'Geladeira',
        model: 'gemini-3.5-flash-lite',
        source: 'gemini',
      }),
    },
  );

  const orphanProtein = await classifyItemToOfficialTaxonomy(
    {
      compactKey: 'bebidahidroproteinlimao500ml',
      descricaoOriginal: 'BEBIDA HIDROPROTEIN LIMAO 15G PROTEINA 500ML',
      gtin: null,
      marca: null,
      tamanhoHint: '500ML',
      existingProductTypeKey: null,
    },
    orphanCtx,
  );
  assert.equal(orphanProtein.product_type_key, 'bebidas_proteicas__bebida_proteica');
});

test('Sanitização idempotente de bebidas proteicas classificadas como isotônico respeita manual_override: true, preserva gpc e propaga + recalcula usuários afetados', async () => {
  const catalogSeed = [
    {
      id: '7890001112223',
      data: {
        gtin: '7890001112223',
        descricao_original: 'BEBIDA HIDROPROTEIN REFRESCANTE LIMAO 15G PROTEINA 500ML',
        categoria_macro: 'Bebidas',
        subcategoria: 'Isotônicos',
        produto_generico: 'Isotônico',
        product_type_key: 'isotonicos__isotonico',
        product_type_label: 'Isotônico',
        onde_guardamos_efetivo: 'Geladeira',
        manual_override: false,
        gpc: 'GPC_ISOLADO_ORIG_1',
      },
    },
    {
      id: '7890001112224',
      data: {
        gtin: '7890001112224',
        descricao_original: 'BEBIDA CLEAR PROTEIN TANGERINA 500ML',
        categoria_macro: 'Bebidas',
        subcategoria: 'Isotônicos',
        produto_generico: 'Isotônico',
        product_type_key: 'isotonicos__isotonico',
        product_type_label: 'Isotônico',
        onde_guardamos_efetivo: 'Geladeira',
        manual_override: true, // Curadoria humana deve ser preservada!
        gpc: 'GPC_ISOLADO_ORIG_2',
      },
    },
    {
      id: '7890001112225',
      data: {
        gtin: '7890001112225',
        descricao_original: 'BEBIDA ISOTONICA HIDROELETROLITICA LARANJA 500ML',
        categoria_macro: 'Bebidas',
        subcategoria: 'Isotônicos',
        produto_generico: 'Isotônico',
        product_type_key: 'isotonicos__isotonico',
        product_type_label: 'Isotônico',
        onde_guardamos_efetivo: 'Geladeira',
        manual_override: false,
        gpc: 'GPC_ISOLADO_ORIG_3',
      },
    },
  ];

  const sanStore = new InMemoryProteinIsotonicSanitizationStore(catalogSeed);
  const propStore = new InMemoryCatalogPropagationStore({
    users: ['uid_affected'],
    catalog: [
      {
        id: '7890001112223',
        gtin: '7890001112223',
        descricao_original: 'BEBIDA HIDROPROTEIN REFRESCANTE LIMAO 15G PROTEINA 500ML',
        categoria_macro: 'Bebidas',
        subcategoria: 'Bebidas Proteicas',
        produto_generico: 'Bebida Proteica',
        product_type_key: 'bebidas_proteicas__bebida_proteica',
        product_type_label: 'Bebida Proteica',
        onde_guardamos_efetivo: 'Geladeira',
      },
    ],
    expandedItemsByUser: {
      uid_affected: [
        {
          id: 'exp_1',
          ean: '7890001112223',
          catalog_id: '7890001112223',
          descricao_raw: 'BEBIDA HIDROPROTEIN REFRESCANTE LIMAO 15G PROTEINA 500ML',
          data_compra: '2026-11-15',
          quantidade_efetiva: 2,
          unidade_efetiva: 'UN',
          categoria_macro: 'Bebidas',
          subcategoria: 'Isotônicos',
          produto_generico: 'Isotônico',
          product_type_key: 'isotonicos__isotonico',
          product_type_label: 'Isotônico',
          onde_guardamos_efetivo: 'Geladeira',
        },
      ],
    },
  });

  const recalculatedUids: string[] = [];
  const res1 = await sanitizeProteinDrinksMisclassifiedAsIsotonic({
    store: sanStore,
    propagationStore: propStore,
    recalculateUserFn: async (uid) => {
      recalculatedUids.push(uid);
    },
  });

  assert.equal(res1.scanned_isotonic_docs, 3);
  assert.equal(res1.reclassified_count, 1);
  assert.deepEqual(res1.reclassified_ids, ['7890001112223']);
  assert.equal(res1.skipped_manual_override_count, 1);
  assert.deepEqual(res1.skipped_manual_override_ids, ['7890001112224']);
  assert.equal(res1.kept_isotonic_count, 1);
  assert.deepEqual(recalculatedUids, ['uid_affected']);

  // Confirma isolamento de GPC e preservação de manual_override
  const updatedDoc = sanStore.catalogDocs.get('7890001112223')!;
  assert.equal(updatedDoc.product_type_key, 'bebidas_proteicas__bebida_proteica');
  assert.equal(updatedDoc.gpc, 'GPC_ISOLADO_ORIG_1');
  assert.equal(updatedDoc.manual_override, false);

  const manualDoc = sanStore.catalogDocs.get('7890001112224')!;
  assert.equal(manualDoc.product_type_key, 'isotonicos__isotonico');
  assert.equal(manualDoc.manual_override, true);

  const pureIsotonicDoc = sanStore.catalogDocs.get('7890001112225')!;
  assert.equal(pureIsotonicDoc.product_type_key, 'isotonicos__isotonico');

  // Execução 2: 100% idempotente (0 novas reclassificações)
  const res2 = await sanitizeProteinDrinksMisclassifiedAsIsotonic({
    store: sanStore,
    propagationStore: propStore,
    recalculateUserFn: async () => {
      throw new Error('Não deve recalcular novamente na segunda execução idempotente');
    },
  });
  assert.equal(res2.reclassified_count, 0);
  assert.equal(res2.skipped_manual_override_count, 1);
  assert.equal(res2.kept_isotonic_count, 1);
});

// ============================================================================
// 3. Lookup Real de Usuário no Envio de Teste de E-mail Automático
// ============================================================================

test('POST /api/admin/lifecycle-emails/test usa nome e dados reais do usuário via desempate determinístico por histórico ativo e aplica fallback de exemplo quando não cadastrado', async () => {
  const sentMessages: Array<{ raw: string; decoded: string }> = [];
  const fakeGmailSender = {
    async sendRawMessage(rawBase64Url: string) {
      sentMessages.push({
        raw: rawBase64Url,
        decoded: decodeBase64UrlMime(rawBase64Url),
      });
      return { id: `gmail_msg_${sentMessages.length}` };
    },
  };

  // Dois documentos com o MESMO e-mail: um legado vazio e outro com histórico ativo (compras + basal + métricas)
  const lifecycleStore = new InMemoryLifecycleEmailStore({
    users: {
      uid_legacy_empty: {
        email: 'andre@recompra.app',
        displayName: 'Conta Antiga',
        updated_at: '2026-01-01T10:00:00.000Z',
      },
      uid_active_real: {
        email: 'andre@recompra.app',
        displayName: 'André Silva',
        tier_profile: {
          effective_level_number: 4,
          effective_level_label: 'Casa Ativa',
        },
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    },
    purchasesCountByUser: {
      uid_legacy_empty: 0,
      uid_active_real: 15,
    },
    householdProfiles: {
      uid_active_real: {
        onboardingVersion: 'v6',
        answers: {
          shoppingFrequency: 'Toda semana',
          adultMen: 1,
          adultWomen: 1,
        },
      },
    },
    metricsByUser: {
      uid_active_real: [
        { product_type_key: 'leites__leite_integral', onde_guardamos_efetivo: 'Geladeira', urgency_status: 'soon' },
        { product_type_key: 'ovos__ovo_branco', onde_guardamos_efetivo: 'Geladeira', urgency_status: 'buy_now' },
        { product_type_key: 'cafe__cafe_em_po', onde_guardamos_efetivo: 'Despensa/Armário', urgency_status: 'not_needed' },
      ],
    },
  });

  // 1) Chamada direta: e-mail cadastrado com múltiplos docs -> seleciona uid_active_real ("André" + 3 itens reais + ciclo semanal)
  const realRes = await sendLifecycleTestEmail(
    {
      stageKey: 'basal_created',
      toEmail: 'ANDRE@recompra.app',
    },
    { store: lifecycleStore, gmailSender: fakeGmailSender },
  );
  assert.equal(realRes.ok, true);
  assert.equal(realRes.matched_user_uid, 'uid_active_real');
  assert.equal(realRes.used_real_user_data, true);
  assert.ok(realRes.subject.includes('3 itens previstos'));
  assert.ok(sentMessages[0]!.decoded.includes('Olá, André!'));
  assert.ok(sentMessages[0]!.decoded.includes('3 itens iniciais'));
  assert.ok(sentMessages[0]!.decoded.includes('Toda semana'));
  assert.equal(sentMessages[0]!.decoded.includes('Luis'), false);
  assert.equal(sentMessages[0]!.decoded.includes('Conta Antiga'), false);

  // 2) Chamada direta: e-mail NÃO cadastrado -> fallback de exemplo ("Luis")
  const fallbackRes = await sendLifecycleTestEmail(
    {
      stageKey: 'first_login',
      toEmail: 'visitante.novo@exemplo.com',
    },
    { store: lifecycleStore, gmailSender: fakeGmailSender },
  );
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.matched_user_uid, null);
  assert.equal(fallbackRes.used_real_user_data, false);
  assert.ok(fallbackRes.subject.includes('Luis'));

  // 3) Rota HTTP POST /api/admin/lifecycle-emails/test (protegida por RBAC super_admin)
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminTierAndLifecycleRouter({
      apiToken: 'mock_super_admin_token',
      listAdminUsers: async () => [
        { email: 'admin@recompra.app', role: 'super_admin', active: true },
      ],
      tierStore: new InMemoryUserTierStore(),
      lifecycleStore,
      lifecycleEmailDeps: { gmailSender: fakeGmailSender },
    }),
  );

  await withServer(app, async (baseUrl) => {
    const httpRes = await fetch(`${baseUrl}/api/admin/lifecycle-emails/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer mock_super_admin_token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: JSON.stringify({
        stage_key: 'no_receipt_nudge',
        to_email: 'andre@recompra.app',
      }),
    });
    assert.equal(httpRes.status, 200);
    const body = (await httpRes.json()) as {
      ok: boolean;
      result: { matched_user_uid: string | null; used_real_user_data: boolean; subject: string };
    };
    assert.equal(body.ok, true);
    assert.equal(body.result.matched_user_uid, 'uid_active_real');
    assert.equal(body.result.used_real_user_data, true);
    assert.ok(body.result.subject.includes('André'));
  });
});
