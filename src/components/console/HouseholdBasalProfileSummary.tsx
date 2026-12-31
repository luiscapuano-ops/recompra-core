export interface ClientHouseholdCompositionV6 {
  adultMen: number;
  adultWomen: number;
  adultsTotal: number;
  children: number;
  babies: number;
  dogs: number;
  cats: number;
  label: string;
}

export interface ClientMedicalRestrictionEntry {
  code?: string;
  key?: string;
  affectedCount?: number;
  affectedResidents?: number;
}

export interface ClientHouseholdBasalSummaryV6 {
  onboarding_version: string;
  is_basal_v6: boolean;
  completed_at: string | null;
  composition: ClientHouseholdCompositionV6;
  shopping_frequency: string | null;
  kitchen_usage: string | null;
  dietary_rules: string[];
  medical_restrictions?: ClientMedicalRestrictionEntry[];
  brand_price_preference: string | null;
  basal_cart_count: number;
  elastic_quotas: Record<string, number>;
  ruler_ratings?: Record<string, number | null>;
  zero_blocked_dimensions: string[];
}

function formatStrictMedicalRestrictionLabelClient(raw: string): string {
  const clean = raw.trim();
  const norm = clean
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  if (!norm || norm === 'nenhuma' || norm === 'none') return '';
  if (norm === 'strict_lactose_allergy' || norm.includes('lactose') || norm.includes('aplv')) {
    return 'Alergia / Intolerância à lactose';
  }
  if (norm === 'strict_celiac_gluten' || norm.includes('celiac') || norm.includes('gluten')) {
    return 'Celíaco / Sem glúten';
  }
  if (norm === 'strict_diabetic' || norm.includes('diabet')) {
    return 'Diabético (Sem açúcar)';
  }
  if (norm === 'strict_vegan_vegetarian') {
    return 'Vegana / Vegetariana';
  }
  if (norm === 'strict_vegan' || (norm.includes('vegan') && !norm.includes('vegetar'))) {
    return 'Vegana';
  }
  if (norm === 'strict_vegetarian' || norm.includes('vegetar')) {
    return 'Vegetariana';
  }
  return clean;
}

function extractStrictMedicalLabelsFromList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];
  const labels: string[] = [];
  for (const entry of rawList) {
    if (typeof entry === 'string') {
      const label = formatStrictMedicalRestrictionLabelClient(entry);
      if (label && !labels.includes(label)) labels.push(label);
      continue;
    }
    const rec = asObj(entry);
    if (!rec) continue;
    const rawKey = readStr(rec, ['key', 'code', 'restriction', 'condition', 'type']);
    if (!rawKey) continue;
    const rawCount =
      rec.affectedResidents ??
      rec.affected_residents ??
      rec.affectedCount ??
      rec.affected_count ??
      rec.membersCount ??
      rec.count;
    if (rawCount !== undefined && rawCount !== null) {
      const n = typeof rawCount === 'number' ? rawCount : Number(String(rawCount).replace(',', '.'));
      if (Number.isFinite(n) && n <= 0) continue;
    }
    const label = formatStrictMedicalRestrictionLabelClient(rawKey);
    if (label && !labels.includes(label)) labels.push(label);
  }
  return labels;
}

function asObj(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

function readStr(obj: Record<string, unknown> | null, keys: ReadonlyArray<string>): string {
  if (!obj) return '';
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return '';
}

function readNonNegInt(obj: Record<string, unknown> | null, keys: ReadonlyArray<string>): number {
  if (!obj) return 0;
  for (const k of keys) {
    const v = obj[k];
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(',', '.')) : NaN;
    if (Number.isFinite(n) && n >= 0) return Math.round(n);
  }
  return 0;
}

