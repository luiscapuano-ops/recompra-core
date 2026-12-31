import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  analyzeItemRepurchase,
  applyFeedbackAndDecayToCycleAnchor,
  computeProportionalSoonThresholdDays,
  consolidateFeedbacksWith72hDebounce,
  detectGlobalReceiptBlackouts,
  evaluateBuyNowOverdueDecay,
  hasMixedOrWeighableUnits,
} from './repurchase.ts';
import {
  executeRecalculateUser,
  InMemoryRecalculateUserStore,
} from '../functions/recalculateUser.ts';
import {
  computeRecurrenceAndPredictionForGroup,
  InMemoryCatalogPropagationStore,
  propagateCatalogChangesToUsers,
} from '../services/catalogPropagationService.ts';

describe('Bloco 1 — Motor 3.0 unificado (split-brain removido, distinctDatesCount >= 2, run-rate 90d e mediana 13m)', () => {
  it('exige distinctDatesCount >= 2 em metricas_previsoes, itens_expandidos e preferencias_itens (nunca 2 linhas no mesmo dia)', async () => {
    const store = new InMemoryRecalculateUserStore({
      globalCatalog: [
        {
          id: 'cat_item_a',
          ean: '7890000100001',
          descricao: 'ITEM GENERICO A 500G',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Grãos e Cereais',
          produto_generico: 'Item Generico A',
          product_type_key: 'graos_e_cereais__item_generico_a',
          product_type_label: 'Item Generico A',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
      purchasesByUser: {
        uid_same_day: [
          {
            id: 'nf_mesmo_dia_1',
            data_emissao: '2026-11-10T09:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM GENERICO A 500G', ean: '7890000100001', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM GENERICO A 500G', ean: '7890000100001', quantidade: 2, valorUnitario: 10 },
            ],
          },
          {
            id: 'nf_mesmo_dia_2',
            data_emissao: '2026-11-10T18:30:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM GENERICO A 500G', ean: '7890000100001', quantidade: 1, valorUnitario: 10 },
            ],
          },
        ],
      },
    });

    await executeRecalculateUser(
      { uid: 'uid_same_day', reference_date: '2026-11-15T12:00:00.000Z' },
      store,
    );

    const metric = store.metricsByUser.get('uid_same_day')?.get('graos_e_cereais__item_generico_a');
    assert.ok(metric);
    assert.equal(metric.purchase_count, 3);
    assert.equal(metric.distinct_dates_count, 1);
    assert.equal(metric.isRecurring, false);
    assert.equal(metric.recurrence_label, 'Ocasional');
    assert.equal(metric.estimated_cycle_days, null);
    assert.equal(metric.next_purchase_date, null);
    assert.equal(metric.urgency_status, 'not_needed');

    // Também verifica em propagateCatalogChangesToUsers (preferencias_itens + itens_expandidos)
    const propStore = new InMemoryCatalogPropagationStore({
      catalog: [
        {
          id: '7890000100001',
          ean: '7890000100001',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Grãos e Cereais',
          produto_generico: 'Item Generico A',
          product_type_key: 'graos_e_cereais__item_generico_a',
          product_type_label: 'Item Generico A',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
      expandedItemsByUser: {
        uid_prop_same_day: [
          {
            id: 'exp_1',
            catalog_id: '7890000100001',
            ean: '7890000100001',
            data_compra: '2026-11-10T09:00:00.000Z',
            quantidade_efetiva: 1,
            product_type_key: 'outros.legado',
            categoria_macro: 'Outros',
          },
          {
            id: 'exp_2',
            catalog_id: '7890000100001',
            ean: '7890000100001',
            data_compra: '2026-11-10T18:00:00.000Z',
            quantidade_efetiva: 1,
            product_type_key: 'graos_e_cereais__item_generico_a',
            categoria_macro: 'Despensa e mercearia',
          },
        ],
      },
    });

    await propagateCatalogChangesToUsers({
      catalogIds: ['7890000100001'],
      referenceDate: '2026-11-15T12:00:00.000Z',
      store: propStore,
    });

    const pref = propStore.preferencesByUser
      .get('uid_prop_same_day')
      ?.get('graos_e_cereais__item_generico_a');
    assert.ok(pref);
    assert.equal(pref.isRecurring, false);
    assert.equal(pref.is_recurring, false);
    assert.equal(pref.recurrence_label, 'Ocasional');
    assert.equal(pref.estimated_cycle_days, null);
  });

  it('calcula run-rate por quantidade na janela ativa (90d) e mediana com expurgo de hiatos na janela sazonal (13m) em metricas_previsoes', async () => {
    const store = new InMemoryRecalculateUserStore({
      globalCatalog: [
        {
          id: 'cat_runrate',
          ean: '7890000200001',
          descricao: 'PRODUTO CONSUMO CONTINUO 1L',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Leites',
          produto_generico: 'Produto Consumo Continuo',
          product_type_key: 'leites__produto_consumo_continuo',
          product_type_label: 'Produto Consumo Continuo',
          onde_guardamos_efetivo: 'Geladeira',
        },
        {
          id: 'cat_seasonal',
          ean: '7890000200002',
          descricao: 'PRODUTO SAZONAL COM HIATO 2L',
          categoria_macro: 'Limpeza',
          subcategoria: 'Roupas',
          produto_generico: 'Produto Sazonal',
          product_type_key: 'roupas__produto_sazonal',
          product_type_label: 'Produto Sazonal',
          onde_guardamos_efetivo: 'Lavanderia',
        },
      ],
      purchasesByUser: {
        uid_motor3: [
          // Run-rate 90d: comprou 2 un em 01/11 e 6 un em 11/11 (taxa = 2/10 = 0.2 un/dia; estoque = 6 un => ciclo = 30d, não 10d!)
          {
            id: 'c_rr_1',
            data_emissao: '2026-11-01T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'PRODUTO CONSUMO CONTINUO 1L', ean: '7890000200001', quantidade: 2, valorUnitario: 6 },
            ],
          },
          {
            id: 'c_rr_2',
            data_emissao: '2026-11-11T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'PRODUTO CONSUMO CONTINUO 1L', ean: '7890000200001', quantidade: 6, valorUnitario: 6 },
            ],
          },
          // Janela sazonal 13m com hiato de amostragem (30d, 30d, 30d, hiato de 160d -> mediana deve ignorar o hiato e ficar ~30d!)
          {
            id: 'c_sz_1',
            data_emissao: '2026-01-01T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'PRODUTO SAZONAL COM HIATO 2L', ean: '7890000200002', quantidade: 1, valorUnitario: 20 }],
          },
          {
            id: 'c_sz_2',
            data_emissao: '2026-01-31T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'PRODUTO SAZONAL COM HIATO 2L', ean: '7890000200002', quantidade: 1, valorUnitario: 20 }],
          },
          {
            id: 'c_sz_3',
            data_emissao: '2026-03-02T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'PRODUTO SAZONAL COM HIATO 2L', ean: '7890000200002', quantidade: 1, valorUnitario: 20 }],
          },
          {
            id: 'c_sz_4',
            data_emissao: '2026-04-01T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'PRODUTO SAZONAL COM HIATO 2L', ean: '7890000200002', quantidade: 1, valorUnitario: 20 }],
          },
          {
            id: 'c_sz_5',
            data_emissao: '2026-09-10T12:00:00.000Z', // hiato de 162d (> 3 * 30d = 90d), apenas 1 compra nos últimos 90d
            itens: [{ descricaoOriginal: 'PRODUTO SAZONAL COM HIATO 2L', ean: '7890000200002', quantidade: 1, valorUnitario: 20 }],
          },
        ],
      },
    });

    await executeRecalculateUser(
      { uid: 'uid_motor3', reference_date: '2026-11-20T12:00:00.000Z' },
      store,
    );

    const metrics = store.metricsByUser.get('uid_motor3')!;

    // 1. Regra única EMA 0.4/0.6 por intervalo (2 compras com 10d de intervalo, imune ao pico de quantidade 6u)
    const rrMetric = metrics.get('leites__produto_consumo_continuo')!;
    assert.equal(rrMetric.isRecurring, true);
    assert.equal(rrMetric.temporal_window_used, 'window_90d_burn_rate');
    assert.equal(rrMetric.cycle_calculation_mode, 'normalized_ema');
    assert.ok((rrMetric.estimated_cycle_days as number) >= 10 && (rrMetric.estimated_cycle_days as number) <= 14);
    assert.ok(typeof rrMetric.daily_consumption_rate === 'number' && (rrMetric.daily_consumption_rate as number) > 0);

    // 2. Janela sazonal 13m expurgando o hiato de 162 dias (EMA ignora sampling gap e converge para ~30d!)
    const szMetric = metrics.get('roupas__produto_sazonal')!;
    assert.equal(szMetric.isRecurring, true);
    assert.equal(szMetric.temporal_window_used, 'window_13m_median');
    assert.equal(szMetric.cycle_calculation_mode, 'normalized_ema');
    assert.ok((szMetric.estimated_cycle_days as number) >= 28 && (szMetric.estimated_cycle_days as number) <= 34);
    assert.equal(szMetric.sampling_gaps_count, 1);
  });
});

