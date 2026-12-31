import type { MeasureUnit } from '../types/index.ts';
import { stripDiacritics } from './ingestion.ts';

export type ElementaryUnitLabel = 'unidade' | 'dose' | 'kg' | 'L';

export interface NormalizedQuantityParams {
  unidadeFiscal: string;
  descricao: string;
  quantidadeFiscal: number;
  valorUnitario?: number;
  valorTotal?: number;
}

export interface NormalizedQuantityResult {
  unidade_efetiva: MeasureUnit;
  quantidade_normalizada: number;
  is_weighable_kg: boolean;
  trava_anti_fracao_aplicada: boolean;
  preco_unitario_efetivo?: number;
  motivo?: string;
}

export interface SymmetricSavingsResult {
  comparison_mode: 'pack_to_pack' | 'elementary_unit';
  unit_label: ElementaryUnitLabel;
  historical_pack_units: number;
  market_pack_units: number;
  historical_comparable_price: number;
  market_comparable_price: number;
  historical_unit_price: number;
  market_unit_price: number;
  savings_per_unit: number;
  savings_amount: number;
  variation_amount: number;
  variation_percent: number;
  is_cheaper_in_market: boolean;
}

const WEIGHABLE_FISCAL_UNITS: ReadonlySet<string> = new Set([
  'KG',
  'KILO',
  'QUILO',
  'GR',
  'G',
  'GRS',
  'GRAMA',
  'GRAMAS',
]);

/**
 * Indicadores explícitos de venda a granel ou peso variável em balança.
 */
const EXPLICIT_BULK_PATTERN =
  /\b(?:A\s+GRANEL|GRANEL|PESAVEL|PESO\s+VARIAVEL|BALANCA|A\s+VACUO|VACUO)\b/;

/**
 * Gramatura fixa estampada em rótulo/embalagem fechada (ex.: "115G", "500G", "450GR").
 */
const STAMPED_GRAM_WEIGHT_PATTERN = /\b\d+(?:[.,]\d+)?\s*(?:G|GR|GRS)\b/;

/**
 * Volume estampado em embalagem fechada (ex.: "350ML", "1,5L", "2LT").
 */
const STAMPED_VOLUME_PATTERN = /\b\d+(?:[.,]\d+)?\s*(?:ML|L|LT|LTS)\b/;

/**
 * Embalagem fechada de peso fixo em KG (ex.: "PCT 5KG", "PACOTE 1KG", "5KG").
 */
const CLOSED_KG_PACK_PATTERN =
  /\b(?:PCT|PACOTE|FARDO|CAIXA|CX|SACO|POTE|LATA|SACHE|EMB|EMBALAGEM)\s*\d+(?:[.,]\d+)?\s*KG\b|\b\d+(?:[.,]\d+)?\s*KG\s*(?:PCT|PACOTE|FARDO|CAIXA|CX|SACO)\b/;

function normalizeZero(value: number): number {
  return Object.is(value, -0) || value === 0 ? 0 : value;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return normalizeZero(Math.round((value + Number.EPSILON) * factor) / factor);
}

function normalizeFiscalUnitToken(unidadeFiscal: string): string {
  return stripDiacritics(unidadeFiscal).trim().toUpperCase().replace(/\.$/, '');
}

function mapToMeasureUnit(unidadeFiscal: string): MeasureUnit {
  const token = normalizeFiscalUnitToken(unidadeFiscal);
  if (token === 'KG' || token === 'KILO' || token === 'QUILO') return 'KG';
  if (token === 'G' || token === 'GR' || token === 'GRS' || token === 'GRAMA' || token === 'GRAMAS') {
    return 'GR';
  }
  if (token === 'L' || token === 'LT' || token === 'LTS' || token === 'LITRO' || token === 'LITROS') {
    return 'L';
  }
  if (token === 'ML' || token === 'MLS') return 'ML';
  return 'UN';
}

/**
 * Valida se o item é realmente vendido a granel / pesável ('KG'/'GR').
 * Se contiver gramatura fixa estampada no rótulo/pacote fechado (ex.: "115G", "500G", "450G")
 * ou volume fechado sem indicação explícita de granel, retorna false.
 */
