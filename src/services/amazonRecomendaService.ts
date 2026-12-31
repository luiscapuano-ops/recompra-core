import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { stripDiacritics, validateGs1Gtin } from '../engines/ingestion.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  FIRESTORE_WRITE_BATCH_CHUNK,
  STORE_SKU_INDEX_COLLECTION,
} from './storeEanIndexService.ts';

export const AMAZON_RECOMENDA_CATEGORIES_COLLECTION = 'amazon_recomenda_categories';
export const AMAZON_RECOMENDA_CONFIG_COLLECTION = 'config';
export const AMAZON_RECOMENDA_STATUS_DOC_ID = 'amazon_recomenda_status';
export const AMAZON_RECOMENDA_SCHEMA_VERSION = '1.0';

export const MAX_AMAZON_RECOMENDA_CATEGORIES = 100;
export const MAX_AMAZON_RECOMENDA_OPTIONS_PER_CATEGORY = 100;

const ASIN_REGEX = /^[A-Z0-9]{10}$/;
const SAFE_CATEGORY_ID_REGEX = /^[a-zA-Z0-9._-]{1,120}$/;
const SAFE_ASSOCIATE_TAG_REGEX = /^[a-zA-Z0-9._-]{2,80}$/;
const SAFE_TAXONOMY_KEY_REGEX = /^[a-z0-9_]+(?:__[a-z0-9_]+)?$/;

export const FORBIDDEN_SCRAPED_PRICE_FIELDS: ReadonlyArray<string> = [
  'price',
  'preco',
  'unit_price',
  'preco_unitario',
  'preco_atual',
  'regular_price',
  'promo_price',
  'list_price',
  'effective_price',
];

const BLOCKED_AMAZON_IMAGE_DOMAINS: ReadonlyArray<string> = [
  'media-amazon.com',
  'ssl-images-amazon.com',
  'images-amazon.com',
];

const PRIVATE_OR_LOCAL_HOST_REGEX =
  /^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1)$/i;

export interface AmazonRecomendaOptionDoc {
  ordem_baralho: number;
  is_active: boolean;
  badge_perfil: string;
  asin: string;
  affiliate_url: string;
  nome_curado: string;
  marca: string;
  tamanho_embalagem: string;
  qtd_minima: number;
  mais_por_menos: boolean;
  delivery_tier: string;
  prazo_dias_sp: number;
  nota: number | null;
  qtd_avaliacoes: number;
  recompra_gtin: string;
  recompra_image_url: string;
}

export interface AmazonRecomendaCategoryDoc {
  categoria_id: string;
  categoria_nome: string;
  recompra_product_type_key: string;
  associate_tag: string;
  cep_referencia: string;
  updated_at: string;
  last_generated_at: string;
  options: AmazonRecomendaOptionDoc[];
}

export interface AmazonRecomendaStatusDoc {
  schema_version: string;
  source: string;
  associate_tag: string;
  cep_referencia: string;
  generated_at: string;
  synced_at: string;
  categories_count: number;
  options_count: number;
  active_options_count: number;
}

export interface AmazonRecomendaValidationIssue {
  path: string;
  message: string;
}

export interface NormalizedAmazonRecomendaSyncInput {
  schema_version: string;
  source: string;
  generated_at: string;
  associate_tag: string;
  cep_referencia: string;
  categories: Array<{
    categoria_id: string;
    categoria_nome: string;
    recompra_product_type_key: string;
    options: AmazonRecomendaOptionDoc[];
  }>;
}

export type AmazonRecomendaValidationResult =
  | {
      ok: true;
      data: NormalizedAmazonRecomendaSyncInput;
      warnings: string[];
    }
  | {
      ok: false;
      code: string;
      message: string;
      issues: AmazonRecomendaValidationIssue[];
    };

export interface StoreSkuEnrichmentCandidate {
  gtin: string | null;
  image_url: string | null;
  brand: string | null;
  store_product_name: string;
  in_stock: boolean;
  updated_at: string | null;
  mapped_product_type_key?: string | null;
}

export interface AmazonRecomendaStore {
  findStoreSkusByGtin(gtin: string): Promise<StoreSkuEnrichmentCandidate[]>;
  findStoreSkusByTaxonomyKey(productTypeKey: string): Promise<StoreSkuEnrichmentCandidate[]>;
  findStoreSkusByBrands?(brands: ReadonlyArray<string>): Promise<StoreSkuEnrichmentCandidate[]>;
  upsertBatch(
    categories: ReadonlyArray<AmazonRecomendaCategoryDoc>,
    status: AmazonRecomendaStatusDoc,
  ): Promise<void>;
  getStatus(): Promise<AmazonRecomendaStatusDoc | null>;
  listCategories(): Promise<AmazonRecomendaCategoryDoc[]>;
  getCategoryById(categoriaId: string): Promise<AmazonRecomendaCategoryDoc | null>;
}

export interface SyncAmazonRecomendaResult {
  ok: true;
  categories_synced: number;
  options_synced: number;
  enriched_images: number;
  warnings: string[];
}

export class AmazonRecomendaValidationError extends Error {
  public readonly code: string;
  public readonly issues: AmazonRecomendaValidationIssue[];

  constructor(code: string, message: string, issues: AmazonRecomendaValidationIssue[] = []) {
    super(message);
    this.name = 'AmazonRecomendaValidationError';
    this.code = code;
    this.issues = issues;
  }
}

export function normalizeAsin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toUpperCase();
  if (!ASIN_REGEX.test(normalized)) return null;
  return normalized;
}

export function buildCanonicalAmazonAffiliateUrl(asin: string, associateTag: string): string {
  const cleanAsin = normalizeAsin(asin);
  if (!cleanAsin) {
    throw new Error(`ASIN inválido para geração de affiliate_url: "${asin}".`);
  }
  const cleanTag = associateTag.trim();
  if (!SAFE_ASSOCIATE_TAG_REGEX.test(cleanTag)) {
    throw new Error(`associate_tag inválida para geração de affiliate_url.`);
  }
  return `https://www.amazon.com.br/dp/${cleanAsin}?tag=${encodeURIComponent(cleanTag)}`;
}

export function isBlockedAmazonImageHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!lower) return false;
  return BLOCKED_AMAZON_IMAGE_DOMAINS.some(
    (domain) => lower === domain || lower.endsWith(`.${domain}`),
  );
}

export function sanitizeRecompraImageUrl(raw: unknown): {
  url: string;
  blockedAmazonHost: boolean;
  invalidUrl: boolean;
} {
  if (raw === undefined || raw === null) {
    return { url: '', blockedAmazonHost: false, invalidUrl: false };
  }
  if (typeof raw !== 'string') {
    return { url: '', blockedAmazonHost: false, invalidUrl: true };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { url: '', blockedAmazonHost: false, invalidUrl: false };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { url: '', blockedAmazonHost: false, invalidUrl: true };
  }

  if (parsed.protocol !== 'https:') {
    return { url: '', blockedAmazonHost: false, invalidUrl: true };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || PRIVATE_OR_LOCAL_HOST_REGEX.test(host)) {
    return { url: '', blockedAmazonHost: false, invalidUrl: true };
  }

  if (isBlockedAmazonImageHost(host)) {
    return { url: '', blockedAmazonHost: true, invalidUrl: false };
  }

  const serialized = parsed.toString();
  if (serialized.length > 1000) {
    return { url: '', blockedAmazonHost: false, invalidUrl: true };
  }

  return { url: serialized, blockedAmazonHost: false, invalidUrl: false };
}

