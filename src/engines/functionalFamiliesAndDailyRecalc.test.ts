import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import test from 'node:test';
import {
  buildFunctionalFamilyByKeyMap,
  resolveFunctionalFamilyForNode,
} from './functionalFamilies.ts';
import {
  parseHouseholdBasalProfile,
  planBasalV6MetricsForUser,
  type RealGroupSnapshotForBasal,
} from '../services/householdBasalProfileService.ts';
import {
  executeRecalculateUser,
  type RecalculateUserBatchOp,
  type RecalculateUserStore,
} from '../functions/recalculateUser.ts';
import {
  seedFunctionalFamiliesOnTaxonomy,
  type ProductTaxonomyNodeDoc,
  type ProductTaxonomyStore,
} from '../services/taxonomyCommercialEnricher.ts';
import { createCoreHttpRouter } from '../functions/http.ts';
import { InMemoryZeroTouchQueueStore } from '../services/zeroTouchQueueService.ts';

test('functionalFamilies: resolve mapa conceitual, overrides manuais e exclui complementares/arroz_arboreo', () => {
  assert.equal(resolveFunctionalFamilyForNode('iogurtes__iogurte'), 'yogurt_regular');
  assert.equal(resolveFunctionalFamilyForNode('iogurtes__iogurte_natural'), 'yogurt_regular');
  assert.equal(resolveFunctionalFamilyForNode('cafes_e_chas__cafe_em_po'), 'coffee');
  assert.equal(resolveFunctionalFamilyForNode('cafes_e_chas__cafe_em_capsula'), 'coffee');
  assert.equal(resolveFunctionalFamilyForNode('graos_e_cereais__arroz_branco'), 'rice_daily');
  assert.equal(resolveFunctionalFamilyForNode('graos_e_cereais__arroz_integral'), 'rice_daily');

  // Arroz arbóreo (risoto/culinária) permanece intencionalmente fora de rice_daily
  assert.equal(resolveFunctionalFamilyForNode('graos_e_cereais__arroz_arboreo'), null);

  // Complementares jamais são agrupados
  assert.equal(resolveFunctionalFamilyForNode('cuidados_com_o_cabelo__shampoo'), null);
  assert.equal(resolveFunctionalFamilyForNode('cuidados_com_o_cabelo__condicionador'), null);
  assert.equal(resolveFunctionalFamilyForNode('acucares_e_adocantes__acucar'), null);
  assert.equal(resolveFunctionalFamilyForNode('acucares_e_adocantes__adocante'), null);
  assert.equal(resolveFunctionalFamilyForNode('alvejantes_e_desinfetantes__agua_sanitaria'), null);
  assert.equal(resolveFunctionalFamilyForNode('alvejantes_e_desinfetantes__desinfetante'), null);

  // Override manual na product_taxonomy tem precedência (inclusive null explícito)
  const map = buildFunctionalFamilyByKeyMap([
    {
      id: 'iogurtes__iogurte',
      product_type_key: 'iogurtes__iogurte',
      functional_family: null,
      manual_commercial_fields: { functional_family: true },
    },
    {
      id: 'graos_e_cereais__lentilha',
      product_type_key: 'graos_e_cereais__lentilha',
      functional_family: 'beans',
    },
  ]);
  assert.equal(map.get('iogurtes__iogurte'), null);
  assert.equal(map.get('graos_e_cereais__lentilha'), 'beans');
});

