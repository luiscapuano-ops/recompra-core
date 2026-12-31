import type {
  CanonicalStorageLocation,
  CategoriaMacro,
  MeasurementDimension,
  OndeGuardamosEfetivo,
  ProteinGroup,
} from '../types/index.ts';
import { inferPhysicalTaxonomySpecForNode } from './taxonomyPhysicalConsumption.ts';

/**
 * Remove diacríticos (acentos) de forma determinística e pura.
 */
function stripAccents(input: string): string {
  return input.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeUpper(input: string): string {
  return stripAccents(input).toUpperCase().replace(/\s+/g, ' ').trim();
}

/**
 * Os 7 locais físicos oficiais de armazenamento doméstico (cômodos / compartimentos).
 * Categorias funcionais como "Bebidas", "Lavanderia" ou "Limpeza da casa" NUNCA são
 * locais físicos válidos e devem ser mapeadas para o local físico real.
 */
export const CANONICAL_STORAGE_LOCATIONS: ReadonlyArray<CanonicalStorageLocation> = [
  'Geladeira',
  'Freezer',
  'Despensa/Armário',
  'Bancada/Fruteira',
  'Área de serviço',
  'Banheiro',
  'Outro',
];

export const FORBIDDEN_STORAGE_LOCATIONS: ReadonlySet<string> = new Set([
  'BEBIDAS',
  'BEBIDA',
  'LAVANDERIA',
  'LIMPEZA DA CASA',
  'LIMPEZA',
  'HIGIENE',
  'HIGIENE PESSOAL',
  'HORTIFRUTI',
  'MERCEARIA',
  'LATICINIOS',
  'PADARIA',
  'ACOUGUE',
  'CONGELADOS',
]);

/**
 * Converte qualquer label de armazenamento (incluindo variantes legadas do core ou
 * rótulos proibidos de categoria usados como cômodo) para um dos 7 locais físicos oficiais.
 */
export function normalizeCanonicalStorageLocation(
  rawLocation: string | undefined | null,
  contextHint?: {
    categoria_macro?: CategoriaMacro | string;
    descricao?: string;
  },
): CanonicalStorageLocation {
  const upper = rawLocation ? normalizeUpper(rawLocation) : '';

  if (upper === 'GELADEIRA' || upper === 'REFRIGERADOR' || upper === 'FRIGOBAR') {
    return 'Geladeira';
  }
  if (upper === 'FREEZER' || upper === 'CONGELADOR') {
    return 'Freezer';
  }
  if (
    upper === 'DESPENSA' ||
    upper === 'DESPENSA/ARMARIO' ||
    upper === 'ARMARIO' ||
    upper === 'ARMARIO DA COZINHA' ||
    upper === 'ADEGA / BAR' ||
    upper === 'ADEGA' ||
    upper === 'BAR'
  ) {
    return 'Despensa/Armário';
  }
  if (
    upper === 'FRUTEIRA' ||
    upper === 'BANCADA' ||
    upper === 'BANCADA/FRUTEIRA'
  ) {
    return 'Bancada/Fruteira';
  }
  if (
    upper === 'AREA DE SERVICO' ||
    upper === 'LAVANDERIA' ||
    upper === 'LIMPEZA DA CASA' ||
    upper === 'LIMPEZA' ||
    upper === 'ESPACO PET'
  ) {
    return 'Área de serviço';
  }
  if (upper === 'BANHEIRO' || upper === 'HIGIENE' || upper === 'HIGIENE PESSOAL') {
    return 'Banheiro';
  }

  // Rótulo proibido "Bebidas" ou ausente -> inferir pelo contexto do item/categoria
  const descUpper = contextHint?.descricao ? normalizeUpper(contextHint.descricao) : '';
  const macroUpper = contextHint?.categoria_macro
    ? normalizeUpper(String(contextHint.categoria_macro))
    : '';

  if (upper === 'BEBIDAS' || upper === 'BEBIDA') {
    if (/\b(?:CAFE|CHA\s+EM\s+SACHE|ACHOCOLATADO|REFRESCO\s+EM\s+PO|VINHO)\b/.test(descUpper)) {
      return 'Despensa/Armário';
    }
    return 'Geladeira';
  }

  if (/\b(?:CONGELAD[OA]|MARMITA|LASANHA|PIZZA|PAO\s+DE\s+QUEIJO|GUIOZA|GYOZA|SORVETE|ACAI|CAMARAO|NUGGETS|HAMBURGUER)\b/.test(descUpper)) {
    return 'Freezer';
  }
  if (macroUpper.includes('CONGELAD') || macroUpper.includes('ACOUG') || macroUpper.includes('CARNE')) {
    return 'Freezer';
  }
  if (macroUpper.includes('LATIC') || macroUpper.includes('FRIOS') || macroUpper.includes('BEBIDA')) {
    return 'Geladeira';
  }
  if (macroUpper.includes('HORTI')) {
    return 'Bancada/Fruteira';
  }
  if (macroUpper.includes('LIMP') || macroUpper.includes('PET')) {
    return 'Área de serviço';
  }
  if (macroUpper.includes('HIGIEN')) {
    return 'Banheiro';
  }
  if (
    macroUpper.includes('DESPENSA') ||
    macroUpper.includes('MERCEARIA') ||
    macroUpper.includes('ALIMENT') ||
    macroUpper.includes('PADARIA') ||
    macroUpper.includes('CASA') ||
    macroUpper.includes('UTILIDAD')
  ) {
    return 'Despensa/Armário';
  }

  return 'Outro';
}

/**
 * Mapeia um `OndeGuardamosEfetivo` do contrato do core para o local físico canônico.
 */
export function toCanonicalStorageLocation(
  onde: OndeGuardamosEfetivo,
  contextHint?: { categoria_macro?: CategoriaMacro | string; descricao?: string },
): CanonicalStorageLocation {
  return normalizeCanonicalStorageLocation(onde, contextHint);
}

/**
 * Verifica se um texto de local representa uma categoria proibida usada indevidamente como cômodo.
 */
export function isForbiddenStorageLocation(rawLocation: string | undefined | null): boolean {
  if (!rawLocation) {
    return false;
  }
  return FORBIDDEN_STORAGE_LOCATIONS.has(normalizeUpper(rawLocation));
}

/**
 * Mapa de unificação de subcategorias sobrepostas (absorvido do Recompra Mobile).
 */
const UNIFIED_SUBCATEGORY_ALIASES: ReadonlyArray<{
  readonly canonical: string;
  readonly patterns: ReadonlyArray<RegExp>;
}> = [
  {
    canonical: 'Frios, Embutidos e Patês',
    patterns: [
      /^FRIOS(?:\s+E\s+EMBUTIDOS)?$/,
      /^EMBUTIDOS(?:\s+E\s+FRIOS)?$/,
      /^PATES?\s+E\s+ANTEPASTOS?$/,
      /^FRIOS,\s*EMBUTIDOS\s+E\s+PATES?$/,
    ],
  },
  {
    canonical: 'Queijos Cremosos',
    patterns: [
      /^QUEIJOS?\s+(?:E\s+)?CREMOSOS?$/,
      /^CREAM\s+CHEESE$/,
      /^REQUEIJAO\s+E\s+CREMES?$/,
    ],
  },
  {
    canonical: 'Laticínios Culinários',
    patterns: [
      /^CREMES?\s+E\s+CONDENSADOS?$/,
      /^LATICINIOS?\s+CULINARIOS?$/,
    ],
  },
  {
    canonical: 'Refeições Prontas e Salgados',
    patterns: [
      /^PRATOS?\s+PRONTOS?$/,
      /^REFEICOES?\s+PRONTAS?$/,
      /^SALGADOS?\s+CONGELADOS?$/,
      /^CONGELADOS?\s+PRONTOS?$/,
    ],
  },
  {
    canonical: 'Conservas Vegetais',
    patterns: [
      /^CONSERVAS?\s+E\s+ENLATADOS?$/,
      /^ENLATADOS?\s+VEGETAIS?$/,
      /^CONSERVAS?\s+VEGETAIS?$/,
    ],
  },
  {
    canonical: 'Conservas de Pescados',
    patterns: [
      /^PEIXES?\s+EM\s+CONSERVA$/,
      /^PESCADOS?\s+EM\s+CONSERVA$/,
      /^CONSERVAS?\s+DE\s+PESCADOS?$/,
    ],
  },
  {
    canonical: 'Molhos e Temperos',
    patterns: [
      /^MOLHOS?\s+E\s+CONDIMENTOS?$/,
      /^CONDIMENTOS?\s+E\s+MOLHOS?$/,
      /^TEMPEROS?\s+E\s+MOLHOS?$/,
    ],
  },
  {
    canonical: 'Biscoitos e Snacks',
    patterns: [
      /^BISCOITOS?\s+E\s+BOLACHAS?$/,
      /^SNACKS?\s+E\s+SALGADINHOS?$/,
      /^BISCOITOS?\s+E\s+SNACKS?$/,
    ],
  },
];

export function normalizeUnifiedSubcategory(rawSubcategory: string | undefined | null): string {
  if (!rawSubcategory || rawSubcategory.trim().length === 0) {
    return 'Geral';
  }
  const trimmed = rawSubcategory.trim();
  const upper = normalizeUpper(trimmed);
  for (const entry of UNIFIED_SUBCATEGORY_ALIASES) {
    if (entry.patterns.some((pattern) => pattern.test(upper))) {
      return entry.canonical;
    }
  }
  return trimmed;
}

/**
 * Grupos de famílias mutuamente exclusivas.
 * Dois produtos que disparam famílias distintas dentro do mesmo grupo NUNCA podem ser
 * vinculados via catálogo histórico, enriquecimento ou comparação de preço equivalente.
 */
interface ExclusiveFamilyDefinition {
  readonly family: string;
  readonly group: string;
  readonly pattern: RegExp;
  readonly exclude?: RegExp;
}

const EXCLUSIVE_FAMILY_RULES: ReadonlyArray<ExclusiveFamilyDefinition> = [
  // Grupo: Laticínios & Queijos (impede Iogurte <-> Creme de Ricota <-> Cream Cheese <-> Requeijão <-> Muçarela)
  {
    group: 'dairy_spreads_cheese',
    family: 'cream_cheese',
    pattern: /\b(?:CREAM\s+CHEESE|CR\.?\s+CHEESE|PHILADELPHIA)\b/,
  },
  {
    group: 'dairy_spreads_cheese',
    family: 'creme_ricota',
    pattern: /\b(?:CREME\s+DE\s+RICOTA|CREME\s+RICOTA|CR\.?\s+RICOTA|CR\.?\s+RIC)\b/,
  },
  {
    group: 'dairy_spreads_cheese',
    family: 'requeijao',
    pattern: /\b(?:REQUEIJAO|CATUPIRY)\b/,
  },
  {
    group: 'dairy_spreads_cheese',
    family: 'iogurte',
    pattern: /\b(?:IOGURTE|YORGUS|ACTIVIA|DANONINHO|YAKULT|GREGO)\b/,
    exclude: /\b(?:CREME\s+DE\s+RICOTA|CREAM\s+CHEESE|QUEIJO)\b/,
  },
  {
    group: 'dairy_spreads_cheese',
    family: 'queijo_mussarela',
    pattern: /\b(?:MUSSARELA|MUCARELA|MOZZARELLA)\b/,
    exclude: /\b(?:PIZZA|LASANHA|PAO\s+DE\s+QUEIJO)\b/,
  },
  {
    group: 'dairy_spreads_cheese',
    family: 'queijo_minas',
    pattern: /\b(?:QUEIJO\s+MINAS|MINAS\s+FRESCAL|MINAS\s+PADRAO)\b/,
  },
  {
    group: 'dairy_spreads_cheese',
    family: 'queijo_prato',
    pattern: /\b(?:QUEIJO\s+PRATO)\b/,
  },
  {
    group: 'dairy_spreads_cheese',
    family: 'queijo_parmesao',
    pattern: /\b(?:PARMESAO)\b/,
  },
  {
    group: 'dairy_spreads_cheese',
    family: 'manteiga',
    pattern: /\bMANTEIGA\b/,
    exclude: /\b(?:BISCOITO|BOLACHA|AMANTEIGAD)\b/,
  },
  {
    group: 'dairy_spreads_cheese',
    family: 'margarina',
    pattern: /\bMARGARINA\b/,
  },
  {
    group: 'dairy_spreads_cheese',
    family: 'creme_de_leite',
    pattern: /\b(?:CREME\s+DE\s+LEITE|CR\.?\s+(?:DE\s+)?LEITE|CR\.?\s+LTE)\b/,
  },
  {
    group: 'dairy_spreads_cheese',
    family: 'leite_condensado',
    pattern: /\bLEITE\s+CONDENSADO\b/,
  },

  // Grupo: Derivados de Tomate vs Tomate In Natura
  {
    group: 'tomato_family',
    family: 'tomate_pelado',
    pattern: /\bTOMATE\s+PELADO\b/,
  },
  {
    group: 'tomato_family',
    family: 'molho_tomate',
    pattern: /\b(?:MOLHO\s+DE\s+TOMATE|PASSATA)\b/,
  },
  {
    group: 'tomato_family',
    family: 'extrato_tomate',
    pattern: /\bEXTRATO\s+DE\s+TOMATE\b/,
  },
  {
    group: 'tomato_family',
    family: 'ketchup',
    pattern: /\b(?:KETCHUP|CATCHUP)\b/,
  },
  {
    group: 'tomato_family',
    family: 'tomate_fresco',
    pattern: /\bTOMATE\b/,
    exclude: /\b(?:PELADO|MOLHO|EXTRATO|PASSATA|SECO|KETCHUP|CATCHUP|SOPA)\b/,
  },

  // Grupo: Bebidas & Infusões (impede Chá pronto <-> Cerveja <-> Chá sachê <-> Refrigerante <-> Isotônico <-> Energético <-> Café cápsula <-> Café moído)
  {
    group: 'beverages_family',
    family: 'cha_pronto',
    pattern: /\b(?:CHA\s+PRONTO|CHA\s+GELADO|CHA\s+MATTE|CHA\s+VERDE\s+FEEL|MATTE\s+LEAO|ICE\s+TEA|FUZE\s+TEA|FEEL\s+GOOD|LIPTON\s+ICE|KOMBUCHA)\b/,
    exclude: /\b(?:SACHE|SAQUINHO|CAIXA\s+C\/\s*\d+\s*SACHES?)\b/,
  },
  {
    group: 'beverages_family',
    family: 'cha_sache',
    pattern: /\b(?:CHA\s+(?:DE\s+)?(?:CAMOMILA|CIDREIRA|ERVA\s+DOCE|HORTELA|BOLD|HIBISCO|PRETO\s+SACHE)|CHA\s+EM\s+SACHE|SACHE\s+CHA|DR\s+OETKER\s+CHA)\b/,
  },
  {
    group: 'beverages_family',
    family: 'cerveja',
    pattern: /\b(?:CERVEJA|HEINEKEN|BRAHMA|SKOL|AMSTEL|STELLA\s+ARTOIS|CORONA|BUDWEISER|SPATEN|EISENBAHN|BOHEMIA|COLORADO|BECKS|GOOSE\s+ISLAND|HOEGAARDEN|BLUE\s+MOON|PATAGONIA|BADEN\s+BADEN|CHOPP)\b/,
    exclude: /\b(?:GUARANA\s+ANTARCTICA|CHA\s+PRONTO|ICE\s+TEA)\b/,
  },
  {
    group: 'beverages_family',
    family: 'refrigerante',
    pattern: /\b(?:REFRIGERANTE|COCA[\s-]*COLA|GUARANA|FANTA|SPRITE|PEPSI|SCHWEPPES|KUAT|SUKITA|DOLLY|TUBAINA|SODA\s+LIMONADA|H2OH)\b/,
    exclude: /\b(?:GUARANA\s+EM\s+PO|CAPSULA|XAROPE)\b/,
  },
  {
    group: 'beverages_family',
    family: 'isotonico',
    pattern: /\b(?:ISOTONICO|GATORADE|POWERADE)\b/,
  },
  {
    group: 'beverages_family',
    family: 'energetico',
    pattern: /\b(?:ENERGETICO|RED\s+BULL|MONSTER\s+ENERGY|TNT\s+ENERGY|BALY\s+ENERGY|FUSION\s+ENERGY)\b/,
  },
  {
    group: 'beverages_family',
    family: 'bebida_proteica',
    pattern: /\b(?:BEBIDA\s+PROTEICA|WHEY\s+(?:PRONTO|DRINK|SHAKE|PROTEIN)|YOPRO|YO\s*PRO|PIRACANJUBA\s+PRO|ITALAC\s+PRO|VERDE\s+CAMPO\s+NATURAL\s+WHEY|SHAKE\s+PROTEICO)\b/,
  },
  {
    group: 'beverages_family',
    family: 'agua_coco',
    pattern: /\b(?:AGUA\s+DE\s+COCO|KERO\s+COCO|SOCOCO\s+AGUA|OBRIGADO\s+AGUA\s+DE\s+COCO)\b/,
  },
  {
    group: 'beverages_family',
    family: 'agua_mineral',
    pattern: /\b(?:AGUA\s+MINERAL|AGUA\s+(?:COM|SEM)\s+GAS|BONAFONT|MINALBA|CRYSTAL\s+AGUA|PRATA\s+AGUA)\b/,
    exclude: /\b(?:SANITARIA|COCO)\b/,
  },
  {
    group: 'beverages_family',
    family: 'vinho',
    pattern: /\b(?:VINHO|ESPUMANTE|PROSECCO|CHAMPAGNE|CABERNET|MALBEC|CARMENERE|MERLOT|SAUVIGNON|CHARDONNAY|PINOT\s+NOIR)\b/,
    exclude: /\bVINAGRE\b/,
  },
  {
    group: 'beverages_family',
    family: 'cafe_capsula',
    pattern: /\b(?:CAFE\s+(?:EM\s+)?CAPSULA|CAPSULA(?:S)?\s+(?:DE\s+)?CAFE|NESPRESSO|DOLCE\s+GUSTO|LOR\s+CAPSULA|TRES\s+CORACOES\s+CAPSULA)\b/,
  },
  {
    group: 'beverages_family',
    family: 'cafe_moido',
    pattern: /\b(?:CAFE\s+(?:TORRADO|MOIDO|SOLUVEL|EM\s+GRAOS|EXTRAFORTE|TRADICIONAL|MELITTA|PILAO|3\s+CORACOES|NESCAFE)|MELITTA|PILAO)\b/,
    exclude: /\b(?:CAPSULA|NESPRESSO|DOLCE\s+GUSTO)\b/,
  },

  // Grupo: Limpeza Doméstica (impede Sabão em pó <-> Sabão líquido <-> Amaciante <-> Detergente <-> Água sanitária)
  {
    group: 'cleaning_family',
    family: 'agua_sanitaria',
    pattern: /\b(?:AGUA\s+SANITARIA|QBOA|ALVEJANTE\s+COM\s+CLORO|CANDIDA)\b/,
  },
  {
    group: 'cleaning_family',
    family: 'detergente_maquina_loucas',
    pattern:
      /\b(?:DETERGENTE|LAVA[\s-]*LOUCAS?)\b.*\b(?:MAQUINA|EM\s+PO|PO\s+PARA|POWDER|TABLETE(?:S)?|CAPSULA(?:S)?|POD(?:S)?|PASTILHA(?:S)?|AUTOMATICA)\b|\b(?:TABLETE(?:S)?|CAPSULA(?:S)?|POD(?:S)?|POWDER)\b.*\bLAVA[\s-]*LOUCAS?\b/,
  },
  {
    group: 'cleaning_family',
    family: 'detergente',
    pattern: /\b(?:DETERGENTE|LAVA[\s-]*LOUCAS|LIMPOL)\b/,
    exclude:
      /\b(?:MAQUINA|EM\s+PO|PO\s+PARA|POWDER|TABLETE(?:S)?|CAPSULA(?:S)?|POD(?:S)?|PASTILHA(?:S)?|AUTOMATICA)\b/,
  },
  {
    group: 'cleaning_family',
    family: 'sabao_liquido_roupas',
    pattern: /\b(?:LAVA\s+ROUPAS\s+LIQUIDO|SABAO\s+LIQUIDO\s+(?:ROUPAS?|LAVAR|OMO|ARIEL|TIXAN|YPE|BRILHANTE)|OMO\s+LIQUIDO|ARIEL\s+LIQUIDO)\b/,
  },
  {
    group: 'cleaning_family',
    family: 'sabao_po',
    pattern: /\b(?:SABAO\s+EM\s+PO|LAVA\s+ROUPAS\s+EM\s+PO|OMO\s+(?:LAVAGEM|PO|PERFECT)|TIXAN|ARIEL\s+PO)\b/,
    exclude: /\bLIQUIDO\b/,
  },
  {
    group: 'cleaning_family',
    family: 'amaciante',
    pattern: /\b(?:AMACIANTE|DOWNY|COMFORT|FOFO)\b/,
  },
  {
    group: 'cleaning_family',
    family: 'desinfetante',
    pattern: /\b(?:DESINFETANTE|PINHO\s+SOL|LYSOFORM)\b/,
  },

  // Grupo: Biscoitos, Pães & Snacks (impede Biscoito de arroz <-> Cookie <-> Pão de queijo <-> Pão de forma)
  {
    group: 'bakery_snacks',
    family: 'biscoito_arroz',
    pattern: /\b(?:BISCOITO\s+DE\s+ARROZ|BISC\s+ARROZ|BOLACHA\s+DE\s+ARROZ|MINI\s+ARROZ\s+CAMIL|CAMIL\s+ARROZ\s+BISCOITO)\b/,
  },
  {
    group: 'bakery_snacks',
    family: 'cookie',
    pattern: /\b(?:COOKIES?|TODDY\s+COOKIE|BAUDUCCO\s+COOKIE|JASMINE\s+COOKIE)\b/,
  },
  {
    group: 'bakery_snacks',
    family: 'pao_de_queijo',
    pattern: /\b(?:PAO\s+DE\s+QUEIJO|FORNO\s+DE\s+MINAS)\b/,
  },
  {
    group: 'bakery_snacks',
    family: 'pao_forma',
    pattern: /\b(?:PAO\s+(?:DE\s+FORMA|FRANCES|INTEGRAL|BISNAGUINHA|SIRIO|AUSTRALIANO|BRIOCHE)|PULLMAN|WICKBOLD)\b/,
    exclude: /\bPAO\s+DE\s+QUEIJO\b/,
  },

  // Grupo: Pratos Prontos / Patês vs Insumos Crus
  {
    group: 'ready_vs_raw',
    family: 'marmita_pronta',
    pattern: /\b(?:MARMITA|LIVUP|LIV\s+UP|PRATO\s+PRONTO|REFEICAO\s+PRONTA)\b/,
  },
  {
    group: 'ready_vs_raw',
    family: 'guioza',
    pattern: /\b(?:GUIOZA|GYOZA|LONG\s+WAY)\b/,
  },
  {
    group: 'ready_vs_raw',
    family: 'homus_pate',
    pattern: /\b(?:HOMUS|HUMMUS|BABAGANUCHE|COALHADA\s+SECA|PATE\s+DE|ANTEPASTO|SAJ\s+HOMUS)\b/,
  },
];

export interface DetectedExclusiveFamily {
  group: string;
  family: string;
}

export function detectExclusiveFamilies(description: string): DetectedExclusiveFamily[] {
  const upper = normalizeUpper(description);
  if (upper.length === 0) {
    return [];
  }

  const hits: DetectedExclusiveFamily[] = [];
  const seenGroups = new Set<string>();

  for (const rule of EXCLUSIVE_FAMILY_RULES) {
    if (seenGroups.has(rule.group)) {
      continue;
    }
    if (!rule.pattern.test(upper)) {
      continue;
    }
    if (rule.exclude && rule.exclude.test(upper)) {
      continue;
    }
    hits.push({ group: rule.group, family: rule.family });
    seenGroups.add(rule.group);
  }

  return hits;
}

/**
 * Inferência determinística de grupo proteico (bovino != suíno != ave != pescado != embutido).
 */
export function inferProteinGroup(description: string): ProteinGroup | null {
  const upper = normalizeUpper(description);
  if (upper.length === 0) {
    return null;
  }

  // Pratos prontos não devem herdar grupo proteico de carne crua para comparação direta
  if (/\b(?:MARMITA|LIVUP|LIV\s+UP|LASANHA|PIZZA|GUIOZA|GYOZA|TEMPERO|CALDO|MACARRAO|SOPA)\b/.test(upper)) {
    return null;
  }

  if (/\b(?:CAMARAO|SALMAO|TILAPIA|BACALHAU|MERLUZA|PEIXE|ATUM|SARDINHA|LULA|POLVO|PESCADO|CA[CÇ]AO|PANGA)\b/.test(upper)) {
    return 'pescado';
  }
  if (/\b(?:LINGUICA|BACON|CALABRESA|SALSICHA|PRESUNTO|SALAME|MORTADELA|PEITO\s+(?:DE\s+)?PERU|BLANQUET|PAIO)\b/.test(upper)) {
    return 'embutido';
  }
  if (/\b(?:SUIN[OA]|PORCO|LOMBO\s+SUINO|BISTECA|PERNIL|COSTELINHA\s+SUINA|PANCETA|COPA\s+LOMBO)\b/.test(upper)) {
    return 'suino';
  }
  if (/\b(?:FRANGO|GALINHA|AVE|SASSAMI|COXA\s+E\s+SOBRECOXA|SOBRECOXA|PEITO\s+DE\s+FRANGO|FILE\s+DE\s+FRANGO|PERU|CHESTER|CORACAO\s+DE\s+FRANGO)\b/.test(upper)) {
    return 'ave';
  }
  if (/\b(?:BOVIN[OA]|CARNE\s+MOIDA|PATINHO|ALCATRA|PICANHA|FILE\s+MIGNON|CONTRA[\s-]*FILE|ACEM|COXAO|MAMINHA|FRALDINHA|COSTELA\s+BOVINA|MUSCULO|LAGARTO|CHULETA|CUPIM|BIFE)\b/.test(upper)) {
    return 'bovino';
  }

  return null;
}

/**
 * Infere a dimensão física predominante do item (`mass`, `volume` ou `unit`).
 */
export function inferMeasurementDimension(
  description: string,
  unit?: string | null,
  fallbackCategory?: CategoriaMacro | string,
): MeasurementDimension {
  const upper = normalizeUpper(description);
  const unitUpper = unit ? normalizeUpper(unit) : '';

  // Sinal explícito de volume na embalagem ou unidade
  if (
    unitUpper === 'L' ||
    unitUpper === 'LT' ||
    unitUpper === 'ML' ||
    /\b\d+(?:[.,]\d+)?\s*(?:ML|L|LT|LTS)\b/.test(upper)
  ) {
    return 'volume';
  }

  // Sinal explícito de massa na embalagem ou unidade
  if (
    unitUpper === 'KG' ||
    unitUpper === 'GR' ||
    unitUpper === 'G' ||
    /\b\d+(?:[.,]\d+)?\s*(?:KG|GR|GRS|G)\b/.test(upper)
  ) {
    return 'mass';
  }

  // Itens tipicamente unitários (ovos, papel higiênico, escova dental, esponja, pão de forma)
  if (
    /\b(?:OVOS?|PAPEL\s+HIGIENICO|PAPEL\s+TOALHA|GUARDANAPO|SACO\s+DE\s+LIXO|ESCOVA\s+DENTAL|FIO\s+DENTAL|ESPONJA|CAPSULA|ABSORVENTE|FRALDA)\b/.test(
      upper,
    )
  ) {
    return 'unit';
  }

  const macroUpper = fallbackCategory ? normalizeUpper(String(fallbackCategory)) : '';
  if (macroUpper.includes('BEBIDA')) {
    return 'volume';
  }
  if (macroUpper.includes('ACOUG') || macroUpper.includes('HORTI')) {
    return 'mass';
  }

  return 'unit';
}

/**
 * Verifica compatibilidade entre duas descrições segundo famílias mutuamente exclusivas
 * e grupos proteicos distintos.
 */
export function areDescriptionsFamilyCompatible(
  descA: string,
  descB: string,
): { compatible: boolean; reason?: string } {
  const familiesA = detectExclusiveFamilies(descA);
  const familiesB = detectExclusiveFamilies(descB);

  for (const famA of familiesA) {
    for (const famB of familiesB) {
      if (famA.group === famB.group && famA.family !== famB.family) {
        return {
          compatible: false,
          reason: `Famílias mutuamente exclusivas no grupo "${famA.group}": "${famA.family}" vs "${famB.family}".`,
        };
      }
    }
  }

  // Verificação cruzada de domínios críticos (alimento/limpeza/higiene/álcool)
  const upperA = normalizeUpper(descA);
  const upperB = normalizeUpper(descB);

  const isAlcohol = (s: string) =>
    /\b(?:CERVEJA|HEINEKEN|BRAHMA|SKOL|AMSTEL|CORONA|BUDWEISER|SPATEN|VINHO|VODKA|WHISKY|GIN|CACHACA|TEQUILA|ESPUMANTE|LICOR|CHOPP)\b/.test(
      s,
    );
  const isCleaningOrHygiene = (s: string) =>
    /\b(?:DETERGENTE|AGUA\s+SANITARIA|DESINFETANTE|AMACIANTE|SABAO\s+EM\s+PO|LAVA\s+ROUPAS|CREME\s+DENTAL|SHAMPOO|CONDICIONADOR|SABONETE|DESODORANTE|PAPEL\s+HIGIENICO)\b/.test(
      s,
    );

  if (isAlcohol(upperA) !== isAlcohol(upperB) && (isCleaningOrHygiene(upperA) || isCleaningOrHygiene(upperB))) {
    return {
      compatible: false,
      reason: 'Incompatibilidade crítica entre bebida alcoólica e produto de limpeza/higiene.',
    };
  }

  const proteinA = inferProteinGroup(descA);
  const proteinB = inferProteinGroup(descB);
  if (proteinA && proteinB && proteinA !== proteinB) {
    return {
      compatible: false,
      reason: `Grupos proteicos incompatíveis: "${proteinA}" vs "${proteinB}".`,
    };
  }

  return { compatible: true };
}

/**
 * Normalização simples e segura de texto de produto/cupom:
 * - Faz trim e colapsa espaços múltiplos.
 * - Separa APENAS unidades numéricas explícitas (`170G` -> `170 g`, `250ML` -> `250 ml`, `1L` -> `1 l`),
 *   ignorando gramas de proteína seguidos de `PROT` / `PROTEINA` / `PROTEINAS` (ex.: `18G PROT`, `23G PROTEINAS`).
 * - NUNCA fatia palavras ou marcas no meio e NUNCA expande abreviações letra a letra.
 */
export function separateExplicitNumericUnits(rawText: string): string {
  const collapsed = rawText.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return '';
  }

  return collapsed
    .replace(
      /(^|[^A-Za-zÀ-ÖØ-öø-ÿ0-9])(\d+(?:[.,]\d+)?)(kg|ml|mg|gr|g|lt|l)(?=$|[^A-Za-zÀ-ÖØ-öø-ÿ0-9])/gi,
      (
        fullMatch: string,
        prefix: string,
        num: string,
        unit: string,
        offset: number,
        source: string,
      ) => {
        const unitLower = unit.toLowerCase();
        const normalizedUnit = unitLower === 'gr' ? 'g' : unitLower === 'lt' ? 'l' : unitLower;
        // Ignora gramas nutricionais de proteína (ex.: "18G PROT", "23G PROTEINAS")
        if (normalizedUnit === 'g') {
          const afterSlice = source.slice(offset + fullMatch.length);
          if (/^\s*(?:de\s+)?prot(?:e[ií]nas?)?\b/i.test(afterSlice)) {
            return fullMatch;
          }
        }
        return `${prefix}${num} ${normalizedUnit}`;
      },
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Separa o núcleo nominal (head noun) da zona de sabor/modificador após conectivos como
 * `COM`, `C/`, `SABOR`, `RECHEADO`, `COBERTURA`, `ZERO`, `SEM`.
 * Exemplos:
 * - "HOMUS SAJ C/ CEBOLA DOURADA 180G" -> head: "HOMUS SAJ", modifiers: "CEBOLA DOURADA 180G"
 * - "DET LIQ LIMAO YPE 500ML" -> head: "DET LIQ LIMAO YPE 500ML" (sem conectivo, mas regra de alta prioridade protege)
 * - "IOGURTE GREGO SABOR MORANGO 100G" -> head: "IOGURTE GREGO", modifiers: "MORANGO 100G"
 */
export function extractSemanticNucleus(normalizedDescription: string): {
  head: string;
  modifiers: string;
  full: string;
} {
  const full = normalizeUpper(normalizedDescription);
  if (full.length === 0) {
    return { head: '', modifiers: '', full: '' };
  }

  // Nunca quebra conectivos que fazem parte do nome próprio do produto ("PAO DE QUEIJO", "AGUA COM GAS", "AGUA SEM GAS", "ALVEJANTE COM CLORO", "CREME DE LEITE")
  if (/\bAGUA\s+(?:MINERAL\s+)?(?:COM|SEM)\s+GAS\b/.test(full)) {
    return { head: full, modifiers: '', full };
  }

  const splitMatch = full.match(
    /^(.{3,}?)\s+(?:C\/(?!\d)|COM\s+(?!GAS\b|CLORO\b)|SABOR\s+|RECHEAD[OA]\s+|COBERTURA\s+|AO\s+MOLHO\s+|A\s+BASE\s+DE\s+)(.+)$/,
  );

  if (splitMatch && splitMatch[1] && splitMatch[2]) {
    const head = splitMatch[1].trim();
    const modifiers = splitMatch[2].trim();
    // Garante que o núcleo tenha pelo menos uma palavra substantiva (>= 3 letras)
    if (/[A-Z]{3,}/.test(head)) {
      return { head, modifiers, full };
    }
  }

  return { head: full, modifiers: '', full };
}

/**
 * Detecta códigos internos de balança / peso variável da loja (GS1 Brasil prefixo `2` com 13 dígitos,
 * códigos PLU curtos de loja ou sequências zeradas) que NUNCA devem ser compartilhados no catálogo global.
 */
export function isInternalStoreScaleCode(code: string | number | undefined | null): boolean {
  if (code === undefined || code === null) {
    return false;
  }
  const digits = String(code).trim().replace(/[\s-]+/g, '');
  if (!/^\d+$/.test(digits)) {
    return false;
  }
  if (/^0+$/.test(digits)) {
    return true;
  }
  // GS1 Brasil: prefixo "2" em códigos de 13 dígitos é reservado para uso interno / balança (peso/preço variável)
  if (digits.length === 13 && digits.startsWith('2')) {
    return true;
  }
  // Códigos de balança de 7 ou 6 dígitos ou PLU interno <= 7 dígitos
  if (digits.length < 8) {
    return true;
  }
  return false;
}

/**
 * Validação estrita de EAN/GTIN (8, 12, 13 ou 14 dígitos) com verificação do dígito verificador GS1
 * e rejeição de códigos internos de balança (prefixo 2).
 */
export function validateStrictEan(raw: string | number | undefined | null): {
  valid: boolean;
  ean: string | null;
  reason?: string;
} {
  if (raw === undefined || raw === null) {
    return { valid: false, ean: null, reason: 'EAN ausente.' };
  }
  const digits = String(raw).trim().replace(/[\s-]+/g, '');
  if (!/^\d+$/.test(digits)) {
    return { valid: false, ean: null, reason: 'EAN contém caracteres não numéricos.' };
  }
  if (/^0+$/.test(digits)) {
    return { valid: false, ean: null, reason: 'EAN zerado inválido.' };
  }
  if (![8, 12, 13, 14].includes(digits.length)) {
    return { valid: false, ean: null, reason: 'EAN deve ter 8, 12, 13 ou 14 dígitos.' };
  }
  if (digits.length === 13 && digits.startsWith('2')) {
    return {
      valid: false,
      ean: null,
      reason: 'Código GS1 iniciado por 2 é código interno de balança / peso variável.',
    };
  }

  // Cálculo padrão do dígito verificador GS1 (Mod 10)
  let sum = 0;
  const bodyLength = digits.length - 1;
  for (let i = 0; i < bodyLength; i += 1) {
    const digit = Number.parseInt(digits.charAt(bodyLength - 1 - i), 10);
    sum += i % 2 === 0 ? digit * 3 : digit;
  }
  const expectedCheck = (10 - (sum % 10)) % 10;
  const actualCheck = Number.parseInt(digits.charAt(bodyLength), 10);

  if (expectedCheck !== actualCheck) {
    return {
      valid: false,
      ean: null,
      reason: `Dígito verificador GS1 inválido (esperado ${expectedCheck}, recebido ${actualCheck}).`,
    };
  }

  return { valid: true, ean: digits };
}

/**
 * Detecta descrições fiscais crípticas (como "VH CONQUEST 750ML") que exigem curadoria humana
 * mas podem carregar uma sugestão segura (`curation_suggestion`) sem auto-classificar com falsa certeza.
 */
export function detectCrypticReceiptSuggestion(normalizedDescription: string): {
  isCryptic: boolean;
  suggestion: string | null;
  reason?: string;
} {
  const upper = normalizeUpper(normalizedDescription);
  if (upper.length === 0) {
    return { isCryptic: false, suggestion: null };
  }

  // "VH ..." com volume típico de garrafa de vinho (750ML / 375ML / 1L)
  if (/^VH\b/.test(upper) && /\b(?:750\s*ML|375\s*ML|1\s*L|1000\s*ML|TINTO|BRANCO|ROSE|SECO|SUAVE)\b/.test(upper)) {
    return {
      isCryptic: true,
      suggestion: 'Vinho',
      reason: 'Sigla fiscal críptica "VH" com volume de garrafa — sugerido "Vinho" para curadoria.',
    };
  }

  // "VD ..." ou "ESP ..." ambíguos com 750ML
  if (/^(?:VD|VN)\b/.test(upper) && /\b750\s*ML\b/.test(upper)) {
    return {
      isCryptic: true,
      suggestion: 'Vinho',
      reason: 'Sigla fiscal críptica com volume 750ml — enviada para curadoria com sugestão.',
    };
  }

  return { isCryptic: false, suggestion: null };
}

// ============================================================================
// 8. GOVERNANÇA ESTRUTURAL: PRODUTO GENÉRICO, CHAVE CANÔNICA E SANEAMENTO
// ============================================================================

const CANONICAL_MACRO_NAMESPACES: Readonly<Record<CategoriaMacro, string>> = {
  'Frios e laticínios': 'frios_e_laticinios',
  'Despensa e mercearia': 'despensa_e_mercearia',
  Bebidas: 'bebidas',
  Hortifrúti: 'hortifruti',
  'Padaria e café da manhã': 'padaria_e_cafe_da_manha',
  'Carnes, aves e pescados': 'carnes_aves_e_pescados',
  'Congelados e pratos prontos': 'congelados_e_pratos_prontos',
  'Limpeza e lavanderia': 'limpeza_e_lavanderia',
  'Higiene e beleza': 'higiene_e_beleza',
  Pet: 'pet',
  'Casa e utilidades': 'casa_e_utilidades',
};

const OFFICIAL_MOBILE_MACRO_EXACT_SET = new Set<string>(Object.keys(CANONICAL_MACRO_NAMESPACES));

/**
 * Valida se `categoria_macro` corresponde EXATAMENTE a uma das 11 categorias macro oficiais
 * (incluindo acentuação e grafia canônica, rejeitando legados como "Alimentos", "Outros"
 * ou "Hortifruti" sem acento).
 */
export function isExactOfficialCategoriaMacro(value?: string | null): value is CategoriaMacro {
  if (typeof value !== 'string') return false;
  return OFFICIAL_MOBILE_MACRO_EXACT_SET.has(value.trim());
}

/**
 * Detecta strings que parecem código de cupom fiscal bruto, SKU condensado ou descrição
 * com medidas/unidades/siglas em caixa alta (ex.: "LEITELVPARMALAT1L", "CR LTE ITAMB 200G",
 * "7891000100103") que nunca devem ser aceitas como `product_type_label` ou `produto_generico`.
 */
export function looksLikeRawReceiptCode(value?: string | null): boolean {
  if (!value || typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;

  // Código puramente numérico ou barcode (ex.: "7891000100103", "00412")
  if (/^\d{3,}$/.test(trimmed)) {
    return true;
  }

  // Medidas/unidades explícitas de embalagem ou peso (ex.: "200G", "1L", "350ML", "C/12")
  if (
    /\b\d+(?:[.,]\d+)?\s*(?:ml|l|lt|kg|g|gr|mg|un|und|unid|pct|cx|gf|bd|tp|vd|sc|fl)\b/i.test(
      trimmed,
    ) ||
    /[A-Za-z]{2,}\d+(?:ml|l|lt|kg|g|gr|un)\b/i.test(trimmed) ||
    /\bC\/\s*\d+\b/i.test(trimmed)
  ) {
    return true;
  }

  // Código condensado sem espaço em maiúsculas/alfanumérico longo (ex.: "LEITELVPARMALAT1L", "QJOMINASFRESCAL")
  if (!/\s/.test(trimmed) && trimmed.length >= 10 && /^[A-Z0-9._-]+$/.test(trimmed)) {
    return true;
  }

  // String totalmente em caixa alta com >= 6 caracteres e dígitos ou múltiplos tokens fiscais
  // (ex.: "CR LTE ITAMB", "QJO MINAS FRESCAL", "REFRIG COCA COLA") — não bloqueia siglas curtas ou "Leite UHT"
  const hasLowercase = /[a-zà-öø-ÿ]/.test(trimmed);
  const hasUppercase = /[A-ZÀ-ÖØ-Þ]/.test(trimmed);
  if (
    !hasLowercase &&
    hasUppercase &&
    trimmed.length >= 6 &&
    (/\d/.test(trimmed) || /\s/.test(trimmed) || /[/*#]/.test(trimmed))
  ) {
    return true;
  }

  return false;
}

/**
 * Nomes de redes varejistas, supermercados e marketplaces brasileiros que JAMAIS podem
 * vazar para `produto_generico`, `product_type_label` ou `product_type_key`.
 * Obs.: marcas ambíguas em texto comum ("extra", "dia") só são bloqueadas em trilhas
 * com `>` ou acompanhadas de termos varejistas ("supermercado extra", "hipermercado extra").
 */
const RETAILER_NAME_TOKENS: readonly string[] = [
  'mambo',
  'pao de acucar',
  'carrefour',
  'st marche',
  'saint marche',
  'oba hortifruti',
  'hirota',
  'assai',
  'atacadao',
  'zaffari',
  'sonda',
  'sams club',
  'sam s club',
  'zona sul',
  'verdemar',
  'supernosso',
  'savegnago',
  'covabra',
  'tauste',
  'super muffato',
  'muffato',
  'festval',
  'angeloni',
  'bistek',
  'prezunic',
  'guanabara',
  'supermercado',
  'hipermercado',
  'atacarejo',
  'natural da terra',
  'mercado livre',
  'rappi',
  'ifood',
  'daki',
  'cornershop',
  'james delivery',
  'supermercado extra',
  'hipermercado extra',
  'extra mercado',
  'supermercado dia',
  'mercado dia',
  'minuto pao de acucar',
  'carrefour express',
  'carrefour bairro',
  'carrefour market',
  'oba',
];

const RETAILER_KEY_SLUGS: readonly string[] = [
  'mambo',
  'pao_de_acucar',
  'carrefour',
  'st_marche',
  'saint_marche',
  'oba_hortifruti',
  'hirota',
  'assai',
  'atacadao',
  'zaffari',
  'sonda',
  'sams_club',
  'zona_sul',
  'verdemar',
  'supernosso',
  'savegnago',
  'covabra',
  'muffato',
  'festval',
  'angeloni',
  'prezunic',
  'guanabara',
  'supermercado',
  'hipermercado',
  'atacarejo',
  'natural_da_terra',
  'mercado_livre',
  'rappi',
  'ifood',
  'extra_mercado',
  'mercado_dia',
];

const BREADCRUMB_NOISE_SEGMENTS = new Set<string>([
  'home',
  'inicio',
  'supermercado',
  'hipermercado',
  'mercado',
  'loja',
  'departamentos',
  'departamento',
  'categorias',
  'categoria',
  'todos os produtos',
  'produtos',
  'ofertas',
  'extra',
  'dia',
  'oba',
  ...RETAILER_NAME_TOKENS,
]);

const PT_CONNECTORS = new Set<string>([
  'de',
  'da',
  'do',
  'das',
  'dos',
  'em',
  'para',
  'com',
  'sem',
  'e',
  'a',
  'o',
  'ao',
]);

const PT_UPPER_ACRONYMS = new Set<string>(['uht', 'pet', 'led', 'usb', 'bbq', 'ipa']);

const LEGACY_OR_EMPTY_GENERIC_VALUES = new Set<string>([
  '',
  'outros',
  'outro',
  'geral',
  'diversos',
  'nao identificado',
  'nao categorizado',
  'nao classificado',
  'unclassified',
  'curadoria pendente',
  'curadoria pendente (legado)',
  'pendente',
  'sem categoria',
  'ruido fiscal / revisao',
  'ruido fiscal',
  'item para curadoria',
  'produto',
  'null',
  'undefined',
]);

function normalizeLowerAscii(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Retorna true se a string contiver trilha/breadcrumb de varejista (`Mambo > ...`,
 * `Pão de Açúcar > ...`, separadores `>` / `»`) ou nome de rede varejista/supermercado
 * que não deve jamais vazar para `produto_generico`, `product_type_label` ou `product_type_key`.
 */
export function containsRetailerBreadcrumb(value?: string | null): boolean {
  if (!value || typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  if (/[>»]/.test(trimmed)) {
    return true;
  }

  const lower = normalizeLowerAscii(trimmed);
  if (/^(?:outros|curadoria)\./.test(lower)) {
    for (const slug of RETAILER_KEY_SLUGS) {
      if (lower.includes(`.${slug}_`) || lower.endsWith(`.${slug}`)) {
        return true;
      }
    }
  }

  for (const retailer of RETAILER_NAME_TOKENS) {
    const pattern = new RegExp(`(?:^|\\b|_)${escapeRegExp(retailer)}(?:\\b|_|$)`, 'i');
    if (pattern.test(lower)) {
      return true;
    }
  }

  return false;
}

/**
 * Extrai apenas o sinal semântico útil de um campo `gpc` ou breadcrumb de varejista
 * (ex.: `"Mambo > Laticínios > Iogurte Natural"` -> `"Laticínios Iogurte Natural"`),
 * descartando o nome da loja e separadores `>` para uso EXCLUSIVO como sinal interno
 * de classificação (nunca copiado para `produto_generico`, `product_type_label` ou `product_type_key`).
 */
export function stripRetailerBreadcrumbForSignal(value?: string | null): string {
  if (!value || typeof value !== 'string') {
    return '';
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }

  const segments = trimmed
    .split(/[>»|]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
    .filter((segment) => {
      const norm = normalizeLowerAscii(segment);
      if (BREADCRUMB_NOISE_SEGMENTS.has(norm)) {
        return false;
      }
      for (const retailer of RETAILER_NAME_TOKENS) {
        if (norm === retailer || norm.startsWith(`${retailer} `) || norm.endsWith(` ${retailer}`)) {
          return false;
        }
      }
      return true;
    });

  if (segments.length === 0) {
    return '';
  }

  // Se havia breadcrumb com vários níveis, remove também códigos numéricos isolados (ex.: "10000278")
  return segments
    .map((segment) => segment.replace(/\b\d{6,14}\b/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((segment) => segment.length > 0)
    .join(' ')
    .trim();
}

/**
 * Retorna o namespace canônico correspondente à `categoria_macro` oficial do Mobile.
 */
export function getCanonicalMacroNamespace(macro: CategoriaMacro | string): string {
  const direct = CANONICAL_MACRO_NAMESPACES[macro as CategoriaMacro];
  if (direct) {
    return direct;
  }
  const normalized = normalizeLowerAscii(macro);
  for (const [key, namespace] of Object.entries(CANONICAL_MACRO_NAMESPACES)) {
    if (normalizeLowerAscii(key) === normalized) {
      return namespace;
    }
  }
  return '';
}

/**
 * Converte um segmento de texto para snake_case ASCII limpo para compor `product_type_key`.
 */
export function slugifyCanonicalSegment(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_')
    .slice(0, 48);
}

const FORBIDDEN_KEY_SLUGS = new Set<string>([
  '',
  'outros',
  'outro',
  'curadoria',
  'curadoria_pendente',
  'curadoria_pendente_legado',
  'pendente',
  'geral',
  'item',
  'nao_classificado',
  'nao_identificado',
  'sem_categoria',
]);

export interface OfficialSpecializedTaxonomyNode {
  readonly product_type_key: string;
  readonly produto_generico: string;
  readonly product_type_label: string;
  readonly categoria_macro: CategoriaMacro;
  readonly subcategoria: string;
  readonly onde_guardamos_efetivo: CanonicalStorageLocation;
  readonly disambiguation_summary: string;
}

/**
 * Nós canônicos oficiais especializados (Carnes Bovinas, Aves, Vinhos e Espumantes, Cervejas)
 * que substituem agrupamentos genéricos preservando estritamente `subcategoria_slug__produto_generico_slug`.
 */
export const OFFICIAL_SPECIALIZED_TAXONOMY_NODES: ReadonlyArray<OfficialSpecializedTaxonomyNode> = [
  {
    product_type_key: 'carnes_bovinas__file_mignon',
    produto_generico: 'Filé Mignon Bovino',
    product_type_label: 'Filé Mignon Bovino',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Filé mignon bovino (peça, medalhão, escalope, F MIGNON, s/ cordão).',
  },
  {
    product_type_key: 'carnes_bovinas__picanha',
    produto_generico: 'Picanha Bovina',
    product_type_label: 'Picanha Bovina',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Picanha bovina inteira, fatiada, maturada ou a vácuo.',
  },
  {
    product_type_key: 'carnes_bovinas__ancho_chorizo',
    produto_generico: 'Ancho / Chorizo / Prime Rib',
    product_type_label: 'Ancho / Chorizo / Prime Rib',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Bife ancho, chorizo bovino, prime rib, ribeye, entrecôte, t-bone e tomahawk.',
  },
  {
    product_type_key: 'carnes_bovinas__fraldinha_maminha',
    produto_generico: 'Fraldinha / Maminha',
    product_type_label: 'Fraldinha / Maminha',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Fraldinha, maminha bovina e bife do vazio.',
  },
  {
    product_type_key: 'carnes_bovinas__costela_bovina',
    produto_generico: 'Costela Bovina / Cupim / Assado de Tira',
    product_type_label: 'Costela Bovina / Cupim / Assado de Tira',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Costela bovina janela/minga/ponta de agulha, assado de tira, short rib, cupim e brisket.',
  },
  {
    product_type_key: 'carnes_bovinas__alcatra_contrafile',
    produto_generico: 'Alcatra / Contrafilé (Bifes)',
    product_type_label: 'Alcatra / Contrafilé (Bifes)',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Alcatra, contrafilé (C/FILE), coxão mole, baby beef e bifes do dia a dia.',
  },
  {
    product_type_key: 'carnes_bovinas__patinho_panela',
    produto_generico: 'Patinho / Carne de Panela',
    product_type_label: 'Patinho / Carne de Panela',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Patinho em peça/cubos/bife, acém, músculo, lagarto, coxão duro e carne de panela.',
  },
  {
    product_type_key: 'carnes_bovinas__carne_moida',
    produto_generico: 'Carne Moída Bovina',
    product_type_label: 'Carne Moída Bovina',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Carne moída bovina (patinho moído, acém moído, coxão moído).',
  },
  {
    product_type_key: 'aves__peito_file_frango',
    produto_generico: 'Peito / Filé de Frango',
    product_type_label: 'Peito / Filé de Frango',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Aves',
    onde_guardamos_efetivo: 'Freezer',
    disambiguation_summary: 'Peito de frango, filé de peito, sassami e filezinho de frango.',
  },
  {
    product_type_key: 'aves__coxa_sobrecoxa_frango',
    produto_generico: 'Coxa / Sobrecoxa de Frango',
    product_type_label: 'Coxa / Sobrecoxa de Frango',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Aves',
    onde_guardamos_efetivo: 'Freezer',
    disambiguation_summary: 'Coxa, sobrecoxa, coxa e sobrecoxa, asa/coxinha da asa e frango a passarinho.',
  },
  {
    product_type_key: 'vinhos_e_espumantes__vinho_tinto',
    produto_generico: 'Vinho Tinto',
    product_type_label: 'Vinho Tinto',
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    onde_guardamos_efetivo: 'Despensa/Armário',
    disambiguation_summary: 'Vinho tinto (TINTO, CAB, Cabernet Sauvignon, Malbec, Carménère, Merlot, Pinot Noir, Syrah).',
  },
  {
    product_type_key: 'vinhos_e_espumantes__vinho_branco_rose',
    produto_generico: 'Vinho Branco / Rosé',
    product_type_label: 'Vinho Branco / Rosé',
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Vinho branco ou rosé (BRANCO, ROSE, SAUV, Sauvignon Blanc, Chardonnay, Pinot Grigio, Vinho Verde).',
  },
  {
    product_type_key: 'vinhos_e_espumantes__espumante',
    produto_generico: 'Espumante / Prosecco',
    product_type_label: 'Espumante / Prosecco',
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Espumante, Prosecco, Champagne, Cava, Brut e Moscatel espumante (ESPUM, PROSECCO, BRUT).',
  },
  {
    product_type_key: 'cervejas__cerveja_lager_puro_malte',
    produto_generico: 'Cerveja Lager / Puro Malte',
    product_type_label: 'Cerveja Lager / Puro Malte',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Cerveja Pilsen, Lager e Puro Malte (Heineken, Stella, Corona, Spaten, Brahma, Amstel, Original).',
  },
  {
    product_type_key: 'cervejas__cerveja_artesanal_ipa',
    produto_generico: 'Cerveja Artesanal / IPA / Especiais',
    product_type_label: 'Cerveja Artesanal / IPA / Especiais',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Cervejas artesanais e especiais (IPA, APA, WEISS, Witbier, Ale, Stout, Belga, Erdinger, Hoegaarden, Goose Island, Baden Baden, Colorado).',
  },
  {
    product_type_key: 'cervejas__cerveja_sem_alcool',
    produto_generico: 'Cerveja Sem Álcool',
    product_type_label: 'Cerveja Sem Álcool',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    onde_guardamos_efetivo: 'Geladeira',
    disambiguation_summary: 'Cerveja sem álcool (ZERO, 0.0, SEM ALC, Heineken 0.0, Brahma Zero, Corona Cero).',
  },
];

export const LEGACY_GENERIC_SPECIALIZED_KEYS: ReadonlySet<string> = new Set([
  'carnes_bovinas__carne_bovina',
  'acougue.carne_bovina',
  'aves__frango',
  'acougue.frango',
  'vinhos_e_espumantes__vinho',
  'bebidas.vinho',
  'cervejas__cerveja',
  'bebidas.cerveja',
]);

export interface ObsoleteTaxonomyMergeTarget {
  readonly from_key: string;
  readonly product_type_key: string;
  readonly produto_generico: string;
  readonly product_type_label: string;
  readonly categoria_macro: CategoriaMacro;
  readonly subcategoria: string;
  readonly onde_guardamos_efetivo: CanonicalStorageLocation;
  readonly default_search_aliases?: ReadonlyArray<string>;
  readonly default_dimensional_profile?: {
    readonly price_basis: 'PER_PACK' | 'PER_WEIGHT' | 'PER_VOLUME';
    readonly unit: 'un' | 'kg' | 'L';
    readonly typical_unit_weight_kg?: number;
  };
}

/**
 * Mapa oficial de fusão de nós obsoletos, duplicados ou específicos demais
 * (nomes próprios/marcas de cupom) para seus respectivos nós canônicos de destino.
 */
export const OBSOLETE_TAXONOMY_NODE_MERGE_MAP: Readonly<
  Record<string, ObsoleteTaxonomyMergeTarget>
> = {
  vinhos_e_espumantes__vinho: {
    from_key: 'vinhos_e_espumantes__vinho',
    product_type_key: 'vinhos_e_espumantes__vinho_tinto',
    produto_generico: 'Vinho Tinto',
    product_type_label: 'Vinho Tinto',
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    onde_guardamos_efetivo: 'Despensa/Armário',
  },
  frutas__banana: {
    from_key: 'frutas__banana',
    product_type_key: 'frutas__banana_nanica',
    produto_generico: 'Banana Nanica',
    product_type_label: 'Banana Nanica',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
  },
  frutas_citricas__limao: {
    from_key: 'frutas_citricas__limao',
    product_type_key: 'frutas_citricas__limao_taiti',
    produto_generico: 'Limão Taiti',
    product_type_label: 'Limão Taiti',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas Cítricas',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
  },
  molhos_e_temperos__fe_em_po_do_ben: {
    from_key: 'molhos_e_temperos__fe_em_po_do_ben',
    product_type_key: 'molhos_e_temperos__tempero_condimento',
    produto_generico: 'Tempero / Condimento',
    product_type_label: 'Tempero / Condimento',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_search_aliases: ['tempero em po', 'condimento', 'tempero misto', 'tempero seco'],
    default_dimensional_profile: {
      price_basis: 'PER_PACK',
      unit: 'kg',
      typical_unit_weight_kg: 0.1,
    },
  },
};

export const OBSOLETE_TAXONOMY_KEYS: ReadonlySet<string> = new Set(
  Object.keys(OBSOLETE_TAXONOMY_NODE_MERGE_MAP),
);

export function resolveObsoleteTaxonomyMergeTarget(
  key?: string | null,
): ObsoleteTaxonomyMergeTarget | null {
  if (typeof key !== 'string' || key.trim().length === 0) return null;
  return OBSOLETE_TAXONOMY_NODE_MERGE_MAP[key.trim().toLowerCase()] ?? null;
}

const CANONICAL_HYGIENE_PRESERVED_LABELS = new Map<
  string,
  { readonly product_type_key: string; readonly produto_generico: string; readonly subcategoria: string }
>([
  [
    'tempero / condimento',
    {
      product_type_key: 'molhos_e_temperos__tempero_condimento',
      produto_generico: 'Tempero / Condimento',
      subcategoria: 'Molhos e Temperos',
    },
  ],
  [
    'tempero condimento',
    {
      product_type_key: 'molhos_e_temperos__tempero_condimento',
      produto_generico: 'Tempero / Condimento',
      subcategoria: 'Molhos e Temperos',
    },
  ],
]);

const SPECIALIZED_NODE_BY_KEY = new Map<string, OfficialSpecializedTaxonomyNode>(
  OFFICIAL_SPECIALIZED_TAXONOMY_NODES.map((node) => [node.product_type_key, node]),
);

const SPECIALIZED_NODE_BY_LABEL = new Map<string, OfficialSpecializedTaxonomyNode>(
  OFFICIAL_SPECIALIZED_TAXONOMY_NODES.map((node) => [
    normalizeLowerAscii(node.produto_generico),
    node,
  ]),
);

/**
 * Localiza um dos 13 nós canônicos especializados oficiais por `product_type_key` ou por
 * `produto_generico` (case/acento-insensível), garantindo preservação exata de rótulo e chave.
 */
export function findOfficialSpecializedNode(input: {
  product_type_key?: string | null;
  produto_generico?: string | null;
  product_type_label?: string | null;
}): OfficialSpecializedTaxonomyNode | null {
  if (typeof input.product_type_key === 'string') {
    const keyNorm = input.product_type_key.trim().toLowerCase();
    const byKey = SPECIALIZED_NODE_BY_KEY.get(keyNorm);
    if (byKey) return byKey;
  }
  for (const rawLabel of [input.produto_generico, input.product_type_label]) {
    if (typeof rawLabel !== 'string' || rawLabel.trim().length === 0) continue;
    const labelNorm = normalizeLowerAscii(rawLabel);
    const byLabel = SPECIALIZED_NODE_BY_LABEL.get(labelNorm);
    if (byLabel) return byLabel;
  }
  return null;
}

/**
 * Gera a chave funcional única `product_type_key` no contrato limpo do Mobile:
 * `subcategoria_slug__produto_generico_slug` (ex.: `iogurtes__iogurte`,
 * `matinais__granola`, `limpadores_multiuso__limpador_multiuso`, `vinhos_e_espumantes__vinho_tinto`).
 * Jamais gera `curadoria.*` ou `outros.*` — retorna `''` se algum segmento for inválido/pendente.
 */
export function buildCanonicalProductTypeKey(
  subcategoria: string,
  produtoGenerico: string,
): string {
  if (containsRetailerBreadcrumb(subcategoria) || containsRetailerBreadcrumb(produtoGenerico)) {
    return '';
  }
  const specialized = findOfficialSpecializedNode({ produto_generico: produtoGenerico });
  if (
    specialized &&
    slugifyCanonicalSegment(subcategoria) === slugifyCanonicalSegment(specialized.subcategoria)
  ) {
    return specialized.product_type_key;
  }
  const preservedHygiene = CANONICAL_HYGIENE_PRESERVED_LABELS.get(
    normalizeLowerAscii(produtoGenerico),
  );
  if (
    preservedHygiene &&
    slugifyCanonicalSegment(subcategoria) === slugifyCanonicalSegment(preservedHygiene.subcategoria)
  ) {
    return preservedHygiene.product_type_key;
  }
  const subSlug = slugifyCanonicalSegment(subcategoria);
  const genericSlug = slugifyCanonicalSegment(produtoGenerico);
  if (FORBIDDEN_KEY_SLUGS.has(subSlug) || FORBIDDEN_KEY_SLUGS.has(genericSlug)) {
    return '';
  }
  return `${subSlug}__${genericSlug}`;
}

/**
 * Valida se uma `product_type_key` segue estritamente o contrato limpo do Mobile
 * (`subcategoria_slug__produto_generico_slug`), sem prefixos legados (`curadoria.`, `outros.`)
 * nem nomes de varejistas.
 */
export function isValidCanonicalProductTypeKey(key?: string | null): boolean {
  if (!key || typeof key !== 'string') {
    return false;
  }
  const trimmed = key.trim().toLowerCase();
  if (!/^[a-z0-9]+(?:_[a-z0-9]+)*__[a-z0-9]+(?:_[a-z0-9]+)*$/.test(trimmed)) {
    return false;
  }
  const [subSlug, genericSlug] = trimmed.split('__');
  if (!subSlug || !genericSlug) {
    return false;
  }
  if (FORBIDDEN_KEY_SLUGS.has(subSlug) || FORBIDDEN_KEY_SLUGS.has(genericSlug)) {
    return false;
  }
  if (containsRetailerBreadcrumb(trimmed)) {
    return false;
  }
  for (const retailerSlug of RETAILER_KEY_SLUGS) {
    if (
      subSlug === retailerSlug ||
      genericSlug === retailerSlug ||
      trimmed.includes(`_${retailerSlug}_`) ||
      trimmed.endsWith(`_${retailerSlug}`) ||
      trimmed.startsWith(`${retailerSlug}_`)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Sanitiza um candidato a `produto_generico` para o formato canônico:
 * - Rejeita trilhas de varejista (`>` / `»` / nomes de supermercados) e valores legados.
 * - Remove ruídos de peso, volume, embalagem e códigos.
 * - Limita a 1–3 palavras significativas (preservando conectivos portugueses como `de`, `em`, `com`),
 *   garantindo um nome doméstico curto, limpo e padronizado (ex.: `Iogurte`, `Leite`,
 *   `Queijo Parmesão`, `Creme de Ricota`, `Bebida Proteica`, `Cerveja`, `Detergente`).
 */
export function sanitizeCanonicalGenericName(value?: string | null): string | null {
  if (!value || typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || containsRetailerBreadcrumb(trimmed)) {
    return null;
  }

  const lowerNorm = normalizeLowerAscii(trimmed);
  if (LEGACY_OR_EMPTY_GENERIC_VALUES.has(lowerNorm)) {
    return null;
  }
  if (/^(?:curadoria|outros)\./i.test(lowerNorm)) {
    return null;
  }

  // Preserva integralmente os rótulos canônicos dos 13 nós especializados oficiais e alvos de higiene
  const officialSpecialized = findOfficialSpecializedNode({ produto_generico: trimmed });
  if (officialSpecialized) {
    return officialSpecialized.produto_generico;
  }
  const preservedHygiene = CANONICAL_HYGIENE_PRESERVED_LABELS.get(lowerNorm);
  if (preservedHygiene) {
    return preservedHygiene.produto_generico;
  }

  // Se vier composto com barra (ex.: "Detergente / Lava-louças"), fica com o termo principal
  const primaryPart = trimmed.split(/\s*\/\s*/)[0] ?? trimmed;

  // Remove medidas/embalagens/códigos e caracteres inválidos
  const cleaned = primaryPart
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:ml|l|lt|litro|litros|kg|g|gr|mg|un|und|unid|pct|cx|gf|bd|tp|vd|sc|fl|rolos?)\b/gi, ' ')
    .replace(/\b(?:c\/|com\s+)?\d+\s*(?:un|und|unid|pcs|pecas|caps|capsulas|saches|folhas|rolos)\b/gi, ' ')
    .replace(/\b\d{3,}\b/g, ' ')
    .replace(/[()[\]{}"'`~^*+=:;!?<>»|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return null;
  }

  const rawTokens = cleaned
    .split(/\s+/)
    .map((t) => t.replace(/^[-–—.,]+|[-–—.,]+$/g, '').trim())
    .filter((t) => t.length > 0);

  if (rawTokens.length === 0) {
    return null;
  }

  // Seleciona no máximo 3 palavras significativas (conectivos curtos de/da/do/em/com não contam)
  const selectedTokens: string[] = [];
  let meaningfulCount = 0;

  for (const token of rawTokens) {
    const tokenLower = normalizeLowerAscii(token);
    if (!tokenLower) continue;

    // Ignora tokens puramente numéricos
    if (/^\d+$/.test(tokenLower)) continue;

    const isConnector = PT_CONNECTORS.has(tokenLower);
    if (isConnector) {
      // Não inicia nem empilha conectivos
      if (selectedTokens.length === 0) continue;
      if (meaningfulCount >= 3) break;
      const lastLower = normalizeLowerAscii(selectedTokens[selectedTokens.length - 1] ?? '');
      if (PT_CONNECTORS.has(lastLower)) continue;
      selectedTokens.push(tokenLower);
      continue;
    }

    if (meaningfulCount >= 3) {
      break;
    }
    selectedTokens.push(token);
    meaningfulCount += 1;
  }

  // Remove conectivo pendurado no final
  while (
    selectedTokens.length > 0 &&
    PT_CONNECTORS.has(normalizeLowerAscii(selectedTokens[selectedTokens.length - 1] ?? ''))
  ) {
    selectedTokens.pop();
  }

  if (selectedTokens.length === 0) {
    return null;
  }

  const formatted = selectedTokens
    .map((token, idx) => {
      const low = token.toLowerCase();
      const asciiLow = normalizeLowerAscii(token);
      if (idx > 0 && PT_CONNECTORS.has(asciiLow)) {
        return asciiLow;
      }
      if (PT_UPPER_ACRONYMS.has(asciiLow)) {
        return asciiLow.toUpperCase();
      }
      return low.charAt(0).toUpperCase() + low.slice(1);
    })
    .join(' ')
    .trim();

  if (!formatted || LEGACY_OR_EMPTY_GENERIC_VALUES.has(normalizeLowerAscii(formatted))) {
    return null;
  }
  if (containsRetailerBreadcrumb(formatted)) {
    return null;
  }

  return formatted;
}

/**
 * Extrai um EAN/GTIN canônico estrito (8, 12, 13 ou 14 dígitos com dígito verificador GS1 válido).
 */
export function extractCanonicalEan(value?: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }
  const validated = validateStrictEan(String(value));
  return validated.valid ? validated.ean : null;
}

export interface CatalogContaminationResult {
  contaminated: boolean;
  reasons: string[];
}

function readNestedStr(
  doc: Record<string, unknown>,
  nested: Record<string, unknown>,
  keys: string[],
): string {
  for (const key of keys) {
    const topVal = doc[key];
    if (typeof topVal === 'string' && topVal.trim().length > 0) {
      return topVal.trim();
    }
    const nestedVal = nested[key];
    if (typeof nestedVal === 'string' && nestedVal.trim().length > 0) {
      return nestedVal.trim();
    }
  }
  return '';
}

/**
 * Detecta se um documento do `global_products_catalog` (ou coleção de catálogo) está
 * contaminado por trilhas de varejista (`Mambo > ...`, `>`), prefixo `outros.`/`outros.mambo_`,
 * prefixo `curadoria.`, `categoria_macro === "Outros"`, divergência `product_type_label !== produto_generico`,
 * `produto_generico` fora do padrão curto (1–3 palavras) ou cômodo inválido (`Outro`).
 */
export function isContaminatedCatalogTaxonomy(
  doc: Record<string, unknown>,
): CatalogContaminationResult {
  const nestedTax =
    doc.taxonomy && typeof doc.taxonomy === 'object'
      ? (doc.taxonomy as Record<string, unknown>)
      : {};

  const categoriaMacro = readNestedStr(doc, nestedTax, ['category_macro', 'categoria_macro']);
  const subcategoria = readNestedStr(doc, nestedTax, ['subcategory', 'subcategoria']);
  const produtoGenerico = readNestedStr(doc, nestedTax, ['produto_generico']);
  const productTypeKey = readNestedStr(doc, nestedTax, ['product_type_key']);
  const productTypeLabel = readNestedStr(doc, nestedTax, ['product_type_label']);
  const rawReceiptDesc = readNestedStr(doc, nestedTax, [
    'clean_display_name',
    'descricao_raw',
    'descricao',
    'nome',
  ]);
  const comodo = readNestedStr(doc, nestedTax, [
    'storage_location',
    'onde_guardamos_efetivo',
    'comodo',
    'onde_guardamos',
  ]);

  const reasons: string[] = [];

  if (containsRetailerBreadcrumb(produtoGenerico) || /[>»]/.test(produtoGenerico)) {
    reasons.push('breadcrumb_in_produto_generico');
  }
  if (containsRetailerBreadcrumb(productTypeLabel) || /[>»]/.test(productTypeLabel)) {
    reasons.push('breadcrumb_in_product_type_label');
  }
  if (containsRetailerBreadcrumb(subcategoria) || /[>»]/.test(subcategoria)) {
    reasons.push('breadcrumb_in_subcategoria');
  }
  if (
    !subcategoria ||
    /\(legado\)/i.test(subcategoria) ||
    LEGACY_OR_EMPTY_GENERIC_VALUES.has(normalizeLowerAscii(subcategoria))
  ) {
    reasons.push('legacy_subcategoria');
  }

  if (productTypeLabel && looksLikeRawReceiptCode(productTypeLabel)) {
    reasons.push('raw_receipt_code_in_product_type_label');
  } else if (
    productTypeLabel &&
    rawReceiptDesc &&
    productTypeLabel.trim() === rawReceiptDesc.trim() &&
    looksLikeRawReceiptCode(rawReceiptDesc)
  ) {
    reasons.push('raw_receipt_code_in_product_type_label');
  }

  if (produtoGenerico && looksLikeRawReceiptCode(produtoGenerico)) {
    reasons.push('raw_receipt_code_in_produto_generico');
  }

  const keyLower = productTypeKey.toLowerCase();
  if (keyLower.length === 0) {
    reasons.push('missing_product_type_key');
  }
  if (keyLower.startsWith('outros.') || keyLower.startsWith('outros__')) {
    reasons.push('outros_prefix_key');
  }
  if (keyLower.startsWith('curadoria.') || keyLower.startsWith('curadoria__')) {
    reasons.push('curadoria_prefix_key');
  }
  if (keyLower.length > 0 && !isValidCanonicalProductTypeKey(keyLower)) {
    if (
      !reasons.includes('outros_prefix_key') &&
      !reasons.includes('curadoria_prefix_key')
    ) {
      reasons.push('legacy_product_type_key_format');
    }
  }
  if (keyLower.length > 0 && containsRetailerBreadcrumb(keyLower)) {
    reasons.push('retailer_in_product_type_key');
  }
  if (keyLower.length > 0) {
    for (const slug of RETAILER_KEY_SLUGS) {
      if (
        keyLower.includes(`.${slug}_`) ||
        keyLower.endsWith(`.${slug}`) ||
        keyLower.includes(`_${slug}_`) ||
        keyLower.endsWith(`_${slug}`)
      ) {
        if (!reasons.includes('retailer_in_product_type_key')) {
          reasons.push('retailer_in_product_type_key');
        }
        break;
      }
    }
  }

  const macroNorm = normalizeLowerAscii(categoriaMacro);
  if (!macroNorm || macroNorm === 'outros' || LEGACY_OR_EMPTY_GENERIC_VALUES.has(macroNorm)) {
    reasons.push('categoria_macro_outros');
  } else if (!isExactOfficialCategoriaMacro(categoriaMacro)) {
    reasons.push('legacy_categoria_macro');
  }

  const comodoNorm = normalizeLowerAscii(comodo);
  if (!comodoNorm || comodoNorm === 'outro' || comodoNorm === 'outros') {
    reasons.push('invalid_comodo');
  }

  if (produtoGenerico && productTypeLabel) {
    if (normalizeLowerAscii(produtoGenerico) !== normalizeLowerAscii(productTypeLabel)) {
      reasons.push('label_generic_mismatch');
    }
  }

  if (produtoGenerico && !containsRetailerBreadcrumb(produtoGenerico)) {
    const officialSpecialized = findOfficialSpecializedNode({
      product_type_key: productTypeKey,
      produto_generico: produtoGenerico,
    });
    const isPreservedHygiene = CANONICAL_HYGIENE_PRESERVED_LABELS.has(
      normalizeLowerAscii(produtoGenerico),
    );
    const isOfficialSeed = CANONICAL_NEW_37_TAXONOMY_NODES_BY_KEY.has(keyLower);
    if (!officialSpecialized && !isPreservedHygiene && !isOfficialSeed) {
      const sanitized = sanitizeCanonicalGenericName(produtoGenerico);
      if (!sanitized) {
        reasons.push('invalid_produto_generico');
      } else {
        const rawMeaningfulWords = produtoGenerico
          .split(/\s+/)
          .filter((w) => !PT_CONNECTORS.has(normalizeLowerAscii(w)) && w.trim().length > 0);
        if (rawMeaningfulWords.length > 3 || produtoGenerico.includes('/')) {
          reasons.push('verbose_produto_generico');
        }
      }
    }
  }

  return {
    contaminated: reasons.length > 0,
    reasons,
  };
}

// ============================================================================
// 9. WHITELIST CANÔNICA EXPANDIDA (37 NÓS NOVOS + CICLO BASAL DEFAULT)
// ============================================================================

export interface CanonicalBasalSeedNode {
  readonly product_type_key: string;
  readonly categoria_macro: CategoriaMacro;
  readonly subcategoria: string;
  readonly produto_generico: string;
  readonly product_type_label: string;
  readonly onde_guardamos_efetivo: CanonicalStorageLocation;
  readonly default_basal_days: number;
}

/**
 * Os 37 novos nós canônicos oficiais para expansão idempotente da `product_taxonomy`
 * (preservando integralmente os 88 nós já existentes no Firestore).
 */
export const CANONICAL_NEW_37_TAXONOMY_NODES: ReadonlyArray<CanonicalBasalSeedNode> = [
  // Despensa e mercearia (10)
  {
    product_type_key: 'graos_e_cereais__arroz_branco',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Arroz Branco',
    product_type_label: 'Arroz Branco',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'graos_e_cereais__feijao_carioca',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Feijão Carioca',
    product_type_label: 'Feijão Carioca',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'cafes_e_chas__cafe_em_po',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Cafés e Chás',
    produto_generico: 'Café em Pó',
    product_type_label: 'Café em Pó',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 15,
  },
  {
    product_type_key: 'molhos_e_temperos__sal_refinado',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Sal Refinado',
    product_type_label: 'Sal Refinado',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 45,
  },
  {
    product_type_key: 'molhos_e_temperos__molho_de_tomate',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Molho de Tomate',
    product_type_label: 'Molho de Tomate',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'oleos_e_azeites__oleo_de_soja',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Óleos e Azeites',
    produto_generico: 'Óleo de Soja',
    product_type_label: 'Óleo de Soja',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
  },
  {
    product_type_key: 'biscoitos_e_snacks__biscoito_salgado',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Biscoito Salgado',
    product_type_label: 'Biscoito Salgado',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'castanhas_e_pastas__pasta_de_amendoim',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Castanhas e Pastas',
    produto_generico: 'Pasta de Amendoim',
    product_type_label: 'Pasta de Amendoim',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'laticinios_uht__creme_de_leite',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Laticínios UHT',
    produto_generico: 'Creme de Leite',
    product_type_label: 'Creme de Leite',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'laticinios_uht__leite_condensado',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Laticínios UHT',
    produto_generico: 'Leite Condensado',
    product_type_label: 'Leite Condensado',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },

  // Frios e laticínios (2)
  {
    product_type_key: 'manteigas_e_margarinas__manteiga',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Manteigas e Margarinas',
    produto_generico: 'Manteiga',
    product_type_label: 'Manteiga',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
  },
  {
    product_type_key: 'frios_embutidos_e_pates__presunto',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    produto_generico: 'Presunto',
    product_type_label: 'Presunto',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
  },

  // Padaria e café da manhã (1)
  {
    product_type_key: 'paes__pao_de_forma_tradicional',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    produto_generico: 'Pão de Forma Tradicional',
    product_type_label: 'Pão de Forma Tradicional',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
  },

  // Hortifrúti (7)
  {
    product_type_key: 'legumes__cebola',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Cebola',
    product_type_label: 'Cebola',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 10,
  },
  {
    product_type_key: 'legumes__alho',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Alho',
    product_type_label: 'Alho',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 14,
  },
  {
    product_type_key: 'legumes__cenoura',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Cenoura',
    product_type_label: 'Cenoura',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 10,
  },
  {
    product_type_key: 'frutas__abacate',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Abacate / Avocado',
    product_type_label: 'Abacate / Avocado',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'frutas__maca',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Maçã',
    product_type_label: 'Maçã',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'frutas__laranja',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Laranja',
    product_type_label: 'Laranja',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'verduras_e_folhosas__alface',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Verduras e Folhosas',
    produto_generico: 'Alface',
    product_type_label: 'Alface',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
  },

  // Congelados e pratos prontos (1)
  {
    product_type_key: 'frutas_e_polpas_congeladas__acai_congelado',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Frutas e Polpas Congeladas',
    produto_generico: 'Açaí Congelado',
    product_type_label: 'Açaí Congelado',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
  },

  // Bebidas (3)
  {
    product_type_key: 'aguas__agua_mineral',
    categoria_macro: 'Bebidas',
    subcategoria: 'Águas',
    produto_generico: 'Água Mineral Sem Gás',
    product_type_label: 'Água Mineral Sem Gás',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
  },
  {
    product_type_key: 'aguas__agua_mineral_com_gas',
    categoria_macro: 'Bebidas',
    subcategoria: 'Águas',
    produto_generico: 'Água Mineral Com Gás',
    product_type_label: 'Água Mineral Com Gás',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
  },
  {
    product_type_key: 'sucos__suco_integral',
    categoria_macro: 'Bebidas',
    subcategoria: 'Sucos',
    produto_generico: 'Suco Integral',
    product_type_label: 'Suco Integral',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
  },

  // Higiene e beleza (5)
  {
    product_type_key: 'papeis_sanitarios__papel_higienico',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Papéis Sanitários',
    produto_generico: 'Papel Higiênico',
    product_type_label: 'Papel Higiênico',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 14,
  },
  {
    product_type_key: 'sabonetes__sabonete_em_barra',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Sabonetes',
    produto_generico: 'Sabonete em Barra',
    product_type_label: 'Sabonete em Barra',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 14,
  },
  {
    product_type_key: 'cuidados_com_o_cabelo__shampoo',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cuidados com o Cabelo',
    produto_generico: 'Shampoo',
    product_type_label: 'Shampoo',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 30,
  },
  {
    product_type_key: 'cuidados_com_o_cabelo__condicionador',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cuidados com o Cabelo',
    produto_generico: 'Condicionador',
    product_type_label: 'Condicionador',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 30,
  },
  {
    product_type_key: 'higiene_cuidados__absorvente_feminino',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Higiene e Cuidados',
    produto_generico: 'Absorvente Feminino',
    product_type_label: 'Absorvente Feminino',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 28,
  },

  // Casa e utilidades (3)
  {
    product_type_key: 'papeis_domesticos__papel_toalha',
    categoria_macro: 'Casa e utilidades',
    subcategoria: 'Papéis Domésticos',
    produto_generico: 'Papel Toalha',
    product_type_label: 'Papel Toalha',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'descarte__saco_de_lixo',
    categoria_macro: 'Casa e utilidades',
    subcategoria: 'Descarte',
    produto_generico: 'Saco de Lixo',
    product_type_label: 'Saco de Lixo',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
  },
  {
    product_type_key: 'limpeza_acessorios__esponja_de_pia',
    categoria_macro: 'Casa e utilidades',
    subcategoria: 'Limpeza e Acessórios',
    produto_generico: 'Esponja de Pia',
    product_type_label: 'Esponja de Pia',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
  },

  // Limpeza e lavanderia (1)
  {
    product_type_key: 'alvejantes_e_desinfetantes__desinfetante',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Alvejantes e Desinfetantes',
    produto_generico: 'Desinfetante',
    product_type_label: 'Desinfetante',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
  },

  // Pet (4)
  {
    product_type_key: 'alimentos_pet__racao_caes',
    categoria_macro: 'Pet',
    subcategoria: 'Alimentos Pet',
    produto_generico: 'Ração para Cães',
    product_type_label: 'Ração para Cães',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
  },
  {
    product_type_key: 'higiene_pet__tapete_higienico',
    categoria_macro: 'Pet',
    subcategoria: 'Higiene Pet',
    produto_generico: 'Tapete Higiênico',
    product_type_label: 'Tapete Higiênico',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
  },
  {
    product_type_key: 'alimentos_pet__racao_gatos',
    categoria_macro: 'Pet',
    subcategoria: 'Alimentos Pet',
    produto_generico: 'Ração para Gatos',
    product_type_label: 'Ração para Gatos',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 21,
  },
  {
    product_type_key: 'higiene_pet__areia_sanitaria',
    categoria_macro: 'Pet',
    subcategoria: 'Higiene Pet',
    produto_generico: 'Areia Sanitária para Gatos',
    product_type_label: 'Areia Sanitária para Gatos',
    onde_guardamos_efetivo: 'Área de serviço',
    default_basal_days: 14,
  },
];

export const CANONICAL_NEW_37_TAXONOMY_NODES_BY_KEY: ReadonlyMap<string, CanonicalBasalSeedNode> =
  new Map(CANONICAL_NEW_37_TAXONOMY_NODES.map((node) => [node.product_type_key, node]));

/**
 * Nós adicionais de alta recorrência infantil calibrados pela POF IBGE (SP renda alta)
 * para composição do bloco Lanche & Café Infantil no Basal V6:
 * - `paes__bisnaguinha` (ciclo basal padrão: 7 dias)
 * - `laticinios__leite_fermentado` (ciclo basal padrão: 7 dias)
 */
export const CANONICAL_POF_CHILDREN_TAXONOMY_NODES: ReadonlyArray<CanonicalBasalSeedNode> = [
  {
    product_type_key: 'paes__bisnaguinha',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    produto_generico: 'Bisnaguinha',
    product_type_label: 'Bisnaguinha',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
  },
  {
    product_type_key: 'laticinios__leite_fermentado',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Laticínios',
    produto_generico: 'Leite Fermentado',
    product_type_label: 'Leite Fermentado',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
  },
];

export const CANONICAL_POF_CHILDREN_TAXONOMY_NODES_BY_KEY: ReadonlyMap<
  string,
  CanonicalBasalSeedNode
> = new Map(CANONICAL_POF_CHILDREN_TAXONOMY_NODES.map((node) => [node.product_type_key, node]));

/**
 * Nós canônicos complementares do Motor Basal V6 Unificado:
 * - Restrição médica Celíaco / Sem Glúten (coexistência ou substituição total):
 *   `paes__pao_de_forma_sem_gluten` (7d) e `massas__macarrao_sem_gluten` (14d)
 * - Cuidados com o Bebê (`bebes > 0`):
 *   `cuidados_bebe__fralda_descartavel` (7d) e `cuidados_bebe__lenco_umedecido` (14d)
 */
export const CANONICAL_BASAL_V6_SPECIAL_TAXONOMY_NODES: ReadonlyArray<CanonicalBasalSeedNode> = [
  {
    product_type_key: 'paes__pao_de_forma_sem_gluten',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    produto_generico: 'Pão de Forma Sem Glúten',
    product_type_label: 'Pão de Forma Sem Glúten',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
  },
  {
    product_type_key: 'massas__macarrao_sem_gluten',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Massas',
    produto_generico: 'Macarrão Sem Glúten',
    product_type_label: 'Macarrão Sem Glúten',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'cuidados_bebe__fralda_descartavel',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cuidados com o Bebê',
    produto_generico: 'Fralda Descartável',
    product_type_label: 'Fralda Descartável',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 7,
  },
  {
    product_type_key: 'cuidados_bebe__lenco_umedecido',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cuidados com o Bebê',
    produto_generico: 'Lenço Umedecido',
    product_type_label: 'Lenço Umedecido',
    onde_guardamos_efetivo: 'Banheiro',
    default_basal_days: 14,
  },
];

export const CANONICAL_BASAL_V6_SPECIAL_TAXONOMY_NODES_BY_KEY: ReadonlyMap<
  string,
  CanonicalBasalSeedNode
> = new Map(
  CANONICAL_BASAL_V6_SPECIAL_TAXONOMY_NODES.map((node) => [node.product_type_key, node]),
);

/**
 * Expansão estruturada de 67 nós canônicos na `product_taxonomy` ativa derivada do
 * cruzamento empírico POF IBGE (SP Renda Alta) × Catálogo das 4 Redes, preservando
 * estritamente a separação conceitual entre Bebidas Proteicas, Isotônicos e Energéticos.
 */
export const CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES: ReadonlyArray<CanonicalBasalSeedNode> = [
  // =========================================================================
  // Despensa e mercearia (Despensa/Armário) — 29 nós
  // =========================================================================
  {
    product_type_key: 'geleias_e_doces_pastosos__geleia',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Geleias e Doces Pastosos',
    produto_generico: 'Geleia',
    product_type_label: 'Geleia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'geleias_e_doces_pastosos__creme_de_avela',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Geleias e Doces Pastosos',
    produto_generico: 'Creme de Avelã',
    product_type_label: 'Creme de Avelã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'geleias_e_doces_pastosos__doce_de_leite',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Geleias e Doces Pastosos',
    produto_generico: 'Doce de Leite',
    product_type_label: 'Doce de Leite',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'sobremesas_em_po__gelatina',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Sobremesas em Pó',
    produto_generico: 'Gelatina',
    product_type_label: 'Gelatina',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'ingredientes_culinarios__fermento_em_po',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Ingredientes Culinários',
    produto_generico: 'Fermento em Pó',
    product_type_label: 'Fermento em Pó',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
  },
  {
    product_type_key: 'ingredientes_culinarios__leite_de_coco',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Ingredientes Culinários',
    produto_generico: 'Leite de Coco',
    product_type_label: 'Leite de Coco',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'ingredientes_culinarios__coco_ralado',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Ingredientes Culinários',
    produto_generico: 'Coco Ralado',
    product_type_label: 'Coco Ralado',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
  },
  {
    product_type_key: 'molhos_e_temperos__maionese',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Maionese',
    product_type_label: 'Maionese',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'molhos_e_temperos__molho_de_soja',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Molho de Soja',
    product_type_label: 'Molho de Soja',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
  },
  {
    product_type_key: 'conservas_vegetais__milho_verde',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Conservas Vegetais',
    produto_generico: 'Milho Verde',
    product_type_label: 'Milho Verde',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'conservas_vegetais__ervilha',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Conservas Vegetais',
    produto_generico: 'Ervilha',
    product_type_label: 'Ervilha',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'conservas_vegetais__palmito',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Conservas Vegetais',
    produto_generico: 'Palmito',
    product_type_label: 'Palmito',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'conservas_vegetais__azeitona',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Conservas Vegetais',
    produto_generico: 'Azeitona',
    product_type_label: 'Azeitona',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'conservas_vegetais__tomate_seco',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Conservas Vegetais',
    produto_generico: 'Tomate Seco',
    product_type_label: 'Tomate Seco',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
  },
  {
    product_type_key: 'graos_e_cereais__feijao_preto',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Feijão Preto',
    product_type_label: 'Feijão Preto',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'graos_e_cereais__grao_de_bico',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Grão de Bico',
    product_type_label: 'Grão de Bico',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'graos_e_cereais__milho_pipoca',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Milho de Pipoca',
    product_type_label: 'Milho de Pipoca',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'farinhas_e_massas_secas__polvilho',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Farinhas e Massas Secas',
    produto_generico: 'Polvilho',
    product_type_label: 'Polvilho',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'farinhas_e_massas_secas__farofa',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Farinhas e Massas Secas',
    produto_generico: 'Farofa',
    product_type_label: 'Farofa',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'farinhas_e_massas_secas__tapioca',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Farinhas e Massas Secas',
    produto_generico: 'Tapioca',
    product_type_label: 'Tapioca',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'achocolatados__achocolatado_em_po',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Achocolatados',
    produto_generico: 'Achocolatado em Pó',
    product_type_label: 'Achocolatado em Pó',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'biscoitos_e_snacks__biscoito_doce',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Biscoito Doce',
    product_type_label: 'Biscoito Doce',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'biscoitos_e_snacks__biscoito_recheado',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Biscoito Recheado',
    product_type_label: 'Biscoito Recheado',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'biscoitos_e_snacks__wafer',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Wafer',
    product_type_label: 'Wafer',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'biscoitos_e_snacks__torrada',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Torrada',
    product_type_label: 'Torrada',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'biscoitos_e_snacks__batata_chips',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Batata Chips',
    product_type_label: 'Batata Chips',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'biscoitos_e_snacks__amendoim_e_castanhas',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Amendoim e Castanhas',
    product_type_label: 'Amendoim e Castanhas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'acucares_e_adocantes__adocante',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Açúcares e Adoçantes',
    produto_generico: 'Adoçante',
    product_type_label: 'Adoçante',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
  },
  {
    product_type_key: 'acucares_e_adocantes__mel',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Açúcares e Adoçantes',
    produto_generico: 'Mel',
    product_type_label: 'Mel',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
  },

  // =========================================================================
  // Bebidas — 6 nós
  // =========================================================================
  {
    product_type_key: 'bebidas_vegetais__bebida_vegetal',
    categoria_macro: 'Bebidas',
    subcategoria: 'Bebidas Vegetais',
    produto_generico: 'Bebida Vegetal',
    product_type_label: 'Bebida Vegetal',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'sucos__suco_pronto',
    categoria_macro: 'Bebidas',
    subcategoria: 'Sucos',
    produto_generico: 'Suco Pronto',
    product_type_label: 'Suco Pronto',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'energeticos__energetico',
    categoria_macro: 'Bebidas',
    subcategoria: 'Energéticos',
    produto_generico: 'Energético',
    product_type_label: 'Energético',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
  },
  {
    product_type_key: 'achocolatados__achocolatado_pronto',
    categoria_macro: 'Bebidas',
    subcategoria: 'Achocolatados',
    produto_generico: 'Achocolatado Pronto',
    product_type_label: 'Achocolatado Pronto',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 14,
  },
  {
    product_type_key: 'destilados_e_drinks__destilado',
    categoria_macro: 'Bebidas',
    subcategoria: 'Destilados e Drinks',
    produto_generico: 'Destilado',
    product_type_label: 'Destilado',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 30,
  },
  {
    product_type_key: 'destilados_e_drinks__bebida_mista_pronta',
    categoria_macro: 'Bebidas',
    subcategoria: 'Destilados e Drinks',
    produto_generico: 'Bebida Mista Pronta',
    product_type_label: 'Bebida Mista Pronta',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
  },

  // =========================================================================
  // Frios e laticínios — 9 nós
  // =========================================================================
  {
    product_type_key: 'leites__leite_em_po',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Leites',
    produto_generico: 'Leite em Pó',
    product_type_label: 'Leite em Pó',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 21,
  },
  {
    product_type_key: 'manteigas_e_margarinas__margarina',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Manteigas e Margarinas',
    produto_generico: 'Margarina',
    product_type_label: 'Margarina',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
  },
  {
    product_type_key: 'queijos__queijo_prato',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo Prato',
    product_type_label: 'Queijo Prato',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 10,
  },
  {
    product_type_key: 'queijos__queijo_processado',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo Processado',
    product_type_label: 'Queijo Processado',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
  },
  {
    product_type_key: 'queijos__queijo_cottage_burrata',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo Cottage / Burrata',
    product_type_label: 'Queijo Cottage / Burrata',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 10,
  },
  {
    product_type_key: 'frios_embutidos_e_pates__mortadela',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    produto_generico: 'Mortadela',
    product_type_label: 'Mortadela',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'frios_embutidos_e_pates__salame',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    produto_generico: 'Salame',
    product_type_label: 'Salame',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
  },
  {
    product_type_key: 'frios_embutidos_e_pates__bacon',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    produto_generico: 'Bacon',
    product_type_label: 'Bacon',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 14,
  },
  {
    product_type_key: 'frios_embutidos_e_pates__linguica',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    produto_generico: 'Linguiça',
    product_type_label: 'Linguiça',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 10,
  },

  // =========================================================================
  // Padaria e café da manhã (Despensa/Armário) — 1 nó
  // =========================================================================
  {
    product_type_key: 'padaria__bolo',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Padaria',
    produto_generico: 'Bolo',
    product_type_label: 'Bolo',
    onde_guardamos_efetivo: 'Despensa/Armário',
    default_basal_days: 7,
  },

  // =========================================================================
  // Congelados e pratos prontos (Freezer) — 6 nós
  // =========================================================================
  {
    product_type_key: 'congelados__pizza_congelada',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Congelados',
    produto_generico: 'Pizza Congelada',
    product_type_label: 'Pizza Congelada',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
  },
  {
    product_type_key: 'congelados__empanado_de_frango',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Congelados',
    produto_generico: 'Empanado de Frango',
    product_type_label: 'Empanado de Frango',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
  },
  {
    product_type_key: 'congelados__batata_congelada',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Congelados',
    produto_generico: 'Batata Congelada',
    product_type_label: 'Batata Congelada',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
  },
  {
    product_type_key: 'congelados__legumes_congelados',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Congelados',
    produto_generico: 'Legumes Congelados',
    product_type_label: 'Legumes Congelados',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
  },
  {
    product_type_key: 'frutas_e_polpas_congeladas__polpa_de_fruta',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Frutas e Polpas Congeladas',
    produto_generico: 'Polpa de Fruta',
    product_type_label: 'Polpa de Fruta',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
  },
  {
    product_type_key: 'plant_based__proteina_vegetal_congelada',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Plant Based',
    produto_generico: 'Proteína Vegetal Congelada',
    product_type_label: 'Proteína Vegetal Congelada',
    onde_guardamos_efetivo: 'Freezer',
    default_basal_days: 14,
  },

  // =========================================================================
  // Carnes, aves e pescados (Geladeira) — 2 nós
  // =========================================================================
  {
    product_type_key: 'pescados_e_frutos_do_mar__peixe_fresco',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Pescados e Frutos do Mar',
    produto_generico: 'Peixe Fresco',
    product_type_label: 'Peixe Fresco',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'carnes_suinas__lombo_suino',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Suínas',
    produto_generico: 'Lombo Suíno',
    product_type_label: 'Lombo Suíno',
    onde_guardamos_efetivo: 'Geladeira',
    default_basal_days: 7,
  },

  // =========================================================================
  // Hortifrúti (Bancada/Fruteira) — 14 nós
  // =========================================================================
  {
    product_type_key: 'frutas__abacaxi',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Abacaxi',
    product_type_label: 'Abacaxi',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'frutas__melancia',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Melancia',
    product_type_label: 'Melancia',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'frutas__melao',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Melão',
    product_type_label: 'Melão',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'frutas__uva',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Uva',
    product_type_label: 'Uva',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'frutas__manga',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Manga',
    product_type_label: 'Manga',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'frutas__maracuja',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Maracujá',
    product_type_label: 'Maracujá',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'legumes__batata_doce',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Batata Doce',
    product_type_label: 'Batata Doce',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 10,
  },
  {
    product_type_key: 'legumes__beterraba',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Beterraba',
    product_type_label: 'Beterraba',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 10,
  },
  {
    product_type_key: 'legumes__pepino',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Pepino',
    product_type_label: 'Pepino',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'legumes__berinjela',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Berinjela',
    product_type_label: 'Berinjela',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'legumes__chuchu',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Chuchu',
    product_type_label: 'Chuchu',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
  {
    product_type_key: 'legumes__repolho',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Repolho',
    product_type_label: 'Repolho',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 10,
  },
  {
    product_type_key: 'legumes__mandioca',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Mandioca',
    product_type_label: 'Mandioca',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 10,
  },
  {
    product_type_key: 'legumes__mandioquinha',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Mandioquinha',
    product_type_label: 'Mandioquinha',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    default_basal_days: 7,
  },
];

export const CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES_BY_KEY: ReadonlyMap<
  string,
  CanonicalBasalSeedNode
> = new Map(CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES.map((node) => [node.product_type_key, node]));

/**
 * Sanitiza `default_basal_days` garantindo inteiro positivo entre 1 e 365 dias.
 */
export function sanitizeDefaultBasalDays(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num)) return undefined;
  const rounded = Math.round(num);
  if (rounded < 1 || rounded > 365) return undefined;
  return rounded;
}

/**
 * Infere o ciclo basal padrão de referência para 2 adultos (`default_basal_days`)
 * diretamente a partir do modelo físico universal de consumo per capita diário
 * (`typical_net_quantity_base / (per_capita_daily_consumption * effectiveConsumers_2p)`),
 * eliminando qualquer bucket artificial fixo de 30 dias em despensa longa.
 */
export function inferDefaultBasalDaysForNode(node: {
  product_type_key?: string | null;
  categoria_macro?: string | null;
  subcategoria?: string | null;
  produto_generico?: string | null;
  onde_guardamos_efetivo?: string | null;
  per_capita_daily_consumption?: number | null;
  consumption_base_unit?: string | null;
  dimensional_profile?: {
    typical_net_quantity_base?: number | null;
    base_unit?: string | null;
    typical_unit_weight_kg?: number | null;
    price_basis?: string | null;
    unit?: string | null;
  } | null;
}): number {
  return inferPhysicalTaxonomySpecForNode(node).default_basal_days_2p;
}
