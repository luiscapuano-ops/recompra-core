import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import {
  createAdminCollectionsRouter,
  type AdminCollectionsAdapter,
} from '../functions/adminCollections.ts';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import {
  BAZAR_NON_RECURRING_TAXONOMY_KEY,
  InMemoryTaxonomyMigration285Store,
  runTaxonomyMigration285,
  TAXONOMY_285_DEACTIVATIONS,
  TAXONOMY_285_IN_PLACE_UPDATES,
  TAXONOMY_285_NEW_NODES,
} from './taxonomyMigration285Service.ts';

test('Declaração da Taxonomia 285: 6 desativações, +84 novos nós únicos e chaves canônicas válidas de cervejas/vinhos/carnes/petit suisse/café solúvel', () => {
  assert.equal(TAXONOMY_285_DEACTIVATIONS.length, 6);
  assert.equal(TAXONOMY_285_NEW_NODES.length, 84);

  const uniqueKeys = new Set(TAXONOMY_285_NEW_NODES.map((n) => n.product_type_key));
  assert.equal(uniqueKeys.size, 84);
  assert.ok(uniqueKeys.has('iogurtes__petit_suisse'));
  assert.ok(uniqueKeys.has('cafes_e_chas__cafe_soluvel'));
  assert.ok(TAXONOMY_285_DEACTIVATIONS.some((d) => d.product_type_key === 'lavanderia__amaciante'));

  // Garante as 7 novas chaves canônicas exatas de cervejas (que somam às 3 existentes = 10)
  for (const beerKey of [
    'cervejas__cerveja_pilsen',
    'cervejas__cerveja_trigo_weiss_witbier',
    'cervejas__cerveja_escura_stout_malzbier',
    'cervejas__cerveja_pale_amber_red_vienna',
    'cervejas__cerveja_belga_abadia_blond',
    'cervejas__cerveja_leve_low_carb_sem_gluten',
    'cervejas__cerveja_outras_especiais',
  ]) {
    assert.ok(uniqueKeys.has(beerKey), `Chave de cerveja ausente: ${beerKey}`);
  }

  // Garante os 4 novos cortes bovinos que substituem carnes_bovinas__cortes_churrasco
  for (const beefKey of [
    'carnes_bovinas__picanha',
    'carnes_bovinas__ancho_chorizo',
    'carnes_bovinas__fraldinha_maminha',
    'carnes_bovinas__costela_bovina',
  ]) {
    assert.ok(uniqueKeys.has(beefKey), `Corte bovino ausente: ${beefKey}`);
  }

  // Garante que cada novo nó possui os 5 níveis canônicos + culinary_form_class + allowed_measure_families
  for (const node of TAXONOMY_285_NEW_NODES) {
    assert.ok(node.product_type_key.includes('__'));
    assert.ok(node.categoria_macro.length > 0);
    assert.ok(node.subcategoria.length > 0);
    assert.ok(node.produto_generico.length > 0);
    assert.ok(node.onde_guardamos_efetivo.length > 0);
    assert.ok(node.allowed_measure_families.length >= 1);
  }
});

