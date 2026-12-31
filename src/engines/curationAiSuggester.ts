import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  CategoriaMacro,
  CategoriaMacroOrPending,
  OndeGuardamosEfetivo,
  OndeGuardamosOrPending,
} from '../types/index.ts';
import {
  buildCanonicalProductTypeKey,
  isValidCanonicalProductTypeKey,
  LEGACY_GENERIC_SPECIALIZED_KEYS,
  normalizeCanonicalStorageLocation,
  normalizeUnifiedSubcategory,
  OBSOLETE_TAXONOMY_KEYS,
  OFFICIAL_SPECIALIZED_TAXONOMY_NODES,
  resolveObsoleteTaxonomyMergeTarget,
  sanitizeCanonicalGenericName,
  stripRetailerBreadcrumbForSignal,
} from './canonicalTaxonomy.ts';
import { isNumericOnlyOrGtinText, stripDiacritics } from './ingestion.ts';
import { normalizeBrand, stripImproperUnitSuffix } from './catalogSanitization.ts';
import {
  buildSubcategoriesByMacroMap,
  canonicalizeHomeStorageLocation,
  classifyItemToMasterTaxonomy,
  hasExplicitAlcoholFreeEvidence,
  hasExplicitEnergyDrinkEvidence,
  hasExplicitProteinBeverageEvidence,
  isAlcoholFreeTaxonomyKey,
  isEnergyDrinkTaxonomyKey,
  isIsotonicTaxonomyKey,
  isLegacyTaxonomyValue,
  isProteinBeverageTaxonomyKey,
  normalizeCanonicalAiClassificationOutput,
  OFFICIAL_CATEGORIA_MACRO_LIST,
  OFFICIAL_STORAGE_LOCATIONS,
  resolveAlcoholicFallbackTaxonomyNode,
  resolveOfficialCategoriaMacroStrict,
  resolveProteinBeverageTaxonomyNode,
  stripHallucinatedAlcoholFreeTokens,
} from './taxonomy.ts';
import {
  evaluateSupermarketScopeGate,
  hasDishwasherMachineOrSolidSignal,
  hasManualLiquidSinkDetergentSignal,
  isDishwasherMachineTaxonomyKey,
  isLiquidSinkDetergentTaxonomyKey,
} from './catalogQualityGates.ts';
import {
  DEFAULT_CORE_CURATION_SYSTEM_INSTRUCTION,
  renderPromptTemplate,
  resolveActivePrompt,
} from '../services/promptRegistryService.ts';

export const CURATION_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const CURATION_GEMINI_TIMEOUT_MS = 15_000;
export const CURATION_GEMINI_MIN_BATCH_SIZE = 5;
export const CURATION_GEMINI_MAX_BATCH_SIZE = 10;
export const CURATION_GEMINI_BATCH_SIZE = 8;
export const CURATION_GEMINI_BATCH_TIMEOUT_MS = 25_000;
export const CURATION_GEMINI_MIN_CONCURRENCY = 3;
export const CURATION_GEMINI_MAX_CONCURRENCY = 5;
export const CURATION_GEMINI_DEFAULT_CONCURRENCY = 4;
export const CURATION_GEMINI_MAX_RETRIES = 2;
export const CURATION_GEMINI_RETRY_BASE_MS = 400;

export interface ActiveTaxonomyWhitelistNode {
  product_type_key: string;
  categoria_macro: string;
  subcategoria: string;
  produto_generico: string;
  product_type_label?: string;
  onde_guardamos_efetivo: string;
  default_basal_days?: number;
  active?: boolean;
}

export interface CurationSuggestInput {
  id: string;
  nome?: string;
  descricao?: string;
  descricao_original?: string | null;
  ean?: string | null;
  marca?: string | null;
  tamanho?: string | null;
  ncm?: string | null;
  gpc?: string | null;
  categoria_macro?: string | null;
  subcategoria?: string | null;
  product_type_key?: string | null;
  onde_guardamos_efetivo?: string | null;
  subcategoriesByMacro: Record<CategoriaMacro, string[]>;
  validLocations?: ReadonlyArray<string>;
  /** Lista de `product_type_key` já existentes em `global_products_catalog` para reuso sem sinônimos. */
  existingProductTypeKeys?: ReadonlyArray<string>;
  /** Whitelist oficial de nós ativos de `product_taxonomy`. Quando fornecida e não vazia, a IA só pode retornar chaves presentes nesta tabela. */
  activeTaxonomyNodes?: ReadonlyArray<ActiveTaxonomyWhitelistNode>;
  /** Padrão true quando `activeTaxonomyNodes` possui nós ativos; proíbe criação automática de chaves fora da whitelist. */
  enforceActiveWhitelist?: boolean;
}

export interface CompositeClassificationContext {
  primaryDescription: string;
  usedMetadataFallback: boolean;
  descricao: string | null;
  descricaoOriginal: string | null;
  marca: string | null;
  gpcHint: string | null;
  tamanho: string | null;
  ncm: string | null;
  ean: string | null;
  promptText: string;
}

export interface CurationAiSuggestion {
  categoria_macro: CategoriaMacroOrPending;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  onde_guardamos_efetivo: OndeGuardamosOrPending;
  clean_display_name?: string;
  justificativa?: string;
  out_of_scope?: boolean;
  needs_review?: boolean;
  confidence?: number;
  model: string;
  source?: 'gemini' | 'motor_2a_fallback' | 'deterministic_scope_gate';
  fallback_reason?: string;
}

export class CurationAiError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = 'CurationAiError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type CurationAiSuggestFn = (input: CurationSuggestInput) => Promise<CurationAiSuggestion>;

export interface CurationAiBatchResult {
  resultsById: Map<string, CurationAiSuggestion | null>;
  errorsById?: Map<string, string>;
  succeededCount?: number;
  failedCount?: number;
  model: string;
  batchError?: string;
}

export type CurationAiBatchSuggestFn = (
  inputs: ReadonlyArray<CurationSuggestInput>,
) => Promise<CurationAiBatchResult>;

export type GeminiAuthMode = 'vertex_express' | 'gemini_api' | 'unconfigured';

export interface GeminiServerConfig {
  configured: boolean;
  apiKey: string | null;
  envVar: 'GEMINI_API_KEY' | 'GOOGLE_API_KEY' | null;
  mode: GeminiAuthMode;
  modeLabel: string;
  model: string;
  keySuffix: string | null;
  statusLabel: string;
}

export interface GeminiServerStatusPublic {
  configured: boolean;
  env_var: 'GEMINI_API_KEY' | 'GOOGLE_API_KEY' | null;
  mode: GeminiAuthMode;
  mode_label: string;
  model: string;
  key_suffix: string | null;
  status_label: string;
}

export interface GeminiClientInitOptions {
  apiKey: string;
  vertexai?: boolean;
  httpOptions: {
    headers: {
      'User-Agent': string;
    };
  };
}

/**
 * Resolve a configuração da chave Gemini no servidor lendo `GEMINI_API_KEY`
 * (com fallback apenas para `GOOGLE_API_KEY`) e detectando automaticamente:
 * - Chaves `AQ.*` -> Vertex Express (`new GoogleGenAI({ vertexai: true, apiKey })`)
 * - Chaves `AIza*` (ou demais) -> Gemini API padrão (`new GoogleGenAI({ apiKey })`)
 */
export function resolveGeminiServerConfig(
  envSource: NodeJS.ProcessEnv = process.env,
): GeminiServerConfig {
  const primaryKey = (envSource.GEMINI_API_KEY ?? '').trim();
  const fallbackKey = (envSource.GOOGLE_API_KEY ?? '').trim();

  let apiKey = '';
  let envVar: 'GEMINI_API_KEY' | 'GOOGLE_API_KEY' | null = null;
  if (primaryKey.length > 0) {
    apiKey = primaryKey;
    envVar = 'GEMINI_API_KEY';
  } else if (fallbackKey.length > 0) {
    apiKey = fallbackKey;
    envVar = 'GOOGLE_API_KEY';
  }

  if (!apiKey || !envVar) {
    return {
      configured: false,
      apiKey: null,
      envVar: null,
      mode: 'unconfigured',
      modeLabel: 'Não configurada',
      model: CURATION_GEMINI_MODEL,
      keySuffix: null,
      statusLabel: 'GEMINI_API_KEY não configurada no servidor',
    };
  }

  const isVertexExpressKey = apiKey.startsWith('AQ.');
  const mode: GeminiAuthMode = isVertexExpressKey ? 'vertex_express' : 'gemini_api';
  const modeLabel = isVertexExpressKey ? 'Vertex Express (AQ.*)' : 'Gemini API';
  const keySuffix = apiKey.length >= 4 ? apiKey.slice(-4) : apiKey;
  const statusLabel = `${envVar} ativa · ${modeLabel} · final ...${keySuffix}`;

  return {
    configured: true,
    apiKey,
    envVar,
    mode,
    modeLabel,
    model: CURATION_GEMINI_MODEL,
    keySuffix,
    statusLabel,
  };
}

/**
 * Retorna apenas metadados seguros e mascarados sobre a chave Gemini ativa no servidor,
 * nunca expondo a chave bruta em respostas HTTP ou UI.
 */
export function getGeminiServerStatus(
  envSource: NodeJS.ProcessEnv = process.env,
): GeminiServerStatusPublic {
  const config = resolveGeminiServerConfig(envSource);
  return {
    configured: config.configured,
    env_var: config.envVar,
    mode: config.mode,
    mode_label: config.modeLabel,
    model: config.model,
    key_suffix: config.keySuffix,
    status_label: config.statusLabel,
  };
}

/**
 * Monta as opções oficiais do SDK `@google/genai`:
 * - Se a chave começar com `AQ.` (Vertex Express) e `forceStandardApi` não estiver ativo,
 *   retorna `{ vertexai: true, apiKey, httpOptions }`.
 * - Se começar com `AIza*` (ou no fallback padrão), retorna `{ apiKey, httpOptions }`.
 */
export function buildGeminiClientOptions(
  envSource: NodeJS.ProcessEnv = process.env,
  options?: { forceStandardApi?: boolean },
): GeminiClientInitOptions | null {
  const config = resolveGeminiServerConfig(envSource);
  if (!config.configured || !config.apiKey) {
    return null;
  }
  const useVertexExpress = config.apiKey.startsWith('AQ.') && !options?.forceStandardApi;
  if (useVertexExpress) {
    return {
      vertexai: true,
      apiKey: config.apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    };
  }
  return {
    apiKey: config.apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  };
}

const sharedClients = new Map<string, GoogleGenAI>();
const vertexExpressRejectedKeys = new Set<string>();

export function resetVertexRejectedKeysForTests(): void {
  vertexExpressRejectedKeys.clear();
  sharedClients.clear();
}

