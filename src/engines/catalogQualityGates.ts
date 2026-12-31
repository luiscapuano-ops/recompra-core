/**
 * 4 Portões Arquiteturais Permanentes de Qualidade de Catálogo (`global_products_catalog`,
 * `product_taxonomy` e `ean_mappings`):
 *
 * 1. Portão de Escopo por NCM / Domínio na Entrada (`evaluateSupermarketScopeGate`):
 *    - Bloqueia capítulos/prefixos NCM fora de supermercado (`61*`, `62*`, `63*`, `58*`,
 *      `4811*`, `4819*`, `49*`, `37*`, `84*`, `85*`, `87*`, `90*`, `06*`, `64*`, `65*`, `42*`)
 *      e cosméticos/perfumaria (`3303*`, `3304*`, `3305*`, `3307*`) fora de higiene básica ou
 *      em conflito com categoria alimentar.
 *    - Marca itens fora de escopo com `catalog_status: 'out_of_scope'`,
 *      `excluded_from_supermarket: true`, `needs_review: false`.
 *
 * 2. Detector Estrutural de Kits, Cestas e Bundles Multi-Produto (`isMultiProductBundle`):
 *    - Detecta `\b(kit|cesta|combo)\b` (protegendo `KitKat` / `Kit Kat`) e operador `+`
 *      unindo dois produtos distintos (protegendo fortificantes/slogans como `Vitamina C + Zinco`
 *      ou `+ Maciez` / `+ Perfume`).
 *    - Marca `is_bundle: true` para exclusão de pools unitários de cotação, mediana de preço
 *      da taxonomia e arestas unitárias de `product_similarity_edges`.
 *
 * 3. Validador de Confiança e Coerência Semântica/NCM de Taxonomia + Guarda de `ean_mappings`
 *    (`validateSkuTaxonomyCoherence`, `isLowConfidenceFallbackSource`,
 *     `resolveActiveEanMappingProductTypeKey`):
 *    - Proíbe `deterministic_orphan_fallback` de promover qualquer item a `ready`.
 *    - Bloqueia colisões conceituais de vizinhança/formato (chá ≠ café, brie/coalho ≠ queijo azul/prato,
 *      sardinha ≠ atum, batata chips ≠ batata palha, bebida/morango ≠ pera, brócolis ≠ rúcula,
 *      inhame ≠ batata, cosmético NCM 33* ≠ alimento).
 *    - Ignora automaticamente em `ean_mappings` qualquer `product_type_key` legado inexistente
 *      ou inativo na `product_taxonomy` atual.
 *
 * 4. Trava de Coerência Semântica no Enriquecimento via `store_lookup`
 *    (`validateStoreLookupSemanticCoherence`):
 *    - Bloqueia colisão de domínio/categoria (ex.: sabão em pó ↔ alimento/açaí),
 *    - Bloqueia inversão de qualificadores críticos mutuamente exclusivos (`sem gás` ↔ `com gás`,
 *      `zero/sem açúcar` ↔ `normal`, `sem lactose` ↔ `com lactose`, `sem glúten` ↔ `normal`,
 *      `em pó` ↔ `líquido`, item unitário ↔ kit/bundle),
 *    - Protege marca conhecida do item original (ex.: `Scala` nunca é sobrescrita por `Kitchen`,
 *      `Piracanjuba` por `Letti`, `Hoegaarden` por `Stella Artois`, `Starbucks` por `Nescafé`).
 */

import { stripDiacritics } from './ingestion.ts';
import { expandFiscalReceiptText, extractCanonicalBrandFromText } from './skuPlausibility.ts';

