import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  getActiveNetworkSlugs,
  getRetailNetworkMetadata,
  normalizeOptionalRetailNetworkSlug,
} from '../config/retailNetworks.ts';
import { lookupBluesoftEan } from '../engines/bluesoftEnrichment.ts';
import {
  detectMisclassifiedPerWeightSku,
  isEanLookupInCooldown,
  isRetailerNetworkBrandContaminatedForTitle,
  isSkuWeighableOrBulk,
  normalizeBrand,
} from '../engines/catalogSanitization.ts';
import {
  evaluateSupermarketScopeGate,
  hasDishwasherMachineOrSolidSignal,
  hasManualLiquidSinkDetergentSignal,
  isDishwasherMachineTaxonomyKey,
  isLiquidSinkDetergentTaxonomyKey,
  validateSkuTaxonomyCoherence,
  validateStoreLookupSemanticCoherence,
} from '../engines/catalogQualityGates.ts';
import {
  CURATION_GEMINI_MODEL,
  executeWithConfiguredGeminiClient,
  extractErrorHttpStatus,
} from '../engines/curationAiSuggester.ts';
import {
  normalizeCleanCnpj,
  normalizarSupermercado,
  resolveConceptualPriceBasis,
  stripDiacritics,
  validateGs1Gtin,
} from '../engines/ingestion.ts';
import {
  deriveDimensionalFieldsFromTaxonomy,
  evaluateExistingEnrichmentAuditPlausibility,
  evaluateStoreEanRecoveryPlausibility,
  expandFiscalReceiptText,
  extractNormalizedPackageSize,
  isGlobalCatalogEntryCoherentWithReceiptItem,
  isOpenFoodFactsCandidateCompatibleWithReceipt,
  type StoreEanRecoveryPlausibilityResult,
} from '../engines/skuPlausibility.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import { serializeCanonicalGlobalCatalogPatch } from '../engines/globalCatalogSchema.ts';
import {
  assertAllowedRetailerEndpointUrl,
  DEFAULT_NETWORK_SLUGS,
  detectRetailerSlugFromText,
  GLOBAL_PRODUCTS_CATALOG_COLLECTION,
  type FetchLike,
  type KnownNetworkSlug,
} from './storeCategoryTreeService.ts';
export type { FetchLike };
import {
  PRODUCT_TAXONOMY_COLLECTION,
  type ProductTaxonomyNodeDoc as ProductTaxonomyCommercialDoc,
} from './taxonomyCommercialEnricher.ts';
import {
  recordExternalApiCacheHitSaved,
  recordExternalApiCall,
} from './apiTelemetryService.ts';
import {
  BoundedMemoryCache,
  InFlightCoalescer,
  resilientRetailFetch,
  sanitizeUrlForDiagnostics,
  type ResilientFetchLike,
} from './retailHttpClient.ts';

export const OPEN_FOOD_FACTS_PRODUCT_API_BASE = 'https://world.openfoodfacts.org/api/v2/product';
export const OPEN_FOOD_FACTS_SEARCH_API_URL = 'https://br.openfoodfacts.org/cgi/search.pl';
export const BLUESOFT_SANDBOX_CACHE_COLLECTION = 'bluesoft_cosmos_sandbox';
export const OPEN_FOOD_FACTS_USER_AGENT = 'RecompraCore/1.0';
export const OPEN_FOOD_FACTS_BATCH_DELAY_MS = 1_200;
export const STORE_LOOKUP_TIMEOUT_MS = 12_000;
export const STORE_LOOKUP_TRANSIENT_RETRY_BACKOFFS_MS: ReadonlyArray<number> = [400];

export type IssuerNetworkSlug = KnownNetworkSlug | 'externa';
export type GtinSource = 'sefaz' | 'store_lookup' | 'none';
export type CommercialEnrichmentSource =
  | 'store_catalog'
  | 'bluesoft_cosmos'
  | 'open_food_facts'
  | 'none';

const FOOD_AND_BEVERAGE_MACROS = new Set<string>([
  'hortifruti',
  'carnes e peixes',
  'carnes, aves e pescados',
  'frios e laticinios',
  'padaria e confeitaria',
  'padaria e matinais',
  'mercearia',
  'despensa e mercearia',
  'bebidas',
  'bebidas alcoolicas',
  'congelados',
  'congelados e pratos prontos',
  'alimentos',
]);

/** Prefixos de raiz CNPJ (8 primeiros dígitos) conhecidos das 4 redes conectadas */
const KNOWN_NETWORK_CNPJ_ROOTS: ReadonlyArray<{ root: string; slug: KnownNetworkSlug }> = [
  // Companhia Brasileira de Distribuição (Pão de Açúcar)
  { root: '47508411', slug: 'paodeacucar' },
  // Mambo / Supermercados Mambo
  { root: '61585865', slug: 'mambo' },
  { root: '54730684', slug: 'mambo' },
  // St. Marche (Empório Santa Maria / Marche)
  { root: '05528196', slug: 'stmarche' },
  { root: '07222749', slug: 'stmarche' },
  // Hortifruti Natural da Terra
  { root: '03069232', slug: 'naturaldaterra' },
  { root: '04804945', slug: 'naturaldaterra' },
  { root: '00231565', slug: 'naturaldaterra' },
];

const LIVE_RETAIL_CACHE_POSITIVE_TTL_MS = 10 * 60 * 1000;
const LIVE_RETAIL_CACHE_NEGATIVE_TTL_MS = 5 * 60 * 1000;

interface LiveRetailLookupRuntime {
  cache: BoundedMemoryCache<StoreCatalogCandidate[]>;
  coalescer: InFlightCoalescer<{ candidates: StoreCatalogCandidate[]; hadTransientError: boolean }>;
}

const defaultLiveRetailRuntime: LiveRetailLookupRuntime = {
  cache: new BoundedMemoryCache<StoreCatalogCandidate[]>(500),
  coalescer: new InFlightCoalescer<{ candidates: StoreCatalogCandidate[]; hadTransientError: boolean }>(),
};

const customFetchLiveRetailRuntimes = new WeakMap<FetchLike, LiveRetailLookupRuntime>();

function getLiveRetailRuntime(fetchFn: FetchLike): LiveRetailLookupRuntime {
  if (fetchFn === globalThis.fetch) return defaultLiveRetailRuntime;
  let runtime = customFetchLiveRetailRuntimes.get(fetchFn);
  if (!runtime) {
    runtime = {
      cache: new BoundedMemoryCache<StoreCatalogCandidate[]>(128),
      coalescer: new InFlightCoalescer<{ candidates: StoreCatalogCandidate[]; hadTransientError: boolean }>(),
    };
    customFetchLiveRetailRuntimes.set(fetchFn, runtime);
  }
  return runtime;
}

export function resetCatalogLiveLookupCacheForTests(): void {
  defaultLiveRetailRuntime.cache.clear();
  defaultLiveRetailRuntime.coalescer.clear();
}

export interface StoreCatalogCandidate {
  rede_slug: KnownNetworkSlug;
  gtin: string | null;
  sku?: string | null;
  name: string;
  brand: string | null;
  image_url: string | null;
  store_category_path: string | null;
  effective_price?: number | null;
  regular_price?: number | null;
  available?: boolean;
  source_url?: string | null;
  net_quantity_value?: number | null;
  net_quantity_unit?: string | null;
  origin: 'cache' | 'live_api';
}

export interface OpenFoodFactsProductInfo {
  found: boolean;
  http_status: number;
  commercial_name: string | null;
  brand: string | null;
  image_url: string | null;
  quantity?: string | null;
}

export interface BluesoftCommercialFallbackInfo {
  found: boolean;
  commercial_name: string | null;
  brand: string | null;
  image_url: string | null;
  quantity?: string | null;
}

export interface CatalogCommercialItemOutcome {
  catalog_id: string;
  descricao: string;
  status:
    | 'enriched'
    | 'weighable_skipped'
    | 'manual_preserved'
    | 'already_complete'
    | 'no_match';
  gtin_before: string | null;
  gtin_after: string | null;
  gtin_source: GtinSource;
  enrichment_source: CommercialEnrichmentSource;
  issuer_network: IssuerNetworkSlug;
  matched_network?: KnownNetworkSlug;
  plausibility?: StoreEanRecoveryPlausibilityResult;
  off_guard_rejected?: boolean;
  ean_collision_blocked?: boolean;
}

export interface CatalogCommercialBatchSummary {
  ok: true;
  total_scanned: number;
  total_eligible: number;
  total_processed: number;
  eans_recovered: number;
  enriched_commercial: number;
  store_catalog_enriched: number;
  bluesoft_cosmos_enriched?: number;
  open_food_facts_enriched: number;
  off_rejected_by_guard?: number;
  ean_collisions_blocked?: number;
  dimensional_fields_filled?: number;
  weighable_skipped: number;
  manual_preserved: number;
  already_complete_skipped: number;
  no_match_count: number;
  remaining_eligible: number;
  next_offset?: number;
  done?: boolean;
  outcomes: CatalogCommercialItemOutcome[];
}

export interface StoreEanIndexLookupHit {
  ean: string;
  network: 'mambo' | 'naturaldaterra' | 'paodeacucar';
  store_sku_id: string;
  product_id: string;
  store_product_name: string;
  updated_at: string;
}

export interface CatalogCommercialEnricherStore {
  listCatalogDocs(limit?: number): Promise<Array<Record<string, unknown> & { id: string }>>;
  getCatalogDoc(docId: string): Promise<(Record<string, unknown> & { id: string }) | null>;
  patchCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void>;
  listTaxonomyDocs(limit?: number): Promise<ProductTaxonomyCommercialDoc[]>;
  listMarketPriceCacheDocs(limit?: number): Promise<Array<Record<string, unknown> & { id: string }>>;
  listDeparaDocs(limit?: number): Promise<Array<Record<string, unknown> & { id: string }>>;
  listSandboxDocs?(limit?: number): Promise<Array<Record<string, unknown> & { id: string }>>;
  lookupStoreEanIndexByEans?(
    eans: ReadonlyArray<string>,
  ): Promise<
    Map<string, Partial<Record<'mambo' | 'naturaldaterra' | 'paodeacucar', StoreEanIndexLookupHit>>>
  >;
  upsertMarketPriceCacheCandidate?(
    candidate: StoreCatalogCandidate,
    context: { productTypeKey?: string | null; nowIso: string },
  ): Promise<void>;
}

export interface CommercialMatchAiVerifyInput {
  fiscalDescription: string;
  expandedFiscalDescription: string;
  canonicalName?: string | null;
  categoriaMacro?: string | null;
  subcategoria?: string | null;
  candidateName: string;
  candidateBrand?: string | null;
  candidateCategory?: string | null;
  candidateGtin?: string | null;
}

export interface CommercialMatchAiVerifyResult {
  same_product: boolean;
  reason: string;
  model: string;
}

export type CommercialMatchAiVerifyFn = (
  input: CommercialMatchAiVerifyInput,
) => Promise<CommercialMatchAiVerifyResult>;

export type ResetCommercialEnrichmentMode = 'clear' | 'clear_and_revalidate' | 'audit_existing';

export interface AuditClearedItem {
  catalog_id: string;
  descricao: string;
  commercial_name: string | null;
  gtin_before: string | null;
  gtin_erased: boolean;
  reason: string;
  lock_triggered?: string;
}

export interface AuditContradictionItem {
  catalog_id: string;
  descricao: string;
  commercial_name: string | null;
  clean_display_name: string | null;
  product_type_key: string | null;
  price_basis: string | null;
  unidade_efetiva: string | null;
  codes: string[];
  reason: string;
}

export interface ResetCommercialEnrichmentResult {
  ok: true;
  mode: ResetCommercialEnrichmentMode;
  sku_id?: string;
  cleared?: boolean;
  gtin_erased?: boolean;
  gtin_preserved_sefaz?: boolean;
  outcome?: CatalogCommercialItemOutcome | null;
  updated_doc?: Record<string, unknown> & { id: string };
  total_audited?: number;
  kept_count?: number;
  cleared_count?: number;
  manual_skipped?: number;
  cleared_items?: AuditClearedItem[];
  contradiction_flagged_count?: number;
  contradiction_items?: AuditContradictionItem[];
}

export interface CatalogCommercialEnricherDeps {
  store?: CatalogCommercialEnricherStore;
  fetchFn?: FetchLike;
  openFoodFactsDelayMs?: number;
  storeLookupConcurrency?: number;
  storeLookupJitterMs?: number;
  enableLiveStoreLookup?: boolean;
  enableAiVerification?: boolean;
  aiVerifyMatchFn?: CommercialMatchAiVerifyFn;
  bluesoftLookupFn?: (params: {
    ean: string;
    fetchFn: FetchLike;
  }) => Promise<BluesoftCommercialFallbackInfo>;
  nowFn?: () => Date;
  storeSearchFn?: (params: {
    redeSlug: KnownNetworkSlug;
    queries: string[];
    cProd?: string | null;
    gtin?: string | null;
  }) => Promise<StoreCatalogCandidate[]>;
}

const AI_VERIFY_TIMEOUT_MS = 12_000;

/**
 * Regra F — Validação semântica final com `gemini-3.5-flash-lite` para candidatos
 * com confiança intermediária (0.70–0.88). Usa o executor autenticado compartilhado
 * do Gemini API (`executeWithConfiguredGeminiClient`, com `vertexai: false` em modo padrão
 * e fallback automático para Gemini Developer API se `aiplatform.googleapis.com` retornar 403).
 * Fail-closed em caso de dúvida ou erro.
 */
