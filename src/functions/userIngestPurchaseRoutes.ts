import crypto from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { ThinkingLevel, Type } from '@google/genai';
import { z } from 'zod';
import { getDb, getFirebaseApp } from '../config/firebase.ts';
import {
  CURATION_GEMINI_MODEL,
  executeWithConfiguredGeminiClient,
  extractErrorHttpStatus,
} from '../engines/curationAiSuggester.ts';
import { recordExternalApiCall } from '../services/apiTelemetryService.ts';
import { renderPromptTemplate, resolveActivePrompt } from '../services/promptRegistryService.ts';
import {
  isGenericStorePlaceholder,
  normalizarSupermercado,
  resolveSafePurchaseValorTotal,
} from '../engines/ingestion.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  applyIngestPurchaseCorsHeaders,
  executeIngestPurchase,
  FirestoreIngestPurchaseStore,
  type ExecuteIngestPurchaseOptions,
  type IngestPurchaseSource,
  type IngestPurchaseStore,
} from './ingestPurchase.ts';
import {
  executeRecalculateUser,
  FirestoreRecalculateUserStore,
  type RecalculateUserStore,
  type RecalculateUserSummary,
} from './recalculateUser.ts';
import type { VerifiedFirebaseUser } from './userOnboardingRoutes.ts';
import { validateSafePublicHttpUrl } from './userNfceQrRoutes.ts';
import {
  extractFiscalReceiptFromMediaWithGemini,
  extractOfficialSefazUrlsFromText,
  extractValidFiscalAccessKeysFromText,
  extractXmlFilesFromZipBuffer,
  validateFiscalAccessKeyMod11,
  type GeminiMediaFiscalExtraction,
} from '../services/nfInboxEmailService.ts';
import {
  normalizeSefazSpNfceAccessKey44,
  parseSefazXmlDocument,
  type ParsedSefazXmlDocument,
} from '../services/sefazFiscalDetailsService.ts';
import {
  computeNfceRetryBackoffMs,
  DEFAULT_NFCE_RETRY_MAX_ATTEMPTS,
  FirestoreZeroTouchQueueStore,
  NFCE_RETRY_BACKOFF_SCHEDULE_MS,
  type ZeroTouchQueueStore,
} from '../services/zeroTouchQueueService.ts';

export type UserIngestSourceChannel = 'gmail_oauth' | 'mobile_upload';
export type UserIngestPurchaseStatus = 'ingested' | 'queued_retry' | 'already_exists';

export interface UserIngestPurchaseResponse {
  ok: true;
  status: UserIngestPurchaseStatus;
  purchase_id: string;
  items_count: number;
  store_name: string | null;
  total_amount: number;
}

export interface UserIngestDedupLookup {
  findExistingPurchase(
    uid: string,
    criteria: {
      messageId?: string | null;
      accessKey44?: string | null;
      purchaseHash?: string | null;
    },
  ): Promise<{ compraId: string; doc: Record<string, unknown> } | null>;
}

export interface UserIngestPurchaseRoutesDeps {
  verifyFirebaseIdToken?: (idToken: string) => Promise<VerifiedFirebaseUser | null>;
  getIngestStore?: () => IngestPurchaseStore;
  dedupLookup?: UserIngestDedupLookup;
  ingestOptions?: ExecuteIngestPurchaseOptions;
  recalculateStore?: RecalculateUserStore;
  recalculateUser?: (params: {
    uid: string;
    reference_date: string;
  }) => Promise<RecalculateUserSummary>;
  zeroTouchQueueStore?: ZeroTouchQueueStore;
  extractMediaWithGemini?: (params: {
    buffer: Buffer;
    mimeType: string;
    filename: string;
  }) => Promise<GeminiMediaFiscalExtraction | null>;
  extractTextWithGemini?: (params: {
    rawText: string;
    emailSubject?: string;
    emailFrom?: string;
    emailDate?: string;
  }) => Promise<GeminiMediaFiscalExtraction | null>;
  allowedOrigins?: ReadonlyArray<string>;
  envSource?: NodeJS.ProcessEnv;
  nowFn?: () => Date;
}

const SAFE_UID_REGEX = /^[a-zA-Z0-9._:@-]{1,128}$/;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_XML_BYTES = 5 * 1024 * 1024;
const SUPPORTED_MEDIA_MIMES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

export const UserIngestAttachmentSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mime_type: z.string().trim().min(1).max(120),
  base64_data: z.string().trim().min(1).max(12_000_000),
});

export const UserIngestPurchaseBodySchema = z
  .object({
    source_channel: z.enum(['gmail_oauth', 'mobile_upload']),
    message_id: z.string().trim().min(1).max(200).optional(),
    email_subject: z.string().trim().max(500).optional(),
    email_from: z.string().trim().max(320).optional(),
    email_date: z.string().trim().max(80).optional(),
    nf_url: z.string().trim().max(2048).optional(),
    raw_text: z.string().max(200_000).optional(),
    attachments: z.array(UserIngestAttachmentSchema).max(8).optional(),
  })
  .refine(
    (data) =>
      Boolean(
        (data.nf_url && data.nf_url.trim().length > 0) ||
          (data.raw_text && data.raw_text.trim().length > 0) ||
          (data.attachments && data.attachments.length > 0),
      ),
    {
      message:
        'Informe ao menos uma fonte fiscal: nf_url, raw_text ou attachments (XML/ZIP/PDF/imagem).',
    },
  );

