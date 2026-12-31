import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  getRetailNetworkMetadata,
  isRetailNetworkEnabled,
} from '../config/retailNetworks.ts';
import {
  CURATION_GEMINI_MODEL,
  getGeminiServerStatus,
} from '../engines/curationAiSuggester.ts';
import {
  BLUESOFT_API_BASE_URL,
  OPEN_FOOD_FACTS_BASE_URL,
  pingBluesoftApi,
} from '../engines/bluesoftEnrichment.ts';
import { resolveNfInboxConfig } from './nfInboxEmailService.ts';
import {
  buildCleanBrowserHeaders,
  getAllCircuitBreakerSnapshots,
  getRetailerProxyRuntimeConfig,
  RESILIENT_PROVIDER_IDS,
  resilientRetailFetch,
  sanitizeUrlForDiagnostics,
  type ProviderCircuitSnapshot,
  type ResilientHttpProviderId,
  type RetailerProxyRuntimeSummary,
  type WafBlockKind,
} from './retailHttpClient.ts';

export const API_TELEMETRY_DAILY_COLLECTION = 'api_telemetry_daily';

export const EXTERNAL_API_PROVIDERS = [
  {
    id: 'sefaz_sp_free',
    name: 'SEFAZ-SP (Gratuita)',
    category: 'fiscal',
    protocol: 'HTTP / HTML',
    billing_mode: 'free',
    description: 'Consulta gratuita de NFC-e SP via chave/QR Code antes do fallback pago.',
    ping_endpoint: 'https://www.nfce.fazenda.sp.gov.br',
  },
  {
    id: 'infosimples',
    name: 'Infosimples (SEFAZ-SP NFC-e)',
    category: 'fiscal',
    protocol: 'REST v2',
    billing_mode: 'per_success_credit',
    description: 'Fallback estruturado SEFAZ/SP NFC-e para recuperar emitente, EANs e NCMs.',
    ping_endpoint: 'https://api.infosimples.com/api/v2/consultas/sefaz/sp/nfce',
  },
  {
    id: 'mambo',
    name: 'Mambo',
    category: 'retail_network',
    protocol: 'VTEX API',
    billing_mode: 'free',
    description: 'Árvore de categorias e enriquecimento comercial/EAN da rede Mambo.',
    ping_endpoint: 'https://www.mambo.com.br/api/catalog_system/pub/category/tree/1',
  },
  {
    id: 'paodeacucar',
    name: 'Pão de Açúcar',
    category: 'retail_network',
    protocol: 'GPA API',
    billing_mode: 'free',
    description: 'Árvore departamental e busca comercial de GTIN/foto no Pão de Açúcar.',
    ping_endpoint: 'https://api.vendas.gpa.digital/pa/search/search',
  },
  {
    id: 'stmarche',
    name: 'St. Marche',
    category: 'retail_network',
    protocol: 'Shopify / Web',
    billing_mode: 'free',
    description: 'Árvore de departamentos e catálogo comercial do St. Marche.',
    ping_endpoint:
      'https://www.marche.com.br/search/suggest.json?q=leite&resources%5Btype%5D=product&resources%5Blimit%5D=1',
  },
  {
    id: 'naturaldaterra',
    name: 'Natural da Terra',
    category: 'retail_network',
    protocol: 'VTEX API',
    billing_mode: 'free',
    description: 'Árvore de categorias e catálogo comercial do Natural da Terra.',
    ping_endpoint: 'https://www.naturaldaterra.com.br/api/catalog_system/pub/category/tree/1',
  },
  {
    id: 'oba',
    name: 'Oba Hortifruti',
    category: 'retail_network',
    protocol: 'VTEX API',
    billing_mode: 'free',
    description: 'Árvore de categorias e catálogo comercial do Oba Hortifruti (SP sc=1).',
    ping_endpoint: 'https://www.obahortifruti.com.br/api/catalog_system/pub/category/tree/1',
  },
  {
    id: 'gemini_ai',
    name: 'Gemini IA',
    category: 'ai',
    protocol: 'Google GenAI SDK',
    billing_mode: 'metered_tokens',
    description: `Classificação taxonômica, enriquecimento comercial, fallback semântico e OCR (${CURATION_GEMINI_MODEL}).`,
    ping_endpoint: null,
  },
  {
    id: 'bluesoft_cosmos',
    name: 'Bluesoft Cosmos',
    category: 'catalog',
    protocol: 'REST GTIN',
    billing_mode: 'daily_quota',
    description: 'Consulta estruturada de GTIN/EAN, NCM, GPC (isolado) e embalagem.',
    ping_endpoint: BLUESOFT_API_BASE_URL,
  },
  {
    id: 'open_food_facts',
    name: 'Open Food Facts',
    category: 'catalog',
    protocol: 'REST Aberto',
    billing_mode: 'free',
    description: 'Base aberta gratuita de GTIN/EAN priorizada antes da cota Bluesoft.',
    ping_endpoint: `${OPEN_FOOD_FACTS_BASE_URL}/api/v2/product/7891910000197.json?fields=code`,
  },
  {
    id: 'gmail_nf_inbox',
    name: 'Gmail API (nf.recompra@gmail.com)',
    category: 'inbox',
    protocol: 'Gmail REST OAuth2',
    billing_mode: 'free',
    description: 'Polling automático de notas fiscais (XML/ZIP/PDF/QR) encaminhadas pelos usuários.',
    ping_endpoint: 'https://oauth2.googleapis.com/token',
  },
] as const;

export type ExternalApiProviderId = (typeof EXTERNAL_API_PROVIDERS)[number]['id'];

export interface ExternalApiErrorSample {
  at: string;
  provider: ExternalApiProviderId;
  operation: string;
  http_status: number | null;
  error_code: string;
  message: string;
  latency_ms: number;
  url?: string | null;
  cause_code?: string | null;
  cause_errno?: number | string | null;
  cause_syscall?: string | null;
  cause_message?: string | null;
}

export interface RecordExternalApiCallInput {
  provider: ExternalApiProviderId;
  operation: string;
  ok: boolean;
  httpStatus?: number | null;
  latencyMs: number;
  billableUnits?: number;
  errorCode?: string | null;
  errorMessage?: string | null;
  url?: string | null;
  causeCode?: string | null;
  causeErrno?: number | string | null;
  causeSyscall?: string | null;
  causeMessage?: string | null;
  wafBlockKind?: WafBlockKind;
  circuitBreakerSkipped?: boolean;
  usedProxy?: boolean;
  cacheHitsSaved?: number;
  at?: Date;
}

