import crypto from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { getAuth } from 'firebase-admin/auth';
import { resolveAllowedCorsOrigins } from '../config/env.ts';
import { FIREBASE_DATABASE_ID, FIREBASE_PROJECT_ID, getDb, getFirebaseApp } from '../config/firebase.ts';
import type {
  CategoriaMacro,
  OndeGuardamosEfetivo,
} from '../types/index.ts';
import { isValidCanonicalProductTypeKey } from '../engines/taxonomy.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import { ingestReceiptItem } from '../engines/ingestion.ts';
import { resolveProductTaxonomy } from '../engines/taxonomy.ts';
import {
  calculateNormalizedQuantity,
  calculateSymmetricSavings,
} from '../engines/unitPricing.ts';
import {
  evaluateUrgencyStatus,
  filterCleanRecurringBasket,
} from '../engines/repurchase.ts';
import { expandSearchSynonyms } from '../engines/marketCache.ts';
import {
  createFirestoreRecompraRepository,
  type RecompraRepository,
} from '../jobs/firestoreRepo.ts';
import {
  runReprocessPipeline,
  type MarketPriceFetcher,
} from '../jobs/reprocessPipeline.ts';
import type { MarketCacheEntry, MarketPriceRecord } from '../engines/marketCache.ts';
import {
  createIngestPurchaseHandler,
  type IngestPurchaseStore,
} from './ingestPurchase.ts';
import {
  createRecalculateUserHandler,
  type RecalculateUserStore,
} from './recalculateUser.ts';
import type {
  CurationAiBatchSuggestFn,
  CurationAiSuggestFn,
} from '../engines/curationAiSuggester.ts';
import {
  drainZeroTouchQueue,
  FirestoreZeroTouchQueueStore,
  type DrainZeroTouchQueueResult,
  type ZeroTouchQueueStore,
  type ZeroTouchRunnerDeps,
} from '../services/zeroTouchQueueService.ts';
import {
  triggerLifecycleEmailIfNeeded,
  type LifecycleEmailDeps,
  type LifecycleEmailDispatchStatus,
} from '../services/lifecycleEmailService.ts';
import {
  refreshAndPersistUserTier,
  type UserTierProfile,
  type UserTierStore,
} from '../services/userTierService.ts';
import {
  recordSimilarityEdgeFeedback,
  type ProductSimilarityGraphStore,
} from '../services/productSimilarityGraphService.ts';

export interface ApiResponseMeta {
  request_id: string;
  timestamp: string;
  stage: 'etapa-3';
}

export interface ApiSuccessResponse<T> {
  ok: true;
  data: T;
  meta: ApiResponseMeta;
}

export interface ApiErrorResponse {
  ok: false;
  error: {
    code: string;
    message: string;
    details?: Array<{ path: string; message: string }>;
  };
  meta: ApiResponseMeta;
}

export interface HttpHandlerDeps {
  getRepo?: () => RecompraRepository;
  getIngestPurchaseStore?: () => IngestPurchaseStore;
  getRecalculateUserStore?: () => RecalculateUserStore;
  getZeroTouchQueueStore?: () => ZeroTouchQueueStore;
  zeroTouchRunnerDeps?: ZeroTouchRunnerDeps;
  drainUserQueue?: (params: {
    uid: string;
    queueStore: ZeroTouchQueueStore;
  }) => Promise<DrainZeroTouchQueueResult>;
  signalImmediateDrainTimeoutMs?: number;
  verifyFirebaseIdToken?: (token: string) => Promise<{ uid: string } | null>;
  upsertUserItemPreference?: (params: {
    uid: string;
    productTypeKey: string;
    patch: Record<string, unknown>;
  }) => Promise<void>;
  upsertUserFeedbackEvent?: (params: {
    uid: string;
    feedbackId: string;
    record: Record<string, unknown>;
  }) => Promise<void>;
  marketCacheMap?: Map<string, MarketCacheEntry<MarketPriceRecord> | MarketPriceRecord>;
  marketFetchFn?: MarketPriceFetcher;
  apiToken?: string;
  allowedOrigins?: ReadonlyArray<string>;
  curationAiSuggester?: CurationAiSuggestFn;
  curationAiBatchSuggester?: CurationAiBatchSuggestFn;
  enableAiFallback?: boolean;
  userTierStore?: UserTierStore;
  lifecycleEmailDeps?: LifecycleEmailDeps;
  similarityGraphStore?: ProductSimilarityGraphStore;
}

const CATEGORIA_MACRO_VALUES = [
  'Frios e laticínios',
  'Despensa e mercearia',
  'Bebidas',
  'Hortifrúti',
  'Padaria e café da manhã',
  'Carnes, aves e pescados',
  'Congelados e pratos prontos',
  'Limpeza e lavanderia',
  'Higiene e beleza',
  'Pet',
  'Casa e utilidades',
] as const satisfies ReadonlyArray<CategoriaMacro>;

