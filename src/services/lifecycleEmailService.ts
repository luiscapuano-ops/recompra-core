import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  DEFAULT_NF_INBOX_EMAIL,
  FirestoreNfInboxStore,
  GmailRestInboxClient,
  resolveNfInboxConfig,
  sanitizeInboxErrorMessage,
  selectBestUserCandidateForEmail,
  type EmailUserCandidate,
} from './nfInboxEmailService.ts';
import {
  buildRawMimeEmailBase64Url,
  buildRoomPredictionBreakdown,
  escapeHtml,
  type WelcomeGmailSender,
} from './welcomeSummaryEmailService.ts';
import {
  parseHouseholdBasalProfile,
  parseTimestampToIso,
} from './householdBasalProfileService.ts';

export const LIFECYCLE_TEMPLATES_COLLECTION = 'config';
export const LIFECYCLE_TEMPLATES_DOC_ID = 'lifecycle_email_templates';
export const LIFECYCLE_TEST_LOGS_DOC_ID = 'lifecycle_email_test_logs';
const MAX_STORED_TEST_EMAIL_LOGS = 100;

export type LifecycleEmailStageKey =
  | 'first_login'
  | 'basal_created'
  | 'first_cart'
  | 'no_receipt_nudge';

export type LifecycleEmailStageCode = 'a' | 'b' | 'c' | 'd';

export type LifecycleEmailLogStatus = 'Enviado' | 'Teste';

export interface LifecycleEmailLogEntry {
  id: string;
  uid: string | null;
  nome: string;
  email: string;
  stage_key: LifecycleEmailStageKey;
  stage_code: LifecycleEmailStageCode;
  stage_label: string;
  sent_at: string;
  gmail_message_id: string | null;
  status: LifecycleEmailLogStatus;
  subject: string | null;
}

export const LIFECYCLE_STAGE_METADATA: Record<
  LifecycleEmailStageKey,
  {
    code: LifecycleEmailStageCode;
    code_upper: 'A' | 'B' | 'C' | 'D';
    label: string;
    short_label: string;
  }
> = {
  first_login: {
    code: 'a',
    code_upper: 'A',
    label: 'A · Boas-vindas (1º Login)',
    short_label: 'Boas-vindas (1º Login)',
  },
  basal_created: {
    code: 'b',
    code_upper: 'B',
    label: 'B · Resumo da Casa (Basal)',
    short_label: 'Resumo da Casa (Basal)',
  },
  first_cart: {
    code: 'c',
    code_upper: 'C',
    label: 'C · 1ª Cotação / Carrinho',
    short_label: '1ª Cotação / Carrinho',
  },
  no_receipt_nudge: {
    code: 'd',
    code_upper: 'D',
    label: 'D · Lembrete 1ª NF',
    short_label: 'Lembrete 1ª NF',
  },
};

export function getLifecycleStageLabel(stageKey: LifecycleEmailStageKey): string {
  return LIFECYCLE_STAGE_METADATA[stageKey].label;
}

export type LifecycleEmailDispatchStatus =
  | 'sent'
  | 'already_sent'
  | 'skipped_disabled'
  | 'skipped_not_configured'
  | 'skipped_no_recipient'
  | 'failed_non_blocking';

export interface LifecycleEmailTemplate {
  stage_key: LifecycleEmailStageKey;
  stage_code: LifecycleEmailStageCode;
  title: string;
  enabled: boolean;
  rule_summary: string;
  extra_days_after_cycle?: number;
  subject: string;
  body_text: string;
  cta_label: string;
  cta_url: string;
  available_variables: string[];
  sent_count: number;
  updated_at: string | null;
  updated_by: string | null;
}

export interface LifecycleEmailTemplatesConfig {
  version: number;
  templates: Record<LifecycleEmailStageKey, LifecycleEmailTemplate>;
  updated_at: string | null;
  updated_by: string | null;
}

export interface LifecycleUserTrackingEntry {
  sent_at: string;
  gmail_message_id: string | null;
  subject: string;
}

export interface LifecycleUserSnapshot {
  uid: string;
  userDoc: Record<string, unknown> | null;
  householdProfileDoc: Record<string, unknown> | null;
  metricsDocs: Array<Record<string, unknown>>;
  purchasesCount: number;
}

export interface LifecycleEmailStore {
  getTemplatesConfig(): Promise<LifecycleEmailTemplatesConfig>;
  saveTemplatesConfig(
    config: LifecycleEmailTemplatesConfig,
    actorEmail: string,
    nowIso: string,
  ): Promise<LifecycleEmailTemplatesConfig>;
  incrementTemplateSentCount(stageKey: LifecycleEmailStageKey, nowIso: string): Promise<void>;
  getUserSnapshot(uid: string): Promise<LifecycleUserSnapshot>;
  findUserSnapshotByEmail?(email: string): Promise<LifecycleUserSnapshot | null>;
  markLifecycleEmailSent(
    uid: string,
    stageKey: LifecycleEmailStageKey,
    entry: LifecycleUserTrackingEntry,
  ): Promise<void>;
  listUsersForNoReceiptNudge(limit?: number): Promise<LifecycleUserSnapshot[]>;
  recordTestEmailLog?(entry: LifecycleEmailLogEntry): Promise<void>;
  listLifecycleEmailLogs?(params?: {
    limit?: number;
    stage?: LifecycleEmailStageKey | 'all';
  }): Promise<LifecycleEmailLogEntry[]>;
}

export interface TriggerLifecycleEmailInput {
  uid: string;
  stageKey: LifecycleEmailStageKey;
  recipientEmail?: string | null;
  recipientName?: string | null;
  variables?: Record<string, string | number | null | undefined>;
}

export interface TriggerLifecycleEmailResult {
  stage_key: LifecycleEmailStageKey;
  status: LifecycleEmailDispatchStatus;
  sent_at: string | null;
  recipient_email: string | null;
  gmail_message_id: string | null;
  subject: string | null;
  error?: string;
}

export interface LifecycleEmailDeps {
  store?: LifecycleEmailStore;
  gmailSender?: WelcomeGmailSender;
  fetchFn?: (
    input: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
  envSource?: NodeJS.ProcessEnv;
  nowFn?: () => Date;
  logger?: Pick<Console, 'info' | 'warn'>;
}

export const LIFECYCLE_STAGE_KEYS: ReadonlyArray<LifecycleEmailStageKey> = [
  'first_login',
  'basal_created',
  'first_cart',
  'no_receipt_nudge',
];

const SIMPLE_EMAIL_REGEX = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const DEFAULT_APP_URL = 'https://recompra.app';
const inFlightLifecycleKeys = new Set<string>();

function readNonEmptyString(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return null;
}

export function sanitizeSafeCtaUrl(rawUrl: string | null | undefined): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return DEFAULT_APP_URL;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // Fallback seguro
  }
  return DEFAULT_APP_URL;
}

