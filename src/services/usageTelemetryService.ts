import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';

export type UsageEventCategory =
  | 'navigation'
  | 'funnel'
  | 'taxonomy'
  | 'quote'
  | 'discovery'
  | 'friction';

export type UsageDeviceType = 'mobile' | 'desktop' | 'unknown';

export interface UsageMetadataChip {
  key: string;
  label: string;
  value: string;
}

export interface UsageTimelineEvent {
  id: string;
  event_name: string;
  category: UsageEventCategory;
  timestamp_iso: string;
  timestamp_ms: number;
  time_brt: string;
  datetime_brt: string;
  delta_prev_sec: number | null;
  screen: string | null;
  human_label: string;
  is_friction: boolean;
  is_similar_search: boolean;
  is_recategorization: boolean;
  is_quote: boolean;
  metadata_chips: UsageMetadataChip[];
  batch_doc_id: string;
  raw: Record<string, unknown>;
}

export interface UsageSessionJourney {
  session_id: string;
  uid: string;
  device_type: UsageDeviceType;
  started_at: string;
  started_at_brt: string;
  ended_at: string;
  ended_at_brt: string;
  duration_sec: number;
  total_events: number;
  batches_count: number;
  screens_visited: string[];
  has_friction: boolean;
  friction_events_count: number;
  similar_searches_count: number;
  recategorizations_count: number;
  quotes_count: number;
  events: UsageTimelineEvent[];
}

export interface UsageTelemetrySummary {
  window_days: number;
  total_batches: number;
  total_sessions: number;
  total_events: number;
  unique_users: number;
  total_quotes: number;
  total_similar_searches: number;
  avg_similar_search_per_quote: number;
  total_recategorizations: number;
  sessions_with_friction: number;
  friction_rate_pct: number;
  latest_event_at: string | null;
  latest_event_at_brt: string | null;
  generated_at: string;
  sample_limit_reached: boolean;
}

export interface RawUsageBatchDocument {
  id: string;
  data: Record<string, unknown>;
}

export interface ListUsageBatchesOptions {
  days: number;
  uid?: string;
  maxDocs?: number;
}

export interface UsageTelemetryStore {
  listRecentBatches(options: ListUsageBatchesOptions): Promise<{
    docs: RawUsageBatchDocument[];
    limitReached: boolean;
  }>;
}

export const DEFAULT_USAGE_WINDOW_DAYS = 30;
export const USAGE_BATCH_TTL_DAYS = 30;
export const MAX_USAGE_WINDOW_DAYS = 90;
export const DEFAULT_USAGE_BATCH_READ_LIMIT = 400;
export const MAX_USAGE_BATCH_READ_LIMIT = 500;
export const USAGE_TELEMETRY_COLLECTION = 'usage_batches';

const BRT_TIME_ZONE = 'America/Sao_Paulo';

const SCREEN_LABEL_MAP: Record<string, string> = {
  home: 'Início',
  inicio: 'Início',
  buy: 'Comprar',
  comprar: 'Comprar',
  shop: 'Comprar',
  shopping: 'Comprar',
  list: 'Lista',
  lista: 'Lista',
  cart: 'Carrinho',
  carrinho: 'Carrinho',
  quote: 'Cotação',
  cotacao: 'Cotação',
  compare: 'Comparador',
  comparador: 'Comparador',
  pantry: 'Despensa',
  despensa: 'Despensa',
  house: 'Minha Casa',
  casa: 'Minha Casa',
  stock: 'Estoque',
  estoque: 'Estoque',
  discover: 'Descobertas',
  discovery: 'Descobertas',
  descobertas: 'Descobertas',
  explore: 'Descobertas',
  receipts: 'Notas Fiscais',
  notas: 'Notas Fiscais',
  cupons: 'Notas Fiscais',
  nfce: 'Notas Fiscais',
  scan: 'Leitor QR',
  profile: 'Perfil',
  perfil: 'Perfil',
  settings: 'Configurações',
  onboarding: 'Onboarding',
  household: 'Perfil da Casa',
};

const STORE_LABEL_MAP: Record<string, string> = {
  mambo: 'Mambo',
  pao_de_acucar: 'Pão de Açúcar',
  paodeacucar: 'Pão de Açúcar',
  pda: 'Pão de Açúcar',
  carrefour: 'Carrefour',
  st_marche: 'St. Marche',
  stmarche: 'St. Marche',
  marche: 'St. Marche',
  swift: 'Swift',
  oba: 'Oba Hortifruti',
  hirota: 'Hirota',
  sonda: 'Sonda',
  natural_da_terra: 'Natural da Terra',
  hortifruti: 'Hortifruti',
};

const FEEDBACK_ACTION_MAP: Record<string, string> = {
  agora_nao: 'agora não',
  ja_tenho: 'já tenho em casa',
  tenho_em_casa: 'já tenho em casa',
  nao_uso: 'não uso mais',
  nao_compro: 'não compro mais',
  comprei: 'já comprei',
  repor: 'quero repor',
  acabei_de_comprar: 'acabei de comprar',
  snooze: 'adiar lembrete',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

function readNumber(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val.trim().replace(',', '.'));
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function readBoolean(obj: Record<string, unknown>, keys: string[]): boolean | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const lower = val.trim().toLowerCase();
      if (lower === 'true') return true;
      if (lower === 'false') return false;
    }
  }
  return null;
}

