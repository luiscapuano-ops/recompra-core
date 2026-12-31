import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  buildWeighableCompactSignature,
  isWeighableInternalBarcode,
  stripDiacritics,
} from '../engines/ingestion.ts';
import {
  isContaminatedCatalogTaxonomy,
  isLegacyTaxonomyValue,
  isValidCanonicalProductTypeKey,
} from '../engines/taxonomy.ts';
import { isAdHocMerceariaGeralKey } from '../engines/catalogSanitization.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import { GLOBAL_PRODUCTS_CATALOG_COLLECTION } from './storeCategoryTreeService.ts';

export const SHOPPING_LIST_COLLECTION = 'shopping_list';
export const USER_EXPANDED_ITEMS_SUBCOLLECTION = 'itens_expandidos';
const FIRESTORE_SAFE_BATCH_LIMIT = 400;

const REFERENCE_ID_FIELDS = [
  'catalog_id',
  'sku_id',
  'product_id',
  'catalogDocId',
  'global_product_id',
] as const;

export interface DeduplicationAbsorbedItem {
  id: string;
  description: string;
  gtin: string | null;
}

export interface DeduplicationGroupPlan {
  key: string;
  matchType: 'gtin' | 'compact_description';
  winnerId: string;
  winnerDescription: string;
  winnerGtin: string | null;
  absorbed: DeduplicationAbsorbedItem[];
}

export interface DeduplicateCatalogResult {
  ok: true;
  dryRun: boolean;
  totalScanned: number;
  duplicateGroupsCount: number;
  mergedCount: number;
  updatedDeparaRefs: number;
  updatedShoppingListRefs: number;
  updatedUserExpandedRefs?: number;
  affectedUids?: string[];
  winnerIds?: string[];
  absorbedToWinner?: Record<string, string>;
  groups: DeduplicationGroupPlan[];
}

export interface CatalogReferenceDoc {
  docPath: string;
  id: string;
  data: Record<string, unknown>;
}

export interface CatalogDeduplicationStore {
  listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>>;
  listDeparaReferenceDocs(): Promise<CatalogReferenceDoc[]>;
  listShoppingListReferenceDocs(): Promise<CatalogReferenceDoc[]>;
  listUserExpandedItemReferenceDocs?(targetUids?: ReadonlyArray<string>): Promise<CatalogReferenceDoc[]>;
  applyDeduplicationMutations(mutations: {
    winnerUpdates: Array<{ docId: string; patch: Record<string, unknown> }>;
    referenceUpdates: Array<{ docPath: string; patch: Record<string, unknown> }>;
    deleteCatalogDocIds: string[];
  }): Promise<void>;
}

export interface DeduplicateCatalogDeps {
  store?: CatalogDeduplicationStore;
  nowFn?: () => Date;
}

/**
 * Normaliza uma descrição para chave compacta canônica sem espaços, acentos ou pontuação:
 * Ex.: `"GRANOLA PREMIUM G.SQUARE TRAD 200G"` e `"GRANOLAPREMIUMG.SQUARETRAD200G"`
 *      -> `"GRANOLAPREMIUMGSQUARETRAD200G"`.
 */
export function normalizeCompactDescription(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const cleaned = stripDiacritics(trimmed)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '');
  if (cleaned.length < 4 || /^\d+$/.test(cleaned)) {
    return '';
  }
  return cleaned;
}

/**
 * Extrai GTIN válido (8 a 14 dígitos numéricos), ignorando `"SEM GTIN"`,
 * sequências zeradas e códigos internos de balança iniciados em `2` com 13 dígitos.
 */
export function extractStrictDeduplicationGtin(
  doc: Record<string, unknown> & { id?: string },
): string | null {
  const candidates: Array<{ value: unknown; isDocId: boolean }> = [
    { value: doc.gtin, isDocId: false },
    { value: doc.ean, isDocId: false },
    { value: doc.barcode, isDocId: false },
    { value: doc.id, isDocId: true },
  ];

  for (const { value } of candidates) {
    if (value === undefined || value === null) continue;
    let rawStr = '';
    if (typeof value === 'string') {
      rawStr = value.trim();
    } else if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0) {
      rawStr = Math.trunc(value).toString(10);
    } else {
      continue;
    }

    if (!rawStr) continue;
    if (/^sem[\s_-]*gtin$/i.test(rawStr)) continue;

    const digits = rawStr.replace(/[\s.-]+/g, '');
    if (!/^\d{8,14}$/.test(digits)) continue;
    if (/^0+$/.test(digits)) continue;
    // Ignora códigos internos de balança iniciados em '2' com 13 dígitos
    if (digits.length === 13 && digits.startsWith('2')) continue;

    return digits;
  }

  return null;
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

function readStringArray(doc: Record<string, unknown>, key: string): string[] {
  const val = doc[key];
  if (!Array.isArray(val)) return [];
  return val
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim());
}

function getReadableDescription(doc: Record<string, unknown> & { id: string }): string {
  return (
    readStr(doc, ['descricao_original', 'descricao', 'descricao_normalizada', 'nome', 'commercial_name']) ||
    doc.id
  );
}

