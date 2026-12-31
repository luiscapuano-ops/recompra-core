import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  isGenericStorePlaceholder,
  normalizarSupermercado,
  slugifySupermercadoRede,
} from '../engines/ingestion.ts';
import { isValidCanonicalProductTypeKey } from '../engines/taxonomy.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  AUDIT_SHOPPING_SESSIONS_COLLECTION,
  resolveOfficialPartnerNetwork,
} from './shoppingSessionsFeedbackService.ts';

export const QUOTE_MATCH_MIN_RATE = 0.75;
export const QUOTE_MATCH_WINDOW_DAYS = 7;
export const QUOTE_MATCH_WINDOW_MS = QUOTE_MATCH_WINDOW_DAYS * 24 * 60 * 60 * 1000;

const SAO_PAULO_UTC_OFFSET_MS = -3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

const CANCELLED_SESSION_STATUSES = new Set(['cancelled', 'cancelada', 'canceled']);
const EXCLUDED_QUOTE_ITEM_STATUSES = new Set([
  'cancelled',
  'cancelado',
  'canceled',
  'removed',
  'removido',
]);

export interface QuoteSessionSnapshot {
  id: string;
  collectionPath: string;
  doc: Record<string, unknown>;
}

export interface ReceiptQuoteMatchCandidate {
  sessionId: string;
  collectionPath: string;
  matchRate: number;
  rawMatchRate: number;
  matchedItemsCount: number;
  quotedItemsCount: number;
  sameMarket: boolean;
  quoteMarketName: string | null;
  quoteMarketSlug: string;
  quoteDateIso: string;
  proximityMs: number;
}

export interface ReceiptQuoteLinkPayload {
  uid: string;
  compraId: string;
  quoteId: string;
  quoteCollectionPath: string;
  matchRate: number;
  matchedItemsCount: number;
  quotedItemsCount: number;
  actualMarket: string | null;
  linkedAtIso: string;
}

export type AtomicLinkOutcome =
  | { linked: true }
  | {
      linked: false;
      reason:
        | 'receipt_already_linked'
        | 'quote_already_linked'
        | 'receipt_not_found'
        | 'quote_not_found';
    };

export interface ReceiptQuoteMatchStore {
  listUserQuoteSessions(uid: string, limit?: number): Promise<QuoteSessionSnapshot[]>;
  linkReceiptAndQuoteAtomic(payload: ReceiptQuoteLinkPayload): Promise<AtomicLinkOutcome>;
}

export type ReceiptQuoteMatchStatus =
  | 'linked'
  | 'already_linked'
  | 'empty_receipt_keys'
  | 'missing_receipt_date'
  | 'no_eligible_quote'
  | 'no_match_above_threshold'
  | 'concurrency_aborted';

export interface ReceiptQuoteMatchResult {
  status: ReceiptQuoteMatchStatus;
  compraId: string;
  linked_quote_id: string | null;
  quote_match_rate: number | null;
  matched_items_count: number;
  quoted_items_count: number;
  actual_market: string | null;
  linked_at: string | null;
  quote_collection_path: string | null;
  candidates_evaluated: number;
  candidates_above_threshold: number;
}

export interface ReconcileUserQuoteMatchesSummary {
  purchases_evaluated: number;
  already_linked: number;
  matched_and_linked: number;
  unmatched: number;
  matches: Array<{
    compra_id: string;
    quote_id: string;
    match_rate: number;
    matched_items_count: number;
    quoted_items_count: number;
    actual_market: string | null;
  }>;
}

function readFirstNonEmptyString(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): string {
  if (!obj) return '';
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function readFirstObject(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): Record<string, unknown> | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return val as Record<string, unknown>;
    }
  }
  return null;
}

function hasNonEmptyStringField(
  obj: Record<string, unknown> | null | undefined,
  key: string,
): boolean {
  if (!obj) return false;
  const val = obj[key];
  return typeof val === 'string' && val.trim().length > 0;
}

function readFirstNonNegativeNumber(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): number | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val.replace(',', '.').trim());
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }
  return null;
}

const SINGLE_UNDERSCORE_PRODUCT_KEY_REGEX = /^[a-z0-9]+(?:_[a-z0-9]+)+$/;

/**
 * Normaliza chaves de produto para cruzamento determinístico NF × Cotação.
 * Aceita tanto `product_type_key` canônico (`subcategoria__produto`) quanto `itemGenericoId`
 * colapsado com underscore simples (`subcategoria_produto`), descartando IDs sintéticos
 * de cross-sell (`cs_*`) quando não forem `product_type_key` canônicos válidos.
 */
export function normalizeProductKeyForMatch(rawKey: unknown): string | null {
  if (typeof rawKey !== 'string') return null;
  const lower = rawKey.trim().toLowerCase();
  if (!lower) return null;

  if (isValidCanonicalProductTypeKey(lower)) {
    return lower.replace(/_+/g, '_');
  }

  // Ignora IDs sintéticos de cross-sell (ex.: cs_123, cs_oferta_x)
  if (lower.startsWith('cs_')) {
    return null;
  }

  if (
    lower.length >= 5 &&
    /[a-z]/.test(lower) &&
    SINGLE_UNDERSCORE_PRODUCT_KEY_REGEX.test(lower)
  ) {
    return lower.replace(/_+/g, '_');
  }

  return null;
}

function normalizeMarketNameAndSlug(raw: string): {
  marketName: string;
  marketSlug: string;
} {
  const partner = resolveOfficialPartnerNetwork(raw);
  const marketName = partner?.redeNome || normalizarSupermercado(raw) || raw;
  const marketSlug = partner?.deparaRedeSlug || slugifySupermercadoRede(marketName);
  return { marketName, marketSlug };
}

export interface QuoteSessionResolvedSummary {
  status: string;
  marketName: string | null;
  marketSlug: string;
  storeId: string | null;
  selectedBasket: Record<string, unknown> | null;
  selectedBasketItems: Array<Record<string, unknown>>;
  totalItems: number;
  totalValue: number | null;
  createdAtIso: string | null;
  updatedAtIso: string | null;
}

function toRecordArray(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
  );
}

/**
 * Extrai de forma unificada os metadados e a cesta selecionada de `audit_shopping_sessions`,
 * suportando tanto o schema real do Recompra Mobile (`statusSessao`, `dataCriacaoSessao`,
 * `dataFechamentoSessao`, `mercadoEscolhidoFinal`, `cestasPorMercado`) quanto o schema legado.
 */
