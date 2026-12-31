import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { parseTimestampToIso } from './householdBasalProfileService.ts';

export const USER_TIER_MATRIX_COLLECTION = 'config';
export const USER_TIER_MATRIX_DOC_ID = 'user_tier_matrix';

export type TierLevelNumber = 1 | 2 | 3 | 4 | 5 | 6;

export type TierLevelKey =
  | 'level_1_explorer'
  | 'level_2_configured'
  | 'level_3_first_cart'
  | 'level_4_active_home'
  | 'level_5_smart_home'
  | 'level_6_premium';

export type TierFeatureKey =
  | 'manual_list_paste'
  | 'interests_discovery'
  | 'quote_4_stores'
  | 'whatsapp_export'
  | 'import_nf'
  | 'basal_list_rooms'
  | 'one_click_list'
  | 'search_similar'
  | 'split_cart_comparison'
  | 'purchase_history_analytics'
  | 'personal_catalog_brands'
  | 'smart_pantry_forecast'
  | 'ai_consultant';

export type MonthlyActivityStatus = 'active_free' | 'grace' | 'inactive_30d';

export interface TierLevelDefinition {
  level: TierLevelNumber;
  level_key: TierLevelKey;
  level_name: string;
  milestone_description: string;
}

export interface TierFeatureConfig {
  key: TierFeatureKey;
  label: string;
  description: string;
  min_level: TierLevelNumber;
  globally_enabled: boolean;
}

export interface UserTierMatrixConfig {
  version: number;
  open_test_mode: boolean;
  enforce_monthly_nf_rule: boolean;
  monthly_nf_required_count: number;
  monthly_grace_days: number;
  levels: TierLevelDefinition[];
  features: Record<TierFeatureKey, TierFeatureConfig>;
  updated_at: string | null;
  updated_by: string | null;
}

export interface UserTierProfile {
  level: TierLevelNumber;
  level_key: TierLevelKey;
  level_name: string;
  assigned_by: 'auto' | 'super_admin';
  manual_level_override: boolean;
  next_level_hint: string | null;
  last_nf_imported_at: string | null;
  nf_count_last_30d: number;
  monthly_activity_status: MonthlyActivityStatus;
  updated_at?: string;
}

export interface EvaluatedFeatureAccess {
  key: TierFeatureKey;
  label: string;
  min_level: TierLevelNumber;
  globally_enabled: boolean;
  unlocked_by_tier: boolean;
  rbac_bypass: boolean;
  open_test_bypass: boolean;
  enabled: boolean;
}

export interface EvaluatedUserTierResponse {
  uid: string;
  tier_profile: UserTierProfile;
  auto_computed_level: TierLevelNumber;
  rbac_role: string | null;
  rbac_full_access_bypass: boolean;
  open_test_mode: boolean;
  enforce_monthly_nf_rule: boolean;
  milestones: {
    first_login_at: string | null;
    has_household_profile: boolean;
    first_cart_compared_at: string | null;
    purchases_count: number;
  };
  features: Record<TierFeatureKey, EvaluatedFeatureAccess>;
}

export interface UserTierSnapshot {
  uid: string;
  userDoc: Record<string, unknown> | null;
  hasHouseholdProfile: boolean;
  purchasesCount: number;
  lastNfImportedAt: string | null;
  nfCountLast30d: number;
  hasFirstCartCompared: boolean;
  firstCartComparedAt: string | null;
  rbacRole: string | null;
}

export interface UserTierStore {
  getTierMatrix(): Promise<UserTierMatrixConfig>;
  saveTierMatrix(
    matrix: UserTierMatrixConfig,
    actorEmail: string,
    nowIso: string,
  ): Promise<UserTierMatrixConfig>;
  getUserTierSnapshot(uid: string, fallbackEmail?: string | null): Promise<UserTierSnapshot>;
  saveUserTierProfile(
    uid: string,
    tierProfile: UserTierProfile,
    extraUserPatch?: Record<string, unknown>,
  ): Promise<void>;
}