export function buildDefaultLifecycleTemplates(): LifecycleEmailTemplatesConfig {
  return {
    version: 1,
    updated_at: null,
    updated_by: null,
    templates: {
      first_login: {
        stage_key: 'first_login',
        stage_code: 'a',
        title: 'Boas-vindas no 1º Login',
        enabled: true,
        rule_summary: 'Disparado automaticamente 1 vez no 1º login do usuário (POST /api/users/first-login).',
        subject: 'Bem-vindo ao Recompra, {{nome}}! Veja tudo o que já está pronto para você',
        body_text: [
          'Olá, {{nome}}!',
          '',
          'Que bom ter você no Recompra. Desde o seu primeiro acesso, você já pode economizar tempo e dinheiro nas compras da sua casa:',
          '',
          '- **Lista Basal da Casa**: configure o perfil da sua casa em 1 minuto e tenha sua despensa organizada por cômodos.',
          '- **Interesses & Descobertas**: escolha temas que combinam com você para receber sugestões semanais selecionadas.',
          '- **Cotação e Carrinho nas 4 redes**: compare o total da sua compra entre os principais supermercados em segundos.',
          '- **Colar Lista**: cole uma lista de texto pronta e deixe o app montar o carrinho automaticamente.',
          '- **Não quer comprar online? Então envie sua lista de compras direto para o seu WhatsApp ou para alguém que vai no mercado já com tudo definido**.',
          '',
          '**Importe suas Notas Fiscais e mantenha seu acesso gratuito nesta versão:** basta importar pelo menos **1 Nota Fiscal por mês** (por QR Code, encaminhando para {{inbox_email}} ou conectando seu Gmail) para evoluir de nível e destravar recursos inteligentes sem custo nesta versão (novos planos poderão surgir no futuro).',
        ].join('\n'),
        cta_label: 'Abrir o Recompra',
        cta_url: DEFAULT_APP_URL,
        available_variables: ['nome', 'inbox_email', 'nivel_atual'],
        sent_count: 0,
        updated_at: null,
        updated_by: null,
      },
      basal_created: {
        stage_key: 'basal_created',
        stage_code: 'b',
        title: 'Resumo da Casa (Basal V6 salvo)',
        enabled: true,
        rule_summary: 'Disparado 1 vez logo após salvar o Diagnóstico Basal V6 (POST /api/users/onboarding-complete).',
        subject: 'Sua casa já está configurada no Recompra ({{total_itens_basais}} itens previstos)',
        body_text: [
          'Olá, {{nome}}!',
          '',
          'Seu Diagnóstico Basal foi salvo e já organizamos **{{total_itens_basais}} itens iniciais** de acordo com o ritmo da sua casa (**{{frequencia_compras}}**).',
          '',
          'Resumo por cômodo:',
          '{{resumo_comodos}}',
          '',
          'Agora você já pode montar e cotar seu **1º carrinho**:',
          '- **Lista em 1 Clique**: leve os itens essenciais direto para o carrinho.',
          '- **Colar Texto**: adicione rapidamente qualquer item extra.',
          '- **1 Mercado vs. Dividir**: descubra onde vale comprar tudo junto ou dividir para economizar mais.',
          '- **Buscar Similar**: troque produtos por alternativas disponíveis com melhor preço.',
          '- **WhatsApp**: envie a lista finalizada direto para o seu WhatsApp se preferir comprar na loja física.',
          '',
          '**Próximo passo para manter seu acesso gratuito (1 NF/mês):** depois da compra, importe sua Nota Fiscal (encaminhando para {{inbox_email}}, lendo o QR Code ou conectando seu Gmail) para a casa aprender suas marcas reais.',
        ].join('\n'),
        cta_label: 'Montar meu 1º carrinho',
        cta_url: DEFAULT_APP_URL,
        available_variables: [
          'nome',
          'total_itens_basais',
          'frequencia_compras',
          'resumo_comodos',
          'inbox_email',
        ],
        sent_count: 0,
        updated_at: null,
        updated_by: null,
      },
      first_cart: {
        stage_key: 'first_cart',
        stage_code: 'c',
        title: 'Parabéns pela 1ª Cotação',
        enabled: true,
        rule_summary: 'Disparado 1 vez quando o usuário realiza a 1ª cotação de carrinho (POST /api/core/user-signal com event="first_cart_compared").',
        subject: 'Parabéns pela sua 1ª cotação no Recompra! Economia estimada de {{economia_formatada}}',
        body_text: [
          'Olá, {{nome}}!',
          '',
          'Parabéns! Você acabou de concluir sua **1ª cotação de carrinho** no Recompra:',
          '',
          '- **Itens cotados**: {{qtd_itens}}',
          '- **Melhor opção encontrada**: {{melhor_loja}} ({{total_melhor_loja}})',
          '- **Economia estimada**: {{economia_formatada}}',
          '',
          'Quando finalizar essa compra, **importe a Nota Fiscal** no Recompra (QR Code, encaminhamento para {{inbox_email}} ou Gmail conectado) para subir de nível e destravar gratuitamente:',
          '- **Histórico de Compras** completo e organizado;',
          '- **Análise de Gastos** e evolução de preços pagos;',
          '- **Produtos da Sua Casa** com suas marcas preferidas;',
          '- **Previsão Inteligente** calibrada pelo consumo real da sua casa.',
        ].join('\n'),
        cta_label: 'Importar minha Nota Fiscal',
        cta_url: DEFAULT_APP_URL,
        available_variables: [
          'nome',
          'qtd_itens',
          'melhor_loja',
          'total_melhor_loja',
          'economia_formatada',
          'inbox_email',
        ],
        sent_count: 0,
        updated_at: null,
        updated_by: null,
      },
      no_receipt_nudge: {
        stage_key: 'no_receipt_nudge',
        stage_code: 'd',
        title: 'Lembrete para Importar 1ª Nota Fiscal',
        enabled: true,
        rule_summary: 'Disparo único no daily-pipeline após ciclo_da_casa + dias extras se purchases_count == 0.',
        extra_days_after_cycle: 3,
        subject: '{{nome}}, que tal importar sua 1ª nota fiscal e deixar o Recompra aprender sua casa?',
        body_text: [
          'Olá, {{nome}}!',
          '',
          'Passaram alguns dias desde que você configurou sua casa (ciclo estimado de {{ciclo_da_casa}} dias) e ainda não recebemos sua primeira Nota Fiscal.',
          '',
          'Importar uma nota leva poucos segundos e você pode escolher o canal que preferir:',
          '- **Encaminhar por e-mail**: envie o XML, PDF, foto ou link da nota para **{{inbox_email}}** usando este mesmo e-mail cadastrado.',
          '- **Ler QR Code no app**: aponte a câmera do celular para o QR Code do cupom fiscal.',
          '- **Conectar Gmail no app**: importe automaticamente suas notas fiscais de supermercado sem esforço.',
          '',
          'Assim você sobe para o **Nível 4 (Casa Ativa)**, mantém seu acesso gratuito (1 NF/mês) e destrava histórico, análise de gastos e previsões reais da sua casa.',
        ].join('\n'),
        cta_label: 'Importar minha 1ª nota agora',
        cta_url: DEFAULT_APP_URL,
        available_variables: ['nome', 'ciclo_da_casa', 'dias_extras', 'inbox_email'],
        sent_count: 0,
        updated_at: null,
        updated_by: null,
      },
    },
  };
}

export function normalizeLifecycleTemplatesConfig(raw: unknown): LifecycleEmailTemplatesConfig {
  const defaults = buildDefaultLifecycleTemplates();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  const rawTemplates =
    obj.templates && typeof obj.templates === 'object' && !Array.isArray(obj.templates)
      ? (obj.templates as Record<string, unknown>)
      : {};

  const templates = {} as Record<LifecycleEmailStageKey, LifecycleEmailTemplate>;
  for (const key of LIFECYCLE_STAGE_KEYS) {
    const def = defaults.templates[key];
    const inc = rawTemplates[key];
    if (inc && typeof inc === 'object' && !Array.isArray(inc)) {
      const incObj = inc as Record<string, unknown>;
      const rawExtra = Number(incObj.extra_days_after_cycle);
      templates[key] = {
        stage_key: def.stage_key,
        stage_code: def.stage_code,
        title:
          typeof incObj.title === 'string' && incObj.title.trim().length > 0
            ? incObj.title.trim()
            : def.title,
        enabled: typeof incObj.enabled === 'boolean' ? incObj.enabled : def.enabled,
        rule_summary:
          typeof incObj.rule_summary === 'string' && incObj.rule_summary.trim().length > 0
            ? incObj.rule_summary.trim()
            : def.rule_summary,
        ...(key === 'no_receipt_nudge'
          ? {
              extra_days_after_cycle:
                Number.isFinite(rawExtra) && rawExtra >= 0 && rawExtra <= 60
                  ? Math.trunc(rawExtra)
                  : (def.extra_days_after_cycle ?? 3),
            }
          : {}),
        subject:
          typeof incObj.subject === 'string' && incObj.subject.trim().length > 0
            ? incObj.subject.trim()
            : def.subject,
        body_text:
          typeof incObj.body_text === 'string' && incObj.body_text.trim().length > 0
            ? incObj.body_text
            : def.body_text,
        cta_label:
          typeof incObj.cta_label === 'string' && incObj.cta_label.trim().length > 0
            ? incObj.cta_label.trim()
            : def.cta_label,
        cta_url: sanitizeSafeCtaUrl(typeof incObj.cta_url === 'string' ? incObj.cta_url : def.cta_url),
        available_variables: [...def.available_variables],
        sent_count:
          typeof incObj.sent_count === 'number' &&
          Number.isFinite(incObj.sent_count) &&
          incObj.sent_count >= 0
            ? Math.trunc(incObj.sent_count)
            : 0,
        updated_at: typeof incObj.updated_at === 'string' ? incObj.updated_at : null,
        updated_by: typeof incObj.updated_by === 'string' ? incObj.updated_by : null,
      };
    } else {
      templates[key] = { ...def };
    }
  }

  return {
    version: typeof obj.version === 'number' && Number.isFinite(obj.version) ? Math.trunc(obj.version) : 1,
    templates,
    updated_at: typeof obj.updated_at === 'string' ? obj.updated_at : null,
    updated_by: typeof obj.updated_by === 'string' ? obj.updated_by : null,
  };
}

