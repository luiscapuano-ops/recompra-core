import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { isValidCanonicalProductTypeKey } from '../engines/canonicalTaxonomy.ts';
import { stripDiacritics } from '../engines/ingestion.ts';
import { invalidateQuoteCandidatesCache } from './quoteTaxonomyCandidatesService.ts';
import {
  STORE_CATEGORY_TREES_COLLECTION,
  type StoreAisleMappingEntry,
  type StoreAisleMappingLevel,
  type StoreCategoryNode,
} from './storeCategoryTreeService.ts';
import {
  FIRESTORE_WRITE_BATCH_CHUNK,
  type StoreSkuIndexNetworkSlug,
} from './storeEanIndexService.ts';
import { PRODUCT_TAXONOMY_COLLECTION } from './taxonomyCommercialEnricher.ts';

import {
  normalizeOptionalRetailNetworkSlug,
  RETAIL_NETWORK_REGISTRY,
} from '../config/retailNetworks.ts';

function buildRootNetworkPrefixSet(): Set<string> {
  const out = new Set<string>(['supermercado', 'mercado', 'hortifruti natural da terra']);
  for (const net of RETAIL_NETWORK_REGISTRY) {
    const cleanName = stripDiacritics(net.name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (cleanName) out.add(cleanName);
    out.add(net.slug.toLowerCase());
    for (const alias of net.aliases) {
      const cleanAlias = stripDiacritics(alias).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (cleanAlias) out.add(cleanAlias);
    }
  }
  return out;
}

/**
 * Departamentos amplos / guarda-chuva que NUNCA podem receber mapeamento Nível Folha (`leaf`)
 * nem forçar um grupo estreito quando aparecem isolados.
 */
export const UMBRELLA_BROAD_AISLE_SEGMENTS: ReadonlySet<string> = new Set([
  'alimento',
  'alimentos',
  'mercearia',
  'emporio',
  'supermercado',
  'mercado',
  'todos',
  'todos os produtos',
  'produto',
  'produtos',
  'geral',
  'outro',
  'outros',
  'outras',
  'diverso',
  'diversos',
  'oferta',
  'ofertas',
  'destaque',
  'destaques',
  'promocao',
  'promocoes',
  'lancamento',
  'lancamentos',
  'marca propria',
  'marcas proprias',
  'importado',
  'importados',
  'saudavel',
  'saudaveis',
  'saudabilidade',
  'organico',
  'organicos',
  'sem gluten',
  'sem lactose',
  'zero acucar',
  'vegano',
  'veganos',
  'vegetariano',
  'diet e light',
  'diet',
  'light',
  'feira',
  'hortifruti',
  'hortifruti e feira',
  'bebida',
  'bebidas',
  'frios e laticinios',
  'laticinios e frios',
  'laticinios',
  'frios',
  'acougue',
  'carnes aves e pescados',
  'padaria',
  'padaria e confeitaria',
  'confeitaria',
  'congelado',
  'congelados',
  'pratos prontos',
  'limpeza',
  'limpeza e lavanderia',
  'higiene',
  'higiene e beleza',
  'higiene pessoal',
  'perfumaria',
  'beleza',
  'casa e cozinha',
  'casa e utilidades',
  'utilidades domesticas',
  'bazar',
  'pet',
  'petshop',
  'pet shop',
  'bebe',
  'bebe e infantil',
  'bebe e crianca',
  'infantil',
  'descartavel',
  'descartaveis',
  'floricultura',
  'casa',
  'cozinha',
  'matinais',
  'bomboniere',
  'doces e sobremesas',
  'adega',
  'bebidas alcoolicas',
  'bebidas nao alcoolicas',
]);

/**
 * Corredores de família/subárvore ampla que comportam múltiplas folhas distintas:
 * NUNCA podem receber atribuição direta Nível Folha (`leaf` 1:1), devendo cair
 * exclusivamente em Nível Grupo (`group`) para restringir candidatos à Camada 3.
 */
export const BROAD_FAMILY_GROUP_ONLY_SEGMENTS: ReadonlySet<string> = new Set([
  'bovino',
  'bovinos',
  'carne bovina',
  'carnes bovinas',
  'corte bovino',
  'cortes bovinos',
  'suino',
  'suinos',
  'ave',
  'aves',
  'pescado',
  'pescados',
  'peixe',
  'peixes',
  'peixaria',
  'conserva',
  'conservas',
  'pescados em conserva',
  'peixes em conserva',
  'enlatado',
  'enlatados',
  'pasta',
  'pastas',
  'pate',
  'pates',
  'pastas e pates',
  'pates e pastas',
  'antepasto',
  'antepastos',
  'molho',
  'molhos',
  'molhos especiais',
  'molhos e temperos',
  'tempero',
  'temperos',
  'higiene bucal',
  'cuidados bucais',
  'limpeza cozinha',
  'limpeza de cozinha',
  'limpeza da cozinha',
  'lava louca',
  'lava loucas',
  'utensilios de limpeza',
  'cerveja',
  'cervejas',
  'vinho',
  'vinhos',
  'espumante',
  'espumantes',
  'destilado',
  'destilados',
  'queijo',
  'queijos',
  'embutido',
  'embutidos',
  'fruta',
  'frutas',
  'frutas citricas',
  'legume',
  'legumes',
  'verdura',
  'verduras',
  'pao',
  'paes',
  'biscoito',
  'biscoitos',
  'salgadinho',
  'salgadinhos',
  'snack',
  'snacks',
  'cafe',
  'cafes',
  'cha',
  'chas',
  'cafes e chas',
  'suco',
  'sucos',
  'refrigerante',
  'refrigerantes',
  'agua',
  'aguas',
  'leite',
  'leites',
  'iogurte',
  'iogurtes',
  'detergente',
  'detergentes',
  'sabao',
  'limpador',
  'limpadores',
]);

const AISLE_STOPWORDS: ReadonlySet<string> = new Set([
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
  'especial',
  'especiais',
  'tradicional',
  'tradicionais',
  'outros',
  'outras',
  'geral',
  'diversos',
]);

const NON_FOOD_DEPARTMENT_TOKENS: ReadonlySet<string> = new Set([
  'limpeza',
  'lavanderia',
  'higiene',
  'beleza',
  'perfumaria',
  'bebe',
  'infantil',
  'crianca',
  'fralda',
  'pet',
  'petshop',
  'casa',
  'utilidade',
  'descartavel',
  'bazar',
  'floricultura',
  'jardinagem',
  'automotivo',
  'eletro',
]);

const FOOD_DEPARTMENT_TOKENS: ReadonlySet<string> = new Set([
  'alimento',
  'mercearia',
  'hortifruti',
  'feira',
  'fruta',
  'verdura',
  'legume',
  'frio',
  'laticinio',
  'queijo',
  'iogurte',
  'leite',
  'acougue',
  'carne',
  'ave',
  'pescado',
  'peixaria',
  'padaria',
  'confeitaria',
  'bebida',
  'adega',
  'vinho',
  'cerveja',
  'congelado',
  'prato',
  'bomboniere',
  'doce',
  'emporio',
  'matinal',
  'grao',
  'massa',
]);

const MIN_LEAF_SCORE = 10.0;
const MIN_LEAF_MARGIN = 1.6;
const MIN_GROUP_PROMOTION_SCORE = 8.0;
const MIN_GROUP_DIRECT_SCORE = 8.2;
const MIN_GROUP_DIRECT_MARGIN = 1.2;

export interface AisleDeParaTaxonomyDoc {
  id: string;
  product_type_key: string;
  active?: boolean;
  produto_generico?: string;
  product_type_label?: string;
  categoria_macro?: string;
  subcategoria?: string;
  search_aliases?: string[];
  keywords?: string[];
  positive_keywords?: string[];
  synonyms?: string[];
  negative_keywords?: string[];
  excluded_terms?: string[];
  mapped_store_categories?: Partial<Record<string, ReadonlyArray<string>>> | null;
  manual_override?: boolean;
  manual_override_fields?: Record<string, boolean> | null;
}

export interface AisleDeParaTreeDoc {
  id: string;
  rede_slug: string;
  paths?: string[];
  tree?: StoreCategoryNode[];
  aisle_mappings?: Record<string, StoreAisleMappingEntry>;
}

export interface StoreAisleDeParaStore {
  listActiveTaxonomyDocs(): Promise<AisleDeParaTaxonomyDoc[]>;
  listStoreCategoryTreeDocs(options?: {
    networks?: ReadonlyArray<StoreSkuIndexNetworkSlug>;
  }): Promise<AisleDeParaTreeDoc[]>;
  saveTreeAisleMappings(
    redeSlug: StoreSkuIndexNetworkSlug,
    aisleMappings: Record<string, StoreAisleMappingEntry>,
    updatedAt: string,
  ): Promise<void>;
  mirrorLeafMappingsToTaxonomy(
    updates: ReadonlyArray<{
      docId: string;
      mapped_store_categories: Record<string, string[]>;
      updated_at: string;
    }>,
  ): Promise<{ writtenDocs: number }>;
}

export interface ClassifiedStoreAisleDecision {
  raw_path: string;
  normalized_path: string;
  status: 'leaf' | 'group' | 'unmapped';
  level: StoreAisleMappingLevel | null;
  mapped_product_type_key: string | null;
  mapped_group_key: string | null;
  mapped_categoria_macro: string | null;
  confidence: number;
  reason:
    | 'exact_or_high_confidence_leaf'
    | 'intragroup_leaf_tie_promoted_to_group'
    | 'direct_group_match'
    | 'broad_umbrella'
    | 'ambiguous'
    | 'no_match';
}

export interface StoreAisleAutoDeParaOptions {
  dryRun?: boolean;
  networks?: ReadonlyArray<StoreSkuIndexNetworkSlug>;
  nowIso?: string;
}

export interface NetworkAisleDeParaSummary {
  network: StoreSkuIndexNetworkSlug;
  paths_scanned: number;
  mapped_leaf: number;
  mapped_group: number;
  preserved_manual_override: number;
  unmapped: number;
}

export interface StoreAisleAutoDeParaResult {
  dryRun: boolean;
  total_paths_scanned: number;
  mapped_leaf_total: number;
  mapped_group_total: number;
  preserved_manual_override: number;
  unmapped_total: number;
  mirrored_taxonomy_docs: number;
  skipped_locked_taxonomy_docs: number;
  written_tree_docs: number;
  written_taxonomy_docs: number;
  by_network: NetworkAisleDeParaSummary[];
  sample_leaves: Array<{
    network: StoreSkuIndexNetworkSlug;
    raw_path: string;
    mapped_product_type_key: string;
    mapped_group_key: string | null;
    confidence: number;
  }>;
  sample_groups: Array<{
    network: StoreSkuIndexNetworkSlug;
    raw_path: string;
    mapped_group_key: string;
    mapped_categoria_macro: string | null;
    confidence: number;
  }>;
  sample_unmapped: Array<{
    network: StoreSkuIndexNetworkSlug;
    raw_path: string;
    reason: string;
  }>;
}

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
    }
  }
  return out;
}