export type UserIngestPurchaseBody = z.infer<typeof UserIngestPurchaseBodySchema>;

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

function decodeBase64Flexible(raw: string): Buffer {
  const cleaned = raw
    .trim()
    .replace(/^data:[^;]+;base64,/i, '')
    .replace(/\s+/g, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const pad = cleaned.length % 4;
  const padded = pad === 0 ? cleaned : cleaned + '='.repeat(4 - pad);
  return Buffer.from(padded, 'base64');
}

function stripHtmlForText(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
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

function extractPurchaseTotalAmount(
  doc: Record<string, unknown>,
  items: ReadonlyArray<Record<string, unknown>>,
  urlNfce?: string | null,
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

function normalizeDateDayIso(raw: unknown, fallbackIso: string): string {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsedMs = Date.parse(raw.trim());
    if (Number.isFinite(parsedMs)) {
      return new Date(parsedMs).toISOString();
    }
  }
  return fallbackIso;
}

function computePurchaseDedupHash(params: {
  uid: string;
  accessKey44?: string | null;
  nfUrl?: string | null;
  storeName?: string | null;
  emissionDateIso?: string | null;
  totalAmount?: number | null;
  items?: ReadonlyArray<Record<string, unknown>>;
  rawTextFallback?: string | null;
}): string {
  if (params.accessKey44) {
    return crypto
      .createHash('sha256')
      .update(`key|${params.uid}|${params.accessKey44}`)
      .digest('hex');
  }

  const normalizedStore = (params.storeName ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 60);

  const dayKey =
    typeof params.emissionDateIso === 'string' && params.emissionDateIso.length >= 10
      ? params.emissionDateIso.slice(0, 10)
      : '';

  const totalCents =
    typeof params.totalAmount === 'number' && Number.isFinite(params.totalAmount)
      ? Math.round(params.totalAmount * 100)
      : 0;

  const itemTokens = (params.items ?? [])
    .map((it) => {
      const desc = String(it.descricao ?? it.descricaoOriginal ?? it.nome ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '')
        .slice(0, 48);
      const qty = Number(it.quantidade ?? 1);
      const qtyKey = Number.isFinite(qty) ? Math.round(qty * 1000) : 1000;
      return `${desc}:${qtyKey}`;
    })
    .filter((token) => token.length > 2)
    .sort()
    .slice(0, 60);

  const basePayload =
    itemTokens.length > 0
      ? `items|${params.uid}|${normalizedStore}|${dayKey}|${totalCents}|${itemTokens.join('|')}`
      : params.nfUrl
        ? `url|${params.uid}|${params.nfUrl.trim()}`
        : `text|${params.uid}|${normalizedStore}|${dayKey}|${totalCents}|${(params.rawTextFallback ?? '').slice(0, 500)}`;

  return crypto.createHash('sha256').update(basePayload).digest('hex');
}

const TEXT_RECEIPT_EXTRACTION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    is_fiscal_receipt: {
      type: Type.BOOLEAN,
      description:
        'true somente se o texto representar uma compra real de supermercado/varejo, nota fiscal, cupom fiscal ou pedido/recibo digital com itens comprados.',
    },
    chave_acesso: {
      type: Type.STRING,
      nullable: true,
      description: 'Chave de acesso fiscal de exatamente 44 dígitos numéricos, se presente.',
    },
    estabelecimento: {
      type: Type.STRING,
      nullable: true,
      description: 'Nome comercial/fantasia do estabelecimento/supermercado emissor.',
    },
    cnpj_emissor: {
      type: Type.STRING,
      nullable: true,
      description: 'CNPJ do emissor (somente 14 dígitos), se presente.',
    },
    data_emissao: {
      type: Type.STRING,
      nullable: true,
      description: 'Data da compra/emissão no formato YYYY-MM-DD, se presente.',
    },
    valor_total: {
      type: Type.NUMBER,
      nullable: true,
      description: 'Valor total pago na compra em reais.',
    },
    itens: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          descricao: { type: Type.STRING },
          quantidade: { type: Type.NUMBER },
          unidade: { type: Type.STRING },
          valor_unitario: { type: Type.NUMBER, nullable: true },
          valor_total: { type: Type.NUMBER, nullable: true },
        },
        required: ['descricao', 'quantidade', 'unidade'],
      },
    },
  },
  required: ['is_fiscal_receipt', 'itens'],
};

