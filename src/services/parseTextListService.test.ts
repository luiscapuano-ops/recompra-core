import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { createParseTextListRouter } from '../functions/parseTextListRoutes.ts';
import type { DiscoveryTaxonomyNode } from './discoveryGraphService.ts';
import {
  DEFAULT_PARSE_TEXT_LIST_MAX_ITEMS,
  normalizeParsedQuantityAndUnit,
  parseSingleSegmentDeterministically,
  parseTextList,
  parseTextListDeterministic,
  runGeminiParseTextListModel,
  type ParseTextListModelRunnerInput,
} from './parseTextListService.ts';
import {
  getPromptDefaultDefinition,
  InMemoryPromptRegistryStore,
} from './promptRegistryService.ts';

function buildSampleTaxonomyNodes(): DiscoveryTaxonomyNode[] {
  return [
    {
      product_type_key: 'frutas__banana_nanica',
      display_name: 'Banana Nanica',
      product_type_label: 'Banana Nanica',
      produto_generico: 'Banana Nanica',
      culinary_form_class: 'fresh_produce',
      category: 'Hortifrúti',
      subcategoria: 'Frutas',
      storage_location: 'Bancada/Fruteira',
      functional_family: 'frutas',
      search_aliases: ['banana nanica', 'banana caturra'],
      negative_keywords: ['chips', 'passa', 'doce', 'bananada'],
    },
    {
      product_type_key: 'laticinios_uht__leite_uht',
      display_name: 'Leite Integral / UHT',
      product_type_label: 'Leite Integral / UHT',
      produto_generico: 'Leite Integral',
      culinary_form_class: 'dairy_liquid',
      category: 'Frios e laticínios',
      subcategoria: 'Laticínios UHT',
      storage_location: 'Despensa/Armário',
      functional_family: 'leite',
      search_aliases: ['leite integral', 'leite desnatado', 'leite semidesnatado', 'leite uht'],
      negative_keywords: ['condensado', 'coco', 'creme', 'po'],
    },
    {
      product_type_key: 'ingredientes_culinarios__leite_de_coco',
      display_name: 'Leite de Coco',
      product_type_label: 'Leite de Coco',
      produto_generico: 'Leite de Coco',
      culinary_form_class: 'culinary_liquid',
      category: 'Despensa e mercearia',
      subcategoria: 'Ingredientes Culinários',
      storage_location: 'Despensa/Armário',
      functional_family: 'culinaria',
      search_aliases: ['leite de coco'],
      negative_keywords: [],
    },
    {
      product_type_key: 'carnes_bovinas__carne_moida',
      display_name: 'Carne Moída Bovina',
      product_type_label: 'Carne Moída Bovina',
      produto_generico: 'Carne Moída',
      culinary_form_class: 'raw_meat',
      category: 'Carnes, aves e pescados',
      subcategoria: 'Carnes Bovinas',
      storage_location: 'Geladeira',
      functional_family: 'carnes',
      search_aliases: ['carne moida', 'patinho moido', 'acem moido'],
      negative_keywords: ['vegetal', 'soja', 'plant'],
    },
    {
      product_type_key: 'ovos__ovos_frescos',
      display_name: 'Ovos',
      product_type_label: 'Ovos',
      produto_generico: 'Ovos',
      culinary_form_class: 'eggs',
      category: 'Frios e laticínios',
      subcategoria: 'Ovos',
      storage_location: 'Geladeira',
      functional_family: 'ovos',
      search_aliases: ['ovo', 'ovos', 'ovo branco', 'ovo caipira'],
      negative_keywords: ['pascoa', 'chocolate', 'codorna'],
    },
    {
      product_type_key: 'manteigas_e_margarinas__manteiga',
      display_name: 'Manteiga',
      product_type_label: 'Manteiga',
      produto_generico: 'Manteiga',
      culinary_form_class: 'dairy_fat',
      category: 'Frios e laticínios',
      subcategoria: 'Manteigas e Margarinas',
      storage_location: 'Geladeira',
      functional_family: 'manteiga',
      search_aliases: ['manteiga com sal', 'manteiga sem sal'],
      negative_keywords: ['pipoca', 'biscoito', 'amendoim', 'cacau'],
    },
    {
      product_type_key: 'iogurtes__petit_suisse',
      display_name: 'Petit Suisse',
      product_type_label: 'Petit Suisse',
      produto_generico: 'Petit Suisse',
      culinary_form_class: 'dairy_dessert',
      category: 'Frios e laticínios',
      subcategoria: 'Iogurtes',
      storage_location: 'Geladeira',
      functional_family: 'iogurtes',
      search_aliases: ['petit suisse', 'danoninho', 'chambinho'],
      negative_keywords: [],
    },
    {
      product_type_key: 'conservas_vegetais__tomate_pelado',
      display_name: 'Tomate Pelado',
      product_type_label: 'Tomate Pelado',
      produto_generico: 'Tomate Pelado',
      culinary_form_class: 'canned_vegetable',
      category: 'Despensa e mercearia',
      subcategoria: 'Conservas Vegetais',
      storage_location: 'Despensa/Armário',
      functional_family: 'conservas',
      search_aliases: ['tomate pelado', 'tomate pelati'],
      negative_keywords: [],
    },
    {
      product_type_key: 'plant_based__proteina_vegetal_congelada',
      display_name: 'Proteína Vegetal Congelada',
      product_type_label: 'Proteína Vegetal Congelada',
      produto_generico: 'Proteína Vegetal Congelada',
      culinary_form_class: 'plant_protein',
      category: 'Congelados e pratos prontos',
      subcategoria: 'Plant-Based',
      storage_location: 'Freezer',
      functional_family: 'plant_based',
      search_aliases: ['hamburguer vegetal', 'carne vegetal', 'fazenda futuro'],
      negative_keywords: [],
    },
    {
      product_type_key: 'alimentos_pet__petisco_sache_gatos',
      display_name: 'Petisco / Sachê para Gatos',
      product_type_label: 'Petisco / Sachê para Gatos',
      produto_generico: 'Petisco para Gatos',
      culinary_form_class: 'pet_food',
      category: 'Pet',
      subcategoria: 'Alimentos Pet',
      storage_location: 'Despensa/Armário',
      functional_family: 'pet',
      search_aliases: ['petisco gato', 'sache gato'],
      negative_keywords: ['chocolate', 'kopenhagen'],
    },
    {
      product_type_key: 'chocolates_e_doces__chocolate',
      display_name: 'Chocolate',
      product_type_label: 'Chocolate',
      produto_generico: 'Chocolate',
      culinary_form_class: 'confectionery',
      category: 'Despensa e mercearia',
      subcategoria: 'Chocolates e Doces',
      storage_location: 'Despensa/Armário',
      functional_family: 'doces',
      search_aliases: ['chocolate ao leite', 'chocolate meio amargo', 'lingua de gato'],
      negative_keywords: ['leite', 'achocolatado'],
    },
    {
      product_type_key: 'utilidades_domesticas__bazar_nao_recorrente',
      display_name: 'Bazar Não Recorrente',
      product_type_label: 'Bazar Não Recorrente',
      produto_generico: 'Bazar Não Recorrente',
      culinary_form_class: 'non_food',
      category: 'Bazar',
      subcategoria: 'Utilidades Domésticas',
      storage_location: 'Despensa/Armário',
      functional_family: 'bazar',
      search_aliases: ['vela'],
      negative_keywords: [],
    },
  ];
}

