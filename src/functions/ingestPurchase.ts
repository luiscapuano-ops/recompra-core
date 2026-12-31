import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { resolveAllowedCorsOrigins } from '../config/env.ts';
import { getDb } from '../config/firebase.ts';
import type {
  CategoriaMacro,
  CategoriaMacroOrPending,
  OndeGuardamosEfetivo,
  OndeGuardamosOrPending,
  ReceiptItemInput,
} from '../types/index.ts';
import {
  buildAlphanumericCompactSignature,
  buildCanonicalIdentitySignature,
  buildDeterministicSkuDocId,
  buildStoreAlias,
  buildSupermarketDeparaDocId,
  buildWeighableCompactSignature,
  ingestReceiptItem,
  isDiscardableCheckoutBagItem,
  isGenericStorePlaceholder,
  isNumericOnlyOrGtinText,
  matchesDeparaBrandAndMeasure,
  normalizarSupermercado,
  normalizeCleanCnpj,
  resolveConceptualPriceBasis,
  resolveFriendlyEmitterName,
  resolvePhysicalUnitLock,
  resolveReadableCatalogDescription,
  resolveSafePurchaseValorTotal,
  slugifySupermercadoRede,
  validateGs1Gtin,
} from '../engines/ingestion.ts';
import {
  FirestoreZeroTouchQueueStore,
  type ZeroTouchQueueStore,
} from '../services/zeroTouchQueueService.ts';
import {
  detectBlockedCrossLinks,
  isContaminatedCatalogTaxonomy,
  isLegacyTaxonomyValue,
  isValidCanonicalProductTypeKey,
  normalizeCategoriaMacro,
  sanitizeCanonicalGenericName,
  stripRetailerBreadcrumbForSignal,
} from '../engines/taxonomy.ts';
import {
  readCanonicalGlobalCatalogDoc,
  serializeCanonicalGlobalCatalogWrite,
} from '../engines/globalCatalogSchema.ts';
import {
  buildActiveTaxonomyLookupMap,
  CURATION_GEMINI_DEFAULT_CONCURRENCY,
  generateCleanDisplayNameWithGemini,
  sanitizeCleanDisplayName,
  type ActiveTaxonomyWhitelistNode,
  type CurationAiBatchSuggestFn,
  type CurationAiSuggestFn,
} from '../engines/curationAiSuggester.ts';
import {
  classifyBatchWithMotor2ACascade,
  type Motor2ACascadeItemInput,
  type Motor2AClassificationLayer,
} from '../engines/motor2aCascade.ts';
import {
  deriveDimensionalFieldsFromTaxonomy,
  extractNormalizedPackageSize,
  isGlobalCatalogEntryCoherentWithReceiptItem,
} from '../engines/skuPlausibility.ts';
import {
  BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY,
  evaluateSupermarketScopeGate,
  isDurableBazarItem,
  isLowConfidenceFallbackSource,
  isMultiProductBundle,
  validateSkuTaxonomyCoherence,
} from '../engines/catalogQualityGates.ts';
import {
  createFirestoreRecompraRepository,
  InMemoryRecompraRepository,
  sanitizeFirestoreDocId,
  type PurchaseRecord,
  type RecompraRepository,
} from '../jobs/firestoreRepo.ts';
import { runReprocessPipeline } from '../jobs/reprocessPipeline.ts';
import {
  extractStrictDeduplicationGtin,
  normalizeCompactDescription,
} from '../services/catalogDeduplicationService.ts';
import {
  propagateCatalogChangesToUsers,
  type CatalogPropagationStore,
  type CatalogPropagationSummary,
} from '../services/catalogPropagationService.ts';
import {
  triggerAsyncCanonicalNodesEnrichment,
  type AutoEnrichCanonicalNodesDeps,
  type CanonicalNodeSeed,
} from '../services/taxonomyCommercialEnricher.ts';
import {
  buildPrioritizedNetworksOrder,
  cleanConsumerBrandName,
  identifyIssuerNetworkFromReceipt,
  searchLiveRetailerApi,
  triggerAsyncReceiptCommercialEnrichment,
  type CatalogCommercialBatchSummary,
  type CatalogCommercialEnricherDeps,
  type IssuerNetworkSlug,
  type StoreCatalogCandidate,
} from '../services/catalogCommercialEnricher.ts';
import {
  buildStoreCategoryTaxonomyMatcher,
  FirestoreStoreSkuIndexStore,
  InMemoryStoreSkuIndexStore,
  isStoreSkuIndexNetwork,
  resolveMappedProductTypeKeyFromTaxonomy,
  type StoreCategoryTaxonomyMatcher,
  type StoreSkuIndexNetworkSlug,
  type StoreSkuIndexRecord,
} from '../services/storeEanIndexService.ts';
import type { FetchLike } from '../services/storeCategoryTreeService.ts';
import {
  recordRealtimeNfePipelineRun,
  type PipelineOrchestratorStore,
  type PipelineRunRecord,
} from '../services/masterPipelineOrchestrator.ts';
import {
  extractSefazSpDetailedProductsHeadless,
  mergeSefazDetailedItemsIntoPurchaseItems,
  validateSefazUrl,
  type HeadlessSefazExtractionParams,
  type HeadlessSefazExtractionResult,
  type HeadlessSefazFailureCategory,
} from '../services/sefazParser.ts';
import {
  assessPurchaseIncompletenessForInfosimples,
  fetchSefazSpNfceViaInfosimples,
  normalizeSefazSpNfceAccessKey44,
  resolveValidatedNfceEmissionDate,
  type FetchInfosimplesSefazSpOptions,
  type InfosimplesSefazSpNfceResult,
} from '../services/sefazFiscalDetailsService.ts';
import { recordExternalApiCall } from '../services/apiTelemetryService.ts';
import {
  FirestoreReceiptQuoteMatchStore,
  matchAndLinkReceiptWithQuote,
  type ReceiptQuoteMatchResult,
  type ReceiptQuoteMatchStore,
} from '../services/receiptQuoteMatchService.ts';

export const INGEST_PURCHASE_SOURCES = ['nfce', 'gmail', 'xml', 'manual', 'mobile_import'] as const;
export type IngestPurchaseSource = (typeof INGEST_PURCHASE_SOURCES)[number];

export const IngestPurchasePayloadSchema = z.object({
  uid: z
    .string()
    .trim()
    .min(1, 'uid é obrigatório.')
    .max(128)
    .regex(/^[a-zA-Z0-9._:@-]+$/, 'uid deve conter apenas caracteres seguros.'),
  compraId: z
    .string()
    .trim()
    .min(1, 'compraId é obrigatório.')
    .max(128)
    .regex(/^[a-zA-Z0-9._:-]+$/, 'compraId deve conter apenas caracteres seguros.'),
  source: z.enum(INGEST_PURCHASE_SOURCES).optional(),
  skipEnrichment: z.boolean().optional(),
  chave_acesso: z.string().trim().max(80).optional(),
  chaveAcesso: z.string().trim().max(80).optional(),
  urlNfe: z.string().trim().max(1024).optional(),
  urlNFCe: z.string().trim().max(1024).optional(),
  qr_url: z.string().trim().max(1024).optional(),
  purchase: z.record(z.string(), z.unknown()).optional(),
});

export type IngestPurchasePayload = z.infer<typeof IngestPurchasePayloadSchema>;

export interface IngestPurchaseResponse {
  ok: true;
  uid: string;
  compraId: string;
  classifiedItemsCount: number;
  pendingCurationCount: number;
  updatedPredictionsCount: number;
  idempotentReplay?: boolean;
  propagation?: CatalogPropagationSummary;
  sefazHeadless?: {
    attempted: boolean;
    succeeded: boolean;
    fallbackUsed: boolean;
    navigatedToTabs: boolean;
    itemsEnriched: number;
    itemsCreated: number;
    reason: string | null;
    failureCategory?: HeadlessSefazFailureCategory;
    httpStatus?: number | null;
    infosimplesFallback?: {
      attempted: boolean;
      succeeded: boolean;
      itemsEnriched: number;
      itemsCreated: number;
      emitterUpdated: boolean;
      code: number | null;
      reason: string | null;
    };
  };
  quoteMatch?: {
    status: ReceiptQuoteMatchResult['status'];
    linked_quote_id: string | null;
    quote_match_rate: number | null;
    matched_items_count: number;
    quoted_items_count: number;
  };
}

export interface IngestTaxonomyWhitelistNode extends ActiveTaxonomyWhitelistNode {
  mapped_store_categories?: Partial<Record<string, ReadonlyArray<string>>> | null;
}

export interface StoreFirstLookupHit {
  source: 'store_sku_index' | 'store_public_api';
  network: StoreSkuIndexNetworkSlug;
  store_sku_id: string;
  product_id: string | null;
  gtin: string | null;
  store_product_name: string;
  brand: string | null;
  store_category_path: string | null;
  measurement_unit: string | null;
  unit_multiplier: number | null;
  price: number | null;
  in_stock: boolean;
  image_url: string | null;
  product_url: string | null;
  mapped_product_type_key: string | null;
}

export interface SupermarketDeparaLookupQuery {
  assinaturaCompacta: string;
  storeAlias?: string | null;
  cnpjLimpo?: string | null;
  description: string;
  marca?: string | null;
}

export interface IngestPurchaseStore {
  getUserPurchase(uid: string, compraId: string): Promise<Record<string, unknown> | null>;
  updateUserPurchase(
    uid: string,
    compraId: string,
    patch: Record<string, unknown>,
  ): Promise<void>;
  getCatalogProduct(docId: string): Promise<Record<string, unknown> | null>;
  upsertCatalogProductPreservingOverride(
    docId: string,
    candidate: Record<string, unknown>,
  ): Promise<{ action: 'created' | 'updated' | 'preserved_override'; record: Record<string, unknown> }>;
  deleteCatalogProduct?(docId: string): Promise<void>;
  getRecompraRepository(uid: string): RecompraRepository;
  findUserPurchaseByFiscalKey?(
    uid: string,
    chaveAcesso: string,
  ): Promise<{ compraId: string; doc: Record<string, unknown> } | null>;
  findCatalogProductByAlias?(
    alias: string,
  ): Promise<{ docId: string; record: Record<string, unknown> } | null>;
  findCatalogProductByStoreAlias?(
    storeAlias: string,
  ): Promise<{ docId: string; record: Record<string, unknown> } | null>;
  findCatalogProductByCompactDescriptionKey?(
    compactDescriptionKey: string,
    rawDescription?: string,
  ): Promise<{ docId: string; record: Record<string, unknown> } | null>;
  lookupStoreSkuIndexByGtin?(gtin: string): Promise<StoreSkuIndexRecord[]>;
  getStoreSkuIndexByNetworkAndSku?(
    network: StoreSkuIndexNetworkSlug,
    storeSkuId: string,
  ): Promise<StoreSkuIndexRecord | null>;
  upsertStoreSkuIndexRecords?(records: ReadonlyArray<StoreSkuIndexRecord>): Promise<number>;
  findSupermarketDeparaCandidates?(
    query: SupermarketDeparaLookupQuery,
  ): Promise<Array<Record<string, unknown> & { id: string }>>;
  upsertSupermarketDepara?(docId: string, data: Record<string, unknown>): Promise<void>;
  listExistingProductTypeKeys?(limit?: number): Promise<string[]>;
  listActiveTaxonomyNodes?(limit?: number): Promise<IngestTaxonomyWhitelistNode[]>;
  getTaxonomyDimensionalProfile?(
    productTypeKey: string,
  ): Promise<{ price_basis?: string; unit?: string } | null>;
}

export interface IngestPurchaseHandlerDeps {
  getStore?: () => IngestPurchaseStore;
  apiToken?: string;
  allowedOrigins?: ReadonlyArray<string>;
  curationAiSuggester?: CurationAiSuggestFn;
  curationAiBatchSuggester?: CurationAiBatchSuggestFn;
  enableAiFallback?: boolean;
  publicStoreLookup?: (params: {
    gtin: string;
    preferredNetwork: IssuerNetworkSlug;
  }) => Promise<StoreFirstLookupHit | null>;
  publicStoreFetchFn?: FetchLike;
  enableLiveStoreLookup?: boolean;
  propagationStore?: CatalogPropagationStore;
  autoEnrichCanonicalNodes?: (seeds: CanonicalNodeSeed[]) => void | Promise<unknown>;
  taxonomyAutoEnrichDeps?: AutoEnrichCanonicalNodesDeps;
  enrichReceiptCatalogCommercial?: (params: {
    catalogIds: string[];
    issuerNetwork: IssuerNetworkSlug;
    cProdByCatalogId: Map<string, string>;
  }) => void | Promise<unknown>;
  catalogCommercialEnricherDeps?: CatalogCommercialEnricherDeps;
  pipelineStore?: PipelineOrchestratorStore;
  onRealtimePipelineComplete?: (run: PipelineRunRecord) => void;
  extractSefazHeadless?: (
    params: HeadlessSefazExtractionParams,
  ) => Promise<HeadlessSefazExtractionResult>;
  fetchInfosimples?: (
    accessKey44: string,
    options?: FetchInfosimplesSefazSpOptions,
  ) => Promise<InfosimplesSefazSpNfceResult>;
  envSource?: NodeJS.ProcessEnv;
  cleanDisplayNameGenerator?: (input: {
    descricao: string;
    unidade?: 'UN' | 'KG' | string | null;
    priceBasis?: string | null;
    ean?: string | null;
    marca?: string | null;
    tamanho?: string | null;
  }) => Promise<string>;
  zeroTouchQueueStore?: ZeroTouchQueueStore;
  quoteMatchStore?: ReceiptQuoteMatchStore;
}

export interface ExecuteIngestPurchaseOptions {
  curationAiSuggester?: CurationAiSuggestFn;
  curationAiBatchSuggester?: CurationAiBatchSuggestFn;
  enableAiFallback?: boolean;
  publicStoreLookup?: (params: {
    gtin: string;
    preferredNetwork: IssuerNetworkSlug;
  }) => Promise<StoreFirstLookupHit | null>;
  publicStoreFetchFn?: FetchLike;
  enableLiveStoreLookup?: boolean;
  propagationStore?: CatalogPropagationStore;
  autoEnrichCanonicalNodes?: (seeds: CanonicalNodeSeed[]) => void | Promise<unknown>;
  taxonomyAutoEnrichDeps?: AutoEnrichCanonicalNodesDeps;
  enrichReceiptCatalogCommercial?: (params: {
    catalogIds: string[];
    issuerNetwork: IssuerNetworkSlug;
    cProdByCatalogId: Map<string, string>;
  }) => void | Promise<unknown>;
  catalogCommercialEnricherDeps?: CatalogCommercialEnricherDeps;
  pipelineStore?: PipelineOrchestratorStore;
  onRealtimePipelineComplete?: (run: PipelineRunRecord) => void;
  extractSefazHeadless?: (
    params: HeadlessSefazExtractionParams,
  ) => Promise<HeadlessSefazExtractionResult>;
  fetchInfosimples?: (
    accessKey44: string,
    options?: FetchInfosimplesSefazSpOptions,
  ) => Promise<InfosimplesSefazSpNfceResult>;
  envSource?: NodeJS.ProcessEnv;
  cleanDisplayNameGenerator?: (input: {
    descricao: string;
    unidade?: 'UN' | 'KG' | string | null;
    priceBasis?: string | null;
    ean?: string | null;
    marca?: string | null;
    tamanho?: string | null;
  }) => Promise<string>;
  zeroTouchQueueStore?: ZeroTouchQueueStore;
  quoteMatchStore?: ReceiptQuoteMatchStore;
}

interface BearerCheckResult {
  ok: boolean;
  status?: 401 | 503;
  code?: string;
  message?: string;
}

/**
 * Valida `Authorization: Bearer <RECOMPRA_API_TOKEN>` em tempo constante usando
 * digests SHA-256 de tamanho fixo (sem vazamento por tamanho do segredo).
 * Falha fechado (503) quando o token de servidor não está configurado.
 */
export function verifyRequiredBearerToken(
  req: Request,
  expectedToken?: string,
): BearerCheckResult {
  const configuredToken = (expectedToken ?? process.env.RECOMPRA_API_TOKEN ?? '').trim();
  if (configuredToken.length === 0) {
    return {
      ok: false,
      status: 503,
      code: 'AUTH_NOT_CONFIGURED',
      message: 'RECOMPRA_API_TOKEN não está configurado no servidor.',
    };
  }

  const authHeader = req.header('authorization') ?? '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const supplied = match?.[1]?.trim() ?? '';
  if (supplied.length === 0) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Cabeçalho Authorization: Bearer <token> obrigatório.',
    };
  }

  const expectedDigest = crypto.createHash('sha256').update(configuredToken, 'utf8').digest();
  const suppliedDigest = crypto.createHash('sha256').update(supplied, 'utf8').digest();

  if (!crypto.timingSafeEqual(expectedDigest, suppliedDigest)) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Token Bearer inválido.',
    };
  }

  return { ok: true };
}

function parseConfiguredAllowedOrigins(explicit?: ReadonlyArray<string>): Set<string> {
  const allowed = new Set<string>();
  const sources: string[] = [];
  if (explicit) {
    sources.push(...explicit);
  }
  sources.push(...resolveAllowedCorsOrigins());
  const appUrl = process.env.APP_URL ?? '';
  if (appUrl.trim().length > 0 && appUrl !== 'MY_APP_URL') {
    sources.push(appUrl);
  }

  for (const raw of sources) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        allowed.add(parsed.origin);
      }
    } catch {
      // ignora entradas inválidas
    }
  }
  return allowed;
}

/**
 * Configura cabeçalhos CORS estritos apenas para origens explicitamente permitidas
 * (nunca wildcard `*` em rota autenticada). Chamadas server-to-server do backend
 * Express do Recompra Mobile não enviam `Origin` e passam diretamente.
 */
export function applyIngestPurchaseCorsHeaders(
  req: Request,
  res: Response,
  explicitAllowedOrigins?: ReadonlyArray<string>,
): void {
  const origin = req.header('origin')?.trim();
  if (!origin) {
    return;
  }

  const allowedOrigins = parseConfiguredAllowedOrigins(explicitAllowedOrigins);
  if (allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  }
}

function readFirstNonEmptyString(
  obj: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function readFirstRawCode(
  obj: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): unknown {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

/**
 * Extrai GTIN GS1 válido (como string preservando zeros à esquerda) e código interno de loja.
 * Códigos de balança iniciados em "2" e códigos internos curtos vão apenas para `codigo_interno_loja`.
 */
function extractItemCodes(obj: Record<string, unknown>): {
  gtin_valido: string | null;
  codigo_interno_loja: string | null;
  is_weighable_barcode: boolean;
} {
  const barcodeCandidate = readFirstRawCode(obj, [
    'gtin_valido',
    'gtin',
    'ean',
    'barcode',
    'codigoBarras',
    'codigo_barras',
    'cEAN',
    'cEANTrib',
  ]);

  const explicitInternalRaw = readFirstRawCode(obj, [
    'codigo_interno_loja',
    'codigoInternoLoja',
    'codigo_loja',
    'codigoLoja',
    'cProd',
    'sku',
    'codigo',
  ]);
  const explicitInternal =
    explicitInternalRaw !== undefined && explicitInternalRaw !== null
      ? String(explicitInternalRaw).trim()
      : '';

  const gtinCheck = validateGs1Gtin(barcodeCandidate);
  const codigoInternoLoja =
    explicitInternal || gtinCheck.codigo_interno_loja || null;

  return {
    gtin_valido: gtinCheck.gtin_valido,
    codigo_interno_loja: codigoInternoLoja,
    is_weighable_barcode: gtinCheck.is_weighable_barcode,
  };
}

function extractMappedStoreCategories(
  raw: unknown,
): Partial<Record<string, string[]>> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Partial<Record<string, string[]>> = {};
  let hasAny = false;
  for (const [net, paths] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(paths)) continue;
    const cleanPaths = paths
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim());
    if (cleanPaths.length > 0) {
      out[net] = cleanPaths;
      hasAny = true;
    }
  }
  return hasAny ? out : null;
}

function normalizeFiscalAccessKey(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const digits = raw.replace(/\D+/g, '');
  if (digits.length === 44) {
    return digits;
  }
  const trimmed = raw.trim();
  return trimmed.length >= 16 ? trimmed : null;
}

function readFiscalAccessKey(
  purchaseDoc: Record<string, unknown>,
  payload?: IngestPurchasePayload,
): string | null {
  const candidate =
    payload?.chave_acesso ||
    payload?.chaveAcesso ||
    readFirstNonEmptyString(purchaseDoc, [
      'chave_acesso',
      'chaveAcesso',
      'chave_fiscal',
      'chaveFiscal',
      'accessKey',
      'nfce_key',
    ]);
  return normalizeFiscalAccessKey(candidate);
}

function readStringArrayField(obj: Record<string, unknown> | null | undefined, key: string): string[] {
  if (!obj) return [];
  const val = obj[key];
  if (!Array.isArray(val)) return [];
  return val
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function mergeUniqueStrings(
  existing: ReadonlyArray<string>,
  incoming: ReadonlyArray<string>,
): string[] {
  const set = new Set<string>();
  for (const v of existing) {
    const trimmed = v.trim();
    if (trimmed.length > 0) set.add(trimmed);
  }
  for (const v of incoming) {
    const trimmed = v.trim();
    if (trimmed.length > 0) set.add(trimmed);
  }
  return Array.from(set);
}

function coerceNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value.replace(',', '.'));
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function computePurchaseIngestionSignature(
  uid: string,
  compraId: string,
  source: string | undefined,
  rawItems: ReadonlyArray<Record<string, unknown>>,
): string {
  const fingerprintItems = rawItems.map((item) => {
    const codes = extractItemCodes(item);
    return {
      desc: readFirstNonEmptyString(item, [
        'descricaoOriginal',
        'descricao_original',
        'descricao_raw',
        'descricao',
        'description',
        'nome',
        'name',
      ]),
      ean: codes.gtin_valido ?? '',
      internalCode: codes.codigo_interno_loja ?? '',
      qty: coerceNumber(item.quantidade ?? item.qty ?? item.quantity) ?? 1,
      unit: readFirstNonEmptyString(item, ['unidade_raw', 'unidade', 'unit']),
      price:
        coerceNumber(item.valorUnitario ?? item.valor_unitario ?? item.unitPrice ?? item.unit_price) ??
        0,
      manualOverride: item.manual_override === true,
      curatedKey: item.manual_override === true ? readFirstNonEmptyString(item, ['product_type_key']) : '',
    };
  });

  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        uid,
        compraId,
        source: source ?? 'auto',
        items: fingerprintItems,
      }),
      'utf8',
    )
    .digest('hex')
    .slice(0, 24);
}

