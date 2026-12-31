import { ThinkingLevel, type Schema } from '@google/genai';
import {
  CURATION_GEMINI_MODEL,
  executeWithConfiguredGeminiClient,
} from '../engines/curationAiSuggester.ts';
import { recordExternalApiCall } from './apiTelemetryService.ts';
import { stripDiacritics } from '../engines/ingestion.ts';
import {
  buildCompactTaxonomyWhitelistText,
  DEFAULT_OCCASION_SKUS_PER_NETWORK,
  evaluateOccasionSkuCompatibility,
  FirestoreDiscoveryGraphStore,
  hydrateOccasionTaxonomyKeysFromStoreSkuIndex,
  isSkuCompatibleWithOccasionTaxonomyNode,
  listActiveDiscoveryTaxonomyNodes,
  listActiveStockTaxonomySummary,
  MAX_OCCASION_SKUS_PER_NETWORK,
  normalizeOccasionCulinaryFormClass,
  normalizeRetailerSlug,
  resolveCanonicalTaxonomyKey,
  resolveDiscoveryNodeCulinaryFormClass,
  selectOccasionCoverSku,
  type ActiveStockTaxonomySummary,
  type DiscoveryGraphStore,
  type DiscoveryTaxonomyNode,
  type HouseholdDiscoveryRestrictions,
  type HydratedOccasionSku,
  type OccasionContainsTag,
  type OccasionCoverSkuSelection,
  type OccasionSkuCompatibilityResult,
  type SupportedRetailerSlug,
} from './discoveryGraphService.ts';

export {
  evaluateOccasionSkuCompatibility,
  isSkuCompatibleWithOccasionTaxonomyNode,
  normalizeOccasionCulinaryFormClass,
  selectOccasionCoverSku,
  type OccasionCoverSkuSelection,
  type OccasionSkuCompatibilityResult,
};
import {
  MOBILE_DISCOVERY_OCCASION_RESPONSE_SCHEMA,
  MOBILE_DISCOVERY_OCCASION_TEMPERATURE,
  renderPromptTemplate,
  resolveActivePrompt,
  type PromptRegistryStore,
} from './promptRegistryService.ts';

export const MAX_OCCASION_SLOTS = 8;
export const MAX_OCCASION_SUBTITLE_WORDS = 10;
export const MAX_OCCASION_REASON_WORDS = 18;
export const MAX_OCCASION_OMITTED_NOTES = 12;
export const MAX_OCCASION_PROMPT_CONTEXT_CHARS = 4000;

export type OccasionUnit = 'kg' | 'l' | 'un';

export interface OccasionModelSlotItem {
  product_type_key: string;
  quantity: number;
  unit: OccasionUnit;
  subtitle: string;
  reason: string;
}

export interface OccasionModelSlot {
  slot_id: string;
  slot_title: string;
  items: OccasionModelSlotItem[];
}

export interface OccasionModelOutput {
  occasion_title: string;
  occasion_summary: string;
  slots: OccasionModelSlot[];
  omitted_notes: string[];
}

export interface OccasionModelRunnerInput {
  model: string;
  temperature: number;
  system_instruction: string;
  user_prompt: string;
  response_schema: Record<string, unknown>;
}

export type OccasionModelRunner = (
  input: OccasionModelRunnerInput,
) => Promise<OccasionModelOutput>;

export interface OccasionPlanRequest {
  occasionQuery: string;
  householdContext?: string | null;
  pantryContext?: string | null;
  householdRestrictions?: Partial<HouseholdDiscoveryRestrictions> | null;
  uid?: string | null;
  preferredEans?: ReadonlyArray<string>;
  networks?: ReadonlyArray<SupportedRetailerSlug>;
  excludeGtins?: ReadonlyArray<string>;
  excludeSkuIds?: ReadonlyArray<string>;
  nowDate?: Date;
  maxSkusPerNetwork?: number;
}

export interface HydratedOccasionSlotItem {
  product_type_key: string;
  product_type_label: string;
  culinary_form_class: string;
  quantity: number;
  default_qty: number;
  unit: OccasionUnit;
  subtitle: string;
  reason: string;
  reference_price: number;
  reference_price_cents: number;
  reference_store_slug: SupportedRetailerSlug;
  preview_image_url: string;
  packaging_label: string | null;
  contains_tags: OccasionContainsTag[];
  networks_with_stock: SupportedRetailerSlug[];
  raw_selected_count: number;
  skus: HydratedOccasionSku[];
}

export interface HydratedOccasionSlot {
  slot_id: string;
  slot_title: string;
  items: HydratedOccasionSlotItem[];
}

