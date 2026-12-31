import {
  CURATION_GEMINI_MODEL,
  executeWithConfiguredGeminiClient,
} from '../engines/curationAiSuggester.ts';
import { stripDiacritics } from '../engines/ingestion.ts';
import { recordExternalApiCall } from './apiTelemetryService.ts';
import {
  buildCompactTaxonomyWhitelistText,
  FirestoreDiscoveryGraphStore,
  listActiveDiscoveryTaxonomyNodes,
  resolveCanonicalTaxonomyKey,
  type DiscoveryGraphStore,
  type DiscoveryTaxonomyNode,
} from './discoveryGraphService.ts';
import {
  CORE_PARSE_TEXT_LIST_RESPONSE_SCHEMA,
  CORE_PARSE_TEXT_LIST_TEMPERATURE,
  renderPromptTemplate,
  resolveActivePrompt,
  type PromptRegistryStore,
} from './promptRegistryService.ts';
import {
  buildDeterministicTaxonomyClassifier,
  classifyStoreSkuDeterministicallyByTaxonomy,
  type BackfillTaxonomySeedDoc,
  type DeterministicTaxonomyClassifier,
} from './storeSkuTaxonomyBackfillService.ts';

export const DEFAULT_PARSE_TEXT_LIST_MAX_ITEMS = 40;
export const MAX_PARSE_TEXT_LIST_MAX_ITEMS = 100;
export const MAX_PARSE_TEXT_LIST_RAW_CHARS = 12_000;
export const PARSE_TEXT_LIST_LLM_TIMEOUT_MS = 15_000;

export type ParseTextListSource = 'llm' | 'fallback';
export type ParseTextListUnit = 'kg' | 'l' | 'un';
export type ParseTextListIntentMode = 'specific_product' | 'generic_gondola';

export interface ParsedTextListStructuredSlots {
  intent_mode: ParseTextListIntentMode;
  brand_hint: string | null;
  variant_hint: string | null;
  pack_multiplier: number | null;
  unit_measure: string | null;
}

export interface ParsedTextListItem {
  rawText: string;
  term: string;
  quantity: number;
  unit: ParseTextListUnit;
  hint: string | null;
  product_type_key: string | null;
  intent_mode?: ParseTextListIntentMode;
  brand_hint?: string | null;
  variant_hint?: string | null;
  pack_multiplier?: number | null;
  unit_measure?: string | null;
}

export interface ParseTextListRequest {
  rawText: string;
  maxItems?: number;
}

export interface ParseTextListResponse {
  source: ParseTextListSource;
  items: ParsedTextListItem[];
}

export interface ParseTextListModelRunnerInput {
  model: string;
  temperature: number;
  system_instruction: string;
  user_prompt: string;
  response_schema: Record<string, unknown>;
}

export interface ParseTextListRawModelItem {
  rawText?: unknown;
  term?: unknown;
  quantity?: unknown;
  unit?: unknown;
  hint?: unknown;
  product_type_key?: unknown;
  intent_mode?: unknown;
  brand_hint?: unknown;
  variant_hint?: unknown;
  pack_multiplier?: unknown;
  unit_measure?: unknown;
}

export interface ParseTextListRawModelOutput {
  items: ParseTextListRawModelItem[];
}

export type ParseTextListModelRunner = (
  input: ParseTextListModelRunnerInput,
) => Promise<ParseTextListRawModelOutput>;

export interface ParseTextListDeps {
  store?: DiscoveryGraphStore;
  promptStore?: PromptRegistryStore;
  listTaxonomyNodes?: () => Promise<DiscoveryTaxonomyNode[]>;
  modelRunner?: ParseTextListModelRunner;
  apiKey?: string;
  envSource?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface RunGeminiParseTextListOptions {
  apiKeyOverride?: string;
  envSource?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  executeGemini?: typeof executeWithConfiguredGeminiClient;
  recordTelemetry?: typeof recordExternalApiCall;
}

const EXCLUDED_NON_QUOTABLE_TAXONOMY_KEYS = new Set<string>([
  'utilidades_domesticas__bazar_nao_recorrente',
]);

const classifierCache = new WeakMap<
  ReadonlyArray<DiscoveryTaxonomyNode>,
  DeterministicTaxonomyClassifier
>();

function roundQuantity(value: number, maxDecimals = 3): number {
  const factor = 10 ** maxDecimals;
  return Math.round(value * factor) / factor;
}

function clampMaxItems(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_PARSE_TEXT_LIST_MAX_ITEMS;
  }
  return Math.max(1, Math.min(MAX_PARSE_TEXT_LIST_MAX_ITEMS, Math.floor(raw)));
}

function cleanSingleLineText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars).trim();
}

function normalizeHint(raw: unknown): string | null {
  const cleaned = cleanSingleLineText(raw, 120);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower === 'null' || lower === 'none' || lower === 'nenhum' || lower === 'n/a' || lower === '-') {
    return null;
  }
  return cleaned;
}

function cleanRawModelKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let cleaned = raw.trim().replace(/^[`"'\s]+|[`"'\s]+$/g, '');
  if (!cleaned) return '';
  const pipeIdx = cleaned.indexOf('|');
  if (pipeIdx > 0) {
    cleaned = cleaned.slice(0, pipeIdx).trim().replace(/^[`"'\s]+|[`"'\s]+$/g, '');
  }
  const lower = cleaned.toLowerCase();
  if (lower === 'null' || lower === 'none' || lower === 'undefined') return '';
  return lower;
}

function normalizeKeyLooseFormat(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[\s\-/]+/g, '_')
    .replace(/_{3,}/g, '__')
    .replace(/^_+|_+$/g, '');
}

/**
 * Normaliza quantidade + unidade retornadas pelo modelo ou extraídas deterministicamente,
 * convertendo automaticamente gramas (`g`/`gr`) -> `kg` e mililitros (`ml`) -> `l`.
 */
export function normalizeParsedQuantityAndUnit(
  rawQty: unknown,
  rawUnit: unknown,
): { quantity: number; unit: ParseTextListUnit } {
  const parsedNum =
    typeof rawQty === 'number'
      ? rawQty
      : typeof rawQty === 'string'
        ? Number(rawQty.replace(',', '.').trim())
        : Number.NaN;
  const rawUnitNorm =
    typeof rawUnit === 'string'
      ? stripDiacritics(rawUnit).toLowerCase().replace(/\./g, '').trim()
      : '';

  if (
    rawUnitNorm === 'g' ||
    rawUnitNorm === 'gr' ||
    rawUnitNorm === 'grs' ||
    rawUnitNorm === 'grama' ||
    rawUnitNorm === 'gramas'
  ) {
    const kg = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum / 1000 : 0.1;
    return {
      quantity: Math.max(0.001, Math.min(999, roundQuantity(kg, 3))),
      unit: 'kg',
    };
  }

  if (
    rawUnitNorm === 'kg' ||
    rawUnitNorm === 'kilo' ||
    rawUnitNorm === 'kilos' ||
    rawUnitNorm === 'quilo' ||
    rawUnitNorm === 'quilos'
  ) {
    const kg = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : 1;
    return {
      quantity: Math.max(0.001, Math.min(999, roundQuantity(kg, 3))),
      unit: 'kg',
    };
  }

  if (
    rawUnitNorm === 'ml' ||
    rawUnitNorm === 'mls' ||
    rawUnitNorm === 'mililitro' ||
    rawUnitNorm === 'mililitros'
  ) {
    const liters = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum / 1000 : 0.1;
    return {
      quantity: Math.max(0.001, Math.min(999, roundQuantity(liters, 3))),
      unit: 'l',
    };
  }

  if (
    rawUnitNorm === 'l' ||
    rawUnitNorm === 'lt' ||
    rawUnitNorm === 'lts' ||
    rawUnitNorm === 'litro' ||
    rawUnitNorm === 'litros'
  ) {
    const liters = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : 1;
    return {
      quantity: Math.max(0.001, Math.min(999, roundQuantity(liters, 3))),
      unit: 'l',
    };
  }

  const count = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : 1;
  return {
    quantity: Math.max(1, Math.min(999, Math.round(count))),
    unit: 'un',
  };
}

function buildSingleUnderscoreIndex(
  whitelistNodes: ReadonlyArray<DiscoveryTaxonomyNode>,
): Map<string, string | null> {
  const index = new Map<string, string | null>();
  for (const node of whitelistNodes) {
    const canonicalKey = node.product_type_key.trim().toLowerCase();
    const collapsed = normalizeKeyLooseFormat(canonicalKey).replace(/_{2,}/g, '_');
    if (!collapsed) continue;
    if (!index.has(collapsed)) {
      index.set(collapsed, canonicalKey);
    } else if (index.get(collapsed) !== canonicalKey) {
      index.set(collapsed, null);
    }
  }
  return index;
}

function getOrBuildDeterministicClassifier(
  whitelistNodes: ReadonlyArray<DiscoveryTaxonomyNode>,
): DeterministicTaxonomyClassifier {
  const cached = classifierCache.get(whitelistNodes);
  if (cached) return cached;

  const seedDocs: BackfillTaxonomySeedDoc[] = whitelistNodes.map((node) => ({
    id: node.product_type_key,
    product_type_key: node.product_type_key,
    active: true,
    produto_generico: node.produto_generico ?? node.product_type_label ?? node.display_name,
    product_type_label: node.product_type_label ?? node.display_name,
    categoria_macro: node.category,
    subcategoria: node.subcategoria ?? undefined,
    culinary_form_class: node.culinary_form_class ?? undefined,
    search_aliases: node.search_aliases ?? [],
    negative_keywords: node.negative_keywords ?? [],
    excluded_terms: node.excluded_terms ?? [],
  }));
  const activeKeySet = new Set<string>(seedDocs.map((d) => d.product_type_key.trim().toLowerCase()));
  const built = buildDeterministicTaxonomyClassifier(seedDocs, activeKeySet);
  classifierCache.set(whitelistNodes, built);
  return built;
}

function resolveKeyAgainstActiveWhitelist(
  rawKey: unknown,
  activeWhitelistByKey: ReadonlyMap<string, DiscoveryTaxonomyNode>,
  whitelistNodes: ReadonlyArray<DiscoveryTaxonomyNode>,
  singleUnderscoreIndex: ReadonlyMap<string, string | null>,
): string | null {
  const cleaned = cleanRawModelKey(rawKey);
  if (!cleaned) return null;

  if (activeWhitelistByKey.has(cleaned)) {
    return cleaned;
  }

  const loose = normalizeKeyLooseFormat(cleaned);
  if (loose && activeWhitelistByKey.has(loose)) {
    return loose;
  }

  const collapsed = loose.replace(/_{2,}/g, '_');
  if (collapsed) {
    const uniqueMatch = singleUnderscoreIndex.get(collapsed);
    if (uniqueMatch && activeWhitelistByKey.has(uniqueMatch)) {
      return uniqueMatch;
    }
  }

  const canonical = resolveCanonicalTaxonomyKey(cleaned, whitelistNodes);
  if (
    canonical.resolved_product_type_key &&
    activeWhitelistByKey.has(canonical.resolved_product_type_key)
  ) {
    return canonical.resolved_product_type_key;
  }

  return null;
}

/**
 * Ancoragem determinística de um termo de lista livre na `product_taxonomy` ativa:
 * 1) `resolveCanonicalTaxonomyKey` (chave exata, sufixo único, display_name, aliases, sobreposição >=80%)
 * 2) `classifyStoreSkuDeterministicallyByTaxonomy` (classificador determinístico completo com guardrails)
 */
export function anchorTermToTaxonomyDeterministically(params: {
  term: string;
  hint?: string | null;
  rawText?: string;
  unit?: ParseTextListUnit;
  quantity?: number;
  activeWhitelistByKey: ReadonlyMap<string, DiscoveryTaxonomyNode>;
  whitelistNodes: ReadonlyArray<DiscoveryTaxonomyNode>;
  classifier: DeterministicTaxonomyClassifier;
}): string | null {
  const term = params.term.trim();
  if (!term || params.whitelistNodes.length === 0) return null;

  const candidates = Array.from(
    new Set(
      [
        term,
        params.hint ? `${term} ${params.hint}` : '',
      ]
        .map((s) => s.trim())
        .filter((s) => s.length >= 2),
    ),
  );

  // 1) Resolvedor canônico direto sobre o termo (e termo + hint)
  for (const candidate of candidates) {
    const resolved = resolveCanonicalTaxonomyKey(candidate, params.whitelistNodes);
    if (
      resolved.resolved_product_type_key &&
      params.activeWhitelistByKey.has(resolved.resolved_product_type_key)
    ) {
      return resolved.resolved_product_type_key;
    }
  }

  // 2) Classificador determinístico completo (com os 4 guardrails estruturais e cascatas oficiais)
  // Em listas de compras, "1 chocolate" ou "1 queijo" usa unit='un' como contagem de embalagem,
  // não unidade física exclusiva — portanto só aplicamos gate físico de kg/l quando explícitos.
  const measurementUnit = params.unit === 'kg' ? 'kg' : params.unit === 'l' ? 'l' : null;
  const unitMultiplier = measurementUnit ? (params.quantity ?? 1) : null;
  for (const candidate of candidates) {
    const classified = classifyStoreSkuDeterministicallyByTaxonomy({
      network: 'stmarche',
      storeProductName: candidate,
      measurementUnit,
      unitMultiplier,
      storeCategoryPaths: [],
      classifier: params.classifier,
    });
    if (
      classified?.mapped_product_type_key &&
      params.activeWhitelistByKey.has(classified.mapped_product_type_key)
    ) {
      return classified.mapped_product_type_key;
    }
  }

  return null;
}

// =============================================================================
// PARSER DETERMINÍSTICO (TEXTO LIVRE DE WHATSAPP / NOTAS / RECEITAS)
// =============================================================================

const CHAT_HEADER_PREFIX_PATTERN =
  /^(?:\[?(?:\d{1,2}:\d{2}(?::\d{2})?,?\s+\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?,?\s+\d{1,2}:\d{2}(?::\d{2})?)\]?\s*[-–—]?\s*[^:\n]{1,40}:\s*|\d{1,2}:\d{2}\s*[-–—]\s*[^:\n]{1,40}:\s*)/;

const LEADING_BULLET_PATTERN =
  /^(?:[\s\u200B\uFEFF]+|[-–—*•▪▫◦‣∙·>]+|\[[ xX✓✔]?\]|[☐☑✅✓✔🛒📝📌🔹🔸▶️👉]+|\d{1,3}[.)]\s*|\d{1,3}\s*[-–—]\s+)+/u;

const NOISE_ONLY_LINE_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:oi+|ola+|eae|fala|bom dia|boa tarde|boa noite|tudo bem|td bem|beleza|blz)(?:\s+(?:amor|querid[oa]|pessoal|galera|gente|tudo bem|td bem|vida|bem|meu bem|mae|pai))*[^a-z0-9]*$/i,
  /^(?:obrigad[oa]|valeu|vlw|tmj|bjs?|beijos?|abs|abraco|ate mais|ate logo|combinado|fechado|ok+|beleza)\b.*$/i,
  /^(?:lista(?:\s+de\s+compras?)?|compras?(?:\s+do\s+mes|\s+da\s+semana|\s+de\s+mercado)?|mercado|supermercado|feira|hortifruti|acougue|padaria|limpeza|bebidas|frios|despensa|ingredientes?|modo\s+de\s+preparo|preparo|para\s+a\s+massa|para\s+o\s+recheio|para\s+o\s+molho|cobertura)\s*:?\s*$/i,
  /^(?:segue(?:\s+a)?\s+lista|preciso(?:\s+de)?|precisamos(?:\s+de)?|favor\s+comprar|por\s+favor\s+compra(?:r)?|pode\s+comprar|nao\s+esquece(?:r)?(?:\s+de)?)\s*:?\s*$/i,
];