export interface ApiTelemetryDailyDoc {
  id: string;
  date_key: string;
  provider: ExternalApiProviderId;
  calls_total: number;
  calls_ok: number;
  calls_error: number;
  billable_calls: number;
  latency_sum_ms: number;
  latency_max_ms: number;
  waf_blocks_403: number;
  rate_limits_429: number;
  captcha_blocks: number;
  circuit_breaker_skips: number;
  proxy_fallback_calls: number;
  proxy_fallback_ok: number;
  cache_hits_saved: number;
  last_call_at: string | null;
  last_ok_at: string | null;
  last_error_at: string | null;
  recent_errors: ExternalApiErrorSample[];
  updated_at: string;
}

export interface ApiTelemetryStore {
  flushBuckets(buckets: ReadonlyArray<PendingTelemetryBucket>): Promise<void>;
  listDailyDocsSince(minDateKey: string): Promise<ApiTelemetryDailyDoc[]>;
}

export interface PendingTelemetryBucket {
  docId: string;
  dateKey: string;
  provider: ExternalApiProviderId;
  callsTotal: number;
  callsOk: number;
  callsError: number;
  billableCalls: number;
  latencySumMs: number;
  latencyMaxMs: number;
  wafBlocks403: number;
  rateLimits429: number;
  captchaBlocks: number;
  circuitBreakerSkips: number;
  proxyFallbackCalls: number;
  proxyFallbackOk: number;
  cacheHitsSaved: number;
  lastCallAt: string;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  recentErrors: ExternalApiErrorSample[];
}

export interface ProviderHealthSummary {
  id: ExternalApiProviderId;
  name: string;
  category: 'fiscal' | 'retail_network' | 'ai' | 'catalog' | 'inbox';
  protocol: string;
  billing_mode: 'free' | 'per_success_credit' | 'daily_quota' | 'metered_tokens';
  description: string;
  configured: boolean;
  missing_env_vars: string[];
  status: 'online' | 'degraded' | 'not_configured' | 'idle';
  status_label: string;
  today: {
    calls_total: number;
    calls_ok: number;
    calls_error: number;
    success_rate_percent: number | null;
    avg_latency_ms: number | null;
    max_latency_ms: number | null;
    billable_calls: number;
    waf_blocks_403: number;
    rate_limits_429: number;
    captcha_blocks: number;
    circuit_breaker_skips: number;
    proxy_fallback_calls: number;
    proxy_fallback_ok: number;
    cache_hits_saved: number;
  };
  last_7d: {
    calls_total: number;
    calls_ok: number;
    calls_error: number;
    success_rate_percent: number | null;
    avg_latency_ms: number | null;
    billable_calls: number;
    waf_blocks_403: number;
    rate_limits_429: number;
    captcha_blocks: number;
    circuit_breaker_skips: number;
    proxy_fallback_calls: number;
    proxy_fallback_ok: number;
    cache_hits_saved: number;
  };
  circuit_breaker: ProviderCircuitSnapshot | null;
  month_billable_calls: number;
  quota_hint: string | null;
  last_call_at: string | null;
  last_ok_at: string | null;
  last_error_at: string | null;
  last_error_summary: string | null;
  recent_errors: ExternalApiErrorSample[];
}

export interface IntegrationsHealthReport {
  ok: true;
  generated_at: string;
  cached: boolean;
  proxy_fallback: RetailerProxyRuntimeSummary;
  summary: {
    total_providers: number;
    configured_count: number;
    online_or_idle_count: number;
    degraded_count: number;
    not_configured_count: number;
    calls_today_total: number;
    errors_today_total: number;
    overall_success_rate_today: number | null;
    infosimples_month_credits_used: number;
    bluesoft_today_calls: number;
    gemini_today_calls: number;
    waf_blocks_today_total: number;
    rate_limits_today_total: number;
    captcha_blocks_today_total: number;
    circuit_open_count: number;
    proxy_fallback_today_calls: number;
    proxy_fallback_today_ok: number;
    cache_hits_today_saved: number;
  };
  providers: ProviderHealthSummary[];
  recent_errors: ExternalApiErrorSample[];
}

export interface ProviderPingResult {
  ok: boolean;
  provider: ExternalApiProviderId;
  status: 'online' | 'degraded' | 'not_configured';
  http_status: number | null;
  latency_ms: number;
  message: string;
  checked_at: string;
}

const MAX_RECENT_ERRORS_PER_DOC = 12;
const FLUSH_INTERVAL_MS = 60_000;
const FLUSH_EVENT_THRESHOLD = 25;
const REPORT_CACHE_TTL_MS = 30_000;