function countSpaces(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ' ') count += 1;
  }
  return count;
}

function isSefazGtinDoc(doc: Record<string, unknown> & { id: string }): boolean {
  return readStr(doc, ['gtin_source']).toLowerCase() === 'sefaz';
}

function isManualProtectedDoc(doc: Record<string, unknown>): boolean {
  return doc.manual_override === true || doc.manual_commercial_override === true;
}

function hasValidCanonicalTaxonomy(doc: Record<string, unknown>): boolean {
  const productTypeKey = readStr(doc, ['product_type_key']);
  const categoriaMacro = readStr(doc, ['categoria_macro']);
  const subcategoria = readStr(doc, ['subcategoria']);
  const produtoGenerico = readStr(doc, ['produto_generico', 'product_type_label']);
  const ondeGuardamos = readStr(doc, ['onde_guardamos_efetivo', 'comodo']);
  if (!productTypeKey || !isValidCanonicalProductTypeKey(productTypeKey)) return false;
  if (
    isContaminatedCatalogTaxonomy({
      categoria_macro: categoriaMacro,
      subcategoria,
      produto_generico: produtoGenerico,
      product_type_key: productTypeKey,
      onde_guardamos_efetivo: ondeGuardamos,
      comodo: ondeGuardamos,
    }).contaminated
  ) {
    return false;
  }
  if (isAdHocMerceariaGeralKey(productTypeKey)) {
    return false;
  }
  return Boolean(categoriaMacro) && !isLegacyTaxonomyValue(categoriaMacro);
}

function isContaminatedOrLegacyCatalogDoc(doc: Record<string, unknown>): boolean {
  const categoriaMacro = readStr(doc, ['categoria_macro']);
  const subcategoria = readStr(doc, ['subcategoria']);
  const produtoGenerico = readStr(doc, ['produto_generico', 'product_type_label']);
  const productTypeKey = readStr(doc, ['product_type_key']);
  const ondeGuardamos = readStr(doc, ['onde_guardamos_efetivo', 'comodo']);
  const source = readStr(doc, ['source', 'last_source', 'taxonomy_source']).toLowerCase();

  if (isAdHocMerceariaGeralKey(productTypeKey)) {
    return true;
  }

  if (
    isContaminatedCatalogTaxonomy({
      categoria_macro: categoriaMacro,
      subcategoria,
      produto_generico: produtoGenerico,
      product_type_key: productTypeKey,
      onde_guardamos_efetivo: ondeGuardamos,
      comodo: ondeGuardamos,
    }).contaminated
  ) {
    return true;
  }

  if (categoriaMacro && isLegacyTaxonomyValue(categoriaMacro)) {
    return true;
  }

  if (source === 'mobile_import' && !hasValidCanonicalTaxonomy(doc)) {
    return true;
  }

  return false;
}

/**
 * Ranking canônico do ID do documento no `global_products_catalog`:
 *  3 = ID é um GTIN GS1 válido
 *  2 = ID determinístico do Core (`sku_*`)
 *  1 = Outros formatos
 *  0 = ID legado de importação mobile (`desc_*`)
 */
function getDocIdCanonicalRank(doc: Record<string, unknown> & { id: string }): number {
  const trimmedId = doc.id.trim();
  const strictGtin = extractStrictDeduplicationGtin({ id: trimmedId });
  if (strictGtin && strictGtin === trimmedId) return 3;
  if (/^sku_/i.test(trimmedId)) return 2;
  if (/^desc_/i.test(trimmedId)) return 0;
  return 1;
}

function computeCompletenessScore(doc: Record<string, unknown>): number {
  let score = 0;
  if (hasValidCanonicalTaxonomy(doc)) score += 1;
  if (readStr(doc, ['clean_display_name'])) score += 1;
  if (readStr(doc, ['commercial_name'])) score += 1;
  if (readStr(doc, ['brand', 'marca'])) score += 1;
  if (readStr(doc, ['image_url', 'foto_url', 'thumbnail'])) score += 1;
  return score;
}

/**
 * Compara dois registros candidatos a vencedor no grupo de duplicatas.
 * Retorna negativo se `a` tem prioridade sobre `b`:
 *  1) `manual_override === true` ou `manual_commercial_override === true`
 *  2) `gtin_source === "sefaz"`
 *  3) Presença de GTIN GS1 válido
 *  4) Taxonomia canônica válida / penalização de registros contaminados (`Outros`, legado, `mobile_import`)
 *  5) Descrição original legível com espaços
 *  6) Maior completude real (`product_type_key` válido, `clean_display_name`, `commercial_name`, `brand`, `image_url`)
 *  7) Preferência de ID canônico (`<gtin>` > `sku_*` > outros > `desc_*`) antes de desempate lexicográfico
 */