async function startTestServer(router: express.Router): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = express();
  app.use(express.json());
  app.use('/api/parse-text-list', router);

  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test('core_parse_text_list segue exatamente o padrão arquitetural de mobile_discovery_occasion', () => {
  const def = getPromptDefaultDefinition('core_parse_text_list');
  assert.equal(def.model, 'gemini-3.5-flash-lite');
  assert.equal(def.temperature, 0);
  assert.ok(def.response_schema, 'core_parse_text_list deve declarar response_schema');
  assert.ok(def.user_template.includes('{{taxonomy_whitelist}}'));
  assert.ok(def.user_template.includes('{{raw_text}}'));
  assert.ok(def.user_template.includes('{{max_items}}'));
});

test('normalizeParsedQuantityAndUnit converte gramas -> kg e ml -> l e sanitiza unidades canônicas', () => {
  assert.deepEqual(normalizeParsedQuantityAndUnit(700, 'g'), { quantity: 0.7, unit: 'kg' });
  assert.deepEqual(normalizeParsedQuantityAndUnit('500', 'ml'), { quantity: 0.5, unit: 'l' });
  assert.deepEqual(normalizeParsedQuantityAndUnit('1,5', 'kg'), { quantity: 1.5, unit: 'kg' });
  assert.deepEqual(normalizeParsedQuantityAndUnit(2, 'caixas'), { quantity: 2, unit: 'un' });
  assert.deepEqual(normalizeParsedQuantityAndUnit(0, 'un'), { quantity: 1, unit: 'un' });
});

