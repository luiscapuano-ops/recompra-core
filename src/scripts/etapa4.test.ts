import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildSmokeReprocessPayload,
  parseSmokeBaseUrl,
  runEtapa4SmokeSuite,
} from './smokeEtapa4.ts';

describe('Etapa 4 — Helpers e Smoke Suite (src/scripts/smokeEtapa4.ts)', () => {
  it('valida SMOKE_BASE_URL permitindo apenas http/https e removendo barra final', () => {
    assert.equal(
      parseSmokeBaseUrl('https://recompra-core.run.app///'),
      'https://recompra-core.run.app',
    );
    assert.equal(parseSmokeBaseUrl('http://127.0.0.1:3000/'), 'http://127.0.0.1:3000');

    assert.throws(() => parseSmokeBaseUrl('javascript:alert(1)'), RangeError);
    assert.throws(() => parseSmokeBaseUrl('file:///etc/passwd'), RangeError);
    assert.throws(() => parseSmokeBaseUrl('url-invalida'), RangeError);
  });

  it('constrói payload de reprocessamento sempre com dry_run: true', () => {
    const payload = buildSmokeReprocessPayload();
    assert.equal(payload.dry_run, true);
    assert.equal(payload.purchases.length, 1);
    assert.equal(payload.purchases[0]?.itens.length, 3);
  });

  it('executa todos os 4 endpoints da Etapa 4 via HTTP real em servidor efêmero sem gravação', async () => {
    const result = await runEtapa4SmokeSuite();

    assert.equal(result.ok, true);
    assert.equal(result.ephemeralServer, true);
    assert.equal(result.checks.length, 4);
    for (const check of result.checks) {
      assert.equal(check.ok, true, `Falha no smoke check: ${check.endpoint}`);
      assert.equal(check.status, 200);
    }
  });
});