export interface OccasionPlanStats {
  whitelist_nodes_count: number;
  requested_keys_count: number;
  discarded_out_of_whitelist_keys: string[];
  pruned_empty_keys: string[];
  pruned_empty_slots_count: number;
  total_items: number;
  total_raw_skus_selected: number;
  total_hydrated_skus: number;
}

export interface OccasionPlanResponse {
  ok: true;
  model: string;
  prompt_version: number;
  occasion_title: string;
  occasion_summary: string;
  slots: HydratedOccasionSlot[];
  omitted_notes: string[];
  stats: OccasionPlanStats;
}

export interface GenerateOccasionPlanDeps {
  store?: DiscoveryGraphStore;
  promptStore?: PromptRegistryStore;
  listTaxonomyNodes?: () => Promise<DiscoveryTaxonomyNode[]>;
  listActiveStockSummary?: () => Promise<ActiveStockTaxonomySummary>;
  modelRunner?: OccasionModelRunner;
  apiKey?: string;
}

export class OccasionPlanUpstreamError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(code: string, message: string, statusCode = 502) {
    super(message);
    this.name = 'OccasionPlanUpstreamError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function sanitizeWordLimit(raw: unknown, maxWords: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const words = cleaned.split(' ');
  if (words.length <= maxWords) return cleaned;
  return words
    .slice(0, maxWords)
    .join(' ')
    .replace(/[,;:\-–—]+$/g, '')
    .trim();
}

export function normalizeOccasionUnit(raw: unknown): OccasionUnit {
  if (typeof raw !== 'string') return 'un';
  const norm = raw.trim().toLowerCase();
  if (norm === 'kg' || norm === 'kilo' || norm === 'kilos' || norm === 'quilo' || norm === 'quilos') {
    return 'kg';
  }
  if (norm === 'l' || norm === 'lt' || norm === 'litro' || norm === 'litros') {
    return 'l';
  }
  return 'un';
}

function normalizePositiveQuantity(raw: unknown, unit: OccasionUnit): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string'
        ? Number(raw.replace(',', '.').trim())
        : Number.NaN;
  if (!Number.isFinite(num) || num <= 0) return 1;
  if (unit === 'un') {
    return Math.max(1, Math.min(99, Math.round(num)));
  }
  return Math.max(0.1, Math.min(99, Math.round(num * 100) / 100));
}

function slugifySlotId(raw: string, index: number): string {
  const slug = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return slug || `slot_${index + 1}`;
}

function cleanRawOccasionModelKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let cleaned = raw.trim().replace(/^[`"'\s]+|[`"'\s]+$/g, '');
  if (!cleaned) return '';
  // Se o modelo copiar a linha completa da whitelist compacta (`key|label|form_class`), extrai a 1ª coluna
  const pipeIdx = cleaned.indexOf('|');
  if (pipeIdx > 0) {
    cleaned = cleaned.slice(0, pipeIdx).trim().replace(/^[`"'\s]+|[`"'\s]+$/g, '');
  }
  return cleaned.toLowerCase();
}

function normalizeOccasionKeyLooseFormat(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[\s\-/]+/g, '_')
    .replace(/_{3,}/g, '__')
    .replace(/^_+|_+$/g, '');
}

function resolveOccasionKeyAgainstActiveWhitelist(
  rawKey: string,
  activeWhitelistByKey: ReadonlyMap<string, DiscoveryTaxonomyNode>,
  whitelistNodes: ReadonlyArray<DiscoveryTaxonomyNode>,
  singleUnderscoreIndex: ReadonlyMap<string, string | null>,
): string | null {
  const cleaned = cleanRawOccasionModelKey(rawKey);
  if (!cleaned) return null;

  // 1) Match exato
  if (activeWhitelistByKey.has(cleaned)) {
    return cleaned;
  }

  // 2) Normalização leve de formato (acentos, hífens, espaços, underscores extras)
  const loose = normalizeOccasionKeyLooseFormat(cleaned);
  if (loose && activeWhitelistByKey.has(loose)) {
    return loose;
  }

  // 3) Divergência de separador simples (`grupo_produto` vs `grupo__produto`), apenas se único na whitelist
  const collapsed = loose.replace(/_{2,}/g, '_');
  if (collapsed) {
    const uniqueCollapsedMatch = singleUnderscoreIndex.get(collapsed);
    if (uniqueCollapsedMatch && activeWhitelistByKey.has(uniqueCollapsedMatch)) {
      return uniqueCollapsedMatch;
    }
  }

  // 4) Resolvedor canônico determinístico estritamente limitado aos nós DA WHITELIST ATIVA
  const canonical = resolveCanonicalTaxonomyKey(cleaned, whitelistNodes);
  if (
    canonical.resolved_product_type_key &&
    activeWhitelistByKey.has(canonical.resolved_product_type_key)
  ) {
    return canonical.resolved_product_type_key;
  }

  return null;
}

export function sanitizeOccasionModelOutput(
  raw: unknown,
  fallbackOccasionTitle = 'Sugestão para a ocasião',
): OccasionModelOutput {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const occasionTitle =
    sanitizeWordLimit(obj.occasion_title, 12) || sanitizeWordLimit(fallbackOccasionTitle, 12);
  const occasionSummary = sanitizeWordLimit(obj.occasion_summary, 32);

  const rawSlots = Array.isArray(obj.slots) ? obj.slots : [];
  const slots: OccasionModelSlot[] = [];
  const seenKeysAcrossSlots = new Set<string>();
  const seenSlotIds = new Set<string>();

  for (let i = 0; i < rawSlots.length && slots.length < MAX_OCCASION_SLOTS; i += 1) {
    const rawSlot = rawSlots[i];
    if (!rawSlot || typeof rawSlot !== 'object' || Array.isArray(rawSlot)) continue;
    const slotRec = rawSlot as Record<string, unknown>;
    const slotTitle =
      sanitizeWordLimit(slotRec.slot_title, 8) || `Seleção ${slots.length + 1}`;
    let slotId = slugifySlotId(
      typeof slotRec.slot_id === 'string' && slotRec.slot_id.trim()
        ? slotRec.slot_id
        : slotTitle,
      slots.length,
    );
    if (seenSlotIds.has(slotId)) {
      slotId = `${slotId}_${slots.length + 1}`;
    }
    seenSlotIds.add(slotId);

    const rawItems = Array.isArray(slotRec.items) ? slotRec.items : [];
    const items: OccasionModelSlotItem[] = [];

    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const itemRec = rawItem as Record<string, unknown>;
      const key = cleanRawOccasionModelKey(itemRec.product_type_key);
      if (!key || seenKeysAcrossSlots.has(key)) continue;

      const unit = normalizeOccasionUnit(itemRec.unit);
      const quantity = normalizePositiveQuantity(itemRec.quantity, unit);
      const subtitle = sanitizeWordLimit(itemRec.subtitle, MAX_OCCASION_SUBTITLE_WORDS);
      const reason = sanitizeWordLimit(itemRec.reason, MAX_OCCASION_REASON_WORDS);

      seenKeysAcrossSlots.add(key);
      items.push({
        product_type_key: key,
        quantity,
        unit,
        subtitle,
        reason,
      });
    }

    if (items.length > 0) {
      slots.push({
        slot_id: slotId,
        slot_title: slotTitle,
        items,
      });
    }
  }

  const rawOmitted = Array.isArray(obj.omitted_notes) ? obj.omitted_notes : [];
  const omittedNotes: string[] = [];
  const seenNotes = new Set<string>();
  for (const rawNote of rawOmitted) {
    const note = sanitizeWordLimit(rawNote, 24);
    if (!note) continue;
    const norm = note.toLowerCase();
    if (seenNotes.has(norm)) continue;
    seenNotes.add(norm);
    omittedNotes.push(note);
    if (omittedNotes.length >= MAX_OCCASION_OMITTED_NOTES) break;
  }

  return {
    occasion_title: occasionTitle,
    occasion_summary: occasionSummary,
    slots,
    omitted_notes: omittedNotes,
  };
}

function mergeHouseholdRestrictions(
  base: HouseholdDiscoveryRestrictions | undefined,
  override: Partial<HouseholdDiscoveryRestrictions> | null | undefined,
): HouseholdDiscoveryRestrictions | undefined {
  if (!base && !override) return undefined;
  const merged: HouseholdDiscoveryRestrictions = {
    strict_vegan: override?.strict_vegan ?? base?.strict_vegan ?? false,
    strict_vegetarian:
      override?.strict_vegetarian ??
      (override?.strict_vegan ? true : undefined) ??
      base?.strict_vegetarian ??
      false,
    strict_lactose_allergy:
      override?.strict_lactose_allergy ?? base?.strict_lactose_allergy ?? false,
    strict_celiac_gluten:
      override?.strict_celiac_gluten ?? base?.strict_celiac_gluten ?? false,
    strict_diabetic: override?.strict_diabetic ?? base?.strict_diabetic ?? false,
    no_alcohol: override?.no_alcohol ?? base?.no_alcohol ?? false,
    no_pets: override?.no_pets ?? base?.no_pets ?? false,
    no_babies: override?.no_babies ?? base?.no_babies ?? false,
  };
  if (merged.strict_vegan) {
    merged.strict_vegetarian = true;
  }
  return merged;
}

function summarizeRestrictionsForPrompt(
  restrictions: HouseholdDiscoveryRestrictions | undefined,
): string {
  if (!restrictions) return '';
  const active: string[] = [];
  if (restrictions.strict_vegan) active.push('casa estritamente vegana');
  else if (restrictions.strict_vegetarian) active.push('casa estritamente vegetariana');
  if (restrictions.strict_lactose_allergy) active.push('sem lactose');
  if (restrictions.strict_celiac_gluten) active.push('sem glúten (celíaco)');
  if (restrictions.strict_diabetic) active.push('sem açúcar adicionado (diabético)');
  if (restrictions.no_alcohol) active.push('sem bebidas alcoólicas');
  if (restrictions.no_pets) active.push('sem pets');
  if (restrictions.no_babies) active.push('sem bebês');
  return active.length > 0 ? `Restrições obrigatórias da casa: ${active.join(', ')}.` : '';
}

function extractJsonText(rawText: string): string {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced && fenced[1]) return fenced[1].trim();
  return trimmed;
}

