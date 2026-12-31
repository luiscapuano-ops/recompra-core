import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import {
  createAdminPromptRegistryRouter,
  createPublicActivePromptsRouter,
} from '../functions/promptRegistryRoutes.ts';
import {
  estimateApproxTokens,
  getPromptDefaultDefinition,
  hydratePromptRecord,
  InMemoryPromptRegistryStore,
  invalidatePromptRegistryCache,
  listActivePublicPrompts,
  listPromptRegistryRecords,
  PROMPT_REGISTRY_CACHE_TTL_MS,
  PROMPT_REGISTRY_KEYS,
  PROMPT_VERSION_HISTORY_MAX,
  renderPromptTemplate,
  resetPromptToCodeDefault,
  resolveActivePrompt,
  rollbackPromptToVersion,
  savePromptOverride,
  setPromptRegistryStoreForTests,
} from './promptRegistryService.ts';

async function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test('fallback 100% seguro: loja vazia ou erro de leitura do Firestore devolve todos os 7 prompts padrão do código', async () => {
  const store = new InMemoryPromptRegistryStore();
  setPromptRegistryStoreForTests(store);

  try {
    const emptyReport = await listPromptRegistryRecords({ force: true, nowMs: 1_000_000 });
    assert.equal(emptyReport.ok, true);
    assert.equal(emptyReport.cached, false);
    assert.equal(emptyReport.summary.total_prompts, PROMPT_REGISTRY_KEYS.length);
    assert.equal(emptyReport.summary.core_count, 6);
    assert.equal(emptyReport.summary.mobile_count, 2);
    assert.equal(emptyReport.summary.custom_override_count, 0);
    assert.equal(emptyReport.summary.default_code_count, 8);

    for (const key of PROMPT_REGISTRY_KEYS) {
      const def = getPromptDefaultDefinition(key);
      const item = emptyReport.prompts.find((p) => p.prompt_key === key);
      assert.ok(item, `Esperava prompt ${key}`);
      assert.equal(item.is_override, false);
      assert.equal(item.version, 0);
      assert.equal(item.status_label, 'Padrão do Código');
      assert.equal(item.system_instruction, def.system_instruction);
      assert.equal(item.user_template, def.user_template);
      assert.ok(item.approx_tokens > 0);
    }

    // Simula indisponibilidade total do Firestore: nunca deve lançar erro
    store.failReads = true;
    invalidatePromptRegistryCache();
    const resolved = await resolveActivePrompt('core_curation_classify', {
      force: true,
      nowMs: 2_000_000,
    });
    const curationDefault = getPromptDefaultDefinition('core_curation_classify');
    assert.equal(resolved.prompt_key, 'core_curation_classify');
    assert.equal(resolved.is_override, false);
    assert.equal(resolved.system_instruction, curationDefault.system_instruction);
    assert.equal(resolved.user_template, curationDefault.user_template);
  } finally {
    setPromptRegistryStoreForTests(null);
  }
});

test('cache em memória de 30s evita leituras repetidas e invalida imediatamente ao salvar/resetar', async () => {
  const store = new InMemoryPromptRegistryStore();
  setPromptRegistryStoreForTests(store);

  try {
    const t0 = 5_000_000;
    const r1 = await listPromptRegistryRecords({ nowMs: t0 });
    assert.equal(r1.cached, false);
    assert.equal(store.readCount, 1);

    // Dentro dos 30s: retorna do cache sem tocar no Firestore
    const r2 = await listPromptRegistryRecords({ nowMs: t0 + PROMPT_REGISTRY_CACHE_TTL_MS - 1_000 });
    assert.equal(r2.cached, true);
    assert.equal(store.readCount, 1);

    // Após expirar 30s: refaz leitura
    const r3 = await listPromptRegistryRecords({ nowMs: t0 + PROMPT_REGISTRY_CACHE_TTL_MS + 1 });
    assert.equal(r3.cached, false);
    assert.equal(store.readCount, 2);

    // Salvar override invalida cache imediatamente
    const saved = await savePromptOverride({
      promptKey: 'core_semantic_clean_name',
      system_instruction: 'Instrução customizada de teste para normalização semântica.',
      user_template: 'Produto: {{raw_name}} | Marca: {{brand}}',
      note: 'Ajuste v1',
      updatedBy: 'admin@recompra.app',
      now: new Date(t0 + PROMPT_REGISTRY_CACHE_TTL_MS + 2),
    });
    assert.equal(saved.version, 1);
    assert.equal(saved.is_override, true);
    assert.equal(saved.status_label, 'Customizado v1');

    const r4 = await listPromptRegistryRecords({ nowMs: t0 + PROMPT_REGISTRY_CACHE_TTL_MS + 5 });
    assert.equal(r4.cached, false);
    const updatedItem = r4.prompts.find((p) => p.prompt_key === 'core_semantic_clean_name');
    assert.equal(updatedItem?.version, 1);
    assert.equal(updatedItem?.is_override, true);
    assert.equal(
      updatedItem?.system_instruction,
      'Instrução customizada de teste para normalização semântica.',
    );
  } finally {
    setPromptRegistryStoreForTests(null);
  }
});

