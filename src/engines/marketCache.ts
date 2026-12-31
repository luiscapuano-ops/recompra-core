import { stripDiacritics } from './ingestion.ts';

export const MARKET_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

export type StoreOfferPriceBasis = 'PER_PACK' | 'PER_WEIGHT' | 'PER_VOLUME';

export interface MarketPriceRecord {
  market: string;
  product_type_key: string;
  price: number;
  effective_price?: number;
  preco_oferta?: number;
  regular_price?: number;
  preco_regular?: number;
  discount_percent?: number;
  desconto_percent?: number;
  price_basis?: StoreOfferPriceBasis;
  net_quantity_base?: number;
  store_category_path?: string;
  pack_units?: number;
  currency?: string;
  matched_term?: string;
  fetched_at?: number;
  [key: string]: unknown;
}

export interface MarketCacheEntry<T = MarketPriceRecord> {
  data: T;
  cachedAt: number;
  ttlMs?: number;
}

export interface MarketPriceLookupOptions {
  nowMs?: number;
  ttlMs?: number;
  timeoutMs?: number;
}

export interface MarketPriceLookupResult<T = MarketPriceRecord> {
  data: T | null;
  source: 'live_api' | 'cache_fresh' | 'cache_fallback' | 'miss';
  cacheKey: string;
  fallbackReason?: string;
}

/**
 * Grupos bidirecionais de sinônimos comerciais para ampliar a cobertura Like-for-Like
 * em buscas de preços entre supermercados.
 */
const COMMERCIAL_SYNONYM_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ['sabão em pó', 'lava roupas em pó', 'lava-roupas em pó', 'detergente em pó'],
  ['sabão líquido', 'lava roupas líquido', 'lava-roupas líquido'],
  ['amaciante concentrado', 'amaciante para roupas', 'amaciante de roupas concentrado'],
  ['amaciante', 'amaciante para roupas', 'amaciante de roupas'],
  ['creme dental', 'pasta de dente', 'gel dental'],
  ['detergente líquido', 'lava louças líquido', 'detergente lava louças'],
  ['água sanitária', 'alvejante com cloro', 'cloro ativo'],
  ['papel higiênico', 'papel sanitário', 'papel higiênico folha dupla'],
  ['chá pronto', 'chá gelado', 'ice tea', 'chá matte'],
  ['bebida proteica', 'whey pronto', 'shake proteico', 'bebida láctea proteica'],
  ['queijo mussarela', 'mussarela', 'queijo muçarela', 'muçarela'],
  ['biscoito cream cracker', 'bolacha água e sal', 'biscoito água e sal'],
  ['biscoito recheado', 'bolacha recheada'],
  ['refrigerante zero', 'refrigerante sem açúcar', 'refrigerante zero açúcar'],
  ['azeite extra virgem', 'azeite de oliva extra virgem'],
  ['molho de tomate', 'molho de tomate tradicional', 'extrato de tomate'],
];

function normalizeKeySegment(value: string): string {
  return stripDiacritics(value)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function normalizeTermForComparison(value: string): string {
  return stripDiacritics(value).toLowerCase().replace(/\s+/g, ' ').trim();
}

export function buildMarketCacheKey(market: string, productTypeKey: string): string {
  return `${normalizeKeySegment(market)}::${normalizeKeySegment(productTypeKey)}`;
}

function isWrappedCacheEntry<T>(value: unknown): value is MarketCacheEntry<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'data' in value &&
    'cachedAt' in value &&
    typeof (value as { cachedAt: unknown }).cachedAt === 'number'
  );
}

function extractTimestampFromRaw(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  const ts = candidate.cachedAt ?? candidate.updatedAt ?? candidate.fetched_at ?? candidate.timestamp;
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : undefined;
}

function readValidCacheEntry<T>(
  cacheMap: Map<string, MarketCacheEntry<T> | T>,
  market: string,
  productTypeKey: string,
  nowMs: number,
  defaultTtlMs: number,
): { hit: boolean; data: T | null } {
  const candidateKeys = [
    buildMarketCacheKey(market, productTypeKey),
    `${market}::${productTypeKey}`,
    `${market}:${productTypeKey}`,
  ];

  for (const key of candidateKeys) {
    if (!cacheMap.has(key)) {
      continue;
    }

    const rawEntry = cacheMap.get(key);
    if (rawEntry === undefined || rawEntry === null) {
      continue;
    }

    if (isWrappedCacheEntry<T>(rawEntry)) {
      const ttl = rawEntry.ttlMs ?? defaultTtlMs;
      if (nowMs - rawEntry.cachedAt <= ttl && rawEntry.cachedAt <= nowMs + 60_000) {
        return { hit: true, data: rawEntry.data };
      }
      return { hit: false, data: null };
    }

    const embeddedTimestamp = extractTimestampFromRaw(rawEntry);
    if (embeddedTimestamp !== undefined && nowMs - embeddedTimestamp > defaultTtlMs) {
      return { hit: false, data: null };
    }

    return { hit: true, data: rawEntry };
  }

  return { hit: false, data: null };
}