const STORAGE_LOCATION_VALUES = [
  'Despensa',
  'Despensa/Armário',
  'Geladeira',
  'Freezer',
  'Fruteira',
  'Bancada/Fruteira',
  'Área de Serviço',
  'Área de serviço',
  'Banheiro',
  'Armário da Cozinha',
  'Adega / Bar',
  'Espaço Pet',
  'Outro',
] as const satisfies ReadonlyArray<OndeGuardamosEfetivo>;

export const ReceiptItemSchema = z.object({
  descricao_raw: z.string().trim().min(1, 'descricao_raw é obrigatório.').max(500),
  codigo_loja: z.string().trim().max(64).optional(),
  sku: z.string().trim().max(64).optional(),
  ean: z.string().trim().max(32).optional(),
  gtin: z.string().trim().max(32).optional(),
  unidade_raw: z.string().trim().max(16).optional(),
  quantidade: z.number().finite().positive().optional(),
  valor_unitario: z.number().finite().nonnegative().optional(),
  valor_total: z.number().finite().nonnegative().optional(),
  cnpj_emissor: z.string().trim().max(32).optional(),
  store_id: z.string().trim().max(128).optional(),
  data_emissao: z.string().trim().max(64).optional(),
});

export const ManualOverrideSchema = z.object({
  manual_override: z.literal(true),
  categoria_macro: z.enum(CATEGORIA_MACRO_VALUES),
  subcategoria: z.string().trim().min(1).max(120),
  produto_generico: z.string().trim().min(1).max(120),
  product_type_key: z.string().trim().min(1).max(120),
  product_type_label: z.string().trim().min(1).max(120),
  onde_guardamos_efetivo: z.enum(STORAGE_LOCATION_VALUES),
  locked_at: z.string().trim().max(64).optional(),
  locked_by: z.string().trim().max(120).optional(),
  reason: z.string().trim().max(240).optional(),
});

export const CatalogReferenceSchema = z.object({
  source: z.enum(['gtin', 'gpc', 'catalog', 'legacy']).optional(),
  gtin: z.string().trim().max(32).optional(),
  ean: z.string().trim().max(32).optional(),
  sku: z.string().trim().max(64).optional(),
  gpc_code: z.string().trim().max(32).optional(),
  gpc_label: z.string().trim().max(160).optional(),
  ncm_code: z.string().trim().max(32).optional(),
  ncm_description: z.string().trim().max(200).optional(),
  categoria_macro: z.string().trim().max(120).optional(),
  subcategoria: z.string().trim().max(120).optional(),
  produto_generico: z.string().trim().max(120).optional(),
  product_type_key: z.string().trim().max(120).optional(),
  product_type_label: z.string().trim().max(120).optional(),
  onde_guardamos_efetivo: z.enum(STORAGE_LOCATION_VALUES).optional(),
});

export const IngestPreviewPayloadSchema = z.object({
  item: ReceiptItemSchema,
  manual_override: ManualOverrideSchema.nullable().optional(),
  catalog_reference: CatalogReferenceSchema.nullable().optional(),
  market_price: z.number().finite().nonnegative().optional(),
  market_pack_units: z.number().finite().positive().optional(),
  historical_pack_units: z.number().finite().positive().optional(),
  unit_label: z.enum(['unidade', 'dose', 'kg', 'L']).optional(),
});

export const PurchaseRecordSchema = z.object({
  id: z.string().trim().min(1).max(128),
  store_id: z.string().trim().max(128).optional(),
  cnpj_emissor: z.string().trim().max(32).optional(),
  data_emissao: z.string().trim().min(4).max(64),
  itens: z.array(ReceiptItemSchema).min(1).max(200),
});

export const ReprocessPayloadSchema = z.object({
  uid: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9._:@-]+$/, 'uid deve conter apenas caracteres seguros.')
    .optional(),
  purchases: z.array(PurchaseRecordSchema).max(100).optional(),
  purchase_ids: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  dry_run: z.boolean().optional(),
  idempotency_key: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9._:-]+$/, 'idempotency_key deve conter apenas caracteres seguros.')
    .optional(),
  reference_date: z.string().trim().max(64).optional(),
  target_market: z.string().trim().min(1).max(64).optional(),
  default_cycle_days: z.number().int().min(1).max(365).optional(),
});

export const UrgencyEvaluatePayloadSchema = z.object({
  preferences: z
    .array(
      z.object({
        id: z.string().trim().max(128).optional(),
        product_type_key: z.string().nullable().optional(),
        display_name: z.string().nullable().optional(),
        categoria_macro: z.string().max(120).optional(),
        onde_guardamos_efetivo: z.string().max(120).optional(),
        days_until_next: z.number().finite().default(0),
        has_subsequent_purchase: z.boolean().default(false),
        manual_feedback: z.enum(['quero_comprar', 'ainda_tenho', 'agora_nao']).optional(),
      }),
    )
    .max(500),
});

export const USER_SIGNAL_EVENTS = [
  'household_profile_updated',
  'feedback_recorded',
  'item_preference_updated',
  'item_recategorized',
  'shopping_session_closed',
  'receipt_written_direct',
  'first_cart_compared',
  'similar_accepted',
  'similar_rejected',
] as const;

