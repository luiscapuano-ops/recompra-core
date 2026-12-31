import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import type { RecalculateUserSummary } from '../functions/recalculateUser.ts';
import {
  InMemoryTaxonomyCascadePropagationStore,
  runTaxonomyCascadePropagation,
  type TaxonomyCascadeTaxonomyDoc,
} from './taxonomyCascadePropagationService.ts';
import { TAXONOMY_285_NEW_NODES } from './taxonomyMigration285Service.ts';

function buildPhase2TaxonomyDocs(): TaxonomyCascadeTaxonomyDoc[] {
  const docs: TaxonomyCascadeTaxonomyDoc[] = TAXONOMY_285_NEW_NODES.map((node) => ({
    id: node.product_type_key,
    product_type_key: node.product_type_key,
    active: true,
    produto_generico: node.produto_generico,
    product_type_label: node.produto_generico,
    categoria_macro: node.categoria_macro,
    subcategoria: node.subcategoria,
    onde_guardamos_efetivo: node.onde_guardamos_efetivo,
    culinary_form_class: node.culinary_form_class,
    allowed_measure_families: [...node.allowed_measure_families],
    search_aliases: [...node.search_aliases],
    negative_keywords: [...node.negative_keywords],
  }));

  docs.push(
    {
      id: 'vinhos_e_espumantes__vinho_tinto',
      product_type_key: 'vinhos_e_espumantes__vinho_tinto',
      active: true,
      produto_generico: 'Vinho Tinto',
      product_type_label: 'Vinho Tinto',
      categoria_macro: 'Bebidas',
      subcategoria: 'Vinhos e Espumantes',
      onde_guardamos_efetivo: 'Despensa/Armário',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['vinho tinto', 'vinho tinto seco'],
      negative_keywords: ['vinagre', 'molho', 'geleia'],
    },
    {
      id: 'vinhos_e_espumantes__vinho_branco_rose',
      product_type_key: 'vinhos_e_espumantes__vinho_branco_rose',
      active: true,
      produto_generico: 'Vinho Branco',
      product_type_label: 'Vinho Branco',
      categoria_macro: 'Bebidas',
      subcategoria: 'Vinhos e Espumantes',
      onde_guardamos_efetivo: 'Geladeira',
      culinary_form_class: 'liquid_rtd',
      allowed_measure_families: ['volume'],
      search_aliases: ['vinho branco', 'vinho branco seco'],
      negative_keywords: ['vinagre', 'rose', 'rosado'],
    },
    {
      id: 'queijos__queijo_parmesao',
      product_type_key: 'queijos__queijo_parmesao',
      active: true,
      produto_generico: 'Queijo Parmesão',
      product_type_label: 'Queijo Parmesão',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Queijos',
      onde_guardamos_efetivo: 'Geladeira',
      culinary_form_class: 'dairy_solid',
      allowed_measure_families: ['mass'],
      search_aliases: ['queijo parmesao', 'parmesao ralado'],
      negative_keywords: ['salgadinho', 'biscoito'],
    },
    // Nós desativados
    {
      id: 'carnes_bovinas__cortes_churrasco',
      product_type_key: 'carnes_bovinas__cortes_churrasco',
      active: false,
      produto_generico: 'Cortes Nobres / Churrasco',
      replaced_by_keys: [
        'carnes_bovinas__picanha',
        'carnes_bovinas__ancho_chorizo',
        'carnes_bovinas__fraldinha_maminha',
        'carnes_bovinas__costela_bovina',
      ],
    },
    {
      id: 'mercearia_geral__camisa_fan_tamanho_g',
      product_type_key: 'mercearia_geral__camisa_fan_tamanho_g',
      active: false,
      produto_generico: 'Camisa Fan Tamanho G',
      replaced_by_keys: [],
    },
  );

  return docs;
}

function makeFakeRecalcSummary(uid: string): RecalculateUserSummary {
  return {
    ok: true,
    uid,
    purchases_scanned: 3,
    expanded_items_rebuilt: 12,
    expanded_items_removed: 0,
    product_groups_recalculated: 8,
    stale_metrics_removed: 1,
    user_preferences_preserved: 4,
    batches_committed: 1,
    duration_ms: 15,
  };
}

