import type { MeasureUnit, ProductTaxonomy } from '../types/index.ts';
import { ingestReceiptItem } from './ingestion.ts';
import { isGlobalCatalogEntryCoherentWithReceiptItem } from './skuPlausibility.ts';
import { resolveProductTaxonomy } from './taxonomy.ts';
import { calculateNormalizedQuantity, isTrueWeighableKg } from './unitPricing.ts';

export const BLUESOFT_API_BASE_URL = 'https://api.cosmos.bluesoft.com.br';
export const OPEN_FOOD_FACTS_BASE_URL = 'https://world.openfoodfacts.org';
export const BLUESOFT_PING_SAMPLE_EAN = '7891910000197';
export const DEFAULT_BLUESOFT_BATCH_LIMIT = 10;
export const MAX_BLUESOFT_BATCH_LIMIT = 25;
export const DEFAULT_BLUESOFT_TIMEOUT_MS = 10_000;

export type BluesoftFetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface BluesoftRawPayload {
  gtin?: string | number;
  description?: string;
  brand?: { name?: string; picture?: string } | string | null;
  ncm?: { code?: string; description?: string; full_description?: string } | null;
  gpc?: { code?: string; description?: string } | null;
  net_weight?: number | string | null;
  gross_weight?: number | string | null;
  thumbnail?: string | null;
  avg_price?: number | string | null;
  min_price?: number | string | null;
  max_price?: number | string | null;
}

export interface OpenFoodFactsRawPayload {
  status?: number;
  code?: string;
  product?: {
    code?: string;
    product_name_pt?: string;
    product_name?: string;
    generic_name_pt?: string;
    generic_name?: string;
    brands?: string;
    quantity?: string;
    product_quantity?: number | string;
    product_quantity_unit?: string;
    categories?: string;
    image_front_small_url?: string;
    image_url?: string;
  };
}

export interface BluesoftEnrichedProduct {
  ean: string;
  descricao: string;
  marca: string | null;
  ncm_code: string | null;
  ncm_description: string | null;
  gpc_code: string | null;
  gpc_description: string | null;
  peso_liquido_g: number | null;
  peso_bruto_g: number | null;
  embalagem_texto: string | null;
  unidade_efetiva: MeasureUnit;
  is_weighable_kg: boolean;
  trava_unidade_fixa_aplicada: boolean;
  pack_units: number;
  thumbnail: string | null;
  avg_price: number | null;
  suggested_taxonomy: ProductTaxonomy;
  enriched_at: string;
  enrichment_provider?: 'open_food_facts' | 'bluesoft_api';
}

export interface BluesoftLookupResult {
  ok: boolean;
  status:
    | 'enriched'
    | 'cache_hit'
    | 'skipped_weighable'
    | 'token_not_configured'
    | 'invalid_ean'
    | 'not_found'
    | 'unauthorized'
    | 'rate_limited'
    | 'upstream_error';
  source: 'bluesoft_api' | 'open_food_facts' | 'memory_cache' | 'catalog_cache' | 'none';
  ean: string;
  product?: BluesoftEnrichedProduct;
  message: string;
}

export interface BluesoftPingResult {
  ok: boolean;
  status: 'online' | 'token_not_configured' | 'unauthorized' | 'rate_limited' | 'upstream_error';
  http_status?: number;
  latency_ms: number;
  message: string;
}

export interface CatalogCandidateDoc {
  id: string;
  ean?: unknown;
  gtin?: unknown;
  barcode?: unknown;
  descricao?: unknown;
  display_name?: unknown;
  unidade_efetiva?: unknown;
  unidade_raw?: unknown;
  unidade?: unknown;
  is_weighable_kg?: unknown;
  manual_override?: unknown;
  bluesoft_enriched?: unknown;
  bluesoft_enriched_at?: unknown;
  [key: string]: unknown;
}

export interface BatchEnrichmentItemOutcome {
  doc_id: string;
  ean: string | null;
  action:
    | 'enriched'
    | 'dry_run_enriched'
    | 'open_food_facts_hit'
    | 'cache_hit'
    | 'skipped_weighable'
    | 'skipped_already_enriched'
    | 'skipped_invalid_ean'
    | 'not_found'
    | 'error';
  source?: 'bluesoft_api' | 'open_food_facts' | 'memory_cache' | 'none';
  message: string;
  descricao?: string;
  marca?: string | null;
  ncm_code?: string | null;
  unidade_efetiva?: MeasureUnit;
}