export function resolveQuoteSessionSummaryFields(
  sessionDoc: Record<string, unknown>,
): QuoteSessionResolvedSummary {
  const status =
    readFirstNonEmptyString(sessionDoc, [
      'statusSessao',
      'status_sessao',
      'status',
      'estado',
      'state',
    ]) || 'open';

  const finalMarketObj = readFirstObject(sessionDoc, [
    'mercadoEscolhidoFinal',
    'mercado_escolhido_final',
  ]);
  const cestasMap = readFirstObject(sessionDoc, ['cestasPorMercado', 'cestas_por_mercado']);

  const chosenStoreId =
    readFirstNonEmptyString(finalMarketObj, ['storeId', 'store_id', 'rede_slug', 'id']) || null;

  let selectedBasket: Record<string, unknown> | null = null;
  let selectedBasketStoreKey: string | null = chosenStoreId;

  if (cestasMap) {
    // 1) Busca direta pela chave `mercadoEscolhidoFinal.storeId`
    if (chosenStoreId) {
      const direct = cestasMap[chosenStoreId];
      if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
        selectedBasket = direct as Record<string, unknown>;
        selectedBasketStoreKey = chosenStoreId;
      } else {
        const lowerStoreId = chosenStoreId.toLowerCase();
        for (const [k, v] of Object.entries(cestasMap)) {
          if (k.toLowerCase() === lowerStoreId && v && typeof v === 'object' && !Array.isArray(v)) {
            selectedBasket = v as Record<string, unknown>;
            selectedBasketStoreKey = k;
            break;
          }
        }
      }
    }

    // 2) Fallback: cesta com `statusDecisao === "SELECIONADA_FINAL"` (ou `selecionada === true`)
    if (!selectedBasket) {
      for (const [k, v] of Object.entries(cestasMap)) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        const basket = v as Record<string, unknown>;
        const decision = readFirstNonEmptyString(basket, [
          'statusDecisao',
          'status_decisao',
        ]).toUpperCase();
        if (decision === 'SELECIONADA_FINAL' || basket.selecionada === true) {
          selectedBasket = basket;
          selectedBasketStoreKey =
            readFirstNonEmptyString(basket, ['storeId', 'store_id']) || k;
          break;
        }
      }
    }

    // 3) Fallback (ex.: sessão ABERTA sem decisão final): cesta com maior quantidade de itens
    if (!selectedBasket) {
      let bestCount = -1;
      for (const [k, v] of Object.entries(cestasMap)) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        const basket = v as Record<string, unknown>;
        const items = toRecordArray(basket.itens ?? basket.items);
        if (items.length > bestCount) {
          bestCount = items.length;
          selectedBasket = basket;
          if (!selectedBasketStoreKey && (items.length > 0 || bestCount === 0)) {
            selectedBasketStoreKey =
              readFirstNonEmptyString(basket, ['storeId', 'store_id']) || k;
          }
        }
      }
    }
  }

  const selectedBasketItems = selectedBasket
    ? toRecordArray(selectedBasket.itens ?? selectedBasket.items)
    : [];

  const marketCandidates: string[] = [];
  const pushIfNonEmpty = (val: string) => {
    if (val && !isGenericStorePlaceholder(val)) marketCandidates.push(val);
  };

  // Prioridade de mercado: mercadoEscolhidoFinal -> cesta selecionada -> campos legados no topo
  for (const key of [
    'nomeLoja',
    'nome_loja',
    'storeName',
    'store_name',
    'rede',
    'supermercado',
    'market',
    'storeId',
    'store_id',
  ]) {
    pushIfNonEmpty(readFirstNonEmptyString(finalMarketObj, [key]));
  }
  if (selectedBasket) {
    const decision = readFirstNonEmptyString(selectedBasket, [
      'statusDecisao',
      'status_decisao',
    ]).toUpperCase();
    if (chosenStoreId || decision === 'SELECIONADA_FINAL' || selectedBasket.selecionada === true) {
      for (const key of [
        'nomeLoja',
        'nome_loja',
        'storeName',
        'store_name',
        'rede',
        'supermercado',
        'market',
        'storeId',
        'store_id',
      ]) {
        pushIfNonEmpty(readFirstNonEmptyString(selectedBasket, [key]));
      }
      if (selectedBasketStoreKey) {
        pushIfNonEmpty(selectedBasketStoreKey);
      }
    }
  }
  for (const key of [
    'selected_market',
    'selectedMarket',
    'winning_market',
    'winningMarket',
    'best_market',
    'bestMarket',
    'rede',
    'supermercado',
    'supermarket',
    'mercado',
    'market',
    'store_name',
    'storeName',
    'store',
    'rede_slug',
  ]) {
    pushIfNonEmpty(readFirstNonEmptyString(sessionDoc, [key]));
  }

  let marketName: string | null = null;
  let marketSlug = '';
  if (marketCandidates.length > 0) {
    const resolved = normalizeMarketNameAndSlug(marketCandidates[0]!);
    marketName = resolved.marketName;
    marketSlug = resolved.marketSlug;
  }

  const topItemsFallback = toRecordArray(sessionDoc.items ?? sessionDoc.itens);
  const explicitTotalItems =
    readFirstNonNegativeNumber(finalMarketObj, [
      'totalItensFinal',
      'total_itens_final',
      'totalItens',
      'total_itens',
      'totalItems',
    ]) ??
    readFirstNonNegativeNumber(selectedBasket, [
      'totalItensFinal',
      'total_itens_final',
      'totalItens',
      'total_itens',
      'totalItems',
    ]) ??
    readFirstNonNegativeNumber(sessionDoc, [
      'totalItensFinal',
      'total_itens_final',
      'totalItems',
      'total_items',
      'totalItens',
    ]);

  const totalItems = Math.max(
    0,
    Math.round(
      explicitTotalItems ??
        (selectedBasketItems.length > 0 ? selectedBasketItems.length : topItemsFallback.length),
    ),
  );

  const totalValue =
    readFirstNonNegativeNumber(finalMarketObj, [
      'valorFinalCesta',
      'valor_final_cesta',
      'valorTotal',
      'valor_total',
      'totalValue',
      'total_value',
    ]) ??
    readFirstNonNegativeNumber(selectedBasket, [
      'valorFinalCesta',
      'valor_final_cesta',
      'valorTotal',
      'valor_total',
      'totalValue',
      'total_value',
    ]) ??
    readFirstNonNegativeNumber(sessionDoc, [
      'valorFinalCesta',
      'valor_final_cesta',
      'totalValue',
      'total_value',
      'valorTotal',
      'valor_total',
    ]);

  const createdParsed = parseFlexibleTimestamp(
    sessionDoc.dataCriacaoSessao ??
      sessionDoc.data_criacao_sessao ??
      sessionDoc.quoted_at ??
      sessionDoc.quotedAt ??
      sessionDoc.data_cotacao ??
      sessionDoc.dataCotacao ??
      sessionDoc.created_at ??
      sessionDoc.createdAt ??
      sessionDoc.timestamp,
  );
  const updatedParsed = parseFlexibleTimestamp(
    sessionDoc.dataFechamentoSessao ??
      sessionDoc.data_fechamento_sessao ??
      sessionDoc.updatedAt ??
      sessionDoc.updated_at ??
      sessionDoc.closedAt ??
      sessionDoc.closed_at ??
      sessionDoc.dataCriacaoSessao ??
      sessionDoc.data_criacao_sessao ??
      sessionDoc.createdAt ??
      sessionDoc.created_at,
  );

  return {
    status,
    marketName,
    marketSlug,
    storeId: selectedBasketStoreKey,
    selectedBasket,
    selectedBasketItems,
    totalItems,
    totalValue,
    createdAtIso: createdParsed?.iso ?? null,
    updatedAtIso: updatedParsed?.iso ?? null,
  };
}