function sanitizeOptionalString(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function sanitizeOptionalGtin(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  const str =
    typeof raw === 'string'
      ? raw.trim()
      : typeof raw === 'number' && Number.isFinite(raw)
        ? String(Math.trunc(raw))
        : '';
  if (!str) return '';
  const digits = str.replace(/\D/g, '');
  if (!digits) return '';
  const gs1 = validateGs1Gtin(digits).gtin_valido;
  if (gs1) return gs1;
  return digits.length >= 8 && digits.length <= 14 ? digits : '';
}

function sanitizeIsoTimestamp(raw: unknown, fallbackIso: string): string {
  if (typeof raw !== 'string') return fallbackIso;
  const trimmed = raw.trim();
  if (!trimmed) return fallbackIso;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallbackIso;
}

function detectForbiddenScrapedPriceKeys(obj: Record<string, unknown>): string[] {
  const found: string[] = [];
  for (const key of Object.keys(obj)) {
    const lower = key.trim().toLowerCase();
    if (
      FORBIDDEN_SCRAPED_PRICE_FIELDS.includes(lower) &&
      obj[key] !== undefined &&
      obj[key] !== null &&
      obj[key] !== ''
    ) {
      found.push(key);
    }
  }
  return found;
}

function parseStrictInteger(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function parseOptionalRating(raw: unknown): { ok: true; value: number | null } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string'
        ? Number(raw.replace(',', '.').trim())
        : NaN;
  if (!Number.isFinite(num) || num < 0 || num > 5) {
    return { ok: false };
  }
  return { ok: true, value: Math.round(num * 100) / 100 };
}

export function validateAndNormalizeAmazonRecomendaSyncPayload(
  rawBody: unknown,
  nowIso = new Date().toISOString(),
): AmazonRecomendaValidationResult {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: 'Payload JSON inválido para sincronização do Recompra Recomenda.',
      issues: [{ path: '', message: 'O corpo da requisição deve ser um objeto JSON.' }],
    };
  }

  const root = rawBody as Record<string, unknown>;
  const issues: AmazonRecomendaValidationIssue[] = [];
  const warnings: string[] = [];

  const schemaVersionRaw =
    root.schema_version === undefined || root.schema_version === null
      ? AMAZON_RECOMENDA_SCHEMA_VERSION
      : typeof root.schema_version === 'string'
        ? root.schema_version.trim()
        : '';
  if (schemaVersionRaw !== AMAZON_RECOMENDA_SCHEMA_VERSION) {
    issues.push({
      path: 'schema_version',
      message: `schema_version deve ser "${AMAZON_RECOMENDA_SCHEMA_VERSION}".`,
    });
  }

  const associateTag = typeof root.associate_tag === 'string' ? root.associate_tag.trim() : '';
  if (!associateTag) {
    issues.push({
      path: 'associate_tag',
      message: 'associate_tag é obrigatório.',
    });
  } else if (!SAFE_ASSOCIATE_TAG_REGEX.test(associateTag)) {
    issues.push({
      path: 'associate_tag',
      message: 'associate_tag contém caracteres inválidos.',
    });
  }

  const source = sanitizeOptionalString(root.source, 120) || 'recompra_recomenda.py';
  const cepReferencia = sanitizeOptionalString(root.cep_referencia, 32) || '';
  const generatedAt = sanitizeIsoTimestamp(root.generated_at, nowIso);

  if (!Array.isArray(root.categories) || root.categories.length === 0) {
    issues.push({
      path: 'categories',
      message: 'categories deve ser um array não vazio.',
    });
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: issues[0]!.message,
      issues,
    };
  }

  if (root.categories.length > MAX_AMAZON_RECOMENDA_CATEGORIES) {
    issues.push({
      path: 'categories',
      message: `Máximo de ${MAX_AMAZON_RECOMENDA_CATEGORIES} categorias por sincronização.`,
    });
  }

  const seenCategoryIds = new Set<string>();
  const seenAsinToCategory = new Map<string, string>();
  const normalizedCategories: NormalizedAmazonRecomendaSyncInput['categories'] = [];

  for (let catIdx = 0; catIdx < root.categories.length; catIdx += 1) {
    const rawCat = root.categories[catIdx];
    const catPath = `categories[${catIdx}]`;
    if (!rawCat || typeof rawCat !== 'object' || Array.isArray(rawCat)) {
      issues.push({
        path: catPath,
        message: 'Cada categoria deve ser um objeto válido.',
      });
      continue;
    }

    const catObj = rawCat as Record<string, unknown>;
    const rawCatId = typeof catObj.categoria_id === 'string' ? catObj.categoria_id.trim() : '';
    if (!rawCatId) {
      issues.push({
        path: `${catPath}.categoria_id`,
        message: 'categoria_id é obrigatório.',
      });
      continue;
    }
    if (!SAFE_CATEGORY_ID_REGEX.test(rawCatId)) {
      issues.push({
        path: `${catPath}.categoria_id`,
        message: `categoria_id "${rawCatId}" contém caracteres inválidos.`,
      });
      continue;
    }

    const categoriaId = sanitizeFirestoreDocId(rawCatId.toLowerCase());
    if (seenCategoryIds.has(categoriaId)) {
      issues.push({
        path: `${catPath}.categoria_id`,
        message: `categoria_id duplicado no lote: "${categoriaId}".`,
      });
      continue;
    }
    seenCategoryIds.add(categoriaId);

    const catPriceFields = detectForbiddenScrapedPriceKeys(catObj);
    if (catPriceFields.length > 0) {
      warnings.push(
        `Categoria "${categoriaId}": campos de preço raspado (${catPriceFields.join(', ')}) ignorados por compliance Amazon.`,
      );
    }

    const categoriaNome =
      sanitizeOptionalString(catObj.categoria_nome, 160) || categoriaId;
    const rawPtk = sanitizeOptionalString(catObj.recompra_product_type_key, 120).toLowerCase();
    const recompraProductTypeKey =
      rawPtk && SAFE_TAXONOMY_KEY_REGEX.test(rawPtk) ? rawPtk : '';
    if (rawPtk && !recompraProductTypeKey) {
      warnings.push(
        `Categoria "${categoriaId}": recompra_product_type_key "${rawPtk}" com formato inválido foi ignorado.`,
      );
    }

    if (!Array.isArray(catObj.options) || catObj.options.length === 0) {
      issues.push({
        path: `${catPath}.options`,
        message: `Categoria "${categoriaId}" deve conter ao menos 1 opção em options[].`,
      });
      continue;
    }

    if (catObj.options.length > MAX_AMAZON_RECOMENDA_OPTIONS_PER_CATEGORY) {
      issues.push({
        path: `${catPath}.options`,
        message: `Categoria "${categoriaId}" excedeu o limite de ${MAX_AMAZON_RECOMENDA_OPTIONS_PER_CATEGORY} opções.`,
      });
      continue;
    }

    const normalizedOptions: AmazonRecomendaOptionDoc[] = [];

    for (let optIdx = 0; optIdx < catObj.options.length; optIdx += 1) {
      const rawOpt = catObj.options[optIdx];
      const optPath = `${catPath}.options[${optIdx}]`;
      if (!rawOpt || typeof rawOpt !== 'object' || Array.isArray(rawOpt)) {
        issues.push({
          path: optPath,
          message: 'Cada opção deve ser um objeto válido.',
        });
        continue;
      }

      const opt = rawOpt as Record<string, unknown>;

      // ASIN normalizado e validado (^[A-Z0-9]{10}$) + unicidade global no baralho
      const asin = normalizeAsin(opt.asin);
      if (!asin) {
        issues.push({
          path: `${optPath}.asin`,
          message: `ASIN inválido (${String(opt.asin ?? '')}). Deve conter exatamente 10 caracteres alfanuméricos.`,
        });
        continue;
      }

      const existingAsinCat = seenAsinToCategory.get(asin);
      if (existingAsinCat) {
        issues.push({
          path: `${optPath}.asin`,
          message:
            existingAsinCat === categoriaId
              ? `ASIN duplicado na categoria "${categoriaId}": ${asin}.`
              : `ASIN duplicado entre categorias ("${existingAsinCat}" e "${categoriaId}"): ${asin}.`,
        });
        continue;
      }
      seenAsinToCategory.set(asin, categoriaId);

      // nome_curado obrigatório
      const nomeCurado = sanitizeOptionalString(opt.nome_curado, 260);
      if (!nomeCurado) {
        issues.push({
          path: `${optPath}.nome_curado`,
          message: `Opção ${asin}: nome_curado é obrigatório e não pode estar vazio.`,
        });
      }

      // ordem_baralho inteiro >= 1
      const ordemBaralho = parseStrictInteger(opt.ordem_baralho);
      if (ordemBaralho === null || ordemBaralho < 1) {
        issues.push({
          path: `${optPath}.ordem_baralho`,
          message: `Opção ${asin}: ordem_baralho deve ser um inteiro >= 1.`,
        });
      }

      // qtd_minima inteiro >= 1 (default 1)
      let qtdMinima = 1;
      if (opt.qtd_minima !== undefined && opt.qtd_minima !== null) {
        const parsedQty = parseStrictInteger(opt.qtd_minima);
        if (parsedQty === null || parsedQty < 1) {
          issues.push({
            path: `${optPath}.qtd_minima`,
            message: `Opção ${asin}: qtd_minima deve ser um inteiro >= 1.`,
          });
        } else {
          qtdMinima = parsedQty;
        }
      }

      // prazo_dias_sp inteiro >= 0 (default 0)
      let prazoDiasSp = 0;
      if (opt.prazo_dias_sp !== undefined && opt.prazo_dias_sp !== null) {
        const parsedPrazo = parseStrictInteger(opt.prazo_dias_sp);
        if (parsedPrazo === null || parsedPrazo < 0) {
          issues.push({
            path: `${optPath}.prazo_dias_sp`,
            message: `Opção ${asin}: prazo_dias_sp deve ser um inteiro >= 0.`,
          });
        } else {
          prazoDiasSp = parsedPrazo;
        }
      }

      // is_active boolean (default true)
      let isActive = true;
      if (opt.is_active !== undefined && opt.is_active !== null) {
        if (typeof opt.is_active !== 'boolean') {
          issues.push({
            path: `${optPath}.is_active`,
            message: `Opção ${asin}: is_active deve ser boolean.`,
          });
        } else {
          isActive = opt.is_active;
        }
      }

      // mais_por_menos boolean (default false)
      let maisPorMenos = false;
      if (opt.mais_por_menos !== undefined && opt.mais_por_menos !== null) {
        if (typeof opt.mais_por_menos !== 'boolean') {
          issues.push({
            path: `${optPath}.mais_por_menos`,
            message: `Opção ${asin}: mais_por_menos deve ser boolean.`,
          });
        } else {
          maisPorMenos = opt.mais_por_menos;
        }
      }

      // nota (0..5 ou null)
      const parsedNota = parseOptionalRating(opt.nota);
      if (!parsedNota.ok) {
        issues.push({
          path: `${optPath}.nota`,
          message: `Opção ${asin}: nota deve ser um número entre 0 e 5.`,
        });
      }

      // qtd_avaliacoes inteiro >= 0 (default 0)
      let qtdAvaliacoes = 0;
      if (opt.qtd_avaliacoes !== undefined && opt.qtd_avaliacoes !== null && opt.qtd_avaliacoes !== '') {
        const parsedReviews = parseStrictInteger(opt.qtd_avaliacoes);
        if (parsedReviews === null || parsedReviews < 0) {
          issues.push({
            path: `${optPath}.qtd_avaliacoes`,
            message: `Opção ${asin}: qtd_avaliacoes deve ser um inteiro >= 0.`,
          });
        } else {
          qtdAvaliacoes = parsedReviews;
        }
      }

      // Compliance Amazon: ignora qualquer campo de preço raspado
      const optPriceFields = detectForbiddenScrapedPriceKeys(opt);
      if (optPriceFields.length > 0) {
        warnings.push(
          `Opção ${asin} (${categoriaId}): campos de preço raspado (${optPriceFields.join(', ')}) ignorados por compliance Amazon.`,
        );
      }

      // Compliance Amazon: bloqueia URLs externas da Amazon (media-amazon.com, ssl-images-amazon.com)
      const imageCheck = sanitizeRecompraImageUrl(opt.recompra_image_url);
      if (imageCheck.blockedAmazonHost) {
        warnings.push(
          `Opção ${asin} (${categoriaId}): recompra_image_url apontando para domínio da Amazon foi removida por compliance.`,
        );
      } else if (imageCheck.invalidUrl) {
        warnings.push(
          `Opção ${asin} (${categoriaId}): recompra_image_url inválida (exige HTTPS público) foi ignorada.`,
        );
      }

      const affiliateUrl =
        associateTag && SAFE_ASSOCIATE_TAG_REGEX.test(associateTag)
          ? buildCanonicalAmazonAffiliateUrl(asin, associateTag)
          : '';

      normalizedOptions.push({
        ordem_baralho: ordemBaralho ?? 1,
        is_active: isActive,
        badge_perfil: sanitizeOptionalString(opt.badge_perfil, 80),
        asin,
        affiliate_url: affiliateUrl,
        nome_curado: nomeCurado,
        marca: sanitizeOptionalString(opt.marca, 120),
        tamanho_embalagem: sanitizeOptionalString(opt.tamanho_embalagem, 80),
        qtd_minima: qtdMinima,
        mais_por_menos: maisPorMenos,
        delivery_tier: sanitizeOptionalString(opt.delivery_tier, 60),
        prazo_dias_sp: prazoDiasSp,
        nota: parsedNota.ok ? parsedNota.value : null,
        qtd_avaliacoes: qtdAvaliacoes,
        recompra_gtin: sanitizeOptionalGtin(opt.recompra_gtin),
        recompra_image_url: imageCheck.url,
      });
    }

    normalizedOptions.sort((a, b) => {
      if (a.ordem_baralho !== b.ordem_baralho) {
        return a.ordem_baralho - b.ordem_baralho;
      }
      return a.asin.localeCompare(b.asin);
    });

    normalizedCategories.push({
      categoria_id: categoriaId,
      categoria_nome: categoriaNome,
      recompra_product_type_key: recompraProductTypeKey,
      options: normalizedOptions,
    });
  }

  if (issues.length > 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: issues[0]!.message,
      issues,
    };
  }

  return {
    ok: true,
    data: {
      schema_version: schemaVersionRaw,
      source,
      generated_at: generatedAt,
      associate_tag: associateTag,
      cep_referencia: cepReferencia,
      categories: normalizedCategories,
    },
    warnings,
  };
}

