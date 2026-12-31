export type RecompraUtmContext =
  | 'checkout'
  | 'product'
  | 'discovery'
  | 'podium'
  | 'app';

export interface RecompraUtmOptions {
  source?: string;
  campaign?: string;
}

export const RECOMPRA_UTM_SOURCE = 'recompra';

/**
 * Anexa as 3 UTMs oficiais do Recompra (`utm_source`, `utm_medium`, `utm_campaign`)
 * na query string **antes** de qualquer fragmento `#hash` (ex.: `#/cart`), preservando
 * todos os parâmetros repetidos de carrinho multi-item VTEX (`sku=...&qty=...&seller=...&sc=...`).
 */
export function withRecompraUtm(
  rawUrl: string,
  context: RecompraUtmContext = 'checkout',
  options?: RecompraUtmOptions,
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('URL vazia informada para withRecompraUtm.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL inválida informada para withRecompraUtm.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Protocolo não permitido em withRecompraUtm: ${parsed.protocol}`);
  }

  const safeMedium = context.trim().toLowerCase() || 'checkout';
  const safeSource = (options?.source ?? RECOMPRA_UTM_SOURCE).trim().toLowerCase() || RECOMPRA_UTM_SOURCE;
  const safeCampaign =
    (options?.campaign ?? `recompra_${safeMedium}`).trim().toLowerCase() ||
    `recompra_${safeMedium}`;

  // URLSearchParams.set preserva parâmetros duplicados de outros nomes (como múltiplos `sku`/`qty`)
  // e serializa a query string estritamente ANTES de `parsed.hash` (ex.: `#/cart`).
  parsed.searchParams.set('utm_source', safeSource);
  parsed.searchParams.set('utm_medium', safeMedium);
  parsed.searchParams.set('utm_campaign', safeCampaign);

  return parsed.toString();
}