interface ParsedTimestampInfo {
  ms: number;
  iso: string;
  isDateOnly: boolean;
  dateOnlyDayIndex: number | null;
  dateOnlyEndOfSpDayMs: number | null;
}

/**
 * Converte string ISO, date-only `YYYY-MM-DD`, Date, epoch ms ou Firestore Timestamp
 * em uma estrutura determinística preservando se a data original não contém horário.
 */
export function parseFlexibleTimestamp(raw: unknown): ParsedTimestampInfo | null {
  if (raw === null || raw === undefined) return null;

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;

    const dateOnlyMatch = trimmed.match(DATE_ONLY_REGEX);
    if (dateOnlyMatch) {
      const year = Number(dateOnlyMatch[1]);
      const month = Number(dateOnlyMatch[2]);
      const day = Number(dateOnlyMatch[3]);
      if (
        !Number.isInteger(year) ||
        !Number.isInteger(month) ||
        !Number.isInteger(day) ||
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > 31
      ) {
        return null;
      }
      const utcMidnightMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
      const dayIndex = Math.floor(utcMidnightMs / DAY_MS);
      // Fim do dia no fuso America/Sao_Paulo (UTC-3) = 23:59:59.999-03:00 = dia seguinte 02:59:59.999Z
      const endOfSpDayMs =
        Date.UTC(year, month - 1, day, 23, 59, 59, 999) - SAO_PAULO_UTC_OFFSET_MS;
      return {
        ms: utcMidnightMs,
        iso: new Date(utcMidnightMs).toISOString(),
        isDateOnly: true,
        dateOnlyDayIndex: dayIndex,
        dateOnlyEndOfSpDayMs: endOfSpDayMs,
      };
    }

    const parsedMs = Date.parse(trimmed);
    if (!Number.isFinite(parsedMs)) return null;
    return {
      ms: parsedMs,
      iso: new Date(parsedMs).toISOString(),
      isDateOnly: false,
      dateOnlyDayIndex: null,
      dateOnlyEndOfSpDayMs: null,
    };
  }

  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return {
      ms,
      iso: new Date(ms).toISOString(),
      isDateOnly: false,
      dateOnlyDayIndex: null,
      dateOnlyEndOfSpDayMs: null,
    };
  }

  if (raw instanceof Date) {
    const ms = raw.getTime();
    if (!Number.isFinite(ms)) return null;
    return {
      ms,
      iso: raw.toISOString(),
      isDateOnly: false,
      dateOnlyDayIndex: null,
      dateOnlyEndOfSpDayMs: null,
    };
  }

  if (typeof raw === 'object') {
    const obj = raw as {
      toDate?: () => Date;
      seconds?: unknown;
      _seconds?: unknown;
      nanoseconds?: unknown;
      _nanoseconds?: unknown;
    };
    if (typeof obj.toDate === 'function') {
      try {
        const dt = obj.toDate();
        if (dt instanceof Date && Number.isFinite(dt.getTime())) {
          return {
            ms: dt.getTime(),
            iso: dt.toISOString(),
            isDateOnly: false,
            dateOnlyDayIndex: null,
            dateOnlyEndOfSpDayMs: null,
          };
        }
      } catch {
        return null;
      }
    }
    const sec =
      typeof obj.seconds === 'number'
        ? obj.seconds
        : typeof obj._seconds === 'number'
          ? obj._seconds
          : null;
    if (sec !== null && Number.isFinite(sec)) {
      const nanos =
        typeof obj.nanoseconds === 'number'
          ? obj.nanoseconds
          : typeof obj._nanoseconds === 'number'
            ? obj._nanoseconds
            : 0;
      const ms = Math.round(sec * 1000 + nanos / 1e6);
      return {
        ms,
        iso: new Date(ms).toISOString(),
        isDateOnly: false,
        dateOnlyDayIndex: null,
        dateOnlyEndOfSpDayMs: null,
      };
    }
  }

  return null;
}

export function extractReceiptEmissionDate(
  purchaseDoc: Record<string, unknown>,
): ParsedTimestampInfo | null {
  const candidates = [
    purchaseDoc.data_emissao,
    purchaseDoc.dataEmissao,
    purchaseDoc.data_compra,
    purchaseDoc.dataCompra,
    purchaseDoc.data,
    purchaseDoc.date,
    purchaseDoc.created_at,
    purchaseDoc.createdAt,
  ];
  for (const cand of candidates) {
    const parsed = parseFlexibleTimestamp(cand);
    if (parsed) return parsed;
  }
  return null;
}