export function compareDuplicateWinnerPriority(
  a: Record<string, unknown> & { id: string },
  b: Record<string, unknown> & { id: string },
): number {
  const aManual = isManualProtectedDoc(a) ? 1 : 0;
  const bManual = isManualProtectedDoc(b) ? 1 : 0;
  if (aManual !== bManual) return bManual - aManual;

  if (aManual === 1 && bManual === 1) {
    const aTaxManual = a.manual_override === true ? 1 : 0;
    const bTaxManual = b.manual_override === true ? 1 : 0;
    if (aTaxManual !== bTaxManual) return bTaxManual - aTaxManual;
  }

  const aSefaz = isSefazGtinDoc(a) ? 1 : 0;
  const bSefaz = isSefazGtinDoc(b) ? 1 : 0;
  if (aSefaz !== bSefaz) return bSefaz - aSefaz;

  const aHasGtin = extractStrictDeduplicationGtin(a) ? 1 : 0;
  const bHasGtin = extractStrictDeduplicationGtin(b) ? 1 : 0;
  if (aHasGtin !== bHasGtin) return bHasGtin - aHasGtin;

  const aHasCleanTax = hasValidCanonicalTaxonomy(a) ? 1 : 0;
  const bHasCleanTax = hasValidCanonicalTaxonomy(b) ? 1 : 0;
  if (aHasCleanTax !== bHasCleanTax) return bHasCleanTax - aHasCleanTax;

  const aNotContaminated = isContaminatedOrLegacyCatalogDoc(a) ? 0 : 1;
  const bNotContaminated = isContaminatedOrLegacyCatalogDoc(b) ? 0 : 1;
  if (aNotContaminated !== bNotContaminated) return bNotContaminated - aNotContaminated;

  const aSpaces = countSpaces(getReadableDescription(a));
  const bSpaces = countSpaces(getReadableDescription(b));
  const aHasSpaces = aSpaces > 0 ? 1 : 0;
  const bHasSpaces = bSpaces > 0 ? 1 : 0;
  if (aHasSpaces !== bHasSpaces) return bHasSpaces - aHasSpaces;

  const aComplete = computeCompletenessScore(a);
  const bComplete = computeCompletenessScore(b);
  if (aComplete !== bComplete) return bComplete - aComplete;

  if (aSpaces !== bSpaces) return bSpaces - aSpaces;

  const aIdRank = getDocIdCanonicalRank(a);
  const bIdRank = getDocIdCanonicalRank(b);
  if (aIdRank !== bIdRank) return bIdRank - aIdRank;

  return a.id.localeCompare(b.id);
}

/**
 * Detecta conceitualmente se o documento do catálogo representa um item pesável / a granel
 * (PER_WEIGHT, unidade KG ou código interno de balança iniciado em "2").
 */
export function isWeighableCatalogDoc(
  doc: Record<string, unknown> & { id?: string },
): boolean {
  const priceBasis = readStr(doc, ['price_basis']).toUpperCase();
  if (priceBasis === 'PER_WEIGHT') return true;

  const unit = readStr(doc, ['unidade_efetiva', 'unidade_fiscal', 'unit']).toUpperCase();
  if (unit === 'KG') return true;

  if (doc.is_weighable_barcode === true) return true;

  return (
    isWeighableInternalBarcode(doc.codigo_interno_loja) ||
    isWeighableInternalBarcode(doc.gtin) ||
    isWeighableInternalBarcode(doc.ean) ||
    isWeighableInternalBarcode(doc.barcode) ||
    isWeighableInternalBarcode(doc.id)
  );
}

/**
 * Resolve a chave compacta de descrição de um documento do catálogo.
 * Para itens pesáveis (`PER_WEIGHT` / KG / balança), remove sufixos numéricos PLU
 * e marcadores redundantes `KG`/`GRANEL` para unificar SKUs duplicados do mesmo item.
 */
export function resolveCatalogCompactDescriptionKey(
  doc: Record<string, unknown> & { id: string },
): string {
  const weighable = isWeighableCatalogDoc(doc);
  if (weighable) {
    const raw = readStr(doc, [
      'descricao_original',
      'descricao',
      'descricao_normalizada',
      'clean_display_name',
      'nome',
      'compact_description_key',
    ]);
    const weighableSig = buildWeighableCompactSignature(raw).toUpperCase();
    if (weighableSig.length >= 3 && !/^\d+$/.test(weighableSig)) {
      return weighableSig;
    }
  }
  const explicit = normalizeCompactDescription(doc.compact_description_key);
  if (explicit) return explicit;
  if (typeof doc.id === 'string' && /^sku_/i.test(doc.id.trim())) {
    const fromDocId = normalizeCompactDescription(doc.id.trim().slice(4));
    if (fromDocId) return fromDocId;
  }
  const raw = readStr(doc, [
    'descricao_original',
    'descricao',
    'descricao_normalizada',
    'clean_display_name',
    'nome',
  ]);
  return normalizeCompactDescription(raw);
}

/**
 * Consolida no documento vencedor todos os metadados não-vazios dos registros absorvidos
 * sem nunca sobrescrever `gtin_source === "sefaz"` nem campos protegidos por `manual_override`
 * ou `manual_commercial_override`.
 */
