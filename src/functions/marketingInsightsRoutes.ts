import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import type { Firestore } from 'firebase-admin/firestore';
import { z } from 'zod';
import { getDb } from '../config/firebase.ts';
import {
  parseHouseholdBasalProfile,
  parseTimestampToIso,
  type HouseholdBasalSummaryV6,
} from '../services/householdBasalProfileService.ts';
import type { AdminUserRbacRecord } from './taxonomyCommercialRoutes.ts';

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';
export const MARKETING_CAMPAIGNS_COLLECTION = 'marketing_campaigns';
export const MARKETING_OVERVIEW_CACHE_TTL_MS = 45_000;

export type AudienceStageKey = '0_notas' | '1_3_notas' | '4_plus_notas';

export interface MarketingInterestCategoryDef {
  id: string;
  label: string;
  short_label: string;
  aliases: string[];
}

export const MARKETING_INTEREST_CATEGORIES: ReadonlyArray<MarketingInterestCategoryDef> = [
  {
    id: 'vinhos_e_espumantes',
    label: 'Vinhos & Espumantes',
    short_label: 'Vinhos',
    aliases: ['vinhos_espumantes', 'vinhos', 'vinho', 'espumantes', 'espumante', 'adega', 'vinhos_e_queijos', 'wine'],
  },
  {
    id: 'cervejas_especiais',
    label: 'Cervejas Especiais',
    short_label: 'Cervejas',
    aliases: ['cervejas', 'cerveja', 'cervejas_artesanais', 'ipa', 'craft_beer', 'beer'],
  },
  {
    id: 'cafes_especiais',
    label: 'Cafés Especiais',
    short_label: 'Cafés',
    aliases: ['cafe', 'cafes', 'cafe_especial', 'cafeteria', 'coffee', 'graos_especiais'],
  },
  {
    id: 'saudavel_e_fitness',
    label: 'Saudável & Fitness',
    short_label: 'Saudável',
    aliases: ['fitness_proteinas', 'saudavel', 'fitness', 'proteico', 'low_carb', 'bem_estar', 'vida_saudavel', 'healthy'],
  },
  {
    id: 'organicos_e_naturais',
    label: 'Orgânicos & Naturais',
    short_label: 'Orgânicos',
    aliases: ['saudavel_organicos', 'organicos', 'organico', 'naturais', 'natural', 'hortifruti_organico', 'plant_based'],
  },
  {
    id: 'gourmet_e_queijos',
    label: 'Gourmet & Queijos',
    short_label: 'Gourmet',
    aliases: ['queijos_frios', 'gourmet', 'queijos', 'queijos_e_frios', 'charcutaria', 'importados', 'emporio'],
  },
  {
    id: 'churrasco_e_carnes',
    label: 'Churrasco & Carnes',
    short_label: 'Churrasco',
    aliases: ['churrasco_cortes', 'churrasco', 'carnes', 'cortes_nobres', 'bbq', 'acougue_premium'],
  },
  {
    id: 'doces_e_chocolates',
    label: 'Doces & Chocolates',
    short_label: 'Doces',
    aliases: ['chocolates_doces', 'doces', 'chocolates', 'chocolate', 'sobremesas', 'confeitaria', 'guloseimas'],
  },
  {
    id: 'cozinha_pratica',
    label: 'Cozinha Prática',
    short_label: 'Praticidade',
    aliases: ['lanches_praticidade', 'praticidade', 'pratos_prontos', 'receitas_rapidas', 'airfryer', 'culinaria_pratica', 'cozinha'],
  },
  {
    id: 'padaria_e_cafe_manha',
    label: 'Padaria & Café da Manhã',
    short_label: 'Padaria',
    aliases: ['padaria', 'cafe_da_manha', 'paes_artesanais', 'fermentacao_natural', 'breakfast'],
  },
  {
    id: 'mundo_pet',
    label: 'Mundo Pet',
    short_label: 'Pets',
    aliases: ['pets', 'pet', 'caes_e_gatos', 'cachorros', 'gatos', 'petshop'],
  },
  {
    id: 'casa_e_organizacao',
    label: 'Casa & Organização',
    short_label: 'Casa',
    aliases: ['casa_limpeza', 'casa', 'limpeza', 'organizacao', 'lavanderia', 'cuidados_casa', 'utilidades'],
  },
];

export interface MarketingUserRawBundle {
  uid: string;
  userDoc: Record<string, unknown>;
  householdProfileDoc: Record<string, unknown> | null;
  receiptsCount: number;
  metricsDocs: Array<Record<string, unknown>>;
}