export const TIER_LEVEL_DEFINITIONS: ReadonlyArray<TierLevelDefinition> = [
  {
    level: 1,
    level_key: 'level_1_explorer',
    level_name: 'Explorador',
    milestone_description: '1º Login realizado no aplicativo.',
  },
  {
    level: 2,
    level_key: 'level_2_configured',
    level_name: 'Casa Configurada',
    milestone_description: 'Diagnóstico Basal V6 salvo.',
  },
  {
    level: 3,
    level_key: 'level_3_first_cart',
    level_name: '1ª Cotação',
    milestone_description: '1º Carrinho montado e cotado nas redes.',
  },
  {
    level: 4,
    level_key: 'level_4_active_home',
    level_name: 'Casa Ativa',
    milestone_description: '1+ Nota Fiscal importada.',
  },
  {
    level: 5,
    level_key: 'level_5_smart_home',
    level_name: 'Casa Inteligente',
    milestone_description: '3+ Notas Fiscais importadas.',
  },
  {
    level: 6,
    level_key: 'level_6_premium',
    level_name: 'Premium',
    milestone_description: 'Assinatura ou promoção manual pelo Core.',
  },
];

export const TIER_LEVEL_BY_NUMBER = new Map<TierLevelNumber, TierLevelDefinition>(
  TIER_LEVEL_DEFINITIONS.map((def) => [def.level, def]),
);

export const TIER_FEATURE_KEYS: ReadonlyArray<TierFeatureKey> = [
  'manual_list_paste',
  'interests_discovery',
  'quote_4_stores',
  'whatsapp_export',
  'import_nf',
  'basal_list_rooms',
  'one_click_list',
  'search_similar',
  'split_cart_comparison',
  'purchase_history_analytics',
  'personal_catalog_brands',
  'smart_pantry_forecast',
  'ai_consultant',
];

const DEFAULT_FEATURE_LIST: ReadonlyArray<TierFeatureConfig> = [
  {
    key: 'manual_list_paste',
    label: 'Colar Lista Manual',
    description: 'Colar lista em texto livre para montar o carrinho rapidamente.',
    min_level: 1,
    globally_enabled: true,
  },
  {
    key: 'interests_discovery',
    label: 'Interesses & Descobertas',
    description: 'Explorar novidades e sugestões semanais por interesses da casa.',
    min_level: 1,
    globally_enabled: true,
  },
  {
    key: 'quote_4_stores',
    label: 'Cotação nas 4 Redes',
    description: 'Comparar preços do carrinho entre as 4 redes de supermercado.',
    min_level: 1,
    globally_enabled: true,
  },
  {
    key: 'whatsapp_export',
    label: 'Enviar Lista no WhatsApp',
    description: 'Exportar a lista de compras formatada direto para o WhatsApp.',
    min_level: 1,
    globally_enabled: true,
  },
  {
    key: 'import_nf',
    label: 'Importar Nota Fiscal',
    description: 'Importar cupons via QR Code, e-mail nf.recompra@gmail.com ou Gmail.',
    min_level: 1,
    globally_enabled: true,
  },
  {
    key: 'basal_list_rooms',
    label: 'Lista Basal por Cômodos',
    description: 'Visualizar estoque estimado inicial organizado por cômodos da casa.',
    min_level: 2,
    globally_enabled: true,
  },
  {
    key: 'one_click_list',
    label: 'Lista em 1 Clique',
    description: 'Montar carrinho instantâneo a partir dos itens essenciais da casa.',
    min_level: 2,
    globally_enabled: true,
  },
  {
    key: 'search_similar',
    label: 'Buscar Similar',
    description: 'Trocar itens por similares disponíveis com melhor preço na cotação.',
    min_level: 2,
    globally_enabled: true,
  },
  {
    key: 'split_cart_comparison',
    label: 'Comparar 1 Mercado vs. Dividir',
    description: 'Comparar economia entre comprar tudo em 1 mercado ou dividir a compra.',
    min_level: 3,
    globally_enabled: true,
  },
  {
    key: 'purchase_history_analytics',
    label: 'Histórico & Análise de Gastos',
    description: 'Acompanhar notas importadas, evolução de gastos e preços pagos.',
    min_level: 4,
    globally_enabled: true,
  },
  {
    key: 'personal_catalog_brands',
    label: 'Produtos & Marcas da Casa',
    description: 'Catálogo pessoal com as marcas preferidas aprendidas das suas notas.',
    min_level: 4,
    globally_enabled: true,
  },
  {
    key: 'smart_pantry_forecast',
    label: 'Previsão Inteligente da Despensa',
    description: 'Previsão probabilística de recompra calibrada por 3+ notas reais.',
    min_level: 5,
    globally_enabled: true,
  },
  {
    key: 'ai_consultant',
    label: 'Consultor IA',
    description: 'Assistente avançado de compras (desativado globalmente por padrão).',
    min_level: 6,
    globally_enabled: false,
  },
];