export function toUtcDateKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function sanitizeTelemetryErrorMessage(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : '';
  const cleaned = text
    .replace(/(https?:\/\/)([^:@\s]+):([^@\s]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(token|key|secret|password|authorization)=([^&\s]+)/gi, '$1=[REDACTED]')
    .replace(/\b(AIza[0-9A-Za-z_-]{10,}|AQ\.[0-9A-Za-z._-]{10,})\b/g, '[REDACTED_KEY]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Falha na chamada externa.';
  return cleaned.length > 280 ? `${cleaned.slice(0, 277)}...` : cleaned;
}

export class FirestoreApiTelemetryStore implements ApiTelemetryStore {
  private readonly dbFactory: () => Firestore;

  constructor(dbFactory: () => Firestore = getDb) {
    this.dbFactory = dbFactory;
  }

  async flushBuckets(buckets: ReadonlyArray<PendingTelemetryBucket>): Promise<void> {
    if (buckets.length === 0) return;
    const db = this.dbFactory();
    const nowIso = new Date().toISOString();

    for (const bucket of buckets) {
      const ref = db.collection(API_TELEMETRY_DAILY_COLLECTION).doc(bucket.docId);
      const existingSnap = await ref.get().catch(() => null);
      const existingData = (existingSnap?.data() as Record<string, unknown> | undefined) ?? {};
      const prevMaxLatency =
        typeof existingData.latency_max_ms === 'number' ? existingData.latency_max_ms : 0;
      const prevErrors = Array.isArray(existingData.recent_errors)
        ? (existingData.recent_errors as ExternalApiErrorSample[])
        : [];
      const mergedErrors = [...bucket.recentErrors, ...prevErrors]
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, MAX_RECENT_ERRORS_PER_DOC);

      await ref.set(
        {
          id: bucket.docId,
          date_key: bucket.dateKey,
          provider: bucket.provider,
          calls_total: FieldValue.increment(bucket.callsTotal),
          calls_ok: FieldValue.increment(bucket.callsOk),
          calls_error: FieldValue.increment(bucket.callsError),
          billable_calls: FieldValue.increment(bucket.billableCalls),
          latency_sum_ms: FieldValue.increment(bucket.latencySumMs),
          latency_max_ms: Math.max(prevMaxLatency, bucket.latencyMaxMs),
          waf_blocks_403: FieldValue.increment(bucket.wafBlocks403),
          rate_limits_429: FieldValue.increment(bucket.rateLimits429),
          captcha_blocks: FieldValue.increment(bucket.captchaBlocks),
          circuit_breaker_skips: FieldValue.increment(bucket.circuitBreakerSkips),
          proxy_fallback_calls: FieldValue.increment(bucket.proxyFallbackCalls),
          proxy_fallback_ok: FieldValue.increment(bucket.proxyFallbackOk),
          cache_hits_saved: FieldValue.increment(bucket.cacheHitsSaved),
          last_call_at: bucket.lastCallAt,
          ...(bucket.lastOkAt ? { last_ok_at: bucket.lastOkAt } : {}),
          ...(bucket.lastErrorAt ? { last_error_at: bucket.lastErrorAt } : {}),
          recent_errors: mergedErrors,
          updated_at: nowIso,
        },
        { merge: true },
      );
    }
  }

  async listDailyDocsSince(minDateKey: string): Promise<ApiTelemetryDailyDoc[]> {
    const db = this.dbFactory();
    const snap = await db
      .collection(API_TELEMETRY_DAILY_COLLECTION)
      .where('date_key', '>=', minDateKey)
      .limit(400)
      .get();

    return snap.docs.map((doc) => {
      const d = (doc.data() as Record<string, unknown>) ?? {};
      return {
        id: doc.id,
        date_key: typeof d.date_key === 'string' ? d.date_key : doc.id.slice(0, 10),
        provider: (typeof d.provider === 'string'
          ? d.provider
          : doc.id.slice(12)) as ExternalApiProviderId,
        calls_total: typeof d.calls_total === 'number' ? d.calls_total : 0,
        calls_ok: typeof d.calls_ok === 'number' ? d.calls_ok : 0,
        calls_error: typeof d.calls_error === 'number' ? d.calls_error : 0,
        billable_calls: typeof d.billable_calls === 'number' ? d.billable_calls : 0,
        latency_sum_ms: typeof d.latency_sum_ms === 'number' ? d.latency_sum_ms : 0,
        latency_max_ms: typeof d.latency_max_ms === 'number' ? d.latency_max_ms : 0,
        waf_blocks_403: typeof d.waf_blocks_403 === 'number' ? d.waf_blocks_403 : 0,
        rate_limits_429: typeof d.rate_limits_429 === 'number' ? d.rate_limits_429 : 0,
        captcha_blocks: typeof d.captcha_blocks === 'number' ? d.captcha_blocks : 0,
        circuit_breaker_skips:
          typeof d.circuit_breaker_skips === 'number' ? d.circuit_breaker_skips : 0,
        proxy_fallback_calls:
          typeof d.proxy_fallback_calls === 'number' ? d.proxy_fallback_calls : 0,
        proxy_fallback_ok: typeof d.proxy_fallback_ok === 'number' ? d.proxy_fallback_ok : 0,
        cache_hits_saved: typeof d.cache_hits_saved === 'number' ? d.cache_hits_saved : 0,
        last_call_at: typeof d.last_call_at === 'string' ? d.last_call_at : null,
        last_ok_at: typeof d.last_ok_at === 'string' ? d.last_ok_at : null,
        last_error_at: typeof d.last_error_at === 'string' ? d.last_error_at : null,
        recent_errors: Array.isArray(d.recent_errors)
          ? (d.recent_errors as ExternalApiErrorSample[])
          : [],
        updated_at: typeof d.updated_at === 'string' ? d.updated_at : new Date().toISOString(),
      };
    });
  }
}

export class InMemoryApiTelemetryStore implements ApiTelemetryStore {
  readonly docs = new Map<string, ApiTelemetryDailyDoc>();

  async flushBuckets(buckets: ReadonlyArray<PendingTelemetryBucket>): Promise<void> {
    const nowIso = new Date().toISOString();
    for (const bucket of buckets) {
      const prev = this.docs.get(bucket.docId);
      const mergedErrors = [...bucket.recentErrors, ...(prev?.recent_errors ?? [])]
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, MAX_RECENT_ERRORS_PER_DOC);
      this.docs.set(bucket.docId, {
        id: bucket.docId,
        date_key: bucket.dateKey,
        provider: bucket.provider,
        calls_total: (prev?.calls_total ?? 0) + bucket.callsTotal,
        calls_ok: (prev?.calls_ok ?? 0) + bucket.callsOk,
        calls_error: (prev?.calls_error ?? 0) + bucket.callsError,
        billable_calls: (prev?.billable_calls ?? 0) + bucket.billableCalls,
        latency_sum_ms: (prev?.latency_sum_ms ?? 0) + bucket.latencySumMs,
        latency_max_ms: Math.max(prev?.latency_max_ms ?? 0, bucket.latencyMaxMs),
        waf_blocks_403: (prev?.waf_blocks_403 ?? 0) + bucket.wafBlocks403,
        rate_limits_429: (prev?.rate_limits_429 ?? 0) + bucket.rateLimits429,
        captcha_blocks: (prev?.captcha_blocks ?? 0) + bucket.captchaBlocks,
        circuit_breaker_skips: (prev?.circuit_breaker_skips ?? 0) + bucket.circuitBreakerSkips,
        proxy_fallback_calls: (prev?.proxy_fallback_calls ?? 0) + bucket.proxyFallbackCalls,
        proxy_fallback_ok: (prev?.proxy_fallback_ok ?? 0) + bucket.proxyFallbackOk,
        cache_hits_saved: (prev?.cache_hits_saved ?? 0) + bucket.cacheHitsSaved,
        last_call_at: bucket.lastCallAt,
        last_ok_at: bucket.lastOkAt ?? prev?.last_ok_at ?? null,
        last_error_at: bucket.lastErrorAt ?? prev?.last_error_at ?? null,
        recent_errors: mergedErrors,
        updated_at: nowIso,
      });
    }
  }

  async listDailyDocsSince(minDateKey: string): Promise<ApiTelemetryDailyDoc[]> {
    return Array.from(this.docs.values()).filter((d) => d.date_key >= minDateKey);
  }
}

const pendingBuckets = new Map<string, PendingTelemetryBucket>();
let pendingEventsCount = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushInFlight = false;
let activeStore: ApiTelemetryStore | null = null;
let cachedReport: { expiresAt: number; payload: IntegrationsHealthReport } | null = null;