export function extractQuoteSessionDate(
  sessionDoc: Record<string, unknown>,
): ParsedTimestampInfo | null {
  const candidates = [
    sessionDoc.dataCriacaoSessao,
    sessionDoc.data_criacao_sessao,
    sessionDoc.quoted_at,
    sessionDoc.quotedAt,
    sessionDoc.data_cotacao,
    sessionDoc.dataCotacao,
    sessionDoc.created_at,
    sessionDoc.createdAt,
    sessionDoc.timestamp,
    sessionDoc.dataFechamentoSessao,
    sessionDoc.data_fechamento_sessao,
    sessionDoc.updated_at,
    sessionDoc.updatedAt,
    sessionDoc.closed_at,
    sessionDoc.closedAt,
  ];
  for (const cand of candidates) {
    const parsed = parseFlexibleTimestamp(cand);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Avalia se `0 <= (data_emissao_nf - data_cotacao) <= 7 dias`.
 * - Quando a NF possui horário real, valida exatamente `0 <= (nfMs - quoteMs) <= 7d`.
 * - Quando a NF é date-only (`YYYY-MM-DD`), compara em dias corridos no fuso SP (`UTC-3`),
 *   evitando falsos negativos quando a cotação ocorreu no mesmo dia da emissão da NF.
 */
export function evaluateQuoteWindow(
  nfDate: ParsedTimestampInfo,
  quoteDate: ParsedTimestampInfo,
  windowDays = QUOTE_MATCH_WINDOW_DAYS,
): { eligible: boolean; proximityMs: number } {
  const maxWindowMs = windowDays * DAY_MS;

  if (nfDate.isDateOnly && nfDate.dateOnlyDayIndex !== null && nfDate.dateOnlyEndOfSpDayMs !== null) {
    const quoteDayIndex =
      quoteDate.isDateOnly && quoteDate.dateOnlyDayIndex !== null
        ? quoteDate.dateOnlyDayIndex
        : Math.floor((quoteDate.ms + SAO_PAULO_UTC_OFFSET_MS) / DAY_MS);

    const diffDays = nfDate.dateOnlyDayIndex - quoteDayIndex;
    if (diffDays < 0 || diffDays > windowDays) {
      return { eligible: false, proximityMs: Number.POSITIVE_INFINITY };
    }
    const proximityMs = Math.max(0, nfDate.dateOnlyEndOfSpDayMs - quoteDate.ms);
    return { eligible: true, proximityMs };
  }

  const deltaMs = nfDate.ms - quoteDate.ms;
  if (deltaMs < 0 || deltaMs > maxWindowMs) {
    return { eligible: false, proximityMs: Number.POSITIVE_INFINITY };
  }
  return { eligible: true, proximityMs: deltaMs };
}

export function extractReceiptMarketInfo(purchaseDoc: Record<string, unknown>): {
  actualMarket: string | null;
  marketSlug: string;
} {
  const fields = [
    'estabelecimento',
    'supermercado',
    'mercado',
    'rede',
    'nome_fantasia',
    'razao_social',
    'store_name',
    'storeName',
  ];
  for (const field of fields) {
    const raw = readFirstNonEmptyString(purchaseDoc, [field]);
    if (!raw || isGenericStorePlaceholder(raw)) continue;
    const normalized = normalizarSupermercado(raw) || raw;
    const slug = slugifySupermercadoRede(normalized);
    return { actualMarket: normalized, marketSlug: slug };
  }
  return { actualMarket: null, marketSlug: '' };
}

export function extractQuoteMarketInfo(sessionDoc: Record<string, unknown>): {
  marketName: string | null;
  marketSlug: string;
} {
  const summary = resolveQuoteSessionSummaryFields(sessionDoc);
  return {
    marketName: summary.marketName,
    marketSlug: summary.marketSlug,
  };
}

/**
 * Extrai o conjunto único de chaves normalizadas presentes nos itens classificados da NF.
 */
export function extractReceiptProductTypeKeys(
  purchaseDoc: Record<string, unknown>,
  overrideItems?: ReadonlyArray<Record<string, unknown>>,
): Set<string> {
  const rawItems =
    overrideItems ??
    (Array.isArray(purchaseDoc.itens)
      ? purchaseDoc.itens
      : Array.isArray(purchaseDoc.items)
        ? purchaseDoc.items
        : []);

  const keys = new Set<string>();
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const rawPtk = readFirstNonEmptyString(item, [
      'product_type_key',
      'productTypeKey',
      'itemGenericoId',
      'item_generico_id',
    ]);
    const normalized = normalizeProductKeyForMatch(rawPtk);
    if (normalized) {
      keys.add(normalized);
    }
  }
  return keys;
}

/**
 * Extrai o conjunto único de chaves normalizadas presentes no snapshot de cotação
 * (suportando tanto `cestasPorMercado[storeId].itens[]` + `itemGenericoId` quanto arrays legados).
 */
export function extractQuoteProductTypeKeys(sessionDoc: Record<string, unknown>): Set<string> {
  const summary = resolveQuoteSessionSummaryFields(sessionDoc);

  const arrayFields = [
    'items',
    'itens',
    'quoted_items',
    'itens_cotados',
    'confirmed_items',
    'itens_confirmados',
    'cart_items',
    'selected_offers',
    'products',
    'produtos',
    'lista',
    'list_items',
  ] as const;

  const rawEntries: Array<Record<string, unknown>> = [...summary.selectedBasketItems];
  for (const field of arrayFields) {
    const arr = sessionDoc[field];
    if (!Array.isArray(arr)) continue;
    for (const el of arr) {
      if (el && typeof el === 'object' && !Array.isArray(el)) {
        rawEntries.push(el as Record<string, unknown>);
      }
    }
  }

  const keys = new Set<string>();
  for (const item of rawEntries) {
    const itemStatus = readFirstNonEmptyString(item, ['status', 'estado']).toLowerCase();
    if (
      (itemStatus && EXCLUDED_QUOTE_ITEM_STATUSES.has(itemStatus)) ||
      item.removed === true ||
      item.cancelled === true ||
      item.cancelado === true
    ) {
      continue;
    }

    const nested = readFirstObject(item, [
      'selected_offer',
      'confirmed_offer',
      'chosen_offer',
      'matched_offer',
      'offer',
      'confirmed_substitute',
      'chosen_substitute',
      'substitute',
      'substituto',
    ]);

    const rawPtk =
      readFirstNonEmptyString(item, [
        'product_type_key',
        'productTypeKey',
        'itemGenericoId',
        'item_generico_id',
        'original_product_type_key',
        'canonical_key',
      ]) ||
      readFirstNonEmptyString(nested, [
        'product_type_key',
        'productTypeKey',
        'itemGenericoId',
        'item_generico_id',
        'original_product_type_key',
        'canonical_key',
      ]);

    const normalized = normalizeProductKeyForMatch(rawPtk);
    if (normalized) {
      keys.add(normalized);
    }
  }
  return keys;
}

export function isQuoteSessionEligibleForMatching(
  sessionDoc: Record<string, unknown>,
  uid: string,
): boolean {
  // 1) Pertencimento estrito ao uid (quando presente no doc)
  const docUid = readFirstNonEmptyString(sessionDoc, ['uid', 'userId', 'user_id']);
  if (docUid && docUid !== uid) {
    return false;
  }

  // 2) Não pode já estar vinculada a outra NF (`linked_nf_id == null` ou ausente)
  if (hasNonEmptyStringField(sessionDoc, 'linked_nf_id')) {
    return false;
  }

  // 3) Exclui apenas cotações canceladas (aceita FECHADA, ABERTA, open, quoted, closed, etc.)
  const status = readFirstNonEmptyString(sessionDoc, [
    'statusSessao',
    'status_sessao',
    'status',
    'estado',
    'state',
  ]).toLowerCase();
  if (
    (status && CANCELLED_SESSION_STATUSES.has(status)) ||
    sessionDoc.cancelled === true ||
    sessionDoc.cancelada === true
  ) {
    return false;
  }

  return true;
}

function roundMatchRate(rate: number): number {
  return Math.round(rate * 10_000) / 10_000;
}

/**
 * Avalia e ordena determinísticamente todas as cotações elegíveis que atingem `match_rate >= 0.75`
 * dentro da janela `0 <= (data_emissao_nf - data_cotacao) <= 7 dias`.
 */
export function rankMatchingQuotesForReceipt(params: {
  uid: string;
  purchaseDoc: Record<string, unknown>;
  purchaseItemsOverride?: ReadonlyArray<Record<string, unknown>>;
  quoteSessions: ReadonlyArray<QuoteSessionSnapshot>;
  minMatchRate?: number;
  windowDays?: number;
}): {
  nfKeys: Set<string>;
  nfDate: ParsedTimestampInfo | null;
  actualMarket: string | null;
  nfMarketSlug: string;
  eligibleCount: number;
  rankedCandidates: ReceiptQuoteMatchCandidate[];
} {
  const minRate = params.minMatchRate ?? QUOTE_MATCH_MIN_RATE;
  const windowDays = params.windowDays ?? QUOTE_MATCH_WINDOW_DAYS;

  const nfKeys = extractReceiptProductTypeKeys(params.purchaseDoc, params.purchaseItemsOverride);
  const nfDate = extractReceiptEmissionDate(params.purchaseDoc);
  const { actualMarket, marketSlug: nfMarketSlug } = extractReceiptMarketInfo(params.purchaseDoc);

  if (nfKeys.size === 0 || !nfDate) {
    return {
      nfKeys,
      nfDate,
      actualMarket,
      nfMarketSlug,
      eligibleCount: 0,
      rankedCandidates: [],
    };
  }

  let eligibleCount = 0;
  const rankedCandidates: ReceiptQuoteMatchCandidate[] = [];

  for (const session of params.quoteSessions) {
    if (!isQuoteSessionEligibleForMatching(session.doc, params.uid)) {
      continue;
    }

    const quoteDate = extractQuoteSessionDate(session.doc);
    if (!quoteDate) continue;

    const windowEval = evaluateQuoteWindow(nfDate, quoteDate, windowDays);
    if (!windowEval.eligible) continue;

    const quotedKeys = extractQuoteProductTypeKeys(session.doc);
    if (quotedKeys.size === 0) continue;

    eligibleCount += 1;

    let matchedItemsCount = 0;
    for (const key of quotedKeys) {
      if (nfKeys.has(key)) {
        matchedItemsCount += 1;
      }
    }

    const rawMatchRate = matchedItemsCount / quotedKeys.size;
    // Proteção contra erro de ponto flutuante em fronteiras exatas (ex.: 3/4 = 0.75)
    if (rawMatchRate + 1e-12 < minRate) {
      continue;
    }

    const { marketName: quoteMarketName, marketSlug: quoteMarketSlug } = extractQuoteMarketInfo(
      session.doc,
    );
    const sameMarket = Boolean(
      nfMarketSlug && quoteMarketSlug && nfMarketSlug === quoteMarketSlug,
    );

    rankedCandidates.push({
      sessionId: session.id,
      collectionPath: session.collectionPath,
      matchRate: roundMatchRate(rawMatchRate),
      rawMatchRate,
      matchedItemsCount,
      quotedItemsCount: quotedKeys.size,
      sameMarket,
      quoteMarketName,
      quoteMarketSlug,
      quoteDateIso: quoteDate.iso,
      proximityMs: windowEval.proximityMs,
    });
  }

  // Ordem de desempate oficial:
  // 1) Maior match_rate
  // 2) Mesma rede/supermercado entre NF e cotação
  // 3) Data da cotação mais próxima da emissão da NF (menor proximityMs)
  // 4) ID da sessão (determinismo absoluto)
  rankedCandidates.sort((a, b) => {
    const rateDiff = b.rawMatchRate - a.rawMatchRate;
    if (Math.abs(rateDiff) > 1e-9) {
      return rateDiff;
    }
    if (a.sameMarket !== b.sameMarket) {
      return a.sameMarket ? -1 : 1;
    }
    if (a.proximityMs !== b.proximityMs) {
      return a.proximityMs - b.proximityMs;
    }
    return a.sessionId.localeCompare(b.sessionId);
  });

  return {
    nfKeys,
    nfDate,
    actualMarket,
    nfMarketSlug,
    eligibleCount,
    rankedCandidates,
  };
}

/**
 * Executa o match automático 1-para-1 para uma única Nota Fiscal e persiste o vínculo
 * atomicamente na NF (`users/{uid}/compras/{compraId}`) e na Cotação (`audit_shopping_sessions`).
 */
export async function matchAndLinkReceiptWithQuote(
  params: {
    uid: string;
    compraId: string;
    purchaseDoc: Record<string, unknown>;
    purchaseItemsOverride?: ReadonlyArray<Record<string, unknown>>;
    preloadedQuoteSessions?: ReadonlyArray<QuoteSessionSnapshot>;
    nowIso?: string;
    minMatchRate?: number;
    windowDays?: number;
  },
  deps?: {
    store?: ReceiptQuoteMatchStore;
  },
): Promise<ReceiptQuoteMatchResult> {
  const { uid, compraId, purchaseDoc } = params;
  const nowIso = params.nowIso ?? new Date().toISOString();

  // Idempotência imediata: NF já vinculada nunca é sobrescrita
  const existingLinkedQuoteId = readFirstNonEmptyString(purchaseDoc, ['linked_quote_id']);
  if (existingLinkedQuoteId) {
    const existingRate =
      typeof purchaseDoc.quote_match_rate === 'number' &&
      Number.isFinite(purchaseDoc.quote_match_rate)
        ? purchaseDoc.quote_match_rate
        : null;
    return {
      status: 'already_linked',
      compraId,
      linked_quote_id: existingLinkedQuoteId,
      quote_match_rate: existingRate,
      matched_items_count: 0,
      quoted_items_count: 0,
      actual_market: extractReceiptMarketInfo(purchaseDoc).actualMarket,
      linked_at: null,
      quote_collection_path: null,
      candidates_evaluated: 0,
      candidates_above_threshold: 0,
    };
  }

  const nfKeys = extractReceiptProductTypeKeys(purchaseDoc, params.purchaseItemsOverride);
  if (nfKeys.size === 0) {
    return {
      status: 'empty_receipt_keys',
      compraId,
      linked_quote_id: null,
      quote_match_rate: null,
      matched_items_count: 0,
      quoted_items_count: 0,
      actual_market: extractReceiptMarketInfo(purchaseDoc).actualMarket,
      linked_at: null,
      quote_collection_path: null,
      candidates_evaluated: 0,
      candidates_above_threshold: 0,
    };
  }

  const nfDate = extractReceiptEmissionDate(purchaseDoc);
  if (!nfDate) {
    return {
      status: 'missing_receipt_date',
      compraId,
      linked_quote_id: null,
      quote_match_rate: null,
      matched_items_count: 0,
      quoted_items_count: 0,
      actual_market: extractReceiptMarketInfo(purchaseDoc).actualMarket,
      linked_at: null,
      quote_collection_path: null,
      candidates_evaluated: 0,
      candidates_above_threshold: 0,
    };
  }

  const store = deps?.store ?? new FirestoreReceiptQuoteMatchStore();
  const quoteSessions =
    params.preloadedQuoteSessions ?? (await store.listUserQuoteSessions(uid));

  const evaluation = rankMatchingQuotesForReceipt({
    uid,
    purchaseDoc,
    purchaseItemsOverride: params.purchaseItemsOverride,
    quoteSessions,
    minMatchRate: params.minMatchRate,
    windowDays: params.windowDays,
  });

  if (evaluation.eligibleCount === 0) {
    return {
      status: 'no_eligible_quote',
      compraId,
      linked_quote_id: null,
      quote_match_rate: null,
      matched_items_count: 0,
      quoted_items_count: 0,
      actual_market: evaluation.actualMarket,
      linked_at: null,
      quote_collection_path: null,
      candidates_evaluated: 0,
      candidates_above_threshold: 0,
    };
  }

  if (evaluation.rankedCandidates.length === 0) {
    return {
      status: 'no_match_above_threshold',
      compraId,
      linked_quote_id: null,
      quote_match_rate: null,
      matched_items_count: 0,
      quoted_items_count: 0,
      actual_market: evaluation.actualMarket,
      linked_at: null,
      quote_collection_path: null,
      candidates_evaluated: evaluation.eligibleCount,
      candidates_above_threshold: 0,
    };
  }

  // Tenta persistir atomicamente em ordem de ranking (em corrida concorrente onde a 1ª cotação
  // acabou de ser vinculada por outra NF, avança automaticamente para a próxima candidata elegível)
  for (const candidate of evaluation.rankedCandidates) {
    const outcome = await store.linkReceiptAndQuoteAtomic({
      uid,
      compraId,
      quoteId: candidate.sessionId,
      quoteCollectionPath: candidate.collectionPath,
      matchRate: candidate.matchRate,
      matchedItemsCount: candidate.matchedItemsCount,
      quotedItemsCount: candidate.quotedItemsCount,
      actualMarket: evaluation.actualMarket,
      linkedAtIso: nowIso,
    });

    if (outcome.linked) {
      return {
        status: 'linked',
        compraId,
        linked_quote_id: candidate.sessionId,
        quote_match_rate: candidate.matchRate,
        matched_items_count: candidate.matchedItemsCount,
        quoted_items_count: candidate.quotedItemsCount,
        actual_market: evaluation.actualMarket,
        linked_at: nowIso,
        quote_collection_path: candidate.collectionPath,
        candidates_evaluated: evaluation.eligibleCount,
        candidates_above_threshold: evaluation.rankedCandidates.length,
      };
    }

    if (outcome.reason === 'receipt_already_linked') {
      return {
        status: 'already_linked',
        compraId,
        linked_quote_id: null,
        quote_match_rate: null,
        matched_items_count: 0,
        quoted_items_count: 0,
        actual_market: evaluation.actualMarket,
        linked_at: null,
        quote_collection_path: null,
        candidates_evaluated: evaluation.eligibleCount,
        candidates_above_threshold: evaluation.rankedCandidates.length,
      };
    }

    if (outcome.reason === 'receipt_not_found') {
      return {
        status: 'concurrency_aborted',
        compraId,
        linked_quote_id: null,
        quote_match_rate: null,
        matched_items_count: 0,
        quoted_items_count: 0,
        actual_market: evaluation.actualMarket,
        linked_at: null,
        quote_collection_path: null,
        candidates_evaluated: evaluation.eligibleCount,
        candidates_above_threshold: evaluation.rankedCandidates.length,
      };
    }

    // `quote_already_linked` ou `quote_not_found`: tenta a próxima candidata do ranking
  }

  return {
    status: 'concurrency_aborted',
    compraId,
    linked_quote_id: null,
    quote_match_rate: null,
    matched_items_count: 0,
    quoted_items_count: 0,
    actual_market: evaluation.actualMarket,
    linked_at: null,
    quote_collection_path: null,
    candidates_evaluated: evaluation.eligibleCount,
    candidates_above_threshold: evaluation.rankedCandidates.length,
  };
}

/**
 * Reconciliação retroativa e idempotente para todas as NFs de um usuário ainda sem `linked_quote_id`,
 * processando em ordem cronológica crescente (`data_emissao ASC`) para respeitar a ordem temporal 1-para-1.
 */
export async function reconcileUserReceiptQuoteMatches(
  params: {
    uid: string;
    purchases: ReadonlyArray<Record<string, unknown> & { id: string }>;
    nowIso?: string;
    minMatchRate?: number;
    windowDays?: number;
  },
  deps?: {
    store?: ReceiptQuoteMatchStore;
  },
): Promise<ReconcileUserQuoteMatchesSummary> {
  const { uid, purchases } = params;
  const nowIso = params.nowIso ?? new Date().toISOString();

  let alreadyLinked = 0;
  const unlinkedPurchases: Array<{
    purchase: Record<string, unknown> & { id: string };
    sortMs: number;
  }> = [];

  for (const purchase of purchases) {
    if (hasNonEmptyStringField(purchase, 'linked_quote_id')) {
      alreadyLinked += 1;
      continue;
    }
    const keys = extractReceiptProductTypeKeys(purchase);
    const parsedDate = extractReceiptEmissionDate(purchase);
    if (keys.size === 0 || !parsedDate) {
      continue;
    }
    unlinkedPurchases.push({ purchase, sortMs: parsedDate.ms });
  }

  if (unlinkedPurchases.length === 0) {
    return {
      purchases_evaluated: 0,
      already_linked: alreadyLinked,
      matched_and_linked: 0,
      unmatched: 0,
      matches: [],
    };
  }

  // Ordem cronológica crescente (NF mais antiga primeiro) + desempate determinístico por id
  unlinkedPurchases.sort((a, b) => {
    if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs;
    return a.purchase.id.localeCompare(b.purchase.id);
  });

  const store = deps?.store ?? new FirestoreReceiptQuoteMatchStore();
  const initialSessions = await store.listUserQuoteSessions(uid);
  const workingSessions: QuoteSessionSnapshot[] = initialSessions.map((s) => ({
    ...s,
    doc: { ...s.doc },
  }));

  const matches: ReconcileUserQuoteMatchesSummary['matches'] = [];
  let unmatched = 0;

  for (const { purchase } of unlinkedPurchases) {
    const res = await matchAndLinkReceiptWithQuote(
      {
        uid,
        compraId: purchase.id,
        purchaseDoc: purchase,
        preloadedQuoteSessions: workingSessions,
        nowIso,
        minMatchRate: params.minMatchRate,
        windowDays: params.windowDays,
      },
      { store },
    );

    if (res.status === 'linked' && res.linked_quote_id && res.quote_match_rate !== null) {
      matches.push({
        compra_id: purchase.id,
        quote_id: res.linked_quote_id,
        match_rate: res.quote_match_rate,
        matched_items_count: res.matched_items_count,
        quoted_items_count: res.quoted_items_count,
        actual_market: res.actual_market,
      });

      // Atualiza o snapshot em memória para impedir qualquer tentativa redundante no mesmo lote
      const linkedSession = workingSessions.find(
        (s) =>
          s.id === res.linked_quote_id &&
          (!res.quote_collection_path || s.collectionPath === res.quote_collection_path),
      );
      if (linkedSession) {
        linkedSession.doc = {
          ...linkedSession.doc,
          linked_nf_id: purchase.id,
          match_rate: res.quote_match_rate,
          matched_items_count: res.matched_items_count,
          quoted_items_count: res.quoted_items_count,
          actual_market: res.actual_market,
          linked_at: res.linked_at,
        };
      }
    } else if (res.status === 'already_linked') {
      alreadyLinked += 1;
    } else {
      unmatched += 1;
    }
  }

  return {
    purchases_evaluated: unlinkedPurchases.length,
    already_linked: alreadyLinked,
    matched_and_linked: matches.length,
    unmatched,
    matches,
  };
}

/**
 * Implementação concreta em Firestore com leitura dupla (`audit_shopping_sessions` raiz por
 * `uid`/`userId` + subcoleção `users/{uid}/audit_shopping_sessions`) e escrita atômica 1-para-1
 * via `db.runTransaction`. Não requer índices compostos novos.
 */
export class FirestoreReceiptQuoteMatchStore implements ReceiptQuoteMatchStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listUserQuoteSessions(uid: string, limit = 100): Promise<QuoteSessionSnapshot[]> {
    const cleanUid = uid.trim();
    if (!cleanUid) return [];
    const safeUid = sanitizeFirestoreDocId(cleanUid);
    const maxDocs = Math.max(1, Math.min(500, limit));
    const userSubPath = `users/${safeUid}/${AUDIT_SHOPPING_SESSIONS_COLLECTION}`;

    const [rootByUidSnap, rootByUserIdSnap, userSubSnap] = await Promise.all([
      this.db
        .collection(AUDIT_SHOPPING_SESSIONS_COLLECTION)
        .where('uid', '==', cleanUid)
        .limit(maxDocs)
        .get()
        .catch(() => null),
      this.db
        .collection(AUDIT_SHOPPING_SESSIONS_COLLECTION)
        .where('userId', '==', cleanUid)
        .limit(maxDocs)
        .get()
        .catch(() => null),
      this.db
        .collection(userSubPath)
        .limit(maxDocs)
        .get()
        .catch(() => null),
    ]);

    const merged = new Map<string, QuoteSessionSnapshot>();

    for (const snap of [rootByUidSnap, rootByUserIdSnap]) {
      if (!snap) continue;
      for (const doc of snap.docs) {
        if (!merged.has(doc.id)) {
          merged.set(doc.id, {
            id: doc.id,
            collectionPath: AUDIT_SHOPPING_SESSIONS_COLLECTION,
            doc: (doc.data() as Record<string, unknown> | undefined) ?? {},
          });
        }
      }
    }

    if (userSubSnap) {
      for (const doc of userSubSnap.docs) {
        if (!merged.has(doc.id)) {
          const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
          merged.set(doc.id, {
            id: doc.id,
            collectionPath: userSubPath,
            doc: { ...data, uid: readFirstNonEmptyString(data, ['uid', 'userId']) || cleanUid },
          });
        }
      }
    }

    return Array.from(merged.values());
  }

  async linkReceiptAndQuoteAtomic(payload: ReceiptQuoteLinkPayload): Promise<AtomicLinkOutcome> {
    const safeUid = sanitizeFirestoreDocId(payload.uid);
    const safeCompraId = sanitizeFirestoreDocId(payload.compraId);
    const safeQuoteId = sanitizeFirestoreDocId(payload.quoteId);

    const nfRef = this.db.collection(`users/${safeUid}/compras`).doc(safeCompraId);
    const quoteRef = this.db.collection(payload.quoteCollectionPath).doc(safeQuoteId);

    return this.db.runTransaction(async (tx) => {
      const [nfSnap, quoteSnap] = await Promise.all([tx.get(nfRef), tx.get(quoteRef)]);

      if (!nfSnap.exists) {
        return { linked: false, reason: 'receipt_not_found' } as const;
      }
      if (!quoteSnap.exists) {
        return { linked: false, reason: 'quote_not_found' } as const;
      }

      const nfData = (nfSnap.data() as Record<string, unknown> | undefined) ?? {};
      const quoteData = (quoteSnap.data() as Record<string, unknown> | undefined) ?? {};

      if (hasNonEmptyStringField(nfData, 'linked_quote_id')) {
        return { linked: false, reason: 'receipt_already_linked' } as const;
      }
      if (hasNonEmptyStringField(quoteData, 'linked_nf_id')) {
        return { linked: false, reason: 'quote_already_linked' } as const;
      }

      tx.set(
        nfRef,
        {
          linked_quote_id: payload.quoteId,
          quote_match_rate: payload.matchRate,
        },
        { merge: true },
      );

      tx.set(
        quoteRef,
        {
          linked_nf_id: payload.compraId,
          match_rate: payload.matchRate,
          matched_items_count: payload.matchedItemsCount,
          quoted_items_count: payload.quotedItemsCount,
          actual_market: payload.actualMarket,
          linked_at: payload.linkedAtIso,
        },
        { merge: true },
      );

      return { linked: true } as const;
    });
  }
}

