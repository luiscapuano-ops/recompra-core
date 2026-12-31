/**
 * Contratos base da Etapa 2A do recompra-core.
 * Hierarquia taxonômica de 5 níveis, cômodos físicos, curadoria soberana,
 * unidades/embalagens e itens de cupom fiscal.
 */

export type CategoriaMacro =
  | 'Frios e laticínios'
  | 'Despensa e mercearia'
  | 'Bebidas'
  | 'Hortifrúti'
  | 'Padaria e café da manhã'
  | 'Carnes, aves e pescados'
  | 'Congelados e pratos prontos'
  | 'Limpeza e lavanderia'
  | 'Higiene e beleza'
  | 'Pet'
  | 'Casa e utilidades';

export type CategoriaMacroOrPending = CategoriaMacro | '';

export type CanonicalStorageLocation =
  | 'Geladeira'
  | 'Freezer'
  | 'Despensa/Armário'
  | 'Bancada/Fruteira'
  | 'Área de serviço'
  | 'Banheiro'
  | 'Outro';

export type OndeGuardamosEfetivo =
  | 'Despensa'
  | 'Despensa/Armário'
  | 'Geladeira'
  | 'Freezer'
  | 'Fruteira'
  | 'Bancada/Fruteira'
  | 'Área de Serviço'
  | 'Área de serviço'
  | 'Banheiro'
  | 'Armário da Cozinha'
  | 'Adega / Bar'
  | 'Espaço Pet'
  | 'Outro';

export type OndeGuardamosOrPending = OndeGuardamosEfetivo | '';

export type MeasurementDimension = 'mass' | 'volume' | 'unit';

export type ProteinGroup = 'bovino' | 'suino' | 'ave' | 'pescado' | 'embutido';

export type MeasureUnit = 'UN' | 'KG' | 'GR' | 'L' | 'ML';

export type BaseMeasureUnit = 'UN' | 'GR' | 'ML';

export interface MultipackInfo {
  is_multipack: boolean;
  pack_quantity: number;
  unit_measure?: MeasureUnit;
  unit_volume_or_weight?: number;
  total_normalized_quantity?: number;
  base_unit?: BaseMeasureUnit;
}

export interface PackagingInfo {
  unidade: MeasureUnit;
  quantidade: number;
  peso_ou_volume_unitario?: number;
  multipack: MultipackInfo;
}

/**
 * Nível 5 da hierarquia: identificação específica do item comercial.
 */
export interface SkuEanIdentifier {
  sku?: string;
  ean?: string;
  gtin?: string;
  codigo_loja?: string;
}

/**
 * Hierarquia taxonômica completa de 5 níveis:
 * 1. categoria_macro (11 categorias oficiais do Mobile; vazio '' apenas quando pendente de curadoria)
 * 2. subcategoria
 * 3. produto_generico (1–3 palavras limpas)
 * 4. product_type_key (`subcategoria_slug__produto_generico_slug`) / product_type_label
 * 5. sku_ean (SKU / EAN / GTIN)
 */
export interface ProductTaxonomy {
  categoria_macro: CategoriaMacroOrPending;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  sku_ean: SkuEanIdentifier;
  onde_guardamos_efetivo: OndeGuardamosOrPending;
  manual_override: boolean;
}

/**
 * Dados de curadoria soberana definidos manualmente pelo usuário/curador.
 * Quando `manual_override` é verdadeiro, esta definição tem precedência absoluta
 * e exige uma das 11 categorias macro oficiais (jamais 'Outros' ou vazio).
 */
export interface ManualOverrideInput {
  manual_override: true;
  categoria_macro: CategoriaMacro;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  onde_guardamos_efetivo: OndeGuardamosEfetivo;
  sku_ean?: SkuEanIdentifier;
  locked_at?: string;
  locked_by?: string;
  reason?: string;
}

/**
 * Item bruto extraído de um cupom fiscal (NFC-e / SAT CF-e / SEFAZ-SP).
 */
export interface ReceiptItemInput {
  descricao_raw: string;
  codigo_loja?: string;
  sku?: string;
  ean?: string;
  gtin?: string;
  ncm?: string;
  unidade_raw?: string;
  quantidade?: number;
  valor_unitario?: number;
  valor_total?: number;
  cnpj_emissor?: string;
  store_id?: string;
  data_emissao?: string;
}

/**
 * Resultado puro da higienização e normalização de um item de cupom fiscal.
 */
export interface SanitizedIngestionResult {
  descricao_original: string;
  descricao_higienizada: string;
  descricao_normalizada_salva: string;
  descricao_planilha_segura: string;
  chave_compacta_descricao: string;
  chave_store_scoped: string;
  embalagem: PackagingInfo;
  abreviacoes_expandidas: string[];
  descartado_como_ruido: boolean;
}

/**
 * Referência externa de catálogo, GTIN, GPC ou vínculo histórico anterior.
 */
export interface CatalogTaxonomyReference {
  source?: 'gtin' | 'gpc' | 'catalog' | 'legacy';
  gtin?: string;
  ean?: string;
  sku?: string;
  gpc_code?: string;
  gpc_label?: string;
  ncm_code?: string;
  ncm_description?: string;
  categoria_macro?: CategoriaMacro | string;
  subcategoria?: string;
  produto_generico?: string;
  product_type_key?: string;
  product_type_label?: string;
  onde_guardamos_efetivo?: OndeGuardamosEfetivo;
}

export type TaxonomyResolutionSource =
  | 'manual_override'
  | 'catalog_gtin_gpc'
  | 'semantic_core'
  | 'curation_fallback';

export interface TaxonomyResolutionInput {
  item: ReceiptItemInput;
  ingestion?: SanitizedIngestionResult;
  manual_override?: ManualOverrideInput | null;
  catalog_reference?: CatalogTaxonomyReference | null;
}

export interface TaxonomyResolutionResult {
  taxonomy: ProductTaxonomy;
  source: TaxonomyResolutionSource;
  confidence: number;
  blocked_cross_links: string[];
  needs_curation: boolean;
  notes: string[];
  measurement_dimension?: MeasurementDimension;
  protein_group?: ProteinGroup | null;
  canonical_storage_location?: CanonicalStorageLocation | '';
  semantic_nucleus?: string;
  curation_suggestion?: string | null;
}

export type UrgencyStatus = 'buy_now' | 'soon' | 'not_needed' | 'inactive';

export type ManualFeedback = 'quero_comprar' | 'ainda_tenho' | 'acabou_antes' | 'agora_nao';

export interface ItemPreference {
  id?: string;
  product_type_key?: string | null;
  display_name?: string | null;
  categoria_macro?: CategoriaMacro | string;
  onde_guardamos_efetivo?: OndeGuardamosEfetivo | string;
  days_until_next?: number | null;
  has_subsequent_purchase?: boolean;
  manual_feedback?: ManualFeedback;
  active?: boolean;
}

export interface CleanItemPreference extends ItemPreference {
  product_type_key: string;
  display_name: string;
}