function normalizeAsciiLower(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/&/g, ' e ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function singularizePtAisleToken(token: string): string {
  if (token.length < 4) return token;
  if (token.endsWith('oes') && token.length >= 5) return `${token.slice(0, -3)}ao`;
  if (token.endsWith('aes') && token.length >= 5) return `${token.slice(0, -3)}ao`;
  if (token.endsWith('eis') && token.length >= 5) return `${token.slice(0, -3)}el`;
  if (token.endsWith('is') && token.length >= 5 && !token.endsWith('ais')) return token;
  if (token.endsWith('es') && token.length >= 5 && /(r|z|n|l)es$/.test(token)) {
    return token.slice(0, -2);
  }
  if (
    token.endsWith('s') &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('is')
  ) {
    return token.slice(0, -1);
  }
  return token;
}

function tokenizeAisle(raw: string, excludeStopwords = true): string[] {
  const norm = normalizeAsciiLower(raw);
  if (!norm) return [];
  const out: string[] = [];
  for (const tok of norm.split(' ')) {
    if (tok.length < 2) continue;
    if (/^\d+$/.test(tok)) continue;
    const sing = singularizePtAisleToken(tok);
    if (excludeStopwords && (AISLE_STOPWORDS.has(tok) || AISLE_STOPWORDS.has(sing))) {
      continue;
    }
    out.push(sing);
  }
  return out;
}

function normalizePhraseSingular(raw: string): {
  exactNorm: string;
  singularNorm: string;
  tokens: string[];
} {
  const exactNorm = normalizeAsciiLower(raw);
  if (!exactNorm) return { exactNorm: '', singularNorm: '', tokens: [] };
  const singularNorm = exactNorm
    .split(' ')
    .map((t) => singularizePtAisleToken(t))
    .join(' ');
  const tokens = tokenizeAisle(raw, true);
  return { exactNorm, singularNorm, tokens };
}

function containsWholePhrase(haystackPadded: string, phrase: string): boolean {
  return phrase.length > 0 && haystackPadded.includes(` ${phrase} `);
}

/**
 * Extrai o prefixo de grupo canônico (`group_key`) de uma `product_type_key`
 * (ex.: `queijos__queijo_ralado` -> `queijos`).
 */
export function extractTaxonomyGroupKey(productTypeKey: string | null | undefined): string | null {
  if (typeof productTypeKey !== 'string') return null;
  const clean = productTypeKey.trim().toLowerCase();
  const sepIdx = clean.indexOf('__');
  if (sepIdx <= 0) return null;
  const prefix = clean.slice(0, sepIdx).trim();
  return prefix.length >= 2 ? prefix : null;
}

function extractTaxonomyLeafSegmentFromKey(productTypeKey: string): string {
  const clean = productTypeKey.trim().toLowerCase();
  const sepIdx = clean.indexOf('__');
  const leaf = sepIdx >= 0 ? clean.slice(sepIdx + 2) : clean;
  return leaf.replace(/_/g, ' ').trim();
}

function normalizeNetworkSlug(raw: unknown): StoreSkuIndexNetworkSlug | null {
  return normalizeOptionalRetailNetworkSlug(raw);
}