describe('Bloco 2 — product_taxonomy.per_capita_daily_consumption no basal_v6 e prior de cold-start', () => {
  it('usa consumo físico per capita ajustado pelos moradores/régua em vez de achatar para 7d em compras semanais', async () => {
    const store = new InMemoryRecalculateUserStore({
      productTaxonomy: [
        {
          id: 'roupas__item_limpeza_longa',
          product_type_key: 'roupas__item_limpeza_longa',
          categoria_macro: 'Limpeza e lavanderia',
          per_capita_daily_consumption: 0.028,
          consumption_base_unit: 'l',
          dimensional_profile: {
            price_basis: 'PER_VOLUME',
            unit: 'L',
            typical_net_quantity_base: 2.0,
            base_unit: 'l',
          },
          default_basal_days: 46,
          active: true,
        },
        {
          id: 'frutas__item_fresco_curto',
          product_type_key: 'frutas__item_fresco_curto',
          categoria_macro: 'Hortifrúti',
          per_capita_daily_consumption: 0.07,
          consumption_base_unit: 'kg',
          dimensional_profile: {
            price_basis: 'PER_WEIGHT',
            unit: 'kg',
            typical_net_quantity_base: 1.0,
            base_unit: 'kg',
          },
          default_basal_days: 7,
          active: true,
        },
        {
          id: 'despensa__item_cold_start',
          product_type_key: 'despensa__item_cold_start',
          default_basal_days: 28,
          active: true,
        },
      ],
      globalCatalog: [
        {
          id: 'cat_cold',
          ean: '7890000300001',
          descricao: 'ITEM COLD START 1UN',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Despensa',
          produto_generico: 'Item Cold Start',
          product_type_key: 'despensa__item_cold_start',
          product_type_label: 'Item Cold Start',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
      purchasesByUser: {
        uid_tax_basal: [
          // 1 única compra + preferência recorrente: true -> deve usar default_basal_days (28d) no cold-start
          {
            id: 'nf_cold_1',
            data_emissao: '2026-11-10T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM COLD START 1UN', ean: '7890000300001', quantidade: 1, valorUnitario: 12 },
            ],
          },
        ],
      },
      preferencesByUser: {
        uid_tax_basal: [
          {
            id: 'despensa__item_cold_start',
            product_type_key: 'despensa__item_cold_start',
            recorrente: true,
          },
        ],
      },
      householdProfilesByUser: {
        uid_tax_basal: {
          onboardingVersion: 'v6',
          completedAt: '2026-11-10T12:00:00.000Z',
          answers: {
            // 1 adulto sozinho -> effectiveConsumers = 1.0
            adultMen: 1,
            adultWomen: 0,
            children: 0,
            babies: 0,
            shoppingFrequency: 'Toda semana', // Antes achatava tudo sem adjustedCycleDays para 7 dias!
          },
          basalCartItems: [
            {
              product_type_key: 'roupas__item_limpeza_longa',
              produto_generico: 'Item Limpeza Longa',
              categoria_macro: 'Limpeza e lavanderia',
              subcategoria: 'Roupas',
              onde_guardamos_efetivo: 'Lavanderia',
              rulerRating: 2,
              dose: 1,
              unit: 'UN',
            },
            {
              product_type_key: 'frutas__item_fresco_curto',
              produto_generico: 'Item Fresco Curto',
              categoria_macro: 'Hortifrúti',
              subcategoria: 'Frutas',
              onde_guardamos_efetivo: 'Bancada/Fruteira',
              rulerRating: 3,
              dose: 2,
              unit: 'UN',
            },
          ],
        },
      },
    });

    await executeRecalculateUser(
      { uid: 'uid_tax_basal', reference_date: '2026-11-15T12:00:00.000Z' },
      store,
    );

    const metrics = store.metricsByUser.get('uid_tax_basal')!;

    // Opção 2: Limpeza usa default_basal_days (46d) ajustado apenas pelos moradores (1 adulto -> 1.5x = 69d; jamais achatado para 7d!)
    const limpeza = metrics.get('roupas__item_limpeza_longa')!;
    assert.equal(limpeza.origem, 'basal_v6');
    assert.equal(limpeza.basal_cycle_source, 'product_taxonomy_default_basal_days');
    assert.equal(limpeza.estimated_cycle_days, 69);
    assert.equal(limpeza.urgency_status, 'not_needed');

    // Opção 2: Hortifrúti usa default_basal_days (7d) * 1.5x = 11d (ignora dose=2, rulerRating=3 e per_capita_daily_consumption)
    const fresco = metrics.get('frutas__item_fresco_curto')!;
    assert.equal(fresco.origem, 'basal_v6');
    assert.equal(fresco.basal_cycle_source, 'product_taxonomy_default_basal_days');
    assert.equal(fresco.estimated_cycle_days, 11);

    // Cold-start (1 compra + recorrente: true) usa default_basal_days (28d) * 1.5x (1 adulto) = 42d
    const coldStart = metrics.get('despensa__item_cold_start')!;
    assert.equal(coldStart.origem, 'real_history');
    assert.equal(coldStart.estimated_cycle_days, 42);
  });
});

