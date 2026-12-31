import type {
  CategoriaMacro,
  CategoriaMacroOrPending,
  OndeGuardamosEfetivo,
  OndeGuardamosOrPending,
} from '../types/index.ts';
import {
  CURATION_GEMINI_DEFAULT_CONCURRENCY,
  CURATION_GEMINI_MAX_CONCURRENCY,
  CURATION_GEMINI_MODEL,
  formatGeminiSdkErrorReason,
  suggestCurationWithGemini,
  validateGeminiSuggestionStrict,
  type ActiveTaxonomyWhitelistNode,
  type CurationAiBatchSuggestFn,
  type CurationAiSuggestFn,
  type CurationAiSuggestion,
  type CurationSuggestInput,
} from './curationAiSuggester.ts';
import {
  ingestReceiptItem,
  resolveConceptualPriceBasis,
  type ConceptualPriceBasis,
} from './ingestion.ts';
import {
  buildSubcategoriesByMacroMap,
  OFFICIAL_STORAGE_LOCATIONS,
} from './taxonomy.ts';
import {
  propagateCatalogChangesToUsers,
  type CatalogPropagationStore,
  type CatalogPropagationSummary,
} from '../services/catalogPropagationService.ts';
import {
  evaluateSupermarketScopeGate,
  validateSkuTaxonomyCoherence,
} from './catalogQualityGates.ts';
import { isValidCanonicalProductTypeKey } from './canonicalTaxonomy.ts';

export type Motor2AClassificationLayer =
  | 'layer0_catalog_cache'
  | 'layer1_gemini_ai'
  | 'layer2_deterministic_fallback'
  | 'layer3_human_curation';

export type CurationAiSuggestLike = CurationAiSuggestFn;
export type CurationAiBatchSuggestLike = CurationAiBatchSuggestFn;
export type Motor2AAiSuggestion = CurationAiSuggestion;

export interface Motor2ACascadeItemInput {
  id: string;
  nome?: string | null;
  descricao?: string | null;
  descricao_original?: string | null;
  ean?: string | null;
  marca?: string | null;
  tamanho?: string | null;
  ncm?: string | null;
  gpc?: string | null;
  /** Unidade comercial do cupom fiscal (ex.: 'UN', 'KG', 'UND', 'PCT', 'CX'). */
  unidade_comercial?: string | null;
  /** Unidade efetiva já observada para o item ('UN' | 'KG'). */
  unidade_efetiva?: string | null;
  /** Indica se o código de barras do item é etiqueta de balança (prefixo 2). */
  is_weighable_barcode?: boolean;
  /** Quantidade comercial do item na nota fiscal. */
  quantidade?: number | null;
  /** Perfil dimensional opcional do nó da taxonomia quando conhecido. */
  taxonomyDimensionalProfile?: {
    price_basis?: string | null;
    unit?: string | null;
  } | null;
  existingProductTypeKeys?: ReadonlyArray<string>;
}

export interface Motor2ACascadeOptions {
  subcategoriesByMacro?: Record<CategoriaMacro, string[]>;
  validLocations?: ReadonlyArray<string>;
  /** Lista de `product_type_key` já existentes em `global_products_catalog` para reuso sem sinônimos. */
  existingProductTypeKeys?: ReadonlyArray<string>;
  /** Whitelist oficial de nós ativos de `product_taxonomy`. Quando não vazia, proíbe chaves fora da tabela oficial. */
  activeTaxonomyNodes?: ReadonlyArray<ActiveTaxonomyWhitelistNode>;
  /** Padrão true quando `activeTaxonomyNodes` possui nós ativos. */
  enforceActiveWhitelist?: boolean;
  /** Habilita IA como Camada 1 (padrão: true). */
  enableAi?: boolean;
  /** Alias legado de `enableAi` mantido para retrocompatibilidade. */
  enableAiFallback?: boolean;
  aiSuggester?: CurationAiSuggestLike;
  aiBatchSuggester?: CurationAiBatchSuggestLike;
  envSource?: NodeJS.ProcessEnv;
}