function getGeminiClient(
  envSource: NodeJS.ProcessEnv = process.env,
  options?: { forceStandardApi?: boolean },
): { client: GoogleGenAI; config: GeminiServerConfig; usesVertexExpress: boolean } | null {
  const config = resolveGeminiServerConfig(envSource);
  if (!config.configured || !config.apiKey) {
    return null;
  }
  const forceStandard =
    options?.forceStandardApi === true || vertexExpressRejectedKeys.has(config.apiKey);
  const clientOptions = buildGeminiClientOptions(envSource, {
    forceStandardApi: forceStandard,
  });
  if (!clientOptions) {
    return null;
  }
  const usesVertexExpress = clientOptions.vertexai === true;
  const cacheKey = `${usesVertexExpress ? 'vertex' : 'standard'}:${config.apiKey}`;
  let client = sharedClients.get(cacheKey);
  if (!client) {
    // Em modo Gemini API padrão, força `vertexai: false` explicitamente para impedir que
    // `GOOGLE_GENAI_USE_VERTEXAI=true` no ambiente redirecione para `aiplatform.googleapis.com` (403).
    client = new GoogleGenAI(
      usesVertexExpress ? clientOptions : { ...clientOptions, vertexai: false },
    );
    sharedClients.set(cacheKey, client);
  }
  return { client, config, usesVertexExpress };
}

/**
 * Executor compartilhado e autenticado do cliente Gemini API no Recompra Core:
 * - Usa o cliente Gemini configurado (`GEMINI_API_KEY` / `GOOGLE_API_KEY`) com `vertexai: false`
 *   em modo Gemini API padrão (evitando chamadas bloqueadas a `aiplatform.googleapis.com`).
 * - Caso a chave seja `AQ.*` e `aiplatform.googleapis.com` retorne `401/403/404` (`PERMISSION_DENIED`),
 *   memoriza a rejeição em processo e faz fallback imediato para a Gemini Developer API padrão.
 */
export async function executeWithConfiguredGeminiClient<T>(
  operation: (client: GoogleGenAI, meta: { config: GeminiServerConfig; usedStandardFallback: boolean }) => Promise<T>,
  options?: {
    envSource?: NodeJS.ProcessEnv;
    forceStandardApi?: boolean;
  },
): Promise<{ configured: false } | { configured: true; value: T; usedStandardFallback: boolean }> {
  const primary = getGeminiClient(options?.envSource, {
    forceStandardApi: options?.forceStandardApi,
  });
  if (!primary || !primary.config.apiKey) {
    return { configured: false };
  }

  try {
    const value = await operation(primary.client, {
      config: primary.config,
      usedStandardFallback: !primary.usesVertexExpress && primary.config.apiKey.startsWith('AQ.'),
    });
    return {
      configured: true,
      value,
      usedStandardFallback: !primary.usesVertexExpress && primary.config.apiKey.startsWith('AQ.'),
    };
  } catch (primaryError) {
    if (primary.usesVertexExpress && isVertexAuthOrEndpointError(primaryError)) {
      vertexExpressRejectedKeys.add(primary.config.apiKey);
      const standardFallback = getGeminiClient(options?.envSource, {
        forceStandardApi: true,
      });
      if (standardFallback) {
        const value = await operation(standardFallback.client, {
          config: standardFallback.config,
          usedStandardFallback: true,
        });
        return {
          configured: true,
          value,
          usedStandardFallback: true,
        };
      }
    }
    throw primaryError;
  }
}