test('planBasalV6MetricsForUser: aposenta basal por família real (mesmo com quero_comprar), protege dedicated_member e complementares, e deduplica intra-basal', () => {
  const profile = parseHouseholdBasalProfile({
    onboardingVersion: 'v6',
    completedAt: '2026-12-01T12:00:00.000Z',
    answers: {
      adultMen: 1,
      adultWomen: 1,
      children: 0,
      babies: 0,
      shoppingFrequency: 'Semanal',
      medicalRestrictions: [{ code: 'strict_celiac_gluten', affectedCount: 1 }],
    },
    basalCartItems: [
      {
        product_type_key: 'iogurtes__iogurte',
        produto_generico: 'Iogurte',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Iogurtes',
        onde_guardamos_efetivo: 'Geladeira',
        adjustedCycleDays: 14,
        dose: 2,
        unit: 'UN',
        finalScore: 80,
      },
      {
        product_type_key: 'cafes_e_chas__cafe_em_po',
        produto_generico: 'Café em Pó',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Cafés e Chás',
        onde_guardamos_efetivo: 'Despensa/Armário',
        adjustedCycleDays: 21,
        dose: 1,
        unit: 'UN',
        finalScore: 82,
      },
      {
        product_type_key: 'graos_e_cereais__arroz_integral',
        produto_generico: 'Arroz Integral',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos e Cereais',
        onde_guardamos_efetivo: 'Despensa/Armário',
        adjustedCycleDays: 30,
        dose: 1,
        unit: 'UN',
        finalScore: 80,
      },
      {
        product_type_key: 'cuidados_com_o_cabelo__shampoo',
        produto_generico: 'Shampoo',
        categoria_macro: 'Higiene e beleza',
        subcategoria: 'Cuidados com o Cabelo',
        onde_guardamos_efetivo: 'Banheiro',
        adjustedCycleDays: 30,
        dose: 1,
        unit: 'UN',
        finalScore: 80,
      },
      {
        product_type_key: 'paes__pao_de_forma_sem_gluten',
        produto_generico: 'Pão de Forma Sem Glúten',
        categoria_macro: 'Padaria e café da manhã',
        subcategoria: 'Pães',
        onde_guardamos_efetivo: 'Despensa/Armário',
        adjustedCycleDays: 14,
        dose: 1,
        unit: 'UN',
        member_scope: 'dedicated_member',
        strict_medical_tags: ['strict_celiac_gluten'],
        affected_members_count: 1,
        total_household_humans: 2,
        finalScore: 95,
      },
      // Duplicidade intra-basal legada: banana_prata (70) e banana_nanica (88)
      {
        product_type_key: 'frutas__banana_prata',
        produto_generico: 'Banana Prata',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
        adjustedCycleDays: 7,
        dose: 1,
        unit: 'KG',
        finalScore: 70,
      },
      {
        product_type_key: 'frutas__banana_nanica',
        produto_generico: 'Banana Nanica',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
        adjustedCycleDays: 7,
        dose: 1,
        unit: 'KG',
        finalScore: 88,
      },
    ],
  });
  assert.ok(profile);

  const makeReal = (ptk: string, pc: number, distinctDates: number): RealGroupSnapshotForBasal => ({
    product_type_key: ptk,
    product_type_label: ptk,
    produto_generico: ptk,
    categoria_macro: 'Despensa e mercearia',
    subcategoria: 'Sub',
    onde_guardamos_efetivo: 'Despensa/Armário',
    purchaseCount: pc,
    distinctDatesCount: distinctDates,
    lastPurchaseMs: Date.parse('2026-12-15T12:00:00.000Z'),
    lastPurchaseId: 'c1',
    lastMarket: 'Mambo',
    lastPrice: 10,
    totalQuantity: pc,
  });

  const realGroupsByKey = new Map<string, RealGroupSnapshotForBasal>([
    ['iogurtes__iogurte_natural', makeReal('iogurtes__iogurte_natural', 10, 8)],
    ['cafes_e_chas__cafe_em_capsula', makeReal('cafes_e_chas__cafe_em_capsula', 5, 4)],
    ['graos_e_cereais__arroz_arboreo', makeReal('graos_e_cereais__arroz_arboreo', 1, 1)],
    ['cuidados_com_o_cabelo__condicionador', makeReal('cuidados_com_o_cabelo__condicionador', 2, 2)],
    ['paes__pao_de_forma_tradicional', makeReal('paes__pao_de_forma_tradicional', 6, 5)],
  ]);

  // Simula feedback `quero_comprar` prévio no iogurte basal
  const prefByKey = new Map<string, Record<string, unknown>>([
    [
      'iogurtes__iogurte',
      {
        product_type_key: 'iogurtes__iogurte',
        reactivated_by_feedback: 'quero_comprar',
        feedback_events: [{ type: 'quero_comprar', date: '2026-12-14T12:00:00.000Z' }],
      },
    ],
  ]);

  const outcome = planBasalV6MetricsForUser({
    uid: 'u_test',
    profile,
    realGroupsByKey,
    prefByKey,
    referenceMs: Date.parse('2026-12-15T15:00:00.000Z'),
    nowIso: '2026-12-15T15:00:00.000Z',
  });

  const emittedKeys = outcome.basalMetrics.map((m) => m.product_type_key);

  // 1) Aposentados automaticamente pela família real (inclusive iogurte com quero_comprar)
  assert.ok(!emittedKeys.includes('iogurtes__iogurte'));
  assert.ok(!emittedKeys.includes('cafes_e_chas__cafe_em_po'));
  assert.equal(outcome.retiredByFunctionalFamilyCount, 2);

  // 2) Arroz integral mantido (arroz_arboreo NÃO está em rice_daily)
  assert.ok(emittedKeys.includes('graos_e_cereais__arroz_integral'));

  // 3) Shampoo mantido (condicionador é complementar)
  assert.ok(emittedKeys.includes('cuidados_com_o_cabelo__shampoo'));

  // 4) Pão sem glúten dedicated_member PROTEGIDO apesar de pão tradicional real
  assert.ok(emittedKeys.includes('paes__pao_de_forma_sem_gluten'));

  // 5) Deduplicação intra-basal legada mantém apenas banana_nanica (maior score 88 > 70)
  assert.ok(emittedKeys.includes('frutas__banana_nanica'));
  assert.ok(!emittedKeys.includes('frutas__banana_prata'));
  assert.equal(outcome.deduplicatedIntraBasalCount, 1);
});

