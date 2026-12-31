import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import type { CanonicalStorageLocation, CategoriaMacro } from '../types/index.ts';
import type { CulinaryFormClass } from '../engines/taxonomyPhysicalConsumption.ts';
import {
  PRODUCT_TAXONOMY_COLLECTION,
  type DimensionalUnit,
  type PriceBasis,
} from './taxonomyCommercialEnricher.ts';

import { DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS } from '../engines/taxonomyBrandExceptions.ts';

export { DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS };

export type AllowedMeasureFamily = 'mass' | 'volume' | 'unit';

export interface Taxonomy285DeactivationSpec {
  product_type_key: string;
  reason: string;
  replaced_by_keys: ReadonlyArray<string>;
}

export interface Taxonomy285InPlaceUpdateSpec {
  product_type_key: string;
  produto_generico?: string;
  product_type_label?: string;
  culinary_form_class?: CulinaryFormClass;
  allowed_measure_families?: ReadonlyArray<AllowedMeasureFamily>;
  search_aliases?: ReadonlyArray<string>;
  negative_keywords?: ReadonlyArray<string>;
  remove_store_category_paths?: ReadonlyArray<string>;
  remove_store_category_paths_by_network?: Readonly<Record<string, ReadonlyArray<string>>>;
}

export interface TaxonomyStoreCategoryCleanupSpec {
  product_type_key: string;
  remove_by_network: Readonly<Record<string, ReadonlyArray<string>>>;
}

export interface Taxonomy285NewNodeSpec {
  product_type_key: string;
  categoria_macro: CategoriaMacro;
  subcategoria: string;
  produto_generico: string;
  product_type_label: string;
  onde_guardamos_efetivo: CanonicalStorageLocation;
  culinary_form_class: CulinaryFormClass;
  allowed_measure_families: ReadonlyArray<AllowedMeasureFamily>;
  search_aliases: ReadonlyArray<string>;
  negative_keywords: ReadonlyArray<string>;
  dimensional_profile: {
    price_basis: PriceBasis;
    unit: DimensionalUnit;
    typical_unit_weight_kg?: number;
  };
}

export const TAXONOMY_285_DEACTIVATIONS: ReadonlyArray<Taxonomy285DeactivationSpec> = [
  {
    product_type_key: 'mercearia_geral__astromelia_vermelha',
    reason: 'Flor ornamental fora do escopo canônico de supermercado',
    replaced_by_keys: [],
  },
  {
    product_type_key: 'mercearia_geral__caixa_de_viagem_red_gf',
    reason: 'Item específico/lixo de cupom fiscal sem abstração canônica',
    replaced_by_keys: [],
  },
  {
    product_type_key: 'mercearia_geral__camisa_fan_tamanho_g',
    reason: 'Vestuário promocional fora do escopo canônico',
    replaced_by_keys: [],
  },
  {
    product_type_key: 'mercearia_geral__fita_cetim_vermelha_22mm_x_50_mts_cor_no',
    reason: 'Artigo de armarinho específico de cupom fiscal',
    replaced_by_keys: [],
  },
  {
    product_type_key: 'carnes_bovinas__cortes_churrasco',
    reason: 'Substituído por 4 cortes bovinos canônicos específicos',
    replaced_by_keys: [
      'carnes_bovinas__picanha',
      'carnes_bovinas__ancho_chorizo',
      'carnes_bovinas__fraldinha_maminha',
      'carnes_bovinas__costela_bovina',
    ],
  },
  {
    product_type_key: 'lavanderia__amaciante',
    reason: 'Nó duplicado legado em conflito de aliases com lavanderia__amaciante_de_roupas',
    replaced_by_keys: ['lavanderia__amaciante_de_roupas'],
  },
];

export const TAXONOMY_285_DEACTIVATED_KEY_SET: ReadonlySet<string> = new Set(
  TAXONOMY_285_DEACTIVATIONS.map((item) => item.product_type_key),
);

