import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES,
  isValidCanonicalProductTypeKey,
} from '../engines/canonicalTaxonomy.ts';
import {
  buildActiveTaxonomyWhitelistPromptSection,
  validateGeminiSuggestionStrict,
  type ActiveTaxonomyWhitelistNode,
  type CurationAiBatchResult,
  type CurationSuggestInput,
} from '../engines/curationAiSuggester.ts';
import {
  buildSubcategoriesByMacroMap,
  normalizeCanonicalAiClassificationOutput,
  OFFICIAL_CATEGORIA_MACRO_LIST,
  OFFICIAL_STORAGE_LOCATIONS,
} from '../engines/taxonomy.ts';
import type { ProductTaxonomyNodeDoc, ProductTaxonomyStore } from './taxonomyCommercialEnricher.ts';
import {
  matchSpecificExpandedTaxonomyNode,
  reclassifyCatalogWithExpandedTaxonomy,
  seedPofExpandedTaxonomyNodes,
  type CatalogReclassificationDoc,
  type CatalogReclassificationStore,
} from './pofTaxonomyExpansionService.ts';

class InMemoryTaxonomyStore implements ProductTaxonomyStore {
  public readonly docs = new Map<string, Record<string, unknown>>();

  async listTaxonomyNodes(): Promise<ProductTaxonomyNodeDoc[]> {
    return Array.from(this.docs.entries()).map(([id, data]) => ({
      id,
      product_type_key: String(data.product_type_key ?? id),
      categoria_macro: String(data.categoria_macro ?? ''),
      subcategoria: String(data.subcategoria ?? ''),
      produto_generico: String(data.produto_generico ?? ''),
      product_type_label: String(data.product_type_label ?? data.produto_generico ?? ''),
      onde_guardamos_efetivo: String(data.onde_guardamos_efetivo ?? 'Despensa/Armário'),
      default_basal_days:
        typeof data.default_basal_days === 'number' ? data.default_basal_days : undefined,
      active: data.active !== false,
      manual_override: data.manual_override === true,
    }));
  }

  async getTaxonomyNode(docId: string): Promise<ProductTaxonomyNodeDoc | null> {
    const found = this.docs.get(docId);
    if (!found) return null;
    return {
      id: docId,
      product_type_key: String(found.product_type_key ?? docId),
      categoria_macro: String(found.categoria_macro ?? ''),
      subcategoria: String(found.subcategoria ?? ''),
      produto_generico: String(found.produto_generico ?? ''),
      product_type_label: String(found.product_type_label ?? found.produto_generico ?? ''),
      onde_guardamos_efetivo: String(found.onde_guardamos_efetivo ?? 'Despensa/Armário'),
      default_basal_days:
        typeof found.default_basal_days === 'number' ? found.default_basal_days : undefined,
      active: found.active !== false,
      manual_override: found.manual_override === true,
    };
  }

  async saveTaxonomyNode(docId: string, payload: Record<string, unknown>): Promise<void> {
    const prev = this.docs.get(docId) ?? {};
    this.docs.set(docId, { ...prev, ...payload });
  }

  async deleteTaxonomyNode(docId: string): Promise<void> {
    this.docs.delete(docId);
  }

  async listCatalogSummary(): Promise<Array<{ id: string; product_type_key: string; descricao: string }>> {
    return [];
  }
}

class InMemoryCatalogStore implements CatalogReclassificationStore {
  public readonly docs = new Map<string, Record<string, unknown>>();
  public readonly patches: Array<{ docId: string; patch: Record<string, unknown> }> = [];

  constructor(initial: Array<CatalogReclassificationDoc & { gpc?: string | null }>) {
    for (const item of initial) {
      this.docs.set(item.id, { ...item });
    }
  }