test('executeRecalculateUser: remove documento antigo de iogurte basal (com quero_comprar) de metricas_previsoes quando existe iogurte_natural real', async () => {
  const committedOps: RecalculateUserBatchOp[] = [];
  const store: RecalculateUserStore = {
    async listUserPurchases() {
      return [
        {
          id: 'nf_1',
          data: '2026-12-01T12:00:00.000Z',
          estabelecimento: 'Mambo',
          itens: [
            {
              descricao: 'IOGURTE NATURAL INTEGRAL',
              quantidade: 2,
              unidade: 'UN',
              valorUnitario: 5.5,
              product_type_key: 'iogurtes__iogurte_natural',
              produto_generico: 'Iogurte Natural',
              categoria_macro: 'Frios e laticínios',
              subcategoria: 'Iogurtes',
              onde_guardamos_efetivo: 'Geladeira',
            },
          ],
        },
        {
          id: 'nf_2',
          data: '2026-12-15T12:00:00.000Z',
          estabelecimento: 'Mambo',
          itens: [
            {
              descricao: 'IOGURTE NATURAL INTEGRAL',
              quantidade: 2,
              unidade: 'UN',
              valorUnitario: 5.5,
              product_type_key: 'iogurtes__iogurte_natural',
              produto_generico: 'Iogurte Natural',
              categoria_macro: 'Frios e laticínios',
              subcategoria: 'Iogurtes',
              onde_guardamos_efetivo: 'Geladeira',
            },
          ],
        },
      ];
    },
    async listGlobalCatalog() {
      return [];
    },
    async listUserPreferences() {
      return [];
    },
    async listUserItemPreferences() {
      return [];
    },
    async listUserFeedbackEvents() {
      return [
        {
          id: 'fb_quero_iogurte',
          itemKey: 'iogurtes__iogurte',
          type: 'quero_comprar',
          timestamp: '2026-12-14T12:00:00.000Z',
        },
      ];
    },
    async listUserExpandedItemIds() {
      return [];
    },
    async listUserMetricIds() {
      return ['iogurtes__iogurte', 'iogurtes__iogurte_natural'];
    },
    async listProductTaxonomy() {
      return [
        {
          id: 'iogurtes__iogurte',
          product_type_key: 'iogurtes__iogurte',
          produto_generico: 'Iogurte',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Iogurtes',
          onde_guardamos_efetivo: 'Geladeira',
          default_basal_days: 14,
          functional_family: 'yogurt_regular',
          active: true,
        },
        {
          id: 'iogurtes__iogurte_natural',
          product_type_key: 'iogurtes__iogurte_natural',
          produto_generico: 'Iogurte Natural',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Iogurtes',
          onde_guardamos_efetivo: 'Geladeira',
          default_basal_days: 14,
          functional_family: 'yogurt_regular',
          active: true,
        },
      ];
    },
    async getUserHouseholdProfile() {
      return {
        onboardingVersion: 'v6',
        completedAt: '2026-12-01T12:00:00.000Z',
        answers: { adultMen: 1, adultWomen: 1 },
        basalCartItems: [
          {
            product_type_key: 'iogurtes__iogurte',
            produto_generico: 'Iogurte',
            categoria_macro: 'Frios e laticínios',
            subcategoria: 'Iogurtes',
            onde_guardamos_efetivo: 'Geladeira',
            adjustedCycleDays: 14,
            dose: 2,
            unit: 'UN',
          },
        ],
      };
    },
    async commitOperations(ops) {
      committedOps.push(...ops);
      return { batchesCommitted: 1 };
    },
  };

  const summary = await executeRecalculateUser(
    { uid: 'u_recalc_fam', reference_date: '2026-12-15T18:00:00.000Z' },
    store,
  );

  assert.equal(summary.basal_retired_by_functional_family, 1);
  assert.equal(summary.stale_metrics_removed, 1);

  const deletedMetricIds = committedOps
    .filter((op) => op.type === 'delete' && op.collectionPath === 'users/u_recalc_fam/metricas_previsoes')
    .map((op) => op.docId);
  const writtenMetricIds = committedOps
    .filter((op) => op.type === 'set' && op.collectionPath === 'users/u_recalc_fam/metricas_previsoes')
    .map((op) => op.docId);

  assert.deepEqual(deletedMetricIds, ['iogurtes__iogurte']);
  assert.deepEqual(writtenMetricIds, ['iogurtes__iogurte_natural']);
});

