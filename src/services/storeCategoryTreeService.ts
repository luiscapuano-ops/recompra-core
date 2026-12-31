import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  getActiveNetworks,
  isObaHortifrutiEnabled,
  type RetailNetworkMetadata,
} from '../config/retailNetworks.ts';
import {
  buildTreeFromFlatPaths,
  flattenStoreCategoryPaths,
  mergeNormalizedStorePaths,
  mergeStoreCategoryTreeWithFlatPaths,
  normalizeTreeTextForMatch,
  parseGpaCategoryTreePayload,
  parsePublicMenuHtmlCategories,
  parseShopifyCollectionsPayload,
  parseShopifyProductsPayload,
  parseShopifyStorePayload,
  parseStorePayloadByPlatform,
  parseVtexCategoryTreePayload,
  parseVtexIntelligentSearchFacetsPayload,
  parseVtexIntelligentSearchProductSearchPayload,
  slugifyTreeSegment,
  type StoreCategoryNode,
  type StoreTreePlatform,
} from '../utils/storeTreeParsers.ts';
import {
  recordExternalApiCall,
  type ExternalApiProviderId,
} from './apiTelemetryService.ts';
import {
  formatNetworkErrorDetails,
  resilientRetailFetch,
  sanitizeUrlForDiagnostics,
  waitHumanJitter,
  type NetworkErrorDetails,
  type ResilientFetchLike,
  type ResilientHttpProviderId,
  type WafBlockKind,
} from './retailHttpClient.ts';

export {
  buildTreeFromFlatPaths,
  flattenStoreCategoryPaths,
  mergeNormalizedStorePaths,
  mergeStoreCategoryTreeWithFlatPaths,
  normalizeTreeTextForMatch,
  parseGpaCategoryTreePayload,
  parsePublicMenuHtmlCategories,
  parseShopifyCollectionsPayload,
  parseShopifyProductsPayload,
  parseShopifyStorePayload,
  parseStorePayloadByPlatform,
  parseVtexCategoryTreePayload,
  parseVtexIntelligentSearchFacetsPayload,
  parseVtexIntelligentSearchProductSearchPayload,
  slugifyTreeSegment,
  type StoreCategoryNode,
  type StoreTreePlatform,
};

export const STORE_CATEGORY_TREES_COLLECTION = 'store_category_trees';
export const GLOBAL_PRODUCTS_CATALOG_COLLECTION = 'global_products_catalog';
export const DEFAULT_STORE_TREE_FETCH_TIMEOUT_MS = 12_000;
export const DEFAULT_STORE_TREE_RETRY_BACKOFFS_MS: ReadonlyArray<number> = [1_000, 2_500];
export const DEFAULT_DELAY_BETWEEN_NETWORKS_MS = 450;
export const DEFAULT_DELAY_BETWEEN_ENDPOINTS_MS = 250;

export const DEFAULT_NETWORK_SLUGS = [
  'mambo',
  'paodeacucar',
  'stmarche',
  'naturaldaterra',
] as const;

export const EXTENDED_NETWORK_SLUGS = [
  ...DEFAULT_NETWORK_SLUGS,
  'oba',
] as const;

export type KnownNetworkSlug = string;
export type ExtendedNetworkSlug = string;
export type StoreTreeSyncSource =
  | 'server_api'
  | 'browser_import'
  | 'official_fallback'
  | 'cached'
  | 'internal_history'
  | 'none';

export const ST_MARCHE_OFFICIAL_DEPARTMENTS: ReadonlyArray<string> = [
  'Mercearia',
  'Frios e Laticínios',
  'Hortifrúti',
  'Vinhos',
  'Cerveja',
  'Destilados e Saquês',
  'Bebidas',
  'Açougue',
  'Padaria',
  'Higiene e Beleza',
  'Limpeza',
  'Bebê e Infantil',
  'Pratos Prontos',
  'Congelados',
  'Confeitaria',
  'Casa e Cozinha',
  'Peixaria',
  'Floricultura',
  'Sushi',
];

export type StoreAisleMappingLevel = 'leaf' | 'group';

export interface StoreAisleMappingEntry {
  raw_path: string;
  normalized_path: string;
  level: StoreAisleMappingLevel;
  mapped_product_type_key: string | null;
  mapped_group_key: string | null;
  mapped_categoria_macro: string | null;
  confidence: number;
  mapping_source: 'deterministic_auto' | 'manual_override';
  manual_override: boolean;
  updated_at: string;
}

export interface StoreCategoryTreeDoc {
  id: string;
  rede_slug: string;
  rede_nome: string;
  platform: StoreTreePlatform;
  source_url: string;
  status: 'ok' | 'partial_cached' | 'error';
  sync_source?: StoreTreeSyncSource;
  api_paths_count?: number;
  internal_history_paths_count?: number;
  total_paths: number;
  total_departments: number;
  paths: string[];
  tree: StoreCategoryNode[];
  aisle_mappings?: Record<string, StoreAisleMappingEntry>;
  aisle_mappings_updated_at?: string | null;
  error_message: string | null;
  last_sync_attempt_at: string;
  created_at: string;
  updated_at: string;
}

export interface StoreTreeFetchPayload {
  tree: StoreCategoryNode[];
  paths: string[];
  sourceUrl: string;
}

export interface StoreCategoryProvider {
  readonly slug: string;
  readonly name: string;
  readonly platform: StoreTreePlatform;
  readonly endpoints: ReadonlyArray<string>;
  readonly browserEndpoints?: ReadonlyArray<string>;
  readonly paginatedEndpointGroups?: ReadonlyArray<ReadonlyArray<string>>;
  readonly aggregateEndpoints?: boolean;
  readonly fallbackOfficialDepartments?: ReadonlyArray<string>;
  readonly referer?: string;
  readonly gpcMatchers: ReadonlyArray<string>;
  parsePayload(payload: unknown): StoreCategoryNode[];
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

export interface StoreCategoryTreeStore {
  getTree(redeSlug: string): Promise<StoreCategoryTreeDoc | null>;
  listTrees(): Promise<StoreCategoryTreeDoc[]>;
  saveTree(doc: StoreCategoryTreeDoc): Promise<void>;
}

export interface InternalStorePathsReader {
  readInternalPathsByNetwork(
    providers: ReadonlyArray<StoreCategoryProvider>,
  ): Promise<Record<string, string[]>>;
}

export interface SyncSingleStoreResult {
  rede_slug: string;
  rede_nome: string;
  platform: StoreTreePlatform;
  status: 'ok' | 'partial_cached' | 'error';
  sync_source: StoreTreeSyncSource;
  api_paths_count: number;
  internal_history_paths_count: number;
  total_paths: number;
  total_departments: number;
  source_url: string;
  updated_at: string;
  error_message: string | null;
  preserved_cache: boolean;
  needs_browser_fallback: boolean;
  browser_fallback_endpoints: string[];
  browser_fallback_paginated_groups?: string[][];
}

export interface SyncAllStoreTreesResult {
  synced_at: string;
  total_networks: number;
  succeeded: number;
  cached_fallback: number;
  failed: number;
  browser_fallback_needed: number;
  results: SyncSingleStoreResult[];
}

const ALLOWED_RETAILER_HOSTS = new Set<string>([
  'www.mambo.com.br',
  'mambo.com.br',
  'mambo.vtexcommercestable.com.br',
  'www.marche.com.br',
  'marche.com.br',
  'www.stmarche.com.br',
  'stmarche.com.br',
  'stmarche.vtexcommercestable.com.br',
  'marche.vtexcommercestable.com.br',
  'www.naturaldaterra.com.br',
  'naturaldaterra.com.br',
  'naturaldaterra.vtexcommercestable.com.br',
  'www.hortifruti.com.br',
  'hortifruti.com.br',
  'api.vendas.gpa.digital',
  'api.gpa.digital',
  'www.paodeacucar.com',
  'paodeacucar.com',
  'www.obahortifruti.com.br',
  'obahortifruti.com.br',
  'obahortifruti.vtexcommercestable.com.br',
]);

const REAL_BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isLikelyHtmlEndpoint(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.pathname === '/' || parsed.pathname.endsWith('.html');
  } catch {
    return false;
  }
}

/**
 * Valida URL de endpoint varejista garantindo HTTPS e host explicitamente permitido (defesa SSRF).
 */
export function assertAllowedRetailerEndpointUrl(
  rawUrl: string,
  extraAllowedHosts?: ReadonlySet<string>,
): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Protocolo não permitido para árvore de categorias: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_RETAILER_HOSTS.has(host) && !extraAllowedHosts?.has(host)) {
    throw new Error(`Host varejista não autorizado: ${host}`);
  }
  return parsed.toString();
}