test('parseTextList (caminho LLM): aplica whitelist estrita, converte medidas, resgata chave determinística e bloqueia alucinação', async () => {
  const promptStore = new InMemoryPromptRegistryStore();
  let capturedInput: ParseTextListModelRunnerInput | null = null;

  const result = await parseTextList(
    {
      rawText: '700g banana nanica\n500ml leite de coco\n1 bandeja danoninho\n1 vela de lavanda',
      maxItems: 10,
    },
    {
      promptStore,
      listTaxonomyNodes: async () => buildSampleTaxonomyNodes(),
      modelRunner: async (input) => {
        capturedInput = input;
        return {
          items: [
            {
              rawText: '700g banana nanica',
              term: 'banana nanica',
              quantity: 700,
              unit: 'g',
              hint: '',
              product_type_key: 'frutas__banana_nanica',
            },
            {
              rawText: '500ml leite de coco',
              term: 'leite de coco',
              quantity: 500,
              unit: 'ml',
              hint: 'null',
              product_type_key: 'ingredientes_culinarios_leite_de_coco', // separador simples -> resgatado!
            },
            {
              rawText: '1 bandeja danoninho',
              term: 'danoninho',
              quantity: 1,
              unit: 'un',
              hint: 'bandeja',
              product_type_key: 'chave_inventada__que_nao_existe', // alucinação -> resgatada deterministicamente!
            },
            {
              rawText: '1 vela de lavanda',
              term: 'vela de lavanda',
              quantity: 1,
              unit: 'un',
              hint: 'lavanda',
              product_type_key: 'utilidades_domesticas__bazar_nao_recorrente', // bazar não cotável excluído -> null
            },
          ],
        };
      },
    },
  );

  assert.ok(capturedInput);
  assert.equal((capturedInput as ParseTextListModelRunnerInput).model, 'gemini-3.5-flash-lite');
  assert.equal(
    (capturedInput as ParseTextListModelRunnerInput).user_prompt.includes(
      'utilidades_domesticas__bazar_nao_recorrente',
    ),
    false,
    'bazar não cotável não deve entrar na whitelist enviada ao LLM',
  );

  assert.equal(result.source, 'llm');
  assert.deepEqual(
    result.items.map(({ rawText, term, quantity, unit, hint, product_type_key }) => ({
      rawText,
      term,
      quantity,
      unit,
      hint,
      product_type_key,
    })),
    [
      {
        rawText: '700g banana nanica',
        term: 'banana nanica',
        quantity: 0.7,
        unit: 'kg',
        hint: null,
        product_type_key: 'frutas__banana_nanica',
      },
      {
        rawText: '500ml leite de coco',
        term: 'leite de coco',
        quantity: 0.5,
        unit: 'l',
        hint: null,
        product_type_key: 'ingredientes_culinarios__leite_de_coco',
      },
      {
        rawText: '1 bandeja danoninho',
        term: 'danoninho',
        quantity: 1,
        unit: 'un',
        hint: 'bandeja',
        product_type_key: 'iogurtes__petit_suisse',
      },
      {
        rawText: '1 vela de lavanda',
        term: 'vela de lavanda',
        quantity: 1,
        unit: 'un',
        hint: 'lavanda',
        product_type_key: null,
      },
    ],
  );
  assert.equal(result.items[0]?.unit_measure, '700g');
  assert.equal(result.items[1]?.unit_measure, '500ml');
});

