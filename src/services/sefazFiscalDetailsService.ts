import { getDb } from '../config/firebase.ts';
import {
  CURATION_GEMINI_MODEL,
  type CurationAiSuggestFn,
} from '../engines/curationAiSuggester.ts';
import {
  buildStoreAlias,
  isDiscardableCheckoutBagItem,
  isGenericStorePlaceholder,
  resolveFriendlyEmitterName,
  stripDiacritics,
  validateGs1Gtin,
} from '../engines/ingestion.ts';
import {
  deriveDimensionalFieldsFromTaxonomy,
  extractNormalizedPackageSize,
} from '../engines/skuPlausibility.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  extractStrictDeduplicationGtin,
  normalizeCompactDescription,
  resolveCatalogCompactDescriptionKey,
} from './catalogDeduplicationService.ts';
import { extractUserUidFromSubcollectionDocPath } from './catalogPropagationService.ts';
import { recordExternalApiCall } from './apiTelemetryService.ts';
import {
  buildCleanBrowserHeaders,
  checkCircuitAllowsDirectCall,
  detectWafOrCaptchaResponse,
  recordProviderDirectBlock,
  recordProviderDirectSuccess,
} from './retailHttpClient.ts';
import {
  classifyItemToOfficialTaxonomy,
  createOfficialTaxonomyClassificationContext,
  type OfficialTaxonomyNodeRecord,
} from './orphanCatalogAbsorptionService.ts';
import {
  GLOBAL_CATALOG_COLLECTION,
  PRODUCT_TAXONOMY_COLLECTION,
} from './taxonomyCommercialEnricher.ts';

export const SEFAZ_SP_QRCODE_BASE_URL =
  'https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx';
export const SEFAZ_SP_PUBLICA_BASE_URL =
  'https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaPublica.aspx';
export const SEFAZ_SVRS_QRCODE_BASE_URL =
  'https://dfe-portal.svrs.rs.gov.br/Dfe/QrCodeNFce';

export const USER_PURCHASE_SUBCOLLECTIONS = ['compras'] as const;

const IGNORED_NON_RECEIPT_USER_SUBCOLLECTIONS = new Set<string>([
  'shopping_lists',
  'listas_compras',
  'audit_shopping_sessions',
  'pipeline_runs',
  'itens_expandidos',
  'products',
  'notifications',
  'settings',
  'profile',
  'config',
  'preferences',
  'sessions',
  'logs',
  'audit_logs',
]);

function isValidSubcollectionName(name: string): boolean {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(name);
}

export const DEFAULT_SEFAZ_FETCH_TIMEOUT_MS = 12_000;
export const MAX_SEFAZ_REDIRECT_HOPS = 5;
export const MAX_SEFAZ_HTML_BYTES = 2 * 1024 * 1024;
export const DEFAULT_SEFAZ_REPROCESS_LIMIT = 25;
export const MAX_SEFAZ_REPROCESS_LIMIT = 100;

export type SefazFetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  url?: string;
  headers: {
    get(name: string): string | null;
    getSetCookie?: () => string[];
  };
  text(): Promise<string>;
}>;

export interface SefazFiscalItem {
  itemIndex: number;
  cProd: string | null;
  xProd: string;
  cEAN: string | null;
  cEANTrib: string | null;
  gtin: string | null;
  ncm: string | null;
  cest: string | null;
  cfop: string | null;
  qCom: number | null;
  uCom: string | null;
  vUnCom: number | null;
  vProd: number | null;
  vDesc: number;
  vNet: number | null;
  vUnNet: number | null;
  discardedAsCheckoutBag: boolean;
}

export interface ParsedSefazReceiptDetails {
  accessKey: string;
  portal: 'sefaz_sp' | 'svrs' | 'other_sefaz';
  sourceMode: 'tabbed_html' | 'xml' | 'danfe_resumido_fallback';
  emitterCnpj: string | null;
  emitterName: string | null;
  dataEmissao?: string | null;
  dhEmi?: string | null;
  allItems: SefazFiscalItem[];
  items: SefazFiscalItem[];
  discardedBagsCount: number;
  navigatedToTabs: boolean;
  cookiesCapturedCount?: number;
  viewStateFieldsSent?: string[];
  stepsTrace: string[];
}

export interface UserPurchaseRef {
  uid: string;
  collectionName: string;
  compraDocId: string;
}

export interface SavedReceiptAccessKeyRecord {
  accessKey: string;
  qrUrl: string | null;
  cnpj: string | null;
  estabelecimento: string | null;
  sources: string[];
  userPurchaseRefs?: UserPurchaseRef[];
}

export interface SyncUserReceiptItemsParams {
  receipt: SavedReceiptAccessKeyRecord;
  emitterCnpj: string | null;
  parsedItems: ReadonlyArray<SefazFiscalItem>;
  catalogByItemIndex: Map<
    number,
    {
      catalogDocId: string;
      categoria_macro?: string;
      subcategoria?: string;
      produto_generico?: string;
      product_type_key?: string;
      product_type_label?: string;
      onde_guardamos_efetivo?: string;
    }
  >;
  nowIso: string;
}

export interface SyncUserReceiptItemsResult {
  purchasesUpdated: number;
  purchaseItemsUpdated: number;
  expandedItemsUpdated: number;
}

export interface SefazReprocessStore {
  listSavedReceiptAccessKeys(): Promise<SavedReceiptAccessKeyRecord[]>;
  listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>>;
  patchCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void>;
  upsertCatalogDoc?(
    docId: string,
    payload: Record<string, unknown>,
  ): Promise<'created' | 'updated' | 'skipped_manual_override'>;
  listOfficialTaxonomyNodes?(): Promise<OfficialTaxonomyNodeRecord[]>;
  syncUserReceiptItems?(params: SyncUserReceiptItemsParams): Promise<SyncUserReceiptItemsResult>;
}

export interface ReprocessSefazDetailsOptions {
  limit?: number;
  dryRun?: boolean;
  concurrency?: number;
  accessKeys?: ReadonlyArray<string>;
}

export interface ReprocessSefazReceiptOutcome {
  access_key: string;
  portal: string;
  status: 'ok' | 'error';
  has_direct_url?: boolean;
  source_mode: string | null;
  navigated_to_tabs: boolean;
  cookies_captured?: number;
  viewstate_fields_sent?: string[];
  steps_trace?: string[];
  items_extracted: number;
  checkout_bags_discarded: number;
  catalog_docs_updated: number;
  catalog_docs_created: number;
  user_purchases_updated: number;
  user_purchase_items_updated: number;
  user_expanded_items_updated: number;
  gtins_filled: number;
  ncms_filled: number;
  cprods_filled: number;
  discounts_recorded: number;
  skipped_manual_override: number;
  error: string | null;
}

export interface ReprocessSefazDetailsResult {
  ok: true;
  dry_run: boolean;
  receipts_found: number;
  receipts_with_valid_url: number;
  receipts_processed: number;
  receipts_succeeded: number;
  receipts_failed: number;
  receipts_navigated_to_tabs: number;
  items_extracted: number;
  detailed_items_read: number;
  checkout_bags_discarded: number;
  catalog_docs_updated: number;
  catalog_docs_created: number;
  user_purchases_updated: number;
  user_purchase_items_updated: number;
  user_expanded_items_updated: number;
  gtins_filled_from_sefaz: number;
  ncms_filled: number;
  cprods_filled: number;
  discounts_recorded: number;
  skipped_manual_override: number;
  unmatched_items: number;
  discovered_user_subcollections: string[];
  execution_log: string[];
  sample_errors: string[];
  details: ReprocessSefazReceiptOutcome[];
  duration_ms: number;
}

export interface ReprocessSefazDetailsDeps {
  store?: SefazReprocessStore;
  fetchFn?: SefazFetchLike;
  aiClassifier?: CurationAiSuggestFn;
  envSource?: NodeJS.ProcessEnv;
  nowFn?: () => Date;
  timeoutMs?: number;
}

// =============================================================================
// VALIDAÇÃO ESTRITA DE URL SEFAZ (ALLOWLIST DE DOMÍNIOS OFICIAIS)
// =============================================================================

const EXPLICIT_ALLOWED_SEFAZ_HOSTS = new Set<string>([
  'nfce.fazenda.sp.gov.br',
  'www.nfce.fazenda.sp.gov.br',
  'nfe.fazenda.sp.gov.br',
  'www.nfe.fazenda.sp.gov.br',
  'dfe-portal.svrs.rs.gov.br',
  'www.sefaz.rs.gov.br',
  'sefaz.rs.gov.br',
  'www.nfe.fazenda.gov.br',
  'nfe.fazenda.gov.br',
]);

function isOfficialSefazHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (!lower) return false;
  // Rejeita literais de IP, localhost e subdomínios suspeitos
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(lower) || lower.includes(':') || lower === 'localhost') {
    return false;
  }
  if (EXPLICIT_ALLOWED_SEFAZ_HOSTS.has(lower)) {
    return true;
  }
  return (
    /^[a-z0-9.-]+\.fazenda\.[a-z]{2}\.gov\.br$/.test(lower) ||
    /^[a-z0-9.-]+\.sefaz\.[a-z]{2}\.gov\.br$/.test(lower) ||
    /^[a-z0-9.-]+\.svrs\.rs\.gov\.br$/.test(lower) ||
    /^[a-z0-9.-]+\.sefa\.[a-z]{2}\.gov\.br$/.test(lower) ||
    /^[a-z0-9.-]+\.sef\.[a-z]{2}\.gov\.br$/.test(lower)
  );
}

/**
 * Valida que qualquer URL consultada no scraper fiscal pertence estritamente
 * a um domínio oficial HTTPS da SEFAZ/SVRS (bloqueia SSRF e esquemas não-HTTPS).
 */
export function validateSefazUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    if (!isOfficialSefazHost(parsed.hostname)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function extractValidAccessKey44(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const text = String(raw).trim();
  if (!text) return null;
  const exactDigits = text.replace(/\D/g, '');
  if (/^\d{44}$/.test(exactDigits)) {
    return exactDigits;
  }
  const embedded = text.match(/(\d{44})/);
  return embedded?.[1] ?? null;
}

export function detectSefazPortalFromAccessKey(
  accessKey: string,
  qrUrl?: string | null,
): 'sefaz_sp' | 'svrs' | 'other_sefaz' {
  if (qrUrl) {
    const parsed = validateSefazUrl(qrUrl);
    if (parsed) {
      if (parsed.hostname.includes('fazenda.sp.gov.br')) return 'sefaz_sp';
      if (parsed.hostname.includes('svrs.rs.gov.br') || parsed.hostname.includes('sefaz.rs.gov.br')) {
        return 'svrs';
      }
      return 'other_sefaz';
    }
  }
  const ufCode = accessKey.slice(0, 2);
  if (ufCode === '35') return 'sefaz_sp';
  return 'svrs';
}

function normalizeSavedSefazQrUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const direct = validateSefazUrl(trimmed);
  if (direct) return direct.toString();
  // QR codes impressos antigos podem salvar `http://` para domínios oficiais SEFAZ — promove para `https://`
  if (/^http:\/\//i.test(trimmed)) {
    const upgraded = validateSefazUrl(trimmed.replace(/^http:\/\//i, 'https://'));
    if (upgraded) return upgraded.toString();
  }
  return null;
}

export function buildSefazEntryUrl(accessKey: string, qrUrl?: string | null): string {
  const validQr = normalizeSavedSefazQrUrl(qrUrl);
  if (validQr) {
    return validQr;
  }
  const portal = detectSefazPortalFromAccessKey(accessKey);
  if (portal === 'sefaz_sp') {
    return `${SEFAZ_SP_QRCODE_BASE_URL}?p=${encodeURIComponent(`${accessKey}|2|1|1`)}`;
  }
  return `${SEFAZ_SVRS_QRCODE_BASE_URL}?p=${encodeURIComponent(`${accessKey}|2|1|1`)}`;
}

// =============================================================================
// UTILITÁRIOS DE PARSING HTML / XML / VALORES FISCAIS BRASILEIROS
// =============================================================================

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    });
}