/**
 * Store em memória determinístico (ideal para testes unitários e simulação de concorrência 1-para-1).
 */
export class InMemoryReceiptQuoteMatchStore implements ReceiptQuoteMatchStore {
  readonly purchases = new Map<string, Record<string, unknown>>();
  readonly quoteSessions = new Map<string, QuoteSessionSnapshot>();
  private beforeAtomicLinkHook?: (payload: ReceiptQuoteLinkPayload) => void;

  constructor(options?: {
    purchases?: Array<{ uid: string; id: string; doc: Record<string, unknown> }>;
    quoteSessions?: QuoteSessionSnapshot[];
    beforeAtomicLinkHook?: (payload: ReceiptQuoteLinkPayload) => void;
  }) {
    for (const p of options?.purchases ?? []) {
      this.purchases.set(`${p.uid}::${p.id}`, { ...p.doc });
    }
    for (const q of options?.quoteSessions ?? []) {
      this.quoteSessions.set(`${q.collectionPath}::${q.id}`, {
        id: q.id,
        collectionPath: q.collectionPath,
        doc: { ...q.doc },
      });
    }
    this.beforeAtomicLinkHook = options?.beforeAtomicLinkHook;
  }

  getPurchase(uid: string, compraId: string): Record<string, unknown> | null {
    return this.purchases.get(`${uid}::${compraId}`) ?? null;
  }

