import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  DEFAULT_BLUESOFT_TIMEOUT_MS,
  type BluesoftFetchLike,
} from '../engines/bluesoftEnrichment.ts';

export const BLUESOFT_SANDBOX_COLLECTION = 'bluesoft_cosmos_sandbox';
export const BLUESOFT_SANDBOX_CATALOG_READ_COLLECTION = 'global_products_catalog';
export const BLUESOFT_SANDBOX_DAILY_QUOTA_LIMIT = 25;
export const BLUESOFT_SANDBOX_DEFAULT_DELAY_MS = 400;
export const BLUESOFT_SANDBOX_DEFAULT_MAX_RESULTS_PER_TEXT = 3;

/** Base URL oficial da Bluesoft Cosmos API com sufixo `.json` */
export const BLUESOFT_COSMOS_OFFICIAL_API_BASE = 'https://cosmos.bluesoft.com.br/api';
/** Bases oficiais do Open Food Facts (gratuito, sem token e sem cota de 25/dia) */
export const OPEN_FOOD_FACTS_GTIN_BASE = 'https://world.openfoodfacts.org/api/v2/product';
export const OPEN_FOOD_FACTS_SEARCH_URL = 'https://br.openfoodfacts.org/cgi/search.pl';
export const OPEN_FOOD_FACTS_USER_AGENT = 'RecompraCore/1.0';

/** Status HTTP da Bluesoft que falham antes de consumir franquia diária */
export const NON_QUOTA_CONSUMING_HTTP_STATUSES = new Set<number>([401, 403, 415]);

export type BluesoftSandboxLookupMode = 'GTIN' | 'TEXT_SEARCH';
export type BluesoftSandboxProvider = 'BLUESOFT_COSMOS' | 'OPEN_FOOD_FACTS';

export interface BluesoftSandboxHttpDiagnostics {
  provider: BluesoftSandboxProvider;
  endpoint: string;
  status: number;
  status_text: string;
  retry_after: string | null;
  rate_limit_remaining: string | null;
  raw_body: string;
  provider_message: string | null;
  diagnosis: string;
}

export interface BluesoftSandboxRecord {
  id: string;
  api_call_id: string;
  provider: BluesoftSandboxProvider;
  consumes_quota: boolean;
  source_catalog_id: string | null;
  source_description: string;
  lookup_mode: BluesoftSandboxLookupMode;
  input_term: string;
  total_matches: number;
  gtin: string | null;
  http_status: number;
  description: string;
  brand_name: string | null;
  gpc_code: string | null;
  gpc_description: string | null;
  ncm_code: string | null;
  ncm_description: string | null;
  categories: string | null;
  net_weight: number | string | null;
  gross_weight: number | string | null;
  commercial_unit: string | null;
  avg_price: number | null;
  min_price: number | null;
  max_price: number | null;
  thumbnail: string | null;
  raw_payload: Record<string, unknown>;
  fetched_at: string;
}

export interface BluesoftSandboxCatalogCandidate {
  id: string;
  gtin: string | null;
  raw_gtin: string | null;
  has_ean: boolean;
  ean_kind: 'valid_gtin' | 'scale_code' | 'none';
  recommended_mode: BluesoftSandboxLookupMode;
  descricao: string;
  categoria_macro: string;
  subcategoria: string;
  produto_generico: string;
  already_tested: boolean;
  tested_count: number;
  last_tested_at: string | null;
}

export interface BluesoftSandboxExtractInputItem {
  catalogId?: string;
  gtin?: string;
  description: string;
  mode: BluesoftSandboxLookupMode;
}

export interface BluesoftSandboxExtractItemOutcome {
  provider: BluesoftSandboxProvider;
  source_catalog_id: string | null;
  source_description: string;
  lookup_mode: BluesoftSandboxLookupMode;
  input_term: string;
  http_status: number;
  status_text: string;
  consumes_quota: boolean;
  saved_count: number;
  total_matches: number;
  ok: boolean;
  error_message?: string;
  http_diagnostics?: BluesoftSandboxHttpDiagnostics;
}

export interface BluesoftSandboxExtractSummary {
  ok: boolean;
  provider: BluesoftSandboxProvider;
  requested_items: number;
  api_calls_executed: number;
  quota_calls_consumed: number;
  saved_records_count: number;
  today_api_calls_count: number;
  daily_quota_limit: number;
  stopped_reason?: string;
  outcomes: BluesoftSandboxExtractItemOutcome[];
  saved_records: BluesoftSandboxRecord[];
}

export interface BluesoftSandboxStore {
  listCatalogDocsReadOnly(limit?: number): Promise<Array<Record<string, unknown> & { id: string }>>;
  listSandboxItems(limit?: number): Promise<BluesoftSandboxRecord[]>;
  saveSandboxRecord(record: BluesoftSandboxRecord): Promise<void>;
  deleteAllSandboxItems(): Promise<number>;
}

/**
 * Classifica um possível GTIN/EAN do catálogo para o Sandbox Bluesoft:
 * - `valid_gtin`: numérico de 8 a 14 dígitos, não zerado e sem prefixo `2` de balança (13 dígitos).
 * - `scale_code`: código interno de balança GS1 Brasil (13 dígitos iniciado por `2`).
 * - `none`: ausente, `"SEM GTIN"` ou formato inválido.
 */
export function classifySandboxCatalogEan(rawValues: ReadonlyArray<unknown>): {
  has_ean: boolean;
  gtin: string | null;
  raw_gtin: string | null;
  ean_kind: 'valid_gtin' | 'scale_code' | 'none';
} {
  let firstRaw: string | null = null;

  for (const raw of rawValues) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const trimmed = String(raw).trim();
    if (!trimmed) continue;
    if (firstRaw === null) firstRaw = trimmed;

    if (/^sem\s*gtin$/i.test(trimmed)) {
      continue;
    }

    const digits = trimmed.replace(/[\s-]+/g, '');
    if (!/^\d{8,14}$/.test(digits) || /^0+$/.test(digits)) {
      continue;
    }

    if (digits.length === 13 && digits.startsWith('2')) {
      return {
        has_ean: false,
        gtin: null,
        raw_gtin: digits,
        ean_kind: 'scale_code',
      };
    }

    return {
      has_ean: true,
      gtin: digits,
      raw_gtin: digits,
      ean_kind: 'valid_gtin',
    };
  }

  return {
    has_ean: false,
    gtin: null,
    raw_gtin: firstRaw && !/^sem\s*gtin$/i.test(firstRaw) ? firstRaw : null,
    ean_kind: 'none',
  };
}