export type UserSignalEventType = (typeof USER_SIGNAL_EVENTS)[number];

export const UserSignalPayloadSchema = z.object({
  uid: z
    .string()
    .trim()
    .min(1, 'uid é obrigatório.')
    .max(128)
    .regex(/^[a-zA-Z0-9._:@-]+$/, 'uid deve conter apenas caracteres seguros.'),
  event: z.enum(USER_SIGNAL_EVENTS),
  compra_id: z.string().trim().max(128).optional(),
  debounce_ms: z.number().int().min(0).max(120_000).optional(),
  immediate: z.boolean().optional(),
  product_type_key: z.string().trim().max(160).optional(),
  source_product_id: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[a-zA-Z0-9._:@-]+$/, 'source_product_id contém caracteres inválidos.')
    .optional(),
  target_product_id: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[a-zA-Z0-9._:@-]+$/, 'target_product_id contém caracteres inválidos.')
    .optional(),
  feedback_action: z
    .enum([
      'quero_comprar',
      'ainda_tenho',
      'agora_nao',
      'acabou_antes',
      'ja_acabou',
      'acabou',
      'nao_tenho_interesse',
    ])
    .optional(),
  feedback_id: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9._:-]+$/, 'feedback_id contém caracteres inválidos.')
    .optional(),
  persist_feedback: z.boolean().optional(),
  feedback_metadata: z
    .object({
      produto_generico: z.string().trim().max(120).optional(),
      adjustment_days: z.number().finite().min(-365).max(365).optional(),
      origem_evento: z.string().trim().max(80).optional(),
      timestamp: z.string().trim().max(64).optional(),
    })
    .optional(),
  preference: z
    .object({
      excludedFromHouse: z.boolean().optional(),
      ignorar_reposicao: z.boolean().optional(),
      isSpot: z.boolean().optional(),
      isRecurring: z.boolean().optional(),
      customCycleDays: z.number().finite().min(1).max(365).optional(),
      isManualFrequency: z.boolean().optional(),
      frequencyClassification: z.string().trim().max(40).optional(),
      onde_guardamos_efetivo: z.string().trim().max(80).optional(),
      sku_preferido: z.string().trim().max(160).optional(),
    })
    .optional(),
  cart_summary: z
    .object({
      qtd_itens: z.number().int().min(0).max(500).optional(),
      melhor_loja: z.string().trim().max(120).optional(),
      total_melhor_loja: z
        .union([z.number().finite().nonnegative(), z.string().trim().max(64)])
        .optional(),
      economia_formatada: z.string().trim().max(64).optional(),
      economia_valor: z.number().finite().nonnegative().optional(),
    })
    .optional(),
});

export const DEFAULT_USER_SIGNAL_DEBOUNCE_MS = 30_000;
export const DEFAULT_USER_SIGNAL_DRAIN_TIMEOUT_MS = 8_000;

function createMeta(): ApiResponseMeta {
  return {
    request_id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    stage: 'etapa-3',
  };
}

function sendSuccess<T>(res: Response, status: number, data: T): void {
  const payload: ApiSuccessResponse<T> = {
    ok: true,
    data,
    meta: createMeta(),
  };
  res.status(status).json(payload);
}

function sendError(
  res: Response,
  status: number,
  code: string,
  message: string,
  details?: Array<{ path: string; message: string }>,
): void {
  const payload: ApiErrorResponse = {
    ok: false,
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
    meta: createMeta(),
  };
  res.status(status).json(payload);
}

function formatZodIssues(error: z.ZodError): Array<{ path: string; message: string }> {
  return error.issues.map((issue) => ({
    path: issue.path.join('.') || 'body',
    message: issue.message,
  }));
}

function verifyOptionalBearerToken(req: Request, expectedToken?: string): boolean {
  const configuredToken = expectedToken ?? process.env.RECOMPRA_API_TOKEN;
  if (!configuredToken || configuredToken.trim().length === 0) {
    return true;
  }

  const authHeader = req.header('authorization') ?? '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const supplied = match?.[1]?.trim();

  if (!supplied) {
    return false;
  }

  const expectedBuf = Buffer.from(configuredToken.trim(), 'utf8');
  const suppliedBuf = Buffer.from(supplied, 'utf8');
  if (expectedBuf.length !== suppliedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, suppliedBuf);
}

/**
 * Handler HTTP de health/readiness (Cloud Functions v2 / Cloud Run / Express).
 */
export function createHealthHandler() {
  return (_req: Request, res: Response): void => {
    sendSuccess(res, 200, {
      service: 'recompra-core',
      status: 'ready',
      firebase_project_id: FIREBASE_PROJECT_ID,
      firestore_database_id: FIREBASE_DATABASE_ID,
    });
  };
}

/**
 * Handler HTTP puro de pré-visualização da ingestão, taxonomia, unidades e economia simétrica.
 */