export function clampTierLevel(raw: unknown, fallback: TierLevelNumber = 1): TierLevelNumber {
  const num = Number(raw);
  if (Number.isFinite(num)) {
    const intVal = Math.trunc(num);
    if (intVal >= 1 && intVal <= 6) {
      return intVal as TierLevelNumber;
    }
  }
  return fallback;
}

export function isPrivilegedRbacRole(role: string | null | undefined): boolean {
  if (!role || typeof role !== 'string') return false;
  const normalized = role.trim().toLowerCase();
  return (
    normalized === 'super_admin' ||
    normalized === 'curator' ||
    normalized === 'curador'
  );
}

export function buildDefaultUserTierMatrix(): UserTierMatrixConfig {
  const features = {} as Record<TierFeatureKey, TierFeatureConfig>;
  for (const def of DEFAULT_FEATURE_LIST) {
    features[def.key] = { ...def };
  }
  return {
    version: 1,
    open_test_mode: true,
    enforce_monthly_nf_rule: false,
    monthly_nf_required_count: 1,
    monthly_grace_days: 7,
    levels: TIER_LEVEL_DEFINITIONS.map((l) => ({ ...l })),
    features,
    updated_at: null,
    updated_by: null,
  };
}

export function normalizeUserTierMatrix(raw: unknown): UserTierMatrixConfig {
  const defaults = buildDefaultUserTierMatrix();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  const rawFeatures =
    obj.features && typeof obj.features === 'object' && !Array.isArray(obj.features)
      ? (obj.features as Record<string, unknown>)
      : {};

  const normalizedFeatures = {} as Record<TierFeatureKey, TierFeatureConfig>;
  for (const def of DEFAULT_FEATURE_LIST) {
    const incoming = rawFeatures[def.key];
    if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
      const incObj = incoming as Record<string, unknown>;
      normalizedFeatures[def.key] = {
        key: def.key,
        label:
          typeof incObj.label === 'string' && incObj.label.trim().length > 0
            ? incObj.label.trim()
            : def.label,
        description:
          typeof incObj.description === 'string' && incObj.description.trim().length > 0
            ? incObj.description.trim()
            : def.description,
        min_level: clampTierLevel(incObj.min_level, def.min_level),
        globally_enabled:
          typeof incObj.globally_enabled === 'boolean'
            ? incObj.globally_enabled
            : def.globally_enabled,
      };
    } else {
      normalizedFeatures[def.key] = { ...def };
    }
  }

  return {
    version: typeof obj.version === 'number' && Number.isFinite(obj.version) ? Math.trunc(obj.version) : 1,
    open_test_mode:
      typeof obj.open_test_mode === 'boolean' ? obj.open_test_mode : defaults.open_test_mode,
    enforce_monthly_nf_rule:
      typeof obj.enforce_monthly_nf_rule === 'boolean'
        ? obj.enforce_monthly_nf_rule
        : defaults.enforce_monthly_nf_rule,
    monthly_nf_required_count:
      typeof obj.monthly_nf_required_count === 'number' &&
      Number.isFinite(obj.monthly_nf_required_count) &&
      obj.monthly_nf_required_count >= 1
        ? Math.min(10, Math.trunc(obj.monthly_nf_required_count))
        : defaults.monthly_nf_required_count,
    monthly_grace_days:
      typeof obj.monthly_grace_days === 'number' &&
      Number.isFinite(obj.monthly_grace_days) &&
      obj.monthly_grace_days >= 0
        ? Math.min(30, Math.trunc(obj.monthly_grace_days))
        : defaults.monthly_grace_days,
    levels: TIER_LEVEL_DEFINITIONS.map((l) => ({ ...l })),
    features: normalizedFeatures,
    updated_at: typeof obj.updated_at === 'string' ? obj.updated_at : null,
    updated_by: typeof obj.updated_by === 'string' ? obj.updated_by : null,
  };
}