export function interpolateTemplateVariables(
  templateText: string,
  variables: Record<string, string | number | null | undefined>,
): string {
  return templateText.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, rawKey: string) => {
    const val = variables[rawKey];
    if (val === null || val === undefined) return '';
    return String(val);
  });
}

function formatInlineSafeHtml(escapedLine: string): string {
  // Como a entrada já passou por escapeHtml(), **texto** só pode envolver texto seguro
  return escapedLine.replace(/\*\*([^*\n]+?)\*\*/g, '<strong style="color:#0f172a;">$1</strong>');
}

/**
 * Converte texto simples editável em blocos HTML seguros (100% protegido contra XSS):
 * - Escapa todos os caracteres HTML ANTES de aplicar formatação;
 * - Suporta parágrafos separados por linha em branco, listas `- ` / `* ` e `**negrito**`.
 */
export function renderPlainTextBlocksToSafeHtml(plainText: string): string {
  const normalized = plainText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';

  const lines = normalized.split('\n');
  const htmlParts: string[] = [];
  let paragraphLines: string[] = [];
  let listItems: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const joined = paragraphLines
      .map((line) => formatInlineSafeHtml(escapeHtml(line)))
      .join('<br />');
    htmlParts.push(
      `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.65;color:#334155;">${joined}</p>`,
    );
    paragraphLines = [];
  };

  const flushList = () => {
    if (listItems.length === 0) return;
    const itemsHtml = listItems
      .map(
        (item) =>
          `<li style="margin:0 0 8px 0;font-size:14px;line-height:1.6;color:#1e293b;">${formatInlineSafeHtml(escapeHtml(item))}</li>`,
      )
      .join('');
    htmlParts.push(
      `<ul style="margin:0 0 16px 0;padding:12px 16px 6px 30px;background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;">${itemsHtml}</ul>`,
    );
    listItems = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }
    const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) {
      flushParagraph();
      listItems.push(bulletMatch[1]!.trim());
    } else {
      flushList();
      paragraphLines.push(trimmed);
    }
  }

  flushParagraph();
  flushList();

  return htmlParts.join('\n');
}

export function renderLifecycleEmailContent(params: {
  template: Pick<LifecycleEmailTemplate, 'subject' | 'body_text' | 'cta_label' | 'cta_url' | 'title'>;
  variables: Record<string, string | number | null | undefined>;
  inboxEmail?: string;
}): { subject: string; html: string; text: string } {
  const mergedVars: Record<string, string | number | null | undefined> = {
    inbox_email: params.inboxEmail ?? DEFAULT_NF_INBOX_EMAIL,
    ...params.variables,
  };

  const subject = interpolateTemplateVariables(params.template.subject, mergedVars)
    .replace(/[\r\n]+/g, ' ')
    .trim();
  const interpolatedBody = interpolateTemplateVariables(params.template.body_text, mergedVars).trim();
  const ctaLabel = interpolateTemplateVariables(params.template.cta_label, mergedVars).trim();
  const safeCtaUrl = sanitizeSafeCtaUrl(params.template.cta_url);
  const bodyHtml = renderPlainTextBlocksToSafeHtml(interpolatedBody);
  const safeInbox = escapeHtml(String(mergedVars.inbox_email ?? DEFAULT_NF_INBOX_EMAIL));

  const ctaHtml = ctaLabel
    ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:22px 0 18px 0;">
        <tr>
          <td align="center" style="border-radius:10px;background-color:#0f766e;">
            <a href="${escapeHtml(safeCtaUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:12px 24px;font-size:14px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;">
              ${escapeHtml(ctaLabel)}
            </a>
          </td>
        </tr>
      </table>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f1f5f9;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background-color:#ffffff;border-radius:14px;border:1px solid #e2e8f0;overflow:hidden;">
          <tr>
            <td style="padding:24px 28px 20px 28px;background-color:#0f766e;color:#ffffff;">
              <div style="font-size:11px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;opacity:0.9;margin-bottom:6px;">
                Recompra
              </div>
              <h1 style="margin:0;font-size:20px;line-height:1.35;font-weight:700;color:#ffffff;">
                ${escapeHtml(subject)}
              </h1>
            </td>
          </tr>
          <tr>
            <td style="padding:26px 28px 22px 28px;">
              ${bodyHtml}
              ${ctaHtml}
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:18px;border-top:1px solid #e2e8f0;padding-top:14px;">
                <tr>
                  <td style="font-size:12px;line-height:1.5;color:#64748b;">
                    Dica: encaminhe suas notas fiscais (XML, PDF, foto ou link SEFAZ) para
                    <strong style="color:#0f766e;">${safeInbox}</strong>.<br />
                    Um abraço, Equipe Recompra.
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    interpolatedBody.replace(/\*\*([^*\n]+?)\*\*/g, '$1'),
    '',
    ctaLabel ? `${ctaLabel}: ${safeCtaUrl}` : '',
    '',
    'Um abraço,',
    'Equipe Recompra',
  ]
    .filter((l, idx, arr) => !(l === '' && arr[idx - 1] === ''))
    .join('\n')
    .trim();

  return { subject, html, text };
}

export function resolveHouseholdCycleDays(
  householdProfileDoc: Record<string, unknown> | null,
): { cycleDays: number; frequencyLabel: string } {
  const basal = householdProfileDoc ? parseHouseholdBasalProfile(householdProfileDoc) : null;
  const rawFreq = (
    basal?.summary.shopping_frequency ??
    readNonEmptyString(householdProfileDoc, [
      'shoppingFrequency',
      'shopping_frequency',
      'frequenciaCompras',
      'frequencia_compras',
    ]) ??
    ''
  )
    .trim()
    .toLowerCase();

  if (rawFreq === 'twice_weekly' || rawFreq.includes('2x')) {
    return { cycleDays: 4, frequencyLabel: '2x por semana' };
  }
  if (rawFreq === 'biweekly' || rawFreq.includes('quinzen') || rawFreq.includes('15')) {
    return { cycleDays: 15, frequencyLabel: 'A cada 15 dias' };
  }
  if (rawFreq === 'monthly' || rawFreq.includes('mensal') || rawFreq.includes('mês')) {
    return { cycleDays: 30, frequencyLabel: 'Uma vez por mês' };
  }
  return { cycleDays: 7, frequencyLabel: 'Toda semana' };
}