function normalizeToken(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function parseFlexibleTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return null;
    // Epoch seconds (10 digits) vs epoch milliseconds (13 digits)
    return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num < 10_000_000_000 ? Math.round(num * 1000) : Math.round(num);
      }
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (isRecord(value)) {
    if (typeof value.toDate === 'function') {
      try {
        const d = (value.toDate as () => Date)();
        const ms = d.getTime();
        if (Number.isFinite(ms)) return ms;
      } catch {
        // ignore invalid timestamp object
      }
    }
    const sec =
      typeof value._seconds === 'number'
        ? value._seconds
        : typeof value.seconds === 'number'
          ? value.seconds
          : null;
    const nano =
      typeof value._nanoseconds === 'number'
        ? value._nanoseconds
        : typeof value.nanoseconds === 'number'
          ? value.nanoseconds
          : 0;
    if (sec !== null && Number.isFinite(sec)) {
      return Math.round(sec * 1000 + nano / 1_000_000);
    }
  }
  return null;
}

export function formatBrtTimeHms(timestampMs: number): string {
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return '—';
  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: BRT_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
  const second = parts.find((p) => p.type === 'second')?.value ?? '00';
  return `${hour}:${minute}:${second}`;
}

export function formatBrtDateTime(timestampMs: number): string {
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return '—';
  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: BRT_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const day = parts.find((p) => p.type === 'day')?.value ?? '00';
  const month = parts.find((p) => p.type === 'month')?.value ?? '00';
  const year = parts.find((p) => p.type === 'year')?.value ?? '00';
  const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
  const second = parts.find((p) => p.type === 'second')?.value ?? '00';
  return `${day}/${month}/${year} ${hour}:${minute}:${second}`;
}

export function detectDeviceType(
  ...sources: Array<Record<string, unknown> | undefined>
): UsageDeviceType {
  for (const source of sources) {
    if (!source) continue;
    const raw = readString(source, [
      'device_type',
      'deviceType',
      'device',
      'platform',
      'os',
      'client_type',
      'clientType',
      'user_agent',
      'userAgent',
    ]);
    if (raw) {
      const token = normalizeToken(raw);
      if (
        token.includes('mobile') ||
        token.includes('android') ||
        token.includes('ios') ||
        token.includes('iphone') ||
        token.includes('ipad') ||
        token.includes('pwa') ||
        token.includes('capacitor') ||
        token.includes('react-native')
      ) {
        return 'mobile';
      }
      if (
        token.includes('desktop') ||
        token.includes('macintosh') ||
        token.includes('windows') ||
        token.includes('x11') ||
        token.includes('linux') ||
        token === 'web'
      ) {
        return 'desktop';
      }
    }
    const viewportW = readNumber(source, ['viewport_width', 'viewportWidth', 'screen_width']);
    if (viewportW !== null && viewportW > 0) {
      return viewportW < 768 ? 'mobile' : 'desktop';
    }
  }
  return 'unknown';
}

function formatScreenName(rawScreen: string): string {
  const cleaned = rawScreen.replace(/^\/+/, '').split('?')[0] ?? rawScreen;
  const key = normalizeToken(cleaned).replace(/[\s-]+/g, '_');
  if (SCREEN_LABEL_MAP[key]) return SCREEN_LABEL_MAP[key];
  const lastSegment = key.split('/').filter(Boolean).pop() ?? key;
  if (SCREEN_LABEL_MAP[lastSegment]) return SCREEN_LABEL_MAP[lastSegment];
  return cleaned
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function formatStoreName(rawStore: string): string {
  const key = normalizeToken(rawStore).replace(/[\s.-]+/g, '_');
  if (STORE_LABEL_MAP[key]) return STORE_LABEL_MAP[key];
  return rawStore.trim();
}

function formatCurrencyBrl(value: number): string {
  return value.toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
    maximumFractionDigits: 2,
  });
}

function extractEventMetadata(rawEvent: Record<string, unknown>): Record<string, unknown> {
  const nested =
    (isRecord(rawEvent.metadata) ? rawEvent.metadata : null) ??
    (isRecord(rawEvent.props) ? rawEvent.props : null) ??
    (isRecord(rawEvent.properties) ? rawEvent.properties : null) ??
    (isRecord(rawEvent.payload) ? rawEvent.payload : null) ??
    (isRecord(rawEvent.data) ? rawEvent.data : null) ??
    {};
  return { ...rawEvent, ...nested };
}

export interface ClassifiedEventFlags {
  category: UsageEventCategory;
  is_friction: boolean;
  is_similar_search: boolean;
  is_recategorization: boolean;
  is_quote: boolean;
}

