import express, { type Request, type Response, type Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { getFirebaseApp } from '../config/firebase.ts';
import {
  isGenericStorePlaceholder,
  normalizarSupermercado,
  resolveSafePurchaseValorTotal,
} from '../engines/ingestion.ts';
import {
  applyIngestPurchaseCorsHeaders,
  executeIngestPurchase,
  FirestoreIngestPurchaseStore,
  type ExecuteIngestPurchaseOptions,
  type IngestPurchaseStore,
} from './ingestPurchase.ts';
import {
  executeRecalculateUser,
  FirestoreRecalculateUserStore,
  type RecalculateUserStore,
  type RecalculateUserSummary,
} from './recalculateUser.ts';
import type { VerifiedFirebaseUser } from './userOnboardingRoutes.ts';
import {
  computeNfceRetryBackoffMs,
  DEFAULT_NFCE_RETRY_MAX_ATTEMPTS,
  FirestoreZeroTouchQueueStore,
  NFCE_RETRY_BACKOFF_SCHEDULE_MS,
  type ZeroTouchQueueStore,
} from '../services/zeroTouchQueueService.ts';
import {
  normalizeSefazSpNfceAccessKey44,
  resolveValidatedNfceEmissionDate,
} from '../services/sefazFiscalDetailsService.ts';

export type NfceQrProcessStatus = 'processed' | 'queued' | 'already_processed';

export interface NfceQrProcessResponse {
  ok: true;
  status: NfceQrProcessStatus;
  store_name: string | null;
  total_value: number;
  items_count: number;
  data?: string | null;
  data_emissao?: string | null;
  dhEmi?: string | null;
  data_emissao_pendente?: boolean;
  next_retry_at?: string | null;
  retry_max_attempts?: number;
}

export interface UserNfceQrRoutesDeps {
  verifyFirebaseIdToken?: (idToken: string) => Promise<VerifiedFirebaseUser | null>;
  getIngestStore?: () => IngestPurchaseStore;
  ingestOptions?: ExecuteIngestPurchaseOptions;
  recalculateStore?: RecalculateUserStore;
  recalculateUser?: (params: {
    uid: string;
    reference_date: string;
  }) => Promise<RecalculateUserSummary>;
  zeroTouchQueueStore?: ZeroTouchQueueStore;
  allowedOrigins?: ReadonlyArray<string>;
  nowFn?: () => Date;
}

const SAFE_UID_REGEX = /^[a-zA-Z0-9._:@-]{1,128}$/;
const SAFE_PURCHASE_ID_REGEX = /^[a-zA-Z0-9._:-]{1,128}$/;

export const NfceQrProcessBodySchema = z.object({
  purchaseId: z
    .string()
    .trim()
    .min(1, 'purchaseId é obrigatório.')
    .max(128, 'purchaseId excede o limite permitido.')
    .regex(SAFE_PURCHASE_ID_REGEX, 'purchaseId contém caracteres inválidos.'),
  accessKey: z.string().trim().max(80).optional(),
  urlNFCe: z.string().trim().max(1024).optional(),
});

function extractBearerToken(req: Request): string | null {
  const auth = req.header('authorization')?.trim() ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : null;
}

async function defaultVerifyFirebaseIdToken(
  idToken: string,
): Promise<VerifiedFirebaseUser | null> {
  try {
    const decoded = await getAuth(getFirebaseApp()).verifyIdToken(idToken);
    if (!decoded?.uid || typeof decoded.uid !== 'string') {
      return null;
    }
    return {
      uid: decoded.uid,
      email: typeof decoded.email === 'string' ? decoded.email : undefined,
      name: typeof decoded.name === 'string' ? decoded.name : undefined,
    };
  } catch {
    return null;
  }
}

function isBlockedPrivateHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (/^127\./.test(host) || /^10\./.test(host) || /^169\.254\./.test(host) || /^192\.168\./.test(host)) {
    return true;
  }
  const match172 = host.match(/^172\.(\d{1,3})\./);
  if (match172) {
    const secondOctet = Number.parseInt(match172[1] ?? '', 10);
    if (secondOctet >= 16 && secondOctet <= 31) return true;
  }
  if (/^(fc|fd|fe80):/i.test(host)) {
    return true;
  }
  return false;
}