/**
 * Mescla um documento do `global_products_catalog` aplicando a Regra Rígida de SKU Único:
 * - Preserva estritamente `manual_override === true` (curadoria soberana nunca é sobrescrita).
 * - Faz união deduplicada dos arrays `aliases` e `store_aliases` sem jamais perder aliases aprendidos.
 * - Bloqueia estritamente qualquer tentativa de gravar GTIN ou texto puramente numérico em `descricao`.
 * - Garante que `gtin` / `ean` permaneçam sempre `string` validada (preservando zeros à esquerda) ou `null`.
 */
export function mergeCatalogProductPreservingOverride(
  existing: Record<string, unknown> | null,
  candidate: Record<string, unknown>,
): { action: 'created' | 'updated' | 'preserved_override'; record: Record<string, unknown> } {
  const existingRead = existing ? readCanonicalGlobalCatalogDoc(existing) : null;

  // Bloqueio rígido contra GTIN ou número puro em `clean_display_name` / `descricao` / `nome`
  const sanitizedCandidate: Record<string, unknown> = { ...candidate };
  for (const field of ['clean_display_name', 'descricao', 'nome'] as const) {
    if (
      field in sanitizedCandidate &&
      isNumericOnlyOrGtinText(
        typeof sanitizedCandidate[field] === 'string'
          ? (sanitizedCandidate[field] as string)
          : String(sanitizedCandidate[field] ?? ''),
      )
    ) {
      const fallbackReadable = resolveReadableCatalogDescription([
        existingRead?.clean_display_name ?? null,
        typeof sanitizedCandidate.clean_display_name === 'string'
          ? sanitizedCandidate.clean_display_name
          : null,
        typeof sanitizedCandidate.nome === 'string' ? sanitizedCandidate.nome : null,
        typeof sanitizedCandidate.descricao === 'string' ? sanitizedCandidate.descricao : null,
        typeof sanitizedCandidate.descricao_normalizada === 'string'
          ? sanitizedCandidate.descricao_normalizada
          : null,
        typeof sanitizedCandidate.descricao_original === 'string'
          ? sanitizedCandidate.descricao_original
          : null,
        typeof sanitizedCandidate.produto_generico === 'string'
          ? sanitizedCandidate.produto_generico
          : null,
      ]);
      if (fallbackReadable) {
        sanitizedCandidate[field] = fallbackReadable;
      } else {
        delete sanitizedCandidate[field];
      }
    }
  }

  const docIdHint =
    typeof sanitizedCandidate.id === 'string' && sanitizedCandidate.id.trim().length > 0
      ? sanitizedCandidate.id.trim()
      : undefined;
  const nowIso =
    typeof sanitizedCandidate.updated_at === 'string' && sanitizedCandidate.updated_at.trim().length > 0
      ? sanitizedCandidate.updated_at.trim()
      : new Date().toISOString();

  const canonicalRecord = serializeCanonicalGlobalCatalogWrite(sanitizedCandidate, {
    existing,
    docId: docIdHint,
    nowIso,
  });

  if (!existing) {
    return {
      action: 'created',
      record: canonicalRecord as unknown as Record<string, unknown>,
    };
  }

  if (existing.manual_override === true) {
    return {
      action: 'preserved_override',
      record: canonicalRecord as unknown as Record<string, unknown>,
    };
  }

  return {
    action: 'updated',
    record: canonicalRecord as unknown as Record<string, unknown>,
  };
}

/**
 * Implementação concreta usando Firebase Admin SDK (`zinc-shard-226315` /
 * `ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318`).
 */
export class FirestoreIngestPurchaseStore implements IngestPurchaseStore {
  private readonly firestore: Firestore;
  private readonly storeSkuIndexStore: FirestoreStoreSkuIndexStore;

  constructor(firestoreInstance?: Firestore) {
    this.firestore = firestoreInstance ?? getDb();
    this.storeSkuIndexStore = new FirestoreStoreSkuIndexStore(this.firestore);
  }

  async getUserPurchase(uid: string, compraId: string): Promise<Record<string, unknown> | null> {
    const safeUid = sanitizeFirestoreDocId(uid);
    const safeCompraId = sanitizeFirestoreDocId(compraId);
    const snap = await this.firestore
      .collection(`users/${safeUid}/compras`)
      .doc(safeCompraId)
      .get();
    return snap.exists ? ((snap.data() as Record<string, unknown>) ?? null) : null;
  }

  async findUserPurchaseByFiscalKey(
    uid: string,
    chaveAcesso: string,
  ): Promise<{ compraId: string; doc: Record<string, unknown> } | null> {
    const safeUid = sanitizeFirestoreDocId(uid);
    const normalized = normalizeFiscalAccessKey(chaveAcesso);
    if (!normalized) return null;

    const col = this.firestore.collection(`users/${safeUid}/compras`);
    for (const field of ['chave_acesso', 'chaveAcesso']) {
      try {
        const snap = await col.where(field, '==', normalized).limit(1).get();
        const first = snap.docs[0];
        if (first) {
          return {
            compraId: first.id,
            doc: (first.data() as Record<string, unknown>) ?? {},
          };
        }
      } catch {
        // segue para próximo campo
      }
    }
    // Fallback determinístico por ID de documento (protege contra notas legadas sem campo chave_acesso preenchido)
    if (/^\d{44}$/.test(normalized)) {
      for (const prefix of ['compra_qr_', 'compra_gmail_', 'compra_email_']) {
        const candidateId = `${prefix}${normalized}`;
        try {
          const docSnap = await col.doc(candidateId).get();
          if (docSnap.exists) {
            return {
              compraId: docSnap.id,
              doc: (docSnap.data() as Record<string, unknown>) ?? {},
            };
          }
        } catch {
          // segue para próximo prefixo
        }
      }
    }
    return null;
  }

  async updateUserPurchase(
    uid: string,
    compraId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const safeUid = sanitizeFirestoreDocId(uid);
    const safeCompraId = sanitizeFirestoreDocId(compraId);
    await this.firestore
      .collection(`users/${safeUid}/compras`)
      .doc(safeCompraId)
      .set(patch, { merge: true });
  }

  async getCatalogProduct(docId: string): Promise<Record<string, unknown> | null> {
    const safeId = sanitizeFirestoreDocId(docId);
    const snap = await this.firestore.collection('global_products_catalog').doc(safeId).get();
    return snap.exists ? ((snap.data() as Record<string, unknown>) ?? null) : null;
  }

  async findCatalogProductByAlias(
    alias: string,
  ): Promise<{ docId: string; record: Record<string, unknown> } | null> {
    const cleanAlias = alias.trim().toLowerCase();
    if (!cleanAlias) return null;
    try {
      const snap = await this.firestore
        .collection('global_products_catalog')
        .where('aliases', 'array-contains', cleanAlias)
        .limit(1)
        .get();
      const first = snap.docs[0];
      if (!first) return null;
      return {
        docId: first.id,
        record: (first.data() as Record<string, unknown>) ?? {},
      };
    } catch {
      return null;
    }
  }

  async findCatalogProductByStoreAlias(
    storeAlias: string,
  ): Promise<{ docId: string; record: Record<string, unknown> } | null> {
    const cleanAlias = storeAlias.trim();
    if (!cleanAlias) return null;
    try {
      const snap = await this.firestore
        .collection('global_products_catalog')
        .where('store_aliases', 'array-contains', cleanAlias)
        .limit(1)
        .get();
      const first = snap.docs[0];
      if (!first) return null;
      return {
        docId: first.id,
        record: (first.data() as Record<string, unknown>) ?? {},
      };
    } catch {
      return null;
    }
  }

  async findCatalogProductByCompactDescriptionKey(
    compactDescriptionKey: string,
    rawDescription?: string,
  ): Promise<{ docId: string; record: Record<string, unknown> } | null> {
    const cleanKey = normalizeCompactDescription(compactDescriptionKey);
    if (!cleanKey) return null;
    const col = this.firestore.collection('global_products_catalog');
    try {
      const snap = await col.where('compact_description_key', '==', cleanKey).limit(1).get();
      const first = snap.docs[0];
      if (first) {
        return {
          docId: first.id,
          record: (first.data() as Record<string, unknown>) ?? {},
        };
      }
    } catch {
      // segue para fallback em aliases
    }
    try {
      const aliasSnap = await col
        .where('aliases', 'array-contains', cleanKey.toLowerCase())
        .limit(1)
        .get();
      const firstAlias = aliasSnap.docs[0];
      if (firstAlias) {
        return {
          docId: firstAlias.id,
          record: (firstAlias.data() as Record<string, unknown>) ?? {},
        };
      }
    } catch {
      // segue para fallback de documentos legados (`desc_*`) sem `compact_description_key`/`aliases`
    }

    const trimmedRaw = typeof rawDescription === 'string' ? rawDescription.trim() : '';
    if (trimmedRaw.length > 0) {
      for (const field of ['descricao_original', 'descricao'] as const) {
        try {
          const legacySnap = await col.where(field, '==', trimmedRaw).limit(1).get();
          const firstLegacy = legacySnap.docs[0];
          if (firstLegacy) {
            return {
              docId: firstLegacy.id,
              record: (firstLegacy.data() as Record<string, unknown>) ?? {},
            };
          }
        } catch {
          // tenta próximo campo
        }
      }
    }
    return null;
  }

  async findSupermarketDeparaCandidates(
    _query: SupermarketDeparaLookupQuery,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    // Fase 5B: fallback legado `supermarket_depara` removido; `store_sku_index` é a fonte única.
    return [];
  }

  async listExistingProductTypeKeys(limit = 500): Promise<string[]> {
    try {
      const snap = await this.firestore
        .collection('global_products_catalog')
        .select('product_type_key')
        .limit(limit)
        .get();
      const keys = new Set<string>();
      for (const doc of snap.docs) {
        const raw = doc.get('product_type_key');
        if (typeof raw === 'string' && isValidCanonicalProductTypeKey(raw)) {
          keys.add(raw.trim().toLowerCase());
        }
      }
      return Array.from(keys).sort();
    } catch {
      return [];
    }
  }

  async lookupStoreSkuIndexByGtin(gtin: string): Promise<StoreSkuIndexRecord[]> {
    return this.storeSkuIndexStore.lookupByGtin(gtin);
  }

  async getStoreSkuIndexByNetworkAndSku(
    network: StoreSkuIndexNetworkSlug,
    storeSkuId: string,
  ): Promise<StoreSkuIndexRecord | null> {
    return this.storeSkuIndexStore.getByNetworkAndSku(network, storeSkuId);
  }

  async upsertStoreSkuIndexRecords(records: ReadonlyArray<StoreSkuIndexRecord>): Promise<number> {
    return this.storeSkuIndexStore.upsertSkuRecordsBatch(records);
  }

  async listActiveTaxonomyNodes(limit = 1000): Promise<IngestTaxonomyWhitelistNode[]> {
    try {
      const snap = await this.firestore.collection('product_taxonomy').limit(limit).get();
      const nodes: IngestTaxonomyWhitelistNode[] = [];
      for (const doc of snap.docs) {
        const data = doc.data() as Record<string, unknown>;
        if (data.active === false) continue;
        const key = (readFirstNonEmptyString(data, ['product_type_key']) || doc.id).toLowerCase();
        const categoriaMacro = readFirstNonEmptyString(data, ['categoria_macro']);
        const subcategoria = readFirstNonEmptyString(data, ['subcategoria']);
        const produtoGenerico = readFirstNonEmptyString(data, [
          'produto_generico',
          'product_type_label',
        ]);
        const ondeGuardamos =
          readFirstNonEmptyString(data, ['onde_guardamos_efetivo', 'comodo', 'local_padrao']) ||
          'Despensa/Armário';
        if (!key || !categoriaMacro || !subcategoria || !produtoGenerico) continue;
        const mappedStoreCategories = extractMappedStoreCategories(data.mapped_store_categories);
        nodes.push({
          product_type_key: key,
          categoria_macro: categoriaMacro,
          subcategoria,
          produto_generico: produtoGenerico,
          product_type_label:
            readFirstNonEmptyString(data, ['product_type_label']) || produtoGenerico,
          onde_guardamos_efetivo: ondeGuardamos,
          ...(mappedStoreCategories ? { mapped_store_categories: mappedStoreCategories } : {}),
          active: true,
        });
      }
      return nodes;
    } catch {
      return [];
    }
  }

  async getTaxonomyDimensionalProfile(
    productTypeKey: string,
  ): Promise<{ price_basis?: string; unit?: string } | null> {
    const cleanKey = productTypeKey.trim().toLowerCase();
    if (!cleanKey) return null;
    try {
      const safeId = sanitizeFirestoreDocId(cleanKey);
      const snap = await this.firestore.collection('product_taxonomy').doc(safeId).get();
      if (!snap.exists) return null;
      const data = snap.data() as Record<string, unknown> | undefined;
      const dim = data?.dimensional_profile;
      if (dim && typeof dim === 'object' && !Array.isArray(dim)) {
        return dim as { price_basis?: string; unit?: string };
      }
      return null;
    } catch {
      return null;
    }
  }

  async upsertCatalogProductPreservingOverride(
    docId: string,
    candidate: Record<string, unknown>,
  ): Promise<{ action: 'created' | 'updated' | 'preserved_override'; record: Record<string, unknown> }> {
    const safeId = sanitizeFirestoreDocId(docId);
    const docRef = this.firestore.collection('global_products_catalog').doc(safeId);

    return this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const existing = snap.exists ? ((snap.data() as Record<string, unknown>) ?? null) : null;
      const merged = mergeCatalogProductPreservingOverride(existing, {
        ...candidate,
        id: safeId,
      });
      if (merged.action === 'created') {
        tx.set(docRef, merged.record);
      } else {
        tx.set(docRef, merged.record, { merge: true });
      }
      return merged;
    });
  }

  async deleteCatalogProduct(docId: string): Promise<void> {
    const safeId = sanitizeFirestoreDocId(docId);
    await this.firestore.collection('global_products_catalog').doc(safeId).delete();
  }

  async upsertSupermarketDepara(_docId: string, _data: Record<string, unknown>): Promise<void> {
    // Fase 5B: escrita legada em `supermarket_depara` desativada em favor de `store_sku_index`.
  }

  getRecompraRepository(uid: string): RecompraRepository {
    return createFirestoreRecompraRepository(this.firestore, { userUid: uid });
  }
}

/**
 * Store em memória com a mesma semântica transacional para testes unitários offline.
 */
export class InMemoryIngestPurchaseStore implements IngestPurchaseStore {
  readonly purchasesByUser = new Map<string, Map<string, Record<string, unknown>>>();
  readonly globalCatalog = new Map<string, Record<string, unknown>>();
  readonly supermarketDepara = new Map<string, Record<string, unknown>>();
  readonly recompraReposByUser = new Map<string, InMemoryRecompraRepository>();
  readonly productTaxonomy = new Map<string, Record<string, unknown>>();
  readonly storeSkuIndex: InMemoryStoreSkuIndexStore;

  constructor(seed?: {
    purchasesByUser?: Record<string, Record<string, Record<string, unknown>>>;
    globalCatalog?: Record<string, Record<string, unknown>>;
    supermarketDepara?: Record<string, Record<string, unknown>>;
    recompraReposByUser?: Record<string, InMemoryRecompraRepository>;
    productTaxonomy?: Record<string, Record<string, unknown>>;
    storeSkuIndex?: ReadonlyArray<StoreSkuIndexRecord>;
  }) {
    this.storeSkuIndex = new InMemoryStoreSkuIndexStore(seed?.storeSkuIndex);
    for (const [uid, compras] of Object.entries(seed?.purchasesByUser ?? {})) {
      const safeUid = sanitizeFirestoreDocId(uid);
      const userMap = new Map<string, Record<string, unknown>>();
      for (const [compraId, doc] of Object.entries(compras)) {
        userMap.set(sanitizeFirestoreDocId(compraId), structuredClone(doc));
      }
      this.purchasesByUser.set(safeUid, userMap);
    }

    for (const [docId, doc] of Object.entries(seed?.globalCatalog ?? {})) {
      this.globalCatalog.set(sanitizeFirestoreDocId(docId), structuredClone(doc));
    }

    for (const [docId, doc] of Object.entries(seed?.supermarketDepara ?? {})) {
      this.supermarketDepara.set(sanitizeFirestoreDocId(docId), structuredClone(doc));
    }

    for (const [uid, repo] of Object.entries(seed?.recompraReposByUser ?? {})) {
      this.recompraReposByUser.set(sanitizeFirestoreDocId(uid), repo);
    }

    for (const [docId, doc] of Object.entries(seed?.productTaxonomy ?? {})) {
      this.productTaxonomy.set(sanitizeFirestoreDocId(docId), structuredClone(doc));
    }
  }

  async getUserPurchase(uid: string, compraId: string): Promise<Record<string, unknown> | null> {
    const userMap = this.purchasesByUser.get(sanitizeFirestoreDocId(uid));
    const found = userMap?.get(sanitizeFirestoreDocId(compraId));
    return found ? structuredClone(found) : null;
  }

  async findUserPurchaseByFiscalKey(
    uid: string,
    chaveAcesso: string,
  ): Promise<{ compraId: string; doc: Record<string, unknown> } | null> {
    const normalized = normalizeFiscalAccessKey(chaveAcesso);
    if (!normalized) return null;
    const userMap = this.purchasesByUser.get(sanitizeFirestoreDocId(uid));
    if (!userMap) return null;

    for (const [compraId, doc] of userMap.entries()) {
      const docKey = readFiscalAccessKey(doc);
      if (docKey && docKey === normalized) {
        return { compraId, doc: structuredClone(doc) };
      }
    }

    const candidateIds = [
      `compra_qr_${normalized}`,
      `compra_gmail_${normalized}`,
      `compra_email_${normalized}`,
    ];
    for (const candidateId of candidateIds) {
      const existing = userMap.get(sanitizeFirestoreDocId(candidateId));
      if (existing) {
        return { compraId: candidateId, doc: structuredClone(existing) };
      }
    }
    return null;
  }

  async updateUserPurchase(
    uid: string,
    compraId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const safeUid = sanitizeFirestoreDocId(uid);
    const safeCompraId = sanitizeFirestoreDocId(compraId);
    let userMap = this.purchasesByUser.get(safeUid);
    if (!userMap) {
      userMap = new Map();
      this.purchasesByUser.set(safeUid, userMap);
    }
    const existing = userMap.get(safeCompraId) ?? {};
    const merged = { ...existing, ...structuredClone(patch) };
    userMap.set(safeCompraId, merged);

    // Mantém o repositório do Motor 3.0 sincronizado com as compras do usuário
    const repo = this.ensureRepo(safeUid);
    repo.purchases.set(safeCompraId, rawPurchaseDocToPurchaseRecord(safeCompraId, merged));
  }

  async getCatalogProduct(docId: string): Promise<Record<string, unknown> | null> {
    const found = this.globalCatalog.get(sanitizeFirestoreDocId(docId));
    return found ? structuredClone(found) : null;
  }

  async findCatalogProductByAlias(
    alias: string,
  ): Promise<{ docId: string; record: Record<string, unknown> } | null> {
    const target = alias.trim().toLowerCase();
    if (!target) return null;
    for (const [docId, record] of this.globalCatalog.entries()) {
      const aliases = readStringArrayField(record, 'aliases');
      if (aliases.includes(target)) {
        return { docId, record: structuredClone(record) };
      }
    }
    return null;
  }

  async findCatalogProductByStoreAlias(
    storeAlias: string,
  ): Promise<{ docId: string; record: Record<string, unknown> } | null> {
    const target = storeAlias.trim();
    if (!target) return null;
    for (const [docId, record] of this.globalCatalog.entries()) {
      const storeAliases = readStringArrayField(record, 'store_aliases');
      if (storeAliases.includes(target)) {
        return { docId, record: structuredClone(record) };
      }
    }
    return null;
  }

  async findCatalogProductByCompactDescriptionKey(
    compactDescriptionKey: string,
  ): Promise<{ docId: string; record: Record<string, unknown> } | null> {
    const cleanKey = normalizeCompactDescription(compactDescriptionKey);
    if (!cleanKey) return null;
    const lowerKey = cleanKey.toLowerCase();
    for (const [docId, record] of this.globalCatalog.entries()) {
      const explicitKey = normalizeCompactDescription(record.compact_description_key);
      if (explicitKey && explicitKey === cleanKey) {
        return { docId, record: structuredClone(record) };
      }
      const descCandidate =
        (typeof record.descricao_original === 'string' && record.descricao_original) ||
        (typeof record.descricao === 'string' && record.descricao) ||
        (typeof record.descricao_normalizada === 'string' && record.descricao_normalizada) ||
        (typeof record.nome === 'string' && record.nome) ||
        '';
      if (descCandidate && normalizeCompactDescription(descCandidate) === cleanKey) {
        return { docId, record: structuredClone(record) };
      }
      const aliases = readStringArrayField(record, 'aliases');
      if (aliases.includes(lowerKey)) {
        return { docId, record: structuredClone(record) };
      }
    }
    return null;
  }

  async findSupermarketDeparaCandidates(
    _query: SupermarketDeparaLookupQuery,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    return Array.from(this.supermarketDepara.entries()).map(([id, doc]) => ({
      ...structuredClone(doc),
      id,
    }));
  }

  async upsertSupermarketDepara(docId: string, data: Record<string, unknown>): Promise<void> {
    const safeId = sanitizeFirestoreDocId(docId);
    const existing = this.supermarketDepara.get(safeId) ?? {};
    this.supermarketDepara.set(safeId, {
      ...existing,
      ...structuredClone(data),
    });
  }

