import {
  buildSefazEntryUrl,
  detectProdutosServicosTabAction,
  detectSefazPortalFromAccessKey,
  detectVisualizarEmAbasAction,
  extractEmissionDateFromSefazHtml,
  extractHiddenFormFields,
  extractValidAccessKey44,
  extractYearMonthFromAccessKey44,
  parseSefazEmissionDateValue,
  parseSefazTabbedProductsHtml,
  parseSefazXmlProducts,
  resolveValidatedNfceEmissionDate,
  validateSefazUrl,
  type ParsedSefazReceiptDetails,
  type SefazFetchLike,
  type SefazFiscalItem,
} from './sefazFiscalDetailsService.ts';
import {
  extractStrictDeduplicationGtin,
  normalizeCompactDescription,
} from './catalogDeduplicationService.ts';
import {
  buildCleanBrowserHeaders,
  checkCircuitAllowsDirectCall,
  detectWafOrCaptchaResponse,
  recordProviderDirectBlock,
  recordProviderDirectSuccess,
} from './retailHttpClient.ts';

export {
  buildSefazEntryUrl,
  detectProdutosServicosTabAction,
  detectSefazPortalFromAccessKey,
  detectVisualizarEmAbasAction,
  extractEmissionDateFromSefazHtml,
  extractHiddenFormFields,
  extractValidAccessKey44,
  extractYearMonthFromAccessKey44,
  parseSefazEmissionDateValue,
  parseSefazTabbedProductsHtml,
  parseSefazXmlProducts,
  resolveValidatedNfceEmissionDate,
  validateSefazUrl,
  type ParsedSefazReceiptDetails,
  type SefazFetchLike,
  type SefazFiscalItem,
};

export const DEFAULT_HTTP_SEFAZ_TIMEOUT_MS = 20_000;
export const DEFAULT_HEADLESS_SEFAZ_TIMEOUT_MS = DEFAULT_HTTP_SEFAZ_TIMEOUT_MS;

const MAX_SEFAZ_REDIRECT_HOPS = 6;
const MAX_SEFAZ_HTML_BYTES = 2 * 1024 * 1024; // 2 MB

const ASPNET_CRITICAL_STATE_FIELDS = [
  '__VIEWSTATE',
  '__VIEWSTATEGENERATOR',
  '__EVENTVALIDATION',
  '__VIEWSTATEENCRYPTED',
  '__PREVIOUSPAGE',
  '__EVENTTARGET',
  '__EVENTARGUMENT',
] as const;

export interface HeadlessSefazExtractionParams {
  accessKey?: string | null;
  qrUrl?: string | null;
  timeoutMs?: number;
}

export type HttpSefazExtractionParams = HeadlessSefazExtractionParams;

export type HeadlessSefazFailureCategory =
  | 'none'
  | 'captcha'
  | 'blocked'
  | 'timeout'
  | 'unavailable_browser'
  | 'disallowed_url'
  | 'empty'
  | 'error';

export interface HeadlessSefazExtractionResult {
  ok: boolean;
  fallbackUsed: boolean;
  unavailableBrowser: boolean;
  failureCategory?: HeadlessSefazFailureCategory;
  httpStatus?: number | null;
  reason: string | null;
  accessKey: string | null;
  portal: 'sefaz_sp' | 'svrs' | 'other_sefaz' | null;
  sourceMode: 'tabbed_html' | 'xml' | 'danfe_resumido_fallback' | null;
  navigatedToTabs: boolean;
  emitterCnpj: string | null;
  emitterName: string | null;
  dataEmissao?: string | null;
  dhEmi?: string | null;
  items: SefazFiscalItem[];
  allItems: SefazFiscalItem[];
  discardedBagsCount: number;
  blockedRequestsCount: number;
  cookiesCapturedCount?: number;
  viewStateFieldsSent?: string[];
  stepsTrace: string[];
}

export type HttpSefazExtractionResult = HeadlessSefazExtractionResult;

export interface HttpSefazExtractionDeps {
  fetchFn?: SefazFetchLike;
  logger?: Pick<Console, 'warn' | 'info'>;
}

export type HeadlessSefazExtractionDeps = HttpSefazExtractionDeps;

/**
 * Promove URLs legadas `http://` de QR codes impressos para `https://` somente
 * quando o host pertence estritamente à allowlist oficial SEFAZ/SVRS.
 */