test('runTaxonomyMigration285 respeita dryRun=true, aplica desativações/atualizações/criações em dryRun=false e é idempotente', async () => {
  const store = new InMemoryTaxonomyMigration285Store([
    {
      id: 'carnes_bovinas__cortes_churrasco',
      data: {
        product_type_key: 'carnes_bovinas__cortes_churrasco',
        active: true,
        produto_generico: 'Cortes Nobres / Churrasco',
      },
    },
    {
      id: 'mercearia_geral__camisa_fan_tamanho_g',
      data: {
        product_type_key: 'mercearia_geral__camisa_fan_tamanho_g',
        active: true,
        produto_generico: 'Camisa Fan',
      },
    },
    {
      id: 'massas__macarrao_com_ovos',
      data: {
        product_type_key: 'massas__macarrao_com_ovos',
        active: true,
        culinary_form_class: 'solid_cut_sliced',
      },
    },
    {
      id: 'descarte__saco_de_lixo',
      data: {
        product_type_key: 'descarte__saco_de_lixo',
        active: true,
        mapped_store_categories: {
          paodeacucar: [
            'Não Alimentar > Utensílios para Casa',
            'Limpeza > Sacos para Lixo',
          ],
        },
      },
    },
    {
      id: 'destilados_e_drinks__bebida_mista_pronta',
      data: {
        product_type_key: 'destilados_e_drinks__bebida_mista_pronta',
        active: true,
        search_aliases: ['ice', 'bebida mista'],
      },
    },
    {
      id: 'vinhos_e_espumantes__vinho_branco_rose',
      data: {
        product_type_key: 'vinhos_e_espumantes__vinho_branco_rose',
        active: true,
        produto_generico: 'Vinho Branco / Rosé',
      },
    },
    {
      id: 'alimentos_pet__racao_caes',
      data: {
        product_type_key: 'alimentos_pet__racao_caes',
        active: true,
        produto_generico: 'Ração para Cães',
      },
    },
  ]);

  const dryRes = await runTaxonomyMigration285({ dryRun: true }, { store });
  assert.equal(dryRes.dry_run, true);
  assert.equal(dryRes.deactivated_count, 6);
  assert.equal(dryRes.created_count, 84);
  assert.ok(dryRes.updated_in_place_count >= 4);
  // Nenhuma gravação em dryRun
  assert.equal(store.docs.size, 7);
  assert.equal(store.docs.get('carnes_bovinas__cortes_churrasco')?.active, true);

  // Aplicação real
  const applyRes = await runTaxonomyMigration285({ dryRun: false }, { store });
  assert.equal(applyRes.dry_run, false);
  assert.equal(store.docs.get('carnes_bovinas__cortes_churrasco')?.active, false);
  assert.deepEqual(store.docs.get('carnes_bovinas__cortes_churrasco')?.replaced_by_keys, [
    'carnes_bovinas__picanha',
    'carnes_bovinas__ancho_chorizo',
    'carnes_bovinas__fraldinha_maminha',
    'carnes_bovinas__costela_bovina',
  ]);
  assert.equal(store.docs.get('mercearia_geral__camisa_fan_tamanho_g')?.active, false);
  assert.equal(store.docs.get('massas__macarrao_com_ovos')?.culinary_form_class, 'dry_powder_granule');
  assert.equal(store.docs.get('vinhos_e_espumantes__vinho_branco_rose')?.produto_generico, 'Vinho Branco');
  assert.equal(store.docs.get('vinhos_e_espumantes__vinho_rose')?.active, true);
  assert.equal(store.docs.get('alimentos_pet__racao_caes')?.active, true);

  const sacoLixoMapped = store.docs.get('descarte__saco_de_lixo')
    ?.mapped_store_categories as Record<string, string[]>;
  assert.deepEqual(sacoLixoMapped.paodeacucar, ['Limpeza > Sacos para Lixo']);

  const mistaAliases = store.docs.get('destilados_e_drinks__bebida_mista_pronta')
    ?.search_aliases as string[];
  assert.ok(!mistaAliases.includes('ice'));

  // Reexecução idempotente: nenhuma nova desativação repetida
  const secondRun = await runTaxonomyMigration285({ dryRun: false }, { store });
  assert.equal(secondRun.deactivated_count, 0);
  assert.equal(secondRun.active_docs_after, applyRes.active_docs_after);
  assert.equal(TAXONOMY_285_IN_PLACE_UPDATES.length >= 25, true);
});