  async listExistingProductTypeKeys(limit = 500): Promise<string[]> {
    const keys = new Set<string>();
    for (const doc of this.globalCatalog.values()) {
      const raw = doc.product_type_key;
      if (typeof raw === 'string' && isValidCanonicalProductTypeKey(raw)) {
        keys.add(raw.trim().toLowerCase());
      }
      if (keys.size >= limit) break;
    }
    return Array.from(keys).sort();
  }

  async lookupStoreSkuIndexByGtin(gtin: string): Promise<StoreSkuIndexRecord[]> {
    return this.storeSkuIndex.lookupByGtin(gtin);
  }

  async getStoreSkuIndexByNetworkAndSku(
    network: StoreSkuIndexNetworkSlug,
    storeSkuId: string,
  ): Promise<StoreSkuIndexRecord | null> {
    return this.storeSkuIndex.getByNetworkAndSku(network, storeSkuId);
  }

  async upsertStoreSkuIndexRecords(records: ReadonlyArray<StoreSkuIndexRecord>): Promise<number> {
    return this.storeSkuIndex.upsertSkuRecordsBatch(records);
  }

  async listActiveTaxonomyNodes(limit = 1000): Promise<IngestTaxonomyWhitelistNode[]> {
    const nodes: IngestTaxonomyWhitelistNode[] = [];
    for (const [docId, data] of this.productTaxonomy.entries()) {
      if (data.active === false) continue;
      const key = (readFirstNonEmptyString(data, ['product_type_key']) || docId).toLowerCase();
      const categoriaMacro = readFirstNonEmptyString(data, ['categoria_macro']);
      const subcategoria = readFirstNonEmptyString(data, ['subcategoria']);
      const produtoGenerico = readFirstNonEmptyString(data, [
        'produto_generico',
        'product_type_label',
      ]);
      const ondeGuardamos =
        readFirstNonEmptyString(data, ['onde_guardamos_efetivo', 'comodo', 'local_padrao']) ||
        'Despensa/Armário';
      if (!key || !categoriaMacro || !subcategoria || !produtoGenerico) continue;
      const mappedStoreCategories = extractMappedStoreCategories(data.mapped_store_categories);
      nodes.push({
        product_type_key: key,
        categoria_macro: categoriaMacro,
        subcategoria,
        produto_generico: produtoGenerico,
        product_type_label:
          readFirstNonEmptyString(data, ['product_type_label']) || produtoGenerico,
        onde_guardamos_efetivo: ondeGuardamos,
        ...(mappedStoreCategories ? { mapped_store_categories: mappedStoreCategories } : {}),
        active: true,
      });
      if (nodes.length >= limit) break;
    }
    return nodes;
  }

  async upsertCatalogProductPreservingOverride(
    docId: string,
    candidate: Record<string, unknown>,
  ): Promise<{ action: 'created' | 'updated' | 'preserved_override'; record: Record<string, unknown> }> {
    const safeId = sanitizeFirestoreDocId(docId);
    const existing = this.globalCatalog.get(safeId) ?? null;
    const merged = mergeCatalogProductPreservingOverride(existing, {
      ...candidate,
      id: safeId,
    });
    this.globalCatalog.set(safeId, structuredClone(merged.record));
    return merged;
  }

  async deleteCatalogProduct(docId: string): Promise<void> {
    const safeId = sanitizeFirestoreDocId(docId);
    this.globalCatalog.delete(safeId);
  }

  private ensureRepo(safeUid: string): InMemoryRecompraRepository {
    let repo = this.recompraReposByUser.get(safeUid);
    if (!repo) {
      repo = new InMemoryRecompraRepository();
      this.recompraReposByUser.set(safeUid, repo);
    }
    // Sincroniza todas as compras do usuário para o Motor 3.0
    const userMap = this.purchasesByUser.get(safeUid);
    if (userMap) {
      for (const [compraId, doc] of userMap.entries()) {
        repo.purchases.set(compraId, rawPurchaseDocToPurchaseRecord(compraId, doc));
      }
    }
    return repo;
  }

  getRecompraRepository(uid: string): RecompraRepository {
    return this.ensureRepo(sanitizeFirestoreDocId(uid));
  }
}

function rawPurchaseDocToPurchaseRecord(
  compraId: string,
  raw: Record<string, unknown>,
): PurchaseRecord {
  const rawList = Array.isArray(raw.itens)
    ? raw.itens
    : Array.isArray(raw.items)
      ? raw.items
      : [];

  const itens: ReceiptItemInput[] = rawList
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .map((entry) => {
      const codes = extractItemCodes(entry);
      return {
        descricao_raw: readFirstNonEmptyString(entry, [
          'descricaoOriginal',
          'descricao_original',
          'descricao_raw',
          'descricao',
          'description',
          'nome',
          'name',
        ]),
        codigo_loja: codes.codigo_interno_loja ?? undefined,
        sku: readFirstNonEmptyString(entry, ['sku']) || undefined,
        ean: codes.gtin_valido ?? undefined,
        gtin: codes.gtin_valido ?? undefined,
        unidade_raw:
          readFirstNonEmptyString(entry, ['unidade_efetiva', 'unidade_raw', 'unidade', 'unit']) ||
          undefined,
        quantidade: coerceNumber(entry.quantidade ?? entry.qty ?? entry.quantity),
        valor_unitario: coerceNumber(
          entry.valorUnitario ?? entry.valor_unitario ?? entry.unitPrice ?? entry.unit_price,
        ),
        valor_total: coerceNumber(
          entry.valorTotal ?? entry.valor_total ?? entry.totalPrice ?? entry.total_price,
        ),
      };
    })
    .filter((i) => i.descricao_raw.length > 0);

  const explicitEmissionDate = readFirstNonEmptyString(raw, [
    'data_emissao',
    'dataEmissao',
    'dhEmi',
    'dh_emi',
    'date',
    'data',
  ]);
  const dataEmissao =
    explicitEmissionDate ||
    (raw.data_emissao_pendente === true
      ? ''
      : readFirstNonEmptyString(raw, ['createdAt']) || new Date().toISOString());

  return {
    id: compraId,
    store_id: readFirstNonEmptyString(raw, ['store_id', 'estabelecimento', 'mercado', 'market']) || undefined,
    estabelecimento: readFirstNonEmptyString(raw, ['estabelecimento', 'mercado', 'market']) || undefined,
    cnpj_emissor: readFirstNonEmptyString(raw, ['cnpj_emissor', 'cnpj']) || undefined,
    data_emissao: dataEmissao,
    itens,
  };
}

type SkuResolutionStep =
  | 'step_a_gtin'
  | 'step_b_alias'
  | 'step_b_store_alias'
  | 'step_c_depara_linked'
  | 'step_c_depara_new_gtin'
  | 'step_store_sku_index_gtin'
  | 'step_store_public_api_gtin'
  | 'step_store_sku_index_cprod'
  | 'step_depara_deterministic'
  | 'step_d_new_sku';

function gtinsMatchEquivalentIngest(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const normA = a.replace(/^0+/, '');
  const normB = b.replace(/^0+/, '');
  return normA.length >= 8 && normA === normB;
}

function storeSkuRecordToLookupHit(record: StoreSkuIndexRecord): StoreFirstLookupHit {
  const rawRecord = record as unknown as Record<string, unknown>;
  const rawBrand =
    typeof rawRecord.brand === 'string'
      ? rawRecord.brand
      : typeof rawRecord.marca === 'string'
        ? rawRecord.marca
        : null;
  return {
    source: 'store_sku_index',
    network: record.network,
    store_sku_id: record.store_sku_id,
    product_id: record.product_id,
    gtin: record.gtin,
    store_product_name: record.store_product_name,
    brand: cleanConsumerBrandName(rawBrand, record.store_product_name),
    store_category_path: record.store_category_path,
    measurement_unit: record.measurement_unit,
    unit_multiplier: record.unit_multiplier,
    price: record.price,
    in_stock: record.in_stock,
    image_url: record.image_url,
    product_url: record.product_url,
    mapped_product_type_key: record.mapped_product_type_key,
  };
}

function deriveNetQuantityFromStoreHit(
  hit: StoreFirstLookupHit,
  fallbackTexts: ReadonlyArray<string | null | undefined>,
): string | null {
  const fromName = extractNormalizedPackageSize([hit.store_product_name, ...fallbackTexts]);
  if (fromName) return fromName;

  const mult = hit.unit_multiplier;
  const rawUnit = typeof hit.measurement_unit === 'string' ? hit.measurement_unit.trim().toLowerCase() : '';
  if (typeof mult === 'number' && Number.isFinite(mult) && mult > 0 && rawUnit) {
    if (rawUnit === 'kg' && mult < 1) {
      return `${Math.round(mult * 1000)}g`;
    }
    if (rawUnit === 'kg') {
      return `${Number(mult.toFixed(3))}kg`;
    }
    if (rawUnit === 'g' || rawUnit === 'gr') {
      return `${Math.round(mult)}g`;
    }
    if (rawUnit === 'l' || rawUnit === 'lt') {
      return mult < 1 ? `${Math.round(mult * 1000)}ml` : `${Number(mult.toFixed(3))}L`;
    }
    if (rawUnit === 'ml') {
      return `${Math.round(mult)}ml`;
    }
  }
  return null;
}

function resolveDeterministicTaxonomyFromStoreHit(
  hit: StoreFirstLookupHit,
  activeTaxonomyByKey: ReadonlyMap<string, ActiveTaxonomyWhitelistNode>,
  matcher: StoreCategoryTaxonomyMatcher,
): ActiveTaxonomyWhitelistNode | null {
  if (activeTaxonomyByKey.size === 0) return null;

  const directKey =
    typeof hit.mapped_product_type_key === 'string'
      ? hit.mapped_product_type_key.trim().toLowerCase()
      : '';
  if (directKey) {
    const directNode = activeTaxonomyByKey.get(directKey);
    if (directNode) return directNode;
  }

  if (hit.store_category_path) {
    const mappedKey = resolveMappedProductTypeKeyFromTaxonomy(
      hit.network,
      hit.store_category_path,
      matcher,
    );
    if (mappedKey) {
      const mappedNode = activeTaxonomyByKey.get(mappedKey.trim().toLowerCase());
      if (mappedNode) return mappedNode;
    }
  }

  return null;
}

function pickBestStoreSkuRecord(
  records: ReadonlyArray<StoreSkuIndexRecord>,
  preferredNetwork: IssuerNetworkSlug,
  activeTaxonomyByKey: ReadonlyMap<string, ActiveTaxonomyWhitelistNode>,
  matcher: StoreCategoryTaxonomyMatcher,
): StoreSkuIndexRecord | null {
  if (records.length === 0) return null;
  let best: StoreSkuIndexRecord | null = null;
  let bestScore = -1;

  for (const rec of records) {
    const hit = storeSkuRecordToLookupHit(rec);
    let score = 0;
    if (resolveDeterministicTaxonomyFromStoreHit(hit, activeTaxonomyByKey, matcher)) score += 100;
    if (preferredNetwork !== 'externa' && rec.network === preferredNetwork) score += 25;
    if (rec.store_category_path) score += 10;
    if (rec.image_url) score += 5;
    if (rec.in_stock) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = rec;
    }
  }
  return best;
}

function buildStoreSkuRecordFromPublicHit(
  hit: StoreFirstLookupHit,
  nowIso: string,
): StoreSkuIndexRecord {
  return {
    network: hit.network,
    store_sku_id: hit.store_sku_id,
    product_id: hit.product_id,
    gtin: validateGs1Gtin(hit.gtin).gtin_valido,
    store_product_name: hit.store_product_name,
    store_category_path: hit.store_category_path,
    measurement_unit: hit.measurement_unit,
    unit_multiplier: hit.unit_multiplier,
    price: hit.price,
    in_stock: hit.in_stock,
    image_url: hit.image_url,
    product_url: hit.product_url,
    mapped_product_type_key: hit.mapped_product_type_key,
    updated_at: nowIso,
  };
}

function retailCandidateToStoreFirstHit(
  candidate: StoreCatalogCandidate,
  gtin: string,
  matcher: StoreCategoryTaxonomyMatcher,
): StoreFirstLookupHit | null {
  if (!isStoreSkuIndexNetwork(candidate.rede_slug)) return null;
  const cleanName = candidate.name.trim();
  if (!cleanName) return null;
  const storeSkuId = (candidate.sku ?? '').trim() || gtin;
  const mappedKey = resolveMappedProductTypeKeyFromTaxonomy(
    candidate.rede_slug,
    candidate.store_category_path,
    matcher,
  );
  return {
    source: 'store_public_api',
    network: candidate.rede_slug,
    store_sku_id: storeSkuId,
    product_id: candidate.sku ?? null,
    gtin: validateGs1Gtin(candidate.gtin ?? gtin).gtin_valido,
    store_product_name: cleanName,
    brand: cleanConsumerBrandName(candidate.brand, cleanName),
    store_category_path: candidate.store_category_path,
    measurement_unit: null,
    unit_multiplier: null,
    price: candidate.effective_price ?? null,
    in_stock: candidate.available ?? true,
    image_url: candidate.image_url ?? null,
    product_url: candidate.source_url ?? null,
    mapped_product_type_key: mappedKey,
  };
}

async function lookupPublicRetailerByGtin(params: {
  gtin: string;
  preferredNetwork: IssuerNetworkSlug;
  fetchFn: FetchLike;
  matcher: StoreCategoryTaxonomyMatcher;
}): Promise<StoreFirstLookupHit | null> {
  const orderedNetworks = buildPrioritizedNetworksOrder(params.preferredNetwork);
  for (const redeSlug of orderedNetworks) {
    try {
      const { candidates } = await searchLiveRetailerApi({
        redeSlug,
        gtin: params.gtin,
        skipTextSearch: true,
        fetchFn: params.fetchFn,
      });
      const exactCandidate = candidates.find((cand) =>
        gtinsMatchEquivalentIngest(validateGs1Gtin(cand.gtin).gtin_valido, params.gtin),
      );
      if (exactCandidate) {
        const hit = retailCandidateToStoreFirstHit(exactCandidate, params.gtin, params.matcher);
        if (hit) return hit;
      }
    } catch {
      // Falha em uma rede nunca impede consulta determinística nas demais redes
    }
  }
  return null;
}

/**
 * Executa o fluxo de ingestão de cupom com Regra Rígida de SKU Único
 * (`Registrar compra → Resolver SKU (Passos A/B/C/D) → Classificar com Gemini 2.5 Flash`):
 *
 * 1. **Passo 1 — Registro Imediato:** valida idempotência pela chave de acesso fiscal
 *    (`chave_acesso`) e assinatura da compra, limpa cabeçalhos SEFAZ preservando
 *    `descricao_original`, aplica trava de unidade física (`UN` vs `KG`) e registra
 *    `users/{uid}/compras/{compraId}` antes da classificação.
 * 2. **Passo 2 — Cascata de Identidade de SKU (1 SKU físico = 1 documento):**
 *    - **Passo A:** busca `global_products_catalog` por `gtin_valido` (string GS1 preservando zeros).
 *    - **Passo B:** sem `gtin_valido` (ex.: QR Code NFC-e), busca em `aliases` (`assinatura_compacta`
 *      alfanumérica) ou `store_aliases` (`${cnpj_limpo}_${codigo_interno_loja}`).
 *    - **Passo C:** para itens não pesáveis ainda não encontrados, consulta `supermarket_depara`
 *      exigindo marca + gramatura/volume para resolver `gtin_valido`; se o GTIN já existir no catálogo,
 *      vincula e aprende o novo alias sem duplicar.
 *    - **Passo D:** somente se inédito após A, B e C, cria 1 único documento em
 *      `global_products_catalog` (com `aliases`, `store_aliases` e `descricao` legível não numérica)
 *      e classifica com `gemini-3.5-flash-lite` recebendo os `product_type_key` já existentes para reuso.
 */
