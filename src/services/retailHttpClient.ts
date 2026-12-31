import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';

export type ResilientHttpProviderId =
  | 'mambo'
  | 'paodeacucar'
  | 'stmarche'
  | 'naturaldaterra'
  | 'oba'
  | 'sefaz_sp_free';

export type WafBlockKind =
  | 'none'
  | 'waf_403'
  | 'rate_limit_429'
  | 'captcha'
  | 'waf_challenge';

export type CircuitBreakerState = 'closed' | 'open' | 'half_open';

export interface ProviderCircuitSnapshot {
  provider: ResilientHttpProviderId;
  state: CircuitBreakerState;
  consecutive_blocks: number;
  total_blocks: number;
  total_skips: number;
  last_block_kind: WafBlockKind;
  last_block_reason: string | null;
  opened_at: string | null;
  cooldown_until: string | null;
}

export interface RetailerProxyRuntimeSummary {
  configured: boolean;
  mode: 'fallback_only' | 'off';
  daily_cap: number;
  daily_calls_today: number;
  daily_date: string;
  host_label: string | null;
}

export interface BrowserHeaderProfile {
  id: string;
  userAgent: string;
  secChUa?: string;
  secChUaPlatform?: string;
  secChUaMobile?: string;
}

export interface ResilientFetchLikeResponse {
  ok: boolean;
  status: number;
  url?: string;
  headers?: {
    get?(name: string): string | null;
  };
  text(): Promise<string>;
}

export type ResilientFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<ResilientFetchLikeResponse>;

export interface NetworkErrorDetails {
  message: string;
  cause_code: string | null;
  cause_errno: number | string | null;
  cause_syscall: string | null;
  cause_message: string | null;
}

export interface ResilientHttpRequestOptions {
  provider: ResilientHttpProviderId;
  url: string;
  method?: 'GET' | 'POST';
  body?: string | Record<string, unknown>;
  acceptKind?: 'json' | 'html' | 'ping';
  referer?: string;
  origin?: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  /** Permite fallback via RETAILER_PROXY_URL em caso de bloqueio 403/429/WAF (padrão: true para as 4 redes, false para SEFAZ) */
  allowProxyFallback?: boolean;
  /** Permite que o caller valide SSRF antes de qualquer abertura de socket (inclusive túnel CONNECT) */
  validateUrl?: (rawUrl: string) => string;
  /** Sobrescrita opcional para testes determinísticos */
  fetchFn?: ResilientFetchLike;
  /** Sobrescrita opcional do transporte de proxy para testes unitários */
  proxyFetchFn?: ResilientFetchLike;
  envSource?: NodeJS.ProcessEnv;
  nowFn?: () => number;
  /** Sobrescrita opcional de concorrência/jitter (em testes com fetchFn injetado o jitter padrão é 0) */
  maxConcurrent?: number;
  minJitterMs?: number;
  maxJitterMs?: number;
  /** Cooldown padrão ao abrir o circuit breaker (ms) */
  circuitCooldownMs?: number;
  /** Número de bloqueios consecutivos para abrir o circuit breaker em HTTP 403 */
  circuitOpenThreshold403?: number;
  /** Permite desativar o circuit breaker compartilhado em mocks de testes isolados (padrão: true) */
  circuitBreakerEnabled?: boolean;
  /** Backoffs (em ms) para retries em erros transitórios de rede/timeout/502-504 (nunca faz retry em 4xx) */
  transientRetryBackoffsMs?: ReadonlyArray<number>;
  /** Sobrescrita opcional do sleep de retry para testes determinísticos */
  retrySleepFn?: (ms: number) => Promise<void>;
  /** Envia `Connection: close` nas tentativas de retry direto para evitar reuso de socket encerrado (padrão: true) */
  forceConnectionCloseOnRetry?: boolean;
}

export interface ResilientHttpResponse {
  ok: boolean;
  status: number | null;
  finalUrl: string;
  text: string;
  headers: Record<string, string>;
  latencyMs: number;
  usedProxy: boolean;
  directAttempted: boolean;
  wafBlockKind: WafBlockKind;
  wafReason: string | null;
  circuitBreakerSkipped: boolean;
  circuitState: CircuitBreakerState;
  retryAfterMs: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  networkError?: NetworkErrorDetails | null;
  attempts?: number;
}

export const DEFAULT_RESILIENT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 10 * 60 * 1000; // 10 min
export const MAX_CIRCUIT_COOLDOWN_MS = 15 * 60 * 1000; // 15 min
export const DEFAULT_PROXY_DAILY_MAX_CALLS = 300;
export const BATCH_HUMAN_MIN_JITTER_MS = 1_200;
export const BATCH_HUMAN_MAX_JITTER_MS = 2_800;
export const DEFAULT_MIN_JITTER_MS = BATCH_HUMAN_MIN_JITTER_MS;
export const DEFAULT_MAX_JITTER_MS = BATCH_HUMAN_MAX_JITTER_MS;

export const RESILIENT_PROVIDER_IDS: ReadonlyArray<ResilientHttpProviderId> = [
  'mambo',
  'paodeacucar',
  'stmarche',
  'naturaldaterra',
  'oba',
  'sefaz_sp_free',
];

const CLEAN_BROWSER_PROFILES: ReadonlyArray<BrowserHeaderProfile> = [
  {
    id: 'chrome_win_134',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    secChUa: '"Chromium";v="134", "Not:A-Brand";v="24", "Google Chrome";v="134"',
    secChUaPlatform: '"Windows"',
    secChUaMobile: '?0',
  },
  {
    id: 'chrome_mac_134',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    secChUa: '"Chromium";v="134", "Not:A-Brand";v="24", "Google Chrome";v="134"',
    secChUaPlatform: '"macOS"',
    secChUaMobile: '?0',
  },
  {
    id: 'edge_win_134',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0',
    secChUa: '"Chromium";v="134", "Not:A-Brand";v="24", "Microsoft Edge";v="134"',
    secChUaPlatform: '"Windows"',
    secChUaMobile: '?0',
  },
  {
    id: 'chrome_win_133',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
    secChUa: '"Chromium";v="133", "Not:A-Brand";v="24", "Google Chrome";v="133"',
    secChUaPlatform: '"Windows"',
    secChUaMobile: '?0',
  },
];

let profileRotationCursor = 0;

export function getNextCleanBrowserProfile(explicitIndex?: number): BrowserHeaderProfile {
  if (typeof explicitIndex === 'number' && Number.isFinite(explicitIndex)) {
    const idx = Math.abs(Math.trunc(explicitIndex)) % CLEAN_BROWSER_PROFILES.length;
    return CLEAN_BROWSER_PROFILES[idx]!;
  }
  const profile = CLEAN_BROWSER_PROFILES[profileRotationCursor % CLEAN_BROWSER_PROFILES.length]!;
  profileRotationCursor = (profileRotationCursor + 1) % CLEAN_BROWSER_PROFILES.length;
  return profile;
}

