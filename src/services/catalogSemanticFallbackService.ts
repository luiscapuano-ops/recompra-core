import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { evaluateSupermarketScopeGate } from '../engines/catalogQualityGates.ts';
import {
  evaluateCatalogSkuHealth,
  hasReadableCleanDisplayName,
  isAdHocMerceariaGeralKey,
  type TaxonomyNodeHealthRef,
} from '../engines/catalogSanitization.ts';
import {
  generateCleanDisplayNameWithGemini,
  suggestCurationWithGemini,
  type ActiveTaxonomyWhitelistNode,
  type CurationAiSuggestion,
  type CurationSuggestInput,
} from '../engines/curationAiSuggester.ts';
import { serializeCanonicalGlobalCatalogPatch } from '../engines/globalCatalogSchema.ts';
import { buildSubcategoriesByMacroMap } from '../engines/taxonomy.ts';
import { GLOBAL_PRODUCTS_CATALOG_COLLECTION } from './storeCategoryTreeService.ts';

export const PRODUCT_TAXONOMY_COLLECTION = 'product_taxonomy';

export interface SemanticFallbackStore {
  getCatalogDocs(
    catalogIds: ReadonlyArray<string>,
  ): Promise<Array<Record<string, unknown> & { id: string }>>;
  listAllCatalogDocs(
    limit?: number,
  ): Promise<Array<Record<string, unknown> & { id: string }>>;
  listActiveTaxonomyDocs(): Promise<Array<Record<string, unknown> & { id: string }>>;
  mergeCatalogDoc(
    docId: string,
    patch: Record<string, unknown>,
  ): Promise<void>;
  deleteTaxonomyDoc(docId: string): Promise<void>;
}

export class FirestoreSemanticFallbackStore implements SemanticFallbackStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async getCatalogDocs(
    catalogIds: ReadonlyArray<string>,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    const uniqueIds = Array.from(
      new Set(catalogIds.map((id) => id.trim()).filter((id) => id.length > 0)),
    );
    if (uniqueIds.length === 0) return [];
    const results: Array<Record<string, unknown> & { id: string }> = [];
    for (let i = 0; i < uniqueIds.length; i += 200) {
      const chunk = uniqueIds.slice(i, i + 200);
      const refs = chunk.map((id) =>
        this.db.collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION).doc(id),
      );
      const snaps = await this.db.getAll(...refs);
      for (const snap of snaps) {
        if (snap.exists) {
          results.push({ id: snap.id, ...(snap.data() as Record<string, unknown>) });
        }
      }
    }
    return results;
  }

  async listAllCatalogDocs(
    limit = 3000,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db
      .collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION)
      .limit(limit)
      .get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }));
  }

  async listActiveTaxonomyDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }));
  }

  async mergeCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    if (Object.keys(patch).length === 0) return;
    // Segurança: serializa estritamente para os 22 campos canônicos e nunca sobrescreve `gpc` ou `manual_override`
    const safePatch = { ...patch };
    delete safePatch.gpc;
    const canonicalPatch = serializeCanonicalGlobalCatalogPatch(safePatch, {
      docId,
      preserveManualOverride: true,
    });
    await this.db
      .collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION)
      .doc(docId)
      .set(canonicalPatch, { merge: true });
  }

  async deleteTaxonomyDoc(docId: string): Promise<void> {
    await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).doc(docId).delete();
  }
}

export interface SemanticFallbackDeps {
  store?: SemanticFallbackStore;
  suggestCurationFn?: (input: CurationSuggestInput) => Promise<CurationAiSuggestion>;
  generateCleanNameFn?: (input: {
    descricao: string;
    unidade?: string | null;
    priceBasis?: string | null;
    ean?: string | null;
    marca?: string | null;
    tamanho?: string | null;
  }) => Promise<string>;
  nowFn?: () => Date;
  envSource?: NodeJS.ProcessEnv;
}

export interface SemanticFallbackSummary {
  scanned: number;
  eligible: number;
  updated: number;
  reclassified_taxonomy: number;
  clean_names_generated: number;
  routed_to_curation: number;
  manual_preserved: number;
  updated_catalog_ids: string[];
}