export interface Motor2ACascadeResult {
  layer: Motor2AClassificationLayer;
  resolved: boolean;
  needs_curation: boolean;
  manual_override: false;
  categoria_macro: CategoriaMacroOrPending;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  onde_guardamos_efetivo: OndeGuardamosOrPending;
  clean_display_name?: string;
  /** Base dimensional conceitual (`PER_PACK`, `PER_VOLUME`, `PER_WEIGHT` ou `PER_UNIT`). */
  price_basis?: ConceptualPriceBasis;
  /** Unidade efetiva física resolvida pela regra conceitual (`UN` ou `KG`). */
  unidade_efetiva?: 'UN' | 'KG';
  taxonomy_source: string;
  confidence: number;
  descricao_normalizada: string;
  curation_suggestion: string | null;
  ai_model?: string;
  ai_error?: string;
  notes: string[];
}

function buildAiInputForItem(
  item: Motor2ACascadeItemInput,
  subMap: Record<CategoriaMacro, string[]>,
  validLocations: ReadonlyArray<string>,
  existingProductTypeKeys?: ReadonlyArray<string>,
  activeTaxonomyNodes?: ReadonlyArray<ActiveTaxonomyWhitelistNode>,
  enforceActiveWhitelist?: boolean,
): { aiInput: CurationSuggestInput; intactDescription: string; normalizedDescription: string } {
  // Preserva a descrição original intacta e inclui todos os metadados semânticos disponíveis
  const intactDescription = (
    item.descricao ??
    item.descricao_original ??
    item.nome ??
    item.id
  ).trim();
  const normalizedDescription =
    ingestReceiptItem({ descricao_raw: intactDescription }).descricao_normalizada_salva ||
    intactDescription;

  const effectiveExistingKeys = item.existingProductTypeKeys ?? existingProductTypeKeys;
  const aiInput: CurationSuggestInput = {
    id: item.id,
    nome: (item.nome ?? intactDescription).trim(),
    descricao: (item.descricao ?? '').trim() || intactDescription,
    descricao_original: item.descricao_original ?? null,
    ean: item.ean ?? null,
    marca: item.marca ?? null,
    tamanho: item.tamanho ?? null,
    ncm: item.ncm ?? null,
    gpc: item.gpc ?? null,
    categoria_macro: null,
    subcategoria: null,
    product_type_key: null,
    subcategoriesByMacro: subMap,
    validLocations,
    ...(effectiveExistingKeys && effectiveExistingKeys.length > 0
      ? { existingProductTypeKeys: effectiveExistingKeys }
      : {}),
    ...(activeTaxonomyNodes && activeTaxonomyNodes.length > 0
      ? { activeTaxonomyNodes }
      : {}),
    ...(enforceActiveWhitelist !== undefined ? { enforceActiveWhitelist } : {}),
  };

  return { aiInput, intactDescription, normalizedDescription };
}

function resolveCascadeDimensionalFields(
  item: Motor2ACascadeItemInput,
  cleanDisplayName?: string,
  matchedTaxonomyProfile?: { price_basis?: string | null; unit?: string | null } | null,
): { price_basis: ConceptualPriceBasis; unidade_efetiva: 'UN' | 'KG' } {
  const dim = resolveConceptualPriceBasis({
    rawUnit: item.unidade_comercial ?? item.unidade_efetiva ?? null,
    gtin: item.ean ?? null,
    isWeighableBarcode: item.is_weighable_barcode === true,
    texts: [
      item.descricao_original,
      item.descricao,
      item.nome,
      item.tamanho,
      cleanDisplayName,
    ],
    taxonomyDimensionalProfile: matchedTaxonomyProfile ?? item.taxonomyDimensionalProfile ?? null,
    quantidade: item.quantidade ?? null,
  });
  return {
    price_basis: dim.price_basis,
    unidade_efetiva: dim.unidade_efetiva,
  };
}

