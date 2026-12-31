import { z } from 'zod';
import type {
  CatalogTaxonomyReference,
  ItemPreference,
  ManualOverrideInput,
  ReceiptItemInput,
  SanitizedIngestionResult,
  TaxonomyResolutionResult,
  UrgencyStatus,
} from '../types/index.ts';
import type {
  ElementaryUnitLabel,
  NormalizedQuantityResult,
  SymmetricSavingsResult,
} from '../engines/unitPricing.ts';
import type { PurchaseRecord } from '../jobs/firestoreRepo.ts';
import type { ReprocessPipelineResult } from '../jobs/reprocessPipeline.ts';

const DEFAULT_TIMEOUT_MS = 10_000;

export interface RecompraCoreClientConfig {
  /**
   * URL base do serviço `recompra-core` (ex.: "https://recompra-core-xxxx.run.app").
   * Deixe vazio/omitido para requisições same-origin no browser ("/api/v1/...").
   */
  baseUrl?: string;
  /**
   * Token Bearer opcional (`RECOMPRA_API_TOKEN`) enviado em `Authorization: Bearer ...`.
   * Mantenha apenas em memória ou variáveis seguras no servidor; nunca armazene em localStorage.
   */
  apiToken?: string;
  /** Timeout por requisição em milissegundos (padrão: 10000ms). */
  timeoutMs?: number;
  /** Implementação customizada de `fetch` (útil para testes unitários offline). */
  fetchImpl?: typeof fetch;
}

export interface ApiMeta {
  request_id: string;
  timestamp: string;
  stage: string;
}

export interface HealthResponseData {
  service: string;
  status: string;
  firebase_project_id: string;
  firestore_database_id: string;
}

export interface IngestPreviewRequest {
  item: ReceiptItemInput;
  manual_override?: ManualOverrideInput | null;
  catalog_reference?: CatalogTaxonomyReference | null;
  market_price?: number;
  market_pack_units?: number;
  historical_pack_units?: number;
  unit_label?: ElementaryUnitLabel;
}

export interface IngestPreviewResponseData {
  ingestion: SanitizedIngestionResult;
  taxonomy: TaxonomyResolutionResult;
  unit_pricing: NormalizedQuantityResult;
  symmetric_savings?: SymmetricSavingsResult;
  search_synonyms: string[];
}

export interface UrgencyEvaluateRequest {
  preferences: ItemPreference[];
}

export interface EvaluatedUrgencyItem extends ItemPreference {
  product_type_key: string;
  display_name: string;
  urgency_status: UrgencyStatus;
}

export interface UrgencyEvaluateResponseData {
  total_received: number;
  clean_count: number;
  discarded_orphans: number;
  items: EvaluatedUrgencyItem[];
}

export interface ReprocessRequest {
  purchases?: PurchaseRecord[];
  purchase_ids?: string[];
  limit?: number;
  dry_run?: boolean;
  idempotency_key?: string;
  reference_date?: string;
  target_market?: string;
  default_cycle_days?: number;
}

export type ReprocessResponseData = ReprocessPipelineResult;

export interface RecompraClientErrorDetail {
  path: string;
  message: string;
}

export class RecompraCoreClientError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly details?: RecompraClientErrorDetail[];
  readonly requestId?: string;

  constructor(params: {
    message: string;
    code: string;
    status?: number;
    details?: RecompraClientErrorDetail[];
    requestId?: string;
  }) {
    super(params.message);
    this.name = 'RecompraCoreClientError';
    this.code = params.code;
    this.status = params.status;
    this.details = params.details;
    this.requestId = params.requestId;
  }
}

const ApiMetaSchema = z.object({
  request_id: z.string().min(1),
  timestamp: z.string().min(1),
  stage: z.string().min(1),
});

const ApiSuccessEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.unknown(),
  meta: ApiMetaSchema,
});

const ApiErrorEnvelopeSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    details: z
      .array(
        z.object({
          path: z.string(),
          message: z.string(),
        }),
      )
      .optional(),
  }),
  meta: ApiMetaSchema.optional(),
});

const HealthDataSchema = z.object({
  service: z.string().min(1),
  status: z.string().min(1),
  firebase_project_id: z.string().min(1),
  firestore_database_id: z.string().min(1),
});

const IngestPreviewDataSchema = z.object({
  ingestion: z.object({
    descricao_original: z.string(),
    descricao_normalizada_salva: z.string(),
    chave_compacta_descricao: z.string(),
  }),
  taxonomy: z.object({
    taxonomy: z.object({
      categoria_macro: z.string(),
      subcategoria: z.string(),
      produto_generico: z.string(),
      product_type_key: z.string(),
      product_type_label: z.string(),
      onde_guardamos_efetivo: z.string(),
    }),
    source: z.string(),
  }),
  unit_pricing: z.object({
    unidade_efetiva: z.string(),
    quantidade_normalizada: z.number(),
  }),
  search_synonyms: z.array(z.string()),
});

const UrgencyEvaluateDataSchema = z.object({
  total_received: z.number(),
  clean_count: z.number(),
  discarded_orphans: z.number(),
  items: z.array(
    z.object({
      product_type_key: z.string(),
      display_name: z.string(),
      urgency_status: z.enum(['buy_now', 'soon', 'not_needed', 'inactive']),
    }),
  ),
});