function normalizeMatchText(raw: string | null | undefined): string {
  return stripDiacritics(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractCompactSizeTokens(raw: string): string[] {
  const norm = stripDiacritics(raw).toLowerCase();
  const matches = norm.match(/\d+(?:[.,]\d+)?\s*(?:kg|g|gr|ml|l|lt|un|unid|unidades|rolos|capsulas|folhas)\b/g);
  if (!matches) return [];
  return Array.from(
    new Set(matches.map((m) => m.replace(/\s+/g, '').replace(',', '.'))),
  );
}

function pickBestSkuEnrichmentCandidate(
  candidates: ReadonlyArray<StoreSkuEnrichmentCandidate>,
  option: Pick<AmazonRecomendaOptionDoc, 'marca' | 'nome_curado' | 'tamanho_embalagem'>,
  requireBrandMatch: boolean,
): { gtin: string; imageUrl: string } | null {
  const normBrand = normalizeMatchText(option.marca);
  const brandTokens = normBrand.split(' ').filter((t) => t.length >= 2);
  const sizeTokens = extractCompactSizeTokens(
    `${option.tamanho_embalagem} ${option.nome_curado}`,
  );

  let bestScore = -1;
  let bestCandidate: { gtin: string; imageUrl: string; updatedAt: string } | null = null;

  for (const cand of candidates) {
    const cleanImage = sanitizeRecompraImageUrl(cand.image_url).url;
    const cleanGtin = sanitizeOptionalGtin(cand.gtin);
    if (!cleanImage && !cleanGtin) continue;

    const candBrandNorm = normalizeMatchText(cand.brand ?? '');
    const candNameNorm = normalizeMatchText(cand.store_product_name);
    const haystack = `${candBrandNorm} ${candNameNorm}`.trim();

    let brandMatched = false;
    if (normBrand) {
      if (
        (candBrandNorm && (candBrandNorm === normBrand || candBrandNorm.includes(normBrand) || normBrand.includes(candBrandNorm))) ||
        ` ${haystack} `.includes(` ${normBrand} `)
      ) {
        brandMatched = true;
      } else if (
        brandTokens.length > 0 &&
        brandTokens.every((tok) => ` ${haystack} `.includes(` ${tok} `))
      ) {
        brandMatched = true;
      }
    }

    if (requireBrandMatch && !brandMatched) {
      continue;
    }

    let score = 0;
    if (brandMatched) score += 50;
    if (cleanImage) score += 25;
    if (cleanGtin) score += 15;
    if (cand.in_stock) score += 10;

    if (sizeTokens.length > 0) {
      const compactCandName = stripDiacritics(cand.store_product_name)
        .toLowerCase()
        .replace(/\s+/g, '')
        .replace(',', '.');
      for (const tok of sizeTokens) {
        if (compactCandName.includes(tok)) {
          score += 12;
          break;
        }
      }
    }

    const updatedAt = cand.updated_at ?? '';
    if (
      score > bestScore ||
      (score === bestScore && bestCandidate && updatedAt > bestCandidate.updatedAt)
    ) {
      bestScore = score;
      bestCandidate = {
        gtin: cleanGtin,
        imageUrl: cleanImage,
        updatedAt,
      };
    }
  }

  return bestCandidate
    ? { gtin: bestCandidate.gtin, imageUrl: bestCandidate.imageUrl }
    : null;
}

export class FirestoreAmazonRecomendaStore implements AmazonRecomendaStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  private mapSkuSnapshot(
    docs: ReadonlyArray<FirebaseFirestore.QueryDocumentSnapshot>,
  ): StoreSkuEnrichmentCandidate[] {
    return docs.map((doc) => {
      const d = (doc.data() as Record<string, unknown> | undefined) ?? {};
      return {
        gtin:
          typeof d.gtin === 'string' && d.gtin.trim()
            ? d.gtin.trim()
            : typeof d.ean === 'string' && d.ean.trim()
              ? d.ean.trim()
              : null,
        image_url:
          typeof d.image_url === 'string' && d.image_url.trim()
            ? d.image_url.trim()
            : typeof d.imageUrl === 'string' && d.imageUrl.trim()
              ? d.imageUrl.trim()
              : null,
        brand:
          typeof d.brand === 'string' && d.brand.trim()
            ? d.brand.trim()
            : typeof d.marca === 'string' && d.marca.trim()
              ? d.marca.trim()
              : null,
        store_product_name:
          typeof d.store_product_name === 'string' && d.store_product_name.trim()
            ? d.store_product_name.trim()
            : typeof d.product_name === 'string' && d.product_name.trim()
              ? d.product_name.trim()
              : '',
        in_stock: d.in_stock === true || d.available === true,
        updated_at: typeof d.updated_at === 'string' ? d.updated_at.trim() : null,
        mapped_product_type_key:
          typeof d.mapped_product_type_key === 'string' && d.mapped_product_type_key.trim()
            ? d.mapped_product_type_key.trim()
            : null,
      };
    });
  }

  async findStoreSkusByGtin(gtin: string): Promise<StoreSkuEnrichmentCandidate[]> {
    try {
      const snap = await this.db
        .collection(STORE_SKU_INDEX_COLLECTION)
        .where('gtin', '==', gtin)
        .limit(12)
        .get();
      return this.mapSkuSnapshot(snap.docs);
    } catch {
      return [];
    }
  }

  async findStoreSkusByTaxonomyKey(productTypeKey: string): Promise<StoreSkuEnrichmentCandidate[]> {
    try {
      const snap = await this.db
        .collection(STORE_SKU_INDEX_COLLECTION)
        .where('mapped_product_type_key', '==', productTypeKey)
        .limit(300)
        .get();
      return this.mapSkuSnapshot(snap.docs);
    } catch {
      return [];
    }
  }

  async findStoreSkusByBrands(brands: ReadonlyArray<string>): Promise<StoreSkuEnrichmentCandidate[]> {
    const unique = Array.from(
      new Set(brands.map((b) => b.trim()).filter((b) => b.length >= 2)),
    );
    if (unique.length === 0) return [];
    const results: StoreSkuEnrichmentCandidate[] = [];
    for (let i = 0; i < unique.length; i += 30) {
      const chunk = unique.slice(i, i + 30);
      try {
        const snap = await this.db
          .collection(STORE_SKU_INDEX_COLLECTION)
          .where('brand', 'in', chunk)
          .limit(250)
          .get();
        results.push(...this.mapSkuSnapshot(snap.docs));
      } catch {
        // Segue resiliente caso índice/consulta falhe
      }
    }
    return results;
  }

  async upsertBatch(
    categories: ReadonlyArray<AmazonRecomendaCategoryDoc>,
    status: AmazonRecomendaStatusDoc,
  ): Promise<void> {
    const writes: Array<{
      ref: FirebaseFirestore.DocumentReference;
      data: Record<string, unknown>;
    }> = [];

    for (const cat of categories) {
      const docId = sanitizeFirestoreDocId(cat.categoria_id);
      writes.push({
        ref: this.db.collection(AMAZON_RECOMENDA_CATEGORIES_COLLECTION).doc(docId),
        data: cat as unknown as Record<string, unknown>,
      });
    }

    writes.push({
      ref: this.db
        .collection(AMAZON_RECOMENDA_CONFIG_COLLECTION)
        .doc(AMAZON_RECOMENDA_STATUS_DOC_ID),
      data: status as unknown as Record<string, unknown>,
    });

    for (let i = 0; i < writes.length; i += FIRESTORE_WRITE_BATCH_CHUNK) {
      const chunk = writes.slice(i, i + FIRESTORE_WRITE_BATCH_CHUNK);
      const batch = this.db.batch();
      for (const op of chunk) {
        batch.set(op.ref, op.data);
      }
      await batch.commit();
    }
  }

  async getStatus(): Promise<AmazonRecomendaStatusDoc | null> {
    const snap = await this.db
      .collection(AMAZON_RECOMENDA_CONFIG_COLLECTION)
      .doc(AMAZON_RECOMENDA_STATUS_DOC_ID)
      .get();
    if (!snap.exists) return null;
    return parseStatusDoc((snap.data() as Record<string, unknown> | undefined) ?? {});
  }

  async listCategories(): Promise<AmazonRecomendaCategoryDoc[]> {
    const snap = await this.db.collection(AMAZON_RECOMENDA_CATEGORIES_COLLECTION).get();
    const docs: AmazonRecomendaCategoryDoc[] = [];
    for (const doc of snap.docs) {
      const parsed = parseCategoryDoc(
        doc.id,
        (doc.data() as Record<string, unknown> | undefined) ?? {},
      );
      if (parsed) docs.push(parsed);
    }
    return docs.sort((a, b) => a.categoria_nome.localeCompare(b.categoria_nome, 'pt-BR'));
  }

  async getCategoryById(categoriaId: string): Promise<AmazonRecomendaCategoryDoc | null> {
    const safeId = sanitizeFirestoreDocId(categoriaId.trim().toLowerCase());
    if (!safeId) return null;
    const snap = await this.db
      .collection(AMAZON_RECOMENDA_CATEGORIES_COLLECTION)
      .doc(safeId)
      .get();
    if (!snap.exists) return null;
    return parseCategoryDoc(
      snap.id,
      (snap.data() as Record<string, unknown> | undefined) ?? {},
    );
  }
}

export class InMemoryAmazonRecomendaStore implements AmazonRecomendaStore {
  public readonly categories = new Map<string, AmazonRecomendaCategoryDoc>();
  public status: AmazonRecomendaStatusDoc | null = null;
  public readonly skuIndex: Array<
    StoreSkuEnrichmentCandidate & { mapped_product_type_key?: string | null }
  > = [];

  constructor(initial?: {
    categories?: ReadonlyArray<AmazonRecomendaCategoryDoc>;
    status?: AmazonRecomendaStatusDoc | null;
    skuIndex?: ReadonlyArray<
      StoreSkuEnrichmentCandidate & { mapped_product_type_key?: string | null }
    >;
  }) {
    for (const cat of initial?.categories ?? []) {
      this.categories.set(cat.categoria_id, structuredClone(cat));
    }
    this.status = initial?.status ? structuredClone(initial.status) : null;
    for (const sku of initial?.skuIndex ?? []) {
      this.skuIndex.push(structuredClone(sku));
    }
  }

  async findStoreSkusByGtin(gtin: string): Promise<StoreSkuEnrichmentCandidate[]> {
    return this.skuIndex
      .filter((s) => s.gtin === gtin)
      .map((s) => structuredClone(s));
  }

  async findStoreSkusByTaxonomyKey(productTypeKey: string): Promise<StoreSkuEnrichmentCandidate[]> {
    const lower = productTypeKey.trim().toLowerCase();
    return this.skuIndex
      .filter((s) => (s.mapped_product_type_key ?? '').trim().toLowerCase() === lower)
      .map((s) => structuredClone(s));
  }

  async findStoreSkusByBrands(brands: ReadonlyArray<string>): Promise<StoreSkuEnrichmentCandidate[]> {
    const set = new Set(brands.map((b) => b.trim().toLowerCase()).filter(Boolean));
    return this.skuIndex
      .filter((s) => s.brand && set.has(s.brand.trim().toLowerCase()))
      .map((s) => structuredClone(s));
  }

  async upsertBatch(
    categories: ReadonlyArray<AmazonRecomendaCategoryDoc>,
    status: AmazonRecomendaStatusDoc,
  ): Promise<void> {
    for (const cat of categories) {
      this.categories.set(cat.categoria_id, structuredClone(cat));
    }
    this.status = structuredClone(status);
  }

  async getStatus(): Promise<AmazonRecomendaStatusDoc | null> {
    return this.status ? structuredClone(this.status) : null;
  }

  async listCategories(): Promise<AmazonRecomendaCategoryDoc[]> {
    return Array.from(this.categories.values())
      .map((c) => structuredClone(c))
      .sort((a, b) => a.categoria_nome.localeCompare(b.categoria_nome, 'pt-BR'));
  }

  async getCategoryById(categoriaId: string): Promise<AmazonRecomendaCategoryDoc | null> {
    const found = this.categories.get(categoriaId.trim().toLowerCase());
    return found ? structuredClone(found) : null;
  }
}

function parseStatusDoc(data: Record<string, unknown>): AmazonRecomendaStatusDoc {
  return {
    schema_version:
      typeof data.schema_version === 'string' && data.schema_version.trim()
        ? data.schema_version.trim()
        : AMAZON_RECOMENDA_SCHEMA_VERSION,
    source: typeof data.source === 'string' ? data.source : '',
    associate_tag: typeof data.associate_tag === 'string' ? data.associate_tag : '',
    cep_referencia: typeof data.cep_referencia === 'string' ? data.cep_referencia : '',
    generated_at: typeof data.generated_at === 'string' ? data.generated_at : '',
    synced_at: typeof data.synced_at === 'string' ? data.synced_at : '',
    categories_count: typeof data.categories_count === 'number' ? data.categories_count : 0,
    options_count: typeof data.options_count === 'number' ? data.options_count : 0,
    active_options_count:
      typeof data.active_options_count === 'number' ? data.active_options_count : 0,
  };
}

function parseCategoryDoc(
  docId: string,
  data: Record<string, unknown>,
): AmazonRecomendaCategoryDoc | null {
  const categoriaId =
    typeof data.categoria_id === 'string' && data.categoria_id.trim()
      ? data.categoria_id.trim()
      : docId;
  const associateTag = typeof data.associate_tag === 'string' ? data.associate_tag.trim() : '';
  const rawOptions = Array.isArray(data.options) ? data.options : [];
  const options: AmazonRecomendaOptionDoc[] = [];

  for (const rawOpt of rawOptions) {
    if (!rawOpt || typeof rawOpt !== 'object' || Array.isArray(rawOpt)) continue;
    const opt = rawOpt as Record<string, unknown>;
    const asin = normalizeAsin(opt.asin);
    if (!asin) continue;
    const rawImageCandidate =
      typeof opt.recompra_image_url === 'string' && opt.recompra_image_url.trim()
        ? opt.recompra_image_url
        : typeof opt.image_url === 'string' && opt.image_url.trim()
          ? opt.image_url
          : opt.imageUrl;
    const imageCheck = sanitizeRecompraImageUrl(rawImageCandidate);
    const rawGtinCandidate =
      typeof opt.recompra_gtin === 'string' && opt.recompra_gtin.trim()
        ? opt.recompra_gtin
        : typeof opt.ean === 'string' && opt.ean.trim()
          ? opt.ean
          : opt.gtin;
    const affiliateUrl =
      associateTag && SAFE_ASSOCIATE_TAG_REGEX.test(associateTag)
        ? buildCanonicalAmazonAffiliateUrl(asin, associateTag)
        : typeof opt.affiliate_url === 'string' && opt.affiliate_url.startsWith('https://www.amazon.com.br/dp/')
          ? opt.affiliate_url
          : '';
    options.push({
      ordem_baralho: parseStrictInteger(opt.ordem_baralho) ?? 1,
      is_active: typeof opt.is_active === 'boolean' ? opt.is_active : true,
      badge_perfil: sanitizeOptionalString(opt.badge_perfil, 80),
      asin,
      affiliate_url: affiliateUrl,
      nome_curado: sanitizeOptionalString(opt.nome_curado, 260),
      marca: sanitizeOptionalString(opt.marca, 120),
      tamanho_embalagem: sanitizeOptionalString(opt.tamanho_embalagem, 80),
      qtd_minima: Math.max(1, parseStrictInteger(opt.qtd_minima) ?? 1),
      mais_por_menos: opt.mais_por_menos === true,
      delivery_tier: sanitizeOptionalString(opt.delivery_tier, 60),
      prazo_dias_sp: Math.max(0, parseStrictInteger(opt.prazo_dias_sp) ?? 0),
      nota:
        typeof opt.nota === 'number' && Number.isFinite(opt.nota) && opt.nota >= 0 && opt.nota <= 5
          ? opt.nota
          : null,
      qtd_avaliacoes: Math.max(0, parseStrictInteger(opt.qtd_avaliacoes) ?? 0),
      recompra_gtin: sanitizeOptionalGtin(rawGtinCandidate),
      recompra_image_url: imageCheck.url,
    });
  }

  options.sort((a, b) =>
    a.ordem_baralho !== b.ordem_baralho
      ? a.ordem_baralho - b.ordem_baralho
      : a.asin.localeCompare(b.asin),
  );

  return {
    categoria_id: categoriaId,
    categoria_nome: sanitizeOptionalString(data.categoria_nome, 160) || categoriaId,
    recompra_product_type_key: sanitizeOptionalString(data.recompra_product_type_key, 120).toLowerCase(),
    associate_tag: associateTag,
    cep_referencia: sanitizeOptionalString(data.cep_referencia, 32),
    updated_at: typeof data.updated_at === 'string' ? data.updated_at : '',
    last_generated_at: typeof data.last_generated_at === 'string' ? data.last_generated_at : '',
    options,
  };
}

export async function syncAmazonRecomendaDeck(
  rawBody: unknown,
  deps?: {
    store?: AmazonRecomendaStore;
    nowIso?: string;
  },
): Promise<SyncAmazonRecomendaResult> {
  const syncedAt = deps?.nowIso ?? new Date().toISOString();
  const validation = validateAndNormalizeAmazonRecomendaSyncPayload(rawBody, syncedAt);
  if (!validation.ok) {
    throw new AmazonRecomendaValidationError(
      validation.code,
      validation.message,
      validation.issues,
    );
  }

  const store = deps?.store ?? new FirestoreAmazonRecomendaStore();
  const { data, warnings } = validation;

  const gtinCache = new Map<string, StoreSkuEnrichmentCandidate[]>();
  const ptkCache = new Map<string, StoreSkuEnrichmentCandidate[]>();

  const loadByGtin = async (gtin: string): Promise<StoreSkuEnrichmentCandidate[]> => {
    if (!gtinCache.has(gtin)) {
      const hits = await store.findStoreSkusByGtin(gtin).catch(() => []);
      gtinCache.set(gtin, hits);
    }
    return gtinCache.get(gtin)!;
  };

  const loadByPtk = async (ptk: string): Promise<StoreSkuEnrichmentCandidate[]> => {
    if (!ptkCache.has(ptk)) {
      const hits = await store.findStoreSkusByTaxonomyKey(ptk).catch(() => []);
      ptkCache.set(ptk, hits);
    }
    return ptkCache.get(ptk)!;
  };

  // Pré-carrega marcas dos itens sem imagem para enriquecimento confiável via store_sku_index no sync
  const brandVariantsToLookup = new Set<string>();
  for (const cat of data.categories) {
    for (const opt of cat.options) {
      if (!opt.recompra_image_url && opt.marca) {
        for (const variant of buildBrandQueryVariants(opt.marca)) {
          brandVariantsToLookup.add(variant);
        }
      }
    }
  }
  const brandPool =
    brandVariantsToLookup.size > 0 && store.findStoreSkusByBrands
      ? await store.findStoreSkusByBrands(Array.from(brandVariantsToLookup)).catch(() => [])
      : [];

  let enrichedImages = 0;
  let totalOptions = 0;
  let activeOptions = 0;
  const categoryDocs: AmazonRecomendaCategoryDoc[] = [];

  for (const cat of data.categories) {
    const catTaxonomyKeys = Array.from(
      new Set<string>([
        ...(cat.recompra_product_type_key ? [cat.recompra_product_type_key] : []),
        ...(AMAZON_CATEGORY_FALLBACK_TAXONOMY_KEYS[cat.categoria_id] ?? []),
      ]),
    );
    const catPtkCandidates: StoreSkuEnrichmentCandidate[] = [];
    const seenCatCandKeys = new Set<string>();
    const pushUniqueCand = (target: StoreSkuEnrichmentCandidate[], cand: StoreSkuEnrichmentCandidate) => {
      const key = `${cand.gtin ?? ''}|${cand.image_url ?? ''}|${cand.store_product_name}`;
      if (seenCatCandKeys.has(key)) return;
      seenCatCandKeys.add(key);
      target.push(cand);
    };

    const needsCategoryPool = cat.options.some((o) => !o.recompra_image_url || !o.recompra_gtin);
    if (needsCategoryPool) {
      for (const ptkKey of catTaxonomyKeys) {
        const hits = await loadByPtk(ptkKey);
        for (const h of hits) pushUniqueCand(catPtkCandidates, h);
      }
      for (const b of brandPool) pushUniqueCand(catPtkCandidates, b);
    }

    const enrichedOptions: AmazonRecomendaOptionDoc[] = [];

    for (const opt of cat.options) {
      let recompraGtin = opt.recompra_gtin;
      let recompraImageUrl = opt.recompra_image_url;
      const hadImageBefore = recompraImageUrl.length > 0;

      // 1) Se já tem recompra_gtin e falta imagem, tenta enriquecer por GTIN exato no store_sku_index
      if (recompraGtin && !recompraImageUrl) {
        const gtinCandidates = await loadByGtin(recompraGtin);
        const match = pickBestSkuEnrichmentCandidate(gtinCandidates, opt, false);
        if (match?.imageUrl) {
          recompraImageUrl = match.imageUrl;
        }
      }

      // 2) Se ainda falta recompra_image_url, aplica matching confiável (marca + produto + embalagem) sobre store_sku_index
      if (!recompraImageUrl && catPtkCandidates.length > 0) {
        const reliableMatch = pickReliableStoreImageCandidate(catPtkCandidates, {
          categoriaId: cat.categoria_id,
          marca: opt.marca,
          nome_curado: opt.nome_curado,
          tamanho_embalagem: opt.tamanho_embalagem,
          preferredTaxonomyKeys: catTaxonomyKeys,
        });
        if (reliableMatch) {
          recompraImageUrl = reliableMatch.imageUrl;
          if (!recompraGtin && reliableMatch.gtin) {
            recompraGtin = reliableMatch.gtin;
          }
        }
      }

      // 3) Fallback determinístico por product_type_key + marca quando ainda falta GTIN ou imagem
      if ((!recompraGtin || !recompraImageUrl) && cat.recompra_product_type_key && opt.marca) {
        const ptkCandidates = await loadByPtk(cat.recompra_product_type_key);
        const match = pickBestSkuEnrichmentCandidate(ptkCandidates, opt, true);
        if (match) {
          if (!recompraGtin && match.gtin) {
            recompraGtin = match.gtin;
          }
          if (!recompraImageUrl && match.imageUrl) {
            recompraImageUrl = match.imageUrl;
          }
        }
      }

      if (!hadImageBefore && recompraImageUrl.length > 0) {
        enrichedImages += 1;
      }

      totalOptions += 1;
      if (opt.is_active) activeOptions += 1;

      enrichedOptions.push({
        ...opt,
        recompra_gtin: recompraGtin,
        recompra_image_url: recompraImageUrl,
      });
    }

    categoryDocs.push({
      categoria_id: cat.categoria_id,
      categoria_nome: cat.categoria_nome,
      recompra_product_type_key: cat.recompra_product_type_key,
      associate_tag: data.associate_tag,
      cep_referencia: data.cep_referencia,
      updated_at: syncedAt,
      last_generated_at: data.generated_at,
      options: enrichedOptions,
    });
  }

  const statusDoc: AmazonRecomendaStatusDoc = {
    schema_version: data.schema_version,
    source: data.source,
    associate_tag: data.associate_tag,
    cep_referencia: data.cep_referencia,
    generated_at: data.generated_at,
    synced_at: syncedAt,
    categories_count: categoryDocs.length,
    options_count: totalOptions,
    active_options_count: activeOptions,
  };

  await store.upsertBatch(categoryDocs, statusDoc);
  invalidateAmazonRecomendaCache(deps?.store);

  return {
    ok: true,
    categories_synced: categoryDocs.length,
    options_synced: totalOptions,
    enriched_images: enrichedImages,
    warnings,
  };
}

export interface AmazonRecomendaDeckResponse {
  ok: true;
  status: AmazonRecomendaStatusDoc | null;
  categories: AmazonRecomendaCategoryDoc[];
}

export async function getAmazonRecomendaDeck(
  options?: {
    categoriaId?: string;
    productTypeKey?: string;
    includeInactive?: boolean;
  },
  deps?: {
    store?: AmazonRecomendaStore;
  },
): Promise<AmazonRecomendaDeckResponse> {
  const store = deps?.store ?? new FirestoreAmazonRecomendaStore();
  const includeInactive = options?.includeInactive === true;

  const [status, rawCategories] = await Promise.all([
    store.getStatus(),
    options?.categoriaId
      ? store.getCategoryById(options.categoriaId).then((cat) => (cat ? [cat] : []))
      : store.listCategories(),
  ]);

  const ptkFilter = options?.productTypeKey?.trim().toLowerCase() ?? '';
  const filtered: AmazonRecomendaCategoryDoc[] = [];

  for (const cat of rawCategories) {
    if (ptkFilter && cat.recompra_product_type_key !== ptkFilter) {
      continue;
    }
    const opts = includeInactive ? cat.options : cat.options.filter((o) => o.is_active);
    if (!includeInactive && opts.length === 0) {
      continue;
    }
    filtered.push({
      ...cat,
      options: opts,
    });
  }

  return {
    ok: true,
    status,
    categories: filtered,
  };
}

/**
 * Mapeamento determinístico de fallback de `categoria_id` do baralho Amazon
 * para chaves canônicas (`mapped_product_type_key`) no `store_sku_index`,
 * usado quando `recompra_product_type_key` ainda não foi preenchido no documento.
 */
const AMAZON_CATEGORY_FALLBACK_TAXONOMY_KEYS: Readonly<Record<string, ReadonlyArray<string>>> = {
  multiuso: [
    'limpeza_geral__limpador_multiuso_vidros',
    'limpadores_multiuso__limpador_multiuso',
  ],
  desengordurante: [
    'limpeza_geral__limpador_multiuso_vidros',
    'limpadores_multiuso__limpador_multiuso',
  ],
  desinfetante: ['alvejantes_e_desinfetantes__desinfetante'],
  amaciante: ['lavanderia__amaciante_de_roupas', 'lavanderia__amaciante'],
  lava_loucas: [
    'lava_loucas__detergente_para_maquina_de_lavar_loucas',
    'limpeza_cozinha__detergente_lava_loucas',
  ],
  tira_manchas: ['lavanderia__tira_manchas_alvejante_roupas'],
  sabao_em_po: ['lavanderia__sabao_em_po', 'cuidado_com_roupas__sabao_em_po'],
  sabao_liquido: ['lavanderia__lava_roupas_liquido'],
};

type NormalizedMeasureUnit = 'ml' | 'g' | 'un';

interface NormalizedPackageMeasure {
  unit: NormalizedMeasureUnit;
  value: number;
}

const IMAGE_MATCH_STOPWORDS = new Set<string>([
  'de',
  'da',
  'do',
  'das',
  'dos',
  'para',
  'com',
  'sem',
  'em',
  'no',
  'na',
  'e',
  'o',
  'a',
  'os',
  'as',
  'por',
  'roupa',
  'roupas',
  'casa',
  'uso',
  'geral',
  'frasco',
  'pacote',
  'embalagem',
  'unidades',
  'unidade',
  'un',
  'ml',
  'l',
  'lt',
  'litros',
  'litro',
  'kg',
  'g',
  'gr',
  'limpador',
  'detergente',
  'amaciante',
  'desinfetante',
  'sabao',
  'lava',
  'loucas',
  'louca',
  'tira',
  'manchas',
  'multiuso',
  'desengordurante',
  'liquido',
  'po',
  'concentrado',
  'superficies',
  'rende',
]);

const CONFLICTING_SCENT_OR_VARIANT_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ['original', 'lavanda', 'limao', 'eucalipto', 'laranja', 'menta', 'orquidea', 'citrico', 'floral', 'pinho', 'bambu', 'hortela', 'campestre', 'brisa', 'jasmin', 'talco', 'coco'],
  ['pink', 'white', 'brancas', 'branco'],
  ['mistico', 'primavera', 'puro', 'intenso', 'lirios', 'sport', 'baby', 'bebe', 'sensitive', 'original'],
];