function buildLayer1AiResult(
  suggestion: CurationAiSuggestion,
  aiInput: CurationSuggestInput,
  item: Motor2ACascadeItemInput,
  intactDescription: string,
  normalizedDescription: string,
  _subMap: Record<CategoriaMacro, string[]>,
): Motor2ACascadeResult | null {
  const activeNodes = (aiInput.activeTaxonomyNodes ?? []).filter((n) => n.active !== false);
  const hasActiveWhitelist = activeNodes.length > 0;
  const effectiveAiInput: CurationSuggestInput = hasActiveWhitelist
    ? { ...aiInput, enforceActiveWhitelist: true }
    : aiInput;

  const strict = validateGeminiSuggestionStrict(
    {
      categoria_macro: suggestion.categoria_macro,
      subcategoria: suggestion.subcategoria,
      produto_generico: suggestion.produto_generico,
      product_type_key: suggestion.product_type_key,
      product_type_label: suggestion.product_type_label,
      onde_guardamos_efetivo: suggestion.onde_guardamos_efetivo,
      clean_display_name: suggestion.clean_display_name,
      justificativa: suggestion.justificativa,
      out_of_scope: suggestion.out_of_scope,
      needs_review: suggestion.needs_review,
      confidence: suggestion.confidence,
    },
    effectiveAiInput,
    suggestion.model || CURATION_GEMINI_MODEL,
  );
  if (!strict) {
    return null;
  }

  const coherence = validateSkuTaxonomyCoherence({
    description: intactDescription,
    cleanDisplayName: strict.clean_display_name ?? suggestion.clean_display_name ?? null,
    ncm: item.ncm ?? null,
    productTypeKey: strict.product_type_key,
    categoriaMacro: strict.categoria_macro,
    subcategoria: strict.subcategoria,
  });
  if (!coherence.coherent) {
    return null;
  }

  const modelUsed = suggestion.model || CURATION_GEMINI_MODEL;
  const cleanDisplayName = strict.clean_display_name ?? suggestion.clean_display_name;
  const matchedNode = activeNodes.find(
    (n) => n.product_type_key.trim().toLowerCase() === strict.product_type_key.trim().toLowerCase(),
  ) as (ActiveTaxonomyWhitelistNode & {
    dimensional_profile?: { price_basis?: string | null; unit?: string | null } | null;
  }) | undefined;

  if (hasActiveWhitelist && !matchedNode) {
    return null;
  }

  const conceptualDim = resolveCascadeDimensionalFields(
    item,
    cleanDisplayName,
    matchedNode?.dimensional_profile ?? null,
  );

  if (hasActiveWhitelist) {
    return {
      layer: 'layer1_gemini_ai',
      resolved: true,
      needs_curation: false,
      manual_override: false,
      categoria_macro: strict.categoria_macro,
      subcategoria: strict.subcategoria,
      produto_generico: strict.produto_generico,
      product_type_key: strict.product_type_key,
      product_type_label: strict.product_type_label,
      onde_guardamos_efetivo: strict.onde_guardamos_efetivo,
      ...(cleanDisplayName ? { clean_display_name: cleanDisplayName } : {}),
      price_basis: conceptualDim.price_basis,
      unidade_efetiva: conceptualDim.unidade_efetiva,
      taxonomy_source: 'gemini_layer1',
      confidence: 0.9,
      descricao_normalizada: normalizedDescription,
      curation_suggestion: null,
      ai_model: modelUsed,
      notes: [
        `Camada 1 (IA ${modelUsed}) classificou diretamente na whitelist ativa de product_taxonomy.`,
        ...(strict.justificativa ? [strict.justificativa] : []),
      ],
    };
  }

  // Sem activeTaxonomyNodes informada/populada: rejeita qualquer chave ausente, não-canônica
  // ou ad-hoc (`mercearia_geral__*`) em vez de aceitar ou inventar livremente.
  const rawSuggestionKey =
    typeof suggestion.product_type_key === 'string'
      ? suggestion.product_type_key.trim().toLowerCase()
      : '';
  const strictKey = strict.product_type_key.trim().toLowerCase();
  if (
    !rawSuggestionKey ||
    !isValidCanonicalProductTypeKey(rawSuggestionKey) ||
    rawSuggestionKey.startsWith('mercearia_geral__') ||
    !isValidCanonicalProductTypeKey(strictKey) ||
    strictKey.startsWith('mercearia_geral__')
  ) {
    return null;
  }

  return {
    layer: 'layer1_gemini_ai',
    resolved: true,
    needs_curation: false,
    manual_override: false,
    categoria_macro: strict.categoria_macro,
    subcategoria: strict.subcategoria,
    produto_generico: strict.produto_generico,
    product_type_key: strict.product_type_key,
    product_type_label: strict.product_type_label,
    onde_guardamos_efetivo: strict.onde_guardamos_efetivo,
    ...(cleanDisplayName ? { clean_display_name: cleanDisplayName } : {}),
    price_basis: conceptualDim.price_basis,
    unidade_efetiva: conceptualDim.unidade_efetiva,
    taxonomy_source: 'gemini_layer1',
    confidence: 0.9,
    descricao_normalizada: normalizedDescription,
    curation_suggestion: null,
    ai_model: modelUsed,
    notes: [
      `Camada 1 (IA ${modelUsed}) classificou diretamente em 5 níveis canônicos.`,
      ...(strict.justificativa ? [strict.justificativa] : []),
    ],
  };
}

