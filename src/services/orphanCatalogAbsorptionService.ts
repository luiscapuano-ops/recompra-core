import { getDb } from '../config/firebase.ts';
import { normalizeBrand } from '../engines/catalogSanitization.ts';
import {
  CURATION_GEMINI_MODEL,
  sanitizeCleanDisplayName,
  suggestCurationWithGemini,
  type CurationAiSuggestFn,
  type CurationAiSuggestion,
  type CurationSuggestInput,
} from '../engines/curationAiSuggester.ts';
import {
  isDiscardableCheckoutBagItem,
  resolveConceptualPriceBasis,
  stripDiacritics,
  validateGs1Gtin,
} from '../engines/ingestion.ts';
import {
  deriveDimensionalFieldsFromTaxonomy,
  extractNormalizedPackageSize,
} from '../engines/skuPlausibility.ts';
import {
  buildSubcategoriesByMacroMap,
  canonicalizeHomeStorageLocation,
  hasExplicitAlcoholFreeEvidence,
  hasExplicitProteinBeverageEvidence,
  isAlcoholFreeTaxonomyKey,
  isIsotonicTaxonomyKey,
  resolveAlcoholicFallbackTaxonomyNode,
  resolveProductTaxonomy,
  resolveProteinBeverageTaxonomyNode,
} from '../engines/taxonomy.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  serializeCanonicalGlobalCatalogPatch,
  serializeCanonicalGlobalCatalogWrite,
} from '../engines/globalCatalogSchema.ts';
import {
  extractStrictDeduplicationGtin,
  normalizeCompactDescription,
  resolveCatalogCompactDescriptionKey,
} from './catalogDeduplicationService.ts';
import { extractUserUidFromSubcollectionDocPath } from './catalogPropagationService.ts';
import {
  GLOBAL_CATALOG_COLLECTION,
  PRODUCT_TAXONOMY_COLLECTION,
} from './taxonomyCommercialEnricher.ts';
import {
  evaluateSupermarketScopeGate,
  hasDishwasherMachineOrSolidSignal,
  hasManualLiquidSinkDetergentSignal,
  isDishwasherMachineTaxonomyKey,
  isLiquidSinkDetergentTaxonomyKey,
  isMultiProductBundle,
  resolveActiveEanMappingProductTypeKey,
  validateSkuTaxonomyCoherence,
} from '../engines/catalogQualityGates.ts';

export const ORPHAN_ABSORPTION_SOURCE_NAME = 'historical_orphan_absorption';
export const DEFAULT_ORPHAN_AI_CONCURRENCY = 3;

export type HistoricalOrphanSourceTag =
  | 'recompra_admin_itens'
  | 'products'
  | 'user_products'
  | 'user_compras'
  | 'user_compras_itens'
  | 'user_itens_expandidos';

export interface HistoricalSourceItem {
  source: HistoricalOrphanSourceTag;
  sourceDocId: string;
  uid?: string | null;
  raw: Record<string, unknown>;
}

export interface OfficialTaxonomyNodeRecord {
  product_type_key: string;
  product_type_label: string;
  categoria_macro: string;
  subcategoria: string;
  produto_generico: string;
  onde_guardamos_efetivo: string;
  active?: boolean;
  default_basal_days?: number;
  dimensional_profile?: {
    price_basis?: string;
    unit?: string;
  } | null;
}

export interface OrphanCatalogAbsorptionStore {
  listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>>;
  listOfficialTaxonomyNodes(): Promise<OfficialTaxonomyNodeRecord[]>;
  listHistoricalSourceItems(): Promise<HistoricalSourceItem[]>;
  createCatalogDocIfAbsent(
    docId: string,
    payload: Record<string, unknown>,
  ): Promise<'created' | 'already_exists'>;
  patchCatalogDocIfNotManualOverride?(
    docId: string,
    patch: Record<string, unknown>,
  ): Promise<'updated' | 'skipped'>;
}

export interface AbsorbOrphanCatalogItemsOptions {
  dryRun?: boolean;
  useAiClassification?: boolean;
  aiConcurrency?: number;
  maxItems?: number;
  reclassifyUnclassifiedExisting?: boolean;
}

export interface AbsorbedOrphanItemSummary {
  catalog_id: string;
  descricao_original: string;
  compact_description_key: string;
  gtin: string | null;
  product_type_key: string;
  categoria_macro: string;
  subcategoria: string;
  produto_generico: string;
  onde_guardamos_efetivo: string;
  tamanho: string | null;
  price_basis: string;
  unidade_efetiva: string;
  classification_mode: 'existing_taxonomy' | 'gemini' | 'deterministic_fallback';
  sources: HistoricalOrphanSourceTag[];
}

export interface AbsorbOrphanCatalogItemsResult {
  ok: true;
  dryRun: boolean;
  scannedSources: Record<HistoricalOrphanSourceTag, number>;
  totalHistoricalItemsScanned: number;
  skippedSyntheticOrInvalid: number;
  skippedAlreadyInCatalog: number;
  orphansDetected: number;
  absorbedCount: number;
  reclassifiedExistingCount?: number;
  classifiedByAiCount: number;
  classifiedFromExistingTaxonomyCount: number;
  classifiedByFallbackCount: number;
  failedCount: number;
  createdCatalogIds: string[];
  items: AbsorbedOrphanItemSummary[];
}

export interface OrphanCatalogAbsorptionDeps {
  store?: OrphanCatalogAbsorptionStore;
  aiClassifier?: CurationAiSuggestFn;
  envSource?: NodeJS.ProcessEnv;
  nowFn?: () => Date;
}

function readString(obj: Record<string, unknown>, keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function readPositiveNumber(obj: Record<string, unknown>, keys: ReadonlyArray<string>): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val.trim().replace(',', '.'));
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return null;
}

function normalizeGtinForComparison(gtin: string): string {
  const stripped = gtin.replace(/^0+/, '');
  return stripped.length > 0 ? stripped : gtin;
}

function isWeighableScaleCode13(digits: string): boolean {
  return digits.length === 13 && digits.startsWith('2');
}

/**
 * Extrai GTIN/EAN estritamente válido (8, 12, 13 ou 14 dígitos GS1 com dígito verificador válido,
 * nunca código interno de balança iniciado em 2 com 13 dígitos nem códigos internos de loja).
 */
export function extractValidHistoricalGtin(raw: Record<string, unknown>): string | null {
  const directCandidates: unknown[] = [
    raw.gtin,
    raw.ean,
    raw.codigoBarras,
    raw.codigo_barras,
    raw.barcode,
  ];

  for (const candidate of directCandidates) {
    if (typeof candidate !== 'string' && typeof candidate !== 'number') continue;
    const text = String(candidate).trim();
    if (!text) continue;
    if (/^(occ|sug)::/i.test(text) || /sem\s*gtin/i.test(text)) continue;
    const digits = text.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 14) continue;
    if (isWeighableScaleCode13(digits)) continue;
    if (validateGs1Gtin(digits).valid) {
      return digits;
    }
  }

  // Fallback para `codigo_original` / `codigoProduto` apenas quando NÃO marcado como CODIGO_INTERNO
  // e somente se tiver 12..14 dígitos com dígito verificador GS1 válido (evita códigos internos 8-9 dígitos).
  const tipoCodigo = readString(raw, ['tipo_codigo', 'tipoCodigo']).toUpperCase();
  if (tipoCodigo !== 'CODIGO_INTERNO') {
    const secondaryCandidates: unknown[] = [
      raw.codigo_original,
      raw.codigoProduto,
      raw.codigo_produto,
    ];
    for (const candidate of secondaryCandidates) {
      if (typeof candidate !== 'string' && typeof candidate !== 'number') continue;
      const digits = String(candidate).replace(/\D/g, '');
      const minLen = tipoCodigo === 'EAN' || tipoCodigo === 'GTIN' ? 8 : 12;
      if (digits.length < minLen || digits.length > 14) continue;
      if (isWeighableScaleCode13(digits)) continue;
      if (validateGs1Gtin(digits).valid) {
        return digits;
      }
    }
  }

  return null;
}

/**
 * Filtra cartões sintéticos de descoberta/ocasião (ex.: `occ::...`, `sug::...`,
 * `origem_cadastro === 'sugestao_descoberta'` sem histórico real de compra) para que
 * apenas itens reais do histórico de compras sejam absorvidos no catálogo master.
 */
export function isSyntheticDiscoveryProduct(
  source: HistoricalOrphanSourceTag,
  sourceDocId: string,
  raw: Record<string, unknown>,
): boolean {
  if (source !== 'products' && source !== 'user_products') {
    return false;
  }

  const docIdLower = sourceDocId.trim().toLowerCase();
  const barcodeLower = readString(raw, ['barcode', 'gtin', 'ean']).toLowerCase();
  const origemLower = readString(raw, ['origem_cadastro', 'origem', 'source']).toLowerCase();
  const statusLower = readString(raw, ['status_compra']).toLowerCase();
  const historicoConfirmado = raw.historico_nfce_confirmado === true;
  const ocorrencias = readPositiveNumber(raw, ['total_compras_ocorrencias']) ?? 0;

  if (
    barcodeLower.startsWith('occ::') ||
    barcodeLower.startsWith('sug::') ||
    barcodeLower.startsWith('basal_') ||
    docIdLower.startsWith('prod_occ_') ||
    docIdLower.startsWith('prod_sug_') ||
    docIdLower.startsWith('basal_') ||
    raw.isBasalEstimate === true ||
    raw.is_basal_estimate === true
  ) {
    return true;
  }

  if (
    !historicoConfirmado &&
    ocorrencias === 0 &&
    (origemLower === 'sugestao_descoberta' ||
      origemLower === 'basal_v6' ||
      origemLower === 'basal' ||
      statusLower === 'nunca_comprado')
  ) {
    return true;
  }

  // Bloqueia placeholders genéricos em `users/{uid}/products` sem lastro de NF, sem EAN válido e sem marca
  const hasRealPurchaseTimestamp = Boolean(
    readString(raw, [
      'ultima_compra_data',
      'primeira_compra_data',
      'last_purchase_date',
      'lastPurchaseDate',
    ]),
  );
  const validGtin = extractStrictDeduplicationGtin(raw);
  const brand = readString(raw, ['brand', 'marca']);
  const size = readString(raw, ['size', 'tamanho', 'embalagem']);
  const priceEst = readPositiveNumber(raw, ['preco_estimado', 'ultimo_preco', 'last_price']) ?? 0;

  if (
    !historicoConfirmado &&
    ocorrencias === 0 &&
    !hasRealPurchaseTimestamp &&
    !validGtin &&
    !brand &&
    !size &&
    priceEst === 0
  ) {
    return true;
  }

  return false;
}