function slugifySegment(value: string): string {
  return stripDiacritics(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
}

function normalizeLookup(value: string): string {
  return stripDiacritics(value)
    .replace(/\s*\(legado\)\s*$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeSubcategoriesMap(
  rawMap?: Partial<Record<string, ReadonlyArray<string>>>,
): Record<CategoriaMacro, string[]> {
  const extraEntries: Array<{ categoria_macro: string; subcategoria: string }> = [];
  if (rawMap) {
    for (const [macro, subs] of Object.entries(rawMap)) {
      if (!Array.isArray(subs)) continue;
      for (const sub of subs) {
        if (typeof sub === 'string' && !isLegacyTaxonomyValue(sub)) {
          extraEntries.push({ categoria_macro: macro, subcategoria: sub });
        }
      }
    }
  }
  return buildSubcategoriesByMacroMap(extraEntries);
}

function matchOfficialMacroFlexible(raw: string): CategoriaMacro | null {
  return resolveOfficialCategoriaMacroStrict(raw);
}

const STOP_WORDS = new Set(['e', 'de', 'da', 'do', 'das', 'dos', 'para', 'com', 'em', 'a', 'o']);

function tokenizeMeaningful(value: string): string[] {
  return normalizeLookup(value)
    .split(' ')
    .filter((token) => token.length >= 3 && !STOP_WORDS.has(token));
}

function matchAllowedSubcategoryFlexible(
  rawSub: string,
  allowedForMacro: ReadonlyArray<string>,
): string | null {
  if (allowedForMacro.length === 0 || !rawSub || isLegacyTaxonomyValue(rawSub)) {
    return null;
  }

  const directNorm = normalizeLookup(rawSub);
  if (!directNorm) return null;

  // 1. Match exato (case/acento-insensível)
  for (const candidate of allowedForMacro) {
    if (normalizeLookup(candidate) === directNorm) {
      return candidate;
    }
  }

  // 2. Match via normalização unificada de subcategorias
  const unified = normalizeUnifiedSubcategory(rawSub);
  const unifiedNorm = normalizeLookup(unified);
  for (const candidate of allowedForMacro) {
    if (normalizeLookup(candidate) === unifiedNorm) {
      return candidate;
    }
  }

  // 3. Match flexível por inclusão / sobreposição de tokens significativos
  const rawTokens = tokenizeMeaningful(rawSub);
  let bestCandidate: string | null = null;
  let bestScore = 0;

  for (const candidate of allowedForMacro) {
    const candNorm = normalizeLookup(candidate);
    if (candNorm.includes(directNorm) || directNorm.includes(candNorm)) {
      return candidate;
    }

    const candTokens = tokenizeMeaningful(candidate);
    if (rawTokens.length === 0 || candTokens.length === 0) continue;

    let overlap = 0;
    for (const rt of rawTokens) {
      if (candTokens.some((ct) => ct === rt || ct.startsWith(rt) || rt.startsWith(ct))) {
        overlap += 1;
      }
    }
    if (overlap > bestScore) {
      bestScore = overlap;
      bestCandidate = candidate;
    }
  }

  return bestScore > 0 ? bestCandidate : null;
}

function matchAllowedStorageLocationFlexible(
  rawLocation: string,
  macro: CategoriaMacro,
  descricao: string,
  _allowedLocations?: ReadonlyArray<string>,
): OndeGuardamosEfetivo {
  const canonical = canonicalizeHomeStorageLocation(rawLocation, {
    categoria_macro: macro,
    descricao,
  });
  if (canonical) {
    return canonical;
  }

  return normalizeCanonicalStorageLocation(rawLocation, {
    categoria_macro: macro,
    descricao,
  });
}

/**
 * Constrói uma sugestão 100% determinística via Motor 2A (`classifyItemToMasterTaxonomy`)
 * respeitando estritamente a Taxonomia Mestre e ignorando valores legados.
 */
export function buildMotor2AFallbackSuggestion(
  input: CurationSuggestInput,
  fallbackReason?: string,
): CurationAiSuggestion {
  const cleanSubcategoriesByMacro = sanitizeSubcategoriesMap(input.subcategoriesByMacro);
  const motor2a = classifyItemToMasterTaxonomy({
    id: input.id,
    nome: input.nome,
    descricao: input.descricao,
    ean: input.ean,
    marca: input.marca,
    ncm: input.ncm,
    gpc: input.gpc,
    subcategoriesByMacro: cleanSubcategoriesByMacro,
    validLocations: input.validLocations,
  });

  const reasonPrefix = fallbackReason ? `${fallbackReason} ` : '';
  const summaryLabel =
    motor2a.categoria_macro && motor2a.subcategoria
      ? `Classificação preenchida automaticamente pelo Motor 2A (${motor2a.categoria_macro} > ${motor2a.subcategoria}).`
      : 'Item mantido pendente de curadoria humana (sem classificação segura no Motor 2A).';

  const cleanDisplayName = sanitizeCleanDisplayName(
    input.descricao ?? input.descricao_original ?? input.nome,
    { ean: input.ean },
  );

  return {
    categoria_macro: motor2a.categoria_macro,
    subcategoria: motor2a.subcategoria,
    produto_generico: motor2a.produto_generico,
    product_type_key: motor2a.product_type_key,
    product_type_label: motor2a.product_type_label,
    onde_guardamos_efetivo: motor2a.onde_guardamos_efetivo,
    ...(cleanDisplayName ? { clean_display_name: cleanDisplayName } : {}),
    justificativa: `${reasonPrefix}${summaryLabel}`.slice(0, 500),
    model: 'motor-2a-fallback',
    source: 'motor_2a_fallback',
    ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
  };
}

/**
 * Normaliza a sugestão bruta da IA contra a Taxonomia Mestre com match flexível
 * (case/acento-insensível). Jamais emite `Outros` nem `curadoria.*`: se a IA não
 * classificar com segurança em uma das 11 categorias do Mobile, faz fallback para o
 * Motor 2A ou mantém pendente com campos vazios.
 */
export function constrainAiCurationSuggestion(
  raw: Record<string, unknown>,
  input: CurationSuggestInput,
  model = CURATION_GEMINI_MODEL,
): CurationAiSuggestion {
  const cleanSubcategoriesByMacro = sanitizeSubcategoriesMap(input.subcategoriesByMacro);
  const motor2a = classifyItemToMasterTaxonomy({
    id: input.id,
    nome: input.nome,
    descricao: input.descricao,
    ean: input.ean,
    marca: input.marca,
    ncm: input.ncm,
    gpc: input.gpc,
    subcategoriesByMacro: cleanSubcategoriesByMacro,
    validLocations: input.validLocations,
  });

  const macroRaw = typeof raw.categoria_macro === 'string' ? raw.categoria_macro.trim() : '';
  const matchedMacro = matchOfficialMacroFlexible(macroRaw);

  const usedMotor2aMacroFallback = !matchedMacro;
  const resolvedMacro: CategoriaMacro | null = matchedMacro ?? (motor2a.categoria_macro || null);

  if (!resolvedMacro) {
    return {
      categoria_macro: '',
      subcategoria: '',
      produto_generico: '',
      product_type_key: '',
      product_type_label: '',
      onde_guardamos_efetivo: '',
      justificativa:
        'A IA não identificou uma das 11 categorias oficiais; item mantido pendente de curadoria humana.',
      model: 'motor-2a-fallback',
      source: 'motor_2a_fallback',
    };
  }

  const allowedSubs =
    cleanSubcategoriesByMacro[resolvedMacro] ??
    buildSubcategoriesByMacroMap()[resolvedMacro];

  const subRaw = typeof raw.subcategoria === 'string' ? raw.subcategoria.trim() : '';
  const matchedSub = usedMotor2aMacroFallback
    ? null
    : matchAllowedSubcategoryFlexible(subRaw, allowedSubs);

  const subcategoria =
    matchedSub ??
    (motor2a.categoria_macro === resolvedMacro && allowedSubs.includes(motor2a.subcategoria)
      ? motor2a.subcategoria
      : (allowedSubs[0] ?? ''));

  const rawGeneric =
    typeof raw.produto_generico === 'string' ? raw.produto_generico.trim() : '';
  const sanitizedAiGeneric = !usedMotor2aMacroFallback
    ? sanitizeCanonicalGenericName(rawGeneric)
    : null;
  const produtoGenerico =
    sanitizedAiGeneric ??
    sanitizeCanonicalGenericName(motor2a.produto_generico) ??
    '';

  // Regra estrutural: `product_type_label` sempre igual ao `produto_generico` canônico (1–3 palavras)
  let finalMacro: CategoriaMacro = resolvedMacro;
  let finalSubcategoria = subcategoria;
  let finalProdutoGenerico = produtoGenerico;
  let productTypeLabel = produtoGenerico;

  // Regra estrutural: `product_type_key` no formato `subcategoria_slug__produto_generico_slug`
  // (jamais `outros.*`, `curadoria.*` ou trilha de varejista).
  let productTypeKey =
    finalSubcategoria && finalProdutoGenerico
      ? buildCanonicalProductTypeKey(finalSubcategoria, finalProdutoGenerico)
      : '';

  // Redireciona automaticamente nós obsoletos/duplicados para seu destino canônico oficial
  const obsoleteMergeTarget = resolveObsoleteTaxonomyMergeTarget(productTypeKey);
  if (obsoleteMergeTarget) {
    finalMacro = obsoleteMergeTarget.categoria_macro;
    finalSubcategoria = obsoleteMergeTarget.subcategoria;
    finalProdutoGenerico = obsoleteMergeTarget.produto_generico;
    productTypeLabel = obsoleteMergeTarget.product_type_label;
    productTypeKey = obsoleteMergeTarget.product_type_key;
  }

  if (
    !finalSubcategoria ||
    !finalProdutoGenerico ||
    !isValidCanonicalProductTypeKey(productTypeKey)
  ) {
    return {
      categoria_macro: '',
      subcategoria: '',
      produto_generico: '',
      product_type_key: '',
      product_type_label: '',
      onde_guardamos_efetivo: '',
      justificativa:
        'Resposta incompleta para compor a chave canônica; item mantido pendente de curadoria humana.',
      model: 'motor-2a-fallback',
      source: 'motor_2a_fallback',
    };
  }

  const evidenceTexts = [
    input.descricao_original,
    input.descricao,
    input.nome,
    input.tamanho,
  ];
  if (
    isAlcoholFreeTaxonomyKey(productTypeKey) &&
    !hasExplicitAlcoholFreeEvidence(evidenceTexts)
  ) {
    const alcoholicFallback = resolveAlcoholicFallbackTaxonomyNode({
      currentKey: productTypeKey,
      evidenceTexts,
    });
    if (alcoholicFallback) {
      finalMacro = alcoholicFallback.categoria_macro;
      finalSubcategoria = alcoholicFallback.subcategoria;
      finalProdutoGenerico = alcoholicFallback.produto_generico;
      productTypeLabel = alcoholicFallback.product_type_label;
      productTypeKey = alcoholicFallback.product_type_key;
    } else {
      return {
        categoria_macro: '',
        subcategoria: '',
        produto_generico: '',
        product_type_key: '',
        product_type_label: '',
        onde_guardamos_efetivo: '',
        justificativa:
          'Classificação *_sem_alcool bloqueada por ausência de evidência explícita de ausência de álcool; item mantido para curadoria.',
        model: 'motor-2a-fallback',
        source: 'motor_2a_fallback',
      };
    }
  }

  const evidenceJoined = evidenceTexts.filter(Boolean).join(' ');
  if (
    isLiquidSinkDetergentTaxonomyKey(productTypeKey) &&
    hasDishwasherMachineOrSolidSignal(evidenceJoined)
  ) {
    finalMacro = 'Limpeza e lavanderia';
    finalSubcategoria = 'Lava-Louças';
    finalProdutoGenerico = 'Detergente para Máquina de Lavar Louças';
    productTypeLabel = 'Detergente para Máquina de Lavar Louças';
    productTypeKey = 'lava_loucas__detergente_para_maquina_de_lavar_loucas';
  } else if (
    isDishwasherMachineTaxonomyKey(productTypeKey) &&
    hasManualLiquidSinkDetergentSignal(evidenceJoined)
  ) {
    finalMacro = 'Limpeza e lavanderia';
    finalSubcategoria = 'Lava-Louças';
    finalProdutoGenerico = 'Detergente Líquido';
    productTypeLabel = 'Detergente Líquido';
    productTypeKey = 'lava_loucas__detergente_liquido';
  }

  if (
    isIsotonicTaxonomyKey(productTypeKey) &&
    hasExplicitProteinBeverageEvidence(evidenceTexts)
  ) {
    const proteinNode = resolveProteinBeverageTaxonomyNode();
    finalMacro = proteinNode.categoria_macro;
    finalSubcategoria = proteinNode.subcategoria;
    finalProdutoGenerico = proteinNode.produto_generico;
    productTypeLabel = proteinNode.product_type_label;
    productTypeKey = proteinNode.product_type_key;
  }

  const rawLocation =
    typeof raw.onde_guardamos_efetivo === 'string' ? raw.onde_guardamos_efetivo.trim() : '';
  const descContext = input.descricao ?? input.nome ?? input.id;
  const ondeGuardamosEfetivo = usedMotor2aMacroFallback
    ? motor2a.onde_guardamos_efetivo
    : matchAllowedStorageLocationFlexible(
        rawLocation,
        finalMacro,
        descContext,
        input.validLocations,
      );

  const rawJustificativa =
    typeof raw.justificativa === 'string' && raw.justificativa.trim().length > 0
      ? raw.justificativa.trim().slice(0, 240)
      : undefined;

  const justificativa = usedMotor2aMacroFallback
    ? `Resposta da IA normalizada via Motor 2A (${finalMacro} > ${finalSubcategoria}).`
    : rawJustificativa;

  const cleanDisplayName = sanitizeCleanDisplayName(raw.clean_display_name, {
    ean: input.ean,
    sourceTexts: evidenceTexts,
  });

  return {
    categoria_macro: finalMacro,
    subcategoria: finalSubcategoria,
    produto_generico: finalProdutoGenerico,
    product_type_key: productTypeKey,
    product_type_label: productTypeLabel,
    onde_guardamos_efetivo: ondeGuardamosEfetivo === 'Outro' ? '' : ondeGuardamosEfetivo,
    ...(cleanDisplayName ? { clean_display_name: cleanDisplayName } : {}),
    ...(justificativa ? { justificativa } : {}),
    model: usedMotor2aMacroFallback ? 'motor-2a-fallback' : model,
    source: usedMotor2aMacroFallback ? 'motor_2a_fallback' : 'gemini',
  };
}

export function buildActiveTaxonomyLookupMap(
  nodes?: ReadonlyArray<ActiveTaxonomyWhitelistNode>,
): Map<string, ActiveTaxonomyWhitelistNode> {
  const map = new Map<string, ActiveTaxonomyWhitelistNode>();
  if (!nodes || nodes.length === 0) return map;
  for (const node of nodes) {
    if (node.active === false) continue;
    const key = typeof node.product_type_key === 'string' ? node.product_type_key.trim().toLowerCase() : '';
    if (!key) continue;
    map.set(key, {
      ...node,
      product_type_key: key,
    });
  }
  return map;
}

/**
 * Valida e normaliza estritamente a resposta da IA (`gemini-3.5-flash-lite`) através do
 * normalizador canônico único `normalizeCanonicalAiClassificationOutput`:
 * - Mapeia `categoria_macro` exclusivamente para uma das 11 categorias macro oficiais.
 * - Impõe `product_type_key` em `subcategoria_slug__produto_generico_slug`.
 * - Padroniza `onde_guardamos_efetivo` na lista única de locais domésticos.
 * - Quando `input.activeTaxonomyNodes` possui nós ativos e `enforceActiveWhitelist !== false`,
 *   rejeita estritamente qualquer chave fora da tabela oficial ativa de `product_taxonomy`
 *   (proibindo criação automática de novos nós) e ancora os 5 níveis no nó oficial correspondente.
 * Retorna `null` se a IA não fechou os 5 níveis canônicos válidos.
 */
export function validateGeminiSuggestionStrict(
  raw: Record<string, unknown>,
  input: CurationSuggestInput,
  model = CURATION_GEMINI_MODEL,
): CurationAiSuggestion | null {
  const cleanSubcategoriesByMacro = sanitizeSubcategoriesMap(input.subcategoriesByMacro);
  const descContext =
    input.descricao ?? input.descricao_original ?? input.nome ?? input.id;
  const evidenceTexts = [
    input.descricao_original,
    input.descricao,
    input.nome,
    input.tamanho,
  ];
  const cleanDisplayName = sanitizeCleanDisplayName(raw.clean_display_name, {
    ean: input.ean,
    sourceTexts: evidenceTexts,
  });
  const rawJustificativa =
    typeof raw.justificativa === 'string' && raw.justificativa.trim().length > 0
      ? raw.justificativa.trim().slice(0, 240)
      : undefined;

  const rawOutOfScope = raw.out_of_scope === true;
  const rawNeedsReview = raw.needs_review === true;
  const rawConfidence =
    typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
      ? Math.max(0, Math.min(1, raw.confidence))
      : undefined;

  if (rawOutOfScope || rawNeedsReview) {
    return null;
  }
  if (rawConfidence !== undefined && rawConfidence < 0.65) {
    return null;
  }

  const activeWhitelistMap = buildActiveTaxonomyLookupMap(input.activeTaxonomyNodes);
  const enforceWhitelist =
    input.enforceActiveWhitelist !== false && activeWhitelistMap.size > 0;

  if (enforceWhitelist) {
    const rawKey =
      typeof raw.product_type_key === 'string' ? raw.product_type_key.trim().toLowerCase() : '';
    const candidateKeys: string[] = [];
    if (rawKey) {
      candidateKeys.push(rawKey);
      const mergeTarget = resolveObsoleteTaxonomyMergeTarget(rawKey);
      if (mergeTarget && mergeTarget.product_type_key !== rawKey) {
        candidateKeys.push(mergeTarget.product_type_key.toLowerCase());
      }
    }

    const rawSub = typeof raw.subcategoria === 'string' ? raw.subcategoria.trim() : '';
    const rawGen = typeof raw.produto_generico === 'string' ? raw.produto_generico.trim() : '';
    if (rawSub && rawGen) {
      const builtKey = buildCanonicalProductTypeKey(rawSub, rawGen).toLowerCase();
      if (builtKey && !candidateKeys.includes(builtKey)) {
        candidateKeys.push(builtKey);
      }
      const builtMerge = resolveObsoleteTaxonomyMergeTarget(builtKey);
      if (builtMerge && !candidateKeys.includes(builtMerge.product_type_key.toLowerCase())) {
        candidateKeys.push(builtMerge.product_type_key.toLowerCase());
      }
    }

    let matchedActiveNode: ActiveTaxonomyWhitelistNode | null = null;
    for (const candidateKey of candidateKeys) {
      const found = activeWhitelistMap.get(candidateKey);
      if (found) {
        matchedActiveNode = found;
        break;
      }
    }

    // Proibição estrita: fora da whitelist ativa de product_taxonomy -> retorna null (vai para curadoria humana)
    if (!matchedActiveNode) {
      return null;
    }

    // Trava conceitual pós-IA: proíbe classificar bebida alcoólica em nó *_sem_alcool
    // sem evidência explícita de ausência de álcool nos textos-fonte.
    if (
      isAlcoholFreeTaxonomyKey(matchedActiveNode.product_type_key) &&
      !hasExplicitAlcoholFreeEvidence(evidenceTexts)
    ) {
      const fallbackCanonical = resolveAlcoholicFallbackTaxonomyNode({
        currentKey: matchedActiveNode.product_type_key,
        evidenceTexts,
        availableKeys: activeWhitelistMap.keys(),
      });
      const activeFallbackNode = fallbackCanonical
        ? activeWhitelistMap.get(fallbackCanonical.product_type_key.toLowerCase()) ?? null
        : null;
      if (!activeFallbackNode) {
        return null;
      }
      matchedActiveNode = activeFallbackNode;
    }

    // Trava conceitual pós-IA: separação estrita em 3 vias entre
    // Bebida Proteica (`bebidas_proteicas__bebida_proteica`),
    // Isotônico (`isotonicos__isotonico`) e Energético (`energeticos__energetico`).
    if (
      (isIsotonicTaxonomyKey(matchedActiveNode.product_type_key) ||
        isEnergyDrinkTaxonomyKey(matchedActiveNode.product_type_key)) &&
      hasExplicitProteinBeverageEvidence(evidenceTexts)
    ) {
      const proteinActiveNode = activeWhitelistMap.get('bebidas_proteicas__bebida_proteica') ?? null;
      if (!proteinActiveNode) {
        return null;
      }
      matchedActiveNode = proteinActiveNode;
    } else if (
      (isIsotonicTaxonomyKey(matchedActiveNode.product_type_key) ||
        isProteinBeverageTaxonomyKey(matchedActiveNode.product_type_key)) &&
      hasExplicitEnergyDrinkEvidence(evidenceTexts) &&
      !hasExplicitProteinBeverageEvidence(evidenceTexts)
    ) {
      const energyActiveNode = activeWhitelistMap.get('energeticos__energetico') ?? null;
      if (!energyActiveNode) {
        return null;
      }
      matchedActiveNode = energyActiveNode;
    }

    // Trava conceitual pós-IA: separação estrita entre Detergente Líquido de Pia
    // (`lava_loucas__detergente_liquido`) e Detergente para Máquina de Lavar Louças
    // (`lava_loucas__detergente_para_maquina_de_lavar_loucas`: em pó, tablete, cápsula, pod).
    const evidenceJoined = evidenceTexts.filter(Boolean).join(' ');
    if (
      isLiquidSinkDetergentTaxonomyKey(matchedActiveNode.product_type_key) &&
      hasDishwasherMachineOrSolidSignal(evidenceJoined)
    ) {
      const machineActiveNode =
        activeWhitelistMap.get('lava_loucas__detergente_para_maquina_de_lavar_loucas') ?? null;
      if (!machineActiveNode) {
        return null;
      }
      matchedActiveNode = machineActiveNode;
    } else if (
      isDishwasherMachineTaxonomyKey(matchedActiveNode.product_type_key) &&
      hasManualLiquidSinkDetergentSignal(evidenceJoined)
    ) {
      const sinkLiquidActiveNode =
        activeWhitelistMap.get('lava_loucas__detergente_liquido') ?? null;
      if (!sinkLiquidActiveNode) {
        return null;
      }
      matchedActiveNode = sinkLiquidActiveNode;
    }

    const officialMacro = resolveOfficialCategoriaMacroStrict(matchedActiveNode.categoria_macro);
    if (!officialMacro) {
      return null;
    }
    const officialLocation =
      canonicalizeHomeStorageLocation(matchedActiveNode.onde_guardamos_efetivo, {
        categoria_macro: officialMacro,
        descricao: descContext,
      }) ??
      normalizeCanonicalStorageLocation(matchedActiveNode.onde_guardamos_efetivo, {
        categoria_macro: officialMacro,
        descricao: descContext,
      });
    const officialGeneric = matchedActiveNode.produto_generico.trim();
    const officialLabel = (matchedActiveNode.product_type_label || officialGeneric).trim();

    return {
      categoria_macro: officialMacro,
      subcategoria: matchedActiveNode.subcategoria.trim(),
      produto_generico: officialGeneric,
      product_type_key: matchedActiveNode.product_type_key,
      product_type_label: officialLabel,
      onde_guardamos_efetivo: officialLocation,
      ...(cleanDisplayName ? { clean_display_name: cleanDisplayName } : {}),
      ...(rawJustificativa ? { justificativa: rawJustificativa } : {}),
      out_of_scope: false,
      needs_review: false,
      ...(rawConfidence !== undefined ? { confidence: rawConfidence } : {}),
      model,
      source: 'gemini',
    };
  }

  const normalized = normalizeCanonicalAiClassificationOutput(
    {
      categoria_macro: raw.categoria_macro,
      subcategoria: raw.subcategoria,
      produto_generico: raw.produto_generico,
      product_type_key: raw.product_type_key,
      product_type_label: raw.product_type_label,
      onde_guardamos_efetivo: raw.onde_guardamos_efetivo,
      comodo: raw.comodo,
      justificativa: raw.justificativa,
    },
    {
      subcategoriesByMacro: cleanSubcategoriesByMacro,
      descricaoContext: descContext,
    },
  );

  if (!normalized) {
    return null;
  }

  const evidenceJoined = evidenceTexts.filter(Boolean).join(' ');
  let finalMacro = normalized.categoria_macro;
  let finalSubcategoria = normalized.subcategoria;
  let finalGenerico = normalized.produto_generico;
  let finalKey = normalized.product_type_key;
  let finalLabel = normalized.product_type_label;
  let finalLocation = normalized.onde_guardamos_efetivo;

  if (isLiquidSinkDetergentTaxonomyKey(finalKey) && hasDishwasherMachineOrSolidSignal(evidenceJoined)) {
    finalMacro = 'Limpeza e lavanderia';
    finalSubcategoria = 'Lava-Louças';
    finalGenerico = 'Detergente para Máquina de Lavar Louças';
    finalKey = 'lava_loucas__detergente_para_maquina_de_lavar_loucas';
    finalLabel = 'Detergente para Máquina de Lavar Louças';
    finalLocation = 'Área de serviço';
  } else if (
    isDishwasherMachineTaxonomyKey(finalKey) &&
    hasManualLiquidSinkDetergentSignal(evidenceJoined)
  ) {
    finalMacro = 'Limpeza e lavanderia';
    finalSubcategoria = 'Lava-Louças';
    finalGenerico = 'Detergente Líquido';
    finalKey = 'lava_loucas__detergente_liquido';
    finalLabel = 'Detergente Líquido';
    finalLocation = 'Área de serviço';
  }

  return {
    categoria_macro: finalMacro,
    subcategoria: finalSubcategoria,
    produto_generico: finalGenerico,
    product_type_key: finalKey,
    product_type_label: finalLabel,
    onde_guardamos_efetivo: finalLocation,
    ...(cleanDisplayName ? { clean_display_name: cleanDisplayName } : {}),
    ...(normalized.justificativa ? { justificativa: normalized.justificativa } : {}),
    out_of_scope: false,
    needs_review: false,
    ...(rawConfidence !== undefined ? { confidence: rawConfidence } : {}),
    model,
    source: 'gemini',
  };
}

function parseAiJsonResponse(rawText: string): Record<string, unknown> | null {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return null;

  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const sliced = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
          return sliced as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function extractErrorHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const err = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: { status?: unknown; statusCode?: unknown };
    response?: { status?: unknown };
  };
  const candidates = [
    err.status,
    err.statusCode,
    err.code,
    err.cause?.status,
    err.cause?.statusCode,
    err.response?.status,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  const rawMessage = typeof err.message === 'string' ? err.message.trim() : '';
  if (rawMessage.startsWith('{') && rawMessage.endsWith('}')) {
    try {
      const parsed = JSON.parse(rawMessage) as {
        error?: { code?: unknown };
        code?: unknown;
      };
      const code = parsed.error?.code ?? parsed.code;
      if (typeof code === 'number' && Number.isFinite(code)) {
        return code;
      }
    } catch {
      // Ignora JSON malformado
    }
  }
  return undefined;
}

/**
 * Detecta se o erro retornado ao usar `vertexai: true` (chave `AQ.*`) é de autenticação,
 * permissão ou endpoint incompatível — único cenário em que fazemos fallback automático
 * para o cliente padrão `new GoogleGenAI({ apiKey })`.
 */
export function isVertexAuthOrEndpointError(error: unknown): boolean {
  if (isRetryableGeminiError(error)) {
    return false;
  }
  const status = extractErrorHttpStatus(error);
  if (status === 400 || status === 401 || status === 403 || status === 404) {
    return true;
  }
  const msg =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown } | null)?.message === 'string'
        ? String((error as { message: string }).message)
        : '';
  return /\b(?:401|403|404)\b|API_KEY_INVALID|UNAUTHENTICATED|PERMISSION_DENIED|NOT_FOUND|API keys are not supported|invalid.*api.?key|aiplatform\.googleapis\.com/i.test(
    msg,
  );
}

export function isRetryableGeminiError(error: unknown): boolean {
  const status = extractErrorHttpStatus(error);
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown } | null)?.message === 'string'
        ? String((error as { message: string }).message)
        : '';
  return /\b(?:429|500|502|503|504)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|OVERLOADED|TOO_MANY_REQUESTS|INTERNAL|ETIMEDOUT|ECONNRESET|GEMINI_REQUEST_TIMEOUT/i.test(
    msg,
  );
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Executa uma chamada Gemini com backoff exponencial curto (até 2 tentativas extras)
 * exclusivamente para erros transitórios HTTP 429 / 503.
 */