test('versionamento incremental, histórico compacto (máx. 5), rollback em 1 clique e reset para padrão do código', async () => {
  const store = new InMemoryPromptRegistryStore();
  setPromptRegistryStoreForTests(store);

  try {
    const key = 'mobile_discovery_occasion' as const;
    const def = getPromptDefaultDefinition(key);

    // Edita 7 vezes consecutivas para validar teto de 5 versões no histórico
    for (let i = 1; i <= 7; i += 1) {
      const saved = await savePromptOverride({
        promptKey: key,
        system_instruction: `System instruction customizada iteração ${i} para ocasiões de descoberta.`,
        user_template: `Template customizado iteração ${i} com {{occasion_label}} e {{household_context}}.`,
        note: `Iteração ${i}`,
        updatedBy: 'LuisCapuano@gmail.com',
        now: new Date(10_000_000 + i * 1_000),
      });
      assert.equal(saved.version, i);
      assert.equal(saved.is_override, true);
      assert.ok(saved.version_history.length <= PROMPT_VERSION_HISTORY_MAX);
    }

    const after7 = await resolveActivePrompt(key, { force: true });
    assert.equal(after7.version, 7);
    assert.equal(after7.version_history.length, PROMPT_VERSION_HISTORY_MAX);
    assert.deepEqual(
      after7.version_history.map((h) => h.version),
      [6, 5, 4, 3, 2],
    );

    // Rollback em 1 clique para v4
    const rolledBack = await rollbackPromptToVersion({
      promptKey: key,
      targetVersion: 4,
      updatedBy: 'LuisCapuano@gmail.com',
      now: new Date(10_020_000),
    });
    assert.equal(rolledBack.version, 8);
    assert.equal(rolledBack.is_override, true);
    assert.equal(
      rolledBack.system_instruction,
      'System instruction customizada iteração 4 para ocasiões de descoberta.',
    );
    assert.equal(rolledBack.version_history[0]?.version, 7);

    // Tentativa de rollback para versão inexistente no histórico deve falhar com mensagem clara
    await assert.rejects(
      () =>
        rollbackPromptToVersion({
          promptKey: key,
          targetVersion: 99,
          updatedBy: 'LuisCapuano@gmail.com',
        }),
      /não encontrada no histórico/,
    );

    // Reset para padrão original do código em 1 clique
    const restored = await resetPromptToCodeDefault({
      promptKey: key,
      updatedBy: 'LuisCapuano@gmail.com',
      now: new Date(10_030_000),
    });
    assert.equal(restored.is_override, false);
    assert.equal(restored.status_label, 'Padrão do Código');
    assert.equal(restored.version, 9);
    assert.equal(restored.system_instruction, def.system_instruction);
    assert.equal(restored.user_template, def.user_template);
    // Preserva v8 no topo do histórico para desfazer se necessário
    assert.equal(restored.version_history[0]?.version, 8);
  } finally {
    setPromptRegistryStoreForTests(null);
  }
});