export function buildCleanBrowserHeaders(params?: {
  acceptKind?: 'json' | 'html' | 'ping';
  referer?: string;
  origin?: string;
  extraHeaders?: Record<string, string>;
  profileIndex?: number;
}): Record<string, string> {
  const profile = getNextCleanBrowserProfile(params?.profileIndex);
  const kind = params?.acceptKind ?? 'json';

  const accept =
    kind === 'html'
      ? 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
      : kind === 'ping'
        ? 'application/json,text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'
        : 'application/json, text/plain, */*';

  const headers: Record<string, string> = {
    'User-Agent': profile.userAgent,
    Accept: accept,
    'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
    'Cache-Control': 'no-cache',
  };

  if (profile.secChUa) {
    headers['Sec-CH-UA'] = profile.secChUa;
    headers['Sec-CH-UA-Mobile'] = profile.secChUaMobile ?? '?0';
    headers['Sec-CH-UA-Platform'] = profile.secChUaPlatform ?? '"Windows"';
  }

  if (kind === 'html') {
    headers['Upgrade-Insecure-Requests'] = '1';
    headers['Sec-Fetch-Dest'] = 'document';
    headers['Sec-Fetch-Mode'] = 'navigate';
    headers['Sec-Fetch-Site'] = params?.referer ? 'same-origin' : 'none';
  } else {
    headers['Sec-Fetch-Dest'] = 'empty';
    headers['Sec-Fetch-Mode'] = 'cors';
    headers['Sec-Fetch-Site'] = params?.referer ? 'same-origin' : 'cross-site';
  }

  if (params?.referer) {
    headers.Referer = params.referer;
  }
  if (params?.origin) {
    headers.Origin = params.origin;
  }
  if (params?.extraHeaders) {
    for (const [key, val] of Object.entries(params.extraHeaders)) {
      if (typeof val === 'string' && val.length > 0) {
        headers[key] = val;
      }
    }
  }

  return headers;
}

/**
 * Remove credenciais de proxy (user:pass@host) de qualquer mensagem de log/erro.
 */
export function sanitizeProxySecrets(rawMessage: string, proxyUrl?: string | null): string {
  let msg = rawMessage || '';
  if (proxyUrl && proxyUrl.trim().length > 0) {
    msg = msg.split(proxyUrl.trim()).join('[PROXY_REDACTED]');
    try {
      const parsed = new URL(proxyUrl.trim());
      if (parsed.password) {
        msg = msg.split(decodeURIComponent(parsed.password)).join('[REDACTED]');
        msg = msg.split(parsed.password).join('[REDACTED]');
      }
      if (parsed.username) {
        msg = msg.split(decodeURIComponent(parsed.username)).join('[REDACTED]');
        msg = msg.split(parsed.username).join('[REDACTED]');
      }
    } catch {
      // ignora URL inválida
    }
  }
  msg = msg.replace(/(https?:\/\/)([^:@\s]+):([^@\s]+)@/gi, '$1[REDACTED]:[REDACTED]@');
  return msg.slice(0, 260);
}

/**
 * Interpreta o cabeçalho `Retry-After` (segundos ou HTTP-date) com limites seguros.
 */
export function parseRetryAfterMs(
  rawHeader: string | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (!rawHeader || typeof rawHeader !== 'string') return null;
  const trimmed = rawHeader.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return Math.max(1_000, Math.min(MAX_CIRCUIT_COOLDOWN_MS, seconds * 1_000));
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const diff = parsedDate - nowMs;
    if (diff <= 0) return null;
    return Math.max(1_000, Math.min(MAX_CIRCUIT_COOLDOWN_MS, diff));
  }

  return null;
}

/**
 * Indica se o status HTTP recebido caracteriza bloqueio de WAF ou rate limit
 * que exige recuo imediato (0 retries) nos coletores em lote.
 */
export function isWafBackoffHttpStatus(status: number | null | undefined): boolean {
  return status === 403 || status === 429;
}

/**
 * Detecção unificada de bloqueios WAF (Cloudflare, Akamai, Imperva/Incapsula),
 * HTTP 403, HTTP 429 e desafios CAPTCHA tanto para as 4 redes quanto para SEFAZ-SP.
 */
export function detectWafOrCaptchaResponse(params: {
  status: number | null;
  bodyText: string;
  acceptKind?: 'json' | 'html' | 'ping';
  contentType?: string | null;
}): { blocked: boolean; kind: WafBlockKind; reason: string | null } {
  const status = params.status;
  const sample = (params.bodyText || '').slice(0, 60_000);
  const lower = sample.toLowerCase();

  // 1. CAPTCHA explícito (SEFAZ ou WAF interativo)
  if (
    /\b(g-recaptcha|h-captcha|hcaptcha|recaptcha\/api|captcha-box|imgcaptcha|txtcaptcha|cf-turnstile)\b/i.test(
      lower,
    ) ||
    /n[ãa]o\s+sou\s+um\s+rob[ôo]/i.test(lower) ||
    /digite\s+os\s+caracteres\s+da\s+imagem/i.test(lower) ||
    /desafio\s+de\s+seguran[çc]a/i.test(lower)
  ) {
    return {
      blocked: true,
      kind: 'captcha',
      reason: `Desafio CAPTCHA detectado${status ? ` (HTTP ${status})` : ''}.`,
    };
  }

  // 2. Rate Limit HTTP 429
  if (status === 429) {
    return {
      blocked: true,
      kind: 'rate_limit_429',
      reason: 'Rate limit HTTP 429 (Too Many Requests).',
    };
  }

  // 3. WAF / Firewall HTTP 403
  if (status === 403) {
    return {
      blocked: true,
      kind: 'waf_403',
      reason: 'Bloqueio WAF/Firewall HTTP 403 (Forbidden).',
    };
  }

  // 4. Páginas de desafio WAF (Cloudflare / Akamai / Incapsula) mesmo em 503 ou HTML no lugar de JSON
  const looksLikeHtml =
    /^\s*<!doctype\s+html|^\s*<html\b/i.test(sample) ||
    (params.contentType ?? '').toLowerCase().includes('text/html');

  const hasWafChallengeSignature =
    /just\s+a\s+moment\.\.\./i.test(lower) ||
    /attention\s+required!\s*\|\s*cloudflare/i.test(lower) ||
    /\b(cf-browser-verification|cf-challenge|checking\s+your\s+browser|akamai\s+ghost|_incapsula_resource|incapsula\s+incident)\b/i.test(
      lower,
    ) ||
    (looksLikeHtml &&
      (/\b(access\s+denied|request\s+blocked|too\s+many\s+requests)\b/i.test(lower) ||
        /acesso\s+(negado|bloqueado)/i.test(lower) ||
        /muitas\s+requisi[çc][õo]es/i.test(lower)));

  if (hasWafChallengeSignature) {
    return {
      blocked: true,
      kind: 'waf_challenge',
      reason: `Desafio WAF/anti-bot detectado no corpo HTML${status ? ` (HTTP ${status})` : ''}.`,
    };
  }

  // 5. Endpoint JSON que devolveu 503 de proteção de borda
  if (status === 503 && looksLikeHtml && /\b(cloudflare|akamai|imperva|shield|overload)\b/i.test(lower)) {
    return {
      blocked: true,
      kind: 'waf_challenge',
      reason: 'HTTP 503 com página HTML de proteção WAF.',
    };
  }

  return { blocked: false, kind: 'none', reason: null };
}