function getDefaultStore(): ApiTelemetryStore {
  if (!activeStore) {
    activeStore = new FirestoreApiTelemetryStore();
  }
  return activeStore;
}

export function setApiTelemetryStoreForTests(store: ApiTelemetryStore | null): void {
  activeStore = store;
  pendingBuckets.clear();
  pendingEventsCount = 0;
  cachedReport = null;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

export function invalidateIntegrationsHealthCache(): void {
  cachedReport = null;
}

function getOrCreatePendingBucket(
  provider: ExternalApiProviderId,
  atDate: Date,
): PendingTelemetryBucket {
  const atIso = atDate.toISOString();
  const dateKey = toUtcDateKey(atDate);
  const docId = `${dateKey}__${provider}`;
  let bucket = pendingBuckets.get(docId);
  if (!bucket) {
    bucket = {
      docId,
      dateKey,
      provider,
      callsTotal: 0,
      callsOk: 0,
      callsError: 0,
      billableCalls: 0,
      latencySumMs: 0,
      latencyMaxMs: 0,
      wafBlocks403: 0,
      rateLimits429: 0,
      captchaBlocks: 0,
      circuitBreakerSkips: 0,
      proxyFallbackCalls: 0,
      proxyFallbackOk: 0,
      cacheHitsSaved: 0,
      lastCallAt: atIso,
      lastOkAt: null,
      lastErrorAt: null,
      recentErrors: [],
    };
    pendingBuckets.set(docId, bucket);
  }
  return bucket;
}

function scheduleTelemetryFlush(): void {
  pendingEventsCount += 1;
  cachedReport = null;

  if (pendingEventsCount >= FLUSH_EVENT_THRESHOLD) {
    void flushApiTelemetryNow();
  } else if (!flushTimer && process.env.NODE_ENV !== 'test') {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushApiTelemetryNow();
    }, FLUSH_INTERVAL_MS);
    if (typeof flushTimer.unref === 'function') {
      flushTimer.unref();
    }
  }
}

/**
 * Contabiliza economia de chamada externa via cache (ex.: `market_price_cache`,
 * micro-cache em memória ou in-flight coalescing) sem inflar `calls_total`.
 */
export function recordExternalApiCacheHitSaved(
  provider: ExternalApiProviderId,
  count = 1,
  at: Date = new Date(),
): void {
  try {
    const safeCount = Math.max(1, Math.round(count));
    const bucket = getOrCreatePendingBucket(provider, at);
    bucket.cacheHitsSaved += safeCount;
    scheduleTelemetryFlush();
  } catch {
    // Telemetria nunca pode derrubar o fluxo principal
  }
}

/**
 * Registra uma chamada a uma API externa no buffer em memória e agenda flush
 * agregado para o Firestore (`api_telemetry_daily`). Nunca lança exceção nem bloqueia.
 */
export function recordExternalApiCall(input: RecordExternalApiCallInput): void {
  try {
    const atDate = input.at ?? new Date();
    const atIso = atDate.toISOString();
    const safeLatency = Math.max(0, Math.round(Number.isFinite(input.latencyMs) ? input.latencyMs : 0));
    const billable = Math.max(0, Math.round(input.billableUnits ?? 0));
    const cacheHitsSaved = Math.max(0, Math.round(input.cacheHitsSaved ?? 0));

    const bucket = getOrCreatePendingBucket(input.provider, atDate);

    bucket.callsTotal += 1;
    if (input.ok) {
      bucket.callsOk += 1;
      bucket.lastOkAt = atIso;
    } else {
      bucket.callsError += 1;
      bucket.lastErrorAt = atIso;
      const safeUrl = sanitizeUrlForDiagnostics(input.url);
      const safeCauseCode =
        typeof input.causeCode === 'string' && input.causeCode.trim().length > 0
          ? input.causeCode.trim().slice(0, 64)
          : null;
      const safeCauseErrno =
        typeof input.causeErrno === 'number' && Number.isFinite(input.causeErrno)
          ? input.causeErrno
          : typeof input.causeErrno === 'string' && input.causeErrno.trim().length > 0
            ? input.causeErrno.trim().slice(0, 32)
            : null;
      const safeCauseSyscall =
        typeof input.causeSyscall === 'string' && input.causeSyscall.trim().length > 0
          ? input.causeSyscall.trim().slice(0, 48)
          : null;
      const safeCauseMessage =
        typeof input.causeMessage === 'string' && input.causeMessage.trim().length > 0
          ? sanitizeTelemetryErrorMessage(input.causeMessage)
          : null;

      const sample: ExternalApiErrorSample = {
        at: atIso,
        provider: input.provider,
        operation: input.operation.slice(0, 64),
        http_status: typeof input.httpStatus === 'number' ? input.httpStatus : null,
        error_code: (input.errorCode ?? 'EXTERNAL_API_ERROR').slice(0, 64),
        message: sanitizeTelemetryErrorMessage(input.errorMessage),
        latency_ms: safeLatency,
        ...(safeUrl ? { url: safeUrl.slice(0, 300) } : {}),
        ...(safeCauseCode !== null ? { cause_code: safeCauseCode } : {}),
        ...(safeCauseErrno !== null ? { cause_errno: safeCauseErrno } : {}),
        ...(safeCauseSyscall !== null ? { cause_syscall: safeCauseSyscall } : {}),
        ...(safeCauseMessage !== null ? { cause_message: safeCauseMessage } : {}),
      };

      bucket.recentErrors.unshift(sample);
      if (bucket.recentErrors.length > MAX_RECENT_ERRORS_PER_DOC) {
        bucket.recentErrors.length = MAX_RECENT_ERRORS_PER_DOC;
      }
    }

    // Classificação automática de bloqueios WAF / 429 / CAPTCHA / Circuit / Proxy
    const wafKind = input.wafBlockKind;
    if (wafKind === 'waf_403' || wafKind === 'waf_challenge' || (!wafKind && input.httpStatus === 403)) {
      bucket.wafBlocks403 += 1;
    }
    if (wafKind === 'rate_limit_429' || (!wafKind && input.httpStatus === 429)) {
      bucket.rateLimits429 += 1;
    }
    if (
      wafKind === 'captcha' ||
      (!wafKind && typeof input.errorMessage === 'string' && /captcha/i.test(input.errorMessage))
    ) {
      bucket.captchaBlocks += 1;
    }
    if (input.circuitBreakerSkipped === true) {
      bucket.circuitBreakerSkips += 1;
    }
    if (input.usedProxy === true) {
      bucket.proxyFallbackCalls += 1;
      if (input.ok) {
        bucket.proxyFallbackOk += 1;
      }
    }
    if (cacheHitsSaved > 0) {
      bucket.cacheHitsSaved += cacheHitsSaved;
    }

    bucket.billableCalls += billable;
    bucket.latencySumMs += safeLatency;
    bucket.latencyMaxMs = Math.max(bucket.latencyMaxMs, safeLatency);
    bucket.lastCallAt = atIso;

    scheduleTelemetryFlush();
  } catch {
    // Telemetria jamais derruba o fluxo principal
  }
}