function extractHistoricalDescription(raw: Record<string, unknown>): {
  descricaoOriginal: string;
  descricaoNormalizada: string;
} {
  const descricaoOriginal = readString(raw, [
    'descricao_original',
    'descricaoOriginal',
    'xProd',
    'xprod',
    'descricao_raw',
    'descricao',
    'produto',
    'item_name',
    'name',
    'nome',
    'title',
    'titulo',
    'descricao_normalizada',
    'descricaoNormalizada',
    'skuDescritivo',
  ]);
  const descricaoNormalizada =
    readString(raw, [
      'descricao_normalizada',
      'descricaoNormalizada',
      'skuDescritivo',
      'descricao',
      'produto',
      'name',
      'nome',
      'xProd',
    ]) || descricaoOriginal;

  return {
    descricaoOriginal,
    descricaoNormalizada,
  };
}

function buildFormattedPackagingHint(raw: Record<string, unknown>): string | null {
  const direct = readString(raw, ['tamanho', 'size', 'embalagem']);
  if (direct) return direct;

  const valor = readPositiveNumber(raw, ['embalagem_valor', 'quantidadeEmbalagem']);
  const unidade = readString(raw, ['embalagem_unidade', 'unidadeMedidaSku']);
  if (valor !== null && unidade) {
    return `${valor}${unidade}`;
  }
  return null;
}

function looksLikeMeaningfulDescription(text: string): boolean {
  const compact = normalizeCompactDescription(text);
  if (compact.length < 3) return false;
  // Rejeita strings puramente numéricas (códigos soltos sem nome)
  if (!/[A-Z]/.test(compact)) return false;
  return true;
}

interface AggregatedOrphanCandidate {
  key: string;
  gtin: string | null;
  compactKey: string;
  descricaoOriginal: string;
  descricaoNormalizada: string;
  marca: string | null;
  tamanhoHint: string | null;
  ncm: string | null;
  unidadeHint: string | null;
  mercado: string | null;
  existingProductTypeKey: string | null;
  sources: Set<HistoricalOrphanSourceTag>;
}