export interface BatchEnrichmentSummary {
  dry_run: boolean;
  limit: number;
  scanned: number;
  eligible: number;
  enriched_count: number;
  cache_hits: number;
  off_hits: number;
  bluesoft_calls: number;
  skipped_weighable: number;
  skipped_already_enriched: number;
  skipped_invalid_ean: number;
  not_found_count: number;
  error_count: number;
  stopped_reason?: string;
  items: BatchEnrichmentItemOutcome[];
}

const VALID_EAN_LENGTHS = new Set([8, 12, 13, 14]);
const STAMPED_PACK_PATTERN =
  /\b(\d+(?:[.,]\d+)?\s*(?:KG|G|GR|GRS|ML|L|LT|LTS))\b/i;

/**
 * Normaliza e valida um código EAN/GTIN (8, 12, 13 ou 14 dígitos numéricos,
 * rejeitando sequências zeradas ou caracteres que possam causar injeção de caminho).
 */
export function normalizeAndValidateEan(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return null;
  }
  const digitsOnly = String(raw).trim().replace(/[\s-]+/g, '');
  if (!/^\d+$/.test(digitsOnly)) {
    return null;
  }
  if (!VALID_EAN_LENGTHS.has(digitsOnly.length)) {
    return null;
  }
  if (/^0+$/.test(digitsOnly)) {
    return null;
  }
  return digitsOnly;
}

/**
 * Detecta se um item é pesável / de balança (ex.: código de balança GS1 Brasil
 * de 13 dígitos iniciado por "2", flag `is_weighable_kg === true`, unidade KG sem
 * embalagem fechada, ou indicação explícita de granel/balança).
 * Itens pesáveis devem ser ignorados ANTES de consumir qualquer cota de API externa.
 */
export function isWeighableScaleCandidate(params: {
  ean?: string | null;
  descricao?: string | null;
  unidade?: string | null;
  isWeighableFlag?: unknown;
}): { isWeighable: boolean; reason?: string } {
  if (params.isWeighableFlag === true) {
    return {
      isWeighable: true,
      reason: 'Item sinalizado como pesável (is_weighable_kg: true) — 0 chamadas externas.',
    };
  }

  const validEan = params.ean ? normalizeAndValidateEan(params.ean) : null;
  if (validEan && validEan.length === 13 && validEan.startsWith('2')) {
    return {
      isWeighable: true,
      reason: `EAN de balança / peso variável (prefixo 2: ${validEan}) — ignorado com 0 chamadas.`,
    };
  }

  const descricao = (params.descricao ?? '').trim();
  const unidade = (params.unidade ?? '').trim();

  if (unidade.length > 0 && isTrueWeighableKg(unidade, descricao)) {
    return {
      isWeighable: true,
      reason: `Item pesável (${unidade.toUpperCase()}) sem embalagem fixa — ignorado com 0 chamadas.`,
    };
  }

  if (
    descricao.length > 0 &&
    /\b(?:A\s+GRANEL|GRANEL|BALANCA|PESAVEL|PESO\s+VARIAVEL)\b/i.test(descricao) &&
    !STAMPED_PACK_PATTERN.test(descricao)
  ) {
    return {
      isWeighable: true,
      reason: 'Descrição indica venda a granel/balança — ignorado com 0 chamadas.',
    };
  }

  return { isWeighable: false };
}

function parseOptionalPositiveNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === 'string') {
    const parsed = Number.parseFloat(raw.replace(',', '.'));
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
}

function parseSafeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function formatWeightLabel(grams: number): string {
  if (grams >= 1000 && grams % 1000 === 0) {
    return `${grams / 1000}kg`;
  }
  if (grams >= 1000) {
    return `${Number((grams / 1000).toFixed(2))}kg`;
  }
  return `${Math.round(grams)}g`;
}

/**
 * Faz o parse do retorno JSON da API Bluesoft Cosmos, extraindo descrição, marca,
 * NCM, GPC, peso/embalagem e aplicando estritamente as travas de unidade fixa da Etapa 2B
 * (`unitPricing.ts` — trava anti-batata 115g / embalagem fechada = `UN`).
 */
