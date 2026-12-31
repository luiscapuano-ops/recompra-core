export type RetailNetworkCheckoutMode = 'one_click' | 'deep_link' | 'search_assist';
export type RetailNetworkPlatform = 'vtex' | 'gpa' | 'shopify';

export interface RetailNetworkSpRegionConfig {
  cep: string;
  salesChannel?: string;
  defaultSellerId?: string;
  spBranchSellerId?: string;
  spRegionId?: string;
  storeId?: number;
  hubName?: string;
  hubId?: string;
}

export interface RetailNetworkMetadata {
  slug: string;
  aliases: ReadonlyArray<string>;
  name: string;
  platform: RetailNetworkPlatform;
  checkoutMode: RetailNetworkCheckoutMode;
  checkoutModeLabel: string;
  /** Pedido mínimo em reais (BRL) quando aplicável */
  minOrderValue: number | null;
  currency: 'BRL';
  baseUrl: string;
  catalogSearchBaseUrl: string;
  categoryTreeUrl: string | null;
  checkoutCartBaseUrl: string | null;
  allowedHosts: ReadonlyArray<string>;
  spRegion: RetailNetworkSpRegionConfig;
  /** Variável de ambiente que habilita a rede quando ela não está ativa por padrão */
  featureFlagEnvVar: string | null;
  enabledByDefault: boolean;
  /** Controla se a rede entra automaticamente no Pódio padrão */
  activeInDefaultPodium: boolean;
}

export const OBA_HORTIFRUTI_FEATURE_FLAG_ENV = 'ENABLE_OBA_HORTIFRUTI';
export const OBA_HORTIFRUTI_SLUG = 'oba' as const;

export const OBA_HORTIFRUTI_NETWORK_METADATA: RetailNetworkMetadata = {
  slug: OBA_HORTIFRUTI_SLUG,
  aliases: ['oba', 'obahortifruti', 'oba_hortifruti', 'oba-hortifruti'],
  name: 'Oba Hortifruti',
  platform: 'vtex',
  checkoutMode: 'one_click',
  checkoutModeLabel: '1 clique',
  minOrderValue: 89.9,
  currency: 'BRL',
  baseUrl: 'https://www.obahortifruti.com.br',
  catalogSearchBaseUrl: 'https://www.obahortifruti.com.br/api/catalog_system/pub/products/search',
  categoryTreeUrl: 'https://www.obahortifruti.com.br/api/catalog_system/pub/category/tree/3',
  checkoutCartBaseUrl: 'https://www.obahortifruti.com.br/checkout/cart/add',
  allowedHosts: [
    'www.obahortifruti.com.br',
    'obahortifruti.com.br',
    'obahortifruti.vtexcommercestable.com.br',
  ],
  spRegion: {
    cep: '04538-133',
    salesChannel: '1',
    defaultSellerId: '1',
    spBranchSellerId: 'obaitaimbibi2',
    spRegionId: 'v2.FE402C694A6D5293568FAD11FC526488',
  },
  featureFlagEnvVar: OBA_HORTIFRUTI_FEATURE_FLAG_ENV,
  enabledByDefault: false,
  activeInDefaultPodium: false,
};