export async function callGeminiWithRetry<T>(
  operation: () => Promise<T>,
  options?: {
    maxRetries?: number;
    baseDelayMs?: number;
    delayFn?: (ms: number) => Promise<void>;
  },
): Promise<T> {
  const maxRetries = Math.max(0, Math.min(4, Math.floor(options?.maxRetries ?? CURATION_GEMINI_MAX_RETRIES)));
  const baseDelayMs = Math.max(10, Math.floor(options?.baseDelayMs ?? CURATION_GEMINI_RETRY_BASE_MS));
  const delayFn = options?.delayFn ?? defaultDelay;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= maxRetries || !isRetryableGeminiError(error)) {
        throw error;
      }
      const backoffMs = baseDelayMs * 2 ** attempt;
      await delayFn(backoffMs);
    }
  }
  throw lastError;
}

function redactSecretsInErrorText(text: string): string {
  return text
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/\bAQ\.[0-9A-Za-z._-]{12,}\b/g, '[REDACTED_KEY]');
}

/**
 * Formata o erro real retornado pelo SDK `@google/genai` incluindo `status` e `message`
 * (ex.: `Gemini falhou [404]: models/gemini-3.5-flash-lite is not found...`), sem mascarar
 * a causa real com mensagens genéricas.
 */
export function formatGeminiSdkErrorReason(error: unknown): string {
  const err = error as
    | {
        status?: unknown;
        statusCode?: unknown;
        code?: unknown;
        message?: unknown;
        name?: unknown;
      }
    | undefined;

  let statusLabel: string | number | undefined = extractErrorHttpStatus(error);
  let rawMessage =
    error instanceof Error
      ? error.message
      : typeof err?.message === 'string'
        ? err.message
        : typeof error === 'string'
          ? error
          : '';

  // O SDK @google/genai às vezes serializa o JSON da API em `error.message`
  const trimmedRaw = rawMessage.trim();
  if (trimmedRaw.startsWith('{') && trimmedRaw.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmedRaw) as {
        error?: { code?: unknown; status?: unknown; message?: unknown };
        message?: unknown;
        status?: unknown;
        code?: unknown;
      };
      const inner = parsed.error ?? parsed;
      if (typeof inner.message === 'string' && inner.message.trim().length > 0) {
        rawMessage = inner.message.trim();
      }
      if (statusLabel === undefined) {
        if (typeof inner.code === 'number' || typeof inner.code === 'string') {
          statusLabel = inner.code;
        } else if (typeof inner.status === 'string' && inner.status.trim().length > 0) {
          statusLabel = inner.status.trim();
        }
      }
    } catch {
      // Mantém a mensagem original caso não seja JSON válido
    }
  }

  if (statusLabel === undefined) {
    if (typeof err?.status === 'string' && err.status.trim().length > 0) {
      statusLabel = err.status.trim();
    } else if (typeof err?.code === 'string' && err.code.trim().length > 0) {
      statusLabel = err.code.trim();
    } else if (typeof err?.name === 'string' && err.name.trim().length > 0 && err.name !== 'Error') {
      statusLabel = err.name.trim();
    } else {
      statusLabel = 'unknown';
    }
  }

  const sanitizedMessage = redactSecretsInErrorText(
    rawMessage.replace(/\s+/g, ' ').trim() || 'Erro sem mensagem retornada pelo SDK.',
  );

  return `Gemini falhou [${statusLabel}]: ${sanitizedMessage}`;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('GEMINI_REQUEST_TIMEOUT'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

let preferThinkingLevelFallback = false;

/**
 * Monta a configuração de thinking tokens para minimizar latência e custo:
 * usa `thinkingLevel: ThinkingLevel.MINIMAL` para modelos Gemini 3 flash-lite
 * (ex.: `gemini-3.5-flash-lite`), `thinkingLevel: ThinkingLevel.LOW` em demais
 * modelos Gemini 3 / Gemini 4 (ou fallback de API) e `thinkingBudget: 0` em modelos legados.
 */
export function buildGeminiThinkingConfig(
  model: string = CURATION_GEMINI_MODEL,
  forceThinkingLevelFallback = false,
): { thinkingBudget: number } | { thinkingLevel: ThinkingLevel } {
  const normalized = model.trim().toLowerCase();
  if (normalized.startsWith('gemini-3') && normalized.includes('lite')) {
    return { thinkingLevel: ThinkingLevel.MINIMAL };
  }
  if (
    normalized.startsWith('gemini-3') ||
    normalized.startsWith('gemini-4') ||
    forceThinkingLevelFallback ||
    preferThinkingLevelFallback
  ) {
    return { thinkingLevel: ThinkingLevel.LOW };
  }
  return { thinkingBudget: 0 };
}

function isThinkingBudgetUnsupportedError(error: unknown): boolean {
  const status = extractErrorHttpStatus(error);
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return (
    (status === 400 || /\b400\b|INVALID_ARGUMENT/i.test(msg)) &&
    /thinking[_ ]?budget|thinkingConfig/i.test(msg)
  );
}

/**
 * Identifica se uma descrição de produto está vazia, é puramente numérica
 * (ex.: código de barras/GTIN, SKU numérico) ou coincide exatamente com o EAN/GTIN.
 */
export function isNumericOrGtinDescription(
  desc?: string | null,
  ean?: string | null,
): boolean {
  if (!desc || typeof desc !== 'string') return true;
  const trimmed = desc.trim();
  if (trimmed.length === 0) return true;

  // Puramente numérico (dígitos, espaços, traços, pontos ou barras)
  if (/^[\d\s._/-]+$/.test(trimmed)) {
    return true;
  }

  // Prefixo genérico tipo "EAN 789..." / "GTIN 789..." / "COD 12345"
  if (/^(?:ean|gtin|cod|codigo|sku|item|prod(?:uto)?)[\s:#._-]*\d{4,}$/i.test(trimmed)) {
    return true;
  }

  const digitsOnly = trimmed.replace(/\D/g, '');
  const eanDigits = typeof ean === 'string' ? ean.replace(/\D/g, '') : '';
  if (eanDigits.length >= 8 && digitsOnly === eanDigits && !/[a-zA-ZÀ-ÿ]{2,}/.test(trimmed)) {
    return true;
  }

  return false;
}

/**
 * Sanitiza `clean_display_name` gerado pela IA ou oriundo do catálogo:
 * - Remove breadcrumbs de varejista (`>`), espaços duplicados e valores puramente numéricos/GTIN.
 * - NUNCA anexa unidades internas de comparação (`(kg)`, `(L)`, `(un)`, `(g)`, `(ml)`) ao nome comercial.
 * - Remove automaticamente sufixos redundantes de unidade entre parênteses no final do nome
 *   (`(kg)`, `(g)`, `(L)`, `(ml)`, `(un)`), mantendo peso/unidade exclusivamente nos campos
 *   estruturados (`unidade_efetiva`, `price_basis`, `tamanho`).
 */
export function sanitizeCleanDisplayName(
  raw: unknown,
  options?: {
    unit?: string | null;
    priceBasis?: string | null;
    ean?: string | null;
    sourceTexts?: ReadonlyArray<unknown>;
  },
): string {
  if (typeof raw !== 'string') return '';
  const withoutBreadcrumb = raw.includes('>')
    ? raw
        .split('>')
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0)
        .pop() ?? ''
    : raw;
  let text = stripRetailerBreadcrumbForSignal(withoutBreadcrumb).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (isNumericOrGtinDescription(text, options?.ean)) return '';

  // Remove qualquer sufixo redundante de unidade entre parênteses no final (ex.: "(kg)", "(L)", "(un)")
  text = stripImproperUnitSuffix(text);
  if (!text) return '';
  if (isNumericOrGtinDescription(text, options?.ean)) return '';

  // Remove "0.0" / "Sem Álcool" alucinados quando os textos-fonte não trazem evidência explícita de ausência de álcool
  if (options?.sourceTexts && options.sourceTexts.length > 0) {
    text = stripHallucinatedAlcoholFreeTokens(text, options.sourceTexts);
  }

  return text.slice(0, 120).trim();
}

/**
 * Resolve o nome de exibição preferencial para itens de catálogo/compra:
 * - Itens pesáveis (`PER_WEIGHT` / `KG`): priorizam `clean_display_name` (nunca `commercial_name` de vitrine externa).
 * - Itens industrializados (`PER_UNIT`): priorizam `commercial_name` oficial de vitrine; na ausência, usam `clean_display_name`.
 * - Mantém `descricao_original` intacta no documento.
 */
export function resolveCatalogDisplayName(
  doc: Record<string, unknown>,
  options?: { isWeighable?: boolean },
): string {
  const unit = String(doc.unidade_efetiva ?? doc.unidade_fiscal ?? doc.unit ?? '')
    .trim()
    .toUpperCase();
  const basis = String(doc.price_basis ?? '')
    .trim()
    .toUpperCase();
  const isWeighable =
    options?.isWeighable ?? (basis === 'PER_WEIGHT' || unit === 'KG');
  const ean =
    typeof doc.gtin === 'string'
      ? doc.gtin
      : typeof doc.ean === 'string'
        ? doc.ean
        : null;

  const pickReadable = (fields: ReadonlyArray<string>): string => {
    for (const key of fields) {
      const value = doc[key];
      if (typeof value !== 'string') continue;
      const trimmed = value.replace(/\s+/g, ' ').trim();
      if (!trimmed) continue;
      if (isNumericOrGtinDescription(trimmed, ean)) continue;
      return trimmed;
    }
    return '';
  };

  if (isWeighable) {
    return pickReadable([
      'clean_display_name',
      'display_name',
      'descricao_normalizada',
      'descricao',
      'nome',
      'descricao_original',
    ]);
  }

  return pickReadable([
    'commercial_name',
    'clean_display_name',
    'display_name',
    'descricao_normalizada',
    'descricao',
    'nome',
    'descricao_original',
  ]);
}

export function buildCurationSystemInstruction(): string {
  return DEFAULT_CORE_CURATION_SYSTEM_INSTRUCTION;
}

function sanitizeCurationInput(input: CurationSuggestInput): CurationSuggestInput {
  const cleanSubcategoriesByMacro = sanitizeSubcategoriesMap(input.subcategoriesByMacro);
  return {
    ...input,
    subcategoriesByMacro: cleanSubcategoriesByMacro,
    // Higieniza GPC removendo trilhas varejistas ("Mambo > ...") para uso apenas como sinal semântico de entrada
    gpc:
      typeof input.gpc === 'string' && stripRetailerBreadcrumbForSignal(input.gpc).length > 0
        ? stripRetailerBreadcrumbForSignal(input.gpc)
        : undefined,
    // Ignora valores legados como restrição rígida
    categoria_macro: isLegacyTaxonomyValue(input.categoria_macro, { treatOutrosAsLegacy: true })
      ? undefined
      : input.categoria_macro,
    subcategoria: isLegacyTaxonomyValue(input.subcategoria) ? undefined : input.subcategoria,
    product_type_key: isLegacyTaxonomyValue(input.product_type_key)
      ? undefined
      : input.product_type_key,
    onde_guardamos_efetivo: isLegacyTaxonomyValue(input.onde_guardamos_efetivo)
      ? undefined
      : input.onde_guardamos_efetivo,
  };
}

/**
 * Monta automaticamente o contexto textual composto para a IA combinando todos os
 * metadados disponíveis do registro: `descricao`/`descricao_original`, `marca`,
 * `gpc` higienizado (pista semântica apenas na entrada) e `tamanho`.
 *
 * Se `descricao` for puramente numérica (ex.: igual ao GTIN) ou vazia, prioriza
 * `marca`, `gpc` e `tamanho` como descrição semântica principal enviada ao modelo.
 */
export function buildCompositeClassificationContext(
  input: CurationSuggestInput,
): CompositeClassificationContext {
  const cleanEan =
    input.ean && !isLegacyTaxonomyValue(input.ean) ? input.ean.trim() : null;
  const cleanMarca =
    input.marca && !isLegacyTaxonomyValue(input.marca) ? input.marca.trim() : null;
  const cleanTamanho =
    input.tamanho && !isLegacyTaxonomyValue(input.tamanho) ? input.tamanho.trim() : null;
  const cleanNcm =
    input.ncm && !isLegacyTaxonomyValue(input.ncm) ? input.ncm.trim() : null;
  const cleanGpcRaw =
    typeof input.gpc === 'string' ? stripRetailerBreadcrumbForSignal(input.gpc) : '';
  const cleanGpc =
    cleanGpcRaw.length > 0 && !isLegacyTaxonomyValue(cleanGpcRaw) ? cleanGpcRaw : null;

  const rawDesc = typeof input.descricao === 'string' ? input.descricao.trim() : '';
  const rawDescOrig =
    typeof input.descricao_original === 'string' ? input.descricao_original.trim() : '';
  const rawNome = typeof input.nome === 'string' ? input.nome.trim() : '';

  const descIsNumeric = isNumericOrGtinDescription(rawDesc, cleanEan);
  const descOrigIsNumeric = isNumericOrGtinDescription(rawDescOrig, cleanEan);
  const nomeIsNumeric = isNumericOrGtinDescription(rawNome, cleanEan);

  const validTextDesc = !descIsNumeric
    ? rawDesc
    : !descOrigIsNumeric
      ? rawDescOrig
      : !nomeIsNumeric
        ? rawNome
        : '';

  const metadataCompositeParts = [cleanGpc, cleanMarca, cleanTamanho].filter(
    (part): part is string => Boolean(part && part.length > 0),
  );
  const metadataComposite = metadataCompositeParts.join(' · ');

  let primaryDescription = validTextDesc;
  let usedMetadataFallback = false;

  if (!primaryDescription) {
    if (metadataComposite.length > 0) {
      primaryDescription = metadataComposite;
      usedMetadataFallback = true;
    } else {
      primaryDescription = rawDesc || rawDescOrig || rawNome || input.id;
    }
  }

  const lines: string[] = [
    `ID do documento: ${input.id}`,
    usedMetadataFallback
      ? `Descrição semântica principal (composta por metadados pois a descrição original é numérica/vazia): ${primaryDescription}`
      : `Descrição principal: ${primaryDescription}`,
  ];

  if (
    rawDescOrig &&
    !descOrigIsNumeric &&
    rawDescOrig.toLowerCase() !== primaryDescription.toLowerCase()
  ) {
    lines.push(`Descrição original do cupom: ${rawDescOrig}`);
  }
  if (
    rawNome &&
    !nomeIsNumeric &&
    rawNome.toLowerCase() !== primaryDescription.toLowerCase() &&
    rawNome.toLowerCase() !== rawDescOrig.toLowerCase()
  ) {
    lines.push(`Nome comercial: ${rawNome}`);
  }
  if (cleanMarca) {
    lines.push(`Marca: ${cleanMarca}`);
  }
  if (cleanGpc) {
    lines.push(`GPC (pista semântica auxiliar na entrada — não copiar literalmente): ${cleanGpc}`);
  }
  if (cleanTamanho) {
    lines.push(`Tamanho/Embalagem: ${cleanTamanho}`);
  }
  if (cleanNcm) {
    lines.push(`NCM: ${cleanNcm}`);
  }
  if (cleanEan) {
    lines.push(`EAN/GTIN: ${cleanEan}`);
  }

  return {
    primaryDescription,
    usedMetadataFallback,
    descricao: validTextDesc || null,
    descricaoOriginal: rawDescOrig || null,
    marca: cleanMarca,
    gpcHint: cleanGpc,
    tamanho: cleanTamanho,
    ncm: cleanNcm,
    ean: cleanEan,
    promptText: lines.join('\n'),
  };
}

/**
 * Formata a lista deduplicada e sanitizada de `product_type_key` já existentes em
 * `global_products_catalog` para injeção no prompt do `gemini-3.5-flash-lite`,
 * incentivando o reuso de chaves equivalentes sem invenção de sinônimos.
 */
export function buildExistingProductTypeKeysPromptSection(
  existingKeys?: ReadonlyArray<string>,
  maxKeys = 200,
): string {
  const uniqueValid: string[] = [];
  const seen = new Set<string>();

  // Sempre injeta primeiro os 13 nós especializados oficiais (Carnes, Aves, Vinhos, Cervejas)
  for (const node of OFFICIAL_SPECIALIZED_TAXONOMY_NODES) {
    if (!seen.has(node.product_type_key)) {
      seen.add(node.product_type_key);
      uniqueValid.push(node.product_type_key);
    }
  }

  if (existingKeys && existingKeys.length > 0) {
    for (const rawKey of existingKeys) {
      if (typeof rawKey !== 'string') continue;
      const normalized = rawKey.trim().toLowerCase();
      if (!normalized || seen.has(normalized)) continue;
      // Exclui chaves legadas genéricas e nós obsoletos descontinuados para evitar que a IA os reutilize
      if (LEGACY_GENERIC_SPECIALIZED_KEYS.has(normalized)) continue;
      if (OBSOLETE_TAXONOMY_KEYS.has(normalized)) continue;
      if (!isValidCanonicalProductTypeKey(normalized)) continue;
      seen.add(normalized);
      uniqueValid.push(normalized);
      if (uniqueValid.length >= maxKeys) break;
    }
  }

  if (uniqueValid.length === 0) {
    return '';
  }
  uniqueValid.sort();
  return [
    'CHAVES product_type_key JÁ EXISTENTES NO CATÁLOGO (REUTILIZE A CHAVE EQUIVALENTE SE O PRODUTO FOR DO MESMO TIPO, SEM INVENTAR SINÔNIMOS):',
    uniqueValid.join(', '),
  ].join('\n');
}

/**
 * Formata a whitelist estrita de TODOS os nós ativos da coleção `product_taxonomy` para o prompt
 * do `gemini-3.5-flash-lite`, agrupados hierarquicamente por `categoria_macro > subcategoria`
 * para maximizar a precisão semântica e proibir criação automática de chaves fora da tabela oficial.
 */
export function buildActiveTaxonomyWhitelistPromptSection(
  nodes?: ReadonlyArray<ActiveTaxonomyWhitelistNode>,
  maxNodes = 1500,
): string {
  const activeMap = buildActiveTaxonomyLookupMap(nodes);
  if (activeMap.size === 0) {
    return '';
  }

  const macroOrder = new Map<string, number>(
    OFFICIAL_CATEGORIA_MACRO_LIST.map((macro, index) => [macro, index]),
  );

  const sorted = Array.from(activeMap.values())
    .sort((a, b) => {
      const aMacroRank = macroOrder.get(a.categoria_macro) ?? 999;
      const bMacroRank = macroOrder.get(b.categoria_macro) ?? 999;
      if (aMacroRank !== bMacroRank) return aMacroRank - bMacroRank;
      const macroCmp = a.categoria_macro.localeCompare(b.categoria_macro, 'pt-BR');
      if (macroCmp !== 0) return macroCmp;
      const subCmp = a.subcategoria.localeCompare(b.subcategoria, 'pt-BR');
      if (subCmp !== 0) return subCmp;
      return a.product_type_key.localeCompare(b.product_type_key);
    })
    .slice(0, maxNodes);

  const grouped = new Map<string, ActiveTaxonomyWhitelistNode[]>();
  for (const node of sorted) {
    const groupHeader = `${node.categoria_macro} > ${node.subcategoria}`;
    const bucket = grouped.get(groupHeader);
    if (bucket) {
      bucket.push(node);
    } else {
      grouped.set(groupHeader, [node]);
    }
  }

  const groupedLines: string[] = [];
  for (const [groupHeader, bucket] of grouped.entries()) {
    groupedLines.push(`[${groupHeader}]`);
    for (const node of bucket) {
      groupedLines.push(
        `- ${node.product_type_key} | ${node.produto_generico} | ${node.onde_guardamos_efetivo}`,
      );
    }
  }

  return [
    `WHITELIST ESTRITA DE NÓS ATIVOS (product_taxonomy — ${sorted.length} nós oficiais agrupados por categoria_macro > subcategoria; ESCOLHA EXCLUSIVAMENTE UMA CHAVE ABAIXO — NUNCA CRIE CHAVES NOVAS FORA DESTA LISTA):`,
    'Formato: [categoria_macro > subcategoria] seguido de "- product_type_key | produto_generico | onde_guardamos_efetivo"',
    ...groupedLines,
  ].join('\n');
}

async function generateWithOptimalThinking(
  ai: GoogleGenAI,
  params: {
    model: string;
    contents: string;
    systemInstruction: string;
    responseSchema: Record<string, unknown>;
    timeoutMs: number;
  },
) {
  const invoke = (forceLevelFallback: boolean) =>
    callGeminiWithRetry(() =>
      withTimeout(
        ai.models.generateContent({
          model: params.model,
          contents: params.contents,
          config: {
            systemInstruction: params.systemInstruction,
            responseMimeType: 'application/json',
            responseSchema: params.responseSchema,
            thinkingConfig: buildGeminiThinkingConfig(params.model, forceLevelFallback),
          },
        }),
        params.timeoutMs,
      ),
    );

  try {
    return await invoke(false);
  } catch (error) {
    if (!preferThinkingLevelFallback && isThinkingBudgetUnsupportedError(error)) {
      preferThinkingLevelFallback = true;
      return await invoke(true);
    }
    throw error;
  }
}

const SINGLE_ITEM_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    categoria_macro: {
      type: Type.STRING,
      description: 'Uma das 11 categorias macro oficiais (ou string vazia se fora de escopo/indecifrável).',
    },
    subcategoria: {
      type: Type.STRING,
      description: 'Subcategoria oficial pertencente à categoria_macro escolhida.',
    },
    produto_generico: {
      type: Type.STRING,
      description:
        'Nome específico de 1 a 3 palavras sem marca/peso (ex.: Biscoito de Arroz, Pera, Kiwi, Ketchup).',
    },
    product_type_key: {
      type: Type.STRING,
      description: 'Chave em snake_case <subcategoria_slug>__<produto_generico_slug>.',
    },
    product_type_label: {
      type: Type.STRING,
      description: 'Igual a produto_generico.',
    },
    onde_guardamos_efetivo: {
      type: Type.STRING,
      description:
        'Um dos 6 locais físicos domésticos canônicos: Geladeira, Freezer, Despensa/Armário, Bancada/Fruteira, Área de serviço ou Banheiro.',
    },
    clean_display_name: {
      type: Type.STRING,
      description:
        'Nome comercial limpo em português expandindo abreviações do cupom fiscal (ex.: "Creme de Leite Itambé 200g" ou "Pão Francês"), sem anexar sufixos de unidade entre parênteses.',
    },
    out_of_scope: {
      type: Type.BOOLEAN,
      description:
        'true somente quando o item claramente NÃO pertence ao escopo de supermercado/varejo alimentar/higiene básica/limpeza/pet (ex.: vestuário, armarinho, papelaria/foto, eletrônicos, ferragens, perfumaria fina).',
    },
    needs_review: {
      type: Type.BOOLEAN,
      description:
        'true quando o item é de supermercado mas não possui nó exato na whitelist ativa ou há ambiguidade insuficiente para classificação segura.',
    },
    confidence: {
      type: Type.NUMBER,
      description:
        'Confiança da classificação entre 0.0 e 1.0 (use <= 0.5 quando needs_review=true e >= 0.7 quando houver correspondência segura).',
    },
    justificativa: {
      type: Type.STRING,
      description: 'Frase curta em português.',
    },
  },
  required: [
    'categoria_macro',
    'subcategoria',
    'produto_generico',
    'product_type_key',
    'product_type_label',
    'onde_guardamos_efetivo',
    'clean_display_name',
    'out_of_scope',
    'needs_review',
    'confidence',
  ],
};