const BUILTIN_PROVIDERS: StoreCategoryProvider[] = [
  {
    slug: 'mambo',
    name: 'Mambo',
    platform: 'vtex',
    referer: 'https://www.mambo.com.br/',
    endpoints: [
      'https://www.mambo.com.br/api/catalog_system/pub/category/tree/3',
      'https://mambo.vtexcommercestable.com.br/api/catalog_system/pub/category/tree/3',
    ],
    gpcMatchers: ['mambo', 'supermercados mambo', 'm5-brooklin'],
    parsePayload: (payload) => parseStorePayloadByPlatform('vtex', payload),
  },
  {
    slug: 'paodeacucar',
    name: 'Pão de Açúcar',
    platform: 'gpa_api',
    referer: 'https://www.paodeacucar.com/',
    endpoints: [
      'https://api.vendas.gpa.digital/pa/v4/products/categories/ecom?storeId=461&isPrivate=false',
      'https://api.vendas.gpa.digital/pa/v4/products/categories',
      'https://api.vendas.gpa.digital/pa/v3/products/categories/ecom?storeId=461&isPrivate=false',
      'https://api.vendas.gpa.digital/pa/v3/products/categories',
      'https://www.paodeacucar.com/',
      'https://www.paodeacucar.com/api/catalog_system/pub/category/tree/3',
    ],
    browserEndpoints: [
      'https://api.vendas.gpa.digital/pa/v4/products/categories/ecom?storeId=461&isPrivate=false',
      'https://api.vendas.gpa.digital/pa/v4/products/categories',
      'https://api.vendas.gpa.digital/pa/v3/products/categories/ecom?storeId=461&isPrivate=false',
      'https://api.vendas.gpa.digital/pa/v3/products/categories',
      'https://www.paodeacucar.com/api/catalog_system/pub/category/tree/3',
    ],
    gpcMatchers: ['pao de acucar', 'paodeacucar', 'pda', 'cbd', 'companhia brasileira'],
    parsePayload: (payload) => parseStorePayloadByPlatform('gpa_api', payload),
  },
  {
    slug: 'stmarche',
    name: 'St. Marche',
    platform: 'shopify',
    referer: 'https://www.marche.com.br/',
    aggregateEndpoints: true,
    endpoints: [
      'https://www.marche.com.br/collections.json?limit=250',
      'https://www.marche.com.br/products.json?limit=250',
      'https://marche.com.br/collections.json?limit=250',
      'https://marche.com.br/products.json?limit=250',
    ],
    browserEndpoints: [
      'https://www.marche.com.br/collections.json?limit=250',
      'https://www.marche.com.br/products.json?limit=250',
      'https://marche.com.br/collections.json?limit=250',
      'https://marche.com.br/products.json?limit=250',
    ],
    paginatedEndpointGroups: [
      [
        'https://www.marche.com.br/collections.json?limit=250',
        'https://www.marche.com.br/products.json?limit=250',
      ],
      [
        'https://marche.com.br/collections.json?limit=250',
        'https://marche.com.br/products.json?limit=250',
      ],
    ],
    fallbackOfficialDepartments: ST_MARCHE_OFFICIAL_DEPARTMENTS,
    gpcMatchers: ['st marche', 'st. marche', 'stmarche', 'marche'],
    parsePayload: (payload) => parseStorePayloadByPlatform('shopify', payload),
  },
  {
    slug: 'naturaldaterra',
    name: 'Natural da Terra',
    platform: 'vtex',
    referer: 'https://www.naturaldaterra.com.br/',
    endpoints: [
      'https://www.naturaldaterra.com.br/api/catalog_system/pub/category/tree/3',
      'https://naturaldaterra.vtexcommercestable.com.br/api/catalog_system/pub/category/tree/3',
    ],
    gpcMatchers: [
      'natural da terra',
      'naturaldaterra',
      'hortifruti natural da terra',
      'hortifruti.com.br',
    ],
    parsePayload: (payload) => parseStorePayloadByPlatform('vtex', payload),
  },
];

export const OBA_STORE_CATEGORY_PROVIDER: StoreCategoryProvider = {
  slug: 'oba',
  name: 'Oba Hortifruti',
  platform: 'vtex',
  referer: 'https://www.obahortifruti.com.br/',
  endpoints: [
    'https://www.obahortifruti.com.br/api/catalog_system/pub/category/tree/3',
    'https://obahortifruti.vtexcommercestable.com.br/api/catalog_system/pub/category/tree/3',
  ],
  gpcMatchers: ['oba', 'oba hortifruti', 'obahortifruti', 'oba-hortifruti'],
  parsePayload: (payload) => parseStorePayloadByPlatform('vtex', payload),
};

const registeredProviders = new Map<string, StoreCategoryProvider>(
  BUILTIN_PROVIDERS.map((provider) => [provider.slug, provider]),
);

/**
 * Permite registrar novas redes varejistas no futuro sem alterar a lógica central.
 */
export function registerStoreCategoryProvider(provider: StoreCategoryProvider): void {
  const slug = provider.slug.trim().toLowerCase();
  if (!/^[a-z0-9_-]{2,40}$/.test(slug)) {
    throw new Error(`Slug de rede inválido: "${provider.slug}"`);
  }
  registeredProviders.set(slug, { ...provider, slug });
}

function buildDynamicCategoryProviderFromNetwork(
  net: RetailNetworkMetadata,
): StoreCategoryProvider | null {
  const platform: StoreTreePlatform =
    net.platform === 'gpa' ? 'gpa_api' : net.platform;
  const baseUrl = net.baseUrl.replace(/\/+$/, '');
  const baseReferer = `${baseUrl}/`;
  const endpoints: string[] = [];
  if (net.categoryTreeUrl) {
    endpoints.push(net.categoryTreeUrl);
  } else if (net.platform === 'vtex') {
    endpoints.push(`${baseUrl}/api/catalog_system/pub/category/tree/3`);
  } else if (net.platform === 'shopify') {
    endpoints.push(`${baseUrl}/collections.json`);
  } else {
    return null;
  }
  return {
    slug: net.slug,
    name: net.name,
    platform,
    referer: baseReferer,
    endpoints,
    gpcMatchers: Array.from(
      new Set([net.slug, net.name.toLowerCase(), ...net.aliases.map((a) => a.toLowerCase())]),
    ),
    parsePayload: (payload) => parseStorePayloadByPlatform(platform, payload),
  };
}

export function getRegisteredStoreCategoryProviders(options?: {
  envSource?: NodeJS.ProcessEnv;
  includeOba?: boolean;
  includeOptional?: boolean;
}): StoreCategoryProvider[] {
  const providersBySlug = new Map<string, StoreCategoryProvider>(registeredProviders);

  for (const net of getActiveNetworks({
    envSource: options?.envSource,
    includeOptional: options?.includeOptional,
  })) {
    if (providersBySlug.has(net.slug)) continue;
    if (net.slug === 'oba') {
      providersBySlug.set('oba', OBA_STORE_CATEGORY_PROVIDER);
      continue;
    }
    const synthesized = buildDynamicCategoryProviderFromNetwork(net);
    if (synthesized) {
      providersBySlug.set(synthesized.slug, synthesized);
    }
  }

  const shouldIncludeOba =
    options?.includeOba === true ||
    isObaHortifrutiEnabled({ envSource: options?.envSource });
  if (shouldIncludeOba && !providersBySlug.has('oba')) {
    providersBySlug.set('oba', OBA_STORE_CATEGORY_PROVIDER);
  }

  return Array.from(providersBySlug.values());
}

export function getRegisteredNetworkSlugs(options?: {
  envSource?: NodeJS.ProcessEnv;
  includeOba?: boolean;
}): string[] {
  return getRegisteredStoreCategoryProviders(options).map((p) => p.slug);
}

export function getBrowserFallbackEndpoints(provider: StoreCategoryProvider): string[] {
  const list = provider.browserEndpoints ?? provider.endpoints;
  return list.filter((url) => !isLikelyHtmlEndpoint(url));
}

export function getBrowserFallbackPaginatedGroups(provider: StoreCategoryProvider): string[][] {
  if (!provider.paginatedEndpointGroups || provider.paginatedEndpointGroups.length === 0) {
    return [];
  }
  return provider.paginatedEndpointGroups.map((group) =>
    group.filter((url) => !isLikelyHtmlEndpoint(url)),
  );
}

/**
 * Detecta o `rede_slug` a partir de um texto livre (nome de rede, campo `market`, `source` ou doc ID).
 */
export function detectRetailerSlugFromText(
  rawText: unknown,
  providers: ReadonlyArray<StoreCategoryProvider> = getRegisteredStoreCategoryProviders(),
): string | null {
  if (typeof rawText !== 'string') return null;
  const norm = normalizeTreeTextForMatch(rawText);
  if (!norm) return null;

  for (const provider of providers) {
    if (norm === provider.slug || norm.includes(provider.slug)) {
      return provider.slug;
    }
    const matched = provider.gpcMatchers.some((matcher) => {
      const mNorm = normalizeTreeTextForMatch(matcher);
      return mNorm.length > 0 && (norm === mNorm || norm.includes(mNorm));
    });
    if (matched) return provider.slug;
  }
  return null;
}

/**
 * Identifica a rede parceira a partir de um texto/breadcrumb `GPC (Isolado)`
 * (ex.: "Mambo > Hortifrúti > Frutas") e retorna `{ redeSlug, cleanPath }`.
 */
export function extractRetailerPathFromGpc(
  rawGpc: string,
  providers: ReadonlyArray<StoreCategoryProvider> = getRegisteredStoreCategoryProviders(),
): { redeSlug: string; cleanPath: string } | null {
  if (!rawGpc || typeof rawGpc !== 'string') return null;
  const trimmed = rawGpc.trim();
  if (!trimmed) return null;

  const segments = trimmed
    .split(/[>»]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length < 2) return null;

  const firstNorm = normalizeTreeTextForMatch(segments[0]!);
  for (const provider of providers) {
    const matched = provider.gpcMatchers.some((matcher) => {
      const mNorm = normalizeTreeTextForMatch(matcher);
      return firstNorm === mNorm || firstNorm.includes(mNorm);
    });
    if (matched) {
      const rest = segments.slice(1).join(' > ').trim();
      if (rest) {
        return { redeSlug: provider.slug, cleanPath: rest };
      }
    }
  }
  return null;
}