export function isTrueWeighableKg(unidadeFiscal: string, descricao: string): boolean {
  const unitToken = normalizeFiscalUnitToken(unidadeFiscal);
  if (!WEIGHABLE_FISCAL_UNITS.has(unitToken)) {
    return false;
  }

  const descUpper = stripDiacritics(descricao).toUpperCase().replace(/\s+/g, ' ').trim();
  if (descUpper.length === 0) {
    return true;
  }

  const hasExplicitBulk = EXPLICIT_BULK_PATTERN.test(descUpper);

  if (STAMPED_VOLUME_PATTERN.test(descUpper) && !hasExplicitBulk) {
    return false;
  }

  if (STAMPED_GRAM_WEIGHT_PATTERN.test(descUpper) && !hasExplicitBulk) {
    return false;
  }

  if (CLOSED_KG_PACK_PATTERN.test(descUpper) && !hasExplicitBulk) {
    return false;
  }

  return true;
}

/**
 * Normaliza a quantidade e a unidade efetiva de um item de cupom fiscal.
 *
 * Trava anti-batata 115g: quando o item NÃO é genuinamente granel/pesável,
 * normaliza a unidade para 'UN' inteira (mínimo 1), impedindo multiplicar uma
 * fração de peso (ex.: 0.115 kg) pelo preço de um pacote fechado.
 */
export function calculateNormalizedQuantity(
  params: NormalizedQuantityParams,
): NormalizedQuantityResult {
  const { unidadeFiscal, descricao, quantidadeFiscal, valorUnitario, valorTotal } = params;

  if (!Number.isFinite(quantidadeFiscal) || quantidadeFiscal <= 0) {
    throw new RangeError('quantidadeFiscal deve ser um número finito maior que zero.');
  }

  const weighable = isTrueWeighableKg(unidadeFiscal, descricao);

  if (weighable) {
    const unidadeEfetiva = mapToMeasureUnit(unidadeFiscal);
    const quantidadeNormalizada = roundTo(quantidadeFiscal, 4);

    let precoUnitarioEfetivo: number | undefined;
    if (typeof valorUnitario === 'number' && Number.isFinite(valorUnitario) && valorUnitario >= 0) {
      precoUnitarioEfetivo = roundTo(valorUnitario, 2);
    } else if (typeof valorTotal === 'number' && Number.isFinite(valorTotal) && valorTotal >= 0) {
      precoUnitarioEfetivo = roundTo(valorTotal / quantidadeNormalizada, 2);
    }

    return {
      unidade_efetiva: unidadeEfetiva,
      quantidade_normalizada: quantidadeNormalizada,
      is_weighable_kg: true,
      trava_anti_fracao_aplicada: false,
      preco_unitario_efetivo: precoUnitarioEfetivo,
    };
  }

  // Não é pesável a granel: aplica trava para unidade inteira ('UN').
  const fiscalUnitToken = normalizeFiscalUnitToken(unidadeFiscal);
  const wasMisclassifiedAsWeight = WEIGHABLE_FISCAL_UNITS.has(fiscalUnitToken);
  const isFractional = !Number.isInteger(quantidadeFiscal);

  let normalizedUnits = Math.max(1, Math.round(quantidadeFiscal));

  // Se houver valorTotal e valorUnitario consistentes com múltiplos pacotes inteiros
  // (ex.: 2 pacotes de 115g somando 0.230 kg), respeita a razão inteira real.
  if (
    isFractional &&
    typeof valorTotal === 'number' &&
    typeof valorUnitario === 'number' &&
    Number.isFinite(valorTotal) &&
    Number.isFinite(valorUnitario) &&
    valorUnitario > 0 &&
    valorTotal >= valorUnitario
  ) {
    const inferredRatio = valorTotal / valorUnitario;
    const roundedRatio = Math.round(inferredRatio);
    if (roundedRatio >= 1 && Math.abs(inferredRatio - roundedRatio) < 0.05) {
      normalizedUnits = roundedRatio;
    }
  }

  let precoUnitarioEfetivo: number | undefined;
  if (typeof valorTotal === 'number' && Number.isFinite(valorTotal) && valorTotal >= 0) {
    precoUnitarioEfetivo = roundTo(valorTotal / normalizedUnits, 2);
  } else if (typeof valorUnitario === 'number' && Number.isFinite(valorUnitario) && valorUnitario >= 0) {
    precoUnitarioEfetivo = roundTo(valorUnitario, 2);
  }

  const travaAplicada = wasMisclassifiedAsWeight || isFractional;

  return {
    unidade_efetiva: 'UN',
    quantidade_normalizada: normalizedUnits,
    is_weighable_kg: false,
    trava_anti_fracao_aplicada: travaAplicada,
    preco_unitario_efetivo: precoUnitarioEfetivo,
    motivo: travaAplicada
      ? 'Trava anti-fração aplicada: embalagem fechada normalizada para unidade inteira (UN).'
      : undefined,
  };
}

