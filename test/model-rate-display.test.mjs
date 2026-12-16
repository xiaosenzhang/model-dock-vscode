import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { toRegisteredWorkbuddyModel } = await import('../out/workbuddy.js');
const { toRegisteredQwenworkModel } = await import('../out/qwenwork.js');

const wbLane = { id: 'safe_workbuddy-global', displayName: 'WorkBuddy AI' };
const qwLane = { id: 'safe_qwenwork', displayName: '千问办公' };

function wbRow(over = {}) {
  return {
    id: 'hy4flash', name: 'Hy4 flash', contextWindow: 960000, maxTokens: 64000,
    supportsImages: true,
    reasoning: { supports: true, supportedEfforts: ['high'], defaultEffort: 'high' },
    billing: { credits: 'x0.03', free: false },
    ...over,
  };
}

test('WorkBuddy：模型名带消费倍率', () => {
  assert.equal(toRegisteredWorkbuddyModel(wbLane, wbRow()).info.name, 'Hy4 flash · x0.03');
  assert.equal(
    toRegisteredWorkbuddyModel(wbLane, wbRow({ billing: { credits: 'x6.67', free: false } })).info.name,
    'Hy4 flash · x6.67',
  );
});

test('WorkBuddy：0 倍率显示 free，没有倍率则不追加', () => {
  assert.equal(
    toRegisteredWorkbuddyModel(wbLane, wbRow({ billing: { credits: 'x0.00', free: true } })).info.name,
    'Hy4 flash · free',
  );
  assert.equal(
    toRegisteredWorkbuddyModel(wbLane, wbRow({ billing: undefined })).info.name,
    'Hy4 flash',
  );
});

test('WorkBuddy：倍率同时进入 detail 与 tooltip', () => {
  const { info } = toRegisteredWorkbuddyModel(wbLane, wbRow());
  assert.match(info.detail, /倍率 x0\.03/);
  assert.match(info.tooltip, /倍率 x0\.03/);
  // The lane tag stays out of the name, but leads the tooltip.
  assert.ok(!info.name.includes('WBAI'));
  assert.match(info.tooltip, /^WBAI · WorkBuddy AI/);
});

test('千问办公：模型名带消费倍率，0 倍率显示 free', () => {
  const base = { id: 'glm-5.3', shortName: 'GLM-5.3', supportsImages: true, isReasoning: true, contextWindow: 1000000, maxTokens: 32000 };
  assert.equal(toRegisteredQwenworkModel(qwLane, { ...base, billingRate: 1.2 }).info.name, 'GLM-5.3 · x1.20');
  assert.equal(toRegisteredQwenworkModel(qwLane, { ...base, billingRate: 0.1 }).info.name, 'GLM-5.3 · x0.10');
  assert.equal(toRegisteredQwenworkModel(qwLane, { ...base, billingRate: 0 }).info.name, 'GLM-5.3 · free');
  assert.equal(toRegisteredQwenworkModel(qwLane, base).info.name, 'GLM-5.3');
});