// =============================================================================
// CIRCUIT BREAKER GLOBAL POR PROVEDOR
// =============================================================================

interface InternalCircuitEntry {
  state: CircuitBreakerState;
  consecutiveBlocks: number;
  totalBlocks: number;
  totalSkips: number;
  lastBlockKind: WafBlockKind;
  lastBlockReason: string | null;
  openedAtMs: number | null;
  cooldownUntilMs: number | null;
  halfOpenProbeInFlight: boolean;
}

const circuitByProvider = new Map<ResilientHttpProviderId, InternalCircuitEntry>();

function getOrInitCircuit(provider: ResilientHttpProviderId): InternalCircuitEntry {
  let entry = circuitByProvider.get(provider);
  if (!entry) {
    entry = {
      state: 'closed',
      consecutiveBlocks: 0,
      totalBlocks: 0,
      totalSkips: 0,
      lastBlockKind: 'none',
      lastBlockReason: null,
      openedAtMs: null,
      cooldownUntilMs: null,
      halfOpenProbeInFlight: false,
    };
    circuitByProvider.set(provider, entry);
  }
  return entry;
}

export function getCircuitBreakerSnapshot(
  provider: ResilientHttpProviderId,
  nowMs = Date.now(),
): ProviderCircuitSnapshot {
  const entry = getOrInitCircuit(provider);
  let effectiveState: CircuitBreakerState = entry.state;
  if (
    effectiveState === 'open' &&
    entry.cooldownUntilMs !== null &&
    nowMs >= entry.cooldownUntilMs
  ) {
    effectiveState = 'half_open';
  }
  return {
    provider,
    state: effectiveState,
    consecutive_blocks: entry.consecutiveBlocks,
    total_blocks: entry.totalBlocks,
    total_skips: entry.totalSkips,
    last_block_kind: entry.lastBlockKind,
    last_block_reason: entry.lastBlockReason,
    opened_at: entry.openedAtMs !== null ? new Date(entry.openedAtMs).toISOString() : null,
    cooldown_until:
      entry.cooldownUntilMs !== null ? new Date(entry.cooldownUntilMs).toISOString() : null,
  };
}

export function getAllCircuitBreakerSnapshots(
  nowMs = Date.now(),
): Record<ResilientHttpProviderId, ProviderCircuitSnapshot> {
  return {
    mambo: getCircuitBreakerSnapshot('mambo', nowMs),
    paodeacucar: getCircuitBreakerSnapshot('paodeacucar', nowMs),
    stmarche: getCircuitBreakerSnapshot('stmarche', nowMs),
    naturaldaterra: getCircuitBreakerSnapshot('naturaldaterra', nowMs),
    oba: getCircuitBreakerSnapshot('oba', nowMs),
    sefaz_sp_free: getCircuitBreakerSnapshot('sefaz_sp_free', nowMs),
  };
}

export function checkCircuitAllowsDirectCall(
  provider: ResilientHttpProviderId,
  nowMs = Date.now(),
): { allowed: boolean; state: CircuitBreakerState; isHalfOpenProbe: boolean } {
  const entry = getOrInitCircuit(provider);

  if (entry.state === 'closed') {
    return { allowed: true, state: 'closed', isHalfOpenProbe: false };
  }

  if (entry.state === 'open') {
    if (entry.cooldownUntilMs !== null && nowMs >= entry.cooldownUntilMs) {
      entry.state = 'half_open';
      entry.halfOpenProbeInFlight = true;
      return { allowed: true, state: 'half_open', isHalfOpenProbe: true };
    }
    entry.totalSkips += 1;
    return { allowed: false, state: 'open', isHalfOpenProbe: false };
  }

  // state === 'half_open'
  if (entry.halfOpenProbeInFlight) {
    entry.totalSkips += 1;
    return { allowed: false, state: 'half_open', isHalfOpenProbe: false };
  }
  entry.halfOpenProbeInFlight = true;
  return { allowed: true, state: 'half_open', isHalfOpenProbe: true };
}

export function recordProviderDirectSuccess(provider: ResilientHttpProviderId): void {
  const entry = getOrInitCircuit(provider);
  entry.state = 'closed';
  entry.consecutiveBlocks = 0;
  entry.openedAtMs = null;
  entry.cooldownUntilMs = null;
  entry.halfOpenProbeInFlight = false;
}

export function recordProviderDirectBlock(params: {
  provider: ResilientHttpProviderId;
  kind: WafBlockKind;
  reason: string | null;
  retryAfterMs?: number | null;
  nowMs?: number;
  cooldownMs?: number;
  openThreshold403?: number;
}): ProviderCircuitSnapshot {
  const nowMs = params.nowMs ?? Date.now();
  const entry = getOrInitCircuit(params.provider);
  const wasHalfOpen = entry.state === 'half_open';

  entry.consecutiveBlocks += 1;
  entry.totalBlocks += 1;
  entry.lastBlockKind = params.kind;
  entry.lastBlockReason = params.reason;
  entry.halfOpenProbeInFlight = false;

  const threshold =
    params.kind === 'rate_limit_429' ||
    params.kind === 'captcha' ||
    params.kind === 'waf_challenge' ||
    wasHalfOpen
      ? 1
      : Math.max(1, Math.floor(params.openThreshold403 ?? 2));

  if (entry.consecutiveBlocks >= threshold) {
    const baseCooldown = Math.max(
      1_000,
      Math.min(MAX_CIRCUIT_COOLDOWN_MS, params.cooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS),
    );
    const effectiveCooldown =
      params.retryAfterMs !== undefined && params.retryAfterMs !== null
        ? Math.max(params.retryAfterMs, Math.min(baseCooldown, 60_000))
        : wasHalfOpen
          ? Math.min(MAX_CIRCUIT_COOLDOWN_MS, Math.round(baseCooldown * 1.5))
          : baseCooldown;

    entry.state = 'open';
    entry.openedAtMs = nowMs;
    entry.cooldownUntilMs = nowMs + effectiveCooldown;
  }

  return getCircuitBreakerSnapshot(params.provider, nowMs);
}