test('endpoint POST /api/admin/migrate-taxonomy-285 exige Bearer, usa dryRun=true por padrão e congela dryRun=false sem flags explícitas', async () => {
  const migrationStore = new InMemoryTaxonomyMigration285Store([
    {
      id: 'carnes_bovinas__cortes_churrasco',
      data: {
        product_type_key: 'carnes_bovinas__cortes_churrasco',
        active: true,
      },
    },
  ]);

  const stubAdapter = {} as unknown as AdminOperationsAdapter;
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminOperationsRouter({
      apiToken: 'test-admin-secret',
      adapter: stubAdapter,
      taxonomyMigration285Store: migrationStore,
    }),
  );

  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/api/admin/migrate-taxonomy-285`;
  const prevEnv = process.env.ALLOW_FROZEN_TAXONOMY_MIGRATION_285;

  try {
    delete process.env.ALLOW_FROZEN_TAXONOMY_MIGRATION_285;

    const unauth = await fetch(url, { method: 'POST' });
    assert.equal(unauth.status, 401);

    const dryResp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(dryResp.status, 200);
    const dryBody = (await dryResp.json()) as Record<string, unknown>;
    assert.equal(dryBody.ok, true);
    assert.equal(dryBody.dry_run, true);
    assert.equal(migrationStore.docs.get('carnes_bovinas__cortes_churrasco')?.active, true);

    // Sem flags explícitas, dryRun=false deve ser bloqueado (HTTP 403 MIGRATION_FROZEN)
    const blockedResp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(blockedResp.status, 403);
    const blockedBody = (await blockedResp.json()) as { ok: boolean; error?: { code?: string } };
    assert.equal(blockedBody.ok, false);
    assert.equal(blockedBody.error?.code, 'MIGRATION_FROZEN');
    assert.equal(migrationStore.docs.get('carnes_bovinas__cortes_churrasco')?.active, true);

    // Com env ALLOW_FROZEN_TAXONOMY_MIGRATION_285=true + allow_frozen_migration=true, permite aplicar
    process.env.ALLOW_FROZEN_TAXONOMY_MIGRATION_285 = 'true';
    const applyResp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dryRun: false, allow_frozen_migration: true }),
    });
    assert.equal(applyResp.status, 200);
    const applyBody = (await applyResp.json()) as Record<string, unknown>;
    assert.equal(applyBody.ok, true);
    assert.equal(applyBody.dry_run, false);
    assert.equal(migrationStore.docs.get('carnes_bovinas__cortes_churrasco')?.active, false);
    assert.equal(migrationStore.docs.get('carnes_bovinas__picanha')?.active, true);
  } finally {
    if (prevEnv === undefined) {
      delete process.env.ALLOW_FROZEN_TAXONOMY_MIGRATION_285;
    } else {
      process.env.ALLOW_FROZEN_TAXONOMY_MIGRATION_285 = prevEnv;
    }
    server.close();
  }
});

test('Bloco C/D: cria nó auxiliar utilidades_domesticas__bazar_nao_recorrente (quotable=false), mantém aliases/negatives sem marcas comerciais e expõe rota POST /api/admin/migrate-taxonomy-285 após adminCollectionsRouter', async () => {
  const auditedKeys = new Set([
    'chas_prontos__cha_mate',
    'cafes_e_chas__cafe_em_po',
    'carnes_bovinas__carne_moida',
    'carnes_bovinas__file_mignon',
    'frutas_citricas__limao_taiti',
    'legumes__batata',
    'conservas_de_pescados__atum',
    'higiene_bucal__creme_dental',
    'lava_loucas__detergente_para_maquina_de_lavar_loucas',
    'frios_embutidos_e_pates__homus',
    'molhos_e_temperos__molho_pesto',
  ]);
  const forbiddenBrandTerms = [
    'matte leao',
    'mate leao',
    'tic tac',
    'listerine',
    'plax',
    'brasso',
    'silvo',
    'chandon',
    'freixenet',
  ];

  const foundAuditedKeys = new Set<string>();
  for (const spec of TAXONOMY_285_IN_PLACE_UPDATES) {
    if (!auditedKeys.has(spec.product_type_key)) continue;
    foundAuditedKeys.add(spec.product_type_key);
    const allTerms = [
      ...(spec.search_aliases ?? []),
      ...(spec.negative_keywords ?? []),
    ].map((t) => t.toLowerCase());
    for (const brand of forbiddenBrandTerms) {
      assert.ok(
        !allTerms.some((term) => term.includes(brand)),
        `Marca comercial proibida "${brand}" encontrada em ${spec.product_type_key}`,
      );
    }
  }
  assert.equal(foundAuditedKeys.size, auditedKeys.size);

  const migrationStore = new InMemoryTaxonomyMigration285Store([]);
  const app = express();
  app.use(express.json());
  // Reproduz exatamente a ordem de montagem do server.ts
  app.use(
    '/api/admin',
    createAdminCollectionsRouter({
      apiToken: 'test-server-order-token',
      adapter: {} as unknown as AdminCollectionsAdapter,
    }),
  );
  app.use(
    '/api/admin',
    createAdminOperationsRouter({
      apiToken: 'test-server-order-token',
      adapter: {} as unknown as AdminOperationsAdapter,
      taxonomyMigration285Store: migrationStore,
    }),
  );

  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const prevEnv = process.env.ALLOW_FROZEN_TAXONOMY_MIGRATION_285;
  try {
    process.env.ALLOW_FROZEN_TAXONOMY_MIGRATION_285 = 'true';
    const resp = await fetch(`http://127.0.0.1:${port}/api/admin/migrate-taxonomy-285`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-server-order-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dryRun: false, allow_frozen_migration: true }),
    });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as {
      ok: boolean;
      non_quotable_auxiliary_count: number;
      non_quotable_auxiliary_keys: string[];
    };
    assert.equal(body.ok, true);
    assert.equal(body.non_quotable_auxiliary_count, 1);
    assert.deepEqual(body.non_quotable_auxiliary_keys, [BAZAR_NON_RECURRING_TAXONOMY_KEY]);

    const bazarDoc = migrationStore.docs.get(BAZAR_NON_RECURRING_TAXONOMY_KEY);
    assert.ok(bazarDoc);
    assert.equal(bazarDoc.active, true);
    assert.equal(bazarDoc.quotable, false);
    assert.equal(bazarDoc.non_recurring, true);
  } finally {
    if (prevEnv === undefined) {
      delete process.env.ALLOW_FROZEN_TAXONOMY_MIGRATION_285;
    } else {
      process.env.ALLOW_FROZEN_TAXONOMY_MIGRATION_285 = prevEnv;
    }
    server.close();
  }
});