export function computeNextLevelHint(params: {
  level: TierLevelNumber;
  purchasesCount: number;
}): string | null {
  switch (params.level) {
    case 1:
      return 'Complete o Diagnóstico Basal da sua casa para avançar ao Nível 2 (Casa Configurada).';
    case 2:
      return 'Monte e cote seu 1º carrinho nas 4 redes para avançar ao Nível 3 (1ª Cotação).';
    case 3:
      return 'Importe sua 1ª Nota Fiscal para avançar ao Nível 4 (Casa Ativa) e liberar Histórico e Catálogo Pessoal.';
    case 4: {
      const remaining = Math.max(1, 3 - params.purchasesCount);
      return `Importe mais ${remaining} ${remaining === 1 ? 'Nota Fiscal' : 'Notas Fiscais'} para alcançar o Nível 5 (Casa Inteligente) e liberar a Previsão Inteligente.`;
    }
    case 5:
      return 'Você já alcançou o nível máximo gratuito por uso (Casa Inteligente). Mantenha 1 NF/mês para preservar todos os benefícios.';
    case 6:
      return null;
  }
}

export function computeMonthlyActivityStatus(params: {
  nfCountLast30d: number;
  lastNfImportedAt: string | null;
  accountCreatedOrFirstLoginAt: string | null;
  requiredMonthlyNfs: number;
  graceDays: number;
  now: Date;
}): MonthlyActivityStatus {
  if (params.nfCountLast30d >= Math.max(1, params.requiredMonthlyNfs)) {
    return 'active_free';
  }
  const nowMs = params.now.getTime();
  const dayMs = 24 * 60 * 60 * 1000;

  if (params.lastNfImportedAt) {
    const lastMs = Date.parse(params.lastNfImportedAt);
    if (Number.isFinite(lastMs)) {
      const elapsedDays = (nowMs - lastMs) / dayMs;
      if (elapsedDays <= 30) return 'active_free';
      if (elapsedDays <= 30 + Math.max(0, params.graceDays)) return 'grace';
      return 'inactive_30d';
    }
  }

  if (params.accountCreatedOrFirstLoginAt) {
    const startMs = Date.parse(params.accountCreatedOrFirstLoginAt);
    if (Number.isFinite(startMs)) {
      const accountAgeDays = (nowMs - startMs) / dayMs;
      if (accountAgeDays <= 30 + Math.max(0, params.graceDays)) {
        return 'grace';
      }
      return 'inactive_30d';
    }
  }

  return 'grace';
}