export const TAXONOMY_285_IN_PLACE_UPDATES: ReadonlyArray<Taxonomy285InPlaceUpdateSpec> = [
  {
    product_type_key: 'massas__macarrao_com_ovos',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    negative_keywords: ['instantaneo', 'miojo', 'fresco', 'recheado', 'nhoque', 'sem gluten', 'molho'],
  },
  {
    product_type_key: 'ingredientes_culinarios__leite_de_coco',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    negative_keywords: ['em po', 'coco ralado', 'agua de coco', 'oleo de coco', 'bebida vegetal'],
  },
  {
    product_type_key: 'laticinios_uht__leite_condensado',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass'],
    negative_keywords: ['creme de leite', 'doce de leite', 'leite uht', 'leite em po', 'biscoito', 'sorvete'],
  },
  {
    product_type_key: 'iogurtes__iogurte_natural',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass', 'volume'],
    search_aliases: ['iogurte natural', 'iogurte natural integral', 'iogurte natural desnatado', 'coalhada natural'],
    negative_keywords: [
      'grego',
      'morango',
      'frutas',
      'polpa',
      'bebida lactea',
      'kefir',
      'whey',
      'proteico',
      'mel',
      'baunilha',
      'petit suisse',
      ...DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS.petitSuisseBrandAsType,
    ],
  },
  {
    product_type_key: 'iogurtes__iogurte',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass', 'volume'],
    search_aliases: ['iogurte grego', 'iogurte polpa', 'iogurte liquido', 'iogurte morango', 'iogurte frutas', 'iogurte proteico'],
    negative_keywords: [
      'iogurte natural integral',
      'iogurte natural desnatado',
      'leite fermentado',
      'yakult',
      'sorvete',
      'biscoito',
      'petit suisse',
      ...DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS.petitSuisseBrandAsType,
    ],
  },
  {
    product_type_key: 'aguas__agua_mineral',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['agua mineral sem gas', 'agua mineral natural', 'agua sem gas', 'agua mineral galao', 'agua mineral garrafa'],
    negative_keywords: [
      'sanitaria',
      'oxigenada',
      'tonica',
      'agua de coco',
      'micelar',
      'termal',
      'perfumada',
      'colonia',
      'boricada',
      'destilada',
      'com gas',
      'gaseificada',
      'saborizada',
      'passar roupas',
    ],
  },
  {
    product_type_key: 'chas_prontos__cha_verde',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['cha verde pronto', 'iced tea verde', 'cha verde garrafa', 'cha verde lata', 'cha verde bebida'],
    negative_keywords: ['sache', 'saches', 'saquinho', 'infusao', 'folhas', 'soluvel', 'capsula', 'erva', 'matcha em po', 'caixa', 'envelopes'],
  },
  {
    product_type_key: 'chas_prontos__cha_mate',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: [
      'cha mate',
      'cha matte',
      'cha mate limao',
      'cha mate pessego',
      'cha mate natural',
      'cha mate pronto',
      'mate pronto',
      'matte pronto',
      'cha mate garrafa',
      'cha mate lata',
      'cha mate gelado',
    ],
    negative_keywords: ['sache', 'saches', 'saquinho', 'erva mate', 'terere', 'chimarrao', 'soluvel', 'caixa', 'granel', 'envelopes'],
  },
  {
    product_type_key: 'chas_prontos__cha_pronto',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['cha pronto', 'iced tea', 'cha gelado', 'cha preto pronto', 'cha branco pronto', 'cha pessego pronto', 'cha limao pronto'],
    negative_keywords: ['sache', 'saches', 'saquinho', 'infusao', 'soluvel', 'capsula', 'caixa', 'erva', 'envelopes', 'cha verde', 'cha mate'],
  },
  {
    product_type_key: 'vinhos_e_espumantes__vinho_tinto',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: [
      'vinho tinto',
      'cabernet sauvignon',
      'malbec',
      'merlot',
      'carmenere',
      'pinot noir',
      'syrah',
      'shiraz',
      'tannat',
      'tempranillo',
      'sangiovese',
      'chianti',
    ],
    negative_keywords: ['vinagre', 'molho', 'geleia', 'suco', 'sem alcool', 'espumante', 'prosecco', 'branco', 'rose', 'rosado', 'porto', 'licoroso'],
  },
  {
    product_type_key: 'vinhos_e_espumantes__vinho_branco_rose',
    produto_generico: 'Vinho Branco',
    product_type_label: 'Vinho Branco',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: [
      'vinho branco',
      'sauvignon blanc',
      'chardonnay',
      'pinot grigio',
      'riesling',
      'torrontes',
      'vinho verde',
      'alvarinho',
      'chenin blanc',
      'viognier',
    ],
    negative_keywords: ['vinagre', 'molho', 'rose', 'rosado', 'blush', 'tinto', 'espumante', 'prosecco', 'cava', 'champagne', 'porto', 'licoroso'],
  },
  {
    product_type_key: 'legumes__tomate',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['tomate italiano', 'tomate carmem', 'tomate debora', 'tomate cereja', 'tomate grape', 'tomate caqui', 'tomate holandes'],
    negative_keywords: [
      'molho',
      'extrato',
      'polpa',
      'passata',
      'pelado',
      'pelati',
      'lata',
      'conserva',
      'triturado',
      'triturados',
      'em cubos',
      'tomate seco',
      'ketchup',
      'catchup',
      'sopa',
      'caldo',
      'tempero',
      'biscoito',
      'salgadinho',
      'pate',
    ],
  },
  {
    product_type_key: 'legumes__cebola',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['cebola nacional', 'cebola organica', 'cebola branca', 'mini cebola'],
    negative_keywords: [
      'cebola roxa',
      'roxa',
      'caramelizada',
      'caramelizado',
      'sopa',
      'creme',
      'tempero',
      'em po',
      'desidratada',
      'flocos',
      'granulada',
      'crispy',
      'conserva',
      'salgadinho',
      'biscoito',
      'molho',
      'pate',
      'anel',
      'empanada',
      'congelada',
    ],
  },
  {
    product_type_key: 'legumes__alho',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['alho roxo', 'alho nacional', 'alho descascado', 'cabeca de alho', 'alho a granel'],
    negative_keywords: [
      'pao de alho',
      'pao com alho',
      'pasta de alho',
      'tempero',
      'alho e sal',
      'sal com alho',
      'em po',
      'granulado',
      'frito',
      'torrado',
      'tostado',
      'tostada',
      'areia',
      'desidratado',
      'flocos',
      'conserva',
      'molho',
      'azeite',
      'biscoito',
      'torrada',
      'salgadinho',
    ],
  },
  {
    product_type_key: 'manteigas_e_margarinas__manteiga',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass'],
    search_aliases: ['manteiga com sal', 'manteiga sem sal', 'manteiga extra', 'manteiga de primeira qualidade', 'manteiga ghee', 'manteiga clarificada'],
    negative_keywords: ['pipoca', 'biscoito', 'bolacha', 'salgadinho', 'pao', 'croissant', 'bolo', 'margarina', 'creme vegetal', 'cacau', 'corporal', 'hidratante', 'labial', 'sabonete', 'pasta de amendoim', 'sabor manteiga'],
  },
  {
    product_type_key: 'queijos__queijo_minas_frescal',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['queijo minas frescal', 'minas frescal', 'queijo fresco minas'],
    negative_keywords: ['padrao', 'meia cura', 'curado', 'canastra', 'pao de queijo', 'requeijao', 'ricota', 'cottage', 'biscoito', 'salgadinho'],
  },
  {
    product_type_key: 'queijos__queijo_azul',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['queijo gorgonzola', 'gorgonzola', 'queijo roquefort', 'roquefort', 'queijo azul', 'blue cheese', 'stilton'],
    negative_keywords: ['parmesao', 'brie', 'camembert', 'gouda', 'gruyere', 'emmental', 'provolone', 'mussarela', 'prato', 'molho', 'pate', 'creme', 'salgadinho', 'biscoito', 'pipoca', 'amaciante', 'detergente', 'sabao'],
  },
  {
    product_type_key: 'queijos__queijo_cottage_burrata',
    produto_generico: 'Queijo Cottage',
    product_type_label: 'Queijo Cottage',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass'],
    search_aliases: ['queijo cottage', 'cottage'],
    negative_keywords: ['burrata', 'mussarela de bufala', 'ricota', 'requeijao', 'cream cheese'],
  },
  {
    product_type_key: 'oleos_e_azeites__azeite_de_oliva',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['azeite de oliva', 'azeite extra virgem', 'azeite extravirgem', 'azeite virgem', 'azeite portugues', 'azeite espanhol', 'azeite italiano'],
    negative_keywords: ['atum', 'sardinha', 'conserva', 'azeitona', 'molho', 'pesto', 'pate', 'biscoito', 'torrada', 'salgadinho', 'batata', 'chips', 'oleo composto', 'oleo de soja', 'sabonete', 'shampoo', 'dende'],
  },
  {
    product_type_key: 'descarte__saco_de_lixo',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['unit'],
    search_aliases: ['saco de lixo', 'saco para lixo', 'sacos para lixo', 'saco lixo reforcado', 'saco lixo pia'],
    negative_keywords: ['lixeira', 'vassoura', 'rodo', 'balde', 'pano', 'luva', 'organizador', 'saco zip', 'freezer', 'confeitar'],
    remove_store_category_paths: ['Não Alimentar > Utensílios para Casa'],
  },
  {
    product_type_key: 'molhos_e_temperos__tempero_condimento',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['tempero pronto', 'tempero completo', 'condimento', 'ervas secas', 'especiarias', 'oregano', 'paprica', 'cominho', 'curcuma', 'acafrao', 'pimenta do reino', 'chimichurri', 'lemon pepper', 'caldo em po', 'caldo em cubo'],
    negative_keywords: [
      'ketchup',
      'mostarda',
      'maionese',
      'molho de tomate',
      'shoyu',
      'azeite',
      'vinagre',
      'sal refinado',
      'sal grosso',
      'carne',
      'frango',
      'linguica',
      'queijo',
      'salgadinho',
      'panceta',
      'baguete',
      'pao',
      'pernil',
      'costela',
      'lombo',
      'bife',
      'suino',
      'suina',
      'temperado',
      'temperada',
      'assado',
      'assada',
    ],
  },
  {
    product_type_key: 'chocolates_e_doces__marshmallow_baunilha_torcao',
    produto_generico: 'Balas, Gomas e Marshmallows',
    product_type_label: 'Balas, Gomas e Marshmallows',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['bala', 'balas', 'bala de goma', 'goma de mascar', 'chiclete', 'marshmallows', 'marshmallow', 'jujuba', 'tubes', 'drops', 'pirulito'],
    negative_keywords: ['chocolate', 'bombom', 'pacoca', 'biscoito', 'bolo', 'sorvete'],
  },
  {
    product_type_key: 'destilados_e_drinks__destilado',
    produto_generico: 'Outros Destilados (Rum, Tequila, Saquê & Conhaque)',
    product_type_label: 'Outros Destilados (Rum, Tequila, Saquê & Conhaque)',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['rum', 'tequila', 'saque', 'sake', 'conhaque', 'brandy', 'pisco', 'grappa', 'mezcal', 'steinhager'],
    negative_keywords: ['gin', 'vodka', 'wodka', 'whisky', 'whiskey', 'bourbon', 'scotch', 'cachaca', 'pinga', 'licor', 'aperitivo', 'campari', 'aperol', 'vermute', 'bitter', 'drink pronto', 'bebida mista', 'beats'],
  },
  {
    product_type_key: 'destilados_e_drinks__bebida_mista_pronta',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['bebida mista pronta', 'drink pronto', 'cocktail pronto', 'coquetel pronto', 'gin tonica lata', 'skol beats', 'beats', 'smirnoff ice', 'hard seltzer', 'spritz pronto', 'moscow mule lata', 'caipirinha pronta'],
    negative_keywords: ['alface', 'iceberg', 'sorvete', 'gelo', 'cha gelado', 'iced tea', 'cafe gelado', 'bala', 'chiclete', 'enxaguante', 'desodorante', 'gel dental', 'pasta de dente'],
  },
  {
    product_type_key: 'cervejas__cerveja_lager_puro_malte',
    produto_generico: 'Cerveja Lager / Puro Malte Premium',
    product_type_label: 'Cerveja Lager / Puro Malte Premium',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['cerveja lager', 'cerveja puro malte', 'american lager', 'premium lager', 'helles', 'dortmunder', 'munich lager', 'lager puro malte'],
    negative_keywords: ['sem alcool', 'zero alcool', '0.0', '0,0', 'low carb', 'sem gluten', 'ipa', 'apa', 'weiss', 'witbier', 'stout', 'porter', 'malzbier', 'amber', 'red ale', 'vienna', 'belga', 'blond', 'dubbel', 'tripel', 'quadrupel', 'sour'],
  },
  {
    product_type_key: 'cervejas__cerveja_artesanal_ipa',
    produto_generico: 'Cerveja IPA / APA',
    product_type_label: 'Cerveja IPA / APA',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['cerveja ipa', 'cerveja apa', 'india pale ale', 'american pale ale', 'session ipa', 'double ipa', 'neipa', 'new england ipa', 'hazy ipa', 'west coast ipa'],
    negative_keywords: ['sem alcool', 'zero alcool', '0.0', '0,0', 'pilsen', 'lager', 'weiss', 'witbier', 'stout', 'malzbier', 'belga'],
  },
  {
    product_type_key: 'carnes_bovinas__alcatra_contrafile',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['alcatra', 'contrafile', 'contra file', 'coxao mole', 'baby beef', 'miolo da alcatra', 'chuleta', 'bife bovino'],
    negative_keywords: ['maminha', 'picanha', 'ancho', 'chorizo', 'prime rib', 'fraldinha', 'costela', 'file mignon', 'moida', 'suino', 'frango', 'tempero', 'caldo', 'hamburguer'],
  },
  {
    product_type_key: 'cafes_e_chas__cafe_em_po',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: [
      'cafe torrado e moido',
      'cafe torrado',
      'cafe moido',
      'cafe tradicional',
      'cafe extra forte',
      'cafe extraforte',
      'cafe a vacuo',
      'cafe almofada',
      'cafe forte',
      'cafe gourmet moido',
    ],
    negative_keywords: [
      'capsula',
      'capsulas',
      'soluvel',
      'instantaneo',
      'instantanea',
      'liofilizado',
      'liofilizada',
      'granulado',
      'granulada',
      'cappuccino',
      'capuccino',
      'em graos',
      'graos',
      'grao',
      'cha',
      'bebida lactea',
      'pronto',
    ],
  },
  {
    product_type_key: 'carnes_bovinas__carne_moida',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: [
      'carne moida',
      'patinho moido',
      'acem moido',
      'coxao mole moido',
      'musculo moido',
      'fraldinha moida',
      'carne bovina moida',
    ],
    negative_keywords: ['hamburguer', 'almondega', 'kibe', 'quibe', 'linguica', 'salsicha', 'tempero', 'molho', 'lasanha', 'escondidinho'],
  },
  {
    product_type_key: 'carnes_bovinas__file_mignon',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['file mignon', 'file mignon bovino', 'medalhao file mignon', 'escalope file mignon'],
    negative_keywords: [
      'jerked',
      'charque',
      'carne seca',
      'picanha',
      'contrafile',
      'maminha',
      'lagarto',
      'rabada',
      'bucho',
      'figado',
      'moida',
      'moido',
      'suino',
      'suina',
      'porco',
      'alcatra',
      'fraldinha',
      'costela',
      'patinho',
      'acem',
    ],
  },
  {
    product_type_key: 'frutas_citricas__limao_taiti',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['limao taiti', 'limao tahiti', 'limao taiti fresco', 'limao taiti organico'],
    negative_keywords: [
      'caviar',
      'sal',
      'tempero',
      'ervas',
      'moedor',
      'azeitona',
      'torta',
      'tortinha',
      'pastilha',
      'bala',
      'suco',
      'refrigerante',
      'cha',
      'biscoito',
      'bolo',
      'mousse',
      'sorvete',
      'detergente',
      'sabao',
      'desinfetante',
    ],
  },
  {
    product_type_key: 'legumes__batata',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['batata inglesa', 'batata monalisa', 'batata asterix', 'batata bolinha', 'batata lavada', 'batata organica'],
    negative_keywords: [
      'chips',
      'congelada',
      'crinkle',
      'rustica',
      'rostie',
      'rosti',
      'palito',
      'pre frita',
      'palha',
      'noisette',
      'ondulada',
      'salgadinho',
      'pure',
      'batata doce',
    ],
  },
  {
    product_type_key: 'conservas_de_pescados__atum',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['atum solido', 'atum ralado', 'atum em pedacos', 'atum ao natural', 'atum em oleo', 'atum em azeite'],
    negative_keywords: [
      'sardinha',
      'fresco',
      'fresca',
      'resfriado',
      'resfriada',
      'congelado',
      'congelada',
      'posta',
      'ceviche',
      'sashimi',
      'salmao',
      'tilapia',
      'bacalhau',
      'pate',
    ],
  },
  {
    product_type_key: 'higiene_bucal__creme_dental',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['creme dental', 'pasta de dente', 'gel dental', 'creme dental anticaries', 'creme dental sensibilidade'],
    negative_keywords: ['enxaguante', 'antisseptico', 'enxaguatorio', 'fio dental', 'fita dental', 'escova'],
  },
  {
    product_type_key: 'lava_loucas__detergente_para_maquina_de_lavar_loucas',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: [
      'detergente para maquina de lavar loucas',
      'detergente lava loucas maquina',
      'tablete lava loucas',
      'pastilha lava loucas',
      'capsula lava loucas',
      'sabao em po lava loucas',
    ],
    negative_keywords: [
      'sabao em barra',
      'barra',
      'em pasta',
      'pasta',
      'sapolio',
      'saponaceo',
      'limpa forno',
      'polidor',
      'metais',
      'esponja',
      'palha de aco',
    ],
  },
  {
    product_type_key: 'frios_embutidos_e_pates__homus',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass'],
    search_aliases: ['homus', 'hummus', 'homus tahine', 'pasta de grao de bico'],
    negative_keywords: [
      'babaganoush',
      'babaganuche',
      'tahine',
      'tahini',
      'sardela',
      'soja',
      'alho',
      'brie',
      'damasco',
      'gorgonzola',
      'atum',
      'frango',
      'presunto',
      'azeitona',
    ],
  },
  {
    product_type_key: 'molhos_e_temperos__molho_pesto',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass', 'volume'],
    search_aliases: ['molho pesto', 'pesto alla genovese', 'pesto genoves', 'pesto de manjericao'],
    negative_keywords: [
      'ingles',
      'chimichurri',
      'branco',
      'alfredo',
      'quatro queijos',
      '4 queijos',
      'cheddar',
      'burger',
      'hamburguer',
      'fumaca',
      'barbecue',
      'shoyu',
      'madeira',
      'bolonhesa',
      'pimenta',
      'mostarda',
      'tartaro',
    ],
  },
  {
    product_type_key: 'legumes__cebola_roxa',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['cebola roxa', 'cebola roxa a granel', 'cebola vermelha', 'cebola roxa fresca'],
    negative_keywords: [
      'caramelizada',
      'caramelizado',
      'conserva',
      'picles',
      'molho',
      'pate',
      'sopa',
      'tempero',
      'em po',
      'desidratada',
      'crispy',
      'salgadinho',
      'biscoito',
    ],
  },
  {
    product_type_key: 'conservas_vegetais__tomate_pelado',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass'],
    search_aliases: [
      'tomate pelado',
      'tomate pelati',
      'pelati',
      'tomate em lata',
      'tomate pelado em lata',
      'tomate inteiro pelado',
      'tomate em cubos',
      'tomate picado lata',
      'tomate italiano lata',
      'tomate cereja em conserva',
      'tomates triturados',
    ],
    negative_keywords: ['tomate seco', 'ketchup', 'extrato', 'passata', 'fresco'],
  },
  {
    product_type_key: 'acucares_e_adocantes__acucar',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: ['acucar', 'acucar comum', 'acucar especial', 'acucar invertido', 'acucar baunilha'],
    negative_keywords: [
      'refinado',
      'cristal',
      'confeiteiro',
      'extra fino',
      'demerara',
      'mascavo',
      'acucar de coco',
      'sem acucar',
      'zero acucar',
      'sem adicao',
      'sem adicao de acucar',
      'refrigerante',
      'cola',
      'suco',
      'bolo',
      'minibolo',
      'biscoito',
      'bolacha',
      'iogurte',
      'geleia',
    ],
  },
  {
    product_type_key: 'biscoitos_e_snacks__batata_chips',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['batata chips', 'batata frita pacote', 'snack de batata', 'salgadinho de batata'],
    negative_keywords: ['batata palha', 'palha', 'congelada', 'pre frita', 'palito', 'crinkle', 'rosti'],
  },
  {
    product_type_key: 'biscoitos_e_snacks__batata_palha',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: [
      'batata palha',
      'batata palha fina',
      'batata palha extra fina',
      'batata palha tradicional',
      'batata frita palha',
      'batatinha palha',
    ],
    negative_keywords: ['chips', 'ondulada', 'congelada', 'pre frita'],
  },
  {
    product_type_key: 'plant_based__proteina_vegetal_congelada',
    culinary_form_class: 'frozen_prepared',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: [
      'proteina vegetal',
      'carne vegetal',
      'hamburguer vegetal',
      'almondega vegetal',
      'bife vegetal',
      'frango vegetal',
      'empanado vegetal',
      'kibe vegetal',
      'quibe vegetal',
      'linguica vegetal',
      'bolinho vegetal',
      'salsicha vegetal',
      'plant based',
      'carne vegana',
      'hamburguer vegano',
      'almondega vegana',
      ...DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS.plantBasedProteinBrandAsType,
    ],
    negative_keywords: [
      'bebida vegetal',
      'leite vegetal',
      'oleo vegetal',
      'creme vegetal',
      'gordura vegetal',
      'chantilly vegetal',
      'margarina',
      'barrinha',
      'barra',
      'whey',
      'colageno',
      'suplemento',
      'cafe',
      'caldo',
      'sopa',
      'sabonete',
      'shampoo',
    ],
  },
  {
    product_type_key: 'cuidados_bebe__lenco_umedecido',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['unit'],
    negative_keywords: [
      'desinfetante',
      'superficie',
      'superficies',
      'limpeza pesada',
      'limpeza facial',
      'facial',
      'demaquilante',
      'removedor de maquiagem',
      'maquiagem',
      'intimo',
      'antisseptico',
      ...DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS.nonBabyWipeHomonyms,
    ],
  },
  {
    product_type_key: 'frios_embutidos_e_pates__linguica',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    negative_keywords: [
      'vegetal',
      'vegano',
      'vegana',
      'vegetariano',
      'vegetariana',
      'plant based',
      'cerveja',
      'chopp',
      'chope',
      'lata',
      'combo',
      'kit',
      ...DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS.plantBasedProteinBrandAsType,
      ...DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS.beerComboHomonymsForSausage,
    ],
  },
  {
    product_type_key: 'frutas__banana_prata',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    negative_keywords: [
      'petit suisse',
      ...DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS.petitSuisseBrandAsType,
      'passa',
      'chips',
      'bala',
      'doce',
      'bananada',
      'bolo',
      'biscoito',
      'bolacha',
      'iogurte',
      'suco',
      'vitamina',
      'sorvete',
      'panetone',
      'panettone',
      'suplemento',
      'colageno',
      'barrinha',
      'barra',
      'farinha',
    ],
  },
  {
    product_type_key: 'sorvetes_e_sobremesas__sorvete',
    culinary_form_class: 'frozen_prepared',
    allowed_measure_families: ['mass', 'volume', 'unit'],
    negative_keywords: [
      'petit suisse',
      ...DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS.petitSuisseBrandAsType,
      'iogurte',
    ],
  },
  {
    product_type_key: 'conservas_vegetais__azeitona',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    negative_keywords: [
      'tapenade',
      'antepasto',
      'bruschetta',
      'pesto',
      'pasta de azeitona',
      'pate de azeitona',
      'creme de azeitona',
      'pate',
      'caponata',
      'molho',
      'azeite',
      'biscoito',
      'torrada',
      'salgadinho',
      'pizza',
      'pao',
    ],
  },
  {
    product_type_key: 'alimentos_pet__racao_gatos',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['mass'],
    negative_keywords: [
      'caes',
      'cao',
      'cachorro',
      'petisco',
      'sache',
      'bifinho',
      'areia',
      'chocolate',
      'choc',
      'cacau',
      'bombom',
      'trufa',
      'lingua de gato',
      'patrulha canina',
    ],
  },
];