function stripLeadingRetailerPrefix(
  rawPath: string,
  provider: StoreCategoryProvider,
): string {
  const segments = rawPath
    .split(/[>»/]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return '';

  const firstNorm = normalizeTreeTextForMatch(segments[0]!);
  const startsWithStore =
    firstNorm === provider.slug ||
    provider.gpcMatchers.some((matcher) => {
      const mNorm = normalizeTreeTextForMatch(matcher);
      return mNorm.length > 0 && (firstNorm === mNorm || firstNorm.includes(mNorm));
    });

  const cleanSegments = startsWithStore ? segments.slice(1) : segments;
  return cleanSegments.join(' > ').trim();
}

function extractCandidatePathsFromRecord(raw: Record<string, unknown>): string[] {
  const candidates: string[] = [];
  const pushString = (val: unknown) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (trimmed.length >= 2) {
      candidates.push(trimmed);
    }
  };

  for (const field of [
    'store_category_path',
    'storeCategoryPath',
    'category_path',
    'category_breadcrumb',
    'breadcrumb',
    'category_tree',
    'categoria_loja',
    'gpc',
    'gpc_description',
    'gpc_label',
    'departamento',
    'department',
    'category',
    'categoria',
  ]) {
    const value = raw[field];
    if (typeof value === 'string') {
      pushString(value);
    } else if (Array.isArray(value)) {
      const joined = value
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim())
        .join(' > ');
      if (joined) candidates.push(joined);
    }
  }

  if (Array.isArray(raw.categories)) {
    const stringItems = raw.categories.filter(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    );
    if (stringItems.length > 0) {
      const hasExplicitPath = stringItems.some((s) => /[>»/]/.test(s));
      if (hasExplicitPath) {
        for (const item of stringItems) candidates.push(item.trim());
      } else {
        candidates.push(stringItems.map((s) => s.trim()).join(' > '));
      }
    }
  }

  const dept = typeof raw.department === 'string'
    ? raw.department.trim()
    : typeof raw.departamento === 'string'
      ? raw.departamento.trim()
      : '';
  const sub = typeof raw.subcategory === 'string'
    ? raw.subcategory.trim()
    : typeof raw.subcategoria === 'string'
      ? raw.subcategoria.trim()
      : '';
  if (dept && sub) {
    candidates.push(`${dept} > ${sub}`);
  }

  return candidates;
}

/**
 * Consolida caminhos históricos de departamentos já presentes em `global_products_catalog` (`gpc`),
 * `market_price_cache` (Cache 4 Redes — formatos plano e aninhado por rede) e `supermarket_depara`,
 * agrupando por `rede_slug`.
 */
export function extractInternalPathsFromCatalogAndCache(params: {
  catalogDocs: ReadonlyArray<Record<string, unknown>>;
  cacheDocs: ReadonlyArray<Record<string, unknown>>;
  deparaDocs?: ReadonlyArray<Record<string, unknown>>;
  providers?: ReadonlyArray<StoreCategoryProvider>;
}): Record<string, string[]> {
  const providers = params.providers ?? getRegisteredStoreCategoryProviders();
  const providerBySlug = new Map(providers.map((p) => [p.slug, p]));
  const buckets = new Map<string, string[]>();
  for (const p of providers) {
    buckets.set(p.slug, []);
  }

  const pushRecordCandidatesForSlug = (
    record: Record<string, unknown>,
    detectedSlug: string,
  ): void => {
    const provider = providerBySlug.get(detectedSlug);
    if (!provider) return;

    const rawCandidates = extractCandidatePathsFromRecord(record);
    for (const candidate of rawCandidates) {
      const parsedWithStore = extractRetailerPathFromGpc(candidate, providers);
      if (parsedWithStore) {
        buckets.get(parsedWithStore.redeSlug)?.push(parsedWithStore.cleanPath);
        continue;
      }
      const clean = stripLeadingRetailerPrefix(candidate, provider);
      if (clean && clean.length >= 2) {
        buckets.get(detectedSlug)?.push(clean);
      }
    }
  };

  // 1. `global_products_catalog` — extrai caminhos do campo isolado `gpc`
  for (const doc of params.catalogDocs) {
    const rawGpc =
      (typeof doc.gpc === 'string' && doc.gpc.trim()) ||
      (typeof doc.gpc_description === 'string' && doc.gpc_description.trim()) ||
      (typeof doc.gpc_label === 'string' && doc.gpc_label.trim()) ||
      '';
    if (!rawGpc) continue;

    const parsedGpc = extractRetailerPathFromGpc(rawGpc, providers);
    if (parsedGpc) {
      buckets.get(parsedGpc.redeSlug)?.push(parsedGpc.cleanPath);
      continue;
    }

    // Fallback: se o `gpc` já vem com hierarquia (`>`) sem o nome da loja, tenta identificar a rede em `source`
    if (/[>»]/.test(rawGpc)) {
      const detectedSlug =
        detectRetailerSlugFromText(doc.source, providers) ??
        detectRetailerSlugFromText(doc.last_source, providers) ??
        detectRetailerSlugFromText(doc.supermercado, providers);
      if (detectedSlug) {
        const provider = providerBySlug.get(detectedSlug);
        const clean = provider ? stripLeadingRetailerPrefix(rawGpc, provider) : rawGpc;
        if (clean) {
          buckets.get(detectedSlug)?.push(clean);
        }
      }
    }
  }

  // 2. `market_price_cache` (Cache 4 Redes) — suporta ofertas aninhadas (`paoDeAcucar`, `mambo`, `stMarche`,
  //    `naturalDaTerra`, `offers.*`) e documentos planos por rede
  for (const doc of params.cacheDocs) {
    // 2a. Ofertas aninhadas por rede no contrato do Cache 4 Redes
    const nestedSources: Array<[string, unknown]> = Object.entries(doc);
    if (doc.offers && typeof doc.offers === 'object' && !Array.isArray(doc.offers)) {
      for (const [offerKey, offerVal] of Object.entries(doc.offers as Record<string, unknown>)) {
        nestedSources.push([offerKey, offerVal]);
      }
    }

    let matchedNested = false;
    for (const [nestedKey, nestedVal] of nestedSources) {
      if (!nestedVal || typeof nestedVal !== 'object' || Array.isArray(nestedVal)) continue;
      const offerRec = nestedVal as Record<string, unknown>;
      const nestedSlug =
        detectRetailerSlugFromText(nestedKey, providers) ??
        detectRetailerSlugFromText(offerRec.rede_slug, providers) ??
        detectRetailerSlugFromText(offerRec.store, providers) ??
        detectRetailerSlugFromText(offerRec.storeLabel, providers) ??
        detectRetailerSlugFromText(offerRec.supermercado, providers);
      if (!nestedSlug) continue;
      matchedNested = true;
      pushRecordCandidatesForSlug(offerRec, nestedSlug);
    }

    // 2b. Formato plano (1 documento por oferta/rede)
    const detectedSlug =
      detectRetailerSlugFromText(doc.rede_slug, providers) ??
      detectRetailerSlugFromText(doc.market, providers) ??
      detectRetailerSlugFromText(doc.mercado, providers) ??
      detectRetailerSlugFromText(doc.rede, providers) ??
      detectRetailerSlugFromText(doc.store, providers) ??
      detectRetailerSlugFromText(doc.supermercado, providers) ??
      detectRetailerSlugFromText(doc.network, providers) ??
      detectRetailerSlugFromText(doc.source, providers) ??
      (!matchedNested ? detectRetailerSlugFromText(doc.id, providers) : null);

    if (detectedSlug) {
      pushRecordCandidatesForSlug(doc, detectedSlug);
    }
  }

  // 3. `supermarket_depara` — extrai trilhas departamentais reais vinculadas por rede
  for (const doc of params.deparaDocs ?? []) {
    const detectedSlug =
      detectRetailerSlugFromText(doc.rede_slug, providers) ??
      detectRetailerSlugFromText(doc.rede, providers) ??
      detectRetailerSlugFromText(doc.supermercado, providers) ??
      detectRetailerSlugFromText(doc.market, providers) ??
      detectRetailerSlugFromText(doc.source, providers) ??
      detectRetailerSlugFromText(doc.id, providers);

    if (!detectedSlug) continue;
    pushRecordCandidatesForSlug(doc, detectedSlug);
  }

  const normalized: Record<string, string[]> = {};
  for (const provider of providers) {
    const rawList = buckets.get(provider.slug) ?? [];
    const expandedTree = buildTreeFromFlatPaths(rawList);
    normalized[provider.slug] = flattenStoreCategoryPaths(expandedTree);
  }
  return normalized;
}