export function parseBluesoftCosmosProduct(
  raw: BluesoftRawPayload,
  fallbackEan: string,
  nowIso = new Date().toISOString(),
): BluesoftEnrichedProduct {
  const ean = normalizeAndValidateEan(raw.gtin ?? fallbackEan) ?? fallbackEan;
  const rawDescription =
    typeof raw.description === 'string' && raw.description.trim().length > 0
      ? raw.description.trim()
      : `Produto EAN ${ean}`;

  const marcaRaw =
    typeof raw.brand === 'string'
      ? raw.brand
      : raw.brand && typeof raw.brand === 'object'
        ? raw.brand.name
        : null;
  const marca =
    typeof marcaRaw === 'string' && marcaRaw.trim().length > 0 ? marcaRaw.trim() : null;

  const ncmCode =
    raw.ncm && typeof raw.ncm.code === 'string' && raw.ncm.code.trim().length > 0
      ? raw.ncm.code.trim()
      : null;
  const ncmDescription =
    raw.ncm &&
    typeof (raw.ncm.description ?? raw.ncm.full_description) === 'string' &&
    String(raw.ncm.description ?? raw.ncm.full_description).trim().length > 0
      ? String(raw.ncm.description ?? raw.ncm.full_description).trim()
      : null;

  const gpcCode =
    raw.gpc && typeof raw.gpc.code === 'string' && raw.gpc.code.trim().length > 0
      ? raw.gpc.code.trim()
      : null;
  const gpcDescription =
    raw.gpc && typeof raw.gpc.description === 'string' && raw.gpc.description.trim().length > 0
      ? raw.gpc.description.trim()
      : null;

  const pesoLiquidoG = parseOptionalPositiveNumber(raw.net_weight);
  const pesoBrutoG = parseOptionalPositiveNumber(raw.gross_weight);
  const avgPrice = parseOptionalPositiveNumber(raw.avg_price);
  const thumbnail = parseSafeHttpsUrl(raw.thumbnail);

  const stampedMatch = rawDescription.match(STAMPED_PACK_PATTERN);
  const embalagemTexto = stampedMatch?.[1]
    ? stampedMatch[1].replace(/\s+/g, '')
    : pesoLiquidoG !== null
      ? formatWeightLabel(pesoLiquidoG)
      : null;

  // Descrição enriquecida com gramatura líquida para validar a trava anti-fração da Etapa 2B.
  const descriptionForUnitLock =
    !stampedMatch && pesoLiquidoG !== null
      ? `${rawDescription} ${formatWeightLabel(pesoLiquidoG)}`
      : rawDescription;

  const ingestion = ingestReceiptItem({
    descricao_raw: rawDescription,
    ean,
    gtin: ean,
  });

  const weighable = isTrueWeighableKg('KG', descriptionForUnitLock);
  const unitCheck = calculateNormalizedQuantity({
    unidadeFiscal: weighable ? 'KG' : 'UN',
    descricao: descriptionForUnitLock,
    quantidadeFiscal: 1,
  });

  const fixedPackLocked =
    !weighable ||
    (pesoLiquidoG !== null && !/\b(?:GRANEL|PESAVEL|BALANCA|VACUO)\b/i.test(rawDescription));
  const unidadeEfetiva: MeasureUnit = fixedPackLocked ? 'UN' : unitCheck.unidade_efetiva;

  const taxonomyResolution = resolveProductTaxonomy({
    item: {
      descricao_raw: rawDescription,
      ean,
      gtin: ean,
    },
    ingestion,
    catalog_reference:
      gpcDescription || ncmCode
        ? {
            source: 'gpc',
            gtin: ean,
            ean,
            gpc_code: gpcCode ?? undefined,
            gpc_label: gpcDescription ?? undefined,
            ncm_code: ncmCode ?? undefined,
            ncm_description: ncmDescription ?? undefined,
          }
        : null,
  });

  return {
    ean,
    descricao: rawDescription,
    marca,
    ncm_code: ncmCode,
    ncm_description: ncmDescription,
    gpc_code: gpcCode,
    gpc_description: gpcDescription,
    peso_liquido_g: pesoLiquidoG,
    peso_bruto_g: pesoBrutoG,
    embalagem_texto: embalagemTexto,
    unidade_efetiva: unidadeEfetiva,
    is_weighable_kg: !fixedPackLocked,
    trava_unidade_fixa_aplicada: fixedPackLocked,
    pack_units: ingestion.embalagem.multipack.pack_quantity,
    thumbnail,
    avg_price: avgPrice,
    suggested_taxonomy: taxonomyResolution.taxonomy,
    enriched_at: nowIso,
    enrichment_provider: 'bluesoft_api',
  };
}

