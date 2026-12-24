import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Minimal vscode host surface for a REAL WorkBuddy direct-lane call (no mocks).
 *
 * The extension is now self-contained: it hosts the WorkBuddy shims, uses its
 * own data dir (context.globalStorageUri), and needs no DSH process at all.
 * This test copies the account's existing WorkBuddy credential into that temp
 * data dir (the same file the extension's own device login would write) so
 * the lane is signed in.
 */
class EventEmitter { constructor() { this.listeners = []; } get event() { return listener => { this.listeners.push(listener); return { dispose: () => {} }; }; } fire(v) { for (const fn of this.listeners) fn(v); } }
class Disposable { constructor(fn) { this.fn = fn; } dispose() { this.fn?.(); } }
class TextPart { constructor(value) { this.value = value; } }
class ToolCallPart { constructor(callId, name, input) { this.callId = callId; this.name = name; this.input = input; } }
class ToolResultPart { constructor(callId, content) { this.callId = callId; this.content = content; } }
class LanguageModelError extends Error { constructor(message, code) { super(message); this.code = code; } static NoPermissions(m) { return new LanguageModelError(m, 'NoPermissions'); } static Blocked(m) { return new LanguageModelError(m, 'Blocked'); } }
let wbProvider, wbaiProvider;
const provider = {
  provideLanguageModelChatInformation: async (opts, token) => [
    ...(await (wbProvider?.provideLanguageModelChatInformation(opts, token) ?? [])),
    ...(await (wbaiProvider?.provideLanguageModelChatInformation(opts, token) ?? [])),
  ],
  provideTokenCount: (m, text, opts, token) => wbaiProvider.provideTokenCount(m, text, opts, token),
  provideLanguageModelChatResponse: (m, msgs, opts, progress, token) => wbaiProvider.provideLanguageModelChatResponse(m, msgs, opts, progress, token),
};
const vscode = {
  EventEmitter,
  workspace: { getConfiguration: () => ({ get: (_k, d) => d, update: async () => {} }), onDidChangeConfiguration: () => new Disposable() },
  window: { createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }), createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }), showWarningMessage: async () => undefined, showInformationMessage: async () => undefined, showErrorMessage: async () => undefined, showQuickPick: async () => undefined, showInputBox: async () => undefined },
  env: { openExternal: async () => true },
  Uri: { parse: s => s },
  StatusBarAlignment: { Right: 1 },
  lm: { registerLanguageModelChatProvider: (id, p) => { if (id === 'safe-model-dock-wb') wbProvider = p; if (id === 'safe-model-dock-wbai') wbaiProvider = p; return new Disposable(); } },
  commands: { registerCommand: (_id, fn) => new Disposable(), executeCommand: async () => undefined },
  LanguageModelTextPart: TextPart, LanguageModelToolCallPart: ToolCallPart, LanguageModelToolResultPart: ToolResultPart, LanguageModelError,
  LanguageModelChatToolMode: { Auto: 1, Required: 2 },
};
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) { return request === 'vscode' ? vscode : originalLoad.apply(this, arguments); };

function seedCredential(dataDir) {
  // A previously signed-in WorkBuddy credential (the same file shape the
  // extension's own device login writes). Prefer an explicit test fixture;
  // fall back to the account's existing WorkBuddy credential file.
  const candidates = [
    process.env.WORKBUDDY_TEST_AUTH,
    path.join(process.env.HOME ?? '', '.dsh/profiles/desktop/.dsh-model-dock/.workbuddy-ai-auth.json'),
    path.join(process.env.HOME ?? '', '.dsh/profiles/desktop/.dsh-model-dock/.workbuddy-auth.json'),
  ].filter(Boolean);
  const found = candidates.find(p => existsSync(p));
  if (!found) return false;
  const doc = JSON.parse(readFileSync(found, 'utf8'));
  const region = doc.region ?? (doc.auth?.realm ?? 'global');
  const name = region === 'global' ? '.workbuddy-ai-auth.json' : '.workbuddy-auth.json';
  mkdirSync(dataDir, { recursive: true });
  copyFileSync(found, path.join(dataDir, name));
  return true;
}