export class FirestoreInternalStorePathsReader implements InternalStorePathsReader {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async readInternalPathsByNetwork(
    providers: ReadonlyArray<StoreCategoryProvider>,
  ): Promise<Record<string, string[]>> {
    const [catalogSnap, treesSnap] = await Promise.all([
      this.db
        .collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION)
        .select('gpc', 'gpc_description', 'gpc_label', 'source', 'last_source', 'supermercado')
        .limit(1200)
        .get()
        .catch(() => null),
      this.db
        .collection(STORE_CATEGORY_TREES_COLLECTION)
        .select('rede_slug', 'paths')
        .limit(50)
        .get()
        .catch(() => null),
    ]);

    const catalogDocs = (catalogSnap?.docs ?? []).map((doc) => ({
      id: doc.id,
      ...((doc.data() as Record<string, unknown> | undefined) ?? {}),
    }));
    const treePathDocs: Array<Record<string, unknown>> = [];
    for (const doc of treesSnap?.docs ?? []) {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      const slug =
        typeof data.rede_slug === 'string' && data.rede_slug.trim()
          ? data.rede_slug.trim().toLowerCase()
          : doc.id.trim().toLowerCase();
      const paths = Array.isArray(data.paths)
        ? data.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        : [];
      for (const path of paths) {
        treePathDocs.push({
          id: doc.id,
          rede_slug: slug,
          store_category_path: path,
        });
      }
    }

    return extractInternalPathsFromCatalogAndCache({
      catalogDocs,
      cacheDocs: treePathDocs,
      deparaDocs: [],
      providers,
    });
  }
}

class StoreTreeFetchError extends Error {
  readonly httpStatus: number | null;
  readonly wafBlockKind: WafBlockKind;
  readonly circuitBreakerSkipped: boolean;
  readonly usedProxy: boolean;
  readonly failedUrl: string | null;
  readonly networkError: NetworkErrorDetails | null;

  constructor(
    message: string,
    meta: {
      httpStatus: number | null;
      wafBlockKind: WafBlockKind;
      circuitBreakerSkipped: boolean;
      usedProxy: boolean;
      failedUrl?: string | null;
      networkError?: NetworkErrorDetails | null;
    },
  ) {
    super(message);
    this.name = 'StoreTreeFetchError';
    this.httpStatus = meta.httpStatus;
    this.wafBlockKind = meta.wafBlockKind;
    this.circuitBreakerSkipped = meta.circuitBreakerSkipped;
    this.usedProxy = meta.usedProxy;
    this.failedUrl = meta.failedUrl ?? null;
    this.networkError = meta.networkError ?? null;
  }
}

type SingleRetailerAttemptResult =
  | {
      ok: true;
      tree: StoreCategoryNode[];
      paths: string[];
      sourceUrl: string;
      httpStatus: number | null;
      usedProxy: boolean;
    }
  | {
      ok: false;
      error: string;
      httpStatus: number | null;
      wafBlockKind: WafBlockKind;
      circuitBreakerSkipped: boolean;
      usedProxy: boolean;
      failedUrl?: string | null;
      networkError?: NetworkErrorDetails | null;
    };

function toResilientRetailerProviderId(slug: string): ResilientHttpProviderId {
  if (
    slug === 'mambo' ||
    slug === 'paodeacucar' ||
    slug === 'stmarche' ||
    slug === 'naturaldaterra' ||
    slug === 'oba'
  ) {
    return slug;
  }
  return 'mambo';
}

async function fetchSingleRetailerUrl(
  provider: StoreCategoryProvider,
  rawUrl: string,
  options?: {
    fetchFn?: FetchLike;
    timeoutMs?: number;
    extraAllowedHosts?: ReadonlySet<string>;
    retryBackoffsMs?: ReadonlyArray<number>;
    retrySleepFn?: (ms: number) => Promise<void>;
  },
): Promise<SingleRetailerAttemptResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_STORE_TREE_FETCH_TIMEOUT_MS;
  const safeDiagRawUrl = sanitizeUrlForDiagnostics(rawUrl);

  let safeUrl: string;
  try {
    safeUrl = assertAllowedRetailerEndpointUrl(rawUrl, options?.extraAllowedHosts);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      httpStatus: null,
      wafBlockKind: 'none',
      circuitBreakerSkipped: false,
      usedProxy: false,
      failedUrl: safeDiagRawUrl,
      networkError: null,
    };
  }

  const safeDiagUrl = sanitizeUrlForDiagnostics(safeUrl) ?? safeUrl;
  const parsedUrl = new URL(safeUrl);
  const isHtmlTarget = isLikelyHtmlEndpoint(safeUrl);
  const isKnownNetwork = ['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra', 'oba'].includes(
    provider.slug,
  );

  // Quando fetchFn é injetado (testes unitários), desliga jitter artificial e evita poluição entre testes no circuit breaker global
  const res = await resilientRetailFetch({
    provider: toResilientRetailerProviderId(provider.slug),
    url: safeUrl,
    method: 'GET',
    acceptKind: isHtmlTarget ? 'html' : 'json',
    referer: provider.referer ?? `${parsedUrl.origin}/`,
    timeoutMs,
    maxConcurrent: 1,
    allowProxyFallback: isKnownNetwork,
    circuitBreakerEnabled: !options?.fetchFn,
    transientRetryBackoffsMs: options?.retryBackoffsMs ?? DEFAULT_STORE_TREE_RETRY_BACKOFFS_MS,
    retrySleepFn: options?.retrySleepFn,
    validateUrl: (u) => assertAllowedRetailerEndpointUrl(u, options?.extraAllowedHosts),
    fetchFn: options?.fetchFn
      ? (options.fetchFn as unknown as ResilientFetchLike)
      : undefined,
    minJitterMs: options?.fetchFn ? 0 : undefined,
    maxJitterMs: options?.fetchFn ? 0 : undefined,
  });

  if (!res.ok) {
    const netErr = res.networkError ?? null;
    const baseMsg = res.errorMessage ?? `HTTP ${res.status ?? 0} em ${parsedUrl.hostname}`;
    const causePart = netErr?.cause_code ? ` cause_code=${netErr.cause_code}` : '';
    return {
      ok: false,
      error: `${baseMsg} [url=${safeDiagUrl}${causePart}]`,
      httpStatus: res.status,
      wafBlockKind: res.wafBlockKind,
      circuitBreakerSkipped: res.circuitBreakerSkipped,
      usedProxy: res.usedProxy,
      failedUrl: safeDiagUrl,
      networkError: netErr,
    };
  }

  const rawText = res.text;
  let payloadToParse: unknown = rawText;
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      payloadToParse = JSON.parse(trimmed);
    } catch {
      return {
        ok: false,
        error: `JSON inválido de ${parsedUrl.hostname}`,
        httpStatus: res.status,
        wafBlockKind: 'none',
        circuitBreakerSkipped: false,
        usedProxy: res.usedProxy,
      };
    }
  } else if (!isHtmlTarget) {
    const htmlTree = parsePublicMenuHtmlCategories(trimmed);
    const htmlPaths = flattenStoreCategoryPaths(htmlTree);
    if (htmlPaths.length > 0) {
      return {
        ok: true,
        tree: htmlTree,
        paths: htmlPaths,
        sourceUrl: safeUrl,
        httpStatus: res.status,
        usedProxy: res.usedProxy,
      };
    }
    return {
      ok: false,
      error: `Resposta não-JSON de ${parsedUrl.hostname}`,
      httpStatus: res.status,
      wafBlockKind: res.wafBlockKind,
      circuitBreakerSkipped: false,
      usedProxy: res.usedProxy,
    };
  }

  const tree = provider.parsePayload(payloadToParse);
  const paths = flattenStoreCategoryPaths(tree);
  if (paths.length === 0) {
    return {
      ok: false,
      error: `Árvore vazia retornada por ${parsedUrl.hostname}`,
      httpStatus: res.status,
      wafBlockKind: 'none',
      circuitBreakerSkipped: false,
      usedProxy: res.usedProxy,
    };
  }

  return {
    ok: true,
    tree,
    paths,
    sourceUrl: safeUrl,
    httpStatus: res.status,
    usedProxy: res.usedProxy,
  };
}

interface StoreTreeFetchPayloadWithMeta extends StoreTreeFetchPayload {
  httpStatus: number | null;
  usedProxy: boolean;
}

