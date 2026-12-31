export type StoreTreePlatform = 'vtex' | 'gpa_api' | 'shopify' | 'custom';

export interface StoreCategoryNode {
  id: string;
  name: string;
  slug: string;
  path: string;
  level: number;
  children?: StoreCategoryNode[];
}

export function normalizeTreeTextForMatch(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function slugifyTreeSegment(raw: string): string {
  return normalizeTreeTextForMatch(raw)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function cleanCategoryName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\s+/g, ' ')
    .replace(/[>»]+/g, ' ')
    .trim();
}

/**
 * Normaliza resposta da API pública VTEX (`/api/catalog_system/pub/category/tree/3`).
 */
export function parseVtexCategoryTreePayload(
  payload: unknown,
  parentPath = '',
  level = 1,
): StoreCategoryNode[] {
  if (!Array.isArray(payload) || level > 6) return [];

  const nodes: StoreCategoryNode[] = [];
  for (let i = 0; i < payload.length; i += 1) {
    const raw = payload[i];
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const name = cleanCategoryName(rec.name ?? rec.Name ?? rec.title ?? rec.label);
    if (!name) continue;

    const path = parentPath ? `${parentPath} > ${name}` : name;
    const rawId = rec.id ?? rec.Id ?? `${level}-${i}-${slugifyTreeSegment(name)}`;
    const id = String(rawId);
    const rawChildren = Array.isArray(rec.children)
      ? rec.children
      : Array.isArray(rec.Children)
        ? rec.Children
        : [];
    const children = parseVtexCategoryTreePayload(rawChildren, path, level + 1);

    nodes.push({
      id,
      name,
      slug: slugifyTreeSegment(name) || id,
      path,
      level,
      ...(children.length > 0 ? { children } : {}),
    });
  }
  return nodes;
}

/**
 * Normaliza resposta da VTEX Intelligent Search (`/api/io/_v/api/intelligent-search/facets`)
 * extraindo departamentos e categorias das facetas `category-1`, `category-2`, `category-3` ou `c`.
 */
export function parseVtexIntelligentSearchFacetsPayload(payload: unknown): StoreCategoryNode[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  const facets = Array.isArray(obj.facets) ? obj.facets : [];
  if (facets.length === 0) return [];

  const flatPaths: string[] = [];

  const collectFacetValues = (values: unknown[], parentPath: string, depth: number) => {
    if (depth > 4) return;
    for (const item of values) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const name = cleanCategoryName(rec.name ?? rec.label ?? rec.value);
      if (!name) continue;
      const fullPath = parentPath ? `${parentPath} > ${name}` : name;
      flatPaths.push(fullPath);

      const nested = Array.isArray(rec.children)
        ? rec.children
        : Array.isArray(rec.values)
          ? rec.values
          : [];
      if (nested.length > 0) {
        collectFacetValues(nested, fullPath, depth + 1);
      }
    }
  };

  for (const facet of facets) {
    if (!facet || typeof facet !== 'object') continue;
    const rec = facet as Record<string, unknown>;
    const key = typeof rec.key === 'string' ? rec.key.toLowerCase().trim() : '';
    const name = typeof rec.name === 'string' ? normalizeTreeTextForMatch(rec.name) : '';
    const isCategoryFacet =
      key === 'c' ||
      key.startsWith('category') ||
      key.includes('depart') ||
      name.includes('categoria') ||
      name.includes('departamento');

    if (!isCategoryFacet) continue;
    const values = Array.isArray(rec.values) ? rec.values : [];
    collectFacetValues(values, '', 1);
  }

  return buildTreeFromFlatPaths(flatPaths);
}

/**
 * Normaliza resposta da VTEX Intelligent Search Product Search
 * (`/api/io/_v/api/intelligent-search/product_search/?count=50&page=1..4`)
 * extraindo trilhas únicas do campo `categories` (ex.: `"/Hortifrúti/Frutas/"`)
 * e opcionalmente de `categoryTree`.
 */