/**
 * Normaliza qualquer trilha departamental (`store_category_path` ou `store_category_trees`)
 * de forma unificada entre o gerador de de-para, a Camada 2 do Backfill e o payload do Mobile.
 */
export function normalizeStoreAislePath(rawPath: string | null | undefined): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return '';
  const stripped = stripDiacritics(rawPath)
    .toLowerCase()
    .replace(/&/g, ' e ')
    .replace(/[\\|»]/g, '/')
    .replace(/\s*>\s*/g, '/')
    .replace(/^\/+|\/+$/g, '');

  const segments = stripped
    .split('/')
    .map((seg) => seg.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const rootPrefixes = buildRootNetworkPrefixSet();
  while (
    segments.length > 1 &&
    rootPrefixes.has(segments[0]!.replace(/[^a-z0-9]+/g, ' ').trim())
  ) {
    segments.shift();
  }

  return segments.join(' > ');
}

function splitNormalizedPathSegments(normPath: string): string[] {
  return normPath
    .split(' > ')
    .map((s) => s.trim())
    .filter(Boolean);
}

function isUmbrellaSegment(segment: string): boolean {
  const clean = normalizeAsciiLower(segment);
  if (!clean) return true;
  if (UMBRELLA_BROAD_AISLE_SEGMENTS.has(clean)) return true;
  const sing = clean
    .split(' ')
    .map((t) => singularizePtAisleToken(t))
    .join(' ');
  return UMBRELLA_BROAD_AISLE_SEGMENTS.has(sing);
}

function classifyDepartmentDomain(rawText: string): 'food' | 'non_food' | 'unknown' {
  const tokens = tokenizeAisle(rawText, false);
  let hasNonFood = false;
  let hasFood = false;
  for (const t of tokens) {
    if (NON_FOOD_DEPARTMENT_TOKENS.has(t)) hasNonFood = true;
    if (FOOD_DEPARTMENT_TOKENS.has(t)) hasFood = true;
  }
  if (hasNonFood && !hasFood) return 'non_food';
  if (hasFood && !hasNonFood) return 'food';
  return 'unknown';
}

interface CompiledLeafProfile {
  readonly productTypeKey: string;
  readonly groupKey: string | null;
  readonly categoriaMacro: string | null;
  readonly domain: 'food' | 'non_food' | 'unknown';
  readonly phrases: ReadonlyArray<{
    readonly exactNorm: string;
    readonly singularNorm: string;
    readonly tokens: ReadonlyArray<string>;
    readonly weight: number;
  }>;
  readonly negativePhrases: ReadonlyArray<string>;
  readonly contextTokens: ReadonlySet<string>;
}

interface CompiledGroupProfile {
  readonly groupKey: string;
  readonly categoriaMacro: string | null;
  readonly domain: 'food' | 'non_food' | 'unknown';
  readonly phrases: ReadonlyArray<{
    readonly exactNorm: string;
    readonly singularNorm: string;
    readonly tokens: ReadonlyArray<string>;
    readonly weight: number;
  }>;
  readonly contextTokens: ReadonlySet<string>;
  readonly memberCount: number;
}

export interface DeterministicAisleDeParaMatcher {
  readonly activeTaxonomyKeys: ReadonlySet<string>;
  readonly leafProfiles: ReadonlyArray<CompiledLeafProfile>;
  readonly groupProfiles: ReadonlyArray<CompiledGroupProfile>;
}

