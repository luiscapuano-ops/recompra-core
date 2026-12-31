import type { Firestore } from 'firebase-admin/firestore';
import type {
  CatalogTaxonomyReference,
  CategoriaMacro,
  ManualFeedback,
  ManualOverrideInput,
  MeasureUnit,
  OndeGuardamosEfetivo,
  ProductTaxonomy,
  ReceiptItemInput,
  SanitizedIngestionResult,
  UrgencyStatus,
} from '../types/index.ts';
import type { MarketCacheEntry, MarketPriceRecord } from '../engines/marketCache.ts';
import type { SymmetricSavingsResult } from '../engines/unitPricing.ts';
import type {
  CycleCalculationMode,
  FeedbackEvent,
  FrequencyClassification,
  PredictionConfidence,
  RecurrenceDensityRegime,
  RecurrencePromotionLabel,
  RecurrenceSource,
  TemporalWindowUsed,
} from '../engines/repurchase.ts';
import { getDb } from '../config/firebase.ts';
import { stripDiacritics } from '../engines/ingestion.ts';
import { readCanonicalGlobalCatalogDoc } from '../engines/globalCatalogSchema.ts';
import {
  FirestoreStoreCategoryTreeStore,
  incorporateStoreCategoryPathIntoTree,
} from '../services/storeCategoryTreeService.ts';

function toCompactDescriptionLookupKey(raw: string | undefined): string {
  if (!raw) return '';
  const cleaned = stripDiacritics(raw.trim())
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '');
  return cleaned.length >= 4 && !/^\d+$/.test(cleaned) ? cleaned : '';
}

export const RECOMPRA_COLLECTIONS = {
  globalCatalog: 'global_products_catalog',
  pipelineRuns: 'pipeline_runs',
} as const;

export interface PurchaseRecord {
  id: string;
  store_id?: string;
  estabelecimento?: string;
  cnpj_emissor?: string;
  data_emissao: string;
  hora?: string;
  origem?: string;
  itens: ReceiptItemInput[];
  processed_at?: string;
  pipeline_version?: string;
}

export interface NormalizedItemRecord {
  id: string;
  purchase_id: string;
  data_emissao: string;
  store_id?: string;
  cnpj_emissor?: string;
  ingestion: SanitizedIngestionResult;
  taxonomy: ProductTaxonomy;
  taxonomy_source: string;
  blocked_cross_links: string[];
  needs_curation: boolean;
  unidade_efetiva: MeasureUnit;
  quantidade_normalizada: number;
  is_weighable_kg: boolean;
  trava_anti_fracao_aplicada: boolean;
  preco_unitario_efetivo?: number;
  manual_override: boolean;
  manual_override_data?: ManualOverrideInput;
  updated_at: string;
}

export interface MarketComparisonSnapshot {
  market: string;
  source: 'live_api' | 'cache_fresh' | 'cache_fallback' | 'miss';
  matched_terms: string[];
  market_price?: number;
  market_pack_units?: number;
  savings?: SymmetricSavingsResult;
  fallback_reason?: string;
}

export interface RepurchasePreferenceRecord {
  id: string;
  product_type_key: string;
  display_name: string | null;
  categoria_macro: CategoriaMacro;
  subcategoria: string;
  produto_generico: string;
  product_type_label: string;
  onde_guardamos_efetivo: OndeGuardamosEfetivo;
  manual_override: boolean;
  manual_override_data?: ManualOverrideInput;
  manual_feedback?: ManualFeedback;
  average_cycle_days: number | null;
  cadence_days?: number;
  custom_cycle_days?: number;
  manual_cadence_days?: number;
  days_until_next: number | null;
  days_since_last_purchase?: number;
  predicted_next_date?: string | null;
  has_subsequent_purchase: boolean;
  urgency_status: UrgencyStatus;
  urgency_score?: number;
  temporal_window_used?: TemporalWindowUsed;
  cycle_calculation_mode?: CycleCalculationMode;
  confidence?: PredictionConfidence;
  confidence_reason?: string;
  daily_consumption_rate?: number;
  habitual_quantity?: number;
  total_purchases?: number;
  recent_90d_purchases_count?: number;
  sampling_gaps_count?: number;
  is_recently_restocked?: boolean;
  is_passive_window_only?: boolean;
  eligible_for_replenishment?: boolean;
  is_recurring?: boolean;
  is_spot?: boolean;
  suggest_make_recurring?: boolean;
  frequency_classification?: FrequencyClassification;
  recurrence_label?: RecurrencePromotionLabel;
  recurrence_regime?: RecurrenceDensityRegime;
  recurrence_relative_frequency_90d?: number;
  user_90d_purchases_count?: number;
  auto_promoted_recurring?: boolean;
  recurrence_source?: RecurrenceSource;
  recurrence_decision_reason?: string;
  ignorar_reposicao?: boolean;
  status?: string;
  historico_nfce_confirmado?: boolean;
  feedback_history?: FeedbackEvent[];
  last_purchase_date?: string;
  historical_price?: number;
  historical_pack_units?: number;
  market_comparison?: MarketComparisonSnapshot;
  updated_at: string;
}

