import type {
  CategoriaMacro,
  MeasurementDimension,
  ProductTaxonomy,
  ProteinGroup,
  TaxonomyResolutionResult,
} from '../types/index.ts';
import {
  areDescriptionsFamilyCompatible,
  inferMeasurementDimension,
  inferProteinGroup,
  normalizeUnifiedSubcategory,
} from './canonicalTaxonomy.ts';
import { ingestReceiptItem, stripDiacritics } from './ingestion.ts';
import { resolveProductTaxonomy } from './taxonomy.ts';
import { validateStoreLookupSemanticCoherence } from './catalogQualityGates.ts';

export interface PlausibilitySkuProfile {
  descricao: string;
  unidade?: string;
  categoria_macro?: CategoriaMacro | string;
  subcategoria?: string;
  product_type_key?: string;
  taxonomy?: ProductTaxonomy;
  price?: number;
  pack_units?: number;
  volume_ml?: number;
}

export interface PlausibilityDecision {
  plausible: boolean;
  lock_triggered:
    | null
    | 'alcohol_boundary'
    | 'taxonomy_mismatch'
    | 'protein_group_mismatch'
    | 'measurement_dimension_mismatch'
    | 'exclusive_family_mismatch'
    | 'kit_combo_ratio'
    | 'volume_scale_mismatch'
    | 'price_outlier';
  reason?: string;
}

export interface TaxonomyEquivalenceDecision {
  equivalent: boolean;
  reason?: string;
  lock?:
    | 'taxonomy_mismatch'
    | 'protein_group_mismatch'
    | 'measurement_dimension_mismatch'
    | 'exclusive_family_mismatch';
}

const ALCOHOL_SIGNAL =
  /\b(?:CERVEJA|HEINEKEN|BRAHMA|SKOL|AMSTEL|STELLA\s+ARTOIS|CORONA|BUDWEISER|SPATEN|EISENBAHN|BOHEMIA|COLORADO|BECKS|GOOSE\s+ISLAND|HOEGAARDEN|BLUE\s+MOON|PATAGONIA|BADEN\s+BADEN|CHOPP|VINHO|ESPUMANTE|PROSECCO|CHAMPAGNE|VODKA|WHISKY|WHISKEY|GIN\s+(?:TANQUERAY|BEEFEATER|BOMBAY)|CACHACA|TEQUILA|APEROL|CAMPARI|LICOR)\b/;

const NON_ALCOHOL_BEER_SIGNAL = /\b(?:ZERO\s+ALCOOL|SEM\s+ALCOOL|0\.0)\b/;

const KIT_COMBO_SIGNAL = /\b(?:KIT\s+C?\/?\d*|COMBO|FARDO|CAIXA\s+C\/\s*\d+|PACK\s+C?\/?\d+|FD\s*\d+|\d+\s*X\s*\d+)\b/;

function normalizeUpper(text: string): string {
  return stripDiacritics(text).toUpperCase().replace(/\s+/g, ' ').trim();
}

function isAlcoholicDescription(text: string): boolean {
  const upper = normalizeUpper(text);
  if (NON_ALCOHOL_BEER_SIGNAL.test(upper)) {
    return false;
  }
  return ALCOHOL_SIGNAL.test(upper);
}

function extractTotalVolumeMl(profile: PlausibilitySkuProfile): number | null {
  if (typeof profile.volume_ml === 'number' && Number.isFinite(profile.volume_ml) && profile.volume_ml > 0) {
    return profile.volume_ml;
  }

  const ingestion = ingestReceiptItem({
    descricao_raw: profile.descricao,
    unidade_raw: profile.unidade,
  });

  if (
    ingestion.embalagem.multipack.base_unit === 'ML' &&
    typeof ingestion.embalagem.multipack.total_normalized_quantity === 'number' &&
    ingestion.embalagem.multipack.total_normalized_quantity > 0
  ) {
    return ingestion.embalagem.multipack.total_normalized_quantity;
  }

  return null;
}

function extractPackUnits(profile: PlausibilitySkuProfile): number {
  if (typeof profile.pack_units === 'number' && Number.isFinite(profile.pack_units) && profile.pack_units > 0) {
    return profile.pack_units;
  }
  const ingestion = ingestReceiptItem({
    descricao_raw: profile.descricao,
    unidade_raw: profile.unidade,
  });
  return ingestion.embalagem.multipack.pack_quantity;
}

function resolveProfileTaxonomy(profile: PlausibilitySkuProfile): {
  resolved: TaxonomyResolutionResult;
  productTypeKey: string;
  categoriaMacro: string;
  subcategoria: string;
  dimension: MeasurementDimension;
  proteinGroup: ProteinGroup | null;
} {
  const resolved = resolveProductTaxonomy({
    item: {
      descricao_raw: profile.descricao,
      unidade_raw: profile.unidade,
    },
  });

  const productTypeKey = (
    profile.product_type_key ??
    profile.taxonomy?.product_type_key ??
    resolved.taxonomy.product_type_key
  )
    .trim()
    .toLowerCase();

  const categoriaMacro = String(
    profile.categoria_macro ??
      profile.taxonomy?.categoria_macro ??
      resolved.taxonomy.categoria_macro,
  );

  const subcategoria = normalizeUnifiedSubcategory(
    profile.subcategoria ?? profile.taxonomy?.subcategoria ?? resolved.taxonomy.subcategoria,
  );

  const dimension =
    resolved.measurement_dimension ??
    inferMeasurementDimension(profile.descricao, profile.unidade, categoriaMacro);

  const proteinGroup = resolved.protein_group ?? inferProteinGroup(profile.descricao);

  return {
    resolved,
    productTypeKey,
    categoriaMacro,
    subcategoria,
    dimension,
    proteinGroup,
  };
}

/**
 * Compara duas taxonomias / descrições para verificar se representam produtos
 * realmente equivalentes para substituição ou comparação de preço (Radar de Economia).
 *
 * Exige:
 * - Famílias mutuamente exclusivas compatíveis
 * - Mesmo grupo proteico (bovino != suíno != ave != pescado != embutido)
 * - Mesma dimensão física (mass != volume)
 * - Mesmo `product_type_key` quando ambos são classificados pelo núcleo semântico
 */
export function areTaxonomiesEquivalentForComparison(
  target: PlausibilitySkuProfile,
  candidate: PlausibilitySkuProfile,
): TaxonomyEquivalenceDecision {
  const familyCheck = areDescriptionsFamilyCompatible(target.descricao, candidate.descricao);
  if (!familyCheck.compatible) {
    return {
      equivalent: false,
      lock: 'exclusive_family_mismatch',
      reason: familyCheck.reason,
    };
  }

  const targetInfo = resolveProfileTaxonomy(target);
  const candidateInfo = resolveProfileTaxonomy(candidate);

  if (
    targetInfo.proteinGroup &&
    candidateInfo.proteinGroup &&
    targetInfo.proteinGroup !== candidateInfo.proteinGroup
  ) {
    return {
      equivalent: false,
      lock: 'protein_group_mismatch',
      reason: `Proteínas distintas: "${targetInfo.proteinGroup}" vs "${candidateInfo.proteinGroup}".`,
    };
  }

  if (
    targetInfo.dimension !== candidateInfo.dimension &&
    ((targetInfo.dimension === 'mass' && candidateInfo.dimension === 'volume') ||
      (targetInfo.dimension === 'volume' && candidateInfo.dimension === 'mass'))
  ) {
    return {
      equivalent: false,
      lock: 'measurement_dimension_mismatch',
      reason: `Dimensões físicas incompatíveis: "${targetInfo.dimension}" vs "${candidateInfo.dimension}".`,
    };
  }

  const targetIsCuradoria = targetInfo.productTypeKey.startsWith('curadoria.');
  const candidateIsCuradoria = candidateInfo.productTypeKey.startsWith('curadoria.');

  if (!targetIsCuradoria && !candidateIsCuradoria) {
    if (targetInfo.productTypeKey !== candidateInfo.productTypeKey) {
      return {
        equivalent: false,
        lock: 'taxonomy_mismatch',
        reason: `Subtipos funcionais distintos: "${targetInfo.productTypeKey}" vs "${candidateInfo.productTypeKey}".`,
      };
    }
  } else if (
    targetInfo.categoriaMacro !== 'Outros' &&
    candidateInfo.categoriaMacro !== 'Outros' &&
    targetInfo.categoriaMacro !== candidateInfo.categoriaMacro
  ) {
    return {
      equivalent: false,
      lock: 'taxonomy_mismatch',
      reason: `Categorias macro incompatíveis: "${targetInfo.categoriaMacro}" vs "${candidateInfo.categoriaMacro}".`,
    };
  }

  return { equivalent: true };
}

/**
 * Validador determinístico de plausibilidade de SKU equivalente (absorvido do
 * `skuPlausibilityValidator.ts` do Recompra Mobile).
 *
 * Aplica 5 travas em cascata:
 * 1. Fronteira álcool vs não-álcool (alimentos/limpeza/higiene/bebidas não-alcoólicas)
 * 2. Equivalência taxonômica, grupo proteico, dimensão física e famílias exclusivas
 * 3. Trava anti-kit/combo (> 2.2x unidades de embalagem vs alvo unitário/dose)
 * 4. Trava de escala de volume (garrafa >= 1L vs lata/porção individual <= 355ml)
 * 5. Trava de outlier de preço (> 3.5x ou < 0.2x o preço histórico do alvo)
 */
export function isPlausibleEquivalentSku(
  target: PlausibilitySkuProfile,
  candidate: PlausibilitySkuProfile,
): PlausibilityDecision {
  // Trava 1: Fronteira estrita de álcool vs não-álcool
  const targetAlcohol = isAlcoholicDescription(target.descricao);
  const candidateAlcohol = isAlcoholicDescription(candidate.descricao);
  if (targetAlcohol !== candidateAlcohol) {
    return {
      plausible: false,
      lock_triggered: 'alcohol_boundary',
      reason:
        'Bloqueado pela trava de fronteira alcoólica: produto alcoólico não pode ser comparado a item não alcoólico.',
    };
  }

  // Trava 2: Taxonomia, família exclusiva, grupo proteico e dimensão física
  const equivalence = areTaxonomiesEquivalentForComparison(target, candidate);
  if (!equivalence.equivalent) {
    return {
      plausible: false,
      lock_triggered: equivalence.lock ?? 'taxonomy_mismatch',
      reason: equivalence.reason ?? 'Taxonomia incompatível para comparação.',
    };
  }

  // Trava 3: Anti-kit / combo com razão > 2.2x
  const targetPack = extractPackUnits(target);
  const candidatePack = extractPackUnits(candidate);
  const candidateUpper = normalizeUpper(candidate.descricao);
  const targetUpper = normalizeUpper(target.descricao);

  if (
    (candidatePack / Math.max(targetPack, 1) > 2.2 &&
      (candidatePack > 1 || KIT_COMBO_SIGNAL.test(candidateUpper))) ||
    (targetPack / Math.max(candidatePack, 1) > 2.2 &&
      (targetPack > 1 || KIT_COMBO_SIGNAL.test(targetUpper)))
  ) {
    return {
      plausible: false,
      lock_triggered: 'kit_combo_ratio',
      reason: `Bloqueado pela trava anti-kit/combo: proporção de embalagem (${candidatePack} vs ${targetPack}) excede 2.2x.`,
    };
  }

  // Trava 4: Escala de volume incompatível (ex.: lata 220ml/350ml vs garrafa >= 1000ml)
  const targetVolMl = extractTotalVolumeMl(target);
  const candidateVolMl = extractTotalVolumeMl(candidate);
  if (targetVolMl !== null && candidateVolMl !== null) {
    const isTargetSmallSingle = targetVolMl <= 355 && targetPack === 1;
    const isCandidateLargeBottle = candidateVolMl >= 1000;
    const isCandidateSmallSingle = candidateVolMl <= 355 && candidatePack === 1;
    const isTargetLargeBottle = targetVolMl >= 1000;

    if (
      (isTargetSmallSingle && isCandidateLargeBottle) ||
      (isTargetLargeBottle && isCandidateSmallSingle)
    ) {
      return {
        plausible: false,
        lock_triggered: 'volume_scale_mismatch',
        reason: `Bloqueado pela trava de escala de volume: porção individual (${Math.min(targetVolMl, candidateVolMl)}ml) incompatível com embalagem >= 1L (${Math.max(targetVolMl, candidateVolMl)}ml).`,
      };
    }
  }

  // Trava 5: Outlier de preço (> 3.5x ou < 0.2x do preço de referência histórico)
  if (
    typeof target.price === 'number' &&
    Number.isFinite(target.price) &&
    target.price > 0 &&
    typeof candidate.price === 'number' &&
    Number.isFinite(candidate.price) &&
    candidate.price > 0
  ) {
    const ratio = candidate.price / target.price;
    if (ratio > 3.5 || ratio < 0.2) {
      return {
        plausible: false,
        lock_triggered: 'price_outlier',
        reason: `Bloqueado pela trava de outlier de preço: candidato R$ ${candidate.price.toFixed(2)} está ${ratio.toFixed(2)}x fora do histórico R$ ${target.price.toFixed(2)}.`,
      };
    }
  }

  return {
    plausible: true,
    lock_triggered: null,
  };
}

/**
 * Valida se uma entrada do `global_products_catalog` (ou retorno externo Bluesoft/OFF)
 * é semanticamente coerente com a descrição original do cupom fiscal antes de aplicar
 * o enriquecimento. Impede que EANs reciclados ou corrompidos envenenem itens reais.
 */
