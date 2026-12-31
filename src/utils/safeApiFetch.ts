export interface SafeJsonSuccess<T> {
  ok: true;
  status: number;
  data: T;
}

export interface SafeJsonFailure<T = unknown> {
  ok: false;
  status: number;
  isHtmlFallback: boolean;
  contentType: string;
  errorMessage: string;
  data?: T;
}

export type SafeJsonResult<T> = SafeJsonSuccess<T> | SafeJsonFailure<T>;

function extractErrorMessageFromJsonBody(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const rec = body as {
    error?: unknown;
    message?: unknown;
    path?: unknown;
    details?: { message?: unknown };
  };
  if (typeof rec.details?.message === 'string' && rec.details.message.trim().length > 0) {
    return rec.details.message.trim();
  }
  if (typeof rec.error === 'string' && rec.error.trim().length > 0) {
    const pathSuffix =
      typeof rec.path === 'string' && rec.path.trim().length > 0 ? ` (${rec.path.trim()})` : '';
    return `${rec.error.trim()}${pathSuffix}`;
  }
  if (rec.error && typeof rec.error === 'object') {
    const nested = rec.error as { message?: unknown };
    if (typeof nested.message === 'string' && nested.message.trim().length > 0) {
      return nested.message.trim();
    }
  }
  if (typeof rec.message === 'string' && rec.message.trim().length > 0) {
    return rec.message.trim();
  }
  return null;
}

export function isJsonContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return lower.includes('application/json') || lower.includes('+json');
}

export function looksLikeHtmlBody(rawText: string): boolean {
  const trimmed = rawText.trimStart().toLowerCase();
  return (
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<head') ||
    trimmed.startsWith('<body') ||
    trimmed.startsWith('<script')
  );
}

/**
 * Valida explicitamente `Content-Type` JSON e o corpo bruto antes de executar `JSON.parse`,
 * impedindo erros opacos como `Unexpected token '<', "<!doctype "... is not valid JSON` caso
 * um proxy ou fallback HTML responda em vez da API Express.
 */
export async function parseJsonResponseSafe<T>(
  response: Response,
  requestUrl: string,
  fallbackError = 'Resposta inválida recebida da API.',
): Promise<SafeJsonResult<T>> {
  const contentType = response.headers.get('content-type') ?? '';
  let rawText = '';
  try {
    rawText = await response.text();
  } catch {
    return {
      ok: false,
      status: response.status,
      isHtmlFallback: false,
      contentType,
      errorMessage: `Erro HTTP ${response.status}: não foi possível ler o corpo da resposta de ${requestUrl}.`,
    };
  }

  const htmlDetected =
    contentType.toLowerCase().includes('text/html') || looksLikeHtmlBody(rawText);

  if (htmlDetected) {
    const finalUrl = response.url && response.url.trim().length > 0 ? response.url.trim() : requestUrl;
    const isWarmupPage = /Starting Server\.\.\.|Please wait while your application starts/i.test(rawText);
    return {
      ok: false,
      status: response.status,
      isHtmlFallback: true,
      contentType,
      errorMessage: isWarmupPage
        ? `Erro HTTP ${response.status}: o proxy do preview interceptou a resposta de ${requestUrl} com a página de warmup HTML (URL: ${finalUrl} · Content-Type: ${
            contentType || 'desconhecido'
          }).`
        : `Erro HTTP ${response.status}: o servidor/proxy retornou HTML em vez de JSON para ${requestUrl} (URL: ${finalUrl} · Content-Type: ${
            contentType || 'desconhecido'
          }).`,
    };
  }

  if (!isJsonContentType(contentType)) {
    const trimmed = rawText.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      const preview = trimmed.replace(/\s+/g, ' ').slice(0, 160);
      return {
        ok: false,
        status: response.status,
        isHtmlFallback: false,
        contentType,
        errorMessage: `Erro HTTP ${response.status}: resposta não-JSON para ${requestUrl} (Content-Type: ${
          contentType || 'desconhecido'
        })${preview ? ` — ${preview}` : ''}`,
      };
    }
  }

  let parsed: unknown;
  try {
    parsed = rawText.trim().length > 0 ? JSON.parse(rawText) : {};
  } catch {
    return {
      ok: false,
      status: response.status,
      isHtmlFallback: false,
      contentType,
      errorMessage: `Erro HTTP ${response.status}: JSON malformado retornado por ${requestUrl}.`,
    };
  }

  if (!response.ok) {
    const detail = extractErrorMessageFromJsonBody(parsed) ?? fallbackError;
    return {
      ok: false,
      status: response.status,
      isHtmlFallback: false,
      contentType,
      errorMessage: `Erro HTTP ${response.status}: ${detail}`,
      data: parsed as T,
    };
  }

  return {
    ok: true,
    status: response.status,
    data: parsed as T,
  };
}