export function buildDeterministicAisleDeParaMatcher(
  taxonomyDocs: ReadonlyArray<AisleDeParaTaxonomyDoc>,
): DeterministicAisleDeParaMatcher {
  const activeTaxonomyKeys = new Set<string>();
  const leafProfiles: CompiledLeafProfile[] = [];

  interface GroupAccumulator {
    groupKey: string;
    macroCounts: Map<string, number>;
    domainVotes: { food: number; non_food: number };
    subcategories: Set<string>;
    contextTokens: Set<string>;
    headTokenCounts: Map<string, number>;
    memberCount: number;
  }
  const groupAccMap = new Map<string, GroupAccumulator>();

  for (const doc of taxonomyDocs) {
    if (doc.active === false) continue;
    const key = (doc.product_type_key || doc.id || '').trim().toLowerCase();
    if (!key || !isValidCanonicalProductTypeKey(key)) continue;
    activeTaxonomyKeys.add(key);

    const groupKey = extractTaxonomyGroupKey(key);
    const categoriaMacro = doc.categoria_macro?.trim() || null;
    const subcategoria = doc.subcategoria?.trim() || '';
    const macroDomain = classifyDepartmentDomain(`${categoriaMacro ?? ''} ${subcategoria}`);

    const phrases: Array<{
      exactNorm: string;
      singularNorm: string;
      tokens: string[];
      weight: number;
    }> = [];
    const seenPhrase = new Set<string>();

    const addPhrase = (raw: string | undefined | null, weight: number) => {
      if (!raw || typeof raw !== 'string') return;
      const { exactNorm, singularNorm, tokens } = normalizePhraseSingular(raw);
      if (!singularNorm || tokens.length === 0) return;
      if (tokens.length === 1 && tokens[0]!.length < 3) return;
      if (isUmbrellaSegment(exactNorm)) return;
      if (seenPhrase.has(singularNorm)) return;
      seenPhrase.add(singularNorm);
      phrases.push({ exactNorm, singularNorm, tokens, weight });
    };

    addPhrase(doc.produto_generico, 1.15);
    addPhrase(doc.product_type_label, 1.12);
    addPhrase(extractTaxonomyLeafSegmentFromKey(key), 1.08);
    for (const alias of doc.search_aliases ?? []) addPhrase(alias, 1.0);
    for (const kw of doc.positive_keywords ?? []) addPhrase(kw, 0.96);
    for (const kw of doc.keywords ?? []) addPhrase(kw, 0.94);
    for (const syn of doc.synonyms ?? []) addPhrase(syn, 0.94);

    const negativeSet = new Set<string>();
    for (const rawNeg of [...(doc.negative_keywords ?? []), ...(doc.excluded_terms ?? [])]) {
      const { exactNorm, singularNorm } = normalizePhraseSingular(rawNeg);
      if (exactNorm.length >= 3) negativeSet.add(exactNorm);
      if (singularNorm.length >= 3) negativeSet.add(singularNorm);
    }

    const contextTokens = new Set<string>();
    for (const t of tokenizeAisle(
      `${categoriaMacro ?? ''} ${subcategoria} ${groupKey ? groupKey.replace(/_/g, ' ') : ''}`,
      true,
    )) {
      contextTokens.add(t);
    }

    leafProfiles.push({
      productTypeKey: key,
      groupKey,
      categoriaMacro,
      domain: macroDomain,
      phrases,
      negativePhrases: Array.from(negativeSet),
      contextTokens,
    });

    if (groupKey) {
      let acc = groupAccMap.get(groupKey);
      if (!acc) {
        acc = {
          groupKey,
          macroCounts: new Map<string, number>(),
          domainVotes: { food: 0, non_food: 0 },
          subcategories: new Set<string>(),
          contextTokens: new Set<string>(),
          headTokenCounts: new Map<string, number>(),
          memberCount: 0,
        };
        groupAccMap.set(groupKey, acc);
      }
      acc.memberCount += 1;
      if (categoriaMacro) {
        acc.macroCounts.set(categoriaMacro, (acc.macroCounts.get(categoriaMacro) ?? 0) + 1);
      }
      if (macroDomain === 'non_food') acc.domainVotes.non_food += 1;
      else if (macroDomain === 'food') acc.domainVotes.food += 1;
      if (subcategoria) acc.subcategories.add(subcategoria);
      for (const t of contextTokens) acc.contextTokens.add(t);

      const genericTokens = tokenizeAisle(doc.produto_generico || doc.product_type_label || '', true);
      if (genericTokens.length > 0) {
        const head = genericTokens[0]!;
        acc.headTokenCounts.set(head, (acc.headTokenCounts.get(head) ?? 0) + 1);
      }
    }
  }

  // Compila perfis de Grupo (`group_key`) a partir dos próprios nós ativos da taxonomia
  const groupProfiles: CompiledGroupProfile[] = [];
  for (const acc of groupAccMap.values()) {
    const groupPhrases: Array<{
      exactNorm: string;
      singularNorm: string;
      tokens: string[];
      weight: number;
    }> = [];
    const seen = new Set<string>();

    const addGroupPhrase = (raw: string, weight: number) => {
      const { exactNorm, singularNorm, tokens } = normalizePhraseSingular(raw);
      if (!singularNorm || tokens.length === 0) return;
      if (tokens.length === 1 && tokens[0]!.length < 3) return;
      if (isUmbrellaSegment(exactNorm)) return;
      if (seen.has(singularNorm)) return;
      seen.add(singularNorm);
      groupPhrases.push({ exactNorm, singularNorm, tokens, weight });
    };

    const groupHuman = acc.groupKey.replace(/_/g, ' ').trim();
    addGroupPhrase(groupHuman, 1.15);

    for (const sub of acc.subcategories) {
      // Subcategorias podem ter composto com "e" (ex.: "Águas e Sucos", "Grãos e Cereais")
      addGroupPhrase(sub, 1.0);
      for (const part of sub.split(/\s*(?:,|\/|\be\b)\s*/i)) {
        const cleanPart = part.trim();
        if (cleanPart.length >= 4 && !isUmbrellaSegment(cleanPart)) {
          // Só adiciona sub-termo quando alinhado com o próprio prefixo do grupo ou com os nós do grupo
          const partTokens = tokenizeAisle(cleanPart, true);
          const groupTokens = new Set(tokenizeAisle(groupHuman, true));
          if (partTokens.some((t) => groupTokens.has(t))) {
            addGroupPhrase(cleanPart, 0.96);
          }
        }
      }
    }

    // Se a maioria dos nós do grupo compartilha o mesmo substantivo cabeça (ex.: "queijo", "agua", "arroz")
    for (const [headToken, count] of acc.headTokenCounts.entries()) {
      if (count >= 2 && count / acc.memberCount >= 0.6 && !isUmbrellaSegment(headToken)) {
        addGroupPhrase(headToken, 1.05);
      }
    }

    let dominantMacro: string | null = null;
    let dominantMacroCount = 0;
    for (const [macro, count] of acc.macroCounts.entries()) {
      if (count > dominantMacroCount) {
        dominantMacro = macro;
        dominantMacroCount = count;
      }
    }

    const domain: 'food' | 'non_food' | 'unknown' =
      acc.domainVotes.non_food > 0 && acc.domainVotes.food === 0
        ? 'non_food'
        : acc.domainVotes.food > 0 && acc.domainVotes.non_food === 0
          ? 'food'
          : 'unknown';

    if (groupPhrases.length > 0) {
      groupProfiles.push({
        groupKey: acc.groupKey,
        categoriaMacro: dominantMacro,
        domain,
        phrases: groupPhrases,
        contextTokens: acc.contextTokens,
        memberCount: acc.memberCount,
      });
    }
  }

  return {
    activeTaxonomyKeys,
    leafProfiles,
    groupProfiles,
  };
}

/**
 * Classifica deterministicamente um caminho de gôndola de loja (`store_category_trees`)
 * em `leaf` (1:1 `product_type_key`), `group` (`group_key` amplo) ou `unmapped`.
 */
