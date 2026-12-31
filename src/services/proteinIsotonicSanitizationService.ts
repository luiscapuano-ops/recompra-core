import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  hasExplicitProteinBeverageEvidence,
  isIsotonicTaxonomyKey,
  resolveProteinBeverageTaxonomyNode,
} from '../engines/taxonomy.ts';
import {
  propagateCatalogChangesToUsers,
  type CatalogPropagationStore,
  type CatalogPropagationSummary,
} from './catalogPropagationService.ts';
import {
  executeRecalculateUser,
  FirestoreRecalculateUserStore,
  type RecalculateUserStore,
  type RecalculateUserSummary,
} from '../functions/recalculateUser.ts';
import { GLOBAL_CATALOG_COLLECTION } from './taxonomyCommercialEnricher.ts';

export interface CatalogIsotonicDoc {
  id: string;
  data: Record<string, unknown>;
}

export interface ProteinIsotonicSanitizationStore {
  listIsotonicCatalogDocs(limit?: number): Promise<CatalogIsotonicDoc[]>;
  updateCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void>;
}

export class FirestoreProteinIsotonicSanitizationStore
  implements ProteinIsotonicSanitizationStore
{
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listIsotonicCatalogDocs(limit = 1000): Promise<CatalogIsotonicDoc[]> {
    const safeLimit = Math.max(1, Math.min(5000, Math.trunc(limit)));
    const snap = await this.db
      .collection(GLOBAL_CATALOG_COLLECTION)
      .where('product_type_key', '==', 'isotonicos__isotonico')
      .limit(safeLimit)
      .get();

    return snap.docs.map((doc) => ({
      id: doc.id,
      data: (doc.data() ?? {}) as Record<string, unknown>,
    }));
  }

  async updateCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    await this.db
      .collection(GLOBAL_CATALOG_COLLECTION)
      .doc(docId)
      .set(patch, { merge: true });
  }
}

export class InMemoryProteinIsotonicSanitizationStore
  implements ProteinIsotonicSanitizationStore
{
  readonly catalogDocs = new Map<string, Record<string, unknown>>();

  constructor(seed?: Array<{ id: string; data: Record<string, unknown> }>) {
    for (const entry of seed ?? []) {
      this.catalogDocs.set(entry.id, structuredClone(entry.data));
    }
  }

  async listIsotonicCatalogDocs(): Promise<CatalogIsotonicDoc[]> {
    const out: CatalogIsotonicDoc[] = [];
    for (const [id, data] of this.catalogDocs.entries()) {
      if (isIsotonicTaxonomyKey(data.product_type_key)) {
        out.push({ id, data: structuredClone(data) });
      }
    }
    return out;
  }

  async updateCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    const existing = this.catalogDocs.get(docId) ?? {};
    this.catalogDocs.set(docId, {
      ...existing,
      ...structuredClone(patch),
    });
  }
}

export interface ProteinIsotonicSanitizationResult {
  ok: true;
  dry_run: boolean;
  scanned_isotonic_docs: number;
  reclassified_count: number;
  reclassified_ids: string[];
  skipped_manual_override_count: number;
  skipped_manual_override_ids: string[];
  kept_isotonic_count: number;
  propagation: CatalogPropagationSummary | null;
  recalculated_uids: string[];
  executed_at: string;
}

/**
 * Higienização idempotente de `global_products_catalog`:
 * - Escaneia registros atualmente em `isotonicos__isotonico`;
 * - Respeita estritamente `manual_override: true` (nunca sobrescreve curadoria humana);
 * - Quando a descrição original/título apresentar evidência conceitual explícita de proposta
 *   proteica (`PROTEIN`, `PROTEINA`, `WHEY`, `HIDROPROTEIN`, `HYDROPROTEIN`, `CLEAR PROTEIN`,
 *   ou gramatura de proteína), reclassifica para `bebidas_proteicas__bebida_proteica` sem
 *   tocar no campo `gpc` (isolado) nem em `manual_override`;
 * - Propaga para `supermarket_depara` e `users/* /itens_expandidos` e aciona
 *   `executeRecalculateUser` para os usuários impactados.
 */