export async function executeIngestPurchase(
  payload: IngestPurchasePayload,
  store: IngestPurchaseStore,
  options?: ExecuteIngestPurchaseOptions,
): Promise<{ status: 200; body: IngestPurchaseResponse } | { status: 404; error: { code: string; message: string } }> {
  const { uid, compraId, source, skipEnrichment } = payload;

  let purchaseDoc = await store.getUserPurchase(uid, compraId);
  if (!purchaseDoc && payload.purchase && typeof payload.purchase === 'object') {
    purchaseDoc = {
      ...payload.purchase,
      id: compraId,
      ...(payload.chave_acesso ? { chave_acesso: payload.chave_acesso } : {}),
      ...(payload.chaveAcesso ? { chave_acesso: payload.chaveAcesso } : {}),
    };
  }

  if (!purchaseDoc) {
    return {
      status: 404,
      error: {
        code: 'PURCHASE_NOT_FOUND',
        message: `Compra ${compraId} não encontrada para o usuário ${uid}.`,
      },
    };
  }

  const nowIso = new Date().toISOString();
  const fiscalAccessKey = readFiscalAccessKey(purchaseDoc, payload);

  // Idempotência pela chave de acesso fiscal (chave_acesso)
  if (fiscalAccessKey && store.findUserPurchaseByFiscalKey) {
    const existingByKey = await store.findUserPurchaseByFiscalKey(uid, fiscalAccessKey);
    if (
      existingByKey &&
      existingByKey.doc.core_ingestion_status === 'completed' &&
      existingByKey.doc.core_ingestion_summary &&
      typeof existingByKey.doc.core_ingestion_summary === 'object'
    ) {
      const cached = existingByKey.doc.core_ingestion_summary as Record<string, unknown>;
      return {
        status: 200,
        body: {
          ok: true,
          uid,
          compraId: existingByKey.compraId,
          classifiedItemsCount: coerceNumber(cached.classifiedItemsCount) ?? 0,
          pendingCurationCount: coerceNumber(cached.pendingCurationCount) ?? 0,
          updatedPredictionsCount: coerceNumber(cached.updatedPredictionsCount) ?? 0,
          idempotentReplay: true,
        },
      };
    }
  }

  const itemsFieldName = Array.isArray(purchaseDoc.itens)
    ? 'itens'
    : Array.isArray(purchaseDoc.items)
      ? 'items'
      : 'itens';

  let rawItemsList = Array.isArray(purchaseDoc[itemsFieldName])
    ? (purchaseDoc[itemsFieldName] as unknown[]).filter(
        (entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'),
      )
    : [];

  // ===========================================================================
  // PASSO 0 (OPCIONAL) — EXTRAÇÃO SEFAZ-SP GRATUITA + FALLBACK ECONÔMICO INFOSIMPLES
  // 1ª tentativa: consulta gratuita HTTP SEFAZ-SP ("Visualizar em Abas" -> "Produtos / Serviços").
  // 2ª tentativa (econômica): API Infosimples (SEFAZ/SP/NFC-e) APENAS se INFOSIMPLES_TOKEN
  // estiver configurado, a chave for NFC-e SP (35... modelo 65) e a consulta gratuita falhar
  // ou deixar emitente genérico ("Estabelecimento") ou itens industrializados sem cEAN.
  // ===========================================================================
  let sefazHeadlessSummary: IngestPurchaseResponse['sefazHeadless'] | undefined;
  const sefazEmitterAndReceiptPatch: Record<string, unknown> = {};
  let extractedSefazDataEmissao: string | null = null;
  let extractedSefazDhEmi: string | null = null;
  const rawSefazUrl =
    payload.urlNfe ||
    payload.urlNFCe ||
    payload.qr_url ||
    readFirstNonEmptyString(purchaseDoc, [
      'urlNfe',
      'url_nfe',
      'urlNFCe',
      'url_nfce',
      'nfce_url',
      'qr_url',
      'urlQrCode',
      'qrCodeUrl',
      'linkNfe',
      'url',
    ]);
  const hasExplicitSefazSpUrl = Boolean(
    rawSefazUrl &&
      (validateSefazUrl(rawSefazUrl)?.hostname.includes('fazenda.sp.gov.br') ||
        (/^http:\/\//i.test(rawSefazUrl) &&
          validateSefazUrl(rawSefazUrl.replace(/^http:\/\//i, 'https://'))?.hostname.includes(
            'fazenda.sp.gov.br',
          ))),
  );
  const prePasso0Assessment = assessPurchaseIncompletenessForInfosimples(
    {
      ...purchaseDoc,
      id: compraId,
      ...(fiscalAccessKey ? { chave_acesso: fiscalAccessKey } : {}),
      ...(rawSefazUrl ? { qr_url: rawSefazUrl } : {}),
    },
    rawItemsList,
    compraId,
  );
  const resolvedSefazKey = fiscalAccessKey ?? prePasso0Assessment.accessKey44;
  const isSefazSpReceipt =
    hasExplicitSefazSpUrl || Boolean(resolvedSefazKey && resolvedSefazKey.startsWith('35'));
  const hasExistingPurchaseDateValue = Boolean(
    readFirstNonEmptyString(purchaseDoc, [
      'data_emissao',
      'dataEmissao',
      'dhEmi',
      'dh_emi',
      'data',
      'dataCompra',
      'date',
    ]),
  );
  const preEmissionDateCheck =
    resolvedSefazKey && hasExistingPurchaseDateValue
      ? resolveValidatedNfceEmissionDate({
          existingDataEmissao: readFirstNonEmptyString(purchaseDoc, ['data_emissao', 'dataEmissao']),
          existingData: readFirstNonEmptyString(purchaseDoc, ['data', 'dataCompra', 'date']),
          existingDhEmi: readFirstNonEmptyString(purchaseDoc, ['dhEmi', 'dh_emi']),
          accessKey: resolvedSefazKey,
          now: new Date(nowIso),
        })
      : null;
  const hasAammMismatchedEmissionDate = Boolean(preEmissionDateCheck?.aammMismatch);
  const needsDetailedFiscalFields =
    rawItemsList.length === 0 ||
    prePasso0Assessment.hasGenericOrMissingEmitter ||
    hasAammMismatchedEmissionDate ||
    rawItemsList.some((item) => {
      if (item.manual_override === true) return false;
      const gtin = extractStrictDeduplicationGtin(item);
      const ncm = readFirstNonEmptyString(item, ['ncm', 'NCM', 'codigo_ncm']);
      return !gtin || !ncm;
    });
  const canInvokeHeadlessSefaz =
    skipEnrichment !== true &&
    (source === undefined || source === 'nfce' || source === 'mobile_import' || source === 'gmail') &&
    isSefazSpReceipt &&
    needsDetailedFiscalFields &&
    (options?.extractSefazHeadless !== undefined || store instanceof FirestoreIngestPurchaseStore);

  if (canInvokeHeadlessSefaz) {
    const headlessExtractor =
      options?.extractSefazHeadless ??
      ((p: HeadlessSefazExtractionParams) => extractSefazSpDetailedProductsHeadless(p));
    const sefazFreeStartedAt = Date.now();
    try {
      const headlessResult = await headlessExtractor({
        accessKey: resolvedSefazKey,
        qrUrl: rawSefazUrl || null,
      });

      if (headlessResult.dataEmissao || headlessResult.dhEmi) {
        extractedSefazDataEmissao = headlessResult.dataEmissao ?? extractedSefazDataEmissao;
        extractedSefazDhEmi = headlessResult.dhEmi ?? extractedSefazDhEmi;
      }

      if (headlessResult.ok && headlessResult.items.length > 0) {
        const merged = mergeSefazDetailedItemsIntoPurchaseItems(rawItemsList, headlessResult.items);
        rawItemsList = merged.items;
        if (headlessResult.emitterCnpj && !readFirstNonEmptyString(purchaseDoc, ['cnpj_emissor', 'cnpj'])) {
          purchaseDoc = { ...purchaseDoc, cnpj_emissor: headlessResult.emitterCnpj };
          sefazEmitterAndReceiptPatch.cnpj_emissor = headlessResult.emitterCnpj;
        }
        const existingStoreName = readFirstNonEmptyString(purchaseDoc, [
          'estabelecimento',
          'supermercado',
          'mercado',
        ]);
        if (
          headlessResult.emitterName &&
          !isGenericStorePlaceholder(headlessResult.emitterName) &&
          (!existingStoreName || isGenericStorePlaceholder(existingStoreName))
        ) {
          const resolvedName = normalizarSupermercado(headlessResult.emitterName) || headlessResult.emitterName;
          purchaseDoc = {
            ...purchaseDoc,
            estabelecimento: resolvedName,
            mercado: resolvedName,
            supermercado: resolvedName,
            rede: resolvedName,
          };
          sefazEmitterAndReceiptPatch.estabelecimento = resolvedName;
          sefazEmitterAndReceiptPatch.mercado = resolvedName;
          sefazEmitterAndReceiptPatch.supermercado = resolvedName;
          sefazEmitterAndReceiptPatch.rede = resolvedName;
        }
        sefazHeadlessSummary = {
          attempted: true,
          succeeded: true,
          fallbackUsed: headlessResult.fallbackUsed,
          navigatedToTabs: headlessResult.navigatedToTabs,
          itemsEnriched: merged.enrichedCount,
          itemsCreated: merged.createdFromSefazCount,
          reason: headlessResult.reason,
          failureCategory: headlessResult.failureCategory ?? 'none',
          httpStatus: headlessResult.httpStatus ?? 200,
        };
        recordExternalApiCall({
          provider: 'sefaz_sp_free',
          operation: 'extract_sefaz_sp_free',
          ok: true,
          httpStatus: headlessResult.httpStatus ?? 200,
          latencyMs: Date.now() - sefazFreeStartedAt,
        });
      } else {
        sefazHeadlessSummary = {
          attempted: true,
          succeeded: false,
          fallbackUsed: true,
          navigatedToTabs: headlessResult.navigatedToTabs,
          itemsEnriched: 0,
          itemsCreated: 0,
          reason: headlessResult.reason,
          failureCategory: headlessResult.failureCategory ?? 'empty',
          httpStatus: headlessResult.httpStatus ?? null,
        };
        recordExternalApiCall({
          provider: 'sefaz_sp_free',
          operation: 'extract_sefaz_sp_free',
          ok: false,
          httpStatus: headlessResult.httpStatus ?? null,
          latencyMs: Date.now() - sefazFreeStartedAt,
          errorMessage: headlessResult.reason ?? headlessResult.failureCategory ?? 'Sem itens extraídos.',
        });
      }
    } catch (err) {
      const fallbackReason =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim().slice(0, 200)
          : 'Erro inesperado na consulta HTTP SEFAZ-SP.';
      console.warn(`[ingestPurchase] Fallback gracioso SEFAZ-SP HTTP: ${fallbackReason}`);
      sefazHeadlessSummary = {
        attempted: true,
        succeeded: false,
        fallbackUsed: true,
        navigatedToTabs: false,
        itemsEnriched: 0,
        itemsCreated: 0,
        reason: fallbackReason,
        failureCategory: /timeout|timed\s*out/i.test(fallbackReason) ? 'timeout' : 'error',
        httpStatus: null,
      };
      recordExternalApiCall({
        provider: 'sefaz_sp_free',
        operation: 'extract_sefaz_sp_free',
        ok: false,
        httpStatus: null,
        latencyMs: Date.now() - sefazFreeStartedAt,
        errorMessage: fallbackReason,
      });
    }
  }

  // Fallback econômico via API Infosimples (SEFAZ / SP / NFC-e):
  // Acionado SOMENTE se for NFC-e SP (35 + modelo 65), houver token configurado (ou mock injetado)
  // e a nota continuar incompleta após a tentativa gratuita (emitente genérico/ausente ou itens
  // industrializados não pesáveis ainda sem cEAN, ou falha na consulta gratuita).
  const spNfceAccessKey44 =
    normalizeSefazSpNfceAccessKey44(fiscalAccessKey) ??
    normalizeSefazSpNfceAccessKey44(rawSefazUrl) ??
    normalizeSefazSpNfceAccessKey44(compraId);
  const infosimplesEnvSource = options?.envSource ?? process.env;
  const hasInfosimplesConfigured =
    options?.fetchInfosimples !== undefined ||
    (store instanceof FirestoreIngestPurchaseStore &&
      Boolean((infosimplesEnvSource.INFOSIMPLES_TOKEN ?? '').trim()));
  const postFreeSefazAssessment = assessPurchaseIncompletenessForInfosimples(
    {
      ...purchaseDoc,
      ...(spNfceAccessKey44 ? { chave_acesso: spNfceAccessKey44 } : {}),
    },
    rawItemsList,
  );
  const shouldInvokeInfosimplesFallback =
    skipEnrichment !== true &&
    (source === undefined || source === 'nfce' || source === 'mobile_import' || source === 'gmail') &&
    Boolean(spNfceAccessKey44) &&
    hasInfosimplesConfigured &&
    (postFreeSefazAssessment.needsInfosimplesInIngestion ||
      (Boolean(sefazHeadlessSummary?.attempted && !sefazHeadlessSummary.succeeded) &&
        postFreeSefazAssessment.isIncompleteForReprocess));

  if (shouldInvokeInfosimplesFallback && spNfceAccessKey44) {
    const infosimplesFetcher =
      options?.fetchInfosimples ??
      ((key: string, opts?: FetchInfosimplesSefazSpOptions) =>
        fetchSefazSpNfceViaInfosimples(key, opts));
    try {
      const infosimplesRes = await infosimplesFetcher(spNfceAccessKey44, {
        envSource: infosimplesEnvSource,
      });

      if (infosimplesRes.ok) {
        const merged = mergeSefazDetailedItemsIntoPurchaseItems(rawItemsList, infosimplesRes.items);
        rawItemsList = merged.items;

        let emitterUpdated = false;
        const emitter = infosimplesRes.emitter;
        if (emitter) {
          const existingStoreName = readFirstNonEmptyString(purchaseDoc, [
            'estabelecimento',
            'supermercado',
            'mercado',
          ]);
          const friendlyResolution = resolveFriendlyEmitterName({
            currentName: existingStoreName,
            nomeFantasia: emitter.nomeFantasia,
            razaoSocial: emitter.razaoSocial ?? emitter.displayName,
          });
          if (
            friendlyResolution.shouldReplaceCurrent &&
            friendlyResolution.displayName &&
            !isGenericStorePlaceholder(friendlyResolution.displayName)
          ) {
            const resolvedName =
              normalizarSupermercado(friendlyResolution.displayName) || friendlyResolution.displayName;
            purchaseDoc = {
              ...purchaseDoc,
              estabelecimento: resolvedName,
              mercado: resolvedName,
              supermercado: resolvedName,
              rede: resolvedName,
            };
            sefazEmitterAndReceiptPatch.estabelecimento = resolvedName;
            sefazEmitterAndReceiptPatch.mercado = resolvedName;
            sefazEmitterAndReceiptPatch.supermercado = resolvedName;
            sefazEmitterAndReceiptPatch.rede = resolvedName;
            emitterUpdated = true;
          }
          if (emitter.nomeFantasia) {
            purchaseDoc = { ...purchaseDoc, nome_fantasia: emitter.nomeFantasia };
            sefazEmitterAndReceiptPatch.nome_fantasia = emitter.nomeFantasia;
          }
          if (emitter.razaoSocial) {
            purchaseDoc = { ...purchaseDoc, razao_social: emitter.razaoSocial };
            sefazEmitterAndReceiptPatch.razao_social = emitter.razaoSocial;
          }
          if (emitter.cnpj && !readFirstNonEmptyString(purchaseDoc, ['cnpj_emissor', 'cnpj'])) {
            purchaseDoc = { ...purchaseDoc, cnpj_emissor: emitter.cnpj };
            sefazEmitterAndReceiptPatch.cnpj_emissor = emitter.cnpj;
          }
          if (emitter.endereco || emitter.municipio || emitter.uf) {
            const addrParts = [
              emitter.endereco,
              emitter.bairro,
              emitter.municipio && emitter.uf
                ? `${emitter.municipio}/${emitter.uf}`
                : emitter.municipio || emitter.uf,
            ].filter((part): part is string => Boolean(part));
            if (addrParts.length > 0) {
              const fullAddress = addrParts.join(' - ');
              purchaseDoc = { ...purchaseDoc, emitente_endereco: fullAddress };
              sefazEmitterAndReceiptPatch.emitente_endereco = fullAddress;
            }
          }
        }

        if (infosimplesRes.receipt) {
          if (infosimplesRes.receipt.dataEmissao) {
            if (!extractedSefazDataEmissao || !extractedSefazDhEmi || extractedSefazDhEmi.length <= 10) {
              extractedSefazDhEmi = infosimplesRes.receipt.dataEmissao;
              if (!extractedSefazDataEmissao) {
                extractedSefazDataEmissao = infosimplesRes.receipt.dataEmissao;
              }
            }
          }
          const currentPurchaseTotal = coerceNumber(
            purchaseDoc.valor_total ?? purchaseDoc.valorTotal ?? purchaseDoc.total,
          );
          if (
            infosimplesRes.receipt.valorTotal !== null &&
            infosimplesRes.receipt.valorTotal > 0 &&
            (currentPurchaseTotal === undefined ||
              currentPurchaseTotal === null ||
              currentPurchaseTotal <= 0)
          ) {
            purchaseDoc = {
              ...purchaseDoc,
              valor_total: infosimplesRes.receipt.valorTotal,
              valorTotal: infosimplesRes.receipt.valorTotal,
            };
            sefazEmitterAndReceiptPatch.valor_total = infosimplesRes.receipt.valorTotal;
            sefazEmitterAndReceiptPatch.valorTotal = infosimplesRes.receipt.valorTotal;
          }
          if (infosimplesRes.receipt.valorDescontos !== null) {
            purchaseDoc = {
              ...purchaseDoc,
              valor_descontos: infosimplesRes.receipt.valorDescontos,
            };
            sefazEmitterAndReceiptPatch.valor_descontos = infosimplesRes.receipt.valorDescontos;
          }
        }

        sefazEmitterAndReceiptPatch.sefaz_fiscal_source = 'infosimples';
        sefazEmitterAndReceiptPatch.sefaz_infosimples_enriched_at = nowIso;

        const fallbackTelemetry = {
          attempted: true,
          succeeded: true,
          itemsEnriched: merged.enrichedCount,
          itemsCreated: merged.createdFromSefazCount,
          emitterUpdated,
          code: infosimplesRes.code,
          reason: null,
        };

        if (sefazHeadlessSummary) {
          sefazHeadlessSummary = {
            ...sefazHeadlessSummary,
            succeeded: true,
            itemsEnriched: sefazHeadlessSummary.itemsEnriched + merged.enrichedCount,
            itemsCreated: sefazHeadlessSummary.itemsCreated + merged.createdFromSefazCount,
            infosimplesFallback: fallbackTelemetry,
          };
        } else {
          sefazHeadlessSummary = {
            attempted: false,
            succeeded: true,
            fallbackUsed: true,
            navigatedToTabs: false,
            itemsEnriched: merged.enrichedCount,
            itemsCreated: merged.createdFromSefazCount,
            reason: 'Enriquecido via fallback econômico Infosimples (SEFAZ-SP NFC-e).',
            failureCategory: 'none',
            httpStatus: infosimplesRes.httpStatus ?? 200,
            infosimplesFallback: fallbackTelemetry,
          };
        }
      } else {
        const fallbackTelemetry = {
          attempted: true,
          succeeded: false,
          itemsEnriched: 0,
          itemsCreated: 0,
          emitterUpdated: false,
          code: infosimplesRes.code,
          reason: infosimplesRes.error ?? infosimplesRes.codeMessage ?? infosimplesRes.skippedReason,
        };
        if (sefazHeadlessSummary) {
          sefazHeadlessSummary = {
            ...sefazHeadlessSummary,
            infosimplesFallback: fallbackTelemetry,
          };
        } else {
          sefazHeadlessSummary = {
            attempted: false,
            succeeded: false,
            fallbackUsed: true,
            navigatedToTabs: false,
            itemsEnriched: 0,
            itemsCreated: 0,
            reason: fallbackTelemetry.reason,
            failureCategory: 'error',
            httpStatus: infosimplesRes.httpStatus,
            infosimplesFallback: fallbackTelemetry,
          };
        }
      }
    } catch (err) {
      const reason =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim().slice(0, 200)
          : 'Erro inesperado no fallback Infosimples.';
      console.warn(`[ingestPurchase] Fallback gracioso Infosimples SEFAZ-SP: ${reason}`);
      const fallbackTelemetry = {
        attempted: true,
        succeeded: false,
        itemsEnriched: 0,
        itemsCreated: 0,
        emitterUpdated: false,
        code: null,
        reason,
      };
      if (sefazHeadlessSummary) {
        sefazHeadlessSummary = {
          ...sefazHeadlessSummary,
          infosimplesFallback: fallbackTelemetry,
        };
      } else {
        sefazHeadlessSummary = {
          attempted: false,
          succeeded: false,
          fallbackUsed: true,
          navigatedToTabs: false,
          itemsEnriched: 0,
          itemsCreated: 0,
          reason,
          failureCategory: 'error',
          httpStatus: null,
          infosimplesFallback: fallbackTelemetry,
        };
      }
    }
  }

  const signature = computePurchaseIngestionSignature(uid, compraId, source, rawItemsList);

  // Replay idempotente se esta exata compra já foi processada sem alterações
  if (
    purchaseDoc.core_ingestion_status === 'completed' &&
    purchaseDoc.core_ingestion_signature === signature &&
    purchaseDoc.core_ingestion_summary &&
    typeof purchaseDoc.core_ingestion_summary === 'object'
  ) {
    const cached = purchaseDoc.core_ingestion_summary as Record<string, unknown>;
    return {
      status: 200,
      body: {
        ok: true,
        uid,
        compraId,
        classifiedItemsCount: coerceNumber(cached.classifiedItemsCount) ?? 0,
        pendingCurationCount: coerceNumber(cached.pendingCurationCount) ?? 0,
        updatedPredictionsCount: coerceNumber(cached.updatedPredictionsCount) ?? 0,
        idempotentReplay: true,
      },
    };
  }

  const purchaseCnpjLimpo = normalizeCleanCnpj(
    readFirstNonEmptyString(purchaseDoc, [
      'cnpj_emissor',
      'cnpjEmissor',
      'cnpj',
      'store_cnpj',
      'emitente_cnpj',
    ]),
  );

  const candidateStoreFields = [
    'estabelecimento',
    'supermercado',
    'mercado',
    'store_name',
    'storeName',
    'market',
    'nome_fantasia',
    'razao_social',
    'emitente',
    'rede',
    'store_id',
  ];
  const rawStoreFirst = readFirstNonEmptyString(purchaseDoc, candidateStoreFields);
  const resolvedStoreFriendly = resolveFriendlyEmitterName({
    currentName: rawStoreFirst,
    nomeFantasia: readFirstNonEmptyString(purchaseDoc, ['nome_fantasia', 'nomeFantasia']) || null,
    razaoSocial: readFirstNonEmptyString(purchaseDoc, ['razao_social', 'razaoSocial', 'emitente']) || null,
  });
  let rawSupermercadoName =
    resolvedStoreFriendly.displayName && !isGenericStorePlaceholder(resolvedStoreFriendly.displayName)
      ? resolvedStoreFriendly.displayName
      : '';
  if (!rawSupermercadoName) {
    for (const field of candidateStoreFields) {
      const val = readFirstNonEmptyString(purchaseDoc, [field]);
      if (val && !isGenericStorePlaceholder(val)) {
        rawSupermercadoName = val;
        break;
      }
    }
  }
  if (!rawSupermercadoName) {
    rawSupermercadoName = rawStoreFirst;
  }
  const normalizedSupermercado = normalizarSupermercado(rawSupermercadoName);
  const supermercadoRedeSlug = normalizedSupermercado
    ? slugifySupermercadoRede(normalizedSupermercado)
    : '';
  const issuerNetworkSlug = identifyIssuerNetworkFromReceipt({
    cnpj: purchaseCnpjLimpo,
    razaoSocial: rawSupermercadoName,
    estabelecimento: normalizedSupermercado,
  });
  const originalRawStoreName =
    rawStoreFirst && !isGenericStorePlaceholder(rawStoreFirst)
      ? rawStoreFirst
      : rawSupermercadoName;
  const supermarketNormalizationPatch: Record<string, unknown> =
    normalizedSupermercado && !isGenericStorePlaceholder(normalizedSupermercado)
      ? {
          estabelecimento: normalizedSupermercado,
          mercado: normalizedSupermercado,
          supermercado: normalizedSupermercado,
          rede: normalizedSupermercado,
          ...(originalRawStoreName &&
          originalRawStoreName !== normalizedSupermercado &&
          !isGenericStorePlaceholder(originalRawStoreName)
            ? { estabelecimento_original: originalRawStoreName }
            : {}),
        }
      : {};

  // ===========================================================================
  // RESOLUÇÃO E TRAVA AAMM DA DATA REAL DE EMISSÃO DA NFC-e / NF-e
  // Prioriza sempre a data real extraída da SEFAZ/Infosimples (sobrepondo eventual
  // data do dia do upload gravada pelo app) e bloqueia fallback silencioso para
  // `today` quando o YYYY-MM divergir do AAMM (dígitos [2..6]) da chave de 44 dígitos.
  // `uploadedAt` e `createdAt` permanecem intocados e separados.
  // ===========================================================================
  const effectiveAccessKeyForDate =
    spNfceAccessKey44 ?? resolvedSefazKey ?? fiscalAccessKey ?? null;
  const sefazEmissionDatePatch: Record<string, unknown> = {};
  if (effectiveAccessKeyForDate || extractedSefazDataEmissao || extractedSefazDhEmi) {
    const emissionDateResolution = resolveValidatedNfceEmissionDate({
      extractedDataEmissao: extractedSefazDataEmissao,
      extractedDhEmi: extractedSefazDhEmi,
      existingDataEmissao: readFirstNonEmptyString(purchaseDoc, ['data_emissao', 'dataEmissao']),
      existingData: readFirstNonEmptyString(purchaseDoc, ['data', 'dataCompra', 'date']),
      existingDhEmi: readFirstNonEmptyString(purchaseDoc, ['dhEmi', 'dh_emi']),
      accessKey: effectiveAccessKeyForDate,
      now: new Date(nowIso),
      logger: { warn: (msg: string) => console.warn(`[ingestPurchase] ${msg}`) },
    });

    if (emissionDateResolution.source === 'extracted' && emissionDateResolution.dataEmissao) {
      const resolvedDhEmi = emissionDateResolution.dhEmi ?? emissionDateResolution.dataEmissao;
      purchaseDoc = {
        ...purchaseDoc,
        data: emissionDateResolution.dataEmissao,
        data_emissao: emissionDateResolution.dataEmissao,
        dhEmi: resolvedDhEmi,
        data_emissao_pendente: false,
      };
      sefazEmissionDatePatch.data = emissionDateResolution.dataEmissao;
      sefazEmissionDatePatch.data_emissao = emissionDateResolution.dataEmissao;
      sefazEmissionDatePatch.dhEmi = resolvedDhEmi;
      sefazEmissionDatePatch.data_emissao_pendente = false;
      Object.assign(sefazEmitterAndReceiptPatch, sefazEmissionDatePatch);
    } else if (emissionDateResolution.aammMismatch) {
      purchaseDoc = {
        ...purchaseDoc,
        data: null,
        data_emissao: null,
        dhEmi: null,
        data_emissao_pendente: true,
        ...(emissionDateResolution.expectedYearMonth
          ? { data_emissao_expected_ym: emissionDateResolution.expectedYearMonth }
          : {}),
      };
      sefazEmissionDatePatch.data = null;
      sefazEmissionDatePatch.data_emissao = null;
      sefazEmissionDatePatch.dhEmi = null;
      sefazEmissionDatePatch.data_emissao_pendente = true;
      if (emissionDateResolution.expectedYearMonth) {
        sefazEmissionDatePatch.data_emissao_expected_ym =
          emissionDateResolution.expectedYearMonth;
      }
      Object.assign(sefazEmitterAndReceiptPatch, sefazEmissionDatePatch);
    } else if (
      emissionDateResolution.source === 'existing' &&
      emissionDateResolution.dataEmissao
    ) {
      const resolvedDhEmi = emissionDateResolution.dhEmi ?? emissionDateResolution.dataEmissao;
      const existingDataStr = readFirstNonEmptyString(purchaseDoc, ['data']);
      const existingDataEmissaoStr = readFirstNonEmptyString(purchaseDoc, ['data_emissao']);
      const existingDhEmiStr = readFirstNonEmptyString(purchaseDoc, ['dhEmi']);
      if (
        existingDataStr !== emissionDateResolution.dataEmissao ||
        existingDataEmissaoStr !== emissionDateResolution.dataEmissao ||
        existingDhEmiStr !== resolvedDhEmi
      ) {
        purchaseDoc = {
          ...purchaseDoc,
          data: emissionDateResolution.dataEmissao,
          data_emissao: emissionDateResolution.dataEmissao,
          dhEmi: resolvedDhEmi,
        };
        sefazEmissionDatePatch.data = emissionDateResolution.dataEmissao;
        sefazEmissionDatePatch.data_emissao = emissionDateResolution.dataEmissao;
        sefazEmissionDatePatch.dhEmi = resolvedDhEmi;
        Object.assign(sefazEmitterAndReceiptPatch, sefazEmissionDatePatch);
      }
    }
  }

  // Fallback seguro de valorTotal: quando <= 0 ou ausente, soma valor líquido dos itens ou extrai vNF da urlNFCe
  const safeValorTotalResolution = resolveSafePurchaseValorTotal({
    currentTotal: purchaseDoc.valor_total ?? purchaseDoc.valorTotal ?? purchaseDoc.total,
    items: rawItemsList,
    urlNfce:
      rawSefazUrl ||
      readFirstNonEmptyString(purchaseDoc, ['urlNFCe', 'url_nfce', 'urlNfe', 'qr_url', 'sefaz_url']),
  });
  const safeValorTotalPatch: Record<string, unknown> =
    safeValorTotalResolution.value !== null && safeValorTotalResolution.source !== 'existing'
      ? {
          valor_total: safeValorTotalResolution.value,
          valorTotal: safeValorTotalResolution.value,
        }
      : {};
  if (safeValorTotalResolution.value !== null && safeValorTotalResolution.source !== 'existing') {
    purchaseDoc = {
      ...purchaseDoc,
      valor_total: safeValorTotalResolution.value,
      valorTotal: safeValorTotalResolution.value,
    };
    sefazEmitterAndReceiptPatch.valor_total = safeValorTotalResolution.value;
    sefazEmitterAndReceiptPatch.valorTotal = safeValorTotalResolution.value;
  }

  // ===========================================================================
  // PASSO 1 — REGISTRO IMEDIATO DA COMPRA (antes de resolver SKUs e classificar)
  // Limpa cabeçalhos SEFAZ preservando `descricao_original`, valida GTIN/código
  // interno e aplica trava de unidade física (`UN` vs `KG`).
  // ===========================================================================
  interface RegisteredItemInfo {
    rawItem: Record<string, unknown>;
    rawDesc: string;
    rawUnit?: string;
    quantidade?: number | null;
    ingestion: ReturnType<typeof ingestReceiptItem>;
    gtinValido: string | null;
    codigoInternoLoja: string | null;
    isWeighableBarcode: boolean;
    unidadeFisica: 'UN' | 'KG';
    assinaturaCompacta: string;
    storeAlias: string | null;
    passthrough: boolean;
  }

  const registeredItems: RegisteredItemInfo[] = [];
  const preClassificationItems: Record<string, unknown>[] = [];

  for (const rawItem of rawItemsList) {
    const rawDesc = readFirstNonEmptyString(rawItem, [
      'descricaoOriginal',
      'descricao_original',
      'descricao_raw',
      'descricao',
      'description',
      'nome',
      'name',
    ]);
    const unidadeRaw =
      readFirstNonEmptyString(rawItem, ['unidade_raw', 'unidade_comercial', 'unidade', 'unit']) ||
      undefined;
    const itemNcmRaw =
      readFirstNonEmptyString(rawItem, ['ncm', 'NCM', 'codigo_ncm']) || undefined;
    const quantidade = coerceNumber(rawItem.quantidade ?? rawItem.qty ?? rawItem.quantity);
    const codes = extractItemCodes(rawItem);

    // Descarte automático de sacolas plásticas/biodegradáveis/retornáveis de caixa
    // (impede entrada no global_products_catalog e no histórico de consumo)
    if (
      rawItem.manual_override !== true &&
      isDiscardableCheckoutBagItem({ descricao: rawDesc, ncm: itemNcmRaw })
    ) {
      continue;
    }

    const ingestion = ingestReceiptItem({
      descricao_raw: rawDesc,
      ean: codes.gtin_valido ?? undefined,
      gtin: codes.gtin_valido ?? undefined,
      ncm: itemNcmRaw,
      codigo_loja: codes.codigo_interno_loja ?? undefined,
      cnpj_emissor: purchaseCnpjLimpo ?? undefined,
      unidade_raw: unidadeRaw,
      quantidade,
      valor_unitario: coerceNumber(
        rawItem.valorUnitario ?? rawItem.valor_unitario ?? rawItem.unitPrice ?? rawItem.unit_price,
      ),
      valor_total: coerceNumber(
        rawItem.valorTotal ?? rawItem.valor_total ?? rawItem.totalPrice ?? rawItem.total_price,
      ),
    });

    const unidadeFisica = resolvePhysicalUnitLock({
      normalizedDescription: ingestion.descricao_normalizada_salva || rawDesc,
      rawUnit: unidadeRaw,
      isWeighableBarcode: codes.is_weighable_barcode,
      quantidade,
      gtin: codes.gtin_valido,
    });

    const isWeighableItem =
      !codes.gtin_valido && (unidadeFisica === 'KG' || codes.is_weighable_barcode);
    const assinaturaCompacta = isWeighableItem
      ? buildWeighableCompactSignature(ingestion.descricao_normalizada_salva || rawDesc)
      : buildAlphanumericCompactSignature(ingestion.descricao_normalizada_salva || rawDesc);
    const storeAlias = buildStoreAlias(purchaseCnpjLimpo, codes.codigo_interno_loja);

    const isPassthrough =
      rawItem.manual_override === true ||
      rawDesc.length === 0 ||
      ingestion.descartado_como_ruido;

    registeredItems.push({
      rawItem,
      rawDesc,
      rawUnit: unidadeRaw,
      quantidade,
      ingestion,
      gtinValido: codes.gtin_valido,
      codigoInternoLoja: codes.codigo_interno_loja,
      isWeighableBarcode: codes.is_weighable_barcode,
      unidadeFisica,
      assinaturaCompacta,
      storeAlias,
      passthrough: isPassthrough,
    });

    if (isPassthrough) {
      preClassificationItems.push({ ...rawItem });
    } else {
      preClassificationItems.push({
        ...rawItem,
        descricao_original: rawDesc,
        descricao_higienizada: ingestion.descricao_higienizada,
        descricao_normalizada: ingestion.descricao_normalizada_salva,
        unidade_efetiva: unidadeFisica,
        assinatura_compacta: assinaturaCompacta,
        ...(codes.gtin_valido ? { gtin_valido: codes.gtin_valido } : {}),
        ...(codes.codigo_interno_loja ? { codigo_interno_loja: codes.codigo_interno_loja } : {}),
        ...(storeAlias ? { store_alias: storeAlias } : {}),
      });
    }
  }

  // Persiste o registro imediato da compra antes da resolução de SKU e chamada à IA
  await store.updateUserPurchase(uid, compraId, {
    ...(payload.purchase ? purchaseDoc : {}),
    ...sefazEmitterAndReceiptPatch,
    ...supermarketNormalizationPatch,
    [itemsFieldName]: preClassificationItems,
    ...(fiscalAccessKey ? { chave_acesso: fiscalAccessKey } : {}),
    core_ingestion_source: source ?? 'nfce',
    core_ingestion_status: 'registered',
    core_registered_at: nowIso,
  });

  // ===========================================================================
  // PASSO 2 — CASCATA DE IDENTIDADE DE SKU (Passos A → B → C → D)
  // ===========================================================================
  let classifiedItemsCount = 0;
  let pendingCurationCount = 0;
  const updatedItems: Record<string, unknown>[] = [];
  const updatedCatalogIds = new Set<string>();
  const canonicalNodeSeeds = new Map<string, CanonicalNodeSeed>();
  const ingestedCatalogIdsForCommercial = new Set<string>();
  const cProdByCatalogId = new Map<string, string>();

  type AdoptedTaxonomySource =
    | 'catalog_manual_override'
    | 'catalog_ean_match'
    | 'store_sku_index_deterministic'
    | 'store_public_api_deterministic'
    | 'depara_deterministic';

  interface InheritedStoreMetadata {
    cleanDisplayName: string;
    brand: string | null;
    imageUrl: string | null;
    netQuantity: string | null;
    storeCategoryPath: string | null;
    storeSkuId: string | null;
    storeNetwork: StoreSkuIndexNetworkSlug | null;
  }

  type PreparedPurchaseItem =
    | { kind: 'passthrough'; rawItem: Record<string, unknown> }
    | {
        kind: 'classify';
        reg: RegisteredItemInfo;
        gtinValido: string | null;
        catalogDocId: string;
        promotedFromProvisionalDocId?: string | null;
        skuResolutionStep: SkuResolutionStep;
        canonicalIdentityKey: string;
        existingCatalog: Record<string, unknown> | null;
        catalogCommercialDesc: string;
        catalogPlausible: boolean;
        rawGpcField: string;
        isolatedGpc: string;
        storeMatch: StoreFirstLookupHit | null;
        inheritedStoreMetadata: InheritedStoreMetadata | null;
        adoptedCatalogTaxonomy: {
          categoria_macro: CategoriaMacro;
          subcategoria: string;
          produto_generico: string;
          product_type_key: string;
          product_type_label: string;
          onde_guardamos_efetivo: OndeGuardamosEfetivo;
          source: AdoptedTaxonomySource;
        } | null;
        geminiInput?: Motor2ACascadeItemInput;
      };

  const preparedItems: PreparedPurchaseItem[] = [];
  const pendingGeminiEntries: Array<{
    preparedIndex: number;
    catalogDocId: string;
    input: Motor2ACascadeItemInput;
  }> = [];
  const firstGeminiPreparedIndexByDocId = new Map<string, number>();

  // Carrega a whitelist fechada de `product_taxonomy` (incluindo `mapped_store_categories`)
  // ANTES do Passo 2 para suportar resolução determinística loja-primeiro e blindar a IA.
  const activeTaxonomyNodes: IngestTaxonomyWhitelistNode[] = store.listActiveTaxonomyNodes
    ? await store.listActiveTaxonomyNodes(1000).catch(() => [])
    : [];
  const activeTaxonomyByKey = buildActiveTaxonomyLookupMap(activeTaxonomyNodes);
  const storeCategoryTaxonomyMatcher = buildStoreCategoryTaxonomyMatcher(activeTaxonomyNodes);

  const shouldEnableLiveStoreLookup =
    skipEnrichment !== true &&
    (options?.enableLiveStoreLookup !== undefined
      ? options.enableLiveStoreLookup
      : Boolean(options?.publicStoreLookup || options?.publicStoreFetchFn) ||
        store instanceof FirestoreIngestPurchaseStore);
  const publicStoreFetchFn: FetchLike =
    options?.publicStoreFetchFn ?? ((url, init) => fetch(url, init));

  // Cache intra-cupom para evitar duplicar o mesmo SKU ou consultas externas dentro do mesmo cupom
  const intraReceiptCatalogByDocId = new Map<string, Record<string, unknown>>();
  const intraReceiptDocIdByAlias = new Map<string, string>();
  const intraReceiptDocIdByStoreAlias = new Map<string, string>();
  const intraReceiptDocIdByCompactKey = new Map<string, string>();
  const intraReceiptStoreHitByGtin = new Map<string, StoreFirstLookupHit | null>();
  const intraReceiptStoreHitByNetworkSku = new Map<string, StoreFirstLookupHit | null>();

  for (const reg of registeredItems) {
    if (reg.passthrough) {
      preparedItems.push({ kind: 'passthrough', rawItem: reg.rawItem });
      continue;
    }

    const {
      rawItem,
      rawDesc,
      ingestion,
      codigoInternoLoja,
      isWeighableBarcode,
      unidadeFisica,
      assinaturaCompacta,
      storeAlias,
    } = reg;

    let gtinValido = reg.gtinValido;
    let existingCatalog: Record<string, unknown> | null = null;
    let catalogDocId = '';
    let skuResolutionStep: SkuResolutionStep = 'step_d_new_sku';

    // PASSO A — Busca em `global_products_catalog` por `gtin_valido` (preservando zeros à esquerda)
    if (gtinValido) {
      const foundA =
        intraReceiptCatalogByDocId.get(gtinValido) ?? (await store.getCatalogProduct(gtinValido));
      if (foundA) {
        existingCatalog = foundA;
        catalogDocId = gtinValido;
        skuResolutionStep = 'step_a_gtin';
      }
    }

    // PASSO B — Sem GTIN (ex.: QR Code NFC-e) ou não achou no Passo A:
    // busca por `aliases` (`assinatura_compacta`), `store_aliases` (`${cnpj_limpo}_${codigo_interno_loja}`)
    // ou `compact_description_key`, sempre bloqueando colisão entre GTINs válidos distintos
    const hasConflictingValidGtin = (docId: string, record: Record<string, unknown>): boolean => {
      if (!gtinValido) return false;
      const existingGtin = extractStrictDeduplicationGtin({ ...record, id: docId });
      return Boolean(existingGtin && existingGtin !== gtinValido);
    };

    if (!existingCatalog) {
      if (assinaturaCompacta) {
        const intraDocId = intraReceiptDocIdByAlias.get(assinaturaCompacta);
        if (intraDocId) {
          const rec =
            intraReceiptCatalogByDocId.get(intraDocId) ??
            (await store.getCatalogProduct(intraDocId));
          if (rec && !hasConflictingValidGtin(intraDocId, rec)) {
            catalogDocId = intraDocId;
            existingCatalog = rec;
            skuResolutionStep = 'step_b_alias';
          }
        } else if (store.findCatalogProductByAlias) {
          const foundByAlias = await store.findCatalogProductByAlias(assinaturaCompacta);
          if (foundByAlias && !hasConflictingValidGtin(foundByAlias.docId, foundByAlias.record)) {
            catalogDocId = foundByAlias.docId;
            existingCatalog = foundByAlias.record;
            skuResolutionStep = 'step_b_alias';
          }
        }
      }

      if (!existingCatalog && storeAlias) {
        const intraStoreDocId = intraReceiptDocIdByStoreAlias.get(storeAlias);
        if (intraStoreDocId) {
          const rec =
            intraReceiptCatalogByDocId.get(intraStoreDocId) ??
            (await store.getCatalogProduct(intraStoreDocId));
          if (rec && !hasConflictingValidGtin(intraStoreDocId, rec)) {
            catalogDocId = intraStoreDocId;
            existingCatalog = rec;
            skuResolutionStep = 'step_b_store_alias';
          }
        } else if (store.findCatalogProductByStoreAlias) {
          const foundByStoreAlias = await store.findCatalogProductByStoreAlias(storeAlias);
          if (
            foundByStoreAlias &&
            !hasConflictingValidGtin(foundByStoreAlias.docId, foundByStoreAlias.record)
          ) {
            catalogDocId = foundByStoreAlias.docId;
            existingCatalog = foundByStoreAlias.record;
            skuResolutionStep = 'step_b_store_alias';
          }
        }
      }

      const compactDescriptionKey =
        normalizeCompactDescription(rawDesc) ||
        normalizeCompactDescription(ingestion.descricao_normalizada_salva);

      if (!existingCatalog && compactDescriptionKey) {
        let candidateMatch: { docId: string; record: Record<string, unknown> } | null = null;
        const intraCompactDocId = intraReceiptDocIdByCompactKey.get(compactDescriptionKey);
        if (intraCompactDocId) {
          const rec =
            intraReceiptCatalogByDocId.get(intraCompactDocId) ??
            (await store.getCatalogProduct(intraCompactDocId));
          if (rec) {
            candidateMatch = { docId: intraCompactDocId, record: rec };
          }
        } else if (store.findCatalogProductByCompactDescriptionKey) {
          candidateMatch = await store.findCatalogProductByCompactDescriptionKey(
            compactDescriptionKey,
            rawDesc,
          );
        }

        if (candidateMatch) {
          const existingCandidateGtin = extractStrictDeduplicationGtin({
            ...candidateMatch.record,
            id: candidateMatch.docId,
          });
          // Nunca fundir se ambos possuem GTINs válidos distintos
          const hasConflictingGtins = Boolean(
            gtinValido && existingCandidateGtin && gtinValido !== existingCandidateGtin,
          );
          if (!hasConflictingGtins) {
            catalogDocId = candidateMatch.docId;
            existingCatalog = candidateMatch.record;
            skuResolutionStep = 'step_b_alias';
          }
        }
      }
    }

    // Fase 5B: fallback legado em `supermarket_depara` removido; `store_sku_index` é a fonte única das 4 redes.

    // PASSO D — ID determinístico final (gtin_valido preservando zeros à esquerda, ou ID estável)
    let promotedFromProvisionalDocId: string | null = null;
    if (!catalogDocId) {
      const existingGtinFromMatched =
        existingCatalog
          ? validateGs1Gtin(existingCatalog.gtin).gtin_valido ??
            validateGs1Gtin(existingCatalog.ean).gtin_valido
          : null;
      gtinValido = gtinValido ?? existingGtinFromMatched;
      catalogDocId = sanitizeFirestoreDocId(
        buildDeterministicSkuDocId(gtinValido, assinaturaCompacta),
      );
    } else {
      // Se o SKU resolvido via Passo B/C já possui GTIN válido no catálogo, preserva-o
      if (!gtinValido && existingCatalog) {
        gtinValido =
          validateGs1Gtin(existingCatalog.gtin).gtin_valido ??
          validateGs1Gtin(existingCatalog.ean).gtin_valido ??
          validateGs1Gtin(catalogDocId).gtin_valido;
      }
    }

    // Promoção canônica de ID provisório `sku_*` → `<gtin>` ao descobrir GTIN GS1 válido (8/12/13/14 dígitos):
    // unifica sem duplicar documentos nem perder `clean_display_name`, `manual_override` ou taxonomia.
    const mergeProvisionalIntoCanonicalRecord = (
      provisional: Record<string, unknown> | null,
      canonical: Record<string, unknown> | null,
      targetGtin: string,
      provisionalId: string,
    ): Record<string, unknown> => {
      const mergedAliases = Array.from(
        new Set([
          ...(provisional ? readStringArrayField(provisional, 'aliases') : []),
          ...(canonical ? readStringArrayField(canonical, 'aliases') : []),
        ]),
      );
      const mergedStoreAliases = Array.from(
        new Set([
          ...(provisional ? readStringArrayField(provisional, 'store_aliases') : []),
          ...(canonical ? readStringArrayField(canonical, 'store_aliases') : []),
        ]),
      );
      return {
        ...(provisional ?? {}),
        ...(canonical ?? {}),
        id: targetGtin,
        gtin: targetGtin,
        ean: targetGtin,
        aliases: mergedAliases,
        store_aliases: mergedStoreAliases,
        ...(provisional?.clean_display_name && !canonical?.clean_display_name
          ? { clean_display_name: provisional.clean_display_name }
          : {}),
        ...(provisional?.display_name && !canonical?.display_name
          ? { display_name: provisional.display_name }
          : {}),
        ...(provisional?.manual_override === true && canonical?.manual_override !== true
          ? { manual_override: true }
          : {}),
        promoted_from_doc_id: provisionalId,
      };
    };

    if (gtinValido && catalogDocId.startsWith('sku_')) {
      promotedFromProvisionalDocId = catalogDocId;
      const canonicalDocId = sanitizeFirestoreDocId(gtinValido);
      const canonicalExisting =
        intraReceiptCatalogByDocId.get(canonicalDocId) ??
        (await store.getCatalogProduct(canonicalDocId));
      existingCatalog = mergeProvisionalIntoCanonicalRecord(
        existingCatalog,
        canonicalExisting,
        canonicalDocId,
        promotedFromProvisionalDocId,
      );
      catalogDocId = canonicalDocId;
    } else if (
      gtinValido &&
      !catalogDocId.startsWith('sku_') &&
      assinaturaCompacta &&
      store.findCatalogProductByAlias
    ) {
      const legacyProvisional = await store.findCatalogProductByAlias(assinaturaCompacta);
      if (
        legacyProvisional &&
        legacyProvisional.docId.startsWith('sku_') &&
        legacyProvisional.docId !== catalogDocId
      ) {
        const legacyGtin =
          validateGs1Gtin(legacyProvisional.record.gtin).gtin_valido ??
          validateGs1Gtin(legacyProvisional.record.ean).gtin_valido;
        if (!legacyGtin || legacyGtin === gtinValido) {
          promotedFromProvisionalDocId = legacyProvisional.docId;
          existingCatalog = mergeProvisionalIntoCanonicalRecord(
            legacyProvisional.record,
            existingCatalog,
            catalogDocId,
            promotedFromProvisionalDocId,
          );
        }
      }
    }

    // Atualiza índice intra-cupom
    const itemCompactDescriptionKey =
      normalizeCompactDescription(rawDesc) ||
      normalizeCompactDescription(ingestion.descricao_normalizada_salva);
    if (assinaturaCompacta && !intraReceiptDocIdByAlias.has(assinaturaCompacta)) {
      intraReceiptDocIdByAlias.set(assinaturaCompacta, catalogDocId);
    }
    if (storeAlias && !intraReceiptDocIdByStoreAlias.has(storeAlias)) {
      intraReceiptDocIdByStoreAlias.set(storeAlias, catalogDocId);
    }
    if (itemCompactDescriptionKey && !intraReceiptDocIdByCompactKey.has(itemCompactDescriptionKey)) {
      intraReceiptDocIdByCompactKey.set(itemCompactDescriptionKey, catalogDocId);
    }
    if (existingCatalog) {
      intraReceiptCatalogByDocId.set(catalogDocId, existingCatalog);
    }

    const canonicalIdentity = buildCanonicalIdentitySignature({
      ean: gtinValido ?? undefined,
      gtin: gtinValido ?? undefined,
      normalizedDescription: ingestion.descricao_normalizada_salva,
      rawDescription: rawDesc,
    });

    const existingCatalogRead = existingCatalog
      ? readCanonicalGlobalCatalogDoc(existingCatalog, catalogDocId)
      : null;

    const catalogCommercialDesc = existingCatalog
      ? resolveReadableCatalogDescription([
          existingCatalogRead?.clean_display_name || null,
          typeof existingCatalog.display_name === 'string' ? existingCatalog.display_name : null,
          typeof existingCatalog.descricao_comercial === 'string'
            ? existingCatalog.descricao_comercial
            : null,
          typeof existingCatalog.descricao_normalizada === 'string'
            ? existingCatalog.descricao_normalizada
            : null,
          typeof existingCatalog.nome === 'string' ? existingCatalog.nome : null,
          typeof existingCatalog.descricao === 'string' ? existingCatalog.descricao : null,
        ])
      : '';

    let catalogPlausible = false;
    if (existingCatalog && catalogCommercialDesc.length > 0) {
      const plausibility = isGlobalCatalogEntryCoherentWithReceiptItem({
        receiptDescription: ingestion.descricao_normalizada_salva || rawDesc,
        catalogDescription: catalogCommercialDesc,
        receiptUnit: unidadeFisica,
      });
      const blockedCrossLinks = detectBlockedCrossLinks(
        ingestion.descricao_normalizada_salva || rawDesc,
        {
          categoria_macro: existingCatalogRead?.category_macro || undefined,
          subcategoria: existingCatalogRead?.subcategory || undefined,
          product_type_key: existingCatalogRead?.product_type_key || undefined,
        },
      );
      catalogPlausible = plausibility.coherent && blockedCrossLinks.length === 0;
    }

    // Adota taxonomia já consolidada do catálogo (manual_override ou registro limpo sem contaminação)
    let adoptedCatalogTaxonomy: {
      categoria_macro: CategoriaMacro;
      subcategoria: string;
      produto_generico: string;
      product_type_key: string;
      product_type_label: string;
      onde_guardamos_efetivo: OndeGuardamosEfetivo;
      source:
        | 'catalog_manual_override'
        | 'catalog_ean_match'
        | 'store_sku_index_deterministic'
        | 'store_public_api_deterministic'
        | 'depara_deterministic';
    } | null = null;

    if (existingCatalog && existingCatalogRead && catalogPlausible) {
      const normalizedMacro = normalizeCategoriaMacro(existingCatalogRead.category_macro);
      const catSub = existingCatalogRead.subcategory;
      const catGeneric = sanitizeCanonicalGenericName(existingCatalogRead.produto_generico);
      const catTypeKey = existingCatalogRead.product_type_key;
      const catLoc = existingCatalogRead.storage_location;
      const isOverride = existingCatalogRead.manual_override === true;
      const contamination = isContaminatedCatalogTaxonomy({
        ...existingCatalog,
        categoria_macro: existingCatalogRead.category_macro,
        subcategoria: existingCatalogRead.subcategory,
        produto_generico: existingCatalogRead.produto_generico,
        product_type_key: existingCatalogRead.product_type_key,
        product_type_label: existingCatalogRead.product_type_label,
        onde_guardamos_efetivo: existingCatalogRead.storage_location,
      });

      const normalizedCatTypeKey = catTypeKey.trim().toLowerCase();
      const officialWhitelistNode =
        activeTaxonomyByKey.size > 0 && normalizedCatTypeKey
          ? activeTaxonomyByKey.get(normalizedCatTypeKey)
          : undefined;

      const existingIsOutOfScope =
        existingCatalog.catalog_status === 'out_of_scope' ||
        existingCatalog.excluded_from_supermarket === true;
      const existingLowConfidence =
        !isOverride &&
        isLowConfidenceFallbackSource(
          existingCatalogRead.source || existingCatalog.taxonomy_source,
          existingCatalog.classification_layer,
        );
      const rawItemNcm =
        readFirstNonEmptyString(rawItem, ['ncm', 'NCM', 'codigo_ncm']) ||
        readFirstNonEmptyString(existingCatalog, ['ncm', 'NCM']) ||
        null;
      const existingCoherentWithReceipt =
        isOverride ||
        validateSkuTaxonomyCoherence({
          description: rawDesc,
          ncm: rawItemNcm,
          productTypeKey: catTypeKey,
          categoriaMacro: normalizedMacro,
          subcategoria: catSub,
        }).coherent;

      if (
        !existingIsOutOfScope &&
        !existingLowConfidence &&
        existingCoherentWithReceipt &&
        normalizedMacro &&
        catSub &&
        !isLegacyTaxonomyValue(catSub, { treatOutrosAsLegacy: true }) &&
        catGeneric &&
        catTypeKey &&
        catLoc &&
        catLoc !== 'Outro' &&
        (isOverride
          ? !isLegacyTaxonomyValue(catTypeKey, { treatOutrosAsLegacy: true })
          : isValidCanonicalProductTypeKey(catTypeKey) &&
            !contamination.contaminated &&
            (activeTaxonomyByKey.size === 0 || Boolean(officialWhitelistNode)))
      ) {
        const officialMacro = officialWhitelistNode
          ? normalizeCategoriaMacro(officialWhitelistNode.categoria_macro)
          : null;
        if (!isOverride && officialWhitelistNode && officialMacro) {
          adoptedCatalogTaxonomy = {
            categoria_macro: officialMacro,
            subcategoria: officialWhitelistNode.subcategoria,
            produto_generico: officialWhitelistNode.produto_generico,
            product_type_key: officialWhitelistNode.product_type_key,
            product_type_label: officialWhitelistNode.produto_generico,
            onde_guardamos_efetivo:
              officialWhitelistNode.onde_guardamos_efetivo as OndeGuardamosEfetivo,
            source: 'catalog_ean_match',
          };
        } else {
          adoptedCatalogTaxonomy = {
            categoria_macro: normalizedMacro,
            subcategoria: catSub,
            produto_generico: catGeneric,
            product_type_key: catTypeKey,
            product_type_label: catGeneric,
            onde_guardamos_efetivo: catLoc as OndeGuardamosEfetivo,
            source: isOverride ? 'catalog_manual_override' : 'catalog_ean_match',
          };
        }
      }
    }

    // =========================================================================
    // PASSO 2 & 3 (TRÍADE DETERMINÍSTICA LOJA-PRIMEIRO — CUSTO ZERO DE IA)
    // Executa ANTES da IA:
    // - Com `gtin_valido`: `global_products_catalog` -> `store_sku_index` (por `gtin`) -> APIs públicas das 4 redes.
    // - Sem `gtin_valido` (pesável, hortifrúti, St. Marche ou `00000*`): `cnpj -> rede_slug` -> `store_sku_index` por `(rede_slug, cProd)` -> fallback de leitura em `supermarket_depara`.
    // - Se encontrado, herda `clean_display_name`, `brand`, `image_url`, `net_quantity` e resolve `product_type_key` via `mapped_store_categories` (`needs_curation: false`).
    // =========================================================================
    let storeMatch: StoreFirstLookupHit | null = null;
    let inheritedStoreMetadata: InheritedStoreMetadata | null = null;

    if (!adoptedCatalogTaxonomy) {
      if (gtinValido) {
        if (intraReceiptStoreHitByGtin.has(gtinValido)) {
          storeMatch = intraReceiptStoreHitByGtin.get(gtinValido) ?? null;
        } else {
          if (typeof store.lookupStoreSkuIndexByGtin === 'function') {
            const skuRecords = await store.lookupStoreSkuIndexByGtin(gtinValido).catch(() => []);
            const bestRec = pickBestStoreSkuRecord(
              skuRecords,
              issuerNetworkSlug,
              activeTaxonomyByKey,
              storeCategoryTaxonomyMatcher,
            );
            if (bestRec) {
              storeMatch = storeSkuRecordToLookupHit(bestRec);
              skuResolutionStep = 'step_store_sku_index_gtin';
            }
          }

          const hasResolvedTaxFromIndex = Boolean(
            storeMatch &&
              resolveDeterministicTaxonomyFromStoreHit(
                storeMatch,
                activeTaxonomyByKey,
                storeCategoryTaxonomyMatcher,
              ),
          );

          if (!hasResolvedTaxFromIndex && shouldEnableLiveStoreLookup) {
            const publicHit = options?.publicStoreLookup
              ? await options
                  .publicStoreLookup({
                    gtin: gtinValido,
                    preferredNetwork: issuerNetworkSlug,
                  })
                  .catch(() => null)
              : await lookupPublicRetailerByGtin({
                  gtin: gtinValido,
                  preferredNetwork: issuerNetworkSlug,
                  fetchFn: publicStoreFetchFn,
                  matcher: storeCategoryTaxonomyMatcher,
                });

            if (publicHit) {
              const publicHasTax = Boolean(
                resolveDeterministicTaxonomyFromStoreHit(
                  publicHit,
                  activeTaxonomyByKey,
                  storeCategoryTaxonomyMatcher,
                ),
              );
              if (!storeMatch || publicHasTax || !storeMatch.store_category_path) {
                storeMatch = publicHit;
                skuResolutionStep = 'step_store_public_api_gtin';
              }
              if (typeof store.upsertStoreSkuIndexRecords === 'function') {
                await store
                  .upsertStoreSkuIndexRecords([buildStoreSkuRecordFromPublicHit(publicHit, nowIso)])
                  .catch(() => {});
              }
            }
          }

          intraReceiptStoreHitByGtin.set(gtinValido, storeMatch);
        }
      } else if (isStoreSkuIndexNetwork(issuerNetworkSlug) && codigoInternoLoja) {
        const netSkuCacheKey = `${issuerNetworkSlug}::${codigoInternoLoja}`;
        if (intraReceiptStoreHitByNetworkSku.has(netSkuCacheKey)) {
          storeMatch = intraReceiptStoreHitByNetworkSku.get(netSkuCacheKey) ?? null;
        } else {
          if (typeof store.getStoreSkuIndexByNetworkAndSku === 'function') {
            let skuRec = await store
              .getStoreSkuIndexByNetworkAndSku(issuerNetworkSlug, codigoInternoLoja)
              .catch(() => null);
            if (!skuRec && /^0+\d+$/.test(codigoInternoLoja)) {
              const unpadded = codigoInternoLoja.replace(/^0+/, '');
              if (unpadded) {
                skuRec = await store
                  .getStoreSkuIndexByNetworkAndSku(issuerNetworkSlug, unpadded)
                  .catch(() => null);
              }
            }
            if (skuRec) {
              storeMatch = storeSkuRecordToLookupHit(skuRec);
              skuResolutionStep = 'step_store_sku_index_cprod';
            }
          }
          intraReceiptStoreHitByNetworkSku.set(netSkuCacheKey, storeMatch);
        }
      }

      // Passo 3 — Herança determinística a partir de `store_sku_index` / API pública
      if (storeMatch) {
        const inheritedPriceBasis =
          unidadeFisica === 'KG' || isWeighableBarcode ? 'PER_WEIGHT' : 'PER_UNIT';
        const inheritedCleanName =
          sanitizeCleanDisplayName(storeMatch.store_product_name, {
            unit: unidadeFisica,
            priceBasis: inheritedPriceBasis,
            ean: gtinValido ?? storeMatch.gtin,
          }) || storeMatch.store_product_name.trim();
        const inheritedBrand = cleanConsumerBrandName(storeMatch.brand, inheritedCleanName);
        const inheritedNetQty = deriveNetQuantityFromStoreHit(storeMatch, [
          rawDesc,
          ingestion.descricao_normalizada_salva,
        ]);

        inheritedStoreMetadata = {
          cleanDisplayName: inheritedCleanName,
          brand: inheritedBrand,
          imageUrl: storeMatch.image_url,
          netQuantity: inheritedNetQty,
          storeCategoryPath: storeMatch.store_category_path,
          storeSkuId: storeMatch.store_sku_id,
          storeNetwork: storeMatch.network,
        };

        // Se o registro da loja trouxer um GTIN GS1 válido para item não pesável, promove o SKU
        const storeValidGtin =
          !gtinValido && unidadeFisica !== 'KG' && !isWeighableBarcode
            ? validateGs1Gtin(storeMatch.gtin).gtin_valido
            : null;
        if (storeValidGtin) {
          gtinValido = storeValidGtin;
          if (catalogDocId.startsWith('sku_')) {
            promotedFromProvisionalDocId = catalogDocId;
            catalogDocId = sanitizeFirestoreDocId(storeValidGtin);
          }
        }

        const deterministicNode = resolveDeterministicTaxonomyFromStoreHit(
          storeMatch,
          activeTaxonomyByKey,
          storeCategoryTaxonomyMatcher,
        );
        if (deterministicNode) {
          const officialMacro = normalizeCategoriaMacro(deterministicNode.categoria_macro);
          const itemNcmForCheck =
            readFirstNonEmptyString(rawItem, ['ncm', 'NCM', 'codigo_ncm']) || null;
          const scopeCheck = evaluateSupermarketScopeGate({
            ncm: itemNcmForCheck,
            description: rawDesc,
            commercialName: storeMatch.store_product_name,
            cleanDisplayName: inheritedCleanName,
            categoriaMacro: officialMacro ?? deterministicNode.categoria_macro,
            subcategoria: deterministicNode.subcategoria,
            productTypeKey: deterministicNode.product_type_key,
          });
          const coherenceCheck = validateSkuTaxonomyCoherence({
            description: storeMatch.store_product_name || rawDesc,
            cleanDisplayName: inheritedCleanName,
            ncm: itemNcmForCheck,
            productTypeKey: deterministicNode.product_type_key,
            categoriaMacro: officialMacro ?? deterministicNode.categoria_macro,
            subcategoria: deterministicNode.subcategoria,
          });
          if (officialMacro && scopeCheck.in_scope && coherenceCheck.coherent) {
            adoptedCatalogTaxonomy = {
              categoria_macro: officialMacro,
              subcategoria: deterministicNode.subcategoria,
              produto_generico: deterministicNode.produto_generico,
              product_type_key: deterministicNode.product_type_key,
              product_type_label:
                deterministicNode.product_type_label || deterministicNode.produto_generico,
              onde_guardamos_efetivo:
                deterministicNode.onde_guardamos_efetivo as OndeGuardamosEfetivo,
              source:
                storeMatch.source === 'store_public_api'
                  ? 'store_public_api_deterministic'
                  : 'store_sku_index_deterministic',
            };
          }
        }
      }

      // Fase 5B: fallback legado em `supermarket_depara` removido; itens sem GTIN válido resolvem exclusivamente via `store_sku_index`.
    }

    const rawGpcField =
      readFirstNonEmptyString(rawItem, ['gpc', 'gpc_label', 'gpc_description']) ||
      inheritedStoreMetadata?.storeCategoryPath ||
      (existingCatalog
        ? readFirstNonEmptyString(existingCatalog, ['gpc_description', 'gpc_label', 'gpc'])
        : '');

    const isolatedGpc =
      readFirstNonEmptyString(rawItem, ['gpc', 'gpc_label', 'gpc_description']) ||
      (existingCatalog && catalogPlausible
        ? readFirstNonEmptyString(existingCatalog, ['gpc', 'gpc_description', 'gpc_label'])
        : '');

    let geminiInput: Motor2ACascadeItemInput | undefined;
    if (!adoptedCatalogTaxonomy) {
      const preferredClassificationDesc =
        inheritedStoreMetadata?.cleanDisplayName ||
        (gtinValido && catalogPlausible && catalogCommercialDesc.length > 0
          ? catalogCommercialDesc
          : resolveReadableCatalogDescription([rawDesc, ingestion.descricao_normalizada_salva]) ||
            rawDesc);

      geminiInput = {
        id: `${catalogDocId}__${preparedItems.length}`,
        descricao: preferredClassificationDesc,
        descricao_original: rawDesc,
        nome: preferredClassificationDesc,
        ean: gtinValido ?? null,
        marca:
          inheritedStoreMetadata?.brand ||
          readFirstNonEmptyString(rawItem, ['marca', 'brand', 'fabricante']) ||
          (existingCatalog
            ? readFirstNonEmptyString(existingCatalog, ['marca', 'brand', 'fabricante'])
            : '') ||
          null,
        tamanho:
          inheritedStoreMetadata?.netQuantity ||
          readFirstNonEmptyString(rawItem, ['tamanho', 'size', 'peso', 'volume', 'embalagem']) ||
          (existingCatalog
            ? readFirstNonEmptyString(existingCatalog, [
                'tamanho',
                'size',
                'peso',
                'volume',
                'embalagem',
              ])
            : '') ||
          null,
        ncm:
          readFirstNonEmptyString(rawItem, ['ncm', 'ncm_code']) ||
          (existingCatalog ? readFirstNonEmptyString(existingCatalog, ['ncm_code', 'ncm']) : '') ||
          null,
        // GPC isolado: usado apenas como sinal semântico interno na entrada, jamais copiado para produto_generico/key
        gpc: stripRetailerBreadcrumbForSignal(rawGpcField) || null,
        unidade_comercial: reg.rawUnit ?? null,
        unidade_efetiva: reg.unidadeFisica,
        is_weighable_barcode: reg.isWeighableBarcode,
        quantidade: reg.quantidade ?? null,
      };

      // Deduplica chamadas à IA quando o mesmo SKU inédito aparece 2x no mesmo cupom
      if (!firstGeminiPreparedIndexByDocId.has(catalogDocId)) {
        firstGeminiPreparedIndexByDocId.set(catalogDocId, preparedItems.length);
        pendingGeminiEntries.push({
          preparedIndex: preparedItems.length,
          catalogDocId,
          input: geminiInput,
        });
      }
    }

    preparedItems.push({
      kind: 'classify',
      reg,
      gtinValido,
      catalogDocId,
      promotedFromProvisionalDocId,
      skuResolutionStep,
      canonicalIdentityKey: canonicalIdentity.identityKey,
      existingCatalog,
      catalogCommercialDesc,
      catalogPlausible,
      rawGpcField,
      isolatedGpc,
      storeMatch,
      inheritedStoreMetadata,
      adoptedCatalogTaxonomy,
      geminiInput,
    });
  }

  // ===========================================================================
  // PASSO 4 — IA APENAS COMO FALLBACK ÚLTIMO (somente itens ainda sem match após Passos 2 e 3)
  // Sempre envia a whitelist fechada de nós ativos de `product_taxonomy`.
  // ===========================================================================
  const geminiResultByPreparedIndex = new Map<
    number,
    Awaited<ReturnType<typeof classifyBatchWithMotor2ACascade>>[number]['result']
  >();
  const geminiResultByDocId = new Map<
    string,
    Awaited<ReturnType<typeof classifyBatchWithMotor2ACascade>>[number]['result']
  >();

  const hasInjectedAi = Boolean(options?.curationAiSuggester || options?.curationAiBatchSuggester);

  if (pendingGeminiEntries.length > 0) {
    const blockedEmptyWhitelistInProd =
      activeTaxonomyNodes.length === 0 &&
      !hasInjectedAi &&
      store instanceof FirestoreIngestPurchaseStore;
    if (blockedEmptyWhitelistInProd) {
      console.warn(
        '[ingestPurchase] Whitelist product_taxonomy vazia; fallback IA bloqueado para preservar taxonomia fechada.',
      );
    }

    const existingProductTypeKeys =
      activeTaxonomyNodes.length > 0
        ? activeTaxonomyNodes.map((node) => node.product_type_key)
        : store.listExistingProductTypeKeys
          ? await store.listExistingProductTypeKeys(500).catch(() => [])
          : [];

    const batchResults = await classifyBatchWithMotor2ACascade(
      pendingGeminiEntries.map((entry) => entry.input),
      {
        enableAi: !blockedEmptyWhitelistInProd && options?.enableAiFallback !== false,
        aiSuggester: options?.curationAiSuggester,
        aiBatchSuggester: options?.curationAiBatchSuggester,
        existingProductTypeKeys,
        activeTaxonomyNodes,
        enforceActiveWhitelist: activeTaxonomyNodes.length > 0,
        concurrency: CURATION_GEMINI_DEFAULT_CONCURRENCY,
        aiDelayMs: hasInjectedAi ? 0 : 80,
      },
    );

    for (let i = 0; i < pendingGeminiEntries.length; i += 1) {
      const pendingEntry = pendingGeminiEntries[i]!;
      const batchEntry = batchResults[i];
      if (batchEntry) {
        geminiResultByPreparedIndex.set(pendingEntry.preparedIndex, batchEntry.result);
        geminiResultByDocId.set(pendingEntry.catalogDocId, batchEntry.result);
      }
    }
  }

  // Passo 3B — Garante geração de `clean_display_name` via `gemini-3.5-flash-lite` apenas para itens
  // já resolvidos no catálogo legado que ainda não possuem `clean_display_name` nem herança de loja.
  const generatedCleanNameByDocId = new Map<string, string>();
  const cleanNameGenerator =
    options?.cleanDisplayNameGenerator ??
    (options?.enableAiFallback !== false && !hasInjectedAi
      ? (inp: {
          descricao: string;
          unidade?: 'UN' | 'KG' | string | null;
          priceBasis?: string | null;
          ean?: string | null;
          marca?: string | null;
          tamanho?: string | null;
        }) => generateCleanDisplayNameWithGemini(inp)
      : undefined);

  if (cleanNameGenerator) {
    const pendingCleanNameTasks: Array<{
      catalogDocId: string;
      input: {
        descricao: string;
        unidade: 'UN' | 'KG';
        priceBasis: string;
        ean: string | null;
        marca: string | null;
        tamanho: string | null;
      };
    }> = [];
    const seenCleanDocIds = new Set<string>();

    for (const entry of preparedItems) {
      if (entry.kind !== 'classify' || !entry.adoptedCatalogTaxonomy) continue;
      if (entry.inheritedStoreMetadata?.cleanDisplayName) continue;
      if (seenCleanDocIds.has(entry.catalogDocId)) continue;
      const existingClean =
        entry.existingCatalog && entry.catalogPlausible
          ? sanitizeCleanDisplayName(entry.existingCatalog.clean_display_name, {
              unit: entry.reg.unidadeFisica,
              priceBasis:
                typeof entry.existingCatalog.price_basis === 'string'
                  ? entry.existingCatalog.price_basis
                  : entry.reg.unidadeFisica === 'KG'
                    ? 'PER_WEIGHT'
                    : 'PER_UNIT',
              ean: entry.gtinValido,
            })
          : '';
      if (existingClean) continue;
      if (!entry.reg.rawDesc || isNumericOnlyOrGtinText(entry.reg.rawDesc)) continue;

      seenCleanDocIds.add(entry.catalogDocId);
      pendingCleanNameTasks.push({
        catalogDocId: entry.catalogDocId,
        input: {
          descricao: entry.reg.rawDesc,
          unidade: entry.reg.unidadeFisica,
          priceBasis:
            typeof entry.existingCatalog?.price_basis === 'string'
              ? entry.existingCatalog.price_basis
              : entry.reg.unidadeFisica === 'KG'
                ? 'PER_WEIGHT'
                : 'PER_UNIT',
          ean: entry.gtinValido,
          marca:
            readFirstNonEmptyString(entry.reg.rawItem, ['marca', 'brand', 'fabricante']) ||
            (entry.existingCatalog
              ? readFirstNonEmptyString(entry.existingCatalog, ['marca', 'brand', 'fabricante'])
              : '') ||
            null,
          tamanho:
            readFirstNonEmptyString(entry.reg.rawItem, ['tamanho', 'size', 'peso', 'volume']) ||
            (entry.existingCatalog
              ? readFirstNonEmptyString(entry.existingCatalog, ['tamanho', 'size', 'peso', 'volume'])
              : '') ||
            null,
        },
      });
    }

    for (let start = 0; start < pendingCleanNameTasks.length; start += CURATION_GEMINI_DEFAULT_CONCURRENCY) {
      const wave = pendingCleanNameTasks.slice(start, start + CURATION_GEMINI_DEFAULT_CONCURRENCY);
      const settled = await Promise.allSettled(
        wave.map(async (task) => {
          const generated = await cleanNameGenerator(task.input);
          const sanitized = sanitizeCleanDisplayName(generated, {
            unit: task.input.unidade,
            priceBasis: task.input.priceBasis,
            ean: task.input.ean,
            sourceTexts: [task.input.descricao, task.input.tamanho],
          });
          return { catalogDocId: task.catalogDocId, cleanName: sanitized };
        }),
      );
      for (const outcome of settled) {
        if (outcome.status === 'fulfilled' && outcome.value.cleanName) {
          generatedCleanNameByDocId.set(outcome.value.catalogDocId, outcome.value.cleanName);
        }
      }
    }
  }

  // ===========================================================================
  // PASSO 4 — CONSOLIDAÇÃO EM `global_products_catalog` (1 SKU = 1 DOC) E CUPOM
  // ===========================================================================
  for (let idx = 0; idx < preparedItems.length; idx += 1) {
    const entry = preparedItems[idx]!;
    if (entry.kind === 'passthrough') {
      updatedItems.push({ ...entry.rawItem });
      continue;
    }

    const { reg } = entry;
    const compactDescriptionKey =
      normalizeCompactDescription(reg.rawDesc) ||
      normalizeCompactDescription(reg.ingestion.descricao_normalizada_salva);
    const newAliases = Array.from(
      new Set(
        [
          reg.assinaturaCompacta,
          compactDescriptionKey ? compactDescriptionKey.toLowerCase() : '',
        ].filter(Boolean),
      ),
    );
    const newStoreAliases = reg.storeAlias ? [reg.storeAlias] : [];

    let finalTaxonomy: {
      categoria_macro: CategoriaMacroOrPending;
      subcategoria: string;
      produto_generico: string;
      product_type_key: string;
      product_type_label: string;
      onde_guardamos_efetivo: OndeGuardamosOrPending;
      clean_display_name?: string;
      needs_curation: boolean;
      source: string;
      layer:
        | Motor2AClassificationLayer
        | 'catalog_manual_override'
        | 'catalog_ean_match'
        | 'layer0_store_deterministic';
    };

    const existingCatalogCleanName =
      entry.existingCatalog && entry.catalogPlausible
        ? sanitizeCleanDisplayName(entry.existingCatalog.clean_display_name, {
            unit: reg.unidadeFisica,
            priceBasis:
              typeof entry.existingCatalog.price_basis === 'string'
                ? entry.existingCatalog.price_basis
                : reg.unidadeFisica === 'KG'
                  ? 'PER_WEIGHT'
                  : 'PER_UNIT',
            ean: entry.gtinValido,
          })
        : '';

    let resolvedCleanDisplayName =
      entry.inheritedStoreMetadata?.cleanDisplayName || existingCatalogCleanName;
    let resolvedEffectivePriceBasis =
      typeof entry.existingCatalog?.price_basis === 'string'
        ? entry.existingCatalog.price_basis
        : reg.unidadeFisica === 'KG'
          ? 'PER_WEIGHT'
          : 'PER_UNIT';

    const isCatalogExistingAdoption = Boolean(
      entry.adoptedCatalogTaxonomy &&
        (entry.adoptedCatalogTaxonomy.source === 'catalog_manual_override' ||
          entry.adoptedCatalogTaxonomy.source === 'catalog_ean_match'),
    );

    if (isCatalogExistingAdoption && entry.adoptedCatalogTaxonomy) {
      const adoptedCleanName =
        existingCatalogCleanName || generatedCleanNameByDocId.get(entry.catalogDocId) || '';
      if (adoptedCleanName) {
        resolvedCleanDisplayName = adoptedCleanName;
      }

      finalTaxonomy = {
        categoria_macro: entry.adoptedCatalogTaxonomy.categoria_macro,
        subcategoria: entry.adoptedCatalogTaxonomy.subcategoria,
        produto_generico: entry.adoptedCatalogTaxonomy.produto_generico,
        product_type_key: entry.adoptedCatalogTaxonomy.product_type_key,
        product_type_label: entry.adoptedCatalogTaxonomy.product_type_label,
        onde_guardamos_efetivo: entry.adoptedCatalogTaxonomy.onde_guardamos_efetivo,
        ...(adoptedCleanName ? { clean_display_name: adoptedCleanName } : {}),
        needs_curation: false,
        source: entry.adoptedCatalogTaxonomy.source,
        layer:
          entry.adoptedCatalogTaxonomy.source === 'catalog_manual_override'
            ? 'catalog_manual_override'
            : 'catalog_ean_match',
      };

      // Aprende novos `aliases` / `store_aliases` / `compact_description_key` e `clean_display_name`
      // no SKU existente (Passos A, B ou C) sem nunca alterar taxonomia nem sobrescrever `manual_override: true`
      if (entry.existingCatalog && entry.catalogPlausible) {
        const existingAliases = readStringArrayField(entry.existingCatalog, 'aliases');
        const existingStoreAliases = readStringArrayField(entry.existingCatalog, 'store_aliases');
        const existingCompactKey =
          typeof entry.existingCatalog.compact_description_key === 'string'
            ? entry.existingCatalog.compact_description_key
            : '';
        const existingCatalogValidGtin =
          validateGs1Gtin(entry.existingCatalog.gtin).gtin_valido ??
          validateGs1Gtin(entry.existingCatalog.ean).gtin_valido ??
          null;
        const learnedSefazGtin =
          entry.gtinValido && !existingCatalogValidGtin ? entry.gtinValido : null;
        const generatedNewCleanName =
          !existingCatalogCleanName && Boolean(adoptedCleanName) ? adoptedCleanName : '';
        const needsPromotionPersist = Boolean(
          entry.promotedFromProvisionalDocId &&
            entry.promotedFromProvisionalDocId !== entry.catalogDocId,
        );
        const needsAliasLearn =
          needsPromotionPersist ||
          newAliases.some((a) => !existingAliases.includes(a)) ||
          newStoreAliases.some((sa) => !existingStoreAliases.includes(sa)) ||
          Boolean(compactDescriptionKey && !existingCompactKey) ||
          Boolean(learnedSefazGtin) ||
          Boolean(generatedNewCleanName);

        if (needsAliasLearn) {
          const promotedPayload: Record<string, unknown> = needsPromotionPersist
            ? {
                ...entry.existingCatalog,
                id: entry.catalogDocId,
                gtin: entry.gtinValido ?? entry.existingCatalog.gtin ?? null,
                ean: entry.gtinValido ?? entry.existingCatalog.ean ?? null,
                gtin_source: 'sefaz',
                promoted_from_doc_id: entry.promotedFromProvisionalDocId,
                canonical_identity_key: entry.canonicalIdentityKey,
                categoria_macro: finalTaxonomy.categoria_macro,
                subcategoria: finalTaxonomy.subcategoria,
                produto_generico: finalTaxonomy.produto_generico,
                product_type_key: finalTaxonomy.product_type_key,
                product_type_label: finalTaxonomy.product_type_label,
                onde_guardamos_efetivo: finalTaxonomy.onde_guardamos_efetivo,
                comodo: finalTaxonomy.onde_guardamos_efetivo,
                ...(adoptedCleanName ? { clean_display_name: adoptedCleanName } : {}),
                aliases: newAliases,
                store_aliases: newStoreAliases,
                ...(compactDescriptionKey ? { compact_description_key: compactDescriptionKey } : {}),
                ...(reg.codigoInternoLoja ? { codigo_interno_loja: reg.codigoInternoLoja } : {}),
                updated_at: nowIso,
                last_seen_at: nowIso,
              }
            : {
                aliases: newAliases,
                store_aliases: newStoreAliases,
                ...(compactDescriptionKey ? { compact_description_key: compactDescriptionKey } : {}),
                ...(reg.codigoInternoLoja ? { codigo_interno_loja: reg.codigoInternoLoja } : {}),
                ...(learnedSefazGtin
                  ? {
                      gtin: learnedSefazGtin,
                      ean: learnedSefazGtin,
                      gtin_source: 'sefaz',
                    }
                  : {}),
                ...(generatedNewCleanName
                  ? {
                      clean_display_name: generatedNewCleanName,
                      ...(entry.existingCatalog.manual_override !== true &&
                      !entry.existingCatalog.commercial_name
                        ? { display_name: generatedNewCleanName }
                        : {}),
                    }
                  : {}),
                last_seen_at: nowIso,
              };

          await store.upsertCatalogProductPreservingOverride(entry.catalogDocId, promotedPayload);
          if (needsPromotionPersist) {
            updatedCatalogIds.add(entry.catalogDocId);
            if (store.deleteCatalogProduct && entry.promotedFromProvisionalDocId) {
              await store.deleteCatalogProduct(entry.promotedFromProvisionalDocId).catch(() => {});
            }
          }
        }
      }
    } else {
      if (entry.adoptedCatalogTaxonomy) {
        const deterministicCleanName =
          entry.inheritedStoreMetadata?.cleanDisplayName || existingCatalogCleanName || '';
        if (deterministicCleanName) {
          resolvedCleanDisplayName = deterministicCleanName;
        }
        finalTaxonomy = {
          categoria_macro: entry.adoptedCatalogTaxonomy.categoria_macro,
          subcategoria: entry.adoptedCatalogTaxonomy.subcategoria,
          produto_generico: entry.adoptedCatalogTaxonomy.produto_generico,
          product_type_key: entry.adoptedCatalogTaxonomy.product_type_key,
          product_type_label: entry.adoptedCatalogTaxonomy.product_type_label,
          onde_guardamos_efetivo: entry.adoptedCatalogTaxonomy.onde_guardamos_efetivo,
          ...(deterministicCleanName ? { clean_display_name: deterministicCleanName } : {}),
          needs_curation: false,
          source: entry.adoptedCatalogTaxonomy.source,
          layer: 'layer0_store_deterministic',
        };
      } else {
        const cascadeResult =
          geminiResultByPreparedIndex.get(idx) ?? geminiResultByDocId.get(entry.catalogDocId);
        finalTaxonomy = cascadeResult
          ? {
              categoria_macro: cascadeResult.categoria_macro,
              subcategoria: cascadeResult.subcategoria,
              produto_generico: cascadeResult.produto_generico,
              product_type_key: cascadeResult.product_type_key,
              product_type_label: cascadeResult.produto_generico,
              onde_guardamos_efetivo: cascadeResult.onde_guardamos_efetivo,
              ...(cascadeResult.clean_display_name
                ? { clean_display_name: cascadeResult.clean_display_name }
                : entry.inheritedStoreMetadata?.cleanDisplayName
                  ? { clean_display_name: entry.inheritedStoreMetadata.cleanDisplayName }
                  : {}),
              needs_curation: cascadeResult.needs_curation,
              source: cascadeResult.taxonomy_source,
              layer: cascadeResult.layer,
            }
          : {
              categoria_macro: '',
              subcategoria: '',
              produto_generico: '',
              product_type_key: '',
              product_type_label: '',
              onde_guardamos_efetivo: '',
              ...(entry.inheritedStoreMetadata?.cleanDisplayName
                ? { clean_display_name: entry.inheritedStoreMetadata.cleanDisplayName }
                : {}),
              needs_curation: true,
              source: 'motor2a_layer3_pending_curation',
              layer: 'layer3_human_curation',
            };
      }

      // Trava final de blindagem da whitelist ativa de `product_taxonomy`:
      // nenhum caminho sem `manual_override` pode gravar um `product_type_key` fora dos nós ativos.
      if (
        activeTaxonomyByKey.size > 0 &&
        finalTaxonomy.product_type_key
      ) {
        const officialNode = activeTaxonomyByKey.get(
          finalTaxonomy.product_type_key.trim().toLowerCase(),
        );
        const officialMacro = officialNode
          ? normalizeCategoriaMacro(officialNode.categoria_macro)
          : null;
        if (officialNode && officialMacro) {
          finalTaxonomy = {
            ...finalTaxonomy,
            categoria_macro: officialMacro,
            subcategoria: officialNode.subcategoria,
            produto_generico: officialNode.produto_generico,
            product_type_key: officialNode.product_type_key,
            product_type_label: officialNode.produto_generico,
            onde_guardamos_efetivo: officialNode.onde_guardamos_efetivo as OndeGuardamosEfetivo,
          };
        } else {
          finalTaxonomy = {
            ...finalTaxonomy,
            categoria_macro: '',
            subcategoria: '',
            produto_generico: '',
            product_type_key: '',
            product_type_label: '',
            onde_guardamos_efetivo: '',
            needs_curation: true,
            source: 'motor2a_layer3_whitelist_guard',
            layer: 'layer3_human_curation',
          };
        }
      }

      // Registra ou atualiza no global_products_catalog (sempre preservando manual_override: true,
      // gpc isolado e bloqueando GTIN/número puro em `descricao`).
      // Se o catálogo existente era incoerente (ex.: EAN reciclado/envenenado com manual_override),
      // não contamina o catálogo existente com o alias deste cupom.
      const shouldUpsertCatalog =
        !entry.existingCatalog ||
        (entry.existingCatalog.manual_override !== true && entry.catalogPlausible);

      if (shouldUpsertCatalog) {
        const readableDesc = resolveReadableCatalogDescription([
          entry.catalogPlausible ? entry.catalogCommercialDesc : null,
          reg.ingestion.descricao_normalizada_salva,
          reg.rawDesc,
        ]);

        const taxDimensionalProfile =
          finalTaxonomy.product_type_key && store.getTaxonomyDimensionalProfile
            ? await store
                .getTaxonomyDimensionalProfile(finalTaxonomy.product_type_key)
                .catch(() => null)
            : null;
        const derivedDim = deriveDimensionalFieldsFromTaxonomy(taxDimensionalProfile);
        const conceptualDim = resolveConceptualPriceBasis({
          rawUnit: reg.rawUnit ?? reg.unidadeFisica,
          gtin: entry.gtinValido ?? (reg.isWeighableBarcode ? reg.codigoInternoLoja : null),
          isWeighableBarcode: reg.isWeighableBarcode,
          texts: [
            entry.catalogPlausible ? entry.catalogCommercialDesc : null,
            finalTaxonomy.clean_display_name,
            existingCatalogCleanName,
            readableDesc,
            reg.rawDesc,
          ],
          taxonomyDimensionalProfile: derivedDim
            ? { price_basis: derivedDim.price_basis, unit: derivedDim.unidade_efetiva }
            : taxDimensionalProfile,
          quantidade: reg.quantidade ?? null,
        });
        resolvedEffectivePriceBasis = conceptualDim.price_basis;
        const effectiveUnitForClean = conceptualDim.unidade_efetiva;
        const inheritedMeta = entry.inheritedStoreMetadata;
        const sanitizedCleanName = sanitizeCleanDisplayName(
          inheritedMeta?.cleanDisplayName ||
            finalTaxonomy.clean_display_name ||
            existingCatalogCleanName,
          {
            unit: effectiveUnitForClean,
            priceBasis: resolvedEffectivePriceBasis,
            ean: entry.gtinValido,
            sourceTexts: [
              inheritedMeta?.cleanDisplayName ?? null,
              reg.rawDesc,
              readableDesc,
              entry.catalogPlausible ? entry.catalogCommercialDesc : null,
              typeof entry.existingCatalog?.commercial_name === 'string'
                ? entry.existingCatalog.commercial_name
                : null,
            ],
          },
        );
        if (sanitizedCleanName) {
          resolvedCleanDisplayName = sanitizedCleanName;
        }
        const isWeighableItem = conceptualDim.is_weighable;
        const existingOfficialCommercial =
          !isWeighableItem &&
          entry.catalogPlausible &&
          typeof entry.existingCatalog?.commercial_name === 'string' &&
          entry.existingCatalog.commercial_name.trim().length > 0
            ? entry.existingCatalog.commercial_name.trim()
            : '';
        const inheritedCommercialName =
          !isWeighableItem && entry.storeMatch?.store_product_name
            ? entry.storeMatch.store_product_name.trim()
            : '';
        const catalogDisplayName =
          existingOfficialCommercial ||
          inheritedCommercialName ||
          resolvedCleanDisplayName ||
          readableDesc;

        const normalizedTamanho =
          inheritedMeta?.netQuantity ||
          extractNormalizedPackageSize([
            inheritedMeta?.cleanDisplayName ?? null,
            entry.catalogPlausible ? entry.catalogCommercialDesc : null,
            resolvedCleanDisplayName,
            readableDesc,
            reg.rawDesc,
          ]);

        const itemNcmValue = readFirstNonEmptyString(reg.rawItem, ['ncm', 'NCM', 'codigo_ncm']);
        const itemCestValue = readFirstNonEmptyString(reg.rawItem, ['cest', 'CEST']);
        const itemCfopValue = readFirstNonEmptyString(reg.rawItem, ['cfop', 'CFOP']);
        const itemVProd = coerceNumber(reg.rawItem.vProd ?? reg.rawItem.valorTotal ?? reg.rawItem.valor_total);
        const itemVDesc = coerceNumber(reg.rawItem.vDesc ?? reg.rawItem.valorDesconto) ?? 0;
        const itemPrecoLiquido = coerceNumber(reg.rawItem.preco_liquido ?? reg.rawItem.valorLiquido);
        const itemPrecoUnitLiquido = coerceNumber(reg.rawItem.preco_unitario_liquido);

        const bazarGate = isDurableBazarItem({
          ncm: itemNcmValue || null,
          description: reg.rawDesc,
          commercialName: existingOfficialCommercial || null,
          cleanDisplayName: resolvedCleanDisplayName || null,
          productTypeKey: finalTaxonomy.product_type_key,
        });
        const isDurableBazar = bazarGate.is_bazar;
        if (isDurableBazar) {
          finalTaxonomy = {
            ...finalTaxonomy,
            categoria_macro: 'Casa e utilidades',
            subcategoria: 'Utilidades Domésticas',
            produto_generico: 'Bazar / Utilidades Duráveis',
            product_type_key: BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY,
            product_type_label: 'Bazar / Utilidades Duráveis',
            onde_guardamos_efetivo: 'Despensa/Armário',
            needs_curation: false,
            source: 'durable_bazar_deterministic_gate',
            layer: 'layer0_store_deterministic',
          };
        }

        const scopeGate = isDurableBazar
          ? {
              in_scope: true,
              catalog_status: null,
              excluded_from_supermarket: false,
              needs_review: false,
              reason_code: null,
              reason: null,
            }
          : evaluateSupermarketScopeGate({
              ncm: itemNcmValue || null,
              description: reg.rawDesc,
              commercialName: existingOfficialCommercial || null,
              cleanDisplayName: resolvedCleanDisplayName || null,
              categoriaMacro: finalTaxonomy.categoria_macro,
              subcategoria: finalTaxonomy.subcategoria,
              productTypeKey: finalTaxonomy.product_type_key,
            });
        const isOutOfScope = !scopeGate.in_scope;
        const isBundle = isMultiProductBundle({
          descricao_original: reg.rawDesc,
          descricao: readableDesc,
          clean_display_name: resolvedCleanDisplayName,
          commercial_name: existingOfficialCommercial || null,
        });
        const taxonomyCoherent =
          isDurableBazar ||
          (!isOutOfScope &&
            Boolean(finalTaxonomy.product_type_key) &&
            !isLowConfidenceFallbackSource(finalTaxonomy.source, finalTaxonomy.layer) &&
            validateSkuTaxonomyCoherence({
              description: reg.rawDesc,
              cleanDisplayName: resolvedCleanDisplayName || null,
              ncm: itemNcmValue || null,
              productTypeKey: finalTaxonomy.product_type_key,
              categoriaMacro: finalTaxonomy.categoria_macro,
              subcategoria: finalTaxonomy.subcategoria,
            }).coherent);

        if (isOutOfScope || (!taxonomyCoherent && finalTaxonomy.product_type_key)) {
          finalTaxonomy = {
            ...finalTaxonomy,
            categoria_macro: '',
            subcategoria: '',
            produto_generico: '',
            product_type_key: '',
            product_type_label: '',
            onde_guardamos_efetivo: '',
            needs_curation: !isOutOfScope,
            source: isOutOfScope ? 'out_of_scope_gate' : 'coherence_gate_pending_curation',
            layer: 'layer3_human_curation',
          };
        }

        const effectiveCatalogStatus = isOutOfScope
          ? 'out_of_scope'
          : finalTaxonomy.needs_curation || !finalTaxonomy.product_type_key
            ? 'pending'
            : 'ready';

        const catalogPatch: Record<string, unknown> = {
          id: entry.catalogDocId,
          gtin: entry.gtinValido ?? null,
          doc_key_type: entry.gtinValido ? 'gtin' : 'generic',
          clean_display_name:
            resolvedCleanDisplayName ||
            catalogDisplayName ||
            inheritedCommercialName ||
            readableDesc ||
            reg.ingestion.descricao_normalizada_salva ||
            reg.rawDesc,
          brand: inheritedMeta?.brand ?? null,
          product_type_key: finalTaxonomy.product_type_key,
          category_macro: finalTaxonomy.categoria_macro,
          subcategory: finalTaxonomy.subcategoria,
          storage_location: finalTaxonomy.onde_guardamos_efetivo,
          ...(isDurableBazar ? { quotable: false, non_recurring: true } : {}),
          net_quantity: inheritedMeta?.netQuantity ?? normalizedTamanho ?? null,
          measurement_unit:
            entry.storeMatch?.measurement_unit ??
            conceptualDim.unidade_efetiva ??
            reg.rawUnit ??
            null,
          unit_multiplier: entry.storeMatch?.unit_multiplier ?? null,
          image_url: inheritedMeta?.imageUrl ?? null,
          source: finalTaxonomy.source || source || 'nfce',
          manual_override: false,
          needs_curation: isOutOfScope || isDurableBazar ? false : finalTaxonomy.needs_curation,
          confidence_score:
            finalTaxonomy.source === 'store_sku_index_deterministic' ||
            finalTaxonomy.source === 'store_public_api_deterministic' ||
            finalTaxonomy.source === 'catalog_ean_match' ||
            finalTaxonomy.source === 'depara_deterministic' ||
            isDurableBazar
              ? 0.95
              : finalTaxonomy.needs_curation
                ? 0.4
                : 0.8,
          created_at: nowIso,
          updated_at: nowIso,
        };
        const upsertRes = await store.upsertCatalogProductPreservingOverride(
          entry.catalogDocId,
          catalogPatch,
        );
        if (
          entry.promotedFromProvisionalDocId &&
          entry.promotedFromProvisionalDocId !== entry.catalogDocId &&
          store.deleteCatalogProduct
        ) {
          await store.deleteCatalogProduct(entry.promotedFromProvisionalDocId).catch(() => {});
        }
        if (
          (upsertRes.action === 'created' || upsertRes.action === 'updated') &&
          !finalTaxonomy.needs_curation
        ) {
          updatedCatalogIds.add(entry.catalogDocId);
        }
      } else if (finalTaxonomy.clean_display_name && !resolvedCleanDisplayName) {
        resolvedCleanDisplayName = sanitizeCleanDisplayName(finalTaxonomy.clean_display_name, {
          unit: reg.unidadeFisica,
          priceBasis: resolvedEffectivePriceBasis,
          ean: entry.gtinValido,
        });
      }
    }

    if (entry.catalogDocId) {
      ingestedCatalogIdsForCommercial.add(entry.catalogDocId);
      if (reg.codigoInternoLoja) {
        cProdByCatalogId.set(entry.catalogDocId, reg.codigoInternoLoja);
      }
    }

    classifiedItemsCount += 1;
    if (finalTaxonomy.needs_curation) {
      pendingCurationCount += 1;
    } else if (
      finalTaxonomy.product_type_key &&
      isValidCanonicalProductTypeKey(finalTaxonomy.product_type_key)
    ) {
      const normalizedKey = finalTaxonomy.product_type_key.trim().toLowerCase();
      if (!canonicalNodeSeeds.has(normalizedKey)) {
        canonicalNodeSeeds.set(normalizedKey, {
          product_type_key: normalizedKey,
          produto_generico: finalTaxonomy.produto_generico,
          product_type_label: finalTaxonomy.product_type_label || finalTaxonomy.produto_generico,
          categoria_macro: finalTaxonomy.categoria_macro,
          subcategoria: finalTaxonomy.subcategoria,
          onde_guardamos_efetivo: finalTaxonomy.onde_guardamos_efetivo,
          gpc: entry.rawGpcField || null,
        });
      }
    }

    // Fase 5B: escrita legada em `supermarket_depara` removida; `store_sku_index` concentra os vínculos das 4 redes.

    const itemIsWeighable =
      reg.unidadeFisica === 'KG' ||
      resolvedEffectivePriceBasis.toUpperCase() === 'PER_WEIGHT';
    const itemOfficialCommercial =
      !itemIsWeighable &&
      entry.catalogPlausible &&
      typeof entry.existingCatalog?.commercial_name === 'string' &&
      entry.existingCatalog.commercial_name.trim().length > 0
        ? entry.existingCatalog.commercial_name.trim()
        : '';
    const itemDisplayName =
      itemOfficialCommercial || resolvedCleanDisplayName || undefined;

    // Preserva campos fiscais originais e garante que GTIN/EAN inválidos ou de balança
    // (prefixo 2) fiquem apenas em `codigo_interno_loja`, nunca em `gtin`/`ean`.
    updatedItems.push({
      ...reg.rawItem,
      ...(entry.isolatedGpc ? { gpc: entry.isolatedGpc } : {}),
      gtin: entry.gtinValido ?? null,
      ean: entry.gtinValido ?? null,
      descricao_original: reg.rawDesc,
      ...(resolvedCleanDisplayName ? { clean_display_name: resolvedCleanDisplayName } : {}),
      ...(itemDisplayName ? { display_name: itemDisplayName } : {}),
      ...(entry.inheritedStoreMetadata?.brand ? { brand: entry.inheritedStoreMetadata.brand } : {}),
      ...(entry.inheritedStoreMetadata?.imageUrl
        ? { image_url: entry.inheritedStoreMetadata.imageUrl }
        : {}),
      ...(entry.inheritedStoreMetadata?.netQuantity
        ? { net_quantity: entry.inheritedStoreMetadata.netQuantity }
        : {}),
      ...(entry.inheritedStoreMetadata?.storeCategoryPath
        ? { store_category_path: entry.inheritedStoreMetadata.storeCategoryPath }
        : {}),
      unidade_efetiva: reg.unidadeFisica,
      assinatura_compacta: reg.assinaturaCompacta,
      catalog_doc_id: entry.catalogDocId,
      catalog_id: entry.catalogDocId,
      sku_resolution_step: entry.skuResolutionStep,
      ...(entry.gtinValido ? { gtin_valido: entry.gtinValido } : {}),
      ...(reg.codigoInternoLoja ? { codigo_interno_loja: reg.codigoInternoLoja } : {}),
      ...(reg.storeAlias ? { store_alias: reg.storeAlias } : {}),
      categoria_macro: finalTaxonomy.categoria_macro,
      subcategoria: finalTaxonomy.subcategoria,
      produto_generico: finalTaxonomy.produto_generico,
      product_type_key: finalTaxonomy.product_type_key,
      product_type_label: finalTaxonomy.product_type_label,
      onde_guardamos_efetivo: finalTaxonomy.onde_guardamos_efetivo,
      needs_curation: finalTaxonomy.needs_curation,
      taxonomy_source: finalTaxonomy.source,
      classification_layer: finalTaxonomy.layer,
      classified_at: nowIso,
    });
  }

  // Atualiza a compra no Firestore preservando dados fiscais originais
  await store.updateUserPurchase(uid, compraId, {
    ...supermarketNormalizationPatch,
    ...sefazEmissionDatePatch,
    ...safeValorTotalPatch,
    ...(purchaseCnpjLimpo ? { cnpj_emissor: purchaseCnpjLimpo } : {}),
    [itemsFieldName]: updatedItems,
    ...(fiscalAccessKey ? { chave_acesso: fiscalAccessKey } : {}),
    core_ingestion_source: source ?? 'nfce',
    core_ingested_at: nowIso,
  });

  // Match automático 1-para-1 NF × Cotação (`audit_shopping_sessions`, >= 75% em 0..7 dias)
  let quoteMatchResult: ReceiptQuoteMatchResult | undefined;
  const effectiveQuoteMatchStore: ReceiptQuoteMatchStore | null =
    options?.quoteMatchStore ??
    (store instanceof FirestoreIngestPurchaseStore ? new FirestoreReceiptQuoteMatchStore() : null);

  if (effectiveQuoteMatchStore && updatedItems.length > 0) {
    try {
      const mergedPurchaseForMatch: Record<string, unknown> = {
        ...purchaseDoc,
        ...supermarketNormalizationPatch,
        ...safeValorTotalPatch,
        [itemsFieldName]: updatedItems,
      };
      quoteMatchResult = await matchAndLinkReceiptWithQuote(
        {
          uid,
          compraId,
          purchaseDoc: mergedPurchaseForMatch,
          purchaseItemsOverride: updatedItems,
          nowIso,
        },
        { store: effectiveQuoteMatchStore },
      );
    } catch {
      // Não-bloqueante: falha secundária no match de cotação nunca interrompe a ingestão da NF
    }
  }

  // Dispara o Motor 3.0 para recalcular imediatamente as previsões do usuário (modo real, preservando manual_override)
  const recompraRepo = store.getRecompraRepository(uid);
  const reprocessIdempotencyKey = sanitizeFirestoreDocId(
    `ingest_${uid}_${compraId}_${signature}`,
  );
  const reprocessResult = await runReprocessPipeline(
    {
      dry_run: false,
      limit: 500,
      idempotency_key: reprocessIdempotencyKey,
      reference_date: nowIso,
    },
    { repo: recompraRepo },
  );

  const updatedPredictionsCount = reprocessResult.summary.preferences_updated;

  // Propaga alterações reais do global_products_catalog para os demais usuários afetados
  let propagationSummary: CatalogPropagationSummary | undefined;
  const changedCatalogIds = Array.from(updatedCatalogIds);
  const shouldPropagate =
    changedCatalogIds.length > 0 &&
    (options?.propagationStore !== undefined || store instanceof FirestoreIngestPurchaseStore);

  if (shouldPropagate) {
    try {
      propagationSummary = await propagateCatalogChangesToUsers({
        catalogIds: changedCatalogIds,
        // Em produção (sem store de teste explícito), limita a propagação síncrona ao `uid` da nota
        // evitando varredura O(N²) de todos os usuários a cada cupom de um lote; a fila Zero-Touch
        // consolida enriquecimento + deduplicação + recálculo integral sem perder consistência.
        ...(options?.propagationStore === undefined ? { uids: [uid] } : {}),
        dryRun: false,
        store: options?.propagationStore,
        referenceDate: nowIso,
      });
    } catch {
      // Falha na propagação secundária não interrompe a ingestão já confirmada da compra
    }
  }

  // Enfileira job durável Zero-Touch ANTES do HTTP 200 (com coalescência/debounce por `uid`)
  // para blindar contra CPU throttling pós-200 no Cloud Run e eliminar tempestade de recálculos em lotes.
  const seedsToEnrich = Array.from(canonicalNodeSeeds.values());
  const commercialCatalogIds = Array.from(ingestedCatalogIdsForCommercial);
  let zeroTouchJobId: string | undefined;
  const effectiveQueueStore: ZeroTouchQueueStore | null =
    options?.zeroTouchQueueStore ??
    (store instanceof FirestoreIngestPurchaseStore ? new FirestoreZeroTouchQueueStore() : null);

  if (effectiveQueueStore) {
    try {
      const queuedJob = await effectiveQueueStore.enqueueOrCoalesceJob({
        uid,
        triggerSource: 'ingest_purchase',
        dirtyCatalogIds: commercialCatalogIds,
        issuerNetwork: issuerNetworkSlug,
        cProdByCatalogId,
        canonicalNodeSeeds: seedsToEnrich,
        needsCommercialEnrich: skipEnrichment !== true && commercialCatalogIds.length > 0,
        needsDeduplication: commercialCatalogIds.length > 0,
        needsPropagation: commercialCatalogIds.length > 0,
        needsRecalculate: true,
      });
      zeroTouchJobId = queuedJob.id;
    } catch {
      // Falha no enfileiramento secundário nunca cancela a compra já confirmada
    }
  }

  // Grava marca de conclusão idempotente na compra
  await store.updateUserPurchase(uid, compraId, {
    core_ingestion_status: 'completed',
    core_ingestion_signature: signature,
    core_ingestion_summary: {
      classifiedItemsCount,
      pendingCurationCount,
      updatedPredictionsCount,
      reprocessRunId: reprocessResult.run_id,
      ...(zeroTouchJobId ? { zeroTouchJobId } : {}),
      ...(propagationSummary
        ? {
            propagationUsersSynced: propagationSummary.users_synced,
            propagationItemsUpdated: propagationSummary.expanded_items_updated,
            propagationCyclesRecalculated: propagationSummary.cycles_recalculated,
          }
        : {}),
      ...(quoteMatchResult && quoteMatchResult.status === 'linked'
        ? {
            linkedQuoteId: quoteMatchResult.linked_quote_id,
            quoteMatchRate: quoteMatchResult.quote_match_rate,
          }
        : {}),
    },
    core_ingested_at: nowIso,
  });

  // Fluxo inline de compatibilidade para callbacks de teste explícitos ou quando não há fila durável ativa
  const hasExplicitInlineCallbacks =
    options?.autoEnrichCanonicalNodes !== undefined ||
    options?.enrichReceiptCatalogCommercial !== undefined ||
    options?.onRealtimePipelineComplete !== undefined ||
    options?.pipelineStore !== undefined ||
    options?.taxonomyAutoEnrichDeps !== undefined ||
    options?.catalogCommercialEnricherDeps !== undefined;

  const shouldRunCanonicalAutoEnrich =
    seedsToEnrich.length > 0 &&
    (options?.autoEnrichCanonicalNodes !== undefined ||
      options?.taxonomyAutoEnrichDeps !== undefined);
  const shouldRunCommercialEnrich =
    skipEnrichment !== true &&
    commercialCatalogIds.length > 0 &&
    (options?.enrichReceiptCatalogCommercial !== undefined ||
      options?.catalogCommercialEnricherDeps !== undefined);
  const shouldLogRealtimeRun =
    options?.pipelineStore !== undefined ||
    (hasExplicitInlineCallbacks && store instanceof FirestoreIngestPurchaseStore);

  if (
    !zeroTouchJobId &&
    (shouldRunCanonicalAutoEnrich || shouldRunCommercialEnrich || shouldLogRealtimeRun)
  ) {
    const realtimeStartedAtIso = nowIso;
    void (async () => {
      let canonicalNodesEnriched = 0;
      let catalogItemsEvaluated = commercialCatalogIds.length;
      let eansRecovered = 0;
      let commercialEnriched = 0;
      let realtimeError: string | null = null;

      try {
        // 1) Auto-enriquecimento dos nós canônicos incompletos (antes da checagem PER_WEIGHT)
        if (shouldRunCanonicalAutoEnrich) {
          if (options?.autoEnrichCanonicalNodes) {
            const res = await Promise.resolve(options.autoEnrichCanonicalNodes(seedsToEnrich));
            if (res && typeof res === 'object') {
              const obj = res as { enriched?: unknown; enriched_count?: unknown };
              if (typeof obj.enriched === 'number') canonicalNodesEnriched = obj.enriched;
              else if (typeof obj.enriched_count === 'number')
                canonicalNodesEnriched = obj.enriched_count;
              else canonicalNodesEnriched = seedsToEnrich.length;
            } else {
              canonicalNodesEnriched = seedsToEnrich.length;
            }
          } else {
            const res = await triggerAsyncCanonicalNodesEnrichment(
              seedsToEnrich,
              options?.taxonomyAutoEnrichDeps,
            );
            canonicalNodesEnriched = res?.enriched ?? 0;
          }
        }

        // 2) Recuperação de EAN via rede emissora + trava rígida + enriquecimento comercial
        if (shouldRunCommercialEnrich) {
          if (options?.enrichReceiptCatalogCommercial) {
            const res = await Promise.resolve(
              options.enrichReceiptCatalogCommercial({
                catalogIds: commercialCatalogIds,
                issuerNetwork: issuerNetworkSlug,
                cProdByCatalogId,
              }),
            );
            if (res && typeof res === 'object') {
              const typed = res as Partial<CatalogCommercialBatchSummary>;
              if (typeof typed.total_processed === 'number') {
                catalogItemsEvaluated = typed.total_processed;
              }
              if (typeof typed.eans_recovered === 'number') {
                eansRecovered = typed.eans_recovered;
              }
              if (typeof typed.enriched_commercial === 'number') {
                commercialEnriched = typed.enriched_commercial;
              }
            }
          } else {
            const res = await triggerAsyncReceiptCommercialEnrichment(
              {
                catalogIds: commercialCatalogIds,
                issuerNetwork: issuerNetworkSlug,
                cProdByCatalogId,
              },
              options?.catalogCommercialEnricherDeps,
            );
            if (res) {
              catalogItemsEvaluated = res.total_processed;
              eansRecovered = res.eans_recovered;
              commercialEnriched = res.enriched_commercial;
            }
          }
        }
      } catch (err) {
        realtimeError =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim().slice(0, 220)
            : 'Erro no pós-processamento em tempo real da NF-e.';
      }

      // 3) Grava execução em `pipeline_runs` com `trigger: "nfe_realtime"`
      if (shouldLogRealtimeRun) {
        try {
          const run = await recordRealtimeNfePipelineRun(
            {
              uid,
              compraId,
              issuerNetwork: issuerNetworkSlug,
              classifiedItemsCount,
              pendingCurationCount,
              canonicalNodesEnriched,
              catalogItemsEvaluated,
              eansRecovered,
              commercialEnriched,
              startedAtIso: realtimeStartedAtIso,
              error: realtimeError,
            },
            { pipelineStore: options?.pipelineStore },
          );
          options?.onRealtimePipelineComplete?.(run);
        } catch {
          // Não-bloqueante: nunca falha a ingestão já confirmada
        }
      }
    })();
  }

  return {
    status: 200,
    body: {
      ok: true,
      uid,
      compraId,
      classifiedItemsCount,
      pendingCurationCount,
      updatedPredictionsCount,
      idempotentReplay: false,
      ...(propagationSummary ? { propagation: propagationSummary } : {}),
      ...(zeroTouchJobId ? { zeroTouchJobId } : {}),
      ...(sefazHeadlessSummary ? { sefazHeadless: sefazHeadlessSummary } : {}),
      ...(quoteMatchResult
        ? {
            quoteMatch: {
              status: quoteMatchResult.status,
              linked_quote_id: quoteMatchResult.linked_quote_id,
              quote_match_rate: quoteMatchResult.quote_match_rate,
              matched_items_count: quoteMatchResult.matched_items_count,
              quoted_items_count: quoteMatchResult.quoted_items_count,
            },
          }
        : {}),
    },
  };
}

/**
 * Handler HTTP protegido e idempotente para `POST /api/v1/ingest-purchase`.
 */
export function createIngestPurchaseHandler(deps?: IngestPurchaseHandlerDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    applyIngestPurchaseCorsHeaders(req, res, deps?.allowedOrigins);

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    const auth = verifyRequiredBearerToken(req, deps?.apiToken);
    if (!auth.ok) {
      res.status(auth.status ?? 401).json({
        ok: false,
        error: {
          code: auth.code ?? 'UNAUTHORIZED',
          message: auth.message ?? 'Não autorizado.',
        },
      });
      return;
    }

    const parsed = IngestPurchasePayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Payload inválido para POST /api/v1/ingest-purchase.',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.') || 'body',
            message: issue.message,
          })),
        },
      });
      return;
    }

    try {
      const store = deps?.getStore ? deps.getStore() : new FirestoreIngestPurchaseStore();
      const result = await executeIngestPurchase(parsed.data, store, {
        curationAiSuggester: deps?.curationAiSuggester,
        curationAiBatchSuggester: deps?.curationAiBatchSuggester,
        enableAiFallback: deps?.enableAiFallback,
        publicStoreLookup: deps?.publicStoreLookup,
        publicStoreFetchFn: deps?.publicStoreFetchFn,
        enableLiveStoreLookup: deps?.enableLiveStoreLookup,
        propagationStore: deps?.propagationStore,
        autoEnrichCanonicalNodes: deps?.autoEnrichCanonicalNodes,
        taxonomyAutoEnrichDeps: deps?.taxonomyAutoEnrichDeps,
        enrichReceiptCatalogCommercial: deps?.enrichReceiptCatalogCommercial,
        catalogCommercialEnricherDeps: deps?.catalogCommercialEnricherDeps,
        pipelineStore: deps?.pipelineStore,
        onRealtimePipelineComplete: deps?.onRealtimePipelineComplete,
        extractSefazHeadless: deps?.extractSefazHeadless,
        fetchInfosimples: deps?.fetchInfosimples,
        envSource: deps?.envSource,
        cleanDisplayNameGenerator: deps?.cleanDisplayNameGenerator,
        zeroTouchQueueStore: deps?.zeroTouchQueueStore,
        quoteMatchStore: deps?.quoteMatchStore,
      });

      if (result.status === 404) {
        res.status(404).json({
          ok: false,
          error: result.error,
        });
        return;
      }

      res.status(200).json(result.body);
    } catch (error) {
      const isBadInput = error instanceof RangeError;
      res.status(isBadInput ? 400 : 500).json({
        ok: false,
        error: {
          code: isBadInput ? 'INVALID_IDENTIFIER' : 'INGEST_PURCHASE_ERROR',
          message: isBadInput
            ? error.message
            : 'Erro interno ao processar ingestão da compra.',
        },
      });
    }
  };
}

export const ingestPurchaseHandler = createIngestPurchaseHandler();