export function buildSampleVariablesForStage(
  stageKey: LifecycleEmailStageKey,
  inboxEmail = DEFAULT_NF_INBOX_EMAIL,
): Record<string, string | number> {
  switch (stageKey) {
    case 'first_login':
      return {
        nome: 'Luis',
        inbox_email: inboxEmail,
        nivel_atual: 'Nível 1 — Explorador',
      };
    case 'basal_created':
      return {
        nome: 'Luis',
        total_itens_basais: 42,
        frequencia_compras: 'Toda semana',
        resumo_comodos: '- Despensa/Armário: 18 itens\n- Geladeira: 12 itens\n- Área de Serviço: 7 itens\n- Banheiro: 5 itens',
        inbox_email: inboxEmail,
      };
    case 'first_cart':
      return {
        nome: 'Luis',
        qtd_itens: 18,
        melhor_loja: 'Mambo',
        total_melhor_loja: 'R$ 248,90',
        economia_formatada: 'R$ 37,40',
        inbox_email: inboxEmail,
      };
    case 'no_receipt_nudge':
      return {
        nome: 'Luis',
        ciclo_da_casa: 7,
        dias_extras: 3,
        inbox_email: inboxEmail,
      };
  }
}

const VALID_LIFECYCLE_STAGE_SET = new Set<string>(LIFECYCLE_STAGE_KEYS);

function isLifecycleStageKey(value: unknown): value is LifecycleEmailStageKey {
  return typeof value === 'string' && VALID_LIFECYCLE_STAGE_SET.has(value);
}

export function extractLifecycleEmailLogsFromUsers(
  users: Array<{ uid: string; data: Record<string, unknown> }>,
): LifecycleEmailLogEntry[] {
  const logs: LifecycleEmailLogEntry[] = [];

  for (const { uid, data } of users) {
    const email = readNonEmptyString(data, ['email', 'userEmail', 'contactEmail']) ?? '';
    const nome =
      readNonEmptyString(data, ['displayName', 'name', 'nome', 'firstName']) ??
      (email.includes('@') ? email.split('@')[0] : null) ??
      uid;

    const rawLifecycle =
      data.lifecycle_emails &&
      typeof data.lifecycle_emails === 'object' &&
      !Array.isArray(data.lifecycle_emails)
        ? (data.lifecycle_emails as Record<string, unknown>)
        : null;

    let foundBasalInLifecycle = false;

    if (rawLifecycle) {
      for (const stageKey of LIFECYCLE_STAGE_KEYS) {
        const rawEntry = rawLifecycle[stageKey];
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
        const entryObj = rawEntry as Record<string, unknown>;
        const sentAt = parseTimestampToIso(entryObj.sent_at ?? entryObj.sentAt);
        if (!sentAt) continue;

        if (stageKey === 'basal_created') {
          foundBasalInLifecycle = true;
        }

        const subject = readNonEmptyString(entryObj, ['subject']);
        const gmailMessageId = readNonEmptyString(entryObj, [
          'gmail_message_id',
          'gmailMessageId',
        ]);
        const isTest =
          entryObj.is_test === true ||
          (subject !== null && subject.trim().toUpperCase().startsWith('[TESTE]'));
        const meta = LIFECYCLE_STAGE_METADATA[stageKey];

        logs.push({
          id: `${uid}__${stageKey}__${sentAt}`,
          uid,
          nome,
          email,
          stage_key: stageKey,
          stage_code: meta.code,
          stage_label: meta.label,
          sent_at: sentAt,
          gmail_message_id: gmailMessageId,
          status: isTest ? 'Teste' : 'Enviado',
          subject,
        });
      }
    }

    // Compatibilidade com campo legado welcome_summary_email_sent_at (Etapa B)
    if (!foundBasalInLifecycle) {
      const legacySentAt = parseTimestampToIso(
        data.welcome_summary_email_sent_at ?? data.welcomeSummaryEmailSentAt,
      );
      if (legacySentAt) {
        const meta = LIFECYCLE_STAGE_METADATA.basal_created;
        logs.push({
          id: `${uid}__basal_created__${legacySentAt}`,
          uid,
          nome,
          email,
          stage_key: 'basal_created',
          stage_code: meta.code,
          stage_label: meta.label,
          sent_at: legacySentAt,
          gmail_message_id: null,
          status: 'Enviado',
          subject: null,
        });
      }
    }
  }

  return logs;
}

function normalizeStoredTestEmailLogs(rawDoc: unknown): LifecycleEmailLogEntry[] {
  if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) return [];
  const entries = (rawDoc as Record<string, unknown>).entries;
  if (!Array.isArray(entries)) return [];

  const out: LifecycleEmailLogEntry[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    if (!isLifecycleStageKey(obj.stage_key)) continue;
    const sentAt = parseTimestampToIso(obj.sent_at);
    const email = readNonEmptyString(obj, ['email']);
    if (!sentAt || !email) continue;

    const meta = LIFECYCLE_STAGE_METADATA[obj.stage_key];
    const uid = readNonEmptyString(obj, ['uid']);
    const nome =
      readNonEmptyString(obj, ['nome']) ??
      (email.includes('@') ? email.split('@')[0] : null) ??
      'Teste';
    const gmailMessageId = readNonEmptyString(obj, ['gmail_message_id']);
    const subject = readNonEmptyString(obj, ['subject']);
    const id =
      readNonEmptyString(obj, ['id']) ??
      `test__${obj.stage_key}__${sentAt}__${gmailMessageId ?? i}`;

    out.push({
      id,
      uid,
      nome,
      email,
      stage_key: obj.stage_key,
      stage_code: meta.code,
      stage_label: meta.label,
      sent_at: sentAt,
      gmail_message_id: gmailMessageId,
      status: 'Teste',
      subject,
    });
  }
  return out;
}

function sortAndSliceLifecycleLogs(
  logs: LifecycleEmailLogEntry[],
  params?: { limit?: number; stage?: LifecycleEmailStageKey | 'all' },
): LifecycleEmailLogEntry[] {
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(params?.limit ?? 50)));
  const stageFilter = params?.stage && params.stage !== 'all' ? params.stage : null;
  const filtered = stageFilter ? logs.filter((entry) => entry.stage_key === stageFilter) : logs;
  return [...filtered]
    .sort((a, b) => {
      const timeDiff = Date.parse(b.sent_at) - Date.parse(a.sent_at);
      if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    })
    .slice(0, safeLimit);
}