export interface PipelineRunRecord<TSummary = Record<string, unknown>> {
  run_id: string;
  idempotency_key: string;
  status: 'completed' | 'failed';
  dry_run: boolean;
  started_at: string;
  finished_at: string;
  result: TSummary;
}

export interface UpsertResult<T> {
  action: 'created' | 'updated' | 'preserved_override';
  preserved_override: boolean;
  record: T;
}

export interface ListPurchasesFilter {
  purchaseIds?: string[];
  limit?: number;
}

export interface RecompraRepository {
  listPurchases(filter?: ListPurchasesFilter): Promise<PurchaseRecord[]>;
  getCatalogReference(lookupKeys: {
    gtin?: string;
    ean?: string;
    compactKey?: string;
  }): Promise<CatalogTaxonomyReference | null>;
  getNormalizedItem(id: string): Promise<NormalizedItemRecord | null>;
  upsertNormalizedItem(record: NormalizedItemRecord): Promise<UpsertResult<NormalizedItemRecord>>;
  listRepurchasePreferences(): Promise<RepurchasePreferenceRecord[]>;
  getRepurchasePreference(
    productTypeKey: string,
  ): Promise<RepurchasePreferenceRecord | null>;
  upsertRepurchasePreference(
    record: RepurchasePreferenceRecord,
  ): Promise<UpsertResult<RepurchasePreferenceRecord>>;
  getMarketCacheEntry(
    cacheKey: string,
  ): Promise<MarketCacheEntry<MarketPriceRecord> | null>;
  setMarketCacheEntry(
    cacheKey: string,
    entry: MarketCacheEntry<MarketPriceRecord>,
  ): Promise<void>;
  getPipelineRunByIdempotencyKey<TSummary>(
    idempotencyKey: string,
  ): Promise<PipelineRunRecord<TSummary> | null>;
  savePipelineRun<TSummary>(record: PipelineRunRecord<TSummary>): Promise<void>;
}

/**
 * Sanitiza chaves para uso seguro como document ID no Firestore
 * (remove '/', '..', espaços e caracteres de controle, prevenindo path injection).
 */
export function sanitizeFirestoreDocId(rawId: string): string {
  const cleaned = rawId
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[/\\]+/g, '_')
    .replace(/\.\.+/g, '_')
    .replace(/[^a-zA-Z0-9._:-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 128);

  if (cleaned.length === 0) {
    throw new RangeError('ID de documento inválido após sanitização.');
  }

  return cleaned;
}

/**
 * Mescla um item normalizado garantindo proteção absoluta de `manual_override === true`.
 * Quando o registro existente possui curadoria soberana, nenhum campo taxonômico ou
 * cômodo físico derivado sobrescreve o valor curado manualmente.
 */
export function mergeNormalizedItemPreservingOverride(
  existing: NormalizedItemRecord | null,
  incoming: NormalizedItemRecord,
): UpsertResult<NormalizedItemRecord> {
  if (!existing) {
    return {
      action: 'created',
      preserved_override: false,
      record: incoming,
    };
  }

  if (existing.manual_override === true) {
    const merged: NormalizedItemRecord = {
      ...incoming,
      taxonomy: {
        ...existing.taxonomy,
        sku_ean: {
          ...incoming.taxonomy.sku_ean,
          ...existing.taxonomy.sku_ean,
        },
        manual_override: true,
      },
      taxonomy_source: 'manual_override',
      needs_curation: false,
      manual_override: true,
      manual_override_data: existing.manual_override_data ?? incoming.manual_override_data,
    };

    return {
      action: 'preserved_override',
      preserved_override: true,
      record: merged,
    };
  }

  return {
    action: 'updated',
    preserved_override: false,
    record: incoming,
  };
}