// =============================================================================
// SEMÁFORO GLOBAL POR PROVEDOR + JITTER
// =============================================================================

interface ProviderGateState {
  active: number;
  lastStartedAtMs: number;
  waiters: Array<() => void>;
}

const providerGates = new Map<ResilientHttpProviderId, ProviderGateState>();

function getOrInitGate(provider: ResilientHttpProviderId): ProviderGateState {
  let gate = providerGates.get(provider);
  if (!gate) {
    gate = { active: 0, lastStartedAtMs: 0, waiters: [] };
    providerGates.set(provider, gate);
  }
  return gate;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Calcula um intervalo aleatório de jitter humano (padrão: 1200 ms a 2800 ms)
 * entre requisições consecutivas da mesma rede para evitar padrões robóticos.
 */
export function computeHumanJitterMs(
  minMs = BATCH_HUMAN_MIN_JITTER_MS,
  maxMs = BATCH_HUMAN_MAX_JITTER_MS,
  randomFn: () => number = Math.random,
): number {
  const safeMin = Math.max(0, Math.floor(minMs));
  const safeMax = Math.max(safeMin, Math.floor(maxMs));
  const span = safeMax - safeMin;
  if (span === 0) return safeMin;
  const raw = randomFn();
  const clamped = Number.isFinite(raw) ? Math.min(0.9999999999, Math.max(0, raw)) : 0;
  return safeMin + Math.floor(clamped * (span + 1));
}

/**
 * Aguarda um intervalo aleatório de jitter humano (padrão: 1200 ms a 2800 ms)
 * e retorna o tempo efetivamente sorteado em milissegundos.
 */
export async function waitHumanJitter(params?: {
  minMs?: number;
  maxMs?: number;
  randomFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<number> {
  const delayMs = computeHumanJitterMs(
    params?.minMs ?? BATCH_HUMAN_MIN_JITTER_MS,
    params?.maxMs ?? BATCH_HUMAN_MAX_JITTER_MS,
    params?.randomFn ?? Math.random,
  );
  if (delayMs > 0) {
    const sleeper = params?.sleepFn ?? sleepMs;
    await sleeper(delayMs);
  }
  return delayMs;
}

async function acquireProviderSlot(params: {
  provider: ResilientHttpProviderId;
  maxConcurrent: number;
  minJitterMs: number;
  maxJitterMs: number;
}): Promise<() => void> {
  const gate = getOrInitGate(params.provider);
  const maxConc = Math.max(1, Math.min(4, Math.floor(params.maxConcurrent)));

  while (gate.active >= maxConc) {
    await new Promise<void>((resolve) => {
      gate.waiters.push(resolve);
    });
  }

  gate.active += 1;

  try {
    if (params.maxJitterMs > 0 && gate.lastStartedAtMs > 0) {
      const targetSpacing = computeHumanJitterMs(params.minJitterMs, params.maxJitterMs);
      const elapsed = Date.now() - gate.lastStartedAtMs;
      if (elapsed < targetSpacing) {
        await sleepMs(targetSpacing - elapsed);
      }
    }
    gate.lastStartedAtMs = Date.now();
  } catch (err) {
    gate.active = Math.max(0, gate.active - 1);
    const next = gate.waiters.shift();
    if (next) next();
    throw err;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    gate.active = Math.max(0, gate.active - 1);
    const next = gate.waiters.shift();
    if (next) next();
  };
}

// =============================================================================
// CONFIGURAÇÃO & CONTROLE DE BUDGET DO PROXY RESIDENCIAL SOB DEMANDA
// =============================================================================

let proxyDailyDateKey = '';
let proxyDailyCallsCount = 0;

function getTodayDateKeyBr(nowMs = Date.now()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(nowMs));
    const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
    const m = parts.find((p) => p.type === 'month')?.value ?? '01';
    const d = parts.find((p) => p.type === 'day')?.value ?? '01';
    return `${y}-${m}-${d}`;
  } catch {
    return new Date(nowMs).toISOString().slice(0, 10);
  }
}

function syncProxyDailyCounter(nowMs = Date.now()): string {
  const todayKey = getTodayDateKeyBr(nowMs);
  if (proxyDailyDateKey !== todayKey) {
    proxyDailyDateKey = todayKey;
    proxyDailyCallsCount = 0;
  }
  return todayKey;
}

function parseConfiguredProxyUrl(envSource: NodeJS.ProcessEnv = process.env): URL | null {
  const raw = (envSource.RETAILER_PROXY_URL ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function getRetailerProxyRuntimeConfig(
  envSource: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): RetailerProxyRuntimeSummary {
  const todayKey = syncProxyDailyCounter(nowMs);
  const parsed = parseConfiguredProxyUrl(envSource);
  const rawCap = (envSource.RETAILER_PROXY_DAILY_MAX_CALLS ?? '').trim();
  const parsedCap = rawCap ? Number.parseInt(rawCap, 10) : DEFAULT_PROXY_DAILY_MAX_CALLS;
  const dailyCap =
    Number.isFinite(parsedCap) && parsedCap >= 0
      ? Math.min(10_000, parsedCap)
      : DEFAULT_PROXY_DAILY_MAX_CALLS;

  const rawMode = (envSource.RETAILER_PROXY_MODE ?? 'fallback_only').trim().toLowerCase();
  const mode: 'fallback_only' | 'off' =
    !parsed || rawMode === 'off' || dailyCap === 0 ? 'off' : 'fallback_only';

  return {
    configured: Boolean(parsed),
    mode,
    daily_cap: dailyCap,
    daily_calls_today: proxyDailyCallsCount,
    daily_date: todayKey,
    host_label: parsed ? `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}` : null,
  };
}

// =============================================================================
// TÚNEL HTTPS CONNECT NATIVO DO NODE.JS (ZERO DEPENDÊNCIAS EXTERNAS)
// =============================================================================

function decodeCompressedBody(buffer: Buffer, contentEncoding: string | undefined): string {
  const encoding = (contentEncoding ?? '').trim().toLowerCase();
  try {
    if (encoding === 'gzip') {
      return zlib.gunzipSync(buffer).toString('utf8');
    }
    if (encoding === 'deflate') {
      return zlib.inflateSync(buffer).toString('utf8');
    }
    if (encoding === 'br') {
      return zlib.brotliDecompressSync(buffer).toString('utf8');
    }
  } catch {
    // fallback para UTF-8 bruto caso o servidor envie encoding incorreto
  }
  return buffer.toString('utf8');
}

async function fetchViaHttpsConnectProxy(params: {
  targetUrl: string;
  proxyUrl: URL;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
}): Promise<{
  status: number;
  ok: boolean;
  text: string;
  headers: Record<string, string>;
  finalUrl: string;
}> {
  const target = new URL(params.targetUrl);
  if (target.protocol !== 'https:') {
    throw new Error('Túnel HTTPS CONNECT aceita estritamente destinos https://.');
  }

  const targetPort = target.port ? Number.parseInt(target.port, 10) : 443;
  const proxyPort = params.proxyUrl.port
    ? Number.parseInt(params.proxyUrl.port, 10)
    : params.proxyUrl.protocol === 'https:'
      ? 443
      : 80;

  const connectHeaders: Record<string, string> = {
    Host: `${target.hostname}:${targetPort}`,
  };
  if (params.proxyUrl.username || params.proxyUrl.password) {
    const user = decodeURIComponent(params.proxyUrl.username);
    const pass = decodeURIComponent(params.proxyUrl.password);
    connectHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    let proxyReq: http.ClientRequest | null = null;
    let tlsSocket: tls.TLSSocket | null = null;
    let targetReq: http.ClientRequest | null = null;

    const cleanup = () => {
      clearTimeout(timer);
      try {
        targetReq?.destroy();
      } catch {
        // ignore
      }
      try {
        tlsSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        proxyReq?.destroy();
      } catch {
        // ignore
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new Error(`Timeout (${params.timeoutMs}ms) no fallback via proxy residencial.`));
    }, params.timeoutMs);

    const transport = params.proxyUrl.protocol === 'https:' ? https : http;
    proxyReq = transport.request({
      host: params.proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: connectHeaders,
    });

    proxyReq.on('error', (err) => {
      fail(new Error(sanitizeProxySecrets(err.message, params.proxyUrl.toString())));
    });

    proxyReq.on('connect', (connectRes, socket) => {
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`Proxy CONNECT rejeitado com HTTP ${connectRes.statusCode ?? 0}.`));
        return;
      }

      tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
        rejectUnauthorized: true,
      });

      tlsSocket.on('error', (err) => {
        fail(new Error(sanitizeProxySecrets(err.message, params.proxyUrl.toString())));
      });

      const reqHeaders: Record<string, string> = {
        ...params.headers,
        Host: target.host,
        'Accept-Encoding': 'gzip, deflate, br',
        Connection: 'close',
      };
      if (params.body !== undefined) {
        reqHeaders['Content-Length'] = String(Buffer.byteLength(params.body, 'utf8'));
      }

      targetReq = https.request(
        {
          hostname: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: params.method,
          headers: reqHeaders,
          createConnection: () => tlsSocket!,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (totalBytes < params.maxBytes) {
              const remaining = params.maxBytes - totalBytes;
              chunks.push(buf.length <= remaining ? buf : buf.subarray(0, remaining));
              totalBytes += Math.min(buf.length, remaining);
            }
          });

          res.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const rawBuffer = Buffer.concat(chunks);
            const normalizedHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === 'string') {
                normalizedHeaders[k.toLowerCase()] = v;
              } else if (Array.isArray(v)) {
                normalizedHeaders[k.toLowerCase()] = v.join(', ');
              }
            }
            const status = res.statusCode ?? 0;
            const decodedText = decodeCompressedBody(rawBuffer, normalizedHeaders['content-encoding']);
            resolve({
              status,
              ok: status >= 200 && status < 300,
              text: decodedText.length > params.maxBytes ? decodedText.slice(0, params.maxBytes) : decodedText,
              headers: normalizedHeaders,
              finalUrl: params.targetUrl,
            });
          });

          res.on('error', (err) => {
            fail(new Error(sanitizeProxySecrets(err.message, params.proxyUrl.toString())));
          });
        },
      );

      targetReq.on('error', (err) => {
        fail(new Error(sanitizeProxySecrets(err.message, params.proxyUrl.toString())));
      });

      if (params.body !== undefined) {
        targetReq.write(params.body);
      }
      targetReq.end();
    });

    proxyReq.end();
  });
}

