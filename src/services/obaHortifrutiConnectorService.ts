import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  isObaHortifrutiEnabled,
  OBA_HORTIFRUTI_NETWORK_METADATA,
  OBA_HORTIFRUTI_SLUG,
  type RetailNetworkMetadata,
} from '../config/retailNetworks.ts';
import { validateGs1Gtin } from '../engines/ingestion.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  withRecompraUtm,
  type RecompraUtmContext,
  type RecompraUtmOptions,
} from '../utils/recompraUtm.ts';
import { extractValidIndustrializedGtin } from './eanOracleCascadeService.ts';
import { buildCleanBrowserHeaders } from './retailHttpClient.ts';
import {
  FIRESTORE_WRITE_BATCH_CHUNK,
  STORE_SKU_INDEX_COLLECTION,
  VTEX_DEFAULT_PAGE_SIZE,
  VTEX_MAX_SEARCH_WINDOW_ITEMS,
} from './storeEanIndexService.ts';

export const OBA_BASE_URL = OBA_HORTIFRUTI_NETWORK_METADATA.baseUrl;
export const OBA_CATALOG_SEARCH_BASE_URL = OBA_HORTIFRUTI_NETWORK_METADATA.catalogSearchBaseUrl;
export const OBA_CHECKOUT_CART_ADD_URL = OBA_HORTIFRUTI_NETWORK_METADATA.checkoutCartBaseUrl!;
export const OBA_DEFAULT_SP_CEP = OBA_HORTIFRUTI_NETWORK_METADATA.spRegion.cep;
export const OBA_DEFAULT_SALES_CHANNEL = OBA_HORTIFRUTI_NETWORK_METADATA.spRegion.salesChannel ?? '1';
export const OBA_DEFAULT_SELLER_ID = OBA_HORTIFRUTI_NETWORK_METADATA.spRegion.defaultSellerId ?? '1';
export const OBA_MIN_ORDER_VALUE_BRL = OBA_HORTIFRUTI_NETWORK_METADATA.minOrderValue ?? 89.9;

const OBA_ALLOWED_HOSTS = new Set<string>(
  OBA_HORTIFRUTI_NETWORK_METADATA.allowedHosts.map((h) => h.toLowerCase()),
);

const SAFE_SKU_OR_SELLER_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_SALES_CHANNEL_REGEX = /^\d{1,4}$/;
const SAFE_CEP_DIGITS_REGEX = /^\d{8}$/;

export type ObaFetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface ObaEanClassification {
  rawEan: string | null;
  commercialGtin: string | null;
  isInternalWeighableEan: boolean;
}

export interface ObaCatalogSkuItem {
  network: typeof OBA_HORTIFRUTI_SLUG;
  productId: string;
  itemId: string;
  productName: string;
  brand: string | null;
  measurementUnit: string | null;
  unitMultiplier: number | null;
  price: number | null;
  listPrice: number | null;
  availableQuantity: number | null;
  isAvailable: boolean;
  link: string | null;
  addToCartLink: string | null;
  rawEan: string | null;
  commercialGtin: string | null;
  isInternalWeighableEan: boolean;
  sellerId: string;
  salesChannel: string;
  categoryPath: string | null;
  imageUrl: string | null;
  mapped_product_type_key: string | null;
}

export interface ObaStoreSkuIndexRecord {
  docId: string;
  network: typeof OBA_HORTIFRUTI_SLUG;
  store_sku_id: string;
  product_id: string;
  brand: string | null;
  /** Somente GTIN comercial GS1 válido; `null` para códigos internos de balança/pesáveis */
  gtin: string | null;
  raw_ean: string | null;
  is_internal_weighable_ean: boolean;
  store_product_name: string;
  store_category_path: string | null;
  measurement_unit: string | null;
  unit_multiplier: number | null;
  price: number | null;
  regular_price: number | null;
  promo_price: number | null;
  available_quantity: number | null;
  in_stock: boolean;
  image_url: string | null;
  product_url: string | null;
  add_to_cart_link: string | null;
  seller_id: string;
  sales_channel: string;
  mapped_product_type_key: string | null;
  mapping_source: 'taxonomy_resolver' | null;
  category_rank?: number | null;
  updated_at: string;
  last_seen_at: string;
  stale_marked_at: null;
}

export interface ObaTaxonomyResolverInput {
  productName: string;
  brand: string | null;
  categoryPath: string | null;
  measurementUnit: string | null;
  unitMultiplier: number | null;
  commercialGtin: string | null;
}

export type ObaTaxonomyKeyResolver = (input: ObaTaxonomyResolverInput) => string | null;

export interface ObaSpRegionValidationResult {
  ok: boolean;
  cep: string;
  salesChannel: string;
  regionId: string | null;
  spBranchSellerId: string | null;
  spBranchSellerName: string | null;
  catalogSellerId: string | null;
  sampleItemId: string | null;
  samplePrice: number | null;
  vtexSegmentCookie: string | null;
  reason: string | null;
}