export function classifyUsageEvent(
  eventName: string,
  meta: Record<string, unknown>,
): ClassifiedEventFlags {
  const nameNorm = normalizeToken(eventName);
  const explicitCat = readString(meta, ['category', 'pillar', 'event_category', 'eventCategory']);
  const explicitCatNorm = explicitCat ? normalizeToken(explicitCat) : '';

  const errorMessage = readString(meta, [
    'error',
    'error_message',
    'errorMessage',
    'error_code',
    'errorCode',
    'failure_reason',
    'failureReason',
  ]);
  const statusStr = readString(meta, ['status', 'result', 'outcome']);
  const statusNorm = statusStr ? normalizeToken(statusStr) : '';
  const okFlag = readBoolean(meta, ['ok', 'success']);
  const explicitFriction = readBoolean(meta, ['has_friction', 'is_friction', 'friction']);
  const resultsCount = readNumber(meta, ['results_count', 'resultsCount', 'matches_count']);

  const isZeroResultSearch =
    resultsCount === 0 &&
    (nameNorm.includes('search') ||
      nameNorm.includes('busca') ||
      nameNorm.includes('similar') ||
      nameNorm.includes('quote') ||
      nameNorm.includes('cotac'));

  const is_friction = Boolean(
    explicitFriction === true ||
      explicitCatNorm === 'friction' ||
      explicitCatNorm === 'error' ||
      explicitCatNorm === 'atrito' ||
      errorMessage !== null ||
      okFlag === false ||
      statusNorm === 'error' ||
      statusNorm === 'failed' ||
      statusNorm === 'timeout' ||
      statusNorm === 'empty' ||
      isZeroResultSearch ||
      /(error|erro|fail|falha|crash|exception|timeout|friction|atrito|no_result|empty_result|zero_result|not_found|sem_resultado|unmatched|broken|abort|blocked)/.test(
        nameNorm,
      ),
  );

  const is_similar_search = Boolean(
    /(similar|substitu|swap_product|trocar_produto|buscar_similar|search_similar|alt_product|alternative_product|product_swap)/.test(
      nameNorm,
    ),
  );

  const is_recategorization = Boolean(
    /(recategor|reclassif|taxonomy_edit|taxonomy_fix|taxonomy_correct|change_category|edit_category|mudar_categoria|alterar_categoria|move_room|change_room|mudar_comodo|alterar_comodo|onde_guardamos|product_type_change|category_override)/.test(
      nameNorm,
    ),
  );

  const is_quote = Boolean(
    !is_similar_search &&
      !is_friction &&
      /(quote|cotac|cotar|compare_price|price_compare|comparar_preco|comparador|cart_quote|simulate_cart|orcamento|quote_basket|run_quote)/.test(
        nameNorm,
      ),
  );

  let category: UsageEventCategory = 'navigation';

  if (is_friction) {
    category = 'friction';
  } else if (
    explicitCatNorm === 'navigation' ||
    explicitCatNorm === 'funnel' ||
    explicitCatNorm === 'taxonomy' ||
    explicitCatNorm === 'quote' ||
    explicitCatNorm === 'discovery'
  ) {
    category = explicitCatNorm;
  } else if (
    is_recategorization ||
    /(taxonom|catego|comodo|room_change|product_type|shelf_move)/.test(nameNorm)
  ) {
    category = 'taxonomy';
  } else if (
    is_similar_search ||
    is_quote ||
    /(cart|carrinho|checkout|supermarket|mercado|store_select|rede|price|preco|oferta|promo|send_cart|enviar_carrinho)/.test(
      nameNorm,
    )
  ) {
    category = 'quote';
  } else if (
    /(discover|descobert|explore|interest|interesse|curadoria|inspira|suggest|recomenda|sponsor)/.test(
      nameNorm,
    )
  ) {
    category = 'discovery';
  } else if (
    /(funnel|list_|lista|one_click|1_click|build_list|montar_lista|onboarding|nfce|nfe|receipt|cupom|nota_fiscal|scan|qr_|import|feedback|agora_nao|ja_tenho|repor|add_item|remove_item|check_item|item_added|item_removed|purchase|compra)/.test(
      nameNorm,
    )
  ) {
    category = 'funnel';
  } else {
    category = 'navigation';
  }

  return {
    category,
    is_friction,
    is_similar_search,
    is_recategorization,
    is_quote,
  };
}

export function buildMetadataChips(meta: Record<string, unknown>): UsageMetadataChip[] {
  const chips: UsageMetadataChip[] = [];
  const push = (key: string, label: string, value: string | null) => {
    if (!value) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    if (chips.some((c) => c.key === key)) return;
    chips.push({ key, label, value: trimmed.length > 48 ? `${trimmed.slice(0, 45)}...` : trimmed });
  };

  const store = readString(meta, [
    'store',
    'store_name',
    'storeName',
    'network',
    'rede',
    'supermarket',
    'supermercado',
    'market',
  ]);
  if (store) push('store', 'Rede', formatStoreName(store));

  const itemsCount = readNumber(meta, [
    'items_count',
    'itemsCount',
    'item_count',
    'itemCount',
    'total_items',
    'totalItems',
    'count',
  ]);
  if (itemsCount !== null) push('items', 'Itens', `${Math.round(itemsCount)}`);

  const totalValue = readNumber(meta, [
    'total_value',
    'totalValue',
    'cart_total',
    'cartTotal',
    'valor_total',
    'amount',
    'price',
  ]);
  if (totalValue !== null && totalValue > 0) {
    push('value', 'Valor', formatCurrencyBrl(totalValue));
  }

  const query = readString(meta, ['query', 'search_query', 'searchQuery', 'term', 'busca']);
  if (query) push('query', 'Busca', query);

  const product = readString(meta, [
    'product_name',
    'productName',
    'item_name',
    'itemName',
    'product_type_key',
    'productTypeKey',
    'sku',
  ]);
  if (product) push('product', 'Item', product);

  const targetCat = readString(meta, [
    'new_category',
    'newCategory',
    'target_category',
    'targetCategory',
    'new_room',
    'newRoom',
    'comodo',
    'onde_guardamos_efetivo',
    'categoria_macro',
  ]);
  if (targetCat) push('category', 'Destino', targetCat);

  const resultsCount = readNumber(meta, ['results_count', 'resultsCount', 'matches_count']);
  if (resultsCount !== null) push('results', 'Resultados', `${Math.round(resultsCount)}`);

  const errorText = readString(meta, [
    'error_message',
    'errorMessage',
    'error_code',
    'errorCode',
    'error',
    'failure_reason',
  ]);
  if (errorText) push('error', 'Erro', errorText);

  return chips.slice(0, 5);
}

