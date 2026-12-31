import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BATCH_HUMAN_MAX_JITTER_MS,
  BATCH_HUMAN_MIN_JITTER_MS,
  BoundedMemoryCache,
  InFlightCoalescer,
  buildCleanBrowserHeaders,
  computeHumanJitterMs,
  detectWafOrCaptchaResponse,
  formatNetworkErrorDetails,
  getCircuitBreakerSnapshot,
  getNextCleanBrowserProfile,
  getRetailerProxyRuntimeConfig,
  isTransientRetailError,
  isWafBackoffHttpStatus,
  parseRetryAfterMs,
  resetResilientHttpRuntimeState,
  resilientRetailFetch,
  sanitizeProxySecrets,
  sanitizeUrlForDiagnostics,
  waitHumanJitter,
  type ResilientFetchLike,
} from './retailHttpClient.ts';
import {
  InMemoryApiTelemetryStore,
  buildIntegrationsHealthReport,
  flushApiTelemetryNow,
  invalidateIntegrationsHealthCache,
  pingExternalApiProvider,
  recordExternalApiCacheHitSaved,
  recordExternalApiCall,
  setApiTelemetryStoreForTests,
} from './apiTelemetryService.ts';
import {
  STORE_LOOKUP_TIMEOUT_MS,
  STORE_LOOKUP_TRANSIENT_RETRY_BACKOFFS_MS,
} from './catalogCommercialEnricher.ts';
import {
  DEFAULT_STORE_TREE_RETRY_BACKOFFS_MS,
  syncAllStoreCategoryTrees,
  type StoreCategoryProvider,
  type StoreCategoryTreeDoc,
  type StoreCategoryTreeStore,
} from './storeCategoryTreeService.ts';
import {
  buildUserAppMirrorPayload,
  type UserAppMirrorRawSnapshot,
} from '../functions/userAppMirrorRoutes.ts';

function makeMockResponse(params: {
  status: number;
  body?: string;
  headers?: Record<string, string>;
  url?: string;
}) {
  const status = params.status;
  const body = params.body ?? '';
  const lowerHeaders = new Map<string, string>();
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    lowerHeaders.set(k.toLowerCase(), v);
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    url: params.url ?? 'https://www.mambo.com.br/api/test',
    headers: {
      get: (name: string) => lowerHeaders.get(name.toLowerCase()) ?? null,
    },
    text: async () => body,
  };
}