function formatCompositionFallback(comp: Omit<ClientHouseholdCompositionV6, 'label'>): string {
  const parts: string[] = [];
  if (comp.adultsTotal > 0) {
    const word = comp.adultsTotal === 1 ? 'adulto' : 'adultos';
    if (comp.adultMen > 0 || comp.adultWomen > 0) {
      const sub: string[] = [];
      if (comp.adultMen > 0) sub.push(`${comp.adultMen}H`);
      if (comp.adultWomen > 0) sub.push(`${comp.adultWomen}M`);
      parts.push(`${comp.adultsTotal} ${word} (${sub.join(', ')})`);
    } else {
      parts.push(`${comp.adultsTotal} ${word}`);
    }
  }
  if (comp.children > 0) parts.push(`${comp.children} ${comp.children === 1 ? 'criança' : 'crianças'}`);
  if (comp.babies > 0) parts.push(`${comp.babies} ${comp.babies === 1 ? 'bebê' : 'bebês'}`);
  if (comp.dogs > 0) parts.push(`${comp.dogs} ${comp.dogs === 1 ? 'cão' : 'cães'}`);
  if (comp.cats > 0) parts.push(`${comp.cats} ${comp.cats === 1 ? 'gato' : 'gatos'}`);
  return parts.length > 0 ? parts.join(' · ') : 'Não informada';
}

/**
 * Extrai o resumo normalizado do Diagnóstico Basal v6 a partir de uma linha da aba "8. users"
 * (usando o resumo já enriquecido pelo backend ou fazendo fallback direto no campo `household_profile`).
 */