export class FirestoreLifecycleEmailStore implements LifecycleEmailStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async getTemplatesConfig(): Promise<LifecycleEmailTemplatesConfig> {
    const snap = await this.db
      .collection(LIFECYCLE_TEMPLATES_COLLECTION)
      .doc(LIFECYCLE_TEMPLATES_DOC_ID)
      .get()
      .catch(() => null);
    return normalizeLifecycleTemplatesConfig(snap?.exists ? snap.data() : null);
  }

  async saveTemplatesConfig(
    config: LifecycleEmailTemplatesConfig,
    actorEmail: string,
    nowIso: string,
  ): Promise<LifecycleEmailTemplatesConfig> {
    const normalized = normalizeLifecycleTemplatesConfig({
      ...config,
      updated_at: nowIso,
      updated_by: actorEmail.trim() || 'super_admin',
    });
    await this.db
      .collection(LIFECYCLE_TEMPLATES_COLLECTION)
      .doc(LIFECYCLE_TEMPLATES_DOC_ID)
      .set(normalized, { merge: true });
    return normalized;
  }

  async incrementTemplateSentCount(
    stageKey: LifecycleEmailStageKey,
    nowIso: string,
  ): Promise<void> {
    const ref = this.db
      .collection(LIFECYCLE_TEMPLATES_COLLECTION)
      .doc(LIFECYCLE_TEMPLATES_DOC_ID);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = normalizeLifecycleTemplatesConfig(snap.exists ? snap.data() : null);
      current.templates[stageKey].sent_count = (current.templates[stageKey].sent_count ?? 0) + 1;
      current.updated_at = nowIso;
      tx.set(ref, current, { merge: true });
    });
  }

  async getUserSnapshot(uid: string): Promise<LifecycleUserSnapshot> {
    const userRef = this.db.collection('users').doc(uid);
    const [userSnap, profileSnap, metricsSnap, comprasCountSnap] = await Promise.all([
      userRef.get().catch(() => null),
      userRef.collection('household_profile').doc('current').get().catch(() => null),
      userRef.collection('metricas_previsoes').limit(300).get().catch(() => null),
      userRef.collection('compras').count().get().catch(() => null),
    ]);

    const userDoc =
      userSnap && userSnap.exists
        ? ({ id: userSnap.id, ...(userSnap.data() as Record<string, unknown>) } as Record<
            string,
            unknown
          >)
        : null;

    let householdProfileDoc: Record<string, unknown> | null =
      profileSnap && profileSnap.exists
        ? ({ id: profileSnap.id, ...(profileSnap.data() as Record<string, unknown>) } as Record<
            string,
            unknown
          >)
        : null;

    if (!householdProfileDoc && userDoc) {
      const embedded =
        (userDoc.household_profile as Record<string, unknown> | undefined) ??
        (userDoc.householdProfile as Record<string, unknown> | undefined);
      if (embedded && typeof embedded === 'object' && !Array.isArray(embedded)) {
        householdProfileDoc = embedded;
      }
    }

    const metricsDocs = metricsSnap
      ? metricsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
      : [];
    const purchasesCount = Number(comprasCountSnap?.data().count ?? 0);

    return {
      uid,
      userDoc,
      householdProfileDoc,
      metricsDocs,
      purchasesCount: Number.isFinite(purchasesCount) ? Math.max(0, Math.trunc(purchasesCount)) : 0,
    };
  }

  async findUserSnapshotByEmail(email: string): Promise<LifecycleUserSnapshot | null> {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return null;
    const inboxStore = new FirestoreNfInboxStore(this.db);
    const uid = await inboxStore.findUserUidByEmail(normalized);
    if (!uid) return null;
    const snapshot = await this.getUserSnapshot(uid);
    if (!snapshot.userDoc && !snapshot.householdProfileDoc && snapshot.metricsDocs.length === 0) {
      return null;
    }
    return snapshot;
  }

  async markLifecycleEmailSent(
    uid: string,
    stageKey: LifecycleEmailStageKey,
    entry: LifecycleUserTrackingEntry,
  ): Promise<void> {
    const userRef = this.db.collection('users').doc(uid);
    const patch: Record<string, unknown> = {
      lifecycle_emails: {
        [stageKey]: entry,
      },
      updated_at: entry.sent_at,
    };
    if (stageKey === 'basal_created') {
      patch.welcome_summary_email_sent_at = entry.sent_at;
    }
    await userRef.set(patch, { merge: true });
  }

  async listUsersForNoReceiptNudge(limit = 300): Promise<LifecycleUserSnapshot[]> {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const usersSnap = await this.db.collection('users').limit(safeLimit).get();
    const out: LifecycleUserSnapshot[] = [];
    for (const doc of usersSnap.docs) {
      const data = (doc.data() ?? {}) as Record<string, unknown>;
      const lifecycleMap =
        data.lifecycle_emails && typeof data.lifecycle_emails === 'object'
          ? (data.lifecycle_emails as Record<string, unknown>)
          : null;
      if (lifecycleMap?.no_receipt_nudge) continue;
      const snap = await this.getUserSnapshot(doc.id);
      if (snap.purchasesCount === 0) {
        out.push(snap);
      }
    }
    return out;
  }

  async recordTestEmailLog(entry: LifecycleEmailLogEntry): Promise<void> {
    const ref = this.db
      .collection(LIFECYCLE_TEMPLATES_COLLECTION)
      .doc(LIFECYCLE_TEST_LOGS_DOC_ID);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = normalizeStoredTestEmailLogs(snap.exists ? snap.data() : null);
      const nextEntries = [entry, ...existing.filter((e) => e.id !== entry.id)].slice(
        0,
        MAX_STORED_TEST_EMAIL_LOGS,
      );
      tx.set(
        ref,
        {
          entries: nextEntries,
          updated_at: entry.sent_at,
        },
        { merge: true },
      );
    });
  }

  async listLifecycleEmailLogs(params?: {
    limit?: number;
    stage?: LifecycleEmailStageKey | 'all';
  }): Promise<LifecycleEmailLogEntry[]> {
    const [usersSnap, testLogsSnap] = await Promise.all([
      this.db.collection('users').limit(1000).get(),
      this.db
        .collection(LIFECYCLE_TEMPLATES_COLLECTION)
        .doc(LIFECYCLE_TEST_LOGS_DOC_ID)
        .get()
        .catch(() => null),
    ]);

    const userDocs = usersSnap.docs.map((doc) => ({
      uid: doc.id,
      data: (doc.data() ?? {}) as Record<string, unknown>,
    }));
    const productionLogs = extractLifecycleEmailLogsFromUsers(userDocs);
    const testLogs = normalizeStoredTestEmailLogs(
      testLogsSnap && testLogsSnap.exists ? testLogsSnap.data() : null,
    );

    return sortAndSliceLifecycleLogs([...productionLogs, ...testLogs], params);
  }
}

export class InMemoryLifecycleEmailStore implements LifecycleEmailStore {
  config: LifecycleEmailTemplatesConfig = buildDefaultLifecycleTemplates();
  readonly users = new Map<string, Record<string, unknown>>();
  readonly householdProfiles = new Map<string, Record<string, unknown>>();
  readonly metricsByUser = new Map<string, Array<Record<string, unknown>>>();
  readonly purchasesCountByUser = new Map<string, number>();
  readonly testLogs: LifecycleEmailLogEntry[] = [];

  constructor(seed?: {
    config?: Partial<LifecycleEmailTemplatesConfig>;
    users?: Record<string, Record<string, unknown>>;
    householdProfiles?: Record<string, Record<string, unknown>>;
    metricsByUser?: Record<string, Array<Record<string, unknown>>>;
    purchasesCountByUser?: Record<string, number>;
  }) {
    if (seed?.config) {
      this.config = normalizeLifecycleTemplatesConfig(seed.config);
    }
    for (const [uid, doc] of Object.entries(seed?.users ?? {})) {
      this.users.set(uid, structuredClone(doc));
    }
    for (const [uid, doc] of Object.entries(seed?.householdProfiles ?? {})) {
      this.householdProfiles.set(uid, structuredClone(doc));
    }
    for (const [uid, docs] of Object.entries(seed?.metricsByUser ?? {})) {
      this.metricsByUser.set(uid, structuredClone(docs));
    }
    for (const [uid, count] of Object.entries(seed?.purchasesCountByUser ?? {})) {
      this.purchasesCountByUser.set(uid, count);
    }
  }

  async getTemplatesConfig(): Promise<LifecycleEmailTemplatesConfig> {
    return structuredClone(this.config);
  }

  async saveTemplatesConfig(
    config: LifecycleEmailTemplatesConfig,
    actorEmail: string,
    nowIso: string,
  ): Promise<LifecycleEmailTemplatesConfig> {
    this.config = normalizeLifecycleTemplatesConfig({
      ...config,
      updated_at: nowIso,
      updated_by: actorEmail,
    });
    return structuredClone(this.config);
  }

  async incrementTemplateSentCount(
    stageKey: LifecycleEmailStageKey,
    nowIso: string,
  ): Promise<void> {
    this.config.templates[stageKey].sent_count += 1;
    this.config.updated_at = nowIso;
  }

  async getUserSnapshot(uid: string): Promise<LifecycleUserSnapshot> {
    return {
      uid,
      userDoc: this.users.has(uid) ? structuredClone(this.users.get(uid)!) : null,
      householdProfileDoc: this.householdProfiles.has(uid)
        ? structuredClone(this.householdProfiles.get(uid)!)
        : null,
      metricsDocs: structuredClone(this.metricsByUser.get(uid) ?? []),
      purchasesCount: this.purchasesCountByUser.get(uid) ?? 0,
    };
  }

