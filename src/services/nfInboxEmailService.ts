import zlib from 'node:zlib';
import { getAuth } from 'firebase-admin/auth';
import type { Firestore } from 'firebase-admin/firestore';
import { ThinkingLevel, Type } from '@google/genai';
import { getDb, getFirebaseApp } from '../config/firebase.ts';
import {
  CURATION_GEMINI_MODEL,
  executeWithConfiguredGeminiClient,
  extractErrorHttpStatus,
} from '../engines/curationAiSuggester.ts';
import { recordExternalApiCall } from './apiTelemetryService.ts';
import {
  isGenericStorePlaceholder,
  normalizarSupermercado,
  resolveFriendlyEmitterName,
} from '../engines/ingestion.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  executeIngestPurchase,
  FirestoreIngestPurchaseStore,
  type ExecuteIngestPurchaseOptions,
  type IngestPurchaseStore,
} from '../functions/ingestPurchase.ts';
import {
  normalizeSefazSpNfceAccessKey44,
  parseSefazXmlDocument,
  type ParsedSefazXmlDocument,
} from './sefazFiscalDetailsService.ts';
import {
  drainZeroTouchQueue,
  FirestoreZeroTouchQueueStore,
  type DrainZeroTouchQueueResult,
  type ZeroTouchRunnerDeps,
} from './zeroTouchQueueService.ts';
import { resolveActivePrompt } from './promptRegistryService.ts';

export const INBOUND_EMAIL_RECEIPTS_COLLECTION = 'inbound_email_receipts';
export const NF_INBOX_STATE_COLLECTION = 'config';
export const NF_INBOX_STATE_DOC_ID = 'nf_inbox_state';
export const DEFAULT_NF_INBOX_EMAIL = 'nf.recompra@gmail.com';
export const DEFAULT_NF_INBOX_POLL_MAX_MESSAGES = 15;

export const GMAIL_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GMAIL_API_BASE_URL = 'https://gmail.googleapis.com/gmail/v1/users/me';

export const NF_INBOX_LABELS = {
  processed: 'Recompra/Processado',
  duplicate: 'Recompra/Duplicado',
  unmatchedSender: 'Recompra/NaoCadastrado',
  quarantine: 'Recompra/Quarentena',
  noFiscalData: 'Recompra/SemNota',
} as const;

const MAX_ZIP_BYTES = 10 * 1024 * 1024;
const MAX_UNZIPPED_TOTAL_BYTES = 5 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 10;
const MAX_ZIP_COMPRESSION_RATIO = 50;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const CLAIM_LEASE_MS = 5 * 60_000;

const SUPPORTED_MEDIA_MIMES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

const VALID_IBGE_UF_CODES = new Set([
  '11', '12', '13', '14', '15', '16', '17',
  '21', '22', '23', '24', '25', '26', '27', '28', '29',
  '31', '32', '33', '35',
  '41', '42', '43',
  '50', '51', '52', '53',
]);

export type InboundEmailStatus =
  | 'processing'
  | 'processed'
  | 'duplicate_receipt'
  | 'unmatched_sender'
  | 'rejected_spoofing'
  | 'no_fiscal_data'
  | 'error';

export type InboundExtractionMethod =
  | 'xml_attachment'
  | 'zip_xml_attachment'
  | 'sefaz_url'
  | 'access_key_body'
  | 'pdf_text_key'
  | 'gemini_media_ocr'
  | 'none';

export interface NfInboxConfig {
  configured: boolean;
  inboxEmail: string;
  clientId: string | null;
  clientSecret: string | null;
  refreshToken: string | null;
  maxMessagesPerPoll: number;
  missingEnvVars: string[];
}

export interface NfInboxPublicConfigStatus {
  configured: boolean;
  inbox_email: string;
  max_messages_per_poll: number;
  missing_env_vars: string[];
}

export interface EmailAuthEvaluation {
  passed: boolean;
  rejectedSpoofing: boolean;
  spf: string | null;
  dkim: string | null;
  dmarc: string | null;
  verdict: 'pass' | 'fail' | 'not_present';
}

export interface InboundEmailReceiptRecord {
  id: string;
  gmail_message_id: string;
  gmail_thread_id: string | null;
  from_email: string | null;
  from_raw: string | null;
  subject: string | null;
  received_at: string | null;
  auth_verdict: EmailAuthEvaluation['verdict'];
  auth_spf: string | null;
  auth_dkim: string | null;
  auth_dmarc: string | null;
  uid: string | null;
  status: InboundEmailStatus;
  extraction_method: InboundExtractionMethod;
  chave_acesso: string | null;
  compra_id: string | null;
  items_count: number;
  label_applied: string | null;
  error: string | null;
  lease_until: string | null;
  created_at: string;
  updated_at: string;
  processed_at: string | null;
}

export interface NfInboxStateRecord {
  last_poll_at: string | null;
  last_poll_trigger: 'cron' | 'manual' | 'internal' | null;
  last_poll_status: 'ok' | 'unconfigured' | 'error' | null;
  last_poll_error: string | null;
  last_poll_summary: {
    messages_scanned: number;
    processed: number;
    duplicates: number;
    unmatched_sender: number;
    rejected_spoofing: number;
    no_fiscal_data: number;
    errors: number;
    zero_touch_drained_uids: string[];
  } | null;
  totals: {
    processed: number;
    duplicates: number;
    unmatched_sender: number;
    rejected_spoofing: number;
    no_fiscal_data: number;
    errors: number;
  };
  updated_at: string;
}

export interface NfInboxStatusResponse {
  ok: true;
  config: NfInboxPublicConfigStatus;
  state: NfInboxStateRecord | null;
  recent_receipts: InboundEmailReceiptRecord[];
}

export interface NfInboxPollResult {
  ok: boolean;
  configured: boolean;
  inbox_email: string;
  trigger: 'cron' | 'manual' | 'internal';
  messages_scanned: number;
  processed: number;
  duplicates: number;
  unmatched_sender: number;
  rejected_spoofing: number;
  no_fiscal_data: number;
  skipped_already_handled: number;
  errors: number;
  zero_touch_drained_uids: string[];
  details: Array<{
    gmail_message_id: string;
    from_email: string | null;
    uid: string | null;
    status: InboundEmailStatus;
    extraction_method: InboundExtractionMethod;
    chave_acesso: string | null;
    compra_id: string | null;
    items_count: number;
    error: string | null;
  }>;
  duration_ms: number;
  error?: string;
}

export interface GmailMessageHeader {
  name: string;
  value: string;
}

export interface GmailMessagePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailMessageHeader[];
  body?: {
    attachmentId?: string;
    size?: number;
    data?: string;
  };
  parts?: GmailMessagePart[];
}

export interface GmailMessageFull {
  id: string;
  threadId?: string;
  internalDate?: string;
  labelIds?: string[];
  snippet?: string;
  payload?: GmailMessagePart;
}

export interface NfInboxGmailClient {
  listUnreadMessageIds(maxResults: number): Promise<string[]>;
  getMessage(messageId: string): Promise<GmailMessageFull>;
  getAttachmentBuffer(messageId: string, attachmentId: string): Promise<Buffer>;
  applyLabelAndMarkRead(messageId: string, labelName: string): Promise<string | null>;
}

export interface NfInboxStore {
  claimMessage(
    messageId: string,
    meta: Partial<InboundEmailReceiptRecord>,
    now: Date,
  ): Promise<{ claimed: boolean; existing: InboundEmailReceiptRecord | null }>;
  finalizeMessage(
    messageId: string,
    patch: Partial<InboundEmailReceiptRecord>,
  ): Promise<InboundEmailReceiptRecord>;
  findUserUidByEmail(normalizedEmail: string): Promise<string | null>;
  listRecentReceipts(limit?: number): Promise<InboundEmailReceiptRecord[]>;
  getInboxState(): Promise<NfInboxStateRecord | null>;
  recordPollState(
    trigger: 'cron' | 'manual' | 'internal',
    result: Pick<
      NfInboxPollResult,
      | 'ok'
      | 'configured'
      | 'messages_scanned'
      | 'processed'
      | 'duplicates'
      | 'unmatched_sender'
      | 'rejected_spoofing'
      | 'no_fiscal_data'
      | 'errors'
      | 'zero_touch_drained_uids'
      | 'error'
    >,
    nowIso: string,
  ): Promise<NfInboxStateRecord>;
}

