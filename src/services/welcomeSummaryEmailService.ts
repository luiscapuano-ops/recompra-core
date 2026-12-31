import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  DEFAULT_NF_INBOX_EMAIL,
  GmailRestInboxClient,
  resolveNfInboxConfig,
  sanitizeInboxErrorMessage,
} from './nfInboxEmailService.ts';
import { parseHouseholdBasalProfile } from './householdBasalProfileService.ts';

export type WelcomeEmailStatus =
  | 'sent'
  | 'already_sent'
  | 'skipped_not_configured'
  | 'skipped_no_recipient'
  | 'queued_background'
  | 'failed_non_blocking';

export interface RoomPredictionCount {
  room: string;
  count: number;
}

export interface WelcomeSummaryEmailContent {
  subject: string;
  html: string;
  text: string;
  roomBreakdown: RoomPredictionCount[];
  shoppingFrequencyLabel: string;
  predictionsCount: number;
}

export interface WelcomeSummaryUserSnapshot {
  userDoc: Record<string, unknown> | null;
  householdProfileDoc: Record<string, unknown> | null;
  metricsDocs: Array<Record<string, unknown>>;
}

export interface WelcomeSummaryEmailStore {
  getUserSummarySnapshot(uid: string): Promise<WelcomeSummaryUserSnapshot>;
  markWelcomeSummaryEmailSent(uid: string, sentAtIso: string): Promise<void>;
}

export interface WelcomeGmailSender {
  sendRawMessage(rawBase64Url: string): Promise<{ id: string | null }>;
}

export interface SendWelcomeSummaryEmailInput {
  uid: string;
  recipientEmail?: string | null;
  recipientName?: string | null;
  fallbackPredictionsCount?: number;
}