export const TAXONOMY_285_NEW_NODES: ReadonlyArray<Taxonomy285NewNodeSpec> = [
  // ================= HORTIFRÚTI (+13) =================
  {
    product_type_key: 'frutas__mamao',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Mamão',
    product_type_label: 'Mamão',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['mamao papaia', 'mamao formosa', 'mamao havaiano', 'mamao'],
    negative_keywords: ['suco', 'polpa', 'iogurte', 'bala', 'geleia', 'doce', 'sabonete', 'shampoo'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.6 },
  },
  {
    product_type_key: 'frutas__morango',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Morango',
    product_type_label: 'Morango',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['morango fresco', 'morango bandeja', 'morango organico', 'morango'],
    negative_keywords: [
      'congelado',
      'iogurte',
      'geleia',
      'suco',
      'leite',
      'achocolatado',
      'biscoito',
      'bolacha',
      'sorvete',
      'bala',
      'gelatina',
      'calda',
      'bolo',
      'wafer',
      'chocolate',
      'petit suisse',
      ...DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS.petitSuisseBrandAsType,
      'liofilizado',
      'liofilizada',
      'passa',
      'suplemento',
      'colageno',
      'panetone',
      'panettone',
    ],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.25 },
  },
  {
    product_type_key: 'frutas__pera',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Pera',
    product_type_label: 'Pera',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['pera williams', 'pera portuguesa', 'pera d anjou', 'pera packhams', 'pera'],
    negative_keywords: ['suco', 'iogurte', 'geleia', 'papinha', 'compota', 'cha', 'sabonete', 'desodorante', 'cera'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.5 },
  },
  {
    product_type_key: 'frutas__kiwi',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Kiwi',
    product_type_label: 'Kiwi',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['kiwi verde', 'kiwi gold', 'kiwi importado', 'kiwi'],
    negative_keywords: ['suco', 'iogurte', 'polpa', 'bala', 'sabonete', 'shampoo', 'graxa', 'calcado'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.4 },
  },
  {
    product_type_key: 'frutas__tangerina_mexerica',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Tangerina / Mexerica',
    product_type_label: 'Tangerina / Mexerica',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['tangerina', 'mexerica', 'ponkan', 'murgote', 'bergamota', 'tangerina ponkan', 'mexerica rio'],
    negative_keywords: ['suco', 'refrigerante', 'cha', 'bala', 'geleia', 'sabonete', 'aromatizador', 'cerveja'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.8 },
  },
  {
    product_type_key: 'frutas__pessego_ameixa',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Pêssego / Ameixa',
    product_type_label: 'Pêssego / Ameixa',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['pessego', 'ameixa fresca', 'ameixa vermelha', 'nectarina', 'damasco fresco'],
    negative_keywords: ['em calda', 'calda', 'seca', 'seco', 'iogurte', 'suco', 'cha', 'iced tea', 'geleia', 'sobremesa', 'sabonete'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.5 },
  },
  {
    product_type_key: 'frutas__coco_verde_seco',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    produto_generico: 'Coco Verde / Seco',
    product_type_label: 'Coco Verde / Seco',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['unit', 'mass'],
    search_aliases: ['coco verde', 'coco seco', 'coco in natura'],
    negative_keywords: ['agua de coco', 'leite de coco', 'oleo de coco', 'coco ralado', 'acucar de coco', 'farinha de coco', 'biscoito', 'sorvete', 'shampoo', 'sabonete', 'hidratante'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un', typical_unit_weight_kg: 1.2 },
  },
  {
    product_type_key: 'legumes__abobrinha',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Abobrinha',
    product_type_label: 'Abobrinha',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['abobrinha italiana', 'abobrinha paulista', 'abobrinha brasileira', 'abobrinha'],
    negative_keywords: ['antepasto', 'conserva', 'sopa', 'marmita', 'congelada', 'pate', 'lasanha'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.5 },
  },
  {
    product_type_key: 'legumes__abobora',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Abóbora',
    product_type_label: 'Abóbora',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['abobora cabotia', 'abobora japonesa', 'abobora paulista', 'abobora moranga', 'abobora seca', 'abobora pescoco'],
    negative_keywords: ['semente', 'doce de abobora', 'sopa', 'creme', 'papinha', 'marmita', 'congelada', 'pate'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.8 },
  },
  {
    product_type_key: 'legumes__pimentao',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Pimentão',
    product_type_label: 'Pimentão',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['pimentao verde', 'pimentao vermelho', 'pimentao amarelo', 'mini pimentao', 'pimentao'],
    negative_keywords: ['conserva', 'molho', 'geleia', 'tempero', 'paprica', 'pate', 'antepasto'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.35 },
  },
  {
    product_type_key: 'legumes__brocolis_couve_flor',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Legumes',
    produto_generico: 'Brócolis / Couve-Flor',
    product_type_label: 'Brócolis / Couve-Flor',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['brocolis ninja', 'brocolis americano', 'brocolis ramoso', 'brocolis', 'couve flor', 'couve-flor'],
    negative_keywords: ['congelado', 'congelada', 'sopa', 'marmita', 'torta', 'quiche', 'lasanha', 'arroz de couve flor'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un', typical_unit_weight_kg: 0.35 },
  },
  {
    product_type_key: 'verduras_e_folhosas__rucula_agriao_espinafre',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Verduras e Folhosas',
    produto_generico: 'Rúcula / Agrião / Espinafre',
    product_type_label: 'Rúcula / Agrião / Espinafre',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['unit', 'mass'],
    search_aliases: ['rucula', 'agriao', 'espinafre', 'couve manteiga', 'acelga', 'escarola', 'chicoria', 'mix de folhas'],
    negative_keywords: ['congelado', 'massa', 'macarrao', 'lasanha', 'pizza', 'torta', 'quiche', 'sopa', 'marmita', 'salgadinho'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un', typical_unit_weight_kg: 0.2 },
  },
  {
    product_type_key: 'verduras_e_folhosas__temperos_frescos',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Verduras e Folhosas',
    produto_generico: 'Temperos Frescos',
    product_type_label: 'Temperos Frescos',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'fresh_in_natura',
    allowed_measure_families: ['unit', 'mass'],
    search_aliases: ['cheiro verde', 'salsinha', 'cebolinha', 'coentro', 'manjericao fresco', 'hortela fresca', 'alecrim fresco', 'tomilho fresco', 'salvia fresca', 'gengibre fresco'],
    negative_keywords: ['desidratado', 'em po', 'seco', 'cha', 'sache', 'bala', 'chiclete', 'molho', 'pesto', 'pasta de dente', 'sabonete'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un', typical_unit_weight_kg: 0.1 },
  },

  // ================= DESPENSA E MERCEARIA (+19) =================
  {
    product_type_key: 'graos_e_cereais__arroz_integral_especial',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Arroz Integral / Especial',
    product_type_label: 'Arroz Integral / Especial',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: ['arroz integral', 'arroz arboreo', 'arroz carnaroli', 'arroz basmati', 'arroz jasmim', 'arroz negro', 'arroz vermelho', 'arroz japones', 'arroz parboilizado', 'arroz 7 graos'],
    negative_keywords: ['biscoito', 'farinha', 'vinagre', 'bebida de arroz', 'leite de arroz', 'bolinho', 'marmita', 'pronto'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 1 },
  },
  {
    product_type_key: 'graos_e_cereais__lentilha_ervilha_seca',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Lentilha / Ervilha Seca',
    product_type_label: 'Lentilha / Ervilha Seca',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: ['lentilha', 'lentilha canadense', 'lentilha vermelha', 'ervilha seca', 'ervilha partida', 'feijao fradinho', 'feijao branco', 'feijao bolinha'],
    negative_keywords: ['lata', 'conserva', 'congelada', 'sopa', 'marmita', 'salgadinho', 'snack'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.5 },
  },
  {
    product_type_key: 'graos_e_cereais__aveia_granola_cereais',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Aveia / Granola / Cereais',
    product_type_label: 'Aveia / Granola / Cereais',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: ['aveia em flocos', 'farelo de aveia', 'farinha de aveia', 'granola', 'cereal matinal', 'corn flakes', 'sucrilhos', 'muesli'],
    negative_keywords: ['biscoito', 'cookie', 'barra de cereal', 'bebida de aveia', 'leite de aveia', 'sabonete', 'hidratante', 'shampoo', 'pao'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.4 },
  },
  {
    product_type_key: 'graos_e_cereais__quinoa_chia_linhaca',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Grãos e Cereais',
    produto_generico: 'Quinoa / Chia / Linhaça',
    product_type_label: 'Quinoa / Chia / Linhaça',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: ['quinoa', 'chia', 'semente de chia', 'linhaca dourada', 'linhaca marrom', 'gergelim', 'semente de abobora', 'semente de girassol'],
    negative_keywords: ['pao', 'biscoito', 'torrada', 'iogurte', 'oleo', 'marmita'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.25 },
  },
  {
    product_type_key: 'acucares_e_adocantes__acucar_refinado_cristal',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Açúcares e Adoçantes',
    produto_generico: 'Açúcar Refinado / Cristal',
    product_type_label: 'Açúcar Refinado / Cristal',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: ['acucar refinado', 'acucar cristal', 'acucar de confeiteiro', 'acucar extra fino', 'acucar branco'],
    negative_keywords: [
      'demerara',
      'mascavo',
      'acucar de coco',
      'zero acucar',
      'sem acucar',
      'sem adicao',
      'sem adicao de acucar',
      'biscoito',
      'bolacha',
      'bolo',
      'minibolo',
      'refrigerante',
      'cola',
      'suco',
      'geleia',
      'iogurte',
    ],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 1 },
  },
  {
    product_type_key: 'acucares_e_adocantes__acucar_demerara_mascavo',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Açúcares e Adoçantes',
    produto_generico: 'Açúcar Demerara / Mascavo',
    product_type_label: 'Açúcar Demerara / Mascavo',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: ['acucar demerara', 'acucar mascavo', 'acucar organico', 'acucar de coco'],
    negative_keywords: [
      'refinado',
      'cristal',
      'zero acucar',
      'sem acucar',
      'sem adicao',
      'refrigerante',
      'cola',
      'suco',
      'iogurte',
      'biscoito',
      'granola',
      'bolo',
      'geleia',
    ],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 1 },
  },
  {
    product_type_key: 'farinhas_e_massas_secas__farinha_de_trigo',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Farinhas e Massas Secas',
    produto_generico: 'Farinha de Trigo',
    product_type_label: 'Farinha de Trigo',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: ['farinha de trigo', 'farinha de trigo tradicional', 'farinha de trigo integral', 'farinha tipo 00', 'farinha com fermento'],
    negative_keywords: ['farinha de mandioca', 'farinha de milho', 'farinha de rosca', 'panko', 'farofa', 'mistura para bolo', 'macarrao'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 1 },
  },
  {
    product_type_key: 'farinhas_e_massas_secas__farinha_de_mandioca_milho',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Farinhas e Massas Secas',
    produto_generico: 'Farinha de Mandioca / Milho / Fubá',
    product_type_label: 'Farinha de Mandioca / Milho / Fubá',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: ['farinha de mandioca', 'farinha de milho', 'fuba', 'fuba mimoso', 'flocao de milho', 'farinha de rosca', 'farinha panko', 'amido de milho', 'maizena'],
    negative_keywords: ['farinha de trigo', 'farofa pronta', 'tapioca', 'polvilho', 'bolo'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.5 },
  },
  {
    product_type_key: 'massas__macarrao_grano_duro_integral',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Massas',
    produto_generico: 'Macarrão Grano Duro / Integral',
    product_type_label: 'Macarrão Grano Duro / Integral',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: ['macarrao grano duro', 'massa grano duro', 'macarrao integral', 'espaguete grano duro', 'penne grano duro', 'fusilli grano duro', 'rigatoni', 'tagliatelle', 'fettuccine grano duro', 'lasanha seca'],
    negative_keywords: ['instantaneo', 'miojo', 'com ovos', 'sem gluten', 'massa fresca', 'congelado', 'molho'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.5 },
  },
  {
    product_type_key: 'massas__macarrao_instantaneo',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Massas',
    produto_generico: 'Macarrão Instantâneo',
    product_type_label: 'Macarrão Instantâneo',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['macarrao instantaneo', 'miojo', 'cup noodles', 'lamen instantaneo', 'yakisoba instantaneo'],
    negative_keywords: ['grano duro', 'com ovos', 'fresco', 'molho'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un', typical_unit_weight_kg: 0.085 },
  },
  {
    product_type_key: 'molhos_e_temperos__vinagre',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Vinagre',
    product_type_label: 'Vinagre',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['vinagre de alcool', 'vinagre de maca', 'vinagre de vinho tinto', 'vinagre de vinho branco', 'vinagre balsamico', 'aceto balsamico', 'vinagre de arroz'],
    negative_keywords: ['limpeza', 'desengordurante', 'batata chips', 'salgadinho'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'molhos_e_temperos__extrato_passata_tomate',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Extrato / Passata de Tomate',
    product_type_label: 'Extrato / Passata de Tomate',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass'],
    search_aliases: ['extrato de tomate', 'passata de tomate', 'polpa de tomate', 'concentrado de tomate'],
    negative_keywords: ['molho de tomate', 'ketchup', 'tomate seco', 'tomate fresco', 'tomate cereja', 'pelado', 'pelati', 'em cubos'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.4 },
  },
  {
    product_type_key: 'molhos_e_temperos__molho_pesto_branco_especiais',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Molho Pesto / Branco / Especiais',
    product_type_label: 'Molho Pesto / Branco / Especiais',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass', 'volume'],
    search_aliases: ['molho pesto', 'molho branco', 'molho madeira', 'molho barbecue', 'molho de pimenta', 'molho ingles', 'molho teriyaki', 'molho para salada', 'molho caesar', 'molho tahine'],
    negative_keywords: ['molho de tomate', 'shoyu', 'molho de soja', 'ketchup', 'mostarda', 'maionese'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.25 },
  },
  {
    product_type_key: 'molhos_e_temperos__sal_grosso_churrasco',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Molhos e Temperos',
    produto_generico: 'Sal Grosso / Churrasco',
    product_type_label: 'Sal Grosso / Churrasco',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: ['sal grosso', 'sal de parrilla', 'sal parrillero', 'sal marinho grosso', 'flor de sal', 'sal rosa do himalaia'],
    negative_keywords: ['sal refinado', 'sal fino', 'banho', 'escalda pes'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 1 },
  },
  {
    product_type_key: 'oleos_e_azeites__oleo_especial_coco_girassol',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Óleos e Azeites',
    produto_generico: 'Óleo Especial (Girassol / Canola / Coco / Milho)',
    product_type_label: 'Óleo Especial (Girassol / Canola / Coco / Milho)',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['oleo de girassol', 'oleo de canola', 'oleo de milho', 'oleo de coco', 'oleo de gergelim', 'oleo de abacate', 'oleo de algodao', 'oleo de dende'],
    negative_keywords: ['oleo de soja', 'azeite de oliva', 'corporal', 'capilar', 'cabelo', 'shampoo', 'massagem', 'essencial', 'atum', 'sardinha'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'conservas_de_pescados__sardinha',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Conservas de Pescados',
    produto_generico: 'Sardinha em Conserva',
    product_type_label: 'Sardinha em Conserva',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['sardinha em lata', 'sardinha com oleo', 'sardinha molho de tomate', 'sardinha em azeite', 'file de sardinha', 'aliche', 'anchova em conserva'],
    negative_keywords: ['atum', 'peixe fresco', 'congelada', 'racao', 'pet', 'gato'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.125 },
  },
  {
    product_type_key: 'conservas_vegetais__picles_alcaparra_antepasto',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Conservas Vegetais',
    produto_generico: 'Picles / Alcaparra / Antepasto',
    product_type_label: 'Picles / Alcaparra / Antepasto',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['picles', 'pepino em conserva', 'alcaparra', 'champignon em conserva', 'cogumelo em conserva', 'antepasto', 'caponata', 'sardella', 'alcachofra em conserva', 'aspargo em conserva'],
    negative_keywords: ['azeitona', 'milho verde', 'ervilha', 'palmito', 'tomate seco', 'pepino fresco'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.3 },
  },
  {
    product_type_key: 'cafes_e_chas__cha_em_sache_infusao',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Cafés e Chás',
    produto_generico: 'Chá em Sachê / Infusão',
    product_type_label: 'Chá em Sachê / Infusão',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['cha em sache', 'cha sache', 'cha camomila', 'cha erva doce', 'cha hortela', 'cha cidreira', 'cha hibisco', 'cha verde sache', 'cha mate tostado', 'cha preto sache', 'cha frutas vermelhas', 'infusao'],
    negative_keywords: ['cha pronto', 'pronto', 'iced tea', 'cha gelado', 'garrafa', 'lata', 'rtd', 'kombucha', '1l', 'litro', 'caixa 1l'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un', typical_unit_weight_kg: 0.02 },
  },
  {
    product_type_key: 'cafes_e_chas__cafe_soluvel',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Cafés e Chás',
    produto_generico: 'Café Solúvel',
    product_type_label: 'Café Solúvel',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass'],
    search_aliases: [
      'cafe soluvel',
      'cafe instantaneo',
      'cafe soluvel granulado',
      'cafe soluvel liofilizado',
      'cafe soluvel tradicional',
      'cafe soluvel extra forte',
      'cafe soluvel descafeinado',
      'cafe liofilizado',
      'cafe granulado',
    ],
    negative_keywords: [
      'torrado e moido',
      'moido',
      'em graos',
      'graos',
      'grao',
      'capsula',
      'capsulas',
      'cappuccino',
      'capuccino',
      'cha',
      'bebida lactea',
      'pronto',
      'filtro de papel',
      'coador',
      'chocolate',
      'biscoito',
    ],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.1 },
  },
  {
    product_type_key: 'sopas_e_caldos__sopa_creme_pronto',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Sopas e Caldos',
    produto_generico: 'Sopa / Creme Pronto',
    product_type_label: 'Sopa / Creme Pronto',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['sopa em po', 'creme de cebola', 'sopa instantanea', 'sopa individual', 'sopa pronta', 'creme de queijo sopa', 'sopa de legumes', 'canja pronta'],
    negative_keywords: ['macarrao instantaneo', 'miojo', 'cebola fresca', 'creme de leite'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un', typical_unit_weight_kg: 0.068 },
  },

  // ================= CARNES, AVES E PESCADOS (+8) =================
  {
    product_type_key: 'carnes_bovinas__picanha',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Picanha Bovina',
    product_type_label: 'Picanha Bovina',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['picanha', 'picanha bovina', 'picanha fatiada', 'picanha angus', 'picanha maturatta', 'picanha a vacuo'],
    negative_keywords: ['suina', 'suino', 'porco', 'hamburguer', 'linguica', 'salgadinho', 'tempero', 'caldo', 'marmita', 'esfiha', 'pizza', 'pao'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 1.2 },
  },
  {
    product_type_key: 'carnes_bovinas__ancho_chorizo',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Ancho / Chorizo / Prime Rib',
    product_type_label: 'Ancho / Chorizo / Prime Rib',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['bife ancho', 'ancho', 'bife de chorizo', 'chorizo bovino', 'prime rib', 'ribeye', 'entrecote', 't-bone', 't bone', 'tomahawk', 'porterhouse', 'denver steak', 'flat iron'],
    negative_keywords: ['linguica', 'suino', 'porco', 'hamburguer', 'tempero', 'caldo', 'marmita'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.8 },
  },
  {
    product_type_key: 'carnes_bovinas__fraldinha_maminha',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Fraldinha / Maminha',
    product_type_label: 'Fraldinha / Maminha',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['fraldinha', 'fralda bovina', 'maminha', 'maminha bovina', 'fraldinha red', 'bife do vazio'],
    negative_keywords: ['suino', 'porco', 'frango', 'hamburguer', 'linguica', 'tempero', 'caldo', 'marmita'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 1 },
  },
  {
    product_type_key: 'carnes_bovinas__costela_bovina',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Bovinas',
    produto_generico: 'Costela Bovina / Cupim / Assado de Tira',
    product_type_label: 'Costela Bovina / Cupim / Assado de Tira',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['costela bovina', 'costela janela', 'costela minga', 'costela ponta de agulha', 'assado de tira', 'short rib', 'cupim', 'brisket', 'peito bovino churrasco'],
    negative_keywords: ['suina', 'suino', 'porco', 'barbecue pronta', 'hamburguer', 'salgadinho', 'tempero', 'caldo', 'marmita', 'coxinha'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 1.5 },
  },
  {
    product_type_key: 'carnes_suinas__costela_suina',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Suínas',
    produto_generico: 'Costela Suína / Panceta',
    product_type_label: 'Costela Suína / Panceta',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['costela suina', 'costelinha suina', 'costelinha de porco', 'panceta', 'barriga suina', 'torresmo in natura'],
    negative_keywords: ['bovina', 'bovino', 'bacon', 'salgadinho', 'tempero', 'marmita'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 1 },
  },
  {
    product_type_key: 'carnes_suinas__bisteca_pernil_suino',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Carnes Suínas',
    produto_generico: 'Bisteca / Pernil / Filé Mignon Suíno',
    product_type_label: 'Bisteca / Pernil / Filé Mignon Suíno',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['bisteca suina', 'bisteca de porco', 'pernil suino', 'file mignon suino', 'copa lombo suino', 'carré suino', 'carre suino', 'paleta suina'],
    negative_keywords: ['bovina', 'bovino', 'lombo suino', 'costela suina', 'presunto', 'copa fatiada', 'marmita'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.8 },
  },
  {
    product_type_key: 'aves__frango_inteiro_cortes_especiais',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Aves',
    produto_generico: 'Frango Inteiro / Asa / Coração',
    product_type_label: 'Frango Inteiro / Asa / Coração',
    onde_guardamos_efetivo: 'Freezer',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['frango inteiro', 'galeto', 'coracao de frango', 'tulipa de frango', 'meio da asa', 'asa de frango', 'moela de frango', 'figado de frango', 'chester', 'peru inteiro'],
    negative_keywords: ['peito de frango', 'file de frango', 'sassami', 'coxa', 'sobrecoxa', 'empanado', 'nuggets', 'caldo', 'tempero', 'marmita', 'racao'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 1 },
  },
  {
    product_type_key: 'pescados_e_frutos_do_mar__salmao',
    categoria_macro: 'Carnes, aves e pescados',
    subcategoria: 'Pescados e Frutos do Mar',
    produto_generico: 'Salmão / Bacalhau / Pescados Nobres',
    product_type_label: 'Salmão / Bacalhau / Pescados Nobres',
    onde_guardamos_efetivo: 'Freezer',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['salmao', 'file de salmao', 'posta de salmao', 'salmao defumado', 'bacalhau', 'lombo de bacalhau', 'lula', 'polvo', 'mexilhao', 'vieira', 'atum fresco'],
    negative_keywords: ['racao', 'pet', 'gato', 'cao', 'sache', 'pate', 'cream cheese', 'bolinho', 'marmita'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.5 },
  },

  // ================= FRIOS, QUEIJOS E MASSAS REFRIGERADAS (+7) =================
  {
    product_type_key: 'queijos__burrata_mussarela_bufala',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Burrata / Mussarela de Búfala',
    product_type_label: 'Burrata / Mussarela de Búfala',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['burrata', 'mussarela de bufala', 'mozzarella de bufala', 'bola de bufala', 'cerejinha de bufala', 'stracciatella'],
    negative_keywords: ['cottage', 'pizza', 'ravioli', 'massa', 'molho'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.2 },
  },
  {
    product_type_key: 'queijos__queijo_brie_camembert',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo Brie / Camembert',
    product_type_label: 'Queijo Brie / Camembert',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['queijo brie', 'brie', 'queijo camembert', 'camembert'],
    negative_keywords: ['pate', 'molho', 'creme', 'biscoito', 'salgadinho', 'pizza'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.125 },
  },
  {
    product_type_key: 'queijos__queijo_gouda_gruyere_emmental',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo Gouda / Gruyère / Emmental',
    product_type_label: 'Queijo Gouda / Gruyère / Emmental',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['queijo gouda', 'gouda', 'queijo gruyere', 'gruyere', 'queijo emmental', 'emmental', 'queijo estepe', 'queijo edam', 'queijo maasdam', 'queijo reino', 'queijo cheddar'],
    negative_keywords: ['molho', 'salgadinho', 'biscoito', 'pipoca', 'polenguinho', 'processado', 'hamburguer'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.2 },
  },
  {
    product_type_key: 'queijos__queijo_provolone_coalho',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos',
    produto_generico: 'Queijo Provolone / Coalho',
    product_type_label: 'Queijo Provolone / Coalho',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['queijo provolone', 'provolone', 'queijo coalho', 'espetinho de queijo coalho', 'queijo manteiga', 'queijo canastra', 'queijo meia cura'],
    negative_keywords: ['salgadinho', 'biscoito', 'chips', 'pao de queijo', 'molho', 'linguica'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.3 },
  },
  {
    product_type_key: 'queijos_cremosos__ricota_ricota_cremosa',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Queijos Cremosos',
    produto_generico: 'Ricota / Ricota Cremosa',
    product_type_label: 'Ricota / Ricota Cremosa',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass'],
    search_aliases: ['ricota fresca', 'ricota cremosa', 'creme de ricota', 'ricota temperada', 'ricota'],
    negative_keywords: ['ravioli', 'capeletti', 'lasanha', 'massa', 'torta', 'esfiha', 'pastel'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.2 },
  },
  {
    product_type_key: 'frios_embutidos_e_pates__copa_lombo_pastrami',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Frios, Embutidos e Patês',
    produto_generico: 'Copa / Lombo Canadense / Pastrami',
    product_type_label: 'Copa / Lombo Canadense / Pastrami',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['copa fatiada', 'copa maturada', 'lombo canadense', 'pastrami', 'blanquet de peru', 'peito de frango defumado', 'rosbife fatiado', 'carpaccio', 'bresaola'],
    negative_keywords: ['lombo suino', 'copa lombo suino', 'presunto', 'salame', 'mortadela', 'bacon'],
    dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg', typical_unit_weight_kg: 0.15 },
  },
  {
    product_type_key: 'massas_frescas__massa_fresca_recheada_nhoque',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Massas Frescas',
    produto_generico: 'Massa Fresca / Recheada / Nhoque',
    product_type_label: 'Massa Fresca / Recheada / Nhoque',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass'],
    search_aliases: ['nhoque', 'gnocchi', 'ravioli', 'capeletti', 'cappelletti', 'tortellini', 'sorrentino', 'massa fresca', 'massa de pastel', 'massa folhada', 'massa de lasanha fresca', 'rondelli', 'canelone'],
    negative_keywords: ['molho', 'macarrao instantaneo', 'grano duro', 'com ovos', 'biscoito'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.4 },
  },
  {
    product_type_key: 'iogurtes__petit_suisse',
    categoria_macro: 'Frios e laticínios',
    subcategoria: 'Iogurtes',
    produto_generico: 'Petit Suisse',
    product_type_label: 'Petit Suisse',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'paste_creamy',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: [
      'petit suisse',
      'queijo petit suisse',
      'queijo fresco petit suisse',
      ...DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS.petitSuisseBrandAsType,
    ],
    negative_keywords: ['sorvete', 'picole', 'biscoito', 'bolacha', 'bolo', 'suco', 'leite fermentado'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.32 },
  },

  // ================= PADARIA, BEBIDAS NÃO ALCOÓLICAS E SUPLEMENTOS (+6) =================
  {
    product_type_key: 'paes__pao_artesanal_fermentacao_natural',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    produto_generico: 'Pão Artesanal / Fermentação Natural / Italiano',
    product_type_label: 'Pão Artesanal / Fermentação Natural / Italiano',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['pao italiano', 'pao fermentacao natural', 'pao sourdough', 'ciabatta', 'baguete', 'pao australiano', 'pao rustico', 'focaccia', 'pao frances', 'pao sirio', 'wrap', 'tortilha'],
    negative_keywords: ['pao de forma', 'pao de queijo', 'pao de alho', 'bisnaguinha', 'torrada', 'farinha', 'pao de hamburguer'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.45 },
  },
  {
    product_type_key: 'paes__pao_hamburguer_hot_dog',
    categoria_macro: 'Padaria e café da manhã',
    subcategoria: 'Pães',
    produto_generico: 'Pão de Hambúrguer / Hot Dog / Brioche',
    product_type_label: 'Pão de Hambúrguer / Hot Dog / Brioche',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'solid_cut_sliced',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['pao de hamburguer', 'pao para hamburguer', 'pao brioche', 'pao de hot dog', 'pao para cachorro quente', 'pao de batata'],
    negative_keywords: ['hamburguer bovino', 'salsicha', 'pao de forma', 'pao de queijo', 'pao de alho'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un', typical_unit_weight_kg: 0.35 },
  },
  {
    product_type_key: 'aguas__agua_de_coco',
    categoria_macro: 'Bebidas',
    subcategoria: 'Águas',
    produto_generico: 'Água de Coco',
    product_type_label: 'Água de Coco',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['agua de coco', 'agua de coco integral', 'agua de coco verde', 'agua de coco caixinha'],
    negative_keywords: ['leite de coco', 'oleo de coco', 'coco ralado', 'coco seco', 'shampoo', 'sabonete', 'hidratante', 'agua mineral'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'aguas__agua_tonica_club_soda',
    categoria_macro: 'Bebidas',
    subcategoria: 'Águas',
    produto_generico: 'Água Tônica / Club Soda / Ginger Ale',
    product_type_label: 'Água Tônica / Club Soda / Ginger Ale',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['agua tonica', 'tonica', 'tonica zero', 'club soda', 'ginger ale', 'soda limonada', 'citrus tonica'],
    negative_keywords: ['agua mineral', 'gin tonica lata', 'bebida mista', 'shampoo', 'loçao tonica', 'locao tonica', 'facial'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'bebidas_funcionais__kombucha',
    categoria_macro: 'Bebidas',
    subcategoria: 'Bebidas Funcionais',
    produto_generico: 'Kombucha',
    product_type_label: 'Kombucha',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['kombucha', 'kombucha organica'],
    negative_keywords: ['cha em sache', 'suco', 'refrigerante'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'suplementos__whey_creatina_colageno',
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Suplementos',
    produto_generico: 'Whey Protein / Creatina / Colágeno',
    product_type_label: 'Whey Protein / Creatina / Colágeno',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'dry_powder_granule',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['whey protein', 'proteina em po', 'proteina vegana em po', 'creatina', 'colageno hidrolisado', 'barra de proteina', 'barra proteica', 'glutamina', 'bcaa', 'pre treino'],
    negative_keywords: ['bebida proteica', 'iogurte', 'leite', 'shampoo', 'creme facial', 'hidratante'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 0.45 },
  },

  // ================= HIGIENE E BELEZA (+6) =================
  {
    product_type_key: 'higiene_bucal__escova_fio_dental',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Higiene Bucal',
    produto_generico: 'Escova / Fio Dental',
    product_type_label: 'Escova / Fio Dental',
    onde_guardamos_efetivo: 'Banheiro',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['unit'],
    search_aliases: ['escova dental', 'escova de dentes', 'fio dental', 'fita dental', 'escova interdental'],
    negative_keywords: ['creme dental', 'pasta de dente', 'enxaguante', 'escova de cabelo', 'escova sanitaria', 'pet', 'cao'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
  },
  {
    product_type_key: 'higiene_bucal__enxaguante_bucal',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Higiene Bucal',
    produto_generico: 'Enxaguante Bucal',
    product_type_label: 'Enxaguante Bucal',
    onde_guardamos_efetivo: 'Banheiro',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['volume'],
    search_aliases: ['enxaguante bucal', 'antisseptico bucal', 'listerine', 'enxaguatorio bucal'],
    negative_keywords: ['creme dental', 'escova', 'fio dental', 'spray bucal'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'cuidados_corporais__desodorante',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cuidados Corporais',
    produto_generico: 'Desodorante / Antitranspirante',
    product_type_label: 'Desodorante / Antitranspirante',
    onde_guardamos_efetivo: 'Banheiro',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['volume', 'mass', 'unit'],
    search_aliases: ['desodorante', 'desodorante aerosol', 'desodorante roll on', 'antitranspirante', 'desodorante creme', 'desodorante spray'],
    negative_keywords: ['ambiente', 'sanitario', 'pedra sanitaria', 'pet', 'colonia', 'perfume'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
  },
  {
    product_type_key: 'cuidados_corporais__hidratante_protetor_solar',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cuidados Corporais',
    produto_generico: 'Hidratante Corporal / Protetor Solar',
    product_type_label: 'Hidratante Corporal / Protetor Solar',
    onde_guardamos_efetivo: 'Banheiro',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['volume', 'mass'],
    search_aliases: ['hidratante corporal', 'locao hidratante', 'creme hidratante', 'protetor solar', 'bloqueador solar', 'filtro solar', 'oleo corporal', 'creme para maos', 'gel de limpeza facial'],
    negative_keywords: ['shampoo', 'condicionador', 'mascara capilar', 'sabonete', 'desodorante'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
  },
  {
    product_type_key: 'sabonetes__sabonete_liquido',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Sabonetes',
    produto_generico: 'Sabonete Líquido',
    product_type_label: 'Sabonete Líquido',
    onde_guardamos_efetivo: 'Banheiro',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['volume'],
    search_aliases: ['sabonete liquido', 'sabonete intimo', 'refil sabonete liquido', 'gel de banho', 'sabonete liquido facial'],
    negative_keywords: ['em barra', 'barra', 'sabao liquido', 'lava roupas', 'detergente'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'cuidados_pessoais__laminas_barbear_depilacao',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Cuidados Pessoais',
    produto_generico: 'Lâminas de Barbear / Algodão / Hastes',
    product_type_label: 'Lâminas de Barbear / Algodão / Hastes',
    onde_guardamos_efetivo: 'Banheiro',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['unit', 'mass'],
    search_aliases: ['aparelho de barbear', 'carga barbear', 'lamina de barbear', 'espuma de barbear', 'gel de barbear', 'hastes flexiveis', 'cotonete', 'algodao discos', 'algodao bola', 'curativo adesivo'],
    negative_keywords: ['absorvente', 'fralda', 'lenco umedecido', 'papel higienico'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
  },

  // ================= LIMPEZA E CASA (+7) =================
  {
    product_type_key: 'lavanderia__amaciante_de_roupas',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Lavanderia',
    produto_generico: 'Amaciante de Roupas',
    product_type_label: 'Amaciante de Roupas',
    onde_guardamos_efetivo: 'Área de serviço',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['volume'],
    search_aliases: ['amaciante de roupas', 'amaciante concentrado', 'amaciante diluido', 'amaciante'],
    negative_keywords: ['sabao liquido', 'lava roupas', 'tira manchas', 'alvejante', 'amaciante de carne'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'lavanderia__tira_manchas_alvejante_roupas',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Lavanderia',
    produto_generico: 'Tira-Manchas / Alvejante para Roupas',
    product_type_label: 'Tira-Manchas / Alvejante para Roupas',
    onde_guardamos_efetivo: 'Área de serviço',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['volume', 'mass'],
    search_aliases: ['tira manchas', 'alvejante sem cloro', 'alvejante roupas coloridas', 'alvejante em po', 'vanish', 'agua de passar'],
    negative_keywords: ['agua sanitaria', 'desinfetante', 'amaciante', 'sabao liquido'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
  },
  {
    product_type_key: 'limpeza_cozinha__detergente_lava_loucas',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Limpeza de Cozinha',
    produto_generico: 'Detergente / Lava-Louças',
    product_type_label: 'Detergente / Lava-Louças',
    onde_guardamos_efetivo: 'Área de serviço',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['volume', 'mass', 'unit'],
    search_aliases: ['detergente liquido', 'detergente lava loucas', 'detergente neutro', 'sabao lava loucas maquina', 'tablete lava loucas', 'secante abrilhantador', 'saponaceo cremoso'],
    negative_keywords: ['lava roupas', 'amaciante', 'desinfetante', 'esponja'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'limpeza_geral__limpador_multiuso_vidros',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Limpeza Geral',
    produto_generico: 'Limpador Multiuso / Limpa Vidros / Desengordurante',
    product_type_label: 'Limpador Multiuso / Limpa Vidros / Desengordurante',
    onde_guardamos_efetivo: 'Área de serviço',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['volume'],
    search_aliases: ['limpador multiuso', 'limpa vidros', 'desengordurante', 'limpador perfumado', 'limpa pisos', 'limpador banheiro', 'alcool liquido limpeza', 'alcool gel limpeza', 'lustra moveis'],
    negative_keywords: [
      'agua sanitaria',
      'desinfetante',
      'detergente',
      'amaciante',
      'lava roupas',
      'acendedor',
      'luva',
      'rodo',
      'vassoura',
      'esponja',
      'pano',
      'balde',
    ],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'limpeza_geral__agua_sanitaria',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Limpeza Geral',
    produto_generico: 'Água Sanitária / Cloro',
    product_type_label: 'Água Sanitária / Cloro',
    onde_guardamos_efetivo: 'Área de serviço',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['volume'],
    search_aliases: ['agua sanitaria', 'cloro gel', 'cloro ativo', 'alvejante com cloro'],
    negative_keywords: ['agua mineral', 'agua de coco', 'agua tonica', 'sem cloro', 'piscina'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'limpeza_geral__inseticida_odorizador',
    categoria_macro: 'Limpeza e lavanderia',
    subcategoria: 'Limpeza Geral',
    produto_generico: 'Inseticida / Odorizador de Ambientes',
    product_type_label: 'Inseticida / Odorizador de Ambientes',
    onde_guardamos_efetivo: 'Área de serviço',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['volume', 'unit'],
    search_aliases: ['inseticida', 'repelente eletrico', 'odorizador de ambiente', 'purificador de ar', 'bom ar', 'bloco sanitario', 'pedra sanitaria', 'gel adesivo sanitario', 'difusor de ambientes'],
    negative_keywords: ['desodorante corporal', 'perfume', 'repelente corporal'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
  },
  {
    product_type_key: 'descartaveis_e_embalagens__papel_aluminio_filme_zip',
    categoria_macro: 'Casa e utilidades',
    subcategoria: 'Descartáveis e Embalagens',
    produto_generico: 'Papel Alumínio / Filme PVC / Saco Zip / Guardanapo',
    product_type_label: 'Papel Alumínio / Filme PVC / Saco Zip / Guardanapo',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['unit'],
    search_aliases: ['papel aluminio', 'filme pvc', 'plastico filme', 'papel manteiga', 'saco zip', 'saco freezer', 'guardanapo de papel', 'filtro de papel cafe', 'coador de papel', 'palito de dente'],
    negative_keywords: ['papel higienico', 'papel toalha', 'saco de lixo', 'manteiga'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
  },

  // ================= PET (+2; racao_caes verificado ativo separadamente) =================
  {
    product_type_key: 'alimentos_pet__petisco_sache_caes',
    categoria_macro: 'Pet',
    subcategoria: 'Alimentos Pet',
    produto_generico: 'Petisco / Sachê para Cães',
    product_type_label: 'Petisco / Sachê para Cães',
    onde_guardamos_efetivo: 'Área de serviço',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['petisco caes', 'petisco cachorro', 'biscoito caes', 'bifinho caes', 'osso petisco', 'sache caes', 'alimento umido caes', 'pate caes'],
    negative_keywords: ['gatos', 'gato', 'felino', 'racao seca', 'areia', 'chocolate', 'choc', 'cacau', 'bombom', 'trufa', 'lingua de gato', 'patrulha canina'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un', typical_unit_weight_kg: 0.1 },
  },
  {
    product_type_key: 'alimentos_pet__petisco_sache_gatos',
    categoria_macro: 'Pet',
    subcategoria: 'Alimentos Pet',
    produto_generico: 'Petisco / Sachê para Gatos',
    product_type_label: 'Petisco / Sachê para Gatos',
    onde_guardamos_efetivo: 'Área de serviço',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['mass', 'unit'],
    search_aliases: ['petisco gatos', 'sache gatos', 'sache para gatos', 'alimento umido gatos', 'pate gatos', 'churu', 'snack gatos'],
    negative_keywords: ['caes', 'cao', 'cachorro', 'racao seca', 'areia', 'chocolate', 'choc', 'cacau', 'bombom', 'trufa', 'lingua de gato', 'patrulha canina'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un', typical_unit_weight_kg: 0.085 },
  },

  // ================= DESTILADOS (+5) =================
  {
    product_type_key: 'destilados_e_drinks__gin',
    categoria_macro: 'Bebidas',
    subcategoria: 'Destilados e Drinks',
    produto_generico: 'Gin',
    product_type_label: 'Gin',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['gin', 'london dry gin', 'dry gin', 'gim'],
    negative_keywords: ['gin tonica lata', 'bebida mista', 'drink pronto', 'ginger', 'gengibre', 'cha'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'destilados_e_drinks__vodka',
    categoria_macro: 'Bebidas',
    subcategoria: 'Destilados e Drinks',
    produto_generico: 'Vodka',
    product_type_label: 'Vodka',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['vodka', 'wodka', 'vodca'],
    negative_keywords: ['smirnoff ice', 'beats', 'bebida mista', 'drink pronto', 'energetico'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'destilados_e_drinks__whisky',
    categoria_macro: 'Bebidas',
    subcategoria: 'Destilados e Drinks',
    produto_generico: 'Whisky',
    product_type_label: 'Whisky',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['whisky', 'whiskey', 'scotch whisky', 'single malt', 'bourbon', 'tennessee whiskey', 'blended whisky'],
    negative_keywords: ['molho', 'licor', 'creme', 'chocolate', 'bebida mista'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'destilados_e_drinks__cachaca',
    categoria_macro: 'Bebidas',
    subcategoria: 'Destilados e Drinks',
    produto_generico: 'Cachaça',
    product_type_label: 'Cachaça',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['cachaca', 'aguardente de cana', 'pinga', 'cachaca prata', 'cachaca ouro', 'cachaca envelhecida'],
    negative_keywords: ['caipirinha pronta', 'bebida mista', 'vinagre', 'geleia', 'chocolate'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'destilados_e_drinks__licor_aperitivo',
    categoria_macro: 'Bebidas',
    subcategoria: 'Destilados e Drinks',
    produto_generico: 'Licor / Aperitivo / Vermute',
    product_type_label: 'Licor / Aperitivo / Vermute',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['licor', 'aperitivo', 'vermute', 'vermouth', 'bitter', 'campari', 'aperol', 'fernet', 'amaro', 'jagermeister', 'baileys', 'cointreau', 'amarula', 'limoncello'],
    negative_keywords: ['bombom', 'chocolate', 'vinho do porto', 'spritz pronto', 'bebida mista'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },

  // ================= VINHOS (+2) =================
  {
    product_type_key: 'vinhos_e_espumantes__vinho_rose',
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    produto_generico: 'Vinho Rosé',
    product_type_label: 'Vinho Rosé',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['vinho rose', 'vinho rosado', 'rose wine', 'vinho blush', 'rose seco', 'rose suave'],
    negative_keywords: ['espumante', 'prosecco', 'brut', 'champagne', 'cava', 'vinagre', 'suco', 'sem alcool'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'vinhos_e_espumantes__vinho_outros_licorosos',
    categoria_macro: 'Bebidas',
    subcategoria: 'Vinhos e Espumantes',
    produto_generico: 'Vinho do Porto / Licoroso / Outros',
    product_type_label: 'Vinho do Porto / Licoroso / Outros',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['vinho do porto', 'porto ruby', 'porto tawny', 'vinho licoroso', 'vinho de sobremesa', 'jerez', 'sherry', 'vinho madeira', 'marsala', 'vinho laranja', 'colheita tardia', 'late harvest', 'vinho sem alcool'],
    negative_keywords: ['vinagre', 'molho', 'suco'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },

  // ================= CERVEJAS (+7) =================
  {
    product_type_key: 'cervejas__cerveja_pilsen',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    produto_generico: 'Cerveja Pilsen / Standard',
    product_type_label: 'Cerveja Pilsen / Standard',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['cerveja pilsen', 'pilsen', 'pilsener', 'cerveja tradicional', 'american pilsner', 'bohemian pilsner'],
    negative_keywords: ['sem alcool', 'zero alcool', '0.0', '0,0', 'low carb', 'sem gluten', 'puro malte', 'lager', 'ipa', 'apa', 'weiss', 'witbier', 'stout', 'malzbier', 'belga'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'cervejas__cerveja_trigo_weiss_witbier',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    produto_generico: 'Cerveja de Trigo (Weiss / Witbier)',
    product_type_label: 'Cerveja de Trigo (Weiss / Witbier)',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['cerveja weiss', 'weissbier', 'hefeweizen', 'weizenbier', 'cerveja de trigo', 'witbier', 'white beer', 'hoegaarden', 'erdinger', 'paulaner weiss'],
    negative_keywords: ['sem alcool', 'zero alcool', '0.0', '0,0', 'farinha', 'pao'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'cervejas__cerveja_escura_stout_malzbier',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    produto_generico: 'Cerveja Escura (Stout / Porter / Malzbier)',
    product_type_label: 'Cerveja Escura (Stout / Porter / Malzbier)',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['cerveja escura', 'cerveja preta', 'stout', 'dry stout', 'imperial stout', 'porter', 'malzbier', 'dunkel', 'schwarzbier', 'bock', 'guinness'],
    negative_keywords: ['sem alcool', 'zero alcool', '0.0', '0,0'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'cervejas__cerveja_pale_amber_red_vienna',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    produto_generico: 'Cerveja Pale / Amber / Red / Vienna',
    product_type_label: 'Cerveja Pale / Amber / Red / Vienna',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['pale ale', 'amber lager', 'amber ale', 'red ale', 'irish red ale', 'vienna lager', 'golden ale', 'english pale ale', 'marzen'],
    negative_keywords: ['sem alcool', 'zero alcool', '0.0', '0,0', 'india pale ale', 'american pale ale', 'ipa', 'apa'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'cervejas__cerveja_belga_abadia_blond',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    produto_generico: 'Cerveja Belga / Abadia / Blond',
    product_type_label: 'Cerveja Belga / Abadia / Blond',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['cerveja belga', 'belgian blond', 'blond ale', 'blonde ale', 'belgian strong', 'dubbel', 'tripel', 'quadrupel', 'abadia', 'trapista', 'leffe', 'chimay', 'duvel', 'la trappe'],
    negative_keywords: ['sem alcool', 'zero alcool', '0.0', '0,0', 'witbier'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'cervejas__cerveja_leve_low_carb_sem_gluten',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    produto_generico: 'Cerveja Leve / Low Carb / Sem Glúten',
    product_type_label: 'Cerveja Leve / Low Carb / Sem Glúten',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['cerveja sem gluten', 'cerveja low carb', 'cerveja light', 'cerveja leve', 'cerveja ultra', 'cerveja zero acucar', 'cerveja baixas calorias', 'michelob ultra', 'stella pure gold', 'amstel ultra'],
    negative_keywords: ['sem alcool', 'zero alcool', '0.0', '0,0', 'nao alcoolica'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
  {
    product_type_key: 'cervejas__cerveja_outras_especiais',
    categoria_macro: 'Bebidas',
    subcategoria: 'Cervejas',
    produto_generico: 'Outras Cervejas Especiais',
    product_type_label: 'Outras Cervejas Especiais',
    onde_guardamos_efetivo: 'Geladeira',
    culinary_form_class: 'liquid_rtd',
    allowed_measure_families: ['volume'],
    search_aliases: ['cerveja artesanal', 'cerveja especial', 'sour beer', 'catharina sour', 'fruit beer', 'lambic', 'saison', 'kolsch', 'chopp', 'chope'],
    negative_keywords: ['sem alcool', 'zero alcool', '0.0', '0,0', 'low carb', 'sem gluten', 'pilsen', 'lager', 'puro malte', 'ipa', 'apa', 'weiss', 'witbier', 'stout', 'porter', 'malzbier', 'amber', 'red ale', 'vienna', 'belga', 'blond', 'dubbel', 'tripel'],
    dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
  },
];

export const VERIFIED_EXISTING_ACTIVE_NODES: ReadonlyArray<Taxonomy285NewNodeSpec> = [
  {
    product_type_key: 'alimentos_pet__racao_caes',
    categoria_macro: 'Pet',
    subcategoria: 'Alimentos Pet',
    produto_generico: 'Ração para Cães',
    product_type_label: 'Ração para Cães',
    onde_guardamos_efetivo: 'Área de serviço',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['mass'],
    search_aliases: ['racao caes', 'racao para caes', 'racao cachorro', 'racao seca caes', 'racao adulto caes', 'racao filhote caes'],
    negative_keywords: ['gatos', 'gato', 'felino', 'petisco', 'sache', 'bifinho', 'areia', 'chocolate', 'choc', 'cacau', 'bombom', 'trufa', 'lingua de gato', 'patrulha canina'],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'kg', typical_unit_weight_kg: 3 },
  },
];

export const BAZAR_NON_RECURRING_TAXONOMY_KEY = 'utilidades_domesticas__bazar_nao_recorrente';

export interface TaxonomyNonQuotableAuxiliaryNodeSpec extends Taxonomy285NewNodeSpec {
  quotable: false;
  non_recurring: true;
  basal_config: {
    enabled: false;
    ruler_dimension: 'none';
    min_rating: 0;
    default_dose: 0;
    default_unit: 'UN';
  };
}

export const TAXONOMY_NON_QUOTABLE_AUXILIARY_NODES: ReadonlyArray<TaxonomyNonQuotableAuxiliaryNodeSpec> = [
  {
    product_type_key: BAZAR_NON_RECURRING_TAXONOMY_KEY,
    categoria_macro: 'Casa e utilidades',
    subcategoria: 'Utilidades Domésticas',
    produto_generico: 'Bazar / Utilidades Duráveis',
    product_type_label: 'Bazar / Utilidades Duráveis',
    onde_guardamos_efetivo: 'Despensa/Armário',
    culinary_form_class: 'non_food',
    allowed_measure_families: ['unit'],
    search_aliases: [
      'jarra de vidro',
      'copo de vidro',
      'garrafa de vidro',
      'taca de vidro',
      'louca',
      'prato',
      'tigela',
      'caneca',
      'xicara',
      'panela',
      'frigideira',
      'talher',
      'pote hermetico',
      'utensilio domestico',
    ],
    negative_keywords: [],
    dimensional_profile: { price_basis: 'PER_PACK', unit: 'un' },
    quotable: false,
    non_recurring: true,
    basal_config: {
      enabled: false,
      ruler_dimension: 'none',
      min_rating: 0,
      default_dose: 0,
      default_unit: 'UN',
    },
  },
];

export interface TaxonomyMigrationDocRecord {
  id: string;
  data: Record<string, unknown>;
}

export interface TaxonomyMigration285Store {
  listAllTaxonomyDocs(): Promise<TaxonomyMigrationDocRecord[]>;
  applyWrites(
    writes: ReadonlyArray<{
      docId: string;
      payload: Record<string, unknown>;
      merge: boolean;
    }>,
  ): Promise<void>;
}

export interface TaxonomyMigration285Result {
  dry_run: boolean;
  executed_at: string;
  existing_docs_before: number;
  active_docs_before: number;
  deactivated_count: number;
  deactivated_keys: string[];
  updated_in_place_count: number;
  updated_in_place_keys: string[];
  created_count: number;
  created_keys: string[];
  verified_existing_active_count: number;
  verified_existing_active_keys: string[];
  non_quotable_auxiliary_count: number;
  non_quotable_auxiliary_keys: string[];
  cleaned_store_category_paths_count: number;
  cleaned_store_category_paths: Array<{
    product_type_key: string;
    network: string;
    removed_paths: string[];
    preserved_manual_override: boolean;
  }>;
  total_writes: number;
  active_docs_after: number;
  new_nodes_declared: number;
  explicit_active_normalized_count?: number;
  explicit_active_normalized_keys?: string[];
}

export interface TaxonomyActiveFlagSanitizationResult {
  dry_run: boolean;
  executed_at: string;
  total_docs: number;
  explicit_true_before: number;
  explicit_false_before: number;
  missing_active_before: number;
  normalized_count: number;
  normalized_keys: string[];
  active_true_after: number;
  active_false_after: number;
}

/**
 * Limpeza cirúrgica e idempotente de caminhos contaminados em `product_taxonomy.mapped_store_categories`
 * (Camada 2), escopada por rede e preservando `manual_override` e demais campos curados manualmente.
 */
export const TAXONOMY_CONTAMINATED_STORE_CATEGORY_CLEANUPS: ReadonlyArray<TaxonomyStoreCategoryCleanupSpec> = [
  {
    product_type_key: 'geleias_e_doces_pastosos__geleia',
    remove_by_network: {
      mambo: [
        'Confeitaria e Sobremesa > Doces e Compotas',
        'Doces e Chocolates > Doces',
      ],
    },
  },
  {
    product_type_key: 'alimentos_pet__racao_caes',
    remove_by_network: {
      mambo: [
        'Petshop > Cães > Ração Úmida para Cães',
      ],
    },
  },
  {
    product_type_key: 'biscoitos_e_snacks__amendoim_e_castanhas',
    remove_by_network: {
      stmarche: [
        'Creme de Avelã, Amendoim e Outros',
      ],
    },
  },
];

function normalizePathKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s*>\s*/g, ' > ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeNetworkKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function removeStorePathsFromMappedCategories(
  rawMapped: unknown,
  pathsToRemove: ReadonlyArray<string>,
  pathsToRemoveByNetwork?: Readonly<Record<string, ReadonlyArray<string>>>,
): {
  next: Record<string, string[]>;
  removedByNetwork: Record<string, string[]>;
} | undefined {
  if (!rawMapped || typeof rawMapped !== 'object' || Array.isArray(rawMapped)) {
    return undefined;
  }
  const globalRemoveSet = new Set(pathsToRemove.map(normalizePathKey));
  const perNetworkRemoveMap = new Map<string, Set<string>>();
  if (pathsToRemoveByNetwork) {
    for (const [net, netPaths] of Object.entries(pathsToRemoveByNetwork)) {
      const normNet = normalizeNetworkKey(net);
      if (!normNet) continue;
      const set = perNetworkRemoveMap.get(normNet) ?? new Set<string>();
      for (const p of netPaths) {
        const normPath = normalizePathKey(p);
        if (normPath) set.add(normPath);
      }
      perNetworkRemoveMap.set(normNet, set);
    }
  }

  const next: Record<string, string[]> = {};
  const removedByNetwork: Record<string, string[]> = {};
  let changed = false;

  for (const [network, rawPaths] of Object.entries(rawMapped as Record<string, unknown>)) {
    if (!Array.isArray(rawPaths)) continue;
    const normNet = normalizeNetworkKey(network);
    const netRemoveSet = perNetworkRemoveMap.get(normNet);
    const filtered: string[] = [];
    const removedForNet: string[] = [];
    for (const p of rawPaths) {
      if (typeof p !== 'string') continue;
      const normP = normalizePathKey(p);
      if (globalRemoveSet.has(normP) || (netRemoveSet && netRemoveSet.has(normP))) {
        changed = true;
        removedForNet.push(p);
        continue;
      }
      filtered.push(p);
    }
    next[network] = filtered;
    if (removedForNet.length > 0) {
      removedByNetwork[network] = removedForNet;
    }
  }

  return changed ? { next, removedByNetwork } : undefined;
}

export class FirestoreTaxonomyMigration285Store implements TaxonomyMigration285Store {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listAllTaxonomyDocs(): Promise<TaxonomyMigrationDocRecord[]> {
    const snap = await this.db.collection(PRODUCT_TAXONOMY_COLLECTION).get();
    return snap.docs.map((doc) => ({
      id: doc.id,
      data: (doc.data() ?? {}) as Record<string, unknown>,
    }));
  }

  async applyWrites(
    writes: ReadonlyArray<{
      docId: string;
      payload: Record<string, unknown>;
      merge: boolean;
    }>,
  ): Promise<void> {
    const CHUNK = 400;
    for (let i = 0; i < writes.length; i += CHUNK) {
      const slice = writes.slice(i, i + CHUNK);
      const batch = this.db.batch();
      for (const op of slice) {
        const ref = this.db.collection(PRODUCT_TAXONOMY_COLLECTION).doc(op.docId);
        batch.set(ref, op.payload, { merge: op.merge });
      }
      await batch.commit();
    }
  }
}

export class InMemoryTaxonomyMigration285Store implements TaxonomyMigration285Store {
  public readonly docs = new Map<string, Record<string, unknown>>();

  constructor(initialDocs?: ReadonlyArray<TaxonomyMigrationDocRecord>) {
    if (initialDocs) {
      for (const item of initialDocs) {
        this.docs.set(item.id, { ...item.data });
      }
    }
  }

  async listAllTaxonomyDocs(): Promise<TaxonomyMigrationDocRecord[]> {
    return Array.from(this.docs.entries()).map(([id, data]) => ({ id, data: { ...data } }));
  }

  async applyWrites(
    writes: ReadonlyArray<{
      docId: string;
      payload: Record<string, unknown>;
      merge: boolean;
    }>,
  ): Promise<void> {
    for (const op of writes) {
      const prev = op.merge ? (this.docs.get(op.docId) ?? {}) : {};
      this.docs.set(op.docId, { ...prev, ...op.payload });
    }
  }
}

/**
 * Saneia explicitamente o campo booleano `active: true | false` em todos os documentos de
 * `product_taxonomy` que ainda não tenham `typeof active === 'boolean'`, garantindo consistência
 * para consultas indexadas (`where('active', '==', true)`) sem alterar documentos já definidos.
 */
export async function sanitizeTaxonomyActiveBooleanFlags(
  options?: { dryRun?: boolean; nowIso?: string },
  deps?: { store?: TaxonomyMigration285Store },
): Promise<TaxonomyActiveFlagSanitizationResult> {
  const dryRun = options?.dryRun ?? true;
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const store = deps?.store ?? new FirestoreTaxonomyMigration285Store();

  const existingDocs = await store.listAllTaxonomyDocs();
  let explicitTrueBefore = 0;
  let explicitFalseBefore = 0;
  let missingActiveBefore = 0;
  let activeTrueAfter = 0;
  let activeFalseAfter = 0;

  const writes: Array<{ docId: string; payload: Record<string, unknown>; merge: boolean }> = [];
  const normalizedKeys: string[] = [];

  for (const doc of existingDocs) {
    const key =
      typeof doc.data.product_type_key === 'string' && doc.data.product_type_key.trim()
        ? doc.data.product_type_key.trim().toLowerCase()
        : doc.id.trim().toLowerCase();

    if (doc.data.active === true) {
      explicitTrueBefore += 1;
      activeTrueAfter += 1;
      continue;
    }
    if (doc.data.active === false) {
      explicitFalseBefore += 1;
      activeFalseAfter += 1;
      continue;
    }

    missingActiveBefore += 1;
    const explicitActive = !TAXONOMY_285_DEACTIVATED_KEY_SET.has(key);
    if (explicitActive) {
      activeTrueAfter += 1;
    } else {
      activeFalseAfter += 1;
    }

    writes.push({
      docId: doc.id,
      merge: true,
      payload: {
        active: explicitActive,
        updated_at: nowIso,
      },
    });
    normalizedKeys.push(key);
  }

  if (!dryRun && writes.length > 0) {
    await store.applyWrites(writes);
  }

  return {
    dry_run: dryRun,
    executed_at: nowIso,
    total_docs: existingDocs.length,
    explicit_true_before: explicitTrueBefore,
    explicit_false_before: explicitFalseBefore,
    missing_active_before: missingActiveBefore,
    normalized_count: writes.length,
    normalized_keys: normalizedKeys,
    active_true_after: activeTrueAfter,
    active_false_after: activeFalseAfter,
  };
}

export async function runTaxonomyMigration285(
  options?: { dryRun?: boolean; nowIso?: string },
  deps?: { store?: TaxonomyMigration285Store },
): Promise<TaxonomyMigration285Result> {
  const dryRun = options?.dryRun ?? true;
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const store = deps?.store ?? new FirestoreTaxonomyMigration285Store();

  const existingDocs = await store.listAllTaxonomyDocs();
  const byKey = new Map<string, TaxonomyMigrationDocRecord>();
  for (const doc of existingDocs) {
    const key =
      typeof doc.data.product_type_key === 'string' && doc.data.product_type_key.trim()
        ? doc.data.product_type_key.trim().toLowerCase()
        : doc.id.trim().toLowerCase();
    byKey.set(key, doc);
  }

  const activeBeforeSet = new Set<string>();
  for (const [key, doc] of byKey.entries()) {
    if (doc.data.active !== false) {
      activeBeforeSet.add(key);
    }
  }
  const activeAfterSet = new Set<string>(activeBeforeSet);

  const writes: Array<{ docId: string; payload: Record<string, unknown>; merge: boolean }> = [];
  const deactivatedKeys: string[] = [];
  const updatedInPlaceKeys: string[] = [];
  const createdKeys: string[] = [];
  const verifiedExistingActiveKeys: string[] = [];

  // 1. Desativações (`active: false`, sem deletar)
  for (const spec of TAXONOMY_285_DEACTIVATIONS) {
    const existing = byKey.get(spec.product_type_key);
    const docId = existing?.id ?? spec.product_type_key;
    activeAfterSet.delete(spec.product_type_key);
    if (!existing || existing.data.active !== false) {
      writes.push({
        docId,
        merge: true,
        payload: {
          product_type_key: spec.product_type_key,
          active: false,
          deactivated_at: nowIso,
          deactivation_reason: spec.reason,
          replaced_by_keys: [...spec.replaced_by_keys],
          updated_at: nowIso,
          migration_version: 'taxonomy_285_v1',
        },
      });
      deactivatedKeys.push(spec.product_type_key);
    }
  }

  // 2. Correções in-place (preservando product_type_key)
  for (const spec of TAXONOMY_285_IN_PLACE_UPDATES) {
    const existing = byKey.get(spec.product_type_key);
    if (!existing) continue;
    const payload: Record<string, unknown> = {
      product_type_key: spec.product_type_key,
      active: true,
      updated_at: nowIso,
      migration_version: 'taxonomy_285_v1',
    };
    if (spec.produto_generico) payload.produto_generico = spec.produto_generico;
    if (spec.product_type_label) payload.product_type_label = spec.product_type_label;
    if (spec.culinary_form_class) payload.culinary_form_class = spec.culinary_form_class;
    if (spec.allowed_measure_families) {
      payload.allowed_measure_families = [...spec.allowed_measure_families];
    }
    if (spec.search_aliases) {
      payload.search_aliases = [...spec.search_aliases];
    }
    if (spec.negative_keywords) {
      payload.negative_keywords = [...spec.negative_keywords];
    }
    if (
      (spec.remove_store_category_paths && spec.remove_store_category_paths.length > 0) ||
      spec.remove_store_category_paths_by_network
    ) {
      const cleaned = removeStorePathsFromMappedCategories(
        existing.data.mapped_store_categories,
        spec.remove_store_category_paths ?? [],
        spec.remove_store_category_paths_by_network,
      );
      if (cleaned) {
        payload.mapped_store_categories = cleaned.next;
      }
    }

    writes.push({
      docId: existing.id,
      merge: true,
      payload,
    });
    updatedInPlaceKeys.push(spec.product_type_key);
    activeAfterSet.add(spec.product_type_key);
  }

  // 3. Criação/upsert declarativo dos +82 novos nós canônicos
  for (const node of TAXONOMY_285_NEW_NODES) {
    const existing = byKey.get(node.product_type_key);
    const docId = existing?.id ?? node.product_type_key;
    writes.push({
      docId,
      merge: true,
      payload: {
        product_type_key: node.product_type_key,
        categoria_macro: node.categoria_macro,
        subcategoria: node.subcategoria,
        produto_generico: node.produto_generico,
        product_type_label: node.product_type_label,
        onde_guardamos_efetivo: node.onde_guardamos_efetivo,
        culinary_form_class: node.culinary_form_class,
        allowed_measure_families: [...node.allowed_measure_families],
        search_aliases: [...node.search_aliases],
        negative_keywords: [...node.negative_keywords],
        dimensional_profile: { ...node.dimensional_profile },
        active: true,
        updated_at: nowIso,
        created_at:
          typeof existing?.data.created_at === 'string' && existing.data.created_at
            ? existing.data.created_at
            : nowIso,
        migration_version: 'taxonomy_285_v1',
      },
    });
    createdKeys.push(node.product_type_key);
    activeAfterSet.add(node.product_type_key);
  }

  // 4. Garantia idempotente de nós existentes obrigatórios (ex.: alimentos_pet__racao_caes)
  for (const node of VERIFIED_EXISTING_ACTIVE_NODES) {
    const existing = byKey.get(node.product_type_key);
    const needsUpsert = !existing || existing.data.active === false;
    activeAfterSet.add(node.product_type_key);
    if (needsUpsert) {
      writes.push({
        docId: existing?.id ?? node.product_type_key,
        merge: true,
        payload: {
          product_type_key: node.product_type_key,
          categoria_macro: node.categoria_macro,
          subcategoria: node.subcategoria,
          produto_generico: node.produto_generico,
          product_type_label: node.product_type_label,
          onde_guardamos_efetivo: node.onde_guardamos_efetivo,
          culinary_form_class: node.culinary_form_class,
          allowed_measure_families: [...node.allowed_measure_families],
          search_aliases: [...node.search_aliases],
          negative_keywords: [...node.negative_keywords],
          dimensional_profile: { ...node.dimensional_profile },
          active: true,
          updated_at: nowIso,
          created_at:
            typeof existing?.data.created_at === 'string' && existing.data.created_at
              ? existing.data.created_at
              : nowIso,
          migration_version: 'taxonomy_285_v1',
        },
      });
    }
    verifiedExistingActiveKeys.push(node.product_type_key);
  }

  // 5. Nós auxiliares não-cotáveis / não-recorrentes (ex.: utilidades_domesticas__bazar_nao_recorrente)
  const nonQuotableAuxiliaryKeys: string[] = [];
  for (const node of TAXONOMY_NON_QUOTABLE_AUXILIARY_NODES) {
    const existing = byKey.get(node.product_type_key);
    writes.push({
      docId: existing?.id ?? node.product_type_key,
      merge: true,
      payload: {
        product_type_key: node.product_type_key,
        categoria_macro: node.categoria_macro,
        subcategoria: node.subcategoria,
        produto_generico: node.produto_generico,
        product_type_label: node.product_type_label,
        onde_guardamos_efetivo: node.onde_guardamos_efetivo,
        culinary_form_class: node.culinary_form_class,
        allowed_measure_families: [...node.allowed_measure_families],
        search_aliases: [...node.search_aliases],
        negative_keywords: [...node.negative_keywords],
        dimensional_profile: { ...node.dimensional_profile },
        active: true,
        quotable: false,
        non_recurring: true,
        basal_config: { ...node.basal_config },
        updated_at: nowIso,
        created_at:
          typeof existing?.data.created_at === 'string' && existing.data.created_at
            ? existing.data.created_at
            : nowIso,
        migration_version: 'taxonomy_285_v2',
      },
    });
    nonQuotableAuxiliaryKeys.push(node.product_type_key);
    activeAfterSet.add(node.product_type_key);
  }

  // 6. Limpeza cirúrgica de caminhos contaminados em `mapped_store_categories` (Camada 2),
  // escopada por rede e preservando `manual_override` e todos os demais campos do documento.
  const cleanedStoreCategoryPaths: Array<{
    product_type_key: string;
    network: string;
    removed_paths: string[];
    preserved_manual_override: boolean;
  }> = [];

  for (const spec of TAXONOMY_CONTAMINATED_STORE_CATEGORY_CLEANUPS) {
    const existing = byKey.get(spec.product_type_key);
    if (!existing) continue;
    const cleaned = removeStorePathsFromMappedCategories(
      existing.data.mapped_store_categories,
      [],
      spec.remove_by_network,
    );
    if (!cleaned) continue;

    const preservedManualOverride = existing.data.manual_override === true;
    writes.push({
      docId: existing.id,
      merge: true,
      payload: {
        mapped_store_categories: cleaned.next,
        updated_at: nowIso,
      },
    });
    for (const [network, removedPaths] of Object.entries(cleaned.removedByNetwork)) {
      cleanedStoreCategoryPaths.push({
        product_type_key: spec.product_type_key,
        network,
        removed_paths: removedPaths,
        preserved_manual_override: preservedManualOverride,
      });
    }
  }

  // 7. Saneamento explícito de `active: true | false` em documentos legados sem o booleano gravado
  const scheduledDocIdsWithActive = new Set<string>(
    writes.filter((op) => typeof op.payload.active === 'boolean').map((op) => op.docId),
  );
  const explicitActiveNormalizedKeys: string[] = [];
  for (const doc of existingDocs) {
    if (typeof doc.data.active === 'boolean') continue;
    if (scheduledDocIdsWithActive.has(doc.id)) continue;
    const key =
      typeof doc.data.product_type_key === 'string' && doc.data.product_type_key.trim()
        ? doc.data.product_type_key.trim().toLowerCase()
        : doc.id.trim().toLowerCase();
    const explicitActive = !TAXONOMY_285_DEACTIVATED_KEY_SET.has(key);
    writes.push({
      docId: doc.id,
      merge: true,
      payload: {
        active: explicitActive,
        updated_at: nowIso,
      },
    });
    explicitActiveNormalizedKeys.push(key);
    if (explicitActive) {
      activeAfterSet.add(key);
    } else {
      activeAfterSet.delete(key);
    }
  }

  if (!dryRun && writes.length > 0) {
    await store.applyWrites(writes);
  }

  const cleanedStoreCategoryPathsCount = cleanedStoreCategoryPaths.reduce(
    (sum, item) => sum + item.removed_paths.length,
    0,
  );

  return {
    dry_run: dryRun,
    executed_at: nowIso,
    existing_docs_before: existingDocs.length,
    active_docs_before: activeBeforeSet.size,
    deactivated_count: deactivatedKeys.length,
    deactivated_keys: deactivatedKeys,
    updated_in_place_count: updatedInPlaceKeys.length,
    updated_in_place_keys: updatedInPlaceKeys,
    created_count: createdKeys.length,
    created_keys: createdKeys,
    verified_existing_active_count: verifiedExistingActiveKeys.length,
    verified_existing_active_keys: verifiedExistingActiveKeys,
    non_quotable_auxiliary_count: nonQuotableAuxiliaryKeys.length,
    non_quotable_auxiliary_keys: nonQuotableAuxiliaryKeys,
    cleaned_store_category_paths_count: cleanedStoreCategoryPathsCount,
    cleaned_store_category_paths: cleanedStoreCategoryPaths,
    total_writes: writes.length,
    active_docs_after: activeAfterSet.size,
    new_nodes_declared: TAXONOMY_285_NEW_NODES.length,
    explicit_active_normalized_count: explicitActiveNormalizedKeys.length,
    explicit_active_normalized_keys: explicitActiveNormalizedKeys,
  };
}