const INLINE_LEAD_IN_PATTERN =
  /^(?:(?:oi+|ola+|bom dia|boa tarde|boa noite|amor|por favor|pfv|pf)\s*[,!:;-]*\s*)*(?:(?:segue(?:\s+a)?\s+lista|lista(?:\s+de\s+compras?)?|ingredientes?|pode\s+comprar|compra(?:r)?|traz(?:er)?|pega(?:r)?|preciso\s+de|precisamos\s+de|nao\s+esquece(?:r)?\s+de)\s*[:,-]?\s*)+/i;

const SPOKEN_NUMBER_MAP: Readonly<Record<string, number>> = {
  meio: 0.5,
  meia: 0.5,
  um: 1,
  uma: 1,
  dois: 2,
  duas: 2,
  tres: 3,
  quatro: 4,
  cinco: 5,
  seis: 6,
  sete: 7,
  oito: 8,
  nove: 9,
  dez: 10,
  doze: 12,
};

const PACKAGING_HINT_LABELS: Readonly<Record<string, string>> = {
  cx: 'caixa',
  cxs: 'caixas',
  caixa: 'caixa',
  caixas: 'caixas',
  pct: 'pacote',
  pcts: 'pacotes',
  pacote: 'pacote',
  pacotes: 'pacotes',
  lata: 'lata',
  latas: 'latas',
  latao: 'latão',
  maco: 'maço',
  macos: 'maços',
  bandeja: 'bandeja',
  bandejas: 'bandejas',
  bdj: 'bandeja',
  pote: 'pote',
  potes: 'potes',
  garrafa: 'garrafa',
  garrafas: 'garrafas',
  gf: 'garrafa',
  vidro: 'vidro',
  vidros: 'vidros',
  frasco: 'frasco',
  frascos: 'frascos',
  fardo: 'fardo',
  fardos: 'fardos',
  saco: 'saco',
  sacos: 'sacos',
  rolo: 'rolo',
  rolos: 'rolos',
  bisnaga: 'bisnaga',
  bisnagas: 'bisnagas',
  barra: 'barra',
  barras: 'barras',
  tablete: 'tablete',
  tabletes: 'tabletes',
  pouch: 'pouch',
  refil: 'refil',
  peça: 'peça',
  peca: 'peça',
  pecas: 'peças',
};

function parseQuantityToken(rawToken: string): number | null {
  const norm = stripDiacritics(rawToken).toLowerCase().trim();
  if (!norm) return null;
  if (norm === '½' || norm === '1/2') return 0.5;
  if (norm === '¼' || norm === '1/4') return 0.25;
  if (norm === '¾' || norm === '3/4') return 0.75;
  if (norm in SPOKEN_NUMBER_MAP) return SPOKEN_NUMBER_MAP[norm]!;
  const fracMatch = norm.match(/^(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)$/);
  if (fracMatch) {
    const num = Number(fracMatch[1]!.replace(',', '.'));
    const den = Number(fracMatch[2]!.replace(',', '.'));
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return num / den;
    }
  }
  const num = Number(norm.replace(',', '.'));
  return Number.isFinite(num) && num > 0 ? num : null;
}

function isNoiseLine(segment: string): boolean {
  const norm = stripDiacritics(segment).trim();
  if (norm.length < 2) return true;
  if (!/[a-zA-Z]/.test(norm)) return true;
  return NOISE_ONLY_LINE_PATTERNS.some((re) => re.test(norm));
}

function splitRawTextIntoCandidateSegments(rawText: string): string[] {
  const normalizedNewlines = rawText.replace(/\r\n?/g, '\n');
  const lines = normalizedNewlines.split('\n');
  const segments: string[] = [];

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(CHAT_HEADER_PREFIX_PATTERN, '').trim();
    line = line.replace(LEADING_BULLET_PATTERN, '').trim();
    if (!line || isNoiseLine(line)) continue;

    // Remove frases introdutórias na mesma linha (ex.: "Oi amor, compra: 2l de leite, banana nanica")
    const withoutLeadIn = line.replace(INLINE_LEAD_IN_PATTERN, '').trim();
    if (withoutLeadIn && !isNoiseLine(withoutLeadIn)) {
      line = withoutLeadIn;
    }

    // Divide por ponto e vírgula ou vírgula (sem quebrar números decimais como 1,5kg ou 0,7 kg)
    const primaryParts = line
      .split(/\s*;\s*|(?<!\d)\s*,\s*|\s*,\s*(?!\d)/)
      .map((part) => part.replace(LEADING_BULLET_PATTERN, '').trim())
      .filter(Boolean);

    const hadMultipleParts = primaryParts.length > 1;
    for (let i = 0; i < primaryParts.length; i += 1) {
      const part = primaryParts[i]!;
      // Se houve vírgulas na mesma linha e o último segmento contém " e " conectando dois itens, separa
      if (hadMultipleParts && i === primaryParts.length - 1 && /\s+e\s+/i.test(part)) {
        const subParts = part
          .split(/\s+e\s+/i)
          .map((s) => s.trim())
          .filter(Boolean);
        // Evita quebrar expressões curtas como "queijo e presunto" somente se tiverem 2 itens claros
        if (subParts.length === 2 && subParts[0]!.length >= 3 && subParts[1]!.length >= 3) {
          for (const sp of subParts) {
            if (!isNoiseLine(sp)) segments.push(sp);
          }
          continue;
        }
      }
      if (!isNoiseLine(part)) {
        segments.push(part);
      }
    }
  }

  return segments;
}