test('validação Zod rejeita prompts vazios/curtos e renderPromptTemplate substitui variáveis com segurança', async () => {
  const store = new InMemoryPromptRegistryStore();
  setPromptRegistryStoreForTests(store);

  try {
    await assert.rejects(
      () =>
        savePromptOverride({
          promptKey: 'core_nf_media_ocr',
          system_instruction: '   ',
          user_template: 'Extrair itens da nota fiscal.',
          updatedBy: 'admin@recompra.app',
        }),
      /system_instruction/,
    );

    await assert.rejects(
      () =>
        savePromptOverride({
          promptKey: 'core_nf_media_ocr',
          system_instruction: 'Instrução válida de OCR fiscal.',
          user_template: 'abc',
          updatedBy: 'admin@recompra.app',
        }),
      /user_template/,
    );

    const rendered = renderPromptTemplate(
      'Item: {{raw_name}}\n\n{{optional_block}}\n\nMarca: {{brand}}',
      {
        raw_name: 'CR RICOTA TIROLEZ 200G',
        optional_block: '',
        brand: 'Tirolez',
      },
    );
    assert.equal(rendered, 'Item: CR RICOTA TIROLEZ 200G\n\nMarca: Tirolez');
    assert.equal(estimateApproxTokens(''), 0);
    assert.ok(estimateApproxTokens('Prompt de exemplo com 40 caracteres!') >= 8);
  } finally {
    setPromptRegistryStoreForTests(null);
  }
});