describe('Bloco 3 — Calibração pelos 4 feedbacks em metricas_previsoes (quero_comprar, ainda_tenho, acabou_antes, agora_nao)', () => {
  it('aplica os 4 feedbacks com calibração EWMA (acabou_antes encurta, ainda_tenho repetido alonga, quero_comprar prioriza, agora_nao aplica cooldown)', async () => {
    const store = new InMemoryRecalculateUserStore({
      globalCatalog: [
        {
          id: 'cat_fb_1',
          ean: '7890000400001',
          descricao: 'ITEM ACABOU ANTES 1UN',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Mercearia',
          produto_generico: 'Item Acabou Antes',
          product_type_key: 'mercearia__item_acabou_antes',
          product_type_label: 'Item Acabou Antes',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
        {
          id: 'cat_fb_2',
          ean: '7890000400002',
          descricao: 'ITEM AINDA TENHO 1UN',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Mercearia',
          produto_generico: 'Item Ainda Tenho',
          product_type_key: 'mercearia__item_ainda_tenho',
          product_type_label: 'Item Ainda Tenho',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
        {
          id: 'cat_fb_3',
          ean: '7890000400003',
          descricao: 'ITEM QUERO COMPRAR 1UN',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Mercearia',
          produto_generico: 'Item Quero Comprar',
          product_type_key: 'mercearia__item_quero_comprar',
          product_type_label: 'Item Quero Comprar',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
        {
          id: 'cat_fb_4',
          ean: '7890000400004',
          descricao: 'ITEM AGORA NAO 1UN',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Mercearia',
          produto_generico: 'Item Agora Nao',
          product_type_key: 'mercearia__item_agora_nao',
          product_type_label: 'Item Agora Nao',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
      purchasesByUser: {
        uid_fb: [
          // Todos com ciclo histórico real = 20 dias (01/10 -> 21/10 -> 10/11)
          {
            id: 'nf_fb_1',
            data_emissao: '2026-10-01T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM ACABOU ANTES 1UN', ean: '7890000400001', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM AINDA TENHO 1UN', ean: '7890000400002', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM QUERO COMPRAR 1UN', ean: '7890000400003', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM AGORA NAO 1UN', ean: '7890000400004', quantidade: 1, valorUnitario: 10 },
            ],
          },
          {
            id: 'nf_fb_2',
            data_emissao: '2026-10-21T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM ACABOU ANTES 1UN', ean: '7890000400001', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM AINDA TENHO 1UN', ean: '7890000400002', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM QUERO COMPRAR 1UN', ean: '7890000400003', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM AGORA NAO 1UN', ean: '7890000400004', quantidade: 1, valorUnitario: 10 },
            ],
          },
          {
            id: 'nf_fb_3',
            data_emissao: '2026-11-10T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM ACABOU ANTES 1UN', ean: '7890000400001', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM AINDA TENHO 1UN', ean: '7890000400002', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM QUERO COMPRAR 1UN', ean: '7890000400003', quantidade: 1, valorUnitario: 10 },
              { descricaoOriginal: 'ITEM AGORA NAO 1UN', ean: '7890000400004', quantidade: 1, valorUnitario: 10 },
            ],
          },
        ],
      },
      preferencesByUser: {
        uid_fb: [
          // 1. `acabou_antes` 8 dias após 10/11 (em 18/11): EWMA round(0.65*20 + 0.35*8) = round(15.8) = 16d + buy_now
          {
            id: 'mercearia__item_acabou_antes',
            product_type_key: 'mercearia__item_acabou_antes',
            feedback_history: [{ type: 'acabou_antes', date: '2026-11-18T12:00:00.000Z' }],
          },
          // 2. `ainda_tenho` repetido em 2 ciclos distintos no vencimento (`daysUntilNext <= 0`: 21/10 09h e 30/11 12h): alonga +15% (20 -> 23d) + adia -> not_needed
          {
            id: 'mercearia__item_ainda_tenho',
            product_type_key: 'mercearia__item_ainda_tenho',
            feedback_history: [
              { type: 'ainda_tenho', date: '2026-10-21T09:00:00.000Z' },
              { type: 'ainda_tenho', date: '2026-11-30T12:00:00.000Z' },
            ],
          },
          // 3. `quero_comprar` em 18/11 (8d de um ciclo de 20d): 100% neutro na previsão (mantém ciclo 20d, data natural 30/11 e status not_needed)
          {
            id: 'mercearia__item_quero_comprar',
            product_type_key: 'mercearia__item_quero_comprar',
            feedback_history: [{ type: 'quero_comprar', date: '2026-11-18T12:00:00.000Z' }],
          },
          // 4. `agora_nao` (1º voto em 15/11): aplica snooze de clamp(H, 5, 14)d -> not_needed + probabilidade baixa SEM alterar ciclo de 20d
          {
            id: 'mercearia__item_agora_nao',
            product_type_key: 'mercearia__item_agora_nao',
            feedback_history: [{ type: 'agora_nao', date: '2026-11-15T12:00:00.000Z' }],
          },
        ],
      },
    });

    // Referência 20/11 (para acabou_antes, quero_comprar e agora_nao dentro do snooze de 14d pois H=20d -> clamp(20,5,14)=14d)
    await executeRecalculateUser(
      { uid: 'uid_fb', reference_date: '2026-11-20T12:00:00.000Z' },
      store,
    );

    const metrics = store.metricsByUser.get('uid_fb')!;

    const acabou = metrics.get('mercearia__item_acabou_antes')!;
    assert.equal(acabou.urgency_status, 'buy_now');
    assert.equal(acabou.estimated_cycle_days, 19); // EMA 22d / 1.15 = 19d
    assert.equal(acabou.feedback_calibrated_cycle, true);
    assert.equal(acabou.active_feedback_type, 'acabou_antes');

    const quero = metrics.get('mercearia__item_quero_comprar')!;
    assert.equal(quero.urgency_status, 'not_needed');
    assert.equal(quero.estimated_cycle_days, 22);
    assert.equal(quero.feedback_calibrated_cycle, false);
    assert.notEqual(quero.cycle_calculation_mode, 'feedback_adjusted');
    assert.equal(quero.days_until_next_purchase, 12);
    assert.equal(String(quero.next_purchase_date).slice(0, 10), '2026-12-02');
    assert.equal(quero.active_feedback_type, undefined);

    const agoraNao = metrics.get('mercearia__item_agora_nao')!;
    assert.equal(agoraNao.urgency_status, 'not_needed');
    assert.equal(agoraNao.estimated_cycle_days, 22);
    assert.equal(agoraNao.active_feedback_type, 'agora_nao');
    assert.equal(agoraNao.probability_band, 'low');
    assert.ok(typeof agoraNao.snoozed_until === 'string');

    // Referência 03/12 (após vencimento EMA de 22d em 02/12): ainda_tenho em 02/12 reduz taxa -10% e adia -> not_needed
    store.preferencesByUser.get('uid_fb')!.set('mercearia__item_ainda_tenho', {
      id: 'mercearia__item_ainda_tenho',
      product_type_key: 'mercearia__item_ainda_tenho',
      feedback_history: [
        { type: 'ainda_tenho', date: '2026-12-02T12:00:00.000Z' },
      ],
    });
    await executeRecalculateUser(
      { uid: 'uid_fb', reference_date: '2026-12-03T12:00:00.000Z' },
      store,
    );
    const aindaTenho = store.metricsByUser.get('uid_fb')!.get('mercearia__item_ainda_tenho')!;
    assert.ok((aindaTenho.estimated_cycle_days as number) >= 24);
    assert.equal(aindaTenho.feedback_calibrated_cycle, true);
    assert.equal(aindaTenho.urgency_status, 'not_needed');
    assert.ok((aindaTenho.days_until_next_purchase as number) >= 5);

    // Após expirar o snooze de 14d do 1º `agora_nao` (15/11 + 14d = 29/11 -> em 05/12), volta a avaliar normalmente
    const afterSnooze = analyzeItemRepurchase({
      productTypeKey: 'mercearia__item_agora_nao',
      displayName: 'Item Agora Nao',
      referenceDate: '2026-12-05',
      houseTripHorizonDays: 14,
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-10-01', quantity: 1, unitPrice: 10 },
        { date: '2026-10-21', quantity: 1, unitPrice: 10 },
        { date: '2026-11-10', quantity: 1, unitPrice: 10 },
      ],
      preference: {
        feedback_history: [{ type: 'agora_nao', date: '2026-11-15T12:00:00.000Z' }],
      },
    });
    assert.equal(afterSnooze.urgencyStatus, 'buy_now'); // 10/11 + 20d = 30/11; snooze expirou em 29/11
    assert.equal(afterSnooze.estimatedCycleDays, 20); // 1º voto não altera o ciclo
  });
});