function readHeadersMap(headersObj: ResilientFetchLikeResponse['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersObj || typeof headersObj.get !== 'function') return out;
  for (const key of ['content-type', 'retry-after', 'location', 'cf-ray', 'server']) {
    const val = headersObj.get(key);
    if (val) out[key] = val;
  }
  return out;
}

async function executeDirectFetch(params: {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
  fetchFn: ResilientFetchLike;
}): Promise<{
  ok: boolean;
  status: number;
  finalUrl: string;
  text: string;
  headers: Record<string, string>;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);
  try {
    const response = await params.fetchFn(params.url, {
      method: params.method,
      headers: params.headers,
      body: params.body,
      signal: controller.signal,
    });
    const rawText = await response.text();
    const boundedText =
      rawText.length > params.maxBytes ? rawText.slice(0, params.maxBytes) : rawText;
    return {
      ok: response.ok,
      status: response.status,
      finalUrl: response.url || params.url,
      text: boundedText,
      headers: readHeadersMap(response.headers),
    };
  } finally {
    clearTimeout(timer);
  }
}

// =============================================================================
// DIAGNÓSTICO DE ERROS DE REDE (`fetch failed` + `err.cause`) E RETRY TRANSITÓRIO
// =============================================================================

const SENSITIVE_QUERY_PARAM_RE =
  /^(token|key|secret|password|passwd|pwd|authorization|auth|api_?key|access_?token|client_?secret)$/i;

const PERMANENT_TLS_OR_CONFIG_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_INVALID_URL',
]);

const TRANSIENT_NETWORK_CAUSE_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ABORT_ERR',
]);

const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504]);

/**
 * Remove credenciais (user:pass@) e parâmetros sensíveis de query string de uma URL antes de logar.
 */
export function sanitizeUrlForDiagnostics(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return parsed.toString();
  } catch {
    return sanitizeProxySecrets(trimmed);
  }
}

function readErrorRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  return value as Record<string, unknown>;
}

function readOptionalCodeString(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null;
  const raw = obj.code;
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  return null;
}

function readOptionalErrno(obj: Record<string, unknown> | null): number | string | null {
  if (!obj) return null;
  const raw = obj.errno;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  return null;
}

function readOptionalSyscall(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null;
  const raw = obj.syscall;
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  return null;
}

function readOptionalMessage(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null;
  const raw = obj.message;
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  return null;
}

/**
 * Extrai com segurança os detalhes da causa raiz de erros de rede do Undici/Node fetch
 * (ex.: `TypeError("fetch failed", { cause: { code: "ECONNRESET", errno: -104, syscall: "read", message: "..." } })`).
 */