test('rotas HTTP: Bearer + RBAC super_admin em /api/admin/prompts* e leitura segura/filtrada em /api/prompts/active', async () => {
  const store = new InMemoryPromptRegistryStore();
  const apiToken = 'secret-test-bearer-token-prompts-2026';

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminPromptRegistryRouter({
      store,
      apiToken,
      listAdminUsers: async () => [
        { email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true },
        { email: 'viewer@recompra.app', role: 'viewer', active: true },
      ],
    }),
  );
  app.use(
    '/api/prompts',
    createPublicActivePromptsRouter({
      store,
      apiToken,
      verifyFirebaseIdToken: async (tok) =>
        tok === 'valid-firebase-id-token' ? { uid: 'u-mobile-1', email: 'user@app.test' } : null,
    }),
  );

  const server = await startTestServer(app);
  try {
    // 1. Sem Bearer -> 401
    const noAuth = await fetch(`${server.baseUrl}/api/admin/prompts`);
    assert.equal(noAuth.status, 401);

    // 2. Bearer válido mas perfil viewer (não super_admin) -> 403
    const viewerRes = await fetch(`${server.baseUrl}/api/admin/prompts`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'viewer@recompra.app',
      },
    });
    assert.equal(viewerRes.status, 403);

    // 3. Bearer + super_admin -> 200 com todos os 6 prompts
    const adminList = await fetch(`${server.baseUrl}/api/admin/prompts`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'LuisCapuano@gmail.com',
      },
    });
    assert.equal(adminList.status, 200);
    const listBody = (await adminList.json()) as {
      ok: boolean;
      summary: { total_prompts: number };
      prompts: Array<{ prompt_key: string }>;
    };
    assert.equal(listBody.ok, true);
    assert.equal(listBody.summary.total_prompts, 8);

    // 4. Chave desconhecida -> 400
    const badKey = await fetch(`${server.baseUrl}/api/admin/prompts/chave_inexistente`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'LuisCapuano@gmail.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        system_instruction: 'Instrução qualquer válida.',
        user_template: 'Template qualquer válido.',
      }),
    });
    assert.equal(badKey.status, 400);

    // 5. Payload vazio -> 400
    const emptyBody = await fetch(
      `${server.baseUrl}/api/admin/prompts/mobile_discovery_interests`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'X-Admin-Email': 'LuisCapuano@gmail.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          system_instruction: '',
          user_template: '   ',
        }),
      },
    );
    assert.equal(emptyBody.status, 400);

    // 6. PUT válido salva v1
    const putOk = await fetch(`${server.baseUrl}/api/admin/prompts/mobile_discovery_interests`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'X-Admin-Email': 'LuisCapuano@gmail.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        system_instruction: 'Curador customizado v1 de interesses do Mobile Recompra.',
        user_template: 'Interesses: {{selected_interests}} | Perfil: {{household_context}}',
        note: 'Teste de customização mobile',
      }),
    });
    assert.equal(putOk.status, 200);
    const putBody = (await putOk.json()) as {
      ok: boolean;
      prompt: { version: number; is_override: boolean };
    };
    assert.equal(putBody.ok, true);
    assert.equal(putBody.prompt.version, 1);
    assert.equal(putBody.prompt.is_override, true);

    // 7. GET /api/prompts/active?app=mobile devolve apenas os 2 prompts do Mobile SEM metadados admin
    const publicMobile = await fetch(`${server.baseUrl}/api/prompts/active?app=mobile`, {
      headers: {
        Authorization: 'Bearer valid-firebase-id-token',
      },
    });
    assert.equal(publicMobile.status, 200);
    assert.match(publicMobile.headers.get('cache-control') ?? '', /max-age=30/);
    const publicBody = (await publicMobile.json()) as {
      ok: boolean;
      items: Array<Record<string, unknown>>;
      prompts: Record<string, Record<string, unknown>>;
    };
    assert.equal(publicBody.ok, true);
    assert.equal(publicBody.items.length, 2);
    const interestsItem = publicBody.prompts.mobile_discovery_interests;
    assert.ok(interestsItem);
    assert.equal(interestsItem.version, 1);
    assert.equal(
      interestsItem.system_instruction,
      'Curador customizado v1 de interesses do Mobile Recompra.',
    );
    assert.equal('updated_by' in interestsItem, false);
    assert.equal('version_history' in interestsItem, false);

    // 8. GET /api/prompts/active com Bearer inválido -> 401
    const badBearerPublic = await fetch(`${server.baseUrl}/api/prompts/active?app=mobile`, {
      headers: { Authorization: 'Bearer token-invalido-xyz' },
    });
    assert.equal(badBearerPublic.status, 401);

    // 9. GET /api/prompts/active sem Bearer (modo leve read-only) + filtro keys -> 200
    const keylessRes = await fetch(
      `${server.baseUrl}/api/prompts/active?keys=mobile_discovery_occasion`,
    );
    assert.equal(keylessRes.status, 200);
    const keylessBody = (await keylessRes.json()) as { items: Array<{ prompt_key: string }> };
    assert.deepEqual(
      keylessBody.items.map((i) => i.prompt_key),
      ['mobile_discovery_occasion'],
    );

    // 10. POST rollback para v0 + POST reset -> 200
    const rollbackRes = await fetch(
      `${server.baseUrl}/api/admin/prompts/mobile_discovery_interests/rollback`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'X-Admin-Email': 'LuisCapuano@gmail.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ version: 0 }),
      },
    );
    assert.equal(rollbackRes.status, 200);
    const rollbackBody = (await rollbackRes.json()) as {
      ok: boolean;
      prompt: { version: number; is_override: boolean };
    };
    assert.equal(rollbackBody.ok, true);
    assert.equal(rollbackBody.prompt.version, 2);
    assert.equal(rollbackBody.prompt.is_override, false);

    const resetRes = await fetch(
      `${server.baseUrl}/api/admin/prompts/mobile_discovery_interests/reset`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'X-Admin-Email': 'LuisCapuano@gmail.com',
        },
      },
    );
    assert.equal(resetRes.status, 200);

    // Helper direto listActivePublicPrompts valida filtro app='core'
    const coreOnly = await listActivePublicPrompts({ app: 'core', store });
    assert.equal(coreOnly.items.length, 6);
    assert.ok(coreOnly.items.every((item) => item.app === 'core'));
  } finally {
    await server.close();
  }
});