describe('Bloco 4 — Decaimento/dormência conceitual (buy_now -> inactive) para real_history e basal_v6', () => {
  it('rebaixa itens abandonados no histórico real e itens basal_v6 nunca comprados para inactive após o limite proporcional', async () => {
    // Validação direta da função pura
    assert.equal(
      evaluateBuyNowOverdueDecay({ daysUntilNext: -10, effectiveCycleDays: 10 }).decayedToInactive,
      false,
    );
    assert.equal(
      evaluateBuyNowOverdueDecay({ daysUntilNext: -35, effectiveCycleDays: 10 }).decayedToInactive,
      true,
    );
    assert.equal(
      evaluateBuyNowOverdueDecay({
        daysUntilNext: -25,
        effectiveCycleDays: 14,
        isBasalWithoutRealPurchase: true,
      }).decayedToInactive,
      true,
    );

    const store = new InMemoryRecalculateUserStore({
      productTaxonomy: [
        {
          id: 'basicos__item_basal_nunca_comprado',
          product_type_key: 'basicos__item_basal_nunca_comprado',
          per_capita_daily_consumption: 0.0357,
          consumption_base_unit: 'kg',
          dimensional_profile: {
            price_basis: 'PER_PACK',
            unit: 'kg',
            typical_net_quantity_base: 1.0,
            base_unit: 'kg',
          },
          default_basal_days: 14,
          active: true,
        },
        {
          id: 'basicos__item_basal_recente',
          product_type_key: 'basicos__item_basal_recente',
          per_capita_daily_consumption: 0.0125,
          consumption_base_unit: 'kg',
          dimensional_profile: {
            price_basis: 'PER_PACK',
            unit: 'kg',
            typical_net_quantity_base: 1.0,
            base_unit: 'kg',
          },
          default_basal_days: 40,
          active: true,
        },
      ],
      globalCatalog: [
        {
          id: 'cat_aband',
          ean: '7890000500001',
          descricao: 'ITEM ABANDONADO 1UN',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Leites',
          produto_generico: 'Item Abandonado',
          product_type_key: 'leites__item_abandonado',
          product_type_label: 'Item Abandonado',
          onde_guardamos_efetivo: 'Geladeira',
        },
        {
          id: 'cat_ativo',
          ean: '7890000500002',
          descricao: 'ITEM ATIVO VENCIDO 1UN',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Leites',
          produto_generico: 'Item Ativo Vencido',
          product_type_key: 'leites__item_ativo_vencido',
          product_type_label: 'Item Ativo Vencido',
          onde_guardamos_efetivo: 'Geladeira',
        },
      ],
      purchasesByUser: {
        uid_decay: [
          // Item abandonado: ciclo 10d (22/08 e 01/09); em 01/11 está atrasado há 51d (> 4x ciclo) -> inactive!
          {
            id: 'nf_d1',
            data_emissao: '2026-08-22T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'ITEM ABANDONADO 1UN', ean: '7890000500001', quantidade: 1, valorUnitario: 8 }],
          },
          {
            id: 'nf_d2',
            data_emissao: '2026-09-01T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'ITEM ABANDONADO 1UN', ean: '7890000500001', quantidade: 1, valorUnitario: 8 }],
          },
          // Item ativo vencido recente: ciclo 10d (10/10 e 20/10); em 01/11 está atrasado há apenas 2d (<= 30d) -> buy_now!
          {
            id: 'nf_d3',
            data_emissao: '2026-10-10T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'ITEM ATIVO VENCIDO 1UN', ean: '7890000500002', quantidade: 1, valorUnitario: 8 }],
          },
          {
            id: 'nf_d4',
            data_emissao: '2026-10-20T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'ITEM ATIVO VENCIDO 1UN', ean: '7890000500002', quantidade: 1, valorUnitario: 8 }],
          },
        ],
      },
      householdProfilesByUser: {
        uid_decay: {
          onboardingVersion: 'v6',
          // Onboarding concluído em 10/09 -> em 01/11 já se passaram 52 dias!
          completedAt: '2026-09-10T12:00:00.000Z',
          answers: {
            adultMen: 1,
            adultWomen: 1,
            children: 0,
            babies: 0,
            shoppingFrequency: 'Toda semana',
          },
          basalCartItems: [
            // Ciclo 14d (de product_taxonomy): prevista 24/09 -> em 01/11 atraso = 38d (> 21d) -> inactive!
            {
              product_type_key: 'basicos__item_basal_nunca_comprado',
              produto_generico: 'Item Basal Nunca Comprado',
              categoria_macro: 'Despensa e mercearia',
              subcategoria: 'Básicos',
              onde_guardamos_efetivo: 'Despensa/Armário',
              dose: 1,
              unit: 'UN',
            },
            // Ciclo explícito 40d: prevista 20/10 -> em 01/11 atraso = 12d (<= 60d) -> permanece buy_now!
            {
              product_type_key: 'basicos__item_basal_recente',
              produto_generico: 'Item Basal Recente',
              categoria_macro: 'Despensa e mercearia',
              subcategoria: 'Básicos',
              onde_guardamos_efetivo: 'Despensa/Armário',
              adjustedCycleDays: 40,
              dose: 1,
              unit: 'UN',
            },
          ],
        },
      },
    });

    await executeRecalculateUser(
      { uid: 'uid_decay', reference_date: '2026-11-01T12:00:00.000Z' },
      store,
    );

    const metrics = store.metricsByUser.get('uid_decay')!;

    // 1. Histórico real abandonado -> inactive
    const abandoned = metrics.get('leites__item_abandonado')!;
    assert.equal(abandoned.urgency_status, 'inactive');
    assert.equal(abandoned.decayed_from_buy_now, true);

    // 2. Histórico real vencido recentemente -> continua buy_now
    const activeDue = metrics.get('leites__item_ativo_vencido')!;
    assert.equal(activeDue.urgency_status, 'buy_now');
    assert.equal(activeDue.decayed_from_buy_now, false);

    // 3. Basal v6 nunca comprado muito atrasado -> inactive
    const basalDecayed = metrics.get('basicos__item_basal_nunca_comprado')!;
    assert.equal(basalDecayed.origem, 'basal_v6');
    assert.equal(basalDecayed.urgency_status, 'inactive');
    assert.equal(basalDecayed.decayed_from_buy_now, true);

    // 4. Basal v6 dentro da tolerância -> continua buy_now
    const basalFreshDue = metrics.get('basicos__item_basal_recente')!;
    assert.equal(basalFreshDue.origem, 'basal_v6');
    assert.equal(basalFreshDue.urgency_status, 'buy_now');
    assert.equal(basalFreshDue.decayed_from_buy_now, false);
  });
});