export function formatNetworkErrorDetails(err: unknown): NetworkErrorDetails {
  const errObj = readErrorRecord(err);
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : readOptionalMessage(errObj) ?? 'Erro de rede';
  const message = sanitizeProxySecrets(rawMessage.trim() || 'Erro de rede');

  const causeObj = readErrorRecord(errObj?.cause);
  // Suporta AggregateError (ex.: Happy Eyeballs IPv4/IPv6 no Node 20+) pegando o primeiro sub-erro com código
  const nestedErrors = Array.isArray(causeObj?.errors) ? causeObj.errors : null;
  const firstNestedError = nestedErrors
    ? nestedErrors.map(readErrorRecord).find((e) => readOptionalCodeString(e) || readOptionalMessage(e)) ?? null
    : null;
  const deepCauseObj = readErrorRecord(causeObj?.cause);

  const cause_code =
    readOptionalCodeString(causeObj) ??
    readOptionalCodeString(firstNestedError) ??
    readOptionalCodeString(deepCauseObj) ??
    readOptionalCodeString(errObj) ??
    null;

  const cause_errno =
    readOptionalErrno(causeObj) ??
    readOptionalErrno(firstNestedError) ??
    readOptionalErrno(deepCauseObj) ??
    readOptionalErrno(errObj) ??
    null;

  const cause_syscall =
    readOptionalSyscall(causeObj) ??
    readOptionalSyscall(firstNestedError) ??
    readOptionalSyscall(deepCauseObj) ??
    readOptionalSyscall(errObj) ??
    null;

  const rawCauseMessage =
    readOptionalMessage(causeObj) ??
    readOptionalMessage(firstNestedError) ??
    readOptionalMessage(deepCauseObj) ??
    null;
  const cause_message = rawCauseMessage ? sanitizeProxySecrets(rawCauseMessage) : null;

  return {
    message,
    cause_code,
    cause_errno,
    cause_syscall,
    cause_message,
  };
}

/**
 * Formata uma linha legível de diagnóstico combinando `message` + `cause_*` sem vazar credenciais.
 */
export function formatNetworkErrorSummary(details: NetworkErrorDetails): string {
  const parts: string[] = [];
  if (details.cause_code) parts.push(`code=${details.cause_code}`);
  if (details.cause_syscall) parts.push(`syscall=${details.cause_syscall}`);
  if (details.cause_errno !== null) parts.push(`errno=${details.cause_errno}`);
  if (details.cause_message && details.cause_message !== details.message) {
    parts.push(`cause=${details.cause_message}`);
  }
  return parts.length > 0 ? `${details.message} (${parts.join(', ')})` : details.message;
}

/**
 * Determina se uma falha HTTP/rede é transitória e elegível para retry leve.
 * Nunca faz retry em erros 4xx (400, 403, 404, 429), WAF/CAPTCHA ou circuit breaker aberto.
 */
export function isTransientRetailError(input: {
  ok?: boolean;
  status?: number | null;
  errorCode?: string | null;
  wafBlockKind?: WafBlockKind;
  circuitBreakerSkipped?: boolean;
  networkError?: NetworkErrorDetails | null;
  error?: unknown;
}): boolean {
  if (input.ok === true) return false;
  if (input.circuitBreakerSkipped === true) return false;
  if (input.wafBlockKind && input.wafBlockKind !== 'none') return false;

  const status = typeof input.status === 'number' ? input.status : null;
  if (status !== null) {
    if (status >= 400 && status < 500) return false;
    return TRANSIENT_HTTP_STATUSES.has(status);
  }

  const errorCode = (input.errorCode ?? '').trim().toUpperCase();
  if (
    errorCode === 'DISALLOWED_URL' ||
    errorCode === 'CIRCUIT_BREAKER_OPEN' ||
    errorCode.startsWith('WAF_') ||
    errorCode === 'CAPTCHA' ||
    errorCode === 'RATE_LIMIT_429'
  ) {
    return false;
  }

  if (input.error instanceof Error && input.error.name === 'AbortError') {
    return true;
  }
  if (errorCode === 'TIMEOUT') {
    return true;
  }

  const netDetails =
    input.networkError ?? (input.error !== undefined ? formatNetworkErrorDetails(input.error) : null);
  const causeCode = (netDetails?.cause_code ?? '').trim().toUpperCase();
  if (causeCode) {
    if (PERMANENT_TLS_OR_CONFIG_ERROR_CODES.has(causeCode)) {
      return false;
    }
    if (causeCode.startsWith('UND_ERR_') || TRANSIENT_NETWORK_CAUSE_CODES.has(causeCode)) {
      return true;
    }
    // Outros códigos explícitos não-transitórios (ex.: ENOTFOUND de domínio inexistente) não entram em loop
    return false;
  }

  return errorCode === 'NETWORK_ERROR';
}

// =============================================================================
// FUNÇÃO PRINCIPAL: TRANSPORTE HTTP RESILIENTE COM FALLBACK SOB DEMANDA
// =============================================================================