/**
 * Extrai a chave de data YYYY-MM-DD no fuso de São Paulo (UTC-3) para contabilizar
 * a cota diária de 25 consultas/dia da Bluesoft Cosmos de forma consistente.
 */
export function getSaoPauloDateKey(isoOrDate: string | Date = new Date()): string {
  const date = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(date.getTime())) return '';
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return formatter.format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/**
 * Determina se um registro salvo consumiu 1 crédito da franquia diária da Bluesoft Cosmos:
 * - Chamadas do Open Food Facts NUNCA consomem cota Bluesoft.
 * - Erros de autenticação/requisição inválida (401, 403, 415) ou falha de rede local (0/502/504)
 *   NÃO incrementam a cota diária.
 */
export function doesSandboxRecordConsumeBluesoftQuota(
  rec: Pick<BluesoftSandboxRecord, 'provider' | 'consumes_quota' | 'http_status'>,
): boolean {
  if (rec.provider === 'OPEN_FOOD_FACTS') return false;
  if (rec.consumes_quota === false) return false;
  if (
    NON_QUOTA_CONSUMING_HTTP_STATUSES.has(rec.http_status) ||
    rec.http_status === 0 ||
    rec.http_status === 502 ||
    rec.http_status === 504
  ) {
    return false;
  }
  return true;
}

/**
 * Conta quantas chamadas HTTP reais que consumiram cota da Bluesoft Cosmos foram disparadas hoje.
 * Uma busca por texto (`TEXT_SEARCH`) que salva 3 resultados compartilha o mesmo `api_call_id`
 * e conta como apenas 1 consulta HTTP na cota diária de 25 créditos.
 */
export function countTodayBluesoftSandboxApiCalls(
  records: ReadonlyArray<
    Pick<BluesoftSandboxRecord, 'id' | 'api_call_id' | 'fetched_at' | 'http_status'> & {
      provider?: BluesoftSandboxProvider;
      consumes_quota?: boolean;
    }
  >,
  referenceNow: Date = new Date(),
): number {
  const todayKey = getSaoPauloDateKey(referenceNow);
  if (!todayKey) return 0;

  const uniqueCalls = new Set<string>();
  for (const rec of records) {
    if (!rec.fetched_at) continue;
    if (getSaoPauloDateKey(rec.fetched_at) !== todayKey) continue;
    if (
      !doesSandboxRecordConsumeBluesoftQuota({
        provider: rec.provider ?? 'BLUESOFT_COSMOS',
        consumes_quota: rec.consumes_quota ?? true,
        http_status: rec.http_status,
      })
    ) {
      continue;
    }
    const callKey =
      typeof rec.api_call_id === 'string' && rec.api_call_id.trim().length > 0
        ? rec.api_call_id.trim()
        : rec.id;
    uniqueCalls.add(callKey);
  }
  return uniqueCalls.size;
}

function readStr(obj: Record<string, unknown>, keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function parseNullableNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const normalized = raw.trim().replace(',', '.');
    const parsed = Number.parseFloat(normalized);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function parseWeightValue(raw: unknown): number | string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim();
    const numeric = Number.parseFloat(trimmed.replace(',', '.'));
    if (Number.isFinite(numeric) && /^\d+(?:[.,]\d+)?$/.test(trimmed)) {
      return numeric;
    }
    return trimmed;
  }
  return null;
}

function parseSafeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function extractCommercialUnit(raw: Record<string, unknown>): string | null {
  const direct = raw.commercial_unit;
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim();
  }
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    const cu = direct as Record<string, unknown>;
    const typePack = readStr(cu, ['type_packaging', 'description', 'name', 'unit']);
    const qtyPack = parseNullableNumber(cu.quantity_packaging);
    if (typePack && qtyPack !== null) {
      return `${typePack} (${qtyPack})`;
    }
    if (typePack) return typePack;
  }

  if (Array.isArray(raw.gtins)) {
    for (const entry of raw.gtins) {
      if (!entry || typeof entry !== 'object') continue;
      const gtinRec = entry as Record<string, unknown>;
      const nested = gtinRec.commercial_unit;
      if (typeof nested === 'string' && nested.trim().length > 0) {
        return nested.trim();
      }
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const cu = nested as Record<string, unknown>;
        const typePack = readStr(cu, ['type_packaging', 'description', 'name', 'unit']);
        const qtyPack = parseNullableNumber(cu.quantity_packaging);
        if (typePack && qtyPack !== null) {
          return `${typePack} (${qtyPack})`;
        }
        if (typePack) return typePack;
      }
    }
  }

  const fallbackPack = readStr(raw, ['packaging', 'unit', 'unidade']);
  return fallbackPack || null;
}

function extractProviderErrorMessage(
  parsedBody: Record<string, unknown>,
  rawText: string,
): string | null {
  const direct = readStr(parsedBody, [
    'message',
    'error',
    'detail',
    'status_verbose',
    'error_description',
  ]);
  if (direct) return direct;

  if (Array.isArray(parsedBody.errors) && parsedBody.errors.length > 0) {
    const joined = parsedBody.errors
      .map((e) => (typeof e === 'string' ? e.trim() : JSON.stringify(e)))
      .filter(Boolean)
      .join('; ');
    if (joined) return joined.slice(0, 400);
  }

  const trimmedRaw = rawText.trim();
  if (trimmedRaw.length > 0) {
    return trimmedRaw.replace(/\s+/g, ' ').slice(0, 400);
  }
  return null;
}

/**
 * Monta diagnóstico humano detalhado diferenciando claramente token inválido/não ativado,
 * formato rejeitado (415/422) e limite de IP/franquia diária (429), preservando a mensagem exata
 * devolvida pela API externa.
 */