async function fetchProviderTreeWithFallback(
  provider: StoreCategoryProvider,
  options?: {
    fetchFn?: FetchLike;
    timeoutMs?: number;
    delayBetweenEndpointsMs?: number;
    extraAllowedHosts?: ReadonlySet<string>;
    retryBackoffsMs?: ReadonlyArray<number>;
    retrySleepFn?: (ms: number) => Promise<void>;
  },
): Promise<StoreTreeFetchPayloadWithMeta> {
  const delayBetweenEndpointsMs =
    options?.delayBetweenEndpointsMs ?? DEFAULT_DELAY_BETWEEN_ENDPOINTS_MS;
  const errors: string[] = [];
  let bestPartial: StoreTreeFetchPayloadWithMeta | null = null;
  let lastHttpStatus: number | null = null;
  let lastWafBlockKind: WafBlockKind = 'none';
  let anyCircuitSkipped = false;
  let anyUsedProxy = false;
  let lastFailedUrl: string | null = null;
  let lastNetworkError: NetworkErrorDetails | null = null;

  const blockedHostnames = new Set<string>();
  const getHostnameSafe = (rawUrl: string): string => {
    try {
      return new URL(rawUrl).hostname.toLowerCase();
    } catch {
      return '';
    }
  };

  const recordFailure = (
    rawUrl: string,
    attempt: Extract<SingleRetailerAttemptResult, { ok: false }>,
  ): { stopAll: boolean; stopCurrentHost: boolean } => {
    errors.push(attempt.error);
    if (attempt.httpStatus !== null) lastHttpStatus = attempt.httpStatus;
    if (attempt.wafBlockKind !== 'none') lastWafBlockKind = attempt.wafBlockKind;
    if (attempt.circuitBreakerSkipped) anyCircuitSkipped = true;
    if (attempt.usedProxy) anyUsedProxy = true;
    lastFailedUrl = attempt.failedUrl ?? sanitizeUrlForDiagnostics(rawUrl);
    if (attempt.networkError) lastNetworkError = attempt.networkError;
    const host = getHostnameSafe(rawUrl);
    if (attempt.wafBlockKind !== 'none' && host) {
      blockedHostnames.add(host);
    }
    return {
      stopAll: attempt.circuitBreakerSkipped,
      stopCurrentHost: attempt.circuitBreakerSkipped || attempt.wafBlockKind !== 'none',
    };
  };

  // Modo agregado (ex.: Shopify St. Marche combinando collections.json + products.json)
  if (provider.aggregateEndpoints) {
    const groups =
      provider.paginatedEndpointGroups && provider.paginatedEndpointGroups.length > 0
        ? provider.paginatedEndpointGroups
        : [provider.endpoints];

    for (const group of groups) {
      const aggregatedPaths: string[] = [];
      let firstSuccessUrl: string | null = null;
      let groupSucceeded = 0;
      let stopAllGroups = false;

      for (let idx = 0; idx < group.length; idx += 1) {
        const endpointUrl = group[idx]!;
        const host = getHostnameSafe(endpointUrl);
        if (host && blockedHostnames.has(host)) {
          continue;
        }
        if (delayBetweenEndpointsMs > 0 && (idx > 0 || errors.length > 0)) {
          await waitHumanJitter();
        }
        const attempt = await fetchSingleRetailerUrl(provider, endpointUrl, options);
        if (attempt.ok) {
          groupSucceeded += 1;
          if (attempt.httpStatus !== null) lastHttpStatus = attempt.httpStatus;
          if (attempt.usedProxy) anyUsedProxy = true;
          if (!firstSuccessUrl) firstSuccessUrl = attempt.sourceUrl;
          aggregatedPaths.push(...attempt.paths);
        } else {
          const decision = recordFailure(endpointUrl, attempt);
          if (decision.stopAll) {
            stopAllGroups = true;
            break;
          }
          if (decision.stopCurrentHost) {
            break;
          }
        }
      }

      if (groupSucceeded > 0 && aggregatedPaths.length > 0) {
        const merged = mergeNormalizedStorePaths(aggregatedPaths);
        return {
          tree: buildTreeFromFlatPaths(merged),
          paths: merged,
          sourceUrl: firstSuccessUrl ?? group[0]!,
          httpStatus: lastHttpStatus ?? 200,
          usedProxy: anyUsedProxy,
        };
      }
      if (stopAllGroups) break;
    }

    throw new StoreTreeFetchError(
      errors.join(' | ') || `Falha ao consultar árvore de ${provider.name}.`,
      {
        httpStatus: lastHttpStatus,
        wafBlockKind: lastWafBlockKind,
        circuitBreakerSkipped: anyCircuitSkipped,
        usedProxy: anyUsedProxy,
        failedUrl: lastFailedUrl,
        networkError: lastNetworkError,
      },
    );
  }

  let stoppedAllByCircuit = false;
  for (let i = 0; i < provider.endpoints.length; i += 1) {
    const endpointUrl = provider.endpoints[i]!;
    const host = getHostnameSafe(endpointUrl);
    if (host && blockedHostnames.has(host)) {
      continue;
    }
    if (i > 0 && delayBetweenEndpointsMs > 0) {
      await waitHumanJitter();
    }

    const attempt = await fetchSingleRetailerUrl(provider, endpointUrl, options);
    if (attempt.ok) {
      if (attempt.httpStatus !== null) lastHttpStatus = attempt.httpStatus;
      if (attempt.usedProxy) anyUsedProxy = true;
      // Se o provedor possui coleta paginada e o endpoint simples trouxe poucos caminhos (< 10),
      // tenta complementar com as páginas.
      if (
        provider.paginatedEndpointGroups &&
        provider.paginatedEndpointGroups.length > 0 &&
        attempt.paths.length < 10
      ) {
        bestPartial = {
          tree: attempt.tree,
          paths: attempt.paths,
          sourceUrl: attempt.sourceUrl,
          httpStatus: attempt.httpStatus ?? 200,
          usedProxy: attempt.usedProxy,
        };
        break;
      }
      return {
        tree: attempt.tree,
        paths: attempt.paths,
        sourceUrl: attempt.sourceUrl,
        httpStatus: attempt.httpStatus ?? 200,
        usedProxy: attempt.usedProxy,
      };
    }
    const decision = recordFailure(endpointUrl, attempt);
    if (decision.stopAll) {
      stoppedAllByCircuit = true;
      break;
    }
  }

  // Coleta agregada paginada (pula automaticamente hosts já bloqueados por WAF/403/429)
  if (
    !stoppedAllByCircuit &&
    provider.paginatedEndpointGroups &&
    provider.paginatedEndpointGroups.length > 0
  ) {
    for (const group of provider.paginatedEndpointGroups) {
      const aggregatedPaths: string[] = bestPartial ? [...bestPartial.paths] : [];
      let firstSuccessUrl: string | null = bestPartial?.sourceUrl ?? null;
      let groupSucceededPages = 0;
      let stopAllGroups = false;

      for (let pIdx = 0; pIdx < group.length; pIdx += 1) {
        const pageUrl = group[pIdx]!;
        const host = getHostnameSafe(pageUrl);
        if (host && blockedHostnames.has(host)) {
          break;
        }
        if (delayBetweenEndpointsMs > 0 && (pIdx > 0 || errors.length > 0)) {
          await waitHumanJitter();
        }
        const pageAttempt = await fetchSingleRetailerUrl(provider, pageUrl, options);
        if (pageAttempt.ok) {
          groupSucceededPages += 1;
          if (pageAttempt.httpStatus !== null) lastHttpStatus = pageAttempt.httpStatus;
          if (pageAttempt.usedProxy) anyUsedProxy = true;
          if (!firstSuccessUrl) firstSuccessUrl = pageAttempt.sourceUrl;
          aggregatedPaths.push(...pageAttempt.paths);
        } else {
          const decision = recordFailure(pageUrl, pageAttempt);
          if (decision.stopAll) {
            stopAllGroups = true;
            break;
          }
          if (decision.stopCurrentHost || pIdx === 0) {
            break;
          }
        }
      }

      if (groupSucceededPages > 0 && aggregatedPaths.length > 0) {
        const merged = mergeNormalizedStorePaths(aggregatedPaths);
        const tree = buildTreeFromFlatPaths(merged);
        return {
          tree,
          paths: merged,
          sourceUrl: firstSuccessUrl ?? group[0]!,
          httpStatus: lastHttpStatus ?? 200,
          usedProxy: anyUsedProxy,
        };
      }
      if (stopAllGroups) break;
    }
  }

  if (bestPartial && bestPartial.paths.length > 0) {
    return bestPartial;
  }

  throw new StoreTreeFetchError(
    errors.join(' | ') || `Falha ao consultar árvore de ${provider.name}.`,
    {
      httpStatus: lastHttpStatus,
      wafBlockKind: lastWafBlockKind,
      circuitBreakerSkipped: anyCircuitSkipped,
      usedProxy: anyUsedProxy,
      failedUrl: lastFailedUrl,
      networkError: lastNetworkError,
    },
  );
}

export class FirestoreStoreCategoryTreeStore implements StoreCategoryTreeStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async getTree(redeSlug: string): Promise<StoreCategoryTreeDoc | null> {
    const snap = await this.db
      .collection(STORE_CATEGORY_TREES_COLLECTION)
      .doc(redeSlug)
      .get();
    if (!snap.exists) return null;
    const data = (snap.data() as Record<string, unknown> | undefined) ?? {};
    return normalizeStoredTreeDoc(snap.id, data);
  }

  async listTrees(): Promise<StoreCategoryTreeDoc[]> {
    const snap = await this.db.collection(STORE_CATEGORY_TREES_COLLECTION).limit(50).get();
    return snap.docs.map((doc) =>
      normalizeStoredTreeDoc(doc.id, (doc.data() as Record<string, unknown> | undefined) ?? {}),
    );
  }

  async saveTree(doc: StoreCategoryTreeDoc): Promise<void> {
    await this.db
      .collection(STORE_CATEGORY_TREES_COLLECTION)
      .doc(doc.rede_slug)
      .set(doc, { merge: true });
  }
}