/**
 * Regra Anti-Veja: calcula economia e variação de preço de forma simétrica.
 * - Apresentações idênticas (mesmo pack): compara caixa fechada vs. caixa fechada diretamente.
 * - Apresentações diferentes: converte ambos para a mesma unidade elementar
 *   (R$/unidade, R$/dose, R$/kg, R$/L) antes de calcular economia e variação percentual.
 */
export function calculateSymmetricSavings(
  historicalPrice: number,
  marketPrice: number,
  historicalPackUnits = 1,
  marketPackUnits = 1,
  unitLabel: ElementaryUnitLabel = 'unidade',
): SymmetricSavingsResult {
  if (!Number.isFinite(historicalPrice) || historicalPrice < 0) {
    throw new RangeError('historicalPrice deve ser um número finito maior ou igual a zero.');
  }
  if (!Number.isFinite(marketPrice) || marketPrice < 0) {
    throw new RangeError('marketPrice deve ser um número finito maior ou igual a zero.');
  }
  if (!Number.isFinite(historicalPackUnits) || historicalPackUnits <= 0) {
    throw new RangeError('historicalPackUnits deve ser um número finito maior que zero.');
  }
  if (!Number.isFinite(marketPackUnits) || marketPackUnits <= 0) {
    throw new RangeError('marketPackUnits deve ser um número finito maior que zero.');
  }

  const historicalUnitPriceRaw = historicalPrice / historicalPackUnits;
  const marketUnitPriceRaw = marketPrice / marketPackUnits;
  const historicalUnitPrice = roundTo(historicalUnitPriceRaw, 4);
  const marketUnitPrice = roundTo(marketUnitPriceRaw, 4);

  const isSamePresentation = Math.abs(historicalPackUnits - marketPackUnits) < 1e-9;

  if (isSamePresentation) {
    const historicalPackRounded = roundTo(historicalPrice, 2);
    const marketPackRounded = roundTo(marketPrice, 2);
    const variationAmount = roundTo(marketPackRounded - historicalPackRounded, 2);
    const savingsAmount = roundTo(historicalPackRounded - marketPackRounded, 2);
    const savingsPerUnit = roundTo(historicalUnitPriceRaw - marketUnitPriceRaw, 4);
    const variationPercent =
      historicalPackRounded > 0
        ? roundTo(((marketPackRounded - historicalPackRounded) / historicalPackRounded) * 100, 2)
        : 0;

    return {
      comparison_mode: 'pack_to_pack',
      unit_label: unitLabel,
      historical_pack_units: historicalPackUnits,
      market_pack_units: marketPackUnits,
      historical_comparable_price: historicalPackRounded,
      market_comparable_price: marketPackRounded,
      historical_unit_price: historicalUnitPrice,
      market_unit_price: marketUnitPrice,
      savings_per_unit: savingsPerUnit,
      savings_amount: savingsAmount,
      variation_amount: variationAmount,
      variation_percent: variationPercent,
      is_cheaper_in_market: savingsAmount > 0,
    };
  }

  // Apresentações distintas: compara na mesma unidade elementar e projeta no pack histórico.
  const savingsPerUnitRaw = historicalUnitPriceRaw - marketUnitPriceRaw;
  const savingsPerUnit = roundTo(savingsPerUnitRaw, 4);
  const equivalentMarketForHistoricalPack = roundTo(marketUnitPriceRaw * historicalPackUnits, 2);
  const historicalPackRounded = roundTo(historicalPrice, 2);
  const savingsAmount = roundTo(savingsPerUnitRaw * historicalPackUnits, 2);
  const variationAmount = roundTo((marketUnitPriceRaw - historicalUnitPriceRaw) * historicalPackUnits, 2);
  const variationPercent =
    historicalUnitPriceRaw > 0
      ? roundTo(((marketUnitPriceRaw - historicalUnitPriceRaw) / historicalUnitPriceRaw) * 100, 2)
      : 0;

  return {
    comparison_mode: 'elementary_unit',
    unit_label: unitLabel,
    historical_pack_units: historicalPackUnits,
    market_pack_units: marketPackUnits,
    historical_comparable_price: historicalPackRounded,
    market_comparable_price: equivalentMarketForHistoricalPack,
    historical_unit_price: historicalUnitPrice,
    market_unit_price: marketUnitPrice,
    savings_per_unit: savingsPerUnit,
    savings_amount: savingsAmount,
    variation_amount: variationAmount,
    variation_percent: variationPercent,
    is_cheaper_in_market: savingsPerUnit > 0,
  };
}