test('seedFunctionalFamiliesOnTaxonomy: preserva manual_override e manual_commercial_fields.functional_family', async () => {
  const savedPatches = new Map<string, Record<string, unknown>>();
  const nodes: ProductTaxonomyNodeDoc[] = [
    {
      id: 'iogurtes__iogurte',
      product_type_key: 'iogurtes__iogurte',
      produto_generico: 'Iogurte',
      product_type_label: 'Iogurte',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Iogurtes',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
    },
    {
      id: 'cafes_e_chas__cafe_em_po',
      product_type_key: 'cafes_e_chas__cafe_em_po',
      produto_generico: 'Café em Pó',
      product_type_label: 'Café em Pó',
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Cafés e Chás',
      onde_guardamos_efetivo: 'Despensa/Armário',
      active: true,
      manual_override: true,
    },
  ];
  const taxonomyStore: ProductTaxonomyStore = {
    async listTaxonomyNodes() {
      return nodes;
    },
    async getTaxonomyNode(docId) {
      return nodes.find((n) => n.id === docId) ?? null;
    },
    async saveTaxonomyNode(docId, patch) {
      savedPatches.set(docId, patch);
    },
    async listCatalogSummary() {
      return [];
    },
  };

  const res = await seedFunctionalFamiliesOnTaxonomy(
    { dryRun: false, nowFn: () => new Date('2026-12-15T18:00:00.000Z') },
    { taxonomyStore },
  );

  assert.ok(res.updated_keys.includes('iogurtes__iogurte'));
  assert.ok(res.preserved_manual_keys.includes('cafes_e_chas__cafe_em_po'));
  assert.equal(savedPatches.get('iogurtes__iogurte')?.functional_family, 'yogurt_regular');
  assert.equal(savedPatches.has('cafes_e_chas__cafe_em_po'), false);
});