  async listCatalogDocs(): Promise<CatalogReclassificationDoc[]> {
    return Array.from(this.docs.values()).map((d) => ({
      id: String(d.id),
      nome: typeof d.nome === 'string' ? d.nome : null,
      descricao: typeof d.descricao === 'string' ? d.descricao : null,
      descricao_original: typeof d.descricao_original === 'string' ? d.descricao_original : null,
      clean_display_name: typeof d.clean_display_name === 'string' ? d.clean_display_name : null,
      ean: typeof d.ean === 'string' ? d.ean : null,
      marca: typeof d.marca === 'string' ? d.marca : null,
      tamanho: typeof d.tamanho === 'string' ? d.tamanho : null,
      ncm: typeof d.ncm === 'string' ? d.ncm : null,
      catalog_status: typeof d.catalog_status === 'string' ? d.catalog_status : null,
      needs_review: d.needs_review === true,
      needs_curation: d.needs_curation === true,
      manual_override: d.manual_override === true,
      product_type_key: typeof d.product_type_key === 'string' ? d.product_type_key : null,
      categoria_macro: typeof d.categoria_macro === 'string' ? d.categoria_macro : null,
      subcategoria: typeof d.subcategoria === 'string' ? d.subcategoria : null,
      produto_generico: typeof d.produto_generico === 'string' ? d.produto_generico : null,
      onde_guardamos_efetivo:
        typeof d.onde_guardamos_efetivo === 'string' ? d.onde_guardamos_efetivo : null,
    }));
  }

  async updateCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    this.patches.push({ docId, patch: { ...patch } });
    const prev = this.docs.get(docId) ?? {};
    this.docs.set(docId, { ...prev, ...patch });
  }
}

test('Expansão POF IBGE × 4 Redes: define exatamente 67 nós canônicos válidos e subcategorias oficiais', () => {
  assert.equal(CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES.length, 67);
  const subMap = buildSubcategoriesByMacroMap();
  const seenKeys = new Set<string>();

  for (const node of CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES) {
    assert.ok(
      !seenKeys.has(node.product_type_key),
      `Chave duplicada encontrada: ${node.product_type_key}`,
    );
    seenKeys.add(node.product_type_key);
    assert.ok(
      isValidCanonicalProductTypeKey(node.product_type_key),
      `Chave inválida: ${node.product_type_key}`,
    );
    assert.ok(
      OFFICIAL_CATEGORIA_MACRO_LIST.includes(node.categoria_macro),
      `Macro inválida: ${node.categoria_macro}`,
    );
    assert.ok(
      OFFICIAL_STORAGE_LOCATIONS.includes(node.onde_guardamos_efetivo),
      `Local inválido: ${node.onde_guardamos_efetivo}`,
    );
    const validSubs = subMap[node.categoria_macro] ?? [];
    assert.ok(
      validSubs.includes(node.subcategoria),
      `Subcategoria "${node.subcategoria}" ausente em buildSubcategoriesByMacroMap()[${node.categoria_macro}]`,
    );
  }

  // Confirma armazenamentos específicos exigidos
  const byKey = new Map(CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES.map((n) => [n.product_type_key, n]));
  assert.equal(byKey.get('leites__leite_em_po')?.onde_guardamos_efetivo, 'Despensa/Armário');
  assert.equal(byKey.get('energeticos__energetico')?.onde_guardamos_efetivo, 'Geladeira');
  assert.equal(byKey.get('sucos__suco_pronto')?.onde_guardamos_efetivo, 'Despensa/Armário');
  assert.equal(byKey.get('destilados_e_drinks__destilado')?.onde_guardamos_efetivo, 'Despensa/Armário');
  assert.equal(
    byKey.get('destilados_e_drinks__bebida_mista_pronta')?.onde_guardamos_efetivo,
    'Geladeira',
  );
  assert.equal(byKey.get('padaria__bolo')?.onde_guardamos_efetivo, 'Despensa/Armário');
  assert.equal(byKey.get('congelados__pizza_congelada')?.onde_guardamos_efetivo, 'Freezer');
  assert.equal(byKey.get('frutas__abacaxi')?.onde_guardamos_efetivo, 'Bancada/Fruteira');
  assert.equal(byKey.get('legumes__chuchu')?.onde_guardamos_efetivo, 'Bancada/Fruteira');
});

