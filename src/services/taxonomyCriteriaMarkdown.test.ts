import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildTaxonomyCriteriaMarkdown,
  type HydratedTaxonomyCommercialNode,
} from './taxonomyCommercialEnricher.ts';

function makeNode(
  overrides: Partial<HydratedTaxonomyCommercialNode>,
): HydratedTaxonomyCommercialNode {
  return {
    id: overrides.product_type_key ?? 'graos__arroz',
    product_type_key: overrides.product_type_key ?? 'graos__arroz',
    produto_generico: overrides.produto_generico ?? 'Arroz',
    product_type_label: overrides.product_type_label ?? 'Grãos - Arroz',
    categoria_macro: overrides.categoria_macro ?? 'Mercearia e despensa',
    subcategoria: overrides.subcategoria ?? 'Grãos e cereais',
    onde_guardamos_efetivo: overrides.onde_guardamos_efetivo ?? 'Despensa',
    active: overrides.active ?? true,
    sku_count: overrides.sku_count ?? 10,
    observed_gpc_paths: {},
    persisted_in_product_taxonomy: true,
    ...overrides,
  };
}

test('buildTaxonomyCriteriaMarkdown filtra apenas nós ativos e remove tabela obsoleta de 13 nós e marcas', () => {
  const nodes: HydratedTaxonomyCommercialNode[] = [
    makeNode({
      product_type_key: 'graos__arroz_branco',
      produto_generico: 'Arroz Branco',
      active: true,
      search_aliases: ['arroz tipo 1', 'arroz agulhinha'],
    }),
    makeNode({
      product_type_key: 'carnes_bovinas__picanha',
      produto_generico: 'Picanha Bovina',
      categoria_macro: 'Carnes, aves e pescados',
      subcategoria: 'Carnes bovinas',
      active: true,
    }),
    makeNode({
      product_type_key: 'carnes_bovinas__cortes_churrasco',
      produto_generico: 'Cortes para Churrasco',
      categoria_macro: 'Carnes, aves e pescados',
      subcategoria: 'Carnes bovinas',
      active: false,
    }),
  ];

  const markdown = buildTaxonomyCriteriaMarkdown({
    nodes,
    exportedAt: '2026-12-24T12:00:00.000Z',
  });

  // Contagem reflete apenas os 2 nós ativos
  assert.ok(markdown.includes('- **Total de nós canônicos ativos:** 2'));
  assert.ok(markdown.includes('## 4. Catálogo Completo de Nós Canônicos Ativos (2 nós em 11 Categorias Macro)'));

  // Inclui os ativos e exclui o desativado na tabela do catálogo (Seção 4)
  const section4 = markdown.split('## 4.')[1] ?? '';
  assert.ok(section4.includes('`graos__arroz_branco`'));
  assert.ok(section4.includes('`carnes_bovinas__picanha`'));
  assert.equal(section4.includes('carnes_bovinas__cortes_churrasco'), false);

  // Não contém a tabela estática obsoleta de 13 nós nem marcas comerciais de cerveja na seção 3
  assert.equal(markdown.includes('13 Nós Canônicos'), false);
  const section3 = markdown.split('## 3.')[1]?.split('## 4.')[0] ?? '';
  assert.equal(/heineken|stella|corona|spaten|erdinger|hoegaarden/i.test(section3), false);
});