function stripYieldPhrases(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/\brende\s+\d+(?:[.,]\d+)?\s*(?:l|lt|litros?|ml|lavagens?)\b/gi, ' ');
}

function extractPackageMeasures(raw: string): NormalizedPackageMeasure[] {
  const cleaned = stripYieldPhrases(raw);
  const out: NormalizedPackageMeasure[] = [];

  // Multipack explícito: "2 unidades de 400ml", "2x400ml", "c/ 2 400ml"
  const multiRegex =
    /(\d+)\s*(?:x|unidades?\s+de|unid(?:ades?)?\s+de)\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gr|ml|l|lt|litros?)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = multiRegex.exec(cleaned)) !== null) {
    const count = Number.parseInt(m[1]!, 10);
    const num = Number.parseFloat(m[2]!.replace(',', '.'));
    const unitRaw = m[3]!.toLowerCase();
    if (!Number.isFinite(count) || !Number.isFinite(num) || count <= 0 || num <= 0) continue;
    if (unitRaw === 'l' || unitRaw === 'lt' || unitRaw.startsWith('litro')) {
      out.push({ unit: 'ml', value: num * 1000 * count });
      out.push({ unit: 'ml', value: num * 1000 });
    } else if (unitRaw === 'ml') {
      out.push({ unit: 'ml', value: num * count });
      out.push({ unit: 'ml', value: num });
    } else if (unitRaw === 'kg') {
      out.push({ unit: 'g', value: num * 1000 * count });
      out.push({ unit: 'g', value: num * 1000 });
    } else {
      out.push({ unit: 'g', value: num * count });
      out.push({ unit: 'g', value: num });
    }
    out.push({ unit: 'un', value: count });
  }

  const singleRegex =
    /(\d+(?:[.,]\d+)?)\s*(kg|g|gr|ml|l|lt|litros?|un|unid|unidades?|tabletes?|pastilhas?|capsulas?|rolos?)\b/gi;
  while ((m = singleRegex.exec(cleaned)) !== null) {
    const num = Number.parseFloat(m[1]!.replace(',', '.'));
    const unitRaw = m[2]!.toLowerCase();
    if (!Number.isFinite(num) || num <= 0) continue;
    if (unitRaw === 'l' || unitRaw === 'lt' || unitRaw.startsWith('litro')) {
      out.push({ unit: 'ml', value: num * 1000 });
    } else if (unitRaw === 'ml') {
      out.push({ unit: 'ml', value: num });
    } else if (unitRaw === 'kg') {
      out.push({ unit: 'g', value: num * 1000 });
    } else if (unitRaw === 'g' || unitRaw === 'gr') {
      out.push({ unit: 'g', value: num });
    } else {
      out.push({ unit: 'un', value: num });
    }
  }

  // Deduplica mantendo ordem
  const seen = new Set<string>();
  return out.filter((entry) => {
    const key = `${entry.unit}:${Math.round(entry.value * 100)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

type ProductPhysicalForm =
  | 'powder'
  | 'liquid'
  | 'gel'
  | 'aerosol'
  | 'tablet'
  | 'foam'
  | 'bar'
  | 'unknown';

function detectProductPhysicalForm(raw: string, categoriaId?: string): ProductPhysicalForm {
  const norm = ` ${normalizeMatchText(raw)} `;
  if (/\b(aerossol|aerosol)\b/.test(norm)) return 'aerosol';
  if (/\b(tablete|tabletes|pastilha|pastilhas|capsula|capsulas|powerball)\b/.test(norm)) {
    return 'tablet';
  }
  if (/\b(espuma)\b/.test(norm)) return 'foam';
  if (/\b(em barra|barra)\b/.test(norm)) return 'bar';
  if (/\b(em po|sabao po|lava roupas po|powder)\b/.test(norm) || categoriaId === 'sabao_em_po') {
    return 'powder';
  }
  if (/\b(gel)\b/.test(norm)) return 'gel';
  if (
    /\b(liquido|liquida|squeeze|spray|gatilho|borrifador)\b/.test(norm) ||
    categoriaId === 'sabao_liquido'
  ) {
    return 'liquid';
  }
  return 'unknown';
}

function arePhysicalFormsCompatible(a: ProductPhysicalForm, b: ProductPhysicalForm): boolean {
  if (a === b) return true;
  // Aerossol, tablete, espuma e barra exigem correspondência explícita de forma física
  if (
    a === 'aerosol' ||
    b === 'aerosol' ||
    a === 'tablet' ||
    b === 'tablet' ||
    a === 'foam' ||
    b === 'foam' ||
    a === 'bar' ||
    b === 'bar'
  ) {
    return false;
  }
  if (a === 'unknown' || b === 'unknown') return true;
  return false;
}

function isMultiProductKitOrBundle(rawName: string): boolean {
  const lower = stripDiacritics(rawName).toLowerCase();
  if (/\b(kit|combo)\b/.test(lower)) return true;
  if (/\s\+\s/.test(lower)) return true;
  // Ex.: "Caixa 2,2kg Tamanho Família - 3 Unidades" ou "800g - 6 Unidades" (mas não "30 unidades" de tabletes)
  if (/(?:kg|g|ml|l)\b[^0-9]{0,30}-\s*[2-9]\d*\s*unidades?\b/.test(lower)) return true;
  return false;
}

function isItemDeclaredMultipack(tamanhoEmbalagem: string, nomeCurado: string): boolean {
  const combined = stripDiacritics(`${tamanhoEmbalagem} ${nomeCurado}`).toLowerCase();
  if (/\b(kit|combo)\b/.test(combined)) return true;
  if (/\d+\s*(?:x|unidades?\s+de|unid(?:ades?)?\s+de)\s*\d+/.test(combined)) return true;
  return false;
}

function isCandidateCompatibleWithAmazonCategory(
  categoriaId: string,
  candNameNorm: string,
  candPtk: string,
): boolean {
  const padded = ` ${candNameNorm} `;
  switch (categoriaId) {
    case 'sabao_em_po':
      if (/\b(liquido|amaciante|desinfetante|tira manchas|alvejante|espuma)\b/.test(padded)) {
        return false;
      }
      return (
        candPtk === 'lavanderia__sabao_em_po' ||
        candPtk === 'cuidado_com_roupas__sabao_em_po' ||
        /\b(em po|po|lava roupas|sabao)\b/.test(padded)
      );
    case 'sabao_liquido':
      if (/\b(em po|amaciante|desinfetante|tira manchas|espuma|barra)\b/.test(padded)) {
        return false;
      }
      return (
        candPtk === 'lavanderia__lava_roupas_liquido' ||
        /\b(liquido|lava roupas|sabao)\b/.test(padded)
      );
    case 'amaciante':
      if (/\b(sabao|lava roupas|desinfetante|multiuso|tira manchas)\b/.test(padded)) {
        return false;
      }
      return (
        candPtk === 'lavanderia__amaciante_de_roupas' ||
        candPtk === 'lavanderia__amaciante' ||
        /\b(amaciante)\b/.test(padded)
      );
    case 'desinfetante':
      if (/\b(amaciante|sabao|lava roupas|multiuso|agua sanitaria|desengordurante)\b/.test(padded)) {
        return false;
      }
      return (
        candPtk === 'alvejantes_e_desinfetantes__desinfetante' ||
        /\b(desinfetante|lysoform|pinho sol)\b/.test(padded)
      );
    case 'tira_manchas':
      if (/\b(amaciante|desinfetante|multiuso|sabao em po|lava roupas)\b/.test(padded)) {
        return false;
      }
      return (
        candPtk === 'lavanderia__tira_manchas_alvejante_roupas' ||
        /\b(tira manchas|alvejante|vanish|semorin|oxi action)\b/.test(padded)
      );
    case 'lava_loucas':
      if (/\b(amaciante|sabao em po|lava roupas|desinfetante)\b/.test(padded)) {
        return false;
      }
      return (
        candPtk === 'lava_loucas__detergente_para_maquina_de_lavar_loucas' ||
        /\b(lava loucas|lava louca|maquina|tablete|tabletes|pastilha|pastilhas|powerball|power powder|finish)\b/.test(
          padded,
        )
      );
    case 'multiuso':
      if (/\b(amaciante|sabao|lava roupas|desinfetante|agua sanitaria|banheiro|vidros|piso|pisos|desengordurante)\b/.test(padded)) {
        return false;
      }
      return /\b(multiuso|limpador)\b/.test(padded);
    case 'desengordurante':
      if (/\b(amaciante|sabao|lava roupas|desinfetante|agua sanitaria|vidros|banheiro)\b/.test(padded)) {
        return false;
      }
      return /\b(desengordurante|desengordura|cozinha|power gel|gordura|flotador)\b/.test(padded);
    default:
      return true;
  }
}

function buildBrandQueryVariants(rawBrand: string): string[] {
  const trimmed = rawBrand.trim();
  if (!trimmed) return [];
  const norm = normalizeMatchText(trimmed);
  const titleCase = trimmed
    .split(/\s+/)
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1).toLowerCase() : ''))
    .join(' ');
  const variants = new Set<string>([trimmed, titleCase, trimmed.toUpperCase(), trimmed.toLowerCase()]);
  if (norm === 'tixan') {
    variants.add('Ypê');
    variants.add('Ype');
    variants.add('Tixan Ypê');
  } else if (norm === 'pinho sol') {
    variants.add('Pinho sol');
  } else if (norm === 'pingo magico') {
    variants.add('Pingo Mágico');
  }
  return Array.from(variants).filter((v) => v.length >= 2);
}

function candidateMatchesBrand(
  optionBrand: string,
  candBrand: string | null,
  candNameNorm: string,
): boolean {
  const normBrand = normalizeMatchText(optionBrand);
  if (!normBrand) return false;
  const candBrandNorm = normalizeMatchText(candBrand ?? '');
  const paddedName = ` ${candNameNorm} `;
  const paddedBrand = ` ${candBrandNorm} `;

  if (
    candBrandNorm &&
    (candBrandNorm === normBrand ||
      paddedBrand.includes(` ${normBrand} `) ||
      ` ${normBrand} `.includes(` ${candBrandNorm} `))
  ) {
    return true;
  }
  if (paddedName.includes(` ${normBrand} `)) {
    return true;
  }
  const brandTokens = normBrand.split(' ').filter((t) => t.length >= 2);
  if (brandTokens.length > 1 && brandTokens.every((t) => paddedName.includes(` ${t} `))) {
    return true;
  }
  // Caso especial: Tixan pertence à Ypê (ex.: "Lava Roupas em Pó Tixan Ypê")
  if (normBrand === 'tixan' && paddedName.includes(' tixan ')) {
    return true;
  }
  return false;
}

function extractDistinctiveProductTokens(raw: string, brand: string): Set<string> {
  const normBrandTokens = new Set(normalizeMatchText(brand).split(' ').filter(Boolean));
  const tokens = normalizeMatchText(stripYieldPhrases(raw))
    .split(' ')
    .filter(
      (t) =>
        t.length >= 3 &&
        !/^\d+$/.test(t) &&
        !IMAGE_MATCH_STOPWORDS.has(t) &&
        !normBrandTokens.has(t),
    );
  return new Set(tokens);
}

export interface ReliableImageMatchResult {
  imageUrl: string;
  gtin: string;
  matchSource: 'existing' | 'ean_exact' | 'catalog_match';
  matchedProductName?: string;
  score?: number;
}

export function pickReliableStoreImageCandidate(
  candidates: ReadonlyArray<StoreSkuEnrichmentCandidate>,
  item: {
    categoriaId: string;
    marca: string;
    nome_curado: string;
    tamanho_embalagem: string;
    preferredTaxonomyKeys?: ReadonlyArray<string>;
  },
): ReliableImageMatchResult | null {
  const preferredPtkSet = new Set(
    (item.preferredTaxonomyKeys ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean),
  );

  // Prioriza tamanho_embalagem; complementa com nome_curado (ex.: "2 unidades de 400ml")
  const packMeasures = extractPackageMeasures(item.tamanho_embalagem);
  const nameMeasures = extractPackageMeasures(item.nome_curado);
  const itemMeasures = packMeasures.length > 0
    ? [...packMeasures, ...nameMeasures.filter((nm) => !packMeasures.some((pm) => pm.unit === nm.unit))]
    : nameMeasures;

  const itemForm = detectProductPhysicalForm(item.nome_curado, item.categoriaId);
  const itemTokens = extractDistinctiveProductTokens(item.nome_curado, item.marca);
  const itemNormName = ` ${normalizeMatchText(item.nome_curado)} `;
  const itemIsRefil = /\b(refil|sache|embalagem economica|economica)\b/.test(itemNormName);
  const itemIsMultipack = isItemDeclaredMultipack(item.tamanho_embalagem, item.nome_curado);

  let bestScore = -1;
  let bestHit: {
    imageUrl: string;
    gtin: string;
    matchedProductName: string;
    updatedAt: string;
    score: number;
  } | null = null;

  for (const cand of candidates) {
    const cleanImage = sanitizeRecompraImageUrl(cand.image_url).url;
    if (!cleanImage) continue;

    const candNameNorm = normalizeMatchText(cand.store_product_name);
    if (!candNameNorm) continue;

    // 0) Nunca usar foto de Kit/Combo/Multi-caixa para item unitário
    if (!itemIsMultipack && isMultiProductKitOrBundle(cand.store_product_name)) {
      continue;
    }

    // 1) Marca obrigatória
    if (!candidateMatchesBrand(item.marca, cand.brand, candNameNorm)) {
      continue;
    }

    // 2) Categoria compatível obrigatória
    const candPtk = (cand.mapped_product_type_key ?? '').trim().toLowerCase();
    if (!isCandidateCompatibleWithAmazonCategory(item.categoriaId, candNameNorm, candPtk)) {
      continue;
    }

    // 3) Forma física compatível obrigatória (pó vs líquido vs aerossol vs tablete vs espuma vs gel)
    const candForm = detectProductPhysicalForm(cand.store_product_name);
    if (!arePhysicalFormsCompatible(itemForm, candForm)) {
      continue;
    }

    // 4) Compatibilidade de embalagem/volume (obrigatória quando o item declara medida, tolerância ±10%)
    const candMeasures = extractPackageMeasures(cand.store_product_name);
    let measureBonus = 0;
    if (itemMeasures.length > 0) {
      if (candMeasures.length === 0) {
        continue;
      }
      let bestMeasureDiff = Number.POSITIVE_INFINITY;
      for (const im of itemMeasures) {
        for (const cm of candMeasures) {
          if (im.unit !== cm.unit) continue;
          const denom = Math.max(im.value, cm.value);
          if (denom <= 0) continue;
          const diff = Math.abs(im.value - cm.value) / denom;
          if (diff < bestMeasureDiff) {
            bestMeasureDiff = diff;
          }
        }
      }
      if (bestMeasureDiff > 0.1) {
        continue;
      }
      measureBonus = bestMeasureDiff <= 0.02 ? 40 : 22;
    }

    // 5) Sobreposição de tokens distintivos (linha/variante/fragrância)
    const candTokens = extractDistinctiveProductTokens(cand.store_product_name, item.marca);
    let matchedTokenCount = 0;
    for (const tok of itemTokens) {
      if (candTokens.has(tok)) {
        matchedTokenCount += 1;
      }
    }

    // Se o item especifica tokens distintivos (ex.: "antibac", "menta", "bebe"), exige ao menos 1 em comum
    if (itemTokens.size > 0 && matchedTokenCount === 0) {
      continue;
    }

    // Bloqueia conflito explícito de fragrância ou linha (ex.: Lavanda vs Limão, Menta vs Original, Bebê vs Original, Pink vs White)
    let hasVariantConflict = false;
    for (const group of CONFLICTING_SCENT_OR_VARIANT_GROUPS) {
      const itemGroupHits = group.filter((g) => itemTokens.has(g));
      const candGroupHits = group.filter((g) => candTokens.has(g));
      if (
        itemGroupHits.length > 0 &&
        candGroupHits.length > 0 &&
        !itemGroupHits.some((g) => candGroupHits.includes(g))
      ) {
        hasVariantConflict = true;
        break;
      }
    }
    if (hasVariantConflict) {
      continue;
    }

    const candIsRefil = /\b(refil|sache|economica)\b/.test(` ${candNameNorm} `);
    const refilScore = itemIsRefil === candIsRefil ? 10 : -8;

    let score = 35 + measureBonus + matchedTokenCount * 14 + refilScore;
    if (candPtk && preferredPtkSet.has(candPtk)) score += 10;
    if (cand.in_stock) score += 5;

    if (score < 70) {
      continue;
    }

    const updatedAt = cand.updated_at ?? '';
    if (
      score > bestScore ||
      (score === bestScore && bestHit && updatedAt > bestHit.updatedAt)
    ) {
      bestScore = score;
      bestHit = {
        imageUrl: cleanImage,
        gtin: sanitizeOptionalGtin(cand.gtin),
        matchedProductName: cand.store_product_name,
        updatedAt,
        score,
      };
    }
  }

  return bestHit
    ? {
        imageUrl: bestHit.imageUrl,
        gtin: bestHit.gtin,
        matchSource: 'catalog_match',
        matchedProductName: bestHit.matchedProductName,
        score: bestHit.score,
      }
    : null;
}

/**
 * Enriquece em memória as imagens (`recompra_image_url`) dos itens do baralho
 * "Recompra Recomenda — Amazon" usando o índice próprio (`store_sku_index` / `store_ean_index`),
 * seguindo estritamente as 3 prioridades:
 *  1) Mantém `image_url` válida já presente no documento (bloqueando domínios Amazon);
 *  2) Consulta por EAN/GTIN exato no índice quando o item possui EAN;
 *  3) Lookup leve por marca + produto + embalagem/volume no índice, retornando imagem
 *     apenas quando houver match confiável (caso contrário mantém vazio -> `null` na API).
 */
export async function enrichAmazonRecomendaDeckImages(
  deck: AmazonRecomendaDeckResponse,
  deps?: {
    store?: AmazonRecomendaStore;
  },
): Promise<AmazonRecomendaDeckResponse> {
  const store = deps?.store ?? new FirestoreAmazonRecomendaStore();

  // Verifica se algum item ativo precisa de enriquecimento
  const needsEnrichment = deck.categories.some((cat) =>
    cat.options.some(
      (opt) => opt.is_active && !sanitizeRecompraImageUrl(opt.recompra_image_url).url,
    ),
  );
  if (!needsEnrichment) {
    return deck;
  }

  // Coleta GTINs, chaves de taxonomia e marcas necessárias uma única vez (montagem de cache)
  const gtinsToLookup = new Set<string>();
  const ptkKeysToLookup = new Set<string>();
  const brandVariantsToLookup = new Set<string>();

  for (const cat of deck.categories) {
    let catNeedsPool = false;
    for (const opt of cat.options) {
      if (!opt.is_active) continue;
      if (sanitizeRecompraImageUrl(opt.recompra_image_url).url) continue;
      if (opt.recompra_gtin) {
        gtinsToLookup.add(opt.recompra_gtin);
      }
      catNeedsPool = true;
      for (const variant of buildBrandQueryVariants(opt.marca)) {
        brandVariantsToLookup.add(variant);
      }
    }
    if (catNeedsPool) {
      if (cat.recompra_product_type_key) {
        ptkKeysToLookup.add(cat.recompra_product_type_key);
      }
      for (const fallbackKey of AMAZON_CATEGORY_FALLBACK_TAXONOMY_KEYS[cat.categoria_id] ?? []) {
        ptkKeysToLookup.add(fallbackKey);
      }
    }
  }

  // Consultas paralelas e estritamente limitadas (rodando apenas na montagem do cache)
  const gtinHitsMap = new Map<string, StoreSkuEnrichmentCandidate[]>();
  const ptkHitsMap = new Map<string, StoreSkuEnrichmentCandidate[]>();

  const [brandPool] = await Promise.all([
    store.findStoreSkusByBrands
      ? store.findStoreSkusByBrands(Array.from(brandVariantsToLookup)).catch(() => [])
      : Promise.resolve([] as StoreSkuEnrichmentCandidate[]),
    Promise.all(
      Array.from(gtinsToLookup).map(async (gtin) => {
        const hits = await store.findStoreSkusByGtin(gtin).catch(() => []);
        gtinHitsMap.set(gtin, hits);
      }),
    ),
    Promise.all(
      Array.from(ptkKeysToLookup).map(async (ptk) => {
        const hits = await store.findStoreSkusByTaxonomyKey(ptk).catch(() => []);
        ptkHitsMap.set(ptk, hits);
      }),
    ),
  ]);

  const enrichedCategories: AmazonRecomendaCategoryDoc[] = deck.categories.map((cat) => {
    const catTaxonomyKeys = Array.from(
      new Set<string>([
        ...(cat.recompra_product_type_key ? [cat.recompra_product_type_key] : []),
        ...(AMAZON_CATEGORY_FALLBACK_TAXONOMY_KEYS[cat.categoria_id] ?? []),
      ]),
    );

    const catCandidates: StoreSkuEnrichmentCandidate[] = [];
    const seenCandKeys = new Set<string>();
    const pushCand = (cand: StoreSkuEnrichmentCandidate): void => {
      const key = `${cand.gtin ?? ''}|${cand.image_url ?? ''}|${cand.store_product_name}`;
      if (seenCandKeys.has(key)) return;
      seenCandKeys.add(key);
      catCandidates.push(cand);
    };

    for (const key of catTaxonomyKeys) {
      for (const c of ptkHitsMap.get(key) ?? []) pushCand(c);
    }
    for (const c of brandPool) pushCand(c);

    const enrichedOptions = cat.options.map((opt) => {
      if (!opt.is_active) return opt;

      // Prioridade 1: já tem imagem válida (HTTP/HTTPS e fora de domínios bloqueados da Amazon)
      const existingClean = sanitizeRecompraImageUrl(opt.recompra_image_url).url;
      if (existingClean) {
        return opt;
      }

      // Prioridade 2: match por EAN/GTIN exato no índice
      if (opt.recompra_gtin) {
        const eanHits = gtinHitsMap.get(opt.recompra_gtin) ?? [];
        const validEanHits = eanHits
          .map((hit) => ({
            hit,
            cleanImage: sanitizeRecompraImageUrl(hit.image_url).url,
          }))
          .filter((entry) => entry.cleanImage.length > 0)
          .sort((a, b) => {
            if (a.hit.in_stock !== b.hit.in_stock) return a.hit.in_stock ? -1 : 1;
            return (b.hit.updated_at ?? '').localeCompare(a.hit.updated_at ?? '');
          });
        if (validEanHits[0]) {
          return {
            ...opt,
            recompra_image_url: validEanHits[0].cleanImage,
          };
        }
      }

      // Prioridade 3: match confiável por marca + produto + embalagem/volume no índice
      const reliableMatch = pickReliableStoreImageCandidate(catCandidates, {
        categoriaId: cat.categoria_id,
        marca: opt.marca,
        nome_curado: opt.nome_curado,
        tamanho_embalagem: opt.tamanho_embalagem,
        preferredTaxonomyKeys: catTaxonomyKeys,
      });

      if (reliableMatch) {
        return {
          ...opt,
          recompra_image_url: reliableMatch.imageUrl,
          recompra_gtin: opt.recompra_gtin || reliableMatch.gtin,
        };
      }

      return opt;
    });

    return {
      ...cat,
      options: enrichedOptions,
    };
  });

  return {
    ...deck,
    categories: enrichedCategories,
  };
}

export const AMAZON_RECOMENDA_SHARED_CACHE_TTL_MS = 10 * 60 * 1000;

interface SharedAmazonDeckCacheSlot {
  generation: number;
  entry: {
    expiresAtMs: number;
    deck: AmazonRecomendaDeckResponse;
    etag: string;
  } | null;
  inFlight: Promise<{
    deck: AmazonRecomendaDeckResponse;
    etag: string;
  }> | null;
}

const defaultFirestoreDeckCacheSlot: SharedAmazonDeckCacheSlot = {
  generation: 0,
  entry: null,
  inFlight: null,
};

const perStoreDeckCacheSlots = new WeakMap<AmazonRecomendaStore, SharedAmazonDeckCacheSlot>();

function resolveSharedCacheSlot(store?: AmazonRecomendaStore): SharedAmazonDeckCacheSlot {
  if (!store || store instanceof FirestoreAmazonRecomendaStore) {
    return defaultFirestoreDeckCacheSlot;
  }
  let slot = perStoreDeckCacheSlots.get(store);
  if (!slot) {
    slot = { generation: 0, entry: null, inFlight: null };
    perStoreDeckCacheSlots.set(store, slot);
  }
  return slot;
}

/**
 * Calcula ETag determinístico (SHA-256) baseado em `synced_at + active_options_count`.
 */
export function computeAmazonRecomendaEtag(
  deckOrStatus:
    | AmazonRecomendaDeckResponse
    | Pick<AmazonRecomendaStatusDoc, 'synced_at' | 'active_options_count'>
    | null
    | undefined,
): string {
  let syncedAt = '';
  let activeOptionsCount = 0;

  if (deckOrStatus && 'categories' in deckOrStatus) {
    syncedAt =
      deckOrStatus.status?.synced_at ||
      deckOrStatus.categories.find((c) => c.updated_at)?.updated_at ||
      '';
    activeOptionsCount =
      typeof deckOrStatus.status?.active_options_count === 'number'
        ? deckOrStatus.status.active_options_count
        : deckOrStatus.categories.reduce(
            (sum, c) => sum + c.options.filter((o) => o.is_active).length,
            0,
          );
  } else if (deckOrStatus) {
    syncedAt = deckOrStatus.synced_at || '';
    activeOptionsCount =
      typeof deckOrStatus.active_options_count === 'number'
        ? deckOrStatus.active_options_count
        : 0;
  }

  const digest = crypto
    .createHash('sha256')
    .update(`${syncedAt}|${activeOptionsCount}`, 'utf8')
    .digest('hex');
  return `"${digest}"`;
}

/**
 * Invalida imediatamente o cache compartilhado do baralho Amazon Recomenda.
 * Chamado automaticamente após `syncAmazonRecomendaDeck` e pelo endpoint administrativo de refresh.
 */
export function invalidateAmazonRecomendaCache(store?: AmazonRecomendaStore): void {
  if (!store || store instanceof FirestoreAmazonRecomendaStore) {
    defaultFirestoreDeckCacheSlot.generation += 1;
    defaultFirestoreDeckCacheSlot.entry = null;
    defaultFirestoreDeckCacheSlot.inFlight = null;
  }
  if (store && !(store instanceof FirestoreAmazonRecomendaStore)) {
    const slot = perStoreDeckCacheSlots.get(store);
    if (slot) {
      slot.generation += 1;
      slot.entry = null;
      slot.inFlight = null;
    }
  }
}

export interface CachedAmazonRecomendaDeckResult {
  deck: AmazonRecomendaDeckResponse;
  cached: boolean;
  etag: string;
}

/**
 * Cache compartilhado e invalidável entre `POST /api/admin/amazon-recomenda/sync`,
 * `GET /api/recomenda/amazon`, `GET /api/amazon/recommendations`, `GET /api/recomenda/deck`
 * e `GET /api/amazon-recomenda`. Garante enriquecimento consistente de `recompra_image_url`.
 */
export async function getCachedEnrichedAmazonRecomendaDeck(options?: {
  store?: AmazonRecomendaStore;
  bypassCache?: boolean;
  cacheTtlMs?: number;
  nowMs?: number;
}): Promise<CachedAmazonRecomendaDeckResult> {
  const slot = resolveSharedCacheSlot(options?.store);
  const ttlMs = Math.max(0, Math.floor(options?.cacheTtlMs ?? AMAZON_RECOMENDA_SHARED_CACHE_TTL_MS));
  const nowMs = options?.nowMs ?? Date.now();
  const bypassCache = options?.bypassCache === true;

  if (!bypassCache && slot.entry && slot.entry.expiresAtMs > nowMs) {
    return {
      deck: slot.entry.deck,
      cached: true,
      etag: slot.entry.etag,
    };
  }

  if (!bypassCache && slot.inFlight) {
    const resolved = await slot.inFlight;
    return {
      deck: resolved.deck,
      cached: false,
      etag: resolved.etag,
    };
  }

  const startGeneration = slot.generation;
  let loader!: Promise<{ deck: AmazonRecomendaDeckResponse; etag: string }>;
  loader = (async () => {
    try {
      const store = options?.store ?? new FirestoreAmazonRecomendaStore();
      const rawDeck = await getAmazonRecomendaDeck({ includeInactive: false }, { store });
      const enrichedDeck = await enrichAmazonRecomendaDeckImages(rawDeck, { store });
      const etag = computeAmazonRecomendaEtag(enrichedDeck);
      const hasActiveItems = enrichedDeck.categories.some((c) => c.options.some((o) => o.is_active));

      if (slot.generation === startGeneration) {
        if (hasActiveItems && ttlMs > 0) {
          slot.entry = {
            expiresAtMs: nowMs + ttlMs,
            deck: enrichedDeck,
            etag,
          };
        } else {
          slot.entry = null;
        }
      }
      return { deck: enrichedDeck, etag };
    } finally {
      if (slot.inFlight === loader) {
        slot.inFlight = null;
      }
    }
  })();

  if (!bypassCache) {
    slot.inFlight = loader;
  }

  const resolved = await loader;
  return {
    deck: resolved.deck,
    cached: false,
    etag: resolved.etag,
  };
}