function normalizeToken(value: string): string {
  return stripDiacritics(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const UNCLASSIFIED_VALUE_SET = new Set([
  '',
  'nao classificado',
  'nao_classificado',
  'nao-classificado',
  'sem categoria',
  'sem_categoria',
  'outros',
  'pendente',
  'pendente curadoria',
  'pendente_curadoria',
  'curadoria pendente',
  'unknown',
]);

function isUnclassifiedLabel(raw: unknown): boolean {
  if (typeof raw !== 'string') return true;
  const norm = normalizeToken(raw);
  return UNCLASSIFIED_VALUE_SET.has(norm);
}

export function isCatalogDocUnclassified(
  doc: Record<string, unknown>,
  taxonomyByKey: Map<string, OfficialTaxonomyNodeRecord>,
): boolean {
  if (doc.manual_override === true) return false;
  const rawKey = readString(doc, ['product_type_key']).toLowerCase();
  const rawMacro = readString(doc, ['categoria_macro']);
  const rawSub = readString(doc, ['subcategoria']);
  const rawGen = readString(doc, ['produto_generico']);

  if (
    isUnclassifiedLabel(rawKey) ||
    isUnclassifiedLabel(rawMacro) ||
    isUnclassifiedLabel(rawSub) ||
    isUnclassifiedLabel(rawGen)
  ) {
    return true;
  }

  if (taxonomyByKey.size > 0 && !taxonomyByKey.has(rawKey) && doc.needs_curation === true) {
    return true;
  }

  return false;
}

const TOKEN_STOPWORDS = new Set([
  'de',
  'da',
  'do',
  'das',
  'dos',
  'e',
  'em',
  'para',
  'com',
  'sem',
  'por',
  'na',
  'no',
  'un',
  'kg',
  'gr',
  'ml',
  'lt',
  'pc',
  'pct',
  'cx',
  'tp',
  'pet',
  'plus',
  'trad',
  'orig',
]);

function tokenizeForTaxonomyScore(text: string): Set<string> {
  const tokens = normalizeToken(text)
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !TOKEN_STOPWORDS.has(t) && !/^\d+[a-z]*$/.test(t));
  return new Set(tokens);
}

function findOfficialNodeForClassification(
  taxonomyByKey: Map<string, OfficialTaxonomyNodeRecord>,
  taxonomyList: ReadonlyArray<OfficialTaxonomyNodeRecord>,
  candidate: {
    product_type_key?: string | null;
    categoria_macro?: string | null;
    subcategoria?: string | null;
    produto_generico?: string | null;
    rawDescription?: string | null;
    ncm?: string | null;
  },
): OfficialTaxonomyNodeRecord | null {
  const isNodeCoherent = (node: OfficialTaxonomyNodeRecord): boolean => {
    if (!candidate.rawDescription) return true;
    return validateSkuTaxonomyCoherence({
      description: candidate.rawDescription,
      ncm: candidate.ncm ?? null,
      productTypeKey: node.product_type_key,
      categoriaMacro: node.categoria_macro,
      subcategoria: node.subcategoria,
    }).coherent;
  };

  const rawKey = (candidate.product_type_key ?? '').trim().toLowerCase();
  if (rawKey && taxonomyByKey.has(rawKey)) {
    const direct = taxonomyByKey.get(rawKey)!;
    return isNodeCoherent(direct) ? direct : null;
  }

  const macroNorm = normalizeToken(candidate.categoria_macro ?? '');
  const subNorm = normalizeToken(candidate.subcategoria ?? '');
  const genNorm = normalizeToken(candidate.produto_generico ?? '');

  if (genNorm && !UNCLASSIFIED_VALUE_SET.has(genNorm)) {
    // 1. Match exato em subcategoria + produto_generico
    const exactSubGen = taxonomyList.find(
      (node) =>
        normalizeToken(node.subcategoria) === subNorm &&
        normalizeToken(node.produto_generico) === genNorm &&
        isNodeCoherent(node),
    );
    if (exactSubGen) return exactSubGen;

    // 2. Match exato em produto_generico dentro da mesma categoria_macro
    const exactMacroGen = taxonomyList.find(
      (node) =>
        (!macroNorm || normalizeToken(node.categoria_macro) === macroNorm) &&
        normalizeToken(node.produto_generico) === genNorm &&
        isNodeCoherent(node),
    );
    if (exactMacroGen) return exactMacroGen;

    // 3. Match por produto_generico em toda a taxonomia oficial
    const anyGen = taxonomyList.find(
      (node) => normalizeToken(node.produto_generico) === genNorm && isNodeCoherent(node),
    );
    if (anyGen) return anyGen;
  }

  // 4. Match léxico de alta confiança (exige sobreposição real de produto_generico + coerência semântica;
  // nunca aceita palavra genérica isolada nem fallback cego de mesma subcategoria/macro)
  if (taxonomyList.length > 0) {
    const queryText = [
      rawKey.replace(/__/g, ' ').replace(/_/g, ' '),
      candidate.produto_generico ?? '',
      candidate.subcategoria ?? '',
    ]
      .filter(Boolean)
      .join(' ');
    const queryTokens = tokenizeForTaxonomyScore(queryText);

    if (queryTokens.size > 0) {
      let bestNode: OfficialTaxonomyNodeRecord | null = null;
      let bestScore = 0;

      for (const node of taxonomyList) {
        if (!isNodeCoherent(node)) continue;
        const nodeMacroNorm = normalizeToken(node.categoria_macro);
        const nodeSubNorm = normalizeToken(node.subcategoria);
        const nodeGenTokens = tokenizeForTaxonomyScore(
          `${node.produto_generico} ${node.product_type_label}`,
        );
        const nodeSubTokens = tokenizeForTaxonomyScore(node.subcategoria);

        let genOverlap = 0;
        let score = 0;
        for (const qt of queryTokens) {
          if (nodeGenTokens.has(qt)) {
            score += 4;
            genOverlap += 1;
          } else if (
            Array.from(nodeGenTokens).some(
              (nt) => nt.length >= 5 && qt.length >= 5 && (nt.startsWith(qt) || qt.startsWith(nt)),
            )
          ) {
            score += 2.5;
            genOverlap += 1;
          } else if (nodeSubTokens.has(qt)) {
            score += 1.5;
          }
        }

        if (genOverlap === 0) continue;

        if (macroNorm && !UNCLASSIFIED_VALUE_SET.has(macroNorm) && nodeMacroNorm === macroNorm) {
          score += 2;
        }
        if (subNorm && !UNCLASSIFIED_VALUE_SET.has(subNorm) && nodeSubNorm === subNorm) {
          score += 2.5;
        }

        if (score > bestScore) {
          bestScore = score;
          bestNode = node;
        }
      }

      if (bestNode && bestScore >= 6.5) {
        return bestNode;
      }
    }
  }

  // Sem match de alta confiança: retorna null para encaminhar à Mesa de Curadoria (pending + needs_review: true)
  return null;
}

function buildDeterministicCatalogDocId(gtin: string | null, compactKey: string): string {
  if (gtin) {
    return sanitizeFirestoreDocId(gtin);
  }
  const suffix = compactKey.slice(0, 64) || 'ITEM';
  return sanitizeFirestoreDocId(`SKU_${suffix}`);
}

function buildFallbackSubcategoriesFromOfficialNodes(
  nodes: ReadonlyArray<OfficialTaxonomyNodeRecord>,
): Record<string, string[]> {
  const pairs: Array<{ categoria_macro: string; subcategoria: string }> = [];
  for (const node of nodes) {
    if (node.categoria_macro && node.subcategoria) {
      pairs.push({
        categoria_macro: node.categoria_macro,
        subcategoria: node.subcategoria,
      });
    }
  }
  return buildSubcategoriesByMacroMap(pairs);
}

export interface ResolvedOrphanClassification {
  categoria_macro: string;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  onde_guardamos_efetivo: string;
  clean_display_name?: string;
  dimensionalProfile: { price_basis?: string; unit?: string } | null;
  classificationMode: 'existing_taxonomy' | 'gemini' | 'deterministic_fallback';
  isOfficialNodeMatch: boolean;
}

export interface OfficialTaxonomyClassificationContext {
  taxonomyByKey: Map<string, OfficialTaxonomyNodeRecord>;
  taxonomyList: ReadonlyArray<OfficialTaxonomyNodeRecord>;
  officialKeys: ReadonlyArray<string>;
  subcategoriesByMacro: CurationSuggestInput['subcategoriesByMacro'];
  useAiClassification: boolean;
  aiClassifier?: CurationAiSuggestFn;
  envSource?: NodeJS.ProcessEnv;
}

export function createOfficialTaxonomyClassificationContext(
  taxonomyNodes: ReadonlyArray<OfficialTaxonomyNodeRecord>,
  options?: {
    useAiClassification?: boolean;
    aiClassifier?: CurationAiSuggestFn;
    envSource?: NodeJS.ProcessEnv;
  },
): OfficialTaxonomyClassificationContext {
  const taxonomyByKey = new Map<string, OfficialTaxonomyNodeRecord>();
  for (const node of taxonomyNodes) {
    if (node.active === false) continue;
    const key = node.product_type_key.trim().toLowerCase();
    if (!key) continue;
    taxonomyByKey.set(key, {
      ...node,
      product_type_key: key,
      active: true,
    });
  }
  const taxonomyList = Array.from(taxonomyByKey.values());
  const officialKeys = taxonomyList.map((n) => n.product_type_key);
  const subcategoriesByMacro = buildFallbackSubcategoriesFromOfficialNodes(
    taxonomyList,
  ) as CurationSuggestInput['subcategoriesByMacro'];

  return {
    taxonomyByKey,
    taxonomyList,
    officialKeys,
    subcategoriesByMacro,
    useAiClassification: options?.useAiClassification !== false,
    aiClassifier: options?.aiClassifier,
    envSource: options?.envSource,
  };
}

export async function classifyItemToOfficialTaxonomy(
  candidate: {
    gtin: string | null;
    compactKey: string;
    descricaoOriginal: string;
    marca?: string | null;
    tamanhoHint?: string | null;
    ncm?: string | null;
    unidadeHint?: string | null;
    existingProductTypeKey?: string | null;
  },
  context: OfficialTaxonomyClassificationContext,
): Promise<ResolvedOrphanClassification> {
  const evidenceTexts = [candidate.descricaoOriginal, candidate.tamanhoHint];
  const applyAlcoholFreeGuard = (
    resolved: ResolvedOrphanClassification,
  ): ResolvedOrphanClassification => {
    const guardedCleanName = resolved.clean_display_name
      ? sanitizeCleanDisplayName(resolved.clean_display_name, {
          ean: candidate.gtin,
          sourceTexts: evidenceTexts,
        })
      : undefined;

    // Trava conceitual de precedência Bebida Proteica vs. Isotônico:
    // qualquer bebida pronta com proposta proteica explícita deve ser redirecionada de
    // `isotonicos__isotonico` para `bebidas_proteicas__bebida_proteica`.
    if (
      isIsotonicTaxonomyKey(resolved.product_type_key) &&
      hasExplicitProteinBeverageEvidence(evidenceTexts)
    ) {
      const proteinOfficial =
        context.taxonomyByKey.get('bebidas_proteicas__bebida_proteica') ?? null;
      if (proteinOfficial) {
        return {
          ...resolved,
          categoria_macro: proteinOfficial.categoria_macro,
          subcategoria: proteinOfficial.subcategoria,
          produto_generico: proteinOfficial.produto_generico,
          product_type_key: proteinOfficial.product_type_key,
          product_type_label:
            proteinOfficial.product_type_label || proteinOfficial.produto_generico,
          onde_guardamos_efetivo:
            canonicalizeHomeStorageLocation(proteinOfficial.onde_guardamos_efetivo) ??
            resolved.onde_guardamos_efetivo,
          dimensionalProfile: proteinOfficial.dimensional_profile ?? resolved.dimensionalProfile,
          ...(guardedCleanName ? { clean_display_name: guardedCleanName } : {}),
          isOfficialNodeMatch: true,
        };
      }
      if (context.taxonomyList.length === 0) {
        const proteinFallback = resolveProteinBeverageTaxonomyNode();
        return {
          ...resolved,
          categoria_macro: proteinFallback.categoria_macro,
          subcategoria: proteinFallback.subcategoria,
          produto_generico: proteinFallback.produto_generico,
          product_type_key: proteinFallback.product_type_key,
          product_type_label: proteinFallback.product_type_label,
          onde_guardamos_efetivo: proteinFallback.onde_guardamos_efetivo,
          ...(guardedCleanName ? { clean_display_name: guardedCleanName } : {}),
        };
      }
    }

    // Trava conceitual de precedência Lava-Louças:
    // Detergente para máquina de lavar louças (em pó, tablete, cápsula, pod) JAMAIS
    // pode permanecer em `lava_loucas__detergente_liquido` (nem vice-versa).
    const evidenceJoined = evidenceTexts.filter(Boolean).join(' ');
    if (
      isLiquidSinkDetergentTaxonomyKey(resolved.product_type_key) &&
      hasDishwasherMachineOrSolidSignal(evidenceJoined)
    ) {
      const machineOfficial =
        context.taxonomyByKey.get('lava_loucas__detergente_para_maquina_de_lavar_loucas') ?? null;
      if (machineOfficial) {
        return {
          ...resolved,
          categoria_macro: machineOfficial.categoria_macro,
          subcategoria: machineOfficial.subcategoria,
          produto_generico: machineOfficial.produto_generico,
          product_type_key: machineOfficial.product_type_key,
          product_type_label:
            machineOfficial.product_type_label || machineOfficial.produto_generico,
          onde_guardamos_efetivo:
            canonicalizeHomeStorageLocation(machineOfficial.onde_guardamos_efetivo) ??
            resolved.onde_guardamos_efetivo,
          dimensionalProfile: machineOfficial.dimensional_profile ?? resolved.dimensionalProfile,
          ...(guardedCleanName ? { clean_display_name: guardedCleanName } : {}),
          isOfficialNodeMatch: true,
        };
      }
      if (context.taxonomyList.length === 0) {
        return {
          ...resolved,
          categoria_macro: 'Limpeza e lavanderia',
          subcategoria: 'Lava-Louças',
          produto_generico: 'Detergente para Máquina de Lavar Louças',
          product_type_key: 'lava_loucas__detergente_para_maquina_de_lavar_loucas',
          product_type_label: 'Detergente para Máquina de Lavar Louças',
          onde_guardamos_efetivo: 'Área de serviço',
          ...(guardedCleanName ? { clean_display_name: guardedCleanName } : {}),
        };
      }
    } else if (
      isDishwasherMachineTaxonomyKey(resolved.product_type_key) &&
      hasManualLiquidSinkDetergentSignal(evidenceJoined)
    ) {
      const sinkLiquidOfficial =
        context.taxonomyByKey.get('lava_loucas__detergente_liquido') ?? null;
      if (sinkLiquidOfficial) {
        return {
          ...resolved,
          categoria_macro: sinkLiquidOfficial.categoria_macro,
          subcategoria: sinkLiquidOfficial.subcategoria,
          produto_generico: sinkLiquidOfficial.produto_generico,
          product_type_key: sinkLiquidOfficial.product_type_key,
          product_type_label:
            sinkLiquidOfficial.product_type_label || sinkLiquidOfficial.produto_generico,
          onde_guardamos_efetivo:
            canonicalizeHomeStorageLocation(sinkLiquidOfficial.onde_guardamos_efetivo) ??
            resolved.onde_guardamos_efetivo,
          dimensionalProfile:
            sinkLiquidOfficial.dimensional_profile ?? resolved.dimensionalProfile,
          ...(guardedCleanName ? { clean_display_name: guardedCleanName } : {}),
          isOfficialNodeMatch: true,
        };
      }
      if (context.taxonomyList.length === 0) {
        return {
          ...resolved,
          categoria_macro: 'Limpeza e lavanderia',
          subcategoria: 'Lava-Louças',
          produto_generico: 'Detergente Líquido',
          product_type_key: 'lava_loucas__detergente_liquido',
          product_type_label: 'Detergente Líquido',
          onde_guardamos_efetivo: 'Área de serviço',
          ...(guardedCleanName ? { clean_display_name: guardedCleanName } : {}),
        };
      }
    }

    if (
      !isAlcoholFreeTaxonomyKey(resolved.product_type_key) ||
      hasExplicitAlcoholFreeEvidence(evidenceTexts)
    ) {
      return {
        ...resolved,
        ...(guardedCleanName ? { clean_display_name: guardedCleanName } : {}),
      };
    }

    const fallbackCanonical = resolveAlcoholicFallbackTaxonomyNode({
      currentKey: resolved.product_type_key,
      evidenceTexts,
      availableKeys: context.taxonomyByKey.size > 0 ? context.taxonomyByKey.keys() : undefined,
    });
    const officialFallback = fallbackCanonical
      ? context.taxonomyByKey.get(fallbackCanonical.product_type_key.toLowerCase()) ?? null
      : null;

    if (officialFallback) {
      return {
        ...resolved,
        categoria_macro: officialFallback.categoria_macro,
        subcategoria: officialFallback.subcategoria,
        produto_generico: officialFallback.produto_generico,
        product_type_key: officialFallback.product_type_key,
        product_type_label:
          officialFallback.product_type_label || officialFallback.produto_generico,
        onde_guardamos_efetivo:
          canonicalizeHomeStorageLocation(officialFallback.onde_guardamos_efetivo) ??
          resolved.onde_guardamos_efetivo,
        dimensionalProfile: officialFallback.dimensional_profile ?? resolved.dimensionalProfile,
        ...(guardedCleanName ? { clean_display_name: guardedCleanName } : {}),
        isOfficialNodeMatch: true,
      };
    }

    if (fallbackCanonical && context.taxonomyList.length === 0) {
      return {
        ...resolved,
        categoria_macro: fallbackCanonical.categoria_macro,
        subcategoria: fallbackCanonical.subcategoria,
        produto_generico: fallbackCanonical.produto_generico,
        product_type_key: fallbackCanonical.product_type_key,
        product_type_label: fallbackCanonical.product_type_label,
        onde_guardamos_efetivo:
          canonicalizeHomeStorageLocation(fallbackCanonical.onde_guardamos_efetivo) ??
          resolved.onde_guardamos_efetivo,
        ...(guardedCleanName ? { clean_display_name: guardedCleanName } : {}),
      };
    }

    return {
      ...resolved,
      categoria_macro: '',
      subcategoria: '',
      produto_generico: '',
      product_type_key: '',
      product_type_label: '',
      onde_guardamos_efetivo: '',
      ...(guardedCleanName ? { clean_display_name: guardedCleanName } : {}),
      isOfficialNodeMatch: false,
    };
  };

  // Portão 1: bloqueio imediato por NCM / domínio fora de supermercado
  const scopeGate = evaluateSupermarketScopeGate({
    ncm: candidate.ncm ?? null,
    description: candidate.descricaoOriginal,
  });
  if (!scopeGate.in_scope) {
    return {
      categoria_macro: '',
      subcategoria: '',
      produto_generico: '',
      product_type_key: '',
      product_type_label: '',
      onde_guardamos_efetivo: '',
      dimensionalProfile: null,
      classificationMode: 'deterministic_fallback',
      isOfficialNodeMatch: false,
    };
  }

  // 1. Se o item histórico já estiver validamente mapeado em um dos nós oficiais ativos de product_taxonomy
  const activeKeySet = new Set(context.taxonomyByKey.keys());
  const validatedExistingKey = resolveActiveEanMappingProductTypeKey(
    candidate.existingProductTypeKey,
    activeKeySet,
  );
  if (validatedExistingKey) {
    const existingNode = context.taxonomyByKey.get(validatedExistingKey);
    if (
      existingNode &&
      validateSkuTaxonomyCoherence({
        description: candidate.descricaoOriginal,
        ncm: candidate.ncm ?? null,
        productTypeKey: existingNode.product_type_key,
        categoriaMacro: existingNode.categoria_macro,
        subcategoria: existingNode.subcategoria,
      }).coherent
    ) {
      return applyAlcoholFreeGuard({
        categoria_macro: existingNode.categoria_macro,
        subcategoria: existingNode.subcategoria,
        produto_generico: existingNode.produto_generico,
        product_type_key: existingNode.product_type_key,
        product_type_label: existingNode.product_type_label || existingNode.produto_generico,
        onde_guardamos_efetivo:
          canonicalizeHomeStorageLocation(existingNode.onde_guardamos_efetivo) ??
          existingNode.onde_guardamos_efetivo,
        dimensionalProfile: existingNode.dimensional_profile ?? null,
        classificationMode: 'existing_taxonomy',
        isOfficialNodeMatch: true,
      });
    }
  }

  // 2. Classificação imediata via gemini-3.5-flash-lite restrita à taxonomia oficial (com 1 retry em falha transitória)
  if (context.useAiClassification) {
    const aiInput: CurationSuggestInput = {
      id: candidate.gtin ?? candidate.compactKey,
      descricao: candidate.descricaoOriginal,
      descricao_original: candidate.descricaoOriginal,
      ean: candidate.gtin,
      marca: candidate.marca ?? null,
      tamanho: candidate.tamanhoHint ?? null,
      ncm: candidate.ncm ?? null,
      subcategoriesByMacro: context.subcategoriesByMacro,
      existingProductTypeKeys: context.officialKeys,
      ...(context.taxonomyList.length > 0
        ? {
            activeTaxonomyNodes: context.taxonomyList,
            enforceActiveWhitelist: true,
          }
        : {}),
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const suggestion: CurationAiSuggestion = context.aiClassifier
          ? await context.aiClassifier(aiInput)
          : await suggestCurationWithGemini(aiInput, { envSource: context.envSource });

        if (
          suggestion &&
          (!isUnclassifiedLabel(suggestion.product_type_key) ||
            !isUnclassifiedLabel(suggestion.categoria_macro))
        ) {
          const matchedNode = findOfficialNodeForClassification(
            context.taxonomyByKey,
            context.taxonomyList,
            {
              ...suggestion,
              rawDescription: candidate.descricaoOriginal,
              ncm: candidate.ncm ?? null,
            },
          );
          if (matchedNode) {
            return applyAlcoholFreeGuard({
              categoria_macro: matchedNode.categoria_macro,
              subcategoria: matchedNode.subcategoria,
              produto_generico: matchedNode.produto_generico,
              product_type_key: matchedNode.product_type_key,
              product_type_label: matchedNode.product_type_label || matchedNode.produto_generico,
              onde_guardamos_efetivo:
                canonicalizeHomeStorageLocation(matchedNode.onde_guardamos_efetivo) ??
                canonicalizeHomeStorageLocation(suggestion.onde_guardamos_efetivo) ??
                'Despensa/Armário',
              ...(suggestion.clean_display_name
                ? { clean_display_name: suggestion.clean_display_name }
                : {}),
              dimensionalProfile: matchedNode.dimensional_profile ?? null,
              classificationMode: 'gemini',
              isOfficialNodeMatch: true,
            });
          }

          // Somente aceita chave não listada se não houver tabela oficial carregada (testes offline sem whitelist).
          // Com whitelist ativa de product_taxonomy carregada, chaves inventadas são estritamente bloqueadas.
          if (
            context.taxonomyList.length === 0 &&
            !isUnclassifiedLabel(suggestion.categoria_macro) &&
            !isUnclassifiedLabel(suggestion.subcategoria) &&
            !isUnclassifiedLabel(suggestion.produto_generico) &&
            !isUnclassifiedLabel(suggestion.product_type_key)
          ) {
            return applyAlcoholFreeGuard({
              categoria_macro: suggestion.categoria_macro,
              subcategoria: suggestion.subcategoria,
              produto_generico: suggestion.produto_generico,
              product_type_key: suggestion.product_type_key,
              product_type_label: suggestion.product_type_label || suggestion.produto_generico,
              onde_guardamos_efetivo:
                canonicalizeHomeStorageLocation(suggestion.onde_guardamos_efetivo) ??
                'Despensa/Armário',
              ...(suggestion.clean_display_name
                ? { clean_display_name: suggestion.clean_display_name }
                : {}),
              dimensionalProfile: null,
              classificationMode: 'gemini',
              isOfficialNodeMatch: true,
            });
          }
        }
        break;
      } catch {
        if (attempt === 0 && !context.aiClassifier) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
        // Fallback determinístico abaixo caso Gemini esteja indisponível após retry
      }
    }
  }

  // 3. Fallback determinístico canônico (ancorado na taxonomia oficial — nunca retorna "Não classificado")
  const deterministic = resolveProductTaxonomy({
    item: {
      descricao_raw: candidate.descricaoOriginal,
      unidade_raw: candidate.unidadeHint ?? undefined,
      ncm: candidate.ncm ?? undefined,
    },
  });
  const detTax = deterministic.taxonomy;

  const matchedFallbackNode = findOfficialNodeForClassification(
    context.taxonomyByKey,
    context.taxonomyList,
    {
      product_type_key: isUnclassifiedLabel(detTax.product_type_key) ? '' : detTax.product_type_key,
      categoria_macro: isUnclassifiedLabel(detTax.categoria_macro) ? '' : detTax.categoria_macro,
      subcategoria: isUnclassifiedLabel(detTax.subcategoria) ? '' : detTax.subcategoria,
      produto_generico: isUnclassifiedLabel(detTax.produto_generico) ? '' : detTax.produto_generico,
      rawDescription: candidate.descricaoOriginal,
      ncm: candidate.ncm ?? null,
    },
  );

  if (matchedFallbackNode) {
    return applyAlcoholFreeGuard({
      categoria_macro: matchedFallbackNode.categoria_macro,
      subcategoria: matchedFallbackNode.subcategoria,
      produto_generico: matchedFallbackNode.produto_generico,
      product_type_key: matchedFallbackNode.product_type_key,
      product_type_label:
        matchedFallbackNode.product_type_label || matchedFallbackNode.produto_generico,
      onde_guardamos_efetivo:
        canonicalizeHomeStorageLocation(matchedFallbackNode.onde_guardamos_efetivo) ??
        'Despensa/Armário',
      dimensionalProfile: matchedFallbackNode.dimensional_profile ?? null,
      classificationMode: 'deterministic_fallback',
      isOfficialNodeMatch: true,
    });
  }

  // Portão 3: proíbe forçar vizinho incorreto ou criar chave ad-hoc mercearia_geral__*;
  // mantém pendente para a Mesa de Curadoria.
  return {
    categoria_macro: '',
    subcategoria: '',
    produto_generico: '',
    product_type_key: '',
    product_type_label: '',
    onde_guardamos_efetivo: '',
    dimensionalProfile: null,
    classificationMode: 'deterministic_fallback',
    isOfficialNodeMatch: false,
  };
}

