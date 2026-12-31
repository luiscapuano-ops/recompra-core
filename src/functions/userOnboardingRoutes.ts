import express, { type Request, type Response, type Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { getFirebaseApp } from '../config/firebase.ts';
import { applyIngestPurchaseCorsHeaders } from './ingestPurchase.ts';
import {
  executeRecalculateUser,
  FirestoreRecalculateUserStore,
  type RecalculateUserStore,
  type RecalculateUserSummary,
} from './recalculateUser.ts';
import {
  sendWelcomeSummaryEmailIfNeeded,
  type SendWelcomeSummaryEmailDeps,
  type SendWelcomeSummaryEmailResult,
  type WelcomeEmailStatus,
} from '../services/welcomeSummaryEmailService.ts';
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
  classifyHouseholdCompositionArchetype,
  normalizeDietaryPreferenceCode,
  normalizeStrictMedicalRestrictionCode,
  parseHouseholdBasalProfile,
  type BasalCartItemNormalized,
  type BasalNodeRuleConfig,
  type DietaryPreferenceCode,
  type MedicalRestrictionEntry,
  type ParsedHouseholdBasalProfileV6,
} from '../services/householdBasalProfileService.ts';
import {
  computeElasticRoomQuotasV6,
  generateCanonicalBasalV6ForProfile,
  type ActiveTaxonomyBasalNode,
  type CanonicalBasalCartResponseItem,
  type UnifiedBasalV6GenerationResult,
} from '../services/unifiedBasalV6GeneratorService.ts';
import { sanitizeDefaultBasalDays } from '../engines/canonicalTaxonomy.ts';
import { isValidCanonicalProductTypeKey } from '../engines/taxonomy.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';

export interface VerifiedFirebaseUser {
  uid: string;
  email?: string;
  name?: string;
}

export interface UserOnboardingRoutesDeps {
  verifyFirebaseIdToken?: (idToken: string) => Promise<VerifiedFirebaseUser | null>;
  recalculateStore?: RecalculateUserStore;
  recalculateUser?: (params: {
    uid: string;
    reference_date: string;
  }) => Promise<RecalculateUserSummary>;
  listProductTaxonomy?: () => Promise<Array<Record<string, unknown> & { id: string }>>;
  welcomeEmailDeps?: SendWelcomeSummaryEmailDeps;
  sendWelcomeEmail?: (
    input: {
      uid: string;
      recipientEmail?: string | null;
      recipientName?: string | null;
      fallbackPredictionsCount?: number;
    },
    deps?: SendWelcomeSummaryEmailDeps,
  ) => Promise<SendWelcomeSummaryEmailResult>;
  lifecycleEmailDeps?: LifecycleEmailDeps;
  tierStore?: UserTierStore;
  emailTimeoutMs?: number;
  allowedOrigins?: ReadonlyArray<string>;
  nowFn?: () => Date;
}

const DEFAULT_WELCOME_EMAIL_TIMEOUT_MS = 8_000;
const SAFE_UID_REGEX = /^[a-zA-Z0-9._:@-]{1,128}$/;
const MAX_ANSWERS_KEYS = 80;
const MAX_HOUSEHOLD_COUNT = 20;

const HOUSEHOLD_COUNT_FIELDS = new Set<string>([
  'adultMen',
  'adultWomen',
  'homensAdultos',
  'mulheresAdultas',
  'homens',
  'mulheres',
  'children',
  'criancas',
  'adolescentes',
  'babies',
  'bebes',
  'idosos',
  'seniors',
  'dogs',
  'cachorros',
  'cats',
  'gatos',
  'adultos',
]);

const RULER_FIELDS = new Set<string>([
  'cafe',
  'coffee',
  'cha',
  'tea',
  'sucoIntegral',
  'suco',
  'juice',
  'refrigerante',
  'soda',
  'cerveja',
  'beer',
  'vinho',
  'wine',
  'destilados',
  'spirits',
  'docesSobremesas',
  'doces',
  'sweets',
  'snacksSalgados',
  'snacks',
  'molhosCondimentos',
  'molhos',
  'sauces',
]);