/**
 * Converte resposta da API gratuita Open Food Facts v2 para o mesmo formato
 * estruturado do enriquecimento, aplicando as travas de unidade fixa da Etapa 2B.
 */
export function parseOpenFoodFactsProduct(
  raw: OpenFoodFactsRawPayload,
  fallbackEan: string,
  nowIso = new Date().toISOString(),
): BluesoftEnrichedProduct | null {
  if (raw.status !== 1 || !raw.product) {
    return null;
  }

  const prod = raw.product;
  const baseName = (
    prod.product_name_pt ??
    prod.product_name ??
    prod.generic_name_pt ??
    prod.generic_name ??
    ''
  ).trim();

  if (baseName.length === 0) {
    return null;
  }

  const quantityStr = typeof prod.quantity === 'string' ? prod.quantity.trim() : '';
  const description =
    quantityStr.length > 0 && !baseName.toLowerCase().includes(quantityStr.toLowerCase())
      ? `${baseName} ${quantityStr}`
      : baseName;

  const rawBrand = typeof prod.brands === 'string' ? prod.brands.split(',')[0]?.trim() : null;
  const qtyNum = parseOptionalPositiveNumber(prod.product_quantity);
  const qtyUnit = (prod.product_quantity_unit ?? '').trim().toLowerCase();
  let netWeightG: number | null = null;
  if (qtyNum !== null) {
    if (qtyUnit === 'kg' || qtyUnit === 'l') {
      netWeightG = qtyNum * 1000;
    } else if (qtyUnit === 'g' || qtyUnit === 'ml' || qtyUnit === '') {
      netWeightG = qtyNum;
    }
  }

  const parsed = parseBluesoftCosmosProduct(
    {
      gtin: prod.code ?? raw.code ?? fallbackEan,
      description,
      brand: rawBrand ? { name: rawBrand } : null,
      net_weight: netWeightG,
      thumbnail: prod.image_front_small_url ?? prod.image_url ?? null,
    },
    fallbackEan,
    nowIso,
  );

  return {
    ...parsed,
    embalagem_texto: parsed.embalagem_texto ?? (quantityStr.length > 0 ? quantityStr : null),
    enrichment_provider: 'open_food_facts',
  };
}

/**
 * Consulta gratuita na Open Food Facts v2 (sem consumir cota Bluesoft Cosmos).
 */
export async function lookupOpenFoodFactsEan(params: {
  ean: string;
  fetchFn?: BluesoftFetchLike;
  timeoutMs?: number;
}): Promise<BluesoftEnrichedProduct | null> {
  const validEan = normalizeAndValidateEan(params.ean);
  if (!validEan) {
    return null;
  }

  const fetchImpl = params.fetchFn ?? globalThis.fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), params.timeoutMs ?? 8_000);

  try {
    const url = `${OPEN_FOOD_FACTS_BASE_URL}/api/v2/product/${encodeURIComponent(validEan)}.json`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'recompra-core/1.0 (https://recompra-core.local)',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      return null;
    }

    const raw = (await response.json()) as OpenFoodFactsRawPayload;
    return parseOpenFoodFactsProduct(raw, validEan);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Valida `BLUESOFT_COSMOS_TOKEN` com uma única chamada de ping (sem executar lote).
 */