test('retailHttpClient: rotação limpa de headers BR sem User-Agent de bot e ping limpo', async () => {
  resetResilientHttpRuntimeState();

  const p1 = getNextCleanBrowserProfile();
  const p2 = getNextCleanBrowserProfile();
  assert.notEqual(p1.userAgent, p2.userAgent, 'Perfis de navegador devem rotacionar');
  assert.ok(!/healthcheck|bot|recompra-core/i.test(p1.userAgent));

  const headers = buildCleanBrowserHeaders({
    acceptKind: 'json',
    referer: 'https://www.mambo.com.br/',
  });
  assert.ok((headers['Accept-Language'] ?? '').includes('pt-BR'));
  assert.equal(headers.Accept, 'application/json, text/plain, */*');
  assert.equal(headers.Referer, 'https://www.mambo.com.br/');

  // Valida que pingExternalApiProvider não envia User-Agent de bot
  let seenPingUa = '';
  const pingResult = await pingExternalApiProvider('mambo', {
    fetchFn: async (_url, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenPingUa = hdrs['User-Agent'] ?? hdrs['user-agent'] ?? '';
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(pingResult.ok, true);
  assert.ok(seenPingUa.length > 20);
  assert.ok(!/recompra-core-healthcheck/i.test(seenPingUa));
});

test('retailHttpClient: detecção unificada de WAF 403/429/Cloudflare/CAPTCHA e Retry-After', () => {
  const waf403 = detectWafOrCaptchaResponse({
    status: 403,
    bodyText: 'Access Denied - Akamai Reference #18.1234',
    acceptKind: 'json',
    contentType: 'text/html',
  });
  assert.equal(waf403.blocked, true);
  assert.equal(waf403.kind, 'waf_403');

  const rate429 = detectWafOrCaptchaResponse({
    status: 429,
    bodyText: 'Too Many Requests',
    acceptKind: 'json',
    contentType: 'text/plain',
  });
  assert.equal(rate429.blocked, true);
  assert.equal(rate429.kind, 'rate_limit_429');

  const captcha = detectWafOrCaptchaResponse({
    status: 200,
    bodyText: '<html><body><div class="g-recaptcha">Não sou um robô</div></body></html>',
    acceptKind: 'html',
    contentType: 'text/html',
  });
  assert.equal(captcha.blocked, true);
  assert.equal(captcha.kind, 'captcha');

  const jsonGotChallenge = detectWafOrCaptchaResponse({
    status: 200,
    bodyText: '<html><title>Just a moment...</title>Cloudflare challenge</html>',
    acceptKind: 'json',
    contentType: 'text/html',
  });
  assert.equal(jsonGotChallenge.blocked, true);
  assert.equal(jsonGotChallenge.kind, 'waf_challenge');

  const cleanJson = detectWafOrCaptchaResponse({
    status: 200,
    bodyText: '[{"productName":"Produto Teste"}]',
    acceptKind: 'json',
    contentType: 'application/json',
  });
  assert.equal(cleanJson.blocked, false);
  assert.equal(cleanJson.kind, 'none');

  assert.equal(parseRetryAfterMs('45'), 45_000);
  const nowMs = Date.UTC(2026, 11, 12, 12, 0, 0);
  const futureDate = new Date(nowMs + 90_000).toUTCString();
  assert.equal(parseRetryAfterMs(futureDate, nowMs), 90_000);
});

test('retailHttpClient: Circuit Breaker abre em 403/429, pula chamadas diretas e recupera via half_open', async () => {
  resetResilientHttpRuntimeState();
  let fakeNow = Date.UTC(2026, 11, 12, 10, 0, 0);
  let directCalls = 0;

  const mock403Fetch: ResilientFetchLike = async () => {
    directCalls += 1;
    return makeMockResponse({ status: 403, body: 'Access Denied' });
  };

  // 1º 403 (threshold padrão = 2) -> ainda fechado
  const r1 = await resilientRetailFetch({
    provider: 'mambo',
    url: 'https://www.mambo.com.br/api/catalog_system/pub/products/search?ft=teste',
    acceptKind: 'json',
    fetchFn: mock403Fetch,
    envSource: {},
    nowFn: () => fakeNow,
    circuitCooldownMs: 60_000,
    circuitOpenThreshold403: 2,
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.wafBlockKind, 'waf_403');
  assert.equal(r1.circuitState, 'closed');

  // 2º 403 -> abre o circuit breaker
  const r2 = await resilientRetailFetch({
    provider: 'mambo',
    url: 'https://www.mambo.com.br/api/catalog_system/pub/products/search?ft=teste2',
    acceptKind: 'json',
    fetchFn: mock403Fetch,
    envSource: {},
    nowFn: () => fakeNow,
    circuitCooldownMs: 60_000,
    circuitOpenThreshold403: 2,
  });
  assert.equal(r2.circuitState, 'open');
  assert.equal(directCalls, 2);

  // 3ª chamada durante cooldown -> pulada sem bater na rede direta
  const r3 = await resilientRetailFetch({
    provider: 'mambo',
    url: 'https://www.mambo.com.br/api/catalog_system/pub/products/search?ft=teste3',
    acceptKind: 'json',
    fetchFn: mock403Fetch,
    envSource: {},
    nowFn: () => fakeNow + 5_000,
    circuitCooldownMs: 60_000,
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.circuitBreakerSkipped, true);
  assert.equal(r3.errorCode, 'CIRCUIT_BREAKER_OPEN');
  assert.equal(directCalls, 2, 'Chamada com circuito aberto não deve tocar o fetch direto');

  // Após cooldown -> entra em half_open e fecha ao receber 200 OK
  fakeNow += 65_000;
  assert.equal(getCircuitBreakerSnapshot('mambo', fakeNow).state, 'half_open');

  const r4 = await resilientRetailFetch({
    provider: 'mambo',
    url: 'https://www.mambo.com.br/api/catalog_system/pub/products/search?ft=teste4',
    acceptKind: 'json',
    fetchFn: async () => {
      directCalls += 1;
      return makeMockResponse({
        status: 200,
        body: '[{"productName":"Item OK"}]',
        headers: { 'content-type': 'application/json' },
      });
    },
    envSource: {},
    nowFn: () => fakeNow,
  });
  assert.equal(r4.ok, true);
  assert.equal(r4.circuitState, 'closed');
  assert.equal(directCalls, 3);
});

test('retailHttpClient: proxy fallback sob demanda (custo $0 no direto, ativa no 403/429, respeita teto diário e redige segredos)', async () => {
  resetResilientHttpRuntimeState();
  const secretProxyUrl = 'https://usuario_secreto:senha_super_secreta@proxy-br.exemplo.net:8443';
  const envWithProxy: NodeJS.ProcessEnv = {
    RETAILER_PROXY_URL: secretProxyUrl,
    RETAILER_PROXY_MODE: 'fallback_only',
    RETAILER_PROXY_DAILY_MAX_CALLS: '2',
  };

  // Config sanitizada nunca vaza credenciais nem URL completa
  const runtimeCfg = getRetailerProxyRuntimeConfig(envWithProxy);
  assert.equal(runtimeCfg.configured, true);
  assert.equal(runtimeCfg.mode, 'fallback_only');
  assert.equal(runtimeCfg.daily_cap, 2);
  assert.equal(runtimeCfg.host_label, 'proxy-br.exemplo.net:8443');
  assert.ok(!JSON.stringify(runtimeCfg).includes('senha_super_secreta'));
  assert.ok(!JSON.stringify(runtimeCfg).includes('usuario_secreto'));

  const sanitized = sanitizeProxySecrets(`Falha ao conectar em ${secretProxyUrl}`, secretProxyUrl);
  assert.ok(!sanitized.includes('senha_super_secreta'));
  assert.ok(!sanitized.includes('usuario_secreto'));

  // 1. Chamada direta OK -> proxy NUNCA é chamado (custo $0)
  let proxyCalls = 0;
  const okDirect = await resilientRetailFetch({
    provider: 'paodeacucar',
    url: 'https://api.vendas.gpa.digital/pa/v4/products/ecom/search?terms=cafe',
    acceptKind: 'json',
    envSource: envWithProxy,
    fetchFn: async () =>
      makeMockResponse({
        status: 200,
        body: '{"products":[]}',
        headers: { 'content-type': 'application/json' },
      }),
    proxyFetchFn: async () => {
      proxyCalls += 1;
      return makeMockResponse({ status: 200, body: '{"products":[]}' });
    },
  });
  assert.equal(okDirect.ok, true);
  assert.equal(okDirect.usedProxy, false);
  assert.equal(proxyCalls, 0);

  // 2. Direto retorna 429 -> abre circuito e aciona proxy fallback (chamada 1/2)
  const fallback1 = await resilientRetailFetch({
    provider: 'paodeacucar',
    url: 'https://api.vendas.gpa.digital/pa/v4/products/ecom/search?terms=arroz',
    acceptKind: 'json',
    envSource: envWithProxy,
    fetchFn: async () =>
      makeMockResponse({
        status: 429,
        body: 'Rate limit exceeded',
        headers: { 'retry-after': '120' },
      }),
    proxyFetchFn: async () => {
      proxyCalls += 1;
      return makeMockResponse({
        status: 200,
        body: '{"products":[{"name":"Arroz Teste"}]}',
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(fallback1.ok, true);
  assert.equal(fallback1.usedProxy, true);
  assert.equal(proxyCalls, 1);

  // 3. Circuito já aberto -> pula direto e usa proxy fallback (chamada 2/2)
  const fallback2 = await resilientRetailFetch({
    provider: 'paodeacucar',
    url: 'https://api.vendas.gpa.digital/pa/v4/products/ecom/search?terms=feijao',
    acceptKind: 'json',
    envSource: envWithProxy,
    fetchFn: async () => {
      throw new Error('Não deveria chamar fetch direto com circuito aberto');
    },
    proxyFetchFn: async () => {
      proxyCalls += 1;
      return makeMockResponse({
        status: 200,
        body: '{"products":[{"name":"Feijao Teste"}]}',
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(fallback2.ok, true);
  assert.equal(fallback2.usedProxy, true);
  assert.equal(fallback2.circuitBreakerSkipped, true);
  assert.equal(proxyCalls, 2);

  // 4. Teto diário atingido (2/2) -> proxy bloqueado pelo budget, retorna CIRCUIT_BREAKER_OPEN
  const capReached = await resilientRetailFetch({
    provider: 'paodeacucar',
    url: 'https://api.vendas.gpa.digital/pa/v4/products/ecom/search?terms=leite',
    acceptKind: 'json',
    envSource: envWithProxy,
    fetchFn: async () => makeMockResponse({ status: 200, body: '{}' }),
    proxyFetchFn: async () => {
      proxyCalls += 1;
      return makeMockResponse({ status: 200, body: '{}' });
    },
  });
  assert.equal(capReached.ok, false);
  assert.equal(capReached.usedProxy, false);
  assert.equal(capReached.errorCode, 'CIRCUIT_BREAKER_OPEN');
  assert.equal(proxyCalls, 2);
});

test('retailHttpClient: allowlist SSRF, semáforo de concorrência, cache limitado e coalescing', async () => {
  resetResilientHttpRuntimeState();

  // SSRF bloqueado antes de qualquer chamada
  let fetched = false;
  const blocked = await resilientRetailFetch({
    provider: 'stmarche',
    url: 'http://169.254.169.254/latest/meta-data/',
    validateUrl: (raw) => {
      if (!raw.startsWith('https://marche.com.br/')) throw new Error('Host não autorizado');
      return raw;
    },
    fetchFn: async () => {
      fetched = true;
      return makeMockResponse({ status: 200, body: '{}' });
    },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, 'DISALLOWED_URL');
  assert.equal(fetched, false);

  // Semáforo maxConcurrent: 1 garante execução serial por provedor
  let active = 0;
  let maxSeen = 0;
  const slowFetch: ResilientFetchLike = async () => {
    active += 1;
    maxSeen = Math.max(maxSeen, active);
    await new Promise((resolve) => setTimeout(resolve, 25));
    active -= 1;
    return makeMockResponse({
      status: 200,
      body: '[]',
      headers: { 'content-type': 'application/json' },
    });
  };

  await Promise.all([
    resilientRetailFetch({
      provider: 'naturaldaterra',
      url: 'https://www.naturaldaterra.com.br/api/a',
      maxConcurrent: 1,
      fetchFn: slowFetch,
    }),
    resilientRetailFetch({
      provider: 'naturaldaterra',
      url: 'https://www.naturaldaterra.com.br/api/b',
      maxConcurrent: 1,
      fetchFn: slowFetch,
    }),
  ]);
  assert.equal(maxSeen, 1, 'Semáforo maxConcurrent=1 deve serializar chamadas concorrentes');

  // BoundedMemoryCache TTL + evicção
  const cache = new BoundedMemoryCache<string>(16);
  cache.set('k1', 'v1', 1000, 100);
  assert.deepEqual(cache.get('k1', 500), { hit: true, value: 'v1' });
  assert.deepEqual(cache.get('k1', 1200), { hit: false });

  // InFlightCoalescer dedupe concorrente
  const coalescer = new InFlightCoalescer<number>();
  let factoryCalls = 0;
  const [a, b, c] = await Promise.all([
    coalescer.run('same-key', async () => {
      factoryCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return 42;
    }),
    coalescer.run('same-key', async () => {
      factoryCalls += 1;
      return 99;
    }),
    coalescer.run('same-key', async () => {
      factoryCalls += 1;
      return 100;
    }),
  ]);
  assert.equal(factoryCalls, 1);
  assert.equal(a, 42);
  assert.equal(b, 42);
  assert.equal(c, 42);
});

test('retailHttpClient: helper de jitter humano (1200–2800 ms), detector de 403/429 e concorrência padrão 1 por provedor', async () => {
  resetResilientHttpRuntimeState();

  assert.equal(BATCH_HUMAN_MIN_JITTER_MS, 1_200);
  assert.equal(BATCH_HUMAN_MAX_JITTER_MS, 2_800);
  assert.equal(computeHumanJitterMs(1_200, 2_800, () => 0), 1_200);
  assert.equal(computeHumanJitterMs(1_200, 2_800, () => 0.5), 2_000);
  assert.equal(computeHumanJitterMs(1_200, 2_800, () => 0.999999), 2_800);

  const slept: number[] = [];
  const waitedMs = await waitHumanJitter({
    randomFn: () => 0.25,
    sleepFn: async (ms) => {
      slept.push(ms);
    },
  });
  assert.ok(waitedMs >= 1_200 && waitedMs <= 2_800);
  assert.deepEqual(slept, [waitedMs]);

  assert.equal(isWafBackoffHttpStatus(403), true);
  assert.equal(isWafBackoffHttpStatus(429), true);
  assert.equal(isWafBackoffHttpStatus(200), false);
  assert.equal(isWafBackoffHttpStatus(404), false);
  assert.equal(isWafBackoffHttpStatus(500), false);

  // Sem passar maxConcurrent explícito, o padrão agora é estritamente 1 por provedor
  let active = 0;
  let maxSeen = 0;
  const serialFetch: ResilientFetchLike = async () => {
    active += 1;
    maxSeen = Math.max(maxSeen, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    return makeMockResponse({ status: 200, body: '{}' });
  };

  await Promise.all([
    resilientRetailFetch({
      provider: 'paodeacucar',
      url: 'https://api.vendas.gpa.digital/pa/search/category-page',
      fetchFn: serialFetch,
    }),
    resilientRetailFetch({
      provider: 'paodeacucar',
      url: 'https://api.vendas.gpa.digital/pa/search/category-page',
      fetchFn: serialFetch,
    }),
  ]);
  assert.equal(maxSeen, 1, 'Concorrência padrão por provedor deve ser estritamente 1');
});

test('apiTelemetryService: consolida contadores de WAF 403/429/CAPTCHA, Cache Hits e Proxy Fallback', async () => {
  resetResilientHttpRuntimeState();
  invalidateIntegrationsHealthCache();

  const store = new InMemoryApiTelemetryStore();
  setApiTelemetryStoreForTests(store);

  const now = new Date();
  recordExternalApiCall({
    provider: 'mambo',
    operation: 'catalog_live_search_text',
    ok: false,
    httpStatus: 403,
    latencyMs: 120,
    wafBlockKind: 'waf_403',
    errorCode: 'WAF_403',
    errorMessage: 'HTTP 403 Forbidden',
    at: now,
  });
  recordExternalApiCall({
    provider: 'paodeacucar',
    operation: 'catalog_live_search_gtin',
    ok: true,
    httpStatus: 200,
    latencyMs: 410,
    wafBlockKind: 'rate_limit_429',
    usedProxy: true,
    at: now,
  });
  recordExternalApiCall({
    provider: 'sefaz_sp_free',
    operation: 'sefaz_fiscal_details',
    ok: false,
    httpStatus: 200,
    latencyMs: 300,
    wafBlockKind: 'captcha',
    errorCode: 'SEFAZ_CAPTCHA',
    errorMessage: 'CAPTCHA detectado',
    at: now,
  });
  recordExternalApiCacheHitSaved('mambo', 3, now);

  await flushApiTelemetryNow(store);
  const report = await buildIntegrationsHealthReport({ store, force: true });

  assert.equal(report.summary.waf_blocks_today_total, 1);
  assert.equal(report.summary.rate_limits_today_total, 1);
  assert.equal(report.summary.captcha_blocks_today_total, 1);
  assert.equal(report.summary.proxy_fallback_today_calls, 1);
  assert.equal(report.summary.proxy_fallback_today_ok, 1);
  assert.equal(report.summary.cache_hits_today_saved, 3);

  const mambo = report.providers.find((p) => p.id === 'mambo');
  assert.ok(mambo);
  assert.equal(mambo.today.waf_blocks_403, 1);
  assert.equal(mambo.today.cache_hits_saved, 3);
  assert.ok(mambo.circuit_breaker !== null);

  setApiTelemetryStoreForTests(null);
  invalidateIntegrationsHealthCache();
});

test('userAppMirrorRoutes: expõe selectedInterests e selectedInterestsUpdatedAt em leitura sem afetar basal/previsões', () => {
  const snapshot: UserAppMirrorRawSnapshot = {
    userDoc: {
      id: 'uid_interesses_01',
      displayName: 'Maria Teste',
      email: 'maria@exemplo.com',
      legalConsentAccepted: true,
      selectedInterests: ['  Vinhos ', 'cafes_especiais', 'vinhos', '', 'Orgânicos'],
      selectedInterestsUpdatedAt: '2026-12-10T15:30:00.000Z',
    },
    householdProfileDoc: null,
    metricsDocs: [],
    comprasDocs: [],
    feedbackDocs: [],
    itemPreferenceDocs: [],
    shoppingSessionDocs: [],
  };

  const payload = buildUserAppMirrorPayload(
    'uid_interesses_01',
    snapshot,
    '2026-12-12T12:00:00.000Z',
    false,
  );

  assert.deepEqual(payload.user.selectedInterests, ['Vinhos', 'cafes_especiais', 'Orgânicos']);
  assert.equal(payload.user.selectedInterestsUpdatedAt, '2026-12-10T15:30:00.000Z');
  assert.equal(payload.counts.metrics_total, 0);
  assert.equal(payload.household_profile.has_profile, false);

  // Usuário sem selectedInterests -> lista vazia e timestamp nulo
  const emptyPayload = buildUserAppMirrorPayload(
    'uid_sem_interesses',
    {
      ...snapshot,
      userDoc: { id: 'uid_sem_interesses', displayName: 'João' },
    },
    '2026-12-12T12:00:00.000Z',
    false,
  );
  assert.deepEqual(emptyPayload.user.selectedInterests, []);
  assert.equal(emptyPayload.user.selectedInterestsUpdatedAt, null);
});

test('formatNetworkErrorDetails: extrai cause_code, cause_errno, cause_syscall e cause_message de TypeError("fetch failed") e sanitiza URL', () => {
  const undiciResetErr = new TypeError('fetch failed', {
    cause: {
      code: 'ECONNRESET',
      errno: -104,
      syscall: 'read',
      message: 'read ECONNRESET',
    },
  });

  const details = formatNetworkErrorDetails(undiciResetErr);
  assert.equal(details.message, 'fetch failed');
  assert.equal(details.cause_code, 'ECONNRESET');
  assert.equal(details.cause_errno, -104);
  assert.equal(details.cause_syscall, 'read');
  assert.equal(details.cause_message, 'read ECONNRESET');

  // Erro direto sem cause (ex.: err.code = 'UND_ERR_CONNECT_TIMEOUT')
  const directCodeErr = Object.assign(new Error('Connect Timeout Error'), {
    code: 'UND_ERR_CONNECT_TIMEOUT',
  });
  const directDetails = formatNetworkErrorDetails(directCodeErr);
  assert.equal(directDetails.cause_code, 'UND_ERR_CONNECT_TIMEOUT');
  assert.equal(directDetails.cause_errno, null);
  assert.equal(directDetails.cause_syscall, null);

  // Sanitização de URL remove credenciais e segredos de query string
  const safeUrl = sanitizeUrlForDiagnostics(
    'https://user:supersecret@api.vendas.gpa.digital/pa/search/search?terms=leite&api_key=abc123&token=xyz',
  );
  assert.ok(safeUrl !== null);
  assert.ok(!safeUrl.includes('supersecret'));
  assert.ok(!safeUrl.includes('abc123'));
  assert.ok(!safeUrl.includes('xyz'));
  assert.ok(safeUrl.includes('api.vendas.gpa.digital/pa/search/search'));
});

test('resilientRetailFetch: faz retry leve apenas em erros transitórios (ECONNRESET, AbortError, 503) e NUNCA faz retry em 400/403/404 ou CERT_HAS_EXPIRED', async () => {
  resetResilientHttpRuntimeState();
  assert.equal(STORE_LOOKUP_TIMEOUT_MS, 12_000);
  assert.deepEqual(STORE_LOOKUP_TRANSIENT_RETRY_BACKOFFS_MS, [400]);

  // 1) ECONNRESET transitório -> faz 1 retry com backoff de 400ms e recupera
  let resetCalls = 0;
  const resetSleeps: number[] = [];
  const resReset = await resilientRetailFetch({
    provider: 'paodeacucar',
    url: 'https://api.vendas.gpa.digital/pa/v4/products/ecom/search?terms=cafe',
    acceptKind: 'json',
    circuitBreakerEnabled: false,
    transientRetryBackoffsMs: STORE_LOOKUP_TRANSIENT_RETRY_BACKOFFS_MS,
    retrySleepFn: async (ms) => {
      resetSleeps.push(ms);
    },
    fetchFn: async () => {
      resetCalls += 1;
      if (resetCalls === 1) {
        throw new TypeError('fetch failed', {
          cause: { code: 'ECONNRESET', errno: -104, syscall: 'read', message: 'read ECONNRESET' },
        });
      }
      return makeMockResponse({
        status: 200,
        body: '{"products":[]}',
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(resReset.ok, true);
  assert.equal(resetCalls, 2);
  assert.equal(resReset.attempts, 2);
  assert.deepEqual(resetSleeps, [400]);

  // 2) AbortError (timeout) -> faz 1 retry com 400ms e recupera
  let timeoutCalls = 0;
  const timeoutSleeps: number[] = [];
  const resTimeout = await resilientRetailFetch({
    provider: 'mambo',
    url: 'https://www.mambo.com.br/api/catalog_system/pub/products/search?ft=leite',
    acceptKind: 'json',
    circuitBreakerEnabled: false,
    transientRetryBackoffsMs: [400],
    retrySleepFn: async (ms) => {
      timeoutSleeps.push(ms);
    },
    fetchFn: async () => {
      timeoutCalls += 1;
      if (timeoutCalls === 1) {
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      return makeMockResponse({
        status: 200,
        body: '[]',
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(resTimeout.ok, true);
  assert.equal(timeoutCalls, 2);
  assert.deepEqual(timeoutSleeps, [400]);

  // 3) HTTP 503 -> faz 1 retry com 400ms e recupera
  let status503Calls = 0;
  const res503 = await resilientRetailFetch({
    provider: 'stmarche',
    url: 'https://www.marche.com.br/search/suggest.json?q=arroz',
    acceptKind: 'json',
    circuitBreakerEnabled: false,
    transientRetryBackoffsMs: [400],
    retrySleepFn: async () => undefined,
    fetchFn: async () => {
      status503Calls += 1;
      if (status503Calls === 1) {
        return makeMockResponse({ status: 503, body: 'Service Unavailable' });
      }
      return makeMockResponse({
        status: 200,
        body: '{"resources":{"results":{"products":[]}}}',
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(res503.ok, true);
  assert.equal(status503Calls, 2);

  // 4) HTTP 403 e 404 (e 400) -> ZERO retry (apenas 1 chamada)
  for (const statusCode of [400, 403, 404] as const) {
    let calls4xx = 0;
    const sleeps4xx: number[] = [];
    const res4xx = await resilientRetailFetch({
      provider: 'paodeacucar',
      url: 'https://api.vendas.gpa.digital/pa/search/search',
      acceptKind: 'json',
      allowProxyFallback: false,
      circuitBreakerEnabled: false,
      transientRetryBackoffsMs: [400],
      retrySleepFn: async (ms) => {
        sleeps4xx.push(ms);
      },
      fetchFn: async () => {
        calls4xx += 1;
        return makeMockResponse({ status: statusCode, body: `HTTP ${statusCode}` });
      },
    });
    assert.equal(res4xx.ok, false);
    assert.equal(res4xx.status, statusCode);
    assert.equal(calls4xx, 1, `HTTP ${statusCode} não deve disparar retry`);
    assert.deepEqual(sleeps4xx, []);
  }

  // 5) Erro permanente TLS (CERT_HAS_EXPIRED) -> NÃO faz retry e expõe cause_code no retorno
  let tlsCalls = 0;
  const resTls = await resilientRetailFetch({
    provider: 'paodeacucar',
    url: 'https://api.vendas.gpa.digital/pa/search/search',
    acceptKind: 'json',
    circuitBreakerEnabled: false,
    transientRetryBackoffsMs: [400],
    retrySleepFn: async () => undefined,
    fetchFn: async () => {
      tlsCalls += 1;
      throw new TypeError('fetch failed', {
        cause: {
          code: 'CERT_HAS_EXPIRED',
          message: 'certificate has expired',
        },
      });
    },
  });
  assert.equal(resTls.ok, false);
  assert.equal(tlsCalls, 1);
  assert.equal(resTls.networkError?.cause_code, 'CERT_HAS_EXPIRED');
  assert.ok((resTls.errorMessage ?? '').includes('CERT_HAS_EXPIRED'));
  assert.equal(
    isTransientRetailError({
      ok: false,
      status: null,
      errorCode: 'NETWORK_ERROR',
      networkError: resTls.networkError,
    }),
    false,
  );
});

test('syncAllStoreCategoryTrees: aplica retry com backoff (1s, 2.5s) em erro transitório e grava URL + cause_code na telemetria quando falha', async () => {
  resetResilientHttpRuntimeState();
  assert.deepEqual(DEFAULT_STORE_TREE_RETRY_BACKOFFS_MS, [1_000, 2_500]);

  const telemetryStore = new InMemoryApiTelemetryStore();
  setApiTelemetryStoreForTests(telemetryStore);

  const docs = new Map<string, StoreCategoryTreeDoc>();
  const treeStore: StoreCategoryTreeStore = {
    async getTree(slug) {
      return docs.get(slug) ?? null;
    },
    async listTrees() {
      return Array.from(docs.values());
    },
    async saveTree(doc) {
      docs.set(doc.rede_slug, doc);
    },
  };

  const singleEndpointPda: StoreCategoryProvider = {
    slug: 'paodeacucar',
    name: 'Pão de Açúcar',
    platform: 'gpa_api',
    gpcMatchers: [],
    endpoints: ['https://api.vendas.gpa.digital/pa/v4/products/categories/ecom?storeId=461'],
    parsePayload: () => [],
  };

  let attempts = 0;
  const recordedBackoffs: number[] = [];

  const syncRes = await syncAllStoreCategoryTrees({
    store: treeStore,
    providers: [singleEndpointPda],
    delayBetweenNetworksMs: 0,
    delayBetweenEndpointsMs: 0,
    retrySleepFn: async (ms) => {
      recordedBackoffs.push(ms);
    },
    fetchFn: async () => {
      attempts += 1;
      throw new TypeError('fetch failed', {
        cause: {
          code: 'UND_ERR_CONNECT_TIMEOUT',
          errno: -110,
          syscall: 'connect',
          message: 'Connect Timeout Error',
        },
      });
    },
  });

  // 1 tentativa inicial + 2 retries extras com backoffs [1000, 2500]
  assert.equal(attempts, 3);
  assert.deepEqual(recordedBackoffs, [1_000, 2_500]);
  assert.equal(syncRes.failed, 1);
  assert.ok((syncRes.results[0]?.error_message ?? '').includes('UND_ERR_CONNECT_TIMEOUT'));
  assert.ok(
    (syncRes.results[0]?.error_message ?? '').includes(
      'https://api.vendas.gpa.digital/pa/v4/products/categories/ecom?storeId=461',
    ),
  );

  await flushApiTelemetryNow(telemetryStore);
  const report = await buildIntegrationsHealthReport({ store: telemetryStore, force: true });
  const pdaError = report.recent_errors.find(
    (e) => e.provider === 'paodeacucar' && e.operation === 'sync_category_tree',
  );
  assert.ok(pdaError);
  assert.equal(pdaError.error_code, 'TREE_SYNC_FAILED');
  assert.equal(pdaError.cause_code, 'UND_ERR_CONNECT_TIMEOUT');
  assert.equal(pdaError.cause_errno, -110);
  assert.equal(pdaError.cause_syscall, 'connect');
  assert.equal(
    pdaError.url,
    'https://api.vendas.gpa.digital/pa/v4/products/categories/ecom?storeId=461',
  );

  setApiTelemetryStoreForTests(null);
  invalidateIntegrationsHealthCache();
});