function truncatePromptContext(raw: string, maxChars = MAX_OCCASION_PROMPT_CONTEXT_CHARS): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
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

export interface RunGeminiOccasionModelOptions {
  apiKeyOverride?: string;
  envSource?: NodeJS.ProcessEnv;
  executeGemini?: typeof executeWithConfiguredGeminiClient;
  recordTelemetry?: typeof recordExternalApiCall;
}

export async function runGeminiOccasionModel(
  input: OccasionModelRunnerInput,
  optionsOrApiKey?: string | RunGeminiOccasionModelOptions,
): Promise<OccasionModelOutput> {
  const options: RunGeminiOccasionModelOptions =
    typeof optionsOrApiKey === 'string'
      ? { apiKeyOverride: optionsOrApiKey }
      : (optionsOrApiKey ?? {});

  const apiKeyOverride = options.apiKeyOverride?.trim();
  const baseEnv = options.envSource ?? process.env;
  const effectiveEnv: NodeJS.ProcessEnv = apiKeyOverride
    ? { ...baseEnv, GEMINI_API_KEY: apiKeyOverride }
    : baseEnv;

  const executeGemini = options.executeGemini ?? executeWithConfiguredGeminiClient;
  const recordTelemetry = options.recordTelemetry ?? recordExternalApiCall;
  const modelName = input.model?.trim() || CURATION_GEMINI_MODEL;
  const startedAt = Date.now();

  let rawOutputText = '';
  try {
    const execResult = await executeGemini(
      async (ai) => {
        const response = await ai.models.generateContent({
          model: modelName,
          contents: input.user_prompt,
          config: {
            systemInstruction: input.system_instruction,
            temperature: input.temperature,
            responseMimeType: 'application/json',
            responseSchema: input.response_schema as Schema,
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
          },
        });
        return typeof response.text === 'string' ? response.text : '';
      },
      { envSource: effectiveEnv },
    );

    if (!execResult.configured) {
      recordTelemetry({
        provider: 'gemini_ai',
        operation: 'discovery_occasion_plan',
        ok: false,
        httpStatus: 500,
        latencyMs: Date.now() - startedAt,
        errorCode: 'GEMINI_API_KEY_MISSING',
        errorMessage: 'Chave GEMINI_API_KEY não configurada no servidor.',
      });
      throw new OccasionPlanUpstreamError(
        'GEMINI_API_KEY_MISSING',
        'Chave GEMINI_API_KEY não configurada no servidor para executar mobile_discovery_occasion.',
        500,
      );
    }

    rawOutputText = execResult.value;
  } catch (err) {
    if (err instanceof OccasionPlanUpstreamError) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    const upstreamStatus = extractUpstreamHttpStatus(err);
    recordTelemetry({
      provider: 'gemini_ai',
      operation: 'discovery_occasion_plan',
      ok: false,
      httpStatus: upstreamStatus,
      latencyMs: Date.now() - startedAt,
      errorCode: 'GEMINI_UPSTREAM_ERROR',
      errorMessage: msg.slice(0, 300),
    });
    console.error('[discoveryOccasionPlan] Falha upstream no Gemini:', {
      model: modelName,
      http_status: upstreamStatus,
      message: msg.slice(0, 300),
    });
    throw new OccasionPlanUpstreamError(
      'GEMINI_UPSTREAM_ERROR',
      `Falha ao consultar o modelo Gemini para ocasião: ${msg}`,
      502,
    );
  }

  if (!rawOutputText.trim()) {
    recordTelemetry({
      provider: 'gemini_ai',
      operation: 'discovery_occasion_plan',
      ok: false,
      httpStatus: 502,
      latencyMs: Date.now() - startedAt,
      errorCode: 'GEMINI_EMPTY_RESPONSE',
      errorMessage: 'O modelo Gemini retornou uma resposta vazia para a ocasião solicitada.',
    });
    console.error('[discoveryOccasionPlan] Resposta vazia do Gemini:', { model: modelName });
    throw new OccasionPlanUpstreamError(
      'GEMINI_EMPTY_RESPONSE',
      'O modelo Gemini retornou uma resposta vazia para a ocasião solicitada.',
      502,
    );
  }

  try {
    const parsed = JSON.parse(extractJsonText(rawOutputText)) as unknown;
    recordTelemetry({
      provider: 'gemini_ai',
      operation: 'discovery_occasion_plan',
      ok: true,
      httpStatus: 200,
      latencyMs: Date.now() - startedAt,
    });
    return sanitizeOccasionModelOutput(parsed);
  } catch {
    recordTelemetry({
      provider: 'gemini_ai',
      operation: 'discovery_occasion_plan',
      ok: false,
      httpStatus: 502,
      latencyMs: Date.now() - startedAt,
      errorCode: 'GEMINI_INVALID_JSON',
      errorMessage: 'A resposta do modelo Gemini não pôde ser interpretada como JSON válido.',
    });
    console.error('[discoveryOccasionPlan] JSON inválido retornado pelo Gemini:', {
      model: modelName,
      sample: rawOutputText.slice(0, 180),
    });
    throw new OccasionPlanUpstreamError(
      'GEMINI_INVALID_JSON',
      'A resposta do modelo Gemini não pôde ser interpretada como JSON válido.',
      502,
    );
  }
}

