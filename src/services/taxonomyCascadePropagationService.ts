import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  extractDeterministicOriginCountry,
  readCanonicalGlobalCatalogDoc,
} from '../engines/globalCatalogSchema.ts';
import { stripDiacritics, validateGs1Gtin } from '../engines/ingestion.ts';
import {
  executeRecalculateUser,
  FirestoreRecalculateUserStore,
  type RecalculateUserSummary,
} from '../functions/recalculateUser.ts';
import { GLOBAL_PRODUCTS_CATALOG_COLLECTION } from './storeCategoryTreeService.ts';
import { FIRESTORE_WRITE_BATCH_CHUNK } from './storeEanIndexService.ts';
import {
  buildDeterministicTaxonomyClassifier,
  classifyStoreSkuDeterministicallyByTaxonomy,
  type BackfillTaxonomySeedDoc,
} from './storeSkuTaxonomyBackfillService.ts';
import {
  BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY,
  isDurableBazarItem,
  validateSkuTaxonomyCoherence,
} from '../engines/catalogQualityGates.ts';
import { PRODUCT_TAXONOMY_COLLECTION } from './taxonomyCommercialEnricher.ts';

export type UserSubcollectionName =
  | 'itens_expandidos'
  | 'preferencias_itens'
  | 'item_preferences'
  | 'shopping_lists'
  | 'listas_compras'
  | 'favoritos';

export interface TaxonomyCascadeTaxonomyDoc extends BackfillTaxonomySeedDoc {
  onde_guardamos_efetivo?: string;
  replaced_by_keys?: string[];
}

export interface TaxonomyCascadeWriteOp {
  collectionPath: string;
  docId: string;
  data: Record<string, unknown>;
  merge: boolean;
}

export interface TaxonomyCascadePropagationStore {
  listTaxonomyDocs(): Promise<TaxonomyCascadeTaxonomyDoc[]>;
  listGlobalCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>>;
  listTargetUserIds(targetUserId?: string | null): Promise<string[]>;
  listUserSubcollectionDocs(
    uid: string,
    subcollection: UserSubcollectionName,
  ): Promise<Array<Record<string, unknown> & { id: string }>>;
  commitWrites(
    ops: ReadonlyArray<TaxonomyCascadeWriteOp>,
    batchSize?: number,
  ): Promise<{ writtenDocs: number; writtenBatches: number }>;
}

export interface TaxonomyCascadePropagationOptions {
  dryRun?: boolean;
  targetUserId?: string | null;
  skipCatalogAudit?: boolean;
  batchSize?: number;
  nowIso?: string;
}

export interface CatalogManualOverrideAuditEntry {
  docId: string;
  title: string;
  from_key: string | null;
  to_key: string | null;
  action: 'reclassified' | 'cleared_to_null';
}

export interface CatalogReclassificationSample {
  docId: string;
  title: string;
  from_key: string | null;
  to_key: string | null;
  reason: 'reclassified' | 'deactivated_cleared' | 'contamination_cleared' | 'canonical_aligned';
}

export interface UserPropagationSummaryEntry {
  uid: string;
  itens_expandidos_scanned: number;
  itens_expandidos_updated: number;
  preferencias_scanned: number;
  preferencias_updated: number;
  lists_and_favorites_scanned: number;
  lists_and_favorites_updated: number;
  affected: boolean;
  would_trigger_recalculate: boolean;
  recalculate_triggered: boolean;
  recalculate_ok: boolean | null;
  recalculate_error: string | null;
  recalculate_summary?: {
    purchases_scanned: number;
    expanded_items_rebuilt: number;
    product_groups_recalculated: number;
  };
  sample_changes: Array<{
    subcollection: UserSubcollectionName;
    docId: string;
    from_key: string | null;
    to_key: string | null;
  }>;
}

export interface TaxonomyCascadePropagationResult {
  dry_run: boolean;
  target_user_id: string | null;
  skip_catalog_audit: boolean;
  active_taxonomy_nodes: number;
  deactivated_taxonomy_nodes: number;
  catalog: {
    scanned: number;
    skipped_manual_override: number;
    reclassified_count: number;
    unmapped_count: number;
    canonical_aligned_count: number;
    origin_enriched_count: number;
    reclassified_manual_overrides: CatalogManualOverrideAuditEntry[];
    samples: CatalogReclassificationSample[];
  };
  users: {
    targeted_count: number;
    affected_count: number;
    recalculated_count: number;
    recalculate_failed_count: number;
    total_itens_expandidos_updated: number;
    total_preferencias_updated: number;
    total_lists_and_favorites_updated: number;
    per_user: UserPropagationSummaryEntry[];
  };
  written_docs: number;
  written_batches: number;
}

interface CanonicalNodeInfo {
  product_type_key: string;
  product_type_label: string;
  produto_generico: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: string;
  quotable: boolean;
  negative_keywords: string[];
  allowed_measure_families: ReadonlyArray<'mass' | 'volume' | 'unit'> | null;
  culinary_form_class: string | null;
}

function readStr(doc: Record<string, unknown>, keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const val = doc[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry.length > 0);
}