function normalizeAndValidateSefazEntryUrl(rawUrl: string | null | undefined): URL | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const direct = validateSefazUrl(trimmed);
  if (direct) return direct;
  if (/^http:\/\//i.test(trimmed)) {
    return validateSefazUrl(trimmed.replace(/^http:\/\//i, 'https://'));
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

function listCapturedViewStateFields(body?: URLSearchParams): string[] {
  if (!body) return [];
  return ASPNET_CRITICAL_STATE_FIELDS.filter((field) => {
    const val = body.get(field);
    return val !== null && val.length > 0;
  });
}

class SefazHttpTimeoutError extends Error {
  constructor(message = 'Tempo limite excedido na consulta HTTP SEFAZ.') {
    super(message);
    this.name = 'SefazHttpTimeoutError';
  }
}

class SefazDisallowedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SefazDisallowedUrlError';
  }
}

function isTimeoutError(err: unknown): boolean {
  if (err instanceof SefazHttpTimeoutError) return true;
  if (err instanceof Error) {
    return (
      err.name === 'AbortError' ||
      err.name === 'TimeoutError' ||
      /abort|timeout|timed\s*out/i.test(err.message)
    );
  }
  return false;
}

function emptyFallbackResult(params: {
  accessKey: string | null;
  portal: 'sefaz_sp' | 'svrs' | 'other_sefaz' | null;
  failureCategory: HeadlessSefazFailureCategory;
  httpStatus?: number | null;
  reason: string;
  stepsTrace?: string[];
  cookiesCapturedCount?: number;
  viewStateFieldsSent?: string[];
}): HeadlessSefazExtractionResult {
  return {
    ok: false,
    fallbackUsed: true,
    unavailableBrowser: false,
    failureCategory: params.failureCategory,
    httpStatus: params.httpStatus ?? null,
    reason: params.reason,
    accessKey: params.accessKey,
    portal: params.portal,
    sourceMode: null,
    navigatedToTabs: false,
    emitterCnpj: null,
    emitterName: null,
    dataEmissao: null,
    dhEmi: null,
    items: [],
    allItems: [],
    discardedBagsCount: 0,
    blockedRequestsCount: 0,
    cookiesCapturedCount: params.cookiesCapturedCount ?? 0,
    viewStateFieldsSent: params.viewStateFieldsSent ?? [],
    stepsTrace: params.stepsTrace ?? [],
  };
}

/**
 * Detecta desafios de CAPTCHA ou bloqueios WAF/HTTP (403/429/503) em páginas retornadas
 * pelos portais públicos da SEFAZ/SVRS, permitindo fallback gracioso imediato sem interromper
 * o cadastro da compra.
 */
export function detectSefazPageBlockOrCaptcha(
  html: string,
  httpStatus?: number | null,
): { category: 'none' | 'captcha' | 'blocked'; reason: string | null } {
  const unified = detectWafOrCaptchaResponse({
    status: httpStatus ?? null,
    bodyText: html || '',
    acceptKind: 'html',
  });
  if (unified.blocked) {
    if (unified.kind === 'captcha') {
      return {
        category: 'captcha',
        reason:
          'Fallback gracioso: portal SEFAZ exibiu desafio CAPTCHA; mantendo dados do DANFE resumido.',
      };
    }
    return {
      category: 'blocked',
      reason:
        httpStatus === 403 || httpStatus === 429 || httpStatus === 503
          ? `Fallback gracioso: portal SEFAZ retornou HTTP ${httpStatus}; mantendo dados do DANFE resumido.`
          : 'Fallback gracioso: acesso temporariamente bloqueado pelo portal SEFAZ; mantendo dados do DANFE resumido.',
    };
  }

  if (httpStatus === 503) {
    return {
      category: 'blocked',
      reason: 'Fallback gracioso: portal SEFAZ retornou HTTP 503; mantendo dados do DANFE resumido.',
    };
  }

  return { category: 'none', reason: null };
}

async function performSafeSefazHttpRequest(
  urlStr: string,
  options: {
    method: 'GET' | 'POST';
    body?: URLSearchParams;
    cookieJar: Map<string, string>;
    referer?: string;
    fetchFn: SefazFetchLike;
    timeoutMs: number;
  },
): Promise<{
  status: number;
  ok: boolean;
  finalUrl: string;
  text: string;
  redirectHops: number;
}> {
  let currentUrlObj = validateSefazUrl(urlStr);
  if (!currentUrlObj) {
    throw new SefazDisallowedUrlError(
      `URL fora da allowlist oficial SEFAZ/SVRS bloqueada: ${urlStr}`,
    );
  }

  if (options.timeoutMs <= 0) {
    throw new SefazHttpTimeoutError('Tempo limite global excedido na consulta HTTP SEFAZ.');
  }

  let currentMethod: 'GET' | 'POST' = options.method;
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
      if (cookieHeader) {
        headers.Cookie = cookieHeader;
      }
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

      // Captura Set-Cookie em todas as respostas, incluindo redirects 301/302 da SEFAZ-SP
      collectCookies(options.cookieJar, response.headers);

      if (isHttpRedirectStatus(response.status)) {
        const location = response.headers.get('location')?.trim();
        if (location && redirectHops < MAX_SEFAZ_REDIRECT_HOPS) {
          let resolvedTarget: URL;
          try {
            resolvedTarget = new URL(location, currentUrlObj.toString());
          } catch {
            throw new SefazDisallowedUrlError(`Redirect SEFAZ com Location inválido: ${location}`);
          }
          const validatedTarget = validateSefazUrl(resolvedTarget.toString());
          if (!validatedTarget) {
            throw new SefazDisallowedUrlError(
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
  } catch (err) {
    if (controller.signal.aborted || isTimeoutError(err)) {
      throw new SefazHttpTimeoutError('Tempo limite excedido na consulta HTTP SEFAZ.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Coleta detalhes fiscais (cEAN / GTIN oficial, NCM, cProd, vDesc) da NFC-e na SEFAZ-SP
 * (ou SVRS) via HTTP puro (fetch nativo do Node.js), sem Playwright/Chromium:
 *
 * - Passo 1 (GET inicial): acessa a URL do QR Code / consulta pública, captura cookies de sessão
 *   (`Set-Cookie` -> `Cookie`) inclusive através de redirecionamentos, extrai tokens ASP.NET
 *   (`__VIEWSTATE`, `__VIEWSTATEGENERATOR`, `__EVENTVALIDATION`, etc.) e já realiza o parse do
 *   DANFE resumido como reserva de fallback.
 * - Passo 2 (POST Postback ASP.NET): envia `POST application/x-www-form-urlencoded` com cookies
 *   da sessão e tokens ocultos para abrir "Visualizar em Abas" e/ou a aba "Produtos / Serviços",
 *   extraindo cEAN (GTIN GS1 de 8/12/13/14 dígitos) e NCM (8 dígitos) de cada item.
 * - Fallback gracioso garantido: em caso de CAPTCHA, bloqueio HTTP 403/429/503, timeout, erro
 *   de rede ou HTML sem aba detalhada, faz fallback imediato para os itens do DANFE resumido já
 *   baixados no Passo 1 (ou devolve `fallbackUsed: true` sem falhar a requisição).
 */
export async function extractSefazSpDetailedProductsHttp(
  params: HttpSefazExtractionParams,
  deps?: HttpSefazExtractionDeps,
): Promise<HttpSefazExtractionResult> {
  const logger = deps?.logger ?? console;
  const fetchFn: SefazFetchLike = deps?.fetchFn ?? (globalThis.fetch as unknown as SefazFetchLike);
  const overallTimeoutMs = Math.max(
    500,
    Math.min(45_000, Math.floor(params.timeoutMs ?? DEFAULT_HTTP_SEFAZ_TIMEOUT_MS)),
  );
  const deadlineMs = Date.now() + overallTimeoutMs;
  const remainingBudgetMs = (): number => {
    const left = deadlineMs - Date.now();
    if (left <= 0) {
      throw new SefazHttpTimeoutError('Tempo limite global excedido na consulta HTTP SEFAZ.');
    }
    return left;
  };

  const stepsTrace: string[] = [];
  const cookieJar = new Map<string, string>();
  const viewStateFieldsSentSet = new Set<string>();

  // 1. Validação estrita de URL / chave (proteção SSRF contra domínios fora da allowlist SEFAZ/SVRS)
  let validatedEntryUrl: URL | null = null;
  if (params.qrUrl && params.qrUrl.trim().length > 0) {
    validatedEntryUrl = normalizeAndValidateSefazEntryUrl(params.qrUrl);
    if (!validatedEntryUrl) {
      const reason = 'URL informada bloqueada: permitidos apenas domínios HTTPS oficiais da SEFAZ/SVRS.';
      logger.warn(`[sefazParser] ${reason}`);
      return emptyFallbackResult({
        accessKey: extractValidAccessKey44(params.accessKey),
        portal: null,
        failureCategory: 'disallowed_url',
        reason,
      });
    }
  }

  const accessKey =
    extractValidAccessKey44(params.accessKey) ??
    extractValidAccessKey44(validatedEntryUrl?.toString());

  if (!validatedEntryUrl) {
    if (!accessKey) {
      return emptyFallbackResult({
        accessKey: null,
        portal: null,
        failureCategory: 'disallowed_url',
        reason: 'Nenhuma URL SEFAZ ou chave de acesso de 44 dígitos fornecida.',
      });
    }
    const builtUrl = buildSefazEntryUrl(accessKey, null);
    validatedEntryUrl = validateSefazUrl(builtUrl);
    if (!validatedEntryUrl) {
      return emptyFallbackResult({
        accessKey,
        portal: null,
        failureCategory: 'disallowed_url',
        reason: 'URL de entrada SEFAZ inválida.',
      });
    }
  }

  const portal = accessKey
    ? detectSefazPortalFromAccessKey(accessKey, validatedEntryUrl.toString())
    : validatedEntryUrl.hostname.includes('fazenda.sp.gov.br')
      ? 'sefaz_sp'
      : validatedEntryUrl.hostname.includes('svrs.rs.gov.br')
        ? 'svrs'
        : 'other_sefaz';

  const enforceCircuitBreaker = !deps?.fetchFn;
  if (enforceCircuitBreaker) {
    const circuitCheck = checkCircuitAllowsDirectCall('sefaz_sp_free');
    if (!circuitCheck.allowed) {
      const reason =
        'Circuit breaker aberto para SEFAZ-SP após bloqueio/CAPTCHA recente; pulando chamada direta para preservar IP.';
      stepsTrace.push('circuit_breaker_open:sefaz_sp_free');
      logger.warn(`[sefazParser] ${reason}`);
      return emptyFallbackResult({
        accessKey,
        portal,
        failureCategory: 'blocked',
        httpStatus: null,
        reason,
        stepsTrace,
        cookiesCapturedCount: 0,
      });
    }
  }

  // 2. Passo 1 — GET inicial com captura de cookies e reserva de fallback do DANFE simples
  let step1: {
    status: number;
    ok: boolean;
    finalUrl: string;
    text: string;
    redirectHops: number;
  };
  try {
    step1 = await performSafeSefazHttpRequest(validatedEntryUrl.toString(), {
      method: 'GET',
      cookieJar,
      fetchFn,
      timeoutMs: remainingBudgetMs(),
    });
    stepsTrace.push(
      `http_get:${new URL(step1.finalUrl).pathname}:${step1.status}:cookies=${cookieJar.size}${
        step1.redirectHops > 0 ? `:redirects=${step1.redirectHops}` : ''
      }`,
    );
  } catch (err) {
    if (err instanceof SefazDisallowedUrlError) {
      logger.warn(`[sefazParser] ${err.message}`);
      return emptyFallbackResult({
        accessKey,
        portal,
        failureCategory: 'disallowed_url',
        reason: err.message,
        stepsTrace,
        cookiesCapturedCount: cookieJar.size,
      });
    }
    const timedOut = isTimeoutError(err);
    const detail =
      err instanceof Error && err.message.trim().length > 0
        ? err.message.trim().slice(0, 200)
        : 'Erro de rede na consulta inicial SEFAZ.';
    const reason = timedOut
      ? `Fallback gracioso: timeout na consulta HTTP inicial SEFAZ (${detail}).`
      : `Fallback gracioso: falha na consulta HTTP inicial SEFAZ (${detail}).`;
    logger.warn(`[sefazParser] ${reason}`);
    return emptyFallbackResult({
      accessKey,
      portal,
      failureCategory: timedOut ? 'timeout' : 'error',
      reason,
      stepsTrace,
      cookiesCapturedCount: cookieJar.size,
    });
  }

  const initialBlock = detectSefazPageBlockOrCaptcha(step1.text, step1.status);
  if (initialBlock.category !== 'none') {
    stepsTrace.push(`blocked_or_captcha:${initialBlock.category}`);
    const reason = initialBlock.reason ?? 'Bloqueio ou CAPTCHA detectado na SEFAZ.';
    if (enforceCircuitBreaker) {
      recordProviderDirectBlock({
        provider: 'sefaz_sp_free',
        kind:
          initialBlock.category === 'captcha'
            ? 'captcha'
            : step1.status === 429
              ? 'rate_limit_429'
              : 'waf_403',
        reason,
      });
    }
    logger.warn(`[sefazParser] ${reason}`);
    return emptyFallbackResult({
      accessKey,
      portal,
      failureCategory: initialBlock.category,
      httpStatus: step1.status,
      reason,
      stepsTrace,
      cookiesCapturedCount: cookieJar.size,
    });
  }

  if (!step1.ok) {
    const reason = `Fallback gracioso: SEFAZ retornou HTTP ${step1.status} na consulta inicial.`;
    logger.warn(`[sefazParser] ${reason}`);
    return emptyFallbackResult({
      accessKey,
      portal,
      failureCategory: 'error',
      httpStatus: step1.status,
      reason,
      stepsTrace,
      cookiesCapturedCount: cookieJar.size,
    });
  }

  // Caso o portal devolva XML fiscal diretamente
  if (/^\s*<\?xml|<nfeProc\b|<NFe\b/i.test(step1.text)) {
    const xmlParsed = parseSefazXmlProducts(step1.text);
    const filtered = xmlParsed.items.filter((i) => !i.discardedAsCheckoutBag);
    const xmlEmission = resolveValidatedNfceEmissionDate({
      extractedDataEmissao: xmlParsed.dataEmissao,
      extractedDhEmi: xmlParsed.dhEmi,
      accessKey,
      logger,
    });
    stepsTrace.push(`xml_parsed:${filtered.length}`);
    return {
      ok: filtered.length > 0,
      fallbackUsed: filtered.length === 0,
      unavailableBrowser: false,
      failureCategory: filtered.length > 0 ? 'none' : 'empty',
      httpStatus: step1.status,
      reason: filtered.length > 0 ? null : 'XML retornado sem itens válidos.',
      accessKey,
      portal,
      sourceMode: 'xml',
      navigatedToTabs: false,
      emitterCnpj: xmlParsed.emitterCnpj,
      emitterName: xmlParsed.emitterName,
      dataEmissao: xmlEmission.dataEmissao,
      dhEmi: xmlEmission.dhEmi,
      items: filtered,
      allItems: xmlParsed.items,
      discardedBagsCount: xmlParsed.items.length - filtered.length,
      blockedRequestsCount: 0,
      cookiesCapturedCount: cookieJar.size,
      viewStateFieldsSent: [],
      stepsTrace,
    };
  }

  // Parse imediato do Passo 1 (mantido como reserva de fallback para o DANFE resumido)
  const initialParsed = parseSefazTabbedProductsHtml(step1.text);
  const initialFilteredItems = initialParsed.items.filter((i) => !i.discardedAsCheckoutBag);
  const initialEmission = resolveValidatedNfceEmissionDate({
    extractedDataEmissao: initialParsed.dataEmissao,
    extractedDhEmi: initialParsed.dhEmi,
    accessKey,
    logger,
  });

  if (initialParsed.sourceMode === 'tabbed_html' && initialFilteredItems.length > 0) {
    stepsTrace.push(`parsed:tabbed_html:${initialFilteredItems.length}`);
    return {
      ok: true,
      fallbackUsed: false,
      unavailableBrowser: false,
      failureCategory: 'none',
      httpStatus: step1.status,
      reason: null,
      accessKey,
      portal,
      sourceMode: 'tabbed_html',
      navigatedToTabs: true,
      emitterCnpj: initialParsed.emitterCnpj,
      emitterName: initialParsed.emitterName,
      dataEmissao: initialEmission.dataEmissao,
      dhEmi: initialEmission.dhEmi,
      items: initialFilteredItems,
      allItems: initialParsed.items,
      discardedBagsCount: initialParsed.items.length - initialFilteredItems.length,
      blockedRequestsCount: 0,
      cookiesCapturedCount: cookieJar.size,
      viewStateFieldsSent: [],
      stepsTrace,
    };
  }

  // Helper de fallback gracioso: se o Passo 2 falhar, reaproveita o DANFE simples do Passo 1
  const buildStep1DanfeFallback = (
    failureCategory: HeadlessSefazFailureCategory,
    reason: string,
    statusCode: number | null,
  ): HttpSefazExtractionResult => {
    if (initialFilteredItems.length > 0) {
      stepsTrace.push(`fallback_step1_danfe:${initialFilteredItems.length}`);
      return {
        ok: true,
        fallbackUsed: true,
        unavailableBrowser: false,
        failureCategory,
        httpStatus: statusCode ?? step1.status,
        reason,
        accessKey,
        portal,
        sourceMode: 'danfe_resumido_fallback',
        navigatedToTabs: false,
        emitterCnpj: initialParsed.emitterCnpj,
        emitterName: initialParsed.emitterName,
        dataEmissao: initialEmission.dataEmissao,
        dhEmi: initialEmission.dhEmi,
        items: initialFilteredItems,
        allItems: initialParsed.items,
        discardedBagsCount: initialParsed.items.length - initialFilteredItems.length,
        blockedRequestsCount: 0,
        cookiesCapturedCount: cookieJar.size,
        viewStateFieldsSent: Array.from(viewStateFieldsSentSet),
        stepsTrace,
      };
    }
    return emptyFallbackResult({
      accessKey,
      portal,
      failureCategory,
      httpStatus: statusCode ?? step1.status,
      reason,
      stepsTrace,
      cookiesCapturedCount: cookieJar.size,
      viewStateFieldsSent: Array.from(viewStateFieldsSentSet),
    });
  };

  // 3. Passo 2 — Postback HTTP ASP.NET ("Visualizar em Abas" -> aba "Produtos / Serviços")
  let currentHtml = step1.text;
  let currentUrl = step1.finalUrl;
  let currentParsed = initialParsed;
  let navigatedToTabs = false;
  let lastHttpStatus: number = step1.status;

  try {
    // Hop 2a: acionar "Visualizar em Abas" preservando cookies e __VIEWSTATE/__EVENTVALIDATION
    const abasAction = detectVisualizarEmAbasAction(currentHtml, currentUrl);
    if (abasAction) {
      const sentStateFields = listCapturedViewStateFields(abasAction.body);
      for (const f of sentStateFields) viewStateFieldsSentSet.add(f);

      const step2 = await performSafeSefazHttpRequest(abasAction.url, {
        method: abasAction.method,
        body: abasAction.body,
        cookieJar,
        referer: currentUrl,
        fetchFn,
        timeoutMs: remainingBudgetMs(),
      });
      lastHttpStatus = step2.status;
      stepsTrace.push(
        `${abasAction.label}:${step2.status}:cookies=${cookieJar.size}:state=[${sentStateFields.join(',')}]`,
      );

      const step2Block = detectSefazPageBlockOrCaptcha(step2.text, step2.status);
      if (step2Block.category !== 'none') {
        stepsTrace.push(`blocked_or_captcha:${step2Block.category}`);
        const reason =
          step2Block.reason ??
          'Fallback gracioso: CAPTCHA ou bloqueio na abertura de "Visualizar em Abas".';
        logger.warn(`[sefazParser] ${reason}`);
        return buildStep1DanfeFallback(step2Block.category, reason, step2.status);
      }

      if (step2.ok && step2.text.trim().length > 0) {
        currentHtml = step2.text;
        currentUrl = step2.finalUrl;
        navigatedToTabs = true;
        currentParsed = parseSefazTabbedProductsHtml(currentHtml);
      }
    }

    // Hop 2b: se a aba "Produtos / Serviços" ainda não veio renderizada inline, envia postback da aba
    if (currentParsed.sourceMode !== 'tabbed_html') {
      const prodTabAction = detectProdutosServicosTabAction(currentHtml, currentUrl);
      if (prodTabAction) {
        const sentStateFields = listCapturedViewStateFields(prodTabAction.body);
        for (const f of sentStateFields) viewStateFieldsSentSet.add(f);

        const step3 = await performSafeSefazHttpRequest(prodTabAction.url, {
          method: prodTabAction.method,
          body: prodTabAction.body,
          cookieJar,
          referer: currentUrl,
          fetchFn,
          timeoutMs: remainingBudgetMs(),
        });
        lastHttpStatus = step3.status;
        stepsTrace.push(
          `${prodTabAction.label}:${step3.status}:cookies=${cookieJar.size}:state=[${sentStateFields.join(',')}]`,
        );

        const step3Block = detectSefazPageBlockOrCaptcha(step3.text, step3.status);
        if (step3Block.category !== 'none') {
          stepsTrace.push(`blocked_or_captcha:${step3Block.category}`);
          const reason =
            step3Block.reason ??
            'Fallback gracioso: CAPTCHA ou bloqueio na aba "Produtos / Serviços".';
          logger.warn(`[sefazParser] ${reason}`);
          return buildStep1DanfeFallback(step3Block.category, reason, step3.status);
        }

        if (step3.ok && step3.text.trim().length > 0) {
          currentHtml = step3.text;
          currentUrl = step3.finalUrl;
          navigatedToTabs = true;
          currentParsed = parseSefazTabbedProductsHtml(currentHtml);
        }
      }
    }
  } catch (err) {
    if (err instanceof SefazDisallowedUrlError) {
      logger.warn(`[sefazParser] ${err.message}`);
      return buildStep1DanfeFallback('disallowed_url', err.message, lastHttpStatus);
    }
    const timedOut = isTimeoutError(err);
    const detail =
      err instanceof Error && err.message.trim().length > 0
        ? err.message.trim().slice(0, 200)
        : 'Erro inesperado durante postback HTTP na SEFAZ.';
    const reason = timedOut
      ? `Fallback gracioso: timeout no postback HTTP SEFAZ (${detail}).`
      : `Fallback gracioso: falha no postback HTTP SEFAZ (${detail}).`;
    logger.warn(`[sefazParser] ${reason}`);
    return buildStep1DanfeFallback(timedOut ? 'timeout' : 'error', reason, lastHttpStatus);
  }

  const filteredItems = currentParsed.items.filter((item) => !item.discardedAsCheckoutBag);

  // Se o Passo 2 retornou HTML sem itens detalhados, cai graciosamente no DANFE simples do Passo 1
  if (filteredItems.length === 0 && initialFilteredItems.length > 0) {
    return buildStep1DanfeFallback(
      'empty',
      'Fallback gracioso: HTML pós-postback sem tabela detalhada; mantendo DANFE resumido do Passo 1.',
      lastHttpStatus,
    );
  }

  if (enforceCircuitBreaker && filteredItems.length > 0) {
    recordProviderDirectSuccess('sefaz_sp_free');
  }

  const isDetailedTabbed = currentParsed.sourceMode === 'tabbed_html';
  stepsTrace.push(`parsed:${currentParsed.sourceMode}:${filteredItems.length}`);
  const finalEmission = resolveValidatedNfceEmissionDate({
    extractedDataEmissao: currentParsed.dataEmissao ?? initialParsed.dataEmissao,
    extractedDhEmi: currentParsed.dhEmi ?? initialParsed.dhEmi,
    accessKey,
    logger,
  });

  return {
    ok: filteredItems.length > 0,
    fallbackUsed: filteredItems.length === 0 || !isDetailedTabbed,
    unavailableBrowser: false,
    failureCategory: filteredItems.length > 0 ? 'none' : 'empty',
    httpStatus: lastHttpStatus,
    reason:
      filteredItems.length > 0
        ? isDetailedTabbed
          ? null
          : 'DANFE resumido extraído sem aba detalhada disponível na SEFAZ.'
        : 'Página da SEFAZ carregada sem itens fiscais extraíveis.',
    accessKey,
    portal,
    sourceMode: currentParsed.sourceMode,
    navigatedToTabs: navigatedToTabs && isDetailedTabbed,
    emitterCnpj: currentParsed.emitterCnpj ?? initialParsed.emitterCnpj,
    emitterName: currentParsed.emitterName ?? initialParsed.emitterName,
    dataEmissao: finalEmission.dataEmissao,
    dhEmi: finalEmission.dhEmi,
    items: filteredItems,
    allItems: currentParsed.items,
    discardedBagsCount: currentParsed.items.length - filteredItems.length,
    blockedRequestsCount: 0,
    cookiesCapturedCount: cookieJar.size,
    viewStateFieldsSent: Array.from(viewStateFieldsSentSet),
    stepsTrace,
  };
}

/**
 * Alias retrocompatível: a extração da aba "Produtos / Serviços" da SEFAZ-SP agora
 * opera 100% via postback HTTP nativo (sem Playwright/Chromium).
 */
export const extractSefazSpDetailedProductsHeadless = extractSefazSpDetailedProductsHttp;

// =============================================================================
// MESCLAGEM NÃO-DESTRUTIVA DE DETALHES FISCAIS SEFAZ NO PAYLOAD DE INGESTÃO
// =============================================================================

function readFirstStr(obj: Record<string, unknown>, keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function normalizeGtinKey(gtin: string): string {
  const stripped = gtin.replace(/^0+/, '');
  return stripped.length > 0 ? stripped : gtin;
}

export interface MergeSefazItemsOutcome {
  items: Record<string, unknown>[];
  enrichedCount: number;
  createdFromSefazCount: number;
}

/**
 * Mescla os itens detalhados extraídos da aba "Produtos / Serviços" da SEFAZ
 * (`cEAN`/GTIN oficial, `NCM`, `cProd`, `vDesc`, preço líquido `vProd - vDesc`)
 * nos itens da compra antes do Passo 1 da ingestão, preservando 100% dos itens
 * marcados com `manual_override === true`.
 */
export function mergeSefazDetailedItemsIntoPurchaseItems(
  rawItems: ReadonlyArray<Record<string, unknown>>,
  sefazItems: ReadonlyArray<SefazFiscalItem>,
): MergeSefazItemsOutcome {
  if (sefazItems.length === 0) {
    return {
      items: rawItems.map((item) => ({ ...item })),
      enrichedCount: 0,
      createdFromSefazCount: 0,
    };
  }

  // Caso o payload tenha vindo só com URL/chave da NFC-e (sem itens no corpo), popula direto da SEFAZ
  if (rawItems.length === 0) {
    const created: Record<string, unknown>[] = sefazItems
      .filter((item) => !item.discardedAsCheckoutBag)
      .map((item) => ({
        descricaoOriginal: item.xProd,
        descricao_original: item.xProd,
        descricao: item.xProd,
        ...(item.gtin ? { gtin: item.gtin, ean: item.gtin, gtin_source: 'sefaz' } : {}),
        ...(item.ncm ? { ncm: item.ncm } : {}),
        ...(item.cest ? { cest: item.cest } : {}),
        ...(item.cfop ? { cfop: item.cfop } : {}),
        ...(item.cProd ? { cProd: item.cProd, codigoProduto: item.cProd, codigo_loja: item.cProd } : {}),
        ...(item.qCom !== null ? { quantidade: item.qCom } : {}),
        ...(item.uCom ? { unidade: item.uCom } : {}),
        ...(item.vUnCom !== null ? { valorUnitario: item.vUnCom } : {}),
        ...(item.vProd !== null ? { valorTotal: item.vProd, vProd: item.vProd } : {}),
        vDesc: item.vDesc,
        valorDesconto: item.vDesc,
        ...(item.vNet !== null ? { valorLiquido: item.vNet, preco_liquido: item.vNet } : {}),
        ...(item.vUnNet !== null ? { preco_unitario_liquido: item.vUnNet } : {}),
        tem_desconto_sefaz: item.vDesc > 0,
      }));
    return {
      items: created,
      enrichedCount: 0,
      createdFromSefazCount: created.length,
    };
  }

  const byCProd = new Map<string, SefazFiscalItem>();
  const byCompact = new Map<string, SefazFiscalItem>();
  const byGtin = new Map<string, SefazFiscalItem>();

  for (const sItem of sefazItems) {
    if (sItem.discardedAsCheckoutBag) continue;
    if (sItem.cProd && !byCProd.has(sItem.cProd)) {
      byCProd.set(sItem.cProd, sItem);
    }
    const compact = normalizeCompactDescription(sItem.xProd);
    if (compact && !byCompact.has(compact)) {
      byCompact.set(compact, sItem);
    }
    if (sItem.gtin) {
      byGtin.set(sItem.gtin, sItem);
      byGtin.set(normalizeGtinKey(sItem.gtin), sItem);
    }
  }

  let enrichedCount = 0;
  const merged = rawItems.map((raw) => {
    if (raw.manual_override === true) {
      return { ...raw };
    }

    const rawCProd = readFirstStr(raw, ['cProd', 'codigoProduto', 'codigo_produto', 'codigo_loja', 'codigo']);
    const rawDesc = readFirstStr(raw, [
      'descricaoOriginal',
      'descricao_original',
      'xProd',
      'descricao_raw',
      'descricao',
      'description',
      'nome',
      'name',
    ]);
    const rawGtin = extractStrictDeduplicationGtin(raw);
    const compact = normalizeCompactDescription(rawDesc);

    const matched =
      (rawCProd ? byCProd.get(rawCProd) : undefined) ??
      (compact ? byCompact.get(compact) : undefined) ??
      (rawGtin ? byGtin.get(rawGtin) ?? byGtin.get(normalizeGtinKey(rawGtin)) : undefined);

    if (!matched) {
      return { ...raw };
    }

    const next: Record<string, unknown> = { ...raw };
    let changed = false;

    const matchedGtin = matched.gtin || matched.cEAN || matched.cEANTrib || null;
    if (matchedGtin && !rawGtin) {
      next.gtin = matchedGtin;
      next.ean = matchedGtin;
      next.gtin_source = 'sefaz';
      changed = true;
    }
    if (matched.ncm && !readFirstStr(raw, ['ncm', 'NCM', 'codigo_ncm'])) {
      next.ncm = matched.ncm;
      changed = true;
    }
    if (matched.cest && !readFirstStr(raw, ['cest', 'CEST'])) {
      next.cest = matched.cest;
      changed = true;
    }
    if (matched.cfop && !readFirstStr(raw, ['cfop', 'CFOP'])) {
      next.cfop = matched.cfop;
      changed = true;
    }
    if (matched.cProd && !rawCProd) {
      next.cProd = matched.cProd;
      next.codigoProduto = matched.cProd;
      next.codigo_loja = matched.cProd;
      changed = true;
    }
    if (matched.vProd !== null && matched.vNet !== null) {
      if (matched.vDesc > 0 || raw.preco_liquido === undefined) {
        next.vProd = matched.vProd;
        next.vDesc = matched.vDesc;
        next.valorDesconto = matched.vDesc;
        next.valorLiquido = matched.vNet;
        next.preco_liquido = matched.vNet;
        if (matched.vUnNet !== null) {
          next.preco_unitario_liquido = matched.vUnNet;
        }
        next.tem_desconto_sefaz = matched.vDesc > 0;
        changed = true;
      }
    }

    if (changed) enrichedCount += 1;
    return next;
  });

  return {
    items: merged,
    enrichedCount,
    createdFromSefazCount: 0,
  };
}