export async function extractFiscalReceiptFromTextWithGemini(
  params: {
    rawText: string;
    emailSubject?: string;
    emailFrom?: string;
    emailDate?: string;
  },
  options?: { envSource?: NodeJS.ProcessEnv },
): Promise<GeminiMediaFiscalExtraction | null> {
  const cleanedText = stripHtmlForText(params.rawText).slice(0, 24_000);
  if (cleanedText.length < 15) return null;

  const emailMetadataLines = [
    params.emailSubject ? `Assunto do e-mail: ${params.emailSubject}` : null,
    params.emailFrom ? `Remetente: ${params.emailFrom}` : null,
    params.emailDate ? `Data do e-mail: ${params.emailDate}` : null,
  ]
    .filter(Boolean)
    .join('\n');

  const activePrompt = await resolveActivePrompt('core_nf_text_extract');
  const renderedContents = renderPromptTemplate(activePrompt.user_template, {
    email_metadata_lines: emailMetadataLines,
    receipt_text: cleanedText,
  });
  const startedAt = Date.now();

  try {
    const execution = await executeWithConfiguredGeminiClient(
      (ai) =>
        ai.models.generateContent({
          model: CURATION_GEMINI_MODEL,
          contents: renderedContents,
          config: {
            systemInstruction: activePrompt.system_instruction,
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            responseMimeType: 'application/json',
            responseSchema: TEXT_RECEIPT_EXTRACTION_SCHEMA,
          },
        }),
      { envSource: options?.envSource },
    );

    if (!execution.configured) return null;

    recordExternalApiCall({
      provider: 'gemini_ai',
      operation: 'nf_text_extract',
      ok: true,
      httpStatus: 200,
      latencyMs: Date.now() - startedAt,
    });

    const outText = (execution.value.text ?? '').trim();
    if (!outText) return null;
    const parsed = JSON.parse(outText) as Partial<GeminiMediaFiscalExtraction>;
    if (parsed.is_fiscal_receipt !== true) return null;

    const validKey = validateFiscalAccessKeyMod11(parsed.chave_acesso ?? '');
    const rawCnpj =
      typeof parsed.cnpj_emissor === 'string' ? parsed.cnpj_emissor.replace(/\D/g, '') : '';
    const itens = Array.isArray(parsed.itens)
      ? parsed.itens
          .filter((it) => it && typeof it.descricao === 'string' && it.descricao.trim().length > 0)
          .map((it) => ({
            descricao: it.descricao.trim(),
            quantidade:
              typeof it.quantidade === 'number' &&
              Number.isFinite(it.quantidade) &&
              it.quantidade > 0
                ? it.quantidade
                : 1,
            unidade:
              typeof it.unidade === 'string' && it.unidade.trim().length > 0
                ? it.unidade.trim().toUpperCase()
                : 'UN',
            valor_unitario:
              typeof it.valor_unitario === 'number' && Number.isFinite(it.valor_unitario)
                ? it.valor_unitario
                : null,
            valor_total:
              typeof it.valor_total === 'number' && Number.isFinite(it.valor_total)
                ? it.valor_total
                : null,
          }))
      : [];

    return {
      is_fiscal_receipt: true,
      chave_acesso: validKey,
      estabelecimento:
        typeof parsed.estabelecimento === 'string' &&
        !isGenericStorePlaceholder(parsed.estabelecimento)
          ? parsed.estabelecimento.trim()
          : null,
      cnpj_emissor: rawCnpj.length === 14 ? rawCnpj : null,
      data_emissao:
        typeof parsed.data_emissao === 'string' &&
        /^\d{4}-\d{2}-\d{2}/.test(parsed.data_emissao.trim())
          ? parsed.data_emissao.trim()
          : null,
      valor_total:
        typeof parsed.valor_total === 'number' && Number.isFinite(parsed.valor_total)
          ? parsed.valor_total
          : null,
      itens,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'erro desconhecido';
    recordExternalApiCall({
      provider: 'gemini_ai',
      operation: 'nf_text_extract',
      ok: false,
      httpStatus: extractErrorHttpStatus(err) ?? null,
      latencyMs: Date.now() - startedAt,
      errorMessage: errMsg,
    });
    return null;
  }
}

function buildPurchaseFromParsedXml(
  parsed: ParsedSefazXmlDocument,
  meta: {
    sourceChannel: UserIngestSourceChannel;
    messageId?: string;
    emailSubject?: string;
    emailFrom?: string;
    emailDateIso: string;
  },
): Record<string, unknown> {
  const friendlyStore = parsed.displayName
    ? normalizarSupermercado(parsed.displayName) || parsed.displayName
    : 'Estabelecimento';

  const itens = parsed.items.map((item) => ({
    descricao: item.xProd,
    descricaoOriginal: item.xProd,
    codigo: item.cProd ?? undefined,
    cProd: item.cProd ?? undefined,
    ean: item.gtin ?? undefined,
    gtin: item.gtin ?? undefined,
    gtin_source: item.gtin ? 'sefaz' : undefined,
    ncm: item.ncm ?? undefined,
    cest: item.cest ?? undefined,
    cfop: item.cfop ?? undefined,
    quantidade: item.qCom ?? 1,
    unidade: item.uCom ?? 'UN',
    valorUnitario: item.vUnNet ?? item.vUnCom ?? undefined,
    valorTotal: item.vNet ?? item.vProd ?? undefined,
    vProd: item.vProd ?? undefined,
    vDesc: item.vDesc ?? undefined,
    preco_liquido: item.vNet ?? undefined,
    preco_unitario_liquido: item.vUnNet ?? undefined,
  }));

  const emissionDate = parsed.dataEmissao ?? meta.emailDateIso;
  return {
    origem: meta.sourceChannel === 'gmail_oauth' ? 'Gmail' : 'MobileUpload',
    source_channel: meta.sourceChannel,
    estabelecimento: friendlyStore,
    mercado: friendlyStore,
    supermercado: friendlyStore,
    rede: friendlyStore,
    ...(parsed.nomeFantasia ? { nome_fantasia: parsed.nomeFantasia } : {}),
    ...(parsed.razaoSocial ? { razao_social: parsed.razaoSocial } : {}),
    ...(parsed.emitterCnpj ? { cnpj_emissor: parsed.emitterCnpj } : {}),
    ...(parsed.accessKey44 ? { chave_acesso: parsed.accessKey44 } : {}),
    data: emissionDate,
    data_emissao: emissionDate,
    ...(parsed.valorTotal !== null
      ? { valor_total: parsed.valorTotal, valorTotal: parsed.valorTotal }
      : {}),
    ...(parsed.valorDescontos !== null ? { valor_descontos: parsed.valorDescontos } : {}),
    ...(meta.messageId
      ? { gmail_message_id: meta.messageId, source_message_id: meta.messageId }
      : {}),
    ...(meta.emailSubject ? { email_subject: meta.emailSubject } : {}),
    ...(meta.emailFrom ? { email_from: meta.emailFrom } : {}),
    sefaz_fiscal_source: 'xml_user_ingest',
    itens,
  };
}

interface ExtractedUserPurchaseCandidate {
  extractionMethod:
    | 'xml_attachment'
    | 'zip_xml_attachment'
    | 'nf_url'
    | 'raw_text_sefaz'
    | 'pdf_text_key'
    | 'gemini_media_ocr'
    | 'gemini_text_receipt';
  ingestSource: IngestPurchaseSource;
  accessKey44: string | null;
  sefazUrl: string | null;
  purchase: Record<string, unknown>;
}

async function extractPurchaseCandidateFromPayload(
  body: UserIngestPurchaseBody,
  safeNfUrl: string | null,
  nowIso: string,
  deps?: Pick<
    UserIngestPurchaseRoutesDeps,
    'extractMediaWithGemini' | 'extractTextWithGemini' | 'envSource'
  >,
): Promise<ExtractedUserPurchaseCandidate | null> {
  const emailDateIso = normalizeDateDayIso(body.email_date, nowIso);
  const attachments = body.attachments ?? [];

  // 1A) Anexo XML direto (NF-e 55 / NFC-e 65)
  for (const att of attachments) {
    const mimeLower = att.mime_type.toLowerCase();
    const isXml = /\.xml$/i.test(att.filename) || mimeLower.includes('xml');
    if (!isXml) continue;
    const buf = decodeBase64Flexible(att.base64_data);
    if (buf.length === 0 || buf.length > MAX_XML_BYTES) continue;
    const xmlText = buf.toString('utf8');
    if (!/<(?:[a-z0-9]+:)?(?:nfeProc|NFe|infNFe|det)\b/i.test(xmlText)) continue;
    const parsed = parseSefazXmlDocument(xmlText);
    if (parsed.items.length > 0 || parsed.accessKey44) {
      const validKey = parsed.accessKey44
        ? (validateFiscalAccessKeyMod11(parsed.accessKey44) ?? parsed.accessKey44)
        : null;
      return {
        extractionMethod: 'xml_attachment',
        ingestSource: 'xml',
        accessKey44: validKey,
        sefazUrl: safeNfUrl,
        purchase: buildPurchaseFromParsedXml(parsed, {
          sourceChannel: body.source_channel,
          messageId: body.message_id,
          emailSubject: body.email_subject,
          emailFrom: body.email_from,
          emailDateIso,
        }),
      };
    }
  }

  // 1B) Anexo ZIP contendo XML fiscal
  for (const att of attachments) {
    const mimeLower = att.mime_type.toLowerCase();
    const isZip =
      /\.zip$/i.test(att.filename) ||
      mimeLower === 'application/zip' ||
      mimeLower === 'application/x-zip-compressed';
    if (!isZip) continue;
    const buf = decodeBase64Flexible(att.base64_data);
    const xmlEntries = extractXmlFilesFromZipBuffer(buf);
    for (const entry of xmlEntries) {
      const parsed = parseSefazXmlDocument(entry.content);
      if (parsed.items.length > 0 || parsed.accessKey44) {
        const validKey = parsed.accessKey44
          ? (validateFiscalAccessKeyMod11(parsed.accessKey44) ?? parsed.accessKey44)
          : null;
        return {
          extractionMethod: 'zip_xml_attachment',
          ingestSource: 'xml',
          accessKey44: validKey,
          sefazUrl: safeNfUrl,
          purchase: buildPurchaseFromParsedXml(parsed, {
            sourceChannel: body.source_channel,
            messageId: body.message_id,
            emailSubject: body.email_subject,
            emailFrom: body.email_from,
            emailDateIso,
          }),
        };
      }
    }
  }

  // 2) URL NFC-e/SAT informada em `nf_url` OU URL oficial SEFAZ / chave Módulo 11 em `raw_text`
  const rawText = body.raw_text ?? '';
  const strippedText = rawText ? stripHtmlForText(rawText) : '';
  const textSearchCorpus = [rawText, strippedText].filter(Boolean).join('\n');
  const textSefazUrls = extractOfficialSefazUrlsFromText(textSearchCorpus);
  const textKeys = extractValidFiscalAccessKeysFromText(textSearchCorpus);

  const chosenUrl = safeNfUrl ?? textSefazUrls[0] ?? null;
  const keyFromUrl = chosenUrl
    ? (extractValidFiscalAccessKeysFromText(chosenUrl)[0] ??
        normalizeSefazSpNfceAccessKey44(chosenUrl))
    : null;
  const chosenKey = keyFromUrl ?? textKeys[0] ?? null;

  if (chosenUrl || chosenKey) {
    return {
      extractionMethod: safeNfUrl ? 'nf_url' : 'raw_text_sefaz',
      ingestSource: body.source_channel === 'gmail_oauth' ? 'gmail' : 'nfce',
      accessKey44: chosenKey,
      sefazUrl: chosenUrl,
      purchase: {
        origem: body.source_channel === 'gmail_oauth' ? 'Gmail' : 'MobileUpload',
        source_channel: body.source_channel,
        estabelecimento: 'Cupom Fiscal (processando...)',
        data: emailDateIso,
        data_emissao: emailDateIso,
        valorTotal: 0,
        ...(chosenKey ? { chave_acesso: chosenKey } : {}),
        ...(chosenUrl ? { urlNFCe: chosenUrl, urlNfe: chosenUrl, qr_url: chosenUrl } : {}),
        ...(body.message_id
          ? { gmail_message_id: body.message_id, source_message_id: body.message_id }
          : {}),
        ...(body.email_subject ? { email_subject: body.email_subject } : {}),
        ...(body.email_from ? { email_from: body.email_from } : {}),
        itens: [],
      },
    };
  }

  // 3) Anexo PDF ou imagem (camada textual gratuita -> fallback multimodal gemini-3.5-flash-lite)
  const mediaExtractor =
    deps?.extractMediaWithGemini ??
    ((p: { buffer: Buffer; mimeType: string; filename: string }) =>
      extractFiscalReceiptFromMediaWithGemini(p, { envSource: deps?.envSource }));

  for (const att of attachments) {
    const mimeLower = att.mime_type.toLowerCase();
    const inferredMime = SUPPORTED_MEDIA_MIMES.has(mimeLower)
      ? mimeLower
      : /\.pdf$/i.test(att.filename)
        ? 'application/pdf'
        : /\.jpe?g$/i.test(att.filename)
          ? 'image/jpeg'
          : /\.png$/i.test(att.filename)
            ? 'image/png'
            : /\.webp$/i.test(att.filename)
              ? 'image/webp'
              : '';

    if (!inferredMime || !SUPPORTED_MEDIA_MIMES.has(inferredMime)) continue;
    const buf = decodeBase64Flexible(att.base64_data);
    if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) continue;

    if (inferredMime === 'application/pdf') {
      const latin1 = buf.toString('latin1');
      const pdfKeys = extractValidFiscalAccessKeysFromText(latin1);
      const pdfUrls = extractOfficialSefazUrlsFromText(latin1);
      if (pdfKeys.length > 0 || pdfUrls.length > 0) {
        const pdfUrl = pdfUrls[0] ?? null;
        const pdfKey =
          pdfKeys[0] ??
          (pdfUrl
            ? (extractValidFiscalAccessKeysFromText(pdfUrl)[0] ??
                normalizeSefazSpNfceAccessKey44(pdfUrl))
            : null);
        return {
          extractionMethod: 'pdf_text_key',
          ingestSource: body.source_channel === 'gmail_oauth' ? 'gmail' : 'mobile_import',
          accessKey44: pdfKey,
          sefazUrl: pdfUrl,
          purchase: {
            origem: body.source_channel === 'gmail_oauth' ? 'Gmail' : 'MobileUpload',
            source_channel: body.source_channel,
            estabelecimento: 'Cupom Fiscal (processando...)',
            data: emailDateIso,
            data_emissao: emailDateIso,
            valorTotal: 0,
            ...(pdfKey ? { chave_acesso: pdfKey } : {}),
            ...(pdfUrl ? { urlNFCe: pdfUrl, urlNfe: pdfUrl, qr_url: pdfUrl } : {}),
            ...(body.message_id
              ? { gmail_message_id: body.message_id, source_message_id: body.message_id }
              : {}),
            ...(body.email_subject ? { email_subject: body.email_subject } : {}),
            ...(body.email_from ? { email_from: body.email_from } : {}),
            itens: [],
          },
        };
      }
    }

    const ocr = await mediaExtractor({
      buffer: buf,
      mimeType: inferredMime,
      filename: att.filename,
    });
    if (ocr && ocr.is_fiscal_receipt && (ocr.chave_acesso || ocr.itens.length > 0)) {
      const friendlyStore = ocr.estabelecimento
        ? normalizarSupermercado(ocr.estabelecimento) || ocr.estabelecimento
        : 'Estabelecimento';
      const emissionDate = ocr.data_emissao ?? emailDateIso;
      return {
        extractionMethod: 'gemini_media_ocr',
        ingestSource: body.source_channel === 'gmail_oauth' ? 'gmail' : 'mobile_import',
        accessKey44: ocr.chave_acesso,
        sefazUrl: null,
        purchase: {
          origem: body.source_channel === 'gmail_oauth' ? 'Gmail' : 'MobileUpload',
          source_channel: body.source_channel,
          estabelecimento: friendlyStore,
          mercado: friendlyStore,
          supermercado: friendlyStore,
          rede: friendlyStore,
          ...(ocr.cnpj_emissor ? { cnpj_emissor: ocr.cnpj_emissor } : {}),
          ...(ocr.chave_acesso ? { chave_acesso: ocr.chave_acesso } : {}),
          data: emissionDate,
          data_emissao: emissionDate,
          ...(ocr.valor_total !== null
            ? { valor_total: ocr.valor_total, valorTotal: ocr.valor_total }
            : {}),
          ...(body.message_id
            ? { gmail_message_id: body.message_id, source_message_id: body.message_id }
            : {}),
          ...(body.email_subject ? { email_subject: body.email_subject } : {}),
          ...(body.email_from ? { email_from: body.email_from } : {}),
          itens: ocr.itens.map((it) => ({
            descricao: it.descricao,
            descricaoOriginal: it.descricao,
            quantidade: it.quantidade,
            unidade: it.unidade,
            ...(it.valor_unitario !== null ? { valorUnitario: it.valor_unitario } : {}),
            ...(it.valor_total !== null ? { valorTotal: it.valor_total } : {}),
          })),
        },
      };
    }
  }

  // 4) Extração estruturada de recibo digital / corpo de e-mail via gemini-3.5-flash-lite
  if (strippedText.length >= 15) {
    const textExtractor =
      deps?.extractTextWithGemini ??
      ((p: {
        rawText: string;
        emailSubject?: string;
        emailFrom?: string;
        emailDate?: string;
      }) => extractFiscalReceiptFromTextWithGemini(p, { envSource: deps?.envSource }));

    const extracted = await textExtractor({
      rawText: strippedText,
      emailSubject: body.email_subject,
      emailFrom: body.email_from,
      emailDate: body.email_date,
    });

    if (
      extracted &&
      extracted.is_fiscal_receipt &&
      (extracted.chave_acesso || extracted.itens.length > 0)
    ) {
      const friendlyStore = extracted.estabelecimento
        ? normalizarSupermercado(extracted.estabelecimento) || extracted.estabelecimento
        : 'Estabelecimento';
      const emissionDate = extracted.data_emissao ?? emailDateIso;
      return {
        extractionMethod: 'gemini_text_receipt',
        ingestSource: body.source_channel === 'gmail_oauth' ? 'gmail' : 'mobile_import',
        accessKey44: extracted.chave_acesso,
        sefazUrl: null,
        purchase: {
          origem: body.source_channel === 'gmail_oauth' ? 'Gmail' : 'MobileUpload',
          source_channel: body.source_channel,
          estabelecimento: friendlyStore,
          mercado: friendlyStore,
          supermercado: friendlyStore,
          rede: friendlyStore,
          ...(extracted.cnpj_emissor ? { cnpj_emissor: extracted.cnpj_emissor } : {}),
          ...(extracted.chave_acesso ? { chave_acesso: extracted.chave_acesso } : {}),
          data: emissionDate,
          data_emissao: emissionDate,
          ...(extracted.valor_total !== null
            ? { valor_total: extracted.valor_total, valorTotal: extracted.valor_total }
            : {}),
          ...(body.message_id
            ? { gmail_message_id: body.message_id, source_message_id: body.message_id }
            : {}),
          ...(body.email_subject ? { email_subject: body.email_subject } : {}),
          ...(body.email_from ? { email_from: body.email_from } : {}),
          itens: extracted.itens.map((it) => ({
            descricao: it.descricao,
            descricaoOriginal: it.descricao,
            quantidade: it.quantidade,
            unidade: it.unidade,
            ...(it.valor_unitario !== null ? { valorUnitario: it.valor_unitario } : {}),
            ...(it.valor_total !== null ? { valorTotal: it.valor_total } : {}),
          })),
        },
      };
    }
  }

  return null;
}