export async function flushApiTelemetryNow(storeOverride?: ApiTelemetryStore): Promise<number> {
  if (flushInFlight || pendingBuckets.size === 0) return 0;
  flushInFlight = true;
  const snapshot = Array.from(pendingBuckets.values());
  pendingBuckets.clear();
  pendingEventsCount = 0;

  try {
    const store = storeOverride ?? getDefaultStore();
    await store.flushBuckets(snapshot);
    return snapshot.length;
  } catch {
    // Em falha transitória, descarta suavemente para não vazar memória nem travar requisições
    return 0;
  } finally {
    flushInFlight = false;
  }
}

function getProviderConfigState(
  providerId: ExternalApiProviderId,
  envSource: NodeJS.ProcessEnv,
): { configured: boolean; missing_env_vars: string[]; quota_hint: string | null } {
  switch (providerId) {
    case 'infosimples': {
      const ok = Boolean((envSource.INFOSIMPLES_TOKEN ?? '').trim());
      return {
        configured: ok,
        missing_env_vars: ok ? [] : ['INFOSIMPLES_TOKEN'],
        quota_hint: 'Cobrança por consulta bem-sucedida (code=200)',
      };
    }
    case 'gemini_ai': {
      const status = getGeminiServerStatus(envSource);
      return {
        configured: status.configured,
        missing_env_vars: status.configured ? [] : ['GEMINI_API_KEY'],
        quota_hint: `Modelo ativo: ${status.model || CURATION_GEMINI_MODEL}`,
      };
    }
    case 'bluesoft_cosmos': {
      const ok = Boolean((envSource.BLUESOFT_COSMOS_TOKEN ?? '').trim());
      return {
        configured: ok,
        missing_env_vars: ok ? [] : ['BLUESOFT_COSMOS_TOKEN'],
        quota_hint: 'Cota diária controlada (Open Food Facts priorizado antes)',
      };
    }
    case 'gmail_nf_inbox': {
      const cfg = resolveNfInboxConfig(envSource);
      return {
        configured: cfg.configured,
        missing_env_vars: cfg.missingEnvVars,
        quota_hint: `Caixa ${cfg.inboxEmail} · até ${cfg.maxMessagesPerPoll} e-mails/poll`,
      };
    }
    case 'sefaz_sp_free':
      return {
        configured: true,
        missing_env_vars: [],
        quota_hint: 'Gratuito (fallback automático para Infosimples se bloqueado)',
      };
    case 'open_food_facts':
      return {
        configured: true,
        missing_env_vars: [],
        quota_hint: 'Gratuito (base aberta comunitária)',
      };
    default:
      return {
        configured: true,
        missing_env_vars: [],
        quota_hint: 'Catálogo público da rede parceira',
      };
  }
}

function computeSuccessRate(ok: number, total: number): number | null {
  if (total <= 0) return null;
  return Math.round((ok / total) * 1000) / 10;
}

