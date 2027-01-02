import { FieldPath, type Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { isValidCanonicalProductTypeKey } from '../engines/canonicalTaxonomy.ts';
import {
  extractDeterministicOriginCountry,
  readCanonicalGlobalCatalogDoc,
} from '../engines/globalCatalogSchema.ts';
import { stripDiacritics, validateGs1Gtin } from '../engines/ingestion.ts';
import { invalidateQuoteCandidatesCache } from './quoteTaxonomyCandidatesService.ts';
import {
  GLOBAL_PRODUCTS_CATALOG_COLLECTION,
  STORE_CATEGORY_TREES_COLLECTION,
  type StoreAisleMappingEntry,
} from './storeCategoryTreeService.ts';
import {
  BROAD_FAMILY_GROUP_ONLY_SEGMENTS,
  extractTaxonomyGroupKey,
  normalizeStoreAislePath,
} from './storeAisleDeParaService.ts';
import {
  buildStoreCategoryTaxonomyMatcher,
  FIRESTORE_WRITE_BATCH_CHUNK,
  resolveMappedProductTypeKeyFromTaxonomy,
  STORE_SKU_INDEX_COLLECTION,
  type StoreCategoryTaxonomyMatcher,
  type StoreSkuIndexNetworkSlug,
  type TaxonomyCategoryMappingNode,
} from './storeEanIndexService.ts';
import { PRODUCT_TAXONOMY_COLLECTION } from './taxonomyCommercialEnricher.ts';
import { DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS } from '../engines/taxonomyBrandExceptions.ts';

import {
  getRegisteredNetworkSlugs,
  normalizeOptionalRetailNetworkSlug,
} from '../config/retailNetworks.ts';

/**
 * Redes cuja árvore de categorias na origem possui corredores ruidosos/corrompidos
 * (ex.: ofertas/suplementos misturados com hortifruti/mercearia).
 * Mantida exportada por retrocompatibilidade; use `isTrustedCategoryPathForNetwork`
 * para filtrar caminhos curados de alta precisão (ex.: folhas limpas do Natural da Terra).
 */
export const UNTRUSTED_CATEGORY_PATH_NETWORKS: ReadonlySet<StoreSkuIndexNetworkSlug> = new Set([
  'naturaldaterra',
]);

const NATURAL_DA_TERRA_TRUSTED_ROOT_SEGMENTS: ReadonlySet<string> = new Set([
  'hortifruti',
  'feira',
  'frutas',
  'legumes',
  'verduras',
  'ovos',
  'acougue',
  'carnes',
  'carnes aves e pescados',
  'aves',
  'peixaria',
  'pescados',
  'padaria',
  'padaria e confeitaria',
  'laticinios',
  'frios e laticinios',
  'laticinios e frios',
  'queijos',
  'frios',
  'bebidas',
  'adega',
  'limpeza',
  'higiene',
  'higiene e beleza',
  'pet',
  'petshop',
  'pet shop',
  'mercearia',
]);

const NATURAL_DA_TERRA_UNTRUSTED_SEGMENTS_PATTERN =
  /\b(?:suplemento|suplementos|oferta|ofertas|destaque|destaques|promocao|promocoes|combo|combos|kit|kits|sazonal|sazonais|lancamento|lancamentos|marca propria|marcas proprias|mundo saudavel|saudabilidade|selecao|especial|todos|diversos|outros)\b/i;

/**
 * Avalia se um `store_category_path` específico é confiável para uso nas Camadas 2 e 3.
 * - Para redes comuns (Mambo, Pão de Açúcar, Oba, Carrefour, etc.): todo caminho não-vazio é elegível.
 * - Para `naturaldaterra`: bloqueia corredores ruidosos/promocionais/misturados (`Suplementos`, `Ofertas`, etc.)
 *   e libera exclusivamente trilhas curadas de alta precisão com >= 2 segmentos dentro de departamentos limpos.
 */
export function isTrustedCategoryPathForNetwork(
  network: StoreSkuIndexNetworkSlug | null | undefined,
  rawPath: string | null | undefined,
): boolean {
  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) return false;
  if (!network || !UNTRUSTED_CATEGORY_PATH_NETWORKS.has(network)) return true;

  const normPath = normalizeStoreAislePath(rawPath);
  if (!normPath) return false;
  if (NATURAL_DA_TERRA_UNTRUSTED_SEGMENTS_PATTERN.test(normPath)) return false;

  const segments = normPath
    .split(' > ')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length < 2) return false;

  const root = segments[0]!;
  return NATURAL_DA_TERRA_TRUSTED_ROOT_SEGMENTS.has(root);
}

export function filterTrustedCategoryPathsForNetwork(
  network: StoreSkuIndexNetworkSlug | null | undefined,
  paths: ReadonlyArray<string>,
): string[] {
  if (!paths || paths.length === 0) return [];
  if (!network || !UNTRUSTED_CATEGORY_PATH_NETWORKS.has(network)) {
    return [...paths];
  }
  return paths.filter((p) => isTrustedCategoryPathForNetwork(network, p));
}

export type StoreSkuMappingSource =
  | 'catalog_gtin'
  | 'category_tree'
  | 'taxonomy_deterministic';

export interface BackfillCatalogSeedDoc {
  id: string;
  data: Record<string, unknown>;
}

export interface BackfillTaxonomySeedDoc {
  id: string;
  product_type_key: string;
  active?: boolean;
  quotable?: boolean;
  produto_generico?: string;
  product_type_label?: string;
  categoria_macro?: string;
  subcategoria?: string;
  culinary_form_class?: string | null;
  allowed_measure_families?: ReadonlyArray<'mass' | 'volume' | 'unit'> | null;
  search_aliases?: string[];
  keywords?: string[];
  positive_keywords?: string[];
  synonyms?: string[];
  negative_keywords?: string[];
  excluded_terms?: string[];
  mapped_store_categories?: Partial<Record<string, ReadonlyArray<string>>> | null;
}

export interface BackfillStoreCategoryTreeNode {
  id: string;
  name: string;
  slug?: string;
  level?: number;
  path: string;
  mapped_product_type_key?: string | null;
  product_type_key?: string | null;
  manual_override?: boolean;
  children?: BackfillStoreCategoryTreeNode[];
}

export interface BackfillStoreCategoryTreeSeedDoc {
  id: string;
  rede_slug: string;
  tree?: BackfillStoreCategoryTreeNode[];
  paths?: string[];
  aisle_mappings?: Record<string, StoreAisleMappingEntry>;
  mappings?: Record<string, unknown>;
  category_mappings?: Record<string, unknown>;
}

export interface BackfillStoreSkuDocSnapshot {
  id: string;
  data: Record<string, unknown>;
}

export interface StoreSkuBackfillWriteOp {
  docId: string;
  mapped_product_type_key: string | null;
  mapping_source: StoreSkuMappingSource | null;
  origin_country?: string | null;
  updated_at: string;
}

export interface StoreSkuBackfillListOptions {
  networks?: ReadonlyArray<StoreSkuIndexNetworkSlug>;
  onlyUnmapped?: boolean;
  startAfterDocId?: string | null;
  maxDocs?: number;
}

export interface StoreSkuTaxonomyBackfillStore {
  listActiveTaxonomyDocs(): Promise<BackfillTaxonomySeedDoc[]>;
  listCatalogDocs(): Promise<BackfillCatalogSeedDoc[]>;
  listStoreCategoryTreeDocs(): Promise<BackfillStoreCategoryTreeSeedDoc[]>;
  listStoreSkuDocs(options?: StoreSkuBackfillListOptions): Promise<BackfillStoreSkuDocSnapshot[]>;
  commitBackfillWrites(
    ops: ReadonlyArray<StoreSkuBackfillWriteOp>,
    batchSize?: number,
  ): Promise<{ writtenDocs: number; writtenBatches: number }>;
}

export interface StoreSkuLayer1And2Resolution {
  mapped_product_type_key: string;
  mapping_source: 'catalog_gtin' | 'category_tree';
}

export interface StoreSkuAllLayersResolution {
  mapped_product_type_key: string;
  mapping_source: StoreSkuMappingSource;
  confidence?: number;
}

export interface UncoveredAisleSummary {
  network: string;
  aisle: string;
  count: number;
}

export interface UncoveredTermSummary {
  term: string;
  count: number;
}

export interface BackfillNetworkBreakdown {
  total: number;
  mapped_before: number;
  mapped_after: number;
  coverage_before_pct: number;
  coverage_after_pct: number;
  newly_mapped: number;
  moved: number;
  unmapped: number;
}

export interface BackfillReclassificationSample {
  docId: string;
  network: string;
  store_product_name: string;
  from_key: string | null;
  to_key: string | null;
  mapping_source: StoreSkuMappingSource | null;
}

export interface BackfillManualOverrideReportEntry {
  docId: string;
  network: string;
  store_product_name: string;
  from_key: string | null;
  to_key: string | null;
  action: 'reclassified' | 'cleared_to_null';
}

export interface StoreSkuTaxonomyBackfillOptions {
  dryRun?: boolean;
  reverifyExisting?: boolean;
  /** Quando true, consulta apenas SKUs pendentes (`mapped_product_type_key == null`), evitando varredura da coleção inteira */
  onlyUnmapped?: boolean;
  /** Cursor persistido (`__name__`) para retomar paginação sem recomeçar do início */
  startAfterDocId?: string | null;
  /** Teto explícito de documentos lidos por execução (evita loops ilimitados em ticks do scheduler) */
  maxDocs?: number;
  batchSize?: number;
  networks?: ReadonlyArray<StoreSkuIndexNetworkSlug>;
  nowIso?: string;
}

export interface StoreSkuTaxonomyBackfillResult {
  dryRun: boolean;
  reverify_existing: boolean;
  total_scanned: number;
  already_mapped: number;
  skipped_manual_override: number;
  eligible_unmapped: number;
  filled_total: number;
  moved_count: number;
  unmapped_count: number;
  filled_by_layer: {
    layer1_catalog_gtin: number;
    layer2_category_tree: number;
    layer3_taxonomy_deterministic: number;
  };
  still_unmapped: number;
  coverage_before_pct: number;
  estimated_coverage_after_pct: number;
  written_docs: number;
  written_batches: number;
  next_cursor_doc_id?: string | null;
  has_more?: boolean;
  by_network: Record<string, BackfillNetworkBreakdown>;
  reclassified_manual_overrides: BackfillManualOverrideReportEntry[];
  moved_samples: BackfillReclassificationSample[];
  unmapped_samples: BackfillReclassificationSample[];
  uncovered_top_aisles: UncoveredAisleSummary[];
  uncovered_top_terms: UncoveredTermSummary[];
}

function getRegisteredNetworkSet(): Set<string> {
  return new Set(getRegisteredNetworkSlugs());
}

const PT_STOPWORDS: ReadonlySet<string> = new Set([
  'a',
  'ao',
  'aos',
  'as',
  'com',
  'da',
  'das',
  'de',
  'do',
  'dos',
  'e',
  'em',
  'na',
  'nas',
  'no',
  'nos',
  'o',
  'os',
  'ou',
  'para',
  'por',
  'pra',
  'sem',
  'tipo',
  'un',
  'und',
  'unidade',
  'unidades',
  'pacote',
  'pct',
  'caixa',
  'cx',
  'garrafa',
  'lata',
  'pote',
  'vidro',
  'pet',
  'sache',
  'refil',
  'kit',
  'pack',
  'combo',
  'promo',
  'promocao',
  'oferta',
  'especial',
  'tradicional',
  'original',
  'classico',
  'premium',
  'selecao',
  'extra',
  'fino',
  'novo',
  'nova',
  'leve',
  'pague',
  'gr',
  'g',
  'kg',
  'ml',
  'l',
  'lt',
  'litro',
  'litros',
  'cm',
  'mm',
]);

const GENERIC_AISLE_STOPWORDS: ReadonlySet<string> = new Set([
  'todos',
  'produtos',
  'geral',
  'outros',
  'outras',
  'diversos',
  'ofertas',
  'destaques',
  'home',
  'inicio',
  'departamento',
  'categoria',
  'supermercado',
  'mercado',
]);

const MIN_LAYER3_CONFIDENCE_SCORE = 8.5;
const MIN_LAYER3_MARGIN = 1.5;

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

function readStrArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push(item.trim());
    } else if (typeof item === 'number' && Number.isFinite(item)) {
      out.push(String(Math.trunc(item)));
    }
  }
  return out;
}

function normalizeAsciiLower(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function singularizePtToken(token: string): string {
  if (token.length < 4) return token;
  if (token.endsWith('oes') && token.length >= 5) return `${token.slice(0, -3)}ao`;
  if (token.endsWith('aes') && token.length >= 5) return `${token.slice(0, -3)}ao`;
  if (token.endsWith('is') && token.length >= 5 && !token.endsWith('ais')) return token;
  if (token.endsWith('es') && token.length >= 5 && /(r|z|n|l)es$/.test(token)) {
    return token.slice(0, -2);
  }
  if (token.endsWith('s') && !token.endsWith('ss') && !token.endsWith('us') && !token.endsWith('is')) {
    return token.slice(0, -1);
  }
  return token;
}

function tokenizeMeaningful(raw: string, excludeStopwords = true): string[] {
  const norm = normalizeAsciiLower(raw);
  if (!norm) return [];
  const rawTokens = norm.split(' ');
  const out: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length < 2) continue;
    if (/^\d+$/.test(tok)) continue;
    if (/^\d+(g|gr|kg|ml|l|lt|un|und|cm|mm)$/.test(tok)) continue;
    const sing = singularizePtToken(tok);
    if (excludeStopwords && (PT_STOPWORDS.has(tok) || PT_STOPWORDS.has(sing))) {
      continue;
    }
    out.push(sing);
  }
  return out;
}

function normalizePhraseWithSingular(raw: string): {
  exactNorm: string;
  singularNorm: string;
  meaningfulTokens: string[];
} {
  const exactNorm = normalizeAsciiLower(raw);
  if (!exactNorm) {
    return { exactNorm: '', singularNorm: '', meaningfulTokens: [] };
  }
  const singularTokens = exactNorm.split(' ').map((t) => singularizePtToken(t));
  const singularNorm = singularTokens.join(' ');
  const meaningfulTokens = tokenizeMeaningful(raw, true);
  return { exactNorm, singularNorm, meaningfulTokens };
}

function normalizeNetworkSlug(raw: unknown, docId?: string): StoreSkuIndexNetworkSlug | null {
  let candidate = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!candidate && docId && docId.includes('__')) {
    candidate = docId.slice(0, docId.indexOf('__')).trim().toLowerCase();
  }
  if (!candidate) return null;
  const resolved = normalizeOptionalRetailNetworkSlug(candidate);
  if (resolved) return resolved;
  return getRegisteredNetworkSet().has(candidate) ? candidate : null;
}

function normalizeCategoryDelimiterPath(raw: string): string {
  return normalizeStoreAislePath(raw);
}

function validateTaxonomyKey(
  rawKey: unknown,
  activeTaxonomyKeys: ReadonlySet<string>,
): string | null {
  if (typeof rawKey !== 'string') return null;
  const clean = rawKey.trim().toLowerCase();
  if (!clean || !isValidCanonicalProductTypeKey(clean)) return null;
  return activeTaxonomyKeys.has(clean) ? clean : null;
}

function buildValidTaxonomyKeySet(
  taxonomyDocs: ReadonlyArray<BackfillTaxonomySeedDoc>,
): Set<string> {
  const set = new Set<string>();
  for (const doc of taxonomyDocs) {
    if (doc.active === false || doc.quotable === false) continue;
    const key = (doc.product_type_key || doc.id || '').trim().toLowerCase();
    if (key && isValidCanonicalProductTypeKey(key)) {
      set.add(key);
    }
  }
  return set;
}

/**
 * Índice em memória da Camada 1: `gtin -> product_type_key` extraído de `global_products_catalog`.
 */
export interface CatalogGtinTaxonomyIndex {
  readonly exactByGtin: ReadonlyMap<string, string>;
  readonly byTrimmedGtin: ReadonlyMap<string, string>;
  readonly manualOverrideGtins: ReadonlySet<string>;
}

export function buildCatalogGtinTaxonomyIndex(
  catalogDocs: ReadonlyArray<BackfillCatalogSeedDoc>,
  activeTaxonomyKeys: ReadonlySet<string>,
): CatalogGtinTaxonomyIndex {
  const exactByGtin = new Map<string, string>();
  const manualOverrideGtins = new Set<string>();
  const trimmedCandidates = new Map<string, Set<string>>();

  for (const doc of catalogDocs) {
    const read = readCanonicalGlobalCatalogDoc(doc.data, doc.id);
    const validPtk = validateTaxonomyKey(read.product_type_key, activeTaxonomyKeys);
    if (!validPtk) continue;

    const validGtin = read.gtin ? validateGs1Gtin(read.gtin).gtin_valido : null;
    if (!validGtin) continue;

    if (!exactByGtin.has(validGtin) || read.manual_override) {
      exactByGtin.set(validGtin, validPtk);
      if (read.manual_override) {
        manualOverrideGtins.add(validGtin);
      }
    }

    const trimmed = validGtin.replace(/^0+/, '');
    if (trimmed.length >= 8 && trimmed !== validGtin) {
      const set = trimmedCandidates.get(trimmed) ?? new Set<string>();
      set.add(validPtk);
      trimmedCandidates.set(trimmed, set);
    }
  }

  const byTrimmedGtin = new Map<string, string>();
  for (const [trimmed, set] of trimmedCandidates.entries()) {
    if (set.size === 1) {
      byTrimmedGtin.set(trimmed, Array.from(set)[0]!);
    }
  }

  return { exactByGtin, byTrimmedGtin, manualOverrideGtins };
}

interface TreeNodeMappingEntry {
  readonly id: string;
  readonly path: string;
  readonly normalizedPath: string;
  readonly slug: string;
  readonly nameNorm: string;
  readonly mappedKey: string | null;
  readonly manualOverride: boolean;
}

interface TreeGroupMappingEntry {
  readonly groupKey: string;
  readonly categoriaMacro: string | null;
  readonly manualOverride: boolean;
}

interface NetworkCategoryTreeIndex {
  readonly byId: ReadonlyMap<string, TreeNodeMappingEntry>;
  readonly byNormalizedPath: ReadonlyMap<string, TreeNodeMappingEntry>;
  readonly bySlug: ReadonlyMap<string, TreeNodeMappingEntry>;
  readonly byLeafName: ReadonlyMap<string, ReadonlyArray<TreeNodeMappingEntry>>;
  readonly groupByNormalizedPath: ReadonlyMap<string, TreeGroupMappingEntry>;
  readonly allEntries: ReadonlyArray<TreeNodeMappingEntry>;
}

/**
 * Índice em memória da Camada 2: `store_category_trees` (4 redes) + `product_taxonomy.mapped_store_categories`,
 * respeitando `manual_override` da árvore.
 */
export interface StoreCategoryTreeDeParaIndex {
  readonly byNetwork: ReadonlyMap<StoreSkuIndexNetworkSlug, NetworkCategoryTreeIndex>;
  readonly taxonomyMatcher: StoreCategoryTaxonomyMatcher;
  /** Mapa consolidado `${network}::${normalizedPath}` -> conjunto de `product_type_key` ativos (para regra estrita 1:1) */
  readonly candidateKeysByNetPath: ReadonlyMap<string, ReadonlyArray<string>>;
}

function extractNodeMappingFields(
  rawObj: Record<string, unknown>,
  activeTaxonomyKeys: ReadonlySet<string>,
): { mappedKey: string | null; manualOverride: boolean } {
  const manualOverride = rawObj.manual_override === true;
  const rawKey = rawObj.mapped_product_type_key ?? rawObj.product_type_key ?? null;
  const mappedKey = validateTaxonomyKey(rawKey, activeTaxonomyKeys);
  return { mappedKey, manualOverride };
}

export function buildStoreCategoryTreeDeParaIndex(
  treeDocs: ReadonlyArray<BackfillStoreCategoryTreeSeedDoc>,
  taxonomyDocs: ReadonlyArray<BackfillTaxonomySeedDoc>,
  activeTaxonomyKeys: ReadonlySet<string>,
): StoreCategoryTreeDeParaIndex {
  const taxonomyMappingNodes: TaxonomyCategoryMappingNode[] = taxonomyDocs
    .filter((doc) => doc.active !== false)
    .map((doc) => ({
      product_type_key: (doc.product_type_key || doc.id).trim().toLowerCase(),
      active: doc.active !== false,
      mapped_store_categories: doc.mapped_store_categories ?? null,
    }));

  const taxonomyMatcher = buildStoreCategoryTaxonomyMatcher(taxonomyMappingNodes);
  const byNetwork = new Map<StoreSkuIndexNetworkSlug, NetworkCategoryTreeIndex>();

  for (const treeDoc of treeDocs) {
    const net = normalizeNetworkSlug(treeDoc.rede_slug || treeDoc.id);
    if (!net) continue;

    const byId = new Map<string, TreeNodeMappingEntry>();
    const byNormalizedPath = new Map<string, TreeNodeMappingEntry>();
    const bySlug = new Map<string, TreeNodeMappingEntry>();
    const byLeafNameMut = new Map<string, TreeNodeMappingEntry[]>();
    const groupByNormalizedPath = new Map<string, TreeGroupMappingEntry>();
    const allEntries: TreeNodeMappingEntry[] = [];

    const registerEntry = (entry: TreeNodeMappingEntry) => {
      allEntries.push(entry);
      if (entry.id) {
        const prev = byId.get(entry.id);
        if (!prev || entry.manualOverride || (!prev.mappedKey && entry.mappedKey)) {
          byId.set(entry.id, entry);
        }
      }
      if (entry.normalizedPath) {
        const prev = byNormalizedPath.get(entry.normalizedPath);
        if (!prev || entry.manualOverride || (!prev.mappedKey && entry.mappedKey)) {
          byNormalizedPath.set(entry.normalizedPath, entry);
        }
      }
      if (entry.slug) {
        const prev = bySlug.get(entry.slug);
        if (!prev || entry.manualOverride || (!prev.mappedKey && entry.mappedKey)) {
          bySlug.set(entry.slug, entry);
        }
      }
      if (entry.nameNorm) {
        const list = byLeafNameMut.get(entry.nameNorm) ?? [];
        list.push(entry);
        byLeafNameMut.set(entry.nameNorm, list);
      }
    };

    const walk = (nodes: ReadonlyArray<BackfillStoreCategoryTreeNode> | undefined, parentPath = '') => {
      if (!Array.isArray(nodes)) return;
      for (const rawNode of nodes) {
        if (!rawNode || typeof rawNode !== 'object') continue;
        const rawRec = rawNode as unknown as Record<string, unknown>;
        const name = typeof rawNode.name === 'string' ? rawNode.name.trim() : '';
        const path =
          typeof rawNode.path === 'string' && rawNode.path.trim().length > 0
            ? rawNode.path.trim()
            : parentPath && name
              ? `${parentPath} > ${name}`
              : name;
        const normalizedPath = normalizeCategoryDelimiterPath(path);
        const id = rawNode.id !== undefined && rawNode.id !== null ? String(rawNode.id).trim() : '';
        const slug =
          typeof rawNode.slug === 'string' && rawNode.slug.trim().length > 0
            ? normalizeAsciiLower(rawNode.slug)
            : normalizeAsciiLower(name);
        const nameNorm = normalizeAsciiLower(name);
        const { mappedKey, manualOverride } = extractNodeMappingFields(rawRec, activeTaxonomyKeys);

        if (normalizedPath || id || slug) {
          registerEntry({
            id,
            path,
            normalizedPath,
            slug,
            nameNorm,
            mappedKey,
            manualOverride,
          });
        }
        if (Array.isArray(rawNode.children) && rawNode.children.length > 0) {
          walk(rawNode.children, path);
        }
      }
    };

    walk(treeDoc.tree);

    // Suporta também mapas opcionais de categoria salvos diretamente no doc de `store_category_trees`
    const rawMaps = [treeDoc.mappings, treeDoc.category_mappings];
    for (const rawMap of rawMaps) {
      if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) continue;
      for (const [rawPathOrId, rawVal] of Object.entries(rawMap)) {
        const normKeyPath = normalizeCategoryDelimiterPath(rawPathOrId);
        let mappedKey: string | null = null;
        let manualOverride = false;
        if (typeof rawVal === 'string') {
          mappedKey = validateTaxonomyKey(rawVal, activeTaxonomyKeys);
        } else if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
          const extracted = extractNodeMappingFields(
            rawVal as Record<string, unknown>,
            activeTaxonomyKeys,
          );
          mappedKey = extracted.mappedKey;
          manualOverride = extracted.manualOverride;
        }
        if (mappedKey || manualOverride) {
          const leafSeg = normKeyPath.split(' > ').pop() ?? '';
          registerEntry({
            id: /^\d+$/.test(rawPathOrId.trim()) ? rawPathOrId.trim() : '',
            path: rawPathOrId.trim(),
            normalizedPath: normKeyPath,
            slug: normalizeAsciiLower(leafSeg),
            nameNorm: normalizeAsciiLower(leafSeg),
            mappedKey,
            manualOverride,
          });
        }
      }
    }

    // Suporta `aisle_mappings` canônico em dois níveis (`leaf` e `group`) gravado em `store_category_trees`
    if (
      treeDoc.aisle_mappings &&
      typeof treeDoc.aisle_mappings === 'object' &&
      !Array.isArray(treeDoc.aisle_mappings)
    ) {
      for (const [rawKey, entry] of Object.entries(treeDoc.aisle_mappings)) {
        if (!entry || typeof entry !== 'object') continue;
        const normKeyPath = normalizeCategoryDelimiterPath(
          entry.normalized_path || entry.raw_path || rawKey,
        );
        if (!normKeyPath) continue;
        const manualOverride = entry.manual_override === true;
        const mappedKey =
          entry.level === 'leaf'
            ? validateTaxonomyKey(entry.mapped_product_type_key, activeTaxonomyKeys)
            : null;
        const groupKey =
          (typeof entry.mapped_group_key === 'string' && entry.mapped_group_key.trim().toLowerCase()) ||
          (mappedKey ? extractTaxonomyGroupKey(mappedKey) : null);

        if (mappedKey || (manualOverride && entry.level === 'leaf')) {
          const leafSeg = normKeyPath.split(' > ').pop() ?? '';
          registerEntry({
            id: '',
            path: entry.raw_path || rawKey,
            normalizedPath: normKeyPath,
            slug: normalizeAsciiLower(leafSeg),
            nameNorm: normalizeAsciiLower(leafSeg),
            mappedKey,
            manualOverride,
          });
        }

        if (groupKey) {
          const prevGroup = groupByNormalizedPath.get(normKeyPath);
          if (!prevGroup || manualOverride) {
            groupByNormalizedPath.set(normKeyPath, {
              groupKey,
              categoriaMacro:
                typeof entry.mapped_categoria_macro === 'string' && entry.mapped_categoria_macro.trim()
                  ? entry.mapped_categoria_macro.trim()
                  : null,
              manualOverride,
            });
          }
        }
      }
    }

    byNetwork.set(net, {
      byId,
      byNormalizedPath,
      bySlug,
      byLeafName: byLeafNameMut,
      groupByNormalizedPath,
      allEntries,
    });
  }

  // Consolida todos os candidatos ativos por `${network}::${normalizedPath}` (árvore + mapped_store_categories)
  // para enforçar a regra estrita 1:1 da Camada 2 e passar corredores compartilhados (>=2 nós) como filtro à Camada 3
  const candidateSetsByNetPath = new Map<string, Set<string>>();
  const addCandidatePathKey = (
    net: StoreSkuIndexNetworkSlug,
    rawNormPath: string,
    ptk: string,
  ) => {
    const normPath = normalizeCategoryDelimiterPath(rawNormPath);
    if (!normPath || !activeTaxonomyKeys.has(ptk)) return;
    const mapKey = `${net}::${normPath}`;
    const set = candidateSetsByNetPath.get(mapKey) ?? new Set<string>();
    set.add(ptk);
    candidateSetsByNetPath.set(mapKey, set);
  };

  for (const [netPath, keys] of taxonomyMatcher.exactByNetPath.entries()) {
    const sepIdx = netPath.indexOf('::');
    if (sepIdx <= 0) continue;
    const net = normalizeNetworkSlug(netPath.slice(0, sepIdx));
    const pathPart = netPath.slice(sepIdx + 2);
    if (!net || !pathPart) continue;
    for (const k of keys) {
      addCandidatePathKey(net, pathPart, k);
    }
  }

  for (const [net, netIndex] of byNetwork.entries()) {
    for (const entry of netIndex.allEntries) {
      if (entry.normalizedPath && entry.mappedKey) {
        addCandidatePathKey(net, entry.normalizedPath, entry.mappedKey);
      }
    }
  }

  const candidateKeysByNetPath = new Map<string, ReadonlyArray<string>>();
  for (const [k, set] of candidateSetsByNetPath.entries()) {
    candidateKeysByNetPath.set(k, Array.from(set).sort());
  }

  return { byNetwork, taxonomyMatcher, candidateKeysByNetPath };
}

