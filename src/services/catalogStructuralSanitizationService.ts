import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  evaluateSupermarketScopeGate,
  isLowConfidenceFallbackSource,
  isMultiProductBundle,
  resolveActiveEanMappingProductTypeKey,
  validateSkuTaxonomyCoherence,
  validateStoreLookupSemanticCoherence,
} from '../engines/catalogQualityGates.ts';
import {
  evaluateCatalogSkuHealth,
  isAdHocMerceariaGeralKey,
  normalizeBrand,
  type TaxonomyNodeHealthRef,
} from '../engines/catalogSanitization.ts';
import {
  GLOBAL_CATALOG_COLLECTION,
  PRODUCT_TAXONOMY_COLLECTION,
} from './taxonomyCommercialEnricher.ts';

export interface StructuralSanitizationOptions {
  dryRun?: boolean;
  db?: Firestore;
  nowFn?: () => Date;
}

export interface StructuralSanitizationSample {
  id: string;
  gate: 'gate1_out_of_scope' | 'gate2_bundle' | 'gate3_pending_coherence' | 'gate4_store_lookup_revert';
  description: string;
  detail: string;
}

export interface StructuralCatalogSanitizationResult {
  ok: true;
  dry_run: boolean;
  active_taxonomy_nodes: number;
  catalog_scanned: number;
  catalog_updated: number;
  manual_override_preserved: number;
  gate1_out_of_scope_count: number;
  gate2_bundles_flagged_count: number;
  gate3_fallback_demoted_to_pending: number;
  gate3_incoherent_or_inactive_demoted: number;
  gate4_store_lookup_reverted_count: number;
  status_counts: {
    ready: number;
    pending: number;
    out_of_scope: number;
  };
  status_divergence_normalized_count: number;
  ean_mappings_scanned: number;
  ean_mappings_legacy_keys_cleaned: number;
  samples: StructuralSanitizationSample[];
}

export type CanonicalCatalogStatus = 'ready' | 'pending' | 'out_of_scope';
export type CanonicalCurationStatus = 'approved' | 'pending' | 'out_of_scope';

/**
 * Normaliza a divergência legada entre `catalog_status`, `curation_status` e `status`
 * em `global_products_catalog`, garantindo que todos os leitores enxerguem o mesmo estado canônico.
 */
export function normalizeCatalogCurationStatusFields(
  raw: Record<string, unknown>,
  canonicalCatalogStatus: CanonicalCatalogStatus,
): {
  patch: Record<string, unknown>;
  changed: boolean;
  canonical_curation_status: CanonicalCurationStatus;
} {
  const canonicalCurationStatus: CanonicalCurationStatus =
    canonicalCatalogStatus === 'ready'
      ? 'approved'
      : canonicalCatalogStatus === 'out_of_scope'
        ? 'out_of_scope'
        : 'pending';
  const expectedNeedsCuration = canonicalCatalogStatus === 'pending';
  const patch: Record<string, unknown> = {};

  if (raw.catalog_status !== canonicalCatalogStatus) {
    patch.catalog_status = canonicalCatalogStatus;
  }
  if (raw.curation_status !== canonicalCurationStatus) {
    patch.curation_status = canonicalCurationStatus;
  }
  if (raw.status !== canonicalCatalogStatus) {
    patch.status = canonicalCatalogStatus;
  }
  if (raw.needs_curation !== expectedNeedsCuration) {
    patch.needs_curation = expectedNeedsCuration;
  }

  return {
    patch,
    changed: Object.keys(patch).length > 0,
    canonical_curation_status: canonicalCurationStatus,
  };
}