function normalizeStoredTreeDoc(
  id: string,
  data: Record<string, unknown>,
): StoreCategoryTreeDoc {
  const paths = Array.isArray(data.paths)
    ? data.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : [];
  const tree = Array.isArray(data.tree) ? (data.tree as StoreCategoryNode[]) : [];
  const rawStatus = typeof data.status === 'string' ? data.status : 'error';
  const status: StoreCategoryTreeDoc['status'] =
    rawStatus === 'ok' || rawStatus === 'partial_cached' || rawStatus === 'error'
      ? rawStatus
      : paths.length > 0
        ? 'ok'
        : 'error';
  const rawSource = typeof data.sync_source === 'string' ? data.sync_source : undefined;
  const syncSource: StoreTreeSyncSource | undefined =
    rawSource === 'server_api' ||
    rawSource === 'browser_import' ||
    rawSource === 'official_fallback' ||
    rawSource === 'cached' ||
    rawSource === 'internal_history' ||
    rawSource === 'none'
      ? rawSource
      : undefined;
  const nowIso = new Date().toISOString();

  const rawAisleMappings =
    data.aisle_mappings && typeof data.aisle_mappings === 'object' && !Array.isArray(data.aisle_mappings)
      ? (data.aisle_mappings as Record<string, unknown>)
      : null;
  let aisleMappings: Record<string, StoreAisleMappingEntry> | undefined;
  if (rawAisleMappings) {
    const cleaned: Record<string, StoreAisleMappingEntry> = {};
    for (const [normKey, rawVal] of Object.entries(rawAisleMappings)) {
      if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
      const rec = rawVal as Record<string, unknown>;
      const rawPath = typeof rec.raw_path === 'string' && rec.raw_path.trim() ? rec.raw_path.trim() : normKey;
      const normalizedPath =
        typeof rec.normalized_path === 'string' && rec.normalized_path.trim()
          ? rec.normalized_path.trim()
          : normKey;
      const level: StoreAisleMappingLevel = rec.level === 'leaf' ? 'leaf' : 'group';
      const mappedPtk =
        typeof rec.mapped_product_type_key === 'string' && rec.mapped_product_type_key.trim()
          ? rec.mapped_product_type_key.trim().toLowerCase()
          : null;
      const mappedGroup =
        typeof rec.mapped_group_key === 'string' && rec.mapped_group_key.trim()
          ? rec.mapped_group_key.trim().toLowerCase()
          : null;
      const mappedMacro =
        typeof rec.mapped_categoria_macro === 'string' && rec.mapped_categoria_macro.trim()
          ? rec.mapped_categoria_macro.trim()
          : null;
      const confidence =
        typeof rec.confidence === 'number' && Number.isFinite(rec.confidence)
          ? Math.min(1, Math.max(0, Math.round(rec.confidence * 100) / 100))
          : 0.9;
      const manualOverride = rec.manual_override === true;
      const mappingSource =
        rec.mapping_source === 'manual_override' || manualOverride
          ? 'manual_override'
          : 'deterministic_auto';
      const updatedAt =
        typeof rec.updated_at === 'string' && rec.updated_at.trim() ? rec.updated_at.trim() : nowIso;
      cleaned[normalizedPath] = {
        raw_path: rawPath,
        normalized_path: normalizedPath,
        level,
        mapped_product_type_key: level === 'leaf' ? mappedPtk : null,
        mapped_group_key: mappedGroup,
        mapped_categoria_macro: mappedMacro,
        confidence,
        mapping_source: mappingSource,
        manual_override: manualOverride,
        updated_at: updatedAt,
      };
    }
    if (Object.keys(cleaned).length > 0) {
      aisleMappings = cleaned;
    }
  }

  return {
    id,
    rede_slug: typeof data.rede_slug === 'string' ? data.rede_slug : id,
    rede_nome: typeof data.rede_nome === 'string' ? data.rede_nome : id,
    platform:
      data.platform === 'vtex' ||
      data.platform === 'gpa_api' ||
      data.platform === 'shopify' ||
      data.platform === 'custom'
        ? data.platform
        : 'custom',
    source_url: typeof data.source_url === 'string' ? data.source_url : '',
    status,
    ...(syncSource ? { sync_source: syncSource } : {}),
    ...(typeof data.api_paths_count === 'number'
      ? { api_paths_count: data.api_paths_count }
      : {}),
    ...(typeof data.internal_history_paths_count === 'number'
      ? { internal_history_paths_count: data.internal_history_paths_count }
      : {}),
    total_paths: typeof data.total_paths === 'number' ? data.total_paths : paths.length,
    total_departments:
      typeof data.total_departments === 'number' ? data.total_departments : tree.length,
    paths,
    tree,
    ...(aisleMappings ? { aisle_mappings: aisleMappings } : {}),
    ...(typeof data.aisle_mappings_updated_at === 'string'
      ? { aisle_mappings_updated_at: data.aisle_mappings_updated_at }
      : {}),
    error_message: typeof data.error_message === 'string' ? data.error_message : null,
    last_sync_attempt_at:
      typeof data.last_sync_attempt_at === 'string'
        ? data.last_sync_attempt_at
        : typeof data.updated_at === 'string'
          ? data.updated_at
          : nowIso,
    created_at:
      typeof data.created_at === 'string'
        ? data.created_at
        : typeof data.updated_at === 'string'
          ? data.updated_at
          : nowIso,
    updated_at: typeof data.updated_at === 'string' ? data.updated_at : nowIso,
  };
}

/**
 * Sincroniza as árvores públicas de categorias de todas as redes (ou subset informado)
 * de forma SEQUENCIAL com headers de navegador real e intervalo entre requisições para
 * reduzir HTTP 429, consolidando automaticamente caminhos históricos do catálogo interno
 * (`global_products_catalog.gpc` + `market_price_cache`) e sinalizando `needs_browser_fallback`
 * para redes bloqueadas pelo IP de datacenter.
 */