export async function sanitizeProteinDrinksMisclassifiedAsIsotonic(options?: {
  store?: ProteinIsotonicSanitizationStore;
  propagationStore?: CatalogPropagationStore;
  recalculateStore?: RecalculateUserStore;
  recalculateUserFn?: (uid: string) => Promise<RecalculateUserSummary | void>;
  dryRun?: boolean;
  limit?: number;
  nowIso?: string;
}): Promise<ProteinIsotonicSanitizationResult> {
  const store = options?.store ?? new FirestoreProteinIsotonicSanitizationStore();
  const dryRun = options?.dryRun === true;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const isotonicDocs = await store.listIsotonicCatalogDocs(options?.limit ?? 1000);
  const proteinNode = resolveProteinBeverageTaxonomyNode();

  const reclassifiedIds: string[] = [];
  const skippedManualIds: string[] = [];
  let keptIsotonicCount = 0;

  for (const doc of isotonicDocs) {
    const data = doc.data;
    const candidateTexts = [
      data.descricao_original,
      data.descricaoOriginal,
      data.descricao,
      data.nome,
      data.clean_display_name,
      data.descricao_normalizada,
    ];

    if (!hasExplicitProteinBeverageEvidence(candidateTexts)) {
      keptIsotonicCount += 1;
      continue;
    }

    if (data.manual_override === true) {
      skippedManualIds.push(doc.id);
      continue;
    }

    if (!dryRun) {
      // Atualiza exclusivamente os 5 níveis canônicos + metadados de sanitização,
      // preservando `gpc` isolado e `manual_override: false`.
      await store.updateCatalogDoc(doc.id, {
        categoria_macro: proteinNode.categoria_macro,
        subcategoria: proteinNode.subcategoria,
        produto_generico: proteinNode.produto_generico,
        product_type_key: proteinNode.product_type_key,
        product_type_label: proteinNode.product_type_label,
        onde_guardamos_efetivo: proteinNode.onde_guardamos_efetivo,
        taxonomy_sanitized_reason: 'protein_beverage_precedence_over_isotonic',
        taxonomy_sanitized_at: nowIso,
        updated_at: nowIso,
      });
    }

    reclassifiedIds.push(doc.id);
  }

  let propagation: CatalogPropagationSummary | null = null;
  const recalculatedUids: string[] = [];

  if (!dryRun && reclassifiedIds.length > 0) {
    propagation = await propagateCatalogChangesToUsers({
      catalogIds: reclassifiedIds,
      store: options?.propagationStore,
      referenceDate: nowIso,
    });

    const affectedUids = Array.from(
      new Set(
        (propagation.users ?? [])
          .filter((u) => (u.expanded_items_updated ?? 0) > 0)
          .map((u) => u.uid)
          .filter(Boolean),
      ),
    );

    for (const uid of affectedUids) {
      if (options?.recalculateUserFn) {
        await options.recalculateUserFn(uid);
      } else {
        await executeRecalculateUser(
          { uid, reference_date: nowIso },
          options?.recalculateStore ?? new FirestoreRecalculateUserStore(),
        );
      }
      recalculatedUids.push(uid);
    }
  }

  return {
    ok: true,
    dry_run: dryRun,
    scanned_isotonic_docs: isotonicDocs.length,
    reclassified_count: reclassifiedIds.length,
    reclassified_ids: reclassifiedIds,
    skipped_manual_override_count: skippedManualIds.length,
    skipped_manual_override_ids: skippedManualIds,
    kept_isotonic_count: keptIsotonicCount,
    propagation,
    recalculated_uids: recalculatedUids,
    executed_at: nowIso,
  };
}