test('GET /api/prompts/active?include_taxonomy=true injeta whitelist oficial cacheada e marca mobile_discovery_interests como depreciado', async () => {
  const store = new InMemoryPromptRegistryStore();
  const app = express();
  app.use(express.json());
  app.use(
    '/api/prompts',
    createPublicActivePromptsRouter({
      store,
      listTaxonomyNodes: async () => ({
        ok: true,
        total: 2,
        cached: true,
        nodes: [
          {
            product_type_key: 'carnes_bovinas__file_mignon',
            display_name: 'Filé Mignon Bovino',
            category: 'Carnes, aves e pescados',
            subcategoria: 'Carnes Bovinas',
            storage_location: 'Geladeira',
            functional_family: null,
          },
          {
            product_type_key: 'laticinios_culinarios__creme_de_leite',
            display_name: 'Creme de Leite',
            category: 'Frios e laticínios',
            subcategoria: 'Laticínios Culinários',
            storage_location: 'Geladeira',
            functional_family: null,
          },
        ],
      }),
    }),
  );

  const server = await startTestServer(app);
  try {
    const res = await fetch(
      `${server.baseUrl}/api/prompts/active?app=mobile&include_taxonomy=true`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      prompts: Record<
        string,
        {
          user_template: string;
          temperature?: number;
          response_schema?: Record<string, unknown>;
          deprecated: boolean;
          deprecation_note: string | null;
          replacement_endpoint: string | null;
        }
      >;
      taxonomy?: {
        total: number;
        cached: boolean;
        cache_ttl_seconds: number;
        whitelist_format?: string;
        nodes: Array<{
          product_type_key: string;
          display_name: string;
          product_type_label?: string;
          culinary_form_class?: string;
          category: string;
        }>;
        whitelist_text: string;
      };
    };

    assert.equal(body.ok, true);
    assert.ok(
      body.prompts.mobile_discovery_occasion?.user_template.includes('{{taxonomy_whitelist}}'),
      'mobile_discovery_occasion deve declarar o placeholder {{taxonomy_whitelist}}',
    );
    assert.equal(body.prompts.mobile_discovery_occasion?.deprecated, false);
    assert.equal(body.prompts.mobile_discovery_occasion?.temperature, 0);
    assert.ok(
      body.prompts.mobile_discovery_occasion?.response_schema,
      'mobile_discovery_occasion deve expor response_schema estruturado',
    );

    assert.equal(body.prompts.mobile_discovery_interests?.deprecated, true);
    assert.match(
      body.prompts.mobile_discovery_interests?.deprecation_note ?? '',
      /product_taxonomy \+ store_sku_index/i,
    );
    assert.equal(body.prompts.mobile_discovery_interests?.replacement_endpoint, null);

    assert.ok(body.taxonomy, 'Esperava bloco taxonomy quando include_taxonomy=true');
    assert.equal(body.taxonomy.total, 2);
    assert.equal(body.taxonomy.cached, true);
    assert.equal(body.taxonomy.cache_ttl_seconds, 900);
    assert.equal(
      body.taxonomy.whitelist_format,
      'product_type_key|product_type_label|culinary_form_class',
    );
    assert.equal(body.taxonomy.nodes.length, 2);
    assert.ok(body.taxonomy.nodes[0]?.culinary_form_class);
    assert.match(
      body.taxonomy.whitelist_text,
      /carnes_bovinas__file_mignon\|Filé Mignon Bovino\|[a-z_]+/,
    );
  } finally {
    await server.close();
  }
});

