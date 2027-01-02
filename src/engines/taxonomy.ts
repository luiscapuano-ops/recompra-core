import type {
  CatalogTaxonomyReference,
  CategoriaMacro,
  CategoriaMacroOrPending,
  OndeGuardamosEfetivo,
  OndeGuardamosOrPending,
  ProductTaxonomy,
  SkuEanIdentifier,
  TaxonomyResolutionInput,
  TaxonomyResolutionResult,
} from '../types/index.ts';
import {
  areDescriptionsFamilyCompatible,
  buildCanonicalProductTypeKey,
  containsRetailerBreadcrumb,
  detectCrypticReceiptSuggestion,
  extractCanonicalEan,
  extractSemanticNucleus,
  findOfficialSpecializedNode,
  inferMeasurementDimension,
  inferProteinGroup,
  isContaminatedCatalogTaxonomy,
  isExactOfficialCategoriaMacro,
  isForbiddenStorageLocation,
  isValidCanonicalProductTypeKey,
  LEGACY_GENERIC_SPECIALIZED_KEYS,
  looksLikeRawReceiptCode,
  normalizeCanonicalStorageLocation,
  normalizeUnifiedSubcategory,
  OFFICIAL_SPECIALIZED_TAXONOMY_NODES,
  sanitizeCanonicalGenericName,
  stripRetailerBreadcrumbForSignal,
  toCanonicalStorageLocation,
  type OfficialSpecializedTaxonomyNode,
} from './canonicalTaxonomy.ts';
import { ingestReceiptItem, stripDiacritics } from './ingestion.ts';

interface SemanticRule {
  readonly id: string;
  readonly priority: number;
  readonly match: RegExp;
  readonly exclude?: RegExp;
  readonly categoria_macro: CategoriaMacro;
  readonly subcategoria: string;
  readonly produto_generico: string;
  readonly product_type_key: string;
  readonly product_type_label: string;
  readonly onde_guardamos_efetivo: OndeGuardamosEfetivo;
  readonly dynamicStorage?: (fullUpper: string) => OndeGuardamosEfetivo;
}

interface CrossLinkGuardRule {
  readonly id: string;
  readonly descriptionSignal: RegExp;
  readonly descriptionExclude?: RegExp;
  readonly forbiddenCatalogSignal: RegExp;
  readonly reason: string;
}

const VALID_MACRO_CATEGORIES: ReadonlySet<CategoriaMacro> = new Set<CategoriaMacro>([
  'Frios e laticínios',
  'Despensa e mercearia',
  'Bebidas',
  'Hortifrúti',
  'Padaria e café da manhã',
  'Carnes, aves e pescados',
  'Congelados e pratos prontos',
  'Limpeza e lavanderia',
  'Higiene e beleza',
  'Pet',
  'Casa e utilidades',
]);

const UNIDENTIFIED_LABEL_PATTERN =
  /^(?:nao\s+identificado|desconhecido|indefinido|sem\s+categoria|sem\s+classificacao|unknown|unclassified|n\/a|-)$/i;

/**
 * Regras de bloqueio de vínculos cruzados históricos / corrompidos.
 * Impedem que um registro antigo de catálogo/GTIN/GPC imponha uma taxonomia
 * semanticamente incompatível com o produto real do cupom.
 */
const CROSS_LINK_GUARDS: ReadonlyArray<CrossLinkGuardRule> = [
  {
    id: 'block_limao_to_bebida_proteica',
    descriptionSignal: /\bLIMAO\b/,
    descriptionExclude:
      /\b(?:BEBIDA\s+PROTEICA|WHEY|PROTEIN|PROTEINA|SHAKE|YO\s*PRO|YOPRO|PIRACANJUBA\s+PRO)\b/,
    forbiddenCatalogSignal:
      /\b(?:BEBIDA\s+PROTEICA|BEBIDAS\s+PROTEICAS|PROTEIC[AO]|WHEY|SUPLEMENTO)\b/,
    reason:
      'Bloqueado vínculo cruzado antigo: "Limão" não pode ser classificado como bebida proteica.',
  },
  {
    id: 'block_cha_pronto_to_cerveja',
    descriptionSignal:
      /\b(?:CHA\s+PRONTO|CHA\s+GELADO|CHA\s+MATT?E|CHA\s+VERDE\s+FEEL|MATT?E\s+LEAO|ICE\s+TEA|FUZE\s+TEA|FEEL\s+GOOD|LIPTON)\b/,
    descriptionExclude: /\bCERVEJA\b/,
    forbiddenCatalogSignal: /\b(?:CERVEJA|CERVEJAS|ALCOOLIC[AO]|PILSEN|LAGER|IPA|CHOPP)\b/,
    reason: 'Bloqueado vínculo cruzado antigo: "Chá pronto" não pode ser classificado como cerveja.',
  },
  {
    id: 'block_refrigerante_to_acucar',
    descriptionSignal:
      /\b(?:REFRIGERANTE|COCA[\s-]*COLA|GUARANA|FANTA|SPRITE|PEPSI|SCHWEPPES|KUAT|SUKITA|DOLLY|TUBAINA|SODA\s+LIMONADA)\b/,
    forbiddenCatalogSignal:
      /\b(?:ACUCAR|ACUCARES|ADOCANTE|ADOCANTES|CRISTAL|REFINADO|DEMERARA|MASCAVO)\b/,
    reason:
      'Bloqueado vínculo cruzado antigo: "Refrigerante" não pode ser classificado como açúcar.',
  },
  {
    id: 'block_cerveja_to_cha_ou_refrigerante',
    descriptionSignal:
      /\b(?:CERVEJA|HEINEKEN|BRAHMA|SKOL|ANTARCTICA|AMSTEL|STELLA\s+ARTOIS|CORONA|BUDWEISER|SPATEN|EISENBAHN|ORIGINAL\s+PILSEN|GOOSE\s+ISLAND|HOEGAARDEN|BLUE\s+MOON|BECKS)\b/,
    descriptionExclude: /\bGUARANA\s+ANTARCTICA\b/,
    forbiddenCatalogSignal: /\b(?:CHA\s+PRONTO|CHAS\s+PRONTOS|REFRIGERANTE|REFRIGERANTES)\b/,
    reason:
      'Bloqueado vínculo cruzado: "Cerveja" não pode ser classificada como chá pronto ou refrigerante.',
  },
  {
    id: 'block_agua_sanitaria_to_bebida',
    descriptionSignal: /\b(?:AGUA\s+SANITARIA|CLORO|ALVEJANTE|QBOA|CANDIDA)\b/,
    forbiddenCatalogSignal: /\b(?:BEBIDA|BEBIDAS|AGUA\s+MINERAL|HIDRATACAO)\b/,
    reason:
      'Bloqueado vínculo cruzado crítico: "Água sanitária" não pode ser classificada como bebida.',
  },
  {
    id: 'block_creme_dental_to_laticinio',
    descriptionSignal:
      /\b(?:CREME\s+DENTAL|PASTA\s+DE\s+DENTE|COLGATE|ORAL[\s-]*B|SENSODYNE|SORRISO|CLOSE\s*UP)\b/,
    forbiddenCatalogSignal: /\b(?:LATICINIO|LATICINIOS|CREME\s+DE\s+LEITE|ALIMENTOS)\b/,
    reason:
      'Bloqueado vínculo cruzado: "Creme dental" não pode ser classificado como laticínio/alimento.',
  },
  {
    id: 'block_detergente_limao_to_hortifruti',
    descriptionSignal: /\b(?:DETERGENTE|LAVA[\s-]*LOUCAS|YPE|LIMPOL|MINUANO)\b/,
    forbiddenCatalogSignal: /\b(?:HORTIFRUTI|FRUTAS|LIMAO)\b/,
    reason:
      'Bloqueado vínculo cruzado: "Detergente" com fragrância não pode ser classificado como hortifruti.',
  },
  {
    id: 'block_homus_to_hortifruti',
    descriptionSignal: /\b(?:HOMUS|HUMMUS|BABAGANUCHE|COALHADA\s+SECA)\b/,
    forbiddenCatalogSignal: /\b(?:HORTIFRUTI|CEBOLA|ALHO|LEGUMES)\b/,
    reason:
      'Bloqueado vínculo cruzado: "Homus/Patê" com tempero não pode ser classificado como hortifruti.',
  },
  {
    id: 'block_marmita_to_carne_crua',
    descriptionSignal: /\b(?:MARMITA|LIVUP|LIV\s+UP|PRATO\s+PRONTO)\b/,
    forbiddenCatalogSignal: /\b(?:ACOUGUE|CARNE\s+MOIDA|CARNE\s+BOVINA|FRANGO\s+CRU)\b/,
    reason:
      'Bloqueado vínculo cruzado: "Marmita pronta" não pode ser classificada como carne crua de açougue.',
  },
  {
    id: 'block_molho_mostarda_mel_to_geleia_ou_mel',
    descriptionSignal: /\b(?:MOLHO\s+(?:ALE|ALEMAO|KUHNE|DE\s+MOSTARDA)|KUHNE\s+MOST)\b/,
    forbiddenCatalogSignal: /\b(?:GELEIA|MEL\s+PURO|DOCE)\b/,
    reason:
      'Bloqueado vínculo cruzado: "Molho de mostarda e mel" não pode ser classificado como mel ou geleia.',
  },
];

/**
 * Núcleo semântico determinístico absorvido do Recompra Mobile e unificado com o core.
 * Ordenado por prioridade (compostos, congelados, limpeza/higiene e desambiguadores de
 * núcleo nominal sempre avaliados antes de sabores, frutas e ingredientes genéricos).
 */