export function buildHttpErrorDiagnosis(params: {
  provider: BluesoftSandboxProvider;
  endpoint: string;
  status: number;
  statusText: string;
  retryAfter: string | null;
  rateLimitRemaining: string | null;
  rawBody: string;
  parsedBody: Record<string, unknown>;
}): BluesoftSandboxHttpDiagnostics {
  const providerLabel =
    params.provider === 'BLUESOFT_COSMOS' ? 'Bluesoft Cosmos' : 'Open Food Facts';
  const providerMessage = extractProviderErrorMessage(params.parsedBody, params.rawBody);

  let diagnosis: string;
  if (params.status === 401) {
    diagnosis = `HTTP 401 (${params.statusText || 'Unauthorized'}): Token X-Cosmos-Token inválido, expirado ou ainda não ativado na ${providerLabel}. Cota diária NÃO incrementada.`;
  } else if (params.status === 403) {
    diagnosis = `HTTP 403 (${params.statusText || 'Forbidden'}): Acesso negado pela ${providerLabel} — verifique se o token está ativo, se o endpoint está liberado no seu plano ou se há bloqueio de IP/WAF. Cota diária NÃO incrementada.`;
  } else if (params.status === 415) {
    diagnosis = `HTTP 415 (${params.statusText || 'Unsupported Media Type'}): Formato/headers rejeitados pela ${providerLabel} (requer sufixo .json e Content-Type: application/json). Cota diária NÃO incrementada.`;
  } else if (params.status === 422) {
    diagnosis = `HTTP 422 (${params.statusText || 'Unprocessable Entity'}): Parâmetro/termo recusado pela ${providerLabel}.`;
  } else if (params.status === 429) {
    const rateParts: string[] = [];
    if (params.rateLimitRemaining !== null) {
      rateParts.push(`X-RateLimit-Remaining: ${params.rateLimitRemaining}`);
    }
    if (params.retryAfter !== null) {
      rateParts.push(`Retry-After: ${params.retryAfter}`);
    }
    const rateSuffix = rateParts.length > 0 ? ` (${rateParts.join(' · ')})` : '';
    diagnosis = `HTTP 429 (${params.statusText || 'Too Many Requests'}): Limite de IP ou franquia diária da ${providerLabel} atingido${rateSuffix}.`;
  } else if (params.status === 404) {
    diagnosis = `HTTP 404 (${params.statusText || 'Not Found'}): Produto/GTIN não encontrado na base da ${providerLabel}.`;
  } else {
    diagnosis = `HTTP ${params.status}${params.statusText ? ` (${params.statusText})` : ''}: Retorno inesperado da ${providerLabel}.`;
  }

  if (providerMessage) {
    diagnosis = `${diagnosis} Resposta exata da API: "${providerMessage}"`;
  }

  return {
    provider: params.provider,
    endpoint: params.endpoint,
    status: params.status,
    status_text: params.statusText,
    retry_after: params.retryAfter,
    rate_limit_remaining: params.rateLimitRemaining,
    raw_body: params.rawBody.slice(0, 4000),
    provider_message: providerMessage,
    diagnosis,
  };
}

/**
 * Normaliza um objeto de produto retornado pela Bluesoft Cosmos (`/gtins/{gtin}.json` ou item de
 * `/products.json?query=...`) para o schema exato de `bluesoft_cosmos_sandbox`.
 */
export function buildBluesoftSandboxRecordFromProduct(params: {
  id: string;
  apiCallId: string;
  provider?: BluesoftSandboxProvider;
  consumesQuota?: boolean;
  sourceCatalogId: string | null;
  sourceDescription: string;
  lookupMode: BluesoftSandboxLookupMode;
  inputTerm: string;
  totalMatches: number;
  httpStatus: number;
  productPayload: Record<string, unknown>;
  rawPayload: Record<string, unknown>;
  fetchedAt: string;
}): BluesoftSandboxRecord {
  const prod = params.productPayload;
  const provider = params.provider ?? 'BLUESOFT_COSMOS';

  const rawGtin =
    typeof prod.gtin === 'string' || typeof prod.gtin === 'number'
      ? String(prod.gtin).trim()
      : null;
  const gtin = rawGtin && rawGtin.length > 0 ? rawGtin : null;

  const description =
    readStr(prod, ['description', 'name', 'title']) ||
    (params.httpStatus >= 400
      ? `Sem retorno da Bluesoft (HTTP ${params.httpStatus})`
      : 'Sem descrição retornada');

  let brandName: string | null = null;
  if (typeof prod.brand === 'string' && prod.brand.trim().length > 0) {
    brandName = prod.brand.trim();
  } else if (prod.brand && typeof prod.brand === 'object' && !Array.isArray(prod.brand)) {
    const b = readStr(prod.brand as Record<string, unknown>, ['name', 'description']);
    brandName = b || null;
  }

  let gpcCode: string | null = null;
  let gpcDescription: string | null = null;
  if (prod.gpc && typeof prod.gpc === 'object' && !Array.isArray(prod.gpc)) {
    const gpc = prod.gpc as Record<string, unknown>;
    gpcCode = readStr(gpc, ['code']) || null;
    gpcDescription = readStr(gpc, ['description', 'name']) || null;
  }

  let ncmCode: string | null = null;
  let ncmDescription: string | null = null;
  if (prod.ncm && typeof prod.ncm === 'object' && !Array.isArray(prod.ncm)) {
    const ncm = prod.ncm as Record<string, unknown>;
    ncmCode = readStr(ncm, ['code']) || null;
    ncmDescription = readStr(ncm, ['description', 'full_description']) || null;
  }

  const consumesQuota =
    params.consumesQuota ??
    doesSandboxRecordConsumeBluesoftQuota({
      provider,
      consumes_quota: true,
      http_status: params.httpStatus,
    });

  return {
    id: params.id,
    api_call_id: params.apiCallId,
    provider,
    consumes_quota: consumesQuota,
    source_catalog_id: params.sourceCatalogId,
    source_description: params.sourceDescription,
    lookup_mode: params.lookupMode,
    input_term: params.inputTerm,
    total_matches: params.totalMatches,
    gtin,
    http_status: params.httpStatus,
    description,
    brand_name: brandName,
    gpc_code: gpcCode,
    gpc_description: gpcDescription,
    ncm_code: ncmCode,
    ncm_description: ncmDescription,
    categories: gpcDescription,
    net_weight: parseWeightValue(prod.net_weight),
    gross_weight: parseWeightValue(prod.gross_weight),
    commercial_unit: extractCommercialUnit(prod),
    avg_price: parseNullableNumber(prod.avg_price),
    min_price: parseNullableNumber(prod.min_price),
    max_price: parseNullableNumber(prod.max_price),
    thumbnail: parseSafeHttpsUrl(prod.thumbnail),
    raw_payload: params.rawPayload,
    fetched_at: params.fetchedAt,
  };
}