export function createIngestPreviewHandler() {
  return (req: Request, res: Response): void => {
    const parsed = IngestPreviewPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        'Payload inválido para pré-visualização de ingestão.',
        formatZodIssues(parsed.error),
      );
      return;
    }

    const {
      item,
      manual_override,
      catalog_reference,
      market_price,
      market_pack_units,
      historical_pack_units,
      unit_label,
    } = parsed.data;

    const ingestion = ingestReceiptItem(item);
    const taxonomy = resolveProductTaxonomy({
      item,
      ingestion,
      manual_override: manual_override ?? null,
      catalog_reference: catalog_reference ?? null,
    });
    const unitPricing = calculateNormalizedQuantity({
      unidadeFiscal: item.unidade_raw ?? ingestion.embalagem.unidade,
      descricao: ingestion.descricao_normalizada_salva || ingestion.descricao_higienizada,
      quantidadeFiscal: item.quantidade ?? ingestion.embalagem.quantidade,
      valorUnitario: item.valor_unitario,
      valorTotal: item.valor_total,
    });

    const symmetricSavings =
      typeof market_price === 'number' && typeof unitPricing.preco_unitario_efetivo === 'number'
        ? calculateSymmetricSavings(
            unitPricing.preco_unitario_efetivo,
            market_price,
            historical_pack_units ?? ingestion.embalagem.multipack.pack_quantity,
            market_pack_units ?? 1,
            unit_label ?? 'unidade',
          )
        : undefined;

    const searchSynonyms = expandSearchSynonyms(taxonomy.taxonomy.product_type_label);

    sendSuccess(res, 200, {
      ingestion,
      taxonomy,
      unit_pricing: unitPricing,
      symmetric_savings: symmetricSavings,
      search_synonyms: searchSynonyms,
    });
  };
}

/**
 * Handler HTTP para executar o pipeline idempotente de reprocessamento e previsão.
 */
export function createReprocessHandler(deps?: HttpHandlerDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const parsed = ReprocessPayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        'Payload inválido para o job de reprocessamento.',
        formatZodIssues(parsed.error),
      );
      return;
    }

    const isWriteExecution = parsed.data.dry_run !== true;
    if (isWriteExecution && !verifyOptionalBearerToken(req, deps?.apiToken)) {
      sendError(
        res,
        401,
        'UNAUTHORIZED',
        'Token Bearer obrigatório para execução de escrita no pipeline.',
      );
      return;
    }

    try {
      const repo = deps?.getRepo
        ? deps.getRepo()
        : createFirestoreRecompraRepository(undefined, { userUid: parsed.data.uid });
      const result = await runReprocessPipeline(parsed.data, {
        repo,
        marketCacheMap: deps?.marketCacheMap,
        marketFetchFn: deps?.marketFetchFn,
      });

      sendSuccess(res, 200, result);
    } catch (error) {
      const safeMessage =
        error instanceof RangeError
          ? error.message
          : 'Erro ao executar o pipeline de reprocessamento no Firestore.';
      sendError(res, error instanceof RangeError ? 400 : 500, 'PIPELINE_ERROR', safeMessage);
    }
  };
}

/**
 * Handler HTTP puro para limpeza de cesta recorrente e avaliação de urgência.
 */
export function createUrgencyEvaluateHandler() {
  return (req: Request, res: Response): void => {
    const parsed = UrgencyEvaluatePayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        'Payload inválido para avaliação de urgência.',
        formatZodIssues(parsed.error),
      );
      return;
    }

    const rawPrefs = parsed.data.preferences;
    const clean = filterCleanRecurringBasket(rawPrefs);
    const evaluated = clean.map((item) => {
      const daysUntilNext = item.days_until_next ?? 0;
      const hasSubsequentPurchase = item.has_subsequent_purchase ?? false;
      return {
        ...item,
        urgency_status: evaluateUrgencyStatus(
          daysUntilNext,
          hasSubsequentPurchase,
          item.manual_feedback,
        ),
      };
    });

    sendSuccess(res, 200, {
      total_received: rawPrefs.length,
      clean_count: evaluated.length,
      discarded_orphans: rawPrefs.length - evaluated.length,
      items: evaluated,
    });
  };
}