export async function syncAllStoreCategoryTrees(options?: {
  store?: StoreCategoryTreeStore;
  internalPathsReader?: InternalStorePathsReader;
  providers?: ReadonlyArray<StoreCategoryProvider>;
  networkSlugs?: ReadonlyArray<string>;
  envSource?: NodeJS.ProcessEnv;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  delayBetweenNetworksMs?: number;
  delayBetweenEndpointsMs?: number;
  extraAllowedHosts?: ReadonlySet<string>;
  retryBackoffsMs?: ReadonlyArray<number>;
  retrySleepFn?: (ms: number) => Promise<void>;
}): Promise<SyncAllStoreTreesResult> {
  const store = options?.store ?? new FirestoreStoreCategoryTreeStore();
  const internalPathsReader =
    options?.internalPathsReader ??
    (options?.store ? null : new FirestoreInternalStorePathsReader());
  const filterSet =
    options?.networkSlugs && options.networkSlugs.length > 0
      ? new Set(options.networkSlugs.map((s) => s.trim().toLowerCase()))
      : null;
  const explicitlyRequestedOba = Boolean(filterSet?.has('oba'));
  const allProviders =
    options?.providers ??
    getRegisteredStoreCategoryProviders({
      envSource: options?.envSource,
      includeOba: explicitlyRequestedOba,
    });

  const targetProviders = filterSet
    ? allProviders.filter((p) => filterSet.has(p.slug.toLowerCase()))
    : allProviders;

  const delayBetweenNetworksMs =
    options?.delayBetweenNetworksMs ?? DEFAULT_DELAY_BETWEEN_NETWORKS_MS;
  const delayBetweenEndpointsMs =
    options?.delayBetweenEndpointsMs ?? DEFAULT_DELAY_BETWEEN_ENDPOINTS_MS;

  const internalPathsByNetwork: Record<string, string[]> = internalPathsReader
    ? await internalPathsReader
        .readInternalPathsByNetwork(targetProviders)
        .catch(() => ({}) as Record<string, string[]>)
    : {};

  const syncedAt = new Date().toISOString();
  const results: SyncSingleStoreResult[] = [];

  for (let i = 0; i < targetProviders.length; i += 1) {
    if (i > 0 && delayBetweenNetworksMs > 0) {
      await sleepMs(delayBetweenNetworksMs);
    }

    const provider = targetProviders[i]!;
    const existing = await store.getTree(provider.slug).catch(() => null);
    const internalPaths = internalPathsByNetwork[provider.slug] ?? [];
    const browserFallbackEndpoints = getBrowserFallbackEndpoints(provider);
    const browserFallbackPaginatedGroups = getBrowserFallbackPaginatedGroups(provider);

    const officialFallbackPaths = provider.fallbackOfficialDepartments ?? [];
    const networkProviderId = (
      ['mambo', 'paodeacucar', 'stmarche', 'naturaldaterra'].includes(provider.slug)
        ? provider.slug
        : null
    ) as ExternalApiProviderId | null;
    const syncStartedAtMs = Date.now();

    try {
      const fetched = await fetchProviderTreeWithFallback(provider, {
        fetchFn: options?.fetchFn,
        timeoutMs: options?.timeoutMs,
        delayBetweenEndpointsMs,
        extraAllowedHosts: options?.extraAllowedHosts,
        retryBackoffsMs: options?.retryBackoffsMs,
        retrySleepFn: options?.retrySleepFn,
      });

      if (networkProviderId) {
        recordExternalApiCall({
          provider: networkProviderId,
          operation: 'sync_category_tree',
          ok: true,
          httpStatus: fetched.httpStatus ?? 200,
          latencyMs: Date.now() - syncStartedAtMs,
          usedProxy: fetched.usedProxy,
        });
      }

      const extraPaths = mergeNormalizedStorePaths(officialFallbackPaths, internalPaths);
      const finalTree =
        extraPaths.length > 0
          ? mergeStoreCategoryTreeWithFlatPaths(fetched.tree, extraPaths)
          : fetched.tree;
      const mergedPaths = flattenStoreCategoryPaths(finalTree);

      const doc: StoreCategoryTreeDoc = {
        id: provider.slug,
        rede_slug: provider.slug,
        rede_nome: provider.name,
        platform: provider.platform,
        source_url: fetched.sourceUrl,
        status: 'ok',
        sync_source: 'server_api',
        api_paths_count: fetched.paths.length,
        internal_history_paths_count: internalPaths.length,
        total_paths: mergedPaths.length,
        total_departments: finalTree.length,
        paths: mergedPaths,
        tree: finalTree,
        ...(existing?.aisle_mappings ? { aisle_mappings: existing.aisle_mappings } : {}),
        ...(existing?.aisle_mappings_updated_at
          ? { aisle_mappings_updated_at: existing.aisle_mappings_updated_at }
          : {}),
        error_message: null,
        last_sync_attempt_at: syncedAt,
        created_at: existing?.created_at ?? syncedAt,
        updated_at: syncedAt,
      };

      await store.saveTree(doc);

      results.push({
        rede_slug: doc.rede_slug,
        rede_nome: doc.rede_nome,
        platform: doc.platform,
        status: 'ok',
        sync_source: 'server_api',
        api_paths_count: fetched.paths.length,
        internal_history_paths_count: internalPaths.length,
        total_paths: doc.total_paths,
        total_departments: doc.total_departments,
        source_url: doc.source_url,
        updated_at: doc.updated_at,
        error_message: null,
        preserved_cache: false,
        needs_browser_fallback: false,
        browser_fallback_endpoints: browserFallbackEndpoints,
        ...(browserFallbackPaginatedGroups.length > 0
          ? { browser_fallback_paginated_groups: browserFallbackPaginatedGroups }
          : {}),
      });
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : 'Falha desconhecida ao sincronizar.';
      const treeErr = err instanceof StoreTreeFetchError ? err : null;
      const netErr = treeErr?.networkError ?? formatNetworkErrorDetails(err);
      const failedUrl =
        treeErr?.failedUrl ?? sanitizeUrlForDiagnostics(provider.endpoints[0] ?? null);
      const syncErrorCode = treeErr?.circuitBreakerSkipped
        ? 'CIRCUIT_BREAKER_OPEN'
        : treeErr && treeErr.wafBlockKind !== 'none'
          ? treeErr.wafBlockKind.toUpperCase()
          : 'TREE_SYNC_FAILED';

      console.error(
        `[sync_category_tree] network=${provider.slug} url=${failedUrl ?? 'unknown'} http_status=${treeErr?.httpStatus ?? 'null'} error_code=${syncErrorCode} cause_code=${netErr.cause_code ?? 'null'} cause_errno=${netErr.cause_errno ?? 'null'} cause_syscall=${netErr.cause_syscall ?? 'null'} cause_message=${JSON.stringify(netErr.cause_message)} message=${JSON.stringify(errorMessage)}`,
      );

      if (networkProviderId) {
        recordExternalApiCall({
          provider: networkProviderId,
          operation: 'sync_category_tree',
          ok: false,
          httpStatus: treeErr?.httpStatus ?? null,
          latencyMs: Date.now() - syncStartedAtMs,
          wafBlockKind: treeErr?.wafBlockKind ?? 'none',
          circuitBreakerSkipped: treeErr?.circuitBreakerSkipped ?? false,
          usedProxy: treeErr?.usedProxy ?? false,
          errorCode: syncErrorCode,
          errorMessage,
          url: failedUrl,
          causeCode: netErr.cause_code,
          causeErrno: netErr.cause_errno,
          causeSyscall: netErr.cause_syscall,
          causeMessage: netErr.cause_message,
        });
      }
      const existingPaths = existing?.paths ?? [];

      // Fallback seguro com departamentos oficiais da rede (ex.: St. Marche Shopify)
      // somados aos caminhos consolidados do catálogo/cache -> marca o card como `Sincronizado` (`status: 'ok'`).
      if (officialFallbackPaths.length > 0) {
        const mergedOfficialPaths = mergeNormalizedStorePaths(
          officialFallbackPaths,
          existingPaths,
          internalPaths,
        );
        const officialTree = buildTreeFromFlatPaths(mergedOfficialPaths);
        const doc: StoreCategoryTreeDoc = {
          id: provider.slug,
          rede_slug: provider.slug,
          rede_nome: provider.name,
          platform: provider.platform,
          source_url: `official://${provider.slug}-departments+internal-catalog`,
          status: 'ok',
          sync_source: 'official_fallback',
          api_paths_count: existing?.api_paths_count ?? 0,
          internal_history_paths_count: internalPaths.length,
          total_paths: mergedOfficialPaths.length,
          total_departments: officialTree.length,
          paths: mergedOfficialPaths,
          tree: officialTree,
          ...(existing?.aisle_mappings ? { aisle_mappings: existing.aisle_mappings } : {}),
          ...(existing?.aisle_mappings_updated_at
            ? { aisle_mappings_updated_at: existing.aisle_mappings_updated_at }
            : {}),
          error_message: null,
          last_sync_attempt_at: syncedAt,
          created_at: existing?.created_at ?? syncedAt,
          updated_at: syncedAt,
        };

        await store.saveTree(doc).catch(() => undefined);

        results.push({
          rede_slug: doc.rede_slug,
          rede_nome: doc.rede_nome,
          platform: doc.platform,
          status: 'ok',
          sync_source: 'official_fallback',
          api_paths_count: doc.api_paths_count ?? 0,
          internal_history_paths_count: internalPaths.length,
          total_paths: doc.total_paths,
          total_departments: doc.total_departments,
          source_url: doc.source_url,
          updated_at: doc.updated_at,
          error_message: null,
          preserved_cache: true,
          needs_browser_fallback: false,
          browser_fallback_endpoints: browserFallbackEndpoints,
          ...(browserFallbackPaginatedGroups.length > 0
            ? { browser_fallback_paginated_groups: browserFallbackPaginatedGroups }
            : {}),
        });
        continue;
      }

      const mergedFallbackPaths = mergeNormalizedStorePaths(existingPaths, internalPaths);
      const hasFallbackPaths = mergedFallbackPaths.length > 0;
      const syncSource: StoreTreeSyncSource =
        existingPaths.length > 0
          ? 'cached'
          : internalPaths.length > 0
            ? 'internal_history'
            : 'none';

      const fallbackTree = hasFallbackPaths ? buildTreeFromFlatPaths(mergedFallbackPaths) : [];
      const doc: StoreCategoryTreeDoc = hasFallbackPaths
        ? {
            id: provider.slug,
            rede_slug: provider.slug,
            rede_nome: provider.name,
            platform: provider.platform,
            source_url:
              existing?.source_url ||
              (internalPaths.length > 0
                ? 'internal://global_products_catalog+market_price_cache'
                : provider.endpoints[0] ?? ''),
            status: 'partial_cached',
            sync_source: syncSource,
            api_paths_count: existing?.api_paths_count ?? 0,
            internal_history_paths_count: internalPaths.length,
            total_paths: mergedFallbackPaths.length,
            total_departments: fallbackTree.length,
            paths: mergedFallbackPaths,
            tree: fallbackTree,
            ...(existing?.aisle_mappings ? { aisle_mappings: existing.aisle_mappings } : {}),
            ...(existing?.aisle_mappings_updated_at
              ? { aisle_mappings_updated_at: existing.aisle_mappings_updated_at }
              : {}),
            error_message: errorMessage,
            last_sync_attempt_at: syncedAt,
            created_at: existing?.created_at ?? syncedAt,
            updated_at:
              mergedFallbackPaths.length > existingPaths.length
                ? syncedAt
                : existing?.updated_at ?? syncedAt,
          }
        : {
            id: provider.slug,
            rede_slug: provider.slug,
            rede_nome: provider.name,
            platform: provider.platform,
            source_url: provider.endpoints[0] ?? '',
            status: 'error',
            sync_source: 'none',
            api_paths_count: 0,
            internal_history_paths_count: 0,
            total_paths: 0,
            total_departments: 0,
            paths: [],
            tree: [],
            error_message: errorMessage,
            last_sync_attempt_at: syncedAt,
            created_at: existing?.created_at ?? syncedAt,
            updated_at: syncedAt,
          };

      await store.saveTree(doc).catch(() => undefined);

      results.push({
        rede_slug: doc.rede_slug,
        rede_nome: doc.rede_nome,
        platform: doc.platform,
        status: doc.status,
        sync_source: syncSource,
        api_paths_count: doc.api_paths_count ?? 0,
        internal_history_paths_count: internalPaths.length,
        total_paths: doc.total_paths,
        total_departments: doc.total_departments,
        source_url: doc.source_url,
        updated_at: doc.updated_at,
        error_message: errorMessage,
        preserved_cache: hasFallbackPaths,
        needs_browser_fallback: true,
        browser_fallback_endpoints: browserFallbackEndpoints,
        ...(browserFallbackPaginatedGroups.length > 0
          ? { browser_fallback_paginated_groups: browserFallbackPaginatedGroups }
          : {}),
      });
    }
  }

  const succeeded = results.filter((r) => r.status === 'ok').length;
  const cachedFallback = results.filter((r) => r.status === 'partial_cached').length;
  const failed = results.filter((r) => r.status === 'error').length;
  const browserFallbackNeeded = results.filter((r) => r.needs_browser_fallback).length;

  return {
    synced_at: syncedAt,
    total_networks: results.length,
    succeeded,
    cached_fallback: cachedFallback,
    failed,
    browser_fallback_needed: browserFallbackNeeded,
    results,
  };
}