export function validateSafePublicHttpUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (isBlockedPrivateHost(parsed.hostname)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function readFirstNonEmptyString(
  doc: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): string {
  for (const key of keys) {
    const value = doc[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return '';
}

function extractPurchaseItems(doc: Record<string, unknown>): Array<Record<string, unknown>> {
  const raw = Array.isArray(doc.itens)
    ? doc.itens
    : Array.isArray(doc.items)
      ? doc.items
      : [];
  return raw.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === 'object' && entry !== null && !Array.isArray(entry),
  );
}

function extractPurchaseStoreName(doc: Record<string, unknown>): string | null {
  const candidates = [
    'estabelecimento',
    'supermercado',
    'mercado',
    'nome_fantasia',
    'razao_social',
    'rede',
    'store_name',
    'storeName',
  ];
  for (const field of candidates) {
    const raw = readFirstNonEmptyString(doc, [field]);
    if (raw && !isGenericStorePlaceholder(raw)) {
      return normalizarSupermercado(raw) || raw;
    }
  }
  return null;
}

function extractPurchaseTotalValue(
  doc: Record<string, unknown>,
  items: ReadonlyArray<Record<string, unknown>>,
  urlNfce?: string,
): number {
  const resolution = resolveSafePurchaseValorTotal({
    currentTotal: doc.valor_total ?? doc.valorTotal ?? doc.total,
    items,
    urlNfce:
      urlNfce ||
      readFirstNonEmptyString(doc, ['urlNFCe', 'url_nfce', 'urlNfe', 'qr_url', 'sefaz_url']),
  });
  return resolution.value !== null && Number.isFinite(resolution.value) && resolution.value > 0
    ? resolution.value
    : 0;
}

function extractValidatedPurchaseEmissionFields(
  doc: Record<string, unknown>,
  accessKey: string | null,
  now: Date,
): {
  data: string | null;
  data_emissao: string | null;
  dhEmi: string | null;
  data_emissao_pendente: boolean;
} {
  const existingDataEmissao = readFirstNonEmptyString(doc, ['data_emissao', 'dataEmissao']);
  const existingData = readFirstNonEmptyString(doc, ['data', 'dataCompra', 'date']);
  const existingDhEmi = readFirstNonEmptyString(doc, ['dhEmi', 'dh_emi']);
  const rawDocAccessKey = readFirstNonEmptyString(doc, [
    'chave_acesso',
    'chaveAcesso',
    'accessKey',
    'urlNFCe',
    'url_nfce',
    'urlNfe',
    'qr_url',
  ]);
  const docAccessKeyDigits = rawDocAccessKey.replace(/\D+/g, '');
  const resolvedAccessKey =
    accessKey ??
    normalizeSefazSpNfceAccessKey44(rawDocAccessKey) ??
    (docAccessKeyDigits.length === 44 ? docAccessKeyDigits : null);

  const resolution = resolveValidatedNfceEmissionDate({
    existingDataEmissao,
    existingData,
    existingDhEmi,
    accessKey: resolvedAccessKey,
    now,
    logger: { warn: (msg: string) => console.warn(`[userNfceQrRoutes] ${msg}`) },
  });

  const isPending = doc.data_emissao_pendente === true || resolution.aammMismatch;
  if (resolution.dataEmissao && !isPending) {
    return {
      data: resolution.dataEmissao,
      data_emissao: resolution.dataEmissao,
      dhEmi: resolution.dhEmi ?? resolution.dataEmissao,
      data_emissao_pendente: false,
    };
  }

  return {
    data: null,
    data_emissao: null,
    dhEmi: null,
    data_emissao_pendente: isPending,
  };
}

/**
 * Avalia se a nota fiscal já foi completamente processada (idempotência estrita):
 * exige itens extraídos, valor total > 0, emitente não genérico e evidência de
 * ingestão/enriquecimento anterior — evitando reconsultas desnecessárias à Infosimples.
 */
export function isNfcePurchaseAlreadyProcessed(doc: Record<string, unknown>): {
  alreadyProcessed: boolean;
  storeName: string | null;
  totalValue: number;
  itemsCount: number;
} {
  const items = extractPurchaseItems(doc);
  const storeName = extractPurchaseStoreName(doc);
  const totalValue = extractPurchaseTotalValue(doc, items);
  const itemsCount = items.length;

  const hasValidData = itemsCount > 0 && totalValue > 0 && storeName !== null;
  if (!hasValidData) {
    return {
      alreadyProcessed: false,
      storeName,
      totalValue,
      itemsCount,
    };
  }

  const ingestionCompleted = doc.core_ingestion_status === 'completed';
  const hasSefazSource =
    typeof doc.sefaz_fiscal_source === 'string' && doc.sefaz_fiscal_source.trim().length > 0;
  const hasInfosimplesTimestamp =
    typeof doc.sefaz_infosimples_enriched_at === 'string' &&
    doc.sefaz_infosimples_enriched_at.trim().length > 0;
  const allItemsClassified = items.every(
    (item) =>
      (typeof item.catalog_id === 'string' && item.catalog_id.trim().length > 0) ||
      (typeof item.product_type_key === 'string' && item.product_type_key.trim().length > 0) ||
      (typeof item.classified_at === 'string' && item.classified_at.trim().length > 0),
  );

  return {
    alreadyProcessed:
      ingestionCompleted || hasSefazSource || hasInfosimplesTimestamp || allItemsClassified,
    storeName,
    totalValue,
    itemsCount,
  };
}

/**
 * Rota self-service de processamento automático de QR Code NFC-e acionada pelo Recompra Mobile:
 * - `POST /api/users/nfce-qr-process`
 *
 * Segurança:
 * - Autenticada estritamente via Firebase ID Token (`Authorization: Bearer <idToken>`);
 * - Usa exclusivamente o `uid` verificado do token (nunca confia em `uid` vindo do body);
 * - Valida pertencimento estrito em `users/{uid}/compras/{purchaseId}`.
 *
 * Fluxo:
 * 1. Idempotência: se a nota já tiver sido processada com itens, emitente real e valor válido,
 *    retorna imediatamente `200 OK` com `status: "already_processed"` sem reconsultar a Infosimples;
 * 2. Reaproveita `executeIngestPurchase` (SEFAZ-SP HTTP + fallback econômico Infosimples +
 *    ingestão/enriquecimento + atualização de `estabelecimento`/`valorTotal` + promoção de GTIN +
 *    enfileiramento `pipeline_jobs`);
 * 3. Executa reconciliação Zero-Touch (`pipeline_jobs` / `executeRecalculateUser(uid)`);
 * 4. Retorna `200 OK` com `{ ok: true, status, store_name, total_value, items_count }`.
 */
export function createUserNfceQrRouter(deps?: UserNfceQrRoutesDeps): Router {
  const router = express.Router();
  const verifyFirebaseIdToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;
  const nowFn = deps?.nowFn ?? (() => new Date());

  router.options('/nfce-qr-process', (req: Request, res: Response) => {
    applyIngestPurchaseCorsHeaders(req, res, deps?.allowedOrigins);
    res.status(204).end();
  });

  router.post('/nfce-qr-process', async (req: Request, res: Response) => {
    applyIngestPurchaseCorsHeaders(req, res, deps?.allowedOrigins);

    const idToken = extractBearerToken(req);
    if (!idToken) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Cabeçalho Authorization: Bearer <Firebase ID Token> é obrigatório.',
        },
      });
      return;
    }

    const verifiedUser = await verifyFirebaseIdToken(idToken);
    if (!verifiedUser?.uid || !SAFE_UID_REGEX.test(verifiedUser.uid.trim())) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Firebase ID Token inválido ou expirado.',
        },
      });
      return;
    }

    // Estritamente o uid do token verificado — jamais confiar em uid enviado no body
    const uid = verifiedUser.uid.trim();

    const parsed = NfceQrProcessBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Payload inválido para POST /api/users/nfce-qr-process.',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.') || 'body',
            message: issue.message,
          })),
        },
      });
      return;
    }

    const { purchaseId } = parsed.data;
    const rawAccessKey = parsed.data.accessKey?.trim() || '';
    const rawUrlNfce = parsed.data.urlNFCe?.trim() || '';

    let safeUrlNfce: string | undefined;
    if (rawUrlNfce.length > 0) {
      const validatedUrl = validateSafePublicHttpUrl(rawUrlNfce);
      if (!validatedUrl) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_NFCE_URL',
            message: 'urlNFCe deve ser uma URL HTTP(S) pública válida.',
          },
        });
        return;
      }
      safeUrlNfce = validatedUrl;
    }

    const normalizedAccessKey =
      normalizeSefazSpNfceAccessKey44(rawAccessKey) ??
      (rawAccessKey.replace(/\D+/g, '').length === 44 ? rawAccessKey.replace(/\D+/g, '') : null) ??
      (safeUrlNfce ? normalizeSefazSpNfceAccessKey44(safeUrlNfce) : null);

    try {
      const ingestStore = deps?.getIngestStore
        ? deps.getIngestStore()
        : new FirestoreIngestPurchaseStore();

      // Verifica estritamente que o documento pertence ao uid autenticado em users/{uid}/compras/{purchaseId}
      const existingPurchase = await ingestStore.getUserPurchase(uid, purchaseId);
      if (!existingPurchase) {
        res.status(404).json({
          ok: false,
          error: {
            code: 'PURCHASE_NOT_FOUND',
            message: `Compra ${purchaseId} não encontrada para o usuário autenticado.`,
          },
        });
        return;
      }

      // Idempotência estrita: evita reconsultar SEFAZ/Infosimples quando a nota já está completa
      const preCheck = isNfcePurchaseAlreadyProcessed(existingPurchase);
      if (preCheck.alreadyProcessed) {
        const emissionFields = extractValidatedPurchaseEmissionFields(
          existingPurchase,
          normalizedAccessKey,
          nowFn(),
        );
        const response: NfceQrProcessResponse = {
          ok: true,
          status: 'already_processed',
          store_name: preCheck.storeName,
          total_value: preCheck.totalValue,
          items_count: preCheck.itemsCount,
          data: emissionFields.data,
          data_emissao: emissionFields.data_emissao,
          dhEmi: emissionFields.dhEmi,
          ...(emissionFields.data_emissao_pendente ? { data_emissao_pendente: true } : {}),
        };
        res.status(200).json(response);
        return;
      }

      // Garante que chave de acesso / urlNFCe enviadas pelo Mobile fiquem salvas no documento
      // e limpa eventual status `completed` residual de tentativa anterior incompleta (0 itens)
      const prePatch: Record<string, unknown> = {};
      if (
        normalizedAccessKey &&
        !readFirstNonEmptyString(existingPurchase, ['chave_acesso', 'chaveAcesso', 'accessKey'])
      ) {
        prePatch.chave_acesso = normalizedAccessKey;
      }
      if (
        safeUrlNfce &&
        !readFirstNonEmptyString(existingPurchase, ['urlNFCe', 'url_nfce', 'urlNfe', 'qr_url'])
      ) {
        prePatch.urlNFCe = safeUrlNfce;
      }
      if (existingPurchase.core_ingestion_status === 'completed') {
        prePatch.core_ingestion_status = 'reprocessing';
      }
      if (Object.keys(prePatch).length > 0) {
        await ingestStore.updateUserPurchase(uid, purchaseId, prePatch);
      }

      const effectiveQueueStore: ZeroTouchQueueStore | undefined =
        deps?.zeroTouchQueueStore ??
        deps?.ingestOptions?.zeroTouchQueueStore ??
        (ingestStore instanceof FirestoreIngestPurchaseStore
          ? new FirestoreZeroTouchQueueStore()
          : undefined);

      const ingestResult = await executeIngestPurchase(
        {
          uid,
          compraId: purchaseId,
          source: 'nfce',
          ...(normalizedAccessKey ? { chave_acesso: normalizedAccessKey } : {}),
          ...(safeUrlNfce ? { urlNFCe: safeUrlNfce } : {}),
        },
        ingestStore,
        {
          ...deps?.ingestOptions,
          ...(effectiveQueueStore ? { zeroTouchQueueStore: effectiveQueueStore } : {}),
        },
      );

      if (ingestResult.status === 404) {
        res.status(404).json({
          ok: false,
          error: ingestResult.error,
        });
        return;
      }

      // Lê o documento atualizado para refletir exatamente estabelecimento, valorTotal e itens persistidos
      const updatedPurchase =
        (await ingestStore.getUserPurchase(uid, purchaseId)) ?? existingPurchase;
      const finalItems = extractPurchaseItems(updatedPurchase);
      const finalStoreName = extractPurchaseStoreName(updatedPurchase);
      const finalTotalValue = extractPurchaseTotalValue(updatedPurchase, finalItems, safeUrlNfce);
      const finalItemsCount = finalItems.length;

      let finalStatus: NfceQrProcessStatus;
      let nextRetryAtIso: string | null = null;
      const now = nowFn();
      const nowIso = now.toISOString();

      if (ingestResult.body.idempotentReplay === true && finalItemsCount > 0 && finalTotalValue > 0) {
        finalStatus = 'already_processed';
      } else if (finalItemsCount > 0) {
        finalStatus = 'processed';
      } else {
        // Sem itens extraídos ainda (ex.: SEFAZ-SP ainda não propagou o cupom recém-emitido):
        // marca `pending_retry` e agenda retry automático com backoff exponencial (5m -> 15m -> 60m).
        finalStatus = 'queued';
        const firstBackoffMs = computeNfceRetryBackoffMs(1, NFCE_RETRY_BACKOFF_SCHEDULE_MS);
        nextRetryAtIso = new Date(now.getTime() + firstBackoffMs).toISOString();

        if (effectiveQueueStore?.enqueueNfceRetryJob) {
          try {
            const retryJob = await effectiveQueueStore.enqueueNfceRetryJob(
              {
                uid,
                purchaseId,
                accessKey: normalizedAccessKey,
                urlNfce: safeUrlNfce ?? null,
                attempt: 1,
                maxAttempts: DEFAULT_NFCE_RETRY_MAX_ATTEMPTS,
                backoffScheduleMs: NFCE_RETRY_BACKOFF_SCHEDULE_MS,
                lastReason: 'SEFAZ-SP e Infosimples retornaram 0 itens na 1ª tentativa.',
              },
              { now },
            );
            nextRetryAtIso = retryJob.scheduled_after;
          } catch {
            // Não-bloqueante: mantém metadata de retry na compra
          }
        } else if (effectiveQueueStore) {
          try {
            await effectiveQueueStore.enqueueOrCoalesceJob(
              {
                uid,
                triggerSource: 'nfce_pending_retry',
                dirtyCatalogIds: [],
                issuerNetwork: null,
                needsCommercialEnrich: false,
                needsDeduplication: false,
                needsPropagation: false,
                needsRecalculate: true,
              },
              { now },
            );
          } catch {
            // Não-bloqueante
          }
        }

        await ingestStore.updateUserPurchase(uid, purchaseId, {
          core_ingestion_status: 'pending_retry',
          nfce_retry_attempt: 0,
          nfce_retry_max_attempts: DEFAULT_NFCE_RETRY_MAX_ATTEMPTS,
          nfce_next_retry_at: nextRetryAtIso,
          nfce_last_retry_at: nowIso,
          nfce_last_retry_reason: 'SEFAZ-SP e Infosimples retornaram 0 itens na 1ª tentativa.',
        });
      }

      // Dispara reconciliação Zero-Touch imediata quando itens foram extraídos
      if (finalStatus === 'processed') {
        try {
          if (deps?.recalculateUser) {
            await deps.recalculateUser({ uid, reference_date: nowIso });
          } else if (deps?.recalculateStore) {
            await executeRecalculateUser({ uid, reference_date: nowIso }, deps.recalculateStore);
          } else if (ingestStore instanceof FirestoreIngestPurchaseStore) {
            const recalcStore = new FirestoreRecalculateUserStore();
            await executeRecalculateUser({ uid, reference_date: nowIso }, recalcStore);
          }
        } catch {
          // Recálculo imediato é complementar à fila durável pipeline_jobs já enfileirada
        }
      }

      const finalEmissionFields = extractValidatedPurchaseEmissionFields(
        updatedPurchase,
        normalizedAccessKey,
        now,
      );

      const response: NfceQrProcessResponse = {
        ok: true,
        status: finalStatus,
        store_name: finalStoreName,
        total_value: finalTotalValue,
        items_count: finalItemsCount,
        data: finalEmissionFields.data,
        data_emissao: finalEmissionFields.data_emissao,
        dhEmi: finalEmissionFields.dhEmi,
        ...(finalEmissionFields.data_emissao_pendente ? { data_emissao_pendente: true } : {}),
        ...(finalStatus === 'queued'
          ? {
              next_retry_at: nextRetryAtIso,
              retry_max_attempts: DEFAULT_NFCE_RETRY_MAX_ATTEMPTS,
            }
          : {}),
      };
      res.status(200).json(response);
    } catch (error) {
      const isBadInput = error instanceof RangeError;
      res.status(isBadInput ? 400 : 500).json({
        ok: false,
        error: {
          code: isBadInput ? 'INVALID_IDENTIFIER' : 'NFCE_QR_PROCESS_ERROR',
          message: isBadInput
            ? error.message
            : 'Erro interno ao processar QR Code NFC-e.',
        },
      });
    }
  });

  return router;
}
