import { validateGs1Gtin } from './ingestion.ts';

/**
 * Schema canônico enxuto (Fase 4) de `global_products_catalog` — 22 campos oficiais.
 * Todas as novas gravações/upserts/patches em `global_products_catalog` devem passar
 * pelos serializadores deste módulo, eliminando duplicações PT/EN e timestamps legados.
 */
export const GLOBAL_CATALOG_CANONICAL_FIELDS = [
  // Identidade (8)
  'gtin',
  'doc_key_type',
  'clean_display_name',
  'brand',
  'product_type_key',
  'category_macro',
  'subcategory',
  'storage_location',
  // Embalagem / Medida (4)
  'net_quantity',
  'measurement_unit',
  'unit_multiplier',
  'pack_count',
  // Mídia / Qualidade (4)
  'image_url',
  'dietary_tags',
  'medical_tags',
  'is_perishable',
  // Curadoria / Origem (4)
  'source',
  'manual_override',
  'needs_curation',
  'confidence_score',
  // Qualidade / Origem universal (4 opcionais, default null)
  'price_tier',
  'quality_score',
  'quality_score_source',
  'origin_country',
  // Timestamps (2)
  'created_at',
  'updated_at',
] as const;

export type GlobalCatalogCanonicalField = (typeof GLOBAL_CATALOG_CANONICAL_FIELDS)[number];

export const PRODUCT_PRICE_TIERS = ['economy', 'standard', 'premium', 'icon'] as const;
export type ProductPriceTier = (typeof PRODUCT_PRICE_TIERS)[number];

export const GLOBAL_CATALOG_CANONICAL_FIELD_SET: ReadonlySet<string> = new Set(
  GLOBAL_CATALOG_CANONICAL_FIELDS,
);

/**
 * Aliases legados duplicados PT/EN e timestamps antigos proibidos em novas escritas
 * de `global_products_catalog` (suportados apenas na camada de leitura retrocompatível).
 */
export const LEGACY_DUPLICATE_CATALOG_FIELDS: ReadonlySet<string> = new Set([
  'nome',
  'nome_limpo',
  'name',
  'marca',
  'fabricante',
  'categoria',
  'categoria_macro',
  'subcategoria',
  'onde_guardamos',
  'onde_guardamos_efetivo',
  'comodo',
  'local_padrao',
  'imagem',
  'imagem_url',
  'foto',
  'foto_url',
  'thumbnail',
  'picture',
  'bluesoft_thumbnail',
  'ean',
  'barcode',
  'tamanho',
  'size',
  'size_text',
  'gramatura',
  'peso_liquido',
  'net_weight',
  'volume',
  'unidade',
  'unidade_efetiva',
  'unidade_comercial',
  'unit',
  'updatedAt',
  'serverUpdatedAt',
  'atualizado_em',
  'createdAt',
  'criado_em',
  'last_seen_at',
  'curated_at',
  'enrichment_updated_at',
  'ean_oracle_updated_at',
  'descricao',
  'descricao_original',
  'descricao_normalizada',
  'display_name',
  'commercial_name',
  'produto_generico',
  'product_type_label',
  'taxonomy_source',
  'enrichment_source',
  'gtin_source',
  'last_source',
  'origem',
  'origin',
  'catalog_source',
  'manual_override_data',
  'taxonomy',
]);

export type GlobalCatalogDocKeyType = 'gtin' | 'generic';

export interface CanonicalGlobalCatalogDocument {
  // Identidade
  gtin: string | null;
  doc_key_type: GlobalCatalogDocKeyType;
  clean_display_name: string;
  brand: string | null;
  product_type_key: string;
  category_macro: string;
  subcategory: string;
  storage_location: string;
  // Embalagem / Medida
  net_quantity: string | null;
  measurement_unit: string | null;
  unit_multiplier: number | null;
  pack_count: number | null;
  // Mídia / Qualidade
  image_url: string | null;
  dietary_tags: string[];
  medical_tags: string[];
  is_perishable: boolean;
  // Curadoria / Origem
  source: string;
  manual_override: boolean;
  needs_curation: boolean;
  confidence_score: number | null;
  // Qualidade / Origem universal (opcionais, default null)
  price_tier?: ProductPriceTier | null;
  quality_score?: number | null;
  quality_score_source?: string | null;
  origin_country?: string | null;
  // Timestamps
  created_at: string;
  updated_at: string;
}

export interface CanonicalGlobalCatalogReadModel extends CanonicalGlobalCatalogDocument {
  id: string;
  /** Derivado para compatibilidade interna com leitores/rotas que esperam rótulo genérico */
  produto_generico: string;
  product_type_label: string;
}

function readFirstStr(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): string {
  if (!obj) return '';
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return '';
}