export async function verifyCommercialProductMatchWithGemini(
  input: CommercialMatchAiVerifyInput,
  options?: {
    envSource?: NodeJS.ProcessEnv;
  },
): Promise<CommercialMatchAiVerifyResult> {
  const prompt = [
    'Você é um auditor rigoroso de catálogo de supermercado no Brasil.',
    'Determine se o ITEM FISCAL (cupom NFC-e) e o CANDIDATO DE VITRINE representam EXATAMENTE o mesmo produto comercial.',
    'Regras estritas para retornar same_product = true:',
    '1. Mesmo tipo de produto, identidade conceitual e estado físico/conservação (ex.: queijo in natura/fatiado refrigerado != pão de queijo/massa congelada; bebida composta/solúvel != pó puro para coar; óleo de uma matriz vegetal != óleo de outra matriz vegetal; desodorante != sabonete; sabão em pó != líquido/refil).',
    '2. Mesma marca (quando aplicável — marcas diferentes jamais são o mesmo produto comercial).',
    '3. Mesmo sabor/variante/restrição dietética (ex.: zero/diet/sem álcool != tradicional).',
    '4. Mesmo peso/volume (tolerância máxima 10%) e mesma contagem de unidades.',
    'Na menor dúvida, responda same_product = false.',
    '',
    `ITEM FISCAL ORIGINAL: ${input.fiscalDescription}`,
    `ITEM FISCAL EXPANDIDO: ${input.expandedFiscalDescription}`,
    input.canonicalName ? `NÓ CANÔNICO: ${input.canonicalName}` : '',
    input.categoriaMacro ? `CATEGORIA MACRO: ${input.categoriaMacro}` : '',
    input.subcategoria ? `SUBCATEGORIA: ${input.subcategoria}` : '',
    `CANDIDATO VITRINE: ${input.candidateName}`,
    input.candidateBrand ? `MARCA CANDIDATO: ${input.candidateBrand}` : '',
    input.candidateCategory ? `CATEGORIA CANDIDATO: ${input.candidateCategory}` : '',
    input.candidateGtin ? `GTIN CANDIDATO: ${input.candidateGtin}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const geminiStartedAt = Date.now();
  try {
    const execution = await executeWithConfiguredGeminiClient(
      async (client) => {
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        try {
          const responsePromise = client.models.generateContent({
            model: CURATION_GEMINI_MODEL,
            contents: prompt,
            config: {
              temperature: 0,
              thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  same_product: {
                    type: Type.BOOLEAN,
                    description:
                      'true somente se item fiscal e candidato representarem exatamente o mesmo produto comercial.',
                  },
                  reason: {
                    type: Type.STRING,
                    description: 'Justificativa curta em português (até 140 caracteres).',
                  },
                },
                required: ['same_product', 'reason'],
              },
            },
          });

          const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => reject(new Error('timeout')), AI_VERIFY_TIMEOUT_MS);
          });

          return await Promise.race([responsePromise, timeoutPromise]);
        } finally {
          if (timeoutId) clearTimeout(timeoutId);
        }
      },
      { envSource: options?.envSource },
    );

    if (!execution.configured) {
      return {
        same_product: false,
        reason: 'Gemini não configurado para validação semântica intermediária (fail-closed).',
        model: CURATION_GEMINI_MODEL,
      };
    }

    recordExternalApiCall({
      provider: 'gemini_ai',
      operation: 'semantic_verify_store_candidate',
      ok: true,
      httpStatus: 200,
      latencyMs: Date.now() - geminiStartedAt,
    });
    const text = (execution.value.text ?? '').trim();
    const parsed = JSON.parse(text) as { same_product?: unknown; reason?: unknown };
    const sameProduct = parsed.same_product === true;
    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim().length > 0
        ? parsed.reason.trim().slice(0, 200)
        : sameProduct
          ? 'Validado semanticamente pelo Gemini.'
          : 'Rejeitado semanticamente pelo Gemini.';
    return {
      same_product: sameProduct,
      reason,
      model: CURATION_GEMINI_MODEL,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'erro desconhecido';
    const detectedStatus =
      extractErrorHttpStatus(err) ?? (/429|quota|rate/i.test(errMsg) ? 429 : null);
    recordExternalApiCall({
      provider: 'gemini_ai',
      operation: 'semantic_verify_store_candidate',
      ok: false,
      httpStatus: detectedStatus,
      latencyMs: Date.now() - geminiStartedAt,
      errorMessage: errMsg,
    });
    return {
      same_product: false,
      reason: `Falha na validação semântica Gemini (fail-closed): ${errMsg}`,
      model: CURATION_GEMINI_MODEL,
    };
  }
}

function readStr(doc: Record<string, unknown> | null | undefined, keys: ReadonlyArray<string>): string {
  if (!doc) return '';
  for (const key of keys) {
    const val = doc[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function sanitizeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Remove sufixos societários genéricos (LTDA, S/A, Ind. e Com., etc.) e converte placeholders
 * genéricos de ausência de marca ("não identificada", "sem marca", "genérico", "-", etc.) em `null`.
 */
export function cleanConsumerBrandName(
  rawBrand: string | null | undefined,
  productTitle?: string | null,
): string | null {
  return normalizeBrand(
    rawBrand,
    productTitle !== undefined ? { productTitle } : undefined,
  );
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Identifica a rede emissora da NFC-e pelo CNPJ e/ou razão social / nome fantasia:
 * retorna `'mambo' | 'paodeacucar' | 'stmarche' | 'naturaldaterra' | 'externa'`.
 */
export function identifyIssuerNetworkFromReceipt(params: {
  cnpj?: string | null;
  razaoSocial?: string | null;
  estabelecimento?: string | null;
}): IssuerNetworkSlug {
  const cleanCnpj = normalizeCleanCnpj(params.cnpj ?? undefined);
  if (cleanCnpj && cleanCnpj.length >= 8) {
    const root8 = cleanCnpj.slice(0, 8);
    const matchedRoot = KNOWN_NETWORK_CNPJ_ROOTS.find((entry) => entry.root === root8);
    if (matchedRoot) {
      return matchedRoot.slug;
    }
  }

  const combinedText = [
    params.razaoSocial ?? '',
    params.estabelecimento ?? '',
    normalizarSupermercado(params.razaoSocial ?? params.estabelecimento ?? ''),
  ]
    .filter(Boolean)
    .join(' ');

  const detected =
    normalizeOptionalRetailNetworkSlug(detectRetailerSlugFromText(combinedText)) ??
    normalizeOptionalRetailNetworkSlug(combinedText);
  if (detected) {
    return detected;
  }

  return 'externa';
}

/**
 * Ordena as redes conectadas priorizando a rede emissora da compra (quando conectada),
 * seguida pelas demais redes ativas configuradas em `retailNetworks.ts`.
 */
export function buildPrioritizedNetworksOrder(issuer: IssuerNetworkSlug): KnownNetworkSlug[] {
  const active = getActiveNetworkSlugs();
  const baseOrder = active.length > 0 ? active : [...DEFAULT_NETWORK_SLUGS];
  if (issuer === 'externa') {
    return baseOrder;
  }
  return [issuer, ...baseOrder.filter((slug) => slug !== issuer)];
}

export function isFoodOrBeverageMacro(categoriaMacro?: string | null): boolean {
  if (!categoriaMacro) return false;
  const normalized = stripDiacritics(categoriaMacro).toLowerCase().trim();
  return FOOD_AND_BEVERAGE_MACROS.has(normalized);
}

export function hasClosedPackageSignal(doc: Record<string, unknown>): boolean {
  const desc = [
    readStr(doc, ['descricao_original', 'descricao', 'descricao_normalizada', 'nome']),
    readStr(doc, ['tamanho']),
  ]
    .filter(Boolean)
    .join(' ');
  if (!desc) return false;
  const upper = stripDiacritics(desc).toUpperCase();
  // Medida fixa de embalagem fechada, inclusive colada em cupons compactos (ex.: LIVUP300GCARNEMOIDA, SOLTISSIMO200G, 1LDESNATADO)
  if (
    /(?:^|[^0-9])\d+(?:[.,]\d{1,3})?\s*(?:ML|GR|G|KG|LT)(?=$|[^A-Z0-9]|[A-Z]{2,})/.test(upper) ||
    /(?:^|[^0-9])\d+(?:[.,]\d{1,3})?\s*L(?=$|[^A-Z0-9]|DESNATADO|INTEGRAL|SEMIDESNATADO|ZERO|LIMAO|LARANJA)/.test(
      upper,
    )
  ) {
    return true;
  }
  if (/\bC\s*\/\s*\d{1,3}\b/.test(upper)) return true;
  if (
    /\b(?:CONGELAD|EMBALAD|PCT|PACOTE|BANDEJA|LATA|VIDRO|POTE|CX|CAIXA|TP|TETRA\s*PAK)\b/.test(
      upper,
    )
  ) {
    return true;
  }
  return false;
}

export function extractValidCatalogGtin(doc: Record<string, unknown>): string | null {
  for (const field of [doc.gtin, doc.ean, doc.barcode, doc.id]) {
    const check = validateGs1Gtin(field);
    if (check.gtin_valido) return check.gtin_valido;
  }
  return null;
}

function gtinsMatchEquivalent(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const normA = a.replace(/^0+/, '');
  const normB = b.replace(/^0+/, '');
  return normA.length >= 8 && normA === normB;
}

export function isWeighableCatalogItem(
  doc: Record<string, unknown>,
  taxonomyNode?: ProductTaxonomyCommercialDoc | null,
): boolean {
  return isSkuWeighableOrBulk(doc, taxonomyNode);
}

export function isCatalogItemEligibleForMissingEanBatch(
  doc: Record<string, unknown>,
  taxonomyByKey: ReadonlyMap<string, ProductTaxonomyCommercialDoc>,
  force = false,
  now: Date = new Date(),
): {
  eligible: boolean;
  reason?:
    | 'manual_override'
    | 'dismissed'
    | 'weighable'
    | 'not_found_cooldown'
    | 'already_has_ean_and_enriched';
} {
  if (doc.manual_override === true || doc.manual_commercial_override === true) {
    return { eligible: false, reason: 'manual_override' };
  }

  if (!force && doc.enrichment_dismissed === true) {
    return { eligible: false, reason: 'dismissed' };
  }

  const ptk = readStr(doc, ['product_type_key']).toLowerCase();
  const taxNode = ptk ? taxonomyByKey.get(ptk) ?? null : null;
  if (isWeighableCatalogItem(doc, taxNode)) {
    return { eligible: false, reason: 'weighable' };
  }

  if (!force && isEanLookupInCooldown(doc, now)) {
    return { eligible: false, reason: 'not_found_cooldown' };
  }

  const existingGtin = extractValidCatalogGtin(doc);
  const hasCommercialName = readStr(doc, ['commercial_name']).length > 0;
  const hasImage = sanitizeHttpsUrl(doc.image_url ?? doc.foto_url ?? doc.thumbnail) !== null;
  const hasBrand = normalizeBrand(doc.brand ?? doc.marca) !== null;

  if (!existingGtin) {
    return { eligible: true };
  }
  if (force || !hasCommercialName || !hasImage || !hasBrand) {
    return { eligible: true };
  }

  return { eligible: false, reason: 'already_has_ean_and_enriched' };
}

/**
 * Conta quantos documentos em `global_products_catalog` estão sem EAN válido e são elegíveis
 * para recuperação (ignorando pesáveis/granel `PER_WEIGHT` via SKU ou `product_taxonomy`,
 * dispensados, itens em cooldown de 30 dias após `ean_lookup_status: "not_found"` e overrides manuais).
 */
export function countEligibleMissingEanCatalogItems(
  catalogDocs: ReadonlyArray<Record<string, unknown> & { id: string }>,
  taxonomyDocs: ReadonlyArray<ProductTaxonomyCommercialDoc>,
  now: Date = new Date(),
): {
  total_eligible: number;
  missing_ean_eligible: number;
  missing_commercial_metadata: number;
  weighable_count: number;
  manual_protected_count: number;
  dismissed_count: number;
  not_found_cooldown_count: number;
} {
  const taxMap = new Map<string, ProductTaxonomyCommercialDoc>();
  for (const node of taxonomyDocs) {
    if (node.product_type_key) {
      taxMap.set(node.product_type_key.trim().toLowerCase(), node);
    }
  }

  let missingEanEligible = 0;
  let missingCommercialMetadata = 0;
  let weighableCount = 0;
  let manualProtectedCount = 0;
  let dismissedCount = 0;
  let notFoundCooldownCount = 0;

  for (const doc of catalogDocs) {
    if (doc.manual_override === true || doc.manual_commercial_override === true) {
      manualProtectedCount += 1;
      continue;
    }
    if (doc.enrichment_dismissed === true) {
      dismissedCount += 1;
      continue;
    }
    const ptk = readStr(doc, ['product_type_key']).toLowerCase();
    const taxNode = ptk ? taxMap.get(ptk) ?? null : null;
    if (isWeighableCatalogItem(doc, taxNode)) {
      weighableCount += 1;
      continue;
    }
    if (isEanLookupInCooldown(doc, now)) {
      notFoundCooldownCount += 1;
      continue;
    }

    const gtin = extractValidCatalogGtin(doc);
    if (!gtin) {
      missingEanEligible += 1;
    } else if (
      !readStr(doc, ['commercial_name']) ||
      !sanitizeHttpsUrl(doc.image_url ?? doc.foto_url ?? doc.thumbnail)
    ) {
      missingCommercialMetadata += 1;
    }
  }

  return {
    total_eligible: missingEanEligible + missingCommercialMetadata,
    missing_ean_eligible: missingEanEligible,
    missing_commercial_metadata: missingCommercialMetadata,
    weighable_count: weighableCount,
    manual_protected_count: manualProtectedCount,
    dismissed_count: dismissedCount,
    not_found_cooldown_count: notFoundCooldownCount,
  };
}

function scoreTextOverlap(queryText: string, candidateText: string): number {
  const qTokens = stripDiacritics(queryText)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const cLower = stripDiacritics(candidateText).toLowerCase();
  if (qTokens.length === 0 || !cLower) return 0;

  let hits = 0;
  for (const tok of qTokens) {
    if (cLower.includes(tok)) hits += 1;
  }
  return hits / qTokens.length;
}

const MARKET_CACHE_NETWORK_FIELD_BY_SLUG: Record<KnownNetworkSlug, string> = {
  mambo: 'mambo',
  paodeacucar: 'paoDeAcucar',
  stmarche: 'stMarche',
  naturaldaterra: 'naturalDaTerra',
};

/**
 * Busca candidatos na memória local de `market_price_cache` (tanto formato aninhado das 4 redes
 * quanto formato plano) e `supermarket_depara` para uma rede específica.
 */
function findCandidatesInLocalCaches(params: {
  redeSlug: KnownNetworkSlug;
  productTypeKey: string;
  queries: ReadonlyArray<string>;
  cProd?: string | null;
  gtin?: string | null;
  cacheDocs: ReadonlyArray<Record<string, unknown> & { id: string }>;
  deparaDocs: ReadonlyArray<Record<string, unknown> & { id: string }>;
}): StoreCatalogCandidate[] {
  const matches: Array<{ score: number; candidate: StoreCatalogCandidate }> = [];
  const targetCprod = (params.cProd ?? '').trim().toLowerCase();
  const targetGtin = validateGs1Gtin(params.gtin).gtin_valido;
  const nestedField = MARKET_CACHE_NETWORK_FIELD_BY_SLUG[params.redeSlug];

  for (const doc of params.cacheDocs) {
    // 1. Formato aninhado real de `market_price_cache` (`doc.mambo`, `doc.paoDeAcucar`, `doc.stMarche`, `doc.naturalDaTerra`)
    const nestedOffer = nestedField ? doc[nestedField] : undefined;
    if (nestedOffer && typeof nestedOffer === 'object' && !Array.isArray(nestedOffer)) {
      const offer = nestedOffer as Record<string, unknown>;
      const name = readStr(offer, ['name', 'product_name', 'descricao', 'title']);
      if (name) {
        const offerGtin =
          validateGs1Gtin(offer.ean ?? offer.gtin).gtin_valido ??
          (offer.matchedBy === 'ean' ? validateGs1Gtin(doc.ean ?? doc.gtin).gtin_valido : null);
        const docTopGtin = validateGs1Gtin(doc.ean ?? doc.gtin).gtin_valido;
        const sku = readStr(offer, ['sku', 'codigo_interno_loja', 'cProd']);
        const imgUrl = sanitizeHttpsUrl(
          offer.imageUrl ?? offer.image_url ?? offer.foto_url ?? offer.thumbnail,
        );
        const offerBrand = readStr(offer, ['brand', 'marca']) || null;

        let score = 0;
        const exactOfferGtinMatch = Boolean(
          targetGtin && offerGtin && gtinsMatchEquivalent(targetGtin, offerGtin),
        );
        const exactDocGtinMatch = Boolean(
          targetGtin && docTopGtin && gtinsMatchEquivalent(targetGtin, docTopGtin),
        );
        if (exactOfferGtinMatch) score += 3.2;
        else if (exactDocGtinMatch) score += 2.6;
        if (targetCprod && sku && sku.toLowerCase() === targetCprod) score += 1.5;
        for (const q of params.queries) {
          score = Math.max(score, scoreTextOverlap(q, name));
        }
        if (score >= 0.45) {
          // Desempata priorizando ofertas com foto oficial e marca preenchida
          const qualityBonus = (imgUrl ? 0.35 : 0) + (offerBrand ? 0.15 : 0);
          matches.push({
            score: score + qualityBonus,
            candidate: {
              rede_slug: params.redeSlug,
              gtin: offerGtin ?? (exactDocGtinMatch ? docTopGtin : null),
              sku: sku || null,
              name,
              brand: offerBrand,
              image_url: imgUrl,
              store_category_path:
                readStr(offer, ['store_category_path', 'gpc', 'category_path']) || null,
              net_quantity_value:
                typeof offer.net_quantity_base === 'number' ? offer.net_quantity_base : null,
              net_quantity_unit: readStr(offer, ['net_quantity_unit', 'unidade', 'unit']) || null,
              origin: 'cache',
            },
          });
        }
      }
      continue;
    }

    // 2. Formato plano legado
    const docSlug =
      readStr(doc, ['rede_slug']) ||
      detectRetailerSlugFromText(readStr(doc, ['rede', 'market', 'supermercado'])) ||
      '';
    if (docSlug !== params.redeSlug) continue;

    const name = readStr(doc, ['product_name', 'descricao', 'nome', 'title']);
    if (!name) continue;
    const gtin = validateGs1Gtin(doc.gtin ?? doc.ean).gtin_valido;
    const sku = readStr(doc, ['sku', 'codigo_interno_loja', 'cProd']);
    const ptk = readStr(doc, ['product_type_key']).toLowerCase();
    const imgUrl = sanitizeHttpsUrl(
      doc.image_url ?? doc.imageUrl ?? doc.foto_url ?? doc.thumbnail,
    );

    let score = 0;
    if (targetGtin && gtin && gtinsMatchEquivalent(targetGtin, gtin)) score += 3.0;
    if (targetCprod && sku && sku.toLowerCase() === targetCprod) score += 1.5;
    if (params.productTypeKey && ptk === params.productTypeKey) score += 0.6;
    for (const q of params.queries) {
      score = Math.max(score, scoreTextOverlap(q, name) + (ptk === params.productTypeKey ? 0.3 : 0));
    }

    if (score >= 0.45) {
      matches.push({
        score: score + (imgUrl ? 0.25 : 0),
        candidate: {
          rede_slug: params.redeSlug,
          gtin,
          sku: sku || null,
          name,
          brand: readStr(doc, ['brand', 'marca']) || null,
          image_url: imgUrl,
          store_category_path: readStr(doc, ['store_category_path', 'gpc', 'category_path']) || null,
          net_quantity_value:
            typeof doc.net_quantity_base === 'number' ? doc.net_quantity_base : null,
          net_quantity_unit: readStr(doc, ['net_quantity_unit', 'unidade', 'unit']) || null,
          origin: 'cache',
        },
      });
    }
  }

  for (const dp of params.deparaDocs) {
    const dpSlug =
      readStr(dp, ['rede_slug']) ||
      detectRetailerSlugFromText(readStr(dp, ['supermercado', 'rede', 'mercado'])) ||
      '';
    if (dpSlug !== params.redeSlug) continue;

    const gtin = validateGs1Gtin(dp.gtin ?? dp.ean).gtin_valido;
    const name = readStr(dp, ['descricao', 'product_name', 'descricao_cupom']);
    if (!name) continue;
    const sku = readStr(dp, ['codigo_interno_loja', 'sku', 'cProd']);
    const ptk = readStr(dp, ['product_type_key']).toLowerCase();

    let score = 0;
    if (targetGtin && gtin && gtinsMatchEquivalent(targetGtin, gtin)) score += 2.2;
    if (targetCprod && sku && sku.toLowerCase() === targetCprod) score += 1.4;
    for (const q of params.queries) {
      score = Math.max(score, scoreTextOverlap(q, name) + (ptk === params.productTypeKey ? 0.25 : 0));
    }

    if (score >= 0.5 && gtin) {
      matches.push({
        score,
        candidate: {
          rede_slug: params.redeSlug,
          gtin,
          sku: sku || null,
          name,
          brand: readStr(dp, ['brand', 'marca']) || null,
          image_url: sanitizeHttpsUrl(dp.image_url ?? dp.imageUrl ?? dp.foto_url ?? dp.thumbnail),
          store_category_path: readStr(dp, ['store_category_path', 'gpc']) || null,
          origin: 'cache',
        },
      });
    }
  }

  return matches
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((m) => m.candidate);
}

const RETAILER_IMAGE_BASE_URL_OVERRIDES: Record<string, string> = {
  paodeacucar: 'https://static.paodeacucar.com',
};

function resolveRetailerBaseUrl(redeSlug: string): string {
  const meta = getRetailNetworkMetadata(redeSlug);
  if (meta) return meta.baseUrl.replace(/\/+$/, '');
  return '';
}

function resolveRetailerImageBaseUrl(redeSlug: string): string {
  const canonical = normalizeOptionalRetailNetworkSlug(redeSlug) ?? redeSlug.trim().toLowerCase();
  return RETAILER_IMAGE_BASE_URL_OVERRIDES[canonical] ?? resolveRetailerBaseUrl(canonical);
}

function resolveRetailerHostHeaders(redeSlug: string): { referer: string; origin: string } {
  const base = resolveRetailerBaseUrl(redeSlug);
  if (base) {
    return { referer: `${base}/`, origin: base };
  }
  return { referer: 'https://www.mambo.com.br/', origin: 'https://www.mambo.com.br' };
}

function readPositivePrice(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 100) / 100 : null;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[^\d.,-]/g, '').replace(',', '.').trim();
    if (!cleaned) return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) / 100 : null;
  }
  return null;
}

function resolveRetailerStorefrontUrl(
  redeSlug: KnownNetworkSlug,
  rawUrl: unknown,
): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('https://')) {
    return sanitizeHttpsUrl(trimmed);
  }
  if (trimmed.startsWith('//')) {
    return sanitizeHttpsUrl(`https:${trimmed}`);
  }
  const base = resolveRetailerBaseUrl(redeSlug);
  if (!base) return null;
  if (trimmed.startsWith('/')) {
    return sanitizeHttpsUrl(`${base}${trimmed}`);
  }
  return sanitizeHttpsUrl(`${base}/${trimmed.replace(/^\/+/, '')}/p`);
}

/**
 * Normaliza 100% das queries textuais enviadas para as APIs de busca das 4 redes varejistas
 * (`catalog_live_search_text`) para ASCII limpo sem acentos/diacríticos e sem caracteres
 * especiais que disparam `HTTP 400` no VTEX (`/`, `%`, `&`, `?`, `#`, parênteses, aspas etc.).
 */
export function normalizeRetailSearchQueryAscii(rawQuery: string): string {
  if (typeof rawQuery !== 'string') return '';
  return rawQuery
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9\s.,-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface LiveRetailSearchRequestSpec {
  redeSlug: KnownNetworkSlug;
  operation: 'catalog_live_search_gtin' | 'catalog_live_search_text';
  method: 'GET' | 'POST';
  url: string;
  body?: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
  referer: string;
  origin: string;
}

/**
 * Monta as requisições HTTP reais de busca por GTIN e busca textual (`catalog_live_search_text`)
 * das 4 redes varejistas em produção:
 * - Pão de Açúcar: `POST https://api.vendas.gpa.digital/pa/search/search` (`storeId: 461`)
 * - St. Marche: `GET https://www.marche.com.br/search/suggest.json?q=...` (Shopify Predictive Search)
 * - Mambo / Natural da Terra: `GET https://www.<host>/api/catalog_system/pub/products/search?ft=...`
 *   com 100% das queries normalizadas para ASCII sem acentos + `encodeURIComponent` seguro.
 */
export function buildLiveRetailSearchRequests(params: {
  redeSlug: KnownNetworkSlug;
  textQueries: ReadonlyArray<string>;
  cleanGtin?: string | null;
  deterministicStoreSkuId?: string | null;
  skipTextSearch?: boolean;
}): LiveRetailSearchRequestSpec[] {
  const { redeSlug } = params;
  const netMeta = getRetailNetworkMetadata(redeSlug);
  const platform = netMeta?.platform ?? 'vtex';
  const baseUrl = resolveRetailerBaseUrl(redeSlug);
  const hostHeaders = resolveRetailerHostHeaders(redeSlug);
  const vtexSearchBase =
    netMeta?.catalogSearchBaseUrl || `${baseUrl}/api/catalog_system/pub/products/search`;
  const gpaSearchUrl =
    netMeta?.catalogSearchBaseUrl || 'https://api.vendas.gpa.digital/pa/search/search';
  const gpaStoreId = netMeta?.spRegion.storeId ?? 461;

  const cleanGtin = params.cleanGtin ?? null;
  const encodedGtin = cleanGtin ? encodeURIComponent(cleanGtin) : '';
  const encodedPaddedGtin =
    cleanGtin && cleanGtin.length === 12 ? encodeURIComponent(`0${cleanGtin}`) : '';
  const cleanStoreSkuId =
    typeof params.deterministicStoreSkuId === 'string' &&
    params.deterministicStoreSkuId.trim().length > 0
      ? params.deterministicStoreSkuId.trim()
      : null;

  const requests: LiveRetailSearchRequestSpec[] = [];

  if (cleanStoreSkuId && platform === 'vtex') {
    const encodedSkuId = encodeURIComponent(cleanStoreSkuId);
    requests.push({
      redeSlug,
      operation: 'catalog_live_search_gtin',
      method: 'GET',
      url: `${vtexSearchBase}?fq=skuId:${encodedSkuId}`,
      ...hostHeaders,
    });
  }

  if (cleanGtin) {
    if (platform === 'vtex') {
      requests.push({
        redeSlug,
        operation: 'catalog_live_search_gtin',
        method: 'GET',
        url: `${vtexSearchBase}?fq=alternateIds_Ean:${encodedGtin}`,
        ...hostHeaders,
      });
      if (encodedPaddedGtin) {
        requests.push({
          redeSlug,
          operation: 'catalog_live_search_gtin',
          method: 'GET',
          url: `${vtexSearchBase}?fq=alternateIds_Ean:${encodedPaddedGtin}`,
          ...hostHeaders,
        });
      }
    } else if (platform === 'gpa' && !params.skipTextSearch) {
      requests.push({
        redeSlug,
        operation: 'catalog_live_search_gtin',
        method: 'POST',
        url: gpaSearchUrl,
        body: {
          terms: cleanGtin,
          page: 1,
          resultsPerPage: 5,
          storeId: gpaStoreId,
          sortBy: 'relevance',
          department: 'ecom',
          customerPlus: true,
          partner: 'linx',
        },
        extraHeaders: { 'Content-Type': 'application/json' },
        ...hostHeaders,
      });
    } else if (platform === 'shopify') {
      requests.push({
        redeSlug,
        operation: 'catalog_live_search_gtin',
        method: 'GET',
        url: `${baseUrl}/search/suggest.json?q=${encodedGtin}&resources%5Btype%5D=product&resources%5Blimit%5D=5`,
        ...hostHeaders,
      });
    }
  }

  if (params.skipTextSearch) {
    return requests;
  }

  const seenAsciiQueries = new Set<string>();
  for (const rawQuery of params.textQueries) {
    const asciiQuery = normalizeRetailSearchQueryAscii(rawQuery);
    if (asciiQuery.length < 2) continue;
    const dedupKey = asciiQuery.toLowerCase();
    if (seenAsciiQueries.has(dedupKey)) continue;
    seenAsciiQueries.add(dedupKey);
    const encoded = encodeURIComponent(asciiQuery);

    if (platform === 'vtex') {
      requests.push({
        redeSlug,
        operation: 'catalog_live_search_text',
        method: 'GET',
        url: `${vtexSearchBase}?ft=${encoded}&_from=0&_to=4`,
        ...hostHeaders,
      });
    } else if (platform === 'gpa') {
      requests.push({
        redeSlug,
        operation: 'catalog_live_search_text',
        method: 'POST',
        url: gpaSearchUrl,
        body: {
          terms: asciiQuery,
          page: 1,
          resultsPerPage: 5,
          storeId: gpaStoreId,
          sortBy: 'relevance',
          department: 'ecom',
          customerPlus: true,
          partner: 'linx',
        },
        extraHeaders: { 'Content-Type': 'application/json' },
        ...hostHeaders,
      });
    } else {
      requests.push({
        redeSlug,
        operation: 'catalog_live_search_text',
        method: 'GET',
        url: `${baseUrl}/search/suggest.json?q=${encoded}&resources%5Btype%5D=product&resources%5Blimit%5D=5`,
        ...hostHeaders,
      });
    }
  }

  return requests;
}

/**
 * Normaliza URLs de imagem retornadas pelas vitrines (incluindo caminhos relativos do GPA como `/img/...`
 * e URLs protocol-relative `//...`) antes de validar HTTPS.
 */
export function resolveRetailerImageUrl(
  redeSlug: string,
  rawUrl: unknown,
): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('//')) {
    return sanitizeHttpsUrl(`https:${trimmed}`);
  }
  if (trimmed.startsWith('/')) {
    const base = resolveRetailerImageBaseUrl(redeSlug);
    if (!base) return null;
    return sanitizeHttpsUrl(`${base}${trimmed}`);
  }
  return sanitizeHttpsUrl(trimmed);
}

const PROGRESSIVE_QUERY_STOPWORDS = new Set<string>([
  'de',
  'da',
  'do',
  'das',
  'dos',
  'em',
  'com',
  'sem',
  'para',
  'por',
  'no',
  'na',
  'e',
  'a',
  'o',
  'c/',
  'un',
]);

/**
 * Gera uma cascata conceitual de até 3 consultas progressivamente mais enxutas para APIs de busca
 * das 4 redes: (1) nome limpo completo com medida, (2) núcleo compacto + medida, (3) núcleo sem medida.
 */
export function buildProgressiveRetailQueries(
  rawQueries: ReadonlyArray<string>,
  sizeHint?: string | null,
): string[] {
  const result: string[] = [];
  const push = (q: string) => {
    const cleaned = q.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 2) return;
    if (result.some((existing) => existing.toLowerCase() === cleaned.toLowerCase())) return;
    result.push(cleaned);
  };

  const primary = rawQueries.find((q) => q.trim().length >= 2)?.trim() ?? '';
  if (!primary) return [];

  push(primary);

  const tokens = primary
    .replace(/[^\p{L}\p{N}.,/-]+/gu, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const meaningful = tokens.filter((t) => !PROGRESSIVE_QUERY_STOPWORDS.has(t.toLowerCase()));
  const measurePattern = /^\d+(?:[.,]\d+)?(?:ml|l|lt|g|gr|kg|un)$/i;
  const nonMeasureTokens = meaningful.filter((t) => !measurePattern.test(t));
  const extractedMeasure =
    meaningful.find((t) => measurePattern.test(t)) ?? (sizeHint ? sizeHint.trim() : '');

  if (nonMeasureTokens.length >= 2) {
    const compactWithMeasure = [
      ...nonMeasureTokens.slice(0, 4),
      ...(extractedMeasure ? [extractedMeasure] : []),
    ].join(' ');
    push(compactWithMeasure);
  }

  if (nonMeasureTokens.length >= 2) {
    push(nonMeasureTokens.slice(0, 3).join(' '));
  }

  // Se houver uma 2ª query distinta de entrada (ex.: descrição fiscal expandida) e ainda couber nos 3 slots
  for (const fallback of rawQueries.slice(1)) {
    if (result.length >= 3) break;
    push(fallback);
  }

  return result.slice(0, 3);
}

/**
 * Consulta pública somente-leitura nos endpoints HTTPS oficiais (allowlist SSRF) das 4 redes
 * (VTEX / GPA / Shopify), priorizando busca exata por GTIN quando disponível e caindo para
 * cascata progressiva de consultas textuais para recuperar EAN, marca limpa e foto oficial.
 */
export async function searchLiveRetailerApi(params: {
  redeSlug: KnownNetworkSlug;
  query?: string;
  queries?: ReadonlyArray<string>;
  gtin?: string | null;
  deterministicStoreSkuId?: string | null;
  skipTextSearch?: boolean;
  fetchFn: FetchLike;
}): Promise<{ candidates: StoreCatalogCandidate[]; hadTransientError: boolean }> {
  const textQueries = params.skipTextSearch
    ? []
    : (
        params.queries && params.queries.length > 0
          ? params.queries
          : params.query
            ? [params.query]
            : []
      )
        .map((q) => normalizeRetailSearchQueryAscii(q))
        .filter((q) => q.length >= 2);
  const cleanGtin = validateGs1Gtin(params.gtin).gtin_valido;
  const cleanStoreSkuId =
    typeof params.deterministicStoreSkuId === 'string' &&
    params.deterministicStoreSkuId.trim().length > 0
      ? params.deterministicStoreSkuId.trim()
      : null;
  if (textQueries.length === 0 && !cleanGtin && !cleanStoreSkuId) {
    return { candidates: [], hadTransientError: false };
  }

  const runtime = getLiveRetailRuntime(params.fetchFn);
  const lookupCacheKey = `${params.redeSlug}|sku:${cleanStoreSkuId ?? ''}|gtin:${cleanGtin ?? ''}|skipTxt:${params.skipTextSearch ? '1' : '0'}|q:${textQueries
    .map((q) => q.toLowerCase())
    .join('||')}`;
  const cachedLookup = runtime.cache.get(lookupCacheKey);
  if (cachedLookup.hit) {
    recordExternalApiCacheHitSaved(params.redeSlug as Parameters<typeof recordExternalApiCacheHitSaved>[0]);
    return { candidates: cachedLookup.value, hadTransientError: false };
  }

  return runtime.coalescer.run(lookupCacheKey, async () => {
    const requestSpecs = buildLiveRetailSearchRequests({
      redeSlug: params.redeSlug,
      textQueries,
      cleanGtin,
      deterministicStoreSkuId: cleanStoreSkuId,
      skipTextSearch: params.skipTextSearch,
    });

    let hadTransientError = false;
    let shouldCacheNegative = true;

    for (const reqSpec of requestSpecs) {
      const res = await resilientRetailFetch({
        provider: params.redeSlug as Parameters<typeof resilientRetailFetch>[0]['provider'],
        url: reqSpec.url,
        method: reqSpec.method,
        ...(reqSpec.body ? { body: reqSpec.body } : {}),
        ...(reqSpec.extraHeaders ? { extraHeaders: reqSpec.extraHeaders } : {}),
        referer: reqSpec.referer,
        origin: reqSpec.origin,
        acceptKind: 'json',
        timeoutMs: STORE_LOOKUP_TIMEOUT_MS,
        transientRetryBackoffsMs: STORE_LOOKUP_TRANSIENT_RETRY_BACKOFFS_MS,
        validateUrl: assertAllowedRetailerEndpointUrl,
        circuitBreakerEnabled: params.fetchFn === globalThis.fetch,
        fetchFn: params.fetchFn as unknown as ResilientFetchLike,
      });

      if (res.errorCode === 'DISALLOWED_URL') {
        continue;
      }

      const safeDiagUrl = sanitizeUrlForDiagnostics(reqSpec.url);
      const netErr = res.networkError ?? null;

      recordExternalApiCall({
        provider: params.redeSlug as Parameters<typeof recordExternalApiCall>[0]['provider'],
        operation: reqSpec.operation,
        ok: res.ok,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        errorCode: res.errorCode,
        errorMessage: res.errorMessage,
        url: safeDiagUrl,
        causeCode: netErr?.cause_code ?? null,
        causeErrno: netErr?.cause_errno ?? null,
        causeSyscall: netErr?.cause_syscall ?? null,
        causeMessage: netErr?.cause_message ?? null,
        wafBlockKind: res.wafBlockKind,
        circuitBreakerSkipped: res.circuitBreakerSkipped,
        usedProxy: res.usedProxy,
      });

      if (!res.ok && (res.errorCode === 'NETWORK_ERROR' || res.errorCode === 'TIMEOUT')) {
        console.error(
          `[${reqSpec.operation}] network=${params.redeSlug} url=${safeDiagUrl ?? 'unknown'} http_status=${res.status ?? 'null'} error_code=${res.errorCode} cause_code=${netErr?.cause_code ?? 'null'} cause_errno=${netErr?.cause_errno ?? 'null'} cause_syscall=${netErr?.cause_syscall ?? 'null'} attempts=${res.attempts ?? 1} latency_ms=${res.latencyMs} message=${JSON.stringify(res.errorMessage ?? '')}`,
        );
      }

      if (!res.ok) {
        if (
          res.circuitBreakerSkipped ||
          res.wafBlockKind !== 'none' ||
          res.status === 403 ||
          res.status === 429
        ) {
          hadTransientError = true;
          shouldCacheNegative = false;
          // Evita insistir em variações de query na rede sob bloqueio WAF / circuit aberto
          break;
        }
        if (res.status === null || res.status >= 500) {
          hadTransientError = true;
          shouldCacheNegative = false;
        }
        continue;
      }

      let body: unknown = null;
      try {
        body = res.text ? JSON.parse(res.text) : null;
      } catch {
        body = null;
      }
      if (!body) continue;

      // VTEX (Mambo / Natural da Terra)
      if (Array.isArray(body)) {
        const parsed: StoreCatalogCandidate[] = [];
        for (const item of body) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const skuList = Array.isArray(rec.items)
            ? rec.items.filter(
                (entry): entry is Record<string, unknown> =>
                  Boolean(entry) && typeof entry === 'object',
              )
            : [];
          const matchedSku =
            (cleanGtin
              ? skuList.find((skuItem) =>
                  gtinsMatchEquivalent(validateGs1Gtin(skuItem.ean).gtin_valido, cleanGtin),
                )
              : undefined) ??
            skuList[0] ??
            null;
          const firstImg =
            matchedSku &&
            Array.isArray(matchedSku.images) &&
            matchedSku.images[0] &&
            typeof matchedSku.images[0] === 'object'
              ? (matchedSku.images[0] as Record<string, unknown>)
              : null;
          const sellers =
            matchedSku && Array.isArray(matchedSku.sellers)
              ? matchedSku.sellers.filter(
                  (s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object',
                )
              : [];
          const defaultSeller =
            sellers.find((s) => s.sellerDefault === true) ?? sellers[0] ?? null;
          const offer =
            defaultSeller &&
            defaultSeller.commertialOffer &&
            typeof defaultSeller.commertialOffer === 'object'
              ? (defaultSeller.commertialOffer as Record<string, unknown>)
              : null;
          const effectivePrice = readPositivePrice(offer?.Price ?? offer?.spotPrice);
          const regularPrice =
            readPositivePrice(offer?.ListPrice ?? offer?.PriceWithoutDiscount) ?? effectivePrice;
          const availQty =
            typeof offer?.AvailableQuantity === 'number' ? offer.AvailableQuantity : null;
          const available =
            typeof offer?.IsAvailable === 'boolean'
              ? offer.IsAvailable
              : availQty !== null
                ? availQty > 0
                : effectivePrice !== null;
          const rawCat =
            Array.isArray(rec.categories) && typeof rec.categories[0] === 'string'
              ? rec.categories[0].replace(/^\/+|\/+$/g, '').replace(/\//g, ' > ')
              : null;
          const name = readStr(rec, ['productName', 'productTitle', 'name']);
          if (!name) continue;
          parsed.push({
            rede_slug: params.redeSlug,
            gtin: validateGs1Gtin(matchedSku?.ean ?? rec.ean).gtin_valido,
            sku:
              readStr(matchedSku, ['itemId', 'referenceId']) ||
              readStr(rec, ['productReference', 'productId']) ||
              null,
            name,
            brand: (() => {
              const rawB = readStr(rec, ['brand']) || null;
              return rawB && isRetailerNetworkBrandContaminatedForTitle(rawB, name) ? null : rawB;
            })(),
            image_url: resolveRetailerImageUrl(params.redeSlug, firstImg?.imageUrl ?? rec.imageUrl),
            store_category_path: rawCat,
            effective_price: effectivePrice,
            regular_price: regularPrice,
            available,
            source_url: resolveRetailerStorefrontUrl(params.redeSlug, rec.link ?? rec.linkText),
            origin: 'live_api',
          });
        }
        if (parsed.length > 0) {
          runtime.cache.set(lookupCacheKey, parsed, LIVE_RETAIL_CACHE_POSITIVE_TTL_MS);
          return { candidates: parsed, hadTransientError };
        }
      }

      // GPA (Pão de Açúcar — POST /pa/search/search)
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        const obj = body as Record<string, unknown>;
        const gpaProducts = Array.isArray(obj.products)
          ? obj.products
          : Array.isArray((obj.content as Record<string, unknown> | undefined)?.products)
            ? ((obj.content as Record<string, unknown>).products as unknown[])
            : null;
        const isGpaPlatform =
          getRetailNetworkMetadata(params.redeSlug)?.platform === 'gpa' ||
          params.redeSlug === 'paodeacucar';
        if (gpaProducts && isGpaPlatform) {
          const parsed: StoreCatalogCandidate[] = [];
          for (const item of gpaProducts) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const name = readStr(rec, ['name', 'title', 'description']);
            if (!name) continue;
            const rawCat = Array.isArray(rec.categories)
              ? rec.categories
                  .map((c) =>
                    typeof c === 'string'
                      ? c
                      : c && typeof c === 'object'
                        ? readStr(c as Record<string, unknown>, ['name'])
                        : '',
                  )
                  .filter(Boolean)
                  .join(' > ')
              : readStr(rec, ['category', 'department']);
            const gpaProductImages = Array.isArray(rec.productImages) ? rec.productImages : [];
            const firstGpaProductImg =
              gpaProductImages.length > 0 && typeof gpaProductImages[0] === 'string'
                ? gpaProductImages[0]
                : null;
            const gpaImages = Array.isArray(rec.images) ? rec.images : [];
            const firstGpaImg =
              gpaImages.length > 0
                ? typeof gpaImages[0] === 'string'
                  ? gpaImages[0]
                  : gpaImages[0] && typeof gpaImages[0] === 'object'
                    ? (gpaImages[0] as Record<string, unknown>).url ??
                      (gpaImages[0] as Record<string, unknown>).imageUrl
                    : null
                : null;
            const effectivePrice =
              readPositivePrice(rec.price) ??
              readPositivePrice(rec.currentPrice) ??
              readPositivePrice(rec.salePrice) ??
              readPositivePrice((rec.prices as Record<string, unknown> | undefined)?.price);
            const regularPrice =
              readPositivePrice(rec.priceFrom) ??
              readPositivePrice(rec.listPrice) ??
              readPositivePrice((rec.prices as Record<string, unknown> | undefined)?.listPrice) ??
              effectivePrice;
            const available =
              typeof rec.available === 'boolean'
                ? rec.available
                : typeof rec.stock === 'boolean'
                  ? rec.stock
                  : typeof rec.stock === 'number'
                    ? rec.stock > 0
                    : effectivePrice !== null;
            const rawSku =
              readStr(rec, ['sku', 'id']) ||
              (typeof rec.sku === 'number' && Number.isFinite(rec.sku)
                ? String(rec.sku)
                : typeof rec.id === 'number' && Number.isFinite(rec.id)
                  ? String(rec.id)
                  : null);
            parsed.push({
              rede_slug: params.redeSlug,
              gtin: validateGs1Gtin(rec.ean ?? rec.gtin ?? rec.barcode).gtin_valido,
              sku: rawSku,
              name,
              brand: (() => {
                const rawB = readStr(rec, ['brand']) || null;
                return rawB && isRetailerNetworkBrandContaminatedForTitle(rawB, name) ? null : rawB;
              })(),
              image_url: resolveRetailerImageUrl(
                params.redeSlug,
                firstGpaProductImg ?? rec.thumbnail ?? rec.image ?? rec.imageUrl ?? firstGpaImg,
              ),
              store_category_path: rawCat || null,
              effective_price: effectivePrice,
              regular_price: regularPrice,
              available,
              source_url: resolveRetailerStorefrontUrl(
                params.redeSlug,
                rec.urlDetails ?? rec.url ?? rec.link,
              ),
              origin: 'live_api',
            });
          }
          if (parsed.length > 0) {
            runtime.cache.set(lookupCacheKey, parsed, LIVE_RETAIL_CACHE_POSITIVE_TTL_MS);
            return { candidates: parsed, hadTransientError };
          }
        }

        // Shopify predictive search (St. Marche — www.marche.com.br/search/suggest.json)
        const shopifyProducts = (
          (obj.resources as Record<string, unknown> | undefined)?.results as
            | Record<string, unknown>
            | undefined
        )?.products;
        if (Array.isArray(shopifyProducts)) {
          const parsed: StoreCatalogCandidate[] = [];
          for (const item of shopifyProducts) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const name = readStr(rec, ['title', 'name']);
            if (!name) continue;
            const firstVar =
              Array.isArray(rec.variants) && rec.variants[0] && typeof rec.variants[0] === 'object'
                ? (rec.variants[0] as Record<string, unknown>)
                : null;
            const effectivePrice =
              readPositivePrice(firstVar?.price) ??
              readPositivePrice(rec.price) ??
              readPositivePrice(rec.price_min);
            const regularPrice =
              readPositivePrice(firstVar?.compare_at_price) ??
              readPositivePrice(rec.compare_at_price_max) ??
              effectivePrice;
            const available =
              typeof rec.available === 'boolean'
                ? rec.available
                : typeof firstVar?.available === 'boolean'
                  ? firstVar.available
                  : effectivePrice !== null;
            parsed.push({
              rede_slug: params.redeSlug,
              gtin: validateGs1Gtin(firstVar?.barcode ?? rec.barcode ?? rec.ean).gtin_valido,
              sku:
                readStr(firstVar, ['sku']) ||
                readStr(rec, ['sku', 'handle']) ||
                (typeof rec.id === 'number' ? String(rec.id) : null),
              name,
              brand: (() => {
                const rawB = readStr(rec, ['vendor', 'brand']) || null;
                return rawB && isRetailerNetworkBrandContaminatedForTitle(rawB, name) ? null : rawB;
              })(),
              image_url: resolveRetailerImageUrl(
                params.redeSlug,
                rec.image ??
                  (rec.featured_image && typeof rec.featured_image === 'object'
                    ? (rec.featured_image as Record<string, unknown>).url
                    : null),
              ),
              store_category_path: readStr(rec, ['type', 'product_type']) || null,
              effective_price: effectivePrice,
              regular_price: regularPrice,
              available,
              source_url: resolveRetailerStorefrontUrl(params.redeSlug, rec.url ?? rec.handle),
              origin: 'live_api',
            });
          }
          if (parsed.length > 0) {
            runtime.cache.set(lookupCacheKey, parsed, LIVE_RETAIL_CACHE_POSITIVE_TTL_MS);
            return { candidates: parsed, hadTransientError };
          }
        }
      }
    }

    if (shouldCacheNegative && !hadTransientError) {
      runtime.cache.set(lookupCacheKey, [], LIVE_RETAIL_CACHE_NEGATIVE_TTL_MS);
    }

    return { candidates: [], hadTransientError };
  });
}