export function buildMergedWinnerPatch(params: {
  winner: Record<string, unknown> & { id: string };
  absorbed: ReadonlyArray<Record<string, unknown> & { id: string }>;
  nowIso: string;
}): Record<string, unknown> {
  const { winner, absorbed, nowIso } = params;
  const patch: Record<string, unknown> = {};

  const winnerManualTax = winner.manual_override === true;
  const winnerManualComm = winner.manual_commercial_override === true;
  const winnerSefaz = isSefazGtinDoc(winner);
  const winnerGtin = extractStrictDeduplicationGtin(winner);

  // 1. GTIN: nunca sobrescreve GTIN SEFAZ; só preenche se vencedor não tiver GTIN válido
  if (!winnerSefaz && !winnerGtin) {
    for (const dup of absorbed) {
      const dupGtin = extractStrictDeduplicationGtin(dup);
      if (dupGtin) {
        patch.gtin = dupGtin;
        patch.ean = dupGtin;
        const dupSource = readStr(dup, ['gtin_source']).toLowerCase();
        patch.gtin_source =
          dupSource === 'sefaz' || dupSource === 'store_lookup' ? dupSource : 'sefaz';
        break;
      }
    }
  } else if (winnerGtin && !readStr(winner, ['gtin'])) {
    patch.gtin = winnerGtin;
    if (!readStr(winner, ['ean'])) patch.ean = winnerGtin;
  }

  // 2. Campos comerciais e nome limpo de exibição (respeita manual_commercial_override e nunca descarta clean_display_name)
  if (!readStr(winner, ['clean_display_name'])) {
    for (const dup of absorbed) {
      const dupCleanName = readStr(dup, ['clean_display_name']);
      if (dupCleanName) {
        patch.clean_display_name = dupCleanName;
        break;
      }
    }
  }

  if (!winnerManualComm) {
    const fillCommercialField = (field: string, fallbackKeys: ReadonlyArray<string> = [field]) => {
      if (readStr(winner, fallbackKeys)) return;
      for (const dup of absorbed) {
        const val = readStr(dup, fallbackKeys);
        if (val) {
          patch[field] = val;
          return;
        }
      }
    };
    fillCommercialField('commercial_name');
    fillCommercialField('display_name', ['display_name', 'clean_display_name']);
    fillCommercialField('brand', ['brand', 'marca']);
    fillCommercialField('marca', ['marca', 'brand']);
    fillCommercialField('image_url', ['image_url', 'foto_url', 'thumbnail']);
    fillCommercialField('foto_url', ['foto_url', 'image_url', 'thumbnail']);

    const winnerEnrich = readStr(winner, ['enrichment_source']).toLowerCase();
    if (!winnerEnrich || winnerEnrich === 'none') {
      for (const dup of absorbed) {
        const dupEnrich = readStr(dup, ['enrichment_source']).toLowerCase();
        if (dupEnrich === 'open_food_facts' || dupEnrich === 'store_catalog') {
          patch.enrichment_source = dupEnrich;
          const dupUpdatedAt = readStr(dup, ['enrichment_updated_at']);
          if (dupUpdatedAt) patch.enrichment_updated_at = dupUpdatedAt;
          break;
        }
      }
    }
  }

  // 3. Campos taxonômicos (respeita manual_override; substitui taxonomia contaminada/legada por canônica válida dos absorvidos)
  if (!winnerManualTax) {
    const taxFields: ReadonlyArray<string> = [
      'categoria_macro',
      'subcategoria',
      'produto_generico',
      'product_type_key',
      'product_type_label',
      'onde_guardamos_efetivo',
      'comodo',
    ];
    const winnerHasCleanTax = hasValidCanonicalTaxonomy(winner);
    const winnerContaminated = isContaminatedOrLegacyCatalogDoc(winner);
    const cleanAbsorbedDonor = absorbed.find((dup) => hasValidCanonicalTaxonomy(dup)) ?? null;

    if ((!winnerHasCleanTax || winnerContaminated) && cleanAbsorbedDonor) {
      for (const field of taxFields) {
        const val = readStr(cleanAbsorbedDonor, [field]);
        if (val) {
          patch[field] = val;
        }
      }
      for (const originField of ['taxonomy_source', 'source', 'classification_layer'] as const) {
        const donorOrigin = readStr(cleanAbsorbedDonor, [originField]);
        if (donorOrigin) {
          patch[originField] = donorOrigin;
        }
      }
      patch.needs_curation = false;
    } else {
      for (const field of taxFields) {
        if (readStr(winner, [field])) continue;
        for (const dup of absorbed) {
          if (isContaminatedOrLegacyCatalogDoc(dup)) continue;
          const val = readStr(dup, [field]);
          if (val) {
            patch[field] = val;
            break;
          }
        }
      }
    }

    // Preserva metadados de origem taxonômica e status de curadoria/saúde do doador absorvido
    // quando ausentes no documento vencedor (evita fallback visual `source: "catalogo"` pós-fusão).
    for (const originField of [
      'taxonomy_source',
      'source',
      'classification_layer',
      'catalog_status',
    ] as const) {
      if (readStr(winner, [originField]) || typeof patch[originField] === 'string') continue;
      for (const dup of absorbed) {
        const val = readStr(dup, [originField]);
        if (val) {
          patch[originField] = val;
          break;
        }
      }
    }
    if (typeof winner.needs_curation !== 'boolean' && typeof patch.needs_curation !== 'boolean') {
      for (const dup of absorbed) {
        if (typeof dup.needs_curation === 'boolean') {
          patch.needs_curation = dup.needs_curation;
          break;
        }
      }
    }

    // Se a descrição do vencedor não tinha espaços (ex.: colada) e algum absorvido tem descrição legível com espaços
    const winnerDesc = readStr(winner, ['descricao', 'descricao_original']);
    if (countSpaces(winnerDesc) === 0) {
      for (const dup of absorbed) {
        const dupDesc = readStr(dup, ['descricao_original', 'descricao']);
        if (countSpaces(dupDesc) > 0) {
          patch.descricao = dupDesc;
          if (!readStr(winner, ['descricao_original']) || countSpaces(readStr(winner, ['descricao_original'])) === 0) {
            patch.descricao_original = dupDesc;
          }
          break;
        }
      }
    }
  }

  // 4. Metadados auxiliares não-vazios (preservando estritamente `gpc` se já presente no vencedor)
  const auxiliaryFields: ReadonlyArray<string> = [
    'ncm',
    'gpc',
    'tamanho',
    'unidade_efetiva',
    'price_basis',
    'issuer_network_slug',
    'codigo_interno_loja',
    'ean_lookup_status',
    'ean_lookup_checked_at',
  ];
  for (const field of auxiliaryFields) {
    if (readStr(winner, [field])) continue;
    for (const dup of absorbed) {
      const val = readStr(dup, [field]);
      if (val) {
        patch[field] = val;
        break;
      }
    }
  }

  // 5. Consolidação de aliases, store_aliases, merged_from_ids e compact_description_key
  const aliasSet = new Set<string>(readStringArray(winner, 'aliases').map((s) => s.toLowerCase()));
  const storeAliasSet = new Set<string>(readStringArray(winner, 'store_aliases'));
  const mergedFromSet = new Set<string>(readStringArray(winner, 'merged_from_ids'));

  const winnerSig = readStr(winner, ['assinatura_compacta']).toLowerCase();
  if (winnerSig) aliasSet.add(winnerSig);

  for (const dup of absorbed) {
    if (dup.id !== winner.id) {
      mergedFromSet.add(dup.id);
    }
    for (const prevMerged of readStringArray(dup, 'merged_from_ids')) {
      if (prevMerged !== winner.id) mergedFromSet.add(prevMerged);
    }
    for (const a of readStringArray(dup, 'aliases')) {
      aliasSet.add(a.toLowerCase());
    }
    const dupSig = readStr(dup, ['assinatura_compacta']).toLowerCase();
    if (dupSig) aliasSet.add(dupSig);
    const dupCompact = resolveCatalogCompactDescriptionKey(dup).toLowerCase();
    if (dupCompact) aliasSet.add(dupCompact);
    for (const sa of readStringArray(dup, 'store_aliases')) {
      storeAliasSet.add(sa);
    }
  }

  const finalReadableDesc =
    (typeof patch.descricao === 'string' && patch.descricao) || getReadableDescription(winner);
  const compactKey =
    normalizeCompactDescription(finalReadableDesc) || resolveCatalogCompactDescriptionKey(winner);
  if (compactKey) {
    patch.compact_description_key = compactKey;
    aliasSet.add(compactKey.toLowerCase());
  }

  if (aliasSet.size > 0) {
    patch.aliases = Array.from(aliasSet);
  }
  if (storeAliasSet.size > 0) {
    patch.store_aliases = Array.from(storeAliasSet);
  }
  patch.merged_from_ids = Array.from(mergedFromSet).sort();
  patch.updated_at = nowIso;

  return patch;
}