function getNestedObj(
  obj: Record<string, unknown> | null | undefined,
  key: string,
): Record<string, unknown> | null {
  if (!obj) return null;
  const val = obj[key];
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function readFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number.parseFloat(value.trim().replace(',', '.'));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const clean = entry.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function sanitizeImageUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function normalizeBrandValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  const lower = trimmed
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  if (
    lower === '-' ||
    lower === 'n/a' ||
    lower === 'na' ||
    lower === 'null' ||
    lower === 'sem marca' ||
    lower === 'nao identificada' ||
    lower === 'nao informado' ||
    lower === 'generico' ||
    lower === 'desconhecida'
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Converte qualquer formato de timestamp (ISO, Date, Firestore Timestamp `{toDate}`/`{seconds}`, epoch ms)
 * em ISO-8601 string consistente.
 */
export function normalizeCatalogTimestampIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.toDate === 'function') {
      try {
        const d = (obj.toDate as () => Date)();
        if (d instanceof Date && Number.isFinite(d.getTime())) {
          return d.toISOString();
        }
      } catch {
        return null;
      }
    }
    const seconds =
      typeof obj.seconds === 'number'
        ? obj.seconds
        : typeof obj._seconds === 'number'
          ? obj._seconds
          : null;
    if (seconds !== null && Number.isFinite(seconds)) {
      const nanos =
        typeof obj.nanoseconds === 'number'
          ? obj.nanoseconds
          : typeof obj._nanoseconds === 'number'
            ? obj._nanoseconds
            : 0;
      return new Date(seconds * 1000 + Math.floor(nanos / 1_000_000)).toISOString();
    }
  }
  return null;
}

function normalizeMeasurementUnit(raw: string): string | null {
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  if (clean === 'kg' || clean === 'quilo' || clean === 'quilos' || clean === 'kilograma') return 'kg';
  if (clean === 'g' || clean === 'gr' || clean === 'grs' || clean === 'grama' || clean === 'gramas') {
    return 'g';
  }
  if (clean === 'l' || clean === 'lt' || clean === 'lts' || clean === 'litro' || clean === 'litros') {
    return 'l';
  }
  if (clean === 'ml' || clean === 'mls') return 'ml';
  if (
    clean === 'un' ||
    clean === 'und' ||
    clean === 'unid' ||
    clean === 'unidade' ||
    clean === 'unidades' ||
    clean === 'pct' ||
    clean === 'cx' ||
    clean === 'fd' ||
    clean === 'pc' ||
    clean === 'dz'
  ) {
    return 'un';
  }
  return clean.slice(0, 12);
}

interface ParsedPackagingInfo {
  net_quantity: string | null;
  measurement_unit: string | null;
  unit_multiplier: number | null;
  pack_count: number | null;
}

function parsePackagingFromTexts(texts: ReadonlyArray<string>): ParsedPackagingInfo {
  for (const text of texts) {
    if (!text) continue;
    // Padrão multipack: "6x350ml", "12 x 1L", "4x100g"
    const multiMatch = text.match(
      /\b(\d{1,3})\s*[xX]\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gr|ml|l|lt|un)\b/i,
    );
    if (multiMatch) {
      const pack = Number.parseInt(multiMatch[1]!, 10);
      const qty = Number.parseFloat(multiMatch[2]!.replace(',', '.'));
      const unit = normalizeMeasurementUnit(multiMatch[3]!);
      if (Number.isFinite(pack) && pack > 1 && Number.isFinite(qty) && qty > 0 && unit) {
        const displayUnit = unit === 'l' ? 'L' : unit;
        return {
          net_quantity: `${pack}x${qty}${displayUnit}`,
          measurement_unit: unit,
          unit_multiplier: qty,
          pack_count: pack,
        };
      }
    }

    // Padrão simples: "1L", "500g", "450g", "1,5kg", "350ml", "12un"
    const singleMatch = text.match(/\b(\d+(?:[.,]\d+)?)\s*(kg|g|gr|ml|l|lt|un|unid)\b/i);
    if (singleMatch) {
      const qty = Number.parseFloat(singleMatch[1]!.replace(',', '.'));
      const unit = normalizeMeasurementUnit(singleMatch[2]!);
      if (Number.isFinite(qty) && qty > 0 && unit) {
        const displayUnit = unit === 'l' ? 'L' : unit;
        const isPackUnits = unit === 'un' && Number.isInteger(qty) && qty > 1;
        return {
          net_quantity: `${qty}${displayUnit}`,
          measurement_unit: unit,
          unit_multiplier: isPackUnits ? 1 : qty,
          pack_count: isPackUnits ? qty : 1,
        };
      }
    }
  }
  return {
    net_quantity: null,
    measurement_unit: null,
    unit_multiplier: null,
    pack_count: null,
  };
}

