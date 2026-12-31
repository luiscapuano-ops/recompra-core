import crypto from 'node:crypto';
import type {
  BaseMeasureUnit,
  MeasureUnit,
  MultipackInfo,
  PackagingInfo,
  ReceiptItemInput,
  SanitizedIngestionResult,
} from '../types/index.ts';
import {
  areDescriptionsFamilyCompatible,
  extractCanonicalEan,
  separateExplicitNumericUnits,
  stripRetailerBreadcrumbForSignal,
} from './canonicalTaxonomy.ts';

/**
 * Padrões institucionais de cabeçalhos, rodapés e metadados fiscais da SEFAZ-SP
 * (NFC-e / SAT CF-e) que não pertencem à descrição do produto.
 */
const SEFAZ_NOISE_PATTERNS: ReadonlyArray<RegExp> = [
  /https?:\/\/\S+/gi,
  /\b(?:www\.)?(?:nfce\.|satsp\.)?fazenda\.sp\.gov\.br\S*/gi,
  /documento\s+auxiliar\s+da\s+nota\s+fiscal\s+de\s+consumidor\s+eletr[oô]nica/gi,
  /cupom\s+fiscal\s+eletr[oô]nico(?:\s*-?\s*sat)?/gi,
  /\bdanfe[\s-]*nfc[\s-]*e\b/gi,
  /\bsat[\s-]*cf[\s-]*e\b/gi,
  /\bsecretaria\s+da\s+fazenda(?:\s+e\s+planejamento)?(?:\s+do\s+estado\s+de\s+s[aã]o\s+paulo)?\b/gi,
  /\bgoverno\s+do\s+estado\s+de\s+s[aã]o\s+paulo\b/gi,
  /\bsefaz[\s-]*sp\b/gi,
  /consulte\s+(?:pela\s+)?chave\s+de\s+acesso(?:\s+em)?/gi,
  /chave\s+de\s+acesso\s*:?/gi,
  /protocolo\s+de\s+autoriza[cç][aã]o\s*:?\s*[\d\s./:-]*/gi,
  /extrato\s+n[oº°.]*\s*:?\s*\d*/gi,
  /consumidor\s+n[aã]o\s+identificado/gi,
  /n[aã]o\s+permite\s+aproveitamento\s+de\s+cr[eé]dito\s+de\s+icms/gi,
  /tributos\s+totais\s+incidentes(?:\s*\(lei\s+federal\s+12\.?741\/2012\))?\s*:?\s*(?:r\$\s*[\d.,]+)?/gi,
  /valor\s+aproximado\s+dos\s+tributos\s*:?\s*(?:r\$\s*[\d.,]+)?/gi,
  /lei\s+federal\s+12\.?741\/2012/gi,
  /\b(?:qtd\.?|quantidade)\s+total\s+de\s+itens\s*:?\s*\d*/gi,
  /\b(?:valor\s+(?:total|a\s+pagar)|forma\s+de\s+pagamento|troco)\s*:?\s*(?:r\$\s*[\d.,]+)?/gi,
  /\bdata\s+de\s+emiss[aã]o\s*:?\s*[\d/:-]+/gi,
  // Chave de acesso NFC-e / SAT (44 dígitos com ou sem separadores)
  /\b(?:\d{4}[\s.-]?){11}\b/g,
  // CNPJ com ou sem rótulo e pontuação
  /\bcnpj\s*:?\s*\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/gi,
  /\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g,
  /\bcnpj\s*:?\s*\d{14}\b/gi,
  // Inscrição Estadual (IE) e Inscrição Municipal (IM)
  /\bi\.?\s*e\.?\s*:?\s*[\d.-]{6,18}\b/gi,
  /\bi\.?\s*m\.?\s*:?\s*[\d.-]{4,18}\b/gi,
  // CPF do consumidor
  /\bcpf(?:\s+do\s+consumidor)?\s*:?\s*\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/gi,
];

const FORMULA_TRIGGER_REGEX = /^[\t\r\n]*[=+\-@]|^[\t\r\n]/;

/**
 * Remove acentos preservando caracteres ASCII limpos.
 */