/**
 * Função ÚNICA e canônica de classificação individual do Recompra Core com `gemini-3.5-flash-lite`.
 *
 * - Aplica primeiro o Portão Determinístico de Escopo (`evaluateSupermarketScopeGate`) com 0 chamadas à IA.
 * - Monta contexto composto (`descricao`/`descricao_original`, `marca`, `gpc` higienizado, `tamanho`).
 * - Envia 1 único produto por chamada (com `responseMimeType: "application/json"` e retry exponencial
 *   curto para HTTP 429/503), eliminando falhas em cascata "tudo ou nada".
 * - Passa toda saída pelo normalizador canônico obrigatório (`normalizeCanonicalAiClassificationOutput`).
 */
export async function suggestCurationWithGemini(
  input: CurationSuggestInput,
  options?: {
    envSource?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  },
): Promise<CurationAiSuggestion> {
  const sanitizedInput = sanitizeCurationInput(input);
  const scopeGate = evaluateSupermarketScopeGate({
    ncm: sanitizedInput.ncm ?? null,
    description:
      sanitizedInput.descricao_original ??
      sanitizedInput.descricao ??
      sanitizedInput.nome ??
      null,
    commercialName: sanitizedInput.nome ?? null,
    categoriaMacro: sanitizedInput.categoria_macro ?? null,
    subcategoria: sanitizedInput.subcategoria ?? null,
    productTypeKey: sanitizedInput.product_type_key ?? null,
    storeCategoryPath: sanitizedInput.gpc ?? null,
  });
  if (!scopeGate.in_scope) {
    return {
      categoria_macro: '',
      subcategoria: '',
      produto_generico: '',
      product_type_key: '',
      product_type_label: '',
      onde_guardamos_efetivo: '',
      out_of_scope: true,
      needs_review: false,
      confidence: 1,
      justificativa:
        scopeGate.reason ??
        'Item fora do escopo de supermercado (bloqueado pelo portão determinístico de escopo).',
      model: 'deterministic_scope_gate',
      source: 'deterministic_scope_gate',
    };
  }

  const clientEntry = getGeminiClient(options?.envSource);
  if (!clientEntry) {
    throw new CurationAiError(
      'GEMINI_UNAVAILABLE',
      'GEMINI_API_KEY não configurada no servidor.',
      503,
    );
  }

  const cleanSubcategoriesByMacro = sanitizedInput.subcategoriesByMacro;
  const taxonomyCatalogLines = OFFICIAL_CATEGORIA_MACRO_LIST.map((macro) => {
    const subs = cleanSubcategoriesByMacro[macro] ?? [];
    return `- "${macro}": [${subs.map((s) => `"${s}"`).join(', ')}]`;
  }).join('\n');

  const compositeContext = buildCompositeClassificationContext(sanitizedInput);
  const activePrompt = await resolveActivePrompt('core_curation_classify');
  const systemInstruction = activePrompt.is_override
    ? activePrompt.system_instruction
    : buildCurationSystemInstruction();
  const activeWhitelistSection =
    sanitizedInput.enforceActiveWhitelist !== false
      ? buildActiveTaxonomyWhitelistPromptSection(sanitizedInput.activeTaxonomyNodes)
      : '';
  const existingKeysSection = activeWhitelistSection
    ? ''
    : buildExistingProductTypeKeysPromptSection(sanitizedInput.existingProductTypeKeys);
  const userPrompt = renderPromptTemplate(activePrompt.user_template, {
    composite_context: compositeContext.promptText,
    taxonomy_catalog_lines: taxonomyCatalogLines,
    storage_locations: OFFICIAL_STORAGE_LOCATIONS.map((l) => `"${l}"`).join(', '),
    active_whitelist_section: activeWhitelistSection ? `\n${activeWhitelistSection}` : '',
    existing_keys_section: existingKeysSection ? `\n${existingKeysSection}` : '',
  });

  const generateParams = {
    model: CURATION_GEMINI_MODEL,
    contents: userPrompt,
    systemInstruction,
    timeoutMs: options?.timeoutMs ?? CURATION_GEMINI_TIMEOUT_MS,
    responseSchema: SINGLE_ITEM_RESPONSE_SCHEMA,
  };

  try {
    let response;
    try {
      response = await generateWithOptimalThinking(clientEntry.client, generateParams);
    } catch (primaryError) {
      // Fallback automático para `new GoogleGenAI({ apiKey, vertexai: false })` quando a chave `AQ.*`
      // em modo Vertex Express retorna erro de autenticação/endpoint (ex.: 403 aiplatform.googleapis.com).
      if (clientEntry.usesVertexExpress && isVertexAuthOrEndpointError(primaryError)) {
        if (clientEntry.config.apiKey) {
          vertexExpressRejectedKeys.add(clientEntry.config.apiKey);
        }
        const standardFallback = getGeminiClient(options?.envSource, {
          forceStandardApi: true,
        });
        if (standardFallback) {
          response = await generateWithOptimalThinking(standardFallback.client, generateParams);
        } else {
          throw primaryError;
        }
      } else {
        throw primaryError;
      }
    }

    const rawText = (response.text ?? '').trim();
    const parsedJson = parseAiJsonResponse(rawText);
    if (!parsedJson) {
      throw new CurationAiError(
        'GEMINI_INVALID_JSON',
        'Resposta da IA veio vazia ou fora do formato JSON esperado.',
        502,
      );
    }

    const preservedCleanName = sanitizeCleanDisplayName(parsedJson.clean_display_name, {
      ean: sanitizedInput.ean,
      sourceTexts: [
        sanitizedInput.descricao_original,
        sanitizedInput.descricao,
        sanitizedInput.nome,
        sanitizedInput.tamanho,
      ],
    });
    const parsedConfidence =
      typeof parsedJson.confidence === 'number' && Number.isFinite(parsedJson.confidence)
        ? Math.max(0, Math.min(1, parsedJson.confidence))
        : undefined;
    const parsedJustificativa =
      typeof parsedJson.justificativa === 'string' && parsedJson.justificativa.trim().length > 0
        ? parsedJson.justificativa.trim().slice(0, 240)
        : undefined;

    if (parsedJson.out_of_scope === true) {
      return {
        categoria_macro: '',
        subcategoria: '',
        produto_generico: '',
        product_type_key: '',
        product_type_label: '',
        onde_guardamos_efetivo: '',
        ...(preservedCleanName ? { clean_display_name: preservedCleanName } : {}),
        out_of_scope: true,
        needs_review: false,
        confidence: parsedConfidence ?? 0.95,
        justificativa:
          parsedJustificativa ?? 'Item classificado pela IA como fora do escopo de supermercado.',
        model: CURATION_GEMINI_MODEL,
        source: 'gemini',
      };
    }

    const strictSuggestion = validateGeminiSuggestionStrict(
      parsedJson,
      sanitizedInput,
      CURATION_GEMINI_MODEL,
    );

    if (!strictSuggestion) {
      return {
        categoria_macro: '',
        subcategoria: '',
        produto_generico: '',
        product_type_key: '',
        product_type_label: '',
        onde_guardamos_efetivo: '',
        ...(preservedCleanName ? { clean_display_name: preservedCleanName } : {}),
        out_of_scope: false,
        needs_review: true,
        confidence: parsedConfidence ?? 0,
        justificativa:
          parsedJustificativa ?? 'A IA não identificou uma classificação segura para este item.',
        model: CURATION_GEMINI_MODEL,
        source: 'gemini',
      };
    }

    return strictSuggestion;
  } catch (error) {
    if (error instanceof CurationAiError) {
      throw error;
    }
    const upstreamStatus = extractErrorHttpStatus(error);
    const httpStatus =
      upstreamStatus === 429
        ? 429
        : upstreamStatus === 400 ||
            upstreamStatus === 401 ||
            upstreamStatus === 403 ||
            upstreamStatus === 404
          ? 502
          : 503;
    const errorCode =
      upstreamStatus === 429
        ? 'GEMINI_RATE_LIMITED'
        : upstreamStatus === 401 || upstreamStatus === 403
          ? 'GEMINI_AUTH_ERROR'
          : upstreamStatus === 400 || upstreamStatus === 404
            ? 'GEMINI_REQUEST_ERROR'
            : 'GEMINI_UNAVAILABLE';
    throw new CurationAiError(errorCode, formatGeminiSdkErrorReason(error), httpStatus);
  }
}