test('seedPofExpandedTaxonomyNodes é 100% idempotente e jamais sobrescreve nós curados existentes', async () => {
  const store = new InMemoryTaxonomyStore();
  // Pré-cadastra um nó curado manualmente que coincide com uma das 67 chaves
  await store.saveTaxonomyNode('molhos_e_temperos__maionese', {
    product_type_key: 'molhos_e_temperos__maionese',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Maionese Curada',
    product_type_label: 'Maionese Curada',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 15,
    active: true,
    manual_override: true,
  });

  const firstRun = await seedPofExpandedTaxonomyNodes({ taxonomyStore: store });
  assert.equal(firstRun.inserted_keys.length, 66);
  assert.deepEqual(firstRun.already_present_keys, ['molhos_e_temperos__maionese']);

  // Confirma que o nó curado foi preservado intacto
  const curated = await store.getTaxonomyNode('molhos_e_temperos__maionese');
  assert.equal(curated?.produto_generico, 'Maionese Curada');
  assert.equal(curated?.onde_guardamos_efetivo, 'Geladeira');
  assert.equal(curated?.default_basal_days, 15);
  assert.equal(curated?.manual_override, true);

  // Segunda execução: 0 inserções (100% idempotente)
  const secondRun = await seedPofExpandedTaxonomyNodes({ taxonomyStore: store });
  assert.equal(secondRun.inserted_keys.length, 0);
  assert.equal(secondRun.already_present_keys.length, 67);
});

test('Separação estrita em 3 vias: bebidas_proteicas__bebida_proteica ≠ isotonicos__isotonico ≠ energeticos__energetico', () => {
  const whitelist: ActiveTaxonomyWhitelistNode[] = [
    {
      product_type_key: 'bebidas_proteicas__bebida_proteica',
      categoria_macro: 'Bebidas',
      subcategoria: 'Bebidas Proteicas',
      produto_generico: 'Bebida Proteica',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
    },
    {
      product_type_key: 'isotonicos__isotonico',
      categoria_macro: 'Bebidas',
      subcategoria: 'Isotônicos',
      produto_generico: 'Isotônico',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
    },
    {
      product_type_key: 'energeticos__energetico',
      categoria_macro: 'Bebidas',
      subcategoria: 'Energéticos',
      produto_generico: 'Energético',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
    },
  ];
  const subMap = buildSubcategoriesByMacroMap();

  // 1. Bebida proteica erroneamente enviada como energético ou isotônico -> forçada para bebida proteica
  const proteinInput: CurationSuggestInput = {
    id: 'sku-prot-1',
    descricao: 'Bebida Proteica Whey 15g Proteína Sabor Limão 250ml',
    subcategoriesByMacro: subMap,
    activeTaxonomyNodes: whitelist,
    enforceActiveWhitelist: true,
  };
  const fromEnergy = validateGeminiSuggestionStrict(
    {
      categoria_macro: 'Bebidas',
      subcategoria: 'Energéticos',
      produto_generico: 'Energético',
      product_type_key: 'energeticos__energetico',
      onde_guardamos_efetivo: 'Geladeira',
    },
    proteinInput,
  );
  assert.equal(fromEnergy?.product_type_key, 'bebidas_proteicas__bebida_proteica');

  // 2. Bebida energética erroneamente enviada como isotônico -> forçada para energético
  const energyInput: CurationSuggestInput = {
    id: 'sku-ener-1',
    descricao: 'Bebida Energética com Taurina e Cafeína Zero Açúcar Lata 250ml',
    subcategoriesByMacro: subMap,
    activeTaxonomyNodes: whitelist,
    enforceActiveWhitelist: true,
  };
  const fromIsotonic = validateGeminiSuggestionStrict(
    {
      categoria_macro: 'Bebidas',
      subcategoria: 'Isotônicos',
      produto_generico: 'Isotônico',
      product_type_key: 'isotonicos__isotonico',
      onde_guardamos_efetivo: 'Geladeira',
    },
    energyInput,
  );
  assert.equal(fromIsotonic?.product_type_key, 'energeticos__energetico');

  // 3. Isotônico puro sem proteína nem taurina/energético -> permanece em isotonicos__isotonico
  const isotonicInput: CurationSuggestInput = {
    id: 'sku-iso-1',
    descricao: 'Bebida Isotônica Hidroeletrolítica Sabor Tangerina 500ml',
    subcategoriesByMacro: subMap,
    activeTaxonomyNodes: whitelist,
    enforceActiveWhitelist: true,
  };
  const pureIsotonic = validateGeminiSuggestionStrict(
    {
      categoria_macro: 'Bebidas',
      subcategoria: 'Isotônicos',
      produto_generico: 'Isotônico',
      product_type_key: 'isotonicos__isotonico',
      onde_guardamos_efetivo: 'Geladeira',
    },
    isotonicInput,
  );
  assert.equal(pureIsotonic?.product_type_key, 'isotonicos__isotonico');

  // 4. Também garantido fora da whitelist via normalizeCanonicalAiClassificationOutput
  const normEnergy = normalizeCanonicalAiClassificationOutput(
    {
      categoria_macro: 'Bebidas',
      subcategoria: 'Isotônicos',
      produto_generico: 'Isotônico',
      product_type_key: 'isotonicos__isotonico',
      onde_guardamos_efetivo: 'Geladeira',
    },
    { descricaoContext: 'Energético Tradicional Lata 473ml' },
  );
  assert.equal(normEnergy?.product_type_key, 'energeticos__energetico');
});

