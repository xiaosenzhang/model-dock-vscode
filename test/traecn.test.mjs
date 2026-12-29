import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTraeCnLane, toRegisteredTraeCnModel, buildTraeCnEffortSchema, traeCnAuthorizeHost } from '../out/traecn.js';

const laneShape = { id: 'safe_trae-cn', displayName: 'Trae CN' };

test('Trae CN：模型元数据、上下文窗口与推理档位', () => {
  const reg = toRegisteredTraeCnModel(laneShape, {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    contextWindow: 1_000_000,
    maxTokens: 32_000,
    supportsImages: true,
    billing: { free: false, credits: 'x0.11' },
    reasoning: { supports: true, supportedEfforts: ['low', 'high', 'xhigh'], defaultEffort: 'high', wireMap: { low: 'low', high: 'high', xhigh: 'xhigh' } },
  });
  assert.equal(reg.info.id, 'safe_trae-cn/glm-5.3');
  assert.equal(reg.info.name, 'GLM-5.3 · x0.11');
  assert.equal(reg.info.detail, 'Trae CN · 倍率 x0.11');
  assert.equal(reg.dock.rate, 'x0.11');
  assert.equal(reg.info.capabilities.imageInput, true);
  assert.equal(reg.info.capabilities.toolCalling, true);
  assert.equal(reg.dock.maxInputTokens + reg.dock.maxOutputTokens, 1_000_000);
  const prop = reg.info.configurationSchema.properties.reasoningEffort;
  assert.equal(prop.group, 'navigation');
  assert.deepEqual(prop.enum, ['low', 'high', 'xhigh']);
  assert.deepEqual(prop.enumItemLabels, ['Low', 'High', 'Extra high']);
  assert.equal(prop.default, 'high');
});

test('Trae CN：无推理声明或单档位不显示 Effort Level', () => {
  assert.equal(buildTraeCnEffortSchema(undefined), undefined);
  assert.equal(buildTraeCnEffortSchema({ supports: false, supportedEfforts: ['low', 'high'] }), undefined);
  assert.equal(buildTraeCnEffortSchema({ supports: true, supportedEfforts: ['high'] }), undefined);
  const reg = toRegisteredTraeCnModel(laneShape, {
    id: 'plain', name: 'Plain', contextWindow: 128_000, maxTokens: 8_000, supportsImages: false,
  });
  assert.equal(reg.info.configurationSchema, undefined);
  assert.equal(reg.info.capabilities.imageInput, false);
});

const FAKE_CREDENTIAL = {
  version: 1,
  providerId: 'trae-cn',
  accessToken: 'test-access-token',
  refreshToken: 'test-refresh-token',
  expiresAt: Date.now() + 24 * 3600 * 1000,
  userId: 'test-user',
  deviceId: '1234567890123456',
  machineId: '0123456789abcdef0123456789abcdef',
  enterprise: false,
  source: 'browser',
};

const CATALOG_BODY = {
  Result: {
    function_configs: [{
      function: 'chat_v3',
      config_info_list: [{
        config_name: 'test-model',
        display_name: 'Test Model',
        display_config: { display_name: 'Test Model' },
        context_window_tokens: { dev: 200000, max: 400000 },
        model_detail_list: [{ model_name: 'test-model-dev', prompt_max_tokens: 200000, max_tokens: 16000, provider: 'test' }],
        multimodal: true,
        reasoning_effort_config: {
          support_thinking: true,
          options: [{ openclawLevel: 'low' }, { openclawLevel: 'high' }],
          default_level: 'high',
        },
      }],
    }],
  },
};

function sseText(rows) {
  return rows.map(row => `data: ${typeof row === 'string' ? row : JSON.stringify(row)}\n\n`).join('');
}