export interface GeminiMediaFiscalExtraction {
  is_fiscal_receipt: boolean;
  chave_acesso: string | null;
  estabelecimento: string | null;
  cnpj_emissor: string | null;
  data_emissao: string | null;
  valor_total: number | null;
  itens: Array<{
    descricao: string;
    quantidade: number;
    unidade: string;
    valor_unitario: number | null;
    valor_total: number | null;
  }>;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface PollNfInboxDeps {
  envSource?: NodeJS.ProcessEnv;
  fetchFn?: FetchLike;
  gmailClient?: NfInboxGmailClient;
  store?: NfInboxStore;
  ingestStore?: IngestPurchaseStore;
  ingestOptions?: ExecuteIngestPurchaseOptions;
  extractMediaWithGemini?: (params: {
    buffer: Buffer;
    mimeType: string;
    filename: string;
  }) => Promise<GeminiMediaFiscalExtraction | null>;
  drainZeroTouchQueueFn?: (options: {
    limit?: number;
    force?: boolean;
    uid?: string;
  }) => Promise<DrainZeroTouchQueueResult>;
  zeroTouchRunnerDeps?: ZeroTouchRunnerDeps;
  nowFn?: () => Date;
}

// =============================================================================
// 1. CONFIGURAÇÃO E SANITIZAÇÃO DE ERROS (ZERO SEGREDOS EM LOGS/RESPOSTAS)
// =============================================================================

export function resolveNfInboxConfig(
  envSource: NodeJS.ProcessEnv = process.env,
): NfInboxConfig {
  const inboxEmail = (envSource.NF_INBOX_EMAIL ?? '').trim() || DEFAULT_NF_INBOX_EMAIL;
  const clientId = (envSource.NF_INBOX_CLIENT_ID ?? '').trim() || null;
  const clientSecret = (envSource.NF_INBOX_CLIENT_SECRET ?? '').trim() || null;
  const refreshToken = (envSource.NF_INBOX_REFRESH_TOKEN ?? '').trim() || null;

  const missingEnvVars: string[] = [];
  if (!clientId) missingEnvVars.push('NF_INBOX_CLIENT_ID');
  if (!clientSecret) missingEnvVars.push('NF_INBOX_CLIENT_SECRET');
  if (!refreshToken) missingEnvVars.push('NF_INBOX_REFRESH_TOKEN');

  const rawMax = Number(envSource.NF_INBOX_POLL_MAX_MESSAGES ?? DEFAULT_NF_INBOX_POLL_MAX_MESSAGES);
  const maxMessagesPerPoll =
    Number.isFinite(rawMax) && rawMax >= 1
      ? Math.min(50, Math.trunc(rawMax))
      : DEFAULT_NF_INBOX_POLL_MAX_MESSAGES;

  return {
    configured: missingEnvVars.length === 0,
    inboxEmail,
    clientId,
    clientSecret,
    refreshToken,
    maxMessagesPerPoll,
    missingEnvVars,
  };
}

export function getNfInboxPublicConfigStatus(
  envSource: NodeJS.ProcessEnv = process.env,
): NfInboxPublicConfigStatus {
  const cfg = resolveNfInboxConfig(envSource);
  return {
    configured: cfg.configured,
    inbox_email: cfg.inboxEmail,
    max_messages_per_poll: cfg.maxMessagesPerPoll,
    missing_env_vars: cfg.missingEnvVars,
  };
}

export function sanitizeInboxErrorMessage(
  rawMessage: string,
  secrets: ReadonlyArray<string | null | undefined> = [],
): string {
  let clean = rawMessage || 'Erro ao comunicar com a caixa fiscal.';
  for (const secret of secrets) {
    if (secret && secret.trim().length >= 4) {
      clean = clean.split(secret.trim()).join('[REDACTED]');
    }
  }
  clean = clean.replace(/(refresh_token|client_secret|access_token|token)=([^&\s]+)/gi, '$1=[REDACTED]');
  return clean.slice(0, 320);
}

// =============================================================================
// 2. VALIDAÇÃO MÓDULO 11 (CHAVE 44 DÍGITOS), URLS SEFAZ, ANTI-SPOOFING E ZIP
// =============================================================================

/**
 * Valida estritamente uma chave de acesso NF-e (modelo 55) ou NFC-e (modelo 65)
 * de 44 dígitos pelo algoritmo oficial Módulo 11 + UF IBGE + mês válido.
 */
export function validateFiscalAccessKeyMod11(rawKey: unknown): string | null {
  if (typeof rawKey !== 'string') return null;
  const digits = rawKey.replace(/\D/g, '');
  if (digits.length !== 44) return null;

  const uf = digits.slice(0, 2);
  if (!VALID_IBGE_UF_CODES.has(uf)) return null;

  const month = Number.parseInt(digits.slice(4, 6), 10);
  if (!Number.isFinite(month) || month < 1 || month > 12) return null;

  const model = digits.slice(20, 22);
  if (model !== '55' && model !== '65') return null;

  let weight = 2;
  let sum = 0;
  for (let i = 42; i >= 0; i -= 1) {
    const digit = digits.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return null;
    sum += digit * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  const expectedDv = remainder < 2 ? 0 : 11 - remainder;
  const actualDv = digits.charCodeAt(43) - 48;
  if (actualDv !== expectedDv) return null;

  return digits;
}

/**
 * Gera uma chave de 44 dígitos com DV Módulo 11 válido a partir de 43 dígitos (útil para testes).
 */
export function computeFiscalAccessKeyMod11Digit(first43Digits: string): string {
  let weight = 2;
  let sum = 0;
  for (let i = 42; i >= 0; i -= 1) {
    sum += (first43Digits.charCodeAt(i) - 48) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  return String(remainder < 2 ? 0 : 11 - remainder);
}

/**
 * Valida estritamente se uma URL pertence a um portal oficial SEFAZ/Fazenda `.gov.br`
 * (bloqueia esquemas inseguros, IPs privados/loopback e domínios arbitrários).
 */
export function isOfficialSefazUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith('.gov.br')) return false;
    return /(?:^|\.)(fazenda|sefaz|nfce|nfe|sefin|sef|sefa|sat|economia|receita)\./.test(host);
  } catch {
    return false;
  }
}

export function extractOfficialSefazUrlsFromText(text: string): string[] {
  if (!text) return [];
  const candidates = text.match(/https?:\/\/[^\s"'<>()]+/gi) ?? [];
  const results: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const cleaned = raw
      .replace(/&amp;/gi, '&')
      .replace(/[.,;!?]+$/, '')
      .trim();
    if (!isOfficialSefazUrl(cleaned)) continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      results.push(cleaned);
    }
  }
  return results;
}

export function extractValidFiscalAccessKeysFromText(text: string): string[] {
  if (!text) return [];
  const results: string[] = [];
  const seen = new Set<string>();

  // 1) Chaves contíguas de 44 dígitos
  const contiguous = text.match(/(?<!\d)\d{44}(?!\d)/g) ?? [];
  for (const match of contiguous) {
    const valid = validateFiscalAccessKeyMod11(match);
    if (valid && !seen.has(valid)) {
      seen.add(valid);
      results.push(valid);
    }
  }

  // 2) Chaves formatadas em 11 grupos de 4 dígitos (espaço, hífen ou ponto)
  const grouped = text.match(/(?<!\d)(?:\d{4}[\s.-]?){10}\d{4}(?!\d)/g) ?? [];
  for (const match of grouped) {
    const valid = validateFiscalAccessKeyMod11(match);
    if (valid && !seen.has(valid)) {
      seen.add(valid);
      results.push(valid);
    }
  }

  return results;
}

export function extractSenderEmailAddress(rawFromHeader: string | null | undefined): string | null {
  if (!rawFromHeader || typeof rawFromHeader !== 'string') return null;
  const trimmed = rawFromHeader.trim();
  if (!trimmed) return null;
  const angleMatch = trimmed.match(/<([^<>@\s]+@[^<>@\s]+\.[^<>@\s]+)>/);
  const candidate = (angleMatch?.[1] ?? trimmed).trim().toLowerCase();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(candidate)) {
    return null;
  }
  return candidate;
}

export function isSystemOrSelfSender(
  senderEmail: string | null,
  inboxEmail: string,
): boolean {
  if (!senderEmail) return true;
  const lower = senderEmail.toLowerCase();
  if (lower === inboxEmail.trim().toLowerCase()) return true;
  if (/^(mailer-daemon|postmaster|bounce|bounces|autoreply|auto-reply)@/i.test(lower)) {
    return true;
  }
  return false;
}

/**
 * Avalia os cabeçalhos `Authentication-Results` e `ARC-Authentication-Results`
 * entregues pelo Gmail para proteção anti-spoofing conceitual (SPF/DKIM/DMARC).
 */
export function evaluateEmailAuthenticationHeaders(
  headers: ReadonlyArray<GmailMessageHeader>,
): EmailAuthEvaluation {
  const authValues = headers
    .filter((h) => {
      const name = h.name.trim().toLowerCase();
      return name === 'authentication-results' || name === 'arc-authentication-results';
    })
    .map((h) => h.value ?? '')
    .filter(Boolean);

  if (authValues.length === 0) {
    return {
      passed: true,
      rejectedSpoofing: false,
      spf: null,
      dkim: null,
      dmarc: null,
      verdict: 'not_present',
    };
  }

  const combined = authValues.join(' ; ').toLowerCase();
  const extractResult = (mech: 'spf' | 'dkim' | 'dmarc'): string | null => {
    const m = combined.match(new RegExp(`\\b${mech}=(pass|fail|softfail|hardfail|neutral|none|temperror|permerror)\\b`, 'i'));
    return m?.[1]?.toLowerCase() ?? null;
  };

  const spf = extractResult('spf');
  const dkim = extractResult('dkim');
  const dmarc = extractResult('dmarc');
  const anyPass = spf === 'pass' || dkim === 'pass' || dmarc === 'pass';
  const anyHardFail =
    spf === 'fail' ||
    spf === 'hardfail' ||
    dkim === 'fail' ||
    dmarc === 'fail' ||
    dmarc === 'permerror';

  if (anyPass) {
    return {
      passed: true,
      rejectedSpoofing: false,
      spf,
      dkim,
      dmarc,
      verdict: 'pass',
    };
  }

  if (anyHardFail) {
    return {
      passed: false,
      rejectedSpoofing: true,
      spf,
      dkim,
      dmarc,
      verdict: 'fail',
    };
  }

  return {
    passed: true,
    rejectedSpoofing: false,
    spf,
    dkim,
    dmarc,
    verdict: 'not_present',
  };
}

/**
 * Extrai arquivos `.xml` de dentro de um Buffer `.zip` usando apenas `node:zlib`
 * (zero dependências externas), com proteção contra zip-bomb e traversal.
 */