function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseBrazilianDecimal(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/R\$/gi, '')
    .replace(/\s+/g, '')
    .trim();
  if (!cleaned) return null;

  // Formato brasileiro: 1.234,56 ou 12,50 ou 1,250
  let normalized = cleaned;
  if (cleaned.includes(',') && cleaned.includes('.')) {
    normalized =
      cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
        ? cleaned.replace(/\./g, '').replace(',', '.')
        : cleaned.replace(/,/g, '');
  } else if (cleaned.includes(',')) {
    normalized = cleaned.replace(',', '.');
  }

  const parsed = Number.parseFloat(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function normalizeSefazEanField(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /^sem\s*gtin$/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Resolve o GTIN oficial da SEFAZ a partir de `cEAN` e `cEANTrib`, ignorando
 * estritamente `"SEM GTIN"`, strings vazias e códigos internos de balança iniciados em `2`.
 */
export function resolveValidSefazGtin(
  cEAN: string | null | undefined,
  cEANTrib?: string | null | undefined,
): string | null {
  for (const raw of [cEAN, cEANTrib]) {
    const cleaned = normalizeSefazEanField(raw);
    if (!cleaned) continue;
    const digits = cleaned.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 14) continue;
    if (digits.length === 13 && digits.startsWith('2')) continue;
    const check = validateGs1Gtin(digits);
    if (check.valid && check.gtin_valido) {
      return check.gtin_valido;
    }
  }
  return null;
}

function normalizeNcm8(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  return digits.length === 8 ? digits : null;
}

function normalizeCest7(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  return digits.length === 7 ? digits : null;
}

function normalizeCfop4(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  return digits.length === 4 ? digits : null;
}

function normalizeCProd(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim();
  if (!cleaned || cleaned === '-' || cleaned === '0') return null;
  return cleaned.slice(0, 64);
}

function buildNormalizedFiscalItem(raw: {
  itemIndex: number;
  xProd: string;
  cProd?: string | null;
  cEAN?: string | null;
  cEANTrib?: string | null;
  ncm?: string | null;
  cest?: string | null;
  cfop?: string | null;
  qCom?: number | null;
  uCom?: string | null;
  vUnCom?: number | null;
  vProd?: number | null;
  vDesc?: number | null;
}): SefazFiscalItem | null {
  const xProd = raw.xProd.replace(/\s+/g, ' ').trim();
  if (!xProd) return null;

  const cEAN = normalizeSefazEanField(raw.cEAN);
  const cEANTrib = normalizeSefazEanField(raw.cEANTrib);
  const gtin = resolveValidSefazGtin(cEAN, cEANTrib);
  const ncm = normalizeNcm8(raw.ncm);
  const cest = normalizeCest7(raw.cest);
  const cfop = normalizeCfop4(raw.cfop);
  const cProd = normalizeCProd(raw.cProd);

  const qCom = raw.qCom !== undefined && raw.qCom !== null && raw.qCom > 0 ? raw.qCom : null;
  const uCom = raw.uCom ? raw.uCom.trim().toUpperCase().slice(0, 16) : null;
  const vUnCom =
    raw.vUnCom !== undefined && raw.vUnCom !== null && raw.vUnCom >= 0
      ? roundMoney(raw.vUnCom)
      : null;
  const vProd =
    raw.vProd !== undefined && raw.vProd !== null && raw.vProd >= 0
      ? roundMoney(raw.vProd)
      : qCom !== null && vUnCom !== null
        ? roundMoney(qCom * vUnCom)
        : null;
  const vDesc =
    raw.vDesc !== undefined && raw.vDesc !== null && raw.vDesc > 0 ? roundMoney(raw.vDesc) : 0;
  const vNet = vProd !== null ? roundMoney(Math.max(0, vProd - vDesc)) : null;
  const vUnNet =
    vNet !== null && qCom !== null && qCom > 0
      ? roundMoney(vNet / qCom)
      : vUnCom !== null && vProd !== null && vProd > 0 && vNet !== null
        ? roundMoney(vUnCom * (vNet / vProd))
        : vUnCom;

  const discardedAsCheckoutBag = isDiscardableCheckoutBagItem({
    descricao: xProd,
    ncm,
  });

  return {
    itemIndex: raw.itemIndex,
    cProd,
    xProd,
    cEAN,
    cEANTrib,
    gtin,
    ncm,
    cest,
    cfop,
    qCom,
    uCom,
    vUnCom,
    vProd,
    vDesc,
    vNet,
    vUnNet,
    discardedAsCheckoutBag,
  };
}

// =============================================================================
// PARSER DE XML NF-e / NFC-e (<det><prod>...</prod></det>)
// =============================================================================

function extractXmlTag(block: string, tag: string): string | null {
  const re = new RegExp(`<(?:[a-z0-9]+:)?${tag}[^>]*>([\\s\\S]*?)<\\/(?:[a-z0-9]+:)?${tag}>`, 'i');
  const m = block.match(re);
  return m?.[1] ? decodeHtmlEntities(m[1]).trim() : null;
}

export interface ExtractedSefazEmissionDate {
  /** Data de calendário local de emissão no formato `YYYY-MM-DD`. */
  dataEmissao: string;
  /** Timestamp ISO completo quando hora disponível (ex.: `2026-11-27T18:42:10-03:00`) ou `YYYY-MM-DD`. */
  dhEmi: string;
  rawMatch?: string;
}

export interface AccessKeyYearMonth {
  year: number;
  month: number;
  yyyyMm: string;
}

export interface ValidatedNfceEmissionDateResolution {
  dataEmissao: string | null;
  dhEmi: string | null;
  source: 'extracted' | 'existing' | 'unresolved_aamm_mismatch' | 'unresolved';
  aammMismatch: boolean;
  expectedYearMonth: string | null;
}

function isValidCalendarDateParts(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function isValidClockTimeParts(hour: number, minute: number, second: number): boolean {
  return (
    Number.isInteger(hour) &&
    Number.isInteger(minute) &&
    Number.isInteger(second) &&
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59 &&
    second >= 0 &&
    second <= 59
  );
}

function normalizeTimezoneOffset(rawTz: string | undefined): string {
  if (!rawTz) return '-03:00';
  const trimmed = rawTz.trim().toUpperCase();
  if (trimmed === 'Z') return 'Z';
  const match = trimmed.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!match) return '-03:00';
  return `${match[1]}${match[2]}:${match[3]}`;
}

/**
 * Extrai o ano e mês reais de emissão (`AAMM`, posições `[2..6]`) de uma chave de acesso
 * NF-e/NFC-e de 44 dígitos (ex.: `352611...` -> `{ year: 2026, month: 11, yyyyMm: '2026-11' }`).
 */
export function extractYearMonthFromAccessKey44(
  accessKey: string | null | undefined,
): AccessKeyYearMonth | null {
  const key = extractValidAccessKey44(accessKey);
  if (!key) return null;
  const aa = Number.parseInt(key.slice(2, 4), 10);
  const mm = Number.parseInt(key.slice(4, 6), 10);
  if (!Number.isInteger(aa) || !Number.isInteger(mm) || mm < 1 || mm > 12) {
    return null;
  }
  const year = 2000 + aa;
  return {
    year,
    month: mm,
    yyyyMm: `${year}-${String(mm).padStart(2, '0')}`,
  };
}

/**
 * Converte qualquer string de data/hora de emissão da SEFAZ (ISO `dhEmi`, `YYYY-MM-DD`,
 * ou brasileiro `DD/MM/YYYY HH:mm:ss - Via Consumidor`, `DD/MM/YYYY às HH:mm:ss`, etc.)
 * preservando a data civil local em `dataEmissao` (`YYYY-MM-DD`) e o timestamp completo em `dhEmi`.
 */
export function parseSefazEmissionDateValue(
  raw: string | null | undefined,
): ExtractedSefazEmissionDate | null {
  if (!raw || typeof raw !== 'string') return null;
  const normalized = decodeHtmlEntities(raw).replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;

  // 1) Formato ISO: YYYY-MM-DD ou YYYY-MM-DD[T ]HH:mm(:ss)?(.sss)?(Z|[+-]HH:?MM)?
  const isoMatch = normalized.match(
    /\b(20\d{2})-(\d{2})-(\d{2})(?:[T\s]+(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,6})?\s*(Z|[+-]\d{2}:?\d{2})?)?\b/i,
  );
  if (isoMatch) {
    const year = Number.parseInt(isoMatch[1]!, 10);
    const month = Number.parseInt(isoMatch[2]!, 10);
    const day = Number.parseInt(isoMatch[3]!, 10);
    if (isValidCalendarDateParts(year, month, day)) {
      const dateStr = `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
      if (isoMatch[4] && isoMatch[5]) {
        const hh = Number.parseInt(isoMatch[4], 10);
        const min = Number.parseInt(isoMatch[5], 10);
        const ss = Number.parseInt(isoMatch[6] ?? '00', 10);
        if (isValidClockTimeParts(hh, min, ss)) {
          const tz = normalizeTimezoneOffset(isoMatch[7]);
          return {
            dataEmissao: dateStr,
            dhEmi: `${dateStr}T${isoMatch[4]}:${isoMatch[5]}:${isoMatch[6] ?? '00'}${tz}`,
            rawMatch: isoMatch[0],
          };
        }
      }
      return {
        dataEmissao: dateStr,
        dhEmi: dateStr,
        rawMatch: isoMatch[0],
      };
    }
  }

  // 2) Formato brasileiro: DD/MM/YYYY [às|as|-|T]? [HH:mm(:ss)?] [tz]?
  const brMatch = normalized.match(
    /\b(\d{2})\/(\d{2})\/(20\d{2})(?:\s*(?:(?:[àa]s|[-–T])\s*)?(\d{2}):(\d{2})(?::(\d{2}))?(?:\s*([+-]\d{2}:?\d{2}))?)?\b/i,
  );
  if (brMatch) {
    const day = Number.parseInt(brMatch[1]!, 10);
    const month = Number.parseInt(brMatch[2]!, 10);
    const year = Number.parseInt(brMatch[3]!, 10);
    if (isValidCalendarDateParts(year, month, day)) {
      const dateStr = `${brMatch[3]}-${brMatch[2]}-${brMatch[1]}`;
      if (brMatch[4] && brMatch[5]) {
        const hh = Number.parseInt(brMatch[4], 10);
        const min = Number.parseInt(brMatch[5], 10);
        const ss = Number.parseInt(brMatch[6] ?? '00', 10);
        if (isValidClockTimeParts(hh, min, ss)) {
          const tz = normalizeTimezoneOffset(brMatch[7]);
          return {
            dataEmissao: dateStr,
            dhEmi: `${dateStr}T${brMatch[4]}:${brMatch[5]}:${brMatch[6] ?? '00'}${tz}`,
            rawMatch: brMatch[0],
          };
        }
      }
      return {
        dataEmissao: dateStr,
        dhEmi: dateStr,
        rawMatch: brMatch[0],
      };
    }
  }

  return null;
}

/**
 * Extrai a data/hora real de emissão de páginas HTML da SEFAZ-SP / SVRS
 * (DANFE resumido, visão "Visualizar em Abas" ou XML embutido), suportando quebras de linha,
 * tags `<strong>Emissão:</strong>`, `<label>Data de Emissão</label>`, `Via Consumidor` e `dhEmi`,
 * sem jamais confundir com `Data da Consulta`.
 */
export function extractEmissionDateFromSefazHtml(
  html: string,
): ExtractedSefazEmissionDate | null {
  if (!html || typeof html !== 'string') return null;

  // 1) Tags XML <dhEmi> / <dEmi> eventualmente presentes no documento
  const xmlDateMatch = html.match(
    /<(?:[a-z0-9]+:)?(?:dhEmi|dEmi)\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?(?:dhEmi|dEmi)>/i,
  );
  if (xmlDateMatch?.[1]) {
    const parsed = parseSefazEmissionDateValue(stripHtmlTags(xmlDateMatch[1]));
    if (parsed) return parsed;
  }

  // 2) Campos rotulados estruturados na aba detalhada ("Data de Emissão", "Data/Hora de Emissão", "Emissão")
  const labeledDatePatterns: ReadonlyArray<RegExp> = [
    /^data\s*(?:e|\/)?\s*hora\s*(?:de\s+)?emiss[aã]o$/i,
    /^data\s*(?:de\s+)?emiss[aã]o$/i,
    /^emiss[aã]o$/i,
    /^dhemi$/i,
  ];
  const fromBlock = extractLabeledFieldFromBlock(html, labeledDatePatterns);
  if (fromBlock) {
    const parsed = parseSefazEmissionDateValue(fromBlock);
    if (parsed) return parsed;
  }

  // 3) Tags inline/multilinha do DANFE resumido e abas SEFAZ-SP:
  //    ex.: `<strong>Emissão:</strong>\n  27/11/2026 18:42:10 - Via Consumidor`
  //    ou `<td><label>Data de Emissão</label>\n<span>27/11/2026 18:42:10-03:00</span></td>`
  const htmlTagLabelRegex =
    /<(?:strong|b|label|span|th|td|dt)\b[^>]*>[\s\S]{0,60}?(?:data\s*(?:e|\/)?\s*hora\s*(?:de\s+)?emiss[aã]o|data\s*(?:de\s+)?emiss[aã]o|emiss[aã]o|dhEmi)\s*:?\s*<\/(?:strong|b|label|span|th|td|dt)>(?:[\s\u00A0]|&nbsp;|<br\s*\/?>|<\/?(?:span|b|strong|div|p|td|dd|label)[^>]*>){0,6}([^<]{8,100})/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = htmlTagLabelRegex.exec(html)) !== null) {
    const parsed = parseSefazEmissionDateValue(tagMatch[1]);
    if (parsed) return parsed;
  }

  // 4) Fallback em texto plano higienizado (preservando separadores entre tags e tratando quebras de linha)
  const plainText = stripHtmlTags(html);
  const plainLabelRegex =
    /(?:data\s*(?:e|\/)?\s*hora\s*(?:de\s+)?emiss[aã]o|data\s*(?:de\s+)?emiss[aã]o|\bemiss[aã]o)\s*[:：\-]?\s*(\d{2}\/\d{2}\/20\d{2}(?:\s*(?:(?:[àa]s|[-–T])\s*)?\d{2}:\d{2}(?::\d{2})?(?:\s*[+-]\d{2}:?\d{2})?)?|20\d{2}-\d{2}-\d{2}(?:[T\s]+\d{2}:\d{2}(?::\d{2})?(?:\.\d{1,6})?\s*(?:Z|[+-]\d{2}:?\d{2})?)?)/gi;
  let plainMatch: RegExpExecArray | null;
  while ((plainMatch = plainLabelRegex.exec(plainText)) !== null) {
    const parsed = parseSefazEmissionDateValue(plainMatch[1]);
    if (parsed) return parsed;
  }

  // 5) Padrão textual `Via Consumidor` imediatamente precedido pela data/hora de emissão da SEFAZ-SP
  const viaConsumidorRegex =
    /(\d{2}\/\d{2}\/20\d{2}(?:\s+\d{2}:\d{2}(?::\d{2})?(?:\s*[+-]\d{2}:?\d{2})?)?)\s*[-–]\s*via\s+consumidor\b/i;
  const viaMatch = plainText.match(viaConsumidorRegex);
  if (viaMatch?.[1]) {
    const parsed = parseSefazEmissionDateValue(viaMatch[1]);
    if (parsed) return parsed;
  }

  return null;
}

/**
 * Trava de sanidade via `AAMM` da chave de acesso de 44 dígitos:
 * - Valida a data extraída da SEFAZ/Infosimples contra o `YYYY-MM` esperado pelo `AAMM`;
 * - Impede que uma data de upload (`today`, ex.: `2026-12-30`) sobreviva como `data_emissao`
 *   quando o `AAMM` da chave indica outro mês/ano (ex.: `2611` = `2026-11`).
 */
export function resolveValidatedNfceEmissionDate(params: {
  extractedDataEmissao?: string | null;
  extractedDhEmi?: string | null;
  existingDataEmissao?: string | null;
  existingData?: string | null;
  existingDhEmi?: string | null;
  accessKey?: string | null;
  now?: Date;
  logger?: Pick<Console, 'warn'>;
}): ValidatedNfceEmissionDateResolution {
  const logger = params.logger ?? console;
  const expectedYm = extractYearMonthFromAccessKey44(params.accessKey);
  const expectedYearMonth = expectedYm?.yyyyMm ?? null;
  const now = params.now ?? new Date();
  const todayYmUtc = now.toISOString().slice(0, 7);

  // 1) Prioridade absoluta: data real extraída da SEFAZ/XML/Infosimples
  const extractedParsed =
    parseSefazEmissionDateValue(params.extractedDhEmi) ??
    parseSefazEmissionDateValue(params.extractedDataEmissao);
  if (extractedParsed) {
    if (!expectedYearMonth || extractedParsed.dataEmissao.slice(0, 7) === expectedYearMonth) {
      return {
        dataEmissao: extractedParsed.dataEmissao,
        dhEmi: extractedParsed.dhEmi,
        source: 'extracted',
        aammMismatch: false,
        expectedYearMonth,
      };
    }
    logger.warn(
      `[sefazEmissionDate] Data extraída (${extractedParsed.dataEmissao}) diverge do AAMM da chave (${expectedYearMonth}); descartando valor incoerente.`,
    );
  }

  // 2) Fallback: data já presente no documento, desde que coerente com o AAMM da chave
  const existingParsed =
    parseSefazEmissionDateValue(params.existingDhEmi) ??
    parseSefazEmissionDateValue(params.existingDataEmissao) ??
    parseSefazEmissionDateValue(params.existingData);
  if (existingParsed) {
    if (!expectedYearMonth || existingParsed.dataEmissao.slice(0, 7) === expectedYearMonth) {
      return {
        dataEmissao: existingParsed.dataEmissao,
        dhEmi: existingParsed.dhEmi,
        source: 'existing',
        aammMismatch: false,
        expectedYearMonth,
      };
    }
    logger.warn(
      `[sefazEmissionDate] Data existente no documento (${existingParsed.dataEmissao}) diverge do AAMM da chave (${expectedYearMonth}); bloqueando persistência silenciosa da data de upload/hoje.`,
    );
    return {
      dataEmissao: null,
      dhEmi: null,
      source: 'unresolved_aamm_mismatch',
      aammMismatch: true,
      expectedYearMonth,
    };
  }

  // 3) Nenhuma data válida encontrada: nunca cair silenciosamente para `today` quando AAMM diverge
  if (expectedYearMonth && todayYmUtc !== expectedYearMonth) {
    logger.warn(
      `[sefazEmissionDate] Não foi possível extrair data de emissão real da NFC-e (AAMM esperado=${expectedYearMonth}, hoje=${todayYmUtc}); preservando data_emissao=null sem fallback para hoje.`,
    );
    return {
      dataEmissao: null,
      dhEmi: null,
      source: 'unresolved_aamm_mismatch',
      aammMismatch: true,
      expectedYearMonth,
    };
  }

  return {
    dataEmissao: null,
    dhEmi: null,
    source: 'unresolved',
    aammMismatch: false,
    expectedYearMonth,
  };
}

export function parseSefazXmlProducts(xml: string): {
  items: SefazFiscalItem[];
  emitterCnpj: string | null;
  emitterName: string | null;
  dataEmissao: string | null;
  dhEmi: string | null;
} {
  const emitBlock = xml.match(/<(?:[a-z0-9]+:)?emit[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?emit>/i)?.[1] ?? '';
  const emitterCnpj = extractXmlTag(emitBlock, 'CNPJ')?.replace(/\D/g, '') || null;
  const emitterName = extractXmlTag(emitBlock, 'xFant') || extractXmlTag(emitBlock, 'xNome') || null;
  const ideBlock = xml.match(/<(?:[a-z0-9]+:)?ide[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?ide>/i)?.[1] ?? '';
  const rawXmlDate = extractXmlTag(ideBlock, 'dhEmi') ?? extractXmlTag(ideBlock, 'dEmi');
  const parsedXmlDate = parseSefazEmissionDateValue(rawXmlDate);

  const detRegex = /<(?:[a-z0-9]+:)?det\b([^>]*)>([\s\S]*?)<\/(?:[a-z0-9]+:)?det>/gi;
  const items: SefazFiscalItem[] = [];
  let match: RegExpExecArray | null;
  let seq = 0;

  while ((match = detRegex.exec(xml)) !== null) {
    seq += 1;
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    const nItemAttr = attrs.match(/nItem=["'](\d+)["']/i)?.[1];
    const itemIndex = nItemAttr ? Number.parseInt(nItemAttr, 10) : seq;
    const prodBlock =
      body.match(/<(?:[a-z0-9]+:)?prod[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?prod>/i)?.[1] ?? body;

    const built = buildNormalizedFiscalItem({
      itemIndex,
      cProd: extractXmlTag(prodBlock, 'cProd'),
      xProd: extractXmlTag(prodBlock, 'xProd') ?? '',
      cEAN: extractXmlTag(prodBlock, 'cEAN'),
      cEANTrib: extractXmlTag(prodBlock, 'cEANTrib'),
      ncm: extractXmlTag(prodBlock, 'NCM'),
      cest: extractXmlTag(prodBlock, 'CEST'),
      cfop: extractXmlTag(prodBlock, 'CFOP'),
      qCom: parseBrazilianDecimal(extractXmlTag(prodBlock, 'qCom')),
      uCom: extractXmlTag(prodBlock, 'uCom'),
      vUnCom: parseBrazilianDecimal(extractXmlTag(prodBlock, 'vUnCom')),
      vProd: parseBrazilianDecimal(extractXmlTag(prodBlock, 'vProd')),
      vDesc: parseBrazilianDecimal(extractXmlTag(prodBlock, 'vDesc')),
    });
    if (built) items.push(built);
  }

  return {
    items,
    emitterCnpj,
    emitterName,
    dataEmissao: parsedXmlDate?.dataEmissao ?? null,
    dhEmi: parsedXmlDate?.dhEmi ?? null,
  };
}

export interface ParsedSefazXmlDocument {
  accessKey44: string | null;
  model: '55' | '65' | null;
  emitterCnpj: string | null;
  nomeFantasia: string | null;
  razaoSocial: string | null;
  displayName: string | null;
  dataEmissao: string | null;
  valorTotal: number | null;
  valorDescontos: number | null;
  items: SefazFiscalItem[];
  allItems: SefazFiscalItem[];
  discardedBagsCount: number;
}

/**
 * Parser completo de documento XML fiscal brasileiro (NF-e modelo 55 ou NFC-e modelo 65):
 * reaproveita `parseSefazXmlProducts` e extrai metadados do cabeçalho (`chNFe` / `infNFe Id`,
 * `dhEmi`/`dEmi`, `ICMSTot/vNF`, `ICMSTot/vDesc`, `emit/xFant` e `emit/xNome`) aplicando
 * priorização conceitual de nome fantasia amigável via `resolveFriendlyEmitterName`.
 */
export function parseSefazXmlDocument(xml: string): ParsedSefazXmlDocument {
  const base = parseSefazXmlProducts(xml);
  const filteredItems = base.items.filter((item) => !item.discardedAsCheckoutBag);

  const emitBlock =
    xml.match(/<(?:[a-z0-9]+:)?emit[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?emit>/i)?.[1] ?? '';
  const rawFantasia = extractXmlTag(emitBlock, 'xFant');
  const rawRazao = extractXmlTag(emitBlock, 'xNome');
  const nomeFantasia =
    rawFantasia && !isGenericStorePlaceholder(rawFantasia) ? rawFantasia : null;
  const razaoSocial = rawRazao && !isGenericStorePlaceholder(rawRazao) ? rawRazao : null;
  const friendlyEmitter = resolveFriendlyEmitterName({ nomeFantasia, razaoSocial });
  const displayName = friendlyEmitter.displayName ?? nomeFantasia ?? razaoSocial ?? base.emitterName;

  // Chave de acesso 44 dígitos: <chNFe> (protNFe) ou atributo Id="NFe<44d>" em <infNFe>
  const chNFeTag = extractXmlTag(xml, 'chNFe')?.replace(/\D/g, '') ?? '';
  const infNFeIdMatch = xml.match(/<(?:[a-z0-9]+:)?infNFe\b[^>]*\bId=["'](?:NFe)?(\d{44})["']/i);
  const rawKey = chNFeTag.length === 44 ? chNFeTag : (infNFeIdMatch?.[1] ?? '');
  const accessKey44 = /^\d{44}$/.test(rawKey) ? rawKey : null;

  const ideBlock =
    xml.match(/<(?:[a-z0-9]+:)?ide[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?ide>/i)?.[1] ?? '';
  const rawModel = extractXmlTag(ideBlock, 'mod') ?? (accessKey44 ? accessKey44.slice(20, 22) : null);
  const model: '55' | '65' | null = rawModel === '55' || rawModel === '65' ? rawModel : null;
  const rawDate = extractXmlTag(ideBlock, 'dhEmi') ?? extractXmlTag(ideBlock, 'dEmi');
  const dataEmissao = rawDate && rawDate.trim().length >= 10 ? rawDate.trim() : null;

  const totalBlock =
    xml.match(/<(?:[a-z0-9]+:)?ICMSTot[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?ICMSTot>/i)?.[1] ?? '';
  const valorTotal = parseBrazilianDecimal(extractXmlTag(totalBlock, 'vNF'));
  const valorDescontos = parseBrazilianDecimal(extractXmlTag(totalBlock, 'vDesc'));

  return {
    accessKey44,
    model,
    emitterCnpj: base.emitterCnpj,
    nomeFantasia,
    razaoSocial,
    displayName,
    dataEmissao,
    valorTotal,
    valorDescontos,
    items: filteredItems,
    allItems: base.items,
    discardedBagsCount: base.items.length - filteredItems.length,
  };
}

// =============================================================================
// PARSER DA VISÃO "VISUALIZAR EM ABAS" -> ABA "PRODUTOS / SERVIÇOS" (SEFAZ-SP & SVRS)
// =============================================================================

function normalizeSefazLabelText(rawHtml: string): string {
  return stripHtmlTags(rawHtml)
    .toLowerCase()
    .replace(/[:：]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const SEFAZ_CEAN_LABEL_PATTERNS: ReadonlyArray<RegExp> = [
  /c[oó]digo\s+ean\s+comercial/i,
  /^ean\s+comercial$/i,
  /gtin\s+comercial/i,
  /c[oó]digo\s+de\s+barras(?:\s*\(?ean\)?|\s+comercial)?/i,
  /^c[oó]d\.?\s*ean(?:\s+comercial)?$/i,
  /^cean$/i,
  /^ean$/i,
];

const SEFAZ_CEAN_TRIB_LABEL_PATTERNS: ReadonlyArray<RegExp> = [
  /c[oó]digo\s+ean\s+tribut[aá]vel/i,
  /^ean\s+tribut[aá]vel$/i,
  /gtin\s+tribut[aá]vel/i,
  /^c[oó]d\.?\s*ean\s+trib/i,
  /^ceantrib$/i,
];

function extractLabeledFieldFromBlock(
  blockHtml: string,
  labelPatterns: ReadonlyArray<RegExp>,
): string | null {
  // Padrão 1 (SEFAZ-SP / SVRS clássico): <label>Código EAN Comercial</label><span>789...</span>
  const labelSpanRegex =
    /<label[^>]*>([\s\S]*?)<\/label>\s*(?:<br\s*\/?>\s*)?<span[^>]*>([\s\S]*?)<\/span>/gi;
  let m: RegExpExecArray | null;
  while ((m = labelSpanRegex.exec(blockHtml)) !== null) {
    const labelText = normalizeSefazLabelText(m[1] ?? '');
    if (labelPatterns.some((pattern) => pattern.test(labelText))) {
      const valueText = stripHtmlTags(m[2] ?? '');
      if (valueText.length > 0) return valueText;
    }
  }

  // Padrão 2 (Tabela de células <td><b>Label</b></td><td>Valor</td> ou <th>Label</th><td>Valor</td>)
  const cellPairRegex =
    /<t[hd][^>]*>([\s\S]*?)<\/t[hd]>\s*<td[^>]*>([\s\S]*?)<\/td>/gi;
  while ((m = cellPairRegex.exec(blockHtml)) !== null) {
    const labelText = normalizeSefazLabelText(m[1] ?? '');
    if (labelPatterns.some((pattern) => pattern.test(labelText))) {
      const valueText = stripHtmlTags(m[2] ?? '');
      if (valueText.length > 0) return valueText;
    }
  }

  // Padrão 3 (Div/Span com título em <strong> ou <b> seguido de texto no mesmo container)
  const inlineStrongRegex =
    /<(?:strong|b|span)[^>]*>([\s\S]*?)<\/(?:strong|b|span)>\s*:?\s*([^<\n\r]{1,120})/gi;
  while ((m = inlineStrongRegex.exec(blockHtml)) !== null) {
    const labelText = normalizeSefazLabelText(m[1] ?? '');
    if (labelPatterns.some((pattern) => pattern.test(labelText))) {
      const valueText = decodeHtmlEntities(m[2] ?? '').replace(/\s+/g, ' ').trim();
      if (valueText.length > 0) return valueText;
    }
  }

  return null;
}

function extractProdSectionHtml(fullHtml: string): string {
  // SEFAZ-SP / SVRS usa <div id="Prod" ...> ou <div id="aba_nft_3" ...> para a aba Produtos / Serviços
  const prodStartMatch = fullHtml.match(
    /<div\b[^>]*id=["'](?:Prod|tabProd|aba_nft_3|ctl00_ContentPlaceHolder1_pnlProd|divProdutos)["'][^>]*>/i,
  );
  if (prodStartMatch && prodStartMatch.index !== undefined) {
    const startIdx = prodStartMatch.index;
    const afterStart = fullHtml.slice(startIdx);
    // Delimita até a próxima aba principal (Totais, Transporte, Cobrança, Inf, etc.)
    const nextTabMatch = afterStart.slice(100).match(
      /<div\b[^>]*id=["'](?:Totais|Transporte|Cobranca|Inf|Avulsa|aba_nft_[4-9])["'][^>]*>/i,
    );
    if (nextTabMatch && nextTabMatch.index !== undefined) {
      return afterStart.slice(0, 100 + nextTabMatch.index);
    }
    return afterStart;
  }
  return fullHtml;
}

function extractEmitterInfoFromHtml(html: string): {
  emitterCnpj: string | null;
  emitterName: string | null;
} {
  const cnpjRaw =
    extractLabeledFieldFromBlock(html, [/^cnpj$/i, /cnpj\s+do\s+emitente/i]) ??
    html.match(/CNPJ:\s*(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{14})/i)?.[1] ??
    null;
  const emitterCnpj = cnpjRaw ? cnpjRaw.replace(/\D/g, '') : null;

  const rawEmitterNameCandidates: Array<string | null> = [
    extractLabeledFieldFromBlock(html, [
      /nome\s*\/\s*raz[aã]o\s+social/i,
      /raz[aã]o\s+social/i,
      /nome\s+fantasia/i,
    ]),
    stripHtmlTags(
      html.match(/<(?:div|span)[^>]*class=["'][^"']*txtTopo[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/i)?.[1] ??
        '',
    ),
    stripHtmlTags(
      html.match(/<(?:div|span)[^>]*id=["'][^"']*(?:u20|lblNomeEmitente|lblRazaoSocial)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/i)?.[1] ??
        '',
    ),
  ];

  const emitterName =
    rawEmitterNameCandidates.find(
      (candidate): candidate is string =>
        typeof candidate === 'string' &&
        candidate.trim().length > 0 &&
        !isGenericStorePlaceholder(candidate),
    ) ?? null;

  return {
    emitterCnpj: emitterCnpj && emitterCnpj.length === 14 ? emitterCnpj : null,
    emitterName,
  };
}

/**
 * Faz o parse completo da aba "Produtos / Serviços" na visão "Visualizar em Abas"
 * da SEFAZ-SP (`nfce.fazenda.sp.gov.br`) e SVRS (`dfe-portal.svrs.rs.gov.br`).
 *
 * Suporta:
 * - Pares clássicos `table.toggle.box` (cabeçalho resumido do item) + `table.toggable.box`
 *   (detalhes completos: Código do Produto, NCM, CEST, CFOP, cEAN, cEANTrib, Valor do Desconto, etc.);
 * - Blocos `<fieldset>` / `<tr>` detalhados por item em variações SVRS;
 * - Fallback para tabela resumida do DANFE (`#tabResult`) caso a página não exponha abas.
 */
export function parseSefazTabbedProductsHtml(html: string): {
  items: SefazFiscalItem[];
  sourceMode: 'tabbed_html' | 'danfe_resumido_fallback';
  emitterCnpj: string | null;
  emitterName: string | null;
  dataEmissao: string | null;
  dhEmi: string | null;
} {
  const { emitterCnpj, emitterName } = extractEmitterInfoFromHtml(html);
  const extractedDate = extractEmissionDateFromSefazHtml(html);
  const dataEmissao = extractedDate?.dataEmissao ?? null;
  const dhEmi = extractedDate?.dhEmi ?? null;
  const prodSection = extractProdSectionHtml(html);
  const items: SefazFiscalItem[] = [];

  // Estratégia 1: Pares SEFAZ-SP / SVRS `table.toggle.box` + `table.toggable.box`
  const togglePairRegex =
    /<table\b[^>]*class=["'][^"']*\btoggle\b[^"']*["'][^>]*>([\s\S]*?)<\/table>\s*<table\b[^>]*class=["'][^"']*\btoggable\b[^"']*["'][^>]*>([\s\S]*?)<\/table>/gi;
  let pairMatch: RegExpExecArray | null;
  let seq = 0;

  while ((pairMatch = togglePairRegex.exec(prodSection)) !== null) {
    seq += 1;
    const headerTable = pairMatch[1] ?? '';
    const detailTable = pairMatch[2] ?? '';
    const combined = `${headerTable}\n${detailTable}`;

    const idxText = headerTable.match(/class=["'][^"']*fixo-prod-serv-numero[^"']*["'][^>]*>([\s\S]*?)<\/td>/i)?.[1];
    const itemIndex = idxText ? Number.parseInt(stripHtmlTags(idxText), 10) || seq : seq;

    const xProdFromClass = headerTable.match(
      /class=["'][^"']*fixo-prod-serv-descricao[^"']*["'][^>]*>([\s\S]*?)<\/td>/i,
    )?.[1];
    const xProd =
      (xProdFromClass ? stripHtmlTags(xProdFromClass) : null) ??
      extractLabeledFieldFromBlock(combined, [/^descri[cç][aã]o$/i, /^xprod$/i, /descri[cç][aã]o\s+do\s+produto/i]) ??
      '';

    const qComFromClass = headerTable.match(
      /class=["'][^"']*fixo-prod-serv-qtd[^"']*["'][^>]*>([\s\S]*?)<\/td>/i,
    )?.[1];
    const uComFromClass = headerTable.match(
      /class=["'][^"']*fixo-prod-serv-uc[^"']*["'][^>]*>([\s\S]*?)<\/td>/i,
    )?.[1];
    const vProdFromClass = headerTable.match(
      /class=["'][^"']*fixo-prod-serv-vb[^"']*["'][^>]*>([\s\S]*?)<\/td>/i,
    )?.[1];

    const cProd = extractLabeledFieldFromBlock(combined, [
      /c[oó]digo\s+do\s+produto/i,
      /^cprod$/i,
      /^c[oó]d\.?\s*prod/i,
    ]);
    const cEAN = extractLabeledFieldFromBlock(combined, SEFAZ_CEAN_LABEL_PATTERNS);
    const cEANTrib = extractLabeledFieldFromBlock(combined, SEFAZ_CEAN_TRIB_LABEL_PATTERNS);
    const ncm = extractLabeledFieldFromBlock(combined, [
      /c[oó]digo\s+ncm/i,
      /^ncm$/i,
    ]);
    const cest = extractLabeledFieldFromBlock(combined, [
      /c[oó]digo\s+cest/i,
      /^cest$/i,
    ]);
    const cfop = extractLabeledFieldFromBlock(combined, [
      /^cfop$/i,
      /c[oó]digo\s+cfop/i,
    ]);
    const qComRaw =
      extractLabeledFieldFromBlock(combined, [
        /quantidade\s+comercial/i,
        /^qtd\.?\s*comercial/i,
        /^qcom$/i,
      ]) ?? (qComFromClass ? stripHtmlTags(qComFromClass) : null);
    const uComRaw =
      extractLabeledFieldFromBlock(combined, [
        /unidade\s+comercial/i,
        /^unid\.?\s*comercial/i,
        /^ucom$/i,
      ]) ?? (uComFromClass ? stripHtmlTags(uComFromClass) : null);
    const vUnComRaw = extractLabeledFieldFromBlock(combined, [
      /valor\s+unit[aá]rio\s+de\s+comercializa[cç][aã]o/i,
      /valor\s+unit[aá]rio\s+comercial/i,
      /^vl\.?\s*unit/i,
      /^vuncom$/i,
    ]);
    const vProdRaw =
      extractLabeledFieldFromBlock(combined, [
        /valor\s+total\s+bruto/i,
        /valor\s+do\s+produto/i,
        /^vprod$/i,
      ]) ?? (vProdFromClass ? stripHtmlTags(vProdFromClass) : null);
    const vDescRaw = extractLabeledFieldFromBlock(combined, [
      /valor\s+do\s+desconto/i,
      /^desconto$/i,
      /^vdesc$/i,
    ]);

    const built = buildNormalizedFiscalItem({
      itemIndex,
      xProd,
      cProd,
      cEAN,
      cEANTrib,
      ncm,
      cest,
      cfop,
      qCom: parseBrazilianDecimal(qComRaw),
      uCom: uComRaw,
      vUnCom: parseBrazilianDecimal(vUnComRaw),
      vProd: parseBrazilianDecimal(vProdRaw),
      vDesc: parseBrazilianDecimal(vDescRaw),
    });
    if (built) items.push(built);
  }

  if (items.length > 0) {
    return { items, sourceMode: 'tabbed_html', emitterCnpj, emitterName, dataEmissao, dhEmi };
  }

  // Estratégia 2: Blocos detalhados alternativos (SVRS / layouts por item com `Código NCM` + `Código EAN Comercial`)
  if (/c[oó]digo\s+ncm|c[oó]digo\s+ean\s+comercial|ceantrib/i.test(prodSection)) {
    const blockSplits = prodSection.split(
      /(?=<(?:div|table|fieldset)\b[^>]*(?:id=["']Item\s*\+|class=["'][^"']*(?:box|item-detalhe|prod-item)[^"']*["'])[^>]*>)/i,
    );
    let altSeq = 0;
    for (const block of blockSplits) {
      if (!/c[oó]digo\s+ncm|c[oó]digo\s+ean\s+comercial|c[oó]digo\s+do\s+produto/i.test(block)) {
        continue;
      }
      const xProd = extractLabeledFieldFromBlock(block, [
        /^descri[cç][aã]o$/i,
        /descri[cç][aã]o\s+do\s+produto/i,
        /^xprod$/i,
      ]);
      if (!xProd) continue;
      altSeq += 1;
      const built = buildNormalizedFiscalItem({
        itemIndex: altSeq,
        xProd,
        cProd: extractLabeledFieldFromBlock(block, [/c[oó]digo\s+do\s+produto/i, /^cprod$/i]),
        cEAN: extractLabeledFieldFromBlock(block, SEFAZ_CEAN_LABEL_PATTERNS),
        cEANTrib: extractLabeledFieldFromBlock(block, SEFAZ_CEAN_TRIB_LABEL_PATTERNS),
        ncm: extractLabeledFieldFromBlock(block, [/c[oó]digo\s+ncm/i, /^ncm$/i]),
        cest: extractLabeledFieldFromBlock(block, [/c[oó]digo\s+cest/i, /^cest$/i]),
        cfop: extractLabeledFieldFromBlock(block, [/^cfop$/i]),
        qCom: parseBrazilianDecimal(
          extractLabeledFieldFromBlock(block, [/quantidade\s+comercial/i, /^qtd/i, /^qcom$/i]),
        ),
        uCom: extractLabeledFieldFromBlock(block, [/unidade\s+comercial/i, /^unid/i, /^ucom$/i]),
        vUnCom: parseBrazilianDecimal(
          extractLabeledFieldFromBlock(block, [/valor\s+unit[aá]rio/i, /^vuncom$/i]),
        ),
        vProd: parseBrazilianDecimal(
          extractLabeledFieldFromBlock(block, [/valor\s+total/i, /valor\s+do\s+produto/i, /^vprod$/i]),
        ),
        vDesc: parseBrazilianDecimal(
          extractLabeledFieldFromBlock(block, [/valor\s+do\s+desconto/i, /^desconto$/i, /^vdesc$/i]),
        ),
      });
      if (built) items.push(built);
    }
    if (items.length > 0) {
      return { items, sourceMode: 'tabbed_html', emitterCnpj, emitterName, dataEmissao, dhEmi };
    }
  }

  // Estratégia 3 (fallback): Tabela DANFE resumido (`tr[id^="Item"]`) quando portal não oferecer abas
  const danfeRowRegex = /<tr\b[^>]*id=["']Item\s*\+\s*(\d+)["'][^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = danfeRowRegex.exec(html)) !== null) {
    const itemIndex = Number.parseInt(rowMatch[1] ?? '0', 10) || items.length + 1;
    const rowHtml = rowMatch[2] ?? '';
    const titleRaw = rowHtml.match(/class=["'][^"']*txtTit[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1];
    const codRaw = rowHtml.match(/class=["'][^"']*RCod[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1];
    const qtdRaw = rowHtml.match(/class=["'][^"']*Rqtd[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1];
    const unRaw = rowHtml.match(/class=["'][^"']*RUN[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1];
    const vUnRaw = rowHtml.match(/class=["'][^"']*RvlUnit[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1];
    const vTotRaw = rowHtml.match(/class=["'][^"']*valor[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1];

    const cProdClean = codRaw
      ? stripHtmlTags(codRaw).replace(/^\(?c[oó]digo:\s*/i, '').replace(/\)$/, '').trim()
      : null;
    const qClean = qtdRaw ? stripHtmlTags(qtdRaw).replace(/^qtde\.?:\s*/i, '').trim() : null;
    const uClean = unRaw ? stripHtmlTags(unRaw).replace(/^un:\s*/i, '').trim() : null;
    const vUnClean = vUnRaw
      ? stripHtmlTags(vUnRaw).replace(/^vl\.?\s*unit\.?:\s*/i, '').trim()
      : null;

    const built = buildNormalizedFiscalItem({
      itemIndex,
      xProd: titleRaw ? stripHtmlTags(titleRaw) : '',
      cProd: cProdClean,
      qCom: parseBrazilianDecimal(qClean),
      uCom: uClean,
      vUnCom: parseBrazilianDecimal(vUnClean),
      vProd: parseBrazilianDecimal(vTotRaw ? stripHtmlTags(vTotRaw) : null),
      vDesc: 0,
    });
    if (built) items.push(built);
  }

  return {
    items,
    sourceMode: 'danfe_resumido_fallback',
    emitterCnpj,
    emitterName,
    dataEmissao,
    dhEmi,
  };
}

// =============================================================================
// NAVEGAÇÃO HTTP PARA "VISUALIZAR EM ABAS" -> ABA "PRODUTOS / SERVIÇOS"
// =============================================================================

interface HtmlNavigationAction {
  method: 'GET' | 'POST';
  url: string;
  body?: URLSearchParams;
  label: string;
}

const ASPNET_CRITICAL_STATE_FIELDS = [
  '__VIEWSTATE',
  '__VIEWSTATEGENERATOR',
  '__EVENTVALIDATION',
  '__VIEWSTATEENCRYPTED',
  '__PREVIOUSPAGE',
  '__EVENTTARGET',
  '__EVENTARGUMENT',
] as const;

function readHtmlAttr(attrs: string, attrName: string): string {
  const regex = new RegExp(
    `\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`,
    'i',
  );
  const match = attrs.match(regex);
  if (!match) return '';
  return match[1] ?? match[2] ?? match[3] ?? '';
}

export function extractHiddenFormFields(html: string): URLSearchParams {
  const params = new URLSearchParams();
  const inputRegex = /<input\b([^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = inputRegex.exec(html)) !== null) {
    const attrs = m[1] ?? '';
    const typeMatch = (readHtmlAttr(attrs, 'type') || 'text').toLowerCase();
    const name = readHtmlAttr(attrs, 'name') || readHtmlAttr(attrs, 'id');
    const isCriticalAspNetField = ASPNET_CRITICAL_STATE_FIELDS.includes(
      name as (typeof ASPNET_CRITICAL_STATE_FIELDS)[number],
    );
    if (typeMatch !== 'hidden' && !isCriticalAspNetField) continue;
    if (!name) continue;
    const value = readHtmlAttr(attrs, 'value');
    params.set(name, decodeHtmlEntities(value));
  }
  return params;
}

function listCapturedViewStateFields(body?: URLSearchParams): string[] {
  if (!body) return [];
  return ASPNET_CRITICAL_STATE_FIELDS.filter((field) => {
    const val = body.get(field);
    return val !== null && val.length > 0;
  });
}

function extractFormActionUrl(html: string, currentUrl: string): string | null {
  const formMatch = html.match(/<form\b([^>]*)>/i);
  const rawAction = formMatch?.[1] ? decodeHtmlEntities(readHtmlAttr(formMatch[1], 'action')).trim() : '';
  try {
    const resolved = rawAction ? new URL(rawAction, currentUrl) : new URL(currentUrl);
    return validateSefazUrl(resolved.toString()) ? resolved.toString() : null;
  } catch {
    return null;
  }
}

function matchDoPostBack(text: string): { target: string; arg: string } | null {
  if (!text) return null;
  const decoded = decodeHtmlEntities(text);
  const postbackMatch = decoded.match(
    /__doPostBack\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]*)['"]\s*\)/i,
  );
  if (!postbackMatch?.[1]) return null;
  return { target: postbackMatch[1], arg: postbackMatch[2] ?? '' };
}

/**
 * Detecta o botão/link "Visualizar em Abas" no DANFE resumido (SEFAZ-SP ou SVRS)
 * e monta a ação HTTP (GET ou POST WebForms) preservando `__VIEWSTATE`,
 * `__VIEWSTATEGENERATOR`, `__EVENTVALIDATION` e mantendo URL estritamente validada.
 */
export function detectVisualizarEmAbasAction(
  html: string,
  currentUrl: string,
): HtmlNavigationAction | null {
  // 1. Link direto <a href="...">Visualizar em Abas</a> ou postback via href/onclick
  const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRegex.exec(html)) !== null) {
    const attrs = m[1] ?? '';
    const inner = stripHtmlTags(m[2] ?? '');
    const href = readHtmlAttr(attrs, 'href');
    const onclick = readHtmlAttr(attrs, 'onclick');
    const idAttr = readHtmlAttr(attrs, 'id');
    const isAbasAnchor =
      /visualizar\s+em\s+abas|vers[aã]o\s+completa|exibir\s+em\s+abas/i.test(inner) ||
      /visualizarabas|btvisualizarabas|btnvisualizarabas|consultaabas/i.test(idAttr) ||
      /consultaabas|visualizarabas/i.test(href) ||
      /visualizarabas|btvisualizarabas|btnvisualizarabas/i.test(onclick);
    if (!isAbasAnchor) continue;

    // Caso ASP.NET __doPostBack('target','arg') em href ou onclick
    const postback = matchDoPostBack(href) ?? matchDoPostBack(onclick);
    if (postback) {
      const actionUrl = extractFormActionUrl(html, currentUrl);
      if (!actionUrl) continue;
      const body = extractHiddenFormFields(html);
      body.set('__EVENTTARGET', postback.target);
      body.set('__EVENTARGUMENT', postback.arg);
      return { method: 'POST', url: actionUrl, body, label: 'postback_visualizar_abas_anchor' };
    }

    if (href && !/^javascript:/i.test(href) && !href.startsWith('#')) {
      try {
        const target = new URL(decodeHtmlEntities(href), currentUrl);
        if (validateSefazUrl(target.toString())) {
          return { method: 'GET', url: target.toString(), label: 'get_visualizar_abas_anchor' };
        }
      } catch {
        // ignora href malformado
      }
    }
  }

  // 2. Botão submit ASP.NET WebForms <input type="submit" name="btnVisualizarAbas" value="Visualizar em Abas" />
  const inputRegex = /<input\b([^>]*)>/gi;
  while ((m = inputRegex.exec(html)) !== null) {
    const attrs = m[1] ?? '';
    const type = readHtmlAttr(attrs, 'type').toLowerCase();
    if (type !== 'submit' && type !== 'button' && type !== 'image') continue;
    const name = readHtmlAttr(attrs, 'name');
    const value = decodeHtmlEntities(readHtmlAttr(attrs, 'value'));
    const idAttr = readHtmlAttr(attrs, 'id');
    const onclick = readHtmlAttr(attrs, 'onclick');
    const isAbasBtn =
      /visualizar\s+em\s+abas|vers[aã]o\s+completa/i.test(value) ||
      /visualizarabas|btvisualizarabas|btnvisualizarabas/i.test(name) ||
      /visualizarabas|btvisualizarabas|btnvisualizarabas/i.test(idAttr) ||
      /visualizarabas|btvisualizarabas|btnvisualizarabas/i.test(onclick);
    if (!isAbasBtn) continue;

    const actionUrl = extractFormActionUrl(html, currentUrl);
    if (!actionUrl) continue;
    const body = extractHiddenFormFields(html);
    const postback = matchDoPostBack(onclick);
    if (postback) {
      body.set('__EVENTTARGET', postback.target);
      body.set('__EVENTARGUMENT', postback.arg);
      return { method: 'POST', url: actionUrl, body, label: 'postback_visualizar_abas_input' };
    }
    if (!name) continue;
    body.set(name, value || 'Visualizar em Abas');
    return { method: 'POST', url: actionUrl, body, label: 'post_visualizar_abas_submit' };
  }

  // 3. Elemento <button>Visualizar em Abas</button>
  const buttonRegex = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  while ((m = buttonRegex.exec(html)) !== null) {
    const attrs = m[1] ?? '';
    const inner = stripHtmlTags(m[2] ?? '');
    const name = readHtmlAttr(attrs, 'name');
    const value = decodeHtmlEntities(readHtmlAttr(attrs, 'value'));
    const idAttr = readHtmlAttr(attrs, 'id');
    const onclick = readHtmlAttr(attrs, 'onclick');
    const isAbasBtn =
      /visualizar\s+em\s+abas|vers[aã]o\s+completa/i.test(inner) ||
      /visualizarabas|btvisualizarabas|btnvisualizarabas/i.test(name) ||
      /visualizarabas|btvisualizarabas|btnvisualizarabas/i.test(idAttr);
    if (!isAbasBtn) continue;

    const actionUrl = extractFormActionUrl(html, currentUrl);
    if (!actionUrl) continue;
    const body = extractHiddenFormFields(html);
    const postback = matchDoPostBack(onclick);
    if (postback) {
      body.set('__EVENTTARGET', postback.target);
      body.set('__EVENTARGUMENT', postback.arg);
      return { method: 'POST', url: actionUrl, body, label: 'postback_visualizar_abas_button' };
    }
    if (!name) continue;
    body.set(name, value || inner || 'Visualizar em Abas');
    return { method: 'POST', url: actionUrl, body, label: 'post_visualizar_abas_button' };
  }

  return null;
}

/**
 * Detecta caso a aba "Produtos / Serviços" precise de um postback ou GET secundário
 * (quando o HTML da visão em abas não traz o `<div id="Prod">` já preenchido).
 */
export function detectProdutosServicosTabAction(
  html: string,
  currentUrl: string,
): HtmlNavigationAction | null {
  const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRegex.exec(html)) !== null) {
    const attrs = m[1] ?? '';
    const inner = stripHtmlTags(m[2] ?? '');
    const href = readHtmlAttr(attrs, 'href');
    const onclick = readHtmlAttr(attrs, 'onclick');
    const idAttr = readHtmlAttr(attrs, 'id');
    const isProdTab =
      /produtos\s*(?:\/|e)\s*servi[cç]os/i.test(inner) ||
      /tabprodutos|abaprodutos|btnprodutos|lnkprodutos/i.test(idAttr);
    if (!isProdTab) continue;

    const postback = matchDoPostBack(href) ?? matchDoPostBack(onclick);
    if (postback) {
      const actionUrl = extractFormActionUrl(html, currentUrl);
      if (!actionUrl) continue;
      const body = extractHiddenFormFields(html);
      body.set('__EVENTTARGET', postback.target);
      body.set('__EVENTARGUMENT', postback.arg);
      return { method: 'POST', url: actionUrl, body, label: 'postback_aba_produtos_servicos' };
    }

    if (href && !/^javascript:/i.test(href) && !href.startsWith('#')) {
      try {
        const target = new URL(decodeHtmlEntities(href), currentUrl);
        if (validateSefazUrl(target.toString())) {
          return { method: 'GET', url: target.toString(), label: 'get_aba_produtos_servicos' };
        }
      } catch {
        // ignora
      }
    }
  }

  // Fallback: botão submit / input da aba "Produtos / Serviços"
  const inputRegex = /<input\b([^>]*)>/gi;
  while ((m = inputRegex.exec(html)) !== null) {
    const attrs = m[1] ?? '';
    const type = readHtmlAttr(attrs, 'type').toLowerCase();
    if (type !== 'submit' && type !== 'button' && type !== 'image') continue;
    const name = readHtmlAttr(attrs, 'name');
    const value = decodeHtmlEntities(readHtmlAttr(attrs, 'value'));
    const idAttr = readHtmlAttr(attrs, 'id');
    const onclick = readHtmlAttr(attrs, 'onclick');
    const isProdBtn =
      /produtos\s*(?:\/|e)\s*servi[cç]os/i.test(value) ||
      /tabprodutos|abaprodutos|btnprodutos/i.test(name) ||
      /tabprodutos|abaprodutos|btnprodutos/i.test(idAttr);
    if (!isProdBtn) continue;

    const actionUrl = extractFormActionUrl(html, currentUrl);
    if (!actionUrl) continue;
    const body = extractHiddenFormFields(html);
    const postback = matchDoPostBack(onclick);
    if (postback) {
      body.set('__EVENTTARGET', postback.target);
      body.set('__EVENTARGUMENT', postback.arg);
      return { method: 'POST', url: actionUrl, body, label: 'postback_aba_produtos_input' };
    }
    if (!name) continue;
    body.set(name, value || 'Produtos / Serviços');
    return { method: 'POST', url: actionUrl, body, label: 'post_aba_produtos_submit' };
  }

  return null;
}

function splitCombinedSetCookieHeader(headerValue: string): string[] {
  // Divide múltiplos Set-Cookie combinados por vírgula sem quebrar datas em `Expires=Mon, 08 Dec ...`
  return headerValue
    .split(/,(?=\s*[A-Za-z0-9_!#$%&'*+.^`|~-]+=)/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function collectCookies(
  cookieJar: Map<string, string>,
  headers: { get(name: string): string | null; getSetCookie?: () => string[] },
): void {
  const rawList: string[] = [];
  if (typeof headers.getSetCookie === 'function') {
    const list = headers.getSetCookie();
    if (Array.isArray(list) && list.length > 0) {
      for (const item of list) {
        if (typeof item === 'string' && item.trim().length > 0) {
          rawList.push(item);
        }
      }
    }
  }
  if (rawList.length === 0) {
    const single = headers.get('set-cookie');
    if (single) {
      rawList.push(...splitCombinedSetCookieHeader(single));
    }
  }
  for (const entry of rawList) {
    const firstPart = entry.split(';')[0]?.trim();
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    if (name) cookieJar.set(name, val);
  }
}

function serializeCookies(cookieJar: Map<string, string>): string {
  return Array.from(cookieJar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function isHttpRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function safeSefazFetch(
  urlStr: string,
  options: {
    method?: 'GET' | 'POST';
    body?: URLSearchParams;
    cookieJar: Map<string, string>;
    referer?: string;
    fetchFn: SefazFetchLike;
    timeoutMs: number;
  },
): Promise<{ status: number; ok: boolean; finalUrl: string; text: string; redirectHops: number }> {
  let currentUrlObj = validateSefazUrl(urlStr);
  if (!currentUrlObj) {
    throw new Error(`URL fora da allowlist oficial SEFAZ/SVRS bloqueada: ${urlStr}`);
  }

  let currentMethod: 'GET' | 'POST' = options.method ?? 'GET';
  let currentBody: URLSearchParams | undefined = options.body;
  let currentReferer = options.referer;
  let redirectHops = 0;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    while (true) {
      const headers = buildCleanBrowserHeaders({
        acceptKind: 'html',
        referer: currentReferer,
        origin: currentMethod === 'POST' && currentBody ? currentUrlObj.origin : undefined,
      });
      const cookieHeader = serializeCookies(options.cookieJar);
      if (cookieHeader) headers.Cookie = cookieHeader;
      if (currentMethod === 'POST' && currentBody) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }

      const response = await options.fetchFn(currentUrlObj.toString(), {
        method: currentMethod,
        headers,
        body: currentMethod === 'POST' && currentBody ? currentBody.toString() : undefined,
        redirect: 'manual',
        signal: controller.signal,
      });

      // Captura Set-Cookie em TODAS as respostas, incluindo redirects 302 da SEFAZ-SP
      collectCookies(options.cookieJar, response.headers);

      if (isHttpRedirectStatus(response.status)) {
        const location = response.headers.get('location')?.trim();
        if (location && redirectHops < MAX_SEFAZ_REDIRECT_HOPS) {
          let resolvedTarget: URL;
          try {
            resolvedTarget = new URL(location, currentUrlObj.toString());
          } catch {
            throw new Error(`Redirect SEFAZ com Location inválido: ${location}`);
          }
          const validatedTarget = validateSefazUrl(resolvedTarget.toString());
          if (!validatedTarget) {
            throw new Error(
              `Redirect fora da allowlist oficial SEFAZ/SVRS bloqueado: ${resolvedTarget.toString()}`,
            );
          }
          currentReferer = currentUrlObj.toString();
          currentUrlObj = validatedTarget;
          if (response.status !== 307 && response.status !== 308) {
            currentMethod = 'GET';
            currentBody = undefined;
          }
          redirectHops += 1;
          continue;
        }
      }

      const finalUrl =
        response.url && validateSefazUrl(response.url) ? response.url : currentUrlObj.toString();
      const rawText = await response.text();
      const boundedText =
        rawText.length > MAX_SEFAZ_HTML_BYTES ? rawText.slice(0, MAX_SEFAZ_HTML_BYTES) : rawText;

      return {
        status: response.status,
        ok: response.ok,
        finalUrl,
        text: boundedText,
        redirectHops,
      };
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Consulta uma chave de acesso / URL NFC-e na SEFAZ-SP ou SVRS navegando até a visão
 * detalhada ("Visualizar em Abas" -> aba "Produtos / Serviços") preservando cookies
 * (`Set-Cookie`) em todos os hops e enviando `__VIEWSTATE`, `__VIEWSTATEGENERATOR` e
 * `__EVENTVALIDATION` nos POSTs WebForms, extraindo cEAN/cEANTrib, NCM, cProd, xProd,
 * qCom, uCom, vUnCom, vProd, vDesc (preço líquido), CEST e CFOP, e descartando
 * automaticamente sacolas plásticas/biodegradáveis/retornáveis de caixa.
 */
export async function fetchAndParseSefazFiscalDetails(
  params: {
    accessKey: string;
    qrUrl?: string | null;
  },
  deps?: {
    fetchFn?: SefazFetchLike;
    timeoutMs?: number;
  },
): Promise<ParsedSefazReceiptDetails> {
  const accessKey = extractValidAccessKey44(params.accessKey);
  if (!accessKey) {
    throw new Error('Chave de acesso fiscal inválida (esperados 44 dígitos numéricos).');
  }

  const fetchFn: SefazFetchLike = deps?.fetchFn ?? (globalThis.fetch as unknown as SefazFetchLike);
  const timeoutMs = deps?.timeoutMs ?? DEFAULT_SEFAZ_FETCH_TIMEOUT_MS;
  const cookieJar = new Map<string, string>();
  const stepsTrace: string[] = [];
  const viewStateFieldsSentSet = new Set<string>();

  const entryUrl = buildSefazEntryUrl(accessKey, params.qrUrl);
  const portal = detectSefazPortalFromAccessKey(accessKey, params.qrUrl);

  const enforceCircuit = !deps?.fetchFn;
  if (enforceCircuit) {
    const circuitGate = checkCircuitAllowsDirectCall('sefaz_sp_free');
    if (!circuitGate.allowed) {
      recordExternalApiCall({
        provider: 'sefaz_sp_free',
        operation: 'reprocess_sefaz_direct',
        ok: false,
        httpStatus: null,
        latencyMs: 0,
        circuitBreakerSkipped: true,
        errorCode: 'CIRCUIT_BREAKER_OPEN',
        errorMessage: 'Circuit breaker aberto para SEFAZ-SP após bloqueio/CAPTCHA recente.',
      });
      throw new Error('Circuit breaker aberto para SEFAZ-SP após bloqueio/CAPTCHA recente.');
    }
  }

  const sefazCallStartedAt = Date.now();
  // Passo 1: Carrega página inicial (DANFE resumido ou visão direta) capturando Set-Cookie
  const step1 = await safeSefazFetch(entryUrl, {
    method: 'GET',
    cookieJar,
    fetchFn,
    timeoutMs,
  });
  stepsTrace.push(
    `GET ${new URL(step1.finalUrl).pathname} -> HTTP ${step1.status} (cookies=${cookieJar.size}${
      step1.redirectHops > 0 ? `, redirects=${step1.redirectHops}` : ''
    })`,
  );

  const step1Waf = detectWafOrCaptchaResponse({
    status: step1.status,
    bodyText: step1.text,
    acceptKind: 'html',
  });
  if (step1Waf.blocked) {
    if (enforceCircuit) {
      recordProviderDirectBlock({
        provider: 'sefaz_sp_free',
        kind: step1Waf.kind,
        reason: step1Waf.reason,
      });
    }
    recordExternalApiCall({
      provider: 'sefaz_sp_free',
      operation: 'reprocess_sefaz_direct',
      ok: false,
      httpStatus: step1.status,
      latencyMs: Date.now() - sefazCallStartedAt,
      wafBlockKind: step1Waf.kind,
      errorCode: step1Waf.kind.toUpperCase(),
      errorMessage: step1Waf.reason ?? `Bloqueio/CAPTCHA SEFAZ (HTTP ${step1.status}).`,
    });
    throw new Error(step1Waf.reason ?? `SEFAZ bloqueou a consulta (${step1Waf.kind}).`);
  }

  if (!step1.ok) {
    recordExternalApiCall({
      provider: 'sefaz_sp_free',
      operation: 'reprocess_sefaz_direct',
      ok: false,
      httpStatus: step1.status,
      latencyMs: Date.now() - sefazCallStartedAt,
      errorCode: `HTTP_${step1.status}`,
      errorMessage: `SEFAZ retornou HTTP ${step1.status} na consulta inicial.`,
    });
    throw new Error(`SEFAZ retornou HTTP ${step1.status} na consulta inicial.`);
  }

  // Se o portal devolveu XML fiscal diretamente
  if (/^\s*<\?xml|<nfeProc\b|<NFe\b/i.test(step1.text)) {
    const xmlParsed = parseSefazXmlProducts(step1.text);
    const filtered = xmlParsed.items.filter((i) => !i.discardedAsCheckoutBag);
    return {
      accessKey,
      portal,
      sourceMode: 'xml',
      emitterCnpj: xmlParsed.emitterCnpj,
      emitterName: xmlParsed.emitterName,
      dataEmissao: xmlParsed.dataEmissao,
      dhEmi: xmlParsed.dhEmi,
      allItems: xmlParsed.items,
      items: filtered,
      discardedBagsCount: xmlParsed.items.length - filtered.length,
      navigatedToTabs: false,
      cookiesCapturedCount: cookieJar.size,
      viewStateFieldsSent: [],
      stepsTrace,
    };
  }

  // Verifica se já veio em visão detalhada com abas ("Produtos / Serviços")
  let currentHtml = step1.text;
  let currentUrl = step1.finalUrl;
  let navigatedToTabs = false;

  const initialParsed = parseSefazTabbedProductsHtml(currentHtml);
  let parsed = initialParsed;

  // Passo 2: Se ainda está no DANFE resumido, aciona "Visualizar em Abas" com cookies + ViewState
  if (parsed.sourceMode !== 'tabbed_html') {
    const abasAction = detectVisualizarEmAbasAction(currentHtml, currentUrl);
    if (abasAction) {
      const sentStateFields = listCapturedViewStateFields(abasAction.body);
      for (const f of sentStateFields) viewStateFieldsSentSet.add(f);
      const step2 = await safeSefazFetch(abasAction.url, {
        method: abasAction.method,
        body: abasAction.body,
        cookieJar,
        referer: currentUrl,
        fetchFn,
        timeoutMs,
      });
      stepsTrace.push(
        `${abasAction.label} -> HTTP ${step2.status} (cookies=${cookieJar.size}, state=[${sentStateFields.join(',')}])`,
      );
      if (step2.ok && step2.text.trim().length > 0) {
        const step2Waf = detectWafOrCaptchaResponse({
          status: step2.status,
          bodyText: step2.text,
          acceptKind: 'html',
        });
        if (step2Waf.blocked) {
          if (enforceCircuit) {
            recordProviderDirectBlock({
              provider: 'sefaz_sp_free',
              kind: step2Waf.kind,
              reason: step2Waf.reason,
            });
          }
          stepsTrace.push(`blocked_or_captcha:${step2Waf.kind}`);
        } else {
          currentHtml = step2.text;
          currentUrl = step2.finalUrl;
          navigatedToTabs = true;
          parsed = parseSefazTabbedProductsHtml(currentHtml);
        }
      }
    }
  }

  // Passo 3: Se a visão em abas não renderizou a aba "Produtos / Serviços" inline, aciona o tab
  if (parsed.sourceMode !== 'tabbed_html') {
    const prodTabAction = detectProdutosServicosTabAction(currentHtml, currentUrl);
    if (prodTabAction) {
      const sentStateFields = listCapturedViewStateFields(prodTabAction.body);
      for (const f of sentStateFields) viewStateFieldsSentSet.add(f);
      const step3 = await safeSefazFetch(prodTabAction.url, {
        method: prodTabAction.method,
        body: prodTabAction.body,
        cookieJar,
        referer: currentUrl,
        fetchFn,
        timeoutMs,
      });
      stepsTrace.push(
        `${prodTabAction.label} -> HTTP ${step3.status} (cookies=${cookieJar.size}, state=[${sentStateFields.join(',')}])`,
      );
      if (step3.ok && step3.text.trim().length > 0) {
        const step3Waf = detectWafOrCaptchaResponse({
          status: step3.status,
          bodyText: step3.text,
          acceptKind: 'html',
        });
        if (step3Waf.blocked) {
          if (enforceCircuit) {
            recordProviderDirectBlock({
              provider: 'sefaz_sp_free',
              kind: step3Waf.kind,
              reason: step3Waf.reason,
            });
          }
          stepsTrace.push(`blocked_or_captcha:${step3Waf.kind}`);
        } else {
          currentHtml = step3.text;
          currentUrl = step3.finalUrl;
          navigatedToTabs = true;
          parsed = parseSefazTabbedProductsHtml(currentHtml);
        }
      }
    }
  }

  const filteredItems = parsed.items.filter((item) => !item.discardedAsCheckoutBag);
  if (enforceCircuit && filteredItems.length > 0) {
    recordProviderDirectSuccess('sefaz_sp_free');
  }
  recordExternalApiCall({
    provider: 'sefaz_sp_free',
    operation: 'reprocess_sefaz_direct',
    ok: filteredItems.length > 0,
    httpStatus: step1.status,
    latencyMs: Date.now() - sefazCallStartedAt,
    errorCode: filteredItems.length > 0 ? null : 'SEFAZ_EMPTY_ITEMS',
    errorMessage: filteredItems.length > 0 ? null : 'Nenhum item extraído na consulta SEFAZ.',
  });
  return {
    accessKey,
    portal,
    sourceMode: parsed.sourceMode,
    emitterCnpj: parsed.emitterCnpj ?? initialParsed.emitterCnpj,
    emitterName: parsed.emitterName ?? initialParsed.emitterName,
    dataEmissao: parsed.dataEmissao ?? initialParsed.dataEmissao,
    dhEmi: parsed.dhEmi ?? initialParsed.dhEmi,
    allItems: parsed.items,
    items: filteredItems,
    discardedBagsCount: parsed.items.length - filteredItems.length,
    navigatedToTabs,
    cookiesCapturedCount: cookieJar.size,
    viewStateFieldsSent: Array.from(viewStateFieldsSentSet),
    stepsTrace,
  };
}

// =============================================================================
// REPROCESSAMENTO RETROATIVO DE NOTAS JÁ IMPORTADAS
// =============================================================================

function readStr(obj: Record<string, unknown>, keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function normalizeGtinCompare(gtin: string): string {
  const stripped = gtin.replace(/^0+/, '');
  return stripped.length > 0 ? stripped : gtin;
}

function buildSefazCatalogDocId(gtin: string | null, compactKey: string): string {
  if (gtin) {
    return sanitizeFirestoreDocId(gtin);
  }
  const suffix = compactKey.slice(0, 64) || 'ITEM';
  return sanitizeFirestoreDocId(`SKU_${suffix}`);
}

/**
 * Reconsulta retroativamente as chaves de acesso salvas em `recompra_admin_compras`,
 * `processed_imports` e subcoleções de compras dos usuários (`users/{uid}/compras`,
 * `purchases` e `notas`), extraindo os detalhes completos da aba "Produtos / Serviços"
 * na SEFAZ, fazendo upsert em `global_products_catalog` (`gtin_source: "sefaz"`, `ncm`,
 * `cProd` e descontos reais `vProd - vDesc`, preservando `manual_override: true`) e
 * sincronizando os itens correspondentes na compra do usuário e em `itens_expandidos`.
 */
export async function reprocessSefazFiscalDetails(
  options?: ReprocessSefazDetailsOptions,
  deps?: ReprocessSefazDetailsDeps,
): Promise<ReprocessSefazDetailsResult> {
  const startedMs = Date.now();
  const dryRun = options?.dryRun === true;
  const limit = Math.max(
    1,
    Math.min(MAX_SEFAZ_REPROCESS_LIMIT, Math.floor(options?.limit ?? DEFAULT_SEFAZ_REPROCESS_LIMIT)),
  );
  const concurrency = Math.max(1, Math.min(4, Math.floor(options?.concurrency ?? 2)));
  const store = deps?.store ?? new FirestoreSefazReprocessStore();
  const nowIso = (deps?.nowFn ?? (() => new Date()))().toISOString();

  const [savedReceipts, catalogDocs, taxonomyNodes] = await Promise.all([
    store.listSavedReceiptAccessKeys(),
    store.listCatalogDocs(),
    typeof store.listOfficialTaxonomyNodes === 'function'
      ? store.listOfficialTaxonomyNodes().catch(() => [])
      : Promise.resolve([]),
  ]);

  const classificationContext = createOfficialTaxonomyClassificationContext(taxonomyNodes, {
    useAiClassification: true,
    aiClassifier: deps?.aiClassifier,
    envSource: deps?.envSource,
  });

  // Se o caller filtrou por chaves explícitas, restringe à lista informada (ou cria entradas diretas)
  const explicitKeySet = new Set<string>(
    (options?.accessKeys ?? [])
      .map((k) => extractValidAccessKey44(k))
      .filter((k): k is string => Boolean(k)),
  );

  let targetReceipts: SavedReceiptAccessKeyRecord[];
  if (explicitKeySet.size > 0) {
    const byKey = new Map(savedReceipts.map((r) => [r.accessKey, r]));
    targetReceipts = Array.from(explicitKeySet).map(
      (key) =>
        byKey.get(key) ?? {
          accessKey: key,
          qrUrl: null,
          cnpj: null,
          estabelecimento: null,
          sources: ['explicit_request'],
          userPurchaseRefs: [],
        },
    );
  } else {
    targetReceipts = savedReceipts;
  }

  const receiptsFound = targetReceipts.length;
  const receiptsWithValidUrl = targetReceipts.filter((r) => Boolean(normalizeSavedSefazQrUrl(r.qrUrl))).length;
  const discoveredUserSubcollectionsSet = new Set<string>();
  for (const r of targetReceipts) {
    for (const ref of r.userPurchaseRefs ?? []) {
      if (ref.collectionName) discoveredUserSubcollectionsSet.add(ref.collectionName);
    }
    for (const src of r.sources ?? []) {
      if (src.startsWith('users_')) {
        discoveredUserSubcollectionsSet.add(src.slice('users_'.length));
      } else if (src.startsWith('users/')) {
        discoveredUserSubcollectionsSet.add(src.slice('users/'.length));
      }
    }
  }
  const discoveredUserSubcollections = Array.from(discoveredUserSubcollectionsSet).sort();
  const batchReceipts = targetReceipts.slice(0, limit);

  // Indexa `global_products_catalog` para matching por GTIN, compact_description_key e store_alias/cProd
  const catalogById = new Map<string, Record<string, unknown> & { id: string }>();
  const catalogIdByGtin = new Map<string, string>();
  const catalogIdByCompact = new Map<string, string>();
  const catalogIdByStoreAlias = new Map<string, string>();
  const catalogIdByCProd = new Map<string, string>();

  const registerCatalogIndex = (doc: Record<string, unknown> & { id: string }) => {
    catalogById.set(doc.id, doc);
    const existingGtin = extractStrictDeduplicationGtin(doc);
    if (existingGtin) {
      catalogIdByGtin.set(existingGtin, doc.id);
      catalogIdByGtin.set(normalizeGtinCompare(existingGtin), doc.id);
    }
    const compact = resolveCatalogCompactDescriptionKey(doc);
    if (compact) {
      catalogIdByCompact.set(compact, doc.id);
    }
    const altCompact = normalizeCompactDescription(
      readStr(doc, ['descricao_original', 'descricaoOriginal', 'descricao']),
    );
    if (altCompact && !catalogIdByCompact.has(altCompact)) {
      catalogIdByCompact.set(altCompact, doc.id);
    }
    const storeAliases = Array.isArray(doc.store_aliases) ? doc.store_aliases : [];
    for (const alias of storeAliases) {
      if (typeof alias === 'string' && alias.trim().length > 0) {
        catalogIdByStoreAlias.set(alias.trim().toLowerCase(), doc.id);
      }
    }
    const existingCProd = readStr(doc, ['cProd', 'codigo_interno_loja', 'codigo_loja']);
    if (existingCProd && !catalogIdByCProd.has(existingCProd)) {
      catalogIdByCProd.set(existingCProd, doc.id);
    }
  };

  for (const doc of catalogDocs) {
    registerCatalogIndex(doc);
  }

  let receiptsSucceeded = 0;
  let receiptsFailed = 0;
  let receiptsNavigatedToTabs = 0;
  let itemsExtracted = 0;
  let detailedItemsRead = 0;
  let checkoutBagsDiscarded = 0;
  let catalogDocsUpdated = 0;
  let catalogDocsCreated = 0;
  let userPurchasesUpdated = 0;
  let userPurchaseItemsUpdated = 0;
  let userExpandedItemsUpdated = 0;
  let gtinsFilledFromSefaz = 0;
  let ncmsFilled = 0;
  let cprodsFilled = 0;
  let discountsRecorded = 0;
  let skippedManualOverride = 0;
  let unmatchedItems = 0;
  const sampleErrors: string[] = [];
  const receiptLogLines: string[] = [];
  const details: ReprocessSefazReceiptOutcome[] = [];

  for (let start = 0; start < batchReceipts.length; start += concurrency) {
    const wave = batchReceipts.slice(start, start + concurrency);
    const settled = await Promise.allSettled(
      wave.map(async (receipt) => {
        const parsed = await fetchAndParseSefazFiscalDetails(
          { accessKey: receipt.accessKey, qrUrl: receipt.qrUrl },
          { fetchFn: deps?.fetchFn, timeoutMs: deps?.timeoutMs },
        );
        return { receipt, parsed };
      }),
    );

    for (let i = 0; i < settled.length; i += 1) {
      const outcome = settled[i]!;
      const receipt = wave[i]!;
      const hasDirectUrl = Boolean(normalizeSavedSefazQrUrl(receipt.qrUrl));

      if (outcome.status !== 'fulfilled') {
        receiptsFailed += 1;
        const reason =
          outcome.reason instanceof Error && outcome.reason.message.trim().length > 0
            ? outcome.reason.message.trim()
            : 'Falha ao consultar portal SEFAZ.';
        if (sampleErrors.length < 10) {
          sampleErrors.push(`${receipt.accessKey.slice(-12)}: ${reason}`);
        }
        receiptLogLines.push(
          `Nota …${receipt.accessKey.slice(-12)} (${hasDirectUrl ? 'URL QR direta' : 'chave 44 dígitos'}): erro — ${reason}`,
        );
        details.push({
          access_key: receipt.accessKey,
          portal: detectSefazPortalFromAccessKey(receipt.accessKey, receipt.qrUrl),
          status: 'error',
          has_direct_url: hasDirectUrl,
          source_mode: null,
          navigated_to_tabs: false,
          cookies_captured: 0,
          viewstate_fields_sent: [],
          steps_trace: [],
          items_extracted: 0,
          checkout_bags_discarded: 0,
          catalog_docs_updated: 0,
          catalog_docs_created: 0,
          user_purchases_updated: 0,
          user_purchase_items_updated: 0,
          user_expanded_items_updated: 0,
          gtins_filled: 0,
          ncms_filled: 0,
          cprods_filled: 0,
          discounts_recorded: 0,
          skipped_manual_override: 0,
          error: reason,
        });
        continue;
      }

      receiptsSucceeded += 1;
      const { parsed } = outcome.value;
      if (parsed.navigatedToTabs || parsed.sourceMode === 'tabbed_html' || parsed.sourceMode === 'xml') {
        receiptsNavigatedToTabs += 1;
      }
      if (parsed.sourceMode === 'tabbed_html' || parsed.sourceMode === 'xml') {
        detailedItemsRead += parsed.items.length;
      }
      const receiptCnpj = (parsed.emitterCnpj ?? receipt.cnpj ?? '').replace(/\D/g, '') || null;
      const receiptMarket = parsed.emitterName ?? receipt.estabelecimento ?? null;

      let receiptUpdated = 0;
      let receiptCreated = 0;
      let receiptGtins = 0;
      let receiptNcms = 0;
      let receiptCProds = 0;
      let receiptDiscounts = 0;
      let receiptManualSkipped = 0;

      itemsExtracted += parsed.items.length;
      checkoutBagsDiscarded += parsed.discardedBagsCount;

      const catalogByItemIndex = new Map<
        number,
        {
          catalogDocId: string;
          categoria_macro?: string;
          subcategoria?: string;
          produto_generico?: string;
          product_type_key?: string;
          product_type_label?: string;
          onde_guardamos_efetivo?: string;
        }
      >();

      for (const item of parsed.items) {
        const itemCompact = normalizeCompactDescription(item.xProd);
        const itemStoreAlias =
          receiptCnpj && item.cProd ? buildStoreAlias(receiptCnpj, item.cProd) : null;

        const matchedDocId =
          (item.gtin
            ? catalogIdByGtin.get(item.gtin) ?? catalogIdByGtin.get(normalizeGtinCompare(item.gtin))
            : undefined) ??
          (itemCompact ? catalogIdByCompact.get(itemCompact) : undefined) ??
          (itemStoreAlias ? catalogIdByStoreAlias.get(itemStoreAlias.toLowerCase()) : undefined) ??
          (item.cProd ? catalogIdByCProd.get(item.cProd) : undefined) ??
          null;

        if (!matchedDocId) {
          // Upsert de item inédito no `global_products_catalog` já classificado via IA/taxonomia oficial
          if (!itemCompact || typeof store.upsertCatalogDoc !== 'function') {
            unmatchedItems += 1;
            continue;
          }

          const newDocId = buildSefazCatalogDocId(item.gtin, itemCompact);
          const classified = await classifyItemToOfficialTaxonomy(
            {
              gtin: item.gtin,
              compactKey: itemCompact,
              descricaoOriginal: item.xProd,
              ncm: item.ncm,
              unidadeHint: item.uCom,
            },
            classificationContext,
          );
          const normalizedSize = extractNormalizedPackageSize([item.xProd]);
          const derivedDim = deriveDimensionalFieldsFromTaxonomy(classified.dimensionalProfile);
          const isWeighableHint =
            (item.uCom ?? '').trim().toUpperCase() === 'KG' ||
            /\b(KG|GRANEL)\b/i.test(stripDiacritics(item.xProd));
          const priceBasis =
            derivedDim?.price_basis ?? (isWeighableHint ? 'PER_WEIGHT' : 'PER_PACK');
          const unidadeEfetiva =
            derivedDim?.unidade_efetiva ?? (isWeighableHint ? 'kg' : 'un');

          const newDocPayload: Record<string, unknown> = {
            id: newDocId,
            descricao: item.xProd,
            descricao_original: item.xProd,
            descricao_normalizada: item.xProd,
            compact_description_key: itemCompact,
            gtin: item.gtin ?? null,
            ean: item.gtin ?? null,
            gtin_source: item.gtin ? 'sefaz' : 'none',
            ncm: item.ncm ?? null,
            ...(item.cest ? { cest: item.cest } : {}),
            ...(item.cfop ? { cfop: item.cfop } : {}),
            ...(item.cProd ? { cProd: item.cProd, codigo_interno_loja: item.cProd } : {}),
            ...(itemStoreAlias ? { store_aliases: [itemStoreAlias] } : {}),
            ...(item.vProd !== null && item.vNet !== null
              ? {
                  ultimo_v_prod: item.vProd,
                  ultimo_v_desc: item.vDesc,
                  ultimo_preco_liquido: item.vNet,
                  ...(item.vUnNet !== null ? { ultimo_preco_unitario_liquido: item.vUnNet } : {}),
                  tem_desconto_sefaz: item.vDesc > 0,
                }
              : {}),
            tamanho: normalizedSize ?? null,
            onde_guardamos_efetivo: classified.onde_guardamos_efetivo,
            comodo: classified.onde_guardamos_efetivo,
            categoria_macro: classified.categoria_macro,
            subcategoria: classified.subcategoria,
            produto_generico: classified.produto_generico,
            product_type_key: classified.product_type_key,
            product_type_label: classified.product_type_label,
            price_basis: priceBasis,
            unidade_efetiva: unidadeEfetiva,
            enrichment_source: 'none',
            manual_override: false,
            manual_commercial_override: false,
            needs_curation: !classified.isOfficialNodeMatch || !classified.product_type_key,
            taxonomy_source:
              classified.classificationMode === 'gemini'
                ? 'gemini_sefaz_reprocess'
                : 'deterministic_sefaz_fallback',
            classification_layer:
              classified.classificationMode === 'gemini'
                ? CURATION_GEMINI_MODEL
                : 'motor2a_fallback',
            last_seen_market: receiptMarket,
            sefaz_details_reprocessed_at: nowIso,
            sefaz_access_key: receipt.accessKey,
            created_at: nowIso,
            updated_at: nowIso,
          };

          let upsertOutcome: 'created' | 'updated' | 'skipped_manual_override' = 'created';
          if (!dryRun) {
            upsertOutcome = await store.upsertCatalogDoc(newDocId, newDocPayload);
          }

          if (upsertOutcome === 'skipped_manual_override') {
            skippedManualOverride += 1;
            receiptManualSkipped += 1;
          } else {
            registerCatalogIndex({ ...newDocPayload, id: newDocId });
            if (upsertOutcome === 'created') {
              catalogDocsCreated += 1;
              receiptCreated += 1;
            } else {
              catalogDocsUpdated += 1;
              receiptUpdated += 1;
            }
            if (item.gtin) {
              gtinsFilledFromSefaz += 1;
              receiptGtins += 1;
            }
            if (item.ncm) {
              ncmsFilled += 1;
              receiptNcms += 1;
            }
            if (item.cProd || itemStoreAlias) {
              cprodsFilled += 1;
              receiptCProds += 1;
            }
            if (item.vDesc > 0) {
              discountsRecorded += 1;
              receiptDiscounts += 1;
            }
          }

          catalogByItemIndex.set(item.itemIndex, {
            catalogDocId: newDocId,
            categoria_macro: classified.categoria_macro,
            subcategoria: classified.subcategoria,
            produto_generico: classified.produto_generico,
            product_type_key: classified.product_type_key,
            product_type_label: classified.product_type_label,
            onde_guardamos_efetivo: classified.onde_guardamos_efetivo,
          });
          continue;
        }

        const existingDoc = catalogById.get(matchedDocId);
        if (!existingDoc) {
          unmatchedItems += 1;
          continue;
        }

        catalogByItemIndex.set(item.itemIndex, {
          catalogDocId: matchedDocId,
          categoria_macro: readStr(existingDoc, ['categoria_macro']) || undefined,
          subcategoria: readStr(existingDoc, ['subcategoria']) || undefined,
          produto_generico: readStr(existingDoc, ['produto_generico']) || undefined,
          product_type_key: readStr(existingDoc, ['product_type_key']) || undefined,
          product_type_label: readStr(existingDoc, ['product_type_label']) || undefined,
          onde_guardamos_efetivo: readStr(existingDoc, ['onde_guardamos_efetivo']) || undefined,
        });

        // Proteção soberana: NUNCA sobrescreve registros com manual_override: true
        if (existingDoc.manual_override === true) {
          skippedManualOverride += 1;
          receiptManualSkipped += 1;
          continue;
        }

        const patch: Record<string, unknown> = {};
        let touchedGtin = false;
        let touchedNcm = false;
        let touchedCProd = false;
        let touchedDiscount = false;

        // 1. GTIN oficial SEFAZ (prioridade máxima quando válido e não-balança)
        const existingGtin = extractStrictDeduplicationGtin(existingDoc);
        const existingGtinSource = readStr(existingDoc, ['gtin_source']).toLowerCase();
        if (item.gtin && (!existingGtin || existingGtinSource !== 'sefaz')) {
          patch.gtin = item.gtin;
          patch.ean = item.gtin;
          patch.gtin_source = 'sefaz';
          touchedGtin = true;
        }

        // 2. NCM 8 dígitos
        const existingNcm = normalizeNcm8(readStr(existingDoc, ['ncm', 'NCM']));
        if (item.ncm && !existingNcm) {
          patch.ncm = item.ncm;
          touchedNcm = true;
        }

        // 3. CEST e CFOP quando presentes
        if (item.cest && !readStr(existingDoc, ['cest', 'CEST'])) {
          patch.cest = item.cest;
        }
        if (item.cfop && !readStr(existingDoc, ['cfop', 'CFOP'])) {
          patch.cfop = item.cfop;
        }

        // 4. cProd e store_aliases
        const existingCProd = readStr(existingDoc, ['cProd', 'codigo_interno_loja']);
        if (item.cProd && !existingCProd) {
          patch.cProd = item.cProd;
          patch.codigo_interno_loja = item.cProd;
          touchedCProd = true;
        }
        if (itemStoreAlias) {
          const currentAliases = Array.isArray(existingDoc.store_aliases)
            ? existingDoc.store_aliases.filter((a): a is string => typeof a === 'string')
            : [];
          if (!currentAliases.includes(itemStoreAlias)) {
            patch.store_aliases = [...currentAliases, itemStoreAlias];
            if (!touchedCProd) touchedCProd = true;
          }
        }

        // 5. Descontos reais e preço líquido efetivo pago (`vProd - vDesc`)
        if (item.vProd !== null && item.vNet !== null) {
          if (item.vDesc > 0 || existingDoc.ultimo_preco_liquido === undefined) {
            patch.ultimo_v_prod = item.vProd;
            patch.ultimo_v_desc = item.vDesc;
            patch.ultimo_preco_liquido = item.vNet;
            if (item.vUnNet !== null) {
              patch.ultimo_preco_unitario_liquido = item.vUnNet;
            }
            patch.tem_desconto_sefaz = item.vDesc > 0;
            if (item.vDesc > 0) {
              touchedDiscount = true;
            }
          }
        }

        if (Object.keys(patch).length > 0) {
          patch.sefaz_details_reprocessed_at = nowIso;
          patch.sefaz_access_key = receipt.accessKey;
          patch.updated_at = nowIso;

          if (!dryRun) {
            await store.patchCatalogDoc(matchedDocId, patch);
          }

          // Atualiza cópia em memória para refletir edições em notas subsequentes do mesmo lote
          Object.assign(existingDoc, patch);
          if (item.gtin && touchedGtin) {
            catalogIdByGtin.set(item.gtin, matchedDocId);
            catalogIdByGtin.set(normalizeGtinCompare(item.gtin), matchedDocId);
          }

          catalogDocsUpdated += 1;
          receiptUpdated += 1;
          if (touchedGtin) {
            gtinsFilledFromSefaz += 1;
            receiptGtins += 1;
          }
          if (touchedNcm) {
            ncmsFilled += 1;
            receiptNcms += 1;
          }
          if (touchedCProd) {
            cprodsFilled += 1;
            receiptCProds += 1;
          }
          if (touchedDiscount) {
            discountsRecorded += 1;
            receiptDiscounts += 1;
          }
        }
      }

      // 6. Sincroniza os itens correspondentes na compra do usuário (`users/{uid}/{compras|purchases|notas}`)
      // e em `users/{uid}/itens_expandidos`
      let syncOutcome: SyncUserReceiptItemsResult = {
        purchasesUpdated: 0,
        purchaseItemsUpdated: 0,
        expandedItemsUpdated: 0,
      };
      if (
        !dryRun &&
        parsed.items.length > 0 &&
        typeof store.syncUserReceiptItems === 'function' &&
        (receipt.userPurchaseRefs?.length ?? 0) > 0
      ) {
        syncOutcome = await store.syncUserReceiptItems({
          receipt,
          emitterCnpj: receiptCnpj,
          parsedItems: parsed.items,
          catalogByItemIndex,
          nowIso,
        });
        userPurchasesUpdated += syncOutcome.purchasesUpdated;
        userPurchaseItemsUpdated += syncOutcome.purchaseItemsUpdated;
        userExpandedItemsUpdated += syncOutcome.expandedItemsUpdated;
      }

      const modeLabel =
        parsed.sourceMode === 'tabbed_html'
          ? 'Visualizar em Abas (Produtos / Serviços)'
          : parsed.sourceMode === 'xml'
            ? 'XML Fiscal'
            : 'DANFE resumido (fallback)';
      receiptLogLines.push(
        `Nota …${receipt.accessKey.slice(-12)} (${hasDirectUrl ? 'URL QR direta' : 'chave 44 dígitos'}): ${modeLabel} · ${parsed.items.length} item(ns) lido(s) · ${receiptGtins} GTIN(s) · ${receiptNcms} NCM(s) · ${receiptDiscounts} desconto(s)`,
      );

      details.push({
        access_key: receipt.accessKey,
        portal: parsed.portal,
        status: 'ok',
        has_direct_url: hasDirectUrl,
        source_mode: parsed.sourceMode,
        navigated_to_tabs: parsed.navigatedToTabs,
        cookies_captured: parsed.cookiesCapturedCount ?? 0,
        viewstate_fields_sent: parsed.viewStateFieldsSent ?? [],
        steps_trace: parsed.stepsTrace,
        items_extracted: parsed.items.length,
        checkout_bags_discarded: parsed.discardedBagsCount,
        catalog_docs_updated: receiptUpdated,
        catalog_docs_created: receiptCreated,
        user_purchases_updated: syncOutcome.purchasesUpdated,
        user_purchase_items_updated: syncOutcome.purchaseItemsUpdated,
        user_expanded_items_updated: syncOutcome.expandedItemsUpdated,
        gtins_filled: receiptGtins,
        ncms_filled: receiptNcms,
        cprods_filled: receiptCProds,
        discounts_recorded: receiptDiscounts,
        skipped_manual_override: receiptManualSkipped,
        error: null,
      });
    }
  }

  const executionLog: string[] = [
    `Notas localizadas com chave/URL válida: ${receiptsFound} (${receiptsWithValidUrl} com URL direta do QR Code SEFAZ, ${Math.max(0, receiptsFound - receiptsWithValidUrl)} via chave de 44 dígitos).`,
    discoveredUserSubcollections.length > 0
      ? `Subcoleções de usuários inspecionadas: ${discoveredUserSubcollections.join(', ')}.`
      : 'Subcoleções de usuários inspecionadas: nenhuma subcoleção de cupom encontrada além das coleções globais.',
    `Notas consultadas no lote: ${receiptsSucceeded}/${batchReceipts.length} OK (${receiptsNavigatedToTabs} abertas em "Visualizar em Abas" / XML) · Itens detalhados lidos: ${detailedItemsRead} (total extraído: ${itemsExtracted}).`,
    ...receiptLogLines.slice(0, 15),
  ];

  return {
    ok: true,
    dry_run: dryRun,
    receipts_found: receiptsFound,
    receipts_with_valid_url: receiptsWithValidUrl,
    receipts_processed: batchReceipts.length,
    receipts_succeeded: receiptsSucceeded,
    receipts_failed: receiptsFailed,
    receipts_navigated_to_tabs: receiptsNavigatedToTabs,
    items_extracted: itemsExtracted,
    detailed_items_read: detailedItemsRead,
    checkout_bags_discarded: checkoutBagsDiscarded,
    catalog_docs_updated: catalogDocsUpdated,
    catalog_docs_created: catalogDocsCreated,
    user_purchases_updated: userPurchasesUpdated,
    user_purchase_items_updated: userPurchaseItemsUpdated,
    user_expanded_items_updated: userExpandedItemsUpdated,
    gtins_filled_from_sefaz: gtinsFilledFromSefaz,
    ncms_filled: ncmsFilled,
    cprods_filled: cprodsFilled,
    discounts_recorded: discountsRecorded,
    skipped_manual_override: skippedManualOverride,
    unmatched_items: unmatchedItems,
    discovered_user_subcollections: discoveredUserSubcollections,
    execution_log: executionLog,
    sample_errors: sampleErrors,
    details,
    duration_ms: Math.max(0, Date.now() - startedMs),
  };
}

// =============================================================================
// HELPERS DE MATCHING E SINCRONIZAÇÃO DE ITENS DE COMPRA / ITENS EXPANDIDOS
// =============================================================================

const RECEIPT_URL_FIELDS = [
  'urlNfe',
  'url_nfe',
  'urlNFCe',
  'url_nfce',
  'nfce_url',
  'nfe_url',
  'qr_url',
  'urlQrCode',
  'qrCodeUrl',
  'qrCode',
  'qr_code',
  'sefazUrl',
  'sefaz_url',
  'urlConsulta',
  'url_consulta',
  'linkNfe',
  'rawUrl',
  'raw_url',
  'link',
  'url',
] as const;

const RECEIPT_KEY_FIELDS = [
  'chave_acesso',
  'chaveAcesso',
  'accessKey',
  'access_key',
  'chaveNFCe',
  'chave_nfce',
  'chaveNfe',
  'chave_nfe',
  'nfeKey',
  'nfe_key',
  'nfceKey',
  'nfce_key',
  'chave_nota',
  'chaveNota',
  'chave',
  'key',
  'compraId',
  'compra_id',
  'notaId',
  'idNota',
] as const;

function extractReceiptKeyAndUrl(
  docId: string,
  data: Record<string, unknown>,
): { accessKey: string | null; qrUrl: string | null } {
  const candidates: Record<string, unknown>[] = [data];
  for (const nestedKey of ['nfce', 'nfe', 'nota', 'receipt', 'metadata', 'fiscal']) {
    const nested = data[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      candidates.push(nested as Record<string, unknown>);
    }
  }

  let rawQrUrl: string | null = null;
  for (const obj of candidates) {
    const foundUrl = readStr(obj, RECEIPT_URL_FIELDS);
    if (foundUrl) {
      const normalized = normalizeSavedSefazQrUrl(foundUrl);
      if (normalized) {
        rawQrUrl = normalized;
        break;
      }
      if (!rawQrUrl) rawQrUrl = foundUrl;
    }
  }

  let key: string | null = null;
  for (const obj of candidates) {
    for (const field of RECEIPT_KEY_FIELDS) {
      key = extractValidAccessKey44(obj[field]);
      if (key) break;
    }
    if (key) break;
  }
  if (!key && rawQrUrl) {
    key = extractValidAccessKey44(rawQrUrl);
  }
  if (!key) {
    key = extractValidAccessKey44(docId);
  }
  // Varredura final: qualquer campo string no documento que carregue URL SEFAZ ou chave de 44 dígitos
  if (!key || !normalizeSavedSefazQrUrl(rawQrUrl)) {
    for (const val of Object.values(data)) {
      if (typeof val !== 'string') continue;
      if (!normalizeSavedSefazQrUrl(rawQrUrl)) {
        const candidateUrl = normalizeSavedSefazQrUrl(val);
        if (candidateUrl) rawQrUrl = candidateUrl;
      }
      if (!key) {
        const candidateKey = extractValidAccessKey44(val);
        if (candidateKey) key = candidateKey;
      }
    }
  }
  return { accessKey: key, qrUrl: normalizeSavedSefazQrUrl(rawQrUrl) };
}

function matchSefazItemToRawRecord(
  raw: Record<string, unknown>,
  byCProd: Map<string, SefazFiscalItem>,
  byCompact: Map<string, SefazFiscalItem>,
  byGtin: Map<string, SefazFiscalItem>,
): SefazFiscalItem | null {
  const rawCProd = readStr(raw, ['cProd', 'codigoProduto', 'codigo_produto', 'codigo_loja', 'codigo']);
  if (rawCProd && byCProd.has(rawCProd)) {
    return byCProd.get(rawCProd)!;
  }
  const rawDesc = readStr(raw, [
    'descricao_original',
    'descricaoOriginal',
    'xProd',
    'descricao_raw',
    'descricao',
    'produto',
    'nome',
    'name',
  ]);
  const compact = normalizeCompactDescription(rawDesc);
  if (compact && byCompact.has(compact)) {
    return byCompact.get(compact)!;
  }
  const rawGtin = extractStrictDeduplicationGtin(raw);
  if (rawGtin) {
    const found = byGtin.get(rawGtin) ?? byGtin.get(normalizeGtinCompare(rawGtin));
    if (found) return found;
  }
  return null;
}

function buildSefazItemIndexMaps(items: ReadonlyArray<SefazFiscalItem>): {
  byCProd: Map<string, SefazFiscalItem>;
  byCompact: Map<string, SefazFiscalItem>;
  byGtin: Map<string, SefazFiscalItem>;
} {
  const byCProd = new Map<string, SefazFiscalItem>();
  const byCompact = new Map<string, SefazFiscalItem>();
  const byGtin = new Map<string, SefazFiscalItem>();
  for (const item of items) {
    if (item.cProd && !byCProd.has(item.cProd)) {
      byCProd.set(item.cProd, item);
    }
    const compact = normalizeCompactDescription(item.xProd);
    if (compact && !byCompact.has(compact)) {
      byCompact.set(compact, item);
    }
    if (item.gtin) {
      byGtin.set(item.gtin, item);
      byGtin.set(normalizeGtinCompare(item.gtin), item);
    }
  }
  return { byCProd, byCompact, byGtin };
}

function applySefazItemPatchToPurchaseItem(
  existingItem: Record<string, unknown>,
  sefazItem: SefazFiscalItem,
  nowIso: string,
): { changed: boolean; updated: Record<string, unknown> } {
  const updated: Record<string, unknown> = { ...existingItem };
  let changed = false;

  if (sefazItem.gtin) {
    const existingGtin = extractStrictDeduplicationGtin(existingItem);
    const existingSource = readStr(existingItem, ['gtin_source']).toLowerCase();
    if (existingGtin !== sefazItem.gtin || existingSource !== 'sefaz') {
      updated.gtin = sefazItem.gtin;
      updated.ean = sefazItem.gtin;
      updated.gtin_source = 'sefaz';
      changed = true;
    }
  }

  if (sefazItem.ncm && normalizeNcm8(readStr(existingItem, ['ncm', 'NCM'])) !== sefazItem.ncm) {
    updated.ncm = sefazItem.ncm;
    changed = true;
  }
  if (sefazItem.cest && readStr(existingItem, ['cest', 'CEST']) !== sefazItem.cest) {
    updated.cest = sefazItem.cest;
    changed = true;
  }
  if (sefazItem.cfop && readStr(existingItem, ['cfop', 'CFOP']) !== sefazItem.cfop) {
    updated.cfop = sefazItem.cfop;
    changed = true;
  }
  if (sefazItem.cProd && readStr(existingItem, ['cProd', 'codigoProduto']) !== sefazItem.cProd) {
    updated.cProd = sefazItem.cProd;
    updated.codigoProduto = sefazItem.cProd;
    changed = true;
  }
  if (sefazItem.vProd !== null && sefazItem.vNet !== null) {
    if (
      existingItem.vProd !== sefazItem.vProd ||
      existingItem.vDesc !== sefazItem.vDesc ||
      existingItem.preco_liquido !== sefazItem.vNet
    ) {
      updated.vProd = sefazItem.vProd;
      updated.vDesc = sefazItem.vDesc;
      updated.valorDesconto = sefazItem.vDesc;
      updated.valorLiquido = sefazItem.vNet;
      updated.preco_liquido = sefazItem.vNet;
      if (sefazItem.vUnNet !== null) {
        updated.preco_unitario_liquido = sefazItem.vUnNet;
      }
      updated.tem_desconto_sefaz = sefazItem.vDesc > 0;
      changed = true;
    }
  }

  if (changed) {
    updated.sefaz_details_reprocessed_at = nowIso;
  }

  return { changed, updated };
}

function buildExpandedItemSefazPatch(
  existingDoc: Record<string, unknown>,
  sefazItem: SefazFiscalItem,
  catalogInfo:
    | {
        catalogDocId: string;
        categoria_macro?: string;
        subcategoria?: string;
        produto_generico?: string;
        product_type_key?: string;
        product_type_label?: string;
        onde_guardamos_efetivo?: string;
      }
    | undefined,
  nowIso: string,
): Record<string, unknown> {
  if (existingDoc.manual_override === true) return {};
  const patch: Record<string, unknown> = {};

  if (sefazItem.gtin) {
    const existingGtin = extractStrictDeduplicationGtin(existingDoc);
    const existingSource = readStr(existingDoc, ['gtin_source']).toLowerCase();
    if (existingGtin !== sefazItem.gtin || existingSource !== 'sefaz') {
      patch.gtin = sefazItem.gtin;
      patch.ean = sefazItem.gtin;
      patch.gtin_source = 'sefaz';
    }
  }
  if (sefazItem.ncm && normalizeNcm8(readStr(existingDoc, ['ncm', 'NCM'])) !== sefazItem.ncm) {
    patch.ncm = sefazItem.ncm;
  }
  if (sefazItem.cest && readStr(existingDoc, ['cest', 'CEST']) !== sefazItem.cest) {
    patch.cest = sefazItem.cest;
  }
  if (sefazItem.cfop && readStr(existingDoc, ['cfop', 'CFOP']) !== sefazItem.cfop) {
    patch.cfop = sefazItem.cfop;
  }
  if (sefazItem.cProd && readStr(existingDoc, ['cProd', 'codigo_loja']) !== sefazItem.cProd) {
    patch.cProd = sefazItem.cProd;
    patch.codigo_loja = sefazItem.cProd;
  }
  if (sefazItem.vProd !== null && sefazItem.vNet !== null) {
    if (
      existingDoc.v_prod !== sefazItem.vProd ||
      existingDoc.v_desc !== sefazItem.vDesc ||
      existingDoc.preco_liquido !== sefazItem.vNet
    ) {
      patch.v_prod = sefazItem.vProd;
      patch.v_desc = sefazItem.vDesc;
      patch.preco_liquido = sefazItem.vNet;
      if (sefazItem.vUnNet !== null) {
        patch.preco_unitario_liquido = sefazItem.vUnNet;
      }
      patch.tem_desconto_sefaz = sefazItem.vDesc > 0;
    }
  }

  // Preenche classificação oficial se o item expandido ainda estiver sem product_type_key válido
  if (catalogInfo?.product_type_key && !readStr(existingDoc, ['product_type_key'])) {
    patch.product_type_key = catalogInfo.product_type_key;
    if (catalogInfo.product_type_label) patch.product_type_label = catalogInfo.product_type_label;
    if (catalogInfo.categoria_macro) patch.categoria_macro = catalogInfo.categoria_macro;
    if (catalogInfo.subcategoria) patch.subcategoria = catalogInfo.subcategoria;
    if (catalogInfo.produto_generico) patch.produto_generico = catalogInfo.produto_generico;
    if (catalogInfo.onde_guardamos_efetivo) {
      patch.onde_guardamos_efetivo = catalogInfo.onde_guardamos_efetivo;
    }
  }

  if (Object.keys(patch).length > 0) {
    patch.sefaz_details_reprocessed_at = nowIso;
    patch.updated_at = nowIso;
  }
  return patch;
}

// =============================================================================
// STORES (FIRESTORE & IN-MEMORY)
// =============================================================================

export class FirestoreSefazReprocessStore implements SefazReprocessStore {
  async listSavedReceiptAccessKeys(): Promise<SavedReceiptAccessKeyRecord[]> {
    const db = getDb();
    const byKey = new Map<string, SavedReceiptAccessKeyRecord>();

    const upsert = (params: {
      accessKey: string | null;
      qrUrl?: string | null;
      cnpj?: string | null;
      estabelecimento?: string | null;
      source: string;
      userPurchaseRef?: UserPurchaseRef | null;
    }) => {
      if (!params.accessKey) return;
      const existing = byKey.get(params.accessKey);
      const validQr = params.qrUrl && validateSefazUrl(params.qrUrl) ? params.qrUrl.trim() : null;
      const cleanCnpj = params.cnpj ? params.cnpj.replace(/\D/g, '') : null;

      const addRef = (refs: UserPurchaseRef[], ref?: UserPurchaseRef | null) => {
        if (!ref) return;
        const already = refs.some(
          (r) =>
            r.uid === ref.uid &&
            r.collectionName === ref.collectionName &&
            r.compraDocId === ref.compraDocId,
        );
        if (!already) refs.push(ref);
      };

      if (existing) {
        if (!existing.qrUrl && validQr) existing.qrUrl = validQr;
        if (!existing.cnpj && cleanCnpj && cleanCnpj.length === 14) existing.cnpj = cleanCnpj;
        if (!existing.estabelecimento && params.estabelecimento) {
          existing.estabelecimento = params.estabelecimento;
        }
        if (!existing.sources.includes(params.source)) {
          existing.sources.push(params.source);
        }
        if (!existing.userPurchaseRefs) existing.userPurchaseRefs = [];
        addRef(existing.userPurchaseRefs, params.userPurchaseRef);
        return;
      }

      const refs: UserPurchaseRef[] = [];
      addRef(refs, params.userPurchaseRef);
      byKey.set(params.accessKey, {
        accessKey: params.accessKey,
        qrUrl: validQr,
        cnpj: cleanCnpj && cleanCnpj.length === 14 ? cleanCnpj : null,
        estabelecimento: params.estabelecimento ?? null,
        sources: [params.source],
        userPurchaseRefs: refs,
      });
    };

    // 1. Varredura em `recompra_admin_compras`, `processed_imports`, collectionGroup `compras`
    // dos usuários e lista direta de documentos em `users`
    const [
      adminComprasSnap,
      processedImportsSnap,
      userComprasGroupSnap,
      userDocRefs,
    ] = await Promise.all([
      db
        .collection('recompra_admin_compras')
        .get()
        .catch(() => null),
      db
        .collectionGroup('processed_imports')
        .get()
        .catch(() => null),
      db
        .collectionGroup('compras')
        .get()
        .catch(() => null),
      db
        .collection('users')
        .listDocuments()
        .catch(() => []),
    ]);

    const discoveredUids = new Set<string>(userDocRefs.map((ref) => ref.id));
    const seenDocPaths = new Set<string>();

    if (adminComprasSnap) {
      for (const doc of adminComprasSnap.docs) {
        const data = doc.data() as Record<string, unknown>;
        const { accessKey, qrUrl } = extractReceiptKeyAndUrl(doc.id, data);
        upsert({
          accessKey,
          qrUrl,
          cnpj: readStr(data, ['cnpj', 'cnpj_emissor']) || null,
          estabelecimento: readStr(data, ['estabelecimento', 'mercado']) || null,
          source: 'recompra_admin_compras',
        });
      }
    }

    if (processedImportsSnap) {
      for (const doc of processedImportsSnap.docs) {
        seenDocPaths.add(doc.ref.path);
        const uid = extractUserUidFromSubcollectionDocPath(doc.ref.path);
        if (uid) discoveredUids.add(uid);
        const data = doc.data() as Record<string, unknown>;
        const { accessKey, qrUrl } = extractReceiptKeyAndUrl(doc.id, data);
        const compraId = readStr(data, ['compraId', 'compra_id']);
        upsert({
          accessKey,
          qrUrl,
          source: 'processed_imports',
          userPurchaseRef:
            uid && compraId
              ? { uid, collectionName: 'compras', compraDocId: compraId }
              : null,
        });
      }
    }

    const collectUserPurchaseDoc = (
      doc: FirebaseFirestore.QueryDocumentSnapshot,
      collectionName: string,
      fallbackUid: string | null,
    ) => {
      if (seenDocPaths.has(doc.ref.path)) return;
      seenDocPaths.add(doc.ref.path);
      const uid = extractUserUidFromSubcollectionDocPath(doc.ref.path) ?? fallbackUid;
      if (uid) discoveredUids.add(uid);
      const data = doc.data() as Record<string, unknown>;
      const { accessKey, qrUrl } = extractReceiptKeyAndUrl(doc.id, data);
      upsert({
        accessKey,
        qrUrl,
        cnpj: readStr(data, ['cnpj', 'cnpj_emissor']) || null,
        estabelecimento: readStr(data, ['estabelecimento', 'mercado', 'supermercado']) || null,
        source: `users_${collectionName}`,
        userPurchaseRef: uid ? { uid, collectionName, compraDocId: doc.id } : null,
      });
    };

    if (userComprasGroupSnap) {
      for (const doc of userComprasGroupSnap.docs) {
        collectUserPurchaseDoc(doc, 'compras', null);
      }
    }

    // 2. Descoberta dinâmica de TODAS as subcoleções de cada usuário via `userRef.listCollections()`
    // Garante que qualquer subcoleção contendo documentos com `chave_acesso`/`accessKey`/`urlNfe`/`itens`
    // (independente do nome fixo) seja encontrada e vinculada ao `userPurchaseRef` real.
    const uidList = Array.from(discoveredUids);
    for (const uid of uidList) {
      const userRef = db.collection('users').doc(uid);
      const dynamicCols = await userRef.listCollections().catch(() => []);
      const subcolIds = new Set<string>([
        'compras',
        'processed_imports',
        ...dynamicCols.map((c) => c.id),
      ]);

      const snapshots = await Promise.all(
        Array.from(subcolIds).map(async (colName) => {
          if (IGNORED_NON_RECEIPT_USER_SUBCOLLECTIONS.has(colName.toLowerCase())) {
            return { colName, snap: null };
          }
          const snap = await userRef
            .collection(colName)
            .get()
            .catch(() => null);
          return { colName, snap };
        }),
      );

      for (const { colName, snap } of snapshots) {
        if (!snap || snap.empty) continue;

        if (colName === 'processed_imports') {
          for (const doc of snap.docs) {
            if (seenDocPaths.has(doc.ref.path)) continue;
            seenDocPaths.add(doc.ref.path);
            const data = doc.data() as Record<string, unknown>;
            const { accessKey, qrUrl } = extractReceiptKeyAndUrl(doc.id, data);
            const compraId = readStr(data, ['compraId', 'compra_id']);
            upsert({
              accessKey,
              qrUrl,
              source: 'processed_imports',
              userPurchaseRef: compraId
                ? { uid, collectionName: 'compras', compraDocId: compraId }
                : null,
            });
          }
          continue;
        }

        for (const doc of snap.docs) {
          collectUserPurchaseDoc(doc, colName, uid);
        }
      }
    }

    return Array.from(byKey.values());
  }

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
      const key = readStr(data, ['product_type_key']) || doc.id;
      const categoriaMacro = readStr(data, ['categoria_macro']);
      const subcategoria = readStr(data, ['subcategoria']);
      const produtoGenerico = readStr(data, ['produto_generico', 'product_type_label']);
      if (!key || !categoriaMacro || !subcategoria || !produtoGenerico) continue;
      const dim =
        data.dimensional_profile && typeof data.dimensional_profile === 'object'
          ? (data.dimensional_profile as { price_basis?: string; unit?: string })
          : null;
      nodes.push({
        product_type_key: key.toLowerCase(),
        product_type_label: readStr(data, ['product_type_label']) || produtoGenerico,
        categoria_macro: categoriaMacro,
        subcategoria,
        produto_generico: produtoGenerico,
        onde_guardamos_efetivo:
          readStr(data, ['onde_guardamos_efetivo', 'comodo', 'local_padrao']) ||
          'Despensa/Armário',
        dimensional_profile: dim,
      });
    }
    return nodes;
  }

  async patchCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    const db = getDb();
    const ref = db.collection(GLOBAL_CATALOG_COLLECTION).doc(docId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const existing = (snap.data() as Record<string, unknown> | undefined) ?? {};
      if (existing.manual_override === true) return;
      tx.set(ref, patch, { merge: true });
    });
  }

  async upsertCatalogDoc(
    docId: string,
    payload: Record<string, unknown>,
  ): Promise<'created' | 'updated' | 'skipped_manual_override'> {
    const db = getDb();
    const ref = db.collection(GLOBAL_CATALOG_COLLECTION).doc(docId);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        tx.set(ref, payload);
        return 'created';
      }
      const existing = (snap.data() as Record<string, unknown> | undefined) ?? {};
      if (existing.manual_override === true) {
        return 'skipped_manual_override';
      }
      tx.set(ref, payload, { merge: true });
      return 'updated';
    });
  }

  async syncUserReceiptItems(
    params: SyncUserReceiptItemsParams,
  ): Promise<SyncUserReceiptItemsResult> {
    const db = getDb();
    const refs = params.receipt.userPurchaseRefs ?? [];
    if (refs.length === 0 || params.parsedItems.length === 0) {
      return { purchasesUpdated: 0, purchaseItemsUpdated: 0, expandedItemsUpdated: 0 };
    }

    const { byCProd, byCompact, byGtin } = buildSefazItemIndexMaps(params.parsedItems);
    let purchasesUpdated = 0;
    let purchaseItemsUpdated = 0;
    let expandedItemsUpdated = 0;
    const processedUserExpanded = new Set<string>();

    for (const ref of refs) {
      const safeUid = sanitizeFirestoreDocId(ref.uid);
      const safeCol = isValidSubcollectionName(ref.collectionName)
        ? ref.collectionName
        : 'compras';
      const compraRef = db
        .collection('users')
        .doc(safeUid)
        .collection(safeCol)
        .doc(ref.compraDocId);

      // 1. Atualiza itens embutidos (`itens`, `items` ou `produtos`) + subcoleção opcional `itens`/`items` na compra
      const compraSnap = await compraRef.get().catch(() => null);
      if (compraSnap?.exists) {
        const compraData = (compraSnap.data() as Record<string, unknown> | undefined) ?? {};
        const arrayField = Array.isArray(compraData.itens)
          ? 'itens'
          : Array.isArray(compraData.items)
            ? 'items'
            : Array.isArray(compraData.produtos)
              ? 'produtos'
              : null;

        let compraModified = false;
        if (arrayField) {
          const rawList = compraData[arrayField] as unknown[];
          const nextList = rawList.map((entry) => {
            if (!entry || typeof entry !== 'object') return entry;
            const itemObj = entry as Record<string, unknown>;
            const matched = matchSefazItemToRawRecord(itemObj, byCProd, byCompact, byGtin);
            if (!matched) return entry;
            const { changed, updated } = applySefazItemPatchToPurchaseItem(
              itemObj,
              matched,
              params.nowIso,
            );
            if (changed) {
              compraModified = true;
              purchaseItemsUpdated += 1;
              return updated;
            }
            return entry;
          });

          if (compraModified) {
            await compraRef.set(
              {
                [arrayField]: nextList,
                sefaz_details_reprocessed_at: params.nowIso,
                updated_at: params.nowIso,
              },
              { merge: true },
            );
            purchasesUpdated += 1;
          }
        }

        // Subcoleção opcional `itens` ou `items`
        for (const subName of ['itens', 'items'] as const) {
          const subSnap = await compraRef
            .collection(subName)
            .get()
            .catch(() => null);
          if (!subSnap || subSnap.empty) continue;
          let subModified = false;
          for (const subDoc of subSnap.docs) {
            const subData = subDoc.data() as Record<string, unknown>;
            const matched = matchSefazItemToRawRecord(subData, byCProd, byCompact, byGtin);
            if (!matched) continue;
            const { changed, updated } = applySefazItemPatchToPurchaseItem(
              subData,
              matched,
              params.nowIso,
            );
            if (changed) {
              await subDoc.ref.set(updated, { merge: true });
              purchaseItemsUpdated += 1;
              subModified = true;
            }
          }
          if (subModified && !compraModified) {
            compraModified = true;
            purchasesUpdated += 1;
          }
        }
      }

      // 2. Atualiza `users/{uid}/itens_expandidos` correspondentes à compra/chave
      const userExpKey = `${safeUid}::${ref.compraDocId}`;
      if (processedUserExpanded.has(userExpKey)) continue;
      processedUserExpanded.add(userExpKey);

      const expSnap = await db
        .collection('users')
        .doc(safeUid)
        .collection('itens_expandidos')
        .get()
        .catch(() => null);
      if (!expSnap || expSnap.empty) continue;

      for (const expDoc of expSnap.docs) {
        const expData = expDoc.data() as Record<string, unknown>;
        if (expData.manual_override === true) continue;

        const docCompraId = readStr(expData, ['compra_id', 'compraId', 'purchase_id']);
        const docAccessKey =
          extractValidAccessKey44(expData.chave_acesso) ??
          extractValidAccessKey44(expData.chaveNFCe) ??
          extractValidAccessKey44(expData.accessKey);
        const belongsToReceipt =
          docCompraId === ref.compraDocId ||
          docCompraId === params.receipt.accessKey ||
          docAccessKey === params.receipt.accessKey ||
          expDoc.id.startsWith(`${ref.compraDocId}_`) ||
          expDoc.id.startsWith(`${params.receipt.accessKey}_`);

        if (!belongsToReceipt) continue;

        const matched = matchSefazItemToRawRecord(expData, byCProd, byCompact, byGtin);
        if (!matched) continue;
        const catalogInfo = params.catalogByItemIndex.get(matched.itemIndex);
        const expPatch = buildExpandedItemSefazPatch(expData, matched, catalogInfo, params.nowIso);
        if (Object.keys(expPatch).length === 0) continue;

        await db.runTransaction(async (tx) => {
          const fresh = await tx.get(expDoc.ref);
          if (!fresh.exists) return;
          const freshData = (fresh.data() as Record<string, unknown> | undefined) ?? {};
          if (freshData.manual_override === true) return;
          tx.set(expDoc.ref, expPatch, { merge: true });
        });
        expandedItemsUpdated += 1;
      }
    }

    return {
      purchasesUpdated,
      purchaseItemsUpdated,
      expandedItemsUpdated,
    };
  }
}

export class InMemorySefazReprocessStore implements SefazReprocessStore {
  readonly receipts: SavedReceiptAccessKeyRecord[] = [];
  readonly catalogDocs = new Map<string, Record<string, unknown> & { id: string }>();
  readonly taxonomyNodes: OfficialTaxonomyNodeRecord[] = [];
  readonly userPurchases = new Map<string, Record<string, unknown>>();
  readonly userExpandedItems = new Map<string, Array<Record<string, unknown> & { id: string }>>();

  constructor(seed?: {
    receipts?: SavedReceiptAccessKeyRecord[];
    catalogDocs?: Array<Record<string, unknown> & { id: string }>;
    taxonomyNodes?: OfficialTaxonomyNodeRecord[];
    userPurchases?: Record<string, Record<string, unknown>>;
    userExpandedItems?: Record<string, Array<Record<string, unknown> & { id: string }>>;
  }) {
    if (seed?.receipts) {
      this.receipts.push(...structuredClone(seed.receipts));
    }
    for (const doc of seed?.catalogDocs ?? []) {
      this.catalogDocs.set(doc.id, structuredClone(doc));
    }
    if (seed?.taxonomyNodes) {
      this.taxonomyNodes.push(...structuredClone(seed.taxonomyNodes));
    }
    for (const [key, doc] of Object.entries(seed?.userPurchases ?? {})) {
      this.userPurchases.set(key, structuredClone(doc));
    }
    for (const [uid, items] of Object.entries(seed?.userExpandedItems ?? {})) {
      this.userExpandedItems.set(uid, structuredClone(items));
    }
  }

  async listSavedReceiptAccessKeys(): Promise<SavedReceiptAccessKeyRecord[]> {
    return structuredClone(this.receipts);
  }

  async listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return Array.from(this.catalogDocs.values()).map((d) => structuredClone(d));
  }

  async listOfficialTaxonomyNodes(): Promise<OfficialTaxonomyNodeRecord[]> {
    return structuredClone(this.taxonomyNodes);
  }

  async patchCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    const existing = this.catalogDocs.get(docId);
    if (!existing || existing.manual_override === true) return;
    this.catalogDocs.set(docId, {
      ...existing,
      ...structuredClone(patch),
      id: docId,
    });
  }

  async upsertCatalogDoc(
    docId: string,
    payload: Record<string, unknown>,
  ): Promise<'created' | 'updated' | 'skipped_manual_override'> {
    const existing = this.catalogDocs.get(docId);
    if (!existing) {
      this.catalogDocs.set(docId, {
        ...structuredClone(payload),
        id: docId,
      });
      return 'created';
    }
    if (existing.manual_override === true) {
      return 'skipped_manual_override';
    }
    this.catalogDocs.set(docId, {
      ...existing,
      ...structuredClone(payload),
      id: docId,
    });
    return 'updated';
  }

  async syncUserReceiptItems(
    params: SyncUserReceiptItemsParams,
  ): Promise<SyncUserReceiptItemsResult> {
    const refs = params.receipt.userPurchaseRefs ?? [];
    const { byCProd, byCompact, byGtin } = buildSefazItemIndexMaps(params.parsedItems);
    let purchasesUpdated = 0;
    let purchaseItemsUpdated = 0;
    let expandedItemsUpdated = 0;

    for (const ref of refs) {
      const purchaseKey = `${ref.uid}/${ref.collectionName}/${ref.compraDocId}`;
      const purchase = this.userPurchases.get(purchaseKey);
      if (purchase) {
        const arrayField = Array.isArray(purchase.itens)
          ? 'itens'
          : Array.isArray(purchase.items)
            ? 'items'
            : null;
        if (arrayField) {
          let modified = false;
          const nextList = (purchase[arrayField] as unknown[]).map((entry) => {
            if (!entry || typeof entry !== 'object') return entry;
            const itemObj = entry as Record<string, unknown>;
            const matched = matchSefazItemToRawRecord(itemObj, byCProd, byCompact, byGtin);
            if (!matched) return entry;
            const { changed, updated } = applySefazItemPatchToPurchaseItem(
              itemObj,
              matched,
              params.nowIso,
            );
            if (changed) {
              modified = true;
              purchaseItemsUpdated += 1;
              return updated;
            }
            return entry;
          });
          if (modified) {
            purchase[arrayField] = nextList;
            purchase.sefaz_details_reprocessed_at = params.nowIso;
            purchasesUpdated += 1;
          }
        }
      }

      const expList = this.userExpandedItems.get(ref.uid) ?? [];
      for (const expDoc of expList) {
        if (expDoc.manual_override === true) continue;
        const docCompraId = readStr(expDoc, ['compra_id', 'compraId', 'purchase_id']);
        const docAccessKey =
          extractValidAccessKey44(expDoc.chave_acesso) ??
          extractValidAccessKey44(expDoc.chaveNFCe) ??
          extractValidAccessKey44(expDoc.accessKey);
        const belongsToReceipt =
          docCompraId === ref.compraDocId ||
          docCompraId === params.receipt.accessKey ||
          docAccessKey === params.receipt.accessKey;
        if (!belongsToReceipt) continue;

        const matched = matchSefazItemToRawRecord(expDoc, byCProd, byCompact, byGtin);
        if (!matched) continue;
        const catalogInfo = params.catalogByItemIndex.get(matched.itemIndex);
        const expPatch = buildExpandedItemSefazPatch(expDoc, matched, catalogInfo, params.nowIso);
        if (Object.keys(expPatch).length === 0) continue;

        Object.assign(expDoc, expPatch);
        expandedItemsUpdated += 1;
      }
    }

    return { purchasesUpdated, purchaseItemsUpdated, expandedItemsUpdated };
  }
}

// =============================================================================
// INTEGRAÇÃO API INFOSIMPLES (SEFAZ / SP / NFC-e) — FALLBACK ECONÔMICO & REPROCESSAMENTO
// =============================================================================

export const INFOSIMPLES_SEFAZ_SP_NFCE_URL =
  'https://api.infosimples.com/api/v2/consultas/sefaz/sp/nfce';
export const INFOSIMPLES_DEFAULT_TIMEOUT_SECONDS = 600;
export const INFOSIMPLES_DEFAULT_HTTP_TIMEOUT_MS = 65_000;

export interface InfosimplesSefazSpEmitter {
  nomeFantasia: string | null;
  razaoSocial: string | null;
  displayName: string | null;
  cnpj: string | null;
  endereco: string | null;
  bairro: string | null;
  municipio: string | null;
  uf: string | null;
  cep: string | null;
}

export interface InfosimplesSefazSpReceiptMeta {
  dataEmissao: string | null;
  valorTotal: number | null;
  valorDescontos: number | null;
  valorProdutos: number | null;
  numero: string | null;
  serie: string | null;
  modelo: string | null;
}

export interface InfosimplesSefazSpNfceResult {
  ok: boolean;
  skippedReason: 'missing_token' | 'invalid_access_key' | null;
  code: number | null;
  codeMessage: string | null;
  httpStatus: number | null;
  accessKey: string | null;
  emitter: InfosimplesSefazSpEmitter | null;
  receipt: InfosimplesSefazSpReceiptMeta | null;
  items: SefazFiscalItem[];
  allItems: SefazFiscalItem[];
  discardedBagsCount: number;
  error: string | null;
}

export interface FetchInfosimplesSefazSpOptions {
  fetchFn?: SefazFetchLike;
  envSource?: NodeJS.ProcessEnv;
  timeoutSeconds?: number;
  timeoutMs?: number;
}

export interface PurchaseInfosimplesCompletenessAssessment {
  isSpNfce: boolean;
  accessKey44: string | null;
  hasGenericOrMissingEmitter: boolean;
  currentEmitterName: string | null;
  itemsCount: number;
  industrializedItemsMissingEanCount: number;
  itemsMissingNcmCount: number;
  needsInfosimplesInIngestion: boolean;
  isIncompleteForReprocess: boolean;
  reasons: string[];
}

/**
 * Normaliza e valida uma chave de acesso de NFC-e de São Paulo (44 dígitos iniciados em `35`
 * com modelo `65` nas posições 20..21), removendo sufixos de QR Code como `|3|1` ou URLs `?p=...`.
 */
export function normalizeSefazSpNfceAccessKey44(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  let text = String(raw).trim();
  if (!text) return null;

  // Se for URL de QR Code com parâmetro ?p=chave|versao|ambiente..., extrai o parâmetro p
  const pParamMatch = text.match(/[?&]p=([^&\s]+)/i);
  if (pParamMatch?.[1]) {
    try {
      text = decodeURIComponent(pParamMatch[1]);
    } catch {
      text = pParamMatch[1];
    }
  }

  // Remove qualquer sufixo de QR Code após o delimitador `|` (ex.: `3526...65001...|3|1`)
  const beforePipe = text.split('|')[0]?.trim() ?? '';
  const digits = beforePipe.replace(/\D/g, '');
  let candidate: string | null = null;
  if (/^\d{44}$/.test(digits)) {
    candidate = digits;
  } else {
    const match = beforePipe.match(/(\d{44})/);
    candidate = match?.[1] ?? null;
  }

  if (!candidate) return null;
  // UF 35 (São Paulo) + modelo 65 (NFC-e nas posições 20..21)
  if (!candidate.startsWith('35') || candidate.slice(20, 22) !== '65') {
    return null;
  }
  return candidate;
}

function readInfosimplesString(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string') {
      const trimmed = value.replace(/\s+/g, ' ').trim();
      if (trimmed.length > 0 && trimmed !== '-' && trimmed !== '--') {
        return trimmed;
      }
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
}

function readInfosimplesNumber(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): number | null {
  if (!obj) return null;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = parseBrazilianDecimal(value);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function normalizeInfosimplesDateToIso(raw: string | null): string | null {
  const parsed = parseSefazEmissionDateValue(raw);
  if (parsed) {
    return parsed.dhEmi;
  }
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeInfosimplesErrorMessage(raw: string, token?: string): string {
  let clean = raw.replace(/\s+/g, ' ').trim();
  if (token && token.length > 0) {
    clean = clean.split(token).join('[REDACTED]');
  }
  clean = clean.replace(/(token=)[^&\s]+/gi, '$1[REDACTED]');
  return clean.slice(0, 240);
}

/**
 * Converte o payload JSON oficial da API Infosimples (`sefaz/sp/nfce`) em estrutura fiscal
 * normalizada (emitente, totais/emissão e produtos com GTIN GS1 validado e preço líquido).
 */
export function parseInfosimplesSefazSpNfcePayload(
  payload: unknown,
  accessKey44: string,
): InfosimplesSefazSpNfceResult {
  const normalizedKey = normalizeSefazSpNfceAccessKey44(accessKey44);

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      skippedReason: null,
      code: null,
      codeMessage: null,
      httpStatus: 200,
      accessKey: normalizedKey,
      emitter: null,
      receipt: null,
      items: [],
      allItems: [],
      discardedBagsCount: 0,
      error: 'Resposta JSON inválida retornada pela API Infosimples.',
    };
  }

  const root = payload as Record<string, unknown>;
  const code =
    typeof root.code === 'number'
      ? root.code
      : typeof root.code === 'string' && /^\d+$/.test(root.code.trim())
        ? Number.parseInt(root.code.trim(), 10)
        : null;
  const codeMessage = readInfosimplesString(root, ['code_message', 'message']);
  const dataArray = Array.isArray(root.data) ? root.data : [];
  const firstData =
    dataArray.length > 0 && dataArray[0] && typeof dataArray[0] === 'object'
      ? (dataArray[0] as Record<string, unknown>)
      : null;

  if (code !== 200 || !firstData) {
    const errorsArr = Array.isArray(root.errors)
      ? root.errors.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
      : [];
    const reason =
      errorsArr[0] ||
      codeMessage ||
      (code !== null
        ? `API Infosimples retornou código ${code}.`
        : 'API Infosimples não retornou dados fiscais em data[0].');
    return {
      ok: false,
      skippedReason: null,
      code,
      codeMessage,
      httpStatus: 200,
      accessKey: normalizedKey,
      emitter: null,
      receipt: null,
      items: [],
      allItems: [],
      discardedBagsCount: 0,
      error: sanitizeInfosimplesErrorMessage(reason),
    };
  }

  // 1) Emitente (`data[0].emitente`)
  const emitenteObj =
    firstData.emitente && typeof firstData.emitente === 'object' && !Array.isArray(firstData.emitente)
      ? (firstData.emitente as Record<string, unknown>)
      : null;

  const rawFantasia = readInfosimplesString(emitenteObj, ['nome_fantasia', 'fantasia']);
  const rawRazao = readInfosimplesString(emitenteObj, ['nome', 'razao_social', 'nome_razao_social']);
  const nomeFantasia =
    rawFantasia && !isGenericStorePlaceholder(rawFantasia) ? rawFantasia : null;
  const razaoSocial = rawRazao && !isGenericStorePlaceholder(rawRazao) ? rawRazao : null;
  const friendlyEmitter = resolveFriendlyEmitterName({ nomeFantasia, razaoSocial });
  const displayName = friendlyEmitter.displayName ?? nomeFantasia ?? razaoSocial ?? null;

  const rawCnpj = readInfosimplesString(emitenteObj, ['normalizado_cnpj', 'cnpj']);
  const cnpjDigits = rawCnpj ? rawCnpj.replace(/\D/g, '') : '';
  const cnpj = cnpjDigits.length === 14 ? cnpjDigits : null;

  const logradouro = readInfosimplesString(emitenteObj, ['endereco', 'logradouro']);
  const numeroEnd = readInfosimplesString(emitenteObj, ['numero']);
  const endereco =
    logradouro && numeroEnd && !logradouro.includes(numeroEnd)
      ? `${logradouro}, ${numeroEnd}`
      : logradouro;
  const bairro = readInfosimplesString(emitenteObj, ['bairro', 'bairro_distrito']);
  const municipio = readInfosimplesString(emitenteObj, ['municipio', 'cidade']);
  const uf = readInfosimplesString(emitenteObj, ['uf', 'estado'])?.toUpperCase() ?? null;
  const cep = readInfosimplesString(emitenteObj, ['cep']);

  const emitter: InfosimplesSefazSpEmitter | null =
    displayName || cnpj || endereco || municipio || uf
      ? {
          nomeFantasia,
          razaoSocial,
          displayName,
          cnpj,
          endereco,
          bairro,
          municipio,
          uf,
          cep,
        }
      : null;

  // 2) Metadados da nota (`data[0].nfe` e `data[0].totais`)
  const nfeObj =
    firstData.nfe && typeof firstData.nfe === 'object' && !Array.isArray(firstData.nfe)
      ? (firstData.nfe as Record<string, unknown>)
      : null;
  const totaisObj =
    firstData.totais && typeof firstData.totais === 'object' && !Array.isArray(firstData.totais)
      ? (firstData.totais as Record<string, unknown>)
      : null;

  const rawDataEmissao =
    readInfosimplesString(nfeObj, ['data_emissao', 'data_hora_emissao', 'emissao']) ??
    readInfosimplesString(firstData, ['data_emissao', 'emissao']);
  const valorTotal =
    readInfosimplesNumber(totaisObj, [
      'normalizado_valor_total',
      'normalizado_valor_nfe',
      'normalizado_valor_a_pagar',
      'valor_total',
      'valor_nfe',
      'valor_a_pagar',
    ]) ??
    readInfosimplesNumber(nfeObj, [
      'normalizado_valor_total',
      'normalizado_valor_nfe',
      'valor_total',
      'valor_nfe',
    ]) ??
    readInfosimplesNumber(firstData, ['normalizado_valor_total', 'normalizado_valor_nfe']);
  const valorDescontos =
    readInfosimplesNumber(totaisObj, [
      'normalizado_valor_descontos',
      'normalizado_valor_desconto',
      'valor_descontos',
      'valor_desconto',
      'descontos',
    ]) ??
    readInfosimplesNumber(nfeObj, ['normalizado_valor_descontos', 'valor_descontos']) ??
    null;
  const valorProdutos =
    readInfosimplesNumber(totaisObj, ['normalizado_valor_produtos', 'valor_produtos']) ?? null;

  const receipt: InfosimplesSefazSpReceiptMeta = {
    dataEmissao: normalizeInfosimplesDateToIso(rawDataEmissao),
    valorTotal,
    valorDescontos,
    valorProdutos,
    numero: readInfosimplesString(nfeObj, ['numero']),
    serie: readInfosimplesString(nfeObj, ['serie']),
    modelo: readInfosimplesString(nfeObj, ['modelo']) ?? '65',
  };

  // 3) Produtos (`data[0].produtos[]`)
  const rawProdutos = Array.isArray(firstData.produtos) ? firstData.produtos : [];
  const allItems: SefazFiscalItem[] = [];

  for (let i = 0; i < rawProdutos.length; i += 1) {
    const entry = rawProdutos[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const prod = entry as Record<string, unknown>;

    const xProd = readInfosimplesString(prod, ['descricao', 'nome', 'xProd']);
    if (!xProd) continue;

    const numRaw = readInfosimplesNumber(prod, ['num', 'item', 'numero']);
    const itemIndex = numRaw !== null && numRaw > 0 ? Math.trunc(numRaw) : i + 1;
    const cEAN = readInfosimplesString(prod, ['ean_comercial', 'cEAN', 'ean']);
    const cEANTrib = readInfosimplesString(prod, ['ean_tributavel', 'cEANTrib']);
    const ncm = readInfosimplesString(prod, ['ncm', 'NCM']);
    const cest = readInfosimplesString(prod, ['cest', 'CEST']);
    const cfop = readInfosimplesString(prod, ['cfop', 'CFOP']);
    const cProd = readInfosimplesString(prod, ['codigo', 'codigo_produto', 'cProd']);
    const qCom = readInfosimplesNumber(prod, [
      'normalizado_qtd',
      'normalizado_quantidade_comercial',
      'qtd',
      'quantidade_comercial',
      'quantidade',
    ]);
    const uCom = readInfosimplesString(prod, ['unidade_comercial', 'unidade', 'uCom']);
    const vUnCom = readInfosimplesNumber(prod, [
      'normalizado_valor_unitario_comercial',
      'normalizado_valor_unitario',
      'valor_unitario_comercial',
      'valor_unitario',
    ]);
    const vProd = readInfosimplesNumber(prod, [
      'normalizado_valor',
      'normalizado_valor_bruto',
      'normalizado_valor_total',
      'valor',
      'valor_bruto',
      'valor_total',
    ]);
    const vDesc =
      readInfosimplesNumber(prod, [
        'normalizado_valor_desconto',
        'valor_desconto',
        'desconto',
      ]) ?? 0;

    const builtItem = buildNormalizedFiscalItem({
      itemIndex,
      xProd,
      cProd,
      cEAN,
      cEANTrib,
      ncm,
      cest,
      cfop,
      qCom,
      uCom,
      vUnCom,
      vProd,
      vDesc,
    });
    if (builtItem) {
      allItems.push(builtItem);
    }
  }

  const items = allItems.filter((item) => !item.discardedAsCheckoutBag);
  const discardedBagsCount = allItems.length - items.length;

  return {
    ok: items.length > 0 || Boolean(emitter?.displayName),
    skippedReason: null,
    code,
    codeMessage,
    httpStatus: 200,
    accessKey: normalizedKey,
    emitter,
    receipt,
    items,
    allItems,
    discardedBagsCount,
    error: items.length === 0 && !emitter?.displayName ? 'Nenhum produto ou emitente extraído da resposta Infosimples.' : null,
  };
}

/**
 * Consulta a API Infosimples (`SEFAZ / SP / NFC-e`) lendo estritamente `process.env.INFOSIMPLES_TOKEN`
 * (nunca hardcoded nem logado) via `POST` (`application/x-www-form-urlencoded`) para que o segredo
 * nunca apareça em URLs ou logs de acesso.
 */
export async function fetchSefazSpNfceViaInfosimples(
  accessKey44: string,
  options?: FetchInfosimplesSefazSpOptions,
): Promise<InfosimplesSefazSpNfceResult> {
  const envSource = options?.envSource ?? process.env;
  const token = (envSource.INFOSIMPLES_TOKEN ?? '').trim();

  if (!token) {
    return {
      ok: false,
      skippedReason: 'missing_token',
      code: null,
      codeMessage: null,
      httpStatus: null,
      accessKey: normalizeSefazSpNfceAccessKey44(accessKey44),
      emitter: null,
      receipt: null,
      items: [],
      allItems: [],
      discardedBagsCount: 0,
      error: 'INFOSIMPLES_TOKEN não configurado no ambiente do servidor.',
    };
  }

  const normalizedKey = normalizeSefazSpNfceAccessKey44(accessKey44);
  if (!normalizedKey) {
    return {
      ok: false,
      skippedReason: 'invalid_access_key',
      code: null,
      codeMessage: null,
      httpStatus: null,
      accessKey: null,
      emitter: null,
      receipt: null,
      items: [],
      allItems: [],
      discardedBagsCount: 0,
      error: 'Chave inválida para SEFAZ-SP NFC-e (esperados 44 dígitos iniciados em 35 com modelo 65).',
    };
  }

  const timeoutSeconds = Math.max(
    10,
    Math.min(600, Math.trunc(options?.timeoutSeconds ?? INFOSIMPLES_DEFAULT_TIMEOUT_SECONDS)),
  );
  const httpTimeoutMs = Math.max(
    5_000,
    Math.min(610_000, Math.trunc(options?.timeoutMs ?? INFOSIMPLES_DEFAULT_HTTP_TIMEOUT_MS)),
  );
  const fetchFn: SefazFetchLike = options?.fetchFn ?? (globalThis.fetch as unknown as SefazFetchLike);

  const formBody = new URLSearchParams();
  formBody.set('token', token);
  formBody.set('nfce', normalizedKey);
  formBody.set('timeout', String(timeoutSeconds));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), httpTimeoutMs);
  const startedAtMs = Date.now();

  try {
    const response = await fetchFn(INFOSIMPLES_SEFAZ_SP_NFCE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: formBody.toString(),
      signal: controller.signal,
    });

    const rawText = await response.text();
    if (!response.ok) {
      const errMsg = sanitizeInfosimplesErrorMessage(
        `HTTP ${response.status} ao consultar API Infosimples SEFAZ-SP NFC-e.`,
        token,
      );
      recordExternalApiCall({
        provider: 'infosimples',
        operation: 'sefaz_sp_nfce',
        ok: false,
        httpStatus: response.status,
        latencyMs: Date.now() - startedAtMs,
        billableUnits: 0,
        errorCode: `HTTP_${response.status}`,
        errorMessage: errMsg,
      });
      return {
        ok: false,
        skippedReason: null,
        code: null,
        codeMessage: null,
        httpStatus: response.status,
        accessKey: normalizedKey,
        emitter: null,
        receipt: null,
        items: [],
        allItems: [],
        discardedBagsCount: 0,
        error: errMsg,
      };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      recordExternalApiCall({
        provider: 'infosimples',
        operation: 'sefaz_sp_nfce',
        ok: false,
        httpStatus: response.status,
        latencyMs: Date.now() - startedAtMs,
        billableUnits: 0,
        errorCode: 'NON_JSON_RESPONSE',
        errorMessage: 'Resposta não-JSON retornada pela API Infosimples.',
      });
      return {
        ok: false,
        skippedReason: null,
        code: null,
        codeMessage: null,
        httpStatus: response.status,
        accessKey: normalizedKey,
        emitter: null,
        receipt: null,
        items: [],
        allItems: [],
        discardedBagsCount: 0,
        error: 'Resposta não-JSON retornada pela API Infosimples.',
      };
    }

    const parsed = parseInfosimplesSefazSpNfcePayload(parsedJson, normalizedKey);
    const safeErr = parsed.error ? sanitizeInfosimplesErrorMessage(parsed.error, token) : null;
    recordExternalApiCall({
      provider: 'infosimples',
      operation: 'sefaz_sp_nfce',
      ok: parsed.ok,
      httpStatus: response.status,
      latencyMs: Date.now() - startedAtMs,
      billableUnits: parsed.ok && parsed.code === 200 ? 1 : 0,
      errorCode: parsed.ok ? null : parsed.code ? `INFOSIMPLES_${parsed.code}` : 'INFOSIMPLES_ERROR',
      errorMessage: safeErr,
    });
    return {
      ...parsed,
      httpStatus: response.status,
      error: safeErr,
    };
  } catch (err) {
    const rawMsg =
      err instanceof Error
        ? err.name === 'AbortError'
          ? 'Tempo limite excedido ao consultar API Infosimples.'
          : err.message
        : 'Erro de rede ao consultar API Infosimples.';
    const safeErr = sanitizeInfosimplesErrorMessage(rawMsg, token);
    recordExternalApiCall({
      provider: 'infosimples',
      operation: 'sefaz_sp_nfce',
      ok: false,
      httpStatus: null,
      latencyMs: Date.now() - startedAtMs,
      billableUnits: 0,
      errorCode: 'INFOSIMPLES_NETWORK_ERROR',
      errorMessage: safeErr,
    });
    return {
      ok: false,
      skippedReason: null,
      code: null,
      codeMessage: null,
      httpStatus: null,
      accessKey: normalizedKey,
      emitter: null,
      receipt: null,
      items: [],
      allItems: [],
      discardedBagsCount: 0,
      error: safeErr,
    };
  } finally {
    clearTimeout(timer);
  }
}

function isPurchaseItemWeighableForInfosimplesCheck(item: Record<string, unknown>): boolean {
  const unit = readStr(item, [
    'unidade_efetiva',
    'unidade_comercial',
    'unidade_raw',
    'unidade',
    'unit',
    'uCom',
  ]).toUpperCase();
  if (unit === 'KG' || unit === 'G' || unit === 'GR') return true;
  const priceBasis = readStr(item, ['price_basis']).toUpperCase();
  if (priceBasis === 'PER_WEIGHT') return true;
  if (item.is_weighable_barcode === true) return true;

  for (const field of ['ean', 'gtin', 'cEAN', 'codigo_barras', 'barcode']) {
    const val = item[field];
    if (typeof val === 'string') {
      const digits = val.replace(/\D/g, '');
      if (digits.length === 13 && digits.startsWith('2')) return true;
    }
  }
  return false;
}

/**
 * Avalia conceitualmente se uma compra de NFC-e SP está incompleta para justificar
 * o fallback econômico ou o reprocessamento via API Infosimples (emitente genérico/ausente
 * ou itens industrializados não pesáveis sem EAN/NCM).
 */
export function assessPurchaseIncompletenessForInfosimples(
  purchaseDoc: Record<string, unknown>,
  explicitItems?: ReadonlyArray<Record<string, unknown>>,
  fallbackDocId?: string | null,
): PurchaseInfosimplesCompletenessAssessment {
  const rawAccessCandidates = [
    purchaseDoc.chave_acesso,
    purchaseDoc.chaveAcesso,
    purchaseDoc.chaveNFCe,
    purchaseDoc.chave_nfce,
    purchaseDoc.access_key,
    purchaseDoc.accessKey,
    purchaseDoc.urlNfe,
    purchaseDoc.url_nfe,
    purchaseDoc.urlNFCe,
    purchaseDoc.url_nfce,
    purchaseDoc.qr_url,
    purchaseDoc.urlQrCode,
    purchaseDoc.qrCodeUrl,
    purchaseDoc.url,
    purchaseDoc.id,
    purchaseDoc.compra_id,
    purchaseDoc.compraId,
    purchaseDoc.doc_id,
    purchaseDoc.docId,
    fallbackDocId,
  ];
  let accessKey44: string | null = null;
  for (const candidate of rawAccessCandidates) {
    const parsed = normalizeSefazSpNfceAccessKey44(candidate);
    if (parsed) {
      accessKey44 = parsed;
      break;
    }
  }

  const currentEmitterName =
    readStr(purchaseDoc, [
      'estabelecimento',
      'nome_fantasia',
      'supermercado',
      'mercado',
      'store_name',
      'razao_social',
      'emitente',
    ]) || null;
  const hasGenericOrMissingEmitter =
    !currentEmitterName || isGenericStorePlaceholder(currentEmitterName);

  const itemsList: ReadonlyArray<Record<string, unknown>> =
    explicitItems ??
    (Array.isArray(purchaseDoc.itens)
      ? (purchaseDoc.itens as unknown[]).filter(
          (e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'),
        )
      : Array.isArray(purchaseDoc.items)
        ? (purchaseDoc.items as unknown[]).filter(
            (e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'),
          )
        : []);

  let industrializedItemsMissingEanCount = 0;
  let itemsMissingNcmCount = 0;

  for (const item of itemsList) {
    if (item.manual_override === true) continue;
    const desc = readStr(item, [
      'descricaoOriginal',
      'descricao_original',
      'descricao_raw',
      'xProd',
      'descricao',
      'description',
      'nome',
    ]);
    const ncm = normalizeNcm8(readStr(item, ['ncm', 'NCM', 'codigo_ncm']));
    if (isDiscardableCheckoutBagItem({ descricao: desc, ncm: ncm ?? undefined })) continue;

    if (!ncm) {
      itemsMissingNcmCount += 1;
    }
    if (!isPurchaseItemWeighableForInfosimplesCheck(item)) {
      const validGtin = extractStrictDeduplicationGtin(item);
      if (!validGtin) {
        industrializedItemsMissingEanCount += 1;
      }
    }
  }

  const reasons: string[] = [];
  if (itemsList.length === 0) reasons.push('sem_itens');
  if (hasGenericOrMissingEmitter) reasons.push('emitente_generico_ou_ausente');
  if (industrializedItemsMissingEanCount > 0) reasons.push('itens_industrializados_sem_ean');
  if (itemsMissingNcmCount > 0) reasons.push('itens_sem_ncm');

  const isSpNfce = Boolean(accessKey44);
  const needsInfosimplesInIngestion =
    isSpNfce &&
    (itemsList.length === 0 ||
      hasGenericOrMissingEmitter ||
      industrializedItemsMissingEanCount > 0);
  const isIncompleteForReprocess =
    isSpNfce &&
    (itemsList.length === 0 ||
      hasGenericOrMissingEmitter ||
      industrializedItemsMissingEanCount > 0 ||
      itemsMissingNcmCount > 0);

  return {
    isSpNfce,
    accessKey44,
    hasGenericOrMissingEmitter,
    currentEmitterName,
    itemsCount: itemsList.length,
    industrializedItemsMissingEanCount,
    itemsMissingNcmCount,
    needsInfosimplesInIngestion,
    isIncompleteForReprocess,
    reasons,
  };
}