interface CompiledPhrase {
  readonly exactNorm: string;
  readonly singularNorm: string;
  readonly tokens: ReadonlyArray<string>;
  readonly weight: number;
}

interface CompiledTaxonomyNodeProfile {
  readonly productTypeKey: string;
  readonly groupKey: string | null;
  readonly culinaryFormClass: string | null;
  readonly allowedMeasureFamilies: ReadonlySet<'mass' | 'volume' | 'unit'>;
  readonly phrases: ReadonlyArray<CompiledPhrase>;
  readonly phraseTokens: ReadonlySet<string>;
  readonly profileHeadTokens: ReadonlySet<string>;
  readonly negativePhrases: ReadonlyArray<string>;
  readonly distinctiveTokens: ReadonlySet<string>;
  readonly allProfileTokens: ReadonlySet<string>;
  readonly macroTokens: ReadonlySet<string>;
  readonly subcategoriaTokens: ReadonlySet<string>;
  readonly aisleTokensByNetwork: ReadonlyMap<StoreSkuIndexNetworkSlug, ReadonlySet<string>>;
  readonly allAisleTokens: ReadonlySet<string>;
  readonly isNonFoodMacro: boolean;
  readonly proteinSpecies: ProteinSpecies | null;
}

export interface DeterministicTaxonomyClassifier {
  readonly activeTaxonomyKeys: ReadonlySet<string>;
  readonly profiles: ReadonlyArray<CompiledTaxonomyNodeProfile>;
  readonly profileByKey: ReadonlyMap<string, CompiledTaxonomyNodeProfile>;
  readonly knownProductHeadNouns: ReadonlySet<string>;
}

const GENERIC_GROUP_HEAD_TOKENS: ReadonlySet<string> = new Set([
  'molho',
  'carne',
  'corte',
  'pasta',
  'pate',
  'creme',
  'detergente',
  'cerveja',
  'vinho',
  'queijo',
  'cha',
  'cafe',
  'sabao',
  'peixe',
  'pescado',
  'fruta',
  'legume',
  'verdura',
  'pao',
  'biscoito',
  'limpador',
  'bebida',
  'suco',
  'agua',
  'leite',
  'iogurte',
  'tempero',
  'conserva',
]);

const NON_FOOD_MACRO_HINT_TOKENS = new Set([
  'limpeza',
  'lavanderia',
  'higiene',
  'beleza',
  'perfumaria',
  'bebe',
  'infantil',
  'fralda',
  'pet',
  'petshop',
  'racao',
  'cao',
  'cachorro',
  'gato',
  'casa',
  'utilidade',
  'descartavel',
  'bazar',
]);

function isNonFoodText(raw: string): boolean {
  const tokens = tokenizeMeaningful(raw, false);
  return tokens.some((t) => NON_FOOD_MACRO_HINT_TOKENS.has(t));
}

export function buildDeterministicTaxonomyClassifier(
  taxonomyDocs: ReadonlyArray<BackfillTaxonomySeedDoc>,
  activeTaxonomyKeys: ReadonlySet<string>,
): DeterministicTaxonomyClassifier {
  const profiles: CompiledTaxonomyNodeProfile[] = [];
  const profileByKey = new Map<string, CompiledTaxonomyNodeProfile>();

  for (const doc of taxonomyDocs) {
    if (doc.active === false || doc.quotable === false) continue;
    const key = validateTaxonomyKey(doc.product_type_key || doc.id, activeTaxonomyKeys);
    if (!key || profileByKey.has(key)) continue;

    const phrases: CompiledPhrase[] = [];
    const seenPhrase = new Set<string>();

    const addPhrase = (raw: string | undefined | null, weight: number) => {
      if (!raw || typeof raw !== 'string') return;
      const { exactNorm, singularNorm, meaningfulTokens } = normalizePhraseWithSingular(raw);
      if (!singularNorm || meaningfulTokens.length === 0) return;
      if (meaningfulTokens.length === 1 && meaningfulTokens[0]!.length < 3) return;
      if (seenPhrase.has(singularNorm)) return;
      seenPhrase.add(singularNorm);
      phrases.push({
        exactNorm,
        singularNorm,
        tokens: meaningfulTokens,
        weight,
      });
    };

    addPhrase(doc.produto_generico, 1.0);
    addPhrase(doc.product_type_label, 0.98);

    const suffix = key.includes('__') ? key.split('__').slice(1).join(' ').replace(/_/g, ' ') : '';
    addPhrase(suffix, 0.95);

    for (const alias of doc.search_aliases ?? []) addPhrase(alias, 0.92);
    for (const kw of doc.keywords ?? []) addPhrase(kw, 0.92);
    for (const pkw of doc.positive_keywords ?? []) addPhrase(pkw, 0.92);
    for (const syn of doc.synonyms ?? []) addPhrase(syn, 0.9);

    if (phrases.length === 0) continue;

    const negativeSet = new Set<string>();
    for (const neg of [...(doc.negative_keywords ?? []), ...(doc.excluded_terms ?? [])]) {
      const normNeg = normalizePhraseWithSingular(neg).singularNorm;
      if (normNeg && normNeg.length >= 2) {
        negativeSet.add(normNeg);
      }
    }

    const macroTokens = new Set<string>(tokenizeMeaningful(doc.categoria_macro ?? '', true));
    const subcategoriaTokens = new Set<string>(tokenizeMeaningful(doc.subcategoria ?? '', true));
    const aisleTokensByNetwork = new Map<StoreSkuIndexNetworkSlug, Set<string>>();
    const allAisleTokens = new Set<string>([...macroTokens, ...subcategoriaTokens]);

    if (doc.mapped_store_categories && typeof doc.mapped_store_categories === 'object') {
      for (const [rawNet, rawPaths] of Object.entries(doc.mapped_store_categories)) {
        const net = normalizeNetworkSlug(rawNet);
        if (!Array.isArray(rawPaths)) continue;
        const netSet = net ? (aisleTokensByNetwork.get(net) ?? new Set<string>()) : null;
        for (const p of rawPaths) {
          if (typeof p !== 'string') continue;
          for (const tok of tokenizeMeaningful(p, true)) {
            if (GENERIC_AISLE_STOPWORDS.has(tok)) continue;
            allAisleTokens.add(tok);
            netSet?.add(tok);
          }
        }
        if (net && netSet && netSet.size > 0) {
          aisleTokensByNetwork.set(net, netSet);
        }
      }
    }

    const isNonFoodMacro = isNonFoodText(`${doc.categoria_macro ?? ''} ${doc.subcategoria ?? ''}`);

    const culinaryFormClass =
      typeof doc.culinary_form_class === 'string' && doc.culinary_form_class.trim()
        ? doc.culinary_form_class.trim().toLowerCase()
        : null;
    const allowedMeasureFamilies = new Set<'mass' | 'volume' | 'unit'>();
    if (Array.isArray(doc.allowed_measure_families)) {
      for (const fam of doc.allowed_measure_families) {
        if (fam === 'mass' || fam === 'volume' || fam === 'unit') {
          allowedMeasureFamilies.add(fam);
        }
      }
    }
    if (allowedMeasureFamilies.size === 0 && culinaryFormClass === 'liquid_rtd') {
      allowedMeasureFamilies.add('volume');
    }

    const phraseTokens = new Set<string>();
    const profileHeadTokens = new Set<string>();
    const allProfileTokens = new Set<string>([...subcategoriaTokens]);
    const distinctiveTokens = new Set<string>();
    for (const ph of phrases) {
      const phHead = ph.tokens.find(
        (tok) => !CONTAINER_OR_CUT_HEAD_WORDS.has(tok) && !LEADING_NON_HEAD_ADJECTIVES.has(tok),
      );
      if (phHead) profileHeadTokens.add(phHead);
      for (const tok of ph.tokens) {
        phraseTokens.add(tok);
        allProfileTokens.add(tok);
        if (!GENERIC_GROUP_HEAD_TOKENS.has(tok) && !macroTokens.has(tok)) {
          distinctiveTokens.add(tok);
        }
      }
    }
    if (distinctiveTokens.size === 0) {
      for (const ph of phrases) {
        for (const tok of ph.tokens) distinctiveTokens.add(tok);
      }
    }

    const groupKey = extractTaxonomyGroupKey(key);
    const compiledProfile: CompiledTaxonomyNodeProfile = {
      productTypeKey: key,
      groupKey,
      culinaryFormClass,
      allowedMeasureFamilies,
      phrases,
      phraseTokens,
      profileHeadTokens,
      negativePhrases: Array.from(negativeSet),
      distinctiveTokens,
      allProfileTokens,
      macroTokens,
      subcategoriaTokens,
      aisleTokensByNetwork,
      allAisleTokens,
      isNonFoodMacro,
      proteinSpecies: inferProfileProteinSpecies(key, groupKey, doc.subcategoria),
    };
    profiles.push(compiledProfile);
    profileByKey.set(key, compiledProfile);
  }

  const knownProductHeadNouns = new Set<string>(STRUCTURAL_PRODUCT_HEAD_NOUNS);
  for (const prof of profiles) {
    for (const ph of prof.phrases) {
      if (ph.weight < 0.95) continue;
      const headTok = ph.tokens[0];
      if (
        headTok &&
        headTok.length >= 3 &&
        !CONTAINER_OR_CUT_HEAD_WORDS.has(headTok) &&
        !LEADING_NON_HEAD_ADJECTIVES.has(headTok)
      ) {
        knownProductHeadNouns.add(headTok);
      }
    }
  }

  return { activeTaxonomyKeys, profiles, profileByKey, knownProductHeadNouns };
}

function containsWholePhrase(haystackPadded: string, phrase: string): boolean {
  return phrase.length > 0 && haystackPadded.includes(` ${phrase} `);
}

function extractSkuCategorySignals(doc: Record<string, unknown>): {
  candidatePaths: string[];
  candidateCategoryIds: string[];
  primaryAisleLabel: string;
} {
  const candidatePaths: string[] = [];
  const seenPaths = new Set<string>();

  const pushPath = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const norm = normalizeCategoryDelimiterPath(clean);
    if (!norm || seenPaths.has(norm)) return;
    seenPaths.add(norm);
    candidatePaths.push(clean);
  };

  const storeCategoryPath = readStr(doc, ['store_category_path', 'category_path']);
  if (storeCategoryPath) pushPath(storeCategoryPath);

  const dept = readStr(doc, ['department', 'departamento']);
  const cat = readStr(doc, ['category', 'categoria']);
  const subcat = readStr(doc, ['subcategory', 'subcategoria']);
  const composed = [dept, cat, subcat].filter(Boolean).join(' > ');
  if (composed) pushPath(composed);
  if (cat) pushPath(cat);
  if (dept) pushPath(dept);

  if (Array.isArray(doc.categories)) {
    for (const c of doc.categories) {
      if (typeof c === 'string') pushPath(c);
    }
  }

  const candidateCategoryIds: string[] = [];
  const seenIds = new Set<string>();
  const pushId = (raw: string) => {
    const clean = raw.trim().replace(/^\/+|\/+$/g, '');
    if (!clean) return;
    if (clean.includes('/')) {
      // VTEX categoryId path ex.: "/10/24/108/" -> testa do mais específico (108) ao mais geral
      const parts = clean
        .split('/')
        .map((p) => p.trim())
        .filter(Boolean)
        .reverse();
      for (const p of parts) {
        if (!seenIds.has(p)) {
          seenIds.add(p);
          candidateCategoryIds.push(p);
        }
      }
      return;
    }
    if (!seenIds.has(clean)) {
      seenIds.add(clean);
      candidateCategoryIds.push(clean);
    }
  };

  for (const id of readStrArray(doc.category_ids)) pushId(id);
  for (const id of readStrArray(doc.categoryIds)) pushId(id);
  const singleCatId = readStr(doc, ['category_id', 'categoryId']);
  if (singleCatId) pushId(singleCatId);

  const primaryAisleLabel = storeCategoryPath || composed || cat || dept || '(sem corredor)';
  return { candidatePaths, candidateCategoryIds, primaryAisleLabel };
}

/**
 * Resolvedor reutilizável de Camadas 1 e 2 (`catalog_gtin` > `category_tree`) para uso tanto
 * no Backfill quanto nos jobs recorrentes de ingestão/atualização de `store_sku_index`.
 */
export interface StoreSkuLayer2GroupScope {
  group_key: string;
  categoria_macro: string | null;
}

export interface StoreSkuLayer1And2Resolver {
  readonly activeTaxonomyKeys: ReadonlySet<string>;
  readonly catalogGtinIndex: CatalogGtinTaxonomyIndex;
  readonly categoryTreeIndex: StoreCategoryTreeDeParaIndex;
  readonly layer3Classifier: DeterministicTaxonomyClassifier;
  resolveLayers1And2(params: {
    network: StoreSkuIndexNetworkSlug;
    gtin?: unknown;
    store_category_path?: unknown;
    category_ids?: unknown;
    category_id?: unknown;
    department?: unknown;
    category?: unknown;
    subcategory?: unknown;
    categories?: unknown;
  }): StoreSkuLayer1And2Resolution | null;
  resolveLayer2GroupScope(params: {
    network: StoreSkuIndexNetworkSlug;
    store_category_path?: unknown;
    category_ids?: unknown;
    category_id?: unknown;
    department?: unknown;
    category?: unknown;
    subcategory?: unknown;
    categories?: unknown;
  }): StoreSkuLayer2GroupScope | null;
  resolveLayer2CandidateKeys(params: {
    network: StoreSkuIndexNetworkSlug;
    store_category_path?: unknown;
    category_ids?: unknown;
    category_id?: unknown;
    department?: unknown;
    category?: unknown;
    subcategory?: unknown;
    categories?: unknown;
  }): string[];
  resolveAll3Layers(params: {
    network: StoreSkuIndexNetworkSlug;
    gtin?: unknown;
    store_product_name?: unknown;
    brand?: unknown;
    measurement_unit?: unknown;
    unit_multiplier?: unknown;
    store_category_path?: unknown;
    category_ids?: unknown;
    category_id?: unknown;
    department?: unknown;
    category?: unknown;
    subcategory?: unknown;
    categories?: unknown;
  }): StoreSkuAllLayersResolution | null;
}