  async findUserSnapshotByEmail(email: string): Promise<LifecycleUserSnapshot | null> {
    const target = email.trim().toLowerCase();
    if (!target) return null;

    const candidates: EmailUserCandidate[] = [];
    for (const [uid, data] of this.users.entries()) {
      const candidateEmail = readNonEmptyString(data, ['email', 'userEmail', 'contactEmail'])?.toLowerCase();
      if (candidateEmail !== target) continue;

      const explicitPurchases = Number(data.purchases_count ?? data.purchasesCount ?? 0);
      const purchasesCount = Math.max(
        this.purchasesCountByUser.get(uid) ?? 0,
        Number.isFinite(explicitPurchases) && explicitPurchases > 0 ? Math.trunc(explicitPurchases) : 0,
      );
      const metricsCount = (this.metricsByUser.get(uid) ?? []).length;
      const hasHouseholdProfile =
        this.householdProfiles.has(uid) ||
        Boolean(data.household_profile ?? data.householdProfile);
      const lastActivityIso = parseTimestampToIso(
        data.last_login_at ?? data.lastLoginAt ?? data.updated_at ?? data.updatedAt ?? data.created_at,
      );
      const lastActivityMs = lastActivityIso ? Date.parse(lastActivityIso) : 0;

      candidates.push({
        uid,
        purchasesCount,
        hasHouseholdProfile,
        metricsCount,
        lastActivityMs: Number.isFinite(lastActivityMs) ? lastActivityMs : 0,
      });
    }

    const winner = selectBestUserCandidateForEmail(candidates);
    if (!winner) return null;
    return this.getUserSnapshot(winner.uid);
  }

  async markLifecycleEmailSent(
    uid: string,
    stageKey: LifecycleEmailStageKey,
    entry: LifecycleUserTrackingEntry,
  ): Promise<void> {
    const prev = this.users.get(uid) ?? { id: uid };
    const prevLifecycle =
      prev.lifecycle_emails && typeof prev.lifecycle_emails === 'object'
        ? (prev.lifecycle_emails as Record<string, unknown>)
        : {};
    this.users.set(uid, {
      ...prev,
      lifecycle_emails: {
        ...prevLifecycle,
        [stageKey]: structuredClone(entry),
      },
      ...(stageKey === 'basal_created' ? { welcome_summary_email_sent_at: entry.sent_at } : {}),
      updated_at: entry.sent_at,
    });
  }

  async listUsersForNoReceiptNudge(): Promise<LifecycleUserSnapshot[]> {
    const out: LifecycleUserSnapshot[] = [];
    for (const uid of this.users.keys()) {
      const snap = await this.getUserSnapshot(uid);
      if (snap.purchasesCount === 0) {
        out.push(snap);
      }
    }
    return out;
  }

  async recordTestEmailLog(entry: LifecycleEmailLogEntry): Promise<void> {
    this.testLogs.unshift(structuredClone(entry));
    if (this.testLogs.length > MAX_STORED_TEST_EMAIL_LOGS) {
      this.testLogs.length = MAX_STORED_TEST_EMAIL_LOGS;
    }
  }

  async listLifecycleEmailLogs(params?: {
    limit?: number;
    stage?: LifecycleEmailStageKey | 'all';
  }): Promise<LifecycleEmailLogEntry[]> {
    const userDocs: Array<{ uid: string; data: Record<string, unknown> }> = [];
    for (const [uid, data] of this.users.entries()) {
      userDocs.push({ uid, data });
    }
    const productionLogs = extractLifecycleEmailLogsFromUsers(userDocs);
    return sortAndSliceLifecycleLogs(
      [...productionLogs, ...this.testLogs.map((e) => structuredClone(e))],
      params,
    );
  }
}

function getAlreadySentAtForStage(
  snapshot: LifecycleUserSnapshot,
  stageKey: LifecycleEmailStageKey,
): string | null {
  const lifecycle =
    snapshot.userDoc?.lifecycle_emails &&
    typeof snapshot.userDoc.lifecycle_emails === 'object' &&
    !Array.isArray(snapshot.userDoc.lifecycle_emails)
      ? (snapshot.userDoc.lifecycle_emails as Record<string, unknown>)
      : null;

  const stageEntry = lifecycle?.[stageKey];
  if (stageEntry && typeof stageEntry === 'object' && !Array.isArray(stageEntry)) {
    const sentAt = readNonEmptyString(stageEntry as Record<string, unknown>, ['sent_at']);
    if (sentAt) return sentAt;
  }
  // Compatibilidade estrita com `welcome_summary_email_sent_at` para a etapa `basal_created`
  if (stageKey === 'basal_created') {
    return (
      readNonEmptyString(snapshot.userDoc, ['welcome_summary_email_sent_at']) ??
      readNonEmptyString(snapshot.householdProfileDoc, ['welcome_summary_email_sent_at'])
    );
  }
  return null;
}

/**
 * Disparo idempotente de uma das 4 etapas da régua de ativação via `nf.recompra@gmail.com`.
 * - Garante no máximo 1 envio por etapa por usuário (`users/{uid}.lifecycle_emails.{stage_key}`);
 * - Nunca lança exceção bloqueante se `NF_INBOX_*` estiver ausente ou se o envio falhar.
 */