export function classifyStoreAislePathDeterministically(
  rawPath: string,
  matcher: DeterministicAisleDeParaMatcher,
): ClassifiedStoreAisleDecision {
  const normalizedPath = normalizeStoreAislePath(rawPath);
  if (!normalizedPath) {
    return {
      raw_path: rawPath,
      normalized_path: '',
      status: 'unmapped',
      level: null,
      mapped_product_type_key: null,
      mapped_group_key: null,
      mapped_categoria_macro: null,
      confidence: 0,
      reason: 'no_match',
    };
  }

  const segments = splitNormalizedPathSegments(normalizedPath);
  const leafSegment = segments[segments.length - 1] ?? '';
  const parentSegments = segments.slice(0, -1);
  const immediateParent = parentSegments[parentSegments.length - 1] ?? '';
  const rootSegment = segments[0] ?? '';

  // Trava 1: Corredores guarda-chuva / amplos demais (ex.: "alimentos", "Empório", "Mercearia")
  if (isUmbrellaSegment(leafSegment)) {
    return {
      raw_path: rawPath,
      normalized_path: normalizedPath,
      status: 'unmapped',
      level: null,
      mapped_product_type_key: null,
      mapped_group_key: null,
      mapped_categoria_macro: null,
      confidence: 0,
      reason: 'broad_umbrella',
    };
  }

  const fullPathNorm = normalizePhraseSingular(segments.join(' '));
  const fullPathPadded = ` ${fullPathNorm.singularNorm} `;
  const fullPathExactPadded = ` ${fullPathNorm.exactNorm} `;

  const leafNorm = normalizePhraseSingular(leafSegment);
  const leafTokenSet = new Set(leafNorm.tokens);
  const leafPadded = ` ${leafNorm.singularNorm} `;
  const leafExactPadded = ` ${leafNorm.exactNorm} `;

  const parentPlusLeafRaw =
    immediateParent && !isUmbrellaSegment(immediateParent)
      ? `${immediateParent} ${leafSegment}`
      : '';
  const parentPlusLeafNorm = parentPlusLeafRaw ? normalizePhraseSingular(parentPlusLeafRaw) : null;
  const parentPlusLeafTokenSet = parentPlusLeafNorm ? new Set(parentPlusLeafNorm.tokens) : null;
  const parentPlusLeafPadded = parentPlusLeafNorm ? ` ${parentPlusLeafNorm.singularNorm} ` : '';
  const parentPlusLeafExactPadded = parentPlusLeafNorm ? ` ${parentPlusLeafNorm.exactNorm} ` : '';

  const ancestorTokens = new Set(tokenizeAisle(parentSegments.join(' '), true));
  const pathDomain = classifyDepartmentDomain(
    parentSegments.length > 0 ? `${rootSegment} ${immediateParent}` : leafSegment,
  );

  // -------------------------------------------------------------------------
  // 1) Avalia candidatos de Nível Folha (`leaf`)
  // -------------------------------------------------------------------------
  const leafCandidates: Array<{ profile: CompiledLeafProfile; score: number }> = [];

  for (const profile of matcher.leafProfiles) {
    // Trava 2: Coerência departamental alimento vs. não-alimento
    if (pathDomain !== 'unknown' && profile.domain !== 'unknown' && pathDomain !== profile.domain) {
      continue;
    }

    // Trava 3: Veto rígido por negative_keywords / excluded_terms em qualquer segmento da trilha
    let vetoed = false;
    for (const neg of profile.negativePhrases) {
      if (containsWholePhrase(fullPathPadded, neg) || containsWholePhrase(fullPathExactPadded, neg)) {
        vetoed = true;
        break;
      }
    }
    if (vetoed) continue;

    let bestPhraseScore = 0;

    for (const phrase of profile.phrases) {
      let score = 0;
      const wordCount = phrase.tokens.length;

      // 1a) Match exato do segmento folha inteiro (ex.: "Queijo Ralado" == "queijo ralado")
      if (leafNorm.singularNorm === phrase.singularNorm || leafNorm.exactNorm === phrase.exactNorm) {
        score = wordCount >= 2 ? 15.0 : 11.2;
      } else if (
        parentPlusLeafNorm &&
        (parentPlusLeafNorm.singularNorm === phrase.singularNorm ||
          parentPlusLeafNorm.exactNorm === phrase.exactNorm)
      ) {
        // Ex.: "Queijos > Ralado" -> "queijo ralado"
        score = 13.8;
      } else if (
        wordCount >= 2 &&
        (containsWholePhrase(leafPadded, phrase.singularNorm) ||
          containsWholePhrase(leafExactPadded, phrase.exactNorm))
      ) {
        score = 11.5 + Math.min(wordCount, 3) * 0.8;
      } else if (
        wordCount >= 2 &&
        phrase.tokens.every((t) => leafTokenSet.has(t))
      ) {
        score = 10.6 + Math.min(wordCount, 3) * 0.6;
      } else if (
        wordCount >= 2 &&
        parentPlusLeafNorm &&
        parentPlusLeafTokenSet &&
        leafNorm.tokens.length >= 1 &&
        phrase.tokens.every((t) => parentPlusLeafTokenSet.has(t)) &&
        phrase.tokens.some((t) => leafTokenSet.has(t))
      ) {
        // Combinação pai imediato + folha (ex.: "Azeites > Extra Virgem" -> "azeite extra virgem")
        const containsContiguous =
          containsWholePhrase(parentPlusLeafPadded, phrase.singularNorm) ||
          containsWholePhrase(parentPlusLeafExactPadded, phrase.exactNorm);
        score = containsContiguous ? 11.6 : 10.2;
      }

      if (score > 0) {
        const weighted = score * phrase.weight;
        if (weighted > bestPhraseScore) {
          bestPhraseScore = weighted;
        }
      }
    }

    if (bestPhraseScore <= 0) continue;

    // Contexto dos segmentos ancestrais (boost de coerência departamental)
    let contextBonus = 0;
    if (ancestorTokens.size > 0) {
      let overlap = 0;
      for (const t of ancestorTokens) {
        if (profile.contextTokens.has(t)) overlap += 1;
      }
      if (overlap > 0) {
        contextBonus += Math.min(3.0, 1.4 + overlap * 0.7);
      }
    }

    // Se o segmento folha é uma única palavra genérica que coincide com o nome do próprio grupo
    // com múltiplos irmãos (ex.: "Frios e Laticínios > Queijos"), penaliza para evitar forçar folha
    // e deixar o motor de Grupo classificar corretamente.
    if (leafNorm.tokens.length === 1 && profile.groupKey) {
      const groupSing = normalizePhraseSingular(profile.groupKey.replace(/_/g, ' ')).singularNorm;
      if (groupSing === leafNorm.singularNorm) {
        bestPhraseScore -= 4.5;
      }
    }

    const totalScore = Math.round((bestPhraseScore + contextBonus) * 100) / 100;
    if (totalScore > 0) {
      leafCandidates.push({ profile, score: totalScore });
    }
  }

  leafCandidates.sort((a, b) => b.score - a.score);

  if (leafCandidates.length > 0) {
    const top = leafCandidates[0]!;
    const second = leafCandidates[1] ?? null;

    // Verifica se o segmento folha é um corredor amplo/misto ou casa diretamente como Grupo com múltiplos membros
    // (ex.: "Açougue > Bovinos", "Higiene Bucal", "Pastas e Patês", "Bebidas > Águas" nunca forçam leaf 1:1)
    const leafIsBroadFamilyOnly =
      BROAD_FAMILY_GROUP_ONLY_SEGMENTS.has(leafNorm.exactNorm) ||
      BROAD_FAMILY_GROUP_ONLY_SEGMENTS.has(leafNorm.singularNorm);
    const leafMatchesMultiMemberGroup =
      leafIsBroadFamilyOnly ||
      matcher.groupProfiles.some(
        (g) =>
          g.memberCount >= 2 &&
          g.phrases.some(
            (p) => p.singularNorm === leafNorm.singularNorm || p.exactNorm === leafNorm.exactNorm,
          ),
      );

    if (
      !leafMatchesMultiMemberGroup &&
      top.score >= MIN_LEAF_SCORE &&
      (!second || top.score - second.score >= MIN_LEAF_MARGIN) &&
      matcher.activeTaxonomyKeys.has(top.profile.productTypeKey)
    ) {
      return {
        raw_path: rawPath,
        normalized_path: normalizedPath,
        status: 'leaf',
        level: 'leaf',
        mapped_product_type_key: top.profile.productTypeKey,
        mapped_group_key: top.profile.groupKey,
        mapped_categoria_macro: top.profile.categoriaMacro,
        confidence: Math.min(0.99, Math.round((top.score / 18) * 100) / 100),
        reason: 'exact_or_high_confidence_leaf',
      };
    }

    // Empate intragrupo: 2+ folhas de alta confiança da MESMA família -> promove para Nível Grupo!
    if (top.score >= MIN_GROUP_PROMOTION_SCORE && top.profile.groupKey) {
      const closeCompetitors = leafCandidates.filter((c) => top.score - c.score < MIN_LEAF_MARGIN);
      const uniqueGroups = new Set(
        closeCompetitors.map((c) => c.profile.groupKey).filter((g): g is string => Boolean(g)),
      );
      if (uniqueGroups.size === 1) {
        return {
          raw_path: rawPath,
          normalized_path: normalizedPath,
          status: 'group',
          level: 'group',
          mapped_product_type_key: null,
          mapped_group_key: top.profile.groupKey,
          mapped_categoria_macro: top.profile.categoriaMacro,
          confidence: Math.min(0.95, Math.round((top.score / 16) * 100) / 100),
          reason: 'intragroup_leaf_tie_promoted_to_group',
        };
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2) Avalia Nível Corredor/Grupo (`group`) diretamente contra `groupProfiles`
  // -------------------------------------------------------------------------
  const groupCandidates: Array<{ profile: CompiledGroupProfile; score: number }> = [];

  for (const gProfile of matcher.groupProfiles) {
    if (pathDomain !== 'unknown' && gProfile.domain !== 'unknown' && pathDomain !== gProfile.domain) {
      continue;
    }

    let bestScore = 0;
    for (const phrase of gProfile.phrases) {
      let score = 0;
      if (leafNorm.singularNorm === phrase.singularNorm || leafNorm.exactNorm === phrase.exactNorm) {
        score = 12.0;
      } else if (
        containsWholePhrase(leafPadded, phrase.singularNorm) ||
        containsWholePhrase(leafExactPadded, phrase.exactNorm)
      ) {
        score = phrase.tokens.length >= 2 ? 10.5 : 8.6;
      } else if (
        phrase.tokens.length >= 2 &&
        phrase.tokens.every((t) => leafTokenSet.has(t))
      ) {
        score = 9.4;
      } else if (
        immediateParent &&
        !isUmbrellaSegment(immediateParent) &&
        normalizePhraseSingular(immediateParent).singularNorm === phrase.singularNorm
      ) {
        // Ex.: "Frios e Laticínios > Queijos > Queijos Especiais" -> herda grupo "queijos" do pai imediato
        score = 8.4;
      }

      if (score > 0) {
        const weighted = score * phrase.weight;
        if (weighted > bestScore) bestScore = weighted;
      }
    }

    if (bestScore <= 0) continue;

    let contextBonus = 0;
    if (ancestorTokens.size > 0) {
      let overlap = 0;
      for (const t of ancestorTokens) {
        if (gProfile.contextTokens.has(t)) overlap += 1;
      }
      if (overlap > 0) {
        contextBonus += Math.min(2.5, 1.0 + overlap * 0.6);
      }
    }

    groupCandidates.push({
      profile: gProfile,
      score: Math.round((bestScore + contextBonus) * 100) / 100,
    });
  }

  groupCandidates.sort((a, b) => b.score - a.score);

  if (groupCandidates.length > 0) {
    const topG = groupCandidates[0]!;
    const secondG = groupCandidates[1] ?? null;
    if (
      topG.score >= MIN_GROUP_DIRECT_SCORE &&
      (!secondG || topG.score - secondG.score >= MIN_GROUP_DIRECT_MARGIN)
    ) {
      return {
        raw_path: rawPath,
        normalized_path: normalizedPath,
        status: 'group',
        level: 'group',
        mapped_product_type_key: null,
        mapped_group_key: topG.profile.groupKey,
        mapped_categoria_macro: topG.profile.categoriaMacro,
        confidence: Math.min(0.95, Math.round((topG.score / 15) * 100) / 100),
        reason: 'direct_group_match',
      };
    }

    return {
      raw_path: rawPath,
      normalized_path: normalizedPath,
      status: 'unmapped',
      level: null,
      mapped_product_type_key: null,
      mapped_group_key: null,
      mapped_categoria_macro: null,
      confidence: 0,
      reason: 'ambiguous',
    };
  }

  return {
    raw_path: rawPath,
    normalized_path: normalizedPath,
    status: 'unmapped',
    level: null,
    mapped_product_type_key: null,
    mapped_group_key: null,
    mapped_categoria_macro: null,
    confidence: 0,
    reason: leafCandidates.length > 0 ? 'ambiguous' : 'no_match',
  };
}

function collectAllPathsFromTreeDoc(treeDoc: AisleDeParaTreeDoc): string[] {
  const byNorm = new Map<string, string>();
  const push = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const norm = normalizeStoreAislePath(clean);
    if (!norm) return;
    if (!byNorm.has(norm)) {
      byNorm.set(norm, clean);
    }
  };

  for (const p of treeDoc.paths ?? []) {
    if (typeof p === 'string') push(p);
  }

  const walk = (nodes: ReadonlyArray<StoreCategoryNode> | undefined, parentPath = '') => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const name = typeof node.name === 'string' ? node.name.trim() : '';
      const path =
        typeof node.path === 'string' && node.path.trim().length > 0
          ? node.path.trim()
          : parentPath && name
            ? `${parentPath} > ${name}`
            : name;
      if (path) push(path);
      if (Array.isArray(node.children) && node.children.length > 0) {
        walk(node.children, path);
      }
    }
  };
  walk(treeDoc.tree);

  return Array.from(byNorm.values());
}