export function humanizeUsageEvent(
  eventName: string,
  meta: Record<string, unknown>,
  flags: ClassifiedEventFlags,
): string {
  const explicitLabel = readString(meta, ['human_label', 'label_pt', 'description_pt']);
  if (explicitLabel) return explicitLabel;

  const nameNorm = normalizeToken(eventName);
  const screenRaw = readString(meta, [
    'screen',
    'screen_name',
    'screenName',
    'tab',
    'tab_name',
    'tabName',
    'page',
    'route',
    'view',
  ]);
  const storeRaw = readString(meta, [
    'store',
    'store_name',
    'storeName',
    'network',
    'rede',
    'supermarket',
    'supermercado',
    'market',
  ]);
  const store = storeRaw ? formatStoreName(storeRaw) : null;
  const itemsCount = readNumber(meta, [
    'items_count',
    'itemsCount',
    'item_count',
    'itemCount',
    'total_items',
    'totalItems',
    'count',
  ]);
  const product = readString(meta, [
    'product_name',
    'productName',
    'item_name',
    'itemName',
    'product_type_label',
    'product_type_key',
  ]);
  const targetDest = readString(meta, [
    'new_room',
    'newRoom',
    'new_category',
    'newCategory',
    'target_category',
    'targetCategory',
    'comodo',
    'categoria_macro',
  ]);
  const errorMsg = readString(meta, [
    'error_message',
    'errorMessage',
    'failure_reason',
    'error',
    'error_code',
  ]);

  if (flags.is_friction) {
    const context = store ? ` (${store})` : screenRaw ? ` em ${formatScreenName(screenRaw)}` : '';
    if (errorMsg) {
      const compactErr = errorMsg.length > 72 ? `${errorMsg.slice(0, 69)}...` : errorMsg;
      return `Atrito${context}: ${compactErr}`;
    }
    const resultsCount = readNumber(meta, ['results_count', 'resultsCount']);
    if (resultsCount === 0) {
      return `Busca sem resultados${context}`;
    }
    return `Atrito registrado${context}: ${eventName.replace(/[_-]+/g, ' ')}`;
  }

  if (flags.is_similar_search) {
    const targetStore = store ? ` no ${store}` : '';
    const itemHint = product ? ` para ${product}` : '';
    return `Buscou similar${targetStore}${itemHint}`;
  }

  if (flags.is_recategorization) {
    const itemHint = product ? ` (${product})` : '';
    const destHint = targetDest ? ` → ${targetDest}` : '';
    return `Recategorizou item${itemHint}${destHint}`;
  }

  if (/(send_cart|cart_sent|enviar_carrinho|checkout_redirect|checkout_start|open_store_cart)/.test(nameNorm)) {
    const targetStore = store ? ` no ${store}` : '';
    const countHint = itemsCount !== null ? ` (${Math.round(itemsCount)} itens)` : '';
    return `Enviou carrinho${targetStore}${countHint}`;
  }

  if (flags.is_quote) {
    const countHint = itemsCount !== null ? ` (${Math.round(itemsCount)} itens)` : '';
    if (/(complete|done|result|concluid|finish)/.test(nameNorm)) {
      return store
        ? `Cotação concluída — destaque ${store}${countHint}`
        : `Cotação concluída nas redes${countHint}`;
    }
    return store
      ? `Cotou cesta no ${store}${countHint}`
      : `Iniciou cotação nas redes${countHint}`;
  }

  if (/(one_click|1_click|build_list|montar_lista|generate_list|list_created|lista_gerada)/.test(nameNorm)) {
    const countHint = itemsCount !== null ? ` (${Math.round(itemsCount)} itens)` : '';
    return `Montou lista em 1 clique${countHint}`;
  }

  if (/(feedback|agora_nao|ja_tenho|nao_uso|snooze)/.test(nameNorm)) {
    const rawAction = readString(meta, ['action', 'feedback', 'feedback_action']) ?? eventName;
    const actionNorm = normalizeToken(rawAction).replace(/^feedback_/, '');
    const mapped = FEEDBACK_ACTION_MAP[actionNorm] ?? actionNorm.replace(/[_-]+/g, ' ');
    return product ? `Feedback "${mapped}" em ${product}` : `Registrou feedback: ${mapped}`;
  }

  if (/(nfce|nfe|receipt|cupom|nota_fiscal|qr_scan|scan_qr)/.test(nameNorm)) {
    return store ? `Importou nota fiscal (${store})` : 'Importou cupom fiscal (NFC-e)';
  }

  if (flags.category === 'discovery') {
    const interest = readString(meta, ['interest', 'interest_id', 'category_name', 'theme']);
    if (/(add|adicion|cart|list)/.test(nameNorm)) {
      return product
        ? `Adicionou de Descobertas: ${product}`
        : 'Adicionou item de Descobertas à lista';
    }
    if (/(dismiss|skip|ignorar|hide)/.test(nameNorm)) {
      return product ? `Dispensou sugestão: ${product}` : 'Dispensou sugestão de Descobertas';
    }
    return interest
      ? `Explorou Descobertas (${interest.replace(/[_-]+/g, ' ')})`
      : 'Interagiu com Descobertas';
  }

  if (/(screen_view|page_view|tab_open|tab_change|tab_click|navigate|route_change|open_tab|view_screen)/.test(nameNorm)) {
    if (screenRaw) {
      return `Abriu aba ${formatScreenName(screenRaw)}`;
    }
    return 'Navegou entre telas';
  }

  if (/(app_open|session_start|app_launch|cold_start)/.test(nameNorm)) {
    return 'Abriu o aplicativo Recompra';
  }

  if (/(session_end|app_background|app_close)/.test(nameNorm)) {
    return 'Encerrou ou minimizou o aplicativo';
  }

  if (/(onboarding)/.test(nameNorm)) {
    if (/(complete|finish|concluid)/.test(nameNorm)) {
      return 'Concluiu onboarding da casa';
    }
    return 'Avançou no onboarding';
  }

  if (/(add_item|item_added|adicionar_item)/.test(nameNorm)) {
    return product ? `Adicionou ${product} à lista` : 'Adicionou item à lista';
  }

  if (/(remove_item|item_removed|remover_item)/.test(nameNorm)) {
    return product ? `Removeu ${product} da lista` : 'Removeu item da lista';
  }

  const fallback = eventName
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .trim();
  const pretty = fallback.length > 0 ? fallback[0]!.toUpperCase() + fallback.slice(1) : 'Evento registrado';
  if (store) return `${pretty} (${store})`;
  if (itemsCount !== null) return `${pretty} (${Math.round(itemsCount)} itens)`;
  return pretty;
}