const SEMANTIC_CORE_RULES: ReadonlyArray<SemanticRule> = [
  // ============================================================================
  // 1. HIGIENE & LIMPEZA (Prioridade 94–100 — protege contra "Creme", "Água", "Limão")
  // ============================================================================
  {
    id: 'higiene_creme_dental',
    priority: 100,
    match:
      /\b(?:CREME\s+DENTAL|PASTA\s+DE\s+DENTE|COLGATE|ORAL[\s-]*B\s+(?:CREME|PASTA|3D|PRO)|SENSODYNE|SORRISO|CLOSE\s*UP)\b/,
    exclude: /\b(?:ESCOVA|FIO\s+DENTAL|ENXAGUANTE)\b/,
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Higiene Bucal',
    produto_generico: 'Creme Dental',
    product_type_key: 'higiene.creme_dental',
    product_type_label: 'Creme Dental',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    id: 'higiene_escova_dental',
    priority: 100,
    match: /\b(?:ESCOVA\s+DENTAL|ESCOVA\s+DE\s+DENTE)\b/,
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Higiene Bucal',
    produto_generico: 'Escova Dental',
    product_type_key: 'higiene.escova_dental',
    product_type_label: 'Escova Dental',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    id: 'higiene_fio_dental',
    priority: 100,
    match: /\b(?:FIO\s+DENTAL|FITA\s+DENTAL)\b/,
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Higiene Bucal',
    produto_generico: 'Fio Dental',
    product_type_key: 'higiene.fio_dental',
    product_type_label: 'Fio Dental',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    id: 'higiene_enxaguante_bucal',
    priority: 100,
    match: /\b(?:ENXAGUANTE\s+BUCAL|ANTISSEPTICO\s+BUCAL|LISTERINE|PLAX)\b/,
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Higiene Bucal',
    produto_generico: 'Enxaguante Bucal',
    product_type_key: 'higiene.enxaguante_bucal',
    product_type_label: 'Enxaguante Bucal',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    id: 'limpeza_agua_sanitaria',
    priority: 100,
    match: /\b(?:AGUA\s+SANITARIA|QBOA|ALVEJANTE\s+COM\s+CLORO|CANDIDA)\b/,
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Alvejantes e Desinfetantes',
    produto_generico: 'Água Sanitária',
    product_type_key: 'limpeza.agua_sanitaria',
    product_type_label: 'Água Sanitária',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    id: 'limpeza_detergente_maquina',
    priority: 99,
    match:
      /\b(?:DETERGENTE|LAVA[\s-]*LOUCAS?)\b.*\b(?:MAQUINA|EM\s+PO|PO\s+PARA|POWDER|TABLETE(?:S)?|CAPSULA(?:S)?|POD(?:S)?|PASTILHA(?:S)?|AUTOMATICA)\b|\b(?:TABLETE(?:S)?|CAPSULA(?:S)?|POD(?:S)?|POWDER)\b.*\bLAVA[\s-]*LOUCAS?\b/,
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Lava-Louças',
    produto_generico: 'Detergente para Máquina de Lavar Louças',
    product_type_key: 'lava_loucas__detergente_para_maquina_de_lavar_loucas',
    product_type_label: 'Detergente para Máquina de Lavar Louças',
    onde_guardamos_efetivo: 'Área de serviço',
  },
  {
    id: 'limpeza_detergente',
    priority: 98,
    match: /\b(?:DETERGENTE|LAVA[\s-]*LOUCAS|LIMPOL)\b/,
    exclude:
      /\b(?:MAQUINA|EM\s+PO|PO\s+PARA|POWDER|TABLETE(?:S)?|CAPSULA(?:S)?|POD(?:S)?|PASTILHA(?:S)?|AUTOMATICA)\b/,
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Lava-Louças',
    produto_generico: 'Detergente',
    product_type_key: 'limpeza.detergente',
    product_type_label: 'Detergente',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    id: 'limpeza_sabao_liquido',
    priority: 97,
    match:
      /\b(?:LAVA\s+ROUPAS\s+LIQUIDO|SABAO\s+LIQUIDO\s+(?:ROUPAS?|LAVAR|OMO|ARIEL|TIXAN|YPE|BRILHANTE)|(?:OMO|ARIEL|TIXAN|BRILHANTE)\s+LIQUIDO)\b/,
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Lavanderia',
    produto_generico: 'Sabão Líquido',
    product_type_key: 'limpeza.sabao_liquido',
    product_type_label: 'Sabão Líquido',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    id: 'limpeza_sabao_em_po',
    priority: 96,
    match: /\b(?:SABAO\s+EM\s+PO|LAVA\s+ROUPAS|OMO|TIXAN|ARIEL)\b/,
    exclude: /\bLIQUIDO\b/,
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Lavanderia',
    produto_generico: 'Sabão em Pó',
    product_type_key: 'limpeza.sabao_em_po',
    product_type_label: 'Sabão em Pó',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    id: 'limpeza_amaciante',
    priority: 96,
    match: /\b(?:AMACIANTE|DOWNY|COMFORT|FOFO)\b/,
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Lavanderia',
    produto_generico: 'Amaciante',
    product_type_key: 'limpeza.amaciante',
    product_type_label: 'Amaciante',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    id: 'limpeza_alvejante_tira_manchas',
    priority: 96,
    match: /\b(?:VANISH|TIRA[\s-]*MANCHAS|ALVEJANTE\s+SEM\s+CLORO)\b/,
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Lavanderia',
    produto_generico: 'Alvejante',
    product_type_key: 'limpeza.alvejante',
    product_type_label: 'Alvejante',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    id: 'limpeza_desinfetante',
    priority: 96,
    match: /\b(?:DESINFETANTE|PINHO\s+SOL|LYSOFORM|VEJA\s+PERFUMES)\b/,
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Alvejantes e Desinfetantes',
    produto_generico: 'Desinfetante',
    product_type_key: 'limpeza.desinfetante',
    product_type_label: 'Desinfetante',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    id: 'limpeza_multiuso',
    priority: 95,
    match: /\b(?:LIMPADOR\s+MULTIUSO|MULTIUSO|VEJA\s+(?:MULTIUSO|COZINHA|BANHEIRO|GOLD|POWER)|CIF\s+CREMOSO|SAPOLIO)\b/,
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Limpadores Multiuso',
    produto_generico: 'Limpador Multiuso',
    product_type_key: 'limpeza.multiuso',
    product_type_label: 'Limpador Multiuso',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    id: 'limpeza_esponja_aco',
    priority: 95,
    match: /\b(?:ESPONJA|SCOTCH[\s-]*BRITE|BOMBRIL|LA\s+DE\s+ACO|ASSOLAN)\b/,
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Utensílios de Limpeza',
    produto_generico: 'Esponja',
    product_type_key: 'limpeza.esponja',
    product_type_label: 'Esponja',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    id: 'limpeza_saco_lixo',
    priority: 95,
    match: /\b(?:SACO\s+(?:DE\s+|PARA\s+)?LIXO|DOVER\s+LIXO)\b/,
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Descartáveis e Sacos',
    produto_generico: 'Saco de Lixo',
    product_type_key: 'limpeza.saco_lixo',
    product_type_label: 'Saco de Lixo',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    id: 'utilidades_papel_toalha',
    priority: 95,
    match: /\b(?:PAPEL\s+TOALHA|TOALHA\s+DE\s+PAPEL|SNOB\s+TOALHA|KITCHEN\s+TOALHA|GUARDANAPO)\b/,
    categoria_macro: 'Casa e utilidades',
    subcategoria: 'Papéis e Descartáveis',
    produto_generico: 'Papel Toalha',
    product_type_key: 'utilidades.papel_toalha',
    product_type_label: 'Papel Toalha',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'higiene_papel_higienico',
    priority: 95,
    match: /\b(?:PAPEL\s+HIGIENICO|NEVE\s+FOLHA|PERSONAL\s+VIP|DUALETTE)\b/,
    exclude: /\b(?:FILTRO\s+(?:DE\s+)?PAPEL|COADOR(?:ES)?)\b/,
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Papéis Sanitários',
    produto_generico: 'Papel Higiênico',
    product_type_key: 'higiene.papel_higienico',
    product_type_label: 'Papel Higiênico',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    id: 'higiene_sabonete',
    priority: 94,
    match: /\b(?:SABONETE|DOVE\s+BARRA|LUX\s+BOTANICALS|PROTEX|GRANADO\s+SABONETE|PHEBO)\b/,
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Banho',
    produto_generico: 'Sabonete',
    product_type_key: 'higiene.sabonete',
    product_type_label: 'Sabonete',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    id: 'higiene_shampoo',
    priority: 94,
    match: /\b(?:SHAMPOO|XAMPU)\b/,
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cabelos',
    produto_generico: 'Shampoo',
    product_type_key: 'higiene.shampoo',
    product_type_label: 'Shampoo',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    id: 'higiene_condicionador',
    priority: 94,
    match: /\b(?:CONDICIONADOR)\b/,
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cabelos',
    produto_generico: 'Condicionador',
    product_type_key: 'higiene.condicionador',
    product_type_label: 'Condicionador',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    id: 'higiene_desodorante',
    priority: 94,
    match: /\b(?:DESODORANTE|REXONA|NIVEA\s+AEROSSOL|OLD\s+SPICE)\b/,
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Desodorantes',
    produto_generico: 'Desodorante',
    product_type_key: 'higiene.desodorante',
    product_type_label: 'Desodorante',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    id: 'higiene_absorvente_fralda',
    priority: 94,
    match: /\b(?:ABSORVENTE|FRALDA|PAMPERS|HUGGIES|INTIMUS|ALWAYS)\b/,
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cuidados Íntimos e Infantis',
    produto_generico: 'Absorvente',
    product_type_key: 'higiene.absorvente_fralda',
    product_type_label: 'Absorvente',
    onde_guardamos_efetivo: 'Banheiro',
  },

  // ============================================================================
  // 2. CONGELADOS & REFEIÇÕES PRONTAS (Prioridade 93 — acima de carnes/queijos crus)
  // ============================================================================
  {
    id: 'congelados_marmita_pronta',
    priority: 93,
    match: /\b(?:MARMITA|LIVUP|LIV\s+UP|PRATO\s+PRONTO|REFEICAO\s+PRONTA)\b/,
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Refeições Prontas e Salgados',
    produto_generico: 'Marmita Pronta',
    product_type_key: 'congelados.marmita_pronta',
    product_type_label: 'Marmita Pronta',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    id: 'congelados_pao_de_queijo',
    priority: 93,
    match: /\b(?:PAO\s+DE\s+QUEIJO|FORNO\s+DE\s+MINAS)\b/,
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Refeições Prontas e Salgados',
    produto_generico: 'Pão de Queijo',
    product_type_key: 'congelados.pao_de_queijo',
    product_type_label: 'Pão de Queijo',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    id: 'congelados_guioza',
    priority: 93,
    match: /\b(?:GUIOZA|GYOZA|LONG\s+WAY)\b/,
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Refeições Prontas e Salgados',
    produto_generico: 'Guioza',
    product_type_key: 'congelados.guioza',
    product_type_label: 'Guioza',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    id: 'congelados_pizza_lasanha',
    priority: 93,
    match: /\b(?:LASANHA|PIZZA\s+(?:CONGELAD|SADIA|PERDIGAO|SEARA|MUSSARELA|CALABRESA|4\s+QUEIJOS|PORTUGUESA)|^PIZZA\b)\b/,
    exclude: /\b(?:MASSA\s+DE\s+PIZZA|MOLHO\s+DE\s+PIZZA)\b/,
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Refeições Prontas e Salgados',
    produto_generico: 'Prato Congelado',
    product_type_key: 'congelados.prato_congelado',
    product_type_label: 'Prato Congelado',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    id: 'congelados_hamburguer_empanado',
    priority: 93,
    match: /\b(?:HAMBURGU?ER|NUGGETS|EMPANADO\s+DE\s+FRANGO|STEAK\s+DE\s+FRANGO|TEKITOS)\b/,
    exclude: /\bPAO\s+DE\s+HAMBURGU?ER\b/,
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Refeições Prontas e Salgados',
    produto_generico: 'Hambúrguer',
    product_type_key: 'congelados.empanado_hamburguer',
    product_type_label: 'Hambúrguer',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    id: 'congelados_sorvete_acai',
    priority: 93,
    match: /\b(?:SORVETE|ACAI|PICOLE|GELATO|KIBON|HAAGEN[\s-]*DAZS|BENGERRY|BEN\s+E\s+JERRY)\b/,
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Sorvetes e Sobremesas',
    produto_generico: 'Sorvete',
    product_type_key: 'congelados.sorvete',
    product_type_label: 'Sorvete',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    id: 'congelados_fruta_polpa',
    priority: 93,
    match:
      /\b(?:POLPA\s+(?:DE\s+)?(?:FRUTA|MORANGO|MARACUJA|ACAI|ACEROLA|MANGA|ABACAXI|CAJU|GOIABA|LIMAO)|(?:FRUTA|MORANGO|FRAMBOESA|MIRTILO|AMORA|MANGA)\s+CONGELAD[OA])\b/,
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Frutas e Polpas Congeladas',
    produto_generico: 'Fruta Congelada',
    product_type_key: 'congelados.fruta_congelada',
    product_type_label: 'Fruta Congelada',
    onde_guardamos_efetivo: 'Freezer',
  },

  // ============================================================================
  // 3. BEBIDAS & INFUSÕES (Prioridade 85–92 — acima de sabores e "Açúcar")
  // ============================================================================
  {
    id: 'bebidas_bebida_proteica',
    priority: 92,
    match:
      /\b(?:BEB(?:IDA)?\.?\s+PROTEIC[AO]|HIDRO\s*PROTEIN\w*|HYDRO\s*PROTEIN\w*|CLEAR\s+PROTEIN\w*|PROTEIN\s+DRINK|DRINK\s+PROTEIN\w*|HIGH\s+PROTEIN|WHEY\s+(?:PRONTO|DRINK|SHAKE|PROTEIN)|WHEY|YOPRO|YO\s*PRO|PIRACANJUBA\s+PRO|ITALAC\s+PRO|VERDE\s+CAMPO\s+NATURAL\s+WHEY|NATURAL\s+WHEY|SHAKE\s+PROTEIC[AO]|(?:BEB(?:IDA)?\.?|DRINK|AGUA|HIDRO|HYDRO|REFRESCANTE)\s+(?:[A-Z0-9./-]+\s+){0,4}PROTEIN[AS]?|\d{1,2}\s*G\s*(?:DE\s+)?PROT(?:EINA|EIN)?)\b/,
    exclude:
      /\b(?:BARRA|BARRINHA|COOKIE|BISCOITO|IOGURTE|GRANOLA|PASTA|CREME|BOLO|PAO|MACARRAO|PANQUECA|REFILL|POTE\s+\d+(?:G|KG)|SACHE\s+\d+G)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Bebidas Proteicas',
    produto_generico: 'Bebida Proteica',
    product_type_key: 'bebidas.bebida_proteica',
    product_type_label: 'Bebida Proteica',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_cha_pronto',
    priority: 91,
    match:
      /\b(?:CHA\s+PRONTO|CHA\s+GELADO|CHA\s+MATT?E|CHA\s+VERDE\s+FEEL|MATT?E\s+LEAO|ICE\s+TEA|FUZE\s+TEA|FEEL\s+GOOD|LIPTON\s+ICE|KOMBUCHA)\b/,
    exclude: /\b(?:CERVEJA|SACHE|SAQUINHO)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Chás Prontos',
    produto_generico: 'Chá Pronto',
    product_type_key: 'bebidas.cha_pronto',
    product_type_label: 'Chá Pronto',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_cha_sache',
    priority: 91,
    match:
      /\b(?:CHA\s+(?:DE\s+)?(?:CAMOMILA|CIDREIRA|ERVA\s+DOCE|HORTELA|BOLDO|HIBISCO|CAPIM\s+SANTO)|CHA\s+(?:EM\s+)?SACHE|DR\s+OETKER\s+CHA|LEAO\s+SACHE|CHA\s+VERDE\s+SACHE)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Cafés e Chás',
    produto_generico: 'Chá em Sachê',
    product_type_key: 'bebidas.cha_sache',
    product_type_label: 'Chá em Sachê',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'bebidas_isotonico',
    priority: 91,
    match: /\b(?:ISOTONICO|HIDROELETROLITIC[OA]|GATORADE|POWERADE)\b/,
    exclude:
      /\b(?:PROTEIN[AS]?|WHEY|HIDRO\s*PROTEIN\w*|HYDRO\s*PROTEIN\w*|CLEAR\s+PROTEIN\w*|\d{1,2}\s*G\s*(?:DE\s+)?PROT(?:EINA|EIN)?|PROT(?:EINA|EIN)?\s*\d{1,2}\s*G)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Isotônicos',
    produto_generico: 'Isotônico',
    product_type_key: 'bebidas.isotonico',
    product_type_label: 'Isotônico',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_energetico',
    priority: 91,
    match: /\b(?:ENERGETICO|RED\s+BULL|MONSTER\s+ENERGY|TNT\s+ENERGY|BALY\s+ENERGY|FUSION\s+ENERGY)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Energéticos',
    produto_generico: 'Energético',
    product_type_key: 'bebidas.energetico',
    product_type_label: 'Energético',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_refrigerante',
    priority: 90,
    match:
      /\b(?:REFRIGERANTE|COCA[\s-]*COLA|GUARANA|FANTA|SPRITE|PEPSI|SCHWEPPES|KUAT|SUKITA|DOLLY|TUBAINA|SODA\s+LIMONADA|H2OH)\b/,
    exclude: /\b(?:GUARANA\s+EM\s+PO|CAPSULA|XAROPE|EXTRATO\s+DE\s+GUARANA)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Refrigerantes',
    produto_generico: 'Refrigerante',
    product_type_key: 'bebidas.refrigerante',
    product_type_label: 'Refrigerante',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_cerveja_sem_alcool',
    priority: 92,
    match:
      /\b(?:(?:CERVEJA|CERV\.?|CHOPP|CHOPE|HEINEKEN|BRAHMA|BUDWEISER|CORONA|STELLA|AMSTEL|BECKS|ESTRELLA|ITAIPAVA)\s+(?:[A-Z0-9./-]+\s+){0,4}(?:ZERO\s+ALC(?:OOL)?|0(?:[.,]0)?%|0[.,]0|SEM\s+ALC(?:OOL)?|S\s*\/\s*ALC(?:OOL)?|NAO[\s-]*ALCOOLIC[OA]?|DESALCOOLIZAD[OA]?|(?:ZERO|CERO)(?!\s+(?:DE\s+)?(?:GLUTEN|ACUCAR|AZUCAR|CARB|CARBO|CALOR|KCAL|SODIO|GORDURA|LACTOSE)))|(?:CERVEJA|CERV\.?|CHOPP|CHOPE)\s+0(?=$|[^0-9.,])|(?:ZERO\s+ALC(?:OOL)?|SEM\s+ALC(?:OOL)?|S\s*\/\s*ALC(?:OOL)?|0(?:[.,]0)?%|0[.,]0|NAO[\s-]*ALCOOLIC[OA]?|DESALCOOLIZAD[OA]?)\s+(?:[A-Z0-9./-]+\s+){0,2}(?:CERVEJA|CERV\.?|CHOPP|CHOPE|HEINEKEN|BRAHMA|BUDWEISER|CORONA|STELLA))\b/,
    exclude: /\b(?:REFRIGERANTE|COCA|GUARANA|PEPSI|SPRITE|FANTA|CHA|SUCO)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    produto_generico: 'Cerveja Sem Álcool',
    product_type_key: 'cervejas__cerveja_sem_alcool',
    product_type_label: 'Cerveja Sem Álcool',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_cerveja_artesanal_ipa',
    priority: 91,
    match:
      /\b(?:(?:CERVEJA|CERV\.?)\s+(?:[A-Z0-9./-]+\s+){0,4}(?:IPA|APA|WEISS(?:BIER)?|WEIZEN|WITBIER|ALE|STOUT|PORTER|BELGA|BELGIAN|ARTESANAL|ESPECIAL|GOLDEN|PALE\s+ALE|SESSION\s+IPA|RED\s+ALE|TRIPEL|DUBBEL|SOUR|GOSE)|GOOSE\s+ISLAND|GOOSE\s+ISLAN|HOEGAARDEN|BLUE\s+MOON|ERDINGER|PAULANER|FRANZISKANER|BADEN\s+BADEN|CERV\.?\s+BADEN|COLORADO\s+(?:APPIA|INDICA|CAUIM|RIBEIRAO|DEMOISELLE)|PATAGONIA\s+(?:IPA|WEISSE|AMBER|BOHEMIAN)|LAGUNITAS|WALS|LEFFE|DUVEL|CHIMAY|LA\s+CHOUFFE|DELIRIUM)\b/,
    exclude: /\b(?:GUARANA\s+ANTARCTICA|CHA\s+PRONTO|ICE\s+TEA|ZERO\s+ALCOOL|SEM\s+ALC(?:OOL)?|0[.,]0|0%)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    produto_generico: 'Cerveja Artesanal / IPA / Especiais',
    product_type_key: 'cervejas__cerveja_artesanal_ipa',
    product_type_label: 'Cerveja Artesanal / IPA / Especiais',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_cerveja_lager_puro_malte',
    priority: 90,
    match:
      /\b(?:CERVEJA|CERV\.?|HEINEKEN|BRAHMA|SKOL|AMSTEL|STELLA\s+ARTOIS|CORONA\s+EXTRA|CORONA\s+CERV(?:EJA)?|BUDWEISER|SPATEN|EISENBAHN|BOHEMIA|COLORADO|BECKS|ORIGINAL\s+PILSEN|SERRA\s+MALTE|DEVASSA|IMPERIO|PETRA|CHOPP)\b/,
    exclude: /\b(?:GUARANA\s+ANTARCTICA|CHA\s+PRONTO|ICE\s+TEA|ZERO\s+ALCOOL|SEM\s+ALC(?:OOL)?|0[.,]0|0%)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    produto_generico: 'Cerveja Lager / Puro Malte',
    product_type_key: 'cervejas__cerveja_lager_puro_malte',
    product_type_label: 'Cerveja Lager / Puro Malte',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_agua_coco',
    priority: 89,
    match: /\b(?:AGUA\s+DE\s+COCO|KERO\s+COCO|SOCOCO\s+AGUA|OBRIGADO\s+AGUA\s+DE\s+COCO)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Águas e Bebidas Vegetais',
    produto_generico: 'Água de Coco',
    product_type_key: 'bebidas.agua_coco',
    product_type_label: 'Água de Coco',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_agua_mineral',
    priority: 88,
    match:
      /\b(?:AGUA\s+MINERAL|AGUA\s+(?:COM|SEM)\s+GAS|BONAFONT|MINALBA|CRYSTAL\s+AGUA|PRATA\s+AGUA|ACQUA\s+PANNA|SAN\s+PELLEGRINO)\b/,
    exclude: /\b(?:SANITARIA|COCO)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Águas',
    produto_generico: 'Água Mineral',
    product_type_key: 'bebidas.agua_mineral',
    product_type_label: 'Água Mineral',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_espumante',
    priority: 89,
    match:
      /\b(?:ESPUMANTE|ESPUM\.?|PROSECCO|CHAMPAGNE|CAVA\s+BRUT|BRUT\s+(?:ROSE|BRANCO|750)|CHANDON|FREIXENET|SALTON\s+BRUT|CASA\s+PERINI\s+ESPUM(?:ANTE)?|MOSCATEL\s+ESPUM(?:ANTE)?)\b/,
    exclude: /\bVINAGRE\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    produto_generico: 'Espumante / Prosecco',
    product_type_key: 'vinhos_e_espumantes__espumante',
    product_type_label: 'Espumante / Prosecco',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_vinho_branco_rose',
    priority: 89,
    match:
      /\b(?:(?:VINHO|VH)\s+(?:[A-Z0-9./-]+\s+){0,3}(?:BRANCO|ROSE|ROSADO|VERDE|SAUV\.?\s*BLANC|CHARDONNAY|PINOT\s+GRIGIO|RIESLING|TORRONTES)|SAUVIGNON\s+BLANC|SAUV\.?\s+BLANC|CHARDONNAY|PINOT\s+GRIGIO|VINHO\s+VERDE)\b/,
    exclude: /\b(?:VINAGRE|ESPUMANTE|ESPUM\.?|PROSECCO|CHAMPAGNE|MOLHO|SALMON|SALMAO)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    produto_generico: 'Vinho Branco / Rosé',
    product_type_key: 'vinhos_e_espumantes__vinho_branco_rose',
    product_type_label: 'Vinho Branco / Rosé',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_vinho_tinto',
    priority: 88,
    match:
      /\b(?:VINHO\s+TINTO|VINHO|CABERNET(?:\s+SAUVIGNON)?|\bCAB\.?\s+SAUV|MALBEC|CARMENERE|MERLOT|PINOT\s+NOIR|SYRAH|SHIRAZ|TEMPRANILLO|TANNAT|SANGIOVESE|CHIANTI|BORDEAUX|RIOJA)\b/,
    exclude: /\b(?:VINAGRE|BRANCO|ROSE|ROSADO|ESPUMANTE|ESPUM\.?|PROSECCO|CHAMPAGNE)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    produto_generico: 'Vinho Tinto',
    product_type_key: 'vinhos_e_espumantes__vinho_tinto',
    product_type_label: 'Vinho Tinto',
    onde_guardamos_efetivo: 'Despensa/Armário',
  },
  {
    id: 'bebidas_destilado',
    priority: 87,
    match: /\b(?:VODKA|WHISKY|WHISKEY|GIN\s+(?:TANQUERAY|BEEFEATER|BOMBAY|GORDONS|SEAGERS)|CACHACA|TEQUILA|APEROL|CAMPARI|LICOR\s+DE)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Destilados',
    produto_generico: 'Destilado',
    product_type_key: 'bebidas.destilado',
    product_type_label: 'Destilado',
    onde_guardamos_efetivo: 'Adega / Bar',
  },
  {
    id: 'bebidas_suco',
    priority: 86,
    match: /\b(?:SUCO|NECTAR\s+DE|DEL\s+VALLE|AURORA\s+UVA|NATURAL\s+ONE|MAGUARY)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Sucos e Néctares',
    produto_generico: 'Suco',
    product_type_key: 'bebidas.suco',
    product_type_label: 'Suco',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'bebidas_cafe_capsula',
    priority: 86,
    match:
      /\b(?:CAFE\s+(?:EM\s+)?CAPSULA|CAPSULA(?:S)?\s+(?:DE\s+)?CAFE|NESPRESSO|DOLCE\s+GUSTO|LOR\s+CAPSULA|TRES\s+CORACOES\s+CAPSULA)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Cafés',
    produto_generico: 'Café em Cápsula',
    product_type_key: 'bebidas.cafe_capsula',
    product_type_label: 'Café em Cápsula',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'bebidas_cafe',
    priority: 85,
    match:
      /\b(?:CAFE\s+(?:EM\s+PO|TORRADO|MOIDO|SOLUVEL|EM\s+GRAOS|EXTRAFORTE|TRADICIONAL|MELITTA|PILAO|3\s+CORACOES|NESCAFE)|^CAFE\b|MELITTA|PILAO)\b/,
    exclude: /\b(?:CAPSULA|NESPRESSO|DOLCE\s+GUSTO|FILTRO|COADOR|BISCOITO|BOLO|BALA)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Cafés',
    produto_generico: 'Café',
    product_type_key: 'bebidas.cafe',
    product_type_label: 'Café',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'bebidas_achocolatado',
    priority: 85,
    match: /\b(?:ACHOCOLATADO|NESCAU|TODDY|OVOMALTINE|TODDYNHO)\b/,
    exclude: /\b(?:COOKIE|BISCOITO|BOLO)\b/,
    categoria_macro: 'Bebidas',
    subcategoria: 'Achocolatados',
    produto_generico: 'Achocolatado',
    product_type_key: 'bebidas.achocolatado',
    product_type_label: 'Achocolatado',
    onde_guardamos_efetivo: 'Despensa',
  },

  // ============================================================================
  // 4. LATICÍNIOS, QUEIJOS, FRIOS & PATÊS (Prioridade 80–85)
  // ============================================================================
  {
    id: 'frios_homus',
    priority: 85,
    match: /\b(?:HOMUS|HUMMUS|BABAGANUCHE|COALHADA\s+SECA|PATE\s+DE|ANTEPASTO|SAJ\s+HOMUS)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    produto_generico: 'Homus',
    product_type_key: 'frios.homus',
    product_type_label: 'Homus',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_cream_cheese',
    priority: 85,
    match: /\b(?:CREAM\s+CHEESE|PHILADELPHIA)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos Cremosos',
    produto_generico: 'Cream Cheese',
    product_type_key: 'laticinios.cream_cheese',
    product_type_label: 'Cream Cheese',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_creme_ricota',
    priority: 85,
    match: /\b(?:CREME\s+DE\s+RICOTA)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos Cremosos',
    produto_generico: 'Creme de Ricota',
    product_type_key: 'laticinios.creme_ricota',
    product_type_label: 'Creme de Ricota',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_queijo_mussarela',
    priority: 84,
    match:
      /\b(?:QUEIJO\s+MUSSARELA|QUEIJO\s+MUCARELA|MUSSARELA\s+(?:FATIAD|PECA|RALAD|BOLA|BUFALA)|^MUSSARELA\b|^MUCARELA\b|MOZZARELLA)\b/,
    exclude: /\b(?:PAO\s+DE\s+QUEIJO|BISCOITO|PIZZA|LASANHA)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo Mussarela',
    product_type_key: 'laticinios.queijo_mussarela',
    product_type_label: 'Queijo Mussarela',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_queijo_prato',
    priority: 84,
    match: /\b(?:QUEIJO\s+PRATO)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo Prato',
    product_type_key: 'laticinios.queijo_prato',
    product_type_label: 'Queijo Prato',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_queijo_minas',
    priority: 84,
    match: /\b(?:QUEIJO\s+MINAS|MINAS\s+FRESCAL|MINAS\s+PADRAO)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo Minas',
    product_type_key: 'laticinios.queijo_minas',
    product_type_label: 'Queijo Minas',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_queijo_parmesao',
    priority: 84,
    match: /\b(?:QUEIJO\s+PARMESAO|PARMESAO\s+(?:RALAD|PECA|CUNHA|FAIXA)|^PARMESAO\b)\b/,
    exclude: /\b(?:BISCOITO|SALGADINHO|MACARRAO|MOLHO)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo Parmesão',
    product_type_key: 'laticinios.queijo_parmesao',
    product_type_label: 'Queijo Parmesão',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_queijo_generico',
    priority: 82,
    match: /\b(?:QUEIJO|GORGONZOLA|PROVOLONE|CHEDDAR|COALHO|BRIE|RICOTA|COTTAGE|GOUDA|EMMENTAL|GRUYERE)\b/,
    exclude: /\b(?:PAO\s+DE\s+QUEIJO|BISCOITO|SALGADINHO|MACARRAO|CREME\s+DE\s+RICOTA)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo',
    product_type_key: 'laticinios.queijo',
    product_type_label: 'Queijo',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_requeijao',
    priority: 82,
    match: /\b(?:REQUEIJAO|CATUPIRY)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos Cremosos',
    produto_generico: 'Requeijão',
    product_type_key: 'laticinios.requeijao',
    product_type_label: 'Requeijão',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_iogurte',
    priority: 82,
    match: /\b(?:IOGURTE|ATILATTE|YORGUS|ACTIVIA|DANONINHO|YAKULT|COALHADA|DANONE\s+GREGO|VIGOR\s+GREGO)\b/,
    exclude: /\b(?:BEBIDA\s+PROTEICA|WHEY|CREME\s+DE\s+RICOTA|COALHADA\s+SECA)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Iogurtes',
    produto_generico: 'Iogurte',
    product_type_key: 'laticinios.iogurte',
    product_type_label: 'Iogurte',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_manteiga',
    priority: 82,
    match: /\b(?:MANTEIGA|AVIACAO\s+MANTEIGA|PRESIDENT\s+MANTEIGA)\b/,
    exclude: /\b(?:BISCOITO|BOLACHA|AMANTEIGAD)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Manteigas e Margarinas',
    produto_generico: 'Manteiga',
    product_type_key: 'laticinios.manteiga',
    product_type_label: 'Manteiga',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_margarina',
    priority: 82,
    match: /\b(?:MARGARINA|QUALY|DORIANA|BECEL|CLAYBOM)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Manteigas e Margarinas',
    produto_generico: 'Margarina',
    product_type_key: 'laticinios.margarina',
    product_type_label: 'Margarina',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'laticinios_leite_condensado',
    priority: 82,
    match: /\b(?:LEITE\s+CONDENSADO|LEITE\s+MOCA)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Laticínios Culinários',
    produto_generico: 'Leite Condensado',
    product_type_key: 'laticinios.leite_condensado',
    product_type_label: 'Leite Condensado',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'laticinios_creme_de_leite',
    priority: 82,
    match: /\bCREME\s+DE\s+LEITE\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Laticínios Culinários',
    produto_generico: 'Creme de Leite',
    product_type_key: 'laticinios.creme_de_leite',
    product_type_label: 'Creme de Leite',
    onde_guardamos_efetivo: 'Despensa',
    dynamicStorage: (upper) =>
      /\b(?:FRESCO|PASTEURIZADO|XANDO|VERDE\s+CAMPO|ATILATTE)\b/.test(upper)
        ? 'Geladeira'
        : 'Despensa',
  },
  {
    id: 'laticinios_leite',
    priority: 80,
    match:
      /\b(?:LEITE\s+(?:UHT|LONGA\s+VIDA|INTEGRAL|DESNATADO|SEMIDESNATADO|TIPO\s+A|FRESCO|PASTEURIZADO|ZERO\s+LACTOSE|SEM\s+LACTOSE|EM\s+PO|FERMENTADO)|^LEITE\b)\b/,
    exclude:
      /\b(?:CREME\s+DE\s+LEITE|LEITE\s+CONDENSADO|LEITE\s+DE\s+COCO|DO\s+LEITE|DOCE\s+DE\s+LEITE|CHOCOLATE\s+AO\s+LEITE|PAO\s+DE\s+LEITE|BISCOITO)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Leites',
    produto_generico: 'Leite',
    product_type_key: 'laticinios.leite',
    product_type_label: 'Leite',
    onde_guardamos_efetivo: 'Despensa',
    dynamicStorage: (upper) =>
      /\b(?:TIPO\s+A|FRESCO|PASTEURIZADO|XANDO|ATILATTE|FERMENTADO)\b/.test(upper)
        ? 'Geladeira'
        : 'Despensa',
  },
  {
    id: 'laticinios_ovos',
    priority: 81,
    match: /\b(?:OVOS?\s+(?:BRANCO|VERMELHO|CAIPIRA|ORGANICO|JUMBO|GRANDE|EXTRA|C\/\d+)|^OVOS?\b)\b/,
    exclude: /\b(?:PASCOA|CHOCOLATE|CODORNA\s+CONSERVA|MACARRAO\s+COM\s+OVOS)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Ovos',
    produto_generico: 'Ovos',
    product_type_key: 'laticinios.ovos',
    product_type_label: 'Ovos',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'frios_presunto',
    priority: 80,
    match: /\bPRESUNTO\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    produto_generico: 'Presunto',
    product_type_key: 'frios.presunto',
    product_type_label: 'Presunto',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'frios_peito_peru',
    priority: 80,
    match: /\b(?:PEITO\s+DE\s+PERU|BLANQUET)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    produto_generico: 'Peito de Peru',
    product_type_key: 'frios.peito_peru',
    product_type_label: 'Peito de Peru',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'frios_salame_mortadela',
    priority: 80,
    match: /\b(?:SALAME|MORTADELA|COPA\s+FATIADA|ROSBIFE)\b/,
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    produto_generico: 'Embutido',
    product_type_key: 'frios.embutido',
    product_type_label: 'Embutido',
    onde_guardamos_efetivo: 'Geladeira',
  },

  // ============================================================================
  // 5. AÇOUGUE E PEIXARIA (Prioridade 73–79 — separação estrita por proteína)
  // ============================================================================
  {
    id: 'acougue_camarao',
    priority: 79,
    match: /\b(?:CAMARAO|CAMAROES)\b/,
    exclude: /\b(?:TEMPERO|CALDO|SALGADINHO)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Pescados e Frutos do Mar',
    produto_generico: 'Camarão',
    product_type_key: 'acougue.camarao',
    product_type_label: 'Camarão',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    id: 'acougue_peixe',
    priority: 78,
    match: /\b(?:SALMAO|TILAPIA|BACALHAU|MERLUZA|FILE\s+DE\s+PEIXE|PEIXE\s+(?:FRESCO|CONGELADO|POSTA)|PANGA|CACAO|LULA|POLVO|VIEIRA|MEXILHAO|OSTRA|ROBALO|PESCADA|TRUTA|ABROTEA)\b/,
    exclude: /\b(?:RACAO|PET|GATO|SACHE\s+GATO)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Pescados e Frutos do Mar',
    produto_generico: 'Peixe',
    product_type_key: 'acougue.peixe',
    product_type_label: 'Peixe',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    id: 'acougue_carne_moida',
    priority: 79,
    match:
      /(?:\b(?:CARNE\s+MOIDA|PATINHO\s+MOID[OA]|ACEM\s+MOID[OA]|COXAO\s+MOID[OA]|MOIDA\s+BOV(?:INA)?)\b|CARNEMOIDA)/,
    exclude: /\b(?:SUIN[OA]|PORCO|FRANGO|TEMPERO|CALDO|GUIOZA|GYOZA|MARMITA|PRATO\s+PRONTO|LASANHA|ESCONDIDINHO|ARROZ|FEIJAO|PURE|LIVUP|HAMBURGU?ER|HAMB)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Carne Moída Bovina',
    product_type_key: 'carnes_bovinas__carne_moida',
    product_type_label: 'Carne Moída Bovina',
    onde_guardamos_efetivo: 'Geladeira',
    dynamicStorage: (upper) =>
      /\b(?:CONGELAD[OA]|DO\s+CHEF|SWIFT|SEARA\s+CONG|FRIBOI\s+CONG)\b/.test(upper)
        ? 'Freezer'
        : 'Geladeira',
  },
  {
    id: 'acougue_carne_suina',
    priority: 78,
    match:
      /\b(?:CARNE\s+SUINA|LOMBO\s+SUINO|BISTECA\s+SUINA|BISTECA\s+DE\s+PORCO|PERNIL\s+SUINO|COSTELINHA\s+SUINA|PANCETA|COPA\s+LOMBO|FILE\s+MIGNON\s+SUINO)\b/,
    exclude: /\b(?:GUIOZA|GYOZA|MARMITA|PRATO\s+PRONTO|LASANHA|ESCONDIDINHO|ARROZ|FEIJAO|PURE|LIVUP)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Suínas',
    produto_generico: 'Carne Suína',
    product_type_key: 'acougue.carne_suina',
    product_type_label: 'Carne Suína',
    onde_guardamos_efetivo: 'Geladeira',
    dynamicStorage: (upper) => (/\bCONGELAD[OA]\b/.test(upper) ? 'Freezer' : 'Geladeira'),
  },
  {
    id: 'acougue_file_mignon',
    priority: 78,
    match:
      /(?:\b(?:FILE\s+MIGNON|F\.?\s*MIGNON|MIGNON\s+(?:BOV(?:INO)?|S\/CORDAO|SEM\s+CORDAO|LIMPO|PECA|MEDALHAO|ESCALOPE|BIFE|TIRA))\b|FILEMIGNON)/,
    exclude: /\b(?:SUIN[OA]|PORCO|FRANGO|TEMPERO|CALDO|GUIOZA|GYOZA|MARMITA|PRATO\s+PRONTO|LASANHA|ESCONDIDINHO|ARROZ|FEIJAO|PURE|LIVUP|HAMBURGU?ER|HAMB)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Filé Mignon Bovino',
    product_type_key: 'carnes_bovinas__file_mignon',
    product_type_label: 'Filé Mignon Bovino',
    onde_guardamos_efetivo: 'Geladeira',
    dynamicStorage: (upper) => (/\bCONGELAD[OA]\b/.test(upper) ? 'Freezer' : 'Geladeira'),
  },
  {
    id: 'acougue_picanha',
    priority: 79,
    match: /\bPICANHA\b/,
    exclude: /\b(?:SUIN[OA]|PORCO|FRANGO|TEMPERO|CALDO|SALGADINHO|GUIOZA|GYOZA|MARMITA|PRATO\s+PRONTO|LASANHA|ESCONDIDINHO|ARROZ|FEIJAO|PURE|LIVUP|HAMBURGU?ER|HAMB|LINGUICA)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Picanha Bovina',
    product_type_key: 'carnes_bovinas__picanha',
    product_type_label: 'Picanha Bovina',
    onde_guardamos_efetivo: 'Geladeira',
    dynamicStorage: (upper) => (/\bCONGELAD[OA]\b/.test(upper) ? 'Freezer' : 'Geladeira'),
  },
  {
    id: 'acougue_ancho_chorizo',
    priority: 78,
    match:
      /\b(?:ANCHO|BIFE\s+DE\s+ANCHO|CHORIZO|BIFE\s+DE\s+CHORIZO|PRIME\s+RIB|RIBEYE|ENTRECOTE|T[\s-]*BONE|TOMAHAWK|PORTERHOUSE)\b/,
    exclude: /\b(?:SUIN[OA]|PORCO|FRANGO|TEMPERO|CALDO|SALGADINHO|GUIOZA|GYOZA|MARMITA|PRATO\s+PRONTO|LASANHA|ESCONDIDINHO|ARROZ|FEIJAO|PURE|LIVUP|HAMBURGU?ER|HAMB|LINGUICA)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Ancho / Chorizo / Prime Rib',
    product_type_key: 'carnes_bovinas__ancho_chorizo',
    product_type_label: 'Ancho / Chorizo / Prime Rib',
    onde_guardamos_efetivo: 'Geladeira',
    dynamicStorage: (upper) => (/\bCONGELAD[OA]\b/.test(upper) ? 'Freezer' : 'Geladeira'),
  },
  {
    id: 'acougue_fraldinha_maminha',
    priority: 78,
    match: /\b(?:FRALDINHA|FRALDA\s+BOVINA|MAMINHA|BIFE\s+DO\s+VAZIO)\b/,
    exclude: /\b(?:SUIN[OA]|PORCO|FRANGO|TEMPERO|CALDO|SALGADINHO|GUIOZA|GYOZA|MARMITA|PRATO\s+PRONTO|LASANHA|ESCONDIDINHO|ARROZ|FEIJAO|PURE|LIVUP|HAMBURGU?ER|HAMB|LINGUICA)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Fraldinha / Maminha',
    product_type_key: 'carnes_bovinas__fraldinha_maminha',
    product_type_label: 'Fraldinha / Maminha',
    onde_guardamos_efetivo: 'Geladeira',
    dynamicStorage: (upper) => (/\bCONGELAD[OA]\b/.test(upper) ? 'Freezer' : 'Geladeira'),
  },
  {
    id: 'acougue_costela_bovina',
    priority: 78,
    match:
      /\b(?:COSTELA\s+(?:BOVINA|JANELA|MINGA|PONTA\s+DE\s+AGULHA|CHURR(?:ASCO)?)|CUPIM|ASSADO\s+DE\s+TIRA|SHORT\s+RIB|BRISKET)\b/,
    exclude: /\b(?:SUIN[OA]|PORCO|FRANGO|TEMPERO|CALDO|SALGADINHO|GUIOZA|GYOZA|MARMITA|PRATO\s+PRONTO|LASANHA|ESCONDIDINHO|ARROZ|FEIJAO|PURE|LIVUP|HAMBURGU?ER|HAMB|LINGUICA)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Costela Bovina / Cupim / Assado de Tira',
    product_type_key: 'carnes_bovinas__costela_bovina',
    product_type_label: 'Costela Bovina / Cupim / Assado de Tira',
    onde_guardamos_efetivo: 'Geladeira',
    dynamicStorage: (upper) => (/\bCONGELAD[OA]\b/.test(upper) ? 'Freezer' : 'Geladeira'),
  },
  {
    id: 'acougue_alcatra_contrafile',
    priority: 77,
    match:
      /\b(?:ALCATRA|CONTRA[\s-]*FILE|C\/FILE|COXAO\s+MOLE|BABY\s+BEEF|MIOLO\s+(?:DA\s+)?ALCATRA|CHULETA|BIFE\s+(?:DE\s+)?(?:ALCATRA|CONTRA|COXAO|BOVIN[OA]))\b/,
    exclude: /\b(?:SUIN[OA]|PORCO|FRANGO|TEMPERO|CALDO|GUIOZA|GYOZA|MARMITA|PRATO\s+PRONTO|LASANHA|ESCONDIDINHO|ARROZ|FEIJAO|PURE|LIVUP|HAMBURGU?ER|HAMB|MOID[OA]|MAMINHA)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Alcatra / Contrafilé (Bifes)',
    product_type_key: 'carnes_bovinas__alcatra_contrafile',
    product_type_label: 'Alcatra / Contrafilé (Bifes)',
    onde_guardamos_efetivo: 'Geladeira',
    dynamicStorage: (upper) => (/\bCONGELAD[OA]\b/.test(upper) ? 'Freezer' : 'Geladeira'),
  },
  {
    id: 'acougue_patinho_panela',
    priority: 76,
    match:
      /\b(?:PATINHO|ACEM|MUSCULO\s*(?:BOVIN[OA]|DIANTEIRO|TRASEIRO)?|LAGARTO\s*(?:BOVIN[OA])?|COXAO\s+DURO|PALETA\s+BOVINA|PEITO\s+BOVINO|CARNE\s+(?:DE\s+)?PANELA|CARNE\s+BOVINA)\b/,
    exclude: /\b(?:SUIN[OA]|PORCO|FRANGO|TEMPERO|CALDO|GUIOZA|GYOZA|MARMITA|PRATO\s+PRONTO|LASANHA|ESCONDIDINHO|ARROZ|FEIJAO|PURE|LIVUP|HAMBURGU?ER|HAMB|MOID[OA]|MIGNON|PICANHA|ANCHO|CHORIZO)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Patinho / Carne de Panela',
    product_type_key: 'carnes_bovinas__patinho_panela',
    product_type_label: 'Patinho / Carne de Panela',
    onde_guardamos_efetivo: 'Geladeira',
    dynamicStorage: (upper) => (/\bCONGELAD[OA]\b/.test(upper) ? 'Freezer' : 'Geladeira'),
  },
  {
    id: 'acougue_aves_peito_file_frango',
    priority: 76,
    match:
      /\b(?:PEITO\s+(?:DE\s+)?FRANGO|FILE\s+(?:DE\s+)?(?:PEITO|FRANGO)|SASSAMI|FILEZINHO\s+(?:DE\s+)?FRANGO|TIRA\s+DE\s+FRANGO|STROGONOFF\s+DE\s+FRANGO|FRANGO\s+DESFIADO)\b/,
    exclude: /\b(?:TEMPERO|CALDO|MACARRAO|SOPA|PASTEL|RACAO|PET|MARMITA|PRATO\s+PRONTO|LASANHA|ESCONDIDINHO|ARROZ|FEIJAO|PURE|LIVUP|GUIOZA|GYOZA|NUGGETS|EMPANADO|HAMBURGU?ER)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Aves',
    produto_generico: 'Peito / Filé de Frango',
    product_type_key: 'aves__peito_file_frango',
    product_type_label: 'Peito / Filé de Frango',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    id: 'acougue_aves_coxa_sobrecoxa',
    priority: 75,
    match:
      /\b(?:COXA\s+(?:E\s+|C\/)?SOBRECOXA|SOBRECOXA|COXA\s+(?:DE\s+)?FRANGO|COXINHA\s+DA\s+ASA|MEIO\s+DA\s+ASA|ASA\s+DE\s+FRANGO|TULIPA\s+DE\s+FRANGO|FRANGO\s+A\s+PASSARINHO|CORACAO\s+DE\s+FRANGO|FRANGO)\b/,
    exclude: /\b(?:TEMPERO|CALDO|MACARRAO|SOPA|PASTEL|RACAO|PET|MARMITA|PRATO\s+PRONTO|LASANHA|ESCONDIDINHO|ARROZ|FEIJAO|PURE|LIVUP|GUIOZA|GYOZA|NUGGETS|EMPANADO|HAMBURGU?ER)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Aves',
    produto_generico: 'Coxa / Sobrecoxa de Frango',
    product_type_key: 'aves__coxa_sobrecoxa_frango',
    product_type_label: 'Coxa / Sobrecoxa de Frango',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    id: 'acougue_linguica',
    priority: 74,
    match: /\b(?:LINGUICA|BACON|CALABRESA|SALSICHA)\b/,
    exclude: /\b(?:PIZZA|SALGADINHO)\b/,
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Embutidos e Churrasco',
    produto_generico: 'Linguiça',
    product_type_key: 'acougue.linguica',
    product_type_label: 'Linguiça',
    onde_guardamos_efetivo: 'Geladeira',
  },

  // ============================================================================
  // 6. ALIMENTOS, CONSERVAS, MOLHOS, BISCOITOS, PADARIA & PET (Prioridade 73–79)
  // ============================================================================
  {
    id: 'pet_racao_areia',
    priority: 79,
    match: /\b(?:RACAO|AREIA\s+SANITARIA|PETISCO\s+(?:CAO|GATO|DOG|CAT)|WHISKAS|PEDIGREE|GOLDEN\s+RACAO|ROYAL\s+CANIN|PREMIER\s+PET|CHURU)\b/,
    categoria_macro: 'Pet',
    subcategoria: 'Alimentação e Higiene Pet',
    produto_generico: 'Item Pet',
    product_type_key: 'pet.item_pet',
    product_type_label: 'Item Pet',
    onde_guardamos_efetivo: 'Espaço Pet',
  },
  {
    id: 'alimentos_tomate_pelado',
    priority: 79,
    match: /\bTOMATE\s+PELADO\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Conservas Vegetais',
    produto_generico: 'Tomate Pelado',
    product_type_key: 'alimentos.tomate_pelado',
    product_type_label: 'Tomate Pelado',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_molho_mostarda_mel',
    priority: 79,
    match:
      /\b(?:MOLHO\s+(?:DE\s+)?MOSTARDA\s+(?:E\s+|C\/)?MEL|MOLHO\s+ALE\s+KUHNE\s+MOST|KUHNE\s+MOST\s+MEL|MOSTARDA\s+E\s+MEL)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Molho de Mostarda e Mel',
    product_type_key: 'alimentos.molho_mostarda_mel',
    product_type_label: 'Molho de Mostarda e Mel',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_biscoito_arroz',
    priority: 79,
    match: /\b(?:BISCOITO\s+DE\s+ARROZ|BOLACHA\s+DE\s+ARROZ|MINI\s+ARROZ\s+CAMIL|CAMIL\s+ARROZ\s+BISCOITO)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Biscoito de Arroz',
    product_type_key: 'alimentos.biscoito_arroz',
    product_type_label: 'Biscoito de Arroz',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_cookie',
    priority: 78,
    match: /\b(?:COOKIES?|JASMINE\s+COOKIE|TODDY\s+COOKIE|BAUDUCCO\s+COOKIE)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Cookie',
    product_type_key: 'alimentos.cookie',
    product_type_label: 'Cookie',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_biscoito',
    priority: 77,
    match:
      /\b(?:BISCOITO|BOLACHA|CREAM\s+CRACKER|CLUB\s+SOCIAL|OREO|BONO|PASSATEMPO|TRAKINAS|NESFIT|TORRADA|WAFFER|WAFER)\b/,
    exclude: /\b(?:BISCOITO\s+DE\s+ARROZ|COOKIE)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Biscoito',
    product_type_key: 'alimentos.biscoito',
    product_type_label: 'Biscoito',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_salgadinho',
    priority: 77,
    match: /\b(?:SALGADINHO|CHIPS|DORITOS|RUFFLES|PRINGLES|BATATA\s+PALHA|CHEETOS|FANDANGOS|PIPOCA\s+(?:DE\s+MICRO|PRONTA|MILHO))\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Salgadinho',
    product_type_key: 'alimentos.salgadinho',
    product_type_label: 'Salgadinho',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_oleaginosas',
    priority: 77,
    match: /\b(?:CASTANHA\s+DE|CASTANHA\s+DO|AMENDOIM|NOZES|AMENDOA|PISTACHE|MIX\s+DE\s+NUTS)\b/,
    exclude: /\b(?:PASTA\s+DE\s+AMENDOIM|BEBIDA|LEITE)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e Snacks',
    produto_generico: 'Castanhas',
    product_type_key: 'alimentos.castanhas',
    product_type_label: 'Castanhas',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_conserva_pescado',
    priority: 77,
    match:
      /\b(?:ATUM\s+(?:SOLIDO|RALADO|EM\s+PEDACOS|EM\s+OLEO|AO\s+NATURAL|GOMES|COQUEIRO)|SARDINHA\s+(?:EM\s+OLEO|MOLHO|LATA|GOMES|COQUEIRO)|GOMES\s+DA\s+COSTA)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Conservas de Pescados',
    produto_generico: 'Conserva de Pescado',
    product_type_key: 'alimentos.conserva_de_pescado',
    product_type_label: 'Conserva de Pescado',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_conserva_vegetal',
    priority: 77,
    match: /\b(?:AZEITONA|MILHO\s+VERDE|ERVILHA\s+(?:EM\s+CONSERVA|LATA|SACHE)|PALMITO|ALCAPARRA|PEPINO\s+EM\s+CONSERVA)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Conservas Vegetais',
    produto_generico: 'Conserva Vegetal',
    product_type_key: 'alimentos.conserva_vegetal',
    product_type_label: 'Conserva Vegetal',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_molho_tomate',
    priority: 76,
    match: /\b(?:MOLHO\s+DE\s+TOMATE|EXTRATO\s+DE\s+TOMATE|PASSATA)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Molho de Tomate',
    product_type_key: 'alimentos.molho_tomate',
    product_type_label: 'Molho de Tomate',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_condimentos',
    priority: 76,
    match:
      /\b(?:KETCHUP|CATCHUP|MAIONESE|HELLMANNS|MOSTARDA|SHOYU|MOLHO\s+(?:DE\s+)?(?:INGLES|BARBECUE|PESTO|SHOIO|SHOYU|PIMENTA|SALADA|BRANCO|BOLONHESA|MADEIRA|ALHO|TARTARO|CAESAR|ROSE|TERIYAKI|AGRIDOCE|CHIMICHURRI|CAMPANHA|PARMESAO|QUATRO\s+QUEIJOS|FUNGUI)|^MOLHO\b)\b/,
    exclude: /\b(?:MOLHO\s+DE\s+TOMATE|MOSTARDA\s+E\s+MEL)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Condimento',
    product_type_key: 'alimentos.condimento',
    product_type_label: 'Condimento',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_acucar',
    priority: 76,
    match:
      /\b(?:ACUCAR\s+(?:REFINADO|CRISTAL|DEMERARA|MASCAVO|CONFEITEIRO|ORGANICO|UNIAO|CARAVELAS|GUARANI)|^ACUCAR\b)\b/,
    exclude:
      /\b(?:ZERO\s+ACUCAR|SEM\s+ACUCAR|REFRIGERANTE|CHA\s+PRONTO|SUCO|IOGURTE|BISCOITO|CHOCOLATE)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Açúcares e Adoçantes',
    produto_generico: 'Açúcar',
    product_type_key: 'alimentos.acucar',
    product_type_label: 'Açúcar',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_adocante',
    priority: 76,
    match: /\b(?:ADOCANTE|ZERO[\s-]*CAL|STEVIA|XILITOL|ERITRITOL|SUCRALOSE)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Açúcares e Adoçantes',
    produto_generico: 'Adoçante',
    product_type_key: 'alimentos.adocante',
    product_type_label: 'Adoçante',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_arroz',
    priority: 75,
    match: /\bARROZ\b/,
    exclude: /\b(?:BISCOITO\s+DE\s+ARROZ|BOLACHA\s+DE\s+ARROZ|BEBIDA\s+DE\s+ARROZ|VINAGRE\s+DE\s+ARROZ)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Arroz',
    product_type_key: 'alimentos.arroz',
    product_type_label: 'Arroz',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_feijao',
    priority: 75,
    match: /\b(?:FEIJAO|LENTILHA|GRAO\s+DE\s+BICO)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Feijão',
    product_type_key: 'alimentos.feijao',
    product_type_label: 'Feijão',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'padaria_granola',
    priority: 77,
    match: /\bGRANOLA\b/,
    exclude: /\b(?:IOGURTE|BARRA|BISCOITO)\b/,
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Matinais',
    produto_generico: 'Granola',
    product_type_key: 'matinais__granola',
    product_type_label: 'Granola',
    onde_guardamos_efetivo: 'Despensa/Armário',
  },
  {
    id: 'alimentos_aveia_cereais',
    priority: 75,
    match:
      /\b(?:AVEIA|QUINOA|CHIA|LINHACA|GRANO\s+SQUARE|MUESLI)\b/,
    exclude: /\b(?:BEBIDA\s+DE\s+AVEIA|LEITE\s+DE\s+AVEIA|BISCOITO|IOGURTE)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Cereal',
    product_type_key: 'graos_e_cereais__cereal',
    product_type_label: 'Cereal',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_macarrao',
    priority: 75,
    match: /\b(?:MACARRAO|ESPAGUETE|PENNE|PARAFUSO|FUSILLI|TALHARIM|FETTUCCINE|RIGATONI|MASSA\s+DE\s+SEMOLA)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Massas',
    produto_generico: 'Macarrão',
    product_type_key: 'alimentos.macarrao',
    product_type_label: 'Macarrão',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_azeite',
    priority: 75,
    match: /\bAZEITE\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Óleos e Azeites',
    produto_generico: 'Azeite',
    product_type_key: 'alimentos.azeite',
    product_type_label: 'Azeite',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_oleo',
    priority: 75,
    match: /\b(?:OLEO\s+(?:DE\s+)?(?:SOJA|GIRASSOL|CANOLA|MILHO|COCO|ALGODAO)|LIZA\s+OLEO|SOYA\s+OLEO)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Óleos e Azeites',
    produto_generico: 'Óleo Vegetal',
    product_type_key: 'alimentos.oleo',
    product_type_label: 'Óleo Vegetal',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_vinagre',
    priority: 75,
    match: /\b(?:VINAGRE|ACETO\s+BALSAMICO)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Vinagre',
    product_type_key: 'alimentos.vinagre',
    product_type_label: 'Vinagre',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_sal_tempero',
    priority: 75,
    match: /\b(?:SAL\s+(?:REFINADO|GROSSO|MARINHO|ROSA|CISNE|LEBRE)|^SAL\b|TEMPERO|OREGANO|PAPRICA|PIMENTA\s+DO\s+REINO|COMINHO|CURCUMA|LEITE\s+DE\s+COCO)\b/,
    exclude: /\b(?:SEM\s+SAL|COM\s+SAL|MANTEIGA|BISCOITO|SALGADINHO)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Tempero',
    product_type_key: 'alimentos.tempero',
    product_type_label: 'Tempero',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_farinha_tapioca',
    priority: 75,
    match:
      /\b(?:FARINHA|TAPIOCA|GOMA\s+DE\s+TAPIOCA|POLVILHO|FUBA|AMIDO\s+DE\s+MILHO|MAIZENA)\b/,
    exclude: /\b(?:BISCOITO|BOLO\s+PRONTO|PAO\s+DE\s+FORMA)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Farinhas e Massas Secas',
    produto_generico: 'Farinha',
    product_type_key: 'alimentos.farinha',
    product_type_label: 'Farinha',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_geleia_pasta',
    priority: 75,
    match: /\b(?:GELEIA|PASTA\s+DE\s+AMENDOIM|NUTELLA|CREME\s+DE\s+AVELA|DOCE\s+DE\s+LEITE|MEL\s+(?:PURO|SILVESTRE|FLORADA|BISNAGA)|^MEL\b)\b/,
    exclude: /\b(?:MOSTARDA|MOLHO|GRANOLA|IOGURTE|BISCOITO|SHAMPOO)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Geleias, Pastas e Doces',
    produto_generico: 'Geleia',
    product_type_key: 'alimentos.geleia',
    product_type_label: 'Geleia',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'alimentos_chocolate',
    priority: 74,
    match: /\b(?:CHOCOLATE|BOMBOM|LACTA|GAROTO|NESTLE\s+CLASSIC|LINDT|CACAU\s+EM\s+PO)\b/,
    exclude:
      /\b(?:BISCOITO|IOGURTE|BEBIDA\s+PROTEICA|BEBIDA\s+LACTEA|ACHOCOLATADO|LEITE\s+(?:UHT|INTEGRAL|DESNATADO|CONDENSADO|EM\s+PO)|CREME\s+DE\s+LEITE|COOKIE|SORVETE)\b/,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Chocolates e Doces',
    produto_generico: 'Chocolate',
    product_type_key: 'alimentos.chocolate',
    product_type_label: 'Chocolate',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    id: 'padaria_pao',
    priority: 74,
    match:
      /\b(?:PAO\s+(?:DE\s+FORMA|FRANCES|INTEGRAL|BISNAGUINHA|SIRIO|AUSTRALIANO|BRIOCHE|HAMBURGUER|HOT\s+DOG|CIABATTA|ITALIANO)|^PAO\b|PULLMAN|WICKBOLD|SEVEN\s+BOYS|PLUS\s+VITA|BISNAGUINHA|RAP10)\b/,
    exclude: /\bPAO\s+DE\s+QUEIJO\b/,
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    produto_generico: 'Pão',
    product_type_key: 'padaria.pao',
    product_type_label: 'Pão',
    onde_guardamos_efetivo: 'Armário da Cozinha',
  },

  // ============================================================================
  // 7. HORTIFRUTI (Prioridade 70 — abaixo de todos os industrializados saborizados)
  // ============================================================================
  {
    id: 'hortifruti_salada_pronta',
    priority: 72,
    match:
      /\b(?:SALADA\s+(?:PRATICA|HIGIENIZADA|PRONTA|AMERICANA|TROPICAL|CAESAR|ITALIANA|VERDE|MIX|DE\s+FOLHAS|CRESPA|LISA|PRIMAVERA|LA\s+VITA)|MIX\s+DE\s+FOLHAS|BABY\s+LEAF|^SALADA\b)\b/,
    exclude: /\b(?:MOLHO|TEMPERO|FRUTA|FRUTAS|MAIONESE|ATUM|MACARRAO|MASSA|SACHE)\b/,
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Verduras e Folhosas',
    produto_generico: 'Salada Pronta',
    product_type_key: 'hortifruti.salada_pronta',
    product_type_label: 'Salada Pronta',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'hortifruti_folhosas',
    priority: 71,
    match:
      /\b(?:RUCULA|ALFACE|COUVE[\s-]*FLOR|COUVE|ESPINAFRE|AGRIAO|BROCOLIS|ACELGA|ESCAROLA|CHICORIA|CHEIRO[\s-]*VERDE|SALSINHA|SALSA\s+FRESCA|CEBOLINHA|COENTRO|MANJERICAO|HORTELA\s+FRESCA|ALECRIM\s+FRESCO)\b/,
    exclude: /\b(?:TEMPERO|DESIDRATAD|SACHE|CHA|MOLHO)\b/,
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Verduras e Folhosas',
    produto_generico: 'Folhosas',
    product_type_key: 'hortifruti.folhosas',
    product_type_label: 'Folhosas',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'hortifruti_frutas_geladeira',
    priority: 70,
    match: /\b(?:MORANGO|UVA\s+(?:THOMPSON|VITORIA|CRIMSON|NIAGARA|SEM\s+SEMENTE|ITALIA|RUBI|BANDEJA)|^UVA\b|MIRTILO|BLUEBERRY|FRAMBOESA|AMORA|KIWI|PERA\b)\b/,
    exclude: /\b(?:IOGURTE|SUCO|REFRIGERANTE|GELEIA|POLPA|CONGELAD|VINHO|PASSA|DOCE|BALA|BISCOITO|SORVETE|WHEY|BEBIDA\s+PROTEICA)\b/,
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Fruta Fresca',
    product_type_key: 'hortifruti.fruta_geladeira',
    product_type_label: 'Fruta Fresca',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'hortifruti_limao_siciliano',
    priority: 71,
    match: /\bLIMAO\s+SICILIANO\b/,
    exclude:
      /\b(?:DETERGENTE|DESINFETANTE|REFRIGERANTE|CHA|SUCO|BISCOITO|BOLO|TORTA|SORVETE|WHEY|BEBIDA\s+PROTEICA|SODA|ISOTONICO|ENERGETICO|POLPA)\b/,
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas Cítricas',
    produto_generico: 'Limão Siciliano',
    product_type_key: 'frutas_citricas__limao_siciliano',
    product_type_label: 'Limão Siciliano',
    onde_guardamos_efetivo: 'Fruteira',
  },
  {
    id: 'hortifruti_limao',
    priority: 70,
    match: /\b(?:LIMAO|LIMA\s+DA\s+PERSIA)\b/,
    exclude:
      /\b(?:DETERGENTE|DESINFETANTE|REFRIGERANTE|CHA|SUCO|BISCOITO|BOLO|TORTA|SORVETE|WHEY|BEBIDA\s+PROTEICA|SODA|ISOTONICO|ENERGETICO|POLPA)\b/,
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas Cítricas',
    produto_generico: 'Limão Taiti',
    product_type_key: 'frutas_citricas__limao_taiti',
    product_type_label: 'Limão Taiti',
    onde_guardamos_efetivo: 'Fruteira',
  },
  {
    id: 'hortifruti_banana_prata',
    priority: 71,
    match: /\bBANANA\s+PRATA\b/,
    exclude: /\b(?:DOCE|BALA|BISCOITO|IOGURTE|WHEY|BEBIDA\s+PROTEICA|CHIPS|PASSA)\b/,
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Banana Prata',
    product_type_key: 'frutas__banana_prata',
    product_type_label: 'Banana Prata',
    onde_guardamos_efetivo: 'Fruteira',
  },
  {
    id: 'hortifruti_banana',
    priority: 70,
    match: /\bBANANA\b/,
    exclude: /\b(?:DOCE|BALA|BISCOITO|IOGURTE|WHEY|BEBIDA\s+PROTEICA|CHIPS|PASSA)\b/,
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Banana Nanica',
    product_type_key: 'frutas__banana_nanica',
    product_type_label: 'Banana Nanica',
    onde_guardamos_efetivo: 'Fruteira',
  },
  {
    id: 'hortifruti_frutas_fruteira',
    priority: 70,
    match: /\b(?:LARANJA|MACA\s+(?:FUJI|GALA|ARGENTINA|VERDE|NACIONAL)|^MACA\b|ABACATE|AVOCADO|MAMAO|MANGA|MELAO|MELANCIA|ABACAXI|TANGERINA|MEXERICA|PONKAN|MARACUJA|GOIABA|CAQUI|PESSEGO|AMEIXA\s+FRESCA)\b/,
    exclude: /\b(?:SUCO|NECTAR|REFRIGERANTE|IOGURTE|GELEIA|POLPA|CONGELAD|VINAGRE|CHA|BISCOITO|BOLO|SORVETE|DET|DESINF)\b/,
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Fruta',
    product_type_key: 'hortifruti.fruta',
    product_type_label: 'Fruta',
    onde_guardamos_efetivo: 'Fruteira',
  },
  {
    id: 'hortifruti_tomate',
    priority: 70,
    match: /\bTOMATE\b/,
    exclude: /\b(?:PELADO|MOLHO|EXTRATO|PASSATA|SECO|KETCHUP|CATCHUP|SOPA)\b/,
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Tomate',
    product_type_key: 'hortifruti.tomate',
    product_type_label: 'Tomate',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    id: 'hortifruti_cebola',
    priority: 70,
    match: /\bCEBOLA\b/,
    exclude: /\b(?:BISCOITO|SALGADINHO|TEMPERO|PAO|CREME\s+DE|HOMUS|HUMMUS|PATE|MOLHO)\b/,
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes e Temperos Frescos',
    produto_generico: 'Cebola',
    product_type_key: 'hortifruti.cebola',
    product_type_label: 'Cebola',
    onde_guardamos_efetivo: 'Fruteira',
  },
  {
    id: 'hortifruti_legumes',
    priority: 70,
    match:
      /\b(?:BATATA|ALHO|CENOURA|ABOBRINHA|ABOBORA|BERINJELA|PEPINO|PIMENTAO|CHUCHU|MANDIOCA|MANDIOQUINHA|BETERRABA|GENGIBRE|INHAME|VAGEM|QUIABO|COGUMELO|SHIMEJI|SHITAKE|CHAMPIGNON)\b/,
    exclude: /\b(?:PALHA|CHIPS|FRITA|CONGELAD|CONSERVA|TEMPERO|PASTA|PAO\s+DE\s+ALHO|SALGADINHO|MOLHO|SOPA|FARINHA)\b/,
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Legume',
    product_type_key: 'hortifruti.legume',
    product_type_label: 'Legume',
    onde_guardamos_efetivo: 'Geladeira',
    dynamicStorage: (upper) =>
      /\b(?:BATATA|ALHO|ABOBORA|MANDIOCA|INHAME)\b/.test(upper) ? 'Fruteira' : 'Geladeira',
  },
];