export async function buildIntegrationsHealthReport(options?: {
  force?: boolean;
  store?: ApiTelemetryStore;
  envSource?: NodeJS.ProcessEnv;
  now?: Date;
}): Promise<IntegrationsHealthReport> {
  const now = options?.now ?? new Date();
  if (!options?.force && cachedReport && cachedReport.expiresAt > now.getTime()) {
    return { ...cachedReport.payload, cached: true };
  }

  const envSource = options?.envSource ?? process.env;
  const store = options?.store ?? getDefaultStore();
  const todayKey = toUtcDateKey(now);
  const monthPrefix = todayKey.slice(0, 7);
  const sevenDaysAgo = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
  const sevenDaysKey = toUtcDateKey(sevenDaysAgo);
  const monthStartKey = `${monthPrefix}-01`;
  const minDateKey = sevenDaysKey < monthStartKey ? sevenDaysKey : monthStartKey;

  const persistedDocs = await store.listDailyDocsSince(minDateKey).catch(() => []);

  // Combina docs persistidos + delta em memória ainda não salvo
  const mergedByDocId = new Map<string, ApiTelemetryDailyDoc>();
  for (const doc of persistedDocs) {
    mergedByDocId.set(doc.id, { ...doc, recent_errors: [...doc.recent_errors] });
  }
  for (const pending of pendingBuckets.values()) {
    const prev = mergedByDocId.get(pending.docId);
    const mergedErrors = [...pending.recentErrors, ...(prev?.recent_errors ?? [])]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, MAX_RECENT_ERRORS_PER_DOC);
    mergedByDocId.set(pending.docId, {
      id: pending.docId,
      date_key: pending.dateKey,
      provider: pending.provider,
      calls_total: (prev?.calls_total ?? 0) + pending.callsTotal,
      calls_ok: (prev?.calls_ok ?? 0) + pending.callsOk,
      calls_error: (prev?.calls_error ?? 0) + pending.callsError,
      billable_calls: (prev?.billable_calls ?? 0) + pending.billableCalls,
      latency_sum_ms: (prev?.latency_sum_ms ?? 0) + pending.latencySumMs,
      latency_max_ms: Math.max(prev?.latency_max_ms ?? 0, pending.latencyMaxMs),
      waf_blocks_403: (prev?.waf_blocks_403 ?? 0) + pending.wafBlocks403,
      rate_limits_429: (prev?.rate_limits_429 ?? 0) + pending.rateLimits429,
      captcha_blocks: (prev?.captcha_blocks ?? 0) + pending.captchaBlocks,
      circuit_breaker_skips: (prev?.circuit_breaker_skips ?? 0) + pending.circuitBreakerSkips,
      proxy_fallback_calls: (prev?.proxy_fallback_calls ?? 0) + pending.proxyFallbackCalls,
      proxy_fallback_ok: (prev?.proxy_fallback_ok ?? 0) + pending.proxyFallbackOk,
      cache_hits_saved: (prev?.cache_hits_saved ?? 0) + pending.cacheHitsSaved,
      last_call_at: pending.lastCallAt,
      last_ok_at: pending.lastOkAt ?? prev?.last_ok_at ?? null,
      last_error_at: pending.lastErrorAt ?? prev?.last_error_at ?? null,
      recent_errors: mergedErrors,
      updated_at: now.toISOString(),
    });
  }

  const allDocs = Array.from(mergedByDocId.values());
  const allRecentErrors: ExternalApiErrorSample[] = [];
  const providers: ProviderHealthSummary[] = [];
  const circuitSnapshots = getAllCircuitBreakerSnapshots(now.getTime());
  const proxyRuntime = getRetailerProxyRuntimeConfig(envSource, now.getTime());
  const resilientProviderSet = new Set<string>(RESILIENT_PROVIDER_IDS);

  for (const meta of EXTERNAL_API_PROVIDERS) {
    if (meta.category === 'retail_network') {
      const registeredNet = getRetailNetworkMetadata(meta.id);
      if (registeredNet && !isRetailNetworkEnabled(registeredNet, { envSource })) {
        continue;
      }
    }
    const cfg = getProviderConfigState(meta.id, envSource);
    const docsForProvider = allDocs.filter((d) => d.provider === meta.id);

    let todayTotal = 0;
    let todayOk = 0;
    let todayErr = 0;
    let todayBillable = 0;
    let todayLatSum = 0;
    let todayLatMax = 0;
    let todayWaf403 = 0;
    let todayRate429 = 0;
    let todayCaptcha = 0;
    let todayCircuitSkips = 0;
    let todayProxyCalls = 0;
    let todayProxyOk = 0;
    let todayCacheHits = 0;

    let d7Total = 0;
    let d7Ok = 0;
    let d7Err = 0;
    let d7Billable = 0;
    let d7LatSum = 0;
    let d7Waf403 = 0;
    let d7Rate429 = 0;
    let d7Captcha = 0;
    let d7CircuitSkips = 0;
    let d7ProxyCalls = 0;
    let d7ProxyOk = 0;
    let d7CacheHits = 0;

    let monthBillable = 0;
    let lastCallAt: string | null = null;
    let lastOkAt: string | null = null;
    let lastErrorAt: string | null = null;
    const providerErrors: ExternalApiErrorSample[] = [];

    for (const d of docsForProvider) {
      if (d.date_key === todayKey) {
        todayTotal += d.calls_total;
        todayOk += d.calls_ok;
        todayErr += d.calls_error;
        todayBillable += d.billable_calls;
        todayLatSum += d.latency_sum_ms;
        todayLatMax = Math.max(todayLatMax, d.latency_max_ms);
        todayWaf403 += d.waf_blocks_403 ?? 0;
        todayRate429 += d.rate_limits_429 ?? 0;
        todayCaptcha += d.captcha_blocks ?? 0;
        todayCircuitSkips += d.circuit_breaker_skips ?? 0;
        todayProxyCalls += d.proxy_fallback_calls ?? 0;
        todayProxyOk += d.proxy_fallback_ok ?? 0;
        todayCacheHits += d.cache_hits_saved ?? 0;
      }
      if (d.date_key >= sevenDaysKey) {
        d7Total += d.calls_total;
        d7Ok += d.calls_ok;
        d7Err += d.calls_error;
        d7Billable += d.billable_calls;
        d7LatSum += d.latency_sum_ms;
        d7Waf403 += d.waf_blocks_403 ?? 0;
        d7Rate429 += d.rate_limits_429 ?? 0;
        d7Captcha += d.captcha_blocks ?? 0;
        d7CircuitSkips += d.circuit_breaker_skips ?? 0;
        d7ProxyCalls += d.proxy_fallback_calls ?? 0;
        d7ProxyOk += d.proxy_fallback_ok ?? 0;
        d7CacheHits += d.cache_hits_saved ?? 0;
      }
      if (d.date_key.startsWith(monthPrefix)) {
        monthBillable += d.billable_calls;
      }
      if (d.last_call_at && (!lastCallAt || d.last_call_at > lastCallAt)) {
        lastCallAt = d.last_call_at;
      }
      if (d.last_ok_at && (!lastOkAt || d.last_ok_at > lastOkAt)) {
        lastOkAt = d.last_ok_at;
      }
      if (d.last_error_at && (!lastErrorAt || d.last_error_at > lastErrorAt)) {
        lastErrorAt = d.last_error_at;
      }
      for (const e of d.recent_errors) {
        providerErrors.push(e);
        allRecentErrors.push(e);
      }
    }

    providerErrors.sort((a, b) => b.at.localeCompare(a.at));
    const trimmedErrors = providerErrors.slice(0, MAX_RECENT_ERRORS_PER_DOC);
    const todaySuccessRate = computeSuccessRate(todayOk, todayTotal);
    const d7SuccessRate = computeSuccessRate(d7Ok, d7Total);
    const circuitSnap: ProviderCircuitSnapshot | null = resilientProviderSet.has(meta.id)
      ? circuitSnapshots[meta.id as ResilientHttpProviderId]
      : null;

    let status: ProviderHealthSummary['status'];
    let statusLabel: string;
    if (!cfg.configured) {
      status = 'not_configured';
      statusLabel = 'Não configurado';
    } else if (
      circuitSnap?.state === 'open' ||
      (todayTotal > 0 && (todaySuccessRate ?? 100) < 80) ||
      (lastErrorAt && (!lastOkAt || lastErrorAt > lastOkAt) && todayErr >= 2)
    ) {
      status = 'degraded';
      statusLabel = circuitSnap?.state === 'open' ? 'Circuit Aberto (WAF)' : 'Degradado';
    } else if (todayTotal === 0 && d7Total === 0) {
      status = 'idle';
      statusLabel = 'Pronto (sem chamadas recentes)';
    } else {
      status = 'online';
      statusLabel = 'Saudável';
    }

    providers.push({
      id: meta.id,
      name: meta.name,
      category: meta.category,
      protocol: meta.protocol,
      billing_mode: meta.billing_mode,
      description: meta.description,
      configured: cfg.configured,
      missing_env_vars: cfg.missing_env_vars,
      status,
      status_label: statusLabel,
      today: {
        calls_total: todayTotal,
        calls_ok: todayOk,
        calls_error: todayErr,
        success_rate_percent: todaySuccessRate,
        avg_latency_ms: todayTotal > 0 ? Math.round(todayLatSum / todayTotal) : null,
        max_latency_ms: todayTotal > 0 ? todayLatMax : null,
        billable_calls: todayBillable,
        waf_blocks_403: todayWaf403,
        rate_limits_429: todayRate429,
        captcha_blocks: todayCaptcha,
        circuit_breaker_skips: todayCircuitSkips,
        proxy_fallback_calls: todayProxyCalls,
        proxy_fallback_ok: todayProxyOk,
        cache_hits_saved: todayCacheHits,
      },
      last_7d: {
        calls_total: d7Total,
        calls_ok: d7Ok,
        calls_error: d7Err,
        success_rate_percent: d7SuccessRate,
        avg_latency_ms: d7Total > 0 ? Math.round(d7LatSum / d7Total) : null,
        billable_calls: d7Billable,
        waf_blocks_403: d7Waf403,
        rate_limits_429: d7Rate429,
        captcha_blocks: d7Captcha,
        circuit_breaker_skips: d7CircuitSkips,
        proxy_fallback_calls: d7ProxyCalls,
        proxy_fallback_ok: d7ProxyOk,
        cache_hits_saved: d7CacheHits,
      },
      circuit_breaker: circuitSnap,
      month_billable_calls: monthBillable,
      quota_hint: cfg.quota_hint,
      last_call_at: lastCallAt,
      last_ok_at: lastOkAt,
      last_error_at: lastErrorAt,
      last_error_summary: trimmedErrors[0]?.message ?? null,
      recent_errors: trimmedErrors,
    });
  }

  allRecentErrors.sort((a, b) => b.at.localeCompare(a.at));

  const callsTodayTotal = providers.reduce((acc, p) => acc + p.today.calls_total, 0);
  const okTodayTotal = providers.reduce((acc, p) => acc + p.today.calls_ok, 0);
  const errorsTodayTotal = providers.reduce((acc, p) => acc + p.today.calls_error, 0);
  const wafBlocksTodayTotal = providers.reduce((acc, p) => acc + p.today.waf_blocks_403, 0);
  const rateLimitsTodayTotal = providers.reduce((acc, p) => acc + p.today.rate_limits_429, 0);
  const captchaBlocksTodayTotal = providers.reduce((acc, p) => acc + p.today.captcha_blocks, 0);
  const circuitOpenCount = providers.filter((p) => p.circuit_breaker?.state === 'open').length;
  const proxyFallbackTodayCalls = providers.reduce((acc, p) => acc + p.today.proxy_fallback_calls, 0);
  const proxyFallbackTodayOk = providers.reduce((acc, p) => acc + p.today.proxy_fallback_ok, 0);
  const cacheHitsTodaySaved = providers.reduce((acc, p) => acc + p.today.cache_hits_saved, 0);
  const infosimples = providers.find((p) => p.id === 'infosimples');
  const bluesoft = providers.find((p) => p.id === 'bluesoft_cosmos');
  const gemini = providers.find((p) => p.id === 'gemini_ai');

  const report: IntegrationsHealthReport = {
    ok: true,
    generated_at: now.toISOString(),
    cached: false,
    proxy_fallback: proxyRuntime,
    summary: {
      total_providers: providers.length,
      configured_count: providers.filter((p) => p.configured).length,
      online_or_idle_count: providers.filter((p) => p.status === 'online' || p.status === 'idle').length,
      degraded_count: providers.filter((p) => p.status === 'degraded').length,
      not_configured_count: providers.filter((p) => p.status === 'not_configured').length,
      calls_today_total: callsTodayTotal,
      errors_today_total: errorsTodayTotal,
      overall_success_rate_today: computeSuccessRate(okTodayTotal, callsTodayTotal),
      infosimples_month_credits_used: infosimples?.month_billable_calls ?? 0,
      bluesoft_today_calls: bluesoft?.today.calls_total ?? 0,
      gemini_today_calls: gemini?.today.calls_total ?? 0,
      waf_blocks_today_total: wafBlocksTodayTotal,
      rate_limits_today_total: rateLimitsTodayTotal,
      captcha_blocks_today_total: captchaBlocksTodayTotal,
      circuit_open_count: circuitOpenCount,
      proxy_fallback_today_calls: proxyFallbackTodayCalls,
      proxy_fallback_today_ok: proxyFallbackTodayOk,
      cache_hits_today_saved: cacheHitsTodaySaved,
    },
    providers,
    recent_errors: allRecentErrors.slice(0, 40),
  };

  cachedReport = {
    expiresAt: now.getTime() + REPORT_CACHE_TTL_MS,
    payload: report,
  };

  return report;
}