function hasActiveStockInNetworks(
  stats:
    | {
        sku_count: number;
        by_network?: Partial<Record<SupportedRetailerSlug, number>>;
        available_networks?: ReadonlyArray<SupportedRetailerSlug>;
      }
    | undefined,
  selectedNetworks: ReadonlyArray<SupportedRetailerSlug>,
): boolean {
  if (!stats || stats.sku_count <= 0) return false;
  if (selectedNetworks.length === 0) return true;
  if (stats.by_network) {
    return selectedNetworks.some((net) => (stats.by_network?.[net] ?? 0) > 0);
  }
  if (stats.available_networks && stats.available_networks.length > 0) {
    return selectedNetworks.some((net) => stats.available_networks!.includes(net));
  }
  return false;
}

async function resolveWhitelistWithActiveStock(
  taxonomyNodes: ReadonlyArray<DiscoveryTaxonomyNode>,
  store: DiscoveryGraphStore,
  deps?: GenerateOccasionPlanDeps,
  options?: {
    networks?: ReadonlyArray<SupportedRetailerSlug>;
    nowDate?: Date;
  },
): Promise<DiscoveryTaxonomyNode[]> {
  if (taxonomyNodes.length === 0) return [];
  const selectedNetworks = Array.from(
    new Set(
      (options?.networks ?? [])
        .map((n) => normalizeRetailerSlug(n))
        .filter((n): n is SupportedRetailerSlug => Boolean(n)),
    ),
  );

  if (deps?.listActiveStockSummary) {
    const summary = await deps.listActiveStockSummary();
    if (summary.by_key.size === 0) return [];
    return taxonomyNodes.filter((node) => {
      const stats = summary.by_key.get(node.product_type_key.trim().toLowerCase());
      return hasActiveStockInNetworks(stats, selectedNetworks);
    });
  }

  // Se um store customizado (ex.: InMemoryDiscoveryGraphStore em testes) foi injetado,
  // evita chamar o Firestore global em `listActiveStockTaxonomySummary` e deriva a whitelist
  // diretamente dos SKUs em estoque elegíveis desse store (respeitando as redes selecionadas).
  if (deps?.store && !(deps.store instanceof FirestoreDiscoveryGraphStore)) {
    if (!store.listInStockSkusByTaxonomyKeys) {
      return [...taxonomyNodes];
    }
    const allMap = new Map(
      taxonomyNodes.map((n) => [n.product_type_key.trim().toLowerCase(), n]),
    );
    const probe = await hydrateOccasionTaxonomyKeysFromStoreSkuIndex({
      productTypeKeys: taxonomyNodes.map((n) => n.product_type_key),
      activeWhitelistByKey: allMap,
      store,
      ...(selectedNetworks.length > 0 ? { networks: selectedNetworks } : {}),
      ...(options?.nowDate ? { nowDate: options.nowDate } : {}),
      maxSkusPerNetwork: 1,
    });
    return taxonomyNodes.filter((n) =>
      probe.nodes_by_key.has(n.product_type_key.trim().toLowerCase()),
    );
  }

  // Lê exclusivamente o resumo persistido/cacheado (`config/store_sku_active_stock_summary`), zero full scan.
  const summary = await listActiveStockTaxonomySummary();
  if (summary.by_key.size === 0) return [];
  return taxonomyNodes.filter((node) => {
    const stats = summary.by_key.get(node.product_type_key.trim().toLowerCase());
    return hasActiveStockInNetworks(stats, selectedNetworks);
  });
}