export interface SendWelcomeSummaryEmailDeps {
  store?: WelcomeSummaryEmailStore;
  gmailSender?: WelcomeGmailSender;
  fetchFn?: (
    input: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
  envSource?: NodeJS.ProcessEnv;
  nowFn?: () => Date;
  logger?: Pick<Console, 'info' | 'warn'>;
}

export interface SendWelcomeSummaryEmailResult {
  status: WelcomeEmailStatus;
  sent_at: string | null;
  recipient_email: string | null;
  gmail_message_id?: string | null;
  active_predictions_count: number;
  room_breakdown: RoomPredictionCount[];
  error?: string;
}

const SIMPLE_EMAIL_REGEX = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const inFlightWelcomeUids = new Set<string>();

function readNonEmptyString(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHeaderValue(input: string): string {
  return input.replace(/[\r\n]+/g, ' ').trim();
}

function encodeMimeHeaderUtf8(value: string): string {
  const clean = sanitizeHeaderValue(value);
  // Se houver qualquer caractere não-ASCII, aplica encoded-word RFC 2047 em UTF-8 Base64
  if (/^[\x20-\x7E]*$/.test(clean)) {
    return clean;
  }
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function toBase64Url(input: string): string {
  return Buffer.from(input, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function formatShoppingFrequencyPtBr(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'Conforme o ritmo da sua casa';
  const lowered = trimmed.toLowerCase();
  if (lowered === 'weekly') return 'Toda semana';
  if (lowered === 'biweekly') return 'A cada 15 dias';
  if (lowered === 'monthly') return 'Uma vez por mês';
  if (lowered === 'twice_weekly') return '2x por semana';
  return trimmed;
}

export function buildRoomPredictionBreakdown(
  metricsDocs: ReadonlyArray<Record<string, unknown>>,
): { activeCount: number; rooms: RoomPredictionCount[] } {
  const counts = new Map<string, number>();
  let activeCount = 0;

  for (const doc of metricsDocs) {
    const urgency = typeof doc.urgency_status === 'string' ? doc.urgency_status.trim().toLowerCase() : '';
    if (urgency === 'inactive' || doc.ignorar_reposicao === true) {
      continue;
    }
    activeCount += 1;
    const rawRoom = readNonEmptyString(doc, [
      'onde_guardamos_efetivo',
      'onde_guardamos',
      'room',
      'comodo',
    ]);
    const roomLabel = rawRoom || 'Outros cômodos';
    counts.set(roomLabel, (counts.get(roomLabel) ?? 0) + 1);
  }

  const rooms = Array.from(counts.entries())
    .map(([room, count]) => ({ room, count }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.room.localeCompare(b.room, 'pt-BR');
    });

  return { activeCount, rooms };
}

export function buildWelcomeSummaryEmailContent(params: {
  recipientName?: string | null;
  shoppingFrequency?: string | null;
  metricsDocs: ReadonlyArray<Record<string, unknown>>;
  fallbackPredictionsCount?: number;
  inboxEmail?: string;
}): WelcomeSummaryEmailContent {
  const inboxEmail = sanitizeHeaderValue(params.inboxEmail || DEFAULT_NF_INBOX_EMAIL);
  const firstNameRaw = (params.recipientName ?? '').trim().split(/\s+/)[0] ?? '';
  const safeFirstName = firstNameRaw.length > 0 ? firstNameRaw.slice(0, 60) : '';
  const greeting = safeFirstName ? `Olá, ${safeFirstName}!` : 'Olá!';
  const shoppingFrequencyLabel = formatShoppingFrequencyPtBr(params.shoppingFrequency);
  const breakdown = buildRoomPredictionBreakdown(params.metricsDocs);
  const predictionsCount =
    breakdown.activeCount > 0
      ? breakdown.activeCount
      : Math.max(0, Math.round(params.fallbackPredictionsCount ?? 0));

  const subject = 'Resumo da sua Casa no Recompra';

  const roomsHtml =
    breakdown.rooms.length > 0
      ? breakdown.rooms
          .map(
            (r) => `
              <tr>
                <td style="padding:8px 0;border-bottom:1px solid #eef2f7;color:#1f2937;font-size:14px;">
                  ${escapeHtml(r.room)}
                </td>
                <td align="right" style="padding:8px 0;border-bottom:1px solid #eef2f7;color:#0f766e;font-weight:600;font-size:14px;">
                  ${r.count} ${r.count === 1 ? 'item' : 'itens'}
                </td>
              </tr>`,
          )
          .join('')
      : `
              <tr>
                <td style="padding:8px 0;color:#4b5563;font-size:14px;">
                  Itens iniciais prontos para acompanhar sua despensa
                </td>
                <td align="right" style="padding:8px 0;color:#0f766e;font-weight:600;font-size:14px;">
                  ${predictionsCount} ${predictionsCount === 1 ? 'item' : 'itens'}
                </td>
              </tr>`;

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background-color:#ffffff;border-radius:14px;border:1px solid #e5e7eb;overflow:hidden;">
          <tr>
            <td style="padding:28px 28px 20px 28px;background-color:#0f766e;color:#ffffff;">
              <div style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;opacity:0.9;margin-bottom:6px;">
                Recompra
              </div>
              <h1 style="margin:0;font-size:22px;line-height:1.3;font-weight:700;">
                Bem-vindo! Sua casa já está configurada
              </h1>
            </td>
          </tr>
          <tr>
            <td style="padding:26px 28px;">
              <p style="margin:0 0 14px 0;font-size:15px;line-height:1.6;color:#1f2937;">
                ${escapeHtml(greeting)}
              </p>
              <p style="margin:0 0 20px 0;font-size:15px;line-height:1.6;color:#374151;">
                Já preparamos as primeiras previsões iniciais da sua casa com base no perfil que você acabou de configurar. A partir de agora, o Recompra acompanha o ritmo de consumo para avisar na hora certa o que pode estar acabando.
              </p>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f9fafb;border:1px solid #e5e7eb;border-radius:10px;padding:16px 18px;margin-bottom:22px;">
                <tr>
                  <td>
                    <div style="font-size:13px;font-weight:700;color:#111827;margin-bottom:10px;text-transform:uppercase;letter-spacing:0.04em;">
                      Resumo da sua casa
                    </div>
                    <p style="margin:0 0 6px 0;font-size:14px;color:#374151;">
                      <strong>Frequência de compras:</strong> ${escapeHtml(shoppingFrequencyLabel)}
                    </p>
                    <p style="margin:0 0 14px 0;font-size:14px;color:#374151;">
                      <strong>Itens previstos inicialmente:</strong> ${predictionsCount} ${predictionsCount === 1 ? 'item' : 'itens'}
                    </p>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                      ${roomsHtml}
                    </table>
                  </td>
                </tr>
              </table>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;padding:16px 18px;margin-bottom:20px;">
                <tr>
                  <td>
                    <div style="font-size:14px;font-weight:700;color:#065f46;margin-bottom:6px;">
                      Deixe a sua casa aprender sozinha
                    </div>
                    <p style="margin:0;font-size:14px;line-height:1.6;color:#065f46;">
                      Sempre que fizer compras, basta encaminhar suas notas fiscais ou cupons (XML, PDF, foto ou link da SEFAZ) a partir deste e-mail para
                      <strong><a href="mailto:${escapeHtml(inboxEmail)}" style="color:#065f46;text-decoration:underline;">${escapeHtml(inboxEmail)}</a></strong>.
                      Nós lemos os itens automaticamente e refinamos as previsões da sua casa sem trabalho manual.
                    </p>
                  </td>
                </tr>
              </table>

              <p style="margin:0;font-size:13px;line-height:1.5;color:#6b7280;">
                Um abraço,<br />
                Equipe Recompra
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const roomsText =
    breakdown.rooms.length > 0
      ? breakdown.rooms.map((r) => `- ${r.room}: ${r.count} ${r.count === 1 ? 'item' : 'itens'}`).join('\n')
      : `- Itens previstos inicialmente: ${predictionsCount}`;

  const text = [
    greeting,
    '',
    'Bem-vindo ao Recompra! Sua casa já está configurada e preparamos suas primeiras previsões iniciais.',
    '',
    'Resumo da sua casa:',
    `- Frequência de compras: ${shoppingFrequencyLabel}`,
    `- Itens previstos inicialmente: ${predictionsCount}`,
    roomsText,
    '',
    `Dica para a sua casa aprender automaticamente: basta encaminhar suas notas fiscais ou cupons (XML, PDF, foto ou link da SEFAZ) para ${inboxEmail}.`,
    '',
    'Um abraço,',
    'Equipe Recompra',
  ].join('\n');

  return {
    subject,
    html,
    text,
    roomBreakdown: breakdown.rooms,
    shoppingFrequencyLabel,
    predictionsCount,
  };
}

export function buildRawMimeEmailBase64Url(params: {
  fromEmail: string;
  toEmail: string;
  subject: string;
  text: string;
  html: string;
}): string {
  const fromClean = sanitizeHeaderValue(params.fromEmail);
  const toClean = sanitizeHeaderValue(params.toEmail);
  const boundary = `recompra_boundary_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

  const mimeLines = [
    `From: Recompra <${fromClean}>`,
    `To: <${toClean}>`,
    `Reply-To: ${fromClean}`,
    `Subject: ${encodeMimeHeaderUtf8(params.subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(params.text, 'utf8').toString('base64'),
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(params.html, 'utf8').toString('base64'),
    '',
    `--${boundary}--`,
  ];

  return toBase64Url(mimeLines.join('\r\n'));
}

export class FirestoreWelcomeSummaryEmailStore implements WelcomeSummaryEmailStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async getUserSummarySnapshot(uid: string): Promise<WelcomeSummaryUserSnapshot> {
    const [userSnap, currentProfileSnap, metricsSnap] = await Promise.all([
      this.db.collection('users').doc(uid).get().catch(() => null),
      this.db
        .collection(`users/${uid}/household_profile`)
        .doc('current')
        .get()
        .catch(() => null),
      this.db
        .collection(`users/${uid}/metricas_previsoes`)
        .get()
        .catch(() => null),
    ]);

    const userDoc =
      userSnap && userSnap.exists
        ? ({ id: userSnap.id, ...(userSnap.data() as Record<string, unknown>) } as Record<
            string,
            unknown
          >)
        : null;

    let householdProfileDoc: Record<string, unknown> | null =
      currentProfileSnap && currentProfileSnap.exists
        ? ({
            id: currentProfileSnap.id,
            ...(currentProfileSnap.data() as Record<string, unknown>),
          } as Record<string, unknown>)
        : null;

    if (!householdProfileDoc) {
      const subSnap = await this.db
        .collection(`users/${uid}/household_profile`)
        .limit(5)
        .get()
        .catch(() => null);
      if (subSnap && !subSnap.empty) {
        const first = subSnap.docs[0]!;
        householdProfileDoc = { id: first.id, ...(first.data() as Record<string, unknown>) };
      } else if (userDoc) {
        const embedded =
          (userDoc.household_profile as Record<string, unknown> | undefined) ??
          (userDoc.householdProfile as Record<string, unknown> | undefined);
        if (embedded && typeof embedded === 'object' && !Array.isArray(embedded)) {
          householdProfileDoc = embedded;
        }
      }
    }

    const metricsDocs = metricsSnap
      ? metricsSnap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Record<string, unknown>) }))
      : [];

    return {
      userDoc,
      householdProfileDoc,
      metricsDocs,
    };
  }

  async markWelcomeSummaryEmailSent(uid: string, sentAtIso: string): Promise<void> {
    const userRef = this.db.collection('users').doc(uid);
    const profileRef = this.db.collection(`users/${uid}/household_profile`).doc('current');

    await userRef.set(
      {
        welcome_summary_email_sent_at: sentAtIso,
        updated_at: sentAtIso,
      },
      { merge: true },
    );

    try {
      const profileSnap = await profileRef.get();
      if (profileSnap.exists) {
        await profileRef.set(
          {
            welcome_summary_email_sent_at: sentAtIso,
          },
          { merge: true },
        );
      }
    } catch {
      // Espelho secundário no perfil nunca invalida o carimbo principal em `users/{uid}`
    }
  }
}

export class InMemoryWelcomeSummaryEmailStore implements WelcomeSummaryEmailStore {
  readonly users = new Map<string, Record<string, unknown>>();
  readonly householdProfiles = new Map<string, Record<string, unknown>>();
  readonly metricsByUser = new Map<string, Array<Record<string, unknown>>>();