function buildLayer3HumanCurationResult(
  normalizedDescription: string,
  options: {
    item?: Motor2ACascadeItemInput;
    confidence?: number;
    curationSuggestion?: string | null;
    cleanDisplayName?: string;
    aiError?: string;
    notes?: string[];
  } = {},
): Motor2ACascadeResult {
  const baseNotes = options.notes ?? [];
  const conceptualDim = options.item
    ? resolveCascadeDimensionalFields(options.item, options.cleanDisplayName)
    : null;
  return {
    layer: 'layer3_human_curation',
    resolved: false,
    needs_curation: true,
    manual_override: false,
    categoria_macro: '',
    subcategoria: '',
    produto_generico: '',
    product_type_key: '',
    product_type_label: '',
    onde_guardamos_efetivo: '',
    ...(options.cleanDisplayName ? { clean_display_name: options.cleanDisplayName } : {}),
    ...(conceptualDim
      ? {
          price_basis: conceptualDim.price_basis,
          unidade_efetiva: conceptualDim.unidade_efetiva,
        }
      : {}),
    taxonomy_source: 'curation_fallback',
    confidence: options.confidence ?? 0,
    descricao_normalizada: normalizedDescription,
    curation_suggestion: options.curationSuggestion ?? null,
    ...(options.aiError ? { ai_error: options.aiError } : {}),
    notes: [
      ...baseNotes,
      options.aiError
        ? `Camada 1 (IA) falhou (${options.aiError}) e o Fallback determinístico (Camada 2) não fechou os 5 níveis; encaminhado à Camada 3 (curadoria manual).`
        : 'IA não fechou os 5 níveis canônicos válidos; encaminhado à Camada 3 (curadoria manual, sem Outros nem curadoria.*).',
    ],
  };
}

/**
 * Fluxo único de classificação individual com `gemini-3.5-flash-lite` (sem Bluesoft e sem regras fixas de
 * palavras-chave):
 *
 * - Envia a descrição + metadados compostos para `suggestCurationWithGemini` (1 produto por chamada).
 * - Passa toda saída pelo normalizador canônico obrigatório (`normalizeCanonicalAiClassificationOutput`).
 * - Se a IA fechar os 5 níveis canônicos válidos -> `layer1_gemini_ai` (`resolved: true`).
 * - Se a IA falhar ou não encontrar classificação segura -> `layer3_human_curation`
 *   (`needs_curation: true`, campos vazios `''`, nunca `Outros` nem `curadoria.*`).
 */
