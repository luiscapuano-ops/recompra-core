import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  CODE_INVENTORY_APP_NAME,
  countFileLines,
  formatCodeInventoryFilename,
  generateCodeInventoryMarkdown,
  isCodeInventoryEnabled,
} from './codeInventoryService.ts';
import { createAdminDiagnosticsRouter } from '../functions/adminDiagnosticsRoutes.ts';

async function startTempServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test('codeInventoryService separa produção vs testes, ordena top produção decrescente por linhas, inclui GEMINI.md e ignora symlinks', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'recompra-code-inv-'));
  const outsideFile = path.join(os.tmpdir(), `recompra-outside-secret-${Date.now()}.ts`);
  try {
    fs.writeFileSync(outsideFile, 'export const SECRET = "do-not-read";\n', 'utf-8');

    const geminiText = [
      '# recompra-core — Diretrizes Teste',
      '',
      '- Zero full scans em store_sku_index.',
      '- Preservar shouldSkipRedundantStoreSkuWrite.',
    ].join('\n');
    fs.writeFileSync(path.join(tmpRoot, 'GEMINI.md'), `${geminiText}\n`, 'utf-8');

    fs.mkdirSync(path.join(tmpRoot, 'src', 'services'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'components'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'services', '__tests__'), { recursive: true });

    // Produção 1: 12 linhas (maior)
    fs.writeFileSync(
      path.join(tmpRoot, 'src', 'services', 'alphaEngine.ts'),
      [
        '/** Motor determinístico alfa para vitrine. */',
        'export const ALPHA_LIMIT = 10;',
        'export function runAlphaEngine(x: number): number {',
        '  const a = x + 1;',
        '  const b = a * 2;',
        '  const c = b - 3;',
        '  const d = c + 4;',
        '  const e = d * 5;',
        '  const f = e - 6;',
        '  return f;',
        '}',
        'export type AlphaResult = { value: number };',
      ].join('\n') + '\n',
      'utf-8',
    );

    // Produção 2: 5 linhas (.tsx)
    fs.writeFileSync(
      path.join(tmpRoot, 'src', 'components', 'BetaCard.tsx'),
      [
        '// Card visual enxuto de demonstração',
        'export function BetaCard() {',
        '  return null;',
        '}',
        'export const BETA_LABEL = "Beta";',
      ].join('\n') + '\n',
      'utf-8',
    );

    // Produção 3: 8 linhas (meio)
    fs.writeFileSync(
      path.join(tmpRoot, 'src', 'services', 'gammaHelper.ts'),
      [
        'export function helperOne() { return 1; }',
        'export function helperTwo() { return 2; }',
        'export function helperThree() { return 3; }',
        'const internalA = 1;',
        'const internalB = 2;',
        'const internalC = 3;',
        'const internalD = 4;',
        'export const GAMMA_SUM = internalA + internalB + internalC + internalD;',
      ].join('\n') + '\n',
      'utf-8',
    );

    // Teste 1: *.test.ts (20 linhas — maior que todos os de produção, mas NÃO pode entrar no top produção)
    fs.writeFileSync(
      path.join(tmpRoot, 'src', 'services', 'alphaEngine.test.ts'),
      Array.from({ length: 20 }, (_, i) => `// test line ${i + 1}`).join('\n') + '\n',
      'utf-8',
    );

    // Teste 2: dentro de __tests__/ (6 linhas)
    fs.writeFileSync(
      path.join(tmpRoot, 'src', 'services', '__tests__', 'gammaFixtures.ts'),
      Array.from({ length: 6 }, (_, i) => `export const FIXTURE_${i} = ${i};`).join('\n') + '\n',
      'utf-8',
    );

    // Symlink malicioso apontando fora da raiz -> DEVE ser ignorado!
    fs.symlinkSync(outsideFile, path.join(tmpRoot, 'src', 'services', 'leakedSymlink.ts'));

    const fixedDate = new Date('2026-12-30T15:30:00.000Z');
    const report = generateCodeInventoryMarkdown({
      rootDir: tmpRoot,
      now: fixedDate,
    });

    assert.equal(report.appName, CODE_INVENTORY_APP_NAME);
    assert.equal(report.filename, 'recompra-core-raio-x-2026-12-30.md');
    assert.equal(report.generatedAtIso, '2026-12-30T15:30:00.000Z');
    assert.equal(report.geminiMdIncluded, true);
    assert.ok(report.markdown.includes(geminiText), 'Conteúdo integral do GEMINI.md deve constar no Markdown');

    // Separação quantitativa produção vs testes (symlink totalmente ignorado)
    assert.equal(report.summary.productionFiles, 3);
    assert.equal(report.summary.productionLines, 12 + 8 + 5);
    assert.equal(report.summary.testFiles, 2);
    assert.equal(report.summary.testLines, 20 + 6);
    assert.equal(report.summary.totalFiles, 5);
    assert.equal(report.summary.totalLines, 51);

    // Ordenação decrescente por linhas no Top Produção (nenhum arquivo de teste incluído)
    assert.deepEqual(
      report.topProductionFiles.map((f) => ({ path: f.relativePath, lines: f.lines })),
      [
        { path: 'src/services/alphaEngine.ts', lines: 12 },
        { path: 'src/services/gammaHelper.ts', lines: 8 },
        { path: 'src/components/BetaCard.tsx', lines: 5 },
      ],
    );
    assert.equal(
      report.topProductionFiles.some((f) => f.kind === 'test'),
      false,
    );
    assert.equal(report.markdown.includes('leakedSymlink'), false);
    assert.equal(report.markdown.includes('do-not-read'), false);
    assert.ok(report.markdown.includes('Motor determinístico alfa para vitrine.'));
    assert.ok(report.markdown.includes('`src/services/`'));
    assert.ok(report.markdown.includes('`src/components/`'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});

test('GEMINI.md real da raiz tem 60–80 linhas e entra integralmente no inventário do repositório', () => {
  const repoRoot = process.cwd();
  const geminiRaw = fs.readFileSync(path.join(repoRoot, 'GEMINI.md'), 'utf-8');
  const lineCount = countFileLines(geminiRaw);
  assert.ok(
    lineCount >= 60 && lineCount <= 80,
    `GEMINI.md deve ter entre 60 e 80 linhas (atual: ${lineCount})`,
  );

  const report = generateCodeInventoryMarkdown({
    rootDir: repoRoot,
    now: new Date('2026-12-30T12:00:00.000Z'),
  });
  assert.equal(report.geminiMdIncluded, true);
  assert.ok(report.markdown.includes(geminiRaw.trim()));
  assert.ok(report.summary.productionFiles > 0);
  assert.ok(report.summary.testFiles > 0);
  assert.equal(report.topProductionFiles.length, 15);
  for (let i = 1; i < report.topProductionFiles.length; i += 1) {
    assert.ok(
      report.topProductionFiles[i - 1]!.lines >= report.topProductionFiles[i]!.lines,
      'Top 15 de produção deve estar ordenado de forma decrescente por linhas',
    );
  }
});

test('HEAD e GET /api/admin/code-inventory exigem Super Admin no servidor e retornam 404 em produção sem opt-in ou sem src/', async () => {
  const tmpRootWithSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'recompra-route-inv-'));
  const tmpRootNoSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'recompra-route-nosrc-'));
  try {
    fs.writeFileSync(path.join(tmpRootWithSrc, 'GEMINI.md'), '# Regras\n', 'utf-8');
    fs.mkdirSync(path.join(tmpRootWithSrc, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRootWithSrc, 'src', 'index.ts'),
      'export const CORE_READY = true;\n',
      'utf-8',
    );

    const apiToken = 'test-super-admin-token-123';
    const fixedNow = () => new Date('2026-12-30T18:00:00.000Z');
    const listAdminUsers = async () => [
      { email: 'super@recompra.app', role: 'super_admin', active: true },
      { email: 'viewer@recompra.app', role: 'viewer', active: true },
    ];

    assert.equal(isCodeInventoryEnabled({ NODE_ENV: 'production' }), false);
    assert.equal(
      isCodeInventoryEnabled({ NODE_ENV: 'production', ENABLE_ADMIN_CODE_INVENTORY: 'true' }),
      true,
    );
    assert.equal(formatCodeInventoryFilename(fixedNow()), 'recompra-core-raio-x-2026-12-30.md');

    // 1) Ambiente dev com src/: valida 401 sem auth, 403 para viewer, 200 para super_admin
    const devApp = express();
    devApp.use(
      '/api/admin',
      createAdminDiagnosticsRouter({
        apiToken,
        envSource: { NODE_ENV: 'development', RECOMPRA_API_TOKEN: apiToken },
        rootDir: tmpRootWithSrc,
        nowFn: fixedNow,
        listAdminUsers,
      }),
    );
    const devSrv = await startTempServer(devApp);
    try {
      const unauthHead = await fetch(`${devSrv.baseUrl}/api/admin/code-inventory`, {
        method: 'HEAD',
      });
      assert.equal(unauthHead.status, 401);

      const viewerGet = await fetch(`${devSrv.baseUrl}/api/admin/code-inventory`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'x-admin-email': 'viewer@recompra.app',
        },
      });
      assert.equal(viewerGet.status, 403);

      const superHead = await fetch(`${devSrv.baseUrl}/api/admin/code-inventory`, {
        method: 'HEAD',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'x-admin-email': 'super@recompra.app',
        },
      });
      assert.equal(superHead.status, 200);
      assert.match(superHead.headers.get('content-type') ?? '', /text\/markdown/i);

      const superGet = await fetch(`${devSrv.baseUrl}/api/admin/code-inventory`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'x-admin-email': 'super@recompra.app',
        },
      });
      assert.equal(superGet.status, 200);
      assert.match(superGet.headers.get('content-type') ?? '', /text\/markdown; charset=utf-8/i);
      assert.match(
        superGet.headers.get('content-disposition') ?? '',
        /recompra-core-raio-x-2026-12-30\.md/,
      );
      const mdBody = await superGet.text();
      assert.ok(mdBody.includes('# Raio-X de Código — recompra-core'));
      assert.ok(mdBody.includes('CORE_READY'));
    } finally {
      await devSrv.close();
    }

    // 2) Produção sem opt-in -> 404 limpo (mesmo com credenciais de Super Admin)
    const prodApp = express();
    prodApp.use(
      '/api/admin',
      createAdminDiagnosticsRouter({
        apiToken,
        envSource: { NODE_ENV: 'production', RECOMPRA_API_TOKEN: apiToken },
        rootDir: tmpRootWithSrc,
        nowFn: fixedNow,
        listAdminUsers,
      }),
    );
    const prodSrv = await startTempServer(prodApp);
    try {
      const prodHead = await fetch(`${prodSrv.baseUrl}/api/admin/code-inventory`, {
        method: 'HEAD',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'x-admin-email': 'super@recompra.app',
        },
      });
      assert.equal(prodHead.status, 404);

      const prodGet = await fetch(`${prodSrv.baseUrl}/api/admin/code-inventory`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'x-admin-email': 'super@recompra.app',
        },
      });
      assert.equal(prodGet.status, 404);
    } finally {
      await prodSrv.close();
    }

    // 3) Sem diretório src/ -> 404 limpo para Super Admin
    const noSrcApp = express();
    noSrcApp.use(
      '/api/admin',
      createAdminDiagnosticsRouter({
        apiToken,
        envSource: { NODE_ENV: 'development', RECOMPRA_API_TOKEN: apiToken },
        rootDir: tmpRootNoSrc,
        nowFn: fixedNow,
        listAdminUsers,
      }),
    );
    const noSrcSrv = await startTempServer(noSrcApp);
    try {
      const noSrcHead = await fetch(`${noSrcSrv.baseUrl}/api/admin/code-inventory`, {
        method: 'HEAD',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'x-admin-email': 'super@recompra.app',
        },
      });
      assert.equal(noSrcHead.status, 404);
    } finally {
      await noSrcSrv.close();
    }
  } finally {
    fs.rmSync(tmpRootWithSrc, { recursive: true, force: true });
    fs.rmSync(tmpRootNoSrc, { recursive: true, force: true });
  }
});