export function isGlobalCatalogEntryCoherentWithReceiptItem(params: {
  receiptDescription: string;
  catalogDescription: string;
  receiptUnit?: string;
  catalogUnit?: string;
}): { coherent: boolean; reason?: string } {
  const receiptClean = params.receiptDescription.trim();
  const catalogClean = params.catalogDescription.trim();

  if (receiptClean.length === 0 || catalogClean.length === 0) {
    return { coherent: true };
  }

  // Se o cupom é uma sigla críptica não resolvida, aceitamos o catálogo para curadoria/enriquecimento
  const receiptTax = resolveProductTaxonomy({
    item: { descricao_raw: receiptClean, unidade_raw: params.receiptUnit },
  });
  const catalogTax = resolveProductTaxonomy({
    item: { descricao_raw: catalogClean, unidade_raw: params.catalogUnit },
  });

  // Se o cupom é curadoria pura (sem classificação semântica conhecida), não bloqueia catálogo válido
  if (receiptTax.source === 'curation_fallback') {
    return { coherent: true };
  }

  // Se ambos possuem classificação semântica conhecida, exige coerência via fronteira de álcool + equivalência
  if (isAlcoholicDescription(receiptClean) !== isAlcoholicDescription(catalogClean)) {
    return {
      coherent: false,
      reason: `Incoerência crítica entre cupom "${receiptClean}" e catálogo "${catalogClean}" (fronteira alcoólica).`,
    };
  }

  const familyCheck = areDescriptionsFamilyCompatible(receiptClean, catalogClean);
  if (!familyCheck.compatible) {
    return {
      coherent: false,
      reason: `Incoerência de família entre cupom e catálogo: ${familyCheck.reason}`,
    };
  }

  if (
    catalogTax.source === 'semantic_core' &&
    receiptTax.taxonomy.categoria_macro !== catalogTax.taxonomy.categoria_macro
  ) {
    return {
      coherent: false,
      reason: `Categoria macro divergente entre cupom (${receiptTax.taxonomy.categoria_macro}) e catálogo (${catalogTax.taxonomy.categoria_macro}).`,
    };
  }

  return { coherent: true };
}

export interface StoreEanRecoveryPlausibilityInput {
  /** Descrição fiscal/normalizada do item no cupom ou global_products_catalog */
  itemDescription: string;
  /** Nome limpo comercial em português (opcional, usado para desambiguar abreviações de cupom) */
  cleanDisplayName?: string | null;
  /** Unidade física/fiscal do item (ex.: "UN", "KG") */
  itemUnit?: string | null;
  /** Marca já conhecida ou presente na nota (opcional) */
  itemBrand?: string | null;
  /** Categoria macro e subcategoria canônicas do item */
  categoriaMacro?: string | null;
  subcategoria?: string | null;
  productTypeKey?: string | null;
  /** Nome canônico e sinônimos de busca do nó em product_taxonomy */
  canonicalName?: string | null;
  searchAliases?: ReadonlyArray<string> | null;
  /** Perfil dimensional do nó canônico em product_taxonomy */
  dimensionalProfile?: {
    price_basis?: 'PER_PACK' | 'PER_WEIGHT' | 'PER_VOLUME' | string;
    unit?: 'un' | 'kg' | 'L' | string;
    typical_unit_weight_kg?: number;
  } | null;
  /** Corredores mapeados em product_taxonomy (`mapped_store_categories`) por `rede_slug` */
  mappedStoreCategories?: Record<string, string[]> | null;
  /** Proteções de curadoria soberana */
  manualOverride?: boolean;
  manualCommercialOverride?: boolean;
  /** Quando false (auditoria de registro com GTIN SEFAZ já validado), permite validar texto/marca/tipo sem exigir cand.gtin */
  requireCandidateGtin?: boolean;
  /** Candidato retornado pela busca/cache da rede varejista */
  candidate: {
    redeSlug: string;
    gtin?: string | null;
    name: string;
    brand?: string | null;
    storeCategoryPath?: string | null;
    netQuantityValue?: number | null;
    netQuantityUnit?: 'g' | 'kg' | 'ml' | 'l' | 'un' | string | null;
  };
}

export interface StoreEanRecoveryPlausibilityResult {
  plausible: boolean;
  lock_triggered:
    | null
    | 'manual_override_protected'
    | 'weighable_per_weight_blocked'
    | 'invalid_gtin'
    | 'ean_collision'
    | 'corridor_mismatch'
    | 'product_type_format_mismatch'
    | 'brand_mismatch'
    | 'flavor_variant_mismatch'
    | 'measure_mismatch'
    | 'unit_count_mismatch'
    | 'semantic_incoherence';
  /** Confiança determinística calculada entre 0 e 1 */
  confidence?: number;
  /** Quando true (confiança intermediária 0.70–0.88), requer confirmação semântica em gemini-3.5-flash-lite */
  needs_ai_verification?: boolean;
  reason?: string;
}

const PER_WEIGHT_BULK_SIGNAL =
  /\b(?:A\s+GRANEL|PESAVEL|KG\s+BALANCA|HORTIFRUTI|LEGUMES|VERDURAS|FRUTAS\s+FRESCAS|ACOUGUE|PEIXARIA|PADARIA\s+A\s+GRANEL|FRIOS\s+FATIADOS)\b/;

const GENERIC_BRAND_STOPWORDS = new Set<string>([
  'DE',
  'DA',
  'DO',
  'DOS',
  'DAS',
  'EM',
  'COM',
  'SEM',
  'PARA',
  'POR',
  'TIPO',
  'TRADICIONAL',
  'ORIGINAL',
  'EXTRA',
  'INTEGRAL',
  'ZERO',
  'LIGHT',
  'DIET',
  'SUPER',
  'PREMIUM',
  'NATURAL',
  'ORGANICO',
  'ORGANICA',
  'KG',
  'GR',
  'ML',
  'LT',
  'UN',
  'PCT',
  'CX',
  'LTDA',
  'SA',
  'BRASIL',
]);

// =============================================================================
// REGRA C — Dicionário de abreviações fiscais e marcas conhecidas
// =============================================================================

interface BrandPatternEntry {
  canonical: string;
  patterns: ReadonlyArray<RegExp>;
}

const KNOWN_BRAND_DICTIONARY: ReadonlyArray<BrandPatternEntry> = [
  // Abreviações fiscais críticas explicitadas
  {
    canonical: 'BARILLA',
    patterns: [
      /\bBARILLA\b/,
      /\bBARIL\b/,
      /\b(?:MAC|MACARRAO|MASSA|SPAGHETTI|ESPAGUETE|LINGUINI|LINGUINE|LING|PENNE|FUSILLI|RIGATONI|MOLHO|PESTO|PES)\b.*\bBAR\b/,
      /\bBAR\b.*\b(?:LING|LINGUINE|ESPAGUETE|SPAGHETTI|PENNE|FUSILLI|PESTO|MAC|MASSA)\b/,
    ],
  },
  {
    canonical: 'GRANO SQUARE',
    patterns: [/\bGRANO\s+SQUARE\b/, /\bG\s*\.?\s*SQUARE\b/, /\bGSQUARE\b/],
  },
  {
    canonical: 'DON RAVELLO',
    patterns: [/\bDON\s+RAVELLO\b/, /\bD\s*\.?\s*RAVELLO\b/, /\bRAVELLO\b/],
  },
  {
    canonical: 'DO CHEF',
    patterns: [/\bDO\s+CHEF\b/],
  },
  {
    canonical: 'MANTIQUEIRA',
    patterns: [/\bMANTIQUEIRA\b/, /\bMANTIQ\b/],
  },
  {
    canonical: 'PRATICO',
    patterns: [/\bPRATICO\b/, /\bPRATICA\b/],
  },
  {
    canonical: 'JASMINE',
    patterns: [/\bJASMINE\b/],
  },
  {
    canonical: 'PRESIDENT',
    patterns: [/\bPRESIDENT\b/, /\bPRESID\b/],
  },
  // Marcas frequentes de supermercado brasileiro
  { canonical: 'LA VITA', patterns: [/\bLA\s+VITA\b/, /\bLAVITA\b/] },
  { canonical: 'VAPZA', patterns: [/\bVAPZA\b/] },
  { canonical: 'RENATA', patterns: [/\bRENATA\b/] },
  { canonical: 'CIRIO', patterns: [/\bCIRIO\b/] },
  { canonical: 'MUTTI', patterns: [/\bMUTTI\b/] },
  { canonical: 'DE CECCO', patterns: [/\bDE\s+CECCO\b/] },
  { canonical: 'PAGANINI', patterns: [/\bPAGANINI\b/] },
  { canonical: 'ADRIATICO', patterns: [/\bADRIATICO\b/] },
  { canonical: 'DOVE', patterns: [/\bDOVE\b/] },
  { canonical: 'OMO', patterns: [/\bOMO\b/] },
  { canonical: 'ARIEL', patterns: [/\bARIEL\b/] },
  { canonical: 'YPE', patterns: [/\bYPE\b/] },
  { canonical: 'LIMPOL', patterns: [/\bLIMPOL\b/] },
  { canonical: 'MINUANO', patterns: [/\bMINUANO\b/] },
  { canonical: 'DOWNY', patterns: [/\bDOWNY\b/] },
  { canonical: 'COMFORT', patterns: [/\bCOMFORT\b/] },
  { canonical: 'VANISH', patterns: [/\bVANISH\b/] },
  { canonical: 'VEJA', patterns: [/\bVEJA\b/] },
  { canonical: 'CIF', patterns: [/\bCIF\b/] },
  { canonical: 'FINISH', patterns: [/\bFINISH\b/] },
  { canonical: 'REXONA', patterns: [/\bREXONA\b/] },
  { canonical: 'NIVEA', patterns: [/\bNIVEA\b/] },
  { canonical: 'PANTENE', patterns: [/\bPANTENE\b/] },
  { canonical: 'COLGATE', patterns: [/\bCOLGATE\b/] },
  { canonical: 'ORAL B', patterns: [/\bORAL\s*B\b/] },
  { canonical: 'LUX', patterns: [/\bLUX\b/] },
  { canonical: 'PROTEX', patterns: [/\bPROTEX\b/] },
  { canonical: 'GRANADO', patterns: [/\bGRANADO\b/] },
  { canonical: 'PHEBO', patterns: [/\bPHEBO\b/] },
  { canonical: 'NEVE', patterns: [/\bNEVE\b/] },
  { canonical: 'PERSONAL', patterns: [/\bPERSONAL\b/] },
  { canonical: 'PARMALAT', patterns: [/\bPARMALAT\b/] },
  { canonical: 'PIRACANJUBA', patterns: [/\bPIRACANJUBA\b/] },
  { canonical: 'ITALAC', patterns: [/\bITALAC\b/] },
  { canonical: 'ITAMBE', patterns: [/\bITAMBE\b/] },
  { canonical: 'LEITISSIMO', patterns: [/\bLEITISSIMO\b/] },
  { canonical: 'VERDE CAMPO', patterns: [/\bVERDE\s+CAMPO\b/] },
  { canonical: 'NESTLE', patterns: [/\bNESTLE\b/] },
  { canonical: 'DANONE', patterns: [/\bDANONE\b/] },
  { canonical: 'ACTIVIA', patterns: [/\bACTIVIA\b/] },
  { canonical: 'VIGOR', patterns: [/\bVIGOR\b/] },
  { canonical: 'BATAVO', patterns: [/\bBATAVO\b/] },
  { canonical: 'YORGUS', patterns: [/\bYORGUS\b/] },
  { canonical: 'TIROLEZ', patterns: [/\bTIROLEZ\b/] },
  { canonical: 'POLENGHI', patterns: [/\bPOLENGHI\b/] },
  { canonical: 'CATUPIRY', patterns: [/\bCATUPIRY\b/] },
  { canonical: 'PHILADELPHIA', patterns: [/\bPHILADELPHIA\b/] },
  { canonical: 'FAIXA AZUL', patterns: [/\bFAIXA\s+AZUL\b/] },
  { canonical: 'QUEENSBERRY', patterns: [/\bQUEENSBERRY\b/] },
  { canonical: 'ST DALFOUR', patterns: [/\bST\s*\.?\s*DALFOUR\b/] },
  { canonical: 'RITTER', patterns: [/\bRITTER\b/] },
  { canonical: 'SADIA', patterns: [/\bSADIA\b/] },
  { canonical: 'PERDIGAO', patterns: [/\bPERDIGAO\b/] },
  { canonical: 'SEARA', patterns: [/\bSEARA\b/] },
  { canonical: 'CERATTI', patterns: [/\bCERATTI\b/] },
  { canonical: 'KORIN', patterns: [/\bKORIN\b/] },
  { canonical: 'FRIBOI', patterns: [/\bFRIBOI\b/] },
  { canonical: 'SWIFT', patterns: [/\bSWIFT\b/] },
  { canonical: 'HEINZ', patterns: [/\bHEINZ\b/] },
  { canonical: 'HELLMANNS', patterns: [/\bHELLMANNS?\b/] },
  { canonical: 'QUERO', patterns: [/\bQUERO\b/] },
  { canonical: 'FUGINI', patterns: [/\bFUGINI\b/] },
  { canonical: 'CAMIL', patterns: [/\bCAMIL\b/] },
  { canonical: 'TIO JOAO', patterns: [/\bTIO\s+JOAO\b/] },
  { canonical: 'URBANO', patterns: [/\bURBANO\b/] },
  { canonical: 'KICALDO', patterns: [/\bKICALDO\b/] },
  { canonical: 'PILAO', patterns: [/\bPILAO\b/] },
  { canonical: 'MELITTA', patterns: [/\bMELITTA\b/] },
  { canonical: 'TRES CORACOES', patterns: [/\b(?:3|TRES)\s+CORACOES\b/] },
  { canonical: 'BAUDUCCO', patterns: [/\bBAUDUCCO\b/] },
  { canonical: 'PIRAQUE', patterns: [/\bPIRAQUE\b/] },
  { canonical: 'MARILAN', patterns: [/\bMARILAN\b/] },
  { canonical: 'WICKBOLD', patterns: [/\bWICKBOLD\b/] },
  { canonical: 'PULLMAN', patterns: [/\bPULLMAN\b/] },
  { canonical: 'SEVEN BOYS', patterns: [/\bSEVEN\s+BOYS\b/] },
  { canonical: 'QUAKER', patterns: [/\bQUAKER\b/] },
  { canonical: 'MAE TERRA', patterns: [/\bMAE\s+TERRA\b/] },
  { canonical: 'KOBBER', patterns: [/\bKOBBER\b/] },
  { canonical: 'COCA COLA', patterns: [/\bCOCA\s*COLA\b/] },
  { canonical: 'GUARANA ANTARCTICA', patterns: [/\bGUARANA\s+ANTARCTICA\b/] },
  { canonical: 'PEPSI', patterns: [/\bPEPSI\b/] },
  { canonical: 'HEINEKEN', patterns: [/\bHEINEKEN\b/] },
  { canonical: 'AMSTEL', patterns: [/\bAMSTEL\b/] },
  { canonical: 'STELLA ARTOIS', patterns: [/\bSTELLA\s+ARTOIS\b/] },
  { canonical: 'CORONA', patterns: [/\bCORONA\b/] },
  { canonical: 'SPATEN', patterns: [/\bSPATEN\b/] },
  { canonical: 'TAEQ', patterns: [/\bTAEQ\b/] },
  { canonical: 'QUALITA', patterns: [/\bQUALITA\b/] },
  { canonical: 'GALLO', patterns: [/\bGALLO\b/] },
  { canonical: 'ANDORINHA', patterns: [/\bANDORINHA\b/] },
  { canonical: 'BORGES', patterns: [/\bBORGES\b/] },
  { canonical: 'LIZA', patterns: [/\bLIZA\b/] },
  { canonical: 'SOYA', patterns: [/\bSOYA\b/] },
  { canonical: 'UNIAO', patterns: [/\bUNIAO\b/] },
  { canonical: 'GUARANI', patterns: [/\bGUARANI\b/] },
  { canonical: 'NATUROVOS', patterns: [/\bNATUROVOS\b/] },
  { canonical: 'HAPPY EGGS', patterns: [/\bHAPPY\s+EGGS\b/] },
];

