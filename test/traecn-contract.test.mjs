import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

class EventEmitter { constructor() { this.listeners = []; } get event() { return listener => { this.listeners.push(listener); return { dispose: () => {} }; }; } fire(v) { for (const fn of this.listeners) fn(v); } }
class Disposable { constructor(fn) { this.fn = fn; } dispose() { this.fn?.(); } }
class TextPart { constructor(value) { this.value = value; } }
class ToolCallPart { constructor(callId, name, input) { this.callId = callId; this.name = name; this.input = input; } }
class ToolResultPart { constructor(callId, content) { this.callId = callId; this.content = content; } }
class LanguageModelError extends Error { constructor(message, code) { super(message); this.code = code; } static NoPermissions(m) { return new LanguageModelError(m, 'NoPermissions'); } static Blocked(m) { return new LanguageModelError(m, 'Blocked'); } }
let provider;
const vscode = {
  EventEmitter,
  workspace: { getConfiguration: () => ({ get: (_k, d) => d, update: async () => {} }), onDidChangeConfiguration: () => new Disposable() },
  window: { createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }), createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }), showWarningMessage: async () => undefined, showInformationMessage: async () => undefined, showErrorMessage: async () => undefined, showQuickPick: async () => undefined, showInputBox: async () => undefined },
  env: { openExternal: async () => true },
  Uri: { parse: s => s },
  StatusBarAlignment: { Right: 1 },
  lm: { registerLanguageModelChatProvider: (id, p) => { assert.equal(id, 'safe-model-dock'); provider = p; return new Disposable(); } },
  commands: { registerCommand: () => new Disposable(), executeCommand: async () => undefined },
  LanguageModelTextPart: TextPart, LanguageModelToolCallPart: ToolCallPart, LanguageModelToolResultPart: ToolResultPart, LanguageModelError,
  LanguageModelChatToolMode: { Auto: 1, Required: 2 },
};
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) { return request === 'vscode' ? vscode : originalLoad.apply(this, arguments); };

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
        context_window_tokens: { dev: 200000 },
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

test('extension lists and calls Trae CN through the direct lane', { timeout: 30000 }, async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'safe-model-dock-trae-test-'));
  const traeDir = path.join(dataDir, 'traecn');
  mkdirSync(traeDir, { recursive: true });
  writeFileSync(path.join(traeDir, '.trae-cn-auth.json'), JSON.stringify(FAKE_CREDENTIAL), { mode: 0o600 });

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
        { response: '正常' },
        { event: 'done', finish_reason: 'stop' },
        '[DONE]',
      ]));
    }
    throw new Error('unexpected fetch: ' + target);
  };

  const mod = Module.createRequire(import.meta.url)('../out/extension.js');
  const context = {
    subscriptions: [],
    globalStorageUri: { fsPath: dataDir },
    secrets: { get: async () => undefined, store: async () => undefined },
  };
  try {
    await mod.activate(context);
    assert.ok(provider, 'registered Language Model Chat Provider');
    let docs = [];
    for (let i = 0; i < 80; i++) {
      docs = await provider.provideLanguageModelChatInformation({ silent: true }, { isCancellationRequested: false });
      if (docs.some(d => d.id.startsWith('safe_trae-cn/'))) break;
      await new Promise(r => setTimeout(r, 100));
    }
    const doc = docs.find(d => d.id === 'safe_trae-cn/test-model');
    assert.ok(doc, 'Trae CN model is listed');
    assert.equal(doc.name, 'Test Model · x0.11');
    assert.equal(doc.detail, 'Trae CN · 倍率 x0.11');
    assert.equal(doc.capabilities.imageInput, true);
    assert.equal(doc.capabilities.toolCalling, true);
    assert.deepEqual(doc.configurationSchema.properties.reasoningEffort.enum, ['low', 'high']);
    assert.equal(doc.configurationSchema.properties.reasoningEffort.default, 'high');

    const parts = [];
    await provider.provideLanguageModelChatResponse(
      doc,
      [{ role: 1, content: [{ value: '只回复两个字：正常。' }] }],
      { modelConfiguration: { reasoningEffort: 'high' } },
      { report: part => parts.push(part) },
      { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    );
    const text = parts.filter(p => p instanceof TextPart).map(p => p.value).join('');
    assert.match(text, /正常/);
    const chatCall = calls.find(c => c.url.includes('/api/agent/v3/llm_utils_chat'));
    assert.ok(chatCall, 'chat request reached the Trae upstream');
    assert.equal(chatCall.body.model, 'test-model');
    assert.equal(chatCall.body.config_name, 'test-model');
    assert.equal(chatCall.body.reasoning_effort, 'high');
    assert.equal(chatCall.body.messages[0].content[0].text, '只回复两个字：正常。');
    assert.equal(chatCall.headers.authorization, 'Cloud-IDE-JWT test-access-token');
  } finally {
    mod.deactivate();
    for (const x of context.subscriptions) x.dispose?.();
    globalThis.fetch = originalFetch;
    rmSync(dataDir, { recursive: true, force: true });
  }
});