/**
 * Mescla uma preferência de recompra preservando estritamente `manual_override === true`.
 * Campos derivados operacionais (urgência, dias até próxima compra, preço histórico e
 * comparação de mercado) continuam sendo atualizados sem tocar na curadoria soberana.
 */
export function mergePreferencePreservingOverride(
  existing: RepurchasePreferenceRecord | null,
  incoming: RepurchasePreferenceRecord,
): UpsertResult<RepurchasePreferenceRecord> {
  if (!existing) {
    return {
      action: 'created',
      preserved_override: false,
      record: incoming,
    };
  }

  if (existing.manual_override === true) {
    const hasLockedRecurrence =
      existing.is_recurring !== undefined || existing.is_spot !== undefined;
    const lockedIsRecurring = existing.is_recurring ?? incoming.is_recurring;
    const lockedIsSpot = existing.is_spot ?? incoming.is_spot;
    const lockedFrequencyClassification = hasLockedRecurrence
      ? existing.frequency_classification ??
        (existing.is_recurring === true ? 'recorrente' : 'pontual')
      : incoming.frequency_classification;
    const lockedRecurrenceLabel = hasLockedRecurrence
      ? existing.recurrence_label ??
        (existing.is_recurring === true ? 'Recorrente' : 'Ocasional')
      : incoming.recurrence_label;

    const merged: RepurchasePreferenceRecord = {
      ...incoming,
      product_type_key: existing.product_type_key,
      display_name: existing.display_name ?? incoming.display_name,
      categoria_macro: existing.categoria_macro,
      subcategoria: existing.subcategoria,
      produto_generico: existing.produto_generico,
      product_type_label: existing.product_type_label,
      onde_guardamos_efetivo: existing.onde_guardamos_efetivo,
      manual_override: true,
      manual_override_data: existing.manual_override_data ?? incoming.manual_override_data,
      manual_feedback: existing.manual_feedback ?? incoming.manual_feedback,
      custom_cycle_days: existing.custom_cycle_days ?? incoming.custom_cycle_days,
      manual_cadence_days: existing.manual_cadence_days ?? incoming.manual_cadence_days,
      cadence_days: existing.cadence_days ?? incoming.cadence_days,
      is_recurring: lockedIsRecurring,
      is_spot: lockedIsSpot,
      frequency_classification: lockedFrequencyClassification,
      recurrence_label: lockedRecurrenceLabel,
      recurrence_source: hasLockedRecurrence
        ? 'manual_override'
        : existing.recurrence_source ?? incoming.recurrence_source,
      ignorar_reposicao: existing.ignorar_reposicao ?? incoming.ignorar_reposicao,
      feedback_history: existing.feedback_history ?? incoming.feedback_history,
    };

    return {
      action: 'preserved_override',
      preserved_override: true,
      record: merged,
    };
  }

  return {
    action: 'updated',
    preserved_override: false,
    record: {
      ...incoming,
      manual_feedback: incoming.manual_feedback ?? existing.manual_feedback,
      custom_cycle_days: incoming.custom_cycle_days ?? existing.custom_cycle_days,
      manual_cadence_days: incoming.manual_cadence_days ?? existing.manual_cadence_days,
      is_recurring: incoming.is_recurring ?? existing.is_recurring,
      is_spot: incoming.is_spot ?? existing.is_spot,
      ignorar_reposicao: incoming.ignorar_reposicao ?? existing.ignorar_reposicao,
      feedback_history: incoming.feedback_history ?? existing.feedback_history,
    },
  };
}

export interface FirestoreRepositoryOptions {
  userUid?: string;
}

function coerceIsoDate(value: unknown): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value && typeof value === 'object' && 'toDate' in value) {
    const fn = (value as { toDate?: unknown }).toDate;
    if (typeof fn === 'function') {
      try {
        return (fn as () => Date)().toISOString();
      } catch {
        // fallback below
      }
    }
  }
  return new Date().toISOString();
}