/**
 * Expande abreviações fiscais comuns de marca/produto para melhorar matching determinístico.
 */
export function expandFiscalReceiptText(raw: string): string {
  let out = normalizeUpper(raw);
  out = out.replace(/\bCR\.?\s+(?:DE\s+)?LTE\b/g, 'CREME DE LEITE');
  out = out.replace(/\bCR\.?\s+LEITE\b/g, 'CREME DE LEITE');
  out = out.replace(/\bCR\.?\s+RIC(?:OTA)?\b/g, 'CREME DE RICOTA');
  out = out.replace(/\bCR\.?\s+CHEESE\b/g, 'CREAM CHEESE');
  out = out.replace(/\bCR\.?\s+DENTAL\b/g, 'CREME DENTAL');
  out = out.replace(/\bQJO\b/g, 'QUEIJO');
  out = out.replace(/\bCHA\s+VDE\b/g, 'CHA VERDE');
  out = out.replace(/\bLEITE\s+L\.?\s*V\.?\b/g, 'LEITE LONGA VIDA');
  out = out.replace(/\bLEITELV(?=[A-Z])/g, 'LEITE LONGA VIDA ');
  out = out.replace(/\bFAT\.?\b/g, 'FATIADO');
  out = out.replace(/\bHAMBURGER\b/g, 'HAMBURGUER');
  out = out.replace(/\bBOV\.?\b/g, 'BOVINO');
  out = out.replace(/\bCERV\.?\b/g, 'CERVEJA');
  out = out.replace(/\bBEB\.?\s+HIDRO\b/g, 'BEBIDA HIDROTONICA');
  out = out.replace(/\bPRES\.?\s+CRU\b/g, 'PRESUNTO CRU');
  out = out.replace(/\bDEF\.?\b/g, 'DEFUMADO');
  out = out.replace(/\bNAT\.?\b/g, 'NATURAL');
  out = out.replace(/\bBAUN\.?\b/g, 'BAUNILHA');
  out = out.replace(/\bCHOC\.?\b/g, 'CHOCOLATE');
  out = out.replace(/\bMOST\.?\b/g, 'MOSTARDA');
  out = out.replace(/\bTP\b/g, 'TETRA PAK');
  out = out.replace(/\bG\s*\.\s*SQUARE\b/g, 'GRANO SQUARE');
  out = out.replace(/\bBARIL\b/g, 'BARILLA');
  out = out.replace(/\bD\s*\.\s*RAVELLO\b/g, 'DON RAVELLO');
  out = out.replace(/\bMANTIQ\b/g, 'MANTIQUEIRA');
  out = out.replace(/\bPRESID\b/g, 'PRESIDENT');
  out = out.replace(/\bDEO\s+AERO\b/g, 'DESODORANTE AEROSOL');
  out = out.replace(/\bDEO\b/g, 'DESODORANTE');
  out = out.replace(/\bAERO\b/g, 'AEROSOL');
  out = out.replace(/\bMOLHO\s+PES\b/g, 'MOLHO PESTO');
  out = out.replace(/\bMAC\b/g, 'MACARRAO');
  out = out.replace(/\bLING\b/g, 'LINGUINE');
  out = out.replace(/\bLIMP\.?\s+MULT\.?\b/g, 'LIMPADOR MULTIUSO');
  out = out.replace(/\bLIMP\.?\b/g, 'LIMPADOR');
  out = out.replace(/\bMULT\.?\b/g, 'MULTIUSO');
  out = out.replace(/\bDESINF\.?\b/g, 'DESINFETANTE');
  out = out.replace(/\bDETERG\.?\b/g, 'DETERGENTE');
  out = out.replace(/\bAMAC\.?\b/g, 'AMACIANTE');
  out = out.replace(/\bAG\.?\s+SAN(?:IT)?\.?\b/g, 'AGUA SANITARIA');
  out = out.replace(/\bFERM\.?\b/g, 'FERMENTO');
  out = out.replace(/\bBEB\.?\s+PROT\.?\b/g, 'BEBIDA PROTEICA');
  return out;
}

export function extractCanonicalBrandFromText(
  text: string,
  explicitBrand?: string | null,
): string | null {
  const sources = [explicitBrand ?? '', text].filter((s) => s.trim().length > 0);
  for (const src of sources) {
    const upper = normalizeUpper(src);
    for (const entry of KNOWN_BRAND_DICTIONARY) {
      if (entry.patterns.some((pattern) => pattern.test(upper))) {
        return entry.canonical;
      }
    }
  }
  if (explicitBrand && explicitBrand.trim().length >= 2) {
    const tokens = normalizePlausibilityTokens(explicitBrand);
    if (tokens.length > 0) {
      return tokens.join(' ');
    }
  }
  return null;
}

// =============================================================================
// REGRA B — Tipo / Formato Físico e Substantivo-Núcleo (grupos mutuamente exclusivos)
// =============================================================================

const HYGIENE_TYPE_PATTERNS: ReadonlyArray<{ type: string; pattern: RegExp }> = [
  {
    type: 'desodorante',
    pattern: /\b(?:DESODORANTE|DEO|AEROSOL|AEROSSOL|ANTITRANSPIRANTE|ROLL\s*-?\s*ON|ROLLON)\b/,
  },
  {
    type: 'sabonete',
    pattern: /\b(?:SABONETE|SABONETE\s+LIQUIDO|SABONETE\s+EM\s+BARRA|SOAP)\b/,
  },
  { type: 'shampoo', pattern: /\b(?:SHAMPOO|XAMPU)\b/ },
  { type: 'condicionador', pattern: /\b(?:CONDICIONADOR|MASCARA\s+CAPILAR)\b/ },
  {
    type: 'creme_dental',
    pattern: /\b(?:CREME\s+DENTAL|PASTA\s+DE\s+DENTE|GEL\s+DENTAL|ENXAGUANTE\s+BUCAL|FIO\s+DENTAL|ESCOVA\s+DENTAL)\b/,
  },
  { type: 'hidratante', pattern: /\b(?:HIDRATANTE|LOCAO\s+CORPORAL|CREME\s+CORPORAL)\b/ },
  { type: 'papel_higienico', pattern: /\b(?:PAPEL\s+HIGIENICO|LENCO\s+UMEDECIDO|ABSORVENTE)\b/ },
];

const CLEANING_TYPE_PATTERNS: ReadonlyArray<{ type: string; pattern: RegExp }> = [
  {
    type: 'lava_roupa',
    pattern: /\b(?:LAVA\s*ROUPAS?|SABAO\s+(?:EM\s+)?PO|SABAO\s+LIQUIDO\s+PARA\s+ROUPAS|TIRA\s+MANCHAS|OMO|ARIEL)\b/,
  },
  { type: 'amaciante', pattern: /\bAMACIANTE\b/ },
  { type: 'detergente_louca', pattern: /\b(?:DETERGENTE|LAVA\s*LOUCAS?)\b/ },
  { type: 'agua_sanitaria', pattern: /\b(?:AGUA\s+SANITARIA|ALVEJANTE|CLORO)\b/ },
  { type: 'desinfetante', pattern: /\b(?:DESINFETANTE|MULTIUSO|LIMPADOR)\b/ },
];

const CLEANING_FORMAT_PATTERNS: ReadonlyArray<{ format: string; pattern: RegExp }> = [
  { format: 'po', pattern: /\b(?:EM\s+PO|ROUPAS?\s+PO|SABAO\s+PO|PO)\b/ },
  { format: 'liquido', pattern: /\b(?:LIQUIDO|LIQUIDA|LIQ|REFIL|SACHE|GEL)\b/ },
  { format: 'capsula', pattern: /\b(?:CAPSULAS?|PODS?|PASTILHAS?|TABLETES?)\b/ },
  { format: 'barra', pattern: /\b(?:EM\s+BARRA|BARRA|PEDRA)\b/ },
];

const CORE_FOOD_NOUN_PATTERNS: ReadonlyArray<{ noun: string; pattern: RegExp }> = [
  { noun: 'rucula', pattern: /\bRUCULA\b/ },
  { noun: 'mandioca', pattern: /\b(?:MANDIOCA|AIPIM|MACAXEIRA)\b/ },
  { noun: 'alface', pattern: /\bALFACE\b/ },
  { noun: 'espinafre', pattern: /\bESPINAFRE\b/ },
  { noun: 'agriao', pattern: /\bAGRIAO\b/ },
  { noun: 'couve', pattern: /\bCOUVE\b/ },
  { noun: 'salada_folhas', pattern: /\b(?:SALADA|MIX\s+DE\s+FOLHAS|PRIMAVERA\s+MIX|FOLHAS)\b/ },
  { noun: 'quinoa', pattern: /\bQUINOA\b/ },
  { noun: 'molho_pesto', pattern: /\b(?:PESTO|MOLHO\s+PES)\b/ },
  { noun: 'tomate_pelado', pattern: /\b(?:TOMATE\s+PELADO|PELATI|PASSATA|EXTRATO\s+DE\s+TOMATE)\b/ },
  { noun: 'molho_tomate', pattern: /\b(?:MOLHO\s+DE\s+TOMATE|MOLHO\s+TOMATE|MOLHO\s+BOLONHESA|MOLHO\s+SUGO)\b/ },
  {
    noun: 'macarrao',
    pattern: /\b(?:MACARRAO|ESPAGUETE|SPAGHETTI|LINGUINE|LINGUINI|PENNE|FUSILLI|RIGATONI|TALHARIM|FETTUCCINE|MASSA\s+ALIMENTICIA|LASANHA)\b/,
  },
  { noun: 'ovo', pattern: /\b(?:OVOS?|OVO\s+BRANCO|OVO\s+VERMELHO|OVO\s+CAIPIRA|OVO\s+EXTRA)\b/ },
  {
    noun: 'carne_bovina_suina',
    pattern: /\b(?:CARNE\s+BOVINA|PICANHA|PATINHO|ALCATRA|CONTRA\s*FILE|FILE\s+MIGNON|ACEM|COSTELA|LOMBO|PERNIL|BISTECA|LINGUICA|BACON|PRESUNTO)\b/,
  },
  {
    noun: 'frango',
    pattern: /\b(?:FRANGO|PEITO\s+DE\s+FRANGO|COXA|SOBRECOXA|FILEZINHO|SASSAMI)\b/,
  },
  {
    noun: 'peixe_frutos_mar',
    pattern: /\b(?:PEIXE|SALMAO|TILAPIA|ATUM|SARDINHA|BACALHAU|CAMARAO|MERLUZA)\b/,
  },
  { noun: 'geleia', pattern: /\b(?:GELEIA|COMPOTA)\b/ },
  { noun: 'cappuccino_cafe', pattern: /\b(?:CAPPUCCINO|CAFE\s+SOLUVEL|CAFE\s+TORRADO|CAFE\s+MOIDO|CAFE\s+EM\s+GRAOS)\b/ },
  { noun: 'arroz', pattern: /\bARROZ\b/ },
  { noun: 'feijao', pattern: /\bFEIJAO\b/ },
  { noun: 'grao_de_bico', pattern: /\bGRAO\s+DE\s+BICO\b/ },
  { noun: 'lentilha', pattern: /\bLENTILHA\b/ },
  { noun: 'leite', pattern: /\b(?:LEITE\s+UHT|LEITE\s+INTEGRAL|LEITE\s+DESNATADO|LEITE\s+SEMIDESNATADO|LEITE\s+LONG|LEITE\s+A2|LEITE\s+TIPO|LEITE\s+EM\s+PO|LEITE\s+DE\s+AVEIA|LEITE\s+DE\s+AMENDOA)\b/ },
  { noun: 'iogurte', pattern: /\b(?:IOGURTE|COALHADA|KEFIR)\b/ },
  { noun: 'queijo', pattern: /\b(?:QUEIJO|MUSSARELA|MUCARELA|PARMESAO|PRATO|MINAS|RICOTA|COTTAGE|BRIE|CAMEMBERT|GORGONZOLA|PROVOLONE|REQUEIJAO|CREAM\s+CHEESE)\b/ },
  { noun: 'manteiga_margarina', pattern: /\b(?:MANTEIGA|MARGARINA)\b/ },
  { noun: 'azeite', pattern: /\bAZEITE\b/ },
  { noun: 'oleo', pattern: /\bOLEO\b/ },
  { noun: 'vinagre', pattern: /\bVINAGRE\b/ },
  { noun: 'pao', pattern: /\b(?:PAO|PAES|BISNAGUINHA|TORRADA|CROISSANT|CIABATTA|BAGUETE)\b/ },
  { noun: 'biscoito', pattern: /\b(?:BISCOITO|BOLACHA|COOKIE|WAFER|CRACKER)\b/ },
  { noun: 'suco', pattern: /\b(?:SUCO|NECTAR)\b/ },
  { noun: 'refrigerante', pattern: /\b(?:REFRIGERANTE|COCA\s*COLA|GUARANA|PEPSI|SPRITE|FANTA)\b/ },
  { noun: 'agua', pattern: /\bAGUA\s+MINERAL\b/ },
  { noun: 'chocolate', pattern: /\b(?:BOMBOM|TABLETE\s+DE\s+CHOCOLATE|CHOCOLATE\s+AO\s+LEITE|CHOCOLATE\s+AMARGO|ACHOCOLATADO)\b/ },
];