async function classifyOrphanCandidate(
  candidate: AggregatedOrphanCandidate,
  context: OfficialTaxonomyClassificationContext,
): Promise<ResolvedOrphanClassification> {
  return classifyItemToOfficialTaxonomy(candidate, context);
}

/**
 * Varre todos os itens históricos de compras dos usuários (`recompra_admin_itens`, `products`,
 * `users/{uid}/products`, `users/{uid}/compras` — array `itens` e subcoleção `itens` — e
 * `users/{uid}/itens_expandidos`), detecta os itens que ainda não existem em
 * `global_products_catalog` (nem por GTIN válido nem por `compact_description_key`) e cria
 * automaticamente seus documentos canônicos classificados via `gemini-3.5-flash-lite` contra
 * a taxonomia oficial (`product_taxonomy`).
 *
 * Idempotente: nunca sobrescreve documentos existentes nem registros com `manual_override`.
 */
export async function absorbOrphanHistoricalItemsToCatalog(
  options?: AbsorbOrphanCatalogItemsOptions,
  deps?: OrphanCatalogAbsorptionDeps,
): Promise<AbsorbOrphanCatalogItemsResult> {
  const dryRun = options?.dryRun === true;
  const useAiClassification = options?.useAiClassification !== false;
  const aiConcurrency = Math.max(
    1,
    Math.min(5, Math.floor(options?.aiConcurrency ?? DEFAULT_ORPHAN_AI_CONCURRENCY)),
  );
  const store = deps?.store ?? new FirestoreOrphanCatalogAbsorptionStore();
  const nowIso = (deps?.nowFn ?? (() => new Date()))().toISOString();

  const [catalogDocs, taxonomyNodes, historicalItems] = await Promise.all([
    store.listCatalogDocs(),
    store.listOfficialTaxonomyNodes(),
    store.listHistoricalSourceItems(),
  ]);

  // 1. Indexa catálogo existente por GTIN válido, compact_description_key e docId
  const existingGtins = new Set<string>();
  const existingCompactKeys = new Set<string>();
  const existingDocIds = new Set<string>();

  for (const doc of catalogDocs) {
    existingDocIds.add(doc.id);
    const gtin = extractStrictDeduplicationGtin(doc);
    if (gtin) {
      existingGtins.add(gtin);
      existingGtins.add(normalizeGtinForComparison(gtin));
    }
    const compactKey = resolveCatalogCompactDescriptionKey(doc);
    if (compactKey) {
      existingCompactKeys.add(compactKey);
    }
    const altOrigKey = normalizeCompactDescription(
      readString(doc, ['descricao_original', 'descricaoOriginal']),
    );
    if (altOrigKey) existingCompactKeys.add(altOrigKey);
    const altDescKey = normalizeCompactDescription(readString(doc, ['descricao', 'nome']));
    if (altDescKey) existingCompactKeys.add(altDescKey);
  }

  // 2. Indexa os 88 nós oficiais de product_taxonomy
  const taxonomyByKey = new Map<string, OfficialTaxonomyNodeRecord>();
  for (const node of taxonomyNodes) {
    const key = node.product_type_key.trim().toLowerCase();
    if (!key) continue;
    taxonomyByKey.set(key, {
      ...node,
      product_type_key: key,
    });
  }
  const taxonomyList = Array.from(taxonomyByKey.values());
  const officialKeys = taxonomyList.map((n) => n.product_type_key);
  const subcategoriesByMacro = buildFallbackSubcategoriesFromOfficialNodes(
    taxonomyList,
  ) as CurationSuggestInput['subcategoriesByMacro'];

  // 3. Varre histórico e agrupa órfãos únicos em memória
  const scannedSources: Record<HistoricalOrphanSourceTag, number> = {
    recompra_admin_itens: 0,
    products: 0,
    user_products: 0,
    user_compras: 0,
    user_compras_itens: 0,
    user_itens_expandidos: 0,
  };

  let skippedSyntheticOrInvalid = 0;
  let skippedAlreadyInCatalog = 0;

  const orphansByKey = new Map<string, AggregatedOrphanCandidate>();
  const orphanKeyByGtin = new Map<string, string>();
  const orphanKeyByCompact = new Map<string, string>();

  for (const entry of historicalItems) {
    scannedSources[entry.source] = (scannedSources[entry.source] ?? 0) + 1;

    if (isSyntheticDiscoveryProduct(entry.source, entry.sourceDocId, entry.raw)) {
      skippedSyntheticOrInvalid += 1;
      continue;
    }

    const { descricaoOriginal, descricaoNormalizada } = extractHistoricalDescription(entry.raw);
    const entryNcm = readString(entry.raw, ['ncm', 'NCM', 'codigo_ncm']) || null;
    if (
      !looksLikeMeaningfulDescription(descricaoOriginal) ||
      isDiscardableCheckoutBagItem({ descricao: descricaoOriginal, ncm: entryNcm })
    ) {
      skippedSyntheticOrInvalid += 1;
      continue;
    }

    const compactKey = normalizeCompactDescription(descricaoOriginal);
    const validGtin = extractValidHistoricalGtin(entry.raw);
    const normalizedGtin = validGtin ? normalizeGtinForComparison(validGtin) : null;

    const alreadyMatchedByGtin =
      Boolean(validGtin && existingGtins.has(validGtin)) ||
      Boolean(normalizedGtin && existingGtins.has(normalizedGtin));
    const alreadyMatchedByCompact = Boolean(compactKey && existingCompactKeys.has(compactKey));

    if (alreadyMatchedByGtin || alreadyMatchedByCompact) {
      skippedAlreadyInCatalog += 1;
      continue;
    }

    // Deduplica órfãos entre múltiplas compras/coleções históricas sem colapsar GTINs conflitantes
    let targetGroupKey: string | null = null;
    if (validGtin) {
      targetGroupKey =
        orphanKeyByGtin.get(validGtin) ??
        (normalizedGtin ? orphanKeyByGtin.get(normalizedGtin) : undefined) ??
        null;
    }
    if (!targetGroupKey && compactKey) {
      const existingByCompact = orphanKeyByCompact.get(compactKey);
      if (existingByCompact) {
        const group = orphansByKey.get(existingByCompact);
        // Só agrupa por compactKey se não houver GTIN conflitante
        if (!group?.gtin || !validGtin || normalizeGtinForComparison(group.gtin) === normalizedGtin) {
          targetGroupKey = existingByCompact;
        }
      }
    }

    const marca = readString(entry.raw, ['marca', 'brand', 'fabricante']) || null;
    const tamanhoHint = buildFormattedPackagingHint(entry.raw);
    const ncm = readString(entry.raw, ['ncm']) || null;
    const unidadeHint =
      readString(entry.raw, ['unidade_efetiva', 'unidade_medida', 'unidade', 'unit']) || null;
    const mercado =
      readString(entry.raw, ['mercado', 'estabelecimento', 'supermercado', 'rede']) || null;
    const rawProductTypeKey = readString(entry.raw, ['product_type_key']).toLowerCase();
    const existingValidNodeKey =
      rawProductTypeKey && taxonomyByKey.has(rawProductTypeKey) ? rawProductTypeKey : null;

    if (targetGroupKey && orphansByKey.has(targetGroupKey)) {
      const group = orphansByKey.get(targetGroupKey)!;
      group.sources.add(entry.source);
      if (!group.gtin && validGtin) {
        group.gtin = validGtin;
        orphanKeyByGtin.set(validGtin, targetGroupKey);
        if (normalizedGtin) orphanKeyByGtin.set(normalizedGtin, targetGroupKey);
      }
      if (!group.marca && marca) group.marca = marca;
      if (!group.tamanhoHint && tamanhoHint) group.tamanhoHint = tamanhoHint;
      if (!group.ncm && ncm) group.ncm = ncm;
      if (!group.unidadeHint && unidadeHint) group.unidadeHint = unidadeHint;
      if (!group.mercado && mercado) group.mercado = mercado;
      if (!group.existingProductTypeKey && existingValidNodeKey) {
        group.existingProductTypeKey = existingValidNodeKey;
      }
      if (descricaoOriginal.length > group.descricaoOriginal.length) {
        group.descricaoOriginal = descricaoOriginal;
      }
      continue;
    }

    const groupKey = validGtin ? `gtin:${validGtin}` : `compact:${compactKey}`;
    const candidate: AggregatedOrphanCandidate = {
      key: groupKey,
      gtin: validGtin,
      compactKey,
      descricaoOriginal,
      descricaoNormalizada,
      marca,
      tamanhoHint,
      ncm,
      unidadeHint,
      mercado,
      existingProductTypeKey: existingValidNodeKey,
      sources: new Set<HistoricalOrphanSourceTag>([entry.source]),
    };

    orphansByKey.set(groupKey, candidate);
    if (validGtin) {
      orphanKeyByGtin.set(validGtin, groupKey);
      if (normalizedGtin) orphanKeyByGtin.set(normalizedGtin, groupKey);
    }
    if (compactKey && !orphanKeyByCompact.has(compactKey)) {
      orphanKeyByCompact.set(compactKey, groupKey);
    }
  }

  let candidates = Array.from(orphansByKey.values());
  if (typeof options?.maxItems === 'number' && options.maxItems > 0) {
    candidates = candidates.slice(0, Math.floor(options.maxItems));
  }

  // 4. Classifica em ondas com concorrência controlada e persiste de forma idempotente
  let absorbedCount = 0;
  let classifiedByAiCount = 0;
  let classifiedFromExistingTaxonomyCount = 0;
  let classifiedByFallbackCount = 0;
  let failedCount = 0;
  const createdCatalogIds: string[] = [];
  const items: AbsorbedOrphanItemSummary[] = [];

  for (let start = 0; start < candidates.length; start += aiConcurrency) {
    const wave = candidates.slice(start, start + aiConcurrency);
    const waveResults = await Promise.allSettled(
      wave.map(async (candidate) => {
        const classified = await classifyOrphanCandidate(candidate, {
          taxonomyByKey,
          taxonomyList,
          officialKeys,
          subcategoriesByMacro,
          useAiClassification,
          aiClassifier: deps?.aiClassifier,
          envSource: deps?.envSource,
        });

        const normalizedSize = extractNormalizedPackageSize([
          candidate.tamanhoHint,
          candidate.descricaoOriginal,
          candidate.descricaoNormalizada,
        ]);

        const derivedDim = deriveDimensionalFieldsFromTaxonomy(classified.dimensionalProfile);
        const conceptualDim = resolveConceptualPriceBasis({
          rawUnit: candidate.unidadeHint ?? null,
          gtin: candidate.gtin ?? null,
          texts: [
            candidate.tamanhoHint,
            normalizedSize,
            candidate.descricaoOriginal,
            candidate.descricaoNormalizada,
          ],
          taxonomyDimensionalProfile: derivedDim
            ? { price_basis: derivedDim.price_basis, unit: derivedDim.unidade_efetiva }
            : classified.dimensionalProfile,
        });
        const canKeepDerivedDim =
          Boolean(derivedDim) &&
          derivedDim!.price_basis !== 'PER_WEIGHT' &&
          !conceptualDim.is_weighable;
        const priceBasis = canKeepDerivedDim
          ? derivedDim!.price_basis
          : conceptualDim.price_basis;
        const unidadeEfetiva = canKeepDerivedDim
          ? derivedDim!.unidade_efetiva
          : conceptualDim.unidade_efetiva;

        const docId = buildDeterministicCatalogDocId(candidate.gtin, candidate.compactKey);
        const sourcesList = Array.from(candidate.sources).sort();

        const sanitizedCleanName = sanitizeCleanDisplayName(classified.clean_display_name, {
          unit: unidadeEfetiva,
          priceBasis,
          ean: candidate.gtin,
          sourceTexts: [
            candidate.descricaoOriginal,
            candidate.descricaoNormalizada,
            candidate.tamanhoHint,
          ],
        });

        const scopeCheck = evaluateSupermarketScopeGate({
          ncm: candidate.ncm ?? null,
          description: candidate.descricaoOriginal,
          cleanDisplayName: sanitizedCleanName || null,
          categoriaMacro: classified.categoria_macro,
          subcategoria: classified.subcategoria,
          productTypeKey: classified.product_type_key,
        });
        const isOutOfScope = !scopeCheck.in_scope;
        const isBundle = isMultiProductBundle({
          descricao_original: candidate.descricaoOriginal,
          clean_display_name: sanitizedCleanName || null,
        });
        // Portão 3: deterministic_orphan_fallback NUNCA promove um produto para ready
        const isFallbackOrUnverified =
          classified.classificationMode === 'deterministic_fallback' ||
          !classified.isOfficialNodeMatch ||
          !classified.product_type_key;

        const payload: Record<string, unknown> = {
          id: docId,
          descricao: candidate.descricaoOriginal,
          descricao_original: candidate.descricaoOriginal,
          descricao_normalizada: candidate.descricaoNormalizada || candidate.descricaoOriginal,
          ...(sanitizedCleanName
            ? {
                clean_display_name: sanitizedCleanName,
                display_name: sanitizedCleanName,
              }
            : {}),
          compact_description_key: candidate.compactKey,
          gtin: candidate.gtin ?? null,
          ean: candidate.gtin ?? null,
          gtin_source: candidate.gtin ? 'sefaz' : 'none',
          marca: normalizeBrand(candidate.marca, {
            productTitle: sanitizedCleanName || candidate.descricaoOriginal,
          }),
          brand: normalizeBrand(candidate.marca, {
            productTitle: sanitizedCleanName || candidate.descricaoOriginal,
          }),
          tamanho: normalizedSize ?? null,
          ncm: candidate.ncm ?? null,
          onde_guardamos_efetivo: isOutOfScope ? '' : classified.onde_guardamos_efetivo,
          comodo: isOutOfScope ? '' : classified.onde_guardamos_efetivo,
          categoria_macro: isOutOfScope ? '' : classified.categoria_macro,
          subcategoria: isOutOfScope ? '' : classified.subcategoria,
          produto_generico: isOutOfScope ? '' : classified.produto_generico,
          product_type_key: isOutOfScope ? '' : classified.product_type_key,
          product_type_label: isOutOfScope ? '' : classified.product_type_label,
          price_basis: priceBasis,
          unidade_efetiva: unidadeEfetiva,
          enrichment_source: 'none',
          manual_override: false,
          manual_commercial_override: false,
          is_bundle: isBundle,
          excluded_from_supermarket: isOutOfScope,
          catalog_status: isOutOfScope
            ? 'out_of_scope'
            : isFallbackOrUnverified
              ? 'pending'
              : 'ready',
          needs_review: isOutOfScope ? false : isFallbackOrUnverified,
          needs_curation: isOutOfScope ? false : isFallbackOrUnverified,
          taxonomy_source: isOutOfScope
            ? 'out_of_scope_gate'
            : classified.classificationMode === 'gemini'
              ? 'gemini_orphan_absorption'
              : classified.classificationMode === 'existing_taxonomy'
                ? 'historical_taxonomy_match'
                : 'deterministic_orphan_fallback',
          classification_layer: isOutOfScope
            ? 'ncm_domain_scope_gate'
            : classified.classificationMode === 'gemini'
              ? CURATION_GEMINI_MODEL
              : classified.classificationMode === 'existing_taxonomy'
                ? 'product_taxonomy_match'
                : 'motor2a_fallback',
          source: ORPHAN_ABSORPTION_SOURCE_NAME,
          absorption_sources: sourcesList,
          last_seen_market: candidate.mercado ?? null,
          created_at: nowIso,
          updated_at: nowIso,
        };

        let created = false;
        if (!dryRun) {
          if (!existingDocIds.has(docId)) {
            const outcome = await store.createCatalogDocIfAbsent(docId, payload);
            created = outcome === 'created';
            existingDocIds.add(docId);
          }
        } else {
          created = !existingDocIds.has(docId);
        }

        return {
          created,
          docId,
          candidate,
          classified,
          normalizedSize,
          priceBasis,
          unidadeEfetiva,
          sourcesList,
        };
      }),
    );

    for (const outcome of waveResults) {
      if (outcome.status !== 'fulfilled') {
        failedCount += 1;
        continue;
      }
      const {
        created,
        docId,
        candidate,
        classified,
        normalizedSize,
        priceBasis,
        unidadeEfetiva,
        sourcesList,
      } = outcome.value;

      if (classified.classificationMode === 'gemini') {
        classifiedByAiCount += 1;
      } else if (classified.classificationMode === 'existing_taxonomy') {
        classifiedFromExistingTaxonomyCount += 1;
      } else {
        classifiedByFallbackCount += 1;
      }

      if (created) {
        absorbedCount += 1;
        createdCatalogIds.push(docId);
      }

      items.push({
        catalog_id: docId,
        descricao_original: candidate.descricaoOriginal,
        compact_description_key: candidate.compactKey,
        gtin: candidate.gtin,
        product_type_key: classified.product_type_key,
        categoria_macro: classified.categoria_macro,
        subcategoria: classified.subcategoria,
        produto_generico: classified.produto_generico,
        onde_guardamos_efetivo: classified.onde_guardamos_efetivo,
        tamanho: normalizedSize,
        price_basis: priceBasis,
        unidade_efetiva: unidadeEfetiva,
        classification_mode: classified.classificationMode,
        sources: sourcesList,
      });
    }
  }

  // 5. Garante que itens já presentes no catálogo com status "Não classificado" (sem manual_override)
  // também sejam imediatamente classificados via gemini-3.5-flash-lite na taxonomia oficial
  let reclassifiedExistingCount = 0;
  const shouldReclassifyUnclassified = options?.reclassifyUnclassifiedExisting !== false;
  if (shouldReclassifyUnclassified && typeof store.patchCatalogDocIfNotManualOverride === 'function') {
    const unclassifiedExistingDocs = catalogDocs.filter((doc) =>
      isCatalogDocUnclassified(doc, taxonomyByKey),
    );
    const classificationContext: OfficialTaxonomyClassificationContext = {
      taxonomyByKey,
      taxonomyList,
      officialKeys,
      subcategoriesByMacro,
      useAiClassification,
      aiClassifier: deps?.aiClassifier,
      envSource: deps?.envSource,
    };

    for (let start = 0; start < unclassifiedExistingDocs.length; start += aiConcurrency) {
      const wave = unclassifiedExistingDocs.slice(start, start + aiConcurrency);
      const waveResults = await Promise.allSettled(
        wave.map(async (doc) => {
          const { descricaoOriginal, descricaoNormalizada } = extractHistoricalDescription(doc);
          if (!looksLikeMeaningfulDescription(descricaoOriginal)) return null;
          const compactKey =
            resolveCatalogCompactDescriptionKey(doc) ||
            normalizeCompactDescription(descricaoOriginal);
          const gtin = extractStrictDeduplicationGtin(doc);
          const marca = readString(doc, ['marca', 'brand']) || null;
          const tamanhoHint = buildFormattedPackagingHint(doc);
          const ncm = readString(doc, ['ncm', 'NCM']) || null;
          const unidadeHint =
            readString(doc, ['unidade_efetiva', 'unidade_medida', 'unidade']) || null;

          const classified = await classifyItemToOfficialTaxonomy(
            {
              gtin,
              compactKey,
              descricaoOriginal,
              marca,
              tamanhoHint,
              ncm,
              unidadeHint,
            },
            classificationContext,
          );

          const normalizedSize =
            readString(doc, ['tamanho']) ||
            extractNormalizedPackageSize([tamanhoHint, descricaoOriginal, descricaoNormalizada]);
          const derivedDim = deriveDimensionalFieldsFromTaxonomy(classified.dimensionalProfile);
          const conceptualDim = resolveConceptualPriceBasis({
            rawUnit: unidadeHint ?? readString(doc, ['unidade_comercial', 'unidade_fiscal', 'unidade_efetiva', 'unidade', 'unit']) ?? null,
            gtin: gtin ?? readString(doc, ['gtin', 'ean', 'barcode']) ?? null,
            isWeighableBarcode: doc.is_weighable_barcode === true,
            texts: [
              normalizedSize,
              tamanhoHint,
              classified.clean_display_name,
              descricaoOriginal,
              descricaoNormalizada,
            ],
            taxonomyDimensionalProfile: derivedDim
              ? { price_basis: derivedDim.price_basis, unit: derivedDim.unidade_efetiva }
              : classified.dimensionalProfile,
          });
          const canKeepDerivedDim =
            Boolean(derivedDim) &&
            derivedDim!.price_basis !== 'PER_WEIGHT' &&
            !conceptualDim.is_weighable;
          const effectivePriceBasis = canKeepDerivedDim
            ? derivedDim!.price_basis
            : conceptualDim.price_basis;
          const effectiveUnit = canKeepDerivedDim
            ? derivedDim!.unidade_efetiva
            : conceptualDim.unidade_efetiva;
          const sanitizedCleanName = sanitizeCleanDisplayName(classified.clean_display_name, {
            unit: effectiveUnit,
            priceBasis: effectivePriceBasis,
            ean: gtin,
            sourceTexts: [
              descricaoOriginal,
              descricaoNormalizada,
              readString(doc, ['commercial_name']),
              tamanhoHint,
            ],
          });
          const hasOfficialCommercial =
            !conceptualDim.is_weighable &&
            Boolean(readString(doc, ['commercial_name']));
          const reclassScopeCheck = evaluateSupermarketScopeGate({
            ncm,
            description: descricaoOriginal,
            cleanDisplayName: sanitizedCleanName || null,
            categoriaMacro: classified.categoria_macro,
            subcategoria: classified.subcategoria,
            productTypeKey: classified.product_type_key,
          });
          const reclassOutOfScope = !reclassScopeCheck.in_scope;
          const reclassIsBundle = isMultiProductBundle({
            descricao_original: descricaoOriginal,
            commercial_name: readString(doc, ['commercial_name']) || null,
            clean_display_name: sanitizedCleanName || null,
          });
          const reclassIsFallback =
            classified.classificationMode === 'deterministic_fallback' ||
            !classified.isOfficialNodeMatch ||
            !classified.product_type_key;

          const patch: Record<string, unknown> = {
            onde_guardamos_efetivo: reclassOutOfScope ? '' : classified.onde_guardamos_efetivo,
            comodo: reclassOutOfScope ? '' : classified.onde_guardamos_efetivo,
            categoria_macro: reclassOutOfScope ? '' : classified.categoria_macro,
            subcategoria: reclassOutOfScope ? '' : classified.subcategoria,
            produto_generico: reclassOutOfScope ? '' : classified.produto_generico,
            product_type_key: reclassOutOfScope ? '' : classified.product_type_key,
            product_type_label: reclassOutOfScope ? '' : classified.product_type_label,
            ...(sanitizedCleanName ? { clean_display_name: sanitizedCleanName } : {}),
            ...(sanitizedCleanName && !hasOfficialCommercial
              ? { display_name: sanitizedCleanName }
              : {}),
            is_bundle: reclassIsBundle,
            excluded_from_supermarket: reclassOutOfScope,
            catalog_status: reclassOutOfScope
              ? 'out_of_scope'
              : reclassIsFallback
                ? 'pending'
                : 'ready',
            needs_review: reclassOutOfScope ? false : reclassIsFallback,
            needs_curation: reclassOutOfScope ? false : reclassIsFallback,
            taxonomy_source: reclassOutOfScope
              ? 'out_of_scope_gate'
              : classified.classificationMode === 'gemini'
                ? 'gemini_orphan_absorption'
                : 'deterministic_orphan_fallback',
            classification_layer: reclassOutOfScope
              ? 'ncm_domain_scope_gate'
              : classified.classificationMode === 'gemini'
                ? CURATION_GEMINI_MODEL
                : 'motor2a_fallback',
            price_basis: effectivePriceBasis,
            unidade_efetiva: effectiveUnit,
            updated_at: nowIso,
          };
          if (normalizedSize && !readString(doc, ['tamanho'])) {
            patch.tamanho = normalizedSize;
          }

          if (!dryRun) {
            const outcome = await store.patchCatalogDocIfNotManualOverride!(doc.id, patch);
            if (outcome !== 'updated') return null;
          }
          return { doc, classified };
        }),
      );

      for (const outcome of waveResults) {
        if (outcome.status === 'fulfilled' && outcome.value) {
          reclassifiedExistingCount += 1;
          if (outcome.value.classified.classificationMode === 'gemini') {
            classifiedByAiCount += 1;
          } else if (outcome.value.classified.classificationMode === 'existing_taxonomy') {
            classifiedFromExistingTaxonomyCount += 1;
          } else {
            classifiedByFallbackCount += 1;
          }
        }
      }
    }
  }

  return {
    ok: true,
    dryRun,
    scannedSources,
    totalHistoricalItemsScanned: historicalItems.length,
    skippedSyntheticOrInvalid,
    skippedAlreadyInCatalog,
    orphansDetected: candidates.length,
    absorbedCount,
    reclassifiedExistingCount,
    classifiedByAiCount,
    classifiedFromExistingTaxonomyCount,
    classifiedByFallbackCount,
    failedCount,
    createdCatalogIds,
    items,
  };
}