/**
 * Normaliza um produto retornado pelo Open Food Facts (`/api/v2/product/{gtin}.json` ou item de
 * `/cgi/search.pl?...`) para o mesmo schema da coleção `bluesoft_cosmos_sandbox`.
 */
export function buildSandboxRecordFromOpenFoodFacts(params: {
  id: string;
  apiCallId: string;
  sourceCatalogId: string | null;
  sourceDescription: string;
  lookupMode: BluesoftSandboxLookupMode;
  inputTerm: string;
  totalMatches: number;
  httpStatus: number;
  productPayload: Record<string, unknown>;
  rawPayload: Record<string, unknown>;
  fetchedAt: string;
}): BluesoftSandboxRecord {
  const prod = params.productPayload;

  const rawCode =
    typeof prod.code === 'string' || typeof prod.code === 'number'
      ? String(prod.code).trim()
      : params.lookupMode === 'GTIN' && params.httpStatus >= 200 && params.httpStatus < 300
        ? params.inputTerm
        : null;
  const gtin = rawCode && rawCode.length > 0 ? rawCode : null;

  const description =
    readStr(prod, [
      'product_name',
      'product_name_pt',
      'generic_name_pt',
      'generic_name',
      'abbreviated_product_name',
    ]) ||
    (params.httpStatus >= 400
      ? `Sem retorno do Open Food Facts (HTTP ${params.httpStatus})`
      : 'Sem descrição retornada');

  const brandName = readStr(prod, ['brands', 'brand_owner']) || null;
  const quantity = readStr(prod, ['quantity', 'product_quantity']);
  const categories =
    readStr(prod, ['categories', 'categories_lc']) ||
    (Array.isArray(prod.categories_tags)
      ? prod.categories_tags
          .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
          .slice(0, 6)
          .join(', ')
      : '') ||
    null;

  const thumbnail =
    parseSafeHttpsUrl(prod.image_front_small_url) ??
    parseSafeHttpsUrl(prod.image_front_url) ??
    parseSafeHttpsUrl(prod.image_small_url) ??
    parseSafeHttpsUrl(prod.image_url);

  const packaging = readStr(prod, ['packaging', 'serving_size']) || null;

  return {
    id: params.id,
    api_call_id: params.apiCallId,
    provider: 'OPEN_FOOD_FACTS',
    consumes_quota: false,
    source_catalog_id: params.sourceCatalogId,
    source_description: params.sourceDescription,
    lookup_mode: params.lookupMode,
    input_term: params.inputTerm,
    total_matches: params.totalMatches,
    gtin,
    http_status: params.httpStatus,
    description,
    brand_name: brandName,
    gpc_code: null,
    gpc_description: categories,
    ncm_code: null,
    ncm_description: null,
    categories,
    net_weight: quantity ? parseWeightValue(quantity) : null,
    gross_weight: null,
    commercial_unit: packaging,
    avg_price: null,
    min_price: null,
    max_price: null,
    thumbnail,
    raw_payload: params.rawPayload,
    fetched_at: params.fetchedAt,
  };
}

/**
 * Remove valores `undefined` recursivamente antes de persistir no Firestore,
 * preservando integralmente o `raw_payload` JSON retornado pela API.
 */
function stripUndefinedDeep(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = stripUndefinedDeep(v);
    }
  }
  return out;
}

/**
 * Store Firestore estritamente isolado para o Sandbox Bluesoft:
 * - Leitura somente-leitura de `global_products_catalog` (JAMAIS escreve lá).
 * - Escrita e exclusão 100% restritas à coleção `bluesoft_cosmos_sandbox`.
 */