export async function classifyItemWithMotor2ACascade(
  item: Motor2ACascadeItemInput,
  options: Motor2ACascadeOptions = {},
): Promise<Motor2ACascadeResult> {
  const subMap = options.subcategoriesByMacro ?? buildSubcategoriesByMacroMap();
  const validLocations =
    options.validLocations && options.validLocations.length > 0
      ? options.validLocations
      : OFFICIAL_STORAGE_LOCATIONS;

  const aiEnabled = options.enableAi ?? options.enableAiFallback ?? true;
  const { aiInput, intactDescription, normalizedDescription } = buildAiInputForItem(
    item,
    subMap,
    validLocations,
    options.existingProductTypeKeys,
    options.activeTaxonomyNodes,
    options.enforceActiveWhitelist,
  );

  const scopeGate = evaluateSupermarketScopeGate({
    ncm: item.ncm ?? null,
    description: intactDescription,
    commercialName: item.nome ?? null,
    storeCategoryPath: item.gpc ?? null,
  });
  if (!scopeGate.in_scope) {
    return {
      ...buildLayer3HumanCurationResult(normalizedDescription, {
        item,
        notes: [
          `Bloqueado pelo Portão de Escopo NCM/Domínio (${scopeGate.reason_code}): ${scopeGate.reason ?? ''}`,
        ],
      }),
      needs_curation: false,
      taxonomy_source: 'out_of_scope_gate',
    };
  }

  if (!aiEnabled) {
    return buildLayer3HumanCurationResult(normalizedDescription, {
      item,
      aiError: 'Classificação por IA desabilitada.',
    });
  }

  let aiError: string | undefined;
  const aiSuggester: CurationAiSuggestLike =
    options.aiSuggester ??
    (options.aiBatchSuggester
      ? async (singleInput) => {
          const batchRes = await options.aiBatchSuggester!([singleInput]);
          if (batchRes.batchError) {
            throw new Error(batchRes.batchError);
          }
          const singleRes = batchRes.resultsById.get(singleInput.id);
          if (!singleRes) {
            const perItemErr = batchRes.errorsById?.get(singleInput.id);
            if (perItemErr) {
              throw new Error(perItemErr);
            }
            return {
              categoria_macro: '',
              subcategoria: '',
              produto_generico: '',
              product_type_key: '',
              product_type_label: '',
              onde_guardamos_efetivo: '',
              model: batchRes.model || CURATION_GEMINI_MODEL,
              source: 'gemini',
            };
          }
          return singleRes;
        }
      : (inp) => suggestCurationWithGemini(inp, { envSource: options.envSource }));

  try {
    const rawSuggestion = await aiSuggester(aiInput);

    if (!rawSuggestion || rawSuggestion.source === 'motor_2a_fallback') {
      aiError = rawSuggestion?.fallback_reason || 'GEMINI_UNAVAILABLE';
      return buildLayer3HumanCurationResult(normalizedDescription, { item, aiError });
    }

    if (rawSuggestion.out_of_scope === true) {
      return {
        ...buildLayer3HumanCurationResult(normalizedDescription, {
          item,
          ...(rawSuggestion.clean_display_name
            ? { cleanDisplayName: rawSuggestion.clean_display_name }
            : {}),
          notes: [
            rawSuggestion.justificativa ||
              'Item classificado como fora do escopo de supermercado (out_of_scope).',
          ],
        }),
        needs_curation: false,
        taxonomy_source: 'out_of_scope_gate',
      };
    }

    const layer1Result = buildLayer1AiResult(
      rawSuggestion,
      aiInput,
      item,
      intactDescription,
      normalizedDescription,
      subMap,
    );
    if (layer1Result) {
      return layer1Result;
    }

    return buildLayer3HumanCurationResult(normalizedDescription, {
      item,
      ...(rawSuggestion.clean_display_name
        ? { cleanDisplayName: rawSuggestion.clean_display_name }
        : {}),
      notes: [
        `IA (${rawSuggestion.model || CURATION_GEMINI_MODEL}) não encontrou classificação definitiva segura.`,
      ],
    });
  } catch (error) {
    aiError =
      error instanceof Error && error.message.trim().length > 0
        ? error.message.trim()
        : formatGeminiSdkErrorReason(error);
    return buildLayer3HumanCurationResult(normalizedDescription, { item, aiError });
  }
}

/**
 * Classificação em lote com isolamento estrito por item (sem "tudo ou nada"):
 * - NUNCA envia múltiplos produtos em um único array JSON onde um erro invalida o lote inteiro.
 * - Usa a mesma função única de classificação individual (`classifyItemWithMotor2ACascade` /
 *   `suggestCurationWithGemini` com `gemini-3.5-flash-lite`) em fila com concorrência controlada
 *   (3 a 5 chamadas simultâneas via `Promise.allSettled`, padrão 4).
 * - Contabiliza cada sucesso e cada erro isoladamente sem interromper os demais itens do lote.
 */
