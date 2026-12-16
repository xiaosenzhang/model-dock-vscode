import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { buildQwenworkEffortSchema, toRegisteredQwenworkModel } = await import('../out/qwenwork.js');
const qwenModels = require('../out/vendor/qwenwork/lib/models.js');
const { startChatShim } = require('../out/vendor/qwenwork/lib/chat-shim.js');

const lane = { id: 'safe_qwenwork', displayName: '千问办公' };

test('千问：thinking_policy 生成 Effort Level 选择器（level 名，默认取 default_level）', () => {
  const schema = buildQwenworkEffortSchema({
    isReasoning: true,
    thinkingPolicy: { defaultLevel: 'auto', levels: { low: 'low', auto: 'high', high: 'max' } },
  });
  const prop = schema.properties.reasoningEffort;
  assert.equal(prop.group, 'navigation');
  assert.equal(prop.type, 'string');
  assert.deepEqual(prop.enum, ['low', 'auto', 'high']);
  assert.deepEqual(prop.enumItemLabels, ['Low', 'Auto', 'High']);
  assert.equal(prop.default, 'auto');
});

test('千问：没有 thinking_policy 的 reasoning 模型用通用阶梯且无默认（Model default）', () => {
  const schema = buildQwenworkEffortSchema({ isReasoning: true });
  const prop = schema.properties.reasoningEffort;
  assert.deepEqual(prop.enum, ['low', 'medium', 'high', 'max']);
  assert.deepEqual(prop.enumItemLabels, ['Low', 'Medium', 'High', 'Max']);
  assert.equal('default' in prop, false);
});

test('千问：非 reasoning 模型不提供选择器', () => {
  assert.equal(buildQwenworkEffortSchema({ isReasoning: false }), undefined);
});

test('千问：注册模型上挂载 configurationSchema', () => {
  const reg = toRegisteredQwenworkModel(lane, {
    id: 'qwen3.8-flash', shortName: 'Qwen3.8-Flash', billingRate: 0.1, supportsImages: true, isReasoning: true,
    thinkingPolicy: { defaultLevel: 'auto', levels: { low: 'low', auto: 'medium', high: 'xhigh' } },
    contextWindow: 1000000, maxTokens: 32000,
  });
  assert.deepEqual(reg.info.configurationSchema.properties.reasoningEffort.enum, ['low', 'auto', 'high']);
  assert.equal(reg.info.configurationSchema.properties.reasoningEffort.default, 'auto');
});

test('千问：normalizeThinkingPolicy 归一化与默认档位', () => {
  const policy = qwenModels.normalizeThinkingPolicy({
    default_level: 'auto',
    levels: { auto: { effort: 'high' }, high: { effort: 'max' }, low: { effort: 'low' } },
  });
  assert.deepEqual(policy, { defaultLevel: 'auto', levels: { low: 'low', auto: 'high', high: 'max' } });
  assert.equal(qwenModels.normalizeThinkingPolicy({ levels: { only: { effort: 'low' } } }), undefined);
  assert.equal(qwenModels.normalizeThinkingPolicy(undefined), undefined);
});

test('千问：resolveReasoningEffort 把 level 翻译成上游 effort 拼写', () => {
  const policy = { levels: { low: 'low', auto: 'high', high: 'max' } };
  assert.equal(qwenModels.resolveReasoningEffort(policy, 'low'), 'low');
  assert.equal(qwenModels.resolveReasoningEffort(policy, 'auto'), 'high');
  assert.equal(qwenModels.resolveReasoningEffort(policy, 'high'), 'max');
  // 没有 policy 时，本身就是 effort 拼写则原样透传
  assert.equal(qwenModels.resolveReasoningEffort(undefined, 'high'), 'high');
  assert.equal(qwenModels.resolveReasoningEffort(undefined, 'auto'), undefined);
  assert.equal(qwenModels.resolveReasoningEffort(policy, undefined), undefined);
});

function upstreamSse(text) {
  const inner = JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] });
  const payload = `data: ${JSON.stringify({ statusCodeValue: 200, body: inner })}\n\ndata: [DONE]\n\n`;
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function sendViaShim(models, requestBody) {
  const captured = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => upstreamSse('ok');
  const shim = await startChatShim({
    getCredential: async () => ({ token: 'test-token', user: { id: 'u1' }, loginDeviceId: 'dev' }),
    getModels: () => models,
    signerFactory: async () => ({
      signInferRequest: (bodyJson) => {
        captured.push(bodyJson);
        return { url: 'https://gateway.example/algo/infer', headers: {}, body: bodyJson };
      },
      dispose() {},
    }),
    logger: {},
  });
  try {
    const res = await originalFetch(shim.baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.sharedSecret}` },
      body: JSON.stringify(requestBody),
    });
    await res.text();
    return captured.map((raw) => JSON.parse(raw));
  } finally {
    globalThis.fetch = originalFetch;
    await shim.close();
  }
}

const MODELS = [
  {
    id: 'qwen3.8-flash', shortName: 'Qwen3.8-Flash', supportsImages: true, isReasoning: true,
    thinkingPolicy: { defaultLevel: 'auto', levels: { low: 'low', auto: 'medium', high: 'xhigh' } },
    contextWindow: 1000000, maxTokens: 32000,
  },
  {
    id: 'flash', shortName: '标准', supportsImages: true, isReasoning: true,
    contextWindow: 1000000, maxTokens: 32000,
  },
];

test('千问：shim 把 reasoning_effort 按模型 policy 映射后写入 parameters', async () => {
  const bodies = await sendViaShim(MODELS, {
    model: 'qwen3.8-flash',
    messages: [{ role: 'user', content: 'hi' }],
    reasoning_effort: 'high',
  });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].parameters.reasoning_effort, 'xhigh');
  assert.equal(bodies[0].model_config.key, 'qwen3.8-flash');
});

test('千问：未提供 reasoning_effort 时 parameters 只有 max_tokens', async () => {
  const bodies = await sendViaShim(MODELS, {
    model: 'qwen3.8-flash',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(bodies.length, 1);
  assert.deepEqual(Object.keys(bodies[0].parameters), ['max_tokens']);
});

test('千问：无 policy 的 flash 模型允许直接传 effort 拼写', async () => {
  const bodies = await sendViaShim(MODELS, {
    model: 'flash',
    messages: [{ role: 'user', content: 'hi' }],
    reasoning_effort: 'high',
  });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].parameters.reasoning_effort, 'high');
});