test('hydratePromptRecord ignora snapshot legado quando is_override === false e preserva override quando is_override === true', () => {
  const def = getPromptDefaultDefinition('mobile_discovery_occasion');

  // Cenário real de produção: doc v2 salvo em 2026-12-16 com is_override: false e texto legado
  const hydratedDefault = hydratePromptRecord(def, {
    id: 'mobile_discovery_occasion',
    prompt_key: 'mobile_discovery_occasion',
    model: 'gemini-4-hydrogen',
    is_override: false,
    version: 2,
    updated_at: '2026-12-16T16:42:03.166Z',
    updated_by: 'LuisCapuano@gmail.com',
    system_instruction: 'Texto antigo referenciando product_similarity_edges e market_price_cache.',
    user_template: 'Template antigo com {{taxonomy_whitelist}}',
    replacement_endpoint: '/api/discovery/legacy',
  });

  assert.equal(hydratedDefault.is_override, false);
  assert.equal(hydratedDefault.status_label, 'Padrão do Código');
  assert.equal(hydratedDefault.model, 'gemini-3.5-flash-lite');
  assert.equal(hydratedDefault.version, 2);
  assert.equal(hydratedDefault.system_instruction, def.system_instruction);
  assert.equal(hydratedDefault.user_template, def.user_template);
  assert.equal(hydratedDefault.replacement_endpoint, null);
  assert.doesNotMatch(hydratedDefault.system_instruction, /product_similarity_edges/i);

  // Override humano ativo (is_override: true) continua sendo respeitado
  const hydratedOverride = hydratePromptRecord(def, {
    id: 'mobile_discovery_occasion',
    prompt_key: 'mobile_discovery_occasion',
    is_override: true,
    version: 3,
    system_instruction: 'Instrução humana customizada intencionalmente para ocasiões.',
    user_template: 'Template humano customizado com {{taxonomy_whitelist}}.',
  });

  assert.equal(hydratedOverride.is_override, true);
  assert.equal(hydratedOverride.status_label, 'Customizado v3');
  assert.equal(
    hydratedOverride.system_instruction,
    'Instrução humana customizada intencionalmente para ocasiões.',
  );
});