/**
 * Implementação Firestore real para persistir `aisle_mappings` em `store_category_trees`
 * e espelhar caminhos de Nível Folha em `product_taxonomy.mapped_store_categories`.
 */
export class FirestoreStoreAisleDeParaStore implements StoreAisleDeParaStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listActiveTaxonomyDocs(): Promise<AisleDeParaTaxonomyDoc[]> {
    const snap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).limit(1500).get();
    const out: AisleDeParaTaxonomyDoc[] = [];
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown>) ?? {};
      if (data.active === false) continue;
      const ptk = readStr(data, ['product_type_key']) || doc.id;
      const manualFields =
        data.manual_override_fields &&
        typeof data.manual_override_fields === 'object' &&
        !Array.isArray(data.manual_override_fields)
          ? (data.manual_override_fields as Record<string, boolean>)
          : null;
      out.push({
        id: doc.id,
        product_type_key: ptk,
        active: true,
        produto_generico: readStr(data, ['produto_generico']) || undefined,
        product_type_label: readStr(data, ['product_type_label']) || undefined,
        categoria_macro: readStr(data, ['categoria_macro']) || undefined,
        subcategoria: readStr(data, ['subcategoria']) || undefined,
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
        manual_override: data.manual_override === true,
        manual_override_fields: manualFields,
      });
    }
    return out;
  }

  async listStoreCategoryTreeDocs(options?: {
    networks?: ReadonlyArray<StoreSkuIndexNetworkSlug>;
  }): Promise<AisleDeParaTreeDoc[]> {
    const allowed =
      options?.networks && options.networks.length > 0 ? new Set(options.networks) : null;
    const snap = await this.db.collection(STORE_CATEGORY_TREES_COLLECTION).limit(20).get();
    const out: AisleDeParaTreeDoc[] = [];
    for (const doc of snap.docs) {
      const data = (doc.data() as Record<string, unknown>) ?? {};
      const slug = normalizeNetworkSlug(readStr(data, ['rede_slug']) || doc.id);
      if (!slug) continue;
      if (allowed && !allowed.has(slug)) continue;
      out.push({
        id: doc.id,
        rede_slug: slug,
        paths: readStrArray(data.paths),
        tree: Array.isArray(data.tree) ? (data.tree as StoreCategoryNode[]) : [],
        aisle_mappings:
          data.aisle_mappings &&
          typeof data.aisle_mappings === 'object' &&
          !Array.isArray(data.aisle_mappings)
            ? (data.aisle_mappings as Record<string, StoreAisleMappingEntry>)
            : undefined,
      });
    }
    return out;
  }

  async saveTreeAisleMappings(
    redeSlug: StoreSkuIndexNetworkSlug,
    aisleMappings: Record<string, StoreAisleMappingEntry>,
    updatedAt: string,
  ): Promise<void> {
    await this.db
      .collection(STORE_CATEGORY_TREES_COLLECTION)
      .doc(redeSlug)
      .set(
        {
          aisle_mappings: aisleMappings,
          aisle_mappings_updated_at: updatedAt,
        },
        { merge: true },
      );
  }

  async mirrorLeafMappingsToTaxonomy(
    updates: ReadonlyArray<{
      docId: string;
      mapped_store_categories: Record<string, string[]>;
      updated_at: string;
    }>,
  ): Promise<{ writtenDocs: number }> {
    if (updates.length === 0) return { writtenDocs: 0 };
    const col = this.db.collection(PRODUCT_TAXONOMY_COLLECTION);
    let writtenDocs = 0;

    for (let i = 0; i < updates.length; i += FIRESTORE_WRITE_BATCH_CHUNK) {
      const slice = updates.slice(i, i + FIRESTORE_WRITE_BATCH_CHUNK);
      const batch = this.db.batch();
      for (const u of slice) {
        batch.set(
          col.doc(u.docId),
          {
            mapped_store_categories: u.mapped_store_categories,
            updated_at: u.updated_at,
          },
          { merge: true },
        );
      }
      await batch.commit();
      writtenDocs += slice.length;
    }

    return { writtenDocs };
  }
}