test('Separação específica vs. genérica: maionese, feijão preto, margarina, queijo prato, adoçante, batata chips e suco pronto', () => {
  const activeByKey = new Map<string, ActiveTaxonomyWhitelistNode>(
    CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES.map((n) => [
      n.product_type_key,
      {
        product_type_key: n.product_type_key,
        categoria_macro: n.categoria_macro,
        subcategoria: n.subcategoria,
        produto_generico: n.produto_generico,
        onde_guardamos_efetivo: n.onde_guardamos_efetivo,
        active: true,
      },
    ]),
  );

  // Maionese ≠ tempero_condimento
  assert.equal(
    matchSpecificExpandedTaxonomyNode(
      { nome: 'Maionese Tradicional 500g', product_type_key: 'molhos_e_temperos__tempero_condimento' },
      activeByKey,
      { onlyWhenUpgradingGeneric: true },
    )?.product_type_key,
    'molhos_e_temperos__maionese',
  );

  // Feijão Preto ≠ feijao_carioca
  assert.equal(
    matchSpecificExpandedTaxonomyNode(
      { nome: 'Feijão Preto Tipo 1 1kg', product_type_key: 'graos_e_cereais__feijao_carioca' },
      activeByKey,
      { onlyWhenUpgradingGeneric: true },
    )?.product_type_key,
    'graos_e_cereais__feijao_preto',
  );

  // Margarina ≠ manteiga (e mistura "Manteiga e Margarina" NÃO é forçada indevidamente)
  assert.equal(
    matchSpecificExpandedTaxonomyNode(
      { nome: 'Margarina Cremosa com Sal 500g', product_type_key: 'manteigas_e_margarinas__manteiga' },
      activeByKey,
      { onlyWhenUpgradingGeneric: true },
    )?.product_type_key,
    'manteigas_e_margarinas__margarina',
  );
  assert.equal(
    matchSpecificExpandedTaxonomyNode(
      {
        nome: 'Manteiga e Margarina Extra Cremosa 200g',
        product_type_key: 'manteigas_e_margarinas__manteiga',
      },
      activeByKey,
      { onlyWhenUpgradingGeneric: true },
    ),
    null,
  );

  // Queijo Prato ≠ queijo_mussarela
  assert.equal(
    matchSpecificExpandedTaxonomyNode(
      { nome: 'Queijo Prato Fatiado 150g', product_type_key: 'queijos__queijo_mussarela' },
      activeByKey,
      { onlyWhenUpgradingGeneric: true },
    )?.product_type_key,
    'queijos__queijo_prato',
  );

  // Adoçante ≠ acucar
  assert.equal(
    matchSpecificExpandedTaxonomyNode(
      { nome: 'Adoçante Líquido Sucralose 100ml', product_type_key: 'acucares_e_adocantes__acucar' },
      activeByKey,
      { onlyWhenUpgradingGeneric: true },
    )?.product_type_key,
    'acucares_e_adocantes__adocante',
  );

  // Batata Chips ≠ batata_palha
  assert.equal(
    matchSpecificExpandedTaxonomyNode(
      { nome: 'Batata Chips Ondulada Original 90g', product_type_key: 'biscoitos_e_snacks__batata_palha' },
      activeByKey,
      { onlyWhenUpgradingGeneric: true },
    )?.product_type_key,
    'biscoitos_e_snacks__batata_chips',
  );

  // Suco Pronto (néctar) ≠ suco_integral (e suco 100% integral permanece em suco_integral)
  assert.equal(
    matchSpecificExpandedTaxonomyNode(
      { nome: 'Néctar de Pêssego Caixa 1L', product_type_key: 'sucos__suco_integral' },
      activeByKey,
      { onlyWhenUpgradingGeneric: true },
    )?.product_type_key,
    'sucos__suco_pronto',
  );
  assert.equal(
    matchSpecificExpandedTaxonomyNode(
      { nome: 'Suco de Uva 100% Integral Garrafa 1,5L', product_type_key: 'sucos__suco_integral' },
      activeByKey,
      { onlyWhenUpgradingGeneric: true },
    ),
    null,
  );
});

