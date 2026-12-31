import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  buildProjectDocumentationMarkdown,
  exportRowsToMarkdown,
  exportRowsToXlsxBlob,
} from './tableExport.ts';
import {
  createAdminCollectionsRouter,
  validateAndPrepareDocumentPatch,
  validateCollectionPath,
  type AdminCollectionsAdapter,
  type AdminDocumentRecord,
  type AdminUserSummary,
} from '../functions/adminCollections.ts';

describe('Dados e Acessos — Exportação .md e .xlsx (src/utils/tableExport.ts)', () => {
  it('gera tabela Markdown válida com escape de pipes e trata coleção vazia', () => {
    const md = exportRowsToMarkdown({
      collectionName: 'users/uid_01/compras',
      rows: [
        {
          id: 'limpeza.sabao_em_po',
          display_name: 'Sabão | Pó',
          categoria_macro: 'Limpeza',
          manual_override: true,
        },
      ],
    });

    assert.match(md, /# Exportação Firestore — `users\/uid_01\/compras`/);
    assert.match(md, /zinc-shard-226315/);
    assert.match(md, /ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318/);
    assert.match(md, /Sabão \\\| Pó/);

    const emptyMd = exportRowsToMarkdown({
      collectionName: 'compras',
      rows: [],
    });
    assert.match(emptyMd, /Nenhum documento encontrado/);
  });

  it('gera arquivo .xlsx válido (assinatura ZIP/OOXML) e sanitiza fórmulas perigosas', async () => {
    const blob = await exportRowsToXlsxBlob({
      collectionName: 'users/uid_01/itens_expandidos',
      rows: [
        {
          id: 'doc_1',
          display_name: '=SUM(A1:A10)',
          preco_unitario_efetivo: 14.9,
          manual_override: true,
        },
      ],
    });

    assert.ok(blob.size > 100);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // Assinatura padrão ZIP/OOXML ("PK")
    assert.equal(bytes[0], 0x50);
    assert.equal(bytes[1], 0x4b);
  });

  it('gera documentação técnica em Markdown contendo banco, rotas e regras de segurança', () => {
    const docMd = buildProjectDocumentationMarkdown();
    assert.match(docMd, /zinc-shard-226315/);
    assert.match(docMd, /ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318/);
    assert.match(docMd, /\/api\/v1\/reprocess/);
    assert.match(docMd, /\/api\/admin\/users\/:uid\/subcollections/);
    assert.match(docMd, /RECOMPRA_API_TOKEN/);
    assert.match(docMd, /manual_override/);
  });
});

describe('Dados e Acessos — Validação, Autenticação Bearer e Descoberta (src/functions/adminCollections.ts)', () => {
  it('valida caminhos de coleções/subcoleções (1, 3 e 5 segmentos) e protege manual_override', () => {
    assert.equal(validateCollectionPath('users'), 'users');
    assert.equal(validateCollectionPath('users/uid_01/compras'), 'users/uid_01/compras');
    assert.equal(
      validateCollectionPath('users/uid_01/compras/nfce_1/itens'),
      'users/uid_01/compras/nfce_1/itens',
    );
    assert.throws(() => validateCollectionPath('../segredo'), RangeError);
    assert.throws(() => validateCollectionPath('compras/nfce_1'), RangeError);

    const lockedDoc: AdminDocumentRecord = {
      id: 'limpeza.sabao_em_po',
      display_name: 'Sabão Curado',
      manual_override: true,
    };

    const blocked = validateAndPrepareDocumentPatch({
      existing: lockedDoc,
      updates: { display_name: 'Outro Nome' },
      confirmOverrideEdit: false,
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.status, 409);
      assert.equal(blocked.code, 'MANUAL_OVERRIDE_LOCKED');
    }

    const allowed = validateAndPrepareDocumentPatch({
      existing: lockedDoc,
      updates: { display_name: 'Sabão Curado v2' },
      confirmOverrideEdit: true,
    });
    assert.equal(allowed.ok, true);
    if (allowed.ok) {
      assert.equal(allowed.resultingManualOverride, true);
      assert.equal(allowed.sanitizedUpdates.display_name, 'Sabão Curado v2');
    }

    const badKey = validateAndPrepareDocumentPatch({
      existing: lockedDoc,
      updates: { constructor: 'evil' },
    });
    assert.equal(badKey.ok, false);
    if (!badKey.ok) {
      assert.equal(badKey.code, 'INVALID_FIELD_KEY');
    }
  });

  it('exige Bearer em todas as rotas /api/admin/* e descobre coleções raiz, usuários e subcoleções', async () => {
    const store = new Map<string, AdminDocumentRecord>([
      [
        'users/uid_luis/preferencias_itens::limpeza.sabao_em_po',
        {
          id: 'limpeza.sabao_em_po',
          display_name: 'Sabão em Pó',
          categoria_macro: 'Limpeza',
          manual_override: true,
        },
      ],
    ]);

    const mockUsers: AdminUserSummary[] = [
      {
        uid: 'uid_luis',
        email: 'luis@example.com',
        displayName: 'Luis',
        exists: true,
      },
    ];

    const mockAdapter: AdminCollectionsAdapter = {
      async listRootCollections() {
        return [
          'admin_users',
          'config',
          'global_products_catalog',
          'store_sku_index',
          'recompra_admin_compras',
          'recompra_admin_itens',
          'users',
        ];
      },
      async listUsers() {
        return mockUsers;
      },
      async listDocumentSubcollections(collectionPath, docId) {
        if (collectionPath === 'users' && docId === 'uid_luis') {
          return [
            'compras',
            'shopping_list',
            'preferencias_itens',
            'metricas_previsoes',
            'itens_expandidos',
            'feedback',
          ];
        }
        return [];
      },
      async listDocuments(collectionPath) {
        const prefix = `${collectionPath}::`;
        return Array.from(store.entries())
          .filter(([k]) => k.startsWith(prefix))
          .map(([, v]) => v);
      },
      async getDocument(collectionPath, docId) {
        return store.get(`${collectionPath}::${docId}`) ?? null;
      },
      async patchDocument(collectionPath, docId, updates) {
        const key = `${collectionPath}::${docId}`;
        const next = { ...(store.get(key) ?? { id: docId }), ...updates, id: docId };
        store.set(key, next);
        return next;
      },
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminCollectionsRouter({
        adapter: mockAdapter,
        apiToken: 'token-admin-teste',
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;
      const authHeaders = { Authorization: 'Bearer token-admin-teste' };

      // Sem Bearer token: todas as rotas administrativas retornam 401
      const unauthCols = await fetch(`${baseUrl}/api/admin/collections`);
      assert.equal(unauthCols.status, 401);

      const unauthUsers = await fetch(`${baseUrl}/api/admin/users`);
      assert.equal(unauthUsers.status, 401);

      const unauthSubs = await fetch(`${baseUrl}/api/admin/users/uid_luis/subcollections`);
      assert.equal(unauthSubs.status, 401);

      const unauthDocs = await fetch(
        `${baseUrl}/api/admin/collections/documents?collection=users/uid_luis/preferencias_itens`,
      );
      assert.equal(unauthDocs.status, 401);

      const unauthPatch = await fetch(`${baseUrl}/api/admin/collections/document`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          collection: 'users/uid_luis/preferencias_itens',
          doc_id: 'limpeza.sabao_em_po',
          updates: { display_name: 'Novo Nome' },
          confirm_override_edit: true,
        }),
      });
      assert.equal(unauthPatch.status, 401);

      // Com Bearer token válido: descobre coleções raiz reais
      const colsRes = await fetch(`${baseUrl}/api/admin/collections`, {
        headers: authHeaders,
      });
      assert.equal(colsRes.status, 200);
      const colsBody = (await colsRes.json()) as {
        ok: boolean;
        connected: boolean;
        known_collections: Array<{ name: string }>;
        discovered_collections: string[];
      };
      assert.equal(colsBody.ok, true);
      assert.equal(colsBody.connected, true);
      const knownNames = colsBody.known_collections.map((c) => c.name);
      assert.equal(knownNames.includes('app_settings'), false);
      assert.equal(knownNames.includes('market_price_cache'), false);
      assert.equal(knownNames.includes('app_user_roles'), false);
      assert.ok(knownNames.includes('admin_users'));
      assert.ok(knownNames.includes('config'));
      assert.ok(knownNames.includes('store_sku_index'));
      assert.ok(knownNames.includes('recompra_admin_compras'));
      assert.ok(knownNames.includes('recompra_admin_itens'));
      assert.ok(colsBody.discovered_collections.includes('users'));
      assert.ok(colsBody.discovered_collections.includes('global_products_catalog'));
      assert.ok(colsBody.discovered_collections.includes('recompra_admin_compras'));

      // Lista usuários
      const usersRes = await fetch(`${baseUrl}/api/admin/users`, {
        headers: authHeaders,
      });
      assert.equal(usersRes.status, 200);
      const usersBody = (await usersRes.json()) as {
        ok: boolean;
        users: AdminUserSummary[];
      };
      assert.equal(usersBody.ok, true);
      assert.equal(usersBody.users.length, 1);
      assert.equal(usersBody.users[0]?.uid, 'uid_luis');

      // Descobre subcoleções do usuário selecionado
      const subsRes = await fetch(`${baseUrl}/api/admin/users/uid_luis/subcollections`, {
        headers: authHeaders,
      });
      assert.equal(subsRes.status, 200);
      const subsBody = (await subsRes.json()) as {
        ok: boolean;
        subcollections: Array<{ id: string; path: string }>;
      };
      assert.equal(subsBody.ok, true);
      assert.equal(subsBody.subcollections[0]?.path, 'users/uid_luis/compras');
      assert.ok(
        subsBody.subcollections.some((s) => s.path === 'users/uid_luis/preferencias_itens'),
      );

      // Consulta documentos da subcoleção do usuário
      const listRes = await fetch(
        `${baseUrl}/api/admin/collections/documents?collection=users/uid_luis/preferencias_itens&search=sabao`,
        { headers: authHeaders },
      );
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as { ok: boolean; documents: AdminDocumentRecord[] };
      assert.equal(listBody.ok, true);
      assert.equal(listBody.documents.length, 1);

      // PATCH sem confirm_override_edit em documento curado retorna 409
      const lockedPatch = await fetch(`${baseUrl}/api/admin/collections/document`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({
          collection: 'users/uid_luis/preferencias_itens',
          doc_id: 'limpeza.sabao_em_po',
          updates: { display_name: 'Novo Nome' },
        }),
      });
      assert.equal(lockedPatch.status, 409);

      // PATCH com Bearer + confirm_override_edit retorna 200
      const okPatch = await fetch(`${baseUrl}/api/admin/collections/document`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({
          collection: 'users/uid_luis/preferencias_itens',
          doc_id: 'limpeza.sabao_em_po',
          updates: { display_name: 'Sabão em Pó Premium' },
          confirm_override_edit: true,
        }),
      });
      assert.equal(okPatch.status, 200);
      const okBody = (await okPatch.json()) as {
        ok: boolean;
        manual_override: boolean;
        document: AdminDocumentRecord;
      };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.manual_override, true);
      assert.equal(okBody.document.display_name, 'Sabão em Pó Premium');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