test('Fase 2 — dryRun=true audita catálogo e usuários sem gravar nem disparar executeRecalculateUser', async () => {
  const store = new InMemoryTaxonomyCascadePropagationStore({
    taxonomyDocs: buildPhase2TaxonomyDocs(),
    catalogDocs: {
      // 1) manual_override em nó ATIVO -> preservado intocado
      '7891000000010': {
        gtin: '7891000000010',
        clean_display_name: 'Queijo Parmesão Faixa Azul 200g',
        brand: 'Faixa Azul',
        product_type_key: 'queijos__queijo_parmesao',
        product_type_label: 'Queijo Parmesão',
        manual_override: true,
      },
      // 2) manual_override em nó DESATIVADO (cortes_churrasco) -> reclassifica via Camada 3 para picanha
      '7891000000027': {
        gtin: '7891000000027',
        clean_display_name: 'Picanha Bovina Angus Resfriada 1.2kg',
        product_type_key: 'carnes_bovinas__cortes_churrasco',
        manual_override: true,
      },
      // 3) manual_override em nó lixo DESATIVADO -> limpa para null
      '7891000000034': {
        gtin: '7891000000034',
        clean_display_name: 'Camisa Fan Tamanho G Oficial',
        product_type_key: 'mercearia_geral__camisa_fan_tamanho_g',
        manual_override: true,
      },
      // 4) SKU regular contaminado (Vinagre em vinho_tinto) -> move para vinagre
      '7891000000041': {
        gtin: '7891000000041',
        clean_display_name: 'Vinagre de Vinho Tinto Castelo 750ml',
        product_type_key: 'vinhos_e_espumantes__vinho_tinto',
        product_type_label: 'Vinho Tinto',
      },
      // 5) Vinho Rosé antigo em vinho_branco_rose -> move para vinho_rose + extrai origin_country = Chile
      '7891000000058': {
        gtin: '7891000000058',
        clean_display_name: 'Vinho Rosé Chileno Concha y Toro 750ml',
        product_type_key: 'vinhos_e_espumantes__vinho_branco_rose',
        product_type_label: 'Vinho Branco / Rosé',
      },
    },
    users: {
      user_alpha: {
        profile: {
          residents: 2,
          dietary_restrictions: ['sem_lactose'],
          medical_restrictions: ['celiaco'],
        },
        compras: {
          nf_001: {
            estabelecimento: 'St. Marche',
            data: '2026-12-10',
            valor_total: 249.9,
          },
        },
        subcollections: {
          itens_expandidos: {
            exp_1: {
              gtin: '7891000000027',
              clean_display_name: 'Picanha Bovina Angus Resfriada 1.2kg',
              product_type_key: 'carnes_bovinas__cortes_churrasco',
              valor_pago: 119.9,
              compra_id: 'nf_001',
            },
            exp_2: {
              gtin: '7891000000058',
              clean_display_name: 'Vinho Rosé Chileno Concha y Toro 750ml',
              product_type_key: 'vinhos_e_espumantes__vinho_branco_rose',
              valor_pago: 54.9,
              compra_id: 'nf_001',
            },
          },
          preferencias_itens: {
            pref_churras: {
              product_type_key: 'carnes_bovinas__cortes_churrasco',
              product_type_label: 'Cortes Nobres / Churrasco',
              custom_cycle_days: 14,
              favorite_brands: ['Swift Black', 'Maturatta'],
            },
          },
          shopping_lists: {
            lista_ativa: {
              title: 'Churrasco Sábado',
              items: [
                {
                  product_type_key: 'carnes_bovinas__cortes_churrasco',
                  product_type_label: 'Cortes Nobres / Churrasco',
                  quantity: 1.5,
                  checked: false,
                },
              ],
            },
          },
          favoritos: {
            fav_1: {
              product_type_key: 'carnes_bovinas__cortes_churrasco',
              clean_display_name: 'Picanha Angus Maturatta',
              favorite_brand: 'Maturatta',
            },
          },
        },
      },
      user_beta: {
        subcollections: {
          itens_expandidos: {
            exp_beta_1: {
              clean_display_name: 'Vinagre de Vinho Tinto Castelo 750ml',
              product_type_key: 'vinhos_e_espumantes__vinho_tinto',
            },
          },
        },
      },
    },
  });

  const recalcCalls: string[] = [];
  const dryRes = await runTaxonomyCascadePropagation(
    { dryRun: true, targetUserId: 'user_alpha' },
    {
      store,
      recalculateUser: async (uid) => {
        recalcCalls.push(uid);
        return makeFakeRecalcSummary(uid);
      },
    },
  );

  assert.equal(dryRes.dry_run, true);
  assert.equal(dryRes.target_user_id, 'user_alpha');
  assert.equal(dryRes.written_docs, 0);
  assert.equal(store.committedOps.length, 0);
  assert.equal(recalcCalls.length, 0);

  // Auditoria do catálogo global
  assert.equal(dryRes.catalog.scanned, 5);
  assert.equal(dryRes.catalog.skipped_manual_override, 1);
  assert.equal(dryRes.catalog.reclassified_manual_overrides.length, 2);
  assert.equal(dryRes.catalog.reclassified_count, 3); // picanha + vinagre + vinho_rose
  assert.equal(dryRes.catalog.unmapped_count, 1); // camisa_fan_tamanho_g -> null
  assert.equal(dryRes.catalog.origin_enriched_count, 1); // Chile no Vinho Rosé

  // Isolamento estrito em targetUserId = user_alpha
  assert.equal(dryRes.users.targeted_count, 1);
  assert.equal(dryRes.users.affected_count, 1);
  assert.equal(dryRes.users.recalculated_count, 0);
  assert.equal(dryRes.users.per_user[0]?.uid, 'user_alpha');
  assert.equal(dryRes.users.per_user[0]?.itens_expandidos_updated, 2);
  assert.equal(dryRes.users.per_user[0]?.preferencias_updated, 1);
  assert.equal(dryRes.users.per_user[0]?.lists_and_favorites_updated, 2);
  assert.equal(dryRes.users.per_user[0]?.would_trigger_recalculate, true);
  assert.equal(dryRes.users.per_user[0]?.recalculate_triggered, false);

  // Agora executa com dryRun=false para targetUserId='user_alpha'
  const applyRes = await runTaxonomyCascadePropagation(
    { dryRun: false, targetUserId: 'user_alpha', nowIso: '2026-12-23T12:00:00.000Z' },
    {
      store,
      recalculateUser: async (uid) => {
        recalcCalls.push(uid);
        return makeFakeRecalcSummary(uid);
      },
    },
  );

  assert.equal(applyRes.dry_run, false);
  assert.equal(applyRes.users.recalculated_count, 1);
  assert.deepEqual(recalcCalls, ['user_alpha']);

  // Catálogo atualizado corretamente
  assert.equal(store.catalogDocs.get('7891000000010')?.product_type_key, 'queijos__queijo_parmesao');
  assert.equal(store.catalogDocs.get('7891000000027')?.product_type_key, 'carnes_bovinas__picanha');
  assert.equal(store.catalogDocs.get('7891000000034')?.product_type_key, null);
  assert.equal(store.catalogDocs.get('7891000000041')?.product_type_key, 'molhos_e_temperos__vinagre');
  assert.equal(store.catalogDocs.get('7891000000058')?.product_type_key, 'vinhos_e_espumantes__vinho_rose');
  assert.equal(store.catalogDocs.get('7891000000058')?.origin_country, 'Chile');

  // user_alpha atualizado preservando 100% dos campos intocáveis
  const alpha = store.users.get('user_alpha')!;
  assert.deepEqual(alpha.profile, {
    residents: 2,
    dietary_restrictions: ['sem_lactose'],
    medical_restrictions: ['celiaco'],
  });
  assert.deepEqual(alpha.compras?.nf_001, {
    estabelecimento: 'St. Marche',
    data: '2026-12-10',
    valor_total: 249.9,
  });

  const exp1 = alpha.subcollections.itens_expandidos?.exp_1;
  assert.equal(exp1?.product_type_key, 'carnes_bovinas__picanha');
  assert.equal(exp1?.valor_pago, 119.9);
  assert.equal(exp1?.compra_id, 'nf_001');

  const exp2 = alpha.subcollections.itens_expandidos?.exp_2;
  assert.equal(exp2?.product_type_key, 'vinhos_e_espumantes__vinho_rose');

  const pref = alpha.subcollections.preferencias_itens?.pref_churras;
  assert.equal(pref?.product_type_key, 'carnes_bovinas__picanha');
  assert.equal(pref?.custom_cycle_days, 14);
  assert.deepEqual(pref?.favorite_brands, ['Swift Black', 'Maturatta']);
  assert.equal(pref?.migrated_from_product_type_key, 'carnes_bovinas__cortes_churrasco');

  const listaItems = alpha.subcollections.shopping_lists?.lista_ativa?.items as Array<
    Record<string, unknown>
  >;
  assert.equal(listaItems[0]?.product_type_key, 'carnes_bovinas__picanha');
  assert.equal(listaItems[0]?.quantity, 1.5);
  assert.equal(listaItems[0]?.checked, false);

  const fav1 = alpha.subcollections.favoritos?.fav_1;
  assert.equal(fav1?.product_type_key, 'carnes_bovinas__picanha');
  assert.equal(fav1?.favorite_brand, 'Maturatta');

  // user_beta permanece 100% intocado porque targetUserId isolou user_alpha
  assert.equal(
    store.users.get('user_beta')?.subcollections.itens_expandidos?.exp_beta_1?.product_type_key,
    'vinhos_e_espumantes__vinho_tinto',
  );
});