export interface ObaOneClickCartItemInput {
  itemId: string;
  /** Quantidade de cliques no carrinho VTEX (inteiro >= 1). Se omitido e `desiredKg` + `unitMultiplier` forem informados, calcula automaticamente. */
  qty?: number;
  /** Peso desejado em kg para itens pesáveis (ex.: `0.7` com `unitMultiplier: 0.1` -> `qty: 7`). */
  desiredKg?: number;
  unitMultiplier?: number | null;
  measurementUnit?: string | null;
  sellerId?: string;
}

export interface ObaOneClickCartUrlOptions {
  items: ReadonlyArray<ObaOneClickCartItemInput>;
  salesChannel?: string;
  defaultSellerId?: string;
  /** Mantém `#/cart` ao final para abertura direta do carrinho VTEX (padrão: `true`) */
  includeCartHash?: boolean;
  utmContext?: RecompraUtmContext;
  utmOptions?: RecompraUtmOptions;
}

export interface ObaSkuIndexWriter {
  upsertBatch(records: ReadonlyArray<ObaStoreSkuIndexRecord>): Promise<number>;
}

export interface ObaCatalogConsolidationOptions {
  /** Lista de departamentos VTEX a varrer (ex.: `['2']` para Hortifrúti) ou termo `query` */
  departmentIds?: ReadonlyArray<string>;
  query?: string;
  cep?: string;
  salesChannel?: string;
  maxPagesPerQuery?: number;
  pageSize?: number;
  dryRun?: boolean;
  nowIso?: string;
  /** Opt-in explícito / feature flag */
  envSource?: NodeJS.ProcessEnv;
  selectedNetworks?: ReadonlyArray<string>;
  forceEnable?: boolean;
  resolveTaxonomyKey?: ObaTaxonomyKeyResolver;
  fetchFn?: ObaFetchLike;
  writer?: ObaSkuIndexWriter;
  timeoutMs?: number;
}

export interface ObaCatalogConsolidationResult {
  ok: boolean;
  network: typeof OBA_HORTIFRUTI_SLUG;
  dry_run: boolean;
  blocked_reason: string | null;
  sp_validation: ObaSpRegionValidationResult | null;
  pages_fetched: number;
  products_scanned: number;
  skus_mapped: number;
  weighable_internal_ean_skus: number;
  taxonomy_anchored_skus: number;
  written_docs: number;
  records: ObaStoreSkuIndexRecord[];
}

/**
 * Defesa SSRF: garante protocolo HTTPS e host explicitamente pertencente ao Oba Hortifruti.
 */
export function assertAllowedObaEndpointUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Protocolo não permitido para Oba Hortifruti: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!OBA_ALLOWED_HOSTS.has(host)) {
    throw new Error(`Host não permitido para Oba Hortifruti: ${host}`);
  }
  return parsed.toString();
}

function readStr(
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

function readPositiveNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[^\d.,-]/g, '').replace(',', '.').trim();
    if (!cleaned) return null;
    const parsed = Number.parseFloat(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function readRoundedPrice(raw: unknown): number | null {
  const num = readPositiveNumber(raw);
  return num !== null ? Math.round(num * 100) / 100 : null;
}

function readNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    return Number.parseInt(raw.trim(), 10);
  }
  return null;
}

function sanitizeHttpsUrl(raw: unknown, baseOrigin = OBA_BASE_URL): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const resolved = trimmed.startsWith('/') ? new URL(trimmed, baseOrigin) : new URL(trimmed);
    if (resolved.protocol !== 'https:') return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

export function normalizeCepDigits(rawCep: string): string {
  const digits = rawCep.replace(/\D/g, '').trim();
  if (!SAFE_CEP_DIGITS_REGEX.test(digits)) {
    throw new Error(`CEP inválido para região do Oba Hortifruti: "${rawCep}".`);
  }
  return digits;
}