export function extractBasalV6SummaryFromRow(
  row: Record<string, unknown> | null | undefined,
): ClientHouseholdBasalSummaryV6 | null {
  const rec = asObj(row);
  if (!rec) return null;

  const precomputed = asObj(rec.household_profile_v6_summary);
  if (precomputed) {
    const compObj = asObj(precomputed.composition);
    const adultMen = readNonNegInt(compObj, ['adultMen']);
    const adultWomen = readNonNegInt(compObj, ['adultWomen']);
    const adultsTotal = readNonNegInt(compObj, ['adultsTotal']) || adultMen + adultWomen;
    const children = readNonNegInt(compObj, ['children']);
    const babies = readNonNegInt(compObj, ['babies']);
    const dogs = readNonNegInt(compObj, ['dogs']);
    const cats = readNonNegInt(compObj, ['cats']);
    const compLabel =
      readStr(compObj, ['label']) ||
      formatCompositionFallback({ adultMen, adultWomen, adultsTotal, children, babies, dogs, cats });

    const quotasObj = asObj(precomputed.elastic_quotas);
    const elasticQuotas: Record<string, number> = {};
    if (quotasObj) {
      for (const [room, val] of Object.entries(quotasObj)) {
        const n = typeof val === 'number' ? val : Number(val);
        if (Number.isFinite(n) && n >= 0) elasticQuotas[room] = Math.round(n);
      }
    }

    const rulerObj = asObj(precomputed.ruler_ratings);
    const rulerRatings: Record<string, number | null> = {};
    if (rulerObj) {
      for (const [dim, val] of Object.entries(rulerObj)) {
        if (val === null) {
          rulerRatings[dim] = null;
        } else {
          const n = typeof val === 'number' ? val : Number(val);
          if (Number.isFinite(n) && n >= 0 && n <= 3) rulerRatings[dim] = Math.round(n);
        }
      }
    }

    const rawPrecomputedMedical = Array.isArray(precomputed.medical_restrictions)
      ? (precomputed.medical_restrictions as ClientMedicalRestrictionEntry[])
      : [];
    const precomputedDietaryRules = Array.isArray(precomputed.dietary_rules)
      ? precomputed.dietary_rules.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
    const mergedDietaryRules = [...precomputedDietaryRules];
    if (mergedDietaryRules.length === 0) {
      const fallbackProfile = asObj(rec.household_profile) ?? asObj(rec.householdProfile);
      const fallbackAnswers = asObj(fallbackProfile?.answers) ?? asObj(rec.answers);
      const fallbackSources = [
        rawPrecomputedMedical,
        fallbackAnswers?.medicalRestrictions,
        fallbackAnswers?.medical_restrictions,
        fallbackAnswers?.strictMedicalRestrictions,
        fallbackAnswers?.strict_medical_restrictions,
      ];
      for (const src of fallbackSources) {
        for (const label of extractStrictMedicalLabelsFromList(src)) {
          if (!mergedDietaryRules.includes(label)) mergedDietaryRules.push(label);
        }
      }
    }

    return {
      onboarding_version: readStr(precomputed, ['onboarding_version']) || 'v6',
      is_basal_v6: precomputed.is_basal_v6 !== false,
      completed_at: readStr(precomputed, ['completed_at']) || null,
      composition: {
        adultMen,
        adultWomen,
        adultsTotal,
        children,
        babies,
        dogs,
        cats,
        label: compLabel,
      },
      shopping_frequency: readStr(precomputed, ['shopping_frequency']) || null,
      kitchen_usage: readStr(precomputed, ['kitchen_usage']) || null,
      dietary_rules: mergedDietaryRules,
      ...(rawPrecomputedMedical.length > 0 ? { medical_restrictions: rawPrecomputedMedical } : {}),
      brand_price_preference: readStr(precomputed, ['brand_price_preference']) || null,
      basal_cart_count: readNonNegInt(precomputed, ['basal_cart_count']),
      elastic_quotas: elasticQuotas,
      ...(Object.keys(rulerRatings).length > 0 ? { ruler_ratings: rulerRatings } : {}),
      zero_blocked_dimensions: Array.isArray(precomputed.zero_blocked_dimensions)
        ? precomputed.zero_blocked_dimensions.filter(
            (x): x is string => typeof x === 'string' && x.trim().length > 0,
          )
        : [],
    };
  }

  // Fallback cliente direto caso o documento seja da própria subcoleção `household_profile` ou embutido
  const profileObj =
    asObj(rec.household_profile) ??
    asObj(rec.householdProfile) ??
    (rec.onboardingVersion || rec.answers || Array.isArray(rec.basalCartItems) ? rec : null);

  if (!profileObj) return null;
  const answers = asObj(profileObj.answers) ?? asObj(profileObj.respostas) ?? profileObj;

  const adultMen = readNonNegInt(answers, ['adultMen', 'homensAdultos', 'homens_adultos']);
  const adultWomen = readNonNegInt(answers, ['adultWomen', 'mulheresAdultas', 'mulheres_adultas']);
  const adultsTotal =
    adultMen + adultWomen > 0 ? adultMen + adultWomen : readNonNegInt(answers, ['adults', 'adultos']);
  const children = readNonNegInt(answers, ['children', 'criancas']);
  const babies = readNonNegInt(answers, ['babies', 'bebes']);
  const dogs = readNonNegInt(answers, ['dogs', 'cachorros', 'caes']);
  const cats = readNonNegInt(answers, ['cats', 'gatos']);

  const rules: string[] = [];
  for (const k of ['dietRule1', 'dietaryRule1', 'regraAlimentar1', 'dietRule2', 'dietaryRule2', 'regraAlimentar2']) {
    const val = readStr(answers, [k]);
    if (val && val.toLowerCase() !== 'nenhuma' && !rules.includes(val)) {
      rules.push(val);
    }
  }
  const arrRules = answers.dietaryRules ?? answers.regrasAlimentares;
  if (Array.isArray(arrRules)) {
    for (const r of arrRules) {
      if (typeof r === 'string' && r.trim() && r.trim().toLowerCase() !== 'nenhuma' && !rules.includes(r.trim())) {
        rules.push(r.trim());
      }
    }
  }
  const medSources = [
    answers.medicalRestrictions,
    answers.medical_restrictions,
    answers.strictMedicalRestrictions,
    answers.strict_medical_restrictions,
    profileObj.medicalRestrictions,
    profileObj.medical_restrictions,
    profileObj.strictMedicalRestrictions,
    profileObj.strict_medical_restrictions,
  ];
  for (const src of medSources) {
    for (const label of extractStrictMedicalLabelsFromList(src)) {
      if (!rules.includes(label)) {
        rules.push(label);
      }
    }
  }

  const cartItems = Array.isArray(profileObj.basalCartItems)
    ? profileObj.basalCartItems
    : Array.isArray(profileObj.basal_cart_items)
      ? profileObj.basal_cart_items
      : [];

  const quotasRaw = asObj(profileObj.elasticQuotas ?? profileObj.elastic_quotas);
  const elasticQuotas: Record<string, number> = {};
  if (quotasRaw) {
    for (const [room, val] of Object.entries(quotasRaw)) {
      const n = typeof val === 'number' ? val : Number(val);
      if (Number.isFinite(n) && n >= 0) elasticQuotas[room] = Math.round(n);
    }
  }

  const version = readStr(profileObj, ['onboardingVersion', 'onboarding_version', 'version']) || 'v6';

  return {
    onboarding_version: version,
    is_basal_v6: version.toLowerCase().includes('v6') || version.startsWith('6'),
    completed_at: readStr(profileObj, ['completedAt', 'completed_at', 'updatedAt', 'updated_at']) || null,
    composition: {
      adultMen,
      adultWomen,
      adultsTotal,
      children,
      babies,
      dogs,
      cats,
      label: formatCompositionFallback({ adultMen, adultWomen, adultsTotal, children, babies, dogs, cats }),
    },
    shopping_frequency:
      readStr(answers, ['shoppingFrequency', 'purchaseFrequency', 'frequenciaCompra', 'frequencia_compra']) ||
      null,
    kitchen_usage:
      readStr(answers, ['kitchenUsage', 'usoCozinha', 'uso_cozinha', 'cookingProfile']) || null,
    dietary_rules: rules,
    brand_price_preference:
      readStr(answers, [
        'brandPricePreference',
        'priceProfile',
        'brandTier',
        'perfilPreco',
        'escolhaMarcaPreco',
      ]) || null,
    basal_cart_count: cartItems.length,
    elastic_quotas: elasticQuotas,
    zero_blocked_dimensions: [],
  };
}

