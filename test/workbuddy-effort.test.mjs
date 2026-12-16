import test from 'node:test';
import assert from 'node:assert/strict';
import { toRegisteredWorkbuddyModel, buildReasoningEffortSchema } from '../out/workbuddy.js';

const lane = { id: 'safe_workbuddy-global', displayName: 'WorkBuddy AI' };

test('WorkBuddy models with several efforts expose an Effort Level picker schema', () => {
  const reg = toRegisteredWorkbuddyModel(lane, {
    id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', contextWindow: 1000000, maxTokens: 128000, supportsImages: true,
    reasoning: { supports: true, onlyReasoning: true, supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high', canDisableThinking: true },
    billing: { free: true },
  });
  const prop = reg.info.configurationSchema.properties.reasoningEffort;
  assert.equal(prop.group, 'navigation');
  assert.equal(prop.type, 'string');
  assert.deepEqual(prop.enum, ['low', 'high', 'max']);
  assert.deepEqual(prop.enumItemLabels, ['Low', 'High', 'Max']);
  assert.equal(prop.default, 'high');
});

test('WorkBuddy rows with one effort or no reasoning get no configuration schema', () => {
  const single = toRegisteredWorkbuddyModel(lane, {
    id: 'hy4flash', name: 'Hy4 Flash', contextWindow: 200000, maxTokens: 64000, supportsImages: true,
    reasoning: { supports: true, onlyReasoning: true, supportedEfforts: ['high'], defaultEffort: 'high', canDisableThinking: false },
  });
  assert.equal(single.info.configurationSchema, undefined);
  const auto = toRegisteredWorkbuddyModel(lane, {
    id: 'auto', name: 'Auto', contextWindow: 168000, maxTokens: 32000, supportsImages: true,
    reasoning: { supports: false, onlyReasoning: false, canDisableThinking: false },
  });
  assert.equal(auto.info.configurationSchema, undefined);
});

test('a row declaring only defaultEffort implies the full effort ladder', () => {
  const schema = buildReasoningEffortSchema({ supports: true, defaultEffort: 'medium' });
  const prop = schema.properties.reasoningEffort;
  assert.deepEqual(prop.enum, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(prop.default, 'medium');
});

test('unknown efforts are filtered and an out-of-enum default is left to VS Code', () => {
  const prop = buildReasoningEffortSchema({ supports: true, supportedEfforts: ['low', 'bogus', 'max'], defaultEffort: 'high' })
    .properties.reasoningEffort;
  assert.deepEqual(prop.enum, ['low', 'max']);
  assert.equal('default' in prop, false);
});