/**
 * Monta patch de atualização de referência para documentos em `supermarket_depara`
 * e `shopping_list` que apontavam para qualquer ID absorvido.
 */
function buildReferenceRewritePatch(
  data: Record<string, unknown>,
  absorbedToWinner: ReadonlyMap<string, string>,
  nowIso: string,
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  let changed = false;

  for (const field of REFERENCE_ID_FIELDS) {
    const val = data[field];
    if (typeof val === 'string' && absorbedToWinner.has(val.trim())) {
      patch[field] = absorbedToWinner.get(val.trim())!;
      changed = true;
    }
  }

  // Suporta também documentos de shopping_list com array `items` ou `itens` embutido
  for (const arrayField of ['items', 'itens'] as const) {
    const arr = data[arrayField];
    if (!Array.isArray(arr)) continue;
    let arrChanged = false;
    const nextArr = arr.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const rec = entry as Record<string, unknown>;
      let entryChanged = false;
      const nextRec: Record<string, unknown> = { ...rec };
      for (const field of REFERENCE_ID_FIELDS) {
        const val = rec[field];
        if (typeof val === 'string' && absorbedToWinner.has(val.trim())) {
          nextRec[field] = absorbedToWinner.get(val.trim())!;
          entryChanged = true;
        }
      }
      if (entryChanged) {
        arrChanged = true;
        return nextRec;
      }
      return entry;
    });
    if (arrChanged) {
      patch[arrayField] = nextArr;
      changed = true;
    }
  }

  if (!changed) return null;
  patch.updated_at = nowIso;
  return patch;
}