export function extractXmlFilesFromZipBuffer(
  zipBuffer: Buffer,
): Array<{ filename: string; content: string }> {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22 || zipBuffer.length > MAX_ZIP_BYTES) {
    return [];
  }

  // Localiza assinatura End of Central Directory (0x06054b50) a partir do final
  const searchStart = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= searchStart; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return [];

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (
    totalEntries === 0 ||
    centralDirOffset + centralDirSize > zipBuffer.length
  ) {
    return [];
  }

  const results: Array<{ filename: string; content: string }> = [];
  let cursor = centralDirOffset;
  let totalUnzippedBytes = 0;
  const maxScanEntries = Math.min(totalEntries, MAX_ZIP_ENTRIES * 3);

  for (let entryIdx = 0; entryIdx < maxScanEntries && results.length < MAX_ZIP_ENTRIES; entryIdx += 1) {
    if (cursor + 46 > zipBuffer.length) break;
    if (zipBuffer.readUInt32LE(cursor) !== 0x02014b50) break;

    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const fileNameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const rawFilename = zipBuffer.subarray(nameStart, nameStart + fileNameLen).toString('utf8');
    cursor = nameStart + fileNameLen + extraLen + commentLen;

    // Ignora diretórios, caminhos suspeitos e arquivos não-XML
    if (
      !rawFilename ||
      rawFilename.endsWith('/') ||
      rawFilename.includes('..') ||
      !/\.xml$/i.test(rawFilename)
    ) {
      continue;
    }

    // Proteção contra zip bomb
    if (
      uncompressedSize > MAX_UNZIPPED_TOTAL_BYTES ||
      totalUnzippedBytes + uncompressedSize > MAX_UNZIPPED_TOTAL_BYTES ||
      (compressedSize > 0 && uncompressedSize / compressedSize > MAX_ZIP_COMPRESSION_RATIO)
    ) {
      continue;
    }

    if (localHeaderOffset + 30 > zipBuffer.length) continue;
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) continue;

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    try {
      let uncompressed: Buffer;
      if (compressionMethod === 0) {
        uncompressed = compressedSlice;
      } else if (compressionMethod === 8) {
        uncompressed = zlib.inflateRawSync(compressedSlice, {
          maxOutputLength: MAX_UNZIPPED_TOTAL_BYTES - totalUnzippedBytes,
        });
      } else {
        continue;
      }
      totalUnzippedBytes += uncompressed.length;
      if (totalUnzippedBytes > MAX_UNZIPPED_TOTAL_BYTES) break;

      const xmlText = uncompressed.toString('utf8');
      if (/<(?:[a-z0-9]+:)?(?:nfeProc|NFe|infNFe|det)\b/i.test(xmlText)) {
        results.push({ filename: rawFilename, content: xmlText });
      }
    } catch {
      // Entrada corrompida ou excedeu maxOutputLength -> ignora com segurança
    }
  }

  return results;
}

function decodeBase64UrlToBuffer(raw: string): Buffer {
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4;
  const padded = pad === 0 ? normalized : normalized + '='.repeat(4 - pad);
  return Buffer.from(padded, 'base64');
}

function stripHtmlForTextExtraction(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// =============================================================================
// 3. EXTRATOR MULTIMODAL DE PDF / IMAGEM VIA GEMINI-3.5-FLASH-LITE
// =============================================================================

const MEDIA_FISCAL_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    is_fiscal_receipt: {
      type: Type.BOOLEAN,
      description: 'true somente se o documento for uma nota fiscal brasileira (NF-e, NFC-e, DANFE ou cupom fiscal).',
    },
    chave_acesso: {
      type: Type.STRING,
      nullable: true,
      description: 'Chave de acesso fiscal de exatamente 44 dígitos numéricos, se visível no documento.',
    },
    estabelecimento: {
      type: Type.STRING,
      nullable: true,
      description: 'Nome comercial/fantasia do estabelecimento emissor.',
    },
    cnpj_emissor: {
      type: Type.STRING,
      nullable: true,
      description: 'CNPJ do emissor (somente 14 dígitos), se visível.',
    },
    data_emissao: {
      type: Type.STRING,
      nullable: true,
      description: 'Data de emissão no formato YYYY-MM-DD, se visível.',
    },
    valor_total: {
      type: Type.NUMBER,
      nullable: true,
      description: 'Valor total pago na nota em reais.',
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

export async function extractFiscalReceiptFromMediaWithGemini(
  params: {
    buffer: Buffer;
    mimeType: string;
    filename: string;
  },
  options?: { envSource?: NodeJS.ProcessEnv },
): Promise<GeminiMediaFiscalExtraction | null> {
  const normalizedMime = params.mimeType.trim().toLowerCase();
  if (!SUPPORTED_MEDIA_MIMES.has(normalizedMime)) return null;
  if (params.buffer.length === 0 || params.buffer.length > MAX_MEDIA_BYTES) return null;

  const mimeForApi = normalizedMime === 'image/jpg' ? 'image/jpeg' : normalizedMime;
  const activePrompt = await resolveActivePrompt('core_nf_media_ocr');
  const startedAt = Date.now();

  try {
    const execution = await executeWithConfiguredGeminiClient(
      (ai) =>
        ai.models.generateContent({
          model: CURATION_GEMINI_MODEL,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: mimeForApi,
                  data: params.buffer.toString('base64'),
                },
              },
              {
                text: activePrompt.user_template,
              },
            ],
          },
          config: {
            systemInstruction: activePrompt.system_instruction,
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            responseMimeType: 'application/json',
            responseSchema: MEDIA_FISCAL_RESPONSE_SCHEMA,
          },
        }),
      { envSource: options?.envSource },
    );

    if (!execution.configured) return null;

    recordExternalApiCall({
      provider: 'gemini_ai',
      operation: 'nf_media_ocr',
      ok: true,
      httpStatus: 200,
      latencyMs: Date.now() - startedAt,
    });

    const rawText = (execution.value.text ?? '').trim();
    if (!rawText) return null;
    const parsed = JSON.parse(rawText) as Partial<GeminiMediaFiscalExtraction>;
    if (parsed.is_fiscal_receipt !== true) return null;

    const validKey = validateFiscalAccessKeyMod11(parsed.chave_acesso ?? '');
    const rawCnpj = typeof parsed.cnpj_emissor === 'string' ? parsed.cnpj_emissor.replace(/\D/g, '') : '';
    const itens = Array.isArray(parsed.itens)
      ? parsed.itens
          .filter((it) => it && typeof it.descricao === 'string' && it.descricao.trim().length > 0)
          .map((it) => ({
            descricao: it.descricao.trim(),
            quantidade:
              typeof it.quantidade === 'number' && Number.isFinite(it.quantidade) && it.quantidade > 0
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
        typeof parsed.estabelecimento === 'string' && !isGenericStorePlaceholder(parsed.estabelecimento)
          ? parsed.estabelecimento.trim()
          : null,
      cnpj_emissor: rawCnpj.length === 14 ? rawCnpj : null,
      data_emissao:
        typeof parsed.data_emissao === 'string' && /^\d{4}-\d{2}-\d{2}/.test(parsed.data_emissao.trim())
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
      operation: 'nf_media_ocr',
      ok: false,
      httpStatus: extractErrorHttpStatus(err) ?? null,
      latencyMs: Date.now() - startedAt,
      errorMessage: errMsg,
    });
    return null;
  }
}

// =============================================================================
// 4. CLIENTE REST GMAIL API (OAUTH2 REFRESH TOKEN, ZERO DEPENDÊNCIAS EXTERNAS)
// =============================================================================

export class GmailRestInboxClient implements NfInboxGmailClient {
  private readonly config: NfInboxConfig;
  private readonly fetchFn: FetchLike;
  private cachedAccessToken: string | null = null;
  private cachedAccessTokenExpiresAtMs = 0;
  private readonly labelIdByName = new Map<string, string>();

  constructor(config: NfInboxConfig, fetchFn?: FetchLike) {
    this.config = config;
    this.fetchFn =
      fetchFn ??
      ((input, init) =>
        globalThis.fetch(input, {
          method: init?.method,
          headers: init?.headers,
          body: init?.body,
        }));
  }