function applyUserSignalCorsHeaders(
  req: Request,
  res: Response,
  allowedOrigins?: ReadonlyArray<string>,
): void {
  const origin = req.header('origin');
  if (!origin) return;
  const configured =
    allowedOrigins && allowedOrigins.length > 0
      ? allowedOrigins
      : resolveAllowedCorsOrigins();
  if (configured.length === 0 || configured.includes('*') || configured.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
}

function extractBearerHeaderToken(req: Request): string | null {
  const authHeader = req.header('authorization') ?? '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

async function defaultVerifyFirebaseIdToken(token: string): Promise<{ uid: string } | null> {
  try {
    const decoded = await getAuth(getFirebaseApp()).verifyIdToken(token);
    return decoded?.uid ? { uid: decoded.uid } : null;
  } catch {
    return null;
  }
}

/**
 * Handler HTTP blindado contra scale-to-zero para sinalização Mobile -> Core (`POST /api/core/user-signal`).
 * Autentica via Firebase ID Token (exigindo estritamente `uid === decoded.uid`) ou
 * via `RECOMPRA_API_TOKEN` administrativo, persiste/coalesce em `pipeline_jobs` e aciona
 * dreno imediato coalescido por `uid` antes de encerrar a requisição (com timeout seguro
 * para não travar a UX do Mobile), garantindo recálculo determinístico mesmo se o Cloud Run
 * escalar para zero logo após a resposta.
 */
export function createUserSignalHandler(deps?: HttpHandlerDeps) {
  // Coalescer in-flight por `uid` (por instância do handler): cliques rápidos em sequência
  // compartilham a mesma execução e disparam no máximo 1 passe adicional caso `requeue_requested` seja ativado.
  const inFlightUserDrains = new Map<string, Promise<DrainZeroTouchQueueResult>>();

  const runCoalescedImmediateDrain = (
    uid: string,
    queueStore: ZeroTouchQueueStore,
  ): { promise: Promise<DrainZeroTouchQueueResult>; joinedInFlight: boolean } => {
    const existing = inFlightUserDrains.get(uid);
    if (existing) {
      return { promise: existing, joinedInFlight: true };
    }

    const executeDrainPass = async (): Promise<DrainZeroTouchQueueResult> => {
      const executeOnePass = async (): Promise<DrainZeroTouchQueueResult> => {
        if (deps?.drainUserQueue) {
          return deps.drainUserQueue({ uid, queueStore });
        }
        return drainZeroTouchQueue(
          { limit: 1, force: true, uid, includeNfceRetries: false },
          {
            ...(deps?.zeroTouchRunnerDeps ?? {}),
            queueStore,
            ...(deps?.getRecalculateUserStore
              ? { recalculateStore: deps.getRecalculateUserStore() }
              : {}),
          },
        );
      };

      let lastResult = await executeOnePass();
      // Se um clique subsequente chegou durante o recálculo, `completeJob` recolocou o job em `pending`
      // via `requeue_requested: true`; executamos até 2 passes extras curtos para absorver rajadas de cliques.
      for (let followUp = 0; followUp < 2; followUp += 1) {
        const nextPass = await executeOnePass();
        if (nextPass.claimed_count === 0) {
          break;
        }
        lastResult = nextPass;
      }
      return lastResult;
    };

    const promise = executeDrainPass().finally(() => {
      if (inFlightUserDrains.get(uid) === promise) {
        inFlightUserDrains.delete(uid);
      }
    });
    inFlightUserDrains.set(uid, promise);
    return { promise, joinedInFlight: false };
  };

  return async (req: Request, res: Response): Promise<void> => {
    applyUserSignalCorsHeaders(req, res, deps?.allowedOrigins);

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    const parsed = UserSignalPayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        'Payload inválido para POST /api/core/user-signal.',
        formatZodIssues(parsed.error),
      );
      return;
    }

    const {
      uid,
      event,
      debounce_ms,
      immediate,
      product_type_key,
      source_product_id,
      target_product_id,
      feedback_action,
      feedback_id,
      persist_feedback,
      feedback_metadata,
      preference,
      cart_summary,
    } = parsed.data;
    const providedToken = extractBearerHeaderToken(req);
    const configuredApiToken = (deps?.apiToken ?? process.env.RECOMPRA_API_TOKEN ?? '').trim();

    let authorized = false;

    // 1) Aceita RECOMPRA_API_TOKEN administrativo (chamadas server-to-server ou console)
    if (providedToken && configuredApiToken.length > 0) {
      const a = crypto.createHash('sha256').update(providedToken, 'utf8').digest();
      const b = crypto.createHash('sha256').update(configuredApiToken, 'utf8').digest();
      if (crypto.timingSafeEqual(a, b)) {
        authorized = true;
      }
    }

    // 2) Aceita Firebase ID Token do próprio usuário (Mobile App), validando uid === decoded.uid
    if (!authorized && providedToken) {
      const verifier = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;
      const decoded = await verifier(providedToken);
      if (decoded?.uid) {
        if (decoded.uid !== uid) {
          sendError(
            res,
            403,
            'FORBIDDEN_UID_MISMATCH',
            'O token autenticado não pertence ao usuário informado no sinal.',
          );
          return;
        }
        authorized = true;
      }
    }

    // 3) Em ambiente sem RECOMPRA_API_TOKEN e sem verifyFirebaseIdToken customizado, exige token Bearer
    if (!authorized) {
      sendError(
        res,
        401,
        'UNAUTHORIZED',
        'Autenticação obrigatória via Firebase ID Token do usuário ou RECOMPRA_API_TOKEN.',
      );
      return;
    }

    try {
      if (event === 'first_cart_compared') {
        const nowIso = new Date().toISOString();
        const formatBrl = (val: number): string =>
          `R$ ${val.toFixed(2).replace('.', ',')}`;

        const totalMelhorLojaFormatted =
          typeof cart_summary?.total_melhor_loja === 'number'
            ? formatBrl(cart_summary.total_melhor_loja)
            : typeof cart_summary?.total_melhor_loja === 'string' &&
                cart_summary.total_melhor_loja.trim().length > 0
              ? cart_summary.total_melhor_loja.trim()
              : undefined;

        const economiaFormatted =
          typeof cart_summary?.economia_formatada === 'string' &&
          cart_summary.economia_formatada.trim().length > 0
            ? cart_summary.economia_formatada.trim()
            : typeof cart_summary?.economia_valor === 'number'
              ? formatBrl(cart_summary.economia_valor)
              : undefined;

        let tierProfile: UserTierProfile | null = null;
        try {
          const evaluatedTier = await refreshAndPersistUserTier(
            {
              uid,
              extraUserPatch: {
                first_cart_compared_at: nowIso,
              },
            },
            { store: deps?.userTierStore },
          );
          tierProfile = evaluatedTier.tier_profile;
        } catch {
          // Não bloqueia resposta ao Mobile
        }

        let lifecycleEmailStatus: LifecycleEmailDispatchStatus = 'failed_non_blocking';
        try {
          const emailRes = await triggerLifecycleEmailIfNeeded(
            {
              uid,
              stageKey: 'first_cart',
              variables: {
                ...(typeof cart_summary?.qtd_itens === 'number'
                  ? { qtd_itens: cart_summary.qtd_itens }
                  : {}),
                ...(cart_summary?.melhor_loja ? { melhor_loja: cart_summary.melhor_loja } : {}),
                ...(totalMelhorLojaFormatted
                  ? { total_melhor_loja: totalMelhorLojaFormatted }
                  : {}),
                ...(economiaFormatted ? { economia_formatada: economiaFormatted } : {}),
              },
            },
            deps?.lifecycleEmailDeps,
          );
          lifecycleEmailStatus = emailRes.status;
        } catch {
          lifecycleEmailStatus = 'failed_non_blocking';
        }

        sendSuccess(res, 202, {
          accepted: true,
          uid,
          event,
          first_cart_compared_at: nowIso,
          tier_profile: tierProfile,
          lifecycle_email_status: lifecycleEmailStatus,
        });
        return;
      }

      if (event === 'similar_accepted' || event === 'similar_rejected') {
        if (!source_product_id || !target_product_id) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            'source_product_id e target_product_id são obrigatórios para eventos similar_accepted/similar_rejected.',
          );
          return;
        }
        if (source_product_id === target_product_id) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            'source_product_id e target_product_id não podem ser idênticos.',
          );
          return;
        }

        const feedbackResult = await recordSimilarityEdgeFeedback(
          {
            sourceProductId: source_product_id,
            targetProductId: target_product_id,
            action: event === 'similar_accepted' ? 'accepted' : 'rejected',
            nowIso: new Date().toISOString(),
          },
          { store: deps?.similarityGraphStore },
        );

        sendSuccess(res, 202, {
          accepted: true,
          uid,
          event,
          edge_id: feedbackResult.edge_id,
          found_existing_edge: feedbackResult.found_existing_edge,
          source_product_id: feedbackResult.source_product_id,
          target_product_id: feedbackResult.target_product_id,
          feedback: feedbackResult.feedback,
          similarity_score: feedbackResult.similarity_score,
          updated_at: feedbackResult.updated_at,
        });
        return;
      }

      const normalizedSignalKey =
        typeof product_type_key === 'string' ? product_type_key.trim().toLowerCase() : '';
      const hasValidCanonicalKey =
        normalizedSignalKey.length > 0 && isValidCanonicalProductTypeKey(normalizedSignalKey);

      const upsertPref =
        deps?.upsertUserItemPreference ??
        (async ({
          uid: targetUid,
          productTypeKey,
          patch,
        }: {
          uid: string;
          productTypeKey: string;
          patch: Record<string, unknown>;
        }) => {
          const db = getDb();
          const canonicalDocId = sanitizeFirestoreDocId(productTypeKey);
          const colRef = db.collection(`users/${targetUid}/item_preferences`);
          await colRef.doc(canonicalDocId).set(patch, { merge: true });
          // Remove eventuais duplicatas antigas apontando para o mesmo product_type_key
          const existingSnap = await colRef
            .where('product_type_key', '==', productTypeKey)
            .get()
            .catch(() => null);
          if (existingSnap && existingSnap.size > 1) {
            const batch = db.batch();
            let deletes = 0;
            for (const doc of existingSnap.docs) {
              if (doc.id !== canonicalDocId) {
                batch.delete(doc.ref);
                deletes += 1;
              }
            }
            if (deletes > 0) {
              await batch.commit();
            }
          }
        });

      const upsertFeedback =
        deps?.upsertUserFeedbackEvent ??
        (async ({
          uid: targetUid,
          feedbackId,
          record,
        }: {
          uid: string;
          feedbackId: string;
          record: Record<string, unknown>;
        }) => {
          const db = getDb();
          await db
            .collection(`users/${targetUid}/feedback`)
            .doc(sanitizeFirestoreDocId(feedbackId))
            .set(record, { merge: true });
        });

      const nowIso = new Date().toISOString();
      let preferenceUpserted = false;
      let reactivatedByQueroComprar = false;
      let feedbackPersisted = false;

      const canonicalFeedbackAction =
        feedback_action === 'ja_acabou' || feedback_action === 'acabou'
          ? 'acabou_antes'
          : feedback_action;

      // Persistência server-side idempotente de feedback ANTES do recálculo imediato
      // (quando o Mobile envia `feedback_id` ou `persist_feedback: true`), eliminando
      // qualquer condição de corrida entre escrita direta no Firestore e disparo do `user-signal`.
      if (
        hasValidCanonicalKey &&
        event === 'feedback_recorded' &&
        canonicalFeedbackAction &&
        (persist_feedback === true || Boolean(feedback_id))
      ) {
        const effectiveFeedbackId =
          feedback_id ??
          `signal_${sanitizeFirestoreDocId(normalizedSignalKey)}_${canonicalFeedbackAction}_${Date.now()}`;
        const rawTs = feedback_metadata?.timestamp?.trim();
        const feedbackTs =
          rawTs && Number.isFinite(Date.parse(rawTs)) ? new Date(rawTs).toISOString() : nowIso;
        await upsertFeedback({
          uid,
          feedbackId: effectiveFeedbackId,
          record: {
            id: effectiveFeedbackId,
            uid,
            itemKey: normalizedSignalKey,
            product_type_key: normalizedSignalKey,
            acao: canonicalFeedbackAction,
            type: canonicalFeedbackAction,
            timestamp: feedbackTs,
            serverCreatedAt: nowIso,
            origemEvento: feedback_metadata?.origem_evento ?? 'user_signal_core',
            ...(feedback_metadata?.produto_generico
              ? { produtoGenerico: feedback_metadata.produto_generico }
              : {}),
            ...(typeof feedback_metadata?.adjustment_days === 'number'
              ? { adjustmentDays: feedback_metadata.adjustment_days }
              : {}),
          },
        });
        feedbackPersisted = true;
      }

      if (hasValidCanonicalKey && event === 'feedback_recorded' && feedback_action === 'quero_comprar') {
        await upsertPref({
          uid,
          productTypeKey: normalizedSignalKey,
          patch: {
            product_type_key: normalizedSignalKey,
            itemKey: normalizedSignalKey,
            excludedFromHouse: false,
            ignorar_reposicao: false,
            isSpot: false,
            is_spot: false,
            isRecurring: true,
            is_recurring: true,
            agora_nao_consecutive_votes: 0,
            snoozed_until: null,
            reactivated_by_feedback: 'quero_comprar',
            reactivated_at: nowIso,
            updatedAt: nowIso,
            updated_at: nowIso,
          },
        });
        preferenceUpserted = true;
        reactivatedByQueroComprar = true;
      } else if (
        hasValidCanonicalKey &&
        (event === 'item_preference_updated' || event === 'item_recategorized') &&
        preference
      ) {
        const patch: Record<string, unknown> = {
          product_type_key: normalizedSignalKey,
          itemKey: normalizedSignalKey,
          ...preference,
          updatedAt: nowIso,
          updated_at: nowIso,
        };
        if (preference.excludedFromHouse === true || preference.ignorar_reposicao === true) {
          patch.excludedFromHouse = true;
          patch.ignorar_reposicao = true;
        }
        await upsertPref({
          uid,
          productTypeKey: normalizedSignalKey,
          patch,
        });
        preferenceUpserted = true;
      }

      const queueStore = deps?.getZeroTouchQueueStore
        ? deps.getZeroTouchQueueStore()
        : new FirestoreZeroTouchQueueStore();

      const isRealFirestoreQueue = queueStore instanceof FirestoreZeroTouchQueueStore;
      const hasImmediateDrainRunner = Boolean(
        isRealFirestoreQueue ||
          deps?.drainUserQueue ||
          deps?.getRecalculateUserStore ||
          deps?.zeroTouchRunnerDeps,
      );

      // Em produção (Cloud Run scale-to-zero) ou quando há runner configurado, drena imediatamente
      // antes de encerrar a requisição (salvo quando o caller pede explicitamente `immediate: false`).
      const shouldDrainImmediately =
        immediate === false
          ? false
          : immediate === true
            ? true
            : hasImmediateDrainRunner;

      const effectiveDebounceMs = shouldDrainImmediately
        ? 0
        : (debounce_ms ?? DEFAULT_USER_SIGNAL_DEBOUNCE_MS);
      const isSessionClosed = event === 'shopping_session_closed';
      const isDirectReceipt = event === 'receipt_written_direct';

      const job = await queueStore.enqueueOrCoalesceJob({
        uid,
        triggerSource: 'user_signal',
        needsCommercialEnrich: false,
        needsDeduplication: false,
        needsPropagation: isDirectReceipt,
        needsSessionFeedback: isSessionClosed,
        needsRecalculate: true,
        debounceMs: effectiveDebounceMs,
      });

      let drainStatus:
        | 'completed'
        | 'coalesced'
        | 'deferred'
        | 'timeout_queued'
        | 'failed_queued' = 'deferred';
      let recalculatedImmediately = false;
      let metricsWritten: number | undefined;
      let finalJobStatus = job.status;

      if (shouldDrainImmediately) {
        const timeoutMs = Math.max(
          250,
          Math.trunc(deps?.signalImmediateDrainTimeoutMs ?? DEFAULT_USER_SIGNAL_DRAIN_TIMEOUT_MS),
        );
        const { promise: drainPromise, joinedInFlight } = runCoalescedImmediateDrain(
          uid,
          queueStore,
        );

        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const timeoutSentinel = Symbol('user_signal_drain_timeout');

        try {
          const outcome = await Promise.race([
            drainPromise,
            new Promise<typeof timeoutSentinel>((resolve) => {
              timeoutHandle = setTimeout(() => resolve(timeoutSentinel), timeoutMs);
            }),
          ]);

          if (outcome === timeoutSentinel) {
            drainStatus = 'timeout_queued';
            // Evita unhandled rejection caso o drain termine após o timeout da resposta HTTP
            void drainPromise.catch(() => {});
          } else {
            const matchedJob = outcome.jobs.find((j) => j.uid === uid) ?? outcome.jobs[0];
            if (outcome.failed_count > 0 && outcome.completed_count === 0) {
              drainStatus = 'failed_queued';
            } else {
              recalculatedImmediately =
                matchedJob?.summary?.recalculate_executed === true || outcome.completed_count > 0;
              metricsWritten = matchedJob?.summary?.recalculate_metrics_written;
              drainStatus = joinedInFlight ? 'coalesced' : 'completed';
              if (recalculatedImmediately) {
                finalJobStatus = 'completed';
              }
            }
          }
        } catch {
          drainStatus = 'failed_queued';
        } finally {
          if (timeoutHandle !== undefined) {
            clearTimeout(timeoutHandle);
          }
        }
      }

      sendSuccess(res, 202, {
        accepted: true,
        uid,
        event,
        job_id: job.id,
        status: finalJobStatus,
        scheduled_after: job.scheduled_after,
        batch_signal_count: job.batch_receipt_count,
        needs_recalculate: job.needs_recalculate,
        needs_session_feedback: job.needs_session_feedback === true,
        recalculated_immediately: recalculatedImmediately,
        drain_status: drainStatus,
        ...(typeof metricsWritten === 'number' ? { metrics_written: metricsWritten } : {}),
        ...(preferenceUpserted ? { preference_upserted: true } : {}),
        ...(feedbackPersisted ? { feedback_persisted: true } : {}),
        ...(reactivatedByQueroComprar ? { reactivated_by_quero_comprar: true } : {}),
      });
    } catch {
      sendError(
        res,
        500,
        'USER_SIGNAL_ENQUEUE_ERROR',
        'Não foi possível enfileirar o sinal Zero-Touch para recálculo.',
      );
    }
  };
}