function coerceFiniteNumber(value: unknown): number | undefined {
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

function normalizePurchaseDocument(docId: string, raw: Record<string, unknown>): PurchaseRecord {
  const rawList = Array.isArray(raw.itens)
    ? raw.itens
    : Array.isArray(raw.items)
      ? raw.items
      : [];

  const itens: ReceiptItemInput[] = rawList
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .map((entry) => {
      const descricaoRaw =
        (typeof entry.descricao_raw === 'string' && entry.descricao_raw) ||
        (typeof entry.descricao === 'string' && entry.descricao) ||
        (typeof entry.description === 'string' && entry.description) ||
        (typeof entry.name === 'string' && entry.name) ||
        (typeof entry.nome === 'string' && entry.nome) ||
        '';

      return {
        descricao_raw: descricaoRaw,
        codigo_loja:
          typeof entry.codigo_loja === 'string' ? entry.codigo_loja : undefined,
        sku: typeof entry.sku === 'string' ? entry.sku : undefined,
        ean:
          typeof entry.ean === 'string'
            ? entry.ean
            : typeof entry.barcode === 'string'
              ? entry.barcode
              : undefined,
        gtin: typeof entry.gtin === 'string' ? entry.gtin : undefined,
        unidade_raw:
          typeof entry.unidade_raw === 'string'
            ? entry.unidade_raw
            : typeof entry.unidade === 'string'
              ? entry.unidade
              : typeof entry.unit === 'string'
                ? entry.unit
                : undefined,
        quantidade: coerceFiniteNumber(entry.quantidade ?? entry.qty ?? entry.quantity),
        valor_unitario: coerceFiniteNumber(
          entry.valor_unitario ?? entry.unit_price ?? entry.unitPrice ?? entry.preco_unitario,
        ),
        valor_total: coerceFiniteNumber(
          entry.valor_total ?? entry.total_price ?? entry.totalPrice ?? entry.preco_total,
        ),
        cnpj_emissor:
          typeof entry.cnpj_emissor === 'string' ? entry.cnpj_emissor : undefined,
        store_id: typeof entry.store_id === 'string' ? entry.store_id : undefined,
        data_emissao:
          typeof entry.data_emissao === 'string' ? entry.data_emissao : undefined,
      };
    })
    .filter((item) => item.descricao_raw.trim().length > 0);

  const estabelecimento =
    (typeof raw.estabelecimento === 'string' && raw.estabelecimento.trim()) ||
    (typeof raw.mercado === 'string' && raw.mercado.trim()) ||
    (typeof raw.market === 'string' && raw.market.trim()) ||
    undefined;

  return {
    id: docId,
    store_id:
      typeof raw.store_id === 'string'
        ? raw.store_id
        : estabelecimento,
    estabelecimento,
    cnpj_emissor: typeof raw.cnpj_emissor === 'string' ? raw.cnpj_emissor : undefined,
    data_emissao: coerceIsoDate(raw.data_emissao ?? raw.date ?? raw.data ?? raw.createdAt),
    hora: typeof raw.hora === 'string' ? raw.hora : undefined,
    origem: typeof raw.origem === 'string' ? raw.origem : undefined,
    itens,
  };
}

/**
 * Implementação concreta do repositório usando o Firestore Admin SDK configurado
 * em `src/config/firebase.ts` (`zinc-shard-226315` / `ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318`).
 */
export class FirestoreRecompraRepository implements RecompraRepository {
  private readonly firestore: Firestore;
  private readonly purchasesPath: string;
  private readonly normalizedItemsPath: string;
  private readonly repurchasePreferencesPath: string;
  private readonly catalogPaths: string[];

  constructor(firestoreInstance?: Firestore, options?: FirestoreRepositoryOptions) {
    this.firestore = firestoreInstance ?? getDb();
    const safeUid = options?.userUid ? sanitizeFirestoreDocId(options.userUid) : null;

    if (!safeUid) {
      throw new RangeError(
        'Informe userUid (uid) para operar o repositório no Firestore (coleções raiz legadas foram aposentadas).',
      );
    }

    this.purchasesPath = `users/${safeUid}/compras`;
    this.normalizedItemsPath = `users/${safeUid}/itens_expandidos`;
    this.repurchasePreferencesPath = `users/${safeUid}/preferencias_itens`;
    this.catalogPaths = [RECOMPRA_COLLECTIONS.globalCatalog];
  }

  async listPurchases(filter?: ListPurchasesFilter): Promise<PurchaseRecord[]> {
    const col = this.firestore.collection(this.purchasesPath);

    if (filter?.purchaseIds && filter.purchaseIds.length > 0) {
      const results: PurchaseRecord[] = [];
      for (const rawId of filter.purchaseIds) {
        const docId = sanitizeFirestoreDocId(rawId);
        const snap = await col.doc(docId).get();
        if (snap.exists) {
          results.push(
            normalizePurchaseDocument(snap.id, (snap.data() as Record<string, unknown>) ?? {}),
          );
        }
      }
      return results;
    }

    const limit = Math.min(Math.max(filter?.limit ?? 50, 1), 500);
    const snapshot = await col.limit(limit).get();
    return snapshot.docs.map((doc) =>
      normalizePurchaseDocument(doc.id, (doc.data() as Record<string, unknown>) ?? {}),
    );
  }

  async getCatalogReference(lookupKeys: {
    gtin?: string;
    ean?: string;
    compactKey?: string;
  }): Promise<CatalogTaxonomyReference | null> {
    const candidates = [lookupKeys.gtin, lookupKeys.ean, lookupKeys.compactKey].filter(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    );

    const compactDescKey = toCompactDescriptionLookupKey(lookupKeys.compactKey);

    const hydrateCatalogRef = (
      docId: string,
      raw: Record<string, unknown>,
    ): CatalogTaxonomyReference => {
      const read = readCanonicalGlobalCatalogDoc(raw, docId);
      return {
        ...raw,
        ...(read.category_macro ? { categoria_macro: read.category_macro as CategoriaMacro } : {}),
        ...(read.subcategory ? { subcategoria: read.subcategory } : {}),
        ...(read.produto_generico ? { produto_generico: read.produto_generico } : {}),
        ...(read.product_type_key ? { product_type_key: read.product_type_key } : {}),
        ...(read.storage_location
          ? { onde_guardamos_efetivo: read.storage_location as OndeGuardamosEfetivo }
          : {}),
      } as CatalogTaxonomyReference;
    };

    for (const catalogPath of this.catalogPaths) {
      const col = this.firestore.collection(catalogPath);
      for (const candidate of candidates) {
        const docId = sanitizeFirestoreDocId(candidate);
        const snap = await col.doc(docId).get();
        if (snap.exists) {
          return hydrateCatalogRef(snap.id, (snap.data() as Record<string, unknown>) ?? {});
        }
      }
      if (compactDescKey) {
        try {
          const byCompactSnap = await col
            .where('compact_description_key', '==', compactDescKey)
            .limit(1)
            .get();
          const first = byCompactSnap.docs[0];
          if (first) {
            return hydrateCatalogRef(first.id, (first.data() as Record<string, unknown>) ?? {});
          }
        } catch {
          // segue para próximo catálogo
        }
      }
    }

    return null;
  }

  async getNormalizedItem(id: string): Promise<NormalizedItemRecord | null> {
    const docId = sanitizeFirestoreDocId(id);
    const snap = await this.firestore.collection(this.normalizedItemsPath).doc(docId).get();

    return snap.exists ? (snap.data() as NormalizedItemRecord) : null;
  }

  async upsertNormalizedItem(
    record: NormalizedItemRecord,
  ): Promise<UpsertResult<NormalizedItemRecord>> {
    const docId = sanitizeFirestoreDocId(record.id);
    const docRef = this.firestore.collection(this.normalizedItemsPath).doc(docId);

    return this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const existing = snap.exists ? (snap.data() as NormalizedItemRecord) : null;
      const merged = mergeNormalizedItemPreservingOverride(existing, {
        ...record,
        id: docId,
      });
      tx.set(docRef, merged.record, { merge: true });
      return merged;
    });
  }

  async listRepurchasePreferences(): Promise<RepurchasePreferenceRecord[]> {
    const snapshot = await this.firestore.collection(this.repurchasePreferencesPath).get();
    return snapshot.docs.map((doc) => doc.data() as RepurchasePreferenceRecord);
  }

  async getRepurchasePreference(
    productTypeKey: string,
  ): Promise<RepurchasePreferenceRecord | null> {
    const docId = sanitizeFirestoreDocId(productTypeKey);
    const snap = await this.firestore.collection(this.repurchasePreferencesPath).doc(docId).get();

    return snap.exists ? (snap.data() as RepurchasePreferenceRecord) : null;
  }

  async upsertRepurchasePreference(
    record: RepurchasePreferenceRecord,
  ): Promise<UpsertResult<RepurchasePreferenceRecord>> {
    const docId = sanitizeFirestoreDocId(record.product_type_key);
    const docRef = this.firestore.collection(this.repurchasePreferencesPath).doc(docId);

    return this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const existing = snap.exists ? (snap.data() as RepurchasePreferenceRecord) : null;
      const merged = mergePreferencePreservingOverride(existing, {
        ...record,
        id: docId,
      });
      tx.set(docRef, merged.record, { merge: true });
      return merged;
    });
  }

  async getMarketCacheEntry(
    _cacheKey: string,
  ): Promise<MarketCacheEntry<MarketPriceRecord> | null> {
    // Coleção `market_price_cache` aposentada e removida no Firestore (Fase A)
    return null;
  }

  async setMarketCacheEntry(
    cacheKey: string,
    entry: MarketCacheEntry<MarketPriceRecord>,
  ): Promise<void> {
    // Coleção `market_price_cache` aposentada (Fase A): não gravar mais em market_price_cache;
    // mantém apenas incorporação opcional de `store_category_path` em `store_category_trees`.
    const storeCategoryPath =
      typeof entry.data?.store_category_path === 'string'
        ? entry.data.store_category_path.trim()
        : '';
    const marketName =
      typeof entry.data?.market === 'string' && entry.data.market.trim().length > 0
        ? entry.data.market.trim()
        : cacheKey.split('::')[0] ?? '';

    if (storeCategoryPath && marketName) {
      await incorporateStoreCategoryPathIntoTree(
        { redeOrMarket: marketName, storeCategoryPath },
        { store: new FirestoreStoreCategoryTreeStore(this.firestore) },
      ).catch(() => undefined);
    }
  }

  async getPipelineRunByIdempotencyKey<TSummary>(
    idempotencyKey: string,
  ): Promise<PipelineRunRecord<TSummary> | null> {
    const docId = sanitizeFirestoreDocId(idempotencyKey);
    const snap = await this.firestore
      .collection(RECOMPRA_COLLECTIONS.pipelineRuns)
      .doc(docId)
      .get();

    return snap.exists ? (snap.data() as PipelineRunRecord<TSummary>) : null;
  }

  async savePipelineRun<TSummary>(record: PipelineRunRecord<TSummary>): Promise<void> {
    const docId = sanitizeFirestoreDocId(record.idempotency_key);
    await this.firestore
      .collection(RECOMPRA_COLLECTIONS.pipelineRuns)
      .doc(docId)
      .set(record, { merge: true });
  }
}