export function createStoreSkuLayer1And2Resolver(params: {
  taxonomyDocs: ReadonlyArray<BackfillTaxonomySeedDoc>;
  catalogDocs: ReadonlyArray<BackfillCatalogSeedDoc>;
  treeDocs: ReadonlyArray<BackfillStoreCategoryTreeSeedDoc>;
}): StoreSkuLayer1And2Resolver {
  const activeTaxonomyKeys = buildValidTaxonomyKeySet(params.taxonomyDocs);
  const catalogGtinIndex = buildCatalogGtinTaxonomyIndex(params.catalogDocs, activeTaxonomyKeys);
  const categoryTreeIndex = buildStoreCategoryTreeDeParaIndex(
    params.treeDocs,
    params.taxonomyDocs,
    activeTaxonomyKeys,
  );
  const layer3Classifier = buildDeterministicTaxonomyClassifier(
    params.taxonomyDocs,
    activeTaxonomyKeys,
  );

  const resolveLayer1WithMeta = (
    gtinRaw: unknown,
  ): { key: string; manualOverride: boolean } | null => {
    if (gtinRaw === undefined || gtinRaw === null || gtinRaw === '') return null;
    const validGtin = validateGs1Gtin(gtinRaw as string | number).gtin_valido;
    if (!validGtin) return null;

    const exact = catalogGtinIndex.exactByGtin.get(validGtin);
    if (exact && activeTaxonomyKeys.has(exact)) {
      return { key: exact, manualOverride: catalogGtinIndex.manualOverrideGtins.has(validGtin) };
    }

    const trimmed = validGtin.replace(/^0+/, '');
    if (trimmed.length >= 8) {
      const byTrimmed = catalogGtinIndex.byTrimmedGtin.get(trimmed);
      if (byTrimmed && activeTaxonomyKeys.has(byTrimmed)) {
        return { key: byTrimmed, manualOverride: false };
      }
    }
    return null;
  };

  const resolveLayer1 = (gtinRaw: unknown): string | null => resolveLayer1WithMeta(gtinRaw)?.key ?? null;

  const getSharedPathCandidates = (
    network: StoreSkuIndexNetworkSlug,
    normPath: string,
  ): ReadonlyArray<string> => {
    return categoryTreeIndex.candidateKeysByNetPath.get(`${network}::${normPath}`) ?? [];
  };

  const isPathBroadFamilyLeaf = (normPath: string): boolean => {
    const segs = normPath.split(' > ').filter(Boolean);
    const leaf = segs[segs.length - 1] ?? '';
    if (!leaf) return true;
    const leafInfo = normalizePhraseWithSingular(leaf);
    return (
      BROAD_FAMILY_GROUP_ONLY_SEGMENTS.has(leafInfo.exactNorm) ||
      BROAD_FAMILY_GROUP_ONLY_SEGMENTS.has(leafInfo.singularNorm)
    );
  };

  const resolveLayer2WithMeta = (
    network: StoreSkuIndexNetworkSlug,
    skuDoc: Record<string, unknown>,
  ): { key: string; manualOverride: boolean } | null => {
    const netTree = categoryTreeIndex.byNetwork.get(network);
    const extractedSignals = extractSkuCategorySignals(skuDoc);
    const candidatePaths = filterTrustedCategoryPathsForNetwork(
      network,
      extractedSignals.candidatePaths,
    );
    const candidateCategoryIds = UNTRUSTED_CATEGORY_PATH_NETWORKS.has(network)
      ? []
      : extractedSignals.candidateCategoryIds;
    if (candidatePaths.length === 0 && candidateCategoryIds.length === 0) {
      return null;
    }
    const resolvedTreePaths: string[] = [];

    // 2A) Match direto por `category_ids` nos nós da árvore da rede (respeitando regra 1:1)
    if (netTree && candidateCategoryIds.length > 0) {
      for (const catId of candidateCategoryIds) {
        const node = netTree.byId.get(catId);
        if (!node) continue;
        if (node.manualOverride) {
          return node.mappedKey && activeTaxonomyKeys.has(node.mappedKey)
            ? { key: node.mappedKey, manualOverride: true }
            : null;
        }
        const sharedCandidates = node.normalizedPath
          ? getSharedPathCandidates(network, node.normalizedPath)
          : [];
        if (sharedCandidates.length >= 2 || (node.normalizedPath && isPathBroadFamilyLeaf(node.normalizedPath))) {
          return null;
        }
        if (node.mappedKey && activeTaxonomyKeys.has(node.mappedKey)) {
          return { key: node.mappedKey, manualOverride: false };
        }
        if (node.path) {
          resolvedTreePaths.push(node.path);
        }
      }
    }

    // 2B) Match por caminho normalizado na árvore da rede (regra estrita 1:1, bloqueando corredores amplos)
    const allPaths = [...candidatePaths, ...resolvedTreePaths];
    if (allPaths.length > 0) {
      for (const rawPath of allPaths) {
        const normPath = normalizeCategoryDelimiterPath(rawPath);
        if (!normPath) continue;

        const exactNode = netTree?.byNormalizedPath.get(normPath);
        if (exactNode?.manualOverride) {
          return exactNode.mappedKey && activeTaxonomyKeys.has(exactNode.mappedKey)
            ? { key: exactNode.mappedKey, manualOverride: true }
            : null;
        }

        if (isPathBroadFamilyLeaf(normPath)) {
          // Corredor amplo (ex.: "Açougue > Bovinos", "Higiene Bucal", "Pastas e Patês") NUNCA atribui folha direto
          return null;
        }

        const sharedCandidates = getSharedPathCandidates(network, normPath);
        if (sharedCandidates.length >= 2) {
          return null;
        }
        if (sharedCandidates.length === 1 && activeTaxonomyKeys.has(sharedCandidates[0]!)) {
          return { key: sharedCandidates[0]!, manualOverride: false };
        }

        if (exactNode?.mappedKey && activeTaxonomyKeys.has(exactNode.mappedKey)) {
          return { key: exactNode.mappedKey, manualOverride: false };
        }
      }
    }

    // 2C) Match dos caminhos contra `product_taxonomy.mapped_store_categories` (estritamente 1:1)
    for (const rawPath of allPaths) {
      const normPath = normalizeCategoryDelimiterPath(rawPath);
      if (!normPath || isPathBroadFamilyLeaf(normPath)) continue;
      const normalizedDelimiterPath = rawPath.replace(/\s*[>»|/\\]+\s*/g, ' > ').trim();
      const matched = resolveMappedProductTypeKeyFromTaxonomy(
        network,
        normalizedDelimiterPath,
        categoryTreeIndex.taxonomyMatcher,
      );
      if (matched && activeTaxonomyKeys.has(matched)) {
        return { key: matched, manualOverride: false };
      }
    }

    return null;
  };

  const resolveLayer2 = (
    network: StoreSkuIndexNetworkSlug,
    skuDoc: Record<string, unknown>,
  ): string | null => resolveLayer2WithMeta(network, skuDoc)?.key ?? null;

  const resolveLayer2Candidates = (
    network: StoreSkuIndexNetworkSlug,
    skuDoc: Record<string, unknown>,
  ): string[] => {
    const candidatePaths = filterTrustedCategoryPathsForNetwork(
      network,
      extractSkuCategorySignals(skuDoc).candidatePaths,
    );
    if (candidatePaths.length === 0) return [];
    const out = new Set<string>();
    for (const rawPath of candidatePaths) {
      const normPath = normalizeCategoryDelimiterPath(rawPath);
      if (!normPath) continue;
      const candidates = getSharedPathCandidates(network, normPath);
      if (candidates.length >= 2) {
        for (const k of candidates) {
          if (activeTaxonomyKeys.has(k)) out.add(k);
        }
      }
    }
    return Array.from(out);
  };

  const resolveLayer2Group = (
    network: StoreSkuIndexNetworkSlug,
    skuDoc: Record<string, unknown>,
  ): StoreSkuLayer2GroupScope | null => {
    const netTree = categoryTreeIndex.byNetwork.get(network);
    if (!netTree || netTree.groupByNormalizedPath.size === 0) return null;
    const candidatePaths = filterTrustedCategoryPathsForNetwork(
      network,
      extractSkuCategorySignals(skuDoc).candidatePaths,
    );
    if (candidatePaths.length === 0) return null;

    for (const rawPath of candidatePaths) {
      const normPath = normalizeCategoryDelimiterPath(rawPath);
      if (!normPath) continue;

      const exactGroup = netTree.groupByNormalizedPath.get(normPath);
      if (exactGroup) {
        return {
          group_key: exactGroup.groupKey,
          categoria_macro: exactGroup.categoriaMacro,
        };
      }

      const segments = normPath.split(' > ');
      for (let len = segments.length - 1; len >= 1; len -= 1) {
        const ancestorPath = segments.slice(0, len).join(' > ');
        const ancGroup = netTree.groupByNormalizedPath.get(ancestorPath);
        if (ancGroup) {
          return {
            group_key: ancGroup.groupKey,
            categoria_macro: ancGroup.categoriaMacro,
          };
        }
      }
    }

    return null;
  };

  return {
    activeTaxonomyKeys,
    catalogGtinIndex,
    categoryTreeIndex,
    layer3Classifier,
    resolveLayers1And2(input) {
      const layer1 = resolveLayer1WithMeta(input.gtin);
      if (layer1) {
        const inputRec = input as Record<string, unknown>;
        const rawTitle = readStr(inputRec, [
          'store_product_name',
          'product_name',
          'descricao',
          'nome',
        ]);
        const rawPaths = extractSkuCategorySignals(inputRec).candidatePaths;
        const contradictoryBeerGtin =
          !layer1.manualOverride &&
          Boolean(rawTitle) &&
          isContradictoryBeerAlcoholGtinMapping({
            gtinMappedKey: layer1.key,
            storeProductName: rawTitle,
            storeCategoryPaths: rawPaths,
          });
        if (!contradictoryBeerGtin) {
          return { mapped_product_type_key: layer1.key, mapping_source: 'catalog_gtin' };
        }
      }
      const layer2Key = resolveLayer2(input.network, input as Record<string, unknown>);
      if (layer2Key) {
        return { mapped_product_type_key: layer2Key, mapping_source: 'category_tree' };
      }
      return null;
    },
    resolveLayer2GroupScope(input) {
      return resolveLayer2Group(input.network, input as Record<string, unknown>);
    },
    resolveLayer2CandidateKeys(input) {
      return resolveLayer2Candidates(input.network, input as Record<string, unknown>);
    },
    resolveAll3Layers(input) {
      const skuRec = input as Record<string, unknown>;
      const storeProductName = readStr(skuRec, [
        'store_product_name',
        'product_name',
        'descricao',
        'nome',
      ]);
      const brand = typeof input.brand === 'string' ? input.brand : null;
      const measurementUnit =
        typeof input.measurement_unit === 'string' ? input.measurement_unit : null;
      const unitMultiplier =
        typeof input.unit_multiplier === 'number' ? input.unit_multiplier : null;
      const candidatePaths = filterTrustedCategoryPathsForNetwork(
        input.network,
        extractSkuCategorySignals(skuRec).candidatePaths,
      );
      const groupScope = resolveLayer2Group(input.network, skuRec);
      const candidateKeys = resolveLayer2Candidates(input.network, skuRec);

      const runLayer3 = (options?: { useGroupScope?: boolean; useCandidates?: boolean }) => {
        if (!storeProductName) return null;
        return classifyStoreSkuDeterministicallyByTaxonomy({
          network: input.network,
          storeProductName,
          brand,
          measurementUnit,
          unitMultiplier,
          storeCategoryPaths: candidatePaths,
          classifier: layer3Classifier,
          scopedGroupKey: options?.useGroupScope ? (groupScope?.group_key ?? null) : null,
          candidateProductTypeKeys:
            options?.useCandidates && candidateKeys.length >= 2 ? candidateKeys : null,
        });
      };

      // Camada 1 (`catalog_gtin`):
      // - Se `manual_override === true` no catálogo global -> preserva diretamente.
      // - Se automático (legado): valida na Camada 3 para impedir que registro antigo congele
      //   contaminação ou folha genérica (ex.: cerveja sem glúten presa em lager puro malte).
      const layer1 = resolveLayer1WithMeta(input.gtin);
      if (layer1) {
        if (layer1.manualOverride || !storeProductName) {
          return { mapped_product_type_key: layer1.key, mapping_source: 'catalog_gtin' };
        }
        const contradictoryBeerGtin = isContradictoryBeerAlcoholGtinMapping({
          gtinMappedKey: layer1.key,
          storeProductName,
          storeCategoryPaths: candidatePaths,
        });
        const l1Profile = layer3Classifier.profileByKey.get(layer1.key) ?? null;
        const l1Compatible =
          !contradictoryBeerGtin &&
          (l1Profile
            ? isSkuTitleCompatibleWithProfile({
                network: input.network,
                storeProductName,
                brand,
                measurementUnit,
                unitMultiplier,
                storeCategoryPaths: candidatePaths,
                profile: l1Profile,
                knownProductHeadNouns: layer3Classifier.knownProductHeadNouns,
                requireDistinctiveToken: false,
              })
            : true);
        const l3Check = runLayer3({ useGroupScope: false, useCandidates: false });
        if (
          l3Check &&
          activeTaxonomyKeys.has(l3Check.mapped_product_type_key) &&
          l3Check.mapped_product_type_key !== layer1.key &&
          (!l1Compatible || l3Check.confidence >= 0.92)
        ) {
          return {
            mapped_product_type_key: l3Check.mapped_product_type_key,
            mapping_source: 'taxonomy_deterministic',
            confidence: l3Check.confidence,
          };
        }
        if (l1Compatible) {
          return { mapped_product_type_key: layer1.key, mapping_source: 'catalog_gtin' };
        }
        if (l3Check && activeTaxonomyKeys.has(l3Check.mapped_product_type_key)) {
          return {
            mapped_product_type_key: l3Check.mapped_product_type_key,
            mapping_source: 'taxonomy_deterministic',
            confidence: l3Check.confidence,
          };
        }
        return null;
      }

      // Camada 2 (`category_tree`):
      // - Se `manual_override === true` no nó exato da árvore -> aceita diretamente.
      // - Se automático: Camada 2 restringe/sugere, mas a Camada 3 SEMPRE valida o título!
      const layer2 = resolveLayer2WithMeta(input.network, skuRec);
      if (layer2) {
        if (layer2.manualOverride || !storeProductName) {
          return { mapped_product_type_key: layer2.key, mapping_source: 'category_tree' };
        }
        const l3Unscoped = runLayer3({ useGroupScope: false, useCandidates: false });
        if (l3Unscoped && activeTaxonomyKeys.has(l3Unscoped.mapped_product_type_key)) {
          if (l3Unscoped.mapped_product_type_key === layer2.key) {
            return {
              mapped_product_type_key: layer2.key,
              mapping_source: 'category_tree',
              confidence: l3Unscoped.confidence,
            };
          }
          // Camada 3 encontrou outro nó ativo com alta clareza (ex.: enxaguante vs creme dental, sardinha vs atum)
          return {
            mapped_product_type_key: l3Unscoped.mapped_product_type_key,
            mapping_source: 'taxonomy_deterministic',
            confidence: l3Unscoped.confidence,
          };
        }

        // Sem vencedor concorrente na Camada 3: só aceita sugestão da Camada 2 se o título
        // for compatível (sem negative_keywords, sem conflito de forma culinária/medida e com núcleo coerente).
        const l2Profile = layer3Classifier.profileByKey.get(layer2.key) ?? null;
        if (
          l2Profile &&
          isSkuTitleCompatibleWithProfile({
            network: input.network,
            storeProductName,
            brand,
            measurementUnit,
            unitMultiplier,
            storeCategoryPaths: candidatePaths,
            profile: l2Profile,
            knownProductHeadNouns: layer3Classifier.knownProductHeadNouns,
            requireDistinctiveToken: true,
          })
        ) {
          return { mapped_product_type_key: layer2.key, mapping_source: 'category_tree' };
        }
        return null;
      }

      // Camada 3 (`taxonomy_deterministic`) com restrição de família/candidatos vinda da Camada 2
      if (!storeProductName) return null;
      const l3 = runLayer3({ useGroupScope: true, useCandidates: true });
      if (!l3 || !activeTaxonomyKeys.has(l3.mapped_product_type_key)) return null;
      return {
        mapped_product_type_key: l3.mapped_product_type_key,
        mapping_source: 'taxonomy_deterministic',
        confidence: l3.confidence,
      };
    },
  };
}

// ============================================================================
// Camada 3 — Guardrails Conceituais Gerais (Zero Hardcoding de SKU)
// ============================================================================

export type ProteinSpecies = 'bovine' | 'pork' | 'poultry' | 'seafood';

const MODIFIER_STRONG_PREPOSITIONS = new Set([
  'sabor',
  'aroma',
  'em',
  'no',
  'na',
  'nos',
  'nas',
  'ao',
  'com',
  'para',
  'p',
  'tipo',
  'estilo',
  'recheado',
  'recheada',
  'cobertura',
  'coberto',
  'coberta',
]);
const MODIFIER_DE_PREPOSITIONS = new Set(['de', 'do', 'da', 'dos', 'das']);

/**
 * Palavras de recipiente/corte/formato que podem preceder `de` sem transformar o produto real em mero modificador
 * (ex.: "Filé de Peito de Frango", "Cabeça de Alho", "Garrafa de Vinho", "Pack de Cerveja").
 */
const CONTAINER_OR_CUT_HEAD_WORDS = new Set([
  'garrafa',
  'lata',
  'pack',
  'kit',
  'combo',
  'jogo',
  'conjunto',
  'caixa',
  'pote',
  'bandeja',
  'pacote',
  'fardo',
  'refil',
  'file',
  'filezinho',
  'peito',
  'coxa',
  'sobrecoxa',
  'asa',
  'bife',
  'posta',
  'lombo',
  'costela',
  'costelinha',
  'pedaco',
  'fatia',
  'cubo',
  'tira',
  'cabeca',
  'dente',
  'maco',
  'ramo',
  'cacho',
  'espetinho',
  'bola',
  'mini',
  'mix',
]);

/**
 * Adjetivos/qualificadores iniciais que não constituem o substantivo cabeça do produto.
 */
const LEADING_NON_HEAD_ADJECTIVES = new Set([
  'novo',
  'nova',
  'super',
  'mega',
  'extra',
  'grande',
  'pequeno',
  'pequena',
  'tradicional',
  'original',
  'especial',
  'gourmet',
  'premium',
  'artesanal',
  'organico',
  'organica',
  'integral',
  'natural',
  'light',
  'zero',
  'diet',
  'fresco',
  'fresca',
  'congelado',
  'congelada',
  'resfriado',
  'resfriada',
  'seco',
  'seca',
  'moido',
  'moida',
  'fatiado',
  'fatiada',
  'ralado',
  'ralada',
  'picado',
  'picada',
  'pronto',
  'pronta',
  'liquido',
  'liquida',
  'soluvel',
  'puro',
  'pura',
  'branco',
  'branca',
  'tinto',
  'roxo',
  'roxa',
  'verde',
  'vermelho',
  'vermelha',
  'amarelo',
  'amarela',
  'preto',
  'preta',
  'salgado',
  'salgada',
  'sem',
  'com',
]);

/**
 * Substantivos-cabeça universais de forma culinária/produto (100% conceituais — zero marcas comerciais).
 * Quando aparecem como cabeça líder do título, prevalecem sobre modificadores de sabor/ingrediente pós-cabeça.
 */
const STRUCTURAL_PRODUCT_HEAD_NOUNS = new Set([
  'creme',
  'pasta',
  'pate',
  'torrada',
  'cappuccino',
  'capuccino',
  'biscoito',
  'bolacha',
  'cookie',
  'wafer',
  'bolo',
  'bolinho',
  'muffin',
  'brownie',
  'panetone',
  'chocotone',
  'pao',
  'bisnaguinha',
  'croissant',
  'torta',
  'tortinha',
  'sorvete',
  'picole',
  'gelato',
  'acai',
  'chocolate',
  'bombom',
  'barra',
  'barrinha',
  'bala',
  'pastilha',
  'chiclete',
  'geleia',
  'compota',
  'doce',
  'mousse',
  'pudim',
  'gelatina',
  'molho',
  'extrato',
  'polpa',
  'passata',
  'ketchup',
  'mostarda',
  'maionese',
  'sopa',
  'caldo',
  'tempero',
  'farinha',
  'mistura',
  'macarrao',
  'massa',
  'lasanha',
  'pizza',
  'nhoque',
  'ravioli',
  'capeletti',
  'hamburguer',
  'nugget',
  'empanado',
  'salgadinho',
  'chip',
  'pipoca',
  'snack',
  'granola',
  'cereal',
  'aveia',
  'bebida',
  'suco',
  'nectar',
  'refresco',
  'refrigerante',
  'cha',
  'cafe',
  'achocolatado',
  'iogurte',
  'leite',
  'queijo',
  'requeijao',
  'manteiga',
  'margarina',
  'oleo',
  'azeite',
  'vinagre',
  'sabonete',
  'shampoo',
  'xampu',
  'condicionador',
  'desodorante',
  'detergente',
  'sabao',
  'amaciante',
  'desinfetante',
  'limpador',
  'alvejante',
  'esponja',
  'escova',
  'fio',
  'enxaguante',
  'fralda',
  'lenco',
  'papel',
  'saco',
  'racao',
  'petisco',
  'areia',
  'taca',
  'copo',
  'caneca',
  'balde',
  'decanter',
  'anel',
  'cortador',
  'aromatizador',
  'acendedor',
  'luva',
  'rodo',
  'vassoura',
]);

/**
 * Guardrail 2: Cabeças sintáticas de Bazar / Utensílios duráveis que JAMAIS podem
 * entrar em bebidas alcoólicas (`vinhos_e_espumantes__*`, `cervejas__*`, `destilados_e_drinks__*`)
 * nem em `limpeza_geral__limpador_multiuso_vidros`.
 */
const BAZAAR_UTENSIL_HEAD_NOUNS = new Set([
  'taca',
  'copo',
  'caneca',
  'balde',
  'decanter',
  'anel',
  'cortador',
  'aromatizador',
  'acendedor',
  'luva',
  'rodo',
  'vassoura',
  'esponja',
]);

const BAZAAR_UTENSIL_PHRASE_PATTERN =
  /\b(?:cortador\s+de\s+lacre|anel\s+salva\s+gotas|balde\s+(?:de\s+|para\s+)?gelo|tacas?\s+(?:de\s+|para\s+)?(?:vinho|espumante|champagne|gin|cerveja|chopp)|copos?\s+(?:de\s+|para\s+)?(?:cerveja|chopp|whisky|gin|vinho|long\s+drink)|canecas?\s+(?:de\s+|para\s+)?(?:chopp|cerveja)|acendedor\s+multiuso|luvas?\s+multiuso)\b/;

/**
 * Guardrail 1: Padrões de negação de açúcar, homônimos críticos e cabeças de carne/padaria.
 */
const SUGAR_NEGATION_PATTERN = /\b(?:sem|s|zero|livre\s+de)\s+(?:adicao\s+(?:de\s+)?)?acucar(?:es)?\b/;

const SCOTCH_BRITE_OR_SPONGE_PATTERN = /\b(?:scotch\s*-?\s*brite|esponja)\b/;

const PET_UNCONDITIONAL_FALSE_POSITIVE_PATTERN =
  /\b(?:lingua\s+(?:de\s+)?gato|langue\s+de\s+chat|patrulha\s+canina)\b/;

const HUMAN_CONFECTIONERY_NOT_PET_PATTERN =
  /\b(?:lingua\s+(?:de\s+)?gato|langue\s+de\s+chat|patrulha\s+canina|kopenhagen|supercoffee|supercafe|cafe|choc|choco|chocolate|chocolates|chocotone|cacau|cacao|bombom|bombons|achocolatado|trufa|trufas|tablete|tabletes|praline|gianduia|alfajor|brigadeiro|brownie|drageado|drageados|confeito|confeitos|pascoa|marshmallow|pacoca|bala|balas|goma|gomas|pirulito|doce|doces|panetone|panettone|suplemento|suplementos|capsula\s+de\s+cafe|dolce\s+gusto|nespresso|biscoito|biscoitos|bolacha|bolachas|wafer|cookie|cookies)\b/;

const EXPLICIT_PET_FOOD_OVERRIDE_PATTERN =
  /\b(?:racao|racoes|petshop|petisco\s+(?:para\s+)?(?:caes|cachorros?|gatos)|sache\s+(?:para\s+)?(?:caes|cachorros?|gatos)|biscoitos?\s+(?:canino|felino))\b|\bbiscoitos?\b.*\bpara\s+(?:caes|cachorros?|gatos)\b/;

const HUMAN_FOOD_HARD_NOT_PET_PATTERN =
  /\b(?:lingua\s+(?:de\s+)?gato|langue\s+de\s+chat|patrulha\s+canina|choc|choco|chocolate|chocolates|chocotone|cacau|cacao|bombom|bombons|achocolatado|trufa|trufas|tablete|tabletes|praline|gianduia|alfajor|brigadeiro|brownie|drageado|drageados|confeito|confeitos|pascoa|marshmallow|pacoca|cafe|supercafe|supercoffee|panetone|panettone|suplemento|suplementos|capsula\s+de\s+cafe)\b/;

const NON_PET_CONFECTIONERY_AISLE_PATTERN =
  /\b(?:chocolates?|bomboniere|confeitaria|pascoa|doces\s+e\s+sobremesas|biscoitos\s+e\s+bolachas)\b/;

const SOLUBLE_COFFEE_SIGNAL_PATTERN =
  /\b(?:soluvel|instantane[oa]|liofilizad[oa]|granulad[oa]|cappuccino|capuccino)\b/;

const AZEITONA_SPREAD_OR_ANTEPASTO_BLOCKER_PATTERN =
  /\b(?:tapenade|antepastos?|bruschettas?|pesto|pastas?\s+de\s+azeitonas?|pates?(?:\s+de\s+azeitonas?)?|cremes?\s+de\s+azeitonas?|caponatas?)\b/;

const MEAT_OR_BAKERY_HEAD_NOT_SEASONING = new Set([
  'panceta',
  'baguete',
  'pao',
  'pernil',
  'lombo',
  'costela',
  'costelinha',
  'frango',
  'bife',
  'file',
  'coxa',
  'sobrecoxa',
  'asa',
  'carne',
  'suino',
  'picanha',
  'alcatra',
  'maminha',
  'linguica',
  'salsicha',
  'hamburguer',
]);

const MEAT_OR_BAKERY_SEASONED_TITLE_PATTERN =
  /\b(?:pancet+a|baguete|pernil|costelinha|costela\s+suin[oa]|lombo\s+suin[oa]|frango\s+temperad[oa]|file\s+de\s+frango|file\s+de\s+peito|peito\s+de\s+frango|coxa\s+e\s+sobrecoxa|sobrecoxa|coxinha\s+da\s+asa|filezinho|sassami|picanha|alcatra|maminha|fraldinha)\b/;

const NON_BABY_WIPE_BLOCKER_PATTERN =
  /\b(?:desinfetante|lysoform|superficie|superficies|limpeza\s+pesada|limpeza\s+facial|facial|demaquilante|neutrogena|maquiagem|removedor(?:\s+de\s+esmalte)?|esmalte|esmaltes|acetona|unha|unhas|intimo|antisseptico|senior|seniores|adulto|adultos|geriatrico|geriatrica|incontinencia|micelar|esfoliante|cosmetico)\b/;

const NON_SEASONING_SALT_FLAVOR_BLOCKER_PATTERN =
  /\b(?:cafe|supercafe|supercoffee|snack|snacks|biscoito|biscoitos|bolacha|bolachas|chocolate|chocolates|bombom|bombons|trufa|trufas|pipoca|pipocas|caramelo|caramelizado|caramelizada|amendoim|castanha|chips|salgadinho|salgadinhos|sorvete|manteiga|barra|barrinha|cookie|cookies|wafer|granola|panetone|panettone|bolo|torta)\b/;

const NON_TOILET_PAPER_BLOCKER_PATTERN =
  /\b(?:filtro\s+(?:de\s+)?papel|filtros?\s+(?:de\s+|para\s+)?cafe|papel\s+filtro|coador(?:es)?)\b/;

const READY_MEAL_BLOCKER_FOR_RAW_MEAT_PATTERN =
  /\b(?:marmita|marmitas|marmitex|prato\s+pronto|pratos\s+prontos|refeicao\s+pronta|refeicoes\s+prontas|lasanha|lasanhas|escondidinho|escondidinhos|arroz|feijao|pure|pures|yakisoba|yakissoba|risoto|risotto|canelone|rondelli|ravioli|capeletti|nhoque|macarrao|espaguete|spaghetti|penne|fusilli|guioza|gyoza|liv\s*up|livup)\b/;

const INDUSTRIALIZED_ROOT_BLOCKER_FOR_PRODUCE_PATTERN =
  /\b(?:iogurte|iogurtes|iog|iogur|iogurt|bebida\s+lactea|bebida|bebidas|shake|shakes|whey|wheyfer|colageno|collagen|proteina|proteinas|protein|proteico|proteica|suco|sucos|nectar|cha|chas|infusao|biscoito|biscoitos|bolacha|bolachas|wafer|wafers|cookie|cookies|chips|chip|crispy|salgadinho|salgadinhos|snack|snacks|aperitivo|aperitivos|torresmo|torresmos|batata\s+(?:frita|palha|chips|ondulada|tubo)|em\s+tubo|tubo|massa|massas|macarrao|fusilli|penne|espaguete|spaghetti|talharim|nhoque|ravioli|capeletti|lasanha|canelone|rondelli|chocolate|chocolates|bombom|bombons|bala|balas|goma|gomas|pastilha|pastilhas|chiclete|drops|suplemento|suplementos|barrinha|barra\s+(?:de\s+)?proteina|barra\s+proteica|sorvete|picole|mousse|geleia|compota|calda|chutney|goiabada|bananada|cocada|pudim|flan|sobremesa|sobremesas|papinha|doce|doces|bolo|bolos|torta|tortas|tortinha|quiche|empada|empadao|pastel|pasteis|esfiha|esfirra|pizza|pao|paes|baguete|focaccia|ciabatta|croissant|wrap|sanduiche|marmita|marmitas|marmitex|prato\s+pronto|refeicao\s+pronta|escondidinho|risoto|risotto|bolinho|bolinhos|croquete|coxinha|kibe|quibe|hamburguer|burger|almondega|empanado|empanada|congelado|congelada|congelados|congeladas|panetone|panettone|achocolatado|refrigerante|refri|cerveja|vinho|espumante|sidra|cidra|licor|energetico|isotonico|kombucha|kefir|smoothie|vitamina|agua\s+de\s+coco|leite\s+de\s+coco|oleo\s+de\s+coco|coco\s+ralado|molho|molhos|pesto|antepasto|antepastos|caponata|tapenade|bruschetta|guacamole|homus|hummus|pate|pates|pasta\s+de|creme\s+de|sopa|sopas|caldo|caldos|pure|pures|conserva|conservas|picles|pickles|passata|extrato|polpa|ketchup|catchup|pelati|pelado|pelados|tempero|temperos|vinagre|azeite|farinha|farofa|granola|desidratado|desidratada|desidratados|desidratadas|liofilizado|liofilizada|cristalizado|cristalizada|caramelizado|caramelizada|passa|passas|em\s+po|sabor|aromatizado|aromatizada|shampoo|sabonete|detergente|desinfetante|limpador|amaciante|desodorante|creme\s+dental)\b/;