function normalizeAsciiLower(value: string): string {
  return stripDiacritics(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function titleViolatesNegativeKeywords(
  title: string,
  negativeKeywords: ReadonlyArray<string>,
): boolean {
  if (!title || negativeKeywords.length === 0) return false;
  const normTitle = normalizeAsciiLower(title);
  if (!normTitle) return false;
  for (const rawNeg of negativeKeywords) {
    const negNorm = normalizeAsciiLower(rawNeg);
    if (!negNorm || negNorm.length < 3) continue;
    const regex = new RegExp(`(?:^|\\s)${escapeRegExp(negNorm)}(?:$|\\s)`);
    if (regex.test(normTitle)) return true;
  }
  return false;
}

function parseUnitMultiplierFromTitleOrDoc(doc: Record<string, unknown>, title: string): {
  measurementUnit: string | null;
  unitMultiplier: number | null;
} {
  const unitFromDoc = readStr(doc, ['measurement_unit', 'unidade_efetiva', 'unidade', 'unit']);
  const multFromDoc =
    typeof doc.unit_multiplier === 'number' && Number.isFinite(doc.unit_multiplier)
      ? doc.unit_multiplier
      : null;
  if (unitFromDoc || multFromDoc !== null) {
    return {
      measurementUnit: unitFromDoc || null,
      unitMultiplier: multFromDoc,
    };
  }
  const sizeStr = readStr(doc, ['tamanho', 'size', 'peso_embalagem']) || title;
  const match = sizeStr.match(/(\d+(?:[.,]\d+)?)\s*(kg|g|gr|ml|l|lt|un|und)\b/i);
  if (match) {
    const num = Number(match[1]!.replace(',', '.'));
    return {
      measurementUnit: match[2]!.toLowerCase(),
      unitMultiplier: Number.isFinite(num) ? num : null,
    };
  }
  return { measurementUnit: null, unitMultiplier: null };
}

function extractCanonicalGtin(doc: Record<string, unknown>, docId?: string): string | null {
  const candidates = [doc.gtin, doc.ean, doc.codigo_barras, docId];
  for (const cand of candidates) {
    if (typeof cand !== 'string' && typeof cand !== 'number') continue;
    const validated = validateGs1Gtin(cand).gtin_valido;
    if (validated) return validated;
  }
  return null;
}

function buildCanonicalLevelsPatch(node: CanonicalNodeInfo): Record<string, unknown> {
  return {
    product_type_key: node.product_type_key,
    product_type_label: node.product_type_label,
    produto_generico: node.produto_generico,
    categoria_macro: node.categoria_macro,
    subcategoria: node.subcategoria,
    onde_guardamos_efetivo: node.onde_guardamos_efetivo,
  };
}

function hasCanonicalLevelDrift(
  doc: Record<string, unknown>,
  node: CanonicalNodeInfo,
): boolean {
  const curLabel = readStr(doc, ['product_type_label']);
  const curProd = readStr(doc, ['produto_generico']);
  const curMacro = readStr(doc, ['categoria_macro']);
  const curSub = readStr(doc, ['subcategoria']);
  const curLocal = readStr(doc, ['onde_guardamos_efetivo']);
  return Boolean(
    (node.product_type_label && curLabel !== node.product_type_label) ||
      (node.produto_generico && curProd !== node.produto_generico) ||
      (node.categoria_macro && curMacro !== node.categoria_macro) ||
      (node.subcategoria && curSub !== node.subcategoria) ||
      (node.onde_guardamos_efetivo && curLocal !== node.onde_guardamos_efetivo),
  );
}

/**
 * Adapter Firestore nativo para propagação em cascata (Catálogo Global + Usuários Ativos).
 */
export class FirestoreTaxonomyCascadePropagationStore implements TaxonomyCascadePropagationStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listTaxonomyDocs(): Promise<TaxonomyCascadeTaxonomyDoc[]> {
    const snap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).get();
    return snap.docs.map((doc) => {
      const d = (doc.data() as Record<string, unknown>) ?? {};
      const key =
        typeof d.product_type_key === 'string' && d.product_type_key.trim()
          ? d.product_type_key.trim().toLowerCase()
          : doc.id.trim().toLowerCase();
      return {
        id: doc.id,
        product_type_key: key,
        active: d.active !== false,
        quotable: d.quotable !== false,
        produto_generico: readStr(d, ['produto_generico', 'product_type_label']) || undefined,
        product_type_label: readStr(d, ['product_type_label', 'produto_generico']) || undefined,
        categoria_macro: readStr(d, ['categoria_macro']) || undefined,
        subcategoria: readStr(d, ['subcategoria']) || undefined,
        onde_guardamos_efetivo:
          readStr(d, ['onde_guardamos_efetivo', 'comodo', 'local_padrao']) || undefined,
        culinary_form_class:
          typeof d.culinary_form_class === 'string' ? d.culinary_form_class.trim() : null,
        allowed_measure_families: Array.isArray(d.allowed_measure_families)
          ? (d.allowed_measure_families.filter(
              (f): f is 'mass' | 'volume' | 'unit' =>
                f === 'mass' || f === 'volume' || f === 'unit',
            ) as Array<'mass' | 'volume' | 'unit'>)
          : null,
        search_aliases: readStringArray(d.search_aliases),
        keywords: readStringArray(d.keywords),
        positive_keywords: readStringArray(d.positive_keywords),
        synonyms: readStringArray(d.synonyms),
        negative_keywords: readStringArray(d.negative_keywords),
        excluded_terms: readStringArray(d.excluded_terms),
        replaced_by_keys: readStringArray(d.replaced_by_keys),
      };
    });
  }

  async listGlobalCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db.collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION).get();
    return snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Record<string, unknown>) }));
  }

  async listTargetUserIds(targetUserId?: string | null): Promise<string[]> {
    const trimmed = typeof targetUserId === 'string' ? targetUserId.trim() : '';
    if (trimmed) {
      return [trimmed];
    }
    const refs = await this.db.collection('users').listDocuments();
    return refs.map((ref) => ref.id).filter((id) => id.trim().length > 0);
  }

  async listUserSubcollectionDocs(
    uid: string,
    subcollection: UserSubcollectionName,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    try {
      const snap = await this.db.collection(`users/${uid}/${subcollection}`).get();
      return snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Record<string, unknown>) }));
    } catch {
      return [];
    }
  }

  async commitWrites(
    ops: ReadonlyArray<TaxonomyCascadeWriteOp>,
    batchSize = FIRESTORE_WRITE_BATCH_CHUNK,
  ): Promise<{ writtenDocs: number; writtenBatches: number }> {
    if (ops.length === 0) return { writtenDocs: 0, writtenBatches: 0 };
    const chunkLimit = Math.min(Math.max(Math.trunc(batchSize), 1), FIRESTORE_WRITE_BATCH_CHUNK);
    let writtenDocs = 0;
    let writtenBatches = 0;

    for (let i = 0; i < ops.length; i += chunkLimit) {
      const slice = ops.slice(i, i + chunkLimit);
      const batch = this.db.batch();
      for (const op of slice) {
        const ref = this.db.collection(op.collectionPath).doc(op.docId);
        batch.set(ref, op.data, { merge: op.merge });
      }
      await batch.commit();
      writtenDocs += slice.length;
      writtenBatches += 1;
    }

    return { writtenDocs, writtenBatches };
  }
}

/**
 * Store em memória para testes unitários offline da Fase 2 (Bloco 5).
 */
export class InMemoryTaxonomyCascadePropagationStore implements TaxonomyCascadePropagationStore {
  readonly taxonomyDocs: TaxonomyCascadeTaxonomyDoc[];
  readonly catalogDocs = new Map<string, Record<string, unknown>>();
  readonly users = new Map<
    string,
    {
      profile?: Record<string, unknown>;
      compras?: Record<string, Record<string, unknown>>;
      subcollections: Partial<Record<UserSubcollectionName, Record<string, Record<string, unknown>>>>;
    }
  >();
  readonly committedOps: TaxonomyCascadeWriteOp[] = [];
  writtenBatches = 0;