export interface AdHocTaxonomyHygieneSummary {
  adhoc_nodes_found: number;
  adhoc_nodes_deleted: number;
  deleted_node_ids: string[];
  affected_catalog_docs: number;
  semantic_fallback: SemanticFallbackSummary;
}

function readNonEmptyStr(doc: Record<string, unknown>, keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const val = doc[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function buildCleanActiveTaxonomyStructures(
  taxonomyDocs: ReadonlyArray<Record<string, unknown> & { id: string }>,
): {
  healthMap: Map<string, TaxonomyNodeHealthRef>;
  whitelistNodes: ActiveTaxonomyWhitelistNode[];
  nodeByKey: Map<string, Record<string, unknown> & { id: string }>;
} {
  const healthMap = new Map<string, TaxonomyNodeHealthRef>();
  const whitelistNodes: ActiveTaxonomyWhitelistNode[] = [];
  const nodeByKey = new Map<string, Record<string, unknown> & { id: string }>();

  for (const doc of taxonomyDocs) {
    if (doc.active === false) continue;
    const key = (readNonEmptyStr(doc, ['product_type_key']) || doc.id).toLowerCase();
    if (!key || isAdHocMerceariaGeralKey(key)) continue;

    const categoriaMacro = readNonEmptyStr(doc, ['categoria_macro']);
    const subcategoria = readNonEmptyStr(doc, ['subcategoria']);
    const productTypeLabel = readNonEmptyStr(doc, ['product_type_label', 'produto_generico']);
    const ondeGuardamos = readNonEmptyStr(doc, ['onde_guardamos_efetivo', 'comodo']);

    const dimObj =
      doc.dimensional_profile && typeof doc.dimensional_profile === 'object'
        ? (doc.dimensional_profile as Record<string, unknown>)
        : null;
    const defaultUnit =
      readNonEmptyStr(dimObj ?? {}, ['unit']) ||
      readNonEmptyStr(doc, ['default_unit', 'unidade_efetiva']) ||
      null;
    const defaultBasis =
      readNonEmptyStr(dimObj ?? {}, ['price_basis']) ||
      readNonEmptyStr(doc, ['default_price_basis', 'price_basis']) ||
      null;

    nodeByKey.set(key, doc);
    healthMap.set(key, {
      product_type_key: key,
      categoria_macro: categoriaMacro || null,
      subcategoria: subcategoria || null,
      produto_generico: productTypeLabel || null,
      onde_guardamos_efetivo: ondeGuardamos || null,
      dimensional_profile:
        defaultUnit || defaultBasis
          ? {
              unit: defaultUnit,
              price_basis: defaultBasis,
            }
          : null,
    });

    if (categoriaMacro && subcategoria && productTypeLabel) {
      whitelistNodes.push({
        product_type_key: key,
        produto_generico: productTypeLabel,
        product_type_label: productTypeLabel,
        categoria_macro: categoriaMacro,
        subcategoria,
        onde_guardamos_efetivo: ondeGuardamos || 'Despensa/Armário',
      });
    }
  }

  return { healthMap, whitelistNodes, nodeByKey };
}

/**
 * Avalia conceitualmente se um SKU em `global_products_catalog` precisa de saneamento
 * semântico via `gemini-3.5-flash-lite`:
 * - `clean_display_name` ausente/abreviado/ilegível (comum quando o varejo alimentar
 *   retorna `ean_lookup_status: "not_found"` / `enrichment_source: "none"`, ex.: itens de farmácia/bazar);
 * - OU `product_type_key` ausente, preso em nó ad-hoc `mercearia_geral__*` ou fora dos nós ativos
 *   de `product_taxonomy` (respeitando estritamente `manual_override: true`).
 */
export function evaluateSemanticFallbackNeed(
  doc: Record<string, unknown>,
  cleanActiveTaxMap: ReadonlyMap<string, TaxonomyNodeHealthRef>,
): {
  needsCleanName: boolean;
  needsTaxonomyReclassification: boolean;
  isAdHocMerceariaGeral: boolean;
} {
  const manualOverride = doc.manual_override === true;
  const currentSource = readNonEmptyStr(doc, ['source', 'taxonomy_source']).toLowerCase();
  const isOutOfScope =
    doc.out_of_scope === true ||
    doc.excluded_from_supermarket === true ||
    readNonEmptyStr(doc, ['catalog_status']) === 'out_of_scope' ||
    currentSource === 'out_of_scope' ||
    currentSource === 'out_of_scope_gate';

  if (manualOverride || isOutOfScope) {
    return {
      needsCleanName: false,
      needsTaxonomyReclassification: false,
      isAdHocMerceariaGeral: false,
    };
  }

  const ptk = readNonEmptyStr(doc, ['product_type_key']).toLowerCase();
  const isAdHoc = isAdHocMerceariaGeralKey(ptk);
  const hasValidTax =
    ptk.length > 0 &&
    !isAdHoc &&
    (cleanActiveTaxMap.size > 0
      ? cleanActiveTaxMap.has(ptk)
      : /^[a-z0-9_]+__[a-z0-9_]+$/.test(ptk));

  const needsCleanName = !hasReadableCleanDisplayName(doc);
  const needsTaxonomyReclassification = !hasValidTax || isAdHoc;

  return {
    needsCleanName,
    needsTaxonomyReclassification,
    isAdHocMerceariaGeral: isAdHoc,
  };
}

/**
 * Executa o fallback semântico via `gemini-3.5-flash-lite` nos SKUs tocados pelo pipeline
 * Zero-Touch ou por higienização taxonômica:
 * - Gera `clean_display_name` legível em português para itens `not_found` sem nome limpo;
 * - Reclassifica itens presos em nós ad-hoc `mercearia_geral__*` ou fora da `product_taxonomy` ativa;
 * - Se o item genuinamente não pertencer a nenhum nó ativo (ex.: insumo médico/farmacêutico),
 *   ainda grava o `clean_display_name` limpo, remove o vínculo ad-hoc `mercearia_geral__*` e
 *   encaminha estruturalmente para a Mesa de Curadoria (`needs_curation: true`);
 * - Preserva estritamente `manual_override: true` e nunca altera o campo `gpc`.
 */
export async function runSemanticFallbackForCatalogSkus(
  params: {
    catalogIds: ReadonlyArray<string>;
    maxItems?: number;
  },
  deps?: SemanticFallbackDeps,
): Promise<SemanticFallbackSummary> {
  const store = deps?.store ?? new FirestoreSemanticFallbackStore();
  const nowFn = deps?.nowFn ?? (() => new Date());
  const now = nowFn();
  const nowIso = now.toISOString();
  const maxItems = Math.max(1, Math.min(100, Math.trunc(params.maxItems ?? 40)));

  const uniqueIds = Array.from(
    new Set(params.catalogIds.map((id) => id.trim()).filter((id) => id.length > 0)),
  ).slice(0, maxItems);

  if (uniqueIds.length === 0) {
    return {
      scanned: 0,
      eligible: 0,
      updated: 0,
      reclassified_taxonomy: 0,
      clean_names_generated: 0,
      routed_to_curation: 0,
      manual_preserved: 0,
      updated_catalog_ids: [],
    };
  }

  const [docs, taxonomyDocs] = await Promise.all([
    store.getCatalogDocs(uniqueIds),
    store.listActiveTaxonomyDocs(),
  ]);

  const { healthMap, whitelistNodes, nodeByKey } = buildCleanActiveTaxonomyStructures(taxonomyDocs);

  const suggestFn =
    deps?.suggestCurationFn ??
    ((input: CurationSuggestInput) =>
      suggestCurationWithGemini(input, { envSource: deps?.envSource }));
  const generateNameFn =
    deps?.generateCleanNameFn ??
    ((input: {
      descricao: string;
      unidade?: string | null;
      priceBasis?: string | null;
      ean?: string | null;
      marca?: string | null;
      tamanho?: string | null;
    }) => generateCleanDisplayNameWithGemini(input, { envSource: deps?.envSource }));

  let eligible = 0;
  let updated = 0;
  let reclassifiedTaxonomy = 0;
  let cleanNamesGenerated = 0;
  let routedToCuration = 0;
  let manualPreserved = 0;
  const updatedCatalogIds: string[] = [];

  for (const doc of docs) {
    const manualOverride = doc.manual_override === true;
    // Curadoria soberana: `manual_override === true` JAMAIS aciona IA ou sofre mutação automática
    if (manualOverride) {
      manualPreserved += 1;
      continue;
    }

    const need = evaluateSemanticFallbackNeed(doc, healthMap);

    if (!need.needsCleanName && !need.needsTaxonomyReclassification) {
      // Sincroniza `catalog_status` sempre que estiver ausente ou divergente da saúde atual
      const currentStatus = readNonEmptyStr(doc, ['catalog_status']);
      const health = evaluateCatalogSkuHealth(doc, healthMap, now);
      if (currentStatus !== health.catalog_status && health.catalog_status !== 'out_of_scope') {
        await store.mergeCatalogDoc(doc.id, {
          catalog_status: health.catalog_status,
          ...(health.catalog_status === 'ready' ? { needs_curation: false } : {}),
          updated_at: nowIso,
        });
        updated += 1;
        updatedCatalogIds.push(doc.id);
      }
      continue;
    }

    const rawDesc = readNonEmptyStr(doc, [
      'descricao_original',
      'descricao',
      'commercial_name',
      'clean_display_name',
      'nome',
    ]);
    if (!rawDesc) continue;

    const ean = readNonEmptyStr(doc, ['gtin', 'ean']) || null;
    const ncm = readNonEmptyStr(doc, ['ncm']) || null;
    const marca = readNonEmptyStr(doc, ['brand', 'marca']) || null;
    const unidade = readNonEmptyStr(doc, ['unidade_efetiva', 'measurement_unit', 'unidade']) || null;
    const priceBasis = readNonEmptyStr(doc, ['price_basis']) || null;
    const tamanho = readNonEmptyStr(doc, ['net_quantity', 'tamanho']) || null;

    // Portão determinístico de escopo ANTES de qualquer chamada ao Gemini (0 chamadas de IA)
    const scopeGate = evaluateSupermarketScopeGate({
      ncm,
      description: rawDesc,
      commercialName: readNonEmptyStr(doc, ['commercial_name']) || null,
      cleanDisplayName: readNonEmptyStr(doc, ['clean_display_name']) || null,
      categoriaMacro: readNonEmptyStr(doc, ['category_macro', 'categoria_macro']) || null,
      subcategoria: readNonEmptyStr(doc, ['subcategory', 'subcategoria']) || null,
      productTypeKey: readNonEmptyStr(doc, ['product_type_key']) || null,
      storeCategoryPath: readNonEmptyStr(doc, ['store_category_path', 'gpc']) || null,
    });
    if (!scopeGate.in_scope) {
      await store.mergeCatalogDoc(doc.id, {
        product_type_key: '',
        category_macro: '',
        subcategory: '',
        storage_location: '',
        catalog_status: 'out_of_scope',
        out_of_scope: true,
        excluded_from_supermarket: true,
        source: 'out_of_scope_gate',
        needs_curation: false,
        curation_reason: scopeGate.reason_code ?? 'out_of_scope_non_supermarket',
        updated_at: nowIso,
      });
      updated += 1;
      updatedCatalogIds.push(doc.id);
      continue;
    }

    eligible += 1;

    const patch: Record<string, unknown> = {};
    let resolvedCleanName = readNonEmptyStr(doc, ['clean_display_name']);
    let markedOutOfScope = false;

    if (need.needsTaxonomyReclassification) {
      try {
        const suggestion = await suggestFn({
          id: doc.id,
          descricao: rawDesc,
          descricao_original: rawDesc,
          ean,
          ncm,
          marca,
          tamanho,
          subcategoriesByMacro: buildSubcategoriesByMacroMap(),
          activeTaxonomyNodes: whitelistNodes,
          enforceActiveWhitelist: whitelistNodes.length > 0,
        });

        const suggestedClean =
          typeof suggestion.clean_display_name === 'string'
            ? suggestion.clean_display_name.trim()
            : '';
        if (need.needsCleanName && suggestedClean) {
          resolvedCleanName = suggestedClean;
          patch.clean_display_name = suggestedClean;
          cleanNamesGenerated += 1;
        }

        if (suggestion.out_of_scope === true) {
          markedOutOfScope = true;
          patch.product_type_key = '';
          patch.category_macro = '';
          patch.subcategory = '';
          patch.storage_location = '';
          patch.catalog_status = 'out_of_scope';
          patch.out_of_scope = true;
          patch.excluded_from_supermarket = true;
          patch.source = 'out_of_scope';
          patch.needs_curation = false;
          patch.curation_reason = 'out_of_scope_non_supermarket';
        } else {
          const suggestedKey = (suggestion.product_type_key ?? '').trim().toLowerCase();
          const lowConfidence =
            suggestion.needs_review === true ||
            (typeof suggestion.confidence === 'number' &&
              Number.isFinite(suggestion.confidence) &&
              suggestion.confidence < 0.65);
          const matchedNode =
            !lowConfidence && suggestedKey && !isAdHocMerceariaGeralKey(suggestedKey)
              ? nodeByKey.get(suggestedKey) ?? null
              : null;

          if (!lowConfidence && suggestedKey && (matchedNode || whitelistNodes.length === 0)) {
            const resolvedMacro =
              readNonEmptyStr(matchedNode ?? {}, ['categoria_macro']) ||
              suggestion.categoria_macro;
            const resolvedSub =
              readNonEmptyStr(matchedNode ?? {}, ['subcategoria']) ||
              suggestion.subcategoria;
            const canonicalStorage =
              readNonEmptyStr(matchedNode ?? {}, ['onde_guardamos_efetivo', 'comodo']) ||
              suggestion.onde_guardamos_efetivo;

            patch.category_macro = resolvedMacro;
            patch.categoria_macro = resolvedMacro;
            patch.subcategory = resolvedSub;
            patch.subcategoria = resolvedSub;
            patch.product_type_key = suggestedKey;
            patch.product_type_label =
              readNonEmptyStr(matchedNode ?? {}, ['product_type_label', 'produto_generico']) ||
              suggestion.product_type_label ||
              suggestion.produto_generico;
            if (canonicalStorage) {
              patch.storage_location = canonicalStorage;
              patch.onde_guardamos_efetivo = canonicalStorage;
            }
            patch.source = 'gemini_semantic_fallback';
            patch.needs_curation = false;
            patch.curation_reason = null;
            if (typeof suggestion.confidence === 'number' && Number.isFinite(suggestion.confidence)) {
              patch.confidence_score = suggestion.confidence;
            }
            reclassifiedTaxonomy += 1;
          } else {
            // Item genuinamente fora da taxonomia ativa ou incerto: remove vínculo ad-hoc e encaminha para curadoria
            if (need.isAdHocMerceariaGeral) {
              patch.product_type_key = '';
              patch.product_type_label = '';
              patch.subcategory = '';
              patch.subcategoria = '';
              patch.category_macro = '';
              patch.categoria_macro = '';
            }
            patch.needs_curation = true;
            patch.curation_reason = lowConfidence
              ? 'semantic_fallback_needs_review'
              : 'semantic_fallback_outside_active_taxonomy';
            if (!readNonEmptyStr(doc, ['source', 'taxonomy_source'])) {
              patch.source = 'gemini_semantic_fallback';
            }
            routedToCuration += 1;
          }
        }
      } catch {
        // Falha transitória da IA: se era nó ad-hoc, desvincula o nó inválido e marca para curadoria sem quebrar o pipeline
        if (need.isAdHocMerceariaGeral) {
          patch.product_type_key = '';
          patch.product_type_label = '';
          patch.subcategory = '';
          patch.subcategoria = '';
          patch.category_macro = '';
          patch.categoria_macro = '';
          patch.needs_curation = true;
          patch.curation_reason = 'semantic_fallback_retry_pending';
          routedToCuration += 1;
        }
      }
    }

    // Se ainda falta `clean_display_name` legível (ex.: item em escopo com taxonomia já válida ou sugestão sem nome limpo)
    if (!markedOutOfScope && need.needsCleanName && !patch.clean_display_name) {
      try {
        const generated = (
          await generateNameFn({
            descricao: rawDesc,
            unidade,
            priceBasis,
            ean,
            marca,
            tamanho,
          })
        ).trim();
        if (generated) {
          resolvedCleanName = generated;
          patch.clean_display_name = generated;
          cleanNamesGenerated += 1;
        }
      } catch {
        // Sem interromper o fluxo Zero-Touch
      }
    }

    if (Object.keys(patch).length > 0) {
      const mergedPreview: Record<string, unknown> = {
        ...doc,
        ...patch,
        ...(resolvedCleanName ? { clean_display_name: resolvedCleanName } : {}),
      };
      const health = evaluateCatalogSkuHealth(mergedPreview, healthMap, now);
      patch.catalog_status = markedOutOfScope ? 'out_of_scope' : health.catalog_status;
      patch.updated_at = nowIso;

      // Isolamento absoluto de `gpc`
      delete patch.gpc;

      await store.mergeCatalogDoc(doc.id, patch);
      updated += 1;
      updatedCatalogIds.push(doc.id);
    }
  }

  return {
    scanned: docs.length,
    eligible,
    updated,
    reclassified_taxonomy: reclassifiedTaxonomy,
    clean_names_generated: cleanNamesGenerated,
    routed_to_curation: routedToCuration,
    manual_preserved: manualPreserved,
    updated_catalog_ids: updatedCatalogIds,
  };
}

/**
 * Rotina conceitual de higienização dos nós ad-hoc `mercearia_geral__*` em `product_taxonomy`:
 * 1) Identifica nós ad-hoc `mercearia_geral__*` (respeitando `manual_override: true`);
 * 2) Localiza quaisquer SKUs em `global_products_catalog` apontando para esses nós e executa
 *    `runSemanticFallbackForCatalogSkus` via `gemini-3.5-flash-lite`;
 * 3) Remove os nós ad-hoc de `product_taxonomy` (preservando qualquer nó com `manual_override: true`
 *    ou ainda referenciado por SKU com `manual_override: true`).
 */
export async function purgeAdHocMerceariaGeralTaxonomyNodes(
  deps?: SemanticFallbackDeps & { dryRun?: boolean },
): Promise<AdHocTaxonomyHygieneSummary> {
  const store = deps?.store ?? new FirestoreSemanticFallbackStore();
  const dryRun = deps?.dryRun === true;

  const [taxonomyDocs, allCatalogDocs] = await Promise.all([
    store.listActiveTaxonomyDocs(),
    store.listAllCatalogDocs(3000),
  ]);

  const adHocNodes = taxonomyDocs.filter((doc) => {
    if (doc.manual_override === true) return false;
    const key = (readNonEmptyStr(doc, ['product_type_key']) || doc.id).toLowerCase();
    return isAdHocMerceariaGeralKey(key);
  });

  const adHocKeySet = new Set(
    adHocNodes.map((n) => (readNonEmptyStr(n, ['product_type_key']) || n.id).toLowerCase()),
  );

  const affectedCatalogDocs = allCatalogDocs.filter((doc) => {
    const ptk = readNonEmptyStr(doc, ['product_type_key']).toLowerCase();
    return adHocKeySet.has(ptk) || isAdHocMerceariaGeralKey(ptk);
  });

  const manualKeysProtected = new Set(
    affectedCatalogDocs
      .filter((doc) => doc.manual_override === true)
      .map((doc) => readNonEmptyStr(doc, ['product_type_key']).toLowerCase()),
  );

  let semanticSummary: SemanticFallbackSummary = {
    scanned: 0,
    eligible: 0,
    updated: 0,
    reclassified_taxonomy: 0,
    clean_names_generated: 0,
    routed_to_curation: 0,
    manual_preserved: manualKeysProtected.size,
    updated_catalog_ids: [],
  };

  if (!dryRun && affectedCatalogDocs.length > 0) {
    semanticSummary = await runSemanticFallbackForCatalogSkus(
      {
        catalogIds: affectedCatalogDocs.map((d) => d.id),
        maxItems: Math.max(40, affectedCatalogDocs.length),
      },
      deps,
    );
  }

  const deletedNodeIds: string[] = [];
  for (const node of adHocNodes) {
    const key = (readNonEmptyStr(node, ['product_type_key']) || node.id).toLowerCase();
    if (manualKeysProtected.has(key)) continue;
    if (!dryRun) {
      await store.deleteTaxonomyDoc(node.id);
    }
    deletedNodeIds.push(node.id);
  }

  return {
    adhoc_nodes_found: adHocNodes.length,
    adhoc_nodes_deleted: deletedNodeIds.length,
    deleted_node_ids: deletedNodeIds,
    affected_catalog_docs: affectedCatalogDocs.length,
    semantic_fallback: semanticSummary,
  };
}