test('parseTextList (fallback determinístico): degrada com source="fallback" em erro do LLM e interpreta WhatsApp + receita com guardrails', async () => {
  const promptStore = new InMemoryPromptRegistryStore();
  const whatsappText = [
    '[14:22, 28/12/2026] Maria: Oi amor!',
    'Lista de compras:',
    '- 700g banana nanica (bem madura)',
    '• 1,5 kg de carne moída, 500ml leite de coco e 1 dúzia de ovos',
    '2 colheres de sopa de manteiga',
    '1 lata tomate pelati',
    '2 caixas hambúrguer fazenda futuro',
    '1 chocolate língua de gato kopenhagen',
    'Obrigado!',
  ].join('\n');

  const result = await parseTextList(
    { rawText: whatsappText },
    {
      promptStore,
      listTaxonomyNodes: async () => buildSampleTaxonomyNodes(),
      modelRunner: async () => {
        throw new Error('503 upstream timeout');
      },
    },
  );

  assert.equal(result.source, 'fallback');
  assert.equal(result.items.length, 8);

  assert.equal(result.items[0]?.rawText, '700g banana nanica (bem madura)');
  assert.equal(result.items[0]?.term, 'banana nanica');
  assert.equal(result.items[0]?.quantity, 0.7);
  assert.equal(result.items[0]?.unit, 'kg');
  assert.equal(result.items[0]?.hint, 'bem madura');
  assert.equal(result.items[0]?.product_type_key, 'frutas__banana_nanica');
  assert.equal(result.items[0]?.unit_measure, '700g');

  assert.equal(result.items[1]?.quantity, 1.5);
  assert.equal(result.items[1]?.unit, 'kg');
  assert.equal(result.items[1]?.product_type_key, 'carnes_bovinas__carne_moida');

  assert.equal(result.items[2]?.quantity, 0.5);
  assert.equal(result.items[2]?.unit, 'l');
  assert.equal(result.items[2]?.product_type_key, 'ingredientes_culinarios__leite_de_coco');

  assert.equal(result.items[3]?.quantity, 12);
  assert.equal(result.items[3]?.unit, 'un');
  assert.equal(result.items[3]?.product_type_key, 'ovos__ovos_frescos');

  assert.equal(result.items[4]?.term, 'manteiga');
  assert.equal(result.items[4]?.hint, '2 colheres de sopa');
  assert.equal(result.items[4]?.product_type_key, 'manteigas_e_margarinas__manteiga');

  assert.equal(result.items[5]?.product_type_key, 'conservas_vegetais__tomate_pelado');
  assert.equal(result.items[6]?.product_type_key, 'plant_based__proteina_vegetal_congelada');
  assert.notEqual(
    result.items[7]?.product_type_key,
    'alimentos_pet__petisco_sache_gatos',
    'chocolate língua de gato nunca pode vazar para petisco de gatos',
  );
  assert.equal(result.items[7]?.product_type_key, 'chocolates_e_doces__chocolate');
});

test('parseTextList respeita maxItems (default 40 e custom) e parseSingleSegmentDeterministically suporta quantidade no sufixo', () => {
  const nodes = buildSampleTaxonomyNodes();
  const suffixItem = parseSingleSegmentDeterministically('banana nanica 700g');
  assert.deepEqual(suffixItem, {
    rawText: 'banana nanica 700g',
    term: 'banana nanica',
    quantity: 0.7,
    unit: 'kg',
    hint: null,
  });

  const fiftyLines = Array.from({ length: 50 }, (_, idx) => `${idx + 1}. banana nanica`).join('\n');
  const defaultCapped = parseTextListDeterministic(fiftyLines, nodes);
  assert.equal(defaultCapped.length, DEFAULT_PARSE_TEXT_LIST_MAX_ITEMS);

  const customCapped = parseTextListDeterministic(fiftyLines, nodes, 5);
  assert.equal(customCapped.length, 5);
});