export class FirestoreBluesoftSandboxStore implements BluesoftSandboxStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listCatalogDocsReadOnly(
    limit = 2000,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db
      .collection(BLUESOFT_SANDBOX_CATALOG_READ_COLLECTION)
      .limit(limit)
      .get();
    return snap.docs.map((doc) => ({
      id: doc.id,
      ...(doc.data() as Record<string, unknown>),
    }));
  }

  async listSandboxItems(limit = 500): Promise<BluesoftSandboxRecord[]> {
    const snap = await this.db
      .collection(BLUESOFT_SANDBOX_COLLECTION)
      .orderBy('fetched_at', 'desc')
      .limit(limit)
      .get();

    return snap.docs.map((doc) => {
      const data = (doc.data() as Record<string, unknown>) ?? {};
      const provider: BluesoftSandboxProvider =
        data.provider === 'OPEN_FOOD_FACTS' ? 'OPEN_FOOD_FACTS' : 'BLUESOFT_COSMOS';
      const httpStatus = typeof data.http_status === 'number' ? data.http_status : 0;
      const consumesQuota =
        typeof data.consumes_quota === 'boolean'
          ? data.consumes_quota
          : doesSandboxRecordConsumeBluesoftQuota({
              provider,
              consumes_quota: true,
              http_status: httpStatus,
            });
      const gpcDescription = typeof data.gpc_description === 'string' ? data.gpc_description : null;
      const categories =
        typeof data.categories === 'string' ? data.categories : gpcDescription;

      return {
        id: doc.id,
        api_call_id:
          typeof data.api_call_id === 'string' && data.api_call_id.length > 0
            ? data.api_call_id
            : doc.id,
        provider,
        consumes_quota: consumesQuota,
        source_catalog_id:
          typeof data.source_catalog_id === 'string' ? data.source_catalog_id : null,
        source_description: typeof data.source_description === 'string' ? data.source_description : '',
        lookup_mode: data.lookup_mode === 'TEXT_SEARCH' ? 'TEXT_SEARCH' : 'GTIN',
        input_term: typeof data.input_term === 'string' ? data.input_term : '',
        total_matches: typeof data.total_matches === 'number' ? data.total_matches : 0,
        gtin: typeof data.gtin === 'string' ? data.gtin : null,
        http_status: httpStatus,
        description: typeof data.description === 'string' ? data.description : '',
        brand_name: typeof data.brand_name === 'string' ? data.brand_name : null,
        gpc_code: typeof data.gpc_code === 'string' ? data.gpc_code : null,
        gpc_description: gpcDescription,
        ncm_code: typeof data.ncm_code === 'string' ? data.ncm_code : null,
        ncm_description: typeof data.ncm_description === 'string' ? data.ncm_description : null,
        categories,
        net_weight:
          typeof data.net_weight === 'number' || typeof data.net_weight === 'string'
            ? data.net_weight
            : null,
        gross_weight:
          typeof data.gross_weight === 'number' || typeof data.gross_weight === 'string'
            ? data.gross_weight
            : null,
        commercial_unit: typeof data.commercial_unit === 'string' ? data.commercial_unit : null,
        avg_price: typeof data.avg_price === 'number' ? data.avg_price : null,
        min_price: typeof data.min_price === 'number' ? data.min_price : null,
        max_price: typeof data.max_price === 'number' ? data.max_price : null,
        thumbnail: parseSafeHttpsUrl(data.thumbnail),
        raw_payload:
          data.raw_payload && typeof data.raw_payload === 'object' && !Array.isArray(data.raw_payload)
            ? (data.raw_payload as Record<string, unknown>)
            : {},
        fetched_at: typeof data.fetched_at === 'string' ? data.fetched_at : '',
      };
    });
  }

  async saveSandboxRecord(record: BluesoftSandboxRecord): Promise<void> {
    const clean = stripUndefinedDeep(record) as Record<string, unknown>;
    await this.db.collection(BLUESOFT_SANDBOX_COLLECTION).doc(record.id).set(clean);
  }

  async deleteAllSandboxItems(): Promise<number> {
    let totalDeleted = 0;
    while (true) {
      const snap = await this.db.collection(BLUESOFT_SANDBOX_COLLECTION).limit(400).get();
      if (snap.empty) break;
      const batch = this.db.batch();
      for (const doc of snap.docs) {
        batch.delete(doc.ref);
      }
      await batch.commit();
      totalDeleted += snap.size;
      if (snap.size < 400) break;
    }
    return totalDeleted;
  }
}

/**
 * Lista os candidatos do `global_products_catalog` (somente leitura), classifica em
 * `has_ean: true` vs. `has_ean: false` e cruza em memória com `bluesoft_cosmos_sandbox`
 * para indicar `already_tested`.
 */
export async function listBluesoftSandboxCatalogCandidates(deps?: {
  store?: BluesoftSandboxStore;
  now?: Date;
  envSource?: NodeJS.ProcessEnv;
}): Promise<{
  candidates: BluesoftSandboxCatalogCandidate[];
  counts: {
    total: number;
    with_ean: number;
    without_ean: number;
    scale_codes: number;
    already_tested: number;
  };
  today_api_calls_count: number;
  daily_quota_limit: number;
  has_server_token: boolean;
}> {
  const store = deps?.store ?? new FirestoreBluesoftSandboxStore();
  const envSource = deps?.envSource ?? process.env;
  const now = deps?.now ?? new Date();

  const [catalogDocs, sandboxItems] = await Promise.all([
    store.listCatalogDocsReadOnly(2000),
    store.listSandboxItems(1000).catch(() => []),
  ]);

  const testedByCatalogId = new Map<string, { count: number; lastAt: string }>();
  const testedByGtin = new Map<string, { count: number; lastAt: string }>();

  for (const item of sandboxItems) {
    if (item.source_catalog_id) {
      const prev = testedByCatalogId.get(item.source_catalog_id);
      testedByCatalogId.set(item.source_catalog_id, {
        count: (prev?.count ?? 0) + 1,
        lastAt:
          !prev || item.fetched_at > prev.lastAt ? item.fetched_at : prev.lastAt,
      });
    }
    if (item.lookup_mode === 'GTIN' && item.input_term) {
      const prev = testedByGtin.get(item.input_term);
      testedByGtin.set(item.input_term, {
        count: (prev?.count ?? 0) + 1,
        lastAt:
          !prev || item.fetched_at > prev.lastAt ? item.fetched_at : prev.lastAt,
      });
    }
  }

  let withEan = 0;
  let withoutEan = 0;
  let scaleCodes = 0;
  let alreadyTestedCount = 0;

  const candidates: BluesoftSandboxCatalogCandidate[] = catalogDocs.map((doc) => {
    const nestedTax =
      doc.taxonomy && typeof doc.taxonomy === 'object'
        ? (doc.taxonomy as Record<string, unknown>)
        : {};

    const eanClassification = classifySandboxCatalogEan([
      doc.gtin,
      doc.ean,
      doc.barcode,
      doc.id,
    ]);

    const descricao =
      readStr(doc, ['descricao', 'display_name', 'nome', 'descricao_original']) || doc.id;
    const categoriaMacro =
      readStr(doc, ['categoria_macro']) || readStr(nestedTax, ['categoria_macro']);
    const subcategoria =
      readStr(doc, ['subcategoria']) || readStr(nestedTax, ['subcategoria']);
    const produtoGenerico =
      readStr(doc, ['produto_generico', 'product_type_label']) ||
      readStr(nestedTax, ['produto_generico', 'product_type_label']);

    const testedMeta =
      testedByCatalogId.get(doc.id) ??
      (eanClassification.gtin ? testedByGtin.get(eanClassification.gtin) : undefined);

    const alreadyTested = Boolean(testedMeta && testedMeta.count > 0);

    if (eanClassification.has_ean) {
      withEan += 1;
    } else {
      withoutEan += 1;
      if (eanClassification.ean_kind === 'scale_code') {
        scaleCodes += 1;
      }
    }
    if (alreadyTested) {
      alreadyTestedCount += 1;
    }

    return {
      id: doc.id,
      gtin: eanClassification.gtin,
      raw_gtin: eanClassification.raw_gtin,
      has_ean: eanClassification.has_ean,
      ean_kind: eanClassification.ean_kind,
      recommended_mode: eanClassification.has_ean ? 'GTIN' : 'TEXT_SEARCH',
      descricao,
      categoria_macro: categoriaMacro,
      subcategoria,
      produto_generico: produtoGenerico,
      already_tested: alreadyTested,
      tested_count: testedMeta?.count ?? 0,
      last_tested_at: testedMeta?.lastAt ?? null,
    };
  });

  candidates.sort((a, b) => a.descricao.localeCompare(b.descricao, 'pt-BR'));

  return {
    candidates,
    counts: {
      total: candidates.length,
      with_ean: withEan,
      without_ean: withoutEan,
      scale_codes: scaleCodes,
      already_tested: alreadyTestedCount,
    },
    today_api_calls_count: countTodayBluesoftSandboxApiCalls(sandboxItems, now),
    daily_quota_limit: BLUESOFT_SANDBOX_DAILY_QUOTA_LIMIT,
    has_server_token: Boolean((envSource.BLUESOFT_COSMOS_TOKEN ?? '').trim().length > 0),
  };
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildSandboxRecordId(
  provider: BluesoftSandboxProvider,
  mode: BluesoftSandboxLookupMode,
  apiCallId: string,
  index: number,
): string {
  const provPrefix = provider === 'OPEN_FOOD_FACTS' ? 'off' : 'cosmos';
  const modePrefix = mode === 'GTIN' ? 'gtin' : 'text';
  return `${provPrefix}_${modePrefix}_${apiCallId}_${index}`;
}

async function readResponseWithRawText(
  response: Response,
): Promise<{ rawText: string; parsedJson: Record<string, unknown> }> {
  const rawText = await response.text().catch(() => '');
  if (!rawText.trim()) {
    return { rawText: '', parsedJson: {} };
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { rawText, parsedJson: parsed as Record<string, unknown> };
    }
    return { rawText, parsedJson: { data: parsed } };
  } catch {
    return { rawText, parsedJson: { raw_text: rawText.slice(0, 4000) } };
  }
}