function extractMatches(
  text: string,
  rules: ReadonlyArray<{ type?: string; format?: string; noun?: string; flavor?: string; pattern: RegExp }>,
): string[] {
  const found: string[] = [];
  for (const rule of rules) {
    if (rule.pattern.test(text)) {
      const key = rule.type ?? rule.format ?? rule.noun ?? rule.flavor ?? '';
      if (key && !found.includes(key)) {
        found.push(key);
      }
    }
  }
  return found;
}

// =============================================================================
// REGRA D — Sabor, Variante e Restrição Alimentar
// =============================================================================

const FLAVOR_MODIFIER_PATTERNS: ReadonlyArray<{ flavor: string; pattern: RegExp }> = [
  { flavor: 'mirtilo', pattern: /\b(?:MIRTILO|BLUEBERRY)\b/ },
  { flavor: 'framboesa', pattern: /\b(?:FRAMBOESA|RASPBERRY)\b/ },
  { flavor: 'morango', pattern: /\bMORANGO\b/ },
  { flavor: 'damasco', pattern: /\b(?:DAMASCO|APRICOT)\b/ },
  { flavor: 'cappuccino', pattern: /\bCAPPUCCINO\b/ },
  { flavor: 'avela', pattern: /\bAVELA\b/ },
  { flavor: 'pessego', pattern: /\bPESSEGO\b/ },
  { flavor: 'manga', pattern: /\bMANGA\b/ },
  { flavor: 'maracuja', pattern: /\bMARACUJA\b/ },
  { flavor: 'limao', pattern: /\b(?:LIMAO|SICILIANO|TAITI)\b/ },
  { flavor: 'laranja', pattern: /\bLARANJA\b/ },
  { flavor: 'uva', pattern: /\bUVA\b/ },
  { flavor: 'maca', pattern: /\bMACA\b/ },
  { flavor: 'banana', pattern: /\bBANANA\b/ },
  { flavor: 'abacaxi', pattern: /\bABACAXI\b/ },
  { flavor: 'amora', pattern: /\bAMORA\b/ },
  { flavor: 'cereja', pattern: /\bCEREJA\b/ },
  { flavor: 'ameixa', pattern: /\bAMEIXA\b/ },
  { flavor: 'figo', pattern: /\bFIGO\b/ },
  { flavor: 'goiaba', pattern: /\bGOIABA\b/ },
  { flavor: 'coco', pattern: /\bCOCO\b/ },
  { flavor: 'frutas_vermelhas', pattern: /\bFRUTAS\s+VERMELHAS\b/ },
  { flavor: 'baunilha', pattern: /\b(?:BAUNILHA|VANILLA)\b/ },
  { flavor: 'chocolate', pattern: /\b(?:CHOCOLATE|CACAU)\b/ },
  { flavor: 'caramelo', pattern: /\bCARAMELO\b/ },
  { flavor: 'amendoim', pattern: /\bAMENDOIM\b/ },
  { flavor: 'pistache', pattern: /\bPISTACHE\b/ },
  { flavor: 'menta_hortela', pattern: /\b(?:MENTA|HORTELA)\b/ },
  { flavor: 'gengibre', pattern: /\bGENGIBRE\b/ },
  { flavor: 'lavanda', pattern: /\bLAVANDA\b/ },
  { flavor: 'eucalipto', pattern: /\bEUCALIPTO\b/ },
  { flavor: 'neutro', pattern: /\bNEUTRO\b/ },
  { flavor: 'manjericao_pesto', pattern: /\b(?:PESTO|MANJERICAO)\b/ },
  { flavor: 'bolonhesa', pattern: /\bBOLONHESA\b/ },
  { flavor: 'quatro_queijos', pattern: /\b(?:4|QUATRO)\s+QUEIJOS\b/ },
];

function extractDietaryRestrictions(text: string): {
  zeroOrDiet: boolean;
  tradicionalExplicit: boolean;
  semLactose: boolean;
  milkFatType: 'integral' | 'semidesnatado' | 'desnatado' | null;
  grainIntegral: boolean;
  semGluten: boolean;
} {
  const zeroOrDiet = /\b(?:ZERO|DIET|SEM\s+ACUCAR|NO\s+SUGAR)\b/.test(text);
  const tradicionalExplicit = /\b(?:TRADICIONAL|ORIGINAL|COM\s+ACUCAR)\b/.test(text);
  const semLactose = /\b(?:SEM\s+LACTOSE|ZERO\s+LACTOSE|NOLAC|LACFREE)\b/.test(text);
  let milkFatType: 'integral' | 'semidesnatado' | 'desnatado' | null = null;
  if (/\b(?:SEMI\s*-?\s*DESNATAD[OA])\b/.test(text)) {
    milkFatType = 'semidesnatado';
  } else if (/\bDESNATAD[OA]\b/.test(text)) {
    milkFatType = 'desnatado';
  } else if (/\b(?:LEITE|IOGURTE|COALHADA|CREME\s+DE\s+LEITE)\b/.test(text) && /\bINTEGRAL\b/.test(text)) {
    milkFatType = 'integral';
  }
  const grainIntegral =
    !milkFatType &&
    /\b(?:PAO|ARROZ|MACARRAO|BISCOITO|TORRADA|FARINHA|MASSA|AVEIA|GRANOLA)\b/.test(text) &&
    /\bINTEGRAL\b/.test(text);
  const semGluten = /\b(?:SEM\s+GLUTEN|GLUTEN\s+FREE)\b/.test(text);

  return { zeroOrDiet, tradicionalExplicit, semLactose, milkFatType, grainIntegral, semGluten };
}

// =============================================================================
// REGRA E — Extração de Contagem de Unidades (`C/12`, `20 UN`, `12 OVOS`)
// =============================================================================

export function extractUnitCountFromText(text: string): number | null {
  const upper = normalizeUpper(text);

  const cSlash = upper.match(/\b(?:C\s*\/\s*|COM\s+)(\d{1,3})\b/);
  if (cSlash?.[1]) {
    const n = Number.parseInt(cSlash[1], 10);
    if (Number.isFinite(n) && n >= 2 && n <= 200) return n;
  }

  const afterNum = upper.match(
    /\b(\d{1,3})\s*(?:UN|UNID|UNIDADE|UNIDADES|OVOS|OVO|ROLOS|ROLO|CAPSULAS|CAPSULA|SACHES|SACHE|LATAS|LATA|GARRAFAS|GARRAFA|PACOTES|PCT|PC|PCS|FOLHAS|LENCOS|TABLETES|PASTILHAS|UNIDS)\b/,
  );
  if (afterNum?.[1]) {
    const n = Number.parseInt(afterNum[1], 10);
    if (Number.isFinite(n) && n >= 2 && n <= 200) return n;
  }

  const beforeNum = upper.match(/\b(?:PACK|CAIXA|CX|FARDO|BANDEJA|BJA|ESTOJO|KIT)\s*(?:C\s*\/\s*)?(\d{1,3})\b/);
  if (beforeNum?.[1]) {
    const n = Number.parseInt(beforeNum[1], 10);
    if (Number.isFinite(n) && n >= 2 && n <= 200) return n;
  }

  return null;
}

function normalizePlausibilityTokens(raw: string): string[] {
  return stripDiacritics(raw)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !GENERIC_BRAND_STOPWORDS.has(t));
}

function isValidNonScaleGtin(raw?: string | null): boolean {
  if (!raw) return false;
  const digits = raw.replace(/[\s-]+/g, '').trim();
  if (!/^\d{8,14}$/.test(digits) || /^0+$/.test(digits)) return false;
  if (digits.length === 13 && digits.startsWith('2')) return false;
  return true;
}

interface ExtractedMeasure {
  dimension: 'mass' | 'volume';
  /** Valor normalizado em gramas (mass) ou mililitros (volume) */
  baseAmount: number;
}

function extractMeasureFromText(
  text: string,
  explicitValue?: number | null,
  explicitUnit?: string | null,
): ExtractedMeasure | null {
  if (
    typeof explicitValue === 'number' &&
    Number.isFinite(explicitValue) &&
    explicitValue > 0 &&
    typeof explicitUnit === 'string' &&
    explicitUnit.trim().length > 0
  ) {
    const u = explicitUnit.trim().toLowerCase();
    if (u === 'kg') return { dimension: 'mass', baseAmount: explicitValue * 1000 };
    if (u === 'g' || u === 'gr') return { dimension: 'mass', baseAmount: explicitValue };
    if (u === 'l' || u === 'lt') return { dimension: 'volume', baseAmount: explicitValue * 1000 };
    if (u === 'ml') return { dimension: 'volume', baseAmount: explicitValue };
  }

  const upper = normalizeUpper(text).replace(
    /\b\d+(?:[.,]\d+)?\s*G\s+(?:DE\s+)?PROT(?:EINA|EINAS)?\b/g,
    ' ',
  );
  const mlMatch =
    upper.match(/\b(\d+(?:[.,]\d+)?)\s*ML\b/) ??
    upper.match(/(?:^|[^0-9])(\d{2,4})\s*ML(?=$|[^A-Z0-9]|[A-Z]{2,})/);
  if (mlMatch?.[1]) {
    const val = Number.parseFloat(mlMatch[1].replace(',', '.'));
    if (Number.isFinite(val) && val > 0) return { dimension: 'volume', baseAmount: val };
  }

  const lMatch =
    upper.match(/\b(\d+(?:[.,]\d+)?)\s*(?:L|LT|LITRO|LITROS)\b/) ??
    upper.match(/(?:^|[^0-9])(\d+(?:[.,]\d+)?)\s*(?:LT|L)(?=$|[^A-Z0-9]|DESNATADO|INTEGRAL|SEMIDESNATADO|ZERO|LIMAO|LARANJA)/);
  if (lMatch?.[1]) {
    const val = Number.parseFloat(lMatch[1].replace(',', '.'));
    if (Number.isFinite(val) && val > 0 && val <= 20) return { dimension: 'volume', baseAmount: val * 1000 };
  }

  const gMatch =
    upper.match(/\b(\d+(?:[.,]\d+)?)\s*(?:G|GR|GRAMAS)\b/) ??
    upper.match(/(?:^|[^0-9])(\d{2,4})\s*(?:GR|G)(?=$|[^A-Z0-9]|[A-Z]{2,})/);
  if (gMatch?.[1]) {
    const val = Number.parseFloat(gMatch[1].replace(',', '.'));
    if (Number.isFinite(val) && val >= 5 && val <= 5000) return { dimension: 'mass', baseAmount: val };
  }

  const kgMatch =
    upper.match(/\b(\d+(?:[.,]\d+)?)\s*(?:KG|QUILO|QUILOS)\b/) ??
    upper.match(/(?:^|[^0-9])(\d+(?:[.,]\d+)?)\s*KG(?=$|[^A-Z0-9]|[A-Z]{2,})/);
  if (kgMatch?.[1]) {
    const val = Number.parseFloat(kgMatch[1].replace(',', '.'));
    if (Number.isFinite(val) && val > 0 && val <= 25) return { dimension: 'mass', baseAmount: val * 1000 };
  }

  return null;
}