class FirestoreUserIngestDedupLookup implements UserIngestDedupLookup {
  async findExistingPurchase(
    uid: string,
    criteria: {
      messageId?: string | null;
      accessKey44?: string | null;
      purchaseHash?: string | null;
    },
  ): Promise<{ compraId: string; doc: Record<string, unknown> } | null> {
    const db = getDb();
    const col = db.collection(`users/${uid}/compras`);

    if (criteria.accessKey44) {
      for (const field of ['chave_acesso', 'chaveAcesso', 'accessKey']) {
        const snap = await col
          .where(field, '==', criteria.accessKey44)
          .limit(1)
          .get()
          .catch(() => null);
        if (snap && !snap.empty) {
          const doc = snap.docs[0]!;
          return { compraId: doc.id, doc: doc.data() as Record<string, unknown> };
        }
      }
    }

    if (criteria.messageId) {
      for (const field of ['source_message_id', 'gmail_message_id']) {
        const snap = await col
          .where(field, '==', criteria.messageId)
          .limit(1)
          .get()
          .catch(() => null);
        if (snap && !snap.empty) {
          const doc = snap.docs[0]!;
          return { compraId: doc.id, doc: doc.data() as Record<string, unknown> };
        }
      }
    }

    if (criteria.purchaseHash) {
      const snap = await col
        .where('purchase_dedup_hash', '==', criteria.purchaseHash)
        .limit(1)
        .get()
        .catch(() => null);
      if (snap && !snap.empty) {
        const doc = snap.docs[0]!;
        return { compraId: doc.id, doc: doc.data() as Record<string, unknown> };
      }
    }

    return null;
  }
}