const DietaryPreferenceCodeInputSchema = z
  .string()
  .trim()
  .min(1, 'Preferência dietética não pode ser vazia.')
  .max(80, 'Preferência dietética excede o tamanho permitido.')
  .refine((val) => normalizeDietaryPreferenceCode(val) !== null, {
    message:
      'Preferência dietética inválida. Use pref_sugar_free, pref_whole_grain, pref_lactose_reduced ou pref_organic.',
  });

const MedicalRestrictionEntryInputSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(1, 'Código da restrição médica é obrigatório.')
      .max(80)
      .optional(),
    restriction: z.string().trim().min(1).max(80).optional(),
    type: z.string().trim().min(1).max(80).optional(),
    affectedCount: z
      .number()
      .int('affectedCount deve ser um número inteiro.')
      .min(0, 'affectedCount não pode ser negativo.')
      .max(MAX_HOUSEHOLD_COUNT, `affectedCount não pode exceder ${MAX_HOUSEHOLD_COUNT}.`)
      .optional(),
    affected_count: z
      .number()
      .int('affected_count deve ser um número inteiro.')
      .min(0)
      .max(MAX_HOUSEHOLD_COUNT)
      .optional(),
    count: z.number().int().min(0).max(MAX_HOUSEHOLD_COUNT).optional(),
    moradoresAfetados: z.number().int().min(0).max(MAX_HOUSEHOLD_COUNT).optional(),
    membersAffected: z.number().int().min(0).max(MAX_HOUSEHOLD_COUNT).optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const rawCode = entry.code ?? entry.restriction ?? entry.type ?? '';
    if (!rawCode || normalizeStrictMedicalRestrictionCode(rawCode) === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['code'],
        message:
          'Código de restrição médica inválido. Use strict_diabetic, strict_celiac_gluten, strict_lactose_allergy, strict_vegan, strict_vegetarian ou strict_vegan_vegetarian.',
      });
    }
    const rawCount =
      entry.affectedCount ??
      entry.affected_count ??
      entry.count ??
      entry.moradoresAfetados ??
      entry.membersAffected;
    if (rawCount === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['affectedCount'],
        message: 'affectedCount é obrigatório para cada restrição médica.',
      });
    }
  });

function validateAnswersRecord(
  answers: Record<string, unknown>,
  ctx: z.RefinementCtx,
  basePath: Array<string | number>,
): void {
  const keys = Object.keys(answers);
  if (keys.length > MAX_ANSWERS_KEYS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: basePath,
      message: `answers excede o limite de ${MAX_ANSWERS_KEYS} campos.`,
    });
    return;
  }

  for (const key of keys) {
    const val = answers[key];
    if (val === null || val === undefined) continue;

    if (HOUSEHOLD_COUNT_FIELDS.has(key)) {
      const parsedNum =
        typeof val === 'number'
          ? val
          : typeof val === 'string' && val.trim().length > 0
            ? Number(val.trim())
            : NaN;
      if (
        !Number.isFinite(parsedNum) ||
        !Number.isInteger(parsedNum) ||
        parsedNum < 0 ||
        parsedNum > MAX_HOUSEHOLD_COUNT
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...basePath, key],
          message: `Campo ${key} deve ser um número inteiro entre 0 e ${MAX_HOUSEHOLD_COUNT}.`,
        });
      }
      continue;
    }

    if (RULER_FIELDS.has(key)) {
      const parsedNum =
        typeof val === 'number'
          ? val
          : typeof val === 'string' && val.trim().length > 0
            ? Number(val.trim())
            : NaN;
      if (!Number.isFinite(parsedNum) || !Number.isInteger(parsedNum) || parsedNum < 0 || parsedNum > 3) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...basePath, key],
          message: `Régua ${key} deve ser um número inteiro entre 0 e 3.`,
        });
      }
      continue;
    }

    if (
      key === 'lifestylePreferences' ||
      key === 'lifestyle_preferences' ||
      key === 'preferenciasEstiloVida'
    ) {
      const res = z.array(DietaryPreferenceCodeInputSchema).max(12).safeParse(val);
      if (!res.success) {
        for (const issue of res.error.issues) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [...basePath, key, ...issue.path],
            message: issue.message,
          });
        }
      }
      continue;
    }

    if (
      key === 'medicalRestrictions' ||
      key === 'medical_restrictions' ||
      key === 'memberRestrictions' ||
      key === 'member_restrictions' ||
      key === 'restricoesMedicas'
    ) {
      const res = z.array(MedicalRestrictionEntryInputSchema).max(12).safeParse(val);
      if (!res.success) {
        for (const issue of res.error.issues) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [...basePath, key, ...issue.path],
            message: issue.message,
          });
        }
      }
      continue;
    }

    if (typeof val === 'string' && val.length > 200) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...basePath, key],
        message: `Campo textual ${key} excede 200 caracteres.`,
      });
    } else if (typeof val === 'number' && !Number.isFinite(val)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...basePath, key],
        message: `Campo numérico ${key} inválido.`,
      });
    } else if (Array.isArray(val) && val.length > 24) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...basePath, key],
        message: `Lista ${key} excede o limite de 24 itens.`,
      });
    }
  }
}