export function createFirestoreRecompraRepository(
  firestoreInstance?: Firestore,
  options?: FirestoreRepositoryOptions,
): FirestoreRecompraRepository {
  return new FirestoreRecompraRepository(firestoreInstance, options);
}

/**
 * Repositório em memória com a mesma semântica transacional e proteção de
 * `manual_override === true`, ideal para testes unitários 100% offline.
 */
export class InMemoryRecompraRepository implements RecompraRepository {
  readonly purchases = new Map<string, PurchaseRecord>();
  readonly normalizedItems = new Map<string, NormalizedItemRecord>();
  readonly repurchasePreferences = new Map<string, RepurchasePreferenceRecord>();
  readonly catalogReferences = new Map<string, CatalogTaxonomyReference>();
  readonly marketCache = new Map<string, MarketCacheEntry<MarketPriceRecord>>();
  readonly pipelineRuns = new Map<string, PipelineRunRecord<unknown>>();

  constructor(seed?: {
    purchases?: PurchaseRecord[];
    normalizedItems?: NormalizedItemRecord[];
    repurchasePreferences?: RepurchasePreferenceRecord[];
    catalogReferences?: Record<string, CatalogTaxonomyReference>;
    marketCache?: Record<string, MarketCacheEntry<MarketPriceRecord>>;
  }) {
    for (const p of seed?.purchases ?? []) {
      this.purchases.set(sanitizeFirestoreDocId(p.id), p);
    }
    for (const item of seed?.normalizedItems ?? []) {
      this.normalizedItems.set(sanitizeFirestoreDocId(item.id), item);
    }
    for (const pref of seed?.repurchasePreferences ?? []) {
      const key = sanitizeFirestoreDocId(pref.id || pref.product_type_key);
      this.repurchasePreferences.set(key, pref);
    }
    for (const [key, ref] of Object.entries(seed?.catalogReferences ?? {})) {
      this.catalogReferences.set(sanitizeFirestoreDocId(key), ref);
    }
    for (const [key, entry] of Object.entries(seed?.marketCache ?? {})) {
      this.marketCache.set(sanitizeFirestoreDocId(key), entry);
    }
  }