export function evaluateUserTier(params: {
  snapshot: UserTierSnapshot;
  matrix: UserTierMatrixConfig;
  now?: Date;
}): EvaluatedUserTierResponse {
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const { snapshot, matrix } = params;
  const userDoc = snapshot.userDoc ?? {};

  const firstLoginAt =
    parseTimestampToIso(
      userDoc.first_login_at ?? userDoc.firstLoginAt ?? userDoc.created_at ?? userDoc.createdAt,
    ) ?? null;

  const existingTierRaw =
    userDoc.tier_profile &&
    typeof userDoc.tier_profile === 'object' &&
    !Array.isArray(userDoc.tier_profile)
      ? (userDoc.tier_profile as Record<string, unknown>)
      : null;

  const hasManualOverride = existingTierRaw?.manual_level_override === true;
  const manualLevel = hasManualOverride
    ? clampTierLevel(existingTierRaw?.level, 1)
    : null;

  // Cálculo automático estritamente pelos marcos reais (Níveis 1 a 5)
  let autoLevel: TierLevelNumber = 1;
  if (snapshot.purchasesCount >= 3) {
    autoLevel = 5;
  } else if (snapshot.purchasesCount >= 1) {
    autoLevel = 4;
  } else if (snapshot.hasFirstCartCompared) {
    autoLevel = 3;
  } else if (snapshot.hasHouseholdProfile) {
    autoLevel = 2;
  } else {
    autoLevel = 1;
  }

  // Override manual do super_admin: nunca rebaixa o usuário pela regra automática
  const effectiveLevel: TierLevelNumber =
    hasManualOverride && manualLevel !== null ? manualLevel : autoLevel;
  const assignedBy: 'auto' | 'super_admin' = hasManualOverride ? 'super_admin' : 'auto';
  const levelDef = TIER_LEVEL_BY_NUMBER.get(effectiveLevel) ?? TIER_LEVEL_DEFINITIONS[0]!;

  const rbacBypass = isPrivilegedRbacRole(snapshot.rbacRole);
  const monthlyActivityStatus: MonthlyActivityStatus =
    rbacBypass || effectiveLevel === 6
      ? 'active_free'
      : computeMonthlyActivityStatus({
          nfCountLast30d: snapshot.nfCountLast30d,
          lastNfImportedAt: snapshot.lastNfImportedAt,
          accountCreatedOrFirstLoginAt: firstLoginAt,
          requiredMonthlyNfs: matrix.monthly_nf_required_count,
          graceDays: matrix.monthly_grace_days,
          now,
        });

  const tierProfile: UserTierProfile = {
    level: effectiveLevel,
    level_key: levelDef.level_key,
    level_name: levelDef.level_name,
    assigned_by: assignedBy,
    manual_level_override: hasManualOverride,
    next_level_hint: computeNextLevelHint({
      level: effectiveLevel,
      purchasesCount: snapshot.purchasesCount,
    }),
    last_nf_imported_at: snapshot.lastNfImportedAt,
    nf_count_last_30d: snapshot.nfCountLast30d,
    monthly_activity_status: monthlyActivityStatus,
    updated_at: nowIso,
  };

  // Avaliação de acesso por funcionalidade:
  // 1) Se globally_enabled === false -> SEMPRE desativado para todos (inclusive curador/super_admin e open_test_mode).
  // 2) Se curador ou super_admin -> TODAS com globally_enabled === true liberadas.
  // 3) Se open_test_mode === true -> todas com globally_enabled === true liberadas sem bloquear telas.
  // 4) Caso contrário -> liberado se effectiveLevel >= feature.min_level.
  const features = {} as Record<TierFeatureKey, EvaluatedFeatureAccess>;
  for (const key of TIER_FEATURE_KEYS) {
    const cfg = matrix.features[key];
    const unlockedByTier = effectiveLevel >= cfg.min_level;
    let enabled = false;
    let appliedRbacBypass = false;
    let appliedOpenTestBypass = false;

    if (cfg.globally_enabled) {
      if (rbacBypass) {
        enabled = true;
        appliedRbacBypass = !unlockedByTier;
      } else if (matrix.open_test_mode) {
        enabled = true;
        appliedOpenTestBypass = !unlockedByTier;
      } else {
        enabled = unlockedByTier;
      }
    }

    features[key] = {
      key: cfg.key,
      label: cfg.label,
      min_level: cfg.min_level,
      globally_enabled: cfg.globally_enabled,
      unlocked_by_tier: unlockedByTier,
      rbac_bypass: appliedRbacBypass,
      open_test_bypass: appliedOpenTestBypass,
      enabled,
    };
  }

  return {
    uid: snapshot.uid,
    tier_profile: tierProfile,
    auto_computed_level: autoLevel,
    rbac_role: snapshot.rbacRole,
    rbac_full_access_bypass: rbacBypass,
    open_test_mode: matrix.open_test_mode,
    enforce_monthly_nf_rule: matrix.enforce_monthly_nf_rule,
    milestones: {
      first_login_at: firstLoginAt,
      has_household_profile: snapshot.hasHouseholdProfile,
      first_cart_compared_at: snapshot.firstCartComparedAt,
      purchases_count: snapshot.purchasesCount,
    },
    features,
  };
}

function extractPurchaseTimestampIso(doc: Record<string, unknown>): string | null {
  return (
    parseTimestampToIso(
      doc.data_emissao ??
        doc.dataEmissao ??
        doc.data ??
        doc.created_at ??
        doc.createdAt ??
        doc.updated_at ??
        doc.updatedAt,
    ) ?? null
  );
}

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'luiscapuano@gmail.com';
const MATRIX_CACHE_TTL_MS = 30_000;

export class FirestoreUserTierStore implements UserTierStore {
  private readonly db: Firestore;
  private cachedMatrix: { expiresAtMs: number; value: UserTierMatrixConfig } | null = null;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async getTierMatrix(): Promise<UserTierMatrixConfig> {
    const nowMs = Date.now();
    if (this.cachedMatrix && this.cachedMatrix.expiresAtMs > nowMs) {
      return structuredClone(this.cachedMatrix.value);
    }
    const snap = await this.db
      .collection(USER_TIER_MATRIX_COLLECTION)
      .doc(USER_TIER_MATRIX_DOC_ID)
      .get()
      .catch(() => null);
    const normalized = normalizeUserTierMatrix(snap?.exists ? snap.data() : null);
    this.cachedMatrix = { expiresAtMs: nowMs + MATRIX_CACHE_TTL_MS, value: normalized };
    return structuredClone(normalized);
  }