export const OnboardingCompleteBodySchema = z
  .object({
    // uid pode existir em clientes legados, mas é SEMPRE ignorado (usamos exclusivamente o uid do JWT)
    uid: z.string().max(128).optional(),
    onboardingVersion: z.string().trim().min(1).max(32).optional(),
    onboarding_version: z.string().trim().min(1).max(32).optional(),
    answers: z.record(z.string(), z.unknown()).optional(),
    lifestylePreferences: z.array(DietaryPreferenceCodeInputSchema).max(12).optional(),
    lifestyle_preferences: z.array(DietaryPreferenceCodeInputSchema).max(12).optional(),
    medicalRestrictions: z.array(MedicalRestrictionEntryInputSchema).max(12).optional(),
    medical_restrictions: z.array(MedicalRestrictionEntryInputSchema).max(12).optional(),
    memberRestrictions: z.array(MedicalRestrictionEntryInputSchema).max(12).optional(),
    member_restrictions: z.array(MedicalRestrictionEntryInputSchema).max(12).optional(),
  })
  .superRefine((body, ctx) => {
    if (body.answers) {
      validateAnswersRecord(body.answers, ctx, ['answers']);
    }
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

function readStringField(doc: Record<string, unknown>, keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const v = doc[key];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return '';
}

function extractTaxonomyBasalConfig(raw: unknown): BasalNodeRuleConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const config: BasalNodeRuleConfig = {};
  let hasField = false;
  if (typeof rec.enabled === 'boolean') {
    config.enabled = rec.enabled;
    hasField = true;
  }
  if (typeof rec.ruler_dimension === 'string' && rec.ruler_dimension.trim().length > 0) {
    config.ruler_dimension = rec.ruler_dimension.trim();
    hasField = true;
  }
  if (typeof rec.min_rating === 'number' && Number.isFinite(rec.min_rating)) {
    config.min_rating = Math.max(0, Math.min(3, Math.round(rec.min_rating)));
    hasField = true;
  }
  if (typeof rec.default_dose === 'number' && Number.isFinite(rec.default_dose) && rec.default_dose > 0) {
    config.default_dose = Number(rec.default_dose.toFixed(3));
    hasField = true;
  }
  if (typeof rec.default_unit === 'string' && rec.default_unit.trim().length > 0) {
    config.default_unit = rec.default_unit.trim().toUpperCase();
    hasField = true;
  }
  return hasField ? config : null;
}

function toActiveTaxonomyBasalNodes(
  docs: ReadonlyArray<Record<string, unknown> & { id: string }>,
): ActiveTaxonomyBasalNode[] {
  const nodes: ActiveTaxonomyBasalNode[] = [];
  for (const doc of docs) {
    if (doc.active === false) continue;
    const ptk = (readStringField(doc, ['product_type_key']) || doc.id || '').trim().toLowerCase();
    if (!ptk || !isValidCanonicalProductTypeKey(ptk)) continue;
    const generic = readStringField(doc, ['produto_generico', 'product_type_label']) || ptk;
    const label = readStringField(doc, ['product_type_label', 'produto_generico']) || generic;
    const macro = readStringField(doc, ['categoria_macro']) || 'Despensa e mercearia';
    const sub = readStringField(doc, ['subcategoria']);
    const room = readStringField(doc, ['onde_guardamos_efetivo', 'onde_guardamos']) || 'Despensa/Armário';
    const defaultDays = sanitizeDefaultBasalDays(doc.default_basal_days) ?? 14;
    nodes.push({
      product_type_key: ptk,
      produto_generico: generic,
      product_type_label: label,
      categoria_macro: macro,
      subcategoria: sub,
      onde_guardamos_efetivo: room,
      default_basal_days: defaultDays,
      active: true,
      basal_config: extractTaxonomyBasalConfig(doc.basal_config),
      ...(doc.functional_family !== undefined
        ? {
            functional_family:
              typeof doc.functional_family === 'string' && doc.functional_family.trim().length > 0
                ? doc.functional_family.trim().toLowerCase()
                : null,
          }
        : {}),
    });
  }
  return nodes;
}

function toPersistedBasalCartItems(
  items: ReadonlyArray<CanonicalBasalCartResponseItem>,
): Array<Record<string, unknown>> {
  return items.map((item) => ({
    doc_id: item.doc_id,
    metric_doc_id: item.doc_id,
    product_type_key: item.product_type_key,
    produto_generico: item.produto_generico,
    product_type_label: item.product_type_label,
    categoria_macro: item.categoria_macro,
    subcategoria: item.subcategoria,
    onde_guardamos_efetivo: item.onde_guardamos_efetivo,
    onde_guardamos: item.onde_guardamos_efetivo,
    adjustedCycleDays: item.estimated_cycle_days,
    cicloEstimadoDias: item.estimated_cycle_days,
    estimated_cycle_days: item.estimated_cycle_days,
    basal_cycle_days: item.basal_cycle_days,
    dose: item.dose,
    quantidadeSugerida: item.dose,
    unit: item.unit,
    dietary_preference_tags: item.dietary_preference_tags,
    strict_medical_tags: item.strict_medical_tags,
    member_scope: item.member_scope,
    affected_members_count: item.affected_members_count,
    total_household_humans: item.total_household_humans,
    priority_tier: item.priority_tier,
    pof_block: item.pof_block,
    justificativa_perfil: item.justificativa_perfil,
    brand_price_preference: item.brand_price_preference,
    finalScore: item.final_score,
    ruler_rating: item.ruler_rating,
  }));
}

function toResponseBasalItemsFromLegacyProfile(
  profile: ParsedHouseholdBasalProfileV6,
): CanonicalBasalCartResponseItem[] {
  const comp = profile.summary.composition;
  const totalHumans =
    profile.summary.total_humans ??
    Math.max(1, comp.adultsTotal + comp.children + comp.babies);
  return profile.basalCartItems.map((item: BasalCartItemNormalized) => ({
    doc_id: item.metric_doc_id ?? sanitizeFirestoreDocId(item.product_type_key),
    product_type_key: item.product_type_key,
    produto_generico: item.produto_generico,
    product_type_label: item.product_type_label,
    categoria_macro: item.categoria_macro,
    subcategoria: item.subcategoria,
    onde_guardamos_efetivo: item.onde_guardamos_efetivo,
    dose: item.dose,
    unit: item.unit,
    estimated_cycle_days: item.adjusted_cycle_days,
    basal_cycle_days: item.adjusted_cycle_days,
    dietary_preference_tags: item.dietary_preference_tags ?? [],
    strict_medical_tags: item.strict_medical_tags ?? [],
    member_scope: item.member_scope ?? 'full_household',
    affected_members_count: item.affected_members_count ?? totalHumans,
    total_household_humans: item.total_household_humans ?? totalHumans,
    priority_tier: item.priority_tier ?? 'core_universal',
    pof_block: item.pof_block ?? null,
    justificativa_perfil:
      item.justificativa_perfil ?? 'Item salvo no Perfil Basal v6 da residência.',
    brand_price_preference: profile.summary.brand_price_preference ?? null,
    final_score: item.final_score ?? 75,
    ruler_rating: null,
  }));
}

function normalizeDietaryInputsForMergedAnswers(
  body: z.infer<typeof OnboardingCompleteBodySchema>,
): {
  hasUnifiedAnswersPayload: boolean;
  mergedAnswers: Record<string, unknown>;
} {
  const topLifestyle = body.lifestylePreferences ?? body.lifestyle_preferences;
  const topMedical =
    body.medicalRestrictions ??
    body.medical_restrictions ??
    body.memberRestrictions ??
    body.member_restrictions;

  const hasUnifiedAnswersPayload =
    Boolean(body.answers && Object.keys(body.answers).length > 0) ||
    Boolean(topLifestyle && topLifestyle.length > 0) ||
    Boolean(topMedical && topMedical.length > 0);

  const mergedAnswers: Record<string, unknown> = body.answers ? { ...body.answers } : {};

  if (topLifestyle && topLifestyle.length > 0) {
    const normalized = topLifestyle
      .map((code) => normalizeDietaryPreferenceCode(code))
      .filter((code): code is DietaryPreferenceCode => code !== null);
    mergedAnswers.lifestylePreferences = normalized;
  }

  if (topMedical && topMedical.length > 0) {
    const normalized: MedicalRestrictionEntry[] = [];
    for (const entry of topMedical) {
      const code = normalizeStrictMedicalRestrictionCode(
        entry.code ?? entry.restriction ?? entry.type ?? '',
      );
      const count =
        entry.affectedCount ??
        entry.affected_count ??
        entry.count ??
        entry.moradoresAfetados ??
        entry.membersAffected ??
        0;
      if (code && count > 0) {
        normalized.push({ code, affectedCount: count });
      }
    }
    mergedAnswers.medicalRestrictions = normalized;
  }

  return { hasUnifiedAnswersPayload, mergedAnswers };
}

/**
 * Rota Zero-Touch & Fonte Única da Verdade pós-onboarding do Recompra Mobile:
 * - `POST /api/users/onboarding-complete`
 *
 * Segurança:
 * - Autenticada estritamente por Firebase ID Token (`Authorization: Bearer <idToken>`) do próprio usuário;
 * - Usa exclusivamente o `uid` verificado do token (nunca confia em `uid` enviado no body);
 * - Valida estritamente limites numéricos, réguas (0..3) e códigos dietéticos/médicos com Zod;
 * - Não exige RBAC `super_admin` (endpoint self-service do usuário logado).
 *
 * Fluxo Unificado (quando `answers` / preferências / restrições médicas são enviados no body):
 * 1. Gera a cesta Basal V6 canônica no `recompra-core` sobre a `product_taxonomy` ativa
 *    (com separação `DIETARY_PREFERENCE` vs `STRICT_MEDICAL_RESTRICTION` e Coexistência por Morador);
 * 2. Persiste `users/{uid}/household_profile/current` e resumo leve em `users/{uid}`;
 * 3. Executa imediatamente `executeRecalculateUser(uid)` para popular `users/{uid}/metricas_previsoes`;
 * 4. Atualiza `users/{uid}.tier_profile` e dispara envio idempotente/não-bloqueante do e-mail `basal_created`;
 * 5. Retorna `200 OK` com a cesta Basal V6 pronta (`basal_cart_items`), cotas elásticas por cômodo,
 *    resumo de coexistência médica e contadores de previsão.
 *
 * Retrocompatibilidade:
 * - Quando o body estiver vazio (clientes Mobile antigos), preserva o fluxo anterior lendo
 *   `users/{uid}/household_profile/current` já gravado e recalculando `metricas_previsoes`.
 */
export function createUserOnboardingRouter(deps?: UserOnboardingRoutesDeps): Router {
  const router = express.Router();
  const verifyFirebaseIdToken = deps?.verifyFirebaseIdToken ?? defaultVerifyFirebaseIdToken;
  const sendWelcomeEmail = deps?.sendWelcomeEmail ?? sendWelcomeSummaryEmailIfNeeded;
  const useLegacyWelcomeEmailPath = Boolean(deps?.sendWelcomeEmail || deps?.welcomeEmailDeps);
  const nowFn = deps?.nowFn ?? (() => new Date());
  const emailTimeoutMs =
    typeof deps?.emailTimeoutMs === 'number' &&
    Number.isFinite(deps.emailTimeoutMs) &&
    deps.emailTimeoutMs > 0
      ? Math.trunc(deps.emailTimeoutMs)
      : DEFAULT_WELCOME_EMAIL_TIMEOUT_MS;

  router.options('/onboarding-complete', (req: Request, res: Response) => {
    applyIngestPurchaseCorsHeaders(req, res, deps?.allowedOrigins);
    res.status(204).end();
  });

  router.post('/onboarding-complete', async (req: Request, res: Response) => {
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

    // Validação estrita de payload (aceita body vazio para retrocompatibilidade)
    const rawBody = req.body === undefined || req.body === null ? {} : req.body;
    if (typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'O corpo da requisição deve ser um objeto JSON válido.',
        },
      });
      return;
    }

    const parsedBody = OnboardingCompleteBodySchema.safeParse(rawBody);
    if (!parsedBody.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsedBody.error.issues[0]?.message ??
            'Respostas do onboarding inválidas.',
          details: parsedBody.error.issues.map((issue) => ({
            path: issue.path.join('.') || 'body',
            message: issue.message,
          })),
        },
      });
      return;
    }

    // Estritamente o uid do token verificado — jamais confiar em uid do body
    const uid = verifiedUser.uid.trim();
    const nowIso = nowFn().toISOString();
    const store = deps?.recalculateStore ?? new FirestoreRecalculateUserStore();

    const { hasUnifiedAnswersPayload, mergedAnswers } = normalizeDietaryInputsForMergedAnswers(
      parsedBody.data,
    );

    let unifiedGeneration: UnifiedBasalV6GenerationResult | null = null;
    let legacyProfileForResponse: ParsedHouseholdBasalProfileV6 | null = null;

    if (hasUnifiedAnswersPayload) {
      try {
        const onboardingVersion =
          parsedBody.data.onboardingVersion ?? parsedBody.data.onboarding_version ?? 'v6';

        const parsedProfile = parseHouseholdBasalProfile({
          onboardingVersion,
          completedAt: nowIso,
          answers: mergedAnswers,
        });

        if (!parsedProfile) {
          res.status(400).json({
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Não foi possível interpretar o perfil domiciliar enviado.',
            },
          });
          return;
        }

        const rawTaxonomyDocs = deps?.listProductTaxonomy
          ? await deps.listProductTaxonomy()
          : typeof store.listProductTaxonomy === 'function'
            ? await store.listProductTaxonomy()
            : [];

        const activeTaxonomyNodes = toActiveTaxonomyBasalNodes(rawTaxonomyDocs);

        unifiedGeneration = generateCanonicalBasalV6ForProfile({
          profile: parsedProfile,
          activeTaxonomyNodes,
        });

        const persistedBasalCartItems = toPersistedBasalCartItems(
          unifiedGeneration.basal_cart_items,
        );

        const profileDoc: Record<string, unknown> = {
          uid,
          onboardingVersion: unifiedGeneration.onboarding_version,
          completedAt: nowIso,
          updatedAt: nowIso,
          computedBy: 'recompra_core',
          answers: mergedAnswers,
          householdArchetype: unifiedGeneration.household_archetype,
          totalHumans: unifiedGeneration.total_humans,
          effectivePersons: unifiedGeneration.effective_persons,
          houseTripHorizonDays: unifiedGeneration.house_trip_horizon_days,
          brandPricePreference: unifiedGeneration.brand_price_preference,
          lifestylePreferences: unifiedGeneration.lifestyle_preferences,
          medicalRestrictions: unifiedGeneration.medical_restrictions,
          elasticQuotas: unifiedGeneration.elastic_quotas,
          coexistenceSummary: unifiedGeneration.coexistence_summary,
          zeroBlockedDimensions: unifiedGeneration.zero_blocked_dimensions,
          totalItens: persistedBasalCartItems.length,
          basalCartItems: persistedBasalCartItems,
        };

        const userSummaryPatch: Record<string, unknown> = {
          onboarding_completed: true,
          onboarding_version: unifiedGeneration.onboarding_version,
          onboarding_completed_at: nowIso,
          household_profile_summary: {
            household_archetype: unifiedGeneration.household_archetype,
            total_humans: unifiedGeneration.total_humans,
            effective_persons: unifiedGeneration.effective_persons,
            house_trip_horizon_days: unifiedGeneration.house_trip_horizon_days,
            lifestyle_preferences: unifiedGeneration.lifestyle_preferences,
            medical_restrictions: unifiedGeneration.medical_restrictions,
            brand_price_preference: unifiedGeneration.brand_price_preference,
            total_itens: persistedBasalCartItems.length,
            updated_at: nowIso,
          },
        };

        if (typeof store.saveUserHouseholdProfile === 'function') {
          await store.saveUserHouseholdProfile(uid, profileDoc, userSummaryPatch);
        }
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'ONBOARDING_BASAL_GENERATION_FAILED',
            message:
              err instanceof Error && err.message.trim().length > 0
                ? err.message.trim()
                : 'Não foi possível gerar e salvar o perfil basal da casa.',
          },
        });
        return;
      }
    }

    let recalcSummary: RecalculateUserSummary;
    try {
      if (deps?.recalculateUser) {
        recalcSummary = await deps.recalculateUser({ uid, reference_date: nowIso });
      } else {
        recalcSummary = await executeRecalculateUser({ uid, reference_date: nowIso }, store);
      }
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'ONBOARDING_RECALCULATE_FAILED',
          message:
            err instanceof Error && err.message.trim().length > 0
              ? err.message.trim()
              : 'Não foi possível calcular as previsões iniciais da casa.',
        },
      });
      return;
    }

    // Modo retrocompatível (body vazio): lê perfil existente se disponível para enriquecer a resposta
    if (!unifiedGeneration && typeof store.getUserHouseholdProfile === 'function') {
      try {
        const existingRaw = await store.getUserHouseholdProfile(uid);
        legacyProfileForResponse = parseHouseholdBasalProfile(existingRaw);
      } catch {
        legacyProfileForResponse = null;
      }
    }

    const fallbackPredictionsCount = Math.max(
      recalcSummary.basal_metrics_initialized ?? 0,
      recalcSummary.product_groups_recalculated,
    );

    // Atualiza tier_profile (promove para Nível 2 Casa Configurada quando Basal salvo) de forma não-bloqueante
    let tierProfile: UserTierProfile | null = null;
    if (deps?.tierStore || (!deps?.recalculateUser && !deps?.recalculateStore)) {
      try {
        const evaluatedTier = await refreshAndPersistUserTier(
          {
            uid,
            fallbackEmail: verifiedUser.email ?? null,
          },
          { store: deps?.tierStore, nowFn },
        );
        tierProfile = evaluatedTier.tier_profile;
      } catch {
        // Não bloqueia o fluxo de onboarding
      }
    }

    // Disparo idempotente e não-bloqueante do e-mail "Resumo da Casa" (etapa basal_created) via nf.recompra@gmail.com
    let welcomeEmailStatus: WelcomeEmailStatus | LifecycleEmailDispatchStatus =
      'failed_non_blocking';
    let welcomeEmailSentAt: string | null = null;
    let predictionsCount = fallbackPredictionsCount;

    const emailPromise: Promise<{
      status: WelcomeEmailStatus | LifecycleEmailDispatchStatus;
      sent_at: string | null;
      active_predictions_count: number;
    }> = useLegacyWelcomeEmailPath
      ? Promise.resolve()
          .then(() =>
            sendWelcomeEmail(
              {
                uid,
                recipientEmail: verifiedUser.email ?? null,
                recipientName: verifiedUser.name ?? null,
                fallbackPredictionsCount,
              },
              deps?.welcomeEmailDeps,
            ),
          )
          .catch(
            (): SendWelcomeSummaryEmailResult => ({
              status: 'failed_non_blocking',
              sent_at: null,
              recipient_email: verifiedUser.email ?? null,
              active_predictions_count: fallbackPredictionsCount,
              room_breakdown: [],
            }),
          )
      : Promise.resolve()
          .then(() =>
            triggerLifecycleEmailIfNeeded(
              {
                uid,
                stageKey: 'basal_created',
                recipientEmail: verifiedUser.email ?? null,
                recipientName: verifiedUser.name ?? null,
                variables: {
                  total_itens_basais: fallbackPredictionsCount,
                },
              },
              {
                ...(deps?.lifecycleEmailDeps ?? {}),
                nowFn: deps?.lifecycleEmailDeps?.nowFn ?? nowFn,
              },
            ),
          )
          .then((result) => ({
            status: result.status,
            sent_at: result.sent_at,
            active_predictions_count: fallbackPredictionsCount,
          }))
          .catch(() => ({
            status: 'failed_non_blocking' as const,
            sent_at: null,
            active_predictions_count: fallbackPredictionsCount,
          }));

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutSentinel = Symbol('welcome_email_timeout');

    try {
      const raceResult = await Promise.race([
        emailPromise,
        new Promise<typeof timeoutSentinel>((resolve) => {
          timeoutHandle = setTimeout(() => resolve(timeoutSentinel), emailTimeoutMs);
        }),
      ]);

      if (raceResult === timeoutSentinel) {
        welcomeEmailStatus = 'queued_background';
        // Garante que nenhuma rejeição escape após responder ao cliente
        void emailPromise.catch(() => {});
      } else {
        welcomeEmailStatus = raceResult.status;
        welcomeEmailSentAt = raceResult.sent_at;
        predictionsCount =
          raceResult.active_predictions_count > 0
            ? raceResult.active_predictions_count
            : fallbackPredictionsCount;
      }
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }

    const legacyResponseEnrichment = legacyProfileForResponse
      ? (() => {
          const comp = legacyProfileForResponse.summary.composition;
          const totalHumans =
            legacyProfileForResponse.summary.total_humans ??
            Math.max(1, comp.adultsTotal + comp.children + comp.babies);
          const effectivePersons = Number(
            Math.max(1, comp.adultsTotal + comp.children * 0.65 + comp.babies * 0.35).toFixed(2),
          );
          return {
            onboarding_version: legacyProfileForResponse.summary.onboarding_version,
            household_archetype: classifyHouseholdCompositionArchetype(comp),
            total_humans: totalHumans,
            effective_persons: effectivePersons,
            elastic_quotas: computeElasticRoomQuotasV6(legacyProfileForResponse),
            lifestyle_preferences: legacyProfileForResponse.summary.lifestyle_preferences,
            medical_restrictions: legacyProfileForResponse.summary.medical_restrictions,
            brand_price_preference: legacyProfileForResponse.summary.brand_price_preference ?? null,
            zero_blocked_dimensions: legacyProfileForResponse.summary.zero_blocked_dimensions,
            basal_cart_items: toResponseBasalItemsFromLegacyProfile(legacyProfileForResponse),
          };
        })()
      : {};

    res.status(200).json({
      ok: true,
      uid,
      predictions_count: predictionsCount,
      basal_metrics_initialized: recalcSummary.basal_metrics_initialized,
      house_trip_horizon_days:
        unifiedGeneration?.house_trip_horizon_days ?? recalcSummary.house_trip_horizon_days,
      welcome_email_status: welcomeEmailStatus,
      ...(welcomeEmailSentAt ? { welcome_summary_email_sent_at: welcomeEmailSentAt } : {}),
      ...(tierProfile ? { tier_profile: tierProfile } : {}),
      ...(unifiedGeneration
        ? {
            computed_by: 'recompra_core',
            onboarding_version: unifiedGeneration.onboarding_version,
            household_archetype: unifiedGeneration.household_archetype,
            total_humans: unifiedGeneration.total_humans,
            effective_persons: unifiedGeneration.effective_persons,
            elastic_quotas: unifiedGeneration.elastic_quotas,
            lifestyle_preferences: unifiedGeneration.lifestyle_preferences,
            medical_restrictions: unifiedGeneration.medical_restrictions,
            brand_price_preference: unifiedGeneration.brand_price_preference,
            zero_blocked_dimensions: unifiedGeneration.zero_blocked_dimensions,
            coexistence_summary: unifiedGeneration.coexistence_summary,
            basal_cart_items: unifiedGeneration.basal_cart_items,
          }
        : legacyResponseEnrichment),
    });
  });

  return router;
}