  getQuoteSession(collectionPath: string, quoteId: string): Record<string, unknown> | null {
    return this.quoteSessions.get(`${collectionPath}::${quoteId}`)?.doc ?? null;
  }

  async listUserQuoteSessions(uid: string): Promise<QuoteSessionSnapshot[]> {
    const cleanUid = uid.trim();
    const safeUid = sanitizeFirestoreDocId(cleanUid);
    const userSubPath = `users/${safeUid}/${AUDIT_SHOPPING_SESSIONS_COLLECTION}`;
    const result: QuoteSessionSnapshot[] = [];
    const seenIds = new Set<string>();

    for (const entry of this.quoteSessions.values()) {
      const isRoot = entry.collectionPath === AUDIT_SHOPPING_SESSIONS_COLLECTION;
      const isUserSub = entry.collectionPath === userSubPath;
      if (!isRoot && !isUserSub) continue;

      if (isRoot) {
        const docUid = readFirstNonEmptyString(entry.doc, ['uid', 'userId', 'user_id']);
        if (docUid !== cleanUid) continue;
      }

      if (seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      result.push({
        id: entry.id,
        collectionPath: entry.collectionPath,
        doc: { ...entry.doc },
      });
    }
    return result;
  }

  async linkReceiptAndQuoteAtomic(payload: ReceiptQuoteLinkPayload): Promise<AtomicLinkOutcome> {
    if (this.beforeAtomicLinkHook) {
      this.beforeAtomicLinkHook(payload);
    }

    const nfKey = `${payload.uid}::${payload.compraId}`;
    const nfDoc = this.purchases.get(nfKey);
    if (!nfDoc) {
      return { linked: false, reason: 'receipt_not_found' };
    }

    const quoteKey = `${payload.quoteCollectionPath}::${payload.quoteId}`;
    const quoteEntry = this.quoteSessions.get(quoteKey);
    if (!quoteEntry) {
      return { linked: false, reason: 'quote_not_found' };
    }

    if (hasNonEmptyStringField(nfDoc, 'linked_quote_id')) {
      return { linked: false, reason: 'receipt_already_linked' };
    }
    if (hasNonEmptyStringField(quoteEntry.doc, 'linked_nf_id')) {
      return { linked: false, reason: 'quote_already_linked' };
    }

    this.purchases.set(nfKey, {
      ...nfDoc,
      linked_quote_id: payload.quoteId,
      quote_match_rate: payload.matchRate,
    });

    this.quoteSessions.set(quoteKey, {
      ...quoteEntry,
      doc: {
        ...quoteEntry.doc,
        linked_nf_id: payload.compraId,
        match_rate: payload.matchRate,
        matched_items_count: payload.matchedItemsCount,
        quoted_items_count: payload.quotedItemsCount,
        actual_market: payload.actualMarket,
        linked_at: payload.linkedAtIso,
      },
    });

    return { linked: true };
  }
}