/**
 * Orquestrador server-side completo de **Descobertas — Ocasiões** (`mobile_discovery_occasion`):
 * 1) Constrói a whitelist compacta (`product_type_key|product_type_label|culinary_form_class`)
 *    filtrada pela interseção de `product_taxonomy` (`active !== false`) com `store_sku_index`
 *    (`in_stock === true`, preço > 0, foto HTTPS limpa).
 * 2) Executa o prompt ativo `mobile_discovery_occasion` em `gemini-3.5-flash-lite` com
 *    `temperature: 0` e JSON Schema estrito (`2..8` slots, `subtitle <= 10w`, `reason <= 18w`).
 * 3) Aplica defesa determinística pós-IA: limpa/resgata chaves com leve divergência estritamente
 *    contra a whitelist ativa, descarta chaves fora da whitelist, hidrata até `N = 6 × n` SKUs
 *    únicos por rede direto de `store_sku_index` em round-robin por preço, aplica restrições
 *    médicas e política estrita de preço + imagem, e poda chaves/slots vazios.
 */
export async function generateHydratedOccasionPlan(
  req: OccasionPlanRequest,
  deps?: GenerateOccasionPlanDeps,
): Promise<OccasionPlanResponse> {
  const occasionQuery = req.occasionQuery.trim();
  const store = deps?.store ?? new FirestoreDiscoveryGraphStore();
  const maxSkusPerNetwork = Math.max(
    1,
    Math.min(
      MAX_OCCASION_SKUS_PER_NETWORK,
      Math.floor(req.maxSkusPerNetwork ?? DEFAULT_OCCASION_SKUS_PER_NETWORK),
    ),
  );

  // 1) Carrega taxonomia ativa, perfil do usuário (quando houver uid) e prompt ativo em paralelo
  const [taxonomyNodes, userContext, activePrompt] = await Promise.all([
    deps?.listTaxonomyNodes
      ? deps.listTaxonomyNodes()
      : listActiveDiscoveryTaxonomyNodes({ store }).then((r) => r.nodes),
    req.uid
      ? store.getUserDiscoveryProfileContext(req.uid).catch(() => null)
      : Promise.resolve(null),
    resolveActivePrompt('mobile_discovery_occasion', { store: deps?.promptStore }),
  ]);

  // 2) Filtra whitelist para nós com estoque real hidratável nas redes do usuário (in_stock + preço>0 + foto HTTPS limpa)
  const selectedNetworks = Array.from(
    new Set(
      (req.networks ?? [])
        .map((n) => normalizeRetailerSlug(n))
        .filter((n): n is SupportedRetailerSlug => Boolean(n)),
    ),
  );
  const whitelistNodes = await resolveWhitelistWithActiveStock(taxonomyNodes, store, deps, {
    networks: selectedNetworks,
    nowDate: req.nowDate,
  });
  const activeWhitelistByKey = new Map<string, DiscoveryTaxonomyNode>(
    whitelistNodes.map((n) => [n.product_type_key.trim().toLowerCase(), n]),
  );

  const effectiveRestrictions = mergeHouseholdRestrictions(
    userContext?.household_restrictions,
    req.householdRestrictions,
  );
  const restrictionsLine = summarizeRestrictionsForPrompt(effectiveRestrictions);
  const householdParts = [
    req.householdContext?.trim() || '',
    restrictionsLine,
  ].filter(Boolean);
  const effectiveHouseholdContext =
    householdParts.length > 0
      ? truncatePromptContext(householdParts.join(' '))
      : 'Não informado.';
  const effectivePantryContext = req.pantryContext?.trim()
    ? truncatePromptContext(req.pantryContext)
    : 'Não informado.';

  if (whitelistNodes.length === 0) {
    return {
      ok: true,
      model: activePrompt.model || 'gemini-3.5-flash-lite',
      prompt_version: activePrompt.version,
      occasion_title: sanitizeWordLimit(occasionQuery, 12) || 'Sugestão para a ocasião',
      occasion_summary: '',
      slots: [],
      omitted_notes: ['Nenhum item com estoque ativo disponível no catálogo no momento.'],
      stats: {
        whitelist_nodes_count: 0,
        requested_keys_count: 0,
        discarded_out_of_whitelist_keys: [],
        pruned_empty_keys: [],
        pruned_empty_slots_count: 0,
        total_items: 0,
        total_raw_skus_selected: 0,
        total_hydrated_skus: 0,
      },
    };
  }

  // 3) Monta whitelist compacta e renderiza o prompt ativo
  const whitelistText = buildCompactTaxonomyWhitelistText(whitelistNodes);
  const userPrompt = renderPromptTemplate(activePrompt.user_template, {
    occasion_query: occasionQuery,
    household_context: effectiveHouseholdContext,
    pantry_context: effectivePantryContext,
    taxonomy_whitelist: whitelistText,
  });

  const modelName = activePrompt.model || 'gemini-3.5-flash-lite';
  const runner: OccasionModelRunner =
    deps?.modelRunner ?? ((input) => runGeminiOccasionModel(input, deps?.apiKey));

  const rawModelResult = await runner({
    model: modelName,
    temperature: MOBILE_DISCOVERY_OCCASION_TEMPERATURE,
    system_instruction: activePrompt.system_instruction,
    user_prompt: userPrompt,
    response_schema: MOBILE_DISCOVERY_OCCASION_RESPONSE_SCHEMA,
  });

  const sanitizedPlan = sanitizeOccasionModelOutput(rawModelResult, occasionQuery);

  // 4) Defesa determinística pós-IA: limpa/resgata chaves estritamente contra a whitelist ativa
  //    (sem jamais inventar chaves fora da whitelist) e deduplica chaves canônicas entre slots
  const singleUnderscoreIndex = new Map<string, string | null>();
  for (const node of whitelistNodes) {
    const canonicalKey = node.product_type_key.trim().toLowerCase();
    const collapsed = normalizeOccasionKeyLooseFormat(canonicalKey).replace(/_{2,}/g, '_');
    if (!collapsed) continue;
    if (!singleUnderscoreIndex.has(collapsed)) {
      singleUnderscoreIndex.set(collapsed, canonicalKey);
    } else if (singleUnderscoreIndex.get(collapsed) !== canonicalKey) {
      singleUnderscoreIndex.set(collapsed, null);
    }
  }

  const requestedKeys: string[] = [];
  const seenResolvedKeysAcrossSlots = new Set<string>();
  const resolvedSlots: OccasionModelSlot[] = [];

  for (const slot of sanitizedPlan.slots) {
    const resolvedItems: OccasionModelSlotItem[] = [];
    for (const item of slot.items) {
      const rescuedKey = resolveOccasionKeyAgainstActiveWhitelist(
        item.product_type_key,
        activeWhitelistByKey,
        whitelistNodes,
        singleUnderscoreIndex,
      );
      if (rescuedKey) {
        if (seenResolvedKeysAcrossSlots.has(rescuedKey)) continue;
        seenResolvedKeysAcrossSlots.add(rescuedKey);
        requestedKeys.push(rescuedKey);
        resolvedItems.push({
          ...item,
          product_type_key: rescuedKey,
        });
      } else {
        // Mantém chave não resolvida em requestedKeys para contabilização em discarded_out_of_whitelist_keys
        requestedKeys.push(item.product_type_key);
        resolvedItems.push(item);
      }
    }
    if (resolvedItems.length > 0) {
      resolvedSlots.push({
        ...slot,
        items: resolvedItems,
      });
    }
  }

  const globalPreferredEans = Array.from(
    new Set([
      ...(req.preferredEans ?? []),
      ...(userContext?.history_skus
        .filter((h) => !h.product_type_key && Boolean(h.ean))
        .map((h) => h.ean!) ?? []),
    ]),
  );

  const preferredEansByKey = new Map<string, string[]>();
  for (const historySku of userContext?.history_skus ?? []) {
    const key = historySku.product_type_key?.trim().toLowerCase();
    const ean = historySku.ean?.trim();
    if (!key || !ean) continue;
    const list = preferredEansByKey.get(key);
    if (list) {
      if (!list.includes(ean)) list.push(ean);
    } else {
      preferredEansByKey.set(key, [ean]);
    }
  }

  const hydration = await hydrateOccasionTaxonomyKeysFromStoreSkuIndex({
    productTypeKeys: requestedKeys,
    activeWhitelistByKey,
    store,
    restrictions: effectiveRestrictions,
    preferredEans: globalPreferredEans,
    preferredEansByKey,
    ...(selectedNetworks.length > 0 ? { networks: selectedNetworks } : {}),
    ...(req.excludeGtins && req.excludeGtins.length > 0 ? { excludeGtins: req.excludeGtins } : {}),
    ...(req.excludeSkuIds && req.excludeSkuIds.length > 0 ? { excludeSkuIds: req.excludeSkuIds } : {}),
    ...(req.nowDate ? { nowDate: req.nowDate } : {}),
    maxSkusPerNetwork,
  });

  // 5) Monta slots hidratados podando qualquer item sem SKUs elegíveis e qualquer slot vazio
  const hydratedSlots: HydratedOccasionSlot[] = [];
  let prunedEmptySlotsCount = 0;
  let totalItems = 0;

  for (const slot of resolvedSlots) {
    const hydratedItems: HydratedOccasionSlotItem[] = [];

    for (const item of slot.items) {
      const nodeResult = hydration.nodes_by_key.get(item.product_type_key);
      if (
        !nodeResult ||
        nodeResult.skus.length === 0 ||
        nodeResult.reference_price === null ||
        nodeResult.reference_price_cents === null ||
        nodeResult.reference_store_slug === null
      ) {
        continue;
      }

      const taxNode = nodeResult.taxonomy_node;
      const productTypeLabel =
        (taxNode.product_type_label && taxNode.product_type_label.trim()) ||
        taxNode.display_name;
      const culinaryFormClass = resolveDiscoveryNodeCulinaryFormClass(taxNode);

      const itemPreferredEans = [
        ...globalPreferredEans,
        ...(preferredEansByKey.get(item.product_type_key) ?? []),
      ];
      const coverSelection = selectOccasionCoverSku({
        skus: nodeResult.skus,
        preferredEans: itemPreferredEans,
        culinaryFormClass,
        taxonomyNode: taxNode,
      });
      const previewImageUrl = coverSelection.preview_image_url ?? nodeResult.preview_image_url;
      if (!previewImageUrl) {
        continue;
      }

      hydratedItems.push({
        product_type_key: item.product_type_key,
        product_type_label: productTypeLabel,
        culinary_form_class: culinaryFormClass,
        quantity: item.quantity,
        default_qty: item.quantity,
        unit: item.unit,
        subtitle: item.subtitle || productTypeLabel,
        reason: item.reason || `Selecionado para ${sanitizedPlan.occasion_title}`,
        reference_price: nodeResult.reference_price,
        reference_price_cents: nodeResult.reference_price_cents,
        reference_store_slug: nodeResult.reference_store_slug,
        preview_image_url: previewImageUrl,
        packaging_label: coverSelection.packaging_label ?? nodeResult.packaging_label,
        contains_tags: nodeResult.contains_tags,
        networks_with_stock: nodeResult.networks_with_stock,
        raw_selected_count: nodeResult.raw_selected_count,
        skus: nodeResult.skus,
      });
    }

    if (hydratedItems.length === 0) {
      prunedEmptySlotsCount += 1;
      continue;
    }

    totalItems += hydratedItems.length;
    hydratedSlots.push({
      slot_id: slot.slot_id,
      slot_title: slot.slot_title,
      items: hydratedItems,
    });
  }

  return {
    ok: true,
    model: modelName,
    prompt_version: activePrompt.version,
    occasion_title: sanitizedPlan.occasion_title,
    occasion_summary: sanitizedPlan.occasion_summary,
    slots: hydratedSlots,
    omitted_notes: sanitizedPlan.omitted_notes,
    stats: {
      whitelist_nodes_count: whitelistNodes.length,
      requested_keys_count: requestedKeys.length,
      discarded_out_of_whitelist_keys: hydration.discarded_out_of_whitelist_keys,
      pruned_empty_keys: hydration.pruned_empty_keys,
      pruned_empty_slots_count: prunedEmptySlotsCount,
      total_items: totalItems,
      total_raw_skus_selected: hydration.total_raw_skus_selected,
      total_hydrated_skus: hydration.total_hydrated_skus,
    },
  };
}