test('GET /api/prompts/active?include_taxonomy=true filtra por estoque ativo em store_sku_index por padrão, aceita ?network= e ?in_stock_only=false e degrada com segurança', async () => {
  const store = new InMemoryPromptRegistryStore();
  let failStock = false;

  const app = express();
  app.use(express.json());
  app.use(
    '/api/prompts',
    createPublicActivePromptsRouter({
      store,
      listTaxonomyNodes: async () => ({
        ok: true,
        total: 3,
        cached: true,
        nodes: [
          {
            product_type_key: 'carnes_bovinas__file_mignon',
            display_name: 'Filé Mignon Bovino',
            category: 'Carnes, aves e pescados',
            subcategoria: 'Carnes Bovinas',
            storage_location: 'Geladeira',
            functional_family: null,
          },
          {
            product_type_key: 'laticinios_culinarios__creme_de_leite',
            display_name: 'Creme de Leite',
            category: 'Frios e laticínios',
            subcategoria: 'Laticínios Culinários',
            storage_location: 'Geladeira',
            functional_family: null,
          },
          {
            product_type_key: 'frutas__carambola_sem_estoque',
            display_name: 'Carambola',
            category: 'Hortifrúti',
            subcategoria: 'Frutas',
            storage_location: 'Bancada/Fruteira',
            functional_family: null,
          },
        ],
      }),
      listActiveStockSummary: async () => {
        if (failStock) {
          throw new Error('Firestore timeout simulado');
        }
        return {
          ok: true,
          cached: true,
          total_active_skus: 15,
          total_active_keys: 2,
          by_key: new Map([
            [
              'carnes_bovinas__file_mignon',
              {
                sku_count: 6,
                by_network: { mambo: 4, paodeacucar: 2 },
                available_networks: ['mambo', 'paodeacucar'],
              },
            ],
            [
              'laticinios_culinarios__creme_de_leite',
              {
                sku_count: 9,
                by_network: { paodeacucar: 9 },
                available_networks: ['paodeacucar'],
              },
            ],
          ]),
        };
      },
    }),
  );

  const server = await startTestServer(app);
  try {
    // 1) Padrão (in_stock_only=true): exclui nó sem estoque (carambola_sem_estoque)
    const defaultRes = await fetch(
      `${server.baseUrl}/api/prompts/active?app=mobile&include_taxonomy=true`,
    );
    assert.equal(defaultRes.status, 200);
    const defaultBody = (await defaultRes.json()) as {
      taxonomy: {
        total: number;
        total_catalog_nodes: number;
        excluded_out_of_stock_count: number;
        in_stock_only: boolean;
        network: string | null;
        stock_filter_applied: boolean;
        nodes: Array<{ product_type_key: string; sku_count?: number; available_networks?: string[] }>;
        whitelist_text: string;
      };
    };
    assert.equal(defaultBody.taxonomy.stock_filter_applied, true);
    assert.equal(defaultBody.taxonomy.in_stock_only, true);
    assert.equal(defaultBody.taxonomy.network, null);
    assert.equal(defaultBody.taxonomy.total_catalog_nodes, 3);
    assert.equal(defaultBody.taxonomy.total, 2);
    assert.equal(defaultBody.taxonomy.excluded_out_of_stock_count, 1);
    assert.deepEqual(
      defaultBody.taxonomy.nodes.map((n) => n.product_type_key),
      ['carnes_bovinas__file_mignon', 'laticinios_culinarios__creme_de_leite'],
    );
    assert.equal(defaultBody.taxonomy.nodes[0]?.sku_count, 6);
    assert.doesNotMatch(defaultBody.taxonomy.whitelist_text, /carambola_sem_estoque/);

    // 2) Filtro por rede (?network=mambo): retorna apenas Filé Mignon (4 SKUs no Mambo)
    const mamboRes = await fetch(
      `${server.baseUrl}/api/prompts/active?app=mobile&include_taxonomy=true&network=mambo`,
    );
    assert.equal(mamboRes.status, 200);
    const mamboBody = (await mamboRes.json()) as {
      taxonomy: {
        total: number;
        network: string | null;
        nodes: Array<{ product_type_key: string; sku_count?: number }>;
      };
    };
    assert.equal(mamboBody.taxonomy.network, 'mambo');
    assert.equal(mamboBody.taxonomy.total, 1);
    assert.equal(mamboBody.taxonomy.nodes[0]?.product_type_key, 'carnes_bovinas__file_mignon');
    assert.equal(mamboBody.taxonomy.nodes[0]?.sku_count, 4);

    // 3) Opt-out (?in_stock_only=false): devolve todos os 3 nós do catálogo
    const allRes = await fetch(
      `${server.baseUrl}/api/prompts/active?app=mobile&include_taxonomy=true&in_stock_only=false`,
    );
    assert.equal(allRes.status, 200);
    const allBody = (await allRes.json()) as {
      taxonomy: { total: number; in_stock_only: boolean; stock_filter_applied: boolean };
    };
    assert.equal(allBody.taxonomy.in_stock_only, false);
    assert.equal(allBody.taxonomy.stock_filter_applied, false);
    assert.equal(allBody.taxonomy.total, 3);

    // 4) Rede inválida -> 400
    const badNet = await fetch(
      `${server.baseUrl}/api/prompts/active?app=mobile&include_taxonomy=true&network=rede_falsa`,
    );
    assert.equal(badNet.status, 400);

    // 5) Falha no índice de estoque -> degrada sem erro para lista completa da taxonomia
    failStock = true;
    const fallbackRes = await fetch(
      `${server.baseUrl}/api/prompts/active?app=mobile&include_taxonomy=true`,
    );
    assert.equal(fallbackRes.status, 200);
    const fallbackBody = (await fallbackRes.json()) as {
      taxonomy: { total: number; stock_filter_applied: boolean };
    };
    assert.equal(fallbackBody.taxonomy.stock_filter_applied, false);
    assert.equal(fallbackBody.taxonomy.total, 3);
  } finally {
    await server.close();
  }
});

test('Prompts padrão não referenciam coleções/rotas aposentadas e mobile_discovery_occasion proíbe texto livre', () => {
  const occasion = getPromptDefaultDefinition('mobile_discovery_occasion');
  assert.equal(occasion.model, 'gemini-3.5-flash-lite');
  assert.match(occasion.system_instruction, /ZERO TEXTO LIVRE|texto livre fora da whitelist/i);
  assert.match(occasion.user_template, /ESTOQUE ATIVO/i);

  const nfText = getPromptDefaultDefinition('core_nf_text_extract');
  assert.equal(nfText.model, 'gemini-3.5-flash-lite');

  for (const key of PROMPT_REGISTRY_KEYS) {
    const def = getPromptDefaultDefinition(key);
    assert.doesNotMatch(
      `${def.description}\n${def.system_instruction}\n${def.user_template}\n${def.deprecation_note ?? ''}\n${def.replacement_endpoint ?? ''}`,
      /product_similarity_edges|market_price_cache|supermarket_depara|store_ean_index|\/api\/discovery\/|Taxonomia Mestre/i,
      `Prompt ${key} não deve referenciar coleções, rotas ou termos aposentados.`,
    );
  }
});