test('buildActiveTaxonomyWhitelistPromptSection agrupa TODAS as chaves ativas por categoria_macro > subcategoria', () => {
  const activeNodes: ActiveTaxonomyWhitelistNode[] = [
    ...CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES.map((n) => ({
      product_type_key: n.product_type_key,
      categoria_macro: n.categoria_macro,
      subcategoria: n.subcategoria,
      produto_generico: n.produto_generico,
      onde_guardamos_efetivo: n.onde_guardamos_efetivo,
      active: true,
    })),
    {
      product_type_key: 'frutas__carambola_inativa',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Frutas',
      produto_generico: 'Carambola',
      onde_guardamos_efetivo: 'Bancada/Fruteira',
      active: false,
    },
  ];

  const promptSection = buildActiveTaxonomyWhitelistPromptSection(activeNodes);
  assert.match(promptSection, /agrupados por categoria_macro > subcategoria/i);
  assert.match(promptSection, /\[Despensa e mercearia > Molhos e Temperos\]/);
  assert.match(promptSection, /\[Bebidas > Energéticos\]/);
  assert.match(promptSection, /\[Hortifrúti > Legumes\]/);
  assert.match(promptSection, /- molhos_e_temperos__maionese \| Maionese \| Despensa\/Armário/);
  assert.match(promptSection, /- energeticos__energetico \| Energético \| Geladeira/);
  assert.doesNotMatch(promptSection, /frutas__carambola_inativa/);

  // Garante que todos os 67 nós ativos aparecem sem truncamento
  for (const node of CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES) {
    assert.ok(
      promptSection.includes(`- ${node.product_type_key} |`),
      `Chave ativa ausente na whitelist agrupada: ${node.product_type_key}`,
    );
  }
});