  async saveTierMatrix(
    matrix: UserTierMatrixConfig,
    actorEmail: string,
    nowIso: string,
  ): Promise<UserTierMatrixConfig> {
    const normalized = normalizeUserTierMatrix({
      ...matrix,
      updated_at: nowIso,
      updated_by: actorEmail.trim() || 'super_admin',
    });
    await this.db
      .collection(USER_TIER_MATRIX_COLLECTION)
      .doc(USER_TIER_MATRIX_DOC_ID)
      .set(normalized, { merge: true });
    this.cachedMatrix = {
      expiresAtMs: Date.now() + MATRIX_CACHE_TTL_MS,
      value: normalized,
    };
    return structuredClone(normalized);
  }

  private async resolveRbacRoleByEmail(email: string | null): Promise<string | null> {
    if (!email || !email.trim()) return null;
    const normalizedTarget = email.trim().toLowerCase();
    try {
      const snap = await this.db.collection('admin_users').limit(200).get();
      if (snap.empty) {
        return normalizedTarget === DEFAULT_PRIMARY_ADMIN_EMAIL ? 'super_admin' : null;
      }
      for (const doc of snap.docs) {
        const data = (doc.data() ?? {}) as Record<string, unknown>;
        const docEmail = (
          typeof data.email === 'string' && data.email.trim().length > 0 ? data.email : doc.id
        )
          .trim()
          .toLowerCase();
        if (docEmail === normalizedTarget && data.active !== false) {
          return typeof data.role === 'string' ? data.role.trim().toLowerCase() : null;
        }
      }
      return null;
    } catch {
      return normalizedTarget === DEFAULT_PRIMARY_ADMIN_EMAIL ? 'super_admin' : null;
    }
  }

  async getUserTierSnapshot(
    uid: string,
    fallbackEmail?: string | null,
  ): Promise<UserTierSnapshot> {
    const userRef = this.db.collection('users').doc(uid);
    const [userSnap, profileSnap, comprasSnap, sessionsSnap] = await Promise.all([
      userRef.get().catch(() => null),
      userRef.collection('household_profile').limit(1).get().catch(() => null),
      userRef.collection('compras').limit(300).get().catch(() => null),
      userRef.collection('audit_shopping_sessions').limit(1).get().catch(() => null),
    ]);

    const userDoc =
      userSnap && userSnap.exists
        ? ({ id: userSnap.id, ...(userSnap.data() as Record<string, unknown>) } as Record<
            string,
            unknown
          >)
        : null;

    const embeddedProfile =
      userDoc &&
      ((userDoc.household_profile &&
        typeof userDoc.household_profile === 'object' &&
        Object.keys(userDoc.household_profile as Record<string, unknown>).length > 0) ||
        (userDoc.householdProfile &&
          typeof userDoc.householdProfile === 'object' &&
          Object.keys(userDoc.householdProfile as Record<string, unknown>).length > 0));
    const hasHouseholdProfile = Boolean((profileSnap && !profileSnap.empty) || embeddedProfile);

    const nowMs = Date.now();
    const cutoff30dMs = nowMs - 30 * 24 * 60 * 60 * 1000;
    let purchasesCount = 0;
    let nfCountLast30d = 0;
    let lastNfImportedAt: string | null = null;
    let lastNfMs = 0;

    for (const doc of comprasSnap?.docs ?? []) {
      purchasesCount += 1;
      const data = (doc.data() ?? {}) as Record<string, unknown>;
      const tsIso = extractPurchaseTimestampIso(data);
      if (tsIso) {
        const ms = Date.parse(tsIso);
        if (Number.isFinite(ms)) {
          if (ms >= cutoff30dMs) nfCountLast30d += 1;
          if (ms > lastNfMs) {
            lastNfMs = ms;
            lastNfImportedAt = tsIso;
          }
        }
      }
    }

    const firstCartComparedAt =
      parseTimestampToIso(userDoc?.first_cart_compared_at ?? userDoc?.firstCartComparedAt) ??
      (sessionsSnap && !sessionsSnap.empty
        ? parseTimestampToIso(
            (sessionsSnap.docs[0]?.data() as Record<string, unknown> | undefined)?.createdAt ??
              (sessionsSnap.docs[0]?.data() as Record<string, unknown> | undefined)?.created_at,
          )
        : null);
    const hasFirstCartCompared = Boolean(
      firstCartComparedAt || (sessionsSnap && !sessionsSnap.empty),
    );

    const userEmail =
      (typeof userDoc?.email === 'string' && userDoc.email.trim()) ||
      (typeof userDoc?.userEmail === 'string' && userDoc.userEmail.trim()) ||
      (fallbackEmail ?? '').trim() ||
      null;
    const rbacRole = await this.resolveRbacRoleByEmail(userEmail);

    return {
      uid,
      userDoc,
      hasHouseholdProfile,
      purchasesCount,
      lastNfImportedAt,
      nfCountLast30d,
      hasFirstCartCompared,
      firstCartComparedAt,
      rbacRole,
    };
  }