function isCorridorCompatibleWithMappedCategories(
  candidatePath: string,
  mappedPaths: ReadonlyArray<string>,
): boolean {
  const normCandidate = stripDiacritics(candidatePath)
    .toLowerCase()
    .replace(/\s*[>»/]\s*/g, ' > ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normCandidate) return true;

  const candidateSegments = normCandidate
    .split(' > ')
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  const candidateTokens = new Set(normalizePlausibilityTokens(normCandidate));

  for (const rawMapped of mappedPaths) {
    const normMapped = stripDiacritics(rawMapped)
      .toLowerCase()
      .replace(/\s*[>»/]\s*/g, ' > ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!normMapped) continue;

    if (
      normCandidate === normMapped ||
      normCandidate.startsWith(`${normMapped} >`) ||
      normMapped.startsWith(`${normCandidate} >`)
    ) {
      return true;
    }

    const mappedSegments = normMapped
      .split(' > ')
      .map((s) => s.trim())
      .filter((s) => s.length >= 2);

    const sharedSegment = mappedSegments.some((seg) => candidateSegments.includes(seg));
    if (sharedSegment) return true;

    const mappedTokens = normalizePlausibilityTokens(normMapped);
    const sharedTokens = mappedTokens.filter((t) => candidateTokens.has(t));
    if (sharedTokens.length > 0) return true;
  }

  return false;
}

/**
 * Trava endurecida de plausibilidade para recuperação automática de EAN e enriquecimento comercial:
 * - Proteção soberana (`manual_override` / `manual_commercial_override`) e bloqueio `PER_WEIGHT`.
 * - Regra A: exige GTIN GS1 válido (8–14 dígitos, não balança prefixo 2) quando `requireCandidateGtin !== false`.
 * - Regra B: compatibilidade obrigatória de tipo/formato físico (higiene, limpeza pó vs líquido, núcleo alimentar).
 * - Regra C: bloqueio de troca de marca com dicionário de abreviações fiscais (`BAR`/`BARIL`, `G.SQUARE`, `DON RAVELLO`, etc.).
 * - Regra D: compatibilidade de sabor, variante e restrição (`zero`/`diet`/`integral`/`sem lactose`).
 * - Regra E: tolerância rígida de gramatura/volume (`<= 10%`) e igualdade exata de contagem de unidades (`C/N`).
 * - Calcula confiança determinística `[0, 1]` para acionar Regra F (`gemini-3.5-flash-lite`) na faixa intermediária `0.70–0.88`.
 */
export function evaluateStoreEanRecoveryPlausibility(
  input: StoreEanRecoveryPlausibilityInput,
): StoreEanRecoveryPlausibilityResult {
  if (input.manualOverride === true || input.manualCommercialOverride === true) {
    return {
      plausible: false,
      lock_triggered: 'manual_override_protected',
      confidence: 0,
      reason: 'Registro protegido por curadoria manual (manual_override / manual_commercial_override).',
    };
  }

  const priceBasis = (input.dimensionalProfile?.price_basis ?? '').toString().trim().toUpperCase();
  const unitUpper = (input.itemUnit ?? '').toString().trim().toUpperCase();
  const macroUpper = normalizeUpper(input.categoriaMacro ?? '');
  const subUpper = normalizeUpper(input.subcategoria ?? '');
  const descUpper = normalizeUpper(input.itemDescription);
  const expandedItemDesc = expandFiscalReceiptText(input.itemDescription);
  const cleanExpandedName = input.cleanDisplayName
    ? expandFiscalReceiptText(input.cleanDisplayName)
    : '';
  const canonicalUpper = normalizeUpper(
    [input.canonicalName ?? '', ...(input.searchAliases ?? [])].filter(Boolean).join(' '),
  );
  const combinedItemContext = [expandedItemDesc, cleanExpandedName, canonicalUpper]
    .filter(Boolean)
    .join(' ')
    .trim();
  const expandedCandidateName = expandFiscalReceiptText(input.candidate.name);

  const isBulkByTaxonomy =
    priceBasis === 'PER_WEIGHT' ||
    (unitUpper === 'KG' && !/\b\d+(?:[.,]\d+)?\s*(?:G|GR|KG|ML|L)\b/.test(descUpper)) ||
    PER_WEIGHT_BULK_SIGNAL.test(`${macroUpper} ${subUpper} ${descUpper}`);

  if (isBulkByTaxonomy) {
    return {
      plausible: false,
      lock_triggered: 'weighable_per_weight_blocked',
      confidence: 0,
      reason: 'Itens pesáveis/granel (PER_WEIGHT) nunca devem receber GTIN ou foto de vitrine.',
    };
  }

  if (input.requireCandidateGtin !== false && !isValidNonScaleGtin(input.candidate.gtin)) {
    return {
      plausible: false,
      lock_triggered: 'invalid_gtin',
      confidence: 0,
      reason: `GTIN retornado pela loja é inválido ou ausente: "${input.candidate.gtin ?? ''}".`,
    };
  }

  // Portão 4 — Trava permanente de coerência semântica do store_lookup (domínio, qualificadores críticos, marca conhecida e kit vs unitário)
  const gate4StoreCoherence = validateStoreLookupSemanticCoherence({
    originalDescription: input.itemDescription,
    originalBrand: input.itemBrand ?? null,
    categoriaMacro: input.categoriaMacro ?? null,
    subcategoria: input.subcategoria ?? null,
    productTypeKey: input.productTypeKey ?? null,
    canonicalName: input.canonicalName ?? null,
    candidateName: input.candidate.name,
    candidateBrand: input.candidate.brand ?? null,
    candidateCategoryPath: input.candidate.storeCategoryPath ?? null,
  });
  if (!gate4StoreCoherence.coherent) {
    const mappedLock: StoreEanRecoveryPlausibilityResult['lock_triggered'] =
      gate4StoreCoherence.lock_triggered === 'known_brand_mismatch'
        ? 'brand_mismatch'
        : gate4StoreCoherence.lock_triggered === 'critical_attribute_mismatch'
          ? gate4StoreCoherence.reason?.startsWith('Estado físico invertido')
            ? 'product_type_format_mismatch'
            : 'flavor_variant_mismatch'
          : gate4StoreCoherence.lock_triggered === 'domain_mismatch'
            ? 'corridor_mismatch'
            : 'product_type_format_mismatch';
    return {
      plausible: false,
      lock_triggered: mappedLock,
      confidence: 0,
      reason:
        gate4StoreCoherence.reason ??
        'Bloqueado pelo Portão 4 de coerência semântica do store_lookup.',
    };
  }

  // Coerência semântica básica (álcool, famílias exclusivas, categoria macro)
  const coherence = isGlobalCatalogEntryCoherentWithReceiptItem({
    receiptDescription: cleanExpandedName
      ? `${expandedItemDesc} ${cleanExpandedName}`
      : expandedItemDesc,
    catalogDescription: expandedCandidateName,
    receiptUnit: input.itemUnit ?? undefined,
  });
  if (!coherence.coherent) {
    return {
      plausible: false,
      lock_triggered: 'semantic_incoherence',
      confidence: 0,
      reason: coherence.reason ?? 'Produto da loja semanticamente incoerente com o item da nota.',
    };
  }

  // Corredor compatível com mapped_store_categories
  const candidatePath = (input.candidate.storeCategoryPath ?? '').trim();
  const mappedByNetwork = input.mappedStoreCategories ?? {};
  const specificNetworkPaths = mappedByNetwork[input.candidate.redeSlug] ?? [];
  const allMappedPaths =
    specificNetworkPaths.length > 0
      ? specificNetworkPaths
      : Object.values(mappedByNetwork).flat();

  let corridorMatched = false;
  if (candidatePath.length > 0 && allMappedPaths.length > 0) {
    if (!isCorridorCompatibleWithMappedCategories(candidatePath, allMappedPaths)) {
      return {
        plausible: false,
        lock_triggered: 'corridor_mismatch',
        confidence: 0,
        reason: `Corredor da loja "${candidatePath}" incompatível com mapped_store_categories (${allMappedPaths.slice(0, 3).join(', ')}).`,
      };
    }
    corridorMatched = true;
  }

  // =========================================================================
  // REGRA B — Compatibilidade obrigatória de Tipo / Formato Físico do Produto
  // =========================================================================

  const itemHygieneTypes = extractMatches(combinedItemContext, HYGIENE_TYPE_PATTERNS);
  const candHygieneTypes = extractMatches(expandedCandidateName, HYGIENE_TYPE_PATTERNS);
  if (itemHygieneTypes.length > 0 && candHygieneTypes.length > 0) {
    const sharesHygiene = itemHygieneTypes.some((t) => candHygieneTypes.includes(t));
    if (!sharesHygiene) {
      return {
        plausible: false,
        lock_triggered: 'product_type_format_mismatch',
        confidence: 0,
        reason: `Tipo de higiene incompatível: fiscal (${itemHygieneTypes.join('/')}) ≠ candidato (${candHygieneTypes.join('/')}).`,
      };
    }
  }

  const itemCleanTypes = extractMatches(combinedItemContext, CLEANING_TYPE_PATTERNS);
  const candCleanTypes = extractMatches(expandedCandidateName, CLEANING_TYPE_PATTERNS);
  if (itemCleanTypes.length > 0 && candCleanTypes.length > 0) {
    const sharesClean = itemCleanTypes.some((t) => candCleanTypes.includes(t));
    if (!sharesClean) {
      return {
        plausible: false,
        lock_triggered: 'product_type_format_mismatch',
        confidence: 0,
        reason: `Tipo de limpeza incompatível: fiscal (${itemCleanTypes.join('/')}) ≠ candidato (${candCleanTypes.join('/')}).`,
      };
    }
  }

  const isCleaningContext =
    itemCleanTypes.length > 0 ||
    candCleanTypes.length > 0 ||
    macroUpper.includes('LIMPEZA') ||
    subUpper.includes('ROUPA');
  if (isCleaningContext) {
    const itemFormats = extractMatches(expandedItemDesc, CLEANING_FORMAT_PATTERNS);
    const candFormats = extractMatches(expandedCandidateName, CLEANING_FORMAT_PATTERNS);
    if (itemFormats.length > 0 && candFormats.length > 0) {
      const sharesFormat = itemFormats.some((f) => candFormats.includes(f));
      if (!sharesFormat) {
        return {
          plausible: false,
          lock_triggered: 'product_type_format_mismatch',
          confidence: 0,
          reason: `Formato físico incompatível em limpeza/lavanderia: fiscal (${itemFormats.join('/')}) ≠ candidato (${candFormats.join('/')}).`,
        };
      }
    }
  }

  const itemFoodNouns = extractMatches(expandedItemDesc, CORE_FOOD_NOUN_PATTERNS);
  const canonicalFoodNouns = extractMatches(canonicalUpper, CORE_FOOD_NOUN_PATTERNS);
  const effectiveItemFoodNouns = itemFoodNouns.length > 0 ? itemFoodNouns : canonicalFoodNouns;
  const candFoodNouns = extractMatches(expandedCandidateName, CORE_FOOD_NOUN_PATTERNS);

  if (effectiveItemFoodNouns.length > 0 && candFoodNouns.length > 0) {
    const primaryItemNouns =
      effectiveItemFoodNouns.includes('macarrao') && effectiveItemFoodNouns.includes('ovo')
        ? effectiveItemFoodNouns.filter((n) => n !== 'ovo')
        : effectiveItemFoodNouns;
    const primaryCandNouns =
      candFoodNouns.includes('macarrao') && candFoodNouns.includes('ovo')
        ? candFoodNouns.filter((n) => n !== 'ovo')
        : candFoodNouns;

    const sharesFoodNoun = primaryItemNouns.some((n) => primaryCandNouns.includes(n));
    if (!sharesFoodNoun) {
      return {
        plausible: false,
        lock_triggered: 'product_type_format_mismatch',
        confidence: 0,
        reason: `Substantivo-núcleo alimentar incompatível: fiscal (${primaryItemNouns.join('/')}) ≠ candidato (${primaryCandNouns.join('/')}).`,
      };
    }
  }

  // =========================================================================
  // REGRA C — Bloqueio de Troca de Marca (com dicionário de abreviações fiscais + match conceitual dinâmico)
  // =========================================================================
  const expectedBrand =
    extractCanonicalBrandFromText(input.itemDescription, input.itemBrand) ??
    (input.cleanDisplayName
      ? extractCanonicalBrandFromText(input.cleanDisplayName, input.itemBrand)
      : null) ??
    extractCanonicalBrandFromText(canonicalUpper);
  const candidateBrand = extractCanonicalBrandFromText(
    input.candidate.name,
    input.candidate.brand,
  );

  let brandMatched = false;
  if (expectedBrand) {
    const candidateHaystack = normalizeUpper(
      `${input.candidate.brand ?? ''} ${expandedCandidateName}`,
    );
    const expectedTokens = normalizePlausibilityTokens(expectedBrand);
    const matchesByCanonical = candidateBrand !== null && candidateBrand === expectedBrand;
    const matchesByTokens =
      expectedTokens.length > 0 && expectedTokens.every((tok) => candidateHaystack.includes(tok));

    if (!matchesByCanonical && !matchesByTokens) {
      return {
        plausible: false,
        lock_triggered: 'brand_mismatch',
        confidence: 0,
        reason: `Marca fiscal ("${expectedBrand}") incompatível com marca do candidato ("${candidateBrand ?? input.candidate.brand ?? input.candidate.name}").`,
      };
    }
    brandMatched = true;
  } else if (input.candidate.brand) {
    const dynamicBrandTokens = normalizePlausibilityTokens(input.candidate.brand);
    const itemHaystack = normalizeUpper(`${expandedItemDesc} ${cleanExpandedName}`);
    if (
      dynamicBrandTokens.length > 0 &&
      dynamicBrandTokens.every((tok) => itemHaystack.includes(tok))
    ) {
      brandMatched = true;
    }
  }

  // =========================================================================
  // REGRA D — Compatibilidade de Sabor, Variante e Restrição Alimentar
  // =========================================================================
  const itemFlavors = extractMatches(combinedItemContext, FLAVOR_MODIFIER_PATTERNS);
  const candFlavors = extractMatches(expandedCandidateName, FLAVOR_MODIFIER_PATTERNS);
  if (itemFlavors.length > 0 && candFlavors.length > 0) {
    const sharesFlavor = itemFlavors.some((fl) => candFlavors.includes(fl));
    if (!sharesFlavor) {
      return {
        plausible: false,
        lock_triggered: 'flavor_variant_mismatch',
        confidence: 0,
        reason: `Sabor/variante conflitante: fiscal (${itemFlavors.join('/')}) ≠ candidato (${candFlavors.join('/')}).`,
      };
    }
  }

  const itemDiet = extractDietaryRestrictions(combinedItemContext);
  const candDiet = extractDietaryRestrictions(expandedCandidateName);

  if (itemDiet.zeroOrDiet !== candDiet.zeroOrDiet) {
    if (itemDiet.zeroOrDiet || candDiet.zeroOrDiet) {
      return {
        plausible: false,
        lock_triggered: 'flavor_variant_mismatch',
        confidence: 0,
        reason: `Variante Zero/Diet conflitante entre item fiscal (${itemDiet.zeroOrDiet ? 'Zero/Diet' : 'Regular'}) e candidato (${candDiet.zeroOrDiet ? 'Zero/Diet' : 'Regular'}).`,
      };
    }
  }
  if (itemDiet.semLactose !== candDiet.semLactose) {
    return {
      plausible: false,
      lock_triggered: 'flavor_variant_mismatch',
      confidence: 0,
      reason: 'Restrição Sem Lactose conflitante entre item fiscal e candidato da loja.',
    };
  }
  if (itemDiet.milkFatType && candDiet.milkFatType && itemDiet.milkFatType !== candDiet.milkFatType) {
    return {
      plausible: false,
      lock_triggered: 'flavor_variant_mismatch',
      confidence: 0,
      reason: `Tipo de laticínio conflitante: fiscal (${itemDiet.milkFatType}) ≠ candidato (${candDiet.milkFatType}).`,
    };
  }
  if (itemDiet.grainIntegral !== candDiet.grainIntegral && itemDiet.grainIntegral) {
    return {
      plausible: false,
      lock_triggered: 'flavor_variant_mismatch',
      confidence: 0,
      reason: 'Item fiscal exige versão Integral, mas candidato não é Integral.',
    };
  }
  if (itemDiet.semGluten && !candDiet.semGluten) {
    return {
      plausible: false,
      lock_triggered: 'flavor_variant_mismatch',
      confidence: 0,
      reason: 'Item fiscal exige Sem Glúten, mas candidato não indica Sem Glúten.',
    };
  }

  // =========================================================================
  // REGRA E — Tolerância Rígida de Gramatura/Volume (<= 10%) e Contagem (C/N)
  // =========================================================================
  const itemUnitCount =
    extractUnitCountFromText(input.itemDescription) ??
    (input.cleanDisplayName ? extractUnitCountFromText(input.cleanDisplayName) : null);
  const candUnitCount = extractUnitCountFromText(input.candidate.name);
  let unitCountMatched = false;

  if (itemUnitCount !== null && candUnitCount !== null) {
    if (itemUnitCount !== candUnitCount) {
      return {
        plausible: false,
        lock_triggered: 'unit_count_mismatch',
        confidence: 0,
        reason: `Contagem de unidades divergente: fiscal (C/${itemUnitCount}) ≠ candidato (C/${candUnitCount}).`,
      };
    }
    unitCountMatched = true;
  }

  const itemMeasure =
    extractMeasureFromText(input.itemDescription) ??
    (input.cleanDisplayName ? extractMeasureFromText(input.cleanDisplayName) : null);
  const candidateMeasure = extractMeasureFromText(
    input.candidate.name,
    input.candidate.netQuantityValue,
    input.candidate.netQuantityUnit,
  );

  const isNearWaterDensityContext =
    priceBasis === 'PER_VOLUME' ||
    /\b(?:BEBIDAS|LATICINIOS|LIMPEZA|HIGIENE)\b/.test(`${macroUpper} ${subUpper}`) ||
    /\b(?:BEBIDA|LEITE|IOGURTE|SUCO|AGUA|REFRIGERANTE|CHA|CAFE|LIMPADOR|DETERGENTE|AMACIANTE|DESINFETANTE|LAVA\s*LOUCAS|SABAO\s+LIQUIDO|SHAMPOO|CONDICIONADOR|CREME|MOLHO|CATCHUP|KETCHUP|MOSTARDA|AZEITE|OLEO|VINAGRE|PROTEICA|PROTEICO|VITAMINA|COALHADA|KEFIR)\b/.test(
      `${combinedItemContext} ${expandedCandidateName}`,
    );

  if (priceBasis === 'PER_VOLUME' && candidateMeasure && candidateMeasure.dimension === 'mass') {
    const canAcceptNearWaterMass =
      isNearWaterDensityContext &&
      itemMeasure !== null &&
      Math.abs(itemMeasure.baseAmount - candidateMeasure.baseAmount) /
        Math.max(1, Math.min(itemMeasure.baseAmount, candidateMeasure.baseAmount)) <=
        0.1001;
    if (!canAcceptNearWaterMass) {
      return {
        plausible: false,
        lock_triggered: 'measure_mismatch',
        confidence: 0,
        reason: `Perfil dimensional exige volume (PER_VOLUME), mas produto da loja está em massa (${candidateMeasure.baseAmount}g).`,
      };
    }
  }

  let measureMatched = false;
  if (itemMeasure && candidateMeasure) {
    const minVal = Math.max(1, Math.min(itemMeasure.baseAmount, candidateMeasure.baseAmount));
    const diffRatio = Math.abs(itemMeasure.baseAmount - candidateMeasure.baseAmount) / minVal;
    if (itemMeasure.dimension !== candidateMeasure.dimension) {
      if (!isNearWaterDensityContext || diffRatio > 0.1001) {
        return {
          plausible: false,
          lock_triggered: 'measure_mismatch',
          confidence: 0,
          reason: `Dimensão divergente entre nota (${itemMeasure.dimension}) e loja (${candidateMeasure.dimension}).`,
        };
      }
    } else if (diffRatio > 0.1001) {
      return {
        plausible: false,
        lock_triggered: 'measure_mismatch',
        confidence: 0,
        reason: `Gramatura/volume excede tolerância máxima de 10%: nota (${itemMeasure.baseAmount}) vs loja (${candidateMeasure.baseAmount}).`,
      };
    }
    measureMatched = true;
  }

  // =========================================================================
  // CÁLCULO DE CONFIANÇA DETERMINÍSTICA (Regra F: 0.70–0.88 -> gemini-3.5-flash-lite)
  // =========================================================================
  const itemTokens = normalizePlausibilityTokens(expandedItemDesc);
  const cleanItemTokens = cleanExpandedName ? normalizePlausibilityTokens(cleanExpandedName) : [];
  const candTokens = new Set(normalizePlausibilityTokens(expandedCandidateName));
  const rawOverlapRatio =
    itemTokens.length > 0
      ? itemTokens.filter((t) => candTokens.has(t)).length / itemTokens.length
      : 0;
  const cleanOverlapRatio =
    cleanItemTokens.length > 0
      ? cleanItemTokens.filter((t) => candTokens.has(t)).length / cleanItemTokens.length
      : 0;
  const overlapRatio = Math.max(rawOverlapRatio, cleanOverlapRatio);

  let confidence = 0.56;
  if (brandMatched) confidence += 0.16;
  if (measureMatched || unitCountMatched) confidence += 0.13;
  if (corridorMatched) confidence += 0.06;
  confidence += Math.min(0.16, overlapRatio * 0.22);

  if (!expectedBrand && candidateBrand && !brandMatched) {
    const fiscalHasBrand = normalizeUpper(`${expandedItemDesc} ${cleanExpandedName}`).includes(
      candidateBrand,
    );
    if (!fiscalHasBrand) {
      confidence -= 0.12;
    }
  }
  if (itemUnitCount !== null && candUnitCount === null) {
    confidence -= 0.12;
  }
  if (itemMeasure !== null && candidateMeasure === null) {
    confidence -= 0.10;
  }
  if (effectiveItemFoodNouns.length > 0 && candFoodNouns.length === 0) {
    confidence -= 0.15;
  }

  confidence = Math.max(0, Math.min(1, Number(confidence.toFixed(2))));

  if (confidence < 0.7) {
    return {
      plausible: false,
      lock_triggered: 'semantic_incoherence',
      confidence,
      needs_ai_verification: false,
      reason: `Confiança determinística insuficiente (${confidence}) entre "${input.itemDescription}" e "${input.candidate.name}".`,
    };
  }

  return {
    plausible: true,
    lock_triggered: null,
    confidence,
    needs_ai_verification: confidence < 0.85,
  };
}

const AUDIT_SEVERE_CROSS_DEPT_GROUPS: ReadonlyArray<{
  group: 'limpeza' | 'higiene' | 'pet' | 'alimentos_bebidas';
  macroPattern: RegExp;
  pathPattern: RegExp;
}> = [
  {
    group: 'limpeza',
    macroPattern: /\b(?:LIMPEZA|LAVANDERIA|CASA)\b/,
    pathPattern: /\b(?:LIMPEZA|LAVANDERIA|DETERGENTE|AMACIANTE|DESINFETANTE|SANEANTES)\b/,
  },
  {
    group: 'higiene',
    macroPattern: /\b(?:HIGIENE|BELEZA|PERFUMARIA|CUIDADOS\s+PESSOAIS)\b/,
    pathPattern: /\b(?:HIGIENE|BELEZA|PERFUMARIA|CUIDADOS\s+PESSOAIS|BANHO|CABELOS|BUCAL)\b/,
  },
  {
    group: 'pet',
    macroPattern: /\b(?:PET|ANIMAIS)\b/,
    pathPattern: /\b(?:PET\s*SHOP|PET|CAES|GATOS|RACOES)\b/,
  },
  {
    group: 'alimentos_bebidas',
    macroPattern: /\b(?:ALIMENTOS|MERCEARIA|DESPENSA|HORTIFRUTI|FRIOS|LATICINIOS|CARNES|PEIXES|PADARIA|CONGELADOS|BEBIDAS|MATINAIS|GRAOS)\b/,
    pathPattern: /\b(?:ALIMENTOS|MERCEARIA|HORTIFRUTI|FRIOS|LATICINIOS|QUEIJOS|CARNES|ACOUGUE|PEIXARIA|PADARIA|CONGELADOS|BEBIDAS|ADECA|ADEGA|MATINAIS|BISCOITOS|IOGURTES|LEITES)\b/,
  },
];

function detectDepartmentGroupFromText(
  text: string,
  mode: 'macro' | 'path',
): 'limpeza' | 'higiene' | 'pet' | 'alimentos_bebidas' | null {
  const upper = normalizeUpper(text);
  if (!upper) return null;
  for (const entry of AUDIT_SEVERE_CROSS_DEPT_GROUPS) {
    const pattern = mode === 'macro' ? entry.macroPattern : entry.pathPattern;
    if (pattern.test(upper)) return entry.group;
  }
  return null;
}

/**
 * Auditoria calibrada para registros JÁ enriquecidos (`auditExistingEnrichments`) e validação
 * de candidatos de vitrine vinculados a um GTIN SEFAZ já válido.
 *
 * Princípio cirúrgico anti-falso-positivo:
 * - NÃO apaga enriquecimentos válidos apenas por variação de abreviação fiscal (`QJO`, `FAT`,
 *   `CHA VDE`, `TP`, `LEITE L V`, `BOV`, descrições coladas) ou rótulo "Zero/Sem Adição de Açúcar".
 * - Limpa SOMENTE quando há:
 *   1. GTIN ausente/inválido (`invalid_gtin`)
 *   2. Item verdadeiramente `PER_WEIGHT` a granel sem embalagem fechada (`weighable_per_weight_blocked`)
 *   3. Conflito real de família/categoria/tipo incompatível (ex.: limpeza com foto de alimento,
 *      desodorante vs sabonete, substantivo-núcleo alimentar mutuamente exclusivo, departamento incompatível)
 *   4. Conflito explícito de marca conhecida em ambos os lados (ex.: Barilla ≠ Cirio)
 *   5. Divergência grave de gramatura/volume (> 2x entre cupom e título comercial)
 */
export function evaluateExistingEnrichmentAuditPlausibility(input: {
  itemDescription: string;
  itemUnit?: string | null;
  categoriaMacro?: string | null;
  subcategoria?: string | null;
  canonicalName?: string | null;
  searchAliases?: ReadonlyArray<string> | null;
  dimensionalProfile?: {
    price_basis?: 'PER_PACK' | 'PER_WEIGHT' | 'PER_VOLUME' | string;
    unit?: 'un' | 'kg' | 'L' | string;
  } | null;
  manualOverride?: boolean;
  manualCommercialOverride?: boolean;
  gtinSource?: string | null;
  candidate: {
    gtin?: string | null;
    name: string;
    brand?: string | null;
    storeCategoryPath?: string | null;
    netQuantityValue?: number | null;
    netQuantityUnit?: string | null;
  };
}): StoreEanRecoveryPlausibilityResult {
  if (input.manualOverride === true || input.manualCommercialOverride === true) {
    return {
      plausible: false,
      lock_triggered: 'manual_override_protected',
      confidence: 0,
      reason: 'Registro protegido por curadoria manual (manual_override / manual_commercial_override).',
    };
  }

  const hasValidGtin = isValidNonScaleGtin(input.candidate.gtin);
  if (!hasValidGtin) {
    return {
      plausible: false,
      lock_triggered: 'invalid_gtin',
      confidence: 0,
      reason: `GTIN ausente ou inválido para enriquecimento de vitrine: "${input.candidate.gtin ?? ''}".`,
    };
  }

  const descUpper = normalizeUpper(input.itemDescription);
  const priceBasis = (input.dimensionalProfile?.price_basis ?? '').toString().trim().toUpperCase();
  const unitUpper = (input.itemUnit ?? '').toString().trim().toUpperCase();
  const itemMeasure = extractMeasureFromText(input.itemDescription);
  const itemUnitCount = extractUnitCountFromText(input.itemDescription);
  const hasExplicitBulkSignal = /\b(?:A\s+GRANEL|PESAVEL|KG\s+BALANCA|PADARIA\s+A\s+GRANEL)\b/.test(
    `${normalizeUpper(input.subcategoria ?? '')} ${descUpper}`,
  );
  const hasClosedPack =
    itemMeasure !== null ||
    itemUnitCount !== null ||
    /\b(?:CONGELAD|EMBALAD|PCT|PACOTE|BANDEJA|LATA|VIDRO|POTE|CX|CAIXA|TP|TETRA\s*PAK)\b/.test(descUpper);

  // Só bloqueia como PER_WEIGHT se for item realmente a granel / sem embalagem fechada
  const isTrueBulkPerWeight =
    hasExplicitBulkSignal ||
    (priceBasis === 'PER_WEIGHT' && !hasClosedPack) ||
    (unitUpper === 'KG' && !hasClosedPack);

  if (isTrueBulkPerWeight) {
    return {
      plausible: false,
      lock_triggered: 'weighable_per_weight_blocked',
      confidence: 0,
      reason: 'Item PER_WEIGHT a granel sem embalagem fechada não deve receber foto ou nome comercial de vitrine.',
    };
  }

  // Portão 4 — Trava permanente de coerência semântica do store_lookup mesmo com GTIN SEFAZ válido
  const gate4AuditCoherence = validateStoreLookupSemanticCoherence({
    originalDescription: input.itemDescription,
    categoriaMacro: input.categoriaMacro ?? null,
    subcategoria: input.subcategoria ?? null,
    canonicalName: input.canonicalName ?? null,
    fromExactSefazGtin: (input.gtinSource ?? '').toLowerCase() === 'sefaz',
    candidateName: input.candidate.name,
    candidateBrand: input.candidate.brand ?? null,
    candidateCategoryPath: input.candidate.storeCategoryPath ?? null,
  });
  if (!gate4AuditCoherence.coherent) {
    const mappedLock: StoreEanRecoveryPlausibilityResult['lock_triggered'] =
      gate4AuditCoherence.lock_triggered === 'known_brand_mismatch'
        ? 'brand_mismatch'
        : gate4AuditCoherence.lock_triggered === 'critical_attribute_mismatch'
          ? 'flavor_variant_mismatch'
          : gate4AuditCoherence.lock_triggered === 'domain_mismatch'
            ? 'corridor_mismatch'
            : 'product_type_format_mismatch';
    return {
      plausible: false,
      lock_triggered: mappedLock,
      confidence: 0,
      reason:
        gate4AuditCoherence.reason ??
        'Bloqueado pelo Portão 4 de coerência semântica do store_lookup.',
    };
  }

  const expandedItemDesc = expandFiscalReceiptText(input.itemDescription);
  const expandedCandidateName = expandFiscalReceiptText(input.candidate.name);
  const canonicalUpper = normalizeUpper(
    [input.canonicalName ?? '', ...(input.searchAliases ?? [])].filter(Boolean).join(' '),
  );
  const combinedItemContext = `${expandedItemDesc} ${canonicalUpper}`.trim();

  // 1. Conflito real de departamento/macro (ex.: limpeza com foto de alimento, higiene com bebida)
  const itemDeptGroup = detectDepartmentGroupFromText(
    `${input.categoriaMacro ?? ''} ${input.subcategoria ?? ''}`,
    'macro',
  );
  const candPathGroup = detectDepartmentGroupFromText(input.candidate.storeCategoryPath ?? '', 'path');
  if (itemDeptGroup && candPathGroup && itemDeptGroup !== candPathGroup) {
    return {
      plausible: false,
      lock_triggered: 'corridor_mismatch',
      confidence: 0,
      reason: `Conflito grave de departamento: item (${itemDeptGroup}) ≠ corredor da vitrine (${candPathGroup} · "${input.candidate.storeCategoryPath}").`,
    };
  }

  // 2. Coerência de família exclusiva e fronteira alcoólica (sem falsos positivos de macro-palavra isolada)
  if (isAlcoholicDescription(expandedItemDesc) !== isAlcoholicDescription(expandedCandidateName)) {
    return {
      plausible: false,
      lock_triggered: 'semantic_incoherence',
      confidence: 0,
      reason: `Conflito crítico na fronteira alcoólica entre cupom "${input.itemDescription}" e vitrine "${input.candidate.name}".`,
    };
  }
  const familyCheck = areDescriptionsFamilyCompatible(expandedItemDesc, expandedCandidateName);
  if (!familyCheck.compatible) {
    return {
      plausible: false,
      lock_triggered: 'semantic_incoherence',
      confidence: 0,
      reason: `Conflito real de família entre cupom e vitrine: ${familyCheck.reason}`,
    };
  }

  // 3. Conflito de tipo de higiene (ex.: desodorante ≠ sabonete) ou limpeza (ex.: lava-roupa ≠ amaciante)
  const itemHygieneTypes = extractMatches(combinedItemContext, HYGIENE_TYPE_PATTERNS);
  const candHygieneTypes = extractMatches(expandedCandidateName, HYGIENE_TYPE_PATTERNS);
  if (itemHygieneTypes.length > 0 && candHygieneTypes.length > 0) {
    const sharesHygiene = itemHygieneTypes.some((t) => candHygieneTypes.includes(t));
    if (!sharesHygiene) {
      return {
        plausible: false,
        lock_triggered: 'product_type_format_mismatch',
        confidence: 0,
        reason: `Tipo de higiene incompatível: fiscal (${itemHygieneTypes.join('/')}) ≠ vitrine (${candHygieneTypes.join('/')}).`,
      };
    }
  }

  const itemCleanTypes = extractMatches(combinedItemContext, CLEANING_TYPE_PATTERNS);
  const candCleanTypes = extractMatches(expandedCandidateName, CLEANING_TYPE_PATTERNS);
  if (itemCleanTypes.length > 0 && candCleanTypes.length > 0) {
    const sharesClean = itemCleanTypes.some((t) => candCleanTypes.includes(t));
    if (!sharesClean) {
      return {
        plausible: false,
        lock_triggered: 'product_type_format_mismatch',
        confidence: 0,
        reason: `Tipo de limpeza incompatível: fiscal (${itemCleanTypes.join('/')}) ≠ vitrine (${candCleanTypes.join('/')}).`,
      };
    }
  }

  // Conflito cruzado explícito: item de limpeza/higiene com produto alimentar (ou vice-versa)
  const itemIsNonFood =
    itemDeptGroup === 'limpeza' ||
    itemDeptGroup === 'higiene' ||
    itemHygieneTypes.length > 0 ||
    itemCleanTypes.length > 0;
  const candFoodNouns = extractMatches(expandedCandidateName, CORE_FOOD_NOUN_PATTERNS);
  if (itemIsNonFood && candFoodNouns.length > 0 && candHygieneTypes.length === 0 && candCleanTypes.length === 0) {
    return {
      plausible: false,
      lock_triggered: 'product_type_format_mismatch',
      confidence: 0,
      reason: `Conflito grave: item não alimentar (${input.categoriaMacro ?? 'higiene/limpeza'}) vinculado a produto alimentar ("${input.candidate.name}").`,
    };
  }
  const candIsNonFood = candHygieneTypes.length > 0 || candCleanTypes.length > 0;
  const itemFoodNouns = extractMatches(expandedItemDesc, CORE_FOOD_NOUN_PATTERNS);
  const canonicalFoodNouns = extractMatches(canonicalUpper, CORE_FOOD_NOUN_PATTERNS);
  const effectiveItemFoodNouns = itemFoodNouns.length > 0 ? itemFoodNouns : canonicalFoodNouns;
  if (itemDeptGroup === 'alimentos_bebidas' && candIsNonFood && candFoodNouns.length === 0) {
    return {
      plausible: false,
      lock_triggered: 'product_type_format_mismatch',
      confidence: 0,
      reason: `Conflito grave: item alimentar vinculado a produto de higiene/limpeza ("${input.candidate.name}").`,
    };
  }

  // 4. Conflito explícito de substantivo-núcleo alimentar (ex.: rúcula ≠ mandioca, biscoito ≠ ricota)
  if (effectiveItemFoodNouns.length > 0 && candFoodNouns.length > 0) {
    const primaryItemNouns =
      effectiveItemFoodNouns.includes('macarrao') && effectiveItemFoodNouns.includes('ovo')
        ? effectiveItemFoodNouns.filter((n) => n !== 'ovo')
        : effectiveItemFoodNouns;
    const primaryCandNouns =
      candFoodNouns.includes('macarrao') && candFoodNouns.includes('ovo')
        ? candFoodNouns.filter((n) => n !== 'ovo')
        : candFoodNouns;

    const sharesFoodNoun = primaryItemNouns.some((n) => primaryCandNouns.includes(n));
    if (!sharesFoodNoun) {
      return {
        plausible: false,
        lock_triggered: 'product_type_format_mismatch',
        confidence: 0,
        reason: `Substantivo-núcleo alimentar incompatível: fiscal (${primaryItemNouns.join('/')}) ≠ vitrine (${primaryCandNouns.join('/')}).`,
      };
    }
  }

  // 5. Conflito explícito de marca conhecida (somente quando AMBOS resolvem para marcas canônicas distintas)
  const expectedBrand = extractCanonicalBrandFromText(expandedItemDesc);
  const candidateBrand = extractCanonicalBrandFromText(expandedCandidateName, input.candidate.brand);
  if (expectedBrand && candidateBrand && expectedBrand !== candidateBrand) {
    const candidateHaystack = normalizeUpper(`${input.candidate.brand ?? ''} ${expandedCandidateName}`);
    const expectedTokens = normalizePlausibilityTokens(expectedBrand);
    const matchesByTokens =
      expectedTokens.length > 0 && expectedTokens.every((tok) => candidateHaystack.includes(tok));
    if (!matchesByTokens) {
      return {
        plausible: false,
        lock_triggered: 'brand_mismatch',
        confidence: 0,
        reason: `Conflito explícito de marca conhecida: fiscal ("${expectedBrand}") ≠ vitrine ("${candidateBrand}").`,
      };
    }
  }

  // 6. Divergência grave de gramatura/volume (> 2x)
  const candidateMeasure = extractMeasureFromText(
    input.candidate.name,
    input.candidate.netQuantityValue,
    input.candidate.netQuantityUnit,
  );
  if (itemMeasure && candidateMeasure) {
    const minVal = Math.max(1, Math.min(itemMeasure.baseAmount, candidateMeasure.baseAmount));
    const maxVal = Math.max(itemMeasure.baseAmount, candidateMeasure.baseAmount);
    const ratio = maxVal / minVal;
    if (ratio > 2.0001) {
      return {
        plausible: false,
        lock_triggered: 'measure_mismatch',
        confidence: 0,
        reason: `Divergência grave de gramatura/volume (> 2x): cupom (${itemMeasure.baseAmount}) vs vitrine (${candidateMeasure.baseAmount}).`,
      };
    }
  }

  return {
    plausible: true,
    lock_triggered: null,
    confidence: 0.95,
    needs_ai_verification: false,
  };
}

// =============================================================================
// EXTRAÇÃO NORMALIZADA DE TAMANHO E PERFIL DIMENSIONAL CANÔNICO
// =============================================================================

export interface DerivedDimensionalFields {
  price_basis: 'PER_WEIGHT' | 'PER_VOLUME' | 'PER_PACK';
  unidade_efetiva: 'kg' | 'L' | 'un';
}

/**
 * Herda `price_basis` e `unidade_efetiva` diretamente do `dimensional_profile` da taxonomia mestre:
 * - `PER_WEIGHT` -> `kg`
 * - `PER_VOLUME` -> `L`
 * - `PER_PACK` -> `un` (ou `kg` quando explicitamente configurado no perfil)
 */
export function deriveDimensionalFieldsFromTaxonomy(
  dimensionalProfile?: { price_basis?: string; unit?: string } | null,
): DerivedDimensionalFields | null {
  if (!dimensionalProfile || typeof dimensionalProfile !== 'object') {
    return null;
  }
  const basis = String(dimensionalProfile.price_basis ?? '')
    .trim()
    .toUpperCase();
  const unit = String(dimensionalProfile.unit ?? '')
    .trim()
    .toLowerCase();

  if (basis === 'PER_WEIGHT') {
    return { price_basis: 'PER_WEIGHT', unidade_efetiva: 'kg' };
  }
  if (basis === 'PER_VOLUME') {
    return { price_basis: 'PER_VOLUME', unidade_efetiva: 'L' };
  }
  if (basis === 'PER_PACK') {
    return {
      price_basis: 'PER_PACK',
      unidade_efetiva: unit === 'kg' ? 'kg' : 'un',
    };
  }
  return null;
}

function formatNormalizedBrDecimal(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  if (Number.isInteger(rounded)) {
    return String(rounded);
  }
  return String(rounded).replace(/\.?0+$/, '').replace('.', ',');
}

/**
 * Extrai e normaliza o tamanho da embalagem a partir do título comercial ou descrição fiscal
 * em formato padronizado (`150g`, `1L`, `500ml`, `2,2kg`, `12un`).
 */
export function extractNormalizedPackageSize(
  sources: ReadonlyArray<string | null | undefined>,
): string | null {
  for (const raw of sources) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue;
    const cleaned = stripDiacritics(raw)
      .toUpperCase()
      .replace(/\b\d+[.,]?\d*\s*%/g, ' ');

    // 1. Massa / Volume explícito (ex.: 150G, 1L, 500ML, 2,2KG, 1,5 LT, 350 ML)
    const measureRegex =
      /(?:^|[\s(/\-])(\d+(?:[.,]\d{1,3})?)\s*(KG|QUILOS?|KILOS?|GR|GRAMAS?|G|ML|MILILITROS?|LT|LTS|LITROS?|L)(?=$|[\s)/\-.,;])/g;
    let bestMeasure: { value: number; unit: string } | null = null;
    let m: RegExpExecArray | null;
    while ((m = measureRegex.exec(cleaned)) !== null) {
      const rawNum = m[1];
      const rawUnit = m[2];
      if (!rawNum || !rawUnit) continue;
      const numeric = Number(rawNum.replace(',', '.'));
      if (!Number.isFinite(numeric) || numeric <= 0 || numeric > 50000) continue;
      if (rawUnit === 'KG' || rawUnit.startsWith('QUILO') || rawUnit.startsWith('KILO')) {
        if (numeric < 1) {
          bestMeasure = { value: Math.round(numeric * 1000), unit: 'g' };
        } else {
          bestMeasure = { value: numeric, unit: 'kg' };
        }
      } else if (rawUnit === 'G' || rawUnit === 'GR' || rawUnit.startsWith('GRAMA')) {
        if (numeric >= 1000 && numeric % 100 === 0) {
          bestMeasure = { value: numeric / 1000, unit: 'kg' };
        } else {
          bestMeasure = { value: numeric, unit: 'g' };
        }
      } else if (rawUnit === 'ML' || rawUnit.startsWith('MILILITRO')) {
        if (numeric >= 1000 && numeric % 100 === 0) {
          bestMeasure = { value: numeric / 1000, unit: 'L' };
        } else {
          bestMeasure = { value: numeric, unit: 'ml' };
        }
      } else if (rawUnit === 'L' || rawUnit === 'LT' || rawUnit === 'LTS' || rawUnit.startsWith('LITRO')) {
        if (numeric < 1) {
          bestMeasure = { value: Math.round(numeric * 1000), unit: 'ml' };
        } else {
          bestMeasure = { value: numeric, unit: 'L' };
        }
      }
      if (bestMeasure) break;
    }

    if (bestMeasure) {
      return `${formatNormalizedBrDecimal(bestMeasure.value)}${bestMeasure.unit}`;
    }

    // 2. Contagem de unidades em embalagem (ex.: C/12, COM 12, 12 UN, 12UN, PACK 6)
    const unitCount = extractUnitCountFromText(cleaned);
    if (unitCount !== null && unitCount > 0 && unitCount <= 500) {
      return `${unitCount}un`;
    }
  }

  return null;
}

// =============================================================================
// TRAVA ANTI-RUÍDO SEMÂNTICA PARA OPEN FOOD FACTS (PRIORIDADE 3)
// =============================================================================

const OFF_NOISE_STOPWORDS = new Set<string>([
  'DE',
  'DA',
  'DO',
  'DAS',
  'DOS',
  'COM',
  'SEM',
  'PARA',
  'POR',
  'NO',
  'NA',
  'EM',
  'OU',
  'AO',
  'AOS',
  'TIPO',
  'PCT',
  'PACOTE',
  'EMB',
  'EMBALAGEM',
  'CAIXA',
  'CX',
  'LATA',
  'LT',
  'GARRAFA',
  'GF',
  'PET',
  'VIDRO',
  'VD',
  'POTE',
  'PT',
  'SACHE',
  'SCH',
  'UN',
  'UNID',
  'UNIDADE',
  'UNIDADES',
  'KG',
  'GR',
  'ML',
  'TRAD',
  'TRADICIONAL',
  'ORIGINAL',
  'CLASSICO',
  'CLASSICA',
  'ESPECIAL',
  'PREMIUM',
  'EXTRA',
  'NOVO',
  'NOVA',
  'PRODUTO',
  'ALIMENTO',
]);

function extractSignificantSemanticTokens(text: string): string[] {
  return normalizeUpper(text)
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:KG|GR|G|ML|LT|L|UN)\b/g, ' ')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !/^\d+$/.test(tok) && !OFF_NOISE_STOPWORDS.has(tok));
}