/**
 * Store em memória para testes unitários offline.
 */
export class InMemoryStoreAisleDeParaStore implements StoreAisleDeParaStore {
  readonly taxonomyDocs = new Map<string, AisleDeParaTaxonomyDoc>();
  readonly treeDocs = new Map<string, AisleDeParaTreeDoc>();
  treeWriteCount = 0;
  taxonomyWriteCount = 0;

  constructor(seed?: {
    taxonomyDocs?: ReadonlyArray<AisleDeParaTaxonomyDoc>;
    treeDocs?: ReadonlyArray<AisleDeParaTreeDoc>;
  }) {
    for (const doc of seed?.taxonomyDocs ?? []) {
      this.taxonomyDocs.set(doc.id, structuredClone(doc));
    }
    for (const doc of seed?.treeDocs ?? []) {
      const key = normalizeNetworkSlug(doc.rede_slug || doc.id) ?? doc.id;
      this.treeDocs.set(key, structuredClone(doc));
    }
  }

  async listActiveTaxonomyDocs(): Promise<AisleDeParaTaxonomyDoc[]> {
    return Array.from(this.taxonomyDocs.values())
      .filter((d) => d.active !== false)
      .map((d) => structuredClone(d));
  }

  async listStoreCategoryTreeDocs(options?: {
    networks?: ReadonlyArray<StoreSkuIndexNetworkSlug>;
  }): Promise<AisleDeParaTreeDoc[]> {
    const allowed =
      options?.networks && options.networks.length > 0 ? new Set(options.networks) : null;
    const out: AisleDeParaTreeDoc[] = [];
    for (const doc of this.treeDocs.values()) {
      const slug = normalizeNetworkSlug(doc.rede_slug || doc.id);
      if (!slug) continue;
      if (allowed && !allowed.has(slug)) continue;
      out.push(structuredClone(doc));
    }
    return out;
  }

  async saveTreeAisleMappings(
    redeSlug: StoreSkuIndexNetworkSlug,
    aisleMappings: Record<string, StoreAisleMappingEntry>,
    _updatedAt: string,
  ): Promise<void> {
    const existing = this.treeDocs.get(redeSlug) ?? {
      id: redeSlug,
      rede_slug: redeSlug,
      paths: [],
      tree: [],
    };
    existing.aisle_mappings = structuredClone(aisleMappings);
    this.treeDocs.set(redeSlug, existing);
    this.treeWriteCount += 1;
  }

  async mirrorLeafMappingsToTaxonomy(
    updates: ReadonlyArray<{
      docId: string;
      mapped_store_categories: Record<string, string[]>;
      updated_at: string;
    }>,
  ): Promise<{ writtenDocs: number }> {
    let writtenDocs = 0;
    for (const u of updates) {
      const existing = this.taxonomyDocs.get(u.docId);
      if (!existing) continue;
      existing.mapped_store_categories = structuredClone(u.mapped_store_categories);
      this.taxonomyDocs.set(u.docId, existing);
      writtenDocs += 1;
      this.taxonomyWriteCount += 1;
    }
    return { writtenDocs };
  }
}

function isTaxonomyMappedCategoriesLocked(doc: AisleDeParaTaxonomyDoc): boolean {
  return (
    doc.manual_override === true ||
    doc.manual_override_fields?.mapped_store_categories === true
  );
}

/**
 * Executa a rotina determinística (Zero IA) de De-Para de Gôndolas:
 * - Lê `store_category_trees` (Mambo, Natural da Terra, Pão de Açúcar, St. Marche) e `product_taxonomy`
 * - Gera mapeamentos em dois níveis (`leaf` -> `product_type_key` exata; `group` -> `group_key` amplo)
 * - Preserva estritamente qualquer `manual_override === true` em `store_category_trees` e `product_taxonomy`
 * - Com `dryRun: false`, persiste `aisle_mappings` em `store_category_trees` e espelha folhas em
 *   `product_taxonomy.mapped_store_categories`.
 */