  async saveUserTierProfile(
    uid: string,
    tierProfile: UserTierProfile,
    extraUserPatch?: Record<string, unknown>,
  ): Promise<void> {
    await this.db
      .collection('users')
      .doc(uid)
      .set(
        {
          ...(extraUserPatch ?? {}),
          tier_profile: tierProfile,
          updated_at: tierProfile.updated_at ?? new Date().toISOString(),
        },
        { merge: true },
      );
  }
}

export class InMemoryUserTierStore implements UserTierStore {
  matrix: UserTierMatrixConfig = buildDefaultUserTierMatrix();
  readonly users = new Map<string, Record<string, unknown>>();
  readonly householdProfileUids = new Set<string>();
  readonly comprasByUser = new Map<string, Array<Record<string, unknown>>>();
  readonly firstCartUids = new Set<string>();
  readonly rbacRolesByEmail = new Map<string, string>();

  constructor(seed?: {
    matrix?: Partial<UserTierMatrixConfig>;
    users?: Record<string, Record<string, unknown>>;
    householdProfileUids?: ReadonlyArray<string>;
    comprasByUser?: Record<string, Array<Record<string, unknown>>>;
    firstCartUids?: ReadonlyArray<string>;
    rbacRolesByEmail?: Record<string, string>;
  }) {
    if (seed?.matrix) {
      this.matrix = normalizeUserTierMatrix(seed.matrix);
    }
    for (const [uid, doc] of Object.entries(seed?.users ?? {})) {
      this.users.set(uid, structuredClone(doc));
    }
    for (const uid of seed?.householdProfileUids ?? []) {
      this.householdProfileUids.add(uid);
    }
    for (const [uid, list] of Object.entries(seed?.comprasByUser ?? {})) {
      this.comprasByUser.set(uid, structuredClone(list));
    }
    for (const uid of seed?.firstCartUids ?? []) {
      this.firstCartUids.add(uid);
    }
    for (const [email, role] of Object.entries(seed?.rbacRolesByEmail ?? {})) {
      this.rbacRolesByEmail.set(email.trim().toLowerCase(), role.trim().toLowerCase());
    }
  }

  async getTierMatrix(): Promise<UserTierMatrixConfig> {
    return structuredClone(this.matrix);
  }

  async saveTierMatrix(
    matrix: UserTierMatrixConfig,
    actorEmail: string,
    nowIso: string,
  ): Promise<UserTierMatrixConfig> {
    this.matrix = normalizeUserTierMatrix({
      ...matrix,
      updated_at: nowIso,
      updated_by: actorEmail,
    });
    return structuredClone(this.matrix);
  }

  async getUserTierSnapshot(
    uid: string,
    fallbackEmail?: string | null,
  ): Promise<UserTierSnapshot> {
    const userDoc = this.users.has(uid) ? structuredClone(this.users.get(uid)!) : null;
    const compras = this.comprasByUser.get(uid) ?? [];
    const nowMs = Date.now();
    const cutoff30dMs = nowMs - 30 * 24 * 60 * 60 * 1000;
    let nfCountLast30d = 0;
    let lastNfImportedAt: string | null = null;
    let lastNfMs = 0;

    for (const doc of compras) {
      const tsIso = extractPurchaseTimestampIso(doc);
      if (tsIso) {
        const ms = Date.parse(tsIso);
        if (Number.isFinite(ms)) {
          if (ms >= cutoff30dMs) nfCountLast30d += 1;
          if (ms > lastNfMs) {
            lastNfMs = ms;
            lastNfImportedAt = tsIso;
          }
        }
      }
    }

    const firstCartComparedAt =
      parseTimestampToIso(userDoc?.first_cart_compared_at ?? userDoc?.firstCartComparedAt) ?? null;
    const email =
      (typeof userDoc?.email === 'string' && userDoc.email.trim()) ||
      (fallbackEmail ?? '').trim() ||
      null;
    const rbacRole = email ? (this.rbacRolesByEmail.get(email.toLowerCase()) ?? null) : null;

    return {
      uid,
      userDoc,
      hasHouseholdProfile: this.householdProfileUids.has(uid),
      purchasesCount: compras.length,
      lastNfImportedAt,
      nfCountLast30d,
      hasFirstCartCompared: Boolean(firstCartComparedAt || this.firstCartUids.has(uid)),
      firstCartComparedAt,
      rbacRole,
    };
  }