export function parseVtexIntelligentSearchProductSearchPayload(
  payload: unknown,
): StoreCategoryNode[] {
  if (!payload || typeof payload !== 'object') return [];
  const products = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as Record<string, unknown>).products)
      ? ((payload as Record<string, unknown>).products as unknown[])
      : [];
  if (products.length === 0) return [];

  const flatPaths: string[] = [];

  for (const item of products) {
    if (!item || typeof item !== 'object') continue;
    const prod = item as Record<string, unknown>;

    if (Array.isArray(prod.categories)) {
      for (const rawCat of prod.categories) {
        if (typeof rawCat !== 'string') continue;
        const segments = rawCat
          .split(/[/|>»]+/)
          .map((s) => cleanCategoryName(s))
          .filter(Boolean)
          .slice(0, 6);
        if (segments.length > 0) {
          flatPaths.push(segments.join(' > '));
        }
      }
    }

    if (Array.isArray(prod.categoryTree)) {
      const treeNames = prod.categoryTree
        .map((entry) => {
          if (typeof entry === 'string') return cleanCategoryName(entry);
          if (entry && typeof entry === 'object') {
            const rec = entry as Record<string, unknown>;
            return cleanCategoryName(rec.name ?? rec.title ?? rec.label);
          }
          return '';
        })
        .filter(Boolean)
        .slice(0, 6);
      if (treeNames.length > 0) {
        flatPaths.push(treeNames.join(' > '));
      }
    }
  }

  return buildTreeFromFlatPaths(flatPaths);
}

export const DEFAULT_GPA_TREE_MAX_DEPTH = 3;

function mergeStoreCategoryNodeLists(
  lists: ReadonlyArray<ReadonlyArray<StoreCategoryNode>>,
  maxDepth = DEFAULT_GPA_TREE_MAX_DEPTH,
): StoreCategoryNode[] {
  interface MutableTreeEntry {
    id: string;
    name: string;
    slug: string;
    path: string;
    level: number;
    childrenMap: Map<string, MutableTreeEntry>;
  }

  const roots = new Map<string, MutableTreeEntry>();

  const insertNodes = (
    nodes: ReadonlyArray<StoreCategoryNode>,
    targetMap: Map<string, MutableTreeEntry>,
    parentPath: string,
    level: number,
  ) => {
    if (level > maxDepth) return;
    for (const node of nodes) {
      const name = cleanCategoryName(node.name);
      if (!name) continue;
      const path = parentPath ? `${parentPath} > ${name}` : name;
      const key = normalizeTreeTextForMatch(name);
      const slug = slugifyTreeSegment(name) || node.slug || `seg-${level}`;

      let existing = targetMap.get(key);
      if (!existing) {
        existing = {
          id: node.id || `${level}:${slugifyTreeSegment(path) || slug}`,
          name,
          slug,
          path,
          level,
          childrenMap: new Map(),
        };
        targetMap.set(key, existing);
      }
      if (node.children && node.children.length > 0 && level < maxDepth) {
        insertNodes(node.children, existing.childrenMap, existing.path, level + 1);
      }
    }
  };

  for (const list of lists) {
    insertNodes(list, roots, '', 1);
  }

  const finalize = (map: Map<string, MutableTreeEntry>): StoreCategoryNode[] =>
    Array.from(map.values())
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))
      .map((entry) => {
        const children = finalize(entry.childrenMap);
        return {
          id: entry.id,
          name: entry.name,
          slug: entry.slug,
          path: entry.path,
          level: entry.level,
          ...(children.length > 0 ? { children } : {}),
        };
      });

  return finalize(roots);
}

/**
 * Normaliza resposta pública de categorias/departamentos do Pão de Açúcar (GPA API).
 * Percorre recursivamente `subCategory`, `subCategories`, `children`, `categories` e `nodes`
 * até `maxDepth` (padrão: nível 3), preservando `id`, `name`, `slug`, `path` completo e `level`,
 * com deduplicação por segmento normalizado e ordenação limpa em pt-BR.
 */