export async function classifyBatchWithMotor2ACascade<T extends Motor2ACascadeItemInput>(
  items: ReadonlyArray<T>,
  options: Motor2ACascadeOptions & {
    batchSize?: number;
    concurrency?: number;
    maxAiCalls?: number;
    aiDelayMs?: number;
  } = {},
): Promise<Array<{ item: T; result: Motor2ACascadeResult }>> {
  if (items.length === 0) {
    return [];
  }

  const subMap = options.subcategoriesByMacro ?? buildSubcategoriesByMacroMap();
  const validLocations =
    options.validLocations && options.validLocations.length > 0
      ? options.validLocations
      : OFFICIAL_STORAGE_LOCATIONS;

  const aiEnabled = options.enableAi ?? options.enableAiFallback ?? true;
  const results = new Array<{ item: T; result: Motor2ACascadeResult }>(items.length);

  if (!aiEnabled) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const built = buildAiInputForItem(item, subMap, validLocations);
      results[i] = {
        item,
        result: buildLayer3HumanCurationResult(built.normalizedDescription, {
          aiError: 'Classificação por IA desabilitada.',
        }),
      };
    }
    return results;
  }

  const concurrency = Math.max(
    1,
    Math.min(
      CURATION_GEMINI_MAX_CONCURRENCY,
      Math.floor(options.concurrency ?? CURATION_GEMINI_DEFAULT_CONCURRENCY),
    ),
  );
  const maxAiCalls = Math.max(0, Math.min(500, Math.floor(options.maxAiCalls ?? items.length)));
  const hasInjectedAi = Boolean(options.aiSuggester || options.aiBatchSuggester);
  const aiDelayMs =
    options.aiDelayMs !== undefined
      ? Math.max(0, Math.floor(options.aiDelayMs))
      : hasInjectedAi
        ? 0
        : 80;

  let waveCount = 0;
  for (let start = 0; start < items.length; start += concurrency) {
    if (waveCount > 0 && aiDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, aiDelayMs));
    }
    waveCount += 1;

    const waveSlice = items.slice(start, start + concurrency);
    const settled = await Promise.allSettled(
      waveSlice.map(async (item, localIdx) => {
        const globalIdx = start + localIdx;
        if (globalIdx >= maxAiCalls) {
          const built = buildAiInputForItem(item, subMap, validLocations);
          return buildLayer3HumanCurationResult(built.normalizedDescription, {
            aiError: 'Limite de chamadas à IA atingido para o lote.',
          });
        }

        return classifyItemWithMotor2ACascade(item, {
          ...options,
          subcategoriesByMacro: subMap,
          validLocations,
          enableAi: true,
        });
      }),
    );

    for (let localIdx = 0; localIdx < settled.length; localIdx += 1) {
      const globalIdx = start + localIdx;
      const item = waveSlice[localIdx]!;
      const outcome = settled[localIdx]!;

      if (outcome.status === 'fulfilled') {
        results[globalIdx] = {
          item,
          result: outcome.value,
        };
      } else {
        const built = buildAiInputForItem(item, subMap, validLocations);
        const errMsg =
          outcome.reason instanceof Error && outcome.reason.message.trim().length > 0
            ? outcome.reason.message.trim()
            : formatGeminiSdkErrorReason(outcome.reason);
        results[globalIdx] = {
          item,
          result: buildLayer3HumanCurationResult(built.normalizedDescription, {
            aiError: errMsg,
          }),
        };
      }
    }
  }

  return results;
}

export interface Motor2APostClassificationPropagationOptions {
  /** IDs de documentos em `global_products_catalog` realmente gravados. */
  updatedCatalogIds: ReadonlyArray<string>;
  /** Se true, bloqueia qualquer propagação para usuários. */
  dryRun: boolean;
  /** Store opcional de propagação (padrão: FirestoreCatalogPropagationStore). */
  store?: CatalogPropagationStore;
  /** Data de referência ISO opcional para cálculo de ciclos Motor 3.0. */
  referenceDate?: string;
}

/**
 * Conecta o resultado real do Motor 2A ao serviço de propagação de catálogo:
 * - Nunca dispara em modo simulação (`dryRun === true`).
 * - Quando `updatedCatalogIds` está vazio, retorna resumo no-op sem consultar usuários.
 * - Propaga estritamente os `catalogIds` alterados para `users/{uid}/itens_expandidos`
 *   e recalcula ciclos afetados respeitando `users/{uid}/preferencias_itens`.
 */
export async function propagateCatalogChangesAfterMotor2A(
  options: Motor2APostClassificationPropagationOptions,
): Promise<CatalogPropagationSummary> {
  const uniqueIds = Array.from(
    new Set(
      options.updatedCatalogIds
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  );

  if (options.dryRun === true) {
    return propagateCatalogChangesToUsers({
      catalogIds: uniqueIds,
      dryRun: true,
      store: options.store,
      referenceDate: options.referenceDate,
    });
  }

  if (uniqueIds.length === 0) {
    return {
      executed: false,
      skipped_dry_run: false,
      mode: 'targeted',
      catalog_ids_requested: 0,
      catalog_docs_loaded: 0,
      valid_catalog_docs: 0,
      users_scanned: 0,
      users_synced: 0,
      expanded_items_scanned: 0,
      expanded_items_updated: 0,
      user_overrides_preserved: 0,
      cycles_recalculated: 0,
      batches_committed: 0,
      operations_committed: 0,
      affected_product_type_keys: [],
      users: [],
      warnings: [],
      duration_ms: 0,
    };
  }

  return propagateCatalogChangesToUsers({
    catalogIds: uniqueIds,
    dryRun: false,
    store: options.store,
    referenceDate: options.referenceDate,
  });
}