  async saveUserTierProfile(
    uid: string,
    tierProfile: UserTierProfile,
    extraUserPatch?: Record<string, unknown>,
  ): Promise<void> {
    const prev = this.users.get(uid) ?? { id: uid };
    this.users.set(uid, {
      ...prev,
      ...(extraUserPatch ?? {}),
      tier_profile: structuredClone(tierProfile),
      updated_at: tierProfile.updated_at ?? new Date().toISOString(),
    });
  }
}

export async function refreshAndPersistUserTier(
  params: {
    uid: string;
    fallbackEmail?: string | null;
    extraUserPatch?: Record<string, unknown>;
  },
  deps?: { store?: UserTierStore; nowFn?: () => Date },
): Promise<EvaluatedUserTierResponse> {
  const store = deps?.store ?? new FirestoreUserTierStore();
  const now = deps?.nowFn ? deps.nowFn() : new Date();
  const [matrix, snapshot] = await Promise.all([
    store.getTierMatrix(),
    store.getUserTierSnapshot(params.uid, params.fallbackEmail),
  ]);

  const effectiveSnapshot: UserTierSnapshot = params.extraUserPatch
    ? {
        ...snapshot,
        userDoc: { ...(snapshot.userDoc ?? {}), ...params.extraUserPatch },
        hasFirstCartCompared:
          snapshot.hasFirstCartCompared || Boolean(params.extraUserPatch.first_cart_compared_at),
        firstCartComparedAt:
          snapshot.firstCartComparedAt ??
          (typeof params.extraUserPatch.first_cart_compared_at === 'string'
            ? params.extraUserPatch.first_cart_compared_at
            : null),
      }
    : snapshot;

  const evaluated = evaluateUserTier({ snapshot: effectiveSnapshot, matrix, now });
  await store.saveUserTierProfile(params.uid, evaluated.tier_profile, params.extraUserPatch);
  return evaluated;
}

export async function setManualUserTierLevel(
  params: {
    uid: string;
    level: TierLevelNumber | null;
    manualOverride: boolean;
    actorEmail: string;
    reason?: string | null;
  },
  deps?: { store?: UserTierStore; nowFn?: () => Date },
): Promise<EvaluatedUserTierResponse> {
  const store = deps?.store ?? new FirestoreUserTierStore();
  const now = deps?.nowFn ? deps.nowFn() : new Date();
  const nowIso = now.toISOString();
  const [matrix, snapshot] = await Promise.all([
    store.getTierMatrix(),
    store.getUserTierSnapshot(params.uid),
  ]);

  const existingTier =
    snapshot.userDoc?.tier_profile &&
    typeof snapshot.userDoc.tier_profile === 'object' &&
    !Array.isArray(snapshot.userDoc.tier_profile)
      ? (snapshot.userDoc.tier_profile as Record<string, unknown>)
      : {};

  const patchedTierRaw: Record<string, unknown> = params.manualOverride
    ? {
        ...existingTier,
        level: clampTierLevel(params.level, 1),
        manual_level_override: true,
        assigned_by: 'super_admin',
        manual_override_by: params.actorEmail,
        manual_override_at: nowIso,
        ...(params.reason ? { manual_override_reason: params.reason } : {}),
      }
    : {
        ...existingTier,
        manual_level_override: false,
        assigned_by: 'auto',
      };

  const patchedSnapshot: UserTierSnapshot = {
    ...snapshot,
    userDoc: {
      ...(snapshot.userDoc ?? {}),
      tier_profile: patchedTierRaw,
    },
  };

  const evaluated = evaluateUserTier({ snapshot: patchedSnapshot, matrix, now });
  await store.saveUserTierProfile(params.uid, evaluated.tier_profile);
  return evaluated;
}