export function buildObaVtexSegmentCookie(params: {
  salesChannel?: string;
  regionId?: string | null;
}): string {
  const sc = (params.salesChannel ?? OBA_DEFAULT_SALES_CHANNEL).trim();
  if (!SAFE_SALES_CHANNEL_REGEX.test(sc)) {
    throw new Error(`Sales channel (sc) inválido para Oba Hortifruti: "${sc}".`);
  }
  const payload = {
    campaigns: null,
    channel: sc,
    priceTables: null,
    regionId: params.regionId ?? null,
    utm_campaign: null,
    utm_source: null,
    utmi_campaign: null,
    currencyCode: 'BRL',
    currencySymbol: 'R$',
    countryCode: 'BRA',
    cultureInfo: 'pt-BR',
    channelPrivacy: 'public',
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

/**
 * Monta URL da API pública de busca VTEX do Oba Hortifruti respeitando:
 * - `sc` (sales channel)
 * - janela `_from` / `_to` (`<= 2499`)
 * - codificação com `%20` (evita HTTP 400 que o VTEX do Oba retorna com `+` em `ft`).
 */
export function buildObaCatalogSearchUrl(params?: {
  departmentId?: string;
  query?: string;
  salesChannel?: string;
  from?: number;
  to?: number;
  orderBy?: string;
}): string {
  const sc = (params?.salesChannel ?? OBA_DEFAULT_SALES_CHANNEL).trim();
  if (!SAFE_SALES_CHANNEL_REGEX.test(sc)) {
    throw new Error(`Sales channel (sc) inválido para Oba Hortifruti: "${sc}".`);
  }

  const from = Math.max(0, Math.floor(params?.from ?? 0));
  const rawTo = Math.floor(params?.to ?? from + VTEX_DEFAULT_PAGE_SIZE - 1);
  const to = Math.min(Math.max(from, rawTo), VTEX_MAX_SEARCH_WINDOW_ITEMS - 1);

  const queryParts: string[] = [];
  const hasDepartment = Boolean(
    params?.departmentId && /^\d+(?:\/\d+)*$/.test(params.departmentId.trim()),
  );
  if (hasDepartment) {
    queryParts.push(`fq=C:/${params!.departmentId!.trim()}/`);
  }
  if (params?.query && params.query.trim().length > 0) {
    queryParts.push(`ft=${encodeURIComponent(params.query.trim())}`);
  }
  queryParts.push(`sc=${encodeURIComponent(sc)}`);
  queryParts.push(`_from=${from}`);
  queryParts.push(`_to=${to}`);
  const explicitOrder = typeof params?.orderBy === 'string' ? params.orderBy.trim() : '';
  const effectiveOrder = explicitOrder || (hasDepartment ? 'OrderByTopSaleDESC' : '');
  if (effectiveOrder) {
    queryParts.push(`O=${encodeURIComponent(effectiveOrder)}`);
  }

  const fullUrl = `${OBA_CATALOG_SEARCH_BASE_URL}?${queryParts.join('&')}`;
  return assertAllowedObaEndpointUrl(fullUrl);
}

/**
 * Classifica o EAN retornado pelo Oba Hortifruti separando GTIN comercial válido
 * de códigos internos de balança/pesáveis (ex.: 7 dígitos `2005597`, `2552850` ou prefixo `2` pesável).
 */
export function classifyObaEan(params: {
  rawEan: string | null | undefined;
  measurementUnit?: string | null;
  unitMultiplier?: number | null;
}): ObaEanClassification {
  const digits = typeof params.rawEan === 'string' ? params.rawEan.replace(/\D/g, '').trim() : '';
  if (!digits) {
    return {
      rawEan: null,
      commercialGtin: null,
      isInternalWeighableEan: false,
    };
  }

  const unitNorm = (params.measurementUnit ?? '').trim().toLowerCase();
  const isWeighableProfile =
    unitNorm === 'kg' ||
    unitNorm === 'g' ||
    (typeof params.unitMultiplier === 'number' &&
      Number.isFinite(params.unitMultiplier) &&
      params.unitMultiplier > 0 &&
      params.unitMultiplier < 1);

  const industrialized = extractValidIndustrializedGtin(digits);
  const strictGs1 = validateGs1Gtin(digits).gtin_valido;
  const commercialGtin = industrialized && strictGs1 ? strictGs1 : null;

  // No varejo brasileiro e no Oba, pesáveis usam códigos internos (4–7 dígitos ou prefixo 2 de balança)
  const startsWithInStoreScalePrefix = digits.startsWith('2');
  const isInternalWeighableEan =
    !commercialGtin || (isWeighableProfile && startsWithInStoreScalePrefix);

  return {
    rawEan: digits,
    commercialGtin: isInternalWeighableEan ? null : commercialGtin,
    isInternalWeighableEan,
  };
}

/**
 * Converte a quantidade desejada em cliques inteiros do carrinho VTEX do Oba:
 * - Para pesáveis (ex.: `desiredKg: 0.7`, `unitMultiplier: 0.1`), retorna `7` cliques.
 * - Para unitários ou quando `qty` inteiro já é informado, retorna `Math.max(1, Math.round(qty))`.
 */
export function computeObaCartClickQuantity(params: {
  qty?: number;
  desiredKg?: number;
  unitMultiplier?: number | null;
}): number {
  if (
    typeof params.desiredKg === 'number' &&
    Number.isFinite(params.desiredKg) &&
    params.desiredKg > 0 &&
    typeof params.unitMultiplier === 'number' &&
    Number.isFinite(params.unitMultiplier) &&
    params.unitMultiplier > 0
  ) {
    return Math.max(1, Math.min(999, Math.round(params.desiredKg / params.unitMultiplier)));
  }

  if (typeof params.qty === 'number' && Number.isFinite(params.qty) && params.qty > 0) {
    return Math.max(1, Math.min(999, Math.round(params.qty)));
  }

  return 1;
}

function assertAllowedVtexNetworkCartUrl(
  rawUrl: string,
  network: RetailNetworkMetadata,
): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Protocolo bloqueado para carrinho 1 clique (${network.name}): ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  const allowedHosts = new Set(network.allowedHosts.map((h) => h.toLowerCase()));
  if (!allowedHosts.has(host)) {
    throw new Error(`Host fora da allowlist do carrinho 1 clique (${network.name}): ${host}`);
  }
  return parsed.toString();
}

/**
 * Monta URL de carrinho 1 clique multi-item para qualquer rede VTEX com `checkoutMode: 'one_click'`
 * registrada em `RETAIL_NETWORK_REGISTRY` (ex.: Mambo, Natural da Terra, Oba Hortifruti e futuras redes VTEX),
 * aplicando `withRecompraUtm(url, 'checkout')` antes do `#/cart`.
 */
export function buildVtexOneClickCartUrl(
  network: RetailNetworkMetadata,
  options: ObaOneClickCartUrlOptions,
): string {
  if (network.platform !== 'vtex' || network.checkoutMode !== 'one_click' || !network.checkoutCartBaseUrl) {
    throw new Error(
      `Rede "${network.slug}" não suporta carrinho 1 clique VTEX (platform=${network.platform}, checkoutMode=${network.checkoutMode}).`,
    );
  }

  if (!Array.isArray(options.items) || options.items.length === 0) {
    throw new Error(`Informe ao menos 1 item para montar o carrinho 1 clique (${network.name}).`);
  }

  const sc = (options.salesChannel ?? network.spRegion.salesChannel ?? OBA_DEFAULT_SALES_CHANNEL).trim();
  if (!SAFE_SALES_CHANNEL_REGEX.test(sc)) {
    throw new Error(`Sales channel (sc) inválido para carrinho ${network.name}: "${sc}".`);
  }

  const defaultSeller = (
    options.defaultSellerId ??
    network.spRegion.defaultSellerId ??
    OBA_DEFAULT_SELLER_ID
  ).trim();
  if (!SAFE_SKU_OR_SELLER_REGEX.test(defaultSeller)) {
    throw new Error(`Seller inválido para carrinho ${network.name}: "${defaultSeller}".`);
  }

  const params = new URLSearchParams();
  let addedCount = 0;

  for (const item of options.items) {
    const sku = String(item.itemId ?? '').trim();
    if (!SAFE_SKU_OR_SELLER_REGEX.test(sku)) {
      throw new Error(`itemId/SKU inválido para carrinho ${network.name}: "${sku}".`);
    }
    const seller = (item.sellerId ?? defaultSeller).trim();
    if (!SAFE_SKU_OR_SELLER_REGEX.test(seller)) {
      throw new Error(`sellerId inválido para carrinho ${network.name}: "${seller}".`);
    }
    const clickQty = computeObaCartClickQuantity({
      qty: item.qty,
      desiredKg: item.desiredKg,
      unitMultiplier: item.unitMultiplier,
    });

    params.append('sku', sku);
    params.append('qty', String(clickQty));
    params.append('seller', seller);
    params.append('sc', sc);
    addedCount += 1;
  }

  if (addedCount === 0) {
    throw new Error(`Nenhum item válido encontrado para o carrinho 1 clique (${network.name}).`);
  }

  const includeCartHash = options.includeCartHash ?? true;
  const baseCartUrl = `${network.checkoutCartBaseUrl}?${params.toString()}${includeCartHash ? '#/cart' : ''}`;
  const safeBaseCartUrl = assertAllowedVtexNetworkCartUrl(baseCartUrl, network);

  return withRecompraUtm(
    safeBaseCartUrl,
    options.utmContext ?? 'checkout',
    options.utmOptions,
  );
}

/**
 * Monta URL de carrinho 1 clique multi-item para o Oba Hortifruti no formato:
 * `https://www.obahortifruti.com.br/checkout/cart/add?sku=<itemId>&qty=<qty>&seller=1&sc=1&...`
 * e aplica `withRecompraUtm(url, 'checkout')` garantindo que as 3 UTMs sobrevivam antes do `#/cart`.
 */
export function buildObaOneClickCartUrl(options: ObaOneClickCartUrlOptions): string {
  return buildVtexOneClickCartUrl(OBA_HORTIFRUTI_NETWORK_METADATA, options);
}

/**
 * Mapeia uma página de resposta da API pública VTEX do Oba Hortifruti (`products/search`),
 * preservando `unitMultiplier` (ex.: `0.1`, `0.13`) e vinculando `mapped_product_type_key`
 * sem depender de EAN comercial (essencial para itens pesáveis de hortifrúti/açougue).
 */
export function parseObaVtexProductsPage(params: {
  payload: unknown;
  nowIso: string;
  salesChannel?: string;
  preferredSellerId?: string;
  fallbackCategoryLabel?: string;
  resolveTaxonomyKey?: ObaTaxonomyKeyResolver;
  rankOffset?: number;
}): {
  productsScanned: number;
  items: ObaCatalogSkuItem[];
  skuRecords: ObaStoreSkuIndexRecord[];
  weighableInternalEanCount: number;
} {
  if (!Array.isArray(params.payload)) {
    return { productsScanned: 0, items: [], skuRecords: [], weighableInternalEanCount: 0 };
  }

  const salesChannel = (params.salesChannel ?? OBA_DEFAULT_SALES_CHANNEL).trim();
  const baseRankOffset =
    typeof params.rankOffset === 'number' && Number.isFinite(params.rankOffset) && params.rankOffset >= 0
      ? Math.floor(params.rankOffset)
      : 0;
  const items: ObaCatalogSkuItem[] = [];
  const skuRecordsByDocId = new Map<string, ObaStoreSkuIndexRecord>();
  let productsScanned = 0;
  let weighableInternalEanCount = 0;

  for (let rawIdx = 0; rawIdx < params.payload.length; rawIdx += 1) {
    const rawProd = params.payload[rawIdx];
    if (!rawProd || typeof rawProd !== 'object') continue;
    const prod = rawProd as Record<string, unknown>;
    const productName = readStr(prod, ['productName', 'productTitle', 'name']);
    const productId =
      readStr(prod, ['productId']) ||
      (typeof prod.productId === 'number' ? String(prod.productId) : '');
    if (!productName || !productId) continue;
    productsScanned += 1;
    const categoryRank = baseRankOffset + rawIdx + 1;

    const brand = readStr(prod, ['brand']) || null;
    const categoryPath =
      Array.isArray(prod.categories) && typeof prod.categories[0] === 'string'
        ? prod.categories[0].replace(/^\/+|\/+$/g, '').replace(/\//g, ' > ')
        : (params.fallbackCategoryLabel ?? null);
    const link =
      sanitizeHttpsUrl(prod.link, OBA_BASE_URL) ??
      (readStr(prod, ['linkText'])
        ? sanitizeHttpsUrl(`${OBA_BASE_URL}/${readStr(prod, ['linkText'])}/p`, OBA_BASE_URL)
        : null);

    const rawSkus = Array.isArray(prod.items)
      ? prod.items.filter(
          (it): it is Record<string, unknown> => Boolean(it) && typeof it === 'object',
        )
      : [];

    for (const sku of rawSkus) {
      const itemId =
        readStr(sku, ['itemId']) ||
        (typeof sku.itemId === 'number' ? String(sku.itemId) : '') ||
        productId;
      const storeProductName = readStr(sku, ['nameComplete', 'name']) || productName;
      const measurementUnit = readStr(sku, ['measurementUnit']) || null;
      const unitMultiplier = readPositiveNumber(sku.unitMultiplier);

      let rawEanCandidate = readStr(sku, ['ean']);
      if (!rawEanCandidate && Array.isArray(sku.referenceId)) {
        for (const ref of sku.referenceId) {
          if (ref && typeof ref === 'object') {
            const val = readStr(ref as Record<string, unknown>, ['Value']);
            if (val) {
              rawEanCandidate = val;
              break;
            }
          }
        }
      }

      const eanInfo = classifyObaEan({
        rawEan: rawEanCandidate,
        measurementUnit,
        unitMultiplier,
      });
      if (eanInfo.isInternalWeighableEan) {
        weighableInternalEanCount += 1;
      }

      const sellers = Array.isArray(sku.sellers)
        ? sku.sellers.filter(
            (s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object',
          )
        : [];
      const preferredSeller = params.preferredSellerId
        ? sellers.find(
            (s) => readStr(s, ['sellerId']).toLowerCase() === params.preferredSellerId!.toLowerCase(),
          ) ?? null
        : null;
      const selectedSeller =
        preferredSeller ?? sellers.find((s) => s.sellerDefault === true) ?? sellers[0] ?? null;

      const sellerId = readStr(selectedSeller, ['sellerId']) || OBA_DEFAULT_SELLER_ID;
      const addToCartLink = sanitizeHttpsUrl(selectedSeller?.addToCartLink, OBA_BASE_URL);
      const commOffer =
        selectedSeller &&
        selectedSeller.commertialOffer &&
        typeof selectedSeller.commertialOffer === 'object'
          ? (selectedSeller.commertialOffer as Record<string, unknown>)
          : null;

      const price = readRoundedPrice(commOffer?.Price);
      const listPriceRaw = readRoundedPrice(commOffer?.ListPrice);
      const listPrice =
        listPriceRaw !== null && price !== null
          ? Math.max(listPriceRaw, price)
          : (listPriceRaw ?? price);
      const promoPrice =
        price !== null && listPrice !== null && price < listPrice ? price : null;
      const availableQuantity = readNonNegativeInt(commOffer?.AvailableQuantity);
      const isAvailable =
        typeof commOffer?.IsAvailable === 'boolean'
          ? commOffer.IsAvailable
          : availableQuantity !== null
            ? availableQuantity > 0
            : price !== null;

      const imageUrl =
        Array.isArray(sku.images) && sku.images[0] && typeof sku.images[0] === 'object'
          ? sanitizeHttpsUrl((sku.images[0] as Record<string, unknown>).imageUrl, OBA_BASE_URL)
          : null;

      // Vínculo taxonômico sempre independente de EAN (funciona integralmente para pesáveis sem GTIN)
      const mappedProductTypeKey = params.resolveTaxonomyKey
        ? params.resolveTaxonomyKey({
            productName: storeProductName,
            brand,
            categoryPath,
            measurementUnit,
            unitMultiplier,
            commercialGtin: eanInfo.commercialGtin,
          })
        : null;

      const mappedItem: ObaCatalogSkuItem = {
        network: OBA_HORTIFRUTI_SLUG,
        productId,
        itemId,
        productName: storeProductName,
        brand,
        measurementUnit,
        unitMultiplier,
        price,
        listPrice,
        availableQuantity,
        isAvailable,
        link,
        addToCartLink,
        rawEan: eanInfo.rawEan,
        commercialGtin: eanInfo.commercialGtin,
        isInternalWeighableEan: eanInfo.isInternalWeighableEan,
        sellerId,
        salesChannel,
        categoryPath,
        imageUrl,
        mapped_product_type_key: mappedProductTypeKey,
      };
      items.push(mappedItem);

      const docId = sanitizeFirestoreDocId(`${OBA_HORTIFRUTI_SLUG}__${itemId}`);
      const existingRec = skuRecordsByDocId.get(docId);
      if (!existingRec) {
        skuRecordsByDocId.set(docId, {
          docId,
          network: OBA_HORTIFRUTI_SLUG,
          store_sku_id: itemId,
          product_id: productId,
          brand,
          gtin: eanInfo.commercialGtin,
          raw_ean: eanInfo.rawEan,
          is_internal_weighable_ean: eanInfo.isInternalWeighableEan,
          store_product_name: storeProductName.slice(0, 260),
          store_category_path: categoryPath,
          measurement_unit: measurementUnit,
          unit_multiplier: unitMultiplier,
          price,
          regular_price: listPrice,
          promo_price: promoPrice,
          available_quantity: availableQuantity,
          in_stock: isAvailable && price !== null && price > 0,
          image_url: imageUrl,
          product_url: link,
          add_to_cart_link: addToCartLink,
          seller_id: sellerId,
          sales_channel: salesChannel,
          mapped_product_type_key: mappedProductTypeKey,
          mapping_source: mappedProductTypeKey ? 'taxonomy_resolver' : null,
          category_rank: categoryRank,
          updated_at: params.nowIso,
          last_seen_at: params.nowIso,
          stale_marked_at: null,
        });
      } else if (
        typeof existingRec.category_rank !== 'number' ||
        categoryRank < existingRec.category_rank
      ) {
        skuRecordsByDocId.set(docId, {
          ...existingRec,
          category_rank: categoryRank,
        });
      }
    }
  }

  return {
    productsScanned,
    items,
    skuRecords: Array.from(skuRecordsByDocId.values()),
    weighableInternalEanCount,
  };
}

async function fetchJsonWithTimeout(
  url: string,
  options: {
    fetchFn: ObaFetchLike;
    timeoutMs: number;
    extraHeaders?: Record<string, string>;
  },
): Promise<{ ok: boolean; status: number; rawText: string; parsed: unknown }> {
  const safeUrl = assertAllowedObaEndpointUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  timer.unref?.();

  try {
    const response = await options.fetchFn(safeUrl, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        ...buildCleanBrowserHeaders({
          acceptKind: 'json',
          referer: `${OBA_BASE_URL}/`,
          origin: OBA_BASE_URL,
        }),
        ...(options.extraHeaders ?? {}),
      },
    });
    const rawText = await response.text();
    let parsed: unknown = null;
    try {
      parsed = rawText.trim() ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    return {
      ok: response.ok || response.status === 206,
      status: response.status,
      rawText,
      parsed,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Valida o `sc` (sales channel) e a cobertura regional de São Paulo do Oba Hortifruti
 * antes de consolidar qualquer preço no índice `store_sku_index`.
 */
export async function validateObaSpSalesChannelAndRegion(params?: {
  cep?: string;
  salesChannel?: string;
  fetchFn?: ObaFetchLike;
  timeoutMs?: number;
}): Promise<ObaSpRegionValidationResult> {
  const cepDigits = normalizeCepDigits(params?.cep ?? OBA_DEFAULT_SP_CEP);
  const salesChannel = (params?.salesChannel ?? OBA_DEFAULT_SALES_CHANNEL).trim();
  if (!SAFE_SALES_CHANNEL_REGEX.test(salesChannel)) {
    return {
      ok: false,
      cep: cepDigits,
      salesChannel,
      regionId: null,
      spBranchSellerId: null,
      spBranchSellerName: null,
      catalogSellerId: null,
      sampleItemId: null,
      samplePrice: null,
      vtexSegmentCookie: null,
      reason: `Sales channel (sc) inválido: "${salesChannel}".`,
    };
  }

  const fetchFn: ObaFetchLike = params?.fetchFn ?? fetch;
  const timeoutMs = params?.timeoutMs ?? 10_000;

  // 1) Valida cobertura regional de São Paulo via VTEX Checkout Regions API
  const regionsUrl = assertAllowedObaEndpointUrl(
    `${OBA_BASE_URL}/api/checkout/pub/regions?country=BRA&postalCode=${encodeURIComponent(cepDigits)}`,
  );
  const regionRes = await fetchJsonWithTimeout(regionsUrl, { fetchFn, timeoutMs });
  if (!regionRes.ok || !Array.isArray(regionRes.parsed) || regionRes.parsed.length === 0) {
    return {
      ok: false,
      cep: cepDigits,
      salesChannel,
      regionId: null,
      spBranchSellerId: null,
      spBranchSellerName: null,
      catalogSellerId: null,
      sampleItemId: null,
      samplePrice: null,
      vtexSegmentCookie: null,
      reason: `Região SP indisponível para o CEP ${cepDigits} (HTTP ${regionRes.status}).`,
    };
  }

  const firstRegion = regionRes.parsed[0] as Record<string, unknown>;
  const regionId = readStr(firstRegion, ['id']) || null;
  const regionSellers = Array.isArray(firstRegion.sellers)
    ? firstRegion.sellers.filter(
        (s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object',
      )
    : [];
  const firstBranch = regionSellers[0] ?? null;
  const spBranchSellerId = readStr(firstBranch, ['id']) || null;
  const spBranchSellerName = readStr(firstBranch, ['name']) || null;

  if (!regionId || !spBranchSellerId) {
    return {
      ok: false,
      cep: cepDigits,
      salesChannel,
      regionId,
      spBranchSellerId,
      spBranchSellerName,
      catalogSellerId: null,
      sampleItemId: null,
      samplePrice: null,
      vtexSegmentCookie: null,
      reason: `Nenhum seller regional de São Paulo retornado para o CEP ${cepDigits}.`,
    };
  }

  // 2) Valida o `sc` na busca pública VTEX com o cookie `vtex_segment` da região SP
  const vtexSegmentCookie = buildObaVtexSegmentCookie({ salesChannel, regionId });
  const probeUrl = buildObaCatalogSearchUrl({
    departmentId: '2',
    salesChannel,
    from: 0,
    to: 0,
  });
  const probeRes = await fetchJsonWithTimeout(probeUrl, {
    fetchFn,
    timeoutMs,
    extraHeaders: {
      Cookie: `vtex_segment=${vtexSegmentCookie}`,
    },
  });

  if (!probeRes.ok || !Array.isArray(probeRes.parsed) || probeRes.parsed.length === 0) {
    return {
      ok: false,
      cep: cepDigits,
      salesChannel,
      regionId,
      spBranchSellerId,
      spBranchSellerName,
      catalogSellerId: null,
      sampleItemId: null,
      samplePrice: null,
      vtexSegmentCookie,
      reason: `Sales channel sc=${salesChannel} rejeitado ou vazio na API VTEX (HTTP ${probeRes.status}: ${probeRes.rawText.slice(0, 120)}).`,
    };
  }

  const parsedProbe = parseObaVtexProductsPage({
    payload: probeRes.parsed,
    nowIso: new Date().toISOString(),
    salesChannel,
  });
  const firstSku = parsedProbe.items[0] ?? null;
  if (!firstSku || firstSku.price === null || firstSku.price <= 0) {
    return {
      ok: false,
      cep: cepDigits,
      salesChannel,
      regionId,
      spBranchSellerId,
      spBranchSellerName,
      catalogSellerId: firstSku?.sellerId ?? null,
      sampleItemId: firstSku?.itemId ?? null,
      samplePrice: firstSku?.price ?? null,
      vtexSegmentCookie,
      reason: `Probe de catálogo SP em sc=${salesChannel} retornou sem preço válido.`,
    };
  }

  return {
    ok: true,
    cep: cepDigits,
    salesChannel,
    regionId,
    spBranchSellerId,
    spBranchSellerName,
    catalogSellerId: firstSku.sellerId,
    sampleItemId: firstSku.itemId,
    samplePrice: firstSku.price,
    vtexSegmentCookie,
    reason: null,
  };
}

export class FirestoreObaSkuIndexWriter implements ObaSkuIndexWriter {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async upsertBatch(records: ReadonlyArray<ObaStoreSkuIndexRecord>): Promise<number> {
    if (records.length === 0) return 0;
    const { shouldSkipRedundantStoreSkuWrite } = await import('./storeEanIndexService.ts');
    const nowMs = Date.now();
    let written = 0;
    for (let i = 0; i < records.length; i += FIRESTORE_WRITE_BATCH_CHUNK) {
      const chunk = records.slice(i, i + FIRESTORE_WRITE_BATCH_CHUNK);
      const refs = chunk.map((rec) =>
        this.db.collection(STORE_SKU_INDEX_COLLECTION).doc(rec.docId),
      );
      const existingSnaps = await this.db.getAll(...refs).catch(() => null);
      const batch = this.db.batch();
      let batchOps = 0;
      for (let idx = 0; idx < chunk.length; idx += 1) {
        const rec = chunk[idx]!;
        const ref = refs[idx]!;
        const { docId: _ignoredDocId, ...payload } = rec;
        const snapExists = existingSnaps?.[idx]?.exists === true;
        const existingData = snapExists
          ? ((existingSnaps![idx]!.data() as Record<string, unknown> | undefined) ?? null)
          : null;
        if (
          snapExists &&
          shouldSkipRedundantStoreSkuWrite({
            existingData,
            incomingRecord: payload as unknown as Record<string, unknown>,
            nowMs,
          })
        ) {
          continue;
        }
        batch.set(ref, payload, { merge: true });
        batchOps += 1;
      }
      if (batchOps > 0) {
        await batch.commit();
        written += batchOps;
      }
    }
    return written;
  }
}

/**
 * Consolida catálogo do Oba Hortifruti no `store_sku_index` somente quando habilitado
 * via feature flag (`ENABLE_OBA_HORTIFRUTI=true`) ou seleção explícita (`selectedNetworks: ['oba']`),
 * validando obrigatoriamente o `sc` e a região de São Paulo antes de qualquer gravação.
 */
export async function consolidateObaCatalogToStoreSkuIndex(
  options: ObaCatalogConsolidationOptions = {},
): Promise<ObaCatalogConsolidationResult> {
  const dryRun = options.dryRun ?? true;
  const enabled = isObaHortifrutiEnabled({
    envSource: options.envSource,
    selectedNetworks: options.selectedNetworks,
    forceEnable: options.forceEnable,
  });

  if (!enabled) {
    return {
      ok: false,
      network: OBA_HORTIFRUTI_SLUG,
      dry_run: dryRun,
      blocked_reason:
        'Oba Hortifruti desativado por padrão (ENABLE_OBA_HORTIFRUTI=false e fora da seleção explícita).',
      sp_validation: null,
      pages_fetched: 0,
      products_scanned: 0,
      skus_mapped: 0,
      weighable_internal_ean_skus: 0,
      taxonomy_anchored_skus: 0,
      written_docs: 0,
      records: [],
    };
  }

  const fetchFn: ObaFetchLike = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const salesChannel = (options.salesChannel ?? OBA_DEFAULT_SALES_CHANNEL).trim();
  const nowIso = options.nowIso ?? new Date().toISOString();

  // Gate obrigatório pré-consolidação: valida região SP + sales channel (`sc`)
  const spValidation = await validateObaSpSalesChannelAndRegion({
    cep: options.cep,
    salesChannel,
    fetchFn,
    timeoutMs,
  });

  if (!spValidation.ok) {
    return {
      ok: false,
      network: OBA_HORTIFRUTI_SLUG,
      dry_run: dryRun,
      blocked_reason: spValidation.reason ?? 'Validação de região SP / sales channel falhou.',
      sp_validation: spValidation,
      pages_fetched: 0,
      products_scanned: 0,
      skus_mapped: 0,
      weighable_internal_ean_skus: 0,
      taxonomy_anchored_skus: 0,
      written_docs: 0,
      records: [],
    };
  }

  const pageSize = Math.max(1, Math.min(VTEX_DEFAULT_PAGE_SIZE, Math.floor(options.pageSize ?? 50)));
  const maxPagesPerQuery = Math.max(1, Math.min(50, Math.floor(options.maxPagesPerQuery ?? 5)));
  const departmentIds =
    options.departmentIds && options.departmentIds.length > 0
      ? options.departmentIds
      : options.query
        ? [undefined]
        : ['2'];

  const recordsByDocId = new Map<string, ObaStoreSkuIndexRecord>();
  let pagesFetched = 0;
  let productsScanned = 0;
  let weighableInternalEanSkus = 0;

  const extraHeaders: Record<string, string> = spValidation.vtexSegmentCookie
    ? { Cookie: `vtex_segment=${spValidation.vtexSegmentCookie}` }
    : {};

  for (const deptId of departmentIds) {
    for (let page = 0; page < maxPagesPerQuery; page += 1) {
      const from = page * pageSize;
      if (from >= VTEX_MAX_SEARCH_WINDOW_ITEMS) break;
      const to = Math.min(from + pageSize - 1, VTEX_MAX_SEARCH_WINDOW_ITEMS - 1);

      const url = buildObaCatalogSearchUrl({
        departmentId: deptId,
        query: options.query,
        salesChannel: spValidation.salesChannel,
        from,
        to,
      });

      const res = await fetchJsonWithTimeout(url, {
        fetchFn,
        timeoutMs,
        extraHeaders,
      });
      if (!res.ok || !Array.isArray(res.parsed) || res.parsed.length === 0) {
        break;
      }

      pagesFetched += 1;
      const parsedPage = parseObaVtexProductsPage({
        payload: res.parsed,
        nowIso,
        salesChannel: spValidation.salesChannel,
        resolveTaxonomyKey: options.resolveTaxonomyKey,
        rankOffset: from,
      });
      productsScanned += parsedPage.productsScanned;
      weighableInternalEanSkus += parsedPage.weighableInternalEanCount;

      for (const rec of parsedPage.skuRecords) {
        const prev = recordsByDocId.get(rec.docId);
        if (!prev) {
          recordsByDocId.set(rec.docId, rec);
        } else if (
          typeof rec.category_rank === 'number' &&
          (typeof prev.category_rank !== 'number' || rec.category_rank < prev.category_rank)
        ) {
          recordsByDocId.set(rec.docId, { ...prev, category_rank: rec.category_rank });
        }
      }

      if (res.parsed.length < pageSize) {
        break;
      }
    }
  }

  const records = Array.from(recordsByDocId.values());
  const taxonomyAnchoredSkus = records.filter((r) => Boolean(r.mapped_product_type_key)).length;

  let writtenDocs = 0;
  if (!dryRun && records.length > 0) {
    const writer = options.writer ?? new FirestoreObaSkuIndexWriter();
    writtenDocs = await writer.upsertBatch(records);
  }

  return {
    ok: true,
    network: OBA_HORTIFRUTI_SLUG,
    dry_run: dryRun,
    blocked_reason: null,
    sp_validation: spValidation,
    pages_fetched: pagesFetched,
    products_scanned: productsScanned,
    skus_mapped: records.length,
    weighable_internal_ean_skus: weighableInternalEanSkus,
    taxonomy_anchored_skus: taxonomyAnchoredSkus,
    written_docs: writtenDocs,
    records,
  };
}
