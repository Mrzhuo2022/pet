import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('Pixi 着色器在禁止动态生成 JavaScript 时仍能初始化', () => {
  const moduleUrl = new URL('../src/pet/pixiRenderer.ts', import.meta.url).href;
  const result = spawnSync(process.execPath, [
    '--disallow-code-generation-from-strings',
    '--input-type=module',
    '-e',
    `import { ShaderSystem } from ${JSON.stringify(moduleUrl)};
     ShaderSystem.prototype.systemCheck();`,
  ], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