const ReprocessDataSchema = z.object({
  run_id: z.string().min(1),
  dry_run: z.boolean(),
  idempotent_replay: z.boolean(),
  summary: z.object({
    purchases_read: z.number(),
    items_processed: z.number(),
    items_persisted: z.number(),
  }),
});

function normalizeClientBaseUrl(rawBaseUrl?: string): string {
  if (!rawBaseUrl || rawBaseUrl.trim().length === 0) {
    return '';
  }

  const trimmed = rawBaseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RangeError(`baseUrl inválida no RecompraCoreClient: "${trimmed}".`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RangeError(
      `baseUrl deve usar protocolo http: ou https: (recebido: ${parsed.protocol}).`,
    );
  }

  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export class RecompraCoreClient {
  private readonly baseUrl: string;
  private readonly apiToken?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config?: RecompraCoreClientConfig) {
    this.baseUrl = normalizeClientBaseUrl(config?.baseUrl);
    this.apiToken = config?.apiToken?.trim() || undefined;
    const timeout = config?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new RangeError('timeoutMs deve ser um número finito maior que zero.');
    }
    this.timeoutMs = timeout;
    this.fetchImpl = config?.fetchImpl ?? globalThis.fetch;
  }

  private async request<T>(params: {
    method: 'GET' | 'POST';
    path: string;
    body?: unknown;
    dataValidator: z.ZodTypeAny;
  }): Promise<T> {
    const url = `${this.baseUrl}${params.path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    if (params.method === 'POST') {
      headers['content-type'] = 'application/json';
    }
    if (this.apiToken) {
      headers.authorization = `Bearer ${this.apiToken}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: params.method,
        headers,
        body: params.method === 'POST' ? JSON.stringify(params.body ?? {}) : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      const isAbort =
        error instanceof Error &&
        (error.name === 'AbortError' || error.message.toLowerCase().includes('aborted'));
      if (isAbort) {
        throw new RecompraCoreClientError({
          code: 'TIMEOUT',
          message: `Tempo limite excedido (${this.timeoutMs}ms) ao chamar ${params.path}.`,
        });
      }
      throw new RecompraCoreClientError({
        code: 'NETWORK_ERROR',
        message: `Falha de rede ao chamar ${params.path}.`,
      });
    } finally {
      clearTimeout(timer);
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      throw new RecompraCoreClientError({
        code: 'INVALID_RESPONSE',
        status: response.status,
        message: `Resposta não-JSON recebida de ${params.path} (HTTP ${response.status}).`,
      });
    }

    if (!response.ok) {
      const errorEnvelope = ApiErrorEnvelopeSchema.safeParse(rawJson);
      if (errorEnvelope.success) {
        throw new RecompraCoreClientError({
          code: errorEnvelope.data.error.code,
          status: response.status,
          message: errorEnvelope.data.error.message,
          details: errorEnvelope.data.error.details,
          requestId: errorEnvelope.data.meta?.request_id,
        });
      }
      throw new RecompraCoreClientError({
        code: 'HTTP_ERROR',
        status: response.status,
        message: `Erro HTTP ${response.status} ao chamar ${params.path}.`,
      });
    }

    const successEnvelope = ApiSuccessEnvelopeSchema.safeParse(rawJson);
    if (!successEnvelope.success) {
      throw new RecompraCoreClientError({
        code: 'INVALID_RESPONSE',
        status: response.status,
        message: `Envelope JSON fora do padrão esperado em ${params.path}.`,
      });
    }

    const dataCheck = params.dataValidator.safeParse(successEnvelope.data.data);
    if (!dataCheck.success) {
      throw new RecompraCoreClientError({
        code: 'INVALID_RESPONSE',
        status: response.status,
        requestId: successEnvelope.data.meta.request_id,
        message: `Payload de dados inválido retornado por ${params.path}.`,
      });
    }

    return successEnvelope.data.data as T;
  }

  health(): Promise<HealthResponseData> {
    return this.request<HealthResponseData>({
      method: 'GET',
      path: '/api/v1/health',
      dataValidator: HealthDataSchema,
    });
  }

  ingestPreview(payload: IngestPreviewRequest): Promise<IngestPreviewResponseData> {
    return this.request<IngestPreviewResponseData>({
      method: 'POST',
      path: '/api/v1/ingest-preview',
      body: payload,
      dataValidator: IngestPreviewDataSchema,
    });
  }

  urgencyEvaluate(payload: UrgencyEvaluateRequest): Promise<UrgencyEvaluateResponseData> {
    return this.request<UrgencyEvaluateResponseData>({
      method: 'POST',
      path: '/api/v1/urgency-evaluate',
      body: payload,
      dataValidator: UrgencyEvaluateDataSchema,
    });
  }

  reprocess(payload: ReprocessRequest = {}): Promise<ReprocessResponseData> {
    return this.request<ReprocessResponseData>({
      method: 'POST',
      path: '/api/v1/reprocess',
      body: payload,
      dataValidator: ReprocessDataSchema,
    });
  }
}

export function createRecompraCoreClient(
  config?: RecompraCoreClientConfig,
): RecompraCoreClient {
  return new RecompraCoreClient(config);
}