test('POST /api/core/user-signal: persiste feedback idempotente antes do dreno imediato quando feedback_id é enviado', async () => {
  const callOrder: string[] = [];
  const persistedFeedbacks: Array<{ uid: string; feedbackId: string; record: Record<string, unknown> }> = [];
  const queueStore = new InMemoryZeroTouchQueueStore();

  const app = express();
  app.use(express.json());
  app.use(
    '/api/core',
    createCoreHttpRouter({
      verifyFirebaseIdToken: async (tok) => (tok === 'valid_tok' ? { uid: 'u_mobile_1' } : null),
      getZeroTouchQueueStore: () => queueStore,
      upsertUserFeedbackEvent: async (params) => {
        callOrder.push('persist_feedback');
        persistedFeedbacks.push(params);
      },
      drainUserQueue: async ({ uid }) => {
        callOrder.push('drain_recalc');
        const alreadyDrained = callOrder.filter((c) => c === 'drain_recalc').length > 1;
        if (alreadyDrained) {
          return {
            ok: true,
            claimed_count: 0,
            completed_count: 0,
            failed_count: 0,
            jobs: [],
          };
        }
        return {
          ok: true,
          claimed_count: 1,
          completed_count: 1,
          failed_count: 0,
          jobs: [
            {
              job_id: `recalc_${uid}`,
              uid,
              status: 'completed',
              batch_receipt_count: 1,
              dirty_catalog_ids_count: 0,
              summary: {
                canonical_nodes_enriched: 0,
                commercial_items_processed: 0,
                eans_recovered: 0,
                commercial_enriched: 0,
                dedup_merged_count: 0,
                dedup_updated_user_expanded_refs: 0,
                propagation_users_synced: 0,
                propagation_items_updated: 0,
                recalculate_executed: true,
                recalculate_expanded_written: 10,
                recalculate_metrics_written: 40,
                extra_uids_enqueued: [],
                finished_at: new Date().toISOString(),
              },
              error: null,
            },
          ],
        };
      },
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };

  try {
    const resp = await fetch(`http://127.0.0.1:${address.port}/api/core/user-signal`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer valid_tok',
      },
      body: JSON.stringify({
        uid: 'u_mobile_1',
        event: 'feedback_recorded',
        product_type_key: 'iogurtes__iogurte_natural',
        feedback_action: 'ainda_tenho',
        feedback_id: 'fb_client_123',
        feedback_metadata: {
          produto_generico: 'Iogurte Natural',
          origem_evento: 'mobile_card',
        },
      }),
    });

    assert.equal(resp.status, 202);
    const json = (await resp.json()) as { ok: boolean; data: Record<string, unknown> };
    assert.equal(json.ok, true);
    assert.equal(json.data.feedback_persisted, true);
    assert.equal(json.data.recalculated_immediately, true);
    assert.equal(callOrder[0], 'persist_feedback');
    assert.equal(callOrder[1], 'drain_recalc');
    assert.equal(persistedFeedbacks.length, 1);
    assert.equal(persistedFeedbacks[0]?.feedbackId, 'fb_client_123');
    assert.equal(persistedFeedbacks[0]?.record.type, 'ainda_tenho');
    assert.equal(persistedFeedbacks[0]?.record.itemKey, 'iogurtes__iogurte_natural');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