export const RETAIL_NETWORK_REGISTRY: ReadonlyArray<RetailNetworkMetadata> = [
  {
    slug: 'mambo',
    aliases: ['mambo', 'mambo_delivery'],
    name: 'Mambo',
    platform: 'vtex',
    checkoutMode: 'one_click',
    checkoutModeLabel: '1 clique',
    minOrderValue: null,
    currency: 'BRL',
    baseUrl: 'https://www.mambo.com.br',
    catalogSearchBaseUrl: 'https://www.mambo.com.br/api/catalog_system/pub/products/search',
    categoryTreeUrl: 'https://www.mambo.com.br/api/catalog_system/pub/category/tree/3',
    checkoutCartBaseUrl: 'https://www.mambo.com.br/checkout/cart/add',
    allowedHosts: ['www.mambo.com.br', 'mambo.com.br', 'mambo.vtexcommercestable.com.br'],
    spRegion: {
      cep: '04538-133',
      salesChannel: '1',
      defaultSellerId: '1',
      spBranchSellerId: 'mambodelivery204',
    },
    featureFlagEnvVar: null,
    enabledByDefault: true,
    activeInDefaultPodium: true,
  },
  {
    slug: 'naturaldaterra',
    aliases: ['naturaldaterra', 'natural_da_terra', 'ndt', 'hortifruti'],
    name: 'Natural da Terra',
    platform: 'vtex',
    checkoutMode: 'one_click',
    checkoutModeLabel: '1 clique',
    minOrderValue: null,
    currency: 'BRL',
    baseUrl: 'https://www.naturaldaterra.com.br',
    catalogSearchBaseUrl: 'https://www.naturaldaterra.com.br/api/catalog_system/pub/products/search',
    categoryTreeUrl: 'https://www.naturaldaterra.com.br/api/catalog_system/pub/category/tree/3',
    checkoutCartBaseUrl: 'https://www.naturaldaterra.com.br/checkout/cart/add',
    allowedHosts: [
      'www.naturaldaterra.com.br',
      'naturaldaterra.com.br',
      'naturaldaterra.vtexcommercestable.com.br',
    ],
    spRegion: {
      cep: '04538-133',
      salesChannel: '1',
      defaultSellerId: '1',
      spBranchSellerId: 'hortifrutibruruguaihf',
    },
    featureFlagEnvVar: null,
    enabledByDefault: true,
    activeInDefaultPodium: true,
  },
  {
    slug: 'paodeacucar',
    aliases: ['paodeacucar', 'pao_de_acucar', 'pda', 'gpa'],
    name: 'Pão de Açúcar',
    platform: 'gpa',
    checkoutMode: 'deep_link',
    checkoutModeLabel: 'Link direto',
    minOrderValue: null,
    currency: 'BRL',
    baseUrl: 'https://www.paodeacucar.com',
    catalogSearchBaseUrl: 'https://api.vendas.gpa.digital/pa/search/search',
    categoryTreeUrl: null,
    checkoutCartBaseUrl: null,
    allowedHosts: ['www.paodeacucar.com', 'paodeacucar.com', 'api.vendas.gpa.digital', 'api.gpa.digital'],
    spRegion: {
      cep: '04101-000',
      storeId: 461,
    },
    featureFlagEnvVar: null,
    enabledByDefault: true,
    activeInDefaultPodium: true,
  },
  {
    slug: 'stmarche',
    aliases: ['stmarche', 'st_marche', 'marche', 'saint_marche'],
    name: 'St. Marche',
    platform: 'shopify',
    checkoutMode: 'one_click',
    checkoutModeLabel: '1 clique',
    minOrderValue: null,
    currency: 'BRL',
    baseUrl: 'https://www.marche.com.br',
    catalogSearchBaseUrl: 'https://www.marche.com.br/products.json',
    categoryTreeUrl: null,
    checkoutCartBaseUrl: 'https://www.marche.com.br/cart',
    allowedHosts: ['www.marche.com.br', 'marche.com.br', 'www.stmarche.com.br', 'stmarche.com.br'],
    spRegion: {
      cep: '04538-133',
      hubName: 'Pavão',
      hubId: '66677604431',
    },
    featureFlagEnvVar: null,
    enabledByDefault: true,
    activeInDefaultPodium: true,
  },
  OBA_HORTIFRUTI_NETWORK_METADATA,
];

function isTruthyEnvFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  return norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on';
}

export function normalizeOptionalRetailNetworkSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const stripAccents = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const asciiLower = stripAccents(trimmed).toLowerCase();
  const norm = asciiLower.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const compact = asciiLower.replace(/[^a-z0-9]/g, '');
  if (!norm && !compact) return null;

  for (const net of RETAIL_NETWORK_REGISTRY) {
    const netCompact = stripAccents(net.slug).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (net.slug === norm || netCompact === compact) {
      return net.slug;
    }
    for (const alias of net.aliases) {
      const aliasAscii = stripAccents(alias).toLowerCase();
      const aliasNorm = aliasAscii.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      const aliasCompact = aliasAscii.replace(/[^a-z0-9]/g, '');
      if (aliasNorm === norm || aliasCompact === compact || aliasAscii === asciiLower) {
        return net.slug;
      }
    }
  }
  return null;
}

/**
 * Avalia de forma genérica se uma rede do `RETAIL_NETWORK_REGISTRY` está ativa no contexto:
 * - Redes com `enabledByDefault: true` estão sempre ativas.
 * - Redes atrás de feature flag (`featureFlagEnvVar`, ex.: `ENABLE_OBA_HORTIFRUTI`, futuro `ENABLE_CARREFOUR`)
 *   ativam-se quando a flag está ligada no ambiente ou via seleção explícita (`selectedNetworks`).
 */
export function isRetailNetworkEnabled(
  net: RetailNetworkMetadata,
  options?: {
    envSource?: NodeJS.ProcessEnv;
    selectedNetworks?: ReadonlyArray<string>;
    forceEnable?: boolean;
  },
): boolean {
  if (net.enabledByDefault) return true;
  if (options?.forceEnable === true) return true;
  const env = options?.envSource ?? process.env;
  if (net.featureFlagEnvVar && isTruthyEnvFlag(env[net.featureFlagEnvVar])) {
    return true;
  }
  if (Array.isArray(options?.selectedNetworks)) {
    return options.selectedNetworks.some(
      (entry) => normalizeOptionalRetailNetworkSlug(entry) === net.slug,
    );
  }
  return false;
}

