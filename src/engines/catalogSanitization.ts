/**
 * Motor conceitual e centralizado de saneamento, normalização de nomes/marcas,
 * elegibilidade de EAN e avaliação de saúde de SKUs do Catálogo Master (`global_products_catalog`).
 *
 * Regras 100% estruturais e conceituais — sem nomes de produtos, marcas ou GTINs hardcoded.
 */

import {
  isScaleBarcode,
  resolveConceptualPriceBasis,
  validateGs1Gtin,
} from './ingestion.ts';

export const EAN_LOOKUP_NOT_FOUND_COOLDOWN_DAYS = 30;
import {
  evaluateSupermarketScopeGate,
  isLowConfidenceFallbackSource,
  isMultiProductBundle,
  validateSkuTaxonomyCoherence,
} from './catalogQualityGates.ts';

export const EAN_LOOKUP_NOT_FOUND_COOLDOWN_MS =
  EAN_LOOKUP_NOT_FOUND_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

export type CatalogHealthStatus = 'ready' | 'pending' | 'out_of_scope';
export type EanLookupStatus = 'found' | 'not_found' | 'not_applicable' | 'pending';

export interface TaxonomyNodeHealthRef {
  product_type_key: string;
  categoria_macro?: string | null;
  subcategoria?: string | null;
  produto_generico?: string | null;
  onde_guardamos_efetivo?: string | null;
  dimensional_profile?: {
    unit?: string | null;
    price_basis?: string | null;
  } | null;
}

export interface CatalogSkuHealthEvaluation {
  catalog_status: CatalogHealthStatus;
  excluded_from_supermarket: boolean;
  is_bundle: boolean;
  has_valid_active_taxonomy: boolean;
  has_readable_clean_display_name: boolean;
  has_coherent_dimensional_profile: boolean;
  is_weighable_or_bulk: boolean;
  ean_lookup_in_cooldown: boolean;
  eligible_for_ean_lookup: boolean;
  resolved_unit: 'UN' | 'KG';
  resolved_price_basis: string;
  reasons: string[];
}