export interface MarketingCampaignDraftRecord {
  id: string;
  title: string;
  message: string;
  status: 'draft';
  delivery_mode: 'draft_only_no_external_dispatch';
  filters: {
    interest: string | null;
    stage: AudienceStageKey | 'all';
    has_pets: boolean;
    has_children: boolean;
    has_restrictions: boolean;
    only_legal_consent: boolean;
  };
  estimated_reach: number;
  target_uids_sample: string[];
  notes: string | null;
  created_at: string;
  created_by: string;
  updated_at: string;
}

export interface MarketingInterestRankingRow {
  id: string;
  label: string;
  short_label: string;
  user_count: number;
  pct_of_users: number;
  pct_of_defined: number;
  sample_uids: string[];
}

export interface MarketingAudienceUserRow {
  uid: string;
  display_name: string;
  email: string | null;
  legal_consent_accepted: boolean;
  selected_interests_raw: string[];
  selected_interests_canonical: string[];
  selected_interests_labels: string[];
  selected_interests_updated_at: string | null;
  has_interests: boolean;
  receipts_count: number;
  stage: AudienceStageKey;
  stage_label: string;
  has_household_profile: boolean;
  household_label: string;
  has_pets: boolean;
  pets_summary: string | null;
  has_children: boolean;
  children_summary: string | null;
  has_restrictions: boolean;
  dietary_rules: string[];
  metrics_total: number;
  buy_now_count: number;
  soon_count: number;
  real_history_count: number;
  basal_v6_count: number;
  updated_at: string | null;
  raw: Record<string, unknown>;
}

export interface MarketingOverviewPayload {
  ok: true;
  generated_at: string;
  cached: boolean;
  summary: {
    total_users: number;
    users_with_interests: number;
    interests_coverage_pct: number;
    users_with_legal_consent: number;
    users_with_basal_profile: number;
    top_interest_id: string | null;
    top_interest_label: string | null;
    top_interest_count: number;
    draft_campaigns_count: number;
    stage_counts: {
      zero_receipts: number;
      one_to_three: number;
      four_plus: number;
    };
    household_flags: {
      with_pets: number;
      with_children: number;
      with_restrictions: number;
    };
  };
  interest_ranking: MarketingInterestRankingRow[];
  extra_observed_interests: Array<{ label: string; user_count: number }>;
  audience_users: MarketingAudienceUserRow[];
  campaigns: MarketingCampaignDraftRecord[];
}

export interface MarketingInsightsStore {
  listUserBundles(limit?: number): Promise<MarketingUserRawBundle[]>;
  listCampaignDrafts(limit?: number): Promise<MarketingCampaignDraftRecord[]>;
  saveCampaignDraft(draft: MarketingCampaignDraftRecord): Promise<void>;
  deleteCampaignDraft(id: string): Promise<boolean>;
}

export interface MarketingInsightsRoutesDeps {
  store?: MarketingInsightsStore;
  apiToken?: string;
  listAdminUsers?: () => Promise<AdminUserRbacRecord[]>;
  cacheTtlMs?: number;
  nowFn?: () => Date;
}

const CAMPAIGN_ID_REGEX = /^[A-Za-z0-9_-]{3,80}$/;

export const CreateMarketingCampaignDraftSchema = z.object({
  title: z
    .string()
    .trim()
    .min(3, 'Título da campanha deve ter ao menos 3 caracteres.')
    .max(90, 'Título da campanha deve ter no máximo 90 caracteres.'),
  message: z
    .string()
    .trim()
    .min(5, 'Mensagem do push deve ter ao menos 5 caracteres.')
    .max(240, 'Mensagem do push deve ter no máximo 240 caracteres.'),
  notes: z.string().trim().max(400).optional(),
  filters: z
    .object({
      interest: z.string().trim().max(80).nullable().optional(),
      stage: z.enum(['all', '0_notas', '1_3_notas', '4_plus_notas']).optional(),
      has_pets: z.boolean().optional(),
      has_children: z.boolean().optional(),
      has_restrictions: z.boolean().optional(),
      only_legal_consent: z.boolean().optional(),
    })
    .optional(),
});