/**
 * Monta um Express Router compatível com `server.ts`, Cloud Run e Cloud Functions v2.
 */
export function createCoreHttpRouter(deps?: HttpHandlerDeps): Router {
  const router = express.Router();

  const ingestPurchase = createIngestPurchaseHandler({
    getStore: deps?.getIngestPurchaseStore,
    apiToken: deps?.apiToken,
    allowedOrigins: deps?.allowedOrigins,
    curationAiSuggester: deps?.curationAiSuggester,
    curationAiBatchSuggester: deps?.curationAiBatchSuggester,
    enableAiFallback: deps?.enableAiFallback,
  });

  const recalculateUser = createRecalculateUserHandler({
    getStore: deps?.getRecalculateUserStore,
    apiToken: deps?.apiToken,
    allowedOrigins: deps?.allowedOrigins,
  });

  const userSignal = createUserSignalHandler(deps);

  const sendRetiredCoreRoute = (req: Request, res: Response): void => {
    applyUserSignalCorsHeaders(req, res, deps?.allowedOrigins);
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    sendError(res, 410, 'GONE', `Rota aposentada nesta versão do Recompra Core: ${req.path}.`);
  };

  router.get('/health', createHealthHandler());
  router.all(['/ingest-preview', '/reprocess', '/urgency-evaluate'], sendRetiredCoreRoute);
  router.options('/ingest-purchase', ingestPurchase);
  router.post('/ingest-purchase', ingestPurchase);
  router.options('/recalculate-user', recalculateUser);
  router.post('/recalculate-user', recalculateUser);
  router.options('/user-signal', userSignal);
  router.post('/user-signal', userSignal);

  return router;
}

export const healthHandler = createHealthHandler();
export const ingestPreviewHandler = createIngestPreviewHandler();
export const reprocessHandler = createReprocessHandler();
export const urgencyEvaluateHandler = createUrgencyEvaluateHandler();
export const userSignalHandler = createUserSignalHandler();