const CLEAN_DISPLAY_NAME_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    clean_display_name: {
      type: Type.STRING,
      description:
        'Nome comercial limpo e claro em português expandindo abreviações de cupom fiscal (ex.: "CR LTE ITAMB 200G" -> "Creme de Leite Itambé 200g"; "PAO FRANC ULTRAPA KG" -> "Pão Francês (kg)").',
    },
  },
  required: ['clean_display_name'],
};

/**
 * Gera apenas `clean_display_name` em português via `gemini-3.5-flash-lite`
 * (`ThinkingLevel.MINIMAL`, `responseMimeType: "application/json"`) para itens já resolvidos
 * no catálogo que chegaram com descrição abreviada de cupom fiscal e ainda não possuem nome limpo.
 * Devolve string vazia em caso de indisponibilidade sem interromper a ingestão.
 */
export async function generateCleanDisplayNameWithGemini(
  input: {
    descricao: string;
    unidade?: 'UN' | 'KG' | string | null;
    priceBasis?: string | null;
    ean?: string | null;
    marca?: string | null;
    tamanho?: string | null;
  },
  options?: {
    envSource?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  },
): Promise<string> {
  const rawDesc = (input.descricao ?? '').trim();
  if (!rawDesc || isNumericOnlyOrGtinText(rawDesc)) {
    return '';
  }

  const clientEntry = getGeminiClient(options?.envSource);
  if (!clientEntry) {
    return '';
  }

  const isWeighable =
    String(input.unidade ?? '').trim().toUpperCase() === 'KG' ||
    String(input.priceBasis ?? '').trim().toUpperCase() === 'PER_WEIGHT';

  const activeCleanNamePrompt = await resolveActivePrompt('core_semantic_clean_name');
  const systemInstruction = activeCleanNamePrompt.system_instruction;

  const userPrompt = renderPromptTemplate(activeCleanNamePrompt.user_template, {
    descricao: rawDesc,
    unidade_contexto: isWeighable ? 'KG (pesável/granel)' : 'UN (embalagem/unitário)',
    marca_line: input.marca ? `Marca conhecida: ${input.marca}` : '',
    tamanho_line: input.tamanho ? `Tamanho/embalagem: ${input.tamanho}` : '',
  });

  const generateParams = {
    model: CURATION_GEMINI_MODEL,
    contents: userPrompt,
    systemInstruction,
    timeoutMs: options?.timeoutMs ?? Math.min(12_000, CURATION_GEMINI_TIMEOUT_MS),
    responseSchema: CLEAN_DISPLAY_NAME_RESPONSE_SCHEMA,
  };

  try {
    let response;
    try {
      response = await generateWithOptimalThinking(clientEntry.client, generateParams);
    } catch (primaryError) {
      if (clientEntry.usesVertexExpress && isVertexAuthOrEndpointError(primaryError)) {
        const standardFallback = getGeminiClient(options?.envSource, {
          forceStandardApi: true,
        });
        if (standardFallback) {
          response = await generateWithOptimalThinking(standardFallback.client, generateParams);
        } else {
          throw primaryError;
        }
      } else {
        throw primaryError;
      }
    }

    const parsedJson = parseAiJsonResponse((response.text ?? '').trim());
    if (!parsedJson) {
      return '';
    }
    return sanitizeCleanDisplayName(parsedJson.clean_display_name, {
      unit: input.unidade ?? undefined,
      priceBasis: input.priceBasis ?? undefined,
      ean: input.ean ?? undefined,
      sourceTexts: [rawDesc, input.tamanho],
    });
  } catch {
    return '';
  }
}

