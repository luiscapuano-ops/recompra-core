import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import {
  InMemoryRecompraRepository,
  mergeNormalizedItemPreservingOverride,
  sanitizeFirestoreDocId,
  type NormalizedItemRecord,
  type PurchaseRecord,
  type RepurchasePreferenceRecord,
} from './firestoreRepo.ts';
import {
  isGlobalCatalogEntryCoherentWithReceiptItem,
  reclassifyPurchasesChronologically,
  runReprocessPipeline,
} from './reprocessPipeline.ts';
import {
  createCoreHttpRouter,
  createIngestPreviewHandler,
  createReprocessHandler,
  createUrgencyEvaluateHandler,
} from '../functions/http.ts';
import {
  createIngestPurchaseHandler,
  InMemoryIngestPurchaseStore,
} from '../functions/ingestPurchase.ts';
import {
  buildMarketCacheKey,
  type MarketCacheEntry,
  type MarketPriceRecord,
} from '../engines/marketCache.ts';

interface MockResponseCapture {
  statusCode: number;
  body: unknown;
}

function createMockReqRes(
  body: unknown,
  headers?: Record<string, string>,
): { req: Request; res: Response; capture: MockResponseCapture } {
  const capture: MockResponseCapture = { statusCode: 200, body: undefined };
  const normalizedHeaders = new Map<string, string>();
  for (const [k, v] of Object.entries(headers ?? {})) {
    normalizedHeaders.set(k.toLowerCase(), v);
  }

  const req = {
    body,
    header(name: string): string | undefined {
      return normalizedHeaders.get(name.toLowerCase());
    },
  } as unknown as Request;

  const res = {
    status(code: number) {
      capture.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      capture.body = payload;
      return this;
    },
  } as unknown as Response;

  return { req, res, capture };
}

describe('Etapa 3 — Repositório e Proteção de manual_override (src/jobs/firestoreRepo.ts)', () => {
  it('sanitiza document IDs removendo separadores de caminho e preserva manual_override === true', async () => {
    assert.equal(sanitizeFirestoreDocId('../compras/item 01'), 'compras_item_01');

    const repo = new InMemoryRecompraRepository();
    const curatedItem: NormalizedItemRecord = {
      id: 'compra_1__0__cerveja_heineken_6x350ml',
      purchase_id: 'compra_1',
      data_emissao: '2026-11-20T10:00:00.000Z',
      ingestion: {
        descricao_original: 'CERV HEINEKEN 6X350ML',
        descricao_higienizada: 'CERV HEINEKEN 6X350ML',
        descricao_normalizada_salva: 'CERVEJA HEINEKEN 6X350ML',
        descricao_planilha_segura: 'CERVEJA HEINEKEN 6X350ML',
        chave_compacta_descricao: 'cerveja_heineken_6x350ml',
        chave_store_scoped: 'store_global::cerveja_heineken_6x350ml',
        embalagem: {
          unidade: 'ML',
          quantidade: 1,
          peso_ou_volume_unitario: 350,
          multipack: { is_multipack: true, pack_quantity: 6 },
        },
        abreviacoes_expandidas: ['CERV'],
        descartado_como_ruido: false,
      },
      taxonomy: {
        categoria_macro: 'Bebidas',
        subcategoria: 'Cervejas Especiais',
        produto_generico: 'Cerveja Premium',
        product_type_key: 'bebidas.cerveja_premium',
        product_type_label: 'Cerveja Premium Curada',
        sku_ean: { ean: '78936683' },
        onde_guardamos_efetivo: 'Adega / Bar',
        manual_override: true,
      },
      taxonomy_source: 'manual_override',
      blocked_cross_links: [],
      needs_curation: false,
      unidade_efetiva: 'UN',
      quantidade_normalizada: 1,
      is_weighable_kg: false,
      trava_anti_fracao_aplicada: false,
      preco_unitario_efetivo: 39.9,
      manual_override: true,
      updated_at: '2026-11-20T10:00:00.000Z',
    };

    await repo.upsertNormalizedItem(curatedItem);

    const derivedAttempt: NormalizedItemRecord = {
      ...curatedItem,
      taxonomy: {
        categoria_macro: 'Bebidas',
        subcategoria: 'Cervejas',
        produto_generico: 'Cerveja',
        product_type_key: 'bebidas.cerveja',
        product_type_label: 'Cerveja',
        sku_ean: { ean: '78936683' },
        onde_guardamos_efetivo: 'Geladeira',
        manual_override: false,
      },
      taxonomy_source: 'semantic_core',
      manual_override: false,
      preco_unitario_efetivo: 41.5,
      updated_at: '2026-11-28T10:00:00.000Z',
    };

    const merged = mergeNormalizedItemPreservingOverride(curatedItem, derivedAttempt);
    assert.equal(merged.action, 'preserved_override');
    assert.equal(merged.preserved_override, true);
    assert.equal(merged.record.taxonomy.product_type_key, 'bebidas.cerveja_premium');
    assert.equal(merged.record.taxonomy.onde_guardamos_efetivo, 'Adega / Bar');
    assert.equal(merged.record.preco_unitario_efetivo, 41.5);
  });
});

