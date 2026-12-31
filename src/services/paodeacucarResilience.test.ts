import assert from 'node:assert/strict';
import test from 'node:test';
import {
  runNightlyCatalogRefreshSlice,
  type StoreEanIndexCheckpointDoc,
  type StoreEanIndexRecord,
  type StoreEanIndexStore,
  type StoreSkuIndexRecord,
} from './storeEanIndexService.ts';
import type { FetchLike } from './storeCategoryTreeService.ts';

class MockStoreEanIndexStore implements StoreEanIndexStore {
  public checkpoint: StoreEanIndexCheckpointDoc | null = null;
  public readonly skus = new Map<string, StoreSkuIndexRecord>();

  async upsertIndexRecordsBatch(records: ReadonlyArray<StoreEanIndexRecord>): Promise<number> {
    return records.length;
  }

  async upsertSkuIndexRecordsBatchWithStats(records: ReadonlyArray<StoreSkuIndexRecord>) {
    let created = 0;
    let updated = 0;
    for (const r of records) {
      const key = `${r.network}__${r.store_sku_id}`;
      if (this.skus.has(key)) updated += 1;
      else created += 1;
      this.skus.set(key, r);
    }
    return { total: created + updated, created, updated };
  }

  async upsertMarketOffersBatch(offers: ReadonlyArray<unknown>): Promise<number> {
    return offers.length;
  }

  async lookupByEan() {
    return {};
  }

  async lookupBatchByEans() {
    return new Map();
  }

  async listAllEntries() {
    return [];
  }

  async listStMarcheDeparaSkus() {
    return new Map();
  }

  async getCheckpoint(): Promise<StoreEanIndexCheckpointDoc | null> {
    return this.checkpoint;
  }