test('reclassifyCatalogWithExpandedTaxonomy reclassifica pendentes e genéricos, respeita manual_override e isola gpc', async () => {
  const taxStore = new InMemoryTaxonomyStore();
  await seedPofExpandedTaxonomyNodes({ taxonomyStore: taxStore });
  await taxStore.saveTaxonomyNode('molhos_e_temperos__tempero_condimento', {
    product_type_key: 'molhos_e_temperos__tempero_condimento',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Tempero / Condimento',
    onde_guardamos_efetivo: 'Despensa/Armário',
    active: true,
  });
  await taxStore.saveTaxonomyNode('graos_e_cereais__feijao_carioca', {
    product_type_key: 'graos_e_cereais__feijao_carioca',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Feijão Carioca',
    onde_guardamos_efetivo: 'Despensa/Armário',
    active: true,
  });

  const catStore = new InMemoryCatalogStore([
    {
      id: 'item-pending-det',
      nome: 'Milho Verde em Conserva Lata 170g',
      catalog_status: 'pending',
      needs_review: true,
      product_type_key: '',
      gpc: 'Alimentos > Conservas > Milho',
    },
    {
      id: 'item-generic-upgrade',
      nome: 'Maionese Tradicional 500g',
      catalog_status: 'ready',
      needs_review: false,
      product_type_key: 'molhos_e_temperos__tempero_condimento',
      gpc: 'Mercearia > Molhos > Maionese',
    },
    {
      id: 'item-manual-protected',
      nome: 'Feijão Preto Artesanal 1kg',
      catalog_status: 'ready',
      needs_review: false,
      manual_override: true,
      product_type_key: 'graos_e_cereais__feijao_carioca',
      gpc: 'Grãos > Feijão',
    },
    {
      id: 'item-pending-gemini',
      nome: 'Sobremesa Pronta de Fruta Vermelha 400g',
      catalog_status: 'pending',
      needs_review: true,
      product_type_key: '',
      gpc: 'Sobremesas > Polpas',
    },
  ]);

  let geminiReceivedWhitelistSize = 0;
  const fakeBatchGemini = async (
    inputs: ReadonlyArray<CurationSuggestInput>,
  ): Promise<CurationAiBatchResult> => {
    geminiReceivedWhitelistSize = inputs[0]?.activeTaxonomyNodes?.length ?? 0;
    const resultsById = new Map();
    for (const inp of inputs) {
      resultsById.set(inp.id, {
        categoria_macro: 'Congelados e pratos prontos',
        subcategoria: 'Frutas e Polpas Congeladas',
        produto_generico: 'Polpa de Fruta',
        product_type_key: 'frutas_e_polpas_congeladas__polpa_de_fruta',
        product_type_label: 'Polpa de Fruta',
        onde_guardamos_efetivo: 'Freezer',
        clean_display_name: 'Polpa de Fruta Vermelha 400g',
        model: 'gemini-3.5-flash-lite',
        source: 'gemini',
      });
    }
    return {
      resultsById,
      succeededCount: inputs.length,
      failedCount: 0,
      model: 'gemini-3.5-flash-lite',
    };
  };

  const firstRun = await reclassifyCatalogWithExpandedTaxonomy({
    taxonomyStore: taxStore,
    catalogStore: catStore,
    aiBatchSuggester: fakeBatchGemini,
  });

  assert.equal(firstRun.skipped_manual_override, 1);
  assert.equal(firstRun.reclassified_deterministic_pending, 1);
  assert.equal(firstRun.reclassified_deterministic_generic, 1);
  assert.equal(firstRun.reclassified_by_gemini, 1);
  assert.equal(firstRun.total_updated, 3);
  assert.equal(geminiReceivedWhitelistSize, 69);

  // Verifica resultados persistidos
  assert.equal(
    catStore.docs.get('item-pending-det')?.product_type_key,
    'conservas_vegetais__milho_verde',
  );
  assert.equal(
    catStore.docs.get('item-generic-upgrade')?.product_type_key,
    'molhos_e_temperos__maionese',
  );
  assert.equal(
    catStore.docs.get('item-pending-gemini')?.product_type_key,
    'frutas_e_polpas_congeladas__polpa_de_fruta',
  );

  // manual_override: true intacto!
  assert.equal(
    catStore.docs.get('item-manual-protected')?.product_type_key,
    'graos_e_cereais__feijao_carioca',
  );
  assert.ok(!catStore.patches.some((p) => p.docId === 'item-manual-protected'));

  // Isolamento estrito de gpc: nenhum patch contém chave `gpc` e gpc original intacto
  for (const { patch } of catStore.patches) {
    assert.equal('gpc' in patch, false, 'Campo gpc nunca deve ser incluído em patch taxonômico');
    assert.equal('manual_override' in patch, false, 'manual_override nunca deve ser sobrescrito');
  }
  assert.equal(catStore.docs.get('item-pending-det')?.gpc, 'Alimentos > Conservas > Milho');
  assert.equal(catStore.docs.get('item-generic-upgrade')?.gpc, 'Mercearia > Molhos > Maionese');

  // Segunda execução: 100% idempotente (0 updates)
  const secondRun = await reclassifyCatalogWithExpandedTaxonomy({
    taxonomyStore: taxStore,
    catalogStore: catStore,
    aiBatchSuggester: fakeBatchGemini,
  });
  assert.equal(secondRun.total_updated, 0);
});
