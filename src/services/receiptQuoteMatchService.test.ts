import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  InMemoryReceiptQuoteMatchStore,
  matchAndLinkReceiptWithQuote,
  rankMatchingQuotesForReceipt,
  reconcileUserReceiptQuoteMatches,
  resolveQuoteSessionSummaryFields,
  type QuoteSessionSnapshot,
} from './receiptQuoteMatchService.ts';
import {
  executeIngestPurchase,
  type IngestPurchaseStore,
} from '../functions/ingestPurchase.ts';
import {
  executeRecalculateUser,
  type RecalculateUserBatchOp,
  type RecalculateUserStore,
} from '../functions/recalculateUser.ts';
import { buildUserAppMirrorPayload } from '../functions/userAppMirrorRoutes.ts';
import { InMemoryRecompraRepository } from '../jobs/firestoreRepo.ts';

function makeQuote(
  id: string,
  overrides: Partial<QuoteSessionSnapshot['doc']> & { collectionPath?: string } = {},
): QuoteSessionSnapshot {
  const { collectionPath = 'audit_shopping_sessions', ...docOverrides } = overrides;
  return {
    id,
    collectionPath,
    doc: {
      uid: 'u_match_1',
      status: 'open',
      selected_market: 'Mambo',
      created_at: '2026-06-10T10:00:00.000Z',
      items: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'graos__arroz_branco' },
        { product_type_key: 'graos__feijao_carioca' },
        { product_type_key: 'hortifruti__banana' },
      ],
      ...docOverrides,
    },
  };
}