function streamResponse(text) {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(bytes); controller.close(); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('Trae CN：目录解析、回环 shim、推理档位映射与工具转发', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'trae-cn-test-'));
  writeFileSync(path.join(dir, '.trae-cn-auth.json'), JSON.stringify(FAKE_CREDENTIAL), { mode: 0o600 });
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.startsWith('http://127.0.0.1:')) return originalFetch(url, init);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: target, body, headers: init.headers });
    if (target.includes('/api/ide/v1/batch_get_detail_param')) {
      return new Response(JSON.stringify(CATALOG_BODY), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target.includes('/api/remote/v1/models')) {
      const fn = new URL(target).searchParams.get('functions');
      const models = fn === 'solo_agent_remote' ? [{ name: 'test-model', display_name: 'Test Model', features: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 0.11 } } }) }] : [];
      return new Response(JSON.stringify({ code: 0, data: { list: [{ function: fn, models }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target.includes('/api/agent/v3/llm_utils_chat')) {
      return streamResponse(sseText([
        { reasoning_content: '思考' },
        { response: '你好' },
        { model: 'test-model', version: 1, content: JSON.stringify({ reasoning_content: '思考' }) },
        { event: 'done', finish_reason: 'stop' },
        '[DONE]',
      ]));
    }
    throw new Error('unexpected fetch: ' + target);
  };
  const lane = createTraeCnLane(dir);
  try {
    assert.equal(await lane.shim.ready, true);
    assert.equal(lane.isSignedIn(), true);
    assert.equal(await lane.refreshCatalog({ force: true }), true);
    const rows = lane.catalog();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'test-model');
    assert.equal(rows[0].contextWindow, 200000);
    assert.equal(rows[0].maxTokens, 16000);
    assert.equal(rows[0].supportsImages, true);
    assert.equal(rows[0].billing.credits, 'x0.11');
    assert.deepEqual(rows[0].reasoning.supportedEfforts, ['low', 'high']);
    assert.equal(rows[0].reasoning.defaultEffort, 'high');

    const res = await originalFetch(lane.shim.baseUrl() + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + lane.shim.token() },
      body: JSON.stringify({
        model: 'test-model',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'high',
        tools: [{ type: 'function', function: { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } } }],
        tool_choice: 'auto',
      }),
    });
    assert.equal(res.status, 200);
    const sse = await res.text();
    assert.match(sse, /"content":"你好"/);
    assert.equal(sse.includes('reasoning_content\\":'), false, 'duplicate reasoning metadata is not emitted as answer text');
    assert.match(sse, /\[DONE\]/);
    const chatCall = calls.find(c => c.url.includes('/api/agent/v3/llm_utils_chat'));
    assert.ok(chatCall);
    assert.equal(chatCall.body.config_name, 'test-model');
    assert.equal(chatCall.body.model, 'test-model');
    assert.equal(chatCall.body.reasoning_effort, 'high');
    assert.equal(chatCall.body.tools[0].function.name, 'read_file');
    assert.equal(chatCall.body.tool_choice, 'auto');
    assert.equal(chatCall.body.messages[0].content[0].text, 'hi');
  } finally {
    await lane.close();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Trae CN：个人账户与企业账户走不同授权入口（方案A）', async () => {
  assert.equal(traeCnAuthorizeHost('personal'), 'https://www.trae.cn');
  assert.equal(traeCnAuthorizeHost('enterprise'), 'https://console.enterprise.trae.cn');
  const dir = mkdtempSync(path.join(tmpdir(), 'trae-cn-login-'));
  const lane = createTraeCnLane(dir);
  try {
    assert.equal(await lane.shim.ready, true);
    const personal = await lane.beginLogin('personal');
    assert.match(personal.authUrl, /^https:\/\/www\.trae\.cn\/authorization\?/);
    assert.ok(personal.authUrl.includes('auth_callback_url=http%3A%2F%2F127.0.0.1%3A'));
    // Enterprise login replaces the pending personal attempt; its own listener
    // must point at the enterprise console, not the consumer page.
    const enterprise = await lane.beginLogin('enterprise');
    assert.match(enterprise.authUrl, /^https:\/\/console\.enterprise\.trae\.cn\/authorization\?/);
    lane.cancelLogin(enterprise.state);
  } finally {
    await lane.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
