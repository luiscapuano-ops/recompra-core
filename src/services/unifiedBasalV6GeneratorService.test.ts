import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  evaluateBasalNodeEligibility,
  parseHouseholdBasalProfile,
  planBasalV6MetricsForUser,
} from './householdBasalProfileService.ts';
import {
  computeElasticRoomQuotasV6,
  generateCanonicalBasalV6ForProfile,
  MIN_BASAL_RELEVANCE_SCORE,
  type ActiveTaxonomyBasalNode,
} from './unifiedBasalV6GeneratorService.ts';
import {
  CANONICAL_BASAL_V6_SPECIAL_TAXONOMY_NODES,
  CANONICAL_BASAL_V6_SPECIAL_TAXONOMY_NODES_BY_KEY,
} from '../engines/canonicalTaxonomy.ts';
import {
  sanitizeBasalV6TaxonomyNodes,
  seedBasalV6SpecialTaxonomyNodes,
  type ProductTaxonomyNodeDoc,
  type ProductTaxonomyStore,
} from './taxonomyCommercialEnricher.ts';
import { isValidCanonicalProductTypeKey, OFFICIAL_STORAGE_LOCATIONS } from '../engines/taxonomy.ts';
import { executeRecalculateUser, InMemoryRecalculateUserStore } from '../functions/recalculateUser.ts';

class InMemoryProductTaxonomyStore implements ProductTaxonomyStore {
  readonly nodes = new Map<string, Record<string, unknown>>();

  async listTaxonomyNodes(): Promise<ProductTaxonomyNodeDoc[]> {
    return Array.from(this.nodes.entries()).map(([id, data]) => ({
      id,
      ...(structuredClone(data) as Omit<ProductTaxonomyNodeDoc, 'id'>),
    }));
  }

  async getTaxonomyNode(id: string): Promise<ProductTaxonomyNodeDoc | null> {
    const found = this.nodes.get(id);
    if (!found) return null;
    return {
      id,
      ...(structuredClone(found) as Omit<ProductTaxonomyNodeDoc, 'id'>),
    };
  }

  async saveTaxonomyNode(id: string, data: Record<string, unknown>): Promise<void> {
    const existing = this.nodes.get(id) ?? {};
    this.nodes.set(id, {
      ...existing,
      ...structuredClone(data),
      id,
    });
  }

  async listCatalogSummary(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return [];
  }
}