  async listPurchases(filter?: ListPurchasesFilter): Promise<PurchaseRecord[]> {
    if (filter?.purchaseIds && filter.purchaseIds.length > 0) {
      const matched: PurchaseRecord[] = [];
      for (const rawId of filter.purchaseIds) {
        const found = this.purchases.get(sanitizeFirestoreDocId(rawId));
        if (found) {
          matched.push(found);
        }
      }
      return matched;
    }

    const limit = Math.min(Math.max(filter?.limit ?? 50, 1), 500);
    return Array.from(this.purchases.values()).slice(0, limit);
  }

  async getCatalogReference(lookupKeys: {
    gtin?: string;
    ean?: string;
    compactKey?: string;
  }): Promise<CatalogTaxonomyReference | null> {
    const candidates = [lookupKeys.gtin, lookupKeys.ean, lookupKeys.compactKey].filter(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    );

    for (const candidate of candidates) {
      const found = this.catalogReferences.get(sanitizeFirestoreDocId(candidate));
      if (found) {
        return found;
      }
    }

    const compactDescKey = toCompactDescriptionLookupKey(lookupKeys.compactKey);
    if (compactDescKey) {
      for (const ref of this.catalogReferences.values()) {
        const rec = ref as unknown as Record<string, unknown>;
        const storedKey =
          typeof rec.compact_description_key === 'string'
            ? toCompactDescriptionLookupKey(rec.compact_description_key)
            : '';
        if (storedKey && storedKey === compactDescKey) {
          return ref;
        }
      }
    }

    return null;
  }