const SORTED_SEMANTIC_RULES: ReadonlyArray<SemanticRule> = [...SEMANTIC_CORE_RULES]
  .map((rule) => ({
    ...rule,
    product_type_label: rule.produto_generico,
    product_type_key: buildCanonicalProductTypeKey(rule.subcategoria, rule.produto_generico),
  }))
  .sort((a, b) => b.priority - a.priority);

/**
 * Mapeamento estruturado de prefixos NCM oficiais do varejo brasileiro (quando
 * fornecidos pelo catálogo Bluesoft Cosmos ou NF-e sem taxonomia prévia).
 */
interface NcmMapping {
  readonly prefix: string;
  readonly categoria_macro: CategoriaMacro;
  readonly subcategoria: string;
  readonly produto_generico: string;
  readonly product_type_key: string;
  readonly product_type_label: string;
  readonly onde_guardamos_efetivo: OndeGuardamosEfetivo;
}

const NCM_PREFIX_MAPPINGS: ReadonlyArray<NcmMapping> = [
  // Bebidas
  {
    prefix: '2203',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    produto_generico: 'Cerveja Lager / Puro Malte',
    product_type_key: 'cervejas__cerveja_lager_puro_malte',
    product_type_label: 'Cerveja Lager / Puro Malte',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    prefix: '220410',
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    produto_generico: 'Espumante / Prosecco',
    product_type_key: 'vinhos_e_espumantes__espumante',
    product_type_label: 'Espumante / Prosecco',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    prefix: '2204',
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    produto_generico: 'Vinho Tinto',
    product_type_key: 'vinhos_e_espumantes__vinho_tinto',
    product_type_label: 'Vinho Tinto',
    onde_guardamos_efetivo: 'Despensa/Armário',
  },
  {
    prefix: '2201',
    categoria_macro: 'Bebidas',
    subcategoria: 'Águas',
    produto_generico: 'Água Mineral',
    product_type_key: 'bebidas.agua_mineral',
    product_type_label: 'Água Mineral',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    prefix: '2202',
    categoria_macro: 'Bebidas',
    subcategoria: 'Refrigerantes',
    produto_generico: 'Bebida Pronta',
    product_type_key: 'bebidas.bebida_pronta',
    product_type_label: 'Bebida Pronta',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    prefix: '2009',
    categoria_macro: 'Bebidas',
    subcategoria: 'Sucos e Néctares',
    produto_generico: 'Suco',
    product_type_key: 'bebidas.suco',
    product_type_label: 'Suco',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    prefix: '0901',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cafés',
    produto_generico: 'Café',
    product_type_key: 'bebidas.cafe',
    product_type_label: 'Café',
    onde_guardamos_efetivo: 'Despensa',
  },
  // Laticínios e Frios
  {
    prefix: '0401',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Leites',
    produto_generico: 'Leite',
    product_type_key: 'laticinios.leite',
    product_type_label: 'Leite',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    prefix: '0402',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Laticínios Culinários',
    produto_generico: 'Laticínio Culinário',
    product_type_key: 'laticinios.leite_derivado',
    product_type_label: 'Laticínio Culinário',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    prefix: '0403',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Iogurtes',
    produto_generico: 'Iogurte',
    product_type_key: 'laticinios.iogurte',
    product_type_label: 'Iogurte',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    prefix: '0405',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Manteigas e Margarinas',
    produto_generico: 'Manteiga',
    product_type_key: 'laticinios.manteiga',
    product_type_label: 'Manteiga',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    prefix: '0406',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo',
    product_type_key: 'laticinios.queijo',
    product_type_label: 'Queijo',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    prefix: '0407',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Ovos',
    produto_generico: 'Ovos',
    product_type_key: 'laticinios.ovos',
    product_type_label: 'Ovos',
    onde_guardamos_efetivo: 'Geladeira',
  },
  {
    prefix: '1601',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    produto_generico: 'Embutido',
    product_type_key: 'frios.embutido',
    product_type_label: 'Embutido',
    onde_guardamos_efetivo: 'Geladeira',
  },
  // Açougue e Peixaria
  {
    prefix: '0201',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Alcatra / Contrafilé (Bifes)',
    product_type_key: 'carnes_bovinas__alcatra_contrafile',
    product_type_label: 'Alcatra / Contrafilé (Bifes)',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    prefix: '0202',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Alcatra / Contrafilé (Bifes)',
    product_type_key: 'carnes_bovinas__alcatra_contrafile',
    product_type_label: 'Alcatra / Contrafilé (Bifes)',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    prefix: '0203',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Suínas',
    produto_generico: 'Carne Suína',
    product_type_key: 'acougue.carne_suina',
    product_type_label: 'Carne Suína',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    prefix: '0207',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Aves',
    produto_generico: 'Peito / Filé de Frango',
    product_type_key: 'aves__peito_file_frango',
    product_type_label: 'Peito / Filé de Frango',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    prefix: '0306',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Pescados e Frutos do Mar',
    produto_generico: 'Frutos do Mar',
    product_type_key: 'acougue.frutos_do_mar',
    product_type_label: 'Frutos do Mar',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    prefix: '0302',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Pescados e Frutos do Mar',
    produto_generico: 'Peixe',
    product_type_key: 'acougue.peixe',
    product_type_label: 'Peixe',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    prefix: '0303',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Pescados e Frutos do Mar',
    produto_generico: 'Peixe',
    product_type_key: 'acougue.peixe',
    product_type_label: 'Peixe',
    onde_guardamos_efetivo: 'Freezer',
  },
  {
    prefix: '0304',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Pescados e Frutos do Mar',
    produto_generico: 'Peixe',
    product_type_key: 'acougue.peixe',
    product_type_label: 'Peixe',
    onde_guardamos_efetivo: 'Freezer',
  },
  // Alimentos & Mercearia
  {
    prefix: '1006',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Arroz',
    product_type_key: 'alimentos.arroz',
    product_type_label: 'Arroz',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    prefix: '1101',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Farinhas e Massas Secas',
    produto_generico: 'Farinha',
    product_type_key: 'alimentos.farinha',
    product_type_label: 'Farinha',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    prefix: '1507',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Óleos e Azeites',
    produto_generico: 'Óleo Vegetal',
    product_type_key: 'alimentos.oleo',
    product_type_label: 'Óleo Vegetal',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    prefix: '1509',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Óleos e Azeites',
    produto_generico: 'Azeite',
    product_type_key: 'alimentos.azeite',
    product_type_label: 'Azeite',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    prefix: '1701',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Açúcares e Adoçantes',
    produto_generico: 'Açúcar',
    product_type_key: 'alimentos.acucar',
    product_type_label: 'Açúcar',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    prefix: '1806',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Chocolates e Doces',
    produto_generico: 'Chocolate',
    product_type_key: 'alimentos.chocolate',
    product_type_label: 'Chocolate',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    prefix: '1902',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Massas',
    produto_generico: 'Macarrão',
    product_type_key: 'alimentos.macarrao',
    product_type_label: 'Macarrão',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    prefix: '2103',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Condimento',
    product_type_key: 'alimentos.condimento',
    product_type_label: 'Condimento',
    onde_guardamos_efetivo: 'Despensa',
  },
  {
    prefix: '2105',
    categoria_macro: 'Congelados e pratos prontos',
    subcategoria: 'Sorvetes e Sobremesas',
    produto_generico: 'Sorvete',
    product_type_key: 'congelados.sorvete',
    product_type_label: 'Sorvete',
    onde_guardamos_efetivo: 'Freezer',
  },
  // Higiene, Limpeza & Pet
  {
    prefix: '3305',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cabelos',
    produto_generico: 'Cuidado Capilar',
    product_type_key: 'higiene.cuidado_capilar',
    product_type_label: 'Cuidado Capilar',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    prefix: '3306',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Higiene Bucal',
    produto_generico: 'Higiene Bucal',
    product_type_key: 'higiene.higiene_bucal',
    product_type_label: 'Higiene Bucal',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    prefix: '3307',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Desodorantes',
    produto_generico: 'Desodorante',
    product_type_key: 'higiene.desodorante',
    product_type_label: 'Desodorante',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    prefix: '3401',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Banho',
    produto_generico: 'Sabonete',
    product_type_key: 'higiene.sabonete',
    product_type_label: 'Sabonete',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    prefix: '3402',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Limpadores Multiuso',
    produto_generico: 'Limpador',
    product_type_key: 'limpeza.limpador',
    product_type_label: 'Limpador',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    prefix: '2828',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Alvejantes e Desinfetantes',
    produto_generico: 'Água Sanitária',
    product_type_key: 'limpeza.agua_sanitaria',
    product_type_label: 'Água Sanitária',
    onde_guardamos_efetivo: 'Área de Serviço',
  },
  {
    prefix: '4818',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Papéis Sanitários',
    produto_generico: 'Papel Higiênico',
    product_type_key: 'higiene.papel_higienico',
    product_type_label: 'Papel Higiênico',
    onde_guardamos_efetivo: 'Banheiro',
  },
  {
    prefix: '2309',
    categoria_macro: 'Pet',
    subcategoria: 'Rações',
    produto_generico: 'Ração',
    product_type_key: 'pet.racao',
    product_type_label: 'Ração',
    onde_guardamos_efetivo: 'Espaço Pet',
  },
];