function buildRichActiveTaxonomyNodes(): ActiveTaxonomyBasalNode[] {
  const nodes: ActiveTaxonomyBasalNode[] = [
    // Núcleo alimentar
    { product_type_key: 'graos_e_cereais__arroz_branco', produto_generico: 'Arroz Branco', product_type_label: 'Arroz Branco', categoria_macro: 'Despensa e mercearia', subcategoria: 'Grãos e Cereais', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 30 },
    { product_type_key: 'graos_e_cereais__arroz_integral', produto_generico: 'Arroz Integral', product_type_label: 'Arroz Integral', categoria_macro: 'Despensa e mercearia', subcategoria: 'Grãos e Cereais', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 30 },
    { product_type_key: 'graos_e_cereais__feijao', produto_generico: 'Feijão', product_type_label: 'Feijão', categoria_macro: 'Despensa e mercearia', subcategoria: 'Grãos e Cereais', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 30 },
    { product_type_key: 'oleos_e_azeites__azeite_de_oliva', produto_generico: 'Azeite de Oliva', product_type_label: 'Azeite de Oliva', categoria_macro: 'Despensa e mercearia', subcategoria: 'Óleos e Azeites', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 30 },
    { product_type_key: 'cafes_e_chas__cafe_em_po', produto_generico: 'Café em Pó', product_type_label: 'Café em Pó', categoria_macro: 'Despensa e mercearia', subcategoria: 'Cafés e Chás', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },
    { product_type_key: 'cafes_e_chas__cha', produto_generico: 'Chá', product_type_label: 'Chá', categoria_macro: 'Despensa e mercearia', subcategoria: 'Cafés e Chás', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 30 },
    { product_type_key: 'acucares_e_adocantes__acucar', produto_generico: 'Açúcar', product_type_label: 'Açúcar', categoria_macro: 'Despensa e mercearia', subcategoria: 'Açúcares e Adoçantes', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 30 },
    { product_type_key: 'acucares_e_adocantes__adocante', produto_generico: 'Adoçante', product_type_label: 'Adoçante', categoria_macro: 'Despensa e mercearia', subcategoria: 'Açúcares e Adoçantes', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 45 },
    { product_type_key: 'paes__pao_de_forma_tradicional', produto_generico: 'Pão de Forma Tradicional', product_type_label: 'Pão de Forma Tradicional', categoria_macro: 'Padaria e café da manhã', subcategoria: 'Pães', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 7 },
    { product_type_key: 'paes__pao_de_forma_integral', produto_generico: 'Pão de Forma Integral', product_type_label: 'Pão de Forma Integral', categoria_macro: 'Padaria e café da manhã', subcategoria: 'Pães', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 7 },
    { product_type_key: 'paes__pao_de_forma_sem_gluten', produto_generico: 'Pão de Forma Sem Glúten', product_type_label: 'Pão de Forma Sem Glúten', categoria_macro: 'Padaria e café da manhã', subcategoria: 'Pães', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 7 },
    { product_type_key: 'paes__bisnaguinha', produto_generico: 'Bisnaguinha', product_type_label: 'Bisnaguinha', categoria_macro: 'Padaria e café da manhã', subcategoria: 'Pães', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 7 },
    { product_type_key: 'massas__macarrao_com_ovos', produto_generico: 'Macarrão com Ovos', product_type_label: 'Macarrão com Ovos', categoria_macro: 'Despensa e mercearia', subcategoria: 'Massas', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },
    { product_type_key: 'massas__macarrao_sem_gluten', produto_generico: 'Macarrão Sem Glúten', product_type_label: 'Macarrão Sem Glúten', categoria_macro: 'Despensa e mercearia', subcategoria: 'Massas', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },
    { product_type_key: 'farinhas_e_massas_secas__tapioca', produto_generico: 'Tapioca', product_type_label: 'Tapioca', categoria_macro: 'Despensa e mercearia', subcategoria: 'Farinhas e Massas Secas', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },
    { product_type_key: 'biscoitos_e_snacks__biscoito_de_arroz', produto_generico: 'Biscoito de Arroz', product_type_label: 'Biscoito de Arroz', categoria_macro: 'Despensa e mercearia', subcategoria: 'Biscoitos e Snacks', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },
    { product_type_key: 'biscoitos_e_snacks__biscoito_doce', produto_generico: 'Biscoito Doce', product_type_label: 'Biscoito Doce', categoria_macro: 'Despensa e mercearia', subcategoria: 'Biscoitos e Snacks', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },
    { product_type_key: 'biscoitos_e_snacks__salgadinho', produto_generico: 'Salgadinho', product_type_label: 'Salgadinho', categoria_macro: 'Despensa e mercearia', subcategoria: 'Biscoitos e Snacks', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },
    { product_type_key: 'chocolates_e_doces__chocolate', produto_generico: 'Chocolate', product_type_label: 'Chocolate', categoria_macro: 'Despensa e mercearia', subcategoria: 'Chocolates e Doces', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },
    { product_type_key: 'molhos_e_temperos__molho_de_tomate', produto_generico: 'Molho de Tomate', product_type_label: 'Molho de Tomate', categoria_macro: 'Despensa e mercearia', subcategoria: 'Molhos e Temperos', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },

    // Laticínios, Proteínas e Alternativas
    { product_type_key: 'leites__leite_integral', produto_generico: 'Leite Integral', product_type_label: 'Leite Integral', categoria_macro: 'Frios e laticínios', subcategoria: 'Leites', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'leites__leite_desnatado', produto_generico: 'Leite Desnatado', product_type_label: 'Leite Desnatado', categoria_macro: 'Frios e laticínios', subcategoria: 'Leites', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'laticinios__leite_fermentado', produto_generico: 'Leite Fermentado', product_type_label: 'Leite Fermentado', categoria_macro: 'Frios e laticínios', subcategoria: 'Laticínios', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'bebidas_vegetais__bebida_vegetal', produto_generico: 'Bebida Vegetal', product_type_label: 'Bebida Vegetal', categoria_macro: 'Bebidas', subcategoria: 'Bebidas Vegetais', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'iogurtes__iogurte', produto_generico: 'Iogurte', product_type_label: 'Iogurte', categoria_macro: 'Frios e laticínios', subcategoria: 'Iogurtes', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'queijos__queijo_mussarela', produto_generico: 'Queijo Mussarela', product_type_label: 'Queijo Mussarela', categoria_macro: 'Frios e laticínios', subcategoria: 'Queijos', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'manteigas_e_margarinas__manteiga', produto_generico: 'Manteiga', product_type_label: 'Manteiga', categoria_macro: 'Frios e laticínios', subcategoria: 'Manteigas e Margarinas', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 14 },
    { product_type_key: 'frios_embutidos_e_pates__presunto', produto_generico: 'Presunto', product_type_label: 'Presunto', categoria_macro: 'Frios e laticínios', subcategoria: 'Frios, Embutidos e Patês', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'frios_embutidos_e_pates__homus', produto_generico: 'Homus', product_type_label: 'Homus', categoria_macro: 'Frios e laticínios', subcategoria: 'Frios, Embutidos e Patês', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 10 },
    { product_type_key: 'ovos__ovo_branco', produto_generico: 'Ovo Branco', product_type_label: 'Ovo Branco', categoria_macro: 'Hortifrúti', subcategoria: 'Ovos', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'aves__peito_file_frango', produto_generico: 'Peito / Filé de Frango', product_type_label: 'Peito / Filé de Frango', categoria_macro: 'Carnes, aves e peixes', subcategoria: 'Aves', onde_guardamos_efetivo: 'Freezer', default_basal_days: 14 },
    { product_type_key: 'carnes_bovinas__carne_moida', produto_generico: 'Carne Moída', product_type_label: 'Carne Moída', categoria_macro: 'Carnes, aves e peixes', subcategoria: 'Carnes Bovinas', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'carnes_bovinas__hamburguer', produto_generico: 'Hambúrguer', product_type_label: 'Hambúrguer', categoria_macro: 'Carnes, aves e peixes', subcategoria: 'Carnes Bovinas', onde_guardamos_efetivo: 'Freezer', default_basal_days: 14 },
    { product_type_key: 'plant_based__proteina_vegetal_congelada', produto_generico: 'Proteína Vegetal Congelada', product_type_label: 'Proteína Vegetal Congelada', categoria_macro: 'Congelados', subcategoria: 'Plant Based', onde_guardamos_efetivo: 'Freezer', default_basal_days: 14 },
    { product_type_key: 'refeicoes_prontas_e_salgados__refeicao_pronta', produto_generico: 'Refeição Pronta', product_type_label: 'Refeição Pronta', categoria_macro: 'Congelados', subcategoria: 'Refeições Prontas e Salgados', onde_guardamos_efetivo: 'Freezer', default_basal_days: 14 },
    { product_type_key: 'refeicoes_prontas_e_salgados__pao_de_queijo', produto_generico: 'Pão de Queijo', product_type_label: 'Pão de Queijo', categoria_macro: 'Congelados', subcategoria: 'Refeições Prontas e Salgados', onde_guardamos_efetivo: 'Freezer', default_basal_days: 14 },
    { product_type_key: 'congelados__legumes_congelados', produto_generico: 'Legumes Congelados', product_type_label: 'Legumes Congelados', categoria_macro: 'Congelados', subcategoria: 'Congelados', onde_guardamos_efetivo: 'Freezer', default_basal_days: 14 },

    // Bebidas & Hortifrúti
    { product_type_key: 'refrigerantes__refrigerante', produto_generico: 'Refrigerante', product_type_label: 'Refrigerante', categoria_macro: 'Bebidas', subcategoria: 'Refrigerantes', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'sucos__suco_integral', produto_generico: 'Suco Integral', product_type_label: 'Suco Integral', categoria_macro: 'Bebidas', subcategoria: 'Sucos', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'sucos__suco_pronto', produto_generico: 'Suco Pronto', product_type_label: 'Suco Pronto', categoria_macro: 'Bebidas', subcategoria: 'Sucos', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 7 },
    { product_type_key: 'aguas__agua_de_coco', produto_generico: 'Água de Coco', product_type_label: 'Água de Coco', categoria_macro: 'Bebidas', subcategoria: 'Águas', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'cervejas__cerveja', produto_generico: 'Cerveja', product_type_label: 'Cerveja', categoria_macro: 'Bebidas', subcategoria: 'Cervejas', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'vinhos__vinho', produto_generico: 'Vinho', product_type_label: 'Vinho', categoria_macro: 'Bebidas', subcategoria: 'Vinhos', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },
    { product_type_key: 'frutas__banana_nanica', produto_generico: 'Banana Nanica', product_type_label: 'Banana Nanica', categoria_macro: 'Hortifrúti', subcategoria: 'Frutas', onde_guardamos_efetivo: 'Bancada/Fruteira', default_basal_days: 7 },
    { product_type_key: 'frutas__maca', produto_generico: 'Maçã', product_type_label: 'Maçã', categoria_macro: 'Hortifrúti', subcategoria: 'Frutas', onde_guardamos_efetivo: 'Bancada/Fruteira', default_basal_days: 7 },
    { product_type_key: 'frutas__limao', produto_generico: 'Limão', product_type_label: 'Limão', categoria_macro: 'Hortifrúti', subcategoria: 'Frutas', onde_guardamos_efetivo: 'Bancada/Fruteira', default_basal_days: 10 },
    { product_type_key: 'legumes_e_verduras__tomate', produto_generico: 'Tomate', product_type_label: 'Tomate', categoria_macro: 'Hortifrúti', subcategoria: 'Legumes e Verduras', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
    { product_type_key: 'legumes_e_verduras__cebola', produto_generico: 'Cebola', product_type_label: 'Cebola', categoria_macro: 'Hortifrúti', subcategoria: 'Legumes e Verduras', onde_guardamos_efetivo: 'Bancada/Fruteira', default_basal_days: 14 },
    { product_type_key: 'legumes_e_verduras__alho', produto_generico: 'Alho', product_type_label: 'Alho', categoria_macro: 'Hortifrúti', subcategoria: 'Legumes e Verduras', onde_guardamos_efetivo: 'Bancada/Fruteira', default_basal_days: 14 },

    // Limpeza, Higiene, Bebê & Pets
    { product_type_key: 'papeis_sanitarios__papel_higienico', produto_generico: 'Papel Higiênico', product_type_label: 'Papel Higiênico', categoria_macro: 'Higiene e beleza', subcategoria: 'Papéis Sanitários', onde_guardamos_efetivo: 'Banheiro', default_basal_days: 14 },
    { product_type_key: 'higiene__creme_dental', produto_generico: 'Creme Dental', product_type_label: 'Creme Dental', categoria_macro: 'Higiene e beleza', subcategoria: 'Higiene Bucal', onde_guardamos_efetivo: 'Banheiro', default_basal_days: 30 },
    { product_type_key: 'higiene__sabonete', produto_generico: 'Sabonete', product_type_label: 'Sabonete', categoria_macro: 'Higiene e beleza', subcategoria: 'Higiene Corporal', onde_guardamos_efetivo: 'Banheiro', default_basal_days: 21 },
    { product_type_key: 'lava_loucas__detergente_liquido', produto_generico: 'Detergente Líquido', product_type_label: 'Detergente Líquido', categoria_macro: 'Limpeza e lavanderia', subcategoria: 'Lava-louças', onde_guardamos_efetivo: 'Área de serviço', default_basal_days: 21 },
    { product_type_key: 'lavanderia__sabao_em_po', produto_generico: 'Sabão em Pó', product_type_label: 'Sabão em Pó', categoria_macro: 'Limpeza e lavanderia', subcategoria: 'Lavanderia', onde_guardamos_efetivo: 'Área de serviço', default_basal_days: 30 },
    { product_type_key: 'alvejantes_e_desinfetantes__agua_sanitaria', produto_generico: 'Água Sanitária', product_type_label: 'Água Sanitária', categoria_macro: 'Limpeza e lavanderia', subcategoria: 'Alvejantes e Desinfetantes', onde_guardamos_efetivo: 'Área de serviço', default_basal_days: 30 },
    { product_type_key: 'papeis_domesticos__papel_toalha', produto_generico: 'Papel Toalha', product_type_label: 'Papel Toalha', categoria_macro: 'Casa e utilidades', subcategoria: 'Papéis Domésticos', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },
    { product_type_key: 'lavanderia__amaciante', produto_generico: 'Amaciante', product_type_label: 'Amaciante', categoria_macro: 'Limpeza e lavanderia', subcategoria: 'Lavanderia', onde_guardamos_efetivo: 'Área de serviço', default_basal_days: 30 },
    { product_type_key: 'alvejantes_e_desinfetantes__desinfetante', produto_generico: 'Desinfetante', product_type_label: 'Desinfetante', categoria_macro: 'Limpeza e lavanderia', subcategoria: 'Alvejantes e Desinfetantes', onde_guardamos_efetivo: 'Área de serviço', default_basal_days: 21 },
    { product_type_key: 'alimentos_pet__racao_caes', produto_generico: 'Ração para Cães', product_type_label: 'Ração para Cães', categoria_macro: 'Pet shop', subcategoria: 'Alimentos Pet', onde_guardamos_efetivo: 'Área de serviço', default_basal_days: 21 },
    { product_type_key: 'higiene_pet__tapete_higienico', produto_generico: 'Tapete Higiênico', product_type_label: 'Tapete Higiênico', categoria_macro: 'Pet shop', subcategoria: 'Higiene Pet', onde_guardamos_efetivo: 'Área de serviço', default_basal_days: 21 },
    { product_type_key: 'alimentos_pet__racao_gatos', produto_generico: 'Ração para Gatos', product_type_label: 'Ração para Gatos', categoria_macro: 'Pet shop', subcategoria: 'Alimentos Pet', onde_guardamos_efetivo: 'Área de serviço', default_basal_days: 21 },
    { product_type_key: 'higiene_pet__areia_sanitaria', produto_generico: 'Areia Sanitária', product_type_label: 'Areia Sanitária', categoria_macro: 'Pet shop', subcategoria: 'Higiene Pet', onde_guardamos_efetivo: 'Área de serviço', default_basal_days: 14 },
    { product_type_key: 'cuidados_bebe__fralda_descartavel', produto_generico: 'Fralda Descartável', product_type_label: 'Fralda Descartável', categoria_macro: 'Bebês e infantil', subcategoria: 'Cuidados com o Bebê', onde_guardamos_efetivo: 'Banheiro', default_basal_days: 7 },
    { product_type_key: 'cuidados_bebe__lenco_umedecido', produto_generico: 'Lenço Umedecido', product_type_label: 'Lenço Umedecido', categoria_macro: 'Bebês e infantil', subcategoria: 'Cuidados com o Bebê', onde_guardamos_efetivo: 'Banheiro', default_basal_days: 14 },
  ];
  return nodes;
}

describe('Motor Basal V6 Unificado — Taxonomia Especial, Restrição Médica vs Estilo de Vida e Coexistência por Morador', () => {
  it('(1) semeia idempotentemente os 4 nós especiais faltantes na product_taxonomy com chaves válidas e cômodos oficiais', async () => {
    assert.equal(CANONICAL_BASAL_V6_SPECIAL_TAXONOMY_NODES.length, 4);
    for (const node of CANONICAL_BASAL_V6_SPECIAL_TAXONOMY_NODES) {
      assert.ok(isValidCanonicalProductTypeKey(node.product_type_key));
      assert.ok(OFFICIAL_STORAGE_LOCATIONS.includes(node.onde_guardamos_efetivo));
      assert.ok(CANONICAL_BASAL_V6_SPECIAL_TAXONOMY_NODES_BY_KEY.has(node.product_type_key));
    }

    const taxonomyStore = new InMemoryProductTaxonomyStore();

    const first = await seedBasalV6SpecialTaxonomyNodes({
      taxonomyStore,
      nowIso: '2026-12-15T00:00:00.000Z',
    });
    assert.equal(first.inserted_keys.length, 4);
    assert.equal(first.already_present_keys.length, 0);

    const second = await seedBasalV6SpecialTaxonomyNodes({
      taxonomyStore,
      nowIso: '2026-12-15T00:05:00.000Z',
    });
    assert.equal(second.inserted_keys.length, 0);
    assert.equal(second.already_present_keys.length, 4);
  });

  it('(2) Caso B — Coexistência Inteligente por Morador (1 de 4 celíaco): mantém pão/macarrão regulares proporcionais a 3 moradores e injeta sem glúten dedicado para 1 morador com doc_id sem colisão', async () => {
    const profile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultMen: 1,
        adultWomen: 1,
        children: 2,
        rotinaCozinha: 'Cozinho quase todo dia',
        medicalRestrictions: [{ code: 'strict_celiac_gluten', affectedCount: 1 }],
      },
    });
    assert.ok(profile);
    assert.equal(profile.summary.total_humans, 4);

    const generated = generateCanonicalBasalV6ForProfile({
      profile,
      activeTaxonomyNodes: buildRichActiveTaxonomyNodes(),
    });

    assert.equal(generated.coexistence_summary.has_partial_medical_coexistence, true);
    assert.equal(generated.coexistence_summary.partial_household_restrictions.length, 1);
    assert.equal(generated.coexistence_summary.partial_household_restrictions[0]?.code, 'strict_celiac_gluten');

    const regularBread = generated.basal_cart_items.find(
      (i) => i.product_type_key === 'paes__pao_de_forma_tradicional',
    );
    const celiacBread = generated.basal_cart_items.find(
      (i) => i.product_type_key === 'paes__pao_de_forma_sem_gluten',
    );
    const celiacPasta = generated.basal_cart_items.find(
      (i) => i.product_type_key === 'massas__macarrao_sem_gluten',
    );

    assert.ok(regularBread, 'Pão regular deve permanecer para os 3 moradores não celíacos');
    assert.equal(regularBread.member_scope, 'shared_regular');
    assert.equal(regularBread.affected_members_count, 3);
    assert.deepEqual(regularBread.strict_medical_tags, []);

    assert.ok(celiacBread, 'Pão sem glúten dedicado deve ser injetado para 1 morador');
    assert.equal(celiacBread.member_scope, 'dedicated_member');
    assert.equal(celiacBread.affected_members_count, 1);
    assert.deepEqual(celiacBread.strict_medical_tags, ['strict_celiac_gluten']);
    assert.ok(celiacBread.justificativa_perfil.includes('1 de 4'));

    assert.ok(celiacPasta, 'Macarrão sem glúten dedicado deve ser injetado para 1 morador');
    assert.equal(celiacPasta.member_scope, 'dedicated_member');
    assert.deepEqual(celiacPasta.strict_medical_tags, ['strict_celiac_gluten']);

    // Leite integral deve refletir multiplicador POF infantil (~1,5x)
    const wholeMilk = generated.basal_cart_items.find(
      (i) => i.product_type_key === 'leites__leite_integral',
    );
    assert.ok(wholeMilk);
    assert.ok(wholeMilk.dose >= 1.5);
  });

  it('(3) Caso B — Coexistência Diabético (1 de 4 moradores) com refrigerante=2: mantém refrigerante regular (docId base) e cria variante dedicada zero açúcar sem colisão no metricas_previsoes', async () => {
    const taxonomyNodes = buildRichActiveTaxonomyNodes();
    const profile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultMen: 2,
        adultWomen: 2,
        refrigerante: 2,
        docesSobremesas: 2,
        medicalRestrictions: [{ code: 'strict_diabetic', affectedCount: 1 }],
      },
    });
    assert.ok(profile);

    const generated = generateCanonicalBasalV6ForProfile({
      profile,
      activeTaxonomyNodes: taxonomyNodes,
    });

    const regularSoda = generated.basal_cart_items.find(
      (i) => i.product_type_key === 'refrigerantes__refrigerante' && i.member_scope === 'shared_regular',
    );
    const diabeticSoda = generated.basal_cart_items.find(
      (i) => i.product_type_key === 'refrigerantes__refrigerante' && i.member_scope === 'dedicated_member',
    );
    const sweetener = generated.basal_cart_items.find(
      (i) => i.product_type_key === 'acucares_e_adocantes__adocante',
    );

    assert.ok(regularSoda, 'Refrigerante regular deve continuar para 3 moradores');
    assert.ok(diabeticSoda, 'Refrigerante dedicado zero açúcar deve coexistir para 1 morador');
    assert.notEqual(regularSoda.doc_id, diabeticSoda.doc_id);
    assert.equal(diabeticSoda.doc_id, 'refrigerantes__refrigerante__member_strict_diabetic');
    assert.deepEqual(diabeticSoda.strict_medical_tags, ['strict_diabetic']);
    assert.ok(sweetener, 'Adoçante dedicado deve ser incluído');

    // Persiste em InMemoryRecalculateUserStore e confirma que executeRecalculateUser grava ambos sem colisão
    const store = new InMemoryRecalculateUserStore({
      productTaxonomy: taxonomyNodes.map((n) => ({ ...n, id: n.product_type_key, active: true })),
      householdProfilesByUser: {
        uid_coexist_diab: {
          onboardingVersion: 'v6',
          completedAt: '2026-12-15T10:00:00.000Z',
          answers: {
            shoppingFrequency: 'Toda semana',
            adultMen: 2,
            adultWomen: 2,
            refrigerante: 2,
            docesSobremesas: 2,
            medicalRestrictions: [{ code: 'strict_diabetic', affectedCount: 1 }],
          },
          basalCartItems: generated.basal_cart_items.map((item) => ({
            ...item,
            metric_doc_id: item.doc_id,
            adjustedCycleDays: item.estimated_cycle_days,
          })),
        },
      },
    });

    const summary = await executeRecalculateUser(
      { uid: 'uid_coexist_diab', reference_date: '2026-12-15T12:00:00.000Z' },
      store,
    );
    assert.equal(summary.ok, true);

    const writtenMetrics = store.metricsByUser.get('uid_coexist_diab');
    assert.ok(writtenMetrics);
    const regularMetric = writtenMetrics.get('refrigerantes__refrigerante');
    const dedicatedMetric = writtenMetrics.get('refrigerantes__refrigerante__member_strict_diabetic');

    assert.ok(regularMetric, 'Doc base do refrigerante regular deve estar em metricas_previsoes');
    assert.ok(dedicatedMetric, 'Doc dedicado sem colisão deve estar em metricas_previsoes');
    assert.equal(regularMetric.member_scope, 'shared_regular');
    assert.equal(dedicatedMetric.member_scope, 'dedicated_member');
    assert.deepEqual(dedicatedMetric.strict_medical_tags, ['strict_diabetic']);
    assert.equal(dedicatedMetric.affected_members_count, 1);
    assert.equal(dedicatedMetric.total_household_humans, 4);
  });

  it('(4) Caso A — Restrição Médica 100% da casa (celíaca 2/2 e vegana 2/2) aplica Hard Block + substituição total sem itens incompatíveis', () => {
    // 4a. 100% Celíaca
    const celiacProfile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultMen: 1,
        adultWomen: 1,
        medicalRestrictions: [{ code: 'strict_celiac_gluten', affectedCount: 2 }],
      },
    })!;
    const celiacGen = generateCanonicalBasalV6ForProfile({
      profile: celiacProfile,
      activeTaxonomyNodes: buildRichActiveTaxonomyNodes(),
    });
    assert.equal(celiacGen.coexistence_summary.has_partial_medical_coexistence, false);
    assert.deepEqual(celiacGen.coexistence_summary.full_household_restrictions, ['strict_celiac_gluten']);
    assert.equal(
      celiacGen.basal_cart_items.some((i) => i.product_type_key === 'paes__pao_de_forma_tradicional'),
      false,
      'Pão tradicional com glúten não deve aparecer quando 100% da casa é celíaca',
    );
    const gfBread = celiacGen.basal_cart_items.find(
      (i) => i.product_type_key === 'paes__pao_de_forma_sem_gluten',
    );
    assert.ok(gfBread);
    assert.equal(gfBread.member_scope, 'full_household');
    assert.deepEqual(gfBread.strict_medical_tags, ['strict_celiac_gluten']);

    // 4b. 100% Vegana/Vegetariana (via medicalRestrictions)
    const veganProfile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultMen: 1,
        adultWomen: 1,
        rotinaCozinha: 'Cozinho quase todo dia',
        medicalRestrictions: [{ code: 'strict_vegan_vegetarian', affectedCount: 2 }],
      },
    })!;
    const veganGen = generateCanonicalBasalV6ForProfile({
      profile: veganProfile,
      activeTaxonomyNodes: buildRichActiveTaxonomyNodes(),
    });
    assert.equal(
      veganGen.basal_cart_items.some((i) =>
        [
          'aves__peito_file_frango',
          'carnes_bovinas__carne_moida',
          'carnes_bovinas__hamburguer',
          'frios_embutidos_e_pates__presunto',
        ].includes(i.product_type_key),
      ),
      false,
      'Carnes e frios animais devem ser removidos em casa 100% vegana',
    );
    assert.ok(
      veganGen.basal_cart_items.some((i) => i.product_type_key === 'bebidas_vegetais__bebida_vegetal'),
    );
    assert.ok(
      veganGen.basal_cart_items.some(
        (i) => i.product_type_key === 'plant_based__proteina_vegetal_congelada',
      ),
    );
  });

  it('(5) Preferência de Estilo de Vida (DIETARY_PREFERENCE) gera Soft Priority sem acionar strict_medical_tags', () => {
    const profile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultMen: 1,
        adultWomen: 1,
        regraAlimentar1: 'Integral / Grãos',
        regraAlimentar2: 'Sem Lactose',
        lifestylePreferences: ['pref_whole_grain', 'pref_lactose_reduced', 'pref_organic'],
      },
    })!;

    const gen = generateCanonicalBasalV6ForProfile({
      profile,
      activeTaxonomyNodes: buildRichActiveTaxonomyNodes(),
    });

    assert.equal(gen.medical_restrictions.length, 0);
    assert.ok(gen.lifestyle_preferences.includes('pref_whole_grain'));
    assert.ok(gen.lifestyle_preferences.includes('pref_lactose_reduced'));
    assert.ok(gen.lifestyle_preferences.includes('pref_organic'));

    // Trocas soft: arroz integral e pão integral no lugar dos refinados, SEM strict_medical_tags
    const integralBread = gen.basal_cart_items.find(
      (i) => i.product_type_key === 'paes__pao_de_forma_integral',
    );
    const integralRice = gen.basal_cart_items.find(
      (i) => i.product_type_key === 'graos_e_cereais__arroz_integral',
    );
    const milk = gen.basal_cart_items.find(
      (i) => i.product_type_key === 'leites__leite_integral',
    );
    assert.ok(integralBread);
    assert.ok(integralRice);
    assert.ok(milk);
    assert.ok(milk.dietary_preference_tags.includes('pref_lactose_reduced'));
    assert.deepEqual(milk.strict_medical_tags, []);
    assert.equal(
      gen.basal_cart_items.every((i) => i.strict_medical_tags.length === 0),
      true,
      'Preferência de estilo de vida nunca deve acionar strict_medical_tags',
    );
  });

  it('(6) Absorve Pets, Bebês, Freezer (cozinha), Hard Block em nota 0, Solo limpeza >= 35d e Cotas Elásticas nos 6 cômodos', () => {
    // 6a. Família com Bebê + Cachorro + Gato + nota 0 em cerveja e doces
    const familyProfile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultMen: 1,
        adultWomen: 1,
        babies: 1,
        dogs: 1,
        cats: 2,
        rotinaCozinha: 'Mais delivery e prontos',
        cerveja: 0,
        docesSobremesas: 0,
        refrigerante: 0,
      },
    })!;

    const quotas = computeElasticRoomQuotasV6(familyProfile);
    for (const room of OFFICIAL_STORAGE_LOCATIONS) {
      const quota = quotas[room as keyof typeof quotas] ?? 0;
      assert.ok(quota > 0, `Cota do cômodo ${room} deve ser positiva`);
    }

    const gen = generateCanonicalBasalV6ForProfile({
      profile: familyProfile,
      activeTaxonomyNodes: buildRichActiveTaxonomyNodes(),
    });

    // Bebê + Pets presentes
    assert.ok(gen.basal_cart_items.some((i) => i.product_type_key === 'cuidados_bebe__fralda_descartavel'));
    assert.ok(gen.basal_cart_items.some((i) => i.product_type_key === 'cuidados_bebe__lenco_umedecido'));
    assert.ok(gen.basal_cart_items.some((i) => i.product_type_key === 'alimentos_pet__racao_caes'));
    assert.ok(gen.basal_cart_items.some((i) => i.product_type_key === 'alimentos_pet__racao_gatos'));
    assert.ok(gen.basal_cart_items.some((i) => i.product_type_key === 'higiene_pet__areia_sanitaria'));

    // Freezer coberto para delivery/prontos
    assert.ok(
      gen.basal_cart_items.some((i) => i.onde_guardamos_efetivo === 'Freezer'),
      'Freezer deve ter itens canônicos de praticidade para rotina delivery/prontos',
    );

    // Hard block em nota 0
    assert.equal(gen.basal_cart_items.some((i) => i.product_type_key === 'cervejas__cerveja'), false);
    assert.equal(gen.basal_cart_items.some((i) => i.product_type_key === 'chocolates_e_doces__chocolate'), false);
    assert.equal(gen.basal_cart_items.some((i) => i.product_type_key === 'refrigerantes__refrigerante'), false);

    // 6b. Mora Sozinho -> limpeza pesada >= 35 dias + café prático (água de coco, leite desnatado)
    const soloProfile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'A cada 15 dias',
        adultMen: 1,
        adultWomen: 0,
      },
    })!;
    const soloGen = generateCanonicalBasalV6ForProfile({
      profile: soloProfile,
      activeTaxonomyNodes: buildRichActiveTaxonomyNodes(),
    });
    assert.equal(soloGen.household_archetype, 'solo');
    const soloDetergent = soloGen.basal_cart_items.find(
      (i) => i.product_type_key === 'lava_loucas__detergente_liquido',
    );
    assert.ok(soloDetergent);
    assert.ok(
      soloDetergent.estimated_cycle_days >= 35,
      `Limpeza pesada para solo deve ter ciclo >= 35 dias (recebeu ${soloDetergent.estimated_cycle_days})`,
    );

    // 6c. Aliases legados do Mobile (cicloEstimadoDias, quantidadeSugerida, skuSelecionado) no parser
    const mobileAliasProfile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: { adultMen: 1, adultWomen: 1 },
      basalCartItems: [
        {
          product_type_key: 'laticinios__leite_integral',
          produto_generico: 'Leite Integral',
          onde_guardamos_efetivo: 'Geladeira',
          cicloEstimadoDias: 9,
          quantidadeSugerida: 3,
          skuSelecionado: 'sku_mobile_123',
        },
      ],
    })!;
    assert.equal(mobileAliasProfile.basalCartItems[0]?.adjusted_cycle_days, 9);
    assert.equal(mobileAliasProfile.basalCartItems[0]?.dose, 3);
    assert.equal(mobileAliasProfile.basalCartItems[0]?.selected_sku, 'sku_mobile_123');

    const planned = planBasalV6MetricsForUser({
      uid: 'uid_alias',
      profile: mobileAliasProfile,
      realGroupsByKey: new Map(),
      prefByKey: new Map(),
      houseTripHorizonDays: 7,
      referenceMs: Date.parse('2026-12-15T12:00:00.000Z'),
      nowIso: '2026-12-15T12:00:00.000Z',
    });
    assert.equal(planned.basalMetrics.length, 1);
    assert.equal(planned.basalMetrics[0]?.payload.basal_selected_sku, 'sku_mobile_123');
  });

  it('(7) evaluateBasalNodeEligibility: corrige os 3 bugs de regex (café/doces/fitness), exige opt-in estrito (min_rating>=1 bloqueia null) e barra vazamento de nichos', () => {
    const mkItem = (
      product_type_key: string,
      produto_generico: string,
      categoria_macro: string,
      subcategoria: string,
    ) => ({
      product_type_key,
      produto_generico,
      categoria_macro,
      subcategoria,
      explicitly_blocked: false,
      ruler_rating: null,
    });

    const soloZeroProfile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultMen: 1,
        adultWomen: 0,
        children: 0,
        babies: 0,
        dogs: 0,
        cats: 0,
        cafe: 0,
        docesSobremesas: 0,
        fitness: 0,
      },
    })!;

    // Bug 1 (nota_0_cafe): coffee=0 bloqueia café em pó mas NÃO bloqueia pão em "Padaria e café da manhã"
    assert.equal(
      evaluateBasalNodeEligibility(
        mkItem('cafes_e_chas__cafe_em_po', 'Café em Pó', 'Despensa e mercearia', 'Cafés e Chás'),
        soloZeroProfile,
      ).eligible,
      false,
    );
    assert.equal(
      evaluateBasalNodeEligibility(
        mkItem('paes__pao_de_forma_tradicional', 'Pão de Forma Tradicional', 'Padaria e café da manhã', 'Pães'),
        soloZeroProfile,
      ).eligible,
      true,
    );

    // Bug 2 (nota_0_doces): sweets=0 bloqueia biscoito doce/cookie/leite condensado mas NÃO bloqueia batata doce (Hortifrúti)
    for (const blockedSweet of [
      mkItem('biscoitos_e_snacks__cookie', 'Cookie', 'Despensa e mercearia', 'Biscoitos e Snacks'),
      mkItem('biscoitos_e_snacks__biscoito_doce', 'Biscoito Doce', 'Despensa e mercearia', 'Biscoitos e Snacks'),
      mkItem('laticinios_uht__leite_condensado', 'Leite Condensado', 'Despensa e mercearia', 'Laticínios UHT'),
      mkItem('sobremesas_em_po__gelatina', 'Gelatina', 'Despensa e mercearia', 'Sobremesas em Pó'),
    ]) {
      assert.equal(
        evaluateBasalNodeEligibility(blockedSweet, soloZeroProfile).eligible,
        false,
        `${blockedSweet.product_type_key} deve ser bloqueado quando docesSobremesas=0`,
      );
    }
    assert.equal(
      evaluateBasalNodeEligibility(
        mkItem('legumes__batata_doce', 'Batata Doce', 'Hortifrúti', 'Legumes'),
        soloZeroProfile,
      ).eligible,
      true,
    );

    // Bug 3 (nota_0_fitness): fitness=0 bloqueia bebida proteica/isotônico mas NÃO bloqueia proteína vegetal congelada para vegano
    const veganFitnessZero = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultWomen: 1,
        fitness: 0,
        medicalRestrictions: [{ code: 'strict_vegan', affectedCount: 1 }],
      },
    })!;
    assert.equal(
      evaluateBasalNodeEligibility(
        mkItem('bebidas_proteicas__bebida_proteica', 'Bebida Proteica', 'Bebidas', 'Bebidas Proteicas'),
        veganFitnessZero,
      ).eligible,
      false,
    );
    assert.equal(
      evaluateBasalNodeEligibility(
        mkItem('plant_based__proteina_vegetal_congelada', 'Proteína Vegetal Congelada', 'Congelados e pratos prontos', 'Plant Based'),
        veganFitnessZero,
      ).eligible,
      true,
    );

    // Opt-in estrito: quando min_rating >= 1 e usuário NÃO respondeu (beer === null), bloqueia
    assert.equal(
      evaluateBasalNodeEligibility(
        mkItem('cervejas__cerveja', 'Cerveja', 'Bebidas', 'Cervejas'),
        soloZeroProfile,
        { enabled: true, ruler_dimension: 'beer', min_rating: 1 },
      ).eligible,
      false,
    );

    // Açúcar comum NÃO pode ser falsamente bloqueado pela trava de adoçante só por causa da subcategoria "Açúcares e Adoçantes"
    const regularCoffeeProfile = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: { adultMen: 1, cafe: 2 },
    })!;
    assert.equal(
      evaluateBasalNodeEligibility(
        mkItem('acucares_e_adocantes__acucar', 'Açúcar', 'Despensa e mercearia', 'Açúcares e Adoçantes'),
        regularCoffeeProfile,
      ).eligible,
      true,
    );

    // Travas rígidas de nicho para adulto solo homem sem restrições/filhos/pets
    const blockedNichesForSoloMale: Array<{ key: string; name: string; macro: string; sub: string }> = [
      { key: 'paes__bisnaguinha', name: 'Bisnaguinha', macro: 'Padaria e café da manhã', sub: 'Pães' },
      { key: 'laticinios__leite_fermentado', name: 'Leite Fermentado', macro: 'Frios e laticínios', sub: 'Laticínios' },
      { key: 'achocolatados__achocolatado_pronto', name: 'Achocolatado Pronto', macro: 'Bebidas', sub: 'Achocolatados' },
      { key: 'cuidados_bebe__fralda_descartavel', name: 'Fralda Descartável', macro: 'Bebês e infantil', sub: 'Cuidados com o Bebê' },
      { key: 'plant_based__proteina_vegetal_congelada', name: 'Proteína Vegetal Congelada', macro: 'Congelados e pratos prontos', sub: 'Plant Based' },
      { key: 'bebidas_vegetais__bebida_vegetal', name: 'Bebida Vegetal', macro: 'Bebidas', sub: 'Bebidas Vegetais' },
      { key: 'paes__pao_de_forma_sem_gluten', name: 'Pão de Forma Sem Glúten', macro: 'Padaria e café da manhã', sub: 'Pães' },
      { key: 'acucares_e_adocantes__adocante', name: 'Adoçante', macro: 'Despensa e mercearia', sub: 'Açúcares e Adoçantes' },
      { key: 'cervejas__cerveja_sem_alcool', name: 'Cerveja Sem Álcool', macro: 'Bebidas', sub: 'Cervejas' },
      { key: 'destilados_e_drinks__destilado', name: 'Destilado', macro: 'Bebidas', sub: 'Destilados e Drinks' },
      { key: 'energeticos__energetico', name: 'Energético', macro: 'Bebidas', sub: 'Energéticos' },
      { key: 'higiene_cuidados__absorvente_feminino', name: 'Absorvente Feminino', macro: 'Higiene e beleza', sub: 'Higiene e Cuidados' },
      { key: 'alimentos_pet__racao_caes', name: 'Ração para Cães', macro: 'Pet', sub: 'Alimentos Pet' },
      { key: 'alimentos_pet__racao_gatos', name: 'Ração para Gatos', macro: 'Pet', sub: 'Alimentos Pet' },
      { key: 'mercearia_geral__couscous_tipiak_500g', name: 'Couscous Tipiak 500g', macro: 'Despensa e mercearia', sub: 'Mercearia Geral' },
    ];
    for (const niche of blockedNichesForSoloMale) {
      const check = evaluateBasalNodeEligibility(
        mkItem(niche.key, niche.name, niche.macro, niche.sub),
        soloZeroProfile,
      );
      assert.equal(check.eligible, false, `Nicho ${niche.key} não deve vazar para adulto solo homem`);
    }
  });

  it('(8) 4 perfis de validação ponta a ponta: zero padding de cota, 5 essenciais de banheiro, bebê vs criança, vegano vs vegetariano, slot aditivo e deduplicação funcional', () => {
    const auditTaxonomy: ActiveTaxonomyBasalNode[] = [
      ...buildRichActiveTaxonomyNodes(),
      { product_type_key: 'sabonetes__sabonete_em_barra', produto_generico: 'Sabonete em Barra', product_type_label: 'Sabonete em Barra', categoria_macro: 'Higiene e beleza', subcategoria: 'Sabonetes', onde_guardamos_efetivo: 'Banheiro', default_basal_days: 21 },
      { product_type_key: 'higiene_bucal__creme_dental', produto_generico: 'Creme Dental', product_type_label: 'Creme Dental', categoria_macro: 'Higiene e beleza', subcategoria: 'Higiene Bucal', onde_guardamos_efetivo: 'Banheiro', default_basal_days: 30 },
      { product_type_key: 'cuidados_com_o_cabelo__shampoo', produto_generico: 'Shampoo', product_type_label: 'Shampoo', categoria_macro: 'Higiene e beleza', subcategoria: 'Cuidados com o Cabelo', onde_guardamos_efetivo: 'Banheiro', default_basal_days: 30 },
      { product_type_key: 'desodorantes__desodorante_aerosol', produto_generico: 'Desodorante Aerosol', product_type_label: 'Desodorante Aerosol', categoria_macro: 'Higiene e beleza', subcategoria: 'Desodorantes', onde_guardamos_efetivo: 'Banheiro', default_basal_days: 30 },
      { product_type_key: 'higiene_cuidados__absorvente_feminino', produto_generico: 'Absorvente Feminino', product_type_label: 'Absorvente Feminino', categoria_macro: 'Higiene e beleza', subcategoria: 'Higiene e Cuidados', onde_guardamos_efetivo: 'Banheiro', default_basal_days: 30 },
      { product_type_key: 'graos_e_cereais__grao_de_bico', produto_generico: 'Grão-de-Bico', product_type_label: 'Grão-de-Bico', categoria_macro: 'Despensa e mercearia', subcategoria: 'Grãos e Cereais', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 21 },
      { product_type_key: 'iogurtes__iogurte_natural', produto_generico: 'Iogurte Natural', product_type_label: 'Iogurte Natural', categoria_macro: 'Frios e laticínios', subcategoria: 'Iogurtes', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 7 },
      { product_type_key: 'queijos_cremosos__requeijao', produto_generico: 'Requeijão', product_type_label: 'Requeijão', categoria_macro: 'Frios e laticínios', subcategoria: 'Queijos Cremosos', onde_guardamos_efetivo: 'Geladeira', default_basal_days: 10 },
      { product_type_key: 'biscoitos_e_snacks__amendoim_e_castanhas', produto_generico: 'Amendoim e Castanhas', product_type_label: 'Amendoim e Castanhas', categoria_macro: 'Despensa e mercearia', subcategoria: 'Biscoitos e Snacks', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 14 },
      { product_type_key: 'sobremesas_em_po__gelatina', produto_generico: 'Gelatina', product_type_label: 'Gelatina', categoria_macro: 'Despensa e mercearia', subcategoria: 'Sobremesas em Pó', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 30 },
      { product_type_key: 'achocolatados__achocolatado_pronto', produto_generico: 'Achocolatado Pronto', product_type_label: 'Achocolatado Pronto', categoria_macro: 'Bebidas', subcategoria: 'Achocolatados', onde_guardamos_efetivo: 'Despensa/Armário', default_basal_days: 10 },
    ];

    // Perfil 1: 1 adulto H, sem filhos/restrições, notas 0 em café/doces/fitness/cerveja/vinho
    const p1 = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultMen: 1,
        adultWomen: 0,
        children: 0,
        babies: 0,
        cafe: 0,
        docesSobremesas: 0,
        fitness: 0,
        cerveja: 0,
        vinho: 0,
      },
    })!;
    const g1 = generateCanonicalBasalV6ForProfile({ profile: p1, activeTaxonomyNodes: auditTaxonomy });
    const k1 = new Set(g1.basal_cart_items.map((i) => i.product_type_key));
    assert.ok(k1.has('paes__pao_de_forma_tradicional'), 'Pão de forma preservado mesmo com café=0');
    for (const bathEssential of [
      'papeis_sanitarios__papel_higienico',
      'sabonetes__sabonete_em_barra',
      'higiene_bucal__creme_dental',
      'cuidados_com_o_cabelo__shampoo',
      'desodorantes__desodorante_aerosol',
    ]) {
      assert.ok(k1.has(bathEssential), `Essencial de banheiro ${bathEssential} deve estar presente`);
    }
    for (const forbidden of [
      'acucares_e_adocantes__acucar',
      'aguas__agua_de_coco',
      'refeicoes_prontas_e_salgados__pao_de_queijo',
      'higiene_cuidados__absorvente_feminino',
      'paes__bisnaguinha',
      'cuidados_bebe__fralda_descartavel',
      'plant_based__proteina_vegetal_congelada',
      'bebidas_vegetais__bebida_vegetal',
    ]) {
      assert.equal(k1.has(forbidden), false, `Perfil 1 não deve conter ${forbidden}`);
    }
    assert.ok(g1.basal_cart_items.every((i) => i.final_score >= MIN_BASAL_RELEVANCE_SCORE));

    // Perfil 2: Casal com bebê (babies=1, children=0) e cachorro (dogs=1)
    const p2 = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultMen: 1,
        adultWomen: 1,
        children: 0,
        babies: 1,
        dogs: 1,
      },
    })!;
    const g2 = generateCanonicalBasalV6ForProfile({ profile: p2, activeTaxonomyNodes: auditTaxonomy });
    const k2 = new Set(g2.basal_cart_items.map((i) => i.product_type_key));
    assert.equal(g2.household_archetype, 'family_with_baby');
    assert.ok(k2.has('cuidados_bebe__fralda_descartavel'));
    assert.ok(k2.has('cuidados_bebe__lenco_umedecido'));
    assert.ok(k2.has('alimentos_pet__racao_caes'));
    assert.ok(k2.has('higiene_pet__tapete_higienico'));
    assert.ok(k2.has('sabonetes__sabonete_em_barra'));
    assert.ok(k2.has('higiene_cuidados__absorvente_feminino'));
    for (const schoolKidItem of [
      'paes__bisnaguinha',
      'laticinios__leite_fermentado',
      'biscoitos_e_snacks__biscoito_doce',
      'sucos__suco_pronto',
      'achocolatados__achocolatado_pronto',
    ]) {
      assert.equal(k2.has(schoolKidItem), false, `Casa só com bebê não deve receber item infantil escolar ${schoolKidItem}`);
    }

    // Perfil 3a: Pessoa estritamente Vegana (strict_vegan) com fitness=0
    const p3Vegan = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultWomen: 1,
        rotinaCozinha: 'Cozinho quase todo dia',
        fitness: 0,
        medicalRestrictions: [{ code: 'strict_vegan', affectedCount: 1 }],
      },
    })!;
    const g3Vegan = generateCanonicalBasalV6ForProfile({ profile: p3Vegan, activeTaxonomyNodes: auditTaxonomy });
    const k3Vegan = new Set(g3Vegan.basal_cart_items.map((i) => i.product_type_key));
    for (const animalItem of [
      'ovos__ovo_branco',
      'manteigas_e_margarinas__manteiga',
      'leites__leite_integral',
      'leites__leite_desnatado',
      'iogurtes__iogurte',
      'iogurtes__iogurte_natural',
      'queijos__queijo_mussarela',
      'queijos_cremosos__requeijao',
      'massas__macarrao_com_ovos',
      'aves__peito_file_frango',
      'carnes_bovinas__carne_moida',
      'sobremesas_em_po__gelatina',
    ]) {
      assert.equal(k3Vegan.has(animalItem), false, `Vegana não deve receber item de origem animal ${animalItem}`);
    }
    assert.ok(k3Vegan.has('plant_based__proteina_vegetal_congelada'));
    assert.ok(k3Vegan.has('bebidas_vegetais__bebida_vegetal'));
    assert.ok(k3Vegan.has('frios_embutidos_e_pates__homus'));
    assert.ok(k3Vegan.has('graos_e_cereais__grao_de_bico'));

    // Perfil 3b: Pessoa Vegetariana (strict_vegetarian) — remove carnes mas preserva ovos e laticínios
    const p3Veg = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultWomen: 1,
        rotinaCozinha: 'Cozinho quase todo dia',
        medicalRestrictions: [{ code: 'strict_vegetarian', affectedCount: 1 }],
      },
    })!;
    const g3Veg = generateCanonicalBasalV6ForProfile({ profile: p3Veg, activeTaxonomyNodes: auditTaxonomy });
    const k3Veg = new Set(g3Veg.basal_cart_items.map((i) => i.product_type_key));
    assert.equal(k3Veg.has('aves__peito_file_frango'), false);
    assert.equal(k3Veg.has('carnes_bovinas__carne_moida'), false);
    assert.ok(k3Veg.has('ovos__ovo_branco'), 'Vegetariana preserva ovos');
    assert.ok(k3Veg.has('manteigas_e_margarinas__manteiga'), 'Vegetariana preserva manteiga');

    // Perfil 4: Família 2A + 2C com 1 celíaco + 1 intolerante à lactose + fitness=2 (deduplicação funcional + slot aditivo)
    const p4 = parseHouseholdBasalProfile({
      onboardingVersion: 'v6',
      completedAt: '2026-12-15T10:00:00.000Z',
      answers: {
        shoppingFrequency: 'Toda semana',
        adultMen: 1,
        adultWomen: 1,
        children: 2,
        rotinaCozinha: 'Cozinho quase todo dia',
        fitness: 2,
        medicalRestrictions: [
          { code: 'strict_celiac_gluten', affectedCount: 1 },
          { code: 'strict_lactose_allergy', affectedCount: 1 },
        ],
      },
    })!;
    const g4 = generateCanonicalBasalV6ForProfile({ profile: p4, activeTaxonomyNodes: auditTaxonomy });
    const k4 = new Set(g4.basal_cart_items.map((i) => i.product_type_key));
    // Slot aditivo: itens dedicados não expulsam regulares dos outros 3 moradores
    assert.ok(k4.has('massas__macarrao_com_ovos'), 'Macarrão regular preservado via slot aditivo');
    assert.ok(k4.has('molhos_e_temperos__molho_de_tomate'), 'Molho de tomate preservado via slot aditivo');
    assert.ok(k4.has('massas__macarrao_sem_gluten'), 'Macarrão sem glúten dedicado presente');
    assert.ok(k4.has('paes__pao_de_forma_sem_gluten'), 'Pão sem glúten dedicado presente');
    assert.ok(k4.has('bebidas_vegetais__bebida_vegetal'), 'Bebida vegetal dedicada presente');
    assert.ok(k4.has('sabonetes__sabonete_em_barra'), 'Sabonete em barra preservado');

    // Deduplicação funcional: no máximo 1 iogurte regular no escopo compartilhado (nunca iogurte + iogurte_natural duplicados)
    const regularYogurts = g4.basal_cart_items.filter(
      (i) =>
        (i.product_type_key === 'iogurtes__iogurte' || i.product_type_key === 'iogurtes__iogurte_natural') &&
        i.member_scope !== 'dedicated_member',
    );
    assert.ok(
      regularYogurts.length <= 1,
      `Deduplicação funcional deve manter no máximo 1 iogurte regular (encontrou ${regularYogurts.length})`,
    );
  });

  it('(9) sanitizeBasalV6TaxonomyNodes: desativa legados/duplicidades, popula basal_config de nichos, preserva manual_override/gpc e é 100% idempotente', async () => {
    const store = new InMemoryProductTaxonomyStore();
    await store.saveTaxonomyNode('mercearia_geral__couscous_tipiak_500g', {
      product_type_key: 'mercearia_geral__couscous_tipiak_500g',
      produto_generico: 'Couscous Tipiak 500g',
      active: true,
      gpc: '10000283',
    });
    await store.saveTaxonomyNode('queijos__queijo_cottage', {
      product_type_key: 'queijos__queijo_cottage',
      produto_generico: 'Queijo Cottage',
      active: true,
      gpc: '10000028',
    });
    await store.saveTaxonomyNode('paes__bisnaguinha', {
      product_type_key: 'paes__bisnaguinha',
      produto_generico: 'Bisnaguinha',
      active: true,
      gpc: '10000161',
    });
    // Nó protegido por manual_override: true NÃO pode ser tocado
    await store.saveTaxonomyNode('higiene_cuidados__absorvente_feminino', {
      product_type_key: 'higiene_cuidados__absorvente_feminino',
      produto_generico: 'Absorvente Feminino',
      active: true,
      manual_override: true,
      gpc: '10000700',
    });

    const first = await sanitizeBasalV6TaxonomyNodes({
      taxonomyStore: store,
      dryRun: false,
      nowIso: '2026-12-15T12:00:00.000Z',
    });
    assert.deepEqual(first.deactivated_keys.sort(), [
      'mercearia_geral__couscous_tipiak_500g',
      'queijos__queijo_cottage',
    ]);
    assert.deepEqual(first.updated_basal_config_keys, ['paes__bisnaguinha']);
    assert.deepEqual(first.preserved_manual_keys, ['higiene_cuidados__absorvente_feminino']);

    const couscous = (await store.getTaxonomyNode('mercearia_geral__couscous_tipiak_500g')) as unknown as Record<string, unknown> | null;
    assert.equal(couscous?.active, false);
    assert.equal(couscous?.gpc, '10000283');

    const cottage = (await store.getTaxonomyNode('queijos__queijo_cottage')) as unknown as Record<string, unknown> | null;
    assert.equal(cottage?.active, false);
    assert.equal(cottage?.consolidated_into, 'queijos__queijo_cottage_burrata');

    const bisnaguinha = await store.getTaxonomyNode('paes__bisnaguinha');
    assert.equal(bisnaguinha?.basal_config?.ruler_dimension, 'children');
    assert.equal(bisnaguinha?.basal_config?.min_rating, 1);
    assert.equal((bisnaguinha as unknown as Record<string, unknown> | null)?.gpc, '10000161');

    const manualAbsorvente = await store.getTaxonomyNode('higiene_cuidados__absorvente_feminino');
    assert.equal(manualAbsorvente?.basal_config, undefined);

    // Segunda execução deve ser 100% no-op (idempotente)
    const second = await sanitizeBasalV6TaxonomyNodes({
      taxonomyStore: store,
      dryRun: false,
      nowIso: '2026-12-15T12:05:00.000Z',
    });
    assert.equal(second.deactivated_keys.length, 0);
    assert.equal(second.updated_basal_config_keys.length, 0);
    assert.equal(second.already_inactive_keys.length, 2);
    assert.equal(second.already_aligned_basal_config_keys.length, 1);
    assert.deepEqual(second.preserved_manual_keys, ['higiene_cuidados__absorvente_feminino']);
  });
});