describe('Etapa 3 — Orquestração e Idempotência do Pipeline (src/jobs/reprocessPipeline.ts)', () => {
  it('orquestra todos os motores 2A/2B, respeita manual_override, bloqueia cross-link, usa cache fallback e garante idempotência', async () => {
    const referenceDate = '2026-11-28T12:00:00.000Z';
    const refMs = Date.parse(referenceDate);

    const existingManualPref: RepurchasePreferenceRecord = {
      id: 'lavanderia__sabao_em_po',
      product_type_key: 'lavanderia__sabao_em_po',
      display_name: 'Sabão em Pó Curado',
      categoria_macro: 'Limpeza e lavanderia',
      subcategoria: 'Lavanderia Premium',
      produto_generico: 'Sabão em Pó',
      product_type_label: 'Sabão em Pó Curado',
      onde_guardamos_efetivo: 'Área de Serviço',
      manual_override: true,
      manual_feedback: 'quero_comprar',
      average_cycle_days: 15,
      days_until_next: 2,
      has_subsequent_purchase: false,
      urgency_status: 'buy_now',
      last_purchase_date: '2026-11-10T12:00:00.000Z',
      updated_at: '2026-11-10T12:00:00.000Z',
    };

    const orphanPref: RepurchasePreferenceRecord = {
      id: 'orfao_sem_nome',
      product_type_key: 'diversos__orfao',
      display_name: null,
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Diversos',
      produto_generico: 'Órfão',
      product_type_label: 'Órfão',
      onde_guardamos_efetivo: 'Despensa',
      manual_override: false,
      average_cycle_days: 14,
      days_until_next: 1,
      has_subsequent_purchase: false,
      urgency_status: 'soon',
      updated_at: '2026-11-10T12:00:00.000Z',
    };

    const purchase: PurchaseRecord = {
      id: 'nfce_2026_001',
      cnpj_emissor: '12.345.678/0001-99',
      data_emissao: '2026-11-27T12:00:00.000Z',
      itens: [
        {
          descricao_raw:
            'SEFAZ-SP DOCUMENTO AUXILIAR DA NOTA FISCAL DE CONSUMIDOR ELETRONICA CNPJ 12.345.678/0001-99',
        },
        {
          descricao_raw: 'BATATA CHIPS RUFFLES 115G',
          unidade_raw: 'KG',
          quantidade: 0.115,
          valor_unitario: 12.99,
          valor_total: 12.99,
        },
        {
          descricao_raw: 'LIMAO TAHITI KG',
          unidade_raw: 'KG',
          quantidade: 0.65,
          valor_unitario: 7.9,
        },
        {
          descricao_raw: 'SAB PO OMO 1KG',
          unidade_raw: 'UN',
          quantidade: 1,
          valor_unitario: 24.9,
          valor_total: 24.9,
        },
      ],
    };

    const cacheKey = buildMarketCacheKey('carrefour', 'lavanderia__sabao_em_po');
    const cacheMap = new Map<string, MarketCacheEntry<MarketPriceRecord>>([
      [
        cacheKey,
        {
          cachedAt: refMs - 2 * 60 * 60 * 1000, // 2h atrás (válido)
          data: {
            market: 'carrefour',
            product_type_key: 'lavanderia__sabao_em_po',
            price: 21.9,
            pack_units: 1,
          },
        },
      ],
    ]);

    const repo = new InMemoryRecompraRepository({
      purchases: [purchase],
      repurchasePreferences: [existingManualPref, orphanPref],
      catalogReferences: {
        limao_tahiti_kg: {
          source: 'legacy',
          categoria_macro: 'Bebidas',
          subcategoria: 'Bebidas Proteicas',
          produto_generico: 'Bebida Proteica',
          product_type_key: 'bebidas.bebida_proteica',
          product_type_label: 'Bebida Proteica',
        },
      },
    });

    // Dry run não deve gravar nada no repositório
    const dryResult = await runReprocessPipeline(
      {
        dry_run: true,
        reference_date: referenceDate,
        target_market: 'carrefour',
      },
      {
        repo,
        marketCacheMap: cacheMap,
        marketFetchFn: async () => {
          throw new Error('429 Too Many Requests');
        },
      },
    );

    assert.equal(dryResult.dry_run, true);
    assert.equal(dryResult.summary.noise_discarded, 1);
    assert.equal(dryResult.summary.items_processed, 3);
    assert.equal(dryResult.summary.items_persisted, 0);
    assert.equal(repo.normalizedItems.size, 0);

    // Execução real com idempotency_key
    const realResult = await runReprocessPipeline(
      {
        dry_run: false,
        idempotency_key: 'run_nfce_2026_001',
        reference_date: referenceDate,
        target_market: 'carrefour',
      },
      {
        repo,
        marketCacheMap: cacheMap,
        marketFetchFn: async () => {
          throw new Error('429 Too Many Requests');
        },
      },
    );

    assert.equal(realResult.idempotent_replay, false);
    assert.equal(realResult.summary.noise_discarded, 1);
    assert.equal(realResult.summary.items_processed, 3);
    assert.equal(realResult.summary.items_persisted, 3);
    assert.equal(realResult.summary.cross_links_blocked, 1);
    assert.equal(realResult.summary.overrides_preserved, 1);
    assert.equal(realResult.summary.orphan_preferences_discarded, 1);
    assert.equal(realResult.summary.market_cache_fallbacks, 1);

    // Confirma trava anti-batata 115g
    const batataItem = realResult.processed_items.find((i) =>
      i.ingestion.descricao_normalizada_salva.includes('BATATA'),
    );
    assert.equal(batataItem?.unidade_efetiva, 'UN');
    assert.equal(batataItem?.quantidade_normalizada, 1);
    assert.equal(batataItem?.trava_anti_fracao_aplicada, true);

    // Confirma bloqueio de cross-link do Limão
    const limaoItem = realResult.processed_items.find((i) =>
      i.ingestion.descricao_normalizada_salva.includes('LIMAO'),
    );
    assert.equal(limaoItem?.taxonomy.product_type_key, 'frutas_citricas__limao_taiti');
    assert.equal(limaoItem?.taxonomy.onde_guardamos_efetivo, 'Fruteira');

    // Confirma preservação do manual_override em Sabão em Pó + expiração de buy_now por compra posterior + economia via cache
    const savedSabaoPref = await repo.getRepurchasePreference('lavanderia__sabao_em_po');
    assert.equal(savedSabaoPref?.manual_override, true);
    assert.equal(savedSabaoPref?.display_name, 'Sabão em Pó Curado');
    assert.equal(savedSabaoPref?.subcategoria, 'Lavanderia Premium');
    assert.equal(savedSabaoPref?.has_subsequent_purchase, true);
    assert.equal(savedSabaoPref?.urgency_status, 'not_needed');
    assert.equal(savedSabaoPref?.market_comparison?.source, 'cache_fallback');
    assert.equal(savedSabaoPref?.market_comparison?.savings?.savings_amount, 3);

    // Segunda execução com mesma idempotency_key faz replay idempotente
    const replayResult = await runReprocessPipeline(
      {
        dry_run: false,
        idempotency_key: 'run_nfce_2026_001',
        reference_date: referenceDate,
        target_market: 'carrefour',
      },
      { repo },
    );

    assert.equal(replayResult.idempotent_replay, true);
    assert.equal(replayResult.run_id, realResult.run_id);
  });
});