/**
 * Busca textual gratuita no Open Food Facts Brasil (`br.openfoodfacts.org/cgi/search.pl`)
 * para itens de alimentos/bebidas sem GTIN após a cascata das 4 redes e cache local.
 */
export async function searchOpenFoodFactsByText(
  query: string,
  fetchFn: FetchLike = globalThis.fetch,
): Promise<{
  candidates: Array<{
    gtin: string;
    commercial_name: string | null;
    brand: string | null;
    image_url: string | null;
    quantity: string | null;
  }>;
  hadTransientError: boolean;
}> {
  const cleanQuery = query.trim();
  if (cleanQuery.length < 3) {
    return { candidates: [], hadTransientError: false };
  }

  const targetUrl = `${OPEN_FOOD_FACTS_SEARCH_API_URL}?search_terms=${encodeURIComponent(cleanQuery)}&search_simple=1&action=process&json=1&page_size=5`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STORE_LOOKUP_TIMEOUT_MS);

  try {
    const response = await fetchFn(targetUrl, {
      method: 'GET',
      headers: {
        'User-Agent': OPEN_FOOD_FACTS_USER_AGENT,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        candidates: [],
        hadTransientError: response.status === 429 || response.status >= 500,
      };
    }

    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const rawProducts = Array.isArray(body?.products) ? body.products : [];
    const candidates: Array<{
      gtin: string;
      commercial_name: string | null;
      brand: string | null;
      image_url: string | null;
      quantity: string | null;
    }> = [];

    for (const item of rawProducts) {
      if (!item || typeof item !== 'object') continue;
      const prod = item as Record<string, unknown>;
      const validGtin = validateGs1Gtin(prod.code ?? prod._id ?? prod.ean).gtin_valido;
      if (!validGtin) continue;
      const commercialName =
        readStr(prod, ['product_name_pt', 'generic_name_pt', 'product_name', 'generic_name']) ||
        null;
      if (!commercialName) continue;
      const brand = cleanConsumerBrandName(readStr(prod, ['brands', 'brand_owner']) || null);
      const quantity = readStr(prod, ['quantity', 'product_quantity']) || null;
      const imageUrl =
        sanitizeHttpsUrl(prod.image_front_small_url) ??
        sanitizeHttpsUrl(prod.image_front_url) ??
        sanitizeHttpsUrl(prod.image_small_url) ??
        sanitizeHttpsUrl(prod.image_url);
      candidates.push({
        gtin: validGtin,
        commercial_name: commercialName,
        brand,
        image_url: imageUrl,
        quantity,
      });
    }

    return { candidates, hadTransientError: false };
  } catch {
    return { candidates: [], hadTransientError: true };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Consulta o Open Food Facts por GTIN priorizando `product_name_pt || generic_name_pt || product_name`.
 */
export async function fetchOpenFoodFactsCommercialMetadata(
  gtin: string,
  fetchFn: FetchLike = globalThis.fetch,
): Promise<OpenFoodFactsProductInfo> {
  const cleanGtin = validateGs1Gtin(gtin).gtin_valido;
  if (!cleanGtin) {
    return { found: false, http_status: 400, commercial_name: null, brand: null, image_url: null };
  }

  const targetUrl = `${OPEN_FOOD_FACTS_PRODUCT_API_BASE}/${encodeURIComponent(cleanGtin)}.json`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STORE_LOOKUP_TIMEOUT_MS);
  const offStartedAt = Date.now();

  try {
    const response = await fetchFn(targetUrl, {
      method: 'GET',
      headers: {
        'User-Agent': OPEN_FOOD_FACTS_USER_AGENT,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      recordExternalApiCall({
        provider: 'open_food_facts',
        operation: 'lookup_gtin',
        ok: response.status === 404,
        httpStatus: response.status,
        latencyMs: Date.now() - offStartedAt,
        errorMessage: response.status === 404 ? null : `HTTP ${response.status}`,
      });
      return {
        found: false,
        http_status: response.status,
        commercial_name: null,
        brand: null,
        image_url: null,
      };
    }

    recordExternalApiCall({
      provider: 'open_food_facts',
      operation: 'lookup_gtin',
      ok: true,
      httpStatus: response.status,
      latencyMs: Date.now() - offStartedAt,
    });

    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (
      !body ||
      body.status === 0 ||
      !body.product ||
      typeof body.product !== 'object' ||
      Array.isArray(body.product)
    ) {
      return {
        found: false,
        http_status: 404,
        commercial_name: null,
        brand: null,
        image_url: null,
      };
    }

    const prod = body.product as Record<string, unknown>;
    const commercialName =
      readStr(prod, ['product_name_pt', 'generic_name_pt', 'product_name', 'generic_name']) || null;
    const brand = cleanConsumerBrandName(readStr(prod, ['brands', 'brand_owner']) || null);
    const quantity = readStr(prod, ['quantity', 'product_quantity']) || null;
    const imageUrl =
      sanitizeHttpsUrl(prod.image_front_small_url) ??
      sanitizeHttpsUrl(prod.image_front_url) ??
      sanitizeHttpsUrl(prod.image_small_url) ??
      sanitizeHttpsUrl(prod.image_url);

    return {
      found: Boolean(commercialName || brand || imageUrl),
      http_status: response.status,
      commercial_name: commercialName,
      brand,
      image_url: imageUrl,
      quantity,
    };
  } catch (err) {
    recordExternalApiCall({
      provider: 'open_food_facts',
      operation: 'lookup_gtin',
      ok: false,
      httpStatus: null,
      latencyMs: Date.now() - offStartedAt,
      errorMessage: err instanceof Error ? err.message : 'Falha de rede Open Food Facts',
    });
    return {
      found: false,
      http_status: 502,
      commercial_name: null,
      brand: null,
      image_url: null,
      quantity: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fallback estruturado via Bluesoft Cosmos (Prioridade 2) apenas quando `BLUESOFT_COSMOS_TOKEN`
 * está configurado no ambiente e a busca em catálogos de varejo não retornou o EAN.
 */
async function defaultBluesoftFallbackLookup(params: {
  ean: string;
  fetchFn: FetchLike;
}): Promise<BluesoftCommercialFallbackInfo> {
  const token = (process.env.BLUESOFT_COSMOS_TOKEN ?? '').trim();
  if (!token) {
    return { found: false, commercial_name: null, brand: null, image_url: null, quantity: null };
  }
  const res = await lookupBluesoftEan({
    ean: params.ean,
    token,
    useOpenFoodFacts: false,
    fetchFn: params.fetchFn as unknown as typeof globalThis.fetch,
    timeoutMs: STORE_LOOKUP_TIMEOUT_MS,
  }).catch(() => null);

  if (!res || !res.ok || !res.product) {
    return { found: false, commercial_name: null, brand: null, image_url: null, quantity: null };
  }

  return {
    found: true,
    commercial_name: res.product.descricao || null,
    brand: cleanConsumerBrandName(res.product.marca),
    image_url: sanitizeHttpsUrl(res.product.thumbnail),
    quantity:
      res.product.embalagem_texto ||
      (typeof res.product.peso_liquido_g === 'number' && res.product.peso_liquido_g > 0
        ? `${res.product.peso_liquido_g}g`
        : null),
  };
}

/**
 * Monta o patch comercial preenchendo APENAS campos vazios (ou sobrescrevendo apenas metadados
 * comerciais quando `force === true`), além de herdar `price_basis` e `unidade_efetiva` do
 * `dimensional_profile` da taxonomia e normalizar `tamanho` (`150g`, `1L`, `500ml`, `2,2kg`, `12un`),
 * sem jamais alterar `descricao`, `descricao_original` nem a taxonomia.
 */
export function buildFillOnlyEmptyCommercialPatch(params: {
  existingDoc: Record<string, unknown>;
  recoveredGtin: string | null;
  gtinSource: GtinSource;
  commercialName: string | null;
  brand: string | null;
  imageUrl: string | null;
  enrichmentSource: CommercialEnrichmentSource;
  nowIso: string;
  force?: boolean;
  dimensionalProfile?: { price_basis?: string; unit?: string } | null;
  tamanho?: string | null;
}): Record<string, unknown> {
  const doc = params.existingDoc;
  const patch: Record<string, unknown> = {};
  const force = params.force === true;

  const existingGtin = extractValidCatalogGtin(doc);
  if (!existingGtin && params.recoveredGtin) {
    patch.gtin = params.recoveredGtin;
    patch.ean = params.recoveredGtin;
  }

  if (!readStr(doc, ['gtin_source']) || params.gtinSource !== 'none') {
    patch.gtin_source = existingGtin
      ? (readStr(doc, ['gtin_source']) || 'sefaz')
      : params.gtinSource;
  }

  const existingBrand = readStr(doc, ['brand', 'marca']);
  const origDescForGate4 = readStr(doc, [
    'descricao_original',
    'descricao',
    'descricao_normalizada',
    'nome',
  ]);
  const trustedOrigBrand =
    readStr(doc, ['enrichment_source']) === 'store_catalog'
      ? null
      : existingBrand || null;
  const effectiveBrandForGate4 = !existingBrand || force ? params.brand : existingBrand;
  const isStoreLookupPayload = params.enrichmentSource === 'store_catalog';
  const gate4PatchCheck =
    isStoreLookupPayload && (params.commercialName || effectiveBrandForGate4) && origDescForGate4
      ? validateStoreLookupSemanticCoherence({
          originalDescription: origDescForGate4,
          originalBrand: trustedOrigBrand,
          categoriaMacro: readStr(doc, ['categoria_macro']) || null,
          subcategoria: readStr(doc, ['subcategoria']) || null,
          productTypeKey: readStr(doc, ['product_type_key']) || null,
          ncm: readStr(doc, ['ncm', 'ncm_code']) || null,
          fromExactSefazGtin: Boolean(existingGtin) && readStr(doc, ['gtin_source']) !== 'store_lookup',
          candidateName: params.commercialName || origDescForGate4,
          candidateBrand: effectiveBrandForGate4,
          candidateCategoryPath: readStr(doc, ['store_category_path']) || null,
        })
      : { coherent: true, lock_triggered: null, reason: null, detectedOriginalBrand: null };

  const allowCommercialFields = gate4PatchCheck.coherent;
  if (!allowCommercialFields && params.gtinSource === 'store_lookup' && !existingGtin) {
    delete patch.gtin;
    delete patch.ean;
    patch.gtin_source = 'none';
  }

  const existingCommercialName = readStr(doc, ['commercial_name']);
  if (allowCommercialFields && params.commercialName && (!existingCommercialName || force)) {
    patch.commercial_name = params.commercialName;
  }

  const titleForBrandGuard =
    params.commercialName ||
    readStr(doc, [
      'clean_display_name',
      'commercial_name',
      'descricao_original',
      'descricao',
      'descricao_normalizada',
      'nome',
    ]) ||
    null;
  const existingBrandContaminated =
    Boolean(existingBrand) &&
    isRetailerNetworkBrandContaminatedForTitle(existingBrand, titleForBrandGuard);
  const cleanBrand = cleanConsumerBrandName(params.brand, titleForBrandGuard);
  if (allowCommercialFields && cleanBrand && (!existingBrand || existingBrandContaminated || force)) {
    patch.brand = cleanBrand;
    if (!readStr(doc, ['marca']) || existingBrandContaminated || force) {
      patch.marca = cleanBrand;
    }
  } else if (existingBrandContaminated && !cleanBrand) {
    patch.brand = null;
    patch.marca = null;
  }

  const existingImage = sanitizeHttpsUrl(doc.image_url ?? doc.foto_url ?? doc.thumbnail);
  const safeIncomingImage = sanitizeHttpsUrl(params.imageUrl);
  if (allowCommercialFields && safeIncomingImage && (!existingImage || force)) {
    patch.image_url = safeIncomingImage;
    if (!sanitizeHttpsUrl(doc.foto_url) || force) {
      patch.foto_url = safeIncomingImage;
    }
  }

  // Aplica regra conceitual geral de `price_basis` e `unidade_efetiva`:
  // nunca herda `PER_WEIGHT` da taxonomia sobre SKU com unidade `UN` ou GTIN GS1 válido (não-balança),
  // e corrige automaticamente `PER_WEIGHT` indevido em documentos sem `manual_override: true`.
  const derivedDim = deriveDimensionalFieldsFromTaxonomy(params.dimensionalProfile);
  const effectiveGtinForDim = params.recoveredGtin ?? existingGtin;
  const misclassifiedPerWeight = detectMisclassifiedPerWeightSku(
    doc,
    params.dimensionalProfile
      ? { product_type_key: '', dimensional_profile: params.dimensionalProfile }
      : null,
  );
  const conceptualDim = resolveConceptualPriceBasis({
    rawUnit: readStr(doc, ['unidade_comercial', 'unidade_fiscal', 'unidade_efetiva', 'unidade', 'unit']) || null,
    gtin: effectiveGtinForDim ?? readStr(doc, ['gtin', 'ean', 'barcode', 'id']),
    isWeighableBarcode: doc.is_weighable_barcode === true,
    texts: [
      params.commercialName,
      existingCommercialName,
      readStr(doc, ['clean_display_name', 'descricao_original', 'descricao', 'descricao_normalizada']),
      params.tamanho,
      readStr(doc, ['tamanho']),
    ],
    taxonomyDimensionalProfile: derivedDim
      ? { price_basis: derivedDim.price_basis, unit: derivedDim.unidade_efetiva }
      : (params.dimensionalProfile ?? null),
  });
  if (derivedDim || misclassifiedPerWeight.misclassified || effectiveGtinForDim) {
    const canKeepDerivedDim =
      Boolean(derivedDim) &&
      derivedDim!.price_basis !== 'PER_WEIGHT' &&
      !conceptualDim.is_weighable &&
      !misclassifiedPerWeight.misclassified;
    const targetPriceBasis = canKeepDerivedDim
      ? derivedDim!.price_basis
      : conceptualDim.price_basis;
    const targetUnit = canKeepDerivedDim
      ? derivedDim!.unidade_efetiva
      : conceptualDim.unidade_efetiva;
    if (!readStr(doc, ['price_basis']) || force || misclassifiedPerWeight.misclassified) {
      patch.price_basis = targetPriceBasis;
    }
    if (!readStr(doc, ['unidade_efetiva']) || force || misclassifiedPerWeight.misclassified) {
      patch.unidade_efetiva = targetUnit;
    }
  }

  // Extrai `tamanho` normalizado (`150g`, `1L`, `500ml`, `2,2kg`, `12un`) do título comercial ou fiscal
  const normalizedTamanho =
    params.tamanho ??
    extractNormalizedPackageSize([
      params.commercialName,
      existingCommercialName,
      readStr(doc, ['descricao_original', 'descricao', 'descricao_normalizada']),
    ]);
  if (normalizedTamanho && (!readStr(doc, ['tamanho']) || force)) {
    patch.tamanho = normalizedTamanho;
  }

  patch.enrichment_source =
    params.enrichmentSource !== 'none'
      ? params.enrichmentSource
      : (readStr(doc, ['enrichment_source']) || 'none');
  patch.enrichment_updated_at = params.nowIso;

  return patch;
}

/**
 * Store Firestore concreto para `catalogCommercialEnricher`.
 */
export class FirestoreCatalogCommercialEnricherStore implements CatalogCommercialEnricherStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listCatalogDocs(limit = 1500): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db
      .collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION)
      .limit(limit)
      .get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }));
  }

  async getCatalogDoc(docId: string): Promise<(Record<string, unknown> & { id: string }) | null> {
    const safeId = sanitizeFirestoreDocId(docId);
    const snap = await this.db.collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION).doc(safeId).get();
    return snap.exists ? { id: snap.id, ...(snap.data() as Record<string, unknown>) } : null;
  }

  async patchCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    const safeId = sanitizeFirestoreDocId(docId);
    const canonicalPatch = serializeCanonicalGlobalCatalogPatch(patch, {
      docId: safeId,
      preserveManualOverride: true,
    });
    await this.db
      .collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION)
      .doc(safeId)
      .set(canonicalPatch, { merge: true });
  }

  async listTaxonomyDocs(limit = 800): Promise<ProductTaxonomyCommercialDoc[]> {
    try {
      const snap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).limit(limit).get();
      return snap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Record<string, unknown>),
      })) as unknown as ProductTaxonomyCommercialDoc[];
    } catch {
      return [];
    }
  }

  async listMarketPriceCacheDocs(
    _limit = 1500,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    // Coleção `market_price_cache` aposentada e removida no Firestore (Fase A)
    return [];
  }

  async listDeparaDocs(_limit = 1500): Promise<Array<Record<string, unknown> & { id: string }>> {
    // Coleção `supermarket_depara` aposentada e removida no Firestore (Fase A)
    return [];
  }

  async listSandboxDocs(limit = 1500): Promise<Array<Record<string, unknown> & { id: string }>> {
    try {
      const snap = await this.db.collection(BLUESOFT_SANDBOX_CACHE_COLLECTION).limit(limit).get();
      return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }));
    } catch {
      return [];
    }
  }

  async lookupStoreEanIndexByEans(
    eans: ReadonlyArray<string>,
  ): Promise<
    Map<string, Partial<Record<'mambo' | 'naturaldaterra' | 'paodeacucar', StoreEanIndexLookupHit>>>
  > {
    const out = new Map<
      string,
      Partial<Record<'mambo' | 'naturaldaterra' | 'paodeacucar', StoreEanIndexLookupHit>>
    >();
    const queryGtinsSet = new Set<string>();
    const canonicalByQueryGtin = new Map<string, string>();
    for (const raw of eans) {
      const valid = validateGs1Gtin(raw).gtin_valido;
      if (!valid) continue;
      queryGtinsSet.add(valid);
      canonicalByQueryGtin.set(valid, valid);
      if (valid.length === 12) {
        queryGtinsSet.add(`0${valid}`);
        canonicalByQueryGtin.set(`0${valid}`, valid);
      } else if (valid.length === 13 && valid.startsWith('0')) {
        queryGtinsSet.add(valid.slice(1));
        canonicalByQueryGtin.set(valid.slice(1), valid);
      }
    }
    const queryGtins = Array.from(queryGtinsSet);
    if (queryGtins.length === 0) return out;

    // Redirecionado de `store_ean_index` (aposentada) para `store_sku_index` (Fase A)
    const CHUNK = 30;
    const col = this.db.collection('store_sku_index');
    for (let i = 0; i < queryGtins.length; i += CHUNK) {
      const slice = queryGtins.slice(i, i + CHUNK);
      const snap = await col.where('gtin', 'in', slice).get().catch(() => null);
      if (!snap) continue;
      for (const doc of snap.docs) {
        const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
        const netRaw = readStr(data, ['network']).toLowerCase();
        if (netRaw !== 'mambo' && netRaw !== 'naturaldaterra' && netRaw !== 'paodeacucar') continue;
        const recEan = validateGs1Gtin(data.gtin ?? data.ean).gtin_valido;
        const storeSkuId = readStr(data, ['store_sku_id']);
        const productId = readStr(data, ['product_id']) || storeSkuId;
        const storeProductName = readStr(data, ['store_product_name']);
        if (!recEan || !storeSkuId || !storeProductName) continue;

        const mapKey = canonicalByQueryGtin.get(recEan) ?? recEan;
        const hit: StoreEanIndexLookupHit = {
          ean: recEan,
          network: netRaw,
          store_sku_id: storeSkuId,
          product_id: productId,
          store_product_name: storeProductName,
          updated_at: readStr(data, ['updated_at']) || new Date(0).toISOString(),
        };
        const byNet = out.get(mapKey) ?? {};
        byNet[netRaw] = hit;
        out.set(mapKey, byNet);
      }
    }

    return out;
  }

  async upsertMarketPriceCacheCandidate(
    _candidate: StoreCatalogCandidate,
    _context: { productTypeKey?: string | null; nowIso: string },
  ): Promise<void> {
    // Coleção `market_price_cache` aposentada e removida no Firestore (Fase A): no-op
  }
}