const PLANT_BASED_NON_PROTEIN_EXCLUSION_PATTERN =
  /\b(?:bebida\s+vegetal|leite\s+vegetal|oleo\s+vegetal|creme\s+vegetal|gordura\s+vegetal|chantilly\s+vegetal|margarina|barrinha|barra\s+de\s+proteina|barra\s+proteica|whey|colageno|suplemento|cafe|caldo|sopa|sabonete|shampoo|condicionador|hidratante|creme\s+dental|molho|maionese|queijo\s+vegano|requeijao\s+vegano|manteiga\s+vegana|sorvete\s+vegano|chocolate\s+vegano|biscoito\s+vegano|bolo\s+vegano|pao\s+vegano|suco|nectar|mel|geleia|racao|racoes|caes|cao|cachorro|cachorros|gatos|gato|felino|felina|petisco|petiscos|bifinho|petshop|papinha|marmita|lasanha|pizza|escondidinho|torta|pastel|risoto|arroz|macarrao|nhoque|tira\s+manchas?|mancha|manchas|alvejante|detergente|limpador|desengordurante|amaciante|lava\s+roupas|desinfetante)\b/;

const PLANT_BASED_PROTEIN_FORM_PATTERN =
  /\b(?:almondegas?|hamburguer(?:es)?|burgu?er(?:s)?|bifes?|empanados?|nuggets?|kibes?|quibes?|linguicas?|bolinhos?|carne\s+moida|carne|frango|salsichas?|iscas?|tiras|files?|steaks?|escalopes?|bacon|atum|costela|espetinhos?|strogonoff)\b/;

const PLANT_BASED_CONCEPTUAL_CUE_PATTERN =
  /\b(?:vegetal|vegano|vegana|veganos|veganas|vegetariano|vegetariana|plant\s+based|plantbased|a\s+base\s+de\s+plantas|proteina\s+vegetal|sem\s+carne|de\s+soja|de\s+ervilha|de\s+grao\s+de\s+bico|de\s+caju|de\s+jaca)\b/;

const PLANT_BASED_BRAND_AS_TYPE_PATTERN =
  /\b(?:fazenda\s+futuro|futuro\s+burgu?er|futuro\s+frango|futuro\s+carne|futuro\s+atum|futuro\s+linguica|futuro\s+almondega|plantplus|amazonika)\b/;

const PLANT_BASED_CONTEXTUAL_BRAND_PATTERN = /\b(?:seara\s+incrivel|incrivel|superbom)\b/;

const PETIT_SUISSE_TITLE_PATTERN = new RegExp(
  `\\b(?:petit\\s+suisse|${DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS.petitSuisseBrandAsType.join('|')})\\b`,
);

const PETIT_SUISSE_EXCLUSION_PATTERN =
  /\b(?:sorvete|picole|biscoito|bolacha|bolo|suco|leite\s+fermentado)\b/;

function hasBazaarUtensilHeadOrPhrase(
  headInfo: SyntacticHeadInfo,
  fullNameExactNorm: string,
): boolean {
  if (headInfo.leadingHeadToken && BAZAAR_UTENSIL_HEAD_NOUNS.has(headInfo.leadingHeadToken)) {
    return true;
  }
  return BAZAAR_UTENSIL_PHRASE_PATTERN.test(fullNameExactNorm);
}

function isPlantBasedProteinTitle(fullNameExactNorm: string): boolean {
  if (!fullNameExactNorm) return false;
  if (PLANT_BASED_NON_PROTEIN_EXCLUSION_PATTERN.test(fullNameExactNorm)) return false;

  if (PLANT_BASED_BRAND_AS_TYPE_PATTERN.test(fullNameExactNorm)) {
    return true;
  }
  const hasProteinForm = PLANT_BASED_PROTEIN_FORM_PATTERN.test(fullNameExactNorm);
  if (hasProteinForm && PLANT_BASED_CONCEPTUAL_CUE_PATTERN.test(fullNameExactNorm)) {
    return true;
  }
  if (
    hasProteinForm &&
    PLANT_BASED_CONTEXTUAL_BRAND_PATTERN.test(fullNameExactNorm) &&
    !/\bsabor\s+incrivel\b/.test(fullNameExactNorm)
  ) {
    return true;
  }
  if (/\bproteina\s+vegetal\b/.test(fullNameExactNorm)) {
    return true;
  }
  return false;
}

function isPetitSuisseTitle(fullNameExactNorm: string): boolean {
  if (!fullNameExactNorm) return false;
  if (!PETIT_SUISSE_TITLE_PATTERN.test(fullNameExactNorm)) return false;
  if (PETIT_SUISSE_EXCLUSION_PATTERN.test(fullNameExactNorm)) return false;
  return true;
}

function isCannedTomatoPeladoTitle(fullNameExactNorm: string): boolean {
  if (!fullNameExactNorm || !/\btomates?\b/.test(fullNameExactNorm)) return false;
  if (/\b(?:molho\s+de\s+tomate|extrato\s+de\s+tomate|passata|ketchup|catchup|tomate\s+seco|sopa|fresco|fresca|in\s+natura)\b/.test(fullNameExactNorm)) {
    return false;
  }
  if (/\b(?:pelati|pelado|pelados)\b/.test(fullNameExactNorm)) {
    return true;
  }
  if (/\btomates?\s+(?:italianos?\s+|inteiros?\s+|cerejas?\s+|organicos?\s+)?(?:em\s+lata|em\s+conserva)\b/.test(fullNameExactNorm)) {
    return true;
  }
  if (
    /\b(?:em\s+cubos|triturado|triturados|picado|picados)\b/.test(fullNameExactNorm) &&
    /\b(?:lata|conserva|italiano|suco\s+de\s+tomate|polpa)\b/.test(fullNameExactNorm)
  ) {
    return true;
  }
  return false;
}

function isBlockedAsNonPetHumanItem(fullNameExactNorm: string): boolean {
  if (!fullNameExactNorm) return false;
  if (PET_UNCONDITIONAL_FALSE_POSITIVE_PATTERN.test(fullNameExactNorm)) {
    return true;
  }
  if (HUMAN_FOOD_HARD_NOT_PET_PATTERN.test(fullNameExactNorm)) {
    return true;
  }
  if (
    HUMAN_CONFECTIONERY_NOT_PET_PATTERN.test(fullNameExactNorm) &&
    !EXPLICIT_PET_FOOD_OVERRIDE_PATTERN.test(fullNameExactNorm)
  ) {
    return true;
  }
  return false;
}

function passesStructuralSemanticGuardrails(params: {
  profile: CompiledTaxonomyNodeProfile;
  storeProductName: string;
  fullNameExactNorm: string;
  purposeStrippedExactNorm?: string;
  categoryNorm?: string;
  headInfo: SyntacticHeadInfo;
}): boolean {
  const { profile, storeProductName, fullNameExactNorm, purposeStrippedExactNorm, categoryNorm, headInfo } = params;
  const key = profile.productTypeKey;
  const group = profile.groupKey ?? '';

  // Guardrail 1A: "sem/zero/livre de açúcar" jamais entra em açúcares
  if (key.startsWith('acucares_e_adocantes__acucar') && SUGAR_NEGATION_PATTERN.test(fullNameExactNorm)) {
    return false;
  }

  // Guardrail 1A-bis: Isolamento Café em Pó vs Café Solúvel / Instantâneo
  if (key === 'cafes_e_chas__cafe_em_po' && SOLUBLE_COFFEE_SIGNAL_PATTERN.test(fullNameExactNorm)) {
    return false;
  }
  if (
    key === 'cafes_e_chas__cafe_soluvel' &&
    /\b(?:torrado\s+e\s+moido|em\s+graos?|capsulas?)\b/.test(fullNameExactNorm) &&
    !SOLUBLE_COFFEE_SIGNAL_PATTERN.test(fullNameExactNorm)
  ) {
    return false;
  }

  // Guardrail 1A-ter: Azeitona em conserva rejeita tapenade, antepasto, bruschetta, pesto, patê e pasta de azeitona
  if (
    key === 'conservas_vegetais__azeitona' &&
    AZEITONA_SPREAD_OR_ANTEPASTO_BLOCKER_PATTERN.test(fullNameExactNorm)
  ) {
    return false;
  }

  // Guardrail 1B: "Língua de Gato", "Patrulha Canina", chocolates e alimentos humanos jamais entram em Pet
  if (
    group === 'alimentos_pet' ||
    group === 'higiene_pet' ||
    key.startsWith('alimentos_pet__') ||
    key.startsWith('higiene_pet__')
  ) {
    if (isBlockedAsNonPetHumanItem(fullNameExactNorm)) {
      return false;
    }
    if (
      categoryNorm &&
      NON_PET_CONFECTIONERY_AISLE_PATTERN.test(categoryNorm) &&
      !PET_CONTEXT_SIGNAL_PATTERN.test(categoryNorm)
    ) {
      return false;
    }
  }

  // Guardrail 1C: Scotch-Brite / Esponja jamais entra em destilados/whisky
  if (group === 'destilados_e_drinks' && SCOTCH_BRITE_OR_SPONGE_PATTERN.test(fullNameExactNorm)) {
    return false;
  }

  // Guardrail 1D: Carnes/padaria com "lemon pepper"/"temperado" jamais entram em tempero_condimento
  if (key === 'molhos_e_temperos__tempero_condimento') {
    if (
      (headInfo.leadingHeadToken && MEAT_OR_BAKERY_HEAD_NOT_SEASONING.has(headInfo.leadingHeadToken)) ||
      MEAT_OR_BAKERY_SEASONED_TITLE_PATTERN.test(fullNameExactNorm)
    ) {
      return false;
    }
  }

  // Guardrail 1D-bis: "flor de sal" ou "sal" como sabor/ingrediente de café/snack/biscoito/chocolate/pipoca/caramelo
  // jamais entra em sal grosso de churrasco
  if (key === 'molhos_e_temperos__sal_grosso_churrasco') {
    const saltCheckText =
      headInfo.leadingHeadToken === 'sal' && purposeStrippedExactNorm
        ? purposeStrippedExactNorm
        : fullNameExactNorm;
    if (NON_SEASONING_SALT_FLAVOR_BLOCKER_PATTERN.test(saltCheckText)) {
      return false;
    }
  }

  // Guardrail 1E: Combo de bebida + linguiça jamais entra em linguiça isolada
  if (
    key === 'frios_embutidos_e_pates__linguica' &&
    /\+/.test(storeProductName) &&
    /\b(?:cerveja|chopp|chope|brahma|lata|ml|pack|combo|kit)\b/.test(fullNameExactNorm)
  ) {
    return false;
  }

  // Guardrail 1F: Lenços desinfetantes/faciais/cosméticos/adulto-geriátricos jamais entram em lenço umedecido infantil
  if (key === 'cuidados_bebe__lenco_umedecido' && NON_BABY_WIPE_BLOCKER_PATTERN.test(fullNameExactNorm)) {
    return false;
  }

  // Guardrail 1G: Filtro de papel / coador de café jamais entra em papel higiênico
  if (key === 'papeis_sanitarios__papel_higienico' && NON_TOILET_PAPER_BLOCKER_PATTERN.test(fullNameExactNorm)) {
    return false;
  }

  // Guardrail 1H: `pescados_e_frutos_do_mar__salmao` exige menção explícita a "salmao" no título normalizado;
  // outros pescados/frutos do mar (bacalhau, lula, polvo, vieira, atum, mexilhão, ostra, merluza, tilápia, etc.)
  // jamais podem cair por fallback em salmão.
  if (key === 'pescados_e_frutos_do_mar__salmao' && !/\bsalmao\b/.test(fullNameExactNorm)) {
    return false;
  }

  // Guardrail 1I: Precedência de substantivo-raiz contra hortifrúti in natura
  // Bloqueia classificação em frutas__*, frutas_citricas__*, legumes__* e verduras_e_folhosas__*
  // quando o título indica produto industrializado, bebida, suplemento ou snack.
  if (
    key.startsWith('frutas__') ||
    key.startsWith('frutas_citricas__') ||
    key.startsWith('legumes__') ||
    key.startsWith('verduras_e_folhosas__') ||
    key.startsWith('folhosos_e_verduras__') ||
    key.startsWith('verduras__')
  ) {
    const headOwnsFreshNode =
      Boolean(headInfo.leadingHeadToken) &&
      (profile.phraseTokens.has(headInfo.leadingHeadToken) ||
        profile.distinctiveTokens.has(headInfo.leadingHeadToken));
    const produceCheckText = (
      headOwnsFreshNode && purposeStrippedExactNorm ? purposeStrippedExactNorm : fullNameExactNorm
    ).replace(/\bcouve\s+manteiga\b/g, ' ');
    const produceBlockerMatches = produceCheckText.match(
      new RegExp(INDUSTRIALIZED_ROOT_BLOCKER_FOR_PRODUCE_PATTERN.source, 'g'),
    );
    if (produceBlockerMatches) {
      const hasExternalBlocker = produceBlockerMatches.some((matched) => {
        const matchedTokens = tokenizeMeaningful(matched, true);
        if (matchedTokens.length === 0) return true;
        return !matchedTokens.every((tok) => profile.phraseTokens.has(tok));
      });
      if (hasExternalBlocker) {
        return false;
      }
    }
  }

  // Guardrail 1J: Precedência de refeição/marmita pronta contra açougue in natura
  // Bloqueia carnes_bovinas__*, carnes_suinas__* e aves__* quando o título indica marmita,
  // prato pronto, lasanha, escondidinho ou proteína acompanhada de arroz/feijão/purê.
  if (
    key.startsWith('carnes_bovinas__') ||
    key.startsWith('carnes_suinas__') ||
    key.startsWith('aves__')
  ) {
    if (READY_MEAL_BLOCKER_FOR_RAW_MEAT_PATTERN.test(fullNameExactNorm)) {
      return false;
    }
  }

  // Guardrail 2: Cabeça sintática de Bazar/Utensílios jamais entra em alcoólicos ou limpador multiuso
  if (
    (group === 'vinhos_e_espumantes' ||
      group === 'cervejas' ||
      group === 'destilados_e_drinks' ||
      key === 'limpeza_geral__limpador_multiuso_vidros') &&
    hasBazaarUtensilHeadOrPhrase(headInfo, fullNameExactNorm)
  ) {
    return false;
  }

  // Guardrail 4A: Proteína vegetal congelada bloqueia carnes animais, empanado de frango e embutidos
  if (
    (group === 'carnes_bovinas' ||
      group === 'carnes_suinas' ||
      group === 'aves' ||
      key === 'congelados__empanado_de_frango' ||
      key === 'frios_embutidos_e_pates__linguica' ||
      key === 'frios_embutidos_e_pates__salsicha' ||
      key === 'congelados__hamburguer' ||
      key === 'frios_embutidos_e_pates__hamburguer') &&
    isPlantBasedProteinTitle(fullNameExactNorm)
  ) {
    return false;
  }

  // Guardrail 4B: Petit Suisse bloqueia frutas, sorvete e iogurtes genéricos
  if (
    (group === 'frutas' ||
      group === 'frutas_citricas' ||
      key === 'sorvetes_e_sobremesas__sorvete' ||
      key === 'iogurtes__iogurte' ||
      key === 'iogurtes__iogurte_natural') &&
    isPetitSuisseTitle(fullNameExactNorm)
  ) {
    return false;
  }

  return true;
}

/**
 * Hiperônimos de subcategoria que podem abrir o título de um filho específico sem bloquear o nó filho
 * (ex.: "Biscoito Cookie" -> cookie; "Queijo Brie" -> brie; "Pão Bisnaguinha" -> bisnaguinha).
 */
const HYPERNYM_SUBCATEGORY_HEADS = new Set([
  'biscoito',
  'bolacha',
  'queijo',
  'pao',
  'carne',
  'peixe',
  'pescado',
  'cerveja',
  'vinho',
  'leite',
  'iogurte',
  'cha',
  'cafe',
  'molho',
  'suco',
  'agua',
  'massa',
  'macarrao',
  'frango',
  'fruta',
  'legume',
  'verdura',
  'sabao',
  'detergente',
  'limpador',
  'tempero',
  'racao',
  'bebida',
  'salgadinho',
  'conserva',
]);

function inferProfileProteinSpecies(
  productTypeKey: string,
  groupKey: string | null,
  subcategoria?: string | null,
): ProteinSpecies | null {
  const key = productTypeKey.toLowerCase();
  const group = (groupKey ?? '').toLowerCase();
  const subNorm = normalizeAsciiLower(subcategoria ?? '');

  if (group === 'carnes_bovinas' || subNorm.includes('carne bovina') || subNorm.includes('carnes bovinas')) {
    return 'bovine';
  }
  if (group === 'carnes_suinas' || subNorm.includes('carne suina') || subNorm.includes('carnes suinas')) {
    return 'pork';
  }
  if (group === 'aves' || subNorm === 'aves') {
    return 'poultry';
  }
  if (
    group === 'peixes_e_frutos_do_mar' ||
    group === 'pescados_e_frutos_do_mar' ||
    group === 'peixes' ||
    group === 'pescados' ||
    group === 'conservas_de_pescados' ||
    subNorm.includes('peixes') ||
    subNorm.includes('pescados') ||
    subNorm.includes('frutos do mar')
  ) {
    return 'seafood';
  }

  const suffix = key.includes('__') ? key.split('__').slice(1).join('_') : key;
  if (/(?:^|_)(?:peito_de_peru|blanquet|frango|peru|chester|pato|codorna)(?:_|$)/.test(suffix)) {
    return 'poultry';
  }
  if (/(?:^|_)(?:suin[oa]|porco|bacon|presunto|lombo_canadense|copa_lombo|pernil|costelinha|pancet+a)(?:_|$)/.test(suffix)) {
    return 'pork';
  }
  if (/(?:^|_)(?:bovin[oa]|rosbife|carne_seca|charque|jerked|picanha|alcatra|contrafile|maminha|fraldinha|file_mignon|carne_moida|costela_bovina|ancho|chorizo)(?:_|$)/.test(suffix)) {
    return 'bovine';
  }
  if (/(?:^|_)(?:atum|sardinha|salmao|tilapia|bacalhau|camarao|peixe|pescado|lula|polvo|merluza)(?:_|$)/.test(suffix)) {
    return 'seafood';
  }

  return null;
}

const QUALIFIED_NON_BOVINE_CUT_PATTERN =
  /\b(?:picanha|alcatra|maminha|fraldinha|costela|paleta|file\s+mignon|mignon|carne\s+moida|lombo|bife|peito|contra\s*file|contrafile)\s+(?:suin[oa]s?|de\s+porco|de\s+frango|de\s+peru|de\s+ave|de\s+peixe|de\s+salmao|de\s+bacalhau|de\s+atum|de\s+tilapia|de\s+merluza)\b/g;

const PORK_SPECIES_TITLE_PATTERN =
  /\b(?:suino|suina|suinos|suinas|porco|leitao|pernil|copa\s+lombo|lombo\s+suin[oa]|lombo\s+canadense|bisteca\s+suin[oa]|costelinha|costela\s+suin[oa]|barriga\s+suin[oa]|pancet+a|toucinho|bacon|joelho\s+suin[oa]|presunto)\b/;

const POULTRY_SPECIES_TITLE_PATTERN =
  /\b(?:frango|galinha|galeto|ave|aves|peru|chester|pato|codorna|coxa\s+e\s+sobrecoxa|sobrecoxa|coxinha\s+da\s+asa|asinha|drumet+e?|tulipa\s+de\s+frango|sassami|filezinho\s+sassami|peito\s+de\s+frango|peito\s+de\s+peru|blanquet|moela|coracao\s+de\s+frango)\b/;

const SEAFOOD_SPECIES_TITLE_PATTERN =
  /\b(?:peixe|peixes|pescado|pescados|salmao|tilapia|tilapias|bacalhau|atum|sardinha|camarao|camaroes|lula|lulas|polvo|polvos|merluza|pescada|robalo|linguado|namorado|truta|trutas|abrotea|abroteas|cacao|pintado|dourado|anchova|cavalinha|sardinela|marisco|mariscos|mexilhao|mexilhoes|ostra|ostras|vieira|vieiras|kani|frutos\s+do\s+mar|manjuba|corvina|tainha|pirarucu|tambaqui)\b/;

const BOVINE_SPECIES_TITLE_PATTERN =
  /\b(?:bovino|bovina|bovinos|bovinas|boi|vaca|novilho|vitelo|carne\s+bovina|carne\s+moida|carne\s+seca|charque|jerked|rosbife|ossobuco|rabada|cupim|acem|patinho|coxao\s+mole|coxao\s+duro|lagarto|musculo\s+bovino|bife\s+ancho|ancho|chorizo|entrecote|prime\s+rib|t\s*bone|picanha|alcatra|contra\s*file|contrafile|maminha|fraldinha|file\s+mignon|costela\s+bovina|costela\s+janela|costela\s+minga|ponta\s+de\s+agulha|paleta\s+bovina)\b/;