  async saveCheckpoint(checkpoint: StoreEanIndexCheckpointDoc): Promise<void> {
    this.checkpoint = checkpoint;
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function parseBody(init?: RequestInit): { multiCategory?: string; page?: number } {
  if (!init?.body || typeof init.body !== 'string') return {};
  try {
    return JSON.parse(init.body) as { multiCategory?: string; page?: number };
  } catch {
    return {};
  }
}

test('paodeacucar: retry curto com Connection: close e skip de categoria após 2 falhas sem abortar o ciclo', async () => {
  const store = new MockStoreEanIndexStore();
  const seenHeadersByCall: Array<{ category?: string; page?: number; connectionHeader: string | null }> = [];
  let page2Attempts = 0;

  const mockFetch: FetchLike = async (_input, init) => {
    const body = parseBody(init);
    const hdrs = new Headers(init?.headers);
    seenHeadersByCall.push({
      category: body.multiCategory,
      page: body.page,
      connectionHeader: hdrs.get('connection'),
    });

    // Departamento 0 ('alimentos'): página 1 OK com totalPages: 3; página 2 falha sempre com socket error
    if (body.multiCategory === 'alimentos' && body.page === 1) {
      return jsonResponse({
        totalPages: 3,
        products: [
          {
            id: 1001,
            sku: '1001',
            name: 'Arroz Branco Tipo 1 5kg',
            price: 29.9,
            priceFrom: 34.9,
            stock: true,
          },
        ],
      });
    }

    if (body.multiCategory === 'alimentos' && body.page === 2) {
      page2Attempts += 1;
      const err = new Error('fetch failed') as Error & { cause?: { code?: string } };
      err.cause = { code: 'UND_ERR_SOCKET' };
      throw err;
    }

    // Departamento 1 ('bebidas'): página 1 OK com totalPages: 1
    if (body.multiCategory === 'bebidas' && body.page === 1) {
      return jsonResponse({
        totalPages: 1,
        products: [
          {
            id: 2001,
            sku: '2001',
            name: 'Água Mineral Sem Gás 1,5L',
            price: 3.5,
            priceFrom: 3.5,
            stock: true,
          },
        ],
      });
    }

    return jsonResponse({ totalPages: 1, products: [] });
  };

  const result = await runNightlyCatalogRefreshSlice(
    {
      network: 'paodeacucar',
      maxPages: 3,
      force: true,
    },
    {
      store,
      fetchFn: mockFetch,
      nowFn: () => new Date('2026-12-24T07:00:00.000Z'),
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.network, 'paodeacucar');
  // 1 tentativa inicial + 2 retries curtos = 3 tentativas na página 2 antes de pular a categoria
  assert.equal(page2Attempts, 3);
  // Todas as chamadas da GPA devem enviar Connection: close
  assert.ok(
    seenHeadersByCall.length > 0 &&
      seenHeadersByCall.every((c) => c.connectionHeader?.toLowerCase() === 'close'),
    'Esperava header Connection: close nas chamadas do Pão de Açúcar',
  );
  // Avançou para a categoria seguinte ('bebidas') e coletou produto sem abortar
  assert.ok(result.skus_created >= 2, `Esperava >= 2 SKUs coletados, obtido ${result.skus_created}`);
  assert.ok((result.warnings?.length ?? 0) >= 1, 'Esperava aviso registrado para categoria pulada');
  assert.equal(result.last_run_record?.status, 'PARCIAL');
  assert.equal(result.last_run_record?.cause_code, 'UND_ERR_SOCKET');

  const checkpoint = await store.getCheckpoint();
  assert.equal(checkpoint?.last_run_by_network?.paodeacucar?.status, 'PARCIAL');
  assert.equal(checkpoint?.last_run_by_network?.paodeacucar?.cause_code, 'UND_ERR_SOCKET');
  assert.equal(checkpoint?.recent_runs_by_network?.paodeacucar?.length, 1);
});

test('paodeacucar: respeita totalPages da resposta anterior e não solicita página além do limite', async () => {
  const store = new MockStoreEanIndexStore();
  const requestedPagesAlimentos: number[] = [];

  const mockFetch: FetchLike = async (_input, init) => {
    const body = parseBody(init);
    const dept = body.multiCategory ?? '';
    const page = Number(body.page ?? 1);

    if (dept === 'alimentos') {
      requestedPagesAlimentos.push(page);
      return jsonResponse({
        totalPages: 2,
        products: [
          {
            id: 3000 + page,
            sku: String(3000 + page),
            name: `Produto Alimentos P${page}`,
            price: 12.5,
            stock: true,
          },
        ],
      });
    }

    return jsonResponse({ totalPages: 1, products: [] });
  };

  const result = await runNightlyCatalogRefreshSlice(
    {
      network: 'paodeacucar',
      maxPages: 4,
      force: true,
    },
    {
      store,
      fetchFn: mockFetch,
      nowFn: () => new Date('2026-12-24T08:00:00.000Z'),
    },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(requestedPagesAlimentos, [1, 2]);
  assert.equal(result.last_run_record?.status, 'OK');
});

test('paodeacucar: preserva 0 retries em WAF 403/429 e limita histórico recente a 5 execuções por rede', async () => {
  const store = new MockStoreEanIndexStore();
  let calls = 0;

  const mockFetch: FetchLike = async () => {
    calls += 1;
    return new Response('Forbidden', { status: 403 });
  };

  for (let i = 0; i < 6; i += 1) {
    await runNightlyCatalogRefreshSlice(
      {
        network: 'paodeacucar',
        maxPages: 1,
        force: true,
      },
      {
        store,
        fetchFn: mockFetch,
        nowFn: () => new Date(`2026-12-24T09:0${i}:00.000Z`),
      },
    );
  }

  // 1 chamada por execução (0 retries em 403)
  assert.equal(calls, 6);
  const checkpoint = await store.getCheckpoint();
  assert.equal(checkpoint?.last_run_by_network?.paodeacucar?.http_status, 403);
  assert.equal(checkpoint?.recent_runs_by_network?.paodeacucar?.length, 5);
});