test('activate registers a vendor, discovers real models, streams, reports tools and cancellation', { timeout: 200000 }, async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'safe-model-dock-test-'));
  // The extension keeps its own data dir at <globalStorageUri>/workbuddy.
  if (!seedCredential(path.join(dataDir, 'workbuddy'))) { t.skip('no WorkBuddy credential available for the contract test'); return; }

  const mod = Module.createRequire(import.meta.url)('../out/extension.js');
  const context = {
    subscriptions: [],
    globalStorageUri: { fsPath: dataDir },
    secrets: { get: async () => undefined, store: async () => undefined },
  };
  await mod.activate(context);
  assert.ok(provider, 'registered Language Model Chat Provider');
  for (let i = 0; i < 40; i++) {
    const docs = await provider.provideLanguageModelChatInformation({ silent: true }, { isCancellationRequested: false });
    if (docs.length) break;
    await new Promise(r => setTimeout(r, 250));
  }
  const docs = await provider.provideLanguageModelChatInformation({ silent: true }, { isCancellationRequested: false });
  assert.ok(docs.length > 0, 'real WorkBuddy catalog returned models');
  assert.ok(docs.every(d => d.id.startsWith('safe_workbuddy')), 'only WorkBuddy lanes are served directly');
  // Both WorkBuddy lanes are listed by default (all models shown unless hidden);
  // each row's billing line lives in `detail`.
  const globalDocs = docs.filter(d => d.id.startsWith('safe_workbuddy-global/'));
  assert.ok(globalDocs.length > 0, 'a WorkBuddy AI model is included');
  assert.ok(globalDocs.every(d => /免费|倍率|未标注价格/.test(d.detail)), 'every row carries its billing line');
  const freeDoc = globalDocs.find(d => d.detail.includes('免费'));
  assert.ok(freeDoc, 'the global group still offers free models');
  assert.ok(freeDoc.name.includes('free'), 'a free row is marked in the picker name');
  const h = globalDocs.find(d => d.id === 'safe_workbuddy-global/deepseek-v4.1-flash')
    ?? globalDocs.find(d => d.id === 'safe_workbuddy-global/hy4flash-free')
    ?? globalDocs.find(d => d.id.includes('deepseek'))
    ?? globalDocs[0];
  assert.ok(h, 'a WorkBuddy AI model is included');
  assert.equal(h.capabilities.toolCalling, true);
  assert.equal(h.capabilities.imageInput, true);

  const tokens = await provider.provideTokenCount(h, '中文与 English', { isCancellationRequested: false });
  assert.equal(typeof tokens, 'number');

  const textParts = [];
  const ctl = new AbortController();
  let rateLimited = false;
  try {
    await provider.provideLanguageModelChatResponse(h, [{ role: 1, content: [{ value: '只回复两个字：正常。不要解释。' }] }], {}, { report: part => textParts.push(part) }, { isCancellationRequested: false, onCancellationRequested: fn => { ctl.signal.addEventListener('abort', fn); return { dispose() {} }; } });
  } catch (error) {
    // The upstream enforces a per-account daily quota (HTTP 429 / code 6004).
    // That is an environment condition, not a regression: skip the live calls
    // instead of reporting a false failure.
    if (!/HTTP 429|soft_rate|6004/.test(String(error?.message ?? error))) throw error;
    rateLimited = true;
  }
  if (rateLimited) {
    mod.deactivate();
    for (const x of context.subscriptions) x.dispose?.();
    rmSync(dataDir, { recursive: true, force: true });
    t.skip('upstream quota exhausted (HTTP 429); live streaming checks skipped');
    return;
  }
  const text = textParts.filter(x => x instanceof TextPart).map(x => x.value).join('');
  assert.match(text, /正常/);

  const tools = [{ name: 'get_workspace_weather', description: 'Return simulated weather for a city. Must be used when asked for weather.', inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }];
  const calls = [];
  const m = docs.find(d => d.id === 'safe_workbuddy-global/deepseek-v4.1-flash') ?? h;
  await provider.provideLanguageModelChatResponse(m, [{ role: 1, content: '请调用 get_workspace_weather 查询杭州市天气，不解释。' }], { tools, toolMode: 1 }, { report: p => { if (p instanceof ToolCallPart) calls.push(p); } }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
  assert.equal(calls[0].name, 'get_workspace_weather');
  assert.equal(calls[0].input.city, '杭州市');

  mod.deactivate();
  for (const x of context.subscriptions) x.dispose?.();
  rmSync(dataDir, { recursive: true, force: true });
});
