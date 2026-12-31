/**
 * Agrupamento conceitual de Famílias Funcionais Substitutas sobre a `product_taxonomy`.
 *
 * Princípios arquiteturais (100% geral e conceitual — zero marcas, SKUs ou GTINs):
 * 1. Agrupa exclusivamente nós canônicos que desempenham a MESMA função doméstica
 *    substituível (ex.: `iogurte` <-> `iogurte_natural`, `cafe_em_po` <-> `cafe_em_capsula`,
 *    `feijao_carioca` <-> `feijao_preto`, `arroz_branco` <-> `arroz_integral`).
 * 2. Jamais agrupa itens complementares (ex.: shampoo != condicionador, sabão != amaciante,
 *    açúcar != adoçante, fralda != lenço umedecido, água sanitária != desinfetante) nem
 *    especialidades culinárias ocasionais (ex.: `arroz_arboreo` permanece fora de `rice_daily`).
 * 3. Fonte única da verdade compartilhada entre:
 *    - `unifiedBasalV6GeneratorService.ts` (deduplicação na geração da cesta basal inicial);
 *    - `householdBasalProfileService.ts` + `recalculateUser.ts` (aposentadoria automática
 *      Basal -> Real e deduplicação intra-basal defensiva, preservando `dedicated_member`);
 *    - `taxonomyCommercialEnricher.ts` / `product_taxonomy.functional_family` (override editável
 *      pelo super_admin com preservação integral de `manual_override: true` e isolamento de `gpc`).
 */

const SAFE_FUNCTIONAL_FAMILY_REGEX = /^[a-z0-9_]{2,64}$/;

export const CANONICAL_FUNCTIONAL_FAMILY_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  // Iogurtes regulares (exclui sobremesa láctea e leite fermentado)
  ['iogurtes__iogurte', 'yogurt_regular'],
  ['iogurtes__iogurte_natural', 'yogurt_regular'],

  // Leites fluidos de vaca (exclui leite em pó e bebida vegetal dedicada)
  ['leites__leite_integral', 'milk_dairy'],
  ['leites__leite_semidesnatado', 'milk_dairy'],
  ['leites__leite_desnatado', 'milk_dairy'],

  // Cafés (pó vs cápsula vs solúvel)
  ['cafes_e_chas__cafe_em_po', 'coffee'],
  ['cafes_e_chas__cafe_em_capsula', 'coffee'],
  ['cafes_e_chas__cafe_soluvel', 'coffee'],

  // Feijões do dia a dia
  ['graos_e_cereais__feijao_carioca', 'beans'],
  ['graos_e_cereais__feijao_preto', 'beans'],

  // Arroz diário (mantém `graos_e_cereais__arroz_arboreo` fora por ser culinária/risoto)
  ['graos_e_cereais__arroz_branco', 'rice_daily'],
  ['graos_e_cereais__arroz_integral', 'rice_daily'],

  // Pão de forma (itens `dedicated_member` como sem glúten são protegidos na regra de escopo)
  ['paes__pao_de_forma_tradicional', 'sliced_bread'],
  ['paes__pao_de_forma_integral', 'sliced_bread'],
  ['paes__pao_de_forma_sem_gluten', 'sliced_bread'],

  // Macarrão seco (exclui macarrão instantâneo e massa para lasanha; `dedicated_member` protegido)
  ['massas__macarrao_com_ovos', 'pasta_dry'],
  ['massas__macarrao_sem_gluten', 'pasta_dry'],

  // Lava-roupas (pó vs líquido; exclui amaciante e tira-manchas)
  ['lavanderia__sabao_em_po', 'laundry_detergent'],
  ['lavanderia__lava_roupas_liquido', 'laundry_detergent'],

  // Manteiga / Margarina (exclui requeijão, cream cheese, creme de ricota)
  ['manteigas_e_margarinas__manteiga', 'table_spread'],
  ['manteigas_e_margarinas__margarina', 'table_spread'],

  // Sabonete corporal (barra vs líquido)
  ['sabonetes__sabonete_em_barra', 'bath_soap'],
  ['sabonetes__sabonete_liquido', 'bath_soap'],

  // Banana
  ['frutas__banana_nanica', 'banana'],
  ['frutas__banana_prata', 'banana'],

  // Cebola
  ['legumes__cebola', 'onion'],
  ['legumes__cebola_roxa', 'onion'],

  // Queijo Minas
  ['queijos__queijo_minas_frescal', 'minas_cheese'],
  ['queijos__queijo_minas_padrao', 'minas_cheese'],

  // Água mineral (exclui água de coco)
  ['aguas__agua_mineral', 'mineral_water'],
  ['aguas__agua_mineral_com_gas', 'mineral_water'],

  // Cerveja com álcool (exclui cerveja sem álcool)
  ['cervejas__cerveja_lager_puro_malte', 'beer_regular'],
  ['cervejas__cerveja_artesanal_ipa', 'beer_regular'],

  // Sucos prontos / integrais
  ['sucos__suco_integral', 'juice'],
  ['sucos__suco_pronto', 'juice'],

  // Castanhas e amendoim (inclui chave legada consolidada)
  ['biscoitos_e_snacks__amendoim_e_castanhas', 'nuts_snack'],
  ['biscoitos_e_snacks__mix_de_castanhas', 'nuts_snack'],

  // Queijo cottage / burrata (inclui chave legada consolidada)
  ['queijos__queijo_cottage_burrata', 'cottage_cheese'],
  ['queijos__queijo_cottage', 'cottage_cheese'],
];