function isExistingPurchaseMaterialized(doc: Record<string, unknown>): boolean {
  const items = extractPurchaseItems(doc);
  if (items.length > 0) return true;
  if (doc.core_ingestion_status === 'completed') return true;
  return false;
}

/**
 * Rota self-service de ingestão de compras via Gmail pessoal conectado (OAuth Mobile) ou upload:
 * - `POST /api/users/ingest-purchase`
 *
 * Segurança:
 * - Autenticada estritamente via Firebase ID Token (`Authorization: Bearer <firebase_id_token>`);
 * - Extrai exclusivamente o `uid` verificado do token (jamais confia em `uid` vindo do body);
 * - Valida `nf_url` como HTTP(S) público (proteção SSRF);
 * - Deduplicação idempotente por chave de acesso (44 dígitos), `uid + message_id` e `purchase_dedup_hash`.
 */
export function createUserIngestPurchaseRouter(deps?: UserIngestPurchaseRoutesDeps): Router {
  const router = express.Router();
  const verifyFirebaseIdToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;
  const nowFn = deps?.nowFn ?? (() => new Date());

  router.options('/ingest-purchase', (req: Request, res: Response) => {
    applyIngestPurchaseCorsHeaders(req, res, deps?.allowedOrigins);
    res.status(204).end();
  });

  router.post('/ingest-purchase', async (req: Request, res: Response) => {
    applyIngestPurchaseCorsHeaders(req, res, deps?.allowedOrigins);

    const idToken = extractBearerToken(req);
    if (!idToken) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Cabeçalho Authorization: Bearer <firebase_id_token> é obrigatório.',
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

    // Estritamente o uid verificado do token — nunca confiar em uid vindo do body
    const uid = verifiedUser.uid.trim();

    const parsed = UserIngestPurchaseBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Payload inválido para POST /api/users/ingest-purchase.',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.') || 'body',
            message: issue.message,
          })),
        },
      });
      return;
    }

    const body = parsed.data;
    let safeNfUrl: string | null = null;
    if (body.nf_url && body.nf_url.trim().length > 0) {
      const validated = validateSafePublicHttpUrl(body.nf_url);
      if (!validated) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_NF_URL',
            message: 'nf_url deve ser uma URL HTTP(S) pública válida.',
          },
        });
        return;
      }
      safeNfUrl = validated;
    }

    try {
      const now = nowFn();
      const nowIso = now.toISOString();
      const ingestStore = deps?.getIngestStore
        ? deps.getIngestStore()
        : new FirestoreIngestPurchaseStore();
      const dedupLookup =
        deps?.dedupLookup ??
        (ingestStore instanceof FirestoreIngestPurchaseStore
          ? new FirestoreUserIngestDedupLookup()
          : undefined);

      // 1) Deduplicação rápida por `uid + message_id` ANTES de invocar Gemini/SEFAZ
      if (body.message_id) {
        const deterministicMsgPurchaseId = `${body.source_channel}_${sanitizeFirestoreDocId(body.message_id).slice(0, 80)}`;
        const existingByMsg =
          (dedupLookup
            ? await dedupLookup.findExistingPurchase(uid, { messageId: body.message_id })
            : null) ??
          (await ingestStore
            .getUserPurchase(uid, deterministicMsgPurchaseId)
            .then((doc) => (doc ? { compraId: deterministicMsgPurchaseId, doc } : null)));

        if (existingByMsg && isExistingPurchaseMaterialized(existingByMsg.doc)) {
          const existingItems = extractPurchaseItems(existingByMsg.doc);
          const response: UserIngestPurchaseResponse = {
            ok: true,
            status: 'already_exists',
            purchase_id: existingByMsg.compraId,
            items_count: existingItems.length,
            store_name: extractPurchaseStoreName(existingByMsg.doc),
            total_amount: extractPurchaseTotalAmount(existingByMsg.doc, existingItems),
          };
          res.status(200).json(response);
          return;
        }
      }

      // 2) Cascata de extração (XML -> ZIP/XML -> URL/Chave -> PDF/Imagem Gemini -> Texto Gemini)
      const candidate = await extractPurchaseCandidateFromPayload(body, safeNfUrl, nowIso, {
        extractMediaWithGemini: deps?.extractMediaWithGemini,
        extractTextWithGemini: deps?.extractTextWithGemini,
        envSource: deps?.envSource,
      });

      if (!candidate) {
        res.status(422).json({
          ok: false,
          error: {
            code: 'NO_FISCAL_DATA',
            message:
              'Nenhum dado fiscal ou recibo de compra reconhecível foi encontrado no payload enviado.',
          },
        });
        return;
      }

      const candidateItems = extractPurchaseItems(candidate.purchase);
      const candidateStoreName = extractPurchaseStoreName(candidate.purchase);
      const candidateTotalAmount = extractPurchaseTotalAmount(
        candidate.purchase,
        candidateItems,
        candidate.sefazUrl,
      );
      const candidateDateIso = normalizeDateDayIso(
        candidate.purchase.data_emissao ?? candidate.purchase.data,
        nowIso,
      );

      const purchaseHash = computePurchaseDedupHash({
        uid,
        accessKey44: candidate.accessKey44,
        nfUrl: candidate.sefazUrl,
        storeName: candidateStoreName,
        emissionDateIso: candidateDateIso,
        totalAmount: candidateTotalAmount,
        items: candidateItems,
        rawTextFallback: body.raw_text,
      });

      // 3) Deduplicação idempotente por chave de acesso (44 dígitos), message_id e hash da compra
      let existingMatch: { compraId: string; doc: Record<string, unknown> } | null = null;
      if (candidate.accessKey44 && ingestStore.findUserPurchaseByFiscalKey) {
        existingMatch = await ingestStore.findUserPurchaseByFiscalKey(uid, candidate.accessKey44);
      }
      if (!existingMatch && dedupLookup) {
        existingMatch = await dedupLookup.findExistingPurchase(uid, {
          messageId: body.message_id ?? null,
          accessKey44: candidate.accessKey44,
          purchaseHash,
        });
      }

      const deterministicPurchaseId = candidate.accessKey44
        ? `nfce_${candidate.accessKey44}`
        : body.message_id
          ? `${body.source_channel}_${sanitizeFirestoreDocId(body.message_id).slice(0, 80)}`
          : `${body.source_channel}_${purchaseHash.slice(0, 24)}`;

      if (!existingMatch) {
        const byId = await ingestStore.getUserPurchase(uid, deterministicPurchaseId);
        if (byId) {
          existingMatch = { compraId: deterministicPurchaseId, doc: byId };
        }
      }

      if (existingMatch && isExistingPurchaseMaterialized(existingMatch.doc)) {
        const existingItems = extractPurchaseItems(existingMatch.doc);
        const response: UserIngestPurchaseResponse = {
          ok: true,
          status: 'already_exists',
          purchase_id: existingMatch.compraId,
          items_count: existingItems.length,
          store_name: extractPurchaseStoreName(existingMatch.doc),
          total_amount: extractPurchaseTotalAmount(existingMatch.doc, existingItems),
        };
        res.status(200).json(response);
        return;
      }

      const purchaseId = existingMatch?.compraId ?? deterministicPurchaseId;

      // 4) Persiste documento inicial em `users/{uid}/compras/{purchaseId}` com rastreabilidade completa
      const purchaseRecord: Record<string, unknown> = {
        ...candidate.purchase,
        purchase_dedup_hash: purchaseHash,
        extraction_method: candidate.extractionMethod,
        source_channel: body.source_channel,
        ...(body.message_id
          ? { gmail_message_id: body.message_id, source_message_id: body.message_id }
          : {}),
        ...(existingMatch?.doc.core_ingestion_status === 'completed'
          ? { core_ingestion_status: 'reprocessing' }
          : {}),
      };
      await ingestStore.updateUserPurchase(uid, purchaseId, purchaseRecord);

      const effectiveQueueStore: ZeroTouchQueueStore | undefined =
        deps?.zeroTouchQueueStore ??
        deps?.ingestOptions?.zeroTouchQueueStore ??
        (ingestStore instanceof FirestoreIngestPurchaseStore
          ? new FirestoreZeroTouchQueueStore()
          : undefined);

      // 5) Reaproveita integralmente o pipeline canônico de ingestão do Core
      const ingestResult = await executeIngestPurchase(
        {
          uid,
          compraId: purchaseId,
          source: candidate.ingestSource,
          ...(candidate.accessKey44 ? { chave_acesso: candidate.accessKey44 } : {}),
          ...(candidate.sefazUrl ? { urlNFCe: candidate.sefazUrl } : {}),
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

      const updatedPurchase =
        (await ingestStore.getUserPurchase(uid, purchaseId)) ?? purchaseRecord;
      const finalItems = extractPurchaseItems(updatedPurchase);
      const finalStoreName = extractPurchaseStoreName(updatedPurchase);
      const finalTotalAmount = extractPurchaseTotalAmount(
        updatedPurchase,
        finalItems,
        candidate.sefazUrl,
      );
      const finalItemsCount = finalItems.length;

      let finalStatus: UserIngestPurchaseStatus;
      if (finalItemsCount > 0) {
        finalStatus = 'ingested';
        // Recálculo imediato de `metricas_previsoes` (blindado contra Cloud Run scale-to-zero)
        try {
          if (deps?.recalculateUser) {
            await deps.recalculateUser({ uid, reference_date: nowIso });
          } else if (deps?.recalculateStore) {
            await executeRecalculateUser({ uid, reference_date: nowIso }, deps.recalculateStore);
          } else if (ingestStore instanceof FirestoreIngestPurchaseStore) {
            await executeRecalculateUser(
              { uid, reference_date: nowIso },
              new FirestoreRecalculateUserStore(),
            );
          }
        } catch {
          // Recálculo imediato é complementar à fila durável `pipeline_jobs`
        }
      } else {
        // Sem itens ainda (ex.: SEFAZ-SP ainda não propagou o cupom): agenda retry exponencial 5m/15m/60m
        finalStatus = 'queued_retry';
        const firstBackoffMs = computeNfceRetryBackoffMs(1, NFCE_RETRY_BACKOFF_SCHEDULE_MS);
        let nextRetryAtIso = new Date(now.getTime() + firstBackoffMs).toISOString();

        if (effectiveQueueStore?.enqueueNfceRetryJob) {
          try {
            const retryJob = await effectiveQueueStore.enqueueNfceRetryJob(
              {
                uid,
                purchaseId,
                accessKey: candidate.accessKey44,
                urlNfce: candidate.sefazUrl,
                attempt: 1,
                maxAttempts: DEFAULT_NFCE_RETRY_MAX_ATTEMPTS,
                backoffScheduleMs: NFCE_RETRY_BACKOFF_SCHEDULE_MS,
                lastReason: 'SEFAZ-SP e Infosimples retornaram 0 itens na 1ª tentativa (user-ingest).',
              },
              { now },
            );
            nextRetryAtIso = retryJob.scheduled_after;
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
          nfce_last_retry_reason:
            'SEFAZ-SP e Infosimples retornaram 0 itens na 1ª tentativa (user-ingest).',
        });
      }

      const response: UserIngestPurchaseResponse = {
        ok: true,
        status: finalStatus,
        purchase_id: purchaseId,
        items_count: finalItemsCount,
        store_name: finalStoreName,
        total_amount: finalTotalAmount,
      };
      res.status(200).json(response);
    } catch (error) {
      const isBadInput = error instanceof RangeError;
      res.status(isBadInput ? 400 : 500).json({
        ok: false,
        error: {
          code: isBadInput ? 'INVALID_IDENTIFIER' : 'USER_INGEST_PURCHASE_ERROR',
          message: isBadInput
            ? error.message
            : 'Erro interno ao processar ingestão de compra do usuário.',
        },
      });
    }
  });

  return router;
}