function detectTitleProteinSpecies(fullNameExactNorm: string): ReadonlySet<ProteinSpecies> {
  const detected = new Set<ProteinSpecies>();
  if (!fullNameExactNorm) return detected;

  if (PORK_SPECIES_TITLE_PATTERN.test(fullNameExactNorm)) {
    detected.add('pork');
  }
  if (POULTRY_SPECIES_TITLE_PATTERN.test(fullNameExactNorm)) {
    detected.add('poultry');
  }
  if (SEAFOOD_SPECIES_TITLE_PATTERN.test(fullNameExactNorm)) {
    detected.add('seafood');
  }
  // "Lombo" sem qualificador de peixe/bovino indica corte suíno no varejo brasileiro
  if (
    /\blombo\b/.test(fullNameExactNorm) &&
    !detected.has('seafood') &&
    !/\b(?:bovin[oa]|boi)\b/.test(fullNameExactNorm)
  ) {
    detected.add('pork');
  }

  // Remove cortes ambíguos qualificados com outra espécie (ex.: "picanha suina", "file mignon suino")
  // antes de testar sinais de corte bovino, impedindo que cortes suínos/aves/peixes ativem `bovine`.
  const withoutQualifiedNonBovine = fullNameExactNorm
    .replace(QUALIFIED_NON_BOVINE_CUT_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (BOVINE_SPECIES_TITLE_PATTERN.test(withoutQualifiedNonBovine)) {
    detected.add('bovine');
  }

  return detected;
}

function passesProteinSpeciesGate(
  profile: CompiledTaxonomyNodeProfile,
  titleSpecies: ReadonlySet<ProteinSpecies>,
): boolean {
  if (!profile.proteinSpecies || titleSpecies.size === 0) {
    return true;
  }
  return titleSpecies.has(profile.proteinSpecies);
}

const PET_WET_OR_TREAT_TITLE_PATTERN =
  /\b(?:sache|saches|umida|umido|ao\s+molho|pate|mousse|petisco|petiscos|bifinho|bifinhos|ossinho|ossinhos|palito|palitos|stick|sticks|stix|snack|snacks|tiras|biscoito\s+para\s+(?:caes|cachorro|gato)|biscoito\s+(?:canino|felino)|dental\s+stick|pedacos\s+ao\s+molho|caldo\s+para\s+(?:caes|gatos))\b/;

const PET_AISLE_WET_OR_TREAT_PATTERN =
  /\b(?:racao\s+umida|racoes\s+umidas|umida|umidas|sache|saches|petisco|petiscos|snack|snacks|bifinho|bifinhos)\b/;

const PET_DOG_SIGNAL_PATTERN = /\b(?:caes|cao|cachorro|cachorros|canino|canina)\b/;
const PET_CAT_SIGNAL_PATTERN = /\b(?:gatos|gato|felino|felina|felinos)\b/;
const PET_CONTEXT_SIGNAL_PATTERN =
  /\b(?:racao|racoes|petshop|petisco|petiscos|bifinho|bifinhos|ossinho|ossinhos|caes|cao|cachorro|cachorros|canino|canina|gatos|gato|felino|felina)\b/;
const HUMAN_FOOD_SACHET_BLOCKER =
  /\b(?:cha|ketchup|catchup|maionese|mostarda|molho\s+de\s+tomate|extrato\s+de\s+tomate|cafe|acucar|adocante|sal|tempero|sopa|caldo\s+de\s+galinha|caldo\s+de\s+carne|gelatina|shampoo|condicionador|sabonete)\b/;

interface PetCommercialSignal {
  isPetContext: boolean;
  isWetOrTreat: boolean;
  hasDog: boolean;
  hasCat: boolean;
  isHeavyDryPack: boolean;
}

function analyzePetCommercialSignal(params: {
  storeProductName: string;
  fullNameExactNorm: string;
  categoryNorm: string;
  measureSignal: SkuPhysicalMeasureSignal;
}): PetCommercialSignal {
  const { storeProductName, fullNameExactNorm, categoryNorm, measureSignal } = params;
  // Guardrail 1: "Língua de Gato", "Patrulha Canina" e alimentos humanos jamais acionam contexto Pet
  if (isBlockedAsNonPetHumanItem(fullNameExactNorm)) {
    return {
      isPetContext: false,
      isWetOrTreat: false,
      hasDog: false,
      hasCat: false,
      isHeavyDryPack: false,
    };
  }
  const combined = `${fullNameExactNorm} ${categoryNorm}`.trim();
  const isPetContext =
    PET_CONTEXT_SIGNAL_PATTERN.test(combined) &&
    (!HUMAN_FOOD_SACHET_BLOCKER.test(fullNameExactNorm) || /\b(?:racao|petshop|caes|cachorro|gatos|felino)\b/.test(combined));

  const hasDogInTitle = PET_DOG_SIGNAL_PATTERN.test(fullNameExactNorm);
  const hasCatInTitle = PET_CAT_SIGNAL_PATTERN.test(fullNameExactNorm);
  const hasDog = hasDogInTitle || (!hasCatInTitle && PET_DOG_SIGNAL_PATTERN.test(categoryNorm));
  const hasCat = hasCatInTitle || (!hasDogInTitle && PET_CAT_SIGNAL_PATTERN.test(categoryNorm));

  const hasExplicitKg = /\b\d+(?:[.,]\d+)?\s*kg\b/i.test(storeProductName);
  const isSmallPetPack =
    isPetContext &&
    !hasExplicitKg &&
    measureSignal.massGrams !== null &&
    measureSignal.massGrams > 0 &&
    measureSignal.massGrams <= 300;

  const isWetOrTreat =
    PET_WET_OR_TREAT_TITLE_PATTERN.test(fullNameExactNorm) ||
    PET_AISLE_WET_OR_TREAT_PATTERN.test(categoryNorm) ||
    isSmallPetPack;

  const isHeavyDryPack =
    !isWetOrTreat && measureSignal.massGrams !== null && measureSignal.massGrams >= 800;

  return { isPetContext, isWetOrTreat, hasDog, hasCat, isHeavyDryPack };
}

function passesPetPhysicalCommercialGate(
  profile: CompiledTaxonomyNodeProfile,
  petSignal: PetCommercialSignal,
): boolean {
  if (profile.groupKey !== 'alimentos_pet') return true;
  const key = profile.productTypeKey;

  // Isolamento estrito cão vs gato
  if (key.endsWith('_caes') && petSignal.hasCat && !petSignal.hasDog) {
    return false;
  }
  if (key.endsWith('_gatos') && petSignal.hasDog && !petSignal.hasCat) {
    return false;
  }

  // Separação físico-comercial: seca vs úmida/sachê/petisco
  if (key === 'alimentos_pet__racao_caes' || key === 'alimentos_pet__racao_gatos') {
    if (petSignal.isWetOrTreat) {
      return false;
    }
  }
  if (key === 'alimentos_pet__petisco_sache_caes' || key === 'alimentos_pet__petisco_sache_gatos') {
    if (petSignal.isHeavyDryPack) {
      return false;
    }
  }

  return true;
}

function classifyPetWetOrTreatDeterministic(params: {
  petSignal: PetCommercialSignal;
  activeTaxonomyKeys: ReadonlySet<string>;
  allowedCandidates: ReadonlySet<string> | null;
}): { mapped_product_type_key: string; confidence: number } | null {
  const { petSignal, activeTaxonomyKeys, allowedCandidates } = params;
  if (!petSignal.isPetContext || !petSignal.isWetOrTreat) return null;

  const pick = (key: string) => {
    if (!activeTaxonomyKeys.has(key)) return null;
    if (allowedCandidates && allowedCandidates.size > 0 && !allowedCandidates.has(key)) {
      return null;
    }
    return { mapped_product_type_key: key, confidence: 0.94 };
  };

  if (petSignal.hasDog && !petSignal.hasCat) {
    return pick('alimentos_pet__petisco_sache_caes');
  }
  if (petSignal.hasCat && !petSignal.hasDog) {
    return pick('alimentos_pet__petisco_sache_gatos');
  }
  return null;
}

function stripTrailingPurposeClause(textExactNorm: string): string {
  return textExactNorm.replace(/\s+\b(?:para|p)\b\s+.*$/, '').trim();
}

interface SkuPhysicalMeasureSignal {
  hasVolume: boolean;
  hasMass: boolean;
  hasUnit: boolean;
  massGrams: number | null;
  isDrySachetOrPowder: boolean;
}

function extractSkuPhysicalMeasureSignal(
  title: string,
  measurementUnit?: string | null,
  unitMultiplier?: number | null,
  network?: StoreSkuIndexNetworkSlug,
): SkuPhysicalMeasureSignal {
  const norm = normalizeAsciiLower(title);
  const unitClean = (measurementUnit ?? '').trim().toLowerCase();

  // No Shopify (`stmarche`), `measurement_unit: 'kg'/'g'` armazenado antes do fix representa peso bruto de frete
  // (inclusive em garrafas de vinho, azeite, detergente e bebidas). Só considerar massa se vier no título.
  const isShopifyFreightMeta = network === 'stmarche';

  let hasVolume = unitClean === 'ml' || unitClean === 'l' || unitClean === 'lt';
  let hasMass = !isShopifyFreightMeta && (unitClean === 'g' || unitClean === 'gr' || unitClean === 'kg');
  let hasUnit = unitClean === 'un' || unitClean === 'und';
  let massGrams: number | null = null;

  if (!isShopifyFreightMeta) {
    if (unitClean === 'g' || unitClean === 'gr') {
      if (typeof unitMultiplier === 'number' && unitMultiplier > 0) massGrams = unitMultiplier;
    } else if (unitClean === 'kg') {
      if (typeof unitMultiplier === 'number' && unitMultiplier > 0) massGrams = unitMultiplier * 1000;
    }
  }

  const foldedTitle = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const volRegex = /(?<![a-z0-9])\d+(?:[.,]\d+)?\s*(?:ml|l|lt|litro|litros)(?![a-z])/i;
  if (volRegex.test(foldedTitle)) {
    hasVolume = true;
  }

  // Ignora ocorrências nutricionais (ex.: "15g de proteina", "21g proteina") e exige word boundary
  // ASCII após remover acentos (impede "14 Grãos" -> "14 graos" de casar "gr").
  const massMatches = Array.from(
    foldedTitle.matchAll(/(?<![a-z0-9])(\d+(?:[.,]\d+)?)\s*(kg|g|gr|gramas?)(?![a-z])/gi),
  );
  let lastValidGrams: number | null = null;
  for (const m of massMatches) {
    const val = Number.parseFloat(m[1]!.replace(',', '.'));
    if (!Number.isFinite(val) || val <= 0) continue;
    const unitRaw = m[2]!.toLowerCase();
    const afterMatch = foldedTitle.slice((m.index ?? 0) + m[0].length);
    if (
      unitRaw !== 'kg' &&
      /^\s+(?:de\s+)?(?:proteinas?|protein|prot\b|colagenos?|collagen|fibras?|acucar(?:es)?|carboidratos?|carb(?:s)?|bcaa|creatina|cafeina|sodio|gorduras?)\b/i.test(
        afterMatch,
      )
    ) {
      continue;
    }
    lastValidGrams = unitRaw === 'kg' ? val * 1000 : val;
  }
  if (lastValidGrams !== null) {
    hasMass = true;
    massGrams = massGrams ?? lastValidGrams;
  }
  if (/(?<![a-z0-9])\d+\s*(?:un|und|unid|unidades|saches?|saquinhos?|envelopes?|capsulas?|tabletes?|rolos?)(?![a-z])/i.test(foldedTitle)) {
    hasUnit = true;
  }

  const isDrySachetOrPowder =
    /\b(?:sache|saches|saquinho|saquinhos|envelope|envelopes|infusao|soluvel|em\s+po|flocos|granulado|desidratad[oa]|folhas\s+secas|capsula|capsulas)\b/.test(
      norm,
    ) ||
    (!hasVolume && /\btostado\b/.test(norm) && /\b(?:cha|mate|matte|erva)\b/.test(norm)) ||
    (!hasVolume && massGrams !== null && massGrams > 0 && massGrams <= 80 && /\b(?:cha|sopa|caldo|tempero|gelatina)\b/.test(norm));

  return { hasVolume, hasMass, hasUnit, massGrams, isDrySachetOrPowder };
}

/**
 * Palavras conceituais de produto processado/derivado/saborizado que jamais podem casar
 * com nós `fresh_in_natura` (ex.: tempero de sal e limão, tortinha de limão, pastilha sabor limão,
 * batata chips, batata congelada, azeitona recheada com limão, limão caviar).
 */
const PROCESSED_OR_FLAVORED_BLOCKER_FOR_FRESH =
  /\b(?:tempero|temperos|sal|ervas|moedor|pastilha|pastilhas|bala|balas|goma|gomas|chiclete|drops|torta|tortas|tortinha|quiche|empada|empadao|pastel|pasteis|esfiha|esfirra|pizza|pao|paes|baguete|focaccia|ciabatta|croissant|wrap|sanduiche|marmita|marmitas|marmitex|prato\s+pronto|refeicao\s+pronta|escondidinho|risoto|risotto|bolinho|bolinhos|croquete|coxinha|kibe|quibe|hamburguer|burger|almondega|empanado|empanada|bolo|bolos|biscoito|biscoitos|bolacha|bolachas|cookie|cookies|bisc|biscoit|rech|iog|iogur|iogurt|iogurte|iogurtes|bebida\s+lactea|shake|shakes|whey|wheyfer|proteina|proteinas|protein|proteico|proteica|choc|sorv|papinha|azeitona|recheada|recheado|molho|molhos|pesto|chutney|guacamole|homus|hummus|pate|pates|tapenade|bruschetta|pasta\s+de|creme\s+de|geleia|doce|doces|goiabada|bananada|cocada|pudim|flan|sobremesa|sobremesas|mousse|sorvete|picole|suco|sucos|nectar|refrigerante|refri|cha|chas|infusao|kombucha|kefir|smoothie|vitamina|energetico|isotonico|cerveja|vinho|espumante|sidra|cidra|licor|agua\s+de\s+coco|leite\s+de\s+coco|oleo\s+de\s+coco|coco\s+ralado|chips|chip|crispy|salgadinho|salgadinhos|snack|snacks|aperitivo|aperitivos|torresmo|torresmos|palha|congelado|congelada|congelados|congeladas|pre\s+frita|batata\s+frita|crinkle|rustica|rostie|rosti|palito|noisette|tubo|massa|massas|macarrao|fusilli|penne|espaguete|spaghetti|talharim|nhoque|ravioli|capeletti|lasanha|canelone|rondelli|pure|pures|sopa|sopas|caldo|caldos|farinha|farofa|granola|vinagre|azeite|detergente|sabao|desinfetante|limpador|shampoo|condicionador|sabonete|aromatizador|caviar|em\s+calda|calda|compota|lata|pelati|pelado|pelados|conserva|conservas|picles|pickles|cornichon|passa|passas|liofilizado|liofilizada|cristalizado|cristalizada|caramelizado|caramelizada|caponata|antepasto|antepastos|desidratado|desidratada|desidratados|desidratadas|em\s+po|sabor|aromatizado|aromatizada|areia|tostado|tostada|suplemento|suplementos|colageno|collagen|panetone|panettone|triturado|triturados|extrato|passata|polpa|ketchup|catchup|petit\s+suisse|danoninho|chambinho|batavinho|barrinha|barra|bebida|bebidas|leite|achocolatado|wafer|wafers|chocolate|chocolates|bombom|bombons)\b/;

/**
 * Sinais conceituais de peixaria fresca/resfriada/congelada ou prato cru que bloqueiam nós `canned_preserve`
 * (ex.: Posta de Atum Fresco, Filé de Atum Congelado, Ceviche de Atum).
 */
const FRESH_OR_RAW_SEAFOOD_BLOCKER_FOR_CANNED =
  /\b(?:fresco|fresca|resfriado|resfriada|congelado|congelada|posta|postas|ceviche|sashimi|carpaccio|in\s+natura|lombo\s+fresco|lombo\s+congelado)\b/;

function passesCulinaryFormGate(
  profile: CompiledTaxonomyNodeProfile,
  fullNameExactNorm: string,
  headInfo?: SyntacticHeadInfo,
  purposeStrippedExactNorm?: string,
): boolean {
  if (profile.culinaryFormClass === 'fresh_in_natura') {
    // Se a cabeça sintática pertence ao próprio nó in natura (ex.: "Tomate para Molho"),
    // cláusulas de finalidade após "para" não tornam o produto fresco um item processado.
    const headOwnsFreshNode =
      Boolean(headInfo?.leadingHeadToken) &&
      (profile.phraseTokens.has(headInfo!.leadingHeadToken) ||
        profile.distinctiveTokens.has(headInfo!.leadingHeadToken));
    const textForFreshCheck =
      headOwnsFreshNode && purposeStrippedExactNorm
        ? purposeStrippedExactNorm
        : fullNameExactNorm;

    const blockerMatches = textForFreshCheck.match(
      new RegExp(PROCESSED_OR_FLAVORED_BLOCKER_FOR_FRESH.source, 'g'),
    );
    if (blockerMatches) {
      const hasExternalBlocker = blockerMatches.some((matched) => {
        const matchedTokens = tokenizeMeaningful(matched, true);
        if (matchedTokens.length === 0) return true;
        return !matchedTokens.every((tok) => profile.phraseTokens.has(tok));
      });
      if (hasExternalBlocker) {
        return false;
      }
    }
    // Bloqueia pares condimentares `<ingrediente> e <tempero/erva>` (ex.: "sal e limao", "limao e ervas")
    if (/\b(?:sal|pimenta|alho|ervas|manjericao|oregano|alecrim)\s+e\s+/.test(textForFreshCheck) ||
        /\s+e\s+(?:ervas|sal|pimenta|alho|especiarias)\b/.test(textForFreshCheck)) {
      return false;
    }
  }

  if (
    profile.culinaryFormClass === 'canned_preserve' ||
    profile.productTypeKey.startsWith('conservas_de_pescados__')
  ) {
    if (FRESH_OR_RAW_SEAFOOD_BLOCKER_FOR_CANNED.test(fullNameExactNorm)) {
      return false;
    }
  }

  return true;
}

function passesPhysicalMeasureGate(
  profile: CompiledTaxonomyNodeProfile,
  signal: SkuPhysicalMeasureSignal,
): boolean {
  const onlyVolume =
    profile.culinaryFormClass === 'liquid_rtd' ||
    (profile.allowedMeasureFamilies.size === 1 && profile.allowedMeasureFamilies.has('volume'));

  if (onlyVolume) {
    if (signal.isDrySachetOrPowder && !signal.hasVolume) {
      return false;
    }
    if (signal.hasMass && !signal.hasVolume) {
      return false;
    }
  }

  if (profile.culinaryFormClass === 'fresh_in_natura') {
    if (signal.isDrySachetOrPowder) {
      return false;
    }
    if (signal.hasVolume && !signal.hasMass && !signal.hasUnit) {
      return false;
    }
  }

  const onlyMass =
    profile.allowedMeasureFamilies.size === 1 && profile.allowedMeasureFamilies.has('mass');
  if (onlyMass && signal.hasVolume && !signal.hasMass && profile.culinaryFormClass !== 'paste_creamy') {
    return false;
  }

  // Guardrail 4: nós alimentícios cuja família de medida NÃO inclui 'volume'
  // (ex.: `cafes_e_chas__cha_em_sache_infusao` com ['mass', 'unit']) rejeitam líquidos RTD (1L/ml)
  const disallowsVolume =
    profile.allowedMeasureFamilies.size > 0 && !profile.allowedMeasureFamilies.has('volume');
  if (
    disallowsVolume &&
    signal.hasVolume &&
    !signal.hasMass &&
    !signal.isDrySachetOrPowder &&
    profile.culinaryFormClass !== 'paste_creamy' &&
    profile.culinaryFormClass !== 'non_food'
  ) {
    return false;
  }

  return true;
}

function isProfileBlockedByLeadingProductHead(
  profile: CompiledTaxonomyNodeProfile,
  headInfo: SyntacticHeadInfo,
  knownProductHeadNouns?: ReadonlySet<string>,
): boolean {
  const lead = headInfo.leadingHeadToken;
  if (!lead) return false;
  const headsSet = knownProductHeadNouns ?? STRUCTURAL_PRODUCT_HEAD_NOUNS;
  if (!headsSet.has(lead)) return false;

  // O perfil é dono do substantivo-cabeça se o token é cabeça de alguma de suas frases canônicas
  // (evita que "molho de tomate" aceite cabeça "tomate" em "Tomate para Molho").
  if (profile.profileHeadTokens.has(lead)) {
    return false;
  }
  // Hiperônimos de subcategoria (ex.: "Biscoito Cookie", "Queijo Brie", "Pão Bisnaguinha")
  // só liberam nós cuja subcategoria contém aquele hiperônimo.
  if (HYPERNYM_SUBCATEGORY_HEADS.has(lead) && profile.subcategoriaTokens.has(lead)) {
    return false;
  }
  // Caso contrário, a cabeça sintática pertence a outro tipo/forma de produto
  // (ex.: "Torrada Peito de Peru" -> torrada; "Cappuccino Cookies Cream" -> cappuccino;
  // "Creme Castanha de Caju" -> creme; "Doce de Leite" -> doce != geleia).
  return true;
}

function isNegativeKeywordMatched(
  profile: CompiledTaxonomyNodeProfile,
  fullNamePadded: string,
  fullNameExactPadded: string,
  purposeStrippedPadded: string,
  purposeStrippedExactPadded: string,
  headInfo: SyntacticHeadInfo,
): boolean {
  const headOwnsFreshPurpose =
    profile.culinaryFormClass === 'fresh_in_natura' &&
    Boolean(headInfo.leadingHeadToken) &&
    (profile.phraseTokens.has(headInfo.leadingHeadToken) ||
      profile.distinctiveTokens.has(headInfo.leadingHeadToken));

  const targetSing = headOwnsFreshPurpose ? purposeStrippedPadded : fullNamePadded;
  const targetExact = headOwnsFreshPurpose ? purposeStrippedExactPadded : fullNameExactPadded;

  for (const neg of profile.negativePhrases) {
    if (containsWholePhrase(targetSing, neg) || containsWholePhrase(targetExact, neg)) {
      return true;
    }
  }
  return false;
}

/**
 * Valida se o título de um SKU é semanticamente compatível com um perfil de nó candidato
 * (usado para blindar sugestões automáticas da Camada 1 e Camada 2 contra contaminação).
 */
function isSkuTitleCompatibleWithProfile(params: {
  network: StoreSkuIndexNetworkSlug;
  storeProductName: string;
  brand?: string | null;
  measurementUnit?: string | null;
  unitMultiplier?: number | null;
  storeCategoryPaths?: ReadonlyArray<string>;
  profile: CompiledTaxonomyNodeProfile;
  knownProductHeadNouns?: ReadonlySet<string>;
  requireDistinctiveToken: boolean;
}): boolean {
  const fullPhraseInfo = normalizePhraseWithSingular(params.storeProductName);
  if (!fullPhraseInfo.singularNorm) return false;
  const fullNamePadded = ` ${fullPhraseInfo.singularNorm} `;
  const fullNameExactPadded = ` ${fullPhraseInfo.exactNorm} `;

  const brandStripped = subtractBrandFromProductName(params.storeProductName, params.brand);
  const headInfo = analyzeSyntacticHead(brandStripped);
  const rawPurposeStripped =
    stripTrailingPurposeClause(normalizeAsciiLower(params.storeProductName)) || params.storeProductName;
  const purposeStrippedInfo = normalizePhraseWithSingular(rawPurposeStripped);
  const purposeStrippedSing = purposeStrippedInfo.singularNorm || fullPhraseInfo.singularNorm;
  const purposeStrippedExact = purposeStrippedInfo.exactNorm || fullPhraseInfo.exactNorm;

  // 1) Veto rígido por negative_keywords / excluded_terms
  if (
    isNegativeKeywordMatched(
      params.profile,
      fullNamePadded,
      fullNameExactPadded,
      ` ${purposeStrippedSing} `,
      ` ${purposeStrippedExact} `,
      headInfo,
    )
  ) {
    return false;
  }

  // 2) Gates estruturais globais: físico, forma culinária, espécie proteica, pet e cabeça sintática líder
  const measureSignal = extractSkuPhysicalMeasureSignal(
    params.storeProductName,
    params.measurementUnit,
    params.unitMultiplier,
    params.network,
  );
  if (!passesPhysicalMeasureGate(params.profile, measureSignal)) {
    return false;
  }
  if (!passesCulinaryFormGate(params.profile, fullPhraseInfo.exactNorm, headInfo, purposeStrippedExact)) {
    return false;
  }
  const titleSpecies = detectTitleProteinSpecies(fullPhraseInfo.exactNorm);
  if (!passesProteinSpeciesGate(params.profile, titleSpecies)) {
    return false;
  }
  const categoryNorm = normalizeAsciiLower((params.storeCategoryPaths ?? []).join(' '));
  const petSignal = analyzePetCommercialSignal({
    storeProductName: params.storeProductName,
    fullNameExactNorm: fullPhraseInfo.exactNorm,
    categoryNorm,
    measureSignal,
  });
  if (!passesPetPhysicalCommercialGate(params.profile, petSignal)) {
    return false;
  }
  if (isProfileBlockedByLeadingProductHead(params.profile, headInfo, params.knownProductHeadNouns)) {
    return false;
  }
  if (
    !passesStructuralSemanticGuardrails({
      profile: params.profile,
      storeProductName: params.storeProductName,
      fullNameExactNorm: fullPhraseInfo.exactNorm,
      purposeStrippedExactNorm: purposeStrippedExact,
      categoryNorm,
      headInfo,
    })
  ) {
    return false;
  }

  if (!params.requireDistinctiveToken) {
    return true;
  }

  // 3) Para Camada 2 automática, exige que o núcleo do título compartilhe ao menos 1 token distintivo do nó
  const strippedInfo = normalizePhraseWithSingular(brandStripped);
  const titleTokens = new Set<string>([
    ...strippedInfo.meaningfulTokens,
    ...fullPhraseInfo.meaningfulTokens,
  ]);

  let matchedDistinctive = false;
  for (const dt of params.profile.distinctiveTokens) {
    if (headInfo.headTokens.has(dt) || (!headInfo.hasModifierBoundary && titleTokens.has(dt))) {
      matchedDistinctive = true;
      break;
    }
  }
  return matchedDistinctive;
}

function subtractBrandFromProductName(storeProductName: string, brand?: string | null): string {
  if (!brand || typeof brand !== 'string' || !brand.trim()) return storeProductName;
  const normName = normalizeAsciiLower(storeProductName);
  const normBrand = normalizeAsciiLower(brand);
  if (!normName || !normBrand) return storeProductName;

  const brandTokens = normBrand.split(' ').filter((t) => t.length >= 2);
  if (brandTokens.length === 0) return storeProductName;

  // Remove a sequência exata da marca (como tokens inteiros) primeiro
  const paddedName = ` ${normName} `;
  const brandSpan = ` ${normBrand} `;
  let stripped = paddedName;
  if (stripped.includes(brandSpan)) {
    stripped = stripped.split(brandSpan).join(' ').replace(/\s+/g, ' ').trim();
  } else {
    // Remove tokens individuais da marca apenas se não forem substantivos genéricos de produto
    const brandSet = new Set(brandTokens);
    const kept = normName.split(' ').filter((tok) => !brandSet.has(tok));
    stripped = kept.join(' ').trim();
  }

  const remainingMeaningful = tokenizeMeaningful(stripped, true);
  return remainingMeaningful.length >= 1 ? stripped : storeProductName;
}

interface SyntacticHeadInfo {
  headSpanSing: string;
  headTokens: ReadonlySet<string>;
  leadingHeadToken: string;
  hasModifierBoundary: boolean;
}

function analyzeSyntacticHead(textForMatch: string): SyntacticHeadInfo {
  const norm = normalizeAsciiLower(textForMatch);
  if (!norm) {
    return { headSpanSing: '', headTokens: new Set(), leadingHeadToken: '', hasModifierBoundary: false };
  }
  const rawTokens = norm.split(' ');
  const headSingTokens: string[] = [];
  const headMeaningfulList: string[] = [];
  const headMeaningful = new Set<string>();
  let hasModifierBoundary = false;

  for (let i = 0; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i]!;
    const sing = singularizePtToken(tok);

    if (MODIFIER_STRONG_PREPOSITIONS.has(tok) && headMeaningful.size > 0) {
      hasModifierBoundary = true;
      break;
    }

    if (MODIFIER_DE_PREPOSITIONS.has(tok) && headMeaningful.size > 0) {
      // Só cria fronteira de modificador se houver ao menos um núcleo real (não-recipiente/não-corte) antes de `de`
      const hasRealHeadNoun = Array.from(headMeaningful).some(
        (h) => !CONTAINER_OR_CUT_HEAD_WORDS.has(h),
      );
      if (hasRealHeadNoun) {
        hasModifierBoundary = true;
        break;
      }
    }

    headSingTokens.push(sing);
    if (
      tok.length >= 2 &&
      !/^\d+$/.test(tok) &&
      !/^\d+(g|gr|kg|ml|l|lt|un|und|cm|mm)$/.test(tok) &&
      !PT_STOPWORDS.has(tok) &&
      !PT_STOPWORDS.has(sing)
    ) {
      headMeaningful.add(sing);
      headMeaningfulList.push(sing);
    }
  }

  const leadingHeadToken =
    headMeaningfulList.find(
      (tok) => !CONTAINER_OR_CUT_HEAD_WORDS.has(tok) && !LEADING_NON_HEAD_ADJECTIVES.has(tok),
    ) ?? '';

  return {
    headSpanSing: headSingTokens.join(' '),
    headTokens: headMeaningful,
    leadingHeadToken,
    hasModifierBoundary,
  };
}

