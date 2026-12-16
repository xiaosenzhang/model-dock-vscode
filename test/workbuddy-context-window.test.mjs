import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { WorkBuddyCatalog } = require('../out/vendor/workbuddy/catalog.js');

function catalogWith(models) {
  const catalog = new WorkBuddyCatalog({ region: 'global', initial: [] });
  catalog.set(models, 'live', Date.now());
  return catalog;
}

test('国际版行：声明 supportedContextWindows 时按最大窗口对外展示', () => {
  const catalog = catalogWith([
    { id: 'hy4flash', name: 'Hy4 flash', contextWindow: 960000, defaultContextWindow: 300000, supportedContextWindows: [300000, 600000, 960000], maxTokens: 64000 },
  ]);
  const [row] = catalog.all();
  assert.equal(row.contextWindow, 960000);
  assert.equal(row.defaultContextWindow, 300000);
});

test('已测量的上限优先，且不会被 supportedContextWindows 顶破', () => {
  const catalog = catalogWith([
    // hy3 was measured refusing prompts past 100K despite advertising 192K.
    { id: 'hy3', name: 'Hy3', contextWindow: 192000, maxTokens: 64000 },
    // deepseek-v4.1-flash measured accepting 1,048,576.
    { id: 'deepseek-v4.1-flash', name: 'Deepseek', contextWindow: 1000000, supportedContextWindows: [300000, 600000, 1000000], maxTokens: 128000 },
  ]);
  const [hy3, deepseek] = catalog.all();
  assert.equal(hy3.contextWindow, 100000);
  assert.equal(deepseek.contextWindow, 1048576);
});

test('没有多档声明的行保持目录声明的窗口', () => {
  const catalog = catalogWith([
    { id: 'auto', name: 'Auto', contextWindow: 176000, maxTokens: 24000 },
    { id: 'step-5', name: 'Step-5', contextWindow: 1000000, supportedContextWindows: [], maxTokens: 64000 },
  ]);
  const [auto, step] = catalog.all();
  assert.equal(auto.contextWindow, 176000);
  assert.equal(step.contextWindow, 1000000);
});