export async function runStoreAisleAutoDePara(
  options?: StoreAisleAutoDeParaOptions,
  deps?: { store?: StoreAisleDeParaStore },
): Promise<StoreAisleAutoDeParaResult> {
  const dryRun = options?.dryRun !== false;
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const store = deps?.store ?? new FirestoreStoreAisleDeParaStore();

  const [taxonomyDocs, treeDocs] = await Promise.all([
    store.listActiveTaxonomyDocs(),
    store.listStoreCategoryTreeDocs({ networks: options?.networks }),
  ]);

  const matcher = buildDeterministicAisleDeParaMatcher(taxonomyDocs);
  const taxonomyByKey = new Map<string, AisleDeParaTaxonomyDoc>();
  for (const doc of taxonomyDocs) {
    const key = (doc.product_type_key || doc.id).trim().toLowerCase();
    if (key && matcher.activeTaxonomyKeys.has(key)) {
      taxonomyByKey.set(key, doc);
    }
  }

  let totalPathsScanned = 0;
  let mappedLeafTotal = 0;
  let mappedGroupTotal = 0;
  let preservedManualOverride = 0;
  let unmappedTotal = 0;

  const byNetwork: NetworkAisleDeParaSummary[] = [];
  const sampleLeaves: StoreAisleAutoDeParaResult['sample_leaves'] = [];
  const sampleGroups: StoreAisleAutoDeParaResult['sample_groups'] = [];
  const sampleUnmapped: StoreAisleAutoDeParaResult['sample_unmapped'] = [];

  // Acumula caminhos Nível Folha por `product_type_key` -> `network` -> `raw_path[]`
  const mirrorAdditionsByPtk = new Map<string, Map<StoreSkuIndexNetworkSlug, Map<string, string>>>();
  const pendingTreeSaves: Array<{
    network: StoreSkuIndexNetworkSlug;
    aisleMappings: Record<string, StoreAisleMappingEntry>;
  }> = [];

  const registerMirrorLeaf = (
    ptk: string,
    network: StoreSkuIndexNetworkSlug,
    normPath: string,
    rawPath: string,
  ) => {
    let byNet = mirrorAdditionsByPtk.get(ptk);
    if (!byNet) {
      byNet = new Map();
      mirrorAdditionsByPtk.set(ptk, byNet);
    }
    let pathMap = byNet.get(network);
    if (!pathMap) {
      pathMap = new Map();
      byNet.set(network, pathMap);
    }
    if (!pathMap.has(normPath)) {
      pathMap.set(normPath, rawPath);
    }
  };

  for (const treeDoc of treeDocs) {
    const network = normalizeNetworkSlug(treeDoc.rede_slug || treeDoc.id);
    if (!network) continue;

    const existingMappings = treeDoc.aisle_mappings ?? {};
    const nextMappings: Record<string, StoreAisleMappingEntry> = {};

    // Preserva integralmente entradas existentes com `manual_override === true`
    const lockedNormPaths = new Set<string>();
    for (const [keyPath, entry] of Object.entries(existingMappings)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.manual_override === true) {
        const normKey = normalizeStoreAislePath(entry.normalized_path || entry.raw_path || keyPath);
        if (!normKey) continue;
        lockedNormPaths.add(normKey);
        nextMappings[normKey] = {
          ...entry,
          normalized_path: normKey,
          manual_override: true,
          mapping_source: 'manual_override',
        };
        if (entry.level === 'leaf' && entry.mapped_product_type_key) {
          registerMirrorLeaf(
            entry.mapped_product_type_key,
            network,
            normKey,
            entry.raw_path || keyPath,
          );
        }
      }
    }

    const paths = collectAllPathsFromTreeDoc(treeDoc);
    let netScanned = 0;
    let netLeaf = 0;
    let netGroup = 0;
    let netManual = 0;
    let netUnmapped = 0;

    for (const rawPath of paths) {
      const normPath = normalizeStoreAislePath(rawPath);
      if (!normPath) continue;
      netScanned += 1;
      totalPathsScanned += 1;

      if (lockedNormPaths.has(normPath)) {
        netManual += 1;
        preservedManualOverride += 1;
        continue;
      }

      const decision = classifyStoreAislePathDeterministically(rawPath, matcher);
      if (decision.status === 'leaf' && decision.mapped_product_type_key) {
        netLeaf += 1;
        mappedLeafTotal += 1;
        nextMappings[normPath] = {
          raw_path: rawPath,
          normalized_path: normPath,
          level: 'leaf',
          mapped_product_type_key: decision.mapped_product_type_key,
          mapped_group_key: decision.mapped_group_key,
          mapped_categoria_macro: decision.mapped_categoria_macro,
          confidence: decision.confidence,
          mapping_source: 'deterministic_auto',
          manual_override: false,
          updated_at: nowIso,
        };
        registerMirrorLeaf(decision.mapped_product_type_key, network, normPath, rawPath);
        if (sampleLeaves.length < 15) {
          sampleLeaves.push({
            network,
            raw_path: rawPath,
            mapped_product_type_key: decision.mapped_product_type_key,
            mapped_group_key: decision.mapped_group_key,
            confidence: decision.confidence,
          });
        }
      } else if (decision.status === 'group' && decision.mapped_group_key) {
        netGroup += 1;
        mappedGroupTotal += 1;
        nextMappings[normPath] = {
          raw_path: rawPath,
          normalized_path: normPath,
          level: 'group',
          mapped_product_type_key: null,
          mapped_group_key: decision.mapped_group_key,
          mapped_categoria_macro: decision.mapped_categoria_macro,
          confidence: decision.confidence,
          mapping_source: 'deterministic_auto',
          manual_override: false,
          updated_at: nowIso,
        };
        if (sampleGroups.length < 15) {
          sampleGroups.push({
            network,
            raw_path: rawPath,
            mapped_group_key: decision.mapped_group_key,
            mapped_categoria_macro: decision.mapped_categoria_macro,
            confidence: decision.confidence,
          });
        }
      } else {
        netUnmapped += 1;
        unmappedTotal += 1;
        if (sampleUnmapped.length < 15) {
          sampleUnmapped.push({
            network,
            raw_path: rawPath,
            reason: decision.reason,
          });
        }
      }
    }

    byNetwork.push({
      network,
      paths_scanned: netScanned,
      mapped_leaf: netLeaf,
      mapped_group: netGroup,
      preserved_manual_override: netManual,
      unmapped: netUnmapped,
    });

    pendingTreeSaves.push({
      network,
      aisleMappings: nextMappings,
    });
  }

  // Prepara espelhamento aditivo (união deduplicada) das folhas em `product_taxonomy.mapped_store_categories`
  let skippedLockedTaxonomyDocs = 0;
  const taxonomyMirrorUpdates: Array<{
    docId: string;
    mapped_store_categories: Record<string, string[]>;
    updated_at: string;
  }> = [];

  for (const [ptk, byNet] of mirrorAdditionsByPtk.entries()) {
    const taxDoc = taxonomyByKey.get(ptk);
    if (!taxDoc) continue;

    if (isTaxonomyMappedCategoriesLocked(taxDoc)) {
      skippedLockedTaxonomyDocs += 1;
      continue;
    }

    const merged: Record<string, string[]> = {};
    for (const [slug, arr] of Object.entries(taxDoc.mapped_store_categories ?? {})) {
      if (Array.isArray(arr)) {
        merged[slug] = arr.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
      }
    }

    let changed = false;
    for (const [network, newPathsMap] of byNet.entries()) {
      const currentList = merged[network] ?? [];
      const existingNorms = new Set(currentList.map((p) => normalizeStoreAislePath(p)));
      const nextList = [...currentList];
      for (const [normPath, rawPath] of newPathsMap.entries()) {
        if (!existingNorms.has(normPath)) {
          existingNorms.add(normPath);
          nextList.push(rawPath);
          changed = true;
        }
      }
      if (nextList.length > 0) {
        merged[network] = nextList;
      }
    }

    if (changed) {
      taxonomyMirrorUpdates.push({
        docId: taxDoc.id,
        mapped_store_categories: merged,
        updated_at: nowIso,
      });
    }
  }

  let writtenTreeDocs = 0;
  let writtenTaxonomyDocs = 0;

  if (!dryRun) {
    for (const item of pendingTreeSaves) {
      await store.saveTreeAisleMappings(item.network, item.aisleMappings, nowIso);
      writtenTreeDocs += 1;
    }
    if (taxonomyMirrorUpdates.length > 0) {
      const res = await store.mirrorLeafMappingsToTaxonomy(taxonomyMirrorUpdates);
      writtenTaxonomyDocs = res.writtenDocs;
    }
    if (writtenTreeDocs > 0 || writtenTaxonomyDocs > 0) {
      invalidateQuoteCandidatesCache();
    }
  }

  return {
    dryRun,
    total_paths_scanned: totalPathsScanned,
    mapped_leaf_total: mappedLeafTotal,
    mapped_group_total: mappedGroupTotal,
    preserved_manual_override: preservedManualOverride,
    unmapped_total: unmappedTotal,
    mirrored_taxonomy_docs: taxonomyMirrorUpdates.length,
    skipped_locked_taxonomy_docs: skippedLockedTaxonomyDocs,
    written_tree_docs: writtenTreeDocs,
    written_taxonomy_docs: writtenTaxonomyDocs,
    by_network: byNetwork,
    sample_leaves: sampleLeaves,
    sample_groups: sampleGroups,
    sample_unmapped: sampleUnmapped,
  };
}