/**
 * Executa a cascata inteligente de enriquecimento comercial com fontes abertas em ordem de confiança:
 * - Prioridade 1: Catálogos Abertos de Varejo (VTEX / GPA / Shopify) por GTIN e por texto + medida
 *   (marca comercial limpa voltada ao consumidor, nome padronizado e foto oficial; recupera EAN quando >= 0.85).
 * - Prioridade 1.5: Cache local de registros já coletados em `bluesoft_cosmos_sandbox` (custo zero de cota).
 * - Prioridade 2: Bluesoft Cosmos / bases de GTIN estruturadas (fallback para EANs fora do sortimento regional).
 * - Prioridade 3: Open Food Facts (por GTIN ou busca textual para alimentos/bebidas) SOMENTE com trava anti-ruído semântica.
 * Preenche automaticamente `price_basis`, `unidade_efetiva` (do `dimensional_profile`) e `tamanho` normalizado,
 * preservando 100% dos registros com `manual_override: true` / `manual_commercial_override: true`.
 */
export async function enrichCatalogMissingEanBatch(
  params?: {
    catalogIds?: ReadonlyArray<string>;
    issuerNetworkByCatalogId?: ReadonlyMap<string, IssuerNetworkSlug>;
    cProdByCatalogId?: ReadonlyMap<string, string>;
    force?: boolean;
    limit?: number;
    offset?: number;
    /** Quando true, revalida apenas itens destravados que já possuem GTIN válido e faltam foto/nome comercial */
    onlyWithValidGtin?: boolean;
    /** Quando true, pula SKUs que já possuem GTIN válido + commercial_name + brand + image_url (evita retrabalho em lote) */
    onlyMissingCommercial?: boolean;
    /** Quando true, consulta exclusivamente a Vitrine das 4 Redes (Mambo, Pão de Açúcar, St. Marche, Natural da Terra) */
    retailOnly?: boolean;
  },
  deps?: CatalogCommercialEnricherDeps,
): Promise<CatalogCommercialBatchSummary> {
  const store = deps?.store ?? new FirestoreCatalogCommercialEnricherStore();
  const fetchFn = deps?.fetchFn ?? globalThis.fetch;
  const offDelayMs = deps?.openFoodFactsDelayMs ?? OPEN_FOOD_FACTS_BATCH_DELAY_MS;
  const enableLiveStoreLookup = deps?.enableLiveStoreLookup ?? true;
  const nowFn = deps?.nowFn ?? (() => new Date());
  const bluesoftLookupFn = deps?.bluesoftLookupFn ?? defaultBluesoftFallbackLookup;

  const force = params?.force === true;
  const onlyWithValidGtin = params?.onlyWithValidGtin === true;
  const onlyMissingCommercial = params?.onlyMissingCommercial === true;
  const retailOnly = params?.retailOnly === true;
  const limit = Math.max(1, Math.min(100, Math.floor(params?.limit ?? 25)));
  const offset = Math.max(0, Math.floor(params?.offset ?? 0));

  const [taxonomyDocs, cacheDocs, deparaDocs, sandboxDocs] = await Promise.all([
    store.listTaxonomyDocs(800),
    store.listMarketPriceCacheDocs(1500),
    store.listDeparaDocs(1500),
    store.listSandboxDocs ? store.listSandboxDocs(1500).catch(() => []) : Promise.resolve([]),
  ]);

  const taxonomyByKey = new Map<string, ProductTaxonomyCommercialDoc>();
  for (const node of taxonomyDocs) {
    if (node.product_type_key) {
      taxonomyByKey.set(node.product_type_key.trim().toLowerCase(), node);
    }
  }

  let docsToInspect: Array<Record<string, unknown> & { id: string }>;
  if (params?.catalogIds && params.catalogIds.length > 0) {
    const fetched = await Promise.all(params.catalogIds.map((id) => store.getCatalogDoc(id)));
    docsToInspect = fetched.filter(
      (d): d is Record<string, unknown> & { id: string } => d !== null,
    );
  } else {
    docsToInspect = await store.listCatalogDocs(1500);
  }

  let weighableSkipped = 0;
  let manualPreserved = 0;
  let alreadyCompleteSkipped = 0;
  let dimensionalFieldsFilled = 0;
  const eligibleDocs: Array<Record<string, unknown> & { id: string }> = [];

  for (const doc of docsToInspect) {
    if (
      doc.excluded_from_supermarket === true ||
      readStr(doc, ['catalog_status']) === 'out_of_scope' ||
      !evaluateSupermarketScopeGate({
        ncm: readStr(doc, ['ncm', 'ncm_code']) || null,
        description: readStr(doc, ['descricao_original', 'descricao', 'nome']) || null,
        categoriaMacro: readStr(doc, ['categoria_macro']) || null,
        subcategoria: readStr(doc, ['subcategoria']) || null,
        productTypeKey: readStr(doc, ['product_type_key']) || null,
      }).in_scope
    ) {
      alreadyCompleteSkipped += 1;
      continue;
    }
    if (onlyWithValidGtin) {
      if (doc.manual_override === true || doc.manual_commercial_override === true) {
        manualPreserved += 1;
        continue;
      }
      const existingValidGtin = extractValidCatalogGtin(doc);
      if (!existingValidGtin) {
        alreadyCompleteSkipped += 1;
        continue;
      }
      const ptk = readStr(doc, ['product_type_key']).toLowerCase();
      const taxNode = ptk ? taxonomyByKey.get(ptk) ?? null : null;
      if (isWeighableCatalogItem(doc, taxNode)) {
        weighableSkipped += 1;
        continue;
      }
      const hasCommercialName = readStr(doc, ['commercial_name']).length > 0;
      const hasImage = sanitizeHttpsUrl(doc.image_url ?? doc.foto_url ?? doc.thumbnail) !== null;
      if (!force && hasCommercialName && hasImage) {
        alreadyCompleteSkipped += 1;
        continue;
      }
      eligibleDocs.push(doc);
      continue;
    }

    const check = isCatalogItemEligibleForMissingEanBatch(doc, taxonomyByKey, force, nowFn());
    if (!check.eligible) {
      if (check.reason === 'manual_override') {
        manualPreserved += 1;
      } else if (check.reason === 'weighable') {
        weighableSkipped += 1;
        // Em re-execução forçada (Reclassificar e Re-enriquecer), preenche apenas campos dimensionais
        // (`price_basis`, `unidade_efetiva`, `tamanho`) em pesáveis destravados, sem NUNCA puxar GTIN/foto/nome comercial.
        if (force && offset === 0 && doc.manual_override !== true && doc.manual_commercial_override !== true) {
          const ptk = readStr(doc, ['product_type_key']).toLowerCase();
          const taxNode = ptk ? taxonomyByKey.get(ptk) ?? null : null;
          const derived = deriveDimensionalFieldsFromTaxonomy(taxNode?.dimensional_profile ?? null);
          const fiscalDesc = readStr(doc, ['descricao_original', 'descricao', 'descricao_normalizada']);
          const tamanho = extractNormalizedPackageSize([fiscalDesc]);
          const dimPatch: Record<string, unknown> = {};
          if (derived) {
            dimPatch.price_basis = derived.price_basis;
            dimPatch.unidade_efetiva = derived.unidade_efetiva;
          }
          if (tamanho) {
            dimPatch.tamanho = tamanho;
          }
          if (Object.keys(dimPatch).length > 0) {
            await store.patchCatalogDoc(doc.id, dimPatch);
            dimensionalFieldsFilled += 1;
          }
        }
      } else {
        alreadyCompleteSkipped += 1;
      }
      continue;
    }

    if (onlyMissingCommercial) {
      const existingValidGtin = extractValidCatalogGtin(doc);
      const hasCommercialName = readStr(doc, ['commercial_name']).length > 0;
      const hasImage = sanitizeHttpsUrl(doc.image_url ?? doc.foto_url ?? doc.thumbnail) !== null;
      const hasBrand = normalizeBrand(doc.brand ?? doc.marca) !== null;
      if (existingValidGtin && hasCommercialName && hasImage && hasBrand) {
        alreadyCompleteSkipped += 1;
        continue;
      }
    }

    eligibleDocs.push(doc);
  }

  // Prioriza itens sem EAN antes de itens que já têm EAN mas faltam foto/nome comercial (ordem determinística por id)
  eligibleDocs.sort((a, b) => {
    const aHas = extractValidCatalogGtin(a) ? 1 : 0;
    const bHas = extractValidCatalogGtin(b) ? 1 : 0;
    if (aHas !== bHas) return aHas - bHas;
    return a.id.localeCompare(b.id);
  });

  const batchDocs = eligibleDocs.slice(offset, offset + limit);
  const nextOffset = offset + batchDocs.length;
  const remainingEligible = Math.max(0, eligibleDocs.length - nextOffset);

  const normalizeGtinCollisionKey = (gtin: string): string =>
    gtin.replace(/\D/g, '').replace(/^0+/, '');

  // Mapa global de posse de GTINs válidos existentes no catálogo para bloquear colisões entre SKUs distintos
  const gtinOwners = new Map<string, string>();
  for (const existingDoc of docsToInspect) {
    const validExistingGtin = extractValidCatalogGtin(existingDoc);
    if (!validExistingGtin) continue;
    const key = normalizeGtinCollisionKey(validExistingGtin);
    if (key && !gtinOwners.has(key)) {
      gtinOwners.set(key, existingDoc.id);
    }
  }

  // Pré-carrega em lote único O(1) todos os vínculos determinísticos de `store_ean_index`
  // para os SKUs do lote que já possuem EAN, evitando buscas textuais e chamadas de IA desnecessárias.
  const batchExistingGtins = batchDocs
    .map((d) => extractValidCatalogGtin(d))
    .filter((g): g is string => Boolean(g));
  const rawStoreEanIndexMap =
    batchExistingGtins.length > 0 && typeof store.lookupStoreEanIndexByEans === 'function'
      ? await store.lookupStoreEanIndexByEans(batchExistingGtins).catch(() => new Map())
      : new Map<
          string,
          Partial<Record<'mambo' | 'naturaldaterra' | 'paodeacucar', StoreEanIndexLookupHit>>
        >();
  const storeEanIndexByCollisionKey = new Map<
    string,
    Partial<Record<'mambo' | 'naturaldaterra' | 'paodeacucar', StoreEanIndexLookupHit>>
  >();
  for (const [hitEan, byNet] of rawStoreEanIndexMap.entries()) {
    storeEanIndexByCollisionKey.set(hitEan, byNet);
    const colKey = normalizeGtinCollisionKey(hitEan);
    if (colKey) {
      storeEanIndexByCollisionKey.set(colKey, {
        ...(storeEanIndexByCollisionKey.get(colKey) ?? {}),
        ...byNet,
      });
    }
  }

  let eansRecovered = 0;
  let enrichedCommercial = 0;
  let storeCatalogEnriched = 0;
  let bluesoftCosmosEnriched = 0;
  let openFoodFactsEnriched = 0;
  let offRejectedByGuard = 0;
  let eanCollisionsBlocked = 0;
  let noMatchCount = 0;
  let offCallsMade = 0;
  let offSerialChain: Promise<void> = Promise.resolve();
  const outcomesByIndex: Array<CatalogCommercialItemOutcome | undefined> = new Array(batchDocs.length);

  const effectiveConcurrency = Math.max(
    1,
    Math.min(4, Math.floor(deps?.storeLookupConcurrency ?? 2)),
  );
  const effectiveJitterMs =
    deps?.storeLookupJitterMs !== undefined
      ? Math.max(0, Math.min(1000, Math.floor(deps.storeLookupJitterMs)))
      : deps?.storeSearchFn || deps?.fetchFn
        ? 0
        : 120;

  const scheduleOffCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = offSerialChain;
    let release!: () => void;
    offSerialChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      if (offCallsMade > 0 && offDelayMs > 0) {
        await sleepMs(offDelayMs);
      }
      offCallsMade += 1;
      return await fn();
    } finally {
      release();
    }
  };

  const processBatchDoc = async (doc: Record<string, unknown> & { id: string }, slotIndex: number) => {
    const descricao =
      readStr(doc, ['clean_display_name', 'descricao_normalizada', 'descricao', 'nome', 'descricao_original']) ||
      doc.id;
    const categoriaMacro = readStr(doc, ['categoria_macro']);
    const subcategoria = readStr(doc, ['subcategoria']);
    const ptk = readStr(doc, ['product_type_key']).toLowerCase();
    const taxNode = ptk ? taxonomyByKey.get(ptk) ?? null : null;
    const existingGtin = extractValidCatalogGtin(doc);
    const existingBrand = readStr(doc, ['brand', 'marca']);
    const cProd =
      params?.cProdByCatalogId?.get(doc.id) ??
      (readStr(doc, ['codigo_interno_loja']) || null);

    // Determina rede emissora a partir do parâmetro de ingestão ou metadados do documento
    const explicitIssuer = params?.issuerNetworkByCatalogId?.get(doc.id);
    const inferredIssuer: IssuerNetworkSlug =
      explicitIssuer ??
      identifyIssuerNetworkFromReceipt({
        estabelecimento: readStr(doc, ['issuer_network_slug', 'last_store', 'gpc', 'source']),
      });

    const prioritizedNetworks = buildPrioritizedNetworksOrder(inferredIssuer);

    const fiscalDescription =
      readStr(doc, ['descricao_original', 'descricao', 'descricao_normalizada', 'nome']) || doc.id;
    const expandedFiscalDescription = expandFiscalReceiptText(fiscalDescription);
    const cleanDisplayName = readStr(doc, ['clean_display_name']);
    const existingOrExtractedSize =
      readStr(doc, ['tamanho']) ||
      extractNormalizedPackageSize([cleanDisplayName, expandedFiscalDescription, fiscalDescription]);

    const primaryCleanQuery = (() => {
      if (!cleanDisplayName) return '';
      if (
        existingOrExtractedSize &&
        !cleanDisplayName
          .toLowerCase()
          .replace(/\s+/g, '')
          .includes(existingOrExtractedSize.toLowerCase().replace(/\s+/g, ''))
      ) {
        return `${cleanDisplayName} ${existingOrExtractedSize}`.trim();
      }
      return cleanDisplayName;
    })();

    const searchQueries: string[] = [];
    const pushUniqueQuery = (q: string) => {
      const trimmed = q.trim();
      if (!trimmed) return;
      if (searchQueries.some((existingQ) => existingQ.toUpperCase() === trimmed.toUpperCase())) {
        return;
      }
      searchQueries.push(trimmed);
    };
    if (primaryCleanQuery) pushUniqueQuery(primaryCleanQuery);
    if (cleanDisplayName) pushUniqueQuery(cleanDisplayName);
    if (expandedFiscalDescription) pushUniqueQuery(expandedFiscalDescription);
    if (descricao) pushUniqueQuery(descricao);
    if (taxNode?.search_aliases && Array.isArray(taxNode.search_aliases)) {
      for (const alias of taxNode.search_aliases.slice(0, 2)) {
        if (typeof alias === 'string' && alias.trim().length > 1) {
          pushUniqueQuery(alias);
        }
      }
    }

    const canonicalName =
      taxNode?.produto_generico ?? readStr(doc, ['produto_generico', 'product_type_label']);
    const searchAliases = Array.isArray(taxNode?.search_aliases) ? taxNode.search_aliases : null;
    const enableAiVerification = deps?.enableAiVerification !== false;
    const runAiVerify: CommercialMatchAiVerifyFn =
      deps?.aiVerifyMatchFn ?? verifyCommercialProductMatchWithGemini;

    let recoveredGtin: string | null = null;
    let bestStoreCandidate: StoreCatalogCandidate | null = null;
    let bestVisualOnlyCandidate: {
      candidate: StoreCatalogCandidate;
      confidence: number;
    } | null = null;
    const getBestStoreCandidate = (): StoreCatalogCandidate | null => bestStoreCandidate;
    const getBestVisualOnlyCandidate = (): {
      candidate: StoreCatalogCandidate;
      confidence: number;
    } | null => bestVisualOnlyCandidate;
    let lastPlausibility: StoreEanRecoveryPlausibilityResult | undefined;
    let eanCollisionBlockedForItem = false;
    let offGuardRejectedForItem = false;
    let hadTransientLookupError = false;

    const misclassifiedPerWeight = detectMisclassifiedPerWeightSku(doc, taxNode);
    const isBulkWeighable =
      !misclassifiedPerWeight.misclassified && isWeighableCatalogItem(doc, taxNode);

    const progressiveRetailQueries = buildProgressiveRetailQueries(
      searchQueries,
      existingOrExtractedSize,
    );

    const evaluateCandidateListForNetwork = async (
      candidates: ReadonlyArray<StoreCatalogCandidate>,
    ): Promise<boolean> => {
      let acceptedAny = false;
      for (const cand of candidates) {
        const candValidGtin = validateGs1Gtin(cand.gtin).gtin_valido;

        if (!existingGtin) {
          // Candidato sem GTIN válido: só pode preencher metadados visuais (foto/título/marca)
          // se passar com alta confiança determinística (>= 0.85) ou confirmação Regra F,
          // mantendo gtin: null / gtin_source: 'none' e nunca sobrepondo candidato com GTIN válido.
          if (!candValidGtin) {
            if (cand.image_url || cand.name) {
              const visualCheck = evaluateStoreEanRecoveryPlausibility({
                itemDescription: fiscalDescription,
                cleanDisplayName: cleanDisplayName || null,
                itemUnit: readStr(doc, ['unidade_efetiva', 'unidade']) || null,
                itemBrand: existingBrand || null,
                categoriaMacro,
                subcategoria,
                productTypeKey: ptk,
                canonicalName: canonicalName || null,
                searchAliases,
                dimensionalProfile: taxNode?.dimensional_profile ?? null,
                mappedStoreCategories: taxNode?.mapped_store_categories ?? null,
                manualOverride: doc.manual_override === true,
                manualCommercialOverride: doc.manual_commercial_override === true,
                requireCandidateGtin: false,
                candidate: {
                  redeSlug: cand.rede_slug,
                  gtin: null,
                  name: cand.name,
                  brand: cand.brand,
                  storeCategoryPath: cand.store_category_path,
                  netQuantityValue: cand.net_quantity_value,
                  netQuantityUnit: cand.net_quantity_unit,
                },
              });
              const visualConfidence = visualCheck.confidence ?? 0;
              if (visualCheck.plausible && visualConfidence >= 0.85) {
                if (
                  !bestVisualOnlyCandidate ||
                  visualConfidence > bestVisualOnlyCandidate.confidence
                ) {
                  bestVisualOnlyCandidate = {
                    candidate: cand,
                    confidence: visualConfidence,
                  };
                }
                continue;
              }
              if (
                visualCheck.plausible &&
                visualConfidence >= 0.78 &&
                enableAiVerification &&
                deps?.aiVerifyMatchFn
              ) {
                const aiVerdict = await runAiVerify({
                  fiscalDescription,
                  expandedFiscalDescription,
                  canonicalName: canonicalName || null,
                  categoriaMacro: categoriaMacro || null,
                  subcategoria: subcategoria || null,
                  candidateName: cand.name,
                  candidateBrand: cand.brand,
                  candidateCategory: cand.store_category_path,
                  candidateGtin: null,
                });
                if (aiVerdict.same_product) {
                  if (
                    !bestVisualOnlyCandidate ||
                    visualConfidence > bestVisualOnlyCandidate.confidence
                  ) {
                    bestVisualOnlyCandidate = {
                      candidate: cand,
                      confidence: visualConfidence,
                    };
                  }
                  continue;
                }
              }
            }
            lastPlausibility = {
              plausible: false,
              confidence: 0,
              needs_ai_verification: false,
              reason: 'Regra A: candidato de vitrine sem GTIN válido descartado.',
              lock_triggered: 'invalid_gtin',
            };
            continue;
          }

          // Trava anti-colisão de EAN entre SKUs distintos do global_products_catalog
          const candCollisionKey = normalizeGtinCollisionKey(candValidGtin);
          const existingOwnerDocId = candCollisionKey ? gtinOwners.get(candCollisionKey) : undefined;
          if (existingOwnerDocId && existingOwnerDocId !== doc.id) {
            eanCollisionBlockedForItem = true;
            eanCollisionsBlocked += 1;
            lastPlausibility = {
              plausible: false,
              confidence: 0,
              needs_ai_verification: false,
              reason: `Colisão de EAN bloqueada: GTIN ${candValidGtin} já pertence ao SKU ${existingOwnerDocId}.`,
              lock_triggered: 'ean_collision',
            };
            continue;
          }

          const check = evaluateStoreEanRecoveryPlausibility({
            itemDescription: fiscalDescription,
            cleanDisplayName: cleanDisplayName || null,
            itemUnit: readStr(doc, ['unidade_efetiva', 'unidade']) || null,
            itemBrand: existingBrand || null,
            categoriaMacro,
            subcategoria,
            productTypeKey: ptk,
            canonicalName: canonicalName || null,
            searchAliases,
            dimensionalProfile: taxNode?.dimensional_profile ?? null,
            mappedStoreCategories: taxNode?.mapped_store_categories ?? null,
            manualOverride: doc.manual_override === true,
            manualCommercialOverride: doc.manual_commercial_override === true,
            requireCandidateGtin: true,
            candidate: {
              redeSlug: cand.rede_slug,
              gtin: candValidGtin,
              name: cand.name,
              brand: cand.brand,
              storeCategoryPath: cand.store_category_path,
              netQuantityValue: cand.net_quantity_value,
              netQuantityUnit: cand.net_quantity_unit,
            },
          });
          lastPlausibility = check;
          if (!check.plausible) {
            continue;
          }

          // Match de alta confiança (>= 0.85) é aprovado diretamente; faixa intermediária (0.70–0.84) passa na Regra F
          if (check.needs_ai_verification && enableAiVerification) {
            const aiVerdict = await runAiVerify({
              fiscalDescription,
              expandedFiscalDescription,
              canonicalName: canonicalName || null,
              categoriaMacro: categoriaMacro || null,
              subcategoria: subcategoria || null,
              candidateName: cand.name,
              candidateBrand: cand.brand,
              candidateCategory: cand.store_category_path,
              candidateGtin: candValidGtin,
            });
            if (!aiVerdict.same_product) {
              lastPlausibility = {
                ...check,
                plausible: false,
                reason: `Regra F (${aiVerdict.model}): ${aiVerdict.reason}`,
              };
              continue;
            }
          }

          // Revalida posse logo antes de reservar o EAN para evitar corrida entre workers concorrentes
          const postAiOwner = candCollisionKey ? gtinOwners.get(candCollisionKey) : undefined;
          if (postAiOwner && postAiOwner !== doc.id) {
            eanCollisionBlockedForItem = true;
            eanCollisionsBlocked += 1;
            lastPlausibility = {
              plausible: false,
              confidence: 0,
              needs_ai_verification: false,
              reason: `Colisão de EAN bloqueada: GTIN ${candValidGtin} já reservado por ${postAiOwner}.`,
              lock_triggered: 'ean_collision',
            };
            continue;
          }
          if (candCollisionKey) {
            gtinOwners.set(candCollisionKey, doc.id);
          }

          recoveredGtin = candValidGtin;
          bestStoreCandidate = cand;
          acceptedAny = true;
          break;
        } else {
          // Item já possui EAN válido da SEFAZ (nunca sobrescreve):
          if (candValidGtin && !gtinsMatchEquivalent(candValidGtin, existingGtin)) {
            continue;
          }

          if (candValidGtin && gtinsMatchEquivalent(candValidGtin, existingGtin)) {
            // Match exato de GTIN na vitrine da rede -> valida apenas contra conflitos graves reais
            const auditCheck = evaluateExistingEnrichmentAuditPlausibility({
              itemDescription: fiscalDescription,
              itemUnit: readStr(doc, ['unidade_efetiva', 'unidade']) || null,
              categoriaMacro,
              subcategoria,
              canonicalName: canonicalName || null,
              searchAliases,
              dimensionalProfile: taxNode?.dimensional_profile ?? null,
              manualOverride: doc.manual_override === true,
              manualCommercialOverride: doc.manual_commercial_override === true,
              candidate: {
                gtin: existingGtin,
                name: cand.name,
                brand: cand.brand,
                storeCategoryPath: cand.store_category_path,
                netQuantityValue: cand.net_quantity_value,
                netQuantityUnit: cand.net_quantity_unit,
              },
            });
            lastPlausibility = auditCheck;
            if (!auditCheck.plausible) {
              continue;
            }
            acceptedAny = true;
            if (!bestStoreCandidate) {
              bestStoreCandidate = { ...cand };
            } else {
              if (!bestStoreCandidate.name && cand.name) bestStoreCandidate.name = cand.name;
              if (!bestStoreCandidate.brand && cand.brand) bestStoreCandidate.brand = cand.brand;
              if (!bestStoreCandidate.image_url && cand.image_url) {
                bestStoreCandidate.image_url = cand.image_url;
              }
              if (!bestStoreCandidate.store_category_path && cand.store_category_path) {
                bestStoreCandidate.store_category_path = cand.store_category_path;
              }
            }
            if (bestStoreCandidate.name && bestStoreCandidate.brand && bestStoreCandidate.image_url) {
              break;
            }
            continue;
          }

          if (cand.name || cand.image_url || cand.brand) {
            const auditCheck = evaluateExistingEnrichmentAuditPlausibility({
              itemDescription: fiscalDescription,
              itemUnit: readStr(doc, ['unidade_efetiva', 'unidade']) || null,
              categoriaMacro,
              subcategoria,
              canonicalName: canonicalName || null,
              searchAliases,
              dimensionalProfile: taxNode?.dimensional_profile ?? null,
              manualOverride: doc.manual_override === true,
              manualCommercialOverride: doc.manual_commercial_override === true,
              candidate: {
                gtin: existingGtin,
                name: cand.name,
                brand: cand.brand,
                storeCategoryPath: cand.store_category_path,
                netQuantityValue: cand.net_quantity_value,
                netQuantityUnit: cand.net_quantity_unit,
              },
            });
            const textOverlap = Math.max(
              scoreTextOverlap(expandedFiscalDescription, cand.name),
              scoreTextOverlap(fiscalDescription, cand.name),
              cleanDisplayName ? scoreTextOverlap(cleanDisplayName, cand.name) : 0,
            );
            lastPlausibility = auditCheck;
            if (!auditCheck.plausible || textOverlap < 0.4) {
              continue;
            }
            acceptedAny = true;
            if (!bestStoreCandidate) {
              bestStoreCandidate = { ...cand };
            } else {
              if (!bestStoreCandidate.name && cand.name) bestStoreCandidate.name = cand.name;
              if (!bestStoreCandidate.brand && cand.brand) bestStoreCandidate.brand = cand.brand;
              if (!bestStoreCandidate.image_url && cand.image_url) {
                bestStoreCandidate.image_url = cand.image_url;
              }
              if (!bestStoreCandidate.store_category_path && cand.store_category_path) {
                bestStoreCandidate.store_category_path = cand.store_category_path;
              }
            }
            if (bestStoreCandidate.name && bestStoreCandidate.brand && bestStoreCandidate.image_url) {
              break;
            }
          }
        }
      }
      return acceptedAny;
    };

    // =========================================================================
    // PRIORIDADE 1 — CATÁLOGOS ABERTOS DAS 4 REDES ATUAIS (MAMBO, GPA, ST. MARCHE, NATURAL DA TERRA)
    // Consulta primeiro por GTIN (quando presente) e por `clean_display_name` + gramatura
    // (quando ausente), pois trazem marca comercial limpa, título padronizado e foto oficial.
    // Se os candidatos do cache local forem rejeitados na plausibilidade, destrava a busca ao vivo.
    // Proibição absoluta de enriquecer itens pesáveis a granel (`PER_WEIGHT`).
    // =========================================================================
    const needsStoreLookup =
      force ||
      !existingGtin ||
      !readStr(doc, ['commercial_name']) ||
      !readStr(doc, ['brand', 'marca']) ||
      !sanitizeHttpsUrl(doc.image_url ?? doc.foto_url ?? doc.thumbnail);

    if (needsStoreLookup && !isBulkWeighable) {
      const eanIndexHitsForDoc = existingGtin
        ? (storeEanIndexByCollisionKey.get(existingGtin) ??
          storeEanIndexByCollisionKey.get(normalizeGtinCollisionKey(existingGtin)) ??
          null)
        : null;

      const cacheByNetwork = new Map<KnownNetworkSlug, StoreCatalogCandidate[]>();
      for (const redeSlug of prioritizedNetworks) {
        const idxHit =
          eanIndexHitsForDoc &&
          (redeSlug === 'mambo' || redeSlug === 'naturaldaterra' || redeSlug === 'paodeacucar')
            ? (eanIndexHitsForDoc[redeSlug] ?? null)
            : null;

        const localMatches = findCandidatesInLocalCaches({
          redeSlug,
          productTypeKey: ptk,
          queries: idxHit ? [] : searchQueries,
          cProd: idxHit?.store_sku_id ?? cProd,
          gtin: existingGtin,
          cacheDocs,
          deparaDocs,
        });

        if (idxHit && existingGtin) {
          const matchingCached =
            localMatches.find(
              (c) =>
                (c.sku && c.sku === idxHit.store_sku_id) ||
                gtinsMatchEquivalent(validateGs1Gtin(c.gtin).gtin_valido, existingGtin),
            ) ?? null;

          const deterministicCandidate: StoreCatalogCandidate = {
            rede_slug: redeSlug,
            gtin: existingGtin,
            sku: idxHit.store_sku_id,
            name: matchingCached?.name || idxHit.store_product_name,
            brand: matchingCached?.brand ?? (existingBrand || null),
            image_url: matchingCached?.image_url ?? null,
            store_category_path: matchingCached?.store_category_path ?? null,
            effective_price: matchingCached?.effective_price,
            regular_price: matchingCached?.regular_price,
            available: matchingCached?.available,
            source_url: matchingCached?.source_url,
            origin: 'cache',
          };
          cacheByNetwork.set(redeSlug, [deterministicCandidate, ...localMatches]);
        } else {
          cacheByNetwork.set(redeSlug, localMatches);
        }
      }

      // Quando o SKU já tem GTIN válido, prioriza primeiro as redes resolvidas deterministicamente
      // em `store_ean_index`, depois as que têm match EXATO de GTIN no cache local.
      const orderedNetworksForLookup = existingGtin
        ? [...prioritizedNetworks].sort((a, b) => {
            const aIndexed =
              eanIndexHitsForDoc &&
              (a === 'mambo' || a === 'naturaldaterra' || a === 'paodeacucar') &&
              eanIndexHitsForDoc[a]
                ? 2
                : 0;
            const bIndexed =
              eanIndexHitsForDoc &&
              (b === 'mambo' || b === 'naturaldaterra' || b === 'paodeacucar') &&
              eanIndexHitsForDoc[b]
                ? 2
                : 0;
            if (aIndexed !== bIndexed) return bIndexed - aIndexed;

            const aExact = (cacheByNetwork.get(a) ?? []).some((c) =>
              gtinsMatchEquivalent(validateGs1Gtin(c.gtin).gtin_valido, existingGtin),
            )
              ? 1
              : 0;
            const bExact = (cacheByNetwork.get(b) ?? []).some((c) =>
              gtinsMatchEquivalent(validateGs1Gtin(c.gtin).gtin_valido, existingGtin),
            )
              ? 1
              : 0;
            return bExact - aExact;
          })
        : prioritizedNetworks;

      for (const redeSlug of orderedNetworksForLookup) {
        const idxHitForNetwork =
          eanIndexHitsForDoc &&
          (redeSlug === 'mambo' || redeSlug === 'naturaldaterra' || redeSlug === 'paodeacucar')
            ? (eanIndexHitsForDoc[redeSlug] ?? null)
            : null;

        const cacheCandidates = cacheByNetwork.get(redeSlug) ?? [];
        const matchedInCache =
          cacheCandidates.length > 0
            ? await evaluateCandidateListForNetwork(cacheCandidates)
            : false;

        const bestAfterCache = getBestStoreCandidate();
        const isFullyResolvedAfterCache = Boolean(
          recoveredGtin ||
            (existingGtin &&
              bestAfterCache &&
              bestAfterCache.name &&
              bestAfterCache.brand &&
              bestAfterCache.image_url),
        );

        if (isFullyResolvedAfterCache) {
          recordExternalApiCacheHitSaved(redeSlug as Parameters<typeof recordExternalApiCacheHitSaved>[0]);
          break;
        }

        // Se o item já foi resolvido deterministicamente em `store_ean_index` no Pão de Açúcar
        // (onde `/pa/search/search` por EAN retorna 404), nunca dispara `catalog_live_search_text`.
        if (idxHitForNetwork && redeSlug === 'paodeacucar' && matchedInCache) {
          recordExternalApiCacheHitSaved(redeSlug as Parameters<typeof recordExternalApiCacheHitSaved>[0]);
          continue;
        }

        // Destrava a consulta ao vivo sempre que o cache estiver vazio OU nenhum candidato do cache
        // tiver passado na validação de plausibilidade (ou faltar metadado em SKU com GTIN).
        const shouldQueryLive =
          !matchedInCache ||
          Boolean(
            existingGtin &&
              (!bestAfterCache ||
                !bestAfterCache.name ||
                !bestAfterCache.brand ||
                !bestAfterCache.image_url),
          );

        if (shouldQueryLive && deps?.storeSearchFn) {
          if (effectiveJitterMs > 0) {
            await sleepMs(Math.floor(Math.random() * effectiveJitterMs));
          }
          // Quando há match determinístico em `store_ean_index`, envia `queries: []` e `cProd: store_sku_id`
          // eliminando qualquer busca textual ambígua.
          const liveCandidates = await deps
            .storeSearchFn({
              redeSlug,
              queries: idxHitForNetwork ? [] : searchQueries,
              cProd: idxHitForNetwork?.store_sku_id ?? cProd,
              gtin: existingGtin,
            })
            .catch(() => {
              hadTransientLookupError = true;
              return [] as StoreCatalogCandidate[];
            });
          if (liveCandidates.length > 0) {
            await evaluateCandidateListForNetwork(liveCandidates);
          }
        } else if (shouldQueryLive && enableLiveStoreLookup) {
          if (effectiveJitterMs > 0) {
            await sleepMs(Math.floor(Math.random() * effectiveJitterMs));
          }
          const liveResult = await searchLiveRetailerApi({
            redeSlug,
            queries: idxHitForNetwork
              ? []
              : progressiveRetailQueries.length > 0
                ? progressiveRetailQueries
                : [primaryCleanQuery || expandedFiscalDescription || searchQueries[0] || descricao],
            gtin: existingGtin,
            deterministicStoreSkuId: idxHitForNetwork?.store_sku_id ?? null,
            skipTextSearch: Boolean(idxHitForNetwork),
            fetchFn,
          });
          if (liveResult.hadTransientError) {
            hadTransientLookupError = true;
          }
          if (liveResult.candidates.length > 0) {
            const acceptedLive = await evaluateCandidateListForNetwork(liveResult.candidates);
            // Write-back compartilhado no `market_price_cache` para reaproveitamento entre usuários
            const winner = getBestStoreCandidate();
            if (acceptedLive && winner && winner.origin === 'live_api' && winner.rede_slug === redeSlug) {
              const wbIso = nowFn().toISOString();
              cacheDocs.push({
                id: `${winner.rede_slug}__${winner.gtin ?? winner.sku ?? winner.name}`,
                rede_slug: winner.rede_slug,
                product_type_key: ptk || undefined,
                descricao: winner.name,
                product_name: winner.name,
                gtin: winner.gtin ?? undefined,
                sku: winner.sku ?? undefined,
                brand: winner.brand ?? undefined,
                image_url: winner.image_url ?? undefined,
                store_category_path: winner.store_category_path ?? undefined,
                updated_at: wbIso,
              });
              if (typeof store.upsertMarketPriceCacheCandidate === 'function') {
                await store
                  .upsertMarketPriceCacheCandidate(winner, {
                    productTypeKey: ptk || null,
                    nowIso: wbIso,
                  })
                  .catch(() => undefined);
              }
            }
          }
        }

        const bestAfterLive = getBestStoreCandidate();
        if (
          recoveredGtin ||
          (existingGtin &&
            bestAfterLive &&
            bestAfterLive.name &&
            bestAfterLive.brand &&
            bestAfterLive.image_url)
        ) {
          break;
        }
      }
    }

    // =========================================================================
    // PRIORIDADE 1.5 — CACHE LOCAL DO SANDBOX (`bluesoft_cosmos_sandbox`, custo zero de cota)
    // Reaproveita registros já consultados no sandbox (Bluesoft/OFF) que passem na mesma
    // validação rigorosa de plausibilidade e anti-colisão antes de disparar novas chamadas externas.
    // =========================================================================
    let sandboxFallbackMeta: {
      commercialName: string | null;
      brand: string | null;
      imageUrl: string | null;
      source: CommercialEnrichmentSource;
    } | null = null;

    if (!isBulkWeighable && sandboxDocs.length > 0) {
      const bestBeforeSandbox = getBestStoreCandidate();
      const needsSandboxForGtin = !existingGtin && !recoveredGtin;
      const needsSandboxForMeta =
        Boolean(existingGtin) &&
        (!bestBeforeSandbox?.name || !bestBeforeSandbox?.brand || !bestBeforeSandbox?.image_url);

      if (needsSandboxForGtin || needsSandboxForMeta) {
        const sandboxCandidates: Array<{
          gtin: string;
          name: string;
          brand: string | null;
          imageUrl: string | null;
          source: CommercialEnrichmentSource;
          score: number;
        }> = [];

        for (const sDoc of sandboxDocs) {
          const sGtin = validateGs1Gtin(sDoc.gtin).gtin_valido;
          if (!sGtin) continue;
          const sName = readStr(sDoc, ['description', 'commercial_name', 'name']);
          if (!sName) continue;
          const sBrand = cleanConsumerBrandName(
            readStr(sDoc, ['brand_name', 'brand']) || null,
            sName,
          );
          const sImage = sanitizeHttpsUrl(sDoc.thumbnail ?? sDoc.image_url);
          const sProvider = readStr(sDoc, ['provider']).toUpperCase();
          const sSource: CommercialEnrichmentSource =
            sProvider === 'OPEN_FOOD_FACTS' ? 'open_food_facts' : 'bluesoft_cosmos';

          if (existingGtin) {
            if (gtinsMatchEquivalent(sGtin, existingGtin)) {
              sandboxCandidates.push({
                gtin: sGtin,
                name: sName,
                brand: sBrand,
                imageUrl: sImage,
                source: sSource,
                score: 100,
              });
            }
          } else {
            const directCatalogLink = readStr(sDoc, ['source_catalog_id']) === doc.id ? 0.25 : 0;
            const overlap = Math.max(
              scoreTextOverlap(expandedFiscalDescription, sName),
              cleanDisplayName ? scoreTextOverlap(cleanDisplayName, sName) : 0,
            );
            if (overlap >= 0.35 || directCatalogLink > 0) {
              sandboxCandidates.push({
                gtin: sGtin,
                name: sName,
                brand: sBrand,
                imageUrl: sImage,
                source: sSource,
                score: overlap + directCatalogLink,
              });
            }
          }
        }

        sandboxCandidates.sort((a, b) => b.score - a.score);

        for (const sCand of sandboxCandidates.slice(0, 5)) {
          if (existingGtin) {
            const auditCheck = evaluateExistingEnrichmentAuditPlausibility({
              itemDescription: fiscalDescription,
              itemUnit: readStr(doc, ['unidade_efetiva', 'unidade']) || null,
              categoriaMacro,
              subcategoria,
              canonicalName: canonicalName || null,
              searchAliases,
              dimensionalProfile: taxNode?.dimensional_profile ?? null,
              manualOverride: doc.manual_override === true,
              manualCommercialOverride: doc.manual_commercial_override === true,
              candidate: {
                gtin: existingGtin,
                name: sCand.name,
                brand: sCand.brand,
              },
            });
            if (!auditCheck.plausible) continue;
            sandboxFallbackMeta = {
              commercialName: sCand.name,
              brand: sCand.brand,
              imageUrl: sCand.imageUrl,
              source: sCand.source,
            };
            break;
          } else {
            const candCollisionKey = normalizeGtinCollisionKey(sCand.gtin);
            const existingOwnerDocId = candCollisionKey ? gtinOwners.get(candCollisionKey) : undefined;
            if (existingOwnerDocId && existingOwnerDocId !== doc.id) {
              eanCollisionBlockedForItem = true;
              eanCollisionsBlocked += 1;
              continue;
            }
            const check = evaluateStoreEanRecoveryPlausibility({
              itemDescription: fiscalDescription,
              cleanDisplayName: cleanDisplayName || null,
              itemUnit: readStr(doc, ['unidade_efetiva', 'unidade']) || null,
              itemBrand: existingBrand || null,
              categoriaMacro,
              subcategoria,
              productTypeKey: ptk,
              canonicalName: canonicalName || null,
              searchAliases,
              dimensionalProfile: taxNode?.dimensional_profile ?? null,
              mappedStoreCategories: null,
              manualOverride: doc.manual_override === true,
              manualCommercialOverride: doc.manual_commercial_override === true,
              requireCandidateGtin: true,
              candidate: {
                redeSlug: 'externa',
                gtin: sCand.gtin,
                name: sCand.name,
                brand: sCand.brand,
              },
            });
            lastPlausibility = check;
            if (!check.plausible) continue;
            if (check.needs_ai_verification && enableAiVerification) {
              const aiVerdict = await runAiVerify({
                fiscalDescription,
                expandedFiscalDescription,
                canonicalName: canonicalName || null,
                categoriaMacro: categoriaMacro || null,
                subcategoria: subcategoria || null,
                candidateName: sCand.name,
                candidateBrand: sCand.brand,
                candidateGtin: sCand.gtin,
              });
              if (!aiVerdict.same_product) continue;
            }
            if (candCollisionKey) {
              gtinOwners.set(candCollisionKey, doc.id);
            }
            recoveredGtin = sCand.gtin;
            sandboxFallbackMeta = {
              commercialName: sCand.name,
              brand: sCand.brand,
              imageUrl: sCand.imageUrl,
              source: sCand.source,
            };
            break;
          }
        }
      }
    }

    // =========================================================================
    // PRIORIDADE 3A — OPEN FOOD FACTS BUSCA TEXTUAL (Alimentos/Bebidas sem EAN após 4 redes + Sandbox)
    // =========================================================================
    let offTextMatchedMeta: {
      commercialName: string | null;
      brand: string | null;
      imageUrl: string | null;
      quantity: string | null;
    } | null = null;

    const canRunOffTextSearch =
      !existingGtin &&
      !recoveredGtin &&
      !retailOnly &&
      isFoodOrBeverageMacro(categoriaMacro) &&
      !isBulkWeighable &&
      (enableLiveStoreLookup || deps?.fetchFn !== undefined);

    if (canRunOffTextSearch) {
      const offQuery =
        progressiveRetailQueries[0] || primaryCleanQuery || expandedFiscalDescription || descricao;
      const offSearch = await scheduleOffCall(() => searchOpenFoodFactsByText(offQuery, fetchFn));
      if (offSearch.hadTransientError) {
        hadTransientLookupError = true;
      }
      for (const offCand of offSearch.candidates) {
        const candCollisionKey = normalizeGtinCollisionKey(offCand.gtin);
        const existingOwnerDocId = candCollisionKey ? gtinOwners.get(candCollisionKey) : undefined;
        if (existingOwnerDocId && existingOwnerDocId !== doc.id) {
          eanCollisionBlockedForItem = true;
          eanCollisionsBlocked += 1;
          continue;
        }
        const guard = isOpenFoodFactsCandidateCompatibleWithReceipt({
          fiscalDescription,
          offProductName: offCand.commercial_name,
          offBrand: offCand.brand,
          offQuantity: offCand.quantity,
          categoriaMacro: categoriaMacro || null,
          subcategoria: subcategoria || null,
          canonicalName: canonicalName || null,
        });
        if (!guard.compatible) {
          offGuardRejectedForItem = true;
          offRejectedByGuard += 1;
          continue;
        }
        const check = evaluateStoreEanRecoveryPlausibility({
          itemDescription: fiscalDescription,
          cleanDisplayName: cleanDisplayName || null,
          itemUnit: readStr(doc, ['unidade_efetiva', 'unidade']) || null,
          itemBrand: existingBrand || null,
          categoriaMacro,
          subcategoria,
          productTypeKey: ptk,
          canonicalName: canonicalName || null,
          searchAliases,
          dimensionalProfile: taxNode?.dimensional_profile ?? null,
          mappedStoreCategories: null,
          manualOverride: doc.manual_override === true,
          manualCommercialOverride: doc.manual_commercial_override === true,
          requireCandidateGtin: true,
          candidate: {
            redeSlug: 'externa',
            gtin: offCand.gtin,
            name: `${offCand.commercial_name ?? ''} ${offCand.quantity ?? ''}`.trim(),
            brand: offCand.brand,
          },
        });
        lastPlausibility = check;
        if (!check.plausible) continue;
        if (check.needs_ai_verification && enableAiVerification) {
          const aiVerdict = await runAiVerify({
            fiscalDescription,
            expandedFiscalDescription,
            canonicalName: canonicalName || null,
            categoriaMacro: categoriaMacro || null,
            subcategoria: subcategoria || null,
            candidateName: offCand.commercial_name ?? '',
            candidateBrand: offCand.brand,
            candidateGtin: offCand.gtin,
          });
          if (!aiVerdict.same_product) continue;
        }
        if (candCollisionKey) {
          gtinOwners.set(candCollisionKey, doc.id);
        }
        recoveredGtin = offCand.gtin;
        offTextMatchedMeta = {
          commercialName: offCand.commercial_name,
          brand: offCand.brand,
          imageUrl: offCand.image_url,
          quantity: offCand.quantity,
        };
        break;
      }
    }

    const effectiveGtin = existingGtin ?? recoveredGtin;
    const gtinSource: GtinSource = existingGtin
      ? ((readStr(doc, ['gtin_source']) as GtinSource) || 'sefaz')
      : recoveredGtin
        ? 'store_lookup'
        : 'none';

    let commercialName: string | null = null;
    let brand: string | null = null;
    let imageUrl: string | null = null;
    let extraQuantityHint: string | null = null;
    let enrichmentSource: CommercialEnrichmentSource = 'none';

    // Aplica primeiro os metadados comerciais da Prioridade 1 (Catálogos Abertos de Varejo)
    const effectiveStoreCandidate =
      getBestStoreCandidate() ??
      (!effectiveGtin ? getBestVisualOnlyCandidate()?.candidate ?? null : null);

    if (effectiveStoreCandidate && !isBulkWeighable) {
      if (effectiveStoreCandidate.name) {
        commercialName = effectiveStoreCandidate.name;
      }
      if (effectiveStoreCandidate.brand) {
        brand = cleanConsumerBrandName(
          effectiveStoreCandidate.brand,
          commercialName || cleanDisplayName || fiscalDescription,
        );
      }
      if (effectiveStoreCandidate.image_url) {
        imageUrl = sanitizeHttpsUrl(effectiveStoreCandidate.image_url);
      }
      if (
        effectiveStoreCandidate.net_quantity_value &&
        effectiveStoreCandidate.net_quantity_unit
      ) {
        extraQuantityHint = `${effectiveStoreCandidate.net_quantity_value}${effectiveStoreCandidate.net_quantity_unit}`;
      }
      if (commercialName || brand || imageUrl) {
        enrichmentSource = 'store_catalog';
      }
    }

    // Aplica metadados reaproveitados do cache local do Sandbox (Prioridade 1.5)
    if (sandboxFallbackMeta && !isBulkWeighable) {
      if (!commercialName && sandboxFallbackMeta.commercialName) {
        commercialName = sandboxFallbackMeta.commercialName;
      }
      if (!brand && sandboxFallbackMeta.brand) {
        brand = cleanConsumerBrandName(
          sandboxFallbackMeta.brand,
          commercialName || cleanDisplayName || fiscalDescription,
        );
      }
      if (!imageUrl && sandboxFallbackMeta.imageUrl) {
        imageUrl = sanitizeHttpsUrl(sandboxFallbackMeta.imageUrl);
      }
      if (enrichmentSource === 'none' && (commercialName || brand || imageUrl)) {
        enrichmentSource = sandboxFallbackMeta.source;
      }
    }

    // Aplica metadados da busca textual Open Food Facts (Prioridade 3A)
    if (offTextMatchedMeta && !isBulkWeighable) {
      if (!commercialName && offTextMatchedMeta.commercialName) {
        commercialName = offTextMatchedMeta.commercialName;
      }
      if (!brand && offTextMatchedMeta.brand) {
        brand = cleanConsumerBrandName(
          offTextMatchedMeta.brand,
          commercialName || cleanDisplayName || fiscalDescription,
        );
      }
      if (!imageUrl && offTextMatchedMeta.imageUrl) {
        imageUrl = sanitizeHttpsUrl(offTextMatchedMeta.imageUrl);
      }
      if (!extraQuantityHint && offTextMatchedMeta.quantity) {
        extraQuantityHint = offTextMatchedMeta.quantity;
      }
      if (enrichmentSource === 'none' && (commercialName || brand || imageUrl)) {
        enrichmentSource = 'open_food_facts';
      }
    }

    // =========================================================================
    // PRIORIDADE 2 — BLUESOFT COSMOS / BASES DE GTIN (Fallback Estruturado)
    // Consultado apenas quando a Prioridade 1 não completou os metadados do EAN
    // e o lote não está em modo `retailOnly`.
    // =========================================================================
    const needsSecondaryLookup = !retailOnly && (!commercialName || !brand || !imageUrl);
    if (effectiveGtin && needsSecondaryLookup && !isBulkWeighable) {
      const bsStartedAt = Date.now();
      let bluesoftErr: string | null = null;
      const bluesoft = await bluesoftLookupFn({ ean: effectiveGtin, fetchFn }).catch((err) => {
        bluesoftErr = err instanceof Error ? err.message : 'Falha Bluesoft Cosmos';
        return {
          found: false,
          commercial_name: null,
          brand: null,
          image_url: null,
          quantity: null,
        };
      });
      recordExternalApiCall({
        provider: 'bluesoft_cosmos',
        operation: 'lookup_ean',
        ok: bluesoftErr === null,
        httpStatus: bluesoftErr ? 502 : bluesoft.found ? 200 : 404,
        latencyMs: Date.now() - bsStartedAt,
        errorMessage: bluesoftErr,
      });
      if (bluesoft.found) {
        const coherent =
          !bluesoft.commercial_name ||
          isGlobalCatalogEntryCoherentWithReceiptItem({
            receiptDescription: expandedFiscalDescription,
            catalogDescription: bluesoft.commercial_name,
          }).coherent;

        if (coherent) {
          if (!commercialName && bluesoft.commercial_name) {
            commercialName = bluesoft.commercial_name;
          }
          if (!brand && bluesoft.brand) {
            brand = cleanConsumerBrandName(
              bluesoft.brand,
              commercialName || cleanDisplayName || fiscalDescription,
            );
          }
          if (!imageUrl && bluesoft.image_url) {
            imageUrl = sanitizeHttpsUrl(bluesoft.image_url);
          }
          if (!extraQuantityHint && bluesoft.quantity) {
            extraQuantityHint = bluesoft.quantity;
          }
          if (enrichmentSource === 'none' && (commercialName || brand || imageUrl)) {
            enrichmentSource = 'bluesoft_cosmos';
          }
        }
      }
    }

    // =========================================================================
    // PRIORIDADE 3 — OPEN FOOD FACTS (Último Recurso com Trava Anti-Ruído)
    // Só aceita o retorno quando há compatibilidade mínima de tokens significativos
    // e coerência de família/sabor/medida com a descrição fiscal (pulado em `retailOnly`).
    // =========================================================================
    const needsOffFallback = !retailOnly && (!commercialName || !imageUrl);
    if (
      effectiveGtin &&
      needsOffFallback &&
      isFoodOrBeverageMacro(categoriaMacro) &&
      !isBulkWeighable
    ) {
      const off = await scheduleOffCall(() =>
        fetchOpenFoodFactsCommercialMetadata(effectiveGtin, fetchFn),
      );
      if (off.http_status === 429 || off.http_status >= 500) {
        hadTransientLookupError = true;
      }
      if (off.found) {
        const guard = isOpenFoodFactsCandidateCompatibleWithReceipt({
          fiscalDescription,
          offProductName: off.commercial_name,
          offBrand: off.brand,
          offQuantity: off.quantity,
          categoriaMacro: categoriaMacro || null,
          subcategoria: subcategoria || null,
          canonicalName: canonicalName || null,
        });

        if (guard.compatible) {
          if (!commercialName && off.commercial_name) {
            commercialName = off.commercial_name;
          }
          if (!brand && off.brand) {
            brand = cleanConsumerBrandName(
              off.brand,
              commercialName || cleanDisplayName || fiscalDescription,
            );
          }
          if (!imageUrl && off.image_url) {
            imageUrl = sanitizeHttpsUrl(off.image_url);
          }
          if (!extraQuantityHint && off.quantity) {
            extraQuantityHint = off.quantity;
          }
          if (enrichmentSource === 'none' && (commercialName || brand || imageUrl)) {
            enrichmentSource = 'open_food_facts';
          }
        } else {
          offGuardRejectedForItem = true;
          offRejectedByGuard += 1;
        }
      }
    }

    // =========================================================================
    // EXTRAÇÃO DE `tamanho` NORMALIZADO E PERFIL DIMENSIONAL DA TAXONOMIA
    // =========================================================================
    const derivedDimensional = deriveDimensionalFieldsFromTaxonomy(
      taxNode?.dimensional_profile ?? null,
    );
    const normalizedTamanho = extractNormalizedPackageSize([
      commercialName,
      extraQuantityHint,
      readStr(doc, ['commercial_name']),
      cleanDisplayName,
      fiscalDescription,
    ]);

    const needsDimensionalPatch = Boolean(
      misclassifiedPerWeight.misclassified ||
        (derivedDimensional &&
          (!readStr(doc, ['price_basis']) || !readStr(doc, ['unidade_efetiva']) || force)) ||
        (normalizedTamanho && (!readStr(doc, ['tamanho']) || force)),
    );

    const nowIso = nowFn().toISOString();
    const hasUsefulCommercialUpdate = Boolean(
      recoveredGtin ||
        (commercialName && (!readStr(doc, ['commercial_name']) || force)) ||
        (brand && (!readStr(doc, ['brand', 'marca']) || force)) ||
        (imageUrl && (!sanitizeHttpsUrl(doc.image_url ?? doc.foto_url ?? doc.thumbnail) || force)),
    );

    if (hasUsefulCommercialUpdate || needsDimensionalPatch) {
      const patch = buildFillOnlyEmptyCommercialPatch({
        existingDoc: doc,
        recoveredGtin,
        gtinSource,
        commercialName,
        brand,
        imageUrl,
        enrichmentSource,
        nowIso,
        force,
        dimensionalProfile: taxNode?.dimensional_profile ?? null,
        tamanho: normalizedTamanho,
      });
      if (recoveredGtin || (effectiveGtin && (hasUsefulCommercialUpdate || misclassifiedPerWeight.misclassified))) {
        patch.ean_lookup_status = 'found';
        patch.ean_lookup_checked_at = nowIso;
      } else if (misclassifiedPerWeight.misclassified && !effectiveGtin) {
        patch.ean_lookup_status = 'pending';
      } else if (hadTransientLookupError && !effectiveGtin) {
        patch.ean_lookup_status = 'pending';
        patch.ean_lookup_checked_at = nowIso;
      } else if (!hasUsefulCommercialUpdate || !effectiveGtin) {
        patch.ean_lookup_status = 'not_found';
        patch.ean_lookup_checked_at = nowIso;
      }
      await store.patchCatalogDoc(doc.id, patch);

      if (patch.price_basis || patch.unidade_efetiva || patch.tamanho) {
        dimensionalFieldsFilled += 1;
      }

      if (hasUsefulCommercialUpdate) {
        if (recoveredGtin) eansRecovered += 1;
        if (commercialName || brand || imageUrl) {
          enrichedCommercial += 1;
          if (enrichmentSource === 'store_catalog') storeCatalogEnriched += 1;
          else if (enrichmentSource === 'bluesoft_cosmos') bluesoftCosmosEnriched += 1;
          else if (enrichmentSource === 'open_food_facts') openFoodFactsEnriched += 1;
        }

        outcomesByIndex[slotIndex] = {
          catalog_id: doc.id,
          descricao,
          status: 'enriched',
          gtin_before: existingGtin,
          gtin_after: effectiveGtin,
          gtin_source: gtinSource,
          enrichment_source: enrichmentSource,
          issuer_network: inferredIssuer,
          matched_network: effectiveStoreCandidate?.rede_slug,
          plausibility: lastPlausibility,
          off_guard_rejected: offGuardRejectedForItem || undefined,
          ean_collision_blocked: eanCollisionBlockedForItem || undefined,
        };
      } else {
        noMatchCount += 1;
        outcomesByIndex[slotIndex] = {
          catalog_id: doc.id,
          descricao,
          status: 'no_match',
          gtin_before: existingGtin,
          gtin_after: effectiveGtin,
          gtin_source: gtinSource,
          enrichment_source: 'none',
          issuer_network: inferredIssuer,
          plausibility: lastPlausibility,
          off_guard_rejected: offGuardRejectedForItem || undefined,
          ean_collision_blocked: eanCollisionBlockedForItem || undefined,
        };
      }
    } else {
      noMatchCount += 1;
      // Só aplica cooldown de 30 dias (`not_found`) quando todas as fontes responderam sem erro
      // transitório de rede/timeout; em erro transitório mantém `pending` para retentativa automática.
      await store.patchCatalogDoc(doc.id, {
        gtin_source: gtinSource,
        enrichment_source: readStr(doc, ['enrichment_source']) || 'none',
        ean_lookup_status: hadTransientLookupError ? 'pending' : 'not_found',
        ean_lookup_checked_at: nowIso,
        enrichment_updated_at: nowIso,
      });
      outcomesByIndex[slotIndex] = {
        catalog_id: doc.id,
        descricao,
        status: 'no_match',
        gtin_before: existingGtin,
        gtin_after: effectiveGtin,
        gtin_source: gtinSource,
        enrichment_source: 'none',
        issuer_network: inferredIssuer,
        plausibility: lastPlausibility,
        off_guard_rejected: offGuardRejectedForItem || undefined,
        ean_collision_blocked: eanCollisionBlockedForItem || undefined,
      };
    }
  };

  // Fila com concorrência controlada para evitar rajadas nas 4 redes varejistas
  let cursor = 0;
  const workerCount = Math.min(effectiveConcurrency, Math.max(1, batchDocs.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < batchDocs.length) {
        const currentIndex = cursor;
        cursor += 1;
        const currentDoc = batchDocs[currentIndex];
        if (currentDoc) {
          await processBatchDoc(currentDoc, currentIndex);
        }
      }
    }),
  );

  const outcomes = outcomesByIndex.filter(
    (entry): entry is CatalogCommercialItemOutcome => Boolean(entry),
  );

  return {
    ok: true,
    total_scanned: docsToInspect.length,
    total_eligible: eligibleDocs.length,
    total_processed: batchDocs.length,
    eans_recovered: eansRecovered,
    enriched_commercial: enrichedCommercial,
    store_catalog_enriched: storeCatalogEnriched,
    bluesoft_cosmos_enriched: bluesoftCosmosEnriched,
    open_food_facts_enriched: openFoodFactsEnriched,
    off_rejected_by_guard: offRejectedByGuard,
    ean_collisions_blocked: eanCollisionsBlocked,
    dimensional_fields_filled: dimensionalFieldsFilled,
    weighable_skipped: weighableSkipped,
    manual_preserved: manualPreserved,
    already_complete_skipped: alreadyCompleteSkipped,
    no_match_count: noMatchCount,
    remaining_eligible: remainingEligible,
    next_offset: nextOffset,
    done: remainingEligible === 0,
    outcomes,
  };
}