function slugifyToken(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function normalizeSelectedInterestToCanonicalId(rawInterest: string): string | null {
  const token = slugifyToken(rawInterest);
  if (!token) return null;

  for (const cat of MARKETING_INTEREST_CATEGORIES) {
    if (cat.id === token || slugifyToken(cat.label) === token || slugifyToken(cat.short_label) === token) {
      return cat.id;
    }
    if (cat.aliases.some((alias) => slugifyToken(alias) === token)) {
      return cat.id;
    }
  }

  for (const cat of MARKETING_INTEREST_CATEGORIES) {
    if (
      token.includes(cat.id) ||
      cat.aliases.some((alias) => {
        const cleanAlias = slugifyToken(alias);
        return cleanAlias.length >= 4 && (token.includes(cleanAlias) || cleanAlias.includes(token));
      })
    ) {
      return cat.id;
    }
  }

  return null;
}

function readStr(obj: Record<string, unknown> | null | undefined, keys: ReadonlyArray<string>): string {
  if (!obj) return '';
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

function extractLegalConsentAccepted(userDoc: Record<string, unknown>): boolean {
  const lc = userDoc.legalConsent ?? userDoc.legal_consent;
  if (lc === true) return true;
  if (lc && typeof lc === 'object' && !Array.isArray(lc)) {
    const rec = lc as Record<string, unknown>;
    if (rec.accepted === true || rec.termsAccepted === true || rec.privacyAccepted === true) {
      return true;
    }
    if (typeof rec.acceptedAt === 'string' && rec.acceptedAt.trim().length > 0) return true;
  }
  return userDoc.legalConsentAccepted === true || userDoc.legal_consent_accepted === true;
}

function extractSelectedInterests(userDoc: Record<string, unknown>): string[] {
  const raw = userDoc.selectedInterests ?? userDoc.selected_interests;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const dedupKey = slugifyToken(trimmed);
    if (!dedupKey || seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(trimmed);
  }
  return out;
}

function resolveStage(receiptsCount: number): { stage: AudienceStageKey; label: string } {
  if (receiptsCount <= 0) return { stage: '0_notas', label: '0 notas (Onboarding)' };
  if (receiptsCount <= 3) return { stage: '1_3_notas', label: '1–3 notas (Ativação)' };
  return { stage: '4_plus_notas', label: '4+ notas (Recorrente)' };
}

function resolveUrgency(doc: Record<string, unknown>): 'buy_now' | 'soon' | 'not_needed' | 'inactive' {
  const raw = readStr(doc, ['urgency_status', 'status_urgencia', 'urgency']).toLowerCase();
  if (raw === 'buy_now' || raw === 'comprar_agora') return 'buy_now';
  if (raw === 'soon' || raw === 'em_breve') return 'soon';
  if (raw === 'inactive' || raw === 'inativo') return 'inactive';
  return 'not_needed';
}

function resolveOrigin(doc: Record<string, unknown>): 'real_history' | 'basal_v6' {
  const raw = readStr(doc, ['origem', 'previsao_origem', 'prediction_source']).toLowerCase();
  return raw === 'basal_v6' ? 'basal_v6' : 'real_history';
}

export function filterAudienceUsers(
  users: ReadonlyArray<MarketingAudienceUserRow>,
  filters: {
    interest?: string | null;
    stage?: AudienceStageKey | 'all';
    has_pets?: boolean;
    has_children?: boolean;
    has_restrictions?: boolean;
    only_legal_consent?: boolean;
  },
): MarketingAudienceUserRow[] {
  const targetInterest = filters.interest ? filters.interest.trim() : '';
  const targetStage = filters.stage && filters.stage !== 'all' ? filters.stage : null;

  return users.filter((u) => {
    if (targetInterest) {
      const normalizedTarget = normalizeSelectedInterestToCanonicalId(targetInterest) ?? targetInterest;
      const matchesCanonical = u.selected_interests_canonical.includes(normalizedTarget);
      const matchesRaw = u.selected_interests_raw.some(
        (raw) => slugifyToken(raw) === slugifyToken(targetInterest),
      );
      if (!matchesCanonical && !matchesRaw) return false;
    }
    if (targetStage && u.stage !== targetStage) return false;
    if (filters.has_pets && !u.has_pets) return false;
    if (filters.has_children && !u.has_children) return false;
    if (filters.has_restrictions && !u.has_restrictions) return false;
    if (filters.only_legal_consent && !u.legal_consent_accepted) return false;
    return true;
  });
}

export function buildMarketingOverviewPayload(params: {
  bundles: ReadonlyArray<MarketingUserRawBundle>;
  campaigns: ReadonlyArray<MarketingCampaignDraftRecord>;
  now?: Date;
  cached?: boolean;
}): MarketingOverviewPayload {
  const nowIso = (params.now ?? new Date()).toISOString();
  const labelByCanonicalId = new Map(MARKETING_INTEREST_CATEGORIES.map((c) => [c.id, c.label]));
  const interestUsersMap = new Map<string, Set<string>>();
  for (const cat of MARKETING_INTEREST_CATEGORIES) {
    interestUsersMap.set(cat.id, new Set<string>());
  }
  const extraInterestCounts = new Map<string, { label: string; uids: Set<string> }>();

  let usersWithInterests = 0;
  let usersWithLegalConsent = 0;
  let usersWithBasalProfile = 0;
  let zeroReceipts = 0;
  let oneToThree = 0;
  let fourPlus = 0;
  let withPets = 0;
  let withChildren = 0;
  let withRestrictions = 0;

  const audienceUsers: MarketingAudienceUserRow[] = [];

  for (const bundle of params.bundles) {
    const uid = bundle.uid;
    const userDoc = bundle.userDoc ?? {};
    const displayName =
      readStr(userDoc, ['displayName', 'display_name', 'name', 'nome']) || `Usuário ${uid.slice(0, 6)}`;
    const email = readStr(userDoc, ['email']) || null;
    const legalConsent = extractLegalConsentAccepted(userDoc);
    if (legalConsent) usersWithLegalConsent += 1;

    const rawInterests = extractSelectedInterests(userDoc);
    const canonicalInterestsSet = new Set<string>();
    const interestLabels: string[] = [];

    for (const rawItem of rawInterests) {
      const canonicalId = normalizeSelectedInterestToCanonicalId(rawItem);
      if (canonicalId) {
        canonicalInterestsSet.add(canonicalId);
        interestUsersMap.get(canonicalId)?.add(uid);
        const label = labelByCanonicalId.get(canonicalId) ?? rawItem;
        if (!interestLabels.includes(label)) interestLabels.push(label);
      } else {
        const key = slugifyToken(rawItem);
        if (key) {
          const prev = extraInterestCounts.get(key) ?? { label: rawItem, uids: new Set<string>() };
          prev.uids.add(uid);
          extraInterestCounts.set(key, prev);
        }
        if (!interestLabels.includes(rawItem)) interestLabels.push(rawItem);
      }
    }

    const hasInterests = rawInterests.length > 0;
    if (hasInterests) usersWithInterests += 1;

    const interestsUpdatedAt = parseTimestampToIso(
      userDoc.selectedInterestsUpdatedAt ?? userDoc.selected_interests_updated_at,
    );

    const parsedHousehold = bundle.householdProfileDoc
      ? parseHouseholdBasalProfile(bundle.householdProfileDoc)
      : null;
    const hSummary: HouseholdBasalSummaryV6 | null = parsedHousehold?.summary ?? null;
    const hasHouseholdProfile = Boolean(hSummary);
    if (hSummary?.is_basal_v6) usersWithBasalProfile += 1;

    const dogs = hSummary?.composition.dogs ?? 0;
    const cats = hSummary?.composition.cats ?? 0;
    const children = hSummary?.composition.children ?? 0;
    const babies = hSummary?.composition.babies ?? 0;
    const dietaryRules = hSummary?.dietary_rules ?? [];

    const hasPets = dogs > 0 || cats > 0;
    const hasChildren = children > 0 || babies > 0;
    const hasRestrictions = dietaryRules.length > 0;

    if (hasPets) withPets += 1;
    if (hasChildren) withChildren += 1;
    if (hasRestrictions) withRestrictions += 1;

    const petsParts: string[] = [];
    if (dogs > 0) petsParts.push(`${dogs} ${dogs === 1 ? 'cachorro' : 'cachorros'}`);
    if (cats > 0) petsParts.push(`${cats} ${cats === 1 ? 'gato' : 'gatos'}`);

    const kidsParts: string[] = [];
    if (children > 0) kidsParts.push(`${children} ${children === 1 ? 'criança' : 'crianças'}`);
    if (babies > 0) kidsParts.push(`${babies} ${babies === 1 ? 'bebê' : 'bebês'}`);

    const receiptsCount = Math.max(0, Math.trunc(bundle.receiptsCount));
    const { stage, label: stageLabel } = resolveStage(receiptsCount);
    if (stage === '0_notas') zeroReceipts += 1;
    else if (stage === '1_3_notas') oneToThree += 1;
    else fourPlus += 1;

    let buyNow = 0;
    let soon = 0;
    let realHistory = 0;
    let basalV6 = 0;
    for (const metric of bundle.metricsDocs) {
      const urg = resolveUrgency(metric);
      if (urg === 'buy_now') buyNow += 1;
      else if (urg === 'soon') soon += 1;
      if (resolveOrigin(metric) === 'basal_v6') basalV6 += 1;
      else realHistory += 1;
    }

    const updatedAt = parseTimestampToIso(userDoc.updatedAt ?? userDoc.updated_at);

    audienceUsers.push({
      uid,
      display_name: displayName,
      email,
      legal_consent_accepted: legalConsent,
      selected_interests_raw: rawInterests,
      selected_interests_canonical: Array.from(canonicalInterestsSet),
      selected_interests_labels: interestLabels,
      selected_interests_updated_at: interestsUpdatedAt,
      has_interests: hasInterests,
      receipts_count: receiptsCount,
      stage,
      stage_label: stageLabel,
      has_household_profile: hasHouseholdProfile,
      household_label: hSummary?.composition.label ?? 'Sem perfil da casa',
      has_pets: hasPets,
      pets_summary: petsParts.length > 0 ? petsParts.join(' · ') : null,
      has_children: hasChildren,
      children_summary: kidsParts.length > 0 ? kidsParts.join(' · ') : null,
      has_restrictions: hasRestrictions,
      dietary_rules: dietaryRules,
      metrics_total: bundle.metricsDocs.length,
      buy_now_count: buyNow,
      soon_count: soon,
      real_history_count: realHistory,
      basal_v6_count: basalV6,
      updated_at: updatedAt,
      raw: {
        uid,
        user: userDoc,
        household_profile_summary: hSummary,
        receipts_count: receiptsCount,
        stage,
        metrics_summary: {
          total: bundle.metricsDocs.length,
          buy_now: buyNow,
          soon,
          real_history: realHistory,
          basal_v6: basalV6,
        },
      },
    });
  }

  audienceUsers.sort((a, b) => {
    if (b.selected_interests_raw.length !== a.selected_interests_raw.length) {
      return b.selected_interests_raw.length - a.selected_interests_raw.length;
    }
    if (b.receipts_count !== a.receipts_count) return b.receipts_count - a.receipts_count;
    return a.display_name.localeCompare(b.display_name, 'pt-BR');
  });

  const totalUsers = audienceUsers.length;
  const interestRanking: MarketingInterestRankingRow[] = MARKETING_INTEREST_CATEGORIES.map((cat) => {
    const uids = Array.from(interestUsersMap.get(cat.id) ?? []);
    const count = uids.length;
    return {
      id: cat.id,
      label: cat.label,
      short_label: cat.short_label,
      user_count: count,
      pct_of_users: totalUsers > 0 ? Math.round((count / totalUsers) * 1000) / 10 : 0,
      pct_of_defined: usersWithInterests > 0 ? Math.round((count / usersWithInterests) * 1000) / 10 : 0,
      sample_uids: uids.slice(0, 8),
    };
  }).sort((a, b) => b.user_count - a.user_count || a.label.localeCompare(b.label, 'pt-BR'));

  const topInterest = interestRanking[0] && interestRanking[0].user_count > 0 ? interestRanking[0] : null;

  const extraObserved = Array.from(extraInterestCounts.values())
    .map((entry) => ({ label: entry.label, user_count: entry.uids.size }))
    .sort((a, b) => b.user_count - a.user_count || a.label.localeCompare(b.label, 'pt-BR'));

  const sortedCampaigns = [...params.campaigns].sort((a, b) =>
    (b.updated_at || b.created_at).localeCompare(a.updated_at || a.created_at),
  );

  return {
    ok: true,
    generated_at: nowIso,
    cached: params.cached === true,
    summary: {
      total_users: totalUsers,
      users_with_interests: usersWithInterests,
      interests_coverage_pct:
        totalUsers > 0 ? Math.round((usersWithInterests / totalUsers) * 1000) / 10 : 0,
      users_with_legal_consent: usersWithLegalConsent,
      users_with_basal_profile: usersWithBasalProfile,
      top_interest_id: topInterest?.id ?? null,
      top_interest_label: topInterest?.label ?? null,
      top_interest_count: topInterest?.user_count ?? 0,
      draft_campaigns_count: sortedCampaigns.length,
      stage_counts: {
        zero_receipts: zeroReceipts,
        one_to_three: oneToThree,
        four_plus: fourPlus,
      },
      household_flags: {
        with_pets: withPets,
        with_children: withChildren,
        with_restrictions: withRestrictions,
      },
    },
    interest_ranking: interestRanking,
    extra_observed_interests: extraObserved,
    audience_users: audienceUsers,
    campaigns: sortedCampaigns,
  };
}

export class FirestoreMarketingInsightsStore implements MarketingInsightsStore {
  private readonly dbFactory: () => Firestore;

  constructor(dbFactory: () => Firestore = getDb) {
    this.dbFactory = dbFactory;
  }

  async listUserBundles(limit = 200): Promise<MarketingUserRawBundle[]> {
    const db = this.dbFactory();
    const safeLimit = Math.max(1, Math.min(300, Math.trunc(limit)));
    const usersSnap = await db.collection('users').limit(safeLimit).get();

    const bundles = await Promise.all(
      usersSnap.docs.map(async (userDocSnap): Promise<MarketingUserRawBundle> => {
        const uid = userDocSnap.id;
        const userRef = db.collection('users').doc(uid);
        const [householdSnap, comprasSnap, metricsSnap] = await Promise.all([
          userRef.collection('household_profile').doc('current').get().catch(() => null),
          userRef.collection('compras').limit(150).get().catch(() => null),
          userRef.collection('metricas_previsoes').limit(300).get().catch(() => null),
        ]);

        return {
          uid,
          userDoc: (userDocSnap.data() as Record<string, unknown> | undefined) ?? {},
          householdProfileDoc: householdSnap?.exists
            ? ((householdSnap.data() as Record<string, unknown> | undefined) ?? null)
            : null,
          receiptsCount: comprasSnap?.size ?? 0,
          metricsDocs: (metricsSnap?.docs ?? []).map(
            (d) => ((d.data() as Record<string, unknown> | undefined) ?? {}),
          ),
        };
      }),
    );

    return bundles;
  }

  async listCampaignDrafts(limit = 100): Promise<MarketingCampaignDraftRecord[]> {
    const db = this.dbFactory();
    const snap = await db
      .collection(MARKETING_CAMPAIGNS_COLLECTION)
      .limit(Math.max(1, Math.min(200, Math.trunc(limit))))
      .get()
      .catch(() => null);
    if (!snap) return [];

    return snap.docs.map((doc) => {
      const d = (doc.data() as Record<string, unknown> | undefined) ?? {};
      const filtersRaw =
        d.filters && typeof d.filters === 'object' && !Array.isArray(d.filters)
          ? (d.filters as Record<string, unknown>)
          : {};
      const stageRaw = typeof filtersRaw.stage === 'string' ? filtersRaw.stage : 'all';
      const stage: AudienceStageKey | 'all' =
        stageRaw === '0_notas' || stageRaw === '1_3_notas' || stageRaw === '4_plus_notas'
          ? stageRaw
          : 'all';
      return {
        id: doc.id,
        title: readStr(d, ['title']) || 'Rascunho sem título',
        message: readStr(d, ['message']),
        status: 'draft' as const,
        delivery_mode: 'draft_only_no_external_dispatch' as const,
        filters: {
          interest: typeof filtersRaw.interest === 'string' && filtersRaw.interest.trim() ? filtersRaw.interest.trim() : null,
          stage,
          has_pets: filtersRaw.has_pets === true,
          has_children: filtersRaw.has_children === true,
          has_restrictions: filtersRaw.has_restrictions === true,
          only_legal_consent: filtersRaw.only_legal_consent === true,
        },
        estimated_reach:
          typeof d.estimated_reach === 'number' && Number.isFinite(d.estimated_reach)
            ? Math.max(0, Math.trunc(d.estimated_reach))
            : 0,
        target_uids_sample: Array.isArray(d.target_uids_sample)
          ? d.target_uids_sample.filter((x): x is string => typeof x === 'string').slice(0, 20)
          : [],
        notes: readStr(d, ['notes']) || null,
        created_at: parseTimestampToIso(d.created_at) ?? new Date().toISOString(),
        created_by: readStr(d, ['created_by']) || DEFAULT_PRIMARY_ADMIN_EMAIL,
        updated_at: parseTimestampToIso(d.updated_at) ?? parseTimestampToIso(d.created_at) ?? new Date().toISOString(),
      };
    });
  }

  async saveCampaignDraft(draft: MarketingCampaignDraftRecord): Promise<void> {
    const db = this.dbFactory();
    await db
      .collection(MARKETING_CAMPAIGNS_COLLECTION)
      .doc(draft.id)
      .set(draft, { merge: false });
  }

  async deleteCampaignDraft(id: string): Promise<boolean> {
    const db = this.dbFactory();
    const ref = db.collection(MARKETING_CAMPAIGNS_COLLECTION).doc(id);
    const snap = await ref.get();
    if (!snap.exists) return false;
    await ref.delete();
    return true;
  }
}

export class InMemoryMarketingInsightsStore implements MarketingInsightsStore {
  public bundles: MarketingUserRawBundle[] = [];
  public campaigns = new Map<string, MarketingCampaignDraftRecord>();
  public readCount = 0;

  async listUserBundles(): Promise<MarketingUserRawBundle[]> {
    this.readCount += 1;
    return structuredClone(this.bundles);
  }

  async listCampaignDrafts(): Promise<MarketingCampaignDraftRecord[]> {
    return Array.from(this.campaigns.values()).map((c) => structuredClone(c));
  }

  async saveCampaignDraft(draft: MarketingCampaignDraftRecord): Promise<void> {
    this.campaigns.set(draft.id, structuredClone(draft));
  }

  async deleteCampaignDraft(id: string): Promise<boolean> {
    return this.campaigns.delete(id);
  }
}

function getConfiguredApiToken(override?: string): string | null {
  const raw = override !== undefined ? override : (process.env.RECOMPRA_API_TOKEN ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function timingSafeMatches(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function extractBearerToken(req: Request): string | null {
  const auth = req.header('authorization')?.trim() ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : null;
}

async function defaultListAdminUsers(): Promise<AdminUserRbacRecord[]> {
  try {
    const db = getDb();
    const snap = await db.collection('admin_users').limit(200).get();
    if (snap.docs.length === 0) {
      return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
    }
    return snap.docs.map((doc) => {
      const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
      const email =
        typeof data.email === 'string' && data.email.trim().length > 0
          ? data.email.trim()
          : doc.id;
      const role = typeof data.role === 'string' ? data.role.trim() : 'viewer';
      return { email, role, active: data.active !== false };
    });
  } catch {
    return [{ email: DEFAULT_PRIMARY_ADMIN_EMAIL, role: 'super_admin', active: true }];
  }
}

export function createAdminMarketingInsightsRouter(deps?: MarketingInsightsRoutesDeps): Router {
  const router = express.Router();
  const store = deps?.store ?? new FirestoreMarketingInsightsStore();
  const listAdminUsers = deps?.listAdminUsers ?? defaultListAdminUsers;
  const cacheTtlMs = deps?.cacheTtlMs ?? MARKETING_OVERVIEW_CACHE_TTL_MS;
  const nowFn = deps?.nowFn ?? (() => new Date());

  let cachedOverview: { expiresAtMs: number; payload: MarketingOverviewPayload } | null = null;

  const requireAdminBearer = (req: Request, res: Response, next: NextFunction): void => {
    if (hasVerifiedSuperAdminSession(req)) {
      next();
      return;
    }
    const expected = getConfiguredApiToken(deps?.apiToken);
    if (!expected) {
      next();
      return;
    }
    const provided = extractBearerToken(req);
    if (!provided || !timingSafeMatches(provided, expected)) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Token Bearer (RECOMPRA_API_TOKEN) ausente ou inválido.',
        },
      });
      return;
    }
    next();
  };

  const requireSuperAdminRbac = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const adminUsers = await listAdminUsers();
      const requestedEmail = req.header('x-admin-email')?.trim().toLowerCase() ?? '';
      if (requestedEmail) {
        const matched = adminUsers.find(
          (u) => u.email.toLowerCase() === requestedEmail && u.active,
        );
        if (!matched || matched.role !== 'super_admin') {
          res.status(403).json({
            ok: false,
            error: {
              code: 'FORBIDDEN',
              message: 'Acesso restrito a administradores com perfil super_admin.',
            },
          });
          return;
        }
      } else {
        const hasSuperAdmin = adminUsers.some((u) => u.role === 'super_admin' && u.active);
        if (!hasSuperAdmin) {
          res.status(403).json({
            ok: false,
            error: {
              code: 'FORBIDDEN',
              message: 'Nenhum perfil super_admin ativo encontrado na política RBAC.',
            },
          });
          return;
        }
      }
      next();
    } catch {
      res.status(503).json({
        ok: false,
        error: {
          code: 'RBAC_UNAVAILABLE',
          message: 'Não foi possível validar o perfil RBAC no Firestore.',
        },
      });
    }
  };

  const resolveActorEmail = (req: Request): string => {
    const fromHeader = req.header('x-admin-email')?.trim();
    return fromHeader && fromHeader.length > 0 ? fromHeader : DEFAULT_PRIMARY_ADMIN_EMAIL;
  };

  const loadOverview = async (force: boolean): Promise<MarketingOverviewPayload> => {
    const now = nowFn();
    if (!force && cachedOverview && now.getTime() < cachedOverview.expiresAtMs) {
      return { ...cachedOverview.payload, cached: true };
    }
    const [bundles, campaigns] = await Promise.all([
      store.listUserBundles(200),
      store.listCampaignDrafts(100),
    ]);
    const payload = buildMarketingOverviewPayload({
      bundles,
      campaigns,
      now,
      cached: false,
    });
    cachedOverview = {
      expiresAtMs: now.getTime() + cacheTtlMs,
      payload,
    };
    return payload;
  };

  router.get(
    '/marketing/overview',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const payload = await loadOverview(force);
        res.status(200).json(payload);
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'MARKETING_OVERVIEW_FAILED',
            message:
              err instanceof Error ? err.message : 'Não foi possível carregar o painel de MKT & Pushes.',
          },
        });
      }
    },
  );

  router.get(
    '/marketing/campaigns',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (_req: Request, res: Response) => {
      try {
        const campaigns = await store.listCampaignDrafts(100);
        res.status(200).json({
          ok: true,
          count: campaigns.length,
          campaigns,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'MARKETING_CAMPAIGNS_LIST_FAILED',
            message: err instanceof Error ? err.message : 'Erro ao listar rascunhos de campanha.',
          },
        });
      }
    },
  );

  router.post(
    '/marketing/campaigns',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = CreateMarketingCampaignDraftSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Dados inválidos para salvar rascunho de campanha.',
          },
        });
        return;
      }

      try {
        const overview = await loadOverview(false);
        const normalizedFilters = {
          interest: parsed.data.filters?.interest?.trim() || null,
          stage: parsed.data.filters?.stage ?? ('all' as const),
          has_pets: parsed.data.filters?.has_pets === true,
          has_children: parsed.data.filters?.has_children === true,
          has_restrictions: parsed.data.filters?.has_restrictions === true,
          only_legal_consent: parsed.data.filters?.only_legal_consent === true,
        };
        const matchedAudience = filterAudienceUsers(overview.audience_users, normalizedFilters);
        const nowIso = nowFn().toISOString();
        const draftId = `draft_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

        const draft: MarketingCampaignDraftRecord = {
          id: draftId,
          title: parsed.data.title,
          message: parsed.data.message,
          status: 'draft',
          delivery_mode: 'draft_only_no_external_dispatch',
          filters: normalizedFilters,
          estimated_reach: matchedAudience.length,
          target_uids_sample: matchedAudience.slice(0, 15).map((u) => u.uid),
          notes: parsed.data.notes?.trim() || null,
          created_at: nowIso,
          created_by: resolveActorEmail(req),
          updated_at: nowIso,
        };

        await store.saveCampaignDraft(draft);
        cachedOverview = null;

        res.status(201).json({
          ok: true,
          campaign: draft,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'MARKETING_CAMPAIGN_SAVE_FAILED',
            message: err instanceof Error ? err.message : 'Erro ao salvar rascunho de campanha.',
          },
        });
      }
    },
  );

  router.delete(
    '/marketing/campaigns/:id',
    requireAdminBearer,
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const rawId = String(req.params.id ?? '').trim();
      if (!CAMPAIGN_ID_REGEX.test(rawId)) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'INVALID_CAMPAIGN_ID',
            message: 'Identificador de rascunho inválido.',
          },
        });
        return;
      }

      try {
        const deleted = await store.deleteCampaignDraft(rawId);
        if (!deleted) {
          res.status(404).json({
            ok: false,
            error: {
              code: 'CAMPAIGN_NOT_FOUND',
              message: 'Rascunho de campanha não encontrado.',
            },
          });
          return;
        }
        cachedOverview = null;
        res.status(200).json({ ok: true, id: rawId });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: {
            code: 'MARKETING_CAMPAIGN_DELETE_FAILED',
            message: err instanceof Error ? err.message : 'Erro ao remover rascunho de campanha.',
          },
        });
      }
    },
  );

  return router;
}