function areSemanticTokensCompatible(fiscalTok: string, offTok: string): boolean {
  if (fiscalTok === offTok) return true;
  // Prefixo/radical fiscal abreviado (ex.: INTEG <-> INTEGRAL, DESN <-> DESNATADO, RICOT <-> RICOTA)
  if (fiscalTok.length >= 4 && offTok.startsWith(fiscalTok)) return true;
  if (offTok.length >= 4 && fiscalTok.startsWith(offTok)) return true;
  // Truncamento de caracteres iniciais de impressora térmica (ex.: GARINA contido no fim de MARGARINA)
  if (fiscalTok.length >= 4 && offTok.length >= fiscalTok.length + 1 && offTok.endsWith(fiscalTok)) {
    return true;
  }
  return false;
}

export interface OpenFoodFactsCompatibilityInput {
  fiscalDescription: string;
  offProductName?: string | null;
  offBrand?: string | null;
  offQuantity?: string | null;
  categoriaMacro?: string | null;
  subcategoria?: string | null;
  canonicalName?: string | null;
}

export interface OpenFoodFactsCompatibilityResult {
  compatible: boolean;
  reason?: string;
  token_overlap_ratio: number;
  matched_tokens: string[];
}

/**
 * Trava anti-ruído conceitual para resultados colaborativos do Open Food Facts:
 * só aceita o retorno quando há coerência de família/sabor/medida e compatibilidade
 * mínima de tokens significativos entre o `product_name` retornado e a descrição fiscal.
 */