/**
 * Store Firestore concreto para `catalogDeduplicationService`, utilizando
 * batches seguros (`<= 400` operações por batch).
 */
export class FirestoreCatalogDeduplicationStore implements CatalogDeduplicationStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db.collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION).get();
    return snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Record<string, unknown>) }));
  }

  async listDeparaReferenceDocs(): Promise<CatalogReferenceDoc[]> {
    // Coleção `supermarket_depara` aposentada e removida no Firestore (Fase A)
    return [];
  }

  async listShoppingListReferenceDocs(): Promise<CatalogReferenceDoc[]> {
    const byPath = new Map<string, CatalogReferenceDoc>();

    // 1. Subcoleções `users/{uid}/shopping_list` via collectionGroup
    try {
      const groupSnap = await this.db.collectionGroup(SHOPPING_LIST_COLLECTION).get();
      for (const doc of groupSnap.docs) {
        byPath.set(doc.ref.path, {
          docPath: doc.ref.path,
          id: doc.id,
          data: (doc.data() as Record<string, unknown>) ?? {},
        });
      }
    } catch {
      // Fallback abaixo caso collectionGroup não esteja disponível
    }

    // 2. Coleção raiz `shopping_list` (caso exista)
    try {
      const rootSnap = await this.db.collection(SHOPPING_LIST_COLLECTION).get();
      for (const doc of rootSnap.docs) {
        byPath.set(doc.ref.path, {
          docPath: doc.ref.path,
          id: doc.id,
          data: (doc.data() as Record<string, unknown>) ?? {},
        });
      }
    } catch {
      // Coleção raiz pode não existir
    }

    return Array.from(byPath.values());
  }

  async listUserExpandedItemReferenceDocs(
    targetUids?: ReadonlyArray<string>,
  ): Promise<CatalogReferenceDoc[]> {
    const byPath = new Map<string, CatalogReferenceDoc>();

    if (Array.isArray(targetUids) && targetUids.length > 0) {
      const uniqueUids = Array.from(
        new Set(targetUids.map((u) => u.trim()).filter(Boolean)),
      );
      for (const uid of uniqueUids) {
        try {
          const snap = await this.db
            .collection('users')
            .doc(uid)
            .collection(USER_EXPANDED_ITEMS_SUBCOLLECTION)
            .get();
          for (const doc of snap.docs) {
            byPath.set(doc.ref.path, {
              docPath: doc.ref.path,
              id: doc.id,
              data: (doc.data() as Record<string, unknown>) ?? {},
            });
          }
        } catch {
          // Segue para demais usuários em caso de erro isolado
        }
      }
      return Array.from(byPath.values());
    }

    try {
      const groupSnap = await this.db.collectionGroup(USER_EXPANDED_ITEMS_SUBCOLLECTION).get();
      for (const doc of groupSnap.docs) {
        byPath.set(doc.ref.path, {
          docPath: doc.ref.path,
          id: doc.id,
          data: (doc.data() as Record<string, unknown>) ?? {},
        });
      }
    } catch {
      // Fallback caso collectionGroup não esteja disponível
    }

    return Array.from(byPath.values());
  }

  async applyDeduplicationMutations(mutations: {
    winnerUpdates: Array<{ docId: string; patch: Record<string, unknown> }>;
    referenceUpdates: Array<{ docPath: string; patch: Record<string, unknown> }>;
    deleteCatalogDocIds: string[];
  }): Promise<void> {
    type BatchOp =
      | { kind: 'set'; path: string; data: Record<string, unknown> }
      | { kind: 'delete'; path: string };

    const ops: BatchOp[] = [];

    for (const item of mutations.winnerUpdates) {
      const safeId = sanitizeFirestoreDocId(item.docId);
      ops.push({
        kind: 'set',
        path: `${GLOBAL_PRODUCTS_CATALOG_COLLECTION}/${safeId}`,
        data: item.patch,
      });
    }

    for (const refUpd of mutations.referenceUpdates) {
      ops.push({
        kind: 'set',
        path: refUpd.docPath,
        data: refUpd.patch,
      });
    }

    for (const docId of mutations.deleteCatalogDocIds) {
      const safeId = sanitizeFirestoreDocId(docId);
      ops.push({
        kind: 'delete',
        path: `${GLOBAL_PRODUCTS_CATALOG_COLLECTION}/${safeId}`,
      });
    }

    for (let i = 0; i < ops.length; i += FIRESTORE_SAFE_BATCH_LIMIT) {
      const chunk = ops.slice(i, i + FIRESTORE_SAFE_BATCH_LIMIT);
      const batch = this.db.batch();
      for (const op of chunk) {
        const ref = this.db.doc(op.path);
        if (op.kind === 'set') {
          batch.set(ref, op.data, { merge: true });
        } else {
          batch.delete(ref);
        }
      }
      await batch.commit();
    }
  }
}