describe('Bloco 5 — Evolução Conceitual do Motor 3.0 (Blackouts Globais, Anti-Lote, Pesáveis, Feedbacks e Coerência)', () => {
  it('detecta blackout global de envio de notas fiscais e impede inflar ciclo de item com 2 compras para ~186d', async () => {
    const receiptTimeline = [
      '2026-01-05',
      '2026-01-12',
      '2026-01-19',
      // Silêncio global de 186 dias sem nenhuma NF enviada
      '2026-07-24',
      '2026-08-01',
      '2026-08-08',
    ];
    const blackouts = detectGlobalReceiptBlackouts(receiptTimeline);
    assert.equal(blackouts.length, 1);
    assert.equal(blackouts[0]?.from, '2026-01-19');
    assert.equal(blackouts[0]?.to, '2026-07-24');
    assert.ok((blackouts[0]?.gapDays ?? 0) >= 180);

    const store = new InMemoryRecalculateUserStore({
      productTaxonomy: [
        {
          id: 'despensa__item_blackout',
          product_type_key: 'despensa__item_blackout',
          default_basal_days: 24,
          active: true,
        },
      ],
      globalCatalog: [
        {
          id: 'cat_blk_1',
          ean: '7890000600001',
          descricao: 'ITEM GENERICO BLACKOUT 1UN',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Despensa',
          produto_generico: 'Item Blackout',
          product_type_key: 'despensa__item_blackout',
          product_type_label: 'Item Blackout',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
        {
          id: 'cat_blk_other',
          ean: '7890000600002',
          descricao: 'OUTRO ITEM ROTINA 1UN',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Despensa',
          produto_generico: 'Outro Item Rotina',
          product_type_key: 'despensa__outro_item_rotina',
          product_type_label: 'Outro Item Rotina',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
      purchasesByUser: {
        uid_blackout: [
          {
            id: 'nf_b1',
            data_emissao: '2026-01-05T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'ITEM GENERICO BLACKOUT 1UN', ean: '7890000600001', quantidade: 1, valorUnitario: 10 }],
          },
          {
            id: 'nf_b2',
            data_emissao: '2026-01-12T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'OUTRO ITEM ROTINA 1UN', ean: '7890000600002', quantidade: 1, valorUnitario: 5 }],
          },
          {
            id: 'nf_b3',
            data_emissao: '2026-01-19T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'OUTRO ITEM ROTINA 1UN', ean: '7890000600002', quantidade: 1, valorUnitario: 5 }],
          },
          // Blackout de 186 dias sem nenhuma NF
          {
            id: 'nf_b4',
            data_emissao: '2026-07-24T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'ITEM GENERICO BLACKOUT 1UN', ean: '7890000600001', quantidade: 1, valorUnitario: 10 }],
          },
          {
            id: 'nf_b5',
            data_emissao: '2026-08-01T12:00:00.000Z',
            itens: [{ descricaoOriginal: 'OUTRO ITEM ROTINA 1UN', ean: '7890000600002', quantidade: 1, valorUnitario: 5 }],
          },
        ],
      },
    });

    const summary = await executeRecalculateUser(
      { uid: 'uid_blackout', reference_date: '2026-08-05T12:00:00.000Z' },
      store,
    );
    assert.equal(summary.global_receipt_gaps_detected, 1);

    const metric = store.metricsByUser.get('uid_blackout')!.get('despensa__item_blackout')!;
    // Em vez de prever 200d, cai no prior da taxonomia (24d) com confiança baixa e gap contabilizado
    assert.equal(metric.estimated_cycle_days, 24);
    assert.equal(metric.confidence, 'low');
    assert.ok((metric.sampling_gaps_count as number) >= 1);
    assert.equal(metric.global_receipt_gaps_detected, 1);
  });

  it('protege burn_rate_90d contra explosão de compra em lote, colapso para 1 dia e itens pesáveis/unidades mistas', () => {
    // 1. Compra em lote (n >= 3): 2u, 2u, 12u a cada 14 dias -> EMA por intervalo mantém ciclo em 14d sem explosão por lote
    const bulkSpike = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_lote',
      displayName: 'Item Em Lote',
      categoriaMacro: 'Despensa e mercearia',
      referenceDate: '2026-11-25',
      taxonomyBasalCycleDays: 14,
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-10-15', quantity: 2, unitPrice: 5, unit: 'UN' },
        { date: '2026-10-29', quantity: 2, unitPrice: 5, unit: 'UN' },
        { date: '2026-11-12', quantity: 12, unitPrice: 5, unit: 'UN' },
      ],
    });
    assert.equal(bulkSpike.cycleCalculationMode, 'normalized_ema');
    assert.equal(
      bulkSpike.estimatedCycleDays,
      14,
      `Esperava ciclo estável de 14d imune ao pico de quantidade 12u, obteve ${bulkSpike.estimatedCycleDays}d`,
    );

    // 2. Colapso de quantidade (19u depois 2u em 14d): taxa EMA amortecida evita colapso para 1d
    const bulkCollapse = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_colapso',
      displayName: 'Item Colapso',
      categoriaMacro: 'Despensa e mercearia',
      referenceDate: '2026-11-25',
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-11-01', quantity: 19, unitPrice: 2, unit: 'UN' },
        { date: '2026-11-15', quantity: 2, unitPrice: 2, unit: 'UN' },
      ],
    });
    assert.ok(
      bulkCollapse.estimatedCycleDays !== null && bulkCollapse.estimatedCycleDays >= 2,
      `Ciclo não pode colapsar para 1d; obteve ${bulkCollapse.estimatedCycleDays}d`,
    );

    // 3. Item pesável (KG) com pesos variados a cada 10d -> taxa física em kg/dia via EMA
    const weighable = analyzeItemRepurchase({
      productTypeKey: 'hortifruti__item_pesavel',
      displayName: 'Item Pesavel',
      categoriaMacro: 'Hortifrúti',
      referenceDate: '2026-11-25',
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-10-20', quantity: 1.5, unitPrice: 12, unit: 'KG' },
        { date: '2026-10-30', quantity: 0.35, unitPrice: 12, unit: 'KG' },
        { date: '2026-11-09', quantity: 0.4, unitPrice: 12, unit: 'KG' },
      ],
    });
    assert.equal(weighable.isWeighableItem, true);
    assert.equal(weighable.dailyHouseholdConsumptionUnit, 'kg');
    assert.ok(weighable.estimatedCycleDays !== null && weighable.estimatedCycleDays >= 2 && weighable.estimatedCycleDays <= 14);

    // 4. Unidades mistas (UN + KG) -> detectado e blindado
    const mixedMix = hasMixedOrWeighableUnits([
      { date: '2026-10-20', quantity: 1, unitPrice: 10, unit: 'UN' },
      { date: '2026-11-05', quantity: 0.85, unitPrice: 14, unit: 'KG' },
    ]);
    assert.equal(mixedMix.hasMixedUnits, true);
    assert.equal(mixedMix.isWeighable, true);
  });

  it('aplica trava de outlier EMA em intervalo único esparso (>90d) e ignora lacuna em mudança de regime sazonal', () => {
    // 1 único intervalo de 160d (> 120d pausa não perecível): EMA não explode para 160d
    const sparse = analyzeItemRepurchase({
      productTypeKey: 'limpeza__item_esparso',
      displayName: 'Item Esparso',
      categoriaMacro: 'Limpeza',
      taxonomyBasalCycleDays: 30,
      referenceDate: '2026-11-25',
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-06-01', quantity: 1, unitPrice: 15, unit: 'UN' },
        { date: '2026-11-08', quantity: 1, unitPrice: 15, unit: 'UN' },
      ],
    });
    assert.ok(sparse.confidence === 'low' || sparse.confidence === 'medium');
    assert.ok(sparse.estimatedCycleDays !== null && sparse.estimatedCycleDays >= 25 && sparse.estimatedCycleDays <= 50);

    // Mudança de regime em 13m: dois intervalos antigos de 40d, gap 132d (ignorado) e dois recentes de 18d -> EMA converge para baixo
    const regimeShift = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_regime',
      displayName: 'Item Regime',
      categoriaMacro: 'Despensa e mercearia',
      referenceDate: '2026-11-25',
      strictRecurringGatekeeper: false,
      instances: [
        { date: '2026-01-01', quantity: 1, unitPrice: 10, unit: 'UN' },
        { date: '2026-02-10', quantity: 1, unitPrice: 10, unit: 'UN' }, // 40d
        { date: '2026-03-22', quantity: 1, unitPrice: 10, unit: 'UN' }, // 40d
        { date: '2026-08-01', quantity: 1, unitPrice: 10, unit: 'UN' }, // gap 132d (> 3*40=120d)
        { date: '2026-08-19', quantity: 1, unitPrice: 10, unit: 'UN' }, // 18d
        { date: '2026-09-06', quantity: 1, unitPrice: 10, unit: 'UN' }, // 18d
      ],
    });
    assert.equal(regimeShift.cycleCalculationMode, 'normalized_ema');
    assert.ok(regimeShift.estimatedCycleDays !== null && regimeShift.estimatedCycleDays >= 18 && regimeShift.estimatedCycleDays <= 28);
  });

  it('corrige ciclo de vida de ainda_tenho (expira para soon/buy_now/inactive), precisão de horário no mesmo dia e janela EWMA <= 180d', () => {
    const baseInstances = [
      { date: '2026-10-01T12:00:00.000Z', quantity: 1, unitPrice: 10 },
      { date: '2026-10-21T12:00:00.000Z', quantity: 1, unitPrice: 10 },
      { date: '2026-11-10T12:00:00.000Z', quantity: 1, unitPrice: 10 },
    ];
    const fbPref = {
      feedback_history: [{ type: 'ainda_tenho' as const, date: '2026-11-30T12:00:00.000Z' }],
    };
    // Ciclo = 20d -> no vencimento (30/11) reduz taxa -10% (22d) e adia max(H=7d, round(22*0.3)=7d) -> alvo 2026-12-07
    // 1. Dia 0 do adiamento (30/11): not_needed
    const atDay0 = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_at',
      displayName: 'Item AT',
      referenceDate: '2026-11-30',
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
      preference: fbPref,
    });
    assert.equal(atDay0.urgencyStatus, 'not_needed');

    // 2. Dentro da janela soon (05/12, faltando 2d <= 3d): soon
    const atSoon = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_at',
      displayName: 'Item AT',
      referenceDate: '2026-12-05',
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
      preference: fbPref,
    });
    assert.equal(atSoon.urgencyStatus, 'soon');

    // 3. Após expirar adiamento (08/12, -1d): buy_now (NÃO trava eternamente em not_needed!)
    const atExpired = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_at',
      displayName: 'Item AT',
      referenceDate: '2026-12-08',
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
      preference: fbPref,
    });
    assert.equal(atExpired.urgencyStatus, 'buy_now');

    // 4a. Atraso intermediário após expirar (15/02/2027, -70d > 3x ciclo): zona de decaimento progressivo (prob baixa)
    const atProgressiveDecay = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_at',
      displayName: 'Item AT',
      referenceDate: '2027-02-15',
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
      preference: fbPref,
    });
    assert.ok(atProgressiveDecay.repurchaseProbability < 50);
    assert.equal(atProgressiveDecay.probabilityBand, 'low');

    // 4b. Muito após expirar (15/03/2027, > 4.0x ciclo): decai para inactive!
    const atDecayed = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_at',
      displayName: 'Item AT',
      referenceDate: '2027-03-15',
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
      preference: fbPref,
    });
    assert.equal(atDecayed.urgencyStatus, 'inactive');
    assert.equal(atDecayed.decayedFromBuyNow, true);
    assert.ok(atDecayed.repurchaseProbability <= 5);

    // 5. Mesmo comportamento no helper basal_v6 (`applyFeedbackAndDecayToCycleAnchor`)
    const basalAtExpired = applyFeedbackAndDecayToCycleAnchor({
      baseCycleDays: 20,
      anchorDateIso: '2026-11-10T12:00:00.000Z',
      referenceDateIso: '2026-12-08T12:00:00.000Z',
      preference: fbPref,
      isBasalWithoutRealPurchase: true,
    });
    assert.equal(basalAtExpired.urgencyStatus, 'buy_now');

    // 6. Precisão de horário no mesmo dia: `quero_comprar` às 09h + compra às 18h limpa `buy_now`
    const sameDayDebounced = consolidateFeedbacksWith72hDebounce(
      [{ type: 'quero_comprar', date: '2026-11-10T09:00:00.000Z' }],
      ['2026-11-10T18:00:00.000Z'],
    );
    assert.equal(sameDayDebounced.latestEffective, null);

    const sameDayAfterPurchase = consolidateFeedbacksWith72hDebounce(
      [{ type: 'quero_comprar', date: '2026-11-10T20:00:00.000Z' }],
      ['2026-11-10T10:00:00.000Z'],
    );
    assert.equal(sameDayAfterPurchase.latestEffective?.type, 'quero_comprar');

    // 7. Janela EWMA <= 180d: `acabou_antes` de 220 dias atrás NÃO distorce ciclo atual
    const ancientFeedback = analyzeItemRepurchase({
      productTypeKey: 'despensa__item_ewma_old',
      displayName: 'Item EWMA Antigo',
      referenceDate: '2026-11-20',
      taxonomyBasalCycleDays: 20,
      strictRecurringGatekeeper: false,
      instances: baseInstances,
      preference: {
        feedback_history: [{ type: 'acabou_antes', date: '2026-04-01T12:00:00.000Z' }],
      },
    });
    assert.equal(ancientFeedback.estimatedCycleDays, 20);
    assert.equal(ancientFeedback.feedbackCalibratedCycle, false);
  });

  it('usa janela soon proporcional, garante coerência de confiança/passivo, honra basal_config, updatedAt de item_preferences e fallback de preço unitário', async () => {
    // 1. Limiar proporcional de `soon`: ciclo 6d -> 2d; ciclo 20d -> 4d; ciclo 35d -> 7d
    assert.equal(computeProportionalSoonThresholdDays(6), 2);
    assert.equal(computeProportionalSoonThresholdDays(20), 4);
    assert.equal(computeProportionalSoonThresholdDays(35), 7);
    assert.equal(computeProportionalSoonThresholdDays(90), 7);

    // 2. Ocasional jamais exibe `confidence: 'high'` e item passivo (>13m) nunca vira `buy_now`
    const occasionalGroup = computeRecurrenceAndPredictionForGroup({
      purchaseTimestampsMs: [
        Date.parse('2026-10-01T12:00:00.000Z'),
        Date.parse('2026-10-15T12:00:00.000Z'),
        Date.parse('2026-10-29T12:00:00.000Z'),
      ],
      referenceMs: Date.parse('2026-11-05T12:00:00.000Z'),
      userPreference: { isRecurring: false, manual_override: true },
      productTypeKey: 'despensa__item_ocasional',
      displayName: 'Item Ocasional',
    });
    assert.equal(occasionalGroup.isRecurring, false);
    assert.equal(occasionalGroup.confidence, 'low');

    const passiveForcedRecurring = computeRecurrenceAndPredictionForGroup({
      purchaseTimestampsMs: [
        Date.parse('2024-01-10T12:00:00.000Z'),
        Date.parse('2024-02-10T12:00:00.000Z'),
      ],
      referenceMs: Date.parse('2026-11-20T12:00:00.000Z'),
      userPreference: { isRecurring: true, manual_override: true },
      productTypeKey: 'despensa__item_passivo',
      displayName: 'Item Passivo',
    });
    assert.equal(passiveForcedRecurring.urgency_status, 'inactive');

    // 3. Integração completa no executeRecalculateUser:
    // - `basal_config.enabled: false` bloqueia nó no Basal v6
    // - `basal_v6` emite `confidence: 'low'` e `quantidade_habitual`
    // - `item_preferences` mais recente (`updatedAt`) vence `preferencias_itens` antigo
    // - `valorTotal / quantidade` calcula `last_unit_price` quando `valorUnitario` ausente
    // - `unresolved_feedback_count` contabiliza feedback sem chave correspondente
    const store = new InMemoryRecalculateUserStore({
      productTaxonomy: [
        {
          id: 'despensa__item_basal_ativo',
          product_type_key: 'despensa__item_basal_ativo',
          default_basal_days: 20,
          active: true,
          basal_config: { enabled: true, ruler_dimension: 'none', min_rating: 0 },
        },
        {
          id: 'despensa__item_basal_desligado',
          product_type_key: 'despensa__item_basal_desligado',
          default_basal_days: 20,
          active: true,
          basal_config: { enabled: false },
        },
        {
          id: 'despensa__item_pref_novo',
          product_type_key: 'despensa__item_pref_novo',
          default_basal_days: 15,
          active: true,
        },
      ],
      globalCatalog: [
        {
          id: 'cat_pref_1',
          ean: '7890000700001',
          descricao: 'ITEM PREF NOVO 1UN',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Despensa',
          produto_generico: 'Item Pref Novo',
          product_type_key: 'despensa__item_pref_novo',
          product_type_label: 'Item Pref Novo',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
      purchasesByUser: {
        uid_full: [
          {
            id: 'nf_f1',
            data_emissao: '2026-10-20T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM PREF NOVO 1UN', ean: '7890000700001', quantidade: 2, valorTotal: 25.0 },
            ],
          },
          {
            id: 'nf_f2',
            data_emissao: '2026-11-10T12:00:00.000Z',
            itens: [
              { descricaoOriginal: 'ITEM PREF NOVO 1UN', ean: '7890000700001', quantidade: 2, valorTotal: 28.0 },
            ],
          },
        ],
      },
      preferencesByUser: {
        uid_full: [
          {
            id: 'despensa__item_pref_novo',
            product_type_key: 'despensa__item_pref_novo',
            custom_cycle_days: 30,
            updatedAt: '2026-11-01T10:00:00.000Z',
          },
        ],
      },
      itemPreferencesByUser: {
        uid_full: [
          {
            id: 'pref_item_pref_novo',
            product_type_key: 'despensa__item_pref_novo',
            isManualFrequency: true,
            customCycleDays: 12,
            updatedAt: '2026-11-15T10:00:00.000Z',
          },
        ],
      },
      feedbackEventsByUser: {
        uid_full: [
          {
            id: 'fb_orphan_1',
            itemKey: 'chave_totalmente_inexistente_xyz',
            acao: 'quero_comprar',
            timestamp: '2026-11-15T12:00:00.000Z',
          },
        ],
      },
      householdProfilesByUser: {
        uid_full: {
          onboardingVersion: 'v6',
          completedAt: '2026-11-10T12:00:00.000Z',
          answers: { adultMen: 1, adultWomen: 1 },
          basalCartItems: [
            {
              product_type_key: 'despensa__item_basal_ativo',
              produto_generico: 'Item Basal Ativo',
              categoria_macro: 'Despensa e mercearia',
              subcategoria: 'Despensa',
              onde_guardamos_efetivo: 'Despensa/Armário',
              dose: 2,
              unit: 'UN',
            },
            {
              product_type_key: 'despensa__item_basal_desligado',
              produto_generico: 'Item Basal Desligado',
              categoria_macro: 'Despensa e mercearia',
              subcategoria: 'Despensa',
              onde_guardamos_efetivo: 'Despensa/Armário',
              dose: 1,
              unit: 'UN',
            },
          ],
        },
      },
    });

    const summary = await executeRecalculateUser(
      { uid: 'uid_full', reference_date: '2026-11-16T12:00:00.000Z' },
      store,
    );
    assert.equal(summary.unresolved_feedback_count, 1);

    const metrics = store.metricsByUser.get('uid_full')!;

    // `item_preferences` mais recente (12d) prevaleceu sobre `preferencias_itens` antigo (30d)
    const prefMetric = metrics.get('despensa__item_pref_novo')!;
    assert.equal(prefMetric.estimated_cycle_days, 12);
    assert.equal(prefMetric.last_unit_price, 14); // 28.0 / 2
    assert.equal(prefMetric.quantidade_habitual, 2);
    assert.equal(prefMetric.habitual_quantity, 2);

    // Basal desligado em `product_taxonomy.basal_config` foi bloqueado
    assert.equal(metrics.has('despensa__item_basal_desligado'), false);

    // Basal ativo emitiu `confidence: 'low'` e `quantidade_habitual`
    const basalAtivo = metrics.get('despensa__item_basal_ativo')!;
    assert.equal(basalAtivo.origem, 'basal_v6');
    assert.equal(basalAtivo.confidence, 'low');
    assert.equal(basalAtivo.quantidade_habitual, 2);
  });
});