/**
 * Executa teste de conectividade sob demanda para um provedor específico,
 * sem queimar créditos pagos (ex.: Infosimples valida token + reachability sem enviar NFC-e real).
 */
export async function pingExternalApiProvider(
  providerId: ExternalApiProviderId,
  options?: {
    envSource?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
  },
): Promise<ProviderPingResult> {
  const envSource = options?.envSource ?? process.env;
  const fetchFn = options?.fetchFn ?? fetch;
  const startedAt = Date.now();
  const checkedAt = new Date().toISOString();
  const cfg = getProviderConfigState(providerId, envSource);

  if (!cfg.configured) {
    return {
      ok: false,
      provider: providerId,
      status: 'not_configured',
      http_status: null,
      latency_ms: 0,
      message: `Variáveis ausentes no servidor: ${cfg.missing_env_vars.join(', ')}.`,
      checked_at: checkedAt,
    };
  }

  if (providerId === 'bluesoft_cosmos') {
    const ping = await pingBluesoftApi({
      token: envSource.BLUESOFT_COSMOS_TOKEN,
      fetchFn,
    });
    recordExternalApiCall({
      provider: 'bluesoft_cosmos',
      operation: 'admin_ping',
      ok: ping.ok,
      httpStatus: ping.http_status ?? null,
      latencyMs: ping.latency_ms,
      errorCode: ping.ok ? null : ping.status.toUpperCase(),
      errorMessage: ping.ok ? null : ping.message,
    });
    return {
      ok: ping.ok,
      provider: providerId,
      status: ping.ok ? 'online' : 'degraded',
      http_status: ping.http_status ?? null,
      latency_ms: ping.latency_ms,
      message: ping.message,
      checked_at: checkedAt,
    };
  }

  if (providerId === 'gemini_ai') {
    const geminiStatus = getGeminiServerStatus(envSource);
    return {
      ok: geminiStatus.configured,
      provider: providerId,
      status: geminiStatus.configured ? 'online' : 'not_configured',
      http_status: geminiStatus.configured ? 200 : null,
      latency_ms: Math.max(1, Date.now() - startedAt),
      message: geminiStatus.configured
        ? `Credencial configurada (${geminiStatus.mode_label}) para ${geminiStatus.model}.`
        : 'Chave Gemini ausente no servidor.',
      checked_at: checkedAt,
    };
  }

  if (providerId === 'infosimples') {
    // Valida conectividade sem enviar chave NFC-e real (custo zero de créditos)
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetchFn('https://api.infosimples.com/api/v2/consultas/sefaz/sp/nfce', {
        method: 'HEAD',
        signal: controller.signal,
      });
      const latencyMs = Math.max(1, Date.now() - startedAt);
      const reachable = res.status > 0 && res.status < 500;
      return {
        ok: reachable,
        provider: providerId,
        status: reachable ? 'online' : 'degraded',
        http_status: res.status,
        latency_ms: latencyMs,
        message: reachable
          ? 'Token configurado e endpoint Infosimples acessível (ping sem consumo de crédito).'
          : `Endpoint Infosimples retornou HTTP ${res.status}.`,
        checked_at: checkedAt,
      };
    } catch (err) {
      return {
        ok: false,
        provider: providerId,
        status: 'degraded',
        http_status: null,
        latency_ms: Math.max(1, Date.now() - startedAt),
        message: sanitizeTelemetryErrorMessage(err),
        checked_at: checkedAt,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  const meta = EXTERNAL_API_PROVIDERS.find((p) => p.id === providerId);
  const url = meta?.ping_endpoint;
  if (!url) {
    return {
      ok: true,
      provider: providerId,
      status: 'online',
      http_status: 200,
      latency_ms: 1,
      message: 'Configuração ativa no servidor.',
      checked_at: checkedAt,
    };
  }

  const resilientProviderSet = new Set<string>(RESILIENT_PROVIDER_IDS);
  if (resilientProviderSet.has(providerId)) {
    const resilientProvider = providerId as ResilientHttpProviderId;
    const refererByProvider: Partial<Record<ResilientHttpProviderId, { referer: string; origin?: string }>> = {
      paodeacucar: {
        referer: 'https://www.paodeacucar.com/',
        origin: 'https://www.paodeacucar.com',
      },
      mambo: {
        referer: 'https://www.mambo.com.br/',
        origin: 'https://www.mambo.com.br',
      },
      stmarche: {
        referer: 'https://www.marche.com.br/',
        origin: 'https://www.marche.com.br',
      },
      naturaldaterra: {
        referer: 'https://www.naturaldaterra.com.br/',
        origin: 'https://www.naturaldaterra.com.br',
      },
      oba: {
        referer: 'https://www.obahortifruti.com.br/',
        origin: 'https://www.obahortifruti.com.br',
      },
      sefaz_sp_free: {
        referer: 'https://www.nfce.fazenda.sp.gov.br/',
      },
    };
    const hostHints = refererByProvider[resilientProvider];
    const acceptKind =
      resilientProvider === 'paodeacucar' ||
      resilientProvider === 'mambo' ||
      resilientProvider === 'stmarche' ||
      resilientProvider === 'naturaldaterra' ||
      resilientProvider === 'oba'
        ? 'json'
        : 'ping';

    const isGpaSearchPost = resilientProvider === 'paodeacucar';
    const res = await resilientRetailFetch({
      provider: resilientProvider,
      url,
      method: isGpaSearchPost ? 'POST' : 'GET',
      ...(isGpaSearchPost
        ? {
            body: {
              terms: 'leite',
              page: 1,
              resultsPerPage: 1,
              storeId: 461,
              sortBy: 'relevance',
              department: 'ecom',
              customerPlus: true,
              partner: 'linx',
            },
            extraHeaders: { 'Content-Type': 'application/json' },
          }
        : {}),
      acceptKind,
      referer: hostHints?.referer,
      origin: hostHints?.origin,
      timeoutMs: 6000,
      maxBytes: 512 * 1024,
      allowProxyFallback: resilientProvider !== 'sefaz_sp_free',
      fetchFn: options?.fetchFn,
      envSource,
    });

    const latencyMs = Math.max(1, res.latencyMs || Date.now() - startedAt);
    const ok = res.ok && res.status !== null && res.status >= 200 && res.status < 400;

    recordExternalApiCall({
      provider: providerId,
      operation: 'admin_ping',
      ok,
      httpStatus: res.status,
      latencyMs,
      errorCode: ok ? null : (res.errorCode ?? (res.status ? `HTTP_${res.status}` : 'PING_NETWORK_ERROR')),
      errorMessage: ok
        ? null
        : (res.errorMessage ?? (res.status ? `Endpoint retornou HTTP ${res.status}` : 'Falha na chamada externa.')),
      wafBlockKind: res.wafBlockKind,
      circuitBreakerSkipped: res.circuitBreakerSkipped,
      usedProxy: res.usedProxy,
    });

    return {
      ok,
      provider: providerId,
      status: ok ? 'online' : 'degraded',
      http_status: res.status,
      latency_ms: latencyMs,
      message: ok
        ? `Endpoint respondeu HTTP ${res.status} em ${latencyMs}ms${res.usedProxy ? ' (via proxy fallback)' : ''}.`
        : (res.errorMessage ??
            (res.status ? `Endpoint retornou HTTP ${res.status}.` : 'Falha na chamada externa.')),
      checked_at: checkedAt,
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    let referer: string | undefined;
    try {
      referer = `${new URL(url).origin}/`;
    } catch {
      referer = undefined;
    }
    const cleanHeaders = buildCleanBrowserHeaders({
      acceptKind: 'ping',
      referer,
    });
    const res = await fetchFn(url, {
      method: providerId === 'gmail_nf_inbox' ? 'HEAD' : 'GET',
      headers: cleanHeaders,
      signal: controller.signal,
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const ok = providerId === 'gmail_nf_inbox' ? res.status < 500 : res.status >= 200 && res.status < 400;
    recordExternalApiCall({
      provider: providerId,
      operation: 'admin_ping',
      ok,
      httpStatus: res.status,
      latencyMs,
      errorCode: ok ? null : `HTTP_${res.status}`,
      errorMessage: ok ? null : `Endpoint retornou HTTP ${res.status}`,
    });
    return {
      ok,
      provider: providerId,
      status: ok ? 'online' : 'degraded',
      http_status: res.status,
      latency_ms: latencyMs,
      message: ok
        ? `Endpoint respondeu HTTP ${res.status} em ${latencyMs}ms.`
        : `Endpoint retornou HTTP ${res.status}.`,
      checked_at: checkedAt,
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const safeMsg = sanitizeTelemetryErrorMessage(err);
    recordExternalApiCall({
      provider: providerId,
      operation: 'admin_ping',
      ok: false,
      httpStatus: null,
      latencyMs,
      errorCode: 'PING_NETWORK_ERROR',
      errorMessage: safeMsg,
    });
    return {
      ok: false,
      provider: providerId,
      status: 'degraded',
      http_status: null,
      latency_ms: latencyMs,
      message: safeMsg,
      checked_at: checkedAt,
    };
  } finally {
    clearTimeout(timeout);
  }
}