export interface CleanNameAndBrandBatchItemInput {
  id: string;
  descricao: string;
  commercial_name?: string | null;
  clean_display_name?: string | null;
  brand?: string | null;
  unidade?: string | null;
  priceBasis?: string | null;
  tamanho?: string | null;
  produto_generico?: string | null;
  ean?: string | null;
}

export interface CleanNameAndBrandBatchItemOutput {
  id: string;
  clean_display_name: string;
  brand: string | null;
}

const CLEAN_NAME_AND_BRAND_BATCH_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    items: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          clean_display_name: { type: Type.STRING },
          brand: { type: Type.STRING, nullable: true },
        },
        required: ['id', 'clean_display_name'],
      },
    },
  },
  required: ['items'],
};

/**
 * Gera em lote `clean_display_name` (Title Case legível em português, sem sufixos `(kg)`/`(L)`/`(un)`)
 * e extrai `brand` real (ou `null` quando in natura/granel/sem marca identificável) via
 * `gemini-3.5-flash-lite` (`ThinkingLevel.MINIMAL`, `responseMimeType: "application/json"`).
 */
export async function generateCleanDisplayNameAndBrandBatchWithGemini(
  inputs: ReadonlyArray<CleanNameAndBrandBatchItemInput>,
  options?: {
    envSource?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    chunkSize?: number;
  },
): Promise<Map<string, CleanNameAndBrandBatchItemOutput>> {
  const results = new Map<string, CleanNameAndBrandBatchItemOutput>();
  if (!inputs.length) return results;

  const clientEntry = getGeminiClient(options?.envSource);
  if (!clientEntry) {
    return results;
  }

  const chunkSize = Math.max(1, Math.min(20, options?.chunkSize ?? 12));
  const systemInstruction = [
    'Você é um especialista em catalogação de varejo alimentar brasileiro.',
    'Para cada item da lista JSON fornecida, devolva um nome comercial limpo em português (Title Case legível) e extraia a marca real quando ela existir no título/descrição.',
    'REGRAS OBRIGATÓRIAS:',
    '1. clean_display_name: expanda abreviações fiscais para português natural e claro, preservando marca, variedade e peso/volume reais da embalagem quando informados. NUNCA insira "0.0" ou "Sem Álcool" se o texto original não declarar explicitamente ausência de álcool (`0.0`, `0,0%`, `SEM ALCOOL`, `ZERO ALCOOL`, `S/ ALC`, `NAO ALCOOLIC`).',
    '2. PROIBIDO anexar unidades de comparação entre parênteses ao final do nome — NUNCA retorne "(kg)", "(g)", "(L)", "(ml)" ou "(un)".',
    '3. brand: extraia exclusivamente a marca comercial real se estiver explícita ou claramente reconhecível no título/descrição. Se o item for in natura, hortifrúti, padaria a granel ou não tiver marca identificável, retorne null (NUNCA retorne "Sem marca", "Não identificada", "Genérico", "-" ou placeholders).',
    '4. Nunca altere o campo id e nunca invente dados inexistentes.',
    '5. Retorne estritamente JSON válido conforme o schema { "items": [{ "id", "clean_display_name", "brand" }] }.',
  ].join('\n');

  for (let start = 0; start < inputs.length; start += chunkSize) {
    const chunk = inputs.slice(start, start + chunkSize);
    const payload = chunk.map((item) => ({
      id: item.id,
      descricao: item.descricao,
      ...(item.commercial_name ? { commercial_name: item.commercial_name } : {}),
      ...(item.clean_display_name ? { clean_display_name_atual: item.clean_display_name } : {}),
      ...(item.brand ? { brand_atual: item.brand } : {}),
      ...(item.produto_generico ? { produto_generico: item.produto_generico } : {}),
      ...(item.tamanho ? { tamanho: item.tamanho } : {}),
      ...(item.unidade ? { unidade: item.unidade } : {}),
    }));

    const generateParams = {
      model: CURATION_GEMINI_MODEL,
      contents: `Normalize os itens abaixo retornando JSON no schema especificado:\n${JSON.stringify(payload)}`,
      systemInstruction,
      timeoutMs: options?.timeoutMs ?? CURATION_GEMINI_BATCH_TIMEOUT_MS,
      responseSchema: CLEAN_NAME_AND_BRAND_BATCH_RESPONSE_SCHEMA,
    };

    try {
      let response;
      try {
        response = await generateWithOptimalThinking(clientEntry.client, generateParams);
      } catch (primaryError) {
        if (clientEntry.usesVertexExpress && isVertexAuthOrEndpointError(primaryError)) {
          if (clientEntry.config.apiKey) {
            vertexExpressRejectedKeys.add(clientEntry.config.apiKey);
          }
          const standardFallback = getGeminiClient(options?.envSource, {
            forceStandardApi: true,
          });
          if (standardFallback) {
            response = await generateWithOptimalThinking(standardFallback.client, generateParams);
          } else {
            throw primaryError;
          }
        } else {
          throw primaryError;
        }
      }

      const parsed = parseAiJsonResponse((response.text ?? '').trim());
      const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
      const inputById = new Map(chunk.map((c) => [c.id, c]));

      for (const entry of rawItems) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        const id = typeof rec.id === 'string' ? rec.id.trim() : '';
        if (!id || !inputById.has(id)) continue;
        const original = inputById.get(id)!;
        const cleanName = sanitizeCleanDisplayName(rec.clean_display_name, {
          unit: original.unidade ?? undefined,
          priceBasis: original.priceBasis ?? undefined,
          ean: original.ean ?? undefined,
          sourceTexts: [original.descricao, original.commercial_name, original.tamanho],
        });
        const cleanBrand = normalizeBrand(rec.brand, {
          productTitle: cleanName || original.commercial_name || original.descricao,
        });
        if (cleanName) {
          results.set(id, {
            id,
            clean_display_name: cleanName,
            brand: cleanBrand,
          });
        }
      }
    } catch {
      // Isola falhas de lote sem interromper os demais chunks
    }
  }

  return results;
}