/**
 * Verifica se o **Oba Hortifruti** está habilitado via feature flag (`ENABLE_OBA_HORTIFRUTI=true`)
 * ou seleção explícita (opt-in para validação com o Muse antes da ativação no Pódio padrão).
 */
export function isObaHortifrutiEnabled(options?: {
  envSource?: NodeJS.ProcessEnv;
  selectedNetworks?: ReadonlyArray<string>;
  forceEnable?: boolean;
}): boolean {
  return isRetailNetworkEnabled(OBA_HORTIFRUTI_NETWORK_METADATA, options);
}

/**
 * Retorna dinamicamente as redes ativas registradas em `RETAIL_NETWORK_REGISTRY`.
 * - Sem flags/seleção explícita, devolve todas as redes com `enabledByDefault: true`.
 * - Quando qualquer rede opcional tem sua `featureFlagEnvVar` ativada (ex.: `ENABLE_OBA_HORTIFRUTI=true`
 *   ou futuro `ENABLE_CARREFOUR=true`), ela entra automaticamente na lista sem alterações de UI.
 */
export function getActiveNetworks(options?: {
  envSource?: NodeJS.ProcessEnv;
  selectedNetworks?: ReadonlyArray<string>;
  includeOptional?: boolean;
  podiumOnly?: boolean;
}): RetailNetworkMetadata[] {
  return RETAIL_NETWORK_REGISTRY.filter((net) => {
    const enabled = isRetailNetworkEnabled(net, {
      envSource: options?.envSource,
      selectedNetworks: options?.selectedNetworks,
    });
    if (options?.podiumOnly && !net.activeInDefaultPodium && !enabled) {
      return false;
    }
    if (enabled) return true;
    return options?.includeOptional === true;
  });
}

export function getActiveNetworkSlugs(options?: {
  envSource?: NodeJS.ProcessEnv;
  selectedNetworks?: ReadonlyArray<string>;
  includeOptional?: boolean;
  podiumOnly?: boolean;
}): string[] {
  return getActiveNetworks(options).map((net) => net.slug);
}

/**
 * Alias retrocompatível para `getActiveNetworks`.
 */
export function listRetailNetworks(options?: {
  envSource?: NodeJS.ProcessEnv;
  selectedNetworks?: ReadonlyArray<string>;
  includeOptional?: boolean;
  podiumOnly?: boolean;
}): RetailNetworkMetadata[] {
  return getActiveNetworks(options);
}

export function getRegisteredNetworkSlugs(): string[] {
  return RETAIL_NETWORK_REGISTRY.map((net) => net.slug);
}

export function getNetworksByPlatform(
  platform: RetailNetworkPlatform,
  options?: {
    envSource?: NodeJS.ProcessEnv;
    selectedNetworks?: ReadonlyArray<string>;
    includeOptional?: boolean;
  },
): RetailNetworkMetadata[] {
  return getActiveNetworks(options).filter((net) => net.platform === platform);
}

export function getRetailNetworkMetadata(slugOrAlias: string): RetailNetworkMetadata | null {
  const canonical = normalizeOptionalRetailNetworkSlug(slugOrAlias);
  if (!canonical) return null;
  return RETAIL_NETWORK_REGISTRY.find((net) => net.slug === canonical) ?? null;
}

export function getRetailNetworkLabel(slugOrAlias: string): string {
  return getRetailNetworkMetadata(slugOrAlias)?.name ?? slugOrAlias;
}

/**
 * Normaliza uma chave regional opcional (ex.: CEP `04538-133` -> `sp_04538133` ou `hub_itaim`)
 * para preparo multi-hub/multi-CEP em `store_sku_index`.
 */
export function normalizeStoreRegionKey(rawRegionKey?: string | null): string | null {
  if (typeof rawRegionKey !== 'string') return null;
  const cleaned = rawRegionKey
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Constrói o ID de documento em `store_sku_index`:
 * - Sem `regionKey` (padrão SP atual): `${network}__${storeSkuId}` (100% retrocompatível)
 * - Com `regionKey` explícito (prontidão multi-hub/CEP, ex.: Carrefour/regional): `${network}__${regionKey}__${storeSkuId}`
 */
export function buildStoreSkuIndexDocId(
  network: string,
  storeSkuId: string,
  regionKey?: string | null,
): string {
  const safeNet = normalizeOptionalRetailNetworkSlug(network) ?? network.trim().toLowerCase();
  const safeSku = String(storeSkuId).trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  const normRegion = normalizeStoreRegionKey(regionKey);
  if (normRegion) {
    return `${safeNet}__${normRegion}__${safeSku}`;
  }
  return `${safeNet}__${safeSku}`;
}