  constructor(seed?: {
    taxonomyDocs?: TaxonomyCascadeTaxonomyDoc[];
    catalogDocs?: Record<string, Record<string, unknown>>;
    users?: Record<
      string,
      {
        profile?: Record<string, unknown>;
        compras?: Record<string, Record<string, unknown>>;
        subcollections?: Partial<
          Record<UserSubcollectionName, Record<string, Record<string, unknown>>>
        >;
      }
    >;
  }) {
    this.taxonomyDocs = structuredClone(seed?.taxonomyDocs ?? []);
    for (const [id, data] of Object.entries(seed?.catalogDocs ?? {})) {
      this.catalogDocs.set(id, structuredClone(data));
    }
    for (const [uid, userSeed] of Object.entries(seed?.users ?? {})) {
      this.users.set(uid, {
        profile: userSeed.profile ? structuredClone(userSeed.profile) : undefined,
        compras: userSeed.compras ? structuredClone(userSeed.compras) : undefined,
        subcollections: structuredClone(userSeed.subcollections ?? {}),
      });
    }
  }

  async listTaxonomyDocs(): Promise<TaxonomyCascadeTaxonomyDoc[]> {
    return structuredClone(this.taxonomyDocs);
  }

  async listGlobalCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return Array.from(this.catalogDocs.entries()).map(([id, data]) => ({
      id,
      ...structuredClone(data),
    }));
  }

  async listTargetUserIds(targetUserId?: string | null): Promise<string[]> {
    const trimmed = typeof targetUserId === 'string' ? targetUserId.trim() : '';
    if (trimmed) return this.users.has(trimmed) ? [trimmed] : [];
    return Array.from(this.users.keys());
  }

  async listUserSubcollectionDocs(
    uid: string,
    subcollection: UserSubcollectionName,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    const user = this.users.get(uid);
    const sub = user?.subcollections[subcollection];
    if (!sub) return [];
    return Object.entries(sub).map(([id, data]) => ({
      id,
      ...structuredClone(data),
    }));
  }

  async commitWrites(
    ops: ReadonlyArray<TaxonomyCascadeWriteOp>,
    batchSize = FIRESTORE_WRITE_BATCH_CHUNK,
  ): Promise<{ writtenDocs: number; writtenBatches: number }> {
    if (ops.length === 0) return { writtenDocs: 0, writtenBatches: 0 };
    const chunkLimit = Math.min(Math.max(Math.trunc(batchSize), 1), FIRESTORE_WRITE_BATCH_CHUNK);
    let writtenDocs = 0;
    let writtenBatches = 0;

    for (let i = 0; i < ops.length; i += chunkLimit) {
      const slice = ops.slice(i, i + chunkLimit);
      for (const op of slice) {
        this.committedOps.push(structuredClone(op));
        if (op.collectionPath === GLOBAL_PRODUCTS_CATALOG_COLLECTION) {
          const prev = this.catalogDocs.get(op.docId) ?? {};
          this.catalogDocs.set(
            op.docId,
            op.merge ? { ...prev, ...structuredClone(op.data) } : structuredClone(op.data),
          );
        } else if (op.collectionPath.startsWith('users/')) {
          const parts = op.collectionPath.split('/');
          const uid = parts[1];
          const sub = parts[2] as UserSubcollectionName | undefined;
          if (uid && sub) {
            let user = this.users.get(uid);
            if (!user) {
              user = { subcollections: {} };
              this.users.set(uid, user);
            }
            if (!user.subcollections[sub]) {
              user.subcollections[sub] = {};
            }
            const prev = user.subcollections[sub]![op.docId] ?? {};
            user.subcollections[sub]![op.docId] = op.merge
              ? { ...prev, ...structuredClone(op.data) }
              : structuredClone(op.data);
          }
        }
        writtenDocs += 1;
      }
      writtenBatches += 1;
      this.writtenBatches += 1;
    }

    return { writtenDocs, writtenBatches };
  }
}

/**
 * Executa a propagação segura em cascata da Taxonomia Canônica Fechada (~285 Nós):
 * 1) Reauditoria de `global_products_catalog` (preservando `manual_override` ativo,
 *    reclassificando `manual_override` em nó desativado via Camada 3 ou limpando para `null`,
 *    alinhando os 5 níveis canônicos e preenchendo `origin_country` determinístico).
 * 2) Propagação para usuários ativos (`users/{uid}`, com filtro opcional `targetUserId`),
 *    reclassificando `itens_expandidos`, remapeando chaves desativadas em `preferencias_itens`,
 *    `item_preferences` e listas/favoritos ativos — preservando estritamente `household_profile`,
 *    restrições médicas/dietéticas, notas fiscais (`compras`) e marcas favoritas.
 * 3) Quando `dryRun === false`, dispara automaticamente `executeRecalculateUser` para cada
 *    usuário afetado.
 */