  constructor(seed?: {
    users?: Record<string, Record<string, unknown>>;
    householdProfiles?: Record<string, Record<string, unknown>>;
    metricsByUser?: Record<string, Array<Record<string, unknown>>>;
  }) {
    for (const [uid, doc] of Object.entries(seed?.users ?? {})) {
      this.users.set(uid, structuredClone(doc));
    }
    for (const [uid, doc] of Object.entries(seed?.householdProfiles ?? {})) {
      this.householdProfiles.set(uid, structuredClone(doc));
    }
    for (const [uid, docs] of Object.entries(seed?.metricsByUser ?? {})) {
      this.metricsByUser.set(uid, structuredClone(docs));
    }
  }

  async getUserSummarySnapshot(uid: string): Promise<WelcomeSummaryUserSnapshot> {
    return {
      userDoc: this.users.has(uid) ? structuredClone(this.users.get(uid)!) : null,
      householdProfileDoc: this.householdProfiles.has(uid)
        ? structuredClone(this.householdProfiles.get(uid)!)
        : null,
      metricsDocs: structuredClone(this.metricsByUser.get(uid) ?? []),
    };
  }

  async markWelcomeSummaryEmailSent(uid: string, sentAtIso: string): Promise<void> {
    const prevUser = this.users.get(uid) ?? { id: uid };
    this.users.set(uid, {
      ...prevUser,
      welcome_summary_email_sent_at: sentAtIso,
      updated_at: sentAtIso,
    });
    if (this.householdProfiles.has(uid)) {
      this.householdProfiles.set(uid, {
        ...this.householdProfiles.get(uid)!,
        welcome_summary_email_sent_at: sentAtIso,
      });
    }
  }
}

/**
 * Envia o e-mail "Resumo da Casa" via `nf.recompra@gmail.com` (Gmail API REST + OAuth2)
 * de forma idempotente e com degradação segura:
 * - Nunca reenvia se `welcome_summary_email_sent_at` já estiver gravado;
 * - Nunca lança exceção nem bloqueia o fluxo de onboarding se `NF_INBOX_*` estiver ausente ou se o envio falhar.
 */
export async function sendWelcomeSummaryEmailIfNeeded(
  input: SendWelcomeSummaryEmailInput,
  deps?: SendWelcomeSummaryEmailDeps,
): Promise<SendWelcomeSummaryEmailResult> {
  const logger = deps?.logger ?? console;
  const nowIso = (deps?.nowFn ? deps.nowFn() : new Date()).toISOString();
  const config = resolveNfInboxConfig(deps?.envSource);
  const store = deps?.store ?? new FirestoreWelcomeSummaryEmailStore();

  let snapshot: WelcomeSummaryUserSnapshot;
  try {
    snapshot = await store.getUserSummarySnapshot(input.uid);
  } catch (err) {
    const safeMsg = sanitizeInboxErrorMessage(
      err instanceof Error ? err.message : String(err),
      [config.clientSecret, config.refreshToken],
    );
    logger.warn(`[onboarding-welcome-email] Falha ao ler perfil/previsões do usuário ${input.uid}: ${safeMsg}`);
    return {
      status: 'failed_non_blocking',
      sent_at: null,
      recipient_email: null,
      active_predictions_count: Math.max(0, Math.round(input.fallbackPredictionsCount ?? 0)),
      room_breakdown: [],
      error: safeMsg,
    };
  }

  const alreadySentAt =
    readNonEmptyString(snapshot.userDoc, ['welcome_summary_email_sent_at']) ??
    readNonEmptyString(snapshot.householdProfileDoc, ['welcome_summary_email_sent_at']);

  const breakdown = buildRoomPredictionBreakdown(snapshot.metricsDocs);
  const resolvedActiveCount =
    breakdown.activeCount > 0
      ? breakdown.activeCount
      : Math.max(0, Math.round(input.fallbackPredictionsCount ?? 0));

  if (alreadySentAt) {
    return {
      status: 'already_sent',
      sent_at: alreadySentAt,
      recipient_email:
        (input.recipientEmail ?? '').trim() ||
        readNonEmptyString(snapshot.userDoc, ['email', 'userEmail']) ||
        null,
      active_predictions_count: resolvedActiveCount,
      room_breakdown: breakdown.rooms,
    };
  }

  if (inFlightWelcomeUids.has(input.uid)) {
    return {
      status: 'already_sent',
      sent_at: null,
      recipient_email:
        (input.recipientEmail ?? '').trim() ||
        readNonEmptyString(snapshot.userDoc, ['email', 'userEmail']) ||
        null,
      active_predictions_count: resolvedActiveCount,
      room_breakdown: breakdown.rooms,
    };
  }

  const candidateEmail =
    (input.recipientEmail ?? '').trim() ||
    readNonEmptyString(snapshot.userDoc, ['email', 'userEmail', 'contactEmail']) ||
    '';

  if (!candidateEmail || !SIMPLE_EMAIL_REGEX.test(candidateEmail)) {
    logger.warn(
      `[onboarding-welcome-email] E-mail de boas-vindas ignorado para uid=${input.uid}: nenhum destinatário válido encontrado.`,
    );
    return {
      status: 'skipped_no_recipient',
      sent_at: null,
      recipient_email: null,
      active_predictions_count: resolvedActiveCount,
      room_breakdown: breakdown.rooms,
    };
  }

  if (!deps?.gmailSender && !config.configured) {
    logger.warn(
      `[onboarding-welcome-email] Envio ignorado (degradação segura) para uid=${input.uid}: variáveis ausentes (${config.missingEnvVars.join(', ')}).`,
    );
    return {
      status: 'skipped_not_configured',
      sent_at: null,
      recipient_email: candidateEmail,
      active_predictions_count: resolvedActiveCount,
      room_breakdown: breakdown.rooms,
    };
  }

  inFlightWelcomeUids.add(input.uid);
  try {
    const recipientName =
      (input.recipientName ?? '').trim() ||
      readNonEmptyString(snapshot.userDoc, ['displayName', 'name', 'nome', 'firstName']) ||
      null;

    const basalProfile = snapshot.householdProfileDoc
      ? parseHouseholdBasalProfile(snapshot.householdProfileDoc)
      : null;

    const rawFrequency =
      basalProfile?.summary.shopping_frequency ??
      readNonEmptyString(snapshot.householdProfileDoc, [
        'shoppingFrequency',
        'shopping_frequency',
        'frequenciaCompras',
        'frequencia_compras',
      ]) ??
      null;

    const emailContent = buildWelcomeSummaryEmailContent({
      recipientName,
      shoppingFrequency: rawFrequency,
      metricsDocs: snapshot.metricsDocs,
      fallbackPredictionsCount: input.fallbackPredictionsCount,
      inboxEmail: config.inboxEmail,
    });

    const rawBase64Url = buildRawMimeEmailBase64Url({
      fromEmail: config.inboxEmail,
      toEmail: candidateEmail,
      subject: emailContent.subject,
      text: emailContent.text,
      html: emailContent.html,
    });

    const gmailSender =
      deps?.gmailSender ?? new GmailRestInboxClient(config, deps?.fetchFn);

    const sentRes = await gmailSender.sendRawMessage(rawBase64Url);

    await store.markWelcomeSummaryEmailSent(input.uid, nowIso).catch((markErr) => {
      const safeMarkMsg = sanitizeInboxErrorMessage(
        markErr instanceof Error ? markErr.message : String(markErr),
        [config.clientSecret, config.refreshToken],
      );
      logger.warn(
        `[onboarding-welcome-email] E-mail enviado para uid=${input.uid}, mas falhou ao gravar welcome_summary_email_sent_at: ${safeMarkMsg}`,
      );
    });

    logger.info(
      `[onboarding-welcome-email] E-mail "Resumo da Casa" enviado com sucesso para uid=${input.uid} (msgId=${sentRes.id ?? 'n/a'}).`,
    );

    return {
      status: 'sent',
      sent_at: nowIso,
      recipient_email: candidateEmail,
      gmail_message_id: sentRes.id,
      active_predictions_count: emailContent.predictionsCount,
      room_breakdown: emailContent.roomBreakdown,
    };
  } catch (err) {
    const safeMsg = sanitizeInboxErrorMessage(
      err instanceof Error ? err.message : String(err),
      [config.clientSecret, config.refreshToken],
    );
    logger.warn(
      `[onboarding-welcome-email] Falha não-bloqueante ao enviar e-mail de boas-vindas para uid=${input.uid}: ${safeMsg}`,
    );
    return {
      status: 'failed_non_blocking',
      sent_at: null,
      recipient_email: candidateEmail,
      active_predictions_count: resolvedActiveCount,
      room_breakdown: breakdown.rooms,
      error: safeMsg,
    };
  } finally {
    inFlightWelcomeUids.delete(input.uid);
  }
}