/**
 * Classificação em lote com isolamento estrito por item (sem "tudo ou nada"):
 * - NUNCA agrupa múltiplos produtos em um único array JSON na mesma chamada à IA.
 * - Executa a função individual `suggestCurationWithGemini` em fila com
 *   concorrência controlada (3 a 5 chamadas simultâneas via `Promise.allSettled`).
 * - Contabiliza sucessos e falhas individualmente sem derrubar os demais itens do lote.
 */
export async function suggestCurationBatchWithGemini(
  inputs: ReadonlyArray<CurationSuggestInput>,
  options?: {
    envSource?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    concurrency?: number;
    singleClassifier?: CurationAiSuggestFn;
  },
): Promise<CurationAiBatchResult> {
  const resultsById = new Map<string, CurationAiSuggestion | null>();
  const errorsById = new Map<string, string>();
  if (inputs.length === 0) {
    return {
      resultsById,
      errorsById,
      succeededCount: 0,
      failedCount: 0,
      model: CURATION_GEMINI_MODEL,
    };
  }

  const singleClassifier: CurationAiSuggestFn =
    options?.singleClassifier ??
    ((inp) =>
      suggestCurationWithGemini(inp, {
        envSource: options?.envSource,
        timeoutMs: options?.timeoutMs,
      }));

  // Verifica chave configurada antecipadamente quando não há classificador injetado
  if (!options?.singleClassifier) {
    const config = resolveGeminiServerConfig(options?.envSource);
    if (!config.configured) {
      const msg = 'GEMINI_API_KEY não configurada no servidor.';
      for (const inp of inputs) {
        resultsById.set(inp.id, null);
        errorsById.set(inp.id, msg);
      }
      return {
        resultsById,
        errorsById,
        succeededCount: 0,
        failedCount: inputs.length,
        model: CURATION_GEMINI_MODEL,
        batchError: msg,
      };
    }
  }

  const concurrency = Math.max(
    1,
    Math.min(
      CURATION_GEMINI_MAX_CONCURRENCY,
      Math.floor(options?.concurrency ?? CURATION_GEMINI_DEFAULT_CONCURRENCY),
    ),
  );

  let succeededCount = 0;
  let failedCount = 0;

  for (let start = 0; start < inputs.length; start += concurrency) {
    const wave = inputs.slice(start, start + concurrency);
    const settled = await Promise.allSettled(
      wave.map(async (inp) => {
        const suggestion = await singleClassifier(inp);
        return { id: inp.id, input: inp, suggestion };
      }),
    );

    for (let i = 0; i < settled.length; i += 1) {
      const outcome = settled[i]!;
      const waveInput = wave[i]!;
      if (outcome.status === 'fulfilled') {
        const { suggestion } = outcome.value;
        if (suggestion.out_of_scope === true) {
          resultsById.set(waveInput.id, suggestion);
          succeededCount += 1;
          continue;
        }
        const normalized = validateGeminiSuggestionStrict(
          suggestion as unknown as Record<string, unknown>,
          waveInput,
          suggestion.model || CURATION_GEMINI_MODEL,
        );
        if (normalized) {
          resultsById.set(waveInput.id, normalized);
          succeededCount += 1;
        } else {
          resultsById.set(waveInput.id, null);
          failedCount += 1;
          errorsById.set(
            waveInput.id,
            suggestion.justificativa ||
              'A IA não retornou os 5 níveis canônicos válidos para este item.',
          );
        }
      } else {
        resultsById.set(waveInput.id, null);
        failedCount += 1;
        const reason =
          outcome.reason instanceof CurationAiError
            ? outcome.reason.message
            : outcome.reason instanceof Error && outcome.reason.message.trim().length > 0
              ? outcome.reason.message.trim()
              : formatGeminiSdkErrorReason(outcome.reason);
        errorsById.set(waveInput.id, reason);
      }
    }
  }

  return {
    resultsById,
    errorsById,
    succeededCount,
    failedCount,
    model: CURATION_GEMINI_MODEL,
  };
}