interface ExtractedRawEvent {
  uid: string;
  session_id: string;
  device_type: UsageDeviceType;
  batch_doc_id: string;
  event_id: string | null;
  event_name: string;
  timestamp_ms: number;
  screen: string | null;
  meta: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export function extractEventsFromBatchDoc(doc: RawUsageBatchDocument): ExtractedRawEvent[] {
  const data = doc.data;
  const batchUid = readString(data, ['uid', 'userId', 'user_id']) ?? 'unknown';
  const batchSessionId =
    readString(data, ['session_id', 'sessionId', 'session']) ?? `batch_${doc.id}`;
  const batchDevice = detectDeviceType(data);
  const batchTimestampMs =
    parseFlexibleTimestampMs(data.sent_at) ??
    parseFlexibleTimestampMs(data.flushed_at) ??
    parseFlexibleTimestampMs(data.flushedAt) ??
    parseFlexibleTimestampMs(data.created_at) ??
    parseFlexibleTimestampMs(data.createdAt) ??
    parseFlexibleTimestampMs(data.timestamp) ??
    parseFlexibleTimestampMs(data.updated_at) ??
    parseFlexibleTimestampMs(data.updatedAt);

  const rawArray = Array.isArray(data.events)
    ? data.events
    : Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.batch)
        ? data.batch
        : Array.isArray(data.telemetry_events)
          ? data.telemetry_events
          : null;

  const eventEntries: Record<string, unknown>[] = [];
  if (rawArray) {
    for (const item of rawArray) {
      if (isRecord(item)) eventEntries.push(item);
    }
  } else if (readString(data, ['event', 'event_name', 'eventName', 'name', 'type', 'action'])) {
    eventEntries.push(data);
  }

  const extracted: ExtractedRawEvent[] = [];

  for (let idx = 0; idx < eventEntries.length; idx++) {
    const rawEvent = eventEntries[idx]!;
    const meta = extractEventMetadata(rawEvent);
    const uid = readString(meta, ['uid', 'userId', 'user_id']) ?? batchUid;
    const session_id =
      readString(meta, ['session_id', 'sessionId', 'session']) ?? batchSessionId;
    const event_name =
      readString(rawEvent, ['event', 'event_name', 'eventName', 'name', 'type', 'action']) ??
      readString(meta, ['event', 'event_name', 'name', 'type']) ??
      'unknown_event';

    const eventTsMs =
      parseFlexibleTimestampMs(rawEvent.timestamp) ??
      parseFlexibleTimestampMs(rawEvent.ts) ??
      parseFlexibleTimestampMs(rawEvent.occurred_at) ??
      parseFlexibleTimestampMs(rawEvent.occurredAt) ??
      parseFlexibleTimestampMs(rawEvent.created_at) ??
      parseFlexibleTimestampMs(rawEvent.createdAt) ??
      parseFlexibleTimestampMs(rawEvent.at) ??
      parseFlexibleTimestampMs(meta.timestamp) ??
      (batchTimestampMs !== null ? batchTimestampMs + idx : null);

    if (eventTsMs === null) continue;

    const screenRaw = readString(meta, [
      'screen',
      'screen_name',
      'screenName',
      'tab',
      'tab_name',
      'tabName',
      'page',
      'route',
    ]);
    const device_type =
      detectDeviceType(rawEvent, meta) !== 'unknown'
        ? detectDeviceType(rawEvent, meta)
        : batchDevice;
    const event_id = readString(rawEvent, ['event_id', 'eventId', 'id']);

    extracted.push({
      uid,
      session_id,
      device_type,
      batch_doc_id: doc.id,
      event_id,
      event_name,
      timestamp_ms: eventTsMs,
      screen: screenRaw ? formatScreenName(screenRaw) : null,
      meta,
      raw: rawEvent,
    });
  }