describe('Match Automático 1-para-1 — NF × Cotação (receiptQuoteMatchService)', () => {
  it('aprova match exato >= 75% (3/4 = 0.75), rejeita < 75% (2/4 = 0.50) e deduplica chaves repetidas', async () => {
    const uid = 'u_match_1';
    const quoteOk = makeQuote('quote_4_items', {
      items: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'LEITES__LEITE_INTEGRAL' }, // duplicada na cotação -> não infla denominador
        { product_type_key: 'graos__arroz_branco' },
        { product_type_key: 'graos__feijao_carioca' },
        { product_type_key: 'hortifruti__banana' },
      ],
    });

    const purchase75 = {
      data_emissao: '2026-06-11T15:00:00.000Z',
      estabelecimento: 'M5-BROOKLIN',
      itens: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'leites__leite_integral' }, // duplicada na NF -> conta 1 vez
        { product_type_key: 'graos__arroz_branco' },
        { product_type_key: 'graos__feijao_carioca' },
      ],
    };

    const storeOk = new InMemoryReceiptQuoteMatchStore({
      purchases: [{ uid, id: 'nf_75', doc: purchase75 }],
      quoteSessions: [quoteOk],
    });

    const resOk = await matchAndLinkReceiptWithQuote(
      {
        uid,
        compraId: 'nf_75',
        purchaseDoc: purchase75,
        nowIso: '2026-06-11T16:00:00.000Z',
      },
      { store: storeOk },
    );

    assert.equal(resOk.status, 'linked');
    assert.equal(resOk.linked_quote_id, 'quote_4_items');
    assert.equal(resOk.quote_match_rate, 0.75);
    assert.equal(resOk.matched_items_count, 3);
    assert.equal(resOk.quoted_items_count, 4);
    assert.equal(resOk.actual_market, 'Mambo');

    // Persistência 1-para-1 nos dois documentos
    const savedNf = storeOk.getPurchase(uid, 'nf_75');
    assert.equal(savedNf?.linked_quote_id, 'quote_4_items');
    assert.equal(savedNf?.quote_match_rate, 0.75);

    const savedQuote = storeOk.getQuoteSession('audit_shopping_sessions', 'quote_4_items');
    assert.equal(savedQuote?.linked_nf_id, 'nf_75');
    assert.equal(savedQuote?.match_rate, 0.75);
    assert.equal(savedQuote?.matched_items_count, 3);
    assert.equal(savedQuote?.quoted_items_count, 4);
    assert.equal(savedQuote?.actual_market, 'Mambo');
    assert.equal(savedQuote?.linked_at, '2026-06-11T16:00:00.000Z');

    // Caso 2/4 = 50% (< 75%) -> rejeita sem gravar vínculo
    const purchase50 = {
      data_emissao: '2026-06-11T15:00:00.000Z',
      estabelecimento: 'Mambo',
      itens: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'graos__arroz_branco' },
      ],
    };
    const store50 = new InMemoryReceiptQuoteMatchStore({
      purchases: [{ uid, id: 'nf_50', doc: purchase50 }],
      quoteSessions: [makeQuote('quote_50')],
    });

    const res50 = await matchAndLinkReceiptWithQuote(
      { uid, compraId: 'nf_50', purchaseDoc: purchase50, nowIso: '2026-06-11T16:00:00.000Z' },
      { store: store50 },
    );
    assert.equal(res50.status, 'no_match_above_threshold');
    assert.equal(store50.getPurchase(uid, 'nf_50')?.linked_quote_id, undefined);
    assert.equal(
      store50.getQuoteSession('audit_shopping_sessions', 'quote_50')?.linked_nf_id,
      undefined,
    );
  });

  it('itens extras na NF não penalizam (denominador é sempre a cotação)', async () => {
    const uid = 'u_match_1';
    const quote = makeQuote('quote_4');
    const purchaseWithExtras = {
      data_emissao: '2026-06-12T10:00:00.000Z',
      estabelecimento: 'St. Marche',
      itens: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'graos__arroz_branco' },
        { product_type_key: 'graos__feijao_carioca' },
        { product_type_key: 'hortifruti__banana' },
        // 8 itens extras comprados por impulso na loja
        { product_type_key: 'bebidas__agua_mineral' },
        { product_type_key: 'bebidas__cerveja' },
        { product_type_key: 'padaria__pao_frances' },
        { product_type_key: 'frios__queijo_mussarela' },
        { product_type_key: 'limpeza__detergente_liquido' },
        { product_type_key: 'higiene__sabonete' },
        { product_type_key: 'snacks__batata_chips' },
        { product_type_key: 'doces__chocolate_barra' },
      ],
    };

    const store = new InMemoryReceiptQuoteMatchStore({
      purchases: [{ uid, id: 'nf_extras', doc: purchaseWithExtras }],
      quoteSessions: [quote],
    });

    const res = await matchAndLinkReceiptWithQuote(
      { uid, compraId: 'nf_extras', purchaseDoc: purchaseWithExtras, nowIso: '2026-06-12T11:00:00.000Z' },
      { store },
    );

    assert.equal(res.status, 'linked');
    assert.equal(res.quote_match_rate, 1);
    assert.equal(res.matched_items_count, 4);
    assert.equal(res.quoted_items_count, 4);
    assert.equal(res.actual_market, 'St. Marche');
  });

  it('respeita janela estrita 0 <= (data_emissao_nf - data_cotacao) <= 7 dias (incluindo NF date-only no mesmo dia)', () => {
    const uid = 'u_match_1';
    const nfItems = [
      { product_type_key: 'leites__leite_integral' },
      { product_type_key: 'graos__arroz_branco' },
      { product_type_key: 'graos__feijao_carioca' },
      { product_type_key: 'hortifruti__banana' },
    ];

    const quoteFuture = makeQuote('q_future', { created_at: '2026-06-10T10:00:01.000Z' });
    const quoteExact0 = makeQuote('q_exact_0', { created_at: '2026-06-10T10:00:00.000Z' });
    const quoteExact7d = makeQuote('q_exact_7d', { created_at: '2026-06-03T10:00:00.000Z' });
    const quoteOver7d = makeQuote('q_over_7d', { created_at: '2026-06-03T09:59:59.000Z' });

    const evalExact = rankMatchingQuotesForReceipt({
      uid,
      purchaseDoc: {
        data_emissao: '2026-06-10T10:00:00.000Z',
        estabelecimento: 'Mambo',
        itens: nfItems,
      },
      quoteSessions: [quoteFuture, quoteExact0, quoteExact7d, quoteOver7d],
    });

    const ids = evalExact.rankedCandidates.map((c) => c.sessionId);
    assert.deepEqual(ids, ['q_exact_0', 'q_exact_7d']);
    assert.ok(!ids.includes('q_future'), 'Cotação posterior à NF deve ser rejeitada');
    assert.ok(!ids.includes('q_over_7d'), 'Cotação com mais de 7 dias deve ser rejeitada');

    // NF date-only (YYYY-MM-DD) no mesmo dia da cotação (mesmo após 14h UTC / 11h SP)
    const evalDateOnly = rankMatchingQuotesForReceipt({
      uid,
      purchaseDoc: {
        data_emissao: '2026-06-10',
        estabelecimento: 'Mambo',
        itens: nfItems,
      },
      quoteSessions: [
        makeQuote('q_same_day_afternoon', { created_at: '2026-06-10T17:30:00.000Z' }),
        makeQuote('q_8d_old', { created_at: '2026-06-02T15:00:00.000Z' }),
        makeQuote('q_next_day', { created_at: '2026-06-11T12:00:00.000Z' }),
      ],
    });
    assert.deepEqual(
      evalDateOnly.rankedCandidates.map((c) => c.sessionId),
      ['q_same_day_afternoon'],
    );
  });

  it('aplica desempate em cascata: (1) maior match_rate -> (2) mesma rede -> (3) data mais próxima', () => {
    const uid = 'u_match_1';
    const nfDoc = {
      data_emissao: '2026-06-15T18:00:00.000Z',
      estabelecimento: 'M5-BROOKLIN', // normaliza para Mambo
      itens: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'graos__arroz_branco' },
        { product_type_key: 'graos__feijao_carioca' },
        { product_type_key: 'hortifruti__banana' },
      ],
    };

    // (1) Maior match_rate vence mesmo sendo outra rede e mais antiga dentro de 7d
    const qHigherRate = makeQuote('q_100_pda_older', {
      selected_market: 'Pão de Açúcar',
      created_at: '2026-06-10T10:00:00.000Z',
      items: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'graos__arroz_branco' },
        { product_type_key: 'graos__feijao_carioca' },
        { product_type_key: 'hortifruti__banana' },
      ],
    });
    const qLowerRateSameMarket = makeQuote('q_75_mambo_recent', {
      selected_market: 'Mambo',
      created_at: '2026-06-15T17:00:00.000Z',
      items: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'graos__arroz_branco' },
        { product_type_key: 'graos__feijao_carioca' },
        { product_type_key: 'limpeza__sabao_em_po' }, // 3/4 = 0.75
      ],
    });

    const eval1 = rankMatchingQuotesForReceipt({
      uid,
      purchaseDoc: nfDoc,
      quoteSessions: [qLowerRateSameMarket, qHigherRate],
    });
    assert.equal(eval1.rankedCandidates[0]?.sessionId, 'q_100_pda_older');

    // (2) Empate em match_rate (ambas 100%) -> mesma rede (Mambo) vence Pão de Açúcar mais recente
    const qSameMarketOlder = makeQuote('q_100_mambo_older', {
      selected_market: 'Mambo',
      created_at: '2026-06-12T10:00:00.000Z',
    });
    const qOtherMarketCloser = makeQuote('q_100_pda_closer', {
      selected_market: 'Pão de Açúcar',
      created_at: '2026-06-15T17:30:00.000Z',
    });
    const eval2 = rankMatchingQuotesForReceipt({
      uid,
      purchaseDoc: nfDoc,
      quoteSessions: [qOtherMarketCloser, qSameMarketOlder],
    });
    assert.equal(eval2.rankedCandidates[0]?.sessionId, 'q_100_mambo_older');

    // (3) Empate em match_rate E mesma rede -> data mais próxima da NF vence
    const qSameMarketCloser = makeQuote('q_100_mambo_closer', {
      selected_market: 'Mambo',
      created_at: '2026-06-15T12:00:00.000Z',
    });
    const eval3 = rankMatchingQuotesForReceipt({
      uid,
      purchaseDoc: nfDoc,
      quoteSessions: [qSameMarketOlder, qSameMarketCloser],
    });
    assert.equal(eval3.rankedCandidates[0]?.sessionId, 'q_100_mambo_closer');
  });

  it('garante idempotência estrita 1-para-1, ignora canceladas, suporta subcoleção e sobrevive a corrida concorrente', async () => {
    const uid = 'u_match_1';
    const nf1 = {
      data_emissao: '2026-06-12T12:00:00.000Z',
      estabelecimento: 'Mambo',
      itens: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'graos__arroz_branco' },
        { product_type_key: 'graos__feijao_carioca' },
        { product_type_key: 'hortifruti__banana' },
      ],
    };
    const nf2 = { ...nf1, data_emissao: '2026-06-13T12:00:00.000Z' };

    const qCancelled = makeQuote('q_cancelled', {
      status: 'cancelled',
      created_at: '2026-06-12T11:50:00.000Z',
    });
    const qSub = makeQuote('q_user_sub', {
      collectionPath: `users/${uid}/audit_shopping_sessions`,
      userId: uid,
      uid: undefined,
      created_at: '2026-06-12T10:00:00.000Z',
      items: [
        { productTypeKey: 'leites__leite_integral' },
        { selected_offer: { product_type_key: 'graos__arroz_branco' } },
        { product_type_key: 'graos__feijao_carioca' },
        { product_type_key: 'hortifruti__banana' },
        { product_type_key: 'bebidas__vinho', removed: true }, // item removido não entra no denominador
      ],
    });

    const store = new InMemoryReceiptQuoteMatchStore({
      purchases: [
        { uid, id: 'nf_1', doc: nf1 },
        { uid, id: 'nf_2', doc: nf2 },
      ],
      quoteSessions: [qCancelled, qSub],
    });

    const first = await matchAndLinkReceiptWithQuote(
      { uid, compraId: 'nf_1', purchaseDoc: nf1, nowIso: '2026-06-12T13:00:00.000Z' },
      { store },
    );
    assert.equal(first.status, 'linked');
    assert.equal(first.linked_quote_id, 'q_user_sub');
    assert.equal(first.quote_collection_path, `users/${uid}/audit_shopping_sessions`);

    // Reexecutar sobre nf_1 já vinculada -> no-op idempotente
    const replay = await matchAndLinkReceiptWithQuote(
      {
        uid,
        compraId: 'nf_1',
        purchaseDoc: store.getPurchase(uid, 'nf_1')!,
        nowIso: '2026-06-12T14:00:00.000Z',
      },
      { store },
    );
    assert.equal(replay.status, 'already_linked');
    assert.equal(replay.linked_quote_id, 'q_user_sub');

    // Segunda NF não pode roubar a cotação já vinculada (1-para-1)
    const second = await matchAndLinkReceiptWithQuote(
      { uid, compraId: 'nf_2', purchaseDoc: nf2, nowIso: '2026-06-13T13:00:00.000Z' },
      { store },
    );
    assert.equal(second.status, 'no_eligible_quote');
    assert.equal(store.getPurchase(uid, 'nf_2')?.linked_quote_id, undefined);
    assert.equal(
      store.getQuoteSession(`users/${uid}/audit_shopping_sessions`, 'q_user_sub')?.linked_nf_id,
      'nf_1',
    );

    // Simulação de corrida concorrente: 1ª candidata é vinculada antes da transação -> cai para 2ª candidata
    let racedOnce = false;
    const raceStore = new InMemoryReceiptQuoteMatchStore({
      purchases: [{ uid, id: 'nf_race', doc: nf1 }],
      quoteSessions: [
        makeQuote('q_top', { created_at: '2026-06-12T11:30:00.000Z' }),
        makeQuote('q_second', { created_at: '2026-06-11T11:30:00.000Z' }),
      ],
      beforeAtomicLinkHook: (payload) => {
        if (!racedOnce && payload.quoteId === 'q_top') {
          racedOnce = true;
          const entry = raceStore.quoteSessions.get('audit_shopping_sessions::q_top');
          if (entry) {
            entry.doc.linked_nf_id = 'nf_concurrent_winner';
          }
        }
      },
    });

    const raceRes = await matchAndLinkReceiptWithQuote(
      { uid, compraId: 'nf_race', purchaseDoc: nf1, nowIso: '2026-06-12T13:00:00.000Z' },
      { store: raceStore },
    );
    assert.equal(raceRes.status, 'linked');
    assert.equal(raceRes.linked_quote_id, 'q_second');
    assert.equal(
      raceStore.getQuoteSession('audit_shopping_sessions', 'q_top')?.linked_nf_id,
      'nf_concurrent_winner',
    );
    assert.equal(
      raceStore.getQuoteSession('audit_shopping_sessions', 'q_second')?.linked_nf_id,
      'nf_race',
    );
  });

  it('integra em tempo real no executeIngestPurchase e retroativamente (idempotente) no executeRecalculateUser', async () => {
    const uid = 'u_e2e_match';
    const purchaseMap = new Map<string, Record<string, unknown>>([
      [
        'compra_qr_e2e_1',
        {
          estabelecimento: 'M5-BROOKLIN',
          data_emissao: '2026-06-14T16:00:00.000Z',
          valor_total: 68.5,
          itens: [
            {
              descricao: 'LEITE INTEGRAL PIRACANJUBA 1L',
              gtin: '7898215151784',
              quantidade: 2,
              unidade: 'UN',
              valorUnitario: 5.5,
              valorTotal: 11.0,
            },
            {
              descricao: 'ARROZ BRANCO CAMIL 5KG',
              gtin: '7896006711117',
              quantidade: 1,
              unidade: 'UN',
              valorUnitario: 29.9,
              valorTotal: 29.9,
            },
            {
              descricao: 'FEIJAO CARIOCA CAMIL 1KG',
              gtin: '7896006744115',
              quantidade: 2,
              unidade: 'UN',
              valorUnitario: 8.8,
              valorTotal: 17.6,
            },
          ],
        },
      ],
    ]);

    const catalogMap = new Map<string, Record<string, unknown>>([
      [
        '7898215151784',
        {
          id: '7898215151784',
          gtin: '7898215151784',
          ean: '7898215151784',
          clean_display_name: 'Leite Integral Piracanjuba 1L',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Leites',
          produto_generico: 'Leite Integral',
          product_type_key: 'leites__leite_integral',
          product_type_label: 'Leite Integral',
          onde_guardamos_efetivo: 'Geladeira',
          manual_override: true,
        },
      ],
      [
        '7896006711117',
        {
          id: '7896006711117',
          gtin: '7896006711117',
          ean: '7896006711117',
          clean_display_name: 'Arroz Branco Camil 5kg',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Grãos',
          produto_generico: 'Arroz Branco',
          product_type_key: 'graos__arroz_branco',
          product_type_label: 'Arroz Branco',
          onde_guardamos_efetivo: 'Despensa',
          manual_override: true,
        },
      ],
      [
        '7896006744115',
        {
          id: '7896006744115',
          gtin: '7896006744115',
          ean: '7896006744115',
          clean_display_name: 'Feijão Carioca Camil 1kg',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Grãos',
          produto_generico: 'Feijão Carioca',
          product_type_key: 'graos__feijao_carioca',
          product_type_label: 'Feijão Carioca',
          onde_guardamos_efetivo: 'Despensa',
          manual_override: true,
        },
      ],
    ]);

    const quoteMatchStore = new InMemoryReceiptQuoteMatchStore({
      purchases: [{ uid, id: 'compra_qr_e2e_1', doc: purchaseMap.get('compra_qr_e2e_1')! }],
      quoteSessions: [
        makeQuote('sess_live_match', {
          uid,
          selected_market: 'Mambo',
          created_at: '2026-06-14T10:00:00.000Z',
          items: [
            { product_type_key: 'leites__leite_integral' },
            { product_type_key: 'graos__arroz_branco' },
            { product_type_key: 'graos__feijao_carioca' },
          ],
        }),
      ],
    });

    const repo = new InMemoryRecompraRepository();
    const ingestStore: IngestPurchaseStore = {
      async getUserPurchase(_u, compraId) {
        return purchaseMap.get(compraId) ?? null;
      },
      async updateUserPurchase(_u, compraId, patch) {
        const merged = { ...(purchaseMap.get(compraId) ?? {}), ...patch };
        purchaseMap.set(compraId, merged);
        quoteMatchStore.purchases.set(`${uid}::${compraId}`, {
          ...(quoteMatchStore.purchases.get(`${uid}::${compraId}`) ?? {}),
          ...patch,
        });
      },
      async getCatalogProduct(docId) {
        return catalogMap.get(docId) ?? null;
      },
      async upsertCatalogProductPreservingOverride(docId, candidate) {
        const existing = catalogMap.get(docId);
        if (existing?.manual_override === true) {
          return { action: 'preserved_override', record: existing };
        }
        catalogMap.set(docId, candidate);
        return { action: existing ? 'updated' : 'created', record: candidate };
      },
      getRecompraRepository() {
        return repo;
      },
    };

    const ingestRes = await executeIngestPurchase(
      { uid, compraId: 'compra_qr_e2e_1', source: 'nfce', skipEnrichment: true },
      ingestStore,
      { enableAiFallback: false, enableLiveStoreLookup: false, quoteMatchStore },
    );

    assert.equal(ingestRes.status, 200);
    if (ingestRes.status === 200) {
      assert.equal(ingestRes.body.quoteMatch?.status, 'linked');
      assert.equal(ingestRes.body.quoteMatch?.linked_quote_id, 'sess_live_match');
      assert.equal(ingestRes.body.quoteMatch?.quote_match_rate, 1);
    }

    const linkedQuote = quoteMatchStore.getQuoteSession(
      'audit_shopping_sessions',
      'sess_live_match',
    );
    assert.equal(linkedQuote?.linked_nf_id, 'compra_qr_e2e_1');
    assert.equal(linkedQuote?.actual_market, 'Mambo');
    assert.equal(linkedQuote?.matched_items_count, 3);
    assert.equal(linkedQuote?.quoted_items_count, 3);

    // Agora testa reconciliação retroativa via executeRecalculateUser (2 NFs antigas sem vínculo)
    const retroPurchases: Array<Record<string, unknown> & { id: string }> = [
      {
        id: 'nf_retro_2',
        data_emissao: '2026-06-20T14:00:00.000Z',
        estabelecimento: 'Pão de Açúcar',
        itens: [
          { descricao: 'Leite Integral 1L', product_type_key: 'leites__leite_integral' },
          { descricao: 'Arroz Branco 5kg', product_type_key: 'graos__arroz_branco' },
          { descricao: 'Feijão Carioca 1kg', product_type_key: 'graos__feijao_carioca' },
        ],
      },
      {
        id: 'nf_retro_1',
        data_emissao: '2026-06-10T14:00:00.000Z',
        estabelecimento: 'Mambo',
        itens: [
          { descricao: 'Leite Integral 1L', product_type_key: 'leites__leite_integral' },
          { descricao: 'Arroz Branco 5kg', product_type_key: 'graos__arroz_branco' },
          { descricao: 'Feijão Carioca 1kg', product_type_key: 'graos__feijao_carioca' },
        ],
      },
    ];

    const retroQuoteStore = new InMemoryReceiptQuoteMatchStore({
      purchases: retroPurchases.map((p) => ({ uid, id: p.id, doc: p })),
      quoteSessions: [
        makeQuote('sess_retro_1', {
          uid,
          selected_market: 'Mambo',
          created_at: '2026-06-09T10:00:00.000Z',
          items: [
            { product_type_key: 'leites__leite_integral' },
            { product_type_key: 'graos__arroz_branco' },
            { product_type_key: 'graos__feijao_carioca' },
          ],
        }),
        makeQuote('sess_retro_2', {
          uid,
          selected_market: 'Pão de Açúcar',
          created_at: '2026-06-19T10:00:00.000Z',
          items: [
            { product_type_key: 'leites__leite_integral' },
            { product_type_key: 'graos__arroz_branco' },
            { product_type_key: 'graos__feijao_carioca' },
          ],
        }),
      ],
    });

    const committedOps: RecalculateUserBatchOp[] = [];
    const recalcStore: RecalculateUserStore = {
      async listUserPurchases() {
        return retroPurchases.map((p) => ({
          ...p,
          ...(retroQuoteStore.getPurchase(uid, p.id) ?? {}),
          id: p.id,
        }));
      },
      async listGlobalCatalog() {
        return Array.from(catalogMap.entries()).map(([id, doc]) => ({ id, ...doc }));
      },
      async listUserPreferences() {
        return [];
      },
      async listUserExpandedItemIds() {
        return [];
      },
      async listUserMetricIds() {
        return [];
      },
      async commitOperations(ops) {
        committedOps.push(...ops);
        return { batchesCommitted: ops.length > 0 ? 1 : 0 };
      },
    };

    const recalc1 = await executeRecalculateUser(
      { uid, reference_date: '2026-06-21T12:00:00.000Z' },
      recalcStore,
      { quoteMatchStore: retroQuoteStore },
    );

    assert.equal(recalc1.quote_matches_linked, 2);
    assert.equal(recalc1.quote_matches?.matched_and_linked, 2);
    assert.equal(retroQuoteStore.getPurchase(uid, 'nf_retro_1')?.linked_quote_id, 'sess_retro_1');
    assert.equal(retroQuoteStore.getPurchase(uid, 'nf_retro_2')?.linked_quote_id, 'sess_retro_2');

    // Segunda execução do recálculo é 100% idempotente
    const recalc2 = await executeRecalculateUser(
      { uid, reference_date: '2026-06-21T13:00:00.000Z' },
      recalcStore,
      { quoteMatchStore: retroQuoteStore },
    );
    assert.equal(recalc2.quote_matches_linked, 0);
    assert.equal(recalc2.quote_matches?.already_linked, 2);
  });

  it('reconcileUserReceiptQuoteMatches processa NFs em ordem cronológica crescente (data_emissao ASC)', async () => {
    const uid = 'u_chrono';
    const nfLate = {
      id: 'nf_day_5',
      data_emissao: '2026-06-05T12:00:00.000Z',
      estabelecimento: 'Mambo',
      itens: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'graos__arroz_branco' },
      ],
    };
    const nfEarly = {
      id: 'nf_day_2',
      data_emissao: '2026-06-02T12:00:00.000Z',
      estabelecimento: 'Mambo',
      itens: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'graos__arroz_branco' },
      ],
    };
    const quoteDay1 = makeQuote('q_day_1', {
      uid,
      created_at: '2026-06-01T12:00:00.000Z',
      items: [
        { product_type_key: 'leites__leite_integral' },
        { product_type_key: 'graos__arroz_branco' },
      ],
    });

    const store = new InMemoryReceiptQuoteMatchStore({
      purchases: [
        { uid, id: nfLate.id, doc: nfLate },
        { uid, id: nfEarly.id, doc: nfEarly },
      ],
      quoteSessions: [quoteDay1],
    });

    // Passa propositalmente fora de ordem (mais nova primeiro)
    const summary = await reconcileUserReceiptQuoteMatches(
      { uid, purchases: [nfLate, nfEarly], nowIso: '2026-06-06T10:00:00.000Z' },
      { store },
    );

    assert.equal(summary.matched_and_linked, 1);
    assert.equal(summary.matches[0]?.compra_id, 'nf_day_2');
    assert.equal(store.getPurchase(uid, 'nf_day_2')?.linked_quote_id, 'q_day_1');
    assert.equal(store.getPurchase(uid, 'nf_day_5')?.linked_quote_id, undefined);
  });

  it('faz match 1-para-1 com o schema real do Recompra Mobile (statusSessao, dataCriacaoSessao, mercadoEscolhidoFinal, cestasPorMercado e itemGenericoId) ignorando cs_* e CANCELADA', async () => {
    const uid = 'u_mobile_real_1';

    // Sessão real gravada pelo Recompra Mobile em users/{uid}/audit_shopping_sessions/{sessionId}
    const mobileSessionMarche: QuoteSessionSnapshot = {
      id: 'sess_mobile_marche_1',
      collectionPath: `users/${uid}/audit_shopping_sessions`,
      doc: {
        uid,
        statusSessao: 'FECHADA',
        dataCriacaoSessao: '2026-06-10T14:20:00.000Z',
        dataFechamentoSessao: '2026-06-10T14:35:00.000Z',
        mercadoEscolhidoFinal: {
          storeId: 'marche',
          valorFinalCesta: 126.96,
          totalItensFinal: 4,
        },
        cestasPorMercado: {
          marche: {
            statusDecisao: 'SELECIONADA_FINAL',
            valorFinalCesta: 126.96,
            itens: [
              { itemGenericoId: 'castanhas_e_pastas_pasta_de_amendoim', nome: 'Pasta de Amendoim' },
              { itemGenericoId: 'molhos_e_temperos_mostarda', nome: 'Mostarda' },
              { itemGenericoId: 'acucares_e_adocantes_adocante', nome: 'Adoçante' },
              { itemGenericoId: 'leites_e_bebidas_vegetais_leite_integral', nome: 'Leite Integral' },
              // ID sintético de cross-sell deve ser ignorado no denominador de match
              { itemGenericoId: 'cs_cross_sell_snack_01', nome: 'Snack Cross-Sell' },
            ],
          },
          mambo: {
            statusDecisao: 'DESCARTADA',
            valorFinalCesta: 135.1,
            itens: [
              { itemGenericoId: 'graos_e_cereais_arroz_branco', nome: 'Arroz' },
            ],
          },
        },
      },
    };

    // Sessão real Mobile com mesmo match_rate mas rede diferente (Mambo) — perde no desempate de rede
    const mobileSessionMambo: QuoteSessionSnapshot = {
      id: 'sess_mobile_mambo_2',
      collectionPath: `users/${uid}/audit_shopping_sessions`,
      doc: {
        uid,
        statusSessao: 'FECHADA',
        dataCriacaoSessao: '2026-06-10T16:00:00.000Z',
        // Sem mercadoEscolhidoFinal: deve usar fallback por statusDecisao === "SELECIONADA_FINAL"
        cestasPorMercado: {
          mambo: {
            statusDecisao: 'SELECIONADA_FINAL',
            valorFinalCesta: 130.0,
            itens: [
              { itemGenericoId: 'castanhas_e_pastas_pasta_de_amendoim' },
              { itemGenericoId: 'molhos_e_temperos_mostarda' },
              { itemGenericoId: 'acucares_e_adocantes_adocante' },
              { itemGenericoId: 'leites_e_bebidas_vegetais_leite_integral' },
            ],
          },
        },
      },
    };

    // Sessão CANCELADA (statusSessao = "CANCELADA") com 100% de match deve ser ignorada
    const mobileSessionCancelled: QuoteSessionSnapshot = {
      id: 'sess_mobile_cancelled_3',
      collectionPath: `users/${uid}/audit_shopping_sessions`,
      doc: {
        uid,
        statusSessao: 'CANCELADA',
        dataCriacaoSessao: '2026-06-11T09:00:00.000Z',
        mercadoEscolhidoFinal: {
          storeId: 'marche',
          valorFinalCesta: 99.9,
          totalItensFinal: 3,
        },
        cestasPorMercado: {
          marche: {
            statusDecisao: 'SELECIONADA_FINAL',
            itens: [
              { itemGenericoId: 'castanhas_e_pastas_pasta_de_amendoim' },
              { itemGenericoId: 'molhos_e_temperos_mostarda' },
              { itemGenericoId: 'acucares_e_adocantes_adocante' },
            ],
          },
        },
      },
    };

    // NF no formato canônico do recompra-core (product_type_key com duplo underscore `__`)
    const receiptDoc = {
      id: 'nf_marche_real_1',
      data_emissao: '2026-06-11T11:30:00.000Z',
      estabelecimento: 'ST MARCHE SUPERMERCADOS - ITAIM',
      itens: [
        { product_type_key: 'castanhas_e_pastas__pasta_de_amendoim' },
        { product_type_key: 'molhos_e_temperos__mostarda' },
        { product_type_key: 'acucares_e_adocantes__adocante' },
        { product_type_key: 'hortifruti__banana' }, // item extra na NF não penaliza
      ],
    };

    const evaluation = rankMatchingQuotesForReceipt({
      uid,
      purchaseDoc: receiptDoc,
      quoteSessions: [mobileSessionCancelled, mobileSessionMambo, mobileSessionMarche],
    });
    const ranked = evaluation.rankedCandidates;

    assert.equal(ranked.length, 2, 'CANCELADA deve ser descartada e as 2 válidas ranqueadas');
    assert.equal(ranked[0]?.sessionId, 'sess_mobile_marche_1', 'Desempate pela mesma rede (marche === St. Marche)');
    assert.equal(ranked[0]?.sameMarket, true);
    assert.equal(ranked[0]?.quotedItemsCount, 4, 'ID sintético cs_* não deve entrar no denominador');
    assert.equal(ranked[0]?.matchedItemsCount, 3);
    assert.equal(ranked[0]?.matchRate, 0.75);
    assert.equal(ranked[1]?.sessionId, 'sess_mobile_mambo_2', 'Fallback via statusDecisao === SELECIONADA_FINAL');
    assert.equal(ranked[1]?.sameMarket, false);

    const store = new InMemoryReceiptQuoteMatchStore({
      purchases: [{ uid, id: receiptDoc.id, doc: receiptDoc }],
      quoteSessions: [mobileSessionCancelled, mobileSessionMambo, mobileSessionMarche],
    });

    const outcome = await matchAndLinkReceiptWithQuote(
      { uid, compraId: receiptDoc.id, purchaseDoc: receiptDoc, nowIso: '2026-06-11T12:00:00.000Z' },
      { store },
    );

    assert.equal(outcome.status, 'linked');
    assert.equal(outcome.linked_quote_id, 'sess_mobile_marche_1');
    assert.equal(outcome.quote_match_rate, 0.75);
    assert.equal(outcome.matched_items_count, 3);
    assert.equal(outcome.quoted_items_count, 4);
    assert.equal(outcome.actual_market, 'St. Marche');

    const linkedQuote = store.getQuoteSession(mobileSessionMarche.collectionPath, mobileSessionMarche.id);
    assert.equal(linkedQuote?.linked_nf_id, receiptDoc.id);
    assert.equal(linkedQuote?.match_rate, 0.75);
    assert.equal(linkedQuote?.matched_items_count, 3);
    assert.equal(linkedQuote?.quoted_items_count, 4);
    assert.equal(linkedQuote?.actual_market, 'St. Marche');

    // Espelho do App (aba Cotações) deve exibir rede, status, quantidade de itens e valor total corretamente
    const resolvedSummary = resolveQuoteSessionSummaryFields(linkedQuote ?? mobileSessionMarche.doc);
    assert.equal(resolvedSummary.status, 'FECHADA');
    assert.equal(resolvedSummary.marketName, 'St. Marche');
    assert.equal(resolvedSummary.totalItems, 4);
    assert.equal(resolvedSummary.totalValue, 126.96);

    const mirrorPayload = buildUserAppMirrorPayload(
      uid,
      {
        userDoc: { id: uid, displayName: 'Usuário Real Mobile', email: 'mobile@recompra.app' },
        householdProfileDoc: null,
        metricsDocs: [],
        comprasDocs: [{ id: receiptDoc.id, ...(store.getPurchase(uid, receiptDoc.id) ?? receiptDoc) }],
        feedbackDocs: [],
        itemPreferenceDocs: [],
        shoppingSessionDocs: [
          { id: mobileSessionMarche.id, ...(linkedQuote ?? mobileSessionMarche.doc) },
          { id: mobileSessionMambo.id, ...mobileSessionMambo.doc },
        ],
      },
      '2026-06-11T12:05:00.000Z',
      false,
    );

    const mirrorMarche = mirrorPayload.recent_sessions.find((s) => s.id === 'sess_mobile_marche_1');
    assert.ok(mirrorMarche);
    assert.equal(mirrorMarche.supermarket, 'St. Marche');
    assert.equal(mirrorMarche.status, 'FECHADA');
    assert.equal(mirrorMarche.total_items, 4);
    assert.equal(mirrorMarche.total_value, 126.96);
    assert.equal(mirrorMarche.updated_at, '2026-06-10T14:35:00.000Z');
    assert.equal(mirrorMarche.linked_nf_id, 'nf_marche_real_1');
    assert.equal(mirrorMarche.match_rate, 0.75);

    const mirrorMambo = mirrorPayload.recent_sessions.find((s) => s.id === 'sess_mobile_mambo_2');
    assert.ok(mirrorMambo);
    assert.equal(mirrorMambo.supermarket, 'Mambo');
    assert.equal(mirrorMambo.status, 'FECHADA');
    assert.equal(mirrorMambo.total_items, 4);
    assert.equal(mirrorMambo.total_value, 130);
    assert.equal(mirrorMambo.updated_at, '2026-06-10T16:00:00.000Z');
  });
});