export async function resilientRetailFetch(
  options: ResilientHttpRequestOptions,
): Promise<ResilientHttpResponse> {
  const nowFn = options.nowFn ?? (() => Date.now());
  const startedAtMs = nowFn();
  const envSource = options.envSource ?? process.env;
  const timeoutMs = Math.max(
    500,
    Math.min(45_000, Math.floor(options.timeoutMs ?? DEFAULT_RESILIENT_TIMEOUT_MS)),
  );
  const maxBytes = Math.max(
    4_096,
    Math.min(5 * 1024 * 1024, Math.floor(options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES)),
  );
  const method = options.method ?? 'GET';
  const acceptKind = options.acceptKind ?? 'json';
  const allowProxyFallback =
    options.allowProxyFallback !== undefined
      ? options.allowProxyFallback
      : options.provider !== 'sefaz_sp_free';

  // 1. Validação estrita de URL / SSRF antes de qualquer slot ou socket
  let safeUrl = options.url;
  if (options.validateUrl) {
    try {
      safeUrl = options.validateUrl(options.url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'URL bloqueada pela allowlist SSRF.';
      return {
        ok: false,
        status: null,
        finalUrl: options.url,
        text: '',
        headers: {},
        latencyMs: Math.max(0, nowFn() - startedAtMs),
        usedProxy: false,
        directAttempted: false,
        wafBlockKind: 'none',
        wafReason: null,
        circuitBreakerSkipped: false,
        circuitState: getCircuitBreakerSnapshot(options.provider, nowFn()).state,
        retryAfterMs: null,
        errorCode: 'DISALLOWED_URL',
        errorMessage: msg,
      };
    }
  }

  const serializedBody =
    options.body === undefined
      ? undefined
      : typeof options.body === 'string'
        ? options.body
        : JSON.stringify(options.body);

  const parsedTarget = new URL(safeUrl);
  const headers = buildCleanBrowserHeaders({
    acceptKind,
    referer: options.referer ?? `${parsedTarget.origin}/`,
    origin: options.origin,
    extraHeaders: options.extraHeaders,
  });
  if (
    method === 'POST' &&
    serializedBody !== undefined &&
    !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
  ) {
    headers['Content-Type'] = 'application/json';
  }

  const fetchFn: ResilientFetchLike =
    options.fetchFn ?? ((input, init) => fetch(input, init) as Promise<ResilientFetchLikeResponse>);

  // Em testes com fetchFn customizado e sem jitter explícito, evita atrasos artificiais
  const defaultMinJitter = options.fetchFn ? 0 : DEFAULT_MIN_JITTER_MS;
  const defaultMaxJitter = options.fetchFn ? 0 : DEFAULT_MAX_JITTER_MS;
  const minJitterMs = options.minJitterMs ?? defaultMinJitter;
  const maxJitterMs = options.maxJitterMs ?? defaultMaxJitter;
  // Concorrência estrita 1 por provedor por padrão para proteção anti-WAF
  const maxConcurrent = options.maxConcurrent ?? 1;

  // Helper de fallback sob demanda via Proxy Residencial BR (custo $0 enquanto não acionado)
  const tryProxyFallback = async (
    triggerBlockKind: WafBlockKind,
    triggerReason: string | null,
    directAttempted: boolean,
    circuitSkipped: boolean,
    retryAfterMs: number | null,
  ): Promise<ResilientHttpResponse | null> => {
    if (!allowProxyFallback) return null;
    const proxyConfig = getRetailerProxyRuntimeConfig(envSource, nowFn());
    const proxyUrl = parseConfiguredProxyUrl(envSource);
    const hasCustomProxyFn = typeof options.proxyFetchFn === 'function';

    if (!hasCustomProxyFn && (!proxyUrl || proxyConfig.mode === 'off')) {
      return null;
    }
    if (proxyConfig.mode === 'off' && !hasCustomProxyFn) {
      return null;
    }
    if (proxyConfig.daily_calls_today >= proxyConfig.daily_cap) {
      return null;
    }

    // Contabiliza a chamada sob demanda dentro do teto diário
    syncProxyDailyCounter(nowFn());
    proxyDailyCallsCount += 1;

    try {
      const proxyRes = hasCustomProxyFn
        ? await executeDirectFetch({
            url: safeUrl,
            method,
            headers,
            body: serializedBody,
            timeoutMs,
            maxBytes,
            fetchFn: options.proxyFetchFn!,
          })
        : await fetchViaHttpsConnectProxy({
            targetUrl: safeUrl,
            proxyUrl: proxyUrl!,
            method,
            headers,
            body: serializedBody,
            timeoutMs,
            maxBytes,
          });

      const proxyWaf = detectWafOrCaptchaResponse({
        status: proxyRes.status,
        bodyText: proxyRes.text,
        acceptKind,
        contentType: proxyRes.headers['content-type'] ?? null,
      });

      const okClean = proxyRes.ok && !proxyWaf.blocked;
      return {
        ok: okClean,
        status: proxyRes.status,
        finalUrl: proxyRes.finalUrl,
        text: proxyRes.text,
        headers: proxyRes.headers,
        latencyMs: Math.max(0, nowFn() - startedAtMs),
        usedProxy: true,
        directAttempted,
        wafBlockKind: proxyWaf.blocked ? proxyWaf.kind : triggerBlockKind,
        wafReason: proxyWaf.blocked ? proxyWaf.reason : triggerReason,
        circuitBreakerSkipped: circuitSkipped,
        circuitState: getCircuitBreakerSnapshot(options.provider, nowFn()).state,
        retryAfterMs:
          parseRetryAfterMs(proxyRes.headers['retry-after'], nowFn()) ?? retryAfterMs,
        errorCode: okClean
          ? null
          : proxyWaf.blocked
            ? `PROXY_${proxyWaf.kind.toUpperCase()}`
            : `PROXY_HTTP_${proxyRes.status}`,
        errorMessage: okClean
          ? null
          : proxyWaf.reason ?? `Fallback via proxy retornou HTTP ${proxyRes.status}.`,
      };
    } catch (err) {
      const safeErr = sanitizeProxySecrets(
        err instanceof Error ? err.message : 'Erro no fallback via proxy residencial.',
        proxyUrl?.toString(),
      );
      return {
        ok: false,
        status: null,
        finalUrl: safeUrl,
        text: '',
        headers: {},
        latencyMs: Math.max(0, nowFn() - startedAtMs),
        usedProxy: true,
        directAttempted,
        wafBlockKind: triggerBlockKind,
        wafReason: triggerReason,
        circuitBreakerSkipped: circuitSkipped,
        circuitState: getCircuitBreakerSnapshot(options.provider, nowFn()).state,
        retryAfterMs,
        errorCode: 'PROXY_TRANSPORT_ERROR',
        errorMessage: safeErr,
      };
    }
  };

  const circuitBreakerEnabled = options.circuitBreakerEnabled ?? true;

  // 2. Verifica Circuit Breaker antes de bater na rota direta
  const gateCheck = circuitBreakerEnabled
    ? checkCircuitAllowsDirectCall(options.provider, nowFn())
    : { allowed: true as const, state: 'closed' as const, isHalfOpenProbe: false };
  if (!gateCheck.allowed) {
    const snap = getCircuitBreakerSnapshot(options.provider, nowFn());
    // Se houver proxy residencial configurado e dentro do budget diário, usa como fallback
    const proxyFallbackResult = await tryProxyFallback(
      snap.last_block_kind !== 'none' ? snap.last_block_kind : 'waf_403',
      snap.last_block_reason,
      false,
      true,
      null,
    );
    if (proxyFallbackResult) {
      return proxyFallbackResult;
    }

    return {
      ok: false,
      status: null,
      finalUrl: safeUrl,
      text: '',
      headers: {},
      latencyMs: Math.max(0, nowFn() - startedAtMs),
      usedProxy: false,
      directAttempted: false,
      wafBlockKind: snap.last_block_kind,
      wafReason: snap.last_block_reason,
      circuitBreakerSkipped: true,
      circuitState: snap.state,
      retryAfterMs: null,
      errorCode: 'CIRCUIT_BREAKER_OPEN',
      errorMessage: `Circuit breaker aberto para ${options.provider} até ${snap.cooldown_until ?? 'fim do cooldown'}.`,
    };
  }

  // 3. Rota Direta (custo $0) com semáforo global por provedor + jitter + retry opcional em erro transitório
  const retryBackoffsMs = (options.transientRetryBackoffsMs ?? [])
    .map((ms) => Math.max(0, Math.floor(ms)))
    .filter((ms) => Number.isFinite(ms));
  const retrySleeper = options.retrySleepFn ?? sleepMs;
  const maxAttempts = 1 + retryBackoffsMs.length;

  const executeSingleDirectAttempt = async (attemptNumber: number): Promise<ResilientHttpResponse> => {
    const releaseSlot = await acquireProviderSlot({
      provider: options.provider,
      maxConcurrent,
      minJitterMs,
      maxJitterMs,
    });

    let directResult: {
      ok: boolean;
      status: number;
      finalUrl: string;
      text: string;
      headers: Record<string, string>;
    };

    try {
      const attemptHeaders =
        attemptNumber > 1 && options.forceConnectionCloseOnRetry !== false
          ? { ...headers, Connection: 'close' }
          : headers;
      directResult = await executeDirectFetch({
        url: safeUrl,
        method,
        headers: attemptHeaders,
        body: serializedBody,
        timeoutMs,
        maxBytes,
        fetchFn,
      });
    } catch (err) {
      const entry = getOrInitCircuit(options.provider);
      entry.halfOpenProbeInFlight = false;
      const isAbort = err instanceof Error && err.name === 'AbortError';
      const details = formatNetworkErrorDetails(err);
      const summary = formatNetworkErrorSummary(details);
      const message = isAbort
        ? `Timeout (${timeoutMs}ms) em ${parsedTarget.hostname}${details.cause_code ? ` (code=${details.cause_code})` : ''}`
        : `${summary} em ${parsedTarget.hostname}`;
      return {
        ok: false,
        status: null,
        finalUrl: safeUrl,
        text: '',
        headers: {},
        latencyMs: Math.max(0, nowFn() - startedAtMs),
        usedProxy: false,
        directAttempted: true,
        wafBlockKind: 'none',
        wafReason: null,
        circuitBreakerSkipped: false,
        circuitState: getCircuitBreakerSnapshot(options.provider, nowFn()).state,
        retryAfterMs: null,
        errorCode: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
        errorMessage: message,
        networkError: details,
        attempts: attemptNumber,
      };
    } finally {
      releaseSlot();
    }

    const retryAfterMs = parseRetryAfterMs(directResult.headers['retry-after'], nowFn());
    const wafCheck = detectWafOrCaptchaResponse({
      status: directResult.status,
      bodyText: directResult.text,
      acceptKind,
      contentType: directResult.headers['content-type'] ?? null,
    });

    if (wafCheck.blocked) {
      const snap = circuitBreakerEnabled
        ? recordProviderDirectBlock({
            provider: options.provider,
            kind: wafCheck.kind,
            reason: wafCheck.reason,
            retryAfterMs,
            nowMs: nowFn(),
            cooldownMs: options.circuitCooldownMs,
            openThreshold403: options.circuitOpenThreshold403,
          })
        : getCircuitBreakerSnapshot(options.provider, nowFn());

      const proxyFallbackResult = await tryProxyFallback(
        wafCheck.kind,
        wafCheck.reason,
        true,
        false,
        retryAfterMs,
      );
      if (proxyFallbackResult) {
        return { ...proxyFallbackResult, attempts: attemptNumber };
      }

      return {
        ok: false,
        status: directResult.status,
        finalUrl: directResult.finalUrl,
        text: directResult.text,
        headers: directResult.headers,
        latencyMs: Math.max(0, nowFn() - startedAtMs),
        usedProxy: false,
        directAttempted: true,
        wafBlockKind: wafCheck.kind,
        wafReason: wafCheck.reason,
        circuitBreakerSkipped: false,
        circuitState: snap.state,
        retryAfterMs,
        errorCode: wafCheck.kind.toUpperCase(),
        errorMessage: wafCheck.reason ?? `HTTP ${directResult.status} em ${parsedTarget.hostname}`,
        networkError: null,
        attempts: attemptNumber,
      };
    }

    // Resposta direta sem bloqueio WAF
    if (circuitBreakerEnabled) {
      if (directResult.ok) {
        recordProviderDirectSuccess(options.provider);
      } else {
        const entry = getOrInitCircuit(options.provider);
        entry.halfOpenProbeInFlight = false;
      }
    }

    return {
      ok: directResult.ok,
      status: directResult.status,
      finalUrl: directResult.finalUrl,
      text: directResult.text,
      headers: directResult.headers,
      latencyMs: Math.max(0, nowFn() - startedAtMs),
      usedProxy: false,
      directAttempted: true,
      wafBlockKind: 'none',
      wafReason: null,
      circuitBreakerSkipped: false,
      circuitState: getCircuitBreakerSnapshot(options.provider, nowFn()).state,
      retryAfterMs,
      errorCode: directResult.ok ? null : `HTTP_${directResult.status}`,
      errorMessage: directResult.ok ? null : `HTTP ${directResult.status} em ${parsedTarget.hostname}`,
      networkError: null,
      attempts: attemptNumber,
    };
  };

  let lastResponse = await executeSingleDirectAttempt(1);
  for (let attemptIdx = 1; attemptIdx < maxAttempts; attemptIdx += 1) {
    if (lastResponse.ok || !isTransientRetailError(lastResponse)) {
      break;
    }
    const backoffMs = retryBackoffsMs[attemptIdx - 1] ?? 0;
    if (backoffMs > 0) {
      await retrySleeper(backoffMs);
    }
    lastResponse = await executeSingleDirectAttempt(attemptIdx + 1);
  }

  return lastResponse;
}

// =============================================================================
// UTILITÁRIOS DE IN-FLIGHT COALESCING & MICRO-CACHE EM MEMÓRIA (CUSTO ZERO)
// =============================================================================

export class BoundedMemoryCache<T> {
  private readonly store = new Map<string, { value: T; expiresAtMs: number }>();
  private readonly maxEntries: number;

  constructor(maxEntries = 600) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  get(key: string, nowMs = Date.now()): { hit: true; value: T } | { hit: false } {
    const entry = this.store.get(key);
    if (!entry) return { hit: false };
    if (nowMs >= entry.expiresAtMs) {
      this.store.delete(key);
      return { hit: false };
    }
    return { hit: true, value: entry.value };
  }

  set(key: string, value: T, ttlMs: number, nowMs = Date.now()): void {
    if (ttlMs <= 0) return;
    if (this.store.size >= this.maxEntries && !this.store.has(key)) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, { value, expiresAtMs: nowMs + ttlMs });
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}

export class InFlightCoalescer<T> {
  private readonly inflight = new Map<string, Promise<T>>();

  run(key: string, factory: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) {
      return existing;
    }
    const promise = factory().finally(() => {
      if (this.inflight.get(key) === promise) {
        this.inflight.delete(key);
      }
    });
    this.inflight.set(key, promise);
    return promise;
  }

  clear(): void {
    this.inflight.clear();
  }
}

/**
 * Reinicia estado em memória (circuit breakers, semáforos, cota diária de proxy e rotação de UA)
 * exclusivamente para isolamento de testes unitários.
 */
export function resetResilientHttpRuntimeState(): void {
  circuitByProvider.clear();
  providerGates.clear();
  proxyDailyDateKey = '';
  proxyDailyCallsCount = 0;
  profileRotationCursor = 0;
}