export function isOpenFoodFactsCandidateCompatibleWithReceipt(
  input: OpenFoodFactsCompatibilityInput,
): OpenFoodFactsCompatibilityResult {
  const offName = (input.offProductName ?? '').trim();
  if (offName.length < 3) {
    return {
      compatible: false,
      reason: 'Open Food Facts retornou nome vazio ou curto demais.',
      token_overlap_ratio: 0,
      matched_tokens: [],
    };
  }

  const expandedFiscal = expandFiscalReceiptText(input.fiscalDescription);
  const offCombined = [offName, input.offBrand ?? '', input.offQuantity ?? '']
    .filter((s) => s.trim().length > 0)
    .join(' ');
  const expandedOff = expandFiscalReceiptText(offCombined);

  // 1. Coerência estrutural (famílias mutuamente exclusivas, bebidas alcoólicas, etc.)
  const coherence = isGlobalCatalogEntryCoherentWithReceiptItem({
    receiptDescription: expandedFiscal,
    catalogDescription: expandedOff,
  });
  if (!coherence.coherent) {
    return {
      compatible: false,
      reason: coherence.reason ?? 'Incoerência estrutural entre cupom fiscal e Open Food Facts.',
      token_overlap_ratio: 0,
      matched_tokens: [],
    };
  }

  // 2. Núcleo alimentar / higiene / limpeza mutuamente exclusivos
  const fiscalFoodNouns = extractMatches(expandedFiscal, CORE_FOOD_NOUN_PATTERNS);
  const offFoodNouns = extractMatches(expandedOff, CORE_FOOD_NOUN_PATTERNS);
  if (
    fiscalFoodNouns.length > 0 &&
    offFoodNouns.length > 0 &&
    !fiscalFoodNouns.some((n) => offFoodNouns.includes(n))
  ) {
    return {
      compatible: false,
      reason: `Núcleo alimentar divergente no Open Food Facts: nota (${fiscalFoodNouns.join('/')}) vs OFF (${offFoodNouns.join('/')}).`,
      token_overlap_ratio: 0,
      matched_tokens: [],
    };
  }

  const fiscalHygiene = extractMatches(expandedFiscal, HYGIENE_TYPE_PATTERNS);
  const offHygiene = extractMatches(expandedOff, HYGIENE_TYPE_PATTERNS);
  if (
    fiscalHygiene.length > 0 &&
    offHygiene.length > 0 &&
    !fiscalHygiene.some((h) => offHygiene.includes(h))
  ) {
    return {
      compatible: false,
      reason: `Tipo de higiene divergente no Open Food Facts: nota (${fiscalHygiene.join('/')}) vs OFF (${offHygiene.join('/')}).`,
      token_overlap_ratio: 0,
      matched_tokens: [],
    };
  }

  // 3. Sabor / variante / restrição dietética incompatível (ex.: morango vs baunilha, zero vs normal)
  const fiscalFlavors = extractMatches(expandedFiscal, FLAVOR_MODIFIER_PATTERNS);
  const offFlavors = extractMatches(expandedOff, FLAVOR_MODIFIER_PATTERNS);
  if (
    fiscalFlavors.length > 0 &&
    offFlavors.length > 0 &&
    !fiscalFlavors.some((f) => offFlavors.includes(f))
  ) {
    return {
      compatible: false,
      reason: `Sabor/variante divergente no Open Food Facts: nota (${fiscalFlavors.join('/')}) vs OFF (${offFlavors.join('/')}).`,
      token_overlap_ratio: 0,
      matched_tokens: [],
    };
  }

  const fiscalDietary = extractDietaryRestrictions(expandedFiscal);
  const offDietary = extractDietaryRestrictions(expandedOff);
  if (fiscalDietary.zeroOrDiet !== offDietary.zeroOrDiet) {
    return {
      compatible: false,
      reason: 'Divergência dietética zero/diet/light entre cupom fiscal e Open Food Facts.',
      token_overlap_ratio: 0,
      matched_tokens: [],
    };
  }
  if (fiscalDietary.semLactose !== offDietary.semLactose) {
    return {
      compatible: false,
      reason: 'Divergência de lactose entre cupom fiscal e Open Food Facts.',
      token_overlap_ratio: 0,
      matched_tokens: [],
    };
  }
  if (
    fiscalDietary.milkFatType &&
    offDietary.milkFatType &&
    fiscalDietary.milkFatType !== offDietary.milkFatType
  ) {
    return {
      compatible: false,
      reason: `Tipo de leite divergente no Open Food Facts (${fiscalDietary.milkFatType} vs ${offDietary.milkFatType}).`,
      token_overlap_ratio: 0,
      matched_tokens: [],
    };
  }

  // 4. Medida/gramatura e contagem divergentes
  const fiscalMeasure = extractMeasureFromText(expandedFiscal);
  const offMeasure = extractMeasureFromText(`${offName} ${input.offQuantity ?? ''}`);
  if (fiscalMeasure && offMeasure) {
    if (fiscalMeasure.dimension !== offMeasure.dimension) {
      return {
        compatible: false,
        reason: `Dimensão divergente no Open Food Facts (${fiscalMeasure.dimension} vs ${offMeasure.dimension}).`,
        token_overlap_ratio: 0,
        matched_tokens: [],
      };
    }
    const minVal = Math.max(1, Math.min(fiscalMeasure.baseAmount, offMeasure.baseAmount));
    const diffRatio = Math.abs(fiscalMeasure.baseAmount - offMeasure.baseAmount) / minVal;
    if (diffRatio > 0.1501) {
      return {
        compatible: false,
        reason: `Gramatura/volume divergente no Open Food Facts (${fiscalMeasure.baseAmount} vs ${offMeasure.baseAmount}).`,
        token_overlap_ratio: 0,
        matched_tokens: [],
      };
    }
  }

  const fiscalUnits = extractUnitCountFromText(expandedFiscal);
  const offUnits = extractUnitCountFromText(`${offName} ${input.offQuantity ?? ''}`);
  if (fiscalUnits !== null && offUnits !== null && fiscalUnits !== offUnits) {
    return {
      compatible: false,
      reason: `Contagem de embalagem divergente no Open Food Facts (${fiscalUnits}un vs ${offUnits}un).`,
      token_overlap_ratio: 0,
      matched_tokens: [],
    };
  }

  // 5. Compatibilidade mínima de tokens significativos entre cupom fiscal e product_name do OFF
  const fiscalTokens = extractSignificantSemanticTokens(expandedFiscal);
  const offTokens = extractSignificantSemanticTokens(expandedOff);
  if (fiscalTokens.length === 0 || offTokens.length === 0) {
    return {
      compatible: false,
      reason: 'Tokens significativos insuficientes para validar o retorno do Open Food Facts.',
      token_overlap_ratio: 0,
      matched_tokens: [],
    };
  }

  const matchedTokens = fiscalTokens.filter((ft) =>
    offTokens.some((ot) => areSemanticTokensCompatible(ft, ot)),
  );
  const overlapRatio = Number((matchedTokens.length / fiscalTokens.length).toFixed(2));

  // Se a descrição fiscal tem 2+ tokens significativos, exige ao menos 1 token coincidente E >= 0.25 de sobreposição
  // (ou >= 2 tokens coincidentes quando há muitos tokens)
  const minTokensRequired = fiscalTokens.length >= 4 ? 2 : 1;
  if (matchedTokens.length < minTokensRequired || overlapRatio < 0.25) {
    // Última chance conceitual: verifica se o nome canônico da taxonomia + pelo menos 1 token fiscal batem
    const canonicalTokens = input.canonicalName
      ? extractSignificantSemanticTokens(input.canonicalName)
      : [];
    const canonicalMatched =
      canonicalTokens.length > 0 &&
      canonicalTokens.some((ct) => offTokens.some((ot) => areSemanticTokensCompatible(ct, ot)));
    if (!(canonicalMatched && matchedTokens.length >= 1)) {
      return {
        compatible: false,
        reason: `Compatibilidade semântica insuficiente com Open Food Facts (${matchedTokens.length}/${fiscalTokens.length} tokens, ratio=${overlapRatio}).`,
        token_overlap_ratio: overlapRatio,
        matched_tokens: matchedTokens,
      };
    }
  }

  return {
    compatible: true,
    token_overlap_ratio: overlapRatio,
    matched_tokens: matchedTokens,
  };
}