  return extracted;
}

export interface GroupUsageBatchesOptions {
  uidFilter?: string;
  windowDays?: number;
  nowMs?: number;
}

export function groupUsageBatchesIntoSessions(
  docs: RawUsageBatchDocument[],
  options?: GroupUsageBatchesOptions,
): UsageSessionJourney[] {
  const nowMs = options?.nowMs ?? Date.now();
  const windowDays = options?.windowDays ?? DEFAULT_USAGE_WINDOW_DAYS;
  const cutoffMs = nowMs - windowDays * 24 * 60 * 60 * 1000;
  const uidFilter = options?.uidFilter?.trim() || null;

  const grouped = new Map<
    string,
    {
      uid: string;
      session_id: string;
      device_type: UsageDeviceType;
      batchIds: Set<string>;
      rawEvents: ExtractedRawEvent[];
    }
  >();

  for (const doc of docs) {
    const events = extractEventsFromBatchDoc(doc);
    for (const ev of events) {
      if (uidFilter && ev.uid !== uidFilter) continue;
      if (ev.timestamp_ms < cutoffMs) continue;

      const groupKey = `${ev.uid}::${ev.session_id}`;
      let bucket = grouped.get(groupKey);
      if (!bucket) {
        bucket = {
          uid: ev.uid,
          session_id: ev.session_id,
          device_type: ev.device_type,
          batchIds: new Set<string>(),
          rawEvents: [],
        };
        grouped.set(groupKey, bucket);
      }
      if (bucket.device_type === 'unknown' && ev.device_type !== 'unknown') {
        bucket.device_type = ev.device_type;
      }
      bucket.batchIds.add(ev.batch_doc_id);
      bucket.rawEvents.push(ev);
    }
  }

  const sessions: UsageSessionJourney[] = [];

  for (const bucket of grouped.values()) {
    // Sort chronologically ascending; tie-break by event_name & batch_doc_id for deterministic ordering
    bucket.rawEvents.sort((a, b) => {
      if (a.timestamp_ms !== b.timestamp_ms) return a.timestamp_ms - b.timestamp_ms;
      if (a.event_name !== b.event_name) return a.event_name.localeCompare(b.event_name);
      return a.batch_doc_id.localeCompare(b.batch_doc_id);
    });

    // Deduplicate re-flushed identical events inside the same session
    const seenKeys = new Set<string>();
    const deduped: ExtractedRawEvent[] = [];
    for (const ev of bucket.rawEvents) {
      const dedupKey = ev.event_id
        ? `id:${ev.event_id}`
        : `sig:${ev.timestamp_ms}|${ev.event_name}|${ev.screen ?? ''}`;
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      deduped.push(ev);
    }

    if (deduped.length === 0) continue;

    const screensVisited: string[] = [];
    const seenScreens = new Set<string>();
    let frictionCount = 0;
    let similarSearchesCount = 0;
    let recategorizationsCount = 0;
    let quotesCount = 0;

    const timelineEvents: UsageTimelineEvent[] = deduped.map((ev, index) => {
      const prevTs = index > 0 ? deduped[index - 1]!.timestamp_ms : null;
      const delta_prev_sec =
        prevTs !== null ? Math.max(0, Math.round((ev.timestamp_ms - prevTs) / 1000)) : null;

      const flags = classifyUsageEvent(ev.event_name, ev.meta);
      const human_label = humanizeUsageEvent(ev.event_name, ev.meta, flags);
      const metadata_chips = buildMetadataChips(ev.meta);

      if (ev.screen && !seenScreens.has(ev.screen)) {
        seenScreens.add(ev.screen);
        screensVisited.push(ev.screen);
      }
      if (flags.is_friction) frictionCount += 1;
      if (flags.is_similar_search) similarSearchesCount += 1;
      if (flags.is_recategorization) recategorizationsCount += 1;
      if (flags.is_quote) quotesCount += 1;

      return {
        id: ev.event_id ?? `${ev.batch_doc_id}_${index}`,
        event_name: ev.event_name,
        category: flags.category,
        timestamp_iso: new Date(ev.timestamp_ms).toISOString(),
        timestamp_ms: ev.timestamp_ms,
        time_brt: formatBrtTimeHms(ev.timestamp_ms),
        datetime_brt: formatBrtDateTime(ev.timestamp_ms),
        delta_prev_sec,
        screen: ev.screen,
        human_label,
        is_friction: flags.is_friction,
        is_similar_search: flags.is_similar_search,
        is_recategorization: flags.is_recategorization,
        is_quote: flags.is_quote,
        metadata_chips,
        batch_doc_id: ev.batch_doc_id,
        raw: ev.raw,
      };
    });

    const first = timelineEvents[0]!;
    const last = timelineEvents[timelineEvents.length - 1]!;
    const duration_sec = Math.max(0, Math.round((last.timestamp_ms - first.timestamp_ms) / 1000));

    sessions.push({
      session_id: bucket.session_id,
      uid: bucket.uid,
      device_type: bucket.device_type,
      started_at: first.timestamp_iso,
      started_at_brt: first.datetime_brt,
      ended_at: last.timestamp_iso,
      ended_at_brt: last.datetime_brt,
      duration_sec,
      total_events: timelineEvents.length,
      batches_count: bucket.batchIds.size,
      screens_visited: screensVisited,
      has_friction: frictionCount > 0,
      friction_events_count: frictionCount,
      similar_searches_count: similarSearchesCount,
      recategorizations_count: recategorizationsCount,
      quotes_count: quotesCount,
      events: timelineEvents,
    });
  }

  // Order sessions newest first (by ended_at desc, then started_at desc)
  sessions.sort((a, b) => {
    const endDiff = Date.parse(b.ended_at) - Date.parse(a.ended_at);
    if (endDiff !== 0) return endDiff;
    return Date.parse(b.started_at) - Date.parse(a.started_at);
  });

  return sessions;
}