export function parseGpaCategoryTreePayload(
  payload: unknown,
  parentPath = '',
  level = 1,
  maxDepth = DEFAULT_GPA_TREE_MAX_DEPTH,
): StoreCategoryNode[] {
  if (level > maxDepth || !payload) return [];

  let list: unknown[] = [];
  if (Array.isArray(payload)) {
    list = payload;
  } else if (typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.content)) list = obj.content;
    else if (Array.isArray(obj.categories)) list = obj.categories;
    else if (Array.isArray(obj.departments)) list = obj.departments;
    else if (Array.isArray(obj.data)) list = obj.data;
    else if (Array.isArray(obj.items)) list = obj.items;
    else if (Array.isArray(obj.menu)) list = obj.menu;
    else if (obj.data && typeof obj.data === 'object') {
      return parseGpaCategoryTreePayload(obj.data, parentPath, level, maxDepth);
    }
  }

  const rawNodes: StoreCategoryNode[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const name = cleanCategoryName(
      rec.name ?? rec.description ?? rec.title ?? rec.label ?? rec.departmentName,
    );
    if (!name) continue;

    const path = parentPath ? `${parentPath} > ${name}` : name;
    const rawId = rec.id ?? rec.categoryId ?? rec.code ?? `${level}-${i}-${slugifyTreeSegment(name)}`;
    const id = String(rawId);

    const rawChildren =
      (Array.isArray(rec.subCategory) && rec.subCategory) ||
      (Array.isArray(rec.subCategories) && rec.subCategories) ||
      (Array.isArray(rec.subcategory) && rec.subcategory) ||
      (Array.isArray(rec.subcategories) && rec.subcategories) ||
      (Array.isArray(rec.children) && rec.children) ||
      (Array.isArray(rec.childCategories) && rec.childCategories) ||
      (Array.isArray(rec.categories) && rec.categories) ||
      (Array.isArray(rec.nodes) && rec.nodes) ||
      [];

    const children =
      level < maxDepth
        ? parseGpaCategoryTreePayload(rawChildren, path, level + 1, maxDepth)
        : [];
    rawNodes.push({
      id,
      name,
      slug: slugifyTreeSegment(name) || id,
      path,
      level,
      ...(children.length > 0 ? { children } : {}),
    });
  }

  if (level === 1) {
    return mergeStoreCategoryNodeLists([rawNodes], maxDepth);
  }
  return rawNodes;
}

/**
 * Extrai categorias públicas do JSON embarcado (`__NEXT_DATA__`) na home/menu
 * de varejistas Next.js (ex.: `www.paodeacucar.com`) preservando os subníveis
 * (`level 1`, `level 2` e `level 3`) e IDs originais da árvore GPA.
 */