export const CANONICAL_FUNCTIONAL_FAMILY_MAP: ReadonlyMap<string, string> = new Map(
  CANONICAL_FUNCTIONAL_FAMILY_ENTRIES,
);

export function sanitizeFunctionalFamily(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!normalized || !SAFE_FUNCTIONAL_FAMILY_REGEX.test(normalized)) {
    return null;
  }
  return normalized;
}

export interface FunctionalFamilyTaxonomyLike {
  functional_family?: unknown;
  manual_commercial_fields?: { functional_family?: boolean } | Record<string, unknown> | null;
}

/**
 * Resolve a família funcional conceitual de um nó da `product_taxonomy`.
 * Precedência:
 * 1. Valor explícito em `product_taxonomy.functional_family` (inclusive `null` manual explícito);
 * 2. Fallback determinístico do mapa conceitual `CANONICAL_FUNCTIONAL_FAMILY_MAP`;
 * 3. `null` (item sem substituto funcional automático).
 */
export function resolveFunctionalFamilyForNode(
  productTypeKey: string,
  taxonomyNode?: FunctionalFamilyTaxonomyLike | null,
): string | null {
  if (taxonomyNode && 'functional_family' in taxonomyNode) {
    const sanitized = sanitizeFunctionalFamily(taxonomyNode.functional_family);
    if (sanitized !== null) {
      return sanitized;
    }
    const manualFields = taxonomyNode.manual_commercial_fields as
      | Record<string, unknown>
      | null
      | undefined;
    if (taxonomyNode.functional_family === null && manualFields?.functional_family === true) {
      return null;
    }
  }
  const keyLower = (productTypeKey ?? '').trim().toLowerCase();
  if (!keyLower) return null;
  return CANONICAL_FUNCTIONAL_FAMILY_MAP.get(keyLower) ?? null;
}

/**
 * Constrói o mapa `product_type_key (lowercase) -> functional_family | null`
 * mesclando `product_taxonomy` persistida no Firestore com o fallback conceitual.
 */
export function buildFunctionalFamilyByKeyMap(
  taxonomyDocs?: ReadonlyArray<Record<string, unknown> & { id?: string }>,
): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const [k, fam] of CANONICAL_FUNCTIONAL_FAMILY_MAP.entries()) {
    map.set(k, fam);
  }
  if (!taxonomyDocs) return map;
  for (const doc of taxonomyDocs) {
    if (doc.active === false) continue;
    const rawKey =
      typeof doc.product_type_key === 'string' && doc.product_type_key.trim().length > 0
        ? doc.product_type_key.trim().toLowerCase()
        : typeof doc.id === 'string' && doc.id.trim().length > 0
          ? doc.id.trim().toLowerCase()
          : '';
    if (!rawKey) continue;
    const resolved = resolveFunctionalFamilyForNode(rawKey, {
      functional_family: doc.functional_family,
      manual_commercial_fields:
        doc.manual_commercial_fields && typeof doc.manual_commercial_fields === 'object'
          ? (doc.manual_commercial_fields as Record<string, unknown>)
          : undefined,
    });
    map.set(rawKey, resolved);
  }
  return map;
}

/**
 * Consulta segura de família funcional a partir de um mapa opcional já carregado
 * (mantém fallback para o mapa canônico quando o mapa não for passado ou não contiver a chave).
 */
export function lookupFunctionalFamily(
  productTypeKey: string,
  functionalFamilyByKey?: ReadonlyMap<string, string | null> | null,
): string | null {
  const keyLower = (productTypeKey ?? '').trim().toLowerCase();
  if (!keyLower) return null;
  if (functionalFamilyByKey && functionalFamilyByKey.has(keyLower)) {
    return functionalFamilyByKey.get(keyLower) ?? null;
  }
  return CANONICAL_FUNCTIONAL_FAMILY_MAP.get(keyLower) ?? null;
}