export function buildUsageTelemetrySummary(
  sessions: UsageSessionJourney[],
  params: {
    windowDays: number;
    totalBatches: number;
    sampleLimitReached: boolean;
    nowMs?: number;
  },
): UsageTelemetrySummary {
  const nowMs = params.nowMs ?? Date.now();
  const uniqueUsers = new Set<string>();
  let totalEvents = 0;
  let totalQuotes = 0;
  let totalSimilarSearches = 0;
  let totalRecategorizations = 0;
  let sessionsWithFriction = 0;
  let latestMs: number | null = null;

  for (const s of sessions) {
    if (s.uid && s.uid !== 'unknown') uniqueUsers.add(s.uid);
    totalEvents += s.total_events;
    totalQuotes += s.quotes_count;
    totalSimilarSearches += s.similar_searches_count;
    totalRecategorizations += s.recategorizations_count;
    if (s.has_friction) sessionsWithFriction += 1;
    const endedMs = Date.parse(s.ended_at);
    if (Number.isFinite(endedMs) && (latestMs === null || endedMs > latestMs)) {
      latestMs = endedMs;
    }
  }

  const avgSimilarPerQuote =
    totalQuotes > 0 ? Math.round((totalSimilarSearches / totalQuotes) * 100) / 100 : 0;
  const frictionRatePct =
    sessions.length > 0 ? Math.round((sessionsWithFriction / sessions.length) * 1000) / 10 : 0;

  return {
    window_days: params.windowDays,
    total_batches: params.totalBatches,
    total_sessions: sessions.length,
    total_events: totalEvents,
    unique_users: uniqueUsers.size,
    total_quotes: totalQuotes,
    total_similar_searches: totalSimilarSearches,
    avg_similar_search_per_quote: avgSimilarPerQuote,
    total_recategorizations: totalRecategorizations,
    sessions_with_friction: sessionsWithFriction,
    friction_rate_pct: frictionRatePct,
    latest_event_at: latestMs !== null ? new Date(latestMs).toISOString() : null,
    latest_event_at_brt: latestMs !== null ? formatBrtDateTime(latestMs) : null,
    generated_at: new Date(nowMs).toISOString(),
    sample_limit_reached: params.sampleLimitReached,
  };
}

export function createFirestoreUsageTelemetryStore(dbOverride?: Firestore): UsageTelemetryStore {
  return {
    async listRecentBatches(options: ListUsageBatchesOptions) {
      const db = dbOverride ?? getDb();
      const maxDocs = Math.max(
        1,
        Math.min(MAX_USAGE_BATCH_READ_LIMIT, options.maxDocs ?? DEFAULT_USAGE_BATCH_READ_LIMIT),
      );
      const col = db.collection(USAGE_TELEMETRY_COLLECTION);

      if (options.uid) {
        const uid = options.uid.trim();
        const byUidSnap = await col.where('uid', '==', uid).limit(maxDocs).get();
        if (byUidSnap.docs.length > 0) {
          return {
            docs: byUidSnap.docs.map((doc) => ({
              id: doc.id,
              data: (doc.data() as Record<string, unknown> | undefined) ?? {},
            })),
            limitReached: byUidSnap.docs.length >= maxDocs,
          };
        }

        // Secondary fallback if mobile clients wrote `userId` instead of `uid`
        const byUserIdSnap = await col.where('userId', '==', uid).limit(maxDocs).get();
        return {
          docs: byUserIdSnap.docs.map((doc) => ({
            id: doc.id,
            data: (doc.data() as Record<string, unknown> | undefined) ?? {},
          })),
          limitReached: byUserIdSnap.docs.length >= maxDocs,
        };
      }

      // Global recent batches: try ordered reads by common timestamp fields, fallback to bounded scan
      const candidateOrderFields = ['created_at', 'sent_at', 'flushed_at', 'timestamp'];
      for (const field of candidateOrderFields) {
        try {
          const snap = await col.orderBy(field, 'desc').limit(maxDocs).get();
          if (snap.docs.length > 0) {
            return {
              docs: snap.docs.map((doc) => ({
                id: doc.id,
                data: (doc.data() as Record<string, unknown> | undefined) ?? {},
              })),
              limitReached: snap.docs.length >= maxDocs,
            };
          }
        } catch {
          // Field index unavailable or mixed types; try next strategy
        }
      }

      const fallbackSnap = await col.limit(maxDocs).get();
      return {
        docs: fallbackSnap.docs.map((doc) => ({
          id: doc.id,
          data: (doc.data() as Record<string, unknown> | undefined) ?? {},
        })),
        limitReached: fallbackSnap.docs.length >= maxDocs,
      };
    },
  };
}