export function parsePublicMenuHtmlCategories(
  html: string,
  maxDepth = DEFAULT_GPA_TREE_MAX_DEPTH,
): StoreCategoryNode[] {
  if (!html || typeof html !== 'string') return [];
  const nextDataMatch = html.match(
    /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  if (!nextDataMatch || !nextDataMatch[1]) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(nextDataMatch[1]);
  } catch {
    return [];
  }

  // Prioriza o menu canônico estruturado do Next.js (ex.: Pão de Açúcar `layoutProps.categories`)
  // para preservar integralmente os IDs numéricos originais e a hierarquia limpa de até 3 níveis.
  const rootObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  const propsObj =
    rootObj?.props && typeof rootObj.props === 'object'
      ? (rootObj.props as Record<string, unknown>)
      : null;
  const initialPropsObj =
    propsObj?.initialProps && typeof propsObj.initialProps === 'object'
      ? (propsObj.initialProps as Record<string, unknown>)
      : null;
  const initialLayoutProps =
    initialPropsObj?.layoutProps && typeof initialPropsObj.layoutProps === 'object'
      ? (initialPropsObj.layoutProps as Record<string, unknown>)
      : null;
  const pagePropsObj =
    propsObj?.pageProps && typeof propsObj.pageProps === 'object'
      ? (propsObj.pageProps as Record<string, unknown>)
      : null;
  const pageLayoutProps =
    pagePropsObj?.layoutProps && typeof pagePropsObj.layoutProps === 'object'
      ? (pagePropsObj.layoutProps as Record<string, unknown>)
      : null;

  const directCandidates: unknown[] = [
    initialLayoutProps?.categories,
    pageLayoutProps?.categories,
    pagePropsObj?.menuCategories,
    pagePropsObj?.categories,
    initialPropsObj?.categories,
  ];

  for (const candidate of directCandidates) {
    if (Array.isArray(candidate) && candidate.length > 0) {
      const directTree = parseGpaCategoryTreePayload(candidate, '', 1, maxDepth);
      if (directTree.length > 0) {
        return directTree;
      }
    }
  }

  const collectedTrees: StoreCategoryNode[][] = [];
  const visited = new Set<unknown>();

  const scan = (val: unknown, depth: number) => {
    if (depth > 8 || !val || typeof val !== 'object' || visited.has(val)) return;
    visited.add(val);

    if (Array.isArray(val)) {
      for (const item of val) scan(item, depth + 1);
      return;
    }

    const obj = val as Record<string, unknown>;
    for (const key of ['categories', 'departments', 'menuCategories', 'navCategories', 'menu']) {
      if (Array.isArray(obj[key]) && (obj[key] as unknown[]).length > 0) {
        const tree = parseGpaCategoryTreePayload(obj[key], '', 1, maxDepth);
        if (tree.length > 0) {
          collectedTrees.push(tree);
        }
      }
    }

    for (const child of Object.values(obj)) {
      if (child && typeof child === 'object') {
        scan(child, depth + 1);
      }
    }
  };

  scan(parsed, 0);
  return mergeStoreCategoryNodeLists(collectedTrees, maxDepth);
}

const IGNORED_SHOPIFY_COLLECTION_NAMES = new Set([
  'home page',
  'homepage',
  'frontpage',
  'all',
  'todos',
  'todos os produtos',
  'all products',
  'catalogo',
  'destaques',
  'ofertas',
  'promocoes',
  'promocao',
  'lancamentos',
  'novidades',
  'mais vendidos',
  'best sellers',
  'featured',
  'sale',
  'outlet',
  'black friday',
  'banners',
  'home',
  'vitrine',
]);

function extractShopifyPathSegments(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  const norm = normalizeTreeTextForMatch(trimmed);
  if (!norm || IGNORED_SHOPIFY_COLLECTION_NAMES.has(norm)) return null;

  const segments = trimmed
    .split(/[/|>»]+/)
    .map((s) => cleanCategoryName(s))
    .filter((s) => s.length >= 2 && !IGNORED_SHOPIFY_COLLECTION_NAMES.has(normalizeTreeTextForMatch(s)))
    .slice(0, 6);

  return segments.length > 0 ? segments.join(' > ') : null;
}

/**
 * Normaliza resposta do endpoint público Shopify `/collections.json?limit=250`,
 * extraindo os títulos de coleções/departamentos e ignorando vitrines promocionais genéricas.
 */
export function parseShopifyCollectionsPayload(payload: unknown): StoreCategoryNode[] {
  if (!payload || typeof payload !== 'object') return [];
  const collections = Array.isArray((payload as Record<string, unknown>).collections)
    ? ((payload as Record<string, unknown>).collections as unknown[])
    : [];
  if (collections.length === 0) return [];

  const flatPaths: string[] = [];
  for (const item of collections) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const path = extractShopifyPathSegments(rec.title ?? rec.name);
    if (path) {
      flatPaths.push(path);
    }
  }

  return buildTreeFromFlatPaths(flatPaths);
}