  private async getAccessToken(): Promise<string> {
    if (this.cachedAccessToken && Date.now() < this.cachedAccessTokenExpiresAtMs - 30_000) {
      return this.cachedAccessToken;
    }
    if (!this.config.clientId || !this.config.clientSecret || !this.config.refreshToken) {
      throw new Error('Credenciais NF_INBOX_* não configuradas no servidor.');
    }

    const body = new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      refresh_token: this.config.refreshToken,
      grant_type: 'refresh_token',
    }).toString();

    const resp = await this.fetchFn(GMAIL_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(
        sanitizeInboxErrorMessage(
          `Falha OAuth2 Gmail (HTTP ${resp.status}): ${text}`,
          [this.config.clientSecret, this.config.refreshToken],
        ),
      );
    }

    const data = JSON.parse(text) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new Error('Resposta OAuth2 Gmail não retornou access_token.');
    }
    this.cachedAccessToken = data.access_token;
    const ttlSec = typeof data.expires_in === 'number' && data.expires_in > 60 ? data.expires_in : 3000;
    this.cachedAccessTokenExpiresAtMs = Date.now() + ttlSec * 1000;
    return data.access_token;
  }

  private async gmailRequest<T>(
    path: string,
    init?: { method?: string; body?: Record<string, unknown> },
  ): Promise<T> {
    const token = await this.getAccessToken();
    const url = `${GMAIL_API_BASE_URL}${path}`;
    const resp = await this.fetchFn(url, {
      method: init?.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init?.body ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(
        sanitizeInboxErrorMessage(
          `Erro Gmail API (HTTP ${resp.status}) em ${path}: ${text}`,
          [this.config.clientSecret, this.config.refreshToken, token],
        ),
      );
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async listUnreadMessageIds(maxResults: number): Promise<string[]> {
    const query = `in:inbox is:unread -label:${NF_INBOX_LABELS.processed}`;
    const qs = new URLSearchParams({
      q: query,
      maxResults: String(Math.max(1, Math.min(50, maxResults))),
    }).toString();
    const data = await this.gmailRequest<{ messages?: Array<{ id?: string }> }>(`/messages?${qs}`);
    return (data.messages ?? [])
      .map((m) => (typeof m.id === 'string' ? m.id.trim() : ''))
      .filter((id) => id.length > 0);
  }

  async getMessage(messageId: string): Promise<GmailMessageFull> {
    return this.gmailRequest<GmailMessageFull>(
      `/messages/${encodeURIComponent(messageId)}?format=full`,
    );
  }

  async getAttachmentBuffer(messageId: string, attachmentId: string): Promise<Buffer> {
    const data = await this.gmailRequest<{ data?: string }>(
      `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    );
    if (!data.data) return Buffer.alloc(0);
    return decodeBase64UrlToBuffer(data.data);
  }

  private async ensureLabelId(labelName: string): Promise<string | null> {
    const cached = this.labelIdByName.get(labelName);
    if (cached) return cached;

    try {
      const list = await this.gmailRequest<{ labels?: Array<{ id?: string; name?: string }> }>(
        '/labels',
      );
      for (const lbl of list.labels ?? []) {
        if (lbl.id && lbl.name) {
          this.labelIdByName.set(lbl.name, lbl.id);
        }
      }
      const existing = this.labelIdByName.get(labelName);
      if (existing) return existing;

      const created = await this.gmailRequest<{ id?: string; name?: string }>('/labels', {
        method: 'POST',
        body: {
          name: labelName,
          labelListVisibility: 'labelShow',
          messageListVisibility: 'show',
        },
      });
      if (created.id) {
        this.labelIdByName.set(labelName, created.id);
        return created.id;
      }
    } catch {
      // Se não for possível criar o label, ainda removemos UNREAD
    }
    return null;
  }

  async applyLabelAndMarkRead(messageId: string, labelName: string): Promise<string | null> {
    const labelId = await this.ensureLabelId(labelName);
    await this.gmailRequest(`/messages/${encodeURIComponent(messageId)}/modify`, {
      method: 'POST',
      body: {
        ...(labelId ? { addLabelIds: [labelId] } : {}),
        removeLabelIds: ['UNREAD'],
      },
    });
    return labelName;
  }

  async sendRawMessage(rawBase64Url: string): Promise<{ id: string | null }> {
    const res = await this.gmailRequest<{ id?: string }>('/messages/send', {
      method: 'POST',
      body: { raw: rawBase64Url },
    });
    return {
      id: typeof res.id === 'string' && res.id.trim().length > 0 ? res.id.trim() : null,
    };
  }
}

// =============================================================================
// 5. PERSISTÊNCIA FIRESTORE + STORE IN-MEMORY PARA TESTES
// =============================================================================

const TERMINAL_INBOUND_STATUSES = new Set<InboundEmailStatus>([
  'processed',
  'duplicate_receipt',
  'unmatched_sender',
  'rejected_spoofing',
  'no_fiscal_data',
]);

export interface EmailUserCandidate {
  uid: string;
  purchasesCount: number;
  hasHouseholdProfile: boolean;
  metricsCount: number;
  lastActivityMs: number;
}

export function extractCandidateTimestampMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (value && typeof value === 'object') {
    const record = value as { toMillis?: unknown; _seconds?: unknown; seconds?: unknown };
    if (typeof record.toMillis === 'function') {
      try {
        const ms = Number((record.toMillis as () => number)());
        if (Number.isFinite(ms)) return ms;
      } catch {
        // Ignora timestamp malformado
      }
    }
    const secs =
      typeof record._seconds === 'number'
        ? record._seconds
        : typeof record.seconds === 'number'
          ? record.seconds
          : NaN;
    if (Number.isFinite(secs)) {
      return secs * 1000;
    }
  }
  return 0;
}

export function extractCandidateActivityTimestampMs(data: Record<string, unknown>): number {
  const fields = [
    'updated_at',
    'updatedAt',
    'last_login_at',
    'lastLoginAt',
    'last_active_at',
    'lastActiveAt',
    'created_at',
    'createdAt',
  ];
  let best = 0;
  for (const field of fields) {
    const ms = extractCandidateTimestampMs(data[field]);
    if (ms > best) best = ms;
  }
  return best;
}

export function extractCandidateHasHouseholdProfile(data: Record<string, unknown>): boolean {
  for (const field of ['household_profile', 'householdProfile']) {
    const value = data[field];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (Object.keys(value as Record<string, unknown>).length > 0) return true;
    }
  }
  return false;
}

function readNumericHint(data: Record<string, unknown>, keys: ReadonlyArray<string>): number {
  for (const key of keys) {
    const v = Number(data[key]);
    if (Number.isFinite(v) && v >= 0) return Math.trunc(v);
  }
  return 0;
}

/**
 * Desempate determinístico 100% conceitual para múltiplos documentos em `users`
 * compartilhando o mesmo e-mail:
 * (a) quem possui compras registradas (`purchasesCount`),
 * (b) quem possui `household_profile` / `metricas_previsoes` preenchidos,
 * (c) atividade/login mais recente (`updated_at` / `last_login_at`).
 */
export function selectBestUserCandidateForEmail(
  candidates: ReadonlyArray<EmailUserCandidate>,
): EmailUserCandidate | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  const sorted = [...candidates].sort((a, b) => {
    if (b.purchasesCount !== a.purchasesCount) {
      return b.purchasesCount - a.purchasesCount;
    }
    const profileMetricsScoreA = (a.hasHouseholdProfile ? 1 : 0) + (a.metricsCount > 0 ? 1 : 0);
    const profileMetricsScoreB = (b.hasHouseholdProfile ? 1 : 0) + (b.metricsCount > 0 ? 1 : 0);
    if (profileMetricsScoreB !== profileMetricsScoreA) {
      return profileMetricsScoreB - profileMetricsScoreA;
    }
    if (b.metricsCount !== a.metricsCount) {
      return b.metricsCount - a.metricsCount;
    }
    if (b.lastActivityMs !== a.lastActivityMs) {
      return b.lastActivityMs - a.lastActivityMs;
    }
    return a.uid.localeCompare(b.uid);
  });

  return sorted[0] ?? null;
}

export class FirestoreNfInboxStore implements NfInboxStore {
  private readonly db: Firestore;
  private cachedUsersByEmail: Map<string, string> | null = null;
  private cachedAllUsersByEmail:
    | Map<string, Array<{ uid: string; data: Record<string, unknown> }>>
    | null = null;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async claimMessage(
    messageId: string,
    meta: Partial<InboundEmailReceiptRecord>,
    now: Date,
  ): Promise<{ claimed: boolean; existing: InboundEmailReceiptRecord | null }> {
    const docId = sanitizeFirestoreDocId(messageId);
    const ref = this.db.collection(INBOUND_EMAIL_RECEIPTS_COLLECTION).doc(docId);
    const nowIso = now.toISOString();
    const leaseUntil = new Date(now.getTime() + CLAIM_LEASE_MS).toISOString();

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const existing = snap.data() as InboundEmailReceiptRecord;
        if (TERMINAL_INBOUND_STATUSES.has(existing.status)) {
          return { claimed: false, existing };
        }
        if (
          existing.status === 'processing' &&
          existing.lease_until &&
          Date.parse(existing.lease_until) > now.getTime()
        ) {
          return { claimed: false, existing };
        }
      }

      const record: InboundEmailReceiptRecord = {
        id: docId,
        gmail_message_id: messageId,
        gmail_thread_id: meta.gmail_thread_id ?? null,
        from_email: meta.from_email ?? null,
        from_raw: meta.from_raw ?? null,
        subject: meta.subject ?? null,
        received_at: meta.received_at ?? null,
        auth_verdict: meta.auth_verdict ?? 'not_present',
        auth_spf: meta.auth_spf ?? null,
        auth_dkim: meta.auth_dkim ?? null,
        auth_dmarc: meta.auth_dmarc ?? null,
        uid: null,
        status: 'processing',
        extraction_method: 'none',
        chave_acesso: null,
        compra_id: null,
        items_count: 0,
        label_applied: null,
        error: null,
        lease_until: leaseUntil,
        created_at: snap.exists ? ((snap.data() as InboundEmailReceiptRecord).created_at ?? nowIso) : nowIso,
        updated_at: nowIso,
        processed_at: null,
      };
      tx.set(ref, record, { merge: true });
      return { claimed: true, existing: null };
    });
  }

  async finalizeMessage(
    messageId: string,
    patch: Partial<InboundEmailReceiptRecord>,
  ): Promise<InboundEmailReceiptRecord> {
    const docId = sanitizeFirestoreDocId(messageId);
    const ref = this.db.collection(INBOUND_EMAIL_RECEIPTS_COLLECTION).doc(docId);
    const mergedPatch = { ...patch, lease_until: null };
    await ref.set(mergedPatch, { merge: true });
    const snap = await ref.get();
    return snap.data() as InboundEmailReceiptRecord;
  }

  private async countUserSubcollection(uid: string, subcollection: string): Promise<number | null> {
    const colRef = this.db.collection('users').doc(uid).collection(subcollection);
    try {
      const agg = await colRef.count().get();
      const countVal = Number(agg.data().count);
      if (Number.isFinite(countVal) && countVal >= 0) {
        return Math.trunc(countVal);
      }
    } catch {
      // Fallback para ambientes/mocks sem aggregation `.count()`
    }
    try {
      const snap = await colRef.limit(50).get();
      return snap.size;
    } catch {
      return null;
    }
  }

  private async evaluateUserCandidate(
    uid: string,
    data: Record<string, unknown>,
  ): Promise<EmailUserCandidate> {
    const [comprasCountReal, metricsCountReal, profileSubCount] = await Promise.all([
      this.countUserSubcollection(uid, 'compras'),
      this.countUserSubcollection(uid, 'metricas_previsoes'),
      extractCandidateHasHouseholdProfile(data)
        ? Promise.resolve(1)
        : this.countUserSubcollection(uid, 'household_profile'),
    ]);

    const purchasesHint = readNumericHint(data, [
      'purchases_count',
      'compras_count',
      'total_purchases',
    ]);
    const purchasesCount = comprasCountReal !== null ? comprasCountReal : purchasesHint;
    const metricsCount = metricsCountReal ?? 0;
    const hasHouseholdProfile =
      extractCandidateHasHouseholdProfile(data) || (profileSubCount !== null && profileSubCount > 0);
    const lastActivityMs = extractCandidateActivityTimestampMs(data);

    return {
      uid,
      purchasesCount,
      hasHouseholdProfile,
      metricsCount,
      lastActivityMs,
    };
  }

  private async loadCaseInsensitiveEmailIndex(): Promise<
    Map<string, Array<{ uid: string; data: Record<string, unknown> }>>
  > {
    if (this.cachedAllUsersByEmail) {
      return this.cachedAllUsersByEmail;
    }
    const allUsersSnap = await this.db.collection('users').limit(500).get();
    const index = new Map<string, Array<{ uid: string; data: Record<string, unknown> }>>();
    for (const doc of allUsersSnap.docs) {
      const data = (doc.data() ?? {}) as Record<string, unknown>;
      const candidates = [
        data.email,
        data.userEmail,
        data.email_normalized,
        data.contactEmail,
      ];
      const seenForDoc = new Set<string>();
      for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          const normalized = candidate.trim().toLowerCase();
          if (seenForDoc.has(normalized)) continue;
          seenForDoc.add(normalized);
          const list = index.get(normalized) ?? [];
          list.push({ uid: doc.id, data });
          index.set(normalized, list);
        }
      }
    }
    this.cachedAllUsersByEmail = index;
    return index;
  }

  async findUserUidByEmail(normalizedEmail: string): Promise<string | null> {
    const target = normalizedEmail.trim().toLowerCase();
    if (!target) return null;

    if (this.cachedUsersByEmail?.has(target)) {
      return this.cachedUsersByEmail.get(target) ?? null;
    }

    const candidateDocs = new Map<string, Record<string, unknown>>();

    // 1) Consulta direta sem `.limit(1)` para detectar todos os cadastros com o mesmo e-mail
    const directSnap = await this.db
      .collection('users')
      .where('email', '==', target)
      .limit(25)
      .get();
    for (const doc of directSnap.docs) {
      candidateDocs.set(doc.id, (doc.data() ?? {}) as Record<string, unknown>);
    }

    // 2) Se nenhum match direto ou se o único match direto não tiver compras, verifica também
    //    variações case-insensitive (ex.: `Email@Dominio.com` vs `email@dominio.com`)
    let soleDirectCandidateEvaluated: EmailUserCandidate | null = null;
    if (candidateDocs.size === 1) {
      const onlyEntry = candidateDocs.entries().next().value;
      if (onlyEntry) {
        soleDirectCandidateEvaluated = await this.evaluateUserCandidate(onlyEntry[0], onlyEntry[1]);
      }
    }

    if (
      candidateDocs.size === 0 ||
      (soleDirectCandidateEvaluated && soleDirectCandidateEvaluated.purchasesCount === 0)
    ) {
      const caseInsensitiveIndex = await this.loadCaseInsensitiveEmailIndex();
      for (const entry of caseInsensitiveIndex.get(target) ?? []) {
        if (!candidateDocs.has(entry.uid)) {
          candidateDocs.set(entry.uid, entry.data);
        }
      }
    }

    if (candidateDocs.size > 0) {
      let chosenUid: string;
      if (candidateDocs.size === 1) {
        chosenUid = Array.from(candidateDocs.keys())[0]!;
      } else {
        const evaluated = await Promise.all(
          Array.from(candidateDocs.entries()).map(([uid, data]) =>
            soleDirectCandidateEvaluated && soleDirectCandidateEvaluated.uid === uid
              ? Promise.resolve(soleDirectCandidateEvaluated)
              : this.evaluateUserCandidate(uid, data),
          ),
        );
        const winner = selectBestUserCandidateForEmail(evaluated);
        chosenUid = winner!.uid;
        const summary = evaluated
          .map(
            (c) =>
              `${c.uid}(compras=${c.purchasesCount},profile=${c.hasHouseholdProfile},metricas=${c.metricsCount},ativo=${c.lastActivityMs > 0 ? new Date(c.lastActivityMs).toISOString() : 'none'})`,
          )
          .join(', ');
        console.info(
          `[nf-inbox] Múltiplos cadastros em users para email=${target} (${evaluated.length} candidatos: ${summary}). Selecionado uid principal=${chosenUid}.`,
        );
      }

      this.cachedUsersByEmail ??= new Map();
      this.cachedUsersByEmail.set(target, chosenUid);
      return chosenUid;
    }

    // 3) Fallback seguro no Firebase Auth (caso o documento `users/{uid}` ainda não espelhe o e-mail)
    try {
      const authUser = await getAuth(getFirebaseApp()).getUserByEmail(target);
      if (authUser?.uid) {
        this.cachedUsersByEmail ??= new Map();
        this.cachedUsersByEmail.set(target, authUser.uid);
        return authUser.uid;
      }
    } catch {
      // Remetente inexistente no Firebase Auth ou Auth indisponível -> segue como unmatched_sender
    }

    return null;
  }

  async listRecentReceipts(limit = 30): Promise<InboundEmailReceiptRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const snap = await this.db
      .collection(INBOUND_EMAIL_RECEIPTS_COLLECTION)
      .orderBy('updated_at', 'desc')
      .limit(safeLimit)
      .get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<InboundEmailReceiptRecord, 'id'>) }));
  }

  async getInboxState(): Promise<NfInboxStateRecord | null> {
    const snap = await this.db
      .collection(NF_INBOX_STATE_COLLECTION)
      .doc(NF_INBOX_STATE_DOC_ID)
      .get();
    return snap.exists ? (snap.data() as NfInboxStateRecord) : null;
  }

  async recordPollState(
    trigger: 'cron' | 'manual' | 'internal',
    result: Pick<
      NfInboxPollResult,
      | 'ok'
      | 'configured'
      | 'messages_scanned'
      | 'processed'
      | 'duplicates'
      | 'unmatched_sender'
      | 'rejected_spoofing'
      | 'no_fiscal_data'
      | 'errors'
      | 'zero_touch_drained_uids'
      | 'error'
    >,
    nowIso: string,
  ): Promise<NfInboxStateRecord> {
    const ref = this.db.collection(NF_INBOX_STATE_COLLECTION).doc(NF_INBOX_STATE_DOC_ID);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const prev = snap.exists ? (snap.data() as NfInboxStateRecord) : null;
      const prevTotals = prev?.totals ?? {
        processed: 0,
        duplicates: 0,
        unmatched_sender: 0,
        rejected_spoofing: 0,
        no_fiscal_data: 0,
        errors: 0,
      };
      const next: NfInboxStateRecord = {
        last_poll_at: nowIso,
        last_poll_trigger: trigger,
        last_poll_status: !result.configured ? 'unconfigured' : result.ok ? 'ok' : 'error',
        last_poll_error: result.error ?? null,
        last_poll_summary: {
          messages_scanned: result.messages_scanned,
          processed: result.processed,
          duplicates: result.duplicates,
          unmatched_sender: result.unmatched_sender,
          rejected_spoofing: result.rejected_spoofing,
          no_fiscal_data: result.no_fiscal_data,
          errors: result.errors,
          zero_touch_drained_uids: result.zero_touch_drained_uids,
        },
        totals: {
          processed: prevTotals.processed + result.processed,
          duplicates: prevTotals.duplicates + result.duplicates,
          unmatched_sender: prevTotals.unmatched_sender + result.unmatched_sender,
          rejected_spoofing: prevTotals.rejected_spoofing + result.rejected_spoofing,
          no_fiscal_data: prevTotals.no_fiscal_data + result.no_fiscal_data,
          errors: prevTotals.errors + result.errors,
        },
        updated_at: nowIso,
      };
      tx.set(ref, next);
      return next;
    });
  }
}

export class InMemoryNfInboxStore implements NfInboxStore {
  readonly receipts = new Map<string, InboundEmailReceiptRecord>();
  readonly usersByEmail = new Map<string, string>();
  readonly userCandidatesByEmail = new Map<string, EmailUserCandidate[]>();
  state: NfInboxStateRecord | null = null;

  registerUser(
    uid: string,
    email: string,
    meta?: Partial<Omit<EmailUserCandidate, 'uid'>>,
  ): void {
    const normalized = email.trim().toLowerCase();
    const list = this.userCandidatesByEmail.get(normalized) ?? [];
    const candidate: EmailUserCandidate = {
      uid,
      purchasesCount: meta?.purchasesCount ?? 0,
      hasHouseholdProfile: meta?.hasHouseholdProfile ?? false,
      metricsCount: meta?.metricsCount ?? 0,
      lastActivityMs: meta?.lastActivityMs ?? 0,
    };
    const existingIdx = list.findIndex((c) => c.uid === uid);
    if (existingIdx >= 0) {
      list[existingIdx] = candidate;
    } else {
      list.push(candidate);
    }
    this.userCandidatesByEmail.set(normalized, list);
    const best = selectBestUserCandidateForEmail(list);
    if (best) {
      this.usersByEmail.set(normalized, best.uid);
    }
  }

  async claimMessage(
    messageId: string,
    meta: Partial<InboundEmailReceiptRecord>,
    now: Date,
  ): Promise<{ claimed: boolean; existing: InboundEmailReceiptRecord | null }> {
    const existing = this.receipts.get(messageId) ?? null;
    if (existing) {
      if (TERMINAL_INBOUND_STATUSES.has(existing.status)) {
        return { claimed: false, existing: structuredClone(existing) };
      }
      if (
        existing.status === 'processing' &&
        existing.lease_until &&
        Date.parse(existing.lease_until) > now.getTime()
      ) {
        return { claimed: false, existing: structuredClone(existing) };
      }
    }
    const nowIso = now.toISOString();
    const record: InboundEmailReceiptRecord = {
      id: messageId,
      gmail_message_id: messageId,
      gmail_thread_id: meta.gmail_thread_id ?? null,
      from_email: meta.from_email ?? null,
      from_raw: meta.from_raw ?? null,
      subject: meta.subject ?? null,
      received_at: meta.received_at ?? null,
      auth_verdict: meta.auth_verdict ?? 'not_present',
      auth_spf: meta.auth_spf ?? null,
      auth_dkim: meta.auth_dkim ?? null,
      auth_dmarc: meta.auth_dmarc ?? null,
      uid: null,
      status: 'processing',
      extraction_method: 'none',
      chave_acesso: null,
      compra_id: null,
      items_count: 0,
      label_applied: null,
      error: null,
      lease_until: new Date(now.getTime() + CLAIM_LEASE_MS).toISOString(),
      created_at: existing?.created_at ?? nowIso,
      updated_at: nowIso,
      processed_at: null,
    };
    this.receipts.set(messageId, record);
    return { claimed: true, existing: null };
  }

  async finalizeMessage(
    messageId: string,
    patch: Partial<InboundEmailReceiptRecord>,
  ): Promise<InboundEmailReceiptRecord> {
    const existing = this.receipts.get(messageId);
    const updated = {
      ...(existing ?? {}),
      ...patch,
      id: messageId,
      gmail_message_id: messageId,
      lease_until: null,
    } as InboundEmailReceiptRecord;
    this.receipts.set(messageId, updated);
    return structuredClone(updated);
  }

  async findUserUidByEmail(normalizedEmail: string): Promise<string | null> {
    const key = normalizedEmail.trim().toLowerCase();
    const candidates = this.userCandidatesByEmail.get(key);
    if (candidates && candidates.length > 0) {
      return selectBestUserCandidateForEmail(candidates)?.uid ?? null;
    }
    return this.usersByEmail.get(key) ?? null;
  }

  async listRecentReceipts(limit = 30): Promise<InboundEmailReceiptRecord[]> {
    return Array.from(this.receipts.values())
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }

  async getInboxState(): Promise<NfInboxStateRecord | null> {
    return this.state ? structuredClone(this.state) : null;
  }

  async recordPollState(
    trigger: 'cron' | 'manual' | 'internal',
    result: Pick<
      NfInboxPollResult,
      | 'ok'
      | 'configured'
      | 'messages_scanned'
      | 'processed'
      | 'duplicates'
      | 'unmatched_sender'
      | 'rejected_spoofing'
      | 'no_fiscal_data'
      | 'errors'
      | 'zero_touch_drained_uids'
      | 'error'
    >,
    nowIso: string,
  ): Promise<NfInboxStateRecord> {
    const prev = this.state?.totals ?? {
      processed: 0,
      duplicates: 0,
      unmatched_sender: 0,
      rejected_spoofing: 0,
      no_fiscal_data: 0,
      errors: 0,
    };
    this.state = {
      last_poll_at: nowIso,
      last_poll_trigger: trigger,
      last_poll_status: !result.configured ? 'unconfigured' : result.ok ? 'ok' : 'error',
      last_poll_error: result.error ?? null,
      last_poll_summary: {
        messages_scanned: result.messages_scanned,
        processed: result.processed,
        duplicates: result.duplicates,
        unmatched_sender: result.unmatched_sender,
        rejected_spoofing: result.rejected_spoofing,
        no_fiscal_data: result.no_fiscal_data,
        errors: result.errors,
        zero_touch_drained_uids: result.zero_touch_drained_uids,
      },
      totals: {
        processed: prev.processed + result.processed,
        duplicates: prev.duplicates + result.duplicates,
        unmatched_sender: prev.unmatched_sender + result.unmatched_sender,
        rejected_spoofing: prev.rejected_spoofing + result.rejected_spoofing,
        no_fiscal_data: prev.no_fiscal_data + result.no_fiscal_data,
        errors: prev.errors + result.errors,
      },
      updated_at: nowIso,
    };
    return structuredClone(this.state);
  }
}

// =============================================================================
// 6. EXTRAÇÃO DE PARTES DO E-MAIL E ORQUESTRAÇÃO DA CASCATA + ZERO-TOUCH
// =============================================================================

interface CollectedEmailParts {
  plainTexts: string[];
  htmlTexts: string[];
  attachments: Array<{
    filename: string;
    mimeType: string;
    attachmentId: string | null;
    inlineData: string | null;
    size: number;
  }>;
}

function collectMessageParts(part: GmailMessagePart | undefined, acc: CollectedEmailParts): void {
  if (!part) return;
  const mime = (part.mimeType ?? '').toLowerCase();
  const filename = (part.filename ?? '').trim();
  const bodyData = part.body?.data ?? null;
  const attachmentId = part.body?.attachmentId ?? null;
  const size = part.body?.size ?? 0;

  if (filename || attachmentId) {
    acc.attachments.push({
      filename: filename || `anexo_${acc.attachments.length + 1}`,
      mimeType: mime,
      attachmentId,
      inlineData: bodyData,
      size,
    });
  } else if (mime === 'text/plain' && bodyData) {
    acc.plainTexts.push(decodeBase64UrlToBuffer(bodyData).toString('utf8'));
  } else if (mime === 'text/html' && bodyData) {
    acc.htmlTexts.push(decodeBase64UrlToBuffer(bodyData).toString('utf8'));
  }

  for (const child of part.parts ?? []) {
    collectMessageParts(child, acc);
  }
}

function buildPurchaseFromParsedXml(
  parsed: ParsedSefazXmlDocument,
  meta: { gmailMessageId: string; receivedAt: string | null },
): Record<string, unknown> {
  const friendlyStore =
    parsed.displayName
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

  return {
    origem: 'Email',
    estabelecimento: friendlyStore,
    mercado: friendlyStore,
    supermercado: friendlyStore,
    rede: friendlyStore,
    ...(parsed.nomeFantasia ? { nome_fantasia: parsed.nomeFantasia } : {}),
    ...(parsed.razaoSocial ? { razao_social: parsed.razaoSocial } : {}),
    ...(parsed.emitterCnpj ? { cnpj_emissor: parsed.emitterCnpj } : {}),
    ...(parsed.accessKey44 ? { chave_acesso: parsed.accessKey44 } : {}),
    data: parsed.dataEmissao ?? meta.receivedAt ?? new Date().toISOString(),
    data_emissao: parsed.dataEmissao ?? meta.receivedAt ?? new Date().toISOString(),
    ...(parsed.valorTotal !== null ? { valor_total: parsed.valorTotal } : {}),
    ...(parsed.valorDescontos !== null ? { valor_descontos: parsed.valorDescontos } : {}),
    gmail_message_id: meta.gmailMessageId,
    sefaz_fiscal_source: 'xml_email',
    itens,
  };
}

interface ExtractedEmailReceiptCandidate {
  method: InboundExtractionMethod;
  source: 'xml' | 'gmail';
  accessKey44: string | null;
  sefazUrl: string | null;
  purchase: Record<string, unknown>;
}

async function extractReceiptCandidateFromEmail(
  message: GmailMessageFull,
  gmailClient: NfInboxGmailClient,
  receivedAt: string | null,
  deps?: Pick<PollNfInboxDeps, 'extractMediaWithGemini' | 'envSource'>,
): Promise<ExtractedEmailReceiptCandidate | null> {
  const collected: CollectedEmailParts = { plainTexts: [], htmlTexts: [], attachments: [] };
  collectMessageParts(message.payload, collected);

  const loadAttachmentBuffer = async (
    att: CollectedEmailParts['attachments'][number],
  ): Promise<Buffer> => {
    if (att.inlineData) return decodeBase64UrlToBuffer(att.inlineData);
    if (att.attachmentId) return gmailClient.getAttachmentBuffer(message.id, att.attachmentId);
    return Buffer.alloc(0);
  };

  // NÍVEL 1A: Anexo `.xml` direto (NF-e 55 ou NFC-e 65)
  for (const att of collected.attachments) {
    const isXml =
      /\.xml$/i.test(att.filename) ||
      att.mimeType.includes('xml');
    if (!isXml) continue;
    const buf = await loadAttachmentBuffer(att);
    if (buf.length === 0 || buf.length > MAX_UNZIPPED_TOTAL_BYTES) continue;
    const xmlText = buf.toString('utf8');
    if (!/<(?:[a-z0-9]+:)?(?:nfeProc|NFe|infNFe|det)\b/i.test(xmlText)) continue;
    const parsed = parseSefazXmlDocument(xmlText);
    if (parsed.items.length > 0 || parsed.accessKey44) {
      const validKey = parsed.accessKey44 ? validateFiscalAccessKeyMod11(parsed.accessKey44) ?? parsed.accessKey44 : null;
      return {
        method: 'xml_attachment',
        source: 'xml',
        accessKey44: validKey,
        sefazUrl: null,
        purchase: buildPurchaseFromParsedXml(parsed, { gmailMessageId: message.id, receivedAt }),
      };
    }
  }

  // NÍVEL 1B: Anexo `.zip` contendo `.xml` fiscal (descompactação nativa com node:zlib)
  for (const att of collected.attachments) {
    const isZip =
      /\.zip$/i.test(att.filename) ||
      att.mimeType === 'application/zip' ||
      att.mimeType === 'application/x-zip-compressed';
    if (!isZip) continue;
    const buf = await loadAttachmentBuffer(att);
    const xmlEntries = extractXmlFilesFromZipBuffer(buf);
    for (const xmlEntry of xmlEntries) {
      const parsed = parseSefazXmlDocument(xmlEntry.content);
      if (parsed.items.length > 0 || parsed.accessKey44) {
        const validKey = parsed.accessKey44 ? validateFiscalAccessKeyMod11(parsed.accessKey44) ?? parsed.accessKey44 : null;
        return {
          method: 'zip_xml_attachment',
          source: 'xml',
          accessKey44: validKey,
          sefazUrl: null,
          purchase: buildPurchaseFromParsedXml(parsed, { gmailMessageId: message.id, receivedAt }),
        };
      }
    }
  }

  // NÍVEL 2: URL SEFAZ oficial ou Chave de Acesso de 44 dígitos (Módulo 11) no corpo do e-mail
  const combinedBodyText = [
    ...collected.plainTexts,
    ...collected.htmlTexts.map(stripHtmlForTextExtraction),
    ...collected.htmlTexts, // preserva hrefs brutos para extração de URL
  ].join('\n');

  const sefazUrls = extractOfficialSefazUrlsFromText(combinedBodyText);
  const bodyKeys = extractValidFiscalAccessKeysFromText(combinedBodyText);

  if (sefazUrls.length > 0 || bodyKeys.length > 0) {
    const chosenUrl = sefazUrls[0] ?? null;
    const keyFromUrl = chosenUrl
      ? (extractValidFiscalAccessKeysFromText(chosenUrl)[0] ??
          normalizeSefazSpNfceAccessKey44(chosenUrl))
      : null;
    const chosenKey = keyFromUrl ?? bodyKeys[0] ?? null;

    if (chosenKey || chosenUrl) {
      return {
        method: chosenUrl ? 'sefaz_url' : 'access_key_body',
        source: 'gmail',
        accessKey44: chosenKey,
        sefazUrl: chosenUrl,
        purchase: {
          origem: 'Email',
          estabelecimento: 'Estabelecimento',
          data: receivedAt ?? new Date().toISOString(),
          ...(chosenKey ? { chave_acesso: chosenKey } : {}),
          ...(chosenUrl ? { qr_url: chosenUrl, urlNfe: chosenUrl } : {}),
          gmail_message_id: message.id,
          itens: [],
        },
      };
    }
  }

  // NÍVEL 3: Anexo PDF ou Imagem (busca textual rápida de chave -> fallback OCR gemini-3.5-flash-lite)
  const mediaExtractor =
    deps?.extractMediaWithGemini ??
    ((p: { buffer: Buffer; mimeType: string; filename: string }) =>
      extractFiscalReceiptFromMediaWithGemini(p, { envSource: deps?.envSource }));

  for (const att of collected.attachments) {
    const inferredMime =
      att.mimeType && SUPPORTED_MEDIA_MIMES.has(att.mimeType)
        ? att.mimeType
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
    const buf = await loadAttachmentBuffer(att);
    if (buf.length === 0 || buf.length > MAX_MEDIA_BYTES) continue;

    // 3A) Para PDF, tenta achar chave 44 dígitos (Módulo 11) ou URL SEFAZ em texto plano sem custo de IA
    if (inferredMime === 'application/pdf') {
      const latin1Text = buf.toString('latin1');
      const pdfKeys = extractValidFiscalAccessKeysFromText(latin1Text);
      const pdfUrls = extractOfficialSefazUrlsFromText(latin1Text);
      if (pdfKeys.length > 0 || pdfUrls.length > 0) {
        const chosenUrl = pdfUrls[0] ?? null;
        const chosenKey = pdfKeys[0] ?? (chosenUrl ? extractValidFiscalAccessKeysFromText(chosenUrl)[0] ?? null : null);
        return {
          method: 'pdf_text_key',
          source: 'gmail',
          accessKey44: chosenKey,
          sefazUrl: chosenUrl,
          purchase: {
            origem: 'Email',
            estabelecimento: 'Estabelecimento',
            data: receivedAt ?? new Date().toISOString(),
            ...(chosenKey ? { chave_acesso: chosenKey } : {}),
            ...(chosenUrl ? { qr_url: chosenUrl, urlNfe: chosenUrl } : {}),
            gmail_message_id: message.id,
            itens: [],
          },
        };
      }
    }

    // 3B) Fallback multimodal via gemini-3.5-flash-lite
    const ocr = await mediaExtractor({
      buffer: buf,
      mimeType: inferredMime,
      filename: att.filename,
    });
    if (ocr && ocr.is_fiscal_receipt && (ocr.chave_acesso || ocr.itens.length > 0)) {
      const friendlyStore = ocr.estabelecimento
        ? normalizarSupermercado(ocr.estabelecimento) || ocr.estabelecimento
        : 'Estabelecimento';
      return {
        method: 'gemini_media_ocr',
        source: 'gmail',
        accessKey44: ocr.chave_acesso,
        sefazUrl: null,
        purchase: {
          origem: 'Email',
          estabelecimento: friendlyStore,
          mercado: friendlyStore,
          supermercado: friendlyStore,
          rede: friendlyStore,
          ...(ocr.cnpj_emissor ? { cnpj_emissor: ocr.cnpj_emissor } : {}),
          ...(ocr.chave_acesso ? { chave_acesso: ocr.chave_acesso } : {}),
          data: ocr.data_emissao ?? receivedAt ?? new Date().toISOString(),
          ...(ocr.valor_total !== null ? { valor_total: ocr.valor_total } : {}),
          gmail_message_id: message.id,
          itens: ocr.itens.map((it) => ({
            descricao: it.descricao,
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

export async function getNfInboxStatus(deps?: {
  envSource?: NodeJS.ProcessEnv;
  store?: NfInboxStore;
  recentLimit?: number;
}): Promise<NfInboxStatusResponse> {
  const config = getNfInboxPublicConfigStatus(deps?.envSource);
  const store = deps?.store ?? new FirestoreNfInboxStore();
  const [state, recentReceipts] = await Promise.all([
    store.getInboxState().catch(() => null),
    store.listRecentReceipts(deps?.recentLimit ?? 25).catch(() => []),
  ]);

  return {
    ok: true,
    config,
    state,
    recent_receipts: recentReceipts,
  };
}

/**
 * Executa um ciclo completo e idempotente de verificação da caixa fiscal (`nf.recompra@gmail.com`):
 * 1) Lista e-mails não lidos via Gmail API REST (OAuth2 Refresh Token);
 * 2) Reivindica atomicamente cada `gmail_message_id` em `inbound_email_receipts`;
 * 3) Valida anti-spoofing (`Authentication-Results`) e resolve `From -> users/{uid}`;
 * 4) Executa cascata XML / ZIP-XML / URL ou Chave Módulo 11 / PDF-Imagem (`gemini-3.5-flash-lite`);
 * 5) Evita duplicação entre canais (QR Code vs E-mail) e injeta no fluxo existente `executeIngestPurchase`;
 * 6) Drena imediatamente a fila Zero-Touch (`pipeline_jobs`) para os usuários com notas novas.
 */
export async function pollNfInbox(
  options?: {
    trigger?: 'cron' | 'manual' | 'internal';
    maxMessages?: number;
    drainZeroTouch?: boolean;
  },
  deps?: PollNfInboxDeps,
): Promise<NfInboxPollResult> {
  const startedAtMs = Date.now();
  const nowFn = deps?.nowFn ?? (() => new Date());
  const trigger = options?.trigger ?? 'manual';
  const config = resolveNfInboxConfig(deps?.envSource);
  const store = deps?.store ?? new FirestoreNfInboxStore();

  if (!deps?.gmailClient && !config.configured) {
    const result: NfInboxPollResult = {
      ok: true,
      configured: false,
      inbox_email: config.inboxEmail,
      trigger,
      messages_scanned: 0,
      processed: 0,
      duplicates: 0,
      unmatched_sender: 0,
      rejected_spoofing: 0,
      no_fiscal_data: 0,
      skipped_already_handled: 0,
      errors: 0,
      zero_touch_drained_uids: [],
      details: [],
      duration_ms: Date.now() - startedAtMs,
      error: `Caixa fiscal desativada: configure ${config.missingEnvVars.join(', ')} nas variáveis de ambiente.`,
    };
    await store.recordPollState(trigger, result, nowFn().toISOString()).catch(() => {});
    return result;
  }

  const gmailClient = deps?.gmailClient ?? new GmailRestInboxClient(config, deps?.fetchFn);
  const ingestStore = deps?.ingestStore ?? new FirestoreIngestPurchaseStore();
  const maxMessages = Math.max(
    1,
    Math.min(50, Math.trunc(options?.maxMessages ?? config.maxMessagesPerPoll)),
  );

  let messagesScanned = 0;
  let processed = 0;
  let duplicates = 0;
  let unmatchedSender = 0;
  let rejectedSpoofing = 0;
  let noFiscalData = 0;
  let skippedAlreadyHandled = 0;
  let errors = 0;
  const affectedUidsForDrain = new Set<string>();
  const details: NfInboxPollResult['details'] = [];

  try {
    const messageIds = await gmailClient.listUnreadMessageIds(maxMessages);
    messagesScanned = messageIds.length;

    for (const messageId of messageIds) {
      const now = nowFn();
      const nowIso = now.toISOString();

      let fullMessage: GmailMessageFull;
      try {
        fullMessage = await gmailClient.getMessage(messageId);
      } catch (err) {
        errors += 1;
        details.push({
          gmail_message_id: messageId,
          from_email: null,
          uid: null,
          status: 'error',
          extraction_method: 'none',
          chave_acesso: null,
          compra_id: null,
          items_count: 0,
          error: sanitizeInboxErrorMessage(
            err instanceof Error ? err.message : String(err),
            [config.clientSecret, config.refreshToken],
          ),
        });
        continue;
      }

      const headers = fullMessage.payload?.headers ?? [];
      const readHeader = (targetName: string): string | null => {
        const found = headers.find((h) => h.name.trim().toLowerCase() === targetName.toLowerCase());
        return found?.value?.trim() || null;
      };

      const fromRaw = readHeader('From');
      const fromEmail = extractSenderEmailAddress(fromRaw);
      const subject = readHeader('Subject');
      const receivedAt = fullMessage.internalDate
        ? new Date(Number(fullMessage.internalDate)).toISOString()
        : nowIso;
      const authEval = evaluateEmailAuthenticationHeaders(headers);

      // 1) Idempotência nível mensagem (`inbound_email_receipts/{gmailMessageId}`)
      const claim = await store.claimMessage(
        messageId,
        {
          gmail_thread_id: fullMessage.threadId ?? null,
          from_email: fromEmail,
          from_raw: fromRaw,
          subject,
          received_at: receivedAt,
          auth_verdict: authEval.verdict,
          auth_spf: authEval.spf,
          auth_dkim: authEval.dkim,
          auth_dmarc: authEval.dmarc,
        },
        now,
      );

      if (!claim.claimed) {
        skippedAlreadyHandled += 1;
        // Garante que uma mensagem já finalizada não permaneça UNREAD na caixa
        if (claim.existing && TERMINAL_INBOUND_STATUSES.has(claim.existing.status)) {
          await gmailClient
            .applyLabelAndMarkRead(
              messageId,
              claim.existing.label_applied ?? NF_INBOX_LABELS.processed,
            )
            .catch(() => {});
        }
        continue;
      }

      try {
        // 2) Anti-spoofing (SPF/DKIM/DMARC fail sem nenhum pass)
        if (authEval.rejectedSpoofing) {
          const label = await gmailClient
            .applyLabelAndMarkRead(messageId, NF_INBOX_LABELS.quarantine)
            .catch(() => null);
          await store.finalizeMessage(messageId, {
            status: 'rejected_spoofing',
            label_applied: label,
            error: `Falha de autenticidade do remetente (spf=${authEval.spf ?? 'n/a'}, dkim=${authEval.dkim ?? 'n/a'}, dmarc=${authEval.dmarc ?? 'n/a'}).`,
            updated_at: nowIso,
            processed_at: nowIso,
          });
          rejectedSpoofing += 1;
          details.push({
            gmail_message_id: messageId,
            from_email: fromEmail,
            uid: null,
            status: 'rejected_spoofing',
            extraction_method: 'none',
            chave_acesso: null,
            compra_id: null,
            items_count: 0,
            error: 'Falha de autenticidade (SPF/DKIM/DMARC).',
          });
          continue;
        }

        // 3) Resolução do usuário (`From -> users/{uid}`)
        const uid =
          fromEmail && !isSystemOrSelfSender(fromEmail, config.inboxEmail)
            ? await store.findUserUidByEmail(fromEmail)
            : null;

        if (!uid) {
          const label = await gmailClient
            .applyLabelAndMarkRead(messageId, NF_INBOX_LABELS.unmatchedSender)
            .catch(() => null);
          await store.finalizeMessage(messageId, {
            status: 'unmatched_sender',
            label_applied: label,
            error: 'Remetente não corresponde a nenhum usuário cadastrado em users/{uid}.',
            updated_at: nowIso,
            processed_at: nowIso,
          });
          unmatchedSender += 1;
          details.push({
            gmail_message_id: messageId,
            from_email: fromEmail,
            uid: null,
            status: 'unmatched_sender',
            extraction_method: 'none',
            chave_acesso: null,
            compra_id: null,
            items_count: 0,
            error: 'Remetente não cadastrado.',
          });
          continue;
        }

        // 4) Cascata de extração (XML -> ZIP/XML -> URL/Chave Módulo 11 -> PDF/Imagem Gemini)
        const candidate = await extractReceiptCandidateFromEmail(
          fullMessage,
          gmailClient,
          receivedAt,
          deps,
        );

        if (!candidate) {
          const label = await gmailClient
            .applyLabelAndMarkRead(messageId, NF_INBOX_LABELS.noFiscalData)
            .catch(() => null);
          await store.finalizeMessage(messageId, {
            uid,
            status: 'no_fiscal_data',
            extraction_method: 'none',
            label_applied: label,
            error: 'Nenhum XML, chave NF-e/NFC-e válida ou cupom fiscal encontrado no e-mail.',
            updated_at: nowIso,
            processed_at: nowIso,
          });
          noFiscalData += 1;
          details.push({
            gmail_message_id: messageId,
            from_email: fromEmail,
            uid,
            status: 'no_fiscal_data',
            extraction_method: 'none',
            chave_acesso: null,
            compra_id: null,
            items_count: 0,
            error: 'Sem dados fiscais reconhecíveis.',
          });
          continue;
        }

        // 5) Idempotência nível nota fiscal (evita duplicar compra já importada via QR Code ou outro e-mail)
        if (candidate.accessKey44 && ingestStore.findUserPurchaseByFiscalKey) {
          const existingPurchase = await ingestStore.findUserPurchaseByFiscalKey(
            uid,
            candidate.accessKey44,
          );
          if (existingPurchase) {
            const label = await gmailClient
              .applyLabelAndMarkRead(messageId, NF_INBOX_LABELS.duplicate)
              .catch(() => null);
            await store.finalizeMessage(messageId, {
              uid,
              status: 'duplicate_receipt',
              extraction_method: candidate.method,
              chave_acesso: candidate.accessKey44,
              compra_id: existingPurchase.compraId,
              label_applied: label,
              updated_at: nowIso,
              processed_at: nowIso,
            });
            duplicates += 1;
            details.push({
              gmail_message_id: messageId,
              from_email: fromEmail,
              uid,
              status: 'duplicate_receipt',
              extraction_method: candidate.method,
              chave_acesso: candidate.accessKey44,
              compra_id: existingPurchase.compraId,
              items_count: 0,
              error: null,
            });
            continue;
          }
        }

        // 6) Ingestão no pipeline principal (`executeIngestPurchase`) + fila Zero-Touch
        const compraId = candidate.accessKey44
          ? `compra_gmail_${candidate.accessKey44}`
          : `compra_gmail_msg_${sanitizeFirestoreDocId(messageId)}`;

        const forwardedQueueStore =
          deps?.ingestOptions?.zeroTouchQueueStore ?? deps?.zeroTouchRunnerDeps?.queueStore;

        const ingestResult = await executeIngestPurchase(
          {
            uid,
            compraId,
            source: candidate.source,
            ...(candidate.accessKey44 ? { chave_acesso: candidate.accessKey44 } : {}),
            ...(candidate.sefazUrl ? { qr_url: candidate.sefazUrl, urlNfe: candidate.sefazUrl } : {}),
            purchase: candidate.purchase,
          },
          ingestStore,
          {
            ...(deps?.ingestOptions ?? {}),
            ...(forwardedQueueStore ? { zeroTouchQueueStore: forwardedQueueStore } : {}),
            ...(deps?.envSource ? { envSource: deps.envSource } : {}),
          },
        );

        if (ingestResult.status !== 200) {
          throw new Error(ingestResult.error.message || 'Falha ao ingerir compra extraída do e-mail.');
        }

        if (ingestResult.body.idempotentReplay) {
          const label = await gmailClient
            .applyLabelAndMarkRead(messageId, NF_INBOX_LABELS.duplicate)
            .catch(() => null);
          await store.finalizeMessage(messageId, {
            uid,
            status: 'duplicate_receipt',
            extraction_method: candidate.method,
            chave_acesso: candidate.accessKey44,
            compra_id: ingestResult.body.compraId,
            label_applied: label,
            updated_at: nowIso,
            processed_at: nowIso,
          });
          duplicates += 1;
          details.push({
            gmail_message_id: messageId,
            from_email: fromEmail,
            uid,
            status: 'duplicate_receipt',
            extraction_method: candidate.method,
            chave_acesso: candidate.accessKey44,
            compra_id: ingestResult.body.compraId,
            items_count: 0,
            error: null,
          });
          continue;
        }

        const label = await gmailClient
          .applyLabelAndMarkRead(messageId, NF_INBOX_LABELS.processed)
          .catch(() => null);
        const itemsCount =
          ingestResult.body.classifiedItemsCount + ingestResult.body.pendingCurationCount;
        await store.finalizeMessage(messageId, {
          uid,
          status: 'processed',
          extraction_method: candidate.method,
          chave_acesso: candidate.accessKey44,
          compra_id: ingestResult.body.compraId,
          items_count: itemsCount,
          label_applied: label,
          updated_at: nowIso,
          processed_at: nowIso,
        });
        processed += 1;
        affectedUidsForDrain.add(uid);
        details.push({
          gmail_message_id: messageId,
          from_email: fromEmail,
          uid,
          status: 'processed',
          extraction_method: candidate.method,
          chave_acesso: candidate.accessKey44,
          compra_id: ingestResult.body.compraId,
          items_count: itemsCount,
          error: null,
        });
      } catch (err) {
        const messageErr = sanitizeInboxErrorMessage(
          err instanceof Error ? err.message : String(err),
          [config.clientSecret, config.refreshToken],
        );
        await store
          .finalizeMessage(messageId, {
            status: 'error',
            error: messageErr,
            updated_at: nowIso,
          })
          .catch(() => {});
        errors += 1;
        details.push({
          gmail_message_id: messageId,
          from_email: fromEmail,
          uid: null,
          status: 'error',
          extraction_method: 'none',
          chave_acesso: null,
          compra_id: null,
          items_count: 0,
          error: messageErr,
        });
      }
    }

    // 7) Dreno Zero-Touch imediato para os usuários que receberam notas novas
    const shouldDrainZeroTouch =
      options?.drainZeroTouch !== undefined
        ? options.drainZeroTouch
        : Boolean(
            deps?.drainZeroTouchQueueFn ||
              deps?.zeroTouchRunnerDeps ||
              ingestStore instanceof FirestoreIngestPurchaseStore,
          );
    const drainedUids: string[] = [];

    if (shouldDrainZeroTouch && affectedUidsForDrain.size > 0) {
      const fallbackQueueStore =
        deps?.zeroTouchRunnerDeps?.queueStore ??
        deps?.ingestOptions?.zeroTouchQueueStore ??
        (ingestStore instanceof FirestoreIngestPurchaseStore
          ? new FirestoreZeroTouchQueueStore()
          : undefined);

      for (const uid of affectedUidsForDrain) {
        try {
          let drainRes = deps?.drainZeroTouchQueueFn
            ? await deps.drainZeroTouchQueueFn({ limit: 5, force: true, uid })
            : await drainZeroTouchQueue({ limit: 5, force: true, uid }, deps?.zeroTouchRunnerDeps);

          // Garante enfileiramento explícito em `pipeline_jobs` + recálculo (`executeRecalculateUser`)
          // caso nenhum job pendente tenha sido reivindicado no primeiro dreno
          if (drainRes.completed_count === 0 && !deps?.drainZeroTouchQueueFn && fallbackQueueStore) {
            await fallbackQueueStore.enqueueOrCoalesceJob({
              uid,
              triggerSource: 'ingest_purchase',
              needsRecalculate: true,
              debounceMs: 0,
            });
            drainRes = await drainZeroTouchQueue(
              { limit: 5, force: true, uid },
              { ...(deps?.zeroTouchRunnerDeps ?? {}), queueStore: fallbackQueueStore },
            );
          }

          if (drainRes.completed_count > 0) {
            drainedUids.push(uid);
          }
        } catch {
          // O job permanece na fila durável `pipeline_jobs` para o próximo dreno
        }
      }
    }

    const result: NfInboxPollResult = {
      ok: true,
      configured: true,
      inbox_email: config.inboxEmail,
      trigger,
      messages_scanned: messagesScanned,
      processed,
      duplicates,
      unmatched_sender: unmatchedSender,
      rejected_spoofing: rejectedSpoofing,
      no_fiscal_data: noFiscalData,
      skipped_already_handled: skippedAlreadyHandled,
      errors,
      zero_touch_drained_uids: drainedUids,
      details,
      duration_ms: Date.now() - startedAtMs,
    };
    await store.recordPollState(trigger, result, nowFn().toISOString()).catch(() => {});
    return result;
  } catch (err) {
    const fatalMsg = sanitizeInboxErrorMessage(
      err instanceof Error ? err.message : String(err),
      [config.clientSecret, config.refreshToken],
    );
    const result: NfInboxPollResult = {
      ok: false,
      configured: true,
      inbox_email: config.inboxEmail,
      trigger,
      messages_scanned: messagesScanned,
      processed,
      duplicates,
      unmatched_sender: unmatchedSender,
      rejected_spoofing: rejectedSpoofing,
      no_fiscal_data: noFiscalData,
      skipped_already_handled: skippedAlreadyHandled,
      errors: errors + 1,
      zero_touch_drained_uids: [],
      details,
      duration_ms: Date.now() - startedAtMs,
      error: fatalMsg,
    };
    await store.recordPollState(trigger, result, nowFn().toISOString()).catch(() => {});
    return result;
  }
}