function isBlockedAsPostPrepositionModifier(
  phrase: CompiledPhrase,
  profile: CompiledTaxonomyNodeProfile,
  headInfo: SyntacticHeadInfo,
): boolean {
  if (!headInfo.hasModifierBoundary || headInfo.headTokens.size === 0) {
    return false;
  }
  const headPadded = ` ${headInfo.headSpanSing} `;
  // Se a frase inteira aparece no núcleo (antes da preposição), é válida
  if (containsWholePhrase(headPadded, phrase.singularNorm)) {
    return false;
  }
  // Para frases compostas (ex.: "molho de tomate" vs "Tomate para Molho"),
  // o substantivo cabeça da própria frase (`phrase.tokens[0]`) precisa estar no núcleo pré-preposição.
  const phraseHeadTok =
    phrase.tokens.find((tok) => !CONTAINER_OR_CUT_HEAD_WORDS.has(tok)) ?? phrase.tokens[0];
  if (phraseHeadTok && headInfo.headTokens.has(phraseHeadTok)) {
    return false;
  }
  // Verifica se algum núcleo substantivo antes da preposição é cabeça de frase do nó candidato
  for (const headTok of headInfo.headTokens) {
    if (CONTAINER_OR_CUT_HEAD_WORDS.has(headTok) || LEADING_NON_HEAD_ADJECTIVES.has(headTok)) continue;
    if (profile.profileHeadTokens.has(headTok)) {
      return false;
    }
    if (HYPERNYM_SUBCATEGORY_HEADS.has(headTok) && profile.subcategoriaTokens.has(headTok)) {
      return false;
    }
  }
  // A frase só casou após preposição de modificador (ex.: "Tomate para Molho" -> "molho de tomate",
  // "Vinagre de Vinho Tinto" -> "vinho tinto", "Pipoca sabor Manteiga" -> "manteiga",
  // "Atum em Azeite" -> "azeite", "Sopa Creme de Cebola" -> "cebola")
  return true;
}

const NON_ALCOHOL_FOOD_OR_HYGIENE_BLOCKER =
  /\b(?:vinagre|molho|geleia|suco|nectar|biscoito|bolacha|salgadinho|pipoca|queijo|salame|copa|azeite|alface|iceberg|sorvete|picole|gelo|cha\s+gelado|iced\s+tea|cafe|bala|chiclete|chocolate|bombom|panetone|bolo|enxaguante|desodorante|sabonete|shampoo|condicionador|pasta\s+de\s+dente|gel\s+dental|farinha|pao|carne|frango|marmita|tempero|caldo|pernil|lombo|pancet+a|suino|suina|costela|costelinha|bife|picanha|alcatra|maminha|linguica|bacon|presunto|esponja|scotch\s*-?\s*brite)\b/;

const WHITE_WINE_GRAPE_PATTERN =
  /\b(?:sauvignon\s+blanc|chardonnay|pinot\s+grigio|pinot\s+gris|riesling|torrontes|alvarinho|albarino|chenin\s+blanc|viognier|gewurztraminer|semillon|vermentino|gruner\s+veltliner|moscato|moscatel|trebbiano|garganega|verdejo|vinho\s+verde)\b/;

const RED_WINE_GRAPE_PATTERN =
  /\b(?:cabernet\s+sauvignon|cabernet\s+franc|cabernet|malbec|merlot|carmenere|pinot\s+noir|syrah|shiraz|tannat|tempranillo|sangiovese|chianti|nebbiolo|barolo|brunello|barbera|primitivo|zinfandel|grenache|garnacha|mourvedre|monastrell|touriga\s+nacional|baga|bonarda|petit\s+verdot|nero\s+d\s*avola|montepulciano|valpolicella|amarone|bordeaux|rioja)\b/;