/**
 * Executa consultas manuais isoladas na API oficial Bluesoft Cosmos (`https://cosmos.bluesoft.com.br/api/*.json`)
 * ou na fonte paralela gratuita Open Food Facts (`world.openfoodfacts.org` / `br.openfoodfacts.org`),
 * gravando EXCLUSIVAMENTE em `bluesoft_cosmos_sandbox`.
 * Nunca modifica `global_products_catalog`, `product_taxonomy` nem `store_category_trees`.
 */
export async function runBluesoftSandboxExtraction(
  params: {
    items: ReadonlyArray<BluesoftSandboxExtractInputItem>;
    provider?: BluesoftSandboxProvider;
    cosmosToken?: string;
    maxResultsPerText?: number;
  },
  deps?: {
    store?: BluesoftSandboxStore;
    fetchFn?: BluesoftFetchLike;
    delayMs?: number;
    timeoutMs?: number;
    nowFn?: () => Date;
    envSource?: NodeJS.ProcessEnv;
  },
): Promise<BluesoftSandboxExtractSummary> {
  const store = deps?.store ?? new FirestoreBluesoftSandboxStore();
  const fetchImpl = deps?.fetchFn ?? globalThis.fetch;
  const delayMs = deps?.delayMs ?? BLUESOFT_SANDBOX_DEFAULT_DELAY_MS;
  const timeoutMs = deps?.timeoutMs ?? DEFAULT_BLUESOFT_TIMEOUT_MS;
  const nowFn = deps?.nowFn ?? (() => new Date());
  const envSource = deps?.envSource ?? process.env;
  const provider: BluesoftSandboxProvider = params.provider ?? 'BLUESOFT_COSMOS';

  // Prioridade estrita: token informado na interface (.trim()) sempre sobrescreve process.env
  const uiToken = (params.cosmosToken ?? '').trim();
  const serverToken = (envSource.BLUESOFT_COSMOS_TOKEN ?? '').trim();
  const effectiveToken = uiToken.length > 0 ? uiToken : serverToken;

  if (provider === 'BLUESOFT_COSMOS' && !effectiveToken) {
    throw new Error(
      'Token X-Cosmos-Token ausente. Cole o token no campo do Sandbox ou configure BLUESOFT_COSMOS_TOKEN no servidor.',
    );
  }

  const maxResultsPerText = Math.max(
    1,
    Math.min(10, Math.floor(params.maxResultsPerText ?? BLUESOFT_SANDBOX_DEFAULT_MAX_RESULTS_PER_TEXT)),
  );

  const outcomes: BluesoftSandboxExtractItemOutcome[] = [];
  const savedRecords: BluesoftSandboxRecord[] = [];
  let apiCallsExecuted = 0;
  let quotaCallsConsumed = 0;
  let stoppedReason: string | undefined;

  for (let idx = 0; idx < params.items.length; idx += 1) {
    const item = params.items[idx]!;
    if (idx > 0 && delayMs > 0) {
      await sleepMs(delayMs);
    }

    const sourceCatalogId =
      typeof item.catalogId === 'string' && item.catalogId.trim().length > 0
        ? item.catalogId.trim()
        : null;
    const sourceDescription = item.description.trim();
    const mode: BluesoftSandboxLookupMode = item.mode;
    const cleanGtin = (item.gtin ?? '').replace(/[\s-]+/g, '').trim();

    if (mode === 'GTIN' && !/^\d{8,14}$/.test(cleanGtin)) {
      outcomes.push({
        provider,
        source_catalog_id: sourceCatalogId,
        source_description: sourceDescription,
        lookup_mode: mode,
        input_term: cleanGtin || sourceDescription,
        http_status: 400,
        status_text: 'Bad Request',
        consumes_quota: false,
        saved_count: 0,
        total_matches: 0,
        ok: false,
        error_message: 'GTIN inválido para consulta por EAN (esperado 8 a 14 dígitos numéricos).',
      });
      continue;
    }

    const inputTerm = mode === 'GTIN' ? cleanGtin : sourceDescription;

    // URLs estritamente ancoradas nos hosts oficiais (previne SSRF)
    const targetUrl =
      provider === 'OPEN_FOOD_FACTS'
        ? mode === 'GTIN'
          ? `${OPEN_FOOD_FACTS_GTIN_BASE}/${encodeURIComponent(cleanGtin)}.json`
          : `${OPEN_FOOD_FACTS_SEARCH_URL}?search_terms=${encodeURIComponent(sourceDescription)}&search_simple=1&action=process&json=1&page_size=${maxResultsPerText}`
        : mode === 'GTIN'
          ? `${BLUESOFT_COSMOS_OFFICIAL_API_BASE}/gtins/${encodeURIComponent(cleanGtin)}.json`
          : `${BLUESOFT_COSMOS_OFFICIAL_API_BASE}/products.json?query=${encodeURIComponent(sourceDescription)}&per_page=${maxResultsPerText}`;

    const requestHeaders: Record<string, string> =
      provider === 'OPEN_FOOD_FACTS'
        ? {
            'User-Agent': OPEN_FOOD_FACTS_USER_AGENT,
            Accept: 'application/json',
          }
        : {
            'X-Cosmos-Token': effectiveToken,
            'User-Agent': 'Cosmos-API-Request',
            'Content-Type': 'application/json',
            Accept: 'application/json',
          };

    const apiCallId = `${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const fetchedAt = nowFn().toISOString();

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    let httpStatus = 0;
    let statusText = '';
    let retryAfter: string | null = null;
    let rateLimitRemaining: string | null = null;
    let rawBodyText = '';
    let rawJson: Record<string, unknown> = {};
    let networkErrorMessage: string | undefined;

    try {
      apiCallsExecuted += 1;
      const response = await fetchImpl(targetUrl, {
        method: 'GET',
        headers: requestHeaders,
        signal: controller.signal,
      });
      httpStatus = response.status;
      statusText = response.statusText ?? '';
      retryAfter = response.headers.get('retry-after');
      rateLimitRemaining =
        response.headers.get('x-ratelimit-remaining') ??
        response.headers.get('x-rate-limit-remaining');

      const body = await readResponseWithRawText(response);
      rawBodyText = body.rawText;
      rawJson = body.parsedJson;
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      httpStatus = isAbort ? 504 : 502;
      statusText = isAbort ? 'Gateway Timeout' : 'Bad Gateway';
      networkErrorMessage = isAbort
        ? `Timeout ao consultar ${provider === 'BLUESOFT_COSMOS' ? 'a API Bluesoft Cosmos' : 'o Open Food Facts'}.`
        : `Falha de rede ao consultar ${provider === 'BLUESOFT_COSMOS' ? 'a API Bluesoft Cosmos' : 'o Open Food Facts'}.`;
      rawBodyText = networkErrorMessage;
      rawJson = { error: networkErrorMessage };
    } finally {
      clearTimeout(timeout);
    }

    const consumesQuota = doesSandboxRecordConsumeBluesoftQuota({
      provider,
      consumes_quota: true,
      http_status: httpStatus,
    });
    if (consumesQuota) {
      quotaCallsConsumed += 1;
    }

    let httpDiagnostics: BluesoftSandboxHttpDiagnostics | undefined;
    let rawPayloadToPersist: Record<string, unknown> = rawJson;

    if (httpStatus !== 200) {
      httpDiagnostics = buildHttpErrorDiagnosis({
        provider,
        endpoint: targetUrl,
        status: httpStatus,
        statusText,
        retryAfter,
        rateLimitRemaining,
        rawBody: rawBodyText,
        parsedBody: rawJson,
      });
      rawPayloadToPersist = {
        ...rawJson,
        _http_diagnostics: httpDiagnostics,
      };
    }

    const recordsToSave: BluesoftSandboxRecord[] = [];

    if (provider === 'OPEN_FOOD_FACTS') {
      if (mode === 'GTIN') {
        const offFound =
          httpStatus === 200 &&
          rawJson.status !== 0 &&
          rawJson.product &&
          typeof rawJson.product === 'object' &&
          !Array.isArray(rawJson.product);
        const effectiveStatus = !offFound && httpStatus === 200 ? 404 : httpStatus;
        const productPayload = offFound
          ? (rawJson.product as Record<string, unknown>)
          : {
              product_name:
                effectiveStatus === 404
                  ? 'Produto não encontrado no Open Food Facts'
                  : `Sem retorno do Open Food Facts (HTTP ${effectiveStatus})`,
            };
        recordsToSave.push(
          buildSandboxRecordFromOpenFoodFacts({
            id: buildSandboxRecordId('OPEN_FOOD_FACTS', 'GTIN', apiCallId, 0),
            apiCallId,
            sourceCatalogId,
            sourceDescription,
            lookupMode: 'GTIN',
            inputTerm,
            totalMatches: offFound ? 1 : 0,
            httpStatus: effectiveStatus,
            productPayload,
            rawPayload: rawPayloadToPersist,
            fetchedAt,
          }),
        );
      } else {
        const isOk = httpStatus >= 200 && httpStatus < 300;
        const productsRaw =
          isOk && Array.isArray(rawJson.products)
            ? rawJson.products.filter(
                (p): p is Record<string, unknown> =>
                  Boolean(p && typeof p === 'object' && !Array.isArray(p)),
              )
            : [];
        const totalCountRaw = parseNullableNumber(rawJson.count);
        const totalMatches =
          totalCountRaw !== null ? Math.max(0, Math.floor(totalCountRaw)) : productsRaw.length;

        if (isOk && productsRaw.length > 0) {
          const sliced = productsRaw.slice(0, maxResultsPerText);
          for (let pIdx = 0; pIdx < sliced.length; pIdx += 1) {
            recordsToSave.push(
              buildSandboxRecordFromOpenFoodFacts({
                id: buildSandboxRecordId('OPEN_FOOD_FACTS', 'TEXT_SEARCH', apiCallId, pIdx),
                apiCallId,
                sourceCatalogId,
                sourceDescription,
                lookupMode: 'TEXT_SEARCH',
                inputTerm,
                totalMatches,
                httpStatus,
                productPayload: sliced[pIdx]!,
                rawPayload: rawPayloadToPersist,
                fetchedAt,
              }),
            );
          }
        } else {
          recordsToSave.push(
            buildSandboxRecordFromOpenFoodFacts({
              id: buildSandboxRecordId('OPEN_FOOD_FACTS', 'TEXT_SEARCH', apiCallId, 0),
              apiCallId,
              sourceCatalogId,
              sourceDescription,
              lookupMode: 'TEXT_SEARCH',
              inputTerm,
              totalMatches: 0,
              httpStatus,
              productPayload: {
                product_name:
                  httpStatus === 200
                    ? 'Nenhum produto encontrado no Open Food Facts'
                    : `Sem retorno do Open Food Facts (HTTP ${httpStatus})`,
              },
              rawPayload: rawPayloadToPersist,
              fetchedAt,
            }),
          );
        }
      }
    } else if (mode === 'GTIN') {
      const isOk = httpStatus >= 200 && httpStatus < 300;
      const totalMatches = isOk ? 1 : 0;
      recordsToSave.push(
        buildBluesoftSandboxRecordFromProduct({
          id: buildSandboxRecordId('BLUESOFT_COSMOS', 'GTIN', apiCallId, 0),
          apiCallId,
          provider: 'BLUESOFT_COSMOS',
          consumesQuota,
          sourceCatalogId,
          sourceDescription,
          lookupMode: 'GTIN',
          inputTerm,
          totalMatches,
          httpStatus,
          productPayload: isOk
            ? rawJson
            : {
                description:
                  httpDiagnostics?.provider_message
                    ? `HTTP ${httpStatus}: ${httpDiagnostics.provider_message}`
                    : `Sem retorno da Bluesoft (HTTP ${httpStatus})`,
              },
          rawPayload: rawPayloadToPersist,
          fetchedAt,
        }),
      );
    } else {
      const isOk = httpStatus >= 200 && httpStatus < 300;
      const productsRaw =
        isOk && Array.isArray(rawJson.products)
          ? rawJson.products.filter(
              (p): p is Record<string, unknown> =>
                Boolean(p && typeof p === 'object' && !Array.isArray(p)),
            )
          : [];
      const totalCountRaw = parseNullableNumber(rawJson.total_count);
      const totalMatches =
        totalCountRaw !== null ? Math.max(0, Math.floor(totalCountRaw)) : productsRaw.length;

      if (isOk && productsRaw.length > 0) {
        const sliced = productsRaw.slice(0, maxResultsPerText);
        for (let pIdx = 0; pIdx < sliced.length; pIdx += 1) {
          recordsToSave.push(
            buildBluesoftSandboxRecordFromProduct({
              id: buildSandboxRecordId('BLUESOFT_COSMOS', 'TEXT_SEARCH', apiCallId, pIdx),
              apiCallId,
              provider: 'BLUESOFT_COSMOS',
              consumesQuota,
              sourceCatalogId,
              sourceDescription,
              lookupMode: 'TEXT_SEARCH',
              inputTerm,
              totalMatches,
              httpStatus,
              productPayload: sliced[pIdx]!,
              rawPayload: rawPayloadToPersist,
              fetchedAt,
            }),
          );
        }
      } else {
        recordsToSave.push(
          buildBluesoftSandboxRecordFromProduct({
            id: buildSandboxRecordId('BLUESOFT_COSMOS', 'TEXT_SEARCH', apiCallId, 0),
            apiCallId,
            provider: 'BLUESOFT_COSMOS',
            consumesQuota,
            sourceCatalogId,
            sourceDescription,
            lookupMode: 'TEXT_SEARCH',
            inputTerm,
            totalMatches: 0,
            httpStatus,
            productPayload: {
              description:
                httpStatus === 200
                  ? 'Nenhum produto encontrado na busca por descrição'
                  : httpDiagnostics?.provider_message
                    ? `HTTP ${httpStatus}: ${httpDiagnostics.provider_message}`
                    : `Sem retorno da Bluesoft (HTTP ${httpStatus})`,
            },
            rawPayload: rawPayloadToPersist,
            fetchedAt,
          }),
        );
      }
    }

    for (const rec of recordsToSave) {
      await store.saveSandboxRecord(rec);
      savedRecords.push(rec);
    }

    const effectiveOutcomeStatus = recordsToSave[0]?.http_status ?? httpStatus;
    const outcomeOk = effectiveOutcomeStatus >= 200 && effectiveOutcomeStatus < 300;

    outcomes.push({
      provider,
      source_catalog_id: sourceCatalogId,
      source_description: sourceDescription,
      lookup_mode: mode,
      input_term: inputTerm,
      http_status: effectiveOutcomeStatus,
      status_text: statusText,
      consumes_quota: consumesQuota,
      saved_count: recordsToSave.length,
      total_matches: recordsToSave[0]?.total_matches ?? 0,
      ok: outcomeOk,
      ...(networkErrorMessage
        ? { error_message: networkErrorMessage }
        : httpDiagnostics
          ? { error_message: httpDiagnostics.diagnosis }
          : {}),
      ...(httpDiagnostics ? { http_diagnostics: httpDiagnostics } : {}),
    });

    // Para Bluesoft Cosmos, interrompe imediatamente o lote em 401/403/415/429 para não desperdiçar tentativas
    if (
      provider === 'BLUESOFT_COSMOS' &&
      (httpStatus === 401 || httpStatus === 403 || httpStatus === 415 || httpStatus === 429)
    ) {
      stoppedReason =
        httpDiagnostics?.diagnosis ??
        `Execução interrompida pela Bluesoft Cosmos (HTTP ${httpStatus}).`;
      break;
    }
  }

  const allItemsAfter = await store.listSandboxItems(1000).catch(() => savedRecords);
  const todayApiCallsCount = countTodayBluesoftSandboxApiCalls(allItemsAfter, nowFn());

  return {
    ok: !stoppedReason,
    provider,
    requested_items: params.items.length,
    api_calls_executed: apiCallsExecuted,
    quota_calls_consumed: quotaCallsConsumed,
    saved_records_count: savedRecords.length,
    today_api_calls_count: todayApiCallsCount,
    daily_quota_limit: BLUESOFT_SANDBOX_DAILY_QUOTA_LIMIT,
    ...(stoppedReason ? { stopped_reason: stoppedReason } : {}),
    outcomes,
    saved_records: savedRecords,
  };
}