describe('Etapa 3 — Entrypoints HTTP com validação Zod (src/functions/http.ts)', () => {
  it('valida payload via Zod e retorna envelope JSON padronizado em /ingest-preview e /urgency-evaluate', () => {
    const ingestHandler = createIngestPreviewHandler();

    const invalid = createMockReqRes({ item: { descricao_raw: '' } });
    ingestHandler(invalid.req, invalid.res);
    assert.equal(invalid.capture.statusCode, 400);
    const invalidBody = invalid.capture.body as { ok: boolean; error: { code: string } };
    assert.equal(invalidBody.ok, false);
    assert.equal(invalidBody.error.code, 'VALIDATION_ERROR');

    const valid = createMockReqRes({
      item: {
        descricao_raw: 'REFRIG COCA COLA ZERO ACUC 2L',
        unidade_raw: 'UN',
        quantidade: 1,
        valor_unitario: 10.5,
      },
      market_price: 9.5,
      market_pack_units: 1,
    });
    ingestHandler(valid.req, valid.res);
    assert.equal(valid.capture.statusCode, 200);
    const validBody = valid.capture.body as {
      ok: boolean;
      data: {
        taxonomy: { taxonomy: { product_type_key: string } };
        symmetric_savings: { savings_amount: number };
      };
    };
    assert.equal(validBody.ok, true);
    assert.equal(validBody.data.taxonomy.taxonomy.product_type_key, 'refrigerantes__refrigerante');
    assert.equal(validBody.data.symmetric_savings.savings_amount, 1);

    const urgencyHandler = createUrgencyEvaluateHandler();
    const urgencyCall = createMockReqRes({
      preferences: [
        {
          product_type_key: 'bebidas.cafe',
          display_name: 'Café',
          days_until_next: 0,
          has_subsequent_purchase: false,
        },
        {
          product_type_key: 'outros.orfao',
          display_name: null,
          days_until_next: 0,
          has_subsequent_purchase: false,
        },
      ],
    });
    urgencyHandler(urgencyCall.req, urgencyCall.res);
    assert.equal(urgencyCall.capture.statusCode, 200);
    const urgencyBody = urgencyCall.capture.body as {
      ok: boolean;
      data: { clean_count: number; discarded_orphans: number };
    };
    assert.equal(urgencyBody.ok, true);
    assert.equal(urgencyBody.data.clean_count, 1);
    assert.equal(urgencyBody.data.discarded_orphans, 1);
  });

  it('protege escrita em /reprocess quando apiToken está configurado e executa com repo injetado', async () => {
    const repo = new InMemoryRecompraRepository();
    const handler = createReprocessHandler({
      getRepo: () => repo,
      apiToken: 'segredo-etapa3-teste',
    });

    const unauth = createMockReqRes({
      dry_run: false,
      purchases: [
        {
          id: 'c1',
          data_emissao: '2026-11-28T10:00:00.000Z',
          itens: [{ descricao_raw: 'QJO MUSS 200G', quantidade: 1, valor_unitario: 15 }],
        },
      ],
    });
    await handler(unauth.req, unauth.res);
    assert.equal(unauth.capture.statusCode, 401);

    const authed = createMockReqRes(
      {
        dry_run: false,
        idempotency_key: 'http_run_01',
        purchases: [
          {
            id: 'c1',
            data_emissao: '2026-11-28T10:00:00.000Z',
            itens: [{ descricao_raw: 'QJO MUSS 200G', quantidade: 1, valor_unitario: 15 }],
          },
        ],
      },
      { Authorization: 'Bearer segredo-etapa3-teste' },
    );
    await handler(authed.req, authed.res);
    assert.equal(authed.capture.statusCode, 200);
    const body = authed.capture.body as {
      ok: boolean;
      data: { summary: { items_persisted: number } };
    };
    assert.equal(body.ok, true);
    assert.equal(body.data.summary.items_persisted, 1);
  });

  it('reconstrói histórico cronologicamente (data_emissao ASC), bloqueia cross-link de catálogo, preserva manual_override e gera previsões Motor 3.0', () => {
    const coherenceBlocked = isGlobalCatalogEntryCoherentWithReceiptItem('LIMAO TAHITI KG', {
      categoria_macro: 'Bebidas',
      subcategoria: 'Bebidas Proteicas',
      product_type_key: 'bebidas.bebida_proteica',
    });
    assert.equal(coherenceBlocked.coherent, false);
    assert.equal(coherenceBlocked.blockedReasons.length > 0, true);

    const outOfOrderPurchases: PurchaseRecord[] = [
      {
        id: 'compra_b',
        data_emissao: '2026-11-20T10:00:00.000Z',
        estabelecimento: 'Pão de Açúcar',
        itens: [
          {
            descricao_raw: 'LEITE INTEGRAL PIRACANJUBA 1L',
            unidade_raw: 'UN',
            quantidade: 6,
            valor_unitario: 5.5,
          },
          {
            descricao_raw: 'LIMAO TAHITI KG',
            unidade_raw: 'KG',
            quantidade: 0.5,
            valor_unitario: 8.9,
          },
        ],
      },
      {
        id: 'compra_a',
        data_emissao: '2026-11-06T10:00:00.000Z',
        estabelecimento: 'Carrefour',
        itens: [
          {
            descricao_raw: 'SEFAZ-SP DANFE NFC-e CNPJ 12.345.678/0001-99',
          },
          {
            descricao_raw: 'LEITE INTEGRAL ITALAC 1L',
            unidade_raw: 'UN',
            quantidade: 6,
            valor_unitario: 5.2,
          },
        ],
      },
    ];

    const rebuild = reclassifyPurchasesChronologically({
      purchases: outOfOrderPurchases,
      referenceDate: '2026-11-28T12:00:00.000Z',
      catalogReferences: new Map([
        [
          'limao_tahiti_kg',
          {
            source: 'legacy',
            categoria_macro: 'Bebidas',
            subcategoria: 'Bebidas Proteicas',
            produto_generico: 'Bebida Proteica',
            product_type_key: 'bebidas.bebida_proteica',
            product_type_label: 'Bebida Proteica',
          },
        ],
      ]),
      existingPreferences: new Map([
        [
          'leites__leite',
          {
            id: 'leites__leite',
            product_type_key: 'leites__leite',
            display_name: 'Leite da Família',
            categoria_macro: 'Frios e laticínios',
            subcategoria: 'Leites',
            produto_generico: 'Leite',
            product_type_label: 'Leite da Família',
            onde_guardamos_efetivo: 'Geladeira',
            manual_override: true,
            custom_cycle_days: 10,
            average_cycle_days: 10,
            days_until_next: 2,
            has_subsequent_purchase: false,
            urgency_status: 'soon',
            updated_at: '2026-11-06T10:00:00.000Z',
          },
        ],
      ]),
    });

    // Ordenação estritamente cronológica
    assert.equal(rebuild.sorted_purchases[0]?.id, 'compra_a');
    assert.equal(rebuild.sorted_purchases[1]?.id, 'compra_b');
    assert.equal(rebuild.stats.noise_discarded, 1);
    assert.equal(rebuild.stats.items_processed, 3);
    assert.equal(rebuild.stats.cross_links_blocked, 1);
    assert.equal(rebuild.stats.distinct_product_types, 2);

    // Leite deve usar ciclo calibrado manualmente (10d) e display_name curado
    const leitePred = rebuild.predictions.find((p) => p.productTypeKey === 'leites__leite');
    assert.equal(leitePred?.displayName, 'Leite da Família');
    assert.equal(leitePred?.estimatedCycleDays, 10);
    assert.equal(leitePred?.cycleCalculationMode, 'calibrated');
    assert.equal(leitePred?.temporalWindowUsed, 'window_90d_burn_rate');

    // Limão deve ter bloqueado o cross-link e caído no prior de Hortifrúti (6d)
    const limaoPred = rebuild.predictions.find(
      (p) => p.productTypeKey === 'frutas_citricas__limao_taiti',
    );
    assert.equal(limaoPred?.estimatedCycleDays, 6);
    assert.equal(limaoPred?.temporalWindowUsed, 'category_prior');
  });
});