export async function triggerLifecycleEmailIfNeeded(
  input: TriggerLifecycleEmailInput,
  deps?: LifecycleEmailDeps,
): Promise<TriggerLifecycleEmailResult> {
  const logger = deps?.logger ?? console;
  const now = deps?.nowFn ? deps.nowFn() : new Date();
  const nowIso = now.toISOString();
  const nfConfig = resolveNfInboxConfig(deps?.envSource);
  const store = deps?.store ?? new FirestoreLifecycleEmailStore();

  const [templatesConfig, snapshot] = await Promise.all([
    store.getTemplatesConfig(),
    store.getUserSnapshot(input.uid),
  ]);

  const template = templatesConfig.templates[input.stageKey];
  if (!template.enabled) {
    return {
      stage_key: input.stageKey,
      status: 'skipped_disabled',
      sent_at: null,
      recipient_email: null,
      gmail_message_id: null,
      subject: null,
    };
  }

  const candidateEmail =
    (input.recipientEmail ?? '').trim() ||
    readNonEmptyString(snapshot.userDoc, ['email', 'userEmail', 'contactEmail']) ||
    '';

  const alreadySentAt = getAlreadySentAtForStage(snapshot, input.stageKey);
  if (alreadySentAt) {
    return {
      stage_key: input.stageKey,
      status: 'already_sent',
      sent_at: alreadySentAt,
      recipient_email: candidateEmail || null,
      gmail_message_id: null,
      subject: null,
    };
  }

  const inFlightKey = `${input.uid}::${input.stageKey}`;
  if (inFlightLifecycleKeys.has(inFlightKey)) {
    return {
      stage_key: input.stageKey,
      status: 'already_sent',
      sent_at: null,
      recipient_email: candidateEmail || null,
      gmail_message_id: null,
      subject: null,
    };
  }

  if (!candidateEmail || !SIMPLE_EMAIL_REGEX.test(candidateEmail)) {
    return {
      stage_key: input.stageKey,
      status: 'skipped_no_recipient',
      sent_at: null,
      recipient_email: null,
      gmail_message_id: null,
      subject: null,
    };
  }

  if (!deps?.gmailSender && !nfConfig.configured) {
    logger.warn(
      `[lifecycle-email] Envio ${input.stageKey} ignorado (degradação segura) para uid=${input.uid}: NF_INBOX_* não configurado.`,
    );
    return {
      stage_key: input.stageKey,
      status: 'skipped_not_configured',
      sent_at: null,
      recipient_email: candidateEmail,
      gmail_message_id: null,
      subject: null,
    };
  }

  inFlightLifecycleKeys.add(inFlightKey);
  try {
    const rawName =
      (input.recipientName ?? '').trim() ||
      readNonEmptyString(snapshot.userDoc, ['displayName', 'name', 'nome', 'firstName']) ||
      '';
    const firstName = rawName.split(/\s+/)[0]?.slice(0, 60) || 'amigo(a)';
    const breakdown = buildRoomPredictionBreakdown(snapshot.metricsDocs);
    const { cycleDays, frequencyLabel } = resolveHouseholdCycleDays(snapshot.householdProfileDoc);
    const roomsText =
      breakdown.rooms.length > 0
        ? breakdown.rooms
            .map((r) => `- ${r.room}: ${r.count} ${r.count === 1 ? 'item' : 'itens'}`)
            .join('\n')
        : `- Itens iniciais prontos: ${breakdown.activeCount}`;

    const mergedVars: Record<string, string | number | null | undefined> = {
      nome: firstName,
      inbox_email: nfConfig.inboxEmail,
      total_itens_basais: breakdown.activeCount,
      frequencia_compras: frequencyLabel,
      resumo_comodos: roomsText,
      ciclo_da_casa: cycleDays,
      dias_extras: template.extra_days_after_cycle ?? 3,
      nivel_atual: 'Nível 1 — Explorador',
      ...(input.variables ?? {}),
    };

    const rendered = renderLifecycleEmailContent({
      template,
      variables: mergedVars,
      inboxEmail: nfConfig.inboxEmail,
    });

    const rawBase64Url = buildRawMimeEmailBase64Url({
      fromEmail: nfConfig.inboxEmail,
      toEmail: candidateEmail,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });

    const sender = deps?.gmailSender ?? new GmailRestInboxClient(nfConfig, deps?.fetchFn);
    const sent = await sender.sendRawMessage(rawBase64Url);

    await store
      .markLifecycleEmailSent(input.uid, input.stageKey, {
        sent_at: nowIso,
        gmail_message_id: sent.id,
        subject: rendered.subject,
      })
      .catch(() => {});

    await store.incrementTemplateSentCount(input.stageKey, nowIso).catch(() => {});

    logger.info(
      `[lifecycle-email] Etapa ${input.stageKey} enviada para uid=${input.uid} (msgId=${sent.id ?? 'n/a'}).`,
    );

    return {
      stage_key: input.stageKey,
      status: 'sent',
      sent_at: nowIso,
      recipient_email: candidateEmail,
      gmail_message_id: sent.id,
      subject: rendered.subject,
    };
  } catch (err) {
    const safeMsg = sanitizeInboxErrorMessage(
      err instanceof Error ? err.message : String(err),
      [nfConfig.clientSecret, nfConfig.refreshToken],
    );
    logger.warn(
      `[lifecycle-email] Falha não-bloqueante na etapa ${input.stageKey} para uid=${input.uid}: ${safeMsg}`,
    );
    return {
      stage_key: input.stageKey,
      status: 'failed_non_blocking',
      sent_at: null,
      recipient_email: candidateEmail,
      gmail_message_id: null,
      subject: null,
      error: safeMsg,
    };
  } finally {
    inFlightLifecycleKeys.delete(inFlightKey);
  }
}

/**
 * Envia um e-mail real de teste (renderizado em HTML responsivo) usando o texto atual salvo
 * ou um rascunho informado no payload, SEM gravar trava de idempotência em nenhum usuário.
 */
export async function sendLifecycleTestEmail(
  params: {
    stageKey: LifecycleEmailStageKey;
    toEmail: string;
    overrideTemplate?: Partial<Pick<LifecycleEmailTemplate, 'subject' | 'body_text' | 'cta_label' | 'cta_url'>>;
  },
  deps?: LifecycleEmailDeps,
): Promise<{
  ok: boolean;
  stage_key: LifecycleEmailStageKey;
  to_email: string;
  subject: string;
  gmail_message_id: string | null;
  matched_user_uid?: string | null;
  used_real_user_data?: boolean;
  error?: string;
}> {
  const toClean = params.toEmail.trim();
  if (!SIMPLE_EMAIL_REGEX.test(toClean)) {
    return {
      ok: false,
      stage_key: params.stageKey,
      to_email: toClean,
      subject: '',
      gmail_message_id: null,
      matched_user_uid: null,
      used_real_user_data: false,
      error: 'Informe um endereço de e-mail válido para o envio de teste.',
    };
  }

  const nfConfig = resolveNfInboxConfig(deps?.envSource);
  if (!deps?.gmailSender && !nfConfig.configured) {
    return {
      ok: false,
      stage_key: params.stageKey,
      to_email: toClean,
      subject: '',
      gmail_message_id: null,
      matched_user_uid: null,
      used_real_user_data: false,
      error: `Envio não configurado no servidor (faltam: ${nfConfig.missingEnvVars.join(', ')}).`,
    };
  }

  const store = deps?.store ?? new FirestoreLifecycleEmailStore();
  const config = await store.getTemplatesConfig();
  const baseTpl = config.templates[params.stageKey];
  const mergedTpl = {
    ...baseTpl,
    ...(params.overrideTemplate?.subject?.trim()
      ? { subject: params.overrideTemplate.subject.trim() }
      : {}),
    ...(params.overrideTemplate?.body_text?.trim()
      ? { body_text: params.overrideTemplate.body_text }
      : {}),
    ...(params.overrideTemplate?.cta_label?.trim()
      ? { cta_label: params.overrideTemplate.cta_label.trim() }
      : {}),
    ...(params.overrideTemplate?.cta_url?.trim()
      ? { cta_url: sanitizeSafeCtaUrl(params.overrideTemplate.cta_url) }
      : {}),
  };

  const sampleVars = buildSampleVariablesForStage(params.stageKey, nfConfig.inboxEmail);
  if (params.stageKey === 'no_receipt_nudge') {
    sampleVars.dias_extras = mergedTpl.extra_days_after_cycle ?? 3;
  }

  // Lookup real do destinatário na coleção `users` com desempate determinístico por histórico ativo:
  // popula {{nome}} (e ciclo_da_casa / total_itens_basais / frequencia_compras / resumo_comodos / nivel_atual)
  // com dados reais quando encontrado, mantendo fallback de exemplo apenas para campos ausentes ou e-mail não cadastrado.
  let matchedUserUid: string | null = null;
  let matchedUserName: string | null = null;
  let usedRealUserData = false;
  if (typeof store.findUserSnapshotByEmail === 'function') {
    try {
      const matchedSnapshot = await store.findUserSnapshotByEmail(toClean);
      if (
        matchedSnapshot &&
        (matchedSnapshot.userDoc ||
          matchedSnapshot.householdProfileDoc ||
          matchedSnapshot.metricsDocs.length > 0)
      ) {
        matchedUserUid = matchedSnapshot.uid;

        const rawRealName = readNonEmptyString(matchedSnapshot.userDoc, [
          'displayName',
          'name',
          'nome',
          'firstName',
        ]);
        if (rawRealName) {
          matchedUserName = rawRealName;
          const firstName = rawRealName.split(/\s+/)[0]?.slice(0, 60);
          if (firstName) {
            sampleVars.nome = firstName;
            usedRealUserData = true;
          }
        }

        if (matchedSnapshot.householdProfileDoc) {
          const { cycleDays, frequencyLabel } = resolveHouseholdCycleDays(
            matchedSnapshot.householdProfileDoc,
          );
          sampleVars.ciclo_da_casa = cycleDays;
          sampleVars.frequencia_compras = frequencyLabel;
          usedRealUserData = true;
        }

        if (matchedSnapshot.metricsDocs.length > 0) {
          const breakdown = buildRoomPredictionBreakdown(matchedSnapshot.metricsDocs);
          if (breakdown.activeCount > 0) {
            sampleVars.total_itens_basais = breakdown.activeCount;
            if (breakdown.rooms.length > 0) {
              sampleVars.resumo_comodos = breakdown.rooms
                .map((r) => `- ${r.room}: ${r.count} ${r.count === 1 ? 'item' : 'itens'}`)
                .join('\n');
            }
            usedRealUserData = true;
          }
        } else if (matchedSnapshot.householdProfileDoc) {
          const parsedProfile = parseHouseholdBasalProfile(matchedSnapshot.householdProfileDoc);
          if (parsedProfile && parsedProfile.summary.basal_cart_count > 0) {
            sampleVars.total_itens_basais = parsedProfile.summary.basal_cart_count;
            usedRealUserData = true;
          }
        }

        const tierProfile =
          matchedSnapshot.userDoc?.tier_profile &&
          typeof matchedSnapshot.userDoc.tier_profile === 'object' &&
          !Array.isArray(matchedSnapshot.userDoc.tier_profile)
            ? (matchedSnapshot.userDoc.tier_profile as Record<string, unknown>)
            : null;
        if (tierProfile) {
          const lvlNum = Number(tierProfile.effective_level_number ?? tierProfile.level_number);
          const lvlLabel = readNonEmptyString(tierProfile, ['effective_level_label', 'level_label']);
          if (Number.isFinite(lvlNum) && lvlNum >= 1 && lvlLabel) {
            sampleVars.nivel_atual = `Nível ${Math.trunc(lvlNum)} — ${lvlLabel}`;
            usedRealUserData = true;
          }
        }
      }
    } catch {
      // Degradação segura: mantém variáveis de exemplo caso a consulta de usuário falhe
    }
  }

  const rendered = renderLifecycleEmailContent({
    template: mergedTpl,
    variables: sampleVars,
    inboxEmail: nfConfig.inboxEmail,
  });
  const testSubject = `[TESTE] ${rendered.subject}`;

  try {
    const rawBase64Url = buildRawMimeEmailBase64Url({
      fromEmail: nfConfig.inboxEmail,
      toEmail: toClean,
      subject: testSubject,
      text: rendered.text,
      html: rendered.html,
    });
    const sender = deps?.gmailSender ?? new GmailRestInboxClient(nfConfig, deps?.fetchFn);
    const sent = await sender.sendRawMessage(rawBase64Url);

    if (typeof store.recordTestEmailLog === 'function') {
      const sentAtIso = (deps?.nowFn ? deps.nowFn() : new Date()).toISOString();
      const stageMeta = LIFECYCLE_STAGE_METADATA[params.stageKey];
      try {
        await store.recordTestEmailLog({
          id: `test__${params.stageKey}__${sentAtIso}__${sent.id ?? 'nogmailid'}`,
          uid: matchedUserUid,
          nome:
            matchedUserName ??
            (toClean.includes('@') ? toClean.split('@')[0]! : null) ??
            String(sampleVars.nome ?? 'Teste'),
          email: toClean,
          stage_key: params.stageKey,
          stage_code: stageMeta.code,
          stage_label: stageMeta.label,
          sent_at: sentAtIso,
          gmail_message_id: sent.id ?? null,
          status: 'Teste',
          subject: testSubject,
        });
      } catch (logErr) {
        deps?.logger?.warn?.(
          `[lifecycleEmail] Falha não-bloqueante ao registrar histórico do envio de teste (${params.stageKey}): ${
            logErr instanceof Error ? logErr.message : String(logErr)
          }`,
        );
      }
    }

    return {
      ok: true,
      stage_key: params.stageKey,
      to_email: toClean,
      subject: testSubject,
      gmail_message_id: sent.id,
      matched_user_uid: matchedUserUid,
      used_real_user_data: usedRealUserData,
    };
  } catch (err) {
    return {
      ok: false,
      stage_key: params.stageKey,
      to_email: toClean,
      subject: testSubject,
      gmail_message_id: null,
      matched_user_uid: matchedUserUid,
      used_real_user_data: usedRealUserData,
      error: sanitizeInboxErrorMessage(
        err instanceof Error ? err.message : String(err),
        [nfConfig.clientSecret, nfConfig.refreshToken],
      ),
    };
  }
}