// =============================================================================
// IMPLEMENTAÇÕES DE STORE (FIRESTORE & IN-MEMORY)
// =============================================================================

export class FirestoreOrphanCatalogAbsorptionStore implements OrphanCatalogAbsorptionStore {
  async listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    const db = getDb();
    const snap = await db.collection(GLOBAL_CATALOG_COLLECTION).get();
    return snap.docs.map((doc) => ({
      ...(doc.data() as Record<string, unknown>),
      id: doc.id,
    }));
  }

  async listOfficialTaxonomyNodes(): Promise<OfficialTaxonomyNodeRecord[]> {
    const db = getDb();
    const snap = await db.collection(PRODUCT_TAXONOMY_COLLECTION).get();
    const nodes: OfficialTaxonomyNodeRecord[] = [];
    for (const doc of snap.docs) {
      const data = doc.data() as Record<string, unknown>;
      if (data.active === false) continue;
      const key = readString(data, ['product_type_key']) || doc.id;
      const categoriaMacro = readString(data, ['categoria_macro']);
      const subcategoria = readString(data, ['subcategoria']);
      const produtoGenerico = readString(data, ['produto_generico', 'product_type_label']);
      if (!key || !categoriaMacro || !subcategoria || !produtoGenerico) continue;
      const dim =
        data.dimensional_profile && typeof data.dimensional_profile === 'object'
          ? (data.dimensional_profile as { price_basis?: string; unit?: string })
          : null;
      nodes.push({
        product_type_key: key.toLowerCase(),
        product_type_label: readString(data, ['product_type_label']) || produtoGenerico,
        categoria_macro: categoriaMacro,
        subcategoria,
        produto_generico: produtoGenerico,
        onde_guardamos_efetivo:
          readString(data, ['onde_guardamos_efetivo', 'comodo', 'local_padrao']) ||
          'Despensa/Armário',
        active: true,
        dimensional_profile: dim,
      });
    }
    return nodes;
  }

  async listHistoricalSourceItems(): Promise<HistoricalSourceItem[]> {
    const db = getDb();
    const collected: HistoricalSourceItem[] = [];

    const IGNORED_USER_SUBCOLLECTIONS = new Set<string>([
      'ean_mappings',
      'shopping_lists',
      'listas_compras',
      'audit_shopping_sessions',
      'pipeline_runs',
      'processed_imports',
      'notifications',
      'settings',
      'profile',
      'config',
      'preferences',
      'sessions',
      'logs',
      'audit_logs',
    ]);

    const RECEIPT_HINT_KEYS = [
      'chave_acesso',
      'chaveAcesso',
      'accessKey',
      'access_key',
      'chaveNFCe',
      'chave_nfce',
      'chaveNfe',
      'chave_nfe',
      'urlNfe',
      'url_nfe',
      'urlNFCe',
      'url_nfce',
      'nfce_url',
      'nfe_url',
      'qr_url',
      'urlQrCode',
      'estabelecimento',
      'mercado',
      'supermercado',
    ] as const;

    const hasReceiptOrItemsPayload = (docId: string, data: Record<string, unknown>): boolean => {
      if (
        Array.isArray(data.itens) ||
        Array.isArray(data.items) ||
        Array.isArray(data.produtos)
      ) {
        return true;
      }
      if (/^\d{44}$/.test(docId.trim())) {
        return true;
      }
      for (const key of RECEIPT_HINT_KEYS) {
        const val = data[key];
        if (typeof val === 'string' && val.trim().length > 0) {
          return true;
        }
      }
      return false;
    };

    // 1. Coleções raiz + collectionGroups ativos + listDocuments em `users`
    const [
      adminItensSnap,
      userDocRefs,
      comprasGroupSnap,
      expGroupSnap,
      processedImportsGroupSnap,
    ] = await Promise.all([
      db
        .collection('recompra_admin_itens')
        .get()
        .catch(() => null),
      db
        .collection('users')
        .listDocuments()
        .catch(() => []),
      db
        .collectionGroup('compras')
        .get()
        .catch(() => null),
      db
        .collectionGroup('itens_expandidos')
        .get()
        .catch(() => null),
      db
        .collectionGroup('processed_imports')
        .get()
        .catch(() => null),
    ]);

    if (adminItensSnap) {
      for (const doc of adminItensSnap.docs) {
        collected.push({
          source: 'recompra_admin_itens',
          sourceDocId: doc.id,
          uid: readString(doc.data() as Record<string, unknown>, ['usuario_id', 'uid']) || null,
          raw: doc.data() as Record<string, unknown>,
        });
      }
    }

    // 2. Compras dos usuários (array embutido `itens`/`items`/`produtos` + subcoleção `itens`/`items`)
    // Deduplica por caminho para combinar com segurança `collectionGroup` e varredura dinâmica via `listCollections()`
    const discoveredUids = new Set<string>(userDocRefs.map((ref) => ref.id));
    if (processedImportsGroupSnap) {
      for (const doc of processedImportsGroupSnap.docs) {
        const uid = extractUserUidFromSubcollectionDocPath(doc.ref.path);
        if (uid) discoveredUids.add(uid);
      }
    }

    const seenCompraPaths = new Set<string>();
    const seenExpandedPaths = new Set<string>();
    const seenUserProductPaths = new Set<string>();

    const collectCompraDoc = async (
      compraDoc: FirebaseFirestore.QueryDocumentSnapshot,
      fallbackUid: string | null,
    ): Promise<void> => {
      if (seenCompraPaths.has(compraDoc.ref.path)) return;
      seenCompraPaths.add(compraDoc.ref.path);
      const uid = extractUserUidFromSubcollectionDocPath(compraDoc.ref.path) ?? fallbackUid;
      if (uid) discoveredUids.add(uid);
      const compraData = compraDoc.data() as Record<string, unknown>;
      const mercado = readString(compraData, ['estabelecimento', 'mercado', 'supermercado']);
      const embeddedItens = Array.isArray(compraData.itens)
        ? compraData.itens
        : Array.isArray(compraData.items)
          ? compraData.items
          : Array.isArray(compraData.produtos)
            ? compraData.produtos
            : [];
      for (let idx = 0; idx < embeddedItens.length; idx += 1) {
        const rawItem = embeddedItens[idx];
        if (!rawItem || typeof rawItem !== 'object') continue;
        const itemObj = rawItem as Record<string, unknown>;
        collected.push({
          source: 'user_compras',
          sourceDocId: `${compraDoc.id}__${idx}`,
          uid,
          raw:
            mercado && !itemObj.estabelecimento && !itemObj.mercado
              ? { ...itemObj, mercado }
              : itemObj,
        });
      }

    };

    if (comprasGroupSnap) {
      for (const compraDoc of comprasGroupSnap.docs) {
        await collectCompraDoc(compraDoc, null);
      }
    }

    // 3. `users/{uid}/itens_expandidos` via collectionGroup
    if (expGroupSnap) {
      for (const expDoc of expGroupSnap.docs) {
        seenExpandedPaths.add(expDoc.ref.path);
        const uid = extractUserUidFromSubcollectionDocPath(expDoc.ref.path);
        if (uid) discoveredUids.add(uid);
        collected.push({
          source: 'user_itens_expandidos',
          sourceDocId: expDoc.id,
          uid,
          raw: expDoc.data() as Record<string, unknown>,
        });
      }
    }

    // 4. Descoberta dinâmica de TODAS as subcoleções de cada usuário via `userRef.listCollections()`
    const uidList = Array.from(discoveredUids);
    for (const uid of uidList) {
      const userRef = db.collection('users').doc(uid);
      const dynamicCols = await userRef.listCollections().catch(() => []);
      const subcolIds = new Set<string>([
        'compras',
        'itens_expandidos',
        'products',
        ...dynamicCols.map((c) => c.id),
      ]);

      const snapshots = await Promise.all(
        Array.from(subcolIds).map(async (colId) => {
          if (IGNORED_USER_SUBCOLLECTIONS.has(colId.toLowerCase())) {
            return { colId, snap: null };
          }
          const snap = await userRef
            .collection(colId)
            .get()
            .catch(() => null);
          return { colId, snap };
        }),
      );

      for (const { colId, snap } of snapshots) {
        if (!snap || snap.empty) continue;

        if (colId === 'itens_expandidos') {
          for (const expDoc of snap.docs) {
            if (seenExpandedPaths.has(expDoc.ref.path)) continue;
            seenExpandedPaths.add(expDoc.ref.path);
            collected.push({
              source: 'user_itens_expandidos',
              sourceDocId: expDoc.id,
              uid,
              raw: expDoc.data() as Record<string, unknown>,
            });
          }
          continue;
        }

        if (colId === 'products') {
          for (const prodDoc of snap.docs) {
            if (seenUserProductPaths.has(prodDoc.ref.path)) continue;
            seenUserProductPaths.add(prodDoc.ref.path);
            collected.push({
              source: 'user_products',
              sourceDocId: prodDoc.id,
              uid,
              raw: prodDoc.data() as Record<string, unknown>,
            });
          }
          continue;
        }

        // Qualquer outra subcoleção do usuário (`compras`, `purchases`, `notas`, `cupons`, `nfces`, etc.)
        for (const doc of snap.docs) {
          const data = doc.data() as Record<string, unknown>;
          if (
            colId === 'compras' ||
            colId === 'purchases' ||
            colId === 'notas' ||
            hasReceiptOrItemsPayload(doc.id, data)
          ) {
            await collectCompraDoc(doc, uid);
          }
        }
      }
    }

    return collected;
  }

  async createCatalogDocIfAbsent(
    docId: string,
    payload: Record<string, unknown>,
  ): Promise<'created' | 'already_exists'> {
    const db = getDb();
    const ref = db.collection(GLOBAL_CATALOG_COLLECTION).doc(docId);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        return 'already_exists';
      }
      const canonical = serializeCanonicalGlobalCatalogWrite(payload, { docId });
      tx.set(ref, canonical);
      return 'created';
    });
  }

  async patchCatalogDocIfNotManualOverride(
    docId: string,
    patch: Record<string, unknown>,
  ): Promise<'updated' | 'skipped'> {
    const db = getDb();
    const ref = db.collection(GLOBAL_CATALOG_COLLECTION).doc(docId);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return 'skipped';
      const existing = (snap.data() as Record<string, unknown> | undefined) ?? {};
      if (existing.manual_override === true) return 'skipped';
      const canonicalPatch = serializeCanonicalGlobalCatalogPatch(patch, {
        existing,
        docId,
        preserveManualOverride: true,
      });
      tx.set(ref, canonicalPatch, { merge: true });
      return 'updated';
    });
  }
}

