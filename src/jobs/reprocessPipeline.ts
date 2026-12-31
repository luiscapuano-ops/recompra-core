import crypto from 'node:crypto';
import type {
  CatalogTaxonomyReference,
  ManualOverrideInput,
  ReceiptItemInput,
} from '../types/index.ts';
import { ingestReceiptItem } from '../engines/ingestion.ts';
import {
  detectBlockedCrossLinks,
  isLegacyTaxonomyValue,
  resolveProductTaxonomy,
} from '../engines/taxonomy.ts';
import {
  calculateNormalizedQuantity,
  calculateSymmetricSavings,
} from '../engines/unitPricing.ts';
import {
  analyzeItemRepurchase,
  countDistinct90dPurchases,
  evaluateUrgencyStatus,
  filterCleanRecurringBasket,
  sortPredictionsByReplenishmentUrgency,
  type CleanItemPreference,
  type CycleCalculationMode,
  type PredictionConfidence,
  type PurchaseInstance,
  type RepurchasePrediction,
  type TemporalWindowUsed,
} from '../engines/repurchase.ts';
import {
  buildMarketCacheKey,
  expandSearchSynonyms,
  getMarketPriceWithFallback,
  MARKET_CACHE_TTL_MS,
  type MarketCacheEntry,
  type MarketPriceRecord,
} from '../engines/marketCache.ts';
import {
  mergeNormalizedItemPreservingOverride,
  mergePreferencePreservingOverride,
  sanitizeFirestoreDocId,
  type MarketComparisonSnapshot,
  type NormalizedItemRecord,
  type PurchaseRecord,
  type RecompraRepository,
  type RepurchasePreferenceRecord,
} from './firestoreRepo.ts';

const DEFAULT_REPURCHASE_CYCLE_DAYS = 14;

export interface MarketPriceFetchParams {
  market: string;
  productTypeKey: string;
  searchTerms: string[];
}

export type MarketPriceFetcher = (
  params: MarketPriceFetchParams,
) => Promise<MarketPriceRecord>;

export interface ReprocessPipelineInput {
  purchases?: PurchaseRecord[];
  purchase_ids?: string[];
  limit?: number;
  dry_run?: boolean;
  idempotency_key?: string;
  reference_date?: string;
  target_market?: string;
  default_cycle_days?: number;
}

export interface ReprocessPipelineDeps {
  repo: RecompraRepository;
  marketCacheMap?: Map<string, MarketCacheEntry<MarketPriceRecord> | MarketPriceRecord>;
  marketFetchFn?: MarketPriceFetcher;
}

export interface ReprocessPipelineSummary {
  purchases_read: number;
  items_processed: number;
  noise_discarded: number;
  items_persisted: number;
  preferences_updated: number;
  overrides_preserved: number;
  cross_links_blocked: number;
  clean_basket_count: number;
  orphan_preferences_discarded: number;
  market_cache_fallbacks: number;
  // Métricas detalhadas da reconstrução cronológica + Motor 3.0
  sefaz_sanitized_count: number;
  resolved_five_levels_count: number;
  distinct_product_types: number;
  sampling_gaps_detected: number;
  window_90d_count: number;
  window_13m_count: number;
  window_passive_count: number;
  category_prior_count: number;
  recently_restocked_count: number;
  suggest_recurring_count: number;
}

export interface ReprocessBasketItem extends CleanItemPreference {
  urgency_status: ReturnType<typeof evaluateUrgencyStatus>;
  days_until_next: number;
  average_cycle_days?: number | null;
  urgency_score?: number;
  temporal_window_used?: TemporalWindowUsed;
  cycle_calculation_mode?: CycleCalculationMode;
  confidence?: PredictionConfidence;
  confidence_reason?: string;
  predicted_next_date?: string | null;
  daily_consumption_rate?: number;
  habitual_quantity?: number;
  sampling_gaps_count?: number;
  is_recently_restocked?: boolean;
  is_passive_window_only?: boolean;
  eligible_for_replenishment?: boolean;
  is_recurring?: boolean;
  suggest_make_recurring?: boolean;
  market_comparison?: MarketComparisonSnapshot;
}

export interface ReprocessPipelineResult {
  run_id: string;
  idempotency_key?: string;
  idempotent_replay: boolean;
  dry_run: boolean;
  reference_date: string;
  summary: ReprocessPipelineSummary;
  processed_items: NormalizedItemRecord[];
  recurring_basket: ReprocessBasketItem[];
}

export interface ChronologicalRebuildInput {
  purchases: ReadonlyArray<PurchaseRecord>;
  existingNormalizedItems?: ReadonlyMap<string, NormalizedItemRecord>;
  existingPreferences?: ReadonlyMap<string, RepurchasePreferenceRecord>;
  catalogReferences?: ReadonlyMap<string, CatalogTaxonomyReference>;
  referenceDate?: string;
  strictRecurringGatekeeper?: boolean;
}

export interface ChronologicalRebuildStats {
  purchases_sorted: number;
  items_processed: number;
  noise_discarded: number;
  sefaz_sanitized_count: number;
  resolved_five_levels_count: number;
  distinct_product_types: number;
  overrides_preserved: number;
  cross_links_blocked: number;
  sampling_gaps_detected: number;
  window_90d_count: number;
  window_13m_count: number;
  window_passive_count: number;
  category_prior_count: number;
  recently_restocked_count: number;
  suggest_recurring_count: number;
}