function formatFallbackReason(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'object' && error !== null && 'status' in error) {
    return `HTTP ${String((error as { status: unknown }).status)}`;
  }
  return typeof error === 'string' ? error : 'Erro desconhecido na consulta de preços.';
}

async function runWithOptionalTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fn();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timeout após ${timeoutMs}ms na consulta de preços.`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([fn(), timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Consulta preço de mercado com fallback silencioso para cache de 12h.
 * - Se `apiFetchFn` for fornecida e responder com sucesso, atualiza o cache e retorna os dados ao vivo.
 * - Em caso de erro, timeout ou cota excedida (ex.: 429), faz fallback silencioso
 *   retornando os dados válidos do cache dentro da janela de 12h.
 */
export async function getMarketPriceWithFallback<T = MarketPriceRecord>(
  market: string,
  productTypeKey: string,
  cacheMap: Map<string, MarketCacheEntry<T> | T>,
  apiFetchFn?: () => Promise<T>,
  options?: MarketPriceLookupOptions,
): Promise<MarketPriceLookupResult<T>> {
  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? MARKET_CACHE_TTL_MS;
  const cacheKey = buildMarketCacheKey(market, productTypeKey);

  if (!apiFetchFn) {
    const cached = readValidCacheEntry(cacheMap, market, productTypeKey, nowMs, ttlMs);
    return cached.hit
      ? { data: cached.data, source: 'cache_fresh', cacheKey }
      : { data: null, source: 'miss', cacheKey };
  }

  try {
    const liveData = await runWithOptionalTimeout(apiFetchFn, options?.timeoutMs);
    if (liveData !== undefined && liveData !== null) {
      cacheMap.set(cacheKey, {
        data: liveData,
        cachedAt: nowMs,
        ttlMs,
      });
      return {
        data: liveData,
        source: 'live_api',
        cacheKey,
      };
    }

    const fallback = readValidCacheEntry(cacheMap, market, productTypeKey, nowMs, ttlMs);
    return fallback.hit
      ? {
          data: fallback.data,
          source: 'cache_fallback',
          cacheKey,
          fallbackReason: 'Resposta vazia da API; utilizado cache válido de 12h.',
        }
      : {
          data: null,
          source: 'miss',
          cacheKey,
          fallbackReason: 'Resposta vazia da API e cache indisponível ou expirado.',
        };
  } catch (error) {
    const fallbackReason = formatFallbackReason(error);
    const fallback = readValidCacheEntry(cacheMap, market, productTypeKey, nowMs, ttlMs);

    if (fallback.hit) {
      return {
        data: fallback.data,
        source: 'cache_fallback',
        cacheKey,
        fallbackReason,
      };
    }

    return {
      data: null,
      source: 'miss',
      cacheKey,
      fallbackReason,
    };
  }
}

/**
 * Expande um termo comercial em equivalentes semânticos para ampliar a cobertura
 * de comparação Like-for-Like entre redes de supermercado.
 */
export function expandSearchSynonyms(term: string): string[] {
  const trimmed = term.replace(/\s+/g, ' ').trim();
  if (trimmed.length === 0) {
    return [];
  }

  const normalizedInput = normalizeTermForComparison(trimmed);
  const results: string[] = [];
  const seenNormalized = new Set<string>();

  const addUnique = (candidate: string): void => {
    const clean = candidate.replace(/\s+/g, ' ').trim();
    const norm = normalizeTermForComparison(clean);
    if (norm.length === 0 || seenNormalized.has(norm)) {
      return;
    }
    seenNormalized.add(norm);
    results.push(clean);
  };

  addUnique(trimmed.toLowerCase());

  for (const group of COMMERCIAL_SYNONYM_GROUPS) {
    const normalizedGroup = group.map((entry) => normalizeTermForComparison(entry));

    // Match exato no grupo
    if (normalizedGroup.includes(normalizedInput)) {
      for (const synonym of group) {
        addUnique(synonym);
      }
      continue;
    }

    // Match composto: substitui o núcleo encontrado mantendo qualificadores (ex.: marca/tamanho)
    for (let i = 0; i < group.length; i += 1) {
      const baseNormalized = normalizedGroup[i];
      if (!baseNormalized || !normalizedInput.includes(baseNormalized)) {
        continue;
      }

      for (const synonym of group) {
        const synonymNorm = normalizeTermForComparison(synonym);
        if (synonymNorm === baseNormalized) {
          continue;
        }
        const replaced = normalizedInput.replace(baseNormalized, synonym);
        addUnique(replaced);
      }
    }
  }

  return results;
}