  async getNormalizedItem(id: string): Promise<NormalizedItemRecord | null> {
    return this.normalizedItems.get(sanitizeFirestoreDocId(id)) ?? null;
  }

  async upsertNormalizedItem(
    record: NormalizedItemRecord,
  ): Promise<UpsertResult<NormalizedItemRecord>> {
    const docId = sanitizeFirestoreDocId(record.id);
    const existing = this.normalizedItems.get(docId) ?? null;
    const merged = mergeNormalizedItemPreservingOverride(existing, {
      ...record,
      id: docId,
    });
    this.normalizedItems.set(docId, merged.record);
    return merged;
  }

  async listRepurchasePreferences(): Promise<RepurchasePreferenceRecord[]> {
    return Array.from(this.repurchasePreferences.values());
  }

  async getRepurchasePreference(
    productTypeKey: string,
  ): Promise<RepurchasePreferenceRecord | null> {
    return this.repurchasePreferences.get(sanitizeFirestoreDocId(productTypeKey)) ?? null;
  }

  async upsertRepurchasePreference(
    record: RepurchasePreferenceRecord,
  ): Promise<UpsertResult<RepurchasePreferenceRecord>> {
    const docId = sanitizeFirestoreDocId(record.product_type_key);
    const existing = this.repurchasePreferences.get(docId) ?? null;
    const merged = mergePreferencePreservingOverride(existing, {
      ...record,
      id: docId,
    });
    this.repurchasePreferences.set(docId, merged.record);
    return merged;
  }

  async getMarketCacheEntry(
    cacheKey: string,
  ): Promise<MarketCacheEntry<MarketPriceRecord> | null> {
    return this.marketCache.get(sanitizeFirestoreDocId(cacheKey)) ?? null;
  }

  async setMarketCacheEntry(
    cacheKey: string,
    entry: MarketCacheEntry<MarketPriceRecord>,
  ): Promise<void> {
    this.marketCache.set(sanitizeFirestoreDocId(cacheKey), entry);
  }

  async getPipelineRunByIdempotencyKey<TSummary>(
    idempotencyKey: string,
  ): Promise<PipelineRunRecord<TSummary> | null> {
    const found = this.pipelineRuns.get(sanitizeFirestoreDocId(idempotencyKey));
    return (found as PipelineRunRecord<TSummary> | undefined) ?? null;
  }

  async savePipelineRun<TSummary>(record: PipelineRunRecord<TSummary>): Promise<void> {
    this.pipelineRuns.set(
      sanitizeFirestoreDocId(record.idempotency_key),
      record as PipelineRunRecord<unknown>,
    );
  }
}