export async function runTaxonomyCascadePropagation(
  options?: TaxonomyCascadePropagationOptions,
  deps?: {
    store?: TaxonomyCascadePropagationStore;
    recalculateUser?: (uid: string, referenceDateIso: string) => Promise<RecalculateUserSummary>;
  },
): Promise<TaxonomyCascadePropagationResult> {
  const dryRun = options?.dryRun !== false;
  const targetUserId =
    typeof options?.targetUserId === 'string' && options.targetUserId.trim().length > 0
      ? options.targetUserId.trim()
      : null;
  const skipCatalogAudit = options?.skipCatalogAudit === true;
  const batchSize =
    typeof options?.batchSize === 'number' && Number.isFinite(options.batchSize)
      ? Math.min(Math.max(Math.trunc(options.batchSize), 1), FIRESTORE_WRITE_BATCH_CHUNK)
      : FIRESTORE_WRITE_BATCH_CHUNK;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const store = deps?.store ?? new FirestoreTaxonomyCascadePropagationStore();
  const recalculateUserFn =
    deps?.recalculateUser ??
    (async (uid: string, referenceDateIso: string) => {
      const recalcStore = new FirestoreRecalculateUserStore();
      return executeRecalculateUser({ uid, reference_date: referenceDateIso }, recalcStore);
    });

  const taxonomyDocs = await store.listTaxonomyDocs();
  const activeNodesByKey = new Map<string, CanonicalNodeInfo>();
  const deactivatedReplacedBy = new Map<string, string[]>();

  for (const doc of taxonomyDocs) {
    const key = (doc.product_type_key || doc.id).trim().toLowerCase();
    if (!key) continue;
    if (doc.active === false) {
      deactivatedReplacedBy.set(key, Array.isArray(doc.replaced_by_keys) ? doc.replaced_by_keys : []);
      continue;
    }
    const isQuotableNode =
      doc.quotable !== false && key !== BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY;
    activeNodesByKey.set(key, {
      product_type_key: key,
      product_type_label: doc.product_type_label || doc.produto_generico || key,
      produto_generico: doc.produto_generico || doc.product_type_label || key,
      categoria_macro: doc.categoria_macro || '',
      subcategoria: doc.subcategoria || '',
      onde_guardamos_efetivo: doc.onde_guardamos_efetivo || 'Despensa/Armário',
      quotable: isQuotableNode,
      negative_keywords: [...(doc.negative_keywords ?? []), ...(doc.excluded_terms ?? [])],
      allowed_measure_families: doc.allowed_measure_families ?? null,
      culinary_form_class: doc.culinary_form_class ?? null,
    });
  }

  const activeTaxonomyKeys = new Set(activeNodesByKey.keys());
  const activeQuotableTaxonomyKeys = new Set(
    Array.from(activeNodesByKey.values())
      .filter((node) => node.quotable)
      .map((node) => node.product_type_key),
  );
  // Isolamento estrito de `quotable: false` (Ajuste #2): bazar nunca concorre na Camada 3 com os nós cotáveis
  const quotableTaxonomyDocs = taxonomyDocs.filter((doc) => {
    const key = (doc.product_type_key || doc.id).trim().toLowerCase();
    return (
      doc.active !== false &&
      doc.quotable !== false &&
      key !== BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY
    );
  });
  const layer3Classifier = buildDeterministicTaxonomyClassifier(
    quotableTaxonomyDocs,
    activeQuotableTaxonomyKeys,
  );
  const bazarFallbackNode: CanonicalNodeInfo = activeNodesByKey.get(
    BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY,
  ) ?? {
    product_type_key: BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY,
    product_type_label: 'Bazar / Utilidades Duráveis',
    produto_generico: 'Bazar / Utilidades Duráveis',
    categoria_macro: 'Casa e utilidades',
    subcategoria: 'Utilidades Domésticas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    quotable: false,
    negative_keywords: [],
    allowed_measure_families: ['unit'],
    culinary_form_class: 'non_food',
  };

  const catalogDocs = await store.listGlobalCatalogDocs();
  const writeOps: TaxonomyCascadeWriteOp[] = [];

  // Mapa pós-auditoria do catálogo global (reflete o estado alvo mesmo em dryRun: true)
  const effectiveCatalogKeyByGtin = new Map<string, string | null>();
  const effectiveCatalogKeyByDocId = new Map<string, string | null>();
  const changedCatalogGtins = new Set<string>();
  const changedCatalogDocIds = new Set<string>();

  let catalogSkippedManualOverride = 0;
  let catalogReclassifiedCount = 0;
  let catalogUnmappedCount = 0;
  let catalogCanonicalAlignedCount = 0;
  let catalogOriginEnrichedCount = 0;
  const catalogReclassifiedManualOverrides: CatalogManualOverrideAuditEntry[] = [];
  const catalogSamples: CatalogReclassificationSample[] = [];

  for (const rawDoc of catalogDocs) {
    const canonical = readCanonicalGlobalCatalogDoc(rawDoc, rawDoc.id);
    const rawKey = readStr(rawDoc, ['product_type_key', 'productTypeKey']).toLowerCase();
    const currentKey =
      rawKey || (canonical.product_type_key ? canonical.product_type_key.trim().toLowerCase() : null);
    const isCurrentActive = Boolean(currentKey && activeNodesByKey.has(currentKey));
    const gtin = extractCanonicalGtin(rawDoc, rawDoc.id);
    const title =
      canonical.clean_display_name ||
      readStr(rawDoc, [
        'clean_display_name',
        'commercial_name',
        'descricao',
        'descricao_original',
        'store_product_name',
        'nome',
      ]) ||
      '';
    const brand = canonical.brand || readStr(rawDoc, ['marca']) || null;
    const categoryPaths = [
      readStr(rawDoc, ['gpc', 'store_category_path', 'category_path']),
      canonical.category_macro && canonical.subcategory
        ? `${canonical.category_macro} / ${canonical.subcategory}`
        : '',
    ].filter((p) => p.length > 0);
    const { measurementUnit, unitMultiplier } = parseUnitMultiplierFromTitleOrDoc(rawDoc, title);

    const recordEffectiveCatalog = (key: string | null, changed: boolean) => {
      effectiveCatalogKeyByDocId.set(rawDoc.id, key);
      if (gtin) effectiveCatalogKeyByGtin.set(gtin, key);
      if (changed) {
        changedCatalogDocIds.add(rawDoc.id);
        if (gtin) changedCatalogGtins.add(gtin);
      }
    };

    if (skipCatalogAudit) {
      recordEffectiveCatalog(isCurrentActive ? currentKey : null, false);
      continue;
    }

    const isManualOverride = rawDoc.manual_override === true;

    // 1) manual_override === true:
    // - Se o nó atual continua ativo -> preserva intocado.
    // - Se o nó atual foi desativado -> reclassifica via Camada 3 ou limpa para null.
    if (isManualOverride) {
      if (isCurrentActive || !currentKey) {
        catalogSkippedManualOverride += 1;
        recordEffectiveCatalog(isCurrentActive ? currentKey : null, false);
        continue;
      }

      const l3 = title
        ? classifyStoreSkuDeterministicallyByTaxonomy({
            network: 'mambo',
            storeProductName: title,
            brand,
            measurementUnit,
            unitMultiplier,
            storeCategoryPaths: categoryPaths,
            classifier: layer3Classifier,
          })
        : null;
      const nextKey = l3 && activeTaxonomyKeys.has(l3.mapped_product_type_key)
        ? l3.mapped_product_type_key
        : null;
      const targetNode = nextKey ? activeNodesByKey.get(nextKey)! : null;
      const nextOrigin =
        canonical.origin_country ?? extractDeterministicOriginCountry(title, nextKey);

      const patch: Record<string, unknown> = targetNode
        ? {
            ...buildCanonicalLevelsPatch(targetNode),
            needs_review: false,
            updated_at: nowIso,
            ...(nextOrigin && !canonical.origin_country ? { origin_country: nextOrigin } : {}),
          }
        : {
            product_type_key: null,
            product_type_label: null,
            needs_review: true,
            updated_at: nowIso,
          };

      writeOps.push({
        collectionPath: GLOBAL_PRODUCTS_CATALOG_COLLECTION,
        docId: rawDoc.id,
        data: patch,
        merge: true,
      });

      catalogReclassifiedManualOverrides.push({
        docId: rawDoc.id,
        title,
        from_key: currentKey,
        to_key: nextKey,
        action: nextKey ? 'reclassified' : 'cleared_to_null',
      });
      if (nextKey) {
        catalogReclassifiedCount += 1;
        if (nextOrigin && !canonical.origin_country) catalogOriginEnrichedCount += 1;
      } else {
        catalogUnmappedCount += 1;
      }
      recordEffectiveCatalog(nextKey, true);
      continue;
    }

    // 2) Documento regular do catálogo global
    const catalogBazarCheck = isDurableBazarItem({
      ncm: readStr(rawDoc, ['ncm', 'NCM', 'codigo_ncm']) || null,
      description: title,
      productTypeKey: currentKey,
    });
    if (catalogBazarCheck.is_bazar) {
      if (currentKey !== BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY || rawDoc.quotable !== false) {
        writeOps.push({
          collectionPath: GLOBAL_PRODUCTS_CATALOG_COLLECTION,
          docId: rawDoc.id,
          data: {
            ...buildCanonicalLevelsPatch(bazarFallbackNode),
            quotable: false,
            non_recurring: true,
            needs_review: false,
            needs_curation: false,
            updated_at: nowIso,
          },
          merge: true,
        });
        catalogReclassifiedCount += 1;
        if (catalogSamples.length < 30) {
          catalogSamples.push({
            docId: rawDoc.id,
            title,
            from_key: currentKey,
            to_key: BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY,
            reason: 'reclassified',
          });
        }
        recordEffectiveCatalog(BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY, true);
      } else {
        recordEffectiveCatalog(BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY, false);
      }
      continue;
    }

    const l3 = title
      ? classifyStoreSkuDeterministicallyByTaxonomy({
          network: 'mambo',
          storeProductName: title,
          brand,
          measurementUnit,
          unitMultiplier,
          storeCategoryPaths: categoryPaths,
          classifier: layer3Classifier,
        })
      : null;
    const l3Key =
      l3 && activeQuotableTaxonomyKeys.has(l3.mapped_product_type_key)
        ? l3.mapped_product_type_key
        : null;

    // Caso 2a: Camada 3 aponta para um nó ativo diferente -> realoca e alinha 5 níveis
    if (l3Key && l3Key !== currentKey) {
      const targetNode = activeNodesByKey.get(l3Key)!;
      const nextOrigin =
        canonical.origin_country ?? extractDeterministicOriginCountry(title, l3Key);
      const patch: Record<string, unknown> = {
        ...buildCanonicalLevelsPatch(targetNode),
        needs_review: false,
        updated_at: nowIso,
        ...(nextOrigin && !canonical.origin_country ? { origin_country: nextOrigin } : {}),
      };
      writeOps.push({
        collectionPath: GLOBAL_PRODUCTS_CATALOG_COLLECTION,
        docId: rawDoc.id,
        data: patch,
        merge: true,
      });
      catalogReclassifiedCount += 1;
      if (nextOrigin && !canonical.origin_country) catalogOriginEnrichedCount += 1;
      if (catalogSamples.length < 30) {
        catalogSamples.push({
          docId: rawDoc.id,
          title,
          from_key: currentKey,
          to_key: l3Key,
          reason: 'reclassified',
        });
      }
      recordEffectiveCatalog(l3Key, true);
      continue;
    }

    // Caso 2b: Chave atual está desativada/inexistente e Camada 3 não encontrou substituto -> limpa para null
    if (!isCurrentActive && currentKey) {
      writeOps.push({
        collectionPath: GLOBAL_PRODUCTS_CATALOG_COLLECTION,
        docId: rawDoc.id,
        data: {
          product_type_key: null,
          product_type_label: null,
          needs_review: true,
          updated_at: nowIso,
        },
        merge: true,
      });
      catalogUnmappedCount += 1;
      if (catalogSamples.length < 30) {
        catalogSamples.push({
          docId: rawDoc.id,
          title,
          from_key: currentKey,
          to_key: null,
          reason: 'deactivated_cleared',
        });
      }
      recordEffectiveCatalog(null, true);
      continue;
    }

    // Caso 2c: Chave atual é ativa
    if (isCurrentActive && currentKey) {
      const activeNode = activeNodesByKey.get(currentKey)!;
      // Verifica se o título viola explicitamente negative_keywords ou coerência semântica do nó atual
      const coherenceViolation =
        !l3Key &&
        title.length > 0 &&
        !validateSkuTaxonomyCoherence({
          description: title,
          ncm: readStr(rawDoc, ['ncm', 'NCM', 'codigo_ncm']) || null,
          productTypeKey: currentKey,
          categoriaMacro: activeNode.categoria_macro ?? null,
          subcategoria: activeNode.subcategoria ?? null,
        }).coherent;
      if (!l3Key && (titleViolatesNegativeKeywords(title, activeNode.negative_keywords) || coherenceViolation)) {
        writeOps.push({
          collectionPath: GLOBAL_PRODUCTS_CATALOG_COLLECTION,
          docId: rawDoc.id,
          data: {
            product_type_key: null,
            product_type_label: null,
            needs_review: true,
            updated_at: nowIso,
          },
          merge: true,
        });
        catalogUnmappedCount += 1;
        if (catalogSamples.length < 30) {
          catalogSamples.push({
            docId: rawDoc.id,
            title,
            from_key: currentKey,
            to_key: null,
            reason: 'contamination_cleared',
          });
        }
        recordEffectiveCatalog(null, true);
        continue;
      }

      const drift = hasCanonicalLevelDrift(rawDoc, activeNode);
      const extractedOrigin = !canonical.origin_country
        ? extractDeterministicOriginCountry(title, currentKey)
        : null;

      if (drift || extractedOrigin) {
        const patch: Record<string, unknown> = {
          ...(drift ? buildCanonicalLevelsPatch(activeNode) : {}),
          ...(extractedOrigin ? { origin_country: extractedOrigin } : {}),
          updated_at: nowIso,
        };
        writeOps.push({
          collectionPath: GLOBAL_PRODUCTS_CATALOG_COLLECTION,
          docId: rawDoc.id,
          data: patch,
          merge: true,
        });
        if (drift) catalogCanonicalAlignedCount += 1;
        if (extractedOrigin) catalogOriginEnrichedCount += 1;
        if (drift && catalogSamples.length < 30) {
          catalogSamples.push({
            docId: rawDoc.id,
            title,
            from_key: currentKey,
            to_key: currentKey,
            reason: 'canonical_aligned',
          });
        }
      }
      recordEffectiveCatalog(currentKey, drift);
      continue;
    }

    recordEffectiveCatalog(null, false);
  }

  // ---------------------------------------------------------------------------
  // PARTE 2 — Propagação segura para usuários ativos (`users/{uid}`)
  // Intocáveis: `household_profile`, restrições médicas/dietéticas, `compras`
  // (valores/datas/lojas) e marcas favoritas (`favorite_brands` / `marcas_favoritas`).
  // ---------------------------------------------------------------------------
  const targetUserIds = await store.listTargetUserIds(targetUserId);
  const perUserSummaries: UserPropagationSummaryEntry[] = [];
  let totalUsersAffected = 0;
  let totalItensExpandidosUpdated = 0;
  let totalPreferenciasUpdated = 0;
  let totalListsAndFavoritesUpdated = 0;

  for (const uid of targetUserIds) {
    const [
      expandedDocs,
      prefItensDocs,
      itemPrefDocs,
      shoppingListsDocs,
      listasComprasDocs,
      favoritosDocs,
    ] = await Promise.all([
      store.listUserSubcollectionDocs(uid, 'itens_expandidos'),
      store.listUserSubcollectionDocs(uid, 'preferencias_itens'),
      store.listUserSubcollectionDocs(uid, 'item_preferences'),
      store.listUserSubcollectionDocs(uid, 'shopping_lists'),
      store.listUserSubcollectionDocs(uid, 'listas_compras'),
      store.listUserSubcollectionDocs(uid, 'favoritos'),
    ]);

    const userRemapVotes = new Map<string, Map<string, number>>();
    const registerRemapVote = (fromKey: string | null, toKey: string | null) => {
      if (!fromKey || !toKey || fromKey === toKey) return;
      let votes = userRemapVotes.get(fromKey);
      if (!votes) {
        votes = new Map();
        userRemapVotes.set(fromKey, votes);
      }
      votes.set(toKey, (votes.get(toKey) ?? 0) + 1);
    };

    const pickDominantUserRemap = (oldKey: string): string | null => {
      const votes = userRemapVotes.get(oldKey);
      if (votes && votes.size > 0) {
        let bestKey: string | null = null;
        let bestVotes = -1;
        for (const [cand, count] of votes.entries()) {
          if (activeTaxonomyKeys.has(cand) && count > bestVotes) {
            bestVotes = count;
            bestKey = cand;
          }
        }
        if (bestKey) return bestKey;
      }
      const replacedList = deactivatedReplacedBy.get(oldKey) ?? [];
      if (replacedList.length === 1 && activeTaxonomyKeys.has(replacedList[0]!)) {
        return replacedList[0]!;
      }
      return null;
    };

    const sampleChanges: UserPropagationSummaryEntry['sample_changes'] = [];
    let itensUpdated = 0;
    let prefsUpdated = 0;
    let listsUpdated = 0;
    let touchedChangedCatalogGtin = false;

    // 2A) `users/{uid}/itens_expandidos`
    for (const itemDoc of expandedDocs) {
      const curKey = readStr(itemDoc, ['product_type_key']).toLowerCase() || null;
      const isCurActive = Boolean(curKey && activeNodesByKey.has(curKey));
      const gtin = extractCanonicalGtin(itemDoc);
      const catalogRefId = readStr(itemDoc, ['catalog_id', 'global_catalog_id']);
      const title = readStr(itemDoc, [
        'clean_display_name',
        'commercial_name',
        'descricao',
        'descricao_original',
        'nome',
        'produto_generico',
      ]);
      const brand = readStr(itemDoc, ['brand', 'marca']) || null;
      const { measurementUnit, unitMultiplier } = parseUnitMultiplierFromTitleOrDoc(itemDoc, title);

      if (
        (gtin && changedCatalogGtins.has(gtin)) ||
        (catalogRefId && changedCatalogDocIds.has(catalogRefId))
      ) {
        touchedChangedCatalogGtin = true;
      }

      // 0º: Itens duráveis de bazar convergem para `utilidades_domesticas__bazar_nao_recorrente` (quotable: false)
      const expandedBazarCheck = isDurableBazarItem({
        ncm: readStr(itemDoc, ['ncm', 'NCM', 'codigo_ncm']) || null,
        description: title,
        productTypeKey: curKey,
      });
      if (expandedBazarCheck.is_bazar) {
        if (curKey !== BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY || itemDoc.quotable !== false) {
          writeOps.push({
            collectionPath: `users/${uid}/itens_expandidos`,
            docId: itemDoc.id,
            data: {
              ...buildCanonicalLevelsPatch(bazarFallbackNode),
              quotable: false,
              non_recurring: true,
              needs_curation: false,
              updated_at: nowIso,
            },
            merge: true,
          });
          registerRemapVote(curKey, BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY);
          itensUpdated += 1;
          if (sampleChanges.length < 20) {
            sampleChanges.push({
              subcollection: 'itens_expandidos',
              docId: itemDoc.id,
              from_key: curKey,
              to_key: BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY,
            });
          }
        }
        continue;
      }

      // 1º: tenta catálogo global atualizado (GTIN ou catalog_id); 2º: Camada 3 blindada (apenas nós cotáveis)
      let resolvedKey: string | null = null;
      if (gtin && effectiveCatalogKeyByGtin.has(gtin)) {
        resolvedKey = effectiveCatalogKeyByGtin.get(gtin) ?? null;
      } else if (catalogRefId && effectiveCatalogKeyByDocId.has(catalogRefId)) {
        resolvedKey = effectiveCatalogKeyByDocId.get(catalogRefId) ?? null;
      } else if (title) {
        const l3 = classifyStoreSkuDeterministicallyByTaxonomy({
          network: 'mambo',
          storeProductName: title,
          brand,
          measurementUnit,
          unitMultiplier,
          storeCategoryPaths: [],
          classifier: layer3Classifier,
        });
        if (l3 && activeQuotableTaxonomyKeys.has(l3.mapped_product_type_key)) {
          resolvedKey = l3.mapped_product_type_key;
        }
      }

      // Caso 1: Encontrou chave ativa diferente da atual -> atualiza somente os 5 níveis canônicos
      if (resolvedKey && resolvedKey !== curKey) {
        const targetNode =
          activeNodesByKey.get(resolvedKey) ??
          (resolvedKey === BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY ? bazarFallbackNode : null);
        if (targetNode) {
          writeOps.push({
            collectionPath: `users/${uid}/itens_expandidos`,
            docId: itemDoc.id,
            data: {
              ...buildCanonicalLevelsPatch(targetNode),
              ...(targetNode.quotable === false ? { quotable: false, non_recurring: true } : {}),
              updated_at: nowIso,
            },
            merge: true,
          });
          registerRemapVote(curKey, resolvedKey);
          itensUpdated += 1;
          if (sampleChanges.length < 20) {
            sampleChanges.push({
              subcollection: 'itens_expandidos',
              docId: itemDoc.id,
              from_key: curKey,
              to_key: resolvedKey,
            });
          }
          continue;
        }
      }

      // Caso 2: Chave atual está desativada e não houve novo destino -> limpa product_type_key para null
      if (!isCurActive && curKey && !resolvedKey) {
        writeOps.push({
          collectionPath: `users/${uid}/itens_expandidos`,
          docId: itemDoc.id,
          data: {
            product_type_key: null,
            product_type_label: null,
            updated_at: nowIso,
          },
          merge: true,
        });
        itensUpdated += 1;
        if (sampleChanges.length < 20) {
          sampleChanges.push({
            subcollection: 'itens_expandidos',
            docId: itemDoc.id,
            from_key: curKey,
            to_key: null,
          });
        }
        continue;
      }

      // Caso 3: Chave atual é ativa -> alinha apenas se houve drift de rótulo/nível canônico
      if (isCurActive && curKey) {
        const activeNode = activeNodesByKey.get(curKey)!;
        if (hasCanonicalLevelDrift(itemDoc, activeNode)) {
          writeOps.push({
            collectionPath: `users/${uid}/itens_expandidos`,
            docId: itemDoc.id,
            data: {
              ...buildCanonicalLevelsPatch(activeNode),
              updated_at: nowIso,
            },
            merge: true,
          });
          itensUpdated += 1;
        }
      }
    }

    // 2B) `users/{uid}/preferencias_itens` e `users/{uid}/item_preferences`
    // Preserva 100% de overrides de recorrência, ciclos customizados e marcas favoritas (merge: true)
    const prefCollections: Array<{
      name: 'preferencias_itens' | 'item_preferences';
      docs: Array<Record<string, unknown> & { id: string }>;
    }> = [
      { name: 'preferencias_itens', docs: prefItensDocs },
      { name: 'item_preferences', docs: itemPrefDocs },
    ];

    for (const prefCol of prefCollections) {
      for (const prefDoc of prefCol.docs) {
        const curKey =
          readStr(prefDoc, ['product_type_key', 'productTypeKey']).toLowerCase() ||
          (prefDoc.id.includes('__') ? prefDoc.id.trim().toLowerCase() : '');
        if (!curKey) continue;

        if (activeNodesByKey.has(curKey)) {
          const activeNode = activeNodesByKey.get(curKey)!;
          if (hasCanonicalLevelDrift(prefDoc, activeNode)) {
            writeOps.push({
              collectionPath: `users/${uid}/${prefCol.name}`,
              docId: prefDoc.id,
              data: {
                ...buildCanonicalLevelsPatch(activeNode),
                updated_at: nowIso,
              },
              merge: true,
            });
            prefsUpdated += 1;
          }
          continue;
        }

        // Chave desativada/obsoleta -> tenta resolver pelo título/nome do item, depois votos do usuário
        const prefTitle = readStr(prefDoc, [
          'clean_display_name',
          'descricao',
          'nome',
          'product_type_label',
          'produto_generico',
        ]);
        let nextKey: string | null = null;
        if (prefTitle) {
          const l3 = classifyStoreSkuDeterministicallyByTaxonomy({
            network: 'mambo',
            storeProductName: prefTitle,
            brand: readStr(prefDoc, ['brand', 'marca']) || null,
            storeCategoryPaths: [],
            classifier: layer3Classifier,
          });
          if (l3 && activeTaxonomyKeys.has(l3.mapped_product_type_key)) {
            nextKey = l3.mapped_product_type_key;
          }
        }
        if (!nextKey) {
          nextKey = pickDominantUserRemap(curKey);
        }

        if (nextKey) {
          const targetNode = activeNodesByKey.get(nextKey)!;
          writeOps.push({
            collectionPath: `users/${uid}/${prefCol.name}`,
            docId: prefDoc.id,
            data: {
              ...buildCanonicalLevelsPatch(targetNode),
              migrated_from_product_type_key: curKey,
              updated_at: nowIso,
            },
            merge: true,
          });
          prefsUpdated += 1;
          if (sampleChanges.length < 20) {
            sampleChanges.push({
              subcollection: prefCol.name,
              docId: prefDoc.id,
              from_key: curKey,
              to_key: nextKey,
            });
          }
        } else if (deactivatedReplacedBy.has(curKey) && prefDoc.taxonomy_deactivated !== true) {
          writeOps.push({
            collectionPath: `users/${uid}/${prefCol.name}`,
            docId: prefDoc.id,
            data: {
              taxonomy_deactivated: true,
              updated_at: nowIso,
            },
            merge: true,
          });
          prefsUpdated += 1;
          if (sampleChanges.length < 20) {
            sampleChanges.push({
              subcollection: prefCol.name,
              docId: prefDoc.id,
              from_key: curKey,
              to_key: null,
            });
          }
        }
      }
    }

    // 2C) Listas e favoritos ativos do usuário (`shopping_lists`, `listas_compras`, `favoritos`)
    const listCollections: Array<{
      name: 'shopping_lists' | 'listas_compras' | 'favoritos';
      docs: Array<Record<string, unknown> & { id: string }>;
    }> = [
      { name: 'shopping_lists', docs: shoppingListsDocs },
      { name: 'listas_compras', docs: listasComprasDocs },
      { name: 'favoritos', docs: favoritosDocs },
    ];

    const resolveKeyForListItem = (entry: Record<string, unknown>, oldKey: string): string | null => {
      const gtin = extractCanonicalGtin(entry);
      if (gtin && effectiveCatalogKeyByGtin.has(gtin)) {
        const catKey = effectiveCatalogKeyByGtin.get(gtin) ?? null;
        if (catKey && activeTaxonomyKeys.has(catKey)) return catKey;
      }
      const entryTitle = readStr(entry, [
        'clean_display_name',
        'store_product_name',
        'descricao',
        'nome',
        'title',
        'label',
        'product_type_label',
        'produto_generico',
      ]);
      if (entryTitle) {
        const l3 = classifyStoreSkuDeterministicallyByTaxonomy({
          network: 'mambo',
          storeProductName: entryTitle,
          brand: readStr(entry, ['brand', 'marca']) || null,
          storeCategoryPaths: [],
          classifier: layer3Classifier,
        });
        if (l3 && activeTaxonomyKeys.has(l3.mapped_product_type_key)) {
          return l3.mapped_product_type_key;
        }
      }
      return pickDominantUserRemap(oldKey);
    };

    for (const listCol of listCollections) {
      for (const listDoc of listCol.docs) {
        let docChanged = false;
        const patch: Record<string, unknown> = {};

        // Documento de favorito / item único com product_type_key no topo
        const topKey = readStr(listDoc, ['product_type_key', 'productTypeKey']).toLowerCase();
        if (topKey && !activeNodesByKey.has(topKey)) {
          const nextKey = resolveKeyForListItem(listDoc, topKey);
          if (nextKey) {
            const targetNode = activeNodesByKey.get(nextKey)!;
            patch.product_type_key = targetNode.product_type_key;
            patch.product_type_label = targetNode.product_type_label;
            patch.produto_generico = targetNode.produto_generico;
            patch.migrated_from_product_type_key = topKey;
            docChanged = true;
            if (sampleChanges.length < 20) {
              sampleChanges.push({
                subcollection: listCol.name,
                docId: listDoc.id,
                from_key: topKey,
                to_key: nextKey,
              });
            }
          }
        }

        // Lista com array `items` ou `itens` embutido
        for (const arrayField of ['items', 'itens'] as const) {
          const rawArr = listDoc[arrayField];
          if (!Array.isArray(rawArr)) continue;
          let arrMutated = false;
          const nextArr = rawArr.map((rawEntry) => {
            if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
              return rawEntry;
            }
            const entry = rawEntry as Record<string, unknown>;
            const entryKey = readStr(entry, ['product_type_key', 'productTypeKey']).toLowerCase();
            if (!entryKey || activeNodesByKey.has(entryKey)) return rawEntry;

            const nextKey = resolveKeyForListItem(entry, entryKey);
            if (!nextKey) return rawEntry;
            const targetNode = activeNodesByKey.get(nextKey)!;
            arrMutated = true;
            if (sampleChanges.length < 20) {
              sampleChanges.push({
                subcollection: listCol.name,
                docId: listDoc.id,
                from_key: entryKey,
                to_key: nextKey,
              });
            }
            return {
              ...entry,
              product_type_key: targetNode.product_type_key,
              ...(typeof entry.product_type_label === 'string'
                ? { product_type_label: targetNode.product_type_label }
                : {}),
              ...(typeof entry.produto_generico === 'string'
                ? { produto_generico: targetNode.produto_generico }
                : {}),
            };
          });

          if (arrMutated) {
            patch[arrayField] = nextArr;
            docChanged = true;
          }
        }

        if (docChanged) {
          patch.updated_at = nowIso;
          writeOps.push({
            collectionPath: `users/${uid}/${listCol.name}`,
            docId: listDoc.id,
            data: patch,
            merge: true,
          });
          listsUpdated += 1;
        }
      }
    }

    const affected =
      itensUpdated > 0 || prefsUpdated > 0 || listsUpdated > 0 || touchedChangedCatalogGtin;
    if (affected) totalUsersAffected += 1;
    totalItensExpandidosUpdated += itensUpdated;
    totalPreferenciasUpdated += prefsUpdated;
    totalListsAndFavoritesUpdated += listsUpdated;

    perUserSummaries.push({
      uid,
      itens_expandidos_scanned: expandedDocs.length,
      itens_expandidos_updated: itensUpdated,
      preferencias_scanned: prefItensDocs.length + itemPrefDocs.length,
      preferencias_updated: prefsUpdated,
      lists_and_favorites_scanned:
        shoppingListsDocs.length + listasComprasDocs.length + favoritosDocs.length,
      lists_and_favorites_updated: listsUpdated,
      affected,
      would_trigger_recalculate: affected,
      recalculate_triggered: false,
      recalculate_ok: null,
      recalculate_error: null,
      sample_changes: sampleChanges,
    });
  }

  // ---------------------------------------------------------------------------
  // PARTE 3 — Persistência em lote e Recálculo automático (somente dryRun=false)
  // ---------------------------------------------------------------------------
  let writtenDocs = 0;
  let writtenBatches = 0;
  let recalculatedCount = 0;
  let recalculateFailedCount = 0;

  if (!dryRun) {
    if (writeOps.length > 0) {
      const commitRes = await store.commitWrites(writeOps, batchSize);
      writtenDocs = commitRes.writtenDocs;
      writtenBatches = commitRes.writtenBatches;
    }

    for (const userEntry of perUserSummaries) {
      if (!userEntry.affected) continue;
      userEntry.recalculate_triggered = true;
      try {
        const summary = await recalculateUserFn(userEntry.uid, nowIso);
        userEntry.recalculate_ok = true;
        userEntry.recalculate_summary = {
          purchases_scanned: summary.purchases_scanned,
          expanded_items_rebuilt: summary.expanded_items_rebuilt,
          product_groups_recalculated: summary.product_groups_recalculated,
        };
        recalculatedCount += 1;
      } catch (err) {
        userEntry.recalculate_ok = false;
        userEntry.recalculate_error =
          err instanceof Error ? err.message : String(err ?? 'Erro ao recalcular usuário');
        recalculateFailedCount += 1;
      }
    }
  }

  const result: TaxonomyCascadePropagationResult = {
    dry_run: dryRun,
    target_user_id: targetUserId,
    skip_catalog_audit: skipCatalogAudit,
    active_taxonomy_nodes: activeNodesByKey.size,
    deactivated_taxonomy_nodes: deactivatedReplacedBy.size,
    catalog: {
      scanned: catalogDocs.length,
      skipped_manual_override: catalogSkippedManualOverride,
      reclassified_count: catalogReclassifiedCount,
      unmapped_count: catalogUnmappedCount,
      canonical_aligned_count: catalogCanonicalAlignedCount,
      origin_enriched_count: catalogOriginEnrichedCount,
      reclassified_manual_overrides: catalogReclassifiedManualOverrides,
      samples: catalogSamples,
    },
    users: {
      targeted_count: targetUserIds.length,
      affected_count: totalUsersAffected,
      recalculated_count: recalculatedCount,
      recalculate_failed_count: recalculateFailedCount,
      total_itens_expandidos_updated: totalItensExpandidosUpdated,
      total_preferencias_updated: totalPreferenciasUpdated,
      total_lists_and_favorites_updated: totalListsAndFavoritesUpdated,
      per_user: perUserSummaries,
    },
    written_docs: writtenDocs,
    written_batches: writtenBatches,
  };

  console.info(
    `[propagate-taxonomy-to-users] dryRun=${dryRun} catalogScanned=${catalogDocs.length} catalogReclassified=${catalogReclassifiedCount} catalogUnmapped=${catalogUnmappedCount} usersAffected=${totalUsersAffected} written=${writtenDocs}`,
  );

  return result;
}