/**
 * Normaliza resposta do endpoint público Shopify `/products.json?limit=250`,
 * extraindo `product_type` (e hierarquias separadas por `>` ou `/`).
 */
export function parseShopifyProductsPayload(payload: unknown): StoreCategoryNode[] {
  if (!payload || typeof payload !== 'object') return [];
  const products = Array.isArray((payload as Record<string, unknown>).products)
    ? ((payload as Record<string, unknown>).products as unknown[])
    : [];
  if (products.length === 0) return [];

  const flatPaths: string[] = [];
  for (const item of products) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const productTypePath = extractShopifyPathSegments(rec.product_type ?? rec.productType);
    if (productTypePath) {
      flatPaths.push(productTypePath);
    }

    // Extrai tags estruturadas (ex.: "departamento:Hortifrúti" ou "categoria:Frios e Laticínios")
    const rawTags = Array.isArray(rec.tags)
      ? rec.tags.filter((t): t is string => typeof t === 'string')
      : typeof rec.tags === 'string'
        ? rec.tags.split(',')
        : [];
    for (const rawTag of rawTags) {
      const match = rawTag.trim().match(/^(?:departamento|department|categoria|category)\s*[:=]\s*(.+)$/i);
      if (match && match[1]) {
        const tagPath = extractShopifyPathSegments(match[1]);
        if (tagPath) {
          flatPaths.push(tagPath);
        }
      }
    }
  }

  return buildTreeFromFlatPaths(flatPaths);
}

/**
 * Parser unificado para endpoints públicos Shopify (`collections.json` e `products.json`).
 */
export function parseShopifyStorePayload(payload: unknown): StoreCategoryNode[] {
  const fromCollections = flattenStoreCategoryPaths(parseShopifyCollectionsPayload(payload));
  const fromProducts = flattenStoreCategoryPaths(parseShopifyProductsPayload(payload));
  const merged = mergeNormalizedStorePaths(fromCollections, fromProducts);
  return buildTreeFromFlatPaths(merged);
}

/**
 * Parser unificado que tenta automaticamente os formatos suportados para cada plataforma
 * (Shopify collections/products, VTEX tree, VTEX Intelligent Search facets, GPA API e menu HTML).
 */
export function parseStorePayloadByPlatform(
  platform: StoreTreePlatform,
  payload: unknown,
): StoreCategoryNode[] {
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return parseStorePayloadByPlatform(platform, JSON.parse(trimmed));
      } catch {
        return [];
      }
    }
    return parsePublicMenuHtmlCategories(trimmed);
  }

  if (platform === 'shopify') {
    const shopify = parseShopifyStorePayload(payload);
    if (shopify.length > 0) return shopify;
  }

  if (platform === 'gpa_api') {
    const gpa = parseGpaCategoryTreePayload(payload);
    if (gpa.length > 0) return gpa;
    const vtex = parseVtexCategoryTreePayload(payload);
    if (vtex.length > 0) return vtex;
    const productSearch = parseVtexIntelligentSearchProductSearchPayload(payload);
    if (productSearch.length > 0) return productSearch;
    return parseVtexIntelligentSearchFacetsPayload(payload);
  }

  const vtex = parseVtexCategoryTreePayload(payload);
  if (vtex.length > 0) return vtex;
  const shopifyFallback = parseShopifyStorePayload(payload);
  if (shopifyFallback.length > 0) return shopifyFallback;
  const productSearch = parseVtexIntelligentSearchProductSearchPayload(payload);
  if (productSearch.length > 0) return productSearch;
  const facets = parseVtexIntelligentSearchFacetsPayload(payload);
  if (facets.length > 0) return facets;
  return parseGpaCategoryTreePayload(payload);
}

/**
 * Achata uma árvore de categorias em caminhos únicos ordenados (ex.: "Hortifrúti > Frutas").
 */
