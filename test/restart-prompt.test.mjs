import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Verify that updating from an older version surfaces the "restart extension
 * host" prompt and that accepting it runs the restart command.
 */
class EventEmitter { constructor() { this.listeners = []; } get event() { return listener => { this.listeners.push(listener); return { dispose: () => {} }; }; } fire(v) { for (const fn of this.listeners) fn(v); } }
class Disposable { constructor(fn) { this.fn = fn; } dispose() { this.fn?.(); } }
class TextPart { constructor(value) { this.value = value; } }
class ToolCallPart { constructor(callId, name, input) { this.callId = callId; this.name = name; this.input = input; } }
class ToolResultPart { constructor(callId, content) { this.callId = callId; this.content = content; } }
class LanguageModelError extends Error { constructor(message, code) { super(message); this.code = code; } static NoPermissions(m) { return new LanguageModelError(m, 'NoPermissions'); } static Blocked(m) { return new LanguageModelError(m, 'Blocked'); } }
class ThemeIcon { constructor(id) { this.id = id; } }

function makeVscodeStub(messages, executed) {
  return {
    EventEmitter,
    ThemeIcon,
    workspace: { getConfiguration: () => ({ get: (_k, d) => d, update: async () => {} }), onDidChangeConfiguration: () => new Disposable() },
    window: {
      createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showInformationMessage: async (...args) => { messages.push(args); return '重启扩展宿主'; },
    },
    env: { openExternal: async () => true },
    Uri: { parse: s => s },
    StatusBarAlignment: { Right: 1 },
    lm: { registerLanguageModelChatProvider: () => new Disposable() },
    commands: {
      registerCommand: () => new Disposable(),
      executeCommand: async (id) => { executed.push(id); },
    },
    LanguageModelTextPart: TextPart,
    LanguageModelToolCallPart: ToolCallPart,
    LanguageModelToolResultPart: ToolResultPart,
    LanguageModelError,
    LanguageModelChatToolMode: { Auto: 1, Required: 2 },
  };
}

function makeContext(dataDir, storeValues, pkg) {
  const store = new Map(Object.entries(storeValues));
  return {
    subscriptions: [],
    globalStorageUri: { fsPath: dataDir },
    secrets: { get: async () => undefined, store: async () => undefined },
    extension: { packageJSON: pkg },
    globalState: {
      get: (k) => store.get(k),
      update: async (k, v) => { store.set(k, v); },
    },
    _store: store,
  };
}

const NEW_PKG = {
  version: '0.8.0',
  contributes: {
    languageModelChatProviders: [
      { vendor: 'safe-model-dock-wb' },
      { vendor: 'safe-model-dock-wbai' },
      { vendor: 'safe-model-dock-qwen' },
      { vendor: 'safe-model-dock-trae' },
    ],
  },
};

async function runActivate(storeValues, pkg) {
  const messages = [];
  const executed = [];
  const vscode = makeVscodeStub(messages, executed);
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) { return request === 'vscode' ? vscode : originalLoad.apply(this, arguments); };
  const dataDir = mkdtempSync(path.join(tmpdir(), 'safe-model-dock-restart-'));
  const context = makeContext(dataDir, storeValues, pkg);
  try {
    const mod = Module.createRequire(import.meta.url)('../out/extension.js');
    await mod.activate(context);
    // Give the fire-and-forget maybePromptRestart a chance to settle
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 50));
      if (messages.length > 0 && executed.length > 0) break;
    }
    await new Promise(r => setTimeout(r, 150));
    mod.deactivate();
    for (const x of context.subscriptions) x.dispose?.();
  } finally {
    Module._load = originalLoad;
    rmSync(dataDir, { recursive: true, force: true });
  }
  return { messages, executed, store: context._store };
}

test('vendor structure change shows restart prompt and executes restart', { timeout: 20000 }, async () => {
  const { messages, executed } = await runActivate(
    { 'safeModelDock.knownVendors': ['safe-model-dock'], 'safeModelDock.lastSeenVersion': '0.6.0' },
    NEW_PKG,
  );
  assert.ok(messages.length > 0, 'prompt shown when vendor structure changed');
  assert.match(messages[0][0], /模型提供方声明有变更/);
  assert.ok(executed.includes('workbench.action.restartExtensionHost'), 'restart command executed');
});

test('version-only change does NOT prompt', { timeout: 20000 }, async () => {
  const sameVendors = NEW_PKG.contributes.languageModelChatProviders.map(p => p.vendor).sort();
  const { messages } = await runActivate(
    { 'safeModelDock.knownVendors': sameVendors, 'safeModelDock.lastSeenVersion': '0.7.0' },
    NEW_PKG,
  );
  assert.equal(messages.length, 0, 'no prompt when only the version changed');
});

test('first install does NOT prompt', { timeout: 20000 }, async () => {
  const { messages } = await runActivate({}, NEW_PKG);
  assert.equal(messages.length, 0, 'no prompt on first install');
});