describe('POST /api/v1/ingest-purchase — Ingestão Automática e Idempotente (src/functions/ingestPurchase.ts)', () => {
  it('exige Bearer token em tempo constante, valida payload via Zod e trata compra inexistente (404)', async () => {
    const store = new InMemoryIngestPurchaseStore();
    const handler = createIngestPurchaseHandler({
      getStore: () => store,
      apiToken: 'segredo-mobile-server-2026',
    });

    // Sem Authorization -> 401
    const noAuth = createMockReqRes({ uid: 'user_1', compraId: 'compra_1' });
    await handler(noAuth.req, noAuth.res);
    assert.equal(noAuth.capture.statusCode, 401);

    // Token errado -> 401
    const badAuth = createMockReqRes(
      { uid: 'user_1', compraId: 'compra_1' },
      { Authorization: 'Bearer token-errado' },
    );
    await handler(badAuth.req, badAuth.res);
    assert.equal(badAuth.capture.statusCode, 401);

    // Payload inválido (path traversal em uid / source inválido) -> 400
    const badPayload = createMockReqRes(
      { uid: '../admin', compraId: 'compra_1', source: 'desconhecido' },
      { Authorization: 'Bearer segredo-mobile-server-2026' },
    );
    await handler(badPayload.req, badPayload.res);
    assert.equal(badPayload.capture.statusCode, 400);

    // Compra não encontrada -> 404
    const notFound = createMockReqRes(
      { uid: 'user_1', compraId: 'compra_inexistente', source: 'nfce' },
      { Authorization: 'Bearer segredo-mobile-server-2026' },
    );
    await handler(notFound.req, notFound.res);
    assert.equal(notFound.capture.statusCode, 404);
  });

  it('classifica com Motor 2A + plausibilidade, preserva dados fiscais e manual_override, atualiza catálogo/Motor 3.0 e garante idempotência', async () => {
    const userRepo = new InMemoryRecompraRepository({
      repurchasePreferences: [
        {
          id: 'cafes__cafe',
          product_type_key: 'cafes__cafe',
          display_name: 'Café Especial da Casa',
          categoria_macro: 'Bebidas',
          subcategoria: 'Cafés',
          produto_generico: 'Café',
          product_type_label: 'Café Especial da Casa',
          onde_guardamos_efetivo: 'Despensa',
          manual_override: true,
          custom_cycle_days: 18,
          average_cycle_days: 18,
          days_until_next: 5,
          has_subsequent_purchase: false,
          urgency_status: 'soon',
          last_purchase_date: '2026-11-10T10:00:00.000Z',
          updated_at: '2026-11-10T10:00:00.000Z',
        },
      ],
    });

    const store = new InMemoryIngestPurchaseStore({
      purchasesByUser: {
        uid_mobile_01: {
          compra_nfce_99: {
            id: 'compra_nfce_99',
            data_emissao: '2026-11-29T10:00:00.000Z',
            estabelecimento: 'Carrefour Express',
            itens: [
              // Item 1: conhecido (Motor 2A resolve sem curadoria)
              {
                descricaoOriginal: 'CAFE MELITTA TRADICIONAL 500G',
                ean: '7891021001946',
                quantidade: 1,
                valorUnitario: 22.9,
                unidade: 'UN',
              },
              // Item 2: já tem manual_override: true -> nunca pode ser sobrescrito
              {
                descricaoOriginal: 'SABAO EM PO OMO 1KG',
                ean: '7891150012345',
                quantidade: 1,
                valorUnitario: 24.5,
                manual_override: true,
                categoria_macro: 'Limpeza e lavanderia',
                subcategoria: 'Lavanderia Premium',
                produto_generico: 'Sabão em Pó Curado',
                product_type_key: 'lavanderia_premium__sabao_em_po_curado',
                product_type_label: 'Sabão em Pó Curado',
                onde_guardamos_efetivo: 'Área de Serviço',
              },
              // Item 3: desconhecido críptico -> cai em curadoria.* (needs_curation: true)
              {
                descricaoOriginal: 'ITEM COD XYZ 998877 ABZ',
                quantidade: 2,
                valorUnitario: 9.9,
              },
              // Item 4: EAN reciclado/envenenado no catálogo global (Limão apontando para Cerveja alcoólica)
              {
                descricaoOriginal: 'LIMAO TAHITI KG',
                ean: '7899999999999',
                quantidade: 0.6,
                valorUnitario: 7.5,
                unidade: 'KG',
              },
            ],
          },
        },
      },
      globalCatalog: {
        // Catálogo curado mas incoerente (fronteira alcoólica: Cerveja vs Limão) -> plausibilidade deve bloquear adoção
        '7899999999999': {
          id: '7899999999999',
          nome: 'CERVEJA HEINEKEN LONG NECK 330ML',
          categoria_macro: 'Bebidas',
          subcategoria: 'Cervejas',
          produto_generico: 'Cerveja',
          product_type_key: 'bebidas.cerveja',
          product_type_label: 'Cerveja',
          onde_guardamos_efetivo: 'Geladeira',
          manual_override: true,
        },
      },
      recompraReposByUser: {
        uid_mobile_01: userRepo,
      },
    });

    const expressMod = await import('express');
    const app = expressMod.default();
    app.use(expressMod.default.json());
    app.use(
      '/api/v1',
      createCoreHttpRouter({
        getIngestPurchaseStore: () => store,
        apiToken: 'segredo-mobile-server-2026',
        allowedOrigins: ['https://recompra-mobile.example.com'],
        curationAiSuggester: async (input) => {
          const desc = (input.descricao ?? input.nome ?? '').toUpperCase();
          if (desc.includes('CAFE')) {
            return {
              categoria_macro: 'Bebidas',
              subcategoria: 'Cafés',
              produto_generico: 'Café',
              product_type_key: 'cafes__cafe',
              product_type_label: 'Café',
              onde_guardamos_efetivo: 'Despensa',
              model: 'gemini-3.5-flash-lite',
              source: 'gemini',
            };
          }
          if (desc.includes('LIMAO')) {
            return {
              categoria_macro: 'Hortifrúti',
              subcategoria: 'Frutas Cítricas',
              produto_generico: 'Limão',
              product_type_key: 'frutas_citricas__limao',
              product_type_label: 'Limão',
              onde_guardamos_efetivo: 'Fruteira',
              model: 'gemini-3.5-flash-lite',
              source: 'gemini',
            };
          }
          return {
            categoria_macro: '',
            subcategoria: '',
            produto_generico: '',
            product_type_key: '',
            product_type_label: '',
            onde_guardamos_efetivo: '',
            model: 'gemini-3.5-flash-lite',
            source: 'gemini',
          };
        },
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1ª chamada server-to-server (sem Origin)
      const firstRes = await fetch(`${baseUrl}/api/v1/ingest-purchase`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer segredo-mobile-server-2026',
        },
        body: JSON.stringify({
          uid: 'uid_mobile_01',
          compraId: 'compra_nfce_99',
          source: 'nfce',
        }),
      });

      assert.equal(firstRes.status, 200);
      assert.equal(firstRes.headers.get('access-control-allow-origin'), null);
      const firstBody = (await firstRes.json()) as {
        ok: boolean;
        uid: string;
        compraId: string;
        classifiedItemsCount: number;
        pendingCurationCount: number;
        updatedPredictionsCount: number;
        idempotentReplay?: boolean;
      };

      assert.equal(firstBody.ok, true);
      assert.equal(firstBody.uid, 'uid_mobile_01');
      assert.equal(firstBody.compraId, 'compra_nfce_99');
      // 3 itens classificados (Café, Item críptico e Limão); Sabão em Pó tinha manual_override: true
      assert.equal(firstBody.classifiedItemsCount, 3);
      assert.equal(firstBody.pendingCurationCount, 1);
      assert.equal(firstBody.updatedPredictionsCount >= 3, true);
      assert.equal(firstBody.idempotentReplay, false);

      // Verifica compra atualizada preservando dados fiscais originais e manual_override
      const updatedPurchase = await store.getUserPurchase('uid_mobile_01', 'compra_nfce_99');
      const items = (updatedPurchase?.itens as Array<Record<string, unknown>>) ?? [];
      assert.equal(items.length, 4);

      // Item 1 (Café): preservou fiscais originais e recebeu 5 níveis sem curadoria
      assert.equal(items[0]?.descricaoOriginal, 'CAFE MELITTA TRADICIONAL 500G');
      assert.equal(items[0]?.ean, '7891021001946');
      assert.equal(items[0]?.quantidade, 1);
      assert.equal(items[0]?.valorUnitario, 22.9);
      assert.equal(items[0]?.product_type_key, 'cafes__cafe');
      assert.equal(items[0]?.needs_curation, false);

      // Item 2 (Sabão em Pó manual_override: true): preservado integralmente
      assert.equal(items[1]?.product_type_key, 'lavanderia_premium__sabao_em_po_curado');
      assert.equal(items[1]?.subcategoria, 'Lavanderia Premium');
      assert.equal(items[1]?.manual_override, true);

      // Item 3 (desconhecido): marcado com needs_curation: true e campos vazios (sem Outros / curadoria.*)
      assert.equal(items[2]?.needs_curation, true);
      assert.equal(items[2]?.categoria_macro, '');
      assert.equal(items[2]?.product_type_key, '');

      // Item 4 (Limão): plausibilidade bloqueou adoção de Cerveja alcoólica e classificou como Hortifrúti/Limão
      assert.equal(items[3]?.product_type_key, 'frutas_citricas__limao');
      assert.equal(items[3]?.needs_curation, false);
      // Catálogo curado existente (7899999999999) também não foi sobrescrito
      const poisonedCatalogAfter = await store.getCatalogProduct('7899999999999');
      assert.equal(poisonedCatalogAfter?.manual_override, true);
      assert.equal(poisonedCatalogAfter?.product_type_key, 'bebidas.cerveja');

      // Novo produto (Café) registrado em global_products_catalog
      const cafeCatalog = await store.getCatalogProduct('7891021001946');
      assert.equal(cafeCatalog?.product_type_key, 'cafes__cafe');
      assert.equal(cafeCatalog?.needs_curation, false);

      // Motor 3.0 preservou manual_override e ciclo calibrado (18d) na preferência do Café
      const cafePref = await userRepo.getRepurchasePreference('cafes__cafe');
      assert.equal(cafePref?.manual_override, true);
      assert.equal(cafePref?.display_name, 'Café Especial da Casa');
      assert.equal(cafePref?.custom_cycle_days, 18);
      assert.equal(cafePref?.average_cycle_days, 18);

      // 2ª chamada idêntica -> replay idempotente sem duplicações + CORS allowlist verificado
      const replayRes = await fetch(`${baseUrl}/api/v1/ingest-purchase`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer segredo-mobile-server-2026',
          origin: 'https://recompra-mobile.example.com',
        },
        body: JSON.stringify({
          uid: 'uid_mobile_01',
          compraId: 'compra_nfce_99',
          source: 'nfce',
        }),
      });
      assert.equal(replayRes.status, 200);
      assert.equal(
        replayRes.headers.get('access-control-allow-origin'),
        'https://recompra-mobile.example.com',
      );
      const replayBody = (await replayRes.json()) as {
        ok: boolean;
        classifiedItemsCount: number;
        pendingCurationCount: number;
        updatedPredictionsCount: number;
        idempotentReplay?: boolean;
      };
      assert.equal(replayBody.ok, true);
      assert.equal(replayBody.idempotentReplay, true);
      assert.equal(replayBody.classifiedItemsCount, firstBody.classifiedItemsCount);
      assert.equal(replayBody.pendingCurationCount, firstBody.pendingCurationCount);
      assert.equal(replayBody.updatedPredictionsCount, firstBody.updatedPredictionsCount);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});