export function flattenStoreCategoryPaths(tree: ReadonlyArray<StoreCategoryNode>): string[] {
  const seen = new Map<string, string>();
  const walk = (nodes: ReadonlyArray<StoreCategoryNode>) => {
    for (const node of nodes) {
      const cleaned = node.path.trim();
      if (cleaned) {
        const key = normalizeTreeTextForMatch(cleaned);
        if (!seen.has(key)) {
          seen.set(key, cleaned);
        }
      }
      if (node.children && node.children.length > 0) {
        walk(node.children);
      }
    }
  };
  walk(tree);
  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b, 'pt-BR'));
}

/**
 * Reconstrói uma árvore normalizada `StoreCategoryNode[]` a partir de uma lista
 * plana de caminhos separados por `>` (ex.: vindos de GPC, Cache 4 Redes ou importação do navegador).
 */
export function buildTreeFromFlatPaths(paths: ReadonlyArray<string>): StoreCategoryNode[] {
  interface MutableNode {
    id: string;
    name: string;
    slug: string;
    path: string;
    level: number;
    childrenMap: Map<string, MutableNode>;
  }

  const roots = new Map<string, MutableNode>();

  for (const rawPath of paths) {
    if (typeof rawPath !== 'string') continue;
    const segments = rawPath
      .split(/[>»]+/)
      .map((s) => cleanCategoryName(s))
      .filter(Boolean)
      .slice(0, 6);
    if (segments.length === 0) continue;

    let currentMap = roots;
    let builtPath = '';
    for (let i = 0; i < segments.length; i += 1) {
      const name = segments[i]!;
      builtPath = builtPath ? `${builtPath} > ${name}` : name;
      const key = normalizeTreeTextForMatch(name);
      let node = currentMap.get(key);
      if (!node) {
        const slug = slugifyTreeSegment(name) || `seg-${i + 1}`;
        node = {
          id: `${i + 1}:${slugifyTreeSegment(builtPath) || slug}`,
          name,
          slug,
          path: builtPath,
          level: i + 1,
          childrenMap: new Map(),
        };
        currentMap.set(key, node);
      }
      currentMap = node.childrenMap;
    }
  }

  const finalize = (map: Map<string, MutableNode>): StoreCategoryNode[] =>
    Array.from(map.values())
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))
      .map((n) => {
        const children = finalize(n.childrenMap);
        return {
          id: n.id,
          name: n.name,
          slug: n.slug,
          path: n.path,
          level: n.level,
          ...(children.length > 0 ? { children } : {}),
        };
      });

  return finalize(roots);
}

/**
 * Mescla uma árvore estruturada existente (preservando os `id` originais da API varejista)
 * com caminhos planos adicionais (ex.: histórico interno de `market_price_cache` / `supermarket_depara`),
 * garantindo deduplicação e ordenação limpa em pt-BR.
 */
export function mergeStoreCategoryTreeWithFlatPaths(
  baseTree: ReadonlyArray<StoreCategoryNode>,
  extraPaths: ReadonlyArray<string>,
  maxDepth = 6,
): StoreCategoryNode[] {
  if (extraPaths.length === 0) {
    return mergeStoreCategoryNodeLists([baseTree], maxDepth);
  }
  const extraTree = buildTreeFromFlatPaths(extraPaths);
  return mergeStoreCategoryNodeLists([baseTree, extraTree], maxDepth);
}

/**
 * Combina múltiplas listas de caminhos departamentais deduplicando por texto normalizado.
 */
export function mergeNormalizedStorePaths(...lists: ReadonlyArray<ReadonlyArray<string>>): string[] {
  const seen = new Map<string, string>();
  for (const list of lists) {
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const cleanedSegments = raw
        .split(/[>»]+/)
        .map((s) => cleanCategoryName(s))
        .filter(Boolean)
        .slice(0, 6);
      if (cleanedSegments.length === 0) continue;
      const canonical = cleanedSegments.join(' > ');
      const key = normalizeTreeTextForMatch(canonical);
      if (!seen.has(key)) {
        seen.set(key, canonical);
      }
    }
  }
  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b, 'pt-BR'));
}