function normalizeForMatch(value: string | undefined): string {
  if (!value) {
    return '';
  }
  return stripDiacritics(value).toUpperCase().replace(/\s+/g, ' ').trim();
}

function isUnidentifiedLabel(value: string | undefined): boolean {
  if (!value) {
    return true;
  }
  const normalized = stripDiacritics(value).trim();
  return normalized.length === 0 || UNIDENTIFIED_LABEL_PATTERN.test(normalized);
}

export function normalizeCategoriaMacro(value: string | undefined | null): CategoriaMacro | null {
  if (!value || typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  if (VALID_MACRO_CATEGORIES.has(trimmed as CategoriaMacro)) {
    return trimmed as CategoriaMacro;
  }

  const upper = normalizeForMatch(trimmed);
  if (!upper || upper === 'OUTROS' || upper === 'OUTRO' || upper.includes('CURADORIA')) {
    return null;
  }

  // Match exato case/acento-insensível contra as 11 categorias oficiais do Mobile
  for (const official of VALID_MACRO_CATEGORIES) {
    if (normalizeForMatch(official) === upper) {
      return official;
    }
  }

  // Normalização segura de nomes legados do core / varejistas para o contrato limpo do Mobile
  if (upper.includes('CONGELAD') || upper.includes('REFEIC') || upper.includes('PRATOS PRONT')) {
    return 'Congelados e pratos prontos';
  }
  if (upper.includes('BEBIDA')) return 'Bebidas';
  if (upper.includes('HORTI') || upper.includes('FRUTA') || upper.includes('VERDURA')) {
    return 'Hortifrúti';
  }
  if (upper.includes('LATIC') || upper.includes('FRIO') || upper.includes('QUEIJO')) {
    return 'Frios e laticínios';
  }
  if (upper.includes('PADARIA') || upper.includes('CONFEIT') || upper.includes('CAFE DA MANHA')) {
    return 'Padaria e café da manhã';
  }
  if (upper.includes('ACOUG') || upper.includes('CARNE') || upper.includes('PEIX') || upper.includes('AVES')) {
    return 'Carnes, aves e pescados';
  }
  if (upper.includes('LIMP') || upper.includes('LAVANDER')) return 'Limpeza e lavanderia';
  if (upper.includes('HIGIEN') || upper.includes('PERFUM') || upper.includes('BELEZA') || upper.includes('CUIDAD')) {
    return 'Higiene e beleza';
  }
  if (upper.includes('PET')) return 'Pet';
  if (upper.includes('UTILIDAD') || upper.includes('CASA') || upper.includes('BAZAR')) {
    return 'Casa e utilidades';
  }
  if (upper.includes('DESPENSA') || upper.includes('MERCEARIA') || upper.includes('ALIMENT')) {
    return 'Despensa e mercearia';
  }
  return null;
}

function inferDefaultStorage(macro: CategoriaMacro): OndeGuardamosEfetivo {
  switch (macro) {
    case 'Bebidas':
    case 'Frios e laticínios':
      return 'Geladeira';
    case 'Hortifrúti':
      return 'Bancada/Fruteira';
    case 'Carnes, aves e pescados':
    case 'Congelados e pratos prontos':
      return 'Freezer';
    case 'Limpeza e lavanderia':
      return 'Área de serviço';
    case 'Higiene e beleza':
      return 'Banheiro';
    case 'Padaria e café da manhã':
    case 'Despensa e mercearia':
    case 'Casa e utilidades':
      return 'Despensa/Armário';
    case 'Pet':
      return 'Área de serviço';
  }
}

function slugifyTypeSegment(value: string): string {
  return stripDiacritics(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
}

function toTitleCasePt(value: string): string {
  const minorWords = new Set(['de', 'da', 'do', 'das', 'dos', 'em', 'com', 'sem', 'e', 'a', 'o']);
  return value
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .map((word, index) => {
      if (index > 0 && minorWords.has(word)) {
        return word;
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

function buildSkuEan(input: TaxonomyResolutionInput): SkuEanIdentifier {
  return {
    sku: input.manual_override?.sku_ean?.sku ?? input.catalog_reference?.sku ?? input.item.sku,
    ean: input.manual_override?.sku_ean?.ean ?? input.catalog_reference?.ean ?? input.item.ean,
    gtin: input.manual_override?.sku_ean?.gtin ?? input.catalog_reference?.gtin ?? input.item.gtin,
    codigo_loja: input.manual_override?.sku_ean?.codigo_loja ?? input.item.codigo_loja,
  };
}

/**
 * Avalia se a referência externa de catálogo/GTIN/GPC contradiz semanticamente
 * a descrição normalizada do item (bloqueio de vínculos cruzados antigos e
 * validação de famílias mutuamente exclusivas).
 */
export function detectBlockedCrossLinks(
  normalizedDescription: string,
  catalogRef: CatalogTaxonomyReference,
): string[] {
  const descUpper = normalizeForMatch(normalizedDescription);
  if (descUpper.length === 0) {
    return [];
  }

  const catalogText = normalizeForMatch(
    [
      catalogRef.categoria_macro,
      catalogRef.subcategoria,
      catalogRef.produto_generico,
      catalogRef.product_type_key,
      catalogRef.product_type_label,
      catalogRef.gpc_label,
      catalogRef.ncm_description,
    ]
      .filter(Boolean)
      .join(' '),
  );

  if (catalogText.length === 0) {
    return [];
  }

  const blocked: string[] = [];

  for (const guard of CROSS_LINK_GUARDS) {
    if (!guard.descriptionSignal.test(descUpper)) {
      continue;
    }
    if (guard.descriptionExclude && guard.descriptionExclude.test(descUpper)) {
      continue;
    }
    if (guard.forbiddenCatalogSignal.test(catalogText)) {
      blocked.push(guard.reason);
    }
  }

  // Fallback de famílias mutuamente exclusivas e grupos proteicos (absorvido do Mobile)
  if (blocked.length === 0) {
    const familyCheck = areDescriptionsFamilyCompatible(descUpper, catalogText);
    if (!familyCheck.compatible && familyCheck.reason) {
      blocked.push(`Bloqueado vínculo cruzado por família exclusiva: ${familyCheck.reason}`);
    }
  }

  return blocked;
}

function matchRuleAgainstText(text: string): SemanticRule | undefined {
  if (text.length === 0) {
    return undefined;
  }

  for (const rule of SORTED_SEMANTIC_RULES) {
    if (!rule.match.test(text)) {
      continue;
    }
    if (rule.exclude && rule.exclude.test(text)) {
      continue;
    }
    return rule;
  }

  return undefined;
}

/**
 * Resolve no núcleo semântico usando separação de núcleo nominal (head noun) vs modificadores/sabores.
 * Exemplo: "HOMUS SAJ C/ CEBOLA DOURADA 180G" casa primeiro em `head = "HOMUS SAJ"`,
 * impedindo que "CEBOLA" na cauda sequestre a classificação para Hortifruti.
 */
function matchSemanticCore(normalizedDescription: string): {
  rule: SemanticRule | undefined;
  nucleus: string;
} {
  const { head, modifiers, full } = extractSemanticNucleus(normalizedDescription);
  if (full.length === 0) {
    return { rule: undefined, nucleus: '' };
  }

  if (modifiers.length > 0 && head.length >= 3) {
    const headMatch = matchRuleAgainstText(head);
    if (
      headMatch &&
      !(
        headMatch.categoria_macro === 'Carnes, aves e pescados' &&
        headMatch.exclude &&
        headMatch.exclude.test(full)
      )
    ) {
      return { rule: headMatch, nucleus: head };
    }
  }

  const fullMatch = matchRuleAgainstText(full);
  return { rule: fullMatch, nucleus: head || full };
}

function matchCatalogByNcm(catalogRef: CatalogTaxonomyReference): NcmMapping | undefined {
  if (!catalogRef.ncm_code) {
    return undefined;
  }
  const digits = catalogRef.ncm_code.replace(/\D/g, '');
  if (digits.length < 4) {
    return undefined;
  }
  const found = NCM_PREFIX_MAPPINGS.find((entry) => digits.startsWith(entry.prefix));
  if (!found) {
    return undefined;
  }
  return {
    ...found,
    product_type_label: found.produto_generico,
    product_type_key: buildCanonicalProductTypeKey(found.subcategoria, found.produto_generico),
  };
}

/**
 * Infere um rótulo limpo a partir dos tokens nominais do produto quando há sinal
 * claro na descrição, evitando rótulos vagos como "Não identificado".
 */
function inferFallbackLabelFromDescription(normalizedDescription: string): string | null {
  const tokens = normalizedDescription
    .split(/\s+/)
    .filter((token) => token.length >= 2)
    .filter((token) => !/^\d+(?:[.,]\d+)?(?:ML|L|LT|KG|GR|G|UN|X\d+.*)?$/i.test(token))
    .filter(
      (token) => !/^(?:PACOTE|CAIXA|LATA|GARRAFA|UN|UND|KG|GR|ML|LT|C\/|PACK)$/i.test(token),
    );

  if (tokens.length === 0) {
    return null;
  }

  return toTitleCasePt(tokens.slice(0, 3).join(' '));
}

function isUsableCatalogReference(catalogRef: CatalogTaxonomyReference): boolean {
  const cleanGeneric = sanitizeCanonicalGenericName(catalogRef.produto_generico);
  const cleanLabel = sanitizeCanonicalGenericName(catalogRef.product_type_label);
  if (cleanGeneric || cleanLabel) {
    return true;
  }
  // GPC nunca é copiado diretamente, mas pode ser usado como sinal semântico interno
  const gpcSignal = stripRetailerBreadcrumbForSignal(catalogRef.gpc_label);
  if (gpcSignal.length > 0 && Boolean(matchRuleAgainstText(normalizeForMatch(gpcSignal)))) {
    return true;
  }
  return Boolean(matchCatalogByNcm(catalogRef));
}

/**
 * Resolve a taxonomia de 5 níveis de um item de compra em função pura e determinística.
 *
 * Precedência estrita:
 * 1. `manual_override` (curadoria soberana)
 * 2. Catálogo / GTIN / GPC / NCM (validado contra "Não identificado", vínculos cruzados e famílias exclusivas)
 * 3. Núcleo semântico determinístico (com extração de núcleo nominal + descompactação fiscal + cômodo térmico)
 * 4. Curadoria (preservando sinal textual e detectando siglas crípticas como "VH CONQUEST 750ML")
 */
export function resolveProductTaxonomy(
  input: TaxonomyResolutionInput,
): TaxonomyResolutionResult {
  const ingestion = input.ingestion ?? ingestReceiptItem(input.item);
  const skuEan = buildSkuEan(input);
  const notes: string[] = [];
  const blockedCrossLinks: string[] = [];
  const normalizedDesc = ingestion.descricao_normalizada_salva;
  const { head: semanticNucleus } = extractSemanticNucleus(normalizedDesc);
  const proteinGroup = inferProteinGroup(normalizedDesc);

  // 1. Precedência máxima: curadoria soberana (`manual_override`)
  if (input.manual_override && input.manual_override.manual_override === true) {
    const override = input.manual_override;
    const taxonomy: ProductTaxonomy = {
      categoria_macro: override.categoria_macro,
      subcategoria: override.subcategoria,
      produto_generico: override.produto_generico,
      product_type_key: override.product_type_key,
      product_type_label: override.product_type_label,
      sku_ean: skuEan,
      onde_guardamos_efetivo: override.onde_guardamos_efetivo,
      manual_override: true,
    };

    notes.push('Classificação aplicada via curadoria soberana (manual_override).');

    return {
      taxonomy,
      source: 'manual_override',
      confidence: 1,
      blocked_cross_links: [],
      needs_curation: false,
      notes,
      measurement_dimension: inferMeasurementDimension(
        normalizedDesc,
        ingestion.embalagem.unidade,
        taxonomy.categoria_macro,
      ),
      protein_group: proteinGroup,
      canonical_storage_location: toCanonicalStorageLocation(override.onde_guardamos_efetivo, {
        categoria_macro: override.categoria_macro,
        descricao: normalizedDesc,
      }),
      semantic_nucleus: semanticNucleus,
      curation_suggestion: null,
    };
  }

  // 2. Precedência 2: Catálogo / GTIN / GPC / NCM (com bloqueio de vínculos cruzados e rejeição de "Não identificado")
  if (input.catalog_reference) {
    const catalog = input.catalog_reference;
    const detectedCollisions = detectBlockedCrossLinks(normalizedDesc, catalog);

    if (detectedCollisions.length > 0) {
      blockedCrossLinks.push(...detectedCollisions);
      notes.push(
        'Referência externa de catálogo/GTIN descartada por colisão de vínculo cruzado.',
      );
    } else if (!isUsableCatalogReference(catalog)) {
      notes.push(
        'Referência externa de catálogo/GTIN ignorada por conter rótulo vazio ou "Não identificado".',
      );
    } else {
      const ncmFallback = matchCatalogByNcm(catalog);
      // Regra estrutural: `gpc_label` é usado EXCLUSIVAMENTE como sinal semântico interno
      // (com remoção prévia de trilhas de varejista como "Mambo > ..."), JAMAIS copiado
      // para `produto_generico`, `product_type_label` ou `product_type_key`.
      const gpcSignalText = stripRetailerBreadcrumbForSignal(catalog.gpc_label);
      const gpcSemanticMatch =
        gpcSignalText.length > 0
          ? matchRuleAgainstText(normalizeForMatch(gpcSignalText))
          : undefined;

      const sanitizedCatalogGeneric = sanitizeCanonicalGenericName(catalog.produto_generico);
      const sanitizedCatalogLabel = sanitizeCanonicalGenericName(catalog.product_type_label);
      const hasCleanExplicitGeneric = Boolean(sanitizedCatalogGeneric || sanitizedCatalogLabel);

      const explicitMacro =
        catalog.categoria_macro &&
        catalog.categoria_macro.trim().length > 0 &&
        !containsRetailerBreadcrumb(catalog.categoria_macro)
          ? normalizeCategoriaMacro(catalog.categoria_macro)
          : null;

      const macro =
        explicitMacro ??
        gpcSemanticMatch?.categoria_macro ??
        ncmFallback?.categoria_macro ??
        (gpcSignalText ? normalizeCategoriaMacro(gpcSignalText) : null);

      const produtoGenerico =
        sanitizedCatalogGeneric ??
        sanitizedCatalogLabel ??
        gpcSemanticMatch?.produto_generico ??
        ncmFallback?.produto_generico ??
        '';

      // Regra estrutural: `product_type_label` sempre igual a `produto_generico`
      const productTypeLabel = produtoGenerico;

      const subcategoriaRaw =
        !isUnidentifiedLabel(catalog.subcategoria) &&
        !containsRetailerBreadcrumb(catalog.subcategoria) &&
        !isLegacyTaxonomyValue(catalog.subcategoria, { treatOutrosAsLegacy: true })
          ? catalog.subcategoria!.trim()
          : '';
      const subcategoria =
        subcategoriaRaw || gpcSemanticMatch?.subcategoria || ncmFallback?.subcategoria || '';

      const rawCatalogKey = catalog.product_type_key?.trim().toLowerCase() ?? '';
      const isCleanCatalogKey = isValidCanonicalProductTypeKey(rawCatalogKey);

      const productTypeKey =
        isCleanCatalogKey && hasCleanExplicitGeneric
          ? rawCatalogKey
          : subcategoria && produtoGenerico
            ? buildCanonicalProductTypeKey(subcategoria, produtoGenerico)
            : gpcSemanticMatch
              ? gpcSemanticMatch.product_type_key
              : ncmFallback && !hasCleanExplicitGeneric
                ? ncmFallback.product_type_key
                : '';

      const rawStorage = catalog.onde_guardamos_efetivo;
      const safeStorage: OndeGuardamosEfetivo | '' =
        rawStorage && !isForbiddenStorageLocation(rawStorage) && rawStorage !== 'Outro'
          ? rawStorage
          : gpcSemanticMatch?.onde_guardamos_efetivo ??
            ncmFallback?.onde_guardamos_efetivo ??
            (macro ? inferDefaultStorage(macro) : '');

      // Se a referência externa de catálogo/GPC ainda não resolveu para uma das 11 macros
      // oficiais + chave `subcategoria__produto_generico`, segue para o núcleo semântico.
      if (
        !macro ||
        !subcategoria ||
        !produtoGenerico ||
        !productTypeKey ||
        !safeStorage ||
        safeStorage === 'Outro' ||
        !isValidCanonicalProductTypeKey(productTypeKey)
      ) {
        notes.push(
          'Referência externa de catálogo/GPC insuficiente ou legada; seguindo para núcleo semântico.',
        );
      } else {
        const taxonomy: ProductTaxonomy = {
          categoria_macro: macro,
          subcategoria,
          produto_generico: produtoGenerico,
          product_type_key: productTypeKey,
          product_type_label: productTypeLabel,
          sku_ean: skuEan,
          onde_guardamos_efetivo: safeStorage,
          manual_override: false,
        };

        notes.push(
          `Classificação resolvida via referência de catálogo/GTIN/GPC/NCM (${catalog.source ?? 'catalog'}).`,
        );

        return {
          taxonomy,
          source: 'catalog_gtin_gpc',
          confidence: catalog.gtin || catalog.ean ? 0.95 : 0.88,
          blocked_cross_links: blockedCrossLinks,
          needs_curation: false,
          notes,
          measurement_dimension: inferMeasurementDimension(
            normalizedDesc,
            ingestion.embalagem.unidade,
            taxonomy.categoria_macro,
          ),
          protein_group: proteinGroup,
          canonical_storage_location: toCanonicalStorageLocation(safeStorage, {
            categoria_macro: taxonomy.categoria_macro,
            descricao: normalizedDesc,
          }),
          semantic_nucleus: semanticNucleus,
          curation_suggestion: null,
        };
      }
    }
  }

  // 3. Precedência 3: Núcleo semântico determinístico (com proteção de núcleo nominal)
  const { rule: semanticMatch, nucleus } = matchSemanticCore(normalizedDesc);
  if (semanticMatch) {
    const upperFull = normalizeForMatch(normalizedDesc);
    const resolvedStorage = semanticMatch.dynamicStorage
      ? semanticMatch.dynamicStorage(upperFull)
      : semanticMatch.onde_guardamos_efetivo;

    const taxonomy: ProductTaxonomy = {
      categoria_macro: semanticMatch.categoria_macro,
      subcategoria: semanticMatch.subcategoria,
      produto_generico: semanticMatch.produto_generico,
      product_type_key: semanticMatch.product_type_key,
      product_type_label: semanticMatch.produto_generico,
      sku_ean: skuEan,
      onde_guardamos_efetivo: resolvedStorage,
      manual_override: false,
    };

    notes.push(`Classificação resolvida pelo núcleo semântico (${semanticMatch.id}).`);

    return {
      taxonomy,
      source: 'semantic_core',
      confidence: 0.9,
      blocked_cross_links: blockedCrossLinks,
      needs_curation: false,
      notes,
      measurement_dimension: inferMeasurementDimension(
        normalizedDesc,
        ingestion.embalagem.unidade,
        taxonomy.categoria_macro,
      ),
      protein_group: proteinGroup,
      canonical_storage_location: toCanonicalStorageLocation(resolvedStorage, {
        categoria_macro: taxonomy.categoria_macro,
        descricao: normalizedDesc,
      }),
      semantic_nucleus: nucleus,
      curation_suggestion: null,
    };
  }

  // 4. Precedência 4: Curadoria pendente SEM "Outros" e SEM "curadoria.*"
  const cryptic = detectCrypticReceiptSuggestion(normalizedDesc);
  const inferredLabel = inferFallbackLabelFromDescription(normalizedDesc);

  const taxonomy: ProductTaxonomy = {
    categoria_macro: '',
    subcategoria: '',
    produto_generico: '',
    product_type_key: '',
    product_type_label: '',
    sku_ean: skuEan,
    onde_guardamos_efetivo: '',
    manual_override: false,
  };

  if (cryptic.isCryptic && cryptic.reason) {
    notes.push(cryptic.reason);
  } else {
    notes.push(
      inferredLabel
        ? 'Item sem classificação segura; mantido pendente de curadoria humana (sem Outros nem curadoria.*).'
        : 'Sem sinal claro de produto após higienização; mantido pendente de curadoria humana.',
    );
  }

  return {
    taxonomy,
    source: 'curation_fallback',
    confidence: cryptic.isCryptic ? 0.55 : inferredLabel ? 0.35 : 0.1,
    blocked_cross_links: blockedCrossLinks,
    needs_curation: true,
    notes,
    measurement_dimension: inferMeasurementDimension(
      normalizedDesc,
      ingestion.embalagem.unidade,
      undefined,
    ),
    protein_group: proteinGroup,
    canonical_storage_location: '',
    semantic_nucleus: semanticNucleus,
    curation_suggestion: cryptic.suggestion,
  };
}

export const OFFICIAL_CATEGORIA_MACRO_LIST: ReadonlyArray<CategoriaMacro> = [
  'Frios e laticínios',
  'Despensa e mercearia',
  'Bebidas',
  'Hortifrúti',
  'Padaria e café da manhã',
  'Carnes, aves e pescados',
  'Congelados e pratos prontos',
  'Limpeza e lavanderia',
  'Higiene e beleza',
  'Pet',
  'Casa e utilidades',
];

export const OFFICIAL_STORAGE_LOCATIONS: ReadonlyArray<OndeGuardamosEfetivo> = [
  'Geladeira',
  'Freezer',
  'Despensa/Armário',
  'Bancada/Fruteira',
  'Área de serviço',
  'Banheiro',
];

const EXTRA_STORAGE_SYNONYM_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  canonical: OndeGuardamosEfetivo;
}> = [
  { pattern: /\b(?:geladeira|refrigerador|frigobar|gelado)\b/, canonical: 'Geladeira' },
  { pattern: /\b(?:freezer|congelador|congelados?)\b/, canonical: 'Freezer' },
  { pattern: /\b(?:bancada|fruteira|balcao|pia)\b/, canonical: 'Bancada/Fruteira' },
  {
    pattern: /\b(?:despensa|armario|adega|bar|cozinha|prateleira|gaveta)\b/,
    canonical: 'Despensa/Armário',
  },
  {
    pattern: /\b(?:area\s+de\s+servico|lavanderia|tanque|limpeza|espaco\s+pet|pet)\b/,
    canonical: 'Área de serviço',
  },
  { pattern: /\b(?:banheiro|lavabo|box|toucador|higiene)\b/, canonical: 'Banheiro' },
];

/**
 * Padroniza qualquer local de armazenamento doméstico (incluindo sinônimos como
 * "Despensa" -> "Despensa/Armário", "Fruteira" -> "Bancada/Fruteira",
 * "Área de Serviço" -> "Área de serviço", "Armário da Cozinha"/"Adega / Bar" -> "Despensa/Armário",
 * "Espaço Pet" -> "Área de serviço") para a lista única canônica `OFFICIAL_STORAGE_LOCATIONS`.
 * Retorna string vazia `''` se não for possível resolver um local físico válido (nunca retorna "Outro").
 */
export function canonicalizeHomeStorageLocation(
  rawLocation: string | undefined | null,
  contextHint?: {
    categoria_macro?: CategoriaMacro | string;
    descricao?: string;
  },
): OndeGuardamosEfetivo | '' {
  const cleaned =
    typeof rawLocation === 'string'
      ? rawLocation.replace(/\s*\(legado\)\s*$/i, '').replace(/\s+/g, ' ').trim()
      : '';

  // Remove espaços ao redor de barras (ex.: "Despensa / Armário" -> "Despensa/Armário")
  const compactSlash = cleaned.replace(/\s*\/\s*/g, '/');

  if (compactSlash.length > 0 && !isForbiddenStorageLocation(compactSlash)) {
    const normalizedDirect = normalizeCanonicalStorageLocation(compactSlash, contextHint);
    if (
      normalizedDirect !== 'Outro' &&
      OFFICIAL_STORAGE_LOCATIONS.includes(normalizedDirect as OndeGuardamosEfetivo)
    ) {
      return normalizedDirect as OndeGuardamosEfetivo;
    }

    const normText = stripDiacritics(compactSlash)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    for (const loc of OFFICIAL_STORAGE_LOCATIONS) {
      const locNorm = stripDiacritics(loc)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (locNorm === normText) {
        return loc;
      }
    }

    for (const entry of EXTRA_STORAGE_SYNONYM_PATTERNS) {
      if (entry.pattern.test(normText)) {
        return entry.canonical;
      }
    }
  }

  // Fallback por contexto (categoria_macro / descrição) quando o rótulo veio vazio ou proibido
  const inferred = normalizeCanonicalStorageLocation(compactSlash || undefined, contextHint);
  if (
    inferred !== 'Outro' &&
    OFFICIAL_STORAGE_LOCATIONS.includes(inferred as OndeGuardamosEfetivo)
  ) {
    return inferred as OndeGuardamosEfetivo;
  }

  return '';
}

const EXTRA_CANONICAL_SUBCATEGORIES: Readonly<Record<CategoriaMacro, ReadonlyArray<string>>> = {
  'Frios e laticínios': [
    'Leites',
    'Laticínios',
    'Queijos',
    'Queijos Cremosos',
    'Iogurtes',
    'Manteigas e Margarinas',
    'Laticínios Culinários',
    'Frios, Embutidos e Patês',
    'Ovos',
  ],
  'Despensa e mercearia': [
    'Grãos e Cereais',
    'Cafés e Chás',
    'Massas',
    'Óleos e Azeites',
    'Molhos e Temperos',
    'Conservas Vegetais',
    'Conservas de Pescados',
    'Açúcares e Adoçantes',
    'Farinhas e Massas Secas',
    'Biscoitos e Snacks',
    'Castanhas e Pastas',
    'Laticínios UHT',
    'Geleias e Doces Pastosos',
    'Geleias, Pastas e Doces',
    'Sobremesas em Pó',
    'Ingredientes Culinários',
    'Achocolatados',
    'Chocolates e Doces',
    'Matinais',
    'Matinais e Cereais',
  ],
  Bebidas: [
    'Águas',
    'Bebidas Vegetais',
    'Águas e Bebidas Vegetais',
    'Refrigerantes',
    'Sucos',
    'Sucos e Néctares',
    'Chás Prontos',
    'Cafés',
    'Cafés e Chás',
    'Achocolatados',
    'Bebidas Proteicas',
    'Isotônicos',
    'Energéticos',
    'Cervejas',
    'Vinhos e Espumantes',
    'Destilados e Drinks',
    'Destilados',
  ],
  Hortifrúti: [
    'Frutas',
    'Frutas Cítricas',
    'Verduras e Folhosas',
    'Legumes',
    'Legumes e Temperos Frescos',
    'Ervas e Temperos Frescos',
  ],
  'Padaria e café da manhã': [
    'Pães',
    'Padaria',
    'Matinais',
    'Bolos e Tortas',
    'Torradas e Croissants',
    'Confeitaria',
  ],
  'Carnes, aves e pescados': [
    'Carnes Bovinas',
    'Carnes Suínas',
    'Aves',
    'Pescados e Frutos do Mar',
    'Embutidos e Churrasco',
  ],
  'Congelados e pratos prontos': [
    'Congelados',
    'Refeições Prontas e Salgados',
    'Sorvetes e Sobremesas',
    'Frutas e Polpas Congeladas',
    'Plant Based',
    'Legumes Congelados',
  ],
  'Limpeza e lavanderia': [
    'Lavanderia',
    'Lava-Louças',
    'Alvejantes e Desinfetantes',
    'Limpadores Multiuso',
    'Utensílios de Limpeza',
    'Descartáveis e Sacos',
  ],
  'Higiene e beleza': [
    'Higiene Pessoal',
    'Higiene Bucal',
    'Sabonetes',
    'Banho',
    'Cuidados com o Cabelo',
    'Cabelos',
    'Desodorantes',
    'Papéis Sanitários',
    'Higiene e Cuidados',
    'Cuidados Íntimos e Infantis',
    'Cuidados com a Pele',
  ],
  Pet: [
    'Alimentos Pet',
    'Higiene Pet',
    'Alimentação e Higiene Pet',
    'Rações',
    'Petiscos e Acessórios Pet',
  ],
  'Casa e utilidades': [
    'Papéis Domésticos',
    'Descarte',
    'Limpeza e Acessórios',
    'Papéis e Descartáveis',
    'Cozinha e Armazenamento',
    'Organização e Bazar',
  ],
};

function buildBaseCanonicalSubcategoriesMap(): Record<CategoriaMacro, string[]> {
  const result = {} as Record<CategoriaMacro, string[]>;
  for (const macro of OFFICIAL_CATEGORIA_MACRO_LIST) {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const extra of EXTRA_CANONICAL_SUBCATEGORIES[macro]) {
      if (!seen.has(extra)) {
        seen.add(extra);
        list.push(extra);
      }
    }
    for (const rule of SORTED_SEMANTIC_RULES) {
      if (rule.categoria_macro === macro && !seen.has(rule.subcategoria)) {
        seen.add(rule.subcategoria);
        list.push(rule.subcategoria);
      }
    }
    result[macro] = list;
  }
  return result;
}

export const CANONICAL_SUBCATEGORIES_BY_MACRO: Readonly<
  Record<CategoriaMacro, ReadonlyArray<string>>
> = buildBaseCanonicalSubcategoriesMap();

const LEGACY_TAXONOMY_VALUE_PATTERN =
  /^(?:curadoria\s+pendente(?:\s*\(legado\))?|ruido\s+fiscal\s*\/?\s*revisao|nao\s+identificado|desconhecido|indefinido|sem\s+categoria|sem\s+classificacao|item\s+para\s+curadoria|curadoria\.[a-z0-9._-]+|outros\.[a-z0-9._-]+|unknown|unclassified|n\/a|-)$/i;

/**
 * Identifica valores legados ou provisórios de curadoria (ex.: "Curadoria Pendente",
 * "Curadoria Pendente (legado)", "curadoria.*", "outros.*", "Outros")
 * que nunca devem restringir ou poluir a taxonomia mestre.
 */
export function isLegacyTaxonomyValue(
  value?: string | null,
  options?: { treatOutrosAsLegacy?: boolean },
): boolean {
  if (!value || typeof value !== 'string') return true;
  const cleaned = stripDiacritics(value)
    .replace(/\s*\(legado\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return true;
  if (containsRetailerBreadcrumb(value)) return true;
  if (LEGACY_TAXONOMY_VALUE_PATTERN.test(cleaned)) return true;
  if (/^(?:curadoria|outros)(?:\.|__)/i.test(cleaned)) return true;
  if (options?.treatOutrosAsLegacy && /^outros?$/i.test(cleaned)) return true;
  return false;
}

/**
 * Mescla o mapa canônico de `taxonomy.ts` com subcategorias funcionais cadastradas em
 * `master_taxonomy`, retornando opções deduplicadas por `categoria_macro` e livres de valores legados.
 */
export function buildSubcategoriesByMacroMap(
  masterEntries?: ReadonlyArray<{ categoria_macro: string; subcategoria: string }>,
): Record<CategoriaMacro, string[]> {
  const merged = {} as Record<CategoriaMacro, string[]>;
  const seenByMacro = new Map<CategoriaMacro, Set<string>>();

  for (const macro of OFFICIAL_CATEGORIA_MACRO_LIST) {
    const base = [...CANONICAL_SUBCATEGORIES_BY_MACRO[macro]];
    merged[macro] = base;
    seenByMacro.set(
      macro,
      new Set(base.map((s) => stripDiacritics(s).toLowerCase().trim())),
    );
  }

  if (masterEntries && masterEntries.length > 0) {
    for (const entry of masterEntries) {
      const normalizedMacro = normalizeCategoriaMacro(entry.categoria_macro);
      const subRaw = entry.subcategoria?.replace(/\s*\(legado\)\s*$/i, '').trim();
      if (!normalizedMacro || !subRaw) continue;
      if (isLegacyTaxonomyValue(subRaw, { treatOutrosAsLegacy: true })) continue;

      const seen = seenByMacro.get(normalizedMacro)!;
      const norm = stripDiacritics(subRaw).toLowerCase();
      if (!seen.has(norm)) {
        seen.add(norm);
        merged[normalizedMacro].push(subRaw);
      }
    }
  }

  return merged;
}

export interface MasterTaxonomyClassificationInput {
  id?: string;
  nome?: string;
  descricao?: string;
  ean?: string | null;
  marca?: string | null;
  ncm?: string | null;
  gpc?: string | null;
  subcategoriesByMacro?: Record<CategoriaMacro, string[]>;
  validLocations?: ReadonlyArray<string>;
}

export interface MasterTaxonomyClassificationOutput {
  categoria_macro: CategoriaMacroOrPending;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  onde_guardamos_efetivo: OndeGuardamosOrPending;
  confidence: number;
  source: TaxonomyResolutionResult['source'];
  notes: string[];
  needs_curation: boolean;
  resolved_definitively: boolean;
  curation_suggestion: string | null;
  descricao_normalizada: string;
}

/**
 * Motor 2A determinístico (Camada 1) alinhado ao contrato limpo do Mobile:
 * - Normalização simples (sem fatiamento de palavras ou marcas).
 * - Usa as 11 categorias macro oficiais do Mobile e gera `product_type_key` no formato
 *   `subcategoria_slug__produto_generico_slug`.
 * - Quando não consegue classificar com segurança, mantém o item pendente (`needs_curation: true`)
 *   com campos vazios — NUNCA grava `Outros`, `Curadoria Pendente` ou `curadoria.*`.
 */
export function classifyItemToMasterTaxonomy(
  input: MasterTaxonomyClassificationInput,
): MasterTaxonomyClassificationOutput {
  const rawDescription =
    [input.descricao, input.nome, input.id]
      .map((v) => (typeof v === 'string' ? v.trim() : ''))
      .find((v) => v.length > 0) ?? 'Produto';

  const ingestion = ingestReceiptItem({
    descricao_raw: rawDescription,
    ean: input.ean ?? undefined,
    gtin: input.ean ?? undefined,
  });

  // `gpc` é higienizado de trilhas varejistas ("Mambo > ...") e usado APENAS como sinal semântico interno
  const gpcClean =
    typeof input.gpc === 'string' ? stripRetailerBreadcrumbForSignal(input.gpc) : '';
  const ncmClean = typeof input.ncm === 'string' ? input.ncm.replace(/\D/g, '') : '';
  const hasGpcSignal = gpcClean.length > 0;
  const hasNcmSignal = ncmClean.length >= 4;

  // 1) Tenta primeiro pelo núcleo semântico sobre o texto normalizado sem fatiamento
  const semanticFirst = resolveProductTaxonomy({
    item: {
      descricao_raw: rawDescription,
      ean: input.ean ?? undefined,
      gtin: input.ean ?? undefined,
    },
    ingestion,
    manual_override: null,
    catalog_reference: null,
  });

  // 2) Se o núcleo semântico não resolveu e há sinais de NCM/GPC, aplica NCM/GPC como reforço determinístico
  const resolution =
    semanticFirst.source !== 'curation_fallback' || (!hasGpcSignal && !hasNcmSignal)
      ? semanticFirst
      : resolveProductTaxonomy({
          item: {
            descricao_raw: rawDescription,
            ean: input.ean ?? undefined,
            gtin: input.ean ?? undefined,
          },
          ingestion,
          manual_override: null,
          catalog_reference: {
            source: hasGpcSignal ? 'gpc' : 'catalog',
            gtin: input.ean ?? undefined,
            ean: input.ean ?? undefined,
            gpc_label: hasGpcSignal ? gpcClean : undefined,
            ncm_code: hasNcmSignal ? ncmClean : undefined,
          },
        });

  const tax = resolution.taxonomy;
  const subMap = input.subcategoriesByMacro ?? buildSubcategoriesByMacroMap();
  const macro = normalizeCategoriaMacro(tax.categoria_macro);

  if (resolution.source === 'curation_fallback' || !macro) {
    return {
      categoria_macro: '',
      subcategoria: '',
      produto_generico: '',
      product_type_key: '',
      product_type_label: '',
      onde_guardamos_efetivo: '',
      confidence: resolution.confidence,
      source: 'curation_fallback',
      notes: resolution.notes,
      needs_curation: true,
      resolved_definitively: false,
      curation_suggestion: resolution.curation_suggestion ?? null,
      descricao_normalizada: ingestion.descricao_normalizada_salva,
    };
  }

  const allowedSubs = subMap[macro] ?? CANONICAL_SUBCATEGORIES_BY_MACRO[macro];
  const subNorm = stripDiacritics(tax.subcategoria).toLowerCase().trim();
  const unifiedNorm = stripDiacritics(normalizeUnifiedSubcategory(tax.subcategoria))
    .toLowerCase()
    .trim();

  const matchedSub =
    !isLegacyTaxonomyValue(tax.subcategoria, { treatOutrosAsLegacy: true })
      ? (allowedSubs.find((s) => stripDiacritics(s).toLowerCase().trim() === subNorm) ??
        allowedSubs.find((s) => stripDiacritics(s).toLowerCase().trim() === unifiedNorm))
      : undefined;

  const produtoGenerico = sanitizeCanonicalGenericName(tax.produto_generico);
  const subcategoria = matchedSub ?? allowedSubs[0] ?? '';

  const rawLoc = tax.onde_guardamos_efetivo;
  const resolvedLoc =
    canonicalizeHomeStorageLocation(rawLoc, {
      categoria_macro: macro,
      descricao: rawDescription,
    }) ||
    canonicalizeHomeStorageLocation(inferDefaultStorage(macro), {
      categoria_macro: macro,
      descricao: rawDescription,
    });

  const productTypeKey =
    subcategoria && produtoGenerico
      ? buildCanonicalProductTypeKey(subcategoria, produtoGenerico)
      : '';

  if (
    !produtoGenerico ||
    !subcategoria ||
    !productTypeKey ||
    !isValidCanonicalProductTypeKey(productTypeKey) ||
    resolvedLoc === 'Outro'
  ) {
    return {
      categoria_macro: '',
      subcategoria: '',
      produto_generico: '',
      product_type_key: '',
      product_type_label: '',
      onde_guardamos_efetivo: '',
      confidence: resolution.confidence,
      source: 'curation_fallback',
      notes: resolution.notes,
      needs_curation: true,
      resolved_definitively: false,
      curation_suggestion: resolution.curation_suggestion ?? null,
      descricao_normalizada: ingestion.descricao_normalizada_salva,
    };
  }

  return {
    categoria_macro: macro,
    subcategoria,
    produto_generico: produtoGenerico,
    product_type_key: productTypeKey,
    product_type_label: produtoGenerico,
    onde_guardamos_efetivo: resolvedLoc,
    confidence: resolution.confidence,
    source: resolution.source,
    notes: resolution.notes,
    needs_curation: false,
    resolved_definitively: true,
    curation_suggestion: null,
    descricao_normalizada: ingestion.descricao_normalizada_salva,
  };
}

export interface CurationTaxonomySyncInput {
  categoria_macro?: string | null;
  subcategoria?: string | null;
  produto_generico?: string | null;
  product_type_key?: string | null;
  subcategoriesByMacro?: Record<CategoriaMacro, string[]>;
}

export interface CurationTaxonomySyncResult {
  categoria_macro: CategoriaMacro | '';
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
}

const SYNC_TITLE_LOWERCASE_WORDS = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'em', 'com', 'para', 'a', 'o']);

export function stripLegacySuffix(value?: string | null): string {
  if (!value || typeof value !== 'string') return '';
  return value.replace(/\s*\(legado\)\s*$/i, '').replace(/\s+/g, ' ').trim();
}

function slugifyTaxonomySegment(value: string): string {
  return stripDiacritics(stripLegacySuffix(value))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
}

function humanizeSlugSegment(slug: string): string {
  const words = slug
    .split('_')
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 3);
  if (words.length === 0) return '';
  return words
    .map((word, idx) =>
      idx > 0 && SYNC_TITLE_LOWERCASE_WORDS.has(word)
        ? word
        : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(' ');
}

function findMatchingSubInList(
  candidate: string,
  allowedSubs: ReadonlyArray<string>,
): string | null {
  const cleaned = stripLegacySuffix(candidate);
  if (!cleaned) return null;

  const candNorm = stripDiacritics(cleaned).toLowerCase();
  const candSlug = slugifyTaxonomySegment(cleaned);

  // 1. Match exato (acento/case-insensível)
  for (const sub of allowedSubs) {
    const cleanSub = stripLegacySuffix(sub);
    if (stripDiacritics(cleanSub).toLowerCase() === candNorm) {
      return cleanSub;
    }
  }

  // 2. Match exato por slug (ex.: "matinais" -> "Matinais", "vinhos_e_espumantes" -> "Vinhos e Espumantes")
  for (const sub of allowedSubs) {
    const cleanSub = stripLegacySuffix(sub);
    if (slugifyTaxonomySegment(cleanSub) === candSlug) {
      return cleanSub;
    }
  }

  // 3. Match via normalização unificada de subcategorias
  const unified = normalizeUnifiedSubcategory(cleaned);
  if (unified) {
    const unifiedNorm = stripDiacritics(unified).toLowerCase();
    for (const sub of allowedSubs) {
      const cleanSub = stripLegacySuffix(sub);
      if (stripDiacritics(cleanSub).toLowerCase() === unifiedNorm) {
        return cleanSub;
      }
    }
  }

  return null;
}

/**
 * Sincroniza determinísticamente `categoria_macro`, `subcategoria`, `produto_generico`
 * e `product_type_key` para o formulário de curadoria soberana:
 * - Remove qualquer sufixo `(legado)` e rejeita valores legados/placeholders.
 * - Nunca mantém `categoria_macro` vazio ou em `Outros` quando `subcategoria` ou
 *   `product_type_key` (ex.: `matinais__granola`) já resolve uma categoria oficial válida.
 * - Garante que `subcategoria` pertença sempre à `categoria_macro` selecionada.
 */
export function resolveSyncedCurationTaxonomy(
  input: CurationTaxonomySyncInput,
): CurationTaxonomySyncResult {
  const subMap = input.subcategoriesByMacro ?? buildSubcategoriesByMacroMap();

  const rawMacroClean = stripLegacySuffix(input.categoria_macro);
  const normalizedMacro =
    rawMacroClean && !isLegacyTaxonomyValue(rawMacroClean, { treatOutrosAsLegacy: true })
      ? normalizeCategoriaMacro(rawMacroClean)
      : null;

  const rawSubClean = stripLegacySuffix(input.subcategoria);
  const validRawSub =
    rawSubClean && !isLegacyTaxonomyValue(rawSubClean, { treatOutrosAsLegacy: true })
      ? rawSubClean
      : '';

  const rawGenericoClean = stripLegacySuffix(input.produto_generico);
  const validRawGenerico =
    rawGenericoClean && !isLegacyTaxonomyValue(rawGenericoClean, { treatOutrosAsLegacy: true })
      ? sanitizeCanonicalGenericName(rawGenericoClean) ?? rawGenericoClean
      : '';

  const rawKeyClean = (input.product_type_key ?? '').trim().toLowerCase();
  const keyIsCanonical = isValidCanonicalProductTypeKey(rawKeyClean);
  const keyParts = keyIsCanonical ? rawKeyClean.split('__') : [];
  const keySubSlug = keyParts.length === 2 ? keyParts[0]! : '';
  const keyGenSlug = keyParts.length === 2 ? keyParts[1]! : '';

  const findAcrossMacros = (
    candidate: string,
    preferredMacro: CategoriaMacro | null,
  ): { macro: CategoriaMacro; subcategoria: string } | null => {
    if (!candidate) return null;
    if (preferredMacro) {
      const inPreferred = findMatchingSubInList(candidate, subMap[preferredMacro] ?? []);
      if (inPreferred) {
        return { macro: preferredMacro, subcategoria: inPreferred };
      }
    }
    for (const macro of OFFICIAL_CATEGORIA_MACRO_LIST) {
      if (macro === preferredMacro) continue;
      const inMacro = findMatchingSubInList(candidate, subMap[macro] ?? []);
      if (inMacro) {
        return { macro, subcategoria: inMacro };
      }
    }
    return null;
  };

  let resolvedMacro: CategoriaMacro | '' = normalizedMacro ?? '';
  let resolvedSub = '';

  // 1. Tenta sincronizar a partir de `subcategoria` informada (preferindo `categoria_macro` se coerente)
  const matchedFromSub = findAcrossMacros(validRawSub, normalizedMacro);
  if (matchedFromSub) {
    resolvedMacro = matchedFromSub.macro;
    resolvedSub = matchedFromSub.subcategoria;
  } else if (keySubSlug) {
    // 2. Se `subcategoria` estava vazia/legada ou incoerente, resolve pelo prefixo de `product_type_key`
    //    (ex.: `matinais__granola` -> `Despensa e mercearia` > `Matinais`)
    const matchedFromKey = findAcrossMacros(keySubSlug, normalizedMacro);
    if (matchedFromKey) {
      resolvedMacro = matchedFromKey.macro;
      resolvedSub = matchedFromKey.subcategoria;
    }
  }

  // 3. Caso a `product_type_key` resolva uma subcategoria oficial mas `categoria_macro` ainda esteja vazia,
  //    já foi resolvida acima; se `resolvedMacro` está preenchida e `resolvedSub` não pertence a ela, limpa `resolvedSub`.
  if (resolvedMacro && resolvedSub) {
    const allowed = subMap[resolvedMacro] ?? [];
    if (!allowed.includes(resolvedSub)) {
      const rematched = findMatchingSubInList(resolvedSub, allowed);
      resolvedSub = rematched ?? '';
    }
  }

  const matchedSpecialized = findOfficialSpecializedNode({
    product_type_key: keyIsCanonical ? rawKeyClean : undefined,
    produto_generico: validRawGenerico,
  });

  if (matchedSpecialized) {
    return {
      categoria_macro: matchedSpecialized.categoria_macro,
      subcategoria: matchedSpecialized.subcategoria,
      produto_generico: matchedSpecialized.produto_generico,
      product_type_key: matchedSpecialized.product_type_key,
      product_type_label: matchedSpecialized.produto_generico,
    };
  }

  const resolvedGenerico =
    validRawGenerico || (keyGenSlug ? humanizeSlugSegment(keyGenSlug) : '');

  const resolvedKey =
    resolvedSub && resolvedGenerico
      ? buildCanonicalProductTypeKey(resolvedSub, resolvedGenerico)
      : keyIsCanonical
        ? rawKeyClean
        : '';

  return {
    categoria_macro: resolvedMacro,
    subcategoria: resolvedSub,
    produto_generico: resolvedGenerico,
    product_type_key: resolvedKey,
    product_type_label: resolvedGenerico,
  };
}

const CANONICAL_NORMALIZER_STOP_WORDS = new Set([
  'e',
  'de',
  'da',
  'do',
  'das',
  'dos',
  'para',
  'com',
  'em',
  'a',
  'o',
]);

const CANONICAL_MACRO_FLEXIBLE_HINTS: ReadonlyArray<{
  pattern: RegExp;
  macro: CategoriaMacro;
}> = [
  {
    pattern: /\b(?:hortifruti|hortifrut|frutas|verduras|folhosas|legumes|salada)\b/,
    macro: 'Hortifrúti',
  },
  {
    pattern: /\b(?:laticinios?|frios|queijos?|iogurtes?|leites?)\b/,
    macro: 'Frios e laticínios',
  },
  {
    pattern: /\b(?:padaria|confeitaria|panificacao|paes|bolos?|matinais|cafe\s+da\s+manha)\b/,
    macro: 'Padaria e café da manhã',
  },
  {
    pattern: /\b(?:acougue|peixaria|carnes?|aves|pescados?)\b/,
    macro: 'Carnes, aves e pescados',
  },
  {
    pattern: /\b(?:congelados?|refeicoes?\s+prontas?|pratos?\s+prontos?)\b/,
    macro: 'Congelados e pratos prontos',
  },
  {
    pattern: /\b(?:bebidas?|sucos?|refrigerantes?|cervejas?|vinhos?|aguas?)\b/,
    macro: 'Bebidas',
  },
  {
    pattern: /\b(?:limpeza|lavanderia|desinfetantes?|detergentes?)\b/,
    macro: 'Limpeza e lavanderia',
  },
  {
    pattern: /\b(?:higiene|beleza|cuidados?\s+pessoais?|perfumaria|banho|bucal)\b/,
    macro: 'Higiene e beleza',
  },
  { pattern: /\b(?:pet|pets|racoes?|caes|gatos)\b/, macro: 'Pet' },
  {
    pattern: /\b(?:casa|utilidades?|domesticas?|bazar|descartaveis)\b/,
    macro: 'Casa e utilidades',
  },
  {
    pattern: /\b(?:alimentos?|mercearia|despensa|graos|massas|snacks)\b/,
    macro: 'Despensa e mercearia',
  },
];

function normalizeCanonicalLookup(value: string): string {
  return stripDiacritics(stripLegacySuffix(value))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeCanonicalMeaningful(value: string): string[] {
  return normalizeCanonicalLookup(value)
    .split(' ')
    .filter((token) => token.length >= 3 && !CANONICAL_NORMALIZER_STOP_WORDS.has(token));
}

/**
 * Mapeia `categoria_macro` estritamente para uma das 11 categorias macro oficiais
 * (normalizando variações sem acento como `Hortifruti` -> `Hortifrúti` ou legados
 * como `Alimentos` -> `Despensa e mercearia`, e rejeitando `Outros` / breadcrumbs).
 */
export function resolveOfficialCategoriaMacroStrict(
  rawMacro?: string | null,
): CategoriaMacro | null {
  if (!rawMacro || typeof rawMacro !== 'string') return null;
  const cleaned = stripLegacySuffix(rawMacro);
  if (!cleaned || isLegacyTaxonomyValue(cleaned, { treatOutrosAsLegacy: true })) {
    return null;
  }

  const direct = normalizeCategoriaMacro(cleaned);
  if (direct) return direct;

  const norm = normalizeCanonicalLookup(cleaned);
  if (!norm) return null;

  for (const macro of OFFICIAL_CATEGORIA_MACRO_LIST) {
    const macroNorm = normalizeCanonicalLookup(macro);
    if (macroNorm === norm || macroNorm.includes(norm) || norm.includes(macroNorm)) {
      return macro;
    }
  }

  for (const hint of CANONICAL_MACRO_FLEXIBLE_HINTS) {
    if (hint.pattern.test(norm)) {
      return hint.macro;
    }
  }

  return null;
}

function matchSubcategoryStrictAgainstAllowed(
  rawSub: string,
  allowedForMacro: ReadonlyArray<string>,
): string | null {
  if (!rawSub || allowedForMacro.length === 0 || isLegacyTaxonomyValue(rawSub, { treatOutrosAsLegacy: true })) {
    return null;
  }

  const exactOrUnified = findMatchingSubInList(rawSub, allowedForMacro);
  if (exactOrUnified) {
    return exactOrUnified;
  }

  const directNorm = normalizeCanonicalLookup(rawSub);
  if (!directNorm) return null;

  const rawTokens = tokenizeCanonicalMeaningful(rawSub);
  let bestCandidate: string | null = null;
  let bestScore = 0;

  for (const candidate of allowedForMacro) {
    const cleanCandidate = stripLegacySuffix(candidate);
    const candNorm = normalizeCanonicalLookup(cleanCandidate);
    if (candNorm.includes(directNorm) || directNorm.includes(candNorm)) {
      return cleanCandidate;
    }

    const candTokens = tokenizeCanonicalMeaningful(cleanCandidate);
    if (rawTokens.length === 0 || candTokens.length === 0) continue;

    let overlap = 0;
    for (const rt of rawTokens) {
      if (candTokens.some((ct) => ct === rt || ct.startsWith(rt) || rt.startsWith(ct))) {
        overlap += 1;
      }
    }
    if (overlap > bestScore) {
      bestScore = overlap;
      bestCandidate = cleanCandidate;
    }
  }

  return bestScore > 0 ? bestCandidate : null;
}

export interface CanonicalAiClassificationInput {
  categoria_macro?: unknown;
  subcategoria?: unknown;
  produto_generico?: unknown;
  product_type_key?: unknown;
  product_type_label?: unknown;
  onde_guardamos_efetivo?: unknown;
  comodo?: unknown;
  justificativa?: unknown;
}

export interface CanonicalAiClassificationNormalized {
  categoria_macro: CategoriaMacro;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  onde_guardamos_efetivo: OndeGuardamosEfetivo;
  justificativa?: string;
}

/**
 * Normalizador e validador canônico ÚNICO e obrigatório para toda saída da IA antes de
 * persistir no Firestore:
 * 1. Mapeia `categoria_macro` exclusivamente para uma das 11 categorias macro oficiais
 *    (ex.: `Hortifruti` -> `Hortifrúti`, `Alimentos` -> `Despensa e mercearia`).
 * 2. Valida `subcategoria` contra a árvore canônica da categoria macro resolvida.
 * 3. Higieniza `produto_generico` e força `product_type_label === produto_generico`.
 * 4. Impõe `product_type_key` estritamente em `subcategoria_slug__produto_generico_slug`,
 *    regenerando sempre a partir de `subcategoria` e `produto_generico` (eliminando pontos,
 *    espaços ou prefixos legados como `alimentos.*`, `outros.*`, `curadoria.*`).
 * 5. Padroniza `onde_guardamos_efetivo` para a lista única canônica de locais domésticos,
 *    unificando sinônimos (`Despensa` -> `Despensa/Armário`, `Fruteira` -> `Bancada/Fruteira`,
 *    `Área de Serviço` -> `Área de serviço`).
 *
 * Retorna `null` se qualquer dos 5 níveis canônicos não puder ser fechado com segurança.
 */
export function normalizeCanonicalAiClassificationOutput(
  raw: CanonicalAiClassificationInput,
  options?: {
    subcategoriesByMacro?: Record<CategoriaMacro, string[]>;
    descricaoContext?: string;
  },
): CanonicalAiClassificationNormalized | null {
  const rawMacro = typeof raw.categoria_macro === 'string' ? raw.categoria_macro.trim() : '';
  let categoriaMacro = resolveOfficialCategoriaMacroStrict(rawMacro);
  if (!categoriaMacro) {
    return null;
  }

  const subMap = options?.subcategoriesByMacro ?? buildSubcategoriesByMacroMap();
  let allowedSubs = subMap[categoriaMacro] ?? CANONICAL_SUBCATEGORIES_BY_MACRO[categoriaMacro] ?? [];

  const rawSub = typeof raw.subcategoria === 'string' ? raw.subcategoria.trim() : '';
  let subcategoria = matchSubcategoryStrictAgainstAllowed(rawSub, allowedSubs);
  if (!subcategoria || isLegacyTaxonomyValue(subcategoria, { treatOutrosAsLegacy: true })) {
    return null;
  }

  const rawGeneric =
    typeof raw.produto_generico === 'string' && raw.produto_generico.trim().length > 0
      ? raw.produto_generico.trim()
      : typeof raw.product_type_label === 'string'
        ? raw.product_type_label.trim()
        : '';

  if (
    !rawGeneric ||
    containsRetailerBreadcrumb(rawGeneric) ||
    looksLikeRawReceiptCode(rawGeneric) ||
    isLegacyTaxonomyValue(rawGeneric, { treatOutrosAsLegacy: true })
  ) {
    return null;
  }

  const rawKey =
    typeof raw.product_type_key === 'string' ? raw.product_type_key.trim().toLowerCase() : '';
  const specializedMatch = findOfficialSpecializedNode({
    product_type_key: rawKey,
    produto_generico: rawGeneric,
    product_type_label: typeof raw.product_type_label === 'string' ? raw.product_type_label : null,
  });

  let produtoGenerico = specializedMatch
    ? specializedMatch.produto_generico
    : sanitizeCanonicalGenericName(rawGeneric);
  if (!produtoGenerico || isLegacyTaxonomyValue(produtoGenerico, { treatOutrosAsLegacy: true })) {
    return null;
  }

  if (specializedMatch) {
    categoriaMacro = specializedMatch.categoria_macro;
    allowedSubs = subMap[categoriaMacro] ?? CANONICAL_SUBCATEGORIES_BY_MACRO[categoriaMacro] ?? [];
    subcategoria =
      matchSubcategoryStrictAgainstAllowed(specializedMatch.subcategoria, allowedSubs) ??
      specializedMatch.subcategoria;
  }

  // Impõe `subcategoria_slug__produto_generico_slug`: regenera sempre a partir de
  // `subcategoria` + `produto_generico` caso a chave da IA venha com pontos, espaços,
  // formato legado (`alimentos.*`, `outros.*`, `curadoria.*`) ou desalinhada.
  const expectedKey = specializedMatch
    ? specializedMatch.product_type_key
    : buildCanonicalProductTypeKey(subcategoria, produtoGenerico);
  let productTypeKey =
    rawKey === expectedKey && isValidCanonicalProductTypeKey(rawKey)
      ? rawKey
      : expectedKey;

  if (!isValidCanonicalProductTypeKey(productTypeKey)) {
    return null;
  }

  // Guardrails estritos de desambiguação (pratos prontos/congelados vs carne in natura e cortes nobres)
  const descContextUpper = options?.descricaoContext
    ? stripDiacritics(options.descricaoContext).toUpperCase()
    : '';
  if (descContextUpper) {
    // 1. Nunca classificar pratos prontos/congelados (como Guioza, Marmita, Lasanha) como carne in natura
    if (
      categoriaMacro === 'Carnes, aves e pescados' &&
      /(?:\b(?:GUIOZA|GYOZA|MARMITA|LIVUP|LIV\s+UP|LASANHA|PIZZA)\b|GUIOZA|GYOZA|MARMITA)/.test(
        descContextUpper,
      )
    ) {
      return null;
    }

    // 2. Nunca classificar cortes nobres (Filé Mignon, Picanha, Ancho, Chorizo, Prime Rib, Fraldinha)
    //    como Carne Moída ou Patinho / Carne de Panela
    if (
      (productTypeKey === 'carnes_bovinas__carne_moida' ||
        productTypeKey === 'carnes_bovinas__patinho_panela') &&
      !/(?:\bMOID[OA]\b|CARNEMOIDA)/.test(descContextUpper)
    ) {
      if (/(?:\b(?:FILE\s+MIGNON|F\.?\s*MIGNON)\b|FILEMIGNON)/.test(descContextUpper) && !/\b(?:SUIN[OA]|PORCO)\b/.test(descContextUpper)) {
        const mignonNode = findOfficialSpecializedNode({ product_type_key: 'carnes_bovinas__file_mignon' });
        if (mignonNode) {
          categoriaMacro = mignonNode.categoria_macro;
          subcategoria = mignonNode.subcategoria;
          produtoGenerico = mignonNode.produto_generico;
          productTypeKey = mignonNode.product_type_key;
        }
      } else if (/\bPICANHA\b/.test(descContextUpper) && !/\b(?:SUIN[OA]|PORCO)\b/.test(descContextUpper)) {
        const picanhaNode = findOfficialSpecializedNode({ product_type_key: 'carnes_bovinas__picanha' });
        if (picanhaNode) {
          categoriaMacro = picanhaNode.categoria_macro;
          subcategoria = picanhaNode.subcategoria;
          produtoGenerico = picanhaNode.produto_generico;
          productTypeKey = picanhaNode.product_type_key;
        }
      } else if (/\b(?:ANCHO|CHORIZO|PRIME\s+RIB|RIBEYE|T[\s-]*BONE|TOMAHAWK)\b/.test(descContextUpper)) {
        const anchoNode = findOfficialSpecializedNode({ product_type_key: 'carnes_bovinas__ancho_chorizo' });
        if (anchoNode) {
          categoriaMacro = anchoNode.categoria_macro;
          subcategoria = anchoNode.subcategoria;
          produtoGenerico = anchoNode.produto_generico;
          productTypeKey = anchoNode.product_type_key;
        }
      } else if (/\b(?:FRALDINHA|MAMINHA)\b/.test(descContextUpper)) {
        const fraldinhaNode = findOfficialSpecializedNode({ product_type_key: 'carnes_bovinas__fraldinha_maminha' });
        if (fraldinhaNode) {
          categoriaMacro = fraldinhaNode.categoria_macro;
          subcategoria = fraldinhaNode.subcategoria;
          produtoGenerico = fraldinhaNode.produto_generico;
          productTypeKey = fraldinhaNode.product_type_key;
        }
      } else if (/\b(?:COSTELA\s+(?:BOVINA|JANELA|MINGA)|CUPIM|ASSADO\s+DE\s+TIRA|SHORT\s+RIB|BRISKET)\b/.test(descContextUpper)) {
        const costelaNode = findOfficialSpecializedNode({ product_type_key: 'carnes_bovinas__costela_bovina' });
        if (costelaNode) {
          categoriaMacro = costelaNode.categoria_macro;
          subcategoria = costelaNode.subcategoria;
          produtoGenerico = costelaNode.produto_generico;
          productTypeKey = costelaNode.product_type_key;
        }
      }
    }

    // 3. Trava conceitual anti-falso-positivo de bebidas *_sem_alcool:
    //    nunca classificar bebida alcoólica em nó *_sem_alcool por atributos nutricionais/calóricos
    //    (S GLUTEN, SEM GLUTEN, LOW CARB, ZERO ACUCAR, LIGHT, ULTRA, ULTIMATE) sem evidência
    //    explícita de ausência de álcool na descrição/título original.
    if (
      isAlcoholFreeTaxonomyKey(productTypeKey) &&
      !hasExplicitAlcoholFreeEvidence([options?.descricaoContext])
    ) {
      const alcoholicFallback = resolveAlcoholicFallbackTaxonomyNode({
        currentKey: productTypeKey,
        evidenceTexts: [options?.descricaoContext],
      });
      if (!alcoholicFallback) {
        return null;
      }
      categoriaMacro = alcoholicFallback.categoria_macro;
      subcategoria = alcoholicFallback.subcategoria;
      produtoGenerico = alcoholicFallback.produto_generico;
      productTypeKey = alcoholicFallback.product_type_key;
    }

    // 4. Trava conceitual de separação estrita em 3 vias:
    //    Bebida Proteica (`bebidas_proteicas__bebida_proteica`)
    //    ≠ Isotônico (`isotonicos__isotonico`)
    //    ≠ Energético (`energeticos__energetico`).
    if (
      (isIsotonicTaxonomyKey(productTypeKey) || isEnergyDrinkTaxonomyKey(productTypeKey)) &&
      hasExplicitProteinBeverageEvidence([options?.descricaoContext])
    ) {
      const proteinNode = resolveProteinBeverageTaxonomyNode();
      categoriaMacro = proteinNode.categoria_macro;
      subcategoria = proteinNode.subcategoria;
      produtoGenerico = proteinNode.produto_generico;
      productTypeKey = proteinNode.product_type_key;
    } else if (
      (isIsotonicTaxonomyKey(productTypeKey) || isProteinBeverageTaxonomyKey(productTypeKey)) &&
      hasExplicitEnergyDrinkEvidence([options?.descricaoContext]) &&
      !hasExplicitProteinBeverageEvidence([options?.descricaoContext])
    ) {
      const energyNode = resolveEnergyDrinkTaxonomyNode();
      categoriaMacro = energyNode.categoria_macro;
      subcategoria = energyNode.subcategoria;
      produtoGenerico = energyNode.produto_generico;
      productTypeKey = energyNode.product_type_key;
    }
  }

  const rawLocation =
    typeof raw.onde_guardamos_efetivo === 'string' && raw.onde_guardamos_efetivo.trim().length > 0
      ? raw.onde_guardamos_efetivo.trim()
      : typeof raw.comodo === 'string'
        ? raw.comodo.trim()
        : '';

  const ondeGuardamosEfetivo = canonicalizeHomeStorageLocation(rawLocation, {
    categoria_macro: categoriaMacro,
    descricao: options?.descricaoContext ?? produtoGenerico,
  });

  if (!ondeGuardamosEfetivo || ondeGuardamosEfetivo === 'Outro') {
    return null;
  }

  const justificativa =
    typeof raw.justificativa === 'string' && raw.justificativa.trim().length > 0
      ? raw.justificativa.trim().slice(0, 240)
      : undefined;

  return {
    categoria_macro: categoriaMacro,
    subcategoria,
    produto_generico: produtoGenerico,
    product_type_key: productTypeKey,
    product_type_label: produtoGenerico,
    onde_guardamos_efetivo: ondeGuardamosEfetivo,
    ...(justificativa ? { justificativa } : {}),
  };
}

/**
 * Verifica conceitualmente se uma `product_type_key` representa um nó de bebida sem álcool
 * (ex.: `cervejas__cerveja_sem_alcool`, `vinhos_e_espumantes__vinho_sem_alcool`, etc.).
 */
export function isAlcoholFreeTaxonomyKey(productTypeKey: unknown): boolean {
  if (typeof productTypeKey !== 'string') return false;
  const normalized = productTypeKey.trim().toLowerCase();
  if (!normalized) return false;
  return /(?:^|_)sem_alcool(?:$|_)/.test(normalized);
}

/**
 * Verifica se ao menos um texto-fonte (descrição original de cupom fiscal ou título oficial de vitrine)
 * contém evidência explícita de ausência de álcool (`0.0`, `0,0%`, `SEM ALCOOL`, `ZERO ALCOOL`,
 * `S/ ALC`, `NAO ALCOOLIC`, `DESALCOOLIZAD*`, `ALCOHOL FREE`, `NON ALCOHOLIC`, `SIN ALCOHOL`).
 *
 * Atributos nutricionais/calóricos (`S GLUTEN`, `SEM GLUTEN`, `LOW CARB`, `ZERO ACUCAR`,
 * `LIGHT`, `ULTRA`, `ULTIMATE`) JAMAIS satisfazem esta trava.
 */
export function hasExplicitAlcoholFreeEvidence(texts: ReadonlyArray<unknown>): boolean {
  for (const raw of texts) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const upper = stripDiacritics(trimmed)
      .toUpperCase()
      .replace(/\s+/g, ' ')
      .trim();
    if (!upper) continue;

    // 0.0 / 0,0 / 0.0% / 0,0% / 0% como token numérico isolado (evita 350.0, 10.0, 350ml, 600ml etc.)
    if (/(?:^|[^0-9.,])0(?:[.,]0)?%(?=$|[^0-9])/.test(upper)) {
      return true;
    }
    if (/(?:^|[^0-9.,])0[.,]0(?=$|[^0-9])/.test(upper)) {
      return true;
    }
    // CERVEJA 0 / CERV 0 / CHOPP 0 (0 isolado, sem casa decimal de volume)
    if (/\b(?:CERVEJA|CERV\.?|CHOPP|CHOPE)\s+0(?=$|[^0-9.,])/.test(upper)) {
      return true;
    }
    // SEM ALCOOL / SEM ALC / S/ ALC / S/ALCOOL / S ALC / S ALCOOL
    if (/\b(?:SEM\s+ALC(?:OOL)?|S\s*\/\s*ALC(?:OOL)?|S\s+ALC(?:OOL)?)\b/.test(upper)) {
      return true;
    }
    // ZERO ALCOOL / ZERO ALC / 0% ALCOOL / 0% ALC / 0 ALCOOL
    if (/\b(?:ZERO|0%?)\s+ALC(?:OOL|OHOL)?\b/.test(upper)) {
      return true;
    }
    // NAO ALCOOLIC* / NON ALCOHOLIC / ALCOHOL FREE / DESALCOOLIZAD* / SIN ALCOHOL
    if (
      /\b(?:NAO[\s-]*ALCOOLIC[OA]?|NON[\s-]*ALCOHOLIC|ALCOH?OL[\s-]*FREE|DESALCOOLIZAD[OA]?|SIN[\s-]*ALCOHOL)\b/.test(
        upper,
      )
    ) {
      return true;
    }
    // ZERO em contexto de cerveja (sem atributo nutricional/calórico) ou CERO
    if (
      /\b(?:CERVEJA|CERV\.?|CHOPP|CHOPE)\b/.test(upper) &&
      /\bZERO\b(?!\s+(?:DE\s+)?(?:GLUTEN|ACUCAR|AZUCAR|CARB|CARBO|CALOR|KCAL|SODIO|GORDURA|LACTOSE))/.test(
        upper,
      )
    ) {
      return true;
    }
    if (
      /\bCERO\b(?!\s+(?:DE\s+)?(?:GLUTEN|ACUCAR|AZUCAR|CARB|CARBO|CALOR|KCAL|SODIO|GORDURA|LACTOSE))/.test(
        upper,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Remove termos alucinados de ausência de álcool (`0.0`, `0,0%`, `Sem Álcool`, `Zero Álcool`,
 * `Não Alcoólica`, `Desalcoolizada`, `S/ Alc`, `Alcohol Free`) de um `clean_display_name`
 * quando os textos-fonte não contêm evidência explícita de ausência de álcool.
 */
export function stripHallucinatedAlcoholFreeTokens(
  rawName: string,
  evidenceTexts: ReadonlyArray<unknown>,
): string {
  const trimmed = rawName.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  if (hasExplicitAlcoholFreeEvidence(evidenceTexts)) {
    return trimmed;
  }

  const cleaned = trimmed
    .replace(
      /\b(?:sem\s+[aá]lcool|zero\s+[aá]lcool|0%?\s*[aá]lcool|n[aã]o[\s-]*alco[oó]lic[oa]?|s\s*\/\s*[aá]lcool|s\s*\/\s*alc\.?|desalcoolizad[oa]?|alcohol[\s-]*free|non[\s-]*alcoholic|sin\s+alcohol)\b/gi,
      ' ',
    )
    .replace(/(^|[\s(\[-])0[.,]0%?(?=$|[\s)\],;/-])/g, '$1')
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .replace(/\s+[-–—/]\s*(?=$|[-–—/])/g, ' ')
    .replace(/^\s*[-–—/]+\s*|\s*[-–—/]+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned || trimmed;
}

/**
 * Resolve o nó taxonômico alcoólico apropriado quando um nó `*_sem_alcool` é rejeitado
 * por ausência de evidência explícita de ausência de álcool nos textos-fonte.
 * 100% conceitual (baseado apenas em estilos/categorias genéricas, sem marcas ou GTINs).
 */
export function resolveAlcoholicFallbackTaxonomyNode(params: {
  currentKey: string;
  evidenceTexts: ReadonlyArray<unknown>;
  availableKeys?: Iterable<string>;
}): OfficialSpecializedTaxonomyNode | null {
  const normalizedKey = params.currentKey.trim().toLowerCase();
  const combinedUpper = params.evidenceTexts
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => stripDiacritics(v).toUpperCase())
    .join(' ');

  const availableSet = params.availableKeys
    ? new Set(Array.from(params.availableKeys, (k) => k.trim().toLowerCase()))
    : null;
  const pickFirstAvailable = (
    candidates: ReadonlyArray<string>,
  ): OfficialSpecializedTaxonomyNode | null => {
    for (const candidateKey of candidates) {
      if (availableSet && availableSet.size > 0 && !availableSet.has(candidateKey)) {
        continue;
      }
      const node = findOfficialSpecializedNode({ product_type_key: candidateKey });
      if (node) return node;
    }
    return null;
  };

  if (normalizedKey.includes('cerveja')) {
    const isCraftStyle =
      /\b(?:IPA|APA|WEISS(?:BIER)?|WEIZEN|WITBIER|PALE\s+ALE|GOLDEN\s+ALE|RED\s+ALE|SESSION\s+IPA|STOUT|PORTER|SOUR|BELGIAN|BELGA|ARTESANAL|DUBBEL|TRIPEL|GOSE)\b/.test(
        combinedUpper,
      );
    const orderedCandidates = isCraftStyle
      ? ['cervejas__cerveja_artesanal_ipa', 'cervejas__cerveja_lager_puro_malte']
      : ['cervejas__cerveja_lager_puro_malte', 'cervejas__cerveja_artesanal_ipa'];
    return pickFirstAvailable(orderedCandidates);
  }

  if (normalizedKey.includes('vinho') || normalizedKey.includes('espumante')) {
    const isSparkling =
      /\b(?:ESPUM(?:ANTE)?|PROSECCO|BRUT|CHAMP(?:AGNE)?|CAVA|FRISANTE|ASTI|MOSCATEL)\b/.test(
        combinedUpper,
      );
    const isWhiteOrRose =
      /\b(?:BRANCO|BCO|ROSE|CHARDONNAY|SAUVIGNON|PINOT\s+GRIGIO|RIESLING|TORRONTES|VERDE)\b/.test(
        combinedUpper,
      );
    const orderedCandidates = isSparkling
      ? [
          'vinhos_e_espumantes__espumante',
          'vinhos_e_espumantes__vinho_branco_rose',
          'vinhos_e_espumantes__vinho_tinto',
        ]
      : isWhiteOrRose
        ? [
            'vinhos_e_espumantes__vinho_branco_rose',
            'vinhos_e_espumantes__vinho_tinto',
            'vinhos_e_espumantes__espumante',
          ]
        : [
            'vinhos_e_espumantes__vinho_tinto',
            'vinhos_e_espumantes__vinho_branco_rose',
            'vinhos_e_espumantes__espumante',
          ];
    return pickFirstAvailable(orderedCandidates);
  }

  return null;
}

/**
 * Verifica conceitualmente se uma `product_type_key` representa um nó de isotônico
 * (`isotonicos__isotonico`, `bebidas.isotonico` ou equivalente).
 */
export function isIsotonicTaxonomyKey(productTypeKey: unknown): boolean {
  if (typeof productTypeKey !== 'string') return false;
  const normalized = productTypeKey.trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === 'isotonicos__isotonico' ||
    normalized === 'bebidas.isotonico' ||
    /(?:^|__|[_.-])isotonico(?:s)?(?:$|[_.-])/.test(normalized)
  );
}

/**
 * Verifica conceitualmente (sem marcas nem GTINs) se ao menos um texto-fonte contém
 * evidência explícita de proposta proteica para bebida pronta:
 * `PROTEIN`, `PROTEINA`, `WHEY`, `HIDROPROTEIN`, `HYDROPROTEIN`, `CLEAR PROTEIN`
 * ou gramatura explícita de proteína (ex.: `15G PROTEINA`, `20G PROT`, `PROT 15G`).
 *
 * Bebidas hidroeletrolíticas/isotônicas sem proposta proteica JAMAIS satisfazem esta regra.
 */
export function hasExplicitProteinBeverageEvidence(texts: ReadonlyArray<unknown>): boolean {
  for (const raw of texts) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const upper = stripDiacritics(trimmed)
      .toUpperCase()
      .replace(/\s+/g, ' ')
      .trim();
    if (!upper) continue;

    const hasExplicitSolidFoodMarker =
      /\b(?:BARRA|BARRINHA|COOKIE|BISCOITO|PAO|MACARRAO|PANQUECA|GRANOLA|BOLO|PASTA\s+DE\s+AMENDOIM|CREME\s+DE\s+AMENDOIM|IOGURTE)\b/.test(
        upper,
      );
    const hasExplicitBeverageMarker =
      /\b(?:BEB(?:IDA)?\.?|DRINK|SHAKE|HIDRO\s*PROTEIN\w*|HYDRO\s*PROTEIN\w*|CLEAR\s+PROTEIN\w*|ISOTONIC[OA]?|HIDROELETROLITIC[OA]?)\b|\b\d{2,4}\s*ML\b/.test(
        upper,
      );
    if (hasExplicitSolidFoodMarker && !hasExplicitBeverageMarker) {
      continue;
    }

    if (
      /\b(?:HIDRO\s*PROTEIN\w*|HYDRO\s*PROTEIN\w*|CLEAR\s+PROTEIN\w*|WHEY|PROTEIN[AS]?|BEB(?:IDA)?\.?\s+PROTEIC[AO]|SHAKE\s+PROTEIC[AO]|DRINK\s+PROTEIC[AO]|HIGH\s+PROTEIN)\b/.test(
        upper,
      )
    ) {
      return true;
    }

    // Gramatura explícita de proteína: "15G PROTEINA", "20G PROT", "15 G DE PROT", "PROT 15G"
    if (
      /\b\d{1,2}\s*G\s*(?:DE\s+)?PROT(?:EINA|EIN|S)?\b|\bPROT(?:EINA|EIN)?\s*\d{1,2}\s*G\b/.test(
        upper,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Verifica conceitualmente se uma `product_type_key` representa um nó de bebida proteica.
 */
export function isProteinBeverageTaxonomyKey(productTypeKey: unknown): boolean {
  if (typeof productTypeKey !== 'string') return false;
  const normalized = productTypeKey.trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === 'bebidas_proteicas__bebida_proteica' ||
    /(?:^|__|[_.-])bebida(?:s)?_proteica(?:s)?(?:$|[_.-])/.test(normalized)
  );
}

/**
 * Verifica conceitualmente se uma `product_type_key` representa um nó de energético
 * (`energeticos__energetico` ou equivalente).
 */
export function isEnergyDrinkTaxonomyKey(productTypeKey: unknown): boolean {
  if (typeof productTypeKey !== 'string') return false;
  const normalized = productTypeKey.trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === 'energeticos__energetico' ||
    normalized === 'bebidas.energetico' ||
    /(?:^|__|[_.-])energetico(?:s)?(?:$|[_.-])/.test(normalized)
  );
}

/**
 * Verifica conceitualmente (sem marcas nem GTINs) se ao menos um texto-fonte contém
 * evidência explícita de bebida energética (taurina, cafeína em bebida estimulante,
 * `ENERGETICO`, `ENERGY DRINK`, `BEBIDA ENERGETICA`), distinto de isotônicos e
 * bebidas proteicas.
 */
export function hasExplicitEnergyDrinkEvidence(texts: ReadonlyArray<unknown>): boolean {
  for (const raw of texts) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const upper = stripDiacritics(trimmed)
      .toUpperCase()
      .replace(/\s+/g, ' ')
      .trim();
    if (!upper) continue;

    // Exclui alimentos sólidos (ex.: barra energética, gel de carboidrato)
    if (/\b(?:BARRA|BARRINHA|COOKIE|BISCOITO|BOLO|GEL\s+DE\s+CARBOIDRATO|GRANOLA)\b/.test(upper)) {
      continue;
    }

    if (
      /\b(?:ENERGETIC[OA]S?|ENERGY\s+DRINK|BEB(?:IDA)?\.?\s+ENERGETIC[AO]|TAURINA\s*(?:E|&|\+)?\s*CAFEINA|CAFEINA\s*(?:E|&|\+)?\s*TAURINA)\b/.test(
        upper,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Retorna o nó canônico oficial `bebidas_proteicas__bebida_proteica` quando disponível na taxonomia ativa.
 */
export function resolveProteinBeverageTaxonomyNode(options?: {
  availableKeys?: Iterable<string>;
}): {
  categoria_macro: CategoriaMacro;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  onde_guardamos_efetivo: OndeGuardamosEfetivo;
} {
  const targetKey = 'bebidas_proteicas__bebida_proteica';
  if (options?.availableKeys) {
    const availableSet = new Set(Array.from(options.availableKeys, (k) => k.trim().toLowerCase()));
    if (availableSet.size > 0 && !availableSet.has(targetKey)) {
      // Ainda retorna o nó canônico para fallback ou verificação pelo chamador
    }
  }
  return {
    categoria_macro: 'Bebidas',
    subcategoria: 'Bebidas Proteicas',
    produto_generico: 'Bebida Proteica',
    product_type_key: targetKey,
    product_type_label: 'Bebida Proteica',
    onde_guardamos_efetivo: 'Geladeira',
  };
}

/**
 * Retorna o nó canônico oficial `energeticos__energetico` quando disponível na taxonomia ativa.
 */
export function resolveEnergyDrinkTaxonomyNode(): {
  categoria_macro: CategoriaMacro;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  onde_guardamos_efetivo: OndeGuardamosEfetivo;
} {
  return {
    categoria_macro: 'Bebidas',
    subcategoria: 'Energéticos',
    produto_generico: 'Energético',
    product_type_key: 'energeticos__energetico',
    product_type_label: 'Energético',
    onde_guardamos_efetivo: 'Geladeira',
  };
}

export {
  buildCanonicalProductTypeKey,
  containsRetailerBreadcrumb,
  extractCanonicalEan,
  findOfficialSpecializedNode,
  isContaminatedCatalogTaxonomy,
  isExactOfficialCategoriaMacro,
  isValidCanonicalProductTypeKey,
  LEGACY_GENERIC_SPECIALIZED_KEYS,
  looksLikeRawReceiptCode,
  normalizeUnifiedSubcategory,
  OFFICIAL_SPECIALIZED_TAXONOMY_NODES,
  sanitizeCanonicalGenericName,
  stripRetailerBreadcrumbForSignal,
};