export interface ChronologicalRebuildResult {
  sorted_purchases: PurchaseRecord[];
  normalized_items: NormalizedItemRecord[];
  predictions: RepurchasePrediction[];
  stats: ChronologicalRebuildStats;
}

function parseTimestampMs(isoDate: string | undefined, fallbackMs: number): number {
  if (!isoDate) {
    return fallbackMs;
  }
  const parsed = Date.parse(isoDate);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

/**
 * Ordena compras preservadas estritamente em ordem cronológica (`data_emissao ASC -> id ASC`)
 * sem descartar nenhum cupom histórico (contrato do `derivedHistoryRebuildService.ts`).
 */
export function sortPurchasesChronologically(
  purchases: ReadonlyArray<PurchaseRecord>,
): PurchaseRecord[] {
  return [...purchases].sort((a, b) => {
    const msA = parseTimestampMs(a.data_emissao, 0);
    const msB = parseTimestampMs(b.data_emissao, 0);
    if (msA !== msB) {
      return msA - msB;
    }
    return String(a.id).localeCompare(String(b.id));
  });
}

/**
 * Remove tags derivadas legadas preservando exclusivamente os campos fiscais brutos
 * antes de reexecutar a higienização SEFAZ-SP e a taxonomia de 5 níveis.
 */
export function stripDerivedTagsKeepingRawFiscal(item: ReceiptItemInput): ReceiptItemInput {
  return {
    descricao_raw: item.descricao_raw,
    codigo_loja: item.codigo_loja,
    sku: item.sku,
    ean: item.ean,
    gtin: item.gtin,
    unidade_raw: item.unidade_raw,
    quantidade: item.quantidade,
    valor_unitario: item.valor_unitario,
    valor_total: item.valor_total,
    cnpj_emissor: item.cnpj_emissor,
    store_id: item.store_id,
    data_emissao: item.data_emissao,
  };
}

/**
 * Valida se uma referência do catálogo global (`global_products_catalog` ou `catalogo_referencia`)
 * é coerente com a descrição do item do cupom fiscal antes de aplicá-la,
 * bloqueando vínculos cruzados (ex.: Limão -> Bebida Proteica, Cerveja -> Limpeza)
 * e rejeitando classificações legadas de curadoria pendente.
 */
export function isGlobalCatalogEntryCoherentWithReceiptItem(
  receiptDescription: string,
  catalogEntry?: CatalogTaxonomyReference | null,
): { coherent: boolean; blockedReasons: string[] } {
  if (!catalogEntry) {
    return { coherent: false, blockedReasons: [] };
  }

  const blockedReasons = detectBlockedCrossLinks(receiptDescription, catalogEntry);
  if (blockedReasons.length > 0) {
    return { coherent: false, blockedReasons };
  }

  if (
    isLegacyTaxonomyValue(catalogEntry.categoria_macro) ||
    isLegacyTaxonomyValue(catalogEntry.subcategoria) ||
    isLegacyTaxonomyValue(catalogEntry.product_type_key)
  ) {
    return {
      coherent: false,
      blockedReasons: ['legacy_pending_catalog_entry'],
    };
  }

  return { coherent: true, blockedReasons: [] };
}

function buildManualOverrideFromExisting(
  existing: NormalizedItemRecord | RepurchasePreferenceRecord | null,
): ManualOverrideInput | null {
  if (!existing || existing.manual_override !== true) {
    return null;
  }

  if (existing.manual_override_data) {
    return existing.manual_override_data;
  }

  if ('taxonomy' in existing) {
    if (
      !existing.taxonomy.categoria_macro ||
      !existing.taxonomy.onde_guardamos_efetivo ||
      !existing.taxonomy.product_type_key
    ) {
      return null;
    }
    return {
      manual_override: true,
      categoria_macro: existing.taxonomy.categoria_macro,
      subcategoria: existing.taxonomy.subcategoria,
      produto_generico: existing.taxonomy.produto_generico,
      product_type_key: existing.taxonomy.product_type_key,
      product_type_label: existing.taxonomy.product_type_label,
      onde_guardamos_efetivo: existing.taxonomy.onde_guardamos_efetivo,
      sku_ean: existing.taxonomy.sku_ean,
    };
  }

  return {
    manual_override: true,
    categoria_macro: existing.categoria_macro,
    subcategoria: existing.subcategoria,
    produto_generico: existing.produto_generico,
    product_type_key: existing.product_type_key,
    product_type_label: existing.product_type_label,
    onde_guardamos_efetivo: existing.onde_guardamos_efetivo,
  };
}

/**
 * Formato unificado e canônico do ID de `users/{uid}/itens_expandidos`
 * compartilhado entre `reprocessPipeline` e `executeRecalculateUser`.
 */
export function buildUnifiedExpandedItemDocId(
  purchaseId: string,
  index: number,
): string {
  return sanitizeFirestoreDocId(`${purchaseId}__${index}`);
}

function buildDeterministicItemId(
  purchaseId: string,
  index: number,
  _compactKey?: string,
): string {
  return buildUnifiedExpandedItemDocId(purchaseId, index);
}

function isFiveLevelsResolved(record: NormalizedItemRecord): boolean {
  const t = record.taxonomy;
  return (
    !record.needs_curation &&
    !isLegacyTaxonomyValue(t.categoria_macro) &&
    !isLegacyTaxonomyValue(t.subcategoria) &&
    !isLegacyTaxonomyValue(t.produto_generico) &&
    !isLegacyTaxonomyValue(t.product_type_key) &&
    Boolean(t.product_type_label?.trim())
  );
}

function normalizedItemToPurchaseInstance(item: NormalizedItemRecord): PurchaseInstance {
  const qty =
    typeof item.quantidade_normalizada === 'number' &&
    Number.isFinite(item.quantidade_normalizada) &&
    item.quantidade_normalizada > 0
      ? item.quantidade_normalizada
      : 1;
  const unitPrice =
    typeof item.preco_unitario_efetivo === 'number' &&
    Number.isFinite(item.preco_unitario_efetivo) &&
    item.preco_unitario_efetivo >= 0
      ? item.preco_unitario_efetivo
      : 0;

  return {
    date: item.data_emissao,
    quantity: qty,
    unitPrice,
    totalPrice: Math.round(qty * unitPrice * 100) / 100,
    market: item.store_id ?? 'Mercado',
    unit: item.unidade_efetiva,
    itemName: item.ingestion.descricao_normalizada_salva || item.ingestion.descricao_higienizada,
    productKey: item.taxonomy.product_type_key,
    sku: item.taxonomy.sku_ean.sku,
    ean: item.taxonomy.sku_ean.ean ?? item.taxonomy.sku_ean.gtin,
  };
}

function lookupCatalogInMap(
  catalogMap: ReadonlyMap<string, CatalogTaxonomyReference> | undefined,
  keys: { gtin?: string; ean?: string; compactKey?: string },
): CatalogTaxonomyReference | null {
  if (!catalogMap || catalogMap.size === 0) {
    return null;
  }
  const candidates = [keys.gtin, keys.ean, keys.compactKey].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  for (const candidate of candidates) {
    const direct = catalogMap.get(candidate) ?? catalogMap.get(sanitizeFirestoreDocId(candidate));
    if (direct) {
      return direct;
    }
  }
  return null;
}

/**
 * Reconstrução cronológica pura e determinística do histórico derivado
 * (portada de `derivedHistoryRebuildService.ts` do Recompra Mobile):
 * 1. Ordena compras em ordem estritamente cronológica (`data_emissao ASC -> id ASC`)
 * 2. Higieniza ruído SEFAZ-SP ANTES da geração de chaves
 * 3. Preserva `manual_override === true` com precedência soberana
 * 4. Bloqueia cross-links de catálogo com `isGlobalCatalogEntryCoherentWithReceiptItem`
 * 5. Reconstrói taxonomia 5 níveis, unidades normalizadas e previsões do Motor 3.0
 */
export function reclassifyPurchasesChronologically(
  input: ChronologicalRebuildInput,
): ChronologicalRebuildResult {
  const referenceDateIso = input.referenceDate ?? new Date().toISOString();
  const sortedPurchases = sortPurchasesChronologically(input.purchases);

  const stats: ChronologicalRebuildStats = {
    purchases_sorted: sortedPurchases.length,
    items_processed: 0,
    noise_discarded: 0,
    sefaz_sanitized_count: 0,
    resolved_five_levels_count: 0,
    distinct_product_types: 0,
    overrides_preserved: 0,
    cross_links_blocked: 0,
    sampling_gaps_detected: 0,
    window_90d_count: 0,
    window_13m_count: 0,
    window_passive_count: 0,
    category_prior_count: 0,
    recently_restocked_count: 0,
    suggest_recurring_count: 0,
  };

  const normalizedItems: NormalizedItemRecord[] = [];
  const groupedByProductType = new Map<string, NormalizedItemRecord[]>();

  for (const purchase of sortedPurchases) {
    for (let idx = 0; idx < purchase.itens.length; idx += 1) {
      const rawItem = purchase.itens[idx];
      if (!rawItem) {
        continue;
      }

      const rawFiscal = stripDerivedTagsKeepingRawFiscal({
        ...rawItem,
        store_id: rawItem.store_id ?? purchase.store_id ?? purchase.estabelecimento,
        cnpj_emissor: rawItem.cnpj_emissor ?? purchase.cnpj_emissor,
        data_emissao: rawItem.data_emissao ?? purchase.data_emissao,
      });

      const ingestion = ingestReceiptItem(rawFiscal);
      if (ingestion.descricao_higienizada !== ingestion.descricao_original.trim()) {
        stats.sefaz_sanitized_count += 1;
      }

      if (ingestion.descartado_como_ruido) {
        stats.noise_discarded += 1;
        continue;
      }

      stats.items_processed += 1;

      const deterministicId = buildDeterministicItemId(
        purchase.id,
        idx,
        ingestion.chave_compacta_descricao,
      );

      const existingItem = input.existingNormalizedItems?.get(deterministicId) ?? null;
      const manualOverride = buildManualOverrideFromExisting(existingItem);

      const rawCatalogRef = manualOverride
        ? null
        : lookupCatalogInMap(input.catalogReferences, {
            gtin: rawFiscal.gtin,
            ean: rawFiscal.ean,
            compactKey: ingestion.chave_compacta_descricao,
          });

      let catalogToApply: CatalogTaxonomyReference | null = rawCatalogRef;
      let preBlockedCrossLinks: string[] = [];

      if (rawCatalogRef) {
        const coherence = isGlobalCatalogEntryCoherentWithReceiptItem(
          ingestion.descricao_normalizada_salva || ingestion.descricao_higienizada,
          rawCatalogRef,
        );
        if (!coherence.coherent) {
          preBlockedCrossLinks = coherence.blockedReasons;
          catalogToApply = null;
        }
      }

      const taxonomyResult = resolveProductTaxonomy({
        item: rawFiscal,
        ingestion,
        manual_override: manualOverride,
        catalog_reference: catalogToApply,
      });

      const allBlockedCrossLinks = Array.from(
        new Set([...preBlockedCrossLinks, ...taxonomyResult.blocked_cross_links]),
      );
      stats.cross_links_blocked += allBlockedCrossLinks.length;

      const unitResult = calculateNormalizedQuantity({
        unidadeFiscal: rawFiscal.unidade_raw ?? ingestion.embalagem.unidade,
        descricao: ingestion.descricao_normalizada_salva,
        quantidadeFiscal: rawFiscal.quantidade ?? ingestion.embalagem.quantidade,
        valorUnitario: rawFiscal.valor_unitario,
        valorTotal: rawFiscal.valor_total,
      });

      const candidateRecord: NormalizedItemRecord = {
        id: deterministicId,
        purchase_id: purchase.id,
        data_emissao: purchase.data_emissao,
        store_id: rawFiscal.store_id,
        cnpj_emissor: rawFiscal.cnpj_emissor,
        ingestion,
        taxonomy: taxonomyResult.taxonomy,
        taxonomy_source: taxonomyResult.source,
        blocked_cross_links: allBlockedCrossLinks,
        needs_curation: taxonomyResult.needs_curation,
        unidade_efetiva: unitResult.unidade_efetiva,
        quantidade_normalizada: unitResult.quantidade_normalizada,
        is_weighable_kg: unitResult.is_weighable_kg,
        trava_anti_fracao_aplicada: unitResult.trava_anti_fracao_aplicada,
        preco_unitario_efetivo: unitResult.preco_unitario_efetivo,
        manual_override: taxonomyResult.taxonomy.manual_override,
        manual_override_data: existingItem?.manual_override_data,
        updated_at: referenceDateIso,
      };

      const merged = mergeNormalizedItemPreservingOverride(existingItem, candidateRecord);
      if (merged.preserved_override) {
        stats.overrides_preserved += 1;
      }
      if (isFiveLevelsResolved(merged.record)) {
        stats.resolved_five_levels_count += 1;
      }

      normalizedItems.push(merged.record);

      const typeKey = merged.record.taxonomy.product_type_key;
      const bucket = groupedByProductType.get(typeKey) ?? [];
      bucket.push(merged.record);
      groupedByProductType.set(typeKey, bucket);
    }
  }

  stats.distinct_product_types = groupedByProductType.size;

  const userDistinct90dPurchasesCount = countDistinct90dPurchases(
    sortedPurchases.map((purchase) => ({
      id: purchase.id,
      date: purchase.data_emissao,
    })),
    referenceDateIso,
  );

  const rawPredictions: RepurchasePrediction[] = [];
  for (const [productTypeKey, items] of groupedByProductType.entries()) {
    const latestItem = items[items.length - 1];
    if (!latestItem) {
      continue;
    }
    const existingPref =
      input.existingPreferences?.get(productTypeKey) ??
      input.existingPreferences?.get(sanitizeFirestoreDocId(productTypeKey)) ??
      null;

    const prediction = analyzeItemRepurchase({
      productTypeKey,
      displayName: existingPref?.display_name?.trim() || latestItem.taxonomy.product_type_label,
      instances: items.map(normalizedItemToPurchaseInstance),
      referenceDate: referenceDateIso,
      preference: existingPref,
      categoriaMacro: existingPref?.manual_override
        ? existingPref.categoria_macro
        : latestItem.taxonomy.categoria_macro,
      subcategoria: existingPref?.manual_override
        ? existingPref.subcategoria
        : latestItem.taxonomy.subcategoria,
      ondeGuardamosEfetivo: existingPref?.manual_override
        ? existingPref.onde_guardamos_efetivo
        : latestItem.taxonomy.onde_guardamos_efetivo,
      total90dPurchasesCount: userDistinct90dPurchasesCount,
      strictRecurringGatekeeper: input.strictRecurringGatekeeper ?? false,
    });

    stats.sampling_gaps_detected += prediction.samplingGapsCount;
    if (prediction.temporalWindowUsed === 'window_90d_burn_rate') {
      stats.window_90d_count += 1;
    } else if (prediction.temporalWindowUsed === 'window_13m_median') {
      stats.window_13m_count += 1;
    } else if (prediction.temporalWindowUsed === 'window_passive_memory') {
      stats.window_passive_count += 1;
    } else {
      stats.category_prior_count += 1;
    }
    if (prediction.isRecentlyRestocked) {
      stats.recently_restocked_count += 1;
    }
    if (prediction.suggestMakeRecurring) {
      stats.suggest_recurring_count += 1;
    }

    rawPredictions.push(prediction);
  }

  return {
    sorted_purchases: sortedPurchases,
    normalized_items: normalizedItems,
    predictions: sortPredictionsByReplenishmentUrgency(rawPredictions),
    stats,
  };
}

/**
 * Job principal de reprocessamento e previsão do `recompra-core` (Motor 3.0 + Reconstrução Cronológica).
 *
 * Orquestra em fluxo determinístico e idempotente:
 * 1. Ordenação cronológica estrita (`data_emissao ASC -> id ASC`)
 * 2. Ingestão e higienização SEFAZ-SP (`ingestion.ts`)
 * 3. Resolução taxonômica 5 níveis com precedência soberana e bloqueio de vínculos cruzados (`taxonomy.ts`)
 * 4. Unidades, trava anti-batata 115g e economia simétrica Anti-Veja (`unitPricing.ts`)
 * 5. Cache de preços de 12h com fallback silencioso e sinônimos (`marketCache.ts`)
 * 6. Motor de Previsão 3.0 (3 janelas temporais, consolidação mesmo dia, sampling gaps, priors, debounce 72h)
 * 7. Persistência transacional respeitando `manual_override === true` (`firestoreRepo.ts`)
 */
export async function runReprocessPipeline(
  input: ReprocessPipelineInput,
  deps: ReprocessPipelineDeps,
): Promise<ReprocessPipelineResult> {
  const startedAtIso = new Date().toISOString();
  const dryRun = input.dry_run === true;
  const referenceDateIso = input.reference_date ?? startedAtIso;
  const referenceNowMs = parseTimestampMs(referenceDateIso, Date.now());
  const defaultCycleDays = input.default_cycle_days ?? DEFAULT_REPURCHASE_CYCLE_DAYS;

  // 0. Trava de idempotência: se já existe execução concluída para esta chave, retorna replay seguro.
  if (input.idempotency_key && !dryRun) {
    const previousRun =
      await deps.repo.getPipelineRunByIdempotencyKey<ReprocessPipelineResult>(
        input.idempotency_key,
      );
    if (previousRun && previousRun.status === 'completed') {
      return {
        ...previousRun.result,
        idempotent_replay: true,
      };
    }
  }

  const runId = crypto.randomUUID();
  const cacheMap =
    deps.marketCacheMap ??
    new Map<string, MarketCacheEntry<MarketPriceRecord> | MarketPriceRecord>();

  const rawPurchases =
    input.purchases ??
    (await deps.repo.listPurchases({
      purchaseIds: input.purchase_ids,
      limit: input.limit,
    }));

  // 1. Reconstrução cronológica estrita (sem descartar cupons)
  const purchases = sortPurchasesChronologically(rawPurchases);

  const summary: ReprocessPipelineSummary = {
    purchases_read: purchases.length,
    items_processed: 0,
    noise_discarded: 0,
    items_persisted: 0,
    preferences_updated: 0,
    overrides_preserved: 0,
    cross_links_blocked: 0,
    clean_basket_count: 0,
    orphan_preferences_discarded: 0,
    market_cache_fallbacks: 0,
    sefaz_sanitized_count: 0,
    resolved_five_levels_count: 0,
    distinct_product_types: 0,
    sampling_gaps_detected: 0,
    window_90d_count: 0,
    window_13m_count: 0,
    window_passive_count: 0,
    category_prior_count: 0,
    recently_restocked_count: 0,
    suggest_recurring_count: 0,
  };

  const processedItems: NormalizedItemRecord[] = [];
  const groupedByProductType = new Map<string, NormalizedItemRecord[]>();

  for (const purchase of purchases) {
    for (let idx = 0; idx < purchase.itens.length; idx += 1) {
      const rawItem = purchase.itens[idx];
      if (!rawItem) {
        continue;
      }

      const enrichedItem = stripDerivedTagsKeepingRawFiscal({
        ...rawItem,
        store_id: rawItem.store_id ?? purchase.store_id ?? purchase.estabelecimento,
        cnpj_emissor: rawItem.cnpj_emissor ?? purchase.cnpj_emissor,
        data_emissao: rawItem.data_emissao ?? purchase.data_emissao,
      });

      const ingestion = ingestReceiptItem(enrichedItem);
      if (ingestion.descricao_higienizada !== ingestion.descricao_original.trim()) {
        summary.sefaz_sanitized_count += 1;
      }

      if (ingestion.descartado_como_ruido) {
        summary.noise_discarded += 1;
        continue;
      }

      summary.items_processed += 1;

      const deterministicId = buildDeterministicItemId(
        purchase.id,
        idx,
        ingestion.chave_compacta_descricao,
      );

      const existingItem = await deps.repo.getNormalizedItem(deterministicId);
      const manualOverride = buildManualOverrideFromExisting(existingItem);
      const catalogRef = manualOverride
        ? null
        : await deps.repo.getCatalogReference({
            gtin: enrichedItem.gtin,
            ean: enrichedItem.ean,
            compactKey: ingestion.chave_compacta_descricao,
          });

      const taxonomyResult = resolveProductTaxonomy({
        item: enrichedItem,
        ingestion,
        manual_override: manualOverride,
        catalog_reference: catalogRef,
      });

      summary.cross_links_blocked += taxonomyResult.blocked_cross_links.length;

      const unitResult = calculateNormalizedQuantity({
        unidadeFiscal: enrichedItem.unidade_raw ?? ingestion.embalagem.unidade,
        descricao: ingestion.descricao_normalizada_salva,
        quantidadeFiscal: enrichedItem.quantidade ?? ingestion.embalagem.quantidade,
        valorUnitario: enrichedItem.valor_unitario,
        valorTotal: enrichedItem.valor_total,
      });

      const candidateRecord: NormalizedItemRecord = {
        id: deterministicId,
        purchase_id: purchase.id,
        data_emissao: purchase.data_emissao,
        store_id: enrichedItem.store_id,
        cnpj_emissor: enrichedItem.cnpj_emissor,
        ingestion,
        taxonomy: taxonomyResult.taxonomy,
        taxonomy_source: taxonomyResult.source,
        blocked_cross_links: taxonomyResult.blocked_cross_links,
        needs_curation: taxonomyResult.needs_curation,
        unidade_efetiva: unitResult.unidade_efetiva,
        quantidade_normalizada: unitResult.quantidade_normalizada,
        is_weighable_kg: unitResult.is_weighable_kg,
        trava_anti_fracao_aplicada: unitResult.trava_anti_fracao_aplicada,
        preco_unitario_efetivo: unitResult.preco_unitario_efetivo,
        manual_override: taxonomyResult.taxonomy.manual_override,
        manual_override_data: existingItem?.manual_override_data,
        updated_at: referenceDateIso,
      };

      const upsertOutcome = dryRun
        ? mergeNormalizedItemPreservingOverride(existingItem, candidateRecord)
        : await deps.repo.upsertNormalizedItem(candidateRecord);

      if (!dryRun) {
        summary.items_persisted += 1;
      }
      if (upsertOutcome.preserved_override) {
        summary.overrides_preserved += 1;
      }
      if (isFiveLevelsResolved(upsertOutcome.record)) {
        summary.resolved_five_levels_count += 1;
      }

      processedItems.push(upsertOutcome.record);

      const typeKey = upsertOutcome.record.taxonomy.product_type_key.trim();
      if (
        typeKey.length > 0 &&
        upsertOutcome.record.taxonomy.categoria_macro !== '' &&
        upsertOutcome.record.taxonomy.onde_guardamos_efetivo !== ''
      ) {
        const bucket = groupedByProductType.get(typeKey) ?? [];
        bucket.push(upsertOutcome.record);
        groupedByProductType.set(typeKey, bucket);
      }
    }
  }

  summary.distinct_product_types = groupedByProductType.size;

  // 2. Atualiza preferências de recompra agregadas por product_type_key usando Motor 3.0
  const updatedPreferencesByKey = new Map<string, RepurchasePreferenceRecord>();
  const userDistinct90dPurchasesCount = countDistinct90dPurchases(
    purchases.map((purchase) => ({
      id: purchase.id,
      date: purchase.data_emissao,
    })),
    referenceDateIso,
  );

  for (const [productTypeKey, items] of groupedByProductType.entries()) {
    const sortedByDate = [...items].sort(
      (a, b) =>
        parseTimestampMs(a.data_emissao, referenceNowMs) -
        parseTimestampMs(b.data_emissao, referenceNowMs),
    );

    const latestItem = sortedByDate[sortedByDate.length - 1];
    if (!latestItem) {
      continue;
    }

    const existingPref = await deps.repo.getRepurchasePreference(productTypeKey);
    const latestPurchaseMs = parseTimestampMs(latestItem.data_emissao, referenceNowMs);
    const previousPurchaseMs = existingPref?.last_purchase_date
      ? parseTimestampMs(existingPref.last_purchase_date, 0)
      : 0;
    const hasSubsequentPurchase =
      existingPref !== null &&
      previousPurchaseMs > 0 &&
      latestPurchaseMs > previousPurchaseMs;

    const motor3Prediction = analyzeItemRepurchase({
      productTypeKey,
      displayName: existingPref?.display_name?.trim() || latestItem.taxonomy.product_type_label,
      instances: sortedByDate.map(normalizedItemToPurchaseInstance),
      referenceDate: referenceDateIso,
      preference: existingPref,
      categoriaMacro: existingPref?.manual_override
        ? existingPref.categoria_macro
        : latestItem.taxonomy.categoria_macro,
      subcategoria: existingPref?.manual_override
        ? existingPref.subcategoria
        : latestItem.taxonomy.subcategoria,
      ondeGuardamosEfetivo: existingPref?.manual_override
        ? existingPref.onde_guardamos_efetivo
        : latestItem.taxonomy.onde_guardamos_efetivo,
      total90dPurchasesCount: userDistinct90dPurchasesCount,
      strictRecurringGatekeeper: false,
      hasSubsequentPurchaseOverride: hasSubsequentPurchase,
    });

    summary.sampling_gaps_detected += motor3Prediction.samplingGapsCount;
    if (motor3Prediction.temporalWindowUsed === 'window_90d_burn_rate') {
      summary.window_90d_count += 1;
    } else if (motor3Prediction.temporalWindowUsed === 'window_13m_median') {
      summary.window_13m_count += 1;
    } else if (motor3Prediction.temporalWindowUsed === 'window_passive_memory') {
      summary.window_passive_count += 1;
    } else {
      summary.category_prior_count += 1;
    }
    if (motor3Prediction.isRecentlyRestocked) {
      summary.recently_restocked_count += 1;
    }
    if (motor3Prediction.suggestMakeRecurring) {
      summary.suggest_recurring_count += 1;
    }

    const historicalPrice = latestItem.preco_unitario_efetivo;
    const historicalPackUnits = latestItem.ingestion.embalagem.multipack.pack_quantity;

    let marketComparison: MarketComparisonSnapshot | undefined;
    if (input.target_market) {
      const searchTerms = expandSearchSynonyms(latestItem.taxonomy.product_type_label);
      const cacheKey = buildMarketCacheKey(input.target_market, productTypeKey);

      if (!cacheMap.has(cacheKey)) {
        const persistedCache = await deps.repo.getMarketCacheEntry(cacheKey);
        if (persistedCache) {
          cacheMap.set(cacheKey, persistedCache);
        }
      }

      const fetchFn = deps.marketFetchFn
        ? () =>
            deps.marketFetchFn!({
              market: input.target_market!,
              productTypeKey,
              searchTerms,
            })
        : undefined;

      const lookup = await getMarketPriceWithFallback(
        input.target_market,
        productTypeKey,
        cacheMap,
        fetchFn,
        { nowMs: referenceNowMs, ttlMs: MARKET_CACHE_TTL_MS },
      );

      if (lookup.source === 'cache_fallback') {
        summary.market_cache_fallbacks += 1;
      }

      if (lookup.source === 'live_api' && lookup.data && !dryRun) {
        await deps.repo.setMarketCacheEntry(cacheKey, {
          data: lookup.data,
          cachedAt: referenceNowMs,
          ttlMs: MARKET_CACHE_TTL_MS,
        });
      }

      const savings =
        lookup.data && typeof historicalPrice === 'number'
          ? calculateSymmetricSavings(
              historicalPrice,
              lookup.data.price,
              historicalPackUnits,
              lookup.data.pack_units ?? 1,
            )
          : undefined;

      marketComparison = {
        market: input.target_market,
        source: lookup.source,
        matched_terms: searchTerms,
        market_price: lookup.data?.price,
        market_pack_units: lookup.data?.pack_units,
        savings,
        fallback_reason: lookup.fallbackReason,
      };
    }

    const resolvedMacro = latestItem.taxonomy.categoria_macro;
    const resolvedComodo = latestItem.taxonomy.onde_guardamos_efetivo;
    if (!resolvedMacro || !resolvedComodo) {
      continue;
    }

    const candidatePref: RepurchasePreferenceRecord = {
      id: sanitizeFirestoreDocId(productTypeKey),
      product_type_key: productTypeKey,
      display_name: latestItem.taxonomy.product_type_label,
      categoria_macro: resolvedMacro,
      subcategoria: latestItem.taxonomy.subcategoria,
      produto_generico: latestItem.taxonomy.produto_generico,
      product_type_label: latestItem.taxonomy.product_type_label,
      onde_guardamos_efetivo: resolvedComodo,
      manual_override: existingPref?.manual_override ?? latestItem.manual_override,
      manual_override_data:
        existingPref?.manual_override_data ?? latestItem.manual_override_data,
      manual_feedback: existingPref?.manual_feedback,
      average_cycle_days: motor3Prediction.estimatedCycleDays,
      cadence_days: existingPref?.cadence_days ?? motor3Prediction.estimatedCycleDays ?? undefined,
      custom_cycle_days: existingPref?.custom_cycle_days,
      manual_cadence_days: existingPref?.manual_cadence_days,
      days_until_next: motor3Prediction.daysUntilNext,
      days_since_last_purchase: motor3Prediction.daysSinceLastPurchase,
      predicted_next_date: motor3Prediction.predictedNextDate,
      has_subsequent_purchase: hasSubsequentPurchase,
      urgency_status: motor3Prediction.urgencyStatus,
      urgency_score: motor3Prediction.urgencyScore,
      temporal_window_used: motor3Prediction.temporalWindowUsed,
      cycle_calculation_mode: motor3Prediction.cycleCalculationMode,
      confidence: motor3Prediction.confidence,
      confidence_reason: motor3Prediction.confidenceReason,
      daily_consumption_rate: motor3Prediction.dailyConsumptionRate,
      habitual_quantity: motor3Prediction.habitualQuantity,
      total_purchases: motor3Prediction.totalPurchases,
      recent_90d_purchases_count: motor3Prediction.recent90dPurchasesCount,
      sampling_gaps_count: motor3Prediction.samplingGapsCount,
      is_recently_restocked: motor3Prediction.isRecentlyRestocked,
      is_passive_window_only: motor3Prediction.isPassiveWindowOnly,
      eligible_for_replenishment: motor3Prediction.eligibleForReplenishment,
      is_recurring:
        existingPref?.manual_override === true && existingPref.is_recurring !== undefined
          ? existingPref.is_recurring
          : motor3Prediction.autoPromotedRecurring,
      is_spot:
        existingPref?.manual_override === true && existingPref.is_spot !== undefined
          ? existingPref.is_spot
          : !motor3Prediction.autoPromotedRecurring,
      suggest_make_recurring: motor3Prediction.suggestMakeRecurring,
      frequency_classification: motor3Prediction.frequencyClassification,
      recurrence_label: motor3Prediction.recurrenceLabel,
      recurrence_regime: motor3Prediction.recurrenceRegime,
      recurrence_relative_frequency_90d: motor3Prediction.recurrenceRelativeFrequency90d,
      user_90d_purchases_count: motor3Prediction.user90dPurchasesCount,
      auto_promoted_recurring: motor3Prediction.autoPromotedRecurring,
      recurrence_source: motor3Prediction.recurrenceSource,
      recurrence_decision_reason: motor3Prediction.recurrenceDecisionReason,
      last_purchase_date: latestItem.data_emissao,
      historical_price: historicalPrice,
      historical_pack_units: historicalPackUnits,
      market_comparison: marketComparison,
      updated_at: referenceDateIso,
    };

    const prefOutcome = dryRun
      ? mergePreferencePreservingOverride(existingPref, candidatePref)
      : await deps.repo.upsertRepurchasePreference(candidatePref);

    if (!dryRun) {
      summary.preferences_updated += 1;
    }
    if (prefOutcome.preserved_override) {
      summary.overrides_preserved += 1;
    }

    updatedPreferencesByKey.set(prefOutcome.record.product_type_key, prefOutcome.record);
  }

  // 3. Monta cesta recorrente limpa unindo preferências persistidas e atualizadas (descartando órfãos)
  const existingPreferences = await deps.repo.listRepurchasePreferences();
  const combinedPreferencesMap = new Map<string, RepurchasePreferenceRecord>();

  for (const pref of existingPreferences) {
    combinedPreferencesMap.set(pref.id || pref.product_type_key, pref);
  }
  for (const [key, pref] of updatedPreferencesByKey.entries()) {
    combinedPreferencesMap.set(sanitizeFirestoreDocId(key), pref);
  }

  const allPreferences = Array.from(combinedPreferencesMap.values());
  const cleanBasket = filterCleanRecurringBasket(allPreferences);
  summary.clean_basket_count = cleanBasket.length;
  summary.orphan_preferences_discarded = allPreferences.length - cleanBasket.length;

  const recurringBasket: ReprocessBasketItem[] = cleanBasket
    .map((cleanPref) => {
      const full = allPreferences.find(
        (candidate) =>
          candidate.product_type_key.trim() === cleanPref.product_type_key &&
          candidate.display_name?.trim() === cleanPref.display_name,
      );
      const daysUntilNext = full?.days_until_next ?? defaultCycleDays;
      const hasSubsequentPurchase = full?.has_subsequent_purchase ?? false;
      const urgencyStatus =
        full?.urgency_status ??
        evaluateUrgencyStatus(daysUntilNext, hasSubsequentPurchase, full?.manual_feedback);

      return {
        ...cleanPref,
        days_until_next: daysUntilNext,
        average_cycle_days: full?.average_cycle_days,
        urgency_status: urgencyStatus,
        urgency_score: full?.urgency_score,
        temporal_window_used: full?.temporal_window_used,
        cycle_calculation_mode: full?.cycle_calculation_mode,
        confidence: full?.confidence,
        confidence_reason: full?.confidence_reason,
        predicted_next_date: full?.predicted_next_date,
        daily_consumption_rate: full?.daily_consumption_rate,
        habitual_quantity: full?.habitual_quantity,
        sampling_gaps_count: full?.sampling_gaps_count,
        is_recently_restocked: full?.is_recently_restocked,
        is_passive_window_only: full?.is_passive_window_only,
        eligible_for_replenishment: full?.eligible_for_replenishment,
        is_recurring: full?.is_recurring,
        suggest_make_recurring: full?.suggest_make_recurring,
        market_comparison: full?.market_comparison,
      };
    })
    .sort((a, b) => {
      const eligA = a.eligible_for_replenishment !== false;
      const eligB = b.eligible_for_replenishment !== false;
      if (eligA !== eligB) {
        return eligA ? -1 : 1;
      }
      const restockA = a.is_recently_restocked === true;
      const restockB = b.is_recently_restocked === true;
      if (restockA !== restockB) {
        return restockA ? 1 : -1;
      }
      const scoreA = typeof a.urgency_score === 'number' ? a.urgency_score : -1;
      const scoreB = typeof b.urgency_score === 'number' ? b.urgency_score : -1;
      if (scoreB !== scoreA) {
        return scoreB - scoreA;
      }
      return a.display_name.localeCompare(b.display_name, 'pt-BR');
    });

  const finalResult: ReprocessPipelineResult = {
    run_id: runId,
    idempotency_key: input.idempotency_key,
    idempotent_replay: false,
    dry_run: dryRun,
    reference_date: referenceDateIso,
    summary,
    processed_items: processedItems,
    recurring_basket: recurringBasket,
  };

  if (input.idempotency_key && !dryRun) {
    await deps.repo.savePipelineRun({
      run_id: runId,
      idempotency_key: input.idempotency_key,
      status: 'completed',
      dry_run: false,
      started_at: startedAtIso,
      finished_at: new Date().toISOString(),
      result: finalResult,
    });
  }

  return finalResult;
}