function inferIsPerishable(categoryMacro: string, storageLocation: string): boolean {
  const norm = `${categoryMacro} ${storageLocation}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return (
    norm.includes('hortifruti') ||
    norm.includes('frios') ||
    norm.includes('laticinio') ||
    norm.includes('carne') ||
    norm.includes('ave') ||
    norm.includes('pescado') ||
    norm.includes('padaria') ||
    norm.includes('congelado') ||
    norm.includes('geladeira') ||
    norm.includes('freezer') ||
    norm.includes('fruteira')
  );
}

function humanizeProductTypeKeyLeaf(productTypeKey: string): string {
  const clean = productTypeKey.trim().toLowerCase();
  if (!clean) return '';
  const parts = clean.split('__');
  const leaf = (parts.length > 1 ? parts[parts.length - 1] : parts[0]) ?? '';
  if (!leaf) return '';
  return leaf
    .split('_')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function extractGtinFromRecord(
  raw: Record<string, unknown> | null | undefined,
  docId?: string,
): string | null {
  const candidates: unknown[] = [];
  if (raw) {
    candidates.push(raw.gtin, raw.ean, raw.gtin_valido, raw.barcode);
  }
  if (docId) {
    candidates.push(docId);
  }
  for (const candidate of candidates) {
    const valid = validateGs1Gtin(candidate).gtin_valido;
    if (valid) return valid;
  }
  return null;
}

function extractConfidenceScore(raw: Record<string, unknown> | null | undefined): number | null {
  if (!raw) return null;
  const direct = readFiniteNumber(raw.confidence_score ?? raw.confidence);
  if (direct === null) return null;
  const normalized = direct > 1 && direct <= 100 ? direct / 100 : direct;
  return Math.max(0, Math.min(1, Number(normalized.toFixed(4))));
}

export function normalizePriceTier(value: unknown): ProductPriceTier | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  if (clean === 'economy' || clean === 'standard' || clean === 'premium' || clean === 'icon') {
    return clean;
  }
  return null;
}

export function normalizeQualityScore(value: unknown): number | null {
  const num = readFiniteNumber(value);
  if (num === null || num < 0) return null;
  return Number(num.toFixed(2));
}

export function normalizeQualityScoreSource(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().slice(0, 64);
  return clean.length > 0 ? clean : null;
}

export function normalizeOriginCountry(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().replace(/\s+/g, ' ').slice(0, 64);
  return clean.length > 0 ? clean : null;
}

const ORIGIN_COUNTRY_PATTERNS: ReadonlyArray<{ country: string; pattern: RegExp }> = [
  { country: 'Chile', pattern: /\b(?:CHILEN[OA]|CHILE|VALLE\s+CENTRAL|MAIPO|COLCHAGUA|CASABLANCA|ACONCAGUA)\b/ },
  { country: 'Argentina', pattern: /\b(?:ARGENTIN[OA]|ARGENTINA|MENDOZA|SALTA|PATAGONIA|SAN\s+JUAN)\b/ },
  { country: 'Portugal', pattern: /\b(?:PORTUGUESA?|PORTUGAL|DOURO|ALENTEJO|DAO|BAIRRADA|VINHO\s+VERDE|PORTO\s+(?:RUBY|TAWNY|LBV))\b/ },
  { country: 'Itália', pattern: /\b(?:ITALIAN[OA]|ITALIA|TOSCANA|PIEMONTE|VENETO|SICILIA|PUGLIA|CHIANTI|PROSECCO|BAROLO|BRUNELLO|LAMBRUSCO|PARMIGIANO)\b/ },
  { country: 'França', pattern: /\b(?:FRANCES(?:A)?|FRANCA|BORDEAUX|BOURGOGNE|BURGUNDY|CHAMPAGNE|PROVENCE|LOIRE|RHONE|COTES\s+DU\s+RHONE|COGNAC)\b/ },
  { country: 'Espanha', pattern: /\b(?:ESPANHOL(?:A)?|ESPANHA|RIOJA|RIBERA\s+DEL\s+DUERO|PRIORAT|RIAS\s+BAIXAS|JEREZ|SHERRY|CAVA)\b/ },
  { country: 'Uruguai', pattern: /\b(?:URUGUAI[OA]?|URUGUAY|CANELONES)\b/ },
  { country: 'África do Sul', pattern: /\b(?:SUL[\s-]*AFRICAN[OA]|AFRICA\s+DO\s+SUL|SOUTH\s+AFRICA|STELLENBOSCH)\b/ },
  { country: 'Austrália', pattern: /\b(?:AUSTRALIAN[OA]|AUSTRALIA|BAROSSA)\b/ },
  { country: 'Nova Zelândia', pattern: /\b(?:NOVA\s+ZELANDIA|NEW\s+ZEALAND|MARLBOROUGH)\b/ },
  { country: 'Estados Unidos', pattern: /\b(?:AMERICAN[OA]\s+(?:WHISKEY|BOURBON)|ESTADOS\s+UNIDOS|CALIFORNIA|NAPA\s+VALLEY|SONOMA|KENTUCKY|TENNESSEE)\b/ },
  { country: 'Escócia', pattern: /\b(?:ESCOCES(?:A)?|ESCOCIA|SCOTCH|SPEYSIDE|ISLAY|HIGHLAND|LOWLAND)\b/ },
  { country: 'Irlanda', pattern: /\b(?:IRLANDES(?:A)?|IRLANDA|IRISH\s+(?:WHISKEY|STOUT|CREAM))\b/ },
  { country: 'Japão', pattern: /\b(?:JAPONES(?:A)?|JAPAO|JAPAN(?:ESE)?|SAKE\s+JAPONES)\b/ },
  { country: 'México', pattern: /\b(?:MEXICAN[OA]|MEXICO|JALISCO|OAXACA)\b/ },
  { country: 'Alemanha', pattern: /\b(?:ALEMA[O]?|ALEMANHA|GERMAN(?:Y)?|BAVARIA|MUNCHEN|MUNICH)\b/ },
  { country: 'Bélgica', pattern: /\b(?:BELGA|BELGICA|BELGIAN|BELGIUM)\b/ },
  { country: 'Holanda', pattern: /\b(?:HOLANDES(?:A)?|HOLANDA|NETHERLANDS)\b/ },
  { country: 'Inglaterra', pattern: /\b(?:INGLES(?:A)?|INGLATERRA|LONDON\s+DRY|ENGLAND|UK)\b/ },
  { country: 'Suíça', pattern: /\b(?:SUIC[OA]|SWISS|SWITZERLAND)\b/ },
  { country: 'Grécia', pattern: /\b(?:GREG[OA]\s+(?:AZEITE|OLIVA|VINHO)|GRECIA|GREECE|KALAMATA)\b/ },
  { country: 'Brasil', pattern: /\b(?:BRASILEIR[OA]|SERRA\s+GAUCHA|VALE\s+DOS\s+VINHEDOS|CAMPANHA\s+GAUCHA)\b/ },
];

const ORIGIN_ELIGIBLE_KEY_PREFIXES: ReadonlyArray<string> = [
  'vinhos_e_espumantes__',
  'destilados_e_drinks__',
  'cervejas__',
  'oleos_e_azeites__',
  'queijos__',
  'cafes_e_chas__',
  'chocolates_e_doces__',
  'molhos_e_temperos__',
  'frios_embutidos_e_pates__',
];

/**
 * Extrai determinísticamente o país de origem quando explícito no título/descrição
 * para vinhos, destilados, cervejas, azeites, queijos e especiais (sem scraping externo).
 */
export function extractDeterministicOriginCountry(
  title: string | null | undefined,
  productTypeKey?: string | null,
): string | null {
  if (!title || typeof title !== 'string') return null;
  const cleanKey = typeof productTypeKey === 'string' ? productTypeKey.trim().toLowerCase() : '';
  if (cleanKey && !ORIGIN_ELIGIBLE_KEY_PREFIXES.some((prefix) => cleanKey.startsWith(prefix))) {
    return null;
  }
  const upper = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (!upper) return null;

  for (const entry of ORIGIN_COUNTRY_PATTERNS) {
    if (entry.pattern.test(upper)) {
      return entry.country;
    }
  }
  return null;
}

/**
 * Read Adapter retrocompatível para `global_products_catalog`:
 * lê documentos tanto no novo schema canônico (22 campos) quanto em schemas legados PT/EN
 * (incluindo `nome`, `nome_limpo`, `marca`, `categoria`, `categoria_macro`, `subcategoria`,
 * `onde_guardamos_efetivo`, `comodo`, `imagem`, `imagem_url`, `foto_url`, `ean`, `tamanho`,
 * `unidade_efetiva`, `updatedAt`, `serverUpdatedAt` e objeto aninhado `taxonomy`).
 */
export function readCanonicalGlobalCatalogDoc(
  raw: Record<string, unknown> | null | undefined,
  docId?: string,
): CanonicalGlobalCatalogReadModel {
  const doc = raw ?? {};
  const nestedTax = getNestedObj(doc, 'taxonomy');
  const resolvedId =
    (typeof docId === 'string' && docId.trim()) ||
    readFirstStr(doc, ['id']) ||
    '';

  const gtin = extractGtinFromRecord(doc, resolvedId);
  const rawDocKeyType = readFirstStr(doc, ['doc_key_type']).toLowerCase();
  const docKeyType: GlobalCatalogDocKeyType =
    rawDocKeyType === 'gtin' || rawDocKeyType === 'generic'
      ? rawDocKeyType
      : gtin
        ? 'gtin'
        : 'generic';

  const cleanDisplayName = readFirstStr(doc, [
    'clean_display_name',
    'nome_limpo',
    'commercial_name',
    'display_name',
    'descricao_normalizada',
    'descricao',
    'nome',
    'name',
    'descricao_original',
  ]);

  const brand = normalizeBrandValue(
    readFirstStr(doc, ['brand', 'marca', 'fabricante']) || null,
  );

  const productTypeKey = (
    readFirstStr(doc, ['product_type_key']) ||
    readFirstStr(nestedTax, ['product_type_key'])
  ).toLowerCase();

  const categoryMacro =
    readFirstStr(doc, ['category_macro', 'categoria_macro', 'categoria']) ||
    readFirstStr(nestedTax, ['category_macro', 'categoria_macro', 'categoria']);

  const subcategory =
    readFirstStr(doc, ['subcategory', 'subcategoria']) ||
    readFirstStr(nestedTax, ['subcategory', 'subcategoria']);

  const storageLocation =
    readFirstStr(doc, [
      'storage_location',
      'onde_guardamos_efetivo',
      'comodo',
      'onde_guardamos',
      'local_padrao',
    ]) ||
    readFirstStr(nestedTax, ['storage_location', 'onde_guardamos_efetivo', 'comodo']);

  const rawNetQuantity = readFirstStr(doc, [
    'net_quantity',
    'tamanho',
    'size',
    'size_text',
    'gramatura',
    'peso_liquido',
    'net_weight',
    'volume',
  ]);
  const rawUnit = readFirstStr(doc, [
    'measurement_unit',
    'unidade_efetiva',
    'unidade_comercial',
    'unidade',
    'unit',
  ]);
  const parsedPack = parsePackagingFromTexts([rawNetQuantity, cleanDisplayName]);

  const netQuantity = rawNetQuantity || parsedPack.net_quantity || null;
  const measurementUnit =
    normalizeMeasurementUnit(rawUnit) ?? parsedPack.measurement_unit ?? null;
  const explicitMultiplier = readFiniteNumber(doc.unit_multiplier);
  const unitMultiplier =
    explicitMultiplier !== null && explicitMultiplier > 0
      ? explicitMultiplier
      : parsedPack.unit_multiplier;
  const explicitPackCount = readFiniteNumber(doc.pack_count);
  const packCount =
    explicitPackCount !== null && explicitPackCount >= 1
      ? Math.trunc(explicitPackCount)
      : parsedPack.pack_count;

  const imageUrl =
    sanitizeImageUrl(doc.image_url) ??
    sanitizeImageUrl(doc.imagem_url) ??
    sanitizeImageUrl(doc.imagem) ??
    sanitizeImageUrl(doc.foto_url) ??
    sanitizeImageUrl(doc.foto) ??
    sanitizeImageUrl(doc.thumbnail) ??
    sanitizeImageUrl(doc.picture) ??
    sanitizeImageUrl(doc.bluesoft_thumbnail) ??
    null;

  const dietaryTags = readStringArray(doc.dietary_tags);
  const medicalTags = readStringArray(doc.medical_tags);
  const isPerishable =
    typeof doc.is_perishable === 'boolean'
      ? doc.is_perishable
      : inferIsPerishable(categoryMacro, storageLocation);

  const source =
    readFirstStr(doc, [
      'source',
      'taxonomy_source',
      'enrichment_source',
      'gtin_source',
      'last_source',
      'origem',
      'origin',
      'catalog_source',
    ]) || 'nfce';

  const manualOverride = doc.manual_override === true;
  const needsCuration =
    typeof doc.needs_curation === 'boolean'
      ? doc.needs_curation
      : !manualOverride && !productTypeKey;

  const confidenceScore = extractConfidenceScore(doc);

  const updatedAt =
    normalizeCatalogTimestampIso(doc.updated_at) ??
    normalizeCatalogTimestampIso(doc.updatedAt) ??
    normalizeCatalogTimestampIso(doc.serverUpdatedAt) ??
    normalizeCatalogTimestampIso(doc.atualizado_em) ??
    normalizeCatalogTimestampIso(doc.curated_at) ??
    normalizeCatalogTimestampIso(doc.last_seen_at) ??
    '';

  const createdAt =
    normalizeCatalogTimestampIso(doc.created_at) ??
    normalizeCatalogTimestampIso(doc.createdAt) ??
    normalizeCatalogTimestampIso(doc.criado_em) ??
    updatedAt;

  const rawGeneric =
    readFirstStr(doc, ['produto_generico']) ||
    readFirstStr(nestedTax, ['produto_generico']) ||
    humanizeProductTypeKeyLeaf(productTypeKey);
  const rawLabel =
    readFirstStr(doc, ['product_type_label']) ||
    readFirstStr(nestedTax, ['product_type_label']) ||
    rawGeneric;

  return {
    id: resolvedId,
    gtin,
    doc_key_type: docKeyType,
    clean_display_name: cleanDisplayName,
    brand,
    product_type_key: productTypeKey,
    category_macro: categoryMacro,
    subcategory,
    storage_location: storageLocation,
    net_quantity: netQuantity,
    measurement_unit: measurementUnit,
    unit_multiplier: unitMultiplier,
    pack_count: packCount,
    image_url: imageUrl,
    dietary_tags: dietaryTags,
    medical_tags: medicalTags,
    is_perishable: isPerishable,
    source,
    manual_override: manualOverride,
    needs_curation: needsCuration,
    confidence_score: confidenceScore,
    price_tier: normalizePriceTier(doc.price_tier),
    quality_score: normalizeQualityScore(doc.quality_score),
    quality_score_source: normalizeQualityScoreSource(doc.quality_score_source),
    origin_country: normalizeOriginCountry(doc.origin_country),
    created_at: createdAt,
    updated_at: updatedAt,
    produto_generico: rawGeneric,
    product_type_label: rawLabel,
  };
}

/**
 * Serializador canônico único para gravações completas/upserts em `global_products_catalog`.
 * Emite ESTRITAMENTE os 22 campos canônicos, consolidando `updated_at` como timestamp oficial
 * e bloqueando qualquer duplicação PT/EN (`nome`, `marca`, `categoria`, `subcategoria`, `imagem`, `updatedAt`, etc.).
 */
export function serializeCanonicalGlobalCatalogWrite(
  candidate: Record<string, unknown>,
  options?: {
    existing?: Record<string, unknown> | null;
    docId?: string;
    nowIso?: string;
  },
): CanonicalGlobalCatalogDocument {
  const nowIso =
    normalizeCatalogTimestampIso(options?.nowIso) ?? new Date().toISOString();
  const existingRead = options?.existing
    ? readCanonicalGlobalCatalogDoc(options.existing, options.docId)
    : null;
  const candidateRead = readCanonicalGlobalCatalogDoc(candidate, options?.docId);

  const preserveManual =
    existingRead?.manual_override === true && candidate.manual_override !== true;

  const gtin = existingRead?.gtin ?? candidateRead.gtin ?? null;
  const docKeyType: GlobalCatalogDocKeyType = gtin ? 'gtin' : 'generic';

  const cleanDisplayName = preserveManual
    ? existingRead?.clean_display_name || candidateRead.clean_display_name
    : candidateRead.clean_display_name || existingRead?.clean_display_name || '';

  const brand = preserveManual
    ? existingRead?.brand ?? candidateRead.brand
    : candidateRead.brand ?? existingRead?.brand ?? null;

  const productTypeKey = preserveManual
    ? existingRead!.product_type_key
    : candidateRead.product_type_key || existingRead?.product_type_key || '';

  const categoryMacro = preserveManual
    ? existingRead!.category_macro
    : candidateRead.category_macro || existingRead?.category_macro || '';

  const subcategory = preserveManual
    ? existingRead!.subcategory
    : candidateRead.subcategory || existingRead?.subcategory || '';

  const storageLocation = preserveManual
    ? existingRead!.storage_location
    : candidateRead.storage_location || existingRead?.storage_location || '';

  const netQuantity = candidateRead.net_quantity ?? existingRead?.net_quantity ?? null;
  const measurementUnit =
    candidateRead.measurement_unit ?? existingRead?.measurement_unit ?? null;
  const unitMultiplier =
    candidateRead.unit_multiplier ?? existingRead?.unit_multiplier ?? null;
  const packCount = candidateRead.pack_count ?? existingRead?.pack_count ?? null;

  const imageUrl = candidateRead.image_url ?? existingRead?.image_url ?? null;

  const dietaryTags =
    candidateRead.dietary_tags.length > 0
      ? candidateRead.dietary_tags
      : existingRead?.dietary_tags ?? [];
  const medicalTags =
    candidateRead.medical_tags.length > 0
      ? candidateRead.medical_tags
      : existingRead?.medical_tags ?? [];

  const isPerishable =
    typeof candidate.is_perishable === 'boolean'
      ? candidate.is_perishable
      : typeof options?.existing?.is_perishable === 'boolean'
        ? options.existing.is_perishable
        : inferIsPerishable(categoryMacro, storageLocation);

  const source = preserveManual
    ? existingRead?.source || 'manual_override'
    : candidateRead.source || existingRead?.source || 'nfce';

  const manualOverride = preserveManual
    ? true
    : candidate.manual_override === true || existingRead?.manual_override === true;

  const needsCuration = manualOverride
    ? false
    : typeof candidate.needs_curation === 'boolean'
      ? candidate.needs_curation
      : existingRead
        ? existingRead.needs_curation
        : !productTypeKey;

  const confidenceScore =
    candidateRead.confidence_score ??
    existingRead?.confidence_score ??
    (manualOverride ? 1 : null);

  const createdAt =
    existingRead?.created_at ||
    normalizeCatalogTimestampIso(
      candidate.created_at ?? candidate.createdAt ?? candidate.criado_em,
    ) ||
    nowIso;
  const updatedAt = preserveManual
    ? existingRead?.updated_at || nowIso
    : normalizeCatalogTimestampIso(candidate.updated_at) ?? nowIso;

  return {
    gtin,
    doc_key_type: docKeyType,
    clean_display_name: cleanDisplayName,
    brand,
    product_type_key: productTypeKey,
    category_macro: categoryMacro,
    subcategory,
    storage_location: storageLocation,
    net_quantity: netQuantity,
    measurement_unit: measurementUnit,
    unit_multiplier: unitMultiplier,
    pack_count: packCount,
    image_url: imageUrl,
    dietary_tags: dietaryTags,
    medical_tags: medicalTags,
    is_perishable: isPerishable,
    source,
    manual_override: manualOverride,
    needs_curation: needsCuration,
    confidence_score: confidenceScore,
    price_tier: candidateRead.price_tier ?? existingRead?.price_tier ?? null,
    quality_score: candidateRead.quality_score ?? existingRead?.quality_score ?? null,
    quality_score_source:
      candidateRead.quality_score_source ?? existingRead?.quality_score_source ?? null,
    origin_country:
      candidateRead.origin_country ??
      existingRead?.origin_country ??
      extractDeterministicOriginCountry(cleanDisplayName, productTypeKey),
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

function hasAnyKey(obj: Record<string, unknown>, keys: ReadonlyArray<string>): boolean {
  for (const key of keys) {
    if (key in obj && obj[key] !== undefined) return true;
  }
  return false;
}

/**
 * Serializador canônico único para patches parciais em `global_products_catalog`
 * (curadoria, enriquecimento comercial, Oráculo de EAN e saneamento).
 * Mapeia quaisquer campos legados de entrada para seus equivalentes canônicos,
 * descarta aliases duplicados PT/EN e sempre grava apenas `updated_at` (nunca `updatedAt`).
 */
export function serializeCanonicalGlobalCatalogPatch(
  patch: Record<string, unknown>,
  options?: {
    existing?: Record<string, unknown> | null;
    docId?: string;
    nowIso?: string;
    preserveManualOverride?: boolean;
  },
): Partial<CanonicalGlobalCatalogDocument> & { updated_at: string } {
  const nowIso =
    normalizeCatalogTimestampIso(options?.nowIso) ?? new Date().toISOString();
  const existingRead = options?.existing
    ? readCanonicalGlobalCatalogDoc(options.existing, options.docId)
    : null;
  const preserveManual =
    options?.preserveManualOverride !== false &&
    existingRead?.manual_override === true &&
    patch.manual_override !== true;

  const out: Partial<CanonicalGlobalCatalogDocument> & { updated_at: string } = {
    updated_at: normalizeCatalogTimestampIso(patch.updated_at) ?? nowIso,
  };

  // Identidade
  if (hasAnyKey(patch, ['gtin', 'ean', 'gtin_valido', 'barcode'])) {
    const rawGtin = patch.gtin ?? patch.ean ?? patch.gtin_valido ?? patch.barcode;
    if (rawGtin === null || rawGtin === '') {
      out.gtin = null;
      out.doc_key_type = 'generic';
    } else {
      const valid = validateGs1Gtin(rawGtin).gtin_valido;
      if (valid) {
        out.gtin = valid;
        out.doc_key_type = 'gtin';
      }
    }
  } else if (hasAnyKey(patch, ['doc_key_type'])) {
    const rawType = String(patch.doc_key_type ?? '').trim().toLowerCase();
    if (rawType === 'gtin' || rawType === 'generic') {
      out.doc_key_type = rawType;
    }
  }

  if (
    hasAnyKey(patch, [
      'clean_display_name',
      'nome_limpo',
      'commercial_name',
      'display_name',
      'descricao',
      'nome',
      'name',
    ])
  ) {
    const cleanName = readFirstStr(patch, [
      'clean_display_name',
      'nome_limpo',
      'commercial_name',
      'display_name',
      'descricao',
      'nome',
      'name',
    ]);
    if (cleanName) {
      out.clean_display_name = cleanName;
    }
  }

  if (hasAnyKey(patch, ['brand', 'marca', 'fabricante'])) {
    const rawBrand = patch.brand ?? patch.marca ?? patch.fabricante;
    out.brand = rawBrand === null ? null : normalizeBrandValue(rawBrand);
  }

  if (!preserveManual) {
    if (hasAnyKey(patch, ['product_type_key'])) {
      const ptk = String(patch.product_type_key ?? '').trim().toLowerCase();
      out.product_type_key = ptk;
    }
    if (hasAnyKey(patch, ['category_macro', 'categoria_macro', 'categoria'])) {
      out.category_macro = readFirstStr(patch, [
        'category_macro',
        'categoria_macro',
        'categoria',
      ]);
    }
    if (hasAnyKey(patch, ['subcategory', 'subcategoria'])) {
      out.subcategory = readFirstStr(patch, ['subcategory', 'subcategoria']);
    }
    if (
      hasAnyKey(patch, [
        'storage_location',
        'onde_guardamos_efetivo',
        'comodo',
        'onde_guardamos',
      ])
    ) {
      out.storage_location = readFirstStr(patch, [
        'storage_location',
        'onde_guardamos_efetivo',
        'comodo',
        'onde_guardamos',
      ]);
    }
  }

  // Embalagem / Medida
  if (
    hasAnyKey(patch, [
      'net_quantity',
      'tamanho',
      'size',
      'size_text',
      'gramatura',
      'peso_liquido',
      'net_weight',
      'volume',
    ])
  ) {
    const netRaw =
      patch.net_quantity ??
      patch.tamanho ??
      patch.size ??
      patch.size_text ??
      patch.gramatura ??
      patch.peso_liquido ??
      patch.net_weight ??
      patch.volume;
    const netStr = typeof netRaw === 'string' ? netRaw.trim() : '';
    out.net_quantity = netStr || null;
    if (netStr) {
      const parsed = parsePackagingFromTexts([netStr]);
      if (!hasAnyKey(patch, ['measurement_unit', 'unidade_efetiva', 'unidade', 'unit']) && parsed.measurement_unit) {
        out.measurement_unit = parsed.measurement_unit;
      }
      if (!hasAnyKey(patch, ['unit_multiplier']) && parsed.unit_multiplier !== null) {
        out.unit_multiplier = parsed.unit_multiplier;
      }
      if (!hasAnyKey(patch, ['pack_count']) && parsed.pack_count !== null) {
        out.pack_count = parsed.pack_count;
      }
    }
  }

  if (hasAnyKey(patch, ['measurement_unit', 'unidade_efetiva', 'unidade_comercial', 'unidade', 'unit'])) {
    const rawUnit =
      patch.measurement_unit ??
      patch.unidade_efetiva ??
      patch.unidade_comercial ??
      patch.unidade ??
      patch.unit;
    out.measurement_unit =
      typeof rawUnit === 'string' ? normalizeMeasurementUnit(rawUnit) : null;
  }

  if (hasAnyKey(patch, ['unit_multiplier'])) {
    const mult = readFiniteNumber(patch.unit_multiplier);
    out.unit_multiplier = mult !== null && mult > 0 ? mult : null;
  }

  if (hasAnyKey(patch, ['pack_count'])) {
    const count = readFiniteNumber(patch.pack_count);
    out.pack_count = count !== null && count >= 1 ? Math.trunc(count) : null;
  }

  // Mídia / Qualidade
  if (
    hasAnyKey(patch, [
      'image_url',
      'imagem_url',
      'imagem',
      'foto_url',
      'foto',
      'thumbnail',
      'picture',
      'bluesoft_thumbnail',
    ])
  ) {
    const rawImg =
      patch.image_url ??
      patch.imagem_url ??
      patch.imagem ??
      patch.foto_url ??
      patch.foto ??
      patch.thumbnail ??
      patch.picture ??
      patch.bluesoft_thumbnail;
    out.image_url = rawImg === null ? null : sanitizeImageUrl(rawImg);
  }

  if (hasAnyKey(patch, ['dietary_tags'])) {
    out.dietary_tags = readStringArray(patch.dietary_tags);
  }

  if (hasAnyKey(patch, ['medical_tags'])) {
    out.medical_tags = readStringArray(patch.medical_tags);
  }

  if (hasAnyKey(patch, ['is_perishable']) && typeof patch.is_perishable === 'boolean') {
    out.is_perishable = patch.is_perishable;
  } else if (out.category_macro || out.storage_location) {
    out.is_perishable = inferIsPerishable(
      out.category_macro ?? existingRead?.category_macro ?? '',
      out.storage_location ?? existingRead?.storage_location ?? '',
    );
  }

  // Curadoria / Origem
  if (
    hasAnyKey(patch, [
      'source',
      'taxonomy_source',
      'enrichment_source',
      'gtin_source',
      'last_source',
      'origem',
      'origin',
    ])
  ) {
    const src = readFirstStr(patch, [
      'source',
      'taxonomy_source',
      'enrichment_source',
      'gtin_source',
      'last_source',
      'origem',
      'origin',
    ]);
    if (src && (!preserveManual || patch.manual_override === true)) {
      out.source = src;
    }
  }

  if (!preserveManual && typeof patch.manual_override === 'boolean') {
    out.manual_override = patch.manual_override;
    if (patch.manual_override === true) {
      out.needs_curation = false;
      if (!out.source) out.source = 'manual_override';
    }
  }

  if (!preserveManual && typeof patch.needs_curation === 'boolean' && out.manual_override !== true) {
    out.needs_curation = patch.needs_curation;
  }

  if (hasAnyKey(patch, ['confidence_score', 'confidence'])) {
    out.confidence_score = extractConfidenceScore(patch);
  }

  if (hasAnyKey(patch, ['price_tier'])) {
    out.price_tier = patch.price_tier === null ? null : normalizePriceTier(patch.price_tier);
  }

  if (hasAnyKey(patch, ['quality_score'])) {
    out.quality_score =
      patch.quality_score === null ? null : normalizeQualityScore(patch.quality_score);
  }

  if (hasAnyKey(patch, ['quality_score_source'])) {
    out.quality_score_source =
      patch.quality_score_source === null
        ? null
        : normalizeQualityScoreSource(patch.quality_score_source);
  }

  if (hasAnyKey(patch, ['origin_country'])) {
    out.origin_country =
      patch.origin_country === null ? null : normalizeOriginCountry(patch.origin_country);
  }

  if (hasAnyKey(patch, ['created_at', 'createdAt', 'criado_em'])) {
    const createdIso = normalizeCatalogTimestampIso(
      patch.created_at ?? patch.createdAt ?? patch.criado_em,
    );
    if (createdIso) out.created_at = createdIso;
  }

  return out;
}