test('endpoint POST /api/admin/propagate-taxonomy-to-users exige Bearer, valida targetUserId, usa dryRun=true por padrão e executa com dryRun=false', async () => {
  const store = new InMemoryTaxonomyCascadePropagationStore({
    taxonomyDocs: buildPhase2TaxonomyDocs(),
    catalogDocs: {},
    users: {
      uid_smoke_1: {
        subcollections: {
          itens_expandidos: {
            e1: {
              clean_display_name: 'Picanha Bovina Maturatta 1kg',
              product_type_key: 'carnes_bovinas__cortes_churrasco',
            },
          },
        },
      },
    },
  });

  const recalcCalled: string[] = [];
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminOperationsRouter({
      apiToken: 'test-propagate-secret',
      adapter: {} as AdminOperationsAdapter,
      taxonomyCascadePropagationStore: store,
      taxonomyCascadeRecalculateUser: async (uid) => {
        recalcCalled.push(uid);
        return makeFakeRecalcSummary(uid);
      },
    }),
  );

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/api/admin/propagate-taxonomy-to-users`;

    // 1) Sem Bearer -> 401
    const unauth = await fetch(url, { method: 'POST' });
    assert.equal(unauth.status, 401);

    // 2) targetUserId malformado (path traversal) -> 400
    const badUid = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-propagate-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserId: '../admin' }),
    });
    assert.equal(badUid.status, 400);

    // 3) Body vazio -> dryRun=true por padrão (0 gravações, 0 recálculos)
    const dryResp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-propagate-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserId: 'uid_smoke_1' }),
    });
    assert.equal(dryResp.status, 200);
    const dryBody = (await dryResp.json()) as {
      ok: boolean;
      dry_run: boolean;
      written_docs: number;
      users: { recalculated_count: number };
    };
    assert.equal(dryBody.ok, true);
    assert.equal(dryBody.dry_run, true);
    assert.equal(dryBody.written_docs, 0);
    assert.equal(dryBody.users.recalculated_count, 0);
    assert.equal(recalcCalled.length, 0);

    // 4) dryRun=false -> grava e dispara executeRecalculateUser
    const applyResp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-propagate-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dryRun: false, targetUserId: 'uid_smoke_1', skipCatalogAudit: true }),
    });
    assert.equal(applyResp.status, 200);
    const applyBody = (await applyResp.json()) as {
      ok: boolean;
      dry_run: boolean;
      skip_catalog_audit: boolean;
      written_docs: number;
      users: { recalculated_count: number };
    };
    assert.equal(applyBody.ok, true);
    assert.equal(applyBody.dry_run, false);
    assert.equal(applyBody.skip_catalog_audit, true);
    assert.equal(applyBody.written_docs, 1);
    assert.equal(applyBody.users.recalculated_count, 1);
    assert.deepEqual(recalcCalled, ['uid_smoke_1']);
    assert.equal(
      store.users.get('uid_smoke_1')?.subcollections.itens_expandidos?.e1?.product_type_key,
      'carnes_bovinas__picanha',
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test('Bloco D: propagação isola quotable=false na Camada 3, converge bazar durável para utilidades_domesticas__bazar_nao_recorrente e reconcilia órfão de chá', async () => {
  const store = new InMemoryTaxonomyCascadePropagationStore({
    taxonomyDocs: [
      {
        id: 'cafes_e_chas__cha_em_sache_infusao',
        product_type_key: 'cafes_e_chas__cha_em_sache_infusao',
        active: true,
        quotable: true,
        produto_generico: 'Chá em Sachê / Infusão',
        product_type_label: 'Chá em Sachê / Infusão',
        categoria_macro: 'Mercearia',
        subcategoria: 'Cafés e Chás',
        onde_guardamos_efetivo: 'Despensa/Armário',
        culinary_form_class: 'dry_powder_granule',
        allowed_measure_families: ['mass', 'unit'],
        search_aliases: ['cha em sache', 'cha de boldo', 'cha boldo', 'infusao sache'],
      },
      {
        id: 'utilidades_domesticas__bazar_nao_recorrente',
        product_type_key: 'utilidades_domesticas__bazar_nao_recorrente',
        active: true,
        quotable: false,
        produto_generico: 'Bazar / Utilidades Duráveis',
        product_type_label: 'Bazar / Utilidades Duráveis',
        categoria_macro: 'Casa e utilidades',
        subcategoria: 'Utilidades Domésticas',
        onde_guardamos_efetivo: 'Despensa/Armário',
        culinary_form_class: 'non_food',
        allowed_measure_families: ['unit'],
        search_aliases: ['jarra de vidro', 'copo de vidro', 'cha'],
      },
    ],
    catalogDocs: {
      cat_jarra: {
        clean_display_name: 'Jarra de Vidro 1,2L',
        ncm: '70134900',
        product_type_key: 'jarra_americano_nadi',
      },
    },
    users: {
      uid_bazar: {
        subcollections: {
          itens_expandidos: {
            exp_jarra: {
              clean_display_name: 'Jarra de Vidro 1,2L',
              ncm: '70134900',
              product_type_key: 'jarra_americano_nadi',
            },
            exp_cha_orfao: {
              clean_display_name: 'Chá de Boldo em Sachê 10g',
              product_type_key: 'cha_leao_fuze_boldo',
            },
          },
        },
      },
    },
  });

  const recalcCalled: string[] = [];
  const res = await runTaxonomyCascadePropagation(
    { dryRun: false, targetUserId: 'uid_bazar' },
    {
      store,
      recalculateUser: async (uid) => {
        recalcCalled.push(uid);
        return makeFakeRecalcSummary(uid);
      },
    },
  );

  assert.equal(res.dry_run, false);
  assert.deepEqual(recalcCalled, ['uid_bazar']);

  const catJarra = store.catalogDocs.get('cat_jarra');
  assert.equal(catJarra?.product_type_key, 'utilidades_domesticas__bazar_nao_recorrente');
  assert.equal(catJarra?.quotable, false);
  assert.equal(catJarra?.non_recurring, true);

  const expJarra = store.users.get('uid_bazar')?.subcollections.itens_expandidos?.exp_jarra;
  assert.equal(expJarra?.product_type_key, 'utilidades_domesticas__bazar_nao_recorrente');
  assert.equal(expJarra?.quotable, false);
  assert.equal(expJarra?.non_recurring, true);

  // Mesmo com o nó bazar contendo alias 'cha' na fixture, quotable=false foi isolado e a Camada 3 reconciliou para cha_em_sache_infusao
  const expCha = store.users.get('uid_bazar')?.subcollections.itens_expandidos?.exp_cha_orfao;
  assert.equal(expCha?.product_type_key, 'cafes_e_chas__cha_em_sache_infusao');
});