function formatCompletedDate(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function HouseholdBasalProfileDetailCard({
  summary,
}: {
  summary: ClientHouseholdBasalSummaryV6;
}) {
  const quotaEntries = Object.entries(summary.elastic_quotas);
  const comp = summary.composition;

  return (
    <div className="border-b border-slate-200 bg-slate-50/70 px-5 py-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-xs font-semibold text-slate-900">
            Diagnóstico Basal {summary.onboarding_version.toUpperCase()} · Perfil da Casa
          </h4>
          <p className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
            Concluído em {formatCompletedDate(summary.completed_at)} · {summary.basal_cart_count}{' '}
            {summary.basal_cart_count === 1 ? 'item na cesta basal' : 'itens na cesta basal'}
          </p>
        </div>
        {summary.brand_price_preference && (
          <span className="text-xs font-semibold text-slate-800">
            Perfil: {summary.brand_price_preference}
          </span>
        )}
      </div>

      <dl className="grid grid-cols-1 gap-x-6 gap-y-2.5 border-t border-slate-200/80 pt-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <dt className="text-[11px] font-medium text-slate-500">Composição da Casa</dt>
          <dd className="mt-0.5 font-medium text-slate-900 tabular-nums">{comp.label}</dd>
          <dd className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
            Adultos: {comp.adultsTotal} ({comp.adultMen}H / {comp.adultWomen}M) · Crianças:{' '}
            {comp.children} · Bebês: {comp.babies} · Cães: {comp.dogs} · Gatos: {comp.cats}
          </dd>
        </div>

        <div>
          <dt className="text-[11px] font-medium text-slate-500">Cadência de Compra</dt>
          <dd className="mt-0.5 font-medium text-slate-900">
            {summary.shopping_frequency || 'Não informada'}
          </dd>
        </div>

        <div>
          <dt className="text-[11px] font-medium text-slate-500">Uso da Cozinha</dt>
          <dd className="mt-0.5 font-medium text-slate-900">
            {summary.kitchen_usage || 'Não informado'}
          </dd>
        </div>

        <div>
          <dt className="text-[11px] font-medium text-slate-500">Regras Alimentares</dt>
          <dd className="mt-0.5 font-medium text-slate-900">
            {(() => {
              const displayed =
                summary.dietary_rules.length > 0
                  ? summary.dietary_rules
                  : extractStrictMedicalLabelsFromList(summary.medical_restrictions);
              return displayed.length > 0 ? displayed.join(' · ') : 'Nenhuma';
            })()}
          </dd>
        </div>

        <div>
          <dt className="text-[11px] font-medium text-slate-500">Perfil de Preço / Marca</dt>
          <dd className="mt-0.5 font-medium text-slate-900">
            {summary.brand_price_preference || 'Não informado'}
          </dd>
        </div>

        <div>
          <dt className="text-[11px] font-medium text-slate-500">Itens na Cesta Basal (8 sem.)</dt>
          <dd className="mt-0.5 font-mono font-semibold text-slate-900 tabular-nums">
            {summary.basal_cart_count} {summary.basal_cart_count === 1 ? 'nó canônico' : 'nós canônicos'}
          </dd>
        </div>
      </dl>

      {summary.ruler_ratings && Object.keys(summary.ruler_ratings).length > 0 && (
        <div className="border-t border-slate-200/80 pt-3">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Régua de Intensidade (0–3)
          </div>
          <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 lg:grid-cols-5">
            {(
              [
                ['breakfast', 'Café da manhã'],
                ['homeOffice', 'Home office'],
                ['fitness', 'Treino / fitness'],
                ['sweets', 'Doces'],
                ['coffee', 'Café'],
                ['water', 'Água mineral'],
                ['soda', 'Refrigerante'],
                ['juice', 'Suco natural'],
                ['beer', 'Cerveja'],
                ['wine', 'Vinho'],
              ] as const
            ).map(([key, label]) => {
              const rating = summary.ruler_ratings?.[key] ?? null;
              if (rating === null) return null;
              const isZero = rating === 0;
              return (
                <div
                  key={key}
                  className={`rounded-md border px-2 py-1.5 ${
                    isZero
                      ? 'border-amber-200 bg-amber-50/70'
                      : 'border-slate-200 bg-white'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1 text-[11px]">
                    <span className="truncate font-medium text-slate-700">{label}</span>
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        isZero ? 'text-amber-800' : 'text-slate-900'
                      }`}
                    >
                      {rating}/3
                    </span>
                  </div>
                  <div className="mt-1 grid grid-cols-3 gap-1">
                    {[1, 2, 3].map((step) => (
                      <div
                        key={step}
                        className={`h-1 rounded-full ${
                          rating >= step
                            ? 'bg-emerald-600'
                            : isZero
                              ? 'bg-amber-200'
                              : 'bg-slate-200'
                        }`}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {(quotaEntries.length > 0 || summary.zero_blocked_dimensions.length > 0) && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 border-t border-slate-200/80 pt-2.5 text-[11px] text-slate-600 tabular-nums">
          {quotaEntries.length > 0 && (
            <span>
              <strong className="font-semibold text-slate-700">Cotas elásticas:</strong>{' '}
              {quotaEntries.map(([room, count]) => `${room} ${count}`).join(' · ')}
            </span>
          )}
          {summary.zero_blocked_dimensions.length > 0 && (
            <span className="text-amber-800">
              <strong className="font-semibold">Bloqueios nota 0:</strong>{' '}
              {summary.zero_blocked_dimensions.join(' · ')}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