function normalizeTextPreservingNumericPunctuation(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detecta marcadores conceituais de cerveja sem álcool preservando pontuação numérica
 * (`0.0`, `0,0`, `0%`, `0.0%`, `0,0%`, `sem alcool`, `zero alcool`, `zero`, `cerveja 0`,
 * `s/ alc`, `nao alcoolica`, `alcohol free`), com fronteiras seguras para não confundir
 * volumes (`350ml`, `600ml`) nem atributos nutricionais (`zero acucar`, `zero gluten`, `zero carb`).
 */
export function hasBeerAlcoholFreeMarker(rawText: string): boolean {
  const norm = normalizeTextPreservingNumericPunctuation(rawText);
  if (!norm) return false;
  if (
    /\b(?:sem\s+alc(?:ool)?|zero\s+alc(?:ool)?|nao[\s-]*alcoolic[oa]?|non[\s-]*alcoholic|s\s*\/\s*alc(?:ool)?|s\s+alc(?:ool)?|desalcoolizad[oa]?|alcool[\s-]*free|alcohol[\s-]*free|sin[\s-]*alcohol)\b/.test(
      norm,
    )
  ) {
    return true;
  }
  // 0.0 / 0,0 / 0.0% / 0,0% / 0% isolados (evita 350ml, 600ml, 10%, 4,0%, 350.0)
  if (/(?:^|[^0-9.,])0(?:[.,]0)?%(?=$|[^0-9])/.test(norm)) {
    return true;
  }
  if (/(?:^|[^0-9.,])0[.,]0(?=$|[^0-9])/.test(norm)) {
    return true;
  }
  // "cerveja 0" / "chopp 0" com 0 isolado (evita "0,5l", "0,35l")
  if (/\b(?:cerveja|cerv\.?|chopp|chope)\s+0(?=$|[^0-9.,])/.test(norm)) {
    return true;
  }
  // "zero" ou "cero" sem sufixo nutricional/calórico (ex.: "zero acucar", "zero gluten", "zero carb")
  if (
    /\b(?:zero|cero)\b(?!\s+(?:de\s+)?(?:acucar(?:es)?|azucar|gluten|carb(?:o(?:idratos?)?)?|calor(?:ias?)?|kcal|sodio|gorduras?|lactose))/.test(
      norm,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Detecta teor alcoólico explícito positivo (> 0%) no título de uma cerveja
 * (ex.: `4,5%`, `5%`, `5.0% ABV`, `alc 4.8%`), ignorando `0%`, `100% malte` e descontos (`20% off`).
 */
export function hasExplicitPositiveAbvMarker(rawText: string): boolean {
  const norm = normalizeTextPreservingNumericPunctuation(rawText);
  if (!norm) return false;

  const percentRegex =
    /(?:^|[^0-9.,])(\d{1,2}(?:[.,]\d{1,2})?)\s*%(?:\s*(?:abv|vol|alc(?:ool)?|gl))?(?=$|[^a-z0-9])/g;
  let match: RegExpExecArray | null;
  while ((match = percentRegex.exec(norm)) !== null) {
    const value = Number(match[1]!.replace(',', '.'));
    if (!Number.isFinite(value) || value <= 0 || value > 20) continue;
    const afterSlice = norm.slice(match.index + match[0].length, match.index + match[0].length + 24);
    if (/^\s*(?:off|desc|desconto|malte|puro|cevada|trigo|natural|gratis)\b/.test(afterSlice)) {
      continue;
    }
    return true;
  }

  const abvRegex = /\b(?:abv|teor\s+alcoolico|alc\.?)\s*[:=]?\s*(\d{1,2}(?:[.,]\d{1,2})?)\b/g;
  let abvMatch: RegExpExecArray | null;
  while ((abvMatch = abvRegex.exec(norm)) !== null) {
    const value = Number(abvMatch[1]!.replace(',', '.'));
    if (Number.isFinite(value) && value > 0 && value <= 20) return true;
  }
  return false;
}

/**
 * Trava conceitual contra herança de GTIN contraditório entre cerveja alcoólica e sem álcool:
 * - Impede aplicar GTIN mapeado como `cervejas__cerveja_sem_alcool` em SKU cujo título indica
 *   cerveja alcoólica (ABV > 0% explícito ou ausência total de qualquer marcador sem álcool).
 * - Impede também o sentido inverso (GTIN de cerveja alcoólica sobrescrevendo título explícito
 *   `0.0%` / `sem alcool` / `zero`).
 */
export function isContradictoryBeerAlcoholGtinMapping(params: {
  gtinMappedKey: string;
  storeProductName: string;
  storeCategoryPaths?: ReadonlyArray<string>;
}): boolean {
  const key = params.gtinMappedKey.trim().toLowerCase();
  if (!key.startsWith('cervejas__')) return false;
  const rawTitle = params.storeProductName.trim();
  if (!rawTitle) return false;

  const titleHasAlcoholFree = hasBeerAlcoholFreeMarker(rawTitle);
  const titleHasPositiveAbv = hasExplicitPositiveAbvMarker(rawTitle);

  if (key === 'cervejas__cerveja_sem_alcool') {
    if (titleHasPositiveAbv) return true;
    const categoryText = (params.storeCategoryPaths ?? []).join(' ');
    const categoryHasAlcoholFree = hasBeerAlcoholFreeMarker(categoryText);
    return !titleHasAlcoholFree && !categoryHasAlcoholFree;
  }

  // GTIN de cerveja alcoólica vs título explicitamente sem álcool
  return titleHasAlcoholFree && !titleHasPositiveAbv;
}

/**
 * Cascatas determinísticas de bebidas alcoólicas com precedência estrita por especificidade
 * usando EXCLUSIVAMENTE as chaves canônicas oficiais do Bloco 1.
 */
function classifyAlcoholicBeverageCascade(params: {
  rawStoreProductName: string;
  fullNameNorm: string;
  categoryNorm: string;
  headInfo: SyntacticHeadInfo;
  measureSignal: SkuPhysicalMeasureSignal;
  activeTaxonomyKeys: ReadonlySet<string>;
  allowedCandidates: ReadonlySet<string> | null;
}): { mapped_product_type_key: string; confidence: number } | null {
  const {
    rawStoreProductName,
    fullNameNorm,
    categoryNorm,
    headInfo,
    measureSignal,
    activeTaxonomyKeys,
    allowedCandidates,
  } = params;
  if (!fullNameNorm) return null;
  if (hasBazaarUtensilHeadOrPhrase(headInfo, fullNameNorm)) return null;
  if (SCOTCH_BRITE_OR_SPONGE_PATTERN.test(fullNameNorm)) return null;
  // Uva in natura (ex.: "UVA MOSCATEL kg") nunca entra em vinhos
  if (
    headInfo.leadingHeadToken === 'uva' &&
    !/\b(?:vinho|espumante|prosecco|champagne|frisante)\b/.test(fullNameNorm)
  ) {
    return null;
  }
  if (measureSignal.isDrySachetOrPowder && !measureSignal.hasVolume) return null;
  if (measureSignal.hasMass && !measureSignal.hasVolume) return null;
  if (NON_ALCOHOL_FOOD_OR_HYGIENE_BLOCKER.test(fullNameNorm)) return null;

  const pick = (key: string, confidence: number) => {
    if (!activeTaxonomyKeys.has(key)) return null;
    if (allowedCandidates && !allowedCandidates.has(key)) return null;
    return { mapped_product_type_key: key, confidence };
  };

  const combinedCtx = `${fullNameNorm} ${categoryNorm}`;

  // 1) CASCATA DE CERVEJAS (estritamente as 10 chaves canônicas, 100% conceitual — zero marcas comerciais)
  const looksLikeBeer =
    /\b(?:cerveja|chopp|chope|pilsen|pilsener|pilsner|lager|puro\s+malte|puromalte|ipa|neipa|apa|weiss|weissbier|hefeweizen|weizen|witbier|stout|porter|malzbier|dunkel|schwarzbier|bock|pale\s+ale|amber\s+ale|amber\s+lager|red\s+ale|vienna\s+lager|blond\s+ale|blonde\s+ale|dubbel|tripel|quadrupel|sour\s+beer|catharina\s+sour)\b/.test(
      fullNameNorm,
    ) ||
    (/\bcervejas?\b/.test(categoryNorm) && !/\b(?:vinho|espumante|gin|vodka|whisky|cachaca|licor|refrigerante|agua|suco)\b/.test(fullNameNorm));

  if (looksLikeBeer) {
    // 1.1 Sem álcool (prioridade máxima — antes de qualquer estilo: Lager, Pilsen, IPA, Weiss, Malzbier etc.)
    if (
      hasBeerAlcoholFreeMarker(rawStoreProductName) &&
      !hasExplicitPositiveAbvMarker(rawStoreProductName)
    ) {
      const m = pick('cervejas__cerveja_sem_alcool', 0.96);
      if (m) return m;
    }
    // 1.2 Leve / Low Carb / Sem Glúten
    if (/\b(?:sem\s+gluten|s\s+gluten|gluten\s+free|low\s+carb|zero\s+acucar|baixas\s+calorias|light|leve|ultra)\b/.test(fullNameNorm)) {
      const m = pick('cervejas__cerveja_leve_low_carb_sem_gluten', 0.95);
      if (m) return m;
    }
    // 1.3 Estilos específicos
    if (/\b(?:neipa|dipa|ipa|apa|india\s+pale\s+ale|american\s+pale\s+ale|session\s+ipa|double\s+ipa|hazy\s+ipa)\b/.test(fullNameNorm)) {
      const m = pick('cervejas__cerveja_artesanal_ipa', 0.94);
      if (m) return m;
    }
    if (/\b(?:weiss|weissbier|hefeweizen|weizen|weizenbier|witbier|white\s+beer|de\s+trigo)\b/.test(fullNameNorm)) {
      const m = pick('cervejas__cerveja_trigo_weiss_witbier', 0.94);
      if (m) return m;
    }
    if (/\b(?:stout|porter|malzbier|dunkel|schwarzbier|bock|escura|preta)\b/.test(fullNameNorm)) {
      const m = pick('cervejas__cerveja_escura_stout_malzbier', 0.94);
      if (m) return m;
    }
    if (/\b(?:belga|belgian|blond\s+ale|blonde\s+ale|dubbel|tripel|quadrupel|abadia|trapista)\b/.test(fullNameNorm)) {
      const m = pick('cervejas__cerveja_belga_abadia_blond', 0.93);
      if (m) return m;
    }
    if (/\b(?:pale\s+ale|amber\s+ale|amber\s+lager|red\s+ale|vienna\s+lager|vienna|golden\s+ale|marzen)\b/.test(fullNameNorm)) {
      const m = pick('cervejas__cerveja_pale_amber_red_vienna', 0.93);
      if (m) return m;
    }
    if (/\b(?:puro\s+malte|puromalte|lager|helles|dortmunder)\b/.test(fullNameNorm)) {
      const m = pick('cervejas__cerveja_lager_puro_malte', 0.91);
      if (m) return m;
    }
    if (/\b(?:pilsen|pilsener|pilsner)\b/.test(fullNameNorm)) {
      const m = pick('cervejas__cerveja_pilsen', 0.9);
      if (m) return m;
    }
    if (
      /\b(?:sour|catharina\s+sour|gose|lambic|kriek|saison|barley\s+wine|kolsch|altbier|rauchbier|farmhouse|fruit\s+beer|radler|artesanal|artesanais|especial|especiais|craft)\b/.test(
        fullNameNorm,
      )
    ) {
      const m = pick('cervejas__cerveja_outras_especiais', 0.89);
      if (m) return m;
    }
    // 1.4 Fallback padrão para cervejas sem estilo artesanal/especial explícito: Lager / Puro Malte
    const fallbackBeer =
      pick('cervejas__cerveja_lager_puro_malte', 0.88) ??
      pick('cervejas__cerveja_outras_especiais', 0.8);
    if (fallbackBeer) return fallbackBeer;
  }

  // 2) CASCATA DE VINHOS E ESPUMANTES (5 nós canônicos + dicionário de uvas, zero marcas comerciais)
  const looksLikeWine =
    /\b(?:vinho|espumante|prosecco|champagne|cava|frisante|lambrusco|vinho\s+do\s+porto|porto\s+(?:ruby|tawny|white|lbv)|jerez|sherry|marsala)\b/.test(
      fullNameNorm,
    ) ||
    WHITE_WINE_GRAPE_PATTERN.test(fullNameNorm) ||
    RED_WINE_GRAPE_PATTERN.test(fullNameNorm) ||
    (/\b(?:vinhos?|espumantes?|adega)\b/.test(categoryNorm) && !/\b(?:cerveja|gin|vodka|whisky|cachaca|rum|tequila)\b/.test(fullNameNorm));

  if (looksLikeWine) {
    const hasExplicitSparklingSignal =
      /\b(?:espumante|prosecco|champagne|cava|brut|extra\s+brut|frisante|lambrusco|asti)\b/.test(
        fullNameNorm,
      );
    const hasStillWineColorOrGrape =
      /\b(?:branco|white|tinto|red|rouge|rosso|rose|rosado|blush)\b/.test(fullNameNorm) ||
      WHITE_WINE_GRAPE_PATTERN.test(fullNameNorm) ||
      RED_WINE_GRAPE_PATTERN.test(fullNameNorm);
    const hasAmbiguousSparklingSweetness = /\b(?:demi\s+sec|nature)\b/.test(fullNameNorm);

    if (
      hasExplicitSparklingSignal ||
      (hasAmbiguousSparklingSweetness && (!/\bvinho\b/.test(fullNameNorm) || !hasStillWineColorOrGrape))
    ) {
      const m = pick('vinhos_e_espumantes__espumante', 0.95);
      if (m) return m;
    }
    if (/\b(?:vinho\s+do\s+porto|porto\s+(?:ruby|tawny|white|lbv)|jerez|sherry|vinho\s+madeira|marsala|licoroso|colheita\s+tardia|late\s+harvest|vinho\s+laranja|vinho\s+sem\s+alcool)\b/.test(fullNameNorm)) {
      const m = pick('vinhos_e_espumantes__vinho_outros_licorosos', 0.94);
      if (m) return m;
    }
    if (/\b(?:rose|rosado|blush)\b/.test(fullNameNorm)) {
      const m = pick('vinhos_e_espumantes__vinho_rose', 0.95);
      if (m) return m;
    }
    if (/\b(?:branco|white)\b/.test(fullNameNorm) || WHITE_WINE_GRAPE_PATTERN.test(fullNameNorm)) {
      const m = pick('vinhos_e_espumantes__vinho_branco_rose', 0.94);
      if (m) return m;
    }
    if (/\b(?:tinto|red|rouge|rosso)\b/.test(fullNameNorm) || RED_WINE_GRAPE_PATTERN.test(fullNameNorm)) {
      const m = pick('vinhos_e_espumantes__vinho_tinto', 0.94);
      if (m) return m;
    }
    if (/\bvinho\b/.test(fullNameNorm)) {
      const fallbackWine = pick('vinhos_e_espumantes__vinho_outros_licorosos', 0.84);
      if (fallbackWine) return fallbackWine;
    }
  }

  // 3) CASCATA DE DESTILADOS E DRINKS (7 nós canônicos, 100% conceitual — zero marcas comerciais)
  const looksLikeSpirit =
    /\b(?:bebida\s+mista|drink\s+pronto|cocktail\s+pronto|coquetel\s+pronto|gin\s+tonica\s+lata|hard\s+seltzer|spritz\s+pronto|moscow\s+mule\s+lata|caipirinha\s+pronta|gin|gim|london\s+dry|vodka|wodka|vodca|whisky|whiskey|scotch|bourbon|single\s+malt|cachaca|aguardente|pinga|licor|aperitivo|vermute|vermouth|bitter|amaro|limoncello|rum|tequila|saque|sake|conhaque|cognac|brandy|pisco|grappa|mezcal|steinhager)\b/.test(
      fullNameNorm,
    ) ||
    (/\b(?:destilados?|drinks?)\b/.test(combinedCtx) && !/\b(?:cerveja|vinho|espumante)\b/.test(fullNameNorm));

  if (looksLikeSpirit) {
    if (/\b(?:bebida\s+mista|drink\s+pronto|cocktail\s+pronto|coquetel\s+pronto|gin\s+tonica\s+lata|hard\s+seltzer|spritz\s+pronto|moscow\s+mule\s+lata|caipirinha\s+pronta)\b/.test(fullNameNorm)) {
      const m = pick('destilados_e_drinks__bebida_mista_pronta', 0.95);
      if (m) return m;
    }
    if (/\b(?:gin|gim|london\s+dry)\b/.test(fullNameNorm) && !/\bginger\b/.test(fullNameNorm)) {
      const m = pick('destilados_e_drinks__gin', 0.94);
      if (m) return m;
    }
    if (/\b(?:vodka|wodka|vodca)\b/.test(fullNameNorm)) {
      const m = pick('destilados_e_drinks__vodka', 0.94);
      if (m) return m;
    }
    if (/\b(?:whisky|whiskey|scotch|bourbon|single\s+malt)\b/.test(fullNameNorm)) {
      const m = pick('destilados_e_drinks__whisky', 0.94);
      if (m) return m;
    }
    if (/\b(?:cachaca|aguardente\s+de\s+cana|pinga)\b/.test(fullNameNorm)) {
      const m = pick('destilados_e_drinks__cachaca', 0.94);
      if (m) return m;
    }
    if (/\b(?:licor|aperitivo|vermute|vermouth|bitter|amaro|limoncello)\b/.test(fullNameNorm)) {
      const m = pick('destilados_e_drinks__licor_aperitivo', 0.93);
      if (m) return m;
    }
    if (/\b(?:rum|tequila|saque|sake|conhaque|cognac|brandy|pisco|grappa|mezcal|steinhager|aguardente)\b/.test(fullNameNorm)) {
      const m = pick('destilados_e_drinks__destilado', 0.9);
      if (m) return m;
    }
  }

  return null;
}

/**
 * Qualificadores conceituais restritivos/funcionais (100% genéricos, zero marcas):
 * Quando presentes no título do SKU, dão precedência determinística a folhas-irmãs que
 * explicitamente codificam o qualificador sobre folhas genéricas do mesmo grupo.
 */
const RESTRICTIVE_QUALIFIER_SPECS: ReadonlyArray<{
  readonly titlePattern: RegExp;
  readonly profileTokens: ReadonlyArray<string>;
}> = [
  { titlePattern: /\b(?:sem\s+gluten|gluten\s+free|low\s+carb)\b/, profileTokens: ['gluten', 'low', 'carb'] },
  { titlePattern: /\b(?:sem\s+alcool|zero\s+alcool|nao\s+alcoolic[oa])\b/, profileTokens: ['alcool'] },
  { titlePattern: /\b(?:sem\s+lactose|zero\s+lactose)\b/, profileTokens: ['lactose'] },
  { titlePattern: /\b(?:zero\s+acucar|sem\s+acucar|diet)\b/, profileTokens: ['zero', 'acucar', 'diet'] },
  { titlePattern: /\bintegral\b/, profileTokens: ['integral'] },
  { titlePattern: /\b(?:desnatado|desnatada|semidesnatado|semidesnatada)\b/, profileTokens: ['desnatado', 'semidesnatado'] },
  { titlePattern: /\b(?:moido|moida)\b/, profileTokens: ['moido', 'moida'] },
  { titlePattern: /\bchips\b/, profileTokens: ['chip'] },
  { titlePattern: /\b(?:congelado|congelada|crinkle|rostie|rosti|pre\s+frita)\b/, profileTokens: ['congelado'] },
  { titlePattern: /\b(?:enxaguante|antisseptico\s+bucal|enxaguatorio)\b/, profileTokens: ['enxaguante', 'antisseptico'] },
  { titlePattern: /\b(?:sabao\s+em\s+barra|em\s+barra)\b/, profileTokens: ['barra'] },
  { titlePattern: /\b(?:saponaceo|sapolio)\b/, profileTokens: ['saponaceo', 'sapolio'] },
  { titlePattern: /\b(?:para\s+maquina|lava\s+loucas\s+maquina|tablete\s+lava)\b/, profileTokens: ['maquina', 'tablete'] },
  { titlePattern: /\b(?:sache|saches|saquinho|saquinhos|infusao)\b/, profileTokens: ['sache', 'infusao'] },
  { titlePattern: /\b(?:soluvel|liofilizado)\b/, profileTokens: ['soluvel'] },
  { titlePattern: /\b(?:capsula|capsulas)\b/, profileTokens: ['capsula'] },
  { titlePattern: /\b(?:em\s+grao|em\s+graos|torrado\s+em\s+graos)\b/, profileTokens: ['grao'] },
  { titlePattern: /\b(?:liquido|liquida)\b/, profileTokens: ['liquido'] },
  { titlePattern: /\b(?:em\s+po)\b/, profileTokens: ['po'] },
  { titlePattern: /\bcebola\s+roxa\b/, profileTokens: ['roxa'] },
  { titlePattern: /\bbatata\s+palha\b/, profileTokens: ['palha'] },
  { titlePattern: /\bacucar\s+(?:refinado|cristal|de\s+confeiteiro|extra\s+fino)\b/, profileTokens: ['refinado', 'cristal'] },
  { titlePattern: /\bacucar\s+(?:demerara|mascavo|de\s+coco)\b/, profileTokens: ['demerara', 'mascavo'] },
];

/**
 * Camada 3 — Classificação determinística blindada baseada exclusivamente em `product_taxonomy`
 * (subtração de marca, gate físico/unitário, negative_keywords, núcleo sintático pós-preposição,
 * cascatas alcoólicas e contexto de corredor — 100% geral, zero hardcoding de SKU).
 */
export function classifyStoreSkuDeterministicallyByTaxonomy(params: {
  network: StoreSkuIndexNetworkSlug;
  storeProductName: string;
  brand?: string | null;
  measurementUnit?: string | null;
  unitMultiplier?: number | null;
  storeCategoryPaths: ReadonlyArray<string>;
  classifier: DeterministicTaxonomyClassifier;
  scopedGroupKey?: string | null;
  candidateProductTypeKeys?: ReadonlyArray<string> | null;
}): { mapped_product_type_key: string; confidence: number } | null {
  const fullPhraseInfo = normalizePhraseWithSingular(params.storeProductName);
  if (!fullPhraseInfo.singularNorm || fullPhraseInfo.meaningfulTokens.length === 0) return null;

  const fullNamePadded = ` ${fullPhraseInfo.singularNorm} `;
  const fullNameExactPadded = ` ${fullPhraseInfo.exactNorm} `;

  // 1) Subtração de marca antes de avaliar aliases (ex.: "Faixa Azul" não casa "azul")
  const brandStrippedText = subtractBrandFromProductName(params.storeProductName, params.brand);
  const { exactNorm: nameExact, singularNorm: nameSing, meaningfulTokens: nameTokens } =
    normalizePhraseWithSingular(brandStrippedText);
  if (!nameSing || nameTokens.length === 0) return null;

  const namePadded = ` ${nameSing} `;
  const nameExactPadded = ` ${nameExact} `;
  const nameTokenSet = new Set(nameTokens);
  const leadingToken = nameTokens[0] ?? '';

  // 2) Gate físico/unitário e análise de núcleo sintático (pré vs pós preposição)
  const measureSignal = extractSkuPhysicalMeasureSignal(
    params.storeProductName,
    params.measurementUnit,
    params.unitMultiplier,
    params.network,
  );
  const headInfo = analyzeSyntacticHead(brandStrippedText);
  const titleSpecies = detectTitleProteinSpecies(fullPhraseInfo.exactNorm);
  const rawPurposeStripped =
    stripTrailingPurposeClause(normalizeAsciiLower(params.storeProductName)) || params.storeProductName;
  const purposeStrippedInfo = normalizePhraseWithSingular(rawPurposeStripped);
  const purposeStrippedSing = purposeStrippedInfo.singularNorm || fullPhraseInfo.singularNorm;
  const purposeStrippedExact = purposeStrippedInfo.exactNorm || fullPhraseInfo.exactNorm;
  const purposeStrippedPadded = ` ${purposeStrippedSing} `;
  const purposeStrippedExactPadded = ` ${purposeStrippedExact} `;

  const activeRestrictiveQualifiers = RESTRICTIVE_QUALIFIER_SPECS.filter((spec) =>
    spec.titlePattern.test(fullPhraseInfo.exactNorm),
  );

  const effectiveCategoryPaths = filterTrustedCategoryPathsForNetwork(
    params.network,
    params.storeCategoryPaths,
  );
  const categoryRawCombined = effectiveCategoryPaths.join(' ');
  const categoryNorm = normalizeAsciiLower(categoryRawCombined);
  const categoryTokens = new Set(
    tokenizeMeaningful(categoryRawCombined, true).filter((t) => !GENERIC_AISLE_STOPWORDS.has(t)),
  );
  const hasCategoryContext = categoryTokens.size > 0;
  const skuAisleLooksNonFood = hasCategoryContext && isNonFoodText(categoryRawCombined);

  const petSignal = analyzePetCommercialSignal({
    storeProductName: params.storeProductName,
    fullNameExactNorm: fullPhraseInfo.exactNorm,
    categoryNorm,
    measureSignal,
  });

  const cleanScopedGroup =
    typeof params.scopedGroupKey === 'string' && params.scopedGroupKey.trim().length > 0
      ? params.scopedGroupKey.trim().toLowerCase()
      : null;

  const allowedCandidatesSet =
    Array.isArray(params.candidateProductTypeKeys) && params.candidateProductTypeKeys.length > 0
      ? new Set(
          params.candidateProductTypeKeys
            .map((k) => k.trim().toLowerCase())
            .filter((k) => params.classifier.activeTaxonomyKeys.has(k)),
        )
      : null;

  const pickDirectCanonical = (key: string, confidence: number) => {
    if (!params.classifier.activeTaxonomyKeys.has(key)) return null;
    if (allowedCandidatesSet && allowedCandidatesSet.size > 0 && !allowedCandidatesSet.has(key)) {
      return null;
    }
    return { mapped_product_type_key: key, confidence };
  };

  // 3) Cascatas determinísticas especializadas:
  // 3A) Proteína Vegetal Congelada (antes de carnes/linguiça/empanado)
  if (isPlantBasedProteinTitle(fullPhraseInfo.exactNorm)) {
    const plantMatch = pickDirectCanonical('plant_based__proteina_vegetal_congelada', 0.94);
    if (plantMatch) return plantMatch;
  }

  // 3B) Petit Suisse (antes de frutas/sorvete/iogurte genérico)
  if (isPetitSuisseTitle(fullPhraseInfo.exactNorm)) {
    const petitMatch = pickDirectCanonical('iogurtes__petit_suisse', 0.95);
    if (petitMatch) return petitMatch;
  }

  // 3C) Tomate Pelati / em lata / em cubos lata (antes de tomate in natura)
  if (isCannedTomatoPeladoTitle(fullPhraseInfo.exactNorm)) {
    const peladoMatch = pickDirectCanonical('conservas_vegetais__tomate_pelado', 0.94);
    if (peladoMatch) return peladoMatch;
  }

  // 3D) Alcoólicos (blindados contra bazar/utensílios/esponja/carnes)
  const alcoholMatch = classifyAlcoholicBeverageCascade({
    rawStoreProductName: params.storeProductName,
    fullNameNorm: fullPhraseInfo.exactNorm,
    categoryNorm,
    headInfo,
    measureSignal,
    activeTaxonomyKeys: params.classifier.activeTaxonomyKeys,
    allowedCandidates:
      allowedCandidatesSet && allowedCandidatesSet.size > 0 ? allowedCandidatesSet : null,
  });
  if (alcoholMatch) {
    return alcoholMatch;
  }

  // 3E) Pet úmido/sachê/petisco (blindado contra "língua de gato"/confeitaria)
  const petWetOrTreatMatch = classifyPetWetOrTreatDeterministic({
    petSignal,
    activeTaxonomyKeys: params.classifier.activeTaxonomyKeys,
    allowedCandidates:
      allowedCandidatesSet && allowedCandidatesSet.size > 0 ? allowedCandidatesSet : null,
  });
  if (petWetOrTreatMatch) {
    return petWetOrTreatMatch;
  }

  // Escopo de candidatos: prioridade para lista de candidatos compartilhados da Camada 2, depois grupo
  let candidateProfiles = params.classifier.profiles;
  let isGroupScoped = false;
  if (allowedCandidatesSet && allowedCandidatesSet.size > 0) {
    const byCandidate = candidateProfiles.filter((p) => allowedCandidatesSet.has(p.productTypeKey));
    if (byCandidate.length > 0) {
      candidateProfiles = byCandidate;
      isGroupScoped = true;
    }
  } else if (cleanScopedGroup) {
    const scopedProfiles = candidateProfiles.filter((p) => p.groupKey === cleanScopedGroup);
    if (scopedProfiles.length > 0) {
      candidateProfiles = scopedProfiles;
      isGroupScoped = true;
    }
  }

  const scoredCandidates: Array<{
    profile: CompiledTaxonomyNodeProfile;
    score: number;
    matchedRestrictiveCount: number;
    bestPhraseTokens: ReadonlyArray<string>;
    bestPhraseContiguous: boolean;
  }> = [];

  for (const profile of candidateProfiles) {
    // 4) Gates estruturais globais: físico/unitário, forma culinária, espécie proteica, pet e cabeça sintática líder
    if (!passesPhysicalMeasureGate(profile, measureSignal)) {
      continue;
    }
    if (!passesCulinaryFormGate(profile, fullPhraseInfo.exactNorm, headInfo, purposeStrippedExact)) {
      continue;
    }
    if (!passesProteinSpeciesGate(profile, titleSpecies)) {
      continue;
    }
    if (!passesPetPhysicalCommercialGate(profile, petSignal)) {
      continue;
    }
    if (isProfileBlockedByLeadingProductHead(profile, headInfo, params.classifier.knownProductHeadNouns)) {
      continue;
    }
    if (
      !passesStructuralSemanticGuardrails({
        profile,
        storeProductName: params.storeProductName,
        fullNameExactNorm: fullPhraseInfo.exactNorm,
        purposeStrippedExactNorm: purposeStrippedExact,
        categoryNorm,
        headInfo,
      })
    ) {
      continue;
    }

    // 5) Veto rígido por negative_keywords / excluded_terms contra o título completo
    if (
      isNegativeKeywordMatched(
        profile,
        fullNamePadded,
        fullNameExactPadded,
        purposeStrippedPadded,
        purposeStrippedExactPadded,
        headInfo,
      )
    ) {
      continue;
    }

    // 6) Melhor pontuação de frase/tokens do nó contra o título sem marca + bloqueio pós-preposição
    let bestPhraseScore = 0;
    let bestPhraseTokens: ReadonlyArray<string> = [];
    let bestPhraseContiguous = false;

    for (const phrase of profile.phrases) {
      let score = 0;
      let isContiguous = false;
      const wordCount = phrase.tokens.length;

      if (
        containsWholePhrase(namePadded, phrase.singularNorm) ||
        containsWholePhrase(nameExactPadded, phrase.exactNorm)
      ) {
        if (isBlockedAsPostPrepositionModifier(phrase, profile, headInfo)) {
          continue;
        }
        isContiguous = true;
        if (wordCount >= 2) {
          score = 10 + Math.min(wordCount, 4) * 2.0;
          if (nameSing.startsWith(`${phrase.singularNorm} `) || nameSing === phrase.singularNorm) {
            score += 2.5;
          }
        } else {
          // Termo único (ex.: "Arroz", "Aveia", "Manteiga", "Atum", "Cookie", "Shampoo"):
          // Quando o termo é núcleo sintático (antes de qualquer preposição), permite match limpo
          // mesmo em SKUs sem corredor (ex.: St. Marche) onde a marca antecede o substantivo.
          const isInSyntacticHead = headInfo.headTokens.has(phrase.tokens[0]!);
          if (leadingToken === phrase.tokens[0]) {
            score = 9.4;
          } else if (!hasCategoryContext && isInSyntacticHead && !GENERIC_GROUP_HEAD_TOKENS.has(phrase.tokens[0]!)) {
            score = 8.9;
          } else {
            score = 7.2;
          }
        }
      } else if (wordCount >= 2) {
        const allPresent = phrase.tokens.every((t) => nameTokenSet.has(t));
        if (allPresent) {
          if (isBlockedAsPostPrepositionModifier(phrase, profile, headInfo)) {
            continue;
          }
          score = 8.8 + Math.min(wordCount, 4) * 1.2;
          if (phrase.tokens[0] === leadingToken) {
            score += 1.5;
          }
        }
      }

      if (score > 0) {
        const weighted = score * phrase.weight;
        if (weighted > bestPhraseScore) {
          bestPhraseScore = weighted;
          bestPhraseTokens = phrase.tokens;
          bestPhraseContiguous = isContiguous;
        }
      }
    }

    if (bestPhraseScore <= 0) continue;

    // 7) Precedência determinística por especificidade (qualificadores restritivos/funcionais)
    let specificityBonus = 0;
    let matchedRestrictiveCount = 0;
    if (activeRestrictiveQualifiers.length > 0) {
      for (const spec of activeRestrictiveQualifiers) {
        const profileEncodesQualifier = spec.profileTokens.some((tok) =>
          profile.allProfileTokens.has(tok),
        );
        if (profileEncodesQualifier) {
          specificityBonus += 3.0;
          matchedRestrictiveCount += 1;
        }
      }
    }

    // 8) Alinhamento ou conflito de corredor/macro
    let contextAdjustment = 0;
    if (hasCategoryContext) {
      const netAisleTokens = profile.aisleTokensByNetwork.get(params.network);
      let netOverlap = 0;
      if (netAisleTokens) {
        for (const t of categoryTokens) {
          if (netAisleTokens.has(t)) netOverlap += 1;
        }
      }
      let genericOverlap = 0;
      for (const t of categoryTokens) {
        if (profile.allAisleTokens.has(t)) genericOverlap += 1;
      }

      if (netOverlap > 0) {
        contextAdjustment += Math.min(4.5, 2.5 + netOverlap * 0.8);
      } else if (genericOverlap > 0) {
        contextAdjustment += Math.min(3.2, 1.8 + genericOverlap * 0.6);
      }

      if (skuAisleLooksNonFood !== profile.isNonFoodMacro) {
        contextAdjustment -= 5.0;
      }
    }

    if (isGroupScoped) {
      contextAdjustment += 2.2;
    }

    const totalScore =
      Math.round((bestPhraseScore + specificityBonus + contextAdjustment) * 100) / 100;
    scoredCandidates.push({
      profile,
      score: totalScore,
      matchedRestrictiveCount,
      bestPhraseTokens,
      bestPhraseContiguous,
    });
  }

  if (scoredCandidates.length === 0) return null;

  // 9) Precedência dinâmica de termo composto específico (subsunção estrita):
  // Quando existe nó composto contíguo (ex.: ["alho", "poro"] em `legumes__alho_poro`,
  // ["batata", "doce"] em `legumes__batata_doce`), qualquer candidato cuja frase casada seja
  // subconjunto próprio estrito dessa frase (ex.: ["alho"], ["batata"]) é suprimido da disputa.
  const compoundWinners = scoredCandidates.filter(
    (c) => c.bestPhraseContiguous && c.bestPhraseTokens.length >= 2 && c.score >= MIN_LAYER3_CONFIDENCE_SCORE,
  );
  const filteredCandidates =
    compoundWinners.length > 0
      ? scoredCandidates.filter((cand) => {
          const candTokens = cand.bestPhraseTokens;
          if (candTokens.length === 0) return true;
          const isStrictlySubsumed = compoundWinners.some((comp) => {
            if (comp.profile.productTypeKey === cand.profile.productTypeKey) return false;
            if (candTokens.length >= comp.bestPhraseTokens.length) return false;
            const compSet = new Set(comp.bestPhraseTokens);
            return candTokens.every((tok) => compSet.has(tok));
          });
          return !isStrictlySubsumed;
        })
      : scoredCandidates;

  const activeCandidates = filteredCandidates.length > 0 ? filteredCandidates : scoredCandidates;

  // Penaliza folhas genéricas quando há folha-irmã do MESMO grupo que casou qualificador restritivo explícito
  const maxRestrictiveByGroup = new Map<string, number>();
  for (const cand of activeCandidates) {
    if (!cand.profile.groupKey) continue;
    const prev = maxRestrictiveByGroup.get(cand.profile.groupKey) ?? 0;
    if (cand.matchedRestrictiveCount > prev) {
      maxRestrictiveByGroup.set(cand.profile.groupKey, cand.matchedRestrictiveCount);
    }
  }
  for (const cand of activeCandidates) {
    if (!cand.profile.groupKey) continue;
    const groupMax = maxRestrictiveByGroup.get(cand.profile.groupKey) ?? 0;
    if (groupMax > 0 && cand.matchedRestrictiveCount < groupMax) {
      cand.score = Math.round((cand.score - 2.5 * (groupMax - cand.matchedRestrictiveCount)) * 100) / 100;
    }
  }

  activeCandidates.sort((a, b) => b.score - a.score);
  const top = activeCandidates[0]!;
  const second = activeCandidates[1] ?? null;

  const bestKey = top.profile.productTypeKey;
  const bestScore = top.score;
  const secondScore = second ? second.score : 0;

  if (!bestKey || !params.classifier.activeTaxonomyKeys.has(bestKey)) {
    return null;
  }
  if (bestScore < MIN_LAYER3_CONFIDENCE_SCORE) {
    return null;
  }
  if (secondScore > 0 && bestScore - secondScore < MIN_LAYER3_MARGIN) {
    return null;
  }

  return {
    mapped_product_type_key: bestKey,
    confidence: Math.min(0.99, Math.round((bestScore / 16) * 100) / 100),
  };
}

/**
 * Implementação Firestore real para o backfill em 3 camadas.
 */
export class FirestoreStoreSkuTaxonomyBackfillStore implements StoreSkuTaxonomyBackfillStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listActiveTaxonomyDocs(): Promise<BackfillTaxonomySeedDoc[]> {
    const snap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).limit(1500).get();
    const out: BackfillTaxonomySeedDoc[] = [];
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown>) ?? {};
      if (data.active === false || data.quotable === false) continue;
      const ptk = readStr(data, ['product_type_key']) || doc.id;
      out.push({
        id: doc.id,
        product_type_key: ptk,
        active: true,
        quotable: true,
        produto_generico: readStr(data, ['produto_generico']) || undefined,
        product_type_label: readStr(data, ['product_type_label']) || undefined,
        categoria_macro: readStr(data, ['categoria_macro']) || undefined,
        subcategoria: readStr(data, ['subcategoria']) || undefined,
        culinary_form_class: readStr(data, ['culinary_form_class']) || null,
        allowed_measure_families: Array.isArray(data.allowed_measure_families)
          ? (data.allowed_measure_families.filter(
              (f): f is 'mass' | 'volume' | 'unit' =>
                f === 'mass' || f === 'volume' || f === 'unit',
            ) as Array<'mass' | 'volume' | 'unit'>)
          : null,
        search_aliases: readStrArray(data.search_aliases),
        keywords: readStrArray(data.keywords),
        positive_keywords: readStrArray(data.positive_keywords),
        synonyms: readStrArray(data.synonyms),
        negative_keywords: readStrArray(data.negative_keywords),
        excluded_terms: readStrArray(data.excluded_terms),
        mapped_store_categories:
          data.mapped_store_categories && typeof data.mapped_store_categories === 'object'
            ? (data.mapped_store_categories as Partial<Record<string, ReadonlyArray<string>>>)
            : null,
      });
    }
    return out;
  }

  async listCatalogDocs(): Promise<BackfillCatalogSeedDoc[]> {
    const docs: BackfillCatalogSeedDoc[] = [];
    let cursor: string | null = null;
    while (true) {
      let query = this.db
        .collection(GLOBAL_PRODUCTS_CATALOG_COLLECTION)
        .orderBy(FieldPath.documentId())
        .limit(500);
      if (cursor) query = query.startAfter(cursor);
      const snap = await query.get();
      if (snap.empty) break;
      for (const doc of snap.docs) {
        docs.push({
          id: doc.id,
          data: (doc.data() as Record<string, unknown>) ?? {},
        });
      }
      if (snap.size < 500) break;
      cursor = snap.docs[snap.docs.length - 1]!.id;
    }
    return docs;
  }

  async listStoreCategoryTreeDocs(): Promise<BackfillStoreCategoryTreeSeedDoc[]> {
    const out: BackfillStoreCategoryTreeSeedDoc[] = [];
    const snap = await this.db.collection(STORE_CATEGORY_TREES_COLLECTION).limit(20).get();
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown>) ?? {};
      out.push({
        id: doc.id,
        rede_slug: readStr(data, ['rede_slug']) || doc.id,
        tree: Array.isArray(data.tree) ? (data.tree as BackfillStoreCategoryTreeNode[]) : [],
        paths: readStrArray(data.paths),
        aisle_mappings:
          data.aisle_mappings &&
          typeof data.aisle_mappings === 'object' &&
          !Array.isArray(data.aisle_mappings)
            ? (data.aisle_mappings as Record<string, StoreAisleMappingEntry>)
            : undefined,
        mappings:
          data.mappings && typeof data.mappings === 'object'
            ? (data.mappings as Record<string, unknown>)
            : undefined,
        category_mappings:
          data.category_mappings && typeof data.category_mappings === 'object'
            ? (data.category_mappings as Record<string, unknown>)
            : undefined,
      });
    }
    return out;
  }

  async listStoreSkuDocs(
    options?: StoreSkuBackfillListOptions,
  ): Promise<BackfillStoreSkuDocSnapshot[]> {
    const allowedNetworks =
      options?.networks && options.networks.length > 0 ? new Set(options.networks) : null;
    const onlyUnmapped = options?.onlyUnmapped === true;
    const maxDocs =
      typeof options?.maxDocs === 'number' && Number.isFinite(options.maxDocs) && options.maxDocs > 0
        ? Math.floor(options.maxDocs)
        : null;
    const initialCursor =
      typeof options?.startAfterDocId === 'string' && options.startAfterDocId.trim().length > 0
        ? options.startAfterDocId.trim()
        : null;

    const SELECT_FIELDS = [
      'network',
      'store_sku_id',
      'gtin',
      'ean',
      'store_product_name',
      'brand',
      'store_category_path',
      'measurement_unit',
      'unit_multiplier',
      'mapped_product_type_key',
      'mapping_source',
      'manual_override',
      'origin_country',
      'in_stock',
    ] as const;

    const docs: BackfillStoreSkuDocSnapshot[] = [];

    const runPaginatedQuery = async (
      buildBaseQuery: () => FirebaseFirestore.Query,
      startCursor: string | null,
      filterByAllowedNetworks: boolean,
    ): Promise<void> => {
      let cursor = startCursor;
      while (true) {
        const remaining = maxDocs !== null ? maxDocs - docs.length : 500;
        if (remaining <= 0) break;
        const pageSize = Math.min(500, remaining);
        let query = buildBaseQuery()
          .select(...SELECT_FIELDS)
          .orderBy(FieldPath.documentId())
          .limit(pageSize);
        if (cursor) {
          query = query.startAfter(cursor);
        }
        const snap = await query.get();
        if (snap.empty) break;
        for (const doc of snap.docs) {
          const data = (doc.data() as Record<string, unknown>) ?? {};
          if (filterByAllowedNetworks && allowedNetworks) {
            const net = normalizeNetworkSlug(data.network, doc.id);
            if (!net || !allowedNetworks.has(net)) continue;
          }
          if (onlyUnmapped) {
            const existingKey = readStr(data, ['mapped_product_type_key', 'product_type_key']);
            if (existingKey) continue;
          }
          docs.push({ id: doc.id, data });
          if (maxDocs !== null && docs.length >= maxDocs) break;
        }
        if (snap.size < pageSize || (maxDocs !== null && docs.length >= maxDocs)) break;
        cursor = snap.docs[snap.docs.length - 1]!.id;
      }
    };

    const col = this.db.collection(STORE_SKU_INDEX_COLLECTION);
    const networkList = allowedNetworks ? Array.from(allowedNetworks) : [];

    // 1) Caminho seletivo prioritário: apenas SKUs pendentes (`mapped_product_type_key == null`)
    if (onlyUnmapped) {
      if (networkList.length === 1) {
        const singleNet = networkList[0]!;
        try {
          await runPaginatedQuery(
            () => col.where('network', '==', singleNet).where('mapped_product_type_key', '==', null),
            initialCursor,
            false,
          );
          return docs;
        } catch {
          // Fallback para índice single-field nativo `mapped_product_type_key == null`
          docs.length = 0;
        }
      }
      try {
        await runPaginatedQuery(
          () => col.where('mapped_product_type_key', '==', null),
          initialCursor,
          Boolean(allowedNetworks),
        );
        return docs;
      } catch {
        docs.length = 0;
      }
    }

    // 2) Quando filtrado por rede(s) específicas, consulta apenas essas redes via índice `network`
    if (networkList.length > 0) {
      try {
        for (let idx = 0; idx < networkList.length; idx += 1) {
          if (maxDocs !== null && docs.length >= maxDocs) break;
          const net = networkList[idx]!;
          await runPaginatedQuery(
            () => col.where('network', '==', net),
            idx === 0 ? initialCursor : null,
            false,
          );
        }
        return docs;
      } catch {
        docs.length = 0;
      }
    }

    // 3) Fallback geral (ainda com projeção enxuta, cursor e limite explícito `maxDocs`)
    await runPaginatedQuery(() => col, initialCursor, Boolean(allowedNetworks));
    return docs;
  }

  async commitBackfillWrites(
    ops: ReadonlyArray<StoreSkuBackfillWriteOp>,
    batchSize = FIRESTORE_WRITE_BATCH_CHUNK,
  ): Promise<{ writtenDocs: number; writtenBatches: number }> {
    if (ops.length === 0) return { writtenDocs: 0, writtenBatches: 0 };
    const safeChunk = Math.min(Math.max(Math.trunc(batchSize), 1), FIRESTORE_WRITE_BATCH_CHUNK);
    const col = this.db.collection(STORE_SKU_INDEX_COLLECTION);

    let writtenDocs = 0;
    let writtenBatches = 0;

    for (let i = 0; i < ops.length; i += safeChunk) {
      const slice = ops.slice(i, i + safeChunk);
      const batch = this.db.batch();
      for (const op of slice) {
        const ref = col.doc(op.docId);
        // Grava APENAS os campos taxonômicos/origem via merge: true, preservando todos os demais campos do SKU
        const payload: Record<string, unknown> = {
          mapped_product_type_key: op.mapped_product_type_key,
          mapping_source: op.mapping_source,
          updated_at: op.updated_at,
        };
        if (op.origin_country !== undefined) {
          payload.origin_country = op.origin_country;
        }
        batch.set(ref, payload, { merge: true });
      }
      await batch.commit();
      writtenDocs += slice.length;
      writtenBatches += 1;
    }

    return { writtenDocs, writtenBatches };
  }
}