/**
 * Persiste árvore coletada diretamente pelo navegador do administrador (fallback híbrido
 * quando o IP do datacenter sofre HTTP 429/403), mesclando automaticamente caminhos históricos
 * do catálogo interno (`global_products_catalog.gpc` + `market_price_cache`).
 */
export async function importStoreCategoryTreeFromBrowser(
  params: {
    redeSlug: string;
    paths?: ReadonlyArray<string>;
    rawPayload?: unknown;
    sourceUrl?: string;
  },
  options?: {
    store?: StoreCategoryTreeStore;
    internalPathsReader?: InternalStorePathsReader;
    providers?: ReadonlyArray<StoreCategoryProvider>;
    extraAllowedHosts?: ReadonlySet<string>;
  },
): Promise<SyncSingleStoreResult> {
  const store = options?.store ?? new FirestoreStoreCategoryTreeStore();
  const internalPathsReader =
    options?.internalPathsReader ??
    (options?.store ? null : new FirestoreInternalStorePathsReader());
  const providers = options?.providers ?? getRegisteredStoreCategoryProviders();
  const normalizedSlug = params.redeSlug.trim().toLowerCase();
  const provider = providers.find((p) => p.slug.toLowerCase() === normalizedSlug);

  if (!provider) {
    throw new Error(`Rede varejista não registrada: "${params.redeSlug}".`);
  }

  let validatedSourceUrl = provider.endpoints[0] ?? '';
  if (params.sourceUrl && params.sourceUrl.trim().length > 0) {
    validatedSourceUrl = assertAllowedRetailerEndpointUrl(
      params.sourceUrl.trim(),
      options?.extraAllowedHosts,
    );
  }

  const parsedFromRaw =
    params.rawPayload !== undefined
      ? flattenStoreCategoryPaths(provider.parsePayload(params.rawPayload))
      : [];
  const providedPaths = Array.isArray(params.paths)
    ? flattenStoreCategoryPaths(buildTreeFromFlatPaths(params.paths))
    : [];
  const importedPaths = mergeNormalizedStorePaths(providedPaths, parsedFromRaw);

  if (importedPaths.length === 0) {
    throw new Error(
      `Nenhum caminho departamental válido encontrado no payload importado para ${provider.name}.`,
    );
  }

  const existing = await store.getTree(provider.slug).catch(() => null);
  const internalPathsByNetwork: Record<string, string[]> = internalPathsReader
    ? await internalPathsReader
        .readInternalPathsByNetwork([provider])
        .catch(() => ({}) as Record<string, string[]>)
    : {};
  const internalPaths = internalPathsByNetwork[provider.slug] ?? [];

  const mergedPaths = mergeNormalizedStorePaths(importedPaths, internalPaths);
  const mergedTree = buildTreeFromFlatPaths(mergedPaths);
  const nowIso = new Date().toISOString();

  const doc: StoreCategoryTreeDoc = {
    id: provider.slug,
    rede_slug: provider.slug,
    rede_nome: provider.name,
    platform: provider.platform,
    source_url: validatedSourceUrl,
    status: 'ok',
    sync_source: 'browser_import',
    api_paths_count: importedPaths.length,
    internal_history_paths_count: internalPaths.length,
    total_paths: mergedPaths.length,
    total_departments: mergedTree.length,
    paths: mergedPaths,
    tree: mergedTree,
    ...(existing?.aisle_mappings ? { aisle_mappings: existing.aisle_mappings } : {}),
    ...(existing?.aisle_mappings_updated_at
      ? { aisle_mappings_updated_at: existing.aisle_mappings_updated_at }
      : {}),
    error_message: null,
    last_sync_attempt_at: nowIso,
    created_at: existing?.created_at ?? nowIso,
    updated_at: nowIso,
  };

  await store.saveTree(doc);

  return {
    rede_slug: doc.rede_slug,
    rede_nome: doc.rede_nome,
    platform: doc.platform,
    status: 'ok',
    sync_source: 'browser_import',
    api_paths_count: importedPaths.length,
    internal_history_paths_count: internalPaths.length,
    total_paths: doc.total_paths,
    total_departments: doc.total_departments,
    source_url: doc.source_url,
    updated_at: doc.updated_at,
    error_message: null,
    preserved_cache: false,
    needs_browser_fallback: false,
    browser_fallback_endpoints: getBrowserFallbackEndpoints(provider),
    ...(getBrowserFallbackPaginatedGroups(provider).length > 0
      ? { browser_fallback_paginated_groups: getBrowserFallbackPaginatedGroups(provider) }
      : {}),
  };
}

/**
 * Normaliza uma trilha departamental nativa vinda do Cache 4 Redes (`store_category_path`),
 * convertendo separadores (`/`, `»`) em ` > ` e removendo eventual prefixo com o nome da loja.
 */
export function normalizeStoreCategoryPathString(
  rawPath: string,
  provider?: StoreCategoryProvider,
): string {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (provider) {
    return stripLeadingRetailerPrefix(trimmed, provider);
  }
  return trimmed
    .split(/[/|>»]+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 6)
    .join(' > ');
}

/**
 * Retroalimentação automática: sempre que um registro é gravado no `Cache 4 Redes`
 * (`market_price_cache`) com `store_category_path`, incorpora esse caminho em
 * `store_category_trees/{rede_slug}` caso ainda não exista.
 */
export async function incorporateStoreCategoryPathIntoTree(
  params: {
    redeOrMarket: string;
    storeCategoryPath: string;
  },
  options?: {
    store?: StoreCategoryTreeStore;
    providers?: ReadonlyArray<StoreCategoryProvider>;
  },
): Promise<{
  incorporated: boolean;
  redeSlug: string | null;
  canonicalPath: string | null;
  totalPaths?: number;
}> {
  const providers = options?.providers ?? getRegisteredStoreCategoryProviders();
  const redeSlug = detectRetailerSlugFromText(params.redeOrMarket, providers);
  if (!redeSlug) {
    return { incorporated: false, redeSlug: null, canonicalPath: null };
  }

  const provider = providers.find((p) => p.slug === redeSlug);
  if (!provider) {
    return { incorporated: false, redeSlug: null, canonicalPath: null };
  }

  const canonicalPath = normalizeStoreCategoryPathString(params.storeCategoryPath, provider);
  if (!canonicalPath) {
    return { incorporated: false, redeSlug, canonicalPath: null };
  }

  const expandedPaths = flattenStoreCategoryPaths(buildTreeFromFlatPaths([canonicalPath]));
  if (expandedPaths.length === 0) {
    return { incorporated: false, redeSlug, canonicalPath: null };
  }

  const store = options?.store ?? new FirestoreStoreCategoryTreeStore();
  const existing = await store.getTree(redeSlug).catch(() => null);
  const existingPaths = existing?.paths ?? [];
  const existingNormSet = new Set(existingPaths.map((p) => normalizeTreeTextForMatch(p)));

  const hasNewPath = expandedPaths.some((p) => !existingNormSet.has(normalizeTreeTextForMatch(p)));
  if (!hasNewPath) {
    return {
      incorporated: false,
      redeSlug,
      canonicalPath,
      totalPaths: existingPaths.length,
    };
  }

  const mergedPaths = mergeNormalizedStorePaths(existingPaths, expandedPaths);
  const mergedTree = buildTreeFromFlatPaths(mergedPaths);
  const nowIso = new Date().toISOString();

  const updatedDoc: StoreCategoryTreeDoc = {
    id: provider.slug,
    rede_slug: provider.slug,
    rede_nome: provider.name,
    platform: provider.platform,
    source_url: existing?.source_url || 'internal://market_price_cache',
    status: existing?.status === 'ok' ? 'ok' : 'partial_cached',
    sync_source: existing?.sync_source ?? 'internal_history',
    api_paths_count: existing?.api_paths_count ?? 0,
    internal_history_paths_count:
      (existing?.internal_history_paths_count ?? 0) +
      expandedPaths.filter((p) => !existingNormSet.has(normalizeTreeTextForMatch(p))).length,
    total_paths: mergedPaths.length,
    total_departments: mergedTree.length,
    paths: mergedPaths,
    tree: mergedTree,
    ...(existing?.aisle_mappings ? { aisle_mappings: existing.aisle_mappings } : {}),
    ...(existing?.aisle_mappings_updated_at
      ? { aisle_mappings_updated_at: existing.aisle_mappings_updated_at }
      : {}),
    error_message: existing?.error_message ?? null,
    last_sync_attempt_at: existing?.last_sync_attempt_at ?? nowIso,
    created_at: existing?.created_at ?? nowIso,
    updated_at: nowIso,
  };

  await store.saveTree(updatedDoc);

  return {
    incorporated: true,
    redeSlug,
    canonicalPath,
    totalPaths: mergedPaths.length,
  };
}