export class InMemoryOrphanCatalogAbsorptionStore implements OrphanCatalogAbsorptionStore {
  readonly catalogDocs = new Map<string, Record<string, unknown> & { id: string }>();
  readonly taxonomyNodes: OfficialTaxonomyNodeRecord[] = [];
  readonly historicalItems: HistoricalSourceItem[] = [];

  constructor(seed?: {
    catalogDocs?: Array<Record<string, unknown> & { id: string }>;
    taxonomyNodes?: OfficialTaxonomyNodeRecord[];
    historicalItems?: HistoricalSourceItem[];
  }) {
    for (const doc of seed?.catalogDocs ?? []) {
      this.catalogDocs.set(doc.id, structuredClone(doc));
    }
    if (seed?.taxonomyNodes) {
      this.taxonomyNodes.push(...structuredClone(seed.taxonomyNodes));
    }
    if (seed?.historicalItems) {
      this.historicalItems.push(...structuredClone(seed.historicalItems));
    }
  }

  async listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return Array.from(this.catalogDocs.values()).map((doc) => structuredClone(doc));
  }

  async listOfficialTaxonomyNodes(): Promise<OfficialTaxonomyNodeRecord[]> {
    return structuredClone(this.taxonomyNodes);
  }

  async listHistoricalSourceItems(): Promise<HistoricalSourceItem[]> {
    return structuredClone(this.historicalItems);
  }

  async createCatalogDocIfAbsent(
    docId: string,
    payload: Record<string, unknown>,
  ): Promise<'created' | 'already_exists'> {
    if (this.catalogDocs.has(docId)) {
      return 'already_exists';
    }
    const canonical = serializeCanonicalGlobalCatalogWrite(payload, { docId });
    this.catalogDocs.set(docId, {
      ...(structuredClone(canonical) as unknown as Record<string, unknown>),
      id: docId,
    });
    return 'created';
  }

  async patchCatalogDocIfNotManualOverride(
    docId: string,
    patch: Record<string, unknown>,
  ): Promise<'updated' | 'skipped'> {
    const existing = this.catalogDocs.get(docId);
    if (!existing || existing.manual_override === true) {
      return 'skipped';
    }
    const canonicalPatch = serializeCanonicalGlobalCatalogPatch(patch, {
      existing,
      docId,
      preserveManualOverride: true,
    });
    this.catalogDocs.set(docId, {
      ...existing,
      ...(structuredClone(canonicalPatch) as Record<string, unknown>),
      id: docId,
    });
    return 'updated';
  }
}