/**
 * Extrai `uid` de um path Firestore `users/{uid}/itens_expandidos/{docId}`.
 */
function extractUidFromExpandedItemPath(docPath: string): string | null {
  const match = /^users\/([^/]+)\/itens_expandidos\//.exec(docPath);
  return match && match[1] ? match[1] : null;
}

/**
 * Executa a rotina idempotente de detecção (dryRun: true) ou fusão e exclusão (dryRun: false)
 * de SKUs duplicados em `global_products_catalog`.
 * Suporta modo direcionado (`targetCatalogIds`) para deduplicação cirúrgica pós-ingestão/enriquecimento.
 */
export async function deduplicateGlobalCatalogSkus(
  params?: {
    dryRun?: boolean;
    targetCatalogIds?: ReadonlyArray<string>;
    targetUids?: ReadonlyArray<string>;
  },
  deps?: DeduplicateCatalogDeps,
): Promise<DeduplicateCatalogResult> {
  const dryRun = params?.dryRun !== false;
  const store = deps?.store ?? new FirestoreCatalogDeduplicationStore();
  const nowIso = (deps?.nowFn ?? (() => new Date()))().toISOString();
  const targetCatalogIdSet =
    Array.isArray(params?.targetCatalogIds) && params.targetCatalogIds.length > 0
      ? new Set(params.targetCatalogIds.map((id) => id.trim()).filter(Boolean))
      : null;

  const docs = await store.listCatalogDocs();

  // Passo 1: Agrupa por GTIN válido (8-14 dígitos, sem balança 2* de 13 dígitos)
  const gtinByDocId = new Map<string, string | null>();
  const compactByDocId = new Map<string, string>();
  const gtinClusters = new Map<string, Array<Record<string, unknown> & { id: string }>>();
  const compactBuckets = new Map<string, Array<Record<string, unknown> & { id: string }>>();

  for (const doc of docs) {
    const strictGtin = extractStrictDeduplicationGtin(doc);
    const compactKey = resolveCatalogCompactDescriptionKey(doc);
    gtinByDocId.set(doc.id, strictGtin);
    compactByDocId.set(doc.id, compactKey);

    if (strictGtin) {
      const arr = gtinClusters.get(strictGtin) ?? [];
      arr.push(doc);
      gtinClusters.set(strictGtin, arr);
    }
    if (compactKey) {
      const arr = compactBuckets.get(compactKey) ?? [];
      arr.push(doc);
      compactBuckets.set(compactKey, arr);
    }
  }

  // Passo 2: Agrupa por `compact_description_key` SOMENTE quando NÃO há GTINs válidos conflitantes
  const compactOnlyClusters = new Map<string, Array<Record<string, unknown> & { id: string }>>();
  const attachedNoGtinDocIds = new Set<string>();

  for (const [compactKey, bucket] of compactBuckets.entries()) {
    if (bucket.length < 2) continue;

    const distinctValidGtins = new Set<string>();
    for (const doc of bucket) {
      const g = gtinByDocId.get(doc.id);
      if (g) distinctValidGtins.add(g);
    }

    // Conflito de GTINs válidos distintos -> NUNCA fundir via chave compacta
    if (distinctValidGtins.size > 1) {
      continue;
    }

    if (distinctValidGtins.size === 1) {
      // Anexa os registros sem GTIN do mesmo compactKey ao cluster do único GTIN válido
      const onlyGtin = Array.from(distinctValidGtins)[0]!;
      const targetCluster = gtinClusters.get(onlyGtin) ?? [];
      const existingIds = new Set(targetCluster.map((d) => d.id));
      for (const doc of bucket) {
        if (!gtinByDocId.get(doc.id) && !existingIds.has(doc.id) && !attachedNoGtinDocIds.has(doc.id)) {
          targetCluster.push(doc);
          existingIds.add(doc.id);
          attachedNoGtinDocIds.add(doc.id);
        }
      }
      gtinClusters.set(onlyGtin, targetCluster);
    } else {
      // Nenhum doc do bucket tem GTIN válido -> agrupa todos pelo compactKey
      const cleanBucket = bucket.filter((d) => !attachedNoGtinDocIds.has(d.id));
      if (cleanBucket.length >= 2) {
        for (const d of cleanBucket) attachedNoGtinDocIds.add(d.id);
        compactOnlyClusters.set(compactKey, cleanBucket);
      }
    }
  }

  // Passo 3: Monta plano de fusão e elege o vencedor para cada grupo com >= 2 registros
  const groups: DeduplicationGroupPlan[] = [];
  const winnerUpdates: Array<{ docId: string; patch: Record<string, unknown> }> = [];
  const absorbedToWinner = new Map<string, string>();
  const deleteCatalogDocIds: string[] = [];

  const processCluster = (
    key: string,
    matchType: 'gtin' | 'compact_description',
    clusterDocs: Array<Record<string, unknown> & { id: string }>,
  ) => {
    if (clusterDocs.length < 2) return;
    if (
      targetCatalogIdSet !== null &&
      !clusterDocs.some((doc) => targetCatalogIdSet.has(doc.id))
    ) {
      return;
    }

    const sorted = [...clusterDocs].sort(compareDuplicateWinnerPriority);
    const winner = sorted[0]!;
    const absorbedDocs = sorted.slice(1);

    const winnerPatch = buildMergedWinnerPatch({
      winner,
      absorbed: absorbedDocs,
      nowIso,
    });
    // Limpa eventuais store_aliases de balança iniciados em "2" em vencedores pesáveis
    if (isWeighableCatalogDoc(winner) && Array.isArray(winnerPatch.store_aliases)) {
      winnerPatch.store_aliases = (winnerPatch.store_aliases as string[]).filter((sa) => {
        const suffix = sa.includes('_') ? sa.slice(sa.lastIndexOf('_') + 1) : sa;
        return !isWeighableInternalBarcode(suffix);
      });
    }
    winnerUpdates.push({ docId: winner.id, patch: winnerPatch });

    for (const dup of absorbedDocs) {
      absorbedToWinner.set(dup.id, winner.id);
      deleteCatalogDocIds.push(dup.id);
    }

    groups.push({
      key,
      matchType,
      winnerId: winner.id,
      winnerDescription: getReadableDescription(winner),
      winnerGtin: extractStrictDeduplicationGtin(winner),
      absorbed: absorbedDocs.map((dup) => ({
        id: dup.id,
        description: getReadableDescription(dup),
        gtin: extractStrictDeduplicationGtin(dup),
      })),
    });
  };

  for (const [gtin, cluster] of gtinClusters.entries()) {
    processCluster(`gtin:${gtin}`, 'gtin', cluster);
  }
  for (const [compactKey, cluster] of compactOnlyClusters.entries()) {
    processCluster(`compact:${compactKey}`, 'compact_description', cluster);
  }

  groups.sort((a, b) => a.winnerDescription.localeCompare(b.winnerDescription, 'pt-BR'));

  let updatedDeparaRefs = 0;
  let updatedShoppingListRefs = 0;
  let updatedUserExpandedRefs = 0;
  const affectedUidSet = new Set<string>();

  if (absorbedToWinner.size > 0) {
    const [deparaDocs, shoppingListDocs, userExpandedDocs] = await Promise.all([
      store.listDeparaReferenceDocs(),
      store.listShoppingListReferenceDocs(),
      typeof store.listUserExpandedItemReferenceDocs === 'function'
        ? store.listUserExpandedItemReferenceDocs(params?.targetUids)
        : Promise.resolve([]),
    ]);

    const referenceUpdates: Array<{ docPath: string; patch: Record<string, unknown> }> = [];

    for (const refDoc of deparaDocs) {
      const patch = buildReferenceRewritePatch(refDoc.data, absorbedToWinner, nowIso);
      if (patch) {
        referenceUpdates.push({ docPath: refDoc.docPath, patch });
        updatedDeparaRefs += 1;
      }
    }

    for (const refDoc of shoppingListDocs) {
      const patch = buildReferenceRewritePatch(refDoc.data, absorbedToWinner, nowIso);
      if (patch) {
        referenceUpdates.push({ docPath: refDoc.docPath, patch });
        updatedShoppingListRefs += 1;
      }
    }

    for (const refDoc of userExpandedDocs) {
      const patch = buildReferenceRewritePatch(refDoc.data, absorbedToWinner, nowIso);
      if (patch) {
        referenceUpdates.push({ docPath: refDoc.docPath, patch });
        updatedUserExpandedRefs += 1;
        const uid =
          extractUidFromExpandedItemPath(refDoc.docPath) ??
          (typeof refDoc.data.uid === 'string' && refDoc.data.uid.trim().length > 0
            ? refDoc.data.uid.trim()
            : null);
        if (uid) affectedUidSet.add(uid);
      }
    }

    if (!dryRun) {
      await store.applyDeduplicationMutations({
        winnerUpdates,
        referenceUpdates,
        deleteCatalogDocIds,
      });
    }
  }

  const absorbedToWinnerObj: Record<string, string> = {};
  for (const [k, v] of absorbedToWinner.entries()) {
    absorbedToWinnerObj[k] = v;
  }

  return {
    ok: true,
    dryRun,
    totalScanned: docs.length,
    duplicateGroupsCount: groups.length,
    mergedCount: deleteCatalogDocIds.length,
    updatedDeparaRefs,
    updatedShoppingListRefs,
    updatedUserExpandedRefs,
    affectedUids: Array.from(affectedUidSet),
    winnerIds: Array.from(new Set(groups.map((g) => g.winnerId))),
    absorbedToWinner: absorbedToWinnerObj,
    groups,
  };
}