export async function pingBluesoftApi(params?: {
  token?: string;
  fetchFn?: BluesoftFetchLike;
  timeoutMs?: number;
}): Promise<BluesoftPingResult> {
  const effectiveToken = (params?.token ?? process.env.BLUESOFT_COSMOS_TOKEN ?? '').trim();
  if (effectiveToken.length === 0) {
    return {
      ok: false,
      status: 'token_not_configured',
      latency_ms: 0,
      message: 'BLUESOFT_COSMOS_TOKEN não configurado no ambiente do servidor.',
    };
  }

  const fetchImpl = params?.fetchFn ?? globalThis.fetch;
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    params?.timeoutMs ?? DEFAULT_BLUESOFT_TIMEOUT_MS,
  );

  try {
    const url = `${BLUESOFT_API_BASE_URL}/gtins/${BLUESOFT_PING_SAMPLE_EAN}.json`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'X-Cosmos-Token': effectiveToken,
        'User-Agent': 'recompra-core/1.0',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    const latencyMs = Date.now() - startedAt;

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        status: 'unauthorized',
        http_status: response.status,
        latency_ms: latencyMs,
        message: 'BLUESOFT_COSMOS_TOKEN rejeitado pela API Bluesoft Cosmos (HTTP 401/403).',
      };
    }

    if (response.status === 429) {
      return {
        ok: false,
        status: 'rate_limited',
        http_status: 429,
        latency_ms: latencyMs,
        message: 'Token autenticado, mas a cota diária da API Bluesoft Cosmos foi atingida (HTTP 429).',
      };
    }

    if (response.ok || response.status === 404) {
      return {
        ok: true,
        status: 'online',
        http_status: response.status,
        latency_ms: latencyMs,
        message: `Conexão Bluesoft Cosmos validada com sucesso (HTTP ${response.status} em ${latencyMs} ms).`,
      };
    }

    return {
      ok: false,
      status: 'upstream_error',
      http_status: response.status,
      latency_ms: latencyMs,
      message: `API Bluesoft Cosmos respondeu HTTP ${response.status}.`,
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const isAbort = error instanceof Error && error.name === 'AbortError';
    return {
      ok: false,
      status: 'upstream_error',
      latency_ms: latencyMs,
      message: isAbort
        ? 'Timeout ao testar conectividade com a API Bluesoft Cosmos.'
        : 'Falha de rede ao conectar na API Bluesoft Cosmos.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Monta o patch seguro para `global_products_catalog` preservando `manual_override === true`.
 * Quando o item já possui curadoria soberana, apenas metadados industriais
 * (marca, NCM, peso, unidade fixa e flags de enriquecimento) são gravados sem alterar a taxonomia.
 */
export function buildCatalogEnrichmentPatch(params: {
  existing: Record<string, unknown> | null;
  product: BluesoftEnrichedProduct;
}): Record<string, unknown> {
  const isManualOverride = params.existing?.manual_override === true;
  const baseFields: Record<string, unknown> = {
    ean: params.product.ean,
    gtin: params.product.ean,
    bluesoft_description: params.product.descricao,
    marca: params.product.marca,
    ncm_code: params.product.ncm_code,
    ncm_description: params.product.ncm_description,
    gpc_code: params.product.gpc_code,
    gpc_description: params.product.gpc_description,
    peso_liquido_g: params.product.peso_liquido_g,
    peso_bruto_g: params.product.peso_bruto_g,
    embalagem_texto: params.product.embalagem_texto,
    unidade_efetiva: params.product.unidade_efetiva,
    is_weighable_kg: params.product.is_weighable_kg,
    trava_unidade_fixa_aplicada: params.product.trava_unidade_fixa_aplicada,
    pack_units: params.product.pack_units,
    thumbnail: params.product.thumbnail,
    avg_price: params.product.avg_price,
    enrichment_provider: params.product.enrichment_provider ?? 'bluesoft_api',
    bluesoft_enriched: true,
    bluesoft_enriched_at: params.product.enriched_at,
    updated_at: params.product.enriched_at,
  };

  if (isManualOverride) {
    return baseFields;
  }

  const existing = params.existing ?? {};
  const existingReceiptDesc =
    typeof existing.descricao === 'string' && existing.descricao.trim().length > 0
      ? existing.descricao.trim()
      : typeof existing.display_name === 'string' && existing.display_name.trim().length > 0
        ? existing.display_name.trim()
        : '';

  if (existingReceiptDesc.length > 0) {
    const coherence = isGlobalCatalogEntryCoherentWithReceiptItem({
      receiptDescription: existingReceiptDesc,
      catalogDescription: params.product.descricao,
    });
    if (!coherence.coherent) {
      return {
        ...baseFields,
        enrichment_coherence_warning: coherence.reason ?? 'Incoerência detectada entre descrição existente e retorno externo.',
      };
    }
  }
  const taxonomy = params.product.suggested_taxonomy;
  const hasExistingString = (key: string): boolean =>
    typeof existing[key] === 'string' && String(existing[key]).trim().length > 0;

  return {
    ...baseFields,
    ...(!hasExistingString('display_name') ? { display_name: params.product.descricao } : {}),
    ...(!hasExistingString('descricao') ? { descricao: params.product.descricao } : {}),
    ...(!hasExistingString('categoria_macro')
      ? { categoria_macro: taxonomy.categoria_macro }
      : {}),
    ...(!hasExistingString('subcategoria') ? { subcategoria: taxonomy.subcategoria } : {}),
    ...(!hasExistingString('produto_generico')
      ? { produto_generico: taxonomy.produto_generico }
      : {}),
    ...(!hasExistingString('product_type_key')
      ? { product_type_key: taxonomy.product_type_key }
      : {}),
    ...(!hasExistingString('product_type_label')
      ? { product_type_label: taxonomy.product_type_label }
      : {}),
    ...(!hasExistingString('onde_guardamos_efetivo') && !hasExistingString('comodo')
      ? {
          onde_guardamos_efetivo: taxonomy.onde_guardamos_efetivo,
          comodo: taxonomy.onde_guardamos_efetivo,
        }
      : {}),
  };
}

/**
 * Consulta um EAN unitário aplicando cascata de economia de cota:
 * 1) Bloqueio de pesáveis/balança (0 chamadas)
 * 2) Cache em memória (0 chamadas)
 * 3) Open Food Facts gratuito (quando `useOpenFoodFacts: true`)
 * 4) API Bluesoft Cosmos
 */
export async function lookupBluesoftEan(params: {
  ean: string;
  descricao?: string;
  unidade?: string;
  isWeighableFlag?: unknown;
  token?: string;
  fetchFn?: BluesoftFetchLike;
  openFoodFactsFetchFn?: BluesoftFetchLike;
  useOpenFoodFacts?: boolean;
  cache?: Map<string, BluesoftEnrichedProduct>;
  skipCache?: boolean;
  timeoutMs?: number;
}): Promise<BluesoftLookupResult> {
  const validEan = normalizeAndValidateEan(params.ean);
  if (!validEan) {
    return {
      ok: false,
      status: 'invalid_ean',
      source: 'none',
      ean: String(params.ean ?? ''),
      message: 'EAN inválido. Informe um GTIN numérico de 8, 12, 13 ou 14 dígitos.',
    };
  }

  // 1) Trava de pesáveis / balança antes de qualquer chamada externa
  const weighableCheck = isWeighableScaleCandidate({
    ean: validEan,
    descricao: params.descricao,
    unidade: params.unidade,
    isWeighableFlag: params.isWeighableFlag,
  });
  if (weighableCheck.isWeighable) {
    return {
      ok: true,
      status: 'skipped_weighable',
      source: 'none',
      ean: validEan,
      message: weighableCheck.reason ?? 'Item pesável ignorado sem chamadas externas.',
    };
  }

  // 2) Cache em memória
  if (!params.skipCache && params.cache?.has(validEan)) {
    return {
      ok: true,
      status: 'cache_hit',
      source: 'memory_cache',
      ean: validEan,
      product: params.cache.get(validEan),
      message: 'Resultado reaproveitado do cache local sem consumir cota Bluesoft.',
    };
  }

  // 3) Fallback gratuito Open Food Facts antes da Bluesoft
  if (params.useOpenFoodFacts === true) {
    const offProduct = await lookupOpenFoodFactsEan({
      ean: validEan,
      fetchFn: params.openFoodFactsFetchFn ?? params.fetchFn,
      timeoutMs: params.timeoutMs,
    });
    if (offProduct) {
      params.cache?.set(validEan, offProduct);
      return {
        ok: true,
        status: 'enriched',
        source: 'open_food_facts',
        ean: validEan,
        product: offProduct,
        message: 'Produto enriquecido gratuitamente via Open Food Facts (cota Bluesoft preservada).',
      };
    }
  }

  // 4) API Bluesoft Cosmos
  const effectiveToken = (params.token ?? process.env.BLUESOFT_COSMOS_TOKEN ?? '').trim();
  if (effectiveToken.length === 0) {
    return {
      ok: false,
      status: 'token_not_configured',
      source: 'none',
      ean: validEan,
      message:
        'BLUESOFT_COSMOS_TOKEN não configurado no servidor. Defina a variável de ambiente para habilitar consultas.',
    };
  }

  const fetchImpl = params.fetchFn ?? globalThis.fetch;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    params.timeoutMs ?? DEFAULT_BLUESOFT_TIMEOUT_MS,
  );

  try {
    const url = `${BLUESOFT_API_BASE_URL}/gtins/${encodeURIComponent(validEan)}.json`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'X-Cosmos-Token': effectiveToken,
        'User-Agent': 'recompra-core/1.0',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        status: 'unauthorized',
        source: 'bluesoft_api',
        ean: validEan,
        message: 'BLUESOFT_COSMOS_TOKEN inválido ou sem permissão na API Bluesoft Cosmos.',
      };
    }

    if (response.status === 404) {
      return {
        ok: false,
        status: 'not_found',
        source: 'bluesoft_api',
        ean: validEan,
        message: `EAN ${validEan} não encontrado na base Bluesoft Cosmos.`,
      };
    }

    if (response.status === 429) {
      return {
        ok: false,
        status: 'rate_limited',
        source: 'bluesoft_api',
        ean: validEan,
        message: 'Limite de cota da API Bluesoft Cosmos atingido (HTTP 429).',
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        status: 'upstream_error',
        source: 'bluesoft_api',
        ean: validEan,
        message: `Erro HTTP ${response.status} ao consultar a API Bluesoft Cosmos.`,
      };
    }

    const raw = (await response.json()) as BluesoftRawPayload;
    const product = parseBluesoftCosmosProduct(raw, validEan);
    params.cache?.set(validEan, product);

    return {
      ok: true,
      status: 'enriched',
      source: 'bluesoft_api',
      ean: validEan,
      product,
      message: 'Produto enriquecido com sucesso via API Bluesoft Cosmos.',
    };
  } catch (error) {
    const isAbort = error instanceof Error && error.name === 'AbortError';
    return {
      ok: false,
      status: 'upstream_error',
      source: 'bluesoft_api',
      ean: validEan,
      message: isAbort
        ? 'Timeout ao consultar a API Bluesoft Cosmos.'
        : 'Falha de comunicação com a API Bluesoft Cosmos.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Executa enriquecimento em lote sobre documentos do `global_products_catalog`,
 * ignorando pesáveis/balança (0 chamadas), consultando Open Food Facts gratuito
 * primeiro (quando habilitado), respeitando limite máximo por execução,
 * idempotência (`bluesoft_enriched`) e proteção de cota (para imediatamente em 401/429).
 */
export async function runBluesoftBatchEnrichment(params: {
  candidates: ReadonlyArray<CatalogCandidateDoc>;
  limit?: number;
  dryRun?: boolean;
  force?: boolean;
  token?: string;
  fetchFn?: BluesoftFetchLike;
  openFoodFactsFetchFn?: BluesoftFetchLike;
  useOpenFoodFacts?: boolean;
  cache?: Map<string, BluesoftEnrichedProduct>;
  persistPatch?: (docId: string, patch: Record<string, unknown>) => Promise<void>;
}): Promise<BatchEnrichmentSummary> {
  const limit = Math.min(
    Math.max(params.limit ?? DEFAULT_BLUESOFT_BATCH_LIMIT, 1),
    MAX_BLUESOFT_BATCH_LIMIT,
  );
  const dryRun = params.dryRun === true;
  const force = params.force === true;

  const summary: BatchEnrichmentSummary = {
    dry_run: dryRun,
    limit,
    scanned: params.candidates.length,
    eligible: 0,
    enriched_count: 0,
    cache_hits: 0,
    off_hits: 0,
    bluesoft_calls: 0,
    skipped_weighable: 0,
    skipped_already_enriched: 0,
    skipped_invalid_ean: 0,
    not_found_count: 0,
    error_count: 0,
    items: [],
  };

  let processedEligible = 0;

  for (const doc of params.candidates) {
    const alreadyEnriched =
      doc.bluesoft_enriched === true ||
      (typeof doc.bluesoft_enriched_at === 'string' && doc.bluesoft_enriched_at.trim().length > 0);

    if (alreadyEnriched && !force) {
      summary.skipped_already_enriched += 1;
      continue;
    }

    const descricaoDoc =
      typeof doc.display_name === 'string'
        ? doc.display_name
        : typeof doc.descricao === 'string'
          ? doc.descricao
          : '';
    const unidadeDoc =
      typeof doc.unidade_efetiva === 'string'
        ? doc.unidade_efetiva
        : typeof doc.unidade_raw === 'string'
          ? doc.unidade_raw
          : typeof doc.unidade === 'string'
            ? doc.unidade
            : '';

    const validEan =
      normalizeAndValidateEan(doc.ean) ??
      normalizeAndValidateEan(doc.gtin) ??
      normalizeAndValidateEan(doc.barcode) ??
      normalizeAndValidateEan(doc.id);

    // Verifica pesável/balança ANTES mesmo de contar como elegível ou gastar cota
    const weighableCheck = isWeighableScaleCandidate({
      ean: validEan,
      descricao: descricaoDoc,
      unidade: unidadeDoc,
      isWeighableFlag: doc.is_weighable_kg,
    });

    if (weighableCheck.isWeighable) {
      summary.skipped_weighable += 1;
      summary.items.push({
        doc_id: doc.id,
        ean: validEan,
        action: 'skipped_weighable',
        source: 'none',
        message: weighableCheck.reason ?? 'Item pesável ignorado (0 chamadas).',
        descricao: descricaoDoc || doc.id,
      });
      continue;
    }

    if (!validEan) {
      summary.skipped_invalid_ean += 1;
      continue;
    }

    summary.eligible += 1;
    if (processedEligible >= limit) {
      continue;
    }

    processedEligible += 1;

    const lookup = await lookupBluesoftEan({
      ean: validEan,
      descricao: descricaoDoc,
      unidade: unidadeDoc,
      isWeighableFlag: doc.is_weighable_kg,
      token: params.token,
      fetchFn: params.fetchFn,
      openFoodFactsFetchFn: params.openFoodFactsFetchFn,
      useOpenFoodFacts: params.useOpenFoodFacts,
      cache: params.cache,
    });

    if (lookup.source === 'bluesoft_api') {
      summary.bluesoft_calls += 1;
    }

    if (
      lookup.status === 'token_not_configured' ||
      lookup.status === 'unauthorized' ||
      lookup.status === 'rate_limited'
    ) {
      summary.error_count += 1;
      summary.stopped_reason = lookup.message;
      summary.items.push({
        doc_id: doc.id,
        ean: validEan,
        action: 'error',
        source: lookup.source === 'catalog_cache' ? 'memory_cache' : lookup.source,
        message: lookup.message,
      });
      break;
    }

    if (lookup.status === 'not_found') {
      summary.not_found_count += 1;
      summary.items.push({
        doc_id: doc.id,
        ean: validEan,
        action: 'not_found',
        source: lookup.source === 'catalog_cache' ? 'memory_cache' : lookup.source,
        message: lookup.message,
      });
      continue;
    }

    if (!lookup.ok || !lookup.product) {
      summary.error_count += 1;
      summary.items.push({
        doc_id: doc.id,
        ean: validEan,
        action: 'error',
        source: 'none',
        message: lookup.message,
      });
      continue;
    }

    const patch = buildCatalogEnrichmentPatch({
      existing: doc,
      product: lookup.product,
    });

    if (!dryRun && params.persistPatch) {
      await params.persistPatch(doc.id, patch);
    }

    if (lookup.status === 'cache_hit') {
      summary.cache_hits += 1;
    } else if (lookup.source === 'open_food_facts') {
      summary.off_hits += 1;
    }
    summary.enriched_count += 1;

    summary.items.push({
      doc_id: doc.id,
      ean: validEan,
      action:
        lookup.status === 'cache_hit'
          ? 'cache_hit'
          : lookup.source === 'open_food_facts'
            ? 'open_food_facts_hit'
            : dryRun
              ? 'dry_run_enriched'
              : 'enriched',
      source: lookup.source === 'catalog_cache' ? 'memory_cache' : lookup.source,
      message: dryRun ? `Simulado (dry_run) — ${lookup.message}` : lookup.message,
      descricao: lookup.product.descricao,
      marca: lookup.product.marca,
      ncm_code: lookup.product.ncm_code,
      unidade_efetiva: lookup.product.unidade_efetiva,
    });
  }

  return summary;
}