export async function listLifecycleEmailLogs(
  params?: {
    limit?: number;
    stage?: LifecycleEmailStageKey | 'all';
  },
  deps?: LifecycleEmailDeps,
): Promise<LifecycleEmailLogEntry[]> {
  const store = deps?.store ?? new FirestoreLifecycleEmailStore();
  if (typeof store.listLifecycleEmailLogs !== 'function') {
    return [];
  }
  return store.listLifecycleEmailLogs(params);
}

export interface NoReceiptNudgeBatchResult {
  scanned_users: number;
  eligible_users: number;
  sent_count: number;
  skipped_count: number;
  failed_count: number;
  sent_uids: string[];
}

/**
 * Job diário (acoplado ao `daily-pipeline`): dispara o e-mail (d) `no_receipt_nudge`
 * uma única vez após `ciclo_da_casa + extra_days_after_cycle` (padrão 3 dias)
 * para usuários com `purchases_count === 0`.
 */
export async function runNoReceiptNudgeDailyBatch(
  deps?: LifecycleEmailDeps & { maxUsers?: number },
): Promise<NoReceiptNudgeBatchResult> {
  const now = deps?.nowFn ? deps.nowFn() : new Date();
  const store = deps?.store ?? new FirestoreLifecycleEmailStore();
  const config = await store.getTemplatesConfig();
  const tpl = config.templates.no_receipt_nudge;

  if (!tpl.enabled) {
    return {
      scanned_users: 0,
      eligible_users: 0,
      sent_count: 0,
      skipped_count: 0,
      failed_count: 0,
      sent_uids: [],
    };
  }

  const extraDays =
    typeof tpl.extra_days_after_cycle === 'number' && Number.isFinite(tpl.extra_days_after_cycle)
      ? Math.max(0, Math.trunc(tpl.extra_days_after_cycle))
      : 3;

  const candidates = await store.listUsersForNoReceiptNudge(deps?.maxUsers ?? 300);
  const dayMs = 24 * 60 * 60 * 1000;
  let eligible = 0;
  let sentCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  const sentUids: string[] = [];

  for (const snap of candidates) {
    if (snap.purchasesCount > 0) {
      skippedCount += 1;
      continue;
    }
    if (getAlreadySentAtForStage(snap, 'no_receipt_nudge')) {
      skippedCount += 1;
      continue;
    }

    const { cycleDays } = resolveHouseholdCycleDays(snap.householdProfileDoc);
    const startIso =
      parseTimestampToIso(
        snap.householdProfileDoc?.created_at ??
          snap.householdProfileDoc?.createdAt ??
          snap.householdProfileDoc?.updated_at ??
          snap.userDoc?.first_login_at ??
          snap.userDoc?.firstLoginAt ??
          snap.userDoc?.created_at ??
          snap.userDoc?.createdAt,
      ) ?? null;

    if (!startIso) {
      skippedCount += 1;
      continue;
    }

    const elapsedDays = (now.getTime() - Date.parse(startIso)) / dayMs;
    if (!Number.isFinite(elapsedDays) || elapsedDays < cycleDays + extraDays) {
      skippedCount += 1;
      continue;
    }

    eligible += 1;
    const res = await triggerLifecycleEmailIfNeeded(
      {
        uid: snap.uid,
        stageKey: 'no_receipt_nudge',
        variables: {
          ciclo_da_casa: cycleDays,
          dias_extras: extraDays,
        },
      },
      { ...deps, store, nowFn: () => now },
    );

    if (res.status === 'sent') {
      sentCount += 1;
      sentUids.push(snap.uid);
    } else if (res.status === 'failed_non_blocking') {
      failedCount += 1;
    } else {
      skippedCount += 1;
    }
  }

  return {
    scanned_users: candidates.length,
    eligible_users: eligible,
    sent_count: sentCount,
    skipped_count: skippedCount,
    failed_count: failedCount,
    sent_uids: sentUids,
  };
}