export function createInMemoryUsageTelemetryStore(
  initialDocs: RawUsageBatchDocument[],
): UsageTelemetryStore {
  return {
    async listRecentBatches(options: ListUsageBatchesOptions) {
      const maxDocs = Math.max(
        1,
        Math.min(MAX_USAGE_BATCH_READ_LIMIT, options.maxDocs ?? DEFAULT_USAGE_BATCH_READ_LIMIT),
      );
      const filtered = options.uid
        ? initialDocs.filter((doc) => {
            const docUid = readString(doc.data, ['uid', 'userId', 'user_id']);
            if (docUid === options.uid) return true;
            const evs = extractEventsFromBatchDoc(doc);
            return evs.some((ev) => ev.uid === options.uid);
          })
        : initialDocs;
      return {
        docs: filtered.slice(0, maxDocs),
        limitReached: filtered.length > maxDocs,
      };
    },
  };
}

export function computeUsageBatchExpiresAtIso(
  baseTimeMs: number,
  ttlDays: number = USAGE_BATCH_TTL_DAYS,
): string {
  const safeDays = Math.max(1, Math.trunc(ttlDays));
  return new Date(baseTimeMs + safeDays * 24 * 60 * 60 * 1000).toISOString();
}

export function isUsageBatchExpired(
  data: Record<string, unknown>,
  nowMs: number,
  ttlDays: number = USAGE_BATCH_TTL_DAYS,
): boolean {
  const explicitExpiresMs = parseFlexibleTimestampMs(data.expires_at ?? data.expiresAt);
  if (explicitExpiresMs !== null) {
    return explicitExpiresMs <= nowMs;
  }
  const refMs =
    parseFlexibleTimestampMs(data.created_at) ??
    parseFlexibleTimestampMs(data.createdAt) ??
    parseFlexibleTimestampMs(data.sent_at) ??
    parseFlexibleTimestampMs(data.flushed_at) ??
    parseFlexibleTimestampMs(data.flushedAt) ??
    parseFlexibleTimestampMs(data.ended_at) ??
    parseFlexibleTimestampMs(data.endedAt) ??
    parseFlexibleTimestampMs(data.started_at) ??
    parseFlexibleTimestampMs(data.startedAt) ??
    parseFlexibleTimestampMs(data.timestamp) ??
    parseFlexibleTimestampMs(data.updated_at);
  if (refMs === null) return false;
  const cutoffMs = nowMs - Math.max(1, Math.trunc(ttlDays)) * 24 * 60 * 60 * 1000;
  return refMs < cutoffMs;
}

export interface PurgeExpiredUsageBatchesResult {
  collection: typeof USAGE_TELEMETRY_COLLECTION;
  ttl_days: number;
  scanned: number;
  expired_detected: number;
  deleted: number;
  dry_run: boolean;
  cutoff_iso: string;
}

/**
 * Rotina de retenção de 30 dias para `usage_batches` (execução segura e limitada por lote).
 */
export async function purgeExpiredUsageBatches(options?: {
  db?: Firestore;
  nowFn?: () => Date;
  ttlDays?: number;
  maxScan?: number;
  maxDeletes?: number;
  dryRun?: boolean;
}): Promise<PurgeExpiredUsageBatchesResult> {
  const db = options?.db ?? getDb();
  const now = (options?.nowFn ?? (() => new Date()))();
  const nowMs = now.getTime();
  const ttlDays = Math.max(1, Math.trunc(options?.ttlDays ?? USAGE_BATCH_TTL_DAYS));
  const maxScan = Math.max(1, Math.min(2000, Math.trunc(options?.maxScan ?? 800)));
  const maxDeletes = Math.max(1, Math.min(500, Math.trunc(options?.maxDeletes ?? 400)));
  const dryRun = options?.dryRun === true;
  const cutoffIso = new Date(nowMs - ttlDays * 24 * 60 * 60 * 1000).toISOString();

  const col = db.collection(USAGE_TELEMETRY_COLLECTION);
  const snap = await col.limit(maxScan).get();

  const expiredRefs: FirebaseFirestore.DocumentReference[] = [];
  for (const doc of snap.docs) {
    const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
    if (isUsageBatchExpired(data, nowMs, ttlDays)) {
      expiredRefs.push(doc.ref);
      if (expiredRefs.length >= maxDeletes) break;
    }
  }

  if (!dryRun && expiredRefs.length > 0) {
    const batch = db.batch();
    for (const ref of expiredRefs) {
      batch.delete(ref);
    }
    await batch.commit();
  }

  return {
    collection: USAGE_TELEMETRY_COLLECTION,
    ttl_days: ttlDays,
    scanned: snap.size,
    expired_detected: expiredRefs.length,
    deleted: dryRun ? 0 : expiredRefs.length,
    dry_run: dryRun,
    cutoff_iso: cutoffIso,
  };
}