test('Raio-X 23/12/2026: limpa exatamente os 3 caminhos contaminados em mapped_store_categories por rede, preserva manual_override e é idempotente', async () => {
  const store = new InMemoryTaxonomyMigration285Store([
    {
      id: 'geleias_e_doces_pastosos__geleia',
      data: {
        product_type_key: 'geleias_e_doces_pastosos__geleia',
        active: true,
        manual_override: true,
        produto_generico: 'Geleia Curada Manualmente',
        mapped_store_categories: {
          mambo: [
            'Confeitaria e Sobremesa > Doces e Compotas',
            'Doces e Chocolates > Doces',
            'Mercearia > Geleias',
          ],
          paodeacucar: ['Doces e Chocolates > Doces', 'Mercearia > Geleias'],
        },
      },
    },
    {
      id: 'alimentos_pet__racao_caes',
      data: {
        product_type_key: 'alimentos_pet__racao_caes',
        active: true,
        manual_override: true,
        mapped_store_categories: {
          mambo: [
            'Petshop > Cães > Ração Úmida para Cães',
            'Petshop > Cães > Ração Seca para Cães',
          ],
        },
      },
    },
    {
      id: 'biscoitos_e_snacks__amendoim_e_castanhas',
      data: {
        product_type_key: 'biscoitos_e_snacks__amendoim_e_castanhas',
        active: true,
        manual_override: true,
        mapped_store_categories: {
          stmarche: [
            'Creme de Avelã, Amendoim e Outros',
            'Mercearia > Castanhas e Amendoins',
          ],
          mambo: ['Creme de Avelã, Amendoim e Outros'],
        },
      },
    },
  ]);

  // 1) dryRun: true -> relata os 4 caminhos (3 nós) sem alterar o banco
  const dryRes = await runTaxonomyMigration285({ dryRun: true }, { store });
  assert.equal(dryRes.dry_run, true);
  assert.equal(dryRes.cleaned_store_category_paths_count, 4);
  assert.equal(dryRes.cleaned_store_category_paths.length, 3);
  assert.equal(
    dryRes.cleaned_store_category_paths.every((entry) => entry.preserved_manual_override === true),
    true,
  );

  // Banco permanece intacto no dryRun
  const geleiaBefore = store.docs.get('geleias_e_doces_pastosos__geleia')
    ?.mapped_store_categories as Record<string, string[]>;
  assert.equal(geleiaBefore.mambo?.length, 3);

  // 2) dryRun: false -> aplica limpeza escopada por rede preservando manual_override e outros campos
  const applyRes = await runTaxonomyMigration285({ dryRun: false }, { store });
  assert.equal(applyRes.dry_run, false);
  assert.equal(applyRes.cleaned_store_category_paths_count, 4);

  const geleiaAfter = store.docs.get('geleias_e_doces_pastosos__geleia')!;
  assert.equal(geleiaAfter.manual_override, true);
  assert.equal(geleiaAfter.produto_generico, 'Geleia Curada Manualmente');
  assert.deepEqual(
    (geleiaAfter.mapped_store_categories as Record<string, string[]>).mambo,
    ['Mercearia > Geleias'],
  );
  // Outra rede (paodeacucar) não deve ser afetada pela regra escopada do mambo
  assert.deepEqual(
    (geleiaAfter.mapped_store_categories as Record<string, string[]>).paodeacucar,
    ['Doces e Chocolates > Doces', 'Mercearia > Geleias'],
  );

  const racaoCaesAfter = store.docs.get('alimentos_pet__racao_caes')!;
  assert.equal(racaoCaesAfter.manual_override, true);
  assert.deepEqual(
    (racaoCaesAfter.mapped_store_categories as Record<string, string[]>).mambo,
    ['Petshop > Cães > Ração Seca para Cães'],
  );

  const castanhasAfter = store.docs.get('biscoitos_e_snacks__amendoim_e_castanhas')!;
  assert.equal(castanhasAfter.manual_override, true);
  assert.deepEqual(
    (castanhasAfter.mapped_store_categories as Record<string, string[]>).stmarche,
    ['Mercearia > Castanhas e Amendoins'],
  );
  assert.deepEqual(
    (castanhasAfter.mapped_store_categories as Record<string, string[]>).mambo,
    ['Creme de Avelã, Amendoim e Outros'],
  );

  // 3) Reexecução idempotente: nenhuma remoção repetida
  const secondRun = await runTaxonomyMigration285({ dryRun: false }, { store });
  assert.equal(secondRun.cleaned_store_category_paths_count, 0);
  assert.deepEqual(secondRun.cleaned_store_category_paths, []);
});