/**
 * Implementação em memória para testes unitários offline.
 */
export class InMemoryStoreSkuTaxonomyBackfillStore implements StoreSkuTaxonomyBackfillStore {
  readonly taxonomyDocs: BackfillTaxonomySeedDoc[];
  readonly catalogDocs: BackfillCatalogSeedDoc[];
  readonly treeDocs: BackfillStoreCategoryTreeSeedDoc[];
  readonly storeSkuDocs = new Map<string, Record<string, unknown>>();
  writeBatchesCommitted = 0;
  readonly committedOps: StoreSkuBackfillWriteOp[] = [];

  constructor(seed?: {
    taxonomyDocs?: BackfillTaxonomySeedDoc[];
    catalogDocs?: BackfillCatalogSeedDoc[];
    treeDocs?: BackfillStoreCategoryTreeSeedDoc[];
    storeSkuDocs?: Record<string, Record<string, unknown>>;
  }) {
    this.taxonomyDocs = structuredClone(seed?.taxonomyDocs ?? []);
    this.catalogDocs = structuredClone(seed?.catalogDocs ?? []);
    this.treeDocs = structuredClone(seed?.treeDocs ?? []);
    for (const [id, data] of Object.entries(seed?.storeSkuDocs ?? {})) {
      this.storeSkuDocs.set(id, structuredClone(data));
    }
  }

  async listActiveTaxonomyDocs(): Promise<BackfillTaxonomySeedDoc[]> {
    return this.taxonomyDocs.filter((d) => d.active !== false);
  }

  async listCatalogDocs(): Promise<BackfillCatalogSeedDoc[]> {
    return this.catalogDocs;
  }

  async listStoreCategoryTreeDocs(): Promise<BackfillStoreCategoryTreeSeedDoc[]> {
    return this.treeDocs;
  }

  async listStoreSkuDocs(
    options?: StoreSkuBackfillListOptions,
  ): Promise<BackfillStoreSkuDocSnapshot[]> {
    const allowed =
      options?.networks && options.networks.length > 0 ? new Set(options.networks) : null;
    const onlyUnmapped = options?.onlyUnmapped === true;
    const startAfterDocId =
      typeof options?.startAfterDocId === 'string' && options.startAfterDocId.trim().length > 0
        ? options.startAfterDocId.trim()
        : null;
    const maxDocs =
      typeof options?.maxDocs === 'number' && Number.isFinite(options.maxDocs) && options.maxDocs > 0
        ? Math.floor(options.maxDocs)
        : null;

    const sortedEntries = Array.from(this.storeSkuDocs.entries()).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const out: BackfillStoreSkuDocSnapshot[] = [];
    for (const [id, data] of sortedEntries) {
      if (startAfterDocId && id <= startAfterDocId) continue;
      if (allowed) {
        const net = normalizeNetworkSlug(data.network, id);
        if (!net || !allowed.has(net)) continue;
      }
      if (onlyUnmapped) {
        const existingKey = readStr(data, ['mapped_product_type_key', 'product_type_key']);
        if (existingKey) continue;
      }
      out.push({ id, data: structuredClone(data) });
      if (maxDocs !== null && out.length >= maxDocs) break;
    }
    return out;
  }

  async commitBackfillWrites(
    ops: ReadonlyArray<StoreSkuBackfillWriteOp>,
    batchSize = FIRESTORE_WRITE_BATCH_CHUNK,
  ): Promise<{ writtenDocs: number; writtenBatches: number }> {
    if (ops.length === 0) return { writtenDocs: 0, writtenBatches: 0 };
    const safeChunk = Math.min(Math.max(Math.trunc(batchSize), 1), FIRESTORE_WRITE_BATCH_CHUNK);
    let writtenDocs = 0;
    let writtenBatches = 0;

    for (let i = 0; i < ops.length; i += safeChunk) {
      const slice = ops.slice(i, i + safeChunk);
      this.writeBatchesCommitted += 1;
      writtenBatches += 1;
      for (const op of slice) {
        const prev = this.storeSkuDocs.get(op.docId) ?? {};
        this.storeSkuDocs.set(op.docId, {
          ...prev,
          mapped_product_type_key: op.mapped_product_type_key,
          mapping_source: op.mapping_source,
          ...(op.origin_country !== undefined ? { origin_country: op.origin_country } : {}),
          updated_at: op.updated_at,
        });
        this.committedOps.push(structuredClone(op));
        writtenDocs += 1;
      }
    }

    return { writtenDocs, writtenBatches };
  }
}

/**
 * Carrega o resolvedor de Camadas 1 e 2 a partir do Firestore para uso em jobs recorrentes
 * (`storeEanIndexService` e `paretoCatalogWarmupService`), mantendo a cobertura alta continuamente.
 */
export async function loadFirestoreStoreSkuLayer1And2Resolver(
  db?: Firestore,
): Promise<StoreSkuLayer1And2Resolver> {
  const store = new FirestoreStoreSkuTaxonomyBackfillStore(db);
  const [taxonomyDocs, catalogDocs, treeDocs] = await Promise.all([
    store.listActiveTaxonomyDocs().catch(() => []),
    store.listCatalogDocs().catch(() => []),
    store.listStoreCategoryTreeDocs().catch(() => []),
  ]);
  return createStoreSkuLayer1And2Resolver({ taxonomyDocs, catalogDocs, treeDocs });
}

/**
 * Executa o Backfill em 3 camadas de `mapped_product_type_key` em `store_sku_index`:
 * - Camada 1: Herança direta por GTIN/EAN (`global_products_catalog`) -> `mapping_source = 'catalog_gtin'`
 * - Camada 2: De-Para de Gôndola (`store_category_trees` + `product_taxonomy.mapped_store_categories`) -> `mapping_source = 'category_tree'`
 * - Camada 3: Classificação determinística via `product_taxonomy` (zero LLM) -> `mapping_source = 'taxonomy_deterministic'`
 *
 * Preserva estritamente `manual_override === true` e aceita somente chaves existentes em `product_taxonomy`.
 */
export async function runStoreSkuTaxonomyBackfill(
  options?: StoreSkuTaxonomyBackfillOptions,
  deps?: { store?: StoreSkuTaxonomyBackfillStore },
): Promise<StoreSkuTaxonomyBackfillResult> {
  const dryRun = options?.dryRun !== false;
  const reverifyExisting = options?.reverifyExisting === true;
  const batchSize =
    typeof options?.batchSize === 'number' && Number.isFinite(options.batchSize)
      ? Math.min(Math.max(Math.trunc(options.batchSize), 1), FIRESTORE_WRITE_BATCH_CHUNK)
      : FIRESTORE_WRITE_BATCH_CHUNK;
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const store = deps?.store ?? new FirestoreStoreSkuTaxonomyBackfillStore();

  const onlyUnmapped = options?.onlyUnmapped === true && !reverifyExisting;
  const maxDocs =
    typeof options?.maxDocs === 'number' && Number.isFinite(options.maxDocs) && options.maxDocs > 0
      ? Math.floor(options.maxDocs)
      : undefined;
  const startAfterDocId =
    typeof options?.startAfterDocId === 'string' && options.startAfterDocId.trim().length > 0
      ? options.startAfterDocId.trim()
      : null;

  const [taxonomyDocs, catalogDocs, treeDocs, skuDocs] = await Promise.all([
    store.listActiveTaxonomyDocs(),
    store.listCatalogDocs(),
    store.listStoreCategoryTreeDocs(),
    store.listStoreSkuDocs({
      networks: options?.networks,
      onlyUnmapped,
      startAfterDocId,
      maxDocs,
    }),
  ]);

  const layer1And2Resolver = createStoreSkuLayer1And2Resolver({
    taxonomyDocs,
    catalogDocs,
    treeDocs,
  });
  const activeTaxonomyKeys = layer1And2Resolver.activeTaxonomyKeys;
  const layer3Classifier = layer1And2Resolver.layer3Classifier;

  let totalScanned = 0;
  let alreadyMapped = 0;
  let mappedBeforeCount = 0;
  let mappedAfterCount = 0;
  let skippedManualOverride = 0;
  let eligibleUnmapped = 0;
  let layer1Count = 0;
  let layer2Count = 0;
  let layer3Count = 0;
  let movedCount = 0;
  let unmappedCount = 0;
  let stillUnmapped = 0;

  const byNetworkMut = new Map<
    string,
    {
      total: number;
      mapped_before: number;
      mapped_after: number;
      newly_mapped: number;
      moved: number;
      unmapped: number;
    }
  >();
  const ensureNetworkStat = (net: string) => {
    let entry = byNetworkMut.get(net);
    if (!entry) {
      entry = {
        total: 0,
        mapped_before: 0,
        mapped_after: 0,
        newly_mapped: 0,
        moved: 0,
        unmapped: 0,
      };
      byNetworkMut.set(net, entry);
    }
    return entry;
  };

  const uncoveredAisleCounts = new Map<string, { network: string; aisle: string; count: number }>();
  const uncoveredTermCounts = new Map<string, number>();
  const reclassifiedManualOverrides: BackfillManualOverrideReportEntry[] = [];
  const movedSamples: BackfillReclassificationSample[] = [];
  const unmappedSamples: BackfillReclassificationSample[] = [];
  const writeOps: StoreSkuBackfillWriteOp[] = [];

  for (const doc of skuDocs) {
    totalScanned += 1;
    const data = doc.data;
    const network = normalizeNetworkSlug(data.network, doc.id);
    const netStat = ensureNetworkStat(network ?? 'unknown');
    netStat.total += 1;

    const rawExistingKey =
      typeof data.mapped_product_type_key === 'string' && data.mapped_product_type_key.trim()
        ? data.mapped_product_type_key.trim().toLowerCase()
        : null;
    const validExistingKey = validateTaxonomyKey(rawExistingKey, activeTaxonomyKeys);
    const storeProductName = readStr(data, ['store_product_name', 'product_name', 'descricao', 'nome']);

    if (validExistingKey) {
      mappedBeforeCount += 1;
      netStat.mapped_before += 1;
    }

    // Tratamento de `manual_override === true`:
    // - Se a chave atual continua ativa em `product_taxonomy`: preservar intocada!
    // - Se a chave atual foi desativada (fora de `activeTaxonomyKeys`): reclassificar via Camada 3
    //   e, caso não encontre nó ativo compatível, limpar para `null` registrando no relatório.
    if (data.manual_override === true) {
      if (validExistingKey || !rawExistingKey) {
        skippedManualOverride += 1;
        if (validExistingKey) {
          alreadyMapped += 1;
          mappedAfterCount += 1;
          netStat.mapped_after += 1;
        }
        continue;
      }

      if (!reverifyExisting) {
        skippedManualOverride += 1;
        continue;
      }

      const candidatePaths = filterTrustedCategoryPathsForNetwork(
        network,
        extractSkuCategorySignals(data).candidatePaths,
      );
      const l3 = network
        ? classifyStoreSkuDeterministicallyByTaxonomy({
            network,
            storeProductName,
            brand: readStr(data, ['brand', 'marca']) || null,
            measurementUnit: readStr(data, ['measurement_unit']) || null,
            unitMultiplier: typeof data.unit_multiplier === 'number' ? data.unit_multiplier : null,
            storeCategoryPaths: candidatePaths,
            classifier: layer3Classifier,
          })
        : null;
      const nextKey = l3 && activeTaxonomyKeys.has(l3.mapped_product_type_key)
        ? l3.mapped_product_type_key
        : null;
      const nextSource: StoreSkuMappingSource | null = nextKey ? 'taxonomy_deterministic' : null;

      writeOps.push({
        docId: doc.id,
        mapped_product_type_key: nextKey,
        mapping_source: nextSource,
        origin_country:
          typeof data.origin_country === 'string' && data.origin_country.trim()
            ? data.origin_country.trim()
            : extractDeterministicOriginCountry(storeProductName, nextKey),
        updated_at: nowIso,
      });

      reclassifiedManualOverrides.push({
        docId: doc.id,
        network: network ?? 'unknown',
        store_product_name: storeProductName,
        from_key: rawExistingKey,
        to_key: nextKey,
        action: nextKey ? 'reclassified' : 'cleared_to_null',
      });

      if (nextKey) {
        layer3Count += 1;
        movedCount += 1;
        mappedAfterCount += 1;
        netStat.mapped_after += 1;
        netStat.moved += 1;
      } else {
        unmappedCount += 1;
        stillUnmapped += 1;
        netStat.unmapped += 1;
      }
      continue;
    }

    if (validExistingKey && !reverifyExisting) {
      alreadyMapped += 1;
      mappedAfterCount += 1;
      netStat.mapped_after += 1;
      continue;
    }

    if (!validExistingKey) {
      eligibleUnmapped += 1;
    }

    if (!network) {
      if (validExistingKey) {
        alreadyMapped += 1;
        mappedAfterCount += 1;
        netStat.mapped_after += 1;
      } else {
        stillUnmapped += 1;
      }
      continue;
    }

    // Executa Camadas 1 -> 2 (estrita 1:1) -> 3 (blindada)
    const resolved = layer1And2Resolver.resolveAll3Layers({
      network,
      gtin: data.gtin ?? data.ean ?? null,
      store_product_name: storeProductName,
      brand: readStr(data, ['brand', 'marca']) || null,
      measurement_unit: readStr(data, ['measurement_unit']) || null,
      unit_multiplier: typeof data.unit_multiplier === 'number' ? data.unit_multiplier : null,
      store_category_path: data.store_category_path ?? data.category_path ?? null,
      category_ids: data.category_ids ?? data.categoryIds ?? null,
      category_id: data.category_id ?? data.categoryId ?? null,
      department: data.department ?? data.departamento ?? null,
      category: data.category ?? data.categoria ?? null,
      subcategory: data.subcategory ?? data.subcategoria ?? null,
      categories: data.categories ?? null,
    });

    const nextKey =
      resolved && activeTaxonomyKeys.has(resolved.mapped_product_type_key)
        ? resolved.mapped_product_type_key
        : null;
    const nextSource: StoreSkuMappingSource | null = nextKey ? resolved!.mapping_source : null;

    if (validExistingKey && reverifyExisting) {
      if (nextKey === validExistingKey) {
        alreadyMapped += 1;
        mappedAfterCount += 1;
        netStat.mapped_after += 1;
        continue;
      }

      writeOps.push({
        docId: doc.id,
        mapped_product_type_key: nextKey,
        mapping_source: nextSource,
        origin_country:
          typeof data.origin_country === 'string' && data.origin_country.trim()
            ? data.origin_country.trim()
            : extractDeterministicOriginCountry(storeProductName, nextKey),
        updated_at: nowIso,
      });

      if (nextKey) {
        movedCount += 1;
        mappedAfterCount += 1;
        netStat.mapped_after += 1;
        netStat.moved += 1;
        if (nextSource === 'catalog_gtin') layer1Count += 1;
        else if (nextSource === 'category_tree') layer2Count += 1;
        else layer3Count += 1;
        if (movedSamples.length < 30) {
          movedSamples.push({
            docId: doc.id,
            network,
            store_product_name: storeProductName,
            from_key: validExistingKey,
            to_key: nextKey,
            mapping_source: nextSource,
          });
        }
      } else {
        unmappedCount += 1;
        stillUnmapped += 1;
        netStat.unmapped += 1;
        if (unmappedSamples.length < 30) {
          unmappedSamples.push({
            docId: doc.id,
            network,
            store_product_name: storeProductName,
            from_key: validExistingKey,
            to_key: null,
            mapping_source: null,
          });
        }
      }
      continue;
    }

    if (nextKey && nextSource) {
      if (nextSource === 'catalog_gtin') layer1Count += 1;
      else if (nextSource === 'category_tree') layer2Count += 1;
      else layer3Count += 1;

      mappedAfterCount += 1;
      netStat.mapped_after += 1;
      if (rawExistingKey && rawExistingKey !== nextKey) {
        movedCount += 1;
        netStat.moved += 1;
        if (movedSamples.length < 30) {
          movedSamples.push({
            docId: doc.id,
            network,
            store_product_name: storeProductName,
            from_key: rawExistingKey,
            to_key: nextKey,
            mapping_source: nextSource,
          });
        }
      } else {
        netStat.newly_mapped += 1;
      }

      writeOps.push({
        docId: doc.id,
        mapped_product_type_key: nextKey,
        mapping_source: nextSource,
        origin_country:
          typeof data.origin_country === 'string' && data.origin_country.trim()
            ? data.origin_country.trim()
            : extractDeterministicOriginCountry(storeProductName, nextKey),
        updated_at: nowIso,
      });
    } else {
      stillUnmapped += 1;
      if (rawExistingKey && reverifyExisting) {
        unmappedCount += 1;
        netStat.unmapped += 1;
        writeOps.push({
          docId: doc.id,
          mapped_product_type_key: null,
          mapping_source: null,
          updated_at: nowIso,
        });
        if (unmappedSamples.length < 30) {
          unmappedSamples.push({
            docId: doc.id,
            network,
            store_product_name: storeProductName,
            from_key: rawExistingKey,
            to_key: null,
            mapping_source: null,
          });
        }
      }

      const { primaryAisleLabel } = extractSkuCategorySignals(data);
      const aisleKey = `${network}::${primaryAisleLabel.toLowerCase()}`;
      const prevAisle = uncoveredAisleCounts.get(aisleKey);
      if (prevAisle) {
        prevAisle.count += 1;
      } else {
        uncoveredAisleCounts.set(aisleKey, {
          network,
          aisle: primaryAisleLabel,
          count: 1,
        });
      }

      const leadingTokens = tokenizeMeaningful(storeProductName, true).slice(0, 2);
      const termKey = leadingTokens.join(' ').trim();
      if (termKey.length >= 3) {
        uncoveredTermCounts.set(termKey, (uncoveredTermCounts.get(termKey) ?? 0) + 1);
      }
    }
  }

  let writtenDocs = 0;
  let writtenBatches = 0;
  if (!dryRun && writeOps.length > 0) {
    const commitRes = await store.commitBackfillWrites(writeOps, batchSize);
    writtenDocs = commitRes.writtenDocs;
    writtenBatches = commitRes.writtenBatches;
    if (writtenDocs > 0) {
      invalidateQuoteCandidatesCache();
    }
  }

  const filledTotal = layer1Count + layer2Count + layer3Count;
  const coverageBeforePct =
    totalScanned > 0 ? Math.round((mappedBeforeCount / totalScanned) * 1000) / 10 : 0;
  const estimatedCoverageAfterPct =
    totalScanned > 0 ? Math.round((mappedAfterCount / totalScanned) * 1000) / 10 : 0;

  const byNetwork: Record<string, BackfillNetworkBreakdown> = {};
  for (const [net, stat] of byNetworkMut.entries()) {
    byNetwork[net] = {
      total: stat.total,
      mapped_before: stat.mapped_before,
      mapped_after: stat.mapped_after,
      coverage_before_pct:
        stat.total > 0 ? Math.round((stat.mapped_before / stat.total) * 1000) / 10 : 0,
      coverage_after_pct:
        stat.total > 0 ? Math.round((stat.mapped_after / stat.total) * 1000) / 10 : 0,
      newly_mapped: stat.newly_mapped,
      moved: stat.moved,
      unmapped: stat.unmapped,
    };
  }

  const uncoveredTopAisles = Array.from(uncoveredAisleCounts.values())
    .sort((a, b) => b.count - a.count || a.aisle.localeCompare(b.aisle))
    .slice(0, 15);

  const uncoveredTopTerms: UncoveredTermSummary[] = Array.from(uncoveredTermCounts.entries())
    .map(([term, count]) => ({ term, count }))
    .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term))
    .slice(0, 15);

  const hasMore = maxDocs !== undefined && skuDocs.length >= maxDocs;
  const nextCursorDocId = hasMore && skuDocs.length > 0 ? skuDocs[skuDocs.length - 1]!.id : null;

  const result: StoreSkuTaxonomyBackfillResult = {
    dryRun,
    reverify_existing: reverifyExisting,
    total_scanned: totalScanned,
    already_mapped: alreadyMapped,
    skipped_manual_override: skippedManualOverride,
    eligible_unmapped: eligibleUnmapped,
    filled_total: filledTotal,
    moved_count: movedCount,
    unmapped_count: unmappedCount,
    filled_by_layer: {
      layer1_catalog_gtin: layer1Count,
      layer2_category_tree: layer2Count,
      layer3_taxonomy_deterministic: layer3Count,
    },
    still_unmapped: stillUnmapped,
    coverage_before_pct: coverageBeforePct,
    estimated_coverage_after_pct: estimatedCoverageAfterPct,
    written_docs: writtenDocs,
    written_batches: writtenBatches,
    next_cursor_doc_id: nextCursorDocId,
    has_more: hasMore,
    by_network: byNetwork,
    reclassified_manual_overrides: reclassifiedManualOverrides,
    moved_samples: movedSamples,
    unmapped_samples: unmappedSamples,
    uncovered_top_aisles: uncoveredTopAisles,
    uncovered_top_terms: uncoveredTopTerms,
  };

  console.info(
    `[backfill-store-sku-taxonomy] dryRun=${dryRun} reverifyExisting=${reverifyExisting} onlyUnmapped=${onlyUnmapped} scanned=${totalScanned} filled=${filledTotal} moved=${movedCount} unmapped=${unmappedCount} written=${writtenDocs} hasMore=${hasMore}`,
  );

  return result;
}