test('runGeminiParseTextListModel usa Interactions API (store: false, response_format JSON) e registra telemetria', async () => {
  const telemetryEvents: Array<Record<string, unknown>> = [];
  let capturedInteractionPayload: Record<string, unknown> | null = null;

  const output = await runGeminiParseTextListModel(
    {
      model: 'gemini-3.5-flash-lite',
      temperature: 0,
      system_instruction: 'sys',
      user_prompt: 'usr',
      response_schema: { type: 'object', properties: { items: { type: 'array' } } },
    },
    {
      executeGemini: async (op) => {
        const fakeAi = {
          interactions: {
            create: async (payload: Record<string, unknown>) => {
              capturedInteractionPayload = payload;
              return {
                output_text: JSON.stringify({
                  items: [
                    {
                      rawText: '700g banana nanica',
                      term: 'banana nanica',
                      quantity: 0.7,
                      unit: 'kg',
                      hint: '',
                      product_type_key: 'frutas__banana_nanica',
                    },
                  ],
                }),
              };
            },
          },
        };
        const value = await op(fakeAi as never, {
          config: {} as never,
          usedStandardFallback: false,
        });
        return { configured: true, value, usedStandardFallback: false };
      },
      recordTelemetry: (event) => {
        telemetryEvents.push(event as unknown as Record<string, unknown>);
      },
    },
  );

  assert.ok(capturedInteractionPayload);
  assert.equal((capturedInteractionPayload as Record<string, unknown>).model, 'gemini-3.5-flash-lite');
  assert.equal((capturedInteractionPayload as Record<string, unknown>).store, false);
  assert.equal(output.items.length, 1);
  assert.equal(telemetryEvents.length, 1);
  assert.equal(telemetryEvents[0]?.operation, 'parse_text_list');
  assert.equal(telemetryEvents[0]?.ok, true);
});

test('POST /api/parse-text-list exige Bearer auth (401), valida payload (400) e retorna JSON estrito (200)', async () => {
  const promptStore = new InMemoryPromptRegistryStore();
  const router = createParseTextListRouter({
    apiToken: 'test-core-token',
    verifyFirebaseIdToken: async (tok) =>
      tok === 'valid-firebase-token' ? { uid: 'uid-123', email: 'user@test.dev' } : null,
    promptStore,
    listTaxonomyNodes: async () => buildSampleTaxonomyNodes(),
    modelRunner: async () => ({
      items: [
        {
          rawText: '700g banana nanica',
          term: 'banana nanica',
          quantity: 0.7,
          unit: 'kg',
          hint: '',
          product_type_key: 'frutas__banana_nanica',
        },
      ],
    }),
    allowedOrigins: ['https://recompra.app'],
  });

  const server = await startTestServer(router);
  try {
    // 1) Sem Authorization -> 401
    const unauth = await fetch(`${server.baseUrl}/api/parse-text-list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawText: '700g banana nanica' }),
    });
    assert.equal(unauth.status, 401);

    // 2) Payload vazio -> 400
    const badBody = await fetch(`${server.baseUrl}/api/parse-text-list`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-firebase-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ rawText: '   ' }),
    });
    assert.equal(badBody.status, 400);

    // 3) Sucesso com Firebase token + CORS estrito -> 200 com contrato JSON exato
    const okRes = await fetch(`${server.baseUrl}/api/parse-text-list`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-firebase-token',
        Origin: 'https://recompra.app',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ rawText: '700g banana nanica', maxItems: 40 }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('access-control-allow-origin'), 'https://recompra.app');

    const body = (await okRes.json()) as {
      source: string;
      items: Array<Record<string, unknown>>;
    };
    assert.deepEqual(Object.keys(body).sort(), ['items', 'source']);
    assert.equal(body.source, 'llm');
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0]?.rawText, '700g banana nanica');
    assert.equal(body.items[0]?.term, 'banana nanica');
    assert.equal(body.items[0]?.quantity, 0.7);
    assert.equal(body.items[0]?.unit, 'kg');
    assert.equal(body.items[0]?.hint, null);
    assert.equal(body.items[0]?.product_type_key, 'frutas__banana_nanica');
    assert.equal(body.items[0]?.unit_measure, '700g');
    assert.ok(
      body.items[0]?.intent_mode === 'specific_product' ||
        body.items[0]?.intent_mode === 'generic_gondola',
    );
  } finally {
    await server.close();
  }
});