test('Auditorias #1/#2: cria iogurtes__petit_suisse, desativa lavanderia__amaciante e resolve colisões de aliases', async () => {
  const store = new InMemoryTaxonomyMigration285Store([
    { id: 'lavanderia__amaciante', data: { product_type_key: 'lavanderia__amaciante', active: true } },
    { id: 'legumes__cebola', data: { product_type_key: 'legumes__cebola', active: true, search_aliases: ['cebola roxa'] } },
    { id: 'legumes__cebola_roxa', data: { product_type_key: 'legumes__cebola_roxa', active: true } },
    { id: 'acucares_e_adocantes__acucar', data: { product_type_key: 'acucares_e_adocantes__acucar', active: true, search_aliases: ['acucar cristal', 'acucar refinado'] } },
    { id: 'biscoitos_e_snacks__batata_chips', data: { product_type_key: 'biscoitos_e_snacks__batata_chips', active: true, search_aliases: ['batata palha'] } },
    { id: 'biscoitos_e_snacks__batata_palha', data: { product_type_key: 'biscoitos_e_snacks__batata_palha', active: true } },
    { id: 'plant_based__proteina_vegetal_congelada', data: { product_type_key: 'plant_based__proteina_vegetal_congelada', active: true } },
    { id: 'conservas_vegetais__tomate_pelado', data: { product_type_key: 'conservas_vegetais__tomate_pelado', active: true } },
  ]);

  await runTaxonomyMigration285({ dryRun: false }, { store });

  assert.equal(store.docs.get('lavanderia__amaciante')?.active, false);
  assert.deepEqual(store.docs.get('lavanderia__amaciante')?.replaced_by_keys, ['lavanderia__amaciante_de_roupas']);
  assert.equal(store.docs.get('iogurtes__petit_suisse')?.active, true);
  assert.ok((store.docs.get('iogurtes__petit_suisse')?.search_aliases as string[]).includes('petit suisse'));
  assert.ok((store.docs.get('iogurtes__petit_suisse')?.search_aliases as string[]).includes('danoninho'));

  assert.ok(!(store.docs.get('legumes__cebola')?.search_aliases as string[]).includes('cebola roxa'));
  assert.ok((store.docs.get('legumes__cebola_roxa')?.search_aliases as string[]).includes('cebola roxa'));
  assert.ok(!(store.docs.get('acucares_e_adocantes__acucar')?.search_aliases as string[]).includes('acucar refinado'));
  assert.ok(!(store.docs.get('biscoitos_e_snacks__batata_chips')?.search_aliases as string[]).includes('batata palha'));
  assert.ok((store.docs.get('biscoitos_e_snacks__batata_palha')?.search_aliases as string[]).includes('batata palha'));
  assert.ok(!(store.docs.get('limpeza_geral__limpador_multiuso_vidros')?.search_aliases as string[]).includes('multiuso'));
  assert.ok((store.docs.get('plant_based__proteina_vegetal_congelada')?.search_aliases as string[]).includes('hamburguer vegetal'));
  assert.ok((store.docs.get('conservas_vegetais__tomate_pelado')?.search_aliases as string[]).includes('tomate pelati'));

  // Novo nó dedicado de Café Solúvel + blindagens de Café em Pó, Azeitona e Pet
  const solubleNode = store.docs.get('cafes_e_chas__cafe_soluvel');
  assert.ok(solubleNode);
  assert.equal(solubleNode.active, true);
  assert.equal(solubleNode.produto_generico, 'Café Solúvel');
  assert.ok((solubleNode.search_aliases as string[]).includes('cafe soluvel'));
  assert.ok((solubleNode.search_aliases as string[]).includes('cafe liofilizado'));

  const groundCoffeeSpec = TAXONOMY_285_IN_PLACE_UPDATES.find(
    (u) => u.product_type_key === 'cafes_e_chas__cafe_em_po',
  );
  assert.ok(groundCoffeeSpec?.negative_keywords?.includes('soluvel'));
  assert.ok(groundCoffeeSpec?.negative_keywords?.includes('instantaneo'));
  assert.ok(groundCoffeeSpec?.negative_keywords?.includes('liofilizado'));

  const azeitonaSpec = TAXONOMY_285_IN_PLACE_UPDATES.find(
    (u) => u.product_type_key === 'conservas_vegetais__azeitona',
  );
  assert.ok(azeitonaSpec?.negative_keywords?.includes('tapenade'));
  assert.ok(azeitonaSpec?.negative_keywords?.includes('antepasto'));
  assert.ok(azeitonaSpec?.negative_keywords?.includes('bruschetta'));
  assert.ok(azeitonaSpec?.negative_keywords?.includes('pesto'));

  const petGatosSpec = TAXONOMY_285_IN_PLACE_UPDATES.find(
    (u) => u.product_type_key === 'alimentos_pet__racao_gatos',
  );
  assert.ok(petGatosSpec?.negative_keywords?.includes('chocolate'));
  assert.ok(petGatosSpec?.negative_keywords?.includes('cacau'));
});