test('Fase 2 (Bloco 4) — core_curation_classify e core_taxonomy_commercial_enrich alinhados à Taxonomia 285 e 3 prompts protegidos intocados', () => {
  const curation = getPromptDefaultDefinition('core_curation_classify');
  // Novos 4 cortes bovinos (substituindo cortes_churrasco como destino)
  for (const key of [
    'carnes_bovinas__picanha',
    'carnes_bovinas__ancho_chorizo',
    'carnes_bovinas__fraldinha_maminha',
    'carnes_bovinas__costela_bovina',
    'vinhos_e_espumantes__vinho_rose',
    'vinhos_e_espumantes__vinho_outros_licorosos',
    'cervejas__cerveja_sem_alcool',
    'cervejas__cerveja_leve_low_carb_sem_gluten',
    'cervejas__cerveja_pilsen',
    'cervejas__cerveja_lager_puro_malte',
    'cervejas__cerveja_artesanal_ipa',
    'cervejas__cerveja_trigo_weiss_witbier',
    'cervejas__cerveja_escura_stout_malzbier',
    'cervejas__cerveja_pale_amber_red_vienna',
    'cervejas__cerveja_belga_abadia_blond',
    'cervejas__cerveja_outras_especiais',
    'destilados_e_drinks__gin',
    'destilados_e_drinks__vodka',
    'destilados_e_drinks__whisky',
    'destilados_e_drinks__cachaca',
    'destilados_e_drinks__licor_aperitivo',
    'destilados_e_drinks__bebida_mista_pronta',
    'destilados_e_drinks__destilado',
  ]) {
    assert.ok(
      curation.system_instruction.includes(key),
      `core_curation_classify deve conter a chave canônica ${key}`,
    );
  }
  // Regras críticas 7, 15, 16, 17 e 18 preservadas
  assert.match(curation.system_instruction, /7\. REGRAS NEGATIVAS E ANTI-CONTAMINAÇÃO/);
  assert.match(curation.system_instruction, /15\. WHITELIST CANÔNICA ESTRITA/);
  assert.match(curation.system_instruction, /16\. SEPARAÇÃO CONCEITUAL DE IDENTIDADE/);
  assert.match(curation.system_instruction, /17\. EXCLUSIVIDADE DE SUBTIPO/);
  assert.match(curation.system_instruction, /18\. FORA DE ESCOPO DE SUPERMERCADO/);

  const enrich = getPromptDefaultDefinition('core_taxonomy_commercial_enrich');
  assert.match(enrich.system_instruction, /negative_keywords/);
  assert.ok(enrich.system_instruction.includes('carnes_bovinas__picanha'));
  assert.ok(enrich.system_instruction.includes('vinhos_e_espumantes__vinho_rose'));
  assert.ok(enrich.system_instruction.includes('cervejas__cerveja_leve_low_carb_sem_gluten'));
  assert.ok(enrich.system_instruction.includes('destilados_e_drinks__bebida_mista_pronta'));
  assert.ok(!enrich.system_instruction.includes('carnes_bovinas__cortes_churrasco'));

  // 3 prompts protegidos intocados
  const cleanName = getPromptDefaultDefinition('core_semantic_clean_name');
  assert.match(cleanName.system_instruction, /Expanda abreviações de cupom fiscal NFC-e/);
  const mediaOcr = getPromptDefaultDefinition('core_nf_media_ocr');
  assert.match(mediaOcr.system_instruction, /is_fiscal_receipt: false e itens: \[\]/);
  const textExtract = getPromptDefaultDefinition('core_nf_text_extract');
  assert.match(textExtract.system_instruction, /is_fiscal_receipt: false e itens: \[\]/);
});