export function stripDiacritics(input: string): string {
  return input.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Neutraliza strings contra injeção de fórmulas em CSV, Excel e Google Sheets.
 * Remove/achata quebras de linha e tabulações de controle e prefixa com apóstrofo (')
 * quando a célula inicia com '=', '+', '-', '@', tab ou CR/LF (mesmo após espaços).
 */
export function sanitizeSpreadsheetCell(value: string): string {
  if (value.length === 0) {
    return '';
  }

  const startsWithDangerousControl = FORMULA_TRIGGER_REGEX.test(value);
  const flattened = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (flattened.length === 0) {
    return '';
  }

  const firstChar = flattened.charAt(0);
  const startsWithFormulaChar =
    firstChar === '=' || firstChar === '+' || firstChar === '-' || firstChar === '@';

  if (startsWithDangerousControl || startsWithFormulaChar) {
    return `'${flattened}`;
  }

  return flattened;
}

/**
 * Higieniza cabeçalhos, rodapés, URLs, chaves de 44 dígitos, CNPJs e metadados
 * institucionais da SEFAZ-SP antes da normalização do produto.
 */
export function stripSefazAndFiscalNoise(rawDescription: string): string {
  let cleaned = rawDescription.replace(/\u00a0/g, ' ');

  // Se uma descrição crua vier contaminada com breadcrumb de varejista (ex.: "Mambo > Laticínios > Iogurte"),
  // preserva apenas o sinal semântico sem nome de supermercado nem ">".
  if (/[>»]/.test(cleaned)) {
    const strippedBreadcrumb = stripRetailerBreadcrumbForSignal(cleaned);
    if (strippedBreadcrumb.length > 0) {
      cleaned = strippedBreadcrumb;
    }
  }

  for (const pattern of SEFAZ_NOISE_PATTERNS) {
    cleaned = cleaned.replace(pattern, ' ');
  }

  // Remove numeração sequencial inicial de item de cupom (ex.: "001 7891000100103 ...")
  cleaned = cleaned
    .replace(/^\s*(?:item\s*)?0*\d{1,3}\s+(?=\d{8,14}\s+\S)/i, ' ')
    .replace(/^\s*\d{8,14}\s+(?=[A-Za-zÀ-ÿ])/i, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[|;]+/g, ' ')
    .replace(/^[\s\-–—:./,*]+|[\s\-–—:./,*]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned;
}

/**
 * Normalização simples e segura de texto de produto/cupom:
 * - Apenas trim, colapso de espaços múltiplos e separação de unidades numéricas explícitas
 *   (`170G` -> `170 g`, `250ML` -> `250 ml`, `1L` -> `1 l`, ignorando `18G`/`23G` seguido de `PROT`/`PROTEINAS`).
 * - Sem fatiamento de palavras, sem descompactação morfológica e sem expansão letra a letra.
 */
export function normalizeReceiptText(text: string): string {
  return separateExplicitNumericUnits(text);
}

/**
 * Alias retrocompatível para `normalizeReceiptText` (sem fatiamento de palavras nem expansão
 * agressiva de abreviações).
 */
export function expandFiscalAbbreviations(text: string): {
  expanded: string;
  applied: string[];
} {
  const normalized = normalizeReceiptText(text);
  const applied = normalized !== text.replace(/\s+/g, ' ').trim() ? ['NUMERIC_UNIT_SPACING'] : [];
  return { expanded: normalized, applied };
}

function normalizeMeasureUnit(rawUnit?: string): MeasureUnit | undefined {
  if (!rawUnit) {
    return undefined;
  }
  const token = stripDiacritics(rawUnit).trim().toUpperCase().replace(/\.$/, '');
  if (token === 'UN' || token === 'UND' || token === 'UNID' || token === 'PC' || token === 'CX' || token === 'PCT' || token === 'FD') {
    return 'UN';
  }
  if (token === 'KG' || token === 'KILO' || token === 'QUILO') {
    return 'KG';
  }
  if (token === 'G' || token === 'GR' || token === 'GRS' || token === 'GRAMA' || token === 'GRAMAS') {
    return 'GR';
  }
  if (token === 'L' || token === 'LT' || token === 'LTS' || token === 'LITRO' || token === 'LITROS') {
    return 'L';
  }
  if (token === 'ML' || token === 'MLS') {
    return 'ML';
  }
  return undefined;
}

function parseLocaleDecimal(raw: string): number {
  return Number.parseFloat(raw.replace(',', '.'));
}

function toBaseUnit(
  value: number,
  unit: MeasureUnit,
): { amount: number; baseUnit: BaseMeasureUnit } {
  switch (unit) {
    case 'KG':
      return { amount: Math.round(value * 1000 * 1000) / 1000, baseUnit: 'GR' };
    case 'GR':
      return { amount: value, baseUnit: 'GR' };
    case 'L':
      return { amount: Math.round(value * 1000 * 1000) / 1000, baseUnit: 'ML' };
    case 'ML':
      return { amount: value, baseUnit: 'ML' };
    case 'UN':
      return { amount: value, baseUnit: 'UN' };
  }
}

/**
 * Extrai unidade de medida (`UN`, `KG`, `GR`, `L`, `ML`) e metadados de multipack
 * (ex.: `6X350ML`, `PACK 12`, `C/6`, `FD 12`, `LEVE 4 PAGUE 3`).
 */
export function extractPackagingInfo(
  normalizedDescription: string,
  rawUnit?: string,
  receiptQuantity?: number,
): PackagingInfo {
  const upper = stripDiacritics(normalizedDescription).toUpperCase();
  const safeQuantity =
    typeof receiptQuantity === 'number' && Number.isFinite(receiptQuantity) && receiptQuantity > 0
      ? receiptQuantity
      : 1;

  // Caso 1: Multipack explícito com medida unitária (ex.: "6X350ML", "12 X 269 ML", "4X100G")
  const explicitMultiMatch = upper.match(
    /\b(\d{1,3})\s*X\s*(\d+(?:[.,]\d+)?)\s*(ML|L|LT|KG|GR|G)\b/,
  );
  if (explicitMultiMatch && explicitMultiMatch[1] && explicitMultiMatch[2] && explicitMultiMatch[3]) {
    const packQty = Number.parseInt(explicitMultiMatch[1], 10);
    const unitVal = parseLocaleDecimal(explicitMultiMatch[2]);
    const unitMeasure = normalizeMeasureUnit(explicitMultiMatch[3]) ?? 'UN';
    const base = toBaseUnit(unitVal * packQty, unitMeasure);

    const multipack: MultipackInfo = {
      is_multipack: packQty > 1,
      pack_quantity: packQty,
      unit_measure: unitMeasure,
      unit_volume_or_weight: unitVal,
      total_normalized_quantity: base.amount,
      base_unit: base.baseUnit,
    };

    return {
      unidade: normalizeMeasureUnit(rawUnit) ?? unitMeasure,
      quantidade: safeQuantity,
      peso_ou_volume_unitario: unitVal,
      multipack,
    };
  }

  // Detecta medida unitária isolada (ex.: "350 ml", "1,5 l", "500 g", "1 kg"),
  // ignorando gramas nutricionais de proteína (ex.: "18G PROT", "23G PROTEINAS").
  let detectedMeasureUnit: MeasureUnit | undefined;
  let detectedMeasureValue: number | undefined;
  const measureRegex = /\b(\d+(?:[.,]\d+)?)\s*(ML|L|LT|KG|GR|G)\b/g;
  for (const match of upper.matchAll(measureRegex)) {
    const numStr = match[1];
    const unitStr = match[2];
    if (!numStr || !unitStr) continue;
    const matchIndex = match.index ?? 0;
    const afterSlice = upper.slice(matchIndex + match[0].length);
    if ((unitStr === 'G' || unitStr === 'GR') && /^\s*(?:DE\s+)?PROT(?:EINAS?)?\b/.test(afterSlice)) {
      continue;
    }
    detectedMeasureUnit = normalizeMeasureUnit(unitStr);
    detectedMeasureValue = parseLocaleDecimal(numStr);
    break;
  }

  // Caso 2: Multipack sem "X medida" (ex.: "PACK 6", "C/12", "FD 12", "KIT 3", "LEVE 4 PAGUE 3")
  const packTokenMatch = upper.match(
    /\b(?:PACK|PK|FD|FARDO|KIT|C\/|COM|LEVE)\s*(\d{1,3})(?:\s*(?:UN|UND|UNID|LATAS?|GARRAFAS?|ROLOS?|PAGUE))?\b/,
  );
  const packQty =
    packTokenMatch && packTokenMatch[1] ? Number.parseInt(packTokenMatch[1], 10) : 1;

  const finalUnit: MeasureUnit =
    normalizeMeasureUnit(rawUnit) ?? detectedMeasureUnit ?? 'UN';

  const multipack: MultipackInfo = {
    is_multipack: packQty > 1,
    pack_quantity: packQty,
  };

  if (detectedMeasureUnit && detectedMeasureValue !== undefined) {
    const base = toBaseUnit(detectedMeasureValue * packQty, detectedMeasureUnit);
    multipack.unit_measure = detectedMeasureUnit;
    multipack.unit_volume_or_weight = detectedMeasureValue;
    multipack.total_normalized_quantity = base.amount;
    multipack.base_unit = base.baseUnit;
  } else if (packQty > 1) {
    multipack.unit_measure = 'UN';
    multipack.total_normalized_quantity = packQty;
    multipack.base_unit = 'UN';
  }

  return {
    unidade: finalUnit,
    quantidade: safeQuantity,
    peso_ou_volume_unitario: detectedMeasureValue,
    multipack,
  };
}

/**
 * Gera `chave_compacta_descricao`: identificador determinístico, sem acentos,
 * minúsculo e seguro para indexação e deduplicação.
 */
export function buildCompactDescriptionKey(normalizedDescription: string): string {
  return stripDiacritics(normalizedDescription)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
}

/**
 * Gera `chave_store_scoped`: chave compacta escopada pela loja/CNPJ emissor.
 */
export function buildStoreScopedKey(
  compactDescriptionKey: string,
  storeId?: string,
  cnpjEmissor?: string,
): string {
  const cnpjDigits = cnpjEmissor ? cnpjEmissor.replace(/\D/g, '') : '';
  const normalizedStore = storeId
    ? stripDiacritics(storeId)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
    : '';

  const scope =
    cnpjDigits.length === 14
      ? `cnpj_${cnpjDigits}`
      : normalizedStore.length > 0
        ? `store_${normalizedStore}`
        : 'store_global';

  return compactDescriptionKey.length > 0 ? `${scope}::${compactDescriptionKey}` : `${scope}::empty`;
}

export const CHECKOUT_BAG_NCM_CODES: ReadonlySet<string> = new Set(['39232190']);

const CHECKOUT_BAG_EXPLICIT_PATTERNS: ReadonlyArray<RegExp> = [
  /\bSACOLAS?\s+PLASTIC[AO]S?\b/,
  /\bSACOLAS?\s+BIODEGRADAV(?:EL|EIS)\b/,
  /\bSACOLAS?\s+OXIBIODEGRADAV(?:EL|EIS)\b/,
  /\bSACOLAS?\s+RETORNAV(?:EL|EIS)\b/,
  /\bSACOLAS?\s+REUTILIZAV(?:EL|EIS)\b/,
  /\bSACOLAS?\s+ECOLOGIC[AO]S?\b/,
  /\bSACOLAS?\s+(?:DE\s+)?CAIXA\b/,
  /\bSACOLAS?\s+PDV\b/,
  /\bSACOLAS?\s+BIO\b/,
  /\bSACOLAS?\s+VERDE(?:S)?\b/,
  /\bSACOLAS?\s+SUPERMERCADO\b/,
  /\bSACOLAS?\s+SUSTENTAV(?:EL|EIS)\b/,
  /\bSACOLA\s+PLAST\b/,
  /\bSACOLA\s+RET\b/,
  /\bSAC\s+PLAST(?:ICA)?\b/,
  /^SACOLAS?(?:\s+(?:PEQ|MED|GDE|P|M|G|GG|UN|1UN|\d+\s*UN))?$/,
];

/**
 * Identifica sacolas plásticas, biodegradáveis ou retornáveis de caixa (NCM 39232190
 * ou descrições fiscais de sacola de caixa) que devem ser descartadas automaticamente
 * na ingestão para nunca entrarem no `global_products_catalog` nem no histórico de consumo.
 * Preserva sacos de lixo (`SACO DE LIXO`, `SACO P/ LIXO`, `SACOLA DE LIXO`) que são itens
 * reais de consumo doméstico.
 */
export function isDiscardableCheckoutBagItem(input: {
  descricao?: string | null;
  ncm?: string | null;
}): boolean {
  const ncmDigits = typeof input.ncm === 'string' ? input.ncm.replace(/\D/g, '') : '';
  const descNorm =
    typeof input.descricao === 'string'
      ? stripDiacritics(input.descricao)
          .toUpperCase()
          .replace(/[^A-Z0-9\s/]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : '';

  // Nunca descarta sacos de lixo domésticos (são produtos de limpeza reais)
  if (descNorm && /\bLIXO\b/.test(descNorm)) {
    return false;
  }

  if (ncmDigits.length === 8 && CHECKOUT_BAG_NCM_CODES.has(ncmDigits)) {
    return true;
  }

  if (!descNorm) {
    return false;
  }

  return CHECKOUT_BAG_EXPLICIT_PATTERNS.some((pattern) => pattern.test(descNorm));
}

/**
 * Pipeline puro de ingestão de um item de cupom fiscal (Etapa 2A).
 * Limpa ruído SEFAZ-SP e CNPJs, expande abreviações, extrai embalagem/multipack,
 * descarta sacolas de caixa (NCM 39232190 / sacolas plásticas/biodegradáveis/retornáveis),
 * gera chaves de deduplicação e sanitiza contra injeção de fórmulas em planilhas.
 */
export function ingestReceiptItem(input: ReceiptItemInput): SanitizedIngestionResult {
  const descricaoHigienizada = stripSefazAndFiscalNoise(input.descricao_raw);
  const { expanded, applied } = expandFiscalAbbreviations(descricaoHigienizada);

  const normalizedClean = expanded
    .replace(/\s+/g, ' ')
    .trim();

  const discardedAsBag =
    isDiscardableCheckoutBagItem({ descricao: input.descricao_raw, ncm: input.ncm }) ||
    isDiscardableCheckoutBagItem({ descricao: normalizedClean, ncm: input.ncm });

  const descartadoComoRuido =
    discardedAsBag ||
    normalizedClean.length < 2 ||
    !/[A-Za-zÀ-ÖØ-öø-ÿ]{2,}/.test(normalizedClean);
  const descricaoNormalizadaSalva = descartadoComoRuido ? '' : normalizedClean;

  const chaveCompacta = buildCompactDescriptionKey(descricaoNormalizadaSalva);
  const chaveStoreScoped = buildStoreScopedKey(
    chaveCompacta,
    input.store_id,
    input.cnpj_emissor,
  );

  const embalagem = extractPackagingInfo(
    descricaoNormalizadaSalva,
    input.unidade_raw,
    input.quantidade,
  );

  return {
    descricao_original: input.descricao_raw,
    descricao_higienizada: descricaoHigienizada,
    descricao_normalizada_salva: descricaoNormalizadaSalva,
    descricao_planilha_segura: sanitizeSpreadsheetCell(
      descricaoNormalizadaSalva || descricaoHigienizada,
    ),
    chave_compacta_descricao: chaveCompacta,
    chave_store_scoped: chaveStoreScoped,
    embalagem,
    abreviacoes_expandidas: applied,
    descartado_como_ruido: descartadoComoRuido,
  };
}

export interface Gs1GtinValidationResult {
  valid: boolean;
  gtin_valido: string | null;
  codigo_interno_loja: string | null;
  is_weighable_barcode: boolean;
  reason?: string;
}

/**
 * Valida estritamente GTIN/EAN no padrão GS1 como `string` preservando zeros à esquerda
 * (ex.: `"0736532813725"` com 13 caracteres, nunca número/float):
 * - Comprimento obrigatório em `{8, 12, 13, 14}` dígitos
 * - Dígito verificador módulo 10 GS1 válido
 * - Códigos de balança iniciados em `2` e códigos internos curtos/inválidos são
 *   roteados exclusivamente para `codigo_interno_loja` (`gtin_valido: null`).
 */
export function validateGs1Gtin(raw: unknown): Gs1GtinValidationResult {
  if (raw === undefined || raw === null) {
    return {
      valid: false,
      gtin_valido: null,
      codigo_interno_loja: null,
      is_weighable_barcode: false,
      reason: 'Código ausente.',
    };
  }

  let rawStr: string;
  if (typeof raw === 'string') {
    rawStr = raw.trim();
  } else if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
      return {
        valid: false,
        gtin_valido: null,
        codigo_interno_loja: null,
        is_weighable_barcode: false,
        reason: 'GTIN numérico float ou negativo rejeitado (GTIN deve ser string).',
      };
    }
    rawStr = Math.trunc(raw).toString(10);
  } else {
    return {
      valid: false,
      gtin_valido: null,
      codigo_interno_loja: null,
      is_weighable_barcode: false,
      reason: 'Tipo inválido para GTIN.',
    };
  }

  if (rawStr.length === 0) {
    return {
      valid: false,
      gtin_valido: null,
      codigo_interno_loja: null,
      is_weighable_barcode: false,
      reason: 'Código vazio.',
    };
  }

  const compact = rawStr.replace(/[\s.-]+/g, '');
  if (!/^\d+$/.test(compact)) {
    const cleanInternal = rawStr.replace(/\s+/g, '').slice(0, 64);
    return {
      valid: false,
      gtin_valido: null,
      codigo_interno_loja: cleanInternal.length > 0 ? cleanInternal : null,
      is_weighable_barcode: false,
      reason: 'Código contém caracteres não numéricos (armazenado como codigo_interno_loja).',
    };
  }

  if (/^0+$/.test(compact)) {
    return {
      valid: false,
      gtin_valido: null,
      codigo_interno_loja: null,
      is_weighable_barcode: false,
      reason: 'Código zerado inválido.',
    };
  }

  // Pseudo-EANs zero-padded de código interno de loja (ex.: 0000000012340) nunca são GTIN global
  if (/^0{5,}/.test(compact)) {
    return {
      valid: false,
      gtin_valido: null,
      codigo_interno_loja: compact.slice(0, 64),
      is_weighable_barcode: false,
      reason: 'Código interno zero-padded (00000*) pertence exclusivamente a codigo_interno_loja.',
    };
  }

  // Códigos de balança / peso variável GS1 iniciados em "2" nunca são GTIN global
  if (compact.startsWith('2') && (compact.length >= 8 && compact.length <= 14)) {
    return {
      valid: false,
      gtin_valido: null,
      codigo_interno_loja: compact,
      is_weighable_barcode: true,
      reason: 'Código de balança iniciado em 2 pertence exclusivamente a codigo_interno_loja.',
    };
  }

  // Códigos internos curtos ou fora dos comprimentos oficiais GS1
  if (![8, 12, 13, 14].includes(compact.length)) {
    return {
      valid: false,
      gtin_valido: null,
      codigo_interno_loja: compact.slice(0, 64),
      is_weighable_barcode: false,
      reason: 'Código interno fora do padrão GS1 (8, 12, 13 ou 14 dígitos).',
    };
  }

  // Dígito verificador GS1 Módulo 10 (pesos alternados 3, 1 da direita para esquerda)
  let sum = 0;
  const bodyLength = compact.length - 1;
  for (let i = 0; i < bodyLength; i += 1) {
    const digit = compact.charCodeAt(bodyLength - 1 - i) - 48;
    sum += i % 2 === 0 ? digit * 3 : digit;
  }
  const expectedCheck = (10 - (sum % 10)) % 10;
  const actualCheck = compact.charCodeAt(bodyLength) - 48;

  if (expectedCheck !== actualCheck) {
    return {
      valid: false,
      gtin_valido: null,
      codigo_interno_loja: compact,
      is_weighable_barcode: false,
      reason: `Dígito verificador GS1 inválido (esperado ${expectedCheck}, recebido ${actualCheck}).`,
    };
  }

  return {
    valid: true,
    gtin_valido: compact,
    codigo_interno_loja: null,
    is_weighable_barcode: false,
  };
}

/**
 * Identifica códigos internos de balança / peso variável (GS1 iniciados em "2"
 * com 8 a 14 dígitos), cujos dígitos finais variam conforme o peso/preço da etiqueta.
 */
export function isWeighableInternalBarcode(raw?: unknown): boolean {
  if (raw === undefined || raw === null) {
    return false;
  }
  let rawStr = '';
  if (typeof raw === 'string') {
    rawStr = raw.trim();
  } else if (typeof raw === 'number' && Number.isFinite(raw) && Number.isInteger(raw) && raw > 0) {
    rawStr = Math.trunc(raw).toString(10);
  } else {
    return false;
  }
  const compact = rawStr.replace(/[\s.-]+/g, '');
  return /^\d{8,14}$/.test(compact) && compact.startsWith('2');
}

/**
 * Gera `assinatura_compacta`: minúscula, sem acentos e estritamente alfanumérica
 * (sem espaços, underlines ou pontuação), ex.: `"guiozalongway240gcarnebovina"`.
 * Elimina duplicatas por espaço/separador como `"150g"` vs `"150 g"` vs `"150_g"`.
 */
export function buildAlphanumericCompactSignature(text: string): string {
  if (!text || typeof text !== 'string') {
    return '';
  }
  const fiscalClean = stripSefazAndFiscalNoise(text);
  const source = fiscalClean.length > 0 ? fiscalClean : text;
  return stripDiacritics(source).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Gera assinatura compacta conceitual para itens pesáveis (`PER_WEIGHT` / KG / balança):
 * remove marcadores redundantes de venda a granel (`kg`, `quilo`, `granel`, `pesavel`)
 * e códigos numéricos internos soltos (PLU / sufixos numéricos de balança sem unidade
 * física acoplada), unificando compras repetidas do mesmo item pesável.
 */
export function buildWeighableCompactSignature(text: string): string {
  if (!text || typeof text !== 'string') {
    return '';
  }
  const fiscalClean = stripSefazAndFiscalNoise(text);
  const source = fiscalClean.length > 0 ? fiscalClean : text;
  const cleaned = stripDiacritics(source)
    .toLowerCase()
    // Remove prefixos explícitos de código interno / PLU / balança acompanhados de número
    .replace(/\b(?:cod(?:igo)?|plu|balanca|bal|item|sku)\s*[:.#_-]?\s*\d{1,14}\b/gi, ' ')
    // Remove marcadores redundantes de unidade de peso (`kg`, `quilo`, `kilo`)
    .replace(/\b(?:quilos?|kilos?|kg)\b/gi, ' ')
    // Remove sufixos/prefixos numéricos soltos (>=2 dígitos) não acoplados a unidades físicas
    .replace(
      /(?:^|[\s/_#-]+)(?!\d+\s*(?:g|gr|kg|mg|ml|l|lt|un|pct|cx|cm|mm|m|%)\b)\d{2,14}(?=$|[\s/_#-]+)/gi,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();

  const compact = cleaned.replace(/[^a-z0-9]/g, '');
  const alphaCount = (compact.match(/[a-z]/g) ?? []).length;
  if (alphaCount < 3) {
    return buildAlphanumericCompactSignature(text);
  }
  return compact;
}

/**
 * Normaliza CNPJ para exatos 14 dígitos numéricos (ou null se inválido).
 */
export function normalizeCleanCnpj(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const digits = raw.replace(/\D+/g, '');
  return digits.length === 14 ? digits : null;
}

/**
 * Monta o alias por loja `${cnpj_limpo}_${codigo_interno_loja}` para unificar
 * leituras QR Code / XML de uma mesma loja sem depender apenas do texto do cupom.
 * Ignora códigos de balança iniciados em "2" (8-14 dígitos) cujos últimos dígitos
 * variam a cada pesagem.
 */
export function buildStoreAlias(
  cnpjEmissor?: string | null,
  codigoInternoLoja?: string | null,
): string | null {
  const cnpjLimpo = normalizeCleanCnpj(cnpjEmissor);
  if (!cnpjLimpo) {
    return null;
  }
  const cleanCode =
    typeof codigoInternoLoja === 'string'
      ? codigoInternoLoja.trim().replace(/[^a-zA-Z0-9_-]+/g, '')
      : '';
  if (cleanCode.length === 0) {
    return null;
  }
  if (isWeighableInternalBarcode(cleanCode)) {
    return null;
  }
  return `${cnpjLimpo}_${cleanCode}`;
}

/**
 * Gera o ID determinístico único de um documento em `global_products_catalog`:
 * - Se houver `gtin_valido`, o ID é exatamente o `gtin_valido` (preservando zeros à esquerda).
 * - Caso contrário, gera um ID determinístico estável baseado em `assinatura_compacta`.
 */
export function buildDeterministicSkuDocId(
  gtinValido: string | null,
  assinaturaCompacta: string,
): string {
  if (gtinValido && gtinValido.trim().length > 0) {
    return gtinValido.trim();
  }
  const cleanSig = assinaturaCompacta.replace(/[^a-z0-9]/g, '');
  if (cleanSig.length === 0) {
    return 'sku_sem_descricao';
  }
  if (cleanSig.length <= 64) {
    return `sku_${cleanSig}`;
  }
  const shortHash = crypto.createHash('sha256').update(cleanSig, 'utf8').digest('hex').slice(0, 12);
  return `sku_${cleanSig.slice(0, 44)}_${shortHash}`;
}

/**
 * Retorna true se o texto estiver vazio, for puramente numérico/GTIN ou não tiver
 * um nome legível de produto (impedindo gravar GTIN em `descricao`).
 */
export function isNumericOnlyOrGtinText(value?: string | null): boolean {
  if (!value || typeof value !== 'string') {
    return true;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (/^[\d\s._/-]+$/.test(trimmed)) {
    return true;
  }
  if (/^(?:ean|gtin|cod|codigo|sku|item|prod(?:uto)?)[\s:#._-]*\d{4,}$/i.test(trimmed)) {
    return true;
  }
  return !/[A-Za-zÀ-ÖØ-öø-ÿ]{2,}/.test(trimmed);
}

/**
 * Seleciona a primeira descrição humana legível dentre candidatos, bloqueando
 * estritamente qualquer valor puramente numérico ou GTIN.
 */
export function resolveReadableCatalogDescription(
  candidates: ReadonlyArray<string | null | undefined>,
): string {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.replace(/\s+/g, ' ').trim();
    if (trimmed.length > 0 && !isNumericOnlyOrGtinText(trimmed)) {
      return trimmed;
    }
  }
  return '';
}

const COMMERCIAL_PACKAGED_UNITS = new Set<string>([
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

const COMMERCIAL_WEIGHT_UNITS = new Set<string>(['KG', 'KILO', 'QUILO', 'QUILOGRAMA']);

const EXPLICIT_LIQUID_RAW_UNITS = new Set<string>(['ML', 'L', 'LTS', 'LITRO', 'LITROS']);

/**
 * Retorna `true` se o código informado for um código de balança / peso variável iniciado em `2`
 * (8 a 14 dígitos numéricos iniciados em `2`).
 */
export function isScaleBarcode(raw: unknown): boolean {
  return validateGs1Gtin(raw).is_weighable_barcode;
}

/**
 * Retorna `true` se o código informado for um GTIN/EAN GS1 válido de 8, 12, 13 ou 14 dígitos
 * com dígito verificador módulo 10 válido e NÃO iniciado em `2` (não é código de balança).
 */
export function isValidNonScaleGs1Gtin(raw: unknown): boolean {
  const check = validateGs1Gtin(raw);
  return check.valid && check.gtin_valido !== null && !check.is_weighable_barcode;
}

/**
 * Detecta estruturalmente se os textos ou unidade do item indicam embalagem líquida (`ml` / `L`).
 */
export function hasLiquidPackageUnit(
  texts: ReadonlyArray<string | null | undefined>,
  rawUnit?: string | null,
): boolean {
  const unitToken = rawUnit
    ? stripDiacritics(rawUnit).trim().toUpperCase().replace(/\.$/, '')
    : '';
  if (EXPLICIT_LIQUID_RAW_UNITS.has(unitToken)) {
    return true;
  }

  const combined = texts
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    .join(' ');
  if (!combined) {
    return false;
  }

  const upper = stripDiacritics(combined).toUpperCase();
  if (/(?:^|[^0-9])\d+(?:[.,]\d{1,3})?\s*(?:ML|LTS?|LITROS?)(?=$|[^A-Z0-9])/.test(upper)) {
    return true;
  }
  if (/(?:^|[^0-9])\d+(?:[.,]\d{1,3})?\s*L(?=$|[^A-Z0-9])/.test(upper)) {
    return true;
  }
  return false;
}

function hasExplicitSolidMassMeasure(texts: ReadonlyArray<string | null | undefined>): boolean {
  const combined = texts
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    .join(' ');
  if (!combined) return false;
  const upper = stripDiacritics(combined).toUpperCase();
  return /(?:^|[^0-9])\d+(?:[.,]\d{1,3})?\s*(?:G|GR|GRS|KG)(?=$|[^A-Z0-9])/.test(upper);
}

/**
 * Trava de unidade física (`UN` vs `KG`):
 * - Códigos de balança (`isWeighableBarcode` / prefixo `2`) travam em `KG`.
 * - GTIN GS1 válido não-balança (8, 12, 13 ou 14 dígitos) ou unidade comercial `UN` travam em `UN`.
 * - Pesáveis a granel (`KG` sem GTIN GS1 válido) travam em `KG`.
 */
export function resolvePhysicalUnitLock(input: {
  normalizedDescription: string;
  rawUnit?: string | null;
  isWeighableBarcode?: boolean;
  quantidade?: number | null;
  gtin?: unknown;
}): 'UN' | 'KG' {
  if (input.isWeighableBarcode === true || isScaleBarcode(input.gtin)) {
    return 'KG';
  }

  // GTIN/EAN GS1 válido (8, 12, 13 ou 14 dígitos não iniciado em 2) representa embalagem comercial fechada -> UN
  if (isValidNonScaleGs1Gtin(input.gtin)) {
    return 'UN';
  }

  const unitToken = input.rawUnit
    ? stripDiacritics(input.rawUnit).trim().toUpperCase().replace(/\.$/, '')
    : '';
  const isRawKg = COMMERCIAL_WEIGHT_UNITS.has(unitToken);
  const isRawPackagedUnit = COMMERCIAL_PACKAGED_UNITS.has(unitToken);

  if (isRawPackagedUnit) {
    return 'UN';
  }

  const qty =
    typeof input.quantidade === 'number' && Number.isFinite(input.quantidade) && input.quantidade > 0
      ? input.quantidade
      : null;
  const isFractionalQty = qty !== null && Math.abs(qty - Math.round(qty)) > 1e-4;

  const upperDesc = stripDiacritics(input.normalizedDescription || '').toUpperCase();
  const hasFixedPackageMeasure =
    /\b\d+(?:[.,]\d+)?\s*(?:G|GR|GRS|ML|L|LT|LTS)\b/.test(upperDesc) ||
    /\b\d+\s*X\s*\d+(?:[.,]\d+)?\s*(?:G|GR|ML|L|KG)\b/.test(upperDesc) ||
    /\b(?:PCT|PACOTE|CX|CAIXA|BD|BANDEJA|POTE|FRASCO|LATA|GARRAFA|SACHE|TP|UN|UND)\b/.test(
      upperDesc,
    );

  if (isRawKg && isFractionalQty) {
    return 'KG';
  }
  if (hasFixedPackageMeasure && !isFractionalQty) {
    return 'UN';
  }
  if (isRawKg) {
    return 'KG';
  }
  return 'UN';
}

export type ConceptualPriceBasis = 'PER_PACK' | 'PER_WEIGHT' | 'PER_VOLUME' | 'PER_UNIT';

export interface ConceptualPriceBasisInput {
  /** Unidade comercial vinda do cupom fiscal ou documento (ex.: 'UN', 'KG', 'UND', 'PCT', 'CX'). */
  rawUnit?: string | null;
  /** Código de barras / GTIN / EAN bruto ou já validado. */
  gtin?: unknown;
  /** Flag explícita indicando etiqueta de balança (prefixo 2). */
  isWeighableBarcode?: boolean;
  /** Textos estruturais do item (descrição original, normalizada, clean_display_name, tamanho). */
  texts?: ReadonlyArray<string | null | undefined>;
  /** Perfil dimensional opcional do nó correspondente em `product_taxonomy`. */
  taxonomyDimensionalProfile?: {
    price_basis?: string | null;
    unit?: string | null;
  } | null;
  /** Quantidade comercial do cupom fiscal (quando disponível). */
  quantidade?: number | null;
}

export interface ConceptualPriceBasisResult {
  price_basis: ConceptualPriceBasis;
  unidade_efetiva: 'UN' | 'KG';
  is_weighable: boolean;
  has_valid_gs1_gtin: boolean;
  is_scale_barcode: boolean;
  has_liquid_unit: boolean;
  reason: string;
}

/**
 * Regra conceitual geral e centralizada de base dimensional (`PER_PACK` vs. `PER_WEIGHT` vs. `PER_VOLUME`):
 * 1. Só classifica como `PER_WEIGHT` quando o item for vendido a granel / peso variável
 *    (código de balança iniciado em `2` ou unidade comercial `KG` sem GTIN GS1 válido).
 * 2. Quando o item possui GTIN/EAN GS1 válido (8, 12, 13 ou 14 dígitos não iniciado em `2`)
 *    OU unidade comercial `UN` (embalagem fechada), classifica obrigatoriamente como `PER_PACK`
 *    (ou `PER_VOLUME` quando a unidade líquida for `ml`/`L`), mesmo que o texto mencione a
 *    gramatura fixa da embalagem fechada (ex.: `100g`, `150g`, `170g`, `200g`) ou que o nó
 *    genérico da `product_taxonomy` possua `dimensional_profile.price_basis: "PER_WEIGHT"`.
 */
export function resolveConceptualPriceBasis(
  input: ConceptualPriceBasisInput,
): ConceptualPriceBasisResult {
  const scaleBarcode = input.isWeighableBarcode === true || isScaleBarcode(input.gtin);
  const validGtin = !scaleBarcode && isValidNonScaleGs1Gtin(input.gtin);
  const texts = input.texts ?? [];
  const hasLiquid = hasLiquidPackageUnit(texts, input.rawUnit);
  const hasSolidMass = hasExplicitSolidMassMeasure(texts);

  const unitToken = input.rawUnit
    ? stripDiacritics(input.rawUnit).trim().toUpperCase().replace(/\.$/, '')
    : '';
  const isCommercialKg = COMMERCIAL_WEIGHT_UNITS.has(unitToken);
  const isCommercialUn = COMMERCIAL_PACKAGED_UNITS.has(unitToken);

  const taxBasis = (input.taxonomyDimensionalProfile?.price_basis ?? '').trim().toUpperCase();
  const taxUnit = (input.taxonomyDimensionalProfile?.unit ?? '').trim().toUpperCase();
  const taxSaysLiquid =
    !hasSolidMass && (taxBasis === 'PER_VOLUME' || taxUnit === 'L' || taxUnit === 'ML');
  const packagedBasis: 'PER_PACK' | 'PER_VOLUME' =
    hasLiquid || taxSaysLiquid ? 'PER_VOLUME' : 'PER_PACK';

  // 1. Etiqueta de balança (prefixo 2) -> sempre PER_WEIGHT / KG
  if (scaleBarcode) {
    return {
      price_basis: 'PER_WEIGHT',
      unidade_efetiva: 'KG',
      is_weighable: true,
      has_valid_gs1_gtin: false,
      is_scale_barcode: true,
      has_liquid_unit: hasLiquid,
      reason: 'scale_barcode_prefix_2',
    };
  }

  // 2. GTIN GS1 válido não-balança (8, 12, 13 ou 14 dígitos) -> obrigatoriamente PER_PACK ou PER_VOLUME
  if (validGtin) {
    return {
      price_basis: packagedBasis,
      unidade_efetiva: 'UN',
      is_weighable: false,
      has_valid_gs1_gtin: true,
      is_scale_barcode: false,
      has_liquid_unit: hasLiquid || taxSaysLiquid,
      reason: packagedBasis === 'PER_VOLUME' ? 'valid_gs1_gtin_liquid' : 'valid_gs1_gtin_closed_pack',
    };
  }

  // 3. Unidade comercial UN / embalagem fechada no cupom -> obrigatoriamente PER_PACK ou PER_VOLUME
  if (isCommercialUn) {
    return {
      price_basis: packagedBasis,
      unidade_efetiva: 'UN',
      is_weighable: false,
      has_valid_gs1_gtin: false,
      is_scale_barcode: false,
      has_liquid_unit: hasLiquid || taxSaysLiquid,
      reason: packagedBasis === 'PER_VOLUME' ? 'commercial_unit_un_liquid' : 'commercial_unit_un_closed_pack',
    };
  }

  // 4. Unidade comercial KG (sem GTIN GS1 válido) -> PER_WEIGHT / KG
  if (isCommercialKg) {
    return {
      price_basis: 'PER_WEIGHT',
      unidade_efetiva: 'KG',
      is_weighable: true,
      has_valid_gs1_gtin: false,
      is_scale_barcode: false,
      has_liquid_unit: hasLiquid,
      reason: 'commercial_unit_kg_bulk',
    };
  }

  // 5. Fallback estrutural quando não há unidade comercial nem GTIN
  const combinedText = (input.texts ?? [])
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    .join(' ');
  const foldedText = stripDiacritics(combinedText).toLowerCase();

  if (/\b(?:a granel|granel|pesavel|padaria a granel|kg balanca)\b/.test(foldedText)) {
    return {
      price_basis: 'PER_WEIGHT',
      unidade_efetiva: 'KG',
      is_weighable: true,
      has_valid_gs1_gtin: false,
      is_scale_barcode: false,
      has_liquid_unit: hasLiquid,
      reason: 'explicit_bulk_text_signal',
    };
  }

  const upperText = stripDiacritics(combinedText).toUpperCase();
  const hasClosedPackTextSignal =
    /(?:^|[^0-9])\d+(?:[.,]\d{1,3})?\s*(?:ML|GR|G|KG|LT)(?=$|[^A-Z0-9]|[A-Z]{2,})/.test(upperText) ||
    /(?:^|[^0-9])\d+(?:[.,]\d{1,3})?\s*L(?=$|[^A-Z0-9])/.test(upperText) ||
    /\bC\s*\/\s*\d{1,3}\b/.test(upperText) ||
    /\b(?:CONGELAD|EMBALAD|PCT|PACOTE|BANDEJA|LATA|VIDRO|POTE|CX|CAIXA|TP|TETRA\s*PAK|GARRAFA|FRASCO|SACHE|TUBO)\b/.test(
      upperText,
    );

  if (hasClosedPackTextSignal) {
    return {
      price_basis: packagedBasis,
      unidade_efetiva: 'UN',
      is_weighable: false,
      has_valid_gs1_gtin: false,
      is_scale_barcode: false,
      has_liquid_unit: hasLiquid || taxSaysLiquid,
      reason: 'closed_package_measure_signal',
    };
  }

  if (taxBasis === 'PER_WEIGHT' || taxUnit === 'KG') {
    return {
      price_basis: 'PER_WEIGHT',
      unidade_efetiva: 'KG',
      is_weighable: true,
      has_valid_gs1_gtin: false,
      is_scale_barcode: false,
      has_liquid_unit: false,
      reason: 'taxonomy_fallback_per_weight',
    };
  }

  if (taxBasis === 'PER_VOLUME' || hasLiquid) {
    return {
      price_basis: 'PER_VOLUME',
      unidade_efetiva: 'UN',
      is_weighable: false,
      has_valid_gs1_gtin: false,
      is_scale_barcode: false,
      has_liquid_unit: true,
      reason: 'taxonomy_or_liquid_per_volume',
    };
  }

  if (taxBasis === 'PER_UNIT') {
    return {
      price_basis: 'PER_UNIT',
      unidade_efetiva: 'UN',
      is_weighable: false,
      has_valid_gs1_gtin: false,
      is_scale_barcode: false,
      has_liquid_unit: false,
      reason: 'taxonomy_fallback_per_unit',
    };
  }

  return {
    price_basis: 'PER_PACK',
    unidade_efetiva: 'UN',
    is_weighable: false,
    has_valid_gs1_gtin: false,
    is_scale_barcode: false,
    has_liquid_unit: false,
    reason: 'default_per_pack',
  };
}

const DEPARA_STOP_WORDS = new Set<string>([
  'de',
  'da',
  'do',
  'das',
  'dos',
  'com',
  'sem',
  'em',
  'para',
  'por',
  'a',
  'o',
  'e',
  'c',
  'un',
  'und',
  'unid',
  'pct',
  'cx',
  'bd',
  'tp',
  'lt',
  'kg',
  'gr',
  'g',
  'ml',
  'l',
]);

export interface BrandAndMeasureSignature {
  normalizedText: string;
  brandTokens: string[];
  meaningfulTokens: string[];
  measureKey: string | null;
  measureValueBase: number | null;
  measureDimension: 'mass' | 'volume' | 'unit' | null;
}

/**
 * Extrai tokens de marca/produto e gramatura/volume normalizados em unidade base
 * (`GR` ou `ML`) para casamento rigoroso na tabela `supermarket_depara` (Passo C).
 */
export function extractBrandAndMeasureTokens(
  description: string,
  explicitBrand?: string | null,
): BrandAndMeasureSignature {
  const normalizedText = stripDiacritics(description || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

  const packaging = extractPackagingInfo(normalizeReceiptText(description || ''));
  let measureValueBase: number | null = null;
  let measureDimension: 'mass' | 'volume' | 'unit' | null = null;
  let measureKey: string | null = null;

  if (
    packaging.multipack.total_normalized_quantity !== undefined &&
    packaging.multipack.base_unit &&
    packaging.multipack.base_unit !== 'UN'
  ) {
    measureValueBase = packaging.multipack.total_normalized_quantity;
    measureDimension = packaging.multipack.base_unit === 'GR' ? 'mass' : 'volume';
    measureKey = `${Math.round(measureValueBase)}${packaging.multipack.base_unit.toLowerCase()}`;
  } else if (packaging.peso_ou_volume_unitario !== undefined) {
    const unit = packaging.unidade;
    if (unit === 'KG' || unit === 'GR') {
      measureValueBase =
        unit === 'KG' ? packaging.peso_ou_volume_unitario * 1000 : packaging.peso_ou_volume_unitario;
      measureDimension = 'mass';
      measureKey = `${Math.round(measureValueBase)}gr`;
    } else if (unit === 'L' || unit === 'ML') {
      measureValueBase =
        unit === 'L' ? packaging.peso_ou_volume_unitario * 1000 : packaging.peso_ou_volume_unitario;
      measureDimension = 'volume';
      measureKey = `${Math.round(measureValueBase)}ml`;
    }
  }

  const brandTokens = explicitBrand
    ? stripDiacritics(explicitBrand)
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 2 && !DEPARA_STOP_WORDS.has(t) && !/^\d+$/.test(t))
    : [];

  // Remove tokens de medida do texto para extrair palavras de produto/marca
  const withoutMeasures = normalizedText.replace(
    /\b\d+(?:[.,]\d+)?\s*(?:kg|grs?|g|ml|lts?|l)\b/gi,
    ' ',
  );
  const meaningfulTokens = Array.from(
    new Set(
      withoutMeasures
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 2 && !DEPARA_STOP_WORDS.has(t) && !/^\d+$/.test(t)),
    ),
  );

  return {
    normalizedText,
    brandTokens: Array.from(new Set(brandTokens)),
    meaningfulTokens,
    measureKey,
    measureValueBase,
    measureDimension,
  };
}

/**
 * Valida se um item de cupom sem GTIN corresponde com segurança a um registro de
 * `supermarket_depara` (Passo C), exigindo obrigatoriamente:
 * 1. Compatibilidade de família (sem cross-link proibido);
 * 2. Gramatura/volume compatível (mesma dimensão e valor em unidade base dentro de 1%);
 * 3. Casamento de marca (quando informada) + sobreposição sólida de tokens de produto.
 */
export function matchesDeparaBrandAndMeasure(
  receipt: { description: string; marca?: string | null },
  candidate: { description?: string | null; marca?: string | null; tamanho?: string | null },
): boolean {
  const candidateCombined = [candidate.description ?? '', candidate.marca ?? '', candidate.tamanho ?? '']
    .filter((p) => p.trim().length > 0)
    .join(' ');
  if (candidateCombined.trim().length === 0) {
    return false;
  }

  const familyCheck = areDescriptionsFamilyCompatible(receipt.description, candidateCombined);
  if (!familyCheck.compatible) {
    return false;
  }

  const receiptSig = extractBrandAndMeasureTokens(receipt.description, receipt.marca);
  const candSig = extractBrandAndMeasureTokens(candidateCombined, candidate.marca);

  // Exige gramatura/volume presente em ambos e equivalente (ex.: 240g === 240 g === 0,24kg)
  if (
    receiptSig.measureValueBase === null ||
    candSig.measureValueBase === null ||
    receiptSig.measureDimension !== candSig.measureDimension
  ) {
    return false;
  }
  const diffRatio =
    Math.abs(receiptSig.measureValueBase - candSig.measureValueBase) /
    Math.max(receiptSig.measureValueBase, candSig.measureValueBase, 1);
  if (diffRatio > 0.01) {
    return false;
  }

  // Exige marca compatível
  const receiptAllTokens = new Set([...receiptSig.meaningfulTokens, ...receiptSig.brandTokens]);
  const candAllTokens = new Set([...candSig.meaningfulTokens, ...candSig.brandTokens]);

  if (candSig.brandTokens.length > 0) {
    const brandMatched = candSig.brandTokens.every((bt) => receiptAllTokens.has(bt));
    if (!brandMatched) {
      return false;
    }
  } else if (receiptSig.brandTokens.length > 0) {
    const brandMatched = receiptSig.brandTokens.every((bt) => candAllTokens.has(bt));
    if (!brandMatched) {
      return false;
    }
  }

  // Exige sobreposição consistente dos tokens descritivos (>= 2 tokens ou >= 60% do menor conjunto)
  let shared = 0;
  for (const token of receiptSig.meaningfulTokens) {
    if (candAllTokens.has(token)) {
      shared += 1;
    }
  }
  const minCount = Math.min(receiptSig.meaningfulTokens.length, candSig.meaningfulTokens.length);
  if (minCount === 0) {
    return false;
  }
  const minRequired = minCount === 1 ? 1 : Math.max(2, Math.ceil(minCount * 0.6));
  return shared >= minRequired;
}

export interface CanonicalIdentitySignature {
  canonicalEan: string | null;
  compactSignature: string;
  assinaturaCompacta: string;
  identityKey: string;
}

/**
 * Resolve a identidade canônica única de um produto priorizando EAN/GTIN GS1 válido
 * (8, 12, 13 ou 14 dígitos + módulo 10, preservando zeros à esquerda) sobre a
 * assinatura normalizada da descrição.
 */
export function buildCanonicalIdentitySignature(input: {
  ean?: unknown;
  gtin?: unknown;
  barcode?: unknown;
  normalizedDescription?: string | null;
  rawDescription?: string | null;
  isWeighable?: boolean;
  priceBasis?: string | null;
  unit?: string | null;
}): CanonicalIdentitySignature {
  const canonicalEan =
    validateGs1Gtin(input.gtin).gtin_valido ??
    validateGs1Gtin(input.ean).gtin_valido ??
    validateGs1Gtin(input.barcode).gtin_valido ??
    extractCanonicalEan(input.gtin) ??
    extractCanonicalEan(input.ean) ??
    extractCanonicalEan(input.barcode);

  const normalized =
    typeof input.normalizedDescription === 'string' && input.normalizedDescription.trim().length > 0
      ? input.normalizedDescription.trim()
      : typeof input.rawDescription === 'string' && input.rawDescription.trim().length > 0
        ? ingestReceiptItem({ descricao_raw: input.rawDescription }).descricao_normalizada_salva
        : '';

  const weighable =
    input.isWeighable === true ||
    (typeof input.priceBasis === 'string' && input.priceBasis.trim().toUpperCase() === 'PER_WEIGHT') ||
    (typeof input.unit === 'string' && input.unit.trim().toUpperCase() === 'KG') ||
    isWeighableInternalBarcode(input.gtin) ||
    isWeighableInternalBarcode(input.ean) ||
    isWeighableInternalBarcode(input.barcode);

  const sourceForSignature =
    normalized || (typeof input.rawDescription === 'string' ? input.rawDescription : '');
  const compactSignature = buildCompactDescriptionKey(normalized);
  const assinaturaCompacta =
    !canonicalEan && weighable
      ? buildWeighableCompactSignature(sourceForSignature)
      : buildAlphanumericCompactSignature(sourceForSignature);
  const identityKey = canonicalEan
    ? `ean:${canonicalEan}`
    : assinaturaCompacta
      ? `sig:${assinaturaCompacta}`
      : 'sig:empty';

  return {
    canonicalEan,
    compactSignature,
    assinaturaCompacta,
    identityKey,
  };
}

const GENERIC_STORE_PLACEHOLDER_SET = new Set<string>([
  'ESTABELECIMENTO',
  'ESTABELECIMENTO DESCONHECIDO',
  'ESTABELECIMENTO NAO IDENTIFICADO',
  'MERCADO',
  'SUPERMERCADO',
  'LOJA',
  'COMERCIO',
  'VAREJO',
  'EMITENTE',
  'DESCONHECIDO',
  'NAO IDENTIFICADO',
  'NAO INFORMADO',
  'SEM NOME',
  'OUTRO',
  'OUTROS',
  'N A',
  'NA',
  'CUPOM FISCAL',
  'CUPOM FISCAL PROCESSANDO',
  'NOTA FISCAL',
  'NOTA FISCAL PROCESSANDO',
  'NFCE',
  'NFE',
  'PROCESSANDO',
  'CARREGANDO',
  'AGUARDANDO',
]);

/**
 * Identifica placeholders genéricos de nome de estabelecimento (ex.: "Estabelecimento",
 * "Mercado", "Desconhecido", "N/A", "Cupom Fiscal (processando...)", variações de
 * "processando" / "cupom fiscal") que não representam a razão social/nome fantasia real
 * do emitente e devem ser substituídos quando a SEFAZ/Infosimples/XML fornecer o emitente oficial.
 */
export function isGenericStorePlaceholder(rawName: unknown): boolean {
  if (typeof rawName !== 'string') return true;
  const trimmed = rawName.replace(/\s+/g, ' ').trim();
  if (!trimmed) return true;
  const normalized = stripDiacritics(trimmed)
    .toUpperCase()
    .replace(/[^A-Z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized || normalized.length < 2) return true;
  if (GENERIC_STORE_PLACEHOLDER_SET.has(normalized)) return true;
  if (/\b(?:PROCESSANDO|CARREGANDO|AGUARDANDO|PENDENTE)\b/.test(normalized)) return true;
  if (/^(?:CUPOM|NOTA)\s+FISCAL(?:\s+(?:ELETRONIC[AO]|DO\s+CONSUMIDOR|NFCE?|NFE?))?$/.test(normalized)) {
    return true;
  }
  return false;
}

function parsePositiveDecimalLike(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 100) / 100 : null;
  }
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^R\$\s*/i, '').replace(/\s+/g, '');
  if (!cleaned) return null;
  let normalized = cleaned;
  if (normalized.includes(',') && normalized.includes('.')) {
    normalized = normalized.replace(/\./g, '').replace(',', '.');
  } else if (normalized.includes(',')) {
    normalized = normalized.replace(',', '.');
  }
  const num = Number(normalized);
  return Number.isFinite(num) && num > 0 ? Math.round(num * 100) / 100 : null;
}

/**
 * Extrai com segurança o valor fiscal `vNF` de uma URL de NFC-e (query param `?vNF=` / `&vNF=`
 * ou 5º campo do parâmetro `p=` em contingência offline `chave|versao|amb|dia|vNF|...`).
 */
export function extractVnfFromNfceUrl(rawUrl: unknown): number | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    const directVnf =
      parsed.searchParams.get('vNF') ??
      parsed.searchParams.get('vnf') ??
      parsed.searchParams.get('VNF');
    const directNum = parsePositiveDecimalLike(directVnf);
    if (directNum !== null) return directNum;

    const pParam = parsed.searchParams.get('p');
    if (pParam && pParam.includes('|')) {
      const parts = pParam.split('|');
      // Layout NFC-e QR v2 em contingência: chave|versao|tpAmb|cDest/dia|vNF|digVal|cIdToken|hash
      if (parts.length >= 6) {
        const contingencyVnf = parsePositiveDecimalLike(parts[4]);
        if (contingencyVnf !== null) return contingencyVnf;
      }
    }
  } catch {
    // Fallback regex caso a URL tenha caracteres não escapados
  }

  const regexMatch = trimmed.match(/(?:[?&]|^)vNF=([0-9.,]+)/i);
  if (regexMatch?.[1]) {
    return parsePositiveDecimalLike(regexMatch[1]);
  }
  return null;
}

/**
 * Resolve com segurança o valor total da compra quando o documento/consulta chegar com
 * `valorTotal <= 0` ou ausente:
 * 1) Preserva `currentTotal` quando `> 0`;
 * 2) Soma os valores líquidos dos itens (`valorLiquido ?? valor_liquido ?? preco_liquido ?? valorTotal ?? valor_total ?? vProd`);
 * 3) Como último fallback, extrai `vNF` da `urlNFCe` quando disponível.
 */
export function resolveSafePurchaseValorTotal(params: {
  currentTotal?: unknown;
  items?: ReadonlyArray<Record<string, unknown>>;
  urlNfce?: unknown;
}): { value: number | null; source: 'existing' | 'items_sum' | 'url_vnf' | 'none' } {
  const existing = parsePositiveDecimalLike(params.currentTotal);
  if (existing !== null) {
    return { value: existing, source: 'existing' };
  }

  if (Array.isArray(params.items) && params.items.length > 0) {
    let sum = 0;
    let counted = 0;
    for (const item of params.items) {
      if (!item || typeof item !== 'object') continue;
      const itemVal =
        parsePositiveDecimalLike(item.valorLiquido) ??
        parsePositiveDecimalLike(item.valor_liquido) ??
        parsePositiveDecimalLike(item.preco_liquido) ??
        parsePositiveDecimalLike(item.ultimo_preco_liquido) ??
        parsePositiveDecimalLike(item.valorTotal) ??
        parsePositiveDecimalLike(item.valor_total) ??
        parsePositiveDecimalLike(item.totalPrice) ??
        parsePositiveDecimalLike(item.total_price) ??
        parsePositiveDecimalLike(item.vProd);
      if (itemVal !== null) {
        sum += itemVal;
        counted += 1;
      }
    }
    const roundedSum = Math.round(sum * 100) / 100;
    if (counted > 0 && roundedSum > 0) {
      return { value: roundedSum, source: 'items_sum' };
    }
  }

  const fromUrl = extractVnfFromNfceUrl(params.urlNfce);
  if (fromUrl !== null) {
    return { value: fromUrl, source: 'url_vnf' };
  }

  return { value: null, source: 'none' };
}

/**
 * Normaliza o nome da rede de supermercado antes de gravar `supermarket_depara` e `compras`:
 * - `M5-BROOKLIN`, `SUPERMERCADOS MAMBO LTDA` ou qualquer variação com `MAMBO` -> `Mambo`
 * - Variações de `PAO DE ACUCAR` / `CBD` / `COMPANHIA BRASILEIRA DE DISTRIBUICAO` / `GPA` -> `Pão de Açúcar`
 * - `ST MARCHE` / `ST. MARCHE` / `SAINT MARCHE` -> `St. Marche`
 * - `NATURAL DA TERRA` / `HORTIFRUTI` -> `Natural da Terra`
 */
export function normalizarSupermercado(rawName: unknown): string {
  if (typeof rawName !== 'string') return '';
  const trimmed = rawName.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';

  const upper = stripDiacritics(trimmed)
    .toUpperCase()
    .replace(/[^A-Z0-9\s.-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (/\bMAMBO\b|MAMBO|\bM5[\s-]*BROOKLIN\b|\bM5\b.*\bBROOKLIN\b/.test(upper)) {
    return 'Mambo';
  }
  if (
    /PAO\s*DE\s*ACUCAR|\bCBD\b|(?:COMPANHIA|CIA\.?)\s+BRASILEIRA\s+DE\s+DISTRIBUICAO|\bCIA\s+BRAS\s+DIST\b|\bGPA\b/.test(
      upper,
    )
  ) {
    return 'Pão de Açúcar';
  }
  if (/\bST\.?\s*MARCHE\b|\bSAINT\s+MARCHE\b|\bSUPERMERCADO\s+MARCHE\b|\bMARCHE\b/.test(upper)) {
    return 'St. Marche';
  }
  if (/NATURAL\s+DA\s+TERRA|\bHORTIFRUTI\b/.test(upper)) {
    return 'Natural da Terra';
  }

  return trimmed;
}

const BRAZILIAN_UF_CODES = new Set([
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO',
  'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI',
  'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO',
]);

/**
 * Identifica conceitualmente se o nome do emitente corresponde a uma razão social
 * jurídica/extensa (ex.: termina em `S.A`, `S/A`, `LTDA`, `EIRELI` ou contém termos
 * societários extensos como `CIA BRASILEIRA DE DISTRIBUICAO`, `COMERCIO VAREJISTA`,
 * `REDE INTEGRADA DE LOJAS`), candidata a ser substituída por um nome fantasia amigável.
 */
export function isLegalCorporateRazaoSocial(rawName: unknown): boolean {
  if (typeof rawName !== 'string') return false;
  const trimmed = rawName.replace(/\s+/g, ' ').trim();
  if (!trimmed) return false;
  const upper = stripDiacritics(trimmed)
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();

  if (/(?:^|\s)(?:S\.?\s*A\.?|S\/A|LTDA\.?|EIRELI|LIMITADA|MEI|EPP)\s*$/.test(upper)) {
    return true;
  }

  const wordCount = upper.split(/\s+/).filter(Boolean).length;
  if (
    wordCount >= 4 &&
    /\b(?:COMPANHIA|CIA\.?|COMERCIO|COMERCIAL|DISTRIBUIDORA|DISTRIBUICAO|SUPERMERCADOS|HIPERMERCADOS|REDE\s+INTEGRADA|LOJAS\s+DE\s+CONVENIENCIA|EMPREENDIMENTOS|PARTICIPACOES|VAREJISTA|ATACADISTA)\b/.test(
      upper,
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Identifica conceitualmente nomes fantasia que representam apenas código de filial,
 * prefixo de UF + bairro abreviado + número de loja (ex.: `SP CH ST ANTONIO 3`,
 * `FILIAL 04`, `LJ 12 CENTRO`), sem carregar o nome comercial da bandeira.
 */
export function isBranchOnlyStoreFantasia(rawName: unknown): boolean {
  if (typeof rawName !== 'string') return false;
  const trimmed = rawName.replace(/\s+/g, ' ').trim();
  if (!trimmed) return true;
  const upper = stripDiacritics(trimmed)
    .toUpperCase()
    .replace(/[^A-Z0-9\s/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!upper) return true;

  if (/^(?:FILIAL|LOJA|UNIDADE|LJ|FL|CD|MATRIZ|POSTO)\s*[-/#]?\s*\d+/.test(upper)) {
    return true;
  }

  const tokens = upper.split(/\s+/).filter(Boolean);
  // Padrão estrutural: "<UF> <ABREV...> <NUM_FILIAL>" (ex.: "SP CH ST ANTONIO 3")
  if (
    tokens.length >= 3 &&
    BRAZILIAN_UF_CODES.has(tokens[0]!) &&
    /^\d{1,4}$/.test(tokens[tokens.length - 1]!)
  ) {
    return true;
  }

  // Apenas números ou códigos curtos sem palavra legível
  if (tokens.every((t) => /^\d+$/.test(t) || t.length <= 2)) {
    return true;
  }

  return false;
}

/**
 * Limpa conceitualmente ruídos estruturais de nome de loja:
 * - Remove prefixos numéricos de código de franquia/filial (4+ dígitos no início, ex.: `1109498 NOME LOJA` -> `NOME LOJA`);
 * - Quando `stripLegalSuffix: true`, remove sufixos jurídicos finais (`S.A.`, `S/A`, `LTDA`, `EIRELI`, `LIMITADA`).
 */
export function cleanFriendlyStoreName(
  rawName: unknown,
  options?: { stripLegalSuffix?: boolean },
): string {
  if (typeof rawName !== 'string') return '';
  let cleaned = rawName.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';

  // Remove prefixo numérico longo de código interno de loja/franquia quando seguido por letras
  const strippedLeadingCode = cleaned.replace(/^\d{4,}\s*[-–—]?\s*(?=[A-Za-zÀ-ÿ])/, '').trim();
  if (strippedLeadingCode.length >= 2) {
    cleaned = strippedLeadingCode;
  }

  if (options?.stripLegalSuffix) {
    const strippedSuffix = cleaned
      .replace(/(?:,|\s)+(?:S\.?\s*A\.?|S\/A|LTDA\.?|EIRELI|LIMITADA)\s*$/i, '')
      .trim();
    if (strippedSuffix.length >= 2) {
      cleaned = strippedSuffix;
    }
  }

  return cleaned;
}

export interface FriendlyEmitterResolution {
  displayName: string | null;
  shouldReplaceCurrent: boolean;
}

/**
 * Prioriza conceitualmente o nome amigável do emitente para exibição no app:
 * 1. Se `nomeFantasia`, `razaoSocial` ou `currentName` normalizar para uma rede canônica
 *    conhecida via `normalizarSupermercado`, prioriza essa forma normalizada;
 * 2. Se `nomeFantasia` for válido e não for apenas código de filial/UF+número, limpa
 *    eventual prefixo numérico interno e o prioriza sobre razões sociais extensas/jurídicas;
 * 3. Caso `nomeFantasia` seja apenas código de filial ou ausente, limpa o sufixo jurídico
 *    (`S.A.`, `LTDA`) de uma razão social concisa;
 * 4. Marca `shouldReplaceCurrent: true` quando `currentName` é ausente, placeholder genérico
 *    ou razão social jurídica extensa substituível por um rótulo mais amigável.
 */
export function resolveFriendlyEmitterName(params: {
  currentName?: string | null;
  nomeFantasia?: string | null;
  razaoSocial?: string | null;
}): FriendlyEmitterResolution {
  const currentRaw =
    typeof params.currentName === 'string' ? params.currentName.replace(/\s+/g, ' ').trim() : '';
  const fantasiaRaw =
    typeof params.nomeFantasia === 'string' ? params.nomeFantasia.replace(/\s+/g, ' ').trim() : '';
  const razaoRaw =
    typeof params.razaoSocial === 'string' ? params.razaoSocial.replace(/\s+/g, ' ').trim() : '';

  const validFantasia = fantasiaRaw && !isGenericStorePlaceholder(fantasiaRaw) ? fantasiaRaw : '';
  const validRazao = razaoRaw && !isGenericStorePlaceholder(razaoRaw) ? razaoRaw : '';
  const currentIsPlaceholder = !currentRaw || isGenericStorePlaceholder(currentRaw);

  // 1) Verifica se algum dos campos normaliza para uma rede canônica (diferente do texto bruto)
  for (const candidate of [validFantasia, validRazao, currentIsPlaceholder ? '' : currentRaw]) {
    if (!candidate) continue;
    const normalized = normalizarSupermercado(candidate);
    if (normalized && normalized !== candidate) {
      return {
        displayName: normalized,
        shouldReplaceCurrent: currentIsPlaceholder || currentRaw !== normalized,
      };
    }
  }

  // 2) Escolhe o melhor rótulo amigável entre nomeFantasia e razaoSocial
  let chosen: string | null = null;
  const cleanedFantasia = validFantasia ? cleanFriendlyStoreName(validFantasia) : '';
  const fantasiaIsBranchOnly = cleanedFantasia ? isBranchOnlyStoreFantasia(cleanedFantasia) : true;
  const cleanedRazao = validRazao
    ? cleanFriendlyStoreName(validRazao, { stripLegalSuffix: true })
    : '';

  if (cleanedFantasia && !fantasiaIsBranchOnly) {
    chosen = cleanedFantasia;
  } else if (cleanedRazao && !isLegalCorporateRazaoSocial(cleanedRazao)) {
    chosen = cleanedRazao;
  } else if (cleanedFantasia) {
    chosen = cleanedFantasia;
  } else if (cleanedRazao) {
    chosen = cleanedRazao;
  }

  if (!chosen) {
    return {
      displayName: currentIsPlaceholder ? null : currentRaw,
      shouldReplaceCurrent: false,
    };
  }

  if (currentIsPlaceholder) {
    return { displayName: chosen, shouldReplaceCurrent: true };
  }

  // Substitui `currentRaw` se ele for uma razão social jurídica/extensa e o escolhido for mais amigável/conciso
  const currentIsLegal = isLegalCorporateRazaoSocial(currentRaw);
  const chosenDiffers = chosen.toLowerCase() !== currentRaw.toLowerCase();
  const shouldReplaceCurrent = currentIsLegal && chosenDiffers;

  return {
    displayName: shouldReplaceCurrent ? chosen : currentRaw,
    shouldReplaceCurrent,
  };
}

/**
 * Converte o nome normalizado da rede em slug estável em minúsculas ASCII (`mambo`, `pao_de_acucar`, `st_marche`, `natural_da_terra`).
 */
export function slugifySupermercadoRede(rawName: unknown): string {
  const normalized = normalizarSupermercado(rawName);
  const slug = stripDiacritics(normalized)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return slug || 'mercado';
}

/**
 * Gera chave determinística `{rede_slug}__{assinatura_compacta}` para `supermarket_depara`,
 * removendo `/`, espaços, pontuação e acentos (evitando duplicatas como `LAR GENG` vs `LAR/GENG`).
 */
export function buildSupermarketDeparaDocId(
  supermercadoRaw: unknown,
  descricaoRaw: unknown,
): string {
  const redeSlug = slugifySupermercadoRede(supermercadoRaw);
  const assinatura =
    buildAlphanumericCompactSignature(typeof descricaoRaw === 'string' ? descricaoRaw : '') ||
    'item';
  return `${redeSlug}__${assinatura.slice(0, 120)}`;
}