function stripLeadingConnectors(term: string): string {
  return term
    .replace(/^(?:de|da|do|das|dos|em|com)\s+/i, '')
    .replace(/^[-–—:.,;]+\s*/, '')
    .replace(/\s*[-–—:.,;]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseSingleSegmentDeterministically(rawSegment: string): {
  rawText: string;
  term: string;
  quantity: number;
  unit: ParseTextListUnit;
  hint: string | null;
} | null {
  const rawText = cleanSingleLineText(rawSegment, 200);
  if (!rawText || isNoiseLine(rawText)) return null;

  let working = rawText;
  const hints: string[] = [];

  // 1) Extrai observações entre parênteses: "banana nanica (bem madura)"
  working = working
    .replace(/\(([^()]{2,80})\)/g, (_m, inner: string) => {
      const trimmed = inner.trim();
      if (trimmed) hints.push(trimmed);
      return ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();

  // 2) Extrai observação após " - " ou " – ": "leite integral - sem lactose"
  const dashSplit = working.match(/^(.+?)\s+[-–—]\s+(.{2,80})$/);
  if (dashSplit && dashSplit[1] && dashSplit[2]) {
    working = dashSplit[1].trim();
    hints.push(dashSplit[2].trim());
  }

  let quantity = 1;
  let unit: ParseTextListUnit = 'un';
  let matchedQuantity = false;

  // 3) Medidas caseiras de receita no início: "2 colheres de sopa de manteiga", "1 xícara de açúcar", "3 dentes de alho"
  const recipePrefix = working.match(
    /^(\d+(?:[.,]\d+)?|\d+\/\d+|[½¼¾]|meio|meia|um|uma|dois|duas|tr[eê]s|quatro|cinco|seis)\s+(colher(?:es)?(?:\s+de\s+(?:sopa|ch[aá]|sobremesa|caf[eé]))?|x[ií]caras?(?:\s+de\s+ch[aá])?|copos?(?:\s+americanos?)?|dentes?|pitadas?|ramos?|folhas?|fatias?|talos?)\s+(?:de\s+)?(.+)$/i,
  );
  if (recipePrefix && recipePrefix[3]) {
    hints.push(`${recipePrefix[1]!.trim()} ${recipePrefix[2]!.trim()}`);
    working = recipePrefix[3].trim();
    quantity = 1;
    unit = 'un';
    matchedQuantity = true;
  }

  // 4) Sufixo "a gosto"
  if (/\ba\s+gosto\b/i.test(working)) {
    hints.push('a gosto');
    working = working.replace(/\ba\s+gosto\b/gi, ' ').replace(/\s+/g, ' ').trim();
  }

  // 5) Quantidade + unidade física/embalagem no início:
  //    "700g banana nanica", "1,5 kg de patinho", "500 ml leite de coco", "2 caixas de leite", "1 dúzia de ovos"
  if (!matchedQuantity) {
    const qtyUnitPrefix = working.match(
      /^(\d+(?:[.,]\d+)?|\d+\/\d+|[½¼¾]|meio|meia|um|uma|dois|duas|tr[eê]s|quatro|cinco|seis|sete|oito|nove|dez)\s*(kg|kilos?|quilos?|g|grs?|gramas?|ml|mls?|mililitros?|l|lts?|litros?|d[uú]zias?|dz|un|unds?|unids?|unidades?|cxs?|caixas?|pcts?|pacotes?|latas?|lat[aã]o|ma[cç]os?|bandejas?|bdj|potes?|garrafas?|gf|vidros?|frascos?|fardos?|sacos?|rolos?|bisnagas?|barras?|tabletes?|pouch|refil|pe[cç]as?)\b(?:\s+(?:de|do|da|dos|das)\b)?\s*(.+)$/i,
    );
    if (qtyUnitPrefix && qtyUnitPrefix[1] && qtyUnitPrefix[2] && qtyUnitPrefix[3]) {
      const qtyNum = parseQuantityToken(qtyUnitPrefix[1]);
      const rawUnitStr = stripDiacritics(qtyUnitPrefix[2]).toLowerCase();
      if (qtyNum !== null) {
        if (rawUnitStr === 'duzia' || rawUnitStr === 'duzias' || rawUnitStr === 'dz') {
          quantity = Math.max(1, Math.round(qtyNum * 12));
          unit = 'un';
          hints.push(`${qtyUnitPrefix[1].trim()} ${qtyUnitPrefix[2].trim()}`);
        } else if (rawUnitStr in PACKAGING_HINT_LABELS) {
          quantity = Math.max(1, Math.round(qtyNum));
          unit = 'un';
          hints.push(PACKAGING_HINT_LABELS[rawUnitStr]!);
        } else {
          const norm = normalizeParsedQuantityAndUnit(qtyNum, rawUnitStr);
          quantity = norm.quantity;
          unit = norm.unit;
        }
        working = qtyUnitPrefix[3].trim();
        matchedQuantity = true;
      }
    }
  }

  // 6) Prefixo multiplicador simples: "2x leite integral", "3 ovos", "2 bananas"
  if (!matchedQuantity) {
    const simplePrefix = working.match(
      /^(\d+(?:[.,]\d+)?|um|uma|dois|duas|tr[eê]s|quatro|cinco|seis|sete|oito|nove|dez)\s*(?:x\b|\s+)(.+)$/i,
    );
    if (simplePrefix && simplePrefix[1] && simplePrefix[2]) {
      const qtyNum = parseQuantityToken(simplePrefix[1]);
      const rest = simplePrefix[2].trim();
      if (qtyNum !== null && rest.length >= 2 && !/^(?:%|graus|anos)\b/i.test(rest)) {
        quantity = Math.max(1, Math.round(qtyNum));
        unit = 'un';
        working = rest;
        matchedQuantity = true;
      }
    }
  }

  // 7) Quantidade + unidade no FINAL: "banana nanica 700g", "leite integral 2L", "pão de forma x2"
  if (!matchedQuantity) {
    const qtyUnitSuffix = working.match(
      /^(.+?)\s+(\d+(?:[.,]\d+)?|\d+\/\d+|[½¼¾])\s*(kg|kilos?|quilos?|g|grs?|gramas?|ml|mls?|mililitros?|l|lts?|litros?|un|unds?|unids?|unidades?|cxs?|caixas?|pcts?|pacotes?|latas?|ma[cç]os?|bandejas?|potes?|garrafas?)\b\.?$/i,
    );
    if (qtyUnitSuffix && qtyUnitSuffix[1] && qtyUnitSuffix[2] && qtyUnitSuffix[3]) {
      const qtyNum = parseQuantityToken(qtyUnitSuffix[2]);
      const rawUnitStr = stripDiacritics(qtyUnitSuffix[3]).toLowerCase();
      if (qtyNum !== null && qtyUnitSuffix[1].trim().length >= 2) {
        if (rawUnitStr in PACKAGING_HINT_LABELS) {
          quantity = Math.max(1, Math.round(qtyNum));
          unit = 'un';
          hints.push(PACKAGING_HINT_LABELS[rawUnitStr]!);
        } else {
          const norm = normalizeParsedQuantityAndUnit(qtyNum, rawUnitStr);
          quantity = norm.quantity;
          unit = norm.unit;
        }
        working = qtyUnitSuffix[1].trim();
        matchedQuantity = true;
      }
    }
  }

  if (!matchedQuantity) {
    const xSuffix = working.match(/^(.+?)\s+[x×]\s*(\d{1,3})$/i);
    if (xSuffix && xSuffix[1] && xSuffix[2]) {
      const qtyNum = Number(xSuffix[2]);
      if (Number.isFinite(qtyNum) && qtyNum > 0 && xSuffix[1].trim().length >= 2) {
        quantity = Math.max(1, Math.round(qtyNum));
        unit = 'un';
        working = xSuffix[1].trim();
      }
    }
  }

  const term = stripLeadingConnectors(working);
  if (!term || term.length < 2 || isNoiseLine(term)) return null;

  const uniqueHints = Array.from(
    new Set(hints.map((h) => cleanSingleLineText(h, 60)).filter(Boolean)),
  );

  return {
    rawText,
    term,
    quantity,
    unit,
    hint: uniqueHints.length > 0 ? normalizeHint(uniqueHints.join(' · ')) : null,
  };
}

const VARIANT_PHRASE_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bzero\s+lactose\b/i, label: 'zero lactose' },
  { pattern: /\bsem\s+lactose\b/i, label: 'sem lactose' },
  { pattern: /\bzero\s+a[cç][uú]car(?:es)?\b/i, label: 'zero açúcar' },
  { pattern: /\bsem\s+a[cç][uú]car(?:es)?\b/i, label: 'sem açúcar' },
  { pattern: /\bzero\s+[aá]lcool\b/i, label: 'zero álcool' },
  { pattern: /\bsem\s+[aá]lcool\b/i, label: 'sem álcool' },
  { pattern: /\bsem\s+gl[uú]ten\b/i, label: 'sem glúten' },
  { pattern: /\bextra\s+virgem\b/i, label: 'extra virgem' },
  { pattern: /\bextra\s+forte\b/i, label: 'extra forte' },
  { pattern: /\bpuro\s+malte\b/i, label: 'puro malte' },
  { pattern: /\bcom\s+g[aá]s\b/i, label: 'com gás' },
  { pattern: /\bsem\s+g[aá]s\b/i, label: 'sem gás' },
  { pattern: /\bcom\s+sal\b/i, label: 'com sal' },
  { pattern: /\bsem\s+sal\b/i, label: 'sem sal' },
  { pattern: /\bfolha\s+tripla\b/i, label: 'folha tripla' },
  { pattern: /\bfolha\s+dupla\b/i, label: 'folha dupla' },
  { pattern: /\bem\s+gr[aã]os\b/i, label: 'em grãos' },
  { pattern: /\bem\s+p[oó]\b/i, label: 'em pó' },
  { pattern: /\btipo\s+[12]\b/i, label: 'tipo 1' },
  { pattern: /\bsemidesnatad[oa]\b/i, label: 'semidesnatado' },
  { pattern: /\bdesnatad[oa]\b/i, label: 'desnatado' },
  { pattern: /\bintegral\b/i, label: 'integral' },
  { pattern: /\borg[aâ]nic[oa]\b/i, label: 'orgânico' },
  { pattern: /\bdescafeinad[oa]\b/i, label: 'descafeinado' },
  { pattern: /\btradicional\b/i, label: 'tradicional' },
  { pattern: /\bneutr[oa]\b/i, label: 'neutro' },
  { pattern: /\bparboilizad[oa]\b/i, label: 'parboilizado' },
  { pattern: /\bmo[ií]d[oa]\b/i, label: 'moído' },
  { pattern: /\bfatiad[oa]\b/i, label: 'fatiado' },
  { pattern: /\bralad[oa]\b/i, label: 'ralado' },
  { pattern: /\bcongelad[oa]\b/i, label: 'congelado' },
  { pattern: /\bconcentrad[oa]\b/i, label: 'concentrado' },
  { pattern: /\bl[ií]quid[oa]\b/i, label: 'líquido' },
  { pattern: /\bc[aá]psulas?\b/i, label: 'cápsulas' },
  { pattern: /\bcaipira\b/i, label: 'caipira' },
  { pattern: /\bgrego\b/i, label: 'grego' },
  { pattern: /\blight\b/i, label: 'light' },
  { pattern: /\bdiet\b/i, label: 'diet' },
  { pattern: /\bzero\b/i, label: 'zero' },
  { pattern: /\bpilsen\b/i, label: 'pilsen' },
  { pattern: /\bipa\b/i, label: 'IPA' },
  { pattern: /\btinto\b/i, label: 'tinto' },
  { pattern: /\bbranco\b/i, label: 'branco' },
  { pattern: /\bros[eé]\b/i, label: 'rosé' },
  { pattern: /\bbrut\b/i, label: 'brut' },
  { pattern: /\bnanica\b/i, label: 'nanica' },
  { pattern: /\bprata\b/i, label: 'prata' },
  { pattern: /\btahiti\b/i, label: 'tahiti' },
  { pattern: /\bsiciliano\b/i, label: 'siciliano' },
  { pattern: /\bitaliano\b/i, label: 'italiano' },
  { pattern: /\bcereja\b/i, label: 'cereja' },
];

const GENERIC_NON_BRAND_TOKENS = new Set<string>([
  'de', 'da', 'do', 'das', 'dos', 'com', 'sem', 'para', 'por', 'em', 'no', 'na', 'ou', 'e',
  'leite', 'cafe', 'arroz', 'feijao', 'acucar', 'sal', 'oleo', 'azeite', 'vinagre', 'farinha',
  'macarrao', 'molho', 'extrato', 'creme', 'manteiga', 'margarina', 'queijo', 'presunto',
  'peito', 'frango', 'carne', 'patinho', 'picanha', 'alcatra', 'file', 'mignon', 'linguica',
  'bacon', 'ovo', 'ovos', 'pao', 'biscoito', 'bolacha', 'cereal', 'aveia', 'granola', 'mel',
  'iogurte', 'requeijao', 'agua', 'suco', 'refrigerante', 'cerveja', 'vinho', 'espumante',
  'energetico', 'cha', 'achocolatado', 'chocolate', 'sorvete', 'banana', 'maca', 'laranja',
  'limao', 'tomate', 'cebola', 'alho', 'batata', 'cenoura', 'alface', 'rucula', 'morango',
  'uva', 'manga', 'mamao', 'abacate', 'melancia', 'abacaxi', 'detergente', 'sabao', 'amaciante',
  'desinfetante', 'alvejante', 'esponja', 'papel', 'higienico', 'toalha', 'guardanapo', 'saco',
  'lixo', 'shampoo', 'condicionador', 'sabonete', 'creme', 'dental', 'pasta', 'desodorante',
  'fralda', 'racao', 'areia', 'integral', 'desnatado', 'semidesnatado', 'zero', 'light', 'diet',
  'lactose', 'gluten', 'acucar', 'alcool', 'extra', 'virgem', 'forte', 'tradicional', 'neutro',
  'organico', 'organica', 'natural', 'fatiado', 'ralado', 'moido', 'graos', 'po', 'liquido',
  'concentrado', 'capsula', 'capsulas', 'folha', 'dupla', 'tripla', 'tipo', 'nanica', 'prata',
  'tahiti', 'siciliano', 'italiano', 'cereja', 'caipira', 'grego', 'pilsen', 'ipa', 'tinto',
  'branco', 'rose', 'brut', 'madura', 'maduro', 'fresco', 'fresca', 'grande', 'pequeno', 'medio',
  'caixa', 'caixas', 'pacote', 'pacotes', 'lata', 'latas', 'garrafa', 'garrafas', 'pote', 'potes',
  'fardo', 'fardos', 'pack', 'kit', 'bandeja', 'maco', 'rolo', 'rolos', 'refil', 'marca',
  'unidades', 'unidade', 'un', 'kg', 'g', 'ml', 'l', 'lt', 'litro', 'litros', 'quilo', 'quilos',
  'bem', 'mais', 'menos', 'gosto', 'sopa', 'xicara', 'colher', 'colheres', 'dente', 'dentes',
  'forma', 'mineral', 'gas', 'sal', 'puro', 'malte', 'coco', 'amendoim', 'milho', 'trigo',
  'soja', 'girassol', 'canola', 'oliva', 'parboilizado', 'branco', 'preto', 'carioca', 'verde',
]);

function normalizeUnitMeasureToken(rawValue: string, rawUnit: string): string | null {
  const num = Number(rawValue.replace(',', '.'));
  if (!Number.isFinite(num) || num <= 0) return null;
  const unitNorm = stripDiacritics(rawUnit).toLowerCase().replace(/\./g, '').trim();
  const formattedNum = Number.isInteger(num) ? String(num) : String(roundQuantity(num, 2));
  if (unitNorm === 'ml' || unitNorm === 'mls' || unitNorm === 'mililitro' || unitNorm === 'mililitros') {
    return `${formattedNum}ml`;
  }
  if (unitNorm === 'l' || unitNorm === 'lt' || unitNorm === 'lts' || unitNorm === 'litro' || unitNorm === 'litros') {
    return `${formattedNum}L`;
  }
  if (unitNorm === 'g' || unitNorm === 'gr' || unitNorm === 'grs' || unitNorm === 'grama' || unitNorm === 'gramas') {
    return `${formattedNum}g`;
  }
  if (unitNorm === 'kg' || unitNorm === 'kilo' || unitNorm === 'kilos' || unitNorm === 'quilo' || unitNorm === 'quilos') {
    return `${formattedNum}kg`;
  }
  if (unitNorm === 'un' || unitNorm === 'und' || unitNorm === 'unid' || unitNorm === 'unidades' || unitNorm === 'rolos') {
    return `${formattedNum}${unitNorm === 'rolos' ? 'rolos' : 'un'}`;
  }
  return null;
}

function normalizeOptionalSlotText(raw: unknown, maxChars = 60): string | null {
  const cleaned = cleanSingleLineText(raw, maxChars);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower === 'null' || lower === 'none' || lower === 'nenhum' || lower === 'n/a' || lower === '-') {
    return null;
  }
  return cleaned;
}

function extractBrandHintDeterministically(rawText: string, hint: string | null): string | null {
  const combined = [rawText, hint ?? ''].filter(Boolean).join(' ');

  // 1) Indicação explícita: "marca Piracanjuba", "marca: Ypê"
  const explicitBrand = combined.match(/\bmarca\s*:?\s*([A-Za-zÀ-ÿ0-9&'-]+(?:\s+[A-Za-zÀ-ÿ0-9&'-]+)?)/i);
  if (explicitBrand && explicitBrand[1]) {
    const candidate = cleanSingleLineText(explicitBrand[1], 40)
      .split(/\s+/)
      .filter((tok) => !GENERIC_NON_BRAND_TOKENS.has(stripDiacritics(tok).toLowerCase()))
      .join(' ')
      .trim();
    if (candidate.length >= 2) return candidate;
  }

  // 2) Heurística estrutural de marca capitalizada (sem lista fixa de marcas):
  //    - Palavras com inicial maiúscula fora da 1ª palavra da frase, OU
  //    - Primeira palavra capitalizada composta com hífen (ex.: "Coca-Cola") ou fora do vocabulário genérico.
  const sanitized = rawText
    .replace(/\(([^()]*)\)/g, ' $1 ')
    .replace(/[,;!?]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = sanitized.split(/\s+/).filter(Boolean);
  const brandParts: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!.replace(/^[^A-Za-zÀ-ÿ0-9]+|[^A-Za-zÀ-ÿ0-9&'-]+$/g, '');
    if (token.length < 2) continue;
    if (/^\d+(?:[.,]\d+)?(?:kg|g|ml|l|un|x)?$/i.test(token)) continue;
    if (/^\d+\s*[x×]\s*\d+/i.test(token)) continue;

    const norm = stripDiacritics(token).toLowerCase();
    const isCapitalized = /^[A-ZÀ-Ý][a-zà-ÿA-ZÀ-Ý0-9&'-]*$/.test(token);
    const isAllCapsAcronym = /^[A-ZÀ-Ý]{2,6}$/.test(token) && norm !== 'kg' && norm !== 'ml' && norm !== 'un' && norm !== 'ipa';
    const isHyphenProper = /^[A-ZÀ-Ý][a-zà-ÿ]+-[A-ZÀ-Ý][a-zà-ÿ]+$/.test(token);

    if (!isCapitalized && !isAllCapsAcronym && !isHyphenProper) {
      if (brandParts.length > 0) break;
      continue;
    }

    // Ignora substantivo genérico capitalizado na posição 0 (início da linha), exceto marca hifenizada/sigla não-genérica
    const isGeneric = GENERIC_NON_BRAND_TOKENS.has(norm);
    if (isGeneric) {
      if (brandParts.length > 0) break;
      continue;
    }

    // Se posição 0 é maiúscula e o restante da linha é todo Title Case / ALL CAPS, só aceita se não for genérico
    // e houver evidência estrutural (marca hifenizada ou token não-genérico acompanhado de outro token)
    if (i === 0 && !isHyphenProper) {
      const restHasLowercase = tokens.slice(1).some((t) => /^[a-zà-ÿ]/.test(t));
      if (!restHasLowercase && tokens.length === 1) {
        continue;
      }
    }

    brandParts.push(token);
    if (brandParts.length >= 2) break;
  }

  if (brandParts.length > 0) {
    return cleanSingleLineText(brandParts.join(' '), 48);
  }
  return null;
}

/**
 * Extrai slots estruturados retrocompatíveis para o contrato de `POST /api/parse-text-list`
 * (preparo da Onda 3 do Mobile): `intent_mode`, `brand_hint`, `variant_hint`,
 * `pack_multiplier` e `unit_measure`.
 */
export function extractStructuredListItemSlots(params: {
  rawText: string;
  term: string;
  hint: string | null;
  quantity: number;
  unit: ParseTextListUnit;
  llmSlots?: {
    intent_mode?: unknown;
    brand_hint?: unknown;
    variant_hint?: unknown;
    pack_multiplier?: unknown;
    unit_measure?: unknown;
  };
}): ParsedTextListStructuredSlots {
  const combinedText = [params.rawText, params.term, params.hint ?? ''].filter(Boolean).join(' ');

  // 1) pack_multiplier (ex.: "6x350ml", "pack com 6", "fardo 12", "c/ 6", "leve 3")
  let packMultiplier: number | null = null;
  const llmPack =
    typeof params.llmSlots?.pack_multiplier === 'number' &&
    Number.isFinite(params.llmSlots.pack_multiplier) &&
    params.llmSlots.pack_multiplier >= 2
      ? Math.min(200, Math.round(params.llmSlots.pack_multiplier))
      : null;
  if (llmPack !== null) {
    packMultiplier = llmPack;
  } else {
    const multiMeasure = combinedText.match(
      /\b(\d{1,3})\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*(ml|mls?|l|lts?|litros?|g|grs?|kg|un)\b/i,
    );
    const packKeyword = combinedText.match(
      /\b(?:pack|fardo|kit|caixa|cx|bandeja|c\/|com|leve)\s*(?:com|de)?\s*(\d{1,3})\b/i,
    );
    const multiRolos = combinedText.match(/\b(\d{1,2})\s*(?:rolos|latas|unidades|unids?)\b/i);
    const rawPackNum = multiMeasure?.[1] ?? packKeyword?.[1] ?? multiRolos?.[1] ?? null;
    if (rawPackNum) {
      const parsedPack = Number(rawPackNum);
      if (Number.isInteger(parsedPack) && parsedPack >= 2 && parsedPack <= 200) {
        packMultiplier = parsedPack;
      }
    }
  }

  // 2) unit_measure (ex.: "350ml", "1L", "500g", "2kg")
  let unitMeasure = normalizeOptionalSlotText(params.llmSlots?.unit_measure, 24);
  if (!unitMeasure) {
    const multiMeasure = combinedText.match(
      /\b\d{1,3}\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*(ml|mls?|l|lts?|litros?|g|grs?|kg|un)\b/i,
    );
    if (multiMeasure && multiMeasure[1] && multiMeasure[2]) {
      unitMeasure = normalizeUnitMeasureToken(multiMeasure[1], multiMeasure[2]);
    } else {
      const singleMeasure = combinedText.match(
        /\b(\d+(?:[.,]\d+)?)\s*(ml|mls?|mililitros?|l|lts?|litros?|g|grs?|gramas?|kg|kilos?|quilos?)\b/i,
      );
      if (singleMeasure && singleMeasure[1] && singleMeasure[2]) {
        unitMeasure = normalizeUnitMeasureToken(singleMeasure[1], singleMeasure[2]);
      } else if (params.unit === 'kg' && params.quantity > 0) {
        unitMeasure =
          params.quantity < 1
            ? `${Math.round(params.quantity * 1000)}g`
            : `${roundQuantity(params.quantity, 2)}kg`;
      } else if (params.unit === 'l' && params.quantity > 0) {
        unitMeasure =
          params.quantity < 1
            ? `${Math.round(params.quantity * 1000)}ml`
            : `${roundQuantity(params.quantity, 2)}L`;
      }
    }
  }

  // 3) variant_hint
  let variantHint = normalizeOptionalSlotText(params.llmSlots?.variant_hint, 60);
  if (!variantHint) {
    const matchedVariants: string[] = [];
    for (const entry of VARIANT_PHRASE_PATTERNS) {
      if (entry.pattern.test(combinedText)) {
        const alreadyCovered = matchedVariants.some(
          (v) => v.includes(entry.label) || entry.label.includes(v),
        );
        if (!alreadyCovered) {
          matchedVariants.push(entry.label);
        }
        if (matchedVariants.length >= 2) break;
      }
    }
    if (matchedVariants.length > 0) {
      variantHint = matchedVariants.join(' · ');
    }
  }

  // 4) brand_hint
  const brandHint =
    normalizeOptionalSlotText(params.llmSlots?.brand_hint, 48) ??
    extractBrandHintDeterministically(params.rawText, params.hint);

  // 5) intent_mode
  const rawLlmIntent =
    typeof params.llmSlots?.intent_mode === 'string'
      ? params.llmSlots.intent_mode.trim().toLowerCase()
      : '';
  const inferredSpecific = Boolean(
    brandHint || (variantHint && (unitMeasure || packMultiplier)),
  );
  const intentMode: ParseTextListIntentMode =
    rawLlmIntent === 'specific_product' || rawLlmIntent === 'generic_gondola'
      ? rawLlmIntent
      : inferredSpecific
        ? 'specific_product'
        : 'generic_gondola';

  return {
    intent_mode: intentMode,
    brand_hint: brandHint,
    variant_hint: variantHint,
    pack_multiplier: packMultiplier,
    unit_measure: unitMeasure,
  };
}

export function parseTextListDeterministic(
  rawText: string,
  whitelistNodes: ReadonlyArray<DiscoveryTaxonomyNode>,
  maxItems = DEFAULT_PARSE_TEXT_LIST_MAX_ITEMS,
): ParsedTextListItem[] {
  const limit = clampMaxItems(maxItems);
  const segments = splitRawTextIntoCandidateSegments(rawText);
  if (segments.length === 0) return [];

  const activeWhitelistByKey = new Map<string, DiscoveryTaxonomyNode>(
    whitelistNodes.map((n) => [n.product_type_key.trim().toLowerCase(), n]),
  );
  const classifier = getOrBuildDeterministicClassifier(whitelistNodes);

  const items: ParsedTextListItem[] = [];
  for (const segment of segments) {
    if (items.length >= limit) break;
    const parsed = parseSingleSegmentDeterministically(segment);
    if (!parsed) continue;

    const productTypeKey = anchorTermToTaxonomyDeterministically({
      term: parsed.term,
      hint: parsed.hint,
      rawText: parsed.rawText,
      unit: parsed.unit,
      quantity: parsed.quantity,
      activeWhitelistByKey,
      whitelistNodes,
      classifier,
    });

    const slots = extractStructuredListItemSlots({
      rawText: parsed.rawText,
      term: parsed.term,
      hint: parsed.hint,
      quantity: parsed.quantity,
      unit: parsed.unit,
    });

    items.push({
      rawText: parsed.rawText,
      term: parsed.term,
      quantity: parsed.quantity,
      unit: parsed.unit,
      hint: parsed.hint,
      product_type_key: productTypeKey,
      ...slots,
    });
  }

  return items;
}

// =============================================================================
// CAMADA LLM (GEMINI 3.5 FLASH-LITE VIA INTERACTIONS API + JSON SCHEMA ESTRITO)
// =============================================================================

function extractJsonText(rawText: string): string {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced && fenced[1]) return fenced[1].trim();
  return trimmed;
}

function extractUpstreamHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const typed = err as { status?: unknown; statusCode?: unknown; code?: unknown };
  for (const candidate of [typed.status, typed.statusCode, typed.code]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate < 600) {
      return candidate;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
  return match ? Number(match[1]) : null;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timeout de ${timeoutMs}ms excedido na chamada Gemini.`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runGeminiParseTextListModel(
  input: ParseTextListModelRunnerInput,
  options?: RunGeminiParseTextListOptions,
): Promise<ParseTextListRawModelOutput> {
  const apiKeyOverride = options?.apiKeyOverride?.trim();
  const baseEnv = options?.envSource ?? process.env;
  const effectiveEnv: NodeJS.ProcessEnv = apiKeyOverride
    ? { ...baseEnv, GEMINI_API_KEY: apiKeyOverride }
    : baseEnv;

  const executeGemini = options?.executeGemini ?? executeWithConfiguredGeminiClient;
  const recordTelemetry = options?.recordTelemetry ?? recordExternalApiCall;
  const timeoutMs = options?.timeoutMs ?? PARSE_TEXT_LIST_LLM_TIMEOUT_MS;
  const modelName = input.model?.trim() || CURATION_GEMINI_MODEL;
  const startedAt = Date.now();

  let rawOutputText = '';
  try {
    const execResult = await withTimeout(
      executeGemini(
        async (ai) => {
          const interaction = await ai.interactions.create({
            model: modelName,
            input: input.user_prompt,
            system_instruction: input.system_instruction,
            generation_config: {
              thinking_level: 'minimal',
            },
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: input.response_schema,
            },
            store: false,
          });
          return typeof interaction.output_text === 'string' ? interaction.output_text : '';
        },
        { envSource: effectiveEnv },
      ),
      timeoutMs,
    );

    if (!execResult.configured) {
      recordTelemetry({
        provider: 'gemini_ai',
        operation: 'parse_text_list',
        ok: false,
        httpStatus: 500,
        latencyMs: Date.now() - startedAt,
        errorCode: 'GEMINI_API_KEY_MISSING',
        errorMessage: 'Chave GEMINI_API_KEY não configurada no servidor.',
      });
      throw new Error('GEMINI_API_KEY_MISSING');
    }

    rawOutputText = execResult.value;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg !== 'GEMINI_API_KEY_MISSING') {
      const upstreamStatus = extractUpstreamHttpStatus(err);
      recordTelemetry({
        provider: 'gemini_ai',
        operation: 'parse_text_list',
        ok: false,
        httpStatus: upstreamStatus,
        latencyMs: Date.now() - startedAt,
        errorCode: 'GEMINI_UPSTREAM_ERROR',
        errorMessage: msg.slice(0, 300),
      });
      console.warn('[parseTextList] Falha upstream no Gemini (ativando fallback determinístico):', {
        model: modelName,
        http_status: upstreamStatus,
        message: msg.slice(0, 240),
      });
    }
    throw err;
  }

  if (!rawOutputText.trim()) {
    recordTelemetry({
      provider: 'gemini_ai',
      operation: 'parse_text_list',
      ok: false,
      httpStatus: 502,
      latencyMs: Date.now() - startedAt,
      errorCode: 'GEMINI_EMPTY_RESPONSE',
      errorMessage: 'O modelo Gemini retornou resposta vazia para /api/parse-text-list.',
    });
    throw new Error('GEMINI_EMPTY_RESPONSE');
  }

  try {
    const parsed = JSON.parse(extractJsonText(rawOutputText)) as unknown;
    const rec =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    if (!rec || !Array.isArray(rec.items)) {
      throw new Error('GEMINI_INVALID_SCHEMA');
    }
    recordTelemetry({
      provider: 'gemini_ai',
      operation: 'parse_text_list',
      ok: true,
      httpStatus: 200,
      latencyMs: Date.now() - startedAt,
    });
    return {
      items: rec.items as ParseTextListRawModelItem[],
    };
  } catch (err) {
    recordTelemetry({
      provider: 'gemini_ai',
      operation: 'parse_text_list',
      ok: false,
      httpStatus: 502,
      latencyMs: Date.now() - startedAt,
      errorCode: 'GEMINI_INVALID_JSON',
      errorMessage: 'A resposta do modelo Gemini não pôde ser interpretada como JSON válido.',
    });
    console.warn('[parseTextList] JSON inválido do Gemini (ativando fallback determinístico):', {
      model: modelName,
      sample: rawOutputText.slice(0, 180),
    });
    throw err;
  }
}

/**
 * Defesa determinística pós-IA:
 * - Normaliza `rawText`, `term`, `quantity`, `unit` (`g -> kg`, `ml -> l`, `kg|l|un`) e `hint`.
 * - Valida estritamente `product_type_key` contra a whitelist ativa da `product_taxonomy` (ZERO chave inventada).
 * - Quando o LLM retorna `product_type_key` vazio ou fora da whitelist, tenta ancoragem determinística
 *   com o mesmo motor (`resolveCanonicalTaxonomyKey` + `classifyStoreSkuDeterministicallyByTaxonomy`).
 */
export function sanitizeAndAnchorModelItems(
  rawItems: ReadonlyArray<ParseTextListRawModelItem>,
  whitelistNodes: ReadonlyArray<DiscoveryTaxonomyNode>,
  maxItems: number,
): ParsedTextListItem[] {
  const limit = clampMaxItems(maxItems);
  const activeWhitelistByKey = new Map<string, DiscoveryTaxonomyNode>(
    whitelistNodes.map((n) => [n.product_type_key.trim().toLowerCase(), n]),
  );
  const singleUnderscoreIndex = buildSingleUnderscoreIndex(whitelistNodes);
  const classifier = getOrBuildDeterministicClassifier(whitelistNodes);

  const sanitized: ParsedTextListItem[] = [];

  for (const rawItem of rawItems) {
    if (sanitized.length >= limit) break;
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;

    const termRaw = cleanSingleLineText(rawItem.term, 140);
    const rawTextRaw = cleanSingleLineText(rawItem.rawText, 200);
    const term = stripLeadingConnectors(termRaw || rawTextRaw);
    if (!term || term.length < 2) continue;

    const rawText = rawTextRaw || term;
    const { quantity, unit } = normalizeParsedQuantityAndUnit(rawItem.quantity, rawItem.unit);
    const hint = normalizeHint(rawItem.hint);

    // 1) Validação fechada da chave sugerida pelo LLM contra a whitelist ativa
    let productTypeKey = resolveKeyAgainstActiveWhitelist(
      rawItem.product_type_key,
      activeWhitelistByKey,
      whitelistNodes,
      singleUnderscoreIndex,
    );

    // 2) Resgate determinístico caso o modelo tenha deixado vazio ou devolvido chave fora da whitelist
    if (!productTypeKey) {
      productTypeKey = anchorTermToTaxonomyDeterministically({
        term,
        hint,
        rawText,
        unit,
        quantity,
        activeWhitelistByKey,
        whitelistNodes,
        classifier,
      });
    }

    const slots = extractStructuredListItemSlots({
      rawText,
      term,
      hint,
      quantity,
      unit,
      llmSlots: {
        intent_mode: rawItem.intent_mode,
        brand_hint: rawItem.brand_hint,
        variant_hint: rawItem.variant_hint,
        pack_multiplier: rawItem.pack_multiplier,
        unit_measure: rawItem.unit_measure,
      },
    });

    sanitized.push({
      rawText,
      term,
      quantity,
      unit,
      hint,
      product_type_key: productTypeKey,
      ...slots,
    });
  }

  return sanitized;
}

/**
 * Orquestrador server-side de `POST /api/parse-text-list` (mesmo padrão arquitetural de
 * `mobile_discovery_occasion`):
 * 1) Carrega a whitelist ativa e cotável da `product_taxonomy` (em cache) e o prompt `core_parse_text_list`.
 * 2) Executa `gemini-3.5-flash-lite` via Interactions API com JSON Schema estrito + `store: false`.
 * 3) Aplica defesa determinística pós-IA (conversão de unidades, whitelist estrita e resgate determinístico).
 * 4) Em qualquer indisponibilidade/erro/timeout do LLM ou resposta vazia, degrada automaticamente para o
 *    parser determinístico completo com ancoragem na `product_taxonomy` (`source: "fallback"`).
 */
export async function parseTextList(
  req: ParseTextListRequest,
  deps?: ParseTextListDeps,
): Promise<ParseTextListResponse> {
  const rawText = (req.rawText ?? '').trim().slice(0, MAX_PARSE_TEXT_LIST_RAW_CHARS);
  const maxItems = clampMaxItems(req.maxItems);

  if (!rawText) {
    return { source: 'fallback', items: [] };
  }

  const store = deps?.store ?? new FirestoreDiscoveryGraphStore();

  const [allActiveTaxonomyNodes, activePrompt] = await Promise.all([
    deps?.listTaxonomyNodes
      ? deps.listTaxonomyNodes()
      : listActiveDiscoveryTaxonomyNodes({ store }).then((r) => r.nodes),
    resolveActivePrompt('core_parse_text_list', { store: deps?.promptStore }),
  ]);

  const whitelistNodes = allActiveTaxonomyNodes.filter(
    (node) => !EXCLUDED_NON_QUOTABLE_TAXONOMY_KEYS.has(node.product_type_key.trim().toLowerCase()),
  );

  const whitelistText = buildCompactTaxonomyWhitelistText(whitelistNodes);
  const userPrompt = renderPromptTemplate(activePrompt.user_template, {
    raw_text: rawText,
    max_items: String(maxItems),
    taxonomy_whitelist: whitelistText || '(whitelist indisponível)',
  });

  const modelName = activePrompt.model || CURATION_GEMINI_MODEL;
  const runner: ParseTextListModelRunner =
    deps?.modelRunner ??
    ((input) =>
      runGeminiParseTextListModel(input, {
        apiKeyOverride: deps?.apiKey,
        envSource: deps?.envSource,
        timeoutMs: deps?.timeoutMs,
      }));

  try {
    const rawModelResult = await runner({
      model: modelName,
      temperature: CORE_PARSE_TEXT_LIST_TEMPERATURE,
      system_instruction: activePrompt.system_instruction,
      user_prompt: userPrompt,
      response_schema: CORE_PARSE_TEXT_LIST_RESPONSE_SCHEMA,
    });

    const llmItems = sanitizeAndAnchorModelItems(
      rawModelResult.items,
      whitelistNodes,
      maxItems,
    );

    if (llmItems.length > 0) {
      return {
        source: 'llm',
        items: llmItems,
      };
    }

    // Se o LLM devolveu 0 itens, verifica se o parser determinístico extrai itens reais do texto
    const fallbackItems = parseTextListDeterministic(rawText, whitelistNodes, maxItems);
    if (fallbackItems.length > 0) {
      return {
        source: 'fallback',
        items: fallbackItems,
      };
    }

    return {
      source: 'llm',
      items: [],
    };
  } catch {
    const fallbackItems = parseTextListDeterministic(rawText, whitelistNodes, maxItems);
    return {
      source: 'fallback',
      items: fallbackItems,
    };
  }
}