function normalizeFoldedUpper(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return stripDiacritics(raw)
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeNcmDigits(raw: unknown): string {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const digits = String(raw).replace(/\D/g, '');
  return digits.length >= 2 ? digits : '';
}

const FOOD_OR_BEVERAGE_MACRO_SIGNAL =
  /\b(?:DESPENSA|MERCEARIA|ALIMENTOS?|HORTIFRUTI|BEBIDAS?|FRIOS|LATICINIOS|CARNES|AVES|PESCADOS|PEIXES|PADARIA|MATINAIS|CONGELADOS)\b/;

const FOOD_OR_BEVERAGE_KEY_PREFIX_SIGNAL =
  /^(?:oleos_e_azeites|graos_e_cereais|massas|molhos|temperos|condimentos|acucares|adocantes|farinhas|conservas|biscoitos_e_snacks|chocolates_e_doces|frutas|legumes|verduras|ovos|carnes|aves|peixes|frios|queijos|leites|iogurtes|manteigas|paes|matinais|congelados|aguas|refrigerantes|sucos|cervejas|vinhos|destilados|cafes|chas|energeticos|bebidas|sorvetes)(?:__|$)/i;

const BASIC_PERSONAL_HYGIENE_SIGNAL =
  /\b(?:SABONETE|SHAMPOO|XAMPU|CONDICIONADOR|DESODORANTE|DEO\s+AERO|ANTITRANSPIRANTE|ROLL\s*-?\s*ON|CREME\s+DENTAL|PASTA\s+DE\s+DENTE|GEL\s+DENTAL|ENXAGUANTE\s+BUCAL|ANTISSEPTICO\s+BUCAL|FIO\s+DENTAL|ESCOVA\s+DENTAL|PAPEL\s+HIGIENICO|ABSORVENTE|FRALDA|LENCO\s+UMEDECIDO|HASTES?\s+FLEXIVEIS|COTONETE|ALGODAO|APARELHO\s+DE\s+BARBEAR|CREME\s+DE\s+BARBEAR|ESPUMA\s+DE\s+BARBEAR|PROTETOR\s+SOLAR|HIDRATANTE\s+CORPORAL)\b/;

const BASIC_HYGIENE_KEY_PREFIX_SIGNAL =
  /^(?:sabonetes|cuidados_com_o_cabelo|cabelos|desodorantes|higiene_bucal|papeis_sanitarios|absorventes|higiene_intima|fraldas|bebes|cuidados_com_a_pele|barbear)(?:__|$)/i;

const NON_BASIC_COSMETIC_OR_PERFUMERY_SIGNAL =
  /\b(?:OLEO\s+(?:CORPORAL|CAPILAR|DE\s+TRATAMENTO|TRAT\b|DE\s+AMENDOAS|DE\s+BANHO|ESSENCIAL|BIFASICO)|CERA\s+MODEL(?:ADORA)?|POMADA\s+MODELADORA|MAQUIAGEM|BATOM|RIMEL|DELINEADOR|SOMBRA|BLUSH|BASE\s+FACIAL|CORRETIVO\s+FACIAL|ESMALTE|ACETONA|PERFUME|EAU\s+DE\s+(?:PARFUM|TOILETTE)|DEO\s+COLONIA|COLONIA\s+DESODORANTE|TINTURA\s+CAPILAR|COLORACAO\s+CAPILAR| SERUM\s+(?:CAPILAR|FACIAL))\b/;

const TEXTUAL_OUT_OF_SCOPE_SIGNAL =
  /\b(?:CAMISA\b.*TAMANHO|CAMISA\s+(?:FAN|POLO|SOCIAL|MASCULINA|FEMININA|INFANTIL|UNISSEX|ESPORTIVA|DE\s+FUTEBOL|OFICIAL|TORCEDOR)|CAMISETA\s+(?:MASCULINA|FEMININA|UNISSEX|TAMANHO|INFANTIL|ESPORTIVA)|REDE\s+DE\s+DESCANSO|FITA\s+(?:DE\s+)?CETIM|IMPRESSAO\s+DE\s+FOTO|PAPEL\s+(?:FOTOGRAFICO|DE\s+FOTO|PARA\s+IMPRESSAO\s+DE\s+FOTO|GLOSSY\s+FOTO)|RIBBON\s+IMPRESSAO|PARAFUSOS?\s+E\s+BUCHAS?|GANCHOS?\s+ARMADORES?|CAIXA\s+DE\s+VIAGEM|CARTAO\s+P\/\s*MENS|TUBO\s+FLORES\s+FUNDO|SERINGA\s+DESCARTAVEL)\b/;

export interface SupermarketScopeGateInput {
  ncm?: string | null;
  description?: string | null;
  commercialName?: string | null;
  cleanDisplayName?: string | null;
  categoriaMacro?: string | null;
  subcategoria?: string | null;
  productTypeKey?: string | null;
  storeCategoryPath?: string | null;
}

export interface SupermarketScopeGateResult {
  in_scope: boolean;
  catalog_status: 'out_of_scope' | null;
  excluded_from_supermarket: boolean;
  needs_review: boolean;
  reason_code:
    | null
    | 'ncm_apparel_textile'
    | 'ncm_haberdashery_ribbon'
    | 'ncm_stationery_photo_print'
    | 'ncm_electronics_hardware_auto'
    | 'ncm_medical_optical_floriculture'
    | 'ncm_cosmetic_food_conflict'
    | 'ncm_cosmetic_outside_basic_hygiene'
    | 'domain_non_supermarket_text';
  reason: string | null;
}

export function isFoodOrBeverageTaxonomyContext(params: {
  categoriaMacro?: string | null;
  subcategoria?: string | null;
  productTypeKey?: string | null;
}): boolean {
  const macroUpper = normalizeFoldedUpper(params.categoriaMacro);
  const subUpper = normalizeFoldedUpper(params.subcategoria);
  const keyLower = typeof params.productTypeKey === 'string' ? params.productTypeKey.trim().toLowerCase() : '';

  if (
    macroUpper.includes('HIGIENE') ||
    macroUpper.includes('LIMPEZA') ||
    macroUpper.includes('PET') ||
    macroUpper.includes('BEBE')
  ) {
    return false;
  }
  if (FOOD_OR_BEVERAGE_MACRO_SIGNAL.test(`${macroUpper} ${subUpper}`)) {
    return true;
  }
  if (keyLower && FOOD_OR_BEVERAGE_KEY_PREFIX_SIGNAL.test(keyLower)) {
    return true;
  }
  return false;
}

/**
 * PORTÃO 1 — Classificador determinístico de escopo de supermercado por NCM e domínio.
 */
export function evaluateSupermarketScopeGate(
  input: SupermarketScopeGateInput,
): SupermarketScopeGateResult {
  const ncm = normalizeNcmDigits(input.ncm);
  const rawText = [
    input.description,
    input.commercialName,
    input.cleanDisplayName,
    input.storeCategoryPath,
  ]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join(' ');
  const expandedUpper = expandFiscalReceiptText(rawText);
  const keyLower =
    typeof input.productTypeKey === 'string' ? input.productTypeKey.trim().toLowerCase() : '';

  const block = (
    reason_code: NonNullable<SupermarketScopeGateResult['reason_code']>,
    reason: string,
  ): SupermarketScopeGateResult => ({
    in_scope: false,
    catalog_status: 'out_of_scope',
    excluded_from_supermarket: true,
    needs_review: false,
    reason_code,
    reason,
  });

  if (ncm.length >= 2) {
    const ch2 = ncm.slice(0, 2);
    const p4 = ncm.slice(0, 4);

    // 1. Vestuário, têxteis confeccionados, calçados e acessórios (61*, 62*, 63*, 64*, 65*, 42*)
    if (
      ch2 === '61' ||
      ch2 === '62' ||
      ch2 === '63' ||
      ch2 === '64' ||
      ch2 === '65' ||
      ch2 === '42'
    ) {
      return block(
        'ncm_apparel_textile',
        `Capítulo NCM ${ch2}* (${ncm}) pertence a vestuário/têxtil/acessórios fora do escopo de supermercado.`,
      );
    }

    // 2. Aviamentos / armarinho / fitas têxteis (58*, ex.: fitas de cetim)
    if (ch2 === '58') {
      return block(
        'ncm_haberdashery_ribbon',
        `Capítulo NCM 58* (${ncm}) pertence a aviamentos/armarinho fora do escopo de supermercado.`,
      );
    }

    // 3. Papelaria, fotografia, impressão e embalagens gráficas/presente (4811*, 4819*, 49*, 37*)
    // Preserva explicitamente 4818* (papel higiênico, toalha de papel, guardanapo, fralda) e 4823* (filtro de café)
    if (p4 === '4811' || p4 === '4819' || ch2 === '49' || ch2 === '37') {
      return block(
        'ncm_stationery_photo_print',
        `NCM ${ncm} pertence a papelaria/fotografia/impressão/embalagem gráfica fora do escopo de supermercado.`,
      );
    }

    // 4. Eletrônicos, máquinas, ferragens industriais e automotivo (84*, 85*, 87*, 7318*)
    if (ch2 === '84' || ch2 === '85' || ch2 === '87' || p4 === '7318') {
      return block(
        'ncm_electronics_hardware_auto',
        `NCM ${ncm} pertence a eletrônicos/máquinas/ferragens/automotivo fora do escopo de supermercado.`,
      );
    }

    // 5. Instrumentos médicos/ópticos/seringas (90*) e floricultura ornamental/flores cortadas (06*)
    if (ch2 === '90' || ch2 === '06') {
      return block(
        'ncm_medical_optical_floriculture',
        `NCM ${ncm} pertence a instrumentos médicos/ópticos ou floricultura ornamental fora do escopo alimentar/higiene.`,
      );
    }

    // 6. Cosméticos e perfumaria (3303*, 3304*, 3305*, 3307*)
    if (p4 === '3303' || p4 === '3304' || p4 === '3305' || p4 === '3307') {
      const isFoodContext = isFoodOrBeverageTaxonomyContext({
        categoriaMacro: input.categoriaMacro,
        subcategoria: input.subcategoria,
        productTypeKey: input.productTypeKey,
      });
      const isBasicHygieneItem =
        (BASIC_PERSONAL_HYGIENE_SIGNAL.test(expandedUpper) ||
          BASIC_HYGIENE_KEY_PREFIX_SIGNAL.test(keyLower)) &&
        !NON_BASIC_COSMETIC_OR_PERFUMERY_SIGNAL.test(expandedUpper);

      // Perfumaria fina (3303*) e maquiagem/cosmético estético (3304*) fora de higiene básica
      if ((p4 === '3303' || p4 === '3304') && !isBasicHygieneItem) {
        return block(
          isFoodContext ? 'ncm_cosmetic_food_conflict' : 'ncm_cosmetic_outside_basic_hygiene',
          `NCM ${ncm} (cosmético/perfumaria) fora de higiene básica de supermercado.`,
        );
      }

      // Conflito direto NCM cosmético (3304* / 3305* / 3307*) com categoria alimentar (ex.: óleo corporal/capilar em oleos_e_azeites__*)
      if (isFoodContext && !isBasicHygieneItem) {
        return block(
          'ncm_cosmetic_food_conflict',
          `Conflito estrutural: item cosmético NCM ${ncm} jamais pode pertencer a categoria alimentar (${keyLower || input.categoriaMacro || 'alimentos'}).`,
        );
      }

      // Cosmético não-básico explícito (ex.: óleo corporal/capilar de tratamento, cera modeladora) fora de nó básico de higiene
      if (NON_BASIC_COSMETIC_OR_PERFUMERY_SIGNAL.test(expandedUpper) && !BASIC_HYGIENE_KEY_PREFIX_SIGNAL.test(keyLower)) {
        return block(
          isFoodContext ? 'ncm_cosmetic_food_conflict' : 'ncm_cosmetic_outside_basic_hygiene',
          `Cosmético/tratamento estético NCM ${ncm} fora do escopo de higiene básica de supermercado.`,
        );
      }
    }
  }

  // Fallback textual determinístico para itens de catálogo varejista sem NCM preenchido
  if (TEXTUAL_OUT_OF_SCOPE_SIGNAL.test(expandedUpper)) {
    return block(
      'domain_non_supermarket_text',
      `Descrição indica domínio não-supermercadista (vestuário/armarinho/papelaria/ferragens): "${rawText.slice(0, 80)}".`,
    );
  }

  return {
    in_scope: true,
    catalog_status: null,
    excluded_from_supermarket: false,
    needs_review: false,
    reason_code: null,
    reason: null,
  };
}

// =============================================================================
// PORTÃO 1-B — DETECTOR DETERMINÍSTICO DE BAZAR / UTILIDADES DURÁVEIS (NF-e)
// =============================================================================

export const BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY = 'utilidades_domesticas__bazar_nao_recorrente';

const BAZAR_DISPOSABLE_OR_TRASH_EXCLUSION_SIGNAL =
  /\b(?:DESCARTAVEL|DESCARTAVEIS|SACO\s+(?:DE|PARA)\s+LIXO|LIXO|PAPEL\s+(?:ALUMINIO|TOALHA|HIGIENICO|MANTEIGA)|FILME\s+PVC|GUARDANAPO|ESPONJA|PANO\s+DE\s+CHAO|FLANELA|VASSOURA|RODO|PALHA\s+DE\s+ACO|FILTRO\s+DE\s+PAPEL|FOSFORO|VELA|PILHA|LAMPADA)\b/;

const BAZAR_FOOD_OR_BEVERAGE_SAFEGUARD_SIGNAL =
  /\b(?:VINHO|CERVEJA|REFRIGERANTE|AGUA\s+MINERAL|AGUA\s+COM\s+GAS|AGUA\s+SEM\s+GAS|AGUA\s+DE\s+COCO|SUCO|NECTAR|AZEITE|OLEO\s+DE|LEITE|REQUEIJAO|IOGURTE|SORVETE|MOLHO|VINAGRE|CHA\b|CAFE\b|QUEIJO|BISCOITO|BOLACHA|MANTEIGA|MARGARINA|CARNE|FRANGO|PEIXE|ARROZ|FEIJAO|MACARRAO|MASSA|ACUCAR|SAL\s+REFINADO|FARINHA|CHOCOLATE|BOMBOM|DOCE|GELEIA|MEL|VODKA|GIN|WHISKY|CACHA[CÇ]A|ESPUMANTE|ENERGETICO|ISOTONICO|DETERGENTE|AMACIANTE|DESINFETANTE|SHAMPOO|SABONETE)\b/;

const BAZAR_DURABLE_TEXT_SIGNAL =
  /\b(?:JARRA(?:S)?(?:\s+(?:DE\s+)?(?:VIDRO|AMERICANO|PLASTICO|ACRILICO|INOX|AGUA|SUCO))?|COPO(?:S)?\s+(?:AVULSO|AMERICANO|DE\s+VIDRO|VIDRO|LONGO|TULIPA|CALDERETA|TA[CÇ]A|TERMICO|CANUDO)|TA[CÇ]A(?:S)?\s+(?:DE\s+)?(?:VIDRO|CRISTAL|VINHO|ESPUMANTE|AGUA|CERVEJA|SOBREMESA)|GARRAFA(?:S)?\s+(?:DE\s+)?(?:VIDRO|TERMICA|SQUEEZE|AGUA\s+REUTILIZAVEL)|CANECA(?:S)?(?:\s+(?:DE\s+)?(?:PORCELANA|CERAMICA|VIDRO|ESMALTADA|TERMICA|CHOPE))?|XICARA(?:S)?|PRATO(?:S)?\s+(?:RASO|FUNDO|SOBREMESA|DE\s+VIDRO|PORCELANA|CERAMICA)|TIGELA(?:S)?|BOWL(?:S)?|TRAVESSA(?:S)?|ASSADEIRA(?:S)?|FORMA\s+(?:DE\s+)?(?:BOLO|PIZZA|PUDIM|TORTA|SILICONE|ALUMINIO)|PANELA(?:S)?|FRIGIDEIRA(?:S)?|CA[CÇ]AROLA(?:S)?|LEITEIRA|CHALEIRA|BULE|TALHER(?:ES)?|GARFO(?:S)?\s+(?:DE\s+)?(?:MESA|SOBREMESA|INOX)|FACA(?:S)?\s+(?:DE\s+)?(?:COZINHA|CHURRASCO|CARNE|PAO|INOX|MESA)|COLHER(?:ES)?\s+(?:DE\s+)?(?:INOX|PAU|SILICONE|SOPA|CHA|SOBREMESA|ARROZ)|POTE(?:S)?\s+(?:HERMETICO|DE\s+VIDRO|PLASTICO|ORGANIZADOR|MANTIMENTO)|ESCORREDOR\s+(?:DE\s+)?(?:LOU[CÇ]A|MACARRAO|ARROZ|PRATOS)|TABUA\s+(?:DE\s+)?(?:CORTE|CARNE|MADEIRA|BAMBU)|ABRIDOR\s+(?:DE\s+)?(?:LATA|GARRAFA|VINHO)|SACA[\s-]*ROLHA|RALADOR|DESCASCADOR|ESPATULA|CONCHA|ESCUMADEIRA|PEGADOR\s+(?:DE\s+)?(?:SALADA|MASSA|GELO)|PORTA[\s-]*(?:TEMPERO|MANTIMENTO|FRIOS|DETEGENTE|GUARDANAPO|SABONETE)|JOGO\s+(?:DE\s+)?(?:COPOS|TA[CÇ]AS|PRATOS|TALHERES|PANELAS|XICARAS|JANTAR))\b/;

export interface DurableBazarItemInput {
  ncm?: string | null;
  description?: string | null;
  cleanDisplayName?: string | null;
  commercialName?: string | null;
  productTypeKey?: string | null;
}

export interface DurableBazarItemResult {
  is_bazar: boolean;
  reason_code:
    | null
    | 'explicit_bazar_key'
    | 'ncm_durable_bazar'
    | 'text_durable_bazar';
  reason: string | null;
}

/**
 * Detecta itens duráveis de bazar/utilidades domésticas (copos, jarras, garrafas de vidro,
 * louças, panelas, talheres, potes herméticos) para convergência no nó auxiliar não-cotável
 * `utilidades_domesticas__bazar_nao_recorrente`.
 */
export function isDurableBazarItem(input: DurableBazarItemInput): DurableBazarItemResult {
  const keyLower =
    typeof input.productTypeKey === 'string' ? input.productTypeKey.trim().toLowerCase() : '';
  if (keyLower === BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY) {
    return {
      is_bazar: true,
      reason_code: 'explicit_bazar_key',
      reason: 'Chave canônica de bazar durável não-recorrente.',
    };
  }

  const rawText = [
    input.description,
    input.cleanDisplayName,
    input.commercialName,
    keyLower ? keyLower.replace(/__/g, ' ').replace(/_/g, ' ') : '',
  ]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join(' ');
  const upper = expandFiscalReceiptText(rawText);
  const ncm = normalizeNcmDigits(input.ncm);

  // Proteção explícita: descartáveis/sacos de lixo/consumíveis domésticos NÃO são bazar durável
  if (upper && BAZAR_DISPOSABLE_OR_TRASH_EXCLUSION_SIGNAL.test(upper)) {
    return { is_bazar: false, reason_code: null, reason: null };
  }

  // 1. Verificação determinística por NCM de bazar/louças/vidros/utensílios duráveis
  if (ncm.length >= 2) {
    const ch2 = ncm.slice(0, 2);
    const p4 = ncm.slice(0, 4);
    if (
      p4 === '7013' || // Objetos de vidro para serviço de mesa, cozinha (copos, jarras, taças)
      p4 === '6911' || // Louça de porcelana
      p4 === '6912' || // Louça de cerâmica
      p4 === '7323' || // Artefatos de uso doméstico em ferro/aço (panelas, formas, utensílios)
      p4 === '7615' || // Artefatos de uso doméstico em alumínio (panelas, assadeiras)
      p4 === '3924' || // Serviços de mesa e artigos de cozinha de plástico durável (excluindo descartáveis acima)
      p4 === '8211' || // Facas de cozinha/mesa
      p4 === '8215' || // Colheres, garfos, conchas, talheres
      ch2 === '94' ||  // Móveis, luminárias, artigos de cama
      ch2 === '95'     // Brinquedos, jogos, artigos de recreação
    ) {
      return {
        is_bazar: true,
        reason_code: 'ncm_durable_bazar',
        reason: `NCM ${ncm} corresponde a utilidades domésticas duráveis / bazar não-recorrente.`,
      };
    }
  }

  // 2. Verificação textual conceitual (com salvaguarda para não capturar alimentos/bebidas embalados em vidro/pote)
  if (
    upper &&
    BAZAR_DURABLE_TEXT_SIGNAL.test(upper) &&
    !BAZAR_FOOD_OR_BEVERAGE_SAFEGUARD_SIGNAL.test(upper)
  ) {
    return {
      is_bazar: true,
      reason_code: 'text_durable_bazar',
      reason: `Descrição indica item durável de bazar/utilidades domésticas: "${rawText.slice(0, 80)}".`,
    };
  }

  return { is_bazar: false, reason_code: null, reason: null };
}

// =============================================================================
// PORTÃO 2 — DETECTOR DE KITS, CESTAS E BUNDLES MULTI-PRODUTO
// =============================================================================

const PLUS_NON_PRODUCT_MODIFIER_SIGNAL =
  /^(?:\d+(?:[.,]\d+)?\s*%\s*GRATIS|\d+\s*(?:G|ML|UN|UNIDADES?)\s*GRATIS|GRATIS\b|ECONOMICO\b|ECONOMIA\b|LEVE\b|PAGUE\b|MACIEZ\b|PERFUME\b|BRILHO\b|SABOR\b|CREMOS[OA]\b|CROCANTE\b|FRESCOR\b|PROTECAO\b|ENERGIA\b|PROTEINAS?\b|FIBRAS?\b|VITAMINAS?\b|CALCIO\b|ZINCO\b|FERRO\b|MAGNESIO\b|COLAGENO\b|OMEGA\b|\d+\b)/;

const BUNDLE_DISTINCT_PRODUCT_SIGNAL =
  /\b(?:\d+(?:[.,]\d+)?\s*(?:KG|G|GR|L|LT|ML)\b|\d+\s*(?:UN|UNID|UNIDADES)\b|QUEIJO|VINHO|CERVEJA|REFRIGERANTE|IOGURTE|LEITE|BEBIDA|BACON|FAROFA|FEIJAO|ARROZ|MACARRAO|SPAGHETTI|LINGUICA|COXINHA|FRANGO|CARNE|REQUEIJAO|MANTEIGA|MARGARINA|PAO|BISCOITO|CHOCOLATE|CAFE|CHA|SHAMPOO|CONDICIONADOR|SABONETE|DESODORANTE|DETERGENTE|AMACIANTE|LIMPADOR|SABAO)\b/;

function extractTextsFromBundleInput(input: unknown): string[] {
  if (typeof input === 'string') {
    return [input];
  }
  if (!input || typeof input !== 'object') {
    return [];
  }
  const rec = input as Record<string, unknown>;
  if (rec.is_bundle === true) {
    return ['__EXPLICIT_BUNDLE__'];
  }
  const fields = [
    rec.descricao_original,
    rec.descricao,
    rec.commercial_name,
    rec.clean_display_name,
    rec.display_name,
    rec.nome,
    rec.product_name,
  ];
  return fields.filter((f): f is string => typeof f === 'string' && f.trim().length > 0);
}

/**
 * PORTÃO 2 — Detecta estruturalmente se uma descrição ou documento representa
 * um Kit, Cesta, Combo ou Bundle multi-produto (`A + B`).
 * Protege marcas legítimas como `KitKat` / `Kit Kat` e modificadores como
 * `Vitamina C + Zinco` ou `Amaciante + Maciez`.
 */
export function isMultiProductBundle(input: unknown): boolean {
  const texts = extractTextsFromBundleInput(input);
  for (const raw of texts) {
    if (raw === '__EXPLICIT_BUNDLE__') return true;

    // Remove menções à marca KitKat / Kit Kat / Kit-Kat antes de testar \bkit\b
    const sanitized = normalizeFoldedUpper(raw).replace(/\bKIT\s*-?\s*KAT\b/g, 'KITKATBRAND');
    if (!sanitized) continue;

    // 1. Palavras-chave explícitas de agrupamento comercial: kit, cesta, combo
    if (/\b(?:KIT|CESTA|COMBO)\b/.test(sanitized)) {
      return true;
    }

    // 2. Operador '+' unindo dois produtos distintos (ex.: "Queijo 100g + Vinho 750ml", "Bacon + Farofa")
    if (/\s\+\s/.test(sanitized)) {
      // Ignora padrões puramente nutricionais "VITAMINA X + Y"
      if (/\bVITAMINAS?\s+[A-Z0-9]+\s*\+\s*(?:ZINCO|CALCIO|FERRO|VITAMINA|MAGNESIO|SELENIO|COLAGENO)\b/.test(sanitized)) {
        continue;
      }

      const parts = sanitized
        .split(/\s+\+\s+/)
        .map((p) => p.trim())
        .filter((p) => p.length >= 3);

      if (parts.length >= 2) {
        let validProductClauses = 0;
        for (let idx = 0; idx < parts.length; idx += 1) {
          const clause = parts[idx]!;
          if (idx > 0 && PLUS_NON_PRODUCT_MODIFIER_SIGNAL.test(clause)) {
            continue;
          }
          if (BUNDLE_DISTINCT_PRODUCT_SIGNAL.test(clause)) {
            validProductClauses += 1;
          }
        }
        if (validProductClauses >= 2) {
          return true;
        }
      }
    }
  }
  return false;
}

// =============================================================================
// PORTÃO 3 — VALIDAÇÃO DE CONFIANÇA TAXONÔMICA, COMPATIBILIDADE SEMÂNTICA E EAN_MAPPINGS
// =============================================================================

const LOW_CONFIDENCE_FALLBACK_SOURCES = new Set<string>([
  'deterministic_orphan_fallback',
  'motor2a_fallback',
  'layer2_deterministic_fallback',
  'curation_fallback',
  'motor2a_layer3_pending_curation',
  'motor2a_layer3_whitelist_guard',
]);

export function isLowConfidenceFallbackSource(
  taxonomySource?: unknown,
  classificationLayer?: unknown,
): boolean {
  const src = typeof taxonomySource === 'string' ? taxonomySource.trim().toLowerCase() : '';
  const layer =
    typeof classificationLayer === 'string' ? classificationLayer.trim().toLowerCase() : '';
  if (src && LOW_CONFIDENCE_FALLBACK_SOURCES.has(src)) return true;
  if (layer && LOW_CONFIDENCE_FALLBACK_SOURCES.has(layer)) return true;
  return false;
}

/**
 * Ignora automaticamente qualquer `product_type_key` legado de `ean_mappings`
 * que não exista como nó ativo na `product_taxonomy` atual.
 */
export function resolveActiveEanMappingProductTypeKey(
  mappingDocOrKey: unknown,
  activeTaxonomyKeys: ReadonlySet<string>,
): string | null {
  if (activeTaxonomyKeys.size === 0) return null;
  let rawKey = '';
  if (typeof mappingDocOrKey === 'string') {
    rawKey = mappingDocOrKey;
  } else if (mappingDocOrKey && typeof mappingDocOrKey === 'object') {
    const rec = mappingDocOrKey as Record<string, unknown>;
    if (typeof rec.product_type_key === 'string') {
      rawKey = rec.product_type_key;
    } else if (typeof rec.productTypeKey === 'string') {
      rawKey = rec.productTypeKey;
    }
  }
  const normalized = rawKey.trim().toLowerCase();
  if (!normalized) return null;
  return activeTaxonomyKeys.has(normalized) ? normalized : null;
}

const SPECIFIC_CHEESE_VARIETIES: ReadonlyArray<{
  id: string;
  descPattern: RegExp;
  allowedNodePatterns: ReadonlyArray<RegExp>;
}> = [
  {
    id: 'brie_camembert',
    descPattern: /\b(?:BRIE|CAMEMBERT)\b/,
    allowedNodePatterns: [/\b(?:BRIE|CAMEMBERT|QUEIJOS\s+ESPECIAIS|MOFO\s+BRANCO)\b/],
  },
  {
    id: 'coalho',
    descPattern: /\bQUEIJO\s+(?:DE\s+)?COALHO\b|\bQJO\s+COALHO\b/,
    allowedNodePatterns: [/\bCOALHO\b/],
  },
  {
    id: 'gouda_gruyere_emmenthal_maasdam',
    descPattern: /\b(?:GOUDA|GRUYERE|EMMENTHAL|EMMENTAL|MAASDAM|ESTEPE)\b/,
    allowedNodePatterns: [/\b(?:GOUDA|GRUYERE|EMMENTHAL|EMMENTAL|MAASDAM|ESTEPE)\b/],
  },
  {
    id: 'gorgonzola_roquefort',
    descPattern: /\b(?:GORGONZOLA|ROQUEFORT|QUEIJO\s+AZUL|QJ\s+AZUL|BLUE\s+CHEESE)\b/,
    allowedNodePatterns: [/\b(?:QUEIJO\s+AZUL|GORGONZOLA|ROQUEFORT)\b/],
  },
  {
    id: 'burrata_cottage',
    descPattern: /\b(?:BURRATA|COTTAGE)\b/,
    allowedNodePatterns: [/\b(?:COTTAGE|BURRATA)\b/],
  },
  {
    id: 'cheddar',
    descPattern: /\bCHEDDAR\b/,
    allowedNodePatterns: [/\b(?:CHEDDAR|PROCESSADO)\b/],
  },
  {
    id: 'fondue',
    descPattern: /\bFONDUE\b/,
    allowedNodePatterns: [/\b(?:FONDUE|PROCESSADO)\b/],
  },
];

const SPECIFIC_PRODUCE_VARIETIES: ReadonlyArray<{
  nodeKey: string;
  requiredSignal: RegExp;
}> = [
  { nodeKey: 'frutas__pera', requiredSignal: /\bPERAS?\b/ },
  { nodeKey: 'frutas__maca', requiredSignal: /\bMACAS?\b/ },
  { nodeKey: 'frutas__banana_prata', requiredSignal: /\bBANANAS?\b/ },
  { nodeKey: 'frutas__banana_nanica', requiredSignal: /\bBANANAS?\b/ },
  { nodeKey: 'frutas__mamao', requiredSignal: /\bMAMAOS?\b|\bPAPAYA\b/ },
  { nodeKey: 'frutas__manga', requiredSignal: /\bMANGAS?\b/ },
  { nodeKey: 'frutas__melancia', requiredSignal: /\bMELANCIAS?\b/ },
  { nodeKey: 'frutas__melao', requiredSignal: /\bMELAO\b|\bMELOES\b/ },
  { nodeKey: 'frutas__abacaxi', requiredSignal: /\bABACAXIS?\b/ },
  { nodeKey: 'frutas__abacate', requiredSignal: /\bABACATES?\b|\bAVOCADO\b/ },
  { nodeKey: 'frutas__kiwi', requiredSignal: /\bKIWIS?\b/ },
  { nodeKey: 'frutas__uva', requiredSignal: /\bUVAS?\b/ },
  { nodeKey: 'frutas__laranja', requiredSignal: /\bLARANJAS?\b/ },
  { nodeKey: 'frutas__pessego', requiredSignal: /\bPESSEGOS?\b|\bNECTARINA\b/ },
  { nodeKey: 'frutas__maracuja', requiredSignal: /\bMARACUJAS?\b/ },
  {
    nodeKey: 'frutas_citricas__limao_taiti',
    requiredSignal: /\bLIMAO\b(?!\s+SICILIANO)/,
  },
  { nodeKey: 'verduras_e_folhosas__rucula', requiredSignal: /\bRUCULAS?\b/ },
  { nodeKey: 'verduras_e_folhosas__alface', requiredSignal: /\bALFACES?\b/ },
  { nodeKey: 'legumes__batata', requiredSignal: /\bBATATAS?\b/ },
  { nodeKey: 'legumes__batata_doce', requiredSignal: /\bBATATA\s+DOCE\b/ },
  { nodeKey: 'legumes__cenoura', requiredSignal: /\bCENOURAS?\b/ },
  { nodeKey: 'legumes__tomate', requiredSignal: /\bTOMATES?\b/ },
  { nodeKey: 'legumes__cebola', requiredSignal: /\bCEBOLAS?\b/ },
  { nodeKey: 'legumes__alho', requiredSignal: /\bALHOS?\b/ },
  { nodeKey: 'legumes__mandioca', requiredSignal: /\b(?:MANDIOCAS?|AIPIM|MACAXEIRA)\b/ },
];

export interface TaxonomyCoherenceInput {
  description?: string | null;
  commercialName?: string | null;
  cleanDisplayName?: string | null;
  ncm?: string | null;
  productTypeKey?: string | null;
  categoriaMacro?: string | null;
  subcategoria?: string | null;
}

export interface TaxonomyCoherenceResult {
  coherent: boolean;
  reason_code: string | null;
  reason: string | null;
}

/**
 * PORTÃO 3 — Valida se a classificação taxonômica atribuída é fisicamente e semanticamente
 * compatível com a descrição e o NCM do produto, impedindo vizinhos errados (ex.: chá em sachê
 * em café em pó, sardinha em atum, brie em queijo azul, batata chips em batata palha,
 * morango/água tônica em pera, brócolis em rúcula, inhame em batata).
 */
export function validateSkuTaxonomyCoherence(
  input: TaxonomyCoherenceInput,
): TaxonomyCoherenceResult {
  const keyLower =
    typeof input.productTypeKey === 'string' ? input.productTypeKey.trim().toLowerCase() : '';
  if (!keyLower) {
    return { coherent: false, reason_code: 'missing_product_type_key', reason: 'product_type_key ausente.' };
  }

  // Primeiro valida escopo de supermercado (NCM / domínio)
  const scope = evaluateSupermarketScopeGate(input);
  if (!scope.in_scope) {
    return {
      coherent: false,
      reason_code: scope.reason_code ?? 'out_of_scope',
      reason: scope.reason,
    };
  }

  const ncm = normalizeNcmDigits(input.ncm);
  const primaryText = [input.description, input.cleanDisplayName, input.commercialName]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join(' ');
  const upper = expandFiscalReceiptText(primaryText);
  if (!upper) {
    return { coherent: true, reason_code: null, reason: null };
  }

  const keyUpper = normalizeFoldedUpper(keyLower.replace(/__/g, ' ').replace(/_/g, ' '));
  const macroUpper = normalizeFoldedUpper(input.categoriaMacro);

  // 1. NCM 33* (higiene/cosméticos) ou 34* (sabões/detergentes) jamais em alimentos/bebidas
  if (ncm.length >= 2) {
    const ch2 = ncm.slice(0, 2);
    const p4 = ncm.slice(0, 4);
    const isFood = isFoodOrBeverageTaxonomyContext({
      categoriaMacro: input.categoriaMacro,
      subcategoria: input.subcategoria,
      productTypeKey: keyLower,
    });
    if (isFood && (ch2 === '33' || ch2 === '34' || p4 === '2828' || p4 === '3808')) {
      return {
        coherent: false,
        reason_code: 'ncm_non_food_in_food_taxonomy',
        reason: `NCM não-alimentar (${ncm}) incompatível com nó alimentar "${keyLower}".`,
      };
    }
    // Chá/mate (0902*) em café, ou café (0901*) em chá
    if (p4 === '0902' && /\bCAFE\b/.test(keyUpper) && !/\bCHA\b/.test(keyUpper)) {
      return {
        coherent: false,
        reason_code: 'ncm_tea_in_coffee',
        reason: `NCM ${ncm} (chá/mate) incompatível com nó de café "${keyLower}".`,
      };
    }
    if (p4 === '0901' && /\bCHA\b/.test(keyUpper) && !/\bCAFE\b/.test(keyUpper)) {
      return {
        coherent: false,
        reason_code: 'ncm_coffee_in_tea',
        reason: `NCM ${ncm} (café) incompatível com nó de chá "${keyLower}".`,
      };
    }
    // Sardinha (160413*) em atum ou atum (160414*) em sardinha
    if (ncm.startsWith('160413') && /\bATUM\b/.test(keyUpper)) {
      return {
        coherent: false,
        reason_code: 'ncm_sardine_in_tuna',
        reason: `NCM ${ncm} (sardinha) incompatível com nó de atum "${keyLower}".`,
      };
    }
    if (ncm.startsWith('160414') && /\bSARDINHA\b/.test(keyUpper)) {
      return {
        coherent: false,
        reason_code: 'ncm_tuna_in_sardine',
        reason: `NCM ${ncm} (atum) incompatível com nó de sardinha "${keyLower}".`,
      };
    }
  }

  // 2. Chá vs Café (sachê/infusão/pronto jamais pode cair em cafe_em_po / cafe_em_capsula)
  const descHasTea = /\b(?:CHA|CAMOMILA|CIDREIRA|ERVA\s+DOCE|HORTELA|HIBISCO|MATE\s+LEAO|MATTE\s+LEAO)\b/.test(upper);
  const descHasCoffee = /\b(?:CAFE|CAPPUCCINO|ESPRESSO|NESPRESSO)\b/.test(upper);
  if (descHasTea && !descHasCoffee && /\bCAFE\b/.test(keyUpper) && !/\bCHA\b/.test(keyUpper)) {
    return {
      coherent: false,
      reason_code: 'tea_classified_as_coffee',
      reason: `Produto de chá ("${primaryText}") classificado incorretamente em nó de café ("${keyLower}").`,
    };
  }
  if (descHasCoffee && !descHasTea && /\bCHA\b/.test(keyUpper) && !/\bCAFE\b/.test(keyUpper)) {
    return {
      coherent: false,
      reason_code: 'coffee_classified_as_tea',
      reason: `Produto de café ("${primaryText}") classificado incorretamente em nó de chá ("${keyLower}").`,
    };
  }
  // Chá seco em sachê/caixa (< 100g) jamais em chas_prontos__* (líquido RTD)
  if (
    keyLower.startsWith('chas_prontos__') &&
    /\b(?:SACHES?|SAQUINHOS?|INFUSAO)\b/.test(upper) &&
    !/\b(?:\d+\s*ML|\d+(?:[.,]\d+)?\s*L\b|LATA|GARRAFA|PET|TETRA\s+PAK)\b/.test(upper)
  ) {
    return {
      coherent: false,
      reason_code: 'dry_tea_sachet_in_rtd_tea',
      reason: `Chá em sachê/infusão ("${primaryText}") incompatível com nó de chá pronto líquido ("${keyLower}").`,
    };
  }
  // Café solúvel / instantâneo / liofilizado / granulado não pode cair em cafe_em_po
  if (
    keyLower === 'cafes_e_chas__cafe_em_po' &&
    /\b(?:SOLUVEL|INSTANTANE[OA]|LIOFILIZAD[OA]|GRANULAD[OA]|CAPPUCCINO|CAPUCCINO)\b/.test(upper)
  ) {
    return {
      coherent: false,
      reason_code: 'soluble_coffee_in_ground_coffee',
      reason: `Café solúvel/instantâneo ("${primaryText}") incompatível com nó de café em pó ("${keyLower}").`,
    };
  }
  if (
    keyLower === 'cafes_e_chas__cafe_soluvel' &&
    /\b(?:TORRADO\s+E\s+MOIDO|EM\s+GRAOS?|CAPSULAS?)\b/.test(upper) &&
    !/\b(?:SOLUVEL|INSTANTANE[OA]|LIOFILIZAD[OA]|GRANULAD[OA])\b/.test(upper)
  ) {
    return {
      coherent: false,
      reason_code: 'ground_or_capsule_coffee_in_soluble_coffee',
      reason: `Café torrado/moído/cápsula ("${primaryText}") incompatível com nó de café solúvel ("${keyLower}").`,
    };
  }
  // Azeitona em conserva não pode receber tapenade, antepasto, bruschetta, pesto ou patê/pasta
  if (
    keyLower === 'conservas_vegetais__azeitona' &&
    /\b(?:TAPENADE|ANTEPASTOS?|BRUSCHETTAS?|PESTO|PASTAS?\s+DE\s+AZEITONAS?|PATES?(?:\s+DE\s+AZEITONAS?)?|CREMES?\s+DE\s+AZEITONAS?|CAPONATAS?)\b/.test(
      upper,
    )
  ) {
    return {
      coherent: false,
      reason_code: 'spread_or_antepasto_in_azeitona',
      reason: `Antepasto/pasta/pesto ("${primaryText}") incompatível com nó de azeitona em conserva ("${keyLower}").`,
    };
  }

  // 3. Sardinha vs Atum
  const descHasSardine = /\bSARDINHAS?\b/.test(upper);
  const descHasTuna = /\bATUM\b|\bATUNS\b/.test(upper);
  if (descHasSardine && !descHasTuna && /\bATUM\b/.test(keyUpper)) {
    return {
      coherent: false,
      reason_code: 'sardine_classified_as_tuna',
      reason: `Sardinha ("${primaryText}") incompatível com nó de Atum ("${keyLower}").`,
    };
  }
  if (descHasTuna && !descHasSardine && /\bSARDINHA\b/.test(keyUpper)) {
    return {
      coherent: false,
      reason_code: 'tuna_classified_as_sardine',
      reason: `Atum ("${primaryText}") incompatível com nó de Sardinha ("${keyLower}").`,
    };
  }

  // 4. Formatos de Batata: Chips/Ondulada/Tubo ≠ Batata Palha ≠ Batata in natura
  const descIsPotatoChips =
    /\b(?:BATATA\s+(?:CHIPS|ONDULADA|FRITA\s+ONDULADA|TUBO)|PRINGLES|RUFFLES|LAYS|SENSACOES)\b/.test(upper) &&
    !/\bBATATA\s+PALHA\b/.test(upper);
  const descIsBatataPalha = /\bBATATA\s+PALHA\b/.test(upper);
  if (descIsPotatoChips && keyLower.includes('batata_palha')) {
    return {
      coherent: false,
      reason_code: 'potato_chips_in_batata_palha',
      reason: `Batata chips ("${primaryText}") incompatível com nó de Batata Palha ("${keyLower}").`,
    };
  }
  if (descIsBatataPalha && (keyLower.includes('batata_chips') || keyLower === 'legumes__batata')) {
    return {
      coherent: false,
      reason_code: 'batata_palha_mismatch',
      reason: `Batata palha ("${primaryText}") incompatível com "${keyLower}".`,
    };
  }
  if (descIsPotatoChips && keyLower === 'legumes__batata') {
    return {
      coherent: false,
      reason_code: 'potato_chips_in_fresh_potato',
      reason: `Batata chips industrializada ("${primaryText}") incompatível com batata fresca ("${keyLower}").`,
    };
  }

  // 5. Variedades específicas de Queijos (Brie, Coalho, Gouda, Gorgonzola, Fondue, etc.)
  if (keyLower.startsWith('queijos__')) {
    for (const rule of SPECIFIC_CHEESE_VARIETIES) {
      if (rule.descPattern.test(upper)) {
        const nodeAllowed = rule.allowedNodePatterns.some((pat) => pat.test(keyUpper));
        if (!nodeAllowed) {
          return {
            coherent: false,
            reason_code: `cheese_variety_mismatch_${rule.id}`,
            reason: `Variedade de queijo ("${primaryText}") incompatível com nó específico "${keyLower}".`,
          };
        }
      }
    }
    // Se o nó é queijo_azul, exige menção a queijo azul / gorgonzola / roquefort
    if (
      keyLower === 'queijos__queijo_azul' &&
      !/\b(?:QUEIJO\s+AZUL|QJ\s+AZUL|BLUE\s+CHEESE|GORGONZOLA|ROQUEFORT)\b/.test(upper)
    ) {
      return {
        coherent: false,
        reason_code: 'non_blue_cheese_in_queijo_azul',
        reason: `Item ("${primaryText}") não é queijo azul/gorgonzola/roquefort para o nó "${keyLower}".`,
      };
    }
  }

  // 6. Bebidas / Industrializados / Suplementos / Snacks jamais podem entrar em Hortifrúti in natura
  if (
    macroUpper.includes('HORTIFRUTI') ||
    keyLower.startsWith('frutas__') ||
    keyLower.startsWith('frutas_citricas__') ||
    keyLower.startsWith('legumes__') ||
    keyLower.startsWith('verduras_e_folhosas__') ||
    keyLower.startsWith('folhosos_e_verduras__') ||
    keyLower.startsWith('verduras__')
  ) {
    const produceUpper = (/^\s*TOMATES?\b.*\bPARA\s+(?:MOLHO|MASSA)\b/.test(upper)
      ? upper.replace(/\s+\bPARA\s+(?:MOLHO|MASSA)\b.*$/, '').trim()
      : upper
    )
      .replace(/\b(?:BATATA|ERVA|PIMENTA)\s+DOCE\b/g, ' ')
      .replace(/\bCOUVE\s+MANTEIGA\b/g, ' ');
    if (
      /\b(?:AGUA\s+TONICA|AGUA\s+DE\s+COCO|LEITE\s+DE\s+COCO|OLEO\s+DE\s+COCO|COCO\s+RALADO|REFRIGERANTE|REFRI|SUCO|SUCOS|NECTAR|CHA|CHAS|INFUSAO|CERVEJA|VINHO|ESPUMANTE|SIDRA|CIDRA|VODKA|GIN|LICOR|KOMBUCHA|KEFIR|ENERGETICO|ISOTONICO|SMOOTHIE|VITAMINA|BEBIDA\s+LACTEA|BEBIDA|BEBIDAS|SHAKE|SHAKES|WHEY|WHEYFER|COLAGENO|COLLAGEN|PROTEINA|PROTEINAS|PROTEIN|PROTEIC[OA]|IOGURTE|IOGURTES|BISCOITO|BISCOITOS|BOLACHA|BOLACHAS|WAFER|WAFERS|COOKIE|COOKIES|CHIPS|CHIP|CRISPY|SALGADINHO|SALGADINHOS|SNACK|SNACKS|APERITIVO|APERITIVOS|TORRESMO|TORRESMOS|BATATA\s+(?:FRITA|PALHA|CHIPS|ONDULADA|TUBO)|EM\s+TUBO|TUBO|MASSA|MASSAS|MACARRAO|FUSILLI|PENNE|ESPAGUETE|SPAGHETTI|TALHARIM|NHOQUE|RAVIOLI|CAPELETTI|LASANHA|CANELONE|RONDELLI|SORVETE|PICOL[EE]|MOUSSE|GELEIA|COMPOTA|CALDA|CHUTNEY|GOIABADA|BANANADA|COCADA|PUDIM|FLAN|SOBREMESA|SOBREMESAS|PAPINHA|DOCE|DOCES|BOLO|BOLOS|TORTA|TORTAS|TORTINHA|QUICHE|EMPADA|EMPADAO|PASTEL|PASTEIS|ESFIHA|ESFIRRA|PIZZA|PAO|PAES|BAGUETE|FOCACCIA|CIABATTA|CROISSANT|WRAP|SANDUICHE|MARMITA|MARMITAS|MARMITEX|PRATO\s+PRONTO|REFEICAO\s+PRONTA|ESCONDIDINHO|RISOTO|RISOTTO|BOLINHO|BOLINHOS|CROQUETE|COXINHA|KIBE|QUIBE|HAMBURGUER|BURGER|ALMONDEGA|EMPANAD[OA]|CONGELAD[OA]S?|MOLHO|MOLHOS|PESTO|ANTEPASTO|ANTEPASTOS|CAPONATA|TAPENADE|BRUSCHETTA|GUACAMOLE|HOMUS|HUMMUS|PATE|PATES|PASTA\s+DE|CREME\s+DE|SOPA|SOPAS|CALDO|CALDOS|PURE|PURES|CONSERVA|CONSERVAS|PICLES|PICKLES|PASSATA|EXTRATO|POLPA|KETCHUP|CATCHUP|PELATI|PELAD[OA]S?|TEMPERO|TEMPEROS|VINAGRE|AZEITE|FARINHA|FAROFA|GRANOLA|DESIDRATAD[OA]S?|LIOFILIZAD[OA]S?|CRISTALIZAD[OA]S?|CARAMELIZAD[OA]S?|PASSA|PASSAS|EM\s+PO|SABOR|AROMATIZAD[OA]|PANETONE|PANETTONE|CHOCOLATE|CHOCOLATES|BOMBOM|BALA|BALAS|GOMA|GOMAS|MARSHMALLOW|SUPLEMENTO|SUPLEMENTOS|BARRINHA|BARRA\s+(?:DE\s+)?PROTEINA|SABONETE|SHAMPOO|DESODORANTE|DETERGENTE|AMACIANTE)\b/.test(
        produceUpper,
      )
    ) {
      return {
        coherent: false,
        reason_code: 'processed_or_beverage_in_fresh_produce',
        reason: `Produto industrializado/bebida/suplemento/snack ("${primaryText}") incompatível com nó de Hortifrúti in natura ("${keyLower}").`,
      };
    }

    for (const rule of SPECIFIC_PRODUCE_VARIETIES) {
      if (keyLower === rule.nodeKey && !rule.requiredSignal.test(upper)) {
        return {
          coherent: false,
          reason_code: 'produce_variety_mismatch',
          reason: `Item de hortifrúti ("${primaryText}") não corresponde à espécie do nó "${keyLower}".`,
        };
      }
    }
  }

  // 6B. Pescados: `pescados_e_frutos_do_mar__salmao` exige menção explícita a SALMAO
  if (keyLower === 'pescados_e_frutos_do_mar__salmao' && !/\bSALMAO\b/.test(upper)) {
    return {
      coherent: false,
      reason_code: 'non_salmon_in_salmao',
      reason: `Pescado/fruto do mar ("${primaryText}") não contém menção explícita a salmão para o nó "${keyLower}".`,
    };
  }

  // 6C. Açougue in natura vs Refeição/Marmita Pronta
  if (
    keyLower.startsWith('carnes_bovinas__') ||
    keyLower.startsWith('carnes_suinas__') ||
    keyLower.startsWith('aves__')
  ) {
    if (
      /\b(?:MARMITA|MARMITAS|MARMITEX|PRATO\s+PRONTO|PRATOS\s+PRONTOS|REFEICAO\s+PRONTA|LASANHA|LASANHAS|ESCONDIDINHO|ESCONDIDINHOS|ARROZ|FEIJAO|PURE|PURES|YAKISOBA|YAKISSOBA|RISOTO|RISOTTO|CANELONE|RONDELLI|RAVIOLI|NHOQUE|MACARRAO|ESPAGUETE|PENNE|FUSILLI|GUIOZA|GYOZA|LIV\s*UP|LIVUP)\b/.test(
        upper,
      )
    ) {
      return {
        coherent: false,
        reason_code: 'ready_meal_in_raw_meat',
        reason: `Refeição/marmita pronta ("${primaryText}") incompatível com nó de carne/ave in natura ("${keyLower}").`,
      };
    }
  }

  // 6D. Falsos positivos em Alimentos Pet ("língua de gato", "patrulha canina", chocolate/confeitaria/alimentos humanos)
  if (keyLower.startsWith('alimentos_pet__') || keyLower.startsWith('higiene_pet__')) {
    const isHardNonPet =
      /\b(?:LINGUA\s+(?:DE\s+)?GATO|LANGUE\s+DE\s+CHAT|PATRULHA\s+CANINA|CHOC|CHOCO|CHOCOLATE|CHOCOLATES|CHOCOTONE|CACAU|CACAO|BOMBOM|BOMBONS|TRUFA|TRUFAS|TABLETE|TABLETES|PRALINE|GIANDUIA|ALFAJOR|BRIGADEIRO|BROWNIE|DRAGEAD[OA]S?|CONFEITOS?|PASCOA|MARSHMALLOW|PACOCA|CAFE|SUPERCAFE|SUPERCOFFEE|SUPLEMENTO|SUPLEMENTOS|PANETONE|PANETTONE|ACHOCOLATADO)\b/.test(
        upper,
      );
    const isHumanBiscuit =
      /\b(?:BISCOITO|BISCOITOS|BOLACHA|BOLACHAS|WAFER|COOKIE|COOKIES)\b/.test(upper) &&
      !/\b(?:RACAO|RACOES|PETSHOP|PETISCO\s+(?:PARA\s+)?(?:CAES|CACHORROS?|GATOS)|BISCOITOS?\s+(?:CANINO|FELINO))\b/.test(
        upper,
      ) &&
      !/\bBISCOITOS?\b.*\bPARA\s+(?:CAES|CACHORROS?|GATOS)\b/.test(upper);
    if (isHardNonPet || isHumanBiscuit) {
      return {
        coherent: false,
        reason_code: 'human_food_in_pet',
        reason: `Produto humano/expressão idiomática ("${primaryText}") incompatível com nó pet ("${keyLower}").`,
      };
    }
  }

  // 6E. "Flor de sal" ou "sal" como sabor/ingrediente fora de tempero em `molhos_e_temperos__sal_grosso_churrasco`
  if (keyLower === 'molhos_e_temperos__sal_grosso_churrasco') {
    const saltUpper = /^\s*SAL\b/.test(upper)
      ? upper.replace(/\s+\bPARA\s+.*$/, '').trim()
      : upper;
    if (
      /\b(?:CAFE|SUPERCAFE|SUPERCOFFEE|SNACK|SNACKS|BISCOITO|BISCOITOS|BOLACHA|BOLACHAS|CHOCOLATE|CHOCOLATES|BOMBOM|TRUFA|PIPOCA|PIPOCAS|CARAMELO|CARAMELIZAD[OA]|AMENDOIM|CASTANHA|CHIPS|SALGADINHO|SORVETE|MANTEIGA|BARRA|BARRINHA|COOKIE|WAFER|GRANOLA)\b/.test(
        saltUpper,
      )
    ) {
      return {
        coherent: false,
        reason_code: 'salt_flavor_in_sal_grosso',
        reason: `Produto saborizado com sal/flor de sal ("${primaryText}") incompatível com nó de sal grosso ("${keyLower}").`,
      };
    }
  }

  // 6F. Lenço umedecido infantil vs cosmético / removedor de esmalte / adulto-geriátrico
  if (
    keyLower === 'cuidados_bebe__lenco_umedecido' &&
    /\b(?:REMOVEDOR(?:\s+DE\s+ESMALTE)?|ESMALTE|ESMALTES|ACETONA|DEMAQUILANTE|FACIAL|MAQUIAGEM|SENIOR|SENIORES|ADULTO|ADULTOS|GERIATRIC[OA]|INCONTINENCIA|DESINFETANTE|SUPERFICIE|INTIMO|ANTISSEPTICO|MICELAR)\b/.test(
      upper,
    )
  ) {
    return {
      coherent: false,
      reason_code: 'non_baby_wipe_in_cuidados_bebe',
      reason: `Lenço cosmético/adulto/limpeza ("${primaryText}") incompatível com lenço umedecido infantil ("${keyLower}").`,
    };
  }

  // 6G. Filtro de papel / coador de café jamais em papel higiênico
  if (
    keyLower === 'papeis_sanitarios__papel_higienico' &&
    /\b(?:FILTRO\s+(?:DE\s+)?PAPEL|FILTROS?\s+(?:DE\s+|PARA\s+)?CAFE|PAPEL\s+FILTRO|COADOR(?:ES)?)\b/.test(
      upper,
    )
  ) {
    return {
      coherent: false,
      reason_code: 'coffee_filter_in_toilet_paper',
      reason: `Filtro de papel/coador ("${primaryText}") incompatível com papel higiênico ("${keyLower}").`,
    };
  }

  // 7. Lava-louças: Detergente Líquido de Pia ≠ Detergente para Máquina de Lavar Louças (pó, tablete, cápsula, pod)
  if (isLiquidSinkDetergentTaxonomyKey(keyLower) && hasDishwasherMachineOrSolidSignal(primaryText)) {
    return {
      coherent: false,
      reason_code: 'dishwasher_machine_in_liquid_detergent',
      reason: `Detergente sólido/para máquina de lavar louças ("${primaryText}") incompatível com nó de detergente líquido de pia ("${keyLower}").`,
    };
  }
  if (
    isDishwasherMachineTaxonomyKey(keyLower) &&
    hasManualLiquidSinkDetergentSignal(primaryText)
  ) {
    return {
      coherent: false,
      reason_code: 'liquid_sink_detergent_in_dishwasher_machine',
      reason: `Detergente líquido de pia ("${primaryText}") incompatível com nó de máquina de lavar louças ("${keyLower}").`,
    };
  }

  return { coherent: true, reason_code: null, reason: null };
}

export function isDishwasherMachineTaxonomyKey(productTypeKey: string | null | undefined): boolean {
  const key = (productTypeKey ?? '').trim().toLowerCase();
  if (!key) return false;
  return (
    key.includes('detergente_para_maquina') ||
    key.includes('detergente_maquina') ||
    key.includes('lava_loucas_maquina') ||
    key.includes('pastilha_lava_loucas') ||
    key.includes('detergente_em_po') ||
    key === 'lava_loucas__tablete' ||
    key === 'lava_loucas__capsula'
  );
}

export function isLiquidSinkDetergentTaxonomyKey(
  productTypeKey: string | null | undefined,
): boolean {
  const key = (productTypeKey ?? '').trim().toLowerCase();
  if (!key) return false;
  return (
    key === 'lava_loucas__detergente_liquido' ||
    key === 'lava_loucas__detergente' ||
    key === 'limpeza.detergente'
  );
}

export function hasDishwasherMachineOrSolidSignal(
  rawText: string | null | undefined,
): boolean {
  const upper = expandFiscalReceiptText(rawText ?? '');
  if (!upper) return false;
  if (/\b(?:LAVA\s+ROUPAS?|SABAO\s+EM\s+PO)\b/.test(upper) && !/\bLAVA[\s-]*LOUCAS?\b/.test(upper)) {
    return false;
  }
  const hasDishwasherContext = /\b(?:DETERGENTE|LAVA[\s-]*LOUCAS?)\b/.test(upper);
  const hasMachineOrSolidFormat =
    /\b(?:MAQUINA|EM\s+PO|PO\s+PARA|POWDER|TABLETE(?:S)?|CAPSULA(?:S)?|POD(?:S)?|PASTILHA(?:S)?|AUTOMATICA|ALL\s+IN\s+ONE|QUANTUM)\b/.test(
      upper,
    );
  if (hasDishwasherContext && hasMachineOrSolidFormat) {
    return true;
  }
  // Também detecta formatos sólidos/máquina explicitamente ligados a máquina de lavar louças
  return /\b(?:MAQUINA\s+DE\s+LAVAR\s+LOUCAS?|PARA\s+MAQUINA.*LOUCAS?)\b/.test(upper);
}

export function hasManualLiquidSinkDetergentSignal(
  rawText: string | null | undefined,
): boolean {
  const upper = expandFiscalReceiptText(rawText ?? '');
  if (!upper) return false;
  if (hasDishwasherMachineOrSolidSignal(upper)) return false;
  const normalizedNoNetWt = upper
    .replace(/\bPESO\s+LIQ(?:UIDO)?\b/g, ' ')
    .replace(/\bCONT(?:EUDO)?\s+LIQ(?:UIDO)?\b/g, ' ');
  return (
    /\b(?:DETERGENTE\s+LIQ(?:UIDO)?|LAVA[\s-]*LOUCAS?\s+LIQ(?:UIDO)?|DETERGENTE\s+(?:NEUTRO|MACA|COCO|LIMAO|CLEAR|CRYSTAL|CAPIM\s+LIMAO|FRANGO|AZUL))\b/.test(
      normalizedNoNetWt,
    ) ||
    (/\b(?:DETERGENTE|LAVA[\s-]*LOUCAS?)\b/.test(normalizedNoNetWt) &&
      /\bLIQ(?:UIDO)?\b/.test(normalizedNoNetWt))
  );
}

// =============================================================================
// PORTÃO 4 — TRAVA DE COERÊNCIA SEMÂNTICA NO ENRIQUECIMENTO `store_lookup`
// =============================================================================

export type StoreLookupDomainGroup =
  | 'food_beverage'
  | 'cleaning_laundry'
  | 'personal_hygiene'
  | 'paper_disposables'
  | 'pet'
  | 'other';

const CLEANING_DOMAIN_SIGNAL =
  /\b(?:SABAO\s+(?:EM\s+)?PO|SABAO\s+LIQUIDO|LAVA\s*-?\s*ROUPAS?|LAVA\s*-?\s*LOUCAS?|AMACIANTE|DETERGENTE|AGUA\s+SANITARIA|ALVEJANTE|TIRA\s+MANCHAS|DESINFETANTE|LIMPADOR|MULTIUSO|LIMPEZA|LAVANDERIA|SANEANTES?|DESENGORDURANTE|LUSTRA\s+MOVEIS|INSETICIDA|REPELENTE)\b/;

const PAPER_DISPOSABLES_DOMAIN_SIGNAL =
  /\b(?:TOALHA\s+(?:DE\s+)?PAPEL|PAPEL\s+TOALHA|PAPEL\s+HIGIENICO|GUARDANAPO|FILTRO\s+DE\s+PAPEL|PAPEL\s+ALUMINIO|FILME\s+PVC|SACO\s+DE\s+LIXO)\b/;

const PERSONAL_HYGIENE_DOMAIN_SIGNAL =
  /\b(?:SHAMPOO|XAMPU|CONDICIONADOR|SABONETE|DESODORANTE|DEO\s+AERO|ANTITRANSPIRANTE|CREME\s+DENTAL|PASTA\s+DE\s+DENTE|ENXAGUANTE\s+BUCAL|FIO\s+DENTAL|ESCOVA\s+DENTAL|ABSORVENTE|FRALDA|LENCO\s+UMEDECIDO|PROTETOR\s+SOLAR|HIDRATANTE|PERFUMARIA|HIGIENE\s+PESSOAL)\b/;

const PET_DOMAIN_SIGNAL =
  /\b(?:RACAO|PETISCO\s+PARA\s+(?:CAES|GATOS)|ALIMENTO\s+(?:UMIDO|SECO)\s+PARA\s+(?:CAES|GATOS)|AREIA\s+SANITARIA|TAPETE\s+HIGIENICO|PET\s*SHOP)\b/;

const FOOD_BEVERAGE_DOMAIN_SIGNAL =
  /\b(?:ACAI|SORVETE|ARROZ|FEIJAO|MACARRAO|MASSA|QUEIJO|LEITE|IOGURTE|MANTEIGA|MARGARINA|REQUEIJAO|PAO|BISCOITO|BOLACHA|CHOCOLATE|CAFE|CHA|SUCO|NECTAR|REFRIGERANTE|AGUA\s+MINERAL|AGUA\s+DE\s+COCO|CERVEJA|VINHO|CARNE|FRANGO|PEIXE|ATUM|SARDINHA|CAMARAO|OVO|OVOS|AZEITE|VINAGRE|MOLHO|ACUCAR|SAL|FARINHA|AVEIA|GRANOLA|FRUTA|LEGUME|VERDURA|MERCEARIA|LATICINIOS|HORTIFRUTI|PADARIA|ACOUGUE|BEBIDAS|CONFEITARIA)\b/;

function inferStoreLookupDomain(params: {
  text: string;
  macroOrPath?: string | null;
  productTypeKey?: string | null;
}): StoreLookupDomainGroup {
  const combined = `${expandFiscalReceiptText(params.text)} ${normalizeFoldedUpper(params.macroOrPath)} ${normalizeFoldedUpper(params.productTypeKey)}`;
  if (PET_DOMAIN_SIGNAL.test(combined)) return 'pet';
  if (PAPER_DISPOSABLES_DOMAIN_SIGNAL.test(combined)) return 'paper_disposables';
  if (CLEANING_DOMAIN_SIGNAL.test(combined)) return 'cleaning_laundry';
  if (PERSONAL_HYGIENE_DOMAIN_SIGNAL.test(combined)) return 'personal_hygiene';
  if (FOOD_BEVERAGE_DOMAIN_SIGNAL.test(combined)) return 'food_beverage';
  return 'other';
}

const EXTENDED_KNOWN_BRAND_PATTERNS: ReadonlyArray<{ canonical: string; pattern: RegExp }> = [
  { canonical: 'SCALA', pattern: /\bSCALA\b/ },
  { canonical: 'KITCHEN', pattern: /\bKITCHEN\b/ },
  { canonical: 'SNOB', pattern: /\bSNOB\b/ },
  { canonical: 'SCOTT', pattern: /\bSCOTT\b/ },
  { canonical: 'MILI', pattern: /\bMILI\b/ },
  { canonical: 'SOFTYS', pattern: /\bSOFTYS\b/ },
  { canonical: 'ELITE', pattern: /\bELITE\b/ },
  { canonical: 'HOEGAARDEN', pattern: /\bHOEGAARDEN\b/ },
  { canonical: 'STARBUCKS', pattern: /\bSTARBUCKS\b/ },
  { canonical: 'NESCAFE', pattern: /\bNESCAFE\b/ },
  { canonical: 'FORNO DE MINAS', pattern: /\b(?:FORNO\s+DE\s+MINAS|F\s*\.?\s*MIN(?:AS)?)\b/ },
  { canonical: 'LETTI', pattern: /\bLETTI\b/ },
  { canonical: 'MATTE LEAO', pattern: /\b(?:MATTE\s+LEAO|MATE\s+LEAO|CHA\s+LEAO)\b/ },
  { canonical: 'CHA RIO', pattern: /\bCHA\s*(?:VERDE\s*)?RIO\b/ },
  { canonical: 'HORTIFRUTI', pattern: /\bHORTIFRUTI\b|\bNATURAL\s+DA\s+TERRA\b/ },
  { canonical: 'LINDOYA', pattern: /\bLINDOYA\b/ },
  { canonical: 'MINALBA', pattern: /\bMINALBA\b/ },
  { canonical: 'BONAFONT', pattern: /\bBONAFONT\b/ },
  { canonical: 'CRYSTAL', pattern: /\bCRYSTAL\b/ },
  { canonical: 'SAO LOURENCO', pattern: /\bSAO\s+LOURENCO\b/ },
  { canonical: 'PRATA', pattern: /\bAGUA\b.*\bPRATA\b|\bPRATA\b.*\bAGUA\b/ },
  { canonical: 'SAN PELLEGRINO', pattern: /\b(?:SAN|S\.?)\s*PELLEGRINO\b/ },
  { canonical: 'PERRIER', pattern: /\bPERRIER\b/ },
  { canonical: 'BRILHANTE', pattern: /\bBRILHANTE\b/ },
  { canonical: 'TIXAN', pattern: /\bTIXAN\b/ },
  { canonical: 'MON BIJOU', pattern: /\bMON\s+BIJOU\b/ },
  { canonical: 'GIRANDO SOL', pattern: /\bGIRANDO\s+SOL\b/ },
  { canonical: 'SUPER CANDIDA', pattern: /\b(?:SUPER\s+)?CANDIDA\b/ },
  { canonical: 'ELMA CHIPS', pattern: /\b(?:ELMA\s+CHIPS|RUFFLES|DORITOS|CHEETOS|FANDANGOS|LAYS)\b/ },
  { canonical: 'PRINGLES', pattern: /\bPRINGLES\b/ },
  { canonical: 'YOPRO', pattern: /\bYOPRO\b/ },
  { canonical: 'DONA BENTA', pattern: /\b(?:DONA\s+BENTA|DO\s+BEN)\b/ },
  { canonical: 'NISSIN', pattern: /\bNISSIN\b/ },
  { canonical: 'MAGUARY', pattern: /\bMAGUARY\b/ },
  { canonical: 'DR OETKER', pattern: /\bDR\.?\s*OETKER\b/ },
];

const BRAND_RESIDUAL_STOPWORDS = new Set<string>([
  'DE', 'DA', 'DO', 'DAS', 'DOS', 'COM', 'SEM', 'PARA', 'POR', 'EM', 'NO', 'NA',
  'UN', 'UNID', 'UNIDADE', 'UNIDADES', 'KG', 'GR', 'GRAMAS', 'ML', 'LT', 'LITRO', 'LITROS',
  'PCT', 'PACOTE', 'CX', 'CAIXA', 'LATA', 'GARRAFA', 'PET', 'VIDRO', 'TP', 'TETRA', 'PAK',
  'FOLHAS', 'FLS', 'ROLOS', 'ROLO', 'C', 'M', 'MTS', 'CM', 'MM',
  'TOALHA', 'PAPEL', 'HIGIENICO', 'GUARDANAPO', 'BRANCA', 'BRANCO', 'DUPLA', 'TRIPLA', 'NEUTRO',
  'SABAO', 'LAVA', 'ROUPAS', 'ROUPA', 'LOUCAS', 'LOUCA', 'PO', 'LIQUIDO', 'LIQUIDA', 'AMACIANTE', 'DETERGENTE',
  'AGUA', 'MINERAL', 'NATURAL', 'GAS', 'GASEIFICADA', 'GELADA', 'FONTE',
  'LEITE', 'INTEGRAL', 'DESNATADO', 'SEMIDESNATADO', 'UHT', 'LONGA', 'VIDA', 'ZERO', 'LACTOSE', 'TIPO',
  'QUEIJO', 'MUSSARELA', 'PRATO', 'PARMESAO', 'MINAS', 'FRESCAL', 'PADRAO', 'FATIADO', 'RALADO', 'CREME', 'RICOTA',
  'IOGURTE', 'BEBIDA', 'LACTEA', 'FERMENTADO', 'PROTEICO', 'PROTEICA', 'MORANGO', 'BAUNILHA', 'CHOCOLATE',
  'CAFE', 'TORRADO', 'MOIDO', 'SOLUVEL', 'CAPSULA', 'CAPSULAS', 'TRADICIONAL', 'EXTRA', 'FORTE', 'GOURMET',
  'CHA', 'VERDE', 'MATE', 'PRETO', 'CAMOMILA', 'LIMAO', 'SICILIANO', 'PESSEGO',
  'CERVEJA', 'PURO', 'MALTE', 'LAGER', 'PILSEN', 'BELGA', 'LONG', 'NECK', 'ALCOOL',
  'REFRIGERANTE', 'REFRIG', 'GUARANA', 'COLA', 'DIET', 'LIGHT', 'ACUCAR',
  'MACARRAO', 'MASSA', 'SEMOLA', 'TRIGO', 'DURO', 'OVOS', 'ESPAGUETE', 'FUSILLI', 'PENNE', 'PARAFUSO', 'GLUTEN',
  'ARROZ', 'FEIJAO', 'CARIOCA', 'PRETO', 'BISCOITO', 'BOLACHA', 'PAO', 'FORMA', 'OVO', 'OVOS', 'CAIPIRA',
]);

function resolveKnownBrand(text: string, explicitBrand?: string | null): string | null {
  const fromBase = extractCanonicalBrandFromText(text, explicitBrand);
  if (fromBase) return fromBase;

  const sources = [explicitBrand ?? '', text].filter((s) => s.trim().length > 0);
  for (const src of sources) {
    const upper = expandFiscalReceiptText(src);
    for (const entry of EXTENDED_KNOWN_BRAND_PATTERNS) {
      if (entry.pattern.test(upper)) {
        return entry.canonical;
      }
    }
  }
  return null;
}

function areBrandsEquivalentOrRelated(brandA: string, brandB: string): boolean {
  const normA = normalizeFoldedUpper(brandA).replace(/[^A-Z0-9]+/g, ' ').trim();
  const normB = normalizeFoldedUpper(brandB).replace(/[^A-Z0-9]+/g, ' ').trim();
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (normA.includes(normB) || normB.includes(normA)) return true;

  // Parent/sub-brand pairs legítimos
  const relatedGroups: ReadonlyArray<ReadonlySet<string>> = [
    new Set(['ELMA CHIPS', 'PEPSICO', 'RUFFLES', 'DORITOS', 'LAYS', 'CHEETOS']),
    new Set(['DANONE', 'ACTIVIA', 'YOPRO', 'DANONINHO', 'CORPUS']),
    new Set(['NESTLE', 'NESCAU', 'MOÇA', 'MOCA', 'NINHO', 'MOLICO', 'KITKAT']),
    new Set(['COCA COLA', 'COCA-COLA', 'SCHWEPPES', 'FANTA', 'SPRITE', 'CRYSTAL']),
    new Set(['GUARANA ANTARCTICA', 'ANTARCTICA']),
    new Set(['YPE', 'TIXAN']),
    new Set(['OMO', 'UNILEVER', 'BRILHANTE', 'COMFORT']),
  ];
  for (const grp of relatedGroups) {
    if (grp.has(normA) && grp.has(normB)) return true;
  }
  return false;
}

function extractCriticalQualifiers(rawText: string, taxonomyContext?: string): {
  carbonation: 'com_gas' | 'sem_gas' | null;
  sugarFree: boolean;
  sugarExplicitRegular: boolean;
  lactoseFree: boolean;
  glutenFree: boolean;
  physicalState: 'po' | 'liquido' | null;
} {
  const upper = expandFiscalReceiptText(rawText);
  const ctxUpper = normalizeFoldedUpper(taxonomyContext);
  const combined = `${upper} ${ctxUpper}`;

  let carbonation: 'com_gas' | 'sem_gas' | null = null;
  if (/\b(?:COM\s+GAS|C\/\s*GAS|GASEIFICAD[OA])\b/.test(combined)) {
    carbonation = 'com_gas';
  } else if (
    /\b(?:SEM\s+GAS|S\/\s*GAS|NAO\s+GASEIFICAD[OA])\b/.test(combined) ||
    (/\bAGUA\s+(?:MINERAL\s+)?NATURAL\b/.test(upper) && !/\b(?:COM\s+GAS|C\/\s*GAS|GASEIFICAD)\b/.test(combined))
  ) {
    carbonation = 'sem_gas';
  }

  // Remove "zero lactose" / "sem lactose" / "zero alcool" / "sem alcool" antes de testar zero açúcar
  const strippedForSugar = upper
    .replace(/\b(?:ZERO|SEM|S\/)\s+LACTOSE\b/g, ' ')
    .replace(/\b(?:ZERO|SEM|S\/)\s+ALCOOL\b/g, ' ')
    .replace(/\b(?:ZERO|SEM|S\/)\s+GLUTEN\b/g, ' ')
    .replace(/\b(?:ZERO|SEM|S\/)\s+SODIO\b/g, ' ')
    .replace(/\b(?:ZERO|SEM|S\/)\s+SAL\b/g, ' ');

  const sugarFree = /\b(?:ZERO\s+ACUCAR|SEM\s+(?:ADICAO\s+DE\s+)?ACUCAR|S\/\s*ACUCAR|SUGAR\s+FREE|DIET|ZERO)\b/.test(
    strippedForSugar,
  );
  const sugarExplicitRegular = /\b(?:COM\s+ACUCAR|TRADICIONAL|CLASSIC|ORIGINAL)\b/.test(strippedForSugar) && !sugarFree;

  const lactoseFree = /\b(?:SEM\s+LACTOSE|ZERO\s+LACTOSE|S\/\s*LACTOSE|NOLAC|LACFREE)\b/.test(upper);
  const glutenFree = /\b(?:SEM\s+GLUTEN|ZERO\s+GLUTEN|S\/\s*GLUTEN|GLUTEN\s+FREE)\b/.test(upper);

  let physicalState: 'po' | 'liquido' | null = null;
  const hasPowder = /\b(?:EM\s+PO|SABAO\s+PO|ROUPAS?\s+PO|LEITE\s+PO|TORRADO\s+E?\s*MOIDO|CAFE\s+MOIDO)\b/.test(upper);
  const hasLiquid =
    /\b(?:LIQUIDO|LIQUIDA|SABAO\s+LIQ|LAVA\s+ROUPAS?\s+LIQ|BEBIDA\s+LACTEA|LEITE\s+UHT|LEITE\s+LONGA\s+VIDA)\b/.test(
      upper,
    );
  if (hasPowder && !hasLiquid) {
    physicalState = 'po';
  } else if (hasLiquid && !hasPowder) {
    physicalState = 'liquido';
  }

  return {
    carbonation,
    sugarFree,
    sugarExplicitRegular,
    lactoseFree,
    glutenFree,
    physicalState,
  };
}

export interface StoreLookupCoherenceInput {
  originalDescription: string;
  originalBrand?: string | null;
  categoriaMacro?: string | null;
  subcategoria?: string | null;
  productTypeKey?: string | null;
  canonicalName?: string | null;
  ncm?: string | null;
  fromExactSefazGtin?: boolean;
  candidateName: string;
  candidateBrand?: string | null;
  candidateCategoryPath?: string | null;
}

export interface StoreLookupCoherenceResult {
  coherent: boolean;
  lock_triggered:
    | null
    | 'domain_mismatch'
    | 'bundle_unitary_mismatch'
    | 'physical_format_mismatch'
    | 'critical_attribute_mismatch'
    | 'known_brand_mismatch';
  reason: string | null;
  detectedOriginalBrand: string | null;
}

/**
 * PORTÃO 4 — Trava de coerência semântica antes de sobrescrever `commercial_name`,
 * `brand`/`marca` ou `foto_url`/`image_url` com resultado de `store_lookup` / `store_catalog`.
 */
export function validateStoreLookupSemanticCoherence(
  input: StoreLookupCoherenceInput,
): StoreLookupCoherenceResult {
  const origDesc = (input.originalDescription ?? '').trim();
  const candName = (input.candidateName ?? '').trim();
  if (!origDesc || !candName) {
    return {
      coherent: true,
      lock_triggered: null,
      reason: null,
      detectedOriginalBrand: null,
    };
  }

  // 1. Bloqueio de conversão silenciosa de item unitário em Kit / Cesta / Bundle
  const origIsBundle = isMultiProductBundle(origDesc);
  const candIsBundle = isMultiProductBundle(candName);
  if (!origIsBundle && candIsBundle) {
    return {
      coherent: false,
      lock_triggered: 'bundle_unitary_mismatch',
      reason: `Item unitário ("${origDesc}") não pode ser enriquecido por kit/bundle ("${candName}").`,
      detectedOriginalBrand: resolveKnownBrand(origDesc, input.originalBrand),
    };
  }

  // 2. Compatibilidade estrita de domínio / categoria (ex.: sabão em pó vs alimento/açaí)
  const origDomain = inferStoreLookupDomain({
    text: origDesc,
    macroOrPath: `${input.categoriaMacro ?? ''} ${input.subcategoria ?? ''}`,
    productTypeKey: input.productTypeKey,
  });
  const candDomain = inferStoreLookupDomain({
    text: candName,
    macroOrPath: input.candidateCategoryPath,
  });

  if (origDomain !== 'other' && candDomain !== 'other' && origDomain !== candDomain) {
    return {
      coherent: false,
      lock_triggered: 'domain_mismatch',
      reason: `Domínio incompatível no store_lookup: item original (${origDomain}) ≠ vitrine (${candDomain} · "${candName}").`,
      detectedOriginalBrand: resolveKnownBrand(origDesc, input.originalBrand),
    };
  }

  // 2b. Checagens específicas de substantivo-núcleo frequentemente colididos em busca textual de loja
  const origUpper = expandFiscalReceiptText(origDesc);
  const candUpper = expandFiscalReceiptText(candName);
  if (
    /\bPAO\s+(?:DE\s+)?Q(?:UEI)?J(?:O)?\b/.test(origUpper) &&
    !/\bPAO\s+DE\s+QUEIJO\b/.test(candUpper)
  ) {
    return {
      coherent: false,
      lock_triggered: 'domain_mismatch',
      reason: `Pão de queijo ("${origDesc}") incompatível com "${candName}".`,
      detectedOriginalBrand: resolveKnownBrand(origDesc, input.originalBrand),
    };
  }
  if (
    /\bCOCO\s+VERDE\b/.test(origUpper) &&
    !/\bAGUA\s+DE\s+COCO\b/.test(origUpper) &&
    /\bAGUA\s+DE\s+COCO\b/.test(candUpper)
  ) {
    return {
      coherent: false,
      lock_triggered: 'domain_mismatch',
      reason: `Fruta in natura ("${origDesc}") incompatível com bebida embalada ("${candName}").`,
      detectedOriginalBrand: resolveKnownBrand(origDesc, input.originalBrand),
    };
  }

  // 3. Preservação de atributos críticos mutuamente exclusivos
  const origQual = extractCriticalQualifiers(
    origDesc,
    `${input.productTypeKey ?? ''} ${input.canonicalName ?? ''}`,
  );
  const candQual = extractCriticalQualifiers(candName, input.candidateCategoryPath ?? '');

  // 3a. Com gás ↔ Sem gás
  if (
    origQual.carbonation !== null &&
    candQual.carbonation !== null &&
    origQual.carbonation !== candQual.carbonation
  ) {
    return {
      coherent: false,
      lock_triggered: 'critical_attribute_mismatch',
      reason: `Atributo de gaseificação invertido: original (${origQual.carbonation}) ≠ vitrine (${candQual.carbonation}).`,
      detectedOriginalBrand: resolveKnownBrand(origDesc, input.originalBrand),
    };
  }
  if (
    origQual.carbonation === 'com_gas' &&
    /\bAGUA\s+MINERAL\b/.test(candUpper) &&
    candQual.carbonation !== 'com_gas'
  ) {
    return {
      coherent: false,
      lock_triggered: 'critical_attribute_mismatch',
      reason: `Item original exige água com gás, mas candidato da loja não indica com gás ("${candName}").`,
      detectedOriginalBrand: resolveKnownBrand(origDesc, input.originalBrand),
    };
  }

  // 3b. Zero / Sem açúcar ↔ Normal (em match por GTIN SEFAZ exato, cupons térmicos de 30 chars omitindo
  // alegações naturais como "Sem Adição de Açúcar" não são conflito se o cupom não declarou açúcar regular)
  if (
    origQual.sugarFree !== candQual.sugarFree &&
    !(input.fromExactSefazGtin === true && !origQual.sugarFree && !origQual.sugarExplicitRegular)
  ) {
    return {
      coherent: false,
      lock_triggered: 'critical_attribute_mismatch',
      reason: `Atributo Zero/Sem Açúcar invertido entre original ("${origDesc}") e vitrine ("${candName}").`,
      detectedOriginalBrand: resolveKnownBrand(origDesc, input.originalBrand),
    };
  }

  // 3c. Sem lactose ↔ Com lactose / Regular
  if (origQual.lactoseFree !== candQual.lactoseFree) {
    return {
      coherent: false,
      lock_triggered: 'critical_attribute_mismatch',
      reason: `Atributo Sem Lactose invertido entre original ("${origDesc}") e vitrine ("${candName}").`,
      detectedOriginalBrand: resolveKnownBrand(origDesc, input.originalBrand),
    };
  }

  // 3d. Sem glúten ↔ Trigo/Glúten regular (bloqueia quando original tem trigo/sêmola ou quando original exige sem glúten e candidato não tem)
  if (origQual.glutenFree && !candQual.glutenFree) {
    return {
      coherent: false,
      lock_triggered: 'critical_attribute_mismatch',
      reason: `Item original exige Sem Glúten, mas vitrine não é Sem Glúten ("${candName}").`,
      detectedOriginalBrand: resolveKnownBrand(origDesc, input.originalBrand),
    };
  }
  if (
    !origQual.glutenFree &&
    candQual.glutenFree &&
    input.fromExactSefazGtin !== true &&
    /\b(?:TRIGO|SEMOLA|INTEGRAL|AVEIA|CEVADA|MALTE)\b/.test(origUpper)
  ) {
    return {
      coherent: false,
      lock_triggered: 'critical_attribute_mismatch',
      reason: `Item original contém trigo/malte regular ("${origDesc}"), incompatível com versão Sem Glúten ("${candName}").`,
      detectedOriginalBrand: resolveKnownBrand(origDesc, input.originalBrand),
    };
  }

  // 3e. Em pó ↔ Líquido
  if (
    origQual.physicalState !== null &&
    candQual.physicalState !== null &&
    origQual.physicalState !== candQual.physicalState
  ) {
    return {
      coherent: false,
      lock_triggered: 'critical_attribute_mismatch',
      reason: `Estado físico invertido: original (${origQual.physicalState}) ≠ vitrine (${candQual.physicalState}).`,
      detectedOriginalBrand: resolveKnownBrand(origDesc, input.originalBrand),
    };
  }

  // 4. Proteção de marca conhecida no título/cadastro original
  const origKnownBrand = resolveKnownBrand(origDesc, input.originalBrand);
  const candKnownBrand =
    (typeof input.candidateBrand === 'string' && input.candidateBrand.trim().length > 0
      ? resolveKnownBrand(input.candidateBrand, input.candidateBrand)
      : null) ??
    resolveKnownBrand(candName, input.candidateBrand) ??
    (typeof input.candidateBrand === 'string' && input.candidateBrand.trim().length >= 2
      ? normalizeFoldedUpper(input.candidateBrand)
      : null);

  if (origKnownBrand) {
    const candHaystack = normalizeFoldedUpper(`${input.candidateBrand ?? ''} ${candUpper}`);
    const origBrandTokens = origKnownBrand
      .split(/\s+/)
      .filter((t) => t.length >= 3);

    const hasDifferentKnownBrand =
      candKnownBrand !== null && !areBrandsEquivalentOrRelated(origKnownBrand, candKnownBrand);
    const candContainsOrigBrand =
      origBrandTokens.length > 0 && origBrandTokens.every((t) => candHaystack.includes(t));

    if (hasDifferentKnownBrand || !candContainsOrigBrand) {
      return {
        coherent: false,
        lock_triggered: 'known_brand_mismatch',
        reason: `Proteção de marca conhecida: original "${origKnownBrand}" não pode ser sobrescrita por "${candKnownBrand ?? candName}".`,
        detectedOriginalBrand: origKnownBrand,
      };
    }
  } else if (candKnownBrand) {
    // Proteção geral dinâmica para marcas fora de dicionário fixo:
    // Se a descrição original possui tokens residuais próprios (ex.: marca regional/própria) que NÃO
    // aparecem em lugar nenhum do candidato, E a marca do candidato também NÃO aparece na descrição original,
    // bloqueia a troca silenciosa de marca!
    const candHaystackTokens = new Set(
      normalizeFoldedUpper(`${input.candidateBrand ?? ''} ${candUpper} ${input.canonicalName ?? ''}`)
        .replace(/[^A-Z0-9]+/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 3),
    );
    const origResidualTokens = origUpper
      .replace(/\b\d+(?:[.,]\d+)?\s*(?:KG|GR|G|ML|LT|L|UN|FLS|M|MTS|CM|MM)\b/g, ' ')
      .replace(/[^A-Z]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 4 && !BRAND_RESIDUAL_STOPWORDS.has(t));

    const candBrandTokens = candKnownBrand
      .replace(/[^A-Z0-9]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3);
    const origContainsCandBrand =
      candBrandTokens.length > 0 &&
      candBrandTokens.some((bt) =>
        origUpper.includes(bt) ||
        origResidualTokens.some(
          (ot) => (ot.length >= 4 && bt.startsWith(ot)) || (bt.length >= 4 && ot.startsWith(bt)),
        ),
      );

    // Verifica se há um token próprio na descrição original totalmente incompatível com qualquer palavra do candidato
    const unmatchedProprietaryTokens = origResidualTokens.filter(
      (ot) =>
        !Array.from(candHaystackTokens).some(
          (ct) =>
            ct === ot ||
            (ot.length >= 4 && ct.startsWith(ot)) ||
            (ct.length >= 4 && ot.startsWith(ct)),
        ),
    );

    if (!origContainsCandBrand && unmatchedProprietaryTokens.length > 0) {
      // Se todos os tokens residuais do item original falham em bater com o candidato e o candidato traz outra marca
      const matchedResidualCount = origResidualTokens.length - unmatchedProprietaryTokens.length;
      if (matchedResidualCount === 0) {
        return {
          coherent: false,
          lock_triggered: 'known_brand_mismatch',
          reason: `Token de marca/identidade original (${unmatchedProprietaryTokens.join(' ')}) ausente no candidato de marca "${candKnownBrand}".`,
          detectedOriginalBrand: unmatchedProprietaryTokens[0] ?? null,
        };
      }
    }
  }

  return {
    coherent: true,
    lock_triggered: null,
    reason: null,
    detectedOriginalBrand: origKnownBrand,
  };
}