/**
 * Constrói o patch seguro de limpeza comercial:
 * - Apaga `gtin`/`ean` SOMENTE se `gtin_source === 'store_lookup'` (NUNCA apaga GTIN da SEFAZ).
 * - Limpa `commercial_name`, `brand`, `image_url`, `foto_url` (e `marca` apenas se igual a `brand` enriquecida).
 * - Preserva `descricao`, `descricao_original`, taxonomia e overrides manuais.
 */
function buildClearCommercialEnrichmentPatch(
  doc: Record<string, unknown>,
  nowIso: string,
  dismissed: boolean,
): {
  patch: Record<string, unknown>;
  gtinErased: boolean;
  gtinPreservedSefaz: boolean;
} {
  const existingGtin = extractValidCatalogGtin(doc);
  const rawGtinSource = readStr(doc, ['gtin_source']).toLowerCase();
  const gtinErased = rawGtinSource === 'store_lookup';
  const gtinPreservedSefaz = !gtinErased && existingGtin !== null;

  const currentBrand = readStr(doc, ['brand']);
  const currentMarca = readStr(doc, ['marca']);
  const shouldClearMarca = Boolean(currentBrand && currentMarca && currentMarca === currentBrand);

  const patch: Record<string, unknown> = {
    ...(gtinErased ? { gtin: null, ean: null } : {}),
    gtin_source: gtinPreservedSefaz ? 'sefaz' : 'none',
    commercial_name: null,
    brand: null,
    ...(shouldClearMarca ? { marca: null } : {}),
    image_url: null,
    foto_url: null,
    enrichment_source: 'none',
    enrichment_dismissed: dismissed,
    enrichment_updated_at: nowIso,
  };

  return { patch, gtinErased, gtinPreservedSefaz };
}