function readStr(doc: Record<string, unknown>, keys: ReadonlyArray<string>): string {
  for (const k of keys) {
    const val = doc[k];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

/**
 * Executa o saneamento estrutural idempotente dos 4 Portões Permanentes sobre
 * `global_products_catalog` e `ean_mappings` (raiz + `users/{uid}/ean_mappings`),
 * preservando estritamente `manual_override: true` e o isolamento do campo `gpc`.
 */
export async function runStructuralCatalogPipelineSanitization(
  options?: StructuralSanitizationOptions,
): Promise<StructuralCatalogSanitizationResult> {
  const dryRun = options?.dryRun === true;
  const db = options?.db ?? getDb();
  const now = (options?.nowFn ?? (() => new Date()))();
  const nowIso = now.toISOString();

  const [taxSnap, catSnap, groupEanSnap] = await Promise.all([
    db.collection(PRODUCT_TAXONOMY_COLLECTION).get(),
    db.collection(GLOBAL_CATALOG_COLLECTION).get(),
    db
      .collectionGroup('ean_mappings')
      .get()
      .catch(() => null),
  ]);

  const activeTaxonomyMap = new Map<string, TaxonomyNodeHealthRef>();
  const activeKeySet = new Set<string>();

  for (const tDoc of taxSnap.docs) {
    const tData = (tDoc.data() as Record<string, unknown> | undefined) ?? {};
    if (tData.active === false) continue;
    const key = (readStr(tData, ['product_type_key']) || tDoc.id).toLowerCase();
    if (!key || isAdHocMerceariaGeralKey(key)) continue;

    activeKeySet.add(key);
    const dim =
      tData.dimensional_profile && typeof tData.dimensional_profile === 'object'
        ? (tData.dimensional_profile as Record<string, unknown>)
        : null;
    activeTaxonomyMap.set(key, {
      product_type_key: key,
      categoria_macro: readStr(tData, ['categoria_macro']) || null,
      subcategoria: readStr(tData, ['subcategoria']) || null,
      produto_generico: readStr(tData, ['produto_generico', 'product_type_label']) || null,
      onde_guardamos_efetivo: readStr(tData, ['onde_guardamos_efetivo', 'comodo']) || null,
      dimensional_profile: dim
        ? {
            unit: readStr(dim, ['unit']) || null,
            price_basis: readStr(dim, ['price_basis']) || null,
          }
        : null,
    });
  }

  let catalogUpdated = 0;
  let manualOverridePreserved = 0;
  let gate1OutOfScopeCount = 0;
  let gate2BundlesFlaggedCount = 0;
  let gate3FallbackDemotedCount = 0;
  let gate3IncoherentDemotedCount = 0;
  let gate4StoreLookupRevertedCount = 0;
  let statusDivergenceNormalizedCount = 0;
  const statusCounts = {
    ready: 0,
    pending: 0,
    out_of_scope: 0,
  };
  const samples: StructuralSanitizationSample[] = [];

  const pushSample = (sample: StructuralSanitizationSample): void => {
    if (samples.length < 60) {
      samples.push(sample);
    }
  };

  let batch = db.batch();
  let batchOps = 0;
  const commitIfFull = async (force = false): Promise<void> => {
    if (batchOps === 0) return;
    if (!force && batchOps < 350) return;
    if (!dryRun) {
      await batch.commit();
    }
    batch = db.batch();
    batchOps = 0;
  };

  for (const docSnap of catSnap.docs) {
    const raw = (docSnap.data() as Record<string, unknown> | undefined) ?? {};
    const docId = docSnap.id;
    const isManualOverride = raw.manual_override === true;
    const isManualCommercialOverride = raw.manual_commercial_override === true;
    if (isManualOverride) {
      manualOverridePreserved += 1;
    }

    const patch: Record<string, unknown> = {};
    const projected: Record<string, unknown> = { ...raw, id: docId };

    // -------------------------------------------------------------------------
    // PORTÃO 4 — Auditoria retroativa de coerência semântica do `store_lookup`
    // -------------------------------------------------------------------------
    const enrichmentSource = readStr(raw, ['enrichment_source']).toLowerCase();
    const gtinSource = readStr(raw, ['gtin_source']).toLowerCase();
    if (
      !isManualCommercialOverride &&
      (enrichmentSource === 'store_catalog' || gtinSource === 'store_lookup')
    ) {
      const origDesc = readStr(raw, ['descricao_original', 'descricao', 'clean_display_name', 'nome']);
      const candCommercial = readStr(raw, ['commercial_name']);
      const candBrand = readStr(raw, ['brand', 'marca']) || null;
      const candNameForCheck = candCommercial || candBrand || '';

      if (origDesc && candNameForCheck) {
        const coherence = validateStoreLookupSemanticCoherence({
          originalDescription: origDesc,
          originalBrand: null,
          categoriaMacro: readStr(raw, ['categoria_macro']) || null,
          subcategoria: readStr(raw, ['subcategoria']) || null,
          productTypeKey: readStr(raw, ['product_type_key']) || null,
          canonicalName: readStr(raw, ['produto_generico', 'product_type_label']) || null,
          ncm: readStr(raw, ['ncm']) || null,
          candidateName: candNameForCheck,
          candidateBrand: candBrand,
          candidateCategoryPath: readStr(raw, ['store_category_path']) || null,
        });

        if (!coherence.coherent) {
          gate4StoreLookupRevertedCount += 1;
          const restoredBrand = normalizeBrand(coherence.detectedOriginalBrand);
          const cleanFallbackDisplay =
            readStr(raw, ['clean_display_name']) || origDesc;

          patch.commercial_name = null;
          patch.enrichment_source = 'none';
          patch.brand = restoredBrand;
          patch.marca = restoredBrand;
          patch.display_name = cleanFallbackDisplay;
          patch.store_lookup_reverted_reason = coherence.lock_triggered;

          if (enrichmentSource === 'store_catalog') {
            patch.image_url = null;
            patch.foto_url = null;
            patch.thumbnail = null;
          }
          if (gtinSource === 'store_lookup') {
            patch.gtin = null;
            patch.ean = null;
            patch.gtin_source = 'none';
            patch.ean_lookup_status = 'not_found';
          }

          Object.assign(projected, patch);
          pushSample({
            id: docId,
            gate: 'gate4_store_lookup_revert',
            description: origDesc,
            detail: `${coherence.lock_triggered}: revertido "${candCommercial || candBrand}" (${coherence.reason})`,
          });
        }
      }
    }

    // -------------------------------------------------------------------------
    // PORTÃO 2 — Detecção estrutural de Kits, Cestas, Combos e Bundles (`A + B`)
    // -------------------------------------------------------------------------
    const computedIsBundle = isMultiProductBundle({
      descricao_original: projected.descricao_original,
      descricao: projected.descricao,
      commercial_name: projected.commercial_name,
      clean_display_name: projected.clean_display_name,
      nome: projected.nome,
    });
    if (computedIsBundle) {
      gate2BundlesFlaggedCount += 1;
      if (raw.is_bundle !== true) {
        pushSample({
          id: docId,
          gate: 'gate2_bundle',
          description: readStr(projected, ['clean_display_name', 'descricao_original', 'descricao']),
          detail: 'Marcado is_bundle=true para exclusão de pools unitários e mediana de preço',
        });
      }
    }
    if (raw.is_bundle !== computedIsBundle) {
      patch.is_bundle = computedIsBundle;
      projected.is_bundle = computedIsBundle;
    }

    // -------------------------------------------------------------------------
    // PORTÃO 1 — Escopo de Supermercado por NCM / Domínio
    // -------------------------------------------------------------------------
    const scopeResult = evaluateSupermarketScopeGate({
      ncm: readStr(projected, ['ncm']) || null,
      description:
        readStr(projected, ['descricao_original', 'descricao', 'nome']) || null,
      commercialName: readStr(projected, ['commercial_name']) || null,
      cleanDisplayName: readStr(projected, ['clean_display_name']) || null,
      categoriaMacro: readStr(projected, ['categoria_macro']) || null,
      subcategoria: readStr(projected, ['subcategoria']) || null,
      productTypeKey: readStr(projected, ['product_type_key']) || null,
      storeCategoryPath: readStr(projected, ['store_category_path']) || null,
    });

    if (!scopeResult.in_scope && !isManualOverride) {
      gate1OutOfScopeCount += 1;
      statusCounts.out_of_scope += 1;

      if (raw.catalog_status !== 'out_of_scope') {
        patch.catalog_status = 'out_of_scope';
        pushSample({
          id: docId,
          gate: 'gate1_out_of_scope',
          description: readStr(projected, ['clean_display_name', 'descricao_original', 'descricao']),
          detail: `${scopeResult.reason_code}: ${scopeResult.reason}`,
        });
      }
      if (raw.excluded_from_supermarket !== true) patch.excluded_from_supermarket = true;
      if (raw.needs_review !== false) patch.needs_review = false;
      if (raw.needs_curation !== false) patch.needs_curation = false;

      // Desvincula qualquer categoria alimentar/supermercadista atribuída indevidamente ao item fora de escopo
      if (readStr(raw, ['product_type_key'])) {
        patch.product_type_key = '';
        patch.product_type_label = '';
        patch.produto_generico = '';
        patch.subcategoria = '';
        patch.categoria_macro = '';
        patch.onde_guardamos_efetivo = '';
        patch.comodo = '';
        patch.taxonomy_source = 'out_of_scope_gate';
      }
    } else {
      if (raw.excluded_from_supermarket === true && scopeResult.in_scope) {
        patch.excluded_from_supermarket = false;
        projected.excluded_from_supermarket = false;
      }

      // -----------------------------------------------------------------------
      // PORTÃO 3 — Proibição de `ready` em `deterministic_orphan_fallback` e
      // coerência semântica/NCM contra `product_taxonomy` ativa
      // -----------------------------------------------------------------------
      const currentPtk = readStr(projected, ['product_type_key']).toLowerCase();
      const isLowConfFallback =
        !isManualOverride &&
        isLowConfidenceFallbackSource(projected.taxonomy_source, projected.classification_layer);

      const coherenceCheck =
        !isManualOverride && currentPtk
          ? validateSkuTaxonomyCoherence({
              description:
                readStr(projected, ['descricao_original', 'descricao', 'nome']) || null,
              commercialName: readStr(projected, ['commercial_name']) || null,
              cleanDisplayName: readStr(projected, ['clean_display_name']) || null,
              ncm: readStr(projected, ['ncm']) || null,
              productTypeKey: currentPtk,
              categoriaMacro: readStr(projected, ['categoria_macro']) || null,
              subcategoria: readStr(projected, ['subcategoria']) || null,
            })
          : { coherent: true, reason_code: null, reason: null };

      const isKeyInactiveOrAdHoc =
        !isManualOverride &&
        currentPtk.length > 0 &&
        (isAdHocMerceariaGeralKey(currentPtk) || !activeKeySet.has(currentPtk));

      if (!isManualOverride && (!coherenceCheck.coherent || isKeyInactiveOrAdHoc)) {
        gate3IncoherentDemotedCount += 1;
        // Limpa vizinho forçado / chave inativa para que não contamine cotação nem recomendações
        if (currentPtk) {
          patch.product_type_key = '';
          patch.product_type_label = '';
          patch.produto_generico = '';
          projected.product_type_key = '';
        }
        if (raw.catalog_status !== 'pending') patch.catalog_status = 'pending';
        if (raw.needs_review !== true) patch.needs_review = true;
        if (raw.needs_curation !== true) patch.needs_curation = true;
        patch.curation_reason =
          coherenceCheck.reason_code ?? (isKeyInactiveOrAdHoc ? 'inactive_taxonomy_key' : 'coherence_gate');
        statusCounts.pending += 1;

        pushSample({
          id: docId,
          gate: 'gate3_pending_coherence',
          description: readStr(projected, ['clean_display_name', 'descricao_original', 'descricao']),
          detail: `Rebaixado de "${currentPtk}" para pending (${coherenceCheck.reason ?? 'chave fora da product_taxonomy ativa'})`,
        });
      } else if (isLowConfFallback) {
        gate3FallbackDemotedCount += 1;
        if (raw.catalog_status !== 'pending') patch.catalog_status = 'pending';
        if (raw.needs_review !== true) patch.needs_review = true;
        if (raw.needs_curation !== true) patch.needs_curation = true;
        statusCounts.pending += 1;

        if (raw.catalog_status === 'ready') {
          pushSample({
            id: docId,
            gate: 'gate3_pending_coherence',
            description: readStr(projected, ['clean_display_name', 'descricao_original', 'descricao']),
            detail: `deterministic_orphan_fallback / motor2a_fallback rebaixado de ready para pending`,
          });
        }
      } else {
        const health = evaluateCatalogSkuHealth(projected, activeTaxonomyMap, now);
        if (raw.catalog_status !== health.catalog_status) {
          patch.catalog_status = health.catalog_status;
        }
        if (health.catalog_status === 'pending' && !isManualOverride) {
          if (raw.needs_review !== true) patch.needs_review = true;
          if (raw.needs_curation !== true) patch.needs_curation = true;
        } else if (health.catalog_status === 'ready') {
          if (raw.needs_review === true) patch.needs_review = false;
          if (raw.needs_curation === true) patch.needs_curation = false;
        }
        statusCounts[health.catalog_status] += 1;
      }
    }

    // Normalização canônica entre `catalog_status`, `curation_status` e `status`
    const resolvedCanonicalStatus: CanonicalCatalogStatus =
      patch.catalog_status === 'out_of_scope' ||
      (patch.catalog_status === undefined && raw.catalog_status === 'out_of_scope')
        ? 'out_of_scope'
        : patch.catalog_status === 'pending' ||
            (patch.catalog_status === undefined && raw.catalog_status === 'pending')
          ? 'pending'
          : 'ready';
    const statusNorm = normalizeCatalogCurationStatusFields(raw, resolvedCanonicalStatus);
    if (statusNorm.changed) {
      if (
        raw.curation_status !== statusNorm.canonical_curation_status ||
        raw.status !== resolvedCanonicalStatus
      ) {
        statusDivergenceNormalizedCount += 1;
      }
      Object.assign(patch, statusNorm.patch);
    }

    // Isolamento absoluto de `gpc`: jamais alterar `gpc`
    delete patch.gpc;

    if (Object.keys(patch).length > 0) {
      patch.updated_at = nowIso;
      catalogUpdated += 1;
      batch.set(docSnap.ref, patch, { merge: true });
      batchOps += 1;
      await commitIfFull(false);
    }
  }

  // ---------------------------------------------------------------------------
  // PORTÃO 3B — Saneamento de `users/{uid}/ean_mappings` (coleção raiz legada `ean_mappings` aposentada)
  // Ignora/limpa qualquer `product_type_key` legado inexistente na `product_taxonomy` ativa
  // ---------------------------------------------------------------------------
  const seenEanMappingPaths = new Set<string>();
  const allEanMappingDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  if (groupEanSnap) {
    for (const d of groupEanSnap.docs) {
      // Ignora documentos da coleção raiz legada `ean_mappings/{id}` (path com 2 segmentos)
      if (!d.ref.path.startsWith('users/')) continue;
      if (seenEanMappingPaths.has(d.ref.path)) continue;
      seenEanMappingPaths.add(d.ref.path);
      allEanMappingDocs.push(d);
    }
  }

  let eanMappingsLegacyCleaned = 0;
  for (const mapDoc of allEanMappingDocs) {
    const data = (mapDoc.data() as Record<string, unknown> | undefined) ?? {};
    const rawKey = readStr(data, ['product_type_key', 'productTypeKey']);
    if (!rawKey) continue;

    const validActiveKey = resolveActiveEanMappingProductTypeKey(data, activeKeySet);
    if (!validActiveKey) {
      eanMappingsLegacyCleaned += 1;
      const eanPatch: Record<string, unknown> = {
        legacy_inactive_product_type_key: rawKey,
        product_type_key: null,
        updated_at: nowIso,
      };
      if ('productTypeKey' in data) {
        eanPatch.productTypeKey = null;
      }
      batch.set(mapDoc.ref, eanPatch, { merge: true });
      batchOps += 1;
      await commitIfFull(false);
    }
  }

  await commitIfFull(true);

  return {
    ok: true,
    dry_run: dryRun,
    active_taxonomy_nodes: activeKeySet.size,
    catalog_scanned: catSnap.size,
    catalog_updated: catalogUpdated,
    manual_override_preserved: manualOverridePreserved,
    gate1_out_of_scope_count: gate1OutOfScopeCount,
    gate2_bundles_flagged_count: gate2BundlesFlaggedCount,
    gate3_fallback_demoted_to_pending: gate3FallbackDemotedCount,
    gate3_incoherent_or_inactive_demoted: gate3IncoherentDemotedCount,
    gate4_store_lookup_reverted_count: gate4StoreLookupRevertedCount,
    status_counts: statusCounts,
    status_divergence_normalized_count: statusDivergenceNormalizedCount,
    ean_mappings_scanned: allEanMappingDocs.length,
    ean_mappings_legacy_keys_cleaned: eanMappingsLegacyCleaned,
    samples,
  };
}