function stripDiacritics(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function readStr(doc: Record<string, unknown>, keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const val = doc[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

/**
 * Placeholders genéricos de ausência de marca (comparação sem acento e case-insensitive).
 */
const BRAND_PLACEHOLDER_EXACT = new Set<string>([
  '-',
  '--',
  '---',
  'n/a',
  'na',
  'n/d',
  'nd',
  'null',
  'none',
  'undefined',
  'sem marca',
  'sem-marca',
  's/ marca',
  's/marca',
  'nao identificada',
  'nao identificado',
  'nao informada',
  'nao informado',
  'desconhecida',
  'desconhecido',
  'indefinida',
  'indefinido',
  'generico',
  'generica',
  'genericos',
  'genericas',
]);

/**
 * Regras conceituais anti-contaminação de marca por nome da rede varejista.
 * Impede que nomes de supermercados gravados no campo `brand`/`vendor` da vitrine
 * (`Hortifruti`, `St. Marche`, `Mambo`, `Pão de Açúcar`, `Oba`) contaminem `brand`
 * de produtos de terceiros ou genéricos quando o título não indicar marca própria.
 * (Nota: marcas próprias legítimas como `"Natural da Terra"` não entram nesta lista
 * restritiva e são preservadas.)
 */
const RETAILER_NETWORK_BRAND_SPECS: ReadonlyArray<{
  brandPattern: RegExp;
  privateLabelTitlePattern: RegExp;
}> = [
  {
    brandPattern: /^(?:hortifruti|hortifruti\s+natural\s+da\s+terra|hnt)$/,
    privateLabelTitlePattern: /\b(?:hortifruti|natural\s+da\s+terra)\b/,
  },
  {
    brandPattern: /^(?:st\s*marche|marche|emporio\s+st\s*marche|supermercado\s+st\s*marche)$/,
    privateLabelTitlePattern: /\b(?:st\s*marche|marche)\b/,
  },
  {
    brandPattern: /^(?:mambo|supermercado\s+mambo)$/,
    privateLabelTitlePattern: /\bmambo\b/,
  },
  {
    brandPattern: /^(?:pao\s+de\s+acucar|gpa|grupo\s+pao\s+de\s+acucar)$/,
    privateLabelTitlePattern: /\b(?:pao\s+de\s+acucar|qualita|taeq)\b/,
  },
  {
    brandPattern: /^(?:oba|oba\s+hortifruti)$/,
    privateLabelTitlePattern: /\b(?:oba\s+hortifruti|oba\s+bem\s+querer|oba)\b/,
  },
];

function foldForRetailerBrandCheck(value: string): string {
  return stripDiacritics(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Retorna `true` quando `rawBrand` corresponde ao nome de uma rede varejista
 * (`Hortifruti`, `St. Marche`, `Mambo`, `Pão de Açúcar`, `Oba`) e o título do produto
 * não indica marca própria daquela rede.
 */
export function isRetailerNetworkBrandContaminatedForTitle(
  rawBrand: unknown,
  productTitle?: string | null,
): boolean {
  if (typeof rawBrand !== 'string' || !rawBrand.trim()) return false;
  const brandFolded = foldForRetailerBrandCheck(rawBrand);
  if (!brandFolded) return false;

  const matchedSpec = RETAILER_NETWORK_BRAND_SPECS.find((spec) =>
    spec.brandPattern.test(brandFolded),
  );
  if (!matchedSpec) return false;

  const titleFolded =
    typeof productTitle === 'string' && productTitle.trim().length > 0
      ? foldForRetailerBrandCheck(productTitle)
      : '';
  if (!titleFolded) {
    return true;
  }
  return !matchedSpec.privateLabelTitlePattern.test(titleFolded);
}

/**
 * Normaliza o campo de marca antes de gravar no Firestore ou exibir no console:
 * - Converte para `null` strings vazias, hífens/travessões (`-`, `—`),
 *   placeholders genéricos (`não identificada`, `sem marca`, `desconhecida`,
 *   `indefinida`, `n/a`, `genérico`) e prefixos `genérico ...` / `generico ...`.
 * - Remove sufixos societários genéricos (`LTDA`, `S/A`, `EIRELI`, `Ind. e Com.`, etc.).
 * - Quando `options.productTitle` é fornecido, impede que nomes de redes varejistas
 *   (`Hortifruti`, `St. Marche`, `Mambo`, `Pão de Açúcar`, `Oba`) contaminem `brand`
 *   de produtos cujo título não indica marca própria daquela rede.
 */
export function normalizeBrand(
  rawBrand: unknown,
  options?: { productTitle?: string | null },
): string | null {
  if (typeof rawBrand !== 'string') return null;
  const trimmed = rawBrand.replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;

  // Quando fontes abertas retornam lista separada por vírgula, usa o primeiro segmento
  const firstSegment = trimmed.split(',')[0]?.trim() ?? trimmed;
  if (!firstSegment) return null;

  // Verifica placeholder antes da limpeza societária
  const foldedRaw = stripDiacritics(firstSegment)
    .toLowerCase()
    .replace(/[—–]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

  if (!foldedRaw || /^[-_./?:;—–\s]+$/.test(foldedRaw)) {
    return null;
  }
  if (BRAND_PLACEHOLDER_EXACT.has(foldedRaw)) {
    return null;
  }
  if (/^generic[oa]s?(?:\s|$)/.test(foldedRaw)) {
    return null;
  }
  if (/^(?:nao\s+identificad[oa]|nao\s+informad[oa]|sem\s+marca|marca\s+nao\s+informada|marca\s+desconhecida)(?:\s|$)/.test(foldedRaw)) {
    return null;
  }

  // Remove sufixos societários genéricos mantendo o nome comercial limpo
  const cleaned = firstSegment
    .replace(
      /\b(?:IND(?:USTRIA)?\.?\s*(?:E\s*COM(?:ERCIO)?\.?)?|COMERCIO\s+DE\s+ALIMENTOS|DISTRIBUIDORA|IMPORTADORA|EXPORTADORA|LTDA\.?|S\s*\/?\s*A\.?|S\.A\.?|EIRELI|ME|EPP)(?=\s|$|[.,;:/-])/gi,
      ' ',
    )
    .replace(/(?:^|\s)[.,;:\-–—/]+(?=\s|$)/g, ' ')
    .replace(/[.,;:\-–—/\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const candidate = cleaned.length >= 2 ? cleaned : firstSegment;
  const foldedCandidate = stripDiacritics(candidate)
    .toLowerCase()
    .replace(/[—–]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

  if (
    !foldedCandidate ||
    foldedCandidate.length < 2 ||
    /^[-_./?:;—–\s]+$/.test(foldedCandidate) ||
    /^\d+$/.test(foldedCandidate) ||
    BRAND_PLACEHOLDER_EXACT.has(foldedCandidate) ||
    /^generic[oa]s?(?:\s|$)/.test(foldedCandidate) ||
    /^(?:nao\s+identificad[oa]|nao\s+informad[oa]|sem\s+marca|marca\s+nao\s+informada|marca\s+desconhecida)(?:\s|$)/.test(foldedCandidate)
  ) {
    return null;
  }

  if (
    options !== undefined &&
    'productTitle' in options &&
    isRetailerNetworkBrandContaminatedForTitle(candidate, options.productTitle)
  ) {
    return null;
  }

  return candidate;
}

/**
 * Normaliza `brand` para gravação/enriquecimento em `global_products_catalog`,
 * sempre aplicando a trava anti-contaminação por nome de rede contra `productTitle`.
 */
export function sanitizeCatalogBrandForProduct(
  rawBrand: unknown,
  productTitle?: string | null,
): string | null {
  return normalizeBrand(rawBrand, { productTitle: productTitle ?? null });
}

const TRAILING_PAREN_UNIT_RE =
  /\s*\(\s*(?:kg|kilo|quilo|g|gr|grs|mg|l|lt|litro|litros|ml|un|und|unid\.?|unidade|unidades|pct|cx)\s*\)\s*$/i;

const EXPLICIT_NUMERIC_MEASURE_RE =
  /\b\d+(?:[.,]\d+)?\s*(?:kg|g|gr|grs|mg|l|lt|ml|un|und|unid\.?|pct|cx|unidades?|folhas?|rolos?|capsulas?|doses?|saches?|tabletes?)\b|\bc\s*\/\s*\d+\b|\b\d+\s*x\s*\d+(?:[.,]\d+)?\s*(?:g|gr|ml|l|kg|un)?\b/i;

/**
 * Detecta se um nome comercial carrega sufixo indevido/redundante de unidade entre parênteses
 * no final (ex.: `(kg)`, `(L)`, `(un)`, `(g)`, `(ml)`).
 */
export function hasImproperUnitSuffix(name: string): boolean {
  if (typeof name !== 'string' || !name.trim()) return false;
  return TRAILING_PAREN_UNIT_RE.test(name.trim());
}

/**
 * Remove sufixos redundantes de unidade entre parênteses no final de nomes comerciais
 * (ex.: `(kg)`, `(g)`, `(L)`, `(ml)`, `(un)`), preservando medidas reais no corpo do nome
 * (ex.: `200g`, `1L`, `500ml`, `c/ 12`) e deixando a unidade de comparação exclusivamente
 * nos campos estruturados (`unidade_efetiva`, `price_basis`, `tamanho`).
 */
export function stripImproperUnitSuffix(name: string): string {
  if (typeof name !== 'string') return '';
  let text = name.replace(/\s+/g, ' ').trim();
  while (TRAILING_PAREN_UNIT_RE.test(text)) {
    text = text.replace(TRAILING_PAREN_UNIT_RE, '').trim();
  }
  return text.replace(/[\s\-–—:,;]+$/g, '').trim();
}

export function hasExplicitNumericMeasure(name: string): boolean {
  if (typeof name !== 'string' || !name.trim()) return false;
  return EXPLICIT_NUMERIC_MEASURE_RE.test(name);
}

/**
 * Verifica se o texto é puramente numérico / GTIN / código de barras.
 */
export function isNumericOrBarcodeText(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/^\d{4,}$/.test(trimmed.replace(/[\s\-./]/g, ''))) return true;
  return !/[a-zA-ZÀ-ÿ]{2,}/.test(trimmed);
}

/**
 * Heurística puramente estrutural para detectar se uma string ainda é uma descrição bruta
 * ou abreviada de cupom fiscal NFC-e/SAT (ex.: TUDO EM MAIÚSCULAS, códigos numéricos
 * misturados, abreviações truncadas sem acento) em vez de um nome comercial legível em português.
 */
export function looksLikeRawFiscalReceiptDescription(value: string): boolean {
  const text = value.trim();
  if (!text) return true;
  if (isNumericOrBarcodeText(text)) return true;
  if (text.includes('>')) return true;

  // Código interno colado no início (ex.: "0012345 PRODUTO")
  if (/^\d{4,}\s+/.test(text)) return true;

  // Maioria absoluta em CAIXA ALTA (padrão clássico de impressora térmica / NFC-e)
  const letters = text.match(/[A-Za-zÀ-ÿ]/g) ?? [];
  if (letters.length >= 4) {
    const upperLetters = text.match(/[A-ZÀ-Ý]/g) ?? [];
    const lowerLetters = text.match(/[a-zà-ÿ]/g) ?? [];
    if (lowerLetters.length === 0 && upperLetters.length >= 4) {
      return true;
    }
    if (upperLetters.length / letters.length >= 0.85 && letters.length >= 6) {
      return true;
    }
  }

  // Palavras totalmente coladas sem espaço com dígitos no meio (ex.: "PRODUTO300GITEM")
  if (/[A-Za-z]{4,}\d+(?:G|ML|KG|L)[A-Za-z]{2,}/i.test(text)) {
    return true;
  }

  return false;
}

/**
 * Verifica se o registro do catálogo possui um `clean_display_name` legível em português
 * (sem códigos, sem breadcrumbs, sem sufixo `(kg)`/`(L)`/`(un)` indevido e sem abreviação bruta ALL-CAPS).
 */
export function hasReadableCleanDisplayName(doc: Record<string, unknown>): boolean {
  const clean = readStr(doc, ['clean_display_name']);
  if (!clean) return false;
  if (clean.length < 2) return false;
  if (isNumericOrBarcodeText(clean)) return false;
  if (clean.includes('>')) return false;
  if (hasImproperUnitSuffix(clean)) return false;
  if (looksLikeRawFiscalReceiptDescription(clean)) return false;
  return true;
}

/**
 * Determina se um SKU do catálogo precisa de geração/revisão de `clean_display_name`
 * (por ausência do campo, por texto bruto/abreviado de cupom fiscal ou por sufixo `(kg)` indevido).
 */
export function needsCleanDisplayNameGeneration(doc: Record<string, unknown>): boolean {
  const clean = readStr(doc, ['clean_display_name']);
  if (!clean) return true;
  if (hasImproperUnitSuffix(clean)) return true;
  if (looksLikeRawFiscalReceiptDescription(clean)) return true;
  return false;
}

/**
 * Extrai GTIN GS1 válido (8/12/13/14 dígitos com dígito verificador) do documento de catálogo.
 */
export function extractValidGtinFromCatalogDoc(doc: Record<string, unknown>): string | null {
  for (const candidate of [doc.gtin, doc.ean, doc.barcode, doc.id]) {
    const check = validateGs1Gtin(candidate);
    if (check.gtin_valido) return check.gtin_valido;
  }
  return null;
}

/**
 * Detecta sinal estrutural de embalagem fechada (peso/volume numérico explícito ou tipo de embalagem).
 */
export function hasClosedPackageMeasurementSignal(doc: Record<string, unknown>): boolean {
  const combined = [
    readStr(doc, ['clean_display_name', 'commercial_name', 'descricao_original', 'descricao', 'nome']),
    readStr(doc, ['tamanho', 'peso_volume', 'embalagem']),
  ]
    .filter(Boolean)
    .join(' ');
  if (!combined) return false;
  const upper = stripDiacritics(combined).toUpperCase();
  if (
    /(?:^|[^0-9])\d+(?:[.,]\d{1,3})?\s*(?:ML|GR|G|KG|LT)(?=$|[^A-Z0-9]|[A-Z]{2,})/.test(upper) ||
    /(?:^|[^0-9])\d+(?:[.,]\d{1,3})?\s*L(?=$|[^A-Z0-9])/.test(upper)
  ) {
    return true;
  }
  if (/\bC\s*\/\s*\d{1,3}\b/.test(upper)) return true;
  if (
    /\b(?:CONGELAD|EMBALAD|PCT|PACOTE|BANDEJA|LATA|VIDRO|POTE|CX|CAIXA|TP|TETRA\s*PAK|GARRAFA|FRASCO|SACHE|TUBO)\b/.test(
      upper,
    )
  ) {
    return true;
  }
  return false;
}

const PACKAGED_COMMERCIAL_UNITS = new Set<string>([
  'UN',
  'UND',
  'UNID',
  'UNIDADE',
  'UNIDADES',
  'PC',
  'PCA',
  'PCT',
  'PACOTE',
  'CX',
  'CAIXA',
  'FD',
  'FARDO',
  'BD',
  'BANDEJA',
  'PT',
  'POTE',
  'FR',
  'FRASCO',
  'GF',
  'GARRAFA',
  'LATA',
  'RL',
  'ROLO',
  'SC',
  'SACO',
  'TB',
  'TUBO',
  'TP',
  'DP',
  'DISPLAY',
  'KT',
  'KIT',
  'ML',
  'L',
  'LT',
  'LTS',
  'LITRO',
  'LITROS',
]);

function collectDocTextsForDimensionalCheck(doc: Record<string, unknown>): string[] {
  return [
    readStr(doc, ['clean_display_name']),
    readStr(doc, ['commercial_name']),
    readStr(doc, ['descricao_original']),
    readStr(doc, ['descricao']),
    readStr(doc, ['descricao_normalizada']),
    readStr(doc, ['nome']),
    readStr(doc, ['tamanho']),
    readStr(doc, ['peso_volume']),
    readStr(doc, ['embalagem']),
  ].filter(Boolean);
}

/**
 * Regra conceitual unificada para identificar itens pesáveis / a granel (`PER_WEIGHT`, `kg`, `granel`,
 * código de balança prefixo `2`) consultando TANTO os campos do SKU QUANTO o nó correspondente
 * em `product_taxonomy`.
 *
 * Regra conceitual geral:
 * - Código de balança iniciado em `2` (`is_weighable_barcode` ou 13 dígitos prefixo `2`) -> pesável (`true`).
 * - Qualquer GTIN/EAN GS1 válido de 8, 12, 13 ou 14 dígitos NÃO iniciado em `2` -> NUNCA é pesável (`false`),
 *   mesmo que o texto mencione gramatura fixa (`100g`, `150g`, `170g`, `200g`) ou que o nó da taxonomia
 *   tenha `dimensional_profile.price_basis: "PER_WEIGHT"`.
 * - Unidade comercial explícita `UN` (embalagem fechada) -> NUNCA é pesável (`false`), salvo se o
 *   documento tiver `manual_override: true` explicitamente fixando `PER_WEIGHT`.
 * - Unidade comercial `KG` sem GTIN GS1 válido (ou fallback de taxonomia `PER_WEIGHT` sem sinal de
 *   embalagem fechada / sem unidade `UN` / sem GTIN) -> pesável (`true`).
 */
export function isSkuWeighableOrBulk(
  doc: Record<string, unknown>,
  taxonomyNode?: TaxonomyNodeHealthRef | null,
): boolean {
  // 1. Etiqueta de balança de supermercado (prefixo 2) -> sempre pesável
  if (doc.is_weighable_barcode === true) {
    return true;
  }
  for (const codeField of [doc.gtin, doc.ean, doc.barcode, doc.id]) {
    if (isScaleBarcode(codeField)) {
      return true;
    }
  }

  const docPriceBasis = readStr(doc, ['price_basis']).toUpperCase();
  const isManualOverride = doc.manual_override === true || doc.manual_commercial_override === true;

  // Se o operador travou manualmente `PER_WEIGHT` em um SKU, respeita a trava manual
  if (isManualOverride && docPriceBasis === 'PER_WEIGHT') {
    return true;
  }

  // 2. GTIN GS1 válido não-balança (8, 12, 13 ou 14 dígitos) -> embalagem comercial fechada, nunca granel
  const validGtin = extractValidGtinFromCatalogDoc(doc);
  if (validGtin !== null) {
    return false;
  }

  // 3. Unidade comercial explícita do cupom fiscal (`UN` vs `KG`)
  const commercialUnit = readStr(doc, ['unidade_comercial', 'unidade_fiscal']).toUpperCase().replace(/\.$/, '');
  const docUnit = readStr(doc, ['measurement_unit', 'unidade_efetiva', 'unidade', 'unit']).toUpperCase().replace(/\.$/, '');
  const effectiveUnitToken = commercialUnit || docUnit;

  if (PACKAGED_COMMERCIAL_UNITS.has(effectiveUnitToken)) {
    return false;
  }

  const desc = [
    readStr(doc, ['clean_display_name', 'descricao', 'descricao_normalizada', 'descricao_original', 'nome']),
    readStr(doc, ['subcategory', 'subcategoria']),
  ]
    .filter(Boolean)
    .join(' ');
  const folded = stripDiacritics(desc).toLowerCase();

  if (/\b(?:a granel|granel|pesavel|padaria a granel|kg balanca)\b/.test(folded)) {
    return true;
  }

  if (effectiveUnitToken === 'KG' || effectiveUnitToken === 'KILO' || effectiveUnitToken === 'QUILO') {
    return true;
  }

  const closedPack = hasClosedPackageMeasurementSignal(doc);
  if (docPriceBasis === 'PER_WEIGHT' && !closedPack) {
    return true;
  }

  const taxPriceBasis = (taxonomyNode?.dimensional_profile?.price_basis ?? '').trim().toUpperCase();
  const taxUnit = (taxonomyNode?.dimensional_profile?.unit ?? '').trim().toUpperCase();

  if ((taxPriceBasis === 'PER_WEIGHT' || taxUnit === 'KG') && !closedPack) {
    return true;
  }

  const macro = stripDiacritics(
    readStr(doc, ['category_macro', 'categoria_macro']) || (taxonomyNode?.categoria_macro ?? ''),
  ).toLowerCase();
  if ((macro === 'hortifruti' || macro === 'carnes e peixes') && !closedPack) {
    return true;
  }

  return false;
}

export interface MisclassifiedPerWeightDetection {
  misclassified: boolean;
  corrected_price_basis: 'PER_PACK' | 'PER_VOLUME';
  corrected_unit: 'UN';
  has_valid_gs1_gtin: boolean;
  unlock_enrichment: boolean;
  reason: string | null;
}

/**
 * Detecta automaticamente documentos em `global_products_catalog` (SEM `manual_override: true`)
 * que possuem GTIN GS1 válido (não iniciado em 2) e/ou unidade comercial `UN`, mas ficaram
 * incorretamente marcados como `PER_WEIGHT` (ou bloqueados com `ean_lookup_status: "not_applicable"`),
 * indicando a conversão correta para `PER_PACK` (ou `PER_VOLUME` para `ml`/`L`) e `unidade_efetiva: "UN"`
 * para desbloquear o enriquecimento automático de foto/detalhes nas 4 redes pelo GTIN.
 */
export function detectMisclassifiedPerWeightSku(
  doc: Record<string, unknown>,
  taxonomyNode?: TaxonomyNodeHealthRef | null,
): MisclassifiedPerWeightDetection {
  const defaultResult: MisclassifiedPerWeightDetection = {
    misclassified: false,
    corrected_price_basis: 'PER_PACK',
    corrected_unit: 'UN',
    has_valid_gs1_gtin: false,
    unlock_enrichment: false,
    reason: null,
  };

  if (doc.manual_override === true || doc.manual_commercial_override === true) {
    return defaultResult;
  }
  if (doc.is_weighable_barcode === true) {
    return defaultResult;
  }
  for (const codeField of [doc.gtin, doc.ean, doc.barcode, doc.id]) {
    if (isScaleBarcode(codeField)) {
      return defaultResult;
    }
  }

  const validGtin = extractValidGtinFromCatalogDoc(doc);
  const commercialUnit = readStr(doc, ['unidade_comercial', 'unidade_fiscal'])
    .toUpperCase()
    .replace(/\.$/, '');
  const docUnit = readStr(doc, ['measurement_unit', 'unidade_efetiva', 'unidade', 'unit'])
    .toUpperCase()
    .replace(/\.$/, '');
  const hasPackagedUnit =
    PACKAGED_COMMERCIAL_UNITS.has(commercialUnit) || PACKAGED_COMMERCIAL_UNITS.has(docUnit);
  const closedPack = hasClosedPackageMeasurementSignal(doc);

  const currentBasis = readStr(doc, ['price_basis']).toUpperCase();
  const currentLookupStatus = readStr(doc, ['ean_lookup_status']).toLowerCase();

  const wrongPerWeightByGtin =
    validGtin !== null &&
    (currentBasis === 'PER_WEIGHT' ||
      (docUnit === 'KG' && (!currentBasis || currentBasis === 'PER_WEIGHT')) ||
      currentLookupStatus === 'not_applicable');

  const wrongPerWeightByUn =
    hasPackagedUnit &&
    (currentBasis === 'PER_WEIGHT' || currentLookupStatus === 'not_applicable');

  const wrongPerWeightByClosedPack =
    closedPack &&
    docUnit !== 'KG' &&
    commercialUnit !== 'KG' &&
    currentBasis === 'PER_WEIGHT';

  if (!wrongPerWeightByGtin && !wrongPerWeightByUn && !wrongPerWeightByClosedPack) {
    return {
      ...defaultResult,
      has_valid_gs1_gtin: validGtin !== null,
    };
  }

  const resolved = resolveConceptualPriceBasis({
    rawUnit: commercialUnit || (hasPackagedUnit ? docUnit : 'UN'),
    gtin: validGtin,
    isWeighableBarcode: false,
    texts: collectDocTextsForDimensionalCheck(doc),
    taxonomyDimensionalProfile: taxonomyNode?.dimensional_profile ?? null,
  });

  const correctedBasis: 'PER_PACK' | 'PER_VOLUME' =
    resolved.price_basis === 'PER_VOLUME' ? 'PER_VOLUME' : 'PER_PACK';

  return {
    misclassified: true,
    corrected_price_basis: correctedBasis,
    corrected_unit: 'UN',
    has_valid_gs1_gtin: validGtin !== null,
    unlock_enrichment: validGtin !== null || currentLookupStatus === 'not_applicable',
    reason: wrongPerWeightByGtin
      ? 'valid_gs1_gtin_marked_per_weight'
      : wrongPerWeightByUn
        ? 'commercial_unit_un_marked_per_weight'
        : 'closed_pack_marked_per_weight',
  };
}

/**
 * Verifica se o item está dentro do cooldown de 30 dias após consulta de EAN sem correspondência
 * (`ean_lookup_status: 'not_found'` + `ean_lookup_checked_at`).
 */
export function isEanLookupInCooldown(
  doc: Record<string, unknown>,
  now: Date = new Date(),
  cooldownDays: number = EAN_LOOKUP_NOT_FOUND_COOLDOWN_DAYS,
): boolean {
  const status = readStr(doc, ['ean_lookup_status']).toLowerCase();
  if (status !== 'not_found') return false;

  const checkedAtRaw = readStr(doc, ['ean_lookup_checked_at', 'enrichment_updated_at']);
  if (!checkedAtRaw) return false;
  const checkedAtMs = Date.parse(checkedAtRaw);
  if (Number.isNaN(checkedAtMs)) return false;

  const cooldownMs = Math.max(1, cooldownDays) * 24 * 60 * 60 * 1000;
  return now.getTime() - checkedAtMs < cooldownMs;
}

/**
 * Verifica se um SKU embalado sem EAN está realmente elegível para a fila da Etapa 4
 * ("SKUs elegíveis sem EAN"):
 * - Exclui automaticamente itens que já têm GTIN válido.
 * - Exclui itens pesáveis / a granel (pelo SKU ou pelo nó em `product_taxonomy`).
 * - Exclui itens com trava manual (`manual_override` / `manual_commercial_override`) ou dispensados.
 * - Exclui itens em cooldown de 30 dias com `ean_lookup_status: "not_found"`.
 */
export function isSkuEligibleForStage4EanLookup(
  doc: Record<string, unknown>,
  taxonomyNode?: TaxonomyNodeHealthRef | null,
  options?: { now?: Date; force?: boolean; cooldownDays?: number },
): {
  eligible: boolean;
  reason?:
    | 'has_valid_ean'
    | 'manual_override'
    | 'dismissed'
    | 'weighable_or_bulk'
    | 'not_found_cooldown';
} {
  if (doc.manual_override === true || doc.manual_commercial_override === true) {
    return { eligible: false, reason: 'manual_override' };
  }
  if (!options?.force && doc.enrichment_dismissed === true) {
    return { eligible: false, reason: 'dismissed' };
  }
  if (extractValidGtinFromCatalogDoc(doc) !== null) {
    return { eligible: false, reason: 'has_valid_ean' };
  }
  if (isSkuWeighableOrBulk(doc, taxonomyNode)) {
    return { eligible: false, reason: 'weighable_or_bulk' };
  }
  if (
    !options?.force &&
    isEanLookupInCooldown(
      doc,
      options?.now ?? new Date(),
      options?.cooldownDays ?? EAN_LOOKUP_NOT_FOUND_COOLDOWN_DAYS,
    )
  ) {
    return { eligible: false, reason: 'not_found_cooldown' };
  }
  return { eligible: true };
}

/**
 * Resolve o perfil dimensional coerente (`unidade_efetiva` e `price_basis`) combinando
 * os campos do SKU e o nó ativo de `product_taxonomy` segundo a regra conceitual geral.
 */
export function resolveCoherentDimensionalProfile(
  doc: Record<string, unknown>,
  taxonomyNode?: TaxonomyNodeHealthRef | null,
): {
  coherent: boolean;
  unit: 'UN' | 'KG';
  priceBasis: string;
} {
  const misclassifiedCheck = detectMisclassifiedPerWeightSku(doc, taxonomyNode);
  if (misclassifiedCheck.misclassified) {
    return {
      coherent: false,
      unit: misclassifiedCheck.corrected_unit,
      priceBasis: misclassifiedCheck.corrected_price_basis,
    };
  }

  const commercialUnit = readStr(doc, ['unidade_comercial', 'unidade_fiscal'])
    .toUpperCase()
    .replace(/\.$/, '');
  const docUnit = readStr(doc, ['measurement_unit', 'unidade_efetiva', 'unidade', 'unit'])
    .toUpperCase()
    .replace(/\.$/, '');
  const docBasis = readStr(doc, ['price_basis']).toUpperCase();
  const taxUnit = (taxonomyNode?.dimensional_profile?.unit ?? '').trim().toUpperCase();
  const taxBasis = (taxonomyNode?.dimensional_profile?.price_basis ?? '').trim().toUpperCase();

  const validGtin = extractValidGtinFromCatalogDoc(doc);
  const conceptual = resolveConceptualPriceBasis({
    rawUnit: commercialUnit || docUnit || null,
    gtin: validGtin ?? readStr(doc, ['gtin', 'ean', 'barcode', 'id']),
    isWeighableBarcode: doc.is_weighable_barcode === true,
    texts: collectDocTextsForDimensionalCheck(doc),
    taxonomyDimensionalProfile: taxonomyNode?.dimensional_profile ?? null,
  });

  const validBases = new Set(['PER_UNIT', 'PER_PACK', 'PER_WEIGHT', 'PER_VOLUME']);
  const closedPack = hasClosedPackageMeasurementSignal(doc);

  let resolvedPriceBasis: string;
  if (validBases.has(docBasis)) {
    // Nunca permite PER_WEIGHT em item com GTIN GS1 válido ou unidade UN (exceto manual_override)
    if (docBasis === 'PER_WEIGHT' && !conceptual.is_weighable && doc.manual_override !== true) {
      resolvedPriceBasis = conceptual.price_basis;
    } else {
      resolvedPriceBasis = docBasis;
    }
  } else {
    resolvedPriceBasis = conceptual.price_basis;
  }

  const resolvedUnit: 'UN' | 'KG' =
    doc.manual_override === true && docUnit === 'KG'
      ? 'KG'
      : conceptual.unidade_efetiva;

  const hasExplicitUnitOrTax = Boolean(
    commercialUnit || docUnit || docBasis || taxUnit || taxBasis || validGtin,
  );
  const contradictsUnitAndBasis =
    (docUnit === 'KG' && docBasis === 'PER_PACK' && !closedPack && !validGtin) ||
    (PACKAGED_COMMERCIAL_UNITS.has(commercialUnit || docUnit) &&
      docBasis === 'PER_WEIGHT' &&
      doc.manual_override !== true) ||
    (validGtin !== null && docBasis === 'PER_WEIGHT' && doc.manual_override !== true);

  return {
    coherent: hasExplicitUnitOrTax && !contradictsUnitAndBasis,
    unit: resolvedUnit,
    priceBasis: resolvedPriceBasis,
  };
}

/**
 * Detecta conceitualmente chaves ad-hoc criadas no bucket legado `mercearia_geral__*`
 * (ex.: slugs brutos de descrição de cupom fiscal com dimensões/números, múltiplos tokens
 * concatenados ou texto sem normalização canônica).
 */
export function isAdHocMerceariaGeralKey(productTypeKey: unknown): boolean {
  if (typeof productTypeKey !== 'string') return false;
  const normalized = productTypeKey.trim().toLowerCase();
  if (!normalized.startsWith('mercearia_geral__')) return false;
  const leaf = normalized.slice('mercearia_geral__'.length);
  if (!leaf) return true;
  // Qualquer folha sob `mercearia_geral__` com dígitos, dimensões, 3+ tokens ou slug longo bruto é ad-hoc
  if (/\d/.test(leaf)) return true;
  const tokens = leaf.split('_').filter(Boolean);
  if (tokens.length >= 3) return true;
  if (leaf.length >= 16) return true;
  return true;
}

/**
 * Regra geral de saúde de um SKU em `global_products_catalog`:
 * Um item está "Pronto" (`catalog_status: "ready"`) quando possui:
 * 1. `product_type_key` válido existente nos nós ativos de `product_taxonomy` (e não ad-hoc `mercearia_geral__*`);
 * 2. `clean_display_name` legível em português (sem sufixo `(kg)` indevido e sem abreviação bruta);
 * 3. Perfil dimensional/unidade coerente.
 *
 * Foto, título comercial e match das 4 redes varejistas ("Vitrine Rede") são estritamente
 * opcionais e informativos — NUNCA rebaixam um SKU válido para "Pendente" ou "Anomalia".
 */
export function evaluateCatalogSkuHealth(
  doc: Record<string, unknown>,
  activeTaxonomyByKey: ReadonlyMap<string, TaxonomyNodeHealthRef>,
  now: Date = new Date(),
): CatalogSkuHealthEvaluation {
  const nestedTax =
    doc.taxonomy && typeof doc.taxonomy === 'object'
      ? (doc.taxonomy as Record<string, unknown>)
      : {};
  const productTypeKey = (
    readStr(doc, ['product_type_key']) || readStr(nestedTax, ['product_type_key'])
  ).toLowerCase();
  const categoriaMacro =
    readStr(doc, ['category_macro', 'categoria_macro']) || readStr(nestedTax, ['categoria_macro']);
  const subcategoria =
    readStr(doc, ['subcategory', 'subcategoria']) || readStr(nestedTax, ['subcategoria']);

  const isAdHocFallbackKey = isAdHocMerceariaGeralKey(productTypeKey);
  const taxNode =
    productTypeKey && !isAdHocFallbackKey
      ? activeTaxonomyByKey.get(productTypeKey) ?? null
      : null;

  const primaryDesc = readStr(doc, [
    'descricao_original',
    'descricao',
    'descricao_normalizada',
    'nome',
    'clean_display_name',
  ]);
  const bundleDetected = isMultiProductBundle(doc);
  const scopeEval = evaluateSupermarketScopeGate({
    ncm: readStr(doc, ['ncm', 'ncm_code']) || null,
    description: primaryDesc || null,
    commercialName: readStr(doc, ['commercial_name']) || null,
    cleanDisplayName: readStr(doc, ['clean_display_name']) || null,
    categoriaMacro: taxNode?.categoria_macro ?? (categoriaMacro || null),
    subcategoria: taxNode?.subcategoria ?? (subcategoria || null),
    productTypeKey: productTypeKey || null,
    storeCategoryPath: readStr(doc, ['store_category_path']) || null,
  });

  const currentSource = readStr(doc, ['source', 'taxonomy_source']).toLowerCase();
  const isOutOfScope =
    !scopeEval.in_scope ||
    doc.out_of_scope === true ||
    doc.excluded_from_supermarket === true ||
    readStr(doc, ['catalog_status']) === 'out_of_scope' ||
    currentSource === 'out_of_scope' ||
    currentSource === 'out_of_scope_gate';

  const hasValidActiveTaxonomy =
    !isOutOfScope &&
    productTypeKey.length > 0 &&
    !isAdHocFallbackKey &&
    (activeTaxonomyByKey.size > 0
      ? taxNode !== null
      : /^[a-z0-9_]+__[a-z0-9_]+$/.test(productTypeKey));

  const hasReadableName = hasReadableCleanDisplayName(doc);
  const dim = resolveCoherentDimensionalProfile(doc, taxNode);
  const weighable = isSkuWeighableOrBulk(doc, taxNode);
  const inCooldown = isEanLookupInCooldown(doc, now);
  const eanCheck = isOutOfScope
    ? { eligible: false }
    : isSkuEligibleForStage4EanLookup(doc, taxNode, { now });

  if (isOutOfScope) {
    return {
      catalog_status: 'out_of_scope',
      excluded_from_supermarket: true,
      is_bundle: bundleDetected,
      has_valid_active_taxonomy: false,
      has_readable_clean_display_name: hasReadableName,
      has_coherent_dimensional_profile: dim.coherent,
      is_weighable_or_bulk: weighable,
      ean_lookup_in_cooldown: inCooldown,
      eligible_for_ean_lookup: false,
      resolved_unit: dim.unit,
      resolved_price_basis: dim.priceBasis,
      reasons: [
        scopeEval.reason ??
          'Item bloqueado pelo portão de escopo de supermercado (NCM / domínio não-supermercadista).',
      ],
    };
  }

  const isManualOverride = doc.manual_override === true;
  const isFallbackSource =
    !isManualOverride &&
    isLowConfidenceFallbackSource(
      readStr(doc, ['taxonomy_source']),
      readStr(doc, ['classification_layer']),
    );
  const coherenceCheck =
    !isManualOverride && hasValidActiveTaxonomy
      ? validateSkuTaxonomyCoherence({
          description: primaryDesc || null,
          cleanDisplayName: readStr(doc, ['clean_display_name']) || null,
          commercialName:
            readStr(doc, ['enrichment_source']) === 'store_catalog'
              ? null
              : readStr(doc, ['commercial_name']) || null,
          ncm: readStr(doc, ['ncm', 'ncm_code']) || null,
          productTypeKey,
          categoriaMacro: taxNode?.categoria_macro ?? (categoriaMacro || null),
          subcategoria: taxNode?.subcategoria ?? (subcategoria || null),
        })
      : { coherent: true, reason_code: null, reason: null };

  const reasons: string[] = [];
  if (!hasValidActiveTaxonomy) {
    reasons.push(
      isAdHocFallbackKey
        ? 'product_type_key preso em nó ad-hoc mercearia_geral__*'
        : 'product_type_key ausente ou fora dos nós ativos de product_taxonomy',
    );
  }
  if (isFallbackSource) {
    reasons.push(
      'classificação proveniente de deterministic_orphan_fallback requer revisão (nunca promovida automaticamente a ready)',
    );
  }
  if (!coherenceCheck.coherent) {
    reasons.push(
      coherenceCheck.reason ??
        `incoerência semântica/NCM entre descrição e product_type_key (${coherenceCheck.reason_code ?? 'mismatch'})`,
    );
  }
  if (!hasReadableName) {
    reasons.push('clean_display_name ausente, abreviado ou com sufixo de unidade indevido');
  }
  if (!dim.coherent) {
    reasons.push('perfil dimensional/unidade incoerente ou ausente');
  }

  const catalogStatus: CatalogHealthStatus =
    hasValidActiveTaxonomy &&
    !isFallbackSource &&
    coherenceCheck.coherent &&
    hasReadableName &&
    dim.coherent
      ? 'ready'
      : 'pending';

  return {
    catalog_status: catalogStatus,
    excluded_from_supermarket: false,
    is_bundle: bundleDetected,
    has_valid_active_taxonomy: hasValidActiveTaxonomy && coherenceCheck.coherent,
    has_readable_clean_display_name: hasReadableName,
    has_coherent_dimensional_profile: dim.coherent,
    is_weighable_or_bulk: weighable,
    ean_lookup_in_cooldown: inCooldown,
    eligible_for_ean_lookup: eanCheck.eligible,
    resolved_unit: dim.unit,
    resolved_price_basis: dim.priceBasis,
    reasons,
  };
}