/**
 * Helper de normalização para detecção de contradições internas.
 */
function normalizeFoldedUpperForContradiction(raw: string): string {
  return stripDiacritics(raw)
    .toUpperCase()
    .replace(/\bPESO\s+LIQ(?:UIDO)?\b/g, ' ')
    .replace(/\bCONT(?:EUDO)?\s+LIQ(?:UIDO)?\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasSolidPowderOrTabletSignal(raw: string): boolean {
  const upper = normalizeFoldedUpperForContradiction(raw);
  if (!upper) return false;
  return /\b(?:EM\s+PO|PO\s+PARA|POWDER|TABLETE(?:S)?|CAPSULA(?:S)?|POD(?:S)?|PASTILHA(?:S)?)\b/.test(
    upper,
  );
}

function hasExplicitLiquidStateSignal(raw: string): boolean {
  const upper = normalizeFoldedUpperForContradiction(raw);
  if (!upper) return false;
  return /\b(?:LIQUIDO|LIQ)\b/.test(upper);
}

export interface InternalContradictionCheckResult {
  contradicted: boolean;
  codes: string[];
  reasons: string[];
}

/**
 * Detector conceitual e geral de contradições internas no Catálogo Master:
 * - Conflito de formato físico entre nome comercial/descrição original vs `clean_display_name` / `product_type_key`
 *   (ex.: origem em pó/tablete/máquina vs destino líquido/pia ou vice-versa).
 * - Conflito dimensional: `price_basis === 'PER_VOLUME'` (ou unidade `L`/`ml`) aplicado a embalagem
 *   sólida/em pó medida em massa (`g`/`kg`).
 * - Violação de coerência semântica/taxonômica (`validateSkuTaxonomyCoherence`).
 * Respeita documentos finalizados manualmente (`manual_override === true && manual_commercial_override === true`).
 */
export function detectCatalogInternalContradiction(
  doc: Record<string, unknown>,
  _taxNode?: ProductTaxonomyCommercialDoc | null,
): InternalContradictionCheckResult {
  if (doc.manual_override === true && doc.manual_commercial_override === true) {
    return { contradicted: false, codes: [], reasons: [] };
  }
  if (readStr(doc, ['catalog_status']).toLowerCase() === 'out_of_scope') {
    return { contradicted: false, codes: [], reasons: [] };
  }

  const commercialName = readStr(doc, ['commercial_name']);
  const origDesc = readStr(doc, ['descricao_original', 'descricao', 'descricao_normalizada', 'nome']);
  const cleanDisplayName = readStr(doc, ['clean_display_name', 'display_name']);
  const ptk = readStr(doc, ['product_type_key']).toLowerCase();
  const priceBasis = readStr(doc, ['price_basis']).toUpperCase();
  const unitEff = readStr(doc, ['unidade_efetiva', 'unidade']).toLowerCase();
  const tamanho = readStr(doc, ['tamanho']);

  const codes: string[] = [];
  const reasons: string[] = [];

  const sourceSide = [commercialName, origDesc].filter(Boolean).join(' ');
  const targetSide = cleanDisplayName;

  // 1. Contradição de formato físico (sólido/em pó/máquina vs líquido/pia)
  const sourceIsSolidOrMachine =
    hasSolidPowderOrTabletSignal(sourceSide) || hasDishwasherMachineOrSolidSignal(sourceSide);
  const targetIsLiquid =
    hasExplicitLiquidStateSignal(targetSide) || isLiquidSinkDetergentTaxonomyKey(ptk);
  if (sourceIsSolidOrMachine && targetIsLiquid) {
    codes.push('physical_format_contradiction_solid_vs_liquid');
    reasons.push(
      'Contradição interna de formato físico: nome comercial/descrição indica sólido, em pó ou máquina, mas clean_display_name ou product_type_key indica líquido/pia.',
    );
  }

  const sourceIsLiquid =
    hasExplicitLiquidStateSignal(sourceSide) || hasManualLiquidSinkDetergentSignal(sourceSide);
  const targetIsSolidOrMachine =
    hasSolidPowderOrTabletSignal(targetSide) || isDishwasherMachineTaxonomyKey(ptk);
  if (!sourceIsSolidOrMachine && sourceIsLiquid && targetIsSolidOrMachine) {
    codes.push('physical_format_contradiction_liquid_vs_solid');
    reasons.push(
      'Contradição interna de formato físico: origem indica líquido manual, mas clean_display_name ou product_type_key indica sólido/em pó/máquina.',
    );
  }

  // 2. Contradição dimensional: PER_VOLUME (ou L/ml) aplicado a embalagem sólida/em pó em g/kg
  const isVolumeBasis =
    priceBasis === 'PER_VOLUME' || unitEff === 'l' || unitEff === 'ml';
  const measureProbe = [tamanho, commercialName, origDesc, cleanDisplayName]
    .filter(Boolean)
    .join(' ');
  const hasExplicitMassMeasure = /\b\d+(?:[.,]\d+)?\s*(?:G|GR|GRAMAS?|KG)\b/i.test(measureProbe);
  const hasExplicitVolumeMeasure = /\b\d+(?:[.,]\d+)?\s*(?:ML|L)\b/i.test(
    tamanho || measureProbe,
  );
  const allText = [
    commercialName,
    origDesc,
    cleanDisplayName,
    readStr(doc, ['product_type_label']),
    readStr(doc, ['produto_generico']),
  ]
    .filter(Boolean)
    .join(' ');
  const allTextUpper = normalizeFoldedUpperForContradiction(allText);
  const hasSolidPowderCue =
    hasSolidPowderOrTabletSignal(allText) ||
    hasDishwasherMachineOrSolidSignal(allText) ||
    isDishwasherMachineTaxonomyKey(ptk) ||
    /\b(?:SABAO\s+EM\s+PO|LAVA\s+ROUPAS?\s+EM\s+PO|FARINHA|ACUCAR|SAL|ARROZ|FEIJAO|MACARRAO|AVEIA|GRANOLA|BISCOITO|BOLACHA|CAFE\s+(?:TORRADO|MOIDO|EM\s+PO)|ACHOCOLATADO\s+EM\s+PO|LEITE\s+EM\s+PO|TEMPERO\s+EM\s+PO)\b/.test(
      allTextUpper,
    );

  if (isVolumeBasis && hasExplicitMassMeasure && !hasExplicitVolumeMeasure && hasSolidPowderCue) {
    codes.push('dimensional_per_volume_on_solid_mass');
    reasons.push(
      'Contradição dimensional: price_basis PER_VOLUME ou unidade líquida (L/ml) aplicada a produto sólido/em pó medido em massa (g/kg).',
    );
  }

  // 3. Coerência semântica/taxonômica dos portões estruturais (ex.: máquina de lavar louças em detergente líquido)
  if (ptk) {
    const coherence = validateSkuTaxonomyCoherence({
      description: origDesc || commercialName || String(doc.id ?? ''),
      cleanDisplayName: cleanDisplayName || null,
      commercialName: commercialName || null,
      ncm: readStr(doc, ['ncm', 'ncm_code']) || null,
      productTypeKey: ptk,
      categoriaMacro: readStr(doc, ['categoria_macro']) || null,
      subcategoria: readStr(doc, ['subcategoria']) || null,
    });
    if (!coherence.coherent) {
      const code = coherence.reason_code ?? 'taxonomy_coherence_contradiction';
      if (!codes.includes(code)) {
        codes.push(code);
        reasons.push(coherence.reason ?? 'Contradição semântica com o nó taxonômico atribuído.');
      }
    }
  }

  return {
    contradicted: codes.length > 0,
    codes,
    reasons,
  };
}

/**
 * Limpa/revalida ou audita enriquecimentos comerciais existentes (`store_lookup` / `store_catalog`)
 * em `global_products_catalog`, aplicando estritamente as Regras A–F e detectando contradições internas.
 */
export async function resetOrAuditCommercialEnrichment(
  params: {
    skuId?: string;
    mode: ResetCommercialEnrichmentMode;
  },
  deps?: CatalogCommercialEnricherDeps,
): Promise<ResetCommercialEnrichmentResult> {
  const store = deps?.store ?? new FirestoreCatalogCommercialEnricherStore();
  const nowFn = deps?.nowFn ?? (() => new Date());
  const nowIso = nowFn().toISOString();

  if (params.mode === 'clear' || params.mode === 'clear_and_revalidate') {
    const skuId = (params.skuId ?? '').trim();
    if (!skuId) {
      throw new Error('SKU_ID_REQUIRED');
    }
    const existingDoc = await store.getCatalogDoc(skuId);
    if (!existingDoc) {
      throw new Error('SKU_NOT_FOUND');
    }

    const { patch, gtinErased, gtinPreservedSefaz } = buildClearCommercialEnrichmentPatch(
      existingDoc,
      nowIso,
      params.mode === 'clear',
    );
    await store.patchCatalogDoc(skuId, patch);

    if (params.mode === 'clear') {
      const updatedDoc = (await store.getCatalogDoc(skuId)) ?? { ...existingDoc, ...patch };
      return {
        ok: true,
        mode: 'clear',
        sku_id: skuId,
        cleared: true,
        gtin_erased: gtinErased,
        gtin_preserved_sefaz: gtinPreservedSefaz,
        updated_doc: updatedDoc,
      };
    }

    // clear_and_revalidate: limpa e dispara imediatamente nova busca com Regras A–F
    const batchResult = await enrichCatalogMissingEanBatch(
      {
        catalogIds: [skuId],
        force: true,
        limit: 1,
      },
      deps,
    );
    const updatedDoc = (await store.getCatalogDoc(skuId)) ?? { ...existingDoc, ...patch };
    return {
      ok: true,
      mode: 'clear_and_revalidate',
      sku_id: skuId,
      gtin_erased: gtinErased,
      gtin_preserved_sefaz: gtinPreservedSefaz,
      outcome: batchResult.outcomes[0] ?? null,
      updated_doc: updatedDoc,
    };
  }

  // mode === 'audit_existing': varre global_products_catalog com store_lookup / store_catalog
  // e sinaliza contradições internas de formato físico / unidade / taxonomia para Mesa de Curadoria
  const [catalogDocs, taxonomyDocs] = await Promise.all([
    store.listCatalogDocs(2000),
    store.listTaxonomyDocs(800),
  ]);

  const taxonomyByKey = new Map<string, ProductTaxonomyCommercialDoc>();
  for (const node of taxonomyDocs) {
    if (node.product_type_key) {
      taxonomyByKey.set(node.product_type_key.trim().toLowerCase(), node);
    }
  }

  let totalAudited = 0;
  let keptCount = 0;
  let clearedCount = 0;
  let manualSkipped = 0;
  let contradictionFlaggedCount = 0;
  const clearedItems: AuditClearedItem[] = [];
  const contradictionItems: AuditContradictionItem[] = [];

  for (const doc of catalogDocs) {
    const gtinSource = readStr(doc, ['gtin_source']).toLowerCase();
    const enrichmentSource = readStr(doc, ['enrichment_source']).toLowerCase();
    const isStoreEnriched = gtinSource === 'store_lookup' || enrichmentSource === 'store_catalog';
    const ptk = readStr(doc, ['product_type_key']).toLowerCase();
    const taxNode = ptk ? taxonomyByKey.get(ptk) ?? null : null;
    const fiscalDescription =
      readStr(doc, ['descricao_original', 'descricao', 'descricao_normalizada', 'nome']) || doc.id;

    let effectiveDoc: Record<string, unknown> & { id: string } = doc;
    const isAnyManualOverride =
      doc.manual_override === true || doc.manual_commercial_override === true;

    if (isStoreEnriched) {
      if (isAnyManualOverride) {
        manualSkipped += 1;
      } else {
        totalAudited += 1;
        const commercialName = readStr(doc, ['commercial_name']) || null;
        const candidateName = commercialName || readStr(doc, ['descricao']) || fiscalDescription;
        const candidateBrand = readStr(doc, ['brand', 'marca']) || null;
        const storedGtin = extractValidCatalogGtin(doc);
        const categoriaMacro = readStr(doc, ['categoria_macro']);
        const subcategoria = readStr(doc, ['subcategoria']);
        const canonicalName =
          taxNode?.produto_generico ?? readStr(doc, ['produto_generico', 'product_type_label']);
        const searchAliases = Array.isArray(taxNode?.search_aliases) ? taxNode.search_aliases : null;

        let rejectedReason: string | null = null;
        let rejectedLock: string | undefined;

        // Auditoria calibrada: limpa SOMENTE se não houver GTIN válido, se for PER_WEIGHT a granel
        // sem embalagem fechada, ou se houver conflito real de família/categoria/marca conhecida ou
        // divergência grave de gramatura (> 2x). Nunca apaga itens válidos por abreviação fiscal.
        if (!storedGtin) {
          rejectedReason =
            'Regra A: item sem EAN válido não pode receber nome, marca ou foto da vitrine (store_catalog).';
          rejectedLock = 'invalid_gtin';
        } else if (isWeighableCatalogItem(doc, taxNode)) {
          rejectedReason =
            'Regra A: item pesável/granel (PER_WEIGHT) sem embalagem fechada não pode receber EAN ou metadados da vitrine.';
          rejectedLock = 'weighable_item';
        } else {
          const check = evaluateExistingEnrichmentAuditPlausibility({
            itemDescription: fiscalDescription,
            itemUnit: readStr(doc, ['unidade_efetiva', 'unidade']) || null,
            categoriaMacro,
            subcategoria,
            canonicalName: canonicalName || null,
            searchAliases,
            dimensionalProfile: taxNode?.dimensional_profile ?? null,
            manualOverride: false,
            manualCommercialOverride: false,
            gtinSource,
            candidate: {
              gtin: storedGtin,
              name: candidateName,
              brand: candidateBrand,
              storeCategoryPath: readStr(doc, ['store_category_path']) || null,
            },
          });

          if (!check.plausible) {
            rejectedReason =
              check.reason ?? 'Conflito real de família/categoria/gramatura detectado na auditoria.';
            rejectedLock = check.lock_triggered ?? undefined;
          }
        }

        if (rejectedReason) {
          const { patch, gtinErased } = buildClearCommercialEnrichmentPatch(doc, nowIso, false);
          await store.patchCatalogDoc(doc.id, patch);
          effectiveDoc = { ...doc, ...patch };
          clearedCount += 1;
          clearedItems.push({
            catalog_id: doc.id,
            descricao: fiscalDescription,
            commercial_name: commercialName,
            gtin_before: storedGtin,
            gtin_erased: gtinErased,
            reason: rejectedReason,
            lock_triggered: rejectedLock,
          });
        } else {
          keptCount += 1;
        }
      }
    }

    // Varredura universal de contradições internas (formato físico, PER_VOLUME em massa sólida, taxonomia)
    // para envio à Mesa de Curadoria (`needs_review: true`, `needs_curation: true`).
    const contradiction = detectCatalogInternalContradiction(effectiveDoc, taxNode);
    if (contradiction.contradicted) {
      const joinedReason = contradiction.reasons.join(' | ');
      await store.patchCatalogDoc(doc.id, {
        needs_review: true,
        needs_curation: true,
        catalog_status: 'pending',
        review_reason: joinedReason,
        curation_reason: 'internal_metadata_contradiction',
        contradiction_reasons: contradiction.reasons,
        updated_at: nowIso,
      });
      contradictionFlaggedCount += 1;
      contradictionItems.push({
        catalog_id: doc.id,
        descricao: fiscalDescription,
        commercial_name: readStr(effectiveDoc, ['commercial_name']) || null,
        clean_display_name:
          readStr(effectiveDoc, ['clean_display_name', 'display_name']) || null,
        product_type_key: readStr(effectiveDoc, ['product_type_key']) || null,
        price_basis: readStr(effectiveDoc, ['price_basis']) || null,
        unidade_efetiva: readStr(effectiveDoc, ['unidade_efetiva', 'unidade']) || null,
        codes: contradiction.codes,
        reason: joinedReason,
      });
    }
  }

  return {
    ok: true,
    mode: 'audit_existing',
    total_audited: totalAudited,
    kept_count: keptCount,
    cleared_count: clearedCount,
    manual_skipped: manualSkipped,
    cleared_items: clearedItems,
    contradiction_flagged_count: contradictionFlaggedCount,
    contradiction_items: contradictionItems,
  };
}

/**
 * Alias explícito para a auditoria calibrada de enriquecimentos existentes no Catálogo Master.
 */
export function auditExistingEnrichments(
  deps?: CatalogCommercialEnricherDeps,
): Promise<ResetCommercialEnrichmentResult> {
  return resetOrAuditCommercialEnrichment({ mode: 'audit_existing' }, deps);
}

/**
 * Disparo assíncrono não-bloqueante para enriquecer os SKUs recém-ingeridos de uma NFC-e,
 * priorizando a rede emissora da nota sem atrasar a resposta HTTP da leitura do cupom.
 */
export function triggerAsyncReceiptCommercialEnrichment(
  params: {
    catalogIds: ReadonlyArray<string>;
    issuerNetwork: IssuerNetworkSlug;
    cProdByCatalogId?: ReadonlyMap<string, string>;
  },
  deps?: CatalogCommercialEnricherDeps,
): Promise<CatalogCommercialBatchSummary | null> {
  if (params.catalogIds.length === 0) {
    return Promise.resolve(null);
  }
  const issuerMap = new Map<string, IssuerNetworkSlug>();
  for (const id of params.catalogIds) {
    issuerMap.set(id, params.issuerNetwork);
  }
  return enrichCatalogMissingEanBatch(
    {
      catalogIds: params.catalogIds,
      issuerNetworkByCatalogId: issuerMap,
      cProdByCatalogId: params.cProdByCatalogId,
      limit: Math.min(50, params.catalogIds.length),
      force: false,
    },
    deps,
  ).catch(() => null);
